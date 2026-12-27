# Tests

> Every tier, from `./run-tests.sh` to the e2e VM and the install matrix.
> The binding QA scope is `docs/qa-charter.md`.
> For a full real-phone release pass, use [the mobile functional test plan](mobile-functional-test-plan.md); mobile WebKit automation alone is not its sign-off lane.


> **QA scope is TWO pillars — read `docs/qa-charter.md` before any QA / review /
> e2e pass.** Correctness is necessary but NOT sufficient: every review also
> evaluates **experience** — ease of use, discoverability, feedback, consistency,
> error states, mobile ergonomics, visual polish, accessibility — from the
> perspective of a *very picky, experienced user*. A review that reports only
> correctness findings is incomplete. Automated tests + a real-app walkthrough
> (desktop **and** mobile WebKit, via the host-safe VM — `tests/e2e/`) both apply.

## The rule: every feature gets a unit test

**Standing instruction (user, 2026-09-13): 针对所有功能都要设计单元测试 — every
feature is to have unit tests.** Not "the risky ones", not "when convenient".

This is not bureaucracy, it is the lesson of the three-day two-click bug
(`docs/design-decisions.md`, 2026-09-13). Three fixes shipped on plausible
theories, each verified green by e2e runs here, each followed by "还是不行". What
finally held was a **hermetic unit test**: feed `xpra-patches.js` a
`focused:false` message and assert it keeps its hands off the keyboard. No VM,
no xpra, no browser. Meanwhile the e2e spec written for the same bug passed
against the *unfixed* build — a green that could not go red.

So, in order of preference:

1. **A unit test on the real source.** Two harnesses already exist, use them:
   - *Extracted module* (`shell/appreg.js`, `apps/everyday/files/filesx-core.js`,
     `shell/coach.js`, …) — `require()` it and assert the contract. When a page's
     logic is worth testing, **extract it into a `.js` beside the page** rather
     than leaving it inline; the page then loads it with a `<script src>`.
   - *vm sandbox on the shipped file* (`apps/everyday/browser/xpra-patches.test.js`)
     — load the REAL file into a `vm` sandbox with
     the few DOM/host APIs it touches stubbed, and drive the handlers it installs.
     Prefer this to re-implementing the logic in the test, which keeps passing
     after the shipped code drifts.
2. **Then** an e2e spec, for what only a real browser can show.

