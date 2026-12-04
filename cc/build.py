"""Entry point. `python -m cc.build` collects everything, writes docs/index.html (encrypted), and optionally pushes a phone alert."""
import json, os, subprocess, sys, datetime as dt, urllib.request
from . import sports, news, google_api as G, ms_graph as M, priorities, render
from .util import safe, now, short_date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
MS_STATE = os.path.join(ROOT, "state", "ms.json")
MAC_BLOB = os.path.join(ROOT, "inbox", "mac.enc")


def load_cfg():
    raw = os.environ.get("CC_CONFIG")
    if raw:
        return json.loads(raw)
    p = os.path.join(ROOT, "config.json")
    return json.load(open(p)) if os.path.exists(p) else {}


def read_mac(passphrase):
    if not os.path.exists(MAC_BLOB):
        raise RuntimeError("no Mac snapshot yet")
    r = subprocess.run(["openssl", "enc", "-d", "-aes-256-cbc", "-pbkdf2", "-iter", "200000", "-pass", "env:CC_PW", "-in", MAC_BLOB],
                       capture_output=True, env={**os.environ, "CC_PW": passphrase})
    if r.returncode != 0:
        raise RuntimeError("could not decrypt Mac snapshot")
    snap = json.loads(r.stdout)
    age = (now() - short_date(snap["as_of_iso"])).total_seconds() / 3600
    if age > 36:
        raise RuntimeError(f"Mac snapshot is {age:.0f} hours old")
    return snap


HIST = os.path.join(ROOT, "state", "history.json")
LAST = os.path.join(ROOT, "state", "last.json")
NOTE = os.path.join(ROOT, "state", "notified.json")


def push(topic, tasks):
    top = tasks[:3]
    body = "\n".join(f"- {t['t']}" for t in top) or "Nothing needs you today."
    req = urllib.request.Request(f"https://ntfy.sh/{topic}", data=body.encode(), headers={"Title": "Command Center", "Tags": "calendar"}, method="POST")
    urllib.request.urlopen(req, timeout=15).read()


def update_history(model, pw, src):
    """Keep a small encrypted time series so the page can draw trends."""
    pts = []
    if os.path.exists(HIST):
        try:
            pts = render.decrypt(json.load(open(HIST)), pw).get("points", [])
        except Exception:
            pts = []
    cur = {k["key"]: k["num"] for k in model["kpis"] if k.get("num") is not None and k.get("key") != "need"}
    yt = src.get("youtube")
    if yt:
        cur["yt_views"] = yt["views_total"]
    t = now()
    if not pts or (t - short_date(pts[-1]["t"])).total_seconds() >= 1500 or any(pts[-1].get(k) != v for k, v in cur.items()):
        pts.append({"t": t.isoformat(), **cur})
        pts = pts[-500:]
        # Rewrite only when a point was added: the file is re-encrypted on every write, so each write is a new 67 KB blob in git.
        os.makedirs(os.path.dirname(HIST), exist_ok=True)
        json.dump(render.encrypt({"points": pts}, pw), open(HIST, "w"))
    keys = {k for p in pts for k in p if k != "t"}
    return {k: [p.get(k) for p in pts[-96:] if p.get(k) is not None] for k in keys}


def health(src, model_time):
    """Per-source freshness for the status strip."""
    err = src.get("errors", {})
    mac = src.get("mac")
    def row(key, label, ok, updated):
        return {"key": key, "label": label, "ok": bool(ok), "updated": updated if ok else None, "err": err.get(key, "") if not ok else ""}
    t = model_time
    return [
        row("mac", "Texts and reminders", mac, (mac or {}).get("as_of_iso")),
        row("gmail", "Gmail", src.get("gmail"), t),
        row("outlook", "Hotmail", src.get("outlook_folders"), t),
        row("gcal", "Calendars", src.get("gcal") is not None or src.get("outlook_cal") is not None, t),
        row("youtube", "YouTube", src.get("youtube"), t),
        row("sports", "Sports", src.get("sports"), t),
        row("news", "Headlines", src.get("news"), (src.get("news") or {}).get("as_of")),
    ]


def should_notify(model):
    """One phone alert per day, at the first run after 6 AM Eastern."""
    n = now()
    if n.hour < 6:
        return False
    last = json.load(open(NOTE)).get("date") if os.path.exists(NOTE) else None
    return last != n.strftime("%Y-%m-%d")


