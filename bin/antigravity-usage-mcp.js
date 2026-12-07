#!/usr/bin/env node
/**
 * Entrypoint for `antigravity-usage-mcp` (Cross-platform Node.js 18+ ESM).
 *
 * Subcommands & Modes:
 *   - `setup`:     One-command install/update into `~/.gemini/config/mcp_config.json` + live connectivity check.
 *   - `uninstall`: Safely remove `antigravity-usage-monitor` from `mcp_config.json` (preserving all other entries).
 *   - Default:     Run as stdio MCP server with background periodic reporting.
 *   - `--dry-run`: Local scan & equivalent-point preview only (no HTTP request, no state mutation).
 *   - `--once`:    Scan incremental logs, upload to backend (or send heartbeat), and persist offsets.
 *   - `--my-usage`: Query personal usage report from backend and print Chinese summary.
 */

import { fileURLToPath } from "node:url";
import {
  CLIENT_VERSION,
  UsageReporterService,
  formatMyUsageChineseReport,
  loadReporterConfig,
} from "../src/reporter.js";
import { splitLogDirSpec } from "../src/scanner.js";
import { startStdioMcpServer } from "../src/mcp-server.js";
import {
  formatSetupOutput,
  formatUninstallOutput,
  setupMcpConfig,
  uninstallMcpConfig,
} from "../src/setup.js";

const CURRENT_BIN_PATH = fileURLToPath(import.meta.url);

function nextArgValue(argv, index, flagName) {
  if (index + 1 >= argv.length || argv[index + 1].startsWith("-")) {
    throw new Error(`参数 ${flagName} 缺少对应的值`);
  }
  return argv[index + 1];
}

function parseArgs(argv) {
  const opts = {
    command: null, // null | "setup" | "uninstall"
    dryRun: false,
    once: false,
    myUsage: false,
    fromBeginning: false,
    skipVerify: false,
    json: false,
    help: false,
    version: false,
    serverUrl: undefined,
    apiToken: undefined,
    logDirs: [],
    stateFile: undefined,
    deviceName: undefined,
    pollInterval: undefined,
    configPath: undefined,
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
    else if (flag === "--skip-verify") opts.skipVerify = true;
    else if (flag === "--json") opts.json = true;
    else if (flag === "-h" || flag === "--help") opts.help = true;
    else if (flag === "-v" || flag === "--version") opts.version = true;
    else if (flag === "--server" || flag === "--server-url") opts.serverUrl = consumeValue();
    else if (flag === "--token") opts.apiToken = consumeValue();
    else if (flag === "--interval" || flag === "--poll-interval") opts.pollInterval = consumeValue();
    else if (flag === "--config-path") opts.configPath = consumeValue();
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
        "antigravity-usage-mcp setup — 一键写入 Antigravity MCP 配置并验证连通性",
        "One-command installer for ~/.gemini/config/mcp_config.json (macOS / Windows / Linux)",
        "",
        "用法 / Usage:",
        "  antigravity-usage-mcp setup --server <URL> --token <TOKEN> [选项]",
        "",
        "参数 / Options:",
        "  --server <URL>         服务端公网地址（必填，例如 https://your-server.example.com）",
        "  --token <TOKEN>        买家专属 API Token（必填，例如 agm_your_token）",
        "  --interval <SEC>       自动上报间隔秒数（默认 300，最小 5）",
        "  --config-path <PATH>   自定义 mcp_config.json 路径（默认 ~/.gemini/config/mcp_config.json）",
        "  --mode <local|npx>     启动方式：local（默认，写入当前 Node 绝对路径；若检测到 _npx 缓存自动切 npx）或 npx",
        "  --skip-verify          跳过写入后的 GET /api/my-usage 在线连通校验",
        "  --json                 以 JSON 输出执行结果",
        "  -h, --help             显示此帮助信息",
        "",
        "说明：",
        "  - 若原 mcp_config.json 已存在，会先自动备份为 mcp_config.json.bak.<timestamp>，保留其他全部 MCP 配置。",
        "  - 完成后请重启 Antigravity（IDE / 桌面端 / CLI），在对话中说「帮我查一下我的额度」即可调用 my_usage。",
        "",
      ].join("\n")
    );
    return;
  }

  if (subcommand === "uninstall") {
    process.stdout.write(
      [
        "antigravity-usage-mcp uninstall — 从 Antigravity MCP 配置中安全移除本插件",
        "Safely remove antigravity-usage-monitor from mcp_config.json while keeping all other servers.",
        "",
        "用法 / Usage:",
        "  antigravity-usage-mcp uninstall [--config-path <PATH>] [--json]",
        "",
        "参数 / Options:",
        "  --config-path <PATH>   自定义 mcp_config.json 路径（默认 ~/.gemini/config/mcp_config.json）",
        "  --json                 以 JSON 输出执行结果",
        "  -h, --help             显示此帮助信息",
        "",
      ].join("\n")
    );
    return;
  }

  process.stdout.write(
    [
      `antigravity-usage-mcp v${CLIENT_VERSION} — 跨平台透明反重力额度采集与 MCP 插件`,
      "Cross-platform transparent Antigravity usage reporter & MCP server (metadata only, zero private content)",
      "",
      "一键安装与卸载 / Quick Setup & Uninstall:",
      "  antigravity-usage-mcp setup --server <URL> --token <TOKEN> [options]",
      "      自动备份并写入 ~/.gemini/config/mcp_config.json，写入后立即校验连通与额度",
      "  antigravity-usage-mcp uninstall [--config-path <PATH>]",
      "      安全移除本插件配置（先备份原文件，保留其他所有 MCP 条目）",
      "",
      "运行模式 / Runtime Modes:",
      "  antigravity-usage-mcp                 启动 stdio MCP Server（自动后台定时上报）",
      "  antigravity-usage-mcp --dry-run       仅本地扫描估算增量（不上报、不改状态文件）",
      "  antigravity-usage-mcp --once          执行一次本地增量上报（无新增时发送心跳）",
      "  antigravity-usage-mcp --my-usage      先同步再打印本人的中文额度报告",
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
      "  --device-name <NAME>           对应 USAGE_DEVICE_NAME（默认主机名）",
      "  --from-beginning               从头扫描（配合 --dry-run 估算历史总量）",
      "  --json                         以 JSON 输出结果",
      "  -v, --version                  显示版本号 / Show version",
      "  -h, --help                     显示帮助信息 / Show help",
      "",
      "V2.1 自动切号过滤与官方池子同步环境变量（均可选）：",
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
    `预估等效点数：${res.estimated_equivalent_points} pt`,
  ];
  if (res.models && res.models.length > 0) {
    lines.push("按模型拆分：");
    for (const m of res.models) {
      lines.push(
        `  - ${m.model} [${m.pool}]: ${m.equivalent_points} pt | ${m.turns} 轮 | in=${m.input_tokens} out=${m.output_tokens} think=${m.thinking_tokens} cache=${m.cache_read_tokens}`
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
    deviceName: opts.deviceName,
    pollInterval: opts.pollInterval,
  };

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
        `=== 上报成功 ===\n服务端：${res.server_url}\n解析记录：${res.raw_records_parsed} 条${skippedStr} | 聚合桶：${res.aggregated_buckets} 个 | 预估点数：${res.estimated_equivalent_points} pt | 心跳已更新\n`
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
