/**
 * Interactive-free one-command installer & uninstaller for Antigravity Usage Monitor (V2.2).
 *
 * Default V2.2 `setup` flow (cross-platform: macOS / Windows / Linux):
 *   1. Installs official Antigravity 2.0 plugin directory:
 *      `~/.gemini/config/plugins/antigravity-usage-monitor/`
 *      containing `plugin.json`, `assets/logo.svg`, and `mcp_config.json`.
 *   2. Deduplicates legacy `~/.gemini/config/mcp_config.json` entry if present
 *      (backs up first, removes only `antigravity-usage-monitor`, keeps all other MCPs).
 *   3. Configures Antigravity CLI native bottom `statusLine` in
 *      `~/.gemini/antigravity-cli/settings.json` (backs up first, respects existing custom
 *      statusLine unless `--force-statusline` is set, skippable via `--no-statusline`).
 *   4. Verifies connectivity via `GET /api/my-usage` and seeds
 *      `~/.antigravity-usage-monitor/status-cache.json` so CLI statusLine works immediately.
 *
 * Backward-compatible legacy mode (`--legacy-mcp-only` or explicit `--config-path <path>`):
 *   Writes only the single `mcp_config.json` file (preserving all other MCP entries).
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLIENT_VERSION } from "./reporter.js";
import { expandHome } from "./scanner.js";
import { QUOTA_SHARE_HINT, fmtQuotaPct, fmtShare, pickMyQuotaShare } from "./display-format.js";
import {
  buildCachePatchFromMyUsage,
  getDefaultStatusCachePath,
  writeStatusCache,
} from "./status-cache.js";

export const MCP_SERVER_KEY = "antigravity-usage-monitor";
// Keep plugin-scoped server key concise ("u") so Antigravity's `mcp_<plugin>_<server>_`
// prefix stays within 32 chars (leaving 32 chars for tool names) and passes `agy plugin validate --strict` with 0 warnings.
export const PLUGIN_MCP_SERVER_KEY = "u";
export const PLUGIN_NAME = "antigravity-usage-monitor";
export const PLUGIN_DISPLAY_NAME = "Usage Monitor";
export const PLUGIN_SCHEMA_URL = "https://antigravity.google/schemas/v1/plugin.json";
export const DEFAULT_GITHUB_REPO = "solielXXX/antigravity-usage-mcp";
export const DEFAULT_GITHUB_SPEC = `github:${DEFAULT_GITHUB_REPO}`;
export const DEFAULT_POLL_INTERVAL = 300;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BIN_SCRIPT_PATH = path.resolve(__dirname, "..", "bin", "antigravity-usage-mcp.js");
export const DEFAULT_LOGO_ASSET_PATH = path.resolve(__dirname, "..", "assets", "logo.svg");

export function getDefaultMcpConfigPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "config", "mcp_config.json");
}

export function getDefaultPluginDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "config", "plugins", PLUGIN_NAME);
}

/**
 * Server address and token of the installed plugin, read from the config `setup` wrote,
 * so commands run by hand in a terminal (e.g. --backfill) need no extra flags.
 * Returns {} when nothing is installed.
 */
export function readInstalledEnv(homeDir = os.homedir()) {
  const candidates = [
    [path.join(getDefaultPluginDir(homeDir), "mcp_config.json"), [PLUGIN_MCP_SERVER_KEY, MCP_SERVER_KEY]],
    [getDefaultMcpConfigPath(homeDir), [MCP_SERVER_KEY]],
  ];
  for (const [file, keys] of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    for (const key of keys) {
      const env = parsed?.mcpServers?.[key]?.env;
      if (env && typeof env === "object" && env.USAGE_API_TOKEN) return { ...env };
    }
  }
  return {};
}

export function getDefaultCliSettingsPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "antigravity-cli", "settings.json");
}

/**
 * Detect whether a script path lives inside npm/npx's temporary `_npx` cache directory.
 * Works across POSIX (`/`) and Windows (`\`) paths.
 */
export function isNpxCachePath(scriptPath) {
  if (!scriptPath) return false;
  const raw = String(scriptPath);
  return /(?:^|[\\/])_npx(?:[\\/]|$)/i.test(raw);
}

