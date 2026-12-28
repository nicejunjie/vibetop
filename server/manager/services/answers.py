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
from concurrent.futures import ThreadPoolExecutor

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


def _terminal_view(user, n, wait=1.5):
    """(agent, quiet, screen) for a running terminal, or None when it cannot be read.
    `screen` is termscreen.read for an agent CLI, {"lines": [...]} for anything else.
    Kept until the terminal prints again."""
    live = _term_proc_state(user, n)
    if not live or not live["pts"] or live["quiet"] is None:
        return None
    agent = _work_cmd(live["argv"])[1]
    try:
        mtime = os.stat(live["pts"]).st_mtime_ns
    except OSError:
        return None
    key, stamp = (user, int(n)), (mtime, agent)
    with _screens_lock:
        had = _screens.get(key)
    if had and had[0] == stamp:
        return agent, live["quiet"], had[1]
    size = _pty_size(live["pts"])
    data = _read_terminal_output(user, n, wait) if size else b""
    if not data:
        return None
    screen = termscreen.read(data, *size) if agent else {"lines": termscreen.tail(data, *size)}
    # The pty's clock moves in 8-second steps: while it prints, "same time" is not "same screen".
    if live["quiet"] >= ANSWER_LOOK_SEC:
        with _screens_lock:
            if len(_screens) > 500:
                _screens.clear()
            _screens[key] = (stamp, screen)
    return agent, live["quiet"], screen


def _terminal_screen(user, n):
    """What a quiet agent CLI in (user, N) is showing, or None when there is no agent
    there or it is printing."""
    view = _terminal_view(user, n)
    return view[2] if view and view[0] and view[1] >= ANSWER_LOOK_SEC else None


def _fresh_view(user, n):
    """_terminal_view without what is remembered: the pty's clock is coarse."""
    with _screens_lock:
        _screens.pop((user, int(n)), None)
    return _terminal_view(user, n)


def _attach_screens(user, snapshot):
    """Add what each running terminal shows: `screen`, which can be answered, to an agent
    that waits for its user, and `tail`, only to look at, to every other one. A menu on
    screen counts as waiting at once, not after WORK_QUIET_SEC."""
    def look(item):
        try:
            return _terminal_view(user, item["n"], 0.5)
        except Exception as e:
            log.warning("reading terminal %s of %s: %s", item["n"], user, e)
            return None
    items = [i for i in snapshot["items"] if i["state"] not in ("stopped", "unknown")]
    if not items:
        return snapshot
    # Together: each read waits 0.1s for the end of the output.
    with ThreadPoolExecutor(max_workers=min(8, len(items))) as pool:
        views = list(pool.map(look, items))
    for item, view in zip(items, views):
        if not view:
            continue
        agent, quiet, screen = view
        if agent and (quiet >= WORK_QUIET_SEC or (quiet >= ANSWER_LOOK_SEC and screen["kind"] == "menu")):
            item["state"] = "waiting"
            item["screen"] = screen
        else:
            item["tail"] = screen["lines"]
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
