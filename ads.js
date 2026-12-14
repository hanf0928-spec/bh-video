/* =========================================================
   BH Video — Ads module
   ---------------------------------------------------------
   Four kinds of ads are supported:
     1) Top banner ad      → image/video at the top of the page
     2) Bottom banner ad   → image/video at the bottom of the page
     3) Floating box ad    → fixed small image/video in a corner
     4) Pre-roll ad        → full-screen image/video that plays
                              BEFORE the main video.

  Each slot can be configured as EITHER an image or a video creative
  (`type: "image" | "video"`). Video creatives autoplay muted + loop
  (browsers block unmuted autoplay) so they behave like a GIF.

  Pre-roll trigger rule (defaults: firstAfterEpisodes=5, everySeries=3):
    Phase 1 — No ad has ever fired yet:
      • Episodes #1..#5 of the FIRST series the viewer watches
        are ad-free.
      • Episode #6 of that same series triggers the FIRST ad.
    Phase 2 — The first ad has already fired:
      • Every `everySeries` NEW series opens triggers an ad.
      • Switching episodes within the same series never triggers
        an ad in phase 2.
    The ad overlay stays for `skipAfter` seconds, then the
    close/skip button becomes enabled.

  Configuration source
  --------------------
  `DEFAULT_AD_CONFIG` below is the built-in fallback. On boot the
  module fetches the live config from `GET /api/ads/config` (saved by
  the admin dashboard — media URL, click-through link, size spec and
  skip/duration spec per slot) and merges it over the defaults. If the
  request fails (offline dev server, etc.) the defaults are used as-is
  so the page never ends up ad-less by accident.

  Size / duration spec
  ---------------------
  Each slot has a recommended size and an allowed skip-time range
  (see AD_SPECS). The admin dashboard clamps submitted values to these
  ranges server-side; the front-end additionally clamps whatever it
  receives so a stale/odd config file can never produce a broken
  layout (e.g. a 0×0 floating box).

  State is persisted in localStorage under `bhv.adState.v2` as a
  small JSON blob (see `readState()` for its shape). Bumping the
  `v2` suffix in STATE_KEY wipes it, so switching rule schemes in
  the future won't collide with user-side cached state.
  ========================================================= */