export function normalizeServerUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new Error("缺少服务端地址，请通过 --server <URL> 指定（例如 https://your-server.example.com）");
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`无效的服务端地址：${trimmed}（必须为完整的 http:// 或 https:// 地址）`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`服务端地址协议不受支持：${parsed.protocol}（仅支持 http:// 或 https://）`);
  }
  return trimmed;
}

export function normalizePollInterval(rawInterval) {
  if (rawInterval === undefined || rawInterval === null || String(rawInterval).trim() === "") {
    return DEFAULT_POLL_INTERVAL;
  }
  const str = String(rawInterval).trim();
  if (!/^\d+$/.test(str)) {
    throw new Error(`无效的上报间隔 --interval：${str}（必须为不小于 5 的整数秒）`);
  }
  const num = parseInt(str, 10);
  if (!Number.isFinite(num) || num < 5) {
    throw new Error(`上报间隔 --interval 不能小于 5 秒（当前：${str}）`);
  }
  return num;
}

export function resolveBinScriptPath(binScriptPath = DEFAULT_BIN_SCRIPT_PATH) {
  const rawPath = String(binScriptPath || DEFAULT_BIN_SCRIPT_PATH);
  // Preserve explicit Windows-style synthetic paths in cross-platform unit tests without mangling.
  const isWinSyntheticOnPosix = process.platform !== "win32" && /^[A-Za-z]:\\/.test(rawPath);
  const absPath = isWinSyntheticOnPosix ? rawPath : path.resolve(expandHome(rawPath));

  let realPath = absPath;
  if (!isWinSyntheticOnPosix) {
    try {
      const stat = fs.lstatSync(absPath);
      if (stat.isSymbolicLink()) {
        realPath = fs.realpathSync(absPath);
      }
    } catch {
      // Path may not exist on disk (e.g. synthetic test path); keep resolved path.
    }
  }

  return {
    resolvedPath: realPath,
    inNpxCache: isNpxCachePath(rawPath) || isNpxCachePath(absPath) || isNpxCachePath(realPath),
  };
}

export function buildMcpServerEntry({
  serverUrl,
  token,
  interval = DEFAULT_POLL_INTERVAL,
  mode = "local",
  execPath = process.execPath,
  binScriptPath = DEFAULT_BIN_SCRIPT_PATH,
  githubSpec = DEFAULT_GITHUB_SPEC,
} = {}) {
  const normalizedServerUrl = normalizeServerUrl(serverUrl);
  const normalizedToken = String(token || "").trim();
  if (!normalizedToken) {
    throw new Error("缺少买家专属 Token，请通过 --token <TOKEN> 指定（例如 agm_your_token）");
  }
  const normalizedInterval = normalizePollInterval(interval);

  const requestedMode = String(mode || "local").trim().toLowerCase();
  if (requestedMode !== "local" && requestedMode !== "npx") {
    throw new Error(`不支持的 --mode 参数：${mode}（仅支持 local 或 npx）`);
  }

  const { resolvedPath, inNpxCache } = resolveBinScriptPath(binScriptPath);
  const autoSwitchedToNpx = requestedMode === "local" && inNpxCache;
  const effectiveMode = requestedMode === "npx" || autoSwitchedToNpx ? "npx" : "local";

  const env = {
    USAGE_SERVER_URL: normalizedServerUrl,
    USAGE_API_TOKEN: normalizedToken,
    USAGE_POLL_INTERVAL: String(normalizedInterval),
  };

  const entry =
    effectiveMode === "npx"
      ? {
          disabled: false,
          command: "npx",
          args: ["-y", githubSpec],
          env,
        }
      : {
          disabled: false,
          command: execPath,
          args: [resolvedPath],
          env,
        };

  return {
    entry,
    effectiveMode,
    requestedMode,
    autoSwitchedToNpx,
    resolvedBinScriptPath: resolvedPath,
    execPath,
    githubSpec,
    serverUrl: normalizedServerUrl,
    token: normalizedToken,
    interval: normalizedInterval,
  };
}

