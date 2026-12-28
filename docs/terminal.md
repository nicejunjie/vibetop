# vibetop-terminal (project: vibetop on myhost)

Up to 50 browser-accessible persistent terminals at `http://z20.local/tN/`,
behind nginx. Close the tab, reopen from any LAN browser (or a different
machine), and the same shell is there with its current screen state.

A tabbed UI at `/terminals/` provides add/close/reorder/rename for tabs.

Project dir: `apps/everyday/terminal/` (the app) + `server/` (the manager) (repo-relative; prod checkout is `/opt/vibetop/app`)

## What it is

- Up to 50 terminals per user, each with its own `vibetop-termweb` (our web server) on one of that
  user's loopback ports, serving an xterm.js terminal under a
  base path (`/t1/`..`/t50/`), provisioned on demand (not pre-started).
- For each browser it runs `vibetop-session attach N`, which connects to a
  per-instance `vibetop-session` daemon over a Unix socket. The daemon
  holds bash in a PTY and:
  - the shell process persists across disconnects;
  - output is recorded in a 2MB ring buffer and replayed on reconnect,
    so any new tab/device sees the current screen state plus recent history;
  - multiple browser tabs share the same session (daemon fans output
    to all connected clients);
  - output passes through transparently (no escape sequence processing),
    so xterm.js's 50k-line scrollback buffer works via mouse wheel.
- nginx on port 80 path-routes `/tN/` to the logged-in user's port for terminal N.
- nginx adds a clipboard polyfill and the `terminal-*.js` scripts to the page with `sub_filter`, and
  sets the scrollback length from the installer's `SCROLLBACK`.
- Browser tab titles show "Terminal 1" through "Terminal N", and each
  shell has `$TERM_ID` set (1–N) for prompt customization.
- **Scroll**: trackpad / mouse wheel scrolls xterm.js's 50k-line buffer.
- **Touch copy + paste**: long-press for Copy / Paste, the keyboard stays as it is (iOS then
  asks to confirm the Paste).
- **Select + copy**: native browser drag-select, auto-copies to clipboard.
  On HTTP origins uses `document.execCommand('copy')` fallback.

## Incremental scrollback recovery

`terminal-resume.js` keeps output in IndexedDB, keyed by the authenticated user
and terminal path. On each connection, `vibetop-session attach --resume` asks
for the cached session epoch and last received byte offset before attaching to
the daemon's private `.sock.resume` listener. The daemon sends only newer output
when that offset is still retained; a changed epoch or an expired offset sends
a full replay. The browser reconstructs cached output locally before appending
the delta. A new shell receives a new epoch even if its terminal number is reused.

Frames acknowledge raw output offsets, including bytes removed by the replay
query filter. Intermediate replay chunks have no acknowledged cursor, so a
connection interrupted during replay cannot save an incomplete checkpoint.
Cached query requests are filtered again during local reconstruction. User input
waits until the handshake finishes, and handshake bytes never reach the shell.

The cache holds up to 64 MiB of output per terminal and prunes to eight entries
and 128 MiB when opening history. If storage fails or output exceeds the per-tab
limit, the next connection uses a full replay. The existing adaptive replay
budget also applies to uncached or large deltas on slow links: it replaces the
remaining backlog with a reset and the latest screen, then acknowledges that
snapshot as a fresh cache base. Existing session daemons keep
running their original code after deployment and use the legacy replay path;
new session daemons support resume. Deploying this feature must not restart
session daemons and terminate their shells.

Validation: `node --test apps/everyday/terminal/terminal-resume.test.js`,
`pytest server/tests/test_vibetop_session.py`, and
`python tests/e2e/terminal-resume.py` (real browser + disposable session).

## Tabbed UI

`/terminals/` serves `terminals.html` — a single page with iframes:
- **+** button adds the next available terminal (up to T20)
- **×** closes a tab (hides it; the session daemon keeps running)
- **Drag** tabs to reorder — the order is stored **server-side per user**, so it is the same on every device.
  The drop point is resolved by sweeping tab midpoints against the pointer's x, so the **whole strip** is a
  drop zone: the empty runway past the last tab and the **+** button both mean "the end". (Reading
  `e.target.closest('.tab')` instead made the end reachable only through the last tab's right half —
  everything past it hit-tests to `.tabs`, not to a tab. Fixed v1.19.313.)
- **Double-click** a tab to rename (e.g. `T2:claude`)
- Tab **names and order** persist server-side (same on every device); the active tab stays per-device in localStorage, which is right — which terminal you are looking at is a property of the screen in front of you, not of the account

## Access

- `http://z20.local/terminals/` — tabbed terminal UI.
- `http://z20.local/t1/` .. `/t20/` — direct terminal URLs.
- No auth. LAN-only. Exposed publicly via Cloudflare Tunnel at
  `https://service.example.com/` with Access auth.

## Architecture: vibetop-session + vibetop-termweb + nginx

Until v1.38.274 the web server was ttyd. Its name survives in ours: `ttyd-run.sh`,
`vibetop-uttyd-*`, `window.__vibetopTtyd`, and the messages on the socket.

Two transient units per terminal, which the manager starts with `systemd-run` as the logged-in user:

1. **`vibetop-uterm-USER-N.service`** — runs
   `vibetop-session serve USER-N`. The daemon spawns
   `/bin/bash -l` in a PTY, listens on its own unix socket,
   and records output in a 2MB ring buffer. On connect, it sends
   `\033[0m` (SGR reset) + ring buffer contents for screen repaint.
   When bash exits (e.g. user types `exit`), the daemon clears the
   ring buffer and spawns a new bash. `Restart=always` handles daemon
   crashes. `WorkingDirectory=~` makes new shells start in `$HOME`.
   Sets `TERM=xterm-256color`, `LANG=en_US.UTF-8`, `TERM_ID=N`.
