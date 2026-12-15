#!/usr/bin/env bash
# BH Video — pull the latest code onto an already-deployed server.
#
# Usage (on the server):
#   bash deploy/update.sh
#
# Unlike `git reset --hard origin/main`, this never destroys runtime data.
# The counters (views.json / ads_stats.json / likes.json) and the visit
# ledgers (visits.json / visits_hourly.json) live in the working tree but
# are NOT tracked by git, so a hard reset would either delete them or, if
# they were ever tracked, silently revert today's traffic to an old copy.
# We back them up, fast-forward, then restore.

set -euo pipefail

PROJECT_DIR="${PROJECT_DIR:-/opt/bh-video}"
BRANCH="${BRANCH:-main}"
BACKUP_DIR="/tmp/bh-video-runtime-$(date +%Y%m%d-%H%M%S)"
RUNTIME_FILES=(
    views.json
    ads_stats.json
    likes.json
    visits.json
    visits_hourly.json
    daily.json
    hourly.json
    videos.local.json
    cos_config.json
    ads_config.json
    ads_preroll_rotation.json
    episode_daily.json
)

# The service account is NOT portable: Debian/Ubuntu use www-data, while
# CentOS / OpenCloudOS / RHEL use nginx or apache. Hard-coding www-data
# made `chown` fail with "invalid user", and because of `set -e` that
# aborted the script BEFORE the restart — leaving the old process running
# while the new code sat on disk. Resolve it instead of assuming.
resolve_service_user() {
    if [ -n "${SERVICE_USER:-}" ]; then
        printf '%s' "$SERVICE_USER"; return 0
    fi
    # What the installed unit already runs as is the most reliable source.
    if [ -f /etc/systemd/system/bh-video.service ]; then
        _u="$(sed -n 's/^ *User *= *//p' /etc/systemd/system/bh-video.service | head -n1)"
        if [ -n "$_u" ] && id -u "$_u" >/dev/null 2>&1; then
            printf '%s' "$_u"; return 0
        fi
    fi
    for _c in www-data nginx apache lighttpd; do
        if id -u "$_c" >/dev/null 2>&1; then
            printf '%s' "$_c"; return 0
        fi
    done
    # Last resort: whoever owns the project dir.
    stat -c %U "$PROJECT_DIR" 2>/dev/null || stat -f %Su "$PROJECT_DIR" 2>/dev/null
}

SVC_USER="$(resolve_service_user || true)"
cd "$PROJECT_DIR"

echo "==> Backing up runtime data to $BACKUP_DIR"
mkdir -p "$BACKUP_DIR"
for f in "${RUNTIME_FILES[@]}"; do
    [ -f "$f" ] && cp -p "$f" "$BACKUP_DIR/$f"
done

echo "==> Fetching origin/$BRANCH"
git fetch origin "$BRANCH"

echo "==> Fast-forwarding (local edits to tracked files would abort here)"
# No --hard: tracked-file changes are refused rather than discarded, which
# is exactly what we want on a live server.
git checkout "$BRANCH"
git merge --ff-only "origin/$BRANCH"

echo "==> Restoring runtime data"
for f in "${RUNTIME_FILES[@]}"; do
    if [ -f "$BACKUP_DIR/$f" ]; then
        # Restored unconditionally: the on-disk copy is always newer than
        # anything git could have.
        cp -p "$BACKUP_DIR/$f" "$f"
    fi
done
if [ -n "$SVC_USER" ] && id -u "$SVC_USER" >/dev/null 2>&1; then
    echo "==> Setting ownership to $SVC_USER"
    # Non-fatal on purpose: a permission quirk must never stop the deploy
    # before `systemctl restart`, which is the step that actually makes
    # the new code live.
    chown -R "$SVC_USER" "$PROJECT_DIR" || \
        echo "   (warning) chown failed; continuing — check ownership manually" >&2
else
    echo "==> Skipping chown: could not resolve the service account"
    echo "    override with SERVICE_USER=<user> bash deploy/update.sh" >&2
fi

echo "==> Restarting service"
# If the unit names an account this host doesn't have, systemd fails with
# "Failed to determine user credentials" and the deploy looks like a code
# problem. Catch it before restarting.
UNIT_USER="$(sed -n 's/^ *User *= *//p' /etc/systemd/system/bh-video.service 2>/dev/null | head -n1)"
if [ -n "$UNIT_USER" ] && ! id -u "$UNIT_USER" >/dev/null 2>&1; then
    echo "   (warning) $UNIT_USER does not exist; rewriting the unit to $SVC_USER" >&2
    if [ -n "$SVC_USER" ]; then
        sed -i "s/^User=.*/User=${SVC_USER}/; s/^Group=.*/Group=${SVC_USER}/" \
            /etc/systemd/system/bh-video.service
        systemctl daemon-reload
    else
        echo "   cannot fix automatically — edit /etc/systemd/system/bh-video.service" >&2
        exit 1
    fi
fi
systemctl restart bh-video.service
sleep 1
systemctl is-active bh-video.service --quiet && echo "   service: active" || {
    echo "   service failed to start — recent log:" >&2
    journalctl -u bh-video.service -n 30 --no-pager >&2
    exit 1
}

echo ""
echo "==> Verifying the code actually landed on disk:"
grep -q "uv_unique" server.py \
    && echo "   server.py  : uv_unique present" \
    || echo "   server.py  : uv_unique MISSING (wrong branch/commit?)"
grep -q "dedupUvForWindow" admin.js \
    && echo "   admin.js   : new trend logic present" \
    || echo "   admin.js   : new trend logic MISSING"

echo ""
echo "==> Checking the backend response:"
PORT="$(sed -n 's/.*server\.py \([0-9]\+\).*/\1/p' /etc/systemd/system/bh-video.service | head -n1)"
PORT="${PORT:-8765}"
curl -s --max-time 5 -o /dev/null -w "   http://127.0.0.1:${PORT}/admin.html -> %{http_code}\n" \
    "http://127.0.0.1:${PORT}/admin.html"

echo ""
echo "   Done. If the admin page still looks old, the stale copy is a"
echo "   CDN/edge cache (EdgeOne), not the server — purge admin.html there."
