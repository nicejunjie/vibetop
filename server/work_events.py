"""Things a terminal did that are worth telling its owner about.

The Work Board (GET /api/work) is a list you have to open. This turns two of its
changes into events, so they can come to you instead:

    waiting   an agent CLI that was printing has gone silent: it wants an answer
    done      a plain command that ran for a while has returned to the prompt

WHAT IS NOT AN EVENT
    The first look at a terminal. A manager restart sees nine terminals in
    whatever state they are in; reporting those would be nine notifications
    about nothing that just happened. Only a CHANGE between two looks counts.
    A command shorter than MIN_RUN_SEC: `ls` finishing is not news.
    An agent CLI exiting: you did that.

Events are kept per user in a small ring (EventLog) so a desktop that was
closed can show what it missed, and each carries an increasing `id` so a client
can ask for "everything after the last one I saw".
"""
import json
import os
import re
import threading

MIN_RUN_SEC = 30          # a command shorter than this finishing is not worth a notice
KEEP = 50
_USER_OK = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$")


def _label(item):
    return item.get("name") or "Terminal %d" % item["n"]


def _short(cmd, limit=80):
    cmd = cmd or ""
    return cmd if len(cmd) <= limit else cmd[:limit - 1] + "…"


def _span(sec):
    sec = max(0, int(sec))
    if sec < 60:
        return "%ds" % sec
    m, h = sec // 60, sec // 3600
    if h >= 24:
        return "%dd %dh" % (h // 24, h % 24)
    if h:
        return "%dh %02dm" % (h, m % 60)
    return "%dm" % m


def diff(prev, cur, now):
    """Events for the change from snapshot items `prev` to `cur` (lists of
    /api/work rows). `prev` None (the first look) yields nothing."""
    if prev is None:
        return []
    before = {it["n"]: it for it in prev}
    out = []
    for it in cur:
        was = before.get(it["n"])
        if not was:
            continue
        if was["state"] == "working" and it["state"] == "waiting":
            out.append({"kind": "waiting", "n": it["n"], "t": int(now),
                        "title": "%s is waiting for you" % _label(it),
                        "body": _short(it.get("cmd"))})
        elif was["state"] == "running" and it["state"] == "idle":
            ran = (now - was["since"]) if was.get("since") else None
            if ran is not None and ran >= MIN_RUN_SEC:
                out.append({"kind": "done", "n": it["n"], "t": int(now),
                            "title": "%s finished" % _label(it),
                            "body": "%s — after %s" % (_short(was.get("cmd")), _span(ran))})
    return out


class EventLog:
    """The last KEEP events of each user, in <root>/<user>.json."""

    def __init__(self, root):
        self.root = root
        self._lock = threading.Lock()
        self._mem = {}

    def _load(self, user):
        d = self._mem.get(user)
        if d is None:
            d = {"seq": 0, "events": []}
            try:
                with open(os.path.join(self.root, user + ".json")) as f:
                    got = json.load(f)
                if (isinstance(got, dict) and isinstance(got.get("seq"), int)
                        and isinstance(got.get("events"), list)):
                    d = {"seq": got["seq"],
                         "events": [e for e in got["events"] if isinstance(e, dict)
                                    and isinstance(e.get("id"), int)][-KEEP:]}
            except (OSError, ValueError):
                pass
            self._mem[user] = d
        return d

    def add(self, user, events):
        """Append events, giving each its id. Returns them (with ids)."""
        if not events or not _USER_OK.match(user or ""):
            return []
        with self._lock:
            d = self._load(user)
            out = []
            for e in events:
                d["seq"] += 1
                e = dict(e, id=d["seq"])
                d["events"].append(e)
                out.append(e)
            d["events"] = d["events"][-KEEP:]
            try:
                os.makedirs(self.root, mode=0o700, exist_ok=True)
                tmp = os.path.join(self.root, user + ".json.tmp")
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w") as f:
                    json.dump(d, f)
                os.replace(tmp, os.path.join(self.root, user + ".json"))
            except OSError:
                pass
            return out

    def seq(self, user):
        if not _USER_OK.match(user or ""):
            return 0
        with self._lock:
            return self._load(user)["seq"]

    def after(self, user, last_id):
        if not _USER_OK.match(user or ""):
            return []
        with self._lock:
            return [dict(e) for e in self._load(user)["events"] if e["id"] > last_id]