export function buildPluginManifest({
  version = CLIENT_VERSION,
  repository = `https://github.com/${DEFAULT_GITHUB_REPO}`,
} = {}) {
  return {
    $schema: PLUGIN_SCHEMA_URL,
    name: PLUGIN_NAME,
    displayName: PLUGIN_DISPLAY_NAME,
    version,
    description:
      "Transparent Antigravity quota dashboard (sidebar & full-page), dual-surface carpool account filter, and official pool monitor.",
    logo: "assets/logo.svg",
    suggestedPrompts: [
      "打开额度监控常驻面板，查看本车官方池子水位和我的占比",
      "帮我查一下近 5 小时、今日和近 7 天的额度消耗",
      "检查本地采集器运行状态和双端账号过滤模式",
    ],
    license: "MIT",
    repository,
  };
}

function quoteCommandArg(arg) {
  const s = String(arg || "").replace(/"/g, '\\"');
  return `"${s}"`;
}

export function buildStatusLineCommand({
  effectiveMode = "local",
  execPath = process.execPath,
  resolvedBinScriptPath = DEFAULT_BIN_SCRIPT_PATH,
  githubSpec = DEFAULT_GITHUB_SPEC,
} = {}) {
  if (effectiveMode === "npx") {
    return `npx -y ${githubSpec} statusline`;
  }
  return `${quoteCommandArg(execPath)} ${quoteCommandArg(resolvedBinScriptPath)} statusline`;
}

export function isOwnedStatusLineCommand(command) {
  if (typeof command !== "string") return false;
  const lower = command.toLowerCase();
  return (
    (lower.includes("antigravity-usage-mcp") || lower.includes("antigravity-usage-monitor")) &&
    lower.includes("statusline")
  );
}

export function formatBackupTimestamp(now = new Date()) {
  return now.toISOString().replace(/[-:]/g, "").replace(/\./g, "");
}

export function backupFileIfExists(filePath, now = new Date()) {
  if (!fs.existsSync(filePath)) return null;
  const stamp = formatBackupTimestamp(now);
  let candidate = `${filePath}.bak.${stamp}`;
  let suffix = 1;
  while (fs.existsSync(candidate)) {
    candidate = `${filePath}.bak.${stamp}.${suffix}`;
    suffix += 1;
  }
  fs.copyFileSync(filePath, candidate);
  return candidate;
}

function readJsonConfigObject(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  if (!raw.trim()) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`现有配置文件不是合法的 JSON（${filePath}）：${err?.message || err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`现有配置文件根节点必须是 JSON 对象（${filePath}）`);
  }
  return parsed;
}

function writeJsonAtomically(filePath, obj) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const content = JSON.stringify(obj, null, 2) + "\n";
  try {
    fs.writeFileSync(tmpPath, content, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function removeEntryFromMcpConfigFile(targetConfigPath, now = new Date()) {
  if (!fs.existsSync(targetConfigPath)) {
    return {
      ok: true,
      removed: false,
      reason: "file_not_found",
      configPath: targetConfigPath,
      backupPath: null,
      remainingServers: [],
    };
  }

  const existingConfig = readJsonConfigObject(targetConfigPath);
  if (
    !existingConfig.mcpServers ||
    typeof existingConfig.mcpServers !== "object" ||
    Array.isArray(existingConfig.mcpServers) ||
    !Object.prototype.hasOwnProperty.call(existingConfig.mcpServers, MCP_SERVER_KEY)
  ) {
    const remaining =
      existingConfig.mcpServers &&
      typeof existingConfig.mcpServers === "object" &&
      !Array.isArray(existingConfig.mcpServers)
        ? Object.keys(existingConfig.mcpServers)
        : [];
    return {
      ok: true,
      removed: false,
      reason: "entry_not_found",
      configPath: targetConfigPath,
      backupPath: null,
      remainingServers: remaining,
    };
  }

  const backupPath = backupFileIfExists(targetConfigPath, now);
  const nextServers = { ...existingConfig.mcpServers };
  delete nextServers[MCP_SERVER_KEY];

  const updatedConfig = {
    ...existingConfig,
    mcpServers: nextServers,
  };
  writeJsonAtomically(targetConfigPath, updatedConfig);

  return {
    ok: true,
    removed: true,
    reason: "removed",
    configPath: targetConfigPath,
    backupPath,
    remainingServers: Object.keys(nextServers),
  };
}

function configureCliStatusLine({
  cliSettingsPath,
  command,
  forceStatusLine = false,
  now = new Date(),
}) {
  const existedBefore = fs.existsSync(cliSettingsPath);
  let existing = {};
  if (existedBefore) {
    existing = readJsonConfigObject(cliSettingsPath);
  }

  const prevStatusLine = existing.statusLine;
  const hasExistingCustom =
    prevStatusLine &&
    typeof prevStatusLine === "object" &&
    !Array.isArray(prevStatusLine) &&
    typeof prevStatusLine.command === "string" &&
    prevStatusLine.command.trim() !== "" &&
    !isOwnedStatusLineCommand(prevStatusLine.command);

  if (hasExistingCustom && !forceStatusLine) {
    return {
      configured: false,
      skipped: true,
      reason: "existing_custom_statusline",
      settingsPath: cliSettingsPath,
      backupPath: null,
      existingCommand: prevStatusLine.command,
      command,
    };
  }

  const backupPath = existedBefore ? backupFileIfExists(cliSettingsPath, now) : null;
  const updated = {
    ...existing,
    statusLine: {
      type: "command",
      command,
      stack_with_default: true,
      enabled: true,
    },
  };
  writeJsonAtomically(cliSettingsPath, updated);

  return {
    configured: true,
    skipped: false,
    reason: hasExistingCustom ? "overwritten_with_force" : existedBefore ? "updated" : "created",
    settingsPath: cliSettingsPath,
    backupPath,
    command,
  };
}

function removeCliStatusLine({ cliSettingsPath, now = new Date() }) {
  if (!fs.existsSync(cliSettingsPath)) {
    return {
      removed: false,
      reason: "file_not_found",
      settingsPath: cliSettingsPath,
      backupPath: null,
    };
  }

  const existing = readJsonConfigObject(cliSettingsPath);
  const cur = existing.statusLine;
  if (!cur || typeof cur !== "object" || Array.isArray(cur) || !isOwnedStatusLineCommand(cur.command)) {
    return {
      removed: false,
      reason: cur ? "not_owned" : "not_configured",
      settingsPath: cliSettingsPath,
      backupPath: null,
    };
  }

  const backupPath = backupFileIfExists(cliSettingsPath, now);
  const updated = { ...existing };
  delete updated.statusLine;
  writeJsonAtomically(cliSettingsPath, updated);

  return {
    removed: true,
    reason: "removed",
    settingsPath: cliSettingsPath,
    backupPath,
  };
}

export async function verifyUsageConnection({
  serverUrl,
  token,
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch,
}) {
  const tzOffset = -new Date().getTimezoneOffset();
  const url = `${serverUrl}/api/my-usage?tz_offset_minutes=${tzOffset}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        "X-API-Token": token,
      },
      signal: controller.signal,
    });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const detail = data?.detail || data?.message || `HTTP ${res.status}`;
      return {
        ok: false,
        status: res.status,
        error: `服务端返回 ${res.status}: ${detail}`,
        body: data,
      };
    }
    return {
      ok: true,
      status: res.status,
      data,
    };
  } catch (err) {
    const reason =
      err?.name === "AbortError"
        ? `连接超时（>${Math.round(timeoutMs / 1000)} 秒）`
        : err?.message || String(err);
    return {
      ok: false,
      status: null,
      error: `无法连接到服务端：${reason}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function setupMcpConfig({
  serverUrl,
  token,
  interval = DEFAULT_POLL_INTERVAL,
  configPath,
  pluginDir,
  cliSettingsPath,
  statusCacheFile,
  homeDir = os.homedir(),
  legacyMcpOnly = false,
  noStatusLine = false,
  forceStatusLine = false,
  mode = "local",
  skipVerify = false,
  execPath = process.execPath,
  binScriptPath = DEFAULT_BIN_SCRIPT_PATH,
  logoAssetPath = DEFAULT_LOGO_ASSET_PATH,
  githubSpec = DEFAULT_GITHUB_SPEC,
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch,
  now = new Date(),
} = {}) {
  const built = buildMcpServerEntry({
    serverUrl,
    token,
    interval,
    mode,
    execPath,
    binScriptPath,
    githubSpec,
  });

  // Preserve backward compatibility: explicit `configPath` (without `pluginDir`) or `legacyMcpOnly`
  // writes only that single mcp_config.json without touching plugin dir or CLI settings.
  const useLegacyOnly = Boolean(legacyMcpOnly || (configPath && !pluginDir));

  if (useLegacyOnly) {
    const targetConfigPath = path.resolve(expandHome(configPath || getDefaultMcpConfigPath(homeDir)));
    const existedBefore = fs.existsSync(targetConfigPath);

    let existingConfig = {};
    if (existedBefore) {
      existingConfig = readJsonConfigObject(targetConfigPath);
      if (
        existingConfig.mcpServers !== undefined &&
        (existingConfig.mcpServers === null ||
          typeof existingConfig.mcpServers !== "object" ||
          Array.isArray(existingConfig.mcpServers))
      ) {
        throw new Error(`配置文件中的 mcpServers 字段不是 JSON 对象（${targetConfigPath}）`);
      }
    }

    const backupPath = existedBefore ? backupFileIfExists(targetConfigPath, now) : null;

    const updatedConfig = {
      ...existingConfig,
      mcpServers: {
        ...(existingConfig.mcpServers || {}),
        [MCP_SERVER_KEY]: built.entry,
      },
    };

    writeJsonAtomically(targetConfigPath, updatedConfig);

    let verification = null;
    let statusCacheSeeded = false;
    if (!skipVerify) {
      verification = await verifyUsageConnection({
        serverUrl: built.serverUrl,
        token: built.token,
        timeoutMs,
        fetchImpl,
      });
      if (verification?.ok && statusCacheFile) {
        try {
          writeStatusCache(
            path.resolve(expandHome(statusCacheFile)),
            buildCachePatchFromMyUsage(verification.data),
            now
          );
          statusCacheSeeded = true;
        } catch {
          // ignore cache seed error
        }
      }
    }

    return {
      ok: true,
      installMode: "legacy_mcp_only",
      configPath: targetConfigPath,
      backupPath,
      created: !existedBefore,
      mode: built.effectiveMode,
      requestedMode: built.requestedMode,
      autoSwitchedToNpx: built.autoSwitchedToNpx,
      serverKey: MCP_SERVER_KEY,
      serverUrl: built.serverUrl,
      interval: built.interval,
      entry: built.entry,
      skipVerify: Boolean(skipVerify),
      verification,
      statusCacheSeeded,
    };
  }

  // V2.2 Full Native Install: Official Antigravity Plugin + Legacy Dedup + CLI statusLine + Status Cache
  const targetPluginDir = path.resolve(expandHome(pluginDir || getDefaultPluginDir(homeDir)));
  const pluginManifestPath = path.join(targetPluginDir, "plugin.json");
  const pluginMcpConfigPath = path.join(targetPluginDir, "mcp_config.json");
  const pluginLogoTargetPath = path.join(targetPluginDir, "assets", "logo.svg");

  const pluginExistedBefore = fs.existsSync(pluginMcpConfigPath);
  const backupPath = pluginExistedBefore ? backupFileIfExists(pluginMcpConfigPath, now) : null;

  fs.mkdirSync(path.join(targetPluginDir, "assets"), { recursive: true });

  // 1. Write plugin.json
  const manifest = buildPluginManifest({
    version: CLIENT_VERSION,
    repository: `https://github.com/${DEFAULT_GITHUB_REPO}`,
  });
  writeJsonAtomically(pluginManifestPath, manifest);

  // 2. Copy assets/logo.svg
  if (logoAssetPath && fs.existsSync(logoAssetPath)) {
    fs.copyFileSync(logoAssetPath, pluginLogoTargetPath);
  }

  // 3. Write plugin root mcp_config.json (preserve any extra servers inside plugin if present)
  let existingPluginMcp = {};
  if (pluginExistedBefore) {
    existingPluginMcp = readJsonConfigObject(pluginMcpConfigPath);
  }
  const pluginMcpEntry = {
    command: built.entry.command,
    args: built.entry.args,
    env: built.entry.env,
  };
  const updatedPluginMcp = {
    ...existingPluginMcp,
    mcpServers: {
      ...(existingPluginMcp.mcpServers &&
      typeof existingPluginMcp.mcpServers === "object" &&
      !Array.isArray(existingPluginMcp.mcpServers)
        ? existingPluginMcp.mcpServers
        : {}),
      [PLUGIN_MCP_SERVER_KEY]: pluginMcpEntry,
    },
  };
  // Clean up any redundant old long server key inside the plugin's own mcp_config.json
  if (
    PLUGIN_MCP_SERVER_KEY !== MCP_SERVER_KEY &&
    Object.prototype.hasOwnProperty.call(updatedPluginMcp.mcpServers, MCP_SERVER_KEY)
  ) {
    delete updatedPluginMcp.mcpServers[MCP_SERVER_KEY];
  }
  writeJsonAtomically(pluginMcpConfigPath, updatedPluginMcp);

  // 4. Deduplicate legacy ~/.gemini/config/mcp_config.json if it has an old antigravity-usage-monitor entry
  const legacyConfigPath = path.resolve(expandHome(configPath || getDefaultMcpConfigPath(homeDir)));
  let legacyDedup = { removed: false, reason: "file_not_found", configPath: legacyConfigPath, backupPath: null };
  if (legacyConfigPath !== pluginMcpConfigPath) {
    legacyDedup = removeEntryFromMcpConfigFile(legacyConfigPath, now);
  }

  // 5. Configure Antigravity CLI native bottom statusLine
  const targetCliSettingsPath = path.resolve(
    expandHome(cliSettingsPath || getDefaultCliSettingsPath(homeDir))
  );
  const statusLineCmd = buildStatusLineCommand({
    effectiveMode: built.effectiveMode,
    execPath: built.execPath,
    resolvedBinScriptPath: built.resolvedBinScriptPath,
    githubSpec: built.githubSpec,
  });
  let statusLineResult;
  if (noStatusLine) {
    statusLineResult = {
      configured: false,
      skipped: true,
      reason: "disabled_by_flag",
      settingsPath: targetCliSettingsPath,
      backupPath: null,
      command: statusLineCmd,
    };
  } else {
    statusLineResult = configureCliStatusLine({
      cliSettingsPath: targetCliSettingsPath,
      command: statusLineCmd,
      forceStatusLine,
      now,
    });
  }

  // 6. Verify connectivity & seed status-cache.json immediately on success
  const targetStatusCachePath = path.resolve(
    expandHome(statusCacheFile || getDefaultStatusCachePath(homeDir))
  );
  let verification = null;
  let statusCacheSeeded = false;
  if (!skipVerify) {
    verification = await verifyUsageConnection({
      serverUrl: built.serverUrl,
      token: built.token,
      timeoutMs,
      fetchImpl,
    });
    if (verification?.ok) {
      try {
        writeStatusCache(
          targetStatusCachePath,
          buildCachePatchFromMyUsage(verification.data),
          now
        );
        statusCacheSeeded = true;
      } catch {
        // Non-fatal: CLI statusline will populate on next MCP sync
      }
    }
  }

  return {
    ok: true,
    installMode: "plugin",
    pluginDir: targetPluginDir,
    pluginManifestPath,
    configPath: pluginMcpConfigPath,
    logoPath: pluginLogoTargetPath,
    backupPath,
    created: !pluginExistedBefore,
    legacyDedup,
    statusLine: statusLineResult,
    statusCachePath: targetStatusCachePath,
    statusCacheSeeded,
    mode: built.effectiveMode,
    requestedMode: built.requestedMode,
    autoSwitchedToNpx: built.autoSwitchedToNpx,
    serverKey: PLUGIN_MCP_SERVER_KEY,
    serverUrl: built.serverUrl,
    interval: built.interval,
    entry: pluginMcpEntry,
    skipVerify: Boolean(skipVerify),
    verification,
  };
}

