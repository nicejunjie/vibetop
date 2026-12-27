# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

**This file is the index, not the manual.** It stays short on purpose: what the
project is, the rules that bind every change, and where the detail lives. The
exhaustive per-area detail was split into `docs/` — jump there by task, don't
re-derive it here, and put new detail in the area doc rather than growing this file.

## Where to look

| Task | Read |
|---|---|
| Deploy / install / uninstall, prod `/opt/vibetop` layout, installer conventions | `docs/deploy.md` |
| Start or publish a release from a shared host | `tools/new-worktree.sh NAME`, then `tools/publish-worktree.sh` from that worktree; see `docs/open-work.md` |
| Run or add tests (`./run-tests.sh`, tiers, e2e VM, install matrix); full mobile release pass | `docs/testing.md`, `docs/mobile-functional-test-plan.md` |
| A host is misbehaving | `sudo ./tools/doctor.sh` first, then `docs/operations.md` |
| Desktop shell: Start menu, taskbar, window mode, heartbeat, PWA/sw, mobile | `docs/desktop.md` |
| Terminal stack (vibetop-termweb + vibetop-session), scheduled messages, URL forwarding | `docs/terminal.md` |
| Browser (xpra/Chromium) + X11 Launcher | `docs/browser.md` |
| Files, Notes, Upload, Update, Config, Claude-usage, Token Stats, Services, Tunnel | `docs/apps.md` |
| Multi-user / identity (`APP_USER` vs `OPERATOR` vs the request user) | `docs/multi-user.md` |
| Files app internals (the native engine, the file agent, the security invariant) | `docs/files-native.md` |
| **RTS game (Iron Frontier)** — not in this repo | It is its own project, **`~/vibe-coding/rts-war`** (prod `/opt/vibetop/rts-war`), linked as an **optional sibling checkout**: `shell/install.sh` deploys it to `/rts.html` + `/rts/**` when the sibling exists (`RTS_WAR_DIR` overrides the path) and the Start menu hides its row when `/rts.html` is absent (`appreg.js` `probeOptionalApps`). Its code, tests, roadmap and art docs live there |
| Non-obvious traps that bite on real hosts | `docs/gotchas.md` |
| Planned-but-not-started work (verdict + ordered steps, one file per effort) | `docs/plans/` |
| **Why** something odd is the way it is (Symptom→Cause→Fix→Rejected) | `docs/design-decisions.md` |
| **QA / review / e2e — binding scope** (correctness *and* experience) | `docs/qa-charter.md` |
| Security review of the manager's auth paths + trust model | `docs/security-review.md` |
| Full-codebase audit (2026-09) + what was fixed, and the one thing deliberately not | `docs/code-audit-2026-09.md` |
| Network topology options · dual-homed host · tunnel setup | `docs/single-port-options.md` · `docs/dual-homed-network.md` · `tunnel/README.md` |
| End-to-end / real-app testing (host-safe KVM VM, Playwright) | `tests/e2e/README.md` |
| Anything about touch, focus or the keyboard on an iPhone (real Safari in a simulator) | `tests/ios-sim/README.md` |

**Whenever you solve a new non-obvious problem** (surprising bug, external-tool
workaround, a design fork with a rejected alternative), add an entry to
`docs/design-decisions.md`, then run `python3 tools/gen-dd-toc.py` to refresh its
index (a test fails if you forget). Read it before re-litigating a design that
looks odd — it is 200+ entries, so start from the **Contents** list at the top
rather than scrolling.

## Overview

Six sub-projects deliver a unified "mini-OS" desktop experience on the host (reference host `z20`, reachable on the LAN as `http://z20.local`), exposed publicly at `https://service.example.com/` via Cloudflare Tunnel with Access auth. The root page (`/`) is a desktop-like UI launchable from a Start menu.

> **Don't write the LAN IP down.** It is a DHCP lease (`192.168.68.0/22` today, not the `192.168.1.x` these docs claimed until 2026-09-22) and every copy of it rots silently. Use `z20.local`, or ask the host with `ip -4 addr`.

