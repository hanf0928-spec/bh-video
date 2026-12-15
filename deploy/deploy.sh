#!/usr/bin/env bash
# BH Video — one-shot deploy helper for Ubuntu / Debian cloud servers.
#
# Usage (on the server, as root or with sudo):
#   DOMAIN=video.example.com bash deploy/deploy.sh
#
# What it does:
#   1. installs python3 / nginx / certbot / COS SDK;
#   2. installs this project to /opt/bh-video (if run from another dir, copies files);
#   3. drops the systemd unit and starts the service on port 8765 (loopback-only via Nginx);
#   4. drops an Nginx reverse-proxy and reloads it;
#   5. optionally runs certbot to obtain an HTTPS certificate when DOMAIN is set.

set -euo pipefail

PROJECT_DIR_DEFAULT="/opt/bh-video"
PROJECT_DIR="${PROJECT_DIR:-$PROJECT_DIR_DEFAULT}"
DOMAIN="${DOMAIN:-}"
PORT="${PORT:-8765}"

echo "==> Installing system packages (nginx, python3, certbot)…"
apt-get update -y
DEBIAN_FRONTEND=noninteractive apt-get install -y \
    python3 python3-pip nginx certbot python3-certbot-nginx rsync

echo "==> Installing Tencent COS SDK…"
pip3 install -U cos-python-sdk-v5

# If this script is run from a working copy somewhere else, sync it into
# the project dir. Otherwise assume PROJECT_DIR already contains the code.
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
SOURCE_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
if [ "$SOURCE_ROOT" != "$PROJECT_DIR" ]; then
    echo "==> Syncing source into $PROJECT_DIR …"
    mkdir -p "$PROJECT_DIR"
    # NOTE: every runtime JSON under $PROJECT_DIR is excluded here. An
    # rsync exclude also protects the destination from --delete, so the
    # live counters and the visit ledgers are never wiped by a deploy.
    # Adding a new runtime file? Add it to this list AND to .gitignore.
    rsync -a --delete \
        --exclude '.git' \
        --exclude 'views.json' \
        --exclude 'videos.local.json' \
        --exclude 'ads_stats.json' \
        --exclude 'visits.json' \
        --exclude 'visits_hourly.json' \
        --exclude 'daily.json' \
        --exclude 'hourly.json' \
        --exclude 'likes.json' \
        --exclude 'cos_config.json' \
        --exclude 'ads_config.json' \
        --exclude 'ads_preroll_rotation.json' \
        --exclude 'episode_daily.json' \
        --exclude 'server.log' \
        "$SOURCE_ROOT/" "$PROJECT_DIR/"
fi

# Resolve the web-facing service account. Debian/Ubuntu ship www-data;
# CentOS / OpenCloudOS / RHEL ship nginx. Hard-coding www-data aborts the
# whole script on the latter with `chown: invalid user`.
if [ -n "${SERVICE_USER:-}" ]; then
    SVC_USER="$SERVICE_USER"
else
    SVC_USER=""
    for _c in www-data nginx apache; do
        if id -u "$_c" >/dev/null 2>&1; then SVC_USER="$_c"; break; fi
    done
fi
if [ -z "$SVC_USER" ]; then
    echo "ERROR: no web service account found (tried www-data, nginx, apache)." >&2
    echo "       rerun with SERVICE_USER=<existing-user> bash deploy/deploy.sh" >&2
    exit 1
fi
echo "==> Service account: $SVC_USER"

chown -R "$SVC_USER" "$PROJECT_DIR"

echo "==> Installing systemd unit…"
install -m 0644 "$PROJECT_DIR/deploy/bh-video.service" /etc/systemd/system/bh-video.service
# The unit hard-codes www-data; rewrite it for whatever this host actually
# has, otherwise systemd fails with "Failed to determine user credentials".
sed -i "s/^User=.*/User=${SVC_USER}/; s/^Group=.*/Group=${SVC_USER}/" \
    /etc/systemd/system/bh-video.service
# Rewrite the hardcoded port in case the operator passed a custom one.
sed -i "s|server.py 8765|server.py ${PORT}|g" /etc/systemd/system/bh-video.service

systemctl daemon-reload
systemctl enable --now bh-video.service
systemctl status bh-video.service --no-pager | head -n 15 || true

echo "==> Installing Nginx config…"
install -m 0644 "$PROJECT_DIR/deploy/nginx-bh-video.conf" /etc/nginx/sites-available/bh-video.conf
if [ -n "$DOMAIN" ]; then
    sed -i "s/YOUR_DOMAIN/${DOMAIN}/g" /etc/nginx/sites-available/bh-video.conf
fi
# Also rewrite the upstream port if customised.
sed -i "s|http://127.0.0.1:8765;|http://127.0.0.1:${PORT};|g" /etc/nginx/sites-available/bh-video.conf
ln -sf /etc/nginx/sites-available/bh-video.conf /etc/nginx/sites-enabled/bh-video.conf

# Remove the default Nginx welcome site so it doesn't shadow us.
rm -f /etc/nginx/sites-enabled/default

nginx -t
systemctl reload nginx

if [ -n "$DOMAIN" ]; then
    echo "==> Requesting HTTPS certificate for $DOMAIN via certbot…"
    certbot --nginx --non-interactive --agree-tos \
        --register-unsafely-without-email \
        -d "$DOMAIN" || echo "(certbot failed, you can retry manually: certbot --nginx -d $DOMAIN)"
fi

PUBLIC_IP="$(curl -s --max-time 4 http://ifconfig.me || echo '<公网IP>')"
echo ""
echo "==> Done."
if [ -n "$DOMAIN" ]; then
    echo "   Home :  https://${DOMAIN}/"
    echo "   Admin:  https://${DOMAIN}/admin.html"
else
    echo "   Home :  http://${PUBLIC_IP}/"
    echo "   Admin:  http://${PUBLIC_IP}/admin.html"
fi
echo "   Backend logs: tail -f /var/log/bh-video.log"
