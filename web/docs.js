(() => {
  "use strict";

  const STORAGE_KEY = "monitor_last_doc_id";

  const state = {
    authenticated: false,
    username: "",
    demo: false,
    index: null,          // DocsIndexResponse
    flatDocs: [],         // Ordered flat list of DocMeta
    docsById: new Map(),  // id -> DocMeta
    activeDocId: null,
    activeContent: "",
    activeDocMeta: null,
    showRaw: false,
    search: "",
    tocItems: [],
  };

  const $ = (id) => document.getElementById(id);

  /* ---------------- API & Utilities ---------------- */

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
    setTimeout(() => el.remove(), 3500);
  }

  async function copyText(text, successMsg) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement("textarea");
        ta.value = text;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      if (successMsg) toast(successMsg, "ok");
      return true;
    } catch (_) {
      toast("Nu s-a putut copia în clipboard.", "err");
      return false;
    }
  }

  function formatBytes(bytes) {
    if (!bytes || bytes < 1024) return `${bytes || 0} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatModTime(unixSec) {
    if (!unixSec) return "—";
    try {
      const d = new Date(unixSec * 1000);
      return d.toLocaleString("ro-RO", {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch (_) {
      return "—";
    }
  }

  function formatReadTime(wordCount) {
    const mins = Math.max(1, Math.round((wordCount || 0) / 210));
    return `~${mins} min citire`;
  }

  function slugify(text) {
    return text
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9\s-]/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-") || "sectiune";
  }

  /* ---------------- Auth & App Lifecycle ---------------- */

  function showLogin() {
    state.authenticated = false;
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
    loadDocsIndex(true);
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

  /* ---------------- Loading Index & Document ---------------- */

  async function loadDocsIndex(initial = false) {
    try {
      $("docs-error").classList.add("hidden");
      const data = await api("/api/docs");
      state.index = data;
      state.demo = Boolean(data.demo);
      $("host-badge").textContent = data.hostname || "localhost";
      $("demo-badge").classList.toggle("hidden", !state.demo);

      state.flatDocs = [];
      state.docsById = new Map();
      for (const g of data.groups || []) {
        for (const doc of g.docs || []) {
          state.flatDocs.push(doc);
          state.docsById.set(doc.id, doc);
        }
      }

      renderSidebar();

      if (state.flatDocs.length === 0) {
        state.activeDocId = null;
        state.activeContent = "";
        state.activeDocMeta = null;
        showEmptyState(
          "Nu au fost găsite fișiere .md",
          "Nu s-au detectat documentații Markdown în directoarele serviciilor de pe VPS (/opt, /srv, /home/*)."
        );
        updateHeaderButtons();
        return;
      }

      // Pick initial or keep active doc
      let targetId = state.activeDocId;
      if (!targetId || !state.docsById.has(targetId)) {
        targetId = pickInitialDocId();
      }
      if (targetId) {
        await selectDoc(targetId, { pushUrl: !initial });
      }
    } catch (err) {
      $("docs-error").textContent = err.message;
      $("docs-error").classList.remove("hidden");
    }
  }

  function pickInitialDocId() {
    const params = new URLSearchParams(window.location.search);
    const paramDoc = params.get("doc");
    if (paramDoc && state.docsById.has(paramDoc)) {
      return paramDoc;
    }

    const paramSvc = (params.get("service") || "").toLowerCase();
    if (paramSvc && state.index && state.index.groups) {
      const grp = state.index.groups.find(
        (g) => g.id.toLowerCase() === paramSvc || (g.unit && g.unit.toLowerCase() === paramSvc)
      );
      if (grp && grp.docs && grp.docs.length > 0) {
        return grp.docs[0].id;
      }
    }

    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved && state.docsById.has(saved)) {
        return saved;
      }
    } catch (_) {}

    return state.flatDocs.length > 0 ? state.flatDocs[0].id : null;
  }

  async function selectDoc(id, opts = {}) {
    if (!id) return;
    state.activeDocId = id;
    highlightActiveSidebarItem();
    closeMobileSidebar();

    try {
      $("docs-error").classList.add("hidden");
      const resp = await api(`/api/docs/${encodeURIComponent(id)}`);
      state.activeDocMeta = resp.doc;
      state.activeContent = resp.content || "";

      try {
        localStorage.setItem(STORAGE_KEY, id);
      } catch (_) {}

      const url = new URL(window.location.href);
      url.searchParams.set("doc", id);
      url.searchParams.delete("service");
      if (opts.hash) {
        url.hash = opts.hash;
      } else {
        url.hash = "";
      }
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);

      renderActiveDocument();
      updateHeaderButtons();

      const mainEl = $("docs-main");
      if (opts.hash) {
        const target = document.getElementById(opts.hash.replace(/^#/, ""));
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "start" });
        } else {
          mainEl.scrollTop = 0;
        }
      } else {
        mainEl.scrollTop = 0;
      }
    } catch (err) {
      $("docs-error").textContent = err.message;
      $("docs-error").classList.remove("hidden");
    }
  }

  function showEmptyState(title, subtitle) {
    $("doc-article-wrap").classList.add("hidden");
    $("docs-toc-wrap").classList.add("hidden");
    $("docs-empty-title").textContent = title;
    $("docs-empty-sub").textContent = subtitle;
    $("docs-empty").classList.remove("hidden");
  }

  function updateHeaderButtons() {
    const hasDoc = Boolean(state.activeDocMeta);
    $("btn-raw-toggle").disabled = !hasDoc;
    $("btn-copy-md").disabled = !hasDoc;
    $("btn-raw-toggle").textContent = state.showRaw ? "Randat" : "Sursă .md";
  }

  /* ---------------- Sidebar Rendering ---------------- */

  function renderSidebar() {
    const navEl = $("docs-nav");
    navEl.textContent = "";

    const groups = (state.index && state.index.groups) || [];
    const q = state.search.trim().toLowerCase();

    let visibleDocs = 0;
    let visibleGroups = 0;
    const frag = document.createDocumentFragment();

    for (const group of groups) {
      const matchedDocs = (group.docs || []).filter((doc) => {
        if (!q) return true;
        const hay = `${doc.title} ${doc.filename} ${doc.path} ${doc.group_label} ${doc.unit || ""} ${doc.excerpt || ""}`.toLowerCase();
        return hay.includes(q);
      });

      if (matchedDocs.length === 0) continue;
      visibleGroups++;
      visibleDocs += matchedDocs.length;

      const sec = document.createElement("section");
      sec.className = "nav-group";

      const head = document.createElement("div");
      head.className = "nav-group-head";

      const left = document.createElement("div");
      left.className = "nav-group-left";

      const dot = document.createElement("span");
      let dotCls = "ops";
      if (group.is_service) {
        dotCls = group.status || "inactive";
      }
      dot.className = `nav-group-dot ${dotCls}`;
      dot.title = group.unit ? `${group.unit} (${group.status || "necunoscut"})` : "Proiect / Ops";
      left.appendChild(dot);

      const gName = document.createElement("span");
      gName.className = "nav-group-name";
      gName.textContent = group.label;
      gName.title = group.unit ? `${group.label} · ${group.unit}` : group.label;
      left.appendChild(gName);

      const cnt = document.createElement("span");
      cnt.className = "nav-group-cnt";
      cnt.textContent = String(matchedDocs.length);

      head.appendChild(left);
      head.appendChild(cnt);
      sec.appendChild(head);

      for (const doc of matchedDocs) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `doc-nav-item ${doc.id === state.activeDocId ? "active" : ""}`;
        btn.dataset.docId = doc.id;

        const titleEl = document.createElement("span");
        titleEl.className = "doc-nav-title";
        titleEl.textContent = doc.title || doc.filename;

        const metaEl = document.createElement("span");
        metaEl.className = "doc-nav-meta";

        const fileEl = document.createElement("span");
        fileEl.className = "doc-nav-file";
        fileEl.textContent = doc.rel_path || doc.filename;
        fileEl.title = doc.path;

        const sizeEl = document.createElement("span");
        sizeEl.textContent = formatBytes(doc.size_bytes);

        metaEl.appendChild(fileEl);
        metaEl.appendChild(sizeEl);

        btn.appendChild(titleEl);
        btn.appendChild(metaEl);

        btn.addEventListener("click", () => selectDoc(doc.id));
        sec.appendChild(btn);
      }

      frag.appendChild(sec);
    }

    if (visibleDocs === 0) {
      const empty = document.createElement("div");
      empty.className = "docs-nav-empty";
      empty.textContent = q
        ? "Niciun document nu corespunde căutării."
        : "Nu s-au găsit fișiere .md.";
      navEl.appendChild(empty);
    } else {
      navEl.appendChild(frag);
    }

    const totalDocs = (state.index && state.index.total_docs) || 0;
    const totalGroups = (state.index && state.index.total_groups) || 0;
    if (q) {
      $("docs-stats").textContent = `${visibleDocs} / ${totalDocs} documente`;
    } else {
      const docWord = totalDocs === 1 ? "document" : "documente";
      const grpWord = totalGroups === 1 ? "proiect" : "servicii & proiecte";
      $("docs-stats").textContent = `${totalDocs} ${docWord} · ${totalGroups} ${grpWord}`;
    }
  }

  function highlightActiveSidebarItem() {
    document.querySelectorAll(".doc-nav-item").forEach((el) => {
      el.classList.toggle("active", el.dataset.docId === state.activeDocId);
    });
  }

  /* ---------------- Active Document Rendering ---------------- */

  function renderActiveDocument() {
    const meta = state.activeDocMeta;
    if (!meta) return;

    $("docs-empty").classList.add("hidden");
    $("doc-article-wrap").classList.remove("hidden");

    document.title = `${meta.title || meta.filename} — Documentație`;

    // Hero badges & metadata
    $("doc-group-badge").textContent = meta.group_label || meta.group;

    if (meta.unit) {
      $("doc-unit-badge").classList.remove("hidden");
      $("doc-unit-name").textContent = meta.unit;
      $("doc-unit-dot").className = `mini-dot ${meta.status || ""}`;
    } else {
      $("doc-unit-badge").classList.add("hidden");
    }

    $("doc-path-text").textContent = meta.path;
    $("doc-meta-file").textContent = meta.filename;
    $("doc-meta-size").textContent = formatBytes(meta.size_bytes);
    $("doc-meta-readtime").textContent = formatReadTime(meta.word_count);
    $("doc-meta-updated").textContent = `actualizat ${formatModTime(meta.mod_time)}`;

    // Raw source
    $("doc-raw").textContent = state.activeContent;

    // Render Markdown safely to DOM
    const renderedEl = $("doc-rendered");
    renderedEl.textContent = "";

    const renderCtx = {
      slugCounts: new Map(),
      headings: [],
      tasksTotal: 0,
      tasksChecked: 0,
      currentDoc: meta,
    };

    const mdFrag = renderMarkdownToFragment(state.activeContent, renderCtx);
    renderedEl.appendChild(mdFrag);

    // Task list summary badge (great for SECURITY.md checklists!)
    const tasksBadge = $("doc-tasks-badge");
    if (renderCtx.tasksTotal > 0) {
      tasksBadge.textContent = `✓ ${renderCtx.tasksChecked}/${renderCtx.tasksTotal} bifate`;
      tasksBadge.classList.remove("hidden");
    } else {
      tasksBadge.classList.add("hidden");
    }

    // Toggle raw vs rendered
    renderedEl.classList.toggle("hidden", state.showRaw);
    $("doc-raw").classList.toggle("hidden", !state.showRaw);

    // Table of Contents
    renderTOC(renderCtx.headings);

    // Prev / Next pager
    renderPager(meta.id);
  }

  function renderTOC(headings) {
    const tocWrap = $("docs-toc-wrap");
    const tocList = $("docs-toc");
    tocList.textContent = "";

    // Show h2 & h3 (or include h1 if there are multiple h1s)
    const filtered = headings.filter((h) => h.level === 2 || h.level === 3);
    state.tocItems = filtered;

    if (state.showRaw || filtered.length < 2) {
      tocWrap.classList.add("hidden");
      return;
    }

    tocWrap.classList.remove("hidden");
    const frag = document.createDocumentFragment();
    for (const item of filtered) {
      const a = document.createElement("a");
      a.className = `toc-link lvl-${item.level}`;
      a.href = `#${item.id}`;
      a.textContent = item.text;
      a.dataset.targetId = item.id;
      a.addEventListener("click", (e) => {
        e.preventDefault();
        const target = document.getElementById(item.id);
        if (target) {
          target.scrollIntoView({ behavior: "smooth", block: "start" });
          setActiveTocId(item.id);
        }
      });
      frag.appendChild(a);
    }
    tocList.appendChild(frag);
    updateTocScrollSpy();
  }

  function setActiveTocId(id) {
    document.querySelectorAll(".toc-link").forEach((el) => {
      el.classList.toggle("active", el.dataset.targetId === id);
    });
  }

  function updateTocScrollSpy() {
    if (state.showRaw || state.tocItems.length === 0) return;
    const container = $("docs-main");
    const containerTop = container.getBoundingClientRect().top;
    let activeId = state.tocItems[0].id;

    for (const item of state.tocItems) {
      const el = document.getElementById(item.id);
      if (!el) continue;
      const offset = el.getBoundingClientRect().top - containerTop;
      if (offset <= 80) {
        activeId = item.id;
      } else {
        break;
      }
    }
    setActiveTocId(activeId);
  }

  function renderPager(activeId) {
    const idx = state.flatDocs.findIndex((d) => d.id === activeId);
    const pager = $("doc-pager");
    const prevBtn = $("btn-prev-doc");
    const nextBtn = $("btn-next-doc");

    if (idx < 0 || state.flatDocs.length <= 1) {
      pager.classList.add("hidden");
      return;
    }
    pager.classList.remove("hidden");

    const prevDoc = idx > 0 ? state.flatDocs[idx - 1] : null;
    const nextDoc = idx < state.flatDocs.length - 1 ? state.flatDocs[idx + 1] : null;

    if (prevDoc) {
      prevBtn.classList.remove("hidden");
      $("prev-doc-title").textContent = prevDoc.title || prevDoc.filename;
      $("prev-doc-sub").textContent = `${prevDoc.group_label} · ${prevDoc.filename}`;
      prevBtn.onclick = () => selectDoc(prevDoc.id);
    } else {
      prevBtn.classList.add("hidden");
    }

    if (nextDoc) {
      nextBtn.classList.remove("hidden");
      $("next-doc-title").textContent = nextDoc.title || nextDoc.filename;
      $("next-doc-sub").textContent = `${nextDoc.group_label} · ${nextDoc.filename}`;
      nextBtn.onclick = () => selectDoc(nextDoc.id);
    } else {
      nextBtn.classList.add("hidden");
    }
  }

  /* =========================================================
     Safe DOM-Based Markdown Parser & Renderer (Zero innerHTML)
     ========================================================= */

  function renderMarkdownToFragment(src, ctx) {
    const normalized = (src || "").replace(/\r\n?/g, "\n");
    let lines = normalized.split("\n");

    // Strip optional YAML frontmatter
    if (lines.length >= 3 && lines[0].trim() === "---") {
      for (let i = 1; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t === "---" || t === "...") {
          lines = lines.slice(i + 1);
          break;
        }
      }
    }

    const frag = document.createDocumentFragment();
    parseBlocksInto(lines, frag, ctx);
    return frag;
  }

  function isFenceStart(line) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})\s*([^\s`]*).*$/);
    if (!m) return null;
    return { char: m[1][0], len: m[1].length, lang: (m[2] || "").toLowerCase() };
  }

  function isFenceEnd(line, fence) {
    const trimmed = line.trim();
    if (trimmed.length < fence.len) return false;
    for (let i = 0; i < trimmed.length; i++) {
      if (trimmed[i] !== fence.char) return false;
    }
    return true;
  }

  function isHorizontalRule(line) {
    const t = line.trim();
    return /^(\*{3,}|-{3,}|_{3,})$/.test(t.replace(/\s+/g, "")) && t.length >= 3;
  }

  function isTableSeparator(line) {
    const t = line.trim();
    if (!t.includes("-")) return false;
    const cells = splitTableRow(t);
    if (cells.length === 0) return false;
    return cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
  }

  function splitTableRow(line) {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);

    const cells = [];
    let cur = "";
    let inCode = false;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === "\\" && i + 1 < s.length && s[i + 1] === "|") {
        cur += "|";
        i++;
        continue;
      }
      if (ch === "`") {
        inCode = !inCode;
        cur += ch;
        continue;
      }
      if (ch === "|" && !inCode) {
        cells.push(cur.trim());
        cur = "";
        continue;
      }
      cur += ch;
    }
    cells.push(cur.trim());
    return cells;
  }

  function parseTableAlignments(sepLine) {
    return splitTableRow(sepLine).map((cell) => {
      const t = cell.trim();
      const left = t.startsWith(":");
      const right = t.endsWith(":");
      if (left && right) return "center";
      if (right) return "right";
      return "left";
    });
  }

  function matchListStart(line) {
    const ul = line.match(/^(\s*)([-*+])\s+(.*)$/);
    if (ul) {
      return { type: "ul", indent: ul[1].length, markerLen: ul[1].length + 2, text: ul[3] };
    }
    const ol = line.match(/^(\s*)(\d{1,9})[.)]\s+(.*)$/);
    if (ol) {
      return {
        type: "ol",
        indent: ol[1].length,
        start: parseInt(ol[2], 10),
        markerLen: ol[1].length + ol[2].length + 2,
        text: ol[3],
      };
    }
    return null;
  }

  function parseBlocksInto(lines, container, ctx) {
    ctx.blockDepth = (ctx.blockDepth || 0) + 1;
    if (ctx.blockDepth > 16) {
      const p = document.createElement("p");
      p.textContent = lines.join("\n");
      container.appendChild(p);
      ctx.blockDepth--;
      return;
    }
    try {
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      // Blank line
      if (trimmed === "") {
        i++;
        continue;
      }

      // Fenced code block
      const fence = isFenceStart(line);
      if (fence) {
        const codeLines = [];
        i++;
        while (i < lines.length && !isFenceEnd(lines[i], fence)) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++; // consume closing fence
        container.appendChild(buildCodeBlock(codeLines.join("\n"), fence.lang));
        continue;
      }

      // ATX Heading (# .. ######)
      const hMatch = line.match(/^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*\s*$/);
      if (hMatch) {
        const level = hMatch[1].length;
        const rawText = (hMatch[2] || "").trim();
        container.appendChild(buildHeading(level, rawText, ctx));
        i++;
        continue;
      }

      // Horizontal Rule
      if (isHorizontalRule(line)) {
        container.appendChild(document.createElement("hr"));
        i++;
        continue;
      }

      // Blockquote (and GitHub Callouts)
      if (/^ {0,3}>\s?/.test(line)) {
        const quoteLines = [];
        while (i < lines.length) {
          if (/^ {0,3}>\s?/.test(lines[i])) {
            quoteLines.push(lines[i].replace(/^ {0,3}>\s?/, ""));
            i++;
          } else if (lines[i].trim() !== "" && quoteLines.length > 0 && !isFenceStart(lines[i]) && !matchListStart(lines[i])) {
            // Lazy continuation line
            quoteLines.push(lines[i]);
            i++;
          } else {
            break;
          }
        }
        container.appendChild(buildBlockquote(quoteLines, ctx));
        continue;
      }

      // GFM Pipe Table
      if (i + 1 < lines.length && line.includes("|") && isTableSeparator(lines[i + 1])) {
        const headers = splitTableRow(line);
        const aligns = parseTableAlignments(lines[i + 1]);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() !== "" && lines[i].includes("|")) {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        container.appendChild(buildTable(headers, aligns, rows, ctx));
        continue;
      }

      // Lists (ordered / unordered / task lists, nested)
      const listStart = matchListStart(line);
      if (listStart) {
        const { el, nextIndex } = parseListBlock(lines, i, listStart.indent, listStart.type, ctx);
        container.appendChild(el);
        i = nextIndex > i ? nextIndex : i + 1;
        continue;
      }

      // Paragraph (with Setext heading check)
      const paraLines = [];
      while (i < lines.length) {
        const cur = lines[i];
        const t = cur.trim();
        if (t === "") break;
        if (paraLines.length > 0 && /^ {0,3}(=+|-+)\s*$/.test(cur)) {
          // Setext heading!
          const lvl = t.startsWith("=") ? 1 : 2;
          container.appendChild(buildHeading(lvl, paraLines.join(" ").trim(), ctx));
          paraLines.length = 0;
          i++;
          break;
        }
        if (paraLines.length > 0) {
          if (
            isFenceStart(cur) ||
            /^ {0,3}#{1,6}\s/.test(cur) ||
            /^ {0,3}>\s?/.test(cur) ||
            isHorizontalRule(cur) ||
            matchListStart(cur) ||
            (i + 1 < lines.length && cur.includes("|") && isTableSeparator(lines[i + 1]))
          ) {
            break;
          }
        }
        paraLines.push(cur);
        i++;
      }

      if (paraLines.length > 0) {
        const p = document.createElement("p");
        renderParagraphLines(paraLines, p, ctx);
        container.appendChild(p);
      }
    }
    } finally {
      ctx.blockDepth--;
    }
  }

  function renderParagraphLines(lines, target, ctx) {
    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx];
      const hardBreak = /  $/.test(raw) || /\\$/.test(raw);
      const clean = raw.replace(/\\$/, "").trim();
      renderInlineInto(clean, target, ctx);
      if (idx < lines.length - 1) {
        if (hardBreak) {
          target.appendChild(document.createElement("br"));
        } else {
          target.appendChild(document.createTextNode(" "));
        }
      }
    }
  }

  function buildHeading(level, rawText, ctx) {
    const h = document.createElement(`h${level}`);
    renderInlineInto(rawText, h, ctx);

    const plainText = (h.textContent || "").trim();
    const baseSlug = slugify(plainText);
    const count = ctx.slugCounts.get(baseSlug) || 0;
    ctx.slugCounts.set(baseSlug, count + 1);
    const id = count === 0 ? baseSlug : `${baseSlug}-${count}`;
    h.id = id;

    ctx.headings.push({ level, id, text: plainText });

    const anchor = document.createElement("a");
    anchor.className = "md-heading-anchor";
    anchor.href = `#${id}`;
    anchor.textContent = "#";
    anchor.setAttribute("aria-label", `Link către secțiunea ${plainText}`);
    anchor.addEventListener("click", (e) => {
      e.preventDefault();
      h.scrollIntoView({ behavior: "smooth", block: "start" });
      const url = new URL(window.location.href);
      url.hash = id;
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    });
    h.appendChild(anchor);
    return h;
  }

  function buildBlockquote(quoteLines, ctx) {
    // Check GitHub callout syntax: [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION]
    const first = (quoteLines[0] || "").trim();
    const alertMatch = first.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/i);
    if (alertMatch) {
      const kind = alertMatch[1].toLowerCase();
      const labels = {
        note: "Notă",
        tip: "Sfat",
        important: "Important",
        warning: "Atenție",
        caution: "Avertisment",
      };
      const icons = {
        note: "ℹ",
        tip: "✦",
        important: "◈",
        warning: "⚠",
        caution: "⛔",
      };
      const box = document.createElement("div");
      box.className = `md-callout ${kind}`;

      const title = document.createElement("div");
      title.className = "md-callout-title";
      title.textContent = `${icons[kind] || "•"} ${labels[kind] || kind}`;
      box.appendChild(title);

      parseBlocksInto(quoteLines.slice(1), box, ctx);
      return box;
    }

    const bq = document.createElement("blockquote");
    parseBlocksInto(quoteLines, bq, ctx);
    return bq;
  }

  function buildTable(headers, aligns, rows, ctx) {
    const wrap = document.createElement("div");
    wrap.className = "md-table-wrap";

    const table = document.createElement("table");
    const thead = document.createElement("thead");
    const headRow = document.createElement("tr");

    headers.forEach((hText, idx) => {
      const th = document.createElement("th");
      if (aligns[idx] && aligns[idx] !== "left") {
        th.style.textAlign = aligns[idx];
      }
      renderInlineInto(hText, th, ctx);
      headRow.appendChild(th);
    });
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = document.createElement("tbody");
    for (const row of rows) {
      const tr = document.createElement("tr");
      const colCount = Math.max(headers.length, row.length);
      for (let c = 0; c < colCount; c++) {
        const td = document.createElement("td");
        if (aligns[c] && aligns[c] !== "left") {
          td.style.textAlign = aligns[c];
        }
        renderInlineInto(row[c] || "", td, ctx);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
  }

  function parseListBlock(lines, startIdx, baseIndent, listType, ctx) {
    const listEl = document.createElement(listType);
    let i = startIdx;
    let firstStartNum = null;
    let hasTaskItems = false;

    while (i < lines.length) {
      const m = matchListStart(lines[i]);
      if (!m || m.indent !== baseIndent || m.type !== listType) {
        break;
      }
      if (listType === "ol" && firstStartNum === null && m.start !== 1) {
        firstStartNum = m.start;
        listEl.start = firstStartNum;
      }

      // Collect all lines belonging to this list item
      const itemLines = [m.text];
      const contentIndent = Math.max(m.indent + 2, m.markerLen);
      i++;

      let inItemFence = null;
      while (i < lines.length) {
        const cur = lines[i];

        if (inItemFence) {
          const stripped = stripLeadingSpaces(cur, contentIndent);
          itemLines.push(stripped);
          if (isFenceEnd(stripped, inItemFence)) {
            inItemFence = null;
          }
          i++;
          continue;
        }

        if (cur.trim() === "") {
          // Peek ahead to see if list item continues (indented block or nested list)
          let peek = i + 1;
          while (peek < lines.length && lines[peek].trim() === "") peek++;
          if (peek < lines.length) {
            const nextLine = lines[peek];
            const nextIndent = nextLine.match(/^(\s*)/)[1].length;
            const nextMatch = matchListStart(nextLine);
            if (nextIndent >= baseIndent + 2 && (!nextMatch || nextMatch.indent > baseIndent)) {
              itemLines.push("");
              i++;
              continue;
            }
            if (nextMatch && nextMatch.indent === baseIndent && nextMatch.type === listType) {
              // Loose list: blank line before next sibling item
              i = peek;
              break;
            }
          }
          break;
        }

        const nextM = matchListStart(cur);
        if (nextM && nextM.indent <= baseIndent) {
          break;
        }

        const curIndent = cur.match(/^(\s*)/)[1].length;
        if (curIndent >= baseIndent + 2) {
          const stripped = stripLeadingSpaces(cur, Math.min(curIndent, contentIndent));
          const f = isFenceStart(stripped);
          if (f) inItemFence = f;
          itemLines.push(stripped);
          i++;
          continue;
        }

        // Lazy continuation of a wrapped paragraph line inside list item
        if (!isFenceStart(cur) && !/^ {0,3}#{1,6}\s/.test(cur) && !isHorizontalRule(cur) && !/^ {0,3}>\s?/.test(cur)) {
          itemLines.push(cur.trim());
          i++;
          continue;
        }

        break;
      }

      const li = document.createElement("li");
      const taskMatch = listType === "ul" ? itemLines[0].match(/^\[([ xX])\]\s+(.*)$/) : null;

      if (taskMatch) {
        hasTaskItems = true;
        const checked = taskMatch[1].toLowerCase() === "x";
        ctx.tasksTotal++;
        if (checked) ctx.tasksChecked++;

        li.className = `md-task-item ${checked ? "checked" : ""}`;
        const box = document.createElement("span");
        box.className = "md-task-box";
        box.setAttribute("aria-hidden", "true");
        box.textContent = checked ? "✓" : "";

        const body = document.createElement("div");
        body.className = "md-task-body";
        itemLines[0] = taskMatch[2];
        renderListItemLines(itemLines, body, ctx);

        li.appendChild(box);
        li.appendChild(body);
      } else {
        renderListItemLines(itemLines, li, ctx);
      }

      listEl.appendChild(li);
    }

    if (hasTaskItems) {
      listEl.classList.add("md-task-list");
    }

    return { el: listEl, nextIndex: i };
  }

  function renderListItemLines(itemLines, target, ctx) {
    // Check if item contains block structures (fences, nested lists, quotes, multiple paragraphs)
    const hasBlock = itemLines.some((l, idx) => {
      if (idx === 0) return false;
      return l.trim() === "" || isFenceStart(l) || matchListStart(l) || /^ {0,3}>\s?/.test(l);
    });

    if (!hasBlock) {
      renderParagraphLines(itemLines, target, ctx);
    } else {
      parseBlocksInto(itemLines, target, ctx);
    }
  }

  function stripLeadingSpaces(line, maxStrip) {
    let n = 0;
    while (n < maxStrip && n < line.length && line[n] === " ") {
      n++;
    }
    return line.slice(n);
  }

  /* ---------------- Code Blocks + Safe Syntax Highlighting ---------------- */

  function buildCodeBlock(code, lang) {
    const wrap = document.createElement("div");
    wrap.className = "md-code-block";

    const head = document.createElement("div");
    head.className = "md-code-head";

    const langLabel = document.createElement("span");
    langLabel.className = "md-code-lang";
    langLabel.textContent = lang || "text";

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "md-code-copy";
    copyBtn.textContent = "Copiază";
    copyBtn.addEventListener("click", async () => {
      const ok = await copyText(code);
      if (ok) {
        copyBtn.textContent = "Copiat ✓";
        copyBtn.classList.add("copied");
        setTimeout(() => {
          copyBtn.textContent = "Copiază";
          copyBtn.classList.remove("copied");
        }, 1800);
      }
    });

    head.appendChild(langLabel);
    head.appendChild(copyBtn);

    const pre = document.createElement("pre");
    const codeEl = document.createElement("code");
    highlightCodeInto(code, lang, codeEl);
    pre.appendChild(codeEl);

    wrap.appendChild(head);
    wrap.appendChild(pre);
    return wrap;
  }

  function highlightCodeInto(code, lang, container) {
    const l = (lang || "").toLowerCase();
    const lines = code.split("\n");

    const isShell = ["bash", "sh", "shell", "zsh", "powershell", "ps1", "cmd", "cron"].includes(l);
    const isJSON = l === "json";
    const isConfig = ["ini", "env", "sshconfig", "caddy", "caddyfile", "yaml", "yml", "toml"].includes(l);
    const isCode = ["js", "ts", "javascript", "typescript", "go", "python", "py", "sql"].includes(l);

    lines.forEach((line, idx) => {
      if (isShell) {
        highlightShellLine(line, container);
      } else if (isJSON) {
        highlightJSONLine(line, container);
      } else if (isConfig) {
        highlightConfigLine(line, container);
      } else if (isCode) {
        highlightGenericCodeLine(line, container);
      } else {
        container.appendChild(document.createTextNode(line));
      }
      if (idx < lines.length - 1) {
        container.appendChild(document.createTextNode("\n"));
      }
    });
  }

  function appendTok(parent, text, cls) {
    if (!text) return;
    if (!cls) {
      parent.appendChild(document.createTextNode(text));
      return;
    }
    const span = document.createElement("span");
    span.className = cls;
    span.textContent = text;
    parent.appendChild(span);
  }

  function highlightShellLine(line, parent) {
    // Full-line comment
    if (/^\s*#/.test(line)) {
      appendTok(parent, line, "tok-cmt");
      return;
    }
    // Split trailing comment outside quotes
    let codePart = line;
    let cmtPart = "";
    let quote = "";
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (ch === quote && line[i - 1] !== "\\") quote = "";
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) {
        codePart = line.slice(0, i);
        cmtPart = line.slice(i);
        break;
      }
    }

    const tokenRe = /("(?:\\.|[^"\\])*"|'(?:[^'\\]|\\.)*'|\$\{?[A-Za-z_][A-Za-z0-9_:.]*\}?|\s--?[A-Za-z0-9-]+|\b(?:sudo|ssh|scp|curl|systemctl|journalctl|caddy|tar|cp|rm|mkdir|chmod|chown|ls|cat|grep|awk|sed|echo|cd|bash|python3|node|npm|go|sqlite3|pg_dump|iptables|ufw|vps-backup|vps-restore|Invoke-WebRequest|Set-Content)\b)/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(codePart)) !== null) {
      if (m.index > last) {
        appendTok(parent, codePart.slice(last, m.index), null);
      }
      const tok = m[0];
      if (tok.startsWith('"') || tok.startsWith("'")) {
        appendTok(parent, tok, "tok-str");
      } else if (tok.startsWith("$")) {
        appendTok(parent, tok, "tok-var");
      } else if (/^\s-/.test(tok)) {
        appendTok(parent, tok[0], null);
        appendTok(parent, tok.slice(1), "tok-flag");
      } else {
        appendTok(parent, tok, "tok-cmd");
      }
      last = m.index + tok.length;
    }
    if (last < codePart.length) {
      appendTok(parent, codePart.slice(last), null);
    }
    if (cmtPart) {
      appendTok(parent, cmtPart, "tok-cmt");
    }
  }

  function highlightJSONLine(line, parent) {
    const tokenRe = /("(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?)/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(line)) !== null) {
      if (m.index > last) appendTok(parent, line.slice(last, m.index), null);
      const tok = m[0];
      if (tok.startsWith('"')) {
        const after = line.slice(m.index + tok.length);
        appendTok(parent, tok, /^\s*:/.test(after) ? "tok-key" : "tok-str");
      } else if (/^(true|false|null)$/.test(tok)) {
        appendTok(parent, tok, "tok-kw");
      } else {
        appendTok(parent, tok, "tok-num");
      }
      last = m.index + tok.length;
    }
    if (last < line.length) appendTok(parent, line.slice(last), null);
  }

  function highlightConfigLine(line, parent) {
    if (/^\s*[#;]/.test(line)) {
      appendTok(parent, line, "tok-cmt");
      return;
    }
    if (/^\s*\[[^\]]+\]\s*$/.test(line)) {
      appendTok(parent, line, "tok-kw");
      return;
    }
    const kv = line.match(/^(\s*[A-Za-z0-9_.-]+)(\s*[=:]\s*)(.*)$/);
    if (kv) {
      appendTok(parent, kv[1], "tok-key");
      appendTok(parent, kv[2], null);
      appendTok(parent, kv[3], "tok-str");
      return;
    }
    appendTok(parent, line, null);
  }

  function highlightGenericCodeLine(line, parent) {
    if (/^\s*(\/\/|#|--)/.test(line)) {
      appendTok(parent, line, "tok-cmt");
      return;
    }
    const tokenRe = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b(?:func|return|if|else|for|range|type|struct|import|package|const|let|var|async|await|def|class|from|try|except|SELECT|FROM|WHERE|INSERT|UPDATE|DELETE|true|false|nil|null|None)\b|\b\d+(?:\.\d+)?\b)/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(line)) !== null) {
      if (m.index > last) appendTok(parent, line.slice(last, m.index), null);
      const tok = m[0];
      if (tok.startsWith('"') || tok.startsWith("'")) {
        appendTok(parent, tok, "tok-str");
      } else if (/^\d/.test(tok)) {
        appendTok(parent, tok, "tok-num");
      } else {
        appendTok(parent, tok, "tok-kw");
      }
      last = m.index + tok.length;
    }
    if (last < line.length) appendTok(parent, line.slice(last), null);
  }

  /* ---------------- Inline Markdown Parser ---------------- */

  function renderInlineInto(text, parent, ctx) {
    if (!text) return;

    ctx.inlineDepth = (ctx.inlineDepth || 0) + 1;
    if (ctx.inlineDepth > 16) {
      parent.appendChild(document.createTextNode(text));
      ctx.inlineDepth--;
      return;
    }

    try {
    let i = 0;
    let buf = "";
    const flush = () => {
      if (buf) {
        parent.appendChild(document.createTextNode(buf));
        buf = "";
      }
    };

    while (i < text.length) {
      const ch = text[i];

      // 1. Backslash escape
      if (ch === "\\" && i + 1 < text.length && /[\\`*_{}[\]()#+\-.!|<>~]/.test(text[i + 1])) {
        buf += text[i + 1];
        i += 2;
        continue;
      }

      // 2. Inline code (`...` or ``...``)
      if (ch === "`") {
        let ticks = 1;
        while (i + ticks < text.length && text[i + ticks] === "`") ticks++;
        const closer = "`".repeat(ticks);
        const end = text.indexOf(closer, i + ticks);
        if (end !== -1) {
          flush();
          let codeStr = text.slice(i + ticks, end);
          if (codeStr.length >= 2 && codeStr.startsWith(" ") && codeStr.endsWith(" ") && codeStr.trim() !== "") {
            codeStr = codeStr.slice(1, -1);
          }
          const codeEl = document.createElement("code");
          codeEl.textContent = codeStr;
          parent.appendChild(codeEl);
          i = end + ticks;
          continue;
        }
      }

      // 3. Image ![alt](url)
      if (ch === "!" && text[i + 1] === "[") {
        const parsed = parseMarkdownLinkAt(text, i + 1);
        if (parsed) {
          flush();
          const safeUrl = sanitizeURL(parsed.url, true);
          if (safeUrl) {
            const img = document.createElement("img");
            img.src = safeUrl;
            img.alt = parsed.label;
            img.loading = "lazy";
            parent.appendChild(img);
          } else {
            parent.appendChild(document.createTextNode(parsed.label));
          }
          i = parsed.nextIdx;
          continue;
        }
      }

      // 4. Link [label](url) (never nest links inside links)
      if (ch === "[" && !ctx.inLink) {
        const parsed = parseMarkdownLinkAt(text, i);
        if (parsed) {
          flush();
          parent.appendChild(buildLinkElement(parsed.label, parsed.url, ctx, false));
          i = parsed.nextIdx;
          continue;
        }
      }

      // 5. Angle-bracket autolink <https://...>
      if (ch === "<" && !ctx.inLink) {
        const m = text.slice(i).match(/^<(https?:\/\/[^\s<>]+|mailto:[^\s<>]+)>/i);
        if (m) {
          flush();
          parent.appendChild(buildLinkElement(m[1].replace(/^mailto:/i, ""), m[1], ctx, true));
          i += m[0].length;
          continue;
        }
      }

      // 6. Bare URL https://... or http://...
      if (!ctx.inLink && (ch === "h" || ch === "H") && (i === 0 || /[\s([{"'„*]/.test(text[i - 1]))) {
        const m = text.slice(i).match(/^https?:\/\/[^\s<>"'`*]+/i);
        if (m) {
          let rawUrl = m[0];
          // Trim trailing sentence punctuation
          while (/[.,;:!?)}\]]$/.test(rawUrl)) {
            if (rawUrl.endsWith(")")) {
              const opens = (rawUrl.match(/\(/g) || []).length;
              const closes = (rawUrl.match(/\)/g) || []).length;
              if (closes <= opens) break;
            }
            rawUrl = rawUrl.slice(0, -1);
          }
          if (rawUrl.length > 8) {
            flush();
            parent.appendChild(buildLinkElement(rawUrl, rawUrl, ctx, true));
            i += rawUrl.length;
            continue;
          }
        }
      }

      // 7. Bold + Italic ***text***
      if (text.startsWith("***", i)) {
        const end = findClosingDelimiter(text, i + 3, "***");
        if (end !== -1) {
          flush();
          const strong = document.createElement("strong");
          const em = document.createElement("em");
          renderInlineInto(text.slice(i + 3, end), em, ctx);
          strong.appendChild(em);
          parent.appendChild(strong);
          i = end + 3;
          continue;
        }
      }

      // 8. Bold **text** or __text__
      if (text.startsWith("**", i) || (text.startsWith("__", i) && isWordBoundaryBefore(text, i))) {
        const delim = text.slice(i, i + 2);
        const end = findClosingDelimiter(text, i + 2, delim);
        if (end !== -1 && (delim === "**" || isWordBoundaryAfter(text, end + 2))) {
          flush();
          const strong = document.createElement("strong");
          renderInlineInto(text.slice(i + 2, end), strong, ctx);
          parent.appendChild(strong);
          i = end + 2;
          continue;
        }
      }

      // 9. Strikethrough ~~text~~
      if (text.startsWith("~~", i)) {
        const end = findClosingDelimiter(text, i + 2, "~~");
        if (end !== -1) {
          flush();
          const del = document.createElement("del");
          renderInlineInto(text.slice(i + 2, end), del, ctx);
          parent.appendChild(del);
          i = end + 2;
          continue;
        }
      }

      // 10. Italic *text* or _text_ (word-boundary safe for underscores!)
      if (ch === "*" || (ch === "_" && isWordBoundaryBefore(text, i))) {
        if (text[i + 1] && text[i + 1] !== " " && text[i + 1] !== ch) {
          const end = findClosingDelimiter(text, i + 1, ch);
          if (end !== -1 && text[end - 1] !== " " && (ch === "*" || isWordBoundaryAfter(text, end + 1))) {
            flush();
            const em = document.createElement("em");
            renderInlineInto(text.slice(i + 1, end), em, ctx);
            parent.appendChild(em);
            i = end + 1;
            continue;
          }
        }
      }

      buf += ch;
      i++;
    }

    flush();
    } finally {
      ctx.inlineDepth--;
    }
  }

  function isWordBoundaryBefore(text, idx) {
    return idx === 0 || !/[A-Za-z0-9]/.test(text[idx - 1]);
  }

  function isWordBoundaryAfter(text, idx) {
    return idx >= text.length || !/[A-Za-z0-9]/.test(text[idx]);
  }

  function findClosingDelimiter(text, fromIdx, delim) {
    let i = fromIdx;
    while (i < text.length) {
      if (text[i] === "\\") {
        i += 2;
        continue;
      }
      if (text[i] === "`") {
        const nextTick = text.indexOf("`", i + 1);
        if (nextTick !== -1) {
          i = nextTick + 1;
          continue;
        }
      }
      if (text.startsWith(delim, i) && i > fromIdx) {
        return i;
      }
      i++;
    }
    return -1;
  }

  function parseMarkdownLinkAt(text, startIdx) {
    // Expects text[startIdx] === '['
    let depth = 0;
    let closeBracket = -1;
    for (let i = startIdx; i < text.length; i++) {
      if (text[i] === "\\") {
        i++;
        continue;
      }
      if (text[i] === "[") depth++;
      else if (text[i] === "]") {
        depth--;
        if (depth === 0) {
          closeBracket = i;
          break;
        }
      }
    }
    if (closeBracket === -1 || text[closeBracket + 1] !== "(") return null;

    let parenDepth = 0;
    let closeParen = -1;
    for (let i = closeBracket + 1; i < text.length; i++) {
      if (text[i] === "\\") {
        i++;
        continue;
      }
      if (text[i] === "(") parenDepth++;
      else if (text[i] === ")") {
        parenDepth--;
        if (parenDepth === 0) {
          closeParen = i;
          break;
        }
      }
    }
    if (closeParen === -1) return null;

    const label = text.slice(startIdx + 1, closeBracket);
    let url = text.slice(closeBracket + 2, closeParen).trim();
    // Strip optional title inside link e.g. (url "title")
    const titleSplit = url.match(/^(\S+)\s+["'].*["']$/);
    if (titleSplit) url = titleSplit[1];
    url = url.replace(/^<|>$/g, "");

    return { label, url, nextIdx: closeParen + 1 };
  }

  function sanitizeURL(rawUrl, allowDataImage = false) {
    const u = (rawUrl || "").trim();
    if (!u) return null;
    if (u.startsWith("#")) return u;
    if (/^https?:\/\//i.test(u) || /^mailto:/i.test(u)) return u;
    if (allowDataImage && /^data:image\/(png|jpeg|gif|webp|svg\+xml);base64,/i.test(u)) return u;
    // Relative path without scheme
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(u)) return u;
    return null;
  }

  function resolveRelativeDocLink(rawUrl, currentDoc) {
    if (!currentDoc) return null;
    const [pathPart, hashPart] = rawUrl.split("#");
    if (!/\.md(own)?$/i.test(pathPart) && !/\.markdown$/i.test(pathPart)) {
      return null;
    }

    const cleanTarget = pathPart.replace(/^\.\//, "").toLowerCase();
    const baseName = cleanTarget.split("/").pop();

    // 1. Prefer same directory / same group match
    const curDir = currentDoc.path.slice(0, currentDoc.path.lastIndexOf("/") + 1).toLowerCase();
    for (const doc of state.flatDocs) {
      if (doc.path.toLowerCase() === curDir + cleanTarget) {
        return { id: doc.id, hash: hashPart ? `#${hashPart}` : "" };
      }
    }
    for (const doc of state.flatDocs) {
      if (doc.group === currentDoc.group && doc.filename.toLowerCase() === baseName) {
        return { id: doc.id, hash: hashPart ? `#${hashPart}` : "" };
      }
    }
    for (const doc of state.flatDocs) {
      if (doc.filename.toLowerCase() === baseName) {
        return { id: doc.id, hash: hashPart ? `#${hashPart}` : "" };
      }
    }
    return null;
  }

  function renderLinkLabel(label, target, ctx, plainLabel) {
    if (plainLabel) {
      target.textContent = label;
      return;
    }
    const prevInLink = Boolean(ctx.inLink);
    ctx.inLink = true;
    try {
      renderInlineInto(label, target, ctx);
    } finally {
      ctx.inLink = prevInLink;
    }
  }

  function buildLinkElement(label, rawUrl, ctx, plainLabel = false) {
    const safeUrl = sanitizeURL(rawUrl, false);
    if (!safeUrl) {
      const span = document.createElement("span");
      renderLinkLabel(label, span, ctx, plainLabel);
      return span;
    }

    // Internal hash anchor
    if (safeUrl.startsWith("#")) {
      const a = document.createElement("a");
      a.href = safeUrl;
      renderLinkLabel(label, a, ctx, plainLabel);
      a.addEventListener("click", (e) => {
        e.preventDefault();
        const target = document.getElementById(safeUrl.slice(1));
        if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      return a;
    }

    // Relative link to another discovered .md doc
    if (!/^https?:\/\//i.test(safeUrl) && !/^mailto:/i.test(safeUrl)) {
      const resolved = resolveRelativeDocLink(safeUrl, ctx.currentDoc);
      if (resolved) {
        const a = document.createElement("a");
        a.className = "md-doc-link";
        a.href = `/docs?doc=${encodeURIComponent(resolved.id)}${resolved.hash}`;
        a.title = `Deschide ${rawUrl}`;
        renderLinkLabel(label, a, ctx, plainLabel);
        a.addEventListener("click", (e) => {
          e.preventDefault();
          selectDoc(resolved.id, { hash: resolved.hash });
        });
        return a;
      }
      // Unresolved relative link: render safely as code/text instead of dead link
      const span = document.createElement("code");
      span.textContent = label || rawUrl;
      return span;
    }

    // External http(s) / mailto link
    const a = document.createElement("a");
    a.href = safeUrl;
    if (/^https?:\/\//i.test(safeUrl)) {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
    renderLinkLabel(label, a, ctx, plainLabel);
    return a;
  }

  /* ---------------- Mobile Sidebar Helpers ---------------- */

  function openMobileSidebar() {
    $("docs-sidebar").classList.add("open");
    $("sidebar-backdrop").classList.remove("hidden");
  }

  function closeMobileSidebar() {
    $("docs-sidebar").classList.remove("open");
    $("sidebar-backdrop").classList.add("hidden");
  }

  /* ---------------- Event Bindings ---------------- */

  function bindEvents() {
    // Login form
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
            username: $("login-user").value.trim(),
            password: $("login-pass").value,
          },
        });
        state.username = res.username || "";
        state.demo = Boolean(res.demo);
        showApp();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove("hidden");
        $("login-pass").select();
      } finally {
        btn.disabled = false;
        btn.textContent = "Deschide documentația";
      }
    });

    // Logout
    $("btn-logout").addEventListener("click", async () => {
      try {
        await api("/api/auth/logout", { method: "POST" });
      } catch (_) {}
      showLogin();
    });

    // Refresh
    $("btn-refresh").addEventListener("click", async () => {
      await loadDocsIndex(false);
      toast("Documentația a fost actualizată.", "ok");
    });

    // Raw / Rendered toggle
    $("btn-raw-toggle").addEventListener("click", () => {
      if (!state.activeDocMeta) return;
      state.showRaw = !state.showRaw;
      renderActiveDocument();
      updateHeaderButtons();
    });

    // Copy Markdown
    $("btn-copy-md").addEventListener("click", () => {
      if (!state.activeContent) return;
      copyText(state.activeContent, "Conținutul Markdown a fost copiat.");
    });

    // Copy file path
    $("doc-path-btn").addEventListener("click", () => {
      if (!state.activeDocMeta) return;
      copyText(state.activeDocMeta.path, "Calea fișierului a fost copiată.");
    });

    // Sidebar search
    $("docs-search").addEventListener("input", (e) => {
      state.search = e.target.value;
      renderSidebar();
    });

    // Mobile sidebar toggle
    $("btn-sidebar-toggle").addEventListener("click", () => {
      if ($("docs-sidebar").classList.contains("open")) {
        closeMobileSidebar();
      } else {
        openMobileSidebar();
      }
    });
    $("sidebar-backdrop").addEventListener("click", closeMobileSidebar);

    // Scroll spy for TOC
    let scrollTick = false;
    $("docs-main").addEventListener("scroll", () => {
      if (scrollTick) return;
      scrollTick = true;
      requestAnimationFrame(() => {
        scrollTick = false;
        updateTocScrollSpy();
      });
    });

    // Keyboard shortcuts
    document.addEventListener("keydown", (e) => {
      if (!state.authenticated) return;
      const tag = (e.target && e.target.tagName) || "";
      const isInput = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if (e.key === "Escape") {
        closeMobileSidebar();
        if (isInput && e.target === $("docs-search")) {
          e.target.blur();
        }
        return;
      }

      if (isInput) return;

      if (e.key === "/") {
        e.preventDefault();
        openMobileSidebar();
        $("docs-search").focus();
      } else if (e.key === "r" || e.key === "R") {
        loadDocsIndex(false);
        toast("Documentația a fost actualizată.", "ok");
      }
    });
  }

  init();
})();
