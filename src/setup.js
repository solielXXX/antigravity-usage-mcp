/**
 * Interactive-free one-command installer & uninstaller for Antigravity MCP config.
 *
 * Writes or removes `mcpServers["antigravity-usage-monitor"]` in
 * `~/.gemini/config/mcp_config.json` (cross-platform: macOS / Windows / Linux),
 * always backing up any existing config file and preserving all other MCP entries.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expandHome } from "./scanner.js";

export const MCP_SERVER_KEY = "antigravity-usage-monitor";
export const DEFAULT_GITHUB_REPO = "solielXXX/antigravity-usage-mcp";
export const DEFAULT_GITHUB_SPEC = `github:${DEFAULT_GITHUB_REPO}`;
export const DEFAULT_POLL_INTERVAL = 300;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_BIN_SCRIPT_PATH = path.resolve(__dirname, "..", "bin", "antigravity-usage-mcp.js");

export function getDefaultMcpConfigPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "config", "mcp_config.json");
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
    serverUrl: normalizedServerUrl,
    token: normalizedToken,
    interval: normalizedInterval,
  };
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
      error: `无法连接到服务端 ${serverUrl}：${reason}`,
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
  mode = "local",
  skipVerify = false,
  execPath = process.execPath,
  binScriptPath = DEFAULT_BIN_SCRIPT_PATH,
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

  const targetConfigPath = path.resolve(expandHome(configPath || getDefaultMcpConfigPath()));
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
  if (!skipVerify) {
    verification = await verifyUsageConnection({
      serverUrl: built.serverUrl,
      token: built.token,
      timeoutMs,
      fetchImpl,
    });
  }

  return {
    ok: true,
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
  };
}

export function uninstallMcpConfig({ configPath, now = new Date() } = {}) {
  const targetConfigPath = path.resolve(expandHome(configPath || getDefaultMcpConfigPath()));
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

export function formatSetupOutput(result) {
  const lines = [];
  lines.push("=== Antigravity 透明额度监控 MCP 配置已写入 ===");
  lines.push(`配置文件路径：${result.configPath}`);
  lines.push(`旧配置备份：${result.backupPath ? result.backupPath : "无（首次创建）"}`);

  if (result.autoSwitchedToNpx) {
    lines.push(
      `启动模式：npx（检测到当前运行在 npx 临时缓存目录 _npx 下，已自动切换为 ${result.entry.args.join(" ")} 防止临时目录清理失效）`
    );
  } else if (result.mode === "npx") {
    lines.push(`启动模式：npx（${result.entry.command} ${result.entry.args.join(" ")}）`);
  } else {
    lines.push(`启动模式：local 本地直连（${result.entry.command} ${result.entry.args[0]}）`);
  }
  lines.push(`上报服务端：${result.serverUrl}（每 ${result.interval} 秒自动同步）`);
  lines.push("");

  if (result.skipVerify) {
    lines.push("连通性验证：已跳过（--skip-verify）");
  } else if (result.verification?.ok) {
    const data = result.verification.data || {};
    const m = data.member || {};
    const g = data.group || {};
    const w5 = data.windows?.rolling_5h || {};
    const wt = data.windows?.today || {};
    const w7 = data.windows?.rolling_7d || {};
    const over = data.overage || {};

    lines.push("连通性验证：✓ 连接成功，Token 有效！");
    lines.push(
      `当前车队与车位：${g.name || "家庭组"} · ${m.seat_code || "本车位"}${
        m.expires_at ? `（到期日：${m.expires_at}）` : ""
      }`
    );
    lines.push(
      `额度摘要：近 5h ${Number(w5.my_equivalent_points || 0).toFixed(1)} pt（占全车 ${Number(
        w5.share_pct || 0
      ).toFixed(1)}%） | 今日 ${Number(wt.my_equivalent_points || 0).toFixed(1)} pt | 近 7d ${Number(
        w7.my_equivalent_points || 0
      ).toFixed(1)} pt`
    );
    lines.push(
      `当前状态：${over.is_overage ? `⚠ 触发超额提醒（${(over.reasons || []).join("；")}）` : "✓ 用量均衡正常"}`
    );
    if (g.share_url || g.share_path) {
      lines.push(`本车脱敏公开看板：${g.share_url || g.share_path}`);
    }
  } else {
    lines.push(`连通性验证：✗ 失败 — ${result.verification?.error || "未知错误"}`);
    lines.push("请核对 --server 地址与 --token 是否正确后重新执行 setup 命令覆盖修正。");
  }

  lines.push("");
  lines.push(
    "下一步：请重启 Antigravity（IDE / 桌面端 / CLI），在对话中说一句「帮我查一下我的额度（调用 my_usage）」即可随时查看自己和全车消耗。"
  );
  lines.push("（隐私承诺：仅采集本地 JSONL 中的模型名与 Token 数字，绝不读取或上传任何对话正文、思考过程或账号凭证。）");
  return lines.join("\n");
}

export function formatUninstallOutput(result) {
  const lines = [];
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
