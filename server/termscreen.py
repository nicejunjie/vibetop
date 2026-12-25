"""What a terminal's screen says, worked out from its output bytes.

The Work Board shows the last lines of an agent CLI that is waiting, and offers its menu
as buttons. The session daemon keeps raw output, not a screen, so this replays the end of
it on a small grid. Text and cursor movement only: of the styles just "dim" is kept (it is
how a placeholder differs from a draft), and an unknown sequence is skipped, never guessed.

`read(data, rows, cols)` -> {"lines", "kind", "options", "at", "draft", "id"}
    lines    the end of what the agent said, without its menu, input box and status line
    kind     "menu"   it wants a choice
             "input"  its input box is waiting for text
             "other"  neither was recognised: only a person looking at it should type
    options  the texts of the menu's choices; `at` is the index the cursor is on (or None)
    draft    text already typed in the input box and not sent
    id       changes when the screen does; an answer names the screen it was meant for
"""
import hashlib
import re
import unicodedata

TAIL = 512 * 1024             # replay at most this much; a TUI repaints far more often
MAX_ROWS, MAX_COLS = 300, 500
KEEP_LINES = 14
DIM = "\0"                    # suffix of a cell drawn dim

_TOKEN = re.compile(
    "\x1b\\[([0-?]*)[ -/]*([@-~])"                       # CSI
    "|\x1b[\\]PX^_].*?(?:\x07|\x1b\\\\)"                 # OSC, DCS and friends
    "|\x1b[ -/]+[0-~]"                                   # charset selection
    "|\x1b([0-~])"                                       # ESC x
    "|([\x00-\x1a\x1c-\x1f\x7f])"                        # controls
    "|([^\x00-\x1f\x7f]+)", re.S)


def _width(ch):
    if ch < "\u0300":
        return 1
    if unicodedata.combining(ch) or unicodedata.category(ch) in ("Mn", "Me", "Cf"):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in "WF" else 1


