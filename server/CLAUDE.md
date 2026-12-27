# server

**The backend for every app**, not just terminals: one stdlib `http.server`
process running as **root** on `127.0.0.1:7680` that serves every `/api/*` route
plus the auth handshake (`/api/login`, `/api/authcheck`).

- `terminal-manager.py` — the entry point only. The name is what
  `vibetop-manager.service`, the installers and the tools expect.
- `manager/` — the code. Each layer imports only from the ones before it
  (`tests/test_manager_layout.py` enforces this):

  | Layer | Holds | Modules |
  |---|---|---|
  | `core/` | shared plumbing | `settings` `identity` `registry` `files` `units` `tokens` `background` `logs` |
  | `services/` | one module per feature: state, processes, rules; no HTTP | `terminals` `schedules` `work_board` `notifications` `sessions` `accounts` `idle` `policies` `fileagent` `xpra` `desktop` `notes` `shares` `fileview` `office` `media` `uploads` `updates` `health` `metrics` `wall_power` `usage_history` `claude_usage` `codex_usage` `agy_usage` |
  | `handlers/` | one mixin per API area: parse, call a service, reply | same names as the URLs; `base` is the shared plumbing, `routes` the URL ladder |
  | `app.py` | assembles `Handler`, starts the server and its threads | |

  **New endpoint:** a method in its area's `handlers/` file, plus a line in
  `handlers/routes.py`; anything that is not HTTP goes in `services/`.
  **A module global that gets reassigned** (`_hist`, `_wall_plug`,
  `_update_quiet_until`) must be read as `module.NAME` from other modules:
  `from x import NAME` copies the value it had at import.
- `termscreen.py` (a terminal's output -> its screen and menu) · `system_status.py` · `claude_stats.py` · `codex_stats.py` ·
  `service_discovery.py` — heavy read-only collectors, imported as siblings.
- `install.sh` — generates the **global** nginx site config (a heredoc, not a
  checked-in file) and installs `vibetop-manager.service`. It also deploys the
  Terminal app, which is why it carries TWO directories: `APP_DIR` (here) and
  `TERM_APP_DIR` (`apps/everyday/terminal/`). The manager unit renders with the
  first; the terminal scripts come from the second.
- `tests/` — the whole manager suite (`cd server && python -m pytest tests/ -q`).

## Why this is not under `apps/`

Every other app owns its directory under `apps/<section>/<item>/`. The server is
not an app: it is what all of them talk to, and it generates the site config that
routes them. Putting it under `apps/` would recreate the exact naming lie that
`terminal/` used to be.

## The rule that keeps biting

**Root proxies, per-user daemons act.** The manager never touches a user's files
itself — it launches per-user `systemd-run` transient units and proxies bytes to
them (`apps/everyday/files/fileagent.py`, `vibetop-session` + `vibetop-termweb`, xpra). Unix
permissions are the entire authorization fence, so anything that reads or writes
user data belongs in the per-user daemon, never here.
The small state files the manager does keep in a home (notes, desktop state, tab
names, caches) go through `core/user_files.py`: `_as_user`, `_open_user`,
`_read_user_text`, `_make_user_dir`, and `_user_creds` for a subprocess. Never a
plain `open()` on a path under a user's home: they decide what it points at.

Full architecture: [`../docs/terminal.md`](../docs/terminal.md),
[`../docs/multi-user.md`](../docs/multi-user.md). Index:
[`../CLAUDE.md`](../CLAUDE.md).
