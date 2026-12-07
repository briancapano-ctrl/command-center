const { test, expect } = require("playwright/test");
const fs = require("fs");
const vm = require("vm");
const parser = fs.readFileSync(require("path").join(__dirname, "../extension/work_parse.js"), "utf8");

test("Calendar uses appointments, not empty selected time slots", async ({ page }) => {
  await page.setContent(`<main>
    <div role="button" id="selectedInterval_id__1" aria-label="11:15 PM to 11:30 PM, Sunday, November 08, 2026"></div>
    <div role="button" aria-label="Planning, with the team, 9:00 AM to 9:30 AM, Monday, November 09, 2026, Microsoft Teams Meeting, Busy"></div>
    <div role="button" aria-label="Hidden title, 10:00 AM to 10:30 AM, Monday, November 09, 2026, Secret room, Private, Busy"></div>
    <div role="button" aria-label="Holiday, all day event, Wednesday, November 11, 2026, United States, Free"></div>
    </main>`);
  await page.addScriptTag({ content: parser });
  const events = await page.evaluate(() => CCWorkParse.calendar(document));
  expect(events).toHaveLength(3);
  expect(events[0].title).toBe("Planning, with the team");
  expect(events[1].title).toBe("Private appointment");
  expect(events[1].location).toBe("");
  expect(events[2].allDay).toBe(true);
});

test("Briefing selects the latest briefing reply and extracts priorities", async ({ page }) => {
  await page.setContent(`<div data-testid="markdown-reply"><h2>Daily Sales Briefing | Sample date</h2>
    <h1>🔴 1. Example Property: resolve an outage</h1><p>Verified context in the original briefing.</p>
    <h3>Monday action</h3><p>Check the technical resolution before following up.</p>
    <h2>🟠 2. Example Portfolio: prepare a quote</h2><p>Pricing is pending.</p>
    <h3>Next step</h3><p>Confirm the delivery date.</p></div>
    <div data-testid="markdown-reply"><h2>A later unrelated response</h2><p>No briefing here.</p></div>`);
  await page.addScriptTag({ content: parser });
  const b = await page.evaluate(() => CCWorkParse.briefing(document, "https://m365.cloud.microsoft/chat/conversation/example"));
  expect(b.items).toHaveLength(2);
  expect([b.red, b.orange, b.yellow]).toEqual([1, 1, 0]);
  expect(b.items[0].action).toContain("Check the technical resolution");
  expect(b.items[1].summary).toContain("Pricing is pending");
});

test("Briefing reads the P1/P2/P3 digest format", async ({ page }) => {
  await page.setContent(`<div data-testid="markdown-reply"><h1>ALLBRIDGE DAILY DIGEST – November 6, 2026</h1>
    <h2>1. EXECUTIVE PRIORITY</h2><ol><li>P1 | Example Inn: clear the blocker</li></ol>
    <h2>2. ACTIONS</h2>
    <h3>Example Inn | P1 | FOLLOW UP</h3><p>VERIFIED FACTS: A document is outstanding.</p><p>RECOMMENDATION: Verify the document.</p>
    <h3>Example Group | P2 | WAIT</h3><p>VERIFIED FACTS: Pricing is pending.</p>
    <h3>Example Resort | P3 | REVIEW REQUIRED</h3><p>VERIFIED FACTS: Monitor.</p>
    <h2>3. TODAY AND TOMORROW MEETINGS</h2></div>`);
  await page.addScriptTag({ content: parser });
  const b = await page.evaluate(() => CCWorkParse.briefing(document, "https://m365.cloud.microsoft/chat/conversation/example"));
  expect(b.items).toHaveLength(3);
  expect([b.red, b.orange, b.yellow]).toEqual([1, 1, 1]);
  expect(b.items[0].action).toContain("Verify the document");
});

