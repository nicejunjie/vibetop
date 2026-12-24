#!/usr/bin/env python3
"""Terminal manager & system status API.

Listens on 127.0.0.1:7680, proxied by nginx at /api/.
Runs as root so it can manage systemd units.

Endpoints:
  POST /api/terminals/{n}/start   — start session + ttyd for instance N
  POST /api/terminals/{n}/stop    — stop ttyd + session for instance N
  GET  /api/terminals/status      — {"running": [...], "order": [...], "schedules": [...]}
  POST /api/terminals/order       — save this user's tab order (synced per user)
  GET/POST /api/terminals/schedules — messages queued to be typed into a terminal
                                    (one-shot, or a loop with every+until)
  POST /api/terminals/schedules/cancel — drop one queued message
  GET  /api/system/status         — CPU, memory, uptime, terminal count
"""

import base64
import browser_lite
from browser_proxy_deploy import production_activation, sync_directory
import browser_proxy
import collections
import contextlib
import ctypes
import ctypes.util
import hashlib
import hmac
import ipaddress
import html
import http.cookies
import http.server
import json
import logging
import logging.handlers
import mimetypes
import multiprocessing
import grp
import os
import pwd
import re
import secrets
import signal
import shlex
import shutil
import stat
import posixpath
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time
import threading
import urllib.parse
import zipfile
import glob
from datetime import datetime
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor

import system_status  # sibling module: /api/system/status data collection
import metrics_history  # sibling module: the 7-day system-metrics ring
import usage_history    # sibling module: plan-usage readings over time + pace
import claude_reset_alerts
import work_events      # sibling module: which terminal changes are worth a notice
import webpush          # sibling module: Web Push (VAPID + aes128gcm)
import stats_worker   # transcript analytics run in separate spawned processes
import terminal_transport
import service_discovery  # sibling module: /api/services/discover network-service scan

# ---- logging -----------------------------------------------------------------
# Selective + leveled: errors and significant events (terminal/app launches,
# reset, cross-device close, office save-back, deploys, SSE pushes) at INFO; the
# noisy per-request access log only at DEBUG (`LOG_LEVEL=DEBUG` on the unit).
# Emitted to stderr (systemd journal: `journalctl -u vibetop-manager`) AND a
# **self-rotating file** so logs stay bounded/cleaned without any external config:
# /var/log/vibetop/manager.log, ~2 MB × 5 = ~12 MB cap, oldest auto-pruned.
LOG_FILE = "/var/log/vibetop/manager.log"


def _setup_logging():
    lg = logging.getLogger("vibetop")
    if lg.handlers:                 # idempotent (the module is re-imported under pytest)
        return lg
    lg.setLevel(getattr(logging, os.environ.get("LOG_LEVEL", "INFO").upper(), logging.INFO))
    lg.propagate = False
    sh = logging.StreamHandler(sys.stderr)               # -> journald (it adds the timestamp)
    sh.setFormatter(logging.Formatter("%(levelname)s %(message)s"))
    lg.addHandler(sh)
    try:                                                 # bounded, self-cleaning file
        os.makedirs(os.path.dirname(LOG_FILE), exist_ok=True)
        fh = logging.handlers.RotatingFileHandler(LOG_FILE, maxBytes=2_000_000, backupCount=5)
        fh.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s",
                                          "%Y-%m-%d %H:%M:%S"))
        lg.addHandler(fh)
    except OSError:
        pass                                             # no /var/log perms -> journal only
    return lg


log = _setup_logging()

# Upper bound on terminal instances. Reads MAX_INSTANCES so it can't drift from
# the installer's nginx port map (server/install.sh generates /tN/ routes for
# 1..MAX_INSTANCES); a hardcoded 50 here would reject terminals the nginx map
# happily routes when the installer is run with a higher MAX_INSTANCES.
try:
    MAX_INSTANCE = int(os.environ.get("MAX_INSTANCES", "50"))
except ValueError:
    MAX_INSTANCE = 50

# Tiny TTL memo for hot-path values that are cheap to go slightly stale but
# expensive to recompute (each forks a subprocess). /api/system/status and
# /api/terminals/status are polled every few seconds by every open client.
_cache_lock = threading.Lock()
_cache = {}  # key -> (value, expires_at_monotonic)


def _cached(key, ttl, producer):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get(key)
        if hit and hit[1] > now:
            return hit[0]
    # Produce outside the lock so a slow subprocess never blocks other handler
    # threads; a rare double-compute on concurrent misses is harmless.
    value = producer()
    with _cache_lock:
        _cache[key] = (value, time.monotonic() + ttl)
    return value


# A negative memo: "this failed recently, don't pay for it again". Separate from
# _cached because the thing being remembered has no value to return and its cost
# is precisely what we are avoiding — re-running the producer to learn "still
# broken" is the bug, not the cache miss.
def _note_failure(key, ttl):
    with _cache_lock:
        _cache["fail:" + key] = (True, time.monotonic() + ttl)


# A small token bucket for endpoints that write to the log on a client's say-so.
# Refills one slot per _LOG_BUDGET_WINDOW / _LOG_BUDGET_N seconds.
_LOG_BUDGET_N, _LOG_BUDGET_WINDOW = 20, 300.0
_log_budget_state = {}


def _log_budget(key):
    """True when `key` may write another log line. Bounded state: one entry per
    (endpoint, user), which is closed over the host's real users."""
    now = time.monotonic()
    with _cache_lock:
        tokens, last = _log_budget_state.get(key, (float(_LOG_BUDGET_N), now))
        tokens = min(float(_LOG_BUDGET_N),
                     tokens + (now - last) * (_LOG_BUDGET_N / _LOG_BUDGET_WINDOW))
        if tokens < 1.0:
            _log_budget_state[key] = (tokens, now)
            return False
        _log_budget_state[key] = (tokens - 1.0, now)
        return True


def _recent_failure(key):
    now = time.monotonic()
    with _cache_lock:
        hit = _cache.get("fail:" + key)
        return bool(hit and hit[1] > now)


# A refresh-ahead memo for producers too slow to ever run on a request thread.
#
# _cached makes the FIRST caller after expiry pay the whole cost, so a 15s `du`
# sweep behind a 30s TTL means opening the Config app half a minute after the
# last look costs 15 SECONDS. A longer TTL only makes the number staler without
# making anyone wait less; the fix is to stop putting the work on the request
# path at all. This returns the last known value IMMEDIATELY and refreshes in a
# daemon thread, exactly as _codex_usage_api already does for its HTTP fetch.
#
# `fresh` is how old a value may be before a refresh is kicked off; the value
# itself is served however old it is (None only before the first one lands), so
# a caller never blocks. `inflight` is the thundering-herd guard: N clients
# polling during a slow refresh start ONE producer between them.
_bg_lock = threading.Lock()
_bg = {}            # key -> {"val":…, "at":…, "inflight":bool, "started":…}

# A dedicated spawned worker per provider keeps each module's per-file cache
# warm without retaining its parse allocations in the HTTP manager. `spawn`
# avoids inheriting the manager's large heap when the worker starts.
_stats_pool_lock = threading.Lock()
_stats_pools = {}


def _stats_from_worker(provider, home):
    with _stats_pool_lock:
        pool = _stats_pools.get(provider)
        if pool is None:
            pool = ProcessPoolExecutor(max_workers=1,
                                       mp_context=multiprocessing.get_context("spawn"))
            _stats_pools[provider] = pool
    try:
        return pool.submit(stats_worker.compute, provider, home).result(timeout=180)
    except Exception:
        with _stats_pool_lock:
            if _stats_pools.get(provider) is pool:
                _stats_pools.pop(provider)
                pool.shutdown(wait=False, cancel_futures=True)
        raise


def _bg_cached(key, fresh, producer, block_first=False, retry_after=30.0):
    """`retry_after` is how long a FAILED producer is left alone before another
    attempt. The default suits the expensive producers this was written for (a
    `du` sweep, an HTTP usage fetch), where retrying hard costs more than the
    staleness does. A cheap producer refreshed every second wants a much shorter
    floor, or one dropped packet blanks its reading for half a minute.

    `block_first` computes the FIRST value synchronously instead of reporting
    that none exists yet. Use it when the producer is slow enough to be worth
    moving off the steady-state path but short enough to wait for once per
    process — it keeps the response shape unchanged, so callers need no
    "pending" branch. Leave it off when a first call would block long enough to
    look like a hang; those callers must render a waiting state instead."""
    now = time.monotonic()
    with _bg_lock:
        ent = _bg.setdefault(key, {"val": None, "at": -1e9, "inflight": False,
                                   "started": -1e9})
        stale = now - ent["at"] >= fresh and now >= ent.get("retry_at", 0.0)
        # A producer that hangs must not wedge the key forever: allow a retry
        # once it has been running for more than 4x the freshness window.
        wedged = ent["inflight"] and now - ent["started"] > max(60.0, fresh * 4)
        if stale and (not ent["inflight"] or wedged):
            ent["inflight"] = True
            ent["started"] = now
            if block_first and ent["at"] <= -1e8:
                # Nothing measured yet AND the caller cannot render a wait state.
                # Compute inline, still holding `inflight` so concurrent callers
                # do not each start their own producer.
                pass
            else:
                threading.Thread(target=_bg_refresh,
                                 args=(key, producer, retry_after),
                                 name="bg-" + key[:24], daemon=True).start()
                return ent["val"], ent["at"] > -1e8
        else:
            return ent["val"], ent["at"] > -1e8
    # Inline first compute, OUTSIDE the lock so other keys are not blocked.
    _bg_refresh(key, producer, retry_after)
    with _bg_lock:
        ent = _bg[key]
        return ent["val"], ent["at"] > -1e8


def _bg_refresh(key, producer, retry_after=30.0):
    val, ok = None, False
    try:
        val, ok = producer(), True
    except Exception as e:
        log.warning("background refresh of %s failed: %s", key, e)
    with _bg_lock:
        ent = _bg.setdefault(key, {})
        ent["inflight"] = False
        if ok:
            ent["val"], ent["at"] = val, time.monotonic()
            ent["retry_at"] = 0.0
        else:
            # `at` is deliberately NOT stamped on failure: the last good value
            # must keep its real age rather than be laundered into looking fresh.
            # But the key would then be permanently stale, so every request would
            # kick another doomed producer — hence an explicit retry floor.
            ent["retry_at"] = time.monotonic() + retry_after


# ---- system-health warnings --------------------------------------------------
# A single, extensible producer of "something is wrong" alerts, surfaced as a red
# banner on EVERY client via the desktop heartbeat (see /api/desktop). It is the
# generic mechanism: to add a future warning (a wedged service, an overheating GPU,
# a failed backup…), append another block here that returns
#   {"id": <stable-slug>, "level": "warn"|"critical", "text": <human message>}
# The frontend keys dismissal on id+level, so an escalation (warn -> critical)
# re-surfaces even after the user dismissed the milder one. Kept cheap — this rides
# the 5s heartbeat (memoized ~5s); each check must be a fast syscall, no subprocess.
def _system_warnings():
    warns = []
    # Disk almost full: the operator's own workloads (not vibetop) can fill the
    # root FS; when they do, atomic state writes / terminals / saves fail in
    # confusing, intermittent ways. Surface it loudly BEFORE 100%. %/free match df.
    try:
        st = os.statvfs("/")
        used = st.f_blocks - st.f_bfree
        denom = used + st.f_bavail
        pct = round(100.0 * used / denom) if denom > 0 else 0
        free_gb = st.f_frsize * st.f_bavail / (1024 ** 3)
        if pct >= 95 or free_gb < 2:
            warns.append({"id": "disk", "level": "critical",
                          "text": "Disk almost full — %d%% used, %.1f GB free. "
                                  "Free space now; apps, terminals and saves may fail." % (pct, free_gb)})
        elif pct >= 90 or free_gb < 10:
            warns.append({"id": "disk", "level": "warn",
                          "text": "Low disk space — %d%% used, %.1f GB free." % (pct, free_gb)})
    except Exception:
        pass
    return warns


# ---- lightweight self-metrics ------------------------------------------------
# In-process counters surfaced at GET /api/metrics for self-diagnosis (the next
# weird sync/load bug should be answerable from data, not theory). Cheap: a dict
# behind a lock, bumped on the hot path. No external deps, no time series — a
# snapshot. The SSE /api/events stream is excluded from the latency average (it's
# long-lived by design and would dwarf everything).
_METRICS = {
    "requests_total": 0,           # every request, incl. /api/ping + SSE
    "request_seconds_total": 0.0,  # summed latency of non-SSE requests
    "request_counted": 0,          # denominator for the average (non-SSE)
    "in_flight": 0,                # gauge: requests currently being served
    "responses": {},               # status code -> count
    "errors_total": 0,             # responses with code >= 500
    "sse_clients": 0,              # gauge: open /api/events streams
    "terminals_started_total": 0,
    "terminals_stopped_total": 0,
}
_metrics_lock = threading.Lock()
_START_TIME = time.time()


def _metric_inc(key, n=1):
    with _metrics_lock:
        _METRICS[key] += n


def _list_running_terminals(user=None):
    # Running terminal instance numbers for `user` (per-user vibetop-uttyd-<user>-<N>
    # transient units). On the status hot path (every client polls this every few
    # seconds). A wedged systemd/D-Bus must not stall every poll behind it forever,
    # so cap the fork with a timeout and degrade to "none running" rather than raise.
    pat = ("vibetop-uttyd-%s-*" % _sanitize_unit(user)) if user else "vibetop-uttyd-*"
    try:
        out = subprocess.run(
            ["systemctl", "list-units", pat,
             "--no-pager", "--plain", "--no-legend", "--all"],
            capture_output=True, text=True, timeout=10,
        )
    except (subprocess.TimeoutExpired, OSError) as e:
        log.warning("list-units failed/timed out: %s", e)
        return []
    running = []
    who = re.escape(_sanitize_unit(user)) if user else r"[A-Za-z0-9_.-]+?"
    rx = re.compile(r"vibetop-uttyd-" + who + r"-(\d+)\.service")
    for line in out.stdout.strip().split("\n"):
        m = rx.search(line)
        if m and "running" in line:
            running.append(int(m.group(1)))
    return sorted(set(running))


def _app_user():
    """The non-root user that owns this install.

    The manager runs as root, so it can't rely on ~ or $HOME. Resolve the
    target user from $APP_USER, else from the owner of this script file.
    """
    env = os.environ.get("APP_USER") or os.environ.get("BROWSER_USER")
    if env:
        return env
    return pwd.getpwuid(os.stat(__file__).st_uid).pw_name


APP_USER = _app_user()


def _admin_users():
    """The human admin(s) — kept SEPARATE from APP_USER (the service account that
    owns the code + runs deploys). Once prod lives in /opt/vibetop owned by a
    no-login `vibetop` account, APP_USER == 'vibetop', which nobody logs in as —
    so the web-UI admin identity must be named explicitly. Comma-separated
    `VIBETOP_ADMINS`; defaults to [APP_USER] so a home-owned install (where
    APP_USER *is* the operator) behaves exactly as before."""
    env = (os.environ.get("VIBETOP_ADMINS") or "").strip()
    if env:
        return [u.strip() for u in env.split(",") if u.strip()]
    return [APP_USER]


ADMIN_USERS = _admin_users()
# The operator whose Claude Code the (single) plan-usage strip observes — the
# first admin (the feature reads one ~/.claude). Falls back to APP_USER.
OPERATOR = ADMIN_USERS[0] if ADMIN_USERS else APP_USER


def _is_admin(user):
    # A named human admin, OR APP_USER itself — the latter only ever appears as
    # _ctx_user() on a cookieless loopback request (trusted local/admin tooling;
    # nginx blocks cookieless access to protected paths, and `vibetop` is a
    # no-login account nobody can authenticate as).
    return user == APP_USER or user in ADMIN_USERS


# Sudo capability of a real OS user — the gate for the Config admin app. This is
# DELIBERATELY distinct from _is_admin (VIBETOP_ADMINS): Config does OS-level
# things (add/remove Linux users, reset OS passwords), so it keys on actual
# membership in a sudoers-granting group, not the app's admin list. Cached ~30s
# (group files rarely change) so /api/me + the user list stay cheap.
_SUDO_GROUPS = ("sudo", "admin", "wheel")


def _can_sudo(user):
    def _compute():
        try:
            pw = pwd.getpwnam(user)
        except KeyError:
            return False
        for gname in _SUDO_GROUPS:
            try:
                gr = grp.getgrnam(gname)
            except KeyError:
                continue
            if user in gr.gr_mem or gr.gr_gid == pw.pw_gid:   # supplementary OR primary
                return True
        return False
    return _cached("can_sudo:" + user, 30.0, _compute)


def _user_home(user):
    """Home directory for a Linux user. Multi-user (Option B): per-request state
    and file ops resolve under the *authenticated* user's real home. Overridable
    in tests (monkeypatched to a tmp dir)."""
    try:
        return pwd.getpwnam(user).pw_dir
    except KeyError:
        return os.path.expanduser(f"~{user}")


# Per-request identity. The server is threaded (one thread per request), so the
# authenticated user for the in-flight request lives in a thread-local set at the
# top of dispatch (_bind_request_user). The per-user path helpers and _chown_app
# read it, so a handler's on-disk effects land in THAT user's home. Falls back to
# APP_USER for cookieless loopback/admin requests (and unit tests that don't set
# a user).
_req_ctx = threading.local()


def _ctx_user():
    return getattr(_req_ctx, "user", None) or APP_USER


def _ctx_home():
    return _user_home(_ctx_user())


# Notes: multi-document. Each note is <notes_dir>/<id>.md; the index holds the tab
# list/order/names/active ({tabs:[{id,name}], active}). The legacy single-note file
# is migrated into tab "1" on first use (kept as a safety net). Per the request
# user's home (multi-user).
def _notes_legacy_file():
    return os.path.join(_ctx_home(), ".local/share/desktop-notes.md")


def _notes_dir():
    return os.path.join(_ctx_home(), ".local/share/desktop-notes")


def _notes_index_file():
    return os.path.join(_notes_dir(), "index.json")


_notes_lock = threading.RLock()
_NOTE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _safe_note_id(nid):
    """A note id is safe iff it's [A-Za-z0-9_-]{1,64} — so it can only ever be a
    plain filename inside _notes_dir(), never a path-traversal (`../`, `/etc/...`).
    Pure function so it can be unit-tested in isolation."""
    return isinstance(nid, str) and bool(_NOTE_ID_RE.match(nid))


def _note_file(nid):
    return os.path.join(_notes_dir(), nid + ".md")


def _note_revision(content):
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def _read_note(nid):
    try:
        with open(_note_file(nid), encoding="utf-8", newline="") as f:
            content = f.read()
    except FileNotFoundError:
        return {"content": "", "rev": None}
    return {"content": content, "rev": _note_revision(content)}


def _read_notes_index():
    """Tab index {tabs:[{id,name}], active}. Seeds a default and migrates the
    legacy single-note file into tab '1' on first use. Serialized by _notes_lock."""
    with _notes_lock:
        try:
            with open(_notes_index_file()) as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("tabs"), list) and data["tabs"]:
                data.setdefault("rev", 0)
                return data
        except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
            pass
        os.makedirs(_notes_dir(), exist_ok=True)
        _chown_app(_notes_dir())
        if not os.path.exists(_note_file("1")):
            try:
                with open(_notes_legacy_file()) as f:
                    legacy = f.read()
            except (FileNotFoundError, OSError):
                legacy = ""
            _atomic_write(_note_file("1"), legacy)   # migrate; legacy file left intact
        data = {"tabs": [{"id": "1", "name": "Notes"}], "active": "1", "rev": 0}
        _atomic_write(_notes_index_file(), json.dumps(data))
        return data


def _write_notes_index(data):
    _atomic_write(_notes_index_file(), json.dumps(data))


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


# Terminal tab names, keyed by instance number. Server-side so a rename shows up
# on every device of the same user. `user` scopes it to a specific Linux user's
# home (used off the request path, e.g. clearing a name when a fresh session
# starts); default follows the current request's user.
def _tab_names_file(user=None):
    home = _user_home(user) if user else _ctx_home()
    return os.path.join(home, ".local/share/terminal-tab-names.json")


# Tab ORDER, same reasoning as the names above: terminal N is the same shared
# session on every device, so the arrangement of the strip is a property of the
# user, not of one browser's localStorage. Stored as a bare list of instance
# numbers.
def _tab_order_file(user=None):
    home = _user_home(user) if user else _ctx_home()
    return os.path.join(home, ".local/share/terminal-tab-order.json")


def _read_tab_order(user=None):
    """The saved tab order as [n, ...]; tolerant of a missing/corrupt file, and
    of junk inside it — a bad entry is dropped, never raised, or one hand-edited
    file would wedge the tab strip on every device at once."""
    try:
        with open(_tab_order_file(user)) as f:
            d = json.load(f)
        if not isinstance(d, list):
            return []
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        return []
    out, seen = [], set()
    for v in d:
        try:
            n = int(v)
        except (TypeError, ValueError):
            continue
        if 1 <= n <= MAX_INSTANCE and n not in seen:
            seen.add(n)
            out.append(n)
    return out


def _write_tab_order(order, user=None):
    _atomic_write(_tab_order_file(user), json.dumps(order))


_tab_names_lock = threading.Lock()
_tab_order_lock = threading.Lock()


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
# Per-host update log (real history of THIS deployment's self-updates, seeded
# with a "deployed" baseline on first run) — not the git changelog.
UPDATE_HISTORY_FILE = os.path.expanduser(f"~{APP_USER}/.local/share/vibetop-update-history.json")
UPDATE_HISTORY_MAX = 200


# Upload drop zone. Per-user (~user/Uploads) unless _upload_dir() env pins a single
# shared dir for the whole host.
def _upload_dir():
    return os.environ.get("UPLOAD_DIR") or os.path.join(_ctx_home(), "Uploads")
# Public share links (Files app): {token: {rel, name, created, expires, hits}}.
# A share is a passwordless, read-only, capability URL (/s/<token>) reachable
# WITHOUT Cloudflare Access — the random token is the only gate — so the registry
# lives server-side (not a self-signed token) to allow listing + revocation, and
# every knob below is a safety fence. See docs/design-decisions.md.
# The registry is GLOBAL (one file), not per-user: the public /s/<token> handler
# has no session cookie, so it can't know a per-user home. Each entry records its
# OWNER instead, and both creation and serving fence to that owner's home.
SHARES_FILE = os.path.expanduser(f"~{APP_USER}/.local/share/vibetop-shares.json")


def _shares_file():
    return SHARES_FILE


_shares_lock = threading.Lock()
SHARE_DEFAULT_TTL_DAYS = 7          # a new link expires in a week unless told otherwise
SHARE_MAX = 500                    # links PER OWNER, so the registry stays bounded
# A shared FOLDER is served as an on-the-fly .zip. Bound it so a huge tree can't
# exhaust disk/time (env-overridable). Dotfiles/dot-dirs and symlink-escapes are
# skipped while zipping, same fence as a file share.
SHARE_ZIP_MAX_FILES = int(os.environ.get("SHARE_ZIP_MAX_FILES", "50000"))
SHARE_ZIP_MAX_BYTES = int(os.environ.get("SHARE_ZIP_MAX_BYTES", str(10 * 1024**3)))  # 10 GiB
# ...and bound the WORK, not just one archive. /s/<token> is deliberately
# unauthenticated — possession of the capability URL is the only prerequisite —
# and the manager is a ThreadingHTTPServer shared by every user with no
# connection limit. Without a ceiling, one leaked folder link lets a recipient
# multiply compression CPU, temp-disk and manager threads until the API is
# degraded for everybody. The per-token gate is the tighter one: legitimate use
# is one person clicking Download, so a second concurrent build of the SAME
# archive is always either a double-click or an attack, and either way the right
# answer is 503 + Retry-After rather than a second walk of the same tree.
SHARE_ZIP_MAX_CONCURRENT = int(os.environ.get("SHARE_ZIP_MAX_CONCURRENT", "2"))
SHARE_ZIP_PER_TOKEN = int(os.environ.get("SHARE_ZIP_PER_TOKEN", "1"))
_zip_gate_lock = threading.Lock()
_zip_active = 0
_zip_active_token = {}


class _ZipBusy(Exception):
    pass


class _zip_slot:
    """Reserve a global + per-token archive slot, or raise _ZipBusy."""

    def __init__(self, token):
        self.token = token or "-"

    def __enter__(self):
        global _zip_active
        with _zip_gate_lock:
            if _zip_active >= SHARE_ZIP_MAX_CONCURRENT:
                raise _ZipBusy("host busy")
            if _zip_active_token.get(self.token, 0) >= SHARE_ZIP_PER_TOKEN:
                raise _ZipBusy("this share is already being built")
            _zip_active += 1
            _zip_active_token[self.token] = _zip_active_token.get(self.token, 0) + 1
        return self

    def __exit__(self, *exc):
        global _zip_active
        with _zip_gate_lock:
            _zip_active = max(0, _zip_active - 1)
            n = _zip_active_token.get(self.token, 0) - 1
            if n > 0:
                _zip_active_token[self.token] = n
            else:
                _zip_active_token.pop(self.token, None)
        return False


# Shareable files are fenced to this root (+ no dotfiles); default = the OWNER's
# home, NOT the Files app's "/", so a public link can never publish /etc/* or a
# dot-secret. `user` = the share owner (create: the authenticated user; serve: the
# owner recorded in the entry). SHARE_ROOT env pins one shared root for the host.
def _share_root(user=None):
    return os.environ.get("SHARE_ROOT") or _user_home(user or _ctx_user())


# Extra shareable locations beyond the home fence, for data that lives outside
# it (a /data volume). An explicit per-host allowlist, colon-separated, from
# /etc/vibetop/manager.env -- never "anything the user can read", which would
# let one wrong click publish /etc. Files are still opened by the OWNER's agent.
def _share_extra_roots():
    out = []
    for raw in (os.environ.get("VIBETOP_SHARE_ROOTS") or "").split(":"):
        raw = raw.strip()
        if raw.startswith("/") and raw.rstrip("/"):
            real = os.path.realpath(raw)
            if real != "/" and real not in out:
                out.append(real)
    return out


def _share_extra_target(path, user):
    """(root, rel) when absolute `path` lies inside an allowed extra root."""
    if not isinstance(path, str) or not path.startswith("/"):
        return (None, None)
    try:
        real = os.path.realpath(path)
    except ValueError:
        return (None, None)
    for root in _share_extra_roots():
        if real.startswith(root + os.sep):
            return (root, real[len(root) + 1:])
    return (None, None)


# A shared FOLDER is a small read-only website: /s/<token>/ shows its index.html
# or a listing, /s/<token>/<path> any file inside it. Pages run, but under the
# same opaque-origin sandbox as "Open in Browser" -- they are served from the
# vibetop origin to the open internet. Everything else keeps the passive CSP.
SHARE_SITE_CSP = ("sandbox allow-scripts allow-forms allow-modals allow-popups "
                  "allow-popups-to-escape-sandbox allow-downloads")
SHARE_SITE_ACTIVE = ("text/html", "application/xhtml+xml", "image/svg+xml",
                     "text/xml", "application/xml")
SHARE_SITE_PASSIVE = ("text/css", "text/javascript", "application/javascript",
                      "application/json", "text/vtt", "text/markdown", "text/csv",
                      "font/", "application/font-woff", "application/vnd.ms-fontobject")
mimetypes.add_type("text/vtt", ".vtt")
mimetypes.add_type("font/woff2", ".woff2")


def _share_content(name, force_dl, site=False):
    """(Content-Type, inline, active) for a shared file. Outside a folder site
    only the passive allowlist renders; inside one, pages and their assets do."""
    ctype = mimetypes.guess_type(name)[0] or "application/octet-stream"

    def within(types):
        return any(ctype == t or (t.endswith("/") and ctype.startswith(t)) for t in types)
    active = site and within(SHARE_SITE_ACTIVE)
    inline = (not force_dl) and (within(SHARE_INLINE_TYPES) or active
                                 or (site and within(SHARE_SITE_PASSIVE)))
    if not inline:
        return "application/octet-stream", False, False
    if site and (ctype.startswith("text/") or active or ctype.endswith(("javascript", "json"))):
        ctype += "; charset=utf-8"
    return ctype, True, active


def _share_ls(path, root, owner, stat_only=False):
    """Kind/listing of `path` inside shared folder `root`, read by the owner's
    agent (in-process when not root: tests and single-user dev)."""
    req = {"op": "share-list", "path": path, "root": root, "stat": bool(stat_only)}
    if owner and os.geteuid() == 0:
        ok, _err = _ensure_fileagent(owner)
        return _fs_call(owner, req) if ok else {"ok": False, "code": "agent"}
    global _fileagent_mod
    if _fileagent_mod is None:
        import importlib.util
        here = os.path.dirname(os.path.abspath(__file__))     # this checkout's copy
        spec = importlib.util.spec_from_file_location(
            "vt_fileagent", os.path.join(here, "..", "apps", "everyday", "files", "fileagent.py"))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        _fileagent_mod = mod
    return _fileagent_mod.op_share_list(req)


_fileagent_mod = None


def _human_size(n):
    for unit in ("B", "KB", "MB", "GB", "TB"):
        if n < 1024 or unit == "TB":
            return ("%d %s" % (n, unit)) if unit == "B" else ("%.1f %s" % (n, unit))
        n /= 1024.0


def _share_listing_html(name, sub, listing):
    """The page a shared folder shows when it has no index.html of its own.
    No script; every name is escaped and every link is relative."""
    esc = html.escape
    crumbs, up = [esc(name)], ""
    parts = [p for p in sub.strip("/").split("/") if p]
    if parts:
        crumbs = ['<a href="%s">%s</a>' % ("../" * len(parts), esc(name))]
        for i, part in enumerate(parts):
            back = "../" * (len(parts) - 1 - i)
            crumbs.append(esc(part) if not back else '<a href="%s">%s</a>' % (back, esc(part)))
        up = '<tr><td class="n"><a href="../">&#8592; Parent folder</a></td><td></td><td></td></tr>'
    rows = []
    for e in listing.get("entries", []):
        href = urllib.parse.quote(e["name"]) + ("/" if e["dir"] else "")
        try:
            when = time.strftime("%Y-%m-%d %H:%M", time.localtime(e.get("mtime", 0)))
        except (OverflowError, OSError, ValueError):
            when = ""
        rows.append('<tr><td class="n"><a href="%s">%s%s</a></td><td class="s">%s</td>'
                    '<td class="d">%s</td></tr>'
                    % (esc(href, quote=True), "&#128193; " if e["dir"] else "", esc(e["name"]),
                       "" if e["dir"] else _human_size(e.get("size", 0)), when))
    note = ('<p class="m">Showing the first %d items.</p>' % len(rows)
            if listing.get("truncated") else "")
    empty = "" if rows else '<p class="m">This folder is empty.</p>'
    zip_href = "../" * len(parts) + "?zip=1" if parts else "?zip=1"
    return ("""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>%s</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#1c1e21;--mut:#6a7178;--line:#e4e7ea;--link:#0b61d8}
@media(prefers-color-scheme:dark){:root{--bg:#15171a;--fg:#e6e8eb;--mut:#959ca4;--line:#2a2e33;--link:#7fb2ff}}
body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:960px;margin:0 auto;padding:20px 16px 40px}
h1{font-size:17px;font-weight:600;margin:0 0 14px;overflow-wrap:anywhere}
h1 a{color:var(--link);text-decoration:none}h1 span{color:var(--mut);margin:0 6px}
table{width:100%%;border-collapse:collapse}td{padding:9px 6px;border-top:1px solid var(--line);vertical-align:top}
td.n{overflow-wrap:anywhere}td.n a{color:var(--link);text-decoration:none}td.n a:hover{text-decoration:underline}
td.s,td.d{color:var(--mut);white-space:nowrap;text-align:right;font-variant-numeric:tabular-nums}
.m{color:var(--mut)}.z{margin-top:18px;font-size:13px}.z a{color:var(--mut)}
@media(max-width:560px){td.d{display:none}}
</style></head><body><main><h1>%s</h1><table>%s%s</table>%s%s
<p class="z"><a href="%s">Download this whole share as a .zip</a></p></main></body></html>"""
            % (esc(parts[-1] if parts else name), '<span>/</span>'.join(crumbs), up,
               "".join(rows), empty, note, esc(zip_href, quote=True))).encode("utf-8")
# Optional public base (e.g. https://service.example.com); else derived from the
# request Host + X-Forwarded-Proto so the link matches how you reached the app.
SHARE_PUBLIC_BASE = os.environ.get("SHARE_PUBLIC_BASE", "").rstrip("/")
# Content-Types served INLINE (viewable in-browser). Everything else — notably
# text/html and image/svg+xml — is forced to an attachment download, so a shared
# file can never run JavaScript in the app's own origin (same-origin XSS guard).
SHARE_INLINE_TYPES = (
    "application/pdf", "text/plain",
    "image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "image/x-icon",
    "audio/", "video/",
)
# Host-local service definitions (gitignored). Each entry may carry a "key" and a
# "health" URL; those are added to /api/health so the Home Service page can show
# live dots without baking personal hostnames into the repo.
SERVICES_FILE = os.path.expanduser(f"~{APP_USER}/vibetop-www/services.json")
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

# ---- Claude plan-usage strip (opt-in) --------------------------------------
# There is no API to *query* Max-plan usage; the numbers exist only as
# `anthropic-ratelimit-unified-*` response headers on live API calls. The opt-in
# vibetop-claude-proxy pass-through captures them to CLAUDE_USAGE_FILE. Turning
# the feature ON starts that proxy AND adds ANTHROPIC_BASE_URL to the user's
# Claude settings so Claude Code routes through it; OFF removes both. Nothing
# routes through the proxy while the feature is off.
# Both follow OPERATOR (the human whose Claude Code is observed), NOT APP_USER —
# once APP_USER is the `vibetop` service account, the proxy still writes into the
# operator's home (it runs as OPERATOR), so the manager must read there too.
CLAUDE_USAGE_FILE = (os.environ.get("CLAUDE_USAGE_FILE")
                     or os.path.expanduser(f"~{OPERATOR}/.local/share/vibetop-claude-usage.json"))
CLAUDE_SETTINGS_FILE = os.path.expanduser(f"~{OPERATOR}/.claude/settings.json")
CLAUDE_PROXY_URL = "http://127.0.0.1:7690"
CLAUDE_PROXY_SERVICE = "vibetop-claude-proxy.service"
CLAUDE_USAGE_STALE_SEC = 15 * 60
# THE ACCOUNT, WHEN THE PROXY HAS GONE QUIET. The proxy only sees a reading when
# Claude Code makes a request on this host, so an idle desktop greyed the Claude
# row after 15 minutes while Codex and Antigravity (both asked directly) stayed
# live -- and it could never see usage from another device. Claude Code's own
# /usage reads this endpoint with the login it keeps in ~/.claude/.credentials.json,
# so the strip asks it too, but ONLY while the proxy's reading is older than
# CLAUDE_USAGE_API_TTL: an active session costs Anthropic no extra calls. The
# endpoint is undocumented, so every failure falls back to the proxy's reading.
CLAUDE_CREDENTIALS_FILE = (os.environ.get("CLAUDE_CREDENTIALS_FILE")
                           or os.path.expanduser(f"~{OPERATOR}/.claude/.credentials.json"))
CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage"
CLAUDE_USAGE_API_TTL = 120
CLAUDE_USAGE_API_BACKOFF = 15 * 60  # after a 429: the endpoint throttles hard
_claude_api_cache = {}             # {"tried", "wait", "epoch", "payload", "err", "inflight"}
_claude_api_lock = threading.Lock()
_claude_lock = threading.Lock()


def _claude_settings_read():
    try:
        with open(CLAUDE_SETTINGS_FILE) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _claude_usage_enabled():
    """Enabled == our proxy URL is wired into the user's Claude settings env."""
    env = _claude_settings_read().get("env")
    return isinstance(env, dict) and env.get("ANTHROPIC_BASE_URL") == CLAUDE_PROXY_URL


def _read_claude_usage():
    try:
        with open(CLAUDE_USAGE_FILE) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else None
    except (OSError, ValueError):
        return None


def _claude_token():
    """Claude Code's OAuth access token, or None when there is no subscription
    login or it has expired. Read only: the token is never refreshed or written
    back -- Claude Code owns that file, and a refresh here would rotate the
    refresh token out from under it."""
    try:
        with open(CLAUDE_CREDENTIALS_FILE) as f:
            o = json.load(f).get("claudeAiOauth") or {}
        tok, exp = o.get("accessToken"), o.get("expiresAt")
        if tok and (not exp or float(exp) / 1000.0 > time.time() + 30):
            return tok
    except (OSError, ValueError, AttributeError, TypeError):
        pass
    return None


def _claude_usage_fetch():
    """One GET to the account usage endpoint. Returns the decoded JSON, None when
    there is no live token to send, or raises on any failure."""
    tok = _claude_token()
    if not tok:
        return None
    import urllib.request
    req = urllib.request.Request(CLAUDE_USAGE_URL, headers={
        "Authorization": "Bearer " + tok,
        "anthropic-beta": "oauth-2025-04-20",
        "Accept": "application/json",
        "User-Agent": "vibetop-claude-usage"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


def _claude_usage_from_api(raw):
    """Shape the endpoint's answer like the proxy's capture: {session, weekly},
    each {pct 0..1, reset epoch} or None. None when neither window is there
    (an answer we do not understand must not blank a good reading)."""
    if not isinstance(raw, dict):
        return None

    def window(w):
        if not isinstance(w, dict) or w.get("utilization") is None:
            return None
        try:
            pct = float(w["utilization"]) / 100.0
        except (TypeError, ValueError):
            return None
        reset = None
        try:
            reset = datetime.fromisoformat(str(w.get("resets_at")).replace("Z", "+00:00")).timestamp()
        except (TypeError, ValueError):
            pass
        return {"pct": max(0.0, min(1.0, pct)), "reset": reset}
    out = {"session": window(raw.get("five_hour")), "weekly": window(raw.get("seven_day"))}
    return out if (out["session"] or out["weekly"]) else None


def _claude_usage_refresh():
    """Synchronous fetch + cache update. Keeps the last good answer across
    failures; a 429 holds further attempts off for CLAUDE_USAGE_API_BACKOFF."""
    wait = CLAUDE_USAGE_API_TTL
    try:
        raw = _claude_usage_fetch()
        if raw is None:
            shaped, err = None, "no Claude login"
        else:
            shaped = _claude_usage_from_api(raw)
            err = None if shaped is not None else "unexpected reply"
    except Exception as e:                       # network, 401, 429, JSON -- "not now"
        shaped, err = None, str(e)[:120]
        if getattr(e, "code", None) == 429:
            wait = CLAUDE_USAGE_API_BACKOFF
    with _claude_api_lock:
        ent = _claude_api_cache
        ent["tried"], ent["wait"] = time.monotonic(), wait
        ent["inflight"], ent["err"] = False, err
        if shaped is not None:
            ent["epoch"], ent["payload"] = int(time.time()), shaped
    return shaped


def _claude_usage_api():
    """(payload, epoch) of the cached account reading, kicking a background
    refresh when one is due -- the 5s heartbeat never waits on the network."""
    now = time.monotonic()
    with _claude_api_lock:
        ent = _claude_api_cache
        due = now - ent.get("tried", -1e9) >= ent.get("wait", CLAUDE_USAGE_API_TTL)
        if due and not ent.get("inflight"):
            ent["inflight"], ent["tried"] = True, now
            threading.Thread(target=_claude_usage_refresh,
                             name="claude-usage", daemon=True).start()
        return ent.get("payload"), ent.get("epoch")


def _claude_usage_payload(enabled=None):
    """The `/api/claude/usage` response shape: {enabled} + the latest numbers
    (session/weekly/status/stale/ageSec). Shared by the GET endpoint and the
    desktop heartbeat, so both stay in lock-step. Pass `enabled` to avoid a
    redundant settings read when the caller already computed it.

    The proxy's capture serves while it is fresh (`source: proxy`); once it is
    older than CLAUDE_USAGE_API_TTL the account is asked and the NEWER of the
    two readings is reported (`source: api`)."""
    out = {"enabled": _claude_usage_enabled() if enabled is None else enabled}
    now = int(time.time())
    u = _read_claude_usage()
    updated = int((u or {}).get("updated") or 0)
    if u:
        out.update({
            "session": u.get("session"), "weekly": u.get("weekly"),
            "status": u.get("status"),
            "representative": u.get("representative"),
            "updated": updated, "source": "proxy",
        })
    if out["enabled"] and now - updated > CLAUDE_USAGE_API_TTL:
        api, epoch = _claude_usage_api()
        if api is not None and epoch > updated:
            updated = epoch
            out.update(api)
            out.update({"status": None, "representative": None,
                        "updated": epoch, "source": "api"})
    if updated:
        age = max(0, now - updated)
        out.update({"ageSec": age, "stale": age > CLAUDE_USAGE_STALE_SEC})
    return out


def _set_claude_usage_env(on):
    """Add/remove env.ANTHROPIC_BASE_URL in ~/.claude/settings.json, preserving
    everything else. On disable it only removes the key when it's *ours*, so a
    user's own ANTHROPIC_BASE_URL is never clobbered."""
    d = _claude_settings_read()
    env = d.get("env")
    if not isinstance(env, dict):
        env = {}
    if on:
        env["ANTHROPIC_BASE_URL"] = CLAUDE_PROXY_URL
    elif env.get("ANTHROPIC_BASE_URL") == CLAUDE_PROXY_URL:
        env.pop("ANTHROPIC_BASE_URL", None)
    if env:
        d["env"] = env
    else:
        d.pop("env", None)
    os.makedirs(os.path.dirname(CLAUDE_SETTINGS_FILE), exist_ok=True)
    # OPERATOR, not the request user: this is the human operator's OWN
    # ~/.claude/settings.json, which their `claude` CLI reads outside vibetop
    # entirely. _atomic_write's default would chown it to whoever called the
    # endpoint — and while that is admin-gated, an install with more than one
    # name in VIBETOP_ADMINS would hand one admin's Claude config to another and
    # break the CLI for its owner. The documented rule for any `~` path meaning
    # "the operator's home".
    _atomic_write(CLAUDE_SETTINGS_FILE, json.dumps(d, indent=2), owner=OPERATOR)


def _set_claude_usage(on):
    """Toggle the feature. ON: start the proxy, THEN route Claude to it. OFF:
    remove the env so NEW sessions stop routing, and disable the unit at boot —
    but DO NOT stop the running proxy. Any Claude session started while the
    feature was on is pinned to ANTHROPIC_BASE_URL for its whole life; killing
    the proxy out from under it gives ConnectionRefused on every request (learned
    the hard way — a test toggle-off broke the operator's own live session). The
    idle loopback proxy is harmless when nothing routes to it, and it's gone on
    the next reboot — by when no session is still pinned. Serialized so
    concurrent toggles can't interleave the steps."""
    with _claude_lock:
        if on:
            # CHECK THE RESULT before routing Claude at it. The returncode was
            # discarded and the env written regardless, and `_claude_usage_enabled()`
            # re-reads the key it just wrote — so it echoed the WRITE, not the
            # service. The toggle reported ON while every new Claude session was
            # pinned to a loopback URL that refuses connections, and the strip
            # rendered empty, which is indistinguishable from "no session yet".
            r = subprocess.run(["systemctl", "enable", "--now", CLAUDE_PROXY_SERVICE],
                               capture_output=True, text=True, timeout=30)
            if r.returncode != 0 or _unit_definitely_dead(CLAUDE_PROXY_SERVICE):
                log.warning("claude usage: proxy did not start (rc=%s): %s",
                            r.returncode, (r.stderr or r.stdout or "").strip()[:200])
                # Do NOT write the env: pinning sessions to a dead proxy is worse
                # than leaving the feature off.
                return False
            _set_claude_usage_env(True)
        else:
            _set_claude_usage_env(False)
            # `disable` (NOT `disable --now`): stop it starting at boot, leave the
            # current process alive for sessions pinned to it.
            subprocess.run(["systemctl", "disable", CLAUDE_PROXY_SERVICE],
                           capture_output=True, text=True, timeout=30)
    log.info("claude usage enabled" if on else
             "claude usage disabled (proxy left running for pinned sessions)")
    return True

# ---- Codex plan-usage strip (opt-in display) -------------------------------
# Codex already records account rate-limit snapshots in token_count events in
# ~/.codex/sessions. Enabling this only controls whether Vibetop displays them.
CODEX_USAGE_STALE_SEC = 15 * 60
_codex_rate_cache = {}
_codex_rate_cache_lock = threading.Lock()
# Rollouts may contain multi-megabyte tool/image events. Rate-limit records are
# small; never let one unrelated JSONL line become an unbounded Python object.
_CODEX_RATE_LINE_MAX = 1 << 20

# THE ACCOUNT, NOT THE LOGS. The rollout scan below only ever sees requests made
# from THIS machine, so it cannot see time passing (a window that rolled while
# Codex sat idle) or usage from any other device (the phone app, a laptop). Both
# happened at once on 2026-09-08..10: the last local record said "weekly 100%,
# resets Sep 8", the reset passed, no local turn followed, and the strip showed
# two 0% bars with no reset and "8121m ago" while Codex's own /status said
# "weekly 5%, resets Sep 15". Codex's /status reads the same endpoint Codex
# itself polls, with the ChatGPT token Codex keeps in ~/.codex/auth.json, so
# the strip does too. The scan stays as the fallback for an API-key login, an
# expired token, or no network.
#
# The call runs in a BACKGROUND thread, single-flight per user, no more than
# once per CODEX_USAGE_API_TTL: the desktop heartbeat that carries this payload
# fires every 5s and must never wait on chatgpt.com. The first heartbeat after
# a restart gets the log reading; the next gets the account's.
CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage"
CODEX_USAGE_API_TTL = 60
_codex_api_cache = {}          # home -> {"at", "tried", "epoch", "payload", "err", "inflight"}
_codex_api_lock = threading.Lock()


def _codex_auth(home):
    """(access_token, account_id) from ~/.codex/auth.json, or None when Codex is
    logged in with an API key (no ChatGPT token) or not at all. Read only; the
    token is never refreshed or written back -- Codex owns that file."""
    try:
        with open(os.path.join(home, ".codex", "auth.json")) as f:
            auth = json.load(f)
        tokens = auth.get("tokens") or {}
        tok, acct = tokens.get("access_token"), tokens.get("account_id")
        if tok and acct:
            return tok, acct
    except (OSError, ValueError, AttributeError):
        pass
    return None


def _codex_usage_fetch(home):
    """One GET to Codex's usage endpoint as this user. Returns the decoded JSON,
    None when there is no ChatGPT token to send, or raises on any failure."""
    auth = _codex_auth(home)
    if not auth:
        return None
    import urllib.request
    req = urllib.request.Request(CODEX_USAGE_URL, headers={
        "Authorization": "Bearer " + auth[0],
        "ChatGPT-Account-Id": auth[1],
        "Accept": "application/json",
        "User-Agent": "vibetop-codex-usage"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read().decode("utf-8"))


def _codex_usage_from_api(raw):
    """Shape the endpoint's answer into the strip's payload (same keys the log
    scan produces, so the client cannot tell them apart)."""
    if not isinstance(raw, dict):
        return None
    limit = raw.get("rate_limit")
    if not isinstance(limit, dict):
        return None

    def window(w):
        if not isinstance(w, dict) or w.get("used_percent") is None:
            return None
        try:
            pct = float(w["used_percent"])
        except (TypeError, ValueError):
            return None
        secs = w.get("limit_window_seconds")
        return {"pct": max(0.0, min(1.0, pct / 100.0)),
                "reset": w.get("reset_at"),
                "minutes": int(secs // 60) if secs else None}
    out = {"session": None, "weekly": None,
           "plan": raw.get("plan_type"),
           "limited": bool(limit.get("limit_reached"))}
    # A weekly-only account puts its seven-day window in primary_window.
    # The duration, not the slot, identifies which metric it represents.
    for slot, fallback in (("primary_window", "session"),
                           ("secondary_window", "weekly")):
        value = window(limit.get(slot))
        if value is not None:
            minutes = value["minutes"]
            key = fallback if minutes is None else ("weekly" if minutes >= 10080 else "session")
            out[key] = value
    return out


def _codex_usage_refresh(home):
    """Synchronous fetch + cache update for one user. Keeps the last good answer
    across failures (the payload reports its age; past CODEX_USAGE_STALE_SEC the
    caller drops to the logs) and remembers the error for the note."""
    try:
        raw = _codex_usage_fetch(home)
        if raw is None:
            shaped, err = None, "no ChatGPT login"
        else:
            shaped = _codex_usage_from_api(raw)
            err = None if shaped is not None else "unexpected reply"
    except Exception as e:                       # network, 401, JSON -- all "not now"
        shaped, err = None, str(e)[:120]
    now = time.monotonic()
    with _codex_api_lock:
        ent = _codex_api_cache.setdefault(home, {})
        ent["tried"], ent["inflight"], ent["err"] = now, False, err
        if shaped is not None:
            ent["at"], ent["epoch"], ent["payload"] = now, int(time.time()), shaped
    return shaped


def _codex_usage_api(home):
    """The cached account reading for `home`, refreshing in the background when
    it is older than CODEX_USAGE_API_TTL. Returns (payload, epoch, err) where
    payload is None until the first fetch has landed, or after the last good one
    has aged past CODEX_USAGE_STALE_SEC."""
    now = time.monotonic()
    with _codex_api_lock:
        ent = _codex_api_cache.setdefault(home, {})
        due = now - ent.get("tried", -1e9) >= CODEX_USAGE_API_TTL
        if due and not ent.get("inflight"):
            ent["inflight"] = True
            ent["tried"] = now
            threading.Thread(target=_codex_usage_refresh, args=(home,),
                             name="codex-usage", daemon=True).start()
        payload, epoch, err = ent.get("payload"), ent.get("epoch"), ent.get("err")
        if payload is not None and now - ent["at"] > CODEX_USAGE_STALE_SEC:
            payload = None
    return payload, epoch, err


# Codex writes SEVERAL families of rate-limit record into the same rollout, and
# only one of them is the 5-hour/weekly pair this strip shows. Measured over
# 1225 real `token_count` events in ~/.codex/sessions:
#
#   limit_id=codex                 1220  primary 300 min + secondary 10080 min
#   limit_id=premium                  3  BOTH null - a credits limit
#                                        (`has_credits: false, balance: "0"`)
#   limit_id=base_model_inference     2  primary 10080 min, secondary null
#                                        (`limit_name: "gpt-reserve"`)
#
# Reading whichever record happened to be newest is what made the null handling
# dangerous: a `premium` record has both windows null for reasons that have
# nothing to do with usage, and `base_model_inference` puts a WEEKLY window in
# the PRIMARY slot, which the strip would have drawn as the 5-hour figure. In
# the real trace the premium record lands two seconds after the last codex one,
# so it wins on timestamp exactly when the numbers matter most.
#
# `limit_id` is the test. Older Codex builds may not carry it, so a record with
# no id is accepted only if its windows are the right SHAPE.
_CODEX_SESSION_MIN, _CODEX_WEEKLY_MIN = 300, 10080


def _is_codex_limit(limits):
    lid = limits.get("limit_id")
    if lid is not None:
        return lid == "codex"
    def mins(key):
        src = limits.get(key)
        return src.get("window_minutes") if isinstance(src, dict) else None
    return (mins("primary") in (None, _CODEX_SESSION_MIN)
            and mins("secondary") in (None, _CODEX_WEEKLY_MIN)
            and (mins("primary") is not None or mins("secondary") is not None))


# One window's best-known reading, as (resets_at, window_minutes, used_percent).
#
# WHY "BEST" AND NOT "NEWEST". Several Codex sessions write rollout files at the
# same time, and their snapshots of the same window disagree: a request that
# started earlier can land later carrying a staler number. Measured live on
# 2026-09-04 the strip read 96% -> 94% -> 99% -> 100% -> 99% within three
# minutes, flipping between two sessions, because the payload took whichever
# record happened to be newest by timestamp.
#
# Within ONE generation of a window -- the same `resets_at` -- used_percent is
# monotonically non-decreasing, so a lower reading is stale BY DEFINITION and
# the maximum is the truth. A later `resets_at` is a new generation and always
# wins outright, however low its number: that is the window having rolled.
def _codex_better(cur, src):
    if not isinstance(src, dict) or src.get("used_percent") is None:
        return cur                              # no reading here; keep what we have
    reset, mins = src.get("resets_at"), src.get("window_minutes")
    try:
        pct = float(src["used_percent"])
    except (TypeError, ValueError):
        return cur
    cand = (reset, mins, pct)
    if cur is None:
        return cand
    if reset is None or cur[0] is None:
        return cand if cur[0] is None else cur   # prefer a reading that has a reset
    # `resets_at` WOBBLES by a few seconds between calls — observed 1788583390 vs
    # 1788583393 for the same window, seconds apart. An exact comparison reads
    # that as a new generation and lets a stale-but-later record win outright,
    # which is the oscillation this function exists to stop. A real roll moves the
    # reset by most of a window, so anything inside half a span is the same one.
    span = (mins or cur[1] or 0) * 60
    if abs(reset - cur[0]) >= max(span // 2, 60):
        return cand if reset > cur[0] else cur   # a genuinely new generation
    newer = max(reset, cur[0])                   # keep the latest reset we've seen
    return (newer, mins or cur[1], max(pct, cur[2]))


def _last_codex_rate_limit(path):
    """Scan one rollout file: the newest rate-limit event (for plan/age) plus the
    best reading per window, as `_codex_better` defines best.

    A capped tail read lost the useful 100%-and-reset snapshot when error or
    tool records appended enough text after the final successful response.
    Cache by byte offset instead: new calls inspect only appended records, but
    keep returning the last valid limit while Codex is blocked. On a manager
    restart the first call streams the complete rollout once. Reading the whole
    file into `raw` and then `raw.splitlines()` retained roughly 1 GB in the
    manager after a single 980 MB rollout was scanned.

    A window whose value is null contributes NOTHING and is simply passed over —
    it is an event that carried no reading, not a signal about quota. Only
    `limit_id: codex` records are considered at all (`_is_codex_limit`).
    """
    with _codex_rate_cache_lock:
        try:
            size = os.path.getsize(path)
            cached = _codex_rate_cache.get(path)
            if cached and cached[0] == size:
                return cached[1]
            start = cached[0] if cached and cached[0] < size else 0
            state = dict(cached[1]) if cached and start else {
                "newest": None, "primary": None, "secondary": None}
            with open(path, "rb") as f:
                f.seek(start)
                complete = start
                while f.tell() < size:
                    line_start = f.tell()
                    line = f.readline(min(_CODEX_RATE_LINE_MAX + 1, size - line_start))
                    if not line:
                        break
                    if len(line) > _CODEX_RATE_LINE_MAX and not line.endswith(b"\n"):
                        # Discard an oversized non-limit event in bounded chunks.
                        # Keep an incomplete final line for the next append.
                        while f.tell() < size and not line.endswith(b"\n"):
                            line = f.readline(min(65536, size - f.tell()))
                        if line.endswith(b"\n"):
                            complete = f.tell()
                        continue
                    if not line.endswith(b"\n"):
                        break
                    complete = f.tell()
                    if len(line) > _CODEX_RATE_LINE_MAX or b'"rate_limits"' not in line \
                            or b'"token_count"' not in line:
                        continue
                    try:
                        event = json.loads(line)
                        payload = event.get("payload") or {}
                        limits = payload.get("rate_limits")
                        if payload.get("type") != "token_count" or not isinstance(limits, dict):
                            continue
                        if not _is_codex_limit(limits):
                            continue
                        stamp = event.get("timestamp")
                        updated = int(datetime.fromisoformat(stamp.replace("Z", "+00:00")).timestamp())
                        state["newest"] = (updated, limits)
                        for key in ("primary", "secondary"):
                            state[key] = _codex_better(state[key], limits.get(key))
                    except (ValueError, TypeError, AttributeError):
                        continue
        except OSError:
            return None
        _codex_rate_cache[path] = (complete, state)
        return state


def _codex_usage_payload(home=None, enabled=True):
    """Latest Codex 5-hour/weekly usage snapshot for the requesting user.

    Asked of the account (`_codex_usage_api`) when Codex has a ChatGPT login;
    otherwise -- and until the first answer lands, and after the last one has
    gone stale -- read from the rollout logs under ~/.codex/sessions, with a
    `note` saying why. Only `limit_id: codex`
    records are consulted (`_is_codex_limit`); each window reports the best
    reading for its current generation (`_codex_better`); and a window whose
    `resets_at` has passed is unavailable (`rolled`).

    A NULL WINDOW MEANS "NO READING", NOT 100%. This used to infer exhaustion
    from a null `used_percent` -- Codex was believed to stop reporting a number
    once a limit was hit. Measured at the limit on 2026-09-04, it does not: the
    5-hour window went 97, 98, 99, 100.0 as ordinary numbers, and across 1420
    codex records not one has ever carried a null. The nulls that prompted the
    inference belong to the `limit_id: premium` credits record, which is null in
    every single case because the balance is "0" and has nothing to do with
    usage -- it arrives in the same instant as the codex record, so it looked
    like the limit talking. `_is_codex_limit` is what keeps those out, and it is
    the part actually doing the work.
    """
    out = {"enabled": bool(enabled)}
    if not enabled:
        return out
    home = home or _office_home()
    api, epoch, err = _codex_usage_api(home)
    if api is not None:
        age = max(0, int(time.time()) - epoch)
        out.update(api)
        out.update({"source": "api", "updated": epoch, "ageSec": age,
                    "stale": age > CODEX_USAGE_STALE_SEC})
        return out
    out["source"] = "logs"
    if err:
        out["note"] = ("Codex login expired — run codex to refresh"
                       if "401" in err or "403" in err else "account unreachable")
    paths = glob.glob(os.path.join(home, ".codex", "sessions", "**", "*.jsonl"),
                      recursive=True)
    paths.sort(key=lambda p: os.path.getmtime(p) if os.path.exists(p) else 0,
               reverse=True)
    newest = None                      # (updated, limits) -- for plan_type + age
    best = {"primary": None, "secondary": None}
    for path in paths[:32]:
        state = _last_codex_rate_limit(path)
        if not state:
            continue
        if state["newest"] and (newest is None or state["newest"][0] > newest[0]):
            newest = state["newest"]
        for key in ("primary", "secondary"):
            got = state.get(key)
            if got is not None:
                best[key] = _codex_better(
                    best[key], {"used_percent": got[2], "window_minutes": got[1],
                                "resets_at": got[0]})
    if not newest:
        return out
    updated, limits = newest

    def window(got):
        if not got:
            return None
        reset, mins, pct = got
        return {"pct": max(0.0, min(1.0, pct / 100.0)), "reset": reset,
                "minutes": mins}

    def rolled(w):
        """Expired local readings cannot establish usage in the next window.

        Other devices may have used it, or the subscription may have ended.
        Wait for a new reading instead of inventing a zero or a reset time.
        """
        if w and w.get("reset") and int(time.time()) >= w["reset"]:
            return None
        return w

    session = rolled(window(best["primary"]))
    weekly = rolled(window(best["secondary"]))
    age = max(0, int(time.time()) - updated)
    out.update({"session": session, "weekly": weekly,
                "plan": limits.get("plan_type"), "updated": updated,
                "ageSec": age, "stale": age > CODEX_USAGE_STALE_SEC})
    return out


# ---- Antigravity CLI plan-usage strip (opt-in display) ---------------------
# The Antigravity CLI (`agy`) answers its read-only slash commands in print mode:
# `agy -p /usage` prints one tab-separated record per limit and exits,
#
#     Gemini Models <TAB> Weekly Limit Remaining <TAB> 100% <TAB> 2026-12-04T03:50:48Z
#     Claude and GPT models <TAB> Five Hour Limit Remaining <TAB> 100% <TAB> 1970-01-01T00:00:00Z
#
# without starting a conversation or spending quota (measured 2026-11-26, agy
# 1.5.18: 1.8s, ~245MB peak). That is the whole integration. The alternative --
# calling the account endpoint the CLI calls, with the OAuth token it keeps in
# ~/.gemini/antigravity-cli -- was tried and rejected: that token lives ONE hour
# and only `agy` can refresh it (Codex's lives ~10 days), so the strip would go
# dark an hour after the last agy session; the endpoint is an internal one; and
# the CLI's own output is the documented, stable surface.
#
# The binary is the USER'S (it lives in their ~/.local/bin and self-updates), so
# it is run AS the user, never as root -- root executing a user-writable file is
# a privilege escalation by construction.
AGY_USAGE_TTL = 120                 # at most one agy launch per user per 2 min
AGY_USAGE_STALE_SEC = 15 * 60
AGY_USAGE_TIMEOUT = 30
_agy_cache = {}                     # home -> {"at","tried","epoch","payload","err","inflight"}
_agy_lock = threading.Lock()


def _agy_bin(home):
    """The user's `agy`, or None. Their own install first: that is where the
    CLI's installer and updater put it."""
    for d in (os.path.join(home, ".local", "bin"), "/usr/local/bin", "/usr/bin"):
        path = os.path.join(d, "agy")
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


def _agy_usage_run(user, home):
    """Run `agy -p /usage` as `user`. Returns (returncode, stdout, stderr), or
    None when agy is not installed. `--log-file /dev/null` matters: without it
    every launch leaves a 15KB log in ~/.gemini/antigravity-cli/log -- 720 files
    a day at this cadence."""
    exe = _agy_bin(home)
    if exe is None:
        return None
    kw = {}
    if os.geteuid() == 0:           # dev/tests are not root and cannot drop
        pw = pwd.getpwnam(user)
        kw = {"user": pw.pw_uid, "group": pw.pw_gid,
              "extra_groups": os.getgrouplist(user, pw.pw_gid)}
    env = {"HOME": home, "USER": user, "LOGNAME": user,
           "PATH": os.path.join(home, ".local", "bin") + ":/usr/local/bin:/usr/bin:/bin",
           "LANG": "C.UTF-8"}
    r = subprocess.run([exe, "--log-file", os.devnull, "-p", "/usage"],
                       env=env, cwd=home, stdin=subprocess.DEVNULL,
                       capture_output=True, text=True, timeout=AGY_USAGE_TIMEOUT, **kw)
    return r.returncode, r.stdout, r.stderr


def _agy_usage_parse(text):
    """Shape `agy -p /usage` output into the strip's payload, or None when not
    one line of it is a limit record.

    Antigravity has SEVERAL quota groups ("Gemini Models", "Claude and GPT
    models"), each with a weekly limit and some with a five-hour one; the strip
    has one five-hour slot and one weekly slot. Each slot reports the group that
    is closest to its limit -- the one that will stop you first -- and names it
    in `group`. `groups` carries every record for the tooltip.

    The CLI reports what REMAINS; the strip, like Claude's and Codex's, shows
    what is USED. A reset of 1970-01-01 is the CLI's "none" (an untouched
    bucket has no window running)."""
    best = {"session": None, "weekly": None}
    groups = []
    for line in (text or "").splitlines():
        parts = [x.strip() for x in line.split("\t")]
        if len(parts) < 3:
            continue
        m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*%", parts[2])
        if not m:
            continue
        name = parts[1].lower()
        key = ("session" if ("five hour" in name or "5-hour" in name or "5h" in name)
               else "weekly" if "week" in name else None)
        if key is None:
            continue
        used = max(0.0, min(1.0, 1.0 - float(m.group(1)) / 100.0))
        reset = None
        if len(parts) > 3 and parts[3]:
            try:
                ts = int(datetime.fromisoformat(parts[3].replace("Z", "+00:00")).timestamp())
                reset = ts if ts > 0 else None
            except ValueError:
                reset = None
        rec = {"pct": used, "reset": reset, "group": parts[0]}
        groups.append(dict(rec, window=key))
        cur = best[key]
        # Most used wins; between equals, the one with a window actually running.
        if cur is None or (rec["pct"], rec["reset"] is not None) > (cur["pct"], cur["reset"] is not None):
            best[key] = rec
    if not groups:
        return None
    # An IDLE five-hour limit is left out. Gemini models have no five-hour limit
    # at all, so for a Gemini user the only one there is belongs to the Claude/GPT
    # pool, untouched: "5h 0%" beside Gemini's weekly 80% read as "my live
    # session is not being counted" (user, 2026-11-26). Idle = nothing used and
    # no window running; the slot then shows a dash, and fills in as soon as
    # that pool is actually used.
    sess = best["session"]
    if sess is not None and sess["pct"] <= 0 and sess["reset"] is None:
        sess = None
    return {"session": sess, "weekly": best["weekly"], "groups": groups}


def _agy_usage_refresh(user, home):
    """Synchronous run + cache update for one user. Keeps the last good answer
    across failures and remembers why the last run failed, for the note."""
    try:
        got = _agy_usage_run(user, home)
        if got is None:
            shaped, err = None, "not installed"
        else:
            rc, out, errtxt = got
            shaped = _agy_usage_parse(out) if rc == 0 else None
            err = None if shaped is not None else (
                "signed out" if "not logged in" in (out + errtxt).lower()
                else ((errtxt or out).strip()[:120] or "no usage reported"))
    except Exception as e:                       # timeout, exec failure -- "not now"
        shaped, err = None, str(e)[:120]
    now = time.monotonic()
    with _agy_lock:
        ent = _agy_cache.setdefault(home, {})
        ent["tried"], ent["inflight"], ent["err"] = now, False, err
        if shaped is not None:
            ent["at"], ent["epoch"], ent["payload"] = now, int(time.time()), shaped
    return shaped


def _agy_usage_payload(user=None, enabled=True):
    """The cached Antigravity reading for the requesting user, refreshed in a
    background thread when older than AGY_USAGE_TTL -- the 5s heartbeat that
    carries this never waits on a 2-second CLI launch."""
    out = {"enabled": bool(enabled)}
    if not enabled:
        return out
    user = user or _ctx_user()
    home = _user_home(user)
    now = time.monotonic()
    with _agy_lock:
        ent = _agy_cache.setdefault(home, {})
        if now - ent.get("tried", -1e9) >= AGY_USAGE_TTL and not ent.get("inflight"):
            ent["inflight"], ent["tried"] = True, now
            threading.Thread(target=_agy_usage_refresh, args=(user, home),
                             name="agy-usage", daemon=True).start()
        payload, epoch, err = ent.get("payload"), ent.get("epoch"), ent.get("err")
    if payload is not None:
        age = max(0, int(time.time()) - epoch)
        out.update(payload)
        out.update({"updated": epoch, "ageSec": age, "stale": age > AGY_USAGE_STALE_SEC})
    if err:
        out["note"] = ("Antigravity CLI not found — install agy" if err == "not installed"
                       else "signed out — run agy to sign in" if err == "signed out"
                       else "Antigravity unreachable")
    return out


# ---- Office (Word/Excel/PPT) view & edit -----------------------------------
# View: convert to PDF with headless LibreOffice (cached) and serve it inline.
# Edit: open the file in the OnlyOffice web editor (Document Server, below).
OFFICE_RE = re.compile(
    r"\.(docx?|docm|dotx?|dotm|xlsx?|xlsm|xlsb|xltx?|xltm|pptx?|pptm|ppsx?|ppsm"
    r"|potx?|potm|odt|ods|odp|ott|ots|otp|rtf|csv|tsv)$", re.I)
# Office paths are per-user (multi-user): a logged-in user views/edits files under
# THEIR home. `user=None` resolves the current request's user (_ctx_user); the
# container callbacks pass the owning user explicitly (from the signed token).
def _office_home(user=None):
    return _user_home(user or _ctx_user())


def _office_cache_dir(user=None):
    return os.path.join(_office_home(user), ".cache", "vibetop-office")


# A LibreOffice user profile dedicated to headless conversion, kept separate
# from the interactive instance so a "View" never collides with an open "Edit".
def _office_convert_profile(user=None):
    return os.path.join(_office_cache_dir(user), "lo-convert-profile")

# OnlyOffice Document Server (web editor) — the fast in-browser Edit path.
# Runs in Docker on loopback; nginx proxies /onlyoffice/. The container reaches
# back to this manager (for the doc + save callback) via host.docker.internal.
ONLYOFFICE_PORT = os.environ.get("ONLYOFFICE_PORT", "8087")
# Loopback ports the /api/health probe checks. Read from env (fallbacks match the
# installer defaults) so they don't silently drift if a deploy overrides them.
def _port_env(name, default):
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default
BASE_PORT = _port_env("BASE_PORT", 7680)   # /tN/ -> BASE_PORT+N
XPRA_PORT = _port_env("XPRA_PORT", 14500)  # Browser (xpra HTML5)
# The X display for the X11 desktop — a SECOND xpra session, separate from the
# Browser's Chromium display (:99), so the Browser stays its own app. The Apps
# launcher runs GUI apps here, and terminal shells export it (so X11 apps started
# from a terminal show up as Apps tabs). Matches browser/install.sh's
# X11_DISPLAY_NUM.
X11_DISPLAY = os.environ.get("X11_DISPLAY", ":98")
ONLYOFFICE_SECRET_FILE = (os.environ.get("ONLYOFFICE_SECRET_FILE")
                          or os.path.expanduser(f"~{APP_USER}/.config/vibetop/onlyoffice.secret"))
ONLYOFFICE_HOST = os.environ.get("ONLYOFFICE_CALLBACK_HOST", "http://host.docker.internal")
# Extension -> OnlyOffice documentType.
_OO_CELL = {"xlsx", "xls", "xlsm", "xlsb", "xltx", "xltm", "ods", "ots", "csv", "tsv"}
_OO_SLIDE = {"pptx", "ppt", "pptm", "ppsx", "ppsm", "potx", "potm", "odp", "otp"}
# "New document" — blank templates (bundled in the repo) stamped into ~/Documents
# when the Office app is opened with no file. documentType -> (ext, label).
def _office_new_dir(user=None):
    return os.path.join(_office_home(user), "Documents")
OFFICE_NEW = {"word": ("docx", "Document"),
              "cell": ("xlsx", "Spreadsheet"),
              "slide": ("pptx", "Presentation")}
# Active editing sessions: rel-path -> document key. The key must stay stable
# for the whole session (it identifies the doc to the server, incl. forcesave),
# so we mint it at open and reuse it until the session closes — NOT re-derive
# from mtime, which changes every time we save back. Cleared on close.
_office_sessions = {}
_office_sessions_lock = threading.Lock()
_office_convert_lock = threading.Lock()

# ---- Video player (in-Files) -----------------------------------------------
# Browsers can't demux .mkv/.avi and can't switch embedded audio/subtitle tracks
# in a plain <video>. The video app (video.html) drives three endpoints that read
# files under the user's home (VIDEO_RE + _resolve_under_home), using ffmpeg to:
#  - probe tracks (/api/video/info),
#  - serve one browser-playable MP4 PER AUDIO track (/api/video/media) — a lossless
#    remux when the video is already H.264 (~instant), transcode only otherwise;
#    the page switches audio by swapping <video> src, subtitles via WebVTT <track>,
#  - extract a subtitle stream to WebVTT (/api/video/subs).
# Prepared MP4s + VTTs are cached by realpath+mtime+size under the user's cache dir,
# same scheme as the office PDF cache.
VIDEO_RE = re.compile(
    r"\.(mp4|m4v|mov|mkv|webm|avi|wmv|flv|ogv|mpg|mpeg|ts|m2ts|3gp)$", re.I)
# Images the native viewer serves (/api/file/image). SVG stays safe here: it is
# only ever rendered via <img>, where scripts don't execute.
_IMAGE_RE = re.compile(r"\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$", re.I)
_IMAGE_MIME = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
               ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp",
               ".svg": "image/svg+xml", ".avif": "image/avif", ".ico": "image/x-icon"}
# Codecs a browser <video> can play directly (so we can `-c copy` remux, not
# transcode). Anything else -> transcode to H.264/AAC (slow, cached once).
_VIDEO_OK_VCODECS = {"h264", "vp8", "vp9", "av1"}
_VIDEO_OK_ACODECS = {"aac", "mp3"}
# Containers we can stream as-is (fast path, no ffmpeg) when the video codec is
# compatible and there's a single audio track.
_VIDEO_DIRECT_EXT = {".mp4", ".m4v", ".webm"}
# Text subtitle codecs that convert cleanly to WebVTT; image subs (PGS/VobSub)
# can't be shown as text tracks and are omitted from the picker.
_VIDEO_TEXT_SUBS = {"subrip", "srt", "ass", "ssa", "mov_text", "webvtt", "text"}
_VIDEO_PREP_TIMEOUT = _port_env("VIDEO_PREP_TIMEOUT", 1800)  # transcode ceiling
# PER-CACHE-KEY, not one global lock. It exists to stop two requests building the
# SAME file twice — but as a single process-wide lock it also made two users
# transcoding DIFFERENT videos serialize, with the lock held across an ffmpeg run
# bounded at _VIDEO_PREP_TIMEOUT (1800s). nginx's proxy_read_timeout for /api/ is
# 3600s, i.e. LONGER, so the second user got an indefinitely hanging <video>
# request rather than a 504 — no error, no log line, nothing to see. Subtitle
# extraction shares it too, so a long transcode also stalled every subtitle fetch.
#
# Unlike _office_convert_lock — which is global on purpose, because LibreOffice
# locks its user profile — ffmpeg has no shared state, so there was never a reason
# for one lock. The dict is bounded: an entry is dropped when its last holder
# leaves.
_video_locks = {}
_video_locks_meta = threading.Lock()


class _video_key_lock:
    """`with _video_key_lock(key):` — mutual exclusion for one cache key only."""

    def __init__(self, key):
        self.key = key

    def __enter__(self):
        with _video_locks_meta:
            ent = _video_locks.get(self.key)
            if ent is None:
                ent = _video_locks[self.key] = [threading.Lock(), 0]
            ent[1] += 1
            self.lock = ent[0]
        self.lock.acquire()
        return self

    def __exit__(self, *exc):
        self.lock.release()
        with _video_locks_meta:
            ent = _video_locks.get(self.key)
            if ent is not None:
                ent[1] -= 1
                if ent[1] <= 0:
                    _video_locks.pop(self.key, None)
        return False


def _video_cache_dir(user=None):
    return os.path.join(_office_home(user), ".cache", "vibetop-video")


# Prepared/transcoded videos are cached per user under ~/.cache/vibetop-video, but
# each is as big as (or bigger than) its source, so the cache grows without bound.
# Two-part bound (mtime is "last used" — bumped on every serve so a video you're
# still watching/re-watching is never evicted mid-playback):
#   • age: drop any entry not used within VIDEO_CACHE_MAX_AGE (idle transcodes go),
#   • size: if still over VIDEO_CACHE_MAX_BYTES, evict least-recently-used until under.
# Pruned after each prepare AND swept periodically (so idle caches clean even with no
# new prepare); the just-made/served file (`keep`) is never removed. Env-tunable.
VIDEO_CACHE_MAX_BYTES = int(os.environ.get("VIDEO_CACHE_MAX_BYTES") or 6 * 1024**3)
VIDEO_CACHE_MAX_AGE = int(os.environ.get("VIDEO_CACHE_MAX_AGE") or 3600)   # 1 hour
VIDEO_CACHE_SWEEP_INTERVAL = int(os.environ.get("VIDEO_CACHE_SWEEP_INTERVAL") or 600)  # 10 min


def _video_cache_prune(cache_dir, keep=None):
    """Age- then size-bound the video cache in `cache_dir`. Never removes `keep`.
    Best-effort; never raises."""
    try:
        keep = os.path.abspath(keep) if keep else None
        now = time.time()
        entries = []                        # (mtime, size, path) for evictable files
        for name in os.listdir(cache_dir):
            if not name.endswith(".mp4") or name.endswith(".tmp.mp4"):
                continue                    # skip in-progress writes
            p = os.path.join(cache_dir, name)
            if keep and os.path.abspath(p) == keep:
                continue                    # never touch the current file
            try:
                st = os.stat(p)
            except OSError:
                continue
            entries.append((st.st_mtime, st.st_size, p))
        # (1) age TTL: drop anything not used within the window.
        fresh = []
        for mtime, size, p in entries:
            if now - mtime > VIDEO_CACHE_MAX_AGE:
                try:
                    os.remove(p)
                except OSError:
                    pass
            else:
                fresh.append((mtime, size, p))
        # (2) size cap on what remains (count the kept file too).
        keep_size = 0
        if keep:
            try:
                keep_size = os.path.getsize(keep)
            except OSError:
                pass
        total = keep_size + sum(s for _m, s, _p in fresh)
        if total <= VIDEO_CACHE_MAX_BYTES:
            return
        fresh.sort()                        # least-recently-used first
        for _mtime, size, p in fresh:
            if total <= VIDEO_CACHE_MAX_BYTES:
                break
            try:
                os.remove(p)
                total -= size
            except OSError:
                pass
    except OSError:
        pass


def _video_cache_sweep_once():
    """Prune every real user's video cache — run periodically so idle caches are
    cleaned even when no new video is being prepared (the manager is root, so it can
    reach each home). Best-effort."""
    try:
        seen = set()
        for pw in pwd.getpwall():
            if not (1000 <= pw.pw_uid <= 65533) or not pw.pw_dir or pw.pw_dir in seen:
                continue
            seen.add(pw.pw_dir)
            cd = os.path.join(pw.pw_dir, ".cache", "vibetop-video")
            if os.path.isdir(cd):
                _video_cache_prune(cd)
    except Exception as e:
        log.warning("video cache sweep failed: %s", e)


def _video_cache_sweep_loop():
    while True:
        try:
            time.sleep(VIDEO_CACHE_SWEEP_INTERVAL)
            _video_cache_sweep_once()
        except Exception:
            time.sleep(VIDEO_CACHE_SWEEP_INTERVAL)

# The git checkout this manager runs from: <repo>/server/terminal-manager.py.
# The Update app pulls + redeploys from here.
REPO_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# The Terminal APP's own directory — vibetop-session and ttyd-run.sh live with the
# app, not with the server. Only a FALLBACK: _term_helper prefers the
# world-readable copies in TERM_HELPER_DIR that the installer makes.
TERMINAL_DIR = os.path.join(REPO_DIR, "apps", "everyday", "terminal")
# World-readable/executable copies of the per-user helper scripts. Multi-user: a
# terminal runs AS the logged-in user, so the scripts it execs (vibetop-session,
# ttyd-run.sh) must be reachable by every user — NOT inside the operator's 0750
# home where the checkout lives. server/install.sh copies them here (0755).
TERM_HELPER_DIR = "/usr/local/lib/vibetop"
# The xdg-open/$BROWSER shim that routes a terminal's "open a browser" into the
# user's vibetop Browser (installed by server/install.sh). A long-lived per-user
# token exported into the terminal env lets the shim authenticate the browser-open.
XDG_OPEN_SHIM = "/usr/local/bin/xdg-open"
BROWSER_TOKEN_TTL = 3650 * 24 * 3600            # ~10y — the token lives with the terminal


def _term_helper(name):
    p = os.path.join(TERM_HELPER_DIR, name)
    return p if os.path.exists(p) else os.path.join(TERMINAL_DIR, name)


# ---- Per-user terminals (multi-user Phase 3) -------------------------------
# A terminal runs as the AUTHENTICATED user via a `systemd-run` transient unit, so
# each user gets a real shell in their own home. For (user, N): the session daemon
# and ttyd are units vibetop-uterm-<user>-<N> / vibetop-uttyd-<user>-<N>, the
# vibetop-session instance id is "<user>-<N>" (socket /tmp/vibetop-session-<id>.sock),
# and ttyd binds a PER-USER port so nginx can route /tN/ by identity (via authcheck).
USERS_REGISTRY = "/var/lib/vibetop/users.json"     # {user:{slot:k}} — root-owned
USER_TERM_BASE = _port_env("USER_TERM_BASE", 17000)
PER_USER_TERMS = 100                               # port span per user block
# EVERY per-user TCP port (the user's terminals AND both xpra HTML5 ports) lives
# inside that one 100-port block: base + slot*100 + offset.
# Terminals take offsets 1..MAX_INSTANCE; the app ports sit just above the
# terminal range (so they never overlap a terminal) and still inside the block (so
# they never reach into the NEXT user's block). This makes cross-user port
# collisions impossible at any slot count. The old layout put the app ports in
# SEPARATE bands (18000+slot, 24500/24700+slot), which the terminal band
# (17000+slot*100+n) overran once slots reached ~10 — e.g. the 11th user's (slot
# 10) terminals 18001..18050 collided with slots 1..50's file managers.
# Offset MAX_INSTANCE+1 is RETIRED (it was the per-user FileBrowser) and is
# deliberately left unused: reusing it would shift both xpra ports, and a port
# shift strands every already-running transient unit on its old baked-in port
# (the stale-port 502 class).
USER_BROWSER_XPRA_OFFSET = MAX_INSTANCE + 2        # Browser xpra HTML5 port
USER_X11_XPRA_OFFSET = MAX_INSTANCE + 3            # X11 xpra HTML5 port
if USER_X11_XPRA_OFFSET >= PER_USER_TERMS:         # guardrail: block must hold them all
    raise SystemExit("MAX_INSTANCES too large for PER_USER_TERMS "
                     f"({MAX_INSTANCE} + 3 app ports must be < {PER_USER_TERMS})")
_users_lock = threading.Lock()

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


def _read_users_registry():
    try:
        with open(USERS_REGISTRY) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def _user_slot(user):
    """Stable small-integer slot for a user (assigned on first use), carving a
    per-user terminal port block. Persisted in a root-owned registry."""
    with _users_lock:
        reg = _read_users_registry()
        ent = reg.get(user)
        if isinstance(ent, dict) and isinstance(ent.get("slot"), int):
            return ent["slot"]
        used = {e.get("slot") for e in reg.values() if isinstance(e, dict)}
        slot = 0
        while slot in used:
            slot += 1
        ent = ent if isinstance(ent, dict) else {}     # preserve token_epoch etc.
        ent["slot"] = slot
        reg[user] = ent
        try:
            os.makedirs(os.path.dirname(USERS_REGISTRY), exist_ok=True)
            _atomic_write(USERS_REGISTRY, json.dumps(reg), owner="root")
        except OSError:
            pass
        return slot


def _user_token_epoch(user):
    """The user's session-token epoch (0 by default). A 'log out everywhere' bumps
    it; tokens embed the epoch at mint time and are rejected once it advances,
    invalidating every device signed in as that user. Cached ~5s so the
    per-request _verify_session stays cheap (a logout-everywhere takes effect
    within ~5s on other devices)."""
    def _read():
        ent = _read_users_registry().get(user)
        try:
            return int(ent.get("token_epoch", 0)) if isinstance(ent, dict) else 0
        except (TypeError, ValueError):
            return 0
    return _cached("token_epoch:" + user, 5.0, _read)


def _bump_token_epoch(user):
    """Invalidate every existing session for `user` (log out everywhere)."""
    with _users_lock:
        reg = _read_users_registry()
        ent = reg.get(user) if isinstance(reg.get(user), dict) else {}
        try:
            ent["token_epoch"] = int(ent.get("token_epoch", 0)) + 1
        except (TypeError, ValueError):
            ent["token_epoch"] = 1
        reg[user] = ent
        try:
            os.makedirs(os.path.dirname(USERS_REGISTRY), exist_ok=True)
            _atomic_write(USERS_REGISTRY, json.dumps(reg), owner="root")
        except OSError:
            pass
    with _cache_lock:
        _cache.pop("token_epoch:" + user, None)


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


def _user_presence(user):
    """(last_ts, live_devices) from a user's OWN desktop-state.json (built from
    _user_home(user), NOT _ctx_home — the reaper runs off the request path).

    `last_ts` is the newest instance heartbeat (epoch seconds) or None if the user
    has no desktop state / no instances; `live_devices` counts the instances whose
    heartbeat is within DESKTOP_TTL, i.e. browsers currently holding a desktop.
    One reader for both so the parse guards can't drift apart."""
    path = os.path.join(_user_home(user), ".local/share/desktop-state.json")
    try:
        with open(path) as f:
            state = json.load(f)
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


# ---- User management (Config app; sudo-gated) --------------------------------
# Add/remove real Linux users, reset their OS password, and list who exists /
# who's online. The manager is root, so these shell out to useradd/chpasswd/
# userdel. Guards live in the handlers (_valid_target_user + _is_real_login_user);
# passwords go via chpasswd STDIN, never argv.
UID_MIN, UID_MAX = 1000, 65533           # real login users (skip system + nobody)
_NOLOGIN_SHELLS = ("nologin", "false", "sync", "")


def _is_real_login_user(pw):
    if not (UID_MIN <= pw.pw_uid <= UID_MAX):
        return False
    return os.path.basename(pw.pw_shell or "") not in _NOLOGIN_SHELLS


def _list_real_users():
    """Real login users with sudo/online flags and their last web-activity time.
    `lastActive` is the newest desktop-state heartbeat `ts` (epoch seconds) or None
    if the user has never opened a vibetop desktop; `online` = that heartbeat is
    within DESKTOP_TTL. Both come from one heartbeat read per user (a pure SSH
    session isn't counted — presence here means 'has a live/recent web desktop')."""
    now = time.time()
    users = []
    for pw in pwd.getpwall():
        if not _is_real_login_user(pw):
            continue
        last = _user_last_heartbeat(pw.pw_name)
        users.append({
            "user": pw.pw_name, "uid": pw.pw_uid,
            "name": (pw.pw_gecos or "").split(",")[0].strip(),
            "sudo": _can_sudo(pw.pw_name),
            "online": last is not None and (now - last) < DESKTOP_TTL,
            "lastActive": last,        # epoch seconds, or None if never seen
        })
    users.sort(key=lambda u: u["user"])
    return users


def _list_active_sessions():
    """Users who have actually used a vibetop desktop, newest activity first.

    Sessions are stateless signed cookies, so they can't be enumerated — presence
    is inferred from the desktop-state heartbeat each open browser writes every 5s.
    `devices` counts instances heartbeating within DESKTOP_TTL (0 = signed in at
    some point but nothing live right now, which is still worth showing so an admin
    can revoke it). A user who has never opened the desktop is omitted."""
    sessions = []
    for pw in pwd.getpwall():
        if not _is_real_login_user(pw):
            continue
        last, devices = _user_presence(pw.pw_name)
        if last is None:
            continue
        sessions.append({
            "user": pw.pw_name,
            "devices": devices,
            "lastActive": last,
            "sudo": _can_sudo(pw.pw_name),
        })
    sessions.sort(key=lambda s: s["lastActive"], reverse=True)
    return sessions


def _valid_target_user(username):
    """(ok, err) — a syntactically valid, non-protected target for user ops.
    Refuses root/APP_USER/named admins so a sudoer can't lock out the operator."""
    if not (isinstance(username, str) and _USERNAME_RE.match(username)):
        return False, "invalid username"
    if username in ("root", APP_USER) or username in ADMIN_USERS:
        return False, "protected user"
    return True, None


def _valid_password(pw):
    # Reject CR/LF (would split the chpasswd `user:pass` line) and NUL (mishandled
    # on a text stdin / by PAM).
    return (isinstance(pw, str) and 1 <= len(pw) <= 1024
            and "\n" not in pw and "\r" not in pw and "\0" not in pw)


def _set_unix_password(username, password):
    """Set a user's OS password via `chpasswd` with `user:pass` on STDIN — NEVER
    on argv (argv is world-readable via /proc). Returns (ok, err)."""
    try:
        r = subprocess.run(["chpasswd"], input=f"{username}:{password}",
                           capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    if r.returncode != 0:
        return False, (r.stderr or "chpasswd failed").strip()
    return True, None


def _tombstone_user_in_registry(user):
    """On user removal: strip the slot/heartbeat but KEEP the (already-bumped)
    token_epoch as a tombstone, so every session ever issued to `user` stays
    revoked even though the registry entry no longer describes a live user — and,
    if the username is later re-created (fresh account, epoch would otherwise reset
    to 0), old cookies minted at the lower epoch still can't validate. Dropping the
    whole entry (the previous behavior) reset the epoch to 0 on read, which
    silently un-did the `_bump_token_epoch` revocation done just before userdel."""
    with _users_lock:
        reg = _read_users_registry()
        ent = reg.get(user)
        if not isinstance(ent, dict):
            return                                  # nothing to tombstone
        try:
            epoch = int(ent.get("token_epoch", 0))
        except (TypeError, ValueError):
            epoch = 0
        reg[user] = {"token_epoch": epoch}          # drop slot/ts, keep the epoch
        try:
            os.makedirs(os.path.dirname(USERS_REGISTRY), exist_ok=True)
            _atomic_write(USERS_REGISTRY, json.dumps(reg), owner="root")
        except OSError:
            pass
    with _cache_lock:                               # so revocation is visible at once
        _cache.pop("token_epoch:" + user, None)


# ---- Disk usage (Config app) -------------------------------------------------
def _disk_usage():
    """Filesystem usage for the roots that matter + the largest real-user homes.
    Reuses the df-style statvfs math from _system_warnings (Use%/free exclude the
    root reserve). Home sizes via `du -sx` (bounded by a timeout, best-effort)."""
    fs = []
    seen = set()
    for mount in ("/", "/home"):
        try:
            st = os.statvfs(mount)
        except OSError:
            continue
        key = (st.f_fsid, st.f_blocks)
        if st.f_blocks == 0 or key in seen:      # skip /home if same fs as /
            continue
        seen.add(key)
        used = st.f_blocks - st.f_bfree
        denom = used + st.f_bavail
        fs.append({
            "mount": mount,
            "total": st.f_frsize * st.f_blocks,
            "used": st.f_frsize * used,
            "free": st.f_frsize * st.f_bavail,
            "pct": round(100.0 * used / denom) if denom > 0 else 0,
        })
    homes = []
    truncated = False
    budget = time.monotonic() + 20.0        # overall wall-clock cap across all du's
    for pw in pwd.getpwall():
        if not _is_real_login_user(pw):
            continue
        h = pw.pw_dir
        if not h or not os.path.isdir(h):
            continue
        if time.monotonic() > budget:        # many/large homes — stop rather than hang
            truncated = True
            break
        try:
            r = subprocess.run(["du", "-sx", "--block-size=1", h],
                               capture_output=True, text=True, timeout=15)
            if r.returncode == 0:
                homes.append({"user": pw.pw_name, "bytes": int(r.stdout.split()[0])})
            else:
                truncated = True        # unreadable subtree, permissions, ...
        except (OSError, subprocess.SubprocessError, ValueError, IndexError):
            # `truncated` covered only the 20s WALL BUDGET above, so a single home
            # that hit its own 15s timeout was dropped from the list in silence —
            # and since the panel exists to show the LARGEST homes, and the largest
            # is the likeliest to time out, it systematically omitted the answer it
            # was opened to give. A missing row must make the list say it is partial.
            truncated = True
    homes.sort(key=lambda x: -x["bytes"])
    return {"filesystems": fs, "homes": homes, "truncated": truncated}


# ---- Service health (Config app) ---------------------------------------------
# The shared, host-level services (per-user terminals/xpra/files are dynamic and
# excluded). `kind` picks the status/restart mechanism. Restart is allowlisted to
# exactly these names.
_HEALTH_SERVICES = [
    {"label": "Manager", "name": "vibetop-manager", "kind": "unit"},
    {"label": "Web (nginx)", "name": "nginx", "kind": "unit"},
    {"label": "Tunnel", "name": "cloudflared", "kind": "unit"},
    {"label": "Office (OnlyOffice)", "name": "vibetop-onlyoffice", "kind": "docker"},
]
_HEALTH_BY_NAME = {s["name"]: s for s in _HEALTH_SERVICES}


def _service_status(name, kind):
    try:
        if kind == "docker":
            r = subprocess.run(["docker", "inspect", "-f", "{{.State.Running}}", name],
                               capture_output=True, text=True, timeout=10)
            if r.returncode != 0:
                return "inactive"
            return "active" if r.stdout.strip() == "true" else "inactive"
        r = subprocess.run(["systemctl", "is-active", name],
                           capture_output=True, text=True, timeout=10)
        return (r.stdout or r.stderr).strip() or "unknown"
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def _service_health():
    return [{"label": s["label"], "name": s["name"], "kind": s["kind"],
             "status": _service_status(s["name"], s["kind"])}
            for s in _HEALTH_SERVICES]


def _restart_service(name):
    """Restart an allowlisted shared service. System units restart OUT-OF-BAND via
    a transient timer (like the self-update), so bouncing nginx/the manager doesn't
    kill this very request mid-flight. Returns (ok, err)."""
    svc = _HEALTH_BY_NAME.get(name)
    if not svc:
        return False, "unknown service"
    try:
        if svc["kind"] == "docker":
            r = subprocess.run(["docker", "restart", name],
                               check=False, capture_output=True, text=True, timeout=60)
        else:
            # --collect so a failed transient unit (e.g. nginx with a bad config)
            # is reaped instead of lingering and blocking every future restart with
            # "unit already exists". Deferred timer so bouncing nginx/the manager
            # can't kill this in-flight request.
            r = subprocess.run(["systemd-run", "--collect", "--on-active=2",
                                f"--unit=vibetop-cfg-restart-{_sanitize_unit(name)}",
                                "systemctl", "restart", name],
                               check=False, capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    if r.returncode != 0:
        return False, (r.stderr or r.stdout or "restart failed").strip()[:300]
    return True, None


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


def _term_instance(user, n):
    return f"{_sanitize_unit(user)}-{int(n)}"


def _term_units(user, n):
    tag = _term_instance(user, n)
    return f"vibetop-uterm-{tag}.service", f"vibetop-uttyd-{tag}.service"


# ---- Saved terminal state (restore after a reboot) -------------------------
# Each session daemon saves its output and cwd under the user's own home (it
# runs as them; see vibetop-session save_session_state). The manager only
# stats this tree — it never reads the saved output — and deletes it AS THE
# USER, so root never writes into a home.
TERM_STATE_REL = ".local/state/vibetop/terminals"


def _term_state_root(user):
    return os.path.join(_user_home(user), TERM_STATE_REL)


def _term_state_dir(user, n):
    return os.path.join(_term_state_root(user), str(int(n)))


def _restorable_terminals(user):
    """Terminal numbers with saved state from a session that is gone (a reboot,
    a crash, the idle reaper). Not closed ones: closing deletes the state."""
    root = _term_state_root(user)
    try:
        names = os.listdir(root)
    except OSError:
        return []
    out = []
    for name in names:
        # ASCII digits with no leading zero: "03" or "\u0663" would pass
        # isdigit() and name a tab that closing could never delete (it removes
        # str(int(name)), "3").
        if not re.fullmatch(r"[1-9][0-9]{0,3}", name) or int(name) > MAX_INSTANCE:
            continue
        try:
            st = os.lstat(os.path.join(root, name, "meta.json"))
        except OSError:
            continue
        if stat.S_ISREG(st.st_mode):
            out.append(int(name))
    return sorted(out)


def _read_term_meta(user, n):
    """A terminal's saved meta.json as a dict, or None. Root reads the user's
    file, so: no symlink at the last step, regular files only (a FIFO would
    hang this thread), and a size cap."""
    path = os.path.join(_term_state_dir(user, n), "meta.json")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        meta = json.loads(os.read(fd, 1 << 20))
        return meta if isinstance(meta, dict) else None
    except (OSError, ValueError):
        return None
    finally:
        os.close(fd)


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
     "cwd": path | None}, or None when the unit has no shell to read."""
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
    out = {"argv": None, "start": None, "quiet": None, "cwd": None}
    try:
        out["cwd"] = os.readlink("/proc/%d/cwd" % shell)
    except OSError:
        pass
    pts = _pts_path(tty_nr)
    if pts:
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


# Terminals this manager started, by (user, n) -> monotonic time: a terminal
# opened a moment ago has not made its first save yet, and must not be called
# unprotected for it.
_term_started_at = {}
TERM_FIRST_SAVE_GRACE = 30.0


def _unprotected_terminals(user, running):
    """Running terminals that a restart would not bring back with their command:
    their session daemon predates saving the running command (no "job" in its
    saved state) or saves nothing at all. Daemons never restart, so only closing
    and reopening the tab fixes them."""
    now = time.monotonic()
    out = []
    for n in running:
        if now - _term_started_at.get((user, n), -1e9) < TERM_FIRST_SAVE_GRACE:
            continue
        meta = _read_term_meta(user, n)
        if meta is None or "job" not in meta:
            out.append(n)
    return out


# After a reboot nothing is running, and a tab's session used to come back only
# when its iframe first loaded, which terminals.html does only for the tab you
# click. A Claude Code session in a background tab stayed down until then. The
# status poll starts every terminal waiting to be restored, in the background,
# at most once per TERM_AUTOSTART_EVERY each.
TERM_AUTOSTART_EVERY = 60.0
_term_autostart_tried = {}
_term_autostart_lock = threading.Lock()


def _autostart_restorable(user, waiting):
    now = time.monotonic()
    todo = []
    with _term_autostart_lock:
        for n in waiting:
            if now - _term_autostart_tried.get((user, n), -1e9) >= TERM_AUTOSTART_EVERY:
                _term_autostart_tried[(user, n)] = now
                todo.append(n)
    if not todo:
        return

    def run():
        for n in todo:
            try:
                ok, res = _start_user_terminal(user, n)
                if not ok:
                    log.warning("terminal %s-%d restore start failed: %s", user, n, res)
                else:
                    log.info("terminal %s-%d restored after a restart", user, n)
            except Exception as e:
                log.warning("terminal %s-%d restore start failed: %s", user, n, e)
        _cache.pop("running_terminals:" + user, None)

    threading.Thread(target=run, name="term-restore-%s" % user, daemon=True).start()


def _restore_terminals_at_start(delay=20.0):
    """Background thread, once per manager start: bring back every user's
    terminals that a reboot stopped, without waiting for anyone to open the
    Terminal page (a scheduled "continue" overnight needs its Claude Code back).
    A plain manager restart finds them all still running and does nothing."""
    time.sleep(delay)
    for user in list(_read_users_registry().keys()):
        try:
            running = set(_list_running_terminals(user))
            waiting = [n for n in _restorable_terminals(user) if n not in running]
            if waiting:
                _autostart_restorable(user, waiting)
        except Exception as e:
            log.warning("terminal restore at start failed for %s: %s", user, e)


def _term_restoring_marker(user, n):
    return "/tmp/vibetop-session-%s.restoring" % _term_instance(user, n)


def _wait_terminal_restored(user, n, timeout=45.0):
    """Wait until (user, N)'s daemon is up and has finished putting back the
    command it was restored with (it holds a .restoring marker until then).
    The marker counts only when the user owns it: /tmp is shared."""
    try:
        uid = pwd.getpwnam(user).pw_uid
    except KeyError:
        return False
    sock_path = _term_socket(user, n)
    marker = _term_restoring_marker(user, n)
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if os.path.exists(sock_path):
            try:
                st = os.lstat(marker)
                busy = st.st_uid == uid and stat.S_ISREG(st.st_mode)
            except OSError:
                busy = False
            if not busy:
                return True
        time.sleep(0.25)
    return False


def _forget_terminal_state(user, n=None):
    """Delete saved state for terminal N (or every terminal), as the user. Call
    only after the session is stopped: a live daemon would save it again."""
    path = _term_state_root(user) if n is None else _term_state_dir(user, n)
    if not os.path.lexists(path):
        return
    try:
        subprocess.run(["runuser", "-u", user, "--", "rm", "-rf", "--", path],
                       capture_output=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("terminal %s-%s: forgetting saved state failed: %s", user, n, e)


def _provision_user(user):
    """One-time-ish setup so a user's terminal has a working runtime: linger keeps
    /run/user/<uid> alive (D-Bus/XDG for GUI apps + systemctl --user). Idempotent
    and best-effort — a plain shell works even if this fails."""
    try:
        subprocess.run(["loginctl", "enable-linger", user],
                       capture_output=True, text=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        pass


def _write_browser_token(user):
    """Persist a long-lived per-user browser-open token at
    ~/.config/vibetop/browser.token (0600, owned by the user). The xdg-open shim
    reads it so "open a browser" (OAuth logins etc.) routes into THIS user's
    Browser app from ANY of their processes — including terminals started before
    the VIBETOP_SESSION env existed. This is what makes the routing GENERAL: it no
    longer depends on a terminal having inherited the env. Best-effort."""
    try:
        home = _user_home(user)
        cfg = os.path.join(home, ".config")
        d = os.path.join(cfg, "vibetop")
        os.makedirs(d, exist_ok=True)
        path = os.path.join(d, "browser.token")
        token = _sign_session(user, ttl=BROWSER_TOKEN_TTL)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as f:
            f.write(token)
        for p in (cfg, d, path):        # keep everything owned by the user
            _chown_app(p, user)
        return path
    except Exception as e:
        log.warning("browser token write failed for %s: %s", user, e)
        return None


def _user_terminal_setenvs(user):
    # Export the user's OWN X11 display so a GUI app run from their terminal shows
    # up on their X11 Launcher (once that display is open).
    envs = ["TERM=xterm-256color", "LANG=en_US.UTF-8"]
    try:
        pw = pwd.getpwnam(user)
        uid, gid = pw.pw_uid, pw.pw_gid
        # Point D-Bus at the per-user PRIVATE, activation-free bus (same one the X11
        # Launcher uses), NOT the real session bus: on the real bus a GNOME/GTK app
        # (evince, eog, …) launched from the terminal hangs ~40s on the
        # xdg-desktop-portal/at-spi activation timeout (no GNOME session here);
        # on the private bus it starts in ~0.1s. systemctl --user / gsettings are
        # unaffected (they reach the user manager via $XDG_RUNTIME_DIR, not this
        # address — verified). Snap browsers (firefox/chromium) are the one thing
        # that needs the real bus, and get it back via the /usr/local/bin real-bus
        # shims (they can't run on the activation-free bus at all). Falls back to
        # the real bus if the private bus can't be started (no worse than before).
        bus = _ensure_user_x11_dbus(user, uid, gid) or f"/run/user/{uid}/bus"
        envs += [f"DISPLAY=:{_user_xpra_display(user, 'x11')}",
                 f"DBUS_SESSION_BUS_ADDRESS=unix:path={bus}",
                 f"XDG_RUNTIME_DIR=/run/user/{uid}"]
    except KeyError:
        pass
    # Route "open a browser" (OAuth logins, xdg-open, $BROWSER) into THIS user's
    # vibetop Browser app: a long-lived per-user token the shim presents to the
    # manager's /api/browser/open (see apps/everyday/terminal/xdg-open-shim.sh). Best-effort.
    try:
        envs.append("VIBETOP_SESSION=" + _sign_session(user, ttl=BROWSER_TOKEN_TTL))
        envs.append(f"VIBETOP_MGR_PORT={BASE_PORT}")
        if os.path.exists(XDG_OPEN_SHIM):
            envs.append(f"BROWSER={XDG_OPEN_SHIM}")
        _write_browser_token(user)   # also drop the token file so old/env-less terminals route too
    except Exception as e:
        log.warning("terminal env: browser-open setup failed for %s: %s", user, e)
    # Forward the session daemon's tuning knobs from the manager's environment so a
    # host can set a low-bandwidth profile in ONE place (the manager unit /
    # /etc/vibetop/manager.env) and have it reach every user's session — systemd-run
    # doesn't inherit the manager's env, so an un-forwarded var never arrives.
    # CLAUDE_SESSION_REPLAY_RATE (bytes/sec) paces the on-connect ring replay so a
    # thin/high-latency link doesn't flood the WebSocket keepalive into a reconnect
    # loop; CLAUDE_SESSION_BUFSIZE caps the ring (less to replay). Unset -> the
    # daemon's built-in defaults (no pacing, 2 MB ring), so this is a no-op by
    # default. Only reaches sessions started AFTER a manager restart.
    # The ring size is the Config app's "Terminal history" (which falls back to
    # this same env var before its first save), so it is always sent.
    envs.append("CLAUDE_SESSION_BUFSIZE=%d" % (_read_term_history_mb() * 1024 * 1024))
    envs.append("VIBETOP_TERM_RESTORE_CMDS=" + _read_term_restore_mode())
    for k in ("CLAUDE_SESSION_REPLAY_RATE", "CLAUDE_SESSION_REPLAY_CHUNK",
              "CLAUDE_SESSION_REPLAY_ADAPTIVE", "CLAUDE_SESSION_REPLAY_BUDGET",
              "CLAUDE_SESSION_REPLAY_SNDBUF", "CLAUDE_SESSION_REPLAY_SCREEN"):
        v = os.environ.get(k)
        if v:
            envs.append(f"{k}={v}")
    return envs


_term_start_locks = {}
_term_start_locks_guard = threading.Lock()


def _term_start_lock(user, n):
    key = _term_instance(user, n)
    with _term_start_locks_guard:
        return _term_start_locks.setdefault(key, threading.Lock())


def _start_user_terminal(user, n):
    """Launch the session daemon + ttyd for (user, N) as that user. Returns
    (ok, port_or_error).

    A terminal is TWO units, and only both together are a terminal. The session
    daemon can die under a live ttyd — an OOM kill of anything the user ran in
    that shell took the daemon's whole unit down (a 42G local-LLM run, 2026-09-22)
    — and the orphan ttyd then spawns `vibetop-session attach`, which exits 1 at
    once, on every reconnect: the tab flashes "reconnecting" every ~3s forever.
    Nothing healed it, because "is N running?" asks only about ttyd. So: a
    healthy pair is left alone (a racing second start is a no-op, not an
    "already loaded" failure), and an orphan ttyd is stopped and the pair
    restarted. Serialized per terminal so two cold /tN/ requests cannot both
    tear down and relaunch."""
    with _term_start_lock(user, n):
        sess_unit, ttyd_unit = _term_units(user, n)
        orphan = False
        if _unit_alive(ttyd_unit):
            if _unit_alive(sess_unit):
                return True, _user_term_port(user, n)
            log.warning("terminal %s-%d: session daemon gone under a live ttyd; "
                        "restarting the pair", user, n)
            try:
                subprocess.run(["systemctl", "stop", ttyd_unit, sess_unit],
                               capture_output=True, timeout=15)
            except (OSError, subprocess.SubprocessError):
                pass
            orphan = True
        _term_started_at[(user, int(n))] = time.monotonic()
        return _start_user_terminal_locked(user, n, keep_name=orphan)


def _start_user_terminal_locked(user, n, keep_name=False):
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        return False, f"unknown user {user}"
    # A FRESH start (no live session for this number) must forget any tab name
    # left over from a prior session — see _forget_tab_name. Read from the ~2s
    # running-set cache so this adds no extra systemctl fork on the hot path, and
    # reflects the pre-start state (callers pop the cache only *after* starting).
    was_running = n in _cached("running_terminals:" + user, 2.0,
                               lambda: _list_running_terminals(user))
    _provision_user(user)
    inst = _term_instance(user, n)
    port = _user_term_port(user, n)
    sess_unit, ttyd_unit = _term_units(user, n)
    base = (["systemd-run", "--collect", f"--uid={user}", f"--gid={pw.pw_gid}"]
            + _resource_props() + _workdir_props(pw)      # land the shell in ~, not /
            + _selinux_props())                           # or openpty() is denied
    setenvs = []
    for e in _user_terminal_setenvs(user):
        setenvs += ["--setenv", e]
    # Only the session daemon saves/restores; ttyd never needs the path.
    restorable = n in _restorable_terminals(user)
    state_env = ["--setenv", "VIBETOP_TERM_STATE=" + _term_state_dir(user, n)]
    try:
        # OOMPolicy=continue: when the kernel OOM-kills something the user ran
        # in this shell, kill THAT process and keep the terminal. systemd's
        # default (stop) tears the whole unit down — the session daemon, the
        # shell, every job in it — for one runaway child.
        r1 = subprocess.run(
            base + ["--property", "OOMPolicy=continue",
                    f"--unit={sess_unit}"] + setenvs + state_env +
            [_term_helper("vibetop-session"), "serve", inst],
            capture_output=True, text=True, timeout=30)
        if r1.returncode != 0:
            return False, (r1.stderr or r1.stdout or "session start failed").strip()
        # Wait for the daemon to bind its socket before starting ttyd (which would
        # otherwise `attach` to a not-yet-existent socket and exit). Mirrors the
        # old ttyd unit's ExecStartPre.
        #
        # THE SAME SHAPE AS THE PRIVATE-D-BUS BUG, and reached from
        # _handle_authcheck, so nginx pays it on a cold /tN/: systemd-run above
        # returns 0 when the unit is ACCEPTED, and a session daemon that dies on
        # startup leaves this polling a socket that will never appear. Bail on a
        # dead unit instead of sleeping out all 5s and then launching ttyd to
        # `attach` to nothing, which produced a tab that was slow AND broken.
        sock = f"/tmp/vibetop-session-{inst}.sock"
        if not _wait_path(sock, 5.0, sess_unit):
            subprocess.run(["systemctl", "stop", sess_unit],
                           capture_output=True, timeout=15)
            return False, "session daemon never bound %s" % sock
        r2 = subprocess.run(
            base + [f"--unit={ttyd_unit}"] + setenvs +
            [_term_helper("ttyd-run.sh"), inst, str(port), str(int(n))],
            capture_output=True, text=True, timeout=30)
        if r2.returncode != 0:
            subprocess.run(["systemctl", "stop", sess_unit],
                           capture_output=True, timeout=15)
            return False, (r2.stderr or r2.stdout or "ttyd start failed").strip()
        # The RESULT of this wait used to be discarded, so a ttyd that never bound
        # was reported as a successful start: the caller cached the port, nginx
        # proxied to nothing, and the user got a 502 tab with no error anywhere.
        if not _wait_tcp(port, unit=ttyd_unit):
            subprocess.run(["systemctl", "stop", ttyd_unit, sess_unit],
                           capture_output=True, timeout=15)
            return False, f"ttyd never bound port {port}"
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    # A restored session is the same terminal coming back, so it keeps its name.
    if not (was_running or keep_name or restorable):
        _forget_tab_name(user, n)       # fresh session -> clean name
    return True, port


def _stop_user_terminal(user, n):
    sess_unit, ttyd_unit = _term_units(user, n)
    try:
        subprocess.run(["systemctl", "stop", ttyd_unit, sess_unit],
                       capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    return True, None


# ---- Per-user file agent (Files-native phase 1, docs/files-native.md) ------
# A tiny read-only daemon run AS the user (files/fileagent.py), spawned on the
# first /api/fs/* call. The manager only PROXIES the authenticated request to
# the user's socket — it performs no file operation itself; Unix permissions
# in the agent's process are the entire authorization fence.
FILEAGENT_IDLE = _port_env("FILEAGENT_IDLE", 900)


# The agent socket must live where NOBODY ELSE CAN BIND IT. It used to sit
# directly in /tmp as vibetop-fileagent-<user>.sock: when an agent idle-exits it
# unlinks its socket, and in sticky /tmp any other real user could then bind that
# exact path. The manager connected by path with no owner check, so the squatter
# served a FORGED listing to its victim and captured the bytes of their uploads —
# a total break of the "Unix permissions are the whole fence" invariant
# (reproduced between two real accounts; see docs/design-decisions.md).
#
# Now: a root-owned base dir holding one 0700 dir per user, owned BY that user —
# only they (and root) can create the socket inside — plus an SO_PEERCRED check
# on every connection, so even a mis-provisioned directory cannot be exploited.
FILEAGENT_RUN_DIR = os.environ.get("VIBETOP_FILEAGENT_DIR", "/run/vibetop/fileagent")


def _fileagent_dir(user):
    return os.path.join(FILEAGENT_RUN_DIR, _sanitize_unit(user))


def _fileagent_sock(user):
    return os.path.join(_fileagent_dir(user), "sock")


def _prepare_fileagent_dir(user):
    """Create (or repair) the user's private socket directory. Returns an error
    string, or None on success. Must run before the agent is started; the agent
    itself only needs to bind inside a directory it already owns."""
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        return "no such user"
    d = _fileagent_dir(user)
    try:
        os.makedirs(FILEAGENT_RUN_DIR, mode=0o755, exist_ok=True)
        os.chmod(FILEAGENT_RUN_DIR, 0o755)
        # lexists, not isdir: for a SYMLINK to a directory os.path.isdir follows
        # it and is True, shutil.rmtree refuses to remove a symlink (and
        # ignore_errors swallowed the refusal), the second isdir is still True —
        # so the chmod/chown below followed the link and re-permissioned its
        # TARGET. A repair routine that repairs the wrong directory is worse than
        # none. Unlink anything that is not a real directory, explicitly.
        if os.path.lexists(d):
            st = os.lstat(d)
            bad = (not stat.S_ISDIR(st.st_mode) or st.st_uid != pw.pw_uid
                   or (st.st_mode & 0o077))
            if bad:
                log.warning("fileagent dir %s is not a private dir owned by %s — recreating", d, user)
                if stat.S_ISDIR(st.st_mode):
                    shutil.rmtree(d, ignore_errors=True)
                else:
                    try:
                        os.unlink(d)              # symlink, socket, plain file…
                    except OSError:
                        pass
                if os.path.lexists(d):
                    return f"cannot replace {d} (still present after repair)"
        if not os.path.lexists(d):
            os.mkdir(d, 0o700)
        # O_NOFOLLOW via the fd: never chmod/chown through a link that appeared
        # between the check above and here.
        fd = os.open(d, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fchmod(fd, 0o700)
            os.fchown(fd, pw.pw_uid, pw.pw_gid)
        finally:
            os.close(fd)
    except OSError as e:
        return f"cannot prepare {d}: {e}"
    return None


def _fs_peer_is(user, s):
    """True when the process on the other end of `s` really runs as `user`.
    SO_PEERCRED is kernel-supplied and unforgeable, so this holds even if the
    socket path itself were somehow hijacked."""
    try:
        raw = s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
        _pid, uid, _gid = struct.unpack("3i", raw)
        return uid == pwd.getpwnam(user).pw_uid
    except (OSError, KeyError, struct.error):
        return False


def _fs_reject_impostor(user, s):
    """Close a connection whose peer is not `user`, and get the bad socket out of
    the way so the next _ensure_fileagent can start a real agent."""
    log.error("SECURITY: file-agent socket for %s answered by another uid — dropping", user)
    try:
        s.close()
    except OSError:
        pass
    try:
        os.unlink(_fileagent_sock(user))
    except OSError:
        pass


def _fileagent_unit(user):
    return f"vibetop-fileagent-{_sanitize_unit(user)}.service"


def _fileagent_bin():
    return os.path.join(REPO_DIR, "apps", "everyday", "files", "fileagent.py")


def _fs_call(user, req, timeout=10.0):
    """One request/response against `user`'s agent (injector-style short
    connection: send, half-close, read to EOF). Returns a dict; {"ok": False}
    with a code on transport failure."""
    sock_path = _fileagent_sock(user)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(timeout)
        s.connect(sock_path)
        if not _fs_peer_is(user, s):
            _fs_reject_impostor(user, s)
            return {"ok": False, "error": "agent identity check failed", "code": "agent"}
        s.sendall((json.dumps(req) + "\n").encode("utf-8"))
        try:
            s.shutdown(socket.SHUT_WR)
        except OSError:
            pass
        buf = bytearray()
        while len(buf) < 8 * 1024 * 1024:
            chunk = s.recv(1 << 20)
            if not chunk:
                break
            buf.extend(chunk)
        return json.loads(bytes(buf).decode("utf-8", "replace"))
    except (OSError, ValueError) as e:
        return {"ok": False, "error": str(e), "code": "agent"}
    finally:
        try:
            s.close()
        except OSError:
            pass


def _ensure_fileagent(user):
    """Idempotently start `user`'s agent and wait for its socket. Same
    systemd-run pattern as the terminal session units (uid/gid + resource caps
    + workdir + SELinux props); --collect reaps it after its idle exit."""
    probe = _fs_call(user, {"op": "home"}, timeout=1.5)
    if probe.get("ok"):
        return True, None
    # A SILENT AGENT IS NOT A DEAD AGENT. The agent's accept loop is serial, so
    # while it is copying a large tree, zipping, or hashing a big file it cannot
    # answer this probe within 1.5s -- and the revive path below `systemctl stop`s
    # the unit, KILLING the operation in flight. Files polls the open folder every
    # 4s, and any second tab or device asks too, so a long copy was reliably
    # interrupted partway through by the app's own background traffic.
    #
    # Reproduced against a stub agent: a healthy agent busy for 3s probes as
    # {"ok": false, "code": "agent"} after exactly 1.5s -- identical to one that
    # has crashed. Ask systemd which it is instead of guessing from silence.
    if _unit_alive(_fileagent_unit(user)):
        log.info("file agent for %s is alive but busy (probe timed out) — "
                 "not restarting it", user)
        return True, None
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        return False, "no such user"
    _provision_user(user)
    err = _prepare_fileagent_dir(user)
    if err:
        return False, err
    base = (["systemd-run", "--collect", f"--uid={user}", f"--gid={pw.pw_gid}"]
            + _resource_props() + _workdir_props(pw) + _selinux_props())
    try:
        r = subprocess.run(
            base + [f"--unit={_fileagent_unit(user)}",
                    "--setenv", f"VIBETOP_FILEAGENT_IDLE={FILEAGENT_IDLE}",
                    "/usr/bin/python3", _fileagent_bin(),
                    "--sock", _fileagent_sock(user)],
            capture_output=True, text=True, timeout=30)
        # An "already exists" unit (agent mid-shutdown race) is fine — we only
        # care whether the socket answers below.
        if r.returncode != 0 and "already exists" not in (r.stderr or ""):
            return False, (r.stderr or r.stdout or "agent start failed").strip()
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if _fs_call(user, {"op": "home"}, timeout=1.0).get("ok"):
            return True, None
        time.sleep(0.1)
    # A unit that "already exists" but whose socket never answers is an agent
    # from an older build (its socket path or op set has since changed). The
    # transient unit re-runs its ORIGINAL argv on restart, so it has to be
    # stopped and recreated — the same stale-unit trap as the per-user ports.
    try:
        subprocess.run(["systemctl", "stop", _fileagent_unit(user)],
                       capture_output=True, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return False, "agent did not come up"
    try:
        subprocess.run(
            base + [f"--unit={_fileagent_unit(user)}",
                    "--setenv", f"VIBETOP_FILEAGENT_IDLE={FILEAGENT_IDLE}",
                    "/usr/bin/python3", _fileagent_bin(),
                    "--sock", _fileagent_sock(user)],
            capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError) as e:
        return False, str(e)
    deadline = time.monotonic() + 5.0
    while time.monotonic() < deadline:
        if _fs_call(user, {"op": "home"}, timeout=1.0).get("ok"):
            return True, None
        time.sleep(0.1)
    return False, "agent did not come up"


def _fs_connect(user, header):
    """Open a connection to `user`'s agent and send the JSON header line.
    Returns the socket (caller owns it) or None."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        s.settimeout(30)
        s.connect(_fileagent_sock(user))
        if not _fs_peer_is(user, s):
            _fs_reject_impostor(user, s)
            return None
        s.sendall((json.dumps(header) + "\n").encode("utf-8"))
        return s
    except OSError:
        try:
            s.close()
        except OSError:
            pass
        return None


def _fs_read_header(s):
    """Read the agent's one-line JSON header off a streaming connection."""
    buf = bytearray()
    while b"\n" not in buf and len(buf) < 65536:
        chunk = s.recv(4096)
        if not chunk:
            break
        buf.extend(chunk)
    nl = buf.find(b"\n")
    head = bytes(buf if nl < 0 else buf[:nl])
    rest = b"" if nl < 0 else bytes(buf[nl + 1:])
    try:
        return json.loads(head.decode("utf-8", "replace")), rest
    except ValueError:
        return {"ok": False, "error": "bad agent header", "code": "agent"}, b""


# ---- Per-user Browser + X11 (xpra displays, Phase 3c) ----------------------
# Each user gets their OWN Browser xpra (Chromium desktop) and X11 xpra (bare
# desktop for GUI apps), run AS them via systemd-run, on per-user displays+ports
# from their slot. nginx routes /browser/ and /x11-display/ to the user's port via
# authcheck (X-App-Port). Display numbers avoid the legacy shared :98/:99.
# xpra X DISPLAY numbers are a SEPARATE namespace from TCP ports (no overlap with
# the port blocks). Browser displays start at 200, X11 at 340 — a 140-slot gap, so
# the two display bands stay disjoint up to ~140 concurrent users (well past any
# real host; the TCP ports, the reachable collision, are fully block-isolated).
BROWSER_DISP_BASE = _port_env("BROWSER_DISP_BASE", 200)
X11_DISP_BASE = _port_env("X11_DISP_BASE", 340)


def _user_xpra_display(user, kind):
    base = BROWSER_DISP_BASE if kind == "browser" else X11_DISP_BASE
    return base + _user_slot(user)


def _user_xpra_port(user, kind):
    # The xpra HTML5 port lives in the user's own per-user block (like their
    # terminals), so it can never collide with another user's ports.
    off = USER_BROWSER_XPRA_OFFSET if kind == "browser" else USER_X11_XPRA_OFFSET
    return _user_block_port(user, off)


def _xpra_unit(user, kind):
    tag = "ubrowser" if kind == "browser" else "ux11"
    return f"vibetop-{tag}-{_sanitize_unit(user)}.service"


def _start_user_xpra(user, kind):
    """Ensure the user's `kind` (browser|x11) xpra display is running; return
    (ok, port_or_error). Launched AS the user; snap Chromium (browser) lives in
    their own ~/snap profile."""
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        return False, f"unknown user {user}"
    disp, port = _user_xpra_display(user, kind), _user_xpra_port(user, kind)
    unit = _xpra_unit(user, kind)
    try:
        st = subprocess.run(["systemctl", "is-active", unit],
                            capture_output=True, text=True, timeout=10)
        if st.stdout.strip() == "active":
            # Active AND actually listening on the EXPECTED port → reuse it. But an
            # active unit can be bound to a STALE port: its port is baked into the
            # transient unit's ExecStart at creation, so after a port-scheme change
            # (or a wedged xpra) the unit stays "active" on the OLD port while nginx
            # routes to the new one → every /browser//x11-display/ request 502s.
            # Verify the expected port answers; if not, tear the unit down and fall
            # through to recreate it on the correct port (self-heals the migration).
            if _wait_tcp(port, 3):
                return True, port
            # DO NOT TEAR DOWN A UNIT THAT IS STILL STARTING. `systemctl is-active`
            # reports "active" the moment systemd ACCEPTS a transient unit, but a
            # real cold xpra (Xorg + WM + Chromium) takes ~9s to bind here — so
            # this 3s probe always times out on a genuinely young unit, and the
            # teardown below then kills a start that was going to succeed.
            #
            # Measured, not assumed: this warning fired 3 times in 86 days of log,
            # and the one destructive occurrence (2026-08-19) came seconds after a
            # MANUAL `systemctl restart vibetop-ubrowser-junjie` — two authcheck
            # threads both blew the 3s probe and both stopped a healthy starting
            # unit. It self-healed in one cycle. (It is NOT the cause of the
            # two-device Browser "loading loop": that was documented 2026-06-28
            # against the legacy shared unit, three weeks before this branch
            # existed.) The self-heal this was written for targets a unit left on a
            # stale port by a port-scheme change — always an OLD unit, never a
            # young one — so age separates the two cases exactly.
            if _unit_age(unit) < XPRA_YOUNG_SEC:
                log.info("xpra %s for %s not listening on :%d yet, but its unit is "
                         "only %.0fs old — waiting instead of recreating",
                         kind, user, port, _unit_age(unit))
                if _wait_tcp(port, 20, unit=unit):
                    return True, port
                return True, port          # still starting; the client retries
            log.warning("xpra %s for %s is active but not listening on :%d "
                        "(stale/wrong port) — recreating", kind, user, port)
            subprocess.run(["systemctl", "stop", unit], capture_output=True, text=True)
            subprocess.run(["systemctl", "reset-failed", unit], capture_output=True, text=True)
    except (OSError, subprocess.SubprocessError):
        pass
    _provision_user(user)               # linger -> /run/user/<uid> for snap + xpra
    helper = _term_helper("xpra-app.sh")
    setenvs = ["--setenv", f"HOME={pw.pw_dir}",
               "--setenv", f"XDG_RUNTIME_DIR=/run/user/{pw.pw_uid}",
               "--setenv", "XPRA_PING_TIMEOUT=45"]
    r = subprocess.run(
        ["systemd-run", "--collect", f"--uid={user}", f"--gid={pw.pw_gid}"]
        + _resource_props() + _workdir_props(pw) + [f"--unit={unit}"] + setenvs +
        [helper, kind, str(disp), str(port)],
        capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        return False, (r.stderr or r.stdout or "xpra start failed").strip()
    # xpra (Xorg + WM + child) is slower to bind, hence the long wait — but a unit
    # that has already died must not cost the full 20s on a path nginx runs for
    # EVERY /browser/ asset. `unit=` ends the wait as soon as it is gone.
    #
    # Deliberately still reports success on a timeout, unlike the terminal path
    # above: xpra legitimately exceeds 20s on a cold or loaded host, and the
    # client's retry does get there. The warning is so a genuinely dead display
    # leaves a trace instead of only a 502.
    if not _wait_tcp(port, timeout=20, unit=unit):
        log.warning("xpra %s for %s did not bind port %s within 20s (unit %s) — "
                    "serving anyway; a 502 here means it never came up",
                    kind, user, port, _unit_alive(unit) and "still starting" or "DEAD")
    return True, port


def _stop_user_xpra(user, kind):
    try:
        subprocess.run(["systemctl", "stop", _xpra_unit(user, kind)],
                       capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        pass


# ---- Per-user private D-Bus bus for X11 GUI apps (evince/eog/…) --------------
# GNOME/GTK apps launched onto the X11 display try to activate org.freedesktop.
# portal.Desktop / at-spi over the SESSION bus; in this sessionless desktop that
# activation has nothing to answer and blocks ~25s per app ("evince opens really
# slowly / the launcher reacts long after the terminal command"). The fix: give
# them a PRIVATE session bus whose config has NO <servicedir>, so the activation
# request fails instantly instead of timing out — ~0.2s startup. Snap apps
# (Firefox/Chromium) keep the REAL user bus (confinement needs it; they don't hang
# on the portal). This restores the single-user optimization the multi-user
# conversion dropped, now per-user. The private dbus-daemon is the "thing pinned in
# the background" — started on demand per user, like the xpra displays.
X11_DBUS_CONF = os.environ.get("X11_DBUS_CONF", "/etc/vibetop/x11-dbus.conf")


def _is_snap_launch(prog):
    """True for a snap-packaged GUI (needs the REAL user session bus; doesn't hang
    on the portal). Everything else (GNOME/GTK/X apps) gets the private bus."""
    if not prog:
        return False
    return prog.startswith("/snap/") or os.path.exists("/snap/bin/" + os.path.basename(prog))


# Chromium is snap-packaged on Ubuntu but an ordinary RPM on RHEL/Fedora, where
# snap does not exist at all. Resolve BOTH the binary and its profile directory
# in one place: the profile path is not cosmetic — /api/browser/open must reuse
# the exact --user-data-dir the xpra session's Chromium was started with, or the
# URL opens in a different instance (or silently nowhere).
_CHROMIUM_CANDIDATES = ("/snap/bin/chromium", "/usr/bin/chromium",
                        "/usr/bin/chromium-browser", "/usr/bin/chrome")


def _chromium_for_user(user):
    """(binary, profile_dir) for this user's Browser Chromium, or (None, None).

    Snap keeps its profile under ~/snap/chromium/common (snap confinement can't
    write elsewhere); a distro Chromium has no such restriction, so it gets a
    profile under ~/.config/vibetop to keep the two from colliding on a host
    that somehow has both."""
    home = _user_home(user)
    binary = next((c for c in _CHROMIUM_CANDIDATES if os.access(c, os.X_OK)), None)
    if binary is None:
        return None, None
    if binary.startswith("/snap/"):
        return binary, os.path.join(home, "snap", "chromium", "common", "xpra-profile")
    return binary, os.path.join(home, ".config", "vibetop", "chromium-profile")


def _browser_url_command(uid, disp, chrome, profile, url, settle=0):
    """Wait for the Browser's main Chromium window before forwarding a URL.

    xpra binds its HTTP port before browser-loop.sh has finished launching
    Chromium. A second Chromium invocation during that gap can take the profile
    lock first, then exit when the loop starts; the URL is lost. The window is a
    useful readiness signal because Chromium's singleton is already listening
    by the time it maps one. Run this wait in the short-lived su child, not in
    the manager's HTTP handler.
    """
    env = (f"DISPLAY=:{disp} "
           f"DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/{uid}/bus")
    # `settle`: a re-delivery after the Browser was told to restart must not hand
    # the URL to the instance that is on its way out (its window is still mapped
    # for a moment). browser-loop.sh sleeps 2s before respawning, so 3s is past
    # the old window and before the new one.
    pre = f"sleep {int(settle)}; " if settle else ""
    return (pre + "i=0; while [ \"$i\" -lt 120 ]; do "
            f"if {env} xdotool search --onlyvisible --class '[Cc]hrom(e|ium)' "
            ">/dev/null 2>&1; then "
            f'exec env {env} {chrome} --user-data-dir={profile} "{url}"; '
            "fi; sleep 0.25; i=$((i+1)); done; exit 75")


def _x11dbus_unit(user):
    return f"vibetop-ux11dbus-{_sanitize_unit(user)}.service"


X11DBUS_DIR = "/run/vibetop/x11bus"

# How long a failed private-bus start is remembered, so it cannot re-tax every
# terminal start. Long enough that a persistently broken bus is free, short
# enough that a fix (a redeploy, a repaired dir) takes effect without a restart.
X11_DBUS_FAIL_TTL = _port_env("X11_DBUS_FAIL_TTL", 300)


def _x11dbus_socket(uid):
    """Where the per-user private X11 bus socket lives.

    NOT /run/user/<uid>: that tree is labelled user_tmp_t, and dbus-daemon runs
    as system_dbusd_t, which SELinux does not allow to create a sock_file there:
        avc: denied { create } comm="dbus-daemon" name="vibetop-x11-bus"
             scontext=system_dbusd_t tcontext=user_tmp_t tclass=sock_file
    The daemon then exits with 'Failed to bind socket ... Permission denied',
    the bus is silently absent, and GNOME/GTK apps fall back to the real bus —
    bringing back the ~25-40s xdg-desktop-portal hang with nothing in the logs.
    (Relabelling only the CONFIG file fixed an earlier { open } denial and merely
    exposed this one a step later.)

    /run/vibetop/x11bus is ours, so we can create it once with a label dbus is
    allowed to write, and it survives being a per-user path via the filename.

    The socket sits one level down, in a per-user directory. dbus-daemon runs AS
    the user (systemd-run --uid), so it must CREATE the sock_file — which needs
    WRITE on the containing directory, not merely traverse. The flat layout put
    the socket straight into a 0755 root-owned dir, so every bind died with
    'Failed to bind socket ... Permission denied' on ordinary DAC, long before
    SELinux was reached. Sticky-1777 would fix the bind and reintroduce the
    /tmp socket-squatting break documented for the file agent (another user
    pre-binds your path and serves your session bus), so this mirrors the fix
    used there: a root-owned base dir holding one 0700 dir per user, owned by
    that user."""
    return f"{_x11dbus_user_dir(uid)}/bus"


def _x11dbus_user_dir(uid):
    return f"{X11DBUS_DIR}/{uid}"


def _ensure_x11dbus_dir(uid=None, gid=None):
    """Create the shared socket directory with a dbus-writable SELinux label,
    plus this user's own 0700 subdirectory (owned by them) to bind inside."""
    try:
        os.makedirs(X11DBUS_DIR, mode=0o755, exist_ok=True)
        os.chmod(X11DBUS_DIR, 0o755)
    except OSError as e:
        log.warning("x11 private dbus: cannot create %s: %s", X11DBUS_DIR, e)
        return False
    if uid is not None:
        d = _x11dbus_user_dir(uid)
        try:
            # A host upgraded from the flat layout has the OLD socket sitting at
            # exactly this path as a sock_file. makedirs would then fail forever
            # (FileExistsError on a non-directory) and the bus would stay broken
            # across every restart. The old socket is dead by definition — the
            # daemon that owned it is gone — so clear it.
            if os.path.exists(d) and not os.path.isdir(d):
                os.unlink(d)
            os.makedirs(d, mode=0o700, exist_ok=True)
            os.chmod(d, 0o700)
            if os.geteuid() == 0:
                os.chown(d, int(uid), int(gid if gid is not None else -1))
        except OSError as e:
            log.warning("x11 private dbus: cannot create %s: %s", d, e)
            return False
        if shutil.which("chcon") and os.path.isdir("/run/dbus"):
            subprocess.run(["chcon", "--reference=/run/dbus", d],
                           capture_output=True, text=True)
    # Give it the label dbus uses for its own runtime sockets, so system_dbusd_t
    # may create one here. No-op where SELinux isn't in use.
    if shutil.which("chcon") and os.path.isdir("/run/dbus"):
        subprocess.run(["chcon", "--reference=/run/dbus", X11DBUS_DIR],
                       capture_output=True, text=True)
    return True


def _ensure_user_x11_dbus(user, uid, gid):
    """Ensure the user's private, activation-free D-Bus session bus is running and
    return its socket path — or None if it can't be started (caller then falls back
    to the real user bus, i.e. the slow-but-works path).

    NEVER let a broken bus tax the hot path. Starting a terminal calls this, and
    a failing daemon (systemd-run returns 0, the daemon then dies) used to be
    paid for with the FULL socket wait on EVERY new tab — a dead 3s before the
    shell's own units were even launched, which is what made "+ tab" feel slow.
    A failure is now remembered for X11_DBUS_FAIL_TTL so it costs that once."""
    if _recent_failure("x11dbus:" + user):
        return None
    _ensure_x11dbus_dir(uid, gid)
    sock = _x11dbus_socket(uid)
    unit = _x11dbus_unit(user)
    try:
        st = subprocess.run(["systemctl", "is-active", unit],
                            capture_output=True, text=True, timeout=10)
        if st.stdout.strip() == "active" and os.path.exists(sock):
            return sock
    except (OSError, subprocess.SubprocessError):
        pass
    if not os.path.exists(X11_DBUS_CONF):
        return None                      # config not deployed (e.g. --no-browser) -> real bus
    _provision_user(user)                # linger -> /run/user/<uid> exists
    # dbus-daemon (1.16) IGNORES --address when --config-file is given: it requires a
    # <listen> element INSIDE the config ("Configuration file needs one or more
    # <listen> elements"). The socket path is per-user, so render a per-user config =
    # the shared policy template with <listen> injected, and point --config-file at it
    # (no --address). Ephemeral, co-located with the socket in the tmpfs runtime dir.
    try:
        tpl = open(X11_DBUS_CONF, "r", encoding="utf-8").read()
    except OSError as e:
        log.warning("x11 private dbus: cannot read %s: %s", X11_DBUS_CONF, e)
        return None
    if "<busconfig>" not in tpl:
        log.warning("x11 private dbus: %s missing <busconfig>", X11_DBUS_CONF)
        return None
    per_user_conf = f"/run/user/{uid}/vibetop-x11-dbus.conf"
    rendered = tpl.replace("<busconfig>",
                           f"<busconfig>\n  <listen>unix:path={sock}</listen>", 1)
    try:
        with open(per_user_conf, "w", encoding="utf-8") as f:
            f.write(rendered)
        os.chmod(per_user_conf, 0o644)   # root-written into the user's 0700 dir; user must read it
    except OSError as e:
        log.warning("x11 private dbus: cannot write %s: %s", per_user_conf, e)
        return None
    # SELinux: /run/user/<uid> is labelled user_tmp_t, and dbus-daemon runs as
    # system_dbusd_t, which may not open a file with that label:
    #   avc: denied { open } comm="dbus-daemon" path=".../vibetop-x11-dbus.conf"
    #        scontext=system_dbusd_t tcontext=user_tmp_t
    # The unit then dies and the private activation-free bus is silently absent —
    # so GNOME/GTK apps fall back to the real bus and the ~25-40s
    # xdg-desktop-portal hang returns, with nothing in the logs to explain why.
    # Relabel to match dbus's own config so it can read it. DAC is already fine
    # (root:root 0644); this is purely the MAC label.
    if shutil.which("chcon"):
        subprocess.run(["chcon", "--reference=/etc/dbus-1/system.conf", per_user_conf],
                       capture_output=True, text=True)
    # We reach here only when the unit isn't healthy (not active, or active but the
    # socket is gone — a stale/broken daemon holding the name). systemd-run can't reuse
    # the name of an ACTIVE unit and reset-failed only clears FAILED ones, so stop first
    # (covers the orphaned-daemon case), then reset-failed (covers the failed-config case).
    subprocess.run(["systemctl", "stop", unit], capture_output=True, text=True)
    subprocess.run(["systemctl", "reset-failed", unit], capture_output=True, text=True)
    try:
        r = subprocess.run(
            ["systemd-run", "--collect", f"--uid={user}", f"--gid={gid}", f"--unit={unit}",
             "--setenv", f"XDG_RUNTIME_DIR=/run/user/{uid}",
             "/usr/bin/dbus-daemon", "--nofork", "--nopidfile",
             f"--config-file={per_user_conf}"],
            capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError) as e:
        log.warning("x11 private dbus start failed for %s: %s", user, e)
        _note_failure("x11dbus:" + user, X11_DBUS_FAIL_TTL)
        return None
    if r.returncode != 0:
        log.warning("x11 private dbus rc=%s for %s: %s", r.returncode, user,
                    (r.stderr or r.stdout or "").strip()[:200])
        _note_failure("x11dbus:" + user, X11_DBUS_FAIL_TTL)
        return None
    # Wait for the socket (~0-1s) — but STOP the moment the unit is gone. A
    # dbus-daemon that cannot bind exits in milliseconds, so polling a path that
    # will never exist for the full window is pure dead time on the terminal-start
    # path. systemd has already reaped it; ask, rather than sleep out the clock.
    for i in range(30):
        if os.path.exists(sock):
            return sock
        if i and i % 3 == 0 and not _unit_alive(unit):
            break
        time.sleep(0.1)
    if os.path.exists(sock):
        return sock
    log.warning("x11 private dbus for %s never bound %s — falling back to the real "
                "user bus (GUI apps from a terminal may hang on portal activation)",
                user, sock)
    _note_failure("x11dbus:" + user, X11_DBUS_FAIL_TTL)
    return None


XPRA_YOUNG_SEC = 40.0   # a cold xpra binds in ~9s here; well clear of it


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


# System-status readers (CPU/MEM/GPU/disk/net/processes) live in system_status.py
# and are reached via system_status.get_system_status(); the per-poll CPU/RAPL/
# disk/process snapshot globals moved there with them.

# ---- wall power --------------------------------------------------------------
# The one system-status number that comes off the NETWORK: a smart plug the
# machine is plugged into, reporting the whole box's draw (VIBETOP_POWER_PLUG,
# see system_status.read_wall_power). Everything about how it is driven follows
# from that single difference.
#
# The plug updates its own measurement at 1Hz (measured: successive readings
# change on a 1.00s cadence, and it served 10.8 req/s with a 39ms median and no
# errors — it is an ESP32-class board, not the fragile thing "limited memory"
# suggested). So 1s is the floor worth asking for: anything faster returns the
# same number twice, and anything slower throws readings away. This is a CEILING
# on the rate, not a schedule — the memo only refreshes when something asks, so
# the real cadence is set by the watcher (the Monitor's 2s tick, the desktop
# heartbeat's 5s) and drops to zero when nobody is looking.
WALL_POWER_FRESH = 1.0
# A failed sample is retried after this, instead of the memo's 30s default. That
# default is sized for producers where retrying hard costs more than staleness;
# here the producer is a 40ms request on a Wi-Fi device, and a 30s penalty for
# one dropped packet would blank the row for fifteen Monitor frames.
WALL_POWER_RETRY = 3.0
# How old a reading may be before it is withheld entirely. _bg_cached serves its
# last value however old it is — right for a disk sweep, wrong for a live
# wattage. Ten seconds is ~2 heartbeats or 5 Monitor frames: long enough that a
# closed-then-reopened Monitor or a single retry does not blink the row, short
# enough that a plug which went quiet stops being drawn as though it were live.
# How long PAST the freshness a caller asked for we keep serving its last
# reading before calling it unknown. A fixed cutoff cannot work now that
# callers ask for different rates: at 10s absolute, a consumer refreshing every
# 60s would have a valid reading for 10 of every 60 seconds and show "--" for
# the other 50. The honest rule is "one missed refresh, plus a little", which
# scales with whatever that caller asked for.
WALL_POWER_GRACE = 10.0


def _wall_max_age(fresh):
    return fresh + WALL_POWER_GRACE

# How fresh the WALL figure has to be for a consumer that is not the Monitor.
#
# The memo refreshes whenever a caller finds the value older than the freshness
# IT asks for, so the fastest caller sets the plug's rate. The taskbar's stats
# strip rides the desktop heartbeat every 5s and shows a rounded wattage — it
# has no use for a sub-second reading, but at WALL_POWER_FRESH every heartbeat
# was older than 1s and so fetched. With two desktops open that was 24 requests
# a minute to the plug, and it scaled with the number of devices.
#
# Asking for 60s makes the strip cost at most one fetch per MINUTE no matter how
# many devices are watching, while the Monitor's own poll still gets 1s.
#
# 60s is safe because of what the plug keeps: every reply carries the last three
# per-minute means, of which two are complete (measured: `by_minute` has 3
# entries covering 120s back from `minute_ts`). So a once-a-minute poll still
# reconstructs every completed minute — twice over — and the history has no hole
# in it. What is lost is the 1Hz detail between polls, which nobody is watching.
#
# The visible cost: the taskbar's wattage now updates once a minute rather than
# every five seconds.
WALL_POWER_STRIP_FRESH = 60.0


# The chart's own window: 60 slots of 2s = the last two minutes, matching the
# Monitor's tick so the wall line and the CPU/GPU lines cover the same span.
WALL_SERIES_STEP = 2
WALL_SERIES_SLOTS = 60
# Raw seconds retained. Longer than the window by more than the plug's 3-minute
# buffer, so a repair that arrives late still has somewhere to land.
WALL_HISTORY_SPAN = WALL_SERIES_STEP * WALL_SERIES_SLOTS + 300

_wall_lock = threading.Lock()
_wall_hist = {}          # device-second -> watts
_wall_recon = set()      # which of those were reconstructed, not measured
_wall_anchor = None      # (device_at, host_fetched) of the newest sample
_wall_plug = ""          # the plug every one of the above belongs to ("" = none)


def _wall_retarget(plug):
    """Point the history at `plug`, discarding it if that is a different device.

    Watts from one socket say nothing about another, so the chart cannot carry
    across a change of address — and the history is keyed by the DEVICE's clock,
    which the next plug has no reason to share. Keeping the plug beside the data
    rather than clearing on write also covers the paths the Config app never
    sees: a hand-edited file, a changed env var, a restart."""
    global _wall_plug, _wall_anchor
    plug = plug or ""                      # None and "" are both "no plug"
    with _wall_lock:
        if plug == _wall_plug:
            return
        _wall_hist.clear()
        _wall_recon.clear()
        _wall_anchor = None
        _wall_plug = plug
    with _bg_lock:
        _bg.pop("wall_power", None)        # drop the last reading of the old plug


def _wall_note(sample, plug=None):
    """Record one sample on the DEVICE's timeline, and repair what a gap ate.

    Placement uses the plug's clock, never ours. The reading crosses a network,
    so the moment it arrives is not the moment it was measured — and after an
    outage the difference is not jitter but minutes.

    The repair is the reason for fetching a buffer rather than an instant: the
    plug kept measuring while we could not reach it, and holds three minutes of
    completed per-minute means. Those fill ONLY seconds we have nothing for.
    A bucket is quantised to ~7.15W and averages a whole minute, so letting one
    overwrite a real spot reading would trade measurement for reconstruction —
    the fill is `if t not in _wall_hist` precisely so it cannot.
    """
    if not isinstance(sample, dict):
        return sample
    at = sample.get("at")
    if not isinstance(at, int):
        return sample
    with _wall_lock:
        global _wall_anchor
        if (plug or "") != _wall_plug:
            # In flight when the address changed: this reading is from a socket
            # we are no longer showing, and belongs in nobody's chart.
            return sample
        _wall_hist[at] = sample.get("w")
        _wall_recon.discard(at)          # a measured second outranks a repaired one
        if _wall_anchor is None or at >= _wall_anchor[0]:
            _wall_anchor = (at, sample.get("fetched") or time.time())
        mts, bm = sample.get("minute_ts"), sample.get("by_minute") or []
        if isinstance(mts, int):
            # by_minute[0] (the minute in progress) was already dropped by the
            # collector, so bucket i here starts at minute_ts - i*60.
            for i, wv in enumerate(bm, start=1):
                if wv is None:
                    continue
                start = mts - i * 60
                for t in range(start, start + 60):
                    if t not in _wall_hist:
                        _wall_hist[t] = wv
                        _wall_recon.add(t)
        cutoff = at - WALL_HISTORY_SPAN
        for t in [t for t in _wall_hist if t < cutoff]:
            del _wall_hist[t]
            _wall_recon.discard(t)
    return sample


def _wall_now_dev():
    """Where 'now' sits on the DEVICE's timeline.

    Anchored on the last device timestamp and advanced by elapsed host time.
    Our clock is only ever asked for a DURATION here, never for a position —
    that way a plug whose clock is off still has its samples placed
    self-consistently, and the window keeps scrolling while it is unreachable
    so an outage grows a visible gap instead of freezing the chart."""
    if _wall_anchor is None:
        return None
    at, fetched = _wall_anchor
    return int(at + max(0.0, time.time() - fetched))


def _wall_series():
    """The last WALL_SERIES_SLOTS slots as {t0, step, w[]}, w[i] None where
    nothing is known. Resampled server-side because only the manager knows the
    device's clock; a client stamping on arrival would misplace every point."""
    with _wall_lock:
        if not _wall_hist:
            return None
        now_dev = _wall_now_dev() or max(_wall_hist)
        step, slots = WALL_SERIES_STEP, WALL_SERIES_SLOTS
        t_end = (now_dev // step) * step
        t0 = t_end - (slots - 1) * step
        vals = []
        for k in range(slots):
            lo = t0 + k * step
            xs = [_wall_hist[t] for t in range(lo, lo + step)
                  if t in _wall_hist and _wall_hist[t] is not None]
            vals.append(round(sum(xs) / len(xs), 1) if xs else None)
    return {"t0": t0, "step": step, "w": vals}


def _wall_power_sample(fresh=WALL_POWER_FRESH):
    """Wall sample with measurement/fetch timestamps, or None when unconfigured,
    no sample has landed yet, or the last one has gone stale.

    `fresh` is how old a reading may be before THIS caller wants a new one.
    The memo is shared, so the most demanding caller sets the plug's actual
    rate — which is the point: the Monitor gets 1s, everything else settles for
    less and costs the device nothing extra."""
    plug = _cached("power_plug", 5.0, _read_power_plug)
    # Before the endpoint check, so CLEARING the setting empties the chart too
    # rather than leaving the last plug's two minutes frozen on screen.
    _wall_retarget(plug)
    if not system_status.wall_power_endpoint(plug):
        return None
    sample, have = _bg_cached("wall_power", fresh,
                              lambda: _wall_note(system_status.read_wall_power(plug), plug),
                              retry_after=WALL_POWER_RETRY)
    if not have or not isinstance(sample, dict):
        return None
    # Liveness is judged on OUR clock ("are we still hearing from it"), never on
    # the device's. A plug with a wrong clock must not be able to declare itself
    # permanently fresh — or permanently stale.
    if time.time() - sample.get("fetched", 0.0) > _wall_max_age(fresh):
        return None
    return sample


def _wall_power_w(fresh=WALL_POWER_FRESH):
    sample = _wall_power_sample(fresh)
    return sample.get("w") if sample is not None else None


# ---- plan-usage history -------------------------------------------------------
# The usage strips show the latest reading; usage_history.py keeps the readings
# and works out the pace ("at this rate, full 1h 20m before the reset"). Readings
# are recorded as a side effect of the heartbeat that already produced them --
# nothing here fetches anything.
#
# WHOSE HISTORY: Codex and Antigravity are the requesting user's own accounts.
# Claude usage is the OPERATOR's (the proxy captures one account, admin-gated
# everywhere), so it is filed under OPERATOR whichever admin's heartbeat saw it.
USAGE_HISTORY_DIR = os.environ.get("USAGE_HISTORY_DIR") or "/var/lib/vibetop/usage-history"
_usage_hist = usage_history.History(USAGE_HISTORY_DIR)


def _usage_owner(provider, user=None):
    return OPERATOR if provider == "claude" else (user or _ctx_user())


def _usage_pace(provider, payload, user=None, now=None):
    """Record `payload` and return {"session": pace|None, "weekly": pace|None}
    for it, or None when there is nothing to say (off, stale, no reading)."""
    if not isinstance(payload, dict) or not payload.get("enabled") or not payload.get("updated"):
        return None
    owner = _usage_owner(provider, user)
    now = time.time() if now is None else now
    try:
        _usage_hist.note(owner, provider, payload, now)
        if payload.get("stale"):
            return None
        out = {}
        rows = None
        for key in ("session", "weekly"):
            w = payload.get(key)
            if not isinstance(w, dict) or w.get("pct") is None or not w.get("reset"):
                continue
            if rows is None:
                rows = _usage_hist.rows(owner, provider, now - usage_history.WEEKLY_LEN - 86400)
            got = usage_history.pace(rows, key, w["pct"], w["reset"], now,
                                     usage_history.window_len(payload, key))
            if got:
                out[key] = got
        return out or None
    except Exception as e:          # a chart must never take the heartbeat down
        log.warning("usage history (%s): %s", provider, e)
        return None


def _usage_fold(resp, provider, payload, user=None):
    """Put a strip payload on the heartbeat, with its pace attached."""
    got = _usage_pace(provider, payload, user)
    if got:
        payload = dict(payload, pace=got)
    resp[provider] = payload


# ---- system-metrics history --------------------------------------------------
# Seven days of the Monitor's numbers in a fixed ~930KB ring (metrics_history.py).
#
# The sampling is piggyback-first, which is the same shape as the wall-power
# memo and for the same reason: work nobody asked for should not happen. Every
# status collection a request already paid for is folded into the open bucket,
# so while ANYONE is watching the recorder costs nothing at all. Only when a
# bucket would otherwise close empty does the ticker collect one itself — and
# then it skips the top-process scan, which is 90% of the collector's cost
# (11.3ms vs 1.3ms, measured) and the one part not worth keeping a week of.
METRICS_FILE = os.environ.get("METRICS_HISTORY_FILE") or "/var/lib/vibetop/metrics.ring"
METRICS_STEP = metrics_history.TIERS[0][1]      # the fine tier's 2s bucket

# How often we sample WHEN NOBODY IS WATCHING, and how long after the last
# request we still count as watched.
#
# The first version sampled every bucket regardless, and that quietly undid the
# thing the wall-power memo was built for. _wall_power_w() refreshes on demand,
# so with nobody looking it cost nothing — until this loop became a caller that
# never stops. Measured on an idle host: 11 connections to the plug in 20s, and
# the manager burning 1.30% of a core, of which the collection itself is 0.07%.
# Nearly all of it was a thread plus an HTTP round-trip to a small board on the
# LAN, twice a second, forever, for a chart nobody had open.
#
# 60s matches the coarse tier exactly: one sample per 60s bucket, which is the
# resolution a 7-day view reads anyway, so nothing a week-old chart can show is
# lost. It also matches what the plug itself keeps (two complete per-minute
# means per reply), so the wall figure has no hole either.
METRICS_IDLE_STEP = 60.0
METRICS_WATCH_GRACE = 15.0     # > the desktop heartbeat's 5s, with slack
# A GPU reading and a plug reading only describe the same instant if the plug
# answers promptly. The plug itself updates at 1Hz, so a longer round trip is
# too imprecise to pair with the just-collected GPU sensor value.
METRICS_POWER_PAIR_MAX_DELAY = 1.0

_hist_lock = threading.Lock()
_hist = None                                    # metrics_history.History, or None
_hist_demand = 0.0             # monotonic of the last REQUEST-path sample
_hist_self_at = 0.0            # monotonic of our last self-sample


def _hist_open():
    global _hist
    with _hist_lock:
        if _hist is None:
            try:
                _hist = metrics_history.History(METRICS_FILE)
            except Exception as e:
                log.warning("metrics history unavailable: %s", e)
                _hist = False                   # tried and failed; don't retry per poll
        return _hist or None


def _hist_saw_monitor():
    """Someone has the Monitor open — that page, and only that page, needs 2s
    resolution.

    Marked from the /api/system/status ROUTE rather than from _hist_note,
    because the collector is also driven by the desktop heartbeat to fill the
    taskbar's stats strip every 5s. Treating that as demand kept the recorder —
    and through it the smart plug — running at the full 2s rate whenever any
    desktop was open with the toggle on, which is most of the time. A 5s strip
    does not need 2s samples; its own collection still feeds the ring for free."""
    global _hist_demand
    _hist_demand = time.monotonic()


def _hist_note(st, sampled_at=None):
    """Fold a status payload into the open bucket. Never marks demand: every
    caller of the collector lands here, including our own idle sample."""
    h = _hist_open()
    if h is None or not isinstance(st, dict) or "error" in st:
        return
    with _hist_lock:
        try:
            h.note(st, time.time() if sampled_at is None else sampled_at)
        except Exception as e:
            log.warning("metrics history note failed: %s", e)


def _hist_watched(now=None):
    """Is the Monitor open right now?

    True while its own /api/system/status polls are still arriving. Nothing
    else asks for 2s resolution, so when they stop there is nobody to show a
    2s-resolution chart to."""
    return (now or time.monotonic()) - _hist_demand <= METRICS_WATCH_GRACE


def _hist_wall_power_w():
    """Read the plug for a background metrics point, without a cached wattage.

    The taskbar intentionally accepts a reading up to 60s old. Reusing that
    number beside a GPU sensor read *now* creates impossible power pairs in the
    history. This runs only on the recorder thread, at most once per idle minute
    (or to fill a missed watched bucket), never on a request thread.
    """
    plug = _cached("power_plug", 5.0, _read_power_plug)
    _wall_retarget(plug)
    if not system_status.wall_power_endpoint(plug):
        return None
    started = time.monotonic()
    try:
        sample = system_status.read_wall_power(
            plug, timeout=METRICS_POWER_PAIR_MAX_DELAY)
    except Exception:
        return None
    if not isinstance(sample, dict):
        return None
    # Even a server that ignores our timeout must not turn a late answer into
    # a purportedly simultaneous GPU/wall point. It can still repair the plug's
    # own clock-based series.
    _wall_note(sample, plug)
    if time.monotonic() - started > METRICS_POWER_PAIR_MAX_DELAY:
        return None
    with _wall_lock:
        if plug != _wall_plug:
            return None
    return sample.get("w")


# Where in a bucket the ticker wakes, as a fraction of it. LATE on purpose: by
# then a watcher's poll has almost certainly already landed in this bucket, so
# the piggyback saving survives — but we are still INSIDE the bucket, so the
# sample we take belongs to it.
METRICS_WAKE = 0.85


def _hist_next_wake(now, step=None, frac=METRICS_WAKE):
    """The next wake instant, computed from the WALL CLOCK every time.

    A free-running `sleep(step)` drifts: each pass costs a little more than the
    sleep, so the sample walks forward through the bucket and, once it crosses a
    boundary, one bucket gets two samples and the next gets none. Measured on
    z20 that plateaued at ~40 of 60 slots — a chart of spikes rather than a
    line. Re-deriving the wake from the clock cannot accumulate error."""
    step = step or METRICS_STEP
    t = (now // step) * step + step * frac
    return t if t > now else t + step


def _hist_loop():
    """Close each bucket, sampling ourselves only if nobody else filled it."""
    while True:
        now = time.time()
        time.sleep(max(0.01, _hist_next_wake(now) - now))
        h = _hist_open()
        if h is None:
            continue
        try:
            global _hist_self_at
            mono = time.monotonic()
            bucket = int(time.time()) // METRICS_STEP * METRICS_STEP
            with _hist_lock:
                covered = h.pending(bucket)
            # Watched: fill only the buckets a poller missed, which is normally
            # none. Unwatched: nobody needs 2s resolution, so drop to a cadence
            # that still describes the hours but stops paying per bucket — and
            # stops driving the smart plug, which is most of the cost.
            due = (not covered) if _hist_watched(mono) \
                else (mono - _hist_self_at >= METRICS_IDLE_STEP)
            if due:
                _hist_self_at = mono
                st = system_status.get_system_status([], _cached, want_procs=False)
                sampled_at = time.time()
                wall = _hist_wall_power_w()
                if wall is not None:
                    st["wall_power_w"] = wall
                _hist_note(st, sampled_at)
            # The flush stays on the fine cadence whatever the sampling rate:
            # it is arithmetic on an empty dict when there is nothing to write,
            # and it keeps a newly-opened Monitor from waiting for its data.
            with _hist_lock:
                h.tick(time.time())
        except Exception as e:
            log.warning("metrics history tick failed: %s", e)


class _MultipartError(Exception):
    pass


def _safe_user_dir(path, user):
    """Return `path` only if it is a REAL directory (not a symlink) owned by
    `user`, creating it safely if absent. Otherwise None.

    The manager is root, and every one of these paths sits inside a tenant's own
    home — so the tenant controls what the name points AT. `os.makedirs(...,
    exist_ok=True)` does not raise on a symlink-to-a-directory (its check is
    os.path.isdir, which follows), and the code then treated the LINK TARGET as
    the user's directory: root chowned it, listed it, and deleted files in it.
    Pointing ~/Uploads at /etc turned an ordinary upload into a root escalation.

    Checked with lstat, which is the only stat that does not follow."""
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        try:
            os.makedirs(path, mode=0o755, exist_ok=True)
            _chown_app(path, user)
            st = os.lstat(path)
        except OSError as e:
            log.warning("cannot create %s for %s: %s", path, user, e)
            return None
    except OSError:
        return None
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        log.warning("refusing to use %s for %s: not a real directory "
                    "(mode %o) — it is inside their home, so they control it",
                    path, user, st.st_mode)
        return None
    # The SYMLINK check above is unconditional — it is cheap and correct
    # everywhere. The OWNERSHIP check below only applies when we are root, which
    # is the only situation where acting on someone else's directory is a
    # privilege escalation rather than a plain EACCES. Unprivileged (tests, a
    # home-owned install) the kernel is already the fence, and demanding a
    # resolvable passwd entry there would refuse perfectly valid directories.
    if os.geteuid() != 0:
        return path
    try:
        want = pwd.getpwnam(user).pw_uid
    except KeyError:
        log.warning("refusing to use %s: no such user %s", path, user)
        return None
    if st.st_uid != want:
        log.warning("refusing to use %s for %s: owned by uid %d, not %d",
                    path, user, st.st_uid, want)
        return None
    return path


def _chown_app(path, user=None):
    """chown `path` to `user` (default: the current request's authenticated user)
    when running as root. Best-effort — silently ignored on failure. Multi-user:
    per-user state lands in the requesting user's home and must be owned by them;
    cookieless/loopback requests fall back to APP_USER via _ctx_user()."""
    try:
        if os.geteuid() != 0:
            return
        pw = pwd.getpwnam(user or _ctx_user())
        # lchown, NEVER chown: this runs as ROOT on paths inside a tenant's own
        # home, and os.chown FOLLOWS SYMLINKS. A tenant who replaces such a path
        # with a link to /etc has root hand them /etc — a local root escalation
        # from an ordinary, authenticated request. os.lchown acts on the link
        # itself, so the worst case becomes "the tenant owns their own symlink".
        os.lchown(path, pw.pw_uid, pw.pw_gid)
    except Exception:
        pass


def _is_browser_main_cmdline(raw, profile):
    """True for the Browser's own Chromium processes, false for a URL hand-off.

    `raw` is /proc/<pid>/cmdline. The Browser (and its helpers) carry
    `--user-data-dir=<profile>` as a WHOLE argument. Two other things mention the
    same text and must survive a reshape, or the link they carry is lost:
      - the hand-off's waiting shell (`sh -c "...--user-data-dir=<profile> URL"`),
        where the marker is only part of the one long -c argument;
      - the hand-off's own Chromium invocation, which has the URL as an argument.
    Matching the raw bytes killed both: on a cold start the phone claims the
    Browser's shape a moment after a terminal link asks for it, the reshape
    SIGTERMed the waiting hand-off (exit 143) and the Browser opened empty."""
    marker = ("--user-data-dir=" + profile).encode()
    args = raw.split(b"\0")
    if marker not in args:
        return False
    return not any(a.startswith((b"http://", b"https://")) for a in args)


def _sigterm_browser_chromium(user, profile):
    """SIGTERM the user's Browser chromium — identified by a whole
    `--user-data-dir=<profile>` argument — so browser-loop.sh respawns it in the
    newly-written shape. A /proc scan (exact argument + owner check) rather than
    `pkill -f <regex>`: a profile path can contain regex metacharacters,
    `re.escape` emits `\\-`/`\\.` that pgrep's ERE mishandles (the reshape
    silently no-ops), and a pattern that literally appears in the pkill argv
    risks self-matching. Manager runs as root, so os.kill reaches the user's
    processes."""
    try:
        uid = pwd.getpwnam(user).pw_uid
    except KeyError:
        return
    for pid in os.listdir("/proc"):
        if not pid.isdigit():
            continue
        p = "/proc/" + pid
        try:
            if os.stat(p).st_uid != uid:
                continue
            with open(p + "/cmdline", "rb") as f:
                if _is_browser_main_cmdline(f.read(), profile):
                    os.kill(int(pid), signal.SIGTERM)
        except (OSError, ProcessLookupError, ValueError):
            continue


# URL hand-offs still waiting for the Browser, per user: [(Popen, url)]. A
# reshape restarts Chromium; a hand-off that has not delivered yet would then
# give its URL to the instance that is shutting down. _handle_browser_shape
# stops those and delivers them again to the new instance.
_browser_handoffs = {}
_browser_handoffs_lock = threading.Lock()


def _spawn_browser_handoff(user, uid, disp, chrome, profile, url, settle=0):
    proc = subprocess.Popen(
        ["su", "-", user, "-c",
         _browser_url_command(uid, disp, chrome, profile, url, settle=settle)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    entry = (proc, url)
    with _browser_handoffs_lock:
        _browser_handoffs.setdefault(user, []).append(entry)

    def _reap():
        rc = proc.wait()
        with _browser_handoffs_lock:
            cur = _browser_handoffs.get(user, [])
            superseded = entry not in cur     # a reshape took it over
            if not superseded:
                cur.remove(entry)
        if rc and not superseded:
            log.warning("browser/open: URL handoff for %s failed (exit %s)", user, rc)
    threading.Thread(target=_reap, daemon=True).start()
    return proc


def _redeliver_browser_handoffs(user, uid, disp, chrome, profile):
    """After a reshape SIGTERMed the Browser: stop every hand-off that has not
    delivered yet and start it again for the new instance. Returns the URLs."""
    with _browser_handoffs_lock:
        pending = [e for e in _browser_handoffs.pop(user, []) if e[0].poll() is None]
    for proc, _url in pending:
        try:
            proc.terminate()
        except OSError:
            pass
    urls = [u for _p, u in pending]
    for url in urls:
        _spawn_browser_handoff(user, uid, disp, chrome, profile, url, settle=3)
    return urls


# ---- Content-Disposition ---------------------------------------------------
# ONE constructor for every download header. A Linux filename may contain CR and
# LF, and BaseHTTPRequestHandler.send_header does not reject control characters —
# it latin-1 encodes whatever it is given — so interpolating a raw basename into
# a quoted filename= let a crafted name emit extra response-header lines:
#
#   Content-Disposition: attachment; filename="report<CR><LF>X-Audit: injected"
#
# Nginx may reject the upstream response or may parse the injected line as a
# header; either way the bytes are attacker-chosen. On the public /s/ share path
# an authenticated user could mint a capability URL that served that response to
# somebody else.
#
# The ASCII fallback keeps only printable non-separator characters; the RFC 5987
# filename* carries the real (percent-encoded) name, and every modern browser
# prefers it.
_CD_UNSAFE = re.compile(r'[^\x20-\x7e]|["\\;,]')


def _content_disposition(name, inline=False):
    name = os.path.basename(name or "") or "download"
    ascii_fb = _CD_UNSAFE.sub("_", name).strip() or "download"
    return '%s; filename="%s"; filename*=UTF-8\'\'%s' % (
        "inline" if inline else "attachment", ascii_fb[:255],
        urllib.parse.quote(name, safe=""))


def _atomic_write(path, text, owner=None, *, durable=False):
    """Write `text` to `path` atomically: a temp file in the same dir + os.replace.
    A crash or a concurrent reader then never sees a truncated/half-written file
    (a plain open('w')+write/json.dump can be observed mid-write — which for the
    desktop registry would reset reset_epoch and drop every instance's state).
    Durable writes also flush the file and its containing directory before
    reporting success, so an acknowledged write survives sudden power loss.

    `owner` overrides who the result is chown'd to (default: the request user).
    The default is right for PER-USER state in that user's own home, and wrong
    for anything root later trusts: the share registry shipped without it, so
    whichever tenant last touched the Share UI owned the file that tells the
    cookieless /s/ handler whose home to serve from.
    Pass owner="root" for a registry the manager ACTS ON as root — see
    _write_schedules: a file the manager reads to decide whose PTY to write to
    must not be writable by a tenant."""
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=d, prefix=".tmp-", suffix=".swp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(text)
            if durable:
                f.flush()
                os.fsync(f.fileno())
        os.replace(tmp, path)   # atomic on the same filesystem
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    _chown_app(path, owner)     # written by root; keep it owned by the state's user
    if durable:
        sync_directory(d)


def _read_tab_names(user=None):
    """Terminal tab names as {str(n): name}; tolerant of a missing/corrupt file."""
    try:
        with open(_tab_names_file(user)) as f:
            d = json.load(f)
        return d if isinstance(d, dict) else {}
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        return {}


def _write_tab_names(d, user=None):
    _atomic_write(_tab_names_file(user), json.dumps(d))


def _forget_tab_name(user, n):
    """Drop the stored tab name for (user, N). Called when a genuinely FRESH
    terminal session starts, so a reused number can't inherit a name left behind
    by an abnormal close (browser crash / host reboot / manager restart) where the
    client's name-clear POST never ran. Ties the name's lifetime to the session,
    not to the browser cooperating on close."""
    with _tab_names_lock:
        names = _read_tab_names(user)
        if names.pop(str(int(n)), None) is not None:
            _write_tab_names(names, user)


def _read_desktop_state():
    """Load the desktop registry, tolerating a missing/old-format/corrupt file."""
    try:
        with open(_desktop_state_file()) as f:
            data = json.load(f)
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


def _user_can_read(path, user):
    """True iff `user` can read `path` under REAL Unix perms — ownership, ALL of
    their supplementary groups, and ACLs. The manager runs as root, whose own
    access(2) bypasses permissions, so we must check with the *user's* credentials:
    a `test -r` child launched with their uid + primary gid + full supplementary
    group set (via getgrouplist). This is the authorization boundary that lets the
    root-served video/office viewers reach exactly what the user could open in their
    own Terminal — and nothing more (other users' files, /etc/shadow, …). When NOT
    running as root (dev/tests) we can't drop privileges, so fall back to a direct
    os.access with the current process creds (which own the test fixtures)."""
    try:
        if os.geteuid() != 0:
            return os.access(path, os.R_OK)
        pw = pwd.getpwnam(user)
        gids = os.getgrouplist(user, pw.pw_gid)
    except (KeyError, OSError, TypeError):
        return False
    try:
        r = subprocess.run(["/usr/bin/test", "-r", path],
                           user=pw.pw_uid, group=pw.pw_gid, extra_groups=gids,
                           timeout=10, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return r.returncode == 0
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def _stat_readable_by(st, uid, gids):
    """Standard Unix read check against an ALREADY-TAKEN stat, no fork.

    `_user_can_read` forks `/usr/bin/test` so it honours ACLs, which is right for
    a single file — but the share zip walk visits up to SHARE_ZIP_MAX_FILES
    entries, and 50k forks is not a check, it is an outage. This does the mode
    arithmetic in process instead. It therefore MISSES ACLs (an ACL-granted read
    reads as denied here, i.e. it fails CLOSED — a file is omitted from the zip
    rather than wrongly included), which is the safe direction and acceptable for
    a fence this coarse."""
    if uid == 0:
        return True
    m = st.st_mode
    if st.st_uid == uid:
        return bool(m & 0o400)
    if st.st_gid in gids:
        return bool(m & 0o040)
    return bool(m & 0o004)


def _user_can_write(path, user):
    """True iff `user` could themselves write `path`, under real Unix perms.

    The twin `_user_can_read` has always been the authorization boundary for the
    root-served viewers, and its docstring argues correctly that a read check
    "subsumes path-traversal / symlink / absolute-path escapes: any of them can
    only ever land on a file the user could already read". That reasoning holds
    for a VIEWER. Office is an EDITOR, and it had no write check at all — so a
    tenant could open any office-extension file they could merely READ, type into
    it, and have ROOT perform the save: another user's 0640 document, or a
    root-owned .csv in /usr/share. Root bypasses directory permissions, so both
    the mkstemp and the os.replace succeeded on a directory they cannot write.

    Writing needs the DIRECTORY too — `os.replace` renames into it — so both are
    checked. A missing file is writable if its directory is (that is `office/new`).
    """
    d = os.path.dirname(path) or "/"
    if not _user_can_exec_test(d, "-w", user):
        return False
    if os.path.exists(path):
        return _user_can_exec_test(path, "-w", user)
    return True


def _user_can_exec_test(path, flag, user):
    """`test <flag> <path>` with the USER's credentials — uid, primary gid and
    every supplementary group — because root's own access(2) bypasses permissions.
    Shared by _user_can_read and _user_can_write so the two can never diverge."""
    try:
        if os.geteuid() != 0:
            return os.access(path, os.W_OK if flag == "-w" else os.R_OK)
        pw = pwd.getpwnam(user)
        gids = os.getgrouplist(user, pw.pw_gid)
    except (KeyError, OSError, TypeError):
        return False
    try:
        r = subprocess.run(["/usr/bin/test", flag, path],
                           user=pw.pw_uid, group=pw.pw_gid, extra_groups=gids,
                           timeout=10, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        return r.returncode == 0
    except (OSError, ValueError, subprocess.SubprocessError):
        return False


def _resolve_user_file(rel, user=None):
    """Resolve a Files-app path to an absolute regular file the `user` is AUTHORIZED
    to read, or None. The Files app browses from `/`, so the paths it sends are
    ABSOLUTE (e.g. `tnas/you/clip.mp4`); a home-relative interpretation is also
    accepted as a fallback (tests / `office/new` / direct callers). We do NOT fence
    to home — the file agent (running AS the user) can reach anything the user's
    Unix perms allow, so the root-served viewers must match that, no more no less.
    The fence is instead an as-the-user read check (`_user_can_read`) on the
    realpath (symlinks resolved first), which subsumes path-traversal / symlink /
    absolute-path escapes: any of them can only ever land on a file the user could
    already read. Returns an abspath or None. See docs/design-decisions.md."""
    if not rel:
        return None
    rel = rel.lstrip("/")
    u = user or _ctx_user()
    try:
        base = os.path.realpath(_office_home(u))
    except ValueError:
        return None
    for cand in ("/" + rel, os.path.join(base, rel)):
        try:
            full = os.path.realpath(cand)   # NUL/etc -> ValueError -> skip this cand
        except ValueError:
            continue
        if os.path.isfile(full) and _user_can_read(full, u):
            return full
    return None


# Office and video both resolve Files-app paths the same way now (authorize-as-user);
# kept as named aliases so their many call sites read intently.
def _resolve_under_home(rel, user=None):
    return _resolve_user_file(rel, user)


def _resolve_media_path(rel, user=None):
    return _resolve_user_file(rel, user)


def _safe_share_target(rel, user=None, root=None):
    """Map a home-relative path to an absolute file OR directory under `user`'s
    share root (default: the current request's user) for public sharing, refusing
    anything unsafe. Stricter than _resolve_under_home: fenced to _share_root(user)
    AND rejects any dotfile / dot-directory component (~/.ssh, ~/.config/*, secrets)
    — those must never become a public link. Symlinks are resolved on both ends, so
    a symlink out of the fence is caught. Returns (abspath, kind) with kind in
    {"file","dir"}, or (None, None)."""
    if not rel:
        return (None, None)
    rel = rel.lstrip("/")
    # Reject a leading-dot in ANY segment of the requested path (pre-realpath, on
    # the user-supplied relative path — catches ".ssh/id_rsa", "a/.env", "..").
    for part in rel.replace("\\", "/").split("/"):
        if part.startswith("."):
            return (None, None)
    try:
        if root is not None and os.path.realpath(root) not in _share_extra_roots():
            return (None, None)             # an allowlisted root that was since removed
        base = os.path.realpath(root or _share_root(user))
        full = os.path.realpath(os.path.join(base, rel))
    except ValueError:
        return (None, None)
    if full != base and not full.startswith(base + os.sep):
        return (None, None)
    # Also reject if realpath landed on any dot component (e.g. the target was a
    # symlink into a hidden dir).
    inside = full[len(base):].lstrip(os.sep)
    if any(p.startswith(".") for p in inside.split(os.sep) if p):
        return (None, None)
    if os.path.isfile(full):
        # The fence proves the path is INSIDE the owner's home; it does not prove
        # the owner can READ it. This is the one root-served path that skipped the
        # as-the-user check that _resolve_user_file's docstring names as THE
        # authorization boundary — so a 0600 file someone else dropped into a
        # world-writable directory in the owner's home was served to the public
        # over a cookieless /s/ URL. Cross-tenant, no race, no crafted request.
        if not _user_can_read(full, user or _ctx_user()):
            log.warning("share: %s cannot read %s — refusing to serve it",
                        user or _ctx_user(), full)
            return (None, None)
        return (full, "file")
    if os.path.isdir(full):
        return (full, "dir")
    return (None, None)


class _ShareTooBig(Exception):
    """Raised while zipping a shared folder that exceeds SHARE_ZIP_MAX_* caps."""


def _read_shares():
    """Load the share registry, tolerating a missing/old-format/corrupt file."""
    try:
        with open(_shares_file()) as f:
            data = json.load(f)
        if not isinstance(data, dict):
            raise ValueError
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        data = {}
    return data


def _write_shares(data):
    """Persist the share registry as root-owned 0600 — NOT _atomic_write's
    default chown-to-the-request-user. Same trust shape as _write_schedules, and
    the reason is the stronger one here.

    `/s/<token>` is deliberately cookieless (that is the point of a share link),
    so _handle_share_serve reads the entry's `owner` field to decide WHOSE home
    to serve from, and _serve_share_file then opens that path AS ROOT. The file
    is therefore a root-trusted authorization input.

    The default chown handed ownership of it to whichever tenant last touched the
    Share feature — and every share endpoint rewrites it, including `list`, so
    merely opening the share UI once was enough. A tenant owning a 0600 file can
    rewrite it in place, and an entry naming another user (or root) as `owner`
    would then be served over an unauthenticated URL. The containing directory is
    0755 root-owned, so a root-owned file here can be replaced by nobody but us.

    The registry being global IS correct: the cookieless handler cannot resolve a
    per-user home, so there is one registry, fenced per entry by `owner`. Its
    ownership is what had to change, not its location."""
    _atomic_write(_shares_file(), json.dumps(data), owner="root")
    try:
        os.chmod(_shares_file(), 0o600)
    except OSError:
        pass


def _share_prune(reg, now=None):
    """Drop entries whose expiry has passed (expires==0 means never). Mutates and
    returns the registry. Any malformed entry is dropped too."""
    if now is None:
        now = time.time()
    for tok in list(reg.keys()):
        ent = reg.get(tok)
        if not isinstance(ent, dict) or "rel" not in ent:
            del reg[tok]
            continue
        exp = ent.get("expires", 0) or 0
        if exp and now >= exp:
            del reg[tok]
    return reg


# ---- Scheduled terminal messages --------------------------------------------
# "Type this into terminal N at 07:00" — the answer to a Claude Code session that
# stopped at its 5h token limit overnight. A background sweeper injects the text
# into the session's PTY, so it fires whether or not any browser tab is open (a
# client-side setTimeout dies with the tab, the device sleeping, or a deploy
# reload — i.e. exactly the unattended case this exists for).
#
# The injection channel already existed and needed nothing new: vibetop-session's
# Unix socket is a raw bidirectional byte stream, and every byte a client sends is
# written straight into the PTY master — indistinguishable from typing.
SCHEDULES_FILE = os.environ.get("SCHEDULES_FILE") or "/var/lib/vibetop/schedules.json"
SCHED_MAX_PER_USER = 20             # pending cap per user
SCHED_MAX_HORIZON = 30 * 86400      # no scheduling further out than a month
SCHED_PAST_TOLERANCE = 90           # "send now" grace; older loop starts skip elapsed slots
SCHED_LATE_GRACE = 2 * 3600         # fire up to 2h late (manager restart), else "missed"
SCHED_TICK = 15                     # sweeper period -> ±15s accuracy
SCHED_TEXT_MAX = 2000
SCHED_KEEP_DONE = 24 * 3600         # keep fired/failed entries this long (UI history)
SCHED_MIN_INTERVAL = 60             # a loop repeats at most once a minute
SCHED_MAX_RUNS = 500                # cap on the firings ONE loop may schedule
INJECT_DRAIN = 0.75                 # per-connection read-to-EOF bound — see _inject_terminal
INJECT_ENTER_GAP = 0.3              # beat between the text and the Enter — see _inject_terminal
_schedules_lock = threading.Lock()


def _var_lib_dir():
    """Ensure /var/lib/vibetop exists as 0700 root:root and return it.

    The directory holds registries the manager ACTS ON as root (schedules, port
    slots, policies). os.makedirs leaves it 0755, which would let a tenant who
    owns a file inside it rewrite that file — and schedules.json names both the
    user and the text to inject, so a writable copy is code execution as another
    user. Locking the directory closes that for every registry inside it at once.
    Nothing but the (root) manager reads this path."""
    d = os.path.dirname(SCHEDULES_FILE)
    existed = os.path.isdir(d)
    os.makedirs(d, mode=0o700, exist_ok=True)
    try:
        if os.geteuid() == 0:
            os.chown(d, 0, 0)
        os.chmod(d, 0o700)
    except OSError:
        pass
    if not existed:
        sync_directory(os.path.dirname(d) or ".")
    return d


def _read_schedules():
    """Load the schedule registry ({user: [entry, ...]}), tolerating a missing or
    corrupt file. Malformed users/entries are dropped rather than raising — a bad
    file must not wedge the sweeper thread forever."""
    try:
        with open(SCHEDULES_FILE) as f:
            data = json.load(f)
        if not isinstance(data, dict):
            raise ValueError
    except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
        return {}
    return {u: [e for e in lst if isinstance(e, dict) and "id" in e]
            for u, lst in data.items()
            if isinstance(u, str) and isinstance(lst, list)}


def _write_schedules(reg):
    """Persist the registry as root-owned 0600. NOT _atomic_write's default chown:
    see _var_lib_dir — the sweeper trusts this file's `user` key to pick whose PTY
    to write to, so it must not be tenant-writable."""
    _var_lib_dir()
    _atomic_write(SCHEDULES_FILE, json.dumps(reg), owner="root", durable=True)
    try:
        os.chmod(SCHEDULES_FILE, 0o600)
    except OSError:
        pass


def _prune_schedules(reg, now=None):
    """Drop finished entries older than SCHED_KEEP_DONE and cap each user's list.
    Mutates and returns the registry."""
    now = time.time() if now is None else now
    for user in list(reg.keys()):
        kept = [e for e in reg[user]
                if e.get("status") == "pending"
                or (now - (e.get("fired") or e.get("at") or 0)) < SCHED_KEEP_DONE]
        # Newest-first, then cap: pending entries are already capped at creation,
        # so this only ever trims history.
        kept.sort(key=lambda e: e.get("at") or 0, reverse=True)
        if len(kept) > SCHED_MAX_PER_USER * 2:
            pend = [e for e in kept if e.get("status") == "pending"]
            done = [e for e in kept if e.get("status") != "pending"]
            kept = pend + done[:SCHED_MAX_PER_USER]
        if kept:
            reg[user] = kept
        else:
            del reg[user]
    return reg


def _prune_expired_schedules(now=None):
    """Expire history on its own, without waiting for the next entry to fire.

    `_prune_schedules` only ran from the two paths that already rewrite the
    registry — a sweeper pass that fired something, and creating a new entry — so
    with nothing else queued the last batch's history sat in the panel forever and
    the SCHED_KEEP_DONE window never actually elapsed for anyone. The sweeper now
    calls this every tick instead. Cheap: it reads the small JSON it already reads
    and rewrites the file ONLY when the prune really dropped something."""
    now = time.time() if now is None else now
    with _schedules_lock:
        reg = _read_schedules()
        before = sum(len(v) for v in reg.values())
        _prune_schedules(reg, now)
        if sum(len(v) for v in reg.values()) == before:
            return False
        try:
            _write_schedules(reg)
        except OSError as e:
            log.warning("schedule prune write failed: %s", e)
            return False
    return True


def _user_schedules(user):
    """This user's entries, newest-first. Read-only convenience."""
    lst = list(_read_schedules().get(user, []))
    lst.sort(key=lambda e: e.get("at") or 0, reverse=True)
    return lst


def _user_has_pending_schedule(user):
    return any(e.get("status") == "pending" for e in _read_schedules().get(user, []))


def _valid_schedule_text(text):
    """Single line, non-empty, bounded. Any C0 control is rejected: we append the
    Enter ourselves, and allowing \\r/\\n would let one entry chain commands past
    what the user reviewed in the form."""
    if not isinstance(text, str):
        return None
    t = text.strip()
    if not t or len(t) > SCHED_TEXT_MAX:
        return None
    if any(ord(c) < 0x20 or ord(c) == 0x7f for c in t):
        return None
    return t


def _sched_every(ent):
    """The entry's repeat interval in seconds, or None for a one-shot.

    Sanitising here rather than trusting the stored value is load-bearing: the
    sweeper re-arms a recurring entry to `at + every`, so an `every` of 0 (or a
    corrupt tiny value) would make the entry due again on the very next tick
    forever — a message typed into someone's PTY every 15s. Anything below the
    creation-time floor is treated as "not a loop" and fires once."""
    try:
        every = int(ent.get("every") or 0)
    except (TypeError, ValueError):
        return None
    return every if every >= SCHED_MIN_INTERVAL else None


def _sched_next_slot(at, every, now):
    """The first slot strictly after `now` on the `at + k*every` grid.

    Stepping the GRID rather than adding `every` to the wall clock keeps a loop
    on the minute it was scheduled for (a 5h loop from 19:00 stays at 00:00,
    05:00, ... even though each pass runs a few seconds late), and it collapses a
    backlog: after a two-day suspend the entry lands on the next FUTURE slot in
    one step instead of firing once per missed slot."""
    if every <= 0:
        return None
    if at > now:
        return at
    return at + (int((now - at) // every) + 1) * every


def _term_socket(user, n):
    return f"/tmp/vibetop-session-{_term_instance(user, n)}.sock"


class _TerminalRestorePending(Exception):
    """The target is recovering and no scheduled keystrokes have been sent."""


def _inject_terminal(user, n, text):
    """Type `text` + Enter into (user, N)'s PTY. Returns (ok, error).

    Raises _TerminalRestorePending before sending bytes if the target needs
    more time to restore.

    Deliberately does NOT cold-start a stopped terminal: a fresh bash has none of
    the session the message was written for, so "continue" would land as
    `command not found`. A clear failure beats a confusing one. The exception
    is a terminal waiting to be restored after a reboot: its session (a resumed
    Claude Code) is coming back, so it is started, and the message waits until
    the daemon has put the restored command back.

    Sends \\r, not \\n — the attach client clears ICRNL, so \\r is what a real
    Enter delivers.

    The Enter is a SEPARATE write, INJECT_ENTER_GAP after the text — never glued
    onto it. Text+\\r in one write reaches the foreground app as ONE stdin read,
    and a paste-detecting TUI (Claude Code — the flagship target of this feature)
    treats a rapid multi-char chunk as a paste: the \\r becomes a newline in its
    composer instead of a submit, so the message sits at the prompt unexecuted.
    bash survives either shape (readline is per-byte), which is how the glued
    form passed live verification. Same reason driving Claude Code via tmux
    needs `send-keys <text>; sleep; send-keys Enter` rather than one call.

    Each write rides its OWN SHORT-LIVED connection, half-closed (SHUT_WR)
    right after sending and then read to EOF. Two reasons, both learned from
    real failures:

    * A lingering connection gets KILLED by the daemon's backpressure guard.
      On connect the daemon queues its whole replay ring to the new client
      (`client_outq`); every burst of live PTY output then EXTENDS that queue,
      and once it passes MAX_OUTQ the daemon drops the client (`broadcast`'s
      `len(q) > MAX_OUTQ` → dead). The old drain-in-place design stayed
      connected ~1s (gap + drain), which on a busy terminal near ring capacity
      was killed mid-conversation every time — the Enter's sendall then raised
      Broken pipe and the schedule failed ("could not reach terminal N:
      [Errno 32] Broken pipe", 5/5 overnight once the target terminal's ring
      warmed up). A connection that lives only for one write + EOF is gone in
      milliseconds — the queue can't outgrow anything while we're attached.

    * The half-close + read-to-EOF (not a bare close) preserves the original
      ECONNRESET fix: closing with the replay unread RSTs the daemon's OWN
      recv(), which drops the client BEFORE writing our bytes to the PTY (the
      message vanished while the sweeper reported "sent"). SHUT_WR delivers
      our bytes and EOF in order — the daemon writes to the PTY on the data
      recv, removes us on the EOF recv — and we keep reading its replay until
      it hangs up, so nothing is ever RST'd. The paste-detection guarantee is
      unchanged: the PTY still sees text and \\r as two writes,
      INJECT_ENTER_GAP apart."""
    try:
        running = _list_running_terminals(user)
    except Exception:
        running = []
    sock_path = _term_socket(user, n)
    if int(n) not in running and int(n) in _restorable_terminals(user):
        # Waiting to be restored after a restart: the session the message was
        # written for is coming back, so start it and let it finish resuming
        # (Claude Code reopening its conversation) before typing.
        ok, res = _start_user_terminal(user, int(n))
        _cache.pop("running_terminals:" + user, None)
        if not ok:
            raise _TerminalRestorePending(f"terminal {int(n)} could not be restored: {res}")
        if not _wait_terminal_restored(user, int(n)):
            raise _TerminalRestorePending(f"terminal {int(n)} is still restoring")
        running = [int(n)]
    elif int(n) in running and os.path.lexists(_term_restoring_marker(user, int(n))) \
            and not _wait_terminal_restored(user, int(n)):
        raise _TerminalRestorePending(f"terminal {int(n)} is still restoring")
    if int(n) not in running or not os.path.exists(sock_path):
        return False, f"terminal {int(n)} is not running"

    def _sendkeys(payload):
        """One write on its own connection: connect → PRE-DRAIN the replay →
        send → SHUT_WR → read to EOF (bounded by INJECT_DRAIN) → close.

        The pre-drain is the delivery guarantee, not politeness. The daemon
        queues the ENTIRE replay ring to every new client, and its backpressure
        guard kills any client whose queue grows past MAX_OUTQ on the next
        broadcast — on old daemons (they never restart) that threshold is BELOW
        the ring cap, so a warm terminal kills fresh clients the moment any
        live byte arrives, possibly BEFORE our payload is read; from our side
        that's indistinguishable from success (EOF either way), so a retry
        can't close the hole. Reading the replay down to ~100ms of silence
        first empties our queue entirely — an empty queue is never
        length-checked, so the kill cannot hit us — and only then do we send."""
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            s.settimeout(5)
            s.connect(sock_path)
            quiet_deadline = time.monotonic() + 2.0     # cap: a flooding terminal never goes quiet
            s.settimeout(0.1)
            while time.monotonic() < quiet_deadline:
                try:
                    if not s.recv(1 << 20):             # EOF mid-replay: daemon already dropped us
                        break
                except socket.timeout:
                    break                               # ~100ms of silence — replay fully drained
                except OSError:
                    break
            s.settimeout(5)
            s.sendall(payload)
            try:
                s.shutdown(socket.SHUT_WR)
            except OSError:
                pass
            deadline = time.monotonic() + INJECT_DRAIN
            s.settimeout(0.2)
            while time.monotonic() < deadline:
                try:
                    if not s.recv(65536):   # daemon removed us after the PTY write
                        break
                except socket.timeout:
                    continue
                except OSError:
                    break
        finally:
            try:
                s.close()
            except OSError:
                pass

    def _sendkeys_retry(payload, attempts=3):
        """Old daemons (they never restart) keep the buggy MAX_OUTQ < ring-cap
        threshold, which can still kill even a short-lived client in the small
        race window between accept and our data being read (~5% on an idle
        terminal with a ticking TUI spinner). Retry rides it out. The rare
        ambiguous case — killed AFTER our bytes were read — can double-deliver;
        for this feature a doubled text/Enter is harmless while a LOST
        "continue" wastes the whole usage-reset window, so we err on retry."""
        last = None
        for i in range(attempts):
            try:
                _sendkeys(payload)
                return
            except (OSError, socket.timeout) as e:
                last = e
                time.sleep(0.25 * (i + 1))
        raise last

    try:
        _sendkeys_retry(text.encode("utf-8", "replace"))
        time.sleep(INJECT_ENTER_GAP)        # a beat, so the text lands as its own chunk
        _sendkeys_retry(b"\r")              # then Enter as a distinct keypress
        return True, None
    except (OSError, socket.timeout) as e:
        return False, f"could not reach terminal {int(n)}: {e}"


def _due_schedules(reg, now=None):
    """Pure: [(user, entry)] for every pending entry whose time has come."""
    now = time.time() if now is None else now
    due = []
    for user, lst in reg.items():
        for ent in lst:
            if ent.get("status") == "pending" and (ent.get("at") or 0) <= now:
                due.append((user, ent))
    return due


def _run_due_schedules(now=None):
    """One sweeper pass: fire everything due, record the outcome. Returns the list
    of entries acted on (for tests/logging).

    A recurring entry (`every` set) is RE-ARMED rather than finished: its `at`
    moves to the next slot and it stays `pending`, so one registry row carries the
    whole loop and the pending cap / idle-reaper reprieve keep counting it once.

    The injection happens OUTSIDE the registry lock (a wedged session daemon would
    otherwise block every /api/terminals/schedules request behind it), then the
    statuses are applied in one locked read-modify-write keyed by entry id."""
    now = time.time() if now is None else now
    with _schedules_lock:
        due = _due_schedules(_read_schedules(), now)
    if not due:
        # Nothing to fire is the COMMON case, and it is exactly when history would
        # otherwise never expire — so age it out here rather than only on a firing
        # pass. Writes only when something actually aged out.
        _prune_expired_schedules(now)
        return []
    results = {}
    for user, ent in due:
        eid, n, text = ent.get("id"), ent.get("term"), ent.get("text") or ""
        at, every = ent.get("at") or 0, _sched_every(ent)
        # Too late to be what the user meant: the host was down or asleep. A
        # one-shot gives up; a LOOP just skips the slot and re-arms, so waking a
        # laptop after two days does not machine-gun the terminal with a backlog.
        late = (now - at) > SCHED_LATE_GRACE
        if late:
            ok, err = False, f"missed by more than {SCHED_LATE_GRACE // 3600}h"
            log.warning("schedule %s (%s term %s) missed", eid, user, n)
        else:
            try:
                ok, err = _inject_terminal(user, n, text)
            except _TerminalRestorePending as e:
                # Preserve the slot. Try again while it is inside the same
                # catch-up window as any other late delivery.
                log.info("schedule %s waiting for restore: %s", eid, e)
                continue
            except Exception as e:                  # never let one bad entry kill the pass
                ok, err = False, str(e)
            log.info("schedule %s fired: %s term %s -> %s", eid, user, n,
                     "sent" if ok else "failed: %s" % err)
        upd = {"error": None if ok else err}
        if not late:
            upd["fired"] = now          # a real attempt; a skipped slot keeps the old one
        if every is None:
            upd["status"] = "missed" if late else ("sent" if ok else "failed")
        else:
            nxt = _sched_next_slot(at, every, now)
            until = ent.get("until")
            if not late:
                upd["runs"] = 1                     # a DELTA, applied under the lock
            if nxt is not None and (until is None or nxt <= until):
                # Still inside the window: stay pending, armed for the next slot.
                # A failed injection does NOT end the loop — the terminal may
                # simply be stopped right now and back before the next slot.
                upd["status"], upd["at"] = "pending", nxt
                if late:
                    log.info("schedule %s (%s term %s) skipped a late slot -> %s",
                             eid, user, n, nxt)
            else:
                # Last slot done: the loop's own outcome is its last run's.
                ran = (ent.get("runs") or 0) + (0 if late else 1)
                upd["status"] = ("sent" if ok else "failed") if ran else "missed"
        # `fired` is what _prune_schedules ages history from, so every entry that
        # reaches a terminal status needs one — including a `missed` we never
        # attempted, or it is swept out of the panel before anyone reads it.
        if upd["status"] != "pending":
            upd["fired"] = now
        results[eid] = upd
    if not results:
        _prune_expired_schedules(now)
        return []
    fired = []
    with _schedules_lock:
        reg = _read_schedules()
        for user, lst in reg.items():
            for ent in lst:
                upd = results.get(ent.get("id"))
                if not upd or ent.get("status") != "pending":
                    continue
                if "runs" in upd:
                    ent["runs"] = (ent.get("runs") or 0) + upd["runs"]
                for k in ("at", "fired", "error", "status"):
                    if k in upd:
                        ent[k] = upd[k]
                fired.append(ent)
        _prune_schedules(reg, now)
        try:
            _write_schedules(reg)
        except OSError as e:
            log.warning("schedule write failed: %s", e)
    return fired


def _schedule_loop():
    """Background thread: fire due scheduled messages. Cheap while idle — one
    small JSON read per tick, and nothing else until something is due."""
    while True:
        time.sleep(SCHED_TICK)
        try:
            _run_due_schedules()
        except Exception as e:
            log.warning("schedule loop error: %s", e)


def _office_user_env(user):
    """Environment for running headless LibreOffice as APP_USER (the View->PDF
    converter) — HOME for the LO profile, plus PATH/LANG."""
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        return None
    return {
        "HOME": pw.pw_dir,
        "PATH": "/usr/bin:/bin",
        "LANG": os.environ.get("LANG", "en_US.UTF-8"),
    }


# ---- OnlyOffice Document Server helpers -------------------------------------

def _onlyoffice_secret():
    try:
        with open(ONLYOFFICE_SECRET_FILE) as f:
            return f.read().strip()
    except OSError:
        return None


def _onlyoffice_doctype(ext):
    ext = ext.lower()
    if ext in _OO_CELL:
        return "cell"
    if ext in _OO_SLIDE:
        return "slide"
    return "word"


def _onlyoffice_sig(secret, user, rel):
    """Short HMAC over (user, path) — authorizes the doc/callback endpoints, which
    the container reaches unauthenticated (Cloudflare Access is edge-only). Binding
    the USER means a token minted for one user's file can't be replayed to read or
    overwrite another user's path."""
    msg = f"{user}\x00{rel}".encode()
    return hmac.new(secret.encode(), msg, hashlib.sha256).hexdigest()[:32]


def _b64url(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _jwt_sign(payload, secret):
    head = _b64url(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    body = _b64url(json.dumps(payload, separators=(",", ":")).encode())
    seg = f"{head}.{body}"
    sig = _b64url(hmac.new(secret.encode(), seg.encode(), hashlib.sha256).digest())
    return f"{seg}.{sig}"


def _jwt_verify(token, secret):
    try:
        head, body, sig = token.split(".")
        expect = _b64url(hmac.new(secret.encode(), f"{head}.{body}".encode(),
                                  hashlib.sha256).digest())
        if not hmac.compare_digest(expect, sig):
            return None
        pad = "=" * (-len(body) % 4)
        claims = json.loads(base64.urlsafe_b64decode(body + pad))
        # A JWT payload can decode to any JSON type (list/str/int). Callers do
        # claims.get(...), so only a dict is a valid result — anything else is
        # rejected rather than left to raise AttributeError downstream.
        return claims if isinstance(claims, dict) else None
    except Exception:
        return None


# ---- Auth: PAM login + signed session cookie -------------------------------
# vibetop's identity IS the host's Linux accounts (multi-user Option B): a user
# logs in with their real Linux username+password, authenticated via PAM (same
# stack as SSH/login), and everything then runs as that user. The manager runs as
# root, which PAM needs to read the shadow database. This is the auth foundation
# (Phase 1); per-user runtime routing lands in later phases.

SESSION_COOKIE = "vt_session"
SECURE_SESSION_COOKIE = "__Host-vt_session"
SESSION_TTL = 7 * 24 * 3600                      # "remember me" for 7 days
SESSION_SECRET_FILE = os.environ.get("SESSION_SECRET_FILE") or "/etc/vibetop/session.secret"
PAM_SERVICE = os.environ.get("VIBETOP_PAM_SERVICE", "vibetop")
_USERNAME_RE = re.compile(r"^[a-z_][a-z0-9_-]{0,31}$")   # POSIX-ish login name
_session_secret_cache = None
_session_secret_lock = threading.Lock()


def _session_secret():
    """The HMAC key for session cookies. Read from a root-owned 0600 file, created
    on first use. Falls back to an ephemeral in-memory key if the path isn't
    writable (e.g. under pytest) — fine, it just invalidates cookies on restart."""
    global _session_secret_cache
    if _session_secret_cache:
        return _session_secret_cache
    with _session_secret_lock:
        if _session_secret_cache:
            return _session_secret_cache
        try:
            with open(SESSION_SECRET_FILE) as f:
                sec = f.read().strip()
            if sec:
                _session_secret_cache = sec
                return sec
        except OSError:
            pass
        sec = secrets.token_hex(32)
        try:
            os.makedirs(os.path.dirname(SESSION_SECRET_FILE), exist_ok=True)
            fd = os.open(SESSION_SECRET_FILE, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(sec)
        except FileExistsError:                  # a racing process wrote it first
            try:
                with open(SESSION_SECRET_FILE) as f:
                    sec = f.read().strip() or sec
            except OSError:
                pass
        except OSError:
            pass                                 # not persistable — ephemeral key
        _session_secret_cache = sec
        return sec


def _sign_session(user, ttl=SESSION_TTL):
    """A session token = the OnlyOffice-style HS256 JWT over {u, e, exp}, signed
    with the session secret (reuses _jwt_sign so there's one signing primitive).
    `e` is the user's token epoch at mint time — a 'log out everywhere' bumps it,
    invalidating this and every other token for the user."""
    return _jwt_sign({"u": user, "e": _user_token_epoch(user),
                      "exp": int(time.time()) + int(ttl)}, _session_secret())


def _verify_session(token):
    """Return the username from a valid, unexpired, non-revoked session token."""
    claims = _jwt_verify(token, _session_secret())
    if not claims:
        return None
    try:
        if int(claims.get("exp", 0)) < int(time.time()):
            return None
    except (TypeError, ValueError):
        return None
    u = claims.get("u")
    if not (isinstance(u, str) and _USERNAME_RE.match(u)):
        return None
    # Session revocation: a token minted before the user's last "log out
    # everywhere" (its epoch < the current epoch) is rejected.
    try:
        if int(claims.get("e", 0)) < _user_token_epoch(u):
            return None
    except (TypeError, ValueError):
        return None
    return u


# --- PAM authentication via ctypes (no pip dependency; libpam is always present
# on Debian/Ubuntu). Single-shot: answer the password prompt(s), run auth +
# account management. Returns True only on PAM_SUCCESS for both. -------------
class _PamMessage(ctypes.Structure):
    _fields_ = [("msg_style", ctypes.c_int), ("msg", ctypes.c_char_p)]


class _PamResponse(ctypes.Structure):
    _fields_ = [("resp", ctypes.c_char_p), ("resp_retcode", ctypes.c_int)]


_PAM_CONV_FUNC = ctypes.CFUNCTYPE(
    ctypes.c_int, ctypes.c_int,
    ctypes.POINTER(ctypes.POINTER(_PamMessage)),
    ctypes.POINTER(ctypes.POINTER(_PamResponse)),
    ctypes.c_void_p)


class _PamConv(ctypes.Structure):
    _fields_ = [("conv", _PAM_CONV_FUNC), ("appdata_ptr", ctypes.c_void_p)]


def _pam_authenticate(username, password, service=None):
    """Authenticate `username`/`password` against PAM service `service`.
    Returns True on success. Any error (missing libpam, bad service, wrong creds)
    returns False — never raises."""
    service = (service or PAM_SERVICE)
    try:
        libpam = ctypes.CDLL(ctypes.util.find_library("pam") or "libpam.so.0")
        libc = ctypes.CDLL(ctypes.util.find_library("c") or "libc.so.6")
    except OSError:
        log.warning("PAM unavailable (libpam not loadable)")
        return False

    calloc = libc.calloc
    calloc.restype = ctypes.c_void_p
    calloc.argtypes = [ctypes.c_size_t, ctypes.c_size_t]
    strdup = libc.strdup
    strdup.restype = ctypes.c_void_p
    strdup.argtypes = [ctypes.c_char_p]

    pw_bytes = password.encode("utf-8", "surrogateescape")

    # PAM frees the response array + strings, so they must be malloc'd (calloc/
    # strdup), never Python-owned memory.
    @_PAM_CONV_FUNC
    def _conv(n_msg, messages, p_response, _app):
        buf = calloc(n_msg, ctypes.sizeof(_PamResponse))
        if not buf:
            return 5                              # PAM_BUF_ERR
        p_response[0] = ctypes.cast(buf, ctypes.POINTER(_PamResponse))
        for i in range(n_msg):
            style = messages[i].contents.msg_style
            if style in (1, 2):                   # PROMPT_ECHO_OFF / PROMPT_ECHO_ON
                p_response[0][i].resp = ctypes.cast(strdup(pw_bytes), ctypes.c_char_p)
                p_response[0][i].resp_retcode = 0
        return 0                                  # PAM_SUCCESS

    handle = ctypes.c_void_p()
    conv = _PamConv(_conv, None)
    pam_start = libpam.pam_start
    pam_start.restype = ctypes.c_int
    pam_start.argtypes = [ctypes.c_char_p, ctypes.c_char_p,
                          ctypes.POINTER(_PamConv), ctypes.POINTER(ctypes.c_void_p)]
    rc = pam_start(service.encode(), username.encode(), ctypes.byref(conv),
                   ctypes.byref(handle))
    if rc != 0:
        log.warning("pam_start failed (%s) for service %s", rc, service)
        return False
    try:
        for fn in ("pam_authenticate", "pam_acct_mgmt"):
            f = getattr(libpam, fn)
            f.restype = ctypes.c_int
            f.argtypes = [ctypes.c_void_p, ctypes.c_int]
            rc = f(handle, 0)
            if rc != 0:
                return False
        return True
    finally:
        pam_end = libpam.pam_end
        pam_end.restype = ctypes.c_int
        pam_end.argtypes = [ctypes.c_void_p, ctypes.c_int]
        pam_end(handle, rc)


def _authenticate(user, password):
    """Identity check seam — wraps PAM. Tests monkeypatch this to avoid real
    credentials."""
    return _pam_authenticate(user, password, PAM_SERVICE)


# Login brute-force throttling. Two counters, because one username counter is
# both too weak and too strong:
#
#   * too strong — ten wrong guesses at a KNOWN name locked that account for five
#     minutes including the correct password, so any LAN peer or authorized
#     tunnel user could deny another user their login at will. The account
#     counter now only slows attempts down (a growing delay); it never refuses
#     the real password outright.
#   * too weak — the counter was keyed on the SUBMITTED string and inserted
#     before the name was even validated, so a spray of unique invalid names
#     grew the map without bound (the 10 000 "bound" only evicted *expired*
#     entries, and during a sustained spray nothing is expired), and every
#     request past the threshold rescanned the whole map. The refusal that
#     matters is now per-SOURCE, and both maps are hard-capped LRU.
LOGIN_MAX_FAILS = int(os.environ.get("LOGIN_MAX_FAILS", "10"))
LOGIN_FAIL_WINDOW = int(os.environ.get("LOGIN_FAIL_WINDOW", "300"))
LOGIN_SRC_MAX_FAILS = int(os.environ.get("LOGIN_SRC_MAX_FAILS", "30"))
LOGIN_TRACK_MAX = 4096            # hard ceiling per map; oldest-touched evicted
LOGIN_MAX_DELAY = 4.0             # seconds; the per-account brake's ceiling
_login_fails = collections.OrderedDict()      # username -> [timestamps]
_login_src_fails = collections.OrderedDict()  # source addr -> [timestamps]
_login_fails_lock = threading.Lock()


def _login_recent(book, key, now):
    return [t for t in book.get(key, ()) if now - t < LOGIN_FAIL_WINDOW]


def _login_touch(book, key, fails):
    """Insert/refresh `key` and enforce the hard cap. An OrderedDict moved to the
    end on touch makes eviction O(1) least-recently-touched — so a spray of
    unique names costs a bounded amount of memory and no rescan, whether or not
    anything has expired yet."""
    book[key] = fails
    book.move_to_end(key)
    while len(book) > LOGIN_TRACK_MAX:
        book.popitem(last=False)


def _login_delay(user, now=None):
    """Seconds of friction for the next attempt at `user`. Grows with recent
    failures and saturates — it does NOT refuse, so a correct password always
    gets through and an attacker cannot lock a victim out."""
    now = time.time() if now is None else now
    with _login_fails_lock:
        n = len(_login_recent(_login_fails, user, now))
    if n < LOGIN_MAX_FAILS:
        return 0.5
    return min(LOGIN_MAX_DELAY, 0.5 * (2 ** min(n - LOGIN_MAX_FAILS + 1, 6)))


def _login_src_blocked(src, now=None):
    """The refusal. Keyed on the request source, which an attacker cannot pin on
    somebody else the way a username can be."""
    now = time.time() if now is None else now
    with _login_fails_lock:
        return len(_login_recent(_login_src_fails, src, now)) >= LOGIN_SRC_MAX_FAILS


def _login_record_fail(user, src=None, now=None):
    now = time.time() if now is None else now
    with _login_fails_lock:
        for book, key in ((_login_fails, user), (_login_src_fails, src)):
            if key is None:
                continue
            fails = _login_recent(book, key, now)
            fails.append(now)
            _login_touch(book, key, fails)


def _login_clear(user, src=None):
    with _login_fails_lock:
        _login_fails.pop(user, None)
        if src is not None:
            _login_src_fails.pop(src, None)


# Paths reachable WITHOUT a session — the allowlist that the nginx auth_request
# gate consults via /api/authcheck (X-Original-URI). Kept here (not in nginx) so
# it's one testable policy:
#   - login/logout/authcheck: the auth handshake itself
#   - ping/health/metrics: loopback liveness/diagnostics (also hit directly, but
#     harmless to allow through nginx too)
#   - office callback/doc: the OnlyOffice CONTAINER reaches these server-to-server
#     (no browser cookie); they're authorized by their own path HMAC + JWT
# /s/ share links are a separate nginx location with no auth_request, so they
# aren't listed here.
_PUBLIC_EXACT = frozenset({
    "/api/login", "/api/logout", "/api/authcheck",
    "/api/ping", "/api/health", "/api/metrics",
    # OnlyOffice CONTAINER endpoints (server-to-server, no browser cookie) — each is
    # its own HMAC+JWT-gated exact path, matched exactly (NOT startswith, so a
    # crafted /api/office/doc-anything can never ride the allowlist).
    "/api/office/callback", "/api/office/doc",
    # The one-time ticket IS the credential (see "Open in Browser" passes).
    "/api/fileview/enter",
})


def _is_public_path(uri):
    """True if `uri` (an nginx X-Original-URI, may carry a query) is reachable
    without a session. Exact-match only. Pure function — unit-tested."""
    if not isinstance(uri, str):
        return False
    return uri.split("?", 1)[0] in _PUBLIC_EXACT


# --- "Open in Browser" passes -------------------------------------------------
# Files' "Open in Browser" loads http://127.0.0.1/fileview/<path> in the user's
# embedded Chromium, which has its own cookie jar and no vibetop session -- so
# it met the login page. Loopback cannot be the credential (every local tenant
# is 127.0.0.1). Instead the desktop, which IS signed in, gets a capability:
#
#   ticket  one-time, 60s, names one file. It is the only secret that ever
#           appears in a process argv (`chromium <url>`), so a tenant reading
#           `ps` has to beat Chromium to it and can use it once.
#   pass    what the ticket is exchanged for (302). Lives in the URL PATH,
#           /fileview/~<pass>/<abs path>, so the page's relative images, CSS and
#           scripts carry it without any cookie. Good for the file's FOLDER
#           (subtree), 12h, revoked by "log out everywhere".
#
# WHO READS THE FILE: the pass holder's own file agent, never nginx. The old
# cookie-gated /fileview/ location aliases / and reads as the nginx worker
# (www-data), which cannot enter a 0750 home at all -- so on a normal host it
# 403'd every file a user would actually open, login or not. nginx rewrites a
# pass URL to /api/fileview/raw/~<pass>/<path> and the manager streams it as
# the user, so the feature is per-user and needs no admin gate.
#
# Neither claim set has a `u`, so neither can ever verify as a session cookie.
FILEVIEW_TICKET_TTL = 60
FILEVIEW_PASS_TTL = 12 * 3600
_FILEVIEW_LOCAL = "http://127.0.0.1/fileview/"
_FILEVIEW_CSP = ("sandbox allow-scripts allow-forms allow-modals allow-popups "
                 "allow-popups-to-escape-sandbox allow-downloads")
_fileview_used = {}                 # ticket id -> expiry, so each redeems once
_fileview_lock = threading.Lock()


def _norm_uri_path(path):
    """Percent-decode and normalize a URI path the way nginx does before it
    picks a location (trailing slash kept). "/" when undecodable."""
    try:
        norm = posixpath.normpath(urllib.parse.unquote(path, errors="strict"))
        # POSIX lets normpath keep exactly two leading slashes; nginx
        # (merge_slashes) routes "//fileview/x" to `location /fileview/`. Left
        # alone, every startswith("/fileview/") gate below misses that spelling.
        if norm.startswith("//"):
            norm = "/" + norm.lstrip("/")
        if path.endswith("/") and not norm.endswith("/"):
            norm += "/"
        return norm
    except (UnicodeDecodeError, ValueError):
        return "/"


def _fileview_servable(path):
    """An absolute, normalized, dot-free path (the nginx dotfile rule, again)."""
    return (isinstance(path, str) and path.startswith("/")
            and posixpath.normpath(path) == path
            and not any(seg.startswith(".") for seg in path.split("/") if seg))


def _fileview_local_path(url):
    """The absolute file path a plain loopback /fileview/ URL names, else None."""
    if not isinstance(url, str) or not url.startswith(_FILEVIEW_LOCAL):
        return None
    rest = url[len(_FILEVIEW_LOCAL):].split("?", 1)[0].split("#", 1)[0]
    path = _norm_uri_path("/" + rest)
    if rest.startswith("~") or path == "/" or not _fileview_servable(path):
        return None
    if posixpath.dirname(path) == "/":
        return None             # its "folder" would be the whole filesystem
    return path


def _fileview_ticket(user, path):
    return _jwt_sign({"fvt": path, "fvu": user, "j": secrets.token_hex(8),
                      "exp": int(time.time()) + FILEVIEW_TICKET_TTL}, _session_secret())


def _fileview_pass(user, folder):
    return _jwt_sign({"fvd": folder, "fvu": user, "e": _user_token_epoch(user),
                      "exp": int(time.time()) + FILEVIEW_PASS_TTL}, _session_secret())


def _fileview_claims(token, key):
    """Claims of a live, well-formed ticket/pass, else None."""
    claims = _jwt_verify(token, _session_secret())
    try:
        if not claims or int(claims.get("exp", 0)) < int(time.time()):
            return None
    except (TypeError, ValueError):
        return None
    user = claims.get("fvu")
    if not (isinstance(user, str) and _USERNAME_RE.match(user)
            and _fileview_servable(claims.get(key))):
        return None
    return claims


def _fileview_redeem(ticket):
    """Exchange a one-time ticket for the pass URL of its file, else None."""
    claims = _fileview_claims(ticket, "fvt")
    if not claims or not isinstance(claims.get("j"), str):
        return None
    now = time.time()
    with _fileview_lock:
        for jti in [j for j, exp in _fileview_used.items() if exp < now]:
            del _fileview_used[jti]
        if claims["j"] in _fileview_used:
            return None
        _fileview_used[claims["j"]] = claims["exp"]
    path = claims["fvt"]
    token = _fileview_pass(claims["fvu"], posixpath.dirname(path))
    return "/fileview/~" + token + urllib.parse.quote(path)


def _is_loopback(ip):
    try:
        return ipaddress.ip_address(str(ip).strip()).is_loopback
    except ValueError:
        return False


def _fileview_on_host(handler):
    """Tickets and passes exist for the embedded Chromium, which runs on THIS
    host and talks to 127.0.0.1. A pass is visible to the page it opens
    (location.href), so a hostile HTML file could post it to someone else; bound
    to the host, it is then useless to anyone on the LAN or the internet.
    nginx overwrites X-Real-IP with the peer it accepted; a tunnel request also
    peers from loopback, so Cloudflare's own headers rule it out."""
    h = handler.headers
    if h.get("Cf-Connecting-Ip") or h.get("Cf-Ray") or h.get("Cf-Access-Jwt-Assertion"):
        return False
    real = h.get("X-Real-IP")
    return _is_loopback(real if real is not None else handler.client_address[0])


def _fileview_pass_request(uri):
    """(pass, path) when `uri` is a /fileview/~<pass>/<path> request, else None."""
    m = re.match(r"/(?:api/fileview/raw|fileview)/~([^/]+)(/.*)$",
                 _norm_uri_path(uri.split("?", 1)[0]))
    return (m.group(1), m.group(2)) if m else None


def _fileview_pass_user(token, path):
    """The pass holder when the pass is live and `path` sits inside the folder
    it names, else None. The holder's own file agent then reads the bytes, so
    Unix permissions still decide what can actually be opened."""
    claims = _fileview_claims(token, "fvd")
    if not claims or not _fileview_servable(path.rstrip("/") or "/"):
        return None
    try:
        if int(claims.get("e", -1)) < _user_token_epoch(claims["fvu"]):
            return None
    except (TypeError, ValueError):
        return None
    folder = claims["fvd"].rstrip("/")
    if not folder or not path.startswith(folder + "/"):
        return None
    return claims["fvu"], folder


def _fileview_pass_ok(token, path):
    return _fileview_pass_user(token, path) is not None


def _office_convert_to_pdf(src, user=None):
    """Convert `src` to PDF via headless LibreOffice **as `user`** (default: the
    current request's user), cached by realpath+mtime under that user's cache dir.
    Returns the cached PDF path, or None on failure. Serialized: LibreOffice locks
    its profile, so two conversions can't share one safely."""
    user = user or _ctx_user()
    soffice = shutil.which("soffice") or shutil.which("libreoffice")
    if not soffice:
        return None
    try:
        st = os.stat(src)
    except OSError:
        return None
    cache_dir = _office_cache_dir(user)
    key = hashlib.sha1(f"{src}:{int(st.st_mtime)}:{st.st_size}".encode()).hexdigest()
    cached = os.path.join(cache_dir, key + ".pdf")
    if os.path.isfile(cached):
        return cached
    with _office_convert_lock:
        if os.path.isfile(cached):       # another thread just made it
            return cached
        os.makedirs(cache_dir, exist_ok=True)
        _chown_app(cache_dir, user)
        _chown_app(os.path.dirname(cache_dir), user)
        env = _office_user_env(user)
        if env is None:
            return None
        try:
            p = subprocess.run(
                [soffice, "--headless", "--nologo", "--norestore",
                 "-env:UserInstallation=file://" + _office_convert_profile(user),
                 "--convert-to", "pdf", "--outdir", cache_dir, src],
                env=env, user=user, capture_output=True, text=True, timeout=120)
        except Exception:
            return None
        # LibreOffice writes <stem>.pdf into outdir; rename to the cache key.
        produced = os.path.join(cache_dir,
                                os.path.splitext(os.path.basename(src))[0] + ".pdf")
        if not os.path.isfile(produced):
            return None
        try:
            os.replace(produced, cached)
        except OSError:
            return None
        _chown_app(cached, user)
        return cached


def _ffprobe(src):
    """Probe `src` with ffprobe -> parsed JSON dict, or None. A dedicated wrapper
    so tests can monkeypatch it. Run as root (the manager) — _resolve_under_home
    has already fenced the path to the request user's home."""
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        p = subprocess.run(
            [ffprobe, "-v", "quiet", "-print_format", "json",
             "-show_format", "-show_streams", src],
            capture_output=True, text=True, timeout=30)
    except Exception:
        return None
    if p.returncode != 0:
        return None
    try:
        return json.loads(p.stdout)
    except (ValueError, TypeError):
        return None


def _video_probe_tracks(src):
    """ffprobe -> {video:{codec,width,height}, audio:[{ai,codec,lang,title}],
    subs:[{si,codec,lang,title}], duration}. `ai`/`si` are per-type stream indices
    for ffmpeg's -map 0:a:<ai> / 0:s:<si>; image-only subtitle streams are dropped
    from `subs` but still counted so kept text subs keep their true 0:s:N index."""
    data = _ffprobe(src)
    if not data:
        return None
    video, audio, subs = None, [], []
    ai = si = 0
    for s in data.get("streams", []):
        ct = s.get("codec_type")
        codec = s.get("codec_name", "") or ""
        if ct == "video":
            # Skip attached cover-art/thumbnail "video" streams.
            if video is None and codec not in ("mjpeg", "png", "bmp", "gif"):
                video = {"codec": codec, "width": s.get("width"),
                         "height": s.get("height")}
        elif ct == "audio":
            tags = s.get("tags") or {}
            audio.append({"ai": ai, "codec": codec,
                          "lang": tags.get("language", "") or "",
                          "title": tags.get("title", "") or ""})
            ai += 1
        elif ct == "subtitle":
            if codec in _VIDEO_TEXT_SUBS:
                tags = s.get("tags") or {}
                subs.append({"si": si, "codec": codec,
                             "lang": tags.get("language", "") or "",
                             "title": tags.get("title", "") or ""})
            si += 1
    try:
        duration = float((data.get("format") or {}).get("duration") or 0)
    except (TypeError, ValueError):
        duration = 0
    return {"video": video, "audio": audio, "subs": subs, "duration": duration}


def _video_prepared_path(src, aidx, user=None):
    """Build (once, cached) a browser-playable MP4 of `src` carrying video + the
    single audio track `aidx`. Lossless `-c copy` when the codecs are already
    browser-compatible (the H.264-in-MKV common case, ~instant), transcoding only
    what isn't. Returns the cached path or None. Serialized like the office cache."""
    user = user or _ctx_user()
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    try:
        st = os.stat(src)
    except OSError:
        return None
    tracks = _video_probe_tracks(src)
    if not tracks:
        return None
    vcodec = (tracks.get("video") or {}).get("codec", "")
    acodec = next((a["codec"] for a in tracks.get("audio", []) if a["ai"] == aidx), "")
    vc = (["-c:v", "copy"] if vcodec in _VIDEO_OK_VCODECS
          else ["-c:v", "libx264", "-preset", "veryfast", "-crf", "23",
                "-pix_fmt", "yuv420p"])
    ac = (["-c:a", "copy"] if acodec in _VIDEO_OK_ACODECS
          else ["-c:a", "aac", "-b:a", "192k"])
    cache_dir = _video_cache_dir(user)
    key = hashlib.sha1(
        f"{src}:{int(st.st_mtime)}:{st.st_size}:a{aidx}".encode()).hexdigest()
    cached = os.path.join(cache_dir, key + ".mp4")
    if os.path.isfile(cached):
        return cached
    with _video_key_lock(key + ".mp4"):
        if os.path.isfile(cached):
            return cached
        os.makedirs(cache_dir, exist_ok=True)
        _chown_app(cache_dir, user)
        _chown_app(os.path.dirname(cache_dir), user)
        tmp = cached + ".tmp.mp4"
        cmd = ([ffmpeg, "-y", "-i", src, "-map", "0:v:0", "-map", "0:a:%d" % aidx]
               + vc + ac + ["-movflags", "+faststart", tmp])
        try:
            p = subprocess.run(cmd, capture_output=True, text=True,
                               timeout=_VIDEO_PREP_TIMEOUT)
        except Exception:
            _rm_quiet(tmp)
            return None
        if p.returncode != 0 or not os.path.isfile(tmp):
            _rm_quiet(tmp)
            return None
        try:
            os.replace(tmp, cached)
        except OSError:
            _rm_quiet(tmp)
            return None
        _chown_app(cached, user)
        _video_cache_prune(cache_dir, keep=cached)   # bound the cache (LRU eviction)
        return cached


def _ffmpeg_extract_subs(src, sidx, user=None):
    """Extract subtitle stream `sidx` (per-type) to a cached WebVTT file. Returns
    the path or None."""
    user = user or _ctx_user()
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return None
    try:
        st = os.stat(src)
    except OSError:
        return None
    cache_dir = _video_cache_dir(user)
    key = hashlib.sha1(
        f"{src}:{int(st.st_mtime)}:{st.st_size}:s{sidx}".encode()).hexdigest()
    cached = os.path.join(cache_dir, key + ".vtt")
    if os.path.isfile(cached):
        return cached
    with _video_key_lock(key + ".vtt"):
        if os.path.isfile(cached):
            return cached
        os.makedirs(cache_dir, exist_ok=True)
        _chown_app(cache_dir, user)
        _chown_app(os.path.dirname(cache_dir), user)
        tmp = cached + ".tmp.vtt"
        cmd = [ffmpeg, "-y", "-i", src, "-map", "0:s:%d" % sidx, "-f", "webvtt", tmp]
        try:
            p = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
        except Exception:
            _rm_quiet(tmp)
            return None
        if p.returncode != 0 or not os.path.isfile(tmp):
            _rm_quiet(tmp)
            return None
        try:
            os.replace(tmp, cached)
        except OSError:
            _rm_quiet(tmp)
            return None
        _chown_app(cached, user)
        return cached


def _rm_quiet(path):
    try:
        os.unlink(path)
    except OSError:
        pass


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


def _uncompilable_sources():
    """Names of server/*.py that fail to compile, newest code on disk. Uses
    compile(), NOT ast.parse: `'continue' not properly in loop` is a COMPILE-time
    error that parses cleanly, and that exact class already slipped past an
    ast.parse gate in this project once."""
    bad = []
    d = os.path.join(REPO_DIR, "server")
    try:
        names = sorted(n for n in os.listdir(d) if n.endswith(".py"))
    except OSError:
        return bad
    for n in names:
        try:
            with open(os.path.join(d, n), "rb") as f:
                compile(f.read(), n, "exec")
        except (SyntaxError, ValueError):
            bad.append(n)
        except OSError:
            pass
    return bad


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


_URL_BAD_CHARS = ('"', "'", ";", "`", "$", "(", ")", "\n", "\\")


def _valid_browser_url(url):
    """True if `url` is safe to hand to `chromium <url>` via a shell. Rejects
    anything that isn't http(s) or contains shell metacharacters — the command
    is built into an `su -c` string, so an unsanitized URL is a shell-injection
    vector. Kept as a pure function so it can be unit-tested in isolation."""
    if not url or not url.startswith(("http://", "https://")):
        return False
    return not any(c in url for c in _URL_BAD_CHARS)


_WIN_ID_RE = re.compile(r"^0x[0-9a-fA-F]{1,16}$")


def _valid_x_window_id(wid):
    """True if `wid` is a wmctrl window id (0x-prefixed hex). The id is passed
    to `wmctrl -i -a/-c <id>` as a subprocess argv element (not a shell string),
    but validating it keeps a malformed value from reaching wmctrl at all. Pure
    function so it can be unit-tested in isolation."""
    return bool(wid and _WIN_ID_RE.match(wid))


def _valid_launch_cmd(cmd):
    """True if `cmd` is acceptable to run on the xpra display. The command is the
    user's own shell command (they already have a terminal as this user, so this
    is no privilege escalation) — we only reject empty, over-long, or commands
    with NUL / newlines that would split the `su -c` string into extra commands."""
    if not cmd or len(cmd) > 1024:
        return False
    return "\n" not in cmd and "\r" not in cmd and "\x00" not in cmd


def _launch_prog(cmd):
    """The program token of a shell command, skipping a leading `env` and any
    VAR=val assignments (e.g. 'env FOO=1 eog x.jpg' -> 'eog', 'A=b /snap/bin/x'
    -> '/snap/bin/x'). Pure function — used to decide which D-Bus session a
    launched app gets (snap apps need the real user bus; others get the private
    apps bus)."""
    try:
        toks = shlex.split(cmd)
    except ValueError:
        toks = cmd.split()
    i = 0
    while i < len(toks):
        t = toks[i]
        if os.path.basename(t) == "env" or re.match(r"^[A-Za-z_][A-Za-z0-9_]*=", t):
            i += 1
            continue
        break
    return toks[i] if i < len(toks) else ""


def _safe_upload_name(name):
    # Browsers may send "C:\\fakepath\\foo.jpg" or "../etc/passwd".
    # Strip any directory components and disallowed characters.
    name = (name or "").replace("\\", "/").split("/")[-1].strip()
    name = re.sub(r"[\x00-\x1f]", "", name)
    if not name or name in (".", ".."):
        name = "upload"
    return name[:255]


def _unique_path(path):
    if not os.path.exists(path):
        return path
    base, ext = os.path.splitext(path)
    for i in range(1, 10000):
        cand = f"{base}-{i}{ext}"
        if not os.path.exists(cand):
            return cand
    raise _MultipartError("destination exists, too many collisions")


def _open_unique(path):
    """Open `path` for exclusive write (O_EXCL), falling back to `path-1`,
    `path-2`, … on collision. Closes the _unique_path check-then-open TOCTOU:
    two concurrent uploads of the same name could both pick the same free path
    and one clobber the other. Returns (file-object, actual-path)."""
    base, ext = os.path.splitext(path)
    for i in range(0, 10000):
        cand = path if i == 0 else f"{base}-{i}{ext}"
        try:
            return os.fdopen(os.open(cand, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o644), "wb"), cand
        except FileExistsError:
            continue
    raise _MultipartError("destination exists, too many collisions")


class _BoundaryReader:
    """Streams the body of one multipart part, stopping at the next boundary.
    Reads chunks from `src` while always holding back enough bytes to detect
    the boundary mid-chunk. On exhaustion, `done` becomes True and `next_term`
    tells the outer loop whether more parts follow (\\r\\n) or this was the
    closing boundary (--)."""
    def __init__(self, src, boundary):
        self._src = src
        self._sep = b"\r\n" + boundary
        self._buf = b""
        self.done = False
        self.next_term = b""
        self.leftover = b""   # bytes past the boundary; belong to next part

    def read(self, _size=-1):
        # Invariant: only return b"" when self.done is True (so callers like
        # shutil.copyfileobj loop until the part is fully drained).
        while not self.done:
            idx = self._buf.find(self._sep)
            if idx != -1:
                out = self._buf[:idx]
                tail = idx + len(self._sep)
                while len(self._buf) < tail + 2:
                    more = self._src.read(2)
                    if not more:
                        raise _MultipartError("unexpected EOF after boundary")
                    self._buf += more
                self.next_term = self._buf[tail:tail + 2]
                self.leftover = self._buf[tail + 2:]
                self._buf = b""
                self.done = True
                return out
            keep = len(self._sep)
            if len(self._buf) > keep:
                out = self._buf[:-keep]
                self._buf = self._buf[-keep:]
                return out
            chunk = self._src.read(65536)
            if not chunk:
                raise _MultipartError("unexpected EOF in part body")
            self._buf += chunk
        return b""


def _iter_multipart_files(src, boundary):
    """Yield (filename, file-like) for each file part in the multipart body."""
    # Discard prelude up to first boundary.
    buf = b""
    while True:
        chunk = src.read(65536)
        if not chunk:
            raise _MultipartError("empty body")
        buf += chunk
        idx = buf.find(boundary)
        if idx != -1:
            # Need 2 bytes after to know if it's the only/last boundary.
            while len(buf) < idx + len(boundary) + 2:
                more = src.read(2)
                if not more:
                    raise _MultipartError("truncated boundary")
                buf += more
            term = buf[idx + len(boundary):idx + len(boundary) + 2]
            if term == b"--":
                return  # empty form
            # Push remaining bytes back into a tiny in-memory stream so the
            # part header parser sees them along with the next read().
            leftover = buf[idx + len(boundary) + 2:]
            src = _PrependedReader(leftover, src)
            break

    while True:
        # Read headers up to blank line.
        headers = b""
        while b"\r\n\r\n" not in headers:
            chunk = src.read(4096)
            if not chunk:
                raise _MultipartError("truncated headers")
            headers += chunk
        head, _, rest = headers.partition(b"\r\n\r\n")
        src = _PrependedReader(rest, src)
        disposition = ""
        for line in head.split(b"\r\n"):
            if line.lower().startswith(b"content-disposition:"):
                disposition = line.decode("utf-8", "replace")
                break
        reader = _BoundaryReader(src, boundary)
        fn_match = re.search(r'filename="([^"]*)"', disposition)
        if fn_match:
            yield fn_match.group(1), reader
        # Drain anything the consumer didn't read (and drain non-file fields).
        while not reader.done:
            if not reader.read():
                break
        if reader.next_term == b"--":
            return
        # Carry over any bytes the reader buffered past the boundary so the
        # next part's headers see a contiguous stream.
        src = _PrependedReader(reader.leftover, src)


class _PrependedReader:
    """Wrap a stream so its first reads yield `head` before falling through."""
    def __init__(self, head, src):
        self._head = head
        self._src = src

    def read(self, size=-1):
        if self._head:
            if size < 0 or size >= len(self._head):
                out = self._head
                self._head = b""
                return out
            out = self._head[:size]
            self._head = self._head[size:]
            return out
        return self._src.read(size if size > 0 else 65536)


class _LimitedReader:
    """Cap reads from a socket-like stream at exactly Content-Length bytes.
    Without this, reads past the body length block forever on a keep-alive
    socket — there is no EOF signal until the client closes."""
    def __init__(self, src, length):
        self._src = src
        self._left = length

    def read(self, size=-1):
        if self._left <= 0:
            return b""
        if size is None or size < 0 or size > self._left:
            size = self._left
        data = self._src.read(size)
        self._left -= len(data)
        return data


_SPEED_TEST_MAX_BYTES = 16 * 1024 * 1024
_SPEED_TEST_PAYLOAD = memoryview(os.urandom(256 * 1024))
_SPEED_TEST_SLOTS = threading.BoundedSemaphore(4)


class Handler(http.server.BaseHTTPRequestHandler):
    def _handle_speed_test(self):
        upload = self.command == "POST"
        if upload:
            size_arg = self.headers.get("Content-Length", "")
            if self.headers.get("Transfer-Encoding") or self.headers.get_content_type() != "application/octet-stream":
                return self._json(400, {"error": "expected a binary upload with a known length"})
        else:
            query = self.path.partition("?")[2]
            size_arg = query.removeprefix("bytes=") if query.startswith("bytes=") else ""
            if not query:
                self.send_response(204)
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                return

        if not re.fullmatch(r"[0-9]{1,8}", size_arg) or int(size_arg) < 1:
            return self._json(400, {"error": "expected a positive byte count"})
        size = int(size_arg)
        if size > _SPEED_TEST_MAX_BYTES:
            return self._json(413, {"error": "speed test sample is too large"})
        if not _SPEED_TEST_SLOTS.acquire(blocking=False):
            return self._json(429, {"error": "speed test is busy"})

        # Bound the total transfer time as well as memory, even if a slow
        # client keeps making enough progress to evade an idle timeout.
        deadline = time.monotonic() + 20
        self.close_connection = True
        try:
            if not upload:
                self.connection.settimeout(20)
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(size))
                self.send_header("Cache-Control", "no-store, no-transform")
                self.send_header("X-Accel-Buffering", "no")
                self.end_headers()

            remaining = size
            while remaining:
                seconds_left = deadline - time.monotonic()
                if seconds_left <= 0:
                    return
                self.connection.settimeout(seconds_left)
                chunk_size = min(remaining, len(_SPEED_TEST_PAYLOAD))
                if upload:
                    chunk = self.rfile.read1(chunk_size)
                    if not chunk:
                        return self._json(400, {"error": "incomplete speed test upload"})
                    remaining -= len(chunk)
                else:
                    self.wfile.write(_SPEED_TEST_PAYLOAD[:chunk_size])
                    remaining -= chunk_size
            if upload:
                return self._json(200, {"bytes": size})
        except OSError:
            # A canceled or timed-out transfer ends when this connection closes.
            pass
        finally:
            _SPEED_TEST_SLOTS.release()

    def _get_running_terminals(self):
        # 2s TTL, per-user: both /api/system/status and /api/terminals/status poll
        # this, and each miss forks `systemctl list-units`. Scoped to the request
        # user so each user sees only their own running terminals.
        user = _ctx_user()
        return _cached("running_terminals:" + user, 2.0,
                       lambda: _list_running_terminals(user))

    def _get_system_status(self, wall_fresh=WALL_POWER_FRESH, want_procs=True):
        # Collection lives in system_status.py; inject the running-terminal
        # list and the shared _cached memoizer (terminal start/stop
        # invalidates its running_terminals entry). Guarded so an unexpected
        # /proc/sysfs hiccup degrades to a 200 with an error, not a 500.
        try:
            st = system_status.get_system_status(
                self._get_running_terminals(), _cached, want_procs=want_procs)
        except Exception as e:
            log.warning("system status collection failed: %s", e)
            return {"error": "status unavailable: %s" % e}
        # Wall power rides along rather than living in system_status.get_system_status():
        # it is the one reading that must not be produced on a request thread
        # (it is an HTTP call to a plug on the LAN), so it is served from a
        # refresh-ahead memo here. Omitted entirely when unconfigured or stale —
        # the key's ABSENCE is what makes the Monitor say "--" rather than 0W.
        if isinstance(st, dict):
            wall_sample = _wall_power_sample(wall_fresh)
            wall = wall_sample.get("w") if wall_sample else None
            wall_age = max(0, time.time() - wall_sample.get("fetched", 0)) if wall_sample else None
            if wall is not None:
                st["wall_power_w"] = wall
                st.setdefault("power_sample_age_s", {})["wall"] = round(wall_age, 1)
            # Whether a plug is CONFIGURED, which is a different question from
            # whether it answered. The Monitor needs both to be honest: an
            # unreachable plug keeps its row showing '--' (there is a meter, it
            # is quiet), while an address cleared in Config retires the row.
            # Reading alone cannot tell those apart, and now that the address is
            # editable at runtime the difference is one a user can create.
            #
            # Sent even when false, unlike every other key here. Its ABSENCE has
            # to keep meaning "a manager too old to answer the question", or a
            # page that outlived a deploy could not tell "no plug" from "old
            # server" and would strand the row it can no longer explain.
            st["wall_plug"] = bool(_cached("power_plug", 5.0, _read_power_plug))
            # The chart's series is sent even when the latest reading is stale:
            # it is placed on the device's clock, so an outage has to show as a
            # gap of the right WIDTH at the right PLACE. Withholding it would
            # hide exactly the thing the history exists to make visible.
            series = _wall_series()
            if series is not None:
                st["wall_series"] = series
            # Record BEFORE the per-user process filtering below: the history is
            # host-wide and keeps no process data at all, so it must not vary
            # with who happened to trigger this collection.
            # The taskbar may display a cached wall reading up to a minute old.
            # Do not pair it with a fresh GPU reading in the persisted history;
            # the recorder's own background sample uses a fresh plug fetch.
            if (wall_age is not None and wall_age > METRICS_POWER_PAIR_MAX_DELAY) and "wall_power_w" in st:
                record_st = dict(st)
                record_st.pop("wall_power_w")
                _hist_note(record_st)
            else:
                _hist_note(st)
            # One host-time window for all power lines. Client poll arrival and
            # the plug's device-clock series must never share an index axis.
            if want_procs:
                h = _hist_open()
                if h is not None:
                    with _hist_lock:
                        st["power_series"] = h.window(time.time(), 120, 60,
                            ["cpu_power_w", "gpu_power_w", "wall_power_w"])
        # Multi-user: the top-processes list carries every user's process names —
        # a non-admin sees only their OWN processes; an ADMIN (VIBETOP_ADMINS, e.g.
        # the human operator on a prod host where APP_USER is the no-login service
        # account) sees ALL of them. Gate on _is_admin, NOT `!= APP_USER`: the
        # latter wrongly filtered the admin too, hiding the real CPU hogs (root/
        # other-user jobs) so the Monitor surfaced the admin's own idle process
        # (e.g. claude) as the top one. CPU/MEM/GPU aggregates stay visible to all.
        me = _ctx_user()
        if isinstance(st, dict) and st.get("processes") and not _is_admin(me):
            st = dict(st)
            st["processes"] = [p for p in st["processes"] if p.get("user") == me]
        return st

    def _read_body(self, max_len):
        """Read the request body bounded by Content-Length. Returns the bytes,
        or None if the header is missing/non-numeric/over `max_len` — so a bad
        header can't crash the handler thread (a bare `int(...)` raised
        ValueError) — and times out a stalled read (30s) instead of blocking the
        thread forever when a client's Content-Length exceeds what it sends."""
        try:
            length = int(self.headers.get("Content-Length", 0) or 0)
        except (TypeError, ValueError):
            return None
        if length < 0 or length > max_len:
            return None
        if length == 0:
            return b""
        try:
            self.connection.settimeout(30)
            return self.rfile.read(length)
        except (OSError, socket.timeout):
            return None
        finally:
            try:
                self.connection.settimeout(None)
            except OSError:
                pass

    def _via_cf_access(self):
        """Did this request arrive through Cloudflare Access (the tunnel), rather
        than straight off the LAN?

        Only the shell's Logout button uses it: signing out should also end the
        Cloudflare session, but `/cdn-cgi/access/logout` is handled at Cloudflare's
        edge and only exists there — on the LAN nothing is in front of nginx, so
        that path falls through to a static loggedout.html dead end. So the button
        asks here and picks its destination.

        Access injects these on every request it forwards; a LAN client has
        neither. They are trivially spoofable by a LAN client, and deliberately not
        trusted for anything: the worst a forgery buys you is your own logout
        landing on a different page. Never gate authorization on this.
        """
        return bool(self.headers.get("Cf-Access-Jwt-Assertion")
                    or self.headers.get("Cf-Access-Authenticated-User-Email"))

    def _csrf_ok(self):
        """Reject cross-site browser POSTs. State-changing endpoints (launch a
        command, reset, update, upload) have no application-layer auth — the trust
        model is Cloudflare Access + a trusted LAN. But that leaves them open to a
        CSRF: a malicious page the user visits can fetch() the LAN/origin manager
        (json.loads of the raw body sidesteps a CORS preflight, and the browser
        still attaches the user's Access cookie). So when a browser DOES send an
        Origin, require it to match this request's Host. Requests with no Origin
        (curl/the operational CLI, the OnlyOffice container's server-side
        callback, health tooling) are unaffected — they aren't browser contexts
        and aren't a CSRF vector."""
        origin = self.headers.get("Origin")
        if not origin:
            return True
        return self._same_external_origin(origin)

    def _same_external_origin(self, value):
        try:
            origin = urllib.parse.urlsplit(value)
            external = urllib.parse.urlsplit(
                ("https" if self._req_is_https() else "http") + "://" + self.headers.get("Host", ""))
            def key(url):
                return (url.scheme, url.hostname, url.port or (443 if url.scheme == "https" else 80))
            return (origin.scheme in ("http", "https") and not origin.username
                    and not origin.password and key(origin) == key(external))
        except ValueError:
            return False

    def _browser_request_ok(self, path, method=None):
        """Siblings are same-site but cannot use the authenticated control plane.

        Allow inbound top-level GET documents so links/bookmarks still work. API
        reads can mutate state, so they do not receive that navigation exception.
        Explicit server callbacks remain in the existing public-path allowlist.
        """
        method = method or self.command
        upgrade = self.headers.get("X-Original-Upgrade", self.headers.get("Upgrade", ""))
        if upgrade.lower() == "websocket":
            return (self._csrf_ok() and self.headers.get("Sec-Fetch-Site")
                    not in ("same-site", "cross-site"))
        top_navigation = (method in ("GET", "HEAD") and not path.startswith("/api/")
                          and self.headers.get("Sec-Fetch-Mode") == "navigate"
                          and self.headers.get("Sec-Fetch-Dest") == "document")
        site = self.headers.get("Sec-Fetch-Site", "")
        if site in ("same-site", "cross-site"):
            return top_navigation
        if not self._csrf_ok():
            return top_navigation
        if site in ("same-origin", "none"):
            return True
        referer = self.headers.get("Referer")
        if referer:
            return self._same_external_origin(referer) or top_navigation
        # Modern HTTPS browsers supply Fetch Metadata; fail closed when a
        # sibling deliberately suppresses Referer. Local HTTP operational clients
        # retain the normal signed-cookie authentication path.
        return bool(self.headers.get("Origin")) or not self._req_is_https()

    # ---- Auth (Phase 1): PAM login + session cookie ------------------------
    def _cookie_value(self, name):
        raw = self.headers.get("Cookie")
        if not raw:
            return None
        # Duplicate names can be planted by a sibling Domain cookie. Never
        # let parser ordering choose an authenticated identity.
        if sum(part.strip().split("=", 1)[0] == name for part in raw.split(";")) != 1:
            return None
        try:
            jar = http.cookies.SimpleCookie(raw)
        except http.cookies.CookieError:
            return None
        m = jar.get(name)
        return m.value if m else None

    def _session_user(self):
        """The authenticated Linux username for this request, or None."""
        tok = self._cookie_value(SECURE_SESSION_COOKIE if self._req_is_https() else SESSION_COOKIE)
        return _verify_session(tok) if tok else None

    def _bind_request_user(self):
        """Bind this request's authenticated Linux user into the thread-local
        context so the per-user path helpers (_ctx_home) resolve under their home.
        Cookieless requests (loopback admin, the OnlyOffice container) fall back to
        APP_USER. Re-set per request so a keep-alive connection can't leak identity
        between requests on the same thread."""
        try:
            _req_ctx.user = self._session_user()
        except Exception:
            _req_ctx.user = None

    def _require_admin(self):
        """Guard for operator-only subsystems (Claude-usage, Update). Requires an
        authenticated admin SESSION — it gates on `_session_user()` (the verified
        cookie), NOT `_ctx_user()` (which falls back to APP_USER for cookieless
        requests). That fallback must never grant operator access: on a multi-user
        host a local tenant can reach the manager's loopback port directly
        (bypassing nginx's auth_request) with no cookie, and admitting that as
        APP_USER would let them trigger a root redeploy / toggle the admin's proxy.
        Returns True if allowed; else writes 403 and returns False."""
        u = self._session_user()
        if u and _is_admin(u):
            return True
        log.warning("admin-only %s denied for user %s", self.path, u or "<anon>")
        self._json(403, {"error": "this feature is available to the operator only "
                                  "(not yet per-user)"})
        return False

    def _require_authed(self):
        """Guard for endpoints that execute a command / act on a specific user's
        session (Browser + X11 launch/type/key/shape/activate/close). A valid login
        session is mandatory — there is NO APP_USER fallback here, because a
        cookieless request reaching this loopback server came directly from a local
        tenant (nginx's auth_request would have 401'd an unauthenticated proxy
        request before it ever reached us), and acting as APP_USER for it is a
        tenant->operator command-execution escalation. Returns the authenticated
        username, or writes 401 and returns None."""
        u = self._session_user()
        if u:
            return u
        log.warning("auth-required %s rejected (no session)", self.path)
        self._json(401, {"error": "authentication required"})
        return None

    def _require_sudo(self):
        """Guard for the Config admin app (idle policy + user management). Gates on
        real OS sudo membership (_can_sudo), NOT VIBETOP_ADMINS — these endpoints do
        OS-level user/password ops. Returns True if allowed; else writes 403.

        Gates on `_session_user()`, NOT `_ctx_user()`, for exactly the reason
        _require_admin spells out above: _ctx_user() falls back to APP_USER for a
        cookieless request, and a local tenant can reach the manager's loopback
        port directly, bypassing nginx's auth_request. That is inert on this host
        because APP_USER is the no-login `vibetop` account, which is not in
        `sudo` — but server/install.sh explicitly supports a home-owned install
        where APP_USER *is* the operator and therefore *is* a sudoer, and there
        the fallback would hand a cookieless caller every endpoint here,
        including resetting the admin's Linux password."""
        u = self._session_user()
        if u and _can_sudo(u):
            return True
        log.warning("sudo-only %s denied for user %s", self.path, u or "<no session>")
        self._json(403, {"error": "this feature requires sudo privileges"})
        return False

    def _req_is_https(self):
        # nginx forwards the original scheme; over the tunnel/TLS it's https.
        return self.headers.get("X-Forwarded-Proto", "").lower() == "https"

    def _handle_login(self):
        """POST {username,password} -> PAM auth -> set a signed 7-day cookie."""
        body = self._read_body(64 * 1024)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        user = data.get("username", "")
        pw = data.get("password", "")
        if not isinstance(user, str) or not isinstance(pw, str) or not user or not pw:
            return self._json(400, {"error": "username and password required"})
        src = self.address_string()
        # VALIDATE BEFORE RECORDING. The old order called the tracker with the
        # raw submitted string, so every unique junk name — of any length — got a
        # map entry before anyone checked whether it could even be a login name.
        # Reject the malformed shape first and it never reaches the books.
        if not _USERNAME_RE.match(user) or len(pw) > 1024:
            _login_record_fail(None, src)         # counts against the SOURCE only
            time.sleep(0.5)
            return self._json(401, {"error": "invalid credentials"})
        if _login_src_blocked(src):
            log.warning("login refused: too many failures from %s", src)
            time.sleep(0.5)
            return self._json(429, {"error": "too many failed attempts — "
                                             "try again in a few minutes"})
        # A brake, not a lock: the correct password always gets through, so an
        # attacker cannot deny a known user their login by guessing at them.
        time.sleep(_login_delay(user))
        ok = False
        try:
            ok = bool(_authenticate(user, pw))
        except Exception as e:                    # never let an auth backend error 500
            log.warning("auth backend error for %r: %s", user, e)
        if not ok:
            _login_record_fail(user, src)
            log.warning("failed login for %r from %s", user, src)
            return self._json(401, {"error": "invalid credentials"})
        _login_clear(user, src)                   # reset on success
        tok = _sign_session(user)
        cookie_name = SECURE_SESSION_COOKIE if self._req_is_https() else SESSION_COOKIE
        # Priority=High: Browser Lite realms share this registrable domain, and
        # Chromium evicts lower-priority cookies first when a site exceeds its cap.
        cookie = (f"{cookie_name}={tok}; Path=/; HttpOnly; SameSite=Lax; "
                  f"Max-Age={SESSION_TTL}; Priority=High")
        if self._req_is_https():
            cookie += "; Secure"
        payload = json.dumps({"ok": True, "user": user}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Set-Cookie", cookie)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)
        log.info("login ok: %s", user)

    def _clear_session_cookie(self, payload=b'{"ok": true}'):
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Set-Cookie",
                         f"{SESSION_COOKIE}=; Path=/; HttpOnly; Max-Age=0")
        if self._req_is_https():
            self.send_header("Set-Cookie",
                             f"{SECURE_SESSION_COOKIE}=; Path=/; HttpOnly; Secure; Max-Age=0")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def _handle_logout(self):
        # This device only: clear the vt_session cookie. Other devices/tokens for
        # the same user stay valid until they expire (stateless-cookie auth).
        if not self._browser_request_ok("/api/logout"):
            return self._json(403, {"error": "cross-origin request rejected"})
        token = self._cookie_value(SECURE_SESSION_COOKIE if self._req_is_https() else SESSION_COOKIE)
        user = _verify_session(token) if token else None
        try:
            if user:
                bridge = browser_proxy.configured(_user_token_epoch)
                if bridge:
                    claims = _jwt_verify(token, _session_secret())
                    bridge.runtime.revoke_device(token, expires=claims["exp"])
        except Exception:
            # A broken optional runtime must never prevent desktop sign-out.
            # Invalidate the user's old credentials if durable device revocation
            # could not be recorded, then close any remaining browser streams.
            log.exception("Browser Lite device revocation failed for %s", user)
            if user:
                _bump_token_epoch(user)
                try:
                    uid = pwd.getpwnam(user).pw_uid
                except KeyError:
                    return  # Deleted Linux account; finally still clears cookie.
                for suffix in ("socket", "service"):
                    with contextlib.suppress(OSError, subprocess.SubprocessError):
                        units = [f"vibetop-browser-proxy-{uid}-{kind}.{suffix}" for kind in ("rewrite", "egress")]
                        subprocess.run(["systemctl", "stop", *units], capture_output=True, timeout=30)
        finally:
            self._clear_session_cookie()

    def _revoke_browser_user(self, user, invalidate_main=False):
        bumped = False
        def invalidate():
            nonlocal bumped
            if not bumped:
                _bump_token_epoch(user)
                bumped = True
        try:
            bridge = browser_proxy.configured(_user_token_epoch)
            if bridge:
                bridge.runtime.revoke(pwd.getpwnam(user).pw_uid, invalidate if invalidate_main else lambda: None)
            elif invalidate_main:
                invalidate()
        except Exception:
            log.exception("Browser Lite user revocation failed for %s", user)
            invalidate()
            try:
                uid = pwd.getpwnam(user).pw_uid
            except KeyError:
                return  # Deleted Linux account: main credentials are revoked.
            # A broken optional installation cannot retain active streams or
            # prevent main-session revocation. Close activation listeners first.
            for suffix in ("socket", "service"):
                with contextlib.suppress(OSError, subprocess.SubprocessError):
                    units = [f"vibetop-browser-proxy-{uid}-{kind}.{suffix}" for kind in ("rewrite", "egress")]
                    subprocess.run(["systemctl", "stop", *units], capture_output=True, timeout=30)

    def _handle_logout_all(self):
        # Everywhere: bump the user's token epoch so EVERY issued session for them
        # is rejected on its next request (this device's cookie is cleared too).
        # Requires a valid session (never falls back to APP_USER) so an anonymous
        # request can't invalidate the operator.
        user = self._session_user()
        if not user:
            return self._json(401, {"error": "not signed in"})
        self._revoke_browser_user(user, invalidate_main=True)
        browser_lite.stop(user)
        log.info("logout-all: %s (all sessions invalidated)", user)
        self._clear_session_cookie()

    def _ensure_user_terminal(self, user, n):
        """Return the per-user port for terminal N, starting the terminal (as the
        user) if it isn't already running. Idempotent + cheap on the hot path: the
        running set is cached ~2s, so only a genuine cold /tN/ triggers a start."""
        port = _user_term_port(user, n)
        running = _cached("running_terminals:" + user, 2.0,
                          lambda: _list_running_terminals(user))
        # "Running" means a live ttyd; also check its session daemon, or a
        # daemon that died under it (OOM kill) is never restarted — see
        # _start_user_terminal. Cached like the running set.
        sess_unit = _term_units(user, n)[0]
        if n not in running or not _cached(
                f"term_sess_alive:{user}:{n}", 2.0, lambda: _unit_alive(sess_unit)):
            ok, res = _start_user_terminal(user, n)
            _cache.pop("running_terminals:" + user, None)
            _cache.pop(f"term_sess_alive:{user}:{n}", None)
            if not ok:
                log.warning("authcheck: start terminal %s-%d failed: %s", user, n, res)
        return port

    def _ensure_user_xpra(self, user, kind):
        """Return the user's `kind` (browser|x11) xpra port, starting it on demand.
        Memoized ~5s so the hot asset requests don't re-check systemd each time."""
        def _start():
            ok, res = _start_user_xpra(user, kind)
            if not ok:
                log.warning("authcheck: start %s xpra for %s failed: %s", kind, user, res)
                return None
            return res
        return _cached(f"xpra_port:{kind}:" + user, 5.0, _start)

    def _handle_authcheck(self):
        """nginx auth_request target. Allows public paths (the allowlist) through
        regardless of cookie; otherwise requires a valid session and returns the
        username in X-Vibetop-User. For a /tN/ request it also resolves (and
        cold-starts) the user's per-user terminal port in X-Term-Port, which nginx
        routes to. 401 when unauthenticated on a gated path."""
        orig = self.headers.get("X-Original-URI", "")
        if _is_public_path(orig):
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        # A /fileview/~<pass>/ request is authorized by the pass alone: the
        # embedded Chromium has no session, and the page's own images and
        # scripts arrive cross-site (the page is CSP-sandboxed), which
        # _browser_request_ok would refuse. Read-only methods, nothing else.
        fv = _fileview_pass_request(orig)
        if fv is not None:
            ok = (self.headers.get("X-Original-Method", "GET") == "GET"
                  and _fileview_on_host(self) and _fileview_pass_ok(*fv))
            self.send_response(200 if ok else 403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if not self._browser_request_ok(orig.split("?", 1)[0],
                                        self.headers.get("X-Original-Method", "GET")):
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        user = self._session_user()
        if not user:
            self.send_response(401)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        path = orig.split("?", 1)[0]
        # DECODE AND NORMALIZE before any routing or gating decision, because
        # nginx already did. nginx percent-decodes the URI BEFORE matching a
        # location, so `/%66ileview/etc/hostname` routes to `location /fileview/`
        # — while this handler compared the RAW string and its
        # `startswith("/fileview/")` gate missed it entirely. Verified live: as a
        # non-admin, `/fileview/etc/hostname` returned 403 and
        # `/%66ileview/etc/hostname` returned 200 with the file's contents.
        #
        # The same skew applied to the /tN/ and /browser/ port resolution below,
        # which decides which backend nginx is handed — so this re-aligns what we
        # authorize with what actually gets served.
        #
        # `_is_public_path(orig)` above deliberately stays on the RAW string: it
        # is an exact-match allowlist, so decoding could only ever let an encoded
        # spelling match a public path. Raw fails closed there; normalized fails
        # closed here.
        # normpath STRIPS A TRAILING SLASH, and several checks below are
        # `startswith("/browser/")`-shaped — so normalizing naively turned
        # "/browser/" into "/browser" and matched none of them. That broke
        # Browser and X11 routing outright (500s, caught by smoke).
        # _norm_uri_path puts the slash back, collapses a doubled leading
        # slash the way nginx does, and answers "/" for an undecodable path
        # (nothing matches, everything gated). ONE normaliser for every gate.
        path = _norm_uri_path(path)
        # /fileview/ serves raw files as the nginx worker (APP_USER's tree, shared
        # embedded Browser) -> operator only until it's per-user (Phase 3c). Gate on
        # _is_admin, NOT `user != APP_USER`: on prod APP_USER is the no-login service
        # account (`vibetop`) while the human operator logs in as a named admin, so
        # `!= APP_USER` denied EVERY real session (feature dead). The named admins
        # (VIBETOP_ADMINS) are exactly who should reach it.
        if (path == "/fileview" or path.startswith("/fileview/")) and not _is_admin(user):
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("X-Vibetop-User", user)
        m = re.match(r"/t(\d+)(?:/|$)", path)
        if m:
            n = int(m.group(1))
            if 1 <= n <= MAX_INSTANCE:
                try:
                    self.send_header("X-Term-Port", str(self._ensure_user_terminal(user, n)))
                except Exception as e:
                    log.warning("authcheck: term-port resolve failed: %s", e)
        elif path.startswith("/browser/") or path.startswith("/x11-display/"):
            kind = "browser" if path.startswith("/browser/") else "x11"
            try:
                port = self._ensure_user_xpra(user, kind)
                if port:
                    self.send_header("X-App-Port", str(port))
            except Exception as e:
                log.warning("authcheck: %s-port resolve failed: %s", kind, e)
        self.send_header("Content-Length", "0")
        self.end_headers()


    def _api_gate(self):
        """ONE authentication gate for the whole /api surface.

        Fixing these endpoint by endpoint kept missing one: v1.19.106 did
        /api/fs/*, v1.19.114 did its siblings, and a sweep right after that
        still found `POST /api/terminals/{n}/start` starting a shell as the
        service account and /api/notes reading and writing its home. The rule
        is structural, so the check is too: on THIS socket a cookieless caller
        is a local tenant (nginx's auth_request would have 401'd a proxied
        request first), so everything under /api requires a session except the
        paths nginx itself lets through — the same `_PUBLIC_EXACT` allowlist,
        so the two can never drift apart.

        Returns True when the request may proceed; otherwise it has already
        answered 401."""
        p = self.path.split("?", 1)[0]
        if not p.startswith("/api/"):
            return True
        if _is_public_path(p):
            return True
        if p.startswith("/api/fileview/raw/") and self.command == "GET":
            return True                 # the pass is the credential; the handler checks it
        if not self._browser_request_ok(p):
            self._json(403, {"error": "cross-origin request rejected"})
            return False
        return bool(self._require_authed())

    def do_POST(self):
        if self.path.startswith("/__browser_proxy/"):
            try:
                bridge = browser_proxy.configured(_user_token_epoch)
            except Exception:
                return self._json(503, {"error": "Browser Lite is unavailable. Retry shortly."})
            return bridge.handle(self) if bridge else self._json(404, {"error": "not installed"})
        self._bind_request_user()
        if not self._api_gate():
            return
        # The OnlyOffice container's save callback is a server-to-server POST
        # authenticated by its own path HMAC (t=) + a required JWT, not a browser
        # request — exempt it from the Origin/CSRF gate so a proxy that injected
        # an Origin can't 403 it and silently lose document saves.
        if self.path.split("?", 1)[0] != "/api/office/callback" and not self._csrf_ok():
            log.warning("rejected cross-origin POST to %s (Origin=%s Host=%s)",
                        self.path, self.headers.get("Origin"), self.headers.get("Host"))
            self._json(403, {"error": "cross-origin request rejected"})
            return
        if self.path == "/api/terminal-transport":
            return terminal_transport.handle(self, MAX_INSTANCE)
        if self.path == "/api/speed-test":
            return self._handle_speed_test()
        if self.path == "/api/login":
            return self._handle_login()
        if self.path == "/api/browser-lite/bootstrap":
            user = self._session_user()
            if not user or not self._req_is_https():
                return self._json(401, {"error": "Open Browser Lite from your HTTPS Vibetop session."})
            try:
                bridge = browser_proxy.configured(_user_token_epoch)
            except Exception:
                return self._json(503, {"error": "Browser Lite is unavailable. Retry shortly."})
            if not bridge:
                return self._json(503, {"error": "Browser Lite runtime is not installed."})
            token = self._cookie_value(SECURE_SESSION_COOKIE)
            try:
                claims = _jwt_verify(token, _session_secret())
                result = bridge.bootstrap(pwd.getpwnam(user).pw_uid, user, token, claims, self.headers.get("Origin"))
            except (ValueError, KeyError, TypeError):
                return self._json(401, {"error": "Browser Lite sign-in has ended."})
            return self._json(200, result)
        if self.path.startswith("/api/browser-lite/"):
            return browser_lite.handle(self, _ctx_user(), _resource_props() + _selinux_props())
        if self.path == "/api/logout":
            return self._handle_logout()
        if self.path == "/api/logout/all":
            return self._handle_logout_all()
        if self.path == "/api/clientlog":
            # The shell posts what its service worker and auth guard witnessed
            # (navigation outcomes, expiry probes) after a recovery — the only
            # record of a page that went blank while Cloudflare Access blocked
            # every request from reaching us. One log line, capped body.
            body = self._read_body(16384)
            if body is None:
                return self._json(400, {"error": "invalid or too-large body"})
            try:
                data = json.loads(body.decode("utf-8", "replace"))
            except ValueError:
                return self._json(400, {"error": "invalid json"})
            ua = str(data.get("ua", ""))[:120] if isinstance(data, dict) else ""
            # Rate-limited per user. The log FILE is already bounded (a self
            # rotating 2MB x 5), so the risk is not disk — it is EVICTION: this
            # endpoint writes up to ~12KB per POST at INFO, so a page stuck in a
            # retry loop can push the entire useful history out of the ring in
            # minutes, which is exactly when that history is being read. Dropping
            # the excess keeps the diagnostic value the endpoint exists for.
            if not _log_budget("clientlog:" + _ctx_user()):
                return self._json(200, {"ok": True, "throttled": True})
            log.info("clientlog user=%s ua=%r guard=%s sw=%s", _ctx_user(), ua,
                     json.dumps(data.get("guard", []))[:6000] if isinstance(data, dict) else "?",
                     json.dumps(data.get("sw", []))[:6000] if isinstance(data, dict) else "?")
            return self._json(200, {"ok": True})
        if self.path == "/api/terminals/open-at":
            return self._handle_terminal_open_at()
        m = re.match(r"/api/terminals/(\d+)/(start|stop)$", self.path)
        if m:
            return self._handle_terminal(m)
        if self.path == "/api/terminals/names":
            return self._handle_tab_names_save()
        if self.path == "/api/terminals/order":
            return self._handle_tab_order_save()
        if self.path == "/api/terminals/schedules":
            return self._handle_schedule_create()
        if self.path == "/api/terminals/schedules/cancel":
            return self._handle_schedule_cancel()
        if self.path == "/api/client-debug":
            return self._handle_client_debug()
        if self.path == "/api/fs/op":
            return self._handle_fs_op()
        if self.path.startswith("/api/fs/upload"):
            return self._handle_fs_upload()
        if self.path == "/api/browser/open":
            return self._handle_browser_open()
        if self.path == "/api/browser/type":
            return self._handle_browser_type()
        if self.path == "/api/browser/key":
            return self._handle_browser_key()
        if self.path == "/api/browser/shape":
            return self._handle_browser_shape()
        if self.path == "/api/x/launch":
            return self._handle_x_launch()
        if self.path == "/api/x/activate":
            return self._x_window_action("-a")
        if self.path == "/api/x/close":
            return self._x_window_action("-c")
        if self.path.startswith("/api/office/callback"):
            return self._handle_office_callback()
        if self.path == "/api/office/forcesave":
            return self._handle_office_forcesave()
        if self.path == "/api/office/new":
            return self._handle_office_new()
        if self.path == "/api/notes":
            return self._handle_notes_save()
        if self.path == "/api/notes/tabs":
            return self._handle_notes_tabs()
        if self.path == "/api/files/tabs":
            return self._handle_files_tabs_save()
        if self.path == "/api/share":
            return self._handle_share_create()
        if self.path == "/api/share/update":
            return self._handle_share_update()
        if self.path == "/api/share/revoke":
            return self._handle_share_revoke()
        if self.path == "/api/desktop":
            return self._handle_desktop_save()
        if self.path == "/api/desktop/close":
            return self._handle_desktop_close()
        if self.path == "/api/desktop/ui":
            return self._handle_desktop_ui()
        if self.path == "/api/claude/reset-alerts":
            return self._handle_reset_alerts(save=True)
        if self.path in ("/api/push/subscribe", "/api/push/unsubscribe", "/api/push/test"):
            return self._handle_push(self.path.rsplit("/", 1)[1])
        if self.path == "/api/push/contact":
            # One sender identity for the whole host, so it is the admin's.
            if not self._require_admin():
                return
            body = self._read_body(1024)
            try:
                data = json.loads(body) if body else {}
            except (json.JSONDecodeError, TypeError):
                data = None
            if not isinstance(data, dict):
                return self._json(400, {"error": "invalid json"})
            saved = _push.set_contact(data.get("contact"))
            if saved is None:
                return self._json(400, {"error": "Enter an email address"})
            return self._json(200, {"ok": True, "contactValue": saved})
        if self.path == "/api/reset":
            return self._handle_reset()
        if self.path == "/api/config/idle":
            return self._handle_config_idle_set()
        if self.path == "/api/config/hints":
            return self._handle_config_hints_set()
        if self.path == "/api/config/startmenu":
            return self._handle_config_startmenu_set()
        if self.path == "/api/config/power":
            return self._handle_config_power_set()
        if self.path == "/api/config/terminal":
            return self._handle_config_terminal_set()
        if self.path == "/api/config/resources":
            return self._handle_config_resources_set()
        if self.path == "/api/config/services/restart":
            return self._handle_config_service_restart()
        if self.path == "/api/config/users/add":
            return self._handle_config_user_add()
        if self.path == "/api/config/users/passwd":
            return self._handle_config_user_passwd()
        if self.path == "/api/config/users/remove":
            return self._handle_config_user_remove()
        if self.path == "/api/config/sessions/signout":
            return self._handle_config_session_signout()
        if self.path == "/api/upload":
            return self._handle_upload()
        if self.path == "/api/upload/clear":
            return self._handle_upload_clear()
        if self.path == "/api/update/check":
            return self._handle_update_check()
        if self.path == "/api/update":
            return self._handle_update()
        if self.path == "/api/update/history/clear":
            if not self._require_admin():
                return
            with _update_lock:
                _write_update_history([])
            return self._json(200, {"ok": True})
        if self.path == "/api/claude/usage":
            # Reads/writes APP_USER's ~/.claude/settings.json + a single shared
            # proxy service -> operator only until per-user (else any user toggles
            # the admin's Claude proxy routing).
            if not self._require_admin():
                return
            raw = self._read_body(64 * 1024)
            if raw is None:
                return self._json(400, {"error": "invalid or too-large body"})
            try:
                data = json.loads(raw or b"{}")
            except ValueError:
                return self._json(400, {"error": "invalid json"})
            want = bool(data.get("enabled"))
            try:
                applied = _set_claude_usage(want)
            except Exception as e:
                log.warning("claude usage toggle failed: %s", e)
                return self._json(500, {"error": str(e)})
            if not applied:
                # The proxy refused to start, so nothing was routed at it. Say so
                # rather than echoing back the state the caller asked for.
                return self._json(503, {
                    "error": "the usage proxy did not start — see the manager log",
                    "enabled": _claude_usage_enabled()})
            return self._json(200, {"ok": True, "enabled": _claude_usage_enabled()})
        self.send_error(404)

    def _handle_upload_clear(self):
        # Delete every regular file directly inside _upload_dir(). Subdirectories
        # are left alone (this endpoint is for clearing the quick-sync inbox,
        # not nuking arbitrary trees).
        if _safe_user_dir(_upload_dir(), _ctx_user()) is None:
            self._json(200, {"ok": True, "removed": 0})
            return
        removed = 0
        for name in os.listdir(_upload_dir()):
            p = os.path.join(_upload_dir(), name)
            try:
                if os.path.isfile(p) and not os.path.islink(p):
                    os.remove(p)
                    removed += 1
            except OSError:
                pass
        self._json(200, {"ok": True, "removed": removed})

    def _handle_notes_save(self):
        # POST {id, content, rev}. Match the exact body the editor started from.
        # A content hash keeps the Markdown file authoritative across restarts.
        body = self._read_body(1048576)
        if body is None:
            self._json(400, {"error": "invalid or too-large body (1MB max)"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        if not isinstance(data, dict):
            return self._json(400, {"error": "invalid json"})
        nid = data.get("id") or "1"
        if not _safe_note_id(nid):
            return self._json(400, {"error": "bad note id"})
        content = data.get("content", "")
        if not isinstance(content, str):
            return self._json(400, {"error": "content must be a string"})
        try:
            rev = _note_revision(content)
        except UnicodeEncodeError:
            return self._json(400, {"error": "invalid note text"})
        try:
            with _notes_lock:
                current = _read_note(nid)
                if "rev" not in data or (data["rev"] != current["rev"] and rev != current["rev"]):
                    return self._json(409, {"ok": False, "conflict": True, **current})
                if rev != current["rev"]:
                    os.makedirs(_notes_dir(), exist_ok=True)
                    _chown_app(_notes_dir())
                    _atomic_write(_note_file(nid), content)
        except (OSError, UnicodeError):
            log.exception("could not save note")
            return self._json(500, {"error": "could not save note"})
        self._json(200, {"ok": True, "rev": rev})

    def _handle_files_tabs_save(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # POST {paths:[<absolute folder path>], active} — the Files app's shared
        # tab set.
        body = self._read_body(65536)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        raw = data.get("paths")
        if not isinstance(raw, list):
            return self._json(400, {"error": "paths must be a list"})
        # Only keep absolute folder paths (each becomes the wrapper's iframe hash,
        # so reject anything that isn't one). Entries written by the retired
        # FileBrowser wrapper are migrated, not dropped.
        paths = _files_tab_paths(raw)
        if not paths:
            paths = [_files_tabs_default()]
        active = data.get("active")
        if not isinstance(active, int) or active < 0 or active >= len(paths):
            active = 0
        # Compare-and-swap on a monotonic rev. A client must say which revision
        # it is editing; if the stored state has moved on, the write is REFUSED
        # and the caller is handed the current state to adopt.
        #
        # This exists because a single device stuck in a push loop (see
        # docs/design-decisions.md, "Files kept jumping back to /") POSTed blind
        # every 2s and never read, holding every other device of the same user
        # at "/" indefinitely. Such a client cannot present a fresh rev, so it
        # now loses the write instead of dictating state to everyone. A POST
        # with NO rev at all is an un-upgraded client: refuse it the same way
        # rather than let it stomp — it self-heals on its next reload.
        with _files_tabs_lock:
            try:
                with open(_files_tabs_file()) as f:
                    cur = json.load(f)
            except Exception:
                cur = {}
            cur_rev = cur.get("rev") if isinstance(cur, dict) else 0
            if not isinstance(cur_rev, int) or cur_rev < 0:
                cur_rev = 0
            sent = data.get("rev")
            if not isinstance(sent, int) or sent != cur_rev:
                cur_paths = _files_tab_paths(cur.get("paths") if isinstance(cur, dict) else None)
                if not cur_paths:
                    cur_paths = [_files_tabs_default()]
                cur_active = cur.get("active") if isinstance(cur, dict) else 0
                if not isinstance(cur_active, int) or cur_active < 0 or cur_active >= len(cur_paths):
                    cur_active = 0
                return self._json(409, {"ok": False, "conflict": True,
                                        "paths": cur_paths, "active": cur_active, "rev": cur_rev})
            new_rev = cur_rev + 1
            _atomic_write(_files_tabs_file(),
                          json.dumps({"paths": paths, "active": active, "rev": new_rev}))
        self._json(200, {"ok": True, "rev": new_rev})

    def _handle_notes_tabs(self):
        # POST {tabs:[{id,name}], active} — the client owns the tab list; we store
        # it (order/names/active) and DELETE note files whose tab was closed.
        body = self._read_body(65536)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        if not isinstance(data, dict):
            return self._json(400, {"error": "invalid json"})
        raw = data.get("tabs")
        if not isinstance(raw, list) or not raw:
            return self._json(400, {"error": "tabs must be a non-empty list"})
        if len(raw) > 64:
            return self._json(400, {"error": "at most 64 notes"})
        tabs, seen = [], set()
        for t in raw:
            if not isinstance(t, dict):
                continue
            nid = t.get("id")
            if not _safe_note_id(nid) or nid in seen:
                continue
            seen.add(nid)
            tabs.append({"id": nid, "name": (str(t.get("name") or "Note"))[:64]})
        if not tabs:
            return self._json(400, {"error": "no valid tabs"})
        active = data.get("active")
        if not (_safe_note_id(active) and active in seen):
            active = tabs[0]["id"]
        with _notes_lock:
            current = _read_notes_index()
            rev = current.get("rev", 0)
            if type(data.get("rev")) is not int or data["rev"] != rev:
                return self._json(409, {"ok": False, "conflict": True, **current})
            removed = {t["id"] for t in current["tabs"]} - seen
            os.makedirs(_notes_dir(), exist_ok=True)
            _chown_app(_notes_dir())
            _write_notes_index({"tabs": tabs, "active": active, "rev": rev + 1})
            # Delete only explicitly removed tabs, never an unindexed/in-flight body.
            for nid in removed:
                try:
                    os.remove(_note_file(nid))
                except OSError as error:
                    log.warning("closed note cleanup failed: %s", error)
        self._json(200, {"ok": True, "tabs": tabs, "active": active, "rev": rev + 1})

    def _handle_client_debug(self):
        """POST {src, tag, ...numbers}: append one client-side diagnostic
        snapshot to the manager log.

        Zero-friction field instrumentation for device-specific UI bugs (the
        iOS keyboard/key-bar geometry class): the shell and terminal pages
        report their MEASURED values, which are then read out of the manager
        log server-side — no on-device tooling, no user steps beyond a repro.
        The body is compacted and logged as opaque data, never interpreted."""
        body = self._read_body(4096)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            txt = body.decode("utf-8", "replace") if isinstance(body, (bytes, bytearray)) else str(body)
        except Exception:
            txt = ""
        # Same budget as /api/clientlog: this is the higher-volume of the two
        # (already ~40% of the log on the reference host), and a page in a retry
        # loop would otherwise evict every other line from the rotation.
        if not _log_budget("client-debug:" + _ctx_user()):
            return self._json(200, {"ok": True, "throttled": True})
        log.info("client-debug[%s]: %s", _ctx_user(), " ".join(txt.split())[:1500])
        return self._json(200, {"ok": True})

    def _handle_tab_names_save(self):
        # POST {n, name} — upsert (name null/empty clears). Server-side so the
        # rename propagates to every session, not just the browser that did it.
        body = self._read_body(65536)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        try:
            n = int(data.get("n"))
        except (TypeError, ValueError):
            return self._json(400, {"error": "bad terminal number"})
        name = data.get("name")
        with _tab_names_lock:
            names = _read_tab_names()
            if name:
                names[str(n)] = str(name)[:64]
            else:
                names.pop(str(n), None)
            _write_tab_names(names)
        self._json(200, {"ok": True, "names": names})

    def _handle_tab_order_save(self):
        # POST {order:[n,...]} — the whole strip, not a delta: a reorder is one
        # gesture producing one arrangement, and sending the arrangement means a
        # dropped request loses nothing but that gesture.
        body = self._read_body(65536)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        raw = (data or {}).get("order")
        if not isinstance(raw, list) or len(raw) > MAX_INSTANCE:
            return self._json(400, {"error": "order must be a list of terminal numbers"})
        order, seen = [], set()
        for v in raw:
            try:
                n = int(v)
            except (TypeError, ValueError):
                return self._json(400, {"error": "order must be terminal numbers"})
            if not (1 <= n <= MAX_INSTANCE):
                return self._json(400, {"error": f"terminal numbers are 1-{MAX_INSTANCE}"})
            if n not in seen:
                seen.add(n)
                order.append(n)
        with _tab_order_lock:
            _write_tab_order(order)
        self._json(200, {"ok": True, "order": order})

    def _handle_upload(self):
        # Parse multipart/form-data and stream each "file" part directly into
        # _upload_dir(). We don't use cgi.FieldStorage because it spools entire
        # uploads to memory/temp first; this hand-parser streams chunk-by-chunk
        # so multi-GB uploads stay flat in memory.
        ctype = self.headers.get("Content-Type", "")
        m = re.match(r'multipart/form-data;\s*boundary=(?:"([^"]+)"|([^;\s]+))', ctype)
        if not m:
            self._json(400, {"error": "expected multipart/form-data"})
            return
        boundary = ("--" + (m.group(1) or m.group(2))).encode()
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._json(411, {"error": "Content-Length required"})
            return
        if length <= 0:
            self._json(411, {"error": "Content-Length required"})
            return
        body = _LimitedReader(self.rfile, length)
        updir = _safe_user_dir(_upload_dir(), _ctx_user())
        if updir is None:
            return self._json(409, {"error": "your Uploads folder is not a normal "
                                             "directory you own — fix it and retry"})
        saved, total_bytes = [], 0
        partial = None  # file currently being written, if a part fails mid-copy
        try:
            for filename, src in _iter_multipart_files(body, boundary):
                safe = _safe_upload_name(filename)
                out, dst = _open_unique(os.path.join(updir, safe))
                partial = dst
                with out:
                    shutil.copyfileobj(src, out)
                    out.flush()          # or fstat sees a still-buffered 0 bytes
                    # fchown/fstat on the OPEN descriptor, not a fresh lookup by
                    # path. Re-resolving `dst` after the close let the tenant —
                    # who owns the directory — unlink it and drop a symlink in its
                    # place between the two, so root would chown whatever it now
                    # pointed at. The fd cannot be swapped underneath us.
                    try:
                        pw = pwd.getpwnam(_ctx_user())
                        os.fchown(out.fileno(), pw.pw_uid, pw.pw_gid)
                    except (OSError, KeyError):
                        pass
                    size = os.fstat(out.fileno()).st_size
                total_bytes += size
                saved.append({"name": os.path.basename(dst), "size": size})
                partial = None
        except _MultipartError as e:
            # Discard the half-written file, then drain the unread request body
            # so leftover bytes don't get parsed as the next request on a
            # keep-alive connection (which corrupts the following request).
            if partial:
                try:
                    os.remove(partial)
                except OSError:
                    pass
            try:
                while body.read(65536):
                    pass
            except Exception:
                pass
            self._json(400, {"error": str(e)})
            return
        except Exception as e:
            # A non-parse failure mid-copy (disk full, permission, I/O error).
            # Without this the partial file leaked and the thread died with no
            # response. Drop the partial and close the connection (the request
            # body is only partly consumed, so the keep-alive socket can't be
            # safely reused) after sending a 500.
            if partial:
                try:
                    os.remove(partial)
                except OSError:
                    pass
            log.warning("upload failed mid-copy: %s", e)
            self.close_connection = True
            try:
                self._json(500, {"error": "upload failed (server write error)"})
            except Exception:
                pass
            return
        self._json(200, {"ok": True, "saved": saved, "bytes": total_bytes,
                         "dir": _upload_dir()})

    def _handle_desktop_save(self):
        body = self._read_body(4096)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        # Upsert this instance's open-set into the registry (also its heartbeat)
        # and return the live cross-instance union + the reset epoch. Whitelist:
        # {instance: str, open: [str], active: str|null}; ids stored verbatim
        # (the client whitelists against its own APPS map on read).
        instance = data.get("instance")
        if not isinstance(instance, str) or not instance:
            self._json(400, {"error": "instance required"})
            return
        instance = instance[:64]
        open_apps = data.get("open", []) or []
        if not isinstance(open_apps, list):
            self._json(400, {"error": "open must be a list"})
            return
        open_apps = [str(x) for x in open_apps[:16]]
        active = data.get("active")
        if active is not None and not isinstance(active, str):
            self._json(400, {"error": "active must be a string or null"})
            return
        now = time.time()
        # Shell-tier polls folded onto this 5s heartbeat (consolidate within the
        # tier): the Claude-Usage flag, the terminal count for the Start-menu
        # badge, and (below) the taskbar system stats. All computed OUTSIDE
        # _desktop_lock and memoized, so folding them in doesn't lengthen the
        # lock or duplicate work across clients.
        # Claude Usage is operator-only: _claude_usage_payload() reads APP_USER's
        # usage file, and the direct GET /api/claude/usage is _require_admin-gated.
        # So gate the heartbeat fold to APP_USER too — otherwise a non-admin's
        # (un-gated) heartbeat would disclose the operator's plan usage, bypassing
        # that gate. Non-admins see claude_usage:false and no `claude` payload.
        cu = _claude_usage_enabled() and _is_admin(_ctx_user())
        nterm = len(self._get_running_terminals())
        with _desktop_lock:
            state = _read_desktop_state()
            state["instances"][instance] = {
                "open": open_apps, "active": active, "ts": now,
                # Is that desktop on screen? Absent from older clients.
                "vis": data.get("vis") is True,
            }
            _desktop_cap(state)
            _desktop_prune_targets(state, now)
            _write_desktop_state(state)
            want_sys = state.get("sys_stats", True)
            want_codex = state.get("codex_usage", False)
            want_agy = state.get("agy_usage", False)
            show_usage = state.get("usage_show", True)
            resp = {"ok": True, "running": _desktop_union(state, now),
                    "reset_epoch": state["reset_epoch"],
                    "close_targets": state["close_targets"],
                    "sys_stats": want_sys,
                    "codex_usage": want_codex,
                    "agy_usage": want_agy,
                    "usage_show": show_usage,
                    "claude_usage": cu,
                    "hostname": socket.gethostname(),   # the tab title; not tied to sys_stats
                    "event_seq": _events.seq(_ctx_user()),   # newest notice id; see /api/work/events
                    "terminals_running": nterm}
        if want_sys:   # taskbar stats only when the shared toggle is on
            resp["system"] = self._get_system_status(WALL_POWER_STRIP_FRESH, want_procs=False)
        # With the master switch off nobody is looking at the bars, so the
        # readings are not fetched either (the flags above still say which
        # plans are switched on, for the panel).
        if cu and show_usage:         # Claude-Usage numbers folded on too (retires the 30s poll)
            _usage_fold(resp, "claude", _claude_usage_payload(cu))
        if want_codex and show_usage:
            _usage_fold(resp, "codex", _codex_usage_payload(_office_home(), True))
        if want_agy and show_usage:
            _usage_fold(resp, "agy", _agy_usage_payload(_ctx_user(), True))
        # System-health warnings ride the heartbeat too, ALWAYS (independent of the
        # stats toggle) — a red banner must show even with the stats readout off.
        resp["warnings"] = _cached("sys_warnings", 5.0, _system_warnings)
        resp["hints"] = _cached("hints_enabled", 5.0, _read_hints_enabled)   # feature-tip kill-switch
        resp["start_layout"] = _cached("start_layout", 5.0, _read_startmenu_layout)
        self._json(200, resp)

    def _handle_desktop_close(self):
        # POST {app} — close `app` on every live instance that currently has it
        # open. We record exactly those instance ids as targets; each closes the
        # app when it sees its own id, then reports an open-set without it and is
        # pruned out. (Targeting ids, not a global flag, means reloading the holder
        # still closes it and a stuck holder can't poison the app elsewhere.)
        body = self._read_body(4096)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        app = data.get("app")
        if not isinstance(app, str) or not app or len(app) > 64:
            return self._json(400, {"error": "app required"})
        now = time.time()
        with _desktop_lock:
            state = _read_desktop_state()
            insts = state["instances"]
            holders = [i for i, ent in insts.items()
                       if isinstance(ent, dict)
                       and (now - float(ent.get("ts", 0) or 0)) <= DESKTOP_TTL
                       and app in (ent.get("open") or [])]
            if holders:
                tg = state["close_targets"]
                tg[app] = sorted(set(tg.get(app, []) + holders))
            _desktop_prune_targets(state, now)
            _write_desktop_state(state)
            resp = {"ok": True, "close_targets": state["close_targets"]}
        log.info("desktop close %r on %d instance(s)", app, len(holders))
        self._json(200, resp)

    def _handle_push(self, action):
        # subscribe   {subscription: PushSubscription.toJSON()} -- this browser wants notices
        # unsubscribe {endpoint}                                -- and no longer does
        # test        {}                                        -- send one now, report per service
        body = self._read_body(8192)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        if not isinstance(data, dict):
            return self._json(400, {"error": "invalid json"})
        user = _ctx_user()
        if action == "subscribe":
            err = _push.subscribe(user, data.get("subscription"), self.headers.get("User-Agent", ""))
            if err:
                return self._json(400, {"error": err})
        elif action == "unsubscribe":
            _push.unsubscribe(user, str(data.get("endpoint") or ""))
        else:
            sent = _push.send(user, {"title": "Vibetop notifications are on",
                                     "body": "You will hear when a terminal needs you.",
                                     "tag": "vt-test", "n": 0, "kind": "test"})
            return self._json(200, {"ok": True, "sent": [
                {"service": h, "status": st, "device": dev} for h, st, dev in sent]})
        return self._json(200, {"ok": True, "subscriptions": len(_push.subscriptions(user))})

    def _handle_reset_alerts(self, save=False):
        user = self._require_authed()
        if not user:
            return
        enabled = None
        if save:
            body = self._read_body(1024)
            try:
                data = json.loads(body) if body else None
            except ValueError:
                data = None
            if not isinstance(data, dict) or type(data.get("enabled")) is not bool:
                return self._json(400, {"error": "enabled must be a boolean"})
            enabled = data["enabled"]
        return self._json(200, _reset_alerts_status(user, enabled))

    def _handle_desktop_ui(self):
        # POST {sysStats: bool} — a SHARED, cross-instance UI preference (whether
        # the taskbar system-stats readout shows). Stored on the desktop state so
        # every client converges on the same value via the 5s heartbeat.
        body = self._read_body(4096)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        with _desktop_lock:
            state = _read_desktop_state()
            if "sysStats" in data:
                state["sys_stats"] = bool(data["sysStats"])
            if "codexUsage" in data:
                state["codex_usage"] = bool(data["codexUsage"])
            if "agyUsage" in data:
                state["agy_usage"] = bool(data["agyUsage"])
            if "usageShow" in data:
                # The master switch over every plan's bar. It hides them; it
                # does not change which plans are switched on.
                state["usage_show"] = bool(data["usageShow"])
            _write_desktop_state(state)
            resp = {"ok": True, "sys_stats": state.get("sys_stats", True),
                    "codex_usage": state.get("codex_usage", False),
                    "agy_usage": state.get("agy_usage", False),
                    "usage_show": state.get("usage_show", True)}
        self._json(200, resp)

    def _handle_reset(self):
        """Full 'fresh start' reset, wired to the desktop's logout button:
        stop every terminal (kills their background processes), clear the saved
        desktop layout, drop in-memory office edit sessions, and reset the
        Browser to a blank Chromium — so the next login starts clean."""
        result = {"terminals_stopped": [], "desktop_cleared": False,
                  "office_sessions_cleared": 0, "browser_reset": False}

        # 1. Stop THIS user's running terminals (per-user reset — a logout clears
        #    only the logging-out user's session, not other users' terminals).
        user = _ctx_user()
        try:
            running = _list_running_terminals(user)
        except Exception:
            running = []
        if running:
            units = []
            for n in running:
                s, t = _term_units(user, n)
                units += [t, s]
            # Hard clean slate: SIGKILL the whole cgroup first (hits every process
            # regardless of KillMode), then stop.
            try:
                subprocess.run(["systemctl", "kill", "--kill-whom=all",
                                "--signal=SIGKILL"] + units,
                               check=False, capture_output=True, text=True, timeout=30)
                # NOT --no-block: this reports what it stopped, so it has to wait
                # long enough to know. The cgroup was just SIGKILLed, so the stop
                # is near-instant; the 30s timeout is the same bound as before.
                subprocess.run(["systemctl", "stop"] + units,
                               check=False, capture_output=True, text=True, timeout=30)
            except (subprocess.TimeoutExpired, OSError) as e:
                log.warning("reset: stopping terminals timed out/failed: %s", e)
            # VERIFY. This used to report `running` — the list that WAS running
            # before the attempt — so a terminal that refused to die was reported
            # as stopped, and the desktop drew a clean slate over processes still
            # holding the user's files. Every step here is best-effort by design;
            # that is fine, but the RESULT must say what actually happened.
            try:
                still = _list_running_terminals(user)
            except Exception:
                still = []
            result["terminals_stopped"] = [n for n in running if n not in still]
            result["terminals_remaining"] = [n for n in running if n in still]
            if result["terminals_remaining"]:
                log.warning("reset: terminals still running for %s after stop: %s",
                            user, result["terminals_remaining"])
                result["ok"] = False
        # Logout is the clean slate: nothing comes back on the next login.
        _forget_terminal_state(user)
        with _cache_lock:                      # so status reflects it at once
            _cache.pop("running_terminals:" + user, None)
            _cache.pop("restorable_terminals:" + user, None)

        # 2. Clear the desktop registry and bump reset_epoch — every other live
        #    instance sees the epoch advance on its next heartbeat and tears its
        #    own desktop down too (the cross-instance logout/reset signal).
        try:
            with _desktop_lock:
                state = _read_desktop_state()
                state["instances"] = {}
                state["close_targets"] = {}
                state["reset_epoch"] = int(state.get("reset_epoch", 0)) + 1
                _write_desktop_state(state)
            result["desktop_cleared"] = True
        except Exception:
            pass

        # 3. Drop THIS user's in-memory office edit sessions (user files left
        #    untouched). Scoped to `user` — a global .clear() would wipe every
        #    other user's live edit sessions too, so their autosave/forcesave would
        #    silently no-op (cross-user data loss). Keys are (owner, rel).
        with _office_sessions_lock:
            mine = [k for k in _office_sessions if isinstance(k, tuple) and k[0] == user]
            for k in mine:
                _office_sessions.pop(k, None)
            result["office_sessions_cleared"] = len(mine)

        # 3b. Forget terminal tab names — the terminals are gone, so a fresh
        #     start shouldn't inherit old custom names.
        try:
            with _tab_names_lock:
                _write_tab_names({})
            result["tab_names_cleared"] = True
        except Exception:
            pass

        browser_lite.stop(user)  # Lite pages close; website profile persists.
        self._revoke_browser_user(user)

        # 4. Reset THIS user's Browser xpra to a blank Chromium: stop it, wipe
        #    their session-restore files, and let it re-start on demand fresh.
        try:
            _stop_user_xpra(user, "browser")
            _, _prof = _chromium_for_user(user)
            profile = os.path.join(_prof or "", "Default")
            for name in ("Last Session", "Last Tabs", "Current Session", "Current Tabs"):
                try:
                    os.remove(os.path.join(profile, name))
                except OSError:
                    pass
            shutil.rmtree(os.path.join(profile, "Sessions"), ignore_errors=True)
            result["browser_reset"] = True
        except Exception:
            pass
        with _cache_lock:
            _cache.pop("xpra_port:browser:" + user, None)

        # 5. Stop THIS user's X11 xpra so every launched GUI app is gone too.
        try:
            _stop_user_xpra(user, "x11")
            result["apps_reset"] = True
        except Exception:
            pass
        with _cache_lock:
            _cache.pop("xpra_port:x11:" + user, None)

        log.info("reset: %s — %d terminal(s), browser_reset=%s apps_reset=%s%s",
                 user, len(result["terminals_stopped"]),
                 result.get("browser_reset"), result.get("apps_reset"),
                 (" REMAINING=%s" % result["terminals_remaining"])
                 if result.get("terminals_remaining") else "")
        # `ok` reflects the VERIFIED outcome. It was hardcoded True, so a reset
        # that left terminals running still told the desktop it had a clean slate
        # — and the desktop, which does not read the body at all, drew one over
        # processes still holding the user's files. The per-step flags below have
        # always been honest; this one was not.
        result.setdefault("ok", True)
        self._json(200, result)

    # ---- Config app (sudo-gated): idle policy + user management ---------------
    def _config_body(self):
        """Read+parse a JSON body for the config endpoints. Returns the dict, or
        None on a missing/oversize/invalid body (caller emits 400)."""
        body = self._read_body(64 * 1024)
        if body is None:
            return None
        try:
            data = json.loads(body or b"{}")
        except ValueError:
            return None
        return data if isinstance(data, dict) else None

    def _handle_config_idle_get(self):
        if not self._require_sudo():
            return
        self._json(200, _read_idle_policy())

    def _handle_config_idle_set(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        try:
            hours = int(data.get("hours"))
        except (TypeError, ValueError):
            return self._json(400, {"error": "hours must be an integer"})
        if not (IDLE_MIN_HOURS <= hours <= IDLE_MAX_HOURS):
            return self._json(400, {"error": f"hours must be "
                                             f"{IDLE_MIN_HOURS}..{IDLE_MAX_HOURS}"})
        enabled = bool(data.get("enabled", False))
        reap_terminals = bool(data.get("reapTerminals", False))
        _write_idle_policy(enabled, hours, reap_terminals)
        log.info("config: idle policy enabled=%s hours=%d reapTerminals=%s (by %s)",
                 enabled, hours, reap_terminals, _ctx_user())
        self._json(200, {"ok": True, "enabled": enabled, "hours": hours,
                         "reapTerminals": reap_terminals})

    def _handle_config_hints_get(self):
        if not self._require_sudo():
            return
        self._json(200, {"enabled": _read_hints_enabled()})

    def _handle_config_hints_set(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        enabled = bool(data.get("enabled", True))
        _write_hints_enabled(enabled)
        with _cache_lock:                      # so the next heartbeat reflects it now, not in ~5s
            _cache.pop("hints_enabled", None)
        log.info("config: feature hints enabled=%s (by %s)", enabled, _ctx_user())
        self._json(200, {"ok": True, "enabled": enabled})

    def _handle_config_startmenu_get(self):
        if not self._require_sudo():
            return
        self._json(200, {"layout": _read_startmenu_layout()})

    def _handle_config_startmenu_set(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        layout = data.get("layout")
        if layout not in STARTMENU_LAYOUTS:
            return self._json(400, {"error": "layout must be one of: " + ", ".join(STARTMENU_LAYOUTS)})
        _write_startmenu_layout(layout)
        with _cache_lock:                      # so the next heartbeat reflects it now, not in ~5s
            _cache.pop("start_layout", None)
        log.info("config: start menu layout=%s (by %s)", layout, _ctx_user())
        self._json(200, {"ok": True, "layout": layout})

    # Spans the Monitor offers. Bounded on purpose: an arbitrary ?span= lets a
    # caller ask for a window the rings cannot cover and get a chart that is
    # mostly holes, which reads as an outage rather than as "not kept".
    HISTORY_SPANS = {"2m": 120, "1h": 3600, "6h": 21600,
                     "24h": 86400, "7d": 7 * 24 * 3600}

    def _handle_system_history(self):
        if not self._require_authed():
            return
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        span = self.HISTORY_SPANS.get((q.get("span") or ["1h"])[0])
        if span is None:
            return self._json(400, {"error": "span must be one of "
                                             + ", ".join(self.HISTORY_SPANS)})
        try:
            slots = int((q.get("slots") or ["120"])[0])
        except ValueError:
            return self._json(400, {"error": "slots must be a number"})
        slots = max(10, min(600, slots))
        h = _hist_open()
        if h is None:
            return self._json(200, {"unavailable": True})
        fields = [f for f in (q.get("fields") or [""])[0].split(",") if f] or None
        # Read under the same lock as note/tick: a window spans thousands of
        # slots and must not be interleaved with the writer's pwrite.
        with _hist_lock:
            out = h.window(time.time(), span, slots, fields)
        out["span"] = span
        self._json(200, out)

    def _handle_config_power_get(self):
        if not self._require_sudo():
            return
        self._json(200, {"plug": _read_power_plug()})

    def _handle_config_power_set(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        plug = (data.get("plug") or "").strip()
        if not _valid_plug(plug):
            return self._json(400, {"error": "Must be a host, host:port or "
                                             "http(s):// URL — no path or credentials"})
        _write_power_plug(plug)
        log.info("config: wall-power plug=%r (by %s)", plug, _ctx_user())
        resp = {"ok": True, "plug": plug}
        # Probe it and say what came back. Without this the only feedback for a
        # typo'd address is the WALL row silently never appearing, which looks
        # exactly like "not configured" — the one state the operator just left.
        # The write already happened, so an unplugged device still saves.
        if plug:
            try:
                s = system_status.read_wall_power(plug)
                resp["reading"] = (s or {}).get("w")
            except Exception as e:
                # This string is read by a person, so unwrap urllib's
                # "<urlopen error [Errno 113] No route to host>" down to the part
                # that tells them something: "No route to host". A plug that
                # answers but isn't one we understand raises ValueError with its
                # own message, which is already the useful sentence.
                reason = getattr(e, "reason", None)
                msg = str(reason if reason is not None else e)
                msg = re.sub(r"^\[Errno -?\d+\]\s*", "", msg).strip()
                resp["probe_error"] = msg or e.__class__.__name__
        self._json(200, resp)

    def _handle_config_terminal_get(self):
        if not self._require_sudo():
            return
        self._json(200, {"historyMB": _read_term_history_mb(),
                         "maxMB": TERM_HISTORY_MB_MAX,
                         "restoreCommands": _read_term_restore_mode()})

    def _handle_config_terminal_set(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        changes = {}
        if "historyMB" in data:
            mb = data.get("historyMB")
            if isinstance(mb, str) and mb.strip().isdigit():
                mb = int(mb.strip())
            if not isinstance(mb, int) or isinstance(mb, bool) \
                    or not 1 <= mb <= TERM_HISTORY_MB_MAX:
                return self._json(400, {"error": "History must be a whole number of MB, "
                                                 "1–%d" % TERM_HISTORY_MB_MAX})
            changes["historyMB"] = mb
        if "restoreCommands" in data:
            if data["restoreCommands"] not in TERM_RESTORE_MODES:
                return self._json(400, {"error": "restoreCommands must be one of "
                                                 + ", ".join(TERM_RESTORE_MODES)})
            changes["restoreCommands"] = data["restoreCommands"]
        if not changes:
            return self._json(400, {"error": "nothing to save"})
        try:
            _write_terminal_policy(**changes)
        except OSError as e:
            return self._json(500, {"error": "could not save: %s" % e})
        log.info("config: terminal %s (by %s)", changes, _ctx_user())
        self._json(200, {"ok": True, "historyMB": _read_term_history_mb(),
                         "restoreCommands": _read_term_restore_mode()})

    def _handle_config_users_get(self):
        if not self._require_sudo():
            return
        self._json(200, {"users": _list_real_users()})

    def _handle_config_resources_get(self):
        if not self._require_sudo():
            return
        pol = _read_resource_policy()
        pol["hostCores"] = os.cpu_count() or 0     # UI hint: this host's logical cores
        self._json(200, pol)

    def _handle_config_resources_set(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        mem = (data.get("memMax") or "").strip()
        cores = (data.get("cpuCores") or "").strip()
        if not _valid_cap(mem, _MEM_RE):
            return self._json(400, {"error": "memMax must look like 4G / 512M / a byte count (or blank)"})
        if not _valid_cap(cores, _CORES_RE):
            return self._json(400, {"error": "CPU cores must be a whole number (or blank)"})
        _write_resource_policy(mem, cores)
        log.info("config: resource caps memMax=%r cpuCores=%r (by %s)", mem, cores, _ctx_user())
        self._json(200, {"ok": True, "memMax": mem, "cpuCores": cores})

    def _handle_config_disk_get(self):
        if not self._require_sudo():
            return
        # Measured at 15.1s cold on z20 (worst case 35s: `du -sx` per login home,
        # timeout=15 each, under a 20s overall budget). Behind _cached's 30s TTL
        # that meant opening the Config app half a minute after the last look
        # cost FIFTEEN SECONDS with the panel empty. Home sizes are a slowly
        # moving number; there was never a reason to compute them while someone
        # waited. Served from the last sweep, refreshed behind the request.
        val, have = _bg_cached("disk_usage", 30.0, _disk_usage)
        if not have:
            # First call of the process: nothing measured yet. Say so explicitly
            # rather than returning empty lists, which the panel cannot tell from
            # "this host has no homes" — the refresh is already running.
            self._json(200, {"filesystems": [], "homes": [], "truncated": False,
                             "pending": True})
            return
        self._json(200, dict(val or {}, pending=False))

    def _handle_config_services_get(self):
        if not self._require_sudo():
            return
        self._json(200, {"services": _cached("svc_health", 5.0, _service_health)})

    def _handle_config_service_restart(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        name = (data.get("service") or "").strip()
        if name not in _HEALTH_BY_NAME:
            return self._json(400, {"error": "unknown service"})
        ok, err = _restart_service(name)
        if not ok:
            return self._json(500, {"error": err})
        with _cache_lock:
            _cache.pop("svc_health", None)
        log.info("config: restart service %s (by %s)", name, _ctx_user())
        self._json(200, {"ok": True})

    def _handle_config_user_add(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        username = (data.get("username") or "").strip()
        password = data.get("password") or ""
        ok, err = _valid_target_user(username)
        if not ok:
            return self._json(400, {"error": err})
        if not _valid_password(password):
            return self._json(400, {"error": "invalid password"})
        try:
            pwd.getpwnam(username)
            return self._json(409, {"error": "user already exists"})
        except KeyError:
            pass
        try:
            r = subprocess.run(["useradd", "-m", "-s", "/bin/bash", username],
                               capture_output=True, text=True, timeout=30)
        except (OSError, subprocess.SubprocessError) as e:
            return self._json(500, {"error": str(e)})
        if r.returncode != 0:
            return self._json(500, {"error": (r.stderr or "useradd failed").strip()})
        ok2, err2 = _set_unix_password(username, password)
        if not ok2:
            # Roll back the just-created (password-unset) account so a retry isn't
            # blocked by a 409 and no password-locked account is left behind.
            try:
                subprocess.run(["userdel", "-r", username],
                               check=False, capture_output=True, text=True, timeout=60)
            except (OSError, subprocess.SubprocessError):
                pass
            return self._json(500, {"error": "user created but password not set: " + err2})
        _provision_user(username)              # enable-linger so their runtime works
        log.info("config: added user %s (by %s)", username, _ctx_user())
        self._json(200, {"ok": True, "user": username})

    def _handle_config_user_passwd(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        username = (data.get("username") or "").strip()
        password = data.get("password") or ""
        ok, err = _valid_target_user(username)
        if not ok:
            return self._json(400, {"error": err})
        if not _valid_password(password):
            return self._json(400, {"error": "invalid password"})
        try:
            pw = pwd.getpwnam(username)
        except KeyError:
            return self._json(404, {"error": "no such user"})
        if not _is_real_login_user(pw):
            return self._json(400, {"error": "not a real login user"})
        ok2, err2 = _set_unix_password(username, password)
        if not ok2:
            return self._json(500, {"error": err2})
        _bump_token_epoch(username)            # bounce their vibetop sessions
        log.info("config: reset password for %s (by %s)", username, _ctx_user())
        self._json(200, {"ok": True})

    def _handle_config_sessions_get(self):
        if not self._require_sudo():
            return
        self._json(200, {"sessions": _cached("active_sessions", 5.0, _list_active_sessions)})

    def _handle_config_session_signout(self):
        """Revoke every vibetop session for a user (they land on the login page
        within ~5s, the token_epoch cache TTL). Non-destructive by default: their
        terminals/Browser/X11 keep running and restore on next login, mirroring the
        idle reaper. `stopApps` opts into stopping those services too."""
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        username = (data.get("username") or "").strip()
        stop_apps = bool(data.get("stopApps", False))
        ok, err = _valid_target_user(username)
        if not ok:
            return self._json(400, {"error": err})
        try:
            pw = pwd.getpwnam(username)
        except KeyError:
            return self._json(404, {"error": "no such user"})
        if not _is_real_login_user(pw):
            return self._json(400, {"error": "refusing to sign out a system account"})
        _bump_token_epoch(username)                     # revoke sessions
        if stop_apps:
            # Best-effort: a reap failure must not turn a successful revocation
            # into a 500 — the sessions are already gone.
            try:
                _reap_user(username, reap_terminals=True)
            except Exception as e:
                log.warning("signout: reap failed for %s: %s", username, e)
        with _cache_lock:
            _cache.pop("active_sessions", None)
        log.info("config: signed out %s stopApps=%s (by %s)",
                 username, stop_apps, _ctx_user())
        self._json(200, {"ok": True, "stopApps": stop_apps})

    def _handle_config_user_remove(self):
        if not self._require_sudo():
            return
        data = self._config_body()
        if data is None:
            return self._json(400, {"error": "invalid body"})
        username = (data.get("username") or "").strip()
        keep_home = bool(data.get("keepHome", False))
        ok, err = _valid_target_user(username)
        if not ok:
            return self._json(400, {"error": err})
        if username == _ctx_user():
            return self._json(400, {"error": "cannot remove yourself"})
        try:
            pw = pwd.getpwnam(username)
        except KeyError:
            return self._json(404, {"error": "no such user"})
        if not _is_real_login_user(pw):
            return self._json(400, {"error": "refusing to remove a system account"})
        try:
            _reap_user(username, reap_terminals=True)   # free units/ports first
        except Exception:
            pass
        _bump_token_epoch(username)                     # revoke sessions
        argv = ["userdel"] + ([] if keep_home else ["-r"]) + [username]
        try:
            r = subprocess.run(argv, capture_output=True, text=True, timeout=60)
        except (OSError, subprocess.SubprocessError) as e:
            return self._json(500, {"error": str(e)})
        if r.returncode != 0:
            return self._json(500, {"error": (r.stderr or "userdel failed").strip()})
        _tombstone_user_in_registry(username)       # keep the epoch tombstone (revocation)
        log.info("config: removed user %s keepHome=%s (by %s)",
                 username, keep_home, _ctx_user())
        self._json(200, {"ok": True})

    def _handle_browser_open(self):
        # Open a URL in THIS user's own Browser (Chromium on their per-user xpra
        # display, as them). No longer admin-only — it acts as the request user.
        body = self._read_body(4096)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        url = data.get("url", "")
        if not _valid_browser_url(url):
            self._json(400, {"error": "invalid url"})
            return
        user = self._require_authed()
        if not user:
            return
        fv_path = _fileview_local_path(url)
        if fv_path is not None:
            url = "http://127.0.0.1/api/fileview/enter?t=" + _fileview_ticket(user, fv_path)
        try:
            uid = pwd.getpwnam(user).pw_uid
        except KeyError:
            self._json(500, {"error": f"unknown user: {user}"})
            return
        if self._ensure_user_xpra(user, "browser") is None:
            self._json(503, {"error": "browser display could not start"})
            return
        disp = _user_xpra_display(user, "browser")
        _chrome, profile = _chromium_for_user(user)
        if not _chrome:
            # Fail loudly: without this the f-string below would interpolate the
            # literal "None" and `su -c` would report a confusing command-not-found.
            log.warning("browser/open: no chromium found (looked in %s)",
                        ", ".join(_CHROMIUM_CANDIDATES))
            self._json(500, {"error": "no chromium installed on this host"})
            return
        # The URL is already validated (http(s) + no shell metacharacters incl.
        # backslash) before it reaches this `su -c` shell string. The child waits
        # for the main Chromium window on a cold start, then forwards the URL.
        # It is tracked so a reshape that restarts Chromium meanwhile can deliver
        # it again (_redeliver_browser_handoffs), and reaped in a daemon thread.
        _spawn_browser_handoff(user, uid, disp, _chrome, profile, url)
        _signal_browser_focus(user)     # nudge the user's desktop to switch to the Browser app
        self._json(200, {"ok": True, "url": data.get("url", "")})

    def _handle_fileview_enter(self):
        """Redeem a one-time ticket: 302 to the pass URL of its file."""
        q = urllib.parse.parse_qs(self.path.partition("?")[2])
        dest = _fileview_redeem((q.get("t") or [""])[0]) if _fileview_on_host(self) else None
        if not dest:
            body = b"This link has expired. Open the file again from Files.\n"
            self.send_response(403)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(302)
        self.send_header("Location", dest)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _handle_fileview_raw(self):
        """Serve one file under a pass, read by the pass holder's file agent.
        The sandbox headers are set HERE so they hold on every route to this
        handler: the page runs in an opaque origin and can reach neither
        vibetop nor (no CORS) the folder's other files."""
        fv = _fileview_pass_request(self.path)
        held = (_fileview_pass_user(*fv)
                if fv and self.command == "GET" and _fileview_on_host(self) else None)
        if not held:
            body = b"This link has expired. Open the file again from Files.\n"
            self.send_response(403)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        user, folder = held
        path = fv[1]
        mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if mime.startswith("text/") or mime in ("application/javascript", "application/json",
                                                "application/xml", "image/svg+xml"):
            mime += "; charset=utf-8"
        # `root`: the agent opens the file and THEN checks where it really is, so
        # a symlink inside the folder cannot lead the pass out of it or into a
        # dot directory -- the URL spelling alone proved neither.
        self._fs_stream_out({"op": "download", "path": path, "root": folder}, inline=True,
                            user=user, mime=mime,
                            headers=(("Cache-Control", "no-cache"),
                                     ("X-Content-Type-Options", "nosniff"),
                                     ("Referrer-Policy", "no-referrer"),
                                     ("Content-Security-Policy", _FILEVIEW_CSP)))

    def _handle_browser_type(self):
        # Inject committed TEXT into THIS user's Browser (Chromium on their xpra
        # display) via `xdotool type`. This is how the mobile keyboard delivers
        # text: the phone's own IME composes (pinyin/dictation/autocorrect) and we
        # type the finished string server-side. xdotool uses X's Unicode-keysym
        # mechanism, so CJK/emoji/accents land verbatim — the key-event path can't
        # carry them (the X server drops keys with no keysym) and iOS blocks the
        # clipboard route. Text goes on STDIN (never a shell string), so there is
        # no metacharacter-injection surface at all.
        body = self._read_body(65536)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        text = data.get("text", "")
        if not isinstance(text, str) or not text:
            self._json(400, {"error": "text required"})
            return
        if len(text) > 10000:
            self._json(400, {"error": "text too long"})
            return
        user = self._require_authed()
        if not user:
            return
        self._ensure_user_xpra(user, "browser")
        disp = _user_xpra_display(user, "browser")
        try:
            # `su <user> -c` (no login shell) as the display owner; DISPLAY inline;
            # xhost si:localuser lets them reach the display with no X cookie. The
            # only interpolation is `disp` (an int) — the text is stdin.
            r = subprocess.run(
                ["su", user, "-c",
                 f"DISPLAY=:{disp} exec /usr/bin/xdotool type --clearmodifiers --file -"],
                input=text.encode("utf-8"), timeout=15,
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            )
        except Exception as e:
            log.warning("browser type failed for %s: %s", user, e)
            self._json(500, {"error": "type failed"})
            return
        if r.returncode != 0:
            log.warning("browser type xdotool rc=%s: %s", r.returncode,
                        (r.stderr or b"").decode("utf-8", "replace")[:200])
            self._json(500, {"error": "type failed"})
            return
        self._json(200, {"ok": True})

    # Committed-text keyboard: navigation/edit keys the phone IME can't send as
    # text. Allowlist only — the value is a fixed xdotool keysym (no injection).
    _XDOTOOL_KEYS = {
        "Enter": "Return", "Backspace": "BackSpace", "Tab": "Tab", "Escape": "Escape",
        "ArrowUp": "Up", "ArrowDown": "Down", "ArrowLeft": "Left", "ArrowRight": "Right",
        "Home": "Home", "End": "End", "Delete": "Delete", "Space": "space",
    }

    def _handle_browser_key(self):
        body = self._read_body(4096)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        keysym = self._XDOTOOL_KEYS.get(data.get("key", ""))
        if not keysym:
            self._json(400, {"error": "invalid key"})
            return
        user = self._require_authed()
        if not user:
            return
        self._ensure_user_xpra(user, "browser")
        disp = _user_xpra_display(user, "browser")
        try:
            r = subprocess.run(
                ["su", user, "-c",
                 f"DISPLAY=:{disp} exec /usr/bin/xdotool key --clearmodifiers {keysym}"],
                timeout=10, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
            )
        except Exception as e:
            log.warning("browser key failed for %s: %s", user, e)
            self._json(500, {"error": "key failed"})
            return
        if r.returncode != 0:
            self._json(500, {"error": "key failed"})
            return
        self._json(200, {"ok": True})

    _BROWSER_SHAPES = ("desktop", "mobile")

    def _handle_browser_shape(self):
        # POST {shape:"mobile"|"desktop"} — reshape THIS user's Browser Chromium to
        # the claiming device. Writes the shape file browser-loop.sh reads, then
        # SIGTERMs their chromium so the loop respawns it with the matching flags
        # (mobile UA + touch + 2x DPI for a phone; desktop otherwise). Same profile
        # + --restore-last-session, so tabs/logins follow across devices. No-op when
        # already that shape. Claimed by xpra-patches on connect + the double-tap
        # re-claim gesture. Acts as the request user (per-user), like /browser/open.
        body = self._read_body(4096)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        shape = data.get("shape")
        if shape not in self._BROWSER_SHAPES:
            self._json(400, {"error": "invalid shape"})
            return
        user = self._require_authed()
        if not user:
            return
        self._ensure_user_xpra(user, "browser")
        _chrome, profile = _chromium_for_user(user)
        sf = os.path.join(profile, "vibetop-shape")
        try:
            with open(sf) as f:
                cur = f.read().strip()
        except OSError:
            cur = "desktop"
        if cur == shape:
            self._json(200, {"ok": True, "shape": shape, "changed": False})
            return
        try:
            os.makedirs(profile, exist_ok=True)
            _atomic_write(sf, shape)
            _chown_app(sf, user)            # browser-loop.sh reads it AS the user
            try:
                os.chmod(sf, 0o644)
            except OSError:
                pass
            # SIGTERM only THIS user's chromium of THIS profile (its cmdline carries
            # --user-data-dir=<profile>; browser-loop.sh's does not), so the loop
            # respawns it with the new shape.
            _sigterm_browser_chromium(user, profile)
        except Exception as e:
            log.warning("browser reshape failed for %s: %s", user, e)
            self._json(500, {"error": "reshape failed"})
            return
        # A link opened a moment ago (a terminal link on a cold Browser) may
        # still be waiting to be handed over; give it to the restarted instance.
        try:
            again = _redeliver_browser_handoffs(
                user, pwd.getpwnam(user).pw_uid, _user_xpra_display(user, "browser"),
                _chrome, profile)
            if again:
                log.info("browser shape: re-delivering %d pending URL(s) for %s", len(again), user)
        except Exception as e:
            log.warning("browser reshape: URL re-delivery failed for %s: %s", user, e)
        log.info("browser shape -> %s for %s", shape, user)
        self._json(200, {"ok": True, "shape": shape, "changed": True})

    # ---- X11 Launcher: run/list/switch GUI apps on the xpra display --------

    def _handle_x_launch(self):
        # POST {cmd} — run a GUI command on THIS user's own X11 xpra display, as
        # them (their own login shell, like opening a terminal — no escalation,
        # so no longer admin-only). No command allowlist by design (same as their
        # Terminal). Their display is started on demand if not already up.
        body = self._read_body(4096)
        if body is None:
            self._json(400, {"error": "invalid or too-large body"})
            return
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            self._json(400, {"error": "invalid json"})
            return
        cmd = (data.get("cmd") or "").strip()
        if not _valid_launch_cmd(cmd):
            self._json(400, {"error": "invalid command"})
            return
        user = self._require_authed()
        if not user:
            return
        try:
            uid = pwd.getpwnam(user).pw_uid
        except KeyError:
            self._json(500, {"error": f"unknown user: {user}"})
            return
        self._ensure_user_xpra(user, "x11")          # start their display if needed
        disp = _user_xpra_display(user, "x11")
        prog = _launch_prog(cmd)
        # D-Bus per app. Snap apps (Firefox/Chromium) need the user's REAL session
        # bus (confinement) and don't hang on the portal, so they keep it. GNOME/GTK
        # apps (evince/eog/…) get the PRIVATE, activation-free bus so they don't wait
        # out the ~25s xdg-desktop-portal/at-spi activation timeout (the "evince opens
        # slowly / launcher reacts late" bug). Falls back to the real bus if the
        # private one can't start (slow but functional).
        if _is_snap_launch(prog):
            dbus_sock = f"/run/user/{uid}/bus"
        else:
            try:
                gid = pwd.getpwnam(user).pw_gid
            except KeyError:
                gid = uid
            dbus_sock = _ensure_user_x11_dbus(user, uid, gid) or f"/run/user/{uid}/bus"
        log.info("x/launch %r for %s (display :%d)", cmd, user, disp)
        # Login shell (-) so the user's PATH resolves bare names like `gimp`.
        # Reap in a daemon thread so short-lived launchers don't linger as zombies.
        shell_cmd = (f'DISPLAY=:{disp} '
                     f'DBUS_SESSION_BUS_ADDRESS=unix:path={dbus_sock} '
                     f'XDG_RUNTIME_DIR=/run/user/{uid} '
                     f'{cmd}')
        try:
            proc = subprocess.Popen(
                ["su", "-", user, "-c", shell_cmd],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        except Exception as e:
            self._json(500, {"error": str(e)})
            return
        # Briefly watch for an immediate failure: a missing/mistyped command exits
        # fast with non-zero (127 = command not found), while a real GUI app keeps
        # running. This lets the launcher say "not installed?" right away instead
        # of leaving the progress bar spinning for 25s. The window itself surfaces
        # via the /api/x/windows poll, independent of this response.
        try:
            rc = proc.wait(timeout=3)
        except subprocess.TimeoutExpired:
            rc = None
        if rc is None:
            threading.Thread(target=proc.wait, daemon=True).start()  # still running → reap later
        elif rc != 0:
            log.warning("x/launch %r exited fast (rc=%d)", prog, rc)
            if rc == 127:
                msg = f"‘{prog}’ isn’t installed (or not in PATH)."
            else:
                msg = f"‘{prog}’ exited right away (code {rc}) — it may have failed to start."
            return self._json(400, {"error": msg})
        self._json(200, {"ok": True, "cmd": cmd})

    def _run_wmctrl(self, args):
        """Run wmctrl against THIS user's own X11 xpra display, as them. Returns the
        CompletedProcess, or None if it couldn't run."""
        user = _ctx_user()
        try:
            pw = pwd.getpwnam(user)
        except KeyError:
            return None
        if not shutil.which("wmctrl"):
            return None
        env = {
            "DISPLAY": f":{_user_xpra_display(user, 'x11')}",
            "DBUS_SESSION_BUS_ADDRESS": f"unix:path=/run/user/{pw.pw_uid}/bus",
            "HOME": pw.pw_dir, "PATH": "/usr/bin:/bin",
        }
        try:
            return subprocess.run(["wmctrl"] + args, env=env, user=user,
                                  capture_output=True, text=True, timeout=5)
        except Exception:
            return None

    def _handle_x_windows(self):
        """GET -> {"windows": [{"id", "title"}]} on THIS user's X11 display.

        Answered by the user's own file agent (`xwindows`), not by forking
        `wmctrl`. The desktop polls this every 4s forever, and the fork was the
        single most expensive thing the manager did: subprocess's `user=`
        argument rules out posix_spawn, so Python falls back to fork(), and
        forking the ~1GB manager copies its page tables. Measured on z20:
        **74ms a call, 1.37% of a core**, of which the X query itself was 0.4ms.
        Through the agent it is ~1ms and does not depend on the manager's size
        at all.

        An agent that will not start is not an error here: the row answers with
        an empty list, which is what the forked wmctrl did by failing. This
        endpoint is a poll, and a poll must not raise alarms for a display that
        simply is not up yet."""
        user = _ctx_user()
        ok, _err = _ensure_fileagent(user)
        if not ok:
            return self._json(200, {"windows": []})
        r = _fs_call(user, {"op": "xwindows",
                            "display": _user_xpra_display(user, "x11")}, timeout=5)
        wins = []
        for w in (r.get("windows") or []) if isinstance(r, dict) else []:
            wid = w.get("id") if isinstance(w, dict) else None
            if isinstance(wid, str) and _valid_x_window_id(wid):
                wins.append({"id": wid, "title": str(w.get("title") or "")})
        self._json(200, {"windows": wins})

    def _x_window_action(self, flag):
        # Raise/close a window on THIS user's own X11 display (per-user).
        # Still forks wmctrl, deliberately: this runs when someone CLICKS, a
        # handful of times a session, so the fork cost that made the 4s poll
        # untenable is irrelevant here. Moving it would mean teaching the agent
        # to send ClientMessages for no measurable gain.
        body = self._read_body(4096)
        if body is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(body) if body else {}
        except json.JSONDecodeError:
            return self._json(400, {"error": "invalid json"})
        wid = (data.get("id") or "").strip()
        if not _valid_x_window_id(wid):
            return self._json(400, {"error": "invalid window id"})
        # Command execution as the user -> require an authenticated session (no
        # APP_USER fallback for a cookieless direct-to-loopback tenant call).
        if not self._require_authed():
            return
        p = self._run_wmctrl(["-i", flag, wid])
        ok = bool(p and p.returncode == 0)
        self._json(200 if ok else 500, {"ok": ok})

    def _handle_office_preview(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET /api/office/preview?path=<rel-to-home> — convert to PDF (cached)
        # and serve it inline so the shell can show it in a read-only viewer.
        q = urllib.parse.urlparse(self.path).query
        rel = urllib.parse.parse_qs(q).get("path", [""])[0]
        src = _resolve_under_home(rel)
        if not src or not OFFICE_RE.search(src):
            self._json(400, {"error": "not a viewable office file"})
            return
        pdf = _office_convert_to_pdf(src)
        if not pdf:
            self._json(500, {"error": "conversion failed (is LibreOffice installed?)"})
            return
        try:
            with open(pdf, "rb") as f:
                body = f.read()
        except OSError:
            self._json(500, {"error": "could not read converted pdf"})
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/pdf")
        self.send_header("Content-Length", str(len(body)))
        # Inline so the iframe renders it; private/short cache (the converter
        # already caches on disk by mtime).
        self.send_header("Content-Disposition", "inline")
        self.send_header("Cache-Control", "private, max-age=30")
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    # ---- Video player (in-Files) --------------------------------------------

    def _handle_video_info(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET /api/video/info?path=<rel-to-home> — probe audio/subtitle tracks.
        q = urllib.parse.urlparse(self.path).query
        rel = urllib.parse.parse_qs(q).get("path", [""])[0]
        # Distinguish the failure modes so the player can say what actually went
        # wrong: wrong extension vs the file being gone (moved/renamed/deleted —
        # common when a pipeline regenerates it) vs a genuine decode failure.
        if not rel or not VIDEO_RE.search(rel):
            self._json(400, {"ok": False, "code": "notvideo", "error": "not a video file"})
            return
        src = _resolve_media_path(rel)
        if not src:
            self._json(404, {"ok": False, "code": "notfound",
                             "error": "file not found (moved, renamed, or deleted)"})
            return
        if not shutil.which("ffprobe") or not shutil.which("ffmpeg"):
            self._json(200, {"ok": False, "ffmpeg": False})
            return
        tracks = _video_probe_tracks(src)
        if not tracks:
            self._json(200, {"ok": False, "ffmpeg": True, "code": "probefail",
                             "error": "could not read this file (corrupt or unsupported format)"})
            return
        v = tracks.get("video") or {}
        vcodec = v.get("codec", "")
        ext = os.path.splitext(src)[1].lower()
        needs = (ext not in _VIDEO_DIRECT_EXT
                 or vcodec not in _VIDEO_OK_VCODECS
                 or len(tracks.get("audio", [])) > 1)
        self._json(200, {
            "ok": True, "ffmpeg": True,
            "name": os.path.basename(src),
            "duration": tracks.get("duration", 0),
            "video": {"codec": vcodec,
                      "compatible": vcodec in _VIDEO_OK_VCODECS,
                      "width": v.get("width"), "height": v.get("height")},
            "needsPrepare": needs,
            "audio": tracks.get("audio", []),
            "subs": tracks.get("subs", []),
        })

    def _handle_fs_op(self):
        """POST /api/fs/op — one JSON mutation (mkdir/rename/move/copy/delete)
        forwarded verbatim to the request user's agent. The manager validates
        only the op whitelist; the agent (as the user) is the authority."""
        user = self._require_authed()
        if not user:
            return
        body = self._read_body(262144)
        if body is None:
            return self._json(400, {"ok": False, "error": "invalid body", "code": "einval"})
        try:
            req = json.loads(body or "{}")
        except json.JSONDecodeError:
            return self._json(400, {"ok": False, "error": "invalid json", "code": "einval"})
        if req.get("op") not in ("mkdir", "rename", "move", "copy", "delete",
                                 "trash", "untrash", "trashEmpty"):
            return self._json(400, {"ok": False, "error": "unknown op", "code": "einval"})
        ok, err = _ensure_fileagent(user)
        if not ok:
            return self._json(502, {"ok": False, "error": err or "agent unavailable", "code": "agent"})
        return self._json(200, _fs_call(user, req, timeout=120))

    def _handle_fs_upload(self):
        """POST /api/fs/upload?path=/abs/dst — stream the request body through
        to the agent, which writes it AS THE USER (temp file + atomic rename).
        The manager never touches the filesystem."""
        user = self._require_authed()
        if not user:
            return
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        dst = q.get("path", [""])[0]
        try:
            length = int(self.headers.get("Content-Length", -1))
        except (TypeError, ValueError):
            length = -1
        if not dst.startswith("/") or length < 0:
            return self._json(400, {"ok": False, "error": "path and Content-Length required",
                                    "code": "einval"})
        ok, err = _ensure_fileagent(user)
        if not ok:
            return self._json(502, {"ok": False, "error": err or "agent unavailable", "code": "agent"})
        up = {"op": "upload", "path": dst, "size": length}
        if q.get("mkdirs"):
            up["mkdirs"] = True
        if q.get("ifMtime"):
            try:
                up["ifMtime"] = int(q["ifMtime"][0])
            except (TypeError, ValueError):
                pass
        s = _fs_connect(user, up)
        if not s:
            return self._json(502, {"ok": False, "error": "agent connect failed", "code": "agent"})
        try:
            self.connection.settimeout(600)
            remaining = length
            while remaining > 0:
                chunk = self.rfile.read(min(1 << 20, remaining))
                if not chunk:
                    break
                s.sendall(chunk)
                remaining -= len(chunk)
            resp, _rest = _fs_read_header(s)
            return self._json(200 if resp.get("ok") else 500, resp)
        except OSError as e:
            return self._json(502, {"ok": False, "error": str(e), "code": "agent"})
        finally:
            try:
                s.close()
            except OSError:
                pass

    def _fs_stream_out(self, header_req, attach_name=None, inline=False,
                       user=None, mime=None, headers=()):
        """GET download/zip: forward the agent's byte stream to the client.
        `user`/`mime`/`headers` are for the pass-authorized /api/fileview/raw,
        which has already established whose agent to ask."""
        fixed_mime = mime
        user = user or self._require_authed()
        if not user:
            return
        ok, err = _ensure_fileagent(user)
        if not ok:
            return self._json(502, {"ok": False, "error": err or "agent unavailable", "code": "agent"})
        s = _fs_connect(user, header_req)
        if not s:
            return self._json(502, {"ok": False, "error": "agent connect failed", "code": "agent"})
        try:
            head, rest = _fs_read_header(s)
            if not head.get("ok"):
                return self._json(404 if head.get("code") == "enoent" else 500, head)
            name = attach_name or head.get("name") or "download"
            ext = os.path.splitext(name)[1].lower()
            # inline=1 renders in the browser (the native PDF/media preview
            # path) with a real mime; downloads stay attachment/octet-stream.
            mime = "application/octet-stream"
            if inline:
                mime = ({"": None, ".pdf": "application/pdf",
                         ".txt": "text/plain; charset=utf-8",
                         # audio: the native listing plays these in place; without
                         # a real mime the browser refused and the file fell
                         # through to "binary file — no text preview"
                         ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
                         ".aac": "audio/aac", ".ogg": "audio/ogg",
                         ".oga": "audio/ogg", ".opus": "audio/ogg",
                         ".wav": "audio/wav", ".flac": "audio/flac",
                         ".weba": "audio/webm",
                         # video the Files app's Quick Look plays in a plain
                         # <video> (containers browsers demux themselves; the
                         # rest go through /api/video/media's remux)
                         ".mp4": "video/mp4", ".m4v": "video/mp4",
                         ".webm": "video/webm", ".mov": "video/quicktime",
                         ".ogv": "video/ogg"}.get(ext)
                        or _IMAGE_MIME.get(ext) or "application/octet-stream")
            self.send_response(200)
            self.send_header("Content-Type", fixed_mime or mime)
            for k, v in headers:
                self.send_header(k, v)
            if head.get("size") is not None and header_req["op"] == "download":
                self.send_header("Content-Length", str(head["size"]))
            self.send_header("Content-Disposition",
                             _content_disposition(name, inline))
            self.end_headers()
            if rest:
                self.wfile.write(rest)
            while True:
                chunk = s.recv(1 << 20)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (OSError, BrokenPipeError, ConnectionResetError):
            pass
        finally:
            try:
                s.close()
            except OSError:
                pass

    def _handle_fs(self):
        """GET /api/fs/<op>?path=&max= — proxy the authenticated user's request
        to THEIR file agent (Files-native phase 1). The manager adds nothing to
        the request beyond routing: the agent runs as the user, so the OS is
        the authorization boundary (docs/files-native.md)."""
        user = self._require_authed()
        if not user:
            return
        u = urllib.parse.urlparse(self.path)
        op = u.path.rsplit("/", 1)[-1]
        if op not in ("home", "list", "stat", "read", "search", "hash", "usage",
                      "trashList"):
            return self._json(404, {"ok": False, "error": "unknown op", "code": "einval"})
        q = urllib.parse.parse_qs(u.query)
        req = {"op": op}
        if "path" in q:
            req["path"] = q["path"][0]
        if "max" in q:
            try:
                req["max"] = int(q["max"][0])
            except (TypeError, ValueError):
                pass
        if "q" in q:
            req["q"] = q["q"][0]
        if "mode" in q:
            req["mode"] = q["mode"][0]
        if "algo" in q:
            req["algo"] = q["algo"][0]
        if "sig" in q:
            # Conditional listing: the digest the client already holds. The agent
            # answers {"unchanged": true} instead of resending an identical
            # listing, which the Files poll asks for every 4s. Bounded so a
            # crafted URL cannot push an unbounded string into the agent.
            req["sig"] = q["sig"][0][:64]
        ok, err = _ensure_fileagent(user)
        if not ok:
            return self._json(502, {"ok": False, "error": err or "agent unavailable",
                                    "code": "agent"})
        return self._json(200, _fs_call(user, req))

    def _handle_image_media(self):
        """GET /api/file/image?path=<Files-app path>[&dl=1] — stream an image's
        bytes for the native image viewer (imageview.html). Same trust model as
        the video/office viewers: `_resolve_user_file` accepts the app's absolute
        paths and fences with an as-the-user read check, so this can serve exactly
        what the user's Unix permissions allow, no more."""
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        q = urllib.parse.urlparse(self.path).query
        params = urllib.parse.parse_qs(q)
        rel = params.get("path", [""])[0]
        if not rel or not _IMAGE_RE.search(rel):
            return self._json(400, {"error": "not an image file"})

        src = _resolve_user_file(rel)
        if not src:
            return self._json(404, {"error": "file not found"})
        ext = os.path.splitext(src)[1].lower()
        try:
            thumb = max(0, min(512, int(params.get("thumb", ["0"])[0])))
        except ValueError:
            thumb = 0
        if thumb and ext != ".svg":
            # &thumb=N — server-side downscale for listing thumbnails (the Files
            # app shows real previews, not emoji). Generated on the fly with PIL
            # and cached in the BROWSER via a strong mtime ETag — no disk cache
            # to manage, and a re-render only costs a 304. Any failure (PIL
            # missing, corrupt/huge image) falls through to the original bytes:
            # the <img> is CSS-sized anyway, a thumbnail is only an optimization.
            try:
                st = os.stat(src)
                etag = '"%d-%d-%d"' % (st.st_mtime_ns, st.st_size, thumb)
                if self.headers.get("If-None-Match") == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                import io
                from PIL import Image
                with Image.open(src) as im:
                    im.thumbnail((thumb, thumb))
                    buf = io.BytesIO()
                    if im.mode in ("RGBA", "LA", "PA") or (
                            im.mode == "P" and "transparency" in im.info):
                        im.convert("RGBA").save(buf, "PNG")
                        ctype = "image/png"
                    else:
                        im.convert("RGB").save(buf, "JPEG", quality=80)
                        ctype = "image/jpeg"
                data = buf.getvalue()
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "private, max-age=86400")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
            except (BrokenPipeError, ConnectionResetError):
                return
            except Exception:
                pass          # fall through: serve the original bytes below
        try:
            size = os.path.getsize(src)
            self.send_response(200)
            self.send_header("Content-Type", _IMAGE_MIME.get(ext, "application/octet-stream"))
            self.send_header("Content-Length", str(size))
            self.send_header("Cache-Control", "private, no-cache")
            if params.get("dl"):
                self.send_header("Content-Disposition",
                                 _content_disposition(src))
            self.end_headers()
            if self.command != "HEAD":
                with open(src, "rb") as f:
                    shutil.copyfileobj(f, self.wfile)
        except (OSError, BrokenPipeError, ConnectionResetError):
            pass

    def _handle_video_media(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET/HEAD /api/video/media?path=<rel>&audio=<per-type audio index>
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        rel = q.get("path", [""])[0]
        try:
            aidx = max(0, int(q.get("audio", ["0"])[0]))
        except ValueError:
            aidx = 0
        src = _resolve_media_path(rel)
        if not src or not VIDEO_RE.search(src):
            return self.send_error(404)
        ext = os.path.splitext(src)[1].lower()
        # Fast path: a browser-playable container+codec with a single audio track
        # streams as-is (no ffmpeg). Otherwise build/serve a per-audio MP4.
        direct = False
        if ext in _VIDEO_DIRECT_EXT:
            tracks = _video_probe_tracks(src)
            if tracks:
                vcodec = (tracks.get("video") or {}).get("codec", "")
                direct = (vcodec in _VIDEO_OK_VCODECS
                          and len(tracks.get("audio", [])) <= 1)
        if direct:
            return self._serve_file_range(src, os.path.basename(src),
                                          self.headers.get("Range"))
        prepared = _video_prepared_path(src, aidx)
        if not prepared:
            return self.send_error(500, "video prepare failed")
        try:
            os.utime(prepared, None)   # LRU: mark as recently used so it's not evicted mid-watch
        except OSError:
            pass
        # Bytes are MP4 regardless of the source extension — pin the type.
        self._serve_file_range(prepared, os.path.basename(src),
                               self.headers.get("Range"), ctype="video/mp4")

    def _handle_video_subs(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET /api/video/subs?path=<rel>&sub=<per-type subtitle index> — WebVTT.
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        rel = q.get("path", [""])[0]
        try:
            sidx = max(0, int(q.get("sub", ["0"])[0]))
        except ValueError:
            sidx = 0
        src = _resolve_media_path(rel)
        if not src or not VIDEO_RE.search(src):
            return self.send_error(404)
        vtt = _ffmpeg_extract_subs(src, sidx)
        if not vtt:
            return self.send_error(404)
        try:
            with open(vtt, "rb") as f:
                body = f.read()
        except OSError:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "text/vtt; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "private, max-age=60")
        self.end_headers()
        if self.command == "HEAD":
            return
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _serve_file_range(self, path, name, range_hdr, ctype=None):
        """Serve a file inline with HTTP Range support (206/416/HEAD) — the
        streaming loop from _serve_share_file, without the share safety headers,
        so <video> can seek. `ctype` overrides the guessed content-type (the
        prepared cache is .mp4 bytes under a .mkv source name)."""
        try:
            size = os.path.getsize(path)
        except OSError:
            return self.send_error(404)
        ctype = ctype or mimetypes.guess_type(name)[0] or "application/octet-stream"
        start, end, partial = 0, size - 1, False
        if range_hdr:
            m = re.match(r"bytes=(\d*)-(\d*)$", range_hdr.strip())
            if m and (m.group(1) or m.group(2)):
                if m.group(1) == "":
                    start, end = max(0, size - int(m.group(2))), size - 1
                else:
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else size - 1
                if start > end or start >= max(size, 1):
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.end_headers()
                    return
                end = min(end, size - 1)
                partial = True
        length = end - start + 1
        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if partial:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Cache-Control", "private, max-age=60")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command == "HEAD":
            return
        try:
            with open(path, "rb") as f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (OSError, BrokenPipeError, ConnectionError):
            pass

    # ---- OnlyOffice web editor: config / doc-fetch / save-callback ----------

    def _handle_office_new(self):
        # POST {type} — create a blank document from a bundled template (in
        # ~/Documents) and return its path, so opening the Office app with no
        # file can start a new doc instead of a dead-end.
        body = self._read_body(65536)
        try:
            data = json.loads(body) if body else {}
        except Exception:
            data = {}
        spec = OFFICE_NEW.get(data.get("type") or "word")
        if not spec:
            return self._json(400, {"error": "unknown document type"})
        ext, label = spec
        tmpl = os.path.join(REPO_DIR, "apps", "everyday", "office", "templates", f"new.{ext}")
        if not os.path.isfile(tmpl):
            return self._json(500, {"error": "blank template missing"})
        try:
            os.makedirs(_office_new_dir(), exist_ok=True)
            _chown_app(_office_new_dir())
            dst = _unique_path(os.path.join(
                _office_new_dir(), f"{label} {time.strftime('%Y-%m-%d %H%M')}.{ext}"))
            shutil.copyfile(tmpl, dst)
            _chown_app(dst)
        except OSError as e:
            return self._json(500, {"error": f"could not create document: {e}"})
        self._json(200, {"ok": True, "path": os.path.relpath(dst, _office_home())})

    def _handle_office_config(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET ?path= -> the signed DocEditor config the editor page mounts. The
        # doc/callback URLs carry the owning user (u=) so the container's cookieless
        # callbacks resolve under the right home; the HMAC binds (user, path).
        owner = _ctx_user()
        rel = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("path", [""])[0]
        src = _resolve_under_home(rel, owner)
        secret = _onlyoffice_secret()
        if not src or not OFFICE_RE.search(src):
            return self._json(400, {"error": "not an office file"})
        if not secret:
            return self._json(500, {"error": "OnlyOffice is not configured on this host"})
        st = os.stat(src)
        skey = (owner, rel)
        with _office_sessions_lock:
            key = _office_sessions.get(skey)
            if not key:
                key = hashlib.sha1(
                    f"{src}:{int(st.st_mtime)}:{st.st_size}:{int(time.time())}".encode()
                ).hexdigest()[:22]
                _office_sessions[skey] = key
                # Bound the map: a session is normally popped on the close
                # callback, but a callback that never arrives (container/network
                # death) would leak an entry forever. Drop the oldest beyond the
                # cap (dicts preserve insertion order) so it can't grow without
                # limit. The dropped session just re-mints a key on next open.
                while len(_office_sessions) > 64:
                    _office_sessions.pop(next(iter(_office_sessions)))
        ext = os.path.splitext(src)[1].lstrip(".").lower()
        # Ask ONCE, here, and let both the permission flag and the editor mode
        # follow from it — otherwise the two can disagree and the user types into
        # a document that will not save.
        _can_edit = _user_can_write(src, owner)
        qp = urllib.parse.urlencode({"path": rel, "u": owner,
                                     "t": _onlyoffice_sig(secret, owner, rel)})
        cfg = {
            "document": {
                "fileType": ext, "key": key, "title": os.path.basename(src),
                "url": f"{ONLYOFFICE_HOST}/api/office/doc?{qp}",
                # Derived, not asserted: this used to be an unconditional True,
                # so the editor promised an edit that (now) the callback refuses.
                "permissions": {"edit": _can_edit, "download": True, "print": True},
            },
            "documentType": _onlyoffice_doctype(ext),
            "editorConfig": {
                "callbackUrl": f"{ONLYOFFICE_HOST}/api/office/callback?{qp}",
                "lang": "en", "mode": "edit" if _can_edit else "view",
                "user": {"id": "vibetop", "name": "Vibetop"},
                "customization": {"forcesave": True, "uiTheme": "theme-dark"},
            },
        }
        cfg["token"] = _jwt_sign(cfg, secret)
        self._json(200, cfg)

    def _stream_file(self, path, extra_headers=()):
        """Send `path` in bounded chunks. The two office handlers used to
        `f.read()` the whole file into memory first — in the SHARED, PRIVILEGED
        manager, for a file whose only requirement is an office extension, with
        no size bound. Any user with a terminal can make a 20 GiB .docx, and a
        few concurrent downloads then swap or OOM the process that serves every
        user's API. stat + Content-Length + a 64 KiB loop costs the same to the
        client and a constant to us."""
        try:
            size = os.path.getsize(path)
            f = open(path, "rb")
        except OSError:
            self.send_error(404)
            return
        with f:
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(size))
            for k, v in extra_headers:
                self.send_header(k, v)
            self.end_headers()
            if self.command == "HEAD":
                return
            try:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
            except (OSError, BrokenPipeError, ConnectionError):
                pass

    def _handle_office_doc(self):
        # GET ?path=&u=&t= -> raw file bytes for the OnlyOffice container to load.
        # Cookieless (container->host): the owner comes from u=, authorized by the
        # HMAC over (u, path).
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        rel, owner, tok = q.get("path", [""])[0], q.get("u", [""])[0], q.get("t", [""])[0]
        src = _resolve_under_home(rel, owner)
        secret = _onlyoffice_secret()
        if (not src or not secret or not OFFICE_RE.search(src)
                or not hmac.compare_digest(_onlyoffice_sig(secret, owner, rel), tok)):
            return self.send_error(403)
        return self._stream_file(src)

    def _handle_office_download(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET ?path= -> the ORIGINAL office file as an attachment (the viewer
        # shows a PDF rendition, but Download should give the real .docx/.xlsx/…).
        # User-facing (behind Access), so no HMAC; just gated under ~ + OFFICE_RE.
        rel = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("path", [""])[0]
        src = _resolve_under_home(rel)
        if not src or not OFFICE_RE.search(src):
            return self.send_error(404)
        return self._stream_file(
            src, (("Content-Disposition", _content_disposition(src)),))

    def _handle_office_callback(self):
        # POST ?path=&t= -> OnlyOffice save notifications. status 2/6 means the
        # edited document is ready; download it from the doc server and write back.
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        rel, owner, tok = q.get("path", [""])[0], q.get("u", [""])[0], q.get("t", [""])[0]
        src = _resolve_under_home(rel, owner)
        secret = _onlyoffice_secret()
        if (not src or not secret or not OFFICE_RE.search(src)
                or not hmac.compare_digest(_onlyoffice_sig(secret, owner, rel), tok)):
            return self._json(200, {"error": 1})
        body = self._read_body(1048576)
        try:
            data = json.loads(body) if body else {}
        except Exception:
            data = {}
        # The Document Server runs with JWT_ENABLED=true (office/install.sh), so
        # every callback carries a signed token (body field or Authorization
        # header). REQUIRE it — the body's url/status drive a file overwrite, so
        # an unsigned callback (even one that knew the path's t= HMAC) must not be
        # honored. Verify and use the decoded payload.
        auth = self.headers.get("Authorization", "")
        token = data.get("token") or (auth[7:] if auth.startswith("Bearer ") else "")
        if not token:
            log.warning("office: callback rejected (no JWT) for %s", rel)
            return self._json(200, {"error": 1})
        verified = _jwt_verify(token, secret)
        if verified is None:
            log.warning("office: callback JWT verify failed for %s", rel)
            return self._json(200, {"error": 1})
        data = verified.get("payload", verified)
        if not isinstance(data, dict):
            data = verified
        status = data.get("status")
        saved = None
        if status in (2, 6) and data.get("url"):
            # THE authorization point. `_resolve_under_home` above is a READ
            # check — correct for a viewer, useless for an editor — and the `t=`
            # HMAC was minted back in /api/office/config before anyone asked
            # whether this user may WRITE. So a tenant could open any
            # office-extension file they could merely read (another user's 0640
            # document, a root-owned .csv under /usr/share), type into it, and
            # have ROOT perform the save: root bypasses directory permissions, so
            # both the mkstemp and the os.replace succeeded.
            if not _user_can_write(src, owner):
                log.warning("office: %s may read but not write %s — refusing the "
                            "save-back", owner, src)
                return self._json(200, {"error": 1})
            saved = self._office_save_back(data["url"], src, owner)
        # `{"error": 0}` is OnlyOffice's "saved — you may discard your copy", and
        # it used to be returned even when the download-and-replace had thrown:
        # the editor said "All changes saved", the user closed the tab, the file
        # was unchanged, and the session key was dropped so the forcesave safety
        # net went with it. Report the failure instead — OnlyOffice then keeps the
        # document and retries rather than discarding the user's edits.
        if saved is False:
            log.warning("office: reporting save failure to the editor for %s", rel)
            return self._json(200, {"error": 1})
        # 2 = closed-with-changes (saved), 3 = save error, 4 = closed-no-changes.
        # The editing session has ended → drop the session key so a reopen gets a
        # fresh key (and loads the file from disk, not the server's stale cache).
        # Only ever on a session that did NOT end with a failed write.
        if status in (2, 3, 4):
            with _office_sessions_lock:
                _office_sessions.pop((owner, rel), None)
        self._json(200, {"error": 0})

    def _handle_office_forcesave(self):
        # POST {path} — ask OnlyOffice to save the document NOW (autosave + on
        # leaving the editor), which fires the callback (status 6) and writes back.
        body = self._read_body(65536)
        try:
            data = json.loads(body) if body else {}
        except Exception:
            data = {}
        rel = (data.get("path") or "").strip()
        with _office_sessions_lock:
            key = _office_sessions.get((_ctx_user(), rel))
        if key:
            self._onlyoffice_forcesave(key)
        self._json(200, {"ok": bool(key)})

    def _onlyoffice_forcesave(self, key):
        secret = _onlyoffice_secret()
        if not secret:
            return
        import urllib.request
        cmd = {"c": "forcesave", "key": key}
        cmd["token"] = _jwt_sign({"c": "forcesave", "key": key}, secret)
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{ONLYOFFICE_PORT}/coauthoring/CommandService.ashx",
                data=json.dumps(cmd).encode(),
                headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=10) as r:
                r.read()
        except Exception as e:
            log.warning("office: forcesave failed: %s", e)

    def _office_save_back(self, url, dst, user=None):
        # The url OnlyOffice gives is its own public URL (…/onlyoffice/cache/…);
        # rewrite it to the local container so we don't loop back through the
        # tunnel/Access. Then download and atomically replace the file.
        import urllib.request
        u = urllib.parse.urlparse(url)
        path = u.path
        if path.startswith("/onlyoffice/"):
            path = path[len("/onlyoffice"):]
        local = f"http://127.0.0.1:{ONLYOFFICE_PORT}{path}"
        if u.query:
            local += "?" + u.query
        try:
            with urllib.request.urlopen(local, timeout=60) as r:
                body = r.read()
            # Unique temp in the dest dir: OnlyOffice can fire concurrent callbacks
            # (autosave + close) for the same file; mkstemp guarantees a distinct
            # name per write (thread idents are reused, so they could collide).
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(dst), prefix=".vibetmp-")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(body)
                # mkstemp creates 0600 and os.replace keeps the TEMP file's mode,
                # so every save-back silently tightened the document — a 0644 file
                # became 0600, and a collaborator lost access to a file they had
                # been editing. fileagent.py already preserves mode on its own
                # atomic writes; the manager just never copied it.
                try:
                    os.chmod(tmp, stat.S_IMODE(os.stat(dst).st_mode))
                except OSError:
                    pass
                os.replace(tmp, dst)
            except BaseException:
                try: os.unlink(tmp)
                except OSError: pass
                raise
            # Only claim a file that is ALREADY theirs. Chowning unconditionally
            # took ownership of whatever was saved over — combined with the mode
            # clobber above, the original owner lost access to their own document.
            try:
                if os.stat(dst).st_uid == pwd.getpwnam(user or _ctx_user()).pw_uid:
                    _chown_app(dst, user)
            except (OSError, KeyError):
                pass
        except Exception as e:
            log.warning("office: save-back failed from %s: %s", local, e)
            return False
        return True


    def _handle_terminal_open_at(self):
        """POST /api/terminals/open-at {path} — start a terminal for THIS user
        and drop it in `path`.

        The scheduler could already inject text, but it ticks every 15s, so
        "open a terminal here" would sit there doing nothing for up to a
        quarter of a minute. This injects immediately. It is strictly less
        powerful than the schedule API it borrows from: the only thing it can
        ever type is a `cd` to one directory, and it types it into a shell the
        caller owns and could open by hand."""
        user = self._require_authed()
        if not user:
            return
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        path = (data.get("path") or "").strip()
        if not path.startswith("/") or "\n" in path or "\r" in path or "\x00" in path:
            return self._json(400, {"error": "path must be one absolute line"})
        # Reuse a terminal the caller asked for, else the lowest free slot.
        running = _cached("running_terminals:" + user, 2.0,
                          lambda: _list_running_terminals(user))
        n = data.get("term")
        try:
            n = int(n)
        except (TypeError, ValueError):
            n = None
        restorable = set(_restorable_terminals(user))
        if n and n not in running and n in restorable:
            n = None        # it is coming back with its own command; the cd would land in that
        if not n or n < 1 or n > MAX_INSTANCE:
            taken = set(running) | restorable
            n = next((i for i in range(1, MAX_INSTANCE + 1) if i not in taken), None)
            if n is None:
                return self._json(409, {"error": "all terminals are in use"})
        if n not in running:
            ok, res = _start_user_terminal(user, n)
            _cache.pop("running_terminals:" + user, None)
            if not ok:
                log.warning("terminal %s-%d start (open-at) failed: %s", user, n, res)
                return self._json(500, {"error": str(res)})
            _metric_inc("terminals_started_total")
        # POSIX single-quoting: the only unsafe character inside '' is ' itself.
        quoted = "'" + path.replace("'", "'\\''") + "'"
        try:
            ok, err = _inject_terminal(user, n, "cd -- " + quoted)
        except _TerminalRestorePending as e:
            ok, err = False, str(e)
        if not ok:
            # The terminal is up either way — say so, and let the UI still switch
            # to it rather than pretending nothing happened.
            log.warning("open-at cd injection failed for %s-%d: %s", user, n, err)
            return self._json(200, {"ok": True, "instance": n, "cd": False, "error": str(err)})
        log.info("terminal %s-%d opened at %s", user, n, path)
        return self._json(200, {"ok": True, "instance": n, "cd": True})

    def _handle_terminal(self, m):
        n, action = int(m.group(1)), m.group(2)
        if n < 1 or n > MAX_INSTANCE:
            self._json(400, {"error": f"instance must be 1-{MAX_INSTANCE}"})
            return
        # Per-user: start/stop the terminal for THIS request's Linux user, running
        # as them (systemd-run --uid) in their own home.
        user = _ctx_user()
        if action == "start":
            ok, res = _start_user_terminal(user, n)
        else:
            ok, res = _stop_user_terminal(user, n)
            if ok:
                _forget_terminal_state(user, n)   # a closed tab is not restored
        _cache.pop("running_terminals:" + user, None)
        _cache.pop("restorable_terminals:" + user, None)
        if not ok:
            log.warning("terminal %s-%d %s failed: %s", user, n, action, res)
            self._json(500, {"error": str(res)})
            return
        log.info("terminal %s-%d %s", user, n, action)
        _metric_inc("terminals_started_total" if action == "start"
                    else "terminals_stopped_total")
        self._json(200, {"ok": True, "action": action, "instance": n})

    # ---- Scheduled terminal messages --------------------------------------
    def _schedules_payload(self, user=None):
        """This user's schedule entries, newest-first. Memoized on the same 2s TTL
        as the running-terminal list, since both ride the /status poll."""
        user = user or _ctx_user()
        return _cached("schedules:" + user, 2.0, lambda: _user_schedules(user))

    @staticmethod
    def _drop_schedules_cache(user):
        with _cache_lock:
            _cache.pop("schedules:" + user, None)

    def _handle_schedule_create(self):
        """POST /api/terminals/schedules {term, text, at[, every, until]} — queue a
        message to be typed into one of THIS user's terminals at an absolute time.

        With `every` (seconds) + `until` (epoch) it is a LOOP: the same message at
        that cadence from `at` until the end time, carried by this single entry —
        the sweeper re-arms it instead of finishing it. `every` absent/None is the
        one-shot this endpoint has always been.

        The owner is the authenticated user, never a body field: the sweeper runs
        as root and writes into whichever user's PTY the entry names."""
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        if not isinstance(data, dict):
            return self._json(400, {"error": "invalid json"})
        try:
            n = int(data.get("term"))
        except (TypeError, ValueError):
            return self._json(400, {"error": "term must be a number"})
        if n < 1 or n > MAX_INSTANCE:
            return self._json(400, {"error": f"term must be 1-{MAX_INSTANCE}"})
        text = _valid_schedule_text(data.get("text"))
        if text is None:
            return self._json(400, {
                "error": "text must be a single non-empty line "
                         f"(max {SCHED_TEXT_MAX} chars, no line breaks)"})
        try:
            at = float(data.get("at"))
        except (TypeError, ValueError):
            return self._json(400, {"error": "at must be a unix timestamp"})
        now = time.time()
        # A small past tolerance rather than a required lead: the UI's
        # datetime-local picker only resolves to the MINUTE, so "now" is already
        # up to 59s in the past by the time it's submitted, and the seconds spent
        # typing the message add more. Inside the window it just fires on the next
        # sweeper tick (≤15s), which is what "send it now" should do; outside it,
        # scheduling 9am when it's 10am is still caught.
        if at < now - SCHED_PAST_TOLERANCE and data.get("every") in (None, ""):
            return self._json(400, {"error": "that time has already passed"})
        if at > now + SCHED_MAX_HORIZON:
            return self._json(400, {
                "error": f"can't schedule more than {SCHED_MAX_HORIZON // 86400} days out"})
        # A loop: `every` seconds from `at` until `until` (both required together).
        every = until = None
        if data.get("every") not in (None, ""):
            try:
                every = int(float(data.get("every")))
            except (TypeError, ValueError):
                return self._json(400, {"error": "every must be a number of seconds"})
            if every < SCHED_MIN_INTERVAL:
                return self._json(400, {
                    "error": f"repeat at most once every {SCHED_MIN_INTERVAL}s"})
            try:
                until = float(data.get("until"))
            except (TypeError, ValueError):
                return self._json(400, {"error": "a repeating message needs an end time"})
            if until < at:
                return self._json(400, {"error": "the end time is before the first run"})
            if until > now + SCHED_MAX_HORIZON:
                return self._json(400, {
                    "error": f"can't schedule more than {SCHED_MAX_HORIZON // 86400} days out"})
            # A past loop start anchors the cadence; it is not a missed one-shot.
            # Skip elapsed slots before counting runs or handing it to the
            # sweeper. Keep the short "send now" tolerance for the minute picker.
            if at < now - SCHED_PAST_TOLERANCE:
                at = _sched_next_slot(at, every, now)
                if at > until:
                    return self._json(400, {"error": "no remaining runs before the end time"})
            # Bound the whole loop, not just its cadence: "every 1m for 30 days" is
            # 43200 messages typed into someone's shell, which is a mistake rather
            # than a plan. The cap names both escapes so the fix is obvious.
            runs = int((until - at) // every) + 1
            if runs > SCHED_MAX_RUNS:
                return self._json(400, {
                    "error": f"that repeats {runs} times — at most {SCHED_MAX_RUNS}; "
                             "use a longer interval or an earlier end time"})
        user = _ctx_user()
        ent = {"id": secrets.token_urlsafe(8), "term": n, "text": text,
               "at": at, "created": now, "status": "pending",
               "fired": None, "error": None,
               "every": every, "until": until, "runs": 0}
        with _schedules_lock:
            reg = _read_schedules()
            lst = reg.setdefault(user, [])
            if sum(1 for e in lst if e.get("status") == "pending") >= SCHED_MAX_PER_USER:
                return self._json(400, {
                    "error": f"at most {SCHED_MAX_PER_USER} pending messages — "
                             "cancel one first"})
            lst.append(ent)
            _prune_schedules(reg, now)
            try:
                _write_schedules(reg)
            except OSError as e:
                log.warning("schedule write failed: %s", e)
                return self._json(500, {"error": "could not save the schedule"})
        self._drop_schedules_cache(user)
        log.info("schedule %s queued: %s term %d in %ds%s", ent["id"], user, n,
                 int(at - now),
                 "" if every is None else f", every {every}s until {int(until)}")
        # Already due (the UI's "Send now", or a time inside SCHED_PAST_TOLERANCE)?
        # Fire this pass instead of waiting for the sweeper. The tick is 15s, so
        # without this a button labelled "now" would sit there for up to fifteen
        # seconds looking broken. Same code path the sweeper uses, so the entry is
        # recorded and reported identically; a failure here is already captured on
        # the entry's own status, which the client re-reads straight after.
        if at <= now:
            try:
                _run_due_schedules()
                self._drop_schedules_cache(user)
                # Report the entry as it stands AFTER delivery. `ent` is the
                # pre-fire snapshot, so returning it would tell the caller
                # "pending" about a message that has already been sent — or,
                # worse, about one that just failed.
                for e2 in _read_schedules().get(user, []):
                    if e2.get("id") == ent["id"]:
                        ent = e2
                        break
            except Exception as e:                  # never fail the queue on this
                log.warning("immediate schedule run failed: %s", e)
        return self._json(200, {"ok": True, "id": ent["id"], "schedule": ent})

    def _handle_schedule_cancel(self):
        """POST /api/terminals/schedules/cancel {id} — stop one of this user's
        entries. Scoped to the caller's own list, so an id alone reveals nothing
        about (and can't touch) another user's schedules.

        Cancelling a LOOP THAT HAS ALREADY FIRED keeps it, as `stopped`, instead
        of deleting it: those runs happened: messages were typed into a terminal,
        and erasing the only record of that on a Cancel click loses history the
        user may need (which of the eight went out before I killed it?). `runs`
        is the whole test — a one-shot is cancelled before it ever fires, and a
        loop that never reached its first slot has nothing to remember. Deleting
        a row that is ALREADY history stays a delete: there the × means "clear
        this line", which is the only way to tidy the list."""
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        eid = (data or {}).get("id") if isinstance(data, dict) else None
        if not isinstance(eid, str) or not eid:
            return self._json(400, {"error": "id required"})
        user = _ctx_user()
        with _schedules_lock:
            reg = _read_schedules()
            lst = reg.get(user) or []
            ent = next((e for e in lst if e.get("id") == eid), None)
            if ent is None:
                return self._json(404, {"error": "no such scheduled message"})
            kept = ent.get("status") == "pending" and (ent.get("runs") or 0) > 0
            if kept:
                ent["status"] = "stopped"
                ent["error"] = None
                ent["fired"] = ent.get("fired") or time.time()   # ages the history
            else:
                lst = [e for e in lst if e.get("id") != eid]
                if lst:
                    reg[user] = lst
                else:
                    reg.pop(user, None)
            try:
                _write_schedules(reg)
            except OSError as e:
                log.warning("schedule write failed: %s", e)
                return self._json(500, {"error": "could not save the schedule"})
        self._drop_schedules_cache(user)
        log.info("schedule %s %s by %s", eid, "stopped" if kept else "cancelled", user)
        return self._json(200, {"ok": True, "kept": kept})

    # ---- Update (git pull + redeploy) -------------------------------------
    def _git_as_user(self, args, timeout=60, stdout_only=False):
        """Run a git command in REPO_DIR as APP_USER. See module-level _git()."""
        if stdout_only:
            return _git(args, timeout, stdout_only=True)
        return _git(args, timeout)

    def _update_version_info(self):
        ok, head = self._git_as_user(["log", "-1", "--format=%h\t%cd\t%s",
                                      "--date=short"])
        # `build` lets clients independently detect a stale shell even when an
        # SSE stream was disconnected or throttled through a proxy.
        info = {"repo": REPO_DIR, "build": _shell_version()}
        try:  # release number (root VERSION file) — lets the shell show it live
            with open(os.path.join(REPO_DIR, "VERSION")) as f:
                info["version"] = f.read().strip()
        except OSError:
            pass
        # Date this version was cut = the last commit that touched the VERSION
        # file (the `vX.Y.Z:` bump), so the Start menu can show "v1.9.10 (2026-06-26)"
        # without hard-coding — fetched live like the version number itself.
        okv, vdate = self._git_as_user(["log", "-1", "--format=%cd",
                                        "--date=short", "--", "VERSION"])
        if okv and vdate.strip():
            info["version_date"] = vdate.strip()
        # Date THIS shell build was cut = the last commit that touched sw.js
        # (whose VERSION is the "build vN" shown in the tag). Distinct from
        # version_date (the release/VERSION-file bump): a shell-only build bumps
        # sw.js WITHOUT cutting a new release, so the build tag's date must track
        # sw.js — pairing it with version_date shows a stale date next to a newer
        # build number (e.g. "build v143 · <v1.11.4's date>").
        okb, bdate = self._git_as_user(["log", "-1", "--format=%cd",
                                        # Glob pathspec, not a literal path: sw.js moved
                                        # once already (landing/ -> shell/) and a
                                        # literal here fails SILENTLY, returning no date.
                                        "--date=short", "--", ":(glob)**/sw.js"])
        if okb and bdate.strip():
            info["build_date"] = bdate.strip()
        if ok and "\t" in head:
            commit, date, subject = head.split("\t", 2)
            info.update({"commit": commit, "date": date, "subject": subject})
        else:
            info["error"] = head
        # Per-host update log — the REAL self-update events for this deployment
        # (newest first), seeded with a "deployed" baseline. Not the git changelog.
        _seed_update_history()
        info["history"] = list(reversed(_read_update_history()))
        return info

    def _handle_update_check(self):
        if not self._require_admin():       # host-wide git pull + redeploy -> operator only
            return
        with _update_run_lock:
            return self._handle_update_check_locked()

    def _handle_update_check_locked(self):
        """Fetch from GitHub and report whether newer commits exist — WITHOUT
        applying anything. 'git fetch' updates the remote-tracking ref only; the
        working tree and HEAD are untouched, so this is a read-only probe."""
        ok, out = self._git_as_user(["fetch", "--quiet", "origin", "main"],
                                    timeout=120)
        if not ok:
            self._json(200, {"ok": False,
                             "message": "Couldn't reach GitHub — check the host's network.",
                             "detail": (out or "")[:300]})
            return
        _, local = self._git_as_user(["rev-parse", "HEAD"])
        _, remote = self._git_as_user(["rev-parse", "origin/main"])
        commits = []
        if local and remote and local != remote:
            cok, cout = self._git_as_user(
                ["log", "--format=%h\x1f%s", local + "..origin/main"])
            if cok and cout:
                for line in cout.splitlines():
                    p = line.split("\x1f")
                    if len(p) == 2:
                        commits.append({"commit": p[0], "subject": p[1]})
        self._json(200, {"ok": True, "behind": len(commits), "commits": commits,
                         "local": (local or "")[:7], "remote": (remote or "")[:7]})

    def _handle_update(self):
        if not self._require_admin():       # git pull + root redeploy -> operator only
            return
        # Serialize the whole update against any other update/check so two
        # concurrent triggers (a double-tap, two devices) can't race git in one
        # checkout. Uses _update_run_lock (NOT _update_lock) so the brief
        # history-file lock — and thus the frequently-polled GET /api/update,
        # which seeds history — stays responsive during the multi-minute op.
        global _update_quiet_until
        # Hold back /api/events' reload push for the duration. shell/install.sh
        # runs FIRST and writes the new sw.js, which that loop would otherwise
        # act on within ~2-7s — reloading every connected tab onto a new shell
        # while the backend is still the old one and later steps may yet fail.
        _update_quiet_until = time.monotonic() + UPDATE_QUIET_MAX
        try:
            with _update_run_lock:
                return self._handle_update_locked()
        finally:
            # Release it here, not inside the locked body: an exception anywhere
            # in there must still let clients reload again. The deadline above is
            # the backstop for the case where this never runs at all.
            _update_quiet_until = 0.0

    def _handle_update_locked(self):
        """Deploy changes and refresh the manager after code or Lite activation."""
        # Resolve a previous watchdog before pulling code or creating a new
        # transaction. Never roll back another Update's pending snapshot.
        if os.path.isfile("/var/lib/vibetop/browser-proxy-deploy/pending.json"):
            try:
                production_activation().recover_pending()
            except Exception as error:
                return self._json(409, {"ok": False, "error": str(error), "message": "A previous Browser Lite activation needs to finish or be recovered."})
        steps = []          # not `log`: that name is the module-level logger

        def add(name, ok, out):
            steps.append({"name": name, "ok": bool(ok), "output": (out or "").strip()})
            return ok

        # force=true (from the Update app's "Discard local changes & update"
        # button) authorizes stashing local edits that would otherwise block the
        # fast-forward. Body is optional; absent/garbage => force stays False.
        # Body is optional; absent/garbage => force stays False. Read via
        # _read_body (Content-Length-bounded + 30s socket timeout) so a client
        # that sends a Content-Length then stalls can't pin this thread.
        force = False
        try:
            body = self._read_body(4096)
            if body:
                force = bool(json.loads(body).get("force"))
        except Exception:
            force = False

        _, before = self._git_as_user(["rev-parse", "HEAD"])

        ok, out = self._git_as_user(["fetch", "origin", "--prune"], timeout=120)
        add("git fetch", ok, out)
        if not ok:
            _append_update_history({"time": int(time.time()), "event": "failed",
                                    "message": (out or "")[:200]})
            self._json(200, {"ok": False, "log": steps,
                             "message": "git fetch failed — resolve it on the host"})
            return

        # A dirty working tree blocks a fast-forward. This is common when a host
        # was deployed by rsync (files copied in without committing). If the tree
        # ALREADY matches origin/main (identical content — the rsync case), the
        # local changes are redundant, so hard-reset onto origin/main. If they're
        # genuine host-local edits (not upstream), bail rather than clobber them.
        # --untracked-files=no: only TRACKED local modifications are worth
        # protecting here. Untracked files (stray experiment/backup files left in
        # a deploy tree) never block a fast-forward — git only refuses if an
        # incoming file would clobber one — and counting them as "dirty" made the
        # diff-vs-origin check below always read as "genuine local edits" whenever
        # the host was behind, so a host with any untracked cruft could never
        # self-update.
        dok, dirty = self._git_as_user(["status", "--porcelain", "--untracked-files=no"],
                                       stdout_only=True)
        if dok and dirty.strip():
            matches_upstream, _ = self._git_as_user(["diff", "--quiet", "origin/main"])
            if matches_upstream:
                ok, out = self._git_as_user(["reset", "--hard", "origin/main"])
                add("reset working tree to origin/main (local copy already upstream)", ok, out)
            elif force:
                # The user chose "Discard local changes & update". Stash the edits
                # (recoverable via `git stash list`/`pop` on the host) rather than
                # a destructive reset --hard, then fast-forward normally.
                sok, sout = self._git_as_user(
                    ["stash", "push", "--include-untracked",
                     "-m", "vibetop: auto-stash before update"])
                add("stash local changes (recoverable: 'git stash list' on host)", sok, sout)
                if not sok:
                    _append_update_history({"time": int(time.time()), "event": "failed",
                                            "message": "stash failed: " + (sout or "")[:160]})
                    self._json(200, {"ok": False, "log": steps,
                                     "message": "Could not stash local changes — resolve on the host."})
                    return
                ok, out = self._git_as_user(["merge", "--ff-only", "origin/main"], timeout=120)
                add("git pull", ok, out)
            else:
                add("git pull", False,
                    "working tree has local changes not in origin/main:\n" + dirty.strip())
                _append_update_history({"time": int(time.time()), "event": "failed",
                                        "message": "dirty working tree (local edits)"})
                # blocked=dirty + the file list lets the Update app show what's in
                # the way and offer the "Discard local changes & update" button.
                self._json(200, {"ok": False, "log": steps, "blocked": "dirty",
                                 "dirty": dirty.strip(),
                                 "message": "This host has local edits not in origin/main. "
                                            "Discard them (they'll be stashed, recoverable) and "
                                            "update, or resolve on the host."})
                return
        else:
            ok, out = self._git_as_user(["merge", "--ff-only", "origin/main"], timeout=120)
            add("git pull", ok, out)

        if not ok:
            log.warning("update: pull failed: %s", (out or "").strip()[:200])
            _append_update_history({"time": int(time.time()), "event": "failed",
                                    "message": (out or "")[:200]})
            self._json(200, {"ok": False, "log": steps,
                             "message": "update failed — resolve it on the host"})
            return
        _, after = self._git_as_user(["rev-parse", "HEAD"])

        changed = []
        if before and after and before != after:
            cok, cout = self._git_as_user(["diff", "--name-only",
                                           before + ".." + after])
            if cok:
                changed = [l for l in cout.splitlines() if l]

        if not changed:
            self._json(200, {"ok": True, "log": steps, "changed": [],
                             "message": "Already up to date."})
            return

        # Record this real update event in the per-host log (the commits pulled).
        nok, nlog = self._git_as_user(["log", "--format=%h\x1f%s", before + ".." + after])
        commits = []
        if nok and nlog:
            for line in nlog.splitlines():
                p = line.split("\x1f")
                if len(p) == 2:
                    commits.append({"commit": p[0], "subject": p[1]})
        def deploy(name, argv, env_extra):
            env = dict(os.environ)
            env.update(env_extra)
            try:
                lite = name == "deploy optional Browser Lite"
                command = ["timeout", "--signal=TERM", "--kill-after=5s", "540s", *argv] if lite else argv
                p = subprocess.run(command, cwd=REPO_DIR, env=env,
                                   capture_output=True, text=True, timeout=550 if lite else 300)
                add(name, p.returncode == 0, p.stdout + p.stderr)
            except Exception as e:
                add(name, False, str(e))

        def deploy_changed(restoring=False):
            touched = lambda prefix: any(c.startswith(prefix) for c in changed)
            # The web root is fed by shell/ + shared/ + apps/ (see shell/install.sh,
            # which WALKS exactly these). Every one of them must trigger the redeploy:
            # miss one and an Update pulls the code but never installs it, leaving the
            # served page stale with nothing reporting it. WEB_SOURCE_DIRS is asserted
            # against shell/install.sh's own walk in test_api_update.py — keep them in
            # step rather than trusting this list.
            WEB_SOURCE_DIRS = ("shell/", "shared/", "apps/")
            # Run as APP_USER ($HOME must be the user's, set by sudo -H). No login
            # shell, so no MOTD banner in the output.
            if any(touched(d) for d in WEB_SOURCE_DIRS):
                try:
                    p = subprocess.run(
                        ["sudo", "-n", "-u", APP_USER, "-H",
                         os.path.join(REPO_DIR, "shell", "install.sh")],
                        cwd=REPO_DIR, capture_output=True, text=True, timeout=120)
                    add("deploy desktop & apps", p.returncode == 0, p.stdout + p.stderr)
                except Exception as e:
                    add("deploy desktop & apps", False, str(e))
            # browser/ and terminal/ touch nginx → run as root (manager is root) with
            # APP_USER passed in; skip apt/systemd, just redeploy files + reload nginx.
            base_env = {"APP_USER": APP_USER, "INSTALL_DEPS": "0", "INSTALL_SYSTEMD": "0"}
            if touched("apps/everyday/browser/"):
                deploy("deploy browser", ["./apps/everyday/browser/install.sh"], base_env)
            if touched("server/") or touched("apps/everyday/terminal/"):
                deploy("deploy terminal & nginx", ["./server/install.sh"], base_env)
            # office/ → just re-render the /onlyoffice/ nginx snippet. INSTALL_CONTAINER=0
            # keeps the live OnlyOffice container (an in-app update must not tear it down
            # — that drops open editors + ~1-2 min downtime); container/image changes
            # need a full deploy, same as systemd-unit changes for browser/terminal. The
            # bundled new-doc templates (office/templates/) need no step — the manager
            # reads them straight from the checkout.
            if touched("apps/everyday/office/"):
                deploy("deploy office (nginx)", ["./apps/everyday/office/install.sh"],
                       {**base_env, "INSTALL_CONTAINER": "0"})
            # files/ — re-render the /fileview/ nginx snippet and restart any running
            # per-user file agents so new fileagent.py code takes effect at once.
            # INSTALL_DEPS/SYSTEMD=0 keeps it to config (idempotent) + nginx.
            if touched("apps/everyday/files/"):
                deploy("deploy files & nginx", ["./apps/everyday/files/install.sh"], base_env)
            # claude-usage/ — the opt-in usage proxy runs in-place from the checkout,
            # so install.sh (INSTALL_SYSTEMD=0) just re-renders nothing and try-restarts
            # the proxy IF it's running (feature on), picking up new proxy code.
            if touched("apps/utilities/claude-usage/"):
                deploy("deploy claude-usage", ["./apps/utilities/claude-usage/install.sh"], base_env)


            # Stage Lite last: no later main-site writer may overwrite its
            # pending rollback snapshot while the restart watchdog takes over.
            if not restoring and touched("apps/everyday/browser-lite/"):
                deploy("deploy optional Browser Lite", ["./apps/everyday/browser-lite/install.sh"],
                       {**base_env, "DEFER_MANAGER_RESTART": "1"})

        deploy_changed()

        # Restart the manager out-of-band (via a transient timer so it survives
        # our own death) only if its code changed — after the response is sent.
        # Any .py directly under server/ is a manager module (terminal-manager.py
        # and its siblings like system_status.py); tests/ is excluded by the
        # no-slash check, and the Terminal app's own runtime is a separate app.
        browser_pending = os.path.isfile("/var/lib/vibetop/browser-proxy-deploy/pending.json")
        restart = browser_pending or any(c.startswith("server/") and c.endswith(".py")
                      and "/" not in c[len("server/"):] for c in changed)
        # A redeploy step (install.sh) can fail after the pull succeeded — the
        # code is on disk but not actually deployed (nginx not reloaded, units
        # not re-rendered). Surface that as ok:false so the Update app doesn't
        # report success (and reload onto a half-deployed shell), and log it as a
        # 'failed' event rather than the 'updated' recorded above.
        failed = [s["name"] for s in steps if not s["ok"]]
        # COMPILE THE CODE WE ARE ABOUT TO RESTART ONTO. Nothing verified the
        # pulled sources: if server/terminal-manager.py landed with a syntax or
        # import error, the out-of-band restart below failed, Restart=on-failure
        # retried, and StartLimitBurst gave up after ~10 attempts. nginx's
        # auth_request points at the dead manager, so EVERY protected surface
        # 500s — terminals included — and the operator cannot use the product to
        # fix the product. Recovery is SSH + git reset.
        #
        # py_compile is cheap and catches the whole class that makes the process
        # unstartable. It is not a test suite and does not pretend to be: a
        # runtime bug can still get through; the restart watchdog checks that.
        # A file that cannot be parsed must never become the running manager.
        if restart and not failed:
            bad = _uncompilable_sources()
            if bad:
                failed = ["compile: " + ", ".join(bad)]
                restart = False
                log.error("update: refusing to restart onto code that does not "
                          "compile: %s", bad)
        deploy_ok = not failed
        recovery_restart = False
        if not deploy_ok:
            # The old manager is still running. Restore BOTH the source and
            # anything already deployed from it before releasing the reload
            # hold; otherwise a failed update strands a mixed-version product.
            rollback_ok = False
            if browser_pending:
                try:
                    production_activation().rollback(refresh_manager=False)
                    # The old manager may have lazily loaded the candidate in
                    # this window. Refresh it after restoring code and replying.
                    recovery_restart = True
                    add("rollback Browser Lite configuration", True, "previous configuration restored")
                except Exception as error:
                    add("rollback Browser Lite configuration", False, str(error))
            if before:
                rok, rout = self._git_as_user(["reset", "--hard", before])
                add("rollback source to previous commit", rok, rout)
                if rok:
                    first_restore_step = len(steps)
                    deploy_changed(restoring=True)
                    rollback_ok = all(s["ok"] for s in steps[first_restore_step:])
            add("rollback deployment", rollback_ok,
                "previous version restored" if rollback_ok else
                "automatic restore failed; inspect the update log on the host")
            _append_update_history({"time": int(time.time()), "event": "failed",
                                    "message": ("rolled back: " if rollback_ok else
                                                "ROLLBACK FAILED: ") + ", ".join(failed)[:180]})
        else:
            _append_update_history({"time": int(time.time()), "event": "updated",
                                    "from": (before or "")[:7], "to": (after or "")[:7],
                                    "commits": commits})
        log.info("update: %s..%s applied (%d file(s) changed, restart=%s, deploy_ok=%s)",
                 (before or "")[:7], (after or "")[:7], len(changed), restart, deploy_ok)
        self._json(200, {"ok": deploy_ok, "log": steps, "changed": changed,
                         "restart": restart and deploy_ok,
                         "recoveryRestart": recovery_restart and rollback_ok,
                         "failed": failed,
                         "message": (("Updated. Restarting the API to apply manager "
                                      "changes…" if restart else "Updated.") if deploy_ok
                                     else ("Update failed and the previous version was restored."
                                           if rollback_ok else
                                           "Update failed and automatic rollback failed — "
                                           "check the log and resolve on the host."))})
        # Only restart the manager if the redeploy actually succeeded — restarting
        # onto a half-deployed tree would compound the failure.
        if (restart and deploy_ok) or (recovery_restart and rollback_ok):
            target = after if deploy_ok else before
            try:
                subprocess.Popen(
                    ["systemd-run", "--on-active=3",
                     "/usr/bin/python3", os.path.join(REPO_DIR, "server", "update-watchdog.py"),
                     REPO_DIR, APP_USER, before, target,
                     str(self.server.server_address[1])],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except Exception:
                pass

    # ---- public share links (Files app) -------------------------------------
    def _share_url(self, token):
        """Public URL for a token: SHARE_PUBLIC_BASE if set, else derived from the
        request Host + X-Forwarded-Proto so the link matches how you reached the
        app (tunnel host over the tunnel, LAN IP on the LAN)."""
        if SHARE_PUBLIC_BASE:
            return SHARE_PUBLIC_BASE + "/s/" + token
        host = self.headers.get("Host", "") or "127.0.0.1"
        proto = self.headers.get("X-Forwarded-Proto") or "http"
        return "%s://%s/s/%s" % (proto, host, token)

    def _handle_share_create(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # POST /api/share {path, ttl(days)} -> mint a public read-only link.

        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        rel = (data.get("path") or "").strip()
        owner = _ctx_user()
        root, target, kind = None, None, None
        if rel.startswith("/"):
            # AN ABSOLUTE PATH MEANS THAT PATH. It used to be read as
            # home-relative first, so sharing /etc/hosts published ~/etc/hosts
            # when one existed: a different file from the one selected.
            home_real = os.path.realpath(_share_root(owner))
            try:
                real = os.path.realpath(rel)
            except ValueError:
                real = ""
            if real.startswith(home_real + os.sep):
                rel = real[len(home_real) + 1:]
                target, kind = _safe_share_target(rel, owner)
            else:
                root, xrel = _share_extra_target(rel, owner)
                if root:
                    target, kind = _safe_share_target(xrel, owner, root=root)
                    rel = xrel
        else:
            target, kind = _safe_share_target(rel, owner)
        if kind == "dir" and target and not _share_ls(target, target, owner, True).get("ok"):
            target = None                       # the owner cannot open it
        if not target:
            return self._json(400, {"error": "not shareable: must be a file or folder "
                                             "under home or an allowed share location, "
                                             "and not a dotfile"})
        ttl = data.get("ttl", SHARE_DEFAULT_TTL_DAYS)
        try:
            ttl = float(ttl)
        except (TypeError, ValueError):
            ttl = SHARE_DEFAULT_TTL_DAYS
        if ttl != ttl or ttl > 3650:               # NaN, or beyond ten years
            return self._json(400, {"error": "ttl out of range"})
        now = time.time()
        expires = 0 if ttl <= 0 else now + ttl * 86400
        token = secrets.token_urlsafe(16)          # 128-bit unguessable capability
        name = os.path.basename(target.rstrip("/")) or "share"
        with _shares_lock:
            reg = _read_shares()
            _share_prune(reg, now)
            # Each owner has their own allowance, and reaching it is refused
            # rather than evicting: the cap used to be global and evict the
            # oldest link whoever owned it, so one user creating links deleted
            # another user's.
            mine = sum(1 for e in reg.values()
                       if isinstance(e, dict) and e.get("owner", APP_USER) == owner)
            if mine >= SHARE_MAX:
                _write_shares(reg)
                return self._json(409, {"error": "too many share links — revoke one first"})
            reg[token] = {"rel": rel.lstrip("/"), "name": name, "kind": kind,
                          "owner": owner, "created": now, "expires": expires, "hits": 0}
            if root:
                reg[token]["root"] = root
            _write_shares(reg)
        log.info("share created: %s (%s) token=%s… expires=%s",
                 name, kind, token[:6], int(expires))
        return self._json(200, {"token": token, "url": self._share_url(token),
                                "name": name, "kind": kind, "expires": int(expires)})

    def _handle_share_list(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET /api/share/list -> active shares (authed; for the manage UI).
        now = time.time()
        with _shares_lock:
            reg = _read_shares()
            _share_prune(reg, now)
            _write_shares(reg)
            me = _ctx_user()
            items = [{
                "token": tok,
                "url": self._share_url(tok),
                "name": ent.get("name", ""),
                "rel": ent.get("rel", ""),
                "kind": ent.get("kind", "file"),
                "created": int(ent.get("created", 0)),
                "expires": int(ent.get("expires", 0)),
                "hits": int(ent.get("hits", 0)),
            } for tok, ent in reg.items()
                if isinstance(ent, dict) and ent.get("owner", APP_USER) == me]
        items.sort(key=lambda x: x["created"], reverse=True)
        return self._json(200, {"shares": items})

    def _handle_share_update(self):
        """POST /api/share/update {token, ttl(days)} -- give one of the caller's
        own links a new lifetime, counted from now. The URL does not change, so
        a link already sent out keeps working (or stops) without re-sending."""
        if not self._require_authed():
            return
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
            ttl = float(data.get("ttl"))
        except (ValueError, TypeError, AttributeError):
            return self._json(400, {"error": "ttl (days) is required"})
        if ttl != ttl or ttl > 3650:                 # NaN, or beyond ten years
            return self._json(400, {"error": "ttl out of range"})
        token = str(data.get("token") or "").strip()
        now = time.time()
        expires = 0 if ttl <= 0 else now + ttl * 86400
        with _shares_lock:
            reg = _read_shares()
            _share_prune(reg, now)
            ent = reg.get(token)
            if not isinstance(ent, dict) or ent.get("owner", APP_USER) != _ctx_user():
                _write_shares(reg)
                return self._json(404, {"error": "no such link"})
            ent["expires"] = expires
            _write_shares(reg)
        return self._json(200, {"ok": True, "token": token, "expires": int(expires)})

    def _handle_share_revoke(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # POST /api/share/revoke {token}
        raw = self._read_body(64 * 1024)
        if raw is None:
            return self._json(400, {"error": "invalid or too-large body"})
        try:
            data = json.loads(raw or b"{}")
        except ValueError:
            return self._json(400, {"error": "invalid json"})
        token = (data.get("token") or "").strip()
        removed = False
        with _shares_lock:
            reg = _read_shares()
            # Only the owner may revoke their own link.
            if token in reg and reg[token].get("owner", APP_USER) == _ctx_user():
                del reg[token]
                removed = True
            _share_prune(reg)
            _write_shares(reg)
        return self._json(200, {"ok": True, "removed": removed})

    def _share_safety_headers(self, site=False, active=False, listing=False):
        # The file is served from the app's OWN origin, so neutralize any active
        # content: nosniff + a null/sandbox CSP mean a shared .html/.svg can't run
        # JS in-origin even if a browser tried to render it.
        #
        # A folder site is the one place a page MAY run (`active`), and then only
        # in an opaque origin (SHARE_SITE_CSP has no allow-same-origin): it can
        # reach neither vibetop nor a visitor's session. Its assets are public to
        # anyone holding the link, so they are readable cross-origin -- that is
        # what lets the sandboxed page fetch its own data files.
        self.send_header("X-Content-Type-Options", "nosniff")
        if active:
            csp = SHARE_SITE_CSP
        elif listing:
            csp = "default-src 'none'; style-src 'unsafe-inline'; sandbox allow-downloads"
        else:
            csp = "default-src 'none'; sandbox"
        self.send_header("Content-Security-Policy", csp)
        if site:
            self.send_header("Access-Control-Allow-Origin", "*")
            self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cache-Control", "private, no-store")

    def _handle_share_serve(self):
        # GET/HEAD /s/<token>[?dl=1] -- PUBLIC, no auth; the token is the only gate.
        parsed = urllib.parse.urlparse(self.path)
        token = parsed.path[len("/s/"):].split("/")[0]
        if not re.match(r"^[A-Za-z0-9_-]{8,64}$", token or ""):
            return self.send_error(404)
        force_dl = "dl" in urllib.parse.parse_qs(parsed.query)
        now = time.time()
        ent = None
        with _shares_lock:
            reg = _read_shares()
            before = len(reg)
            _share_prune(reg, now)
            e = reg.get(token)
            changed = len(reg) != before
            if isinstance(e, dict):
                ent = dict(e)
                # count a fresh visit: not each range, not each file of a folder site
                if not self.headers.get("Range") and parsed.path.rstrip("/") == "/s/" + token:
                    reg[token]["hits"] = int(e.get("hits", 0)) + 1
                    changed = True
            if changed:
                _write_shares(reg)
        if ent is None:
            return self.send_error(404)
        # Re-validate the target on every fetch (moved/replaced/now-dotfile -> 404),
        # fenced to the OWNER's home (this request is cookieless/public).
        owner = ent.get("owner", APP_USER)
        target, kind = _safe_share_target(ent.get("rel", ""), owner, root=ent.get("root"))
        if not target or kind != ent.get("kind", "file"):
            return self.send_error(404)
        if kind == "dir":
            return self._serve_share_site(target, ent.get("name") or "share", owner, token,
                                          parsed, force_dl)
        if parsed.path != "/s/" + token:
            return self.send_error(404)          # a file share has nothing beneath it
        return self._serve_share_file(target, ent.get("name") or os.path.basename(target),
                                      force_dl, self.headers.get("Range"),
                                      base=os.path.realpath(ent.get("root") or _share_root(owner)),
                                      owner=owner)

    def _serve_share_site(self, target, name, owner, token, parsed, force_dl):
        """A shared folder as a read-only site: its index.html or a listing at
        the root, any file beneath it by path. `target` is both the folder and
        the fence -- nothing outside it, no dot names, no symlinks out."""
        sub = parsed.path[len("/s/") + len(token):]
        query = urllib.parse.parse_qs(parsed.query, keep_blank_values=True)
        if sub in ("", "/") and "zip" in query:
            return self._serve_share_zip(target, name, owner, token=token)
        if sub == "":
            self.send_response(302)              # relative links need the slash
            self.send_header("Location", "/s/" + token + "/")
            self.send_header("Content-Length", "0")
            self._share_safety_headers()
            self.end_headers()
            return
        try:
            rel = urllib.parse.unquote(sub, errors="strict")
        except (UnicodeDecodeError, ValueError):
            return self.send_error(404)
        norm = posixpath.normpath(rel)
        if "\x00" in rel or any(seg.startswith(".") for seg in norm.split("/") if seg):
            return self.send_error(404)
        path = target if norm == "/" else target + norm
        rng = self.headers.get("Range")
        if not rel.endswith("/"):
            kind = _share_ls(path, target, owner, True).get("kind")
            if kind == "file":
                return self._serve_share_file(path, os.path.basename(path), force_dl, rng,
                                              base=target, owner=owner, site=True)
            if kind != "dir":
                return self.send_error(404)
            self.send_response(302)
            self.send_header("Location", "./" if norm == "/" else
                             urllib.parse.quote(os.path.basename(path)) + "/")
            self.send_header("Content-Length", "0")
            self._share_safety_headers()
            self.end_headers()
            return
        listing = _share_ls(path, target, owner)
        if not listing.get("ok") or listing.get("kind") != "dir":
            return self.send_error(404)
        if listing.get("index"):
            return self._serve_share_file(path.rstrip("/") + "/index.html", "index.html", False,
                                          rng, base=target, owner=owner, site=True)
        body = _share_listing_html(name, norm, listing)
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._share_safety_headers(listing=True)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def _serve_share_agent(self, path, name, owner, kind, force_dl=False, range_hdr=None,
                           base=None, site=False):
        """Stream a public share from the owner's agent, where OS permissions apply."""
        ok, _err = _ensure_fileagent(owner)
        if not ok:
            return self.send_error(503)
        req = {"op": "share-download" if kind == "file" else "share-zip",
               "path": path, "root": base or os.path.realpath(_share_root(owner)),
               "head": self.command == "HEAD"}
        if kind == "file":
            req["range"] = range_hdr or ""
        else:
            req.update(max_files=SHARE_ZIP_MAX_FILES, max_bytes=SHARE_ZIP_MAX_BYTES)
        s = _fs_connect(owner, req)
        if not s:
            return self.send_error(503)
        started = False
        try:
            if kind == "dir":
                # The agent sends its header only once the whole archive exists;
                # _fs_connect's 30s would drop any folder that takes longer.
                s.settimeout(3600)
            head, rest = _fs_read_header(s)
            started = True
            if not head.get("ok"):
                if head.get("code") == "erange":
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % head.get("total", 0))
                    self.end_headers()
                    return
                return self.send_error(413 if head.get("code") == "etoobig" else 404)
            active = False
            if kind == "dir":
                ctype, inline = "application/zip", False
                name = (name or "share") + ".zip"
            else:
                ctype, inline, active = _share_content(name, force_dl, site)
            partial = bool(head.get("partial"))
            self.send_response(206 if partial else 200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(head["size"]))
            self.send_header("Accept-Ranges", "bytes" if kind == "file" else "none")
            if partial:
                self.send_header("Content-Range", "bytes %d-%d/%d" %
                                 (head["start"], head["end"], head["total"]))
            self.send_header("Content-Disposition", _content_disposition(name, inline))
            self._share_safety_headers(site=site, active=active)
            self.end_headers()
            if self.command == "HEAD":
                return
            remaining = head["size"]
            if rest:
                self.wfile.write(rest[:remaining])
                remaining -= len(rest[:remaining])
            while remaining > 0:
                chunk = s.recv(min(65536, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)
        except (OSError, BrokenPipeError, ConnectionError):
            if not started:                     # the agent never answered
                try:
                    self.send_error(504)
                except OSError:
                    pass
        finally:
            s.close()

    def _serve_share_file(self, path, name, force_dl, range_hdr, base=None, owner=None,
                          site=False):
        if owner and os.geteuid() == 0:
            return self._serve_share_agent(path, name, owner, "file", force_dl,
                                           range_hdr, base, site=site)
        # OPEN ONCE, THEN VALIDATE THE DESCRIPTOR. `_safe_share_target` fences the
        # path correctly, but it returns a PATH — and this then resolved that path
        # twice more (getsize, open), as root, with every component under the
        # OWNER's control. Between the check and the open the owner can swap a
        # directory component for a symlink, hammering their own cookieless /s/
        # link, and root opens whatever it now points at. (The `limit_req` on /s/
        # is no bound: a local user reaches 127.0.0.1:7680 directly.)
        #
        # An fd cannot be swapped underneath us. `/proc/self/fd/N` gives the TRUE
        # path of the file actually opened, after every symlink — so validating
        # THAT against the fence, and serving from the same descriptor, closes the
        # window instead of narrowing it.
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
        except OSError:
            return self.send_error(404)
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                raise OSError("not a regular file")
            if base is not None:
                real = os.readlink("/proc/self/fd/%d" % fd)
                if real != base and not real.startswith(base + os.sep):
                    log.warning("share: opened %s resolved OUTSIDE the fence (%s)",
                                path, real)
                    raise OSError("outside the fence")
            size = st.st_size
        except OSError:
            os.close(fd)
            return self.send_error(404)
        ctype, inline, active = _share_content(name, force_dl, site)
        start, end, partial = 0, size - 1, False
        if range_hdr:
            m = re.match(r"bytes=(\d*)-(\d*)$", range_hdr.strip())
            if m and (m.group(1) or m.group(2)):
                if m.group(1) == "":
                    start, end = max(0, size - int(m.group(2))), size - 1
                else:
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else size - 1
                if start > end or start >= max(size, 1):
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.end_headers()
                    return
                end = min(end, size - 1)
                partial = True
        length = end - start + 1
        self.send_response(206 if partial else 200)
        # inline only for the safe allowlist; everything else downloads as octet-stream
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if partial:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Content-Disposition", _content_disposition(name, inline))
        self._share_safety_headers(site=site, active=active)
        self.end_headers()
        if self.command == "HEAD":
            os.close(fd)
            return
        try:
            f = os.fdopen(fd, "rb")             # the SAME descriptor we validated
        except OSError:
            os.close(fd)                        # fdopen did not take ownership
            return
        try:
            with f:
                f.seek(start)
                remaining = length
                while remaining > 0:
                    chunk = f.read(min(65536, remaining))
                    if not chunk:
                        break
                    self.wfile.write(chunk)
                    remaining -= len(chunk)
        except (OSError, BrokenPipeError, ConnectionError):
            pass

    def _serve_share_zip(self, absdir, name, owner=None, token=None):
        # A shared FOLDER -> an on-the-fly .zip (built to a temp file on disk, then
        # streamed). Skips dotfiles/dot-dirs and any symlink escaping the owner's root.
        #
        # HEAD ANSWERS WITHOUT BUILDING. The `self.command == "HEAD"` check used to
        # sit AFTER the walk, the compression and the getsize — so a request that
        # costs a client one packet cost the shared root manager a full archive of
        # a tree up to 50k files / 10 GiB. A HEAD on a folder share now reports the
        # type and that the length is unknown, which is what an on-the-fly archive
        # honestly is.
        if self.command == "HEAD":
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Disposition",
                             _content_disposition((name or "share") + ".zip"))
            self.send_header("Accept-Ranges", "none")
            self._share_safety_headers()
            self.end_headers()
            return
        if owner and os.geteuid() == 0:
            try:
                with _zip_slot(token):
                    # The folder is its own fence: right for a share outside
                    # home too, where the home root matched nothing.
                    return self._serve_share_agent(absdir, name, owner, "dir", base=absdir)
            except _ZipBusy:
                self.send_response(503)
                self.send_header("Retry-After", "10")
                self.end_headers()
                return
        base = os.path.realpath(absdir)        # the folder is its own fence
        tmpdir = _office_cache_dir(owner)
        try:
            os.makedirs(tmpdir, exist_ok=True)
        except OSError:
            tmpdir = None
        try:
            gate = _zip_slot(token).__enter__()
        except _ZipBusy as e:
            # 503 + Retry-After, not a queue: a waiting thread is still a held
            # thread, and the point is to stop one link occupying the manager.
            self.send_response(503)
            self.send_header("Retry-After", "10")
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self._share_safety_headers()
            self.end_headers()
            self.wfile.write(("Archive busy (%s) — retry in a few seconds.\n"
                              % e).encode())
            return
        fd, tmppath = tempfile.mkstemp(prefix=".share-", suffix=".zip", dir=tmpdir)
        os.close(fd)
        try:
            total = count = 0
            top = os.path.basename(absdir.rstrip("/")) or "share"
            with zipfile.ZipFile(tmppath, "w", zipfile.ZIP_DEFLATED, allowZip64=True) as z:
                try:
                    _pw = pwd.getpwnam(owner)
                    _owner_uid = _pw.pw_uid
                    _owner_gids = set(os.getgrouplist(owner, _pw.pw_gid))
                except (KeyError, OSError):
                    _owner_uid, _owner_gids = -1, set()   # unknown -> nothing readable
                for root, dirs, files in os.walk(absdir):
                    dirs[:] = [d for d in dirs if not d.startswith(".")]
                    for fn in files:
                        if fn.startswith("."):
                            continue
                        p = os.path.join(root, fn)
                        if os.path.islink(p):
                            continue
                        rp = os.path.realpath(p)
                        if rp != base and not rp.startswith(base + os.sep):
                            continue            # escaped the fence
                        if not os.path.isfile(rp):
                            continue
                        try:
                            st = os.stat(rp)
                        except OSError:
                            continue
                        # Same rule as a single-file share: the fence proves the
                        # path is inside the owner's home, not that the owner can
                        # READ it. Without this, a 0600 file another tenant left
                        # in a world-writable directory of the owner's home was
                        # zipped up and served over a cookieless public URL.
                        if not _stat_readable_by(st, _owner_uid, _owner_gids):
                            continue
                        sz = st.st_size
                        count += 1
                        total += sz
                        if count > SHARE_ZIP_MAX_FILES or total > SHARE_ZIP_MAX_BYTES:
                            raise _ShareTooBig()
                        try:
                            z.write(rp, os.path.join(top, os.path.relpath(p, absdir)))
                        except OSError:
                            continue
            zsize = os.path.getsize(tmppath)
            fn = (name or "share") + ".zip"
            self.send_response(200)
            self.send_header("Content-Type", "application/zip")
            self.send_header("Content-Length", str(zsize))
            self.send_header("Content-Disposition", _content_disposition(fn))
            self._share_safety_headers()
            self.end_headers()
            with open(tmppath, "rb") as f:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
        except _ShareTooBig:
            self.send_error(413, "Folder too large to share as a zip")
        except (OSError, BrokenPipeError, ConnectionError):
            pass
        finally:
            # Both the slot and the temp file must be released even when the
            # client disconnects mid-stream — otherwise a few aborted downloads
            # wedge the gate closed for everyone.
            gate.__exit__(None, None, None)
            try:
                os.unlink(tmppath)
            except OSError:
                pass

    def do_HEAD(self):
        self._bind_request_user()
        if self.path.startswith("/s/"):
            return self._handle_share_serve()
        if self.path.startswith("/api/video/media"):
            return self._handle_video_media()
        if self.path.startswith("/api/file/image"):
            return self._handle_image_media()
        self.send_error(404)

    def do_GET(self):
        if self.path.startswith("/__browser_proxy/"):
            try:
                bridge = browser_proxy.configured(_user_token_epoch)
            except Exception:
                return self._json(503, {"error": "Browser Lite is unavailable. Retry shortly."})
            return bridge.handle(self) if bridge else self._json(404, {"error": "not installed"})
        self._bind_request_user()
        if not self._api_gate():
            return
        if self.path == "/api/authcheck":
            return self._handle_authcheck()
        if self.path.startswith("/api/browser-lite/"):
            return browser_lite.handle(self, _ctx_user(), _resource_props() + _selinux_props())
        if self.path.split("?", 1)[0] == "/api/fileview/enter":
            return self._handle_fileview_enter()
        if self.path.startswith("/api/fileview/raw/"):
            return self._handle_fileview_raw()
        if self.path == "/api/ping":
            # Trivial liveness probe (no side effects): the systemd watchdog and
            # any external monitor hit this to confirm the HTTP loop is answering.
            self._json(200, {"ok": True})
            return
        if self.path.partition("?")[0] == "/api/speed-test":
            return self._handle_speed_test()
        if self.path == "/api/me":
            # Never answer a cookieless caller with the service account's
            # identity — see the /api/fs/* rule (v1.19.106).
            if not self._require_authed():
                return
            # The authenticated principal for this request + their real home and
            # display (GECOS) name. Front-ends that are static files (can't be
            # stamped per-user) use this: files.html anchors the Files app at ~
            # (the app browses from /), and the desktop shell shows who's
            # signed in (Start menu + logout menu).
            user = _ctx_user()
            name = ""
            try:
                # GECOS field 1 is the full name (comma-separated: name,room,...).
                name = (pwd.getpwnam(user).pw_gecos or "").split(",")[0].strip()
            except KeyError:
                pass
            self._json(200, {"user": user, "home": _ctx_home(), "name": name,
                             "can_sudo": _can_sudo(user),
                             "via_access": self._via_cf_access()})
            return
        if self.path == "/api/config/idle":
            return self._handle_config_idle_get()
        if self.path == "/api/config/hints":
            return self._handle_config_hints_get()
        if self.path == "/api/config/startmenu":
            return self._handle_config_startmenu_get()
        if self.path == "/api/config/power":
            return self._handle_config_power_get()
        if self.path == "/api/config/terminal":
            return self._handle_config_terminal_get()
        if self.path == "/api/config/resources":
            return self._handle_config_resources_get()
        if self.path == "/api/config/disk":
            return self._handle_config_disk_get()
        if self.path == "/api/config/services":
            return self._handle_config_services_get()
        if self.path == "/api/config/users":
            return self._handle_config_users_get()
        if self.path == "/api/config/sessions":
            return self._handle_config_sessions_get()
        if self.path == "/api/terminals/status":
            # Scheduled messages ride this poll (terminals.html already runs it
            # every ~2.5s) rather than adding a second client loop — the same
            # consolidate-onto-an-existing-poll rule the desktop heartbeat follows.
            # Tab order rides this poll too, for the same reason the schedules
            # do: it changes rarely, it is a few integers, and a second client
            # loop to carry it would cost more than the field does. Read from
            # disk uncached — the file is tiny and a reorder must reach the
            # user's other devices on the very next tick, not up to 2s later.
            # Terminals with saved state count as open: after a reboot nothing
            # is running, and this list is the tab set the page rebuilds. Each
            # tab's first /tN/ request then cold-starts and restores it.
            user = _ctx_user()
            running = self._get_running_terminals()
            restorable = _cached("restorable_terminals:" + user, 2.0,
                                 lambda: _restorable_terminals(user))
            waiting = [n for n in restorable if n not in running]
            if waiting:
                _autostart_restorable(user, waiting)
            tabs = sorted(set(running) | set(restorable))
            unprotected = _cached("unprotected_terminals:" + user, 10.0,
                                  lambda: _unprotected_terminals(user, list(running)))
            self._json(200, {"running": tabs,
                             "unprotected": [n for n in unprotected if n in running],
                             "order": _read_tab_order(),
                             "schedules": self._schedules_payload()})
            return
        if self.path.split("?")[0] == "/api/work/events":
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            try:
                after = max(0, int(q.get("after", ["0"])[0]))
            except ValueError:
                after = 0
            user = _ctx_user()
            return self._json(200, {"seq": _events.seq(user), "events": _events.after(user, after)})
        if self.path == "/api/push":
            user = _ctx_user()
            admin = _is_admin(self._session_user()) if self._session_user() else False
            subs = _push.subscriptions(user)
            out = {"key": _push.public_key(),
                   "subscriptions": len(subs),
                   # Which of YOUR browsers are subscribed, newest last.
                   "devices": [webpush.device_label(x.get("ua")) for x in subs],
                   "contact": bool(_push.contact), "admin": admin}
            if admin:      # the address itself is the admin's to see and change
                out["contactValue"] = _push.contact or ""
            return self._json(200, out)
        if self.path == "/api/claude/reset-alerts":
            return self._handle_reset_alerts()
        if self.path == "/api/work":
            user = _ctx_user()
            running = list(self._get_running_terminals())
            self._json(200, _cached("work:" + user, 3.0,
                                    lambda: _work_snapshot(user, running)))
            return
        if self.path == "/api/terminals/schedules":
            self._json(200, {"schedules": self._schedules_payload()})
            return
        if self.path == "/api/terminals/names":
            self._json(200, {"names": _read_tab_names(), "order": _read_tab_order()})
            return
        if self.path == "/api/x/windows":
            return self._handle_x_windows()
        if self.path.startswith("/api/office/config"):
            return self._handle_office_config()
        if self.path.startswith("/api/office/download"):
            return self._handle_office_download()
        if self.path.startswith("/api/office/doc"):
            return self._handle_office_doc()
        if self.path.startswith("/api/office/preview"):
            return self._handle_office_preview()
        if self.path.startswith("/api/video/info"):
            return self._handle_video_info()
        if self.path.startswith("/api/video/media"):
            return self._handle_video_media()
        if self.path.startswith("/api/video/subs"):
            return self._handle_video_subs()
        if self.path.startswith("/api/file/image"):
            return self._handle_image_media()
        if self.path.startswith("/api/fs/download"):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            return self._fs_stream_out({"op": "download", "path": q.get("path", [""])[0]},
                                       inline=bool(q.get("inline")))
        if self.path.startswith("/api/fs/zip"):
            q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            paths = [p for p in q.get("paths", [""])[0].split("\x00") if p] or q.get("path", [])
            return self._fs_stream_out({"op": "zip", "paths": paths})
        if self.path.startswith("/api/fs/"):
            return self._handle_fs()
        if self.path == "/api/update" or self.path.startswith("/api/update?"):
            # `?build=1` is the shell's liveness poll (every client, every 15s). It
            # wants ONE field, so it must not pay for the full payload: the normal
            # response runs `git log` twice and inlines the whole update history
            # (~44 KB measured) behind the history-file lock. Answer it from the
            # deployed sw.js alone.
            _q = urllib.parse.urlparse(self.path).query.split("&")
            if "build=1" in _q:
                self._json(200, {"build": _shell_version()})
                return
            # `?version=1` is the desktop's version strip, fetched on EVERY cold
            # load, PWA resume and post-deploy reload. It reads three short
            # strings, and the full payload measured 47KB -- 46.9KB of which is
            # the per-host update history it never looks at. On a phone that is
            # the first request of the session, competing with the shell itself.
            if "version=1" in _q:
                info = self._update_version_info()
                info.pop("history", None)
                self._json(200, info)
                return
            self._json(200, self._update_version_info())
            return
        if self.path == "/api/system/status":
            _hist_saw_monitor()          # this route IS the Monitor polling
            self._json(200, self._get_system_status())
            return
        if self.path.split("?")[0] == "/api/system/history":
            return self._handle_system_history()
        if self.path == "/api/claude/usage":
            if not self._require_admin():   # discloses APP_USER's plan usage
                return
            self._json(200, _claude_usage_payload())
            return
        # Unchanged transcript files are cached by each stats module. A cold
        # start still reads the entire corpus, which can take many seconds, so
        # let the already-supported pending UI wait without holding a request.
        if self.path in ("/api/claude/stats", "/api/codex/stats", "/api/agy/stats"):
            provider = self.path.split("/")[2]
            home = _office_home()
            try:
                val, have = _bg_cached(f"{provider}_stats:{home}", 45.0,
                                       lambda: _stats_from_worker(provider, home))
            except Exception as e:
                log.warning("%s stats failed: %s", provider, e)
                self._json(500, {"error": str(e)})
                return
            self._json(200, val if have else {"pending": True})
            return
        if self.path == "/api/share/list":
            return self._handle_share_list()
        if self.path == "/api/files/tabs" or self.path.startswith("/api/files/tabs?"):
            # Per-user state under _ctx_home() — a cookieless caller must not
            # read (or, via the POST twin, write) the service account's tabs.
            if not self._require_authed():
                return
            # A reader must identify itself as speaking the rev protocol (?v=2).
            # A bare GET is a client running pre-v1.19.355 code, and answering it
            # HONESTLY is what made it thrash: it compares our state to its own,
            # finds a difference it can no longer write away (its blind POSTs are
            # refused), and rebuilds its iframes every single poll — the user
            # watched a Mac that would not reload flash once a second. Its own
            # guard is `if (!s || !Array.isArray(s.paths)) return;`, so handing it
            # a body with NO paths key makes it do nothing at all: it stops
            # reconciling, stops flashing, and stays inert until it reloads into
            # code that can take part. See docs/design-decisions.md.
            if "v=2" not in urllib.parse.urlparse(self.path).query.split("&"):
                self._json(200, {"ok": False, "stale_client": True})
                return
            try:
                with open(_files_tabs_file()) as f:
                    data = json.load(f)
            except Exception:
                data = {}
            paths = _files_tab_paths(data.get("paths") if isinstance(data, dict) else None)
            if not paths:
                paths = [_files_tabs_default()]
            active = data.get("active") if isinstance(data, dict) else 0
            if not isinstance(active, int) or active < 0 or active >= len(paths):
                active = 0
            rev = data.get("rev") if isinstance(data, dict) else 0
            if not isinstance(rev, int) or rev < 0:
                rev = 0
            self._json(200, {"paths": paths, "active": active, "rev": rev})
            return
        if self.path == "/api/notes" or self.path.startswith("/api/notes?"):
            # No id -> tab index; ?id=N -> body and its revision.
            nid = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("id", [None])[0]
            if nid is None:
                self._json(200, _read_notes_index())
                return
            if not _safe_note_id(nid):
                self._json(400, {"error": "bad note id"})
                return
            try:
                note = _read_note(nid)
            except (OSError, UnicodeError):
                log.exception("could not read note")
                return self._json(500, {"error": "could not read note"})
            self._json(200, note)
            return
        if self.path.startswith("/api/desktop"):
            # GET /api/desktop?instance=<id>: this instance's own windows (for
            # restore) + the live cross-instance union (dots) + reset epoch.
            qs = urllib.parse.urlparse(self.path).query
            instance = urllib.parse.parse_qs(qs).get("instance", [""])[0][:64]
            now = time.time()
            # Claude usage reflects APP_USER's ~/.claude + a single shared proxy, so
            # only fold it for the operator (else it leaks the admin's plan usage to
            # every user). Non-admins get claude_usage:false and no numbers.
            cu = _claude_usage_enabled() and _is_admin(_ctx_user())
            nterm = len(self._get_running_terminals())   # Start-menu badge, folded on
            with _desktop_lock:
                state = _read_desktop_state()
                ent = state["instances"].get(instance) if instance else None
                if instance:
                    if not isinstance(ent, dict):
                        ent = {"open": [], "active": None}
                    ent["ts"] = now              # heartbeat: join the union now
                    state["instances"][instance] = ent
                    _desktop_cap(state)
                _desktop_prune_targets(state, now)
                if instance:
                    _write_desktop_state(state)
                want_sys = state.get("sys_stats", True)
                want_codex = state.get("codex_usage", False)
                want_agy = state.get("agy_usage", False)
                show_usage = state.get("usage_show", True)
                resp = {
                    "open": (ent or {}).get("open", []),
                    "active": (ent or {}).get("active"),
                    "running": _desktop_union(state, now),
                    "reset_epoch": state["reset_epoch"],
                    "close_targets": state["close_targets"],
                    "sys_stats": want_sys,
                    "codex_usage": want_codex,
                    "agy_usage": want_agy,
                    "usage_show": show_usage,
                    "claude_usage": cu,
                    "terminals_running": nterm,
                    "hostname": socket.gethostname(),   # the tab title; not tied to sys_stats
                    "event_seq": _events.seq(_ctx_user()),   # newest notice id; see /api/work/events
                }
            if want_sys:   # taskbar stats folded onto the heartbeat
                resp["system"] = self._get_system_status(WALL_POWER_STRIP_FRESH, want_procs=False)
            # With the master switch off nobody is looking at the bars, so the
            # readings are not fetched either (the flags above still say which
            # plans are switched on, for the panel).
            if cu and show_usage:         # Claude-Usage numbers folded on too (retires the 30s poll)
                _usage_fold(resp, "claude", _claude_usage_payload(cu))
            if want_codex and show_usage:
                _usage_fold(resp, "codex", _codex_usage_payload(_office_home(), True))
            if want_agy and show_usage:
                _usage_fold(resp, "agy", _agy_usage_payload(_ctx_user(), True))
            resp["warnings"] = _cached("sys_warnings", 5.0, _system_warnings)   # red-banner alerts (always)
            resp["hints"] = _cached("hints_enabled", 5.0, _read_hints_enabled)   # feature-tip kill-switch
            resp["start_layout"] = _cached("start_layout", 5.0, _read_startmenu_layout)
            self._json(200, resp)
            return
        if self.path == "/api/upload/list":
            files = []
            if _safe_user_dir(_upload_dir(), _ctx_user()) is not None:
                for name in sorted(os.listdir(_upload_dir())):
                    p = os.path.join(_upload_dir(), name)
                    try:
                        st = os.stat(p)
                    except OSError:
                        continue
                    if not os.path.isfile(p) or os.path.islink(p):
                        continue
                    files.append({"name": name, "size": st.st_size,
                                  "mtime": int(st.st_mtime)})
            # Newest first — quick-sync users care about what just landed.
            files.sort(key=lambda f: f["mtime"], reverse=True)
            # Compute the path relative to the REQUEST user's home so the client
            # can deep-link into Files (which is rooted at ~). It must be
            # _ctx_home(), not ~APP_USER: APP_USER is the no-login service
            # account (/opt/vibetop on prod), so measuring against it made
            # rel_to_home None for every real user and left the Upload app's
            # "Open in Files" button permanently disabled. realpath() on both
            # sides so a symlinked /home doesn't defeat the prefix test.
            rel = None
            try:
                home = os.path.realpath(_ctx_home())
                up = os.path.realpath(_upload_dir())
                if up.startswith(home.rstrip("/") + os.sep):
                    rel = up[len(home.rstrip("/")) + 1:]
            except OSError:
                pass
            self._json(200, {"dir": _upload_dir(), "rel_to_home": rel, "files": files})
            return
        if self.path == "/api/health":
            self._json(200, self._check_health())
            return
        if self.path == "/api/services/discover":
            # Auto-discovered network services (listening non-loopback sockets +
            # /proc cmdlines). Host-wide info incl. other users' processes ->
            # operator only (a non-admin shouldn't enumerate the host's services).
            if not self._require_admin():
                return
            # Memoized ~5s: the scan shells out to `ss` + reads /proc, and every
            # open Services dashboard polls this.
            self._json(200, _cached("services_discover", 5.0,
                                    service_discovery.discover))
            return
        if self.path == "/api/events":
            return self._handle_events()
        if self.path == "/api/metrics":
            return self._handle_metrics()
        if self.path.startswith("/s/"):
            return self._handle_share_serve()
        self.send_error(404)

    def _handle_metrics(self):
        # Snapshot the in-process counters (see _METRICS). A plain JSON snapshot —
        # no time series — meant for `curl …/api/metrics | jq` and a future
        # external monitor. Cheap enough to poll.
        with _metrics_lock:
            counted = _METRICS["request_counted"]
            avg = (_METRICS["request_seconds_total"] / counted) if counted else 0.0
            data = {
                "uptime_seconds": round(time.time() - _START_TIME, 1),
                "requests_total": _METRICS["requests_total"],
                "requests_in_flight": _METRICS["in_flight"],
                "request_avg_seconds": round(avg, 4),
                "responses": {str(k): v for k, v in _METRICS["responses"].items()},
                "errors_total": _METRICS["errors_total"],
                "sse_clients": _METRICS["sse_clients"],
                "terminals_started_total": _METRICS["terminals_started_total"],
                "terminals_stopped_total": _METRICS["terminals_stopped_total"],
            }
        data["terminals_running"] = len(self._get_running_terminals())
        self._json(200, data)

    def _handle_events(self):
        # Cap concurrent streams: each holds a thread for the client's lifetime and
        # ThreadingHTTPServer has no connection limit, so an abusive client could
        # exhaust the pool. A GLOBAL cap alone let ONE user's tabs (up to 64) starve
        # every other user's auto-refresh stream, so also enforce a per-user
        # sub-cap. Reject past either cap with 503 (EventSource auto-retries).
        user = _ctx_user()
        with _metrics_lock:
            cur_user = _sse_per_user.get(user, 0)
            if _METRICS["sse_clients"] >= _SSE_MAX_CLIENTS or cur_user >= _SSE_MAX_PER_USER:
                over = True
            else:
                _METRICS["sse_clients"] += 1
                _sse_per_user[user] = cur_user + 1
                over = False
        if over:
            try:
                self.send_response(503)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Retry-After", "10")
                self.send_header("Connection", "close")
                self.end_headers()
                self.wfile.write(b"too many event streams\n")
            except (OSError, ValueError):
                pass
            return
        try:
            self._events_stream()
        finally:
            with _metrics_lock:
                _METRICS["sse_clients"] -= 1
                _n = _sse_per_user.get(user, 0) - 1
                if _n > 0:
                    _sse_per_user[user] = _n
                else:
                    _sse_per_user.pop(user, None)

    def _events_stream(self):
        # Server-Sent Events: push a 'reload' when the deployed shell version
        # (sw.js VERSION) changes, so every connected client refreshes on deploy
        # with no client-side polling. X-Accel-Buffering:no disables nginx response
        # buffering for this stream (so no nginx config is needed); the ~18s pings
        # keep proxies from idling the connection out and detect a dead client.
        ver0 = _cached("shell_ver", 5.0, _shell_version)
        user = _ctx_user()                       # this stream's authenticated user (from the cookie)
        focus_seen = _browser_focus_count(user)
        try:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Accel-Buffering", "no")
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(f"retry: 5000\nevent: hello\ndata: {ver0}\n\n".encode())
            self.wfile.flush()
        except (OSError, ValueError):
            return
        last_ping = time.monotonic()
        while True:
            time.sleep(2)
            try:
                cur = _cached("shell_ver", 5.0, _shell_version)
                # HOLD THE SIGNAL WHILE AN UPDATE IS MID-FLIGHT. The update runs
                # shell/install.sh FIRST, which writes the new sw.js — and this
                # loop notices within ~2-7s and reloads every connected tab onto
                # the new shell while nginx still has the old config, the manager
                # is still the old process, and the remaining installers may not
                # have run or may be about to FAIL. The admin who pressed the
                # button gets ok:false; everyone else already reloaded onto a new
                # shell talking to an old API, and nothing un-deploys a web root.
                #
                # A DEADLINE, not a boolean: if the update dies mid-way (or the
                # process is killed between setting and clearing a flag), a
                # boolean would suppress every reload for the life of the process
                # — clients stale forever, which is worse than the problem. This
                # expires on its own, so the failure mode is "reloads resume a
                # little late" instead.
                if cur != ver0 and time.monotonic() < _update_quiet_until:
                    continue
                if cur != ver0 and cur != "?":
                    self.wfile.write(f"event: reload\ndata: {cur}\n\n".encode())
                    self.wfile.flush()
                    log.info("events: pushed reload %s->%s", ver0, cur)
                    return
                f = _browser_focus_count(user)   # a terminal opened a browser for this user
                if f != focus_seen:
                    focus_seen = f
                    self.wfile.write(b"event: open-browser\ndata: 1\n\n")
                    self.wfile.flush()
                    log.info("events: pushed open-browser for %s", user)
                now = time.monotonic()
                if now - last_ping >= 18:
                    self.wfile.write(b": ping\n\n")
                    self.wfile.flush()
                    last_ping = now
            except (OSError, ValueError):
                return   # client disconnected / write failed

    def _check_health(self):
        import urllib.request, ssl
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        checks = {
            "terminals": f"http://127.0.0.1:{BASE_PORT + 1}/t1/",
            "browser": f"http://127.0.0.1:{XPRA_PORT}/",
        }
        # Merge host-local services (each with a "key" and a "health" URL).
        try:
            with open(SERVICES_FILE) as f:
                for s in json.load(f):
                    key, url = s.get("key"), s.get("health") or s.get("url")
                    if key and url:
                        checks[key] = url
        except Exception:
            pass
        # Probe concurrently — sequentially, one down service (2s timeout)
        # delays every dot behind it.
        def probe(name_url):
            name, url = name_url
            try:
                kw = {"timeout": 2}
                if url.startswith("https"):
                    kw["context"] = ctx
                with urllib.request.urlopen(url, **kw):
                    pass          # close the response so the socket isn't leaked
                return name, True
            except urllib.error.HTTPError:
                return name, True
            except Exception:
                return name, False
        with ThreadPoolExecutor(max_workers=8) as ex:
            return dict(ex.map(probe, checks.items()))

    def _json(self, code, data):
        body = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        # API responses are dynamic — never let a browser/SW cache them (a stale
        # cache of /api/update once kept the Update app showing an old version).
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        # Per-request access line — high volume (every client polls a few endpoints
        # every 5s), so keep it at DEBUG (LOG_LEVEL=DEBUG to turn it on).
        log.debug("%s %s", self.address_string(), fmt % args)

    def handle_one_request(self):
        # Wrap each request for the /api/metrics counters: total, in-flight gauge,
        # and summed latency. The long-lived SSE stream is excluded from the
        # latency sum (it would dwarf real request times) but still counts as a
        # request and as an sse_clients gauge entry (tracked in _handle_events).
        start = time.monotonic()
        with _metrics_lock:
            _METRICS["requests_total"] += 1
            _METRICS["in_flight"] += 1
        try:
            super().handle_one_request()
        finally:
            dt = time.monotonic() - start
            is_sse = getattr(self, "path", "") == "/api/events"
            with _metrics_lock:
                _METRICS["in_flight"] -= 1
                if not is_sse:
                    _METRICS["request_seconds_total"] += dt
                    _METRICS["request_counted"] += 1

    def log_request(self, code="-", size="-"):
        # Called by send_response/send_error for every reply — the one place that
        # sees the final status code. Tally it (and 5xx as errors) for /api/metrics,
        # then fall through to the default (DEBUG access line via log_message).
        try:
            c = int(code)
        except (TypeError, ValueError):
            c = 0
        with _metrics_lock:
            _METRICS["responses"][c] = _METRICS["responses"].get(c, 0) + 1
            if c >= 500:
                _METRICS["errors_total"] += 1
        super().log_request(code, size)


def _sd_notify(state):
    """Best-effort systemd sd_notify, no python-systemd dependency. A no-op when
    not run under systemd (NOTIFY_SOCKET unset), so local and test runs are
    unaffected. `state` is e.g. "READY=1" or "WATCHDOG=1"."""
    addr = os.environ.get("NOTIFY_SOCKET")
    if not addr:
        return
    if addr[0] == "@":                       # abstract namespace socket
        addr = "\0" + addr[1:]
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as s:
            s.connect(addr)
            s.sendall(state.encode())
    except OSError:
        pass


def _watchdog_loop(port):
    """Pet systemd's watchdog only while the manager is actually answering HTTP.

    systemd sets WATCHDOG_USEC when the unit has WatchdogSec=; we ping at half
    that period. Crucially the ping is gated on a real loopback GET /api/ping —
    so a *wedged* manager (accept loop stuck, thread pool exhausted, interpreter
    deadlocked) stops petting the dog and systemd restarts it, which a plain
    Restart=on-failure (crash-only) would never catch. A single slow probe is
    tolerated: the timeout (half-period) < WatchdogSec, so it takes two
    consecutive misses to trip — no spurious restart under a brief load spike."""
    import urllib.request
    usec = os.environ.get("WATCHDOG_USEC")
    if not usec:
        return                               # WatchdogSec= not set on the unit
    try:
        # Pet at a third of the window so two consecutive missed probes are
        # tolerated before WatchdogSec trips (no flap under a brief load spike).
        period = max(1.0, int(usec) / 1e6 / 3.0)
    except ValueError:
        return
    url = f"http://127.0.0.1:{port}/api/ping"
    while True:
        time.sleep(period)
        try:
            with urllib.request.urlopen(url, timeout=period) as r:
                if r.status == 200:
                    _sd_notify("WATCHDOG=1")
        except Exception:
            pass                             # missed ping → systemd notices if it persists


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else BASE_PORT
    # Threaded: a slow request (multi-GB upload, health probe, the 0.1s CPU
    # sample fallback) must not block the status polls every desktop client
    # sends — with the plain single-threaded HTTPServer an upload froze every
    # other endpoint for its whole duration. The _prev_* snapshot globals are
    # shared across threads; a rare concurrent-poll race only skews one
    # reading, which the next poll corrects.
    # Seed the per-host update log with a "deployed" baseline on first start
    # (≈ deploy time) so the history starts from when this deployment came up.
    _seed_update_history()
    # request_queue_size: socketserver defaults the listen backlog to FIVE. Every
    # nginx-proxied call opens TWO upstream connections (the auth_request
    # subrequest plus the proxy itself), so roughly eight concurrent API requests
    # overflow the accept queue — and an overflowed SYN costs a full 1s RTO.
    # Measured on this host before raising it: `ss -lnt` showed a backlog of 5,
    # `TcpExtListenOverflows` 3250, and 12 concurrent callers produced
    # 0.004s … 0.009s, 0.210s, 1.034s, 1.035s, 1.036s — a 1s tail out of nowhere,
    # dwarfing every per-endpoint cost this audit has been shaving.
    http.server.ThreadingHTTPServer.request_queue_size = 128
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.daemon_threads = True
    log.info("terminal-manager listening on 127.0.0.1:%d (log level %s)",
             port, logging.getLevelName(log.level))
    _sd_notify("READY=1")                                 # Type=notify readiness (ignored otherwise)
    # Drop the per-user browser-open token file for every provisioned user, so a
    # terminal that's ALREADY running (started before this env existed) routes
    # "open a browser" into the Browser app on the next xdg-open — no restart, no
    # new terminal needed. Cheap + idempotent; runs once at startup.
    for _u in list(_read_users_registry().keys()):
        _write_browser_token(_u)
    threading.Thread(target=_watchdog_loop, args=(port,), daemon=True).start()
    threading.Thread(target=_reaper_loop, daemon=True).start()  # idle reaper (opt-in)
    threading.Thread(target=_restore_terminals_at_start, daemon=True).start()
    threading.Thread(target=_work_watch_loop, name="work-watch", daemon=True).start()
    threading.Thread(target=_reset_alert_watch_loop, name="claude-reset-watch", daemon=True).start()
    threading.Thread(target=_video_cache_sweep_loop, daemon=True).start()  # bound the video cache
    threading.Thread(target=_schedule_loop, daemon=True).start()  # scheduled terminal messages
    threading.Thread(target=_hist_loop, daemon=True).start()  # 7-day metrics ring
    server.serve_forever()
