/**
 * mdview — 常驻 Markdown 预览服务
 *
 * 后端：Bun.serve + SSE
 * 数据：~/.local/state/mdview/recents.json（最近打开记录，常驻不丢）
 * 前端：左侧按目录分组的文件树 + 右侧渲染预览
 */
import { marked } from "marked";
import hljs from "highlight.js";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, statSync } from "node:fs";

const PORT = Number(process.env.MDV_PORT ?? 7788);
const HOME = process.env.HOME ?? "/tmp";
const DATA_DIR = process.env.MDV_DATA ?? `${HOME}/.local/state/mdview`;
const STATE_FILE = `${DATA_DIR}/recents.json`;
const SERVERS_DIR = `${DATA_DIR}/nvim-servers`;
const INBOX_DIR = `${DATA_DIR}/inbox`;
const MD_RE = /\.(md|markdown|mdx)$/i;
// import.meta.dir = <项目>/src，静态资源在 <项目>/public
const PUBLIC_DIR = `${import.meta.dir}/../public`;
const PICKER_BIN = `${import.meta.dir}/../bin/mdview-pick`;
const MAX_RECENTS = 5000;

type Recent = { path: string; openedAt: number };

let recents: Recent[] = [];
let activePath: string | null = null;

type Client = { send: (event: string, data: string) => void };
const clients = new Set<Client>();
const watchCache = new Map<string, { mtimeMs: number; size: number }>();

// ---------------- 持久化 ----------------
function loadState() {
  try {
    const data = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (Array.isArray(data?.recents)) {
      recents = data.recents.filter((r: unknown) => r && typeof (r as Recent).path === "string");
    }
    if (typeof data?.activePath === "string") activePath = data.activePath;
  } catch {
    recents = [];
  }
}

function saveState() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(STATE_FILE, JSON.stringify({ recents, activePath }, null, 2));
  } catch (e) {
    console.error("[mdview] save state failed:", e);
  }
}

// ---------------- 工具 ----------------
// 规范化：展开 ~、去掉末尾 /、合并重复斜杠，保证同一路径字符串一致
const expand = (p: string) => {
  let s = p?.startsWith("~") ? HOME + p.slice(1) : p;
  s = s.replace(/\/+/g, "/");
  if (s.length > 1) s = s.replace(/\/+$/, "");
  return s;
};

function touch(path: string) {
  const abs = expand(path);
  recents = recents.filter((r) => r.path !== abs);
  recents.unshift({ path: abs, openedAt: Date.now() });
  if (recents.length > MAX_RECENTS) recents.length = MAX_RECENTS;
  activePath = abs;
  saveState();
  broadcastState();
}

/** 批量收录（选文件夹时用）：只做一次持久化 + 一次广播，避免几百个文件刷屏 */
function touchMany(paths: string[]) {
  if (!paths.length) return;
  const now = Date.now();
  const seen = new Set<string>();
  const added: Recent[] = [];
  for (const p of paths) {
    const abs = expand(p);
    if (seen.has(abs)) continue;
    seen.add(abs);
    added.push({ path: abs, openedAt: now });
    if (added.length >= MAX_RECENTS) break;
  }
  const rest = recents.filter((r) => !seen.has(r.path));
  recents = [...added, ...rest].slice(0, MAX_RECENTS);
  activePath = added[added.length - 1]?.path ?? recents[0]?.path ?? null;
  saveState();
  broadcastState();
}

function remove(path: string) {
  const abs = expand(path);
  recents = recents.filter((r) => r.path !== abs);
  if (activePath === abs) activePath = recents[0]?.path ?? null;
  saveState();
  broadcastState();
}

/** 从最近列表中移除某个目录下的全部文件（含子目录），不走磁盘删除。 */
function removeDir(dir: string) {
  const abs = expand(dir);
  const prefix = abs === "/" ? "/" : `${abs}/`;
  const before = recents.length;
  recents = recents.filter((r) => r.path !== abs && !r.path.startsWith(prefix));
  if (activePath && (activePath === abs || activePath.startsWith(prefix))) {
    activePath = recents[0]?.path ?? null;
  }
  const removed = before - recents.length;
  if (removed) {
    saveState();
    broadcastState();
  }
  return removed;
}

function broadcast(event: string, data: unknown) {
  const payload = JSON.stringify(data);
  for (const c of [...clients]) {
    try {
      c.send(event, payload);
    } catch {
      clients.delete(c);
    }
  }
}

