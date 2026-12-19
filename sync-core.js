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
  const CORE_VERSION = '2.16';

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
  if (window.__mxCoreRunning) throw new Error('a sync is already running in this tab');
  window.__mxCoreRunning = true;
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
    // Site temporarily unavailable (502/503/504): wait 5s, then 15s, then give up politely.
    if ([502, 503, 504].includes(r.status) && tries < 2) {
      const ms = tries ? 15000 : 5000;
      setStatus(`game site is busy (HTTP ${r.status}), trying again in ${ms / 1000}s…`);
      nextSlot = Math.max(nextSlot, Date.now() + ms);
      await sleep(ms);
      return get(q, t, c, o, l, tries + 1);
    }
    if (!r.ok) {
      const msg = r.status >= 500 ? `the game site is down or busy right now (HTTP ${r.status}). Try again in a few minutes`
        : `site said HTTP ${r.status}`;
      const err = new Error(msg); err.status = r.status; throw err;
    }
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
  const unb64 = t => Uint8Array.from(atob(t), ch => ch.charCodeAt(0));
  async function decryptHook(enc, pass) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'PBKDF2', salt: unb64(enc.salt), iterations: 100000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(enc.iv) }, key, unb64(enc.ct));
    return new TextDecoder().decode(pt);
  }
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
  // Display names never show gamertag numbers: "MATROB#114" -> "MATROB"
  const strip = n => n == null ? n : String(n).replace(/#\d+$/, '');
  const crew = (full.crew || []).map(c => ({ key: c.key, name: strip(c.name) }));   // [{key, name}]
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
    if (m) cur[`${b.cls.name}|${b.track.name}|${m.key}`] = { ms: e.timeMs, rank: e.rank, worldRank: e.worldRank, name: m.name, setOn: e.recordedAt || '' };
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

  let feed = (db.feed || []).map(f => Object.assign({}, f, { rider: strip(f.rider), from: strip(f.from) }));
  let newEvents = [];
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
        worldRank: v.worldRank || null,
        leaderNow: !!(after[board] && after[board].key === key),                      // now fastest of the boys here
        ausTop: v.rank === 1 && (!p || p.rank !== 1),                                   // new Aussie #1
        wr: v.worldRank === 1 && (!p || p.worldRank !== 1),                             // new world record
      });
    });
    newEvents = events;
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
      rank: e.rank, worldRank: e.worldRank, rider: strip(e.gamertag || e.displayName || '(unknown)'), country: e.country || '',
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
    'Steam': [['Rider', 'Steam name', 'MTG hours', 'Last 2 weeks (h)', 'Playing now', 'Profile private?']]
      .concat(Object.keys(steam.players).map(n => { const x = steam.players[n]; return [n, x.steamName, x.hours == null ? '' : x.hours, x.hours2w, x.playing || '', x.private ? 'yes' : '']; })),
  };
  // Tabs from the old version of the sheet script, cleared so they don't show stale data.
  ['Boards', 'Riders', 'Crew Overall', 'Rank History', 'Rider Pages', 'Rider Page Text'].forEach(n => { tabs[n] = [['No longer used. Safe to delete this tab.']]; });

  setStatus('saving…');
  // Keep PB comments posted from the app: re-read them right before saving, so a
  // comment written while this sync was running isn't lost.
  let comments = (db.app && db.app.comments) || [];
  let discordEnc = st.discordEnc || null;
  let discordPosted = st.discordPosted || [];
  let discordClaim = st.discordClaim || null;
  try {
    const latest = await sheetGet();
    comments = (latest.db && latest.db.app && latest.db.app.comments) || comments;
    discordEnc = (latest.db && latest.db.state && latest.db.state.discordEnc) || discordEnc;
    discordPosted = (latest.db && latest.db.state && latest.db.state.discordPosted) || discordPosted;
    discordClaim = (latest.db && latest.db.state && latest.db.state.discordClaim) || discordClaim;
  } catch (e) {}
  // Discord: only post top-time changes nobody has posted yet (two syncs at once won't double up).
  // The list is saved with this sync *before* posting, so a second sync sees it and skips.
  const evKey = f => `${f.cls}|${f.track}|${f.rider}|${f.newMs}`;
  const toPost = newEvents.filter(f => f.leaderNow && !discordPosted.includes(evKey(f)));
  discordPosted = discordPosted.concat(toPost.map(evKey)).slice(-300);
  const myClaim = Math.random().toString(36).slice(2);
  if (toPost.length) discordClaim = myClaim;   // if two syncs race, whoever saves last does the posting
  app.comments = comments.map(c => Object.assign({}, c, { by: strip(c.by) }));
  await sheetPost({
    action: 'save',
    count,
    db: { app, feed, state: { snap: cur, rankHist: hist, lastRank, noTime, lastTotal, regionQ, steamIds, discordEnc, discordPosted, discordClaim } },
    tabs,
  });

  /* ---------- Discord PB alerts (optional) ----------
     The webhook link is saved in the sheet encrypted with your sync key (setup page), and is posted
     to straight from this browser: Discord rate-limits Google's shared servers, so the sheet can't.
     Only runs after the save worked, so a failed sync never announces anything. */
  // Only post when the fastest time among the boys changes on a track (new leader, or the leader got faster).
  const topChanges = toPost;
  if (topChanges.length && discordEnc) {
    try {
      await sleep(2500);
      const check = await sheetGet();
      if (((check.db || {}).state || {}).discordClaim !== myClaim) throw new Error('another sync is posting this');
      setStatus('posting PBs to Discord…');
      const hook = await decryptHook(discordEnc, ctx.KEY);
      const APP = 'https://matrobinson1993.github.io/MTG-Leaderboard/';
      const nm = n => String(n || '').replace(/#\d+$/, '');   // MATROB#114 -> MATROB
      const line = f => {
        const gain = f.oldMs == null ? '' : ` (−${((f.oldMs - f.newMs) / 1000).toFixed(3)}s)`;
          if (f.tookCrown) return `👑 **${nm(f.rider)}** took the crown on **${f.track}** (${f.cls}) from ${nm(f.from)}: ${fmt(f.newMs)}${gain}`;
        if (f.oldMs == null) return `🆕 **${nm(f.rider)}** set a first time on **${f.track}** (${f.cls}): ${fmt(f.newMs)}`;
        return `⏱️ **${nm(f.rider)}** lowered the top time on **${f.track}** (${f.cls}): ${fmt(f.newMs)}${gain}`;
      };
      // Australian #1 or world record: full-caps hype up top.
      const up = t => String(t).toUpperCase();
      const hype = topChanges.filter(f => f.ausTop || f.wr).map(f => f.wr
        ? `🌍🌍🌍 **HOLY FUCK. WORLD RECORD.** 🌍🌍🌍\n**${up(nm(f.rider))}** IS THE **FASTEST HUMAN ON THE PLANET** ON **${up(f.track)}** (${f.cls})!!! ${fmt(f.newMs)} 🏆🐐🔥\nTHE WHOLE WORLD IS RACING FOR SECOND.`
        : `🚨🚨🚨 **HOLY FUCK** 🚨🚨🚨\n**${up(nm(f.rider))}** JUST WENT **AUSTRALIAN NUMBER ONE** ON **${up(f.track)}** (${f.cls})!!! ${fmt(f.newMs)} 🇦🇺🏆🐐\nFASTEST IN THE COUNTRY. EVERYONE ELSE IS RACING FOR SECOND.`);
      let content = (hype.length ? hype.join('\n\n') + '\n\n' : '') + topChanges.slice(0, 15).map(line).join('\n');
      if (topChanges.length > 15) content += `\n…and ${topChanges.length - 15} more`;
      content += `\n<${APP}>`;
      // Fastest of the boys on every track, one embed per class.
      const embeds = CLASSES.map(cls => ({
        title: `👑 ${cls.name}: fastest on each track`,
        color: cls.name === '250F' ? 0xff5a1f : 0x2ec4ff,
        description: appBoards.filter(b => b.cls === cls.name).map(b => {
          const best = [...b.crew].sort((x, y) => x.ms - y.ms)[0];
          return best ? `**${b.track}**: ${nm(best.crew)} ${best.time}` : `**${b.track}**: no times yet`;
        }).join('\n'),
      }));
      const body = JSON.stringify({ username: 'The Boys · MTG', content: content.slice(0, 1990), embeds });
      await fetch(hook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });   // one attempt only
    } catch (e) { /* Discord problems never break the sync */ }
  }
  window.__mxCoreRunning = false;
  return { count, secs: Math.round((Date.now() - t0) / 1000) };
})
