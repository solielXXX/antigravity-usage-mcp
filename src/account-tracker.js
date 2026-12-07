/**
 * Dual-surface (Desktop + CLI) local account hash comparator & carpool time-window tracker.
 *
 * Strict Privacy & Security Guarantee:
 * - Reads ONLY non-secret local UI/log metadata (`app_storage.json` and `cli.log`).
 * - NEVER accesses OS Keychain, Windows Credential Manager, Cookies, or OAuth tokens.
 * - Immediately normalizes (trim + lowercase) and hashes detected emails locally with SHA-256.
 * - NEVER stores, logs, returns, or transmits ANY plaintext email (especially personal emails).
 * - Only boolean/enum modes (`carpool` | `other` | `unknown`) and `[start, end]` timestamps
 *   are stored in `state.json` or reported to the server.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome, utcNowIso } from "./scanner.js";

export const VALID_SURFACES = ["desktop", "cli"];
export const VALID_ACCOUNT_MODES = ["carpool", "other", "unknown"];
const WINDOW_RETENTION_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const WINDOW_TOLERANCE_MS = 5 * 1000; // +-5 seconds clock/flush tolerance

export function normalizeEmail(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().toLowerCase().replace(/^["'<(\[]+|["'>)\],.;]+$/g, "");
  if (!cleaned || /\s/.test(cleaned)) return null;
  const parts = cleaned.split("@");
  if (parts.length !== 2 || !parts[0] || !parts[1] || !parts[1].includes(".")) {
    return null;
  }
  return cleaned;
}

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex");
}

export function hashEmail(rawEmail) {
  const norm = normalizeEmail(rawEmail);
  return norm ? sha256Hex(norm) : null;
}

export function normalizeEmailHash(rawHash) {
  if (typeof rawHash !== "string") return null;
  const cleaned = rawHash.trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(cleaned) ? cleaned : null;
}

export function getDefaultAppStoragePath(
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env
) {
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Antigravity", "app_storage.json");
  }
  if (platform === "win32") {
    const appData = env && typeof env.APPDATA === "string" && env.APPDATA.trim();
    if (appData) {
      return path.join(appData, "Antigravity", "app_storage.json");
    }
    return path.join(homeDir, "AppData", "Roaming", "Antigravity", "app_storage.json");
  }
  return path.join(homeDir, ".config", "Antigravity", "app_storage.json");
}

export function resolveAppStoragePath({
  env = process.env,
  explicitPath = null,
  platform = process.platform,
  homeDir = os.homedir(),
} = {}) {
  const raw = explicitPath || (env && env.ANTIGRAVITY_APP_STORAGE_PATH && env.ANTIGRAVITY_APP_STORAGE_PATH.trim());
  if (raw) return path.resolve(expandHome(raw));
  return path.resolve(getDefaultAppStoragePath(platform, homeDir, env));
}

export function getDefaultCliLogPath(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "antigravity-cli", "cli.log");
}

export function resolveCliLogPath({
  env = process.env,
  explicitPath = null,
  homeDir = os.homedir(),
} = {}) {
  const raw = explicitPath || (env && env.ANTIGRAVITY_CLI_LOG_PATH && env.ANTIGRAVITY_CLI_LOG_PATH.trim());
  if (raw) return path.resolve(expandHome(raw));
  return path.resolve(getDefaultCliLogPath(homeDir));
}

/**
 * Extract the last authenticated email hash from CLI log text.
 * Plaintext email never leaves this function.
 */
export function extractLastEmailHashFromCliLog(text) {
  if (typeof text !== "string" || !text) return null;
  const regex = /(?:applyAuthResult:\s*email=([^,\s]+)|authenticated successfully as\s+([^\s,]+))/g;
  let lastCandidate = null;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const candidate = match[1] || match[2];
    if (candidate) lastCandidate = candidate;
  }
  return lastCandidate ? hashEmail(lastCandidate) : null;
}

/**
 * Read Desktop `app_storage.json` with mtime/size caching and return ONLY the SHA-256 hash.
 */
