(() => {
  "use strict";

  const state = {
    authenticated: false,
    username: "",
    demo: false,
    filter: "mine",
    filterChosenByUser: false,
    search: "",
    autoRefresh: true,
    refreshTimer: null,
    overview: null,
    busyUnits: new Set(),
    activeLogUnit: null,
    rawLogs: "",
    confirmCallback: null,
  };

  const $ = (id) => document.getElementById(id);

  async function api(path, options = {}) {
    const headers = Object.assign({ "X-Requested-With": "fetch" }, options.headers || {});
    if (options.body && typeof options.body === "object") {
      headers["Content-Type"] = "application/json";
      options.body = JSON.stringify(options.body);
    }
    const res = await fetch(path, {
      credentials: "same-origin",
      ...options,
      headers,
    });
    let data = {};
    try {
      data = await res.json();
    } catch (_) {}

    if (res.status === 401 && !path.startsWith("/api/auth/")) {
      showLogin();
      throw new Error("Sesiunea a expirat. Autentifică-te din nou.");
    }
    if (!res.ok) {
      throw new Error(data.error || `Eroare HTTP ${res.status}`);
    }
    return data;
  }

  function toast(message, type = "ok") {
    const el = document.createElement("div");
    el.className = `toast ${type}`;
    el.textContent = message;
    $("toast-container").appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3800);
  }

  function showLogin() {
    state.authenticated = false;
    stopAutoRefresh();
    closeLogs();
    $("app-view").classList.add("hidden");
    $("login-view").classList.remove("hidden");
    $("login-pass").value = "";
    setTimeout(() => $("login-user").focus(), 50);
  }

  function showApp() {
    state.authenticated = true;
    $("login-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
    $("demo-badge").classList.toggle("hidden", !state.demo);
    loadOverview();
    startAutoRefresh();
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    if (!state.autoRefresh) return;
    state.refreshTimer = setInterval(() => {
      if (document.visibilityState === "visible" && state.authenticated) {
        loadOverview(true);
      }
    }, 5000);
  }

  function stopAutoRefresh() {
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
  }

  async function init() {
    bindEvents();
    try {
      const me = await api("/api/auth/me");
      if (me.authenticated) {
        state.username = me.username || "";
        state.demo = Boolean(me.demo);
        showApp();
      } else {
        showLogin();
      }
    } catch (_) {
      showLogin();
    }
  }

  async function loadOverview(silent = false) {
    try {
      const data = await api("/api/overview");
      state.overview = data;
      state.demo = Boolean(data.demo);
      $("demo-badge").classList.toggle("hidden", !state.demo);
      $("overview-error").classList.add("hidden");

      // If user hasn't picked a tab and there are no custom/pinned services yet, show active
      if (!state.filterChosenByUser && data.counts && data.counts.mine === 0 && state.filter === "mine") {
        state.filter = "active";
        syncTabUI();
      }

      renderMetrics(data.metrics, data.counts);
      renderServices();
    } catch (err) {
      if (!silent) {
        $("overview-error").textContent = err.message;
        $("overview-error").classList.remove("hidden");
      }
    }
  }

  function renderMetrics(m, counts) {
    if (!m) return;
    $("host-badge").textContent = m.hostname || "localhost";
    $("uptime-badge").textContent = `uptime ${formatDuration(m.uptime_sec)}`;

    // CPU
    $("m-cpu-val").textContent = `${m.cpu_percent.toFixed(1)}%`;
    setBar($("m-cpu-bar"), m.cpu_percent);
    $("m-cpu-sub").textContent = `load ${m.load1.toFixed(2)} · ${m.load5.toFixed(2)} · ${m.cpu_cores} vCPU`;

    // RAM
    $("m-ram-val").textContent = `${m.mem_percent.toFixed(0)}%`;
    setBar($("m-ram-bar"), m.mem_percent);
    $("m-ram-sub").textContent = `${m.mem_used_mb} / ${m.mem_total_mb} MB (${m.mem_avail_mb} MB liber)`;

    // Disk
    $("m-disk-val").textContent = `${m.disk_percent.toFixed(0)}%`;
    setBar($("m-disk-bar"), m.disk_percent);
    $("m-disk-sub").textContent = `${m.disk_used_gb.toFixed(1)} / ${m.disk_total_gb.toFixed(1)} GB`;

    // Services summary
    if (counts) {
      $("m-svc-val").textContent = `${counts.active} active`;
      const parts = [];
      if (counts.failed > 0) {
        parts.push(`${counts.failed} eșuate`);
      }
      parts.push(`${counts.total} total`);
      $("m-svc-sub").textContent = parts.join(" · ");
      $("m-svc-sub").style.color = counts.failed > 0 ? "#fda4af" : "";

      $("cnt-mine").textContent = counts.mine;
      $("cnt-active").textContent = counts.active;
      $("cnt-stopped").textContent = counts.failed + counts.inactive;
      $("cnt-all").textContent = counts.total;
    }

    const now = new Date();
    $("m-updated").textContent = `actualizat ${now.toLocaleTimeString("ro-RO")}`;
  }

  function setBar(el, pct) {
    const clamped = Math.max(0, Math.min(100, pct));
    el.style.width = `${clamped}%`;
    el.classList.remove("warn", "danger");
    if (clamped >= 85) {
      el.classList.add("danger");
    } else if (clamped >= 65) {
      el.classList.add("warn");
    }
  }

  function renderServices() {
    const listEl = $("services-list");
    const services = (state.overview && state.overview.services) || [];
    const q = state.search.trim().toLowerCase();

    const filtered = services.filter((s) => {
      if (state.filter === "mine" && !(s.pinned || s.is_custom)) return false;
      if (state.filter === "active" && s.active_state !== "active") return false;
      if (state.filter === "stopped" && s.active_state === "active") return false;

      if (q) {
        const hay = `${s.name} ${s.short_name} ${s.label || ""} ${s.description || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    listEl.textContent = "";
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      if (state.filter === "mine" && !q) {
        empty.textContent = "Niciun serviciu în «Ale mele». Apasă pe steaua ☆ din tab-ul «Toate» pentru a fixa serviciile tale favorite.";
      } else {
        empty.textContent = "Niciun serviciu nu corespunde filtrului curent.";
      }
      listEl.appendChild(empty);
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const frag = document.createDocumentFragment();

    for (const svc of filtered) {
      frag.appendChild(buildServiceRow(svc, nowSec));
    }
    listEl.appendChild(frag);
  }

  function buildServiceRow(svc, nowSec) {
    const isBusy = state.busyUnits.has(svc.name);
    const isActive = svc.active_state === "active";
    const isFailed = svc.active_state === "failed";
    const isTransition = ["activating", "deactivating", "reloading"].includes(svc.active_state);

    const row = document.createElement("article");
    row.className = `svc-row ${isFailed ? "state-failed" : ""}`;

    // Left side
    const main = document.createElement("div");
    main.className = "svc-main";

    const pinBtn = document.createElement("button");
    pinBtn.className = `pin-btn ${svc.pinned ? "pinned" : ""}`;
    pinBtn.title = svc.pinned ? "Scoate de la favorite" : "Fixează în «Ale mele»";
    pinBtn.textContent = svc.pinned ? "★" : "☆";
    pinBtn.addEventListener("click", () => togglePin(svc));

    const dot = document.createElement("span");
    dot.className = `status-dot ${isActive ? "active" : isFailed ? "failed" : isTransition ? "transition" : ""}`;

    const info = document.createElement("div");
    info.className = "svc-info";

    const titleLine = document.createElement("div");
    titleLine.className = "svc-title-line";

    const nameEl = document.createElement("span");
    nameEl.className = "svc-name";
    nameEl.textContent = svc.label || svc.short_name;
    titleLine.appendChild(nameEl);

    const unitSub = document.createElement("span");
    unitSub.className = "svc-unit-sub";
    unitSub.textContent = svc.name;
    titleLine.appendChild(unitSub);

    if (svc.is_custom) {
      const badge = document.createElement("span");
      badge.className = "pill pill-custom";
      badge.textContent = "custom";
      titleLine.appendChild(badge);
    }
    if (svc.is_self) {
      const badge = document.createElement("span");
      badge.className = "pill pill-warn";
      badge.textContent = "monitor";
      titleLine.appendChild(badge);
    }
    if (svc.is_critical) {
      const badge = document.createElement("span");
      badge.className = "pill pill-danger";
      badge.textContent = "critic";
      titleLine.appendChild(badge);
    }

    info.appendChild(titleLine);

    if (svc.description) {
      const desc = document.createElement("div");
      desc.className = "svc-desc";
      desc.textContent = svc.description;
      desc.title = svc.description;
      info.appendChild(desc);
    }

    const meta = document.createElement("div");
    meta.className = "svc-meta mono";

    const stateSpan = document.createElement("span");
    stateSpan.className = `svc-state-text ${isActive ? "active" : isFailed ? "failed" : isTransition ? "transition" : ""}`;
    stateSpan.textContent = `${svc.active_state} (${svc.sub_state})`;
    meta.appendChild(stateSpan);

    if (svc.memory_bytes > 0) {
      meta.appendChild(metaItem(`RAM ${formatBytes(svc.memory_bytes)}`));
    }
    if (isActive && svc.active_since > 0 && nowSec >= svc.active_since) {
      meta.appendChild(metaItem(`up ${formatDuration(nowSec - svc.active_since)}`));
    }
    if (svc.main_pid > 0) {
      meta.appendChild(metaItem(`PID ${svc.main_pid}`));
    }
    if (svc.unit_file_state) {
      meta.appendChild(metaItem(svc.unit_file_state));
    }

    info.appendChild(meta);
    main.append(pinBtn, dot, info);

    // Right side actions
    const actions = document.createElement("div");
    actions.className = "svc-actions";

    if (!isActive) {
      const startBtn = document.createElement("button");
      startBtn.className = "btn btn-start btn-sm";
      startBtn.textContent = isBusy ? "..." : "Start";
      startBtn.disabled = isBusy;
      startBtn.addEventListener("click", () => runServiceAction(svc, "start"));
      actions.appendChild(startBtn);
    } else {
      const stopBtn = document.createElement("button");
      stopBtn.className = "btn btn-danger btn-sm";
      stopBtn.textContent = isBusy ? "..." : "Stop";
      stopBtn.disabled = isBusy || svc.is_self;
      if (svc.is_self) {
        stopBtn.title = "Nu poți opri chiar interfața de monitorizare din UI";
      }
      stopBtn.addEventListener("click", () => runServiceAction(svc, "stop"));
      actions.appendChild(stopBtn);
    }

    const restartBtn = document.createElement("button");
    restartBtn.className = "btn btn-sm";
    restartBtn.textContent = "Restart";
    restartBtn.disabled = isBusy;
    restartBtn.addEventListener("click", () => runServiceAction(svc, "restart"));
    actions.appendChild(restartBtn);

    const logsBtn = document.createElement("button");
    logsBtn.className = "btn btn-ghost btn-sm";
    logsBtn.textContent = "Loguri";
    logsBtn.addEventListener("click", () => openLogs(svc.name));
    actions.appendChild(logsBtn);

    row.append(main, actions);
    return row;
  }

  function metaItem(text) {
    const s = document.createElement("span");
    s.textContent = text;
    return s;
  }

  async function togglePin(svc) {
    const next = !svc.pinned;
    try {
      await api(`/api/services/${encodeURIComponent(svc.name)}/pin`, {
        method: "POST",
        body: { pinned: next },
      });
      await loadOverview();
      toast(next ? `${svc.short_name} adăugat la «Ale mele»` : `${svc.short_name} scos de la favorite`);
    } catch (err) {
      toast(err.message, "err");
    }
  }

  function runServiceAction(svc, action) {
    if (action === "stop" && svc.is_critical) {
      openConfirm(
        `Oprești serviciul critic ${svc.name}?`,
        `Atenție: ${svc.name} este un serviciu critic de sistem. Oprirea lui îți poate întrerupe accesul SSH sau rețeaua pe acest server.`,
        () => executeServiceAction(svc, action)
      );
      return;
    }
    if (action === "restart" && svc.is_self) {
      openConfirm(
        `Repornești ${svc.name}?`,
        "Interfața de monitorizare se va deconecta câteva secunde până revine online.",
        () => executeServiceAction(svc, action)
      );
      return;
    }
    executeServiceAction(svc, action);
  }

  async function executeServiceAction(svc, action) {
    state.busyUnits.add(svc.name);
    renderServices();
    try {
      const res = await api(`/api/services/${encodeURIComponent(svc.name)}/action`, {
        method: "POST",
        body: { action },
      });
      const labels = { start: "pornit", stop: "oprit", restart: "repornit" };
      toast(res.message || `${svc.short_name} a fost ${labels[action] || action}.`, "ok");
      await loadOverview();
    } catch (err) {
      toast(err.message, "err");
    } finally {
      state.busyUnits.delete(svc.name);
      renderServices();
    }
  }

  /* Logs Drawer */
  async function openLogs(unit) {
    state.activeLogUnit = unit;
    $("logs-title").textContent = unit;
    $("logs-filter").value = "";
    $("logs-content").textContent = "Se încarcă logurile...";
    $("logs-backdrop").classList.remove("hidden");
    $("logs-drawer").classList.remove("hidden");
    await fetchLogs();
  }

  function closeLogs() {
    state.activeLogUnit = null;
    $("logs-backdrop").classList.add("hidden");
    $("logs-drawer").classList.add("hidden");
  }

  async function fetchLogs() {
    if (!state.activeLogUnit) return;
    const lines = $("logs-lines").value || "100";
    try {
      const data = await api(`/api/services/${encodeURIComponent(state.activeLogUnit)}/logs?lines=${encodeURIComponent(lines)}`);
      state.rawLogs = data.logs || "(Nicio intrare în jurnal)";
      renderLogs();
    } catch (err) {
      state.rawLogs = "";
      $("logs-content").textContent = `Eroare: ${err.message}`;
    }
  }

  function renderLogs() {
    const out = $("logs-content");
    const q = $("logs-filter").value.trim().toLowerCase();
    const lines = state.rawLogs.split("\n");
    out.textContent = "";

    const frag = document.createDocumentFragment();
    let shown = 0;
    for (const line of lines) {
      if (q && !line.toLowerCase().includes(q)) continue;
      shown++;
      const div = document.createElement("div");
      const upper = line.toUpperCase();
      if (upper.includes("ERROR") || upper.includes("FATAL") || upper.includes("FAIL")) {
        div.className = "log-line-err";
      } else if (upper.includes("WARN")) {
        div.className = "log-line-warn";
      }
      div.textContent = line;
      frag.appendChild(div);
    }
    if (shown === 0) {
      out.textContent = "(Nicio linie nu corespunde filtrului)";
    } else {
      out.appendChild(frag);
      out.scrollTop = out.scrollHeight;
    }
  }

  /* Confirm Modal */
  function openConfirm(title, body, onConfirm) {
    $("confirm-title").textContent = title;
    $("confirm-body").textContent = body;
    state.confirmCallback = onConfirm;
    $("confirm-modal").classList.remove("hidden");
  }

  function closeConfirm() {
    state.confirmCallback = null;
    $("confirm-modal").classList.add("hidden");
  }

  /* Password Modal */
  function openPasswordModal() {
    $("pw-current").value = "";
    $("pw-new").value = "";
    $("pw-confirm").value = "";
    $("pw-error").classList.add("hidden");
    $("password-modal").classList.remove("hidden");
    setTimeout(() => $("pw-current").focus(), 40);
  }

  function closePasswordModal() {
    $("password-modal").classList.add("hidden");
  }

  function syncTabUI() {
    document.querySelectorAll(".tab").forEach((t) => {
      t.classList.toggle("active", t.dataset.filter === state.filter);
    });
  }

  function bindEvents() {
    $("login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("login-error");
      const btn = $("login-submit");
      errEl.classList.add("hidden");
      btn.disabled = true;
      btn.textContent = "Se verifică...";
      try {
        const res = await api("/api/auth/login", {
          method: "POST",
          body: {
            username: $("login-user").value,
            password: $("login-pass").value,
          },
        });
        state.username = res.username || "";
        state.demo = Boolean(res.demo);
        showApp();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
      } finally {
        btn.disabled = false;
        btn.textContent = "Intră în panou";
      }
    });

    $("btn-logout").addEventListener("click", async () => {
      try {
        await api("/api/auth/logout", { method: "POST" });
      } catch (_) {}
      showLogin();
    });

    $("btn-refresh").addEventListener("click", () => loadOverview());

    $("btn-autorefresh").addEventListener("click", () => {
      state.autoRefresh = !state.autoRefresh;
      $("autorefresh-dot").classList.toggle("on", state.autoRefresh);
      $("autorefresh-label").textContent = state.autoRefresh ? "Auto 5s" : "Pauză";
      if (state.autoRefresh) {
        startAutoRefresh();
        loadOverview(true);
      } else {
        stopAutoRefresh();
      }
    });

    document.querySelectorAll(".tab").forEach((tab) => {
      tab.addEventListener("click", () => {
        state.filter = tab.dataset.filter;
        state.filterChosenByUser = true;
        syncTabUI();
        renderServices();
      });
    });

    $("search-input").addEventListener("input", (e) => {
      state.search = e.target.value;
      renderServices();
    });

    // Logs drawer
    $("logs-close").addEventListener("click", closeLogs);
    $("logs-backdrop").addEventListener("click", closeLogs);
    $("logs-refresh").addEventListener("click", fetchLogs);
    $("logs-lines").addEventListener("change", fetchLogs);
    $("logs-filter").addEventListener("input", renderLogs);
    $("logs-copy").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(state.rawLogs);
        toast("Logurile au fost copiate în clipboard.");
      } catch (_) {
        toast("Nu s-a putut copia automat.", "err");
      }
    });

    // Confirm modal
    $("confirm-cancel").addEventListener("click", closeConfirm);
    $("confirm-ok").addEventListener("click", () => {
      const cb = state.confirmCallback;
      closeConfirm();
      if (cb) cb();
    });

    // Password modal
    $("btn-password").addEventListener("click", openPasswordModal);
    $("pw-cancel").addEventListener("click", closePasswordModal);
    $("password-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const errEl = $("pw-error");
      errEl.classList.add("hidden");
      const current_password = $("pw-current").value;
      const new_password = $("pw-new").value;
      const confirm = $("pw-confirm").value;
      if (new_password !== confirm) {
        errEl.textContent = "Parolele noi nu coincid.";
        errEl.classList.remove("hidden");
        return;
      }
      try {
        await api("/api/auth/password", {
          method: "POST",
          body: { current_password, new_password },
        });
        closePasswordModal();
        toast("Parola a fost actualizată.", "ok");
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
      }
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (!state.authenticated) return;
      const tag = (e.target && e.target.tagName) || "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if (e.key === "Escape") {
        closeLogs();
        closeConfirm();
        closePasswordModal();
        return;
      }
      if (typing) return;
      if (e.key === "/") {
        e.preventDefault();
        $("search-input").focus();
      } else if (e.key === "r" || e.key === "R") {
        loadOverview();
      }
    });
  }

  /* Formatters */
  function formatDuration(sec) {
    if (!sec || sec < 0) return "0s";
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}z ${h}h`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m`;
    return `${Math.floor(sec)}s`;
  }

  function formatBytes(b) {
    if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
    if (b >= 1024) return `${Math.round(b / 1024)} KB`;
    return `${b} B`;
  }

  init();
})();