def unchanged(model):
    """Skip rewriting the site when nothing changed in the last hour, so the repo history stays small."""
    sig = json.dumps({**{k: model.get(k) for k in ("kpis", "tasks", "week", "teams", "triage", "channels", "errors", "alerts", "people")},
                      "news": (model.get("news") or {}).get("as_of"),
                      "sources": [(x["key"], x["ok"]) for x in model["sources"]]}, sort_keys=True, default=str)
    import hashlib
    # A UI change must publish even if the mailbox/calendar snapshot is unchanged.
    with open(render.TEMPLATE, "rb") as template:
        ui_hash = hashlib.sha256(template.read()).hexdigest()
    h = hashlib.sha256((sig + ui_hash).encode()).hexdigest()
    prev = json.load(open(LAST)) if os.path.exists(LAST) else {}
    fresh = prev.get("h") == h and prev.get("t") and (now() - short_date(prev["t"])).total_seconds() < 3300
    if not fresh:
        os.makedirs(os.path.dirname(LAST), exist_ok=True)
        json.dump({"h": h, "t": now().isoformat()}, open(LAST, "w"))
    return fresh


def collect(cfg, pw):
    err = {}
    src = {"errors": err}
    src["sports"] = safe("sports", sports.collect, err)
    src["news"] = news.cached(os.path.join(ROOT, "state", "news.json"), pw, render.encrypt, render.decrypt, err)
    src["alerts"] = safe("alerts", lambda: news.alerts(cfg.get("lat", 36.0217), cfg.get("lon", -78.4756)), err)
    env = os.environ
    if env.get("GOOGLE_REFRESH_TOKEN"):
        tok = safe("google", lambda: G.access_token(env["GOOGLE_CLIENT_ID"], env["GOOGLE_CLIENT_SECRET"], env["GOOGLE_REFRESH_TOKEN"]), err)
        if tok:
            src["gmail"] = safe("gmail", lambda: G.gmail(tok, sweep=cfg.get("sweep_gmail_promos", True)), err)
            src["gcal"] = safe("gcal", lambda: G.calendar(tok), err)
            src["gcal_names"] = list(G.CAL_NAMES)
            src["youtube"] = safe("youtube", lambda: G.youtube(tok), err)
    refresh = None
    if os.path.exists(MS_STATE):
        refresh = safe("ms_state", lambda: render.decrypt(json.load(open(MS_STATE)), pw)["refresh"], err)
    refresh = refresh or env.get("MS_REFRESH_TOKEN")
    if refresh and env.get("MS_CLIENT_ID"):
        pair = safe("outlook", lambda: M.refresh(env["MS_CLIENT_ID"], refresh), err)
        if pair:
            tok, new_refresh = pair
            os.makedirs(os.path.dirname(MS_STATE), exist_ok=True)
            json.dump(render.encrypt({"refresh": new_refresh}, pw), open(MS_STATE, "w"))
            src["outlook_folders"] = safe("outlook", lambda: M.folders(tok), err)
            KEEP = os.path.join(ROOT, "state", "keeper.json")
            if "--demo" not in sys.argv and not os.path.exists(os.path.join(ROOT, "state", "delete_request.json")):
                def _keeper():
                    st = json.load(open(KEEP)) if os.path.exists(KEEP) else {"active": False, "cursor": None, "last_run": None, "total": 0, "by_domain": {}}
                    tot = sum(f.get("bytes") or 0 for f in (src.get("outlook_folders") or []) if "/" not in f["name"])
                    pct = tot / 15e9 * 100 if tot else 0
                    n = now()
                    last = dt.datetime.fromisoformat(st["last_run"]) if st.get("last_run") else None
                    if pct >= 85:
                        st["active"] = True
                    elif st["active"] and 0 < pct < 75:
                        st["active"], st["cursor"] = False, None
                    if st["active"] or last is None or (n - last).days >= 7:
                        start = st["cursor"] or (n - dt.timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%SZ")
                        done, nxt = M.delete_approved(tok, start, 240)
                        for d, c in done.items():
                            st["by_domain"][d] = st["by_domain"].get(d, 0) + c
                        st["total"] = sum(st["by_domain"].values())
                        st["cursor"] = nxt
                        if nxt is None:
                            st["active"] = False
                            st["last_run"] = n.isoformat()
                        json.dump(st, open(KEEP, "w"))
                        if done:
                            src["outlook_folders"] = M.folders(tok)
                    src["keeper"] = {"total": st.get("total", 0), "last_run": st.get("last_run"), "active": st.get("active", False)}
                safe("outlook_keeper", _keeper, err)
            DREQ = os.path.join(ROOT, "state", "delete_request.json")
            if os.path.exists(DREQ) and "--demo" not in sys.argv:
                LOG = os.path.join(ROOT, "state", "delete_log.json")
                lg = json.load(open(LOG)) if os.path.exists(LOG) else {"cursor": None, "by_domain": {}}
                res = safe("outlook_delete", lambda: M.delete_approved(tok, lg.get("cursor")), err)
                if res:
                    done, nxt = res
                    for d, n in done.items():
                        lg["by_domain"][d] = lg["by_domain"].get(d, 0) + n
                    lg["cursor"] = nxt
                    lg["total"] = sum(lg["by_domain"].values())
                    json.dump(lg, open(LOG, "w"))
                    if nxt is None:
                        os.remove(DREQ)
                    src["outlook_folders"] = safe("outlook", lambda: M.folders(tok), err)
            REQ = os.path.join(ROOT, "state", "audit_request.json")
            if os.path.exists(REQ) and "--demo" not in sys.argv:
                full = json.load(open(REQ)).get("mode") == "full"
                rep = safe("outlook_audit", lambda: M.audit(tok, 1500 if full else 540, full), err)
                if rep:
                    json.dump(render.encrypt(rep, pw), open(os.path.join(ROOT, "state", "audit.enc.json"), "w"))
                    os.remove(REQ)
            msgs = safe("outlook", lambda: M.inbox_unread(tok), err) or []
            src["outlook_swept"] = 0
            if cfg.get("outlook_promo_domains") and msgs:
                src["outlook_swept"] = safe("outlook", lambda: M.sweep(tok, cfg["outlook_promo_domains"], msgs), err) or 0
                msgs = M.inbox_unread(tok) if src["outlook_swept"] else msgs
            if cfg.get("outlook_promo_domains") and "--demo" not in sys.argv:
                CUR = os.path.join(ROOT, "state", "ms_cursor.json")
                def _bk():
                    cur = json.load(open(CUR)).get("before") if os.path.exists(CUR) else None
                    n, nxt = M.sweep_backlog(tok, cfg["outlook_promo_domains"], cur)
                    json.dump({"before": nxt}, open(CUR, "w"))
                    return n
                extra = safe("outlook_backlog", _bk, err) or 0
                if extra:
                    src["outlook_swept"] += extra
                    msgs = M.inbox_unread(tok)
            src["outlook_unread"] = msgs
            src["outlook_cal"] = safe("outlook_cal", lambda: M.calendar(tok), err)
    src["mac"] = safe("mac", lambda: read_mac(pw), err)
    daily_totals(src)
    return src


DAILY = os.path.join(ROOT, "state", "daily.json")


def daily_totals(src):
    """Cleanup counters add up across the day's runs instead of showing only the latest run."""
    if "--demo" in sys.argv:
        return
    try:
        day = now().strftime("%Y-%m-%d")
        st = json.load(open(DAILY)) if os.path.exists(DAILY) else {}
        if st.get("day") != day:
            st = {"day": day, "gmail": 0, "outlook": 0}
        if src.get("gmail"):
            st["gmail"] += src["gmail"].get("cleared") or 0
            src["gmail"]["cleared"] = st["gmail"]
        if "outlook_swept" in src:
            st["outlook"] += src.get("outlook_swept") or 0
            src["outlook_swept"] = st["outlook"]
        os.makedirs(os.path.dirname(DAILY), exist_ok=True)
        json.dump(st, open(DAILY, "w"))
    except Exception:
        pass


def main():
    pw = os.environ.get("CC_PASSPHRASE")
    if not pw:
        sys.exit("CC_PASSPHRASE is required")
    cfg = load_cfg()
    demo, plain = "--demo" in sys.argv, "--plain" in sys.argv
    snap = sys.argv[sys.argv.index("--snapshot") + 1] if "--snapshot" in sys.argv else None
    out = sys.argv[sys.argv.index("--out") + 1] if "--out" in sys.argv else os.path.join(ROOT, "docs")
    if snap:
        src = json.load(open(snap)); demo = True
    elif demo:
        from .demo import sample
        src = sample()
    else:
        src = collect(cfg, pw)
    model = priorities.build(src, cfg)
    model["sources"] = health(src, model["generated"])
    model["history"] = src.get("_history", {}) if demo else update_history(model, pw, src)
    if not demo and not plain and unchanged(model):
        print("no change; site left as is")
        return
    render.write_site(model, pw, out, plain=plain)
    if os.environ.get("GITHUB_ACTIONS") and not demo:
        # Tells the workflow there is a new site to publish to GitHub Pages.
        open(os.path.join(ROOT, ".site_written"), "w").write(now().isoformat())
    print(f"built: {len(model['tasks'])} tasks, {len(model['errors'])} source errors")
    if os.environ.get("NTFY_TOPIC") and not demo and should_notify(model):
        if safe("notify", lambda: push(os.environ["NTFY_TOPIC"], model["tasks"]), model["errors"]) is None and "notify" not in model["errors"]:
            json.dump({"date": now().strftime("%Y-%m-%d")}, open(NOTE, "w"))


if __name__ == "__main__":
    main()
