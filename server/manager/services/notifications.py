"""Push notifications for the Work Board."""
import json
import os
import re
import stat
import threading
import time

import webpush
import work_events

from ..core.identity import _user_home
from ..core.logs import log
from ..core.registry import _read_users_registry
from ..core.units import _sanitize_unit
from .work_board import CGROUP_ROOT, _work_snapshot

# Hidden since v1.38.251: the notices were not useful enough. The code stays for a
# better version. To bring it back: this flag, `hidden` on the `notify` row in
# shell/appreg.js and the notify.js script tag in desktop.html. While it is off nothing
# is watched, logged or sent.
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
