#!/usr/bin/env node
/**
 * Entrypoint for `antigravity-usage-mcp` (Cross-platform Node.js 18+ ESM).
 *
 * Subcommands & Modes:
 *   - `statusline`: Ultra-fast (<30ms) Antigravity CLI native bottom statusLine renderer.
 *   - `setup`:      One-command install/update of official Antigravity 2.0 plugin + CLI statusLine + live check.
 *   - `uninstall`:  Safely remove plugin dir, legacy `mcp_config.json` entry, and owned CLI statusLine.
 *   - Default:      Run as stdio MCP server (with MCP Apps UI) + background periodic reporting.
 *   - `--dry-run`:  Local scan & equivalent-point preview only (no HTTP request, no state mutation).
 *   - `--once`:     Scan incremental logs, upload to backend (or send heartbeat), and persist offsets.
 *   - `--my-usage`: Query personal usage report from backend and print Chinese summary.
 */

// Ultra-fast path for Antigravity CLI `statusLine`: avoid importing heavy MCP SDK / scanner / url modules.
if (process.argv[2] === "statusline") {
  const { runStatusLineCommand } = await import("../src/statusline.js");
  try {
    const res = await runStatusLineCommand(process.argv.slice(3));
    if (res.output) {
      process.stdout.write(res.output + "\n");
    }
    if (res.exitCode) {
      process.exitCode = res.exitCode;
    }
  } catch (err) {
    process.stderr.write(`statusline 错误：${err?.message || String(err)}\n`);
    process.exitCode = 1;
  }
  process.exit(process.exitCode || 0);
}

const [
  { fileURLToPath },
  { CLIENT_VERSION, UsageReporterService, formatMyUsageChineseReport, loadReporterConfig },
  { splitLogDirSpec },
  { fmtModelName, formatAccountCheck },
  { startStdioMcpServer },
  { formatSetupOutput, formatUninstallOutput, readInstalledEnv, setupMcpConfig, uninstallMcpConfig },
] = await Promise.all([
  import("node:url"),
  import("../src/reporter.js"),
  import("../src/scanner.js"),
  import("../src/display-format.js"),
  import("../src/mcp-server.js"),
  import("../src/setup.js"),
]);

const CURRENT_BIN_PATH = fileURLToPath(import.meta.url);

function nextArgValue(argv, index, flagName) {
  if (index + 1 >= argv.length || argv[index + 1].startsWith("-")) {
    throw new Error(`参数 ${flagName} 缺少对应的值`);
  }
  return argv[index + 1];
}

async function setupAfterInstallText(opts) {
  let svc;
  try {
    const config = loadReporterConfig({
      serverUrl: opts.serverUrl,
      apiToken: opts.apiToken,
      statusCacheFile: opts.statusCacheFile,
      clientType: "cli-node",
    });
    svc = new UsageReporterService(config);
  } catch (err) {
    return `（没能核对账号和补报：${err?.message || String(err)}，插件在反重力里启动后会自动再试）`;
  }
  let accountText;
  try {
    accountText = formatAccountCheck(await svc.checkSignedInAccount());
  } catch (err) {
    accountText = formatAccountCheck({ ok: false, error: err?.message || String(err) });
  }
  return accountText + "\n" + (await setupBackfillLine(svc));
}

async function setupBackfillLine(svc) {
  try {
    const res = await svc.backfillNow({ auto: true });
    if (!res.ok) {
      // Upgrades and repeat installs land here; the running plugin retries real failures.
      return `（补报：${res.error}）`;
    }
    return formatBackfillOutput(res);
  } catch (err) {
    return `（补报暂时没完成，插件在反重力里启动后会自动再试：${err?.message || String(err)}）`;
  }
}

