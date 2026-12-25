"""/api/desktop, Files tabs and the /api/events stream."""
import json
import os
import shutil
import socket
import subprocess
import time

import browser_lite

from ..services import updates
from ..core.background import (
    _METRICS, _cache, _cache_lock, _cached, _log_budget, _metrics_lock,
)
from ..core.files import _atomic_write, _office_home
from ..core.identity import _ctx_user, _is_admin
from ..core.logs import log
from ..core.user_files import _as_user, _read_user_text
from ..services.agy_usage import _agy_usage_payload
from ..services.claude_usage import _claude_usage_enabled, _claude_usage_payload
from ..services.codex_usage import _codex_usage_payload
from ..services.desktop import (
    DESKTOP_TTL, _SSE_MAX_CLIENTS, _SSE_MAX_PER_USER, _browser_focus_count, _desktop_cap,
    _desktop_lock, _desktop_prune_targets, _desktop_union, _files_tab_paths,
    _files_tabs_default, _files_tabs_file, _files_tabs_lock, _read_desktop_state,
    _shell_version, _sse_per_user, _write_desktop_state,
)
from ..services.health import _system_warnings
from ..services.notifications import _events
from ..services.office import _office_sessions, _office_sessions_lock
from ..services.policies import _read_hints_enabled, _read_startmenu_layout
from ..services.schedules import _stop_terminal_schedules
from ..services.terminals import (
    _forget_terminal_state, _list_running_terminals, _tab_names_lock, _term_units,
    _write_tab_names,
)
from ..services.usage_history import _usage_fold
from ..services.wall_power import WALL_POWER_STRIP_FRESH
from ..services.xpra import _chromium_for_user, _stop_user_xpra


class DesktopRoutes:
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
                cur = json.loads(_read_user_text(_files_tabs_file()))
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
        _stop_terminal_schedules(user)
        self._drop_schedules_cache(user)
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
                    with _as_user(user):
                        os.remove(os.path.join(profile, name))
                except OSError:
                    pass
            with _as_user(user):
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
                if cur != ver0 and time.monotonic() < updates._update_quiet_until:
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