export function readDesktopEmailHash(appStoragePath, cache = null) {
  if (!appStoragePath) return { found: false, emailHash: null };
  let st;
  try {
    st = fs.statSync(appStoragePath);
  } catch {
    if (cache) {
      cache.path = appStoragePath;
      cache.mtimeMs = null;
      cache.size = null;
      cache.emailHash = null;
    }
    return { found: false, emailHash: null };
  }

  if (
    cache &&
    cache.path === appStoragePath &&
    cache.mtimeMs === st.mtimeMs &&
    cache.size === st.size
  ) {
    return { found: Boolean(cache.emailHash), emailHash: cache.emailHash, cached: true };
  }

  let emailHash = null;
  try {
    const raw = fs.readFileSync(appStoragePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      emailHash = hashEmail(parsed["agy.onboarding.lastLoginUsername"]);
    }
  } catch {
    emailHash = null;
  }

  if (cache) {
    cache.path = appStoragePath;
    cache.mtimeMs = st.mtimeMs;
    cache.size = st.size;
    cache.emailHash = emailHash;
  }
  return { found: Boolean(emailHash), emailHash, cached: false };
}

function readSingleCliLogHash(filePath, fileCacheMap) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    if (fileCacheMap) fileCacheMap.delete(filePath);
    return null;
  }
  if (!st.isFile() || st.size === 0) {
    if (fileCacheMap) fileCacheMap.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, emailHash: null });
    return null;
  }

  const cached = fileCacheMap?.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.emailHash;
  }

  let emailHash = null;
  try {
    // Only need up to the last 2MB if a log grows huge; auth lines repeat near the end or start.
    const maxBytes = 2 * 1024 * 1024;
    let content;
    if (st.size <= maxBytes) {
      content = fs.readFileSync(filePath, "utf8");
    } else {
      const fd = fs.openSync(filePath, "r");
      try {
        const buf = Buffer.allocUnsafe(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
        content = buf.subarray(0, bytesRead).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    }
    emailHash = extractLastEmailHashFromCliLog(content);
  } catch {
    emailHash = null;
  }

  if (fileCacheMap) {
    fileCacheMap.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, emailHash });
  }
  return emailHash;
}

/**
 * Read CLI `cli.log` (falling back to newest `log/cli-*.log`) and return ONLY the SHA-256 hash.
 */
export function readCliEmailHash(cliLogPath, fileCacheMap = null, fallbackLogDir = null) {
  if (!cliLogPath) return { found: false, emailHash: null };

  const primaryHash = readSingleCliLogHash(cliLogPath, fileCacheMap);
  if (primaryHash) {
    return { found: true, emailHash: primaryHash };
  }

  const logDir = fallbackLogDir || path.join(path.dirname(cliLogPath), "log");
  let entries;
  try {
    entries = fs.readdirSync(logDir, { withFileTypes: true });
  } catch {
    return { found: false, emailHash: null };
  }

  const candidates = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!entry.name.startsWith("cli-") || !entry.name.endsWith(".log")) continue;
    const full = path.join(logDir, entry.name);
    try {
      const st = fs.statSync(full);
      if (st.size > 0) {
        candidates.push({ full, mtimeMs: st.mtimeMs });
      }
    } catch {
      // ignore vanished files
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Check up to the 5 newest cli-*.log files in case the latest is a brief non-auth subcommand log.
  for (const cand of candidates.slice(0, 5)) {
    const h = readSingleCliLogHash(cand.full, fileCacheMap);
    if (h) {
      return { found: true, emailHash: h };
    }
  }

  return { found: false, emailHash: null };
}

export function createEmptySurfaceState() {
  return {
    current_mode: "unknown",
    ever_detected: false,
    last_checked_at: null,
    windows: [],
  };
}

