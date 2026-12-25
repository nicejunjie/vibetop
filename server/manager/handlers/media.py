"""Image and video streaming."""
import mimetypes
import os
import re
import shutil
import urllib.parse

from ..core.files import _content_disposition, _resolve_media_path, _resolve_user_file
from ..core.user_files import _as_user, _open_user
from ..services.media import (
    SVG_CSP, VIDEO_RE, _IMAGE_MIME, _IMAGE_RE, _VIDEO_DIRECT_EXT, _VIDEO_OK_VCODECS,
    _ffmpeg_extract_subs, _video_prepared_path, _video_probe_tracks,
)


class MediaRoutes:
    # ---- Video player (in-Files) --------------------------------------------

    def _handle_video_info(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET /api/video/info?path=<rel-to-home> — probe audio/subtitle tracks.
        q = urllib.parse.urlparse(self.path).query
        rel = urllib.parse.parse_qs(q).get("path", [""])[0]
        # Distinguish the failure modes so the player can say what actually went
        # wrong: wrong extension vs the file being gone (moved/renamed/deleted —
        # common when a pipeline regenerates it) vs a genuine decode failure.
        if not rel or not VIDEO_RE.search(rel):
            self._json(400, {"ok": False, "code": "notvideo", "error": "not a video file"})
            return
        src = _resolve_media_path(rel)
        if not src:
            self._json(404, {"ok": False, "code": "notfound",
                             "error": "file not found (moved, renamed, or deleted)"})
            return
        if not shutil.which("ffprobe") or not shutil.which("ffmpeg"):
            self._json(200, {"ok": False, "ffmpeg": False})
            return
        tracks = _video_probe_tracks(src)
        if not tracks:
            self._json(200, {"ok": False, "ffmpeg": True, "code": "probefail",
                             "error": "could not read this file (corrupt or unsupported format)"})
            return
        v = tracks.get("video") or {}
        vcodec = v.get("codec", "")
        ext = os.path.splitext(src)[1].lower()
        needs = (ext not in _VIDEO_DIRECT_EXT
                 or vcodec not in _VIDEO_OK_VCODECS
                 or len(tracks.get("audio", [])) > 1)
        self._json(200, {
            "ok": True, "ffmpeg": True,
            "name": os.path.basename(src),
            "duration": tracks.get("duration", 0),
            "video": {"codec": vcodec,
                      "compatible": vcodec in _VIDEO_OK_VCODECS,
                      "width": v.get("width"), "height": v.get("height")},
            "needsPrepare": needs,
            "audio": tracks.get("audio", []),
            "subs": tracks.get("subs", []),
        })

    def _handle_image_media(self):
        """GET /api/file/image?path=<Files-app path>[&dl=1] — stream an image's
        bytes for the native image viewer (imageview.html). Same trust model as
        the video/office viewers: `_resolve_user_file` accepts the app's absolute
        paths and fences with an as-the-user read check, so this can serve exactly
        what the user's Unix permissions allow, no more."""
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        q = urllib.parse.urlparse(self.path).query
        params = urllib.parse.parse_qs(q)
        rel = params.get("path", [""])[0]
        if not rel or not _IMAGE_RE.search(rel):
            return self._json(400, {"error": "not an image file"})

        src = _resolve_user_file(rel)
        if not src:
            return self._json(404, {"error": "file not found"})
        ext = os.path.splitext(src)[1].lower()
        try:
            thumb = max(0, min(512, int(params.get("thumb", ["0"])[0])))
        except ValueError:
            thumb = 0
        if thumb and ext != ".svg":
            # &thumb=N — server-side downscale for listing thumbnails (the Files
            # app shows real previews, not emoji). Generated on the fly with PIL
            # and cached in the BROWSER via a strong mtime ETag — no disk cache
            # to manage, and a re-render only costs a 304. Any failure (PIL
            # missing, corrupt/huge image) falls through to the original bytes:
            # the <img> is CSS-sized anyway, a thumbnail is only an optimization.
            try:
                st = os.stat(src)
                etag = '"%d-%d-%d"' % (st.st_mtime_ns, st.st_size, thumb)
                if self.headers.get("If-None-Match") == etag:
                    self.send_response(304)
                    self.send_header("ETag", etag)
                    self.end_headers()
                    return
                import io
                from PIL import Image
                with _open_user(src) as raw, Image.open(raw) as im:
                    im.thumbnail((thumb, thumb))
                    buf = io.BytesIO()
                    if im.mode in ("RGBA", "LA", "PA") or (
                            im.mode == "P" and "transparency" in im.info):
                        im.convert("RGBA").save(buf, "PNG")
                        ctype = "image/png"
                    else:
                        im.convert("RGB").save(buf, "JPEG", quality=80)
                        ctype = "image/jpeg"
                data = buf.getvalue()
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "private, max-age=86400")
                self.end_headers()
                if self.command != "HEAD":
                    self.wfile.write(data)
                return
            except (BrokenPipeError, ConnectionResetError):
                return
            except Exception:
                pass          # fall through: serve the original bytes below
        try:
            f = _open_user(src)
        except OSError:
            return self._json(404, {"error": "file not found"})
        try:
            size = os.fstat(f.fileno()).st_size
            self.send_response(200)
            self.send_header("Content-Type", _IMAGE_MIME.get(ext, "application/octet-stream"))
            self.send_header("X-Content-Type-Options", "nosniff")
            if ext == ".svg":
                self.send_header("Content-Security-Policy", SVG_CSP)
            self.send_header("Content-Length", str(size))
            self.send_header("Cache-Control", "private, no-cache")
            if params.get("dl"):
                self.send_header("Content-Disposition",
                                 _content_disposition(src))
            self.end_headers()
            if self.command != "HEAD":
                shutil.copyfileobj(f, self.wfile)
        except (OSError, BrokenPipeError, ConnectionResetError):
            pass
        finally:
            f.close()

    def _handle_video_media(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET/HEAD /api/video/media?path=<rel>&audio=<per-type audio index>
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        rel = q.get("path", [""])[0]
        try:
            aidx = max(0, int(q.get("audio", ["0"])[0]))
        except ValueError:
            aidx = 0
        src = _resolve_media_path(rel)
        if not src or not VIDEO_RE.search(src):
            return self.send_error(404)
        ext = os.path.splitext(src)[1].lower()
        # Fast path: a browser-playable container+codec with a single audio track
        # streams as-is (no ffmpeg). Otherwise build/serve a per-audio MP4.
        direct = False
        if ext in _VIDEO_DIRECT_EXT:
            tracks = _video_probe_tracks(src)
            if tracks:
                vcodec = (tracks.get("video") or {}).get("codec", "")
                direct = (vcodec in _VIDEO_OK_VCODECS
                          and len(tracks.get("audio", [])) <= 1)
        if direct:
            return self._serve_file_range(src, os.path.basename(src),
                                          self.headers.get("Range"))
        prepared = _video_prepared_path(src, aidx)
        if not prepared:
            return self.send_error(500, "video prepare failed")
        try:
            with _as_user():
                os.utime(prepared, None)   # LRU: mark as recently used so it's not evicted mid-watch
        except OSError:
            pass
        # Bytes are MP4 regardless of the source extension — pin the type.
        self._serve_file_range(prepared, os.path.basename(src),
                               self.headers.get("Range"), ctype="video/mp4")

    def _handle_video_subs(self):
        # Loopback is NOT a trust boundary here: nginx's auth_request gates the
        # public path, but every local tenant can reach 127.0.0.1 directly, where
        # _ctx_user() answers APP_USER. Same rule /api/fs/* adopted in v1.19.106.
        if not self._require_authed():
            return
        # GET /api/video/subs?path=<rel>&sub=<per-type subtitle index> — WebVTT.
        q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        rel = q.get("path", [""])[0]
        try:
            sidx = max(0, int(q.get("sub", ["0"])[0]))
        except ValueError:
            sidx = 0
        src = _resolve_media_path(rel)
        if not src or not VIDEO_RE.search(src):
            return self.send_error(404)
        vtt = _ffmpeg_extract_subs(src, sidx)
        if not vtt:
            return self.send_error(404)
        try:
            with _open_user(vtt) as f:
                body = f.read()
        except OSError:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "text/vtt; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "private, max-age=60")
        self.end_headers()
        if self.command == "HEAD":
            return
        try:
            self.wfile.write(body)
        except Exception:
            pass

    def _serve_file_range(self, path, name, range_hdr, ctype=None):
        """Serve a file inline with HTTP Range support (206/416/HEAD) — the
        streaming loop from _serve_share_file, without the share safety headers,
        so <video> can seek. `ctype` overrides the guessed content-type (the
        prepared cache is .mp4 bytes under a .mkv source name)."""
        try:
            f = _open_user(path)
        except OSError:
            return self.send_error(404)
        with f:
            self._send_range(f, name, range_hdr, ctype)

    def _send_range(self, f, name, range_hdr, ctype):
        size = os.fstat(f.fileno()).st_size
        ctype = ctype or mimetypes.guess_type(name)[0] or "application/octet-stream"
        start, end, partial = 0, size - 1, False
        if range_hdr:
            m = re.match(r"bytes=(\d*)-(\d*)$", range_hdr.strip())
            if m and (m.group(1) or m.group(2)):
                if m.group(1) == "":
                    start, end = max(0, size - int(m.group(2))), size - 1
                else:
                    start = int(m.group(1))
                    end = int(m.group(2)) if m.group(2) else size - 1
                if start > end or start >= max(size, 1):
                    self.send_response(416)
                    self.send_header("Content-Range", "bytes */%d" % size)
                    self.end_headers()
                    return
                end = min(end, size - 1)
                partial = True
        length = end - start + 1
        self.send_response(206 if partial else 200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        if partial:
            self.send_header("Content-Range", "bytes %d-%d/%d" % (start, end, size))
        self.send_header("Cache-Control", "private, max-age=60")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        if self.command == "HEAD":
            return
        try:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(65536, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)
        except (OSError, BrokenPipeError, ConnectionError):
            pass
