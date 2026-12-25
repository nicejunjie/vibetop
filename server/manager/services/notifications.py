"""Push notifications for the Work Board and Claude resets."""
import json
import os
import re
import stat
import threading
import time

import claude_reset_alerts
import webpush
import work_events

from ..core.files import _atomic_write
from ..core.identity import _user_home
from ..core.logs import log
from ..core.registry import _read_users_registry
from ..core.units import _sanitize_unit
from .work_board import CGROUP_ROOT, _work_snapshot

# Hidden since v1.38.251: the notices were not useful enough. The code stays for a
# better version. To bring it back: this flag, `hidden` on the `notify` row in
# shell/appreg.js, the notify.js script tag in desktop.html, and VT_RESET_ALERTS in
# usage-strips.js. While it is off nothing is watched, logged or sent.
NOTIFICATIONS = False

# ---- Notifications: the Work Board, pushed ----------------------------------
# A background look at every user's terminals every WORK_WATCH_STEP seconds.
# Changes worth telling someone about (work_events.diff: an agent CLI gone
# silent, a long command finished) are logged per user and sent as Web Push to
# the browsers that user subscribed (webpush.py).
#
# It has to be the manager doing the looking: the whole point is the moment when
# NO desktop is open, so nothing client-side can be the trigger.
#
# A push is skipped while a desktop of that user is open AND on screen (its
# heartbeat says `vis`, which it only does with its Notifications switch on):
# that desktop shows the notice as a toast, and the same
# thing arriving twice is how notifications get switched off. The event is
# logged either way.
WORK_WATCH_STEP = 10.0
WORK_WATCH_SEEN_SEC = 20          # a heartbeat this recent means "a desktop is open"
EVENTS_DIR = os.environ.get("VIBETOP_EVENTS_DIR") or "/var/lib/vibetop/events"
PUSH_DIR = os.environ.get("VIBETOP_PUSH_DIR") or "/var/lib/vibetop/push"
_events = work_events.EventLog(EVENTS_DIR)
_push = webpush.Push(PUSH_DIR, contact=os.environ.get("VIBETOP_PUSH_CONTACT"))
_work_prev = {}                   # user -> the previous snapshot's items
_UTERM_UNIT = re.compile(r"^vibetop-uterm-(.+)-(\d+)\.service$")


def _work_running_by_user():
    """{user: [n, ...]} for every running terminal unit, from the cgroup tree
    (a directory listing, no fork). Unit names carry the SANITIZED username, so
    they are matched back against the users this manager knows."""
    try:
        names = os.listdir(os.path.join(CGROUP_ROOT, "system.slice"))
    except OSError:
        return {}
    known = {_sanitize_unit(u): u for u in _read_users_registry()}
    out = {}
    for name in names:
        m = _UTERM_UNIT.match(name)
        if m and m.group(1) in known:
            out.setdefault(known[m.group(1)], []).append(int(m.group(2)))
    return out


def _desktop_watching(user, now):
    """A desktop of `user` reported, within WORK_WATCH_SEEN_SEC, that it is on
    screen -- it will show the notice as a toast, so a push would be a
    duplicate. Root reads a file in the user's home, so: no symlink, regular
    files only, a size cap."""
    path = os.path.join(_user_home(user), ".local/share/desktop-state.json")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return False
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return False
        data = json.loads(os.read(fd, 1 << 20))
    except (OSError, ValueError):
        return False
    finally:
        os.close(fd)
    inst = data.get("instances") if isinstance(data, dict) else None
    if not isinstance(inst, dict):
        return False
    for ent in inst.values():
        try:
            if (isinstance(ent, dict) and ent.get("vis") is True
                    and now - float(ent.get("ts", 0)) <= WORK_WATCH_SEEN_SEC):
                return True
        except (TypeError, ValueError):
            continue
    return False


def _push_message(event):
    if event["kind"] == "claude_reset":
        return {"title": event["title"], "body": event["body"], "kind": event["kind"],
                "tag": "vt-claude-reset-" + event["reset_id"]}
    return {"title": event["title"], "body": event.get("body") or "",
            "tag": "vt-term-%d" % event["n"], "n": event["n"], "kind": event["kind"]}


def _work_watch_once(now=None):
    """One look at everybody's terminals. Returns the events it logged."""
    now = time.time() if now is None else now
    logged = []
    by_user = _work_running_by_user()
    for user in [u for u in _work_prev if u not in by_user]:
        del _work_prev[user]                      # nothing running: forget, do not diff
    for user, running in by_user.items():
        try:
            items = _work_snapshot(user, running, now)["items"]
            events = _events.add(user, work_events.diff(_work_prev.get(user), items, now))
            _work_prev[user] = items
            if events and _push.subscriptions(user) and not _desktop_watching(user, now):
                for e in events:
                    threading.Thread(target=_push.send, args=(user, _push_message(e)),
                                     name="push", daemon=True).start()
            logged += events
        except Exception as e:
            log.warning("work watch (%s): %s", user, e)
    return logged


