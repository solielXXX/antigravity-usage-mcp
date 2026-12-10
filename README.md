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
2. **Antigravity 2.0 左侧栏全屏看板（`global`）**：点击左侧栏 **Plugins → Usage Monitor → 额度监控**，打开宽屏双栏看板。面板和聊天回复里都不显示服务端地址，也不再提供浏览器看板链接。
3. **聊天内嵌卡片 & `agy` CLI 底部常驻状态栏**：
   - 在任意对话里说一句：**「帮我查一下我的额度」**（调用 `my_usage`），在 Antigravity 2.0 对话流中直接渲染紧凑交互卡片，在 CLI 下正常输出中文报告。
   - 在终端运行 `agy` 时，底部状态栏自动常驻显示：
     ```text
     🚗 车队名·车位1 │ 车队还剩 93%（本周 81%） │ 我用了总额度 本周 12% · 5h 3%（每人 20%） │ 车队号
     ```
     - **车队还剩 93%（本周 81%）**：官方 Gemini 额度还剩多少（5 小时额度 / 本周额度）。
     - **我用了总额度 本周 12% · 5h 3%（每人 20%）**：全车共用的官方额度里，你自己用掉了多少；5 人车每人份额是 20%。接近份额变黄，超出份额变红。
     - 切到非车队账号时显示 `已切到非车队号（暂停统计）`，用量偏高时提示 `⚠超额`；终端窄时会自动缩短成 `🚗 车位1 │ 剩 93% │ 我本周 12%/20%`。

### 「用了总额度 X%」怎么算

1. 官方（`agy` CLI）告诉我们全车这一周 / 这 5 小时一共用掉了多少额度，比如本周用掉 40%。
2. 每个车位上报自己在同一时间段的用量（按各模型官方 API 价格加权，贵的模型算得多）。
3. 按用量比例把那 40% 分给每个人：你的用量占全车 30%，就显示「你本周用了总额度 12%」。
4. 每人份额 = 100% ÷ 车位数（5 人车 20%）。

这是估算：车里有人没装插件时，他的用量会被算到已上报的人头上（面板会提示「另有 X% 没有车位上报」的情况）。需要服务端支持 `quota_share`（旧服务端会退回显示「占全车用量」）。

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

### 上报可靠性（防重复 / 防误计）

