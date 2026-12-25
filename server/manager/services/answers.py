"""Reading an agent CLI's question from its terminal, and answering it.

The Work Board shows what a waiting agent last said and offers its menu as buttons.
Two rules keep a tap on a phone from approving something else:

  * an answer names the screen it was given for (`id`); when the terminal shows
    anything else by the time it arrives, nothing is typed;
  * a key is typed only when a menu is on screen, and text only into an input box
    (a menu reads letters as shortcuts).

A choice is made the way a hand does it: move the cursor, LOOK that it is on the wanted
line, then Enter. Not every menu has numbers (Claude's folder trust prompt has none and
starts on "No"), and what a digit does differs between menus.
"""
import fcntl
import os
import struct
import termios
import threading
import time

import termscreen

from ..core.background import _cache
from ..core.logs import log
from .schedules import _valid_schedule_text
from .terminals import (
    _TerminalRestorePending, _inject_terminal, _read_terminal_output, _send_terminal_bytes,
    _term_socket,
)
from .work_board import WORK_QUIET_SEC, _term_proc_state, _work_cmd

# An agent that is thinking redraws its spinner every second, and the kernel moves the
# pty's mtime in 8-second steps. Past this it is worth LOOKING for a question; without
# one on screen the row still needs WORK_QUIET_SEC to count as waiting.
ANSWER_LOOK_SEC = 10
ANSWER_KEYS = {"enter": b"\r", "esc": b"\x1b"}
ANSWER_MOVE_SEC = 2.0              # how long the cursor may take to reach the choice

_screens = {}                      # (user, n) -> (pty mtime, screen)
_screens_lock = threading.Lock()


def _pty_size(pts):
    try:
        fd = os.open(pts, os.O_RDONLY | os.O_NOCTTY | os.O_NONBLOCK | os.O_NOFOLLOW)
    except OSError:
        return None
    try:
        rows, cols = struct.unpack("HHHH", fcntl.ioctl(fd, termios.TIOCGWINSZ, b"\0" * 8))[:2]
        return (rows, cols) if rows and cols else None
    except OSError:
        return None
    finally:
        os.close(fd)


def _terminal_screen(user, n):
    """What a quiet agent CLI in (user, N) is showing (termscreen.read), or None when
    there is no agent there or it is printing. Kept until the terminal prints again."""
    live = _term_proc_state(user, n)
    if not live or not live["pts"] or not _work_cmd(live["argv"])[1]:
        return None
    if live["quiet"] is None or live["quiet"] < ANSWER_LOOK_SEC:
        return None
    try:
        mtime = os.stat(live["pts"]).st_mtime_ns
    except OSError:
        return None
    key = (user, int(n))
    with _screens_lock:
        had = _screens.get(key)
    if had and had[0] == mtime:
        return had[1]
    size = _pty_size(live["pts"])
    data = _read_terminal_output(user, n) if size else b""
    if not data:
        return None
    screen = termscreen.read(data, *size)
    with _screens_lock:
        if len(_screens) > 500:
            _screens.clear()
        _screens[key] = (mtime, screen)
    return screen


def _attach_screens(user, snapshot):
    """Add `screen` to every row that waits for its user. A question on screen counts
    as waiting at once, not after WORK_QUIET_SEC."""
    for item in snapshot["items"]:
        if not item["agent"] or item["quiet"] is None or item["quiet"] < ANSWER_LOOK_SEC:
            continue
        try:
            screen = _terminal_screen(user, item["n"])
        except Exception as e:
            log.warning("reading terminal %s of %s: %s", item["n"], user, e)
            continue
        if screen and (screen["kind"] == "menu" or item["quiet"] >= WORK_QUIET_SEC):
            item["state"] = "waiting"
            item["screen"] = screen
    return snapshot


def _choose(user, n, screen, index):
    """Move the menu's cursor to option `index`, check that it is there, press Enter.
    Returns (http status, error or None)."""
    sock, size = _term_socket(user, n), _pty_size(_term_proc_state(user, n)["pts"])
    want, steps = screen["options"][index], index - screen["at"]
    for _ in range(abs(steps)):
        _send_terminal_bytes(sock, b"\x1b[B" if steps > 0 else b"\x1b[A")
    deadline = time.monotonic() + ANSWER_MOVE_SEC
    while True:
        now = termscreen.read(_read_terminal_output(user, n), *size) if size else screen
        if now["options"] == screen["options"] and now["at"] == index:
            _send_terminal_bytes(sock, b"\r")
            return 200, None
        if time.monotonic() > deadline:
            return 409, "The menu did not move to “%s”. Nothing was chosen." % want
        time.sleep(0.15)


def _answer_terminal(user, n, screen_id, key=None, text=None, option=None):
    """Answer a waiting agent: a key, a line of text, or a menu option by index.
    Returns (http status, error or None)."""
    with _screens_lock:
        _screens.pop((user, int(n)), None)      # the pty's clock is coarse: look again
    screen = _terminal_screen(user, n)
    if screen is None:
        return 409, "It is not waiting any more. Nothing was sent."
    if screen["id"] != screen_id:
        return 409, "The screen has changed. Nothing was sent."
    try:
        if text is not None:
            line = _valid_schedule_text(text)
            if line is None:
                return 400, "Type one line of text."
            if screen["kind"] != "input":
                return 409, "It is not at its input box. Nothing was sent."
            ok, err = _inject_terminal(user, n, line)
            return (200, None) if ok else (502, err)
        if screen["kind"] != "menu":
            return 409, "It is not asking for a choice. Nothing was sent."
        if option is not None:
            if not 0 <= option < len(screen["options"]) or screen["at"] is None:
                return 400, "That is not one of the choices."
            return _choose(user, n, screen, option)
        if key not in ANSWER_KEYS:
            return 400, "That is not one of the keys."
        # Once only: a repeated key could answer the NEXT question.
        _send_terminal_bytes(_term_socket(user, n), ANSWER_KEYS[key])
        return 200, None
    except _TerminalRestorePending as e:
        return 409, str(e)
    except OSError as e:
        return 502, "Could not reach terminal %d: %s" % (int(n), e)
    finally:
        with _screens_lock:
            _screens.pop((user, int(n)), None)
        _cache.pop("work:" + user, None)
