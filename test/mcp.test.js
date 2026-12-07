import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, "..", "bin", "antigravity-usage-mcp.js");

function startMockBackend() {
  const received = { reports: [], heartbeats: [], myUsageCalls: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const token = req.headers["x-api-token"];
      if (token !== "agm_test_secret_tok") {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "无效 Token" }));
        return;
      }

      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      const urlPath = (req.url || "").split("?")[0];

      if (req.method === "POST" && urlPath === "/api/report") {
        received.reports.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, accepted: (body.records || []).length, seat_code: "车位1" }));
        return;
      }

      if (req.method === "POST" && urlPath === "/api/heartbeat") {
        received.heartbeats.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, seat_code: "车位1" }));
        return;
      }

      if (req.method === "GET" && urlPath === "/api/my-usage") {
        received.myUsageCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            generated_at: "2026-12-06T12:10:00Z",
            member: { id: 1, seat_code: "车位1", status: "active", expires_at: "2027-01-01" },
            group: {
              id: 1,
              name: "美区 1 号车",
              plan_tier: "ultra_20x",
              seat_limit: 5,
              active_member_count: 5,
              budget_points_5h: 1500,
              budget_points_7d: 8000,
              overage_share_pct: 35,
              share_slug: "abc123slug",
              share_path: "/share/abc123slug",
              share_url: "http://127.0.0.1/share/abc123slug",
            },
            windows: {
              rolling_5h: {
                label: "近 5 小时",
                my_equivalent_points: 210.5,
                my_input_tokens: 50000,
                my_output_tokens: 10000,
                my_thinking_tokens: 0,
                my_cache_read_tokens: 0,
                my_turns: 4,
                my_models: [{ model: "gemini-4-neon", pool: "gemini", equivalent_points: 210.5, turns: 4 }],
                share_pct: 22.5,
                overage: false,
                group_total_equivalent_points: 935.5,
                group_budget_points: 1500,
                group_budget_used_pct: 62.37,
              },
              today: {
                label: "今日",
                my_equivalent_points: 210.5,
                my_input_tokens: 50000,
                my_output_tokens: 10000,
                my_thinking_tokens: 0,
                my_cache_read_tokens: 0,
                my_turns: 4,
                my_models: [],
                share_pct: 22.5,
                overage: false,
                group_total_equivalent_points: 935.5,
                group_budget_points: null,
                group_budget_used_pct: null,
              },
              rolling_7d: {
                label: "近 7 天",
                my_equivalent_points: 1120.0,
                my_input_tokens: 300000,
                my_output_tokens: 55000,
                my_thinking_tokens: 0,
                my_cache_read_tokens: 0,
                my_turns: 22,
                my_models: [],
                share_pct: 24.0,
                overage: false,
                group_total_equivalent_points: 4666.7,
                group_budget_points: 8000,
                group_budget_used_pct: 58.33,
              },
            },
            overage: { is_overage: false, reasons: [] },
            latest_pool_snapshots: {
              gemini: { remaining_pct: 72.0 },
              third_party: { remaining_pct: 88.0 },
            },
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        received,
      });
    });
  });
}

function createJsonRpcClient(child) {
  let buffer = "";
  const pending = new Map();

  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });

  let nextId = 1;
  return {
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Timeout waiting for MCP response to ${method}`));
        }, 8000);
        pending.set(id, {
          resolve: (msg) => {
            clearTimeout(timer);
            resolve(msg);
          },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    notify(method, params = {}) {
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
  };
}

test("MCP stdio initialize, tools/list, usage_reporter_status, usage_report_now, and my_usage", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agm-mcp-stdio-"));
  const logsDir = path.join(tmpDir, "brain", "conv-mcp", ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      model: "gemini-4-neon-xhigh",
      created_at: "2026-12-06T12:00:00Z",
      input_tokens: 50000,
      output_tokens: 10000,
    }) + "\n",
    "utf8"
  );
  const stateFile = path.join(tmpDir, "state.json");

  const mock = await startMockBackend();
  const child = spawn(process.execPath, [BIN_PATH], {
    env: {
      ...process.env,
      USAGE_SERVER_URL: mock.url,
      USAGE_API_TOKEN: "agm_test_secret_tok",
      ANTIGRAVITY_LOG_DIRS: path.join(tmpDir, "brain"),
      USAGE_STATE_FILE: stateFile,
      USAGE_POLL_INTERVAL: "3600",
      USAGE_DEVICE_NAME: "Node-Test-Box",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  try {
    const rpc = createJsonRpcClient(child);

    // 1. initialize
    const initRes = await rpc.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test-client", version: "1.0.0" },
    });
    assert.ok(initRes.result);
    assert.equal(initRes.result.serverInfo.name, "antigravity-usage-monitor");
    rpc.notify("notifications/initialized", {});

    // 2. tools/list
    const listRes = await rpc.request("tools/list", {});
    const toolNames = listRes.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ["my_usage", "usage_report_now", "usage_reporter_status"]);

    // 3. usage_reporter_status (never leaks token!)
    const statusRes = await rpc.request("tools/call", {
      name: "usage_reporter_status",
      arguments: {},
    });
    const statusText = statusRes.result.content[0].text;
    assert.ok(!statusText.includes("agm_test_secret_tok"), "API token must never appear in status output");
    const statusObj = JSON.parse(statusText);
    assert.equal(statusObj.running, true);
    assert.equal(statusObj.token_configured, true);
    assert.equal(statusObj.client_type, "mcp-node");

    // 4. usage_report_now (dry_run=true with from_beginning=true)
    const dryRes = await rpc.request("tools/call", {
      name: "usage_report_now",
      arguments: { dry_run: true, from_beginning: true },
    });
    const dryObj = JSON.parse(dryRes.result.content[0].text);
    assert.equal(dryObj.ok, true);
    assert.equal(dryObj.dry_run, true);
    assert.equal(dryObj.raw_records_parsed, 1);

    // 5. my_usage
    const myRes = await rpc.request("tools/call", {
      name: "my_usage",
      arguments: { skip_sync: false },
    });
    assert.equal(myRes.result.isError, undefined);
    const myText = myRes.result.content[0].text;
    assert.ok(myText.includes("美区 1 号车"));
    assert.ok(myText.includes("车位1"));
    assert.ok(myText.includes("210.5 pt"));
    assert.ok(myText.includes("22.5%"));
    assert.ok(myText.includes("/share/abc123slug"));
    assert.ok(mock.received.myUsageCalls >= 1);
    assert.ok(mock.received.reports.length >= 1);
    assert.equal(mock.received.reports[0].client_type, "mcp-node");
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.killed) {
        const t = setTimeout(resolve, 300);
        child.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
      } else {
        child.once("exit", resolve);
      }
    });
    mock.server.closeAllConnections?.();
    await new Promise((r) => mock.server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
