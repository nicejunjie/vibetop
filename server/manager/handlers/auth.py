"""Login, logout and the nginx auth_request gate."""
import contextlib
import json
import pwd
import re
import subprocess
import time

import browser_lite
import browser_proxy

from ..core.background import _cache, _cached
from ..core.identity import _is_admin
from ..core.logs import log
from ..core.registry import _bump_token_epoch, _user_token_epoch
from ..core.settings import MAX_INSTANCE
from ..core.units import _unit_alive, _user_term_port
from ..services.fileview import (
    _fileview_on_host, _fileview_pass_ok, _fileview_pass_request, _norm_uri_path,
)
from ..services.office import _jwt_verify
from ..services.sessions import (
    SECURE_SESSION_COOKIE, SESSION_COOKIE, SESSION_TTL, _USERNAME_RE, _authenticate,
    _is_public_path, _login_clear, _login_delay, _login_record_fail, _login_src_blocked,
    _session_secret, _sign_session, _verify_session,
)
from ..services.terminals import _list_running_terminals, _start_user_terminal, _term_units
from ..services.xpra import _start_user_xpra


class AuthRoutes:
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
