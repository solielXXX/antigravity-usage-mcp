import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hashEmail } from "../src/account-tracker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, "..", "bin", "antigravity-usage-mcp.js");

function startMockBackend({ boundEmailHash = null } = {}) {
  const received = {
    reports: [],
    heartbeats: [],
    clientConfigCalls: 0,
    accountStates: [],
    poolSnapshotsAuto: [],
    myUsageCalls: 0,
  };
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

      if (req.method === "GET" && urlPath === "/api/client-config") {
        received.clientConfigCalls += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            member_id: 1,
            group_id: 1,
            seat_code: "车位1",
            status: "active",
            account_filter_enabled: Boolean(boundEmailHash),
            bound_email_hash: boundEmailHash,
          })
        );
        return;
      }

      if (req.method === "POST" && urlPath === "/api/account-state") {
        received.accountStates.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: true, account_status: "matched" }));
        return;
      }

      if (req.method === "POST" && urlPath === "/api/pool-snapshot-auto") {
        received.poolSnapshotsAuto.push(body);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            accepted: (body.snapshots || []).length,
            deduplicated: false,
          })
        );
        return;
      }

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
            generated_at: "2026-12-07T12:10:00Z",
            member: {
              id: 1,
              seat_code: "车位1",
              status: "active",
              expires_at: "2027-01-01",
              account_filter_enabled: Boolean(boundEmailHash),
            },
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
            pool_snapshots: {
              latest: {
                gemini: { remaining_pct: 72.0 },
                third_party: { remaining_pct: 88.0 },
              },
              official_latest: {
                gemini: {
                  "5h": {
                    remaining_pct: 90.56,
                    reset_time: "2026-12-07T16:03:02Z",
                    source: "agy_cli",
                    recorded_at: "2026-12-07T12:05:00Z",
                  },
                  weekly: {
                    remaining_pct: 88.26,
                    reset_time: "2026-12-13T05:11:56Z",
                    source: "agy_cli",
                    recorded_at: "2026-12-07T12:05:00Z",
                  },
                },
                third_party: {
                  "5h": {
                    remaining_pct: 100.0,
                    reset_time: null,
                    source: "agy_cli",
                    recorded_at: "2026-12-07T12:05:00Z",
                  },
                  weekly: {
                    remaining_pct: 100.0,
                    reset_time: null,
                    source: "agy_cli",
                    recorded_at: "2026-12-07T12:05:00Z",
                  },
                },
              },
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

test("MCP stdio V2.1 initialize, tools/list, usage_reporter_status, usage_report_now, and my_usage", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agm-mcp-stdio-"));
  const desktopBrain = path.join(tmpDir, ".gemini", "antigravity", "brain");
  const logsDir = path.join(desktopBrain, "conv-mcp", ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });

  const carpoolEmail = "mcp.carpool@example.com";
  const boundHash = hashEmail(carpoolEmail);
  const appStoragePath = path.join(tmpDir, "app_storage.json");
  const cliLogPath = path.join(tmpDir, "cli.log");
  fs.writeFileSync(
    appStoragePath,
    JSON.stringify({ "agy.onboarding.lastLoginUsername": carpoolEmail }),
    "utf8"
  );
  fs.writeFileSync(
    cliLogPath,
    `2026-12-07T12:00:00Z INFO applyAuthResult: email=${carpoolEmail}\n`,
    "utf8"
  );

  // Two desktop records: one old record before carpool window (filtered out), one current record (allowed)
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    [
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-carbon",
        created_at: "2026-12-06T01:00:00Z",
        input_tokens: 40000,
        output_tokens: 5000,
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-xhigh",
        created_at: nowIso,
        input_tokens: 50000,
        output_tokens: 10000,
      }),
    ].join("\n") + "\n",
    "utf8"
  );
  const stateFile = path.join(tmpDir, "state.json");

  const mock = await startMockBackend({ boundEmailHash: boundHash });
  const child = spawn(process.execPath, [BIN_PATH], {
    env: {
      ...process.env,
      USAGE_SERVER_URL: mock.url,
      USAGE_API_TOKEN: "agm_test_secret_tok",
      ANTIGRAVITY_LOG_DIRS: desktopBrain,
      ANTIGRAVITY_APP_STORAGE_PATH: appStoragePath,
      ANTIGRAVITY_CLI_LOG_PATH: cliLogPath,
      USAGE_SYNC_OFFICIAL_QUOTA: "false",
      USAGE_STATE_FILE: stateFile,
      USAGE_POLL_INTERVAL: "3600",
      USAGE_ACCOUNT_POLL_INTERVAL: "3600",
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
    assert.equal(initRes.result.serverInfo.version, "2.1.0");
    rpc.notify("notifications/initialized", {});

    // 2. tools/list
    const listRes = await rpc.request("tools/list", {});
    const toolNames = listRes.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, ["my_usage", "usage_report_now", "usage_reporter_status"]);

    // 3. my_usage (triggers sync, pulls /api/client-config, filters old non-window record, displays official quota & filter status)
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
    assert.ok(myText.includes("本车官方实时池子水位"));
    assert.ok(myText.includes("90.56%"));
    assert.ok(myText.includes("88.26%"));
    assert.ok(myText.includes("账号过滤：已启用"));
    assert.ok(!myText.includes(carpoolEmail), "my_usage must never leak email plaintext");
    assert.ok(!myText.includes("agm_test_secret_tok"), "my_usage must never leak token");

    // 4. usage_reporter_status (shows V2.1 filter & quota fields, never leaks token or email!)
    const statusRes = await rpc.request("tools/call", {
      name: "usage_reporter_status",
      arguments: {},
    });
    const statusText = statusRes.result.content[0].text;
    assert.ok(!statusText.includes("agm_test_secret_tok"), "API token must never appear in status output");
    assert.ok(!statusText.includes(carpoolEmail), "Email plaintext must never appear in status output");
    const statusObj = JSON.parse(statusText);
    assert.equal(statusObj.running, true);
    assert.equal(statusObj.client_version, "2.1.0");
    assert.equal(statusObj.token_configured, true);
    assert.equal(statusObj.client_type, "mcp-node");
    assert.equal(statusObj.account_filter_enabled, true);
    assert.equal(statusObj.account_status, "matched");
    assert.deepEqual(statusObj.account_modes, { desktop: "carpool", cli: "carpool" });
    assert.equal(statusObj.records_skipped_other_account, 1);
    assert.ok(statusObj.official_quota_sync);
    assert.equal(statusObj.official_quota_sync.enabled, false);

    // 5. usage_report_now (dry_run=true with from_beginning=true)
    const dryRes = await rpc.request("tools/call", {
      name: "usage_report_now",
      arguments: { dry_run: true, from_beginning: true },
    });
    const dryObj = JSON.parse(dryRes.result.content[0].text);
    assert.equal(dryObj.ok, true);
    assert.equal(dryObj.dry_run, true);
    assert.equal(dryObj.raw_records_parsed, 1);
    assert.equal(dryObj.records_skipped_other_account, 1);

    // Verify backend received client-config, account-state, and report with modes
    assert.ok(mock.received.clientConfigCalls >= 1);
    assert.ok(mock.received.accountStates.length >= 2);
    assert.ok(mock.received.myUsageCalls >= 1);
    assert.ok(mock.received.reports.length >= 1);
    assert.equal(mock.received.reports[0].client_type, "mcp-node");
    assert.equal(mock.received.reports[0].desktop_mode, "carpool");
    assert.equal(mock.received.reports[0].cli_mode, "carpool");
    assert.equal(mock.received.reports[0].account_status, "matched");

    // Verify persisted state.json contains zero plaintext email
    const stateRaw = fs.readFileSync(stateFile, "utf8");
    assert.equal(stateRaw.includes(carpoolEmail), false);
    assert.equal(stateRaw.includes("@"), false);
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
