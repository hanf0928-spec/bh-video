#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
BH Video — Tiny static server with play-count, library, ads and admin APIs.

Why this file exists
--------------------
The project is a pure static front-end, but we need to persist a handful
of counters into files inside the project folder:
  - play counts (views.json)
  - per-episode daily plays (episode_daily.json) — powers the 7-day leaderboard
  - user-imported series (videos.local.json)
  - ad impression / click counts (ads_stats.json)
  - daily unique-visitor IPs (visits.json)
Browsers cannot write local files directly, so we extend Python's built-in
`http.server` with small JSON APIs that the front-end calls.

Endpoints
---------
GET  /api/stats
POST /api/stats                — bump an episode counter.
GET  /api/library              — full library (heavy: includes signed URLs).
GET  /api/library/catalog      — lightweight catalog (no `src` URLs). H5 feed uses this.
GET  /api/library/<id>         — full details of ONE series (with signed URLs).
POST /api/import               — add imported series (JSON body).
POST /api/import/file          — add imported series (JSON file upload).
POST /api/cos/preview          — scan a Tencent COS prefix, preview episodes.
POST /api/cos/import           — scan a Tencent COS prefix, import as a series.
POST /api/cos/batch_preview    — scan a parent prefix, preview one series per sub-folder.
POST /api/cos/batch_import     — scan a parent prefix, import one series per sub-folder.
DELETE /api/library/<id>       — remove a single imported series by id.
DELETE /api/library?confirm=yes — wipe the entire imported library.
POST /api/ads/track            — record ad impression / click events.
GET  /api/ads/config            — current ad config + pools per slot (public; used by ads.js).
GET  /api/ads/preroll/pick      — pick one pre-roll creative from the pool (public; balanced rotation).
GET  /api/likes                — per-series like counts + whether caller already liked.
POST /api/likes/toggle         — toggle like for one series (dedup by caller IP).
POST /api/admin/login          — password-gated login, returns a token.
POST /api/admin/ads_config      — save ad config/pools (media URL / click link / size+time spec) (token req.).
GET  /api/admin/overview       — aggregated dashboard payload (token req.).
GET  /api/admin/cos_config     — current COS config, secret masked (token req.).
POST /api/admin/cos_config     — save COS config (secret_id/key/region/bucket/…) (token req.).
POST /api/admin/ads/upload     — upload one ad creative (image/video) straight to COS
                                  under AD/<new sub-folder>/<file>, returns its playable
                                  URL (token req.).

Every page GET (text/html) is also treated as a "visit" and the client
IP is added to the UV set for today in visits.json.

Run
---
    python3 server.py            # binds 0.0.0.0:8765
    python3 server.py 8080       # custom port
