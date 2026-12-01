# shellcheck shell=bash
# layout.sh — the system install layout, defined ONCE.
#
# Sourced (never executed) by deploy.sh and tools/migrate-to-opt.sh so a fresh
# root install and a migration of an existing home install cannot drift apart.
# That drift is not hypothetical: the web root is `vibetop-www`, and a stale
# doc/script that said `www` is how xpra-patches.js once 404'd after the /opt
# move (see docs/design-decisions.md).
#
# Vibetop installs like ordinary server software: root-owned code in a system
# tree, owned by a no-login service account. It needs NO human username — every
# per-user path is resolved at RUNTIME from the session cookie (_ctx_home()),
# and per-user services are transient systemd-run units created on demand.
#
# Env overrides: VIBETOP_OPT (tree root), VIBETOP_SVC_USER (service account).
#
# shellcheck disable=SC2034  # these are consumed by the scripts that source us

VT_OPT="${VIBETOP_OPT:-/opt/vibetop}"
VT_SVC="${VIBETOP_SVC_USER:-vibetop}"
VT_APP="$VT_OPT/app"           # git checkout the manager execs from (Updater pulls here)
VT_WWW="$VT_OPT/vibetop-www"   # nginx root — MUST match the installers' LANDING_DIR default
VT_ETC="$VT_OPT/etc"           # secrets (0700 root)
VT_VAR="$VT_OPT/var"           # shared state (idle/hints/resources policy, logs)
VT_ENV_FILE="/etc/vibetop/manager.env"

# vt_require_root — installers touch /etc, /opt and systemd; there is nothing to
# do unprivileged. Re-exec under sudo rather than lecturing the user.
vt_require_root() {
    [ "$(id -u)" -eq 0 ] && return 0
    command -v sudo >/dev/null 2>&1 || { echo "must run as root (sudo not found)" >&2; exit 1; }
    echo "==> re-executing under sudo (installing system software)" >&2
    exec sudo -E "$@"
}

# vt_ensure_service_account — the no-login account that owns the code and web
# root. Created if absent; never a human, never a login shell.
vt_ensure_service_account() {
    if ! id "$VT_SVC" >/dev/null 2>&1; then
        echo "-- creating system account $VT_SVC (no login, home $VT_OPT)"
        useradd --system --home-dir "$VT_OPT" --shell /usr/sbin/nologin "$VT_SVC"
    fi
}

# vt_ensure_dirs — the tree itself. Idempotent.
vt_ensure_dirs() {
    install -d -m 0755 -o "$VT_SVC" -g "$VT_SVC" "$VT_OPT" "$VT_WWW" "$VT_VAR" \
        "$VT_OPT/.local" "$VT_OPT/.local/share"
    install -d -m 0700 -o root      -g root      "$VT_ETC"
    install -d -m 0755 /etc/vibetop
}

# Keys this function does NOT own but must not destroy. It rewrites the whole
# file every deploy, so an operator's hand-set line is gone the moment someone
# runs Update — a setting that works until the next deploy and then silently
# reverts is worse than one that never worked, because nothing connects the
# symptom to the cause weeks later. Anything documented as hand-settable in the
# generated file below belongs in this list.
VT_ENV_PRESERVE="${VT_ENV_PRESERVE:-VIBETOP_POWER_PLUG VIBETOP_PUSH_CONTACT VIBETOP_SHARE_ROOTS}"

# vt_write_manager_env <admins> — read by vibetop-manager.service via
# EnvironmentFile=-. `admins` may be empty: with no admin named, the
# operator-only surfaces (Update, Claude-usage) are simply unavailable, which is
# the safe default for an unattended install. Everything else is per-user.
# Never clobbers an existing VIBETOP_ADMINS with an empty value.
vt_write_manager_env() {
    local admins="${1:-}" existing="" k v carry=""
    if [ -z "$admins" ] && [ -r "$VT_ENV_FILE" ]; then
        existing="$(sed -n 's/^[[:space:]]*VIBETOP_ADMINS=//p' "$VT_ENV_FILE" | head -1)"
        admins="$existing"
    fi
    if [ -r "$VT_ENV_FILE" ]; then
        for k in $VT_ENV_PRESERVE; do
            v="$(sed -n "s/^[[:space:]]*$k=//p" "$VT_ENV_FILE" | head -1)"
            [ -n "$v" ] && carry="${carry}${k}=${v}"$'\n'
        done
    fi
    install -d -m 0755 /etc/vibetop
    cat > "$VT_ENV_FILE" <<EOF
# Managed by vibetop. Human admin(s) + secret paths for the system tree.
# VIBETOP_ADMINS is a comma-separated list of Linux users who get the
# operator-only surfaces (Update, Claude-usage). Empty = nobody; everything
# else in vibetop is per-user and needs no entry here.
VIBETOP_ADMINS=$admins
ONLYOFFICE_SECRET_FILE=$VT_ETC/onlyoffice.secret
SESSION_SECRET_FILE=$VT_ETC/session.secret
#
# Optional, set by hand (preserved across deploys — see VT_ENV_PRESERVE):
#   VIBETOP_POWER_PLUG=<host>   A Shelly Gen2+ smart plug the machine is
#       plugged into. Adds the WALL row to the Monitor's Power card: the whole
#       box's draw at the socket. Sampled at most once a second and shared by
#       every viewer, so extra watchers cost the device nothing and nobody
#       watching costs it nothing at all. Unset = the card shows CPU/GPU only.
#       NOTE: this is the pre-UI default. Config ▸ Vibetop ▸ Wall power meter
#       sets the same thing without a restart, and once it has been saved there
#       (/var/lib/vibetop/power.json) that file wins and this line is ignored.
#   VIBETOP_SHARE_ROOTS=/data:/srv/media   Extra locations a public share link
#       may point into, besides each user's home (colon-separated absolute
#       paths; the location itself is not shareable, only what is inside it).
#       Files are still read as the sharing user. Unset = home only.
#   VIBETOP_PUSH_CONTACT=mailto:you@example.com   (or an https:// address)
#       The contact sent to a push service with each notification. Apple
#       refuses Web Push without one, so iPhone notifications need it; Google
#       and Mozilla do not. Unset = no contact is sent. Restart the manager
#       after changing it.
EOF
    [ -n "$carry" ] && printf '%s' "$carry" >> "$VT_ENV_FILE"
    chmod 0644 "$VT_ENV_FILE"
}

