"""Host-wide settings files edited by the Config app."""
import json
import os
import re
import threading

from ..core.background import _cache, _cache_lock
from ..core.files import _atomic_write
from ..core.logs import log

# ---- Idle reaper (opt-in; default OFF) ---------------------------------------
# Per-user services start on demand but are otherwise only stopped by an explicit
# Logout — so a user who just closes the tab leaves a full stack (ttyd + two xpra
# displays = Xorg+Chromium each) resident forever. The reaper stops the RAM-hog
# services of a user idle (no web heartbeat) longer than the admin-set threshold. Opt-in via the Config app; policy is host-wide.
IDLE_POLICY_FILE = os.environ.get("IDLE_POLICY_FILE") or "/var/lib/vibetop/idle.json"
_idle_lock = threading.Lock()
IDLE_MIN_HOURS, IDLE_MAX_HOURS = 1, 168        # 1 hour .. 1 week
IDLE_DEFAULT_HOURS = 2


def _read_idle_policy():
    """{"enabled": bool, "hours": int(clamped), "reapTerminals": bool}. Missing
    or corrupt file -> all defaults (disabled), so the reaper is OFF by default."""
    try:
        with open(IDLE_POLICY_FILE) as f:
            d = json.load(f)
        d = d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        d = {}
    try:
        hours = int(d.get("hours"))
    except (TypeError, ValueError):
        # Legacy files stored the threshold in `minutes`; convert (round up) so an
        # already-enabled reaper keeps a sane threshold instead of the default.
        try:
            hours = max(1, (int(d["minutes"]) + 59) // 60)
        except (TypeError, ValueError, KeyError):
            hours = IDLE_DEFAULT_HOURS
    hours = max(IDLE_MIN_HOURS, min(IDLE_MAX_HOURS, hours))
    return {"enabled": bool(d.get("enabled", False)), "hours": hours,
            "reapTerminals": bool(d.get("reapTerminals", False))}


def _write_idle_policy(enabled, hours, reap_terminals):
    with _idle_lock:
        try:
            os.makedirs(os.path.dirname(IDLE_POLICY_FILE), exist_ok=True)
            _atomic_write(IDLE_POLICY_FILE, json.dumps(
                {"enabled": bool(enabled), "hours": int(hours),
                 "reapTerminals": bool(reap_terminals)}), owner="root")
        except OSError as e:
            log.warning("idle policy write failed: %s", e)


# Host-wide "show coach-tip hints" flag (the blue feature-tip banners, coach.js).
# Toggled from the Config app; rides the desktop heartbeat so every client — incl.
# the terminal /tN/ iframes via localStorage — converges within ~5s.
HINTS_POLICY_FILE = os.environ.get("HINTS_POLICY_FILE") or "/var/lib/vibetop/hints.json"
_hints_lock = threading.Lock()


def _read_hints_enabled():
    """True = show feature hints (the historical default). Missing/corrupt -> True."""
    try:
        with open(HINTS_POLICY_FILE) as f:
            d = json.load(f)
        return bool(d.get("enabled", True)) if isinstance(d, dict) else True
    except (OSError, ValueError):
        return True


def _write_hints_enabled(enabled):
    with _hints_lock:
        try:
            os.makedirs(os.path.dirname(HINTS_POLICY_FILE), exist_ok=True)
            _atomic_write(HINTS_POLICY_FILE, json.dumps({"enabled": bool(enabled)}), owner="root")
        except OSError as e:
            log.warning("hints policy write failed: %s", e)


# Host-wide Start-menu layout: "grid" (everyday apps as tiles — the default since
# v1.38.148) or "list" (the original one-row-per-app menu). Host-wide and in
# Config like the hints flag; rides the same heartbeat, so clients converge in ~5s.
STARTMENU_POLICY_FILE = os.environ.get("STARTMENU_POLICY_FILE") or "/var/lib/vibetop/startmenu.json"
STARTMENU_LAYOUTS = ("grid", "list")
_startmenu_lock = threading.Lock()


def _read_startmenu_layout():
    """'grid' (default) or 'list'. Missing/corrupt/unknown -> 'grid'."""
    try:
        with open(STARTMENU_POLICY_FILE) as f:
            d = json.load(f)
        v = d.get("layout") if isinstance(d, dict) else None
        return v if v in STARTMENU_LAYOUTS else "grid"
    except (OSError, ValueError):
        return "grid"


def _write_startmenu_layout(layout):
    with _startmenu_lock:
        try:
            os.makedirs(os.path.dirname(STARTMENU_POLICY_FILE), exist_ok=True)
            _atomic_write(STARTMENU_POLICY_FILE, json.dumps({"layout": layout}), owner="root")
        except OSError as e:
            log.warning("startmenu policy write failed: %s", e)


# Host-wide address of the smart plug behind the Monitor's WALL row. Host-wide
# for the same reason the hints flag is: it describes THIS MACHINE (what it is
# plugged into), not a preference of whoever happens to be looking at it.
#
# It shipped as VIBETOP_POWER_PLUG in /etc/vibetop/manager.env, which meant a
# root shell, knowing the file exists, and a manager restart — and the deploy
# rewrites that file, so the key also had to be added to VT_ENV_PRESERVE or it
# reverted at the next Update. That is a lot of ceremony for an IP address, and
# every step of it is invisible from the UI that shows the number.
#
# Precedence is deliberately one-way: once the file exists it is the ONLY
# authority, so a blank field genuinely turns the row off. Falling back to the
# env var on blank would make the UI unable to undo what the UI just did.
# Before that first save, the env var still decides — so an unattended install
# that sets it keeps working untouched, and the setting it wrote appears in the
# panel as the current value rather than as an empty box.
POWER_POLICY_FILE = os.environ.get("POWER_POLICY_FILE") or "/var/lib/vibetop/power.json"
_power_lock = threading.Lock()

# A hostname, optionally :port, optionally http(s)://, optionally one trailing
# slash. Everything else is refused: this string becomes a URL that the ROOT
# manager fetches, so a path, a query, a fragment or user:pass@ has no business
# in it, and a scheme like file:// must never reach urlopen. (No IPv6 literal —
# it would need brackets to be a valid authority; use a hostname.)
# \Z, not $: Python's $ also matches just before a trailing newline, so "$" would
# accept an address with one smuggled onto the end.
_PLUG_RE = re.compile(
    r"^(?:https?://)?[A-Za-z0-9](?:[A-Za-z0-9.\-]{0,251}[A-Za-z0-9])?(?::(\d{1,5}))?/?\Z")


def _valid_plug(s):
    """True if `s` is a safe plug address, or blank (= feature off)."""
    s = (s or "").strip()
    if not s:
        return True
    if len(s) > 255:
        return False
    m = _PLUG_RE.match(s)
    if not m:
        return False
    return not m.group(1) or 1 <= int(m.group(1)) <= 65535


def _read_power_plug():
    """The configured plug address, or "" for none.

    The file wins whenever it EXISTS (even holding ""), because that is an
    operator's explicit answer; the env var is only the pre-UI default."""
    try:
        with open(POWER_POLICY_FILE) as f:
            d = json.load(f)
        if isinstance(d, dict) and isinstance(d.get("plug"), str):
            return d["plug"].strip()
    except (OSError, ValueError):
        pass
    return os.environ.get("VIBETOP_POWER_PLUG", "").strip()


def _write_power_plug(plug):
    with _power_lock:
        try:
            os.makedirs(os.path.dirname(POWER_POLICY_FILE), exist_ok=True)
            _atomic_write(POWER_POLICY_FILE,
                          json.dumps({"plug": (plug or "").strip()}), owner="root")
        except OSError as e:
            log.warning("power policy write failed: %s", e)
    with _cache_lock:
        _cache.pop("power_plug", None)     # so the next status poll sees it now


# Host-wide terminal history: the size of each session daemon's replay ring
# (vibetop-session's CLAUDE_SESSION_BUFSIZE). Every (re)connect rebuilds the tab
# from that ring alone, so it — not xterm's 50,000-line scrollback — is how far
# back a terminal can scroll after a reload. Same one-way precedence as the plug:
# once the Config panel has saved, the file is the only authority; before that
# the env var (bytes) still decides, else the daemon's 2 MB default. Read at
# terminal START, so a change reaches only terminals opened after it.
TERMINAL_POLICY_FILE = (os.environ.get("TERMINAL_POLICY_FILE")
                        or "/var/lib/vibetop/terminal.json")
TERM_HISTORY_MB_DEFAULT = 2
# 32 MB × MAX_INSTANCE terminals is the worst-case resident cost per user; a slow
# link is already protected by the daemon's adaptive replay, which swaps an
# un-sent backlog for the current screen after ~2.5s.
TERM_HISTORY_MB_MAX = 32
_terminal_policy_lock = threading.Lock()


def _read_term_history_mb():
    try:
        with open(TERMINAL_POLICY_FILE) as f:
            d = json.load(f)
        v = d.get("historyMB") if isinstance(d, dict) else None
        if isinstance(v, int) and not isinstance(v, bool) \
                and 1 <= v <= TERM_HISTORY_MB_MAX:
            return v
    except (OSError, ValueError):
        pass
    try:
        b = int(os.environ.get("CLAUDE_SESSION_BUFSIZE", ""))
        return max(1, min(TERM_HISTORY_MB_MAX, round(b / (1024 * 1024))))
    except ValueError:
        return TERM_HISTORY_MB_DEFAULT


# What a terminal restored after a reboot does with the command that was
# running (vibetop-session restore_plan): "auto" resumes Claude Code and re-runs
# programs a re-run cannot harm, typing every other command without running it;
# "type" only ever types; "off" leaves the prompt empty.
TERM_RESTORE_MODES = ("auto", "type", "off")


def _read_terminal_policy():
    try:
        with open(TERMINAL_POLICY_FILE) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _read_term_restore_mode():
    v = _read_terminal_policy().get("restoreCommands")
    return v if v in TERM_RESTORE_MODES else "auto"


def _write_terminal_policy(**changes):
    """Merge `changes` into the policy file, so saving one setting never drops
    the other."""
    with _terminal_policy_lock:
        d = _read_terminal_policy()
        d.update(changes)
        os.makedirs(os.path.dirname(TERMINAL_POLICY_FILE), exist_ok=True)
        _atomic_write(TERMINAL_POLICY_FILE, json.dumps(d), owner="root")


def _write_term_history_mb(mb):
    _write_terminal_policy(historyMB=int(mb))
