# mdview

常驻 Markdown 预览服务：左侧「最近打开」文件树（按目录分组、持久化），右侧实时渲染预览。

替代一次性的 `markdown-preview.nvim`：不再为每个文件临时起服务，编辑器关了预览也还在。

## 特性

- 常驻 Bun 服务，SSE 实时推送：文件变更自动刷新预览，最近列表持久化到磁盘
- 左侧嵌套目录树：按公共父级收起多余层级、单链目录自动合并、分组可折叠（折叠状态存 `localStorage`，刷新不丢）
- 原生 macOS 选择框：可选单个 `.md` 或整个文件夹（递归收录，跳过隐藏目录和 `node_modules`，单次上限 5000 个文件 / 深度 8 层）
- 文件 / 文件夹拖进页面即可收录（用 Spotlight 反查真实路径，查不到则存入 inbox 兜底）
- 顶部路径一键复制；点击顶部路径定位到左侧树中当前文件
- 反向控制 Neovim：通过 nvim RPC socket 在当前实例新 tab 打开
- 「访达」按钮在 Finder 中定位文件
- 深 / 浅色主题，`/` 聚焦搜索，`j`/`k` 切换文件，`r` 手动刷新

## 环境要求

- macOS（原生选择框 / Finder / Spotlight 依赖 macOS；核心渲染服务本身是 Bun + Web）
- [Bun](https://bun.sh) ≥ 1.1
- 可选：[Neovim](https://neovim.io)（反向联动），Xcode 命令行工具（自行编译选择框时需要）

## 安装

```bash
git clone https://github.com/simplast/mdview.git ~/dev/mdview
cd ~/dev/mdview
bun install
./bin/mdview install   # 编译 bin/mdview-pick 并注册 launchd（开机自启）
```

`install` 会：

1. 用 `swiftc` 编译 `bin/mdview-pick.swift` → `bin/mdview-pick`（已存在则跳过）
2. 生成 `~/Library/LaunchAgents/com.mdview.plist` 并 `launchctl bootstrap`
3. 等待服务就绪后打印地址

地址：<http://127.0.0.1:7788>

也可以不装 launchd 直接跑：

```bash
bun run start   # 前台启动，默认端口 7788
```

## 服务管理

```bash
./bin/mdview install      # 安装（编译 picker + 注册 launchd）
./bin/mdview uninstall    # 卸载 launchd 配置（保留状态目录）
./bin/mdview start        # 启动
./bin/mdview stop         # 停止
./bin/mdview restart      # 重启
./bin/mdview status       # 状态
./bin/mdview log          # 实时日志
./bin/mdview open         # 浏览器打开
```

想装到 PATH 里可以 `ln -s "$PWD/bin/mdview" /usr/local/bin/mdview`。

## 使用

### 页面

- 左上角 **open**：弹原生选择框。点击选单个 `.md` 文件，**Shift+点击**选文件夹（递归收录里面的 markdown）
  - 选择框走异步任务（`/api/pick` 返回 `jobId`，前端轮询 `/api/pick-result`），避免翻目录太久触发 `Bun.serve` 10s idleTimeout
  - 同一时间只允许一个选择框，重复点击复用同一任务
- 直接把 `.md` 文件 / 文件夹拖进页面：用 Spotlight 反查原始路径加入列表；查不到时存入 `~/.local/state/mdview/inbox/`
- 顶部路径：点击复制完整绝对路径；点击路径左侧文字定位到左侧树中的当前文件
- 文件右侧 `×` 移除单个文件；目录行右侧 `×` 移除整个目录（只改列表，不删磁盘文件）
- 快捷键：`/` 聚焦搜索，`j`/`k` 切换文件，`r` 刷新

### Neovim 联动（可选）

把 [`nvim/mdview.lua`](nvim/mdview.lua) 复制到你的 nvim runtime，例如 `~/.config/nvim/lua/mdview.lua`，然后加键位：

```lua
local mdview = require("mdview")

vim.keymap.set("n", "<leader>mp", function() mdview.open() end, { desc = "mdview: push + open browser" })
vim.keymap.set("n", "<leader>mu", function() mdview.push_current() end, { desc = "mdview: push current file" })
vim.keymap.set("n", "<leader>mo", function() mdview.browse() end, { desc = "mdview: open browser" })
vim.keymap.set("n", "<leader>mx", function() mdview.close_current() end, { desc = "mdview: remove current from list" })

-- 注册本实例 RPC 地址（供页面「在 nvim 打开」回连）+ markdown buffer 自动同步
vim.defer_fn(function()
  mdview.register_server()
  mdview.setup_autopush()
end, 200)
```

关闭自动同步：`require("mdview").enabled = false`。

## 配置（环境变量）

| 变量 | 默认值 | 说明 |
|------|--------|------|
| `MDV_PORT` | `7788` | 服务端口（`bin/mdview` 与 `nvim/mdview.lua` 都读它） |
| `MDV_DATA` | `~/.local/state/mdview` | 状态目录（`recents.json`、`nvim-servers/`、`inbox/`、日志） |
| `MDV_LABEL` | `com.mdview` | launchd label |

服务端限制：递归扫描上限 5000 个文件 / 深度 8 层，最近列表上限 5000 条。

## 项目结构

| 路径 | 说明 |
|------|------|
| `src/server.ts` | Bun 服务：API + SSE + 文件变更轮询 |
| `public/` | 前端页面 + 样式 + 站点图标（`icon.svg` / `favicon.ico` / `apple-touch-icon.png` 等） |
| `bin/mdview` | 服务管理脚本（install / start / stop / status / log / open） |
| `bin/mdview-pick.swift` | 原生 `NSOpenPanel` 选择框（同时可选文件和文件夹），编译为 `bin/mdview-pick` |
| `nvim/mdview.lua` | Neovim 侧推送 / 回连模块 |
| `~/.local/state/mdview/recents.json` | 最近列表持久化 |

## API

| 端点 | 说明 |
|------|------|
| `GET /api/tree` | 嵌套目录树（`{ dir, name, files, children, count }`，根为公共父级） |
| `POST /api/pick` | 弹原生选择框，返回 `{ jobId }`（异步） |
| `GET /api/pick-result?job=` | 轮询选择结果：`pending` / `done` |
| `GET /api/render?path=` | 服务端渲染好的 HTML |
| `GET /api/raw?path=` | 原始 markdown 文本 |
| `POST /api/open` | 加入列表并设为活跃 |
| `POST /api/close` | 从列表移除 |
| `POST /api/close-dir` | 从列表移除某目录下全部文件 |
| `POST /api/active` | 仅设为活跃 |
| `POST /api/open-in-nvim` | 反向在 nvim 中打开 |
| `POST /api/reveal` | Finder 中定位 |
| `POST /api/drop` | 拖拽收录 |
| `POST /api/clear` | 清空列表 |
| `GET /api/events` | SSE：`state` / `changed` / `removed` |

## License

[MIT](LICENSE)
