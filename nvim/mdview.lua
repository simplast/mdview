--- mdview Neovim 侧模块：把当前 markdown buffer 推给常驻的 mdview 服务，并注册 RPC 地址供页面反向打开
---
--- 安装：把本文件放到你的 nvim runtime 里（如 ~/.config/nvim/lua/mdview.lua），
--- 然后参考 README 配置快捷键。可用环境变量覆盖默认值：
---   MDV_PORT   服务端口（默认 7788）
---   MDV_LABEL  launchd label（默认 com.mdview）
---   MDV_DIR    仓库目录（默认 ~/dev/mdview，用于 launchd 没装时直接拉起 bun）
---   MDV_DATA   状态目录（默认 ~/.local/state/mdview）

local M = {}

local function port()
  return tonumber(vim.env.MDV_PORT) or 7788
end

local function base()
  return "http://127.0.0.1:" .. port()
end

local function state_dir()
  return (vim.env.MDV_DATA or ((vim.env.HOME or "/tmp") .. "/.local/state/mdview")) .. "/nvim-servers"
end

local function label()
  return vim.env.MDV_LABEL or "com.mdview"
end

local function repo_dir()
  return vim.env.MDV_DIR or ((vim.env.HOME or "/tmp") .. "/dev/mdview")
end

M.enabled = true

--- 服务是否活着
function M.is_running()
  local ok = vim.fn.system(
    string.format("curl -s -m 0.6 -o /dev/null -w '%%{http_code}' %s/api/hello", base())
  )
  return ok == "200"
end

--- 确保服务在跑；没跑就后台拉起（launchd 优先，否则直接起 bun）
---@param silent? boolean
---@return boolean ok
function M.ensure(silent)
  if M.is_running() then
    return true
  end
  local plist = vim.fn.expand("~/Library/LaunchAgents/" .. label() .. ".plist")
  if vim.fn.filereadable(plist) == 1 then
    vim.fn.system(
      string.format(
        "launchctl kickstart -k gui/%s/%s 2>/dev/null",
        vim.fn.expand("$UID"),
        label()
      )
    )
  else
    local log = state_dir() .. "/../mdview.log"
    vim.fn.system(
      string.format("nohup bun %s/src/server.ts > %s 2>&1 &", repo_dir(), log)
    )
  end
  for _ = 1, 12 do
    vim.wait(250)
    if M.is_running() then
      return true
    end
  end
  if not silent then
    vim.notify("mdview 服务启动失败，确认已安装并执行过 ./bin/mdview install", vim.log.levels.ERROR)
  end
  return false
end

--- 把当前 buffer 的文件推给服务（加入最近列表 + 设为活跃）
---@param opts? { open_browser?: boolean, silent?: boolean }
function M.push_current(opts)
  opts = opts or {}
  local path = vim.api.nvim_buf_get_name(0)
  if path == "" then
    vim.notify("当前 buffer 没有文件名", vim.log.levels.WARN)
    return
  end
  path = vim.fn.fnamemodify(path, ":p")

  if not M.ensure() then
    return
  end

  vim.fn.jobstart({
    "curl",
    "-s",
    "-m",
    "2",
    "-X",
    "POST",
    "-H",
    "Content-Type: application/json",
    "-d",
    vim.fn.json_encode({ path = path }),
    base() .. "/api/open",
  }, { detach = true })

  if opts.open_browser then
    vim.fn.jobstart({ "open", base() }, { detach = true })
  end

  local name = vim.fn.fnamemodify(path, ":t")
  if not opts.silent then
    vim.notify("mdview ← " .. name, vim.log.levels.INFO, { title = "mdview" })
  end
end

--- 停止当前文件的跟踪（从最近列表移除）
function M.close_current()
  local path = vim.api.nvim_buf_get_name(0)
  if path == "" then
    return
  end
  vim.fn.jobstart({
    "curl",
    "-s",
    "-m",
    "2",
    "-X",
    "POST",
    "-H",
    "Content-Type: application/json",
    "-d",
    vim.fn.json_encode({ path = vim.fn.fnamemodify(path, ":p") }),
    base() .. "/api/close",
  }, { detach = true })
end

--- 打开浏览器到 mdview，并把当前文件推过去
function M.open(opts)
  M.push_current(vim.tbl_extend("force", { open_browser = true }, opts or {}))
end

--- 打开浏览器（不推送）
function M.browse()
  if M.ensure() then
    vim.fn.jobstart({ "open", base() }, { detach = true })
  end
end

--- 注册本 nvim 实例的 --server 地址，供页面「在 nvim 打开」按钮回连
function M.register_server()
  local addr = vim.v.servername
  if not addr or addr == "" then
    return
  end
  local dir = state_dir()
  vim.fn.mkdir(dir, "p")
  local file = string.format("%s/%d.txt", dir, vim.fn.getpid())
  vim.fn.writefile({ addr }, file)
  -- 退出时清理
  vim.api.nvim_create_autocmd("VimLeavePre", {
    once = true,
    callback = function()
      pcall(vim.fn.delete, file)
    end,
  })
end

--- 自动推送：切到 markdown buffer 就同步（可在配置里关掉：require("mdview").enabled = false）
function M.setup_autopush()
  vim.api.nvim_create_autocmd({ "BufEnter", "BufWinEnter" }, {
    pattern = { "*.md", "*.markdown", "*.mdx" },
    callback = function()
      if not M.enabled then
        return
      end
      -- 延迟一点，避免快速切换时刷屏
      vim.defer_fn(function()
        if vim.bo.filetype == "markdown" or vim.fn.expand("%:e") == "md" then
          M.push_current({ silent = true })
        end
      end, 120)
    end,
  })
end

return M
