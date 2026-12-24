"""/api/config: the sudo-gated Config app."""
import json
import os
import pwd
import re
import subprocess

import system_status

from ..core.background import _bg_cached, _cache, _cache_lock, _cached
from ..core.identity import _ctx_user
from ..core.logs import log
from ..core.registry import _bump_token_epoch, _tombstone_user_in_registry
from ..core.units import (
    _CORES_RE, _MEM_RE, _provision_user, _read_resource_policy, _valid_cap,
    _write_resource_policy,
)
from ..services.accounts import (
    _is_real_login_user, _list_active_sessions, _list_real_users, _set_unix_password,
    _valid_password, _valid_target_user,
)
from ..services.health import _HEALTH_BY_NAME, _disk_usage, _restart_service, _service_health
from ..services.idle import _reap_user
from ..services.policies import (
    IDLE_MAX_HOURS, IDLE_MIN_HOURS, STARTMENU_LAYOUTS, TERM_HISTORY_MB_MAX,
    TERM_RESTORE_MODES, _read_hints_enabled, _read_idle_policy, _read_power_plug,
    _read_startmenu_layout, _read_term_history_mb, _read_term_restore_mode, _valid_plug,
    _write_hints_enabled, _write_idle_policy, _write_power_plug, _write_startmenu_layout,
    _write_terminal_policy,
)


class ConfigRoutes:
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
