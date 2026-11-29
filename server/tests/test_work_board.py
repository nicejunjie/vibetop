"""GET /api/work: one row per terminal. A running terminal is read from the
kernel (/proc, the pty), a saved one from its meta.json."""
import json
import os
import signal
import subprocess
import sys
import time

import pytest

# A stand-in for one terminal's unit: a "daemon" with no controlling terminal
# whose child is an interactive bash on a fresh pty -- the shape vibetop-session
# gives a real terminal. Lines sent to its stdin are typed into the shell.
_DAEMON = r"""
import os, pty, sys, select
pid, fd = pty.fork()
if pid == 0:
    os.execvp('bash', ['bash', '--norc', '--noprofile', '-i'])
print(pid, flush=True)
while True:
    r, _, _ = select.select([0, fd], [], [], 0.2)
    if 0 in r:
        d = os.read(0, 4096)
        if not d: break
        os.write(fd, d)
    if fd in r:
        try: os.read(fd, 65536)
        except OSError: break
"""


@pytest.fixture
def term(mgr, tmp_path, monkeypatch):
    """A live fake terminal 1 of user "bob": returns type(line) and the pids."""
    p = subprocess.Popen([sys.executable, "-c", _DAEMON], stdin=subprocess.PIPE,
                         stdout=subprocess.PIPE, start_new_session=True)
    shell = int(p.stdout.readline())
    unit = mgr._term_units("bob", 1)[0]
    d = tmp_path / "cg" / "system.slice" / unit
    d.mkdir(parents=True)
    monkeypatch.setattr(mgr, "CGROUP_ROOT", str(tmp_path / "cg"))

    def procs():
        # Everything in the daemon's session tree, as a cgroup would list it.
        out = subprocess.run(["ps", "-e", "-o", "pid=,ppid="], capture_output=True, text=True).stdout
        kids = {}
        for line in out.split("\n"):
            if line.strip():
                a, b = line.split()
                kids.setdefault(int(b), []).append(int(a))
        seen, todo = [], [p.pid]
        while todo:
            x = todo.pop()
            seen.append(x)
            todo += kids.get(x, [])
        (d / "cgroup.procs").write_text("".join("%d\n" % x for x in sorted(seen)))

    def typed(line):
        p.stdin.write(line.encode() + b"\n")
        p.stdin.flush()

    def state(want, timeout=5.0):
        end = time.time() + timeout
        while True:
            procs()
            got = mgr._term_proc_state("bob", 1)
            if want(got) or time.time() > end:
                return got
            time.sleep(0.05)

    yield typed, state, shell
    try:
        os.killpg(p.pid, signal.SIGKILL)
    except OSError:
        pass
    try:
        os.kill(shell, signal.SIGKILL)
    except OSError:
        pass
    p.wait(timeout=5)


def test_a_live_terminal_is_read_from_the_kernel(mgr, term):
    typed, state, shell = term
    got = state(lambda g: g is not None and g["cwd"])
    assert got["argv"] is None, "an interactive shell at its prompt has no foreground job"
    assert got["start"] is None
    assert got["cwd"] == os.getcwd()
    assert got["quiet"] is not None and got["quiet"] < 30

    typed("cd /tmp && sleep 300 | cat")
    t0 = time.time()
    got = state(lambda g: g and g["argv"] and len(g["argv"]) == 2)
    assert got["argv"] == [["sleep", "300"], ["cat"]], "a pipeline is one argv per stage, in order"
    assert abs(got["start"] - t0) < 5, "the job's own start time, not when anyone looked"
    assert got["cwd"] == "/tmp"

    cmd, agent = mgr._work_cmd(got["argv"])
    assert cmd == "sleep 300 | cat" and agent is False


def test_a_unit_that_cannot_be_read_is_none(mgr, tmp_path, monkeypatch):
    monkeypatch.setattr(mgr, "CGROUP_ROOT", str(tmp_path))
    assert mgr._term_proc_state("bob", 1) is None, "no such unit"
    d = tmp_path / "system.slice" / mgr._term_units("bob", 1)[0]
    d.mkdir(parents=True)
    (d / "cgroup.procs").write_text("")
    assert mgr._term_proc_state("bob", 1) is None, "an empty unit"
    (d / "cgroup.procs").write_text("%d\n" % os.getpid())
    assert mgr._term_proc_state("bob", 1) is None, "processes, but no shell on a pty under a daemon"
    (d / "cgroup.procs").write_text("not a pid\n")
    assert mgr._term_proc_state("bob", 1) is None


def test_pts_path_decodes_the_kernels_device_number(mgr):
    enc = lambda major, minor: (minor & 0xff) | (major << 8) | ((minor & ~0xff) << 12)
    assert mgr._pts_path(enc(136, 4)) == "/dev/pts/4"
    assert mgr._pts_path(enc(136, 255)) == "/dev/pts/255"
    assert mgr._pts_path(enc(137, 0)) == "/dev/pts/256"
    assert mgr._pts_path(enc(136, 300)) == "/dev/pts/300"
    assert mgr._pts_path(enc(4, 1)) is None, "a virtual console is not a pty"
    assert mgr._pts_path(0) is None


