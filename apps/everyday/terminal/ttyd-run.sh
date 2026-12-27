#!/usr/bin/env bash
# Launches vibetop-termweb, the terminal's web server, on loopback; nginx proxies /tN/ to it. Every
# browser gets its own `vibetop-session attach` to the daemon that owns the shell. The file and the
# vibetop-uttyd-* units keep the name of the program that did this until v1.38.274.
#
#   $1  session instance ("alice-3", or a bare "3")
#   $2  port; default BASE_PORT+N
#   $3  N, the /tN/ the browser asks for; default $1
INST="${1:?instance id required}"
BASE_N="${3:-$INST}"
case "$BASE_N" in ''|*[!0-9]*) echo "base number must be numeric" >&2; exit 2 ;; esac
PORT="${2:-$(( ${BASE_PORT:-7680} + BASE_N ))}"
case "$PORT" in ''|*[!0-9]*) echo "port must be numeric" >&2; exit 2 ;; esac
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

exec /usr/bin/env python3 "${SCRIPT_DIR}/vibetop-termweb" -p "$PORT" -b "/t${BASE_N}" \
    "${SCRIPT_DIR}/vibetop-session" attach "${INST}" --resume