def _work_watch_loop():
    while True:
        time.sleep(WORK_WATCH_STEP)
        try:
            _work_watch_once()
        except Exception as e:
            log.warning("work watch: %s", e)


# Public Claude reset announcements are independent of the usage bars and run
# when all browsers are closed. One subscription to the feed serves the host.
RESET_ALERTS_FILE = os.environ.get("VIBETOP_RESET_ALERTS_FILE") or "/var/lib/vibetop/claude-reset-alerts.json"
_reset_alert_lock = threading.Lock()
_reset_alert_wake = threading.Event()
_reset_alert_snapshot = {"checked_at": None, "unreachable": False, "announcements": []}


def _read_reset_alerts():
    try:
        with open(RESET_ALERTS_FILE) as f:
            state = json.load(f)
        return {u: rec for u, rec in state.items() if isinstance(rec, dict)} if isinstance(state, dict) else {}
    except (FileNotFoundError, ValueError):
        return {}


def _write_reset_alerts(state):
    _atomic_write(RESET_ALERTS_FILE, json.dumps(state), owner="root", durable=True)


def _reset_alerts_status(user, enabled=None):
    with _reset_alert_lock:
        state = _read_reset_alerts()
        pref = state.get(user, {})
        if enabled is not None and (pref.get("enabled") is True) != enabled:
            pref["enabled"] = enabled
            state[user] = pref
            _write_reset_alerts(state)
            if enabled:
                _reset_alert_wake.set()
        snapshot = dict(_reset_alert_snapshot)
        on = pref.get("enabled") is True
    now = time.time()
    return {"enabled": on, "checked_at": snapshot["checked_at"], "unreachable": snapshot["unreachable"],
            "announcements": [a for a in snapshot["announcements"] if a["until"] > now],
            "subscriptions": len(_push.subscriptions(user))}


def _reset_alert_watch_once(now=None):
    now = time.time() if now is None else now
    with _reset_alert_lock:
        if not any(p.get("enabled") is True for p in _read_reset_alerts().values()):
            return False
        checked = _reset_alert_snapshot["checked_at"]
    if checked is None or not 0 <= now - checked < claude_reset_alerts.POLL_SEC:
        try:
            announcements = claude_reset_alerts.fetch(now)
        except (OSError, ValueError) as e:
            log.warning("Claude reset announcements: %s", e)
            with _reset_alert_lock:
                _reset_alert_snapshot.update(checked_at=now, unreachable=True)
            return True
        with _reset_alert_lock:
            _reset_alert_snapshot.update(checked_at=now, unreachable=False, announcements=announcements)

    pending = []
    with _reset_alert_lock:
        if _reset_alert_snapshot["unreachable"]:
            return True
        state = _read_reset_alerts()
        changed = False
        for user, pref in state.items():
            if pref.get("enabled") is not True:
                continue
            delivered = pref.setdefault("notices", {})
            has_push = bool(_push.subscriptions(user))
            for offer in _reset_alert_snapshot["announcements"]:
                if offer["until"] <= now:
                    continue
                key = offer["id"]
                notice = claude_reset_alerts.event(offer, now)
                if key not in delivered:
                    _events.add(user, [notice])
                    delivered[key] = False
                    changed = True
                if not delivered[key] and has_push:
                    pending.append((user, key, notice, min(86400, max(1, int(offer["until"] - now)))))
            if len(delivered) > 256:
                pref["notices"] = dict(list(delivered.items())[-256:])
                changed = True
        if changed:
            _write_reset_alerts(state)
    # A visible desktop can be unattended. Send these infrequent offers to the
    # subscribed devices too, and let push-enabled clients skip the toast.
    for user, key, notice, ttl in pending:
        try:
            with _reset_alert_lock:
                if _read_reset_alerts().get(user, {}).get("enabled") is not True:
                    continue
            sent = _push.send(user, _push_message(notice), ttl=ttl)
            if any(200 <= code < 300 for _, code, _ in sent):
                with _reset_alert_lock:
                    state = _read_reset_alerts()
                    state[user]["notices"][key] = True
                    _write_reset_alerts(state)
        except Exception as e:
            log.warning("Claude reset push (%s): %s", user, e)
    return True


def _reset_alert_watch_loop():
    while True:
        _reset_alert_wake.clear()
        delay = claude_reset_alerts.POLL_SEC
        try:
            if _reset_alert_watch_once():
                with _reset_alert_lock:
                    checked = _reset_alert_snapshot["checked_at"]
                delay = max(1, min(delay, checked + delay - time.time()))
        except Exception as e:
            log.warning("Claude reset watcher: %s", e)
        _reset_alert_wake.wait(delay)