export function normalizeAccountWindowsState(raw) {
  const result = {
    desktop: createEmptySurfaceState(),
    cli: createEmptySurfaceState(),
  };
  if (!raw || typeof raw !== "object") return result;

  for (const surface of VALID_SURFACES) {
    const src = raw[surface];
    if (!src || typeof src !== "object") continue;
    const mode = VALID_ACCOUNT_MODES.includes(src.current_mode) ? src.current_mode : "unknown";
    const windows = [];
    if (Array.isArray(src.windows)) {
      for (const w of src.windows) {
        if (!w || typeof w !== "object" || typeof w.start !== "string" || !w.start) continue;
        const end = typeof w.end === "string" && w.end ? w.end : null;
        windows.push({ start: w.start, end });
      }
    }
    result[surface] = {
      current_mode: mode,
      ever_detected: Boolean(src.ever_detected || mode !== "unknown" || windows.length > 0),
      last_checked_at: typeof src.last_checked_at === "string" ? src.last_checked_at : null,
      windows,
    };
  }
  return result;
}

export function computeAccountStatus(boundEmailHash, desktopMode, cliMode) {
  if (!boundEmailHash) return "unbound";
  const d = VALID_ACCOUNT_MODES.includes(desktopMode) ? desktopMode : "unknown";
  const c = VALID_ACCOUNT_MODES.includes(cliMode) ? cliMode : "unknown";
  if (d === "other" || c === "other") return "switched_out";
  if (d === "carpool" || c === "carpool") return "matched";
  return "unknown";
}

