"""Update history, git access and the pre-restart compile check."""
import json
import os
import subprocess
import threading
import time

from ..core.files import _atomic_write
from ..core.identity import APP_USER
from ..core.settings import REPO_DIR

# Per-host update log (real history of THIS deployment's self-updates, seeded
# with a "deployed" baseline on first run) — not the git changelog.
UPDATE_HISTORY_FILE = os.path.expanduser(f"~{APP_USER}/.local/share/vibetop-update-history.json")
UPDATE_HISTORY_MAX = 200


def _git(args, timeout=60, stdout_only=False):
    """Run git in REPO_DIR as APP_USER (the repo owner — root trips git's
    dubious-ownership guard, and only APP_USER holds the credentials). Module
    level so both the request handler and startup seeding can use it.
    stdout_only: for output that is PARSED, not shown. git writes advice
    ("hint: ... hook was ignored") to stderr, and a merged hint once read as a
    dirty `status --porcelain` and blocked every Update."""
    cmd = ["sudo", "-n", "-u", APP_USER, "-H", "git", "-C", REPO_DIR] + list(args)
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        out = p.stdout if stdout_only else p.stdout + p.stderr
        return p.returncode == 0, out.strip()
    except Exception as e:
        return False, str(e)


# Serializes the update-history read-modify-write so concurrent /api/update,
# /api/update/history/clear, and the startup seed can't lose entries or race the
# first-run baseline. Held only for the brief file read-modify-write — NOT across
# the long pull/redeploy (that's _update_run_lock below), so the frequently-polled
# GET /api/update (which calls _seed_update_history) never blocks behind a running
# update.
_update_lock = threading.Lock()

# Serializes the whole update OPERATION (git fetch/reset/stash/ff + redeploy) so
# two concurrent /api/update or /api/update/check passes can't run in one
# checkout at once (index.lock conflicts, half-applied trees). Separate from
# _update_lock so a long update doesn't stall version-info reads/history appends.
_update_run_lock = threading.Lock()
# While this is in the future, /api/events holds back its `reload` push — see
# _events_stream. A deadline rather than a flag so a died-mid-way update cannot
# wedge every client into never reloading again.
_update_quiet_until = 0.0
UPDATE_QUIET_MAX = 600.0        # hard ceiling: an update this long has failed


def _read_update_history():
    try:
        with open(UPDATE_HISTORY_FILE) as f:
            data = json.load(f)
        return data if isinstance(data, list) else []
    except Exception:
        return []


def _write_update_history(entries):
    try:
        # owner="root" for the same reason as the share registry: this is a GLOBAL
        # file in APP_USER's home, not per-user state, and _atomic_write's default
        # would chown it to whichever admin last ran an update. Lower stakes than
        # the share registry (admin-gated, display-only) but the same rule.
        _atomic_write(UPDATE_HISTORY_FILE, json.dumps(entries[-UPDATE_HISTORY_MAX:]),
                      owner="root")
    except Exception:
        pass


def _manager_source(path):
    """Is this repo path code the running manager loads? Update restarts the
    manager when one changes; tests/ is under server/ but never loaded."""
    return (path.startswith("server/") and path.endswith(".py")
            and not path.startswith("server/tests/"))


def _uncompilable_sources():
    """Manager sources under server/ that fail to compile, newest code on disk. Uses
    compile(), NOT ast.parse: `'continue' not properly in loop` is a COMPILE-time
    error that parses cleanly, and that exact class already slipped past an
    ast.parse gate in this project once."""
    bad = []
    for root, _dirs, files in os.walk(os.path.join(REPO_DIR, "server")):
        for n in files:
            path = os.path.join(root, n)
            rel = os.path.relpath(path, REPO_DIR)
            if not _manager_source(rel):
                continue
            try:
                with open(path, "rb") as f:
                    compile(f.read(), rel, "exec")
            except (SyntaxError, ValueError):
                bad.append(os.path.relpath(rel, "server"))
            except OSError:
                pass
    return sorted(bad)


def _append_update_history(entry):
    with _update_lock:
        h = _read_update_history()
        h.append(entry)
        _write_update_history(h)


def _seed_update_history():
    """Write a 'deployed' baseline the first time the manager runs (≈ deploy
    time), so the per-host log starts from when this deployment came up."""
    with _update_lock:
        if os.path.exists(UPDATE_HISTORY_FILE):
            return
        ok, head = _git(["log", "-1", "--format=%h\t%s"])
        commit, subject = (head.split("\t", 1) + [""])[:2] if (ok and "\t" in head) else ("", "")
        _write_update_history([{"time": int(time.time()), "event": "deployed",
                                "to": commit, "subject": subject}])
