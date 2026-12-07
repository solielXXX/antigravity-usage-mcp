import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_GITHUB_SPEC,
  MCP_SERVER_KEY,
  buildMcpServerEntry,
  isNpxCachePath,
  setupMcpConfig,
  uninstallMcpConfig,
} from "../src/setup.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, "..", "bin", "antigravity-usage-mcp.js");

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agm-setup-test-"));
}

function runCli(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN_PATH, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

function startMockUsageServer(validToken = "agm_valid_demo_token") {
  const calls = [];
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || "").split("?")[0];
    const token = req.headers["x-api-token"];
    calls.push({ method: req.method, url: req.url, token });

    if (req.method === "GET" && urlPath === "/api/my-usage") {
      if (token !== validToken) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "无效的 X-API-Token" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          member: { id: 7, seat_code: "车位2", status: "active", expires_at: "2027-03-01" },
          group: {
            id: 2,
            name: "测试家庭组",
            share_slug: "demo-share-slug",
            share_path: "/share/demo-share-slug",
            share_url: "https://your-server.example.com/share/demo-share-slug",
          },
          windows: {
            rolling_5h: { my_equivalent_points: 123.4, share_pct: 18.5 },
            today: { my_equivalent_points: 200.0, share_pct: 21.0 },
            rolling_7d: { my_equivalent_points: 880.5, share_pct: 20.2 },
          },
          overage: { is_overage: false, reasons: [] },
        })
      );
      return;
    }

    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ detail: "not found" }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        calls,
      });
    });
  });
}

