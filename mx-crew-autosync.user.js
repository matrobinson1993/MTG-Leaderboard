// ==UserScript==
// @name         MX Crew Auto-Sync
// @namespace    mtg-leaderboard
// @version      1.6
// @description  Sends Australian Time Attack times from the Motocross The Game leaderboard to your Google Sheet.
// @match        https://www.motocrossthegame.com/leaderboard*
// @match        https://motocrossthegame.com/leaderboard*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        window.close
// @downloadURL  https://matrobinson1993.github.io/MTG-Leaderboard/mx-crew-autosync.user.js
// @updateURL    https://matrobinson1993.github.io/MTG-Leaderboard/mx-crew-autosync.user.js
// @connect      script.google.com
// @connect      script.googleusercontent.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

(function () {
  'use strict';

  /* ====== SETTINGS ====== */
  const EXEC = 'https://script.google.com/macros/s/AKfycbyqehIo-a8fyIaTblepnb3pqqM9ah_jyGov4V3kvOqTLhRYvnkifqc7GRz-5rz3jlUx/exec';
  // Sync key is asked for once and saved on this device only (not in this file).
  let KEY = GM_getValue('syncKey', '');
  if (!KEY) {
    KEY = (prompt('MX Auto-Sync: enter your sync key (one time only)') || '').trim();
    if (!KEY) return;
    GM_setValue('syncKey', KEY);
  }
  const EVERY_MIN = 5;                      // sync + reload interval
  const TOP_N = 25;                         // top times per board (the app shows 25)
  const REGION = 'AU';                      // only riders from this country (2-letter code)
  /* ====================== */

  const TRACKS = ['swedishmidsummercarnage', 'linkopings_ms', 'rodeby_ck', 'green_peaks', 'pacific_crown', 'estrella_mx'];
  const CLASSES = ['C250F', 'C450F'];
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Small status badge in the corner
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;z-index:2147483647;right:12px;bottom:12px;background:#16181c;color:#fff;' +
    'border:2px solid #ff5a1f;border-radius:10px;padding:8px 12px;font:600 13px system-ui,sans-serif;' +
    'box-shadow:0 6px 24px rgba(0,0,0,.5);pointer-events:none';
  document.body.appendChild(box);
  let status = 'starting…';
  let secs = '';
  // Opened by the app's "Sync times" button: sync once, then close this tab.
  const ONE_SHOT = new URLSearchParams(location.search).has('mxsync');
  let nextAt = Date.now() + EVERY_MIN * 60000;
  const paint = () => {
    const s = Math.max(0, Math.round((nextAt - Date.now()) / 1000));
    box.textContent = ONE_SHOT ? `MX Sync: ${status}`
      : `MX Auto-Sync: ${status} · next in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  setInterval(paint, 1000);

  function post(body) {
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      method: 'POST', url: EXEC, data: body,
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      timeout: 60000,
      onload: r => { try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(new Error('sheet sent back an unexpected reply')); } },
      onerror: () => reject(new Error('could not reach the sheet')),
      ontimeout: () => reject(new Error('sheet timed out')),
    }));
  }

  // Reads your Crew list from the sheet feed, so the sync knows who to look for.
  function getCrew() {
    return new Promise(resolve => GM_xmlhttpRequest({
      method: 'GET', url: EXEC, timeout: 30000,
      onload: r => {
        try { const j = JSON.parse(r.responseText); resolve((j.crewKeys || j.crew || []).map(x => String(x).trim().toLowerCase()).filter(Boolean)); }
        catch (e) { resolve([]); }
      },
      onerror: () => resolve([]), ontimeout: () => resolve([]),
    }));
  }

  // Runs async tasks with at most `n` in flight at once.
  async function pool(tasks, n) {
    const out = []; let i = 0;
    await Promise.all(Array.from({ length: n }, async () => {
      while (i < tasks.length) { const k = i++; out[k] = await tasks[k](); }
    }));
    return out;
  }

  /* ---- Region (Australia only) ----
     The site's Country filter isn't documented, so on first run we try the likely ways of
     asking for one country and keep the first one that returns only that country's riders.
     If none work, we read the global board and keep just the region's riders (slower). */
  const CANDIDATES = [
    `type=global&country=${REGION}`, `type=country&country=${REGION}`, `type=national&country=${REGION}`,
    `type=global&countryCode=${REGION}`, `type=regional&region=${REGION}`, `type=global&region=${REGION}`,
    `type=country&countryCode=${REGION}`,
  ];
  const apiUrl = (q, t, c, o, l) => `/api/leaderboard?mode=TimeAttack&${q}&track=${t}&circuit=0&category=${c}&offset=${o}&limit=${l}`;
  // Paced requests: at most one every GAP_MS. If the site says "slow down" (HTTP 429),
  // wait as long as it asks (or 5s, 10s, 20s…) and try again.
  const GAP_MS = 400;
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
      const prev = status;
      status = `site asked us to slow down, waiting ${Math.round(ms / 1000)}s…`; paint();
      nextSlot = Math.max(nextSlot, Date.now() + ms);
      await sleep(ms);
      status = prev; paint();
      return get(q, t, c, o, l, tries + 1);
    }
    if (!r.ok) { const err = new Error(`site said HTTP ${r.status}`); err.status = r.status; throw err; }
    return r.json();
  }
  async function detectRegion() {
    for (const [t, c] of [['linkopings_ms', 'C250F'], ['swedishmidsummercarnage', 'C250F'], ['estrella_mx', 'C450F']]) {
      const g = await get('type=global', t, c, 0, 1);
      for (const q of CANDIDATES) {
        try {
          const j = await get(q, t, c, 0, 50);
          const list = j.entries || [];
          if (list.length && list.every(e => e.country === REGION) && (j.total || 0) < (g.total || 0)) return q;
        } catch (e) {
          if (!e.status || e.status === 429 || e.status >= 500) throw e;   // rate limit / outage: don't guess
          /* 4xx: that way isn't supported; try the next */
        }
      }
    }
    return 'filter';
  }

  async function sync() {
    const t0 = Date.now();
    const crewP = getCrew();                      // fetched while the boards load
    const isMatch = (e, k) => [e.gamertag, e.displayName].some(v => v && String(v).toLowerCase() === k);
    const slim = e => ({
      rank: e.rank, worldRank: e.rank, playerId: e.playerId, displayName: e.displayName, gamertag: e.gamertag,
      country: e.country, platform: e.platform, timeMs: e.timeMs, bestLapMs: e.bestLapMs,
      penaltyMs: e.penaltyMs, crashes: e.crashes, incidentPoints: e.incidentPoints,
      bikeModel: e.bikeModel, recordedAt: e.recordedAt,
    });

    let regionQ = GM_getValue('regionQ2', '');
    if (!regionQ) {
      status = `finding the ${REGION} filter (first run only)…`; paint();
      regionQ = await detectRegion();
      GM_setValue('regionQ2', regionQ);
    }
    const FILTER = regionQ === 'filter';

    // Where each crew rider was last time ("track|class|name" -> region rank), and boards where
    // a rider had no time ("track|class|name" -> board size when checked).
    const lastRank = GM_getValue('lastRank' + REGION, {});
    const noTime = GM_getValue('noTime' + REGION, {});
    const lastTotal = GM_getValue('lastTotal' + REGION, {});
    let done = 0;

    async function readBoard(t, c, crew) {
      const byPos = new Map();                    // region rank -> entry
      // Ranks are positions on the region's board; the global rank is kept as worldRank.
      const add = (list, offset) => list.forEach((e, i) => { const x = slim(e); x.rank = offset + i + 1; byPos.set(x.rank, x); });
      const id = k => `${t}|${c}|${k}`;
      const found = k => [...byPos.values()].some(e => isMatch(e, k));
      let total, sizeForNoTime;

      if (FILTER) {
        // No country filter on the site: read the global board in order, keeping only the
        // region's riders, until we have the top N and every crew rider (or reach the end).
        let off = 0, gTotal = Infinity;
        const mine = [];
        const haveAll = () => mine.length >= TOP_N && crew.every(k => mine.some(e => isMatch(e, k)) || noTime[id(k)] === gTotal);
        while (off < gTotal && !haveAll()) {
          const g = await get('type=global', t, c, off, 500);
          gTotal = g.total || 0;
          const list = g.entries || [];
          if (!list.length) break;
          mine.push(...list.filter(e => e.country === REGION));
          off += list.length;
        }
        add(mine, 0);
        total = off >= gTotal ? mine.length : Math.max(mine.length, lastTotal[id('')] || mine.length);
        lastTotal[id('')] = total;
        sizeForNoTime = gTotal;
      } else {
        const first = await get(regionQ, t, c, 0, TOP_N);
        if ((first.entries || []).some(e => e.country && e.country !== REGION)) {
          GM_setValue('regionQ2', '');             // site changed; re-detect next time
          throw new Error('country filter changed. Tap sync again');
        }
        total = first.total || 0;
        sizeForNoTime = total;
        add(first.entries || [], 0);
        let missing = crew.filter(k => !found(k) && noTime[id(k)] !== sizeForNoTime);

        // 1) Look where each missing rider was last time (one page around their old rank).
        const guesses = [...new Set(missing.filter(k => lastRank[id(k)]).map(k => Math.max(0, lastRank[id(k)] - 250)))];
        for (const off of guesses) {
          if (!missing.length) break;
          add((await get(regionQ, t, c, off, 500)).entries || [], off);
          missing = missing.filter(k => !found(k));
        }
        // 2) Still missing: scan the region's board, a few pages at a time.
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

      // Keep the top N plus crew riders only.
      const entries = [...byPos.values()].sort((a, b) => a.rank - b.rank)
        .filter(e => e.rank <= TOP_N || crew.some(k => isMatch(e, k)));
      crew.forEach(k => {
        const e = entries.find(x => isMatch(x, k));
        if (e) { lastRank[id(k)] = e.rank; delete noTime[id(k)]; } else noTime[id(k)] = sizeForNoTime;
      });
      status = `reading boards ${++done}/12…`; paint();
      return { trackId: t, cls: c, total, entries };
    }

    status = 'reading boards…'; paint();
    const crew = await crewP;
    const jobs = [];
    for (const c of CLASSES) for (const t of TRACKS) jobs.push(() => readBoard(t, c, crew));
    const boards = await pool(jobs, 3);   // requests are paced by get()
    GM_setValue('lastRank' + REGION, lastRank);
    GM_setValue('noTime' + REGION, noTime);
    GM_setValue('lastTotal' + REGION, lastTotal);

    status = 'sending…'; paint();
    const res = await post(JSON.stringify({ key: KEY, boards }));
    if (!res.ok) {
      if (res.error === 'Wrong sync key') GM_setValue('syncKey', '');   // ask again next time
      throw new Error(res.error || 'sheet rejected the data');
    }
    secs = ((Date.now() - t0) / 1000).toFixed(0);
    return res.count;
  }

  (async () => {
    await sleep(ONE_SHOT ? 1000 : 3000);       // let the page settle
    try {
      const count = await sync();
      status = `✓ synced in ${secs}s at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
    } catch (e) {
      status = `✗ ${e.message}`;
    }
    paint();
    if (ONE_SHOT) {
      if (status.startsWith('✓')) {
        status += ' · back to the app…'; paint();
        await sleep(1200);
        window.close();
        await sleep(800);
        status = '✓ done. Switch back to the app tab.'; paint();   // if the browser kept the tab open
      }
      return;
    }
    // Reload on schedule; the script runs again on the fresh page.
    setTimeout(() => location.reload(), Math.max(10000, nextAt - Date.now()));
  })();
})();
