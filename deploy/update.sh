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
)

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
chown -R www-data:www-data "$PROJECT_DIR"

echo "==> Restarting service"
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
