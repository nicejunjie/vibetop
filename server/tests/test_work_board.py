"""GET /api/work: one row per terminal, built from what the session daemons
already save (meta.json and its mtime)."""
import json
import os
import time


def _save(mgr, user, n, job=None, cwd=None, v=2, age=0):
    d = mgr._term_state_dir(user, n)
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, "meta.json")
    with open(path, "w") as f:
        json.dump({"v": v, "cwd": cwd, "saved": 1, "job": job}, f)
    t = time.time() - age
    os.utime(path, (t, t))


def _claude(extra=()):
    return {"argv": [["/home/u/.local/bin/claude", *extra]], "claude_session": "abc12345"}


def _fresh(mgr):
    with mgr._work_lock:
        mgr._work_seen.clear()


def test_each_state(mgr, home):
    _fresh(mgr)
    u = "bob"
    _save(mgr, u, 1, job=_claude(), age=600)                       # silent agent
    _save(mgr, u, 2, job=_claude(["--model", "opus"]), age=10)      # printing agent
    _save(mgr, u, 3, job={"argv": [["/usr/bin/make", "-j8"]], "claude_session": None}, age=3000)
    _save(mgr, u, 4, job=None, cwd=str(home) + "/proj", age=50)
    _save(mgr, u, 5, job=None, v=1)                                 # an old daemon
    _save(mgr, u, 6, job=_claude(), age=5)                          # saved, not running
    got = {it["n"]: it for it in mgr._work_snapshot(u, [1, 2, 3, 4, 5])["items"]}
    assert [got[n]["state"] for n in range(1, 7)] == [
        "waiting", "working", "running", "idle", "untracked", "stopped"]
    assert got[1]["cmd"] == "claude" and got[1]["agent"] is True
    assert got[2]["cmd"] == "claude --model opus"
    # A silent compile is still a compile: quiet only means "waiting" for an agent.
    assert got[3]["cmd"] == "make -j8" and got[3]["agent"] is False and got[3]["quiet"] >= 3000
    assert got[4]["cmd"] is None and got[4]["cwd"] == "~/proj"
    assert got[5]["cmd"] is None
    assert 595 <= got[1]["quiet"] <= 610


def test_quiet_threshold_clears_the_daemons_own_cadence(mgr, home):
    _fresh(mgr)
    # The daemon rewrites the file at most every 60s and checks every 20s, so a
    # busy terminal's file can be 80s old. That must still read as working.
    _save(mgr, "bob", 1, job=_claude(), age=85)
    assert mgr._work_snapshot("bob", [1])["items"][0]["state"] == "working"
    _save(mgr, "bob", 1, job=_claude(), age=mgr.WORK_QUIET_SEC + 5)
    assert mgr._work_snapshot("bob", [1])["items"][0]["state"] == "waiting"
    assert mgr.WORK_QUIET_SEC > 80


def test_pipelines_long_commands_and_junk(mgr, home):
    _fresh(mgr)
    _save(mgr, "bob", 1, job={"argv": [["/bin/cat", "a"], ["/usr/bin/grep", "x"]], "claude_session": None})
    _save(mgr, "bob", 2, job={"argv": [["/usr/bin/python3", "x" * 500]], "claude_session": None})
    _save(mgr, "bob", 3, job={"argv": "rm -rf"})
    _save(mgr, "bob", 4, job={"argv": [["ok", 5]]})
    # `claude` as one stage of a pipeline is not an interactive agent.
    _save(mgr, "bob", 5, job={"argv": [["claude", "-p", "hi"], ["tee", "out"]], "claude_session": None}, age=900)
    got = {it["n"]: it for it in mgr._work_snapshot("bob", [1, 2, 3, 4, 5])["items"]}
    assert got[1]["cmd"] == "cat a | grep x" and got[1]["state"] == "running"
    assert len(got[2]["cmd"]) == mgr.WORK_CMD_LIMIT and got[2]["cmd"].endswith("…")
    assert got[3]["state"] == "idle" and got[4]["state"] == "idle", "an unreadable job is not shown as one"
    assert got[5]["state"] == "running" and got[5]["agent"] is False


def test_since_is_when_the_manager_first_saw_the_job_change(mgr, home):
    _fresh(mgr)
    _save(mgr, "bob", 1, job={"argv": [["sleep", "100"]], "claude_session": None})
    first = mgr._work_snapshot("bob", [1], now=1000)["items"][0]
    assert first["since"] is None, "a job already running at first sight has no known start"
    _save(mgr, "bob", 1, job={"argv": [["make"]], "claude_session": None})
    assert mgr._work_snapshot("bob", [1], now=2000)["items"][0]["since"] == 2000
    assert mgr._work_snapshot("bob", [1], now=2500)["items"][0]["since"] == 2000, "and it stays put"
    _save(mgr, "bob", 1, job=None)
    assert mgr._work_snapshot("bob", [1], now=3000)["items"][0]["since"] is None, "idle has no start"
    _save(mgr, "bob", 1, job={"argv": [["make"]], "claude_session": None})
    assert mgr._work_snapshot("bob", [1], now=3100)["items"][0]["since"] == 3100, "a re-run is a new job"
    # A closed terminal is forgotten, so its number can be reused cleanly.
    import shutil
    shutil.rmtree(mgr._term_state_dir("bob", 1))
    mgr._work_snapshot("bob", [], now=3200)
    assert ("bob", 1) not in mgr._work_seen


def test_names_order_and_isolation(mgr, home):
    _fresh(mgr)
    _save(mgr, "bob", 2, job=None)
    _save(mgr, "bob", 7, job=None)
    _save(mgr, "bob", 9, job=None)
    mgr._write_tab_names({"7": "deploy", "2": 5}, "bob")
    with open(mgr._tab_order_file("bob"), "w") as f:
        json.dump([9, 7], f)
    snap = mgr._work_snapshot("bob", [2, 7, 9])
    assert [it["n"] for it in snap["items"]] == [9, 7, 2], "the user's tab order, strays last"
    names = {it["n"]: it["name"] for it in snap["items"]}
    assert names == {9: None, 7: "deploy", 2: None}, "a non-string name is dropped"
    assert snap["quietSec"] == mgr.WORK_QUIET_SEC


def test_endpoint(client, mgr, monkeypatch, home):
    _fresh(mgr)
    user = mgr._ctx_user()
    _save(mgr, user, 3, job=_claude(), age=999)
    monkeypatch.setattr(mgr.Handler, "_get_running_terminals", lambda self: [3])
    mgr._cache.clear()
    status, body = client.get("/api/work")
    assert status == 200
    assert [(it["n"], it["state"], it["cmd"]) for it in body["items"]] == [(3, "waiting", "claude")]
    assert abs(body["now"] - time.time()) < 5
