#!/usr/bin/env bash
# One-command deploy for vibetop: persistent ttyd terminals behind nginx.
#
# Usage:
#   ./install.sh                  # full install with defaults
#   ./install.sh --dry-run        # show what would happen, change nothing
#
# Configurable via env vars (all optional):
#   MAX_INSTANCES    max terminal slots in nginx map             (default 50)
#   APP_USER         system user that owns the shells            (default: invoking user)
#   APP_DIR          where ttyd-run.sh lives                     (default: script dir)
#   BASE_PORT        loopback port base; tN -> BASE_PORT+N       (default 7680)
#   X11_DISPLAY     xpra X display exported into terminal shells (default :98)
#   NGINX_SITE_NAME  filename under sites-available              (default vibetop)
#   LANDING_DIR      where the landing index.html goes           (default ~APP_USER/vibetop-www)
#   INSTALL_DEPS     install ttyd/nginx via apt                  (default 1)
#   INSTALL_SYSTEMD  render & enable systemd units               (default 1)
#   INSTALL_NGINX    write & enable nginx site                   (default 1)
#   SCROLLBACK       xterm.js scrollback lines                   (default 50000)
#   INSTALL_LANDING  write landing page (1=skip if exists, force=overwrite, 0=off) (default 0)
#   DRY_RUN          print actions without executing them        (default 0)

set -euo pipefail

MAX_INSTANCES="${MAX_INSTANCES:-50}"
# Upstream ttyd, used only where the distro has no package (Debian, RPM distros).
# 1.7.7 is what this project already runs, and the nginx sub_filter anchor
# ('fontSize:13,' in ttyd's bundled JS) is verified against it — bumping this
# means re-checking that the scrollback/cursor injection still lands.
TTYD_VERSION="${TTYD_VERSION:-1.7.7}"
TTYD_BIN="${TTYD_BIN:-/usr/local/bin/ttyd}"
APP_USER="${APP_USER:-${SUDO_USER:-$(id -un)}}"
APP_DIR="${APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)}"
# The Terminal APP (front end, per-user runtime and its unit templates) lives with
# the other apps; this installer stays in server/ because it also generates the
# GLOBAL nginx site config, which is nobody's app. Two directories, two @APP_DIR@
# substitutions — the manager unit points here, the session/ttyd units point there.
TERM_APP_DIR="${TERM_APP_DIR:-$(cd "$APP_DIR/../apps/everyday/terminal" && pwd)}"
# Everything that differs between distro families (package names, nginx layout,
# PAM stack names, SELinux) lives in one place — see tools/lib/osdeps.sh.
# shellcheck source=../tools/lib/osdeps.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/tools/lib/osdeps.sh"
BASE_PORT="${BASE_PORT:-7680}"
NGINX_SITE_NAME="${NGINX_SITE_NAME:-vibetop}"
APP_HOME="$(getent passwd "$APP_USER" | cut -d: -f6)"
# xpra X display the session shells export (so X11 apps started from a terminal
# render on the X11 desktop). Matches apps/everyday/browser/install.sh's X11_DISPLAY_NUM (:98).
X11_DISPLAY="${X11_DISPLAY:-:98}"
LANDING_DIR="${LANDING_DIR:-$APP_HOME/vibetop-www}"
INSTALL_DEPS="${INSTALL_DEPS:-1}"
DEPS_ONLY=0
INSTALL_SYSTEMD="${INSTALL_SYSTEMD:-1}"
INSTALL_NGINX="${INSTALL_NGINX:-1}"
SCROLLBACK="${SCROLLBACK:-50000}"
INSTALL_LANDING="${INSTALL_LANDING:-0}"
DRY_RUN="${DRY_RUN:-0}"
RENDER_ONLY=0
BROWSER_PROXY_CONFIG="${BROWSER_PROXY_CONFIG:-/etc/vibetop/browser-proxy.json}"
# TLS on the LAN: with multi-user login, a Linux password is POSTed to /api/login,
# so LAN clients must not use plain http. We serve https on :443 (self-signed by
# default; override with TLS_CERT/TLS_KEY) and redirect LAN http->https on the
# credential-entry pages only. Loopback (the cloudflared tunnel, which terminates
# TLS at Cloudflare's edge, and local tooling) and the Docker->host OnlyOffice
# callback stay on http. Disable with ENABLE_TLS=0 (then LAN logins are cleartext).
#
# Host-local deploy overrides: a root-owned /etc/vibetop/deploy.env (not in git)
# is sourced here so a host can persist a choice like ENABLE_TLS=0 across plain
# `./deploy.sh` runs (and in-app Updates) without re-passing the flag. Explicit
# env vars still win — the file should use `${VAR:-default}` assignment so it
# only sets a default when the var is unset (see the file the installer writes).
[ -r /etc/vibetop/deploy.env ] && . /etc/vibetop/deploy.env
ENABLE_TLS="${ENABLE_TLS:-1}"
TLS_DIR="${TLS_DIR:-/etc/vibetop/tls}"
TLS_CERT="${TLS_CERT:-$TLS_DIR/cert.pem}"
TLS_KEY="${TLS_KEY:-$TLS_DIR/key.pem}"

for arg in "$@"; do
    case "$arg" in
        --render-only) RENDER_ONLY=1 ;;
        --deps-only) DEPS_ONLY=1; INSTALL_DEPS=1 ;;
        --dry-run|-n) DRY_RUN=1 ;;
        --help|-h)
            sed -n '2,22p' "$0" | sed 's/^# \{0,1\}//'
            exit 0 ;;
        *) echo "unknown flag: $arg" >&2; exit 2 ;;
    esac
done