**A test that cannot fail on the broken build guards nothing.** Before adding
one, run it against the unfixed code and watch it go red; if it does not, the
test is wrong (see the cross-app-focus spec's own header for a worked example).

Coverage today is uneven — `apps/everyday/{imageview,notes,upload,video,x11launcher}`,
`apps/games/{circuit,game2048,minesweeper,solitaire}` and
`apps/{system,utilities}/*` frontends have no JS unit test yet. New work in any
of them ships with one; existing gaps are closed as each is touched.

**One command — `./run-tests.sh`** runs the whole hermetic regression suite (no
root/systemd/nginx/Docker; external processes are stubbed): the two Python roots
(`server/tests/` + `apps/utilities/claude-usage/tests/`) and every JS unit (`node --test`).
`--strict` fails if a runner or its test dependencies are missing. The default
reports skipped coverage and still runs available suites. `--live` additionally
runs the live-host smoke test (below). It's a **dev-only
tool** — no installer runs it and it deploys nothing; CI (`.github/workflows/
tests.yml`) and the pre-commit hook both call it, so the suites can't drift.

```bash
./run-tests.sh                 # all available hermetic tiers
./run-tests.sh --strict        # require every hermetic tier (CI + pre-commit)
./run-tests.sh --live          # + tools/smoke-test.sh against 127.0.0.1
./run-tests.sh --live --base http://z20.local
# The per-user file fence, which does nothing unless the tests are root (CI does this too)
sudo env PYTHONDONTWRITEBYTECODE=1 python3 -m pytest -q -p no:cacheprovider server/tests/test_user_files.py
```

The tiers (each independently runnable, ~5s total):
- **Endpoint contracts** (`server/tests/test_api_*.py`) — a hermetic in-process
  HTTP harness (`conftest.py`'s `client` fixture boots `mgr.Handler` on an
  ephemeral socket with a tmp HOME + stubbed systemctl/su/git/wmctrl/libreoffice)
  asserts every `/api/*` endpoint's request→response **and** on-disk side effect:
  notes, files-tabs, desktop registry, upload, terminals, office (JWT/HMAC),
  browser/x11, claude usage+stats, update (all git branches), reset, CSRF, SSE.
- **Static/integrity** (`test_static.py`) — `py_compile` every `.py`, `bash -n` +
  `shellcheck -S error` every `.sh`, the `@PLACEHOLDER@`-stamping invariant, sw.js
  PRECACHE-source existence, and HTML asset-ref resolution.
- **Browser dependencies and runtime** (`test_browser_runtime.py`) — execute the
  shipped installer's dependency/picker block and the complete browser loop in
  an isolated filesystem. Cover Firefox-only hosts, snap and distro binaries,
  disabled dependencies, package failures, dry runs, profile paths with spaces,
  crash restarts, and mobile-to-desktop reshaping. Test the live window probe
  against empty displays, another user's Chromium, renderer-only processes,
  wrong profiles, X authorization failures, and snap's separate scope/HOME.
  Execute the smoke script with HTTP 200 plus failed Browser health and require
  a nonzero result; the authenticated cookie selects the user being checked.
- **claude-usage proxy** (`apps/utilities/claude-usage/tests/`) — header capture (`_record`),
  fail-open relay, atomic write; importlib-loads the hyphenated proxy.
- **JavaScript** (`node --test`) — service-worker routing (`sw.test.js`), tab-set
  reconcile (`tab-sync.test.js`), coach-tip state machine (`coach.test.js`), the
  terminal-kbd key-byte map (`terminal-kbd.test.js`), window-mode geometry
  (`winmgr.test.js` — clamp/resize/cascade/snap/`tileGrid`), and a syntax guard that
  `vm.Script`-compiles every injected/deployed script (`js-syntax.test.js`).

  The RTS game's suites (rules, balance, the generated test matrix, its
  Playwright player contracts) moved with the game to the `rts-war` project;
  vibetop's hermetic suite runs with no game present.

**Live-host smoke test** — `tools/smoke-test.sh` is the ONE tier needing the
running stack; it turns the Health-check curls below into asserting checks with a
pass/fail summary + non-zero exit (systemd units active, `/`/`/tN/`/`/browser/`/
`/files.html` 200, `/api/ping`, SSE `retry:`, OnlyOffice). Run it post-deploy; **not**
in CI. `--no-office` / `--base URL` / `--cookie` / `--user`.

Local Browser smoke checks also run `tools/browser-health.py`: require a main
Chromium process descended from the probed user's Browser unit, the expected
persistent profile, and a visible, nonzero-size managed Chromium window on its X display.
Allow up to 30 seconds for a cold launch. An HTTP 200 or another user's Chromium
cannot satisfy this check. Remote HTTP probes explicitly skip the local window
check; run smoke on the target host to verify it. The full install matrix uses
the same window probe and seeds Firefox on Ubuntu before installing vibetop.

> **Run it with `sudo`.** On a multi-user host every surface is behind
> `auth_request`, so an unauthenticated probe gets 302/401 and *every* check fails
> on a perfectly healthy host. The script detects the gate (unauthenticated `GET /`
> redirects), mints a real `vt_session` via `tools/mint-session-cookie.py` — which
> needs root to read `/etc/vibetop/session.secret` — and **validates it against
> `/api/authcheck` before trusting it**. That validation is not optional paranoia:
> `_session_secret()` falls back to an *ephemeral in-memory key* when it can't read
> the secret file, so a non-root mint returns a well-formed, correctly-prefixed
> token signed with the wrong key (see `docs/design-decisions.md`). With no valid
> cookie the surface/API checks are **skipped** and the script exits **2 =
> INCONCLUSIVE** — never 0, so a deploy gate can't read "couldn't test" as "fine".
> The shared `vibetop-{browser-xpra,x11-xpra}` units are the **legacy
> single-user** services: on a gated host they're reported SKIP (per-user transient
> units replace them, and with nobody signed in zero of those running is also
> correct) — the authenticated HTTP probes are the real per-user health check,
> since they cold-start the service and then assert it serves. **Side effect:**
> because they cold-start, running the script starts the probe user's terminal /
> Browser / X11 if they're down — it is not read-only on a live host.

