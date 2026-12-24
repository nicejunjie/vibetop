"""Login: PAM, signed session cookies, throttling, public paths."""
import collections
import ctypes
import ctypes.util
import os
import re
import secrets
import threading
import time

from ..core.logs import log
from ..core.registry import _user_token_epoch
from .office import _jwt_sign, _jwt_verify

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