// 注意：state 事件必须和 GET /api/tree 返回同样的结构（{ tree, activePath }），
// 前端 SSE 处理器直接读 data.tree，格式不一致会把左侧列表清空。
const broadcastState = () => broadcast("state", { tree: buildTree(), activePath });
const statePayload = () => JSON.stringify({ tree: buildTree(), activePath });

type FileNode = { path: string; name: string; openedAt: number; exists: boolean };
type TreeNode = {
  dir: string;
  name: string;
  files: FileNode[];
  children: TreeNode[];
  lastOpenedAt: number;
  count: number;
};

/** 所有目录段的公共前缀，用于把树根提到真正有意义的层级，避免多余的 Users > <name> 包装。 */
function commonDir(dirs: string[]): string {
  if (!dirs.length) return "/";
  const split = (p: string) => p.split("/").filter(Boolean);
  let common = split(dirs[0]);
  for (const d of dirs.slice(1)) {
    const segs = split(d);
    let i = 0;
    while (i < common.length && i < segs.length && common[i] === segs[i]) i++;
    common = common.slice(0, i);
  }
  return common.length ? "/" + common.join("/") : "/";
}

/**
 * 按目录层级构建嵌套树。
 * 1. 先取所有文件所在目录的公共父级作为树根，公共父级自身没有文件时直接省略，
 *    这样 ~/company/a 与 ~/dev/b 会是两个平级顶层，而不会出现多余的 ~ 包装层。
 * 2. 只有一个子目录且自身没有文件的链路会合并显示（dev/mini-pi/docs）。
 */
function buildTree(): TreeNode[] {
  if (!recents.length) return [];

  const dirOf = (p: string) => {
    const i = p.lastIndexOf("/");
    return i > 0 ? p.slice(0, i) : "/";
  };
  const common = commonDir(recents.map((r) => dirOf(r.path)));
  const root: TreeNode = {
    dir: common,
    name: common.split("/").pop() ?? "",
    files: [],
    children: [],
    lastOpenedAt: 0,
    count: 0,
  };

  for (const r of recents) {
    const idx = r.path.lastIndexOf("/");
    const dir = idx > 0 ? r.path.slice(0, idx) : "/";
    const name = idx >= 0 ? r.path.slice(idx + 1) : r.path;
    let node = root;
    let cur = common;
    if (dir !== common) {
      const rel = dir.slice(common === "/" ? 1 : common.length + 1).split("/").filter(Boolean);
      for (const seg of rel) {
        cur = cur === "/" ? "/" + seg : `${cur}/${seg}`;
        let next = node.children.find((c) => c.name === seg);
        if (!next) {
          next = { dir: cur, name: seg, files: [], children: [], lastOpenedAt: 0, count: 0 };
          node.children.push(next);
        }
        node = next;
      }
    }
    node.files.push({ path: r.path, name, openedAt: r.openedAt, exists: existsSync(r.path) });
  }

  // 和 Finder 名称排序一致：数字按数值比（2 < 10），大小写不敏感
  const nameCmp = (a: string, b: string) =>
    a.localeCompare(b, "zh-Hans-CN", { numeric: true, sensitivity: "base" });

  const finalize = (node: TreeNode) => {
    for (const c of node.children) finalize(c);
    node.files.sort((a, b) => nameCmp(a.name, b.name));
    node.children.sort((a, b) => nameCmp(a.name, b.name));
    node.lastOpenedAt = Math.max(
      node.files[0]?.openedAt ?? 0,
      ...node.children.map((c) => c.lastOpenedAt),
    );
    node.count = node.files.length + node.children.reduce((n, c) => n + c.count, 0);
  };
  finalize(root);

  const compact = (node: TreeNode) => {
    for (const c of node.children) compact(c);
    while (node.files.length === 0 && node.children.length === 1) {
      const only = node.children[0];
      node.dir = only.dir;
      node.name = node.name ? `${node.name}/${only.name}` : only.name;
      node.files = only.files;
      node.children = only.children;
    }
  };
  compact(root);

  // 层级短的排前面：子树越浅height 越小；同高度按名称排序
  const heightOf = (n: TreeNode): number =>
    n.children.length ? 1 + Math.max(...n.children.map(heightOf)) : 0;
  const sortByHeight = (nodes: TreeNode[]) => {
    nodes.sort((a, b) => heightOf(a) - heightOf(b) || nameCmp(a.name, b.name));
    for (const n of nodes) sortByHeight(n.children);
  };
  sortByHeight(root.children);

  // 公共父级自身没有文件时没必要单独占一层，直接返回它的子节点
  return root.files.length === 0 ? root.children : [root];
}