- **首次安装不补报历史**：第一次运行时把本机已有的对话记录标记为「安装前历史」，只统计安装之后新产生的用量（从旧版本升级的用户保留原有进度，不受影响）。
- **自动补报上车以来的用量**：新装插件时，安装命令跑完会自动把这台电脑「上车日期（管理后台成员里设置，按北京时间 0 点算）以来、装插件之前」的用量补报一次，结果显示在终端里；当时没补成（比如断网）的话，插件在反重力里启动后会自动再试（最多每 30 分钟一次）。也可以手动运行 `antigravity-usage-mcp --backfill`（加 `--dry-run` 只看不传）。规则：每台电脑只补一次；只有全新安装的电脑会自动补；从旧版本升级来的电脑可以手动运行 `antigravity-usage-mcp --backfill`，服务端只收比这个成员第一次上报更早的部分，不会重复；服务端只收上车日期以后（最多 31 天）、且比这台电脑已上报记录更早的部分，不会重复。账号检查：Orca 和其他程序的反重力文件夹按各自的登录日志判断；桌面版和命令行的历史没法逐条核对，只有当前登录的是车队号时才补。设置 `USAGE_AUTO_BACKFILL=0` 可关闭自动补报。如果桌面版和命令行当时都没登录车队号，会先不补（不占用这台电脑唯一的一次），换成车队号后自动补。
- **按设备编号区分电脑**：上报带一个稳定的设备编号（由系统的机器 ID 加盐哈希得来，重装插件也不变，不上传机器 ID 本身），主机名改了或两台电脑同名都不会重复补报或补不上。可用 `USAGE_DEVICE_ID` 指定。
- **命令行按当时的账号算**：agy 命令行每次运行都会在 `~/.gemini/antigravity-cli/log/cli-*.log` 记下登录的账号，插件按这些日志判断命令行每条用量当时用的是不是车队号（插件没运行时切过号也算得对），补报命令行历史也按它来。
- **分开补报**：桌面版、命令行、Orca 等其他程序各补一次；某一端当时没登录车队号就先等着，换成车队号后自动补，其他部分照常补。
- **思考等级不重复计算**：对话记录里的输出 token 已经包含了思考部分，只有按文字长度估算的记录才乘思考倍率。
- **安装时核对账号**：安装命令会检查桌面版和命令行当前登录的是不是这个车位的上车邮箱（只比对哈希，不显示邮箱）。不是的话直接在终端提醒：这个账号的用量不会统计；车位没填上车邮箱时也会提醒（那样所有账号的用量都会算进来）。
- **多进程不重复上报**：桌面端和每个 `agy` 终端各自启动的采集进程共用 `state.json`，通过 `state.json.lock` 跨进程锁保证同一时间只有一个进程扫描和上报。
- **断网 / 超时不重复计数**：每批记录先写入本地待发队列，带固定的 `Idempotency-Key` 请求头上报；服务端确认后才推进读取进度，响应丢失时下次用同一个 Key 补发（服务端需按该 Key 去重，返回 `409` 视为已收到）。
- **拿不到车队绑定配置时暂停上报**：`/api/client-config` 暂时不可用、且本进程还不知道是否绑定了上车邮箱时，本次只跳过不上报，避免把私人账号用量计入车队。
- `--from-beginning` / `from_beginning` 只能配合 dry-run 估算，不能用于真实上报。

### 隐私与透明承诺

本插件全部代码开源，可直接审计：
- **仅扫描本地 JSONL 日志**：自动探测 `~/.gemini/antigravity/brain`、`~/.gemini/antigravity-cli/brain`，以及 **Orca 启动的反重力会话**（macOS：`~/Library/Application Support/Orca/agy-sessions/*/brain`；Windows：`%APPDATA%\Orca\agy-sessions`；Linux：`~/.config/Orca/agy-sessions`，可用 `ORCA_AGY_SESSIONS_DIR` 覆盖）下的 `transcript.jsonl`，自动跳过镜像文件。Orca 每个会话单独登录，插件从该会话自己的日志里读登录账号，只统计车队号的用量；读不到账号的会话不计入。
- **自动发现其他程序的反重力数据**：不管是哪个程序替你调用了反重力，只要它在本机给 agy 建了自己的数据文件夹（里面有 `brain/` 和 `installation_id`），插件每 10 分钟会在常见位置（macOS：`~/Library/Application Support` 下 4 层以内、家目录下的隐藏文件夹；Windows：`%APPDATA%`、`%LOCALAPPDATA%`；Linux：`~/.config`、`~/.local/share`）找一遍，把找到的对话一起统计。账号检查和 Orca 一样，按这个文件夹自己的登录日志判断，只算车队号。手动指定了扫描目录（`--log-dir` / `ANTIGRAVITY_LOG_DIRS`）或设置 `ANTIGRAVITY_DISCOVER_DIRS=0` 时不自动发现。
- 新发现的文件里、安装插件之前的历史用量不会上报。
- 注意：在**其他电脑、手机或网页**上用掉的额度，本机插件看不到；那部分在面板上显示为"没人上报的用量"，需要在那台电脑上也装插件。
- **仅上报数字与状态元数据**：模型名、思考档位、Token 数量、轮次、时间戳、设备心跳及纯枚举账号状态（`carpool` / `other` / `unknown`）。
- **本地状态缓存零敏感信息**：`~/.antigravity-usage-monitor/status-cache.json` 仅保存车队名、脱敏车位号、自己的用量占比与池子剩余百分比，绝不写入任何 Token 或邮箱。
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
