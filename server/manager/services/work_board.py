"""What every terminal is doing."""
import os
import time

from ..core.background import _cached
from ..core.identity import _user_home
from .terminals import (
    _read_tab_names, _read_tab_order, _read_term_meta, _restorable_terminals, _term_units,
)

# ---- Work board: what every terminal is doing -------------------------------
# One row per terminal for GET /api/work (the Work Board app, and the notifier).
#
# A RUNNING terminal is read straight from the kernel, not from anything the
# session daemon reports. Daemons never restart, so a field added to
# vibetop-session only exists in tabs opened after that deploy -- the first
# version of this read the daemon's meta.json and five of nine live tabs came
# back "not tracked". Everything needed is already in /proc and /dev/pts:
#
#     the unit's cgroup            -> the terminal's processes
#     the shell's stat: tty, tpgid -> which process group holds the terminal
#     that group's cmdline         -> the foreground command (none = at the prompt)
#     that group's start time      -> how long it has been running
#     the pty's mtime              -> when the terminal last PRINTED
#     the shell's cwd link         -> the folder
#
# The pty's mtime is what tells an agent CLI that is WORKING (its spinner prints
# continuously) from one WAITING for the user (a prompt or a permission question
# sits silent). The kernel only advances it in 8-second steps, which is far finer
# than the threshold. Silence is deliberately only read that way for agent CLIs:
# a silent compile is still a compile.
#
# A terminal that is saved but not running has no processes to read; it is
# listed from its meta.json as "stopped".
WORK_AGENT_CLIS = {"claude", "codex", "agy", "aider", "gemini", "opencode", "cursor-agent"}
WORK_QUIET_SEC = 60
WORK_CMD_LIMIT = 160
CGROUP_ROOT = "/sys/fs/cgroup"
_CLK_TCK = os.sysconf("SC_CLK_TCK")


def _boot_time():
    def read():
        with open("/proc/stat") as f:
            for line in f:
                if line.startswith("btime "):
                    return int(line.split()[1])
        return None
    return _cached("boot_time", 3600.0, read)


def _proc_stat(pid):
    """(ppid, pgrp, tty_nr, tpgid, start_ticks) of a process, or None. The comm
    field can hold spaces and parentheses, so split after the LAST ')'."""
    try:
        with open("/proc/%d/stat" % pid, "rb") as f:
            raw = f.read(4096).decode("ascii", "replace")
    except OSError:
        return None
    rest = raw[raw.rfind(")") + 2:].split()
    try:
        return int(rest[1]), int(rest[2]), int(rest[4]), int(rest[5]), int(rest[19])
    except (IndexError, ValueError):
        return None


def _proc_argv(pid):
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            raw = f.read(8192)
    except OSError:
        return None
    argv = [a.decode("utf-8", "replace") for a in raw.split(b"\0") if a]
    return argv or None


def _pts_path(tty_nr):
    """/dev/pts/N for a /proc stat tty_nr (the kernel's new_encode_dev), or None
    when the terminal is not a Unix98 pty."""
    major = (tty_nr >> 8) & 0xfff
    minor = (tty_nr & 0xff) | ((tty_nr >> 12) & 0xfff00)
    if not 136 <= major <= 143:
        return None
    return "/dev/pts/%d" % ((major - 136) * 256 + minor)