test("setup creates a brand-new mcp_config.json and parent directories in local mode", async () => {
  const tmpDir = makeTempDir();
  try {
    const configPath = path.join(tmpDir, "nested", ".gemini", "config", "mcp_config.json");
    const result = await setupMcpConfig({
      serverUrl: "https://your-server.example.com/",
      token: "agm_demo_token_123",
      interval: 180,
      configPath,
      mode: "local",
      skipVerify: true,
      binScriptPath: BIN_PATH,
    });

    assert.equal(result.ok, true);
    assert.equal(result.created, true);
    assert.equal(result.backupPath, null);
    assert.equal(result.mode, "local");
    assert.equal(result.autoSwitchedToNpx, false);
    assert.equal(fs.existsSync(configPath), true);

    const written = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const entry = written.mcpServers[MCP_SERVER_KEY];
    assert.ok(entry);
    assert.equal(entry.disabled, false);
    assert.equal(entry.command, process.execPath);
    assert.deepEqual(entry.args, [BIN_PATH]);
    assert.deepEqual(entry.env, {
      USAGE_SERVER_URL: "https://your-server.example.com",
      USAGE_API_TOKEN: "agm_demo_token_123",
      USAGE_POLL_INTERVAL: "180",
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("setup backs up existing mcp_config.json and preserves other mcpServers and top-level keys", async () => {
  const tmpDir = makeTempDir();
  try {
    const configPath = path.join(tmpDir, "mcp_config.json");
    const original = {
      schemaVersion: 2,
      customSetting: { keepMe: true },
      mcpServers: {
        "existing-tool": {
          command: "node",
          args: ["existing.js"],
          env: { FOO: "bar" },
        },
        [MCP_SERVER_KEY]: {
          command: "old-cmd",
          args: [],
        },
      },
    };
    const originalText = JSON.stringify(original, null, 2) + "\n";
    fs.writeFileSync(configPath, originalText, "utf8");

    const result = await setupMcpConfig({
      serverUrl: "https://your-server.example.com",
      token: "agm_new_token",
      interval: 300,
      configPath,
      mode: "local",
      skipVerify: true,
      binScriptPath: BIN_PATH,
    });

    assert.equal(result.created, false);
    assert.ok(result.backupPath);
    assert.equal(path.dirname(result.backupPath), tmpDir);
    assert.match(path.basename(result.backupPath), /^mcp_config\.json\.bak\./);
    assert.equal(fs.readFileSync(result.backupPath, "utf8"), originalText);

    const updated = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(updated.schemaVersion, 2);
    assert.deepEqual(updated.customSetting, { keepMe: true });
    assert.deepEqual(updated.mcpServers["existing-tool"], original.mcpServers["existing-tool"]);
    assert.equal(updated.mcpServers[MCP_SERVER_KEY].disabled, false);
    assert.equal(updated.mcpServers[MCP_SERVER_KEY].env.USAGE_API_TOKEN, "agm_new_token");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("detects _npx cache paths on POSIX and Windows and auto-switches local mode to npx GitHub spec", () => {
  const posixNpxPath =
    "/tmp/npm-cache/_npx/98ab12cd/node_modules/antigravity-usage-mcp/bin/antigravity-usage-mcp.js";
  const winNpxPath =
    "C:\\Users\\demo\\AppData\\Local\\npm-cache\\_npx\\98ab12cd\\node_modules\\antigravity-usage-mcp\\bin\\antigravity-usage-mcp.js";
  const globalPath =
    "/usr/local/lib/node_modules/antigravity-usage-mcp/bin/antigravity-usage-mcp.js";

  assert.equal(isNpxCachePath(posixNpxPath), true);
  assert.equal(isNpxCachePath(winNpxPath), true);
  assert.equal(isNpxCachePath(globalPath), false);

  const posixBuilt = buildMcpServerEntry({
    serverUrl: "https://your-server.example.com",
    token: "agm_demo_token",
    mode: "local",
    binScriptPath: posixNpxPath,
  });
  assert.equal(posixBuilt.autoSwitchedToNpx, true);
  assert.equal(posixBuilt.effectiveMode, "npx");
  assert.equal(posixBuilt.entry.disabled, false);
  assert.equal(posixBuilt.entry.command, "npx");
  assert.deepEqual(posixBuilt.entry.args, ["-y", DEFAULT_GITHUB_SPEC]);

  const winBuilt = buildMcpServerEntry({
    serverUrl: "https://your-server.example.com",
    token: "agm_demo_token",
    mode: "local",
    binScriptPath: winNpxPath,
  });
  assert.equal(winBuilt.autoSwitchedToNpx, true);
  assert.equal(winBuilt.effectiveMode, "npx");
  assert.equal(winBuilt.entry.command, "npx");
  assert.deepEqual(winBuilt.entry.args, ["-y", DEFAULT_GITHUB_SPEC]);

  const explicitNpx = buildMcpServerEntry({
    serverUrl: "https://your-server.example.com",
    token: "agm_demo_token",
    mode: "npx",
    binScriptPath: globalPath,
  });
  assert.equal(explicitNpx.autoSwitchedToNpx, false);
  assert.equal(explicitNpx.effectiveMode, "npx");
  assert.equal(explicitNpx.entry.command, "npx");
  assert.deepEqual(explicitNpx.entry.args, ["-y", DEFAULT_GITHUB_SPEC]);
});

test("CLI setup calls GET /api/my-usage for connectivity check and prints summary without leaking token", async () => {
  const tmpDir = makeTempDir();
  const mock = await startMockUsageServer("agm_valid_demo_token");
  try {
    const configPath = path.join(tmpDir, "mcp_config.json");
    const okRes = await runCli([
      "setup",
      "--server",
      mock.url,
      "--token",
      "agm_valid_demo_token",
      "--interval",
      "240",
      "--config-path",
      configPath,
    ]);

    assert.equal(okRes.code, 0, `stderr was: ${okRes.stderr}`);
    assert.equal(mock.calls.length, 1);
    assert.equal(mock.calls[0].method, "GET");
    assert.ok(mock.calls[0].url.startsWith("/api/my-usage"));
    assert.equal(mock.calls[0].token, "agm_valid_demo_token");

    assert.ok(okRes.stdout.includes(configPath));
    assert.ok(okRes.stdout.includes("测试家庭组"));
    assert.ok(okRes.stdout.includes("车位2"));
    assert.ok(okRes.stdout.includes("123.4 pt"));
    assert.ok(okRes.stdout.includes("/share/demo-share-slug"));
    assert.ok(okRes.stdout.includes("my_usage"));
    assert.ok(!okRes.stdout.includes("agm_valid_demo_token"), "CLI stdout must not echo raw token");

    const written = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(written.mcpServers[MCP_SERVER_KEY].env.USAGE_POLL_INTERVAL, "240");

    // Failed token verification still writes config & creates backup, prints error, exits non-zero
    const badRes = await runCli([
      "setup",
      "--server",
      mock.url,
      "--token",
      "agm_wrong_token",
      "--config-path",
      configPath,
    ]);
    assert.equal(badRes.code, 1);
    assert.ok(badRes.stdout.includes("401"));
    assert.ok(badRes.stdout.includes(".bak."));
  } finally {
    mock.server.closeAllConnections?.();
    await new Promise((r) => mock.server.close(r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("uninstall removes only antigravity-usage-monitor, creates backup, and preserves other MCPs", async () => {
  const tmpDir = makeTempDir();
  try {
    const configPath = path.join(tmpDir, "mcp_config.json");
    const initial = {
      topField: "keep",
      mcpServers: {
        "keep-server-a": { command: "npx", args: ["-y", "example-a"] },
        [MCP_SERVER_KEY]: {
          disabled: false,
          command: process.execPath,
          args: [BIN_PATH],
          env: { USAGE_SERVER_URL: "https://your-server.example.com", USAGE_API_TOKEN: "agm_demo" },
        },
        "keep-server-b": { command: "python3", args: ["b.py"] },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(initial, null, 2) + "\n", "utf8");

    const res = await runCli(["uninstall", "--config-path", configPath]);
    assert.equal(res.code, 0, `stderr was: ${res.stderr}`);
    assert.ok(res.stdout.includes(configPath));
    assert.ok(res.stdout.includes(".bak."));

    const after = JSON.parse(fs.readFileSync(configPath, "utf8"));
    assert.equal(after.topField, "keep");
    assert.equal(MCP_SERVER_KEY in after.mcpServers, false);
    assert.deepEqual(Object.keys(after.mcpServers).sort(), ["keep-server-a", "keep-server-b"]);

    const files = fs.readdirSync(tmpDir);
    const backups = files.filter((f) => f.startsWith("mcp_config.json.bak."));
    assert.equal(backups.length, 1);

    // Running uninstall a second time is safe and does not create another backup
    const second = uninstallMcpConfig({ configPath });
    assert.equal(second.ok, true);
    assert.equal(second.removed, false);
    assert.equal(second.reason, "entry_not_found");
    assert.equal(second.backupPath, null);

    // Running uninstall on a missing file is also safe
    const missing = uninstallMcpConfig({ configPath: path.join(tmpDir, "missing.json") });
    assert.equal(missing.ok, true);
    assert.equal(missing.removed, false);
    assert.equal(missing.reason, "file_not_found");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI --help, -h, --version, -v, and subcommand help output clearly", async () => {
  const helpRes = await runCli(["--help"]);
  assert.equal(helpRes.code, 0);
  assert.ok(helpRes.stdout.includes("setup"));
  assert.ok(helpRes.stdout.includes("uninstall"));
  assert.ok(helpRes.stdout.includes("--version"));
  assert.ok(helpRes.stdout.includes("mcp_config.json"));

  const shortHelpRes = await runCli(["-h"]);
  assert.equal(shortHelpRes.code, 0);
  assert.equal(shortHelpRes.stdout, helpRes.stdout);

  const setupHelpRes = await runCli(["setup", "--help"]);
  assert.equal(setupHelpRes.code, 0);
  assert.ok(setupHelpRes.stdout.includes("--server"));
  assert.ok(setupHelpRes.stdout.includes("--token"));
  assert.ok(setupHelpRes.stdout.includes("--skip-verify"));

  const uninstallHelpRes = await runCli(["uninstall", "-h"]);
  assert.equal(uninstallHelpRes.code, 0);
  assert.ok(uninstallHelpRes.stdout.includes("--config-path"));

  const verRes = await runCli(["--version"]);
  assert.equal(verRes.code, 0);
  assert.match(verRes.stdout.trim(), /^antigravity-usage-mcp v\d+\.\d+\.\d+$/);

  const shortVerRes = await runCli(["-v"]);
  assert.equal(shortVerRes.code, 0);
  assert.equal(shortVerRes.stdout, verRes.stdout);

  // Missing required setup arguments exits cleanly with code 1
  const missingArgs = await runCli(["setup", "--skip-verify"]);
  assert.equal(missingArgs.code, 1);
  assert.ok(missingArgs.stderr.includes("--server"));
});
