/*
 * The Boys · sync core
 *
 * Downloaded fresh by the MX Auto-Sync Tampermonkey script every time it runs, so changes
 * here go live straight away: no Tampermonkey update and no Google Sheet edits needed.
 *
 * It runs on motocrossthegame.com/leaderboard in your own browser:
 *   1. reads the sheet's saved state + your Crew tab
 *   2. reads the Australian Time Attack boards (top 25 + every crew rider)
 *   3. works out PBs, crown steals and rank movement
 *   4. sends the app's data + readable tabs back to the sheet
 *
 * The file is a single function expression; the loader calls it with a ctx object:
 *   ctx = { EXEC, KEY, request(opts) -> Promise<{status, text}>, setStatus(text), sleep(ms) }
 */
(async function (ctx) {
  'use strict';
  const CORE_VERSION = '2.4';

  /* ====== SETTINGS ====== */
  const TOP_N = 25;
  const REGION = { code: 'AU', name: 'Australia', short: 'AUS' };
  const TRACKS = [
    { id: 'swedishmidsummercarnage', name: 'Swedish Midsummer Carnage', country: 'SE' },
    { id: 'linkopings_ms',           name: 'Linköpings MS',             country: 'SE' },
    { id: 'rodeby_ck',               name: 'Rödeby CK',                 country: 'SE' },
    { id: 'green_peaks',             name: 'Green Peaks',               country: ''   },
    { id: 'pacific_crown',           name: 'Pacific Crown',             country: ''   },
    { id: 'estrella_mx',             name: 'Estrella MX',               country: 'US' },
  ];
  const CLASSES = [{ id: 'C250F', name: '250F' }, { id: 'C450F', name: '450F' }];
  const GAP_MS = 400;          // at most one request to the game site every 0.4s
  const MOVE_WINDOW_H = 24;    // rank movement is measured against this many hours ago
  const FEED_MAX = 100;
  const HISTORY_DAYS = 8;
  const MTG_APPID = 3188660;   // Motocross The Game on Steam
  // Steam profiles set here are used when Crew tab column D is empty (name, ignoring case/spaces/#tags).
  const STEAM_LINKS = {
    redvelvet: 'https://steamcommunity.com/profiles/76561199067924432',
    jtrain: 'https://steamcommunity.com/profiles/76561199070807491',
    matrob: 'https://steamcommunity.com/profiles/76561198391190733',
  };
  /* ====================== */

  const { setStatus, sleep } = ctx;
  const t0 = Date.now();

  /* ---------- Google Sheet ---------- */
  async function sheetGet() {
    const r = await ctx.request({ method: 'GET', url: ctx.EXEC + '?view=full' });
    try { return JSON.parse(r.text); } catch (e) { throw new Error('could not read the sheet'); }
  }
  async function sheetPost(body) {
    const r = await ctx.request({
      method: 'POST', url: ctx.EXEC,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      data: JSON.stringify(Object.assign({ key: ctx.KEY }, body)),
    });
    let j; try { j = JSON.parse(r.text); } catch (e) { throw new Error('sheet sent back an unexpected reply'); }
    if (!j.ok) throw new Error(j.error || 'sheet rejected the data');
    return j;
  }

  /* ---------- Game site (paced, retries on HTTP 429) ---------- */
  const apiUrl = (q, t, c, o, l) => `/api/leaderboard?mode=TimeAttack&${q}&track=${t}&circuit=0&category=${c}&offset=${o}&limit=${l}`;
  let nextSlot = 0;
  async function get(q, t, c, o, l, tries = 0) {
    const now = Date.now();
    const slot = Math.max(now, nextSlot);
    nextSlot = slot + GAP_MS;
    if (slot > now) await sleep(slot - now);
    const r = await fetch(apiUrl(q, t, c, o, l), { credentials: 'include', cache: 'no-store' });
    if (r.status === 429 && tries < 4) {
      const ra = Number(r.headers.get('retry-after'));
      const ms = ra > 0 ? ra * 1000 : 5000 * 2 ** tries;
      setStatus(`site asked us to slow down, waiting ${Math.round(ms / 1000)}s…`);
      nextSlot = Math.max(nextSlot, Date.now() + ms);
      await sleep(ms);
      return get(q, t, c, o, l, tries + 1);
    }
    if (!r.ok) { const err = new Error(`site said HTTP ${r.status}`); err.status = r.status; throw err; }
    return r.json();
  }

  async function pool(tasks, n) {
    const out = []; let i = 0;
    await Promise.all(Array.from({ length: n }, async () => {
      while (i < tasks.length) { const k = i++; out[k] = await tasks[k](); }
    }));
    return out;
  }

  /* ---------- Region filter (found once, then remembered in the sheet) ---------- */
  const CANDIDATES = [
    `type=global&country=${REGION.code}`, `type=country&country=${REGION.code}`, `type=national&country=${REGION.code}`,
    `type=global&countryCode=${REGION.code}`, `type=regional&region=${REGION.code}`, `type=global&region=${REGION.code}`,
    `type=country&countryCode=${REGION.code}`,
  ];
  async function detectRegion() {
    for (const [t, c] of [['linkopings_ms', 'C250F'], ['swedishmidsummercarnage', 'C250F'], ['estrella_mx', 'C450F']]) {
      const g = await get('type=global', t, c, 0, 1);
      for (const q of CANDIDATES) {
        try {
          const j = await get(q, t, c, 0, 50);
          const list = j.entries || [];
          if (list.length && list.every(e => e.country === REGION.code) && (j.total || 0) < (g.total || 0)) return q;
        } catch (e) {
          if (!e.status || e.status === 429 || e.status >= 500) throw e;
        }
      }
    }
    return 'filter';
  }

  /* ---------- Helpers ---------- */
  const fmt = ms => { const m = Math.floor(ms / 60000), s = ((ms % 60000) / 1000).toFixed(3).padStart(6, '0'); return `${m}:${s}`; };
  const slim = e => ({
    rank: e.rank, worldRank: e.rank, playerId: e.playerId, displayName: e.displayName, gamertag: e.gamertag,
    country: e.country, platform: e.platform, timeMs: e.timeMs, bestLapMs: e.bestLapMs,
    penaltyMs: e.penaltyMs, crashes: e.crashes, incidentPoints: e.incidentPoints,
    bikeModel: e.bikeModel, recordedAt: e.recordedAt,
  });

  /* ================= 1. Read the sheet ================= */
  setStatus('reading your sheet…');
  const full = await sheetGet();
  const crew = full.crew || [];                         // [{key, name}]
  const db = full.db || {};
  const st = db.state || {};
  const lastRank = st.lastRank || {}, noTime = st.noTime || {}, lastTotal = st.lastTotal || {};
  const isMatch = (e, k) => [e.gamertag, e.displayName].some(v => v && String(v).toLowerCase() === k);
  const crewOf = e => crew.find(c => isMatch(e, c.key)) || null;

  let regionQ = st.regionQ || '';
  if (!regionQ) {
    setStatus(`finding the ${REGION.short} filter (first run only)…`);
    regionQ = await detectRegion();
  }
  const FILTER = regionQ === 'filter';

  /* ================= 2. Read the boards ================= */
  let done = 0;
  async function readBoard(track, cls) {
    const t = track.id, c = cls.id;
    const byPos = new Map();
    const add = (list, offset) => list.forEach((e, i) => { const x = slim(e); x.rank = offset + i + 1; byPos.set(x.rank, x); });
    const id = k => `${t}|${c}|${k}`;
    const found = k => [...byPos.values()].some(e => isMatch(e, k));
    const keys = crew.map(x => x.key);
    let total, sizeForNoTime;

    if (FILTER) {
      let off = 0, gTotal = Infinity;
      const mine = [];
      const haveAll = () => mine.length >= TOP_N && keys.every(k => mine.some(e => isMatch(e, k)) || noTime[id(k)] === gTotal);
      while (off < gTotal && !haveAll()) {
        const g = await get('type=global', t, c, off, 500);
        gTotal = g.total || 0;
        const list = g.entries || [];
        if (!list.length) break;
        mine.push(...list.filter(e => e.country === REGION.code));
        off += list.length;
      }
      add(mine, 0);
      total = off >= gTotal ? mine.length : Math.max(mine.length, lastTotal[id('')] || mine.length);
      lastTotal[id('')] = total;
      sizeForNoTime = gTotal;
    } else {
      const first = await get(regionQ, t, c, 0, TOP_N);
      if ((first.entries || []).some(e => e.country && e.country !== REGION.code)) {
        const err = new Error('country filter changed. Sync again');
        err.resetRegion = true;                         // re-detect on the next sync
        throw err;
      }
      total = first.total || 0;
      sizeForNoTime = total;
      add(first.entries || [], 0);
      let missing = keys.filter(k => !found(k) && noTime[id(k)] !== sizeForNoTime);

      const guesses = [...new Set(missing.filter(k => lastRank[id(k)]).map(k => Math.max(0, lastRank[id(k)] - 250)))];
      for (const off of guesses) {
        if (!missing.length) break;
        add((await get(regionQ, t, c, off, 500)).entries || [], off);
        missing = missing.filter(k => !found(k));
      }
      if (missing.length) {
        const offs = []; for (let o = 0; o < total; o += 500) offs.push(o);
        for (let i = 0; i < offs.length && missing.length; i += 4) {
          const part = offs.slice(i, i + 4);
          const pages = await Promise.all(part.map(o => get(regionQ, t, c, o, 500)));
          pages.forEach((p, j) => add(p.entries || [], part[j]));
          missing = missing.filter(k => !found(k));
        }
      }
    }

    const entries = [...byPos.values()].sort((a, b) => a.rank - b.rank)
      .filter(e => e.rank <= TOP_N || keys.some(k => isMatch(e, k)));
    keys.forEach(k => {
      const e = entries.find(x => isMatch(x, k));
      if (e) { lastRank[id(k)] = e.rank; delete noTime[id(k)]; } else noTime[id(k)] = sizeForNoTime;
    });
    setStatus(`reading boards ${++done}/12…`);
    return { track, cls, total, entries };
  }

  setStatus('reading boards…');
  const jobs = [];
  CLASSES.forEach(cls => TRACKS.forEach(track => jobs.push(() => readBoard(track, cls))));
  let boards;
  try {
    boards = await pool(jobs, 3);
  } catch (e) {
    if (e.resetRegion) await sheetPost({ action: 'save', db: Object.assign({}, db, { state: Object.assign({}, st, { regionQ: '' }) }) });
    throw e;
  }

  /* ================= 3. PBs, crown steals, rank movement ================= */
  const now = new Date();
  const nowIso = now.toISOString();
  const cur = {};                                       // "250F|Track|key" -> {ms, rank, name, setOn}
  boards.forEach(b => b.entries.forEach(e => {
    const m = crewOf(e);
    if (m) cur[`${b.cls.name}|${b.track.name}|${m.key}`] = { ms: e.timeMs, rank: e.rank, name: m.name, setOn: e.recordedAt || '' };
  }));
  const split = k => { const i = k.lastIndexOf('|'); return [k.slice(0, i), k.slice(i + 1)]; };
  const leaders = snap => {
    const L = {};
    Object.keys(snap).forEach(k => {
      const v = snap[k], [board, key] = split(k);
      if (!L[board] || v.ms < L[board].ms) L[board] = { ms: v.ms, key, name: v.name };
    });
    return L;
  };

  let feed = db.feed || [];
  const prev = st.snap;
  if (prev) {
    const known = new Set(Object.keys(prev).map(k => split(k)[1]));
    const before = leaders(prev), after = leaders(cur);
    const events = [];
    Object.keys(cur).forEach(k => {
      const v = cur[k], [board, key] = split(k);
      if (!known.has(key)) return;                      // new to the crew: just record a starting point
      const p = prev[k];
      if (p && v.ms >= p.ms) return;
      const took = after[board] && after[board].key === key && before[board] && before[board].key !== key;
      const [cls, track] = board.split('|');
      events.push({
        at: nowIso, cls, track, rider: v.name,
        oldMs: p ? p.ms : null, newMs: v.ms, oldRank: p ? p.rank : null, newRank: v.rank,
        tookCrown: !!took, from: took ? before[board].name : null, setOn: v.setOn,
      });
    });
    feed = events.concat(feed).slice(0, FEED_MAX);
  }

  // Rank history: one point whenever a rank changes; trimmed to HISTORY_DAYS (plus the last older point).
  const hist = st.rankHist || {};
  const cutoffKeep = now.getTime() - HISTORY_DAYS * 86400000;
  Object.keys(cur).forEach(k => {
    const list = hist[k] || (hist[k] = []);
    if (!list.length || list[list.length - 1][1] !== cur[k].rank) list.push([now.getTime(), cur[k].rank]);
    const older = list.filter(x => x[0] < cutoffKeep);
    hist[k] = (older.length ? [older[older.length - 1]] : []).concat(list.filter(x => x[0] >= cutoffKeep));
  });
  const moveOf = k => {
    const list = hist[k];
    if (!list || !list.length) return 0;
    const cutoff = now.getTime() - MOVE_WINDOW_H * 3600000;
    const older = list.filter(x => x[0] <= cutoff);
    const base = older.length ? older[older.length - 1][1] : list[0][1];
    return base - list[list.length - 1][1];
  };

  /* ================= 3b. Steam (optional) =================
     Crew tab column D: Steam profile link (or 17-digit Steam ID / custom URL name).
     Requests go through the Google Sheet, which adds the Steam API key you saved on the setup page. */
  const steamIds = st.steamIds || {};
  async function steamGet(url) {
    try {
      const r = await sheetPost({ action: 'fetch', url });
      return r.status === 200 ? JSON.parse(r.text) : { _status: r.status };
    } catch (e) { return null; }
  }
  async function readSteam() {
    const rows = ((full.tabs || {}).Crew || []).slice(1);
    const want = [];
    const norm = x => String(x || '').toLowerCase().replace(/#.*$/, '').replace(/[^a-z0-9]/g, '');
    rows.forEach(r => {
      const name = String(r[0] || '').trim();
      if (!name) return;
      const c = crew.find(x => x.key === name.toLowerCase());
      if (!c) return;
      const v = String(r[3] || '').trim() || STEAM_LINKS[norm(c.name)] || STEAM_LINKS[norm(c.key)] || '';
      if (v) want.push({ c, v });
    });
    if (!want.length) return { status: 'no-links', players: {} };
    setStatus('checking Steam…');
    const K = '{{secret:steam}}';
    for (const w of want) {
      const m = w.v.match(/profiles\/(\d{17})/) || w.v.match(/^(\d{17})$/);
      if (m) { w.id = m[1]; continue; }
      const vanity = ((w.v.match(/\/id\/([^/?#]+)/) || [])[1] || w.v).replace(/^@/, '').trim();
      if (steamIds[vanity]) { w.id = steamIds[vanity]; continue; }
      const j = await steamGet(`https://api.steampowered.com/ISteamUser/ResolveVanityURL/v1/?key=${K}&vanityurl=${encodeURIComponent(vanity)}`);
      if (j && j._status === 403) return { status: 'bad-key', players: {} };
      if (j && j.response && j.response.success === 1) w.id = steamIds[vanity] = j.response.steamid;
    }
    const found = want.filter(w => w.id);
    if (!found.length) return { status: 'not-found', players: {} };
    const sum = await steamGet(`https://api.steampowered.com/ISteamUser/GetPlayerSummaries/v2/?key=${K}&steamids=${found.map(w => w.id).join(',')}`);
    if (!sum || sum._status) return { status: sum && sum._status === 403 ? 'bad-key' : 'error', players: {} };
    const players = (sum.response && sum.response.players) || [];
    const out = {};
    for (const w of found) {
      const p = players.find(x => x.steamid === w.id) || {};
      const g = await steamGet(`https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?key=${K}&steamid=${w.id}&include_appinfo=1&include_played_free_games=1`);
      const games = g && g.response && g.response.games;
      const mtg = games && games.find(x => x.appid === MTG_APPID || /motocross the game/i.test(x.name || ''));
      const playingMtg = p.gameid && (String(p.gameid) === String(MTG_APPID) || /motocross the game/i.test(p.gameextrainfo || ''));
      out[w.c.name] = {
        steamName: p.personaname || '', url: p.profileurl || '',
        online: (p.personastate || 0) > 0,
        playing: playingMtg ? 'MTG' : (p.gameextrainfo || null),
        private: !games,
        hours: mtg ? Math.round(mtg.playtime_forever / 6) / 10 : (games ? 0 : null),
        hours2w: mtg && mtg.playtime_2weeks ? Math.round(mtg.playtime_2weeks / 6) / 10 : 0,
        lastPlayed: mtg && mtg.rtime_last_played ? new Date(mtg.rtime_last_played * 1000).toISOString() : null,
      };
    }
    return { status: 'ok', players: out };
  }
  let steam = { status: 'error', players: {} };
  try { steam = await readSteam(); } catch (e) { /* Steam problems never break the sync */ }

  /* ================= 3c. MTG rider profile pages =================
     Each rider has a public page at /rider/GAMERTAG-NUMBER (gamertag "MATROB#114" -> "MATROB-114").
     We read the page's text and pick out riding style, ratings, pace index, hunt list and badges.
     A copy of the page text is saved (riderDebug) so the reader can be fine-tuned. */
  const gamertags = {};
  boards.forEach(b => b.entries.forEach(e => { const m = crewOf(e); if (m && e.gamertag && !gamertags[m.name]) gamertags[m.name] = e.gamertag; }));
  function pageLines(html) {
    const doc = new DOMParser().parseFromString(html, 'text/html');
    doc.querySelectorAll('script,style,noscript,svg').forEach(n => n.remove());
    const out = [];
    const walk = n => {
      if (n.nodeType === 3) { const t = n.textContent.replace(/\s+/g, ' ').trim(); if (t) out.push(t); }
      else n.childNodes.forEach(walk);
    };
    walk(doc.body || doc);
    return out;
  }
  function parseRider(lines) {
    const L = lines.map(x => x.toLowerCase());
    const idx = (re, from = 0) => { for (let i = from; i < L.length; i++) if (re.test(L[i])) return i; return -1; };
    const numAt = i => { const m = i >= 0 && i < lines.length && lines[i].match(/-?\d+(\.\d+)?/); return m ? Number(m[0]) : null; };
    const r = {};
    // pace index: "Pace index · 250F" then "90.4" / "%"
    let i = idx(/pace index/);
    if (i >= 0) { for (let k = i + 1; k < i + 4; k++) if (/^\d+(\.\d+)?%?$/.test(lines[k] || '')) { r.pace = Number(lines[k].replace('%', '')); break; }
                  const c = lines[i].match(/(250F|450F)/i); if (c) r.paceClass = c[1].toUpperCase(); }
    // number-above-label stats
    const above = (re) => { const j = idx(re); if (j > 0) return lines[j - 1]; return null; };
    r.worldRecords = numAt(idx(/^world records?$/) - 1);
    r.podiums = numAt(idx(/^podiums?$/) - 1);
    r.tracksRidden = (above(/^tracks ridden$/) || '').match(/\d+\s*\/\s*\d+/) ? above(/^tracks ridden$/).replace(/\s/g, '') : null;
    r.cleanRuns = (above(/^clean runs$/) || '').match(/\d+\s*\/\s*\d+/) ? above(/^clean runs$/).replace(/\s/g, '') : null;
    const bi = idx(/^best\b/);
    if (bi > 0 && /^P\d+/i.test(lines[bi - 1])) r.best = { place: lines[bi - 1], where: lines[bi].replace(/^best\s*[·:-]?\s*/i, '') };
    // archetype
    i = idx(/^archetype/);
    if (i >= 0) {
      r.archetype = lines[i + 1] || null;
      r.archetypeDesc = lines[i + 2] && lines[i + 2].length > 25 ? lines[i + 2] : null;
      const c = lines[i].match(/(250F|450F)/i); if (c) r.archetypeClass = c[1].toUpperCase();
    }
    // ratings (first occurrence after the riding style section)
    const start = Math.max(0, idx(/riding style|archetype/));
    r.ratings = {};
    ['ranking', 'clean', 'discipline', 'coverage', 'consistency'].forEach(lbl => {
      const j = idx(new RegExp('^' + lbl + '$'), start);
      if (j >= 0) for (let k = j + 1; k < j + 3; k++) if (/^\d{1,3}$/.test(lines[k] || '')) { r.ratings[lbl] = Number(lines[k]); break; }
    });
    // hunt list: "0.001s" "Gap" "Rödeby CK" "Beat" "P534" "→" "P533" "Cairo"
    r.hunt = [];
    const hs = idx(/next places to take|hunt list/);
    if (hs >= 0) {
      for (let j = hs; j < Math.min(lines.length, hs + 120); j++) {
        const g = lines[j].match(/^(\d+\.\d+)\s*s$/i);
        if (!g) continue;
        const seg = lines.slice(j + 1, j + 12);
        const bt = seg.findIndex(x => /^beat$/i.test(x));
        const ps = seg.filter(x => /^P\d+$/i.test(x));
        if (bt < 0 || ps.length < 2) continue;
        const track = seg.slice(0, bt).filter(x => !/^gap$/i.test(x)).join(' ');
        const after = seg.slice(seg.indexOf(ps[1]) + 1).find(x => x && x !== '→');
        r.hunt.push({ gap: Number(g[1]), track, from: ps[0], to: ps[1], target: after || '' });
        if (r.hunt.length >= 6) break;
      }
    }
    // badges: "Trophy cabinet" ... "3" "/" "6"  or "3 / 6"
    i = idx(/trophy cabinet/);
    if (i >= 0) {
      const t = lines.slice(i, i + 6).join(' ').match(/(\d+)\s*\/\s*(\d+)/);
      if (t) r.badges = { got: Number(t[1]), total: Number(t[2]) };
    }
    return r;
  }
  const riders = {};
  let riderDebug = null;
  for (const c of crew) {
    const tag = gamertags[c.name];
    if (!tag) continue;
    const slug = tag.replace('#', '-');
    try {
      setStatus(`reading ${c.name}'s profile…`);
      const res = await fetch('/rider/' + encodeURIComponent(slug), { credentials: 'include', cache: 'no-store' });
      if (!res.ok) { riders[c.name] = { slug, error: 'HTTP ' + res.status }; continue; }
      const lines = pageLines(await res.text());
      riders[c.name] = Object.assign({ slug, url: 'https://www.motocrossthegame.com/rider/' + slug }, parseRider(lines));
      if (!riderDebug) riderDebug = { slug, lines: lines.slice(0, 600) };
      await sleep(GAP_MS);
    } catch (e) { riders[c.name] = { slug, error: String(e.message || e) }; }
  }

  /* ================= 4. App data + readable tabs ================= */
  // Crew tab column C (optional): a race number for the helmet, or a link to a picture.
  function readAvatars() {
    const rows = ((full.tabs || {}).Crew || []).slice(1);
    const out = {};
    rows.forEach(r => {
      const name = String(r[0] || '').trim();
      if (!name) return;
      const c = crew.find(x => x.key === name.toLowerCase());
      const v = String(r[2] || '').trim();
      if (!c || !v) return;
      if (/^https?:\/\//i.test(v)) out[c.name] = { img: v };
      else if (/^\d{1,3}$/.test(v)) out[c.name] = { num: v };
    });
    return out;
  }

  const toEntry = (e, wrMs) => {
    const m = crewOf(e);
    return {
      rank: e.rank, worldRank: e.worldRank, rider: e.gamertag || e.displayName || '(unknown)', country: e.country || '',
      time: fmt(e.timeMs), ms: e.timeMs, gap: wrMs != null && e.rank !== 1 ? '+' + ((e.timeMs - wrMs) / 1000).toFixed(3) : '',
      clean: !e.crashes && !e.penaltyMs && !e.incidentPoints, crashes: e.crashes || 0, penalty: (e.penaltyMs || 0) / 1000,
      bike: e.bikeModel || '', date: e.recordedAt || '', crew: m ? m.name : null,
    };
  };

  const appBoards = boards.map(b => {
    const wrMs = b.entries.length && b.entries[0].rank === 1 ? b.entries[0].timeMs : null;
    return {
      cls: b.cls.name, track: b.track.name, trackId: b.track.id, trackCountry: b.track.country,
      total: b.total, pulled: b.entries.length,
      top: b.entries.filter(e => e.rank <= TOP_N).map(e => toEntry(e, wrMs)),
      crew: b.entries.filter(e => crewOf(e)).map(e => {
        const x = toEntry(e, wrMs);
        x.move = moveOf(`${b.cls.name}|${b.track.name}|${crewOf(e).key}`);
        return x;
      }),
    };
  });

  const app = {
    updated: nowIso,
    region: REGION,
    crew: crew.map(c => c.name),
    crewKeys: crew.map(c => c.key),
    classes: CLASSES.map(c => c.name),
    tracks: TRACKS.map(t => ({ id: t.id, name: t.name, country: t.country })),
    boards: appBoards,
    feed,
    avatars: readAvatars(),
    steam,
    riders,
    core: CORE_VERSION,
  };

  const count = appBoards.reduce((n, b) => n + b.pulled, 0);
  const tabs = {
    'Times': [['Class', 'Track', `${REGION.short} rank`, 'World rank', 'Rider', 'Crew', 'Time', `Gap to ${REGION.short} #1`, 'Penalty (s)', 'Bike', 'Set on']]
      .concat(...appBoards.map(b => b.top.concat(b.crew.filter(e => e.rank > TOP_N)).map(e =>
        [b.cls, b.track, e.rank, e.worldRank, e.rider, e.crew || '', e.time, e.gap, e.penalty, e.bike, e.date]))),
    'Crew Board': [['Class', 'Track', 'Crew pos', 'Rider', 'Time', 'Gap to leader', `${REGION.short} rank`, 'Moved (24h)']]
      .concat(...appBoards.map(b => [...b.crew].sort((x, y) => x.ms - y.ms).map((e, i, arr) =>
        [b.cls, b.track, i + 1, e.crew, e.time, i ? '+' + ((e.ms - arr[0].ms) / 1000).toFixed(3) : '', e.rank, e.move || '']))),
    'PB Feed': [['When', 'Class', 'Track', 'Rider', 'Old time', 'New time', 'Faster by (s)', 'Old rank', 'New rank', 'Took crown from']]
      .concat(feed.map(f => [f.at, f.cls, f.track, f.rider, f.oldMs == null ? 'first time' : fmt(f.oldMs), fmt(f.newMs),
        f.oldMs == null ? '' : ((f.oldMs - f.newMs) / 1000).toFixed(3), f.oldRank == null ? '' : f.oldRank, f.newRank, f.from || ''])),
    'Status': [['Last sync', nowIso], ['Times saved', count], ['Riders in Crew tab', crew.length],
      ['Region', `${REGION.name} (${FILTER ? 'filtered from global board' : regionQ})`], ['Sync core', CORE_VERSION],
      ['Sync took (s)', Math.round((Date.now() - t0) / 1000)], ['Steam', steam.status]],
    'Rider Pages': [['Rider', 'Page', 'Archetype', 'Pace %', 'Ranking', 'Clean', 'Discipline', 'Coverage', 'Consistency', 'Badges', 'Next target']]
      .concat(Object.keys(riders).map(n => { const x = riders[n], q = x.ratings || {}, h = (x.hunt || [])[0]; return [n, x.url || x.error || '', x.archetype || '', x.pace == null ? '' : x.pace, q.ranking ?? '', q.clean ?? '', q.discipline ?? '', q.coverage ?? '', q.consistency ?? '', x.badges ? x.badges.got + '/' + x.badges.total : '', h ? `${h.gap}s behind ${h.target} on ${h.track}` : '']; })),
    'Rider Page Text': [['Line (' + (riderDebug ? riderDebug.slug : 'none') + ')']].concat((riderDebug ? riderDebug.lines : []).map(x => [x])),
    'Steam': [['Rider', 'Steam name', 'MTG hours', 'Last 2 weeks (h)', 'Playing now', 'Profile private?']]
      .concat(Object.keys(steam.players).map(n => { const x = steam.players[n]; return [n, x.steamName, x.hours == null ? '' : x.hours, x.hours2w, x.playing || '', x.private ? 'yes' : '']; })),
  };
  // Tabs from the old version of the sheet script, cleared so they don't show stale data.
  ['Boards', 'Riders', 'Crew Overall', 'Rank History'].forEach(n => { tabs[n] = [['No longer used. Safe to delete this tab.']]; });

  setStatus('saving…');
  await sheetPost({
    action: 'save',
    count,
    db: { app, feed, riderDebug, state: { snap: cur, rankHist: hist, lastRank, noTime, lastTotal, regionQ, steamIds } },
    tabs,
  });
  return { count, secs: Math.round((Date.now() - t0) / 1000) };
})
