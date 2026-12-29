/* mdview 前端：左侧文件树 + 右侧预览 */
(() => {
  const $ = (id) => document.getElementById(id);
  const treeEl = $("tree");
  const contentEl = $("content");
  const titleEl = $("title");
  const pathEl = $("path");
  const copyPathBtn = $("copyPathBtn");
  const countEl = $("count");
  const searchEl = $("search");
  const dotEl = $("dot");
  const statusEl = $("statusText");
  const collapseAllBtn = $("collapseAllBtn");

  let tree = [];
  let activePath = null;
  let filter = "";
  let currentRenderKey = ""; // 防止旧请求覆盖新内容
  // 折叠状态必须存在 DOM 之外：每次 select 都会重建文件树，存 DOM 上会被冲掉
  // 并持久化到 localStorage，刷新页面后保持上次的折叠/展开状态
  const collapsedDirs = new Set();
  const COLLAPSE_KEY = "mdview:collapsed";
  try {
    const saved = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "[]");
    if (Array.isArray(saved)) for (const k of saved) if (typeof k === "string") collapsedDirs.add(k);
  } catch {
    /* 没有存档或格式坏了，当全展开 */
  }
  const saveCollapsed = () => {
    try {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...collapsedDirs]));
    } catch {
      /* 隐私模式等写不进去就算了 */
    }
  };
  const nodeKey = (node) => node.path ?? node.dir ?? node.name ?? "";

  // 折叠箭头：比字体符号更清晰、大小可控
  const CARET_SVG =
    '<svg viewBox="0 0 16 16" width="10" height="10" aria-hidden="true">' +
    '<path d="M4 6.5 L8 10.5 L12 6.5" fill="none" stroke="currentColor" ' +
    'stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  // ---------- 主题 ----------
  const THEME_KEY = "mdview:theme";
  function applyTheme(t) {
    document.documentElement.dataset.theme = t;
    $("hljsTheme").href = t === "light" ? "/hljs-light.css" : "/hljs-dark.css";
    localStorage.setItem(THEME_KEY, t);
  }
  applyTheme(localStorage.getItem(THEME_KEY) || "dark");
  $("themeBtn").onclick = () =>
    applyTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light");

  // ---------- 工具 ----------
  function shortHome(p) {
    const home = p.match(/^\/Users\/[^/]+/);
    return home && p.startsWith(home[0]) ? "~" + p.slice(home[0].length) : p;
  }
  function relTime(ts) {
    const d = Date.now() - ts;
    if (d < 60e3) return "刚刚";
    if (d < 3600e3) return Math.floor(d / 60e3) + " 分钟前";
    if (d < 86400e3) return Math.floor(d / 3600e3) + " 小时前";
    const day = Math.floor(d / 86400e3);
    return day < 30 ? day + " 天前" : new Date(ts).toLocaleDateString("zh-CN");
  }
  function matches(node) {
    if (!filter) return true;
    const f = filter.toLowerCase();
    return node.name.toLowerCase().includes(f) || node.path.toLowerCase().includes(f);
  }
  // 顶层分组：显示相对 home 的路径（不带 ~，避免与 rtl 省略号方向冲突）
  function topLabel(p) {
    const home = p.match(/^\/Users\/[^/]+/);
    if (home && p.startsWith(home[0])) {
      const rel = p.slice(home[0].length).replace(/^\//, "");
      return rel || "~"; // home 本身直接显示 ~
    }
    return p;
  }

  // 递归收集所有文件节点，保持树上的显示顺序（供 j/k 导航用）
  function collectFiles(nodes, out) {
    for (const n of nodes) {
      for (const f of n.files ?? []) out.push(f);
      for (const c of n.children ?? []) collectFiles([c], out);
    }
    return out;
  }
  const flattenFiles = (nodes) => collectFiles(nodes, []).filter((f) => matches(f));

  // ---------- 渲染文件树（嵌套目录） ----------
  function countTree(nodes) {
    return nodes.reduce((n, g) => n + (g.count ?? g.files?.length ?? 0), 0);
  }
  function matchesNode(node) {
    if (!filter) return true;
    const f = filter.toLowerCase();
    // 树节点用 dir，文件节点用 path
    const key = node.path ?? node.dir ?? node.name ?? "";
    if (key.toLowerCase().includes(f)) return true;
    if ((node.children ?? []).some(matchesNode)) return true;
    return (node.files ?? []).some((x) => x.name.toLowerCase().includes(f));
  }

  function makeFileRow(f) {
    const row = document.createElement("div");
    row.className =
      "file" + (f.path === activePath ? " active" : "") + (f.exists === false ? " missing" : "");
    row.title = f.path;
    row.innerHTML =
      `<span class="name">${f.name}</span>` +
      `<span class="time">${relTime(f.openedAt)}</span>` +
      `<span class="del" title="从列表移除">×</span>`;
    row.onclick = (e) => {
      if (e.target.classList.contains("del")) {
        fetch("/api/close", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: f.path }),
        });
        return;
      }
      select(f.path);
    };
    return row;
  }

  function makeGroupEl(node, depth) {
    if (!matchesNode(node)) return null;
    const g = document.createElement("div");
    g.className = "group";
    // 当前选中文件所在目录（直接父分组）也加一层淡色底，便于定位
    if ((node.files ?? []).some((f) => f.path === activePath)) g.classList.add("has-active");

    const key = nodeKey(node);
    // 过滤时强制展开，否则匹配到的文件会藏在折叠目录里；折叠状态仍保留在 Set 中
    if (!filter && collapsedDirs.has(key)) g.classList.add("collapsed");

    const head = document.createElement("div");
    head.className = "group-head";
    // 缩进完全交给 CSS 嵌套，避免和 JS 内联 padding 叠加
    const label = depth > 0 ? node.name : topLabel(node.dir || node.name);
    head.title = shortHome(node.dir || node.name);
    head.innerHTML =
      `<span class="caret">${CARET_SVG}</span><span class="dir">${label}</span>` +
      `<span class="n">${node.count ?? node.files.length}</span>` +
      `<span class="del" title="从列表移除整个目录（不会删除磁盘文件）">×</span>`;
    head.onclick = (e) => {
      if (e.target.classList.contains("del")) {
        fetch("/api/close-dir", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ dir: node.dir }),
        });
        return;
      }
      g.classList.toggle("collapsed");
      if (g.classList.contains("collapsed")) collapsedDirs.add(key);
      else collapsedDirs.delete(key);
      saveCollapsed();
    };
    g.appendChild(head);

    // 直接文件层级最浅，排在子目录前面（子目录里的内容更深）
    for (const f of node.files ?? []) {
      if (!matchesNode({ ...f, files: [] })) continue;
      g.appendChild(makeFileRow(f));
    }
    for (const c of node.children ?? []) {
      const el = makeGroupEl(c, depth + 1);
      if (el) g.appendChild(el);
    }
    return g;
  }

  // ---------- 全部展开 / 收起 ----------
  function collectDirKeys(nodes, out) {
    for (const n of nodes) {
      out.push(nodeKey(n));
      if (n.children) collectDirKeys(n.children, out);
    }
    return out;
  }
  function syncCollapseAllBtn() {
    const { others } = collapseAllSets();
    const allCollapsed = others.length > 0 && others.every((k) => collapsedDirs.has(k));
    collapseAllBtn.classList.toggle("is-collapsed", allCollapsed);
    collapseAllBtn.title = allCollapsed ? "全部展开" : "全部收起（保留当前选中文件）";
  }

  /** 选中文件所在目录链（直接父分组 + 其祖先），一键收起时这些要留展开，否则文件就看不见了 */
  function activeDirKeys(nodes) {
    const out = new Set();
    if (!activePath) return out;
    const walk = (node) => {
      const self = (node.files ?? []).some((f) => f.path === activePath);
      let child = false;
      for (const c of node.children ?? []) if (walk(c)) child = true;
      if (self || child) {
        out.add(nodeKey(node));
        return true;
      }
      return false;
    };
    for (const n of nodes) walk(n);
    return out;
  }

  /** keep：必须保持展开的目录链；others：一键收起/展开要操作的其余目录 */
  function collapseAllSets() {
    const keep = activeDirKeys(tree);
    const others = collectDirKeys(tree, []).filter((k) => !keep.has(k));
    return { keep, others };
  }

  function renderTree() {
    syncCollapseAllBtn();
    countEl.textContent = String(countTree(tree));
    treeEl.innerHTML = "";
    let any = false;
    for (const group of tree) {
      const el = makeGroupEl(group, 0);
      if (el) {
        treeEl.appendChild(el);
        any = true;
      }
    }
    if (!any) {
      treeEl.innerHTML = `<div style="padding:14px 10px;color:var(--fg-faint);font-size:12px">${
        filter ? "没有匹配的文件" : "列表为空"
      }</div>`;
    }
  }

  // ---------- 选中并渲染 ----------
  async function select(path, opts = {}) {
    const key = path;
    currentRenderKey = key;
    if (opts.notify !== false) {
      fetch("/api/active", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path }),
      });
    }
    activePath = path;
    // 外部推送（nvim 等）选中了折叠目录里的文件时，展开它的目录链，别让选中项藏起来
    let reopened = false;
    for (const k of activeDirKeys(tree)) if (collapsedDirs.delete(k)) reopened = true;
    if (reopened) saveCollapsed();
    renderTree();

    const res = await fetch("/api/render?path=" + encodeURIComponent(path));
    const data = await res.json();
    if (currentRenderKey !== key) return; // 已有更新的选择

    titleEl.textContent = path.split("/").pop() || path;
    pathEl.textContent = shortHome(data.path || path);
    pathEl.title = data.path || path;
    copyPathBtn.classList.add("show");

    if (!data.exists) {
      contentEl.innerHTML = `<div class="empty"><p>文件已不存在</p><p class="hint">${shortHome(
        data.path || path
      )}</p></div>`;
      return;
    }
    contentEl.innerHTML = data.html || "";
    if (!opts.keepScroll) contentEl.scrollTop = 0;
  }

  function refreshActive() {
    if (activePath) select(activePath, { notify: false, keepScroll: true });
  }

  // ---------- SSE ----------
  function connect() {
    const es = new EventSource("/api/events");
    es.addEventListener("open", () => {
      dotEl.className = "dot on";
      statusEl.textContent = "已连接";
    });
    es.addEventListener("error", () => {
      dotEl.className = "dot off";
      statusEl.textContent = "重连中…";
    });
    es.addEventListener("state", (e) => {
      const data = JSON.parse(e.data);
      // data.tree 缺失时不要清空左侧列表（保持上次渲染结果）
      if (Array.isArray(data.tree)) {
        tree = data.tree;
        renderTree();
      } else {
        console.warn("[mdview] state 事件缺少 tree 字段", data);
      }
      if (data.activePath && data.activePath !== activePath) select(data.activePath, { notify: false });
    });
    es.addEventListener("changed", (e) => {
      const { path } = JSON.parse(e.data);
      if (path === activePath) refreshActive();
    });
    es.addEventListener("removed", (e) => {
      const { path } = JSON.parse(e.data);
      if (path === activePath) {
        contentEl.innerHTML = `<div class="empty"><p>文件已被删除或移动</p></div>`;
      }
    });
  }

  // ---------- 交互 ----------
  searchEl.addEventListener("input", () => {
    filter = searchEl.value.trim();
    renderTree();
  });

  collapseAllBtn.onclick = () => {
    const { keep, others } = collapseAllSets();
    const allCollapsed = others.length > 0 && others.every((k) => collapsedDirs.has(k));
    // 已全收起就恢复全展开；否则收起其余目录，选中文件那条路径始终留着展开
    if (allCollapsed) collapsedDirs.clear();
    else {
      for (const k of others) collapsedDirs.add(k);
      for (const k of keep) collapsedDirs.delete(k);
    }
    saveCollapsed();
    renderTree();
  };

  $("openBtn").onclick = async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    const label = btn.textContent;
    btn.textContent = "选择…";
    statusEl.textContent = "等待选择…";
    try {
      const res = await fetch("/api/pick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "auto" }),
      });
      const d = await res.json();
      if (!d.jobId) {
        statusEl.textContent = d.msg || "打开失败";
        return;
      }
      // 轮询：选择框可能开很久，不能让 HTTP 请求一直挂着
      const deadline = Date.now() + 10 * 60 * 1000;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 600));
        const pr = await fetch("/api/pick-result?job=" + d.jobId).then((r) => r.json());
        if (pr.status === "gone") break;
        if (pr.status !== "done") continue;
        const r2 = pr.result || {};
        if (r2.ok) {
          statusEl.textContent = r2.added ? `已添加 ${r2.added} 个文件` : "目录里没有 markdown";
          if (r2.activePath) select(r2.activePath, { notify: false });
        } else if (r2.msg !== "cancelled") {
          statusEl.textContent = r2.msg || "打开失败";
        }
        break;
      }
    } finally {
      btn.disabled = false;
      btn.textContent = label;
    }
  };

  $("clearBtn").onclick = () => {
    if (!confirm("清空整个最近打开列表？")) return;
    fetch("/api/clear", { method: "POST" });
    activePath = null;
    contentEl.innerHTML = `<div class="empty"><p>还没有打开任何 markdown。</p></div>`;
    titleEl.textContent = "未选择文件";
    pathEl.textContent = "";
    pathEl.title = "";
    copyPathBtn.classList.remove("show", "copied");
  };

  // 点击顶部路径：在左侧树里定位并滚动到当前文件（顺带展开它所在的折叠目录）
  pathEl.onclick = () => {
    if (!activePath) return;
    let changed = false;
    for (const k of activeDirKeys(tree)) if (collapsedDirs.delete(k)) changed = true;
    if (changed) {
      saveCollapsed();
      renderTree();
    }
    const row = treeEl.querySelector(".file.active");
    if (!row) return;
    row.scrollIntoView({ block: "center", behavior: "smooth" });
    row.classList.remove("flash");
    void row.offsetWidth; // 重建动画，连续点也能闪
    row.classList.add("flash");
    setTimeout(() => row.classList.remove("flash"), 1200);
  };

  // 复制顶部路径（title 存的是完整绝对路径，便于贴到终端）
  let copyTimer = null;
  copyPathBtn.onclick = async () => {
    const text = pathEl.title || pathEl.textContent;
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 剪贴板 API 不可用（非安全上下文等）时回退
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
    }
    copyPathBtn.classList.add("copied");
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => copyPathBtn.classList.remove("copied"), 1200);
  };

  $("editBtn").onclick = () => {
    if (!activePath) return;
    fetch("/api/open-in-nvim", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: activePath }),
    }).then((r) => r.json()).then((d) => {
      statusEl.textContent = d.ok ? "已发送到 nvim" : "nvim 未响应：" + d.msg;
    });
  };

  $("revealBtn").onclick = () => {
    if (!activePath) return;
    fetch("/api/reveal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: activePath }),
    });
  };

  // ---------- 拖拽打开 ----------
  const dropOverlay = $("dropOverlay");
  let dragDepth = 0;

  function readEntryRecursive(entry) {
    return new Promise((resolve) => {
      if (entry.isFile) {
        entry.file((f) => {
          if (!/\.(md|markdown|mdx)$/i.test(f.name)) return resolve([]);
          f.arrayBuffer().then(
            (buf) =>
              resolve([
                { name: f.name, size: f.size, mtime: f.lastModified, content: new TextDecoder().decode(buf) },
              ]),
            () => resolve([]),
          );
        }, () => resolve([]));
      } else if (entry.isDirectory) {
        const reader = entry.createReader();
        const all = [];
        const readBatch = () =>
          reader.readEntries(async (entries) => {
            if (!entries.length) {
              const lists = await Promise.all(all.map(readEntryRecursive));
              resolve(lists.flat());
              return;
            }
            for (const en of entries) all.push(en);
            readBatch(); // readEntries 每次最多返回 100 条，要循环读
          }, () => resolve([]));
        readBatch();
      } else resolve([]);
    });
  }

  async function handleDrop(dt) {
    const entries = [...dt.items]
      .map((it) => (it.kind === "file" ? it.webkitGetAsEntry?.() : null))
      .filter(Boolean);
    const collected = [];
    if (entries.length) {
      const lists = await Promise.all(entries.map(readEntryRecursive));
      collected.push(...lists.flat());
    } else {
      // 兜底：拿不到 entry 时用 File API
      for (const f of [...dt.files]) {
        if (!/\.(md|markdown|mdx)$/i.test(f.name)) continue;
        collected.push({
          name: f.name,
          size: f.size,
          mtime: f.lastModified,
          content: await f.text(),
        });
      }
    }
    if (!collected.length) return;
    const res = await fetch("/api/drop", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ files: collected.slice(0, 50) }),
    });
    const d = await res.json();
    if (d.ok && d.activePath) select(d.activePath, { notify: false });
    if (d.ok && d.added > d.resolved)
      statusEl.textContent = `${d.added - d.resolved} 个文件未找到原始路径，已存入 inbox`;
  }

  const hasFiles = (dt) => !!dt && [...(dt.types || [])].includes("Files");
  const hideOverlay = () => {
    dragDepth = 0;
    dropOverlay.classList.remove("on");
  };
  document.addEventListener("dragenter", (e) => {
    e.preventDefault();
    if (hasFiles(e.dataTransfer) && ++dragDepth === 1) dropOverlay.classList.add("on");
  });
  document.addEventListener("dragover", (e) => e.preventDefault());
  document.addEventListener("dragleave", (e) => {
    e.preventDefault();
    if (--dragDepth <= 0) hideOverlay();
  });
  document.addEventListener("drop", (e) => {
    e.preventDefault();
    hideOverlay();
    if (e.dataTransfer) handleDrop(e.dataTransfer);
  });

  // 快捷键：/ 聚焦搜索，j/k 切换文件，r 刷新
  document.addEventListener("keydown", (e) => {
    if (e.target === searchEl) {
      if (e.key === "Escape") {
        searchEl.value = "";
        filter = "";
        renderTree();
        searchEl.blur();
      }
      return;
    }
    if (e.key === "/") {
      e.preventDefault();
      searchEl.focus();
      return;
    }
    if (e.key === "Escape" && dropOverlay.classList.contains("on")) {
      hideOverlay();
      return;
    }
    if (e.key === "r") refreshActive();
    if (e.key === "j" || e.key === "k") {
      const flat = flattenFiles(tree);
      const i = flat.findIndex((f) => f.path === activePath);
      const next = e.key === "j" ? Math.min(i + 1, flat.length - 1) : Math.max(i - 1, 0);
      if (flat[next]) select(flat[next].path);
    }
  });

  // ---------- 启动 ----------
  fetch("/api/tree")
    .then((r) => r.json())
    .then((d) => {
      tree = d.tree || [];
      renderTree();
      if (d.activePath) select(d.activePath, { notify: false });
    })
    .catch(() => {
      statusEl.textContent = "服务未响应";
    });
  connect();
})();
