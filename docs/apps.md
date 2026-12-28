# Apps (Files, Notes, Upload, Update, Config, Claude usage, Token Stats, Services)

> Terminal lives in `docs/terminal.md`; Browser and the X11 Launcher in
> `docs/browser.md`; the shell that hosts these in `docs/desktop.md`.

## File manager

- **Tabbed:** the Files app is `apps/everyday/files/files.html` — a wrapper hosting **one `filesx.html` iframe per tab** (`filesx.html` is the native listing engine and the only one; FileBrowser and the wrapper's old Native/Classic toggle were retired — see `docs/files-native.md`) so you can keep several folders open and switch instantly. `+` opens a tab at **Home** (`HOME` = the user's home dir — `@APP_HOME@` is stamped EMPTY in the multi-user build, since the logged-in user is unknown at deploy, and resolved at runtime from `/api/me`; the default tab, new tabs, and the empty-state fallback all use `HOME`, while `/` stays reachable by navigating up or editing the path). `×` closes one, labels track the live folder name (read same-origin from each iframe's location hash; the home folder is labelled `Home`, not its basename). The **tab set is shared across devices and live-synced** (server-side `GET/POST /api/files/tabs`, file `~/.local/share/desktop-files-tabs.json`, storing absolute folder paths — legacy FileBrowser-URL entries are migrated on read/write): each open instance pushes its changes (incl. in-tab navigation) and ~2s reconciles to the others — reusing iframes whose folder already matches so only changed tabs reload.
- `apps/everyday/files/filesx.html` (one file, inline JS, served as a static page from the flat web root) is the whole app: listing with real image thumbnails, List/Grid/Gallery layouts, sortable columns, hidden-files toggle, a full clickable breadcrumb plus an editable path, Back/Forward, selection, and every verb (Open, Get Info, Share, Open in Browser, Edit in Office, Rename, Move, Copy/Cut/Paste, Download, Delete, New Folder/File, Upload, Search, a text editor). Desktop surfaces the verbs via right-click; touch gets a bottom action pill (the same nine toolbar controls everywhere). Full architecture, the mobile layout, and the parity/security history behind it live in `docs/files-native.md`.
- **All file ops run as the user, never as root.** `apps/everyday/files/fileagent.py` is a per-user daemon started on demand via `systemd-run` (`vibetop-fileagent-<user>.service`), speaking JSON over an authenticated per-user unix socket that the manager proxies at `/api/fs/*` — so read/write reach is exactly that user's, the same as their Terminal. `/fileview/` (raw-file serving for "Open in Browser") aliases `/` directly and is gated by authcheck plus an operator check, with a regex that 403s any dotted path (`~/.ssh`, secrets, …) — currently the shared embedded-Browser path, operator-gated until it's per-user. **"Open in Browser" does not use that location any more (v1.38.211):** `/api/browser/open` swaps a loopback `/fileview/` URL for a one-time ticket (`/api/fileview/enter`) that redirects to `/fileview/~<pass>/<path>` — a signed, 12-hour, GET-only pass for that file's folder. nginx rewrites it to `/api/fileview/raw/…`; authcheck accepts the pass in place of a cookie and the manager streams the file from the pass holder's own file agent (nginx's worker cannot enter a `0750` home), CSP-sandboxed with scripts allowed (opaque origin). Per-user, no admin gate. **A web page (`.html`) opens in the Browser by default**; "Edit as Text" is in the right-click menu and the action pill. Detail: `docs/design-decisions.md`.
- nginx ships `apps/everyday/files/nginx/fileview.conf` for `/fileview/` only — there is no `/files/` location any more; `files.html`/`filesx.html` are plain static pages like any other app, cached and served the same way.

## Notes

Notes is a tabbed Markdown scratchpad at `/notes.html`. Use `+` to add a note, double-click a tab to rename it, and drag tabs to reorder them. Closing a non-empty note asks for confirmation before deleting it. Edits autosave after 800 ms. Use Ctrl+S or Cmd+S to save immediately and Ctrl+] to insert a tab character.

The open note and tab list sync across devices about every two seconds while Notes is active. Each device keeps its own selected tab. If the saved text changed since this device began editing, the editor keeps the draft visible. **Save draft as copy** saves it in a new note and keeps the original saved text. **Use saved version** asks before discarding the draft. Earlier drafts without a revision also get this choice when their text differs from the saved note.

The manager stores the tab list in `~/.local/share/desktop-notes/index.json` and writes each note to `<id>.md` in the same directory. `GET /api/notes` returns the tab index, and `POST /api/notes/tabs {tabs,active,rev}` updates it. `GET /api/notes?id=N` returns the body and its revision, and `POST /api/notes {id,content,rev}` saves that body if its revision still matches. The original single-note file (`~/.local/share/desktop-notes.md`) is copied into tab `1` on first use and kept for recovery.

A **link bar** above the textarea auto-detects every `http(s)` URL in the note (a textarea can't host clickable text) and shows each as a tappable chip; tapping one opens it in the embedded Browser via the parent desktop's `open-in-browser` `postMessage` (direct `/api/browser/open` fallback when standalone). URLs are percent-escaped for the manager's metacharacter filter (`( ) ' " \` $ ;`) so links with parens/semicolons aren't rejected.

## Upload

A quick-sync drop zone at `/upload.html` — useful for getting photos off a phone fast. Tap-to-pick fires the OS picker (iOS opens the photo gallery / files / camera); drag-and-drop works on desktop. Files upload **sequentially**, one XHR per file, so each item in the queue shows its own live percentage badge (0 % → 100 % → ✓ Done / Failed) while the top bar shows aggregate progress. Below the queue, an **In folder** panel lists files currently in `UPLOAD_DIR` (newest first) with Refresh and Clear-all controls, refreshed after every successful upload. An **Open in Files** button deep-links the Files app at the upload folder via an `open-files-at` `postMessage` to the parent desktop. Default destination is `~/Uploads/` (override with `UPLOAD_DIR` env on the manager unit); files are chowned to `APP_USER` after save. nginx's `/api/` location sets `client_max_body_size 5G` and `proxy_request_buffering off` so multi-GB uploads stream through. The manager's multipart parser is hand-rolled and streaming (does NOT spool to temp via `cgi.FieldStorage`).

## Update

A self-update app at `/update.html` (Start menu → **System** section) that pulls the latest commit from GitHub and redeploys, driven by the manager. `GET /api/update` shows the installed commit/date/subject **plus a `history` array** — the **real per-host self-update log** for THIS deployment (not the git changelog): events `deployed` (a baseline seeded with the current commit on the manager's first start ≈ deploy time), `updated` (with `from`/`to` and the list of commits actually pulled), and `failed`. Newest-first, persisted at `~APP_USER/.local/share/vibetop-update-history.json` (capped at 200). The app renders it as an **Update history** list with a **Clear** button → `POST /api/update/history/clear` (writes `[]`). `POST /api/update`:
1. `git fetch` then fast-forward to `origin/main` in `REPO_DIR` (the manager's own checkout, `REPO_DIR` in `server/manager/core/settings.py`). Git runs as `APP_USER` via **`sudo -u APP_USER -H`** (not `su -`, which would print the host MOTD banner into the output) — the repo owner, who also holds the GitHub SSH key (root would trip git's "dubious ownership" guard). Non-interactive SSH must work (passphraseless key / agent). **Dirty-tree handling:** a plain `git pull --ff-only` aborts if the working tree is dirty — which happens when a host was deployed by **rsync** (`deploy.sh --remote` / manual rsync copies files in *without* committing). The dirtiness check is `git status --porcelain --untracked-files=no` — **untracked files are ignored**: they never block a fast-forward, and counting them made the next check (`git diff --quiet origin/main`) always read as "local edits" whenever the host was *behind* (the tracked tree always differs from upstream then), so a host with any untracked cruft could never self-update. For genuine **tracked** dirtiness the manager checks: if the tree already **matches `origin/main`** (`git diff --quiet origin/main` — the rsync case, changes are redundant), it `git reset --hard origin/main`; if the changes are **genuine local edits not upstream**, it bails — returning `blocked:"dirty"` plus the file list so `update.html` shows them with a **"Discard local changes & update"** button. That button re-POSTs `{force:true}`, which `git stash push --include-untracked` (recoverable via `git stash list`/`pop` on the host — *not* a destructive `reset --hard`) and then fast-forwards. Upshot: prefer the in-app Update (or `git pull` on the host) over rsync for sharing committed work; rsync-deployed hosts self-heal on the next Update, and stray edits can be cleared self-service from the app.
2. If the pull brought changes, redeploy **only what changed** (by `git diff --name-only`): `landing/` → `shell/install.sh` (as `APP_USER`) — this also covers `apps/everyday/files/files.html`/`filesx.html`, since `shell/install.sh` deploys every page by walking the tree; `browser/` → `apps/everyday/browser/install.sh`; `terminal/` → `server/install.sh` (regenerates the nginx site); `office/` → `apps/everyday/office/install.sh` with `INSTALL_CONTAINER=0` (just re-renders the `/onlyoffice/` nginx snippet — the live OnlyOffice container is **left running**; container arg/image changes need a full deploy, same as systemd-unit changes below); `apps/everyday/files/fileagent.py` or its nginx fragment → `apps/everyday/files/install.sh` (re-renders the `/fileview/` snippet and stops running file agents so the new code takes effect). The browser/terminal/office/files scripts run **as root** (the manager is root) with `APP_USER=… INSTALL_DEPS=0 INSTALL_SYSTEMD=0` so they only redeploy files + reload nginx.
3. If a manager module changed — **any `.py` under `server/` except `tests/`** (`_manager_source`; the path-independent `vibetop-session` is excluded too) — the manager restarts **out-of-band** via `systemd-run --on-active=3 systemctl restart vibetop-manager` (a transient timer, so the restart survives the manager's own death — a child in the manager's cgroup would be killed mid-restart). The response is sent first; `update.html` re-polls the version after the blip.

The whole log (each step's stdout/stderr + ok/fail) is returned and shown in the app. **After a successful update that changed something, the app reloads the whole desktop** (the top window, after a short countdown — waiting for the API to come back if the manager restarted) so the new cached shell + service worker take effect; nothing reloads if already up to date. **Bootstrap:** the *first* deploy of this feature needs a manual `sudo systemctl restart vibetop-manager` (the running manager predates the `/api/update` route); after that it self-updates.

## Config app (`apps/system/config/config.html`, sudo-gated)

A **Config** admin app in the Start menu's **System** section, shown **only to users with real OS sudo** (member of `sudo`/`admin`/`wheel`, supplementary or primary GID — `_can_sudo`/`_require_sudo`; deliberately distinct from the `VIBETOP_ADMINS` gate on Update/Claude-usage, since Config does OS-level user/password ops). `/api/me` carries a `can_sudo` bool; `buildStartMenu` renders the row hidden (`.sm-sudo`) and the `/api/me` handler reveals it — the **real** gate is a `_require_sudo` **403 on every `/api/config/*`** (front-end hiding is cosmetic; Config is also never cross-device-restored). `config.html` is a **two-tab** page — **Vibetop** (how vibetop runs: idle timeout, feature hints, per-user resource caps, service health) and **System** (the host: users, disk usage). Cards/tables render with `esc()` (no XSS) and use a mobile card layout (the user list is flex cards, not a wide table). Features:

- **Idle reaper (opt-in, default OFF).** Per-user services start on demand but were only stopped by explicit Logout, so a user who just closes the tab leaves a full stack (a terminal server + two xpra displays = Xorg+Chromium each) resident forever. A 60s background thread (`_reaper_loop` → `_reap_idle_users`) stops the services of any user idle (no desktop-state heartbeat `ts` within the threshold) longer than the admin-set **hours**. **Non-destructive** — `_reap_user` only issues `systemctl stop` (Browser xpra + X11 xpra **always**; terminals **only** when the opt-in `reapTerminals` sub-flag is set, since a terminal is cheap and may hold a job whose tab was merely closed) and leaves desktop-state/notes/office/browser-profile intact, so windows restore on next login. (The per-user file agent isn't in this list — it idle-exits on its own after `FILEAGENT_IDLE`.) Policy `{enabled, hours(1–168), reapTerminals}` at **`/var/lib/vibetop/idle.json`** (root-owned; missing/corrupt ⇒ disabled), via `GET/POST /api/config/idle`. Candidates are enumerated from the users registry (cheap, no per-tick subprocess); every pass/user/subprocess is wrapped so one bad user can't kill the loop. The reaper does **not** exempt the operator (idle = reclaimable; it's non-destructive).
- **User management** (System tab). `GET /api/config/users` lists real login users (uid∈[1000,65533] + real shell) with a sudo badge, web-online state (heartbeat within `DESKTOP_TTL`), and **`lastActive`** (newest heartbeat `ts`, or null). `POST /api/config/users/add|passwd|remove` shell out to `useradd -m -s /bin/bash` / `chpasswd` / `userdel [-r]`. **Guards:** strict `_USERNAME_RE` before any shell-out; refuse `root`/`APP_USER`/named admins (and **self** on remove); `_is_real_login_user` on passwd/remove (never a system account); **password via `chpasswd` STDIN, never argv** (rejects CR/LF/NUL); add rolls back (`userdel -r`) if the password step fails; remove reaps + bumps the token epoch (revoke sessions) before `userdel`, then drops the registry slot. A small `vtPrompt` does the typed-username confirm on remove. No self-service password change for non-sudo users (deferred). **Account deletion is deliberately hard to reach:** the row's button is labelled **`Delete account`** (not "Remove" — it runs `userdel`, it is not a logout) and is rendered **only when the card's `Advanced: allow deleting accounts` checkbox is ticked; that flag is never persisted, so a reload re-locks it**. Its confirm defaults to **keeping** the home directory (untick to purge) and points the admin at Sign out for the common case.
- **Active sessions** (Vibetop tab). `GET /api/config/sessions` → `[{user, devices, lastActive, sudo}]`, sudo-gated + memoized 5s. Sessions are **stateless signed cookies and cannot be enumerated**, so presence is inferred from each open desktop's 5s heartbeat: `_user_presence(user)` reads that user's own `desktop-state.json` once and returns `(newest ts, live-instance count)` where "live" = within `DESKTOP_TTL`. `_user_last_heartbeat` is now a thin wrapper on it, so the two can't drift. A user with a heartbeat but **0 live devices** is still listed (signed in at some point ⇒ still revocable). **`POST /api/config/sessions/signout {username, stopApps}`** bumps that user's token epoch, so every device signed in as them fails its next `_verify_session` (within ~5s, the epoch cache TTL). **Non-destructive by default** — their terminals/Browser/X11 keep running and restore on next login, mirroring the idle reaper; `stopApps:true` opts into `_reap_user(..., reap_terminals=True)` as well, wrapped so a reap failure can't turn a completed revocation into a 500. Same guard order as remove (`_require_sudo` → `_valid_target_user`, which refuses `root`/`APP_USER`/named admins → `getpwnam` 404 → `_is_real_login_user`), minus the `userdel`. This is the surface to reach for when you want to boot someone; before it existed the only lever was resetting their password.
- **Terminal history** (Vibetop tab). The size, in MB (1–32, default **2**), of each terminal's server-side replay ring — `vibetop-session`'s `CLAUDE_SESSION_BUFSIZE`. Every (re)connect rebuilds the tab from that ring alone, so it, not xterm's 50,000-line client scrollback, is how far back a terminal scrolls after a reload, device switch or blip. Stored at **`/var/lib/vibetop/terminal.json`** (`{"historyMB": N}`) via `GET/POST /api/config/terminal`; same one-way precedence as the plug: once saved, the file is the only authority, before that `CLAUDE_SESSION_BUFSIZE` in `manager.env` (bytes) is the default. `_user_terminal_setenvs` always sends it, so it reaches **terminals started after the save** — a running daemon sized its ring at start. The 32 MB ceiling bounds the per-terminal memory; a slow link is covered by the daemon's adaptive replay, which swaps an un-sent backlog for the current screen after ~2.5s.
- **Start menu layout** (Vibetop tab). Host-wide `grid` (default) or `list`, at **`/var/lib/vibetop/startmenu.json`** via `GET/POST /api/config/startmenu` (anything else → 400; missing/corrupt file → `grid`). Rides the desktop heartbeat as **`start_layout`** (memoized ~5s, dropped from the cache on save); `desktop.html` applies it as `body.sm-grid` and mirrors it into `localStorage['vibetop:startlayout']` so the next load paints the right layout before the first heartbeat. Detail in `docs/desktop.md` (Start button).
- **Feature hints toggle** (Vibetop tab). A host-wide on/off for the blue coach-tip banners (`coach.js`/`vibeCoach`), default **on**, at **`/var/lib/vibetop/hints.json`** via `GET/POST /api/config/hints`. It rides the desktop heartbeat as **`hints`** (bool, always present like `warnings`, memoized ~5s); `desktop.html` mirrors it into `localStorage['vibetop:hints']` (`'0'` = off), and `vibeCoach` early-returns on that flag — the single choke-point every surface's tips flow through (terminal `/tN/` iframes see it too since localStorage is same-origin). So one admin toggle silences hints on **every user + device** within ~5s (and yanks any live banner on the desktop shell). Turning it back on re-shows the still-unretired tips (per-tip max-3/versioned-key state is untouched).
- **Per-user resource caps** (Vibetop tab). Admin-editable `MemoryMax`/`CPUQuota`/`TasksMax` applied to each user's `systemd-run` sessions (the noisy-neighbor guard), at **`/var/lib/vibetop/resources.json`** via `GET/POST /api/config/resources`; `_resource_props()` reads it (env vars are the fallback default), so it applies to **newly-started** sessions. Each value is **`fullmatch`-validated** against a strict regex (`_TASKS_RE`/`_MEM_RE`/`_CPU_RE` — nonzero, no trailing junk) on **both** write and read, so a value can only ever be a well-formed systemd property (blank = uncapped); an invalid/corrupt field falls back to the env default.
- **Disk usage** (System tab). `GET /api/config/disk` (memoized 30s) — df-style `statvfs` for `/` (+ `/home` if a separate fs) reusing the disk-warning math, plus the largest real-user homes via `du -sx` (per-home `timeout` + an overall ~20s wall-clock budget → `truncated`). Home paths come from `pwd`, never user input.
- **Service health + restart** (Vibetop tab). `GET /api/config/services` (memoized 5s) reports the shared host services (`vibetop-manager`, `nginx`, `cloudflared`, and the `vibetop-onlyoffice` **docker** container) via `systemctl is-active` / `docker inspect`. `POST /api/config/services/restart {service}` is **allowlisted** (`_HEALTH_BY_NAME`, checked before any shell-out) and restarts system units **out-of-band** via `systemd-run --collect --on-active=2` (so bouncing nginx/the manager can't kill the in-flight request or wedge on a lingering transient unit); failures surface (returncode checked). The UI confirms (disruptive) and recovers the button if the manager restarts under it.

## Plan Limits (the switches for the usage strips)

Start ▸ Utilities ▸ **Plan Limits** opens one panel: a master switch ("Show the
bars", server key `usage_show`) and a switch per plan (Claude, Codex,
Antigravity — whatever registered in `vtPlans`, `shell/usage-strips.js`). The
master hides every bar without changing the per-plan switches. The sections
below describe each plan's strip.

## Claude plan-usage strip (`claude-usage/`, opt-in)

A thin row at the **top** of the desktop showing the **real** Claude Max-plan usage — `Claude  5h ▰▱ NN% 2h 10m  wk ▰▱ NN% 3d 4h` (a reading older than 15 min greys the row; the age is in the name's tooltip), color-graded (green <70 / amber <90 / red). **Layout (v1.38.183):** one line per provider. Both strips live in one wrapper, `#cu-strips`; on a desktop they sit side by side on a single line (reset shown as `2h 10m (2:30 PM)`, cut to the countdown if that is what keeps both on one line), on a phone (≤680px) they stack and share one grid via `subgrid`, so `5h`/`wk`, bars, percentages and countdowns line up between Claude and Codex. `vtFitUsage()` in `shell/usage-strips.js` picks the reset-text form for both strips together; on a phone a tap on the strip shows the clock time of each reset for 6s. Every row emits the same nine cells (placeholders included) because a missing cell would shift the shared columns. **There is no API to query plan usage**; the numbers exist only as `anthropic-ratelimit-unified-*` **response headers** on live API calls (`…-5h-utilization`/`-5h-reset`/`-7d-utilization`/`-representative-claim`). So the feature **observes Claude Code's own traffic**: `apps/utilities/claude-usage/vibetop-claude-proxy` is an opt-in, stdlib, loopback pass-through to `api.anthropic.com` (streaming, fail-open — a proxy error relays 502, header-capture never touches the relayed body) that records the parsed headers to `~/.local/share/vibetop-claude-usage.json`. Claude Code routes through it via `ANTHROPIC_BASE_URL=http://127.0.0.1:7690`, set in **`~/.claude/settings.json`'s `env` block** (verified to apply to Claude's *own* API base URL, so that key IS the toggle). The manager serves `GET /api/claude/usage` (`{enabled, session, weekly, status, representative, stale, ageSec}`) and `POST /api/claude/usage {enabled}`; the strip has a **Start ▸ Utilities ▸ "Claude Usage"** toggle row (not an app — special-cased in the Start-menu click handler) and a strip ✕ that turns the feature **off on every device** (not a per-tab hide — the on/off state is shared, so "on" means shown on every client). Both the **enabled flag AND the numbers ride the 5s desktop heartbeat** — the manager folds `claude_usage` (bool) plus, when on, a `claude` object (`_claude_usage_payload()`) onto `/api/desktop`, and `applyServerClaudeUsage(on, data)` in `onDesktopResp` renders from it. So the whole feature is heartbeat-driven with **no standalone poll**: the strip appears/disappears across clients within ~5s and the % updates within ~5s of a real API call (was up to 30s). `GET /api/claude/usage` still exists (same `_claude_usage_payload()` shape) for direct queries. A `localOverrideUntil` guard on the client keeps a heartbeat firing mid-`systemctl` (settings.json not yet written) from clobbering an optimistic local toggle; the toggle clears the guard and kicks an immediate heartbeat once the POST confirms. The proxy's systemd unit ships **installed but disabled** (opt-in); enabling runs `enable --now` **then** writes the env (start before routing). **The disable path removes the env and `disable`s the unit but does NOT stop the running proxy** — a Claude Code session reads `ANTHROPIC_BASE_URL` **once at startup** and is *pinned* to it for life, so stopping the proxy out from under a pinned session gives `ConnectionRefused` on every request (this bit the operator's own session during testing — see `docs/design-decisions.md`). The idle loopback proxy is harmless and gone on the next reboot. **Testing caveat:** the dev session doing the work can itself be pinned to the proxy, so exercise the toggle from an **isolated subagent / nested `claude -p`**, and never hard-stop the proxy while a pinned session is live. The proxy runs in-place from the checkout (like the manager), so an in-app Update that changes `claude-usage/` just `try-restart`s it (a no-op unless the feature is on). The proxy only sees a reading on a real API call, so **when its capture is older than 120s the manager asks the account instead** (`_claude_usage_api`: `GET api.anthropic.com/api/oauth/usage` with Claude Code's own OAuth token, read-only, never refreshed; background thread; 15-min hold-off after a 429) and reports the newer reading with `source: proxy|api` — an idle desktop stays live and usage from other devices shows. The endpoint is undocumented; every failure falls back to the proxy's reading, and `stale`/`ageSec` still grey the row past 15 min.

**Live tok/s in Claude Code's own status line.** The proxy also times each reply as it streams: `StreamMeter` writes timestamps and estimated token counts, never text, to `~/.cache/vibetop-claude/`, one file per request. `apps/utilities/claude-usage/statusline.py` turns them into `Opus 5.6 · now: prefill ≈905 tok/s · decode ≈79 tok/s`, and between replies `last reply: …`, whose decode speed uses the API's own token count. Prefill is left out when nearly all the input was cached. With nothing to time (the reply has not begun, or the thinking is hidden) it says `waiting (before: ≈79 tok/s)`. On a narrow terminal it shortens itself (`in ≈905 · out ≈79 tok/s`) to fit `COLUMNS`, because Claude Code cuts a longer line off with `…`. To use it, copy it into `~/.claude/` and name it as `statusLine` in `~/.claude/settings.json`, with `"refreshInterval": 1`. A meter that fails is dropped; the reply goes on.

## Codex plan-usage strip (opt-in)

The Codex counterpart of the strip above (Start ▸ Utilities ▸ **Plan Limits** ▸ Codex), same row layout and the same renderer (`vtUsageSeg`). A server `note` gets its own line under the row on a phone. Unlike Claude, **Codex has a usage endpoint** — the one its own `/status` polls, `https://chatgpt.com/backend-api/wham/usage`, authenticated with the ChatGPT token Codex keeps in `~/.codex/auth.json`. The manager asks it **as the requesting user**, in a background thread, single-flight, at most once a minute while the strip is on (`_codex_usage_api`); the 5s desktop heartbeat never waits on it. The token is read, never refreshed or written. **Fallback:** an API-key login (no ChatGPT token), an expired token (Codex refreshes it whenever it runs; it lives ~10 days) or no network drops the strip to the older mechanism — the best `limit_id: codex` reading from this machine's `~/.codex/sessions` rollouts — and adds a `note` the strip shows ("Codex login expired — run codex to refresh" / "account unreachable"). The log reading is blind to usage from other devices and to windows rolling while Codex sits idle, which is why it is the fallback and not the source (design-decisions: *The Codex strip read this machine's logs and could not see the account*).

## Antigravity plan-usage strip (opt-in)

The third row (Start ▸ Utilities ▸ **Plan Limits** ▸ Antigravity; `Antigravity` on a desktop, `Agy` on a phone), for Google's Antigravity CLI (`agy`). Same client implementation as Codex (`vtDisplayStrip` in `shell/usage-strips.js`), toggled by `POST /api/desktop/ui {agyUsage}`, carried on the heartbeat as `agy_usage` + `agy`. **Source:** the CLI's own non-interactive `agy -p /usage`, which prints one tab-separated record per limit (`group · limit name · NN% remaining · reset ISO time`) without starting a conversation or spending quota. The manager runs it **as the requesting user** (the binary lives in their `~/.local/bin` — never executed as root), with `--log-file /dev/null`, in a background thread, single-flight, at most once per `AGY_USAGE_TTL` (120s) while the strip is on (`_agy_usage_payload`). **Mapping:** the CLI reports what *remains*, the strip shows what is *used*. Antigravity has several quota groups ("Gemini Models", "Claude and GPT models"); the `5h` and `wk` slots each show the group **closest to its limit** for that window, named in the tooltip. An **idle** five-hour limit (nothing used, no window running) is left out and shows a dash — Gemini has no five-hour limit, so the only one is the Claude/GPT pool's. `groups` carries all records. A `1970-01-01` reset means "no window running" (untouched bucket) and renders a percentage with no countdown. Notes: `agy` missing → "Antigravity CLI not found", not signed in → "signed out — run agy to sign in", anything else → "Antigravity unreachable"; the last good reading stays up meanwhile.

## Work Board

Start ▸ Utilities ▸ Work Board (`/board.html`, `apps/everyday/board/`): every terminal of
the signed-in user as a card, grouped **Needs you** (an agent CLI silent for
a minute, or showing a menu for 10 s) / **Busy** / **Idle** / **Other** (saved but not running). Polls `GET /api/work` every 5 s while visible.
A card shows the tab name, the foreground command, the folder, and a duration
when one is known. Tapping it opens that tab in Terminal.

**Answering from the card (v1.38.251).** Every running terminal's card shows its last
lines (`tail`); a waiting agent's can also be answered (`screen`). At its input box there is a reply field; at a menu there is one button per
choice, plus Enter and Esc. `server/termscreen.py` rebuilds the screen from the session
daemon's output and `services/answers.py` types the answer (`POST /api/work/answer`
`{n, screen, option|key|text}`). An answer names the screen it was given for: if the
terminal shows anything else, nothing is typed (409). A choice moves the cursor, checks
that it arrived, then presses Enter. A screen it does not recognise only offers to open
the terminal. How the states are
derived, and why no daemon change: `docs/design-decisions.md`.

## Notifications

**Hidden since v1.38.251** (`NOTIFICATIONS` in `server/manager/services/notifications.py`
lists what to switch back). Nothing is watched, logged or sent, and Claude reset alerts are
hidden with it. What follows describes the feature when it is on.

Start ▸ Utilities ▸ **Notifications** opens a panel whose per-device switch
subscribes this browser to Web Push. The manager then notifies when an agent CLI in any of your
terminals goes silent waiting for you, or a command that ran 30 s or more
finishes; tapping the notification opens that tab. A desktop that is open and
on screen shows the same notice as a toast instead. The switch covers both:
off means no push and no toast on that device, and a desktop with it off does
not count as "watching", so your other devices are still pushed. A browser
without Web Push can still switch the toasts on (kept in `localStorage`
`vibetop:notify-desktop`). Endpoints: `GET /api/push`,
`POST /api/push/{subscribe,unsubscribe,test}`, `GET /api/work/events?after=N`.
State: `/var/lib/vibetop/push/` (signing key, subscriptions) and
`/var/lib/vibetop/events/`. iPhone delivery needs a contact address: an admin
sets it in the same panel (**Contact email**; `POST /api/push/contact`, saved to
`/var/lib/vibetop/push/config.json`, which wins over the older
`VIBETOP_PUSH_CONTACT` in `/etc/vibetop/manager.env`). Design and limits:
`docs/design-decisions.md`.

## Usage pace (all three strips)

Each strip payload carries `pace: {session, weekly}` when the server can work
one out (`server/usage_history.py`; readings kept in
`/var/lib/vibetop/usage-history/<user>/<provider>.jsonl`). `end` is the fraction
the window reaches at its reset at the current rate — drawn as a faint extension
of the bar, and described in the tooltip. The row's text is unchanged by it: it
always shows the reset. No pace is sent for a stale reading, a window with no
reset time, or too short a span (15 min of a 5-hour window, 12 h of a weekly
one).

## Token consumption stats (`apps/utilities/tokenstats/token-stats.html`, `server/claude_stats.py`, `server/codex_stats.py`)

A **Token Stats** app (Start ▸ Utilities ▸ Token Stats) — a read-only analytics dashboard with **Combined**, **Claude**, **Codex** and **Antigravity** tabs (Antigravity: `server/agy_stats.py`, `GET /api/agy/stats`, read from `~/.gemini/antigravity-cli/brain/*/.system_generated/logs/transcript_full.jsonl`). Claude is reconstructed from `~/.claude/projects/**/*.jsonl`; Codex is reconstructed from each `event_msg.payload.info.last_token_usage` snapshot in `~/.codex/sessions/**/*.jsonl`, using the active `turn_context.payload.model`. `GET /api/claude/stats` and `GET /api/codex/stats` return the same aggregation shape and are memoized per user for ~45s. The Combined tab adds their matching time buckets client-side. Costs are explicitly **API-equivalent estimates**, not subscription charges: each provider's public per-token pricing is applied to local input/output/cache counts. The response aggregates into `windows` (`today`/`d7`/`d30`/`all`), `byDay`, `byHour`, and `byModel`, plus sessions, active days, retained span, and cache-hit rate. The page renders concise cards, averages, cost/token charts, and a model breakdown. Purely local; no API or admin key is required.

## Speed Test

Open **Start ▸ Utilities ▸ Speed Test** to measure download and upload
throughput between your browser and the Vibetop host. The results reflect the
route you connected through, including any tunnel.

Latency is the median HTTP round-trip time, sampled at idle and during each
transfer. Jitter is the average absolute change between consecutive idle
samples. The loaded latency readings show how quickly the host can respond
to small requests while a transfer is active.

Each run uses up to 128 MiB of synthetic test data via the authenticated
`/api/speed-test` endpoint. The host discards uploaded bytes and the app
keeps the results in the open window.

## System Monitor — 7 days of history

The GPU card shows all discrete devices together, each with labeled usage and
VRAM bars and its own chart. No GPU selector or dropdown is needed. Integrated
GPUs are excluded. The Temperature card shows every exposed CPU package and
all discrete GPUs together, with compact readings and separate colored lines.
CPU package temperatures support AMD k10temp/zenpower and Intel coretemp;
per-core Intel sensors are not mistaken for extra physical CPUs. The Power card
sums discrete GPUs and places their individual watt readings horizontally.
The GPU power bar stacks one proportional segment per discrete GPU, using
closely spaced blue shades matched to the horizontal per-GPU watt labels. Above nominal power,
all segments scale together so their proportions remain correct. Known segments
remain visible if another sensor is missing, while the total stays unknown.
Missing sensors remain unknown rather than counting as zero.

CPU temperature history uses `metrics.ring.cpus/<cpu-identity>` and the history
endpoint adds `cpus: {identity: {cpu_temp: [...]}}`. Identity follows the package's
hardware device and label, so hwmon renumbering does not mix CPU histories.
The legacy scalar CPU temperature is the hottest available package, for the tray.

Per-device history lives in `/var/lib/vibetop/metrics.ring.gpus/<PCI-address>`:
one fixed ~930KB ring per device, with a maximum of 16 identities. The history
endpoint adds `gpus: {PCI-address: {gpu_percent: [...], gpu_temp: [...],
gpu_power_w: [...], gpu_vram_used_gb: [...]}}` on the host window's timestamps.
Existing host history is preserved. Old primary-card history is never assigned
to a different device; GPU power history sums device rings and stays blank where
any component is unknown. Device histories begin recording with this change.

The Disk card uses compact buttons for physical drives (for example `nvme0n1`
and `sda`), rather than partitions or mount points. Kernel topology groups
partitions under their drive and follows device-mapper/LVM and RAID slaves back
to physical members. Loop, RAM, optical and virtual devices are not drive buttons.
The detail line shows physical capacity and grouped mount points; the usage bar
sums unique mounted filesystems on that drive, deduplicating bind mounts and
subvolumes. Unmounted drives retain I/O with unknown used space. Shared/spanning
filesystem space is unknown at the drive level because it cannot be attributed
to individual members. I/O reads the whole-drive counters without also summing
partition counters. Root-only scalars remain available for the desktop tray.

Per-drive history uses `metrics.ring.disks/<disk-identity>`, one fixed ~930KB ring
per identity with no device-count ceiling. The history endpoint adds
`disks: {identity: {disk_used_gb: [...], disk_read_bytes: [...],
disk_write_bytes: [...]}}` on the same timestamps as the host and GPU histories.
Hardware WWID/serial provides identity, with the sysfs hardware path as fallback.
Physical drive identities are distinct from old filesystem identities, so old
partition history cannot be mistaken for whole-drive traffic. Removing a drive
or losing a counter leaves a gap.

The Monitor used to open blank: every chart was built one sample per frame, so
it took two minutes to draw a line and knew nothing about what happened while
nobody was looking. The manager now keeps a **7-day ring** of the numbers beside
those charts (`server/metrics_history.py`, `/var/lib/vibetop/metrics.ring`).

Chart axes use round 1/2/5-based bounds. Percentages stay at 0/50/100;
temperature defaults to 0/50/100°C and expands when needed. Power and I/O scales
round their actual chart domains upward, so the plotted values match the ticks.
All Y-axis labels use 10px text with stronger contrast and stay on one line.
Both rate ticks share a unit (for example 1 and 2 MB/s). Live readings keep their
original precision.

A sample with no neighbour is drawn as a **dot**. A line needs two points, so
an isolated one used to draw nothing at all — which is what an idle night looks
like in the 2m window, where the recorder's 30s samples land one slot in
fifteen. A dot says "measured here, and not next door"; a line would invent the
span between them.

A **span picker** in the header (`2m 1h 6h 24h 7d`) chooses what the charts
cover. `2m` is the live view as before; the rest are read from the ring via
`GET /api/system/history?span=…&slots=…&fields=…`. **The numbers beside the
charts stay live at every span** — they are "now", not history.

- **Scalars only, and that is the point.** The top-process list is 84% of the
  status payload and ~90% of its CPU (measured on z20: 11.3ms and 4KB for the
  scan, 1.3ms and 722B for everything else) — and a week-old snapshot of process
  *names* is the least useful thing to keep. Sixteen numbers are kept instead.
- **~930KB, fixed at creation, forever.** Two rings: 2s×2h and 60s×7d. Nothing
  to prune or rotate. Appending the JSON payload every 2s would have been 74GB a
  year.
- **Piggyback first.** Every collection a request already paid for is folded
  into the open bucket, so while anyone is watching the recorder costs *nothing*.
  Only a bucket that would close empty makes the ticker collect one itself, and
  then it asks for the cheap nine tenths (`want_procs=False`).
- **An unwatched host is sampled every 60s, not every 2s.** "Watched" means the
  **Monitor** polled `/api/system/status` within 15s — and only that. The
  desktop heartbeat also collects a status payload, every 5s, to fill the
  taskbar's stats strip; that one feeds the ring for free but is NOT demand,
  because a 5s strip does not need 2s samples. Counting it kept the recorder —
  and through it the smart plug — at the full rate whenever any desktop was
  open with the toggle on, which is most of the time. **Pausing the Monitor
  counts as closing it** — the page stops polling, so within
  `METRICS_WATCH_GRACE` the host is unwatched again (measured: 21.6 plug
  reads/min with it open, 6/min paused). Nobody needs 2s resolution when nobody is looking, and the first
  version's 2s sampling quietly undid the smart plug's demand-driven design: it
  became a caller that never stops. Measured on an idle host, 11 connections to
  the plug every 20s and **1.30% of a core**, of which the collection itself is
  0.07% — nearly all of it a thread plus an HTTP round-trip to the plug, twice a
  second, for a chart nobody had open.
- **The taskbar strip asks for a staler plug reading than the Monitor does.**
  The memo is shared, so the most demanding caller sets the plug's real rate.
  The strip rides a 5s heartbeat and shows a rounded wattage, but at the
  Monitor's 1s freshness every heartbeat was older than that and so fetched —
  24 requests a minute with two desktops open, **scaling with the number of
  devices**. It now asks for `WALL_POWER_STRIP_FRESH` (60s), so the strip costs
  at most one fetch per MINUTE however many people are looking, while the
  Monitor's own poll still gets 1s. The visible cost is that the taskbar's
  wattage updates once a minute instead of every five seconds.
- **60s is bounded by what the plug remembers, not by taste.** Every reply
  carries the last three per-minute means, two of them complete — 120s of
  reconstructable history (measured). A once-a-minute poll therefore still
  recovers every completed minute, twice over, so the record has no hole; what
  is lost is the 1Hz detail between polls, which nobody is watching. Slow it
  past 120s and gaps become permanent.
- **The staleness cutoff scales with the freshness each caller asked for**
  (`_wall_max_age` = `fresh + WALL_POWER_GRACE`). A fixed 10s cannot work once
  callers ask for different rates: a consumer refreshing every 60s would hold a
  valid reading for 10 seconds of every 60 and show `--` for the other 50.
- **The ticker wakes on the clock, 85% into each bucket** — not on a
  free-running `sleep(2)`, which drifts until one bucket gets two samples and
  the next gets none (measured: it plateaued at 40 of 60 slots, drawing spikes
  instead of a line). Late in the bucket so a watcher's poll has usually landed
  first, but still inside it, so the sample belongs where it is filed.
- **A bucket is a MEAN**, not the last sample: several viewers polling at once
  contribute several samples, and last-wins would make the stored number depend
  on who polled last.
- **Gaps stay gaps.** A slot carries its own bucket timestamp and is only served
  when it matches, so a never-written slot, a week-old wrap and a torn write all
  read as "nothing known" rather than as data. Same contract as the wall series.
- **Network is differenced here.** `rx_bytes`/`tx_bytes` are cumulative counters
  (unlike the disk fields, which are already rates), so the recorder keeps its
  own previous total — the rate never depends on another poller's timing.
- Changing `FIELDS` bumps the format version and the old file is discarded, not
  reinterpreted: reading yesterday's bytes with today's field order would
  silently attribute every series to the wrong metric.

## System Monitor — wall power (Config ▸ Vibetop ▸ Wall power meter, opt-in)

The Monitor's Power card shows CPU (RAPL) and GPU power from sensors inside the
machine. Point vibetop at a **Shelly Gen2+** smart plug the machine is plugged
into and it gains a **WALL** row above them: the whole box's draw at the socket,
including PSU loss, drives, fans and board — which no internal sensor can see.
Unset (the default), the card is exactly as it was and no request is ever made.

**Set it in the Config app** (System ▸ Config ▸ Vibetop ▸ *Wall power meter*),
which takes a bare host, `host:port` or an `http(s)://` base URL. Saving takes
effect within ~5s — no restart — and the panel **contacts the plug once and
reports what it saw** (`Connected — reading 14.3 W`, or why it did not answer).
That probe is the point: a mistyped address and no address look identical on the
Monitor, because both show no WALL row. Clearing the field turns the feature off
and retires the row.

The address is host-wide (it describes what *this machine* is plugged into, not
a per-user preference) and the panel is sudo-gated like the rest of Config. It
is stored in `/var/lib/vibetop/power.json`; `GET`/`POST /api/config/power`.

For an unattended install there is still **`VIBETOP_POWER_PLUG`** in
`/etc/vibetop/manager.env` (read at manager start; the key is in
`VT_ENV_PRESERVE` in `tools/lib/layout.sh`, so the deploy that rewrites that
file carries it across). It is the **default before the first save only** —
once the Config app has written the file, the file is the sole authority, so a
blank field genuinely means off rather than falling back to the env var.

Changing the address **discards the previous plug's history**: watts from one
socket say nothing about another, and the chart is keyed by the old device's
clock. The status payload carries `wall_plug` (always, `true`/`false`) so the
Monitor can tell "configured but not answering" — row stays, reading `--` —
from "no plug" — row removed.

- **Sampled at most once a second for the whole host**, from a refresh-ahead
  memo shared by every tab and every user. 1Hz is the plug's own update rate
  (measured), so asking faster returns the same number twice. The memo is
  demand-driven, not a schedule: the real cadence is whatever the watcher asks
  for — the Monitor's 2s tick, the desktop heartbeat's 5s — and **drops to zero
  when nobody is looking**.
- **Samples are placed on the DEVICE's clock**, never on ours. `Shelly.GetStatus`
  carries `sys.unixtime` alongside the meter, and that is what positions a
  reading on the timeline — the reading crosses a network, so the moment it
  arrives is not the moment it was measured, and after an outage the difference
  is minutes rather than milliseconds. Our own clock is used for one thing only:
  deciding whether we are still hearing from the plug.
- **A gap is repaired from the plug's own buffer.** The device holds the last
  three completed minutes as per-minute mean power (`aenergy.by_minute`, stamped
  with `minute_ts`). When a poll lands after a delay, a Wi-Fi blip or a manager
  restart, those buckets fill the seconds we have nothing for — at their real
  timestamps. They never overwrite a measured second: a bucket averages a whole
  minute and is quantised to ~7.15W, so it is a repair, not a reading.
  `by_minute[0]` is the minute still IN PROGRESS — energy-so-far, not a mean —
  and is dropped, or it would draw a dip at the chart's edge every minute.
- **The chart series is built server-side** (`wall_series: {t0, step, w[]}`, 60
  slots of 2s) because only the manager knows the device's clock. The Monitor
  takes it whole rather than pushing a point per frame, so an outage is drawn as
  a gap of the right width in the right place, and a freshly-opened Monitor
  shows real history instead of an empty chart.
- **A reading older than 10s is withheld**, not redrawn. An unplugged or
  rebooted plug makes the row read `--` rather than freezing the last wattage on
  screen looking live. The series is still sent while that is true: the gap is
  the information.
- **A failed sample is retried after 3s**, not the memo's 30s default — that
  default is sized for expensive producers, and here one dropped packet would
  otherwise blank the row for fifteen Monitor frames.
- **Background history pairs power readings in time.** The taskbar may display
  its cached wall value for up to a minute, but that old value is not recorded
  beside a new GPU reading. The idle history sampler reads the plug itself after
  collecting the GPU sensors, with a one-second deadline; a late or failed plug
  response leaves wall power unknown for that point. Both values stay in the
  GPU collection's chart bucket even if the network reply crosses a boundary.
- **`0W` is a real reading** (nothing drawing) and renders as a number. Only the
  *absence* of `wall_power_w` in `/api/system/status` means unknown.
- With a plug present, **wall is the total** and the CPU+GPU figure relabels
  itself `CPU+GPU` rather than also claiming to be "total".

Only the Gen2+ `/rpc/` surface is spoken; Gen1's `/meter/0` is not probed. The
RPC path is always appended by the manager, never taken from the setting — a
Shelly's root serves a ~280KB web app that must not be fetched every 30s.
Reasoning and the rejected alternatives: `docs/design-decisions.md`.

## Services dashboard (`apps/utilities/services/index.html`, `server/service_discovery.py`)

The **Services** app (served at `/landing.html`) — an auto-discovering list of the host's network services. `service_discovery.py` is a stdlib sibling module (like `system_status.py`/`claude_stats.py`) the manager imports; `GET /api/services/discover` calls `service_discovery.discover()`, memoized ~5s. It runs `ss -H -tlnp`, and for each listener bound to a non-loopback address that survives the port/proc denylists, classifies it via `/proc/<pid>/cmdline`:
- **Filtering** — loopback binds (`127.*`/`::1`) are dropped (excludes all of vibetop's own internal ports), as are infra ports (`_SKIP_PORTS`: ssh/smtp/dns/rpc/mail/db + vibetop's own `:80`) and backend daemons (`_SKIP_PROCS`). Because a daemon run under a generic interpreter reports the *interpreter* as its `ss` proc name (`python3 …/vsmagent`), `_effective_proc` pulls the real script/program token from the cmdline for both filtering and naming.
- **Naming** — `classify()`: a `_RECOGNIZERS` regex table (Open WebUI, Ollama, ThinLinc `tlwebaccess`/`tlwebadm`, Jupyter, Streamlit, Grafana, code-server, Plex, Home Assistant, …, incl. which are HTTPS) → a `_PORT_HINTS` fallback (e.g. 8501→Streamlit, 11434→Ollama) → `<proc> :<port>`.
- **Output** — `{lan_ip, services:[{name, desc, port, url, proc, health}]}`; `url` is `scheme://<lan_ip>:<port>/` (lan_ip = the default-route source addr), `health` is `"up"` (it's listening → green dot).

The page (`index.html`) fetches `/api/services/discover` directly (LAN) or takes the parent's `postMessage` relay (tunnel), renders a **3-per-row** card grid (single column ≤640px), and on a card tap **opens the service in a normal new browser tab** (`<a target="_blank">`) — the right target for a service on your own LAN (full browser, no xpra latency). A secondary **⧉ Browser** button opens it in the **embedded Browser** instead (`open-in-browser` `postMessage`; Chromium is on the host, so it reaches the LAN service even through the tunnel where the LAN address isn't directly reachable — falls back to a direct `POST /api/browser/open` when standalone). (An earlier version made the card body itself open the embedded Browser; that was demoted after the embedded hand-off proved flaky — see the `RestrictNamespaces` entry in `docs/design-decisions.md`.) Pure helpers (`parse_ss`/`classify`/`_effective_proc`) are unit-tested in `tests/test_service_discovery.py`.

## Tunnel

`cloudflared` maintains an outbound connection to Cloudflare. All traffic for `service.example.com` routes to `localhost:80`. Cloudflare Access handles auth (email PIN + Google). Config lives at `/etc/cloudflared/config.yml` (rendered from `tunnel/config.yml.template`).
