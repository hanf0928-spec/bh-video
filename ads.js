/* =========================================================
   BH Video — Ads module
   ---------------------------------------------------------
   Two kinds of ads are supported, EACH backed by a pool of
   creatives (configured in the admin "广告管理" tab):

     1) Top banner ad  → image/video at the top of the page.
        Rotates through its pool CLIENT-SIDE, in order:
          • an IMAGE creative shows for a fixed 10 seconds,
            then the banner advances to the next pool item.
          • a VIDEO creative shows until it finishes playing
            (no loop), then the banner advances.
        A broken creative (load error) is skipped immediately
        so the rotation never gets stuck on a dead URL.

     2) Pre-roll ad    → full-screen image/video that plays
        BEFORE the main video. Each time a pre-roll fires, ONE
        creative is picked at random from its pool — but the
        pick is delegated to the SERVER (GET
        /api/ads/preroll/pick), which uses a shuffled-bag
        rotation so that, site-wide, every creative in the pool
        is shown the same number of times each day, give or
        take one (see server.py `_pick_preroll_ad`). This can't
        be done purely client-side since the guarantee has to
        hold across every visitor, not just one browser.

  Each pool item is EITHER an image or a video creative
  (`type: "image" | "video"`). Video creatives autoplay muted
  (browsers block unmuted autoplay).

  Pre-roll TRIGGER rule — i.e. "should an ad play before this
  episode at all" (separate from "which ad", above). Defaults:
  firstAfterEpisodes=5, everySeries=3. Applied INDEPENDENTLY to
  EVERY work (series) the viewer opens — not just the first one:
    • Opening episode #5 of ANY series fires an ad.
    • Every 3 episodes after that (episode #8, #11, #14, …) fires
      another ad, for that SAME series.
    • The trigger is the EPISODE NUMBER reached, not how many
      episodes were opened along the way: jumping straight from
      episode 1 to episode 12 (episode picker / deep link) still
      fires exactly one ad (picking up at whichever breakpoint —
      5/8/11 — was most recently crossed), and jumping backwards
      never re-fires an already-passed breakpoint.
    • Progress is tracked PER series (localStorage), so switching
      to a different work does not reset or share progress with
      any other work — each one independently starts counting from
      episode 1 again.
    The ad overlay stays for `skipAfter` seconds, then the
    close/skip button becomes enabled.

  Home-feed TRIGGER rule — separate, independent counter so a
  visitor who only ever swipes through the home page (never opens
  the full player) still sees ads, not just people who watch
  episodes in depth:
    • Every time a NEW series card becomes active on the home feed
      (swiping past it counts once, same one-shot gate as its
      "open" telemetry), a dedicated counter advances.
    • Once it reaches `everySeries` (the SAME admin-configured
      interval the per-episode rule above uses), a pre-roll ad
      fires and the counter resets — independent of the per-series
      episode progress above, since swiping artwork-to-artwork is
      not the same signal as "watched N episodes deep into one
      work".

  Configuration source
  --------------------
  `DEFAULT_AD_CONFIG` below is the built-in fallback. On boot the
  module fetches the live config from `GET /api/ads/config` (saved by
  the admin dashboard — slot settings + the full creative pool per
  slot) and merges it over the defaults. If the request fails (offline
  dev server, etc.) the defaults are used as-is so the page never ends
  up ad-less by accident.

  Size / duration spec
  ---------------------
  Each slot has a recommended size and an allowed skip-time range
  (see AD_SPECS). The admin dashboard clamps submitted values to these
  ranges server-side; the front-end additionally clamps whatever it
  receives so a stale/odd config file can never produce a broken
  layout.

  State is persisted in localStorage under `bhv.adState.v2` as a
  small JSON blob (see `readState()` for its shape). Bumping the
  `v2` suffix in STATE_KEY wipes it, so switching rule schemes in
  the future won't collide with user-side cached state.
  ========================================================= */