function formatBackfillOutput(res) {
  if (!res.ok) return `补报没有完成：${res.error}`;
  const lines = [];
  const turns = Number(res.total_turns || 0);
  const period = res.joined_at ? `上车（${String(res.joined_at).slice(0, 10)}）以来、装插件之前` : "装插件前 7 天里";
  if (res.dry_run) {
    lines.push(`=== 补报预览（没有上传） ===`);
    lines.push(`${period}找到 ${turns} 轮对话，分布在 ${res.files_with_history || 0} 个对话里。`);
  } else if (!res.reported) {
    lines.push(`${period}这台电脑没有要补报的对话。`);
  } else {
    lines.push(`=== 补报完成 ===`);
    lines.push(`补报了${period}的 ${turns} 轮对话。`);
    if (res.dropped) lines.push(`其中有 ${res.dropped} 条记录在上车前、太久以前或已经报过，服务端没有收。`);
  }
  for (const m of (res.models || []).slice(0, 5)) lines.push(`  · ${fmtModelName(m.model)}：${m.turns} 轮`);
  const waitingLabels = (res.waiting_scopes || []).map((sc) => ({ desktop: "桌面版", cli: "命令行" })[sc]).filter(Boolean);
  if (!res.dry_run && waitingLabels.length > 0) {
    lines.push(`${waitingLabels.join("和")}现在没登录车队号，这部分先不补；换成车队号以后插件会自动补。`);
  }
  if (res.records_skipped_other_account > 0) {
    lines.push(`另有 ${res.records_skipped_other_account} 条不是用车队号的对话，不会补报。`);
  }
  if (res.dry_run && turns > 0) lines.push("确认没问题后，去掉 --dry-run 再运行一次就会上传（每台电脑只能补一次）。");
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = {
    command: null, // null | "setup" | "uninstall"
    dryRun: false,
    once: false,
    myUsage: false,
    fromBeginning: false,
    backfill: false,
    skipVerify: false,
    legacyMcpOnly: false,
    noStatusLine: false,
    forceStatusLine: false,
    json: false,
    help: false,
    version: false,
    serverUrl: undefined,
    apiToken: undefined,
    logDirs: [],
    stateFile: undefined,
    statusCacheFile: undefined,
    deviceName: undefined,
    pollInterval: undefined,
    configPath: undefined,
    pluginDir: undefined,
    cliSettingsPath: undefined,
    mode: "local",
  };

  let startIndex = 0;
  if (argv.length > 0 && (argv[0] === "setup" || argv[0] === "uninstall")) {
    opts.command = argv[0];
    startIndex = 1;
  }

  for (let i = startIndex; i < argv.length; i += 1) {
    const raw = argv[i];
    let flag = raw;
    let eqVal;
    if (raw.startsWith("--") && raw.includes("=")) {
      const idx = raw.indexOf("=");
      flag = raw.slice(0, idx);
      eqVal = raw.slice(idx + 1);
    }

    const consumeValue = () => {
      if (eqVal !== undefined) return eqVal;
      const val = nextArgValue(argv, i, flag);
      i += 1;
      return val;
    };

    if (flag === "--dry-run") opts.dryRun = true;
    else if (flag === "--once") opts.once = true;
    else if (flag === "--my-usage") opts.myUsage = true;
    else if (flag === "--from-beginning") opts.fromBeginning = true;
    else if (flag === "--backfill") opts.backfill = true;
    else if (flag === "--skip-verify") opts.skipVerify = true;
    else if (flag === "--legacy-mcp-only") opts.legacyMcpOnly = true;
    else if (flag === "--no-statusline") opts.noStatusLine = true;
    else if (flag === "--force-statusline") opts.forceStatusLine = true;
    else if (flag === "--json") opts.json = true;
    else if (flag === "-h" || flag === "--help") opts.help = true;
    else if (flag === "-v" || flag === "--version") opts.version = true;
    else if (flag === "--server" || flag === "--server-url") opts.serverUrl = consumeValue();
    else if (flag === "--token") opts.apiToken = consumeValue();
    else if (flag === "--interval" || flag === "--poll-interval") opts.pollInterval = consumeValue();
    else if (flag === "--config-path") opts.configPath = consumeValue();
    else if (flag === "--plugin-dir") opts.pluginDir = consumeValue();
    else if (flag === "--cli-settings-path") opts.cliSettingsPath = consumeValue();
    else if (flag === "--status-cache-file") opts.statusCacheFile = consumeValue();
    else if (flag === "--mode") opts.mode = consumeValue();
    else if (flag === "--log-dir") opts.logDirs.push(...splitLogDirSpec(consumeValue()));
    else if (flag === "--state-file") opts.stateFile = consumeValue();
    else if (flag === "--device-name") opts.deviceName = consumeValue();
    else {
      throw new Error(`未知参数：${raw}（运行 antigravity-usage-mcp --help 查看用法）`);
    }
  }
  return opts;
}