export function uninstallMcpConfig({
  configPath,
  pluginDir,
  cliSettingsPath,
  homeDir = os.homedir(),
  now = new Date(),
} = {}) {
  // Backward-compatible single-file mode when explicit configPath is passed without pluginDir/cliSettingsPath
  if (configPath && !pluginDir && !cliSettingsPath) {
    const targetConfigPath = path.resolve(expandHome(configPath));
    return removeEntryFromMcpConfigFile(targetConfigPath, now);
  }

  const targetPluginDir = path.resolve(expandHome(pluginDir || getDefaultPluginDir(homeDir)));
  const targetLegacyConfigPath = path.resolve(
    expandHome(configPath || getDefaultMcpConfigPath(homeDir))
  );
  const targetCliSettingsPath = path.resolve(
    expandHome(cliSettingsPath || getDefaultCliSettingsPath(homeDir))
  );

  let pluginRemoved = false;
  if (fs.existsSync(targetPluginDir)) {
    fs.rmSync(targetPluginDir, { recursive: true, force: true });
    pluginRemoved = true;
  }

  const legacyResult = removeEntryFromMcpConfigFile(targetLegacyConfigPath, now);
  const statusLineResult = removeCliStatusLine({
    cliSettingsPath: targetCliSettingsPath,
    now,
  });

  const anythingRemoved = Boolean(pluginRemoved || legacyResult.removed || statusLineResult.removed);

  return {
    ok: true,
    removed: anythingRemoved,
    reason: anythingRemoved ? "removed" : legacyResult.reason,
    pluginDir: targetPluginDir,
    pluginRemoved,
    configPath: targetLegacyConfigPath,
    backupPath: legacyResult.backupPath,
    legacyRemoved: legacyResult.removed,
    remainingServers: legacyResult.remainingServers,
    statusLine: statusLineResult,
  };
}