**Python** — unit/smoke tests for the manager's security-critical and pure logic
live in `server/tests/` (pytest). They run without root or any of the systemd/
nginx/Docker stack — `conftest.py`'s `mgr` fixture presents the whole
`server/manager/` package as one object. Reading `mgr.NAME` finds it in whichever
module has it; `monkeypatch.setattr(mgr, "NAME", …)` replaces it in every module
that imported it, so a stub reaches all of its callers:

```bash
cd server && python3 -m pytest tests/ -q                              # all Python tests
cd server && python3 -m pytest tests/test_auth.py -q                  # one file
cd server && python3 -m pytest tests/test_auth.py::test_session_tamper_rejected -q   # one test
cd server && python3 -m pytest tests/ -q -k tamper                    # by name substring
```

Coverage targets the things where a silent regression is dangerous: the
shell-injection guard (`_valid_browser_url`), path-traversal guard
(`_resolve_under_home`/`OFFICE_RE`), hand-rolled JWT/HMAC (`_jwt_*`,
`_onlyoffice_sig`, incl. an `alg:none` forgery test), the streaming multipart
parser, upload-name sanitization, atomic writes, the **cross-instance desktop
state machine** (`test_desktop.py` — `_desktop_union`/`_desktop_prune_targets`/
`_desktop_cap` TTL + close-target math), the **`/api/ping` + `/api/metrics`**
counters (`test_metrics.py` boots the server in-thread over a real socket), the
**ring-buffer replay sanitization** (`test_claude_session.py` —
`strip_terminal_queries` drops stale DA/CPR/color/mode *probes* from a reconnect
replay so they aren't re-answered into the prompt, while preserving real screen
state), the `system_status` collector, and the **Claude-usage settings surgery**
(`test_claude_usage.py` — `_set_claude_usage_env` preserves the user's other
settings and only removes *our* `ANTHROPIC_BASE_URL` on disable; the toggle never
runs `--now` on disable so a pinned session's proxy isn't stopped), and the
**service-discovery parser** (`test_service_discovery.py` — `parse_ss` non-loopback
extraction, `classify` port/proc denylists, and `_effective_proc` unmasking a
daemon that listens under a generic `python3`), and the **auth/session/PAM gate**
(`test_auth.py` — `_sign_session`/`_verify_session` round-trip + tamper/expiry/junk/
bad-username-claim rejection, `/api/login` cookie issuance incl. `Secure`-on-https and
lockout, and `/api/authcheck` 401-without-cookie / 200-with-`X-Vibetop-User`; PAM is
stubbed at the `_authenticate` seam), the **per-user X11 D-Bus + terminal-bus wiring**
(`test_api_browser_x.py` — `_is_snap_launch` detection, a GNOME `x/launch` uses the
private activation-free bus while a snap keeps the real bus; `test_auth.py` — the
terminal env points `DBUS_SESSION_BUS_ADDRESS` at the private bus, real-bus fallback),
the **stale-port self-heal** (`test_multiuser.py` — an `active` xpra unit on the
wrong port is stopped + recreated, a healthy one on the right port is reused), and the
**XML-config integrity** (`test_static.py` — every busconfig-style `.conf` is well-formed,
and the private-bus template renders to valid dbus XML with `<listen>`/`<type>` and no
`<servicedir>` — the two bugs that once made the private bus silently dead). Prefer
adding a test here when touching any. **Real-stack regression guards** (browser/X11,
run in the host-safe VM — `tests/e2e/`): `surface-health.spec.js` (every per-user app
serves 200, the 502 class), `x11-lifecycle.spec.js` (GUI-app launch is fast; closing
the launcher closes its apps), and `layout.spec.js` (every static page at 320/390/430
and in a squat window: nothing outside the viewport whose nearest scrollable ancestor
is *nothing* — the class that produced the Token Stats label running off the page and
Upload's invisible file input dragging a scrollbar behind it).

**JavaScript** — the fragile front-end logic that kept regressing is now DOM-free
and unit-tested with node's built-in runner (no deps):

```bash
node --test shell/*.test.js shared/*.test.js apps/everyday/terminal/lib/*.test.js  # all JS units
node --test shell/coach.test.js                      # one file
```

The isolated session-expiry browser regression needs the existing Playwright
dependencies/browsers in `tests/e2e`, but no running host, VM, or credentials:
`node --test tests/e2e/auth-expiry.test.js`. It serves the real shell and service
worker locally, simulates Access with a cross-origin login redirect, and checks
desktop Chromium + iPhone WebKit: expiry during use, a cached cold load, an
actionable/focused prompt, top-level sign-in, and return to the desktop. The
guard's wake/reconnect/timeout/error decisions also run in the hermetic tier
(`shell/auth-guard.test.js`).

**Pass FILES, not directories.** `node --test landing/` worked on older Node but
on Node ≥ 22 the directory argument is resolved as a *module* and the run fails
with `Cannot find module …/landing` — which looks like a test failure. `run-tests.sh`
is unaffected (it discovers `*.test.js` itself), so trust it over an ad-hoc invocation.

**The two heavyweight tiers** — neither runs in CI or `run-tests.sh`; both boot
real VMs, so reach for them deliberately (minutes to an hour, not seconds):

```bash
tests/e2e/run-vm.sh                              # real-app click-through in a KVM VM
tests/e2e/run-vm.sh --keep                       # leave the VM up to poke at it
tests/e2e/run-vm.sh -- --project=mobile-webkit   # one Playwright project (iOS fidelity)
VIBETOP_MATRIX_FULL=1 tests/matrix/run.sh        # install matrix, all supported distros
VIBETOP_MATRIX_FULL=1 tests/matrix/run.sh ubuntu-24.04 rocky-9   # selected rows
VIBETOP_MATRIX_FULL=1 tests/matrix/run.sh --all -j3              # 3 rows at a time (~8GB RAM each)
```

### The fast lane: shell-only specs against the live host (~1-2 min, no VM)

The VM is for anything that touches a real per-user app. **Shell-only** specs — the
desktop UI itself, window mode, the taskbar — need none of it and run straight at
the installed host in a minute or two, which is what makes them worth running while
you work rather than at the end:

```bash
C=$(sudo python3 tools/mint-session-cookie.py junjie --value-only)   # ~131 chars
cd tests/e2e && VIBETOP_BASE_URL=http://127.0.0.1 VIBETOP_E2E_COOKIE="$C" \
  npx playwright test tests/window-mode.spec.js --project=ipad-pro-11-landscape --retries=0
```

Three things bite here:
- **`VIBETOP_BASE_URL` defaults to `http://localhost:8080`.** Omit it and every test
  fails in setup waiting for `#start-btn`, which looks exactly like a broken shell.
- **Do not wrap the minter in `bash -lc`** — the login MOTD lands in the cookie and
  the manager answers 400. A good token is ~131 characters.
- **Never drive the Browser/xpra app this way.** It leaves the shared `:99` canvas
  stale for whoever is using the host. Shell-only means shell-only.

They test the DEPLOYED tree, so deploy before you trust a green run — and only one
Playwright run at a time against a host, or they fight over the session.

**e2e is not in CI.** `.github/workflows/tests.yml` runs the hermetic tiers only, so
nothing runs these unless a human does. That is how v1.19.201/.202 shipped two
window-mode regressions that failed on every viewport (see design-decisions, "The
tiled seam belonged to whoever was on top"). If you change the shell, run the lane.

Two rules that are not preferences:
- **`tests/e2e/run.sh` is the container path — do NOT use it.** It runs systemd as
  PID 1 in a `--privileged` container sharing the host kernel; it once forced a
  reboot of `z20`. `run-vm.sh` (its own kernel) is the host-safe default.
- **Always run the matrix with `VIBETOP_MATRIX_FULL=1`.** The lean default skips
  the browser/xpra + OnlyOffice stack — i.e. the heavy, most breakage-prone half —
  so a green lean run proves much less than it looks like it does.

`apps/everyday/terminal/lib/tab-sync.js` is the pure tab-set reconcile/`nextAvailable` math
lifted out of `terminals.html` (which loads it via `<script src>`, content-hash
cache-busted by `install.sh` like `terminal-kbd.js`) — its tests pin the
open/close/poll-lag race cases behind the v1.9.x churn. `shell/sw.test.js`
parses the **live** `BYPASS` regex + `PRECACHE` out of `sw.js` (so it tracks the
real source, no drift) and asserts every path classifies correctly: bypass vs.
cacheable-shell-nav vs. network-only-nav vs. SWR sub-resource.

A focused **security review** of the manager's auth paths (no vulns found — the
trust model is the takeaway) is in `docs/security-review.md`.

**CI + pre-commit** — `.github/workflows/tests.yml` runs `./run-tests.sh` on every
push/PR (no services/root: the Python tests load the manager/proxy in-process with
external processes stubbed; the JS tests are dep-free; shellcheck is installed for
the static tier). A versioned pre-commit hook (`.githooks/pre-commit`) runs the
**same** `./run-tests.sh` locally — enable it once per clone:

```bash
git config core.hooksPath .githooks      # then commits run ./run-tests.sh
```

Bypass a single commit with `git commit --no-verify` or `SKIP_TESTS=1 git commit`;
each runner self-skips if its tool isn't installed.


> **Nothing is built.** `run-tests.sh` runs no generator of any kind. (The RTS
> game, which used to carry its own load-order gate, simulation-identity gate and
> test matrix here, is now the separate `rts-war` project.)

## A real iPhone Safari (`tests/ios-sim/`)

Touches, the soft keyboard, iOS's own menus and the installed (Home Screen) app exist in no
Playwright browser. `tests/ios-sim/ios.py` drives the iOS Simulator of a Mac over ssh, any
iPhone model: `start`, then `check` (keyboard, long-press, paste; one minute) or `sweep`
(every app, both ways of running, both orientations). Run `check` before releasing anything
that touches focus, touch or the keyboard. See its `README.md`.

## Mobile key-bar / prompt-occlusion repro (`tests/kbd/keybar-occlusion.mjs`)

Not part of `./run-tests.sh` — it needs a **live host** and a session cookie. It
rebuilds the geometry measured off a real iPhone (terminal frame `0..574`,
`#sys-keybar` `521..571`, keyboard from `638`), drives a **throwaway** terminal
(t41, never one of the user's) through it in Playwright WebKit, and asserts the
active line clears the bar *and stays clear through TUI repaints* — the exact
thing that regressed repeatedly.

```bash
VT_COOKIE=$(sudo tools/mint-session-cookie.py junjie) node tests/kbd/keybar-occlusion.mjs
curl -X POST -H "Cookie: vt_session=$VT_COOKIE" http://127.0.0.1/api/terminals/41/stop
```

It injects `apps/everyday/terminal/terminal-kbd.js` from the **working tree** via `page.route`,
so you can iterate without deploying. Drop that route to watch it fail the way the
bug did.


For the terminal's fit invariant (the grid always matches its frame, including
after a connection gap), run `tests/e2e/terminal-fit.py --engine webkit` and
`--engine chromium` (`--executable PATH` if Playwright cannot find its browser).
It starts a private `vibetop-termweb` on a spare port with the same injected scripts as prod
and stops and restarts it under a live page, so it touches no vibetop session.

For the terminal's split conversation redraw regression, run
`tests/e2e/terminal-history-redraw.py --chromium PATH --webkit PATH` using the
Playwright Python environment and installed browser executables. It serves the
actual authenticated local terminal page but intercepts every WebSocket and clientlog
request, so the user's PTY and diagnostic records are untouched. The test checks
identical visible pixels while replay is incomplete, repeated heading collisions,
navigation precedence, and bounded stale-screen removal. `--source PATH
--expect-broken` exercises a previous deployed helper as a negative control.
