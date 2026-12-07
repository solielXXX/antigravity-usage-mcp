# antigravity-usage-mcp

跨平台（macOS / Windows / Linux）、纯 JavaScript（Node.js 18+ ESM，零原生 C++ 编译依赖）的透明 Antigravity 额度采集与 MCP 插件。

## 方式 1（推荐，一条命令自动装好，Mac / Windows 通用）

先确保本机已安装 [Node.js 18+](https://nodejs.org/)，然后在终端（macOS 终端 / Windows PowerShell）粘贴执行：

```bash
npm install -g github:853126386/antigravity-usage-mcp && antigravity-usage-mcp setup --server https://your-server.example.com --token agm_your_token
```

> 也可直接使用 `npx` 免全局安装一键配置：
> ```bash
> npx -y github:853126386/antigravity-usage-mcp setup --server https://your-server.example.com --token agm_your_token
> ```

执行 `setup` 时会自动完成：
1. 定位 `~/.gemini/config/mcp_config.json`（macOS / Linux / Windows 自动适配，父目录不存在自动创建）。
2. 若原文件已存在，先在同目录备份为 `mcp_config.json.bak.<timestamp>`，完整保留你原有的其他 MCP 配置。
3. 默认写入本地 Node 绝对路径启动（最快最稳，避免 GUI 客户端找不到 PATH）；若检测到是在 `npx` 临时缓存目录（`_npx`）下运行，会自动切换为 `npx -y github:853126386/antigravity-usage-mcp`，防止临时目录被清理导致失效。
4. 写入后立即调用 `GET /api/my-usage` 验证连通性与 Token 有效性，并打印你当前的额度摘要与本车脱敏看板链接。

常用可选参数：
- `--interval <秒>`：自动同步间隔（默认 `300` 秒）
- `--mode local|npx`：指定启动模式（默认 `local`）
- `--config-path <路径>`：写入到自定义的 `mcp_config.json` 路径
- `--skip-verify`：仅写入配置，跳过在线连通验证

## 方式 2（手动粘贴 `mcp_config.json`）

打开 `~/.gemini/config/mcp_config.json`（Windows 为 `%USERPROFILE%\.gemini\config\mcp_config.json`），在 `mcpServers` 下加入：

```json
{
  "mcpServers": {
    "antigravity-usage-monitor": {
      "disabled": false,
      "command": "npx",
      "args": ["-y", "github:853126386/antigravity-usage-mcp"],
      "env": {
        "USAGE_SERVER_URL": "https://your-server.example.com",
        "USAGE_API_TOKEN": "agm_your_token",
        "USAGE_POLL_INTERVAL": "300"
      }
    }
  }
}
```

## 装完怎么在反重力里看额度

1. 重启 **Antigravity**（IDE / 桌面端 / CLI）。
2. 在对话里直接说一句：**「帮我查一下我的额度」**（会自动调用 `my_usage` 工具），即可随时查看自己在近 5 小时 / 今日 / 近 7 天的额度消耗、占全车百分比以及本车脱敏公开看板链接。

### 内置 3 个透明 MCP 工具

1. **`my_usage`**：先同步本地最新增量（可选 `skip_sync: true` 跳过），返回本人在当前车队的近 5h / 今日 / 近 7d 消耗点数、占全车百分比、本车官方实时 5h / 每周池子水位与重置倒计时、当前账号过滤状态与本次跳过条数、是否超额提醒，以及本车脱敏公平看板链接。
2. **`usage_reporter_status`**：查看当前本地采集器运行状态、扫描目录、双端账号过滤模式（`desktop` / `cli`）、累计跳过的非车队记录数、官方池子自动同步状态、上次上报时间与错误计数（**绝不回显 API Token 或任何邮箱明文**）。
3. **`usage_report_now`**：手动触发一次本地 Antigravity JSONL 增量扫描与上报（支持 `dry_run: true` 仅本地估算，不上报也不修改状态文件）。

### V2.1 核心特性：双端自动切号过滤 & 官方池子实时水位同步

1. **双端自动邮箱哈希比对 + `created_at` 时间窗过滤**：
   - 当车主在后台为你的车位绑定上车 Google 邮箱后，插件会通过 `/api/client-config` 仅拉取该邮箱的 **SHA-256 哈希值**（不含明文邮箱）。
   - 插件每 15 秒轻量读取桌面端 `app_storage.json`（`agy.onboarding.lastLoginUsername`）与 CLI `cli.log` 的最近登录记录，在**本机做规范化小写 + SHA-256 比对**，仅记录“在车队号 / 已切他号 / 未知”的时间窗。
   - 切到你自己的其他私人账号时，对应时间窗外的对话记录会被自动跳过，不计入车队用量；且**绝不把任何非车队私人邮箱写入本地状态文件、日志或上传至服务器**。
2. **`agy usage --json` 官方总池实时水位自动同步**：
   - 当本机安装有 `agy` CLI 时，插件默认每 5 分钟同步一次官方 Gemini 池与 Claude & GPT 池的 5 小时 / 每周剩余百分比及重置倒计时。
   - **严格防串池保护**：当开启账号过滤时，**仅在 CLI 当前已验证为车队号（`carpool`）时**才会同步官方池子快照；切换到个人号时坚决跳过。可通过环境变量 `USAGE_SYNC_OFFICIAL_QUOTA=false` 关闭。

### 隐私与透明承诺

本插件全部代码开源，可直接审计：
- **仅扫描本地 JSONL 日志**：自动探测 `~/.gemini/antigravity/brain`（IDE / 桌面端）与 `~/.gemini/antigravity-cli/brain`（CLI）下的 `transcript.jsonl`，自动跳过 `transcript_full.jsonl` 与 `chunks/` 镜像文件。
- **仅上报数字与状态元数据**：模型名、思考档位、输入/输出/思考/缓存 Token 数、轮次、时间戳、设备心跳，以及纯枚举状态（`carpool` / `other` / `unknown`）。
- **绝不触碰隐私与凭证**：绝不读取系统钥匙串（Keychain / Windows Credential Manager）、Cookie、OAuth Token，绝不采集对话正文、思考过程、工具参数或源代码，绝不留存或上传任何非车队私人邮箱。

## 一键卸载

安全从 `mcp_config.json` 移除本插件（会先备份原文件，保留其他所有 MCP 条目）：

```bash
antigravity-usage-mcp uninstall
```

如需同时移除全局命令：

```bash
npm uninstall -g antigravity-usage-mcp
```

## 命令行调试与本地测试

```bash
# 查看帮助与版本号
antigravity-usage-mcp --help
antigravity-usage-mcp --version

# 仅本地估算增量，不上报也不改 state.json
antigravity-usage-mcp --dry-run

# 手动上报一次
USAGE_SERVER_URL=https://your-server.example.com USAGE_API_TOKEN=agm_your_token antigravity-usage-mcp --once

# 在终端直接查看自己的中文额度报告
USAGE_SERVER_URL=https://your-server.example.com USAGE_API_TOKEN=agm_your_token antigravity-usage-mcp --my-usage

# 运行单元测试
npm test
```

## License

[MIT](./LICENSE)
