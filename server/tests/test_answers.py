"""The Work Board answering an agent CLI: reading its screen (termscreen.py), and
typing into the real session daemon only when the screen is the one that was answered."""
import os
import subprocess
import sys
import time

import pytest
import termscreen as ts

SESSION = os.path.join(os.path.dirname(__file__), "..", "..", "apps/everyday/terminal/vibetop-session")


def read(text, rows=24, cols=60):
    return ts.read(text.replace("\n", "\r\n").encode(), rows, cols)


def test_the_grid_follows_the_cursor_not_the_byte_order():
    s = ts.Screen(4, 10)
    s.feed("one\r\ntwo\r\nthree\x1b[2A\rONE\x1b[K\x1b[4;1Hlast\r\nmore\x1b]0;title\x07\x1b(B")
    assert s.lines() == ["two", "three", "last", "more"]
    s.feed("\x1b[?1049h\x1b[2J\x1b[Halt")
    assert s.lines()[0] == "alt"
    s.feed("\x1b[?1049l")
    assert s.lines()[2] == "last"


def test_wide_characters_and_wrapping():
    s = ts.Screen(3, 6)
    s.feed("你好吗啊\x1b[1;3H错")
    assert s.lines() == ["你错吗", "啊", ""]


def test_garbage_never_raises():
    s = ts.Screen(5, 20)
    for junk in ("\x1b[999;999H\x1b[-3Ax", "\x1b[;;;m\x1b[2;1r\x1b[5;900r", "\x1b[999999999999L\x1b[99M",
                 "\x1b[38;5m\x1b[48;2;1m", "\x1b[99P\x1b[99@\x1b[99X\x1b[99S\x1b[99T", "\x1b", "\x1b["):
        s.feed(junk)
        assert len(s.g) == 5 and all(len(r) == 20 for r in s.g), junk


# Both as the CLIs really drew them (2026-12-24): Claude's has no numbers and starts on No.
CLAUDE_TRUST = """ Trust this folder?

 /home/bob/x

 \u276f No, exit
   Yes, I trust this folder

 enter to confirm \u00b7 esc to cancel"""
CODEX_RECAP = """  Your 2026 Codex Recap

\u203a Watch now
  Don\u2019t ask again for 2026

  \u2191\u2193 choose \u00b7 enter select \u00b7 esc dismiss \u00b7 type to continue
\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
\u203a \x1b[2mAsk Codex to do anything\x1b[0m
\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
  GPT \u00b7 ~/x"""
NUMBERED = """\u25cf I need to know one thing.

 Which database?

 \u276f 1. Postgres
      The one you have already
   2. SQLite
   \u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500
   3. Chat about this"""


def test_menus_with_and_without_numbers():
    r = read(CLAUDE_TRUST)
    assert (r["kind"], r["options"], r["at"]) == ("menu", ["No, exit", "Yes, I trust this folder"], 0)
    assert r["lines"][0] == "Trust this folder?" and "No, exit" not in r["lines"]
    r = read(CODEX_RECAP)
    assert (r["kind"], r["options"], r["at"]) == ("menu", ["Watch now", "Don\u2019t ask again for 2026"], 0)
    r = read(NUMBERED)
    assert (r["kind"], r["options"]) == ("menu", ["1. Postgres", "2. SQLite", "3. Chat about this"])


BOX = "\n\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500 name \u2500\n\u276f %s\n\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\n  bypass permissions on"


def test_a_list_or_a_sentence_in_an_answer_is_not_a_menu():
    assert read("Done.\n   \u2714 Update installed \u00b7 /restart to apply" + BOX % "")["lines"] == ["Done."]
    r = read("\u276f 1. do this\n  2. and that\n\n\u25cf Done:\n  1. this\n  2. that\n"
             "In the dialog, press enter to confirm." + BOX % "")
    assert (r["kind"], r["options"], r["draft"]) == ("input", [], "")
    assert r["lines"][-1] == "In the dialog, press enter to confirm."


