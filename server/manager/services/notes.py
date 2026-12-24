"""Notes storage: files, index and revisions."""
import hashlib
import json
import os
import re
import threading

from ..core.files import _atomic_write, _chown_app
from ..core.identity import _ctx_home

# Notes: multi-document. Each note is <notes_dir>/<id>.md; the index holds the tab
# list/order/names/active ({tabs:[{id,name}], active}). The legacy single-note file
# is migrated into tab "1" on first use (kept as a safety net). Per the request
# user's home (multi-user).
def _notes_legacy_file():
    return os.path.join(_ctx_home(), ".local/share/desktop-notes.md")


def _notes_dir():
    return os.path.join(_ctx_home(), ".local/share/desktop-notes")


def _notes_index_file():
    return os.path.join(_notes_dir(), "index.json")


_notes_lock = threading.RLock()
_NOTE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _safe_note_id(nid):
    """A note id is safe iff it's [A-Za-z0-9_-]{1,64} — so it can only ever be a
    plain filename inside _notes_dir(), never a path-traversal (`../`, `/etc/...`).
    Pure function so it can be unit-tested in isolation."""
    return isinstance(nid, str) and bool(_NOTE_ID_RE.match(nid))


def _note_file(nid):
    return os.path.join(_notes_dir(), nid + ".md")


def _note_revision(content):
    return hashlib.sha256(content.encode("utf-8")).hexdigest()


def _read_note(nid):
    try:
        with open(_note_file(nid), encoding="utf-8", newline="") as f:
            content = f.read()
    except FileNotFoundError:
        return {"content": "", "rev": None}
    return {"content": content, "rev": _note_revision(content)}


def _read_notes_index():
    """Tab index {tabs:[{id,name}], active}. Seeds a default and migrates the
    legacy single-note file into tab '1' on first use. Serialized by _notes_lock."""
    with _notes_lock:
        try:
            with open(_notes_index_file()) as f:
                data = json.load(f)
            if isinstance(data, dict) and isinstance(data.get("tabs"), list) and data["tabs"]:
                data.setdefault("rev", 0)
                return data
        except (FileNotFoundError, json.JSONDecodeError, ValueError, OSError):
            pass
        os.makedirs(_notes_dir(), exist_ok=True)
        _chown_app(_notes_dir())
        if not os.path.exists(_note_file("1")):
            try:
                with open(_notes_legacy_file()) as f:
                    legacy = f.read()
            except (FileNotFoundError, OSError):
                legacy = ""
            _atomic_write(_note_file("1"), legacy)   # migrate; legacy file left intact
        data = {"tabs": [{"id": "1", "name": "Notes"}], "active": "1", "rev": 0}
        _atomic_write(_notes_index_file(), json.dumps(data))
        return data


def _write_notes_index(data):
    _atomic_write(_notes_index_file(), json.dumps(data))
