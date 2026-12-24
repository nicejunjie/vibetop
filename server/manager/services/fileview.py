""""Open in Browser" tickets and passes."""
import ipaddress
import posixpath
import re
import secrets
import threading
import time
import urllib.parse

from ..core.registry import _user_token_epoch
from .office import _jwt_sign, _jwt_verify
from .sessions import _USERNAME_RE, _session_secret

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
