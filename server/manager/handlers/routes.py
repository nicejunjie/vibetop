"""The URL ladder: do_GET, do_POST and do_HEAD."""
import json
import os
import pwd
import re
import socket
import stat
import time
import urllib.parse

import browser_lite
import browser_proxy
import service_discovery
import terminal_transport
import webpush

from ..core.background import _bg_cached, _cached, _log_budget, _stats_from_worker
from ..core.files import _office_home, _safe_user_dir
from ..core.identity import _can_sudo, _ctx_home, _ctx_user, _is_admin
from ..core.logs import log
from ..core.registry import _user_token_epoch
from ..core.settings import MAX_INSTANCE
from ..core.units import _resource_props, _selinux_props
from ..core.user_files import _as_user, _read_user_text
from ..services.agy_usage import _agy_usage_payload
from ..services.answers import _attach_screens
from ..services.claude_usage import (
    _claude_usage_enabled, _claude_usage_payload, _set_claude_usage,
)
from ..services.codex_usage import _codex_usage_payload
from ..services.desktop import (
    _desktop_cap, _desktop_lock, _desktop_prune_targets, _desktop_union, _files_tab_paths,
    _files_tabs_default, _files_tabs_file, _read_desktop_state, _shell_version,
    _write_desktop_state,
)
from ..services.health import _system_warnings
from ..services.metrics import _hist_saw_monitor
from ..services.notes import _read_note, _read_notes_index, _safe_note_id
from ..services.notifications import _events, _push
from ..services.office import _jwt_verify
from ..services.policies import _read_hints_enabled, _read_startmenu_layout
from ..services.sessions import SECURE_SESSION_COOKIE, _session_secret
from ..services.terminals import (
    _autostart_restorable, _read_tab_names, _read_tab_order, _restorable_terminals,
    _unprotected_terminals,
)
from ..services.updates import _update_lock, _write_update_history
from ..services.uploads import _upload_dir
from ..services.usage_history import _usage_fold
from ..services.wall_power import WALL_POWER_STRIP_FRESH
from ..services.work_board import _work_snapshot


class Dispatch:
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
        if self.path == "/api/work/answer":
            return self._handle_work_answer()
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
            except ValueError as e:         # settings.json is not safe to rewrite
                log.warning("claude usage toggle refused: %s", e)
                return self._json(409, {"error": str(e)})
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
                                    lambda: _attach_screens(user, _work_snapshot(user, running))))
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
                data = json.loads(_read_user_text(_files_tabs_file()))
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
                with _as_user():
                    names = sorted(os.listdir(_upload_dir()))
                for name in names:
                    try:
                        with _as_user():
                            st = os.lstat(os.path.join(_upload_dir(), name))
                    except OSError:
                        continue
                    if not stat.S_ISREG(st.st_mode):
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
