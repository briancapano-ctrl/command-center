// Source reader. Run `node extension/build.js` after changing this file.
// Finds the newest daily digest across your recent Copilot briefing chats and extracts its priorities.
// Browser-local only. Never sends a prompt or any Command Center data to Copilot.
(() => {
  // After the add-on is reloaded or updated, copies already running in open tabs lose their connection.
  // Stop quietly instead of logging "Extension context invalidated" every 30 seconds.
  const alive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; } };
  const timers = [];
  const every = (fn, ms) => timers.push(setInterval(() => { if (!alive()) { timers.forEach(clearInterval); return; } fn(); }, ms));
  const get = keys => { try { return Promise.resolve(chrome.storage.local.get(keys)).catch(() => ({})); } catch (e) { return Promise.resolve({}); } };
  const set = obj => { try { return alive() ? Promise.resolve(chrome.storage.local.set(obj)).catch(() => {}) : Promise.resolve(); } catch (e) { return Promise.resolve(); } };
  const CANDIDATE = /briefing|digest|command center/i;   // chat titles that can hold the morning digest
  const NOT_BRIEFING = /code|automation|prompt|template|setup|instruction|build|request/i;   // "Briefing Request" chats are the on-demand agent, not the digest
  const idOf = href => ((String(href || "").match(/\/conversation\/([0-9a-f-]{36})/i) || [])[1] || "").toLowerCase();
  const P = () => globalThis.CCWorkParse;

  let lane = null, markedId = "", touchAt = 0;
  // Copilot shows an old saved copy when a chat is opened by its address; opening it from Copilot's own
  // chat list loads the latest replies. So the add-on goes to the list and clicks, like you would.
  const LIST = "https://copilot.cloud.microsoft/chat/all?redirfrom=mcmToCcm#cc-lane";
  const linkFor = id => [...document.querySelectorAll('a[href*="/conversation/"]')].find(a => idOf(a.href) === id);
  async function isLane() {
    if (lane !== null) return lane;
    if (sessionStorage.getItem("cc_lane") === "1") return (lane = true);
    try { const r = await chrome.runtime.sendMessage({ cc: "am-lane" }); lane = !!(r && r.lane); } catch (e) { return false; }   // ask again next tick
    if (lane) sessionStorage.setItem("cc_lane", "1");
    return lane;
  }
  // Remember when you last used this tab, so the add-on never moves it while you are working in it.
  const touch = () => { const n = Date.now(); if (lane && n - touchAt > 30000) { touchAt = n; set({ cc_copilot_touch: n }); } };
  for (const ev of ["pointerdown", "keydown", "wheel"]) addEventListener(ev, touch, { passive: true, capture: true });

  // Briefing-type chats in the sidebar, most recent first (top 4), plus the chat holding the digest shown now.
  function candidates(currentChat) {
    const seen = new Set(), out = [];
    for (const a of document.querySelectorAll('a[href*="/conversation/"]')) {
      const id = idOf(a.href), t = (a.textContent || a.getAttribute("aria-label") || "").trim();
      if (!id || seen.has(id) || !CANDIDATE.test(t) || NOT_BRIEFING.test(t)) continue;
      seen.add(id); out.push({ id, href: a.href.split("#")[0] });
      if (out.length >= 4) break;
    }
    const cid = idOf(currentChat);
    if (cid && !seen.has(cid)) out.push({ id: cid, href: currentChat });
    return out;
  }

  let busy = false;
  async function tick() {
    if (busy || !P()) return;
    busy = true;
    try {
      if (!(await isLane())) return;
      const now = Date.now(), here = idOf(location.href), chat = location.href.split("#")[0];
      const st = await get(["cc_copilot", "cc_copilot_scan", "cc_copilot_touch"]);
      const scan = st.cc_copilot_scan || { checked: {}, lastNav: 0 };
      for (const k of Object.keys(scan.checked)) if (now - scan.checked[k] > 86400000) delete scan.checked[k];
      if (here && markedId !== here) { markedId = here; scan.checked[here] = now; }
      const stored = st.cc_copilot || null, storedChat = stored ? (stored.chat || stored.href || "") : "";
      let best = stored ? P().digestDate(stored.title, new Date(now)) : 0;
      const b = here ? P().briefing(document, location.href) : null;
      if (b) {
        // Only a digest dated the same day or newer replaces the one shown. A chat opened by its address can show an
        // old saved copy, so even the same chat must not replace today's digest with an older one.
        const d = P().digestDate(b.title, new Date(now));
        if (!stored || d >= best) { await set({ cc_copilot: { ...b, chat, ts: now, schema: 2 } }); best = Math.max(best, d); }
        else await set({ cc_copilot: { ...stored, ts: now } });   // reader is alive; keep the newer digest
      } else if (stored) await set({ cc_copilot: { ...stored, ts: now } });
      const p = P().plan({
        here, candidates: candidates(storedChat), checked: scan.checked, best, expected: P().expectedDigest(now), now,
        hidden: document.visibilityState === "hidden", touchedAt: st.cc_copilot_touch || 0, lastNav: scan.lastNav
      });
      if (p) scan.lastNav = now;
      await set({ cc_copilot_scan: scan });
      if (p && p.reload) location.href = LIST;
      else if (p && p.go) { const a = here ? null : linkFor(idOf(p.go)); if (a) a.click(); else location.href = LIST; }
    } catch (e) { /* retry next tick */ } finally { busy = false; }
  }
  setTimeout(tick, 7000);
  document.addEventListener("resume", () => { if (alive()) tick(); });   // tab woke up from sleep
  document.addEventListener("visibilitychange", () => { if (alive()) tick(); });
  every(tick, 30000);
})();
