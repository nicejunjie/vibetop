"""Per-user systemd transient units: resource caps, ports, liveness."""
import json
import os
import re
import socket
import subprocess
import threading
import time

from .files import _atomic_write
from .logs import log
from .registry import _user_slot
from .settings import PER_USER_TERMS, TERMINAL_DIR, TERM_HELPER_DIR, USER_TERM_BASE


def _term_helper(name):
    p = os.path.join(TERM_HELPER_DIR, name)
    return p if os.path.exists(p) else os.path.join(TERMINAL_DIR, name)

# Per-unit resource caps for the systemd-run transient units (multi-user safety on
# a shared box). TasksMax defaults on (cheap fork-bomb protection, generous enough
# not to bother normal use); MemoryMax/CPUQuota are opt-in (empty = no cap) since a
# wrong memory cap OOM-kills a legit workload. All env-overridable.
USER_TASKS_MAX = os.environ.get("USER_TASKS_MAX", "4000")  # env = the default cap
USER_MEM_MAX = os.environ.get("USER_MEM_MAX", "")          # e.g. "4G" ("" = uncapped)
USER_CPU_QUOTA = os.environ.get("USER_CPU_QUOTA", "")      # e.g. "400%"

# Admin-editable overrides (Config app) persisted here; each field validated so it
# can only ever be a well-formed systemd property value (these go into `--property
# Name=VALUE` argv). "" = no cap for that dimension. Applies to NEWLY-started
# sessions (existing transient units keep the cap they launched with).
RESOURCE_POLICY_FILE = os.environ.get("RESOURCE_POLICY_FILE") or "/var/lib/vibetop/resources.json"
_resource_lock = threading.Lock()
# Nonzero (a 0 cap bricks every new session) — leading [1-9]. "infinity" = uncapped.
_MEM_RE = re.compile(r"[1-9]\d{0,5}[KMGT]?|infinity")   # bytes or K/M/G/T suffix
_CORES_RE = re.compile(r"[1-9]\d{0,3}")                 # whole logical cores, 1..9999


def _valid_cap(val, rx):
    # fullmatch, not match: `$`/`match` accept a trailing newline (or trailing
    # junk), which would emit a malformed `--property Name=VALUE\n` that fails
    # every session start. "" = uncapped.
    return val == "" or rx.fullmatch(val) is not None


def _cpuquota_to_cores(q):
    """Migrate a legacy cpuQuota string ('400%') to whole logical cores ('4')."""
    try:
        if isinstance(q, str) and q.endswith("%"):
            return str(max(1, round(int(q[:-1]) / 100)))
    except (ValueError, TypeError):
        pass
    return ""


def _read_resource_policy():
    """{"memMax","cpuCores"} as validated strings; each '' = uncapped. A missing/
    invalid/corrupt field falls back to the env default. (TasksMax is NOT admin-
    tunable — a fixed env default applied by _resource_props for fork-bomb safety.)"""
    d = {}
    try:
        with open(RESOURCE_POLICY_FILE) as f:
            d = json.load(f)
        d = d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        d = {}
    mem = d.get("memMax")
    mem = mem if isinstance(mem, str) and _valid_cap(mem, _MEM_RE) else USER_MEM_MAX
    cores = d.get("cpuCores")
    if not (isinstance(cores, str) and _valid_cap(cores, _CORES_RE)):
        cores = _cpuquota_to_cores(d.get("cpuQuota"))    # legacy "400%" -> "4"
    return {"memMax": mem, "cpuCores": cores}


def _write_resource_policy(mem_max, cpu_cores):
    with _resource_lock:
        try:
            os.makedirs(os.path.dirname(RESOURCE_POLICY_FILE), exist_ok=True)
            _atomic_write(RESOURCE_POLICY_FILE, json.dumps(
                {"memMax": mem_max, "cpuCores": cpu_cores}), owner="root")
        except OSError as e:
            log.warning("resource policy write failed: %s", e)


def _selinux_enforcing():
    try:
        with open("/sys/fs/selinux/enforce") as f:
            return f.read().strip() == "1"
    except OSError:
        return False


_SELINUX_SVC_CTX = "system_u:system_r:unconfined_service_t:s0"


def _selinux_props():
    """SELinux context for a per-user transient unit, on enforcing hosts only.

    The manager is itself a service in init_t, so a plain `systemd-run` puts the
    unit in init_t too — and init_t may not open a PTY. The session daemon dies
    with `os.openpty() -> PermissionError` while ttyd stays up and /tN/ still
    answers 200, so the terminal is a silent blank. Worse, the denial is
    dontaudit-silenced: `ausearch -m avc` shows NOTHING, even with dontaudit
    disabled, so it reads as a plain EPERM. (Proven by making init_t permissive:
    the same call then succeeds.)

    unconfined_service_t is what an ordinary, policy-uncovered service gets, and
    it can allocate PTYs. It requires the helper scripts to be labelled bin_t —
    this domain cannot exec lib_t, which is what /usr/local/lib gives them, and
    the unit would fail 203/EXEC instead. server/install.sh sets that label.

    Trade-off worth stating: these per-user units are then SELinux-unconfined.
    They already run as the target user with that user's uid, and Unix
    permissions are vibetop's stated isolation boundary, so this does not widen
    what a tenant can reach — it matches what the same session would get if an
    admin had launched it interactively."""
    if not _selinux_enforcing():
        return []
    return ["--property", f"SELinuxContext={_SELINUX_SVC_CTX}"]