# vt_installer_env_array — the environment every sub-installer must see so the
# service identity and system paths are used instead of an invoking human's
# $HOME. Sets VT_ENV_ARRAY; an array (not a string) so nothing word-splits.
#     vt_installer_env_array
#     env "${VT_ENV_ARRAY[@]}" ./terminal/install.sh
#
# VIBETOP_ADMINS is in here for a reason. It names the human OPERATOR, which is
# a different identity from APP_USER (the service account) — see the
# operator-vs-service-account trap in CLAUDE.md (Identity model). Omitting it doesn't fail; it
# makes every installer that needs the operator silently fall back to APP_USER.
# That is exactly how the Claude-usage proxy came to run as `vibetop` and write
# its capture into /opt/vibetop/.local/share, where the manager never looks
# (v1.18.4). Read from the manager env file this same library writes, so there is
# ONE authority for who the operator is.
vt_installer_env_array() {
    local admins=""
    [ -r "$VT_ENV_FILE" ] && \
        admins="$(sed -n 's/^[[:space:]]*VIBETOP_ADMINS=//p' "$VT_ENV_FILE" | head -1)"
    VT_ENV_ARRAY=(
        APP_USER="$VT_SVC"
        APP_HOME="$VT_OPT"
        LANDING_DIR="$VT_WWW"
        DST_DIR="$VT_WWW"
        VIBETOP_ADMINS="${VIBETOP_ADMINS:-$admins}"
        SECRET_FILE="$VT_ETC/onlyoffice.secret"
        ONLYOFFICE_SECRET_FILE="$VT_ETC/onlyoffice.secret"
        SESSION_SECRET_FILE="$VT_ETC/session.secret"
        # The optional RTS sibling (shell/install.sh). Empty = the default,
        # $VT_OPT/rts-war beside $VT_APP; carried so `sudo -u` does not drop it.
        RTS_WAR_DIR="${RTS_WAR_DIR:-}"
    )
}

# vt_existing_home_install — echoes the web root of a pre-/opt install if nginx
# is currently serving one out of somebody's home, else nothing. Used so a
# re-run of deploy.sh on a legacy host does NOT silently relocate it (that is
# migrate-to-opt.sh's job, with its backups and secret preservation).
vt_existing_home_install() {
    # The site file is at sites-available/ on Debian and conf.d/ on RHEL — check
    # both, or this silently reports "no existing install" on RPM distros.
    local site root=""
    for site in /etc/nginx/sites-available/vibetop /etc/nginx/conf.d/vibetop.conf; do
        [ -r "$site" ] && break
        site=""
    done
    [ -n "$site" ] || return 0
    root="$(sed -n 's/^[[:space:]]*root[[:space:]]\+\([^;]*\);.*/\1/p' "$site" | head -1)"
    case "$root" in
        /home/*) printf '%s' "$root" ;;
        *) : ;;
    esac
}


# vt_nginx_root [site...] — the web root nginx is ACTUALLY serving, read from the
# live site file, or nothing if there is no vibetop site. This is the only
# authoritative answer: the system layout, a legacy home install and a custom
# LANDING_DIR all end up here, and guessing from $SUDO_USER instead is how
# `sudo ./uninstall.sh` came to print "Removed: ... web root" on a prod host
# while /opt/vibetop/vibetop-www was never touched.
# The site file is at sites-available/ on Debian and conf.d/ on RHEL.
vt_nginx_root() {
    local site root=""
    local sites=("$@")
    [ ${#sites[@]} -gt 0 ] || sites=(/etc/nginx/sites-available/vibetop
                                     /etc/nginx/conf.d/vibetop.conf)
    for site in "${sites[@]}"; do
        [ -r "$site" ] || continue
        root="$(sed -n 's/^[[:space:]]*root[[:space:]]\+\([^;]*\);.*/\1/p' "$site" | head -1)"
        [ -n "$root" ] && { printf '%s' "$root"; return 0; }
    done
    return 1
}

# vt_is_web_root <dir> — true only for something that really looks like a
# DEPLOYED vibetop web root. The sole gate in front of `rm -rf`, so it is
# deliberately paranoid: right name, deep enough not to be a system directory,
# and actually containing a deployed shell. An unrecognised value must make the
# caller delete NOTHING and say so, never fall back to a guess.
vt_is_web_root() {
    local d="${1:-}"
    [ -n "$d" ] || return 1
    case "$d" in */vibetop-www|*/vibetop-www/|*/www|*/www/) ;; *) return 1 ;; esac
    d="${d%/}"
    [ -d "$d" ] || return 1
    # /www and /opt/www are too shallow to be anything but a mistake.
    [ "$(printf '%s' "$d" | tr -cd / | wc -c)" -ge 2 ] || return 1
    [ -e "$d/index.html" ] || [ -e "$d/sw.js" ] || return 1
}
