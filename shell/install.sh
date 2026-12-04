#!/usr/bin/env bash
# Install the desktop UI and landing page into the location nginx serves from.
# Override DST_DIR=... to write somewhere else.
set -euo pipefail

# Root is fine ONLY when the destination is stated explicitly (the system layout:
# deploy.sh runs this as the `vibetop` service account with DST_DIR=/opt/vibetop/
# vibetop-www). Without DST_DIR this script falls back to $HOME, and as root that
# is /root — files nginx will never serve. So in that case re-exec as the invoking
# human (legacy home install), or refuse.
if [ "$(id -u)" -eq 0 ] && [ -z "${DST_DIR:-}" ]; then
  if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then
    echo "shell/install.sh: running as root with no DST_DIR — re-executing as \$SUDO_USER ($SUDO_USER) so files land in that user's home" >&2
    exec sudo -u "$SUDO_USER" -H "$0" "$@"
  fi
  echo "shell/install.sh: running as root with no DST_DIR — it would deploy to /root." >&2
  echo "Pass DST_DIR=<web root> (deploy.sh does this), or run it as your normal user." >&2
  exit 1
fi

DIR="$(dirname "$(readlink -f "$0")")"
REPO="$(dirname "$DIR")"
DST_DIR="${DST_DIR:-$HOME/vibetop-www}"
DRY_RUN="${DRY_RUN:-0}"
case "${1:-}" in --dry-run|-n) DRY_RUN=1 ;; esac
run() { if [ "$DRY_RUN" = 1 ]; then printf '+ %s\n' "$*"; else "$@"; fi; }

# Refuse an empty/`/`-rooted destination (e.g. $HOME unset) — a `mkdir -p ""`
# or writes to `/` are never intended.
if [ -z "$DST_DIR" ] || [ "$DST_DIR" = "/" ]; then
  echo "DST_DIR is empty or '/' (is \$HOME set?) — refusing." >&2
  exit 1
fi

run mkdir -p "$DST_DIR"
# Stamp the release number (root VERSION file) AND the service-worker build
# (sw.js VERSION) into the Start-menu build tag so neither can drift from a
# hardcoded literal — and so the build number renders instantly on load with NO
# runtime dependency (it reflects the actual shell that was deployed, which is
# exactly what "did a fresh shell load?" wants to show).
VERSION="$(cat "$REPO/VERSION" 2>/dev/null | tr -d ' \t\r\n')"
VERSION="${VERSION:-dev}"
SW_VERSION="$(grep -o "VERSION = 'v[0-9]\+'" "$DIR/sw.js" 2>/dev/null | grep -o 'v[0-9]\+')"
SW_VERSION="${SW_VERSION:-?}"

# ---------------------------------------------------------------------------
# Source tree is GROUPED (shell/ shared/ apps/<item>/ games/<item>/), but the web
# root stays FLAT: every page keeps the URL it has always had (/notes.html,
# /circuit.html, ...). Nothing outside this script knows where a file lives in the
# repo, which is exactly why the tree could be reorganised without touching a
# single URL, the sw.js PRECACHE list, the APPS map or an nginx location.
#
# Deployment is a WALK, not a hand-written list. The old list had to be edited
# for every added or removed page, and when that was forgotten the web root kept
# serving a file the repo no longer had (mario.html survived months that way,
# reachable at /mario.html long after Circuit Runner replaced it).
#
# RENDERED holds the handful of files that are not a plain copy: a different
# destination name, or a @TOKEN@ that must be stamped. Everything else is found.
# ---------------------------------------------------------------------------

# src-relative-to-$DIR | destination basename | stamp mode
RENDERED="
shell/desktop.html|index.html|version
shell/diagnostics/rzdbg.html|rzdbg.html|version
apps/utilities/services/index.html|landing.html|copy
apps/everyday/files/filesx.html|filesx.html|fsxver
apps/everyday/imageview/imageview.html|imageview.html|pinchver
apps/everyday/files/files.html|files.html|apphome
apps/games/tetris/tetris.html|tetris.html|version
"