(function () {
  "use strict";

  /** ----- Size / duration spec (mirrors server.py AD_SPECS) ----- */
  const AD_SPECS = {
    topBanner: { width: [320, 1920], height: [60, 300], skipAfter: [0, 30] },
    bottomBanner: { width: [320, 1920], height: [60, 300], skipAfter: [0, 30] },
    floatingBox: { width: [80, 600], height: [80, 600], skipAfter: [0, 30] },
    preRoll: { skipAfter: [0, 60] },
  };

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
    topBanner: {
      enabled: true,
      type: "image", // "image" | "video"
      mediaUrl: "https://picsum.photos/seed/bh-top-ad/1600/160",
      clickUrl: "https://example.com/campaign/top",
      alt: "顶部广告 Top Banner Ad",
      width: 1600,
      height: 160,
      skipAfter: 5,
    },
    // Bottom banner (home + player page).
    bottomBanner: {
      enabled: false,
      type: "image",
      mediaUrl: "https://picsum.photos/seed/bh-bottom-ad/1600/160",
      clickUrl: "https://example.com/campaign/bottom",
      alt: "底部广告 Bottom Banner Ad",
      width: 1600,
      height: 160,
      skipAfter: 5,
    },
    // Floating box ad — small ad pinned to a corner.
    floatingBox: {
      enabled: false,
      type: "image",
      mediaUrl: "https://picsum.photos/seed/bh-float-ad/300/300",
      clickUrl: "https://example.com/campaign/float",
      alt: "悬浮广告 Floating Ad",
      position: "bottom-right", // bottom-right | bottom-left | top-right | top-left
      width: 200,
      height: 200,
      skipAfter: 5,
    },
    // Pre-roll ad shown on player.html — image or video takeover.
    //
    // Trigger rule (per product spec):
    //   • Phase 1 (first time ever in this browser)
    //       → the ad fires on the (`firstAfterEpisodes` + 1)-th episode
    //         opened. With `firstAfterEpisodes: 5` that's episode #6.
    //         Episodes 1..5 of the FIRST series the user watches are
    //         ad-free.
    //   • Phase 2 (after the first ad)
    //       → the ad fires once every `everySeries` NEW series. With
    //         `everySeries: 3` that's: open 3rd new series → ad,
    //         6th new series → ad, 9th → ad, …
    //
    // Switching episodes within the same series in phase 2 never
    // triggers an ad — only crossing to a brand-new series id counts.
    preRoll: {
      enabled: true,
      type: "video", // "image" | "video"
      mediaUrl:
        "https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/ForBiggerBlazes.mp4",
      // Fallback image shown when a VIDEO creative fails to load (CDN
      // blocked, 404, unsupported codec, etc.). Ignored for `type:
      // "image"` creatives. Leave empty to fall back to the top-banner
      // creative.
      fallbackImage: "https://picsum.photos/seed/bh-preroll-ad/960/540",
      clickUrl: "https://example.com/campaign/preroll",
      // Ad must stay on screen at least this many seconds; after
      // that the close/skip button becomes clickable.
      skipAfter: 5,
      // Phase 1: fire the first-ever ad after this many ad-free
      // episodes within the first watched series.
      firstAfterEpisodes: 5,
      // Phase 2: after the first ad, fire again every N new series.
      everySeries: 3,
      label: "Iklan",
    },
  };

  // Live, mutable config. Slots are updated in place (not reassigned)
  // once /api/ads/config resolves, so any function that reads
  // `AD_CONFIG.xxx` at call time always sees the freshest values
  // regardless of fetch timing.
  const AD_CONFIG = JSON.parse(JSON.stringify(DEFAULT_AD_CONFIG));

  const CONFIG_ENDPOINT = "/api/ads/config";

  /** Merge one slot's server-provided fields over the current config,
   *  clamping numeric size/time fields to the allowed spec range. */
  function mergeSlotConfig(slotName, incoming) {
    if (!incoming || typeof incoming !== "object") return;
    const cur = AD_CONFIG[slotName];
    if (!cur) return;
    const spec = AD_SPECS[slotName] || {};

    if (typeof incoming.enabled === "boolean") cur.enabled = incoming.enabled;
    if (incoming.type === "image" || incoming.type === "video") {
      cur.type = incoming.type;
    }
    if (typeof incoming.mediaUrl === "string") cur.mediaUrl = incoming.mediaUrl;
    if (typeof incoming.clickUrl === "string") cur.clickUrl = incoming.clickUrl;
    if (typeof incoming.alt === "string") cur.alt = incoming.alt;
    if (typeof incoming.label === "string") cur.label = incoming.label;
    if (typeof incoming.fallbackImage === "string") {
      cur.fallbackImage = incoming.fallbackImage;
    }
    if (typeof incoming.position === "string") cur.position = incoming.position;

    if (spec.width && incoming.width != null) {
      cur.width = clampNum(incoming.width, cur.width, spec.width);
    }
    if (spec.height && incoming.height != null) {
      cur.height = clampNum(incoming.height, cur.height, spec.height);
    }
    if (spec.skipAfter && incoming.skipAfter != null) {
      cur.skipAfter = clampNum(incoming.skipAfter, cur.skipAfter, spec.skipAfter);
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
        ["topBanner", "bottomBanner", "floatingBox", "preRoll"].forEach(function (
          slot
        ) {
          mergeSlotConfig(slot, cfg[slot]);
        });
      })
      .catch(function () {
        /* offline / backend down — keep built-in defaults */
      });
  }

  // Storage keys. Bumping the version suffix wipes any state users
  // might carry from the older per-episode counter rule so they land
  // on the new (series-based) schedule cleanly.
  const STATE_KEY = "bhv.adState.v2";
  const LAST_EP_KEY = "bhv.adLastEpisodeKey";

  /**
   * Attach a countdown onto a banner/floating-box/pre-roll close
   * button. For the first `seconds` seconds the button shows the
   * remaining time (e.g. "5" → "4" → "3"), is visually locked and
   * ignores clicks. Afterwards it switches to the regular "×" and
   * becomes clickable; tapping it removes `wrap` from the DOM.
   */
  function attachCountdownClose(btn, wrap, seconds) {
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
      try { wrap.remove(); } catch (_) {}
    });
  }

  /* ---------- Pre-roll state helpers ---------- */

  /**
   * Persisted state shape (localStorage, JSON-encoded):
   *   {
   *     firstAdFired:        bool,      // has the first ad ever fired?
   *     firstSeriesId:       string,    // series the user is building
   *                                     // the phase-1 count against
   *     firstSeriesEpisodes: number,    // # of DISTINCT episodes watched
   *                                     // in that series
   *     lastSeriesId:        string,    // last series we've seen an
   *                                     // episode of (phase 2 series-
   *                                     // change detection)
   *     seriesSinceLastAd:   number,    // # of NEW series opened since
   *                                     // the last ad (phase 2)
   *   }
   */
  function readState() {
    try {
      const raw = localStorage.getItem(STATE_KEY);
      if (!raw) return newState();
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object") return newState();
      return {
        firstAdFired: !!parsed.firstAdFired,
        firstSeriesId: String(parsed.firstSeriesId || ""),
        firstSeriesEpisodes: Math.max(0, Number(parsed.firstSeriesEpisodes) || 0),
        lastSeriesId: String(parsed.lastSeriesId || ""),
        seriesSinceLastAd: Math.max(0, Number(parsed.seriesSinceLastAd) || 0),
      };
    } catch (_) {
      return newState();
    }
  }
  function newState() {
    return {
      firstAdFired: false,
      firstSeriesId: "",
      firstSeriesEpisodes: 0,
      lastSeriesId: "",
      seriesSinceLastAd: 0,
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
   * Called by player.js every time a new episode is opened. Decides
   * whether a pre-roll ad should play BEFORE this episode and
   * atomically updates the persisted state.
   *
   * Rule (defaults: firstAfterEpisodes=5, everySeries=3):
   *
   *   PHASE 1 — No ad has ever fired yet.
   *     • We tally DISTINCT episodes watched inside the FIRST series
   *       the user opens.
   *     • Episode #1..#5 of that series → no ad.
   *     • Episode #6 (i.e. right after they've "finished 5 episodes")
   *       → trigger the first ad.
   *     • If the user bounces to a different series before hitting
   *       episode 6, we RESET the tally against the new series — in
   *       other words, phase 1's rule is really "once some series
   *       crosses 5 completed episodes, show the ad".
   *
   *   PHASE 2 — The first ad has fired.
   *     • We count new series the user opens (one unit per switch).
   *     • Every `everySeries` series opens → trigger an ad.
   *     • Switching between episodes within the same series does
   *       NOT advance the counter.
   *
   * Returns `true` if the pre-roll should play BEFORE this episode.
   */
  function notifyEpisodeOpen(seriesId, epNum) {
    if (!seriesId || !epNum) return false;
    const key = seriesId + ":" + epNum;
    // Same episode reload — don't advance any counter, don't re-fire.
    if (readLastKey() === key) return false;
    writeLastKey(key);

    const cfg = AD_CONFIG.preRoll;
    if (!cfg || !cfg.enabled) return false;

    const firstAfter = Math.max(0, Number(cfg.firstAfterEpisodes) || 0);
    const everyN = Math.max(1, Number(cfg.everySeries) || 1);

    const st = readState();
    let fireAd = false;

    if (!st.firstAdFired) {
      // -------- PHASE 1 ---------
      if (st.firstSeriesId !== seriesId) {
        // User switched to a new series before hitting the threshold —
        // start tracking the new one from scratch.
        st.firstSeriesId = seriesId;
        st.firstSeriesEpisodes = 1;
      } else {
        st.firstSeriesEpisodes += 1;
      }
      // Episode (firstAfter + 1) is the one that triggers the ad:
      //   • firstAfter=5 → episode 6 triggers.
      // "Episode" here = "the Nth DISTINCT episode of this series
      // we've seen", not necessarily ep.ep (user could skip around).
      if (st.firstSeriesEpisodes > firstAfter) {
        fireAd = true;
        st.firstAdFired = true;
        // Prime phase-2 counters so the next ad doesn't fire until N
        // *new* series after this one.
        st.lastSeriesId = seriesId;
        st.seriesSinceLastAd = 0;
      }
    } else {
      // -------- PHASE 2 ---------
      if (st.lastSeriesId !== seriesId) {
        // User crossed into a brand-new series.
        st.lastSeriesId = seriesId;
        st.seriesSinceLastAd += 1;
        if (st.seriesSinceLastAd >= everyN) {
          fireAd = true;
          st.seriesSinceLastAd = 0;
        }
      }
      // else: still inside the current series → no advance, no ad.
    }

    writeState(st);
    return fireAd;
  }

  /** Current debug snapshot of the ad state. */
  function episodeCount() {
    return readState();
  }

  /** Dev helper — manually reset all ad-rule bookkeeping. */
  function resetCounter() {
    writeState(newState());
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

  /**
   * Fire-and-forget telemetry — reports an ad impression / click to
   * the backend so the admin dashboard can aggregate CTRs.
   * Known slots: top | bottom | float | preroll | preroll_cta.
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

  /** Build the media element (img or video) for a given creative cfg. */
  function buildMediaEl(cfg, cls, slot) {
    const isVideo = cfg.type === "video" && cfg.mediaUrl;
    let el;
    if (isVideo) {
      el = document.createElement("video");
      el.className = cls;
      el.src = cfg.mediaUrl;
      el.autoplay = true;
      el.loop = true;
      el.muted = true;
      el.setAttribute("muted", "");
      el.playsInline = true;
      el.setAttribute("playsinline", "");
      el.controls = false;
      const p = el.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } else {
      el = createEl("img", cls, {
        src: cfg.mediaUrl || "",
        alt: cfg.alt || "ad",
        loading: "lazy",
        // Let the browser deprioritize ad creative bytes behind the
        // video/catalog requests that actually drive the core UX.
        // Chromium honors this; other engines ignore it harmlessly.
        fetchpriority: "low",
      });
    }
    el.style.cursor = cfg.clickUrl ? "pointer" : "default";
    el.addEventListener("click", (e) => {
      if (isVideo && e.target !== el) return;
      trackAd(slot, "click");
      openInNewTab(cfg.clickUrl);
    });
    return el;
  }

  /** Build a banner node (top or bottom). */
  function buildBanner(cfg, position) {
    const wrap = createEl(
      "div",
      "bhv-ad bhv-ad-banner bhv-ad-banner--" + position,
      { "data-ad-slot": position }
    );
    const media = buildMediaEl(cfg, "bhv-ad-img", position);
    if (cfg.height) media.style.maxHeight = cfg.height + "px";

    // Close button: locked for `cfg.skipAfter` seconds, then clickable.
    const closeBtn = createEl("button", "bhv-ad-close", {
      type: "button",
      "aria-label": "Tutup Iklan",
    });
    attachCountdownClose(closeBtn, wrap, cfg.skipAfter);

    const tag = createEl("span", "bhv-ad-tag");
    tag.textContent = "Iklan";

    wrap.appendChild(media);
    wrap.appendChild(tag);
    wrap.appendChild(closeBtn);
    return wrap;
  }

  /** Build the floating corner ad. */
  function buildFloatingBox(cfg) {
    const wrap = createEl(
      "div",
      "bhv-ad bhv-ad-float bhv-ad-float--" + (cfg.position || "bottom-right"),
      { "data-ad-slot": "float" }
    );
    wrap.style.width = (cfg.width || 200) + "px";

    const media = buildMediaEl(cfg, "bhv-ad-img", "float");
    media.style.width = "100%";
    media.style.height = (cfg.height || 200) + "px";
    media.style.objectFit = "cover";

    // Close button: locked for `cfg.skipAfter` seconds, then clickable.
    const closeBtn = createEl("button", "bhv-ad-close", {
      type: "button",
      "aria-label": "Tutup Iklan",
    });
    attachCountdownClose(closeBtn, wrap, cfg.skipAfter);

    const tag = createEl("span", "bhv-ad-tag");
    tag.textContent = "Iklan";

    wrap.appendChild(media);
    wrap.appendChild(tag);
    wrap.appendChild(closeBtn);
    return wrap;
  }

  /** Attach banners + floating box into the DOM. */
  function mountStaticAds() {
    const body = document.body;
    if (!body) return;

    if (AD_CONFIG.topBanner.enabled) {
      const top = buildBanner(AD_CONFIG.topBanner, "top");
      // Insert as the FIRST child of <body> so it sits above the sticky
      // header. The header is sticky with top:0 — the banner scrolls
      // away naturally.
      body.insertBefore(top, body.firstChild);
      trackAd("top", "impression");
    }

    if (AD_CONFIG.bottomBanner.enabled) {
      const bottom = buildBanner(AD_CONFIG.bottomBanner, "bottom");
      // Insert just before the footer so it visually belongs to the
      // bottom of the content area.
      const footer = document.querySelector(".site-footer");
      if (footer && footer.parentNode) {
        footer.parentNode.insertBefore(bottom, footer);
      } else {
        body.appendChild(bottom);
      }
      trackAd("bottom", "impression");
    }

    if (AD_CONFIG.floatingBox.enabled) {
      const float = buildFloatingBox(AD_CONFIG.floatingBox);
      body.appendChild(float);
      trackAd("float", "impression");
    }
  }

  /* ---------- Pre-roll overlay ---------- */

  /**
   * Show a full-screen pre-roll ad (image or video). Resolves (true)
   * when the ad finishes OR user skips. Resolves (false) if ad is
   * misconfigured.
   */
  function playPreRoll() {
    return new Promise((resolve) => {
      const cfg = AD_CONFIG.preRoll;
      if (!cfg || !cfg.enabled || !cfg.mediaUrl) {
        resolve(false);
        return;
      }

      const overlay = createEl("div", "bhv-ad-preroll", {
        role: "dialog",
      "aria-label": "Iklan",
      });

      const inner = createEl("div", "bhv-ad-preroll-inner");

      const isVideo = cfg.type === "video";
      let media;

      if (isVideo) {
        media = document.createElement("video");
        media.className = "bhv-ad-preroll-video";
        media.src = cfg.mediaUrl;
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
          src: cfg.mediaUrl,
          alt: cfg.label || "Iklan",
        });
      }
      // Click on the ad → open the campaign URL.
      media.style.cursor = cfg.clickUrl ? "pointer" : "default";
      media.addEventListener("click", (e) => {
        // Avoid intercepting clicks on explicit controls.
        if (e.target !== media) return;
        trackAd("preroll", "click");
        openInNewTab(cfg.clickUrl);
      });

      const label = createEl("div", "bhv-ad-preroll-label");
      label.textContent = cfg.label || "Iklan";

      // Close/skip button — stays disabled for the first `skipAfter`
      // seconds, then becomes clickable so the viewer can dismiss the
      // ad even if the ad video is longer than that window.
      const skipBtn = createEl("button", "bhv-ad-preroll-skip", {
        type: "button",
      });
      skipBtn.disabled = true;
      const skipAfter = Math.max(0, Number(cfg.skipAfter) || 0);
      skipBtn.textContent =
        skipAfter > 0 ? `Tutup dalam ${skipAfter}s` : "Tutup Iklan ›";

      const learnBtn = createEl("button", "bhv-ad-preroll-cta", {
        type: "button",
      });
      learnBtn.textContent = "Pelajari ›";
      learnBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        trackAd("preroll_cta", "click");
        openInNewTab(cfg.clickUrl);
      });

      let finished = false;
      function done() {
        if (finished) return;
        finished = true;
        if (isVideo) {
          try { media.pause(); } catch (_) {}
        }
        overlay.remove();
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
        // Prefer a configured fallback image; otherwise reuse the top
        // banner creative as a last resort so the slot isn't blank.
        const fallbackSrc =
          cfg.fallbackImage ||
          (AD_CONFIG.topBanner && AD_CONFIG.topBanner.mediaUrl) ||
          "";
        if (!fallbackSrc) return;
        const img = createEl("img", "bhv-ad-preroll-video", {
          src: fallbackSrc,
          alt: cfg.label || "Iklan",
        });
        img.style.cursor = cfg.clickUrl ? "pointer" : "default";
        img.addEventListener("click", () => {
          trackAd("preroll", "click");
          openInNewTab(cfg.clickUrl);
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
      document.body.appendChild(overlay);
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
  }

  /* ---------- Boot ---------- */

  function boot() {
    loadServerConfig().then(mountStaticAds);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }

  // Public API exposed to player.js
  window.BHAds = {
    config: AD_CONFIG,
    notifyEpisodeOpen,
    playPreRoll,
    episodeCount,
    resetCounter,
  };
})();