export function formatSetupOutput(result) {
  const lines = [];
  if (result.installMode === "plugin") {
    lines.push("=== Antigravity 2.0 透明额度监控插件与 CLI 状态栏已安装 ===");
    lines.push(`插件安装目录：${result.pluginDir}`);
    lines.push(`插件 MCP 配置：${result.configPath}`);
    lines.push(`旧配置备份：${result.backupPath ? result.backupPath : "无（首次安装）"}`);
    if (result.legacyDedup?.removed) {
      lines.push(
        `防重复启动：已自动备份并移除旧版 ~/.gemini/config/mcp_config.json 中的重复条目（备份：${result.legacyDedup.backupPath}）`
      );
    }
    if (result.statusLine?.configured) {
      lines.push(`CLI 底部状态栏：✓ 已写入 ${result.statusLine.settingsPath}`);
      if (result.statusLine.backupPath) {
        lines.push(`CLI 配置备份：${result.statusLine.backupPath}`);
      }
    } else if (result.statusLine?.reason === "existing_custom_statusline") {
      lines.push(
        `CLI 底部状态栏：已保留你原有的自定义 statusLine（${result.statusLine.existingCommand}）；如需替换请追加 --force-statusline`
      );
    } else if (result.statusLine?.reason === "disabled_by_flag") {
      lines.push("CLI 底部状态栏：已跳过（--no-statusline）");
    }
  } else {
    lines.push("=== Antigravity 透明额度监控 MCP 配置已写入 ===");
    lines.push(`配置文件路径：${result.configPath}`);
    lines.push(`旧配置备份：${result.backupPath ? result.backupPath : "无（首次创建）"}`);
  }

  if (result.autoSwitchedToNpx) {
    lines.push(
      `启动模式：npx（检测到当前运行在 npx 临时缓存目录 _npx 下，已自动切换为 ${result.entry.args.join(" ")} 防止临时目录清理失效）`
    );
  } else if (result.mode === "npx") {
    lines.push(`启动模式：npx（${result.entry.command} ${result.entry.args.join(" ")}）`);
  } else {
    lines.push(`启动模式：local 本地直连（${result.entry.command} ${result.entry.args[0]}）`);
  }
  lines.push(`上报：每 ${result.interval} 秒自动同步到车队服务端`);
  lines.push("");

  if (result.skipVerify) {
    lines.push("连通性验证：已跳过（--skip-verify）");
  } else if (result.verification?.ok) {
    const data = result.verification.data || {};
    const m = data.member || {};
    const g = data.group || {};
    const w5 = data.windows?.rolling_5h || {};
    const over = data.overage || {};

    lines.push("连通性验证：✓ 连接成功，Token 有效！");
    lines.push(
      `当前车队与车位：${g.name || "家庭组"} · ${m.seat_code || "本车位"}${
        m.expires_at ? `（到期日：${m.expires_at}）` : ""
      }`
    );
    const mine = pickMyQuotaShare(data.quota_share);
    if (mine) {
      const parts = [];
      if (mine.weekly) parts.push(`本周 ${fmtQuotaPct(mine.weekly.my_used_pct)}`);
      if (mine.fiveH) parts.push(`这 5 小时 ${fmtQuotaPct(mine.fiveH.my_used_pct)}`);
      lines.push(
        `你用了${mine.pool === "gemini" ? "" : ` ${mine.label} `}总额度：${parts.join("，")}${
          mine.fair > 0 ? `（每人份额 ${fmtQuotaPct(mine.fair)}）` : ""
        }`
      );
      lines.push(QUOTA_SHARE_HINT);
    } else {
      lines.push(`你的用量：近 5 小时占全车用量 ${fmtShare(w5.share_pct)}`);
    }
    lines.push(`当前状态：${over.is_overage ? `⚠ 用量偏高（${(over.reasons || []).join("；")}）` : "✓ 用量正常"}`);
    if (result.statusCacheSeeded) {
      lines.push(`CLI 状态缓存：✓ 已预热（${result.statusCachePath}），打开 agy CLI 即刻生效`);
    }
  } else {
    lines.push(`连通性验证：✗ 失败 — ${result.verification?.error || "未知错误"}`);
    lines.push("请核对 --server 地址与 --token 是否正确后重新执行 setup 命令覆盖修正。");
  }

  lines.push("");
  if (result.installMode === "plugin") {
    lines.push(
      "下一步：重启 Antigravity 2.0 后，点击右侧栏「+」或左侧栏「Plugins -> Usage Monitor」即可打开常驻「额度监控」面板；使用 agy CLI 时底部会自动常驻显示状态栏；也可以在对话里直接问「帮我查一下我的额度」（调用 my_usage）。"
    );
  } else {
    lines.push(
      "下一步：请重启 Antigravity（IDE / 桌面端 / CLI），在对话中说一句「帮我查一下我的额度（调用 my_usage）」即可随时查看自己和全车消耗。"
    );
  }
  lines.push("（隐私承诺：仅采集本地 JSONL 中的模型名与 Token 数字，绝不读取或上传任何对话正文、思考过程或账号凭证。）");
  return lines.join("\n");
}