function loadBackground(store, extra = {}, hour = 21) {
  const events = {}, log = { reloads: [], created: [], removed: [], updates: [], closedTabs: [] };
  const chrome = {
    storage: { local: { get: async keys => structuredClone(Object.fromEntries((typeof keys === "string" ? [keys] : keys).map(k => [k, store[k]]))), set: async val => Object.assign(store, structuredClone(val)) } },
    tabs: Object.assign({
      get: async id => ({ id, url: "https://outlook.cloud.microsoft/mail/" }),
      reload: async id => log.reloads.push(id),
      update: async (id, p) => log.updates.push([id, p]),
      remove: async id => log.closedTabs.push(id),
      query: async () => [],
      create: async o => { log.created.push(o); return { id: 900 + log.created.length }; },
      onCreated: { addListener: f => events.created = f }
    }, extra.tabs || {}),
    windows: Object.assign({ get: async id => ({ id, type: "normal" }), remove: async id => log.removed.push(id) }, extra.windows || {}),
    runtime: Object.assign({ onMessage: { addListener: f => events.message = f }, onStartup: { addListener: f => events.start = f }, onInstalled: { addListener: f => events.install = f } }, extra.runtime || {}),
    alarms: { create: async () => {}, onAlarm: { addListener: f => events.alarm = f } }
  };
  class FixedDate extends Date { constructor(...a) { super(...(a.length ? a : [FixedDate.now()])); } static now() { const d = new Date(); d.setHours(hour, 15, 0, 0); return d.getTime(); } }
  const context = { chrome, Date: FixedDate, Promise };
  vm.createContext(context);
  vm.runInContext(fs.readFileSync(require("path").join(__dirname, "../extension/background.js"), "utf8"), context);
  return { events, log, context };
}

test("Never reloads a work tab during the 7 AM to 7 PM quiet hours", async () => {
  const store = { cc_lane_tabs: { mail: 123, copilot: 789 }, cc_mail: { ts: 0 }, cc_copilot: { ts: 0 } };
  const { events, log } = loadBackground(store, {}, 10);
  await events.alarm({ name: "cc-watch" });
  expect(log.reloads).toEqual([]);
});

test("Outside quiet hours reloads a stuck tab once, then waits", async () => {
  const now = new Date(); now.setHours(21, 15, 0, 0);
  const store = { cc_lane_tabs: { mail: 123, copilot: 789 }, cc_mail: { ts: now.getTime() - 40 * 60000 }, cc_copilot: { ts: now.getTime() } };
  const { events, log, context } = loadBackground(store, {}, 21);
  await events.alarm({ name: "cc-watch" });
  await events.alarm({ name: "cc-watch" });
  expect(log.reloads).toEqual([123]);
  events.message({ cc: "lane", kind: "mail" }, { tab: { id: 222 } });
  await vm.runInContext("registration", context);
  expect(store.cc_lane_tabs.mail).toBe(222);
});

test("Pins its tabs, adopts a pinned one without reloading, reopens a closed one, never reopens the calendar", async () => {
  const store = { cc_lane_tabs: { mail: 1, copilot: 2 }, cc_lane_urls: { mail: "https://outlook.cloud.microsoft/mail/#cc-lane", copilot: "https://copilot.cloud.microsoft/chat/conversation/x#cc-lane", cal: "https://outlook.cloud.microsoft/calendar/view/workweek#cc-lane" }, cc_mail: { ts: Date.now() }, cc_copilot: { ts: Date.now() } };
  const { events, log, context } = loadBackground(store, { tabs: {
    get: async id => { if (id === 1 || id === 2) throw new Error("gone"); return { id }; },
    query: async () => [{ id: 50, url: "https://outlook.cloud.microsoft/mail/inbox", pinned: true }]
  } }, 10);
  await events.alarm({ name: "cc-watch" });
  expect(store.cc_lane_tabs.mail).toBe(50);
  expect(log.reloads).toEqual([]);
  expect(log.created).toHaveLength(1);
  expect(log.created[0]).toMatchObject({ pinned: true, active: false });
  expect(log.created[0].url).toContain("copilot");
  events.message({ cc: "lane", kind: "copilot" }, { tab: { id: 9, url: "https://copilot.cloud.microsoft/chat/conversation/x", pinned: false } });
  events.message({ cc: "lane", kind: "cal" }, { tab: { id: 10, url: "https://outlook.cloud.microsoft/calendar/view/day", pinned: false } });
  await vm.runInContext("registration", context);
  expect(log.updates).toContainEqual([9, { pinned: true }]);
  expect(store.cc_lane_tabs.cal).toBeUndefined();
});