def test_a_draft_is_told_from_a_placeholder():
    assert read("hi" + BOX % "half a mess")["draft"] == "half a mess"
    assert read("hi" + BOX % "\x1b[2mTry \"fix it\"\x1b[22m")["draft"] == ""
    assert read("hi" + BOX % "\x1b[38;2;1;2;3mreal\x1b[0m")["draft"] == "real"      # that 2 is not "dim"


def test_an_unrecognised_screen_offers_no_typing():
    assert read("lines 1-20 of some pager\n:")["kind"] == "other"


# ---- against the real daemon ------------------------------------------------
# A stand-in for `claude`: an input box; "ask" brings up a menu that starts on No.
_AGENT = r'''
import os, sys, tty
tty.setraw(0)
at, menu, box = 0, False, ""
def draw(note=""):
    out = "\x1b[2J\x1b[H" + note + "\r\n"
    if menu:
        for i, t in enumerate(("No", "Yes, delete it", "Later")):
            out += ("\u276f " if i == at else "  ") + t + "\r\n"
        out += "\r\nenter to confirm \u00b7 esc to cancel"
    else:
        out += "----------\r\n\u276f " + box
    os.write(1, out.encode())
draw("ready")
while True:
    d = os.read(0, 100).decode()
    if menu:
        if d == "\x1b[B": at = min(2, at + 1); draw("sure?")
        elif d == "\x1b[A": at = max(0, at - 1); draw("sure?")
        elif d == "\r": menu = False; draw("chose %d" % at)
        elif d == "\x1b": menu = False; draw("cancelled")
        else: menu = False; draw("TYPED INTO MENU " + repr(d))
    elif d == "\r":
        if box == "ask": menu, at, box = True, 0, ""; draw("sure?")
        else: said = box; box = ""; draw("got " + said)
    else: box += d; draw()
'''