2. **`vibetop-uttyd-USER-N.service`** — runs `ttyd-run.sh`, which execs
   `vibetop-termweb -p PORT -b /tN vibetop-session attach USER-N --resume`: Python, standard
   library. It serves the page and gives each browser a WebSocket and a PTY with its own attach
   process; the daemon multiplexes them. It lets in only root, the nginx account and the user (the
   peer's uid from `/proc/net/tcp`), pings every 5 s and drops a browser silent for 30 s.
   The page never reconnects by itself: `terminal-connection.js` owns every reconnect. It
   recovers a closed socket in place on its next 500ms tick while visible, or at once on
   foreground return, lets only the newest socket reach the page, and never synthesizes
   terminal input. If this unit dies alone, opening the terminal starts it again; the shell
   stays. Option+drag selects (then Cmd+C copies) inside mouse-tracking TUIs such as Claude
   Code's fullscreen mode.
   `terminal-clipboard.js` handles OSC 52 (apps that copy for you, e.g. Claude
   Code's copy-on-select): it writes `navigator.clipboard`, and when Safari
   refuses that outside a gesture, Cmd+C with no xterm selection copies it.
   Clipboard reads (`52;c;?`) are never answered.
   Mouse reports with NaN coordinates (xterm with invalid render dimensions)
   are dropped before the socket (and xterm re-measures), and again in
   `vibetop-session attach`, which covers clients still on an older page.
   Failed startup/handshakes retain
   a 12-second deadline; retries are bounded to three before a manual retry.
   Background pages pause recovery. Successful PTY output clears status and
   resets the retry budget; quiet attached terminals are never timed out.


Window resize: the attach process writes `rows cols` to
`/tmp/vibetop-session-N.size` and sends `SIGUSR1` to the daemon PID
(from `/tmp/vibetop-session-N.pid`). The daemon applies `TIOCSWINSZ`
to the shell's PTY — **debounced** (`RESIZE_DEBOUNCE` ~35ms): SIGUSR1 arms a
deadline and the main loop applies the *latest* size once the burst settles, so a
rapid pair of resizes collapses into one `TIOCSWINSZ` + SIGWINCH and the shell
redraws once. (Daemon change ⇒ only **new** sessions get it; serve daemons are
never restarted, since that would kill live shells.)

Re-claim shape across devices: because the PTY is **shared**, its
`rows×cols` belong to whichever device (desktop tab / phone) fitted last,
so after switching active device the TUI inside renders at the other
device's shape.

**IME draft preview (touch).** While an IME composes, nothing is sent to the PTY
and the overlay is transparent, so `showPreedit` draws the draft (e.g. pinyin) at
the xterm cursor from `compositionupdate`; display only. The desktop's `#kbd-input`
(Browser) does the same in a pill above the keyboard (`showDraft`).

**The fit invariant (every device).** While a terminal is visible its grid must
be exactly what FitAddon proposes for its frame. A page cannot keep that alone:
ttyd's fitted when xterm opens and afterwards only from a window `resize` listener it
adds when its socket opens and removes when the socket closes, and it does not
fit on reconnect. A frame resized during a connection gap therefore kept a stale
grid (rows cut off below the frame, or a blank band underneath) and sent that
size to the PTY on reconnect. `terminal-kbd.js`'s `fitNow()` owns the fit
instead: it calls the FitAddon directly (`term.fit`, which works with the socket
closed), is a no-op when the grid is right, never fits a hidden terminal, and
runs from an observer on the container, window `resize`, becoming visible, the
socket opening (before the handshake reads cols/rows), the end of a replay,
and a 2s watchdog. A correction is logged as `clientlog … "k": "terminal-fit"`
with the signal that caught it. History and evidence:
`docs/design-decisions.md` §"The terminal grid went stale whenever the frame
changed during a connection gap". Regression: `tests/e2e/terminal-fit.py`.

**Automatic self-heal (desktop).** The terminal can also drift to a wrong width
*mid-session on the same device* — every line wrapping ~1 column too narrow
("the screen wrapped itself, I did nothing"), most often when a brief WebSocket
blip reconnects and **replays the ring buffer at a stale width** (a scrollbar or
layout shift does it too). `terminal-kbd.js`'s non-touch branch fires a
`resize`→FitAddon heal on its own: after each (re)connect's replay settles,
on a `ResizeObserver` of the terminal box, and when the tab returns to the
foreground. Debounced and guarded to a non-zero size; the PTY is only resized
when the computed cols/rows actually change, so a steady terminal sees no churn.

**Manual re-claim.** A **double-click** (desktop) / **two-finger tap** (touch)
re-sends *this* device's size via `claimSize()`, which writes straight to the terminal's
WebSocket (`RESIZE_TERMINAL="1"` + `{columns,rows}`; the socket is captured by
wrapping `window.WebSocket` before the page opens it) so the **visible xterm grid
never resizes** — resizing the grid is what made the content visibly "shake".
Because the kernel raises SIGWINCH only when the winsize actually *changes*,
sending the current dims would be a silent no-op, so `claimSize` **nudges the
column and back** (`{c-1,r}` then `{c,r}`): two real changes → two SIGWINCHes →
the shared PTY ends up at this device's shape. A *row* nudge was rejected — it
makes a bottom-anchored TUI bounce a row; a column nudge keeps every row in
place. Falls back to the old visible `term.resize()` pair if the socket wasn't
captured. The other device sees mis-shaped output until *it* re-claims — the PTY
can't be two shapes at once. Full derivation, incl. the regression where killing
the shake silently killed the re-claim: `docs/design-decisions.md` §"Killing the
terminal 'shake'…"; the touch gesture choice (two-finger tap, and why a
single-finger double-tap is deliberately NOT a resize) is in the same file under
§"Mobile terminal resize".

**Windows Chromium focus fix.** Any `term.resize()` — the reshape's, *or* the
desktop shell's re-fit when the Terminal app is (re)activated/refreshed, *or* a
window resize — **blurs xterm's hidden input textarea on Windows Chromium and it
never refocuses**, leaving the terminal untypable (macOS and touch restore focus
on their own). This made the v1.6.6 reshape break typing the instant you
double-clicked to focus the terminal, and a plain refresh leave Windows unable to
type, while Mac/iPhone were fine. The cure is a single root fix in
`terminal-kbd.js`'s non-touch branch: re-`term.focus()` right after
`term.onResize`, deferred a tick and **guarded by `document.hasFocus()`** so it
only refocuses while this page is actually focused (never stealing focus from
another app). With that in place the double-click reshape stays — it's no longer
the input-killer it was.

## Mobile touch layer (`terminal-kbd.js`)

Injected into every `/tN/` page by the nginx `sub_filter`. **Non-touch is
untouched** — desktop keeps native xterm (all keys, tap-to-focus, selection); only
the auto-refit and Windows focus fix above run there.

**Why an overlay at all.** On touch the script lays a full-height transparent
`<textarea>` over the terminal. Tapping it focuses *it*, so iOS raises the
keyboard and **dictation buffers into a real field natively** (like Notes) instead
of xterm streaming half-finished revisions to the PTY. Input is forwarded as a
debounced value-diff via xterm's `coreService.triggerDataEvent`, ignoring iOS
dictation's transient clear-to-`""`; Enter→CR, Backspace→DEL, Tab→TAB. Arrows/
Ctrl/Esc aren't on the iOS keyboard, so they come from the desktop shell's system
key bar instead. xterm's own helper textarea is blocked from taking focus on touch
(the `focusin` guard in the sub_filter) so only this input raises the keyboard.

**Caret parking — and what it deliberately does NOT do.** The textarea's caret
is parked on the real xterm cursor row via a dynamic `padding-top` =
`buffer.active.cursorY` × row-height (clamped a row inside the box, so iOS never
sees the focused caret as clipped and never fires its reveal-scroll against us).
The `/tN/` document is **exactly frame-height and never scrolls** — keeping the
active line clear of the soft keyboard / key bar is the **desktop's** job: it
computes a lift from its own `visualViewport` (the only one that shrinks for the
keyboard) and applies it as a `translateY` on `terminals.html`'s `.frames`
(see `docs/desktop.md` §Mobile and the key-bar saga in `design-decisions.md` —
every design that relayed a measured figure down here for this page to scroll
went stale when iOS flipped viewport regimes). Two parking rules remain:

1. Re-anchor **only on `onCursorMove`**, never on `onRender`. Render also fires on
   scroll, so re-anchoring there made iOS yank the view back to the prompt the
   instant you dragged — you couldn't scroll with the keyboard up.
2. **`positionCaret` early-returns unless the view is at the bottom**
   (`baseY - viewportY > 1`). Scrolled up into scrollback it does nothing, because
   a full-screen TUI (Claude Code, htop) repaints *in place* — moving the cursor
   every frame — so the re-park + iOS reveal would drag you back to the bottom on
   each repaint, making a *live* response unscrollable. Desktop has no overlay or
   reveal, which is why the bug was mobile-only.

Net: typing always keeps the line you're typing visible (the desktop's lift);
manual scrollback stays where you left it. While reading history, the terminal
anchors the top visible row with an xterm marker instead of assuming its numeric
viewport row will survive repaint/reflow. Reading anchors last only for the
current connection. Every reconnect or frame reload starts at the latest output
and follows the replay to the bottom; legacy sessionStorage anchors are removed.
Following latest survives later redraws after the connection settle timer ends.
Ordinary typing does not count as scrolling. A new gesture updates the live
anchor and immediately cancels bottom following; returning to the bottom clears
it. Replay following does not send terminal input.