async function readDoc(path: string) {
  const abs = expand(path);
  const file = Bun.file(abs);
  const exists = await file.exists();
  if (!exists) return { path: abs, exists: false, content: "", mtimeMs: 0, size: 0 };
  const st = await file.stat();
  return { path: abs, exists: true, content: await file.text(), mtimeMs: st.mtimeMs, size: st.size };
}

// ---------------- 打开文件 / 文件夹选择 ----------------
// 注意：osascript 弹窗要等用户操作，可能远超 Bun.serve 默认 10s 的 idleTimeout，
// 所以这里做成异步任务：/api/pick 立即返回 jobId，前端轮询 /api/pick-result。
type PickResult =
  | { ok: true; added: number; activePath: string | null; path: string }
  | { ok: false; msg: string };
type PickJob = { status: "pending" | "done"; result?: PickResult };
const pickJobs = new Map<string, PickJob>();

async function runPick(jobId: string, mode: "file" | "folder" | "auto") {
  const finish = (result: PickResult) => {
    pickJobs.set(jobId, { status: "done", result });
    setTimeout(() => pickJobs.delete(jobId), 60_000);
  };
  const r = await pickViaDialog(mode);
  if (!r.ok || !r.path) {
    finish({ ok: false, msg: r.msg ?? "no path" });
    return;
  }
  const abs = expand(r.path);
  // auto：用磁盘实际类型判断选中的是文件还是文件夹
  const isDir = mode === "auto" ? statSync(abs, { throwIfNoEntry: false })?.isDirectory() ?? false : mode === "folder";
  let added = 0;
  if (isDir) {
    const files = scanDir(abs);
    touchMany(files);
    added = files.length;
  } else if (MD_RE.test(abs)) {
    touch(abs);
    added = 1;
  } else {
    finish({ ok: false, msg: "不是 markdown 文件" });
    return;
  }
  finish({ ok: true, added, activePath, path: abs });
}
/**
 * 弹原生 NSOpenPanel（bin/mdview-pick，Swift 编译的小工具），文件/文件夹都能选。
 * osascript 的 choose file / choose folder 都做不到同时选两种，所以换成自己编的 panel。
 */
async function pickViaDialog(_mode: "file" | "folder" | "auto"): Promise<{ ok: boolean; path?: string; msg?: string }> {
  try {
    const p = Bun.spawn([PICKER_BIN, "选择 Markdown 文件或文件夹"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const code = await p.exited;
    if (code !== 0) return { ok: false, msg: "cancelled" };
    const out = (await new Response(p.stdout).text()).trim();
    return out ? { ok: true, path: out } : { ok: false, msg: "no path" };
  } catch (e) {
    return { ok: false, msg: String(e) };
  }
}

/** 递归扫描目录下的 markdown（跳过隐藏目录和 node_modules，上限 5000 个） */
const SCAN_LIMIT = 5000;
const SCAN_MAX_DEPTH = 8;
function scanDir(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > SCAN_MAX_DEPTH || out.length >= SCAN_LIMIT) return out;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (out.length >= SCAN_LIMIT) break;
    if (e.name.startsWith(".") || e.name === "node_modules") continue;
    const full = `${dir}/${e.name}`;
    if (e.isDirectory()) scanDir(full, out, depth + 1);
    else if (e.isFile() && MD_RE.test(e.name)) out.push(full);
  }
  return out;
}

