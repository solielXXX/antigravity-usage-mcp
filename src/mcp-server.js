/**
 * Official @modelcontextprotocol/sdk stdio MCP Server for Antigravity Usage Monitor.
 *
 * Exposes 3 transparent tools:
 *   1. my_usage              - Sync local incremental usage (optional) & show Chinese personal quota report
 *   2. usage_reporter_status - Inspect collector status, watched dirs, last sync & error count (never reveals token)
 *   3. usage_report_now      - Trigger immediate scan & report (supports dry_run=true)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  CLIENT_VERSION,
  UsageReporterService,
  formatMyUsageChineseReport,
  loadReporterConfig,
} from "./reporter.js";

const TOOLS = [
  {
    name: "my_usage",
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
  },
  {
    name: "usage_reporter_status",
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
          description: "仅建议配合 dry_run=true 使用：忽略已保存偏移量从头估算（默认 false）",
          default: false,
        },
      },
      additionalProperties: false,
    },
  },
];

export function createUsageMcpServer(service = null) {
  const svc = service || new UsageReporterService(loadReporterConfig());
  const server = new Server(
    {
      name: "antigravity-usage-monitor",
      version: CLIENT_VERSION,
    },
    {
      capabilities: {
        tools: {},
      },
    }
  );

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

    if (toolName === "my_usage") {
      const skipSync = Boolean(args.skip_sync);
      try {
        const { data, syncNote, localMeta } = await svc.fetchMyUsage({ skipSync });
        const reportText = formatMyUsageChineseReport(data, syncNote, localMeta);
        return {
          content: [
            {
              type: "text",
              text: reportText,
            },
          ],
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