test("Update retires the Outlook calendar tab and loads meetings from the Mac", async () => {
  const store = { cc_lane_tabs: { mail: 1, cal: 4, copilot: 2 }, cc_lane_urls: { cal: "x", mail: "y" } };
  const mac = { ts: 1700000000000, account: "bcapano@allbridge.com", range: "Today and the next 7 days", events: [{ s: "2026-11-18T14:00:00.000Z", e: "2026-11-18T14:30:00.000Z", title: "Pipeline review", location: "", private: false, allDay: false }] };
  const { events, log } = loadBackground(store, { runtime: { sendNativeMessage: async (host, msg) => { expect(host).toBe("com.commandcenter.work"); return mac; } } });
  await events.install();
  expect(log.closedTabs).toEqual([4]);
  expect(store.cc_lane_tabs.cal).toBeUndefined();
  expect(store.cc_lane_urls.cal).toBeUndefined();
  expect(store.cc_cal).toMatchObject({ ts: mac.ts, schema: 2, status: "ok", src: "mac" });
  expect(store.cc_cal.events[0].title).toBe("Pipeline review");
});

test("Closes a pop-up window opened by a work tab, and only those", async () => {
  const store = { cc_lane_tabs: { mail: 7 } };
  const { events, log } = loadBackground(store, { windows: { get: async id => ({ id, type: id === 50 ? "popup" : "normal" }) } });
  await events.created({ id: 1, windowId: 50, openerTabId: 7 });
  await events.created({ id: 2, windowId: 51, openerTabId: 7 });
  await events.created({ id: 3, windowId: 50, openerTabId: 99 });
  expect(log.removed).toEqual([50]);
});

test("Briefing reads the daily digest TOP 3 MOVES format, normal and degraded", async ({ page }) => {
  await page.setContent(`<div data-testid="markdown-reply"><h1>ALLBRIDGE DAILY DIGEST — December 1, 2026 — 6:58 AM ET</h1>
    <h2>1. FACTS</h2><p>FACTS-PIPELINE | AS OF 2026-12-01</p>
    <h2>2. TOP 3 MOVES</h2><ol><li>P1 | Example Hotel: Finish the four customer deliverables due Tuesday.</li><li>P2 | Example Group: Send the revised quote.</li><li>P3 | Example Resort: Monitor.</li></ol>
    <h2>3. TODAY</h2><ul><li>Not a priority</li></ul></div>
    <div data-testid="markdown-reply"><h1>ALLBRIDGE DAILY DIGEST — December 2, 2026 — 6:50 AM ET</h1>
    <h2>2. TOP 3 MOVES</h2><p><strong>No recommendations in this DEGRADED run. Verified changes only:</strong></p><ul><li>Example Inn: The customer confirmed the survey.</li><li>Example Lodge: Proposal sent.</li></ul>
    <h2>3. TODAY</h2></div>`);
  await page.addScriptTag({ content: parser });
  const b = await page.evaluate(() => CCWorkParse.briefing(document, "https://copilot.cloud.microsoft/chat/conversation/example"));
  expect(b.title).toContain("December 2");
  expect(b.degraded).toBe(true);
  expect(b.items.map(x => x.title)).toEqual(["Example Inn", "Example Lodge"]);
  expect(b.items[0].summary).toBe("The customer confirmed the survey.");
  await page.evaluate(() => document.querySelectorAll('[data-testid="markdown-reply"]')[1].remove());
  const n = await page.evaluate(() => CCWorkParse.briefing(document, ""));
  expect(n.items.map(x => [x.level, x.title])).toEqual([["urgent", "Example Hotel"], ["watch", "Example Group"], ["low", "Example Resort"]]);
});

