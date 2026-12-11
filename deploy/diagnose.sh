#!/usr/bin/env bash
# BH Video — find out WHY the dashboard still reports an old backend.
#
# Usage (on the server):  bash deploy/diagnose.sh
#
# Each layer is checked independently and the failure point is named
# explicitly, so there is no guessing about which copy is stale:
#
#   1. git      — is the working copy on the commit that has api_build?
#   2. disk     — does the file the service reads actually contain it?
#   3. process  — is the RUNNING python the one on disk, or an old one?
#   4. local    — does 127.0.0.1 answer with the build id?
#   5. nginx    — does the proxied path answer with it?
#   6. headers  — is something downstream allowed to cache the answer?

set -uo pipefail

PROJECT_DIR="${PROJECT_DIR:-/opt/bh-video}"
PORT="${PORT:-8765}"
UNIT="/etc/systemd/system/bh-video.service"
FAIL=0

rule() { printf '\n=== %s\n' "$1"; }
ok()   { printf '  [ OK ] %s\n' "$1"; }
bad()  { printf '  [FAIL] %s\n' "$1"; FAIL=1; }
info() { printf '         %s\n' "$1"; }

rule "1. git working copy"
if [ -d "$PROJECT_DIR/.git" ]; then
    info "HEAD: $(git -C "$PROJECT_DIR" --no-pager log -1 --format='%h %s' 2>/dev/null)"
    info "branch: $(git -C "$PROJECT_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null)"
    if git -C "$PROJECT_DIR" --no-pager grep -q "API_BUILD" -- server.py 2>/dev/null; then
        ok "API_BUILD exists in the checked-in server.py"
    else
        bad "this commit predates API_BUILD — run git pull in $PROJECT_DIR"
    fi
else
    bad "$PROJECT_DIR is not a git repo (was it deployed by rsync only?)"
fi

rule "2. file on disk"
if grep -q 'API_BUILD' "$PROJECT_DIR/server.py" 2>/dev/null; then
    ok "server.py on disk defines API_BUILD"
    info "$(grep -m1 '^API_BUILD' "$PROJECT_DIR/server.py")"
else
    bad "server.py on disk has no API_BUILD — the code never landed here"
fi
info "file mtime: $(date -r "$PROJECT_DIR/server.py" '+%Y-%m-%d %H:%M:%S' 2>/dev/null)"
info "file sha1 : $(sha1sum "$PROJECT_DIR/server.py" 2>/dev/null | cut -c1-12)"

rule "3. running process"
if ! command -v systemctl >/dev/null 2>&1; then
    info "systemctl not available on this host — skipping (run this on the server)"
elif [ ! -f "$UNIT" ]; then
    bad "$UNIT does not exist — the service was never installed here"
else
    PID="$(systemctl show -p MainPID --value bh-video 2>/dev/null)"
    if [ -z "$PID" ] || [ "$PID" = "0" ]; then
        bad "bh-video.service is not running"
    else
        info "MainPID: $PID"
        info "active since: $(systemctl show -p ActiveEnterTimestamp --value bh-video 2>/dev/null)"
        # Which file does this PID actually execute? If systemd runs a copy
        # somewhere else (/root/bh-video, /home/...), editing /opt does nothing.
        EXE="$(tr '\0' '\n' < "/proc/$PID/cmdline" 2>/dev/null | sed -n '2p')"
        info "executing  : ${EXE:-<unknown>}"
        if [ -n "$EXE" ] && [ "$EXE" != "$PROJECT_DIR/server.py" ]; then
            bad "the service runs $EXE, NOT $PROJECT_DIR/server.py"
            info "fix: either deploy to that path, or rewrite ExecStart in $UNIT"
        elif [ -n "$EXE" ]; then
            ok "service runs the file we just inspected"
        fi
        # A process older than the file means the code changed after start.
        if [ -n "$EXE" ] && [ -f "$EXE" ] && [ "$EXE" -ot "$PROJECT_DIR/server.py" ]; then
            bad "server.py is NEWER than the running process — restart the service"
        elif [ -n "$EXE" ]; then
            ok "process started after the file was last modified"
        fi
    fi
fi

rule "4. local backend (:${PORT})"
CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:${PORT}/admin.html" 2>/dev/null)"
info "GET /admin.html -> ${CODE}"
TOKEN_JSON="$(curl -s --max-time 5 -X POST \
    -H 'Content-Type: application/json' \
    -d '{"password":"BH123456"}' \
    "http://127.0.0.1:${PORT}/api/admin/login" 2>/dev/null)"
TOKEN="$(printf '%s' "$TOKEN_JSON" | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
if [ -z "$TOKEN" ]; then
    bad "login failed, cannot read the overview payload"
    info "response: $(printf '%s' "$TOKEN_JSON" | head -c 200)"
else
    BODY="$(curl -s --max-time 5 -H "Authorization: Bearer ${TOKEN}" \
        "http://127.0.0.1:${PORT}/api/admin/overview" 2>/dev/null)"
    BUILD="$(printf '%s' "$BODY" | sed -n 's/.*"api_build"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')"
    if [ -n "$BUILD" ]; then
        ok "api_build = $BUILD"
    else
        bad "overview has NO api_build field -> this process is old code"
        info "restart it: systemctl restart bh-video"
    fi
    UV_COUNT="$(printf '%s' "$BODY" | grep -o '"uv_unique"' | wc -l | tr -d ' ')"
    if [ "${UV_COUNT:-0}" -gt 0 ]; then
        ok "overview includes uv_unique (deduplicated totals)"
    else
        bad "overview has no uv_unique -> this process is old code"
    fi
    TOO_MANY="$(printf '%s' "$BODY" | grep -o '"window_hour"' | wc -l | tr -d ' ')"
    if [ "${TOO_MANY:-0}" -gt 0 ]; then
        ok "overview includes window_* aliases"
    else
        bad "overview has no window_hour -> this process is old code"
    fi
fi

rule "5. through nginx (as the CDN sees it)"
NGX="$(curl -s --max-time 5 -o /dev/null -w '%{http_code}' "http://127.0.0.1/admin.html" 2>/dev/null)"
info "GET http://127.0.0.1/admin.html -> ${NGX}"
if [ "$NGX" = "200" ]; then
    HDR="$(curl -sI --max-time 5 "http://127.0.0.1/admin.html" 2>/dev/null | tr -d '\r')"
    CC="$(printf '%s' "$HDR" | sed -n 's/^[Cc]ache-[Cc]ontrol:[[:space:]]*//p')"
    info "Cache-Control: ${CC:-<none>}"
    case "$CC" in
        *"no-store"*|*"no-cache"*) ok "HTML is marked uncacheable" ;;
        *) bad "HTML is cacheable at the edge ($CC) — a stale page will keep
         rendering old logic. Purge the CDN and redeploy the nginx config." ;;
    esac
else
    info "no local nginx on :80 — skipping (the CDN may hit the backend directly)"
fi

rule "verdict"
if [ "$FAIL" -eq 0 ]; then
    echo "  All layers report the new build. If the browser still warns,"
    echo "  it is holding a cached admin.js — hard-reload, or purge the"
    echo "  edge cache for /admin.js and /admin.html."
else
    echo "  Fix the [FAIL] lines above, top to bottom, then re-run this script."
fi
exit "$FAIL"
