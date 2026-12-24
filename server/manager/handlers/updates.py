"""/api/update: the Update app."""
import json
import os
import subprocess
import time

from browser_proxy_deploy import production_activation

from ..services import updates as updates_state
from ..core.identity import APP_USER
from ..core.logs import log
from ..core.settings import REPO_DIR
from ..services.desktop import _shell_version
from ..services.updates import (
    UPDATE_QUIET_MAX, _append_update_history, _git, _read_update_history,
    _seed_update_history, _manager_source, _uncompilable_sources, _update_run_lock,
)


class UpdatesRoutes:
    # ---- Update (git pull + redeploy) -------------------------------------
    def _git_as_user(self, args, timeout=60, stdout_only=False):
        """Run a git command in REPO_DIR as APP_USER. See module-level _git()."""
        if stdout_only:
            return _git(args, timeout, stdout_only=True)
        return _git(args, timeout)

    def _update_version_info(self):
        ok, head = self._git_as_user(["log", "-1", "--format=%h\t%cd\t%s",
                                      "--date=short"])
        # `build` lets clients independently detect a stale shell even when an
        # SSE stream was disconnected or throttled through a proxy.
        info = {"repo": REPO_DIR, "build": _shell_version()}
        try:  # release number (root VERSION file) — lets the shell show it live
            with open(os.path.join(REPO_DIR, "VERSION")) as f:
                info["version"] = f.read().strip()
        except OSError:
            pass
        # Date this version was cut = the last commit that touched the VERSION
        # file (the `vX.Y.Z:` bump), so the Start menu can show "v1.9.10 (2026-06-26)"
        # without hard-coding — fetched live like the version number itself.
        okv, vdate = self._git_as_user(["log", "-1", "--format=%cd",
                                        "--date=short", "--", "VERSION"])
        if okv and vdate.strip():
            info["version_date"] = vdate.strip()
        # Date THIS shell build was cut = the last commit that touched sw.js
        # (whose VERSION is the "build vN" shown in the tag). Distinct from
        # version_date (the release/VERSION-file bump): a shell-only build bumps
        # sw.js WITHOUT cutting a new release, so the build tag's date must track
        # sw.js — pairing it with version_date shows a stale date next to a newer
        # build number (e.g. "build v143 · <v1.11.4's date>").
        okb, bdate = self._git_as_user(["log", "-1", "--format=%cd",
                                        # Glob pathspec, not a literal path: sw.js moved
                                        # once already (landing/ -> shell/) and a
                                        # literal here fails SILENTLY, returning no date.
                                        "--date=short", "--", ":(glob)**/sw.js"])
        if okb and bdate.strip():
            info["build_date"] = bdate.strip()
        if ok and "\t" in head:
            commit, date, subject = head.split("\t", 2)
            info.update({"commit": commit, "date": date, "subject": subject})
        else:
            info["error"] = head
        # Per-host update log — the REAL self-update events for this deployment
        # (newest first), seeded with a "deployed" baseline. Not the git changelog.
        _seed_update_history()
        info["history"] = list(reversed(_read_update_history()))
        return info

    def _handle_update_check(self):
        if not self._require_admin():       # host-wide git pull + redeploy -> operator only
            return
        with _update_run_lock:
            return self._handle_update_check_locked()

    def _handle_update_check_locked(self):
        """Fetch from GitHub and report whether newer commits exist — WITHOUT
        applying anything. 'git fetch' updates the remote-tracking ref only; the
        working tree and HEAD are untouched, so this is a read-only probe."""
        ok, out = self._git_as_user(["fetch", "--quiet", "origin", "main"],
                                    timeout=120)
        if not ok:
            self._json(200, {"ok": False,
                             "message": "Couldn't reach GitHub — check the host's network.",
                             "detail": (out or "")[:300]})
            return
        _, local = self._git_as_user(["rev-parse", "HEAD"])
        _, remote = self._git_as_user(["rev-parse", "origin/main"])
        commits = []
        if local and remote and local != remote:
            cok, cout = self._git_as_user(
                ["log", "--format=%h\x1f%s", local + "..origin/main"])
            if cok and cout:
                for line in cout.splitlines():
                    p = line.split("\x1f")
                    if len(p) == 2:
                        commits.append({"commit": p[0], "subject": p[1]})
        self._json(200, {"ok": True, "behind": len(commits), "commits": commits,
                         "local": (local or "")[:7], "remote": (remote or "")[:7]})

    def _handle_update(self):
        if not self._require_admin():       # git pull + root redeploy -> operator only
            return
        # Serialize the whole update against any other update/check so two
        # concurrent triggers (a double-tap, two devices) can't race git in one
        # checkout. Uses _update_run_lock (NOT _update_lock) so the brief
        # history-file lock — and thus the frequently-polled GET /api/update,
        # which seeds history — stays responsive during the multi-minute op.
        # Hold back /api/events' reload push for the duration. shell/install.sh
        # runs FIRST and writes the new sw.js, which that loop would otherwise
        # act on within ~2-7s — reloading every connected tab onto a new shell
        # while the backend is still the old one and later steps may yet fail.
        updates_state._update_quiet_until = time.monotonic() + UPDATE_QUIET_MAX
        try:
            with _update_run_lock:
                return self._handle_update_locked()
        finally:
            # Release it here, not inside the locked body: an exception anywhere
            # in there must still let clients reload again. The deadline above is
            # the backstop for the case where this never runs at all.
            updates_state._update_quiet_until = 0.0

    def _handle_update_locked(self):
        """Deploy changes and refresh the manager after code or Lite activation."""
        # Resolve a previous watchdog before pulling code or creating a new
        # transaction. Never roll back another Update's pending snapshot.
        if os.path.isfile("/var/lib/vibetop/browser-proxy-deploy/pending.json"):
            try:
                production_activation().recover_pending()
            except Exception as error:
                return self._json(409, {"ok": False, "error": str(error), "message": "A previous Browser Lite activation needs to finish or be recovered."})
        steps = []          # not `log`: that name is the module-level logger

        def add(name, ok, out):
            steps.append({"name": name, "ok": bool(ok), "output": (out or "").strip()})
            return ok

        # force=true (from the Update app's "Discard local changes & update"
        # button) authorizes stashing local edits that would otherwise block the
        # fast-forward. Body is optional; absent/garbage => force stays False.
        # Body is optional; absent/garbage => force stays False. Read via
        # _read_body (Content-Length-bounded + 30s socket timeout) so a client
        # that sends a Content-Length then stalls can't pin this thread.
        force = False
        try:
            body = self._read_body(4096)
            if body:
                force = bool(json.loads(body).get("force"))
        except Exception:
            force = False

        _, before = self._git_as_user(["rev-parse", "HEAD"])

        ok, out = self._git_as_user(["fetch", "origin", "--prune"], timeout=120)
        add("git fetch", ok, out)
        if not ok:
            _append_update_history({"time": int(time.time()), "event": "failed",
                                    "message": (out or "")[:200]})
            self._json(200, {"ok": False, "log": steps,
                             "message": "git fetch failed — resolve it on the host"})
            return

        # A dirty working tree blocks a fast-forward. This is common when a host
        # was deployed by rsync (files copied in without committing). If the tree
        # ALREADY matches origin/main (identical content — the rsync case), the
        # local changes are redundant, so hard-reset onto origin/main. If they're
        # genuine host-local edits (not upstream), bail rather than clobber them.
        # --untracked-files=no: only TRACKED local modifications are worth
        # protecting here. Untracked files (stray experiment/backup files left in
        # a deploy tree) never block a fast-forward — git only refuses if an
        # incoming file would clobber one — and counting them as "dirty" made the
        # diff-vs-origin check below always read as "genuine local edits" whenever
        # the host was behind, so a host with any untracked cruft could never
        # self-update.
        dok, dirty = self._git_as_user(["status", "--porcelain", "--untracked-files=no"],
                                       stdout_only=True)
        if dok and dirty.strip():
            matches_upstream, _ = self._git_as_user(["diff", "--quiet", "origin/main"])
            if matches_upstream:
                ok, out = self._git_as_user(["reset", "--hard", "origin/main"])
                add("reset working tree to origin/main (local copy already upstream)", ok, out)
            elif force:
                # The user chose "Discard local changes & update". Stash the edits
                # (recoverable via `git stash list`/`pop` on the host) rather than
                # a destructive reset --hard, then fast-forward normally.
                sok, sout = self._git_as_user(
                    ["stash", "push", "--include-untracked",
                     "-m", "vibetop: auto-stash before update"])
                add("stash local changes (recoverable: 'git stash list' on host)", sok, sout)
                if not sok:
                    _append_update_history({"time": int(time.time()), "event": "failed",
                                            "message": "stash failed: " + (sout or "")[:160]})
                    self._json(200, {"ok": False, "log": steps,
                                     "message": "Could not stash local changes — resolve on the host."})
                    return
                ok, out = self._git_as_user(["merge", "--ff-only", "origin/main"], timeout=120)
                add("git pull", ok, out)
            else:
                add("git pull", False,
                    "working tree has local changes not in origin/main:\n" + dirty.strip())
                _append_update_history({"time": int(time.time()), "event": "failed",
                                        "message": "dirty working tree (local edits)"})
                # blocked=dirty + the file list lets the Update app show what's in
                # the way and offer the "Discard local changes & update" button.
                self._json(200, {"ok": False, "log": steps, "blocked": "dirty",
                                 "dirty": dirty.strip(),
                                 "message": "This host has local edits not in origin/main. "
                                            "Discard them (they'll be stashed, recoverable) and "
                                            "update, or resolve on the host."})
                return
        else:
            ok, out = self._git_as_user(["merge", "--ff-only", "origin/main"], timeout=120)
            add("git pull", ok, out)

        if not ok:
            log.warning("update: pull failed: %s", (out or "").strip()[:200])
            _append_update_history({"time": int(time.time()), "event": "failed",
                                    "message": (out or "")[:200]})
            self._json(200, {"ok": False, "log": steps,
                             "message": "update failed — resolve it on the host"})
            return
        _, after = self._git_as_user(["rev-parse", "HEAD"])

        changed = []
        if before and after and before != after:
            cok, cout = self._git_as_user(["diff", "--name-only",
                                           before + ".." + after])
            if cok:
                changed = [l for l in cout.splitlines() if l]

        if not changed:
            self._json(200, {"ok": True, "log": steps, "changed": [],
                             "message": "Already up to date."})
            return

        # Record this real update event in the per-host log (the commits pulled).
        nok, nlog = self._git_as_user(["log", "--format=%h\x1f%s", before + ".." + after])
        commits = []
        if nok and nlog:
            for line in nlog.splitlines():
                p = line.split("\x1f")
                if len(p) == 2:
                    commits.append({"commit": p[0], "subject": p[1]})
        def deploy(name, argv, env_extra):
            env = dict(os.environ)
            env.update(env_extra)
            try:
                lite = name == "deploy optional Browser Lite"
                command = ["timeout", "--signal=TERM", "--kill-after=5s", "540s", *argv] if lite else argv
                p = subprocess.run(command, cwd=REPO_DIR, env=env,
                                   capture_output=True, text=True, timeout=550 if lite else 300)
                add(name, p.returncode == 0, p.stdout + p.stderr)
            except Exception as e:
                add(name, False, str(e))

        def deploy_changed(restoring=False):
            touched = lambda prefix: any(c.startswith(prefix) for c in changed)
            # The web root is fed by shell/ + shared/ + apps/ (see shell/install.sh,
            # which WALKS exactly these). Every one of them must trigger the redeploy:
            # miss one and an Update pulls the code but never installs it, leaving the
            # served page stale with nothing reporting it. WEB_SOURCE_DIRS is asserted
            # against shell/install.sh's own walk in test_api_update.py — keep them in
            # step rather than trusting this list.
            WEB_SOURCE_DIRS = ("shell/", "shared/", "apps/")
            # Run as APP_USER ($HOME must be the user's, set by sudo -H). No login
            # shell, so no MOTD banner in the output.
            if any(touched(d) for d in WEB_SOURCE_DIRS):
                try:
                    p = subprocess.run(
                        ["sudo", "-n", "-u", APP_USER, "-H",
                         os.path.join(REPO_DIR, "shell", "install.sh")],
                        cwd=REPO_DIR, capture_output=True, text=True, timeout=120)
                    add("deploy desktop & apps", p.returncode == 0, p.stdout + p.stderr)
                except Exception as e:
                    add("deploy desktop & apps", False, str(e))
            # browser/ and terminal/ touch nginx → run as root (manager is root) with
            # APP_USER passed in; skip apt/systemd, just redeploy files + reload nginx.
            base_env = {"APP_USER": APP_USER, "INSTALL_DEPS": "0", "INSTALL_SYSTEMD": "0"}
            if touched("apps/everyday/browser/"):
                deploy("deploy browser", ["./apps/everyday/browser/install.sh"], base_env)
            if touched("server/") or touched("apps/everyday/terminal/"):
                deploy("deploy terminal & nginx", ["./server/install.sh"], base_env)
            # office/ → just re-render the /onlyoffice/ nginx snippet. INSTALL_CONTAINER=0
            # keeps the live OnlyOffice container (an in-app update must not tear it down
            # — that drops open editors + ~1-2 min downtime); container/image changes
            # need a full deploy, same as systemd-unit changes for browser/terminal. The
            # bundled new-doc templates (office/templates/) need no step — the manager
            # reads them straight from the checkout.
            if touched("apps/everyday/office/"):
                deploy("deploy office (nginx)", ["./apps/everyday/office/install.sh"],
                       {**base_env, "INSTALL_CONTAINER": "0"})
            # files/ — re-render the /fileview/ nginx snippet and restart any running
            # per-user file agents so new fileagent.py code takes effect at once.
            # INSTALL_DEPS/SYSTEMD=0 keeps it to config (idempotent) + nginx.
            if touched("apps/everyday/files/"):
                deploy("deploy files & nginx", ["./apps/everyday/files/install.sh"], base_env)
            # claude-usage/ — the opt-in usage proxy runs in-place from the checkout,
            # so install.sh (INSTALL_SYSTEMD=0) just re-renders nothing and try-restarts
            # the proxy IF it's running (feature on), picking up new proxy code.
            if touched("apps/utilities/claude-usage/"):
                deploy("deploy claude-usage", ["./apps/utilities/claude-usage/install.sh"], base_env)


            # Stage Lite last: no later main-site writer may overwrite its
            # pending rollback snapshot while the restart watchdog takes over.
            if not restoring and touched("apps/everyday/browser-lite/"):
                deploy("deploy optional Browser Lite", ["./apps/everyday/browser-lite/install.sh"],
                       {**base_env, "DEFER_MANAGER_RESTART": "1"})

        deploy_changed()

        # Restart the manager out-of-band (via a transient timer so it survives
        # our own death) only if its code changed — after the response is sent.
        # See _manager_source; the Terminal app's own runtime is a separate app.
        browser_pending = os.path.isfile("/var/lib/vibetop/browser-proxy-deploy/pending.json")
        restart = browser_pending or any(_manager_source(c) for c in changed)
        # A redeploy step (install.sh) can fail after the pull succeeded — the
        # code is on disk but not actually deployed (nginx not reloaded, units
        # not re-rendered). Surface that as ok:false so the Update app doesn't
        # report success (and reload onto a half-deployed shell), and log it as a
        # 'failed' event rather than the 'updated' recorded above.
        failed = [s["name"] for s in steps if not s["ok"]]
        # COMPILE THE CODE WE ARE ABOUT TO RESTART ONTO. Nothing verified the
        # pulled sources: if server/terminal-manager.py landed with a syntax or
        # import error, the out-of-band restart below failed, Restart=on-failure
        # retried, and StartLimitBurst gave up after ~10 attempts. nginx's
        # auth_request points at the dead manager, so EVERY protected surface
        # 500s — terminals included — and the operator cannot use the product to
        # fix the product. Recovery is SSH + git reset.
        #
        # py_compile is cheap and catches the whole class that makes the process
        # unstartable. It is not a test suite and does not pretend to be: a
        # runtime bug can still get through; the restart watchdog checks that.
        # A file that cannot be parsed must never become the running manager.
        if restart and not failed:
            bad = _uncompilable_sources()
            if bad:
                failed = ["compile: " + ", ".join(bad)]
                restart = False
                log.error("update: refusing to restart onto code that does not "
                          "compile: %s", bad)
        deploy_ok = not failed
        recovery_restart = False
        if not deploy_ok:
            # The old manager is still running. Restore BOTH the source and
            # anything already deployed from it before releasing the reload
            # hold; otherwise a failed update strands a mixed-version product.
            rollback_ok = False
            if browser_pending:
                try:
                    production_activation().rollback(refresh_manager=False)
                    # The old manager may have lazily loaded the candidate in
                    # this window. Refresh it after restoring code and replying.
                    recovery_restart = True
                    add("rollback Browser Lite configuration", True, "previous configuration restored")
                except Exception as error:
                    add("rollback Browser Lite configuration", False, str(error))
            if before:
                rok, rout = self._git_as_user(["reset", "--hard", before])
                add("rollback source to previous commit", rok, rout)
                if rok:
                    first_restore_step = len(steps)
                    deploy_changed(restoring=True)
                    rollback_ok = all(s["ok"] for s in steps[first_restore_step:])
            add("rollback deployment", rollback_ok,
                "previous version restored" if rollback_ok else
                "automatic restore failed; inspect the update log on the host")
            _append_update_history({"time": int(time.time()), "event": "failed",
                                    "message": ("rolled back: " if rollback_ok else
                                                "ROLLBACK FAILED: ") + ", ".join(failed)[:180]})
        else:
            _append_update_history({"time": int(time.time()), "event": "updated",
                                    "from": (before or "")[:7], "to": (after or "")[:7],
                                    "commits": commits})
        log.info("update: %s..%s applied (%d file(s) changed, restart=%s, deploy_ok=%s)",
                 (before or "")[:7], (after or "")[:7], len(changed), restart, deploy_ok)
        self._json(200, {"ok": deploy_ok, "log": steps, "changed": changed,
                         "restart": restart and deploy_ok,
                         "recoveryRestart": recovery_restart and rollback_ok,
                         "failed": failed,
                         "message": (("Updated. Restarting the API to apply manager "
                                      "changes…" if restart else "Updated.") if deploy_ok
                                     else ("Update failed and the previous version was restored."
                                           if rollback_ok else
                                           "Update failed and automatic rollback failed — "
                                           "check the log and resolve on the host."))})
        # Only restart the manager if the redeploy actually succeeded — restarting
        # onto a half-deployed tree would compound the failure.
        if (restart and deploy_ok) or (recovery_restart and rollback_ok):
            target = after if deploy_ok else before
            try:
                subprocess.Popen(
                    ["systemd-run", "--on-active=3",
                     "/usr/bin/python3", os.path.join(REPO_DIR, "server", "update-watchdog.py"),
                     REPO_DIR, APP_USER, before, target,
                     str(self.server.server_address[1])],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            except Exception:
                pass
