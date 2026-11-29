"""Which Work Board changes become events, and the per-user log of them."""
import json

import work_events as we

NOW = 1_800_000_000


def it(n, state, cmd=None, since=None, name=None):
    return {"n": n, "state": state, "cmd": cmd, "since": since, "name": name}


def test_an_agent_going_silent_is_an_event():
    prev = [it(6, "working", "claude --model fable", name="vibetop")]
    cur = [it(6, "waiting", "claude --model fable", name="vibetop")]
    assert we.diff(prev, cur, NOW) == [{"kind": "waiting", "n": 6, "t": NOW,
                                       "title": "vibetop is waiting for you",
                                       "body": "claude --model fable"}]
    assert we.diff(cur, cur, NOW) == [], "still waiting is not news"
    assert we.diff(cur, prev, NOW) == [], "nor is going back to work"


def test_a_long_command_finishing_is_an_event_a_short_one_is_not():
    prev = [it(2, "running", "make -j8", since=NOW - 725)]
    assert we.diff(prev, [it(2, "idle")], NOW) == [{
        "kind": "done", "n": 2, "t": NOW, "title": "Terminal 2 finished",
        "body": "make -j8 — after 12m"}]
    assert we.diff([it(2, "running", "ls", since=NOW - 3)], [it(2, "idle")], NOW) == []
    assert we.diff([it(2, "running", "x", since=None)], [it(2, "idle")], NOW) == [], "unknown duration"
    edge = [it(2, "running", "x", since=NOW - we.MIN_RUN_SEC)]
    assert len(we.diff(edge, [it(2, "idle")], NOW)) == 1


def test_what_is_not_an_event():
    cur = [it(1, "waiting", "claude"), it(2, "idle"), it(3, "running", "make", since=NOW - 900)]
    assert we.diff(None, cur, NOW) == [], "the first look reports nothing"
    assert we.diff([], cur, NOW) == [], "a terminal that just appeared has no before"
    # You quit the agent yourself; a terminal closing is not a command finishing.
    assert we.diff([it(1, "working", "claude")], [it(1, "idle")], NOW) == []
    assert we.diff([it(1, "waiting", "claude")], [it(1, "idle")], NOW) == []
    assert we.diff([it(3, "running", "make", since=NOW - 900)], [], NOW) == []
    assert we.diff([it(3, "running", "make", since=NOW - 900)], [it(3, "stopped")], NOW) == []
    # One long command replaced by another without the board catching the prompt.
    assert we.diff([it(3, "running", "make", since=NOW - 900)],
                   [it(3, "running", "make test", since=NOW - 2)], NOW) == []


def test_long_text_is_cut_and_spans_read_naturally():
    prev = [it(2, "running", "x" * 300, since=NOW - 2 * 86400 - 3 * 3600)]
    ev = we.diff(prev, [it(2, "idle")], NOW)[0]
    assert ev["body"].startswith("x" * 79 + "…") and ev["body"].endswith("after 2d 3h")
    assert [we._span(s) for s in (5, 60, 3725, 90000)] == ["5s", "1m", "1h 02m", "1d 1h"]


def test_the_log_numbers_keeps_and_survives(tmp_path):
    log = we.EventLog(str(tmp_path))
    got = log.add("bob", [{"kind": "done", "n": 1}, {"kind": "waiting", "n": 2}])
    assert [e["id"] for e in got] == [1, 2] and log.seq("bob") == 2
    assert [e["n"] for e in log.after("bob", 1)] == [2]
    assert log.after("bob", 2) == [] and log.after("alice", 0) == [] and log.seq("alice") == 0
    for i in range(we.KEEP + 20):
        log.add("bob", [{"kind": "done", "n": i}])
    again = we.EventLog(str(tmp_path))
    assert again.seq("bob") == we.KEEP + 22
    assert len(again.after("bob", 0)) == we.KEEP, "only the newest are kept"
    assert again.after("bob", 0)[-1]["id"] == we.KEEP + 22
    assert oct((tmp_path / "bob.json").stat().st_mode & 0o777) == "0o600"
    assert log.add("../etc", [{"kind": "x"}]) == [] and log.add("bob", []) == []
    (tmp_path / "carol.json").write_text("{not json")
    assert we.EventLog(str(tmp_path)).seq("carol") == 0
    (tmp_path / "dave.json").write_text(json.dumps({"seq": "9", "events": 3}))
    assert we.EventLog(str(tmp_path)).after("dave", 0) == []