"""

import datetime
import functools
import gzip
import hashlib
import json
import mimetypes
import os
import random
import re
import secrets
import sys
import threading
import time
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_FILE = os.path.join(ROOT_DIR, "views.json")
LIBRARY_FILE = os.path.join(ROOT_DIR, "videos.local.json")
ADS_STATS_FILE = os.path.join(ROOT_DIR, "ads_stats.json")
ADS_CONFIG_FILE = os.path.join(ROOT_DIR, "ads_config.json")
ADS_PREROLL_ROTATION_FILE = os.path.join(ROOT_DIR, "ads_preroll_rotation.json")
VISITS_FILE = os.path.join(ROOT_DIR, "visits.json")
LIKES_FILE = os.path.join(ROOT_DIR, "likes.json")
COS_CONFIG_FILE = os.path.join(ROOT_DIR, "cos_config.json")
DAILY_FILE = os.path.join(ROOT_DIR, "daily.json")
HOURLY_FILE = os.path.join(ROOT_DIR, "hourly.json")
EPISODE_DAILY_FILE = os.path.join(ROOT_DIR, "episode_daily.json")
VISITS_HOURLY_FILE = os.path.join(ROOT_DIR, "visits_hourly.json")
VALID_EVENTS = ("open", "play", "ended")
EVENT_FIELD = {"open": "opens", "play": "plays", "ended": "ends"}

# Bumped whenever the overview payload's shape or the stats semantics
# change. Echoed in /api/admin/overview and checked by admin.js: a
# frontend that expects a newer build than the backend reports shows a
# warning instead of silently rendering numbers under the wrong
# assumptions (that is how "day 10 vs hour 39" got past QA twice).
API_BUILD = "2026-12-15-episode-7d-window"

# The admin "视频播放次数排行" table is a leaderboard, not a full dump.
# Only this many top-played episodes are sent to the browser (ranked by
# plays within EPISODE_STATS_WINDOW_DAYS). The KPI totals are still
# summed over every episode server-side.
TOP_EPISODES = 20

# File-extension buckets used when scanning a COS prefix for a drama series.
VIDEO_EXTS = (".mp4", ".mov", ".m4v", ".mkv", ".webm", ".ts", ".m3u8", ".flv")
IMAGE_EXTS = (".jpg", ".jpeg", ".png", ".webp", ".gif")

# Admin-dashboard credentials & session store.
# Password is intentionally hard-coded per product spec.
ADMIN_PASSWORD = "BH123456"
# token -> expires_at (unix seconds). In-memory on purpose: resetting the
# server invalidates all logins.
_admin_sessions = {}
_admin_sessions_lock = threading.Lock()
ADMIN_TOKEN_TTL = 60 * 60 * 8  # 8 hours

# Slot names /api/ads/track will ACCEPT. Kept as the full historical set
# so a browser still running an older cached ads.js (which posts
# bottom/float) gets a normal 200 instead of a 400 spam in its console.
# The bottom-banner and floating-box ad FEATURES have been removed
# entirely (no config, no rendering) — these two names are retained
# here ONLY as a compat shim for stale cached clients, see
# AD_ACTIVE_SLOTS below for what's actually live.
AD_SLOTS = ("top", "bottom", "float", "preroll", "preroll_cta", "splash")
# Slots that are actually LIVE on the site (ads.js currently renders only
# these). Only active slots are counted and reported on the dashboard —
# bottom/float were retired, so their rows are dropped instead of
# lingering in the table with stale numbers forever.
AD_ACTIVE_SLOTS = ("top", "preroll", "preroll_cta", "splash")
AD_EVENTS = ("impression", "click")

# Size / duration spec per ad slot (mirrors AD_SPECS in ads.js). These
# apply to the SLOT (not individual pool items). Values submitted from
# the admin "广告管理" form are clamped into these ranges: width/height
# → pixels; skipAfter → seconds the close/skip button stays locked
# (i.e. the minimum time a creative must stay visible before the
# viewer can dismiss it).
AD_SPECS = {
    "topBanner": {"width": (320, 1920), "height": (150, 300), "skipAfter": (0, 30)},
    "preRoll": {"skipAfter": (0, 60)},
    # Home-page splash ad: `skipAfter` = seconds before the close button
    # unlocks, `duration` = seconds before the ad closes by itself.
    "splash": {"skipAfter": (0, 30), "duration": (3, 60)},
}

# Max creatives an admin may stuff into one slot's ad pool.
MAX_AD_POOL_ITEMS = 20

# Default ad config, used to seed ads_config.json and to fill in any
# slot/field missing from a saved (possibly older-shaped) file.
#
# Each slot is now an AD POOL: `pool` is a list of creatives, each with
# its own `id` (stable string, auto-assigned by the server if omitted),
# `type` ("image" | "video"), `mediaUrl`, `clickUrl`, and a slot-specific
# extra field (`alt` for topBanner, `fallbackImage` for preRoll).
# Slot-level fields (enabled/width/height/skipAfter/label/…) apply to
# every creative in that slot's pool.
#
# Rotation behaviour (see ads.js / _pick_preroll_ad below):
#   topBanner → client-side round robin: an image shows for a fixed
#               10s then advances; a video shows until it finishes
#               playing then advances.
#   preRoll   → server-side shuffled-bag rotation (GET
#               /api/ads/preroll/pick) so that within any single day
#               every creative in the pool is shown the same number
#               of times, give or take one.
DEFAULT_ADS_CONFIG = {
    "topBanner": {
        "enabled": True,
        "width": 1600,
        "height": 160,
        "skipAfter": 5,
        "pool": [
            {
                "id": "top-default-1",
                "type": "image",
                "mediaUrl": "https://picsum.photos/seed/bh-top-ad/1600/160",
                "clickUrl": "https://example.com/campaign/top",
                "alt": "顶部广告 Top Banner Ad",
            },
        ],
    },
    "preRoll": {
        "enabled": True,
        "skipAfter": 5,
        "firstAfterEpisodes": 5,
        "everySeries": 3,
        "label": "Iklan",
        "pool": [
            {
                "id": "preroll-default-1",
                "type": "video",
                "mediaUrl": "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4",
                "clickUrl": "https://example.com/campaign/preroll",
                "fallbackImage": "https://picsum.photos/seed/bh-preroll-ad/960/540",
            },
        ],
    },
    # Home-page splash ad, shown once per browser session when the home
    # page is opened (ads.js mountSplashAd). Off by default with an empty
    # pool so adding this slot never pops a placeholder ad on a live
    # site — the admin enables it after adding real creatives.
    "splash": {
        "enabled": False,
        "skipAfter": 5,
        "duration": 10,
        "pool": [],
    },
}

# Conservative limits to keep imports sane.
MAX_IMPORT_BYTES = 4 * 1024 * 1024  # 4 MiB JSON body
MAX_SERIES_PER_IMPORT = 500
MAX_EPISODES_PER_SERIES = 500
MAX_STR_LEN = 2000

# Ad creative upload (/api/admin/ads/upload) — images are small but a
# short pre-roll video clip can be tens of MB, so this is generous
# compared to MAX_IMPORT_BYTES (which is JSON-only).
MAX_AD_UPLOAD_BYTES = 200 * 1024 * 1024  # 200 MiB
# Top-level COS "folder" every ad upload lands under; see
# _handle_admin_ads_upload — each upload gets its own fresh sub-folder
# underneath this so creatives never collide or overwrite each other.
AD_UPLOAD_COS_PREFIX = "AD"

# A single lock guards every read/modify/write so concurrent requests
# cannot lose updates.
_data_lock = threading.Lock()
_library_lock = threading.Lock()
_ads_lock = threading.Lock()
_ads_config_lock = threading.Lock()
_preroll_rotation_lock = threading.Lock()
_visits_lock = threading.Lock()
_visits_hourly_lock = threading.Lock()
_hourly_lock = threading.Lock()
_likes_lock = threading.Lock()

# ---------------------------------------------------------------------------
# Stats persistence (views.json)
# ---------------------------------------------------------------------------

def _load_stats():
    if not os.path.isfile(DATA_FILE):
        return {}
    try:
        with open(DATA_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def _save_stats(stats):
    tmp_path = DATA_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(stats, f, ensure_ascii=False, indent=2, sort_keys=True)
    os.replace(tmp_path, DATA_FILE)

def _ensure_entry(stats, video_id):
    entry = stats.get(video_id)
    if not isinstance(entry, dict):
        entry = {}
    for field in EVENT_FIELD.values():
        if not isinstance(entry.get(field), int):
            entry[field] = 0
    stats[video_id] = entry
    return entry

# ---------------------------------------------------------------------------
# Imported library persistence (videos.local.json)
# ---------------------------------------------------------------------------

_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_\-:.]{0,127}$")


# ---------------------------------------------------------------------------
# Library file cache
# ---------------------------------------------------------------------------
# videos.local.json can grow to hundreds of KB once 50+ series with ~20
# episodes each (each episode carrying a long signed URL) are imported.
# Re-parsing it on every GET /api/library would saturate disk I/O and
# tank response time. We memoise by (mtime, size) so the cache
# auto-invalidates as soon as the file changes on disk — even across
# unrelated writers.

_lib_cache = {
    "key": None,         # (mtime_ns, size)
    "list": None,        # cached Series list
    "catalog": None,     # cached lightweight catalog (built lazily)
}


def _library_cache_key():
    try:
        st = os.stat(LIBRARY_FILE)
    except OSError:
        return None
    return (st.st_mtime_ns, st.st_size)


def _invalidate_library_cache():
    """Call after any mutating write to videos.local.json."""
    _lib_cache["key"] = None
    _lib_cache["list"] = None
    _lib_cache["catalog"] = None


def _load_library():
    """Load videos.local.json. Returns a list of Series dicts (possibly empty).

    Memoised: a fresh parse happens only when the file's mtime or size
    changes compared to the previous call, so concurrent GETs reuse the
    same in-memory list for free.
    """
    if not os.path.isfile(LIBRARY_FILE):
        _lib_cache["key"] = None
        _lib_cache["list"] = []
        _lib_cache["catalog"] = None
        return []
    key = _library_cache_key()
    cached = _lib_cache["list"]
    if cached is not None and key == _lib_cache["key"]:
        return cached
    try:
        with open(LIBRARY_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, list):
            parsed = data
        elif isinstance(data, dict) and isinstance(data.get("imported"), list):
            parsed = data["imported"]
        else:
            parsed = []
    except (OSError, ValueError):
        parsed = []
    _lib_cache["key"] = key
    _lib_cache["list"] = parsed
    _lib_cache["catalog"] = None       # rebuilt on demand next time
    return parsed


def _load_library_catalog():
    """
    Return a *lightweight* projection of the imported library — one dict
    per series WITHOUT the heavy `episodes[*].src` URLs. Front-end code
    uses this for the home feed / search list: everything a card needs
    (title, cover, episode count, …) without shipping megabytes of
    signed URLs on every page load.

    PERF: only the FIRST episode's metadata is included (as a fallback
    poster source for cards whose series has no top-level `thumbnail`).
    Every consumer of this endpoint (home feed, player-page search,
    admin library table) only ever reads `episode_count` for the total
    and `episodes[0]` for a poster — never episodes[1..N] — so shipping
    every episode's title/thumbnail/duration/views for every series was
    pure waste. For a library with many series × many episodes each,
    this one change can cut the catalog payload (and the json.dumps +
    gzip.compress time that blocks the response) by one to two orders
    of magnitude. Full per-episode detail (with signed `src` URLs)
    remains available via GET /api/library/<id> when a card is actually
    activated or the player page opens.

    Lazy-built and cached alongside _load_library's cache so it costs
    nothing after the first call.
    """
    cached_catalog = _lib_cache.get("catalog")
    if cached_catalog is not None and _lib_cache["key"] == _library_cache_key():
        return cached_catalog
    full = _load_library()
    light = []
    for s in full:
        if not isinstance(s, dict):
            continue
        episodes = s.get("episodes") or []
        episode_count = sum(1 for e in episodes if isinstance(e, dict))
        first_ep = next((e for e in episodes if isinstance(e, dict)), None)
        # Keep only the FIRST episode's metadata (no `src`) — just enough
        # for a poster fallback. See PERF note above.
        light_eps = (
            [
                {
                    "ep": first_ep.get("ep"),
                    "title": first_ep.get("title", ""),
                    "thumbnail": first_ep.get("thumbnail", ""),
                    "duration": first_ep.get("duration", ""),
                    "views": first_ep.get("views", ""),
                }
            ]
            if first_ep
            else []
        )
        light.append(
            {
                "id": s.get("id"),
                "title": s.get("title", ""),
                "description": s.get("description", ""),
                "category": s.get("category", ""),
                "author": s.get("author", ""),
                "tags": s.get("tags", []),
                "thumbnail": s.get("thumbnail", ""),
                "i18n": s.get("i18n") or {},
                "imported_at": s.get("imported_at", 0),
                "episode_count": episode_count,
                "episodes": light_eps,     # first episode only — intentional
            }
        )
    _lib_cache["catalog"] = light
    return light


def _save_library(series_list):
    tmp_path = LIBRARY_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(
            {"imported": series_list},
            f,
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        )
    os.replace(tmp_path, LIBRARY_FILE)
    _invalidate_library_cache()


def _clean_str(value, max_len=MAX_STR_LEN):
    """Coerce arbitrary input to a trimmed string with a hard length cap."""
    if value is None:
        return ""
    s = str(value).strip()
    if len(s) > max_len:
        s = s[:max_len]
    return s


def _validate_series(raw):
    """
    Validate one Series dict from /api/import.

    Returns the cleaned Series dict on success, or None if invalid.
    """
    if not isinstance(raw, dict):
        return None

    series_id = _clean_str(raw.get("id"), 128)
    if not series_id or not _ID_RE.match(series_id):
        return None

    episodes_raw = raw.get("episodes")
    if not isinstance(episodes_raw, list) or not episodes_raw:
        return None

    cleaned_eps = []
    for idx, ep in enumerate(episodes_raw[:MAX_EPISODES_PER_SERIES], start=1):
        if not isinstance(ep, dict):
            continue
        src = _clean_str(ep.get("src"), 2048)
        if not src:
            continue
        try:
            ep_num = int(ep.get("ep") or idx)
        except (TypeError, ValueError):
            ep_num = idx
        if ep_num <= 0:
            ep_num = idx

        cleaned_eps.append(
            {
                "ep": ep_num,
                "title": _clean_str(ep.get("title")) or f"EP{ep_num}",
                "src": src,
                "duration": _clean_str(ep.get("duration"), 32),
                "thumbnail": _clean_str(ep.get("thumbnail"), 2048),
                "views": _clean_str(ep.get("views"), 32),
            }
        )

    if not cleaned_eps:
        return None

    cleaned_eps.sort(key=lambda e: e["ep"])

    # Tags: accept a list of short strings, keep the original order, dedupe.
    tags_raw = raw.get("tags")
    cleaned_tags = []
    if isinstance(tags_raw, list):
        seen = set()
        for t in tags_raw[:32]:  # hard cap on tag count
            tag = _clean_str(t, 64)
            if tag and tag not in seen:
                seen.add(tag)
                cleaned_tags.append(tag)

    # Category falls back to the first tag (mirrors the client-side parser),
    # so the home-page filter chips stay populated even if the user only
    # filled in `tags`.
    category = _clean_str(raw.get("category"), 64)
    if not category:
        category = cleaned_tags[0] if cleaned_tags else "Drama"

    cleaned = {
        "id": series_id,
        "title": _clean_str(raw.get("title")) or series_id,
        "author": _clean_str(raw.get("author")),
        "category": category,
        "tags": cleaned_tags,
        "description": _clean_str(raw.get("description"), 4000),
        "thumbnail": _clean_str(raw.get("thumbnail"), 2048),
        "episodes": cleaned_eps,
    }

    # Preserve a caller-supplied imported_at if present (seconds since
    # epoch). Letting the request pass it through means re-saving an
    # existing series via a round-trip through the API doesn't lose the
    # original upload time. The merge step below is responsible for
    # stamping brand-new entries.
    try:
        ts = int(raw.get("imported_at") or 0)
        if ts > 0:
            cleaned["imported_at"] = ts
    except (TypeError, ValueError):
        pass

    # Optional: keep i18n block if it looks well-formed.
    i18n = raw.get("i18n")
    if isinstance(i18n, dict):
        clean_i18n = {}
        for lang, block in i18n.items():
            if not isinstance(block, dict):
                continue
            lang_key = _clean_str(lang, 8)
            if not lang_key:
                continue
            clean_block = {}
            for k in ("title", "description", "author"):
                if k in block:
                    clean_block[k] = _clean_str(block.get(k))
            if clean_block:
                clean_i18n[lang_key] = clean_block
        if clean_i18n:
            cleaned["i18n"] = clean_i18n

    return cleaned


def _merge_series(existing, incoming):
    """
    Merge `incoming` into `existing` by id (incoming wins).

    Along the way we stamp each series with an `imported_at` timestamp
    (unix seconds):
      * every incoming series gets refreshed to "now" so the home-page
        hero carousel can trivially pick the latest 3 uploads;
      * every pre-existing entry without the field gets a 0 so it sorts
        to the back (keeps legacy data working after the field is
        introduced).
    Returns the merged list in insertion order (existing-first, then
    newly added — but ordering doesn't matter for the UI which sorts by
    imported_at).
    """
    now_ts = int(time.time())
    by_id = {}
    for s in existing:
        if not isinstance(s, dict) or not s.get("id"):
            continue
        if not isinstance(s.get("imported_at"), int) or s.get("imported_at", 0) <= 0:
            s["imported_at"] = 0
        by_id[s["id"]] = s
    for s in incoming:
        if not isinstance(s, dict) or not s.get("id"):
            continue
        # Re-uploading an existing series counts as a fresh import — this
        # bumps it to the top of the carousel.
        s = dict(s)
        s["imported_at"] = now_ts
        by_id[s["id"]] = s
    return list(by_id.values())


# ---------------------------------------------------------------------------
# Tencent Cloud COS integration
#
# Public docs: https://www.tencentcloud.com/zh/document/product/436/12269
#
# We lazy-import the SDK so the server can start even if the SDK isn't
# installed yet — only /api/cos/* routes complain in that case.
# ---------------------------------------------------------------------------

_cos_client_cache = {"sig": None, "client": None}
_cos_client_lock = threading.Lock()

# Try to extract a leading / embedded episode number from a filename so we
# can sort episodes correctly. Supports common Chinese + English patterns:
#   第01集.mp4 / 第1集 / E01 / EP01 / S01E05 / 01.mp4 / drama-ep03.mp4
_EP_NUM_PATTERNS = (
    re.compile(r"第\s*(\d{1,4})\s*集"),
    re.compile(r"[Ee][Pp]?\s*0*(\d{1,4})"),
    re.compile(r"[Ss]\d+[Ee](\d{1,4})"),
    re.compile(r"(?:^|[^\d])(\d{1,4})(?:\.[A-Za-z0-9]+)?$"),
)


def _load_cos_config():
    """Load cos_config.json. Returns dict (possibly empty)."""
    if not os.path.isfile(COS_CONFIG_FILE):
        return {}
    try:
        with open(COS_CONFIG_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


_cos_config_lock = threading.Lock()


def _save_cos_config(payload):
    """
    Validate + persist cos_config.json from an admin-submitted payload.

    `secret_key` is special-cased: an empty/omitted value means "keep the
    currently-saved secret" (so the admin UI never needs to redisplay the
    real secret just to leave it unchanged) rather than wiping it out.

    Returns (cleaned_config_dict, error_message_or_None).
    """
    if not isinstance(payload, dict):
        return None, "expected JSON object"

    with _cos_config_lock:
        existing = _load_cos_config()

        secret_id = _clean_str(payload.get("secret_id"), 256)
        region = _clean_str(payload.get("region"), 64) or "ap-guangzhou"
        bucket = _clean_str(payload.get("bucket"), 256)
        scheme = _clean_str(payload.get("scheme"), 8).lower() or "https"
        if scheme not in ("https", "http"):
            return None, "scheme 必须是 https 或 http"
        url_mode = _clean_str(payload.get("url_mode"), 16).lower() or "signed"
        if url_mode not in ("signed", "public"):
            return None, "url_mode 必须是 signed 或 public"
        cdn_domain = _clean_str(payload.get("cdn_domain"), 256)

        try:
            ttl_raw = payload.get("signed_url_ttl")
            signed_url_ttl = int(ttl_raw) if ttl_raw not in (None, "") else 604800
        except (TypeError, ValueError):
            return None, "signed_url_ttl 必须是数字（秒）"
        if signed_url_ttl <= 0 or signed_url_ttl > 30 * 24 * 3600:
            return None, "signed_url_ttl 超出合理范围（1 ~ 2592000 秒）"

        secret_key_in = payload.get("secret_key")
        if secret_key_in:
            secret_key = _clean_str(secret_key_in, 256)
        else:
            # Blank in the form → caller wants to keep the existing secret.
            secret_key = existing.get("secret_key", "")

        if not secret_id or not secret_key or not bucket:
            return None, "secret_id / secret_key / bucket 均为必填"

        cleaned = {
            "secret_id": secret_id,
            "secret_key": secret_key,
            "region": region,
            "bucket": bucket,
            "scheme": scheme,
            "url_mode": url_mode,
            "signed_url_ttl": signed_url_ttl,
            "cdn_domain": cdn_domain,
        }

        tmp_path = COS_CONFIG_FILE + ".tmp"
        try:
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(cleaned, f, ensure_ascii=False, indent=2, sort_keys=True)
            os.replace(tmp_path, COS_CONFIG_FILE)
        except OSError as e:
            return None, "写入 cos_config.json 失败: %s" % e

    # Credentials changed — drop the cached COS client so the next call
    # to _get_cos_client() picks up the new values immediately.
    with _cos_client_lock:
        _cos_client_cache["sig"] = None
        _cos_client_cache["client"] = None

    return cleaned, None


def _mask_cos_config_for_display(cfg):
    """
    Project a saved cos_config dict into a safe shape for the admin UI:
    `secret_key` is never echoed back in full, only whether one is on
    file (and its last 4 characters, for a sanity-check "is this the
    right key" glance) — leaving the field blank in the form means
    "keep the current secret" on next save (see _save_cos_config).
    """
    secret_key = cfg.get("secret_key") or ""
    return {
        "configured": bool(
            cfg.get("secret_id") and secret_key and cfg.get("bucket")
        ),
        "secret_id": cfg.get("secret_id", ""),
        "has_secret_key": bool(secret_key),
        "secret_key_hint": ("••••" + secret_key[-4:]) if len(secret_key) >= 4 else "",
        "region": cfg.get("region", "ap-guangzhou"),
        "bucket": cfg.get("bucket", ""),
        "scheme": cfg.get("scheme", "https"),
        "url_mode": cfg.get("url_mode", "signed"),
        "signed_url_ttl": cfg.get("signed_url_ttl", 604800),
        "cdn_domain": cfg.get("cdn_domain", ""),
    }


def _load_ads_config():
    """
    Load ads_config.json. Any slot/field missing from the file (first
    run, or an older-shaped file) is filled in from DEFAULT_ADS_CONFIG
    so callers always get the full, current shape — including a
    non-empty `pool` list (falls back to the default pool if the saved
    file has none).
    """
    raw = {}
    if os.path.isfile(ADS_CONFIG_FILE):
        try:
            with open(ADS_CONFIG_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            if isinstance(data, dict):
                raw = data
        except (OSError, ValueError):
            raw = {}

    merged = {}
    for slot, defaults in DEFAULT_ADS_CONFIG.items():
        slot_defaults = {k: v for k, v in defaults.items() if k != "pool"}
        merged_slot = dict(slot_defaults)
        raw_slot = raw.get(slot) if isinstance(raw.get(slot), dict) else {}
        for k in slot_defaults:
            if k in raw_slot:
                merged_slot[k] = raw_slot[k]
        raw_pool = raw_slot.get("pool")
        if isinstance(raw_pool, list) and raw_pool:
            merged_slot["pool"] = raw_pool
        else:
            merged_slot["pool"] = [dict(item) for item in defaults.get("pool", [])]
        merged[slot] = merged_slot
    return merged


def _clamp_int(value, fallback, lo, hi):
    """Coerce `value` to an int clamped to [lo, hi]; `fallback` on bad input."""
    try:
        n = int(value)
    except (TypeError, ValueError):
        return fallback
    if n < lo:
        n = lo
    if n > hi:
        n = hi
    return n


def _gen_ad_id(prefix=""):
    return (prefix + "-" if prefix else "") + secrets.token_hex(4)


def _validate_ad_pool_item(slot_name, raw, seen_ids):
    """
    Validate + clean one pool creative submitted from the admin '广告
    管理' form. Drops (returns None for) items missing a mediaUrl —
    the admin UI shouldn't normally submit those, but a stray blank
    row should be silently dropped rather than blocking the whole save.

    Assigns a fresh unique id when the submitted id is missing or
    collides with one already accepted in this same save.
    """
    if not isinstance(raw, dict):
        return None
    media_url = _clean_str(raw.get("mediaUrl"), 2048)
    if not media_url:
        return None

    ad_type = _clean_str(raw.get("type"), 16).lower()
    if ad_type not in ("image", "video"):
        ad_type = "video" if slot_name == "preRoll" else "image"

    item_id = _clean_str(raw.get("id"), 64)
    if not item_id or item_id in seen_ids:
        item_id = _gen_ad_id(slot_name[:4])
        while item_id in seen_ids:
            item_id = _gen_ad_id(slot_name[:4])
    seen_ids.add(item_id)

    cleaned = {
        "id": item_id,
        "type": ad_type,
        "mediaUrl": media_url,
        "clickUrl": _clean_str(raw.get("clickUrl"), 2048),
    }
    if slot_name == "topBanner":
        cleaned["alt"] = _clean_str(raw.get("alt"), 256)
    if slot_name == "preRoll":
        cleaned["fallbackImage"] = _clean_str(raw.get("fallbackImage"), 2048)
    return cleaned


def _validate_ads_slot(slot_name, incoming, existing):
    """
    Validate + clean one slot's submitted fields (from the admin '广告
    管理' form), merged onto the slot's current saved values. Enforces
    the size / skip-time spec in AD_SPECS, and validates the pool
    (list of creatives) via `_validate_ad_pool_item`.

    Returns the cleaned slot dict, or None if the slot is enabled but
    ends up with an empty pool (caller turns that into a 400 error).
    """
    spec = AD_SPECS.get(slot_name, {})
    cleaned = {k: v for k, v in existing.items() if k != "pool"}
    if not isinstance(incoming, dict):
        incoming = {}

    if "enabled" in incoming:
        cleaned["enabled"] = bool(incoming.get("enabled"))

    if "width" in spec and incoming.get("width") not in (None, ""):
        lo, hi = spec["width"]
        cleaned["width"] = _clamp_int(incoming.get("width"), existing.get("width"), lo, hi)
    if "height" in spec and incoming.get("height") not in (None, ""):
        lo, hi = spec["height"]
        cleaned["height"] = _clamp_int(incoming.get("height"), existing.get("height"), lo, hi)
    if "skipAfter" in spec and incoming.get("skipAfter") not in (None, ""):
        lo, hi = spec["skipAfter"]
        cleaned["skipAfter"] = _clamp_int(
            incoming.get("skipAfter"), existing.get("skipAfter"), lo, hi
        )
    if "duration" in spec and incoming.get("duration") not in (None, ""):
        lo, hi = spec["duration"]
        cleaned["duration"] = _clamp_int(
            incoming.get("duration"), existing.get("duration"), lo, hi
        )

    if slot_name == "preRoll":
        if "label" in incoming:
            cleaned["label"] = _clean_str(incoming.get("label"), 64)
        if incoming.get("firstAfterEpisodes") not in (None, ""):
            cleaned["firstAfterEpisodes"] = _clamp_int(
                incoming.get("firstAfterEpisodes"),
                existing.get("firstAfterEpisodes"),
                0,
                100,
            )
        if incoming.get("everySeries") not in (None, ""):
            cleaned["everySeries"] = _clamp_int(
                incoming.get("everySeries"), existing.get("everySeries"), 1, 100
            )

    if "pool" in incoming and isinstance(incoming.get("pool"), list):
        cleaned_pool = []
        seen_ids = set()
        for raw_item in incoming["pool"][:MAX_AD_POOL_ITEMS]:
            item = _validate_ad_pool_item(slot_name, raw_item, seen_ids)
            if item is not None:
                cleaned_pool.append(item)
    else:
        # Pool key omitted entirely → keep whatever was already saved.
        cleaned_pool = existing.get("pool") or []
    cleaned["pool"] = cleaned_pool

    if cleaned.get("enabled") and not cleaned_pool:
        return None

    return cleaned


def _save_ads_config(payload):
    """
    Validate + persist ads_config.json from the admin '广告管理' form.
    `payload` is a dict keyed by slot name (topBanner/preRoll); any
    slot omitted keeps its current value.

    Returns (cleaned_config_dict, error_message_or_None).
    """
    if not isinstance(payload, dict):
        return None, "expected JSON object"

    with _ads_config_lock:
        existing = _load_ads_config()
        cleaned = {}
        for slot in DEFAULT_ADS_CONFIG:
            result = _validate_ads_slot(slot, payload.get(slot), existing[slot])
            if result is None:
                label = {
                    "topBanner": "顶部广告",
                    "preRoll": "插播广告",
                    "splash": "首页弹窗广告",
                }.get(slot, slot)
                return None, "启用「%s」时广告池不能为空，请至少添加一个素材" % label
            cleaned[slot] = result

        tmp_path = ADS_CONFIG_FILE + ".tmp"
        try:
            with open(tmp_path, "w", encoding="utf-8") as f:
                json.dump(cleaned, f, ensure_ascii=False, indent=2, sort_keys=True)
            os.replace(tmp_path, ADS_CONFIG_FILE)
        except OSError as e:
            return None, "写入 ads_config.json 失败: %s" % e

    return cleaned, None


def _load_preroll_rotation():
    if not os.path.isfile(ADS_PREROLL_ROTATION_FILE):
        return {}
    try:
        with open(ADS_PREROLL_ROTATION_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _save_preroll_rotation(data):
    tmp_path = ADS_PREROLL_ROTATION_FILE + ".tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2, sort_keys=True)
        os.replace(tmp_path, ADS_PREROLL_ROTATION_FILE)
    except OSError:
        pass  # best-effort; a lost rotation tick just reshuffles sooner


def _pick_preroll_ad(pool):
    """
    Choose ONE creative from the pre-roll `pool` via a shuffled-bag
    rotation: every id in the pool is dealt out exactly once (in random
    order) before any id repeats, so within a single calendar day
    (UTC+8, see `_today_str`) every creative's impression count differs
    from every other creative's by at most 1 — "random" ad-to-ad, but
    evenly distributed lap over lap.

    State persists in ads_preroll_rotation.json and resets whenever the
    day rolls over OR the pool's set of ids changes (admin added /
    removed / regenerated a creative since the last pick) — in the
    latter case we just start a fresh bag rather than try to carry
    forward partial counts for ids that may no longer be comparable.

    Returns the chosen pool item dict, or None if the pool is empty.
    """
    ids = [item["id"] for item in pool if isinstance(item, dict) and item.get("id")]
    if not ids:
        return None
    by_id = {item["id"]: item for item in pool}

    today = _today_str()
    with _preroll_rotation_lock:
        state = _load_preroll_rotation()
        same_day = state.get("day") == today
        same_ids = set((state.get("counts") or {}).keys()) == set(ids)
        if not same_day or not same_ids:
            state = {"day": today, "bag": [], "counts": {i: 0 for i in ids}}
        if not state.get("bag"):
            bag = list(ids)
            random.shuffle(bag)
            state["bag"] = bag
        chosen_id = state["bag"].pop()
        state["counts"][chosen_id] = state["counts"].get(chosen_id, 0) + 1
        _save_preroll_rotation(state)

    return by_id.get(chosen_id)


def _get_cos_client():
    """
    Build (or reuse a cached) CosS3Client. Returns (client, config, error_str).

    `error_str` is None on success. On failure (missing SDK, invalid config,
    etc.) the client is None and `error_str` carries a human message.
    """
    cfg = _load_cos_config()
    required = ("secret_id", "secret_key", "region", "bucket")
    missing = [k for k in required if not cfg.get(k)]
    if missing:
        return None, cfg, (
            "cos_config.json 缺少字段: " + ", ".join(missing) +
            " （请参考 cos_config.example.json）"
        )

    try:
        # pip install -U cos-python-sdk-v5
        from qcloud_cos import CosConfig, CosS3Client  # type: ignore
    except Exception as e:  # ImportError / ModuleNotFoundError
        return None, cfg, (
            "未安装腾讯云 COS SDK，请先执行: pip install -U cos-python-sdk-v5"
            " （原始错误: %s）" % e
        )

    # Cache the client keyed on the credentials so repeated calls are cheap
    # but config edits are picked up on next request.
    sig = (
        cfg.get("secret_id"),
        cfg.get("secret_key"),
        cfg.get("region"),
        cfg.get("bucket"),
        cfg.get("scheme") or "https",
    )
    with _cos_client_lock:
        if _cos_client_cache.get("sig") == sig and _cos_client_cache.get("client"):
            return _cos_client_cache["client"], cfg, None
        try:
            cos_cfg = CosConfig(
                Region=cfg["region"],
                SecretId=cfg["secret_id"],
                SecretKey=cfg["secret_key"],
                Token=cfg.get("token") or None,
                Scheme=cfg.get("scheme") or "https",
            )
            client = CosS3Client(cos_cfg)
            _cos_client_cache["sig"] = sig
            _cos_client_cache["client"] = client
            return client, cfg, None
        except Exception as e:
            return None, cfg, "初始化 COS 客户端失败: %s" % e


def _extract_episode_num(name):
    """Pull a 1-based episode number from a filename, 0 if none found."""
    for pat in _EP_NUM_PATTERNS:
        m = pat.search(name)
        if m:
            try:
                n = int(m.group(1))
                if n > 0:
                    return n
            except (TypeError, ValueError):
                continue
    return 0


def _list_cos_prefix(client, bucket, prefix):
    """
    Walk through every object under `prefix` (handles pagination).

    Returns list of dicts: [{"key": "...", "size": N}, ...]
    """
    items = []
    marker = ""
    # Cap iterations as a safety net.
    for _ in range(200):
        resp = client.list_objects(
            Bucket=bucket,
            Prefix=prefix,
            Marker=marker,
            MaxKeys=1000,
        )
        contents = resp.get("Contents") or []
        if isinstance(contents, dict):
            contents = [contents]
        for obj in contents:
            key = obj.get("Key") or ""
            if not key or key.endswith("/"):
                continue
            try:
                size = int(obj.get("Size") or 0)
            except (TypeError, ValueError):
                size = 0
            items.append({"key": key, "size": size})
        if resp.get("IsTruncated") in ("true", True):
            marker = resp.get("NextMarker") or (items[-1]["key"] if items else "")
            if not marker:
                break
        else:
            break
    return items


def _list_cos_subdirs(client, bucket, prefix):
    """
    List ONE level of sub-directories under `prefix` on COS.

    COS doesn't have real folders — "directories" are inferred by the
    SDK via `Delimiter="/"`, which returns CommonPrefixes alongside
    the regular object list. We harvest only the common prefixes so a
    caller can treat each sub-prefix as "one drama".

    Returns a list of dicts: [{"prefix": "dramas/A/", "name": "A"}, ...]
    sorted by name (natural lexicographic).
    """
    sub_prefixes = []
    seen = set()
    marker = ""
    # Cap pagination at 200 pages (= up to 200k entries).
    for _ in range(200):
        resp = client.list_objects(
            Bucket=bucket,
            Prefix=prefix,
            Marker=marker,
            Delimiter="/",
            MaxKeys=1000,
        )
        commons = resp.get("CommonPrefixes") or []
        if isinstance(commons, dict):
            commons = [commons]
        for cp in commons:
            # SDK may expose the key as .Prefix or ["Prefix"] depending
            # on the version. Normalise both.
            if isinstance(cp, dict):
                sub = cp.get("Prefix") or cp.get("prefix") or ""
            else:
                sub = getattr(cp, "Prefix", "") or getattr(cp, "prefix", "")
            if not sub or sub in seen:
                continue
            seen.add(sub)
            # Human-readable folder name = last non-empty path segment.
            name = sub.rstrip("/").split("/")[-1]
            sub_prefixes.append({"prefix": sub, "name": name})
        if resp.get("IsTruncated") in ("true", True):
            marker = resp.get("NextMarker") or ""
            if not marker:
                break
        else:
            break
    sub_prefixes.sort(key=lambda s: s["name"])
    return sub_prefixes


def _build_object_url(client, cfg, key):
    """Return a playable URL for one COS object key, honouring url_mode."""
    cdn = (cfg.get("cdn_domain") or "").strip().rstrip("/")
    if cdn:
        # Normalise: user may have supplied "https://cdn.foo.com" or
        # "cdn.foo.com". Always emit https:// absolute URL.
        if "://" not in cdn:
            cdn = (cfg.get("scheme") or "https") + "://" + cdn
        return cdn + "/" + key.lstrip("/")

    mode = (cfg.get("url_mode") or "signed").lower()
    bucket = cfg["bucket"]
    if mode == "public":
        try:
            # SDK helper; signs nothing, returns the plain object URL.
            return client.get_object_url(Bucket=bucket, Key=key)
        except Exception:
            pass
        # Fallback — construct the standard COS object URL ourselves.
        scheme = cfg.get("scheme") or "https"
        region = cfg["region"]
        return "%s://%s.cos.%s.myqcloud.com/%s" % (
            scheme, bucket, region, key.lstrip("/")
        )

    # Signed URL (default) — safe for private buckets.
    ttl = int(cfg.get("signed_url_ttl") or 86400)
    try:
        return client.get_presigned_download_url(
            Bucket=bucket, Key=key, Expired=ttl
        )
    except Exception:
        # Older SDK versions expose get_presigned_url with Method='GET'.
        try:
            return client.get_presigned_url(
                Method="GET", Bucket=bucket, Key=key, Expired=ttl
            )
        except Exception as e:
            raise RuntimeError("生成签名 URL 失败: %s" % e)


def _sanitize_upload_filename(name):
    """
    Turn a client-supplied upload filename into something safe to use
    as a COS object key segment: drop any directory portion the
    browser might have sent (back/forward slashes), then replace
    everything outside [A-Za-z0-9._-] with "_".
    """
    name = (name or "").strip().replace("\\", "/").split("/")[-1]
    name = re.sub(r"[^A-Za-z0-9._-]+", "_", name).strip("._")
    return name[:128]


def _slugify_series_id(name, fallback):
    """
    Turn an arbitrary Chinese/English name into a safe series id matching
    _ID_RE. Falls back to a timestamp-based id when nothing usable remains.
    """
    s = (name or "").strip().lower()
    # Keep alphanumerics, replace everything else with "-".
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")
    if not s:
        s = fallback
    # Must start with alnum and be ≤128 chars.
    if not re.match(r"^[a-z0-9]", s):
        s = "s-" + s
    return s[:128]


def _build_series_from_cos(prefix, title, author, category, description, custom_id):
    """
    Scan `prefix` on COS and assemble a Series dict ready for the import
    pipeline. Returns (series_dict, meta_dict, error_str).

    `meta_dict` carries a quick summary (video_count, cover, …) for the UI.
    """
    client, cfg, err = _get_cos_client()
    if err:
        return None, None, err

    bucket = cfg["bucket"]
    prefix = (prefix or "").strip().lstrip("/")
    if not prefix:
        return None, None, "COS 路径不能为空"
    # List is prefix-based — ensure trailing slash so "dramas/A" doesn't
    # accidentally match "dramas/AB/...".
    scan_prefix = prefix if prefix.endswith("/") else prefix + "/"

    try:
        objects = _list_cos_prefix(client, bucket, scan_prefix)
    except Exception as e:
        return None, None, "列举 COS 对象失败: %s" % e

    if not objects:
        return None, None, "指定路径下没有找到任何对象: %s" % scan_prefix

    videos = []
    cover_key = ""
    for obj in objects:
        key = obj["key"]
        name = os.path.basename(key)
        ext = os.path.splitext(name)[1].lower()
        if ext in VIDEO_EXTS:
            videos.append({"key": key, "name": name})
        elif ext in IMAGE_EXTS and not cover_key:
            # Prefer the first jpg/jpeg we see (per product spec) but any
            # image works if there is no jpg.
            if ext in (".jpg", ".jpeg"):
                cover_key = key
            elif not cover_key:
                cover_key = key

    # Second pass: if we still have no jpg cover but have other images,
    # the loop above already captured one — keep it.

    if not videos:
        return None, None, (
            "指定路径下没有视频文件（支持扩展名: %s）" % ", ".join(VIDEO_EXTS)
        )

    # Sort videos by (detected episode number, then filename) so natural
    # episode order wins and ties fall back to lexicographic order.
    for v in videos:
        v["ep_num"] = _extract_episode_num(v["name"])
    videos.sort(key=lambda v: (v["ep_num"] if v["ep_num"] > 0 else 10 ** 6, v["name"]))

    episodes = []
    for idx, v in enumerate(videos[:MAX_EPISODES_PER_SERIES], start=1):
        ep_num = v["ep_num"] if v["ep_num"] > 0 else idx
        try:
            url = _build_object_url(client, cfg, v["key"])
        except Exception as e:
            return None, None, "生成视频 URL 失败: %s" % e
        episodes.append(
            {
                "ep": ep_num,
                "title": "第%d集" % ep_num,
                "src": url,
            }
        )

    # Renumber if duplicates slipped through (two files parsed to the same
    # episode number). We keep the first occurrence authoritative and bump
    # later ones to monotonic integers so the client's episodeKey() stays
    # unique.
    seen_eps = set()
    next_num = 1
    for ep in episodes:
        if ep["ep"] in seen_eps:
            while next_num in seen_eps:
                next_num += 1
            ep["ep"] = next_num
            ep["title"] = "第%d集" % next_num
        seen_eps.add(ep["ep"])
        next_num = max(next_num, ep["ep"] + 1)

    thumbnail = ""
    if cover_key:
        try:
            thumbnail = _build_object_url(client, cfg, cover_key)
        except Exception:
            thumbnail = ""

    title = (title or "").strip() or os.path.basename(prefix.rstrip("/")) or "未命名作品"
    series_id = (custom_id or "").strip() or _slugify_series_id(
        title, "cos-" + str(int(time.time()))
    )

    series = {
        "id": series_id,
        "title": title,
        "author": (author or "").strip(),
        "category": (category or "").strip() or "短剧",
        "tags": [],
        "description": (description or "").strip(),
        "thumbnail": thumbnail,
        "episodes": episodes,
    }

    meta = {
        "video_count": len(episodes),
        "cover_key": cover_key,
        "scanned": len(objects),
        "scan_prefix": scan_prefix,
    }
    return series, meta, None


def _build_series_batch_from_cos(parent_prefix, category, author):
    """
    Scan `parent_prefix` on COS, enumerate ONE level of sub-directories,
    and build a Series dict for each sub-directory (treating it as one
    drama whose title is the folder name).

    Returns (series_list, failures, meta, error_str).

    - `series_list`  : list of fully-formed Series dicts. Sub-folders whose
                       TITLE exactly matches an already-known title (either
                       earlier in this same batch, or already persisted in
                       the library) are skipped rather than built — see the
                       title-dedup note below. Genuinely different titles
                       that happen to slugify to the same id are still kept,
                       with a numeric suffix appended to the id.
    - `failures`     : list of {"name": "...", "prefix": "...", "error": "..."}
                       for sub-dirs that couldn't be built (no videos, etc.)
                       OR were skipped as duplicate titles.
    - `meta`         : summary for the UI: scanned folders, built series…
    - `error_str`    : top-level fatal error (COS down, no sub-dirs) or None.
    """
    client, cfg, err = _get_cos_client()
    if err:
        return None, None, None, err

    bucket = cfg["bucket"]
    parent = (parent_prefix or "").strip().lstrip("/")
    if not parent:
        return None, None, None, "父目录路径不能为空"
    scan_prefix = parent if parent.endswith("/") else parent + "/"

    try:
        subdirs = _list_cos_subdirs(client, bucket, scan_prefix)
    except Exception as e:
        return None, None, None, "列举子目录失败: %s" % e

    if not subdirs:
        return None, None, None, (
            "父目录下没有找到任何子文件夹: %s "
            "（请确认路径以 / 结尾，且该目录下确实有一层子目录）" % scan_prefix
        )

    # Hard cap: never try to build more than MAX_SERIES_PER_IMPORT at once.
    subdirs = subdirs[:MAX_SERIES_PER_IMPORT]

    # Dedup against titles that ALREADY exist in the persisted library —
    # not just within this one batch call. Without this, re-running a
    # batch import over a parent folder that contains leftover /
    # near-duplicate sub-folders (e.g. a drama re-uploaded with a
    # trailing space or different punctuation in the folder name —
    # both of which collapse to the SAME slugified id, see
    # _slugify_series_id) used to silently create a second, third,
    # fourth... series with a numeric-suffixed id (a-2, a-3, ...) that
    # LOOKS identical in the admin UI, and then accumulates its own,
    # separate play-count row in the leaderboard forever. Real titles
    # that merely collide in slug-space (genuinely different shows)
    # still get the suffix fallback below — only an EXACT title match
    # is treated as "this is the same show, skip it".
    seen_titles = set()
    try:
        with _library_lock:
            for s in _load_library():
                if isinstance(s, dict) and s.get("title"):
                    seen_titles.add(str(s["title"]).strip())
    except Exception:
        pass  # best-effort: worst case we fall back to pure id-collision dedup

    series_list = []
    failures = []
    seen_ids = set()

    for sub in subdirs:
        series, meta, err = _build_series_from_cos(
            prefix=sub["prefix"],
            title=sub["name"],              # folder name → drama title
            author=author or "",
            category=category or "",
            description="",
            custom_id="",                   # auto-slug from title
        )
        if err:
            failures.append(
                {"name": sub["name"], "prefix": sub["prefix"], "error": err}
            )
            continue

        title_clean = (series.get("title") or "").strip()
        if title_clean in seen_titles:
            # Same title as a series we already have (either from an
            # earlier sub-folder in THIS batch, or already persisted in
            # the library) — almost certainly a duplicate/leftover
            # folder rather than a genuinely different show. Skip it
            # instead of minting a confusing look-alike entry.
            failures.append(
                {
                    "name": sub["name"],
                    "prefix": sub["prefix"],
                    "error": "标题与已导入作品重复，已跳过（如需覆盖请改用单个导入并指定相同 ID）",
                }
            )
            continue
        seen_titles.add(title_clean)

        # Guard against two folders slugifying to the same id DESPITE
        # having genuinely different titles (e.g. titles that differ
        # only in characters _slugify_series_id strips out). Append a
        # numeric suffix so later imports don't silently overwrite.
        base_id = series["id"]
        new_id = base_id
        suffix = 2
        while new_id in seen_ids:
            new_id = "%s-%d" % (base_id, suffix)
            suffix += 1
        series["id"] = new_id
        seen_ids.add(new_id)

        series["_meta"] = meta              # keep per-series meta for UI
        series_list.append(series)

    if not series_list:
        return None, failures, None, (
            "共扫描 %d 个子文件夹，但没有一个可以作为作品导入（请检查其中是否有视频文件）"
            % len(subdirs)
        )

    batch_meta = {
        "parent_prefix": scan_prefix,
        "scanned_folders": len(subdirs),
        "built_series": len(series_list),
        "failed_folders": len(failures),
    }
    return series_list, failures, batch_meta, None

# ---------------------------------------------------------------------------
# Ads stats persistence (ads_stats.json)
# ---------------------------------------------------------------------------

# In-memory cache of the ad stats dict. The on-disk JSON is only the
# durable backing store; live reads/writes go through this dict so a
# single /api/ads/track call never blocks on a disk round-trip (which
# previously caused 15s timeouts under cloud-disk I/O jitter).
_ads_stats_cache = None
_ads_stats_dirty = False

def _load_ads_stats():
    """Shape: { "<slot>": { "impressions": N, "clicks": N }, ... }

    Returns the shared in-memory cache, loading it from disk on first
    access. Subsequent calls are O(1) and never touch the filesystem.
    """
    global _ads_stats_cache
    if _ads_stats_cache is not None:
        return _ads_stats_cache
    data = {}
    if os.path.isfile(ADS_STATS_FILE):
        try:
            with open(ADS_STATS_FILE, "r", encoding="utf-8") as f:
                data = json.load(f)
            if not isinstance(data, dict):
                data = {}
        except (OSError, ValueError):
            data = {}
    _ads_stats_cache = data
    return data

def _save_ads_stats(stats):
    """Persist ad stats to disk on a background thread.

    Updates the in-memory cache synchronously (so the very next request
    sees the new count) but hands the actual file write to a daemon
    thread. This keeps /api/ads/track latency sub-millisecond even when
    the disk is slow — the HTTP response is sent BEFORE the write, so a
    jittery cloud volume can never stall the request thread.
    """
    global _ads_stats_dirty
    _ads_stats_cache = stats
    _ads_stats_dirty = True
    try:
        t = threading.Thread(target=_flush_ads_stats, daemon=True)
        t.start()
    except Exception:
        # If we can't spawn a thread, fall back to a blocking write so
        # we never lose the increment entirely.
        _flush_ads_stats()

def _flush_ads_stats():
    """Synchronous disk write of the current ad-stats cache."""
    global _ads_stats_dirty
    stats = _ads_stats_cache
    if stats is None:
        return
    tmp_path = ADS_STATS_FILE + ".tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(stats, f, ensure_ascii=False, indent=2, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, ADS_STATS_FILE)
        _ads_stats_dirty = False
    except OSError:
        # Best-effort: leave the dirty flag set so a later flush retries.
        pass

def _ensure_ad_entry(stats, slot):
    entry = stats.get(slot)
    if not isinstance(entry, dict):
        entry = {}
    for k in ("impressions", "clicks"):
        if not isinstance(entry.get(k), int):
            entry[k] = 0
    stats[slot] = entry
    return entry

def _prune_retired_ad_slots():
    """
    Physically drop retired ad slots (bottom/float) from ads_stats.json.

    Those positions were disabled in ads.js, so their counters can only
    ever stay frozen at whatever they reached before being turned off.
    Removing the keys keeps the file honest: what's on disk is exactly
    the set of currently-live slots. Idempotent, best-effort, runs once
    at startup — a failure here must never prevent the server booting.
    """
    try:
        with _ads_lock:
            stats = _load_ads_stats()
            removed = [k for k in list(stats.keys()) if k not in AD_ACTIVE_SLOTS]
            if not removed:
                return
            for k in removed:
                stats.pop(k, None)
            _flush_ads_stats()
        print("[bh-video] pruned retired ad slots: %s" % ", ".join(removed))
    except Exception as e:  # noqa: BLE001 - never block startup
        print("[bh-video] ad slot prune skipped: %s" % e)

# ---------------------------------------------------------------------------
# Daily unique-visitor persistence (visits.json)
# ---------------------------------------------------------------------------

def _today_str():
    """UTC+8 day string so 'daily UV' aligns with CN wall-clock."""
    now = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
    return now.strftime("%Y-%m-%d")

def _this_hour_str():
    """UTC+8 hour bucket key, e.g. "2026-12-11T14"."""
    now = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
    return now.strftime("%Y-%m-%dT%H")

def _load_visits():
    """Shape: { "YYYY-MM-DD": ["<ip-hash>", "<ip-hash>", ...], ... }"""
    if not os.path.isfile(VISITS_FILE):
        return {}
    try:
        with open(VISITS_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def _save_visits(visits):
    tmp_path = VISITS_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(visits, f, ensure_ascii=False, indent=2, sort_keys=True)
    os.replace(tmp_path, VISITS_FILE)

def _hash_ip(ip):
    """Store a short hash instead of raw IP for a bit of PII hygiene."""
    if not ip:
        return ""
    return hashlib.sha1(("bhv-salt::" + ip).encode("utf-8")).hexdigest()[:16]

def _record_visit(ip):
    """Record a unique visitor for today. Returns True if newly seen."""
    if not ip:
        return False
    ip_hash = _hash_ip(ip)
    day = _today_str()
    with _visits_lock:
        visits = _load_visits()
        day_list = visits.get(day)
        if not isinstance(day_list, list):
            day_list = []
        if ip_hash in day_list:
            return False
        day_list.append(ip_hash)
        visits[day] = day_list
        _save_visits(visits)
    # Hour bucket for the hour-level UV chart. UV granularity is one day,
    # so a visitor is placed in the hour they FIRST arrived and never
    # again that day — the hour buckets partition the day's visitors
    # instead of overlapping them.
    _record_visit_hour(ip_hash)
    return True

# ---------------------------------------------------------------------------
# Hourly unique-visitor persistence (visits_hourly.json)
# ---------------------------------------------------------------------------

def _load_visits_hourly():
    """Shape: { "YYYY-MM-DDTHH": ["<ip-hash>", ...], ... }"""
    if not os.path.isfile(VISITS_HOURLY_FILE):
        return {}
    try:
        with open(VISITS_HOURLY_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def _save_visits_hourly(data):
    tmp_path = VISITS_HOURLY_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(data, f, ensure_ascii=False, indent=2, sort_keys=True)
    os.replace(tmp_path, VISITS_HOURLY_FILE)

# Hour buckets accumulate 24 entries/day of IP-hash lists, so unlike the
# daily file they need pruning. 30 days is plenty for the dashboard (the
# hour view only ever shows the last 24h) while keeping the file small.
HOURLY_RETENTION_DAYS = 30

def _record_visit_hour(ip_hash):
    """
    Place a first-time-today visitor into the current hour bucket.

    UV is a daily figure: one IP counts once per day. The hour chart is
    just that same set of people distributed over the hours they arrived
    in, so a hash must never land in a second bucket on the same day. The
    caller already filtered on the day bucket, but this also scans the
    day's existing hour buckets — that closes the window where the day
    file lost the hash (deploy/restore) while the hour buckets survived,
    which would otherwise re-add the visitor at a later hour.
    """
    if not ip_hash:
        return
    key = _this_hour_str()
    day = key.split("T", 1)[0]
    cutoff = (
        datetime.datetime.utcnow()
        + datetime.timedelta(hours=8)
        - datetime.timedelta(days=HOURLY_RETENTION_DAYS)
    ).strftime("%Y-%m-%dT%H")
    with _visits_hourly_lock:
        data = _load_visits_hourly()
        # Already placed somewhere today → keep the first arrival hour.
        for k, hashes in data.items():
            if (
                isinstance(k, str)
                and k.startswith(day + "T")
                and isinstance(hashes, list)
                and ip_hash in hashes
            ):
                return
        bucket = data.get(key)
        if not isinstance(bucket, list):
            bucket = []
        bucket.append(ip_hash)
        data[key] = bucket
        # Drop stale hour buckets so the file can't grow unbounded.
        for k in [k for k in data if not isinstance(k, str) or k < cutoff]:
            data.pop(k, None)
        _save_visits_hourly(data)

def _normalize_hourly_first_visit():
    """
    Rewrite visits_hourly.json so each IP appears at most once per day,
    in the earliest hour bucket it exists in.

    Older data (and any day recorded before the daily-dedup rule) can
    have one visitor spread across several hour buckets, which made the
    hour totals exceed the day total. Collapsing each hash into its
    earliest bucket keeps the chart's shape and makes the buckets a true
    partition: sum(hours of a day) == that day's UV.

    Day hashes with no hour bucket at all are attributed to that day's
    earliest existing bucket, so the day and hour totals reconcile in
    both directions. A day with no hour buckets is left alone (nothing
    to place them in) — the day view stays authoritative there.

    Idempotent; returns the number of hashes that moved or were dropped.
    """
    hv = _load_visits_hourly()
    if not hv:
        return 0
    dv = _load_visits()

    # Group the existing buckets per day, ascending by hour.
    by_day = {}
    for key in hv:
        if isinstance(key, str) and "T" in key:
            by_day.setdefault(key.split("T", 1)[0], []).append(key)
    for keys in by_day.values():
        keys.sort()

    changed = 0
    out = {}
    for day, keys in by_day.items():
        placed = set()
        first_key = keys[0]
        for key in keys:
            kept = []
            for ip_hash in hv.get(key) or []:
                if not ip_hash or ip_hash in placed:
                    changed += 1
                    continue
                placed.add(ip_hash)
                kept.append(ip_hash)
            out[key] = kept
        # Hashes the day ledger knows about but no hour bucket does.
        for ip_hash in dv.get(day) or []:
            if ip_hash and ip_hash not in placed:
                out[first_key].append(ip_hash)
                placed.add(ip_hash)
                changed += 1

    if not changed:
        return 0
    with _visits_hourly_lock:
        _save_visits_hourly(out)
    return changed

def _backfill_visits_from_hours():
    """
    Rebuild missing day buckets by unioning the hour buckets behind them.

    visits.json and visits_hourly.json are two views of the same traffic.
    A deploy that removes one but not the other (git clean, reset --hard,
    a lost write, an operator deleting the "wrong" JSON) leaves the day
    and hour charts disagreeing: the hour view still has today's visitors
    while the day view restarted at 0.

    Since both files store the same IP hashes, the day bucket can be
    reconstructed: day_hashes ⊇ union(hour_hashes of that day). Only
    adds, never removes, so it is safe and idempotent.

    Returns the list of day keys that were repaired.
    """
    hourly = _load_visits_hourly()
    per_day = {}
    for key, hashes in hourly.items():
        if not isinstance(key, str) or "T" not in key or not isinstance(hashes, list):
            continue
        per_day.setdefault(key.split("T", 1)[0], []).extend(hashes)
    if not per_day:
        return []

    repaired = []
    with _visits_lock:
        visits = _load_visits()
        changed = False
        for day, hashes in per_day.items():
            existing = visits.get(day)
            if not isinstance(existing, list):
                existing = []
            before = len(set(existing))
            merged = set(existing).union(hashes)
            if len(merged) > before:
                visits[day] = sorted(merged)
                changed = True
                repaired.append(day)
        if changed:
            _save_visits(visits)
    return repaired

# ---------------------------------------------------------------------------
# Daily metrics persistence (daily.json)
# ---------------------------------------------------------------------------
# The lifetime counters in views.json / ads_stats.json / likes.json are
# cumulative — they can't answer "how many plays on 12-03?". This file
# keeps a per-day snapshot of every metric the dashboard charts, so the
# admin can plot daily AND monthly trends without rescanning anything.
#
# Shape:
#   {
#     "2026-12-03": {
#         "opens": 12, "plays": 9, "ends": 1,
#         "ad_impressions": 40, "ad_clicks": 2,
#         "likes": 1,
#     },
#     ...
#   }
# UV per day already lives in visits.json (as an IP hash list), so it is
# NOT duplicated here.
#
# Same caching strategy as ads_stats: increments update the in-memory
# cache synchronously and the disk write happens on a daemon thread, so a
# slow cloud volume can never stall a telemetry request.
_DAILY_METRICS = ("opens", "plays", "ends", "ad_impressions", "ad_clicks", "likes")

_daily_cache = None
_daily_lock = threading.Lock()

def _load_daily():
    """Return the shared daily-metrics cache, loading from disk once."""
    global _daily_cache
    if _daily_cache is not None:
        return _daily_cache
    data = {}
    if os.path.isfile(DAILY_FILE):
        try:
            with open(DAILY_FILE, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                data = loaded
        except (OSError, ValueError):
            data = {}
    _daily_cache = data
    return data

def _flush_daily():
    """Synchronous disk write of the current daily-metrics cache."""
    stats = _daily_cache
    if stats is None:
        return
    tmp_path = DAILY_FILE + ".tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(stats, f, ensure_ascii=False, indent=2, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, DAILY_FILE)
    except OSError:
        pass  # best-effort: next increment retries the write

def _bump_daily(metric, amount=1, day=None):
    """
    Increment `metric` for `day` (default: today, UTC+8) by `amount`.

    Writes are serialised under _daily_lock and flushed on a background
    thread so callers stay non-blocking; the in-memory value is updated
    immediately so the very next dashboard read sees it.

    Also mirrors the increment into the matching HOUR bucket (hourly.json)
    so the dashboard can chart hour-level trends. Both writes happen in
    the same call site so a metric can never be counted by day but
    missed by hour.
    """
    if metric not in _DAILY_METRICS:
        return
    day = day or _today_str()
    with _daily_lock:
        data = _load_daily()
        entry = data.get(day)
        if not isinstance(entry, dict):
            entry = {}
        for k in _DAILY_METRICS:
            if not isinstance(entry.get(k), int):
                entry[k] = 0
        entry[metric] = int(entry.get(metric, 0)) + int(amount)
        data[day] = entry
    try:
        t = threading.Thread(target=_flush_daily, daemon=True)
        t.start()
    except Exception:
        _flush_daily()

    # Only mirror into an hour bucket for "now" — a back-dated daily
    # bump has no meaningful hour to attribute it to.
    if day == _today_str():
        _bump_hourly(metric, amount)

# ---------------------------------------------------------------------------
# Hourly metrics persistence (hourly.json)
# ---------------------------------------------------------------------------
# Same shape/semantics as daily.json, just keyed by "YYYY-MM-DDTHH".
# Required because daily.json can't answer "what happened between 14:00
# and 15:00?" — the dashboard's hour view needs its own ledger.

_hourly_cache = None

def _load_hourly():
    global _hourly_cache
    if _hourly_cache is not None:
        return _hourly_cache
    data = {}
    if os.path.isfile(HOURLY_FILE):
        try:
            with open(HOURLY_FILE, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                data = loaded
        except (OSError, ValueError):
            data = {}
    _hourly_cache = data
    return data

def _flush_hourly():
    stats = _hourly_cache
    if stats is None:
        return
    tmp_path = HOURLY_FILE + ".tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(stats, f, ensure_ascii=False, indent=2, sort_keys=True)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, HOURLY_FILE)
    except OSError:
        pass

def _bump_hourly(metric, amount=1):
    """Increment `metric` for the current UTC+8 hour bucket."""
    if metric not in _DAILY_METRICS:
        return
    key = _this_hour_str()
    cutoff = (
        datetime.datetime.utcnow()
        + datetime.timedelta(hours=8)
        - datetime.timedelta(days=HOURLY_RETENTION_DAYS)
    ).strftime("%Y-%m-%dT%H")
    with _hourly_lock:
        data = _load_hourly()
        entry = data.get(key)
        if not isinstance(entry, dict):
            entry = {}
        for k in _DAILY_METRICS:
            if not isinstance(entry.get(k), int):
                entry[k] = 0
        entry[metric] = int(entry.get(metric, 0)) + int(amount)
        data[key] = entry
        # Prune stale hour buckets (same retention as the UV ledger).
        for k in [k for k in data if not isinstance(k, str) or k < cutoff]:
            data.pop(k, None)
    try:
        t = threading.Thread(target=_flush_hourly, daemon=True)
        t.start()
    except Exception:
        _flush_hourly()

# ---------------------------------------------------------------------------
# Per-episode daily play ledger (episode_daily.json)
# ---------------------------------------------------------------------------
# views.json holds LIFETIME totals per episode and daily.json holds a
# SITE-WIDE per-day total — neither can answer "which episodes were
# played the most in the last 7 days?", which is what the admin
# "视频播放次数排行" leaderboard now shows. So we keep one extra ledger:
#
#   {
#     "2026-12-15": { "<videoId>": 37, "<videoId>": 12, ... },
#     "2026-12-14": { ... },
#     ...
#   }
#
# Only PLAYS are recorded (the leaderboard ranks by plays). Buckets older
# than EPISODE_DAILY_KEEP_DAYS are pruned on every write, so the file stays
# bounded at (retention × episodes) integers. Retention is deliberately
# longer than the 7-day window so a slightly future window change doesn't
# silently lose history.
EPISODE_DAILY_KEEP_DAYS = 30
EPISODE_STATS_WINDOW_DAYS = 7

_episode_daily_cache = None
_episode_daily_lock = threading.Lock()


def _load_episode_daily():
    """Return the shared per-episode daily cache, loading from disk once."""
    global _episode_daily_cache
    if _episode_daily_cache is not None:
        return _episode_daily_cache
    data = {}
    if os.path.isfile(EPISODE_DAILY_FILE):
        try:
            with open(EPISODE_DAILY_FILE, "r", encoding="utf-8") as f:
                loaded = json.load(f)
            if isinstance(loaded, dict):
                data = loaded
        except (OSError, ValueError):
            data = {}
    _episode_daily_cache = data
    return data


def _flush_episode_daily():
    """Synchronous disk write of the per-episode daily cache."""
    stats = _episode_daily_cache
    if stats is None:
        return
    tmp_path = EPISODE_DAILY_FILE + ".tmp"
    try:
        with open(tmp_path, "w", encoding="utf-8") as f:
            json.dump(stats, f, ensure_ascii=False, indent=2, sort_keys=True)
        os.replace(tmp_path, EPISODE_DAILY_FILE)
    except OSError:
        pass  # best-effort: one lost tick only undercounts one play


def _bump_episode_daily(video_id, amount=1):
    """
    Record `amount` plays for `video_id` on today's (UTC+8) bucket.

    Same pattern as _bump_daily / _bump_hourly: the in-memory cache is
    updated synchronously (so the very next dashboard read sees the
    play) and the disk write is handed to a daemon thread, keeping the
    telemetry request off the disk's critical path.
    """
    if not video_id:
        return
    day = _today_str()
    cutoff = (
        datetime.datetime.utcnow()
        + datetime.timedelta(hours=8)
        - datetime.timedelta(days=EPISODE_DAILY_KEEP_DAYS)
    ).strftime("%Y-%m-%d")
    with _episode_daily_lock:
        data = _load_episode_daily()
        entry = data.get(day)
        if not isinstance(entry, dict):
            entry = {}
        entry[video_id] = int(entry.get(video_id) or 0) + int(amount)
        data[day] = entry
        # Prune stale day buckets so the file can't grow without bound.
        for k in [k for k in data if not isinstance(k, str) or k < cutoff]:
            data.pop(k, None)
    try:
        t = threading.Thread(target=_flush_episode_daily, daemon=True)
        t.start()
    except Exception:
        _flush_episode_daily()


def _episode_plays_window(window_days=None):
    """
    Sum per-episode plays over the last `window_days` days, INCLUDING
    today (so the default 7 means "today + the previous 6 days").

    Returns {videoId: plays}. Episodes with no recorded plays in the
    window are simply absent from the map.
    """
    days = int(window_days or EPISODE_STATS_WINDOW_DAYS)
    today = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
    wanted = {
        (today - datetime.timedelta(days=i)).strftime("%Y-%m-%d")
        for i in range(days)
    }
    totals = {}
    with _episode_daily_lock:
        data = _load_episode_daily()
        for day, per_ep in data.items():
            if day not in wanted or not isinstance(per_ep, dict):
                continue
            for vid, n in per_ep.items():
                try:
                    totals[vid] = totals.get(vid, 0) + int(n or 0)
                except (TypeError, ValueError):
                    continue
    return totals


def _reconcile_day_hour_totals(metrics=None):
    """
    Make every day's hour buckets sum to that day's total.

    daily.json and hourly.json are written from a single call site, so
    they agree for anything recorded by the current code. They can still
    diverge for HISTORICAL reasons: an older build wrote daily.json
    without mirroring into an hour bucket, a deploy restored one file
    from an older backup, a flush died between the two writes. The
    symptom is a day bar that is larger than the sum of that day's hour
    bars — e.g. "按天 合计 14 / 按小时 合计 12" where all 14 plays are on
    the current day and the 24h window should therefore contain all 14.

    Reconciliation is monotone: the per-metric max(day total, hour sum)
    is taken as truth and the deficit is added to the day's EARLIEST
    hour bucket. Nothing is ever decremented, so a deployed counter can't
    lose hits, and a second run is a no-op.

    Days with no hour bucket at all are skipped — hour buckets only reach
    back HOURLY_RETENTION_DAYS, and there is no hour to attribute them
    to. Returns { "YYYY-MM-DD": {metric: delta} } for what was touched.
    """
    metrics = metrics or _DAILY_METRICS
    day_data = _load_daily()
    hour_data = _load_hourly()
    if not day_data or not hour_data:
        return {}

    # Group hour keys per day, ascending, so "earliest" is deterministic.
    keys_by_day = {}
    for key in hour_data:
        if isinstance(key, str) and "T" in key:
            keys_by_day.setdefault(key.split("T", 1)[0], []).append(key)
    for keys in keys_by_day.values():
        keys.sort()

    fixed = {}
    with _daily_lock, _hourly_lock:
        for day, keys in sorted(keys_by_day.items()):
            day_entry = day_data.get(day)
            if not isinstance(day_entry, dict):
                continue
            deltas = {}
            for metric in metrics:
                day_total = int(day_entry.get(metric) or 0)
                hour_sum = 0
                for key in keys:
                    bucket = hour_data.get(key)
                    if isinstance(bucket, dict):
                        hour_sum += int(bucket.get(metric) or 0)
                if hour_sum < day_total:
                    # Day ledger is ahead: push the deficit into the
                    # earliest hour so the chart still adds up.
                    target = hour_data.get(keys[0])
                    if not isinstance(target, dict):
                        target = {}
                        hour_data[keys[0]] = target
                    target[metric] = int(target.get(metric) or 0) + (
                        day_total - hour_sum
                    )
                    deltas[metric] = day_total - hour_sum
                elif hour_sum > day_total:
                    # Hour ledger is ahead (restored hour file, or a
                    # partial daily write). Raise the day instead.
                    day_entry[metric] = hour_sum
                    deltas[metric] = hour_sum - day_total
            if deltas:
                fixed[day] = deltas

        if fixed:
            _flush_daily()
            _flush_hourly()
    return fixed

def _merged_day_hashes(visits=None, hourly=None):
    """
    Per-day visitor hashes: the day bucket UNION every hour bucket of
    that day.

    Why union rather than trust visits.json: it is the ONLY way the day
    view and the hour view can't contradict each other. The two files
    hold the same IP hashes under different keys, so any situation where
    one is truncated, deleted, restored from an older backup or written
    partially (a crashed flush, a deploy that removed one file) makes
    the day chart show fewer people than the hour chart demonstrably
    saw. Unioning on read makes the hour buckets a second source of
    truth for recent days, and costs nothing — the hourly file is
    already capped at 30 days.

    Old days (past the hour-retention window) simply have no hour
    buckets left and fall back to the day bucket alone.

    Returns { "YYYY-MM-DD": set(ip_hash), ... }.
    """
    if visits is None:
        visits = _load_visits()
    if hourly is None:
        hourly = _load_visits_hourly()

    merged = {}
    for day, hashes in visits.items():
        if isinstance(day, str) and isinstance(hashes, list):
            merged[day] = set(hashes)
    for key, hashes in hourly.items():
        if not isinstance(key, str) or "T" not in key or not isinstance(hashes, list):
            continue
        merged.setdefault(key.split("T", 1)[0], set()).update(hashes)
    return merged

def _daily_series(days=30, months=12):
    """
    Build chart-ready daily and monthly rollups from daily.json plus
    visits.json + visits_hourly.json (which together give per-day UV).

    Returns (daily, monthly):
      daily   — last `days` days ascending, each:
                { date, uv, plays, opens, ends,
                  ad_impressions, ad_clicks, ad_ctr, likes }
      monthly — last `months` months ascending, each:
                { month, uv, plays, opens, ends,
                  ad_impressions, ad_clicks, ad_ctr, likes }
                Where UV is the SUM of daily UV in that month (i.e.
                "visitor-days", matching how the daily chart counts)
                and every other metric is a plain sum.

    Per-day UV is the size of `_merged_day_hashes()`, not just the
    visits.json bucket, so the day chart can never show fewer people
    than the hour chart for the same date.
    """
    data = _load_daily()
    merged = _merged_day_hashes()
    now = datetime.datetime.utcnow() + datetime.timedelta(hours=8)

    def _metrics_for(day_key):
        entry = data.get(day_key)
        if not isinstance(entry, dict):
            entry = {}
        imp = int(entry.get("ad_impressions") or 0)
        clk = int(entry.get("ad_clicks") or 0)
        return {
            "uv": len(merged.get(day_key) or ()),
            "opens": int(entry.get("opens") or 0),
            "plays": int(entry.get("plays") or 0),
            "ends": int(entry.get("ends") or 0),
            "ad_impressions": imp,
            "ad_clicks": clk,
            "ad_ctr": round(clk / imp * 100, 2) if imp > 0 else 0.0,
            "likes": int(entry.get("likes") or 0),
        }

    daily = []
    for i in range(days - 1, -1, -1):
        d = (now - datetime.timedelta(days=i)).strftime("%Y-%m-%d")
        row = {"date": d}
        row.update(_metrics_for(d))
        daily.append(row)

    monthly = []
    for i in range(months - 1, -1, -1):
        # Walk back i calendar months from the current month.
        y, m = now.year, now.month
        for _ in range(i):
            m -= 1
            if m == 0:
                m = 12
                y -= 1
        key = "%04d-%02d" % (y, m)
        agg = {
            "month": key,
            "uv": 0, "opens": 0, "plays": 0, "ends": 0,
            "ad_impressions": 0, "ad_clicks": 0, "likes": 0,
        }
        for day_key, day_hashes in merged.items():
            if not day_key.startswith(key):
                continue
            agg["uv"] += len(day_hashes)
        for day_key, entry in data.items():
            if not isinstance(day_key, str) or not day_key.startswith(key):
                continue
            if not isinstance(entry, dict):
                continue
            for k in ("opens", "plays", "ends", "ad_impressions", "ad_clicks", "likes"):
                agg[k] += int(entry.get(k) or 0)
        agg["ad_ctr"] = (
            round(agg["ad_clicks"] / agg["ad_impressions"] * 100, 2)
            if agg["ad_impressions"] > 0
            else 0.0
        )
        monthly.append(agg)

    return daily, monthly

def _unique_uv(day_keys=None, hour_keys=None, visits=None, hourly=None):
    """
    Count DISTINCT visitors across a set of buckets.

    Per-bucket UV (len(bucket)) is correct for that bucket, but summing
    buckets is only a "visitor-days" / "visitor-hours" figure — one
    person browsing across three hours inflates the total three times.
    Any headline "合计" for UV has to union the IP hashes first, which is
    what this does. Same hashing everywhere, so a day bucket and an hour
    bucket can be unioned directly.

    `visits` / `hourly` are the already-loaded dicts; pass them in to
    avoid re-reading the JSON files for every window.
    """
    seen = set()
    if day_keys:
        # Unioned per-day hashes, so a day contributes everyone its hour
        # buckets saw even if visits.json under-reported that date.
        merged = _merged_day_hashes(visits, hourly)
        for key in day_keys:
            seen.update(merged.get(key) or ())
    if hour_keys:
        if hourly is None:
            hourly = _load_visits_hourly()
        for key in hour_keys:
            seen.update(hourly.get(key) or [])
    return len(seen)

def _uv_windows():
    """
    Deduplicated UV for every window the dashboard shows, using the same
    bucket ranges as _daily_series() / _hourly_series() so the numbers
    always line up with the bars.
    """
    now = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
    base = now.replace(minute=0, second=0, microsecond=0)
    visits = _load_visits()
    hourly = _load_visits_hourly()

    def _day(i):
        return (now - datetime.timedelta(days=i)).strftime("%Y-%m-%d")

    def _hour(i):
        return (base - datetime.timedelta(hours=i)).strftime("%Y-%m-%dT%H")

    def _uv(days=None, hours=None):
        return _unique_uv(days, hours, visits, hourly)

    month_key = now.strftime("%Y-%m")
    months_12 = set()
    y, m = now.year, now.month
    for _ in range(12):
        months_12.add("%04d-%02d" % (y, m))
        m -= 1
        if m == 0:
            m = 12
            y -= 1

    days_7 = [_day(i) for i in range(6, -1, -1)]
    days_30 = [_day(i) for i in range(29, -1, -1)]
    hours_24 = [_hour(i) for i in range(23, -1, -1)]

    def _days_in(months):
        return [k for k in visits if isinstance(k, str) and k[:7] in months]

    return {
        "today": _uv(days=[_day(0)]),
        "hour": _uv(hours=[_hour(0)]),
        "last_24h": _uv(hours=hours_24),
        "last_7d": _uv(days=days_7),
        "last_30d": _uv(days=days_30),
        # Month / year windows use day buckets: they are the source of
        # truth for "who visited", while hour buckets only roll back 30
        # days and would undercount a long window.
        "this_month": _uv(days=_days_in({month_key})),
        "last_12mo": _uv(days=_days_in(months_12)),
        # Aliases matching the chart windows exactly, so the front end
        # never has to guess which window a 合计 belongs to.
        "window_day": _uv(days=days_30),
        "window_week": _uv(days=days_7),
        "window_hour": _uv(hours=hours_24),
        "window_month": _uv(days=_days_in(months_12)),
        # Which buckets each window was built from. The hour view reads
        # visits_hourly.json, the day view reads visits.json; if those two
        # files ever diverge (e.g. one was deleted on deploy) the totals
        # will differ and this makes the cause visible instead of looking
        # like an arithmetic bug.
        "sources": {
            "today_day_buckets": len(visits.get(_day(0)) or []),
            "today_hour_buckets": sum(
                len(hourly.get(k) or []) for k in hourly
                if isinstance(k, str) and k.startswith(_day(0))
            ),
        },
    }

def _hourly_series(hours=24):
    """
    Build the hour-level rollup the dashboard's "按小时" view renders.

    Returns a list of `hours` entries ascending, ending at the current
    hour (UTC+8). UV per hour comes from visits_hourly.json, which holds
    each visitor in exactly ONE bucket per day — the hour they first
    arrived. So a day's 24 buckets are a partition of that day's UV:
    adding them up gives the day figure, not a "visitor-hours" total.
    Every other metric comes from hourly.json.

    Each entry: { hour, label, uv, opens, plays, ends,
                 ad_impressions, ad_clicks, ad_ctr, likes }
    where `hour` is the raw "YYYY-MM-DDTHH" bucket key and `label` is a
    chart-friendly "HH:00" (midnight or the first bucket of a new day
    gets the date prefix so a 24h window spanning two days stays
    unambiguous).
    """
    hourly_visits = _load_visits_hourly()
    data = _load_hourly()
    now = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
    # Truncate to the top of the current hour, then walk back.
    base = now.replace(minute=0, second=0, microsecond=0)

    out = []
    for i in range(hours - 1, -1, -1):
        ts = base - datetime.timedelta(hours=i)
        key = ts.strftime("%Y-%m-%dT%H")
        entry = data.get(key)
        if not isinstance(entry, dict):
            entry = {}
        imp = int(entry.get("ad_impressions") or 0)
        clk = int(entry.get("ad_clicks") or 0)
        label = ts.strftime("%H:00")
        # Prefix the date on midnight (or on the leftmost bucket) so a
        # rolling 24h window that crosses a day boundary is readable.
        if ts.hour == 0 or i == hours - 1:
            label = ts.strftime("%m-%d %H:00")
        out.append(
            {
                "hour": key,
                "label": label,
                "uv": len(hourly_visits.get(key) or []),
                "opens": int(entry.get("opens") or 0),
                "plays": int(entry.get("plays") or 0),
                "ends": int(entry.get("ends") or 0),
                "ad_impressions": imp,
                "ad_clicks": clk,
                "ad_ctr": round(clk / imp * 100, 2) if imp > 0 else 0.0,
                "likes": int(entry.get("likes") or 0),
            }
        )
    return out

# ---------------------------------------------------------------------------
# Likes persistence (likes.json)
# ---------------------------------------------------------------------------
# Shape: { "<seriesId>": <int count>, ... }
# Simplified model: every tap of the heart increments the counter by 1.
# There is NO per-user dedup / "one like per IP" check — the heart is a
# pure, additive tap counter (fire-and-forget +1 per click). The red
# "liked" visual state is tracked only locally in the browser session.

def _load_likes():
    if not os.path.isfile(LIKES_FILE):
        return {}
    try:
        with open(LIKES_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}

def _migrate_likes():
    """
    One-off data migration (best-effort, idempotent).

    Older builds stored likes as a per-series LIST of hashed IPs:
        { "<seriesId>": ["<hash>", "<hash>", ...] }
    The simplified model keeps just a plain INTEGER counter:
        { "<seriesId>": <int> }
    This collapses any pre-existing list into its length so historical
    like counts are NOT lost on upgrade. Runs once at process start;
    safe to call even when the file is already in the new shape.
    """
    if not os.path.isfile(LIKES_FILE):
        return
    try:
        with open(LIKES_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return
    if not isinstance(data, dict):
        return
    migrated = False
    for sid, val in list(data.items()):
        if isinstance(val, list):
            data[sid] = len(val)
            migrated = True
        elif not isinstance(val, int):
            # Drop unrecognised shapes rather than crashing downstream.
            data.pop(sid, None)
            migrated = True
    if migrated:
        try:
            _save_likes(data)
        except OSError:
            pass

def _save_likes(likes):
    tmp_path = LIKES_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(likes, f, ensure_ascii=False, indent=2, sort_keys=True)
    os.replace(tmp_path, LIKES_FILE)

def _toggle_like(series_id, ip=None):
    """
    Register a like for (series_id). Simplified semantics:
      • EVERY call increments the counter by exactly 1.
      • No IP dedup, no "one like per user" rule — it's a pure additive
        tap counter. The `ip` argument is accepted for backward
        compatibility with the route handler but is no longer used.

    Returns:
        { "liked": True, "count": int }
    where ``count`` is the total number of taps recorded for this series.
    The function name is kept as ``_toggle_like`` to avoid churning the
    public route surface.
    """
    if not series_id:
        return {"liked": False, "count": 0}
    with _likes_lock:
        likes = _load_likes()
        # Stored value is now a plain integer counter.
        cur = likes.get(series_id)
        cur = cur if isinstance(cur, int) else 0
        likes[series_id] = cur + 1
        _save_likes(likes)
    # Per-day tally for the dashboard trend charts (likes.json only keeps
    # the lifetime total, which can't be broken down by day).
    _bump_daily("likes")
    return {"liked": True, "count": cur + 1}

def _get_likes_summary(ip=None):
    """
    Return a dict for every series known in likes.json:
        { "<seriesId>": { "count": int, "liked_by_me": bool } }
    The `count` is a plain additive tap counter. `liked_by_me` is always
    False now — the simplified model does not track per-user likes, so
    the client cannot know "did *I* like this". The red heart state is
    tracked only in the browser's local session.
    """
    with _likes_lock:
        likes = _load_likes()
    out = {}
    for sid, count in (likes or {}).items():
        if not isinstance(count, int):
            continue
        out[sid] = {
            "count": count,
            "liked_by_me": False,
        }
    return out

# ---------------------------------------------------------------------------
# Admin session helpers
# ---------------------------------------------------------------------------

def _issue_admin_token():
    tok = secrets.token_urlsafe(24)
    with _admin_sessions_lock:
        _admin_sessions[tok] = time.time() + ADMIN_TOKEN_TTL
        # Opportunistically prune expired tokens so the map stays small.
        now = time.time()
        for k in [k for k, exp in _admin_sessions.items() if exp < now]:
            _admin_sessions.pop(k, None)
    return tok

def _validate_admin_token(tok):
    if not tok:
        return False
    with _admin_sessions_lock:
        exp = _admin_sessions.get(tok)
        if not exp or exp < time.time():
            _admin_sessions.pop(tok, None)
            return False
        return True


# ---------------------------------------------------------------------------
# HTTP handler
# ---------------------------------------------------------------------------

class BHVideoHandler(SimpleHTTPRequestHandler):
    """Static file server with extra /api/* endpoints."""

    # Static assets we never want browsers (or intermediate caches) to
    # hold onto — these are the entry files whose contents can change
    # on every deploy without filename-level versioning. The rest
    # (images, mp4, fonts) are allowed to use the default heuristic
    # cache since they're content-addressed by URL.
    _NO_CACHE_SUFFIXES = (".html", ".htm", ".json", ".map")

    # Suffixes we're willing to gzip-encode on the fly. All of these are
    # text-based and compress 60-80 %. Keep binary assets (jpg/mp4/woff)
    # OUT of this list — they'd just waste CPU with ~0 payload saving.
    _GZIP_SUFFIXES = (".js", ".css", ".svg", ".map", ".txt", ".xml")

    # Minimum response size before we bother with gzip. Below this the
    # compression framing overhead can actually make the body bigger.
    _GZIP_MIN_BYTES = 1024

    # Enable HTTP/1.1 keep-alive so the browser can reuse the same TCP
    # connection for every static asset (html + 4 js + css + imgs). On
    # a cold tab this saves 6-10 TLS handshakes.
    protocol_version = "HTTP/1.1"

    # ---- gzip cache (module-level) ---------------------------------------
    # Compressing the same .js/.css on every request wastes CPU and, under
    # CPython's GIL, serialises concurrent static-asset requests (which is
    # exactly why player.js could take seconds). We memoize on the file's
    # (path, mtime, size): a new deploy bumps ?v= but keeps the path, so a
    # changed file is detected via mtime/size and re-compressed once.
    @staticmethod
    @functools.lru_cache(maxsize=64)
    def _gzip_cached(fs_path, mtime, size):
        try:
            with open(fs_path, "rb") as f:
                raw = f.read()
            return gzip.compress(raw, compresslevel=6)
        except OSError:
            return b""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT_DIR, **kwargs)

    def _path_lower(self):
        try:
            return (self.path or "").split("?", 1)[0].split("#", 1)[0].lower()
        except Exception:
            return ""

    def end_headers(self):
        """
        Inject Cache-Control before every response is finalised.

        Policy:
        - Static assets requested with a cache-busting query string
          (``?v=20261035``) are treated as immutable: we send a one-year
          max-age so a repeat visit reuses the local copy entirely with
          no revalidation round-trip. Any new deploy bumps the ``?v=``
          number and the browser treats it as a brand-new URL.
        - HTML / JSON / source maps keep ``no-cache, must-revalidate``
          so a code push is picked up on the next refresh.
        - API handlers set their own ``Cache-Control: no-store`` via
          :meth:`_send_json` before calling :meth:`end_headers`; the
          duplicate header is harmless but we skip the override when a
          value has already been sent to keep responses tidy.
        """
        try:
            path = self._path_lower()
            has_version = ("?v=" in (self.path or ""))

            buf = getattr(self, "_headers_buffer", []) or []
            already_cached = any(
                isinstance(h, (bytes, bytearray))
                and h.lower().startswith(b"cache-control:")
                for h in buf
            )
            if not already_cached:
                # HTML must revalidate ALWAYS, even when it carries a
                # ``?v=`` suffix. The page references versioned assets
                # inside it, so caching the page itself means a deploy
                # never reaches the browser — and an edge cache (EdgeOne)
                # will happily hold that stale copy for a year. Only real
                # assets (js/css/img) are safe to mark immutable, because
                # a code change bumps *their* ?v= and gets a new URL.
                is_doc = path.endswith(self._NO_CACHE_SUFFIXES) or path == "/" or path.endswith("/")
                if has_version and not is_doc:
                    self.send_header(
                        "Cache-Control", "public, max-age=31536000, immutable"
                    )
                elif is_doc:
                    self.send_header("Cache-Control", "no-cache, must-revalidate")
                    self.send_header("Pragma", "no-cache")
                    self.send_header("Expires", "0")
        except Exception:
            # Never let a header-injection bug sink a response.
            pass
        super().end_headers()

    # ---- Static-file gzip -------------------------------------------------
    def _try_serve_gzipped_static(self):
        """
        If the request is for a gzip-eligible static text file and the
        client advertises gzip support, serve a (cached) gzipped body in
        ONE write(). Returns True when handled, False when the default
        static handler should run.

        This replaces the default ``shutil.copyfileobj`` streaming for
        text assets, which on the stock Python ``http.server`` has been
        observed to stall for tens of seconds on slow uplinks because
        the 16-KiB blocking writes don't play well with small TCP
        windows. For 25 KiB of JS we'd rather pay ~5 ms of CPU to gzip
        it to 8 KiB and ship it in ONE write().

        The gzip payload is memoized by (path, mtime, size) so concurrent
        requests for the same asset (e.g. player.js fetched by 10 tabs)
        share ONE compressed buffer instead of each re-compressing under
        the GIL — that serialization was the root cause of multi-second
        player.js latency.
        """
        try:
            path = self._path_lower()
            if not path.endswith(self._GZIP_SUFFIXES):
                return False
            accept = (self.headers.get("Accept-Encoding") or "").lower()
            if "gzip" not in accept:
                return False
            fs_path = self.translate_path(self.path)
            if not os.path.isfile(fs_path):
                return False
            size = os.path.getsize(fs_path)
            if size < self._GZIP_MIN_BYTES:
                return False

            mtime = os.path.getmtime(fs_path)
            body = self._gzip_cached(fs_path, mtime, size)
            if not body:
                return False  # read error — fall back to stock handler

            ctype = self.guess_type(fs_path)
            last_mod = datetime.datetime.utcfromtimestamp(mtime).strftime(
                "%a, %d %b %Y %H:%M:%S GMT"
            )

            # Respect conditional GETs — if the browser already has this
            # exact file cached (matched on mtime), answer 304 with no
            # body instead of re-shipping 8 KiB over a slow link.
            since = self.headers.get("If-Modified-Since")
            if since and since.strip() == last_mod:
                self.send_response(HTTPStatus.NOT_MODIFIED)
                self.send_header("Last-Modified", last_mod)
                self.end_headers()
                return True

            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Vary", "Accept-Encoding")
            self.send_header("Last-Modified", last_mod)
            # Cache-Control is injected by our overridden end_headers().
            self.end_headers()
            self.wfile.write(body)
            return True
        except Exception as exc:
            sys.stderr.write(
                "[bh-video] gzip static failed for %s: %s\n" % (self.path, exc)
            )
            return False

    # ---- API helpers ------------------------------------------------------
    def _send_json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")

        # Negotiate gzip. The home-feed catalog payload grows linearly
        # with imported series and is JSON (very compressible — often 70-80%
        # smaller gzipped), so this single change can shave hundreds of KB
        # off a 50-series catalog response.
        encoding = ""
        if len(body) >= 1024:
            accept = (self.headers.get("Accept-Encoding") or "").lower()
            if "gzip" in accept:
                try:
                    body = gzip.compress(body, compresslevel=6)
                    encoding = "gzip"
                except Exception:
                    encoding = ""

        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if encoding:
            self.send_header("Content-Encoding", encoding)
            self.send_header("Vary", "Accept-Encoding")
        self.end_headers()
        self.wfile.write(body)

    def _send_error_json(self, status, message):
        self._send_json(status, {"ok": False, "error": message})

    def _read_json_body(self, max_bytes):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > max_bytes:
            return None, "empty or oversized body"
        try:
            raw = self.rfile.read(length)
            return json.loads(raw.decode("utf-8")), None
        except (ValueError, UnicodeDecodeError):
            return None, "invalid JSON body"

    def _read_body_bytes(self, max_bytes):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > max_bytes:
            raise ValueError("oversized body")
        return self.rfile.read(length)

    @staticmethod
    def _extract_first_file(body, boundary):
        """Pull the raw bytes of the first file part out of a multipart body."""
        delimiter = ("--" + boundary).encode("utf-8")
        parts = body.split(delimiter)
        for part in parts:
            # Each part looks like: \r\n<headers>\r\n\r\n<content>\r\n
            if b"\r\n\r\n" not in part:
                continue
            head, _, content = part.partition(b"\r\n\r\n")
            if b"filename=" not in head:
                continue
            # Strip the trailing \r\n added by the boundary terminator.
            if content.endswith(b"\r\n"):
                content = content[:-2]
            return content
        return b""

    @staticmethod
    def _extract_first_file_with_name(body, boundary):
        """
        Like `_extract_first_file`, but also returns the original
        filename from the part's `Content-Disposition` header — needed
        when the caller has to pick a file extension (e.g. ad creative
        uploads), unlike `_extract_first_file`'s JSON-import callers
        which don't care what the file was named.

        Returns (filename, content_bytes); filename is "" if the part
        has no parseable filename.
        """
        delimiter = ("--" + boundary).encode("utf-8")
        parts = body.split(delimiter)
        for part in parts:
            if b"\r\n\r\n" not in part:
                continue
            head, _, content = part.partition(b"\r\n\r\n")
            if b"filename=" not in head:
                continue
            if content.endswith(b"\r\n"):
                content = content[:-2]
            filename = ""
            m = re.search(rb'filename="([^"]*)"', head)
            if m:
                try:
                    filename = m.group(1).decode("utf-8", "ignore")
                except Exception:
                    filename = ""
            return filename, content
        return "", b""

    @staticmethod
    def _parse_form_field(body, boundary, field_name):
        """Return the value of a non-file text field, or '' if absent."""
        delimiter = ("--" + boundary).encode("utf-8")
        parts = body.split(delimiter)
        needle = ('name="%s"' % field_name).encode("utf-8")
        for part in parts:
            if b"\r\n\r\n" not in part:
                continue
            head, _, content = part.partition(b"\r\n\r\n")
            if needle not in head or b"filename=" in head:
                continue
            if content.endswith(b"\r\n"):
                content = content[:-2]
            return content.decode("utf-8", "ignore")
        return ""

    def _client_ip(self):
        """
        Real client IP, taken ONLY from the `EO-Client-IP` header that
        Tencent Cloud EdgeOne sets to the real end-user IP and
        overwrites on every request before it reaches the origin (a
        forged client-sent value never survives the edge).

        No other header (`X-Forwarded-For`, etc.) and no TCP-peer
        fallback is used on purpose: without EdgeOne in front, there is
        no trustworthy way to tell a real visitor IP from one the
        requester simply made up. Per product decision, a request with
        no `EO-Client-IP` is simply excluded from IP-based stats
        (UV dedup, etc.) rather than guessed at — callers must treat
        `""` as "do not count this request", not as a valid IP.
        """
        return (self.headers.get("EO-Client-IP") or "").strip()

    def _bearer_token(self):
        auth = self.headers.get("Authorization") or ""
        if auth.lower().startswith("bearer "):
            return auth[7:].strip()
        return ""

    # ---- Routing ----------------------------------------------------------
    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/stats":
            with _data_lock:
                stats = _load_stats()
            self._send_json(HTTPStatus.OK, stats)
            return
        if path == "/api/likes":
            # Public summary of likes. Shape per series:
            #   { "<seriesId>": { "count": int, "liked_by_me": bool } }
            # `count` is a plain additive tap counter. `liked_by_me` is
            # now always False (no per-user tracking), so the heart's
            # red state is decided purely by the client's local session.
            summary = _get_likes_summary(self._client_ip())
            self._send_json(HTTPStatus.OK, summary)
            return
        if path == "/api/library":
            with _library_lock:
                imported = _load_library()
            self._send_json(HTTPStatus.OK, {"imported": imported})
            return
        if path == "/api/library/catalog":
            # Lightweight projection: drops the per-episode `src` URLs so
            # the H5 feed only pays ~1-2 KB per series instead of 10-20
            # KB. Signed URLs are fetched on-demand via
            # /api/library/<id> when the player page actually needs them.
            with _library_lock:
                catalog = _load_library_catalog()
            self._send_json(HTTPStatus.OK, {"imported": catalog})
            return
        if path.startswith("/api/library/"):
            # Single-series detail endpoint. Returns the full Series
            # object (with signed URLs intact) for one id. Used by
            # player.html so loading a single drama no longer forces the
            # client to download the entire library.
            series_id = path[len("/api/library/"):]
            try:
                from urllib.parse import unquote
                series_id = unquote(series_id)
            except Exception:
                pass
            if not series_id or series_id == "catalog":
                self._send_error_json(HTTPStatus.BAD_REQUEST, "missing id")
                return
            with _library_lock:
                full = _load_library()
            match = next((s for s in full if s.get("id") == series_id), None)
            if not match:
                self._send_error_json(HTTPStatus.NOT_FOUND, "series not found")
                return
            self._send_json(HTTPStatus.OK, {"series": match})
            return
        if path == "/api/ads/config":
            return self._handle_ads_config_get()
        if path == "/api/ads/preroll/pick":
            return self._handle_ads_preroll_pick()
        if path == "/api/admin/overview":
            return self._handle_admin_overview()
        if path == "/api/admin/cos_config":
            return self._handle_admin_cos_config_get()

        # Any navigation to a .html page (or "/") counts as a visit for
        # today's UV ledger. Note: static assets like .js/.css/.png are
        # ignored so a single page view counts once.
        if self._looks_like_page(path):
            try:
                _record_visit(self._client_ip())
            except Exception:
                pass

        # Fast-path for gzip-eligible text assets (JS/CSS/SVG). We ship
        # the compressed body in ONE write() — much faster on slow
        # uplinks than the default 16-KiB stream copy, and ~3x smaller.
        if self._try_serve_gzipped_static():
            return

        return super().do_GET()

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if path == "/api/stats":
            return self._handle_stats_post()
        if path == "/api/likes/toggle":
            return self._handle_likes_toggle()
        if path == "/api/import":
            return self._handle_import_post()
        if path == "/api/import/file":
            return self._handle_import_file_post()
        if path == "/api/ads/track":
            return self._handle_ads_track()
        if path == "/api/admin/login":
            return self._handle_admin_login()
        if path == "/api/admin/ads_config":
            return self._handle_admin_ads_config_post()
        if path == "/api/admin/cos_config":
            return self._handle_admin_cos_config_post()
        if path == "/api/admin/ads/upload":
            return self._handle_admin_ads_upload()
        if path == "/api/cos/preview":
            return self._handle_cos_preview()
        if path == "/api/cos/import":
            return self._handle_cos_import()
        if path == "/api/cos/batch_preview":
            return self._handle_cos_batch_preview()
        if path == "/api/cos/batch_import":
            return self._handle_cos_batch_import()
        self._send_error_json(HTTPStatus.NOT_FOUND, "unknown endpoint")

    def do_DELETE(self):
        """
        Deletes imported series from the library.
          DELETE /api/library            → clear all (requires ?confirm=yes)
          DELETE /api/library/<id>       → remove a single series by id
        Both routes require a valid admin token.
        """
        path = self.path.split("?", 1)[0]
        if path == "/api/library":
            return self._handle_library_clear()
        if path.startswith("/api/library/"):
            series_id = path[len("/api/library/"):]
            # URL-decode in case the id contains percent-encoded chars.
            try:
                from urllib.parse import unquote
                series_id = unquote(series_id)
            except Exception:
                pass
            return self._handle_library_delete_one(series_id)
        self._send_error_json(HTTPStatus.NOT_FOUND, "unknown endpoint")

    def _handle_library_delete_one(self, series_id):
        """Remove exactly one series by id from videos.local.json."""
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return

        series_id = (series_id or "").strip()
        if not series_id:
            self._send_error_json(HTTPStatus.BAD_REQUEST, "missing series id")
            return

        with _library_lock:
            existing = _load_library()
            kept = [s for s in existing if not (
                isinstance(s, dict) and s.get("id") == series_id
            )]
            removed = len(existing) - len(kept)
            if removed <= 0:
                self._send_error_json(
                    HTTPStatus.NOT_FOUND,
                    "series not found: " + series_id,
                )
                return
            _save_library(kept)

        self._send_json(
            HTTPStatus.OK,
            {"ok": True, "removed": removed, "remaining": len(kept)},
        )

    def _handle_library_clear(self):
        """Wipe the entire imported library. Requires ?confirm=yes."""
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return

        qs = self.path.split("?", 1)[1] if "?" in self.path else ""
        confirm = ""
        for part in qs.split("&"):
            if part.startswith("confirm="):
                confirm = part[len("confirm="):].strip().lower()
                break
        if confirm not in ("yes", "true", "1"):
            self._send_error_json(
                HTTPStatus.BAD_REQUEST,
                "此操作会清空全部作品，必须带 ?confirm=yes",
            )
            return

        with _library_lock:
            existing = _load_library()
            removed = len(existing)
            _save_library([])

        self._send_json(
            HTTPStatus.OK,
            {"ok": True, "removed": removed, "remaining": 0},
        )

    def _auth_admin(self):
        """Return (ok, error_message). Checks Authorization / ?token=."""
        token = self._bearer_token()
        if not token:
            qs = self.path.split("?", 1)[1] if "?" in self.path else ""
            for part in qs.split("&"):
                if part.startswith("token="):
                    token = part[6:]
                    break
        if not _validate_admin_token(token):
            return False, "unauthorized"
        return True, ""

    def _validate_and_merge_series(self, raw_list, mode):
        """
        Shared series validation + persistence used by both /api/import
        and /api/import/file.

        mode == "replace"  → overwrite the library with the cleaned list.
        mode == "append"   → merge into existing library (by id, incoming wins).
        Returns (cleaned_list, error_str_or_None).
        """
        if not isinstance(raw_list, list) or not raw_list:
            return None, "'series' must be a non-empty array"
        if len(raw_list) > MAX_SERIES_PER_IMPORT:
            return None, "too many series (max %d)" % MAX_SERIES_PER_IMPORT

        cleaned = []
        for raw in raw_list:
            s = _validate_series(raw)
            if s is not None:
                cleaned.append(s)

        if not cleaned:
            return None, (
                "no valid series found (each series needs an 'id' and at "
                "least one episode with 'src')"
            )

        with _library_lock:
            existing = _load_library()
            if mode == "replace":
                # replace overwrites the whole library, but we still want
                # the carousel to see today's upload as the newest — so
                # stamp every incoming entry with "now".
                now_ts = int(time.time())
                for s in cleaned:
                    s["imported_at"] = now_ts
                merged = cleaned
            else:
                merged = _merge_series(existing, cleaned)
            _save_library(merged)

        return cleaned, None

    def _handle_import_file_post(self):
        """Accept a multipart/form-data upload of a JSON file and import it."""
        # Admin-only: bulk uploads should require a valid session.
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return

        ctype = self.headers.get("Content-Type") or ""
        if "multipart/form-data" not in ctype:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST,
                "expected multipart/form-data upload",
            )
            return

        try:
            boundary = ctype.split("boundary=", 1)[1].strip().strip('"')
        except (IndexError, ValueError):
            self._send_error_json(
                HTTPStatus.BAD_REQUEST, "missing multipart boundary"
            )
            return

        try:
            raw_body = self._read_body_bytes(MAX_IMPORT_BYTES + 1024)
        except Exception:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST, "empty or oversized upload"
            )
            return

        file_bytes = self._extract_first_file(raw_body, boundary)
        if not file_bytes:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST, "no file found in upload"
            )
            return

        # The file may contain either:
        #   { "series": [ ... ] }   or   [ ... ]   or   { ...single series... }
        try:
            parsed = json.loads(file_bytes.decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            self._send_error_json(
                HTTPStatus.BAD_REQUEST, "uploaded file is not valid JSON"
            )
            return

        mode = self._parse_form_field(raw_body, boundary, "mode") or "append"
        if mode not in ("append", "replace"):
            mode = "append"

        if isinstance(parsed, dict) and isinstance(parsed.get("series"), list):
            raw_list = parsed["series"]
        elif isinstance(parsed, list):
            raw_list = parsed
        elif isinstance(parsed, dict):
            raw_list = [parsed]
        else:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST, "unrecognised JSON shape"
            )
            return

        cleaned, err = self._validate_and_merge_series(raw_list, mode)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        self._send_json(
            HTTPStatus.OK,
            {"ok": True, "mode": mode, "added": len(cleaned)},
        )

    @staticmethod
    def _looks_like_page(path):
        """True for '/', '/foo.html', '/foo/' — things a human loads in a tab."""
        if not path or path == "/":
            return True
        # Any extension other than .html → static asset, skip.
        if "." in os.path.basename(path):
            return path.endswith(".html")
        # Directory-style URL.
        return path.endswith("/")

    # ---- /api/stats POST --------------------------------------------------
    def _handle_stats_post(self):
        payload, err = self._read_json_body(4096)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        video_id = (payload.get("id") or "").strip()
        event = (payload.get("event") or "").strip()
        if not video_id or len(video_id) > 256:
            self._send_error_json(HTTPStatus.BAD_REQUEST, "missing or invalid 'id'")
            return
        if event not in VALID_EVENTS:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST,
                "'event' must be one of: " + ", ".join(VALID_EVENTS),
            )
            return

        field = EVENT_FIELD[event]
        with _data_lock:
            stats = _load_stats()
            entry = _ensure_entry(stats, video_id)
            entry[field] = int(entry.get(field, 0)) + 1
            _save_stats(stats)
            updated = dict(entry)

        # Mirror the increment into the per-day ledger so the dashboard
        # can chart opens/plays/ends by day and by month (views.json only
        # holds lifetime totals).
        _bump_daily(field)

        # Plays additionally land in the per-EPISODE daily ledger, which
        # is what the "最近 7 天 top 20" leaderboard ranks by.
        if event == "play":
            try:
                _bump_episode_daily(video_id)
            except Exception:
                pass

        self._send_json(
            HTTPStatus.OK,
            {"ok": True, "id": video_id, "stats": updated},
        )

    # ---- /api/likes/toggle POST ------------------------------------------
    def _handle_likes_toggle(self):
        """
        Toggle a like for one series. Dedup is per-IP: the same client
        tapping the heart twice removes their like (undo) rather than
        inflating the counter. Body shape:
            { "id": "<seriesId>" }
        Returns:
            { "ok": true, "id": "...", "liked": bool, "count": int }
        """
        payload, err = self._read_json_body(1024)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        if not isinstance(payload, dict):
            self._send_error_json(HTTPStatus.BAD_REQUEST, "expected JSON object")
            return
        series_id = (payload.get("id") or "").strip()
        if not series_id or len(series_id) > 256:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST, "missing or invalid 'id'"
            )
            return
        result = _toggle_like(series_id, self._client_ip())
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "id": series_id,
                "liked": result["liked"],
                "count": result["count"],
            },
        )

    # ---- /api/import POST -------------------------------------------------
    def _handle_import_post(self):
        payload, err = self._read_json_body(MAX_IMPORT_BYTES)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        if not isinstance(payload, dict):
            self._send_error_json(HTTPStatus.BAD_REQUEST, "expected JSON object")
            return

        raw_list = payload.get("series")
        if not isinstance(raw_list, list) or not raw_list:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST, "'series' must be a non-empty array"
            )
            return
        if len(raw_list) > MAX_SERIES_PER_IMPORT:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST,
                "too many series (max %d)" % MAX_SERIES_PER_IMPORT,
            )
            return

        cleaned = []
        for raw in raw_list:
            s = _validate_series(raw)
            if s is not None:
                cleaned.append(s)

        if not cleaned:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST,
                "no valid series found (each series needs an 'id' and at least one episode with 'src')",
            )
            return

        with _library_lock:
            existing = _load_library()
            merged = _merge_series(existing, cleaned)
            _save_library(merged)

        self._send_json(
            HTTPStatus.OK,
            {"ok": True, "added": len(cleaned), "imported": merged},
        )

    # ---- /api/ads/track POST ---------------------------------------------
    def _handle_ads_track(self):
        payload, err = self._read_json_body(1024)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        if not isinstance(payload, dict):
            self._send_error_json(HTTPStatus.BAD_REQUEST, "expected JSON object")
            return

        slot = (payload.get("slot") or "").strip()
        event = (payload.get("event") or "").strip()
        if slot not in AD_SLOTS:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST,
                "'slot' must be one of: " + ", ".join(AD_SLOTS),
            )
            return
        if event not in AD_EVENTS:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST,
                "'event' must be one of: " + ", ".join(AD_EVENTS),
            )
            return

        field = "impressions" if event == "impression" else "clicks"
        # Retired slots (bottom/float) are still accepted above so old
        # cached pages don't 400, but their events are acknowledged and
        # DISCARDED rather than written — otherwise the retired rows
        # would keep accruing numbers we then have to hide in the UI.
        if slot not in AD_ACTIVE_SLOTS:
            self._send_json(
                HTTPStatus.OK,
                {"ok": True, "slot": slot, "ignored": True, "stats": {}},
            )
            return
        with _ads_lock:
            stats = _load_ads_stats()
            entry = _ensure_ad_entry(stats, slot)
            entry[field] = int(entry.get(field, 0)) + 1
            _save_ads_stats(stats)
            updated = dict(entry)
        # Per-day mirror for the trend charts.
        _bump_daily("ad_impressions" if event == "impression" else "ad_clicks")
        self._send_json(
            HTTPStatus.OK,
            {"ok": True, "slot": slot, "stats": updated},
        )

    # ---- /api/ads/config GET ----------------------------------------------
    def _handle_ads_config_get(self):
        """
        Public endpoint: returns the current ad config (slot settings +
        the full creative pool) per slot so ads.js can render the top
        banner rotation and pre-roll ads without needing an admin
        session. (The actual pre-roll creative shown is picked via
        /api/ads/preroll/pick, which enforces the balanced-rotation
        rule — this endpoint just exposes the raw pool/settings.)
        """
        with _ads_config_lock:
            cfg = _load_ads_config()
        self._send_json(HTTPStatus.OK, {"ok": True, "config": cfg})

    # ---- /api/ads/preroll/pick GET -----------------------------------------
    def _handle_ads_preroll_pick(self):
        """
        Public endpoint: picks ONE creative from the pre-roll ad pool
        using a shuffled-bag rotation (see `_pick_preroll_ad`) so that
        within a single day every creative is shown roughly the same
        number of times (counts differ by at most 1), while still
        looking "random" ad to ad. Called by ads.js right before
        showing a pre-roll overlay.
        """
        with _ads_config_lock:
            cfg = _load_ads_config()
        preroll_cfg = cfg.get("preRoll") or {}
        pool = preroll_cfg.get("pool") or []
        if not preroll_cfg.get("enabled") or not pool:
            self._send_json(HTTPStatus.OK, {"ok": True, "ad": None})
            return
        chosen = _pick_preroll_ad(pool)
        if not chosen:
            self._send_json(HTTPStatus.OK, {"ok": True, "ad": None})
            return
        ad = dict(chosen)
        ad["label"] = preroll_cfg.get("label", "Iklan")
        ad["skipAfter"] = preroll_cfg.get("skipAfter", 5)
        self._send_json(HTTPStatus.OK, {"ok": True, "ad": ad})

    # ---- /api/admin/ads_config POST ----------------------------------------
    def _handle_admin_ads_config_post(self):
        """Save the ad config submitted from the admin '广告管理' form."""
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return
        payload, err = self._read_json_body(131072)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        cleaned, verr = _save_ads_config(payload)
        if verr:
            self._send_error_json(HTTPStatus.BAD_REQUEST, verr)
            return
        self._send_json(HTTPStatus.OK, {"ok": True, "config": cleaned})

    # ---- /api/admin/login POST -------------------------------------------
    def _handle_admin_login(self):
        payload, err = self._read_json_body(512)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        if not isinstance(payload, dict):
            self._send_error_json(HTTPStatus.BAD_REQUEST, "expected JSON object")
            return
        password = str(payload.get("password") or "")
        # Constant-time compare to avoid trivial timing leaks.
        if not secrets.compare_digest(password, ADMIN_PASSWORD):
            self._send_error_json(HTTPStatus.UNAUTHORIZED, "invalid password")
            return
        token = _issue_admin_token()
        self._send_json(
            HTTPStatus.OK,
            {"ok": True, "token": token, "ttl": ADMIN_TOKEN_TTL},
        )

    # ---- /api/admin/cos_config GET/POST -----------------------------------
    def _handle_admin_cos_config_get(self):
        """Return the current COS config for the admin UI (secret masked)."""
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return
        with _cos_config_lock:
            cfg = _load_cos_config()
        self._send_json(
            HTTPStatus.OK, {"ok": True, "config": _mask_cos_config_for_display(cfg)}
        )

    def _handle_admin_cos_config_post(self):
        """Save the COS config submitted from the admin 'COS 配置' form."""
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return
        payload, err = self._read_json_body(4096)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return
        cleaned, verr = _save_cos_config(payload)
        if verr:
            self._send_error_json(HTTPStatus.BAD_REQUEST, verr)
            return
        self._send_json(
            HTTPStatus.OK,
            {"ok": True, "config": _mask_cos_config_for_display(cleaned)},
        )

    def _handle_admin_ads_upload(self):
        """
        POST /api/admin/ads/upload — multipart/form-data upload (field
        name doesn't matter, the first file part is used) of ONE ad
        creative (image or video).

        The raw bytes go straight to the configured COS bucket under
        `AD/<fresh sub-folder>/<sanitised filename>` — every upload
        gets its own sub-folder so two creatives can share a filename
        without colliding or overwriting each other. The response's
        `url` is built with the same `_build_object_url` logic used
        everywhere else (CDN domain if configured, else public/signed
        COS URL per `cos_config.json`), so the admin UI can drop it
        straight into a pool item's `mediaUrl` field.
        """
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return

        ctype = self.headers.get("Content-Type") or ""
        if "multipart/form-data" not in ctype:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST, "expected multipart/form-data upload"
            )
            return
        try:
            boundary = ctype.split("boundary=", 1)[1].strip().strip('"')
        except (IndexError, ValueError):
            self._send_error_json(
                HTTPStatus.BAD_REQUEST, "missing multipart boundary"
            )
            return

        try:
            raw_body = self._read_body_bytes(MAX_AD_UPLOAD_BYTES + 4096)
        except Exception:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST,
                "empty or oversized upload（最大 %d MB）"
                % (MAX_AD_UPLOAD_BYTES // (1024 * 1024)),
            )
            return

        filename, file_bytes = self._extract_first_file_with_name(raw_body, boundary)
        if not file_bytes:
            self._send_error_json(HTTPStatus.BAD_REQUEST, "no file found in upload")
            return

        ext = os.path.splitext(filename or "")[1].lower()
        if ext in VIDEO_EXTS:
            kind = "video"
        elif ext in IMAGE_EXTS:
            kind = "image"
        else:
            self._send_error_json(
                HTTPStatus.BAD_REQUEST,
                "不支持的文件类型: %s（支持 %s）"
                % (ext or "(无扩展名)", ", ".join(VIDEO_EXTS + IMAGE_EXTS)),
            )
            return

        client, cfg, err = _get_cos_client()
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        safe_name = _sanitize_upload_filename(filename) or ("file" + ext)
        if not safe_name.lower().endswith(ext):
            safe_name += ext
        # Fresh sub-folder per upload: AD/<day>-<random>/<filename>.
        subfolder = _today_str().replace("-", "") + "-" + secrets.token_hex(4)
        key = "%s/%s/%s" % (AD_UPLOAD_COS_PREFIX, subfolder, safe_name)

        content_type = mimetypes.guess_type(safe_name)[0] or "application/octet-stream"
        try:
            client.put_object(
                Bucket=cfg["bucket"],
                Body=file_bytes,
                Key=key,
                ContentType=content_type,
            )
        except Exception as e:
            self._send_error_json(HTTPStatus.BAD_GATEWAY, "上传到 COS 失败: %s" % e)
            return

        try:
            url = _build_object_url(client, cfg, key)
        except Exception as e:
            self._send_error_json(HTTPStatus.BAD_GATEWAY, "生成访问链接失败: %s" % e)
            return

        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "url": url,
                "key": key,
                "type": kind,
                "size": len(file_bytes),
                "filename": safe_name,
            },
        )

    # ---- /api/cos/preview POST -------------------------------------------
    def _handle_cos_preview(self):
        """Scan a COS prefix and return the detected episodes without saving."""
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return

        payload, err = self._read_json_body(4096)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        series, meta, err = _build_series_from_cos(
            prefix=payload.get("prefix") or "",
            title=payload.get("title") or "",
            author=payload.get("author") or "",
            category=payload.get("category") or "",
            description=payload.get("description") or "",
            custom_id=payload.get("id") or "",
        )
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        # The preview response trims URLs that are typically very long so the
        # UI can show the raw filename next to each detected episode.
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "meta": meta,
                "series": series,
            },
        )

    # ---- /api/cos/import POST --------------------------------------------
    def _handle_cos_import(self):
        """Scan a COS prefix, build a Series, and persist it to the library."""
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return

        payload, err = self._read_json_body(4096)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        series, meta, err = _build_series_from_cos(
            prefix=payload.get("prefix") or "",
            title=payload.get("title") or "",
            author=payload.get("author") or "",
            category=payload.get("category") or "",
            description=payload.get("description") or "",
            custom_id=payload.get("id") or "",
        )
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        cleaned, verr = self._validate_and_merge_series([series], "append")
        if verr:
            self._send_error_json(HTTPStatus.BAD_REQUEST, verr)
            return

        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "added": len(cleaned),
                "series": cleaned[0] if cleaned else None,
                "meta": meta,
            },
        )

    # ---- /api/cos/batch_preview POST -------------------------------------
    def _handle_cos_batch_preview(self):
        """
        Scan a PARENT COS prefix, enumerate one level of sub-folders,
        and preview a Series per sub-folder — without saving anything.
        """
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return

        payload, err = self._read_json_body(4096)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        series_list, failures, meta, err = _build_series_batch_from_cos(
            parent_prefix=payload.get("prefix") or "",
            category=payload.get("category") or "",
            author=payload.get("author") or "",
        )
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        # Hide the long signed URLs in the preview response — the UI only
        # needs titles, ids, episode counts and cover thumbnails. Keeping
        # the full objects would bloat the payload for 100+ series.
        light = [
            {
                "id": s["id"],
                "title": s["title"],
                "thumbnail": s.get("thumbnail", ""),
                "episode_count": len(s.get("episodes", [])),
                "scan_prefix": (s.get("_meta") or {}).get("scan_prefix", ""),
                "cover_key": (s.get("_meta") or {}).get("cover_key", ""),
            }
            for s in series_list
        ]
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "meta": meta,
                "series": light,
                "failures": failures or [],
            },
        )

    # ---- /api/cos/batch_import POST --------------------------------------
    def _handle_cos_batch_import(self):
        """
        Scan a PARENT COS prefix, build one Series per sub-folder, and
        persist them all to the library in a single atomic write.
        """
        ok, err = self._auth_admin()
        if not ok:
            self._send_error_json(HTTPStatus.UNAUTHORIZED, err)
            return

        payload, err = self._read_json_body(4096)
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        series_list, failures, meta, err = _build_series_batch_from_cos(
            parent_prefix=payload.get("prefix") or "",
            category=payload.get("category") or "",
            author=payload.get("author") or "",
        )
        if err:
            self._send_error_json(HTTPStatus.BAD_REQUEST, err)
            return

        # Strip the per-series "_meta" field before merging — the library
        # validator only accepts the official Series shape.
        for s in series_list:
            s.pop("_meta", None)

        cleaned, verr = self._validate_and_merge_series(series_list, "append")
        if verr:
            self._send_error_json(HTTPStatus.BAD_REQUEST, verr)
            return

        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "added": len(cleaned),
                "meta": meta,
                "failures": failures or [],
                "series": [
                    {
                        "id": s["id"],
                        "title": s["title"],
                        "episode_count": len(s.get("episodes", [])),
                    }
                    for s in cleaned
                ],
            },
        )

    # ---- /api/admin/overview GET -----------------------------------------
    def _handle_admin_overview(self):
        # Token may come via Authorization header or ?token= query param.
        token = self._bearer_token()
        if not token:
            qs = self.path.split("?", 1)[1] if "?" in self.path else ""
            for part in qs.split("&"):
                if part.startswith("token="):
                    token = part[6:]
                    break
        if not _validate_admin_token(token):
            self._send_error_json(HTTPStatus.UNAUTHORIZED, "unauthorized")
            return

        with _data_lock:
            play_stats = _load_stats()
        with _ads_lock:
            ads_stats = _load_ads_stats()
        with _visits_lock:
            visits = _load_visits()
        with _likes_lock:
            likes_raw = _load_likes()
        with _library_lock:
            library_catalog = _load_library_catalog()

        # Build an id -> title map so the admin UI can show readable
        # names in the likes ranking instead of raw ids.
        title_by_id = {}
        for s in library_catalog or []:
            if isinstance(s, dict) and s.get("id"):
                title_by_id[s["id"]] = s.get("title") or s["id"]

        # Report only LIVE slots. bottom/float were retired (their
        # creatives are disabled in ads.js), so their historical rows are
        # intentionally dropped here — the dashboard should not show
        # permanently frozen counters for ad positions that no longer
        # exist on the page.
        ads_payload = {}
        for slot in AD_ACTIVE_SLOTS:
            entry = ads_stats.get(slot) or {}
            imp = int(entry.get("impressions") or 0)
            clk = int(entry.get("clicks") or 0)
            ctr = round(clk / imp * 100, 2) if imp > 0 else 0.0
            ads_payload[slot] = {
                "impressions": imp,
                "clicks": clk,
                "ctr": ctr,
            }

        # Daily UV time series: last 30 days (including today) sorted asc.
        # Uses the merged per-day hashes, i.e. exactly what the daily
        # trend chart plots — this legacy `last_30_days` array and the
        # `daily` array below must never disagree.
        today = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
        merged_days = _merged_day_hashes(visits, _load_visits_hourly())
        series = []
        total_uv = 0
        for i in range(29, -1, -1):
            d = (today - datetime.timedelta(days=i)).strftime("%Y-%m-%d")
            n = len(merged_days.get(d) or ())
            series.append({"date": d, "uv": n})
            total_uv += n

        # Daily + monthly + hourly trend rollups for every charted metric
        # (UV, plays/opens/ends, ad impressions/clicks, likes). UV comes
        # from visits.json / visits_hourly.json; everything else from
        # daily.json / hourly.json.
        daily_trend, monthly_trend = _daily_series(days=30, months=12)
        hourly_trend = _hourly_series(hours=24)
        uv_unique = _uv_windows()

        today_key = today.strftime("%Y-%m-%d")
        today_uv = len(merged_days.get(today_key) or ())

        # Overall totals so the dashboard can show headline numbers.
        total_opens = sum(int(e.get("opens") or 0) for e in play_stats.values() if isinstance(e, dict))
        total_plays = sum(int(e.get("plays") or 0) for e in play_stats.values() if isinstance(e, dict))
        total_ends = sum(int(e.get("ends") or 0) for e in play_stats.values() if isinstance(e, dict))
        total_imp = sum(v["impressions"] for v in ads_payload.values())
        total_clk = sum(v["clicks"] for v in ads_payload.values())

        # Likes ranking: sort every series that has ever been liked by
        # descending tap count. Entries missing from the library
        # (e.g. a series was deleted after being liked) still appear
        # with the raw id as title so the admin can clean them up.
        likes_items = []
        for sid, count in (likes_raw or {}).items():
            if not isinstance(count, int):
                continue
            likes_items.append(
                {
                    "id": sid,
                    "title": title_by_id.get(sid, sid),
                    "count": count,
                }
            )
        likes_items.sort(key=lambda x: (-x["count"], x["title"]))
        total_likes = sum(item["count"] for item in likes_items)

        # Top-N plays ranking for the LAST 7 DAYS (episode_daily.json),
        # not lifetime. Rationale: a leaderboard of all-time plays is
        # dominated by whatever was popular weeks ago and stops being
        # actionable. Each entry keeps its lifetime counters, plus a
        # `plays_window` field carrying the 7-day play count that the
        # sort is based on.
        #
        # Episodes with no plays in the window are NOT dropped — they
        # stay in the pool (with plays_window 0) and are ordered by
        # lifetime plays, so a quiet week still renders a sensible
        # leaderboard instead of an empty table.
        plays_window = _episode_plays_window(EPISODE_STATS_WINDOW_DAYS)

        def _window_plays(key):
            return int(plays_window.get(key) or 0)

        def _lifetime_plays(entry):
            return int((entry or {}).get("plays") or 0) if isinstance(entry, dict) else 0

        top_episodes = {}
        ordered = sorted(
            play_stats.items(),
            key=lambda kv: (_window_plays(kv[0]), _lifetime_plays(kv[1])),
            reverse=True,
        )
        # Any episode that only shows up in the window ledger (e.g. its
        # lifetime row was pruned from views.json) still deserves a slot.
        for vid in plays_window:
            if vid not in play_stats:
                ordered.append((vid, {}))
        ordered = ordered[:TOP_EPISODES]

        for key, entry in ordered:
            merged = dict(entry) if isinstance(entry, dict) else {}
            merged["plays_window"] = _window_plays(key)
            top_episodes[key] = merged

        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "api_build": API_BUILD,
                "generated_at": today.strftime("%Y-%m-%d %H:%M:%S"),
                "videos": {
                    "episodes": top_episodes,
                    "window_days": EPISODE_STATS_WINDOW_DAYS,
                    "top_n": TOP_EPISODES,
                    "episodes_total": len(play_stats),
                    "totals": {
                        "opens": total_opens,
                        "plays": total_plays,
                        "ends": total_ends,
                    },
                },
                "ads": {
                    "slots": ads_payload,
                    "totals": {
                        "impressions": total_imp,
                        "clicks": total_clk,
                        "ctr": round(total_clk / total_imp * 100, 2) if total_imp > 0 else 0.0,
                    },
                },
                "visits": {
                    "today": today_uv,
                    "last_30_days": series,
                    "total_30d": total_uv,
                    # Deduplicated UV. `total_30d` above (and the per-day
                    # `daily` rows) sum buckets, so one visitor showing up
                    # on 10 days counts 10 times. Any "合计" headline must
                    # use these instead, or day and hour views disagree.
                    "uv_unique": uv_unique,
                    "daily": daily_trend,
                    "monthly": monthly_trend,
                    "hourly": hourly_trend,
                },
                "likes": {
                    "ranking": likes_items,
                    "total": total_likes,
                },
            },
        )

    # Keep the default logging tidy.
    def log_message(self, fmt, *args):
        sys.stderr.write("[bh-video] %s - %s\n" % (self.address_string(), fmt % args))


def main():
    port = 8765
    if len(sys.argv) > 1:
        try:
            port = int(sys.argv[1])
        except ValueError:
            print("Invalid port:", sys.argv[1], file=sys.stderr)
            sys.exit(2)

    bind = "0.0.0.0"

    # Collapse any legacy per-series IP-list likes into plain counters
    # before the server starts answering requests.
    _migrate_likes()

    # Drop counters for ad positions that no longer exist on the page
    # (bottom/float were retired) so the dashboard can't show frozen rows.
    _prune_retired_ad_slots()

    # Heal a day bucket that lost visits while the hour buckets survived
    # (typically: a deploy deleted visits.json but not visits_hourly.json).
    # Without this the "按天" chart reads 0 while "按小时" shows traffic.
    try:
        healed = _backfill_visits_from_hours()
        if healed:
            print("[bh-video] backfilled daily UV from hour buckets: %s"
                  % ", ".join(sorted(healed)))
    except Exception as e:  # noqa: BLE001 - never block startup
        print("[bh-video] visit backfill skipped: %s" % e)

    # Collapse each visitor into their first hour of the day. UV is a
    # daily figure, so a person must occupy exactly one hour bucket per
    # day; data written under the old per-hour rule would otherwise keep
    # inflating the hour totals above the day total forever.
    try:
        moved = _normalize_hourly_first_visit()
        if moved:
            print("[bh-video] normalised hour buckets to first-visit-per-day"
                  " (%d entries moved)" % moved)
    except Exception as e:  # noqa: BLE001 - never block startup
        print("[bh-video] hour normalise skipped: %s" % e)

    # Make each day's hour buckets add up to that day's total. Fixes
    # historical drift (old build wrote only the day ledger, restored
    # backup, interrupted flush) so the day and hour charts agree.
    try:
        fixed = _reconcile_day_hour_totals()
        for day in sorted(fixed):
            detail = ", ".join(
                "%s +%d" % (k, v) for k, v in sorted(fixed[day].items())
            )
            print("[bh-video] reconciled day/hour totals %s: %s" % (day, detail))
    except Exception as e:  # noqa: BLE001 - never block startup
        print("[bh-video] day/hour reconcile skipped: %s" % e)

    server = ThreadingHTTPServer((bind, port), BHVideoHandler)
    print("BH-video server running at http://%s:%d/" % (bind, port))
    print("Stats file:    %s" % DATA_FILE)
    print("Library file:  %s" % LIBRARY_FILE)
    print("Ads stats:     %s" % ADS_STATS_FILE)
    print("Visits file:   %s" % VISITS_FILE)
    print("Daily file:    %s" % DAILY_FILE)
    print("Hourly file:   %s" % HOURLY_FILE)
    cos_status = "存在" if os.path.isfile(COS_CONFIG_FILE) else "未配置（可拷贝 cos_config.example.json）"
    print("COS config:    %s  [%s]" % (COS_CONFIG_FILE, cos_status))
    print("Admin page:    http://%s:%d/admin.html  (password: %s)" % (bind, port, ADMIN_PASSWORD))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down...")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
