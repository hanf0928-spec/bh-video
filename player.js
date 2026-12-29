/* =========================================================
   BH Video — Player page (vertical feed, one card per EPISODE)
   -----------------------------------------------------------
   The player page mirrors the home-page immersive feed, but every
   snap card represents ONE EPISODE of a single series (not one
   series). Behaviour:

   - URL: player.html?id=<seriesId>&ep=<n>&t=<seconds>
   - On boot we locate the series, render one `.feed-item` per
     episode, and scroll-snap to the requested one.
   - If `t=` is present, we seek the first-shown episode to that
     time so playback resumes from where the home preview left off
     (then strip `t=` from the URL so refresh starts clean).
   - Swiping up/down activates the next/prev episode's card. Only
     the active card auto-plays; the others are paused to save
     bandwidth.
   - Progress bar is DRAGGABLE — the <video> element in each card
     has the native `controls` attribute enabled.
   - When an episode ends we auto-advance by programmatically
     scrolling to the next card. The last episode just stays on
     its card.
   - A floating "back to home" chip (top-left) exits to index.html.
   - The browser's native back/forward keeps working because every
     episode change pushes a new history entry via replaceState so
     the URL stays shareable without flooding history.

   All strings are routed through window.I18N.
   ========================================================= */

(function () {
  "use strict";

  const Catalog = window.VideoCatalog;
  const feedEl = document.getElementById("feed");
  const emptyEl = document.getElementById("feedEmpty");

  // Hidden legacy element kept so other modules (ads overlays etc.)
  // that look up `#videoPlayer` by id don't throw. Real playback
  // happens inside each feed card.
  const legacyVideoEl = document.getElementById("videoPlayer");

  const i18n = window.I18N || {
    t: (k) => k,
    pickLocalized: (v, f) => (v ? v[f] : ""),
    localizeCategory: (c) => c,
    onChange: () => () => {},
  };
  const t = (k, p) => i18n.t(k, p);

  // Latest play counts from the backend. Shape:
  //   { "<seriesId>:ep<n>": { opens, plays, ends } }
  let playStats = {};

  // Likes state keyed by seriesId: { count, liked }. Hydrated on boot
  // from /api/likes and updated optimistically on every toggle.
  const likesState = new Map();

  // Which episode's "play" we've already reported this session.
  // Guards against double-counting on pause/resume.
  const playReportedFor = new Set();

  /* ---------- URL helpers ---------- */

  function getRequestedId() {
    const params = new URLSearchParams(window.location.search);
    return params.get("id");
  }
  function getRequestedEp() {
    const params = new URLSearchParams(window.location.search);
    const n = Number(params.get("ep"));
    return n > 0 ? n : 1;
  }
  /**
   * Optional `t=<seconds>` URL param carried over from the home
   * feed. Consumed ONCE on the first episode load, then wiped.
   */
  function getRequestedTime() {
    const params = new URLSearchParams(window.location.search);
    const raw = params.get("t");
    if (raw == null || raw === "") return 0;
    const n = Number(raw);
    return isFinite(n) && n > 0 ? n : 0;
  }
  function stripTimeFromUrl() {
    if (!window.history || !window.history.replaceState) return;
    try {
      const u = new URL(window.location.href);
      if (!u.searchParams.has("t")) return;
      u.searchParams.delete("t");
      window.history.replaceState(window.history.state, "", u.toString());
    } catch (_) {}
  }
  /**
   * Keep the URL in sync with whichever episode is currently
   * active. We use `replaceState` instead of `pushState` so
   * swiping through 50 episodes doesn't bloat browser history.
   */
  function syncUrlToEpisode(seriesId, epNum) {
    if (!window.history || !window.history.replaceState) return;
    try {
      const u = new URL(window.location.href);
      u.searchParams.set("id", seriesId);
      u.searchParams.set("ep", String(epNum));
      u.searchParams.delete("t");
      window.history.replaceState(
        { id: seriesId, ep: epNum },
        "",
        u.toString()
      );
    } catch (_) {}
  }

  /* ---------- API ---------- */

  function fetchLibrary() {
    // Kick off BOTH requests immediately (in parallel) so we don't pay
    // a sequential round-trip — but MERGE them in a deterministic order
    // afterwards, not whenever each happens to resolve.
    //
    // Why order matters: `/api/library/catalog` is intentionally
    // lightweight (only the FIRST episode's metadata per series, no
    // `src` — see server.py), while `/api/library/<id>` returns the
    // ONE requested series' FULL episode list with real signed `src`
    // URLs. Catalog.mergeImported() overwrites by id, so whichever of
    // the two merges LAST wins. If we merged in network-arrival order,
    // a catalog response landing after the detail response would wipe
    // out the full episode list we just fetched, collapsing it back
    // down to episode #1 — every other episode's `src` becomes
    // `undefined`, `video.src = undefined` stringifies to the literal
    // path "/undefined", and playback 404s. Always merging the catalog
    // FIRST and the single-series detail SECOND guarantees the
    // detail's complete data is what survives, regardless of timing.
    const catalogReq = fetch("/api/library/catalog", {
      headers: { Accept: "application/json" },
    })
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);

    const id = getRequestedId();
    const detailReq = id
      ? fetch("/api/library/" + encodeURIComponent(id), {
          headers: { Accept: "application/json" },
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null)
      : Promise.resolve(null);

    return Promise.all([catalogReq, detailReq]).then(
      ([catalogData, detailData]) => {
        if (catalogData && Array.isArray(catalogData.imported)) {
          Catalog.mergeImported(catalogData.imported);
        }
        if (detailData && detailData.series) {
          Catalog.mergeImported([detailData.series]);
        }
        return true;
      }
    );
  }

  function fetchPlayStats() {
    return fetch("/api/stats", { headers: { Accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : {}))
      .then((data) => {
        playStats = data && typeof data === "object" ? data : {};
      })
      .catch(() => {
        playStats = {};
      });
  }

  /** Hydrate per-series like counts (and whether the caller liked). */
  function fetchLikes() {
    return fetch("/api/likes", { headers: { Accept: "application/json" } })
      .then((r) => (r.ok ? r.json() : {}))
      .then((data) => {
        likesState.clear();
        if (data && typeof data === "object") {
          Object.keys(data).forEach((sid) => {
            const entry = data[sid] || {};
            likesState.set(sid, {
              count: Number(entry.count) || 0,
              liked: !!entry.liked_by_me,
            });
          });
        }
      })
      .catch(() => {});
  }

  /**
   * Register a like TAP for a series. Simplified additive model:
   *   • every tap increments the counter by 1 — no per-user cap, so a
   *     viewer can tap as many times as they want;
   *   • the red heart is a purely LOCAL visual (set on tap in this
   *     session, resets on refresh) — the server only stores a global
   *     count, not "who liked".
   * Because all episode cards of the SAME series share one ❤ counter,
   * paintLikesForSeries() mirrors the new count to every card at once.
   */
  function toggleLike(seriesId) {
    if (!seriesId) return;
    const prev = likesState.get(seriesId) || { count: 0, liked: false };
    const next = { count: prev.count + 1, liked: true };
    likesState.set(seriesId, next);
    paintLikesForSeries(seriesId);

    fetch("/api/likes/toggle", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: seriesId }),
      keepalive: true,
    })
      .then((r) => (r && r.ok ? r.json() : null))
      .then((data) => {
        if (!data || !data.ok) return;
        likesState.set(seriesId, {
          count: Number(data.count) || 0,
          liked: true,
        });
        paintLikesForSeries(seriesId);
      })
      .catch(() => {});
  }

  /**
   * Repaint EVERY like button on the page that targets this series —
   * because all episodes of one drama share a single ❤ counter, this
   * keeps every card visually in sync.
   */
  function paintLikesForSeries(seriesId) {
    const state = likesState.get(seriesId) || { count: 0, liked: false };
    const btns = feedEl.querySelectorAll(
      `.feed-item[data-series-id="${cssEscape(seriesId)}"] .feed-like`
    );
    btns.forEach((btn) => {
      btn.classList.toggle("liked", !!state.liked);
      if (state.liked) btn.setAttribute("aria-pressed", "true");
      else btn.removeAttribute("aria-pressed");
      const label = btn.querySelector("[data-like-count]");
      if (label) label.textContent = formatCount(state.count || 0);
    });
  }

  function reportStat(seriesId, ep, event) {
    if (!seriesId || !ep || !event) return;
    const id = Catalog.episodeKey(seriesId, ep);
    try {
      fetch("/api/stats", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, event }),
        keepalive: true,
      })
        .then((r) => (r && r.ok ? r.json() : null))
        .then((data) => {
          if (data && data.ok && data.stats) {
            playStats[id] = data.stats;
            // Refresh the side-rail counter on the matching card.
            const card = feedEl.querySelector(
              `.feed-item[data-series-id="${cssEscape(seriesId)}"][data-ep-num="${ep}"]`
            );
            if (card) {
              const label = card.querySelector(".feed-like .feed-side-label");
              if (label) label.textContent = formatCount(data.stats.plays || 0);
            }
          }
        })
        .catch(() => {});
    } catch (_) {}
  }

  /* ---------- Formatting ---------- */

  function formatCount(n) {
    const num = Number(n) || 0;
    if (num >= 1_000_000)
      return (num / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
    if (num >= 1_000) return (num / 1_000).toFixed(1).replace(/\.0$/, "") + "K";
    return String(num);
  }

  function parseViewsLabel(label) {
    if (label == null) return 0;
    const s = String(label).trim().toUpperCase();
    const m = s.match(/^([\d.]+)\s*([KM]?)$/);
    if (!m) return Number(s) || 0;
    const n = parseFloat(m[1]);
    if (!isFinite(n)) return 0;
    if (m[2] === "M") return Math.round(n * 1_000_000);
    if (m[2] === "K") return Math.round(n * 1_000);
    return Math.round(n);
  }

  function episodePlayCount(seriesId, ep) {
    const key = Catalog.episodeKey(seriesId, ep.ep);
    const stat = playStats && playStats[key];
    if (stat && typeof stat.plays === "number" && stat.plays > 0) {
      return stat.plays;
    }
    return parseViewsLabel(ep.views);
  }

  /* ---------- Build one episode card ---------- */

  /**
   * Build a single feed item for ONE episode of the series.
   * Visually identical to the home-page cards, but:
   *  - the <video> has `controls` (progress bar is draggable)
   *  - the right-side "episode picker" opens a sheet of SAME-series episodes
   *  - tapping the video does NOT navigate away
   */
  function buildEpisodeCard(series, episode, index, isInitial) {
    const localSeriesTitle = i18n.pickLocalized(series, "title");
    const localDesc = i18n.pickLocalized(series, "description");
    const tags = Array.isArray(series.tags) ? series.tags.slice(0, 3) : [];
    const epCount = (series.episodes || []).length;
    const poster = episode.thumbnail || series.thumbnail || "";
    const plays = formatCount(episodePlayCount(series.id, episode));
    const epShort = t("series.epShort", { n: episode.ep });
    const likeInfo = likesState.get(series.id) || { count: 0, liked: false };

    const item = document.createElement("section");
    item.className = "feed-item feed-item--player";
    item.dataset.seriesId = series.id;
    item.dataset.epNum = String(episode.ep);
    item.dataset.index = String(index);
    item.setAttribute("role", "listitem");

    // PERF: same reasoning as the home feed — a bare `poster` attribute
    // is fetched immediately, regardless of `preload`. A series can carry
    // 50-100+ episodes, so eagerly setting it on EVERY card would fire
    // that many concurrent image downloads on page load. Only the
    // initially-requested episode (the one scrolled into view on boot)
    // gets a real `poster`; the rest get `data-poster`, hydrated lazily
    // by observePosterLazyLoad() as they approach the viewport.
    const posterAttr = isInitial
      ? `poster="${escapeAttr(poster)}"`
      : `data-poster="${escapeAttr(poster)}"`;

    item.innerHTML = `
      <!-- Native progress bar lives here because of the \`controls\` attr.
           object-fit: contain (set via CSS .feed-item--player) ensures
           the controls stay visible even on vertical devices. -->
      <video class="feed-video"
             controls
             controlsList="nodownload noremoteplayback"
             playsinline webkit-playsinline
             preload="metadata"
             ${posterAttr}
             data-series-id="${escapeAttr(series.id)}"
             data-ep-num="${escapeAttr(String(episode.ep))}"></video>

      <!-- Transparent tap-target layered OVER the video (but under the
           gradient/buttons/info in paint order) that toggles the
           floating buttons. A dedicated layer — rather than a click
           listener on <video> itself — because native video controls
           swallow/alter tap events inconsistently across mobile
           browsers. It stops short of the bottom native-controls
           strip so dragging the progress bar still works. -->
      <div class="feed-tap-catcher" aria-hidden="true"></div>

      <div class="feed-gradient"></div>

      <!-- Big center play/pause overlay only shown while paused.
           Clicking it toggles playback — it does NOT navigate. -->
      <button class="feed-playpause" type="button" aria-label="Putar/Jeda">
        <svg class="icon-play" viewBox="0 0 24 24" width="56" height="56" fill="#fff">
          <path d="M8 5v14l11-7z"></path>
        </svg>
      </button>

      <!-- Right-side action rail (like / share / episode picker) -->
      <div class="feed-side">
        <button class="feed-side-btn feed-like${
          likeInfo.liked ? " liked" : ""
        }" type="button" aria-label="Suka">
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none"
               stroke="currentColor" stroke-width="2"
               stroke-linecap="round" stroke-linejoin="round">
            <path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"></path>
          </svg>
          <span class="feed-side-label" data-like-count>${escapeHtml(
            formatCount(likeInfo.count)
          )}</span>
        </button>

        <button class="feed-side-btn feed-share" type="button" aria-label="Bagikan">
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none"
               stroke="currentColor" stroke-width="2"
               stroke-linecap="round" stroke-linejoin="round">
            <circle cx="18" cy="5" r="3"></circle>
            <circle cx="6" cy="12" r="3"></circle>
            <circle cx="18" cy="19" r="3"></circle>
            <line x1="8.59" y1="13.51" x2="15.42" y2="17.49"></line>
            <line x1="15.41" y1="6.51" x2="8.59" y2="10.49"></line>
          </svg>
          <span class="feed-side-label">Bagikan</span>
        </button>

        <button class="feed-side-btn feed-ep-picker" type="button" aria-label="Daftar Episode">
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none"
               stroke="currentColor" stroke-width="2"
               stroke-linecap="round" stroke-linejoin="round">
            <rect x="3" y="4" width="18" height="16" rx="2"></rect>
            <line x1="3" y1="10" x2="21" y2="10"></line>
            <line x1="9" y1="4" x2="9" y2="20"></line>
          </svg>
          <span class="feed-side-label feed-ep-count">${escapeHtml(
            t("series.epCount", { n: epCount })
          )}</span>
        </button>

        <button class="feed-side-btn feed-fullscreen" type="button" aria-label="${escapeAttr(
          t("player.fullscreen")
        )}">
          <svg viewBox="0 0 24 24" width="28" height="28" fill="none"
               stroke="currentColor" stroke-width="2"
               stroke-linecap="round" stroke-linejoin="round">
            <path class="fs-icon-expand" d="M8 3H5a2 2 0 0 0-2 2v3M16 3h3a2 2 0 0 1 2 2v3M8 21H5a2 2 0 0 1-2-2v-3M16 21h3a2 2 0 0 0 2-2v-3"></path>
            <path class="fs-icon-collapse" d="M9 3v3a2 2 0 0 1-2 2H4M15 3v3a2 2 0 0 0 2 2h3M9 21v-3a2 2 0 0 0-2-2H4M15 21v-3a2 2 0 0 1 2-2h3"></path>
          </svg>
          <span class="feed-side-label">${escapeHtml(t("player.fullscreen"))}</span>
        </button>
      </div>

      <!-- Bottom info: episode indicator, title, tags, description. -->
      <div class="feed-info">
        <div class="feed-ep-indicator">
          <span class="feed-ep-chip">${escapeHtml(epShort)}</span>
          <span class="feed-ep-sep">·</span>
          <span class="feed-ep-total">${escapeHtml(
            t("series.epCount", { n: epCount })
          )}</span>
        </div>
        <h2 class="feed-title">${escapeHtml(localSeriesTitle)}${
      episode.title ? " — " + escapeHtml(episode.title) : ""
    }</h2>
        ${
          tags.length
            ? `<div class="feed-tags">${tags
                .map((tag) => `<span class="feed-tag">${escapeHtml(tag)}</span>`)
                .join("")}</div>`
            : ""
        }
        <p class="feed-desc">${escapeHtml(localDesc)}</p>
      </div>
    `;
    return item;
  }

  /* ---------- Render the whole feed ---------- */

  function renderFeed(series, initialEp, initialStartAt) {
    if (!series || !Array.isArray(series.episodes) || !series.episodes.length) {
      feedEl.innerHTML = "";
      if (emptyEl) emptyEl.hidden = false;
      return null;
    }
    if (emptyEl) emptyEl.hidden = true;

    document.title = `${i18n.pickLocalized(series, "title")} — BH Video`;

    const frag = document.createDocumentFragment();
    series.episodes.forEach((ep, i) => {
      frag.appendChild(
        buildEpisodeCard(series, ep, i, Number(ep.ep) === Number(initialEp))
      );
    });
    feedEl.innerHTML = "";
    feedEl.appendChild(frag);

    // Wire up each card.
    feedEl.querySelectorAll(".feed-item").forEach((item) => bindCard(item));
    // Lazily hydrate poster images for every card except the initially
    // requested episode (see buildEpisodeCard's PERF note above).
    observePosterLazyLoad();

    // Snap to the requested episode BEFORE enabling the observer so
    // the automatic "activate" fires on the right card.
    const target = feedEl.querySelector(
      `.feed-item[data-ep-num="${CSS.escape(String(initialEp))}"]`
    );
    if (target) {
      // `scrollTo` with `instant` bypasses the smooth-scroll CSS so
      // boot doesn't visibly animate from the first episode down.
      try {
        target.scrollIntoView({ block: "start", behavior: "auto" });
      } catch (_) {
        feedEl.scrollTop = target.offsetTop;
      }
      // Remember the one-shot resume time so the observer applies it
      // when it activates this card.
      if (initialStartAt > 0) {
        target.dataset.pendingStart = String(initialStartAt);
      }
    }

    observeFeedItems();

    // Fallback: if IntersectionObserver fires late, kick off the
    // target card manually.
    requestAnimationFrame(() => {
      const first = feedEl.querySelector(".feed-item.is-active");
      if (!first && target) activateCard(target);
    });

    return target;
  }

  /* ---------- Chrome visibility (title / floating buttons) ----------
     A body-level class hides every floating button (back chip,
     like/share/episode/fullscreen rail, the bottom title/info panel)
     so the clip can be viewed unobstructed. It's driven ONLY by
     fullscreen state now (see the fullscreenchange handler below) —
     entering fullscreen hides the chrome, exiting restores it. Ad
     placements (bhv-ad-*) live outside the feed markup entirely and
     are therefore untouched. */
  function setChromeHidden(hidden) {
    document.body.classList.toggle("feed-ui-hidden", !!hidden);
  }

  /* ---------- Fullscreen toggle ----------
     Requests native fullscreen on the WHOLE SCROLL-SNAP FEED
     CONTAINER (`feedEl`), not the individual episode card — the
     Fullscreen API only renders the requested element (and its
     descendants), so fullscreening a single `.feed-item` card would
     take every OTHER card out of the rendered subtree and make
     swiping up/down to the next/prev episode impossible while
     fullscreen. Fullscreening the whole feed keeps every card (and
     the scroll-snap gesture that switches between them) intact.
     Our own fullscreen button keeps working as the exit control
     while fullscreen (everything else — back chip, like/share/
     episode-picker, title/info — is hidden via setChromeHidden, but
     the fullscreen button itself is deliberately excluded from that
     so there's always a way to exit; see styles.css). Vendor-
     prefixed fallbacks cover older Safari/Firefox; iOS Safari (which
     does not support Fullscreen API on arbitrary elements) falls back
     to the video's own native fullscreen takeover via
     `webkitEnterFullscreen`, which has its own system exit control —
     swiping is unavailable in that fallback path since the OS owns
     the fullscreen surface, not us. */
  function getFullscreenElement() {
    return (
      document.fullscreenElement ||
      document.webkitFullscreenElement ||
      document.mozFullScreenElement ||
      document.msFullscreenElement ||
      null
    );
  }

  function requestFullscreen(el) {
    const fn =
      el.requestFullscreen ||
      el.webkitRequestFullscreen ||
      el.mozRequestFullScreen ||
      el.msRequestFullscreen;
    if (!fn) return false;
    try {
      const p = fn.call(el);
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (_) {}
    return true;
  }

  function exitFullscreen() {
    const fn =
      document.exitFullscreen ||
      document.webkitExitFullscreen ||
      document.mozCancelFullScreen ||
      document.msExitFullscreen;
    if (!fn) return;
    try {
      const p = fn.call(document);
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch (_) {}
  }

  function toggleFullscreen(item, video) {
    if (getFullscreenElement()) {
      exitFullscreen();
      return;
    }
    const ok = requestFullscreen(feedEl);
    if (!ok && video && typeof video.webkitEnterFullscreen === "function") {
      // iOS Safari: only the <video> element itself supports a native
      // fullscreen takeover; our custom rail/info overlay is hidden
      // while it's active, but playback + the system's own controls
      // still work normally. Swiping between episodes is unavailable
      // here since the OS — not our scroll-snap feed — owns the
      // fullscreen surface.
      try { video.webkitEnterFullscreen(); } catch (_) {}
    }
  }

  /** Reflect the current fullscreen state onto every fullscreen button
   *  (icon swap + aria-label) — since the WHOLE feed goes fullscreen
   *  together (see toggleFullscreen above), every card's button shows
   *  the same "exit" state at once. Also hides the title/floating-
   *  button chrome while fullscreen is active, restoring it on exit. */
  function updateFullscreenButtons() {
    const isFs = !!getFullscreenElement();
    setChromeHidden(isFs);
    document.querySelectorAll(".feed-fullscreen").forEach((btn) => {
      btn.classList.toggle("is-fullscreen", isFs);
      const label = isFs ? t("player.exitFullscreen") : t("player.fullscreen");
      btn.setAttribute("aria-label", label);
      const labelEl = btn.querySelector(".feed-side-label");
      if (labelEl) labelEl.textContent = label;
    });
  }

  [
    "fullscreenchange",
    "webkitfullscreenchange",
    "mozfullscreenchange",
    "MSFullscreenChange",
  ].forEach((evt) => document.addEventListener(evt, updateFullscreenButtons));

  /* ---------- Per-card behaviour ---------- */

  /** Shared play/pause toggle used by both the tap-catcher layer and
   *  the center play/pause overlay button. */
  function togglePlayPause(video) {
    if (video.paused) {
      const p = video.play();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } else {
      video.pause();
    }
  }

  function bindCard(item) {
    const seriesId = item.dataset.seriesId;
    const epNum = Number(item.dataset.epNum);
    const series = Catalog.findSeries(seriesId);
    if (!series) return;

    const video = item.querySelector(".feed-video");
    const tapCatcher = item.querySelector(".feed-tap-catcher");
    const playBtn = item.querySelector(".feed-playpause");
    const likeBtn = item.querySelector(".feed-like");
    const fullscreenBtn = item.querySelector(".feed-fullscreen");
    const shareBtn = item.querySelector(".feed-share");
    const epPicker = item.querySelector(".feed-ep-picker");

    // Tapping the open video area toggles play/pause — same action as
    // the center overlay button. Uses a dedicated transparent layer
    // (not a listener on <video> itself) because native video controls
    // swallow/alter tap events inconsistently across mobile browsers;
    // the layer is shortened via CSS so the native controls strip at
    // the bottom stays reachable.
    if (tapCatcher) {
      tapCatcher.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePlayPause(video);
      });
    }

    // The big center overlay toggles play/pause (doesn't navigate).
    playBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePlayPause(video);
    });

    // Pause/play icon class toggles.
    video.addEventListener("play", () => {
      item.classList.remove("is-paused");
      const key = Catalog.episodeKey(seriesId, epNum);
      if (!playReportedFor.has(key)) {
        playReportedFor.add(key);
        reportStat(seriesId, epNum, "play");
      }
    });
    video.addEventListener("pause", () => {
      if (!video.ended) item.classList.add("is-paused");
    });

    // Episode ended → auto-advance to the next card.
    video.addEventListener("ended", () => {
      reportStat(seriesId, epNum, "ended");
      const next = item.nextElementSibling;
      if (next && next.classList.contains("feed-item")) {
        next.scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        // Last episode — show the center play icon as a replay cue.
        item.classList.add("is-paused");
      }
    });

    // Playback errors render a lightweight overlay inside the card.
    video.addEventListener("error", () => {
      const err = video.error;
      const msg =
        (err && t("error.code." + err.code)) || t("error.generic");
      showCardError(item, msg);
    });

    // Like — additive tap counter. Each click adds 1; the heart turns
    // red locally for this session. All episode cards for this series
    // share one ❤ counter, so paintLikesForSeries() keeps them synced.
    likeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleLike(seriesId);
      showToast(t("toast.likeAdded"));
    });

    // Share the direct deep-link to this episode.
    shareBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const url =
        location.origin +
        location.pathname +
        "?id=" +
        encodeURIComponent(seriesId) +
        "&ep=" +
        encodeURIComponent(epNum);
      try {
        if (navigator.share) {
          await navigator.share({ title: document.title, url });
        } else if (navigator.clipboard) {
          await navigator.clipboard.writeText(url);
          showToast(t("toast.linkCopied"));
        } else {
          showToast(url);
        }
      } catch (_) {
        /* user cancelled */
      }
    });

    // Episode picker sheet.
    epPicker.addEventListener("click", (e) => {
      e.stopPropagation();
      openEpisodePicker(series, epNum);
    });

    // Fullscreen toggle.
    if (fullscreenBtn) {
      fullscreenBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        toggleFullscreen(item, video);
      });
    }
  }

  function showCardError(item, message) {
    let overlay = item.querySelector(".feed-error");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.className = "feed-error";
      item.appendChild(overlay);
    }
    overlay.innerHTML = `
      <div class="feed-error-inner">
        <div class="feed-error-icon">⚠️</div>
        <div class="feed-error-title">${escapeHtml(t("error.title"))}</div>
        <div class="feed-error-msg">${escapeHtml(message)}</div>
      </div>
    `;
  }

  /* ---------- Lazy poster hydration ---------- */

  let posterObserver = null;

  /**
   * Assigns the real `poster` attribute to episode cards' <video>
   * elements only once they approach the viewport. A series can have
   * 50-100+ episodes, so eagerly loading every poster on boot would
   * fire that many concurrent image requests. rootMargin gives ~1.5
   * screens of look-ahead so posters are ready before a swipe lands.
   */
  function observePosterLazyLoad() {
    if (posterObserver) {
      try { posterObserver.disconnect(); } catch (_) {}
    }
    if (typeof IntersectionObserver !== "function") {
      feedEl.querySelectorAll(".feed-video[data-poster]").forEach((v) => {
        v.poster = v.dataset.poster;
        delete v.dataset.poster;
      });
      return;
    }
    posterObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const video = entry.target.querySelector(".feed-video");
          if (video && video.dataset.poster) {
            video.poster = video.dataset.poster;
            delete video.dataset.poster;
          }
          posterObserver.unobserve(entry.target);
        });
      },
      { root: feedEl, rootMargin: "150% 0px" }
    );
    feedEl.querySelectorAll(".feed-item").forEach((item) => {
      const video = item.querySelector(".feed-video");
      if (video && video.dataset.poster) posterObserver.observe(item);
    });
  }

  /* ---------- Visibility orchestration ---------- */

  let feedObserver = null;

  function observeFeedItems() {
    if (feedObserver) {
      try { feedObserver.disconnect(); } catch (_) {}
    }
    feedObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting && entry.intersectionRatio > 0.6) {
            activateCard(entry.target);
          } else {
            deactivateCard(entry.target);
          }
        });
      },
      { root: feedEl, threshold: [0, 0.6, 1] }
    );
    feedEl.querySelectorAll(".feed-item").forEach((item) =>
      feedObserver.observe(item)
    );
  }

  function activateCard(item) {
    if (item.classList.contains("is-active")) return;

    // Deactivate everyone else first.
    feedEl.querySelectorAll(".feed-item.is-active").forEach((other) => {
      if (other !== item) deactivateCard(other);
    });

    item.classList.add("is-active");

    const seriesId = item.dataset.seriesId;
    const epNum = Number(item.dataset.epNum);
    const series = Catalog.findSeries(seriesId);
    const episode = Catalog.findEpisode(series, epNum);
    if (!series || !episode) return;

    const video = item.querySelector(".feed-video");

    // Lazily attach the real source the first time we activate. Guard
    // against a missing/empty `episode.src` (e.g. a stale catalog-only
    // episode object) — assigning `video.src = undefined` would
    // stringify to the literal path "/undefined" and 404. Surface the
    // existing error overlay instead of firing that dead request.
    if (!video.src && !episode.src) {
      showCardError(item, t("error.generic"));
      return;
    }
    if (!video.src) {
      video.src = episode.src;
      video.load();
    }

    // Keep the shareable URL in sync with the newly active episode.
    syncUrlToEpisode(seriesId, epNum);

    // One-shot "open" telemetry — same dedup pattern as the home feed's
    // activateItem(). Without this guard, EVERY transition from
    // inactive→active re-fires "open", including the natural back-and-
    // forth scrolling of a vertical feed (momentum-scroll overshoot,
    // user scrolling up to recheck the previous episode, etc.) — each
    // bounce back into an already-seen card counted as a brand-new
    // "open", which is why dashboard "opens" could run several times
    // higher than real "plays" for the same traffic.
    if (!item.dataset.openReported) {
      item.dataset.openReported = "1";
      reportStat(seriesId, epNum, "open");
    }

    // One-shot resume from the home-feed hand-off: `?t=<seconds>`.
    const pendingStart = Number(item.dataset.pendingStart) || 0;
    if (pendingStart > 0) {
      delete item.dataset.pendingStart;
      const seekOnce = () => {
        video.removeEventListener("loadedmetadata", seekOnce);
        try {
          const d = Number(video.duration) || 0;
          const safe = d > 0 ? Math.min(pendingStart, Math.max(0, d - 0.5)) : pendingStart;
          video.currentTime = safe;
        } catch (_) {}
      };
      if (video.readyState >= 1) seekOnce();
      else video.addEventListener("loadedmetadata", seekOnce);
    }

    // Pre-roll ad gate — same per-N-episodes rule as the home page.
    const Ads = window.BHAds;
    const shouldPreRoll =
      Ads && typeof Ads.notifyEpisodeOpen === "function"
        ? Ads.notifyEpisodeOpen(seriesId, epNum)
        : false;

    const startPlay = () => {
      if (!item.classList.contains("is-active")) return;
      const p = video.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => item.classList.add("is-paused"));
      }
    };

    if (shouldPreRoll && Ads && typeof Ads.playPreRoll === "function") {
      try { video.pause(); } catch (_) {}
      // iOS native <video> fullscreen (webkitEnterFullscreen fallback)
      // is an OS surface no page overlay can draw over — drop out of it
      // so the pre-roll is actually visible. (Element fullscreen on
      // #feed needs nothing here: ads.js mounts the overlay inside it.)
      if (video.webkitDisplayingFullscreen && typeof video.webkitExitFullscreen === "function") {
        try { video.webkitExitFullscreen(); } catch (_) {}
      }
      Ads.playPreRoll().finally(() => {
        if (
          item.classList.contains("is-active") &&
          video.dataset.epNum === String(epNum)
        ) {
          startPlay();
        }
      });
    } else {
      startPlay();
    }
  }

  function deactivateCard(item) {
    item.classList.remove("is-active");
    const video = item.querySelector(".feed-video");
    if (video) {
      try { video.pause(); } catch (_) {}
    }
  }

  /* ---------- Episode picker sheet ---------- */

  let epSheetEl = null;
  function openEpisodePicker(series, currentEp) {
    if (epSheetEl) epSheetEl.remove();
    epSheetEl = document.createElement("div");
    epSheetEl.className = "feed-ep-sheet";
    epSheetEl.innerHTML = `
      <div class="feed-ep-sheet-inner">
        <div class="feed-ep-sheet-head">
          <h3>${escapeHtml(i18n.pickLocalized(series, "title"))}</h3>
          <button class="feed-ep-sheet-close" type="button" aria-label="Tutup">×</button>
        </div>
        <div class="feed-ep-sheet-grid">
          ${(series.episodes || [])
            .map((e) => {
              const isActive = Number(e.ep) === Number(currentEp);
              return `<button class="feed-ep-cell ${
                isActive ? "active" : ""
              }" data-ep="${escapeAttr(String(e.ep))}">${escapeHtml(
                t("series.epShort", { n: e.ep })
              )}</button>`;
            })
            .join("")}
        </div>
      </div>
    `;
    document.body.appendChild(epSheetEl);
    requestAnimationFrame(() => epSheetEl.classList.add("open"));

    epSheetEl.addEventListener("click", (e) => {
      if (e.target === epSheetEl || e.target.closest(".feed-ep-sheet-close")) {
        closeEpisodePicker();
        return;
      }
      const cell = e.target.closest(".feed-ep-cell");
      if (!cell) return;
      const ep = Number(cell.dataset.ep);
      closeEpisodePicker();
      scrollFeedToEp(ep);
    });
  }
  function closeEpisodePicker() {
    if (!epSheetEl) return;
    const el = epSheetEl;
    epSheetEl = null;
    el.classList.remove("open");
    setTimeout(() => { try { el.remove(); } catch (_) {} }, 260);
  }
  function scrollFeedToEp(epNum) {
    const target = feedEl.querySelector(
      `.feed-item[data-ep-num="${CSS.escape(String(epNum))}"]`
    );
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  /* ---------- Toast ---------- */
  let toastEl;
  let toastTimer;
  function showToast(msg) {
    if (!toastEl) {
      toastEl = document.createElement("div");
      toastEl.className = "toast";
      document.body.appendChild(toastEl);
    }
    toastEl.textContent = msg;
    toastEl.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove("show"), 2200);
  }

  /* ---------- Helpers ---------- */
  function escapeHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }
  function escapeAttr(s) { return escapeHtml(s); }
  function cssEscape(s) {
    if (window.CSS && window.CSS.escape) return window.CSS.escape(s);
    return String(s).replace(/[^a-zA-Z0-9_-]/g, (c) => "\\" + c);
  }

  /* ---------- Init ---------- */

  function boot() {
    const seriesId = getRequestedId();
    const epNum = getRequestedEp();
    const startAt = getRequestedTime();
    const series =
      Catalog.findSeries(seriesId) || (window.VIDEOS || [])[0] || null;

    renderFeed(series, epNum, startAt);

    // Consume `?t=` so refreshes start clean (we've already stashed
    // the value in the card's dataset for activateCard to apply).
    stripTimeFromUrl();

    // Pause everything when tab goes to background; resume active card
    // when it comes back.
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        feedEl.querySelectorAll(".feed-video").forEach((v) => {
          try { v.pause(); } catch (_) {}
        });
      } else {
        const active = feedEl.querySelector(".feed-item.is-active .feed-video");
        if (active) {
          const p = active.play();
          if (p && typeof p.catch === "function") p.catch(() => {});
        }
      }
    });

    // Browser back/forward keeps the URL state in sync — but since we
    // use replaceState for every episode change we just need to react
    // to the user hitting back from outside the feed.
    window.addEventListener("popstate", () => {
      const ep = getRequestedEp();
      scrollFeedToEp(ep);
    });

    // Language switch → re-render whole feed, keeping current episode
    // and current playback time.
    if (window.I18N && typeof window.I18N.onChange === "function") {
      window.I18N.onChange(() => {
        const active = feedEl.querySelector(".feed-item.is-active");
        const curEp = active ? Number(active.dataset.epNum) : epNum;
        const vid = active && active.querySelector(".feed-video");
        const keepAt = vid ? Number(vid.currentTime) || 0 : 0;
        renderFeed(series, curEp, keepAt);
      });
    }
  }

  document.addEventListener("DOMContentLoaded", () => {
    // Fetch library + likes (best effort) before the first render — both
    // affect what gets drawn. `fetchPlayStats()` is NOT awaited: its data
    // isn't consumed by the card template (the `plays` value is computed
    // but currently unused), so blocking boot on it just adds a needless
    // round-trip before the video can start — let it resolve in the
    // background instead.
    Promise.all([fetchLibrary(), fetchLikes()]).then(boot);
    fetchPlayStats();
  });
})();
