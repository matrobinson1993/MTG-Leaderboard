// ==UserScript==
// @name         MX Crew Auto-Sync
// @namespace    mtg-leaderboard
// @version      2.0
// @description  Syncs The Boys' Motocross The Game times to your Google Sheet. The sync logic is downloaded fresh from GitHub each run, so it never needs updating.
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
// @connect      matrobinson1993.github.io
// @connect      api.steampowered.com
// @connect      steamcommunity.com
// @run-at       document-idle
// @noframes
// ==/UserScript==

/*
 * This is only a small loader. Each run it downloads sync-core.js from the app's GitHub
 * site and runs it, so all sync changes go live without updating this script.
 */
(function () {
  'use strict';

  /* ====== SETTINGS ====== */
  const EXEC = 'https://script.google.com/macros/s/AKfycbyqehIo-a8fyIaTblepnb3pqqM9ah_jyGov4V3kvOqTLhRYvnkifqc7GRz-5rz3jlUx/exec';
  const CORE_URL = 'https://matrobinson1993.github.io/MTG-Leaderboard/sync-core.js';
  const EVERY_MIN = 5;                      // when left open: sync + reload interval
  /* ====================== */

  // Sync key is asked for once and saved on this device only.
  let KEY = GM_getValue('syncKey', '');
  if (!KEY) {
    KEY = (prompt('MX Auto-Sync: enter your sync key (one time only)') || '').trim();
    if (!KEY) return;
    GM_setValue('syncKey', KEY);
  }

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const ONE_SHOT = new URLSearchParams(location.search).has('mxsync');   // opened by the app's Sync button

  // Status badge
  const box = document.createElement('div');
  box.style.cssText = 'position:fixed;z-index:2147483647;right:12px;bottom:12px;max-width:calc(100vw - 24px);background:#16181c;color:#fff;' +
    'border:2px solid #ff5a1f;border-radius:10px;padding:8px 12px;font:600 13px system-ui,sans-serif;' +
    'box-shadow:0 6px 24px rgba(0,0,0,.5);pointer-events:none';
  document.body.appendChild(box);
  let status = 'starting…';
  const nextAt = Date.now() + EVERY_MIN * 60000;
  const paint = () => {
    const s = Math.max(0, Math.round((nextAt - Date.now()) / 1000));
    box.textContent = ONE_SHOT ? `MX Sync: ${status}`
      : `MX Auto-Sync: ${status} · next in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  setInterval(paint, 1000);
  const setStatus = t => { status = t; paint(); };

  function request(o) {
    return new Promise((resolve, reject) => GM_xmlhttpRequest({
      method: o.method || 'GET', url: o.url, data: o.data, headers: o.headers || {}, timeout: o.timeout || 60000,
      onload: r => resolve({ status: r.status, text: r.responseText }),
      onerror: () => reject(new Error('could not reach ' + new URL(o.url).hostname)),
      ontimeout: () => reject(new Error(new URL(o.url).hostname + ' timed out')),
    }));
  }

  async function loadCore() {
    const r = await request({ url: CORE_URL + '?t=' + Date.now(), timeout: 30000 });
    if (r.status !== 200) throw new Error('could not download the sync code (HTTP ' + r.status + ')');
    return (0, eval)(r.text);   // sync-core.js is a single function expression
  }

  (async () => {
    await sleep(ONE_SHOT ? 800 : 3000);   // let the page settle
    let ok = false;
    try {
      setStatus('loading…');
      const run = await loadCore();
      const res = await run({ EXEC, KEY, request, setStatus, sleep });
      ok = true;
      setStatus(`✓ synced in ${res.secs}s at ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    } catch (e) {
      if (/Wrong sync key/.test(e.message)) GM_setValue('syncKey', '');   // ask again next time
      setStatus(`✗ ${e.message}`);
    }
    if (ONE_SHOT) {
      if (ok) {
        setStatus(status + ' · back to the app…');
        await sleep(1200);
        window.close();
        await sleep(800);
        setStatus('✓ done. Switch back to the app tab.');
      }
      return;
    }
    setTimeout(() => location.reload(), Math.max(10000, nextAt - Date.now()));
  })();
})();