stamp_version() {   # $1=src $2=dst — release + service-worker build for the build tag
  local apphver
  apphver=$(md5sum "$REPO/shell/apph.js" | cut -c1-10)
  [ -n "$apphver" ] || { echo "shell/install.sh: missing apph.js hash" >&2; exit 1; }
  sed -e "s/@VERSION@/$VERSION/g" -e "s/@SW_VERSION@/$SW_VERSION/g" -e "s/@APPH_VER@/$apphver/g" "$1" > "$2"
  chmod 644 "$2"
}
stamp_fsxver() {    # $1=src $2=dst — content hash of filesx-core.js as its cache key
  # A CONSTANT cache key is worse than none: every later edit to the module would
  # be served stale forever. Hash the file we are actually deploying, the same
  # way server/install.sh busts the injected xpra/terminal patch JS.
  local core="$REPO/apps/everyday/files/filesx-core.js"
  [ -f "$core" ] || { echo "shell/install.sh: missing $core (filesx.html needs it)" >&2; exit 1; }
  local ver
  ver=$(md5sum "$core" | cut -c1-10)
  sed -e "s/@FSX_VER@/$ver/g" -e "s/@PINCH_VER@/$(md5sum "$REPO/shared/pinch.js" | cut -c1-10)/g" "$1" > "$2"
  chmod 644 "$2"
}
stamp_pinchver() {
  local ver
  ver=$(md5sum "$REPO/shared/pinch.js" | cut -c1-10)
  sed "s/@PINCH_VER@/$ver/g" "$1" > "$2"
  chmod 644 "$2"
}
stamp_apphome() {   # $1=src $2=dst
  # Multi-user: the logged-in user is unknown at deploy, so stamp @APP_HOME@
  # EMPTY — files.html then resolves the real home at runtime from /api/me and
  # opens each user's first tab at THEIR ~ (an unstamped @APP_HOME@ would ship
  # literally and the app would open at the filesystem root).
  sed -e "s|@APP_HOME@||g" "$1" > "$2"
  chmod 644 "$2"
}

# Build src->dst for every deployable file: the special cases above, then a walk
# of the grouped tree for everything else. Tests, docs and the art pipeline are
# source-only and never reach the web root.
PLAN=""
while IFS='|' read -r src dst mode; do
  [ -z "$src" ] && continue
  PLAN="$PLAN$src|$dst|$mode
"
done <<EOF
$(printf '%s' "$RENDERED")
EOF

while IFS= read -r src; do
  [ -z "$src" ] && continue
  rel="${src#"$REPO"/}"
  case "$PLAN" in *"$rel|"*) continue ;; esac      # already handled above
  dst="$(basename "$src")"
  PLAN="$PLAN$rel|$dst|copy
"
done <<EOF
$(find "$DIR" "$REPO/shared" "$REPO/apps" \
        -type f \( -name '*.html' -o -name '*.js' -o -name '*.json' \) \
        ! -name '*.test.js' ! -path '*/backend/*' ! -path '*/browser-lite/proxy/*' ! -path '*/art/*' ! -path '*/tools/*' ! -path '*/docs/*' \
        ! -path '*/node_modules/*' ! -name 'package.json' \
        ! -name '*.src.html' ! -name 'services.example.json' | sort)
EOF

# A flat web root means two grouped sources CAN collide on one URL. The old
# hand-written list made that impossible by construction; a walk does not, so
# check it explicitly and fail loudly rather than let one page silently
# overwrite another at deploy time.
DUPES="$(printf '%s' "$PLAN" | awk -F'|' 'NF{print $2}' | sort | uniq -d)"
if [ -n "$DUPES" ]; then
  echo "shell/install.sh: two sources map to the same web-root name:" >&2
  for d in $DUPES; do
    echo "  $d  <-  $(printf '%s' "$PLAN" | awk -F'|' -v d="$d" '$2==d{printf "%s ", $1}')" >&2
  done
  echo "Rename one, or give it an explicit destination in RENDERED." >&2
  exit 1
fi

