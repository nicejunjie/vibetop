"""OnlyOffice: signing, sessions and the PDF preview."""
import base64
import hashlib
import hmac
import json
import os
import pwd
import re
import shutil
import tempfile
import threading
import time
import urllib.parse
import urllib.request

from ..core.files import _office_home, _rm_quiet
from ..core.identity import APP_USER
from ..core.logs import log
from ..core.user_files import _as_user, _make_user_dir

# ---- Office (Word/Excel/PPT) view & edit -----------------------------------
# Both by the OnlyOffice Document Server: the editor, and a PDF of the file for Quick Look.
OFFICE_RE = re.compile(
    r"\.(docx?|docm|dotx?|dotm|xlsx?|xlsm|xlsb|xltx?|xltm|pptx?|pptm|ppsx?|ppsm"
    r"|potx?|potm|odt|ods|odp|ott|ots|otp|rtf|csv|tsv)$", re.I)


def _office_cache_dir(user=None):
    return os.path.join(_office_home(user), ".cache", "vibetop-office")


# OnlyOffice Document Server (web editor) — the fast in-browser Edit path.
# Runs in Docker on loopback; nginx proxies /onlyoffice/. The container reaches
# back to this manager (for the doc + save callback) via host.docker.internal.
ONLYOFFICE_PORT = os.environ.get("ONLYOFFICE_PORT", "8087")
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


# ---- OnlyOffice Document Server helpers -------------------------------------

def _onlyoffice_secret():
    try:
        with open(ONLYOFFICE_SECRET_FILE) as f:
            return f.read().strip()
    except OSError:
        return None


def _onlyoffice_local(url):
    """OnlyOffice names its files by its public address (.../onlyoffice/cache/...). Go to the
    container itself, not out and back in through the tunnel and its login."""
    u = urllib.parse.urlparse(url)
    path = u.path[len("/onlyoffice"):] if u.path.startswith("/onlyoffice/") else u.path
    return f"http://127.0.0.1:{ONLYOFFICE_PORT}{path}" + ("?" + u.query if u.query else "")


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


def _office_to_pdf(src, rel, user):
    """The path of `src` as a PDF, made by OnlyOffice; None if it cannot be had. `rel` is the path
    the request named: the container fetches the file with it, as `user`, like the editor does.
    The PDF is kept in the user's own cache under the file's name, time and size."""
    secret = _onlyoffice_secret()
    try:
        st = os.stat(src)
    except OSError:
        return None
    key = hashlib.sha1(f"{user}:{src}:{int(st.st_mtime)}:{st.st_size}".encode()).hexdigest()
    cache = _office_cache_dir(user)
    pdf = os.path.join(cache, key + ".pdf")
    if os.path.isfile(pdf):
        return pdf
    if not secret:
        return None
    ext = os.path.splitext(src)[1].lstrip(".").lower()
    q = urllib.parse.urlencode({"path": rel, "u": user, "t": _onlyoffice_sig(secret, user, rel)})
    ask = {"async": True, "filetype": ext, "outputtype": "pdf", "title": "preview.pdf",
           "key": key[:20], "url": f"{ONLYOFFICE_HOST}/api/office/doc?{q}"}
    if ext in ("csv", "tsv"):
        ask.update(codePage=65001, delimiter=4 if ext == "csv" else 1)
    ask["token"] = _jwt_sign(ask, secret)
    base = f"http://127.0.0.1:{ONLYOFFICE_PORT}"
    req = urllib.request.Request(base + "/ConvertService.ashx", json.dumps(ask).encode(),
                                 {"Content-Type": "application/json", "Accept": "application/json"})
    # Ask again and again: told to wait, the server itself only looks once a second.
    end, pause = time.monotonic() + 120, 0.08
    try:
        while True:
            with urllib.request.urlopen(req, timeout=30) as r:
                got = json.loads(r.read(65536))
            if got.get("error"):
                log.warning("office: OnlyOffice could not convert a .%s (error %s)", ext, got["error"])
                return None
            if got.get("endConvert"):
                break
            if time.monotonic() > end:
                log.warning("office: converting a .%s took too long", ext)
                return None
            time.sleep(pause)
            pause = min(pause * 1.3, 1)
        with urllib.request.urlopen(_onlyoffice_local(got["fileUrl"]), timeout=60) as r:
            _make_user_dir(cache, user)
            with _as_user(user):
                fd, tmp = tempfile.mkstemp(dir=cache, prefix=".new-")
            try:
                with os.fdopen(fd, "wb") as f:
                    shutil.copyfileobj(r, f)
                    if os.geteuid() == 0:
                        pw = pwd.getpwnam(user)
                        os.fchown(f.fileno(), pw.pw_uid, pw.pw_gid)
                with _as_user(user):
                    os.replace(tmp, pdf)
            except BaseException:
                _rm_quiet(tmp, user)
                raise
    except (OSError, ValueError, KeyError) as e:     # not running, or not an answer
        log.warning("office: preview failed: %s: %s", type(e).__name__, e)
        return None
    return pdf
