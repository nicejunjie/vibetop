"""The watcher that turns terminal changes into notices and pushes."""
import json
import os
import time

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec


def _sub(endpoint="https://fcm.googleapis.com/fcm/send/abc"):
    import webpush
    key = ec.generate_private_key(ec.SECP256R1())
    point = key.public_key().public_bytes(serialization.Encoding.X962,
                                          serialization.PublicFormat.UncompressedPoint)
    return {"endpoint": endpoint, "keys": {"p256dh": webpush.b64u(point), "auth": webpush.b64u(b"a" * 16)}}


def _world(mgr, monkeypatch, table):
    """`table` is {user: {n: live-state}}; mutate it between looks."""
    monkeypatch.setattr(mgr, "_work_running_by_user", lambda: {u: sorted(t) for u, t in table.items()})
    monkeypatch.setattr(mgr, "_term_proc_state", lambda user, n: table.get(user, {}).get(n))
    sent = []
    monkeypatch.setattr(mgr._push, "send", lambda user, msg, ttl=3600: sent.append((user, msg)) or [])

    class _Now:                                    # run "threads" inline
        def __init__(self, target=None, args=(), **kw): self.t, self.a = target, args
        def start(self): self.t(*self.a)
    monkeypatch.setattr(mgr.threading, "Thread", _Now)
    return sent


def _job(*argv, quiet=0, start=None):
    return {"argv": [list(argv)] if argv else None, "start": start, "quiet": quiet, "cwd": None}


def test_a_change_is_logged_and_pushed_and_the_first_look_is_not(mgr, home, monkeypatch):
    table = {"bob": {6: _job("claude", quiet=500), 2: _job("make", start=1000)}}
    sent = _world(mgr, monkeypatch, table)
    mgr._push.subscribe("bob", _sub())
    assert mgr._work_watch_once(now=2000) == [], "a waiting agent at first sight is not news"
    table["bob"][6] = _job("claude", quiet=1)
    assert mgr._work_watch_once(now=2010) == []
    table["bob"][6] = _job("claude", quiet=mgr.WORK_QUIET_SEC + 1)
    table["bob"][2] = _job()
    got = mgr._work_watch_once(now=2100)
    assert [(e["kind"], e["n"], e["id"]) for e in got] == [("done", 2, 1), ("waiting", 6, 2)] or \
           [(e["kind"], e["n"]) for e in got] == [("waiting", 6), ("done", 2)]
    assert sorted(m["kind"] for _, m in sent) == ["done", "waiting"]
    msg = [m for _, m in sent if m["kind"] == "waiting"][0]
    assert msg == {"title": "Terminal 6 is waiting for you", "body": "claude",
                   "tag": "vt-term-6", "n": 6, "kind": "waiting"}
    assert mgr._events.seq("bob") == 2
    assert mgr._work_watch_once(now=2110) == [], "and it is said once"


def test_no_push_without_a_subscription_or_while_a_desktop_is_on_screen(mgr, home, monkeypatch):
    table = {"bob": {6: _job("claude", quiet=1)}}
    sent = _world(mgr, monkeypatch, table)

    def flip():
        table["bob"][6] = _job("claude", quiet=1)
        mgr._work_watch_once()
        table["bob"][6] = _job("claude", quiet=999)
        return mgr._work_watch_once()
    assert len(flip()) == 1 and sent == [], "logged for the desktop, but nobody to push to"
    mgr._push.subscribe("bob", _sub())
    state = os.path.join(mgr._user_home("bob"), ".local/share/desktop-state.json")
    os.makedirs(os.path.dirname(state), exist_ok=True)

    def desk(vis, age):
        ent = {"open": [], "active": "terminal", "ts": time.time() - age}
        if vis is not None:
            ent["vis"] = vis
        with open(state, "w") as f:
            json.dump({"instances": {"a": ent}}, f)
    desk(True, 3)
    assert len(flip()) == 1 and sent == [], "a desktop is on screen: it shows the toast"
    desk(True, 300)
    assert len(flip()) == 1 and len(sent) == 1, "that desktop went away five minutes ago"
    desk(False, 3)
    assert len(flip()) == 1 and len(sent) == 2, "a desktop is open, but hidden"
    desk(None, 3)
    assert len(flip()) == 1 and len(sent) == 3, "an older client that does not say is not assumed to be watching"
    os.remove(state)
    os.symlink("/etc/passwd", state)
    assert mgr._desktop_watching("bob", time.time()) is False, "a symlink is not followed"


def test_users_are_separate_and_a_user_with_nothing_running_is_forgotten(mgr, home, monkeypatch):
    table = {"bob": {1: _job("claude", quiet=1)}, "amy": {1: _job("codex", quiet=1)}}
    _world(mgr, monkeypatch, table)
    mgr._work_watch_once()
    table["bob"][1] = _job("claude", quiet=999)
    got = mgr._work_watch_once()
    assert [e["n"] for e in got] == [1] and mgr._events.seq("bob") == 1 and mgr._events.seq("amy") == 0
    del table["bob"]
    mgr._work_watch_once()
    assert "bob" not in mgr._work_prev
    table["bob"] = {1: _job("claude", quiet=999)}
    assert mgr._work_watch_once() == [], "terminals coming back are a first look again"