**It is multi-user** (Option B — see the identity rules below): each of the host's **real Linux users** logs in with their PAM (username+password) credentials and gets their own terminals / Files / Browser / X11 running **as themselves** in their real `$HOME`; Unix permissions are the isolation boundary (a Terminal ≡ SSH as *that* user). Prod on the reference host (`z20`) runs from `/opt/vibetop/` owned by a no-login `vibetop` service account, with the human admin(s) named in `VIBETOP_ADMINS`. The only operator-only surfaces are **Claude-usage** and **Update** (gated by `_is_admin()`); every other surface is per-user.

| Directory | URL path | What |
|---|---|---|
| `server/` | `/api/` | The manager — the backend for EVERY app, plus the generated nginx site config |
| `apps/everyday/terminal/` | `/t1/`..`/t50/`, `/terminals/` | Dynamic persistent bash terminals (vibetop-termweb + vibetop-session) |
| `apps/everyday/browser/` | `/browser/`, `/x11-display/` | Persistent Chromium via xpra HTML5 (`:99`) + a second xpra display (`:98`) for the X11 Launcher's GUI apps |
| `shell/` + `apps/` | `/` | Unified desktop UI with taskbar, iframe viewport, and status bar; `apps/<section>/<item>/` mirrors the Start menu |
| `apps/everyday/files/` | `/files.html` | The Files app — vibetop's own file manager, browsing from `/` as the authenticated user through a per-user file agent |
| `apps/everyday/office/` | `/onlyoffice/` | OnlyOffice Document Server (Docker) — in-browser Office editing via the manager's `/api/office/*` |
| `apps/utilities/claude-usage/` | `/api/claude/usage` | Opt-in pass-through proxy that captures the real Claude Max-plan usage headers for the desktop's usage strip |
| tunnel | — | Cloudflare Tunnel + Access config for public HTTPS |

**Canonical app inventory** (source of truth: the `APPS` map in `shell/desktop.html` — the README groups these more loosely):

