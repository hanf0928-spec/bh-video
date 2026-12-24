/* =========================================================
   BH Video — Admin dashboard logic
   - Password-gated login (POST /api/admin/login).
   - Fetches /api/admin/overview and renders:
       • KPIs (today UV, total plays, ad clicks)
       • Daily UV bar chart (30 days)
       • Ads table (impressions / clicks / CTR per slot)
       • Videos table (plays per episode, join with videos.js
         so we can show human-readable series + ep titles)
   - Token stored in sessionStorage so a page refresh keeps the
     session without surviving tab/browser restart.
   ========================================================= */

(function () {
  "use strict";

  const TOKEN_KEY = "bhv.adminToken";

  // Only LIVE ad slots are rendered here. bottom/float were retired
  // (disabled in ads.js), so the backend no longer reports them either —
  // keeping labels for them would just leave dead rows in the table.
  const AD_SLOT_LABELS = {
    top: "首部广告栏 (Top Banner)",
    preroll: "插播广告视频 (Pre-roll)",
    preroll_cta: "插播广告按钮 (CTA)",
    splash: "首页弹窗广告 (Splash)",
  };

  const loginScreen = document.getElementById("loginScreen");
  const loginForm = document.getElementById("loginForm");
  const loginPassword = document.getElementById("loginPassword");
  const loginError = document.getElementById("loginError");
  const dashboard = document.getElementById("dashboard");
  const refreshBtn = document.getElementById("refreshBtn");
  const logoutBtn = document.getElementById("logoutBtn");
  const generatedAt = document.getElementById("generatedAt");
  const buildWarn = document.getElementById("buildWarn");

  const kpiUvToday = document.getElementById("kpiUvToday");
  const kpiUv30 = document.getElementById("kpiUv30");
  const kpiPlays = document.getElementById("kpiPlays");
  const kpiOpens = document.getElementById("kpiOpens");
  const kpiEnds = document.getElementById("kpiEnds");
  const kpiAdClicks = document.getElementById("kpiAdClicks");
  const kpiAdImpr = document.getElementById("kpiAdImpr");
  const kpiAdCtr = document.getElementById("kpiAdCtr");
  const kpiLikesTotal = document.getElementById("kpiLikesTotal");

  const uvChart = document.getElementById("uvChart");
  const trendAxis = document.getElementById("trendAxis");
  const trendSummary = document.getElementById("trendSummary");
  const trendHint = document.getElementById("trendHint");
  const trendDetailTbody = document.getElementById("trendDetailTbody");
  const trendDetailHint = document.getElementById("trendDetailHint");
  const adsTbody = document.getElementById("adsTbody");
  const videosTbody = document.getElementById("videosTbody");
  const videosHint = document.getElementById("videosHint");
  const likesTbody = document.getElementById("likesTbody");

  // ---- Library / upload tab elements ----
  const tabs = document.querySelectorAll(".admin-tab");
  const tabOverview = document.getElementById("tab-overview");
  const tabLibrary = document.getElementById("tab-library");
  const tabAds = document.getElementById("tab-ads");

  const uploadModeBtns = document.querySelectorAll(".upload-mode-btn");
  const uploadFormPane = document.getElementById("uploadForm");
  const uploadJsonPane = document.getElementById("uploadJson");
  const uploadFilePane = document.getElementById("uploadFile");

  const seriesForms = document.getElementById("seriesForms");
  const addSeriesBtn = document.getElementById("addSeriesBtn");
  const submitSeriesBtn = document.getElementById("submitSeriesBtn");
  const uploadStatus = document.getElementById("uploadStatus");

  const jsonInput = document.getElementById("jsonInput");
  const submitJsonBtn = document.getElementById("submitJsonBtn");
  const jsonStatus = document.getElementById("jsonStatus");

  const fileInput = document.getElementById("fileInput");
  const fileDrop = document.getElementById("fileDrop");
  const filePreview = document.getElementById("filePreview");
  const replaceMode = document.getElementById("replaceMode");
  const submitFileBtn = document.getElementById("submitFileBtn");
  const fileStatus = document.getElementById("fileStatus");

  const libraryTbody = document.getElementById("libraryTbody");
  const reloadLibraryBtn = document.getElementById("reloadLibraryBtn");

  const seriesFormTpl = document.getElementById("seriesFormTpl");
  const episodeRowTpl = document.getElementById("episodeRowTpl");

  // ---- COS import panel ----
  const uploadCosPane = document.getElementById("uploadCos");
  const cosPrefix = document.getElementById("cosPrefix");
  const cosTitle = document.getElementById("cosTitle");
  const cosId = document.getElementById("cosId");
  const cosCategory = document.getElementById("cosCategory");
  const cosAuthor = document.getElementById("cosAuthor");
  const cosDescription = document.getElementById("cosDescription");
  const cosPreviewBtn = document.getElementById("cosPreviewBtn");
  const cosImportBtn = document.getElementById("cosImportBtn");
  const cosStatus = document.getElementById("cosStatus");
  const cosPreview = document.getElementById("cosPreview");

  // ---- COS batch (parent folder) sub-panel ----
  const cosSubBtns = document.querySelectorAll(".upload-cos-sub-btn");
  const uploadCosSingle = document.getElementById("uploadCosSingle");
  const uploadCosBatch = document.getElementById("uploadCosBatch");
  const cosBatchPrefix = document.getElementById("cosBatchPrefix");
  const cosBatchCategory = document.getElementById("cosBatchCategory");
  const cosBatchAuthor = document.getElementById("cosBatchAuthor");
  const cosBatchPreviewBtn = document.getElementById("cosBatchPreviewBtn");
  const cosBatchImportBtn = document.getElementById("cosBatchImportBtn");
  const cosBatchStatus = document.getElementById("cosBatchStatus");
  const cosBatchPreview = document.getElementById("cosBatchPreview");

  // ---- COS credentials config panel ----
  const cosConfigState = document.getElementById("cosConfigState");
  const cosCfgSecretId = document.getElementById("cosCfgSecretId");
  const cosCfgSecretKey = document.getElementById("cosCfgSecretKey");
  const cosCfgRegion = document.getElementById("cosCfgRegion");
  const cosCfgBucket = document.getElementById("cosCfgBucket");
  const cosCfgUrlMode = document.getElementById("cosCfgUrlMode");
  const cosCfgScheme = document.getElementById("cosCfgScheme");
  const cosCfgTtl = document.getElementById("cosCfgTtl");
  const cosCfgCdnDomain = document.getElementById("cosCfgCdnDomain");
  const cosCfgSaveBtn = document.getElementById("cosCfgSaveBtn");
  const cosCfgReloadBtn = document.getElementById("cosCfgReloadBtn");
  const cosCfgStatus = document.getElementById("cosCfgStatus");

  // ---- Ads config panel (广告管理) ----
  // Slot-level fields (NOT the pool — see AD_POOL_FIELDS below). Keys
  // line up 1:1 with server.py's /api/ads/config slot dicts, minus
  // the `pool` array.
  const AD_FIELD_IDS = {
    topBanner: {
      enabled: "adTopEnabled", width: "adTopWidth", height: "adTopHeight",
      skipAfter: "adTopSkipAfter",
    },
    preRoll: {
      enabled: "adPrerollEnabled", skipAfter: "adPrerollSkipAfter",
      firstAfterEpisodes: "adPrerollFirstAfterEpisodes",
      everySeries: "adPrerollEverySeries", label: "adPrerollLabel",
    },
    splash: {
      enabled: "adSplashEnabled", skipAfter: "adSplashSkipAfter",
      duration: "adSplashDuration",
    },
  };
  // Fields each POOL ITEM carries, keyed to the <template>'s data-f
  // attributes (see admin.html #adPoolItemTopTpl / #adPoolItemPrerollTpl).
  const AD_POOL_FIELDS = {
    topBanner: ["type", "mediaUrl", "clickUrl", "alt"],
    preRoll: ["type", "mediaUrl", "clickUrl", "fallbackImage"],
    splash: ["type", "mediaUrl", "clickUrl"],
  };
  const AD_POOL_TEMPLATE_IDS = {
    topBanner: "adPoolItemTopTpl",
    preRoll: "adPoolItemPrerollTpl",
    splash: "adPoolItemSplashTpl",
  };
  const AD_POOL_LIST_IDS = {
    topBanner: "adTopPoolList",
    preRoll: "adPrerollPoolList",
    splash: "adSplashPoolList",
  };
  const adsCfgSaveBtn = document.getElementById("adsCfgSaveBtn");
  const adsCfgReloadBtn = document.getElementById("adsCfgReloadBtn");
  const adsCfgStatus = document.getElementById("adsCfgStatus");

  /* ---------- Token helpers ---------- */
  function getToken() {
    try {
      return sessionStorage.getItem(TOKEN_KEY) || "";
    } catch (_) {
      return "";
    }
  }
  function setToken(tok) {
    try {
      if (tok) sessionStorage.setItem(TOKEN_KEY, tok);
      else sessionStorage.removeItem(TOKEN_KEY);
    } catch (_) {}
  }

  /* ---------- Escape ---------- */
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatNumber(n) {
    const num = Number(n) || 0;
    return num.toLocaleString("zh-CN");
  }

  // Averages of small counts (10 visitors over 30 days = 0.3) must not be
  // rounded to "0" — that reads as "no traffic" next to 合计 10. Keep one
  // decimal until the value is large enough for integers to be honest.
  function formatAvg(sum, count) {
    if (!count) return "0";
    const avg = (Number(sum) || 0) / count;
    if (avg > 0 && avg < 10) {
      return avg.toFixed(1).replace(/\.0$/, "");
    }
    return formatNumber(Math.round(avg));
  }

  /* ---------- Login ---------- */
  function showLogin() {
    loginScreen.hidden = false;
    dashboard.hidden = true;
    loginPassword.value = "";
    loginError.hidden = true;
    setTimeout(() => loginPassword.focus(), 50);
  }

  function showDashboard() {
    loginScreen.hidden = true;
    dashboard.hidden = false;
  }

  loginForm.addEventListener("submit", function (e) {
    e.preventDefault();
    loginError.hidden = true;
    const password = loginPassword.value;
    fetch("/api/admin/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: password }),
    })
      .then(function (r) {
        if (r.status === 401) {
          throw new Error("密码错误");
        }
        if (!r.ok) throw new Error("登录失败 (" + r.status + ")");
        return r.json();
      })
      .then(function (data) {
        if (!data || !data.ok || !data.token) throw new Error("登录失败");
        setToken(data.token);
        showDashboard();
        loadOverview();
      })
      .catch(function (err) {
        loginError.textContent = (err && err.message) || "登录失败";
        loginError.hidden = false;
      });
  });

  logoutBtn.addEventListener("click", function () {
    setToken("");
    showLogin();
  });

  if (refreshBtn) {
    refreshBtn.addEventListener("click", function () {
      loadOverview();
    });
  }

  /* ---------- Tab switching ---------- */
  function activateTab(name) {
    tabs.forEach(function (t) {
      t.classList.toggle("active", t.getAttribute("data-tab") === name);
    });
    tabOverview.hidden = name !== "overview";
    tabLibrary.hidden = name !== "library";
    if (tabAds) tabAds.hidden = name !== "ads";
    if (name === "library") {
      loadLibrary();
      loadCosConfig();
    }
    if (name === "ads") {
      loadAdsConfig();
    }
  }
  tabs.forEach(function (t) {
    t.addEventListener("click", function () {
      activateTab(t.getAttribute("data-tab"));
    });
  });

  /* ---------- Upload mode switching ---------- */
  function activateUploadMode(mode) {
    uploadModeBtns.forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-mode") === mode);
    });
    uploadFormPane.hidden = mode !== "form";
    uploadJsonPane.hidden = mode !== "json";
    uploadFilePane.hidden = mode !== "file";
    if (uploadCosPane) uploadCosPane.hidden = mode !== "cos";
  }
  uploadModeBtns.forEach(function (b) {
    b.addEventListener("click", function () {
      activateUploadMode(b.getAttribute("data-mode"));
    });
  });

  /* ---------- Visual batch form ---------- */
  function addEpisodeRow(container) {
    const node = episodeRowTpl.content.firstElementChild.cloneNode(true);
    node.querySelector("[data-del-ep]").addEventListener("click", function () {
      node.remove();
    });
    container.appendChild(node);
  }

  function addSeriesForm() {
    const node = seriesFormTpl.content.firstElementChild.cloneNode(true);
    const idx = seriesForms.children.length + 1;
    node.querySelector(".series-form-title").textContent = "作品 " + idx;
    node.querySelector("[data-del-series]").addEventListener("click", function () {
      node.remove();
      // renumber
      Array.prototype.forEach.call(seriesForms.children, function (c, i) {
        const t = c.querySelector(".series-form-title");
        if (t) t.textContent = "作品 " + (i + 1);
      });
    });
    node.querySelector("[data-add-ep]").addEventListener("click", function () {
      addEpisodeRow(node.querySelector("[data-eps]"));
    });
    // seed with one episode
    addEpisodeRow(node.querySelector("[data-eps]"));
    seriesForms.appendChild(node);
  }

  addSeriesBtn.addEventListener("click", addSeriesForm);

  function collectSeries() {
    const out = [];
    Array.prototype.forEach.call(seriesForms.children, function (card) {
      const f = {};
      card.querySelectorAll("[data-f]").forEach(function (el) {
        f[el.getAttribute("data-f")] = el.value.trim();
      });
      const eps = [];
      card.querySelectorAll("[data-ep]").forEach(function (epRow) {
        const e = {};
        epRow.querySelectorAll("[data-f]").forEach(function (el) {
          e[el.getAttribute("data-f")] = el.value.trim();
        });
        if (e.src) eps.push(e);
      });
      if (f.id && eps.length) {
        f.episodes = eps;
        delete f.ep;
        out.push(f);
      }
    });
    return out;
  }

  submitSeriesBtn.addEventListener("click", function () {
    const series = collectSeries();
    if (!series.length) {
      uploadStatus.textContent = "请至少填写一部作品（含作品 ID 与至少一集视频地址）";
      uploadStatus.className = "upload-status err";
      return;
    }
    uploadStatus.textContent = "上传中…";
    uploadStatus.className = "upload-status";
    submitSeriesBtn.disabled = true;
    postImport({ series: series }, function (ok, msg) {
      submitSeriesBtn.disabled = false;
      uploadStatus.textContent = msg;
      uploadStatus.className = "upload-status " + (ok ? "ok" : "err");
      if (ok) {
        seriesForms.innerHTML = "";
        addSeriesForm();
        loadLibrary();
      }
    });
  });

  /* ---------- JSON paste ---------- */
  submitJsonBtn.addEventListener("click", function () {
    const text = jsonInput.value.trim();
    if (!text) {
      jsonStatus.textContent = "请粘贴 JSON";
      jsonStatus.className = "upload-status err";
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      jsonStatus.textContent = "JSON 解析失败：" + e.message;
      jsonStatus.className = "upload-status err";
      return;
    }
    let body = parsed;
    if (Array.isArray(parsed)) body = { series: parsed };
    else if (parsed && Array.isArray(parsed.series)) body = parsed;
    else if (parsed && parsed.id) body = { series: [parsed] };
    jsonStatus.textContent = "上传中…";
    jsonStatus.className = "upload-status";
    submitJsonBtn.disabled = true;
    postImport(body, function (ok, msg) {
      submitJsonBtn.disabled = false;
      jsonStatus.textContent = msg;
      jsonStatus.className = "upload-status " + (ok ? "ok" : "err");
      if (ok) loadLibrary();
    });
  });

  /* ---------- File upload ---------- */
  let pendingFiles = [];
  fileInput.addEventListener("change", function () {
    pendingFiles = Array.prototype.slice.call(fileInput.files || []);
    renderFilePreview();
  });

  if (fileDrop) {
    ["dragover", "dragenter"].forEach(function (ev) {
      fileDrop.addEventListener(ev, function (e) {
        e.preventDefault();
        fileDrop.classList.add("drag");
      });
    });
    ["dragleave", "drop"].forEach(function (ev) {
      fileDrop.addEventListener(ev, function (e) {
        e.preventDefault();
        fileDrop.classList.remove("drag");
      });
    });
    fileDrop.addEventListener("drop", function (e) {
      const files = (e.dataTransfer && e.dataTransfer.files) || [];
      pendingFiles = Array.prototype.slice.call(files).filter(function (f) {
        return /\.json$/i.test(f.name) || f.type === "application/json";
      });
      renderFilePreview();
    });
  }

  function renderFilePreview() {
    submitFileBtn.disabled = pendingFiles.length === 0;
    if (!pendingFiles.length) {
      filePreview.innerHTML = "";
      return;
    }
    filePreview.innerHTML = pendingFiles
      .map(function (f, i) {
        return (
          '<div class="upload-file-item">📄 ' +
          esc(f.name) +
          ' <span class="admin-muted">(' +
          (f.size || 0) +
          " bytes)</span></div>"
        );
      })
      .join("");
  }

  submitFileBtn.addEventListener("click", function () {
    if (!pendingFiles.length) return;
    const fd = new FormData();
    pendingFiles.forEach(function (f) {
      fd.append("file", f, f.name);
    });
    fd.append("mode", replaceMode.checked ? "replace" : "append");
    fileStatus.textContent = "上传中…";
    fileStatus.className = "upload-status";
    submitFileBtn.disabled = true;
    fetch("/api/import/file", {
      method: "POST",
      headers: { Authorization: "Bearer " + getToken() },
      body: fd,
    })
      .then(function (r) {
        return r.json().then(function (d) {
          return { ok: r.ok && d.ok, d: d };
        });
      })
      .then(function (res) {
        submitFileBtn.disabled = false;
        const msg = res.ok
          ? "成功导入 " + res.d.added + " 部作品"
          : "失败：" + (res.d.error || res.d.err || "未知错误");
        fileStatus.textContent = msg;
        fileStatus.className = "upload-status " + (res.ok ? "ok" : "err");
        if (res.ok) {
          pendingFiles = [];
          fileInput.value = "";
          renderFilePreview();
          loadLibrary();
        }
      })
      .catch(function (err) {
        submitFileBtn.disabled = false;
        fileStatus.textContent = "请求异常：" + (err && err.message);
        fileStatus.className = "upload-status err";
      });
  });

  /* ---------- Tencent COS import ---------- */
  function cosPayload() {
    return {
      prefix: (cosPrefix.value || "").trim(),
      title: (cosTitle.value || "").trim(),
      id: (cosId.value || "").trim(),
      category: (cosCategory.value || "").trim(),
      author: (cosAuthor.value || "").trim(),
      description: (cosDescription.value || "").trim(),
    };
  }

  function renderCosPreview(data) {
    if (!data || !data.series) {
      cosPreview.hidden = true;
      cosPreview.innerHTML = "";
      return;
    }
    const s = data.series;
    const m = data.meta || {};
    const eps = (s.episodes || [])
      .map(function (ep) {
        return (
          '<li><span class="cos-ep-num">EP' +
          ep.ep +
          "</span> " +
          esc(ep.title) +
          ' <span class="admin-muted">' +
          esc((ep.src || "").slice(0, 90)) +
          (ep.src && ep.src.length > 90 ? "…" : "") +
          "</span></li>"
        );
      })
      .join("");
    const cover = s.thumbnail
      ? '<img src="' + esc(s.thumbnail) + '" alt="封面" class="cos-cover" />'
      : '<div class="cos-cover cos-cover-empty">暂无封面图</div>';
    cosPreview.innerHTML =
      '<div class="cos-preview-head">' +
      cover +
      "<div>" +
      "<h3>" + esc(s.title) + "</h3>" +
      '<p class="admin-muted">作品 ID: ' + esc(s.id) +
      " · 共扫描 " + (m.scanned || 0) + " 个对象 · 识别 " + (m.video_count || eps.length) + " 集 · 封面: " +
      (m.cover_key ? esc(m.cover_key) : "<i>无</i>") +
      "</p></div></div>" +
      "<ul class=\"cos-ep-list\">" + eps + "</ul>";
    cosPreview.hidden = false;
  }

  function cosRequest(url, cb) {
    const body = cosPayload();
    if (!body.prefix) {
      cosStatus.textContent = "请填写 COS 对象路径";
      cosStatus.className = "upload-status err";
      return;
    }
    cosStatus.textContent = "处理中…";
    cosStatus.className = "upload-status";
    cosPreviewBtn.disabled = true;
    cosImportBtn.disabled = true;
    fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + getToken(),
      },
      body: JSON.stringify(body),
    })
      .then(function (r) {
        // Session on the server was wiped (service restart / 8h TTL).
        // Kick the user back to the login box so they can grab a fresh
        // token instead of staring at a confusing "unauthorized" line.
        if (r.status === 401) {
          setToken("");
          showLogin();
          cosStatus.textContent = "会话已过期，请重新登录";
          cosStatus.className = "upload-status err";
          cosPreviewBtn.disabled = false;
          cosImportBtn.disabled = false;
          return null;
        }
        return r.json().then(function (d) {
          return { ok: r.ok && d.ok, d: d };
        });
      })
      .then(function (res) {
        if (res === null) return;
        cosPreviewBtn.disabled = false;
        cosImportBtn.disabled = false;
        cb(res);
      })
      .catch(function (err) {
        cosPreviewBtn.disabled = false;
        cosImportBtn.disabled = false;
        cosStatus.textContent = "请求异常：" + (err && err.message);
        cosStatus.className = "upload-status err";
      });
  }

  if (cosPreviewBtn) {
    cosPreviewBtn.addEventListener("click", function () {
      cosRequest("/api/cos/preview", function (res) {
        if (!res.ok) {
          cosStatus.textContent = "预览失败：" + (res.d.error || "未知错误");
          cosStatus.className = "upload-status err";
          renderCosPreview(null);
          return;
        }
        const m = res.d.meta || {};
        cosStatus.textContent =
          "扫描完成：识别 " + (m.video_count || 0) + " 集，可直接导入";
        cosStatus.className = "upload-status ok";
        renderCosPreview(res.d);
      });
    });
  }

  if (cosImportBtn) {
    cosImportBtn.addEventListener("click", function () {
      cosRequest("/api/cos/import", function (res) {
        if (!res.ok) {
          cosStatus.textContent = "导入失败：" + (res.d.error || "未知错误");
          cosStatus.className = "upload-status err";
          return;
        }
        cosStatus.textContent =
          "导入成功：已上架作品《" +
          (res.d.series ? res.d.series.title : "") +
          "》，共 " +
          (res.d.series ? (res.d.series.episodes || []).length : 0) +
          " 集";
        cosStatus.className = "upload-status ok";
        renderCosPreview({ series: res.d.series, meta: res.d.meta });
        loadLibrary();
      });
    });
  }

  /* ---------- COS: parent-folder batch import ---------- */

  function activateCosSub(mode) {
    cosSubBtns.forEach(function (b) {
      b.classList.toggle("active", b.getAttribute("data-sub") === mode);
    });
    if (uploadCosSingle) uploadCosSingle.hidden = mode !== "single";
    if (uploadCosBatch) uploadCosBatch.hidden = mode !== "batch";
  }
  cosSubBtns.forEach(function (b) {
    b.addEventListener("click", function () {
      activateCosSub(b.getAttribute("data-sub"));
    });
  });

  function cosBatchPayload() {
    return {
      prefix: (cosBatchPrefix.value || "").trim(),
      category: (cosBatchCategory.value || "").trim(),
      author: (cosBatchAuthor.value || "").trim(),
    };
  }

  function renderCosBatchPreview(data) {
    if (!data || !Array.isArray(data.series) || !data.series.length) {
      cosBatchPreview.hidden = true;
      cosBatchPreview.innerHTML = "";
      return;
    }
    const m = data.meta || {};
    const failures = Array.isArray(data.failures) ? data.failures : [];
    const rows = data.series
      .map(function (s, i) {
        const cover = s.thumbnail
          ? '<img src="' + esc(s.thumbnail) + '" class="cos-batch-cover" alt="" />'
          : '<div class="cos-batch-cover cos-batch-cover--empty">无封面</div>';
        return (
          '<li class="cos-batch-row">' +
          cover +
          '<div class="cos-batch-meta">' +
          '<div class="cos-batch-title">' +
          (i + 1) +
          ". " +
          esc(s.title) +
          "</div>" +
          '<div class="admin-muted">ID: ' +
          esc(s.id) +
          " · 集数: " +
          (s.episode_count || 0) +
          " · 路径: " +
          esc(s.scan_prefix || "") +
          "</div>" +
          "</div>" +
          "</li>"
        );
      })
      .join("");

    const failBlock = failures.length
      ? '<div class="cos-batch-fail"><strong>⚠️ 跳过 ' +
        failures.length +
        " 个子文件夹：</strong><ul>" +
        failures
          .map(function (f) {
            return (
              "<li>" +
              esc(f.name || f.prefix) +
              " — <span class=\"admin-muted\">" +
              esc(f.error || "未知错误") +
              "</span></li>"
            );
          })
          .join("") +
        "</ul></div>"
      : "";

    cosBatchPreview.innerHTML =
      '<div class="cos-preview-head"><div>' +
      "<h3>🗂️ 父目录扫描结果</h3>" +
      '<p class="admin-muted">父路径: ' +
      esc(m.parent_prefix || "") +
      " · 子文件夹: " +
      (m.scanned_folders || 0) +
      " · 可导入作品: " +
      (m.built_series || data.series.length) +
      " · 跳过: " +
      (m.failed_folders || failures.length || 0) +
      "</p></div></div>" +
      '<ul class="cos-batch-list">' +
      rows +
      "</ul>" +
      failBlock;
    cosBatchPreview.hidden = false;
  }

  function cosBatchRequest(url, cb) {
    const body = cosBatchPayload();
    if (!body.prefix) {
      cosBatchStatus.textContent = "请填写父目录路径";
      cosBatchStatus.className = "upload-status err";
      return;
    }
    cosBatchStatus.textContent = "扫描中…（子文件夹较多时请耐心等待）";
    cosBatchStatus.className = "upload-status";
    cosBatchPreviewBtn.disabled = true;
    cosBatchImportBtn.disabled = true;
    fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + getToken(),
      },
      body: JSON.stringify(body),
    })
      .then(function (r) {
        if (r.status === 401) {
          setToken("");
          showLogin();
          cosBatchStatus.textContent = "会话已过期，请重新登录";
          cosBatchStatus.className = "upload-status err";
          cosBatchPreviewBtn.disabled = false;
          cosBatchImportBtn.disabled = false;
          return null;
        }
        return r.json().then(function (d) {
          return { ok: r.ok && d.ok, d: d };
        });
      })
      .then(function (res) {
        if (res === null) return;
        cosBatchPreviewBtn.disabled = false;
        cosBatchImportBtn.disabled = false;
        cb(res);
      })
      .catch(function (err) {
        cosBatchPreviewBtn.disabled = false;
        cosBatchImportBtn.disabled = false;
        cosBatchStatus.textContent = "请求异常：" + (err && err.message);
        cosBatchStatus.className = "upload-status err";
      });
  }

  if (cosBatchPreviewBtn) {
    cosBatchPreviewBtn.addEventListener("click", function () {
      cosBatchRequest("/api/cos/batch_preview", function (res) {
        if (!res.ok) {
          cosBatchStatus.textContent =
            "预览失败：" + (res.d.error || "未知错误");
          cosBatchStatus.className = "upload-status err";
          renderCosBatchPreview(null);
          return;
        }
        const m = res.d.meta || {};
        cosBatchStatus.textContent =
          "扫描完成：发现 " +
          (m.built_series || 0) +
          " 部作品" +
          (m.failed_folders ? "（跳过 " + m.failed_folders + " 个）" : "") +
          "，确认无误后点击“批量导入”";
        cosBatchStatus.className = "upload-status ok";
        renderCosBatchPreview(res.d);
      });
    });
  }

  if (cosBatchImportBtn) {
    cosBatchImportBtn.addEventListener("click", function () {
      if (
        !window.confirm(
          "将把父目录下每个子文件夹作为一部短剧批量导入，是否继续？"
        )
      ) {
        return;
      }
      cosBatchRequest("/api/cos/batch_import", function (res) {
        if (!res.ok) {
          cosBatchStatus.textContent =
            "导入失败：" + (res.d.error || "未知错误");
          cosBatchStatus.className = "upload-status err";
          return;
        }
        cosBatchStatus.textContent =
          "✅ 已批量导入 " +
          (res.d.added || 0) +
          " 部短剧" +
          (res.d.failures && res.d.failures.length
            ? "（跳过 " + res.d.failures.length + " 个无效文件夹）"
            : "");
        cosBatchStatus.className = "upload-status ok";
        renderCosBatchPreview({
          series: (res.d.series || []).map(function (s) {
            return {
              id: s.id,
              title: s.title,
              thumbnail: "",
              episode_count: s.episode_count,
              scan_prefix: "",
            };
          }),
          meta: res.d.meta,
          failures: res.d.failures,
        });
        loadLibrary();
      });
    });
  }

  /* ---------- Shared import caller ---------- */
  function postImport(body, cb) {
    fetch("/api/import", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + getToken(),
      },
      body: JSON.stringify(body),
    })
      .then(function (r) {
        return r.json().then(function (d) {
          return { ok: r.ok && d.ok, d: d };
        });
      })
      .then(function (res) {
        cb(
          res.ok,
          res.ok
            ? "成功导入 " + res.d.added + " 部作品"
            : "失败：" + (res.d.error || "未知错误")
        );
      })
      .catch(function (err) {
        cb(false, "请求异常：" + (err && err.message));
      });
  }

  /* ---------- COS credentials config ---------- */
  function loadCosConfig() {
    if (!cosCfgSaveBtn) return;
    cosConfigState.textContent = "加载中…";
    fetch("/api/admin/cos_config", {
      headers: { Authorization: "Bearer " + getToken() },
    })
      .then(function (r) {
        if (r.status === 401) {
          showLogin();
          throw new Error("登录已过期");
        }
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        const cfg = (data && data.config) || null;
        if (!cfg) {
          cosConfigState.textContent = "未配置";
          return;
        }
        cosCfgSecretId.value = cfg.secret_id || "";
        // Never pre-fill the real secret — leaving it blank means "keep
        // the saved one" on next submit (see server.py _save_cos_config).
        cosCfgSecretKey.value = "";
        cosCfgSecretKey.placeholder = cfg.has_secret_key
          ? "已设置 " + (cfg.secret_key_hint || "••••") + "（留空则保持不变）"
          : "留空则保持不变";
        cosCfgRegion.value = cfg.region || "ap-guangzhou";
        cosCfgBucket.value = cfg.bucket || "";
        cosCfgUrlMode.value = cfg.url_mode || "signed";
        cosCfgScheme.value = cfg.scheme || "https";
        cosCfgTtl.value = cfg.signed_url_ttl || 604800;
        cosCfgCdnDomain.value = cfg.cdn_domain || "";
        cosConfigState.textContent = cfg.configured ? "已配置" : "未配置（字段不完整）";
      })
      .catch(function (err) {
        if (err && err.message === "登录已过期") return;
        cosConfigState.textContent = "加载失败";
      });
  }

  if (cosCfgSaveBtn) {
    cosCfgSaveBtn.addEventListener("click", function () {
      cosCfgStatus.textContent = "";
      cosCfgStatus.className = "upload-status";
      const body = {
        secret_id: (cosCfgSecretId.value || "").trim(),
        secret_key: cosCfgSecretKey.value || "", // blank = keep existing
        region: (cosCfgRegion.value || "").trim(),
        bucket: (cosCfgBucket.value || "").trim(),
        url_mode: cosCfgUrlMode.value,
        scheme: cosCfgScheme.value,
        signed_url_ttl: Number(cosCfgTtl.value) || 604800,
        cdn_domain: (cosCfgCdnDomain.value || "").trim(),
      };
      cosCfgSaveBtn.disabled = true;
      fetch("/api/admin/cos_config", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + getToken(),
        },
        body: JSON.stringify(body),
      })
        .then(function (r) {
          return r.json().then(function (d) {
            return { ok: r.ok, d: d };
          });
        })
        .then(function (res) {
          cosCfgSaveBtn.disabled = false;
          if (!res.ok || !res.d || !res.d.ok) {
            cosCfgStatus.textContent =
              "保存失败：" + ((res.d && res.d.error) || "未知错误");
            cosCfgStatus.className = "upload-status err";
            return;
          }
          cosCfgStatus.textContent = "保存成功";
          cosCfgStatus.className = "upload-status ok";
          loadCosConfig();
        })
        .catch(function (err) {
          cosCfgSaveBtn.disabled = false;
          cosCfgStatus.textContent = "请求异常：" + (err && err.message);
          cosCfgStatus.className = "upload-status err";
        });
    });
  }

  if (cosCfgReloadBtn) {
    cosCfgReloadBtn.addEventListener("click", loadCosConfig);
  }

  /* ---------- Ads config (广告管理) ---------- */

  /** Fill the slot-level form fields (NOT the pool) from saved config. */
  function fillAdSlotForm(slotName, cfg) {
    const ids = AD_FIELD_IDS[slotName];
    if (!ids || !cfg) return;
    Object.keys(ids).forEach(function (field) {
      const el = document.getElementById(ids[field]);
      if (!el) return;
      const val = cfg[field];
      if (el.type === "checkbox") {
        el.checked = !!val;
      } else {
        el.value = val == null ? "" : val;
      }
    });
  }

  /** Read one slot's slot-level form fields back into a plain object
   *  (the pool is handled separately — see collectAdPool). */
  function readAdSlotForm(slotName) {
    const ids = AD_FIELD_IDS[slotName];
    const out = {};
    if (!ids) return out;
    Object.keys(ids).forEach(function (field) {
      const el = document.getElementById(ids[field]);
      if (!el) return;
      if (el.type === "checkbox") {
        out[field] = el.checked;
      } else if (el.type === "number") {
        out[field] = el.value === "" ? null : Number(el.value);
      } else {
        out[field] = el.value;
      }
    });
    return out;
  }

  /** Upload one file to COS via /api/admin/ads/upload and drop the
   *  returned URL straight into this pool-item row's mediaUrl field
   *  (and sync the type select to what the backend detected from the
   *  file extension). */
  function uploadAdFile(file, row) {
    const statusEl = row.querySelector("[data-upload-status]");
    const mediaUrlEl = row.querySelector('[data-f="mediaUrl"]');
    const typeEl = row.querySelector('[data-f="type"]');
    if (!file) return;
    if (statusEl) {
      statusEl.textContent = "上传中…";
      statusEl.className = "upload-status";
    }
    const fd = new FormData();
    fd.append("file", file, file.name);
    fetch("/api/admin/ads/upload", {
      method: "POST",
      headers: { Authorization: "Bearer " + getToken() },
      body: fd,
    })
      .then(function (r) {
        if (r.status === 401) {
          showLogin();
          throw new Error("登录已过期");
        }
        return r.json().then(function (d) {
          return { ok: r.ok, d: d };
        });
      })
      .then(function (res) {
        if (!res.ok || !res.d || !res.d.ok) {
          throw new Error((res.d && res.d.error) || "上传失败");
        }
        if (mediaUrlEl) mediaUrlEl.value = res.d.url;
        if (typeEl && res.d.type) typeEl.value = res.d.type;
        if (statusEl) {
          statusEl.textContent = "上传成功";
          statusEl.className = "upload-status ok";
        }
      })
      .catch(function (err) {
        if (err && err.message === "登录已过期") return;
        if (statusEl) {
          statusEl.textContent = "上传失败：" + (err && err.message);
          statusEl.className = "upload-status err";
        }
      });
  }

  /** Append one pool-item row (cloned from the slot's <template>) to
   *  its list container, optionally pre-filled from `item`. */
  function addAdPoolItem(slotName, item) {
    const tplId = AD_POOL_TEMPLATE_IDS[slotName];
    const listId = AD_POOL_LIST_IDS[slotName];
    const tpl = document.getElementById(tplId);
    const list = document.getElementById(listId);
    if (!tpl || !list) return;
    const frag = tpl.content.cloneNode(true);
    const row = frag.querySelector("[data-ad-item]");
    if (item && item.id) row.dataset.adId = item.id;
    (AD_POOL_FIELDS[slotName] || []).forEach(function (field) {
      const el = row.querySelector('[data-f="' + field + '"]');
      if (!el) return;
      const val = item ? item[field] : null;
      el.value = val == null ? "" : val;
    });
    const delBtn = row.querySelector("[data-del-ad-item]");
    if (delBtn) {
      delBtn.addEventListener("click", function () {
        row.remove();
        updateAdPoolEmpty(slotName);
      });
    }
    const uploadInput = row.querySelector("[data-f-upload]");
    if (uploadInput) {
      uploadInput.addEventListener("change", function () {
        const file = uploadInput.files && uploadInput.files[0];
        if (file) uploadAdFile(file, row);
        uploadInput.value = "";
      });
    }
    list.appendChild(row);
    updateAdPoolEmpty(slotName);
  }

  /** Show a prominent "add first creative" button while a slot's pool
   *  list is empty, so an empty pool is never just a blank area. */
  function updateAdPoolEmpty(slotName) {
    const list = document.getElementById(AD_POOL_LIST_IDS[slotName]);
    if (!list) return;
    const hasItems = !!list.querySelector("[data-ad-item]");
    let empty = list.querySelector("[data-ad-pool-empty]");
    if (hasItems) {
      if (empty) empty.remove();
      return;
    }
    if (empty) return;
    empty = document.createElement("button");
    empty.type = "button";
    empty.className = "ad-pool-empty";
    empty.setAttribute("data-ad-pool-empty", "");
    empty.textContent = "＋ 暂无素材，点击添加第一个素材（图片 / 视频）";
    empty.addEventListener("click", function () {
      addAdPoolItem(slotName, null);
    });
    list.appendChild(empty);
  }

  /** Clear + repopulate one slot's pool list from a saved pool array. */
  function renderAdPoolList(slotName, pool) {
    const listId = AD_POOL_LIST_IDS[slotName];
    const list = document.getElementById(listId);
    if (!list) return;
    list.innerHTML = "";
    (pool || []).forEach(function (item) {
      addAdPoolItem(slotName, item);
    });
    updateAdPoolEmpty(slotName);
  }

  /** Read one slot's pool rows back into an array of plain objects
   *  (carrying along each row's stored `id` so edits round-trip). */
  function collectAdPool(slotName) {
    const listId = AD_POOL_LIST_IDS[slotName];
    const list = document.getElementById(listId);
    if (!list) return [];
    return Array.from(list.querySelectorAll("[data-ad-item]")).map(function (row) {
      const out = { id: row.dataset.adId || "" };
      (AD_POOL_FIELDS[slotName] || []).forEach(function (field) {
        const el = row.querySelector('[data-f="' + field + '"]');
        out[field] = el ? el.value : "";
      });
      return out;
    });
  }

  document.querySelectorAll("[data-add-ad-item]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      addAdPoolItem(btn.getAttribute("data-add-ad-item"), null);
    });
  });

  function loadAdsConfig() {
    if (!adsCfgSaveBtn) return;
    adsCfgStatus.textContent = "加载中…";
    adsCfgStatus.className = "upload-status";
    fetch("/api/ads/config")
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        const cfg = (data && data.config) || null;
        if (!cfg) {
          adsCfgStatus.textContent = "加载失败";
          adsCfgStatus.className = "upload-status err";
          return;
        }
        Object.keys(AD_FIELD_IDS).forEach(function (slot) {
          fillAdSlotForm(slot, cfg[slot]);
          renderAdPoolList(slot, cfg[slot] && cfg[slot].pool);
        });
        adsCfgStatus.textContent = "";
      })
      .catch(function () {
        adsCfgStatus.textContent = "加载失败";
        adsCfgStatus.className = "upload-status err";
      });
  }

  if (adsCfgSaveBtn) {
    adsCfgSaveBtn.addEventListener("click", function () {
      adsCfgStatus.textContent = "";
      adsCfgStatus.className = "upload-status";
      const body = {};
      Object.keys(AD_FIELD_IDS).forEach(function (slot) {
        body[slot] = readAdSlotForm(slot);
        body[slot].pool = collectAdPool(slot);
      });
      adsCfgSaveBtn.disabled = true;
      fetch("/api/admin/ads_config", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + getToken(),
        },
        body: JSON.stringify(body),
      })
        .then(function (r) {
          if (r.status === 401) {
            showLogin();
            throw new Error("登录已过期");
          }
          return r.json().then(function (d) {
            return { ok: r.ok, d: d };
          });
        })
        .then(function (res) {
          adsCfgSaveBtn.disabled = false;
          if (!res.ok || !res.d || !res.d.ok) {
            adsCfgStatus.textContent =
              "保存失败：" + ((res.d && res.d.error) || "未知错误");
            adsCfgStatus.className = "upload-status err";
            return;
          }
          Object.keys(AD_FIELD_IDS).forEach(function (slot) {
            fillAdSlotForm(slot, res.d.config[slot]);
            renderAdPoolList(slot, res.d.config[slot] && res.d.config[slot].pool);
          });
          adsCfgStatus.textContent = "保存成功";
          adsCfgStatus.className = "upload-status ok";
        })
        .catch(function (err) {
          adsCfgSaveBtn.disabled = false;
          if (err && err.message === "登录已过期") return;
          adsCfgStatus.textContent = "请求异常：" + (err && err.message);
          adsCfgStatus.className = "upload-status err";
        });
    });
  }

  if (adsCfgReloadBtn) {
    adsCfgReloadBtn.addEventListener("click", loadAdsConfig);
  }

  /* ---------- Trend chart controls ---------- */
  document.querySelectorAll(".trend-btn").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const metric = btn.getAttribute("data-metric");
      const gran = btn.getAttribute("data-granularity");
      if (metric) {
        trendMetric = metric;
        document
          .querySelectorAll('.trend-btn[data-metric]')
          .forEach(function (b) {
            b.classList.toggle(
              "active",
              b.getAttribute("data-metric") === metric
            );
          });
      }
      if (gran) {
        trendGranularity =
          gran === "hour" || gran === "week" || gran === "month"
            ? gran
            : "day";
        document
          .querySelectorAll('.trend-btn[data-granularity]')
          .forEach(function (b) {
            b.classList.toggle(
              "active",
              b.getAttribute("data-granularity") === trendGranularity
            );
          });
        if (trendHint) {
          trendHint.textContent =
            trendGranularity === "hour"
              ? "按小时统计 · 近 24 小时，同一 IP 每天只记一次，计入当天首次访问的小时"
              : trendGranularity === "week"
              ? "近 7 天 · 同一 IP 一天内多次访问只记一次"
              : trendGranularity === "month"
              ? "按月统计 · UV 为当月每日去重人数之和"
              : "按天统计 · 同一 IP 一天内多次访问只记一次；小时图按首次访问时间分配";
        }
      }
      renderTrend();
    });
  });

  /* ---------- Library list ---------- */
  const libraryDupHint = document.getElementById("libraryDupHint");
  const libraryDupFilterBtn = document.getElementById("libraryDupFilterBtn");
  // Full catalog from the last successful load, kept around so the
  // "仅看重复标题" toggle can re-render client-side without refetching.
  let libraryFullList = [];
  let libraryShowDupOnly = false;

  function renderLibraryRows(list) {
    if (!list.length) {
      libraryTbody.innerHTML =
        '<tr class="empty-row"><td colspan="6">' +
        (libraryShowDupOnly ? "没有发现重复标题" : "暂无作品，请在上方批量上传") +
        "</td></tr>";
      return;
    }

    // Count how many entries share each (trimmed) title, so rows whose
    // title collides with another row — the exact symptom behind
    // "播放排行里同一部剧出现好几次" — can be flagged right here instead
    // of requiring a manual scroll-and-compare through a long table.
    const titleCounts = {};
    libraryFullList.forEach(function (s) {
      const t = (s.title || "").trim();
      titleCounts[t] = (titleCounts[t] || 0) + 1;
    });

    libraryTbody.innerHTML = list
      .map(function (s, i) {
        // The catalog endpoint only ships the first episode (perf),
        // so prefer the authoritative `episode_count` field.
        const epCount = Number(s.episode_count) || (s.episodes || []).length;
        const safeId = esc(s.id);
        const titleTrim = (s.title || "").trim();
        const isDup = (titleCounts[titleTrim] || 0) > 1;
        return (
          '<tr class="' + (isDup ? "dup-title-row" : "") + '">' +
          "<td>" +
          (i + 1) +
          "</td>" +
          "<td>" +
          safeId +
          "</td>" +
          "<td>" +
          esc(s.title) +
          (isDup
            ? ' <span class="dup-title-badge" title="标题与其他 ' +
              (titleCounts[titleTrim] - 1) +
              ' 条记录重复">⚠️ 重复×' +
              titleCounts[titleTrim] +
              "</span>"
            : "") +
          "</td>" +
          "<td>" +
          esc(s.category) +
          "</td>" +
          '<td class="num">' +
          epCount +
          "</td>" +
          '<td class="row-actions">' +
          '<a class="btn-link" target="_blank" href="player.html?id=' +
          encodeURIComponent(s.id) +
          '">查看</a>' +
          ' <button type="button" class="btn-link btn-link-danger" data-del-series-id="' +
          safeId +
          '" data-del-series-title="' +
          esc(s.title) +
          '">🗑️ 删除</button>' +
          "</td>" +
          "</tr>"
        );
      })
      .join("");

    // Bind row-level delete handlers after render.
    libraryTbody
      .querySelectorAll("button[data-del-series-id]")
      .forEach(function (btn) {
        btn.addEventListener("click", function () {
          const id = btn.getAttribute("data-del-series-id");
          const title = btn.getAttribute("data-del-series-title") || id;
          deleteSeries(id, title);
        });
      });
  }

  function updateLibraryDupHint() {
    if (!libraryDupHint || !libraryDupFilterBtn) return;
    const titleCounts = {};
    libraryFullList.forEach(function (s) {
      const t = (s.title || "").trim();
      titleCounts[t] = (titleCounts[t] || 0) + 1;
    });
    const dupTitles = Object.keys(titleCounts).filter(function (t) {
      return t && titleCounts[t] > 1;
    });
    const dupCount = dupTitles.reduce(function (sum, t) {
      return sum + titleCounts[t];
    }, 0);
    if (dupTitles.length) {
      libraryDupHint.textContent =
        "⚠️ 发现 " + dupTitles.length + " 组重复标题，共 " + dupCount + " 条记录";
      libraryDupHint.classList.add("admin-warn");
      libraryDupFilterBtn.hidden = false;
    } else {
      libraryDupHint.textContent = "";
      libraryDupHint.classList.remove("admin-warn");
      libraryDupFilterBtn.hidden = true;
      libraryShowDupOnly = false;
      libraryDupFilterBtn.textContent = "⚠️ 仅看重复标题";
    }
  }

  function applyLibraryFilter() {
    if (!libraryShowDupOnly) {
      renderLibraryRows(libraryFullList);
      return;
    }
    const titleCounts = {};
    libraryFullList.forEach(function (s) {
      const t = (s.title || "").trim();
      titleCounts[t] = (titleCounts[t] || 0) + 1;
    });
    renderLibraryRows(
      libraryFullList.filter(function (s) {
        return (titleCounts[(s.title || "").trim()] || 0) > 1;
      })
    );
  }

  if (libraryDupFilterBtn) {
    libraryDupFilterBtn.addEventListener("click", function () {
      libraryShowDupOnly = !libraryShowDupOnly;
      libraryDupFilterBtn.textContent = libraryShowDupOnly
        ? "显示全部作品"
        : "⚠️ 仅看重复标题";
      applyLibraryFilter();
    });
  }

  function loadLibrary() {
    if (tabLibrary.hidden) return;
    // The admin library table only needs id / title / category / episode
    // count, so hit the lightweight catalog endpoint — this skips the
    // potentially-megabytes-sized signed URLs that /api/library ships.
    fetch("/api/library/catalog")
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        libraryFullList = (data && data.imported) || [];
        libraryShowDupOnly = false;
        if (libraryDupFilterBtn) libraryDupFilterBtn.textContent = "⚠️ 仅看重复标题";
        updateLibraryDupHint();
        renderLibraryRows(libraryFullList);
      })
      .catch(function () {});
  }
  reloadLibraryBtn.addEventListener("click", loadLibrary);

  function deleteSeries(id, title) {
    if (!id) return;
    if (!window.confirm('确认删除作品《' + title + '》？此操作不可恢复。')) {
      return;
    }
    fetch("/api/library/" + encodeURIComponent(id), {
      method: "DELETE",
      headers: { Authorization: "Bearer " + getToken() },
    })
      .then(function (r) {
        return r.json().then(function (d) {
          return { ok: r.ok && d.ok, d: d, status: r.status };
        });
      })
      .then(function (res) {
        if (!res.ok) {
          window.alert(
            "删除失败：" + ((res.d && res.d.error) || "HTTP " + res.status)
          );
          return;
        }
        loadLibrary();
      })
      .catch(function (err) {
        window.alert("请求异常：" + (err && err.message));
      });
  }

  const clearLibraryBtn = document.getElementById("clearLibraryBtn");
  if (clearLibraryBtn) {
    clearLibraryBtn.addEventListener("click", function () {
      if (
        !window.confirm(
          "⚠️ 此操作会清空全部已上传作品，且不可恢复。\n\n确定要继续吗？"
        )
      ) {
        return;
      }
      if (
        !window.confirm(
          "最后一次确认：真的要清空全部作品吗？"
        )
      ) {
        return;
      }
      fetch("/api/library?confirm=yes", {
        method: "DELETE",
        headers: { Authorization: "Bearer " + getToken() },
      })
        .then(function (r) {
          return r.json().then(function (d) {
            return { ok: r.ok && d.ok, d: d, status: r.status };
          });
        })
        .then(function (res) {
          if (!res.ok) {
            window.alert(
              "清空失败：" +
                ((res.d && res.d.error) || "HTTP " + res.status)
            );
            return;
          }
          window.alert("已清空 " + (res.d.removed || 0) + " 部作品");
          loadLibrary();
        })
        .catch(function (err) {
          window.alert("请求异常：" + (err && err.message));
        });
    });
  }

  /* ---------- Load dashboard data ---------- */
  function loadOverview() {
    const token = getToken();
    if (!token) {
      showLogin();
      return;
    }
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = "加载中…";
    }

    fetch("/api/admin/overview?token=" + encodeURIComponent(token), {
      headers: { Authorization: "Bearer " + token },
    })
      .then(function (r) {
        if (r.status === 401) {
          setToken("");
          showLogin();
          throw new Error("会话已过期，请重新登录");
        }
        if (!r.ok) throw new Error("请求失败 (" + r.status + ")");
        return r.json();
      })
      .then(function (data) {
        if (!data || !data.ok) throw new Error("返回数据异常");
        renderAll(data);
      })
      .catch(function (err) {
        console.error("[admin] load failed", err);
      })
      .then(function () {
        if (refreshBtn) {
          refreshBtn.disabled = false;
          refreshBtn.textContent = "刷新";
        }
      });
  }

  /* ---------- Render ---------- */

  // The backend must be at least as new as this page. If it isn't, the
  // UV totals silently fall back to bucket sums and the day/hour views
  // look like they disagree — so say it out loud instead.
  const EXPECTED_API_BUILD = "2026-12-15-episode-7d-window";

  function checkBuild(data) {
    if (!buildWarn) return;
    const got = data.api_build || "";
    if (got === EXPECTED_API_BUILD) {
      buildWarn.hidden = true;
      buildWarn.textContent = "";
      return;
    }
    buildWarn.hidden = false;
    buildWarn.textContent = got
      ? "后端版本（" + got + "）与页面版本（" + EXPECTED_API_BUILD +
        "）不一致，UV 合计可能仍是各桶直接相加。请重启服务并清理缓存后再看。"
      : "后端没有返回版本号，说明服务器还在跑旧代码。UV 合计此时是各桶相加，" +
        "与按天/按小时首个柱子对应的不是同一口径。请部署最新代码并重启服务。";
  }

  function renderAll(data) {
    generatedAt.textContent = "数据生成于 " + (data.generated_at || "-");
    checkBuild(data);

    const visits = data.visits || {};
    trendData = {
      hourly: Array.isArray(visits.hourly) ? visits.hourly : [],
      daily: Array.isArray(visits.daily) ? visits.daily : [],
      monthly: Array.isArray(visits.monthly) ? visits.monthly : [],
    };
    uvUnique =
      visits.uv_unique && typeof visits.uv_unique === "object"
        ? visits.uv_unique
        : {};

    renderKpis(data);
    renderTrend();
    renderAdsTable(data.ads && data.ads.slots);
    renderVideosTable(data.videos && data.videos.episodes, data.videos || {});
    renderLikesTable(data.likes && data.likes.ranking);
  }

  function renderKpis(data) {
    const visits = data.visits || {};
    const videos = (data.videos && data.videos.totals) || {};
    const adsTot = (data.ads && data.ads.totals) || {};
    const likes = data.likes || {};

    kpiUvToday.textContent = formatNumber(visits.today || 0);
    // 30-day UV must be deduplicated: summing per-day buckets counts the
    // same person once per visit day. uv_unique.last_30d unions the IP
    // hashes, so it agrees with the trend chart's 合计.
    var uvUnique = visits.uv_unique || {};
    kpiUv30.textContent = formatNumber(
      typeof uvUnique.last_30d === "number" ? uvUnique.last_30d : visits.total_30d || 0
    );

    kpiPlays.textContent = formatNumber(videos.plays || 0);
    kpiOpens.textContent = formatNumber(videos.opens || 0);
    kpiEnds.textContent = formatNumber(videos.ends || 0);

    kpiAdClicks.textContent = formatNumber(adsTot.clicks || 0);
    kpiAdImpr.textContent = formatNumber(adsTot.impressions || 0);
    kpiAdCtr.textContent = (adsTot.ctr || 0).toFixed(2) + "%";

    if (kpiLikesTotal) {
      kpiLikesTotal.textContent = formatNumber(likes.total || 0);
    }
  }

  /** Render the "爱心排行榜" table. ranking = sorted desc on backend. */
  function renderLikesTable(ranking) {
    if (!likesTbody) return;
    const list = Array.isArray(ranking) ? ranking : [];
    if (!list.length) {
      likesTbody.innerHTML =
        '<tr class="empty-row"><td colspan="3">暂无爱心数据</td></tr>';
      return;
    }
    likesTbody.innerHTML = list
      .map(function (row, i) {
        return (
          "<tr>" +
          "<td>" + (i + 1) + "</td>" +
          "<td>" + esc(row.title || row.id || "-") + "</td>" +
          '<td class="num"><strong>' +
          formatNumber(row.count || 0) +
          "</strong></td>" +
          "</tr>"
        );
      })
      .join("");
  }

  function renderUvChart(series) {
    if (!Array.isArray(series) || !series.length) {
      uvChart.innerHTML = '<div class="admin-muted">暂无访问数据</div>';
      return;
    }
    const max = Math.max.apply(
      null,
      series.map(function (p) {
        return p.uv || 0;
      })
    );
    const safeMax = max > 0 ? max : 1;
    uvChart.innerHTML = series
      .map(function (p) {
        const pct = Math.round(((p.uv || 0) / safeMax) * 100);
        const h = p.uv > 0 ? Math.max(pct, 4) : 0;
        return (
          '<div class="uv-bar" data-uv="' +
          esc(p.uv) +
          '" style="height:' +
          h +
          '%">' +
          '<span class="uv-tip">' +
          esc(p.date) +
          "：" +
          esc(formatNumber(p.uv)) +
          " 人</span>" +
          "</div>"
        );
      })
      .join("");
  }

  /* ---------- Trend chart (metric × granularity) ---------- */

  const TREND_METRICS = {
    uv: { label: "活跃用户 UV", unit: "人" },
    plays: { label: "视频播放", unit: "次" },
    ad_clicks: { label: "广告点击", unit: "次" },
    likes: { label: "爱心数", unit: "个" },
  };

  let trendMetric = "uv";
  let trendGranularity = "day";
  let trendData = { hourly: [], daily: [], monthly: [] };
  // Deduplicated UV per window, straight from the backend. Bucket sums
  // are "visitor-days"/"visitor-hours"; these are actual people.
  let uvUnique = {};

  function trendRows() {
    if (trendGranularity === "hour") {
      return Array.isArray(trendData.hourly) ? trendData.hourly : [];
    }
    if (trendGranularity === "month") {
      return Array.isArray(trendData.monthly) ? trendData.monthly : [];
    }
    const daily = Array.isArray(trendData.daily) ? trendData.daily : [];
    // "近 7 天" is just the tail of the same daily series the day view
    // uses — no separate backend window, so it can never disagree with
    // the day chart the way two independently-computed windows could.
    return trendGranularity === "week" ? daily.slice(-7) : daily;
  }

  // Each granularity stores its x-axis value under a different key.
  // Deduplicated UV for the currently selected window ("day" → last 30
  // days, "hour" → last 24 hours, "month" → last 12 months). Undefined
  // when the backend is too old to send it.
  function dedupUvForWindow() {
    if (!uvUnique || typeof uvUnique !== "object") return undefined;
    const k =
      trendGranularity === "hour"
        ? uvUnique.window_hour
        : trendGranularity === "week"
        ? uvUnique.window_week
        : trendGranularity === "month"
        ? uvUnique.window_month
        : uvUnique.window_day;
    return typeof k === "number" ? k : undefined;
  }

  function trendLabel(row) {
    return row.label || row.date || row.month || row.hour || "";
  }

  function renderTrend() {
    if (!uvChart) return;
    const rows = trendRows();
    const meta = TREND_METRICS[trendMetric] || TREND_METRICS.uv;

    if (!rows.length) {
      uvChart.innerHTML = '<div class="admin-muted">暂无趋势数据</div>';
      if (trendAxis) trendAxis.innerHTML = "";
      if (trendSummary) trendSummary.textContent = "";
      renderTrendDetail();
      return;
    }

    const key = function (r) {
      return Number(r[trendMetric]) || 0;
    };
    const values = rows.map(key);
    const max = Math.max.apply(null, values);
    const total = values.reduce(function (a, b) {
      return a + b;
    }, 0);

    uvChart.innerHTML = rows
      .map(function (r) {
        const v = key(r);
        const pct = max > 0 ? Math.round((v / max) * 100) : 0;
        const h = v > 0 ? Math.max(pct, 4) : 0;
        const label = trendLabel(r);
        return (
          '<div class="uv-bar" data-v="' +
          esc(v) +
          '" style="height:' +
          h +
          '%">' +
          '<span class="uv-tip">' +
          esc(label) +
          "：" +
          esc(formatNumber(v)) +
          " " +
          esc(meta.unit) +
          "</span>" +
          "</div>"
        );
      })
      .join("");

    // Bar count varies (24 hours / 30 days / 12 months) → column
    // template follows.
    uvChart.style.gridTemplateColumns =
      "repeat(" + rows.length + ", minmax(0, 1fr))";

    // x-axis ticks: first / middle / last, so long series stay readable.
    if (trendAxis) {
      const first = trendLabel(rows[0]);
      const last = trendLabel(rows[rows.length - 1]);
      const mid =
        rows.length > 2 ? trendLabel(rows[Math.floor(rows.length / 2)]) : "";
      trendAxis.innerHTML = mid
        ? "<span>" + esc(first) + "</span><span>" + esc(mid) + "</span><span>" + esc(last) + "</span>"
        : "<span>" + esc(first) + "</span><span></span><span>" + esc(last) + "</span>";
    }

    if (trendSummary) {
      const avgLabel =
        trendGranularity === "hour"
          ? "时均"
          : trendGranularity === "month"
          ? "月均"
          : "日均";
      // "week" is still a daily series (see trendRows()), so it shares
      // the 日均 label with "day" — only the window text below differs.
      // For UV the plain array sum is a bucket sum (visitor-days or
      // visitor-hours), not a head count. Show the deduplicated number
      // when the backend has it, and keep the bucket sum as a footnote
      // so the two can never look like a contradiction again.
      let totalText = formatNumber(total) + " " + meta.unit;
      let footnote = "";
      let basis = total;
      if (trendMetric === "uv") {
        const uniq = dedupUvForWindow();
        if (typeof uniq === "number") {
          basis = uniq;
          totalText = formatNumber(uniq) + " " + meta.unit;
          footnote =
            '<span class="trend-sum-item trend-sum-note">' +
            esc(
              avgLabel === "时均"
                ? "各小时相加"
                : avgLabel === "月均"
                ? "各月相加"
                : "各天相加"
            ) +
            "：" +
            esc(formatNumber(total)) +
            " " +
            esc(meta.unit) +
            "（含重复访客）</span>";
        }
      }
      // The window is part of the label, not just the axis: "合计" over
      // 30 days and "合计" over 24 hours are different questions, and
      // showing both as a bare "合计" reads like a contradiction.
      const windowLabel =
        trendGranularity === "hour"
          ? "近 24 小时合计"
          : trendGranularity === "week"
          ? "近 7 天合计"
          : trendGranularity === "month"
          ? "近 12 个月合计"
          : "近 30 天合计";
      trendSummary.innerHTML =
        '<span class="trend-sum-item">当前指标：<b>' +
        esc(meta.label) +
        "</b></span>" +
        '<span class="trend-sum-item">' +
        esc(windowLabel) +
        "：<b>" +
        esc(totalText) +
        "</b></span>" +
        '<span class="trend-sum-item">' +
        esc(avgLabel) +
        "：<b>" +
        esc(formatAvg(basis, rows.length)) +
        " " +
        esc(meta.unit) +
        "</b></span>" +
        '<span class="trend-sum-item">峰值：<b>' +
        esc(formatNumber(max)) +
        " " +
        esc(meta.unit) +
        "</b></span>" +
        footnote;
    }

    renderTrendDetail();
  }

  function renderTrendDetail() {
    if (!trendDetailTbody) return;
    const rows = trendRows();
    if (!rows.length) {
      trendDetailTbody.innerHTML =
        '<tr class="empty-row"><td colspan="4">暂无数据</td></tr>';
      return;
    }
    if (trendDetailHint) {
      // "week" renders the same unit ("天") as "day" — only the row
      // count differs, and that's already baked into rows.length.
      trendDetailHint.textContent =
        trendGranularity === "hour"
          ? "近 " + rows.length + " 小时"
          : trendGranularity === "month"
          ? "近 " + rows.length + " 个月"
          : "近 " + rows.length + " 天";
    }

    const items = [
      { key: "uv", label: "活跃用户 UV", unit: "人" },
      { key: "plays", label: "视频播放", unit: "次" },
      { key: "opens", label: "视频打开", unit: "次" },
      { key: "ends", label: "看完次数", unit: "次" },
      { key: "ad_impressions", label: "广告曝光", unit: "次" },
      { key: "ad_clicks", label: "广告点击", unit: "次" },
      { key: "likes", label: "爱心数", unit: "个" },
    ];

    trendDetailTbody.innerHTML = items
      .map(function (it) {
        const vals = rows.map(function (r) {
          return Number(r[it.key]) || 0;
        });
        let total = vals.reduce(function (a, b) {
          return a + b;
        }, 0);
        // Same rule as the chart summary: UV is a head count, so the
        // 合计 column must be deduplicated rather than a bucket sum.
        let foot = "";
        if (it.key === "uv") {
          const uniq = dedupUvForWindow();
          if (typeof uniq === "number") {
            foot = "（去重，各桶相加 " + formatNumber(total) + "）";
            total = uniq;
          }
        }
        const peak = Math.max.apply(null, vals);
        return (
          "<tr><td>" +
          esc(it.label) +
          '</td><td class="num">' +
          esc(formatNumber(total)) +
          (foot ? '<span class="trend-sum-note">' + esc(foot) + "</span>" : "") +
          '</td><td class="num">' +
          esc(formatAvg(total, vals.length)) +
          '</td><td class="num">' +
          esc(formatNumber(peak)) +
          "</td></tr>"
        );
      })
      .join("");
  }

  /* ---------- Ads table ---------- */

  function renderAdsTable(slots) {
    if (!slots || typeof slots !== "object") {
      adsTbody.innerHTML =
        '<tr class="empty-row"><td colspan="4">暂无广告数据</td></tr>';
      return;
    }
    const rows = Object.keys(slots).map(function (slot) {
      const row = slots[slot] || {};
      const label = AD_SLOT_LABELS[slot] || slot;
      return (
        "<tr>" +
        '<td><span class="slot-tag">' +
        esc(slot) +
        "</span> " +
        esc(label) +
        "</td>" +
        '<td class="num">' +
        formatNumber(row.impressions) +
        "</td>" +
        '<td class="num">' +
        formatNumber(row.clicks) +
        "</td>" +
        '<td class="num">' +
        (Number(row.ctr) || 0).toFixed(2) +
        "%</td>" +
        "</tr>"
      );
    });
    adsTbody.innerHTML =
      rows.join("") ||
      '<tr class="empty-row"><td colspan="4">暂无广告数据</td></tr>';
  }

  // Leaderboard length. The backend already trims to the top N by the
  // 7-day play window; slicing again keeps the table at 20 rows even
  // when an older backend still returns the full map.
  const TOP_EPISODES = 20;
  // Days in the ranking window. The backend reports its own value in
  // `meta.window_days`; this is only the fallback for an older backend
  // build that predates the windowed leaderboard.
  const DEFAULT_WINDOW_DAYS = 7;

  function renderVideosTable(episodeMap, meta) {
    const windowDays =
      meta && typeof meta.window_days === "number"
        ? meta.window_days
        : DEFAULT_WINDOW_DAYS;
    if (videosHint) {
      const total = meta && typeof meta.episodes_total === "number"
        ? meta.episodes_total
        : null;
      videosHint.textContent =
        "按最近 " + windowDays + " 天真实播放次数 (plays) 从高到低 · 仅显示前 " +
        TOP_EPISODES + " 条" +
        (total && total > TOP_EPISODES
          ? "（共 " + formatNumber(total) + " 条有记录）"
          : "");
    }
    if (!episodeMap || typeof episodeMap !== "object") {
      videosTbody.innerHTML =
        '<tr class="empty-row"><td colspan="8">暂无视频播放数据</td></tr>';
      return;
    }

    // Join episode stats with videos.js so we can display human
    // titles. Fall back to the raw id when the series is not in the
    // built-in catalog (e.g. imported after the admin page loaded).
    const Catalog = window.VideoCatalog;
    const seriesMap = {};
    (window.VIDEOS || []).forEach(function (s) {
      seriesMap[s.id] = s;
    });

    const rows = Object.keys(episodeMap)
      .map(function (key) {
        const entry = episodeMap[key] || {};
        // Key may be "<seriesId>:ep<n>" or legacy "<id>".
        const m = /^(.*):ep(\d+)$/.exec(key);
        let seriesId = key;
        let epNum = "";
        if (m) {
          seriesId = m[1];
          epNum = m[2];
        }
        const series = seriesMap[seriesId];
        const seriesTitle = series ? series.title : seriesId;
        const episode =
          series && Catalog ? Catalog.findEpisode(series, Number(epNum)) : null;
        const epTitle = episode ? episode.title : epNum ? "第" + epNum + "集" : "";

        const opens = Number(entry.opens) || 0;
        const plays = Number(entry.plays) || 0;
        const ends = Number(entry.ends) || 0;
        const playsWindow = Number(entry.plays_window) || 0;
        const finishRate = plays > 0 ? (ends / plays) * 100 : 0;
        return {
          seriesTitle: seriesTitle,
          epTitle: epTitle,
          opens: opens,
          plays: plays,
          ends: ends,
          playsWindow: playsWindow,
          finishRate: finishRate,
        };
      })
      .sort(function (a, b) {
        // Rank by the windowed plays; lifetime plays only breaks ties
        // (matches the backend's ordering).
        if (b.playsWindow !== a.playsWindow) return b.playsWindow - a.playsWindow;
        return b.plays - a.plays;
      })
      .slice(0, TOP_EPISODES);

    if (!rows.length) {
      videosTbody.innerHTML =
        '<tr class="empty-row"><td colspan="8">暂无视频播放数据</td></tr>';
      return;
    }

    videosTbody.innerHTML = rows
      .map(function (r, i) {
        return (
          "<tr>" +
          "<td>" +
          (i + 1) +
          "</td>" +
          "<td>" +
          esc(r.seriesTitle) +
          "</td>" +
          "<td>" +
          esc(r.epTitle) +
          "</td>" +
          '<td class="num"><strong>' +
          formatNumber(r.playsWindow) +
          "</strong></td>" +
          '<td class="num">' +
          formatNumber(r.opens) +
          "</td>" +
          '<td class="num">' +
          formatNumber(r.plays) +
          "</td>" +
          '<td class="num">' +
          formatNumber(r.ends) +
          "</td>" +
          '<td class="num">' +
          r.finishRate.toFixed(1) +
          "%</td>" +
          "</tr>"
        );
      })
      .join("");
  }

  /* ---------- Boot ---------- */
  document.addEventListener("DOMContentLoaded", function () {
    // Also load the imported library so the videos table can show
    // human-readable titles for user-imported series. We use the
    // lightweight catalog variant: the admin page only needs series
    // metadata (titles, episode counts), not full signed URLs.
    fetch("/api/library/catalog")
      .then(function (r) {
        return r.ok ? r.json() : null;
      })
      .then(function (data) {
        if (
          data &&
          Array.isArray(data.imported) &&
          window.VideoCatalog &&
          window.VideoCatalog.mergeImported
        ) {
          window.VideoCatalog.mergeImported(data.imported);
        }
      })
      .catch(function () {})
      .then(function () {
        if (getToken()) {
          showDashboard();
          loadOverview();
          // Seed the upload form with one blank series.
          addSeriesForm();
        } else {
          showLogin();
        }
      });
  });
})();
