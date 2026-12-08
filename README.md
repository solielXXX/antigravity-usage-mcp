# antigravity-usage-mcp

跨平台（macOS / Windows / Linux）、纯 JavaScript（Node.js 18+ ESM，零原生 C++ 编译依赖）的透明 Antigravity 额度采集、**Antigravity 2.0 原生 MCP Apps 常驻面板**与 **`agy` CLI 原生底部状态栏**插件。

## 方式 1（推荐，一条命令自动装好，Mac / Windows 通用）

先确保本机已安装 [Node.js 18+](https://nodejs.org/)，然后在终端（macOS 终端 / Windows PowerShell）粘贴执行：

```bash
npm install -g github:solielXXX/antigravity-usage-mcp && antigravity-usage-mcp setup --server https://your-server.example.com --token agm_your_token
```

> 也可直接使用 `npx` 免全局安装一键配置：
> ```bash
> npx -y github:solielXXX/antigravity-usage-mcp setup --server https://your-server.example.com --token agm_your_token
> ```

执行 `setup` 时会自动完成（全程先备份原配置文件，保留你原有的其他配置）：
1. **安装 Antigravity 2.0 官方插件**：写入 `~/.gemini/config/plugins/antigravity-usage-monitor/`（包含 `plugin.json`、`assets/logo.svg` 与 `mcp_config.json`，已预构建零外网依赖的单文件 MCP Apps 面板，无需现场编译）。
2. **防重复启动自动去重**：若 `~/.gemini/config/mcp_config.json` 中存在旧版 `antigravity-usage-monitor` 条目，会自动备份后清理重复项，完整保留其他 MCP。
3. **配置 `agy` CLI 底部常驻状态栏**：自动合并写入 `~/.gemini/antigravity-cli/settings.json` 的 `statusLine`（与默认状态栏叠加显示；若检测到你已有其他自定义 `statusLine`，默认保留不覆盖，需覆盖可加 `--force-statusline`）。
4. **连通性校验与缓存预热**：立即调用 `GET /api/my-usage` 验证 Token 有效性，并写入 `~/.antigravity-usage-monitor/status-cache.json`，打开 `agy` CLI 第一秒即可看到当前车队、官方水位与占比。

常用可选参数：
- `--interval <秒>`：自动同步间隔（默认 `300` 秒）
- `--mode local|npx`：指定启动模式（默认 `local`；在 `_npx` 临时缓存下运行会自动切换为 `npx`）
- `--no-statusline`：跳过配置 `agy` CLI 底部状态栏
- `--force-statusline`：强制替换已有的自定义 CLI `statusLine`
- `--legacy-mcp-only` / `--config-path <路径>`：兼容旧版仅写入单一 `mcp_config.json`
- `--skip-verify`：仅写入配置，跳过在线连通验证

## 装完怎么在反重力里常驻查看额度（V2.2 原生体验）

重启 **Antigravity**（桌面端 / IDE / CLI）后，提供三种原生视图：

1. **Antigravity 2.0 右侧常驻侧边栏（`aux_pane`）**：点击右上/右侧栏的 **「+」** 菜单，选择 **「额度监控」**，即可固定在对话旁常驻显示，每 60 秒自动静默刷新官方 5h/每周池子水位、个人消耗、全车脱敏车位占比和账号状态。
2. **Antigravity 2.0 左侧栏全屏看板（`global`）**：点击左侧栏 **Plugins → Usage Monitor → 额度监控**，打开宽屏双栏看板，并可一键跳转浏览器脱敏公开看板。
3. **聊天内嵌卡片 & `agy` CLI 底部常驻状态栏**：
   - 在任意对话里说一句：**「帮我查一下我的额度」**（调用 `my_usage`），在 Antigravity 2.0 对话流中直接渲染紧凑交互卡片，在 CLI 下正常输出中文报告。
   - 在终端运行 `agy` 时，底部状态栏自动常驻显示：
     ```text
     🚗 车队名·车位1 │ G5h 93% · 周 81% │ 我5h 210pt(22%) │ 车队号
     ```
     切到私人账号时自动显示 `已切他号(暂停统计)`，触发超额阈值时醒目提示 `⚠超额`，并随终端宽度自动精简防换行。

### 内置 MCP 资源与工具

- **UI 资源**：`ui://antigravity-usage-monitor/dashboard.html`（`text/html;profile=mcp-app`，严格遵循默认 CSP，零外网 CDN、零 `localStorage`，全部数据通过本地 MCP Server 代理）。
- **`usage_dashboard`**：常驻面板主工具（支持 `aux_pane` + `global` 入口，无必填参数，支持空对象 `{}` 直接打开）。
- **`my_usage`**：同步本地最新增量并返回个人中文额度报告与聊天内嵌卡片（可选 `skip_sync: true`）。
- **`app_dashboard_snapshot`**：面板内部专用刷新工具（`visibility: ["app"]`，仅对 UI 可见，不污染模型工具列表）。
- **`usage_reporter_status`**：查看本地采集器状态、扫描目录、双端账号过滤状态、跳过记录数与官方池子同步状态（**绝不回显 Token 或邮箱明文**）。
- **`usage_report_now`**：手动触发一次本地 JSONL 增量扫描与上报（支持 `dry_run: true`）。

## 方式 2（手动粘贴 `mcp_config.json`）

如果只需要纯 MCP 配置，打开 `~/.gemini/config/mcp_config.json`（Windows 为 `%USERPROFILE%\.gemini\config\mcp_config.json`），在 `mcpServers` 下加入：

```json
{
  "mcpServers": {
    "antigravity-usage-monitor": {
      "disabled": false,
      "command": "npx",
      "args": ["-y", "github:solielXXX/antigravity-usage-mcp"],
      "env": {
        "USAGE_SERVER_URL": "https://your-server.example.com",
        "USAGE_API_TOKEN": "agm_your_token",
        "USAGE_POLL_INTERVAL": "300"
      }
    }
  }
}
```

### 双端自动切号过滤 & 官方池子实时水位同步

1. **双端自动邮箱哈希比对 + `created_at` 时间窗过滤**：
   - 车主在后台绑定上车 Google 邮箱后，插件通过 `/api/client-config` 仅拉取该邮箱的 **SHA-256 哈希值**（不含明文邮箱）。
   - 插件每 15 秒轻量读取桌面端 `app_storage.json` 与 CLI `cli.log` 的最近登录记录，在本机规范化小写 + SHA-256 比对；切到私人账号时自动跳过对应记录并暂停计入车队用量。
2. **`agy usage --json` 官方总池实时水位自动同步**：
   - 默认每 5 分钟同步一次官方 Gemini 池与 Claude & GPT 池的 5 小时 / 每周剩余百分比及重置倒计时，严格防串池（绑定邮箱时仅在 CLI 验证为车队号才同步）。

### 隐私与透明承诺

本插件全部代码开源，可直接审计：
- **仅扫描本地 JSONL 日志**：自动探测 `~/.gemini/antigravity/brain` 与 `~/.gemini/antigravity-cli/brain` 下的 `transcript.jsonl`，自动跳过镜像文件。
- **仅上报数字与状态元数据**：模型名、思考档位、Token 数量、轮次、时间戳、设备心跳及纯枚举账号状态（`carpool` / `other` / `unknown`）。
- **本地状态缓存零敏感信息**：`~/.antigravity-usage-monitor/status-cache.json` 仅保存车队名、脱敏车位号、点数/占比与池子剩余百分比，绝不写入任何 Token 或邮箱。
- **绝不触碰隐私与凭证**：绝不读取钥匙串、Cookie、OAuth Token，绝不采集对话正文、思考过程或源代码。

## 一键卸载

安全移除插件目录、旧版 `mcp_config.json` 条目及属于本插件的 CLI `statusLine`（修改配置文件前均自动备份，保留其他全部配置）：

```bash
antigravity-usage-mcp uninstall
```

如需同时移除全局命令：

```bash
npm uninstall -g antigravity-usage-mcp
```

## 命令行调试与开发

```bash
# 查看帮助与版本号
antigravity-usage-mcp --help
antigravity-usage-mcp --version

# 极速预览 CLI 底部状态栏（支持 --no-color / --json）
echo '{"quota":{"gemini-5h":{"remaining_fraction":0.93},"gemini-weekly":{"remaining_fraction":0.81}},"terminal_width":100}' | antigravity-usage-mcp statusline

# 仅本地估算增量，不上报也不改 state.json
antigravity-usage-mcp --dry-run

# 手动上报一次
USAGE_SERVER_URL=https://your-server.example.com USAGE_API_TOKEN=agm_your_token antigravity-usage-mcp --once

# 在终端直接查看自己的中文额度报告
USAGE_SERVER_URL=https://your-server.example.com USAGE_API_TOKEN=agm_your_token antigravity-usage-mcp --my-usage

# 开发者重新构建单文件 MCP Apps UI（ui/dashboard.html）
npm run build:ui

# 运行单元测试
npm test
```

## License

[MIT](./LICENSE)
