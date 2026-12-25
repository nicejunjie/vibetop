"""OnlyOffice helpers and document conversion."""
import base64
import hashlib
import hmac
import json
import os
import pwd
import re
import shutil
import subprocess
import threading

from ..core.files import _office_home
from ..core.identity import APP_USER, _ctx_user
from ..core.logs import log
from ..core.user_files import _as_user, _make_user_dir, _user_creds

# ---- Office (Word/Excel/PPT) view & edit -----------------------------------
# View: convert to PDF with headless LibreOffice (cached) and serve it inline.
# Edit: open the file in the OnlyOffice web editor (Document Server, below).
OFFICE_RE = re.compile(
    r"\.(docx?|docm|dotx?|dotm|xlsx?|xlsm|xlsb|xltx?|xltm|pptx?|pptm|ppsx?|ppsm"
    r"|potx?|potm|odt|ods|odp|ott|ots|otp|rtf|csv|tsv)$", re.I)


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
        try:
            _make_user_dir(cache_dir, user)
        except OSError as e:
            log.warning("office cache %s: %s", cache_dir, e)
            return None
        env = _office_user_env(user)
        if env is None:
            return None
        try:
            p = subprocess.run(
                [soffice, "--headless", "--nologo", "--norestore",
                 "-env:UserInstallation=file://" + _office_convert_profile(user),
                 "--convert-to", "pdf", "--outdir", cache_dir, src],
                env=env, capture_output=True, text=True, timeout=120,
                **(_user_creds(user) or {"user": user}))
        except Exception:
            return None
        # LibreOffice writes <stem>.pdf into outdir; rename to the cache key.
        produced = os.path.join(cache_dir,
                                os.path.splitext(os.path.basename(src))[0] + ".pdf")
        if not os.path.isfile(produced):
            return None
        try:
            with _as_user(user):
                os.replace(produced, cached)
        except OSError:
            return None
        return cached
