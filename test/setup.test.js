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
  PLUGIN_DISPLAY_NAME,
  PLUGIN_MCP_SERVER_KEY,
  PLUGIN_NAME,
  buildMcpServerEntry,
  isNpxCachePath,
  setupMcpConfig,
  uninstallMcpConfig,
} from "../src/setup.js";
import { readStatusCache } from "../src/status-cache.js";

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
    ], { HOME: tmpDir });

    assert.equal(okRes.code, 0, `stderr was: ${okRes.stderr}`);
    // One connectivity check; after it the install checks the signed-in account and backfills.
    assert.equal(mock.calls.filter((c) => c.url.startsWith("/api/my-usage")).length, 1);
    assert.equal(mock.calls[0].method, "GET");
    assert.ok(mock.calls[0].url.startsWith("/api/my-usage"));
    assert.equal(mock.calls[0].token, "agm_valid_demo_token");

    assert.ok(okRes.stdout.includes(configPath));
    assert.ok(okRes.stdout.includes("测试家庭组"));
    assert.ok(okRes.stdout.includes("车位2"));
    // Old server without quota_share: falls back to "share of the car's usage".
    assert.ok(okRes.stdout.includes("近 5 小时占全车用量 18.5%"), okRes.stdout);
    assert.ok(!/\d 点/.test(okRes.stdout));
    assert.ok(!okRes.stdout.includes("/share/"), "the share board link is not shown");
    assert.ok(!okRes.stdout.includes("127.0.0.1"), "the server address is not shown");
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