def _resource_props():
    pol = _read_resource_policy()
    props = []
    if USER_TASKS_MAX:                     # fixed fork-bomb default (env), not admin-tunable
        props += ["--property", f"TasksMax={USER_TASKS_MAX}"]
    if pol["memMax"]:
        props += ["--property", f"MemoryMax={pol['memMax']}"]
    if pol["cpuCores"]:                    # N logical cores -> systemd CPUQuota=N*100%
        props += ["--property", f"CPUQuota={int(pol['cpuCores']) * 100}%"]
    return props


def _workdir_props(pw):
    """A `systemd-run` transient unit defaults to WorkingDirectory=/, so a login
    shell (and any file dialog) starts in the filesystem root instead of the
    user's home — the "terminal opens in /" bug. Pin it to the user's home like
    SSH/login does. Falls back to no property (systemd's /) if the home is
    missing/unreadable, so a homeless account can still start a session."""
    home = pw.pw_dir
    if home and os.path.isdir(home):
        return ["--property", f"WorkingDirectory={home}"]
    return []


def _sanitize_unit(s):
    # A Linux login name is a safe subset of systemd unit chars; be defensive.
    return re.sub(r"[^A-Za-z0-9_.-]", "_", str(s))


def _user_block_port(user, offset):
    """A port inside this user's own 100-port block (base + slot*100 + offset).
    Every per-user TCP port is derived from here, so two users' ports can never
    collide regardless of slot count (see the USER_*_OFFSET notes)."""
    return USER_TERM_BASE + _user_slot(user) * PER_USER_TERMS + int(offset)


def _user_term_port(user, n):
    return _user_block_port(user, int(n))


def _wait_tcp(port, timeout=8.0, unit=None):
    """Poll until 127.0.0.1:port accepts a connection (or timeout). Avoids a
    cold-start 502 when nginx would proxy to a service that isn't listening yet.

    Pass `unit` when the listener is a transient unit we just launched: the wait
    then ends as soon as that unit is gone, instead of spending the whole timeout
    on a process that is already dead. ALWAYS CHECK THE RETURN VALUE — a False
    here means nothing is listening, and reporting that start as a success is how
    a 502 reaches the user with no error recorded anywhere."""
    deadline = time.monotonic() + timeout
    i = 0
    while time.monotonic() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", int(port)), timeout=0.5):
                return True
        except OSError:
            i += 1
            if unit and i % 6 == 0 and not _unit_alive(unit):
                return False
            time.sleep(0.1)
    return False


def _wait_path(path, timeout, unit=None):
    """Poll until `path` exists (or timeout), giving up early when `unit` dies.
    The socket-appears counterpart of _wait_tcp; same contract on the result."""
    deadline = time.monotonic() + timeout
    i = 0
    while time.monotonic() < deadline:
        if os.path.exists(path):
            return True
        i += 1
        if unit and i % 6 == 0 and not _unit_alive(unit):
            return os.path.exists(path)
        time.sleep(0.1)
    return os.path.exists(path)


def _provision_user(user):
    """One-time-ish setup so a user's terminal has a working runtime: linger keeps
    /run/user/<uid> alive (D-Bus/XDG for GUI apps + systemctl --user). Idempotent
    and best-effort — a plain shell works even if this fails."""
    try:
        subprocess.run(["loginctl", "enable-linger", user],
                       capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        pass


def _unit_age(unit):
    """Seconds since the unit entered the active state, or a large number when it
    cannot be determined (so an unknown unit is treated as OLD and the existing
    self-heal still runs — failing toward the previous behaviour, not away)."""
    try:
        r = subprocess.run(["systemctl", "show", unit, "-p",
                            "ActiveEnterTimestampMonotonic", "--value"],
                           capture_output=True, text=True, timeout=5)
        us = int((r.stdout or "0").strip() or 0)
        if us <= 0:
            return 1e9
        with open("/proc/uptime") as f:
            now_us = float(f.read().split()[0]) * 1e6
        return max(0.0, (now_us - us) / 1e6)
    except (OSError, ValueError, subprocess.SubprocessError):
        return 1e9


def _unit_definitely_dead(unit):
    """True only when systemd says the unit is in a KNOWN-dead state.

    Deliberately not `not _unit_alive(...)`: that treats "I could not tell" as
    dead, which is the exact mistake this whole audit is about. An unreadable or
    unexpected status must not block a toggle the enable command reported as
    succeeding."""
    try:
        st = subprocess.run(["systemctl", "is-active", unit],
                            capture_output=True, text=True, timeout=5)
        return st.stdout.strip() in ("inactive", "failed", "deactivating")
    except (OSError, subprocess.SubprocessError):
        return False


def _unit_alive(unit):
    try:
        st = subprocess.run(["systemctl", "is-active", unit],
                            capture_output=True, text=True, timeout=5)
        return st.stdout.strip() in ("active", "activating")
    except (OSError, subprocess.SubprocessError):
        return True                      # can't tell -> keep waiting, as before