test("Reads digest dates and knows which digest should exist by now", async ({ page }) => {
  await page.setContent("<p>x</p>");
  await page.addScriptTag({ path: require("path").join(__dirname, "../extension/work_parse.js") });
  const r = await page.evaluate(() => {
    const now = new Date(2026, 11, 4, 2, 0);
    const d = t => { const v = CCWorkParse.digestDate(t, now); return v ? new Date(v).toDateString() : 0; };
    const e = ms => new Date(CCWorkParse.expectedDigest(ms)).toDateString();
    return {
      full: d("ALLBRIDGE DAILY DIGEST — December 3, 2026 — 6:56 AM ET"),
      iso: d("2026-11-23 Allbridge Sales Briefing"),
      short: d("Morning briefing, Dec 2"),
      none: d("Morning Sales Command Center"),
      marriott: d("Marriott 12 rooms digest"),
      friEarly: e(new Date(2026, 11, 4, 6, 0).getTime()),   // before the 7 AM run: Thursday's
      friLate: e(new Date(2026, 11, 4, 9, 0).getTime()),    // after it: Friday's
      sat: e(new Date(2026, 11, 5, 12, 0).getTime()),       // weekend: Friday's
      mon: e(new Date(2026, 11, 7, 6, 0).getTime())         // Monday before the run: Friday's
    };
  });
  expect(r).toEqual({ full: "Thu Dec 03 2026", iso: "Mon Nov 23 2026", short: "Wed Dec 02 2026", none: 0, marriott: 0,
    friEarly: "Thu Dec 03 2026", friLate: "Fri Dec 04 2026", sat: "Fri Dec 04 2026", mon: "Fri Dec 04 2026" });
});

test("Moves the Copilot tab only when hidden, idle, rate-limited and behind on digests", async ({ page }) => {
  await page.setContent("<p>x</p>");
  await page.addScriptTag({ path: require("path").join(__dirname, "../extension/work_parse.js") });
  const r = await page.evaluate(() => {
    const now = 1e13, H = 3600000, c = [{ id: "a", href: "A" }, { id: "b", href: "B" }];
    const base = { here: "b", candidates: c, checked: {}, best: 1, expected: 2, now, hidden: true, touchedAt: 0, lastNav: 0 };
    const p = o => JSON.stringify(CCWorkParse.plan({ ...base, ...o }));
    return [
      p({}),                                   // goes to the most recent briefing chat
      p({ hidden: false }),                    // you can see it: stay
      p({ touchedAt: now - 5 * 60000 }),       // you used it 5 minutes ago: stay
      p({ lastNav: now - 60000 }),             // moved a minute ago: stay
      p({ best: 2 }),                          // already has today's digest: stay
      p({ checked: { a: now - 10 * 60000 } }), // A checked recently: try B, which is here, so reload it
      p({ checked: { a: now - 10 * 60000, b: now - 10 * 60000 } }), // all checked within the hour: stay
      p({ checked: { a: now - 2 * H } }),      // A checked two hours ago: check it again
      p({ here: "", lastNav: now - 60000 }),   // on the chat list: open the chat right away
      p({ here: "", lastNav: now - 10000 })    // but not twice within 30 seconds
    ];
  });
  expect(r).toEqual(['{"go":"A"}', "null", "null", "null", "null", '{"reload":true}', "null", '{"go":"A"}', '{"go":"A"}', "null"]);
});

test("Background tells only its own Copilot tab that it is the work tab", async () => {
  const store = { cc_lane_tabs: { copilot: 42 } };
  const { events } = loadBackground(store);
  const ask = id => new Promise(res => { const keep = events.message({ cc: "am-lane" }, { tab: { id } }, res); expect(keep).toBe(true); });
  expect(await ask(42)).toEqual({ lane: true });
  expect(await ask(7)).toEqual({ lane: false });
});