@pytest.fixture
def agent(mgr, tmp_path, monkeypatch):
    user = "ans%d" % os.getpid()
    unit, inst = mgr._term_units(user, 1)[0], mgr._term_instance(user, 1)
    d = tmp_path / "cg" / "system.slice" / unit
    d.mkdir(parents=True)
    (tmp_path / "agent.py").write_text(_AGENT)
    env = dict(os.environ, VIBETOP_TERM_STATE=str(tmp_path / "state"), HOME=str(tmp_path))
    proc = subprocess.Popen([sys.executable, SESSION, "serve", inst], cwd=str(tmp_path), env=env,
                            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    monkeypatch.setattr(mgr, "CGROUP_ROOT", str(tmp_path / "cg"))
    monkeypatch.setattr(mgr, "ANSWER_LOOK_SEC", 0)
    monkeypatch.setattr(mgr, "INJECT_ENTER_GAP", 0.1)
    monkeypatch.setattr(mgr, "_list_running_terminals", lambda u: [1])
    sock = mgr._term_socket(user, 1)

    def screen(want):
        for _ in range(100):
            kids = subprocess.run(["ps", "-s", str(proc.pid), "-o", "pid="], capture_output=True, text=True).stdout.split()
            shell = subprocess.run(["pgrep", "-P", str(proc.pid)], capture_output=True, text=True).stdout.split()
            below = [k for s in shell for k in subprocess.run(["pgrep", "-P", s], capture_output=True, text=True).stdout.split()]
            (d / "cgroup.procs").write_text("\n".join(sorted(set(kids + shell + below), key=int)))
            mgr._screens.clear()
            s = mgr._terminal_screen(user, 1)
            if s and want in " ".join(s["lines"]):
                return s
            time.sleep(0.1)
        raise AssertionError("never showed %r: %r" % (want, s))

    try:
        for _ in range(200):
            if os.path.exists(sock):
                break
            time.sleep(0.05)
        time.sleep(0.5)
        mgr._send_terminal_bytes(sock, ("(exec -a claude %s agent.py)\r" % sys.executable).encode())
        screen_user = type("A", (), {"screen": staticmethod(screen), "user": user, "sock": sock})
        yield screen_user
    finally:
        proc.terminate()
        proc.wait(10)


def test_text_then_a_choice_reach_the_agent(mgr, agent):
    s = agent.screen("ready")
    assert s["kind"] == "input"
    assert mgr._answer_terminal(agent.user, 1, s["id"], option=0)[0] == 409, "no menu is up"
    assert mgr._answer_terminal(agent.user, 1, s["id"], key="enter")[0] == 409
    assert mgr._answer_terminal(agent.user, 1, s["id"], text="ask") == (200, None)
    m = agent.screen("sure?")
    assert (m["kind"], m["options"], m["at"]) == ("menu", ["No", "Yes, delete it", "Later"], 0)
    assert mgr._answer_terminal(agent.user, 1, m["id"], text="yes")[0] == 409, "never text into a menu"
    assert mgr._answer_terminal(agent.user, 1, m["id"], option=3)[0] == 400
    assert mgr._answer_terminal(agent.user, 1, s["id"], option=1)[0] == 409, "an answer to an older screen"
    assert agent.screen("sure?")["at"] == 0, "none of those typed anything"
    assert mgr._answer_terminal(agent.user, 1, m["id"], option=2) == (200, None)
    agent.screen("chose 2")


def test_a_menu_that_does_not_move_is_never_confirmed(mgr, agent, monkeypatch):
    s = agent.screen("ready")
    mgr._answer_terminal(agent.user, 1, s["id"], text="ask")
    m = agent.screen("sure?")
    real = mgr._send_terminal_bytes
    monkeypatch.setattr(mgr, "ANSWER_MOVE_SEC", 0.3)
    monkeypatch.setattr(mgr, "_send_terminal_bytes", lambda sock, b: None if b.startswith(b"\x1b[") else real(sock, b))
    code, err = mgr._answer_terminal(agent.user, 1, m["id"], option=1)
    assert code == 409 and "Nothing was chosen" in err
    assert agent.screen("sure?")["at"] == 0
    assert mgr._answer_terminal(agent.user, 1, m["id"], key="esc") == (200, None)
    agent.screen("cancelled")


def test_every_running_terminal_shows_its_last_lines(mgr, monkeypatch):
    menu = ts.read(CLAUDE_TRUST.replace("\n", "\r\n").encode(), 24, 60)
    box = ts.read(("hi" + BOX % "").replace("\n", "\r\n").encode(), 24, 60)
    views = {1: (True, 12, menu), 2: (True, 12, box), 3: (True, 90, box), 4: (True, 2, menu),
             5: (False, 900, {"lines": ["$ make", "ok"]}), 6: None}
    monkeypatch.setattr(mgr, "_terminal_view", lambda u, n, wait: views[n])
    out = mgr._attach_screens("bob", {"items": [{"n": n, "state": "stopped" if n == 7 else "running"}
                                                for n in range(1, 8)]})["items"]
    assert [i["state"] == "waiting" for i in out] == [True, False, True, False, False, False, False]
    assert ["screen" in i for i in out] == [True, False, True, False, False, False, False]
    assert ["tail" in i for i in out] == [False, True, False, True, True, False, False]
    assert out[4]["tail"] == ["$ make", "ok"]


def test_a_shells_tail_keeps_its_columns():
    data = b"$ ls -l\r\n\r\n\r\n  a    1\r\n  bcd  2\r\n$ "
    assert ts.tail(data, 24, 60) == ["$ ls -l", "", "  a    1", "  bcd  2", "$"]


def test_the_endpoint_checks_what_it_is_given(client, mgr, monkeypatch):
    calls = []
    monkeypatch.setattr(mgr, "_list_running_terminals", lambda u: [3])
    monkeypatch.setattr(mgr, "_answer_terminal", lambda u, n, s, **kw: calls.append((n, s, kw)) or (200, None))
    post = lambda **b: client.post("/api/work/answer", b)[0]
    for bad in ({}, {"n": 3, "screen": "x"}, {"n": 3, "screen": "x", "key": "esc", "text": "a"},
                {"n": "3", "screen": "x", "key": "esc"}, {"n": 3, "screen": "x", "option": "1"},
                {"n": 3, "screen": "x", "option": True}, {"n": 3, "key": "esc"}):
        assert post(**bad) == 400, bad
    assert post(n=4, screen="x", key="esc") == 409
    assert post(n=3, screen="x", option=0) == 200
    assert calls == [(3, "x", {"option": 0})]