class Screen:
    def __init__(self, rows, cols):
        self.rows = max(1, min(MAX_ROWS, int(rows)))
        self.cols = max(1, min(MAX_COLS, int(cols)))
        self.other = None                      # the main grid while the alternate one shows
        self.reset()

    def reset(self):
        self.g = [self._blank() for _ in range(self.rows)]
        self.r = self.c = 0
        self.top, self.bot = 0, self.rows - 1
        self.saved = (0, 0)
        self.dim = False

    def _blank(self):
        return [" "] * self.cols

    def _scroll(self, n, top=None):
        top = self.top if top is None else top
        size = self.bot - top + 1
        n = max(-size, min(size, n))
        if n > 0:
            del self.g[top:top + n]
            self.g[self.bot - n + 1:self.bot - n + 1] = [self._blank() for _ in range(n)]
        elif n < 0:
            del self.g[self.bot + 1 + n:self.bot + 1]
            self.g[top:top] = [self._blank() for _ in range(-n)]

    def _down(self):
        if self.r == self.bot:
            self._scroll(1)
        elif self.r < self.rows - 1:
            self.r += 1

    def _text(self, s):
        for ch in s:
            w = 1 if ch < "\u0300" else _width(ch)
            if w == 0:
                continue
            if self.c + w > self.cols:         # the wrap happens on the NEXT character
                self.c = 0
                self._down()
            if self.c + w > self.cols:
                continue
            row = self.g[self.r]
            row[self.c] = ch + DIM if self.dim and ch != " " else ch
            if w == 2:
                row[self.c + 1] = ""
            self.c += w

    def _erase(self, r, a, b):
        self.g[r][a:b] = [" "] * max(0, min(b, self.cols) - a)

    def _csi(self, arg, op):
        if arg[:1] in ("?", ">", "<", "="):
            if arg[0] == "?" and op in "hl" and {"47", "1047", "1049"} & set(arg[1:].split(";")):
                if op == "h" and self.other is None:
                    self.other = (self.g, self.r, self.c)
                    self.reset()
                elif op == "l" and self.other is not None:
                    self.reset()
                    self.g, self.r, self.c = self.other
                    self.other = None
            return
        ps = [int(p) if p.isdigit() and len(p) < 6 else 0 for p in arg.split(";")]
        n = ps[0] or 1
        r, c = self.r, min(self.c, self.cols - 1)
        if op == "A":
            self.r = max(self.top if r >= self.top else 0, r - n)
        elif op in "Be":
            self.r = min(self.bot if r <= self.bot else self.rows - 1, r + n)
        elif op in "Ca":
            self.c = min(self.cols - 1, c + n)
        elif op == "D":
            self.c = max(0, c - n)
        elif op == "E":
            self.r, self.c = min(self.rows - 1, r + n), 0
        elif op == "F":
            self.r, self.c = max(0, r - n), 0
        elif op in "G`":
            self.c = min(self.cols, n) - 1
        elif op == "d":
            self.r = min(self.rows, n) - 1
        elif op in "Hf":
            self.r = min(self.rows, n) - 1
            self.c = min(self.cols, (ps[1] if len(ps) > 1 else 1) or 1) - 1
        elif op == "J":
            if ps[0] == 0:
                self._erase(r, c, self.cols)
                self.g[r + 1:] = [self._blank() for _ in range(self.rows - r - 1)]
            elif ps[0] == 1:
                self._erase(r, 0, c + 1)
                self.g[:r] = [self._blank() for _ in range(r)]
            elif ps[0] == 2:
                self.g = [self._blank() for _ in range(self.rows)]
        elif op == "K":
            self._erase(r, *((c, self.cols) if ps[0] == 0 else (0, c + 1) if ps[0] == 1 else (0, self.cols)))
        elif op in "LM" and self.top <= r <= self.bot:
            self._scroll(n if op == "M" else -n, top=r)
            self.c = 0
        elif op == "P":
            n = min(n, self.cols - c)
            self.g[r][c:] = self.g[r][c + n:] + [" "] * n
        elif op == "@":
            n = min(n, self.cols - c)
            self.g[r][c:] = [" "] * n + self.g[r][c:self.cols - n]
        elif op == "X":
            self._erase(r, c, c + n)
        elif op == "S":
            self._scroll(n)
        elif op == "T" and len(ps) == 1:
            self._scroll(-n)
        elif op == "r":
            top, bot = n - 1, ((ps[1] if len(ps) > 1 else 0) or self.rows) - 1
            if top < bot < self.rows:
                self.top, self.bot, self.r, self.c = top, bot, 0, 0
        elif op == "m":
            i = 0
            while i < len(ps):
                if ps[i] in (38, 48, 58) and i + 1 < len(ps):   # a colour: its numbers are not styles
                    i += 5 if ps[i + 1] == 2 else 3
                    continue
                if ps[i] == 2:
                    self.dim = True
                elif ps[i] in (0, 22):
                    self.dim = False
                i += 1
        elif op == "s":
            self.saved = (r, c)
        elif op == "u":
            self.r, self.c = self.saved

    def feed(self, text):
        for m in _TOKEN.finditer(text):
            arg, op, esc, ctl, run = m.groups()
            if run is not None:
                self._text(run)
            elif op is not None:
                self._csi(arg, op)
            elif ctl is not None:
                if ctl == "\n" or ctl in "\x0b\x0c":
                    self._down()
                elif ctl == "\r":
                    self.c = 0
                elif ctl == "\b":
                    self.c = max(0, min(self.c, self.cols - 1) - 1)
                elif ctl == "\t":
                    self.c = min(self.cols - 1, (self.c // 8 + 1) * 8)
            elif esc == "M":
                if self.r == self.top:
                    self._scroll(-1)
                else:
                    self.r = max(0, self.r - 1)
            elif esc in ("D", "E"):
                self._down()
                if esc == "E":
                    self.c = 0
            elif esc == "7":
                self.saved = (self.r, min(self.c, self.cols - 1))
            elif esc == "8":
                self.r, self.c = self.saved
            elif esc == "c":
                self.other = None
                self.reset()

    def lines(self):
        return ["".join(row).replace(DIM, "").rstrip() for row in self.g]


_MARK = re.compile(r"^([\s│┃|]*[❯›>▶]\s+)(.*)$")
_NUMBER = re.compile(r"([1-9]\d?)[.)]\s+\S")
# The line under a menu that says which keys work it. Not "enter to send": that is a box.
# It is made of keys, unlike a sentence in an answer that happens to say "press enter to confirm".
_HINT = re.compile(r"^\W*(?:(?:↑|↓|tab|space|←|→)[^.]*)?(?:press\s+)?(?:enter|return)\b\W+(?:to\s+)?"
                   r"(?:confirm|select|choose|submit|continue)\b[^.]*$", re.I)
# A border, possibly with a title in it ("────── name ─").
_RULE = re.compile(r"^[\s─━═╭╮╰╯┌┐└┘├┤┬┴┼│┃╌┄▔▁▀▄]*$|^\s*[─━═]{10,}")
_NOISE = re.compile(r"^\s*✔ Update installed\b")   # Claude pins this above its box until restarted
HINT_LINES = 15                # a menu's key hint sits this close to the bottom


def _indent(line):
    return len(line) - len(line.lstrip(" │┃|"))


def _choices(lines, mark):
    """(first line, [text], index of `mark`) for the menu whose cursor is on `mark`.

    Choices start in the same column as the marked one; a description is indented more.
    Numbered choices may have gaps between them, plain ones end at a blank line."""
    m = _MARK.match(lines[mark])
    col, num = len(m[1]), _NUMBER.match(m[2])
    found = [(mark, m[2])]
    for step in (-1, 1):
        i, last, gap = mark + step, int(num[1]) if num else 0, 0
        while 0 <= i < len(lines) and gap <= 5:
            ln = lines[i]
            text = ln[col:] if _indent(ln) == col else ""
            if num:
                k = _NUMBER.match(text)
                if k and int(k[1]) == last + step:
                    found.append((i, text))
                    last, gap = last + step, 0
                else:
                    gap += 1
            elif text and not _RULE.match(ln):
                found.append((i, text))
            elif _indent(ln) <= col or not ln.strip():
                break
            i += step
    found.sort()
    return (found[0][0], [re.split(r"\s{3,}", t.strip(" │┃|"))[0][:120] for _, t in found],
            [i for i, _ in found].index(mark))


def _shown(lines, raw):
    """(kind, line where the menu or box starts, options, at, draft)."""
    marks = [i for i, ln in enumerate(lines) if _MARK.match(ln + " ")]
    full = [i for i, ln in enumerate(lines) if ln.strip()]
    hints = [i for i in full[-HINT_LINES:] if _HINT.search(lines[i])]
    if hints:
        above = [i for i in marks if hints[-1] - 25 <= i < hints[-1] and _MARK.match(lines[i])]
        if not above:
            return "menu", hints[-1], [], None, ""
        first, options, at = _choices(lines, above[-1])
        # An input box between them, or a long way up: that mark is not this hint's menu.
        if len([i for i in range(above[-1], hints[-1]) if lines[i].strip()]) <= 3 * len(options) + 4:
            return "menu", first, options, at, ""
    if not marks:
        return "other", len(lines), [], None, ""
    m = _MARK.match(lines[marks[-1]])
    if m and _NUMBER.match(m[2]):
        first, options, at = _choices(lines, marks[-1])
        if len(options) > 1 and options[0].startswith("1"):
            return "menu", first, options, at, ""
    cells = raw[marks[-1]]
    text = "".join(c for c in cells if not c.endswith(DIM)).strip(" │┃|\xa0")
    return "input", marks[-1], [], None, text[1:].strip()[:200]


def summarise(lines, raw):
    kind, end, options, at, draft = _shown(lines, raw)
    out = []
    for ln in lines[:end]:
        if _NOISE.match(ln):
            continue
        if _RULE.match(ln):                    # borders and blanks: one gap at most
            if out and out[-1]:
                out.append("")
        else:
            out.append(ln.strip(" │┃")[:400])
    while out and not out[-1]:
        out.pop()
    return {"lines": out[-KEEP_LINES:], "kind": kind, "options": options, "at": at, "draft": draft}


def tail(data, rows, cols):
    """The last lines of a terminal that is not running an agent CLI: a shell, a build,
    a log. As printed, so columns still line up; blank runs become one gap."""
    out = []
    for ln in _replay(data, rows, cols).lines():
        if ln or (out and out[-1]):
            out.append(ln[:400])
    while out and not out[-1]:
        out.pop()
    return out[-KEEP_LINES:]


def _replay(data, rows, cols):
    cut = len(data) > TAIL
    text = data[-TAIL:].decode("utf-8", "replace")
    if cut:                                    # do not start inside a sequence
        text = text[max(0, text.find("\x1b")):]
    screen = Screen(rows, cols)
    screen.feed(text)
    return screen


def read(data, rows, cols):
    screen = _replay(data, rows, cols)
    lines = screen.lines()
    out = summarise(lines, screen.g)
    out["id"] = hashlib.sha256("\n".join(lines).encode()).hexdigest()[:16]
    return out