def test_running_units_are_found_in_the_cgroup_tree(mgr, tmp_path, monkeypatch):
    sl = tmp_path / "system.slice"
    for name in ("vibetop-uterm-bob-3.service", "vibetop-uterm-bob-11.service",
                 "vibetop-uterm-a_b-c-2.service", "vibetop-uterm-ghost-1.service",
                 "vibetop-uttyd-bob-3.service", "nginx.service", "vibetop-uterm-bob-x.service"):
        (sl / name).mkdir(parents=True)
    monkeypatch.setattr(mgr, "CGROUP_ROOT", str(tmp_path))
    monkeypatch.setattr(mgr, "_read_users_registry", lambda: {"bob": {}, "a b-c": {}})
    got = mgr._work_running_by_user()
    assert sorted(got["bob"]) == [3, 11]
    assert got["a b-c"] == [2], "a sanitised unit name is matched back to the real username"
    assert "ghost" not in got, "a unit for a user this manager does not know is ignored"
    monkeypatch.setattr(mgr, "CGROUP_ROOT", str(tmp_path / "nope"))
    assert mgr._work_running_by_user() == {}


def test_push_and_event_endpoints(client, mgr):
    user = mgr._ctx_user()
    status, body = client.get("/api/push")
    assert status == 200 and len(body["key"]) > 80 and body["subscriptions"] == 0 and body["contact"] is False
    status, body = client.post("/api/push/subscribe", {"subscription": _sub()})
    assert status == 200 and body["subscriptions"] == 1
    status, body = client.post("/api/push/subscribe", {"subscription": _sub("https://127.0.0.1:7680/api/update")})
    assert status == 400 and body["error"] == "not a known push service"
    status, body = client.post("/api/push/test", {})
    assert status == 200 and len(body["sent"]) == 1
    assert body["sent"][0]["service"] == "fcm.googleapis.com" and body["sent"][0]["status"] == 201
    assert isinstance(body["sent"][0]["device"], str) and body["sent"][0]["device"]
    assert client.get("/api/push")[1]["devices"] == [body["sent"][0]["device"]]
    status, body = client.post("/api/push/unsubscribe", {"endpoint": "https://fcm.googleapis.com/fcm/send/abc"})
    assert status == 200 and body["subscriptions"] == 0

    mgr._events.add(user, [{"kind": "done", "n": 2, "title": "t", "body": "b", "t": 1}])
    mgr._events.add(user, [{"kind": "waiting", "n": 6, "title": "t2", "body": "", "t": 2}])
    _, hb = client.get("/api/desktop?instance=ev")
    assert hb["event_seq"] == 2
    _, hb = client.post("/api/desktop", {"instance": "ev", "open": [], "active": None})
    assert hb["event_seq"] == 2
    _, body = client.get("/api/work/events?after=1")
    assert body["seq"] == 2 and [e["n"] for e in body["events"]] == [6]
    _, body = client.get("/api/work/events?after=banana")
    assert len(body["events"]) == 2


def test_the_heartbeat_records_whether_the_desktop_is_on_screen(client, mgr):
    user = mgr._ctx_user()
    client.post("/api/desktop", {"instance": "v1", "open": [], "active": None, "vis": True})
    assert mgr._desktop_watching(user, time.time()) is True
    client.post("/api/desktop", {"instance": "v1", "open": [], "active": None, "vis": False})
    assert mgr._desktop_watching(user, time.time()) is False
    client.post("/api/desktop", {"instance": "v1", "open": [], "active": None, "vis": "yes"})
    assert mgr._desktop_watching(user, time.time()) is False, "only a real true counts"


def test_the_contact_is_the_admins_to_see_and_set(client, mgr, monkeypatch):
    # The default test session is the operator (an admin).
    status, body = client.get("/api/push")
    assert status == 200 and body["admin"] is True and body["contactValue"] == "" and body["contact"] is False
    status, body = client.post("/api/push/contact", {"contact": "ops@example.com"})
    assert status == 200 and body["contactValue"] == "mailto:ops@example.com"
    _, body = client.get("/api/push")
    assert body["contact"] is True and body["contactValue"] == "mailto:ops@example.com"
    status, body = client.post("/api/push/contact", {"contact": "nonsense"})
    assert status == 400 and body["error"] == "Enter an email address"
    assert mgr._push.contact == "mailto:ops@example.com"
    status, _ = client.post("/api/push/contact", ["not", "an", "object"])
    assert status == 400

    # Anyone else: told whether one is set, never what it is, and cannot change it.
    monkeypatch.setattr(mgr, "_is_admin", lambda user: False)
    status, body = client.get("/api/push")
    assert status == 200 and body["admin"] is False and body["contact"] is True
    assert "contactValue" not in body
    status, _ = client.post("/api/push/contact", {"contact": "other@example.com"})
    assert status == 403
    assert mgr._push.contact == "mailto:ops@example.com"