**Gesture routing.** The overlay covers xterm and would otherwise eat every touch,
so gestures are dispatched explicitly:

| Gesture | Result |
|---|---|
| quick tap | raise the keyboard — **or**, if the tap lands on an `http(s)` URL, open it in the Browser (`urlAt`/`logicalLineAt` reassemble the wrapped logical line under the finger and hand it to the sub_filter's overridden `window.open`) |
| vertical drag | scrollback |
| long-press (~0.45s) | select the word under the finger, drag to extend, then a floating **Copy** button + two iOS-style drag handles |
| two-finger tap | re-claim the terminal shape (see above) |
| pinch | text size, 8 to 24, kept per device (`vibetop:term-font`); other open terminals follow |
| two-finger double tap | text size back to 13 |

On a computer the text size is Ctrl (or Cmd) + wheel, or a trackpad pinch; Ctrl+0 resets it.

**Selection internals (each line is a fixed bug).** The long-press **blurs the
overlay** on select-start *and* on touchend — `preventDefault` alone didn't
reliably un-focus the textarea iOS had already focused, so the keyboard popped up
mid-selection. The target cell is **captured at `touchstart`** (`startCell`), not
re-measured when the 450ms timer fires: the keyboard animating up between those
moments scrolls the terminal, so a late re-measure mapped a stale finger-y onto
shifted rows and selected ~2 rows too low. `cellAt` measures **`.xterm-screen`**
(the actual rows), not `.element` — the latter carries ~5px top / ~8px bottom
padding that skews both the origin and the per-row height. Handles are a 2px stem
the height of the edge cell (marks the boundary without hiding content) capped by
a knob placed *above* the start / *below* the end, inside a 34px transparent hit
target; the drag is **relative** (`touchstart` pins the finger's offset from the
cell centre as `offY`) so it never jumps on grab. `selStart`/`selEnd` are absolute
buffer cells, so `positionHandles` on `onScroll` tracks them through scrollback and
hides a handle that scrolls out of view. iOS's own long-press selection/loupe is
suppressed on the overlay (`user-select:none` + `-webkit-touch-callout:none`) so
these handlers own the gesture — the desktop copy-on-`onSelectionChange` path
doesn't work on touch, hence the explicit Copy button.

Tests of the server and page: `server/tests/test_termweb.py`,
`tests/e2e/terminal-{fit,http,resume}.py`.

## Files

- `apps/everyday/terminal/vibetop-session` — Python session daemon/attach tool.
- `apps/everyday/terminal/vibetop-termweb`, `terminal-page.src.html`, `xterm/` — the web server, its
  page and xterm.js.
- `apps/everyday/terminal/ttyd-run.sh` — starts it with the port and the attach command.
- `apps/everyday/terminal/terminals.html` — tabbed UI page.
- `/etc/nginx/sites-available/vibetop` — per-instance `location /tN/`
  proxy block with `sub_filter`, plus
  `include /etc/nginx/snippets/vibetop-extras.d/*.conf` so sibling
  projects (vibetop-browser) can drop in their own location blocks.
- `/etc/nginx/conf.d/vibetop-upgrade.conf` — `$connection_upgrade`
  map (only present if not already defined elsewhere on the host).

## Operations

```bash
sudo systemctl status 'vibetop-uterm-*' 'vibetop-uttyd-*'
sudo systemctl restart vibetop-uttyd-USER-2          # reconnect t2; session daemon untouched
sudo systemctl restart vibetop-uterm-USER-2       # kills daemon + shell, restarts fresh
journalctl -u vibetop-uttyd-USER-2 -f
journalctl -u vibetop-uterm-USER-2 -f
```

Terminal units are **provisioned on demand** by the manager API; only `vibetop-manager.service` starts at
boot. Starting terminal N brings up `vibetop-uterm-USER-N` + `vibetop-uttyd-USER-N`.

## Resetting a terminal

Type `exit` in the shell. The bash exits, the daemon spawns a new
bash and clears the ring buffer. The browser auto-reconnects after
the 3 s `reconnect` delay and lands on a fresh login shell.

## Restore after a reboot

A reboot kills every shell; nothing can bring back a running process. What
comes back is everything around it: the tab, its name, its output, the
directory the shell was in, and the command that was running (resumed, re-run,
or typed at the prompt; see below).

- **Saving (the daemon, as the user).** The manager passes each session daemon
  `VIBETOP_TERM_STATE=~/.local/state/vibetop/terminals/<N>`. Every
  `SAVE_INTERVAL` (20s) the daemon rewrites `meta.json` (`{v: 2, cwd, saved,
  job}`) if the folder or command changed, and `scrollback` if the output
  changed, but the scrollback at most every `SCROLLBACK_INTERVAL` (60s): it is
  up to 2 MB with an fsync. The scrollback is `ring.replay()`, not the raw ring:
  it starts with the screen modes the ring has already dropped (a long-running
  fullscreen program's `\e[?1049h`) and completes an escape sequence cut off at
  its start. Both files are 0600 in a 0700 directory, replaced atomically and
  fsynced, because a crash or power cut is the case this is for. It saves
  everything once more on SIGTERM, before it hangs up the shell, which is how a
  clean shutdown stops the unit. A crash loses at most the last minute of output.
  A command line over 32 KB is not saved (the rest still is), and `meta.json` is
  read up to 1 MB.
- **Restoring.** A daemon that finds `meta.json` loads the newest
  `CLAUDE_SESSION_BUFSIZE` bytes into its ring (queries stripped), then a reset
  and a dim divider. The reset aborts a cut-off sequence (CAN) and turns off
  whatever the old screen had on:
  - the alternate screen and the G0/SI character set;
  - mouse modes (including SGR-pixel) and bracketed paste;
  - application cursor keys and keypad;
  - the modes a killed Claude Code leaves behind: focus reports (bash beeps on
    each tab switch), modifyOtherKeys, the kitty keyboard stack, synchronized
    output and theme reports;
  - a hidden cursor and a scroll region.

  The divider reads "restored after restart · output saved <time>", plus a line
  for the folder if it no longer exists (the shell then starts in home) and a
  line for the command (below). An idle prompt gets no command line. A later
  shell (after `exit`) starts in home as before.
- **Reopening the tab.** `GET /api/terminals/status` reports `running ∪
  restorable` (`_restorable_terminals`: a dir named 1–50 in plain ASCII digits
  holding a regular `meta.json`). The page rebuilds its tab set from that list.
  Every terminal waiting to be restored is started in the background:
  - by the status poll, at most once a minute each, so background tabs come
    back too and not only the one you click;
  - by the manager once at startup (`_restore_terminals_at_start`, 20s in, for
    every user in the users registry), so a scheduled message overnight finds
    its Claude Code back even if nobody opens the page.

  `open-at` never picks a number that is waiting to be restored, even when
  asked for it by number: its `cd` would be typed into the restored command.
- **Unprotected tabs.** Session daemons never restart, so a terminal opened
  before this feature saves nothing (no state dir) or no command (meta without
  `job`). The status poll lists those as `unprotected` (30s grace after a
  start, before the first save). The tab label gets a dotted underline and a
  tooltip saying to close and reopen it.
- **Forgetting.** Closing a tab (`POST /api/terminals/N/stop`) and logout
  (`/api/reset`) delete the state with `runuser -u <user> -- rm -rf`, so root
  never writes into a home. This always runs *after* the stop, because a live
  daemon would just save the state again. The idle reaper keeps it, so a
  reaped terminal comes back too.
- **The command that was running.** Each save also records the foreground job:
  `tcgetpgrp` on the PTY, then the shell's children in that process group, read
  from `/proc` as one argv per pipeline stage. For Claude Code it also records
  the conversation ID from `~/.claude/sessions/<pid>.json`, which Claude Code
  keeps for every live interactive process, but only if the conversation has a
  transcript (`~/.claude/projects/*/<id>.jsonl`). A session nobody typed into
  has none, and `--resume` of it fails with "No conversation found". The job is
  also checked every 2s (reads only), and the SIGTERM save falls back to that
  last-known job: systemd SIGTERMs every process in the unit at once, so at
  shutdown the program is usually already dead when the final save runs. On
  restore, `restore_plan` puts the job in one of three tiers:
  - **resume** (run): `command claude --resume <id>` with the original options
    (variadic ones like `--add-dir a b` keep all their values), minus the
    opening prompt and any `--continue`/`--resume`. `command` because /proc
    shows a shell alias already expanded; typing bare `claude` would apply the
    alias again, one more `--dangerously-skip-permissions` per restart. A
    Claude Code started by path keeps its path. With no conversation to resume,
    it is started fresh with the same options (tier rerun). A `-p` print run is
    typed instead. `codex` as a session (no subcommand, or a prompt) gets
    `codex resume`, its picker, because Codex keeps no pid-to-session map;
    `codex exec`, `login`, `apply` and the rest are typed.
  - **rerun** (run): programs that only show things, from a bare name or a
    system bin dir (`./top` is just a script with a viewer's name):
    - `htop`, `top`, `btop`, `nvtop` with any options;
    - `atop` and `glances` only bare (`atop -w` writes a file);
    - `less`, `more`, `man`, `vim`/`vi`/`nvim`/`view`, `nano` with file or
      topic names only, since an option can run a command (`vim +!cmd`,
      `vim -c`, `less +!cmd`, `man -P`);
    - `tail -f`, and `journalctl -f` without a write action (`--vacuum-*`,
      `--rotate`, ...);
    - `ssh` to a host with no remote command and none of `-o`, `-F`, `-J`,
      `-W`, `-N`, `-f`, `-S`/`-M`/`-O` (`-o RemoteCommand=` or `ProxyCommand=`
      runs one);
    - `mosh host` with no options.

    `watch` is not on the list: it runs whatever it is given.
  - **type** (not run): everything else, including any pipeline, is typed at
    the prompt for the user to run or delete. A command containing a C0, DEL
    or C1 control character is dropped, never typed.

  The command is written to the PTY only once bash is at its prompt: it owns
  the terminal (`tcgetpgrp`), its line editor has taken the terminal out of
  canonical mode (readline does so only while it reads a command line), and it
  has been quiet for 0.5s. A child still in the shell's group reading the
  terminal (a `$(...)` step) also means "not yet"; a background job does not.
  It is written anyway after 15s. Quiet alone was not enough: the login banner
  probes the GPU with an 8s timeout, and a line typed into that pause, or into
  the instant between two profile steps, was read by the profile instead of
  the shell. If the user types anything (not a terminal's own reply, such as a
  focus report) before then, the command is not entered at all, and a dim line
  says so: typing it too would join it onto their text, and a re-run would
  press Enter on both.

  Until the user takes over (a foreground job is seen, or they press Enter),
  the saved job stays the job, so a second restart while the command still
  waits, or after it was typed but not run, does not lose it. While a command
  is being put back the daemon holds `/tmp/vibetop-session-<user>-<N>.restoring`.
  After a run it keeps the marker until the program holds the terminal and has
  been quiet 2s, or 30s at most. An idle restored shell holds the marker until
  its login prompt is ready. A command staged for manual confirmation holds it
  until you press Enter or Ctrl+C. The scheduler starts a restorable target and
  checks its marker for up to 45 seconds per attempt. It retries a target that
  is still restoring while the scheduled time is within the two-hour catch-up
  window. The manager only trusts a marker owned by the terminal's user.

  Config → "After a restart" (`restoreCommands` in
  `/var/lib/vibetop/terminal.json`, passed as `VIBETOP_TERM_RESTORE_CMDS` when
  a terminal starts, which is when it is restored) picks `auto` (default),
  `type` (type every tier, run none) or `off` (leave the prompt empty; the rest
  is still restored). It is host-wide. Limits of the `/proc` view: aliases
  appear expanded, `VAR=x cmd` loses the variable, and background jobs are not
  seen.
- **Cost.** A busy terminal (a TUI redrawing constantly) rewrites up to its
  whole ring (Config's "Terminal history", 2 MB by default) once a minute.

## Adding more terminals

Terminals are created dynamically on demand via the manager API — click
"+" in the tabbed UI or `POST /api/terminals/N/start`. The limit is the manager's
`MAX_INSTANCES` (50).

## Why vibetop-session (after tmux)

The original architecture used tmux for session persistence. tmux
manages its own screen by repainting with cursor positioning (escape
sequences like `\e[H`, `\e[K`) instead of letting output scroll
naturally. This prevents xterm.js scrollback from working — users
got only ~80 lines of mouse-wheel scroll.

`vibetop-session` is a lightweight Python daemon (~250 lines) that
holds bash in a PTY and passes output through transparently. No
escape sequence processing, no screen management. xterm.js sees
raw output and accumulates it in its scrollback buffer. On reconnect,
the daemon replays its 2MB ring buffer so the screen state and
recent history are restored.

Before tmux, `dtach` was tried but it doesn't preserve screen state
on reconnect. `abduco` would work but isn't packaged for Ubuntu.

---

# Architecture summary

> How the terminal stack hangs together, plus scheduled messages and URL
> forwarding. Deep mechanism for the daemon/web server/nginx layer is above.

## Terminal stack

**Dynamic provisioning** — terminals are created/destroyed on demand via a manager API, not pre-provisioned.

Services:
- `vibetop-manager.service` — threaded Python HTTP server on `127.0.0.1:7680` (runs as root; `ThreadingHTTPServer` so a slow request — a multi-GB upload, health probes — can't block the status polls). Manages terminal lifecycle and provides system status. Endpoints:
  - Terminal: `POST /api/terminals/{n}/start|stop`, `GET /api/terminals/status`
  - Scheduled terminal messages (see *Scheduled terminal messages* below): `GET/POST /api/terminals/schedules`, `POST /api/terminals/schedules/cancel`
  - System: `GET /api/system/status` (CPU + per-core, MEM, GPU, VRAM, load_avg, etc.), `GET /api/health`
  - Services: `GET /api/services/discover` — auto-discovered network services from listening non-loopback sockets (`ss -tlnp` + `/proc` cmdline naming, via the `service_discovery` sibling module; powers the Services dashboard)
  - Browser: `POST /api/browser/open` (validated URL → remote Chromium via the xpra display)
  - Office **View**: `GET /api/office/preview?path=<rel-to-~>` (OnlyOffice's `ConvertService` → PDF, cached by mtime under `~/.cache/vibetop-office`, served inline for Quick Look and the shell's read-only doc viewer). Without a running OnlyOffice it answers with a short page that says so.
  - Office **Edit**: the **OnlyOffice Document Server** (Docker, `apps/everyday/office/install.sh`, nginx `/onlyoffice/`). The shell's Office app loads `/office-editor.html?path=…`, which fetches a JWT-signed editor config from `GET /api/office/config`. The container reaches back via `host.docker.internal` to `GET /api/office/doc` (file bytes) and `POST /api/office/callback` (save) — both authorized by an HMAC `t=` over the path. Autosave: the editor calls `POST /api/office/forcesave` (debounced, on app-switch, and on `pagehide` via `sendBeacon`); the manager issues a `forcesave` command to OnlyOffice (per-session key in `_office_sessions`), which fires the callback and writes the file back atomically. JWT (HS256) signed/verified with the shared secret at `~/.config/vibetop/onlyoffice.secret`. All office paths gate on `_resolve_under_home` + `OFFICE_RE`.
  - Office **new doc**: `POST /api/office/new {type}` stamps a blank file from a bundled template (`apps/everyday/office/templates/new.{docx,xlsx,pptx}`) into `~/Documents` and returns its path — the Office app opened with no file shows a Document/Spreadsheet/Presentation chooser.
  - Office **download**: `GET /api/office/download?path=` serves the ORIGINAL file as an attachment (the viewer shows a PDF rendition, so its Download button must give the real `.docx/.xlsx/…`; the preview iframe uses `#toolbar=0` to hide the browser's native PDF download).
  - Public share links (Files app **Share** button — passwordless read-only links): `POST /api/share {path, ttl}` mints a `/s/<token>` capability URL (`secrets.token_urlsafe(16)`), `GET /api/share/list` + `POST /api/share/revoke {token}` manage them, and the **public** `GET/HEAD /s/<token>[?dl=1]` serves the file (no auth — the token is the gate). Files stream with `Range`; a shared **folder** streams as an on-the-fly `.zip`. Registry `~/.local/share/vibetop-shares.json`; fenced to `SHARE_ROOT` (default home) with **no dotfiles** (`_safe_share_target`); same-origin-XSS guard (`nosniff` + sandbox CSP, `attachment` for `.html`/`.svg`, `inline` only for images/PDF/text/av); default 7-day expiry + revoke. Reachable over the tunnel only after a manual Cloudflare Access **Bypass** app for `/s/*` (`tunnel/README.md` §8; the `/s/` nginx location is in `server/install.sh`). See `docs/design-decisions.md`.
  - Opening an office/video file in Files (`filesx.html`/`filesx-core.js`): a single click/**tap** only **selects**, a **double-click / double-tap** opens (detected on the click events). Touch uses the same double-tap path as mouse (a single tap must never play a video). A video opens in the **Video player** — `APPS.video` (`/video.html`), a `hidden:true` app that never appears in the Start menu and is registered only so the taskbar/title bar can render it; Files opens it by pushing `'video'` into `openApps` directly. (Why a custom player rather than an inline preview, and why it must reach files **outside** `~`: `docs/design-decisions.md`.)
  - Notes (multi-document — see `docs/apps.md` §Notes): `GET /api/notes` (tab index) · `GET /api/notes?id=N` (one note's content) · `POST /api/notes {id,content,rev}` (save) · `POST /api/notes/tabs {tabs,active,rev}` (rename/reorder/add/close). Files under `~/.local/share/desktop-notes/` (`<id>.md` + `index.json`); ids sanitized by `_safe_note_id`
  - X11 Launcher (GUI apps on the `:98` X11 display — see `docs/browser.md` §X11 Launcher): `POST /api/x/launch {cmd}`, `GET /api/x/windows`, `POST /api/x/activate|close {id}`
  - Files tabs: `GET/POST /api/files/tabs` — the Files app's shared, live-synced folder-tab set (`~/.local/share/desktop-files-tabs.json`)
  - Auto-refresh: `GET /api/events` (SSE) — pushes a `reload` event when the deployed `sw.js` VERSION changes, so every client refreshes on deploy (see `docs/desktop.md` §PWA / service worker)
  - Claude usage/stats (opt-in — see `docs/apps.md` §Claude plan-usage strip / §Token consumption stats): `GET/POST /api/claude/usage` (Max-plan usage strip + on/off toggle) and `GET /api/claude/stats` (token/cost analytics parsed from `~/.claude/projects/**/*.jsonl`, via the `claude_stats` sibling module)
  - Desktop state: `GET /api/desktop?instance=<id>` (this instance's own windows for restore + the live cross-instance `running` union for Start-menu dots + `reset_epoch` + `close_targets`) and `POST /api/desktop {instance, open, active}` (upserts that instance into the registry + heartbeat). Both responses also carry the **shared shell-level UI toggles** — `sys_stats` (System Stats readout on/off) and `claude_usage` (Claude Usage strip on/off, read from `_claude_usage_enabled()`) — so both converge across clients on this same 5s channel (`onDesktopResp` → `applyServerSysStats`/`applyServerClaudeUsage`), plus the **folded-in shell polls**: `terminals_running` (count for the Start-menu Terminal badge) always, `system` (the `/api/system/status` payload for the taskbar readout) when `sys_stats` is on, and `claude` (the `/api/claude/usage` numbers, via `_claude_usage_payload()`) when `claude_usage` is on, and **`warnings`** (system-health alerts, **always** — see below) — all memoized/cheap and collected outside `_desktop_lock`. This makes the desktop heartbeat the single shell-tier poll: system stats, terminal badge, and Claude-Usage numbers all ride it (the standalone `/api/system/status`, `/api/terminals/status`, and 30s `/api/claude/usage` client loops were all removed). `POST /api/desktop/close {app}` records the live instances holding `app` so each closes it (cross-device "close on all devices"). `POST /api/desktop/ui {sysStats}` sets the shared System-Stats preference on the state. File `~/.local/share/desktop-state.json` = `{instances:{id:{open,active,ts}}, reset_epoch, close_targets, sys_stats}`; per-instance registry with a `DESKTOP_TTL` (120s) liveness window and `DESKTOP_MAX_INSTANCES` cap, guarded by `_desktop_lock` (`claude_usage` is NOT stored here — it derives from `~/.claude/settings.json`, computed fresh per response)
  - Reset: `POST /api/reset` — the logout button's "fresh start": stops all running terminals (session + web units), clears the desktop registry **and bumps `reset_epoch`** (so every other live instance detects the logout and clears itself), clears in-memory `_office_sessions`, and resets the Browser (stop `vibetop-browser-xpra` → wipe Chromium's session-restore files → start) so the next login is pristine
  - Upload: `POST /api/upload` (streaming multipart parser, writes into `UPLOAD_DIR`, default `~/Uploads`), `GET /api/upload/list`, `POST /api/upload/clear`
  - Update: `GET /api/update` (installed commit/date/subject), `POST /api/update` (`git fetch` + fast-forward to `origin/main` + redeploy; ignores untracked files; auto-resets a dirty tree that already matches upstream — the rsync case; refuses to clobber genuine tracked-file edits unless called with `{force:true}`, which `git stash`es them first — recoverable)
- `vibetop-uterm-USER-N.service` — `vibetop-session serve USER-N` (Python daemon holding bash in a PTY, started on demand)
- `vibetop-uttyd-USER-N.service` — `vibetop-termweb` on that user's loopback port, base path `/tN/` (started on demand)

nginx proxies `/tN/` to the port the manager names for the logged-in user (`X-Term-Port`). `sub_filter` injects the clipboard polyfill, and a `window.open` override that sends URL clicks to the embedded Chromium browser via `/api/browser/open`.

`vibetop-session` is a custom lightweight replacement for tmux that passes terminal output through transparently (no screen repainting), enabling xterm.js's 50k-line scrollback buffer. It records output in a 2MB ring buffer and replays it on reconnect so the screen state is preserved. Typing `exit` respawns a fresh shell within ~1s. When the socket closes, our injected connection
guard promptly reloads that terminal frame when visible, without sending a
keypress. The persistent shell and daemon ring remain intact. Startup/token or
handshake stalls still use the bounded 12-second deadline. No-status closes also
recover promptly; foreground return checks the actual socket state, and abnormal
closes with no native reconnect fall back at four seconds. Attached quiet
shells never time out.

A tabbed UI at `/terminals/` (`apps/everyday/terminal/terminals.html`) manages terminal tabs with add (+), close (×, stops the service), drag-reorder, and double-click-to-rename.

- **What's device-local vs shared.** Tab order/active persist in `localStorage` (device-local, like windows). **Tab names are server-side** (`GET/POST /api/terminals/names` → `~/.local/share/terminal-tab-names.json`, keyed by instance number) so a rename shows up on every device — terminal N is the same session across **that user's own** devices (per-user, run as them; names/state scoped to `_ctx_home()`). localStorage is only an instant-load cache; names refresh on focus/visibility.
- **The tab SET is live-synced** by reconciling against the shared backend running set (`GET /api/terminals/status`, polled ~2.5s + on focus/visibility + immediately when the desktop activates the Terminal app via `focus-terminal`) — open/close a tab on one client and it appears/disappears on the others, needing no new endpoint since running sessions are already shared state. Only set membership syncs; order/active stay device-local and a client never drops below one tab.
- **The reconcile is `(running ∪ pending) − closing`.** `pending` (opened here, not yet confirmed running) and `closing` (closed here, not yet confirmed stopped) are per-client sets covering the poll-lag races, so a just-opened tab isn't dropped and a just-closed one isn't re-added; `nextAvailable` also consults the last-known running set so two clients don't grab the same free number. Pure math, unit-tested in `apps/everyday/terminal/lib/tab-sync.js`.
- **Empty/dead → cold start.** If a reconcile finds every terminal was closed elsewhere (tab bar would be empty, or the last tab's session is dead — a 502), it starts a fresh terminal rather than leaving a dead tab.
- **Names are forgotten on close**, so a reused terminal number never inherits the old label — on tab close and on `/api/reset`, and (the backstop for an **abnormal** close: browser crash or manager restart, where the client's handler never runs) the manager also forgets the name whenever a genuinely fresh session starts for that number (`_forget_tab_name` in `_start_user_terminal`, gated on the number not already running so a live-session reconnect keeps its label; `forgetLocalName` mirrors it client-side so a new tab shows `TN` immediately). **A terminal with saved state keeps its name**: it is the same terminal coming back after a reboot (see §"Restore after a reboot").
- Switching tabs auto-focuses the xterm.js terminal via `postMessage` (skipped on touch — see `docs/desktop.md` §Mobile). **Tab clickability rests on two iframe traps** (paint order + the swallowed first click) — see `docs/gotchas.md` §"Clickable chrome next to an app iframe", which covers both the tab bar and the desktop taskbar.

**Mobile keyboard/dictation (`landing/terminal-kbd.js`)** — injected into every `/tN/` page via the `sub_filter` `<script src>`; a **no-op on non-touch** (desktop keeps native xterm — all keys, tap-to-focus, selection). On touch it lays a **full-height transparent `<textarea>`** over the terminal so that tapping focuses *it*: iOS then raises the keyboard and **dictation buffers into a real field natively** (like Notes) instead of xterm streaming half-finished revisions to the PTY. Input is forwarded as a debounced value-diff via xterm's `coreService.triggerDataEvent`; xterm's own helper textarea is blocked from taking focus (the `focusin` guard in the sub_filter) so only this input raises the keyboard.

Two invariants in there are load-bearing and look redundant — **don't "simplify" either**:
- The caret is re-anchored to the cursor row **only on `onCursorMove`**, never on `onRender` (render also fires on scroll → iOS yanked the view back to the prompt the moment you dragged).
- `positionCaret` **early-returns unless the view is at the bottom** (`baseY - viewportY > 1`) — a full-screen TUI repaints in place every frame, so re-parking would drag you back to the bottom on each repaint and make a *live* response unscrollable (mobile-only; desktop has no overlay/reveal).

Because the overlay would otherwise eat every touch, gestures are routed: **tap** → keyboard (or, on an `http(s)` URL, open it in the Browser — the touch equivalent of Cmd/Ctrl+click); **vertical drag** → scrollback; **long-press (~0.45s)** → word select + drag-to-extend with a floating **Copy** button and two iOS-style handles; **two-finger tap** → re-claim the terminal shape. The desktop shell's ⌨ button is therefore **Browser-only** now (the Browser is an xpra canvas with no DOM input; the Terminal no longer needs it). Full mechanism + the selection-geometry bugs each line encodes: `docs/terminal.md` §"Mobile touch layer".

**Re-claim the terminal shape (`terminal-kbd.js`)** — terminal N is **one shared `vibetop-session` PTY**, so its `rows×cols` belong to whichever device resized last; after you switch active device the TUI inside renders at the *other* device's shape (phone-shaped text on the desktop, and vice versa). The PTY can't be two shapes at once, so re-claiming is inherently symmetric — the other device sees mis-shaped output until *it* re-claims. Three mechanisms:

- **Auto-refit self-heal (desktop, v1.16.53).** The terminal can also drift to a wrong width *mid-session on the same device* — every line wrapping ~1 col too narrow ("the screen wrapped itself, I did nothing"), most often when a WebSocket blip reconnects and **replays the ring buffer at a stale width**. `terminal-kbd.js`'s non-touch branch fires a `resize`→FitAddon heal on its own: after each (re)connect's replay settles, on a `ResizeObserver` of the terminal box, and when the tab returns to the foreground. Debounced + guarded to non-zero size; the PTY is only resized when the computed cols/rows actually change, so a steady terminal sees no churn.
- **Manual re-claim** — **double-click** (desktop) / **two-finger tap** (touch). `claimSize()` writes straight to the terminal's WebSocket so the visible xterm grid never resizes, and **nudges the column and back** (`{c-1,r}` → `{c,r}`) because the kernel raises SIGWINCH only on an actual size *change* — sending the current dims is a silent no-op. **Do not "simplify" that nudge away**: doing so once killed the re-claim while looking like a clean fix.
- **Windows Chromium focus fix** — any `term.resize()` blurs xterm's hidden input textarea on Windows Chromium and it never refocuses, leaving the terminal untypable (macOS/touch self-restore). Cure: re-`term.focus()` right after `term.onResize`, deferred a tick, **guarded by `document.hasFocus()`**.

Mechanism + derivations: §"Architecture: vibetop-session + vibetop-termweb + nginx" above (socket nudge, self-heal, focus fix) and `docs/design-decisions.md` §"Killing the terminal 'shake'…" / §"Mobile terminal resize" (why two-finger tap, and why a single-finger double-tap is deliberately NOT a resize — it belongs to iOS's Paste bubble).

## Scheduled terminal messages (⏱ on the Terminal tab bar)

Pending one-shot and repeating messages are saved on disk before the server
confirms them. The manager loads the same queue after boot and delivers due
messages without an open browser. One-shots due during an outage can catch up
for two hours. Repeating messages keep their cadence and skip stale slots.

Queue text to be **typed into a terminal and submitted at a given time** — the answer to a Claude Code session that stops at its 5h token limit overnight. A `⏱` button sits at the right of the Terminal tab bar (outside the scrolling `.tabs` strip, so a long tab list scrolls *under* it — the same `flex:1 1 auto` + fixed-sibling split as the desktop taskbar), badged with the **active terminal's** pending count; it opens a panel listing this user's entries (the active terminal's first, others tagged with their tab name) plus a form: message, `datetime-local`, and `+30m / +1h / +5h` quick-fill. The client sends an **epoch** (`at`), so the server does no timezone parsing. A **Send now** button sits beside Schedule and posts `at = now`: it takes the same path as any scheduled message — typed in **by the server** — so it reaches the right session even when that tab is not the one on screen, and it is listed like any other entry. For that to mean anything, `POST /schedules` **fires an already-due entry in the request itself** rather than leaving it for the sweeper: `SCHED_TICK` is 15s, and a button labelled "now" that does nothing for fifteen seconds reads as broken. Future entries are untouched by that path, and a delivery failure is recorded on the entry (`status: failed`) which the client re-reads immediately — so a Send-now into a dead terminal says so instead of falsely reporting success.

**The timer is server-side** — a client `setTimeout` dies with the tab, the device sleeping, or the deploy reload, i.e. exactly the unattended case. A sweeper thread (`_schedule_loop`, `SCHED_TICK` 15s, started next to `_reaper_loop`) fires due entries via **`_inject_terminal`**, which needs no new mechanism: `vibetop-session`'s Unix socket is a raw byte stream whose every received byte is written into the PTY master, so it connects to `/tmp/vibetop-session-<user>-<N>.sock`, sends the text, and — **after an `INJECT_ENTER_GAP` (0.3s) beat — sends `b"\r"` as its own separate write** (**`\r`** — the attach client clears `ICRNL`). The Enter must **never be glued onto the text**: one write reaches the foreground app as one stdin read, and a paste-detecting TUI (Claude Code — the flagship target) treats a rapid multi-char chunk as a *paste*, turning the `\r` into a composer newline instead of a submit, so the message sits at the prompt unexecuted; bash survives either shape (readline is per-byte), which is exactly why bash-only verification missed it (guarded by `test_inject_sends_the_enter_as_its_own_later_keypress`). It then **drains and discards for `INJECT_DRAIN` (0.75s) before closing, which is load-bearing**: the daemon pushes its whole replay ring at every new client, and closing with that unread makes the daemon's *own* `recv()` fail (ECONNRESET) so it hits `if not data: remove_client(fd)` **before** writing our bytes to the PTY — the message vanishes while the sweeper still reports `sent`. (Verified on a live terminal, and guarded by `test_inject_survives_the_replay_the_daemon_queues_on_connect`, whose fake server queues ~600 KB like a warm ring. Do not "simplify" the drain away.) It **refuses a stopped terminal** rather than cold-starting one: a fresh bash has none of the session the message was for. The exception is a terminal **waiting to be restored** after a reboot: its session is coming back, so it is started and the message waits until the restored command is in (§"Restore after a reboot"). A late entry still fires for up to `SCHED_LATE_GRACE` (2h) so a manager restart doesn't drop it; past that it's marked `missed`. The idle reaper skips reaping a user's **terminals** while they hold a pending schedule.

**Repeat makes it a loop.** One toggle in the panel's action row, beside Schedule (a stroked SVG on `currentColor`, not an emoji — see `docs/design-decisions.md`). It reveals two rows, so a loop is the three values it actually has: **start · every · until**. The date field never changes meaning — it is when the message fires, called `at` for a one-shot and `start` for a loop's first run — which is why toggling Repeat stashes nothing (it used to swap that field between `at` and `until` with two parked values; the start row retired all of it). `every` is a `<select>` (1 min … 1 day, default 1h) and `until` a date and a time of its own. (Each moment is a `type=date` and a `type=time` field behind one `.value`, see `dateTime()`; with a mouse the time has our own panel.) **Both date rows default to now.** Turning Repeat on leaves `start` where the panel seeds it on open and seeds `until` to the same minute, so the first run goes out on the next sweeper tick and the end time is dialled with the quick row (arm `until`, tap `+5h`). Each default was briefly something cleverer — `start` pushed one interval out (a loop is usually turned on while rate-limited, so firing at once burns a run) and `until` a day out — and both were wrong for the same reason: with the rows on screen, a value nobody picked and nobody can predict is worse than one that costs a tap to change. A time already typed into either row survives a toggle; only an empty or stale one is re-seeded.

**The quick row serves BOTH fields, and says which.** `Now · +/− · 1m/5m/30m/1h/5h` moves the row whose label is **lit** — any of the three. Every label carries a `▸` caret in loop mode — one caret alone reads as decoration, two read as a choice, which is the whole discoverability story for a new user. The caret is space-reserved (`visibility`, not `display`) and the label column is a fixed 48px, so turning Repeat on never shifts the labels or resizes the date field beside them; the caret and the lit colour appear only in loop mode, since with one row there is no choice to advertise. `until` is lit by default, and focusing the `every` picker (or clicking its label) moves the aim to the cadence. The labels are real `<label for>` so the association is native, but their click is **cancelled** and focus moved in JS — a label forwards its click to its control, and Chromium opens the date picker on a click in a `datetime-local`, so aiming the row would otherwise throw a calendar over the panel every time. `focus()` alone opens no picker, and focus is what arms a row, so the lit label and the focused control can never disagree. Clicking the field itself still opens it. `Now` **disables** rather than hides while the cadence is armed — an interval has no "now", and hiding it would reflow the row you are aiming at. Nudging the cadence inserts an ad-hoc option for the exact value (`5h 30m`) and prunes the previous one, so walking it with the buttons cannot grow a junk entry per tap.

This is the third shape of that row and the first correct one. It shipped re-pointed at the interval whenever Repeat was on, with no on-screen tell, and the buttons stopped being predictable — you could not know what a tap would move without first recalling the mode. The fix is not "pick one target" (that was the second shape, which gave up the reuse) but **"say which target"**: the two words `every` and `until` already existed as labels, so making them the switch costs no width — and at 320px the quick row is already exactly full, with its buttons shrunk to 28px, so a target label *inside* the row was never an option. The interval also owns a `<select>`, which reaches cadences the additive row never did conveniently (2h, 12h, a day); editing an entry whose cadence predates that picker inserts an option for its exact value rather than snapping a running loop to the nearest listed one.

The client posts `{at, every, until}` straight from the three rows. The server always took these as three independent values (validating `until >= at` and capping total runs), so exposing the start was a front-end change only.

Server-side a loop is **ONE registry entry the sweeper re-arms**, not N queued messages: on firing it stays `pending` with `at` moved to the next slot and `runs` incremented, so it counts once against the pending cap, holds the idle reaper off its terminal for its whole life, and is cancelled with one `×`. `_sched_next_slot` steps the **`at + k·every` grid** rather than adding to the wall clock: a pass that runs 7s late still re-arms on the original minute, and — the reason it matters — a two-day suspend collapses to the next *future* slot in one step instead of machine-gunning the shell with 576 owed messages (a slot older than `SCHED_LATE_GRACE` is skipped, not fired). A **failed** injection does not end a loop, unlike a one-shot: the terminal may simply be stopped now and back before the next slot. The loop finishes when the next slot passes `until`, taking its last run's outcome as its status. `_sched_every()` sanitises the stored interval on **every read**, because the re-arm is `at + every`: a corrupt or hand-edited `0` would make the entry due again every single tick — a message typed into someone's PTY every 15s. Creation also bounds the whole loop, not just its cadence (`SCHED_MIN_INTERVAL` 60s, `SCHED_MAX_RUNS` 500) — "every 1m for 30 days" is 43 200 messages, which is a mistake rather than a plan.

**Or it waits for the usage limit.** While the terminal runs Claude, Codex or Antigravity the form has one more line, `When Claude's limit resets 17:20` (`GET /api/terminals/limit?term=N`). It replaces the time: the message, whatever it says, goes out one minute after that reset. With Repeat it goes out after **every** reset until the end time, and there is no interval to pick. The entry carries `limit: claude|codex|agy`, and `services/limits.py` moves its `at` with the readings the usage bars use: the window that is used up decides (the weekly one too), else the five-hour one. Between the reset and the send the time stands still, because another terminal may already have opened the next window. After a send the next reset is unknown until a reading names it, so `at` is five hours on for the moment. `until` has a quarter of an hour of slack, since every round starts a little later. The message goes out whether or not the agent continued by itself. It is not typed into a bare shell or into a question (text and Enter would pick an answer); Claude's own limit menu is closed with Esc first. Claude's reading is the operator's, so others are not offered it. Tests: `server/tests/test_answers.py`, `tests/e2e/limit-schedule.py`, `tests/ios-sim/ios.py limit`.

**Cancelling a loop that has already fired KEEPS it**, as `stopped`, rather than deleting it: those runs happened — messages were typed into a terminal — and erasing the only record of that on a Cancel click loses history the user may need ("which of the eight went out before I killed it?"). `runs > 0` is the whole test, so a one-shot (always cancelled before it fires) and a loop that never reached its first slot are still plain deletes. The × on a row that is *already* history stays a delete too — there it means "clear this line", and it is the only way to tidy the list. A `stopped` entry renders in the muted `done` style, not the red failure one, ages out of the panel on `SCHED_KEEP_DONE` like any history, and stops holding the idle reaper off the user's terminals.

State is one **root-owned `0600`** registry at `/var/lib/vibetop/schedules.json` (`{user:[{id,term,text,at,status,fired,error,every,until,runs[,limit]}]}`), guarded by `_schedules_lock`; `_var_lib_dir()` also forces that directory to `0700 root:root`. **This ownership is load-bearing, not tidiness:** the sweeper is root and writes into whichever user's PTY an entry names, so a tenant-writable registry would be code execution as another user — hence `_write_schedules` passes `owner="root"` to `_atomic_write` (whose default chowns to the *request* user, right for per-user home state, wrong here), and the owner always comes from the session, never a body field. Validation: `term` 1..`MAX_INSTANCE`, text a single non-empty line ≤2000 chars (**any C0 control rejected** — we append the Enter, and `\r`/`\n` would let one entry chain commands), `at` between +20s and +30d, ≤20 pending per user; for a loop, `every` ≥60s, `until` ≥ `at` and within the same horizon, and ≤500 total runs. The list shows **seven entries plus a sliver of the eighth, then scrolls** — the cap is computed in JS from the heights of the rows actually rendered, not as a pixel constant, because a row is one line or two depending on whether it carries a note (`until 9/6 17:33 · 2 sent`), so any fixed height would show six of one kind and four of the other. The peek IS the overflow cue and is deliberately not left to the scrollbar: this list gets an overlay scrollbar, invisible at rest, so a cut exactly on the sixth row makes forty queued messages look like six. The sliver is 20px clamped to half the next row's height — so against a short one-line row it lands at ~15px, which is what makes it read as “seven and a half” rather than eight. It is a ceiling, not a floor: flex still shrinks the list further on a short viewport (five rows at 600px), which is what keeps the compose form and Schedule button above the fold. Without it a full queue grew the panel to 840px of a 900px screen before scrolling engaged. **A tap in the terminal dismisses it too.** The click-away handler lives on this document, which never sees a click inside an iframe — and the terminal iframe is nearly the whole window, so "click away to dismiss" was true everywhere except the one place you actually click. Each same-origin `/tN/` frame gets the same `pointerdown` handler, re-attached on every `load` because ttyd replaces the document when it reconnects. Same class of bug as the desktop's Start menu (`docs/design-decisions.md`). The list **rides the existing 2.5s `/api/terminals/status` poll** (folded in as `schedules`) rather than adding a second client loop. Tested in `server/tests/test_api_schedule.py` (incl. a real AF_UNIX socket asserting the exact `b"continue\r"` bytes); rationale + rejected alternatives in `docs/design-decisions.md`.

## URL forwarding (terminal/files → browser)

Clicking a URL in a terminal (Cmd+click / Ctrl+click) or using the "Open in Browser" action in Files opens it in the embedded Chromium. Implementation:
- nginx `sub_filter` injects a `window.open` override into terminal pages
- The override intercepts xterm.js's link handler (which calls `window.open()` then sets `.location.href`) and returns a proxy object
- The proxy sends the URL to `POST /api/browser/open`, which starts the xpra display if needed, waits for its main Chromium window, then runs `chromium <url>` on that display. The wait keeps a cold-start URL from racing Chromium's profile lock.
- The manager passes `DBUS_SESSION_BUS_ADDRESS` and `--user-data-dir` matching the xpra profile so the URL opens in the correct Chromium instance
- A `postMessage` to the parent desktop auto-switches to the Browser tab
- Files' "Open in Browser" verb serves raw files to Chromium via the `/fileview/` nginx location (alias to `~`)

**Server-side "open a browser" (CLI/OAuth logins, e.g. Claude Code).** The click path above needs the front-end; a CLI that shells out to `xdg-open`/`$BROWSER` (an OAuth login) has no front-end. So every terminal exports **`BROWSER=/usr/local/bin/xdg-open`** (a shim, `apps/everyday/terminal/xdg-open-shim.sh`, installed by `server/install.sh` ahead of `/usr/bin` on PATH) plus **`VIBETOP_SESSION`** (a long-lived per-user session token, `_sign_session(user, BROWSER_TOKEN_TTL)`) and `VIBETOP_MGR_PORT` (`_user_terminal_setenvs`). The shim POSTs the URL to the manager's `POST /api/browser/open` on loopback with `Cookie: vt_session=$VIBETOP_SESSION`, so the manager resolves the **right user** from the cookie (loopback TCP can't carry peer creds) and opens it in **that user's** Browser (starting their xpra display if needed). Outside a vibetop terminal (no `VIBETOP_SESSION`) the shim `exec`s the real `/usr/bin/xdg-open`, so system behaviour is unchanged; a non-http(s) target also defers. OAuth URLs pass `_valid_browser_url` because the URL is double-quoted in the `su -c` string, so only quote-breaking chars (`"` `` ` `` `$` `(` `)` `\`) are rejected — `&`/`?`/`=` are fine. There's **no auto-switch** to the Browser app (server-side, no front-end), so the shim prints "switch to Browser to continue" and falls back to printing the URL if the manager is unreachable. Env only lands on **new** terminals (open a fresh one after a deploy).

## Temporary connection timing profiling

`terminal-profile.js` is disabled by default. A script URL with `until=<epoch-ms>`
activates a window of at most 26 hours. It records timing and state only, never
terminal text or keystrokes, and changes no connection or resize behavior.
`tools/terminal-profile-monitor.py --user USER --output DIRECTORY --seconds 86400`
follows the manager log, including rotations, and writes private `events.jsonl`,
`summary.json` and `report.md`. Reports update each minute and finalize when the
collector stops. Preserve the expiry parameter during a targeted profile deploy;
a normal installer deploy removes the activation and leaves profiling disabled.
Clientlog is rate limited, so the report states possible omissions. The collector
runs as the monitored user and should be started as a bounded systemd service.

## HTTPS connection fallback

A terminal whose WebSocket cannot open within eight seconds automatically uses
ordinary same-origin HTTPS requests. Healthy WebSockets continue normally. The
choice is remembered for ten minutes in the tab's session storage, so additional
terminals and reloads do not repeat the failing handshake. Existing shells are
preserved; only their client transport changes.

`terminal-http.js` is injected before the connection guard. The manager's
`POST /api/terminal-transport` requires a valid user session and passes the usual
CSRF gate. The backend resolves the user's allocated terminal port itself; clients
cannot choose an upstream address. Output stays in bounded memory until acknowledged,
and sequenced input retries are deduplicated. Relays expire after 90 seconds
without requests, with a maximum of 16 per user and 128 globally.

### HTTPS fallback latency

The fallback streams newline-delimited output over authenticated POST responses,
with proxy buffering disabled. Responses renew every ten seconds; received output
is acknowledged separately, so a broken stream can replay unacknowledged frames.
Older clients retain the long-poll operation. Servers advertise streaming support
when opening the relay, allowing the new client to work with an older backend.
Queued input frames are combined while an earlier input request is pending;
auth, resize and flow-control frames retain their order and frame boundaries.
Sequence numbers belong to transmitted batches and are reused on retries.