function toIsoUtc(dateOrIso) {
  if (dateOrIso instanceof Date) {
    return dateOrIso.toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  if (typeof dateOrIso === "string" && dateOrIso.trim()) {
    const d = new Date(dateOrIso);
    if (!Number.isNaN(d.getTime())) return d.toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  return utcNowIso();
}

export class AccountTracker {
  constructor({
    appStoragePath = null,
    cliLogPath = null,
    cliFallbackLogDir = null,
    initialWindows = null,
    env = process.env,
    platform = process.platform,
    homeDir = os.homedir(),
  } = {}) {
    this.appStoragePath = resolveAppStoragePath({ env, explicitPath: appStoragePath, platform, homeDir });
    this.cliLogPath = resolveCliLogPath({ env, explicitPath: cliLogPath, homeDir });
    this.cliFallbackLogDir = cliFallbackLogDir || path.join(path.dirname(this.cliLogPath), "log");

    this._desktopCache = { path: null, mtimeMs: null, size: null, emailHash: null };
    this._cliCacheMap = new Map();
    this._state = normalizeAccountWindowsState(initialWindows);
  }

  loadAccountWindows(rawWindows) {
    this._state = normalizeAccountWindowsState(rawWindows);
  }

  exportAccountWindows() {
    return normalizeAccountWindowsState(this._state);
  }

  getModes() {
    return {
      desktop: this._state.desktop.current_mode,
      cli: this._state.cli.current_mode,
    };
  }

  getAccountStatus(boundEmailHash) {
    return computeAccountStatus(
      normalizeEmailHash(boundEmailHash),
      this._state.desktop.current_mode,
      this._state.cli.current_mode
    );
  }

  _updateSurface(surface, detectedHash, normBoundHash, nowIso, nowMs) {
    const st = this._state[surface];
    const prevMode = st.current_mode;
    const prevWindowsCount = st.windows.length;
    const prevLastEnd = prevWindowsCount > 0 ? st.windows[prevWindowsCount - 1].end : undefined;

    let newMode = "unknown";
    if (normBoundHash && detectedHash) {
      newMode = detectedHash === normBoundHash ? "carpool" : "other";
    }

    st.current_mode = newMode;
    st.last_checked_at = nowIso;
    if (newMode === "carpool" || newMode === "other") {
      st.ever_detected = true;
    }

    const lastWin = st.windows.length > 0 ? st.windows[st.windows.length - 1] : null;
    if (newMode === "carpool") {
      if (!lastWin || lastWin.end !== null) {
        st.windows.push({ start: nowIso, end: null });
      }
    } else if (newMode === "other") {
      if (lastWin && lastWin.end === null) {
        lastWin.end = nowIso;
      }
    } else {
      // newMode === "unknown": if previously carpool and open window existed, close it cleanly.
      if (prevMode === "carpool" && lastWin && lastWin.end === null) {
        lastWin.end = nowIso;
      }
    }

    // Prune closed windows older than 7 days to prevent unbounded state growth.
    const cutoffMs = nowMs - WINDOW_RETENTION_MS;
    st.windows = st.windows.filter((w) => {
      if (w.end === null) return true;
      const endMs = Date.parse(w.end);
      return Number.isNaN(endMs) || endMs >= cutoffMs;
    });

    const curLastEnd = st.windows.length > 0 ? st.windows[st.windows.length - 1].end : undefined;
    const windowMutated = st.windows.length !== prevWindowsCount || curLastEnd !== prevLastEnd;
    const modeChanged = Boolean(normBoundHash) && newMode !== prevMode;

    return {
      modeChanged,
      windowMutated,
      prevMode,
      mode: newMode,
    };
  }

  /**
   * Poll both Desktop and CLI local account files and update carpool time windows.
   */
  poll(boundEmailHash, now = new Date()) {
    const normBoundHash = normalizeEmailHash(boundEmailHash);
    const nowIso = toIsoUtc(now);
    const nowMs = Date.parse(nowIso);

    const desktopRes = readDesktopEmailHash(this.appStoragePath, this._desktopCache);
    const cliRes = readCliEmailHash(this.cliLogPath, this._cliCacheMap, this.cliFallbackLogDir);

    const dUpd = this._updateSurface("desktop", desktopRes.emailHash, normBoundHash, nowIso, nowMs);
    const cUpd = this._updateSurface("cli", cliRes.emailHash, normBoundHash, nowIso, nowMs);

    const changes = [];
    if (dUpd.modeChanged) {
      changes.push({
        surface: "desktop",
        prev_mode: dUpd.prevMode,
        mode: dUpd.mode,
        event_time: nowIso,
      });
    }
    if (cUpd.modeChanged) {
      changes.push({
        surface: "cli",
        prev_mode: cUpd.prevMode,
        mode: cUpd.mode,
        event_time: nowIso,
      });
    }

    const desktopMode = this._state.desktop.current_mode;
    const cliMode = this._state.cli.current_mode;
    return {
      desktop_mode: desktopMode,
      cli_mode: cliMode,
      account_status: computeAccountStatus(normBoundHash, desktopMode, cliMode),
      changes,
      stateChanged: dUpd.modeChanged || cUpd.modeChanged || dUpd.windowMutated || cUpd.windowMutated,
      account_windows: this.exportAccountWindows(),
    };
  }

  /**
   * Decide whether a parsed usage record at `timestampIso` on `surface` belongs to the carpool account.
   */
  isTimestampAllowed(surface, timestampIso, boundEmailHash, now = new Date()) {
    const normBoundHash = normalizeEmailHash(boundEmailHash);
    // Account filtering disabled when no bound email hash is configured.
    if (!normBoundHash) return true;

    // Custom log directories outside standard desktop/cli brain roots are allowed as safe fallback.
    if (surface !== "desktop" && surface !== "cli") return true;

    const st = this._state[surface];
    if (!st) return true;

    // Safe fallback: if this surface has never detected an account file (always unknown), do not drop usage.
    if (st.current_mode === "unknown" && !st.ever_detected && st.windows.length === 0) {
      return true;
    }

    const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now)) || Date.now();
    const tsMs = Date.parse(String(timestampIso || ""));
    if (Number.isNaN(tsMs)) {
      return st.current_mode === "carpool";
    }

    for (const win of st.windows) {
      const startMs = Date.parse(win.start);
      if (Number.isNaN(startMs)) continue;
      const endMs = win.end ? Date.parse(win.end) : nowMs;
      const effEndMs = Number.isNaN(endMs) ? nowMs : endMs;
      if (tsMs >= startMs - WINDOW_TOLERANCE_MS && tsMs <= effEndMs + WINDOW_TOLERANCE_MS) {
        return true;
      }
    }
    return false;
  }
}