def _term_proc_state(user, n):
    """What terminal `n` is doing right now, from the kernel:
    {"argv": [[...], ...] | None, "start": epoch | None, "quiet": sec | None,
     "cwd": path | None, "pts": path | None}, or None when the unit has no shell to read."""
    unit = _term_units(user, n)[0]
    try:
        with open(os.path.join(CGROUP_ROOT, "system.slice", unit, "cgroup.procs")) as f:
            pids = [int(x) for x in f.read().split()]
    except (OSError, ValueError):
        return None
    stats = {pid: st for pid, st in ((pid, _proc_stat(pid)) for pid in pids) if st}
    # The shell is the daemon's child that owns a pty: the daemon itself has no
    # controlling terminal, and it is the first process in the unit.
    shell = None
    for pid in sorted(stats):
        ppid, pgrp, tty_nr, tpgid, _ = stats[pid]
        if tty_nr and ppid in stats and stats[ppid][2] == 0 and pid == pgrp:
            shell = pid
            break
    if shell is None:
        return None
    _, shell_pgrp, tty_nr, tpgid, _ = stats[shell]
    out = {"argv": None, "start": None, "quiet": None, "cwd": None, "pts": None}
    try:
        out["cwd"] = os.readlink("/proc/%d/cwd" % shell)
    except OSError:
        pass
    pts = _pts_path(tty_nr)
    if pts:
        out["pts"] = pts
        try:
            out["quiet"] = max(0, int(time.time() - os.stat(pts).st_mtime))
        except OSError:
            pass
    if tpgid > 0 and tpgid != shell_pgrp:
        stages = sorted(pid for pid, st in stats.items() if st[1] == tpgid and st[2] == tty_nr)
        argvs = [a for a in (_proc_argv(pid) for pid in stages) if a]
        if argvs:
            out["argv"] = argvs
            boot = _boot_time()
            if boot:
                out["start"] = boot + min(stats[pid][4] for pid in stages) // _CLK_TCK
    return out


def _work_cmd(argvs):
    """A one-line display of a job's argvs, and whether it is an agent CLI."""
    if not isinstance(argvs, list) or not argvs:
        return None, False
    parts = []
    for argv in argvs:
        if not isinstance(argv, list) or not argv or not all(isinstance(a, str) for a in argv):
            return None, False
        parts.append(" ".join([os.path.basename(argv[0]) or argv[0]] + argv[1:]))
    cmd = " | ".join(parts)
    if len(cmd) > WORK_CMD_LIMIT:
        cmd = cmd[:WORK_CMD_LIMIT - 1] + "…"
    agent = len(argvs) == 1 and os.path.basename(argvs[0][0]) in WORK_AGENT_CLIS
    return cmd, agent


def _work_item(user, n, running, now, names):
    """One terminal's row. `state` is one of:
       waiting  an agent CLI that has been silent for WORK_QUIET_SEC
       working  an agent CLI that is printing
       running  any other foreground command
       idle     the shell is at its prompt
       stopped  saved, not running (it resumes when its tab is opened)
       unknown  running, but its processes could not be read"""
    home = _user_home(user)
    item = {"n": n, "name": names.get(str(n)) if isinstance(names.get(str(n)), str) else None,
            "cwd": None, "cmd": None, "agent": False, "quiet": None, "since": None}
    cwd = None
    if n not in running:
        item["state"] = "stopped"
        meta = _read_term_meta(user, n)
        if isinstance(meta, dict):
            cwd = meta.get("cwd") if isinstance(meta.get("cwd"), str) else None
            job = meta.get("job")
            item["cmd"] = _work_cmd(job.get("argv") if isinstance(job, dict) else None)[0]
    else:
        live = _term_proc_state(user, n)
        if live is None:
            item["state"] = "unknown"
        else:
            cwd, item["quiet"] = live["cwd"], live["quiet"]
            item["cmd"], item["agent"] = _work_cmd(live["argv"])
            if item["cmd"] is None:
                item["state"] = "idle"
            else:
                item["since"] = live["start"]
                if not item["agent"]:
                    item["state"] = "running"
                else:
                    item["state"] = ("waiting" if item["quiet"] is not None
                                     and item["quiet"] >= WORK_QUIET_SEC else "working")
    if cwd and (cwd == home or cwd.startswith(home + "/")):
        cwd = "~" + cwd[len(home):]
    item["cwd"] = cwd
    return item


def _work_snapshot(user, running, now=None):
    now = time.time() if now is None else now
    running = set(running)
    tabs = sorted(running | set(_restorable_terminals(user)))
    names = _read_tab_names(user)
    order = {n: i for i, n in enumerate(_read_tab_order(user))}
    items = [_work_item(user, n, running, now, names) for n in tabs]
    items.sort(key=lambda it: (order.get(it["n"], len(order)), it["n"]))
    return {"now": int(now), "quietSec": WORK_QUIET_SEC, "items": items}
