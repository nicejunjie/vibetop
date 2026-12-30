#!/usr/bin/env bash
#
# run-tests.sh — one command to run vibetop's whole regression suite.
#
# A DEV-ONLY tool: no installer runs it and it deploys nothing. It drives the
# hermetic tiers (no root/systemd/nginx/Docker needed):
#
#   * Python — terminal-manager endpoint contracts + pure logic + static/
#     integrity checks (server/tests/), loaded in-process.
#   * Python — the claude-usage proxy (apps/utilities/claude-usage/tests/).
#   * JavaScript — service-worker routing, tab-sync, coach tips, terminal-kbd
#     key map, and a syntax guard over every injected/deployed script
#     (node's built-in runner, no deps).
#
#   ./run-tests.sh                # all hermetic tiers (CI + pre-commit)
#   ./run-tests.sh --strict       # fail if a suite or its dependencies are missing
#   ./run-tests.sh --live         # ALSO run the live-host smoke test (needs the
#                                 # deployed stack — see tools/smoke-test.sh)
#   ./run-tests.sh --live --base http://z20.local
#
# By default, run available suites and report skips. CI requires full coverage.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT" || exit 1

RUN_LIVE=0
STRICT=0
BASE_ARGS=()
while [ $# -gt 0 ]; do
    case "$1" in
        --live) RUN_LIVE=1 ;;
        --strict) STRICT=1 ;;
        --base) BASE_ARGS+=(--base "${2:-}"); shift ;;
        --base=*) BASE_ARGS+=("$1") ;;
        --fast) : ;;   # accepted for symmetry with pre-commit; hermetic is the default
        -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
        *) echo "unknown arg: $1" >&2; exit 2 ;;
    esac
    shift
done

fail=0
skipped=0
hr() { printf '\033[1m── %s\033[0m\n' "$1"; }
ok() { printf '\033[32m✓ %s\033[0m\n' "$1"; }
no() { printf '\033[31m✗ %s\033[0m\n' "$1"; fail=1; }
skip() {
    if [ "$STRICT" = 1 ]; then
        no "$1"
    else
        printf 'Skipped: %s\n' "$1" >&2
        skipped=1
    fi
}

# --- Python: terminal manager (endpoints + pure logic + static) -------------
PYTHON_RUNNER=
# Fall back to the system interpreter: a conda or venv python earlier on PATH may
# lack pytest while the system one has it, and the manager itself runs on
# /usr/bin/python3 — so it is also the more representative of the two.
for candidate in python python3 /usr/bin/python3; do
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -m pytest --version >/dev/null 2>&1; then
        PYTHON_RUNNER=$candidate
        break
    fi
done
if [ -n "$PYTHON_RUNNER" ]; then
    if ! "$PYTHON_RUNNER" -c 'from PIL import Image' >/dev/null 2>&1; then
        skip "Pillow unavailable — image API tests require it"
    fi
    if ! command -v shellcheck >/dev/null 2>&1; then
        skip "shellcheck unavailable — shell source checks require it"
    fi
    # Spread the manager tests over workers when pytest-xdist is there (80s -> ~15s).
    # Optional: without it the same tests run one at a time.
    PARALLEL=()
    if "$PYTHON_RUNNER" -c 'import xdist' >/dev/null 2>&1; then
        workers=$(( $(nproc 2>/dev/null || echo 2) / 2 ))
        [ "$workers" -gt 12 ] && workers=12
        [ "$workers" -gt 1 ] && PARALLEL=(-n "$workers")
    fi
    hr "pytest — manager (server/tests)"
    if ( cd server && "$PYTHON_RUNNER" -m pytest tests/ -q ${PARALLEL[@]+"${PARALLEL[@]}"} ); then ok "manager (server/)"; else no "manager (server/)"; fi

    hr "pytest — claude-usage proxy (apps/utilities/claude-usage/tests)"
    if ( cd apps/utilities/claude-usage && "$PYTHON_RUNNER" -m pytest tests/ -q ); then ok "claude-usage proxy"; else no "claude-usage proxy"; fi
else
    skip "pytest unavailable — Python suites require it"
fi

# --- JavaScript: node's built-in runner -------------------------------------
if command -v node >/dev/null 2>&1; then
    hr "node --test — JS units (sw / tab-sync / coach / kbd / syntax)"
    # Discover every *.test.js outside .claude/ (worktrees carry stale copies).
    # (The RTS game and its test matrix moved to the rts-war project.)
    mapfile -t JS_TESTS < <(find shell shared apps server -name '*.test.js' \
        -not -path '*/.claude/*' -not -path '*/node_modules/*' 2>/dev/null | sort)
    if [ "${#JS_TESTS[@]}" -eq 0 ]; then
        no "no JS test files found"
    elif node --test "${JS_TESTS[@]}"; then ok "JS units"; else no "JS units"; fi
else
    skip "node unavailable — JavaScript suites require it"
fi

# --- Optional: live-host smoke test -----------------------------------------
if [ "$RUN_LIVE" = 1 ]; then
    hr "smoke — live host (needs the deployed stack)"
    # smoke-test exits 2 = INCONCLUSIVE (auth gate on, no session cookie, so the
    # surface/API checks never ran). Still a non-zero overall exit — "couldn't
    # test" must never read as "tested and fine" — but say which it was.
    ./tools/smoke-test.sh "${BASE_ARGS[@]}"; smoke_rc=$?
    case "$smoke_rc" in
        0) ok "live smoke" ;;
        2) no "live smoke (INCONCLUSIVE — re-run with sudo so it can mint a session cookie)" ;;
        *) no "live smoke" ;;
    esac
fi

echo
if [ "$fail" = 1 ]; then
    printf '\033[31mTEST RUN FAILED\033[0m\n'
elif [ "$skipped" = 1 ]; then
    printf '\033[33mAVAILABLE SUITES PASSED WITH SKIPS\033[0m\n'
else
    printf '\033[32mALL SUITES PASSED\033[0m\n'
fi
exit "$fail"