# Pure rendering entry point shared by normal install and Browser Lite staging.
# Dispatch before any install, mkdir, nginx write, or systemd operation.
render_nginx_site() {
    lan_map=""; tls_listen=""; tls_redirect_if=""
    # Cache-buster for the injected terminal-kbd.js, derived from its CONTENT.
    # Editing the file changes the hash → the ?v= changes → browsers (and the
    # service worker) fetch the new copy. This makes "forgot to bump the version"
    # impossible — the whole reason a stale injected script could ever ship.
    KBD_VER=$([ -f "$TERM_APP_DIR/terminal-kbd.js" ] && md5sum "$TERM_APP_DIR/terminal-kbd.js" | cut -c1-10 || echo 0)
    PROFILE_VER=$(md5sum "$TERM_APP_DIR/terminal-profile.js" | cut -c1-10)
    HTTP_VER=$(md5sum "$TERM_APP_DIR/terminal-http.js" | cut -c1-10)
    RESUME_VER=$(md5sum "$TERM_APP_DIR/terminal-resume.js" | cut -c1-10)
    CLIP_VER=$(md5sum "$TERM_APP_DIR/terminal-clipboard.js" | cut -c1-10)
    CONN_VER=$(md5sum "$TERM_APP_DIR/terminal-connection.js" | cut -c1-10)
    # kbd-input.js — the DOM-free, unit-tested input/IME state machine terminal-kbd.js
    # depends on (must load BEFORE it). Same content-hash cache-buster convention.
    KBDIN_VER=$([ -f "$TERM_APP_DIR/lib/kbd-input.js" ] && md5sum "$TERM_APP_DIR/lib/kbd-input.js" | cut -c1-10 || echo 0)

    if [ "$ENABLE_TLS" = 1 ]; then
        lan_map="# Non-loopback (LAN) clients — used to upgrade cleartext logins to https.
map \$remote_addr \$vt_is_lan {
    default 1;
    127.0.0.1 0;
    ::1 0;
}

"
        tls_listen="    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    ssl_certificate $TLS_CERT;
    ssl_certificate_key $TLS_KEY;
    ssl_protocols TLSv1.2 TLSv1.3;
"
        # A LAN client on http reaching a credential-entry page -> https. \$vt_up
        # is 'http1' only for http + non-loopback, so the tunnel (loopback) and the
        # Docker->host OnlyOffice callback are never redirected. Injected into the
        # shell-entry and login locations only (not /api).
        tls_redirect_if="        set \$vt_up \"\$scheme\$vt_is_lan\";
        if (\$vt_up = \"http1\") { return 301 https://\$host\$request_uri; }
"
    else
        echo "   NOTE: TLS disabled — LAN logins send the Linux password over cleartext http." >&2
    fi

    # 4b. Build port map for terminal routing
    map_entries=""
    for i in $(seq 1 "$MAX_INSTANCES"); do
        map_entries+="    ~^/t${i}(/|\$)  $((BASE_PORT + i));
"
    done

    # Keep the map and its use in this same generated file. Removing an optional
    # Browser Lite vhost must never leave nginx with an undefined variable.
    browser_host_map='map $host $vt_browser_main_host_allowed { default 1; }'
    if [[ -f "$BROWSER_PROXY_CONFIG" ]]; then
        browser_host_map="$(python3 - "$APP_DIR" "$BROWSER_PROXY_CONFIG" <<'PY'
import json, socket, sys
sys.path.insert(0, sys.argv[1])
from browser_proxy_nginx import main_host_map
with open(sys.argv[2]) as stream:
    config = json.load(stream)
print(main_host_map(config['mainOrigins'], [socket.gethostname(), *config.get('localHosts', [])]))
PY
)"
    fi
    site_config="${lan_map}# Trust the external scheme only from the local tunnel/reverse proxy.
map \$remote_addr:\$http_x_forwarded_proto \$vt_external_scheme {
    default \$scheme;
    \"127.0.0.1:https\" https;
    \"::1:https\" https;
}
$browser_host_map

# Terminal port map: /tN/ -> port BASE_PORT+N
map \$uri \$term_port {
    default \"\";
$map_entries}

server {
    listen 80 default_server;
    listen [::]:80 default_server;
$tls_listen    server_name _;
    if (\$vt_browser_main_host_allowed = 0) { return 421; }

    # Don't advertise the nginx version in Server: / error pages.
    server_tokens off;

    root $LANDING_DIR;
    index index.html;

    location / {
        try_files \$uri \$uri/ =404;
        add_header Cache-Control 'no-cache, no-store' always;
        # nginx gzips text/html implicitly, and nginx.conf ships gzip_types
        # COMMENTED OUT — so every .js and .css in the web root went over the
        # wire raw. That is ~300KB per cold desktop load (shared modules, the
        # xpra/ttyd patch scripts) and 2.2MB for the RTS game's 117 plain
        # scripts, all of which compress ~3x. Invisible on the LAN; the whole
        # cost over the Cloudflare tunnel on a phone. Static files only — the
        # sub_filter locations below re-gzip separately, after filtering, since
        # sub_filter needs a plain upstream body.
        gzip on;
        gzip_types text/javascript application/javascript text/css application/json image/svg+xml;
        gzip_min_length 1024;
        # Security headers on the shell/static HTML. frame-ancestors 'self'
        # blocks external sites from framing the desktop (clickjacking); the
        # desktop frames its own same-origin app pages, so it's unaffected.
        # (nginx drops INHERITED add_headers in any location that sets its own,
        # so these live here next to the existing Cache-Control rather than at
        # server scope where the proxy locations' own add_headers would void them.)
        add_header X-Content-Type-Options 'nosniff' always;
        add_header Referrer-Policy 'same-origin' always;
        add_header Content-Security-Policy \"frame-ancestors 'self'\" always;
    }

    # --- Auth gate (multi-user Option B) ---------------------------------
    # Every protected surface delegates to the manager's /api/authcheck: 200 for a
    # valid Linux session cookie (or an allowlisted public path), else 401. The
    # manager owns the public-path allowlist (login/health/OnlyOffice callbacks),
    # so nginx needs only this one internal endpoint + auth_request lines.
    # (Loopback admin tooling hits 127.0.0.1:$BASE_PORT directly, bypassing nginx
    # and this gate — watchdog/doctor/smoke-test are unaffected.)
    location = /internal/authcheck {
        internal;
        # auth_request runs this subrequest for EVERY protected request, and
        # nginx size-checks the main request's body against THIS location's
        # client_max_body_size (default 1M) even though the body is never
        # forwarded here (proxy_pass_request_body off). Without a raised limit,
        # any upload >1M gets the auth subrequest 413'd -> the whole request
        # 500s (\"auth request unexpected status: 413\"). /api/ already allows 5G,
        # so match it here; the body isn't sent to the manager regardless.
        client_max_body_size 5G;
        proxy_pass http://127.0.0.1:$BASE_PORT/api/authcheck;
        proxy_pass_request_body off;
        proxy_set_header Content-Length \"\";
        proxy_set_header X-Original-URI \$request_uri;
        proxy_set_header X-Original-Upgrade \$http_upgrade;
        proxy_set_header X-Original-Method \$request_method;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$vt_external_scheme;
        proxy_set_header Host \$http_host;
        proxy_set_header Origin \$http_origin;
    }
    # Carry where they were headed so a top-level deep link (/terminals/, /files/)
    # comes back after sign-in instead of dumping everyone on the desktop. A FRAMED
    # 401 lands here too, but login.html drops ?next= when it promotes sign-in to
    # the top window — the framed sub-resource must never become the whole page.
    location @login { return 302 /login.html?next=\$request_uri; }

    # The login page — public (no auth), but LAN clients are upgraded to https so
    # the password POST isn't sent in cleartext.
    location = /login.html {
$tls_redirect_if        add_header Cache-Control 'no-cache, no-store' always;
        # This exact-match location carries its own add_header, so nginx drops every
        # header inherited from the prefix location / block — the ONE page that takes
        # a Linux password would otherwise be framable by any origin (clickjacked
        # credential capture). 'self' still allows the same-origin framing that
        # login.html's own guard busts out of.
        # (No backticks anywhere in this string: it is double-quoted shell, so a
        # backtick is command substitution, not punctuation. That is what broke the
        # v1.19.30 deploy — 'location: command not found', config silently truncated.)
        add_header X-Content-Type-Options 'nosniff' always;
        add_header Referrer-Policy 'same-origin' always;
        add_header Content-Security-Policy \"frame-ancestors 'self'\" always;
        try_files /login.html =404;
    }

    # The desktop shell entry. Unauthenticated -> login. (Static assets are served
    # by the prefix location / above and stay public; their DATA is gated at /api.)
    location = / {
$tls_redirect_if        auth_request /internal/authcheck;
        error_page 401 = @login;
        add_header Cache-Control 'no-cache, no-store' always;
        add_header X-Content-Type-Options 'nosniff' always;
        add_header Referrer-Policy 'same-origin' always;
        add_header Content-Security-Policy \"frame-ancestors 'self'\" always;
        try_files /index.html =404;
    }

    location = /terminals { return 301 /terminals/; }
    location = /terminals/ {
        auth_request /internal/authcheck;
        error_page 401 = @login;
        add_header Cache-Control 'no-cache, no-store' always;
        rewrite ^ /terminals.html break;
    }

    # On the LAN there's no Cloudflare in front, so the desktop's logout link
    # (/cdn-cgi/access/logout) reaches this origin and would 404. Serve a
    # friendly signed-out page instead. Over the tunnel Cloudflare handles
    # /cdn-cgi/* at its edge, so this block never runs there.
    location = /cdn-cgi/access/logout {
        add_header Cache-Control 'no-cache, no-store' always;
        rewrite ^ /loggedout.html break;
    }

    # Terminal manager & system status API
    location /api/ {
        # Gate on a valid session; the manager allowlists the public API paths
        # (login/health/OnlyOffice callbacks), so a 401 here is a real deny for a
        # browser XHR (JS reads the 401 and redirects to login itself).
        auth_request /internal/authcheck;
        proxy_pass http://127.0.0.1:$BASE_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$vt_external_scheme;   # so a share link gets the right scheme
        client_max_body_size 5G;       # allow large /api/upload posts
        proxy_request_buffering off;   # stream upload body to the manager
        proxy_read_timeout 3600;

        # Status JSON is a few KB and polled every few seconds; gzip shrinks
        # it ~4x (nginx won't gzip proxied responses without gzip_proxied).
        gzip on;
        gzip_proxied any;
        gzip_types application/json;
        gzip_min_length 256;
    }

    # Public file-share links (Files app) -> manager. This is the ONE path meant to
    # be reachable WITHOUT auth (the /s/<token> capability is the gate). On the LAN
    # nginx is the only gate, so it just works; over the Cloudflare tunnel you must
    # add an Access Bypass app (rule Everyone) scoped to /s/ (see tunnel/README.md),
    # or the link hits the login page. Read-only downloads: buffering off so a large
    # file/zip streams straight through instead of spooling in nginx.
    location /s/ {
        # See conf.d/vibetop-upgrade.conf for the zones. burst+nodelay so a page
        # of thumbnails or a double-click is absorbed rather than rejected; the
        # manager's per-token semaphore is what actually stops a folder-zip flood.
        limit_req zone=vt_share_req burst=60 nodelay;
        limit_conn vt_share_conn 12;
        limit_req_status 429;
        limit_conn_status 429;
        proxy_pass http://127.0.0.1:$BASE_PORT;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-Proto \$vt_external_scheme;
        proxy_buffering off;
        proxy_read_timeout 3600;
    }

    # Dynamic terminal routing: /tN/ -> the PER-USER ttyd port. The authcheck
    # subrequest resolves the logged-in user's terminal N (starting it on demand)
    # and returns it in X-Term-Port, which we route to. (The \$term_port map above
    # is retained but unused — routing is by identity now, not by N alone.)
    location ~ ^/t(\d+)/(.*)$ {
        auth_request /internal/authcheck;
        auth_request_set \$tport \$upstream_http_x_term_port;
        error_page 401 = @login;
        proxy_pass http://127.0.0.1:\$tport;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$connection_upgrade;
        proxy_set_header Host \$http_host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header Accept-Encoding \"\";
        proxy_read_timeout 86400;
        proxy_send_timeout 86400;
        proxy_buffering off;
        # Never let the browser cache the /tN/ page — it carries the sub_filter
        # injections (clipboard, reconnect, mobile kbd), so a stale cache means a
        # reload silently keeps old behaviour.
        add_header Cache-Control 'no-store' always;

        # ttyd's page is a single ~240KB HTML (xterm.js inlined), served
        # uncompressed because sub_filter needs a plain upstream body. Re-gzip
        # the filtered output to the client — on slow/mobile links the
        # uncompressed page was the terminal's whole time-to-content.
        # WebSocket frames are unaffected.
        gzip on;
        gzip_proxied any;
        # text/html is ALWAYS gzipped by nginx and is implicit in gzip_types;
        # naming it emits a duplicate-MIME-type warning on every config test.
        # (No backticks in this heredoc: it is a double-quoted shell string, so
        # they would run as command substitution at install time.)
        gzip_types text/javascript application/javascript text/css application/json;
        gzip_min_length 1024;

        # Expose ttyd's connection owner for recovery without a frame reload.
        sub_filter 'this.terminal=new' '(window.__vibetopTtyd=this),this.terminal=new';
        sub_filter 'fontSize:13,' 'fontSize:13,scrollback:$SCROLLBACK,cursorStyle:\"bar\",cursorInactiveStyle:\"bar\",';
        sub_filter '</head>' '<script>(function(){var isMac=/Mac/.test(navigator.platform);var isTouch=window.matchMedia&&window.matchMedia(\"(pointer: coarse)\").matches;var blockTa=true;var _ec=document.execCommand.bind(document);document.execCommand=function(c){if(c===\"copy\"&&!window.__allowCopy)throw 0;return _ec.apply(document,arguments)};if(isTouch){document.addEventListener(\"focusin\",function(e){var t=e.target;if(blockTa&&t&&t.classList&&t.classList.contains(\"xterm-helper-textarea\")){var o=window.__termOverlay;if(window.__termArmed&&o&&document.activeElement!==o){window.__termBouncing=1;try{o.focus({preventScroll:true})}catch(_){try{o.focus()}catch(__){t.blur()}}window.__termBouncing=0}else{t.blur()}}},true)}function copySelection(){var t=window.term;if(!t||!t.hasSelection())return;var s=t.getSelection();if(!s)return;var ta=document.querySelector(\".xterm-helper-textarea\");if(ta){ta.value=s;blockTa=false;ta.select();try{window.__allowCopy=true;document.execCommand(\"copy\")}finally{window.__allowCopy=false;blockTa=true;ta.value=\"\"}}}var check=setInterval(function(){if(!window.term)return;clearInterval(check);var t=window.term;t.attachCustomKeyEventHandler(function(e){if(e.type!==\"keydown\")return true;var mod=isMac?e.metaKey:e.ctrlKey;if(!mod||e.shiftKey||e.altKey)return true;if(isMac&&e.ctrlKey)return true;if(e.key===\"c\"){if(t.hasSelection()){copySelection();t.clearSelection();e.preventDefault();return false}if(isMac){e.preventDefault();return false}return true}if(e.key===\"v\"||e.key===\"V\"){if(!isMac)return false;var ta=document.querySelector(\".xterm-helper-textarea\");if(ta){ta.value=\"\";ta.focus()}return true}return true})},100);document.addEventListener(\"auxclick\",function(e){if(e.button!==1)return;e.preventDefault();var ta=document.querySelector(\".xterm-helper-textarea\");if(ta){ta.value=\"\";ta.focus()}});function sendToBrowser(u){fetch(\"/api/browser/open\",{method:\"POST\",headers:{\"Content-Type\":\"application/json\"},body:JSON.stringify({url:u})});try{window.top.postMessage({type:\"switch-to-browser\"},\"*\")}catch(e){}}var wo=window.open;window.open=function(u){if(u&&(u.startsWith(\"http://\")||u.startsWith(\"https://\"))){sendToBrowser(u);return null}if(!u){return{opener:null,location:Object.defineProperty({},\"href\",{set:function(v){sendToBrowser(v)}})}}return wo.apply(this,arguments)}})();</script><script src=\"/terminal-profile.js?v=${PROFILE_VER}\"></script><script src=\"/terminal-http.js?v=${HTTP_VER}\"></script><script src=\"/terminal-connection.js?v=${CONN_VER}\"></script><script src=\"/terminal-resume.js?v=${RESUME_VER}\"></script><script src=\"/terminal-clipboard.js?v=${CLIP_VER}\"></script><script src=\"/coach.js\"></script><script src=\"/kbd-input.js?v=${KBDIN_VER}\"></script><script src=\"/terminal-kbd.js?v=${KBD_VER}\"></script></head>';
        sub_filter_once off;
    }
    location ~ ^/t(\d+)$ { return 301 \$scheme://\$host/t\$1/; }

    # Sibling projects (e.g. vibetop-browser) drop /etc/nginx/snippets/vibetop-extras.d/*.conf
    # to add their own location blocks without modifying this file.
    include /etc/nginx/snippets/vibetop-extras.d/*.conf;
}
"
    if [[ -f "$BROWSER_PROXY_CONFIG" ]]; then
        site_config="$(printf '%s\n' "$site_config" | python3 -c '
import json, socket, sys
sys.path.insert(0, sys.argv[1])
from browser_proxy_nginx import update_browser_site
with open(sys.argv[2]) as stream:
    config = json.load(stream)
print(update_browser_site(sys.stdin.read(), config, [socket.gethostname(), socket.getfqdn()]), end="")
' "$APP_DIR" "$BROWSER_PROXY_CONFIG")"
    fi
}

if (( RENDER_ONLY )); then
    render_nginx_site
    printf '%s\n' "$site_config"
    exit 0
fi

# Serialize the main-site writer with Browser Lite activation. Dry/render modes
# never acquire or create locks. A pending watchdog owns the previous snapshot.
if (( INSTALL_NGINX && ! DRY_RUN && ! DEPS_ONLY )); then
    if [ "$(id -u)" != 0 ]; then
        exec sudo -E env APP_USER="$APP_USER" bash "$0" "$@"
    fi
    install -d -m 0755 /var/lib/vibetop/browser-proxy-deploy
    exec {VT_DEPLOY_LOCK_FD}>/var/lib/vibetop/browser-proxy-deploy/install.lock
    flock -w 60 -x "$VT_DEPLOY_LOCK_FD"
    if [ -e /var/lib/vibetop/browser-proxy-deploy/pending.json ]; then
        python3 - "$APP_DIR" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
from browser_proxy_deploy import production_activation
production_activation().recover_pending()
PY
    fi
    # Validate optional inputs before the first unrelated installation mutation.
    render_nginx_site >/dev/null
fi

if ! id "$APP_USER" >/dev/null 2>&1; then
    echo "APP_USER '$APP_USER' does not exist on this system" >&2
    exit 1
fi
if ! [ -f "$TERM_APP_DIR/ttyd-run.sh" ]; then
    echo "ttyd-run.sh not found under APP_DIR=$APP_DIR" >&2
    exit 1
fi

run() {
    if (( DRY_RUN )); then
        printf '+ %s\n' "$*"
    else
        "$@"
    fi
}

write_root() {
    local dest="$1"
    if (( DRY_RUN )); then
        echo "+ write -> $dest"
        sed 's/^/    | /'
    else
        sudo tee "$dest" >/dev/null
    fi
}
# Write an nginx conf from stdin only if it actually differs, and flag a single
# reload at the end. Skipping no-op writes means a re-run/self-update that
# doesn't change the config won't reload nginx — which would otherwise sever
# every live terminal/Browser WebSocket and force a reconnect storm.
NGINX_DIRTY=0
# Returns 1 when it changed the file. It's used in a pipe (subshell), so a global
# set inside wouldn't reach the parent — the caller captures the change as the
# pipe exit status:  <render> | nginx_write "$dest" || NGINX_DIRTY=1
nginx_write() {
    local dest="$1" tmp bak; tmp="$(mktemp)"; cat >"$tmp"
    if ! [ -s "$tmp" ]; then echo "nginx_write: refusing to write EMPTY config to $dest (upstream render failed?)" >&2; rm -f "$tmp"; return 0; fi
    if [ -f "$dest" ] && cmp -s "$tmp" "$dest"; then rm -f "$tmp"; return 0; fi
    if (( DRY_RUN )); then echo "+ nginx: would update $dest"; rm -f "$tmp"; return 1; fi

    # VALIDATE, AND ROLL BACK IF INVALID. Callers validate with `nginx -t` only
    # AFTER this function has already installed the file, so a config that fails
    # to parse stayed on disk: the RUNNING nginx is unaffected (it holds the old
    # config in memory), so the host looks perfectly healthy — until the next
    # `systemctl restart nginx`, i.e. a reboot, when nginx does not come up AT
    # ALL. The operator then sees a total outage whose cause was an update days
    # earlier that printed one red line.
    #
    # nginx -t validates the whole tree, so a file cannot be tested in isolation:
    # install it, test, and put the old one back if it does not parse.
    bak=""
    # `sudo cp`, not `sudo cat > "$bak"`: the redirect is performed by the
    # invoking shell, not by sudo (shellcheck SC2024). cp writes into the
    # already-created mktemp file, so it stays owned by the invoking user and
    # the later `rm -f` works without sudo.
    if [ -f "$dest" ]; then bak="$(mktemp)"; sudo cp "$dest" "$bak"; fi
    sudo install -m 0644 "$tmp" "$dest"
    rm -f "$tmp"
    if ! sudo nginx -t >/dev/null 2>&1; then
        echo "nginx_write: $dest does NOT parse — reverting so it cannot break the next restart" >&2
        sudo nginx -t 2>&1 | sed 's/^/    /' >&2
        if [ -n "$bak" ]; then sudo install -m 0644 "$bak" "$dest"; else sudo rm -f "$dest"; fi
        rm -f "$bak"
        # A MARKER FILE, not a variable: nginx_write is always invoked as the
        # right-hand side of a pipe (`<render> | nginx_write "$dest"`), so it runs
        # in a SUBSHELL and any variable it sets is lost — which is exactly why
        # the existing contract signals "changed" through the return code. A file
        # crosses the subshell boundary.
        : > "$NGINX_FAIL_MARK"
        return 0            # nothing changed on disk, so nothing to reload
    fi
    rm -f "$bak"
    return 1
}
NGINX_FAIL_MARK="$(mktemp -u /tmp/vt-nginx-fail.XXXXXX)"
trap 'rm -f "$NGINX_FAIL_MARK"' EXIT

cat <<EOF
vibetop install
  max instances : $MAX_INSTANCES       (ports $((BASE_PORT+1))..$((BASE_PORT+MAX_INSTANCES)))
  user          : $APP_USER
  app dir       : $APP_DIR
  nginx site    : $NGINX_SITE_NAME
  landing dir   : $LANDING_DIR
  deps          : $INSTALL_DEPS    systemd: $INSTALL_SYSTEMD    nginx: $INSTALL_NGINX    landing: $INSTALL_LANDING
  dry run       : $DRY_RUN
EOF
echo

# 1. Dependencies ------------------------------------------------------------
# ttyd is handled separately from nginx/acl: it is in Ubuntu's `universe` but has
# NO package in Debian ("E: Package 'ttyd' has no installation candidate"), which
# meant a distro we document as supported did not install at all. So prefer the
# distro package and fall back to the pinned upstream static binary — the portable
# answer for any distro whose repos lack it (the same pattern the Files installer
# used for the FileBrowser binary, before that app was retired).
install_ttyd_binary() {
    local arch url sums tmp want got
    case "$(uname -m)" in
        x86_64)  arch=x86_64 ;;
        aarch64|arm64) arch=aarch64 ;;
        armv7l)  arch=armhf ;;
        armv6l)  arch=arm ;;
        i386|i686) arch=i686 ;;
        s390x)   arch=s390x ;;
        *) echo "no upstream ttyd build for $(uname -m) — install ttyd manually" >&2; return 1 ;;
    esac
    url="https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/ttyd.${arch}"
    if (( DRY_RUN )); then echo "+ download $url -> $TTYD_BIN (checksum-verified)"; return 0; fi
    tmp="$(mktemp)"
    curl -fsSL "$url" -o "$tmp" || { echo "ttyd download failed: $url" >&2; rm -f "$tmp"; return 1; }
    # Verify against the release's SHA256SUMS — this is a curl-to-root-binary, so
    # an unverified download would be a supply-chain hole.
    sums="$(curl -fsSL "https://github.com/tsl0922/ttyd/releases/download/${TTYD_VERSION}/SHA256SUMS" 2>/dev/null || true)"
    want="$(printf '%s\n' "$sums" | awk -v f="ttyd.$arch" '$2==f || $2=="*"f {print $1}' | head -1)"
    got="$(sha256sum "$tmp" | awk '{print $1}')"
    if [ -n "$want" ] && [ "$want" != "$got" ]; then
        echo "ttyd checksum mismatch (want $want, got $got) — refusing to install" >&2
        rm -f "$tmp"; return 1
    fi
    [ -n "$want" ] || echo "WARN: no SHA256SUMS entry for ttyd.$arch; installing unverified" >&2
    sudo install -m 0755 "$tmp" "$TTYD_BIN" && rm -f "$tmp"
}

if (( INSTALL_DEPS )); then
    echo "== installing packages ($VT_FAMILY: ${VT_OS_ID:-unknown} ${VT_OS_VER:-}) =="
    run vt_pkg_refresh
    run vt_enable_epel
    run vt_pkg_install nginx acl python3 openssl
    if command -v ttyd >/dev/null 2>&1; then
        echo "== ttyd already present ($(command -v ttyd)) =="
    elif (( DRY_RUN )) || vt_pkg_available ttyd; then
        run vt_pkg_install ttyd
        echo "== installed ttyd from the distro repo =="
    else
        # Debian has no ttyd package at all; EL has it only via EPEL. Falling
        # back keeps the install working wherever the repos come up short.
        echo "== no ttyd package here; installing upstream $TTYD_VERSION binary =="
        install_ttyd_binary
    fi
fi

if (( ! DRY_RUN )); then vt_require_commands nginx setfacl python3 openssl ttyd; fi
if (( DEPS_ONLY )); then exit 0; fi

# 2. ttyd-run.sh executable bit ---------------------------------------------
run chmod +x "$TERM_APP_DIR/ttyd-run.sh" "$TERM_APP_DIR/vibetop-session" "$TERM_APP_DIR/vibetop-termweb"

# 2b. World-readable copies of the per-user helper scripts -------------------
# Multi-user: a terminal runs AS the logged-in user via systemd-run, so the
# scripts it execs (vibetop-session, ttyd-run.sh) must be reachable by EVERY
# user — not inside the operator's 0750 home where the checkout lives (a
# non-owner gets 203/EXEC "Permission denied"). Install root-owned 0755 copies to
# a shared dir the manager execs from (TERM_HELPER_DIR). Re-copied on every deploy
# (incl. the in-app Update) so they track the checkout.
run sudo install -d -m 0755 /usr/local/lib/vibetop
run sudo install -m 0755 "$TERM_APP_DIR/vibetop-session" /usr/local/lib/vibetop/vibetop-session
run sudo install -m 0755 "$TERM_APP_DIR/ttyd-run.sh" /usr/local/lib/vibetop/ttyd-run.sh
run sudo install -m 0755 "$TERM_APP_DIR/vibetop-termweb" /usr/local/lib/vibetop/vibetop-termweb
run sudo install -m 0644 "$TERM_APP_DIR/terminal-page.src.html" /usr/local/lib/vibetop/terminal-page.src.html
# Must follow the installs: restorecon only relabels files that exist. Without
# this the per-user session unit fails 203/EXEC on SELinux hosts.
run vt_selinux_label_helpers /usr/local/lib/vibetop
# xdg-open shim: ahead of /usr/bin on PATH + used as $BROWSER in terminals, so a
# CLI "open a browser" (OAuth logins) opens in the user's vibetop Browser. Defers
# to the real /usr/bin/xdg-open outside vibetop terminals (no VIBETOP_SESSION).
run sudo install -m 0755 "$TERM_APP_DIR/xdg-open-shim.sh" /usr/local/bin/xdg-open

# real-bus shim for SNAP browsers. The vibetop terminal points D-Bus at the private
# activation-free bus so GNOME/GTK apps launch fast; snaps can't use that bus (they
# need org.freedesktop.systemd1 for a transient scope), so /usr/local/bin/{firefox,
# chromium} (ahead of /snap/bin) hand them the REAL user bus. Only shadow a name
# that is actually a snap here, so a non-snap firefox/chromium is left untouched.
run sudo install -m 0755 "$TERM_APP_DIR/realbus-shim.sh" /usr/local/lib/vibetop/realbus-shim.sh
for snapapp in firefox chromium; do
    if [[ -x "/snap/bin/$snapapp" ]]; then
        run sudo ln -sf /usr/local/lib/vibetop/realbus-shim.sh "/usr/local/bin/$snapapp"
    else
        # not a snap: remove any stale shim so we never shadow a real binary
        [[ -L "/usr/local/bin/$snapapp" ]] && run sudo rm -f "/usr/local/bin/$snapapp"
    fi
done

# 3. systemd unit templates --------------------------------------------------
if (( INSTALL_SYSTEMD )); then
    # Terminals are per-user units the manager starts itself. The templates from before multi-user
    # ran a terminal as the SERVICE account on a port any local process could open: gone.
    for unit in vibetop-ttyd@ vibetop-session@; do
        if [ -e "/etc/systemd/system/$unit.service" ]; then
            run sudo systemctl stop "$unit*.service" 2>/dev/null || true
            run sudo rm -f "/etc/systemd/system/$unit.service"
        fi
    done

    # Terminal manager API
    rendered="$(sed \
        -e "s|@APP_DIR@|$APP_DIR|g" \
        -e "s|@BASE_PORT@|$BASE_PORT|g" \
        "$APP_DIR/systemd/vibetop-manager.service")"
    echo "$rendered" | write_root "/etc/systemd/system/vibetop-manager.service"

    run sudo systemctl daemon-reload

    # 3b. PAM service for the manager's Linux-account login (/api/login). Without
    # this file, PAM's service name "vibetop" falls back to /etc/pam.d/other,
    # whose policy is host-dependent. Delegate to the host's standard stacks
    # (same effective policy as console login). Only auth+account are needed —
    # the manager calls pam_authenticate + pam_acct_mgmt, no session/password.
    # The stack NAMES are distro-specific: Debian has common-auth/common-account,
    # RHEL/Fedora have system-auth/password-auth and no common-* at all. Writing
    # the Debian names on RHEL makes every login 401 with
    # "_pam_load_conf_file: unable to open config for common-auth".
    printf '%s\n' \
        '# Managed by vibetop server/install.sh — Linux-account login for /api/login.' \
        "auth     include $(vt_pam_auth_stack)" \
        "account  include $(vt_pam_account_stack)" \
        | write_root "/etc/pam.d/vibetop"
fi

# 4. nginx config ------------------------------------------------------------
if (( INSTALL_NGINX )); then
    echo "== installing nginx config =="

    # 4a. $connection_upgrade map (only if not defined elsewhere)
    if sudo grep -rqsE 'map[[:space:]]+\$http_upgrade[[:space:]]+\$connection_upgrade' /etc/nginx/; then
        echo "   connection_upgrade map already defined elsewhere — skipping"
    else
        cat "$APP_DIR/nginx/vibetop-upgrade.conf" \
            | nginx_write "/etc/nginx/conf.d/vibetop-upgrade.conf" || NGINX_DIRTY=1
    fi

    # 4a1. Rate/conn zones for /s/. UNCONDITIONAL — the site block references
    # these zones on every host, so they cannot ride along in the conditional
    # map fragment above (an already-defined map skipped the whole file and nginx
    # then rejected the config with "zero size shared memory zone").
    cat "$APP_DIR/nginx/vibetop-limits.conf" \
        | nginx_write "/etc/nginx/conf.d/vibetop-limits.conf" || NGINX_DIRTY=1

    # 4a2. TLS material (self-signed by default) + config fragments. Empty vars
    # when TLS is off, so the server block renders http-only unchanged.
    lan_map=""; tls_listen=""; tls_redirect_if=""
    if [ "$ENABLE_TLS" = 1 ]; then
        if ! sudo test -f "$TLS_CERT" || ! sudo test -f "$TLS_KEY"; then
            if [ "$TLS_CERT" = "$TLS_DIR/cert.pem" ] && [ "$TLS_KEY" = "$TLS_DIR/key.pem" ]; then
                if command -v openssl >/dev/null 2>&1; then
                    echo "   generating self-signed TLS cert -> $TLS_DIR (override with TLS_CERT/TLS_KEY)"
                    run sudo install -d -m 0755 "$TLS_DIR"
                    host_cn="$(hostname -f 2>/dev/null || hostname)"
                    sans="DNS:${host_cn},DNS:localhost,IP:127.0.0.1"
                    for ip in $(hostname -I 2>/dev/null || true); do
                        case "$ip" in *.*) sans="$sans,IP:$ip" ;; esac
                    done
                    if run sudo openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
                            -keyout "$TLS_KEY" -out "$TLS_CERT" \
                            -subj "/CN=${host_cn}" -addext "subjectAltName=${sans}" 2>/dev/null; then
                        run sudo chmod 600 "$TLS_KEY"
                    else
                        echo "   WARNING: cert generation failed — disabling TLS (LAN logins would be cleartext)"; ENABLE_TLS=0
                    fi
                else
                    echo "   WARNING: openssl not found — disabling TLS (LAN logins will be cleartext)"; ENABLE_TLS=0
                fi
            else
                echo "   WARNING: TLS_CERT/TLS_KEY not found — disabling TLS (provide a cert or unset the vars)"; ENABLE_TLS=0
            fi
        fi
    fi
    render_nginx_site
    run sudo install -d -m 0755 /etc/nginx/snippets/vibetop-extras.d
    # Debian: sites-available + a sites-enabled symlink. RHEL/Fedora: conf.d only
    # — nginx.conf there includes `conf.d/*.conf` and has NO sites-enabled
    # include, so writing to sites-available would be silently never loaded.
    SITE_PATH="$(vt_nginx_site_path "$NGINX_SITE_NAME")"
    echo "   site file    : $SITE_PATH"
    echo "$site_config" | nginx_write "$SITE_PATH" || NGINX_DIRTY=1

    if vt_nginx_uses_sites_dirs; then
        # 4c. Disable any other default_server site that would clash
        if [ -L "/etc/nginx/sites-enabled/default" ] \
            && [ "$(readlink -f /etc/nginx/sites-enabled/default 2>/dev/null || true)" \
                 != "$(readlink -f "$SITE_PATH" 2>/dev/null || true)" ]; then
            echo "   disabling /etc/nginx/sites-enabled/default (was: $(readlink /etc/nginx/sites-enabled/default))"
            run sudo rm -f /etc/nginx/sites-enabled/default
            NGINX_DIRTY=1
        fi
        # Enable our site (idempotent); a (re)created symlink needs a reload too.
        if [ "$(readlink -f /etc/nginx/sites-enabled/$NGINX_SITE_NAME 2>/dev/null || true)" \
             != "$(readlink -f "$SITE_PATH" 2>/dev/null || true)" ]; then
            NGINX_DIRTY=1
        fi
        run sudo ln -sfn "$SITE_PATH" "/etc/nginx/sites-enabled/$NGINX_SITE_NAME"
    else
        # RHEL/Fedora ship an in-file `server { listen 80; server_name _; }` in
        # nginx.conf itself. It can't be removed by dropping a file, and it makes
        # nginx warn 'conflicting server name "_" on 0.0.0.0:80, ignored' against
        # our `listen 80 default_server`. Comment it out once, idempotently.
        if grep -q '^\s*server\s*{' /etc/nginx/nginx.conf 2>/dev/null \
           && ! grep -q 'vibetop-disabled-default' /etc/nginx/nginx.conf 2>/dev/null; then
            echo "   neutralising the stock default server block in nginx.conf"
            run sudo cp -n /etc/nginx/nginx.conf /etc/nginx/nginx.conf.vibetop-orig
            run sudo python3 - <<'PYEOF'
import re
p = "/etc/nginx/nginx.conf"
src = open(p).read()
if "vibetop-disabled-default" not in src:
    # Comment out the first top-level `server { … }` block (the stock :80 one).
    i = src.find("\n    server {")
    if i != -1:
        depth, j = 0, src.index("{", i)
        k = j
        while k < len(src):
            if src[k] == "{": depth += 1
            elif src[k] == "}":
                depth -= 1
                if depth == 0: break
            k += 1
        block = src[i:k+1]
        src = (src[:i] + "\n    # vibetop-disabled-default: superseded by the vibetop site\n"
               + "\n".join("    #" + ln.lstrip() if ln.strip() else "" for ln in block.splitlines())
               + src[k+1:])
        open(p, "w").write(src)
PYEOF
            NGINX_DIRTY=1
        fi
    fi

    # Ensure the landing dir exists. The landing installer also creates it, but
    # the terminal installer can run first on a fresh machine (per the deploy
    # order), and these copies would otherwise fail with "No such file".
    run sudo install -d -o "$APP_USER" -g "$APP_USER" "$LANDING_DIR"

    # Let nginx (www-data) traverse into the landing dir even though $HOME is
    # 0750 — grant execute (traversal) on each ancestor it can't enter. This
    # MUST run for any nginx install (not just when we write the landing page),
    # or `/` 404s with "stat() … Permission denied".
    # The nginx worker user is distro-specific: www-data on Debian, `nginx` on
    # RHEL/Fedora — where www-data does not exist at all, so a hardcoded
    # `setfacl -m u:www-data:x` dies with "Invalid argument near character 3"
    # and aborts the installer.
    NGX_USER="$(vt_nginx_user)"
    if [ -z "$NGX_USER" ]; then
        echo "   WARN: could not determine the nginx worker user; skipping traversal ACLs" >&2
    else
        p="$LANDING_DIR"
        while p="$(dirname "$p")" && [ "$p" != "/" ] && [ -n "$p" ]; do
            if ! sudo -u "$NGX_USER" test -x "$p" 2>/dev/null; then
                run sudo setfacl -m "u:$NGX_USER:x" "$p"
            fi
        done
    fi

    # Pure tab-set reconciliation module loaded by terminals.html (<script src>).
    # Content-hash cache-buster, same convention as terminal-kbd.js — editing the
    # JS changes its hash → the ?v= changes → nginx + the service worker fetch the
    # new copy. Unit-tested in terminal/lib/tab-sync.test.js (node --test).
    if [ -f "$TERM_APP_DIR/lib/tab-sync.js" ]; then
        run sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
            "$TERM_APP_DIR/lib/tab-sync.js" "$LANDING_DIR/tab-sync.js"
    fi
    FRAME_VER=$(md5sum "$TERM_APP_DIR/terminal-frame.js" | cut -c1-10)
    SYNC_VER=$([ -f "$TERM_APP_DIR/lib/tab-sync.js" ] && md5sum "$TERM_APP_DIR/lib/tab-sync.js" | cut -c1-10 || echo 0)

    # Install terminals.html to the landing dir for /terminals/ route, stamping
    # the tab-sync.js cache-buster into its <script src="/tab-sync.js?v=@SYNC_VER@">.
    if [ -f "$TERM_APP_DIR/terminals.html" ]; then
        if (( DRY_RUN )); then
            echo "+ would render terminals.html (@SYNC_VER@ -> $SYNC_VER) -> $LANDING_DIR/terminals.html"
        else
            tmp_th="$(mktemp)"
            sed -e "s/@SYNC_VER@/$SYNC_VER/g" -e "s/@FRAME_VER@/$FRAME_VER/g" "$TERM_APP_DIR/terminals.html" > "$tmp_th"
            sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
                "$tmp_th" "$LANDING_DIR/terminals.html"
            rm -f "$tmp_th"
        fi
    fi

    # kbd-input.js — the unit-tested input/IME state machine terminal-kbd.js uses.
    # Deploy it FIRST (the sub_filter loads it before terminal-kbd.js).
    if [ -f "$TERM_APP_DIR/lib/kbd-input.js" ]; then
        run sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
            "$TERM_APP_DIR/lib/kbd-input.js" "$LANDING_DIR/kbd-input.js"
    fi
    run sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
        "$TERM_APP_DIR/terminal-http.js" "$LANDING_DIR/terminal-http.js"
    run sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
        "$TERM_APP_DIR/terminal-connection.js" "$LANDING_DIR/terminal-connection.js"
    run sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
        "$TERM_APP_DIR/terminal-profile.js" "$LANDING_DIR/terminal-profile.js"
    run sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
        "$TERM_APP_DIR/terminal-frame.js" "$LANDING_DIR/terminal-frame.js"
    run sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
        "$TERM_APP_DIR/terminal-resume.js" "$LANDING_DIR/terminal-resume.js"
    run sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
        "$TERM_APP_DIR/terminal-clipboard.js" "$LANDING_DIR/terminal-clipboard.js"
    # Mobile keyboard/dictation patch (loaded into /tN/ via the sub_filter
    # <script src>; a no-op on non-touch devices).
    if [ -f "$TERM_APP_DIR/terminal-kbd.js" ]; then
        run sudo install -o "$APP_USER" -g "$APP_USER" -m 0644 \
            "$TERM_APP_DIR/terminal-kbd.js" "$LANDING_DIR/terminal-kbd.js"
    fi

    # Must run BEFORE the reload: with SELinux enforcing, nginx may not connect to
    # our loopback upstreams, so every route 502s ("connect() to 127.0.0.1:7680
    # failed (13: Permission denied)") even though the config is perfect. No-op
    # where SELinux is absent or permissive.
    run vt_selinux_allow_proxy

    # Nothing in this repo has ever STARTED nginx — on Debian/Ubuntu the package
    # postinst starts it, so our `reload` below succeeded by accident. RPM
    # packaging does not, so the first RHEL deploy aborted here with
    # "nginx.service is not active, cannot reload." Enable it as well: it was
    # also left `disabled`, so it would not have survived a reboot.
    if ! systemctl is-enabled --quiet nginx 2>/dev/null; then
        run sudo systemctl enable nginx
    fi
    if ! systemctl is-active --quiet nginx 2>/dev/null; then
        echo "== nginx is not running — starting it =="
        run sudo systemctl start nginx
        NGINX_DIRTY=0   # a fresh start already loaded the new config
    fi

    if (( NGINX_DIRTY )); then
        if run sudo nginx -t; then
            run sudo systemctl reload nginx
        else
            echo "ERROR: generated nginx config failed validation — not reloading" >&2
            exit 1
        fi
    else
        echo "   nginx config unchanged — skipping reload"
    fi
    # nginx_write REVERTS a config that does not parse, so the check above now
    # passes even when a render was broken — the old config is valid, after all.
    # Without this the installer would report success having silently dropped the
    # change it was run to apply.
    if [ -e "$NGINX_FAIL_MARK" ]; then
        echo "ERROR: at least one nginx config failed to parse and was reverted —" >&2
        echo "       the host is SAFE (old config kept) but this deploy did NOT apply." >&2
        exit 1
    fi
fi

# 5. Landing page ------------------------------------------------------------
write_landing=0
case "$INSTALL_LANDING" in
    1)
        if [ -e "$LANDING_DIR/index.html" ]; then
            echo "== landing page already at $LANDING_DIR/index.html — skipping =="
        else
            write_landing=1
        fi ;;
    force) write_landing=1 ;;
    0) : ;;
    *) echo "INSTALL_LANDING must be 0, 1, or force (got: $INSTALL_LANDING)" >&2; exit 1 ;;
esac
if (( write_landing )); then
    # Only preps the dir + traversal ACLs; the page itself is deployed by landing/install.sh.
    echo "== preparing landing dir =="
    run sudo install -d -o "$APP_USER" -g "$APP_USER" -m 0755 "$LANDING_DIR"
    # The nginx worker user is distro-specific: www-data on Debian, `nginx` on
    # RHEL/Fedora — where www-data does not exist at all, so a hardcoded
    # `setfacl -m u:www-data:x` dies with "Invalid argument near character 3"
    # and aborts the installer.
    NGX_USER="$(vt_nginx_user)"
    if [ -z "$NGX_USER" ]; then
        echo "   WARN: could not determine the nginx worker user; skipping traversal ACLs" >&2
    else
        p="$LANDING_DIR"
        while p="$(dirname "$p")" && [ "$p" != "/" ] && [ -n "$p" ]; do
            if ! sudo -u "$NGX_USER" test -x "$p" 2>/dev/null; then
                run sudo setfacl -m "u:$NGX_USER:x" "$p"
            fi
        done
    fi
fi

# 6. Enable & start services -------------------------------------------------
if (( INSTALL_SYSTEMD )); then
    # Debian's and Ubuntu's ttyd package also starts a service of its own: a login prompt, run by
    # root, on 127.0.0.1:7681. Only the package's untouched default goes; a ttyd set up by hand stays.
    if [ "$BASE_PORT" = 7680 ] && systemctl is-enabled --quiet ttyd.service 2>/dev/null &&
       grep -qE '^TTYD_OPTIONS=.*-p 7681 .*-O login' /etc/default/ttyd 2>/dev/null; then
        echo "== stopping the ttyd package's own service (vibetop does not use it) =="
        run sudo systemctl disable --now ttyd.service
    fi

    echo "== enabling terminal manager =="
    run sudo systemctl enable --now vibetop-manager.service
fi

echo
echo "done. open http://<host>/terminals/"
