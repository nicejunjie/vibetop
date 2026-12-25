"""Presence, and the opt-in reaper for idle users."""
import json
import os
import time

from ..core.background import _cache, _cache_lock
from ..core.identity import _user_home
from ..core.logs import log
from ..core.registry import _read_users_registry
from ..core.user_files import _read_user_text
from .desktop import DESKTOP_TTL
from .policies import _read_idle_policy
from .schedules import _user_has_pending_schedule
from .terminals import _list_running_terminals, _stop_user_terminal
from .xpra import _stop_user_xpra


def _user_presence(user):
    """(last_ts, live_devices) from a user's OWN desktop-state.json (built from
    _user_home(user), NOT _ctx_home — the reaper runs off the request path).

    `last_ts` is the newest instance heartbeat (epoch seconds) or None if the user
    has no desktop state / no instances; `live_devices` counts the instances whose
    heartbeat is within DESKTOP_TTL, i.e. browsers currently holding a desktop.
    One reader for both so the parse guards can't drift apart."""
    path = os.path.join(_user_home(user), ".local/share/desktop-state.json")
    try:
        state = json.loads(_read_user_text(path, user))
    except (OSError, ValueError):
        return None, 0
    inst = state.get("instances") if isinstance(state, dict) else None
    if not isinstance(inst, dict):
        return None, 0
    ts = [e["ts"] for e in inst.values()
          if isinstance(e, dict) and isinstance(e.get("ts"), (int, float))]
    if not ts:
        return None, 0
    now = time.time()
    return max(ts), sum(1 for t in ts if (now - t) < DESKTOP_TTL)


def _user_last_heartbeat(user):
    """Newest instance `ts` for a user, or None. See _user_presence."""
    return _user_presence(user)[0]


def _reap_user(user, reap_terminals=False):
    """Stop a user's per-user services to reclaim resources, WITHOUT wiping any of
    their state (desktop layout / notes / office / browser profile all survive, so
    their windows restore on next login). Mirrors the service-stopping subset of
    _handle_reset but takes an explicit `user`, so it's safe from a background
    thread. Always stops the RAM hogs (Browser + X11 xpra); stops terminals only
    when reap_terminals (they're cheap and may hold a running job)."""
    stopped = {"terminals": [], "xpra": []}
    if reap_terminals:
        try:
            running = _list_running_terminals(user)
        except Exception:
            running = []
        for n in running:
            try:
                _stop_user_terminal(user, n)
            except Exception:
                pass
        if running:
            stopped["terminals"] = running
        with _cache_lock:
            _cache.pop("running_terminals:" + user, None)
    for kind in ("browser", "x11"):
        try:
            _stop_user_xpra(user, kind)
            stopped["xpra"].append(kind)
        except Exception:
            pass
        with _cache_lock:
            _cache.pop(f"xpra_port:{kind}:" + user, None)
    log.info("reaper: reaped idle user %s (terminals=%s xpra=%s)",
             user, stopped["terminals"], stopped["xpra"])
    return stopped


def _reap_idle_users(now=None):
    """One reaper pass. No-op (returns []) when disabled. Returns the list of
    reaped users (for tests/logging). Candidates come from the users registry
    (every user who ever opened a per-user app has a slot) — cheap, no per-tick
    subprocess; a user with no desktop state or a fresh heartbeat is skipped."""
    policy = _read_idle_policy()
    if not policy["enabled"]:
        return []
    now = time.time() if now is None else now
    cutoff = policy["hours"] * 3600
    reaped = []
    for user in list(_read_users_registry().keys()):
        try:
            last = _user_last_heartbeat(user)
            if last is None or (now - last) <= cutoff:
                continue
            # A pending scheduled message targets a specific terminal; reaping it
            # would make the schedule fail with "terminal N is not running" at
            # exactly the unattended moment the feature exists for. The other
            # (expensive) services are still reclaimed.
            reap_terms = policy["reapTerminals"] and not _user_has_pending_schedule(user)
            _reap_user(user, reap_terms)
            reaped.append(user)
        except Exception as e:
            log.warning("reaper: failed to reap %s: %s", user, e)
    return reaped


def _reaper_loop():
    """Background thread: one idle pass per minute (a no-op while the policy is
    disabled, which is the default)."""
    while True:
        time.sleep(60)
        try:
            _reap_idle_users()
        except Exception as e:
            log.warning("reaper loop error: %s", e)
