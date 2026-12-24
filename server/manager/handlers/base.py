"""Request plumbing every route uses: body, CSRF, session, JSON, logging."""
import http.cookies
import http.server
import json
import socket
import time
import urllib.parse

from ..core.background import _METRICS, _metrics_lock
from ..core.identity import _can_sudo, _is_admin, _req_ctx
from ..core.logs import log
from ..services.sessions import SECURE_SESSION_COOKIE, SESSION_COOKIE, _verify_session


class BaseHandler(http.server.BaseHTTPRequestHandler):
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