def test_proc_stat_survives_a_hostile_process_name(mgr, tmp_path):
    # comm is whatever the program set it to: spaces and ")" included.
    code = ("import ctypes,time,sys; ctypes.CDLL(None).prctl(15, b'a) (b 1 2', 0, 0, 0);"
            "print('ok', flush=True); time.sleep(30)")
    p = subprocess.Popen([sys.executable, "-c", code], stdout=subprocess.PIPE)
    try:
        p.stdout.readline()
        st = mgr._proc_stat(p.pid)
        assert st is not None and st[0] == os.getpid(), "ppid read from the right column"
    finally:
        p.kill()
        p.wait()
    assert mgr._proc_stat(2 ** 22 + 12345) is None


def _live(mgr, monkeypatch, table):
    monkeypatch.setattr(mgr, "_term_proc_state", lambda user, n: table.get(n))


def _job(*argvs, quiet=0, start=None, cwd=None):
    return {"argv": [list(a) for a in argvs] or None, "start": start, "quiet": quiet, "cwd": cwd}


def _save(mgr, user, n, job=None, cwd=None):
    d = mgr._term_state_dir(user, n)
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "meta.json"), "w") as f:
        json.dump({"v": 2, "cwd": cwd, "saved": 1, "job": job}, f)


def test_each_state(mgr, home, monkeypatch):
    q = mgr.WORK_QUIET_SEC
    _live(mgr, monkeypatch, {
        1: _job(["/home/u/.local/bin/claude"], quiet=q + 500, start=111),
        2: _job(["claude", "--model", "opus"], quiet=8, start=222),
        3: _job(["/usr/bin/make", "-j8"], quiet=3000, start=333),
        4: _job(quiet=50, cwd=str(home) + "/proj"),
        # 5: running, but nothing could be read
    })
    _save(mgr, "bob", 6, job={"argv": [["claude", "--resume", "abc"]], "claude_session": "abc"},
          cwd=str(home))
    got = {it["n"]: it for it in mgr._work_snapshot("bob", [1, 2, 3, 4, 5])["items"]}
    assert [got[n]["state"] for n in range(1, 7)] == [
        "waiting", "working", "running", "idle", "unknown", "stopped"]
    assert got[1]["cmd"] == "claude" and got[1]["agent"] is True and got[1]["since"] == 111
    assert got[2]["cmd"] == "claude --model opus"
    # A silent compile is still a compile: quiet only means "waiting" for an agent.
    assert got[3]["cmd"] == "make -j8" and got[3]["agent"] is False and got[3]["quiet"] == 3000
    assert got[4]["cmd"] is None and got[4]["cwd"] == "~/proj" and got[4]["since"] is None
    assert got[5]["cmd"] is None and got[5]["quiet"] is None
    # A saved terminal says what it will resume, and where.
    assert got[6]["cmd"] == "claude --resume abc" and got[6]["cwd"] == "~"


def test_quiet_threshold(mgr, home, monkeypatch):
    q = mgr.WORK_QUIET_SEC
    for quiet, want in ((0, "working"), (q - 1, "working"), (q, "waiting"), (None, "working")):
        _live(mgr, monkeypatch, {1: _job(["codex"], quiet=quiet)})
        assert mgr._work_snapshot("bob", [1])["items"][0]["state"] == want, quiet
    # The kernel moves a pty's mtime in 8-second steps; the threshold must be
    # well clear of that or a working agent would flicker to "waiting".
    assert q >= 30


def test_pipelines_long_commands_and_junk(mgr):
    assert mgr._work_cmd([["/bin/cat", "a"], ["/usr/bin/grep", "x"]]) == ("cat a | grep x", False)
    cmd, _ = mgr._work_cmd([["/usr/bin/python3", "x" * 500]])
    assert len(cmd) == mgr.WORK_CMD_LIMIT and cmd.endswith("…")
    for junk in (None, [], "rm -rf", [["ok", 5]], [[]], [None]):
        assert mgr._work_cmd(junk) == (None, False), junk
    # `claude` as one stage of a pipeline is not an interactive agent.
    assert mgr._work_cmd([["claude", "-p", "hi"], ["tee", "out"]]) == ("claude -p hi | tee out", False)
    assert mgr._work_cmd([["/opt/x/bin/codex"]]) == ("codex", True)


def test_names_order_and_tab_set(mgr, home, monkeypatch):
    _live(mgr, monkeypatch, {2: _job(), 7: _job(), 9: _job()})
    mgr._write_tab_names({"7": "deploy", "2": 5}, "bob")
    with open(mgr._tab_order_file("bob"), "w") as f:
        json.dump([9, 7], f)
    snap = mgr._work_snapshot("bob", [2, 7, 9])
    assert [it["n"] for it in snap["items"]] == [9, 7, 2], "the user's tab order, strays last"
    assert {it["n"]: it["name"] for it in snap["items"]} == {9: None, 7: "deploy", 2: None}
    assert snap["quietSec"] == mgr.WORK_QUIET_SEC


def test_endpoint(client, mgr, monkeypatch, home):
    _live(mgr, monkeypatch, {3: _job(["claude"], quiet=999, start=5)})
    monkeypatch.setattr(mgr.Handler, "_get_running_terminals", lambda self: [3])
    mgr._cache.clear()
    status, body = client.get("/api/work")
    assert status == 200
    assert [(it["n"], it["state"], it["cmd"]) for it in body["items"]] == [(3, "waiting", "claude")]
    assert abs(body["now"] - time.time()) < 5
