// Source reader. Run `node extension/build.js` after changing this file.
// Reads Outlook folder unread counts from the work mail tab. Meetings come from the Mac mini instead of an Outlook calendar tab.
// No email bodies or attendees. Private appointments are redacted. Nothing is uploaded.
(() => {
  // After the add-on is reloaded or updated, copies already running in open tabs lose their connection.
  // Stop quietly instead of logging "Extension context invalidated" every 30 seconds.
  const alive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (e) { return false; } };
  const timers = [];
  const every = (fn, ms) => timers.push(setInterval(() => { if (!alive()) { timers.forEach(clearInterval); return; } fn(); }, ms));
  const put = obj => { try { if (alive()) Promise.resolve(chrome.storage.local.set(obj)).catch(() => {}); } catch (e) { /* context lost during reload */ } };
  const DEFAULTS = { folders: [{ match: "Inbox", label: "Inbox unread" }] };
  const norm = t => t.replace(/\s+/g, " ").trim();
  const bare = t => norm(t).replace(/^[^A-Za-z0-9]+/, "").toLowerCase();

  async function cfg() {
    if (!alive()) return { ...DEFAULTS };
    const { cc_cfg } = await chrome.storage.local.get("cc_cfg").catch(() => ({}));
    return { ...DEFAULTS, ...(cc_cfg || {}) };
  }

  async function scanMail() {
    const rows = [...document.querySelectorAll('[role="treeitem"]')];
    if (!rows.length) return;                       // folder pane not rendered yet
    const { folders } = await cfg();
    const out = folders.map(f => {
      const want = f.match.toLowerCase();
      const named = rows.map(r => {
        const num = [...r.querySelectorAll("span,div")].filter(k => !k.children.length && /^\d{1,6}$/.test(k.textContent.trim()));
        const raw = norm(r.innerText);
        const name = bare(raw.replace(/\b(selected|unread|items?)\b/gi, "").replace(/\[\d+\]/g, "").replace(/\s\d{1,6}\s*$/, ""));
        return { name, n: num.length ? parseInt(num[num.length - 1].textContent.trim(), 10) : 0 };
      });
      const hit = named.find(x => x.name === want) || named.find(x => x.name.includes(want));
      return hit ? { label: f.label, n: hit.n } : { label: f.label, n: null };
    }).filter(x => x.n !== null);
    if (out.length) put({ cc_mail: { ts: Date.now(), folders: out } });
  }

  function tick() {
    try {
      if (location.pathname.startsWith("/mail")) scanMail().catch(() => {});
    } catch (e) { /* page changed under us; try again next tick */ }
  }
  setTimeout(tick, 6000);
  document.addEventListener("resume", () => { if (alive()) tick(); });   // tab woke up from sleep: count right away
  every(tick, 30000);

  // The calendar now comes from the Mac mini, so this script never drives or reloads an Outlook calendar tab.
})();