function printHelp(subcommand = null) {
  if (subcommand === "setup") {
    process.stdout.write(
      [
        "antigravity-usage-mcp setup — 一键安装 Antigravity 2.0 原生常驻面板插件与 CLI 状态栏",
        "One-command installer for Antigravity plugin, MCP config & CLI statusLine (macOS / Windows / Linux)",
        "",
        "用法 / Usage:",
        "  antigravity-usage-mcp setup --server <URL> --token <TOKEN> [选项]",
        "",
        "参数 / Options:",
        "  --server <URL>              服务端公网地址（必填，例如 https://your-server.example.com）",
        "  --token <TOKEN>             买家专属 API Token（必填，例如 agm_your_token）",
        "  --interval <SEC>            自动上报间隔秒数（默认 300，最小 5）",
        "  --mode <local|npx>          启动方式：local（默认，写入当前 Node 绝对路径；_npx 缓存自动切 npx）或 npx",
        "  --no-statusline             跳过配置 Antigravity CLI (~/.gemini/antigravity-cli/settings.json) 底部状态栏",
        "  --force-statusline          若已有其他自定义 statusLine，强制替换为本插件状态栏（默认保留原配置）",
        "  --legacy-mcp-only           仅写入旧版单一 ~/.gemini/config/mcp_config.json（不创建插件目录与 CLI 状态栏）",
        "  --config-path <PATH>        自定义 mcp_config.json 路径（单独使用时兼容旧版单文件模式）",
        "  --plugin-dir <PATH>         自定义插件目录（默认 ~/.gemini/config/plugins/antigravity-usage-monitor）",
        "  --cli-settings-path <PATH>  自定义 CLI settings.json 路径（默认 ~/.gemini/antigravity-cli/settings.json）",
        "  --status-cache-file <PATH>  自定义状态缓存路径（默认 ~/.antigravity-usage-monitor/status-cache.json）",
        "  --skip-verify               跳过写入后的 GET /api/my-usage 在线连通校验",
        "  --json                      以 JSON 输出执行结果",
        "  -h, --help                  显示此帮助信息",
        "",
        "说明：",
        "  - 默认一步安装官方插件目录（启用反重力 2.0 右侧栏/左侧栏常驻「额度监控」面板）+ 自动清理旧 mcp_config.json 重复项 + 配置 agy CLI 底部状态栏。",
        "  - 修改任何已有配置文件前都会先自动备份（.bak.<timestamp>），完整保留其他 MCP 与 CLI 设置。",
        "",
      ].join("\n")
    );
    return;
  }

  if (subcommand === "uninstall") {
    process.stdout.write(
      [
        "antigravity-usage-mcp uninstall — 安全卸载本插件、旧 MCP 条目与 CLI 底部状态栏",
        "Safely remove plugin directory, legacy mcp_config.json entry, and owned CLI statusLine.",
        "",
        "用法 / Usage:",
        "  antigravity-usage-mcp uninstall [--config-path <PATH>] [--plugin-dir <PATH>] [--cli-settings-path <PATH>] [--json]",
        "",
        "参数 / Options:",
        "  --config-path <PATH>        自定义 mcp_config.json 路径（单独使用时仅清理该文件）",
        "  --plugin-dir <PATH>         自定义插件目录（默认 ~/.gemini/config/plugins/antigravity-usage-monitor）",
        "  --cli-settings-path <PATH>  自定义 CLI settings.json 路径（默认 ~/.gemini/antigravity-cli/settings.json）",
        "  --json                      以 JSON 输出执行结果",
        "  -h, --help                  显示此帮助信息",
        "",
      ].join("\n")
    );
    return;
  }

  process.stdout.write(
    [
      `antigravity-usage-mcp v${CLIENT_VERSION} — 跨平台透明反重力额度采集、原生常驻面板与 CLI 状态栏插件`,
      "Cross-platform transparent Antigravity usage reporter, MCP Apps dashboard & CLI statusLine plugin",
      "",
      "一键安装与卸载 / Quick Setup & Uninstall:",
      "  antigravity-usage-mcp setup --server <URL> --token <TOKEN> [options]",
      "      安装 Antigravity 2.0 原生插件 + 去重旧 mcp_config.json + 配置 agy CLI 底部状态栏并校验连通",
      "  antigravity-usage-mcp uninstall [options]",
      "      安全移除插件目录、旧版 mcp_config.json 条目与本插件的 CLI statusLine（先备份，保留其他配置）",
      "  antigravity-usage-mcp statusline [--no-color] [--json]",
      "      极速输出单行 Antigravity CLI 底部状态栏（<30ms，读取 stdin + 本地 status-cache.json）",
      "",
      "运行模式 / Runtime Modes:",
      "  antigravity-usage-mcp                 启动 stdio MCP Server（提供 MCP Apps 常驻面板 + 后台定时上报）",
      "  antigravity-usage-mcp --dry-run       仅本地扫描估算增量（不上报、不改状态文件）",
      "  antigravity-usage-mcp --once          执行一次本地增量上报（无新增时发送心跳）",
      "  antigravity-usage-mcp --my-usage      先同步再打印本人的中文额度报告",
      "  antigravity-usage-mcp --backfill      补报这台电脑上车以来、装插件前的用量（新装时会自动补；每台电脑只能一次；加 --dry-run 先看会补多少）",
      "",
      "常用参数与环境变量 / Options & Environment Variables:",
      "  --server, --server-url <URL>   对应 USAGE_SERVER_URL（运行模式默认 http://127.0.0.1:8787）",
      "  --token <TOKEN>                对应 USAGE_API_TOKEN（买家专属 Token）",
      "  --interval, --poll-interval    对应 USAGE_POLL_INTERVAL（默认 300 秒）",
      "  --config-path <PATH>           自定义 mcp_config.json 路径（仅 setup / uninstall）",
      "  --mode <local|npx>             安装启动模式（仅 setup，默认 local）",
      "  --skip-verify                  跳过安装后在线连通验证（仅 setup）",
      "  --log-dir <DIR>                对应 ANTIGRAVITY_LOG_DIRS（默认自动扫描 IDE + CLI brain 目录）",
      "  --state-file <PATH>            对应 USAGE_STATE_FILE（默认 ~/.antigravity-usage-monitor/state.json）",
      "  --status-cache-file <PATH>     对应 USAGE_STATUS_CACHE_FILE（默认 ~/.antigravity-usage-monitor/status-cache.json）",
      "  --device-name <NAME>           对应 USAGE_DEVICE_NAME（默认主机名）",
      "  --from-beginning               从头扫描（只能配合 --dry-run 估算历史总量，--once 时会被拒绝）",
      "  --json                         以 JSON 输出结果",
      "  -v, --version                  显示版本号 / Show version",
      "  -h, --help                     显示帮助信息 / Show help",
      "",
      "V2.1 / V2.2 扩展环境变量（均可选）：",
      "  USAGE_APP_HTML_PATH            覆盖 MCP App 面板 HTML 文件路径（便于 UI 热调试）",
      "  USAGE_STATUS_CACHE_FILE        覆盖本地状态栏缓存路径（默认 ~/.antigravity-usage-monitor/status-cache.json）",
      "  USAGE_ACCOUNT_POLL_INTERVAL    双端账号状态检查间隔秒数（默认 15）",
      "  USAGE_SYNC_OFFICIAL_QUOTA      是否通过 agy usage --json 自动同步官方池子水位（默认 true）",
      "  USAGE_QUOTA_SYNC_INTERVAL      官方池子水位最小同步间隔秒数（默认 300）",
      "  ANTIGRAVITY_APP_STORAGE_PATH   覆盖桌面端 app_storage.json 路径",
      "  ANTIGRAVITY_CLI_LOG_PATH       覆盖 CLI cli.log 路径",
      "  USAGE_BOUND_EMAIL / _HASH      本地测试用上车邮箱/SHA-256 哈希（优先使用服务端下发配置）",
      "",
      "隐私承诺：仅读取本地 JSONL 中的模型名与 Token 数字；切号过滤仅在本地对邮箱做 SHA-256 哈希比对，绝不保存或上传任何其他私人邮箱、对话正文、思考过程或凭证。",
      "",
    ].join("\n")
  );
}