test("V2.2 default setup installs official plugin, deduplicates legacy mcp_config, configures CLI statusLine, seeds status-cache, and uninstalls cleanly", async () => {
  const tmpHome = makeTempDir();
  const mock = await startMockUsageServer("agm_valid_demo_token");
  try {
    const legacyMcpPath = path.join(tmpHome, ".gemini", "config", "mcp_config.json");
    fs.mkdirSync(path.dirname(legacyMcpPath), { recursive: true });
    fs.writeFileSync(
      legacyMcpPath,
      JSON.stringify(
        {
          mcpServers: {
            "other-tool": { command: "node", args: ["other.js"] },
            [MCP_SERVER_KEY]: { command: "old-node", args: ["old.js"] },
          },
        },
        null,
        2
      ) + "\n",
      "utf8"
    );

    // Existing CLI settings with another setting that must be preserved
    const cliSettingsPath = path.join(tmpHome, ".gemini", "antigravity-cli", "settings.json");
    fs.mkdirSync(path.dirname(cliSettingsPath), { recursive: true });
    fs.writeFileSync(
      cliSettingsPath,
      JSON.stringify({ theme: "dark", customKeep: 42 }, null, 2) + "\n",
      "utf8"
    );

    // 1. Run default V2.2 setup inside isolated tmpHome (HOME=tmpHome)
    const setupRes = await runCli(
      ["setup", "--server", mock.url, "--token", "agm_valid_demo_token", "--json"],
      { HOME: tmpHome }
    );
    assert.equal(setupRes.code, 0, `stderr=${setupRes.stderr}`);
    const resObj = JSON.parse(setupRes.stdout);
    assert.equal(resObj.ok, true);
    assert.equal(resObj.installMode, "plugin");
    assert.equal(resObj.verification?.ok, true);
    assert.equal(resObj.statusCacheSeeded, true);

    // Verify plugin directory files
    const pluginDir = path.join(tmpHome, ".gemini", "config", "plugins", PLUGIN_NAME);
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, "plugin.json"), "utf8"));
    assert.equal(manifest.$schema, "https://antigravity.google/schemas/v1/plugin.json");
    assert.equal(manifest.name, PLUGIN_NAME);
    assert.equal(manifest.displayName, PLUGIN_DISPLAY_NAME);
    assert.equal(manifest.version, "2.2.0");
    assert.equal(manifest.logo, "assets/logo.svg");
    assert.equal(manifest.license, "MIT");
    assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length === 3);
    assert.equal(fs.existsSync(path.join(pluginDir, "assets", "logo.svg")), true);

    const pluginMcp = JSON.parse(fs.readFileSync(path.join(pluginDir, "mcp_config.json"), "utf8"));
    const serverEntry = pluginMcp.mcpServers[PLUGIN_MCP_SERVER_KEY];
    assert.ok(serverEntry);
    assert.equal(serverEntry.command, process.execPath);
    assert.deepEqual(serverEntry.args, [BIN_PATH]);
    assert.equal(serverEntry.env.USAGE_API_TOKEN, "agm_valid_demo_token");

    // Verify legacy mcp_config.json was backed up & deduplicated while keeping other-tool
    assert.equal(resObj.legacyDedup.removed, true);
    assert.ok(resObj.legacyDedup.backupPath && fs.existsSync(resObj.legacyDedup.backupPath));
    const legacyAfter = JSON.parse(fs.readFileSync(legacyMcpPath, "utf8"));
    assert.equal(MCP_SERVER_KEY in legacyAfter.mcpServers, false);
    assert.deepEqual(Object.keys(legacyAfter.mcpServers), ["other-tool"]);

    // Verify CLI settings.json has statusLine merged and existing keys preserved
    assert.equal(resObj.statusLine.configured, true);
    assert.ok(resObj.statusLine.backupPath && fs.existsSync(resObj.statusLine.backupPath));
    const cliAfter = JSON.parse(fs.readFileSync(cliSettingsPath, "utf8"));
    assert.equal(cliAfter.theme, "dark");
    assert.equal(cliAfter.customKeep, 42);
    assert.equal(cliAfter.statusLine.type, "command");
    assert.equal(cliAfter.statusLine.stack_with_default, true);
    assert.equal(cliAfter.statusLine.enabled, true);
    assert.ok(cliAfter.statusLine.command.includes("statusline"));

    // Verify status-cache.json was seeded without leaking API token
    const cachePath = path.join(tmpHome, ".antigravity-usage-monitor", "status-cache.json");
    assert.equal(fs.existsSync(cachePath), true);
    const cacheRaw = fs.readFileSync(cachePath, "utf8");
    assert.ok(!cacheRaw.includes("agm_valid_demo_token"));
    const cacheObj = readStatusCache(cachePath);
    assert.equal(cacheObj.group_name, "测试家庭组");
    assert.equal(cacheObj.seat_code, "车位2");
    assert.equal(cacheObj.my_points_5h, 123.4);

    // 2. Test custom third-party statusLine preservation (default keeps custom, --force-statusline replaces)
    fs.writeFileSync(
      cliSettingsPath,
      JSON.stringify(
        {
          theme: "dark",
          statusLine: { type: "command", command: "~/.custom/my-statusline.sh", enabled: true },
        },
        null,
        2
      ) + "\n",
      "utf8"
    );
    const keepCustomRes = await setupMcpConfig({
      serverUrl: mock.url,
      token: "agm_valid_demo_token",
      homeDir: tmpHome,
      skipVerify: true,
      binScriptPath: BIN_PATH,
    });
    assert.equal(keepCustomRes.statusLine.configured, false);
    assert.equal(keepCustomRes.statusLine.reason, "existing_custom_statusline");
    assert.equal(
      JSON.parse(fs.readFileSync(cliSettingsPath, "utf8")).statusLine.command,
      "~/.custom/my-statusline.sh"
    );

    const forceRes = await setupMcpConfig({
      serverUrl: mock.url,
      token: "agm_valid_demo_token",
      homeDir: tmpHome,
      forceStatusLine: true,
      skipVerify: true,
      binScriptPath: BIN_PATH,
    });
    assert.equal(forceRes.statusLine.configured, true);
    assert.equal(forceRes.statusLine.reason, "overwritten_with_force");
    assert.ok(
      JSON.parse(fs.readFileSync(cliSettingsPath, "utf8")).statusLine.command.includes("statusline")
    );

    // 3. Test full V2.2 uninstall removes plugin dir & owned statusLine while keeping other settings
    const unRes = await runCli(["uninstall", "--json"], { HOME: tmpHome });
    assert.equal(unRes.code, 0, `stderr=${unRes.stderr}`);
    const unObj = JSON.parse(unRes.stdout);
    assert.equal(unObj.ok, true);
    assert.equal(unObj.pluginRemoved, true);
    assert.equal(unObj.statusLine.removed, true);
    assert.equal(fs.existsSync(pluginDir), false);
    const cliFinal = JSON.parse(fs.readFileSync(cliSettingsPath, "utf8"));
    assert.equal(cliFinal.theme, "dark");
    assert.equal("statusLine" in cliFinal, false);

    // Verify uninstall never removes a third-party custom statusLine
    fs.writeFileSync(
      cliSettingsPath,
      JSON.stringify({ statusLine: { type: "command", command: "/usr/local/bin/other-sl" } }, null, 2),
      "utf8"
    );
    const un2 = uninstallMcpConfig({ homeDir: tmpHome });
    assert.equal(un2.statusLine.removed, false);
    assert.equal(un2.statusLine.reason, "not_owned");
    assert.equal(
      JSON.parse(fs.readFileSync(cliSettingsPath, "utf8")).statusLine.command,
      "/usr/local/bin/other-sl"
    );
  } finally {
    mock.server.closeAllConnections?.();
    await new Promise((r) => mock.server.close(r));
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("V2.2 setup supports --no-statusline, --legacy-mcp-only, and _npx statusLine command", async () => {
  const tmpHome = makeTempDir();
  try {
    const posixNpxPath =
      "/tmp/npm-cache/_npx/abc123/node_modules/antigravity-usage-mcp/bin/antigravity-usage-mcp.js";

    const npxPluginRes = await setupMcpConfig({
      serverUrl: "https://your-server.example.com",
      token: "agm_demo_token",
      homeDir: tmpHome,
      skipVerify: true,
      binScriptPath: posixNpxPath,
    });
    assert.equal(npxPluginRes.mode, "npx");
    assert.equal(npxPluginRes.statusLine.configured, true);
    assert.equal(
      npxPluginRes.statusLine.command,
      `npx -y ${DEFAULT_GITHUB_SPEC} statusline`
    );

    const tmpHome2 = makeTempDir();
    try {
      const noSlRes = await setupMcpConfig({
        serverUrl: "https://your-server.example.com",
        token: "agm_demo_token",
        homeDir: tmpHome2,
        noStatusLine: true,
        skipVerify: true,
        binScriptPath: BIN_PATH,
      });
      assert.equal(noSlRes.installMode, "plugin");
      assert.equal(noSlRes.statusLine.configured, false);
      assert.equal(noSlRes.statusLine.reason, "disabled_by_flag");
      assert.equal(
        fs.existsSync(path.join(tmpHome2, ".gemini", "antigravity-cli", "settings.json")),
        false
      );
    } finally {
      fs.rmSync(tmpHome2, { recursive: true, force: true });
    }

    const tmpHome3 = makeTempDir();
    try {
      const legacyOnlyRes = await setupMcpConfig({
        serverUrl: "https://your-server.example.com",
        token: "agm_demo_token",
        homeDir: tmpHome3,
        legacyMcpOnly: true,
        skipVerify: true,
        binScriptPath: BIN_PATH,
      });
      assert.equal(legacyOnlyRes.installMode, "legacy_mcp_only");
      assert.equal(
        fs.existsSync(path.join(tmpHome3, ".gemini", "config", "mcp_config.json")),
        true
      );
      assert.equal(
        fs.existsSync(path.join(tmpHome3, ".gemini", "config", "plugins", PLUGIN_NAME)),
        false
      );
    } finally {
      fs.rmSync(tmpHome3, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
