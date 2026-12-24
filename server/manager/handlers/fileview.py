"""/fileview: "Open in Browser"."""
import mimetypes
import urllib.parse

from ..services.fileview import (
    _FILEVIEW_CSP, _fileview_on_host, _fileview_pass_request, _fileview_pass_user,
    _fileview_redeem,
)


class FileviewRoutes:
    def _handle_fileview_enter(self):
        """Redeem a one-time ticket: 302 to the pass URL of its file."""
        q = urllib.parse.parse_qs(self.path.partition("?")[2])
        dest = _fileview_redeem((q.get("t") or [""])[0]) if _fileview_on_host(self) else None
        if not dest:
            body = b"This link has expired. Open the file again from Files.\n"
            self.send_response(403)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(302)
        self.send_header("Location", dest)
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _handle_fileview_raw(self):
        """Serve one file under a pass, read by the pass holder's file agent.
        The sandbox headers are set HERE so they hold on every route to this
        handler: the page runs in an opaque origin and can reach neither
        vibetop nor (no CORS) the folder's other files."""
        fv = _fileview_pass_request(self.path)
        held = (_fileview_pass_user(*fv)
                if fv and self.command == "GET" and _fileview_on_host(self) else None)
        if not held:
            body = b"This link has expired. Open the file again from Files.\n"
            self.send_response(403)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        user, folder = held
        path = fv[1]
        mime = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if mime.startswith("text/") or mime in ("application/javascript", "application/json",
                                                "application/xml", "image/svg+xml"):
            mime += "; charset=utf-8"
        # `root`: the agent opens the file and THEN checks where it really is, so
        # a symlink inside the folder cannot lead the pass out of it or into a
        # dot directory -- the URL spelling alone proved neither.
        self._fs_stream_out({"op": "download", "path": path, "root": folder}, inline=True,
                            user=user, mime=mime,
                            headers=(("Cache-Control", "no-cache"),
                                     ("X-Content-Type-Options", "nosniff"),
                                     ("Referrer-Policy", "no-referrer"),
                                     ("Content-Security-Policy", _FILEVIEW_CSP)))
