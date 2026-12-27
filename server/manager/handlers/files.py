"""/api/fs, proxied to the per-user file agent."""
import json
import os
import urllib.parse

from ..core.files import _content_disposition
from ..services.fileagent import _ensure_fileagent, _fs_call, _fs_connect, _fs_read_header
from ..services.media import SVG_CSP, _IMAGE_MIME


class FilesRoutes:
    def _handle_fs_op(self):
        """POST /api/fs/op — one JSON mutation (mkdir/rename/move/copy/delete)
        forwarded verbatim to the request user's agent. The manager validates
        only the op whitelist; the agent (as the user) is the authority."""
        user = self._require_authed()
        if not user:
            return
        body = self._read_body(262144)
        if body is None:
            return self._json(400, {"ok": False, "error": "invalid body", "code": "einval"})
        try:
            req = json.loads(body or "{}")
        except json.JSONDecodeError:
            return self._json(400, {"ok": False, "error": "invalid json", "code": "einval"})
        if req.get("op") not in ("mkdir", "rename", "move", "copy", "delete",
                                 "trash", "untrash", "trashEmpty"):
            return self._json(400, {"ok": False, "error": "unknown op", "code": "einval"})
        ok, err = _ensure_fileagent(user)
        if not ok:
            return self._json(502, {"ok": False, "error": err or "agent unavailable", "code": "agent"})
        return self._json(200, _fs_call(user, req, timeout=120))

    def _handle_fs_upload(self):
        """POST /api/fs/upload?path=/abs/dst — stream the request body through
        to the agent, which writes it AS THE USER (temp file + atomic rename).
        The manager never touches the filesystem."""
        user = self._require_authed()
        if not user:
            return
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        dst = q.get("path", [""])[0]
        try:
            length = int(self.headers.get("Content-Length", -1))
        except (TypeError, ValueError):
            length = -1
        if not dst.startswith("/") or length < 0:
            return self._json(400, {"ok": False, "error": "path and Content-Length required",
                                    "code": "einval"})
        ok, err = _ensure_fileagent(user)
        if not ok:
            return self._json(502, {"ok": False, "error": err or "agent unavailable", "code": "agent"})
        up = {"op": "upload", "path": dst, "size": length}
        if q.get("mkdirs"):
            up["mkdirs"] = True
        if q.get("ifMtime"):
            try:
                up["ifMtime"] = int(q["ifMtime"][0])
            except (TypeError, ValueError):
                pass
        s = _fs_connect(user, up)
        if not s:
            return self._json(502, {"ok": False, "error": "agent connect failed", "code": "agent"})
        try:
            self.connection.settimeout(600)
            remaining = length
            while remaining > 0:
                chunk = self.rfile.read(min(1 << 20, remaining))
                if not chunk:
                    break
                s.sendall(chunk)
                remaining -= len(chunk)
            resp, _rest = _fs_read_header(s)
            return self._json(200 if resp.get("ok") else 500, resp)
        except OSError as e:
            return self._json(502, {"ok": False, "error": str(e), "code": "agent"})
        finally:
            try:
                s.close()
            except OSError:
                pass

    def _fs_stream_out(self, header_req, attach_name=None, inline=False,
                       user=None, mime=None, headers=()):
        """GET download/zip: forward the agent's byte stream to the client.
        `user`/`mime`/`headers` are for the pass-authorized /api/fileview/raw,
        which has already established whose agent to ask."""
        fixed_mime = mime
        user = user or self._require_authed()
        if not user:
            return
        ok, err = _ensure_fileagent(user)
        if not ok:
            return self._json(502, {"ok": False, "error": err or "agent unavailable", "code": "agent"})
        s = _fs_connect(user, header_req)
        if not s:
            return self._json(502, {"ok": False, "error": "agent connect failed", "code": "agent"})
        try:
            head, rest = _fs_read_header(s)
            if not head.get("ok"):
                return self._json(404 if head.get("code") == "enoent" else 500, head)
            name = attach_name or head.get("name") or "download"
            ext = os.path.splitext(name)[1].lower()
            # inline=1 renders in the browser (the native PDF/media preview
            # path) with a real mime; downloads stay attachment/octet-stream.
            mime = "application/octet-stream"
            if inline:
                mime = ({"": None, ".pdf": "application/pdf",
                         ".txt": "text/plain; charset=utf-8",
                         # audio: the native listing plays these in place; without
                         # a real mime the browser refused and the file fell
                         # through to "binary file — no text preview"
                         ".mp3": "audio/mpeg", ".m4a": "audio/mp4",
                         ".aac": "audio/aac", ".ogg": "audio/ogg",
                         ".oga": "audio/ogg", ".opus": "audio/ogg",
                         ".wav": "audio/wav", ".flac": "audio/flac",
                         ".weba": "audio/webm",
                         # video the Files app's Quick Look plays in a plain
                         # <video> (containers browsers demux themselves; the
                         # rest go through /api/video/media's remux)
                         ".mp4": "video/mp4", ".m4v": "video/mp4",
                         ".webm": "video/webm", ".mov": "video/quicktime",
                         ".ogv": "video/ogg"}.get(ext)
                        or _IMAGE_MIME.get(ext) or "application/octet-stream")
            self.send_response(200)
            self.send_header("Content-Type", fixed_mime or mime)
            if mime == "image/svg+xml" and not fixed_mime:
                self.send_header("Content-Security-Policy", SVG_CSP)
            for k, v in headers:
                self.send_header(k, v)
            if head.get("size") is not None and header_req["op"] == "download":
                self.send_header("Content-Length", str(head["size"]))
                if "max" in header_req and head.get("total") is not None:
                    self.send_header("X-File-Size", str(head["total"]))
            self.send_header("Content-Disposition",
                             _content_disposition(name, inline))
            self.end_headers()
            if rest:
                self.wfile.write(rest)
            while True:
                chunk = s.recv(1 << 20)
                if not chunk:
                    break
                self.wfile.write(chunk)
        except (OSError, BrokenPipeError, ConnectionResetError):
            pass
        finally:
            try:
                s.close()
            except OSError:
                pass

    def _handle_fs(self):
        """GET /api/fs/<op>?path=&max= — proxy the authenticated user's request
        to THEIR file agent (Files-native phase 1). The manager adds nothing to
        the request beyond routing: the agent runs as the user, so the OS is
        the authorization boundary (docs/files-native.md)."""
        user = self._require_authed()
        if not user:
            return
        u = urllib.parse.urlparse(self.path)
        op = u.path.rsplit("/", 1)[-1]
        if op not in ("home", "list", "stat", "read", "search", "hash", "usage",
                      "trashList"):
            return self._json(404, {"ok": False, "error": "unknown op", "code": "einval"})
        q = urllib.parse.parse_qs(u.query)
        req = {"op": op}
        if "path" in q:
            req["path"] = q["path"][0]
        if "max" in q:
            try:
                req["max"] = int(q["max"][0])
            except (TypeError, ValueError):
                pass
        if "q" in q:
            req["q"] = q["q"][0]
        if "mode" in q:
            req["mode"] = q["mode"][0]
        if "algo" in q:
            req["algo"] = q["algo"][0]
        if q.get("sort", [""])[0] in ("name", "size", "mtime"):
            req["sort"] = q["sort"][0]       # which end of a too-large folder to keep
            req["order"] = "desc" if q.get("order", [""])[0] == "desc" else "asc"
        if "sig" in q:
            # Conditional listing: the digest the client already holds. The agent
            # answers {"unchanged": true} instead of resending an identical
            # listing, which the Files poll asks for every 4s. Bounded so a
            # crafted URL cannot push an unbounded string into the agent.
            req["sig"] = q["sig"][0][:64]
        ok, err = _ensure_fileagent(user)
        if not ok:
            return self._json(502, {"ok": False, "error": err or "agent unavailable",
                                    "code": "agent"})
        return self._json(200, _fs_call(user, req))