(function () {
  "use strict";

  /** ----- Size / duration spec (mirrors server.py AD_SPECS) ----- */
  const AD_SPECS = {
    topBanner: { width: [320, 1920], height: [150, 300], skipAfter: [0, 30] },
    preRoll: { skipAfter: [0, 60] },
    splash: { skipAfter: [0, 30], duration: [3, 60] },
  };

  // Fixed display time for an IMAGE creative in the top banner
  // rotation, per spec ("图片就展示10秒"). Not admin-configurable —
  // only the creatives themselves are.
  const TOP_BANNER_IMAGE_ROTATE_MS = 10000;

  function clampNum(value, fallback, range) {
    let n = Number(value);
    if (!isFinite(n)) n = fallback;
    if (range) {
      if (n < range[0]) n = range[0];
      if (n > range[1]) n = range[1];
    }
    return n;
  }

  /** ----- Built-in fallback configuration (used until /api/ads/config
   *  resolves, and whenever a field is missing from the server config).
   *  Replace the URLs here with real campaigns if the backend is ever
   *  unreachable. Click targets open in a new tab. */
  const DEFAULT_AD_CONFIG = {
    // Top banner (home + player page). Set `enabled:false` to hide.
    // `pool` is rotated through client-side (see TOP_BANNER_IMAGE_ROTATE_MS).
    topBanner: {
      enabled: true,
      width: 1600,
      height: 160,
      skipAfter: 5,
      pool: [
        {
          id: "top-default-1",
          type: "image", // "image" | "video"
          mediaUrl: "https://picsum.photos/seed/bh-top-ad/1600/160",
          clickUrl: "https://example.com/campaign/top",
          alt: "顶部广告 Top Banner Ad",
        },
      ],
    },
    // Pre-roll ad shown on player.html — image or video takeover.
    // `pool` is picked from via GET /api/ads/preroll/pick (server-side
    // balanced rotation); see module header for the trigger rule.
    preRoll: {
      enabled: true,
      // Ad must stay on screen at least this many seconds; after
      // that the close/skip button becomes clickable.
      skipAfter: 5,
      // Phase 1: fire the first-ever ad after this many ad-free
      // episodes within the first watched series.
      firstAfterEpisodes: 5,
      // Phase 2: after the first ad, fire again every N new series.
      everySeries: 3,
      label: "Iklan",
      pool: [
        {
          id: "preroll-default-1",
          type: "video", // "image" | "video"
          mediaUrl:
            "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4",
          clickUrl: "https://example.com/campaign/preroll",
          // Fallback image shown when a VIDEO creative fails to load
          // (CDN blocked, 404, unsupported codec, etc.). Ignored for
          // `type: "image"` creatives.
          fallbackImage: "https://picsum.photos/seed/bh-preroll-ad/960/540",
        },
      ],
    },
    // Home-page splash ad: full-screen popup shown once per browser
    // session on the first home-page open. Close button unlocks after
    // `skipAfter` seconds; the ad closes by itself after `duration`
    // seconds. Off by default — enabled + filled from the admin panel.
    splash: {
      enabled: false,
      skipAfter: 5,
      duration: 10,
      pool: [],
    },
  };

  // Live, mutable config. Slots are updated in place (not reassigned)
  // once /api/ads/config resolves, so any function that reads
  // `AD_CONFIG.xxx` at call time always sees the freshest values
  // regardless of fetch timing.
  const AD_CONFIG = JSON.parse(JSON.stringify(DEFAULT_AD_CONFIG));

  const CONFIG_ENDPOINT = "/api/ads/config";
  const PREROLL_PICK_ENDPOINT = "/api/ads/preroll/pick";

  /** Clean + validate one pool item coming from the server. Drops
   *  (returns null for) anything without a usable mediaUrl. */
  function cleanPoolItem(raw) {
    if (!raw || typeof raw !== "object" || !raw.mediaUrl) return null;
    return {
      id: typeof raw.id === "string" ? raw.id : "",
      type: raw.type === "video" ? "video" : "image",
      mediaUrl: String(raw.mediaUrl),
      clickUrl: typeof raw.clickUrl === "string" ? raw.clickUrl : "",
      alt: typeof raw.alt === "string" ? raw.alt : "",
      fallbackImage:
        typeof raw.fallbackImage === "string" ? raw.fallbackImage : "",
    };
  }

  /** Merge one slot's server-provided fields over the current config,
   *  clamping numeric size/time fields to the allowed spec range. */
  function mergeSlotConfig(slotName, incoming) {
    if (!incoming || typeof incoming !== "object") return;
    const cur = AD_CONFIG[slotName];
    if (!cur) return;
    const spec = AD_SPECS[slotName] || {};

    if (typeof incoming.enabled === "boolean") cur.enabled = incoming.enabled;
    if (typeof incoming.label === "string") cur.label = incoming.label;

    if (spec.width && incoming.width != null) {
      cur.width = clampNum(incoming.width, cur.width, spec.width);
    }
    if (spec.height && incoming.height != null) {
      cur.height = clampNum(incoming.height, cur.height, spec.height);
    }
    if (spec.skipAfter && incoming.skipAfter != null) {
      cur.skipAfter = clampNum(incoming.skipAfter, cur.skipAfter, spec.skipAfter);
    }
    if (spec.duration && incoming.duration != null) {
      cur.duration = clampNum(incoming.duration, cur.duration, spec.duration);
    }

    if (slotName === "preRoll") {
      if (incoming.firstAfterEpisodes != null) {
        cur.firstAfterEpisodes = clampNum(
          incoming.firstAfterEpisodes,
          cur.firstAfterEpisodes,
          [0, 100]
        );
      }
      if (incoming.everySeries != null) {
        cur.everySeries = clampNum(incoming.everySeries, cur.everySeries, [1, 100]);
      }
    }

    if (Array.isArray(incoming.pool)) {
      const cleanedPool = incoming.pool.map(cleanPoolItem).filter(Boolean);
      if (cleanedPool.length) cur.pool = cleanedPool;
    }
  }

  /** Fetch the admin-configured ad settings. Resolves even on failure
   *  (defaults are already in place) so callers never need a catch. */
  function loadServerConfig() {
    return fetch(CONFIG_ENDPOINT, { cache: "no-store" })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        const cfg = data && data.config;
        if (!cfg || typeof cfg !== "object") return;
        ["topBanner", "preRoll", "splash"].forEach(function (slot) {
          mergeSlotConfig(slot, cfg[slot]);
        });
      })
      .catch(function () {
        /* offline / backend down — keep built-in defaults */
      });
  }

  // Storage keys. Bumping a version suffix wipes any state users
  // might carry from an older counter rule so they land on the
  // current schedule cleanly instead of mixing old/new semantics.
  const STATE_KEY = "bhv.adState.v3";
  const SERIES_STATE_KEY = "bhv.adSeriesState.v1";
  const LAST_EP_KEY = "bhv.adLastEpisodeKey";
  // Safety cap on how many series' progress we keep in localStorage —
  // a visitor who opens thousands of different works over time
  // shouldn't grow this file without bound. Oldest entries (by
  // insertion order, which plain-object key order preserves for
  // string keys) are evicted first.
  const MAX_SERIES_TRACKED = 300;

  /**
   * Attach a countdown onto a banner/pre-roll close button. For the
   * first `seconds` seconds the button shows the remaining time
   * (e.g. "5" → "4" → "3"), is visually locked and ignores clicks.
   * Afterwards it switches to the regular "×" and becomes clickable;
   * tapping it removes `wrap` from the DOM (and runs `onClose` first,
   * e.g. to stop a rotation timer).
   */
  function attachCountdownClose(btn, wrap, seconds, onClose) {
    const total = Math.max(0, Number(seconds) || 0);
    let remaining = total;

    btn.classList.add("bhv-ad-close--countdown");
    btn.textContent = total > 0 ? String(total) : "×";
    btn.disabled = total > 0;

    let timer = null;
    if (total > 0) {
      timer = setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          clearInterval(timer);
          timer = null;
          btn.textContent = "×";
          btn.disabled = false;
          btn.classList.remove("bhv-ad-close--countdown");
        } else {
          btn.textContent = String(remaining);
        }
      }, 1000);
    } else {
      btn.classList.remove("bhv-ad-close--countdown");
    }

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      if (timer) { clearInterval(timer); timer = null; }
      if (typeof onClose === "function") {
        try { onClose(); } catch (_) {}
      }
      try { wrap.remove(); } catch (_) {}
    });
  }

  /* ---------- Pre-roll state helpers ---------- */

  /**
   * Persisted state shape (localStorage, JSON-encoded):
   *   {
   *     homeSwitchCount:     number,    // # of NEW series cards swiped
   *                                     // past on the home feed since
   *                                     // the last home-triggered ad
   *   }
   */
  function readState() {
    try {
      const raw = localStorage.getItem(STATE_KEY);
      if (!raw) return newState();
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return newState();
      return {
        homeSwitchCount: Math.max(0, Number(parsed.homeSwitchCount) || 0),
      };
    } catch (_) {
      return newState();
    }
  }
  function newState() {
    return {
      homeSwitchCount: 0,
    };
  }
  function writeState(st) {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(st));
    } catch (_) {
      /* storage disabled — ignore */
    }
  }
  function readLastKey() {
    try {
      return localStorage.getItem(LAST_EP_KEY) || "";
    } catch (_) {
      return "";
    }
  }
  function writeLastKey(k) {
    try {
      localStorage.setItem(LAST_EP_KEY, k || "");
    } catch (_) {}
  }

  /**
   * Per-series pre-roll progress (localStorage, JSON-encoded):
   *   { [seriesId]: number }
   * Value = the highest episode "breakpoint" (5, 8, 11, … for the
   * defaults) for which an ad has already fired in that series.
   */
  function readSeriesState() {
    try {
      const raw = localStorage.getItem(SERIES_STATE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch (_) {
      return {};
    }
  }
  function writeSeriesState(st) {
    try {
      const keys = Object.keys(st);
      if (keys.length > MAX_SERIES_TRACKED) {
        keys.slice(0, keys.length - MAX_SERIES_TRACKED).forEach(function (k) {
          delete st[k];
        });
      }
      localStorage.setItem(SERIES_STATE_KEY, JSON.stringify(st));
    } catch (_) {
      /* storage disabled — ignore */
    }
  }

  /**
   * Called by player.js every time a new episode is opened — covers
   * every way that happens (swipe up/down, auto-advance after an
   * episode ends, episode picker jump), since they all funnel
   * through the same "episode activated" callback. Decides whether a
   * pre-roll ad should play BEFORE this episode and atomically
   * updates that series' persisted progress.
   *
   * Rule (defaults: firstAfterEpisodes=5, everySeries=3), applied
   * independently to EVERY series:
   *   • Opening episode #5 (>= firstAfterEpisodes) fires an ad.
   *   • Every `everySeries` episodes after that (#8, #11, #14, …)
   *     fires another ad.
   *   • Computed as "the highest breakpoint at or below the opened
   *     episode number" vs. "the highest breakpoint already fired
   *     for this series" — so a direct jump ahead (episode picker /
   *     deep link) still fires exactly once for whichever breakpoint
   *     it lands past, and jumping backwards to an already-passed
   *     breakpoint never re-fires it.
   *
   * Returns `true` if the pre-roll should play BEFORE this episode.
   */
  function notifyEpisodeOpen(seriesId, epNum) {
    if (!seriesId || !epNum) return false;
    const key = seriesId + ":" + epNum;
    // Same episode reload — don't re-fire.
    if (readLastKey() === key) return false;
    writeLastKey(key);

    const cfg = AD_CONFIG.preRoll;
    if (!cfg || !cfg.enabled) return false;

    const firstAt = Math.max(1, Number(cfg.firstAfterEpisodes) || 1);
    const everyN = Math.max(1, Number(cfg.everySeries) || 1);

    if (epNum < firstAt) return false;

    // Largest breakpoint <= epNum, e.g. firstAt=5, everyN=3:
    //   epNum=5..7  → 5
    //   epNum=8..10 → 8
    //   epNum=11..13→ 11
    const stepsPast = Math.floor((epNum - firstAt) / everyN);
    const breakpoint = firstAt + stepsPast * everyN;

    const seriesState = readSeriesState();
    const lastFired = Number(seriesState[seriesId]) || 0;
    if (breakpoint <= lastFired) return false;

    seriesState[seriesId] = breakpoint;
    writeSeriesState(seriesState);
    return true;
  }

  /**
   * Called by app.js (home feed) every time a NEW series card becomes
   * active — i.e. the visitor swiped to a different work. Advances a
   * dedicated counter (independent of the player's phase 1/2 state
   * above, see module header "Home-feed TRIGGER rule") and returns
   * `true` once it reaches `everySeries` artwork switches, so a pure
   * home-browsing visitor sees a pre-roll ad too, not only people who
   * open the full player and watch episodes.
   *
   * Callers are expected to only call this ONCE per card (the same
   * one-shot gate used for that card's "open" telemetry), so no
   * further dedup happens here.
   */
  function notifyHomeSeriesSwitch(seriesId) {
    if (!seriesId) return false;
    const cfg = AD_CONFIG.preRoll;
    if (!cfg || !cfg.enabled) return false;
    const everyN = Math.max(1, Number(cfg.everySeries) || 1);

    const st = readState();
    st.homeSwitchCount += 1;
    let fireAd = false;
    if (st.homeSwitchCount >= everyN) {
      fireAd = true;
      st.homeSwitchCount = 0;
    }
    writeState(st);
    return fireAd;
  }

  /** Current debug snapshot of the ad state (home counter + per-series
   *  episode progress). */
  function episodeCount() {
    return { home: readState(), series: readSeriesState() };
  }

  /** Dev helper — manually reset all ad-rule bookkeeping. */
  function resetCounter() {
    writeState(newState());
    try { localStorage.removeItem(SERIES_STATE_KEY); } catch (_) {}
    writeLastKey("");
  }

  /* ---------- DOM injection ---------- */

  function createEl(tag, cls, attrs) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (attrs) {
      Object.keys(attrs).forEach((k) => el.setAttribute(k, attrs[k]));
    }
    return el;
  }

  function openInNewTab(url) {
    if (!url) return;
    window.open(url, "_blank", "noopener");
  }

  /* ---------- Overlay host (fullscreen-aware) ---------- */

  function currentFullscreenElement() {
    return (
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.mozFullScreenElement ||
      document.msFullscreenElement ||
      null
    );
  }

  // While an element is fullscreen the browser renders ONLY that
  // element's subtree (top layer) — an overlay appended to <body> is
  // in the DOM but invisible. So full-screen ad overlays are mounted
  // into the fullscreen element when there is one, and re-parented
  // whenever fullscreen is entered/exited while they're still open.
  const liveOverlays = new Set();

  function overlayHost() {
    return currentFullscreenElement() || document.body;
  }

  function resumeOverlayVideos(overlay) {
    overlay.querySelectorAll("video").forEach(function (v) {
      try {
        const p = v.play();
        if (p && typeof p.catch === "function") p.catch(function () {});
      } catch (_) {}
    });
  }

  function mountOverlay(overlay) {
    overlayHost().appendChild(overlay);
    liveOverlays.add(overlay);
  }

  function unmountOverlay(overlay) {
    liveOverlays.delete(overlay);
    try { overlay.remove(); } catch (_) {}
  }

  function rehostOverlays() {
    const host = overlayHost();
    liveOverlays.forEach(function (overlay) {
      if (!overlay.isConnected) {
        liveOverlays.delete(overlay);
        return;
      }
      if (overlay.parentNode !== host) {
        host.appendChild(overlay);
        resumeOverlayVideos(overlay);
      }
    });
  }

  [
    "fullscreenchange",
    "webkitfullscreenchange",
    "mozfullscreenchange",
    "MSFullscreenChange",
  ].forEach(function (evt) {
    document.addEventListener(evt, rehostOverlays);
  });

  /**
   * Fire-and-forget telemetry — reports an ad impression / click to
   * the backend so the admin dashboard can aggregate CTRs.
   * Known slots: top | preroll | preroll_cta | splash.
   */
  function trackAd(slot, event) {
    if (!slot || !event) return;
    const payload = JSON.stringify({ slot: slot, event: event });
    try {
      // Prefer sendBeacon: it fires-and-forgets without blocking the
      // page or waiting on the server, so a slow /api/ads/track can
      // never stall navigation or the 15s fetch timeout. The endpoint
      // answers in <1ms (in-memory counter + async disk flush), so the
      // beacon reliably lands even on page unload.
      if (navigator.sendBeacon) {
        const blob = new Blob([payload], { type: "application/json" });
        if (navigator.sendBeacon("/api/ads/track", blob)) return;
      }
    } catch (_) {
      /* fall through to fetch */
    }
    // Fallback for browsers without sendBeacon — non-blocking, silent.
    try {
      fetch("/api/ads/track", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    } catch (_) {
      /* fetch unavailable — ignore */
    }
  }

  /** Build the media element (img or video) for a given creative ad.
   *  Videos never loop: the top-banner rotation advances on `ended`;
   *  pre-roll instead waits for the explicit skip button (see
   *  playPreRoll), so it attaches its own `ended` handling. */
  function buildMediaEl(ad, cls, slot) {
    const isVideo = ad.type === "video" && ad.mediaUrl;
    let el;
    if (isVideo) {
      el = document.createElement("video");
      el.className = cls;
      el.src = ad.mediaUrl;
      el.autoplay = true;
      el.loop = false;
      el.muted = true;
      el.setAttribute("muted", "");
      el.playsInline = true;
      el.setAttribute("playsinline", "");
      el.controls = false;
      const p = el.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } else {
      el = createEl("img", cls, {
        src: ad.mediaUrl || "",
        alt: ad.alt || "ad",
        loading: "lazy",
        // Let the browser deprioritize ad creative bytes behind the
        // video/catalog requests that actually drive the core UX.
        // Chromium honors this; other engines ignore it harmlessly.
        fetchpriority: "low",
      });
    }
    el.style.cursor = ad.clickUrl ? "pointer" : "default";
    el.addEventListener("click", (e) => {
      if (isVideo && e.target !== el) return;
      trackAd(slot, "click");
      openInNewTab(ad.clickUrl);
    });
    return el;
  }

  /**
   * Drive the top-banner's pool rotation inside `mediaSlot` (an empty
   * container div). Image creatives show for TOP_BANNER_IMAGE_ROTATE_MS
   * then advance; video creatives advance on `ended`. A creative that
   * fails to load is skipped (advanced past) immediately so a single
   * bad URL can't freeze the whole rotation. Returns a `stop()` you
   * must call when the banner is dismissed, to clear pending timers.
   */
  function startBannerRotation(pool, mediaSlot, bannerCfg) {
    let index = 0;
    let rotateTimer = null;
    let stopped = false;

    function clearRotateTimer() {
      if (rotateTimer) {
        clearTimeout(rotateTimer);
        rotateTimer = null;
      }
    }

    function advance() {
      if (stopped) return;
      index = (index + 1) % pool.length;
      showCurrent();
    }

    function showCurrent() {
      if (stopped || !pool.length) return;
      clearRotateTimer();
      mediaSlot.innerHTML = "";
      const ad = pool[index];
      const media = buildMediaEl(ad, "bhv-ad-img", "top");
      if (bannerCfg.height) media.style.maxHeight = bannerCfg.height + "px";
      mediaSlot.appendChild(media);
      trackAd("top", "impression");

      if (ad.type === "video") {
        media.addEventListener("ended", advance);
        // Broken video URL → don't get stuck showing a black box;
        // move on to the next creative right away.
        media.addEventListener("error", advance);
      } else {
        // Broken image → skip almost immediately rather than holding
        // the dead slot for the full 10s.
        media.addEventListener("error", function () {
          clearRotateTimer();
          rotateTimer = setTimeout(advance, 300);
        });
        rotateTimer = setTimeout(advance, TOP_BANNER_IMAGE_ROTATE_MS);
      }
    }

    showCurrent();

    return function stop() {
      stopped = true;
      clearRotateTimer();
    };
  }

  /** Build the top banner node (shell + close button + pool rotation). */
  function buildBanner(cfg, position) {
    const wrap = createEl(
      "div",
      "bhv-ad bhv-ad-banner bhv-ad-banner--" + position,
      { "data-ad-slot": position }
    );
    const mediaSlot = createEl("div", "bhv-ad-media-slot");
    const stopRotation = startBannerRotation(cfg.pool, mediaSlot, cfg);

    // Close button: locked for `cfg.skipAfter` seconds, then clickable.
    // Stops the rotation timer when the banner is dismissed.
    const closeBtn = createEl("button", "bhv-ad-close", {
      type: "button",
      "aria-label": "Tutup Iklan",
    });
    attachCountdownClose(closeBtn, wrap, cfg.skipAfter, stopRotation);

    const tag = createEl("span", "bhv-ad-tag");
    tag.textContent = "Iklan";

    wrap.appendChild(mediaSlot);
    wrap.appendChild(tag);
    wrap.appendChild(closeBtn);
    return wrap;
  }

  /** Attach the top banner into the DOM. */
  function mountStaticAds() {
    const body = document.body;
    if (!body) return;

    const top = AD_CONFIG.topBanner;
    if (top.enabled && Array.isArray(top.pool) && top.pool.length) {
      const banner = buildBanner(top, "top");
      // Insert as the FIRST child of <body> so it sits above the sticky
      // header. The header is sticky with top:0 — the banner scrolls
      // away naturally.
      body.insertBefore(banner, body.firstChild);
    }
  }

  /* ---------- Pre-roll overlay ---------- */

  /**
   * Ask the server to pick one pre-roll creative via the balanced
   * shuffled-bag rotation. Falls back to a local random pick from the
   * cached pool (no cross-visitor balance guarantee, but keeps ads
   * flowing if the endpoint is briefly unreachable) and finally to
   * `null` if there's really nothing to show.
   */
  function pickPrerollAd() {
    const cfg = AD_CONFIG.preRoll;

    function localFallback() {
      if (!cfg || !cfg.enabled || !Array.isArray(cfg.pool) || !cfg.pool.length) {
        return null;
      }
      const item = cfg.pool[Math.floor(Math.random() * cfg.pool.length)];
      return Object.assign({}, item, {
        label: cfg.label,
        skipAfter: cfg.skipAfter,
      });
    }

    if (!cfg || !cfg.enabled) return Promise.resolve(null);

    return fetch(PREROLL_PICK_ENDPOINT, { cache: "no-store" })
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (data && data.ok && data.ad && data.ad.mediaUrl) return data.ad;
        return localFallback();
      })
      .catch(function () {
        return localFallback();
      });
  }

  // Guards against stacking a SECOND pre-roll overlay on top of one
  // that's already showing. Multiple independent triggers can fire
  // back-to-back (e.g. the per-series AND cross-series episode
  // counters both crossing their threshold on the same open, or the
  // visitor swiping fast enough to fire two episode-open callbacks
  // before the first ad finishes) — only the FIRST call actually
  // builds an overlay; any call that arrives while one is still open
  // just rides along on that same promise instead of popping a
  // second ad on top of it.
  let preRollInFlight = null;

  /**
   * Show a full-screen pre-roll ad (image or video), after picking one
   * creative from the pool (see `pickPrerollAd`). Resolves (true) when
   * the ad finishes OR user skips. Resolves (false) if there's no ad
   * to show. Safe to call while another call is still pending — see
   * `preRollInFlight` above.
   */
  function playPreRoll() {
    if (preRollInFlight) return preRollInFlight;
    const run = pickPrerollAd().then(function (ad) {
      return new Promise((resolve) => {
        if (!ad || !ad.mediaUrl) {
          resolve(false);
          return;
        }

        const overlay = createEl("div", "bhv-ad-preroll", {
          role: "dialog",
          "aria-label": "Iklan",
        });

        const inner = createEl("div", "bhv-ad-preroll-inner");

        const isVideo = ad.type === "video";
        let media;

        if (isVideo) {
          media = document.createElement("video");
          media.className = "bhv-ad-preroll-video";
          media.src = ad.mediaUrl;
          media.autoplay = true;
          media.playsInline = true;
          media.setAttribute("playsinline", "");
          // Start muted so the browser doesn't block autoplay. The ad still
          // runs; audio restrictions on autoplay are standard in Chrome/Safari.
          media.muted = true;
          media.setAttribute("muted", "");
          media.loop = true; // keep showing even if the clip is very short
          media.controls = false;
        } else {
          media = createEl("img", "bhv-ad-preroll-video", {
            src: ad.mediaUrl,
            alt: ad.label || "Iklan",
          });
        }
        // Click on the ad → open the campaign URL.
        media.style.cursor = ad.clickUrl ? "pointer" : "default";
        media.addEventListener("click", (e) => {
          // Avoid intercepting clicks on explicit controls.
          if (e.target !== media) return;
          trackAd("preroll", "click");
          openInNewTab(ad.clickUrl);
        });

        const label = createEl("div", "bhv-ad-preroll-label");
        label.textContent = ad.label || "Iklan";

        // Close/skip button — stays disabled for the first `skipAfter`
        // seconds, then becomes clickable so the viewer can dismiss the
        // ad even if the ad video is longer than that window.
        const skipBtn = createEl("button", "bhv-ad-preroll-skip", {
          type: "button",
        });
        skipBtn.disabled = true;
        const skipAfter = Math.max(0, Number(ad.skipAfter) || 0);
        skipBtn.textContent =
          skipAfter > 0 ? `Tutup dalam ${skipAfter}s` : "Tutup Iklan ›";

        const learnBtn = createEl("button", "bhv-ad-preroll-cta", {
          type: "button",
        });
        learnBtn.textContent = "Pelajari ›";
        learnBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          trackAd("preroll_cta", "click");
          openInNewTab(ad.clickUrl);
        });

        let finished = false;
        function done() {
          if (finished) return;
          finished = true;
          if (isVideo) {
            try { media.pause(); } catch (_) {}
          }
          unmountOverlay(overlay);
          resolve(true);
        }

        skipBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (!skipBtn.disabled) done();
        });

        // If a VIDEO creative fails to load (CDN blocked, 404, format
        // unsupported, etc.), DON'T auto-close — swap in a fallback
        // image/poster so the viewer still sees the ad for the full
        // `skipAfter` seconds. The close button will still appear on
        // schedule and the user can dismiss it manually.
        function fallbackToImage() {
          if (finished) return;
          // Prefer a configured fallback image; otherwise reuse the
          // first top-banner pool creative as a last resort so the
          // slot isn't blank.
          const topPool = AD_CONFIG.topBanner && AD_CONFIG.topBanner.pool;
          const fallbackSrc =
            ad.fallbackImage ||
            (topPool && topPool[0] && topPool[0].mediaUrl) ||
            "";
          if (!fallbackSrc) return;
          const img = createEl("img", "bhv-ad-preroll-video", {
            src: fallbackSrc,
            alt: ad.label || "Iklan",
          });
          img.style.cursor = ad.clickUrl ? "pointer" : "default";
          img.addEventListener("click", () => {
            trackAd("preroll", "click");
            openInNewTab(ad.clickUrl);
          });
          if (media.parentNode) {
            media.parentNode.replaceChild(img, media);
          }
        }

        if (isVideo) {
          media.addEventListener("error", fallbackToImage);
        }
        // Note: we intentionally do NOT bind `ended` to `done()`. With
        // `video.loop = true` the video keeps playing until the user
        // clicks "Tutup Iklan".

        // Enable the close button after `skipAfter` seconds. The ad
        // continues to play; the user just decides when to dismiss.
        let remaining = skipAfter;
        let timer = null;
        if (remaining <= 0) {
          skipBtn.disabled = false;
          skipBtn.textContent = "Tutup Iklan ›";
        } else {
          timer = setInterval(() => {
            remaining -= 1;
            if (remaining <= 0) {
              clearInterval(timer);
              timer = null;
              skipBtn.disabled = false;
              skipBtn.textContent = "Tutup Iklan ›";
            } else {
              skipBtn.textContent = `Tutup dalam ${remaining}s`;
            }
          }, 1000);
        }

        inner.appendChild(media);
        inner.appendChild(label);
        inner.appendChild(learnBtn);
        inner.appendChild(skipBtn);
        overlay.appendChild(inner);
        mountOverlay(overlay);
        trackAd("preroll", "impression");

        // Some browsers need an explicit play() after mount. If it fails
        // we fall back to a static image but keep the overlay up.
        if (isVideo) {
          const p = media.play();
          if (p && typeof p.catch === "function") {
            p.catch(() => {
              fallbackToImage();
            });
          }
        }
      });
    });
    preRollInFlight = run.then(
      function (v) { preRollInFlight = null; return v; },
      function (e) { preRollInFlight = null; throw e; }
    );
    return preRollInFlight;
  }

  /* ---------- Home-page splash ad ---------- */

  // sessionStorage flag: the splash pops at most once per browser
  // session (first home-page open), not on every return to the feed.
  const SPLASH_SHOWN_KEY = "bhv.splashShown.v1";

  function splashAlreadyShown() {
    try {
      return sessionStorage.getItem(SPLASH_SHOWN_KEY) === "1";
    } catch (_) {
      return false;
    }
  }

  function markSplashShown() {
    try {
      sessionStorage.setItem(SPLASH_SHOWN_KEY, "1");
    } catch (_) {
      /* storage disabled — splash may show again on reload, harmless */
    }
  }

  /**
   * Full-screen splash ad on the home page (index.html only). Picks a
   * random creative (image or muted autoplay video) from the splash
   * pool. The close button is locked for `skipAfter` seconds, and the
   * ad closes by itself after `duration` seconds.
   */
  function mountSplashAd() {
    const body = document.body;
    if (!body || !body.classList.contains("feed-page")) return;
    const cfg = AD_CONFIG.splash;
    if (!cfg || !cfg.enabled || !Array.isArray(cfg.pool) || !cfg.pool.length) {
      return;
    }
    if (splashAlreadyShown()) return;
    markSplashShown();

    const ad = cfg.pool[Math.floor(Math.random() * cfg.pool.length)];
    const skipAfter = Math.max(0, Number(cfg.skipAfter) || 0);
    const duration = Math.max(skipAfter, Number(cfg.duration) || 10);

    const overlay = createEl("div", "bhv-ad-splash", {
      role: "dialog",
      "aria-label": "Iklan",
    });
    const inner = createEl("div", "bhv-ad-splash-inner");

    const isVideo = ad.type === "video";
    let media;
    if (isVideo) {
      media = document.createElement("video");
      media.src = ad.mediaUrl;
      media.autoplay = true;
      media.loop = true;
      media.muted = true;
      media.setAttribute("muted", "");
      media.playsInline = true;
      media.setAttribute("playsinline", "");
      media.controls = false;
    } else {
      media = createEl("img", "", { src: ad.mediaUrl, alt: ad.alt || "Iklan" });
    }
    media.className = "bhv-ad-splash-media";
    media.style.cursor = ad.clickUrl ? "pointer" : "default";
    media.addEventListener("click", function (e) {
      e.stopPropagation();
      if (!ad.clickUrl) return;
      trackAd("splash", "click");
      openInNewTab(ad.clickUrl);
    });

    const tag = createEl("span", "bhv-ad-splash-tag");
    tag.textContent = "Iklan";

    const closeBtn = createEl("button", "bhv-ad-splash-close", {
      type: "button",
      "aria-label": "Tutup Iklan",
    });

    let elapsed = 0;
    let tick = null;
    let closed = false;

    function renderCloseBtn() {
      const left = duration - elapsed;
      if (elapsed < skipAfter) {
        closeBtn.disabled = true;
        closeBtn.textContent = "Tutup dalam " + (skipAfter - elapsed) + "s";
      } else {
        closeBtn.disabled = false;
        closeBtn.textContent = "Tutup × " + left + "s";
      }
    }

    function close() {
      if (closed) return;
      closed = true;
      if (tick) {
        clearInterval(tick);
        tick = null;
      }
      if (isVideo) {
        try { media.pause(); } catch (_) {}
      }
      unmountOverlay(overlay);
    }

    closeBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (!closeBtn.disabled) close();
    });

    // A creative that fails to load has nothing to show — close
    // straight away rather than holding a blank overlay for 10s.
    media.addEventListener("error", close);

    renderCloseBtn();
    tick = setInterval(function () {
      elapsed += 1;
      if (elapsed >= duration) {
        close();
        return;
      }
      renderCloseBtn();
    }, 1000);

    inner.appendChild(media);
    inner.appendChild(tag);
    inner.appendChild(closeBtn);
    overlay.appendChild(inner);
    mountOverlay(overlay);
    trackAd("splash", "impression");

    if (isVideo) {
      const p = media.play();
      if (p && typeof p.catch === "function") p.catch(function () {});
    }
  }

  /* ---------- Boot ---------- */

  function boot() {
    loadServerConfig().then(function () {
      mountStaticAds();
      mountSplashAd();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  // Public API exposed to player.js / app.js
  window.BHAds = {
    config: AD_CONFIG,
    notifyEpisodeOpen,
    notifyHomeSeriesSwitch,
    playPreRoll,
    episodeCount,
    resetCounter,
  };
})();