function printDryRunSummary(res) {
  const skippedPart =
    res.records_skipped_other_account > 0
      ? `（跳过非车队号记录 ${res.records_skipped_other_account} 条）`
      : "";
  const lines = [
    "=== Antigravity 本地增量用量扫描（Dry-Run，未上报、未修改状态） ===",
    `扫描目录：${res.log_dirs.join(" , ")}`,
    `发现 JSONL：${res.files_discovered} 个（跳过镜像 ${res.files_skipped_mirrors} 个，新增字节文件 ${res.files_with_new_bytes} 个）`,
    `解析记录：${res.raw_records_parsed} 条${skippedPart} -> 聚合桶 ${res.aggregated_buckets} 个`,
    `Token 汇总：输入 ${res.total_input_tokens} | 输出 ${res.total_output_tokens} | 思考 ${res.total_thinking_tokens} | 缓存 ${res.total_cache_read_tokens} | 轮次 ${res.total_turns}`,
    `预估用量：${res.estimated_equivalent_points} 点（100 点 ≈ 1 美元）`,
  ];
  if (res.models && res.models.length > 0) {
    lines.push("按模型拆分：");
    for (const m of res.models) {
      lines.push(
        `  - ${m.model} [${m.pool}]: ${m.equivalent_points} 点 | ${m.turns} 轮 | in=${m.input_tokens} out=${m.output_tokens} think=${m.thinking_tokens} cache=${m.cache_read_tokens}`
      );
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`参数错误：${err?.message || String(err)}\n`);
    process.exitCode = 1;
    return;
  }

  if (opts.version) {
    process.stdout.write(`antigravity-usage-mcp v${CLIENT_VERSION}\n`);
    return;
  }

  if (opts.help) {
    printHelp(opts.command);
    return;
  }

  if (opts.command === "setup") {
    try {
      const result = await setupMcpConfig({
        serverUrl: opts.serverUrl,
        token: opts.apiToken,
        interval: opts.pollInterval ?? 300,
        configPath: opts.configPath,
        pluginDir: opts.pluginDir,
        cliSettingsPath: opts.cliSettingsPath,
        statusCacheFile: opts.statusCacheFile,
        legacyMcpOnly: opts.legacyMcpOnly,
        noStatusLine: opts.noStatusLine,
        forceStatusLine: opts.forceStatusLine,
        mode: opts.mode,
        skipVerify: opts.skipVerify,
        binScriptPath: CURRENT_BIN_PATH,
      });

      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(formatSetupOutput(result) + "\n");
      }

      if (!result.skipVerify && result.verification && !result.verification.ok) {
        process.exitCode = 1;
      } else if (!opts.json && !opts.legacyMcpOnly) {
        // Check the signed-in account, then bring in what this computer used since joining, once.
        process.stdout.write(await setupAfterInstallText(opts) + "\n");
      }
    } catch (err) {
      process.stderr.write(`安装配置失败：${err?.message || String(err)}\n`);
      process.stderr.write(
        "示例：antigravity-usage-mcp setup --server https://your-server.example.com --token agm_your_token\n"
      );
      process.exitCode = 1;
    }
    return;
  }

  if (opts.command === "uninstall") {
    try {
      const result = uninstallMcpConfig({
        configPath: opts.configPath,
        pluginDir: opts.pluginDir,
        cliSettingsPath: opts.cliSettingsPath,
      });
      if (opts.json) {
        process.stdout.write(JSON.stringify(result, null, 2) + "\n");
      } else {
        process.stdout.write(formatUninstallOutput(result) + "\n");
      }
    } catch (err) {
      process.stderr.write(`卸载配置失败：${err?.message || String(err)}\n`);
      process.exitCode = 1;
    }
    return;
  }

  const overrides = {
    serverUrl: opts.serverUrl,
    apiToken: opts.apiToken,
    logDirs: opts.logDirs.length > 0 ? opts.logDirs : undefined,
    stateFile: opts.stateFile,
    statusCacheFile: opts.statusCacheFile,
    deviceName: opts.deviceName,
    pollInterval: opts.pollInterval,
  };

  if (opts.backfill) {
    // Run by hand in a terminal: fall back to the installed plugin's server and token.
    const installed = readInstalledEnv();
    const config = loadReporterConfig({
      ...overrides,
      serverUrl: overrides.serverUrl ?? (process.env.USAGE_SERVER_URL ? undefined : installed.USAGE_SERVER_URL),
      apiToken: overrides.apiToken ?? (process.env.USAGE_API_TOKEN ? undefined : installed.USAGE_API_TOKEN),
      deviceName: overrides.deviceName ?? (process.env.USAGE_DEVICE_NAME ? undefined : installed.USAGE_DEVICE_NAME),
      stateFile: overrides.stateFile ?? (process.env.USAGE_STATE_FILE ? undefined : installed.USAGE_STATE_FILE),
      clientType: "cli-node",
    });
    const svc = new UsageReporterService(config);
    const res = await svc.backfillNow({ dryRun: opts.dryRun });
    if (opts.json) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else process.stdout.write(formatBackfillOutput(res) + "\n");
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (opts.dryRun) {
    const config = loadReporterConfig({ ...overrides, clientType: "cli-node" });
    const svc = new UsageReporterService(config);
    const res = await svc.reportNow({ dryRun: true, fromBeginning: opts.fromBeginning });
    if (opts.json) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else printDryRunSummary(res);
    return;
  }

  if (opts.once) {
    const config = loadReporterConfig({ ...overrides, clientType: "cli-node" });
    const svc = new UsageReporterService(config);
    const res = await svc.reportNow({ dryRun: false, fromBeginning: opts.fromBeginning });
    if (opts.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else if (!res.ok) {
      process.stderr.write(`上报失败：${res.error}\n`);
      process.exitCode = 1;
      return;
    } else {
      const skippedStr =
        res.records_skipped_other_account > 0
          ? ` | 跳过非车队号：${res.records_skipped_other_account} 条`
          : "";
      process.stdout.write(
        `=== 上报成功 ===\n解析记录：${res.raw_records_parsed} 条${skippedStr} | 聚合桶：${res.aggregated_buckets} 个 | 心跳已更新\n`
      );
    }
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (opts.myUsage) {
    const config = loadReporterConfig({ ...overrides, clientType: "cli-node" });
    const svc = new UsageReporterService(config);
    try {
      const { data, syncNote, localMeta } = await svc.fetchMyUsage({ skipSync: false });
      if (opts.json) process.stdout.write(JSON.stringify(data, null, 2) + "\n");
      else process.stdout.write(formatMyUsageChineseReport(data, syncNote, localMeta) + "\n");
    } catch (err) {
      process.stderr.write(`查询个人额度失败：${err?.message || String(err)}\n`);
      process.exitCode = 1;
    }
    return;
  }

  // Default: MCP stdio server mode
  await startStdioMcpServer(overrides);
}

main().catch((err) => {
  process.stderr.write(`[antigravity-usage-mcp] fatal: ${err?.stack || err}\n`);
  process.exit(1);
});
