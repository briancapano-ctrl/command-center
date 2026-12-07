// Pure, tested parsers shared by the work readers. No network calls or browser storage here.
(() => {
  const clean = x => String(x || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const clip = (x, n) => clean(x).replace(/\s*\+\d+\s*$/g, "").slice(0, n);
  function calendarLabel(label) {
    const l = clean(label);
    // Real appointment labels begin with a title. Empty selectedInterval time slots do not.
    const m = l.match(/^(.+?), (\d{1,2}:\d{2}\s?[AP]M) to (\d{1,2}:\d{2}\s?[AP]M), (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), ([A-Za-z]+ \d{1,2}, \d{4})(?:, (.*))?$/i);
    const ad = !m && l.match(/^(.+?), All day(?: event)?, (?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), ([A-Za-z]+ \d{1,2}, \d{4})(?:, (.*))?$/i);
    if (!m && !ad) return null;
    let s, e, title, tail;
    if (m) {
      title = m[1]; tail = m[5] || "";
      s = new Date(`${m[4]} ${m[2]}`); e = new Date(`${m[4]} ${m[3]}`);
      if (+e < +s) e.setDate(e.getDate() + 1);
    } else {
      title = ad[1]; tail = ad[3] || "";
      s = new Date(`${ad[2]} 00:00`); e = new Date(s); e.setDate(e.getDate() + 1);
    }
    if (isNaN(s) || isNaN(e) || !clean(title)) return null;
    const privateItem = /\bprivate\b/i.test(l);
    const loc = clean(tail.split(",")[0]);
    return {
      s: s.toISOString(), e: e.toISOString(), title: privateItem ? "Private appointment" : clip(title, 200),
      location: privateItem || /^(By |Busy|Free|Tentative|Out of office|Recurring|Exception|Working elsewhere|Private)/i.test(loc) ? "" : clip(loc, 120),
      private: privateItem, allDay: !!ad
    };
  }
  function calendar(root) {
    const main = root.querySelector('main,[role="main"]');
    if (!main) return [];
    const seen = new Set(), events = [];
    main.querySelectorAll('[role="button"][aria-label]').forEach(el => {
      if (/^selectedInterval/i.test(el.id || "")) return;
      const x = calendarLabel(el.getAttribute("aria-label"));
      if (!x) return;
      const key = x.s + x.e + x.title;
      if (!seen.has(key)) { seen.add(key); events.push(x); }
    });
    return events.sort((a, b) => Date.parse(a.s) - Date.parse(b.s));
  }
  function briefing(root, href) {
    const outputs = [...root.querySelectorAll('[data-testid="chatOutput"],[data-testid="markdown-reply"]')];
    let last = null, start = null;
    for (let i = outputs.length - 1; i >= 0 && !start; i--) {
      const h = [...outputs[i].querySelectorAll("h1,h2,h3")].find(e => /briefing|digest|command center/i.test(e.textContent));
      if (h) { last = outputs[i]; start = h; }
    }
    if (!start) return null;
    const heads = [...last.querySelectorAll("h1,h2,h3")];
    // Items are headings that start with a red/orange/yellow circle, or the newer digest format "Account | P1 | STATUS".
    const tier = t => { const m = clean(t).match(/\|\s*P([123])\s*(?:\||$)/i); return m ? m[1] : ""; };
    const priorities = heads.slice(heads.indexOf(start) + 1).filter(h => /^[🔴🟠🟡]/u.test(clean(h.textContent)) || tier(h.textContent));
    // Daily digest format (Nov 23 onward): "2. TOP 3 MOVES" followed by a list of "P1 | Account: action" items,
    // or, on a degraded run, plain "Account: verified change" items.
    const moves = heads.slice(heads.indexOf(start) + 1).find(h => /TOP\s*(?:\d+|three)?\s*MOVES/i.test(h.textContent));
    if (!priorities.length && moves) {
      const lis = [];
      for (let n = moves.nextElementSibling; n && !/^H[1-3]$/.test(n.tagName); n = n.nextElementSibling) {   // stop at the next section ("Also surfaced", "3. TODAY")
        if (n.tagName === "LI") lis.push(n); else lis.push(...n.querySelectorAll("li"));
      }
      const degraded = /degraded/i.test(clean(moves.nextElementSibling ? moves.nextElementSibling.textContent : ""));
      const items = lis.slice(0, 10).map(li => {
        const raw = clean(li.textContent), t = (raw.match(/^P([123])\s*\|/i) || [])[1] || "";
        const body = raw.replace(/^P[123]\s*\|\s*/i, ""), cut = body.indexOf(": ");
        return {
          level: t === "1" ? "urgent" : t === "2" || !t ? "watch" : "low",
          title: clip(cut > 0 && cut < 90 ? body.slice(0, cut) : body, 220),
          summary: clip(cut > 0 && cut < 90 ? body.slice(cut + 2) : "", 460),
          action: ""
        };
      });
      // A manual run's heading has no date ("Morning Sales Command Center complete"); take it from "BRIEFING-DATA | 2026-12-04 02:00".
      let title = clip(start.textContent, 180);
      if (!digestDate(title)) { const m = clean(last.textContent).match(/BRIEFING-DATA\s*\|\s*(20\d\d-\d\d-\d\d(?:\s+\d{1,2}:\d\d)?)/); if (m) title = clip(title + " — " + m[1], 180); }
      return {
        title, items, degraded,
        red: items.filter(x => x.level === "urgent").length,
        orange: items.filter(x => x.level === "watch").length,
        yellow: items.filter(x => x.level === "low").length,
        href: /^https:\/\/(?:m365|copilot)\.cloud\.microsoft\/chat\/conversation\//.test(href || "") ? href.split("#")[0] : ""
      };
    }
    const items = priorities.map((h, i) => {
      const raw = clean(h.textContent), t = tier(raw), level = raw.startsWith("🔴") || t === "1" ? "urgent" : raw.startsWith("🟠") || t === "2" ? "watch" : "low";
      const nodes = [...last.querySelectorAll("h1,h2,h3,p,li")];
      const begin = nodes.indexOf(h), end = priorities[i + 1] ? nodes.indexOf(priorities[i + 1]) : nodes.length;
      const body = nodes.slice(begin + 1, end);
      const actionAt = body.findIndex(e => /(?:Monday|next|today|tomorrow)\s+action|next step|recommended action|recommendation/i.test(e.textContent));
      const actionNodes = actionAt < 0 ? [] : body.slice(actionAt, actionAt + 5).filter(e => e.tagName === "P" || e.tagName === "LI");
      const context = body.filter(e => e.tagName === "P" && !/^\s*(?:Monday|next|today|tomorrow)\s+action/i.test(e.textContent)).slice(0, 2);
      return {
        level, title: clip(raw.replace(/^[^A-Za-z0-9]+/, "").replace(/^\d+[.)]\s*/, ""), 220),
        summary: clip(context.map(e => e.textContent).join(" "), 460),
        action: clip(actionNodes.map(e => e.textContent).join(" "), 440)
      };
    });
    return {
      title: clip(start.textContent, 180), items: items.slice(0, 20),
      red: items.filter(x => x.level === "urgent").length,
      orange: items.filter(x => x.level === "watch").length,
      yellow: items.filter(x => x.level === "low").length,
      href: /^https:\/\/(?:m365|copilot)\.cloud\.microsoft\/chat\/conversation\//.test(href || "") ? href.split("#")[0] : ""
    };
  }
  // The digest's own date from its heading, e.g. "ALLBRIDGE DAILY DIGEST — December 1, 2026" or "2026-11-23 ...". 0 if none.
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  function digestDate(title, now) {
    const t = String(title || ""), n = now || new Date();
    let d = null, rest = "";
    let m = t.match(/\b(20\d\d)-(\d\d)-(\d\d)\b/);
    if (m) { d = new Date(+m[1], +m[2] - 1, +m[3]); rest = t.slice(m.index + m[0].length); }
    else {
      m = t.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept|Sep|Oct|Nov|Dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(20\d\d))?/i);
      if (!m) return 0;
      d = new Date(m[3] ? +m[3] : n.getFullYear(), MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()), +m[2]);
      if (!m[3] && d.getTime() > n.getTime() + 86400000) d.setFullYear(d.getFullYear() - 1);
      rest = t.slice(m.index + m[0].length);
    }
    if (isNaN(d.getTime())) return 0;
    // The run time after the date ("6:43 AM ET", "02:00") breaks ties between two runs on the same day.
    const tm = rest.match(/\b(\d{1,2}):(\d\d)\s*(AM|PM)?/i);
    if (tm) { let h = +tm[1] % (tm[3] ? 12 : 24); if (tm[3] && /pm/i.test(tm[3])) h += 12; d.setHours(h, +tm[2], 0, 0); }
    return d.getTime();
  }
  // Date of the newest weekday digest that should exist by now. The scheduled prompt runs at 7:00 AM.
  function expectedDigest(nowMs) {
    const d = new Date(nowMs);
    if (d.getHours() * 60 + d.getMinutes() < 7 * 60 + 15) d.setDate(d.getDate() - 1);
    while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  // Where the add-on's own Copilot tab should go next, or null to stay put.
  // It moves only when the tab is out of sight, you have not used it for 20 minutes, at most once per 5 minutes,
  // and only while the newest digest it has is older than the one expected today. Each chat is rechecked at most hourly.
  function plan(o) {
    if (o.hidden !== true) return null;
    if (o.now - (o.touchedAt || 0) < 20 * 60000) return null;
    if (o.now - (o.lastNav || 0) < (o.here ? 5 * 60000 : 30000)) return null;   // on the chat list, open the chat right away
    if ((o.best || 0) >= o.expected) return null;
    const fresh = id => o.checked && o.checked[id] && o.now - o.checked[id] < 60 * 60000;
    const next = (o.candidates || []).find(c => !fresh(c.id));
    if (!next) return null;
    return next.id === o.here ? { reload: true } : { go: next.href };
  }
  globalThis.CCWorkParse = { calendarLabel, calendar, briefing, digestDate, expectedDigest, plan };
})();
