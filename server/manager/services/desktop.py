"""Desktop and Files-tab state synced across a user's devices."""
import json
import os
import re
import threading
import urllib.parse

from ..core.files import _atomic_write
from ..core.identity import APP_USER, _ctx_home
from ..core.user_files import _read_user_text

# Files app tab set — shared across a user's devices (one set, loaded when the
# Files app opens, saved on change). Each entry is an ABSOLUTE folder path
# (e.g. "/home/you/Documents"); entries written by the retired FileBrowser
# wrapper ("/files/files/<enc>") are migrated on read/write.
# Per the request user's home (multi-user).
def _files_tabs_file():
    return os.path.join(_ctx_home(), ".local/share/desktop-files-tabs.json")


_files_tabs_lock = threading.Lock()


def _files_tabs_default():
    """The folder a user with no stored tab set opens at: their own home."""
    return _ctx_home() or "/"


def _fb_url_to_path(p):
    """Migrate a tab entry written by the retired FileBrowser wrapper
    ("/files/files/home/you/x") to the absolute path it meant — its segments are
    percent-encoded. Only ever called on an entry carrying that prefix."""
    rest = p.split("/files/files", 1)[1]
    rest = rest.split("?")[0].split("#")[0]
    segs = []
    for seg in rest.split("/"):
        if seg:
            segs.append(urllib.parse.unquote(seg))
    return "/" + "/".join(segs)


def _files_tab_paths(raw):
    """Sanitize a stored/posted tab list to absolute folder paths (max 32)."""
    if not isinstance(raw, list):
        return []
    out = []
    for p in raw[:32]:
        if not isinstance(p, str) or not p or len(p) > 2048:
            continue
        if p.startswith("/files/files"):
            p = _fb_url_to_path(p)
        if not p.startswith("/") or "\x00" in p:
            continue
        out.append(p)
    return out


def _desktop_state_file():
    return os.path.join(_ctx_home(), ".local/share/desktop-state.json")
# Desktop state is a per-instance registry: {"instances": {id: {open, active, ts}},
# "reset_epoch": N}. The Start-menu "running" dots show the UNION of apps open
# across instances seen within DESKTOP_TTL (a heartbeat keeps an instance live);
# windows themselves are local to each instance. reset_epoch is bumped by
# /api/reset so every instance can detect a logout/reset and clear itself.
# Liveness window for the union. Must comfortably exceed browsers' background-tab
# timer throttling — Chrome drops hidden tabs to ~1 heartbeat/minute after 5min —
# or an idle/backgrounded machine ages out and its "running" dots wrongly go dark
# on other machines. 120s gives ~2x margin over the 60s throttle; the tradeoff is
# a machine that fully closed/slept still shows green for up to this long.
DESKTOP_TTL = 120         # seconds; an instance idle longer drops out of the union
DESKTOP_MAX_INSTANCES = 24
_SSE_MAX_CLIENTS = 64   # cap concurrent /api/events streams; each pins a thread for the client's lifetime
_SSE_MAX_PER_USER = 12  # per-user sub-cap so one user's many tabs can't starve the global pool
_sse_per_user = {}      # user -> open /api/events stream count (guarded by _metrics_lock)
_desktop_lock = threading.Lock()
# Per-user "bring the Browser app to the front" signal (a monotonic counter). A
# terminal's xdg-open/$BROWSER shim opens a URL in the user's Browser server-side,
# with no front-end to switch the desktop — so browser-open bumps this and the
# user's /api/events SSE streams push an `open-browser` event that the desktop acts
# on (activates the Browser app).
_browser_focus = {}
_browser_focus_lock = threading.Lock()


def _signal_browser_focus(user):
    with _browser_focus_lock:
        _browser_focus[user] = _browser_focus.get(user, 0) + 1


def _browser_focus_count(user):
    with _browser_focus_lock:
        return _browser_focus.get(user, 0)
# The deployed service-worker file; its VERSION is the shell version. /api/events
# (SSE) watches it and pushes a 'reload' to every connected client when it changes
# (a deploy), so clients refresh without polling.
SW_FILE = os.path.expanduser(f"~{APP_USER}/vibetop-www/sw.js")
_SW_VER_RE = re.compile(r"VERSION\s*=\s*['\"]([^'\"]+)['\"]")


def _shell_version():
    try:
        with open(SW_FILE) as f:
            m = _SW_VER_RE.search(f.read(2000))
        if m:
            return m.group(1)
    except OSError:
        pass
    return "?"


def _read_desktop_state():
    """Load the desktop registry, tolerating a missing/old-format/corrupt file."""
    try:
        data = json.loads(_read_user_text(_desktop_state_file()))
        if not isinstance(data, dict):
            raise ValueError
    except (FileNotFoundError, json.JSONDecodeError, ValueError):
        data = {}
    if not isinstance(data.get("instances"), dict):
        data["instances"] = {}
    if not isinstance(data.get("reset_epoch"), int):
        data["reset_epoch"] = 0
    # close_targets: {appId: [instanceId,...]} — the live instances that should
    # close that app (cross-device close). An instance closes the app when it sees
    # its own id listed; it then reports an open-set without the app, and the
    # server prunes it out. Targeting by id (not a global flag) means reloading the
    # holding instance still closes it, and a stuck holder can't poison the app for
    # other devices.
    if not isinstance(data.get("close_targets"), dict):
        data["close_targets"] = {}
    return data


def _desktop_prune_targets(state, now):
    """Keep a close target only while its instance is still live AND still reports
    the app open. Honoring a close (reporting an open-set without the app) or going
    stale drops the instance out; an app with no targets left is removed."""
    insts = state["instances"]
    out = {}
    for app, ids in (state.get("close_targets") or {}).items():
        keep = [i for i in ids
                if isinstance(insts.get(i), dict)
                and (now - float(insts[i].get("ts", 0) or 0)) <= DESKTOP_TTL
                and app in (insts[i].get("open") or [])]
        if keep:
            out[app] = keep
    state["close_targets"] = out
    return out


def _write_desktop_state(data):
    _atomic_write(_desktop_state_file(), json.dumps(data))


def _desktop_cap(data):
    """Bound the registry to the most-recently-seen instances."""
    insts = data["instances"]
    if len(insts) > DESKTOP_MAX_INSTANCES:
        keep = sorted(insts.items(), key=lambda kv: kv[1].get("ts", 0),
                      reverse=True)[:DESKTOP_MAX_INSTANCES]
        data["instances"] = dict(keep)


def _desktop_union(data, now):
    """Apps open across instances seen within DESKTOP_TTL (order-preserving)."""
    seen = []
    for ent in data["instances"].values():
        try:
            if now - float(ent.get("ts", 0)) > DESKTOP_TTL:
                continue
        except (TypeError, ValueError):
            continue
        for app in ent.get("open", []):
            if app not in seen:
                seen.append(app)
    return seen
