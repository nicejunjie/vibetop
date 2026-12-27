"""Builds the request handler and runs the server.

Listens on 127.0.0.1:7680, proxied by nginx at /api/.
Runs as root so it can manage systemd units.

Endpoints:
  POST /api/terminals/{n}/start   — start session + web server for instance N
  POST /api/terminals/{n}/stop    — stop web server + session for instance N
  GET  /api/terminals/status      — {"running": [...], "order": [...], "schedules": [...]}
  POST /api/terminals/order       — save this user's tab order (synced per user)
  GET/POST /api/terminals/schedules — messages queued to be typed into a terminal
                                    (one-shot, or a loop with every+until)
  POST /api/terminals/schedules/cancel — drop one queued message
  GET  /api/system/status         — CPU, memory, uptime, terminal count
"""
import http.server
import logging
import os
import socket
import sys
import threading
import time

from .core.logs import log
from .core.registry import _read_users_registry
from .core.settings import BASE_PORT
from .services.idle import _reaper_loop
from .services.media import _video_cache_sweep_loop
from .services.metrics import _hist_loop
from .services.notifications import NOTIFICATIONS, _work_watch_loop
from .services.portguard import _guard_user_ports
from .services.schedules import _schedule_loop
from .services.terminals import _restore_terminals_at_start, _write_browser_token
from .services.updates import _seed_update_history
from .handlers.auth import AuthRoutes
from .handlers.base import BaseHandler
from .handlers.browser import BrowserRoutes
from .handlers.config import ConfigRoutes
from .handlers.desktop import DesktopRoutes
from .handlers.files import FilesRoutes
from .handlers.fileview import FileviewRoutes
from .handlers.media import MediaRoutes
from .handlers.notes import NotesRoutes
from .handlers.notifications import NotificationsRoutes
from .handlers.office import OfficeRoutes
from .handlers.routes import Dispatch
from .handlers.shares import SharesRoutes
from .handlers.system import SystemRoutes
from .handlers.terminals import TerminalsRoutes
from .handlers.updates import UpdatesRoutes
from .handlers.uploads import UploadsRoutes


class Handler(
    SystemRoutes,
    AuthRoutes,
    NotesRoutes,
    UploadsRoutes,
    DesktopRoutes,
    NotificationsRoutes,
    ConfigRoutes,
    BrowserRoutes,
    FileviewRoutes,
    FilesRoutes,
    MediaRoutes,
    OfficeRoutes,
    TerminalsRoutes,
    UpdatesRoutes,
    SharesRoutes,
    Dispatch,
    BaseHandler,
):
    """Every route, one mixin per area. BaseHandler comes last so its overrides
    of BaseHTTPRequestHandler apply to all of them."""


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


def main():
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
    threading.Thread(target=_guard_user_ports, daemon=True).start()   # Browser/X11 ports: their user only
    threading.Thread(target=_watchdog_loop, args=(port,), daemon=True).start()
    threading.Thread(target=_reaper_loop, daemon=True).start()  # idle reaper (opt-in)
    threading.Thread(target=_restore_terminals_at_start, daemon=True).start()
    if NOTIFICATIONS:
        threading.Thread(target=_work_watch_loop, name="work-watch", daemon=True).start()
    threading.Thread(target=_video_cache_sweep_loop, daemon=True).start()  # bound the video cache
    threading.Thread(target=_schedule_loop, daemon=True).start()  # scheduled terminal messages
    threading.Thread(target=_hist_loop, daemon=True).start()  # 7-day metrics ring
    server.serve_forever()
