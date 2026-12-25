"""/api/upload."""
import os
import pwd
import re
import shutil

from ..core.files import _safe_user_dir
from ..core.identity import _ctx_user
from ..core.logs import log
from ..core.user_files import _as_user
from ..services.uploads import (
    _LimitedReader, _MultipartError, _iter_multipart_files, _open_unique,
    _safe_upload_name, _upload_dir,
)


class UploadsRoutes:
    def _handle_upload_clear(self):
        # Delete every regular file directly inside _upload_dir(). Subdirectories
        # are left alone (this endpoint is for clearing the quick-sync inbox,
        # not nuking arbitrary trees).
        if _safe_user_dir(_upload_dir(), _ctx_user()) is None:
            self._json(200, {"ok": True, "removed": 0})
            return
        removed = 0
        with _as_user():
            for name in os.listdir(_upload_dir()):
                p = os.path.join(_upload_dir(), name)
                try:
                    if os.path.isfile(p) and not os.path.islink(p):
                        os.remove(p)
                        removed += 1
                except OSError:
                    pass
        self._json(200, {"ok": True, "removed": removed})

    def _handle_upload(self):
        # Parse multipart/form-data and stream each "file" part directly into
        # _upload_dir(). We don't use cgi.FieldStorage because it spools entire
        # uploads to memory/temp first; this hand-parser streams chunk-by-chunk
        # so multi-GB uploads stay flat in memory.
        ctype = self.headers.get("Content-Type", "")
        m = re.match(r'multipart/form-data;\s*boundary=(?:"([^"]+)"|([^;\s]+))', ctype)
        if not m:
            self._json(400, {"error": "expected multipart/form-data"})
            return
        boundary = ("--" + (m.group(1) or m.group(2))).encode()
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._json(411, {"error": "Content-Length required"})
            return
        if length <= 0:
            self._json(411, {"error": "Content-Length required"})
            return
        body = _LimitedReader(self.rfile, length)
        updir = _safe_user_dir(_upload_dir(), _ctx_user())
        if updir is None:
            return self._json(409, {"error": "your Uploads folder is not a normal "
                                             "directory you own — fix it and retry"})
        saved, total_bytes = [], 0
        partial = None  # file currently being written, if a part fails mid-copy
        try:
            for filename, src in _iter_multipart_files(body, boundary):
                safe = _safe_upload_name(filename)
                out, dst = _open_unique(os.path.join(updir, safe))
                partial = dst
                with out:
                    shutil.copyfileobj(src, out)
                    out.flush()          # or fstat sees a still-buffered 0 bytes
                    # fchown/fstat on the OPEN descriptor, not a fresh lookup by
                    # path. Re-resolving `dst` after the close let the tenant —
                    # who owns the directory — unlink it and drop a symlink in its
                    # place between the two, so root would chown whatever it now
                    # pointed at. The fd cannot be swapped underneath us.
                    try:
                        pw = pwd.getpwnam(_ctx_user())
                        os.fchown(out.fileno(), pw.pw_uid, pw.pw_gid)
                    except (OSError, KeyError):
                        pass
                    size = os.fstat(out.fileno()).st_size
                total_bytes += size
                saved.append({"name": os.path.basename(dst), "size": size})
                partial = None
        except _MultipartError as e:
            # Discard the half-written file, then drain the unread request body
            # so leftover bytes don't get parsed as the next request on a
            # keep-alive connection (which corrupts the following request).
            if partial:
                try:
                    with _as_user():
                        os.remove(partial)
                except OSError:
                    pass
            try:
                while body.read(65536):
                    pass
            except Exception:
                pass
            self._json(400, {"error": str(e)})
            return
        except Exception as e:
            # A non-parse failure mid-copy (disk full, permission, I/O error).
            # Without this the partial file leaked and the thread died with no
            # response. Drop the partial and close the connection (the request
            # body is only partly consumed, so the keep-alive socket can't be
            # safely reused) after sending a 500.
            if partial:
                try:
                    with _as_user():
                        os.remove(partial)
                except OSError:
                    pass
            log.warning("upload failed mid-copy: %s", e)
            self.close_connection = True
            try:
                self._json(500, {"error": "upload failed (server write error)"})
            except Exception:
                pass
            return
        self._json(200, {"ok": True, "saved": saved, "bytes": total_bytes,
                         "dir": _upload_dir()})
