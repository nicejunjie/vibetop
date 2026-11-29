"""Plan-usage readings are kept, and turned into a pace."""
import json
import os
import stat
import time

import usage_history as uh

NOW = 1_800_000_000
H = 3600


def _p(t, s=None, sr=None, w=None, wr=None, **kw):
    out = {"enabled": True, "updated": t}
    if s is not None:
        out["session"] = {"pct": s, "reset": sr}
    if w is not None:
        out["weekly"] = {"pct": w, "reset": wr}
    out.update(kw)
    return out


def test_a_reading_is_stored_when_it_says_something_new(tmp_path):
    h = uh.History(str(tmp_path))
    R = NOW + 3 * H
    assert h.note("bob", "claude", _p(NOW, .10, R), NOW)
    # The same numbers a minute later are not news...
    assert not h.note("bob", "claude", _p(NOW + 60, .10, R), NOW + 60)
    # ...a moved percentage is...
    assert h.note("bob", "claude", _p(NOW + 120, .12, R), NOW + 120)
    # ...and so is a flat reading once the heartbeat interval has passed, so a
    # quiet stretch is a line of points rather than a hole.
    assert not h.note("bob", "claude", _p(NOW + 400, .12, R), NOW + 400)
    assert h.note("bob", "claude", _p(NOW + 120 + uh.HEARTBEAT, .12, R), NOW + 800)
    # The window rolling over is news even at the same percentage.
    t = NOW + 120 + uh.HEARTBEAT + 30
    assert h.note("bob", "claude", _p(t, .12, R + 5 * H), t)
    assert [r[1] for r in h.rows("bob", "claude")] == [.10, .12, .12, .12]


def test_an_unstarted_window_whose_reset_slides_is_not_a_roll(tmp_path):
    # Codex at 0% reports reset = now + 5h on every reading.
    h = uh.History(str(tmp_path))
    assert h.note("bob", "codex", _p(NOW, 0.0, NOW + 5 * H, 0.0, NOW + 7 * 86400), NOW)
    assert not h.note("bob", "codex", _p(NOW + 200, 0.0, NOW + 200 + 5 * H, 0.0, NOW + 200 + 7 * 86400), NOW + 200)


def test_what_is_refused(tmp_path):
    h = uh.History(str(tmp_path))
    ok = _p(NOW, .1, NOW + H)
    assert not h.note("bob", "gemini", ok, NOW), "unknown provider"
    for user in ("", None, "../etc", "a/b", ".hidden", "x" * 80):
        assert not h.note(user, "claude", ok, NOW), user
    assert not h.note("bob", "claude", dict(ok, stale=True), NOW), "a stale reading is old news"
    assert not h.note("bob", "claude", {"enabled": True, "updated": NOW}, NOW), "no window at all"
    assert not h.note("bob", "claude", _p(NOW + 9999, .1, NOW + H), NOW), "a reading from the future"
    assert not h.note("bob", "claude", _p(NOW, "12", NOW + H), NOW), "a non-numeric percentage"
    assert not h.note("bob", "claude", _p(NOW, True, NOW + H), NOW), "a boolean is not a number"
    assert h.rows("bob", "claude") == []
    assert os.listdir(str(tmp_path)) == []
    assert h.rows("../etc", "claude") == [] and h.rows("bob", "nope") == []


def test_readings_survive_a_restart_and_a_torn_line(tmp_path):
    h = uh.History(str(tmp_path))
    h.note("bob", "agy", _p(NOW, None, None, .8, NOW + 86400), NOW)
    h.note("bob", "agy", _p(NOW + 60, None, None, .82, NOW + 86400), NOW + 60)
    path = tmp_path / "bob" / "agy.jsonl"
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    with open(path, "a") as f:
        f.write('[18000001')                      # the manager died mid-write
    again = uh.History(str(tmp_path))
    assert [r[3] for r in again.rows("bob", "agy")] == [.8, .82]
    assert again.rows("bob", "agy", since=NOW + 30) == [[NOW + 60, None, None, .82, NOW + 86400]]
    # Users and providers do not see each other's readings.
    assert again.rows("alice", "agy") == [] and again.rows("bob", "codex") == []


def test_the_file_is_rewritten_instead_of_growing_forever(tmp_path, monkeypatch):
    monkeypatch.setattr(uh, "MAX_LINES", 40)
    h = uh.History(str(tmp_path))
    for i in range(100):
        t = NOW + i * 60
        h.note("bob", "claude", _p(t, (i % 50) / 100.0, NOW + 9 * H), t)
    lines = (tmp_path / "bob" / "claude.jsonl").read_text().splitlines()
    assert len(lines) <= 40
    assert json.loads(lines[-1])[0] == NOW + 99 * 60, "the newest reading is kept"
    assert [r[0] for r in h.rows("bob", "claude")] == [json.loads(l)[0] for l in lines]


def _rows(points, reset, key="session"):
    return [[t, p, reset, None, None] if key == "session" else [t, None, None, p, reset]
            for t, p in points]