printf '%s' "$PLAN" | while IFS='|' read -r src dst mode; do
  [ -z "$src" ] && continue
  case "$mode" in
    version) if [ "$DRY_RUN" = 1 ]; then printf '+ render %s -> %s (@VERSION@ -> %s, @SW_VERSION@ -> %s)\n' "$src" "$dst" "$VERSION" "$SW_VERSION"
             else stamp_version "$REPO/$src" "$DST_DIR/$dst"; fi ;;
    fsxver)  if [ "$DRY_RUN" = 1 ]; then printf '+ render %s -> %s (@FSX_VER@ -> core hash)\n' "$src" "$dst"
             else stamp_fsxver "$REPO/$src" "$DST_DIR/$dst"; fi ;;
    pinchver) if [ "$DRY_RUN" = 1 ]; then printf '+ render %s -> %s (pinch cache key)\n' "$src" "$dst"
              else stamp_pinchver "$REPO/$src" "$DST_DIR/$dst"; fi ;;
    apphome) if [ "$DRY_RUN" = 1 ]; then printf '+ render %s -> %s (@APP_HOME@ -> empty)\n' "$src" "$dst"
             else stamp_apphome "$REPO/$src" "$DST_DIR/$dst"; fi ;;
    *)       run install -D -m 644 "$REPO/$src" "$DST_DIR/$dst" ;;
  esac
done

