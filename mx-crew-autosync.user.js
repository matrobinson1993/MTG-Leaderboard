// ==UserScript==
// @name         MX Crew Auto-Sync
// @namespace    mtg-leaderboard
// @version      1.2
// @description  While the Motocross The Game leaderboard is open, sends the latest times to your Google Sheet every 5 minutes.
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

  async function sync() {
    const boards = [];
    let n = 0;
    for (const c of CLASSES) for (const t of TRACKS) {
      status = `reading ${++n}/12…`; paint();
      const r = await fetch(`/api/leaderboard?mode=TimeAttack&type=global&track=${t}&circuit=0&category=${c}&offset=0&limit=500`,
        { credentials: 'include', cache: 'no-store' });
      if (!r.ok) throw new Error(`site said HTTP ${r.status}`);
      const j = await r.json();
      boards.push({
        trackId: t, cls: c, total: j.total,
        entries: (j.entries || []).map(e => ({
          rank: e.rank, playerId: e.playerId, displayName: e.displayName, gamertag: e.gamertag,
          country: e.country, platform: e.platform, timeMs: e.timeMs, bestLapMs: e.bestLapMs,
          penaltyMs: e.penaltyMs, crashes: e.crashes, incidentPoints: e.incidentPoints,
          bikeModel: e.bikeModel, recordedAt: e.recordedAt,
        })),
      });
      await sleep(400);
    }
    status = 'sending…'; paint();
    const res = await post(JSON.stringify({ key: KEY, boards }));
    if (!res.ok) {
      if (res.error === 'Wrong sync key') GM_setValue('syncKey', '');   // ask again next time
      throw new Error(res.error || 'sheet rejected the data');
    }
    return res.count;
  }

  (async () => {
    await sleep(ONE_SHOT ? 1000 : 3000);       // let the page settle
    try {
      const count = await sync();
      status = `✓ ${count.toLocaleString()} times at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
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