export function formatUninstallOutput(result) {
  const lines = [];
  if (result.pluginDir) {
    if (result.removed) {
      lines.push("=== 已安全卸载 Antigravity 透明额度监控插件与相关配置 ===");
      if (result.pluginRemoved) {
        lines.push(`已移除插件目录：${result.pluginDir}`);
      }
      if (result.legacyRemoved) {
        lines.push(`已清理旧 MCP 配置：${result.configPath}（备份：${result.backupPath}，保留其他 MCP：${result.remainingServers.length} 个）`);
      }
      if (result.statusLine?.removed) {
        lines.push(`已移除 CLI 底部状态栏：${result.statusLine.settingsPath}（备份：${result.statusLine.backupPath}）`);
      } else if (result.statusLine?.reason === "not_owned") {
        lines.push(`CLI 底部状态栏属于其他自定义脚本，已完整保留：${result.statusLine.settingsPath}`);
      }
      lines.push("请重启 Antigravity（桌面端 / IDE / CLI）使变更生效。");
    } else {
      lines.push("未检测到已安装的插件目录、旧版 MCP 条目或本插件的 CLI 状态栏配置，未作任何修改。");
    }
    return lines.join("\n");
  }

  if (result.removed) {
    lines.push("=== 已从 Antigravity MCP 配置中卸载 antigravity-usage-monitor ===");
    lines.push(`配置文件路径：${result.configPath}`);
    lines.push(`原配置备份：${result.backupPath}`);
    lines.push(`已保留其他 MCP 条目数：${result.remainingServers.length}`);
    lines.push("请重启 Antigravity（IDE / 桌面端 / CLI）使变更生效。");
  } else if (result.reason === "file_not_found") {
    lines.push(`未找到配置文件（${result.configPath}），无需卸载。`);
  } else {
    lines.push(`配置文件（${result.configPath}）中未包含 ${MCP_SERVER_KEY}，未作任何修改。`);
  }
  return lines.join("\n");
}
