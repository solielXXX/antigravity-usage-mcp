/**
 * Official @modelcontextprotocol/sdk stdio MCP Server for Antigravity Usage Monitor (V2.2).
 *
 * Exposes transparent MCP tools + Antigravity 2.0 native MCP Apps UI:
 *   - Resource: `ui://antigravity-usage-monitor/dashboard.html` (`text/html;profile=mcp-app`)
 *   - Tools:
 *     1. usage_dashboard       - Persistent Antigravity 2.0 panel (`aux_pane` + `global` entrypoints)
 *     2. my_usage              - Personal Chinese quota report + inline MCP App card
 *     3. app_dashboard_snapshot - App-only (`visibility: ["app"]`) silent/manual snapshot refresher
 *     4. usage_reporter_status - Inspect collector status, watched dirs, last sync & error count
 *     5. usage_report_now      - Trigger immediate scan & report (supports dry_run=true)
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  CLIENT_VERSION,
  UsageReporterService,
  buildDashboardStructuredContent,
  formatMyUsageChineseReport,
  loadReporterConfig,
} from "./reporter.js";
import { expandHome } from "./scanner.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_DASHBOARD_HTML_PATH = path.resolve(__dirname, "..", "ui", "dashboard.html");
export const DASHBOARD_RESOURCE_URI = "ui://antigravity-usage-monitor/dashboard.html";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

export const RESOURCES = [
  {
    uri: DASHBOARD_RESOURCE_URI,
    name: "Usage Monitor Dashboard",
    description: "Antigravity 2.0 原生常驻额度监控面板（支持右侧栏、左侧栏全屏看板与聊天内嵌卡片）",
    mimeType: MCP_APP_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false,
      },
    },
  },
];

export const TOOLS = [
  {
    name: "usage_dashboard",
    title: "额度监控",
    description:
      "打开反重力（Antigravity）家庭组常驻额度监控看板，实时展示官方 5h / 每周池子剩余水位、我的近 5h / 今日 / 近 7d 消耗与模型拆分、全车脱敏车位占比排行、双端账号过滤状态及本地采集器健康状态。支持空参数 {} 直接打开。",
    inputSchema: {
      type: "object",
      properties: {
        skip_sync: {
          type: "boolean",
          description: "设为 true 可跳过本地增量同步，直接拉取服务端已有数据（默认 false）",
          default: false,
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_RESOURCE_URI,
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "额度监控" },
          { type: "global", title: "额度监控" },
        ],
      },
    },
  },
  {
    name: "my_usage",
    title: "查询我的额度",
    description:
      "查询我自己在所属反重力（Antigravity）家庭组的近 5 小时 / 今日 / 近 7 天额度消耗、占全车百分比、本车官方实时 5h/每周池子剩余水位、账号过滤状态、是否超额提醒，以及本车脱敏公平看板链接。默认会先同步一次本地新增增量。",
    inputSchema: {
      type: "object",
      properties: {
        skip_sync: {
          type: "boolean",
          description: "设为 true 可跳过本地增量同步，直接查询服务端已有记录（默认 false）",
          default: false,
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_RESOURCE_URI,
      },
    },
  },
  {
    name: "app_dashboard_snapshot",
    title: "刷新额度监控快照",
    description:
      "供额度监控常驻面板内部定时静默刷新或手动立即同步调用的快照工具（仅对 App UI 可见）。",
    inputSchema: {
      type: "object",
      properties: {
        sync: {
          type: "boolean",
          description: "为 true 时先同步本地新增 JSONL 增量再拉取最新数据；为 false 时直接静默拉取最新快照（默认 false）",
          default: false,
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "usage_reporter_status",
    title: "采集器运行状态",
    description:
      "查看当前本地透明采集器状态、扫描目录、双端账号过滤状态、跳过的非车队记录数、官方池子自动同步状态、上次上报时间与错误计数（绝不回显 API Token 或任何邮箱明文）。",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "usage_report_now",
    title: "立即扫描并上报",
    description:
      "手动触发一次本地 Antigravity JSONL 增量扫描与上报（支持 dry_run=true 仅本地估算不上报、不修改偏移状态）。",
    inputSchema: {
      type: "object",
      properties: {
        dry_run: {
          type: "boolean",
          description: "仅本地扫描估算，不上报服务端且不修改 state.json（默认 false）",
          default: false,
        },
        from_beginning: {
          type: "boolean",
          description: "只能配合 dry_run=true 使用：忽略已保存偏移量从头估算（不配合 dry_run 会被拒绝，防止历史用量重复上报；默认 false）",
          default: false,
        },
      },
      additionalProperties: false,
    },
  },
];

export function resolveDashboardHtmlPath({ explicitPath = null, env = process.env } = {}) {
  const override = explicitPath || (env && env.USAGE_APP_HTML_PATH && env.USAGE_APP_HTML_PATH.trim());
  if (override) {
    return path.resolve(expandHome(override));
  }
  return DEFAULT_DASHBOARD_HTML_PATH;
}

export function loadDashboardHtml({ explicitPath = null, env = process.env } = {}) {
  const htmlPath = resolveDashboardHtmlPath({ explicitPath, env });
  if (!fs.existsSync(htmlPath)) {
    throw new McpError(
      ErrorCode.InternalError,
      `未找到 MCP App 界面文件：${htmlPath}（如在源码仓库开发，请先运行 npm run build:ui）`
    );
  }
  const html = fs.readFileSync(htmlPath, "utf8");
  if (!html || !html.trim()) {
    throw new McpError(ErrorCode.InternalError, `MCP App 界面文件为空：${htmlPath}`);
  }
  return html;
}

async function handleDashboardLikeTool(svc, { skipSync = false, compactText = false } = {}) {
  try {
    const { data, syncNote, localMeta } = await svc.fetchMyUsage({ skipSync });
    const collectorStatus = svc.getStatus();
    const structuredContent = buildDashboardStructuredContent(
      data,
      syncNote,
      localMeta,
      collectorStatus
    );
    const reportText = compactText
      ? JSON.stringify(structuredContent)
      : formatMyUsageChineseReport(data, syncNote, localMeta);
    return {
      content: [
        {
          type: "text",
          text: reportText,
        },
      ],
      structuredContent,
    };
  } catch (err) {
    const errMsg = err?.message || String(err);
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `查询个人额度失败：${errMsg}`,
        },
      ],
    };
  }
}

export function createUsageMcpServer(service = null, options = {}) {
  const svc = service || new UsageReporterService(loadReporterConfig());
  const htmlPathOption = options.appHtmlPath || null;

  const server = new Server(
    {
      name: "antigravity-usage-monitor",
      version: CLIENT_VERSION,
    },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    }
  );

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: RESOURCES,
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params?.uri;
    if (uri !== DASHBOARD_RESOURCE_URI) {
      throw new McpError(ErrorCode.InvalidParams, `未知资源 URI: ${uri}`);
    }
    const html = loadDashboardHtml({ explicitPath: htmlPathOption });
    return {
      contents: [
        {
          uri: DASHBOARD_RESOURCE_URI,
          mimeType: MCP_APP_MIME_TYPE,
          text: html,
          _meta: {
            ui: {
              prefersBorder: false,
            },
          },
        },
      ],
    };
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const args = request.params.arguments || {};

    if (toolName === "usage_reporter_status") {
      const status = svc.getStatus();
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(status, null, 2),
          },
        ],
      };
    }

    if (toolName === "usage_report_now") {
      const dryRun = Boolean(args.dry_run);
      const fromBeginning = Boolean(args.from_beginning);
      const result = await svc.reportNow({ dryRun, fromBeginning });
      return {
        isError: !result.ok,
        content: [
          {
            type: "text",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    }

    if (toolName === "usage_dashboard" || toolName === "my_usage") {
      const skipSync = Boolean(args.skip_sync);
      return handleDashboardLikeTool(svc, { skipSync, compactText: false });
    }

    if (toolName === "app_dashboard_snapshot") {
      const doSync = Boolean(args.sync);
      return handleDashboardLikeTool(svc, { skipSync: !doSync, compactText: true });
    }

    return {
      isError: true,
      content: [
        {
          type: "text",
          text: `未知工具: ${toolName}`,
        },
      ],
    };
  });

  return { server, service: svc };
}

export async function startStdioMcpServer(configOverrides = {}) {
  const config = loadReporterConfig(configOverrides);
  const service = new UsageReporterService(config);
  const { server } = createUsageMcpServer(service);
  const transport = new StdioServerTransport();

  service.start();
  process.stderr.write(
    `[antigravity-usage-mcp] started v${CLIENT_VERSION} (server=${config.serverUrl}, dirs=${config.logDirs.join(",")}, interval=${config.pollInterval}s)\n`
  );

  const shutdown = () => {
    service.stop();
    server.close().catch(() => {});
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  process.stdin.once("end", () => {
    service.stop();
  });

  await server.connect(transport);
  return { server, service };
}
