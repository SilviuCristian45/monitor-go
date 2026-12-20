(() => {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const NODE_W = 232;
  const NODE_H = 82;
  const COL_GAP = 128;
  const ROW_GAP = 22;
  const PAD_X = 56;
  const PAD_Y = 74;

  const LAYER_TITLES = {
    0: "Intrare & Domenii",
    1: "Proxy & Acces",
    2: "Servicii & Aplicații",
    3: "Backend & API",
    4: "Date, Stocare & Extern",
    5: "Backup & Ops",
    6: "Timere Backup",
  };

  const state = {
    authenticated: false,
    demo: false,
    autoRefresh: true,
    refreshTimer: null,
    includeSystem: false,
    category: "all",
    search: "",
    graph: null,
    visibleNodes: [],
    visibleEdges: [],
    positions: new Map(), // nodeID -> {x, y}
    customPositions: new Map(), // user-dragged overrides
    selectedId: null,
    hoveredId: null,
    transform: { x: 0, y: 0, scale: 1 },
    hasFittedOnce: false,
    panning: false,
    panStart: { x: 0, y: 0, tx: 0, ty: 0 },
    draggingNode: null,
    dragOffset: { x: 0, y: 0 },
    dragMoved: false,
    busyUnits: new Set(),
    activeLogUnit: null,
    rawLogs: "",
    confirmCallback: null,
  };

  const $ = (id) => document.getElementById(id);

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) {
        el.setAttribute(k, String(v));
      }
    }
    return el;
  }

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
    setTimeout(() => el.remove(), 3800);
  }

  /* ---------------- Auth & Lifecycle ---------------- */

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
    loadTopology();
    startAutoRefresh();
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    if (!state.autoRefresh) return;
    state.refreshTimer = setInterval(() => {
      if (document.visibilityState === "visible" && state.authenticated && !state.draggingNode) {
        loadTopology(true);
      }
    }, 10000);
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
        state.demo = Boolean(me.demo);
        showApp();
      } else {
        showLogin();
      }
    } catch (_) {
      showLogin();
    }
  }

  async function loadTopology(silent = false) {
    try {
      const qs = state.includeSystem ? "?system=1" : "";
      const data = await api(`/api/topology${qs}`);
      state.graph = data;
      state.demo = Boolean(data.demo);
      $("host-badge").textContent = data.hostname || "localhost";
      $("demo-badge").classList.toggle("hidden", !state.demo);
      $("map-error").classList.add("hidden");

      renderStats(data.summary);
      recomputeAndRender(!state.hasFittedOnce);
      if (state.selectedId) {
        const stillExists = (data.nodes || []).some((n) => n.id === state.selectedId);
        if (stillExists) {
          renderInspector(state.selectedId);
        } else {
          closeInspector();
        }
      }
    } catch (err) {
      if (!silent) {
        $("map-error").textContent = err.message;
        $("map-error").classList.remove("hidden");
      }
    }
  }

  function renderStats(s) {
    if (!s) return;
    $("stat-services").textContent = `${s.services} servicii · ${s.domains} domenii`;
    $("stat-edges").textContent = `${s.connections} legături`;
    const failedEl = $("stat-failed");
    if (s.failed > 0) {
      failedEl.textContent = `${s.failed} eșuate`;
      failedEl.classList.remove("hidden");
    } else {
      failedEl.classList.add("hidden");
    }
  }

  /* ---------------- Filtering & Layered Group Layout ---------------- */

  function filterGraph() {
    if (!state.graph) return { nodes: [], edges: [] };
    const allNodes = state.graph.nodes || [];
    const allEdges = state.graph.edges || [];

    if (state.category === "all") {
      return { nodes: allNodes, edges: allEdges };
    }

    const matchCategory = (n) => {
      switch (state.category) {
        case "web":
          return n.kind === "domain" || n.kind === "proxy" || n.kind === "static" || n.kind === "ingress";
        case "app":
          return n.category === "app" || n.kind === "proxy";
        case "data":
          return n.category === "data" || n.kind === "database" || n.kind === "storage";
        case "ops":
          return n.category === "ops" || n.kind === "timer";
        case "external":
          return n.kind === "external";
        default:
          return true;
      }
    };

    const keep = new Set();
    for (const n of allNodes) {
      if (matchCategory(n)) keep.add(n.id);
    }
    // Include direct neighbors so context connections remain visible
    for (const e of allEdges) {
      if (keep.has(e.from) || keep.has(e.to)) {
        if (matchCategory(allNodes.find((x) => x.id === e.from) || {}) ||
            matchCategory(allNodes.find((x) => x.id === e.to) || {})) {
          keep.add(e.from);
          keep.add(e.to);
        }
      }
    }

    const nodes = allNodes.filter((n) => keep.has(n.id));
    const edges = allEdges.filter((e) => keep.has(e.from) && keep.has(e.to));
    return { nodes, edges };
  }

  function computeLayout(nodes, edges) {
    const pos = new Map();
    if (nodes.length === 0) return { pos, columns: [] };

    // Collect distinct present layers in ascending order
    const layerSet = new Set(nodes.map((n) => n.layer));
    const layers = Array.from(layerSet).sort((a, b) => a - b);

    // Order groups so web-exposed app stacks come first, then standalone apps, then monitor, then infra/system
    const groupScores = new Map();
    for (const n of nodes) {
      const g = n.group || "other";
      let sc = groupScores.get(g) ?? 50;
      if (n.kind === "domain") sc = Math.min(sc, 10);
      if (n.kind === "service" && n.is_custom) sc = Math.min(sc, 25);
      if (g === "monitor") sc = 80;
      if (g === "infra") sc = 90;
      if (n.category === "system") sc = 95;
      groupScores.set(g, sc);
    }
    const sortedGroups = Array.from(groupScores.keys()).sort((a, b) => {
      const da = groupScores.get(a) - groupScores.get(b);
      return da !== 0 ? da : a.localeCompare(b);
    });
    const groupRank = new Map(sortedGroups.map((g, i) => [g, i]));

    // Build adjacency for barycenter refinement
    const adj = new Map();
    for (const n of nodes) adj.set(n.id, []);
    for (const e of edges) {
      if (adj.has(e.from)) adj.get(e.from).push(e.to);
      if (adj.has(e.to)) adj.get(e.to).push(e.from);
    }

    // Group nodes by layer
    const byLayer = new Map();
    for (const l of layers) byLayer.set(l, []);
    for (const n of nodes) byLayer.get(n.layer).push(n);

    // Initial placement by column & groupRank
    const colIndex = new Map(layers.map((l, idx) => [l, idx]));
    const columns = [];

    for (const l of layers) {
      const list = byLayer.get(l);
      list.sort((a, b) => {
        const ga = groupRank.get(a.group || "other") ?? 99;
        const gb = groupRank.get(b.group || "other") ?? 99;
        if (ga !== gb) return ga - gb;
        if (a.kind !== b.kind) return a.kind.localeCompare(b.kind);
        return a.label.localeCompare(b.label);
      });

      const x = PAD_X + colIndex.get(l) * (NODE_W + COL_GAP);
      let y = PAD_Y;
      let prevGroup = null;
      for (const n of list) {
        if (prevGroup !== null && n.group && n.group !== prevGroup && list.length <= 12) {
          y += 10; // slight visual breathing room between stacks
        }
        pos.set(n.id, { x, y });
        y += NODE_H + ROW_GAP;
        prevGroup = n.group;
      }
      columns.push({ layer: l, x, title: LAYER_TITLES[l] || `Nivel ${l}`, count: list.length });
    }

    // Barycenter alignment pass: align hubs (Caddy, PostgreSQL, SSH) and leaf columns (domains, storage, timers)
    // to the vertical average of their connected neighbors so lines stay horizontal and crisp!
    const anchorLayer = layers.includes(2) ? 2 : layers[Math.floor(layers.length / 2)];
    const alignLayers = layers.filter((l) => l !== anchorLayer);

    for (let pass = 0; pass < 2; pass++) {
      for (const l of alignLayers) {
        const list = byLayer.get(l);
        if (!list || list.length === 0) continue;

        const desired = list.map((n) => {
          const neighbors = (adj.get(n.id) || []).filter((nbId) => pos.has(nbId));
          if (neighbors.length === 0) {
            return { node: n, targetY: pos.get(n.id).y };
          }
          let sum = 0;
          for (const nbId of neighbors) {
            sum += pos.get(nbId).y;
          }
          return { node: n, targetY: sum / neighbors.length };
        });

        desired.sort((a, b) => a.targetY - b.targetY);

        // Push down to avoid overlap while staying as close as possible to targetY
        let cursor = PAD_Y;
        const placed = [];
        for (const item of desired) {
          const y = Math.max(cursor, item.targetY);
          placed.push({ node: item.node, y });
          cursor = y + NODE_H + ROW_GAP;
        }

        // Shift group back up slightly if everything was pushed far below PAD_Y
        if (placed.length > 0 && placed[0].y > PAD_Y && desired[0].targetY < placed[0].y) {
          const shift = Math.min(placed[0].y - PAD_Y, placed[0].y - desired[0].targetY);
          for (const p of placed) p.y -= shift;
        }

        for (const p of placed) {
          const cur = pos.get(p.node.id);
          pos.set(p.node.id, { x: cur.x, y: Math.round(p.y) });
        }
      }
    }

    // Apply any user-dragged overrides
    for (const [id, custom] of state.customPositions.entries()) {
      if (pos.has(id)) {
        pos.set(id, { x: custom.x, y: custom.y });
      }
    }

    return { pos, columns };
  }

  /* ---------------- SVG Rendering ---------------- */

  function recomputeAndRender(shouldFit = false) {
    const { nodes, edges } = filterGraph();
    state.visibleNodes = nodes;
    state.visibleEdges = edges;

    const emptyEl = $("map-empty");
    if (nodes.length === 0) {
      $("lanes-layer").textContent = "";
      $("edges-layer").textContent = "";
      $("nodes-layer").textContent = "";
      emptyEl.classList.remove("hidden");
      return;
    }
    emptyEl.classList.add("hidden");

    const { pos, columns } = computeLayout(nodes, edges);
    state.positions = pos;

    renderLanes(columns);
    renderEdges();
    renderNodes();
    applyHighlightAndSearch();

    if (shouldFit) {
      fitToScreen();
      state.hasFittedOnce = true;
    } else {
      applyViewportTransform();
    }
  }

  function renderLanes(columns) {
    const layer = $("lanes-layer");
    layer.textContent = "";

    let maxY = PAD_Y + NODE_H + 40;
    for (const p of state.positions.values()) {
      if (p.y + NODE_H + 36 > maxY) maxY = p.y + NODE_H + 36;
    }

    for (const col of columns) {
      const g = svgEl("g");
      const laneW = NODE_W + 32;
      const laneX = col.x - 16;
      const laneY = 22;
      const laneH = Math.max(200, maxY - laneY);

      g.appendChild(svgEl("rect", {
        x: laneX,
        y: laneY,
        width: laneW,
        height: laneH,
        rx: 12,
        class: "lane-bg",
      }));

      const title = svgEl("text", {
        x: laneX + 14,
        y: laneY + 24,
        class: "lane-title",
      });
      title.textContent = `${col.title} (${col.count})`;
      g.appendChild(title);

      layer.appendChild(g);
    }
  }

  function computeEdgeGeometry(edge) {
    const p1 = state.positions.get(edge.from);
    const p2 = state.positions.get(edge.to);
    if (!p1 || !p2) return null;

    let x1, y1, x2, y2, cx1, cy1, cx2, cy2, midX, midY;

    const y1Mid = p1.y + NODE_H / 2;
    const y2Mid = p2.y + NODE_H / 2;

    if (Math.abs(p1.x - p2.x) < 20) {
      // Same column: curve cleanly on the right
      x1 = p1.x + NODE_W;
      y1 = y1Mid;
      x2 = p2.x + NODE_W;
      y2 = y2Mid;
      const arc = Math.max(54, Math.abs(y2 - y1) * 0.35);
      cx1 = x1 + arc;
      cy1 = y1;
      cx2 = x2 + arc;
      cy2 = y2;
      midX = x1 + arc * 0.75;
      midY = (y1 + y2) / 2;
    } else if (p1.x < p2.x) {
      // Left -> Right
      x1 = p1.x + NODE_W;
      y1 = y1Mid;
      x2 = p2.x - 2;
      y2 = y2Mid;
      const dx = Math.max(44, (x2 - x1) * 0.48);
      cx1 = x1 + dx;
      cy1 = y1;
      cx2 = x2 - dx;
      cy2 = y2;
      midX = (x1 + x2) / 2;
      midY = (y1 + y2) / 2;
    } else {
      // Right -> Left (e.g. Backup Timer -> Backup Service -> Storage)
      x1 = p1.x;
      y1 = y1Mid;
      x2 = p2.x + NODE_W + 2;
      y2 = y2Mid;
      const dx = Math.max(44, (x1 - x2) * 0.48);
      cx1 = x1 - dx;
      cy1 = y1;
      cx2 = x2 + dx;
      cy2 = y2;
      midX = (x1 + x2) / 2;
      midY = (y1 + y2) / 2;
    }

    const d = `M ${x1} ${y1} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${x2} ${y2}`;
    return { d, midX, midY };
  }

  function renderEdges() {
    const layer = $("edges-layer");
    layer.textContent = "";

    for (const e of state.visibleEdges) {
      const geom = computeEdgeGeometry(e);
      if (!geom) continue;

      const kind = e.kind || "tcp";
      const g = svgEl("g", {
        class: "edge-group",
        "data-edge-id": e.id,
        "data-from": e.from,
        "data-to": e.to,
      });

      const path = svgEl("path", {
        d: geom.d,
        class: `edge-path edge-${kind}`,
        "marker-end": `url(#arrow-${kind})`,
      });
      g.appendChild(path);

      if (e.animated) {
        const flow = svgEl("path", {
          d: geom.d,
          class: `edge-flow edge-${kind}`,
        });
        g.appendChild(flow);
      }

      if (e.label) {
        const lbl = truncate(e.label, 24);
        const w = Math.max(36, lbl.length * 6.2 + 12);
        const h = 18;
        const rect = svgEl("rect", {
          x: geom.midX - w / 2,
          y: geom.midY - h / 2,
          width: w,
          height: h,
          rx: 5,
          class: "edge-label-bg",
        });
        const text = svgEl("text", {
          x: geom.midX,
          y: geom.midY,
          class: "edge-label-text",
        });
        text.textContent = lbl;
        g.appendChild(rect);
        g.appendChild(text);
      }

      layer.appendChild(g);
    }
  }

  function updateConnectedEdges(nodeId) {
    const edgeEls = $("edges-layer").querySelectorAll(".edge-group");
    for (const g of edgeEls) {
      const from = g.getAttribute("data-from");
      const to = g.getAttribute("data-to");
      if (from !== nodeId && to !== nodeId) continue;

      const edge = state.visibleEdges.find((x) => x.id === g.getAttribute("data-edge-id"));
      if (!edge) continue;
      const geom = computeEdgeGeometry(edge);
      if (!geom) continue;

      const paths = g.querySelectorAll("path");
      for (const p of paths) p.setAttribute("d", geom.d);

      const rect = g.querySelector(".edge-label-bg");
      const text = g.querySelector(".edge-label-text");
      if (rect && text) {
        const w = parseFloat(rect.getAttribute("width")) || 40;
        const h = parseFloat(rect.getAttribute("height")) || 18;
        rect.setAttribute("x", String(geom.midX - w / 2));
        rect.setAttribute("y", String(geom.midY - h / 2));
        text.setAttribute("x", String(geom.midX));
        text.setAttribute("y", String(geom.midY));
      }
    }
  }

  function renderNodes() {
    const layer = $("nodes-layer");
    layer.textContent = "";

    for (const n of state.visibleNodes) {
      const p = state.positions.get(n.id);
      if (!p) continue;

      const g = svgEl("g", {
        class: `node-group status-${n.status || "inactive"}`,
        "data-node-id": n.id,
        transform: `translate(${p.x}, ${p.y})`,
      });

      // Card background
      g.appendChild(svgEl("rect", {
        x: 0,
        y: 0,
        width: NODE_W,
        height: NODE_H,
        rx: 10,
        class: "node-card-bg",
      }));

      // Left category accent stripe
      g.appendChild(svgEl("rect", {
        x: 0,
        y: 8,
        width: 4,
        height: NODE_H - 16,
        class: `node-accent accent-${n.kind || "service"}`,
      }));

      // Status indicator dot
      g.appendChild(svgEl("circle", {
        cx: 18,
        cy: 22,
        r: 4.5,
        class: `node-dot-${n.status || "inactive"}`,
      }));

      // Tech pill top-right
      let titleMaxChars = 21;
      if (n.tech) {
        const techText = truncate(n.tech, 16);
        const tw = Math.max(32, techText.length * 5.8 + 10);
        g.appendChild(svgEl("rect", {
          x: NODE_W - tw - 10,
          y: 12,
          width: tw,
          height: 17,
          rx: 5,
          class: "node-tech-bg",
        }));
        const tt = svgEl("text", {
          x: NODE_W - 15,
          y: 24,
          class: "node-tech-text",
        });
        tt.textContent = techText;
        g.appendChild(tt);
        titleMaxChars = Math.max(11, Math.floor((NODE_W - tw - 42) / 7.2));
      }

      // Title
      const title = svgEl("text", { x: 30, y: 26, class: "node-title" });
      title.textContent = truncate(n.label || n.id, titleMaxChars);
      g.appendChild(title);

      // Subtitle
      const subText = n.subtitle || n.path || n.schedule || "";
      if (subText) {
        const sub = svgEl("text", { x: 16, y: 46, class: "node-sub" });
        sub.textContent = truncate(subText, 31);
        g.appendChild(sub);
      }

      // Bottom metadata row: port badge + RAM + loopback badge
      let metaX = 16;
      if (n.ports && n.ports.length > 0) {
        const pLabel = formatShortPort(n.ports[0]);
        const pw = Math.max(28, pLabel.length * 6 + 10);
        g.appendChild(svgEl("rect", {
          x: metaX,
          y: 56,
          width: pw,
          height: 17,
          rx: 4,
          class: "node-port-bg",
        }));
        const pt = svgEl("text", { x: metaX + 5, y: 68, class: "node-port-text" });
        pt.textContent = pLabel;
        g.appendChild(pt);
        metaX += pw + 8;
      }

      const metaParts = [];
      if (n.memory_bytes > 0) {
        metaParts.push(formatBytes(n.memory_bytes));
      } else if (n.status === "failed") {
        metaParts.push("EȘUAT");
      } else if (n.status === "inactive" && n.kind === "service") {
        metaParts.push("oprit");
      }
      if (metaParts.length > 0) {
        const mt = svgEl("text", { x: metaX, y: 68, class: "node-meta" });
        mt.textContent = metaParts.join(" · ");
        g.appendChild(mt);
      }

      if (n.badges && n.badges.includes("loopback-only")) {
        const lk = svgEl("text", { x: NODE_W - 12, y: 68, class: "node-lock-text" });
        lk.textContent = "loopback";
        g.appendChild(lk);
      } else if (n.is_self) {
        const lk = svgEl("text", { x: NODE_W - 12, y: 68, class: "node-lock-text" });
        lk.textContent = "monitor";
        g.appendChild(lk);
      }

      // Pointer interactions
      g.addEventListener("pointerdown", (ev) => onNodePointerDown(ev, n.id, g));
      g.addEventListener("mouseenter", () => {
        if (!state.draggingNode) {
          state.hoveredId = n.id;
          applyHighlightAndSearch();
        }
      });
      g.addEventListener("mouseleave", () => {
        if (state.hoveredId === n.id) {
          state.hoveredId = null;
          applyHighlightAndSearch();
        }
      });

      layer.appendChild(g);
    }
  }

  /* ---------------- Highlight Chain & Search ---------------- */

  function collectConnectedChain(startId) {
    const visitedNodes = new Set([startId]);
    const visitedEdges = new Set();

    // Forward BFS (downstream)
    const qFwd = [startId];
    const seenFwd = new Set([startId]);
    while (qFwd.length > 0) {
      const cur = qFwd.shift();
      for (const e of state.visibleEdges) {
        if (e.from === cur) {
          visitedEdges.add(e.id);
          visitedNodes.add(e.to);
          if (!seenFwd.has(e.to)) {
            seenFwd.add(e.to);
            qFwd.push(e.to);
          }
        }
      }
    }

    // Backward BFS (upstream)
    const qBack = [startId];
    const seenBack = new Set([startId]);
    while (qBack.length > 0) {
      const cur = qBack.shift();
      for (const e of state.visibleEdges) {
        if (e.to === cur) {
          visitedEdges.add(e.id);
          visitedNodes.add(e.from);
          if (!seenBack.has(e.from)) {
            seenBack.add(e.from);
            qBack.push(e.from);
          }
        }
      }
    }

    return { visitedNodes, visitedEdges };
  }

  function applyHighlightAndSearch() {
    const q = state.search.trim().toLowerCase();
    const focusId = state.selectedId || state.hoveredId;

    let chainNodes = null;
    let chainEdges = null;
    if (focusId) {
      const res = collectConnectedChain(focusId);
      chainNodes = res.visitedNodes;
      chainEdges = res.visitedEdges;
    }

    const searchMatches = new Set();
    if (q) {
      for (const n of state.visibleNodes) {
        const hay = `${n.label} ${n.subtitle || ""} ${n.unit || ""} ${n.tech || ""} ${(n.ports || []).join(" ")} ${(n.domains || []).join(" ")} ${n.path || ""}`.toLowerCase();
        if (hay.includes(q)) searchMatches.add(n.id);
      }
    }

    const nodeEls = $("nodes-layer").querySelectorAll(".node-group");
    for (const el of nodeEls) {
      const id = el.getAttribute("data-node-id");
      const isSelected = id === state.selectedId;
      const isMatch = q && searchMatches.has(id);

      let dimmed = false;
      if (chainNodes && !chainNodes.has(id)) dimmed = true;
      if (q && !searchMatches.has(id) && !(chainNodes && chainNodes.has(id))) dimmed = true;

      el.classList.toggle("selected", isSelected);
      el.classList.toggle("search-match", Boolean(isMatch));
      el.classList.toggle("dimmed", dimmed);
    }

    const edgeEls = $("edges-layer").querySelectorAll(".edge-group");
    for (const el of edgeEls) {
      const id = el.getAttribute("data-edge-id");
      const from = el.getAttribute("data-from");
      const to = el.getAttribute("data-to");

      const inChain = chainEdges ? chainEdges.has(id) : false;
      const inSearch = q ? (searchMatches.has(from) || searchMatches.has(to)) : false;

      const highlighted = Boolean(inChain || (q && inSearch));
      const dimmed = Boolean((chainEdges && !inChain) || (q && !inSearch && !inChain));

      el.classList.toggle("highlighted", highlighted);
      el.classList.toggle("dimmed", dimmed);
    }
  }

  /* ---------------- Pan, Zoom & Node Dragging ---------------- */

  function applyViewportTransform() {
    const { x, y, scale } = state.transform;
    $("viewport-group").setAttribute("transform", `translate(${x.toFixed(1)}, ${y.toFixed(1)}) scale(${scale.toFixed(3)})`);
    $("zoom-label").textContent = `${Math.round(scale * 100)}%`;
  }

  function fitToScreen() {
    const wrap = $("canvas-wrap");
    const rect = wrap.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || state.positions.size === 0) return;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of state.positions.values()) {
      if (p.x - 24 < minX) minX = p.x - 24;
      if (p.y - 52 < minY) minY = p.y - 52;
      if (p.x + NODE_W + 24 > maxX) maxX = p.x + NODE_W + 24;
      if (p.y + NODE_H + 36 > maxY) maxY = p.y + NODE_H + 36;
    }

    const gw = Math.max(100, maxX - minX);
    const gh = Math.max(100, maxY - minY);
    const scale = Math.min(1.15, Math.max(0.28, Math.min((rect.width - 48) / gw, (rect.height - 48) / gh)));
    const x = (rect.width - gw * scale) / 2 - minX * scale;
    const y = (rect.height - gh * scale) / 2 - minY * scale;

    state.transform = { x, y, scale };
    applyViewportTransform();
  }

  function zoomAt(factor, clientX, clientY) {
    const wrap = $("canvas-wrap");
    const rect = wrap.getBoundingClientRect();
    const px = (clientX ?? rect.left + rect.width / 2) - rect.left;
    const py = (clientY ?? rect.top + rect.height / 2) - rect.top;

    const oldScale = state.transform.scale;
    const newScale = Math.min(2.2, Math.max(0.22, oldScale * factor));
    const ratio = newScale / oldScale;

    state.transform.x = px - (px - state.transform.x) * ratio;
    state.transform.y = py - (py - state.transform.y) * ratio;
    state.transform.scale = newScale;
    applyViewportTransform();
  }

  function centerOnNode(nodeId) {
    const p = state.positions.get(nodeId);
    if (!p) return;
    const rect = $("canvas-wrap").getBoundingClientRect();
    const scale = Math.max(0.85, state.transform.scale);
    state.transform.scale = scale;
    state.transform.x = rect.width / 2 - (p.x + NODE_W / 2) * scale;
    state.transform.y = rect.height / 2 - (p.y + NODE_H / 2) * scale;
    applyViewportTransform();
  }

  function clientToWorld(clientX, clientY) {
    const rect = $("canvas-wrap").getBoundingClientRect();
    return {
      x: (clientX - rect.left - state.transform.x) / state.transform.scale,
      y: (clientY - rect.top - state.transform.y) / state.transform.scale,
    };
  }

  function onNodePointerDown(ev, nodeId, groupEl) {
    if (ev.button !== 0) return;
    ev.stopPropagation();

    const world = clientToWorld(ev.clientX, ev.clientY);
    const p = state.positions.get(nodeId);
    if (!p) return;

    state.draggingNode = { id: nodeId, el: groupEl };
    state.dragOffset = { x: world.x - p.x, y: world.y - p.y };
    state.dragMoved = false;
    groupEl.classList.add("dragging");
  }

  /* ---------------- Inspector Sidebar ---------------- */

  function selectNode(nodeId) {
    state.selectedId = nodeId;
    applyHighlightAndSearch();
    renderInspector(nodeId);
  }

  function closeInspector() {
    state.selectedId = null;
    $("inspector").classList.add("hidden");
    applyHighlightAndSearch();
  }

  function renderInspector(nodeId) {
    const n = (state.graph && state.graph.nodes || []).find((x) => x.id === nodeId);
    if (!n) return;

    $("inspector").classList.remove("hidden");
    $("insp-title").textContent = n.label || n.id;
    $("insp-sub").textContent = n.subtitle || n.unit || n.path || "";

    const dot = $("insp-dot");
    dot.className = `status-dot ${n.status === "active" ? "active" : n.status === "failed" ? "failed" : n.status === "transition" ? "transition" : ""}`;

    // Badges
    const badgesEl = $("insp-badges");
    badgesEl.textContent = "";
    if (n.tech) badgesEl.appendChild(makePill(n.tech, "pill-mono"));
    for (const b of n.badges || []) {
      const cls = b === "critic" ? "pill-danger" : b === "monitor" ? "pill-warn" : b === "custom" ? "pill-custom" : "";
      badgesEl.appendChild(makePill(b, cls));
    }

    // Description
    const descEl = $("insp-desc");
    if (n.description) {
      descEl.textContent = n.description;
      descEl.classList.remove("hidden");
    } else {
      descEl.classList.add("hidden");
    }

    // Actions (only for controllable systemd units)
    const actionsEl = $("insp-actions");
    actionsEl.textContent = "";
    if (n.unit && n.unit.endsWith(".service")) {
      actionsEl.classList.remove("hidden");
      const isBusy = state.busyUnits.has(n.unit);
      const isActive = n.status === "active";

      if (!isActive) {
        const b = document.createElement("button");
        b.className = "btn btn-start btn-sm";
        b.textContent = isBusy ? "..." : "Start";
        b.disabled = isBusy;
        b.addEventListener("click", () => runServiceAction(n, "start"));
        actionsEl.appendChild(b);
      } else {
        const b = document.createElement("button");
        b.className = "btn btn-danger btn-sm";
        b.textContent = isBusy ? "..." : "Stop";
        b.disabled = isBusy || n.is_self;
        b.addEventListener("click", () => runServiceAction(n, "stop"));
        actionsEl.appendChild(b);
      }

      const rBtn = document.createElement("button");
      rBtn.className = "btn btn-sm";
      rBtn.textContent = "Restart";
      rBtn.disabled = isBusy;
      rBtn.addEventListener("click", () => runServiceAction(n, "restart"));
      actionsEl.appendChild(rBtn);

      const lBtn = document.createElement("button");
      lBtn.className = "btn btn-ghost btn-sm";
      lBtn.textContent = "Loguri";
      lBtn.addEventListener("click", () => openLogs(n.unit));
      actionsEl.appendChild(lBtn);
    } else {
      actionsEl.classList.add("hidden");
    }

    // Meta key-value pairs
    const metaEl = $("insp-meta");
    metaEl.textContent = "";
    const addMeta = (k, v) => {
      if (!v) return;
      const dt = document.createElement("dt");
      dt.textContent = k;
      const dd = document.createElement("dd");
      dd.textContent = v;
      metaEl.append(dt, dd);
    };

    const statusStr = n.sub_state ? `${n.status} (${n.sub_state})` : n.status;
    addMeta("Stare", statusStr);
    if (n.ports && n.ports.length) addMeta("Porturi", n.ports.join(", "));
    if (n.domains && n.domains.length) addMeta("Domenii", n.domains.join(", "));
    if (n.memory_bytes > 0) addMeta("RAM", formatBytes(n.memory_bytes));
    if (n.memory_max) addMeta("Limită RAM", n.memory_max);
    if (n.pid > 0) addMeta("PID", String(n.pid));
    if (n.status === "active" && n.active_since > 0) {
      const up = Math.floor(Date.now() / 1000) - n.active_since;
      if (up >= 0) addMeta("Uptime", formatDuration(up));
    }
    if (n.user) addMeta("Utilizator", n.user);
    if (n.work_dir) addMeta("Director", n.work_dir);
    if (n.path) addMeta("Cale", n.path);
    if (n.schedule) addMeta("Program", n.schedule);

    if (n.details) {
      for (const [k, v] of Object.entries(n.details)) {
        if (["unitate", "director", "cale", "limita_ram", "utilizator"].includes(k)) continue;
        addMeta(formatDetailKey(k), v);
      }
    }

    // Connections
    const allNodes = new Map((state.graph.nodes || []).map((x) => [x.id, x]));
    const allEdges = state.graph.edges || [];
    const inbound = allEdges.filter((e) => e.to === nodeId);
    const outbound = allEdges.filter((e) => e.from === nodeId);

    $("insp-in-cnt").textContent = String(inbound.length);
    $("insp-out-cnt").textContent = String(outbound.length);

    renderConnList($("insp-in-list"), inbound, true, allNodes);
    renderConnList($("insp-out-list"), outbound, false, allNodes);
  }

  function renderConnList(ul, edges, isInbound, allNodes) {
    ul.textContent = "";
    if (edges.length === 0) {
      const li = document.createElement("li");
      li.className = "conn-empty";
      li.textContent = "Nicio conexiune";
      ul.appendChild(li);
      return;
    }

    for (const e of edges) {
      const otherId = isInbound ? e.from : e.to;
      const other = allNodes.get(otherId);
      if (!other) continue;

      const li = document.createElement("li");
      li.className = "conn-item";
      li.title = e.detail || `${e.from} → ${e.to}`;
      li.addEventListener("click", () => {
        selectNode(otherId);
        centerOnNode(otherId);
      });

      const left = document.createElement("div");
      left.className = "conn-left";

      const dot = document.createElement("span");
      dot.className = `l-dot st-${other.status === "active" ? "active" : other.status === "failed" ? "failed" : other.status === "static" ? "static" : "inactive"}`;

      const name = document.createElement("span");
      name.className = "conn-name";
      name.textContent = other.label || other.id;

      left.append(dot, name);

      const lbl = document.createElement("span");
      lbl.className = "conn-edge-lbl";
      lbl.textContent = e.label || e.kind;

      li.append(left, lbl);
      ul.appendChild(li);
    }
  }

  function makePill(text, extraClass = "") {
    const s = document.createElement("span");
    s.className = `pill ${extraClass}`.trim();
    s.textContent = text;
    return s;
  }

  /* ---------------- Service Actions & Logs ---------------- */

  function runServiceAction(node, action) {
    if (action === "stop" && node.is_critical) {
      openConfirm(
        `Oprești serviciul critic ${node.unit}?`,
        `Atenție: ${node.unit} este un serviciu critic de sistem. Oprirea lui îți poate întrerupe accesul SSH sau rețeaua.`,
        () => executeServiceAction(node, action)
      );
      return;
    }
    if (action === "restart" && node.is_self) {
      openConfirm(
        `Repornești ${node.unit}?`,
        "Interfața de monitorizare se va deconecta câteva secunde până revine online.",
        () => executeServiceAction(node, action)
      );
      return;
    }
    executeServiceAction(node, action);
  }

  async function executeServiceAction(node, action) {
    state.busyUnits.add(node.unit);
    if (state.selectedId === node.id) renderInspector(node.id);
    try {
      const res = await api(`/api/services/${encodeURIComponent(node.unit)}/action`, {
        method: "POST",
        body: { action },
      });
      const labels = { start: "pornit", stop: "oprit", restart: "repornit" };
      toast(res.message || `${node.label} a fost ${labels[action] || action}.`, "ok");
      await loadTopology();
    } catch (err) {
      toast(err.message, "err");
    } finally {
      state.busyUnits.delete(node.unit);
      if (state.selectedId === node.id) renderInspector(node.id);
    }
  }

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

  /* ---------------- Export Standalone SVG ---------------- */

  function exportSVG() {
    if (state.positions.size === 0) return;

    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const p of state.positions.values()) {
      if (p.x - 40 < minX) minX = p.x - 40;
      if (p.y - 60 < minY) minY = p.y - 60;
      if (p.x + NODE_W + 40 > maxX) maxX = p.x + NODE_W + 40;
      if (p.y + NODE_H + 40 > maxY) maxY = p.y + NODE_H + 40;
    }
    const w = Math.ceil(maxX - minX);
    const h = Math.ceil(maxY - minY);

    const clone = $("graph-svg").cloneNode(true);
    clone.setAttribute("xmlns", SVG_NS);
    clone.setAttribute("width", String(w));
    clone.setAttribute("height", String(h));
    clone.setAttribute("viewBox", `${minX} ${minY} ${w} ${h}`);

    const vp = clone.querySelector("#viewport-group");
    if (vp) vp.removeAttribute("transform");

    // Dark background rect for standalone viewer
    const bg = svgEl("rect", { x: minX, y: minY, width: w, height: h, fill: "#080b11" });
    clone.insertBefore(bg, clone.firstChild);

    // Inline key styles for standalone viewing outside the web app
    const styleEl = svgEl("style");
    styleEl.textContent = `
      .lane-bg { fill: rgba(18,23,34,0.45); stroke: #232d40; stroke-dasharray: 4 4; }
      .lane-title { fill: #64748b; font-family: sans-serif; font-size: 11px; font-weight: 600; text-transform: uppercase; }
      .edge-path { fill: none; stroke-width: 1.8; opacity: 0.82; }
      .edge-flow { display: none; }
      .edge-http, .edge-proxy { stroke: #3b82f6; }
      .edge-ws { stroke: #06b6d4; }
      .edge-tcp { stroke: #22d3ee; }
      .edge-db { stroke: #a855f7; }
      .edge-storage { stroke: #8b5cf6; }
      .edge-static { stroke: #14b8a6; stroke-dasharray: 6 4; }
      .edge-timer { stroke: #f59e0b; stroke-dasharray: 5 4; }
      .edge-backup { stroke: #f97316; stroke-dasharray: 6 4; }
      .edge-ssh { stroke: #22c55e; stroke-dasharray: 3 4; }
      .edge-external { stroke: #ec4899; stroke-dasharray: 6 4; }
      .edge-systemd { stroke: #64748b; stroke-dasharray: 4 4; }
      .marker-http, .marker-proxy { fill: #3b82f6; }
      .marker-ws { fill: #06b6d4; }
      .marker-tcp { fill: #22d3ee; }
      .marker-db { fill: #a855f7; }
      .marker-storage { fill: #8b5cf6; }
      .marker-static { fill: #14b8a6; }
      .marker-timer { fill: #f59e0b; }
      .marker-backup { fill: #f97316; }
      .marker-ssh { fill: #22c55e; }
      .marker-external { fill: #ec4899; }
      .marker-systemd { fill: #64748b; }
      .edge-label-bg { fill: #0d121c; stroke: #232d40; }
      .edge-label-text { fill: #94a3b8; font-family: monospace; font-size: 10px; text-anchor: middle; dominant-baseline: central; }
      .node-card-bg { fill: #121722; stroke: #243045; stroke-width: 1.2; }
      .status-failed .node-card-bg { stroke: #f43f5e; fill: #1d121a; }
      .accent-domain, .accent-ingress { fill: #38bdf8; }
      .accent-proxy { fill: #3b82f6; }
      .accent-service { fill: #22c55e; }
      .accent-database { fill: #a855f7; }
      .accent-storage { fill: #8b5cf6; }
      .accent-static { fill: #14b8a6; }
      .accent-timer { fill: #f59e0b; }
      .accent-external { fill: #ec4899; }
      .accent-system { fill: #64748b; }
      .node-dot-active { fill: #22c55e; }
      .node-dot-failed { fill: #f43f5e; }
      .node-dot-transition { fill: #f59e0b; }
      .node-dot-inactive { fill: #64748b; }
      .node-dot-static { fill: #14b8a6; }
      .node-dot-external { fill: #ec4899; }
      .node-title { fill: #e6edf6; font-family: sans-serif; font-size: 13px; font-weight: 600; }
      .node-sub { fill: #8b9bb4; font-family: monospace; font-size: 10.5px; }
      .node-meta { fill: #6e809e; font-family: monospace; font-size: 10px; }
      .node-tech-bg { fill: #1b2436; stroke: #2a3750; }
      .node-tech-text { fill: #93c5fd; font-family: monospace; font-size: 9.5px; text-anchor: end; }
      .node-port-bg { fill: rgba(59,130,246,0.16); stroke: rgba(59,130,246,0.35); }
      .node-port-text { fill: #93c5fd; font-family: monospace; font-size: 9.5px; }
      .node-lock-text { fill: #86efac; font-family: monospace; font-size: 9.5px; text-anchor: end; }
    `;
    clone.insertBefore(styleEl, clone.firstChild);

    const xml = new XMLSerializer().serializeToString(clone);
    const blob = new Blob([xml], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const host = (state.graph && state.graph.hostname) || "vps";
    a.href = url;
    a.download = `harta-servicii-${host}.svg`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast("Harta a fost exportată ca SVG.");
  }

  /* ---------------- Event Bindings ---------------- */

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
        state.demo = Boolean(res.demo);
        showApp();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
      } finally {
        btn.disabled = false;
        btn.textContent = "Intră în hartă";
      }
    });

    $("btn-logout").addEventListener("click", async () => {
      try {
        await api("/api/auth/logout", { method: "POST" });
      } catch (_) {}
      showLogin();
    });

    $("btn-refresh").addEventListener("click", () => loadTopology());
    $("btn-export").addEventListener("click", exportSVG);

    $("btn-autorefresh").addEventListener("click", () => {
      state.autoRefresh = !state.autoRefresh;
      $("autorefresh-dot").classList.toggle("on", state.autoRefresh);
      $("autorefresh-label").textContent = state.autoRefresh ? "Auto 10s" : "Pauză";
      if (state.autoRefresh) {
        startAutoRefresh();
        loadTopology(true);
      } else {
        stopAutoRefresh();
      }
    });

    document.querySelectorAll(".filter-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        state.category = chip.dataset.cat;
        document.querySelectorAll(".filter-chip").forEach((c) => c.classList.toggle("active", c === chip));
        recomputeAndRender(true);
      });
    });

    $("chk-system").addEventListener("change", (e) => {
      state.includeSystem = e.target.checked;
      state.hasFittedOnce = false;
      loadTopology();
    });

    $("map-search").addEventListener("input", (e) => {
      state.search = e.target.value;
      applyHighlightAndSearch();
    });

    $("map-search").addEventListener("keydown", (e) => {
      if (e.key === "Enter" && state.search.trim()) {
        const q = state.search.trim().toLowerCase();
        const found = state.visibleNodes.find((n) =>
          `${n.label} ${n.subtitle || ""} ${n.unit || ""} ${(n.ports || []).join(" ")} ${(n.domains || []).join(" ")}`.toLowerCase().includes(q)
        );
        if (found) {
          selectNode(found.id);
          centerOnNode(found.id);
        }
      }
    });

    // Zoom & layout controls
    $("btn-zoom-in").addEventListener("click", () => zoomAt(1.2));
    $("btn-zoom-out").addEventListener("click", () => zoomAt(1 / 1.2));
    $("btn-fit").addEventListener("click", fitToScreen);
    $("btn-reset-layout").addEventListener("click", () => {
      state.customPositions.clear();
      recomputeAndRender(true);
      toast("Pozițiile nodurilor au fost resetate.");
    });

    // Legend collapse
    $("legend-toggle").addEventListener("click", () => {
      const box = $("legend-box");
      const collapsed = box.classList.toggle("collapsed");
      $("legend-toggle").textContent = collapsed ? "+" : "−";
    });

    // Inspector close
    $("insp-close").addEventListener("click", closeInspector);

    // Canvas pan & wheel zoom
    const wrap = $("canvas-wrap");
    wrap.addEventListener("pointerdown", (ev) => {
      if (ev.button !== 0) return;
      state.panning = true;
      state.panStart = {
        x: ev.clientX,
        y: ev.clientY,
        tx: state.transform.x,
        ty: state.transform.y,
        moved: false,
      };
      wrap.classList.add("panning");
    });

    window.addEventListener("pointermove", (ev) => {
      if (state.draggingNode) {
        const world = clientToWorld(ev.clientX, ev.clientY);
        const nx = Math.round(world.x - state.dragOffset.x);
        const ny = Math.round(world.y - state.dragOffset.y);
        const prev = state.positions.get(state.draggingNode.id);
        if (prev && (Math.abs(nx - prev.x) > 2 || Math.abs(ny - prev.y) > 2)) {
          state.dragMoved = true;
        }
        state.positions.set(state.draggingNode.id, { x: nx, y: ny });
        state.customPositions.set(state.draggingNode.id, { x: nx, y: ny });
        state.draggingNode.el.setAttribute("transform", `translate(${nx}, ${ny})`);
        updateConnectedEdges(state.draggingNode.id);
        return;
      }

      if (state.panning) {
        const dx = ev.clientX - state.panStart.x;
        const dy = ev.clientY - state.panStart.y;
        if (Math.abs(dx) > 3 || Math.abs(dy) > 3) state.panStart.moved = true;
        state.transform.x = state.panStart.tx + dx;
        state.transform.y = state.panStart.ty + dy;
        applyViewportTransform();
      }
    });

    window.addEventListener("pointerup", () => {
      if (state.draggingNode) {
        const { id, el } = state.draggingNode;
        el.classList.remove("dragging");
        state.draggingNode = null;
        if (!state.dragMoved) {
          selectNode(id);
        }
        return;
      }

      if (state.panning) {
        const moved = state.panStart.moved;
        state.panning = false;
        wrap.classList.remove("panning");
        if (!moved) {
          closeInspector();
        }
      }
    });

    wrap.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
      zoomAt(factor, ev.clientX, ev.clientY);
    }, { passive: false });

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

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (!state.authenticated) return;
      const tag = (e.target && e.target.tagName) || "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if (e.key === "Escape") {
        closeLogs();
        closeConfirm();
        closeInspector();
        return;
      }
      if (typing) return;
      if (e.key === "/") {
        e.preventDefault();
        $("map-search").focus();
      } else if (e.key === "r" || e.key === "R") {
        loadTopology();
      } else if (e.key === "f" || e.key === "F") {
        fitToScreen();
      } else if (e.key === "+" || e.key === "=") {
        zoomAt(1.2);
      } else if (e.key === "-") {
        zoomAt(1 / 1.2);
      }
    });
  }

  /* ---------------- Formatters ---------------- */

  function truncate(s, max) {
    if (!s || s.length <= max) return s || "";
    return s.slice(0, Math.max(1, max - 1)) + "…";
  }

  function formatShortPort(raw) {
    if (!raw) return "";
    const idx = raw.lastIndexOf(":");
    if (idx >= 0) return ":" + raw.slice(idx + 1);
    return ":" + raw;
  }

  function formatDetailKey(k) {
    const map = {
      domeniu: "Domeniu",
      destinatie: "Destinație",
      baze_de_date: "Baze de date",
      fisier: "Fișier DB",
      tip: "Tip",
      host: "Host extern",
      pornire: "Boot",
      comanda: "ExecStart",
      tunel: "Comandă SSH",
      tinta: "Țintă",
      program: "Program",
      urmatoarea_rulare: "Următoarea rulare",
      ultima_rulare: "Ultima rulare",
    };
    return map[k] || k;
  }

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
