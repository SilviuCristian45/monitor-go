import * as THREE from "./vendor/three.module.min.js";

(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  /* ---------------- Constants & Palette ---------------- */

  const STATUS_COLORS = {
    active: 0x22c55e,
    failed: 0xf43f5e,
    transition: 0xf59e0b,
    inactive: 0x64748b,
    static: 0x38bdf8,
    external: 0xf472b6,
  };

  const STATUS_CSS = {
    active: "#22c55e",
    failed: "#f43f5e",
    transition: "#f59e0b",
    inactive: "#64748b",
    static: "#38bdf8",
    external: "#f472b6",
  };

  const EDGE_COLORS = {
    http: 0x38bdf8,
    proxy: 0x60a5fa,
    ws: 0x34d399,
    tcp: 0x94a3b8,
    db: 0xa855f7,
    storage: 0x14b8a6,
    static: 0x2dd4bf,
    timer: 0xf59e0b,
    backup: 0xfb923c,
    ssh: 0xfacc15,
    external: 0xf472b6,
    systemd: 0x818cf8,
  };

  const KIND_LABELS = {
    domain: "Domeniu",
    ingress: "Intrare",
    proxy: "Proxy",
    service: "Serviciu",
    database: "Bază de date",
    storage: "Stocare",
    static: "Static",
    timer: "Timer",
    external: "Extern",
    system: "Sistem",
  };

  const CAMERA_MODES = [
    { id: "follow", label: "Robot", dist: 10.5, pitch: 0.46, heightOffset: 1.5 },
    { id: "overview", label: "Panoramic", dist: 24, pitch: 0.92, heightOffset: 0.8 },
    { id: "close", label: "Aproape", dist: 5.8, pitch: 0.28, heightOffset: 1.45 },
  ];

  /* ---------------- Application State ---------------- */

  const state = {
    authenticated: false,
    demo: false,
    includeSystem: false,
    autoRefresh: true,
    refreshTimer: null,
    graph: null,
    selectedId: null,
    nearbyId: null,
    busyUnits: new Set(),
    activeLogUnit: null,
    rawLogs: "",
    confirmCallback: null,
    cameraModeIdx: 0,
    cameraYaw: 0,
    cameraPitch: CAMERA_MODES[0].pitch,
    cameraDist: CAMERA_MODES[0].dist,
    isDragging: false,
    dragMoved: false,
    dragStart: { x: 0, y: 0 },
    keys: new Set(),
    autopilotTarget: null, // { x, z, lookAt: {x, z}, nodeId }
  };

  /* ---------------- Three.js World State ---------------- */

  let renderer, scene, camera, clock;
  let worldGroup = null;
  let cablesGroup = null;
  let robot = null;
  let robotPhysics = {
    pos: new THREE.Vector3(0, 0, 16),
    vel: new THREE.Vector3(0, 0, 0),
    yaw: Math.PI, // facing -Z into the building
    grounded: true,
    coyoteTimer: 0,
    walkCycle: 0,
    squash: 1,
  };

  let buildingBounds = { minX: -24, maxX: 24, minZ: -24, maxZ: 20 };
  let zones = []; // { name, color, minX, maxX, minZ, maxZ }
  let colliders = []; // { minX, maxX, minZ, maxZ, maxY }
  let rackEntries = new Map(); // nodeId -> { node, group, pos, size, interactPos, hitMeshes, ledMeshes, glowPad, dbBays }
  let cableEntries = []; // { edge, mesh, baseColor, packets: [{mesh, t, speed}], curve }
  let animatedProps = []; // spinning fans, timer gears, blinking LEDs
  let jumpParticles = [];
  let raycaster = new THREE.Raycaster();
  let pointerNDC = new THREE.Vector2();
  let animFrameId = null;

  /* ---------------- API Helpers ---------------- */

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

  function escapeHTML(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return "—";
    const mb = bytes / (1024 * 1024);
    if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
    return `${(mb / 1024).toFixed(2)} GB`;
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
    initThreeIfNeeded();
    loadTopology();
    startAutoRefresh();
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    if (!state.autoRefresh) return;
    state.refreshTimer = setInterval(() => {
      if (document.visibilityState === "visible" && state.authenticated) {
        loadTopology(true);
      }
    }, 15000);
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
      const isFirstLoad = !state.graph;
      state.graph = data;
      state.demo = Boolean(data.demo);
      $("host-badge").textContent = data.hostname || "localhost";
      $("demo-badge").classList.toggle("hidden", !state.demo);
      $("world-error").classList.add("hidden");

      updateStats(data);
      rebuildWorld(data, isFirstLoad);
      $("world-loading").classList.add("hidden");

      if (state.selectedId) {
        if (rackEntries.has(state.selectedId)) {
          renderInspector(state.selectedId);
        } else {
          closeInspector();
        }
      }
    } catch (err) {
      $("world-loading").classList.add("hidden");
      if (!silent) {
        $("world-error").textContent = err.message;
        $("world-error").classList.remove("hidden");
      }
    }
  }

  function updateStats(data) {
    const s = data.summary || {};
    $("stat-racks").textContent = `${(data.nodes || []).length} noduri 3D`;
    $("stat-cables").textContent = `${(data.edges || []).length} cabluri`;
    const failedEl = $("stat-failed");
    if (s.failed > 0) {
      failedEl.textContent = `${s.failed} eșuate`;
      failedEl.classList.remove("hidden");
    } else {
      failedEl.classList.add("hidden");
    }
  }

  /* ---------------- Three.js Initialization ---------------- */

  function initThreeIfNeeded() {
    if (renderer) return;

    const canvas = $("world-canvas");
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.12;

    scene = new THREE.Scene();
    scene.background = new THREE.Color(0x0b101b);
    scene.fog = new THREE.FogExp2(0x0b101b, 0.014);

    camera = new THREE.PerspectiveCamera(52, 1, 0.2, 160);
    clock = new THREE.Clock();

    // Crisp stylized low-poly lighting
    const hemi = new THREE.HemisphereLight(0xb8dcff, 0x1a2234, 1.05);
    scene.add(hemi);

    const dirLight = new THREE.DirectionalLight(0xeef6ff, 1.25);
    dirLight.position.set(18, 32, 22);
    dirLight.castShadow = true;
    dirLight.shadow.mapSize.set(2048, 2048);
    dirLight.shadow.camera.near = 2;
    dirLight.shadow.camera.far = 95;
    dirLight.shadow.camera.left = -38;
    dirLight.shadow.camera.right = 38;
    dirLight.shadow.camera.top = 38;
    dirLight.shadow.camera.bottom = -38;
    dirLight.shadow.bias = -0.0005;
    scene.add(dirLight);

    const rimLight = new THREE.DirectionalLight(0x38bdf8, 0.45);
    rimLight.position.set(-22, 14, -18);
    scene.add(rimLight);

    const warmAccent = new THREE.PointLight(0xa855f7, 0.65, 34);
    warmAccent.position.set(-8, 7, -14);
    scene.add(warmAccent);

    robot = buildRobot();
    scene.add(robot.root);

    handleResize();
    window.addEventListener("resize", handleResize);

    if (!animFrameId) {
      animate();
    }
  }

  function handleResize() {
    if (!renderer || !camera) return;
    const stage = $("world-stage");
    const w = stage.clientWidth || window.innerWidth;
    const h = stage.clientHeight || window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
  }

  /* ---------------- Canvas Textures (Crisp Low-Poly Signs & Floor) ---------------- */

  function makeFloorTexture() {
    const c = document.createElement("canvas");
    c.width = 256;
    c.height = 256;
    const ctx = c.getContext("2d");

    ctx.fillStyle = "#141b29";
    ctx.fillRect(0, 0, 256, 256);

    // Raised datacenter tile grid
    ctx.strokeStyle = "#1f2a40";
    ctx.lineWidth = 4;
    ctx.strokeRect(2, 2, 252, 252);

    ctx.strokeStyle = "rgba(56, 189, 248, 0.08)";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(128, 0);
    ctx.lineTo(128, 256);
    ctx.moveTo(0, 128);
    ctx.lineTo(256, 128);
    ctx.stroke();

    // Corner rivets
    ctx.fillStyle = "#293752";
    for (const x of [12, 244]) {
      for (const y of [12, 244]) {
        ctx.fillRect(x - 2, y - 2, 4, 4);
      }
    }

    const tex = new THREE.CanvasTexture(c);
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function makeRackLabelTexture(title, subtitle, status, dbTag) {
    const c = document.createElement("canvas");
    c.width = 512;
    c.height = 170;
    const ctx = c.getContext("2d");

    // Dark brushed metal plate
    ctx.fillStyle = "#0e1524";
    ctx.fillRect(0, 0, 512, 170);

    const accent = STATUS_CSS[status] || "#38bdf8";
    ctx.strokeStyle = accent;
    ctx.lineWidth = 6;
    ctx.strokeRect(4, 4, 504, 162);

    // Top accent strip
    ctx.fillStyle = accent;
    ctx.fillRect(4, 4, 504, 10);

    // Status LED dot
    ctx.beginPath();
    ctx.arc(34, 56, 11, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();

    // Main title
    ctx.fillStyle = "#f8fafc";
    ctx.font = "bold 36px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    const clippedTitle = title.length > 21 ? title.slice(0, 20) + "…" : title;
    ctx.fillText(clippedTitle, 58, 68);

    // Subtitle (port / tech)
    ctx.fillStyle = "#94a3b8";
    ctx.font = "22px ui-monospace, SFMono-Regular, Menlo, monospace";
    const clippedSub = subtitle.length > 34 ? subtitle.slice(0, 33) + "…" : subtitle;
    ctx.fillText(clippedSub, 24, 110);

    // Mounted DB tag pill if present
    if (dbTag) {
      ctx.fillStyle = "rgba(168, 85, 247, 0.25)";
      ctx.fillRect(20, 122, 472, 34);
      ctx.strokeStyle = "#a855f7";
      ctx.lineWidth = 2;
      ctx.strokeRect(20, 122, 472, 34);
      ctx.fillStyle = "#e9d5ff";
      ctx.font = "bold 20px ui-monospace, SFMono-Regular, Menlo, monospace";
      const clippedDb = dbTag.length > 34 ? dbTag.slice(0, 33) + "…" : dbTag;
      ctx.fillText("DB: " + clippedDb, 32, 146);
    }

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function makeDBBayTexture(dbLabel, engineLabel) {
    const c = document.createElement("canvas");
    c.width = 384;
    c.height = 112;
    const ctx = c.getContext("2d");

    ctx.fillStyle = "#1d1230";
    ctx.fillRect(0, 0, 384, 112);

    ctx.strokeStyle = "#c084fc";
    ctx.lineWidth = 5;
    ctx.strokeRect(3, 3, 378, 106);

    // Glowing DB cylinders icon
    ctx.fillStyle = "#a855f7";
    ctx.fillRect(18, 22, 18, 68);
    ctx.fillStyle = "#e9d5ff";
    ctx.fillRect(21, 30, 12, 8);
    ctx.fillRect(21, 50, 12, 8);
    ctx.fillRect(21, 70, 12, 8);

    ctx.fillStyle = "#c4b5fd";
    ctx.font = "bold 19px ui-monospace, SFMono-Regular, Menlo, monospace";
    ctx.fillText(engineLabel.toUpperCase(), 50, 42);

    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 28px ui-monospace, SFMono-Regular, Menlo, monospace";
    const clipped = dbLabel.length > 18 ? dbLabel.slice(0, 17) + "…" : dbLabel;
    ctx.fillText(clipped, 50, 82);

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  function makeZoneSignTexture(title, accentHex) {
    const c = document.createElement("canvas");
    c.width = 640;
    c.height = 110;
    const ctx = c.getContext("2d");

    ctx.fillStyle = "rgba(11, 16, 27, 0.92)";
    ctx.fillRect(0, 0, 640, 110);
    ctx.strokeStyle = accentHex;
    ctx.lineWidth = 6;
    ctx.strokeRect(4, 4, 632, 102);

    ctx.fillStyle = accentHex;
    ctx.fillRect(14, 18, 10, 74);

    ctx.fillStyle = "#f1f5f9";
    ctx.font = "bold 36px -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(title, 330, 56);

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  /* ---------------- Low-Poly Robot Builder ---------------- */

  function buildRobot() {
    const root = new THREE.Group();
    const bodyPivot = new THREE.Group();
    root.add(bodyPivot);

    const matArmor = new THREE.MeshStandardMaterial({ color: 0xe2e8f0, roughness: 0.45, metalness: 0.25, flatShading: true });
    const matDark = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.6, metalness: 0.4, flatShading: true });
    const matAccent = new THREE.MeshStandardMaterial({ color: 0x38bdf8, roughness: 0.3, metalness: 0.2, flatShading: true });
    const matVisor = new THREE.MeshStandardMaterial({ color: 0x0f172a, roughness: 0.2, metalness: 0.7, flatShading: true });
    const matEye = new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x38bdf8, emissiveIntensity: 1.8, flatShading: true });
    const matThruster = new THREE.MeshStandardMaterial({ color: 0xf59e0b, emissive: 0xf97316, emissiveIntensity: 0.2, flatShading: true });

    // Torso
    const torso = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.72, 0.52), matArmor);
    torso.position.y = 0.88;
    torso.castShadow = true;
    bodyPivot.add(torso);

    // Chest screen
    const chestScreen = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.28, 0.06), matVisor);
    chestScreen.position.set(0, 0.92, 0.26);
    bodyPivot.add(chestScreen);

    const chestBar = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.08, 0.07), matEye);
    chestBar.position.set(0, 0.92, 0.265);
    bodyPivot.add(chestBar);

    // Waist joint
    const waist = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.28, 0.16, 6), matDark);
    waist.position.y = 0.46;
    bodyPivot.add(waist);

    // Backpack thruster
    const pack = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.5, 0.24), matDark);
    pack.position.set(0, 0.9, -0.34);
    pack.castShadow = true;
    bodyPivot.add(pack);

    const thrusterL = new THREE.Mesh(new THREE.ConeGeometry(0.1, 0.2, 6), matThruster);
    thrusterL.position.set(-0.14, 0.62, -0.35);
    bodyPivot.add(thrusterL);
    const thrusterR = thrusterL.clone();
    thrusterR.position.x = 0.14;
    bodyPivot.add(thrusterR);

    // Head group
    const headGroup = new THREE.Group();
    headGroup.position.set(0, 1.46, 0);
    bodyPivot.add(headGroup);

    const head = new THREE.Mesh(new THREE.BoxGeometry(0.68, 0.48, 0.54), matArmor);
    head.castShadow = true;
    headGroup.add(head);

    const visor = new THREE.Mesh(new THREE.BoxGeometry(0.56, 0.26, 0.08), matVisor);
    visor.position.set(0, 0.02, 0.25);
    headGroup.add(visor);

    const eyeL = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.1, 0.05), matEye);
    eyeL.position.set(-0.14, 0.03, 0.28);
    headGroup.add(eyeL);

    const eyeR = eyeL.clone();
    eyeR.position.x = 0.14;
    headGroup.add(eyeR);

    // Ears
    const earL = new THREE.Mesh(new THREE.CylinderGeometry(0.1, 0.1, 0.1, 6), matAccent);
    earL.rotation.z = Math.PI / 2;
    earL.position.set(-0.37, 0.02, 0);
    headGroup.add(earL);
    const earR = earL.clone();
    earR.position.x = 0.37;
    headGroup.add(earR);

    // Antenna
    const antStem = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.03, 0.28, 5), matDark);
    antStem.position.set(0, 0.35, 0);
    headGroup.add(antStem);

    const antTip = new THREE.Mesh(new THREE.OctahedronGeometry(0.09, 0), matEye);
    antTip.position.set(0, 0.52, 0);
    headGroup.add(antTip);

    // Arms
    const armLPivot = new THREE.Group();
    armLPivot.position.set(-0.48, 1.12, 0);
    bodyPivot.add(armLPivot);
    const armL = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.52, 0.18), matAccent);
    armL.position.y = -0.22;
    armL.castShadow = true;
    armLPivot.add(armL);

    const armRPivot = new THREE.Group();
    armRPivot.position.set(0.48, 1.12, 0);
    bodyPivot.add(armRPivot);
    const armR = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.52, 0.18), matAccent);
    armR.position.y = -0.22;
    armR.castShadow = true;
    armRPivot.add(armR);

    // Legs
    const legLPivot = new THREE.Group();
    legLPivot.position.set(-0.2, 0.42, 0);
    bodyPivot.add(legLPivot);
    const legL = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.42, 0.24), matDark);
    legL.position.y = -0.21;
    legL.castShadow = true;
    legLPivot.add(legL);

    const legRPivot = new THREE.Group();
    legRPivot.position.set(0.2, 0.42, 0);
    bodyPivot.add(legRPivot);
    const legR = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.42, 0.24), matDark);
    legR.position.y = -0.21;
    legR.castShadow = true;
    legRPivot.add(legR);

    // Subtle light carried by the robot to illuminate racks up close
    const botLight = new THREE.PointLight(0x7dd3fc, 0.85, 8.5);
    botLight.position.set(0, 1.5, 0.7);
    bodyPivot.add(botLight);

    // Soft ground shadow ring
    const ringGeo = new THREE.RingGeometry(0.32, 0.48, 16);
    const ringMat = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.4, side: THREE.DoubleSide });
    const shadowRing = new THREE.Mesh(ringGeo, ringMat);
    shadowRing.rotation.x = -Math.PI / 2;
    shadowRing.position.y = 0.03;
    root.add(shadowRing);

    return {
      root,
      bodyPivot,
      headGroup,
      armLPivot,
      armRPivot,
      legLPivot,
      legRPivot,
      antTip,
      matEye,
      matThruster,
      shadowRing,
    };
  }

  function spawnJumpPuffs(pos, count = 6) {
    const geo = new THREE.OctahedronGeometry(0.12, 0);
    for (let i = 0; i < count; i++) {
      const mat = new THREE.MeshBasicMaterial({
        color: i % 2 === 0 ? 0x38bdf8 : 0xf59e0b,
        transparent: true,
        opacity: 0.85,
      });
      const mesh = new THREE.Mesh(geo, mat);
      const angle = (Math.PI * 2 * i) / count + Math.random() * 0.4;
      mesh.position.set(pos.x + Math.cos(angle) * 0.22, pos.y + 0.15, pos.z + Math.sin(angle) * 0.22);
      scene.add(mesh);
      jumpParticles.push({
        mesh,
        vel: new THREE.Vector3(Math.cos(angle) * 1.6, 0.6 + Math.random() * 1.2, Math.sin(angle) * 1.6),
        life: 0.45,
        maxLife: 0.45,
      });
    }
  }

  /* ---------------- Topology -> 3D Server Building Layout ---------------- */

  function extractServiceDBBays(graph) {
    // Map nodeId -> [{ targetId, dbName, engine }]
    const map = new Map();
    const nodeById = new Map((graph.nodes || []).map((n) => [n.id, n]));

    for (const edge of graph.edges || []) {
      if (edge.kind === "db" || edge.kind === "storage") {
        const target = nodeById.get(edge.to);
        if (!target) continue;
        let dbName = "";
        let engine = target.tech || (edge.kind === "db" ? "Database" : "Storage");

        if (edge.label) {
          // e.g. "PG · replog" or "pg_dump · replog"
          const parts = edge.label.split("·").map((s) => s.trim());
          if (parts.length > 1) {
            dbName = parts[1];
          } else {
            dbName = edge.label;
          }
        }
        if (!dbName || dbName.toLowerCase().includes("postgresql :")) {
          dbName = target.label || target.id;
        }

        if (!map.has(edge.from)) map.set(edge.from, []);
        const list = map.get(edge.from);
        if (!list.some((x) => x.targetId === target.id && x.dbName === dbName)) {
          list.push({ targetId: target.id, dbName, engine, targetLabel: target.label });
        }
      }
    }
    return map;
  }

  function extractPostgresDBNames(graph) {
    const names = [];
    for (const edge of graph.edges || []) {
      if (edge.to === "db:postgresql" && edge.label) {
        const parts = edge.label.split("·").map((s) => s.trim());
        if (parts.length > 1 && parts[1] && !names.includes(parts[1])) {
          names.push(parts[1]);
        }
      }
    }
    return names;
  }

  function clearGroup(grp) {
    if (!grp) return;
    grp.traverse((obj) => {
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if (m.map) m.map.dispose();
          m.dispose();
        }
      }
    });
    scene.remove(grp);
  }

  function rebuildWorld(graph, resetRobotPos) {
    clearGroup(worldGroup);
    clearGroup(cablesGroup);

    worldGroup = new THREE.Group();
    cablesGroup = new THREE.Group();
    scene.add(worldGroup);
    scene.add(cablesGroup);

    rackEntries.clear();
    cableEntries = [];
    colliders = [];
    animatedProps = [];
    zones = [];

    const nodes = graph.nodes || [];
    const edges = graph.edges || [];
    const dbBaysMap = extractServiceDBBays(graph);
    const pgDBNames = extractPostgresDBNames(graph);

    // Partition nodes into architectural zones of the server building
    const entranceNodes = []; // domain, ingress, proxy, ssh
    const appNodes = [];      // service (app/backend)
    const dataNodes = [];     // database, storage, static
    const opsNodes = [];      // timer, backup services, system
    const externalNodes = []; // external APIs

    for (const n of nodes) {
      if (n.kind === "external" || n.category === "external") {
        externalNodes.push(n);
      } else if (n.kind === "database" || n.kind === "storage" || n.kind === "static" || n.category === "data") {
        dataNodes.push(n);
      } else if (n.kind === "timer" || n.category === "ops" || n.kind === "system" || n.category === "system") {
        opsNodes.push(n);
      } else if (n.kind === "domain" || n.kind === "ingress" || n.kind === "proxy" || n.category === "ingress" || n.category === "proxy") {
        entranceNodes.push(n);
      } else {
        appNodes.push(n);
      }
    }

    // Sort appNodes by group then layer so related services (e.g. replog-web, replog-api) stand next to each other!
    appNodes.sort((a, b) => {
      const ga = a.group || "zzz";
      const gb = b.group || "zzz";
      if (ga !== gb) return ga.localeCompare(gb);
      if ((a.layer || 0) !== (b.layer || 0)) return (a.layer || 0) - (b.layer || 0);
      return (a.label || "").localeCompare(b.label || "");
    });

    entranceNodes.sort((a, b) => (a.layer || 0) - (b.layer || 0) || (a.label || "").localeCompare(b.label || ""));
    dataNodes.sort((a, b) => (a.kind === "database" ? -1 : 1) - (b.kind === "database" ? -1 : 1));

    // Layout coordinates
    const placedPositions = new Map(); // id -> { x, z, rotY }

    // 1. Entrance & Proxy Zone (Front: z = 11 .. 15)
    const ingressOnly = entranceNodes.filter((n) => n.kind === "domain" || n.kind === "ingress");
    const proxyOnly = entranceNodes.filter((n) => n.kind !== "domain" && n.kind !== "ingress");

    const placeRow = (list, z, spacingX, rotY = 0) => {
      const totalW = (list.length - 1) * spacingX;
      list.forEach((n, i) => {
        const x = -totalW / 2 + i * spacingX;
        placedPositions.set(n.id, { x, z, rotY });
      });
    };

    placeRow(ingressOnly, 13.5, 4.4, Math.PI);
    placeRow(proxyOnly, 8.6, 5.2, 0);

    // 2. Main Server Hall — Applications & APIs (Center: z = 2.5 down to -N)
    const colsPerRow = Math.min(5, Math.max(3, Math.ceil(Math.sqrt(appNodes.length * 1.4))));
    const appSpacingX = 4.6;
    const appSpacingZ = 5.6;
    const appRows = Math.max(1, Math.ceil(appNodes.length / colsPerRow));
    const appStartZ = 2.4;

    appNodes.forEach((n, idx) => {
      const row = Math.floor(idx / colsPerRow);
      const col = idx % colsPerRow;
      const inThisRow = Math.min(colsPerRow, appNodes.length - row * colsPerRow);
      const rowW = (inThisRow - 1) * appSpacingX;
      const x = -rowW / 2 + col * appSpacingX;
      const z = appStartZ - row * appSpacingZ;
      placedPositions.set(n.id, { x, z, rotY: 0 });
    });

    const backZoneZ = appStartZ - appRows * appSpacingZ - 3.6;

    // 3. Back-Left: Database & Storage Vault
    const dataCols = Math.min(4, Math.max(2, dataNodes.length));
    const dataSpacingX = 4.6;
    const dataBaseX = -Math.max(5.5, (dataCols * dataSpacingX) / 2 + 1.5);
    dataNodes.forEach((n, idx) => {
      const row = Math.floor(idx / dataCols);
      const col = idx % dataCols;
      const x = dataBaseX + col * dataSpacingX;
      const z = backZoneZ - row * 5.2;
      placedPositions.set(n.id, { x, z, rotY: 0 });
    });

    // 4. Back-Right: Ops, Timers & Backups
    const opsCols = Math.min(4, Math.max(2, opsNodes.length));
    const opsSpacingX = 4.4;
    const opsBaseX = Math.max(4.5, 3.2);
    opsNodes.forEach((n, idx) => {
      const row = Math.floor(idx / opsCols);
      const col = idx % opsCols;
      const x = opsBaseX + col * opsSpacingX;
      const z = backZoneZ - row * 5.2;
      placedPositions.set(n.id, { x, z, rotY: 0 });
    });

    // Compute dynamic building bounds before placing external wall alcoves
    let minX = -15, maxX = 15, minZ = backZoneZ - 5, maxZ = 18.5;
    for (const p of placedPositions.values()) {
      minX = Math.min(minX, p.x - 5.5);
      maxX = Math.max(maxX, p.x + 5.5);
      minZ = Math.min(minZ, p.z - 5.5);
      maxZ = Math.max(maxZ, p.z + 5.5);
    }

    // 5. Right Wall Alcove: External APIs (Satellite Uplinks)
    if (externalNodes.length > 0) {
      const extX = maxX + 1.5;
      maxX = extX + 4.8;
      const extSpan = (externalNodes.length - 1) * 4.4;
      const extCenterZ = (appStartZ + backZoneZ) * 0.45;
      externalNodes.forEach((n, i) => {
        const z = extCenterZ + extSpan / 2 - i * 4.4;
        placedPositions.set(n.id, { x: extX, z, rotY: -Math.PI / 2 });
        minZ = Math.min(minZ, z - 4.5);
      });
    }

    buildingBounds = { minX, maxX, minZ, maxZ };

    // Define named zones for HUD & floor strips
    zones = [
      { name: "Hol Intrare & Proxy (Ingress / Caddy)", color: "#38bdf8", minX, maxX, minZ: 5.5, maxZ },
      { name: "Sala Serverelor — Aplicații & API", color: "#22c55e", minX, maxX: externalNodes.length ? maxX - 6.5 : maxX, minZ: backZoneZ + 2.5, maxZ: 5.5 },
      { name: "Camera Baze de Date & Stocare", color: "#a855f7", minX, maxX: 1.5, minZ, maxZ: backZoneZ + 2.5 },
      { name: "Zona Ops, Timere & Backup", color: "#f59e0b", minX: 1.5, maxX: externalNodes.length ? maxX - 6.5 : maxX, minZ, maxZ: backZoneZ + 2.5 },
    ];
    if (externalNodes.length > 0) {
      zones.push({ name: "Portaluri Externe (API Uplinks)", color: "#f472b6", minX: maxX - 6.5, maxX, minZ, maxZ: 5.5 });
    }

    // Build Datacenter Hall Architecture
    buildDatacenterHall(buildingBounds, backZoneZ, externalNodes.length > 0);

    // Build 3D Racks / Towers / Portals for every node
    for (const node of nodes) {
      const placement = placedPositions.get(node.id);
      if (!placement) continue;
      const dbBays = dbBaysMap.get(node.id) || [];
      const entry = buildNodeObject(node, placement, dbBays, pgDBNames);
      worldGroup.add(entry.group);
      rackEntries.set(node.id, entry);
    }

    // Build 3D Overhead Fiber Cables & Animated Packets
    buildCables(edges);

    // Place robot near entrance on first load
    if (resetRobotPos) {
      resetRobotToEntrance();
    }

    updateSearchDropdown("");
  }

  function resetRobotToEntrance() {
    robotPhysics.pos.set(0, 0, Math.min(buildingBounds.maxZ - 2.2, 16.5));
    robotPhysics.vel.set(0, 0, 0);
    robotPhysics.yaw = Math.PI;
    robotPhysics.grounded = true;
    state.autopilotTarget = null;
    state.cameraYaw = 0;
  }

  /* ---------------- Datacenter Hall Architecture ---------------- */

  function buildDatacenterHall(b, backZoneZ, hasExternal) {
    const width = b.maxX - b.minX;
    const depth = b.maxZ - b.minZ;
    const cx = (b.minX + b.maxX) / 2;
    const cz = (b.minZ + b.maxZ) / 2;
    const wallH = 7.4;

    // Raised datacenter floor
    const floorTex = makeFloorTexture();
    floorTex.repeat.set(Math.round(width / 2), Math.round(depth / 2));
    const floorMat = new THREE.MeshStandardMaterial({
      map: floorTex,
      roughness: 0.72,
      metalness: 0.18,
    });
    const floor = new THREE.Mesh(new THREE.PlaneGeometry(width, depth), floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(cx, 0, cz);
    floor.receiveShadow = true;
    worldGroup.add(floor);

    // Subtle colored zone carpets / floor guide borders
    for (const z of zones) {
      const zw = z.maxX - z.minX - 1.2;
      const zd = z.maxZ - z.minZ - 1.2;
      if (zw <= 1 || zd <= 1) continue;
      const stripMat = new THREE.MeshBasicMaterial({
        color: new THREE.Color(z.color),
        transparent: true,
        opacity: 0.16,
      });
      const borderH = 0.025;
      const borderT = 0.14;
      const zcx = (z.minX + z.maxX) / 2;
      const zcz = (z.minZ + z.maxZ) / 2;

      const topEdge = new THREE.Mesh(new THREE.BoxGeometry(zw, borderH, borderT), stripMat);
      topEdge.position.set(zcx, borderH / 2, z.minZ + 0.6);
      worldGroup.add(topEdge);

      const botEdge = topEdge.clone();
      botEdge.position.z = z.maxZ - 0.6;
      worldGroup.add(botEdge);
    }

    // Perimeter low-poly walls (lower solid dado + upper glass windows)
    const wallMat = new THREE.MeshStandardMaterial({ color: 0x161f30, roughness: 0.8, metalness: 0.2, flatShading: true });
    const glassMat = new THREE.MeshStandardMaterial({
      color: 0x1e3a5f,
      roughness: 0.15,
      metalness: 0.4,
      transparent: true,
      opacity: 0.28,
    });
    const pillarMat = new THREE.MeshStandardMaterial({ color: 0x24324a, roughness: 0.6, metalness: 0.35, flatShading: true });

    const makeWall = (x, z, w, d) => {
      const dado = new THREE.Mesh(new THREE.BoxGeometry(w, 2.2, d), wallMat);
      dado.position.set(x, 1.1, z);
      dado.receiveShadow = true;
      worldGroup.add(dado);

      const glass = new THREE.Mesh(new THREE.BoxGeometry(w * 0.99, wallH - 2.6, d * 0.99), glassMat);
      glass.position.set(x, 2.2 + (wallH - 2.6) / 2, z);
      worldGroup.add(glass);

      const beam = new THREE.Mesh(new THREE.BoxGeometry(w, 0.45, d), pillarMat);
      beam.position.set(x, wallH, z);
      worldGroup.add(beam);
    };

    makeWall(cx, b.minZ, width, 0.5); // Back wall
    makeWall(cx, b.maxZ, width, 0.5); // Front wall
    makeWall(b.minX, cz, 0.5, depth); // Left wall
    makeWall(b.maxX, cz, 0.5, depth); // Right wall

    // Structural pillars along left & right walls + overhead trusses
    const stepZ = 7.5;
    for (let z = b.minZ + 2; z <= b.maxZ - 2; z += stepZ) {
      const pL = new THREE.Mesh(new THREE.BoxGeometry(0.65, wallH, 0.65), pillarMat);
      pL.position.set(b.minX + 0.35, wallH / 2, z);
      pL.castShadow = true;
      worldGroup.add(pL);

      const pR = pL.clone();
      pR.position.x = b.maxX - 0.35;
      worldGroup.add(pR);

      // Overhead ceiling truss beam
      const truss = new THREE.Mesh(new THREE.BoxGeometry(width, 0.28, 0.3), pillarMat);
      truss.position.set(cx, wallH - 0.15, z);
      worldGroup.add(truss);

      // Overhead LED light bar
      const lightBar = new THREE.Mesh(
        new THREE.BoxGeometry(Math.min(width * 0.55, 16), 0.1, 0.16),
        new THREE.MeshBasicMaterial({ color: 0xbae6fd })
      );
      lightBar.position.set(cx, wallH - 0.34, z);
      worldGroup.add(lightBar);
    }

    // Hanging Zone Signs
    const addZoneSign = (text, colorHex, x, z, rotY = 0) => {
      const tex = makeZoneSignTexture(text, colorHex);
      const sign = new THREE.Mesh(
        new THREE.PlaneGeometry(5.6, 0.96),
        new THREE.MeshBasicMaterial({ map: tex, side: THREE.DoubleSide })
      );
      sign.position.set(x, 5.4, z);
      sign.rotation.y = rotY;
      worldGroup.add(sign);
    };

    addZoneSign("INTRARE & PROXY", "#38bdf8", 0, 10.6);
    addZoneSign("SALA SERVERE — APLICAȚII", "#22c55e", 0, 4.8);
    addZoneSign("BAZE DE DATE & STOCARE", "#a855f7", b.minX * 0.45, backZoneZ + 2.4);
    addZoneSign("OPS, TIMERE & BACKUP", "#f59e0b", Math.max(5.5, b.maxX * 0.35), backZoneZ + 2.4);
    if (hasExternal) {
      addZoneSign("EXTERN / UPLINK", "#f472b6", b.maxX - 3.6, 0, -Math.PI / 2);
    }

    // Low-poly decorative potted plants in front corners & AC cooling fans on left wall
    buildLowPolyPlant(b.minX + 1.8, b.maxZ - 1.8);
    buildLowPolyPlant(b.maxX - 1.8, b.maxZ - 1.8);
    buildCoolingUnit(b.minX + 0.9, 1.5);
    buildCoolingUnit(b.minX + 0.9, backZoneZ);
  }

  function buildLowPolyPlant(x, z) {
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    const pot = new THREE.Mesh(
      new THREE.CylinderGeometry(0.45, 0.34, 0.58, 6),
      new THREE.MeshStandardMaterial({ color: 0x334155, flatShading: true })
    );
    pot.position.y = 0.29;
    pot.castShadow = true;
    g.add(pot);

    const leafMat = new THREE.MeshStandardMaterial({ color: 0x16a34a, flatShading: true });
    for (let i = 0; i < 5; i++) {
      const leaf = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.85, 5), leafMat);
      const a = (i / 5) * Math.PI * 2;
      leaf.position.set(Math.cos(a) * 0.16, 0.85, Math.sin(a) * 0.16);
      leaf.rotation.z = Math.cos(a) * 0.38;
      leaf.rotation.x = Math.sin(a) * 0.38;
      leaf.castShadow = true;
      g.add(leaf);
    }
    worldGroup.add(g);
    colliders.push({ minX: x - 0.5, maxX: x + 0.5, minZ: z - 0.5, maxZ: z + 0.5, maxY: 1.2 });
  }

  function buildCoolingUnit(x, z) {
    const g = new THREE.Group();
    g.position.set(x, 0, z);
    const box = new THREE.Mesh(
      new THREE.BoxGeometry(0.9, 2.2, 1.6),
      new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.6, flatShading: true })
    );
    box.position.y = 1.1;
    box.castShadow = true;
    g.add(box);

    const fan = new THREE.Mesh(
      new THREE.CylinderGeometry(0.45, 0.45, 0.1, 6),
      new THREE.MeshStandardMaterial({ color: 0x38bdf8, wireframe: false, flatShading: true })
    );
    fan.rotation.z = Math.PI / 2;
    fan.position.set(0.48, 1.45, 0);
    g.add(fan);
    animatedProps.push({ type: "spinX", mesh: fan, speed: 3.4 });

    worldGroup.add(g);
    colliders.push({ minX: x - 0.55, maxX: x + 0.55, minZ: z - 0.9, maxZ: z + 0.9, maxY: 2.2 });
  }

  /* ---------------- 3D Node Builders (Racks, DB Towers, Portals, Timers) ---------------- */

  function buildNodeObject(node, placement, dbBays, pgDBNames) {
    const group = new THREE.Group();
    group.position.set(placement.x, 0, placement.z);
    group.rotation.y = placement.rotY || 0;

    const statusCol = STATUS_COLORS[node.status] || 0x38bdf8;
    const hitMeshes = [];
    const ledMeshes = [];

    let size = { w: 1.95, h: 3.2, d: 1.4 };

    if (node.kind === "database") {
      size = buildDatabaseTower(group, node, statusCol, pgDBNames, hitMeshes, ledMeshes);
    } else if (node.kind === "storage" || node.kind === "static") {
      size = buildStorageCabinet(group, node, statusCol, hitMeshes, ledMeshes);
    } else if (node.kind === "domain" || node.kind === "ingress") {
      size = buildIngressPortal(group, node, statusCol, hitMeshes, ledMeshes);
    } else if (node.kind === "timer") {
      size = buildTimerPillar(group, node, statusCol, hitMeshes, ledMeshes);
    } else if (node.kind === "external") {
      size = buildExternalDish(group, node, statusCol, hitMeshes, ledMeshes);
    } else {
      size = buildServiceRack(group, node, statusCol, dbBays, hitMeshes, ledMeshes);
    }

    // Floor interaction pad in front of the rack
    const padMat = new THREE.MeshBasicMaterial({
      color: statusCol,
      transparent: true,
      opacity: 0.16,
      side: THREE.DoubleSide,
    });
    const glowPad = new THREE.Mesh(new THREE.PlaneGeometry(size.w + 0.6, 1.3), padMat);
    glowPad.rotation.x = -Math.PI / 2;
    glowPad.position.set(0, 0.025, size.d / 2 + 0.85);
    group.add(glowPad);

    // Tag all hit meshes with node.id for raycasting
    hitMeshes.forEach((m) => {
      m.userData.nodeId = node.id;
    });

    // World-space collider (AABB)
    const halfW = (placement.rotY ? size.d : size.w) / 2 + 0.15;
    const halfD = (placement.rotY ? size.w : size.d) / 2 + 0.15;
    colliders.push({
      minX: placement.x - halfW,
      maxX: placement.x + halfW,
      minZ: placement.z - halfD,
      maxZ: placement.z + halfD,
      maxY: size.h,
    });

    // Front interaction spot in world space (where robot stands to inspect)
    const localFront = new THREE.Vector3(0, 0, size.d / 2 + 1.55);
    localFront.applyAxisAngle(new THREE.Vector3(0, 1, 0), placement.rotY || 0);
    const interactPos = new THREE.Vector3(placement.x + localFront.x, 0, placement.z + localFront.z);

    return {
      node,
      group,
      pos: new THREE.Vector3(placement.x, 0, placement.z),
      cableAnchor: new THREE.Vector3(placement.x, size.h + 0.15, placement.z),
      size,
      interactPos,
      hitMeshes,
      ledMeshes,
      glowPad,
      dbBays,
    };
  }

  function buildServiceRack(group, node, statusCol, dbBays, hitMeshes, ledMeshes) {
    const w = 1.95, h = 3.15, d = 1.38;
    const isProxy = node.kind === "proxy" || node.category === "proxy";
    const isBackup = node.category === "ops";

    const frameColor = isProxy ? 0x1e3a5f : isBackup ? 0x3b2615 : 0x1b2436;
    const matFrame = new THREE.MeshStandardMaterial({ color: frameColor, roughness: 0.55, metalness: 0.45, flatShading: true });
    const matInner = new THREE.MeshStandardMaterial({ color: 0x0b0f19, roughness: 0.85, metalness: 0.2, flatShading: true });
    const matBlade = new THREE.MeshStandardMaterial({ color: 0x263248, roughness: 0.5, metalness: 0.5, flatShading: true });
    const matLed = new THREE.MeshStandardMaterial({ color: statusCol, emissive: statusCol, emissiveIntensity: 1.6, flatShading: true });

    // Base plinth
    const base = new THREE.Mesh(new THREE.BoxGeometry(w + 0.12, 0.18, d + 0.12), matInner);
    base.position.y = 0.09;
    base.castShadow = true;
    base.receiveShadow = true;
    group.add(base);

    // Main cabinet chassis
    const chassis = new THREE.Mesh(new THREE.BoxGeometry(w, h - 0.18, d), matFrame);
    chassis.position.y = 0.18 + (h - 0.18) / 2;
    chassis.castShadow = true;
    chassis.receiveShadow = true;
    group.add(chassis);
    hitMeshes.push(chassis);

    // Recessed front bay cavity
    const recess = new THREE.Mesh(new THREE.BoxGeometry(w - 0.24, h - 0.9, 0.12), matInner);
    recess.position.set(0, 1.35, d / 2 - 0.02);
    group.add(recess);

    // Side status light strips
    const stripL = new THREE.Mesh(new THREE.BoxGeometry(0.06, h - 0.5, 0.06), matLed);
    stripL.position.set(-w / 2 + 0.06, h / 2, d / 2 + 0.01);
    group.add(stripL);
    const stripR = stripL.clone();
    stripR.position.x = w / 2 - 0.06;
    group.add(stripR);
    ledMeshes.push(stripL, stripR);

    // Server blades inside the rack
    const bladeCount = dbBays.length > 0 ? 3 : 4;
    for (let i = 0; i < bladeCount; i++) {
      const by = 2.15 - i * 0.34;
      const blade = new THREE.Mesh(new THREE.BoxGeometry(w - 0.34, 0.24, 0.16), matBlade);
      blade.position.set(0, by, d / 2 + 0.02);
      group.add(blade);
      hitMeshes.push(blade);

      // Blinking LEDs on each blade
      for (let j = 0; j < 3; j++) {
        const led = new THREE.Mesh(new THREE.BoxGeometry(0.07, 0.07, 0.05), matLed.clone());
        led.position.set(-0.62 + j * 0.14, by, d / 2 + 0.1);
        group.add(led);
        ledMeshes.push(led);
        animatedProps.push({ type: "blink", mesh: led, phase: Math.random() * 10, failed: node.status === "failed" });
      }
    }

    // PHYSICAL MOUNTED DATABASE / STORAGE BAY INSIDE THE RACK!
    if (dbBays.length > 0) {
      const bay = dbBays[0];
      const dbHousing = new THREE.Mesh(
        new THREE.BoxGeometry(w - 0.28, 0.66, 0.22),
        new THREE.MeshStandardMaterial({ color: 0x3b1d64, roughness: 0.4, metalness: 0.45, flatShading: true })
      );
      dbHousing.position.set(0, 0.72, d / 2 + 0.06);
      group.add(dbHousing);
      hitMeshes.push(dbHousing);

      const dbTex = makeDBBayTexture(bay.dbName, bay.engine);
      const dbPlate = new THREE.Mesh(
        new THREE.PlaneGeometry(w - 0.34, 0.52),
        new THREE.MeshBasicMaterial({ map: dbTex })
      );
      dbPlate.position.set(0, 0.72, d / 2 + 0.18);
      group.add(dbPlate);
      hitMeshes.push(dbPlate);

      // If multiple DBs, show a small glowing indicator badge
      if (dbBays.length > 1) {
        const extraLed = new THREE.Mesh(
          new THREE.OctahedronGeometry(0.09, 0),
          new THREE.MeshStandardMaterial({ color: 0xc084fc, emissive: 0xa855f7, emissiveIntensity: 1.5, flatShading: true })
        );
        extraLed.position.set(w / 2 - 0.24, 1.06, d / 2 + 0.14);
        group.add(extraLed);
      }
    }

    // Crisp Front/Top Nameplate
    const subParts = [];
    if (node.ports && node.ports.length) subParts.push(node.ports[0]);
    if (node.tech) subParts.push(node.tech);
    const subText = subParts.join(" · ") || node.unit || node.subtitle || KIND_LABELS[node.kind] || "";
    const dbTag = dbBays.length > 0 ? dbBays.map((b) => b.dbName).join(", ") : "";

    const plateTex = makeRackLabelTexture(node.label || node.id, subText, node.status, dbTag);
    const plate = new THREE.Mesh(
      new THREE.PlaneGeometry(w + 0.04, 0.68),
      new THREE.MeshBasicMaterial({ map: plateTex })
    );
    plate.position.set(0, h - 0.36, d / 2 + 0.04);
    group.add(plate);
    hitMeshes.push(plate);

    // Floating top sign board so you can spot the rack from across the room
    const topSign = new THREE.Mesh(
      new THREE.PlaneGeometry(2.15, 0.72),
      new THREE.MeshBasicMaterial({ map: plateTex, side: THREE.DoubleSide })
    );
    topSign.position.set(0, h + 0.52, 0);
    group.add(topSign);
    hitMeshes.push(topSign);

    return { w, h, d };
  }

  function buildDatabaseTower(group, node, statusCol, pgDBNames, hitMeshes, ledMeshes) {
    const w = 2.3, h = 3.55, d = 2.3;
    const matBase = new THREE.MeshStandardMaterial({ color: 0x1e1633, roughness: 0.5, metalness: 0.5, flatShading: true });
    const matGlow = new THREE.MeshStandardMaterial({ color: 0xa855f7, emissive: 0x9333ea, emissiveIntensity: 1.35, flatShading: true });

    // Hexagonal pedestal
    const ped = new THREE.Mesh(new THREE.CylinderGeometry(1.18, 1.28, 0.32, 6), matBase);
    ped.position.y = 0.16;
    ped.castShadow = true;
    ped.receiveShadow = true;
    group.add(ped);
    hitMeshes.push(ped);

    // Stacked glowing database platters (cylinders)
    const platterCount = Math.max(3, Math.min(5, pgDBNames.length + 2));
    for (let i = 0; i < platterCount; i++) {
      const y = 0.65 + i * 0.56;
      const body = new THREE.Mesh(new THREE.CylinderGeometry(0.98, 0.98, 0.38, 6), matBase);
      body.position.y = y;
      body.castShadow = true;
      group.add(body);
      hitMeshes.push(body);

      const ring = new THREE.Mesh(new THREE.CylinderGeometry(1.03, 1.03, 0.1, 6), matGlow);
      ring.position.y = y + 0.22;
      group.add(ring);
      ledMeshes.push(ring);
    }

    // Rotating crystal core on top
    const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.38, 0), matGlow);
    core.position.y = h + 0.25;
    group.add(core);
    animatedProps.push({ type: "spinY", mesh: core, speed: 1.2 });

    // Nameplate listing discovered DB names (e.g. replog)
    const dbListText = pgDBNames.length > 0 ? pgDBNames.join(", ") : (node.ports && node.ports[0]) || ":5432";
    const plateTex = makeRackLabelTexture(node.label || "PostgreSQL", (node.ports && node.ports[0]) || "Database", node.status, dbListText);
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(2.45, 0.82),
      new THREE.MeshBasicMaterial({ map: plateTex, side: THREE.DoubleSide })
    );
    sign.position.set(0, h - 0.15, 1.15);
    group.add(sign);
    hitMeshes.push(sign);

    return { w, h, d };
  }

  function buildStorageCabinet(group, node, statusCol, hitMeshes, ledMeshes) {
    const w = 1.9, h = 2.4, d = 1.35;
    const matBody = new THREE.MeshStandardMaterial({ color: 0x132a2e, roughness: 0.55, metalness: 0.4, flatShading: true });
    const matTray = new THREE.MeshStandardMaterial({ color: 0x1e3f45, roughness: 0.5, metalness: 0.5, flatShading: true });
    const matLed = new THREE.MeshStandardMaterial({ color: 0x14b8a6, emissive: 0x14b8a6, emissiveIntensity: 1.5, flatShading: true });

    const body = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), matBody);
    body.position.y = h / 2;
    body.castShadow = true;
    body.receiveShadow = true;
    group.add(body);
    hitMeshes.push(body);

    // 2x3 Drive trays
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 2; c++) {
        const tray = new THREE.Mesh(new THREE.BoxGeometry(0.72, 0.28, 0.14), matTray);
        tray.position.set(c === 0 ? -0.42 : 0.42, 0.55 + r * 0.42, d / 2 + 0.04);
        group.add(tray);
        hitMeshes.push(tray);

        const led = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.08, 0.05), matLed);
        led.position.set(tray.position.x + 0.24, tray.position.y, d / 2 + 0.11);
        group.add(led);
        ledMeshes.push(led);
      }
    }

    const plateTex = makeRackLabelTexture(node.label || "Storage", node.tech || node.path || "Stocare", node.status, "");
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(2.05, 0.68),
      new THREE.MeshBasicMaterial({ map: plateTex, side: THREE.DoubleSide })
    );
    sign.position.set(0, h + 0.48, 0);
    group.add(sign);
    hitMeshes.push(sign);

    return { w, h, d };
  }

  function buildIngressPortal(group, node, statusCol, hitMeshes, ledMeshes) {
    const w = 2.4, h = 3.1, d = 0.7;
    const matPillar = new THREE.MeshStandardMaterial({ color: 0x1e293b, roughness: 0.45, metalness: 0.5, flatShading: true });
    const matGlow = new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0ea5e9, emissiveIntensity: 1.4, flatShading: true });

    const leftP = new THREE.Mesh(new THREE.BoxGeometry(0.32, h, d), matPillar);
    leftP.position.set(-w / 2 + 0.16, h / 2, 0);
    leftP.castShadow = true;
    group.add(leftP);
    hitMeshes.push(leftP);

    const rightP = leftP.clone();
    rightP.position.x = w / 2 - 0.16;
    group.add(rightP);
    hitMeshes.push(rightP);

    const topBar = new THREE.Mesh(new THREE.BoxGeometry(w + 0.2, 0.36, d + 0.1), matPillar);
    topBar.position.set(0, h, 0);
    topBar.castShadow = true;
    group.add(topBar);
    hitMeshes.push(topBar);

    // Translucent energy curtain
    const field = new THREE.Mesh(
      new THREE.PlaneGeometry(w - 0.64, h - 0.35),
      new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.16, side: THREE.DoubleSide })
    );
    field.position.set(0, (h - 0.2) / 2, 0);
    group.add(field);
    hitMeshes.push(field);

    const glowBar = new THREE.Mesh(new THREE.BoxGeometry(w - 0.3, 0.08, 0.1), matGlow);
    glowBar.position.set(0, h - 0.22, d / 2 + 0.02);
    group.add(glowBar);
    ledMeshes.push(glowBar);

    const plateTex = makeRackLabelTexture(node.label || "Domeniu", node.subtitle || "HTTPS / Ingress", node.status, "");
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(2.55, 0.78),
      new THREE.MeshBasicMaterial({ map: plateTex, side: THREE.DoubleSide })
    );
    sign.position.set(0, h + 0.62, 0);
    group.add(sign);
    hitMeshes.push(sign);

    return { w, h, d };
  }

  function buildTimerPillar(group, node, statusCol, hitMeshes, ledMeshes) {
    const w = 1.65, h = 2.6, d = 1.65;
    const matBody = new THREE.MeshStandardMaterial({ color: 0x2d2010, roughness: 0.55, metalness: 0.4, flatShading: true });
    const matAmber = new THREE.MeshStandardMaterial({ color: 0xf59e0b, emissive: 0xd97706, emissiveIntensity: 1.3, flatShading: true });

    const pillar = new THREE.Mesh(new THREE.CylinderGeometry(0.62, 0.78, h, 8), matBody);
    pillar.position.y = h / 2;
    pillar.castShadow = true;
    group.add(pillar);
    hitMeshes.push(pillar);

    // Rotating geometric cron ring
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.68, 0.09, 5, 8), matAmber);
    ring.position.y = h + 0.32;
    group.add(ring);
    ledMeshes.push(ring);
    animatedProps.push({ type: "spinY", mesh: ring, speed: 1.8 });

    const plateTex = makeRackLabelTexture(node.label || "Timer", node.schedule || "systemd timer", node.status, "");
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(2.1, 0.68),
      new THREE.MeshBasicMaterial({ map: plateTex, side: THREE.DoubleSide })
    );
    sign.position.set(0, h + 1.0, 0);
    group.add(sign);
    hitMeshes.push(sign);

    return { w, h, d };
  }

  function buildExternalDish(group, node, statusCol, hitMeshes, ledMeshes) {
    const w = 1.7, h = 2.7, d = 1.7;
    const matBase = new THREE.MeshStandardMaterial({ color: 0x2a1829, roughness: 0.55, metalness: 0.45, flatShading: true });
    const matPink = new THREE.MeshStandardMaterial({ color: 0xf472b6, emissive: 0xec4899, emissiveIntensity: 1.35, flatShading: true });

    const ped = new THREE.Mesh(new THREE.CylinderGeometry(0.55, 0.72, 1.4, 6), matBase);
    ped.position.y = 0.7;
    ped.castShadow = true;
    group.add(ped);
    hitMeshes.push(ped);

    const dish = new THREE.Mesh(new THREE.ConeGeometry(0.82, 0.48, 8, 1, true), matBase);
    dish.position.set(0, 2.0, 0);
    dish.rotation.x = -0.65;
    dish.material.side = THREE.DoubleSide;
    group.add(dish);
    hitMeshes.push(dish);

    const tip = new THREE.Mesh(new THREE.OctahedronGeometry(0.18, 0), matPink);
    tip.position.set(0, 2.35, 0.25);
    group.add(tip);
    ledMeshes.push(tip);
    animatedProps.push({ type: "bob", mesh: tip, baseY: 2.35, phase: Math.random() * 6 });

    const plateTex = makeRackLabelTexture(node.label || "Extern", "External API", "external", "");
    const sign = new THREE.Mesh(
      new THREE.PlaneGeometry(2.15, 0.68),
      new THREE.MeshBasicMaterial({ map: plateTex, side: THREE.DoubleSide })
    );
    sign.position.set(0, h + 0.55, 0);
    group.add(sign);
    hitMeshes.push(sign);

    return { w, h, d };
  }

  /* ---------------- 3D Overhead Cables & Data Packets ---------------- */

  function buildCables(edges) {
    const packetGeo = new THREE.OctahedronGeometry(0.14, 0);

    edges.forEach((edge, idx) => {
      const fromEntry = rackEntries.get(edge.from);
      const toEntry = rackEntries.get(edge.to);
      if (!fromEntry || !toEntry) return;

      const p0 = fromEntry.cableAnchor.clone();
      const p3 = toEntry.cableAnchor.clone();
      const dist = p0.distanceTo(p3);
      const archH = Math.min(6.4, Math.max(4.4, 4.1 + dist * 0.08 + (idx % 5) * 0.14));

      const p1 = new THREE.Vector3(
        THREE.MathUtils.lerp(p0.x, p3.x, 0.25),
        archH,
        THREE.MathUtils.lerp(p0.z, p3.z, 0.25)
      );
      const p2 = new THREE.Vector3(
        THREE.MathUtils.lerp(p0.x, p3.x, 0.75),
        archH,
        THREE.MathUtils.lerp(p0.z, p3.z, 0.75)
      );

      const curve = new THREE.CatmullRomCurve3([p0, p1, p2, p3]);
      const baseColor = EDGE_COLORS[edge.kind] || 0x38bdf8;
      const mat = new THREE.MeshStandardMaterial({
        color: baseColor,
        emissive: baseColor,
        emissiveIntensity: edge.animated ? 0.55 : 0.2,
        transparent: true,
        opacity: 0.78,
        roughness: 0.4,
      });

      const tube = new THREE.Mesh(new THREE.TubeGeometry(curve, 22, 0.045, 5, false), mat);
      cablesGroup.add(tube);

      const packets = [];
      if (edge.animated || edge.kind === "db" || edge.kind === "proxy" || edge.kind === "http") {
        const count = edge.animated ? 2 : 1;
        for (let k = 0; k < count; k++) {
          const pMat = new THREE.MeshBasicMaterial({ color: baseColor });
          const pMesh = new THREE.Mesh(packetGeo, pMat);
          cablesGroup.add(pMesh);
          packets.push({
            mesh: pMesh,
            t: (k / count) + Math.random() * 0.2,
            speed: (edge.animated ? 0.24 : 0.12) + Math.random() * 0.05,
          });
        }
      }

      cableEntries.push({ edge, mesh: tube, baseColor, packets, curve });
    });
  }

  function updateCableHighlights(focusId) {
    for (const c of cableEntries) {
      const connected = !focusId || c.edge.from === focusId || c.edge.to === focusId;
      c.mesh.material.opacity = focusId ? (connected ? 0.98 : 0.14) : 0.72;
      c.mesh.material.emissiveIntensity = focusId ? (connected ? 1.35 : 0.06) : (c.edge.animated ? 0.55 : 0.22);
      for (const p of c.packets) {
        p.mesh.visible = !focusId || connected;
      }
    }
  }

  /* ---------------- Movement, Physics & Collision ---------------- */

  function resolveCollisions(pos, radius = 0.55) {
    // Keep inside building perimeter
    pos.x = THREE.MathUtils.clamp(pos.x, buildingBounds.minX + 0.9, buildingBounds.maxX - 0.9);
    pos.z = THREE.MathUtils.clamp(pos.z, buildingBounds.minZ + 0.9, buildingBounds.maxZ - 0.9);

    for (const box of colliders) {
      // Allow jumping over low props if robot feet are above maxY
      if (pos.y >= box.maxY - 0.08) continue;

      const closestX = THREE.MathUtils.clamp(pos.x, box.minX, box.maxX);
      const closestZ = THREE.MathUtils.clamp(pos.z, box.minZ, box.maxZ);
      const dx = pos.x - closestX;
      const dz = pos.z - closestZ;
      const distSq = dx * dx + dz * dz;

      if (distSq < radius * radius) {
        if (distSq > 0.00001) {
          const dist = Math.sqrt(distSq);
          const push = radius - dist;
          pos.x += (dx / dist) * push;
          pos.z += (dz / dist) * push;
        } else {
          // Inside box: push out along shortest axis
          const penL = Math.abs(pos.x - box.minX);
          const penR = Math.abs(box.maxX - pos.x);
          const penT = Math.abs(pos.z - box.minZ);
          const penB = Math.abs(box.maxZ - pos.z);
          const m = Math.min(penL, penR, penT, penB);
          if (m === penL) pos.x = box.minX - radius;
          else if (m === penR) pos.x = box.maxX + radius;
          else if (m === penT) pos.z = box.minZ - radius;
          else pos.z = box.maxZ + radius;
        }
      }
    }
  }

  function updateRobot(dt, elapsed) {
    if (!robot) return;

    const k = state.keys;
    let moveForward = (k.has("KeyW") || k.has("ArrowUp") ? 1 : 0) - (k.has("KeyS") || k.has("ArrowDown") ? 1 : 0);
    let moveRight = (k.has("KeyD") || k.has("ArrowRight") ? 1 : 0) - (k.has("KeyA") || k.has("ArrowLeft") ? 1 : 0);

    const hasManualInput = moveForward !== 0 || moveRight !== 0 || k.has("Space");
    if (hasManualInput) {
      state.autopilotTarget = null;
    }

    const speed = (k.has("ShiftLeft") || k.has("ShiftRight")) ? 11.2 : 6.8;
    const wishDir = new THREE.Vector3();

    if (hasManualInput && (moveForward !== 0 || moveRight !== 0)) {
      const fwd = new THREE.Vector3(-Math.sin(state.cameraYaw), 0, -Math.cos(state.cameraYaw));
      const right = new THREE.Vector3(Math.cos(state.cameraYaw), 0, -Math.sin(state.cameraYaw));
      wishDir.addScaledVector(fwd, moveForward).addScaledVector(right, moveRight).normalize();
    } else if (state.autopilotTarget) {
      const dx = state.autopilotTarget.x - robotPhysics.pos.x;
      const dz = state.autopilotTarget.z - robotPhysics.pos.z;
      const dist = Math.hypot(dx, dz);
      if (dist > 0.45) {
        wishDir.set(dx / dist, 0, dz / dist);
      } else {
        // Arrived! Face the rack
        if (state.autopilotTarget.lookAt) {
          const lx = state.autopilotTarget.lookAt.x - robotPhysics.pos.x;
          const lz = state.autopilotTarget.lookAt.z - robotPhysics.pos.z;
          robotPhysics.yaw = Math.atan2(lx, lz);
        }
        state.autopilotTarget = null;
      }
    }

    const isMoving = wishDir.lengthSq() > 0.001;
    const targetVX = wishDir.x * speed;
    const targetVZ = wishDir.z * speed;
    const accel = robotPhysics.grounded ? 14 : 6;
    robotPhysics.vel.x = THREE.MathUtils.lerp(robotPhysics.vel.x, targetVX, Math.min(1, accel * dt));
    robotPhysics.vel.z = THREE.MathUtils.lerp(robotPhysics.vel.z, targetVZ, Math.min(1, accel * dt));

    // Jump with Space
    if (robotPhysics.grounded) {
      robotPhysics.coyoteTimer = 0.12;
    } else {
      robotPhysics.coyoteTimer = Math.max(0, robotPhysics.coyoteTimer - dt);
    }

    if (k.has("Space") && robotPhysics.coyoteTimer > 0) {
      robotPhysics.vel.y = 8.4;
      robotPhysics.grounded = false;
      robotPhysics.coyoteTimer = 0;
      robotPhysics.squash = 1.24;
      spawnJumpPuffs(robotPhysics.pos, 7);
    }

    // Gravity
    robotPhysics.vel.y -= 22 * dt;

    // Integrate
    robotPhysics.pos.x += robotPhysics.vel.x * dt;
    robotPhysics.pos.z += robotPhysics.vel.z * dt;
    robotPhysics.pos.y += robotPhysics.vel.y * dt;

    // Ground plane
    if (robotPhysics.pos.y <= 0) {
      if (!robotPhysics.grounded && robotPhysics.vel.y < -3) {
        robotPhysics.squash = 0.78;
        spawnJumpPuffs(robotPhysics.pos, 4);
      }
      robotPhysics.pos.y = 0;
      robotPhysics.vel.y = 0;
      robotPhysics.grounded = true;
    }

    resolveCollisions(robotPhysics.pos);

    // Smoothly turn robot toward movement direction
    if (isMoving) {
      const desiredYaw = Math.atan2(wishDir.x, wishDir.z);
      let diff = desiredYaw - robotPhysics.yaw;
      while (diff > Math.PI) diff -= Math.PI * 2;
      while (diff < -Math.PI) diff += Math.PI * 2;
      robotPhysics.yaw += diff * Math.min(1, 12 * dt);
    }

    // Apply transform & lively low-poly animation
    robot.root.position.set(robotPhysics.pos.x, 0, robotPhysics.pos.z);
    robot.bodyPivot.position.y = robotPhysics.pos.y;
    robot.bodyPivot.rotation.y = robotPhysics.yaw;

    // Squash & stretch recovery
    robotPhysics.squash = THREE.MathUtils.lerp(robotPhysics.squash, 1, Math.min(1, 10 * dt));
    const sy = robotPhysics.squash;
    const sxz = 1 / Math.sqrt(sy);
    robot.bodyPivot.scale.set(sxz, sy, sxz);

    // Limb swing & antenna bob
    const horizSpeed = Math.hypot(robotPhysics.vel.x, robotPhysics.vel.z);
    if (horizSpeed > 0.3 && robotPhysics.grounded) {
      robotPhysics.walkCycle += dt * horizSpeed * 1.9;
      const s = Math.sin(robotPhysics.walkCycle);
      robot.legLPivot.rotation.x = s * 0.65;
      robot.legRPivot.rotation.x = -s * 0.65;
      robot.armLPivot.rotation.x = -s * 0.55;
      robot.armRPivot.rotation.x = s * 0.55;
      robot.bodyPivot.position.y += Math.abs(Math.cos(robotPhysics.walkCycle)) * 0.06;
    } else if (!robotPhysics.grounded) {
      robot.legLPivot.rotation.x = THREE.MathUtils.lerp(robot.legLPivot.rotation.x, 0.35, 8 * dt);
      robot.legRPivot.rotation.x = THREE.MathUtils.lerp(robot.legRPivot.rotation.x, -0.25, 8 * dt);
      robot.armLPivot.rotation.x = THREE.MathUtils.lerp(robot.armLPivot.rotation.x, -0.9, 8 * dt);
      robot.armRPivot.rotation.x = THREE.MathUtils.lerp(robot.armRPivot.rotation.x, -0.9, 8 * dt);
    } else {
      robot.legLPivot.rotation.x = THREE.MathUtils.lerp(robot.legLPivot.rotation.x, 0, 10 * dt);
      robot.legRPivot.rotation.x = THREE.MathUtils.lerp(robot.legRPivot.rotation.x, 0, 10 * dt);
      robot.armLPivot.rotation.x = THREE.MathUtils.lerp(robot.armLPivot.rotation.x, Math.sin(elapsed * 2) * 0.06, 8 * dt);
      robot.armRPivot.rotation.x = THREE.MathUtils.lerp(robot.armRPivot.rotation.x, -Math.sin(elapsed * 2) * 0.06, 8 * dt);
    }

    robot.headGroup.rotation.z = Math.sin(elapsed * 2.2) * 0.04;
    robot.matThruster.emissiveIntensity = robotPhysics.grounded ? 0.15 : 2.2;
    robot.shadowRing.scale.setScalar(Math.max(0.55, 1 - robotPhysics.pos.y * 0.12));

    // Update jump particles
    for (let i = jumpParticles.length - 1; i >= 0; i--) {
      const p = jumpParticles[i];
      p.life -= dt;
      if (p.life <= 0) {
        scene.remove(p.mesh);
        p.mesh.material.dispose();
        jumpParticles.splice(i, 1);
        continue;
      }
      p.mesh.position.addScaledVector(p.vel, dt);
      p.mesh.scale.setScalar(p.life / p.maxLife);
      p.mesh.material.opacity = (p.life / p.maxLife) * 0.85;
    }
  }

  function updateCamera(dt) {
    const mode = CAMERA_MODES[state.cameraModeIdx];
    const target = new THREE.Vector3(
      robotPhysics.pos.x,
      robotPhysics.pos.y + mode.heightOffset,
      robotPhysics.pos.z
    );

    const horizDist = Math.cos(state.cameraPitch) * state.cameraDist;
    const vertDist = Math.sin(state.cameraPitch) * state.cameraDist;

    const desiredPos = new THREE.Vector3(
      target.x + Math.sin(state.cameraYaw) * horizDist,
      Math.max(1.2, target.y + vertDist),
      target.z + Math.cos(state.cameraYaw) * horizDist
    );

    camera.position.lerp(desiredPos, Math.min(1, 8.5 * dt));
    camera.lookAt(target);
  }

  function updateProximityAndHUD() {
    // Current Zone indicator
    let activeZone = zones[0];
    for (const z of zones) {
      if (
        robotPhysics.pos.x >= z.minX &&
        robotPhysics.pos.x <= z.maxX &&
        robotPhysics.pos.z >= z.minZ &&
        robotPhysics.pos.z <= z.maxZ
      ) {
        activeZone = z;
        break;
      }
    }
    if (activeZone) {
      $("zone-name").textContent = activeZone.name;
      $("zone-dot").style.background = activeZone.color;
      $("zone-dot").style.boxShadow = `0 0 10px ${activeZone.color}`;
    }

    // Nearest rack proximity detection
    let closestId = null;
    let closestDist = 3.7;
    for (const [id, entry] of rackEntries.entries()) {
      const d = Math.hypot(robotPhysics.pos.x - entry.pos.x, robotPhysics.pos.z - entry.pos.z);
      const padOpacity = d < 4.5 || state.selectedId === id ? 0.42 : 0.14;
      entry.glowPad.material.opacity = padOpacity;
      if (d < closestDist) {
        closestDist = d;
        closestId = id;
      }
    }

    if (closestId !== state.nearbyId) {
      state.nearbyId = closestId;
      const prompt = $("interact-prompt");
      if (closestId && rackEntries.has(closestId)) {
        const entry = rackEntries.get(closestId);
        $("interact-label").textContent = `Inspectează ${entry.node.label || entry.node.id}`;
        const sub = entry.dbBays.length > 0
          ? `DB: ${entry.dbBays.map((b) => b.dbName).join(", ")}`
          : (entry.node.ports && entry.node.ports[0]) || KIND_LABELS[entry.node.kind] || "";
        $("interact-sub").textContent = sub;
        $("interact-sub").classList.toggle("hidden", !sub);
        prompt.classList.remove("hidden");
      } else {
        prompt.classList.add("hidden");
      }

      if (!state.selectedId) {
        updateCableHighlights(closestId);
      }
    }
  }

  /* ---------------- 2D Minimap ---------------- */

  function renderMinimap() {
    const canvas = $("minimap-canvas");
    if (!canvas || canvas.offsetParent === null) return;
    const ctx = canvas.getContext("2d");
    const w = canvas.width;
    const h = canvas.height;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = "#0a0f18";
    ctx.fillRect(0, 0, w, h);

    const pad = 10;
    const bw = Math.max(1, buildingBounds.maxX - buildingBounds.minX);
    const bd = Math.max(1, buildingBounds.maxZ - buildingBounds.minZ);
    const scale = Math.min((w - pad * 2) / bw, (h - pad * 2) / bd);
    const ox = (w - bw * scale) / 2 - buildingBounds.minX * scale;
    const oz = (h - bd * scale) / 2 - buildingBounds.minZ * scale;

    const toMX = (x) => x * scale + ox;
    const toMZ = (z) => z * scale + oz;

    // Building outline
    ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
    ctx.lineWidth = 1;
    ctx.strokeRect(toMX(buildingBounds.minX), toMZ(buildingBounds.minZ), bw * scale, bd * scale);

    // Cables
    ctx.lineWidth = 1;
    for (const c of cableEntries) {
      const a = rackEntries.get(c.edge.from);
      const b = rackEntries.get(c.edge.to);
      if (!a || !b) continue;
      ctx.strokeStyle = state.selectedId && (c.edge.from === state.selectedId || c.edge.to === state.selectedId)
        ? "rgba(56, 189, 248, 0.8)"
        : "rgba(100, 116, 139, 0.22)";
      ctx.beginPath();
      ctx.moveTo(toMX(a.pos.x), toMZ(a.pos.z));
      ctx.lineTo(toMX(b.pos.x), toMZ(b.pos.z));
      ctx.stroke();
    }

    // Racks
    for (const [id, entry] of rackEntries.entries()) {
      const mx = toMX(entry.pos.x);
      const mz = toMZ(entry.pos.z);
      const isSelected = id === state.selectedId;
      const col = entry.node.kind === "database"
        ? "#a855f7"
        : (STATUS_CSS[entry.node.status] || "#38bdf8");

      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.arc(mx, mz, isSelected ? 4.5 : 3, 0, Math.PI * 2);
      ctx.fill();

      if (isSelected) {
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }

    // Robot dot & direction arrow
    const rx = toMX(robotPhysics.pos.x);
    const rz = toMZ(robotPhysics.pos.z);
    ctx.fillStyle = "#38bdf8";
    ctx.beginPath();
    ctx.arc(rx, rz, 4.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.2;
    ctx.stroke();

    ctx.strokeStyle = "#7dd3fc";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    ctx.moveTo(rx, rz);
    ctx.lineTo(rx + Math.sin(robotPhysics.yaw) * 9, rz + Math.cos(robotPhysics.yaw) * 9);
    ctx.stroke();
  }

  /* ---------------- Main Render Loop ---------------- */

  function animate() {
    animFrameId = requestAnimationFrame(animate);
    if (!state.authenticated || !renderer) return;

    const dt = Math.min(0.05, clock.getDelta());
    const elapsed = clock.elapsedTime;

    updateRobot(dt, elapsed);
    updateCamera(dt);
    updateProximityAndHUD();

    // Animate props (fans, timer gears, DB crystal, blinking LEDs)
    for (const prop of animatedProps) {
      if (prop.type === "spinY") prop.mesh.rotation.y += prop.speed * dt;
      else if (prop.type === "spinX") prop.mesh.rotation.x += prop.speed * dt;
      else if (prop.type === "bob") prop.mesh.position.y = prop.baseY + Math.sin(elapsed * 2.5 + prop.phase) * 0.12;
      else if (prop.type === "blink") {
        const freq = prop.failed ? 7 : 2.2;
        const v = Math.sin(elapsed * freq + prop.phase);
        prop.mesh.material.emissiveIntensity = v > 0.2 ? 1.8 : 0.3;
      }
    }

    // Animate data packets along 3D cables
    for (const c of cableEntries) {
      for (const p of c.packets) {
        if (!p.mesh.visible) continue;
        p.t = (p.t + p.speed * dt) % 1;
        c.curve.getPointAt(p.t, p.mesh.position);
        p.mesh.rotation.y += 3 * dt;
      }
    }

    renderer.render(scene, camera);
    renderMinimap();
  }

  /* ---------------- Inspector Drawer & Service Actions ---------------- */

  function selectNode(nodeId, guideRobot = false) {
    if (!rackEntries.has(nodeId)) return;
    state.selectedId = nodeId;
    updateCableHighlights(nodeId);
    renderInspector(nodeId);

    if (guideRobot) {
      const entry = rackEntries.get(nodeId);
      state.autopilotTarget = {
        x: entry.interactPos.x,
        z: entry.interactPos.z,
        lookAt: { x: entry.pos.x, z: entry.pos.z },
        nodeId,
      };
    }
  }

  function closeInspector() {
    state.selectedId = null;
    $("world-inspector").classList.add("hidden");
    updateCableHighlights(state.nearbyId);
  }

  function renderInspector(nodeId) {
    const entry = rackEntries.get(nodeId);
    if (!entry) return;
    const node = entry.node;
    const edges = (state.graph && state.graph.edges) || [];
    const nodeById = new Map(((state.graph && state.graph.nodes) || []).map((n) => [n.id, n]));

    $("world-inspector").classList.remove("hidden");
    $("insp-title").textContent = node.label || node.id;
    $("insp-subtitle").textContent = node.unit || node.subtitle || node.path || "";

    const stEl = $("insp-status");
    stEl.textContent = node.status || "—";
    stEl.className = `status-pill status-${node.status === "active" ? "active" : node.status === "failed" ? "failed" : "inactive"}`;

    $("insp-kind").textContent = KIND_LABELS[node.kind] || node.kind;
    const techEl = $("insp-tech");
    if (node.tech) {
      techEl.textContent = node.tech;
      techEl.classList.remove("hidden");
    } else {
      techEl.classList.add("hidden");
    }

    const sections = [];

    // Mounted DB / Storage bays inside this rack
    if (entry.dbBays.length > 0) {
      const cards = entry.dbBays
        .map(
          (b) => `
          <div class="db-bay-card" data-jump="${escapeHTML(b.targetId)}">
            <div>
              <div class="db-bay-name mono">🗄 ${escapeHTML(b.dbName)}</div>
              <div class="db-bay-meta">${escapeHTML(b.engine)} · montat în rack</div>
            </div>
            <span class="conn-edge-tag">Mergi →</span>
          </div>`
        )
        .join("");
      sections.push(`<section class="insp-section"><h3>Baze de date / Stocare în acest rack</h3>${cards}</section>`);
    }

    // Metadata
    const kvs = [];
    if (node.description) kvs.push(["Descriere", escapeHTML(node.description)]);
    if (node.ports && node.ports.length) kvs.push(["Porturi", `<span class="mono">${escapeHTML(node.ports.join(", "))}</span>`]);
    if (node.domains && node.domains.length) kvs.push(["Domenii", `<span class="mono">${escapeHTML(node.domains.join(", "))}</span>`]);
    if (node.memory_bytes > 0) {
      const lim = node.memory_max ? ` / ${escapeHTML(node.memory_max)}` : "";
      kvs.push(["Memorie", `<span class="mono">${formatBytes(node.memory_bytes)}${lim}</span>`]);
    }
    if (node.pid > 0) kvs.push(["PID", `<span class="mono">${node.pid}</span>`]);
    if (node.user) kvs.push(["User", `<span class="mono">${escapeHTML(node.user)}</span>`]);
    if (node.schedule) kvs.push(["Programare", `<span class="mono">${escapeHTML(node.schedule)}</span>`]);
    if (node.work_dir) kvs.push(["Director", `<span class="mono">${escapeHTML(node.work_dir)}</span>`]);
    if (node.path) kvs.push(["Cale", `<span class="mono">${escapeHTML(node.path)}</span>`]);

    if (kvs.length > 0) {
      sections.push(
        `<section class="insp-section"><h3>Detalii</h3><div class="insp-kv">${kvs
          .map(([k, v]) => `<div class="insp-k">${k}</div><div class="insp-v">${v}</div>`)
          .join("")}</div></section>`
      );
    }

    // Outgoing & Incoming Connections
    const outEdges = edges.filter((e) => e.from === node.id);
    const inEdges = edges.filter((e) => e.to === node.id);

    if (outEdges.length > 0) {
      const items = outEdges
        .map((e) => {
          const target = nodeById.get(e.to);
          const lbl = target ? target.label : e.to;
          return `<button type="button" class="conn-item" data-jump="${escapeHTML(e.to)}">
            <span>→ ${escapeHTML(lbl)}</span>
            <span class="conn-edge-tag mono">${escapeHTML(e.label || e.kind)}</span>
          </button>`;
        })
        .join("");
      sections.push(`<section class="insp-section"><h3>Conexiuni ieșire (${outEdges.length})</h3><div class="conn-list">${items}</div></section>`);
    }

    if (inEdges.length > 0) {
      const items = inEdges
        .map((e) => {
          const src = nodeById.get(e.from);
          const lbl = src ? src.label : e.from;
          return `<button type="button" class="conn-item" data-jump="${escapeHTML(e.from)}">
            <span>← ${escapeHTML(lbl)}</span>
            <span class="conn-edge-tag mono">${escapeHTML(e.label || e.kind)}</span>
          </button>`;
        })
        .join("");
      sections.push(`<section class="insp-section"><h3>Conexiuni intrare (${inEdges.length})</h3><div class="conn-list">${items}</div></section>`);
    }

    const body = $("insp-body");
    body.innerHTML = sections.join("") || `<p class="muted small">Nu există detalii suplimentare.</p>`;
    body.querySelectorAll("[data-jump]").forEach((el) => {
      el.addEventListener("click", () => selectNode(el.dataset.jump, true));
    });

    // Service actions (start / restart / stop / logs) if systemd service
    const actionsEl = $("insp-actions");
    if (node.unit && node.unit.endsWith(".service")) {
      const busy = state.busyUnits.has(node.unit);
      const active = node.status === "active";
      actionsEl.classList.remove("hidden");
      actionsEl.innerHTML = `
        ${!active ? `<button class="btn btn-sm btn-start" data-act="start" ${busy ? "disabled" : ""}>Start</button>` : ""}
        <button class="btn btn-sm" data-act="restart" ${busy ? "disabled" : ""}>Restart</button>
        ${active && !node.is_self ? `<button class="btn btn-sm btn-stop" data-act="stop" ${busy ? "disabled" : ""}>Stop</button>` : ""}
        <button class="btn btn-sm btn-ghost" data-act="logs">Loguri</button>
      `;
      actionsEl.querySelectorAll("[data-act]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const act = btn.dataset.act;
          if (act === "logs") {
            openLogs(node.unit);
          } else {
            triggerServiceAction(node, act);
          }
        });
      });
    } else {
      actionsEl.classList.add("hidden");
      actionsEl.innerHTML = "";
    }
  }

  function triggerServiceAction(node, action) {
    const needsConfirm = node.is_critical || node.is_self || action === "stop";
    const run = async () => {
      state.busyUnits.add(node.unit);
      renderInspector(node.id);
      try {
        await api(`/api/services/${encodeURIComponent(node.unit)}/action`, {
          method: "POST",
          body: { action },
        });
        toast(`Acțiunea '${action}' pe ${node.unit} a reușit.`);
        await loadTopology(true);
      } catch (err) {
        toast(err.message, "error");
      } finally {
        state.busyUnits.delete(node.unit);
        if (state.selectedId === node.id) renderInspector(node.id);
      }
    };

    if (needsConfirm) {
      $("confirm-title").textContent = `Confirmă '${action}' pe ${node.unit}`;
      $("confirm-body").textContent = node.is_critical
        ? `Atenție: ${node.unit} este un serviciu critic de sistem. Ești sigur că vrei să execuți '${action}'?`
        : `Ești sigur că vrei să execuți '${action}' pe ${node.unit}?`;
      state.confirmCallback = run;
      $("confirm-modal").classList.remove("hidden");
    } else {
      run();
    }
  }

  /* ---------------- Logs Drawer ---------------- */

  function openLogs(unit) {
    state.activeLogUnit = unit;
    $("logs-title").textContent = unit;
    $("logs-filter").value = "";
    $("logs-backdrop").classList.remove("hidden");
    $("logs-drawer").classList.remove("hidden");
    fetchLogs();
  }

  function closeLogs() {
    state.activeLogUnit = null;
    $("logs-backdrop").classList.add("hidden");
    $("logs-drawer").classList.add("hidden");
  }

  async function fetchLogs() {
    if (!state.activeLogUnit) return;
    $("logs-content").textContent = "Se încarcă...";
    try {
      const lines = $("logs-lines").value || "100";
      const data = await api(`/api/services/${encodeURIComponent(state.activeLogUnit)}/logs?lines=${lines}`);
      state.rawLogs = data.logs || "(fără intrări)";
      applyLogsFilter();
    } catch (err) {
      $("logs-content").textContent = `Eroare: ${err.message}`;
    }
  }

  function applyLogsFilter() {
    const q = $("logs-filter").value.trim().toLowerCase();
    if (!q) {
      $("logs-content").textContent = state.rawLogs;
      return;
    }
    const filtered = state.rawLogs
      .split("\n")
      .filter((l) => l.toLowerCase().includes(q))
      .join("\n");
    $("logs-content").textContent = filtered || "(niciun rând nu corespunde filtrului)";
  }

  /* ---------------- Quick Search / Teleport ---------------- */

  function updateSearchDropdown(query) {
    const box = $("search-results");
    if (!state.graph) {
      box.classList.add("hidden");
      return;
    }
    const q = query.trim().toLowerCase();
    const matches = (state.graph.nodes || [])
      .filter((n) => {
        if (!q) return true;
        const hay = [n.label, n.unit, n.tech, ...(n.ports || []), ...(n.domains || [])].join(" ").toLowerCase();
        return hay.includes(q);
      })
      .slice(0, 12);

    if (matches.length === 0) {
      box.innerHTML = `<div class="muted small" style="padding:8px 10px">Niciun rack găsit.</div>`;
    } else {
      box.innerHTML = matches
        .map(
          (n) => `<button type="button" class="search-item" data-id="${escapeHTML(n.id)}">
            <span class="search-item-main">
              <span class="lg-dot" style="background:${STATUS_CSS[n.status] || "#38bdf8"}"></span>
              <span class="search-item-name">${escapeHTML(n.label || n.id)}</span>
            </span>
            <span class="search-item-kind mono">${escapeHTML(KIND_LABELS[n.kind] || n.kind)}</span>
          </button>`
        )
        .join("");

      box.querySelectorAll(".search-item").forEach((btn) => {
        btn.addEventListener("click", () => {
          selectNode(btn.dataset.id, true);
          box.classList.add("hidden");
          $("world-search").blur();
          $("world-canvas").focus();
        });
      });
    }
  }

  /* ---------------- Event Bindings ---------------- */

  function cycleCameraMode() {
    state.cameraModeIdx = (state.cameraModeIdx + 1) % CAMERA_MODES.length;
    const mode = CAMERA_MODES[state.cameraModeIdx];
    state.cameraDist = mode.dist;
    state.cameraPitch = mode.pitch;
    $("btn-camera").textContent = `Cameră: ${mode.label}`;
  }

  function bindEvents() {
    // Login
    $("login-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      $("login-error").classList.add("hidden");
      try {
        const res = await api("/api/auth/login", {
          method: "POST",
          body: { username: $("login-user").value.trim(), password: $("login-pass").value },
        });
        state.demo = Boolean(res.demo);
        showApp();
      } catch (err) {
        $("login-error").textContent = err.message;
        $("login-error").classList.remove("hidden");
      }
    });

    $("btn-logout").addEventListener("click", async () => {
      try { await api("/api/auth/logout", { method: "POST" }); } catch (_) {}
      showLogin();
    });

    $("btn-refresh").addEventListener("click", () => loadTopology(false));

    $("btn-autorefresh").addEventListener("click", () => {
      state.autoRefresh = !state.autoRefresh;
      $("autorefresh-dot").classList.toggle("on", state.autoRefresh);
      $("autorefresh-label").textContent = state.autoRefresh ? "Auto 15s" : "Manual";
      if (state.autoRefresh) startAutoRefresh();
      else stopAutoRefresh();
    });

    $("chk-system").addEventListener("change", (e) => {
      state.includeSystem = e.target.checked;
      loadTopology(false);
    });

    $("btn-camera").addEventListener("click", cycleCameraMode);
    $("btn-reset-pos").addEventListener("click", resetRobotToEntrance);

    $("interact-prompt").addEventListener("click", () => {
      if (state.nearbyId) selectNode(state.nearbyId, false);
    });

    $("insp-close").addEventListener("click", closeInspector);
    $("insp-goto").addEventListener("click", () => {
      if (state.selectedId) selectNode(state.selectedId, true);
    });
    $("insp-focus").addEventListener("click", () => {
      if (!state.selectedId || !rackEntries.has(state.selectedId)) return;
      const entry = rackEntries.get(state.selectedId);
      robotPhysics.pos.set(entry.interactPos.x, 0, entry.interactPos.z);
      robotPhysics.vel.set(0, 0, 0);
      robotPhysics.yaw = Math.atan2(entry.pos.x - entry.interactPos.x, entry.pos.z - entry.interactPos.z);
      state.autopilotTarget = null;
    });

    // Search box
    const searchInput = $("world-search");
    const searchBox = $("search-results");
    searchInput.addEventListener("focus", () => {
      updateSearchDropdown(searchInput.value);
      searchBox.classList.remove("hidden");
    });
    searchInput.addEventListener("input", () => {
      updateSearchDropdown(searchInput.value);
      searchBox.classList.remove("hidden");
    });
    document.addEventListener("click", (e) => {
      if (!e.target.closest(".world-search-box")) {
        searchBox.classList.add("hidden");
      }
    });

    // Minimap click to walk robot there
    $("minimap-canvas").addEventListener("click", (e) => {
      const canvas = e.currentTarget;
      const rect = canvas.getBoundingClientRect();
      const mx = ((e.clientX - rect.left) / rect.width) * canvas.width;
      const mz = ((e.clientY - rect.top) / rect.height) * canvas.height;
      const pad = 10;
      const bw = Math.max(1, buildingBounds.maxX - buildingBounds.minX);
      const bd = Math.max(1, buildingBounds.maxZ - buildingBounds.minZ);
      const scale = Math.min((canvas.width - pad * 2) / bw, (canvas.height - pad * 2) / bd);
      const ox = (canvas.width - bw * scale) / 2 - buildingBounds.minX * scale;
      const oz = (canvas.height - bd * scale) / 2 - buildingBounds.minZ * scale;
      const wx = (mx - ox) / scale;
      const wz = (mz - oz) / scale;
      state.autopilotTarget = {
        x: THREE.MathUtils.clamp(wx, buildingBounds.minX + 1.2, buildingBounds.maxX - 1.2),
        z: THREE.MathUtils.clamp(wz, buildingBounds.minZ + 1.2, buildingBounds.maxZ - 1.2),
      };
    });

    // 3D Canvas mouse orbit, zoom & click-to-inspect
    const canvas = $("world-canvas");
    canvas.addEventListener("pointerdown", (e) => {
      state.isDragging = true;
      state.dragMoved = false;
      state.dragStart = { x: e.clientX, y: e.clientY };
      canvas.setPointerCapture(e.pointerId);
    });

    canvas.addEventListener("pointermove", (e) => {
      if (!state.isDragging) return;
      const dx = e.clientX - state.dragStart.x;
      const dy = e.clientY - state.dragStart.y;
      if (Math.abs(dx) > 4 || Math.abs(dy) > 4) state.dragMoved = true;
      state.dragStart = { x: e.clientX, y: e.clientY };
      state.cameraYaw -= dx * 0.007;
      state.cameraPitch = THREE.MathUtils.clamp(state.cameraPitch + dy * 0.005, 0.16, 1.32);
    });

    canvas.addEventListener("pointerup", (e) => {
      state.isDragging = false;
      if (!state.dragMoved && camera && worldGroup) {
        const rect = canvas.getBoundingClientRect();
        pointerNDC.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
        pointerNDC.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
        raycaster.setFromCamera(pointerNDC, camera);
        const allHits = [];
        for (const entry of rackEntries.values()) {
          allHits.push(...entry.hitMeshes);
        }
        const intersects = raycaster.intersectObjects(allHits, false);
        if (intersects.length > 0) {
          const hitId = intersects[0].object.userData.nodeId;
          if (hitId) selectNode(hitId, false);
        }
      }
    });

    canvas.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        state.cameraDist = THREE.MathUtils.clamp(state.cameraDist + e.deltaY * 0.012, 4.2, 34);
      },
      { passive: false }
    );

    // Keyboard controls
    window.addEventListener("keydown", (e) => {
      if (!state.authenticated) return;
      const tag = document.activeElement && document.activeElement.tagName;
      const inInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if (e.key === "Escape") {
        if (!$("confirm-modal").classList.contains("hidden")) {
          $("confirm-modal").classList.add("hidden");
        } else if (!$("logs-drawer").classList.contains("hidden")) {
          closeLogs();
        } else if (state.selectedId) {
          closeInspector();
        }
        return;
      }

      if (inInput) return;

      if (e.key === "/") {
        e.preventDefault();
        $("world-search").focus();
        return;
      }
      if (e.code === "KeyE" && state.nearbyId) {
        e.preventDefault();
        selectNode(state.nearbyId, false);
        return;
      }
      if (e.code === "KeyC") {
        cycleCameraMode();
        return;
      }
      if (e.code === "KeyR") {
        loadTopology(false);
        return;
      }
      if (e.code === "Space" || e.code.startsWith("Arrow")) {
        e.preventDefault();
      }
      state.keys.add(e.code);
    });

    window.addEventListener("keyup", (e) => {
      state.keys.delete(e.code);
    });

    window.addEventListener("blur", () => {
      state.keys.clear();
    });

    // Logs & Confirm modal events
    $("logs-close").addEventListener("click", closeLogs);
    $("logs-backdrop").addEventListener("click", closeLogs);
    $("logs-refresh").addEventListener("click", fetchLogs);
    $("logs-lines").addEventListener("change", fetchLogs);
    $("logs-filter").addEventListener("input", applyLogsFilter);
    $("logs-copy").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText($("logs-content").textContent || "");
        toast("Logurile au fost copiate.");
      } catch (_) {
        toast("Nu s-au putut copia logurile.", "error");
      }
    });

    $("confirm-cancel").addEventListener("click", () => {
      $("confirm-modal").classList.add("hidden");
      state.confirmCallback = null;
    });
    $("confirm-ok").addEventListener("click", () => {
      $("confirm-modal").classList.add("hidden");
      const fn = state.confirmCallback;
      state.confirmCallback = null;
      if (fn) fn();
    });
  }

  init();
})();