test("Copilot reader finds the newer digest in another chat and keeps the newest", async ({ page }) => {
  test.setTimeout(120000);
  const OLD = "113a4302-e231-461c-8cd6-cb26fd3224c4", NEW = "8338dbfb-f0e4-47b6-8999-888f7aef2a6f";
  const side = `<nav><a href="/chat/conversation/${NEW}">Morning Sales Command Center</a><a href="/chat/conversation/9e617d1f-5910-4556-87be-7b97bad24e53">Midas Q4 Updates</a><a href="/chat/conversation/${OLD}">2026-11-23 Allbridge Sales Briefing</a></nav>`;
  const digest = (day, acct) => `<div data-testid="markdown-reply"><h1>ALLBRIDGE DAILY DIGEST — December ${day}, 2026 — 6:56 AM ET</h1><h2>2. TOP 3 MOVES</h2><ol><li>P1 | ${acct}: call the GM</li></ol></div>`;
  await page.route("https://copilot.cloud.microsoft/**", route => {
    const u = route.request().url();
    route.fulfill({ contentType: "text/html", body: `<html><body>${side}${u.includes(NEW) ? digest(3, "Newer Hotel") : digest(1, "Older Hotel")}</body></html>` });
  });
  const store = { cc_copilot: { title: "ALLBRIDGE DAILY DIGEST — December 1, 2026 — 6:58 AM ET", items: [], chat: `https://copilot.cloud.microsoft/chat/conversation/${OLD}`, ts: 1 } };
  await page.exposeFunction("ccGet", keys => Object.fromEntries(keys.map(k => [k, store[k]])));
  await page.exposeFunction("ccSet", obj => { Object.assign(store, obj); });
  await page.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", { get: () => "hidden" });   // a background tab
    window.chrome = { runtime: { id: "x", sendMessage: async () => ({ lane: true }) }, storage: { local: { get: k => window.ccGet(k), set: o => window.ccSet(o) } } };
  });
  const reader = require("fs").readFileSync(require("path").join(__dirname, "../extension/work_copilot.js"), "utf8");
  await page.addInitScript(reader);
  await page.goto(`https://copilot.cloud.microsoft/chat/conversation/${OLD}`);
  await page.waitForURL(/\/chat\/all/, { timeout: 20000 });     // goes to Copilot's chat list (fresh copies load from there)
  await page.waitForURL(new RegExp(NEW), { timeout: 60000 });   // and opens the newer chat from it
  await expect.poll(() => store.cc_copilot.title, { timeout: 15000 }).toContain("December 3");
  expect(store.cc_copilot.items[0].title).toBe("Newer Hotel");
  expect(store.cc_copilot.chat).toContain(NEW);
});

test("Copilot reader never replaces a newer digest with an older one", async ({ page }) => {
  const OLD = "113a4302-e231-461c-8cd6-cb26fd3224c4", NEW = "8338dbfb-f0e4-47b6-8999-888f7aef2a6f";
  await page.route("https://copilot.cloud.microsoft/**", route => route.fulfill({ contentType: "text/html",
    body: `<div data-testid="markdown-reply"><h1>ALLBRIDGE DAILY DIGEST — December 1, 2026 — 6:58 AM ET</h1><h2>2. TOP 3 MOVES</h2><ol><li>P1 | Older Hotel: call</li></ol></div>` }));
  const store = { cc_copilot: { title: "ALLBRIDGE DAILY DIGEST — December 3, 2026 — 6:56 AM ET", items: [{ title: "Newer Hotel" }], chat: `https://copilot.cloud.microsoft/chat/conversation/${NEW}`, ts: 1 } };
  await page.exposeFunction("ccGet", keys => Object.fromEntries(keys.map(k => [k, store[k]])));
  await page.exposeFunction("ccSet", obj => { Object.assign(store, obj); });
  await page.addInitScript(() => { window.chrome = { runtime: { id: "x", sendMessage: async () => ({ lane: true }) }, storage: { local: { get: k => window.ccGet(k), set: o => window.ccSet(o) } } }; });
  await page.addInitScript(require("fs").readFileSync(require("path").join(__dirname, "../extension/work_copilot.js"), "utf8"));
  await page.goto(`https://copilot.cloud.microsoft/chat/conversation/${OLD}`);
  await expect.poll(() => store.cc_copilot.ts, { timeout: 15000 }).toBeGreaterThan(1);   // the reader ran
  expect(store.cc_copilot.title).toContain("December 3");
  expect(store.cc_copilot.items[0].title).toBe("Newer Hotel");
  expect(page.url()).toContain(OLD);   // visible tab: never moved
});