| Start-menu section | Apps |
|---|---|
| Everyday (un-sectioned) | Terminal, Browser, X11 Launcher, Files, Office, Notes, Upload |
| **Games** flyout | Minesweeper, Solitaire, 2048, Circuit Runner, Blockfall (the falling-block game, id/URL still `tetris`) (self-contained pages, `apps/games/<item>/`) + **Iron Frontier** (RTS) only when the optional `rts-war` sibling is deployed |
| **Utilities** flyout | Services (`home`), Monitor, Work Board, Token Stats, **Plan Limits** (one panel: a master switch + a switch per coding plan's usage bar) + the System-Stats **toggle** (Notifications is hidden, `docs/apps.md`) |
| **System** | Update, Config (sudo-gated) |
| *(not in the menu)* | **Floating windows** — a 🗔 toggle in the **taskbar**, its only surface (no menu row); | **Video player** (`video`, `hidden:true`) — opened by Files on a video double-click, registered only so the taskbar/title can render it |

## Code map — the shape that isn't obvious from the tree

The URL table above splits the *product* into six sub-projects; the *code* is far
more centralized than that suggests. Four facts explain most of the layout:

- **One backend for every app: the `server/manager/` package.** One stdlib
  `http.server` process running as **root** on `127.0.0.1:7680` serves every
  `/api/*` route plus the auth handshake (`/api/login`, `/api/authcheck`). Layers
  only import downwards (a test enforces it): `core/` (identity, settings, files,
  units) <- `services/` (one module per feature, no HTTP) <- `handlers/` (one
  mixin per API area) <- `app.py`. A new endpoint is a method in its area's
  `handlers/` file plus a line in the URL ladder in `handlers/routes.py`.
  `server/terminal-manager.py` is only the entry point; systemd, the installers
  and tools know that name. Collectors (`system_status.py`, `claude_stats.py`,
  `service_discovery.py`) sit beside the package. Module map: `server/CLAUDE.md`.
- **Root proxies, per-user daemons act.** The manager never touches a user's files
  itself: it launches per-user `systemd-run` transient units and proxies bytes to
  them over AF_UNIX/ports — `apps/everyday/files/fileagent.py` (file ops), `vibetop-session` +
  `vibetop-termweb` (terminals), xpra. Unix permissions are the entire authorization
  fence, so *anything* that reads or writes user data belongs in the per-user
  daemon, never in the root process.
- **nginx is the front door and the only gate.** Every protected location carries
  `auth_request /internal/authcheck` → the manager, which answers with the routing
  headers nginx needs (`X-Term-Port`, `X-App-Port`) so `/tN/`, `/browser/` and
  `/x11-display/` route *by identity*. The main site config is **generated by a heredoc in
  `server/install.sh`** (not a checked-in file); sub-projects ship their own
  fragments in `*/nginx/*.conf`.
- **No build step.** There is no bundler, no root `package.json`, no transpile;
  installers `cp` HTML/JS verbatim. The RTS game (Iron Frontier) is **not in
  this repo**: it is the separate `rts-war` project, an **optional sibling
  checkout** (`~/vibe-coding/rts-war`, prod `/opt/vibetop/rts-war`, override
  `RTS_WAR_DIR`) that `shell/install.sh` deploys to `/rts.html` + `/rts/**`
  only if it is there — via its own `deploy.sh --www <webroot>`, else by copying
  `rts.html` + `rts/**`. Absent, the installer removes a stale copy and the
  Start menu hides the row. Each frontend is one self-contained file
  (`shell/desktop.html` ~4k lines is the entire shell, `APPS` map included;
  `apps/everyday/files/filesx.html` the Files app). Enhancements to third-party UIs are injected
  by nginx `sub_filter` (`xpra-patches.js`, `terminal-kbd.js`) — which is why
  those are content-hash cache-busted, not versioned by hand.
- **The tree is grouped, the web root is FLAT.** `shell/` is the desktop itself,
  `shared/` the modules many pages use, and `apps/<section>/<item>/` mirrors the
  Start menu's own sections (everyday, games, utilities, system) — but every page
  still deploys to the URL it always had —
  `/notes.html`, `/circuit.html`. Only `shell/install.sh` knows the mapping, and it
  deploys by **walking** the tree rather than from a hand-written list, so adding
  or deleting a page needs no install edit. Move sources freely; **never change
  what a page deploys to** — the `sw.js` PRECACHE list, the `APPS` map, nginx
  locations and `sub_filter` all address pages by URL. Detail: `shell/CLAUDE.md`.

## Identity model — three users, never interchangeable

Conflating these caused real bugs. Detail + the multi-user runtime (`systemd-run`
transient units, per-user ports, the auth gate) is in `docs/multi-user.md`.

- **`APP_USER`** — the service/code owner that runs deploys and owns the checkout (`vibetop` on prod). Only the request user on a cookieless loopback call (trusted local tooling).
- **`OPERATOR` / `ADMIN_USERS`** — the *human* admin(s), named in **`VIBETOP_ADMINS`** (from `/etc/vibetop/manager.env`; defaults to `[APP_USER]`). `OPERATOR = ADMIN_USERS[0]`; `_is_admin()` gates **Claude-usage** and **Update** only.
- **The per-request authenticated user** — `_ctx_user()`. **All per-user state and file ops resolve under `_ctx_home()`**, so notes/desktop/files-tabs/uploads/office land in each user's own home by construction.

> **Operator-vs-service-account trap:** any `~`-path meaning *"the human operator's home"* (Claude usage/settings, `~/.claude`) must use **`OPERATOR`**, not `APP_USER`.
>
> **`VIBETOP_ADMINS` has ONE authority: `/etc/vibetop/manager.env`.** Every installer receives it through `vt_installer_env_array` (`tools/lib/layout.sh`) — **do not add another resolver**; one that resolves the operator itself silently falls back to `APP_USER` on every deploy.

## Working rules

- **First-time setup in a fresh clone:** `git config core.hooksPath .githooks` so commits run `./run-tests.sh` (bypass one commit with `SKIP_TESTS=1`).
- **Dev/prod flow (reference host `z20`):** dev work lives on **`main`** (a home checkout that only edits/commits/pushes — it is NOT what runs). The long-lived `multi-user` branch was merged into `main` and deleted on 2026-09-03; there is no separate dev branch any more. Prod runs from `/opt/vibetop/app` as the `vibetop` service account and self-updates by fast-forwarding to **`origin/main`**. Committed work reaches prod only via push to `main` → the in-app **Update** (or `tools/migrate-to-opt.sh`); **a push alone deploys nothing**.
- **Tests:** `./run-tests.sh` runs every hermetic tier (what CI + the pre-commit hook run). `--live` adds `tools/smoke-test.sh` (run it with `sudo`). See `docs/testing.md`.
- **QA scope is two pillars** — correctness **and** experience, judged as a very picky experienced user (`docs/qa-charter.md`). A review reporting only correctness findings is incomplete.
- **Per-sub-project `CLAUDE.md` files** (`server/`, `apps/everyday/terminal/`, `apps/everyday/browser/`, `shell/`) are thin pointers back here and to `docs/` — keep edits in `docs/`, not duplicated there.

## Versioning & commits

- The root **`VERSION`** file (e.g. `1.5.6`) is a hand-maintained release number — it is **not** read by any build/deploy script (the `VERSION` string in `apps/everyday/browser/install.sh` is the OS `VERSION_CODENAME`, unrelated). Bump it when cutting a user-visible release and commit with a `vX.Y.Z: <summary>` subject (see `git log -- VERSION`).
- **Bump `VERSION` in `shell/sw.js` for ANY user-visible change**, not only cached-shell ones. That string is two things: the PWA cache key *and* the deploy signal the SSE stream (`/api/events`) watches — clients only reload when it changes. Skip it and a page that is `no-store`/sw-bypassed (`/terminals/`, `/tN/`) still ships stale to every already-open tab, because nothing tells them to refresh (this bit v1.19.12 and v1.19.16). The build is `vYYYYMMDD.N` (the day's Nth); **`tools/bump.py` sets it and `VERSION`** and prints the `(sw OLD->NEW)` suffix for the commit subject. Sub-resource JS injected via `sub_filter` (`xpra-patches.js`, `terminal-kbd.js`) is content-hash cache-busted automatically — never bump those by hand.
- **Release checklist (order matters):** 1) `tools/bump.py` (`VERSION` **and** `shell/sw.js`'s `VERSION`), 2) **commit + push**, 3) **then deploy** — via the in-app **Update** app or `./deploy.sh`. The SSE auto-refresh (`/api/events`) only pushes a `reload` when the **deployed** `sw.js` VERSION changes, so deploying *before* the sw bump is committed leaves every client stale. If you bump-then-deploy out of order, redeploy landing (`./shell/install.sh`).

## Command cheat-sheet

```bash
# Deploy (full detail: docs/deploy.md)
curl -fsSL https://raw.githubusercontent.com/nicejunjie/vibetop/main/bootstrap.sh | bash
sudo ./deploy.sh                             # whole stack on this machine
./deploy.sh --remote junjie@192.168.1.20     # rsync + deploy to a remote host
sudo ./uninstall.sh                          # tear down the runtime (keeps repo + data)

# Tests (docs/testing.md)
./run-tests.sh                               # all hermetic tiers
./run-tests.sh --live                        # + live-host smoke test
cd server && python3 -m pytest tests/test_auth.py -q          # one Python file
cd server && python3 -m pytest tests/ -q -k tamper            # by name substring
node --test shell/coach.test.js            # one JS file (pass FILES, never a dir)
tests/e2e/run-vm.sh                          # real-app click-through in a KVM VM (never run.sh)
VIBETOP_MATRIX_FULL=1 tests/matrix/run.sh    # install matrix (always with FULL=1)

# Health (docs/operations.md)
sudo ./tools/doctor.sh                       # read-only config diagnostic — first stop
sudo ./tools/smoke-test.sh                   # "is it up?" (needs sudo to mint a session)
sudo systemctl restart vibetop-manager
sudo tail -f /var/log/vibetop/manager.log
```
