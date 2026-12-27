"""/api/office: preview, editing and save-back."""
import hashlib
import hmac
import json
import os
import stat
import tempfile
import time
import urllib.parse

from ..core.files import (
    _content_disposition, _office_home, _resolve_under_home, _rm_quiet, _user_can_write,
)
from ..core.identity import _ctx_user
from ..core.logs import log
from ..core.settings import REPO_DIR
from ..core.user_files import _as_user, _make_user_dir, _open_user
from ..services.office import (
    OFFICE_NEW, OFFICE_RE, ONLYOFFICE_HOST, ONLYOFFICE_PORT, _jwt_sign, _jwt_verify,
    _office_new_dir, _office_sessions, _office_sessions_lock,
    _office_to_pdf, _onlyoffice_doctype, _onlyoffice_local, _onlyoffice_secret, _onlyoffice_sig,
)
from ..services.uploads import _unique_path


class OfficeRoutes:
    def _handle_office_preview(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET /api/office/preview?path=<rel-to-home> — convert to PDF (cached)
        # and serve it inline so the shell can show it in a read-only viewer.
        q = urllib.parse.urlparse(self.path).query
        rel = urllib.parse.parse_qs(q).get("path", [""])[0]
        src = _resolve_under_home(rel)
        if not src or not OFFICE_RE.search(src):
            self._json(400, {"error": "not a viewable office file"})
            return
        pdf = _office_to_pdf(src, rel, _ctx_user())
        if not pdf:
            return self._office_no_preview()
        try:
            with _open_user(pdf) as f:
                body = f.read()
        except OSError:
            self._json(500, {"error": "could not read converted pdf"})
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/pdf")
        self.send_header("Content-Length", str(len(body)))
        # Inline so the iframe renders it; private/short cache (the converter
        # already caches on disk by mtime).
        self.send_header("Content-Disposition", "inline")
        self.send_header("Cache-Control", "private, max-age=30")
        self.end_headers()
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _office_no_preview(self):
        """A page, not JSON: it is shown in the frame where the document would have been."""
        body = (b"<!doctype html><meta charset=utf-8><style>body{margin:0;height:100vh;display:grid;"
                b"place-items:center;background:#14161b;color:#9aa3b2;font:14px system-ui;text-align:center}"
                b"</style><p>No preview of this document.<br>It may be damaged or have a password, "
                b"or OnlyOffice is not running.")
        self.send_response(502)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    # ---- OnlyOffice web editor: config / doc-fetch / save-callback ----------

    def _handle_office_new(self):
        # POST {type} — create a blank document from a bundled template (in
        # ~/Documents) and return its path, so opening the Office app with no
        # file can start a new doc instead of a dead-end.
        body = self._read_body(65536)
        try:
            data = json.loads(body) if body else {}
        except Exception:
            data = {}
        spec = OFFICE_NEW.get(data.get("type") or "word")
        if not spec:
            return self._json(400, {"error": "unknown document type"})
        ext, label = spec
        tmpl = os.path.join(REPO_DIR, "apps", "everyday", "office", "templates", f"new.{ext}")
        if not os.path.isfile(tmpl):
            return self._json(500, {"error": "blank template missing"})
        try:
            _make_user_dir(_office_new_dir())
            with open(tmpl, "rb") as f:
                blank = f.read()
            with _as_user():
                dst = _unique_path(os.path.join(
                    _office_new_dir(), f"{label} {time.strftime('%Y-%m-%d %H%M')}.{ext}"))
                with open(dst, "xb") as f:
                    f.write(blank)
        except OSError as e:
            return self._json(500, {"error": f"could not create document: {e}"})
        self._json(200, {"ok": True, "path": os.path.relpath(dst, _office_home())})

    def _handle_office_config(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET ?path= -> the signed DocEditor config the editor page mounts. The
        # doc/callback URLs carry the owning user (u=) so the container's cookieless
        # callbacks resolve under the right home; the HMAC binds (user, path).
        owner = _ctx_user()
        rel = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("path", [""])[0]
        src = _resolve_under_home(rel, owner)
        secret = _onlyoffice_secret()
        if not src or not OFFICE_RE.search(src):
            return self._json(400, {"error": "not an office file"})
        if not secret:
            return self._json(500, {"error": "OnlyOffice is not configured on this host"})
        st = os.stat(src)
        skey = (owner, rel)
        with _office_sessions_lock:
            key = _office_sessions.get(skey)
            if not key:
                key = hashlib.sha1(
                    f"{src}:{int(st.st_mtime)}:{st.st_size}:{int(time.time())}".encode()
                ).hexdigest()[:22]
                _office_sessions[skey] = key
                # Bound the map: a session is normally popped on the close
                # callback, but a callback that never arrives (container/network
                # death) would leak an entry forever. Drop the oldest beyond the
                # cap (dicts preserve insertion order) so it can't grow without
                # limit. The dropped session just re-mints a key on next open.
                while len(_office_sessions) > 64:
                    _office_sessions.pop(next(iter(_office_sessions)))
        ext = os.path.splitext(src)[1].lstrip(".").lower()
        # Ask ONCE, here, and let both the permission flag and the editor mode
        # follow from it — otherwise the two can disagree and the user types into
        # a document that will not save.
        _can_edit = _user_can_write(src, owner)
        qp = urllib.parse.urlencode({"path": rel, "u": owner,
                                     "t": _onlyoffice_sig(secret, owner, rel)})
        cfg = {
            "document": {
                "fileType": ext, "key": key, "title": os.path.basename(src),
                "url": f"{ONLYOFFICE_HOST}/api/office/doc?{qp}",
                # Derived, not asserted: this used to be an unconditional True,
                # so the editor promised an edit that (now) the callback refuses.
                "permissions": {"edit": _can_edit, "download": True, "print": True},
            },
            "documentType": _onlyoffice_doctype(ext),
            "editorConfig": {
                "callbackUrl": f"{ONLYOFFICE_HOST}/api/office/callback?{qp}",
                "lang": "en", "mode": "edit" if _can_edit else "view",
                "user": {"id": "vibetop", "name": "Vibetop"},
                "customization": {"forcesave": True, "uiTheme": "theme-dark"},
            },
        }
        cfg["token"] = _jwt_sign(cfg, secret)
        self._json(200, cfg)

    def _stream_file(self, path, extra_headers=(), user=None):
        """Send `path` in bounded chunks. The two office handlers used to
        `f.read()` the whole file into memory first — in the SHARED, PRIVILEGED
        manager, for a file whose only requirement is an office extension, with
        no size bound. Any user with a terminal can make a 20 GiB .docx, and a
        few concurrent downloads then swap or OOM the process that serves every
        user's API. stat + Content-Length + a 64 KiB loop costs the same to the
        client and a constant to us."""
        try:
            f = _open_user(path, user)
            size = os.fstat(f.fileno()).st_size
        except OSError:
            self.send_error(404)
            return
        with f:
            self.send_response(200)
            self.send_header("Content-Type", "application/octet-stream")
            self.send_header("Content-Length", str(size))
            for k, v in extra_headers:
                self.send_header(k, v)
            self.end_headers()
            if self.command == "HEAD":
                return
            try:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)
            except (OSError, BrokenPipeError, ConnectionError):
                pass

    def _handle_office_doc(self):
        # GET ?path=&u=&t= -> raw file bytes for the OnlyOffice container to load.
        # Cookieless (container->host): the owner comes from u=, authorized by the
        # HMAC over (u, path).
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        rel, owner, tok = q.get("path", [""])[0], q.get("u", [""])[0], q.get("t", [""])[0]
        src = _resolve_under_home(rel, owner)
        secret = _onlyoffice_secret()
        if (not src or not secret or not OFFICE_RE.search(src)
                or not hmac.compare_digest(_onlyoffice_sig(secret, owner, rel), tok)):
            return self.send_error(403)
        return self._stream_file(src, user=owner)     # cookieless: no request user

    def _handle_office_download(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET ?path= -> the ORIGINAL office file as an attachment (the viewer
        # shows a PDF rendition, but Download should give the real .docx/.xlsx/…).
        # User-facing (behind Access), so no HMAC; just gated under ~ + OFFICE_RE.
        rel = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get("path", [""])[0]
        src = _resolve_under_home(rel)
        if not src or not OFFICE_RE.search(src):
            return self.send_error(404)
        return self._stream_file(
            src, (("Content-Disposition", _content_disposition(src)),))

    def _handle_office_callback(self):
        # POST ?path=&t= -> OnlyOffice save notifications. status 2/6 means the
        # edited document is ready; download it from the doc server and write back.
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        rel, owner, tok = q.get("path", [""])[0], q.get("u", [""])[0], q.get("t", [""])[0]
        src = _resolve_under_home(rel, owner)
        secret = _onlyoffice_secret()
        if (not src or not secret or not OFFICE_RE.search(src)
                or not hmac.compare_digest(_onlyoffice_sig(secret, owner, rel), tok)):
            return self._json(200, {"error": 1})
        body = self._read_body(1048576)
        try:
            data = json.loads(body) if body else {}
        except Exception:
            data = {}
        # The Document Server runs with JWT_ENABLED=true (office/install.sh), so
        # every callback carries a signed token (body field or Authorization
        # header). REQUIRE it — the body's url/status drive a file overwrite, so
        # an unsigned callback (even one that knew the path's t= HMAC) must not be
        # honored. Verify and use the decoded payload.
        auth = self.headers.get("Authorization", "")
        token = data.get("token") or (auth[7:] if auth.startswith("Bearer ") else "")
        if not token:
            log.warning("office: callback rejected (no JWT) for %s", rel)
            return self._json(200, {"error": 1})
        verified = _jwt_verify(token, secret)
        if verified is None:
            log.warning("office: callback JWT verify failed for %s", rel)
            return self._json(200, {"error": 1})
        data = verified.get("payload", verified)
        if not isinstance(data, dict):
            data = verified
        status = data.get("status")
        saved = None
        if status in (2, 6) and data.get("url"):
            # THE authorization point. `_resolve_under_home` above is a READ
            # check — correct for a viewer, useless for an editor — and the `t=`
            # HMAC was minted back in /api/office/config before anyone asked
            # whether this user may WRITE. So a tenant could open any
            # office-extension file they could merely read (another user's 0640
            # document, a root-owned .csv under /usr/share), type into it, and
            # have ROOT perform the save: root bypasses directory permissions, so
            # both the mkstemp and the os.replace succeeded.
            if not _user_can_write(src, owner):
                log.warning("office: %s may read but not write %s — refusing the "
                            "save-back", owner, src)
                return self._json(200, {"error": 1})
            saved = self._office_save_back(data["url"], src, owner)
        # `{"error": 0}` is OnlyOffice's "saved — you may discard your copy", and
        # it used to be returned even when the download-and-replace had thrown:
        # the editor said "All changes saved", the user closed the tab, the file
        # was unchanged, and the session key was dropped so the forcesave safety
        # net went with it. Report the failure instead — OnlyOffice then keeps the
        # document and retries rather than discarding the user's edits.
        if saved is False:
            log.warning("office: reporting save failure to the editor for %s", rel)
            return self._json(200, {"error": 1})
        # 2 = closed-with-changes (saved), 3 = save error, 4 = closed-no-changes.
        # The editing session has ended → drop the session key so a reopen gets a
        # fresh key (and loads the file from disk, not the server's stale cache).
        # Only ever on a session that did NOT end with a failed write.
        if status in (2, 3, 4):
            with _office_sessions_lock:
                _office_sessions.pop((owner, rel), None)
        self._json(200, {"error": 0})

    def _handle_office_forcesave(self):
        # POST {path} — ask OnlyOffice to save the document NOW (autosave + on
        # leaving the editor), which fires the callback (status 6) and writes back.
        body = self._read_body(65536)
        try:
            data = json.loads(body) if body else {}
        except Exception:
            data = {}
        rel = (data.get("path") or "").strip()
        with _office_sessions_lock:
            key = _office_sessions.get((_ctx_user(), rel))
        if key:
            self._onlyoffice_forcesave(key)
        self._json(200, {"ok": bool(key)})

    def _onlyoffice_forcesave(self, key):
        secret = _onlyoffice_secret()
        if not secret:
            return
        import urllib.request
        cmd = {"c": "forcesave", "key": key}
        cmd["token"] = _jwt_sign({"c": "forcesave", "key": key}, secret)
        try:
            req = urllib.request.Request(
                f"http://127.0.0.1:{ONLYOFFICE_PORT}/coauthoring/CommandService.ashx",
                data=json.dumps(cmd).encode(),
                headers={"Content-Type": "application/json"})
            with urllib.request.urlopen(req, timeout=10) as r:
                r.read()
        except Exception as e:
            log.warning("office: forcesave failed: %s", e)

    def _office_save_back(self, url, dst, user=None):
        # Download the edited document and atomically replace the file.
        import urllib.request
        local = _onlyoffice_local(url)
        try:
            with urllib.request.urlopen(local, timeout=60) as r:
                body = r.read()
            self._replace_document(dst, body, user or _ctx_user())
        except Exception as e:
            log.warning("office: save-back failed from %s: %s", local, e)
            return False
        return True

    @staticmethod
    def _replace_document(dst, body, user):
        """Swap in the saved bytes, keeping the document's owner, group and mode.

        Every step on a path runs as `user`. The new file starts out as theirs, so
        saving over a colleague's shared document must hand it back: that needs
        root, and is done on the open descriptor, which cannot be swapped for
        something else in between. Saving used to compare the owner AFTER the
        replace, which was always root, so every saved document became root's and
        the user could no longer change it outside the editor."""
        with _as_user(user):
            old = os.stat(dst)
            # A distinct name per write: OnlyOffice can fire concurrent callbacks
            # (autosave + close) for the same file.
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(dst), prefix=".vibetmp-")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(body)
                f.flush()
                new = os.fstat(f.fileno())
                if (new.st_uid, new.st_gid) != (old.st_uid, old.st_gid) and os.geteuid() == 0:
                    os.fchown(f.fileno(), old.st_uid, old.st_gid)
                # mkstemp creates 0600; without this a 0644 file lost its readers.
                os.fchmod(f.fileno(), stat.S_IMODE(old.st_mode) & 0o777)
                os.fsync(f.fileno())
            with _as_user(user):
                os.replace(tmp, dst)
        except BaseException:
            _rm_quiet(tmp, user)
            raise