test("Briefing reads a manual run: Morning Sales Command Center complete, Your top three moves", async ({ page }) => {
  await page.setContent(`<div data-testid="markdown-reply"><h2>Morning Sales Command Center complete</h2>
    <p>I created the BRIEFING-DATA | 2026-12-04 02:00 Outlook draft with the full briefing and actions JSON. It was not sent.</p>
    <h3>Your top three moves</h3><ol><li>Ofland: Take ownership of the revised scope.</li><li>The Bower: Finalize the early-termination calculation.</li><li>Midas Hospitality: Finish the December 8 decision package.</li></ol>
    <h3>Also surfaced</h3><ul><li>Equinox: waiting for the revised proposal.</li></ul></div>`);
  await page.addScriptTag({ path: require("path").join(__dirname, "../extension/work_parse.js") });
  const b = await page.evaluate(() => CCWorkParse.briefing(document, "https://copilot.cloud.microsoft/chat/conversation/8338dbfb-f0e4-47b6-8999-888f7aef2a6f"));
  expect(b.title).toBe("Morning Sales Command Center complete — 2026-12-04 02:00");
  expect(b.items.map(x => x.title)).toEqual(["Ofland", "The Bower", "Midas Hospitality"]);
  expect(b.items.every(x => x.level === "watch")).toBe(true);
  expect(await page.evaluate(t => new Date(CCWorkParse.digestDate(t)).toDateString(), b.title)).toBe("Fri Dec 04 2026");
});

test("Copilot reader keeps today's digest when the same chat shows an old saved copy", async ({ page }) => {
  const OLD = "113a4302-e231-461c-8cd6-cb26fd3224c4";
  await page.route("https://copilot.cloud.microsoft/**", route => route.fulfill({ contentType: "text/html",
    body: `<div data-testid="markdown-reply"><h1>ALLBRIDGE DAILY DIGEST — December 1, 2026 — 6:58 AM ET</h1><h2>2. TOP 3 MOVES</h2><ol><li>P1 | Older Hotel: call</li></ol></div>` }));
  const store = { cc_copilot: { title: "ALLBRIDGE DAILY DIGEST — December 4, 2026 — 6:43 AM ET", items: [{ title: "Today Hotel" }], chat: `https://copilot.cloud.microsoft/chat/conversation/${OLD}`, ts: 1 } };
  await page.exposeFunction("ccGet", keys => Object.fromEntries(keys.map(k => [k, store[k]])));
  await page.exposeFunction("ccSet", obj => { Object.assign(store, obj); });
  await page.addInitScript(() => { window.chrome = { runtime: { id: "x", sendMessage: async () => ({ lane: true }) }, storage: { local: { get: k => window.ccGet(k), set: o => window.ccSet(o) } } }; });
  await page.addInitScript(require("fs").readFileSync(require("path").join(__dirname, "../extension/work_copilot.js"), "utf8"));
  await page.goto(`https://copilot.cloud.microsoft/chat/conversation/${OLD}`);
  await expect.poll(() => store.cc_copilot.ts, { timeout: 15000 }).toBeGreaterThan(1);
  expect(store.cc_copilot.title).toContain("December 4");
  expect(store.cc_copilot.items[0].title).toBe("Today Hotel");
});

test("A later run on the same day wins: the 6:43 AM digest beats the 2:00 AM manual run", async ({ page }) => {
  await page.setContent("<p>x</p>");
  await page.addScriptTag({ path: require("path").join(__dirname, "../extension/work_parse.js") });
  const r = await page.evaluate(() => {
    const D = t => CCWorkParse.digestDate(t, new Date(2026, 11, 6, 20, 0));
    const manual = D("Morning Sales Command Center complete — 2026-12-04 02:00");
    const sched = D("ALLBRIDGE DAILY DIGEST — December 4, 2026 — 6:43 AM ET");
    const pm = D("ALLBRIDGE DAILY DIGEST — December 4, 2026 — 1:05 PM ET");
    const older = D("ALLBRIDGE DAILY DIGEST — December 3, 2026 — 6:56 AM ET");
    return { schedWins: sched > manual, pmLater: pm > sched, olderLoses: older < manual,
      sched: new Date(sched).toString().slice(0, 21), pm: new Date(pm).toString().slice(16, 21), manual: new Date(manual).toString().slice(16, 21),
      expectedSunday: new Date(CCWorkParse.expectedDigest(new Date(2026, 11, 6, 20, 0).getTime())).toDateString() };
  });
  expect(r).toEqual({ schedWins: true, pmLater: true, olderLoses: true, sched: "Fri Dec 04 2026 06:43", pm: "13:05", manual: "02:00", expectedSunday: "Fri Dec 04 2026" });
});