# ---------------------------------------------------------------------------
# Remove what this installer deployed LAST time and no longer does.
#
# The walk above only ever adds and overwrites, so a page deleted from the repo
# stayed in the web root and kept answering at its URL (mario.html for months;
# stack/slice/mergedrop.html after v1.38.194 removed those games). The web root
# is shared — the terminal, browser and files installers write here too, and
# services.json is user data — so it cannot simply be emptied or diffed against
# the plan. Instead this installer records the names IT wrote and, next run,
# deletes only names that are on that record and not in today's plan.
#
# FIRST_RUN_ORPHANS seeds a web root that predates the record with the pages
# already known to be orphaned there.
# ---------------------------------------------------------------------------
MANIFEST="$DST_DIR/.shell-deployed"
FIRST_RUN_ORPHANS="stack.html slice.html mergedrop.html"
NOW_NAMES="$(printf '%s' "$PLAN" | awk -F'|' 'NF{print $2}' | sort)"
if [ -f "$MANIFEST" ]; then WAS_NAMES="$(cat "$MANIFEST")"; else WAS_NAMES="$FIRST_RUN_ORPHANS"; fi
for f in $WAS_NAMES; do
  case "$f" in */*|.*) continue ;; esac                 # plain web-root names only
  printf '%s\n' "$NOW_NAMES" | grep -qxF -- "$f" && continue
  [ -f "$DST_DIR/$f" ] || continue
  echo "Removing $f from the web root (no longer in the repo)"
  run rm -f -- "$DST_DIR/$f"
done
if [ "$DRY_RUN" != 1 ]; then printf '%s\n' "$NOW_NAMES" > "$MANIFEST"; chmod 644 "$MANIFEST"; fi

# ---------------------------------------------------------------------------
# Iron Frontier, the RTS game, is its OWN project (rts-war), linked as an
# OPTIONAL SIBLING CHECKOUT: deployed if it is there, absent otherwise. It still
# lands at the URLs it always had (/rts.html + /rts/**), and the Start menu shows
# its row only when /rts.html answers (shell/appreg.js probeOptionalApps).
#
# Where the sibling is: $RTS_WAR_DIR if set, else next to this checkout —
# ~/vibe-coding/rts-war beside ~/vibe-coding/vibetop on a dev box, and
# /opt/vibetop/rts-war beside /opt/vibetop/app on the system layout
# (tools/lib/layout.sh), with no extra configuration either way.
#
# Prefer the game's own deploy script (it knows its file list); fall back to the
# layout it has always had — rts.html beside an rts/ tree of .html/.js/.json.
# ---------------------------------------------------------------------------
RTS_WAR_DIR="${RTS_WAR_DIR:-$(dirname "$REPO")/rts-war}"
RTS_SPLIT_UNINSTALLED=0
if [ ! -f "$RTS_WAR_DIR/rts.html" ] && [ -f "$RTS_WAR_DIR/ra2-replica/rts.html" ]; then
  RTS_WORKSPACE_DIR="$RTS_WAR_DIR"
  RTS_WAR_DIR="$RTS_WORKSPACE_DIR/install/ra2-replica"
  if [ ! -f "$RTS_WAR_DIR/rts.html" ]; then
    RTS_SPLIT_UNINSTALLED=1
    echo "RTS: split workspace found; run $RTS_WORKSPACE_DIR/install.sh first. Existing deployed game left untouched."
  fi
fi
if [ "$RTS_SPLIT_UNINSTALLED" = 1 ]; then
  :
elif [ -f "$RTS_WAR_DIR/rts.html" ]; then
  if [ -x "$RTS_WAR_DIR/deploy.sh" ]; then
    echo "RTS: deploying the rts-war sibling via $RTS_WAR_DIR/deploy.sh --www $DST_DIR"
    run "$RTS_WAR_DIR/deploy.sh" --www "$DST_DIR"
  else
    echo "RTS: deploying the rts-war sibling from $RTS_WAR_DIR (no deploy.sh: copying rts.html + rts/**)"
    # A replaced tree must not keep serving a script the game no longer has.
    run rm -rf "$DST_DIR/rts"
    # The page names the two shared scripts by their old in-repo path
    # (../../../shared/); in the flat web root they sit beside it.
    if [ "$DRY_RUN" = 1 ]; then printf '+ render %s -> %s (../../../shared/ -> flat)\n' "$RTS_WAR_DIR/rts.html" "$DST_DIR/rts.html"
    else sed -e 's|\.\./\.\./\.\./shared/||g' "$RTS_WAR_DIR/rts.html" > "$DST_DIR/rts.html"; chmod 644 "$DST_DIR/rts.html"; fi
    if [ -d "$RTS_WAR_DIR/rts" ]; then
      while IFS= read -r f; do
        [ -z "$f" ] && continue
        run install -D -m 644 "$f" "$DST_DIR/rts/${f#"$RTS_WAR_DIR/rts/"}"
      done <<RTSEOF
$(find "$RTS_WAR_DIR/rts" -type f \( -name '*.html' -o -name '*.js' -o -name '*.json' \) \
        ! -name '*.test.js' ! -path '*/node_modules/*' | sort)
RTSEOF
    fi
  fi
else
  # Absent: take down a copy an earlier deploy left, so the Start menu's probe
  # (and a bookmarked /rts.html) sees the truth instead of a stale game.
  if [ -e "$DST_DIR/rts.html" ] || [ -e "$DST_DIR/rts" ]; then
    run rm -rf "$DST_DIR/rts.html" "$DST_DIR/rts"
    echo "RTS: no rts-war sibling at $RTS_WAR_DIR — removed the stale /rts.html + /rts/ (Start menu hides Iron Frontier)"
  else
    echo "RTS: no rts-war sibling at $RTS_WAR_DIR — game not deployed (Start menu hides Iron Frontier)"
  fi
fi

# PWA icons + the favicon the browser probes for automatically at the web root.
run install -d -m 755 "$DST_DIR/icons"
run install -m 644 "$DIR/icons/"*.png "$DST_DIR/icons/"
run install -m 644 "$DIR/icons/favicon.ico" "$DST_DIR/favicon.ico"
run install -m 644 "$REPO/apps/utilities/services/services.example.json" "$DST_DIR/services.example.json"
# Seed services.json from the example only if the host doesn't already have one
# (it's host-local and gitignored — never overwrite the real list on re-install).
if [ ! -f "$DST_DIR/services.json" ]; then
  run install -m 644 "$REPO/apps/utilities/services/services.example.json" "$DST_DIR/services.json"
  echo "Created $DST_DIR/services.json (edit to list your host's services)"
fi
echo "Installed $(printf '%s' "$PLAN" | grep -c .) files -> $DST_DIR (desktop = index.html, PWA = sw.js + icons/)"