def test_pace_from_the_recent_rate():
    R = NOW + 3 * H
    rows = _rows([(NOW - H, .10), (NOW - H / 2, .18), (NOW, .26)], R)
    got = uh.pace(rows, "session", .26, R, NOW)
    assert got["basis"] == "recent" and abs(got["perHour"] - .16) < 1e-6
    assert abs(got["end"] - .74) < 1e-6 and got["full"] is None      # 26% + 3h x 16%
    # Twice as fast, and it runs out before the reset: say when.
    rows = _rows([(NOW - H, .10), (NOW, .50)], R)
    got = uh.pace(rows, "session", .50, R, NOW)
    assert got["end"] == 1.0 and got["full"] == NOW + int(.5 / .4 * H)
    assert got["full"] < R


def test_pace_ignores_readings_from_the_previous_window():
    R = NOW + 4 * H
    old = _rows([(NOW - 50 * 60, .95), (NOW - 40 * 60, .97)], R - 5 * H)   # last window, nearly full
    mine = _rows([(NOW - 30 * 60, .02), (NOW, .06)], R)
    got = uh.pace(old + mine, "session", .06, R, NOW)
    assert got["basis"] == "recent" and abs(got["perHour"] - .08) < 1e-6


def test_pace_falls_back_to_the_average_since_the_window_opened():
    R = NOW + 2 * H                               # opened three hours ago
    got = uh.pace([], "session", .30, R, NOW)
    assert got["basis"] == "average" and abs(got["perHour"] - .10) < 1e-6
    assert abs(got["end"] - .50) < 1e-6 and got["full"] is None
    # An idle hour is a rate of zero, not a missing answer.
    rows = _rows([(NOW - H, .30), (NOW - 20 * 60, .30)], R)
    got = uh.pace(rows, "session", .30, R, NOW)
    assert got == {"perHour": 0.0, "end": .30, "full": None, "basis": "recent"}


def test_pace_refuses_to_guess():
    R = NOW + 5 * H - 300                         # the window opened five minutes ago
    assert uh.pace(_rows([(NOW - 200, .0), (NOW, .04)], R), "session", .04, R, NOW) is None
    assert uh.pace([], "session", .5, None, NOW) is None, "no reset time"
    assert uh.pace([], "session", .5, NOW - 1, NOW) is None, "the window is over"
    assert uh.pace([], "session", None, NOW + H, NOW) is None
    # A weekly rate needs half a day: one busy afternoon extended across six
    # nights would predict disaster every Monday.
    WR = NOW + 7 * 86400 - 5 * H
    rows = _rows([(NOW - 4 * H, .0), (NOW, .08)], WR, "weekly")
    assert uh.pace(rows, "weekly", .08, WR, NOW) is None
    WR = NOW + 5 * 86400
    rows = _rows([(NOW - 20 * H, .20), (NOW, .30)], WR, "weekly")
    got = uh.pace(rows, "weekly", .30, WR, NOW)
    assert got["basis"] == "recent" and abs(got["perHour"] - .005) < 1e-6
    assert abs(got["end"] - .90) < 1e-6


def test_pace_at_the_limit_and_window_length():
    assert uh.pace([], "session", 1.0, NOW + H, NOW)["basis"] == "limit"
    assert uh.window_len({"session": {"minutes": 300}}, "session") == 5 * H
    assert uh.window_len({"weekly": {"minutes": 10080}}, "weekly") == 7 * 86400
    assert uh.window_len({"session": {"minutes": 0}}, "session") == uh.SESSION_LEN
    assert uh.window_len({}, "weekly") == uh.WEEKLY_LEN


# ---- through the manager ----------------------------------------------------

def _claude(mgr, monkeypatch, pct, reset, updated):
    monkeypatch.setattr(mgr, "_claude_usage_enabled", lambda: True)
    monkeypatch.setattr(mgr, "_claude_usage_payload", lambda enabled=None: {
        "enabled": True, "updated": updated, "ageSec": 0, "stale": False,
        "session": {"pct": pct, "reset": reset}, "weekly": {"pct": .5, "reset": updated + 86400}})


def test_the_heartbeat_records_readings_and_carries_the_pace(client, mgr, monkeypatch):
    now = int(time.time())
    R = now + 2 * 3600
    mgr._usage_hist.note(mgr.OPERATOR, "claude",
                         {"updated": now - 3600, "session": {"pct": .10, "reset": R}}, now)
    _claude(mgr, monkeypatch, .60, R, now)
    _, hb = client.get("/api/desktop?instance=hist")
    pace = hb["claude"]["pace"]["session"]
    assert pace["basis"] == "recent" and abs(pace["perHour"] - .5) < .01
    assert now < pace["full"] < R, "50% an hour from 60% runs out before the reset"
    assert [r[1] for r in mgr._usage_hist.rows(mgr.OPERATOR, "claude")] == [.10, .60]
    # The POST heartbeat is the same code path, and a second look adds no line.
    _, hb = client.post("/api/desktop", {"instance": "hist", "open": [], "active": None})
    assert "pace" in hb["claude"]
    assert len(mgr._usage_hist.rows(mgr.OPERATOR, "claude")) == 2


def test_a_strip_with_no_reading_gets_no_pace_and_no_line(client, mgr, monkeypatch):
    monkeypatch.setattr(mgr, "_agy_usage_payload",
                        lambda user=None, enabled=True: {"enabled": True, "note": "Antigravity unreachable"})
    client.post("/api/desktop/ui", {"agyUsage": True})
    _, hb = client.get("/api/desktop?instance=hist2")
    assert hb["agy"] == {"enabled": True, "note": "Antigravity unreachable"}
    client.post("/api/desktop/ui", {"agyUsage": False})