// ---------------- 拖拽落盘 ----------------
/** 用 Spotlight 反查拖入文件的真实路径（名称一致且大小一致才算命中） */
function resolveDropPath(name: string, size: number): string | null {
  try {
    const q = name.replace(/"/g, '\\"');
    const p = Bun.spawnSync(["mdfind", "-onlyin", HOME, `kMDItemFSName == "${q}"`], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (p.exitCode !== 0) return null;
    for (const line of p.stdout.toString().split("\n")) {
      const cand = line.trim();
      if (!cand) continue;
      try {
        if (statSync(cand).size === size) return cand;
      } catch {
        /* 已被删或不可读，试下一个 */
      }
    }
  } catch {
    /* mdfind 不可用 */
  }
  return null;
}

/** 反查不到（Spotlight 未索引等）时存到 inbox 兜底 */
function saveInbox(name: string, content: string): string {
  mkdirSync(INBOX_DIR, { recursive: true });
  let target = `${INBOX_DIR}/${name}`;
  if (existsSync(target)) {
    if (statSync(target).size === Buffer.byteLength(content)) return target;
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    let i = 1;
    do {
      target = `${INBOX_DIR}/${base}-${i++}${ext}`;
    } while (existsSync(target));
  }
  writeFileSync(target, content);
  return target;
}

// ---------------- markdown 渲染 ----------------
marked.setOptions({ gfm: true, breaks: false });

const escapeHtml = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

const renderer = new marked.Renderer();
// @ts-ignore marked v18 token 形态
renderer.code = (token: any) => {
  const text: string = token?.text ?? "";
  const lang: string = (token?.lang ?? "").match(/\S*/)?.[0] ?? "";
  let body: string;
  try {
    body = lang && hljs.getLanguage(lang) ? hljs.highlight(text, { language: lang }).value : escapeHtml(text);
  } catch {
    body = escapeHtml(text);
  }
  return `<pre class="hljs"><code class="language-${escapeHtml(lang)}">${body}</code></pre>`;
};

// ---------------- 文件变更轮询 ----------------
async function pollFiles() {
  const paths = new Set<string>(recents.map((r) => r.path));
  if (activePath) paths.add(activePath);
  for (const p of paths) {
    try {
      if (!existsSync(p)) {
        if (watchCache.has(p)) {
          watchCache.delete(p);
          broadcast("removed", { path: p });
        }
        continue;
      }
      const st = statSync(p);
      const prev = watchCache.get(p);
      if (!prev || prev.mtimeMs !== st.mtimeMs || prev.size !== st.size) {
        watchCache.set(p, { mtimeMs: st.mtimeMs, size: st.size });
        if (prev) broadcast("changed", { path: p, mtimeMs: st.mtimeMs });
      }
    } catch {
      /* ignore */
    }
  }
}
let pollTick = 0;
setInterval(() => {
  pollTick++;
  // 列表很大时降频，避免每 700ms 同步 stat 上千个文件
  if (recents.length > 500 && pollTick % 5 !== 0) return;
  void pollFiles();
}, 700);

// ---------------- Neovim 反向控制 ----------------
/** 找到最近注册的还在跑的 nvim rpc 地址 */
function findNvimServer(): string | null {
  try {
    if (!existsSync(SERVERS_DIR)) return null;
    const files = readdirSync(SERVERS_DIR)
      .filter((f) => f.endsWith(".txt"))
      .map((f) => ({ f, m: statSync(`${SERVERS_DIR}/${f}`).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    for (const { f } of files) {
      const addr = readFileSync(`${SERVERS_DIR}/${f}`, "utf8").trim();
      // 清理崩溃残留：socket 已不存在就删掉记录
      if (addr && addr.startsWith("/") && !existsSync(addr)) {
        try {
          rmSync(`${SERVERS_DIR}/${f}`);
        } catch {}
        continue;
      }
      if (addr) return addr;
    }
  } catch {
    /* ignore */
  }
  return null;
}

function openInNvim(path: string): { ok: boolean; msg: string } {
  const abs = expand(path);
  const addr = findNvimServer();
  if (addr) {
    try {
      const p = Bun.spawn({
        cmd: ["nvim", "--server", addr, "--remote-tab-silent", abs],
        stdout: "ignore",
        stderr: "ignore",
      });
      void p.exited;
      return { ok: true, msg: "sent to nvim" };
    } catch (e) {
      return { ok: false, msg: String(e) };
    }
  }
  // 回退：没有活的 nvim 实例时，在 Ghostty 里新开一个 nvim
  try {
    // macOS 上 ghostty CLI 只允许 action，起新窗口要用 open -na，用 -e 传命令
    Bun.spawn({
      cmd: ["open", "-na", "ghostty.app", "--args", "-e", "nvim", abs],
      stdout: "ignore",
      stderr: "ignore",
    });
    return { ok: false, msg: "no nvim server; opened Ghostty" };
  } catch (e) {
    return { ok: false, msg: String(e) };
  }
}

function revealInFinder(path: string) {
  Bun.spawn({ cmd: ["open", "-R", expand(path)], stdout: "ignore", stderr: "ignore" });
}

// ---------------- HTTP ----------------
const server = Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/api/events") {
      const stream = new ReadableStream({
        start(controller) {
          const enc = new TextEncoder();
          const client: Client = {
            send(event, data) {
              controller.enqueue(enc.encode(`event: ${event}\ndata: ${data}\n\n`));
            },
          };
          clients.add(client);
          client.send("state", statePayload());
          req.signal.addEventListener("abort", () => {
            clients.delete(client);
            try {
              controller.close();
            } catch {}
          });
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        },
      });
    }

    if (path === "/api/hello") return Response.json({ ok: true, pid: process.pid, port: server.port });

    if (path === "/api/tree") return Response.json({ tree: buildTree(), activePath });

    if (path === "/api/render") {
      const p = url.searchParams.get("path");
      if (!p) return Response.json({ error: "path required" }, { status: 400 });
      const doc = await readDoc(p);
      const html = doc.exists ? marked.parse(doc.content, { renderer }) : "";
      return new Response(JSON.stringify({ html, path: doc.path, exists: doc.exists }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    if (path === "/api/raw") {
      const p = url.searchParams.get("path");
      if (!p) return new Response("path required", { status: 400 });
      const doc = await readDoc(p);
      return new Response(doc.content, { headers: { "Content-Type": "text/plain; charset=utf-8" } });
    }

    if (path === "/api/open" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { path?: string };
      if (!body?.path) return Response.json({ error: "path required" }, { status: 400 });
      touch(body.path);
      return Response.json({ ok: true, path: expand(body.path), activePath });
    }

    if (path === "/api/close" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { path?: string };
      if (body?.path) remove(body.path);
      return Response.json({ ok: true });
    }

    if (path === "/api/close-dir" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { dir?: string };
      if (!body?.dir) return Response.json({ error: "dir required" }, { status: 400 });
      return Response.json({ ok: true, removed: removeDir(body.dir) });
    }

    if (path === "/api/active" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { path?: string };
      if (body?.path) {
        activePath = expand(body.path);
        saveState();
        broadcastState();
      }
      return Response.json({ ok: true, activePath });
    }

    if (path === "/api/pick" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { mode?: "file" | "folder" | "auto" };
      const mode = body?.mode === "folder" || body?.mode === "auto" ? body.mode : "file";
      // 同时只允许一个选择框，避免叠窗口
      for (const [id, job] of pickJobs) {
        if (job.status === "pending") {
          return Response.json({ ok: true, jobId: id, dedup: true });
        }
      }
      const jobId = crypto.randomUUID();
      pickJobs.set(jobId, { status: "pending" });
      void runPick(jobId, mode);
      return Response.json({ ok: true, jobId });
    }

    if (path === "/api/pick-result") {
      const id = url.searchParams.get("job") ?? "";
      const job = pickJobs.get(id);
      if (!job) return Response.json({ status: "gone" }, { status: 404 });
      return Response.json({ status: job.status, result: job.result ?? null });
    }

    if (path === "/api/drop" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as {
        files?: { name?: string; size?: number; mtime?: number; content?: string }[];
      };
      const files = (body?.files ?? []).filter(
        (f) => f?.name && typeof f.content === "string" && MD_RE.test(f.name),
      );
      if (!files.length) return Response.json({ ok: false, msg: "no markdown files" });
      let added = 0;
      let resolved = 0;
      for (const f of files.slice(0, 50)) {
        const hit = resolveDropPath(f.name!, f.size ?? -1);
        const abs = hit ?? saveInbox(f.name!, f.content!);
        if (hit) resolved++;
        touch(abs);
        added++;
      }
      return Response.json({ ok: true, added, resolved, activePath });
    }

    if (path === "/api/clear" && req.method === "POST") {
      recents = [];
      activePath = null;
      saveState();
      broadcastState();
      return Response.json({ ok: true });
    }

    if (path === "/api/open-in-nvim" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { path?: string };
      if (!body?.path) return Response.json({ error: "path required" }, { status: 400 });
      return Response.json(openInNvim(body.path));
    }

    if (path === "/api/reveal" && req.method === "POST") {
      const body = (await req.json().catch(() => ({}))) as { path?: string };
      if (!body?.path) return Response.json({ error: "path required" }, { status: 400 });
      revealInFinder(body.path);
      return Response.json({ ok: true });
    }

    if (path === "/api/quit" && req.method === "POST") {
      setTimeout(() => process.exit(0), 30);
      return Response.json({ ok: true });
    }

    // 静态资源
    const rel = path === "/" ? "/index.html" : path;
    const file = Bun.file(`${PUBLIC_DIR}${rel}`);
    if (await file.exists()) {
      return new Response(file, {
        headers: { "Content-Type": file.type || "application/octet-stream" },
      });
    }
    return new Response("not found", { status: 404 });
  },
});

// 启动
loadState();
if (activePath) {
  try {
    const st = statSync(activePath);
    watchCache.set(activePath, { mtimeMs: st.mtimeMs, size: st.size });
  } catch {
    /* ignore */
  }
}
console.log(`[mdview] http://127.0.0.1:${server.port}  pid=${process.pid}  state=${STATE_FILE}`);
console.log(`[mdview] nvim servers dir: ${SERVERS_DIR}`);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    saveState();
    process.exit(0);
  });
}
