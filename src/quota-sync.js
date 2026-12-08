/**
 * Official Antigravity pool quota auto-sync via `agy usage --json`.
 *
 * Strict Anti-Cross-Pool Protection:
 * - When a member has a bound carpool email hash (`boundEmailHash`), this module
 *   ONLY runs `agy usage --json` and uploads `POST /api/pool-snapshot-auto` when
 *   CLI account mode is verified as `"carpool"` (`account_verified: true`).
 * - When CLI is switched to another account (`"other"`) or unverified (`"unknown"`),
 *   sync is strictly skipped so personal pool quotas can NEVER pollute the carpool group.
 * - If `agy` is not installed locally, sync skips quietly without failing usage reports.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expandHome, utcNowIso } from "./scanner.js";
import { normalizeEmailHash } from "./account-tracker.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_QUOTA_SYNC_INTERVAL = 300;

export function parseBoolEnv(raw, defaultValue = true) {
  if (raw === undefined || raw === null || String(raw).trim() === "") return defaultValue;
  const v = String(raw).trim().toLowerCase();
  if (["0", "false", "no", "off", "disabled"].includes(v)) return false;
  if (["1", "true", "yes", "on", "enabled"].includes(v)) return true;
  return defaultValue;
}

function isRunnableFile(candidatePath) {
  try {
    const st = fs.statSync(candidatePath);
    return st.isFile();
  } catch {
    return false;
  }
}

/**
 * Locate the `agy` CLI binary across PATH and `~/.local/bin` (macOS / Linux / Windows).
 */
export function findAgyExecutable({
  env = process.env,
  homeDir = os.homedir(),
  platform = process.platform,
  explicitPath = null,
} = {}) {
  const override = explicitPath || (env && env.AGY_BIN_PATH && env.AGY_BIN_PATH.trim());
  if (override) {
    const resolved = path.resolve(expandHome(override));
    return isRunnableFile(resolved) ? resolved : null;
  }

  const names = platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy"];
  const searchDirs = [];

  const pathEnv = (env && (env.PATH || env.Path)) || "";
  if (pathEnv) {
    for (const seg of pathEnv.split(path.delimiter)) {
      const cleaned = seg.trim().replace(/^"(.*)"$/, "$1");
      if (cleaned) searchDirs.push(cleaned);
    }
  }
  searchDirs.push(path.join(homeDir, ".local", "bin"));

  const seen = new Set();
  for (const dir of searchDirs) {
    const resolvedDir = path.resolve(dir);
    if (seen.has(resolvedDir)) continue;
    seen.add(resolvedDir);
    for (const name of names) {
      const cand = path.join(resolvedDir, name);
      if (isRunnableFile(cand)) return cand;
    }
  }
  return null;
}

/**
 * Normalize reset_time from `agy usage --json`.
 * Epoch placeholders (`1970-01-01...`) or invalid timestamps become `null`.
 */
export function normalizeAgyResetTime(raw) {
  if (raw === null || raw === undefined) return null;
  const str = String(raw).trim();
  if (!str || str.startsWith("1970-01-01")) return null;
  const dt = new Date(str);
  if (Number.isNaN(dt.getTime()) || dt.getUTCFullYear() <= 1970) return null;
  return dt.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function classifyAgyGroupPool(groupName) {
  const lower = String(groupName || "").toLowerCase();
  if (lower.includes("gemini")) return "gemini";
  if (lower.includes("claude") || lower.includes("gpt") || lower.includes("3p") || lower.includes("third")) {
    return "third_party";
  }
  return null;
}

function classifyAgyBucketWindow(bucket) {
  const win = String(bucket?.window || "").trim().toLowerCase();
  const id = String(bucket?.id || "").trim().toLowerCase();
  const name = String(bucket?.name || "").trim().toLowerCase();

  if (win === "weekly" || id.includes("weekly") || name.includes("weekly")) return "weekly";
  if (win === "5h" || id.includes("5h") || name.includes("five hour") || name.includes("5-hour")) return "5h";
  return null;
}

/**
 * Parse `agy usage --json` stdout (string or parsed object) into server auto-snapshot items.
 */
export function parseAgyUsageJson(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    obj = JSON.parse(trimmed);
  }
  if (!obj || typeof obj !== "object") return [];

  const groups = obj?.command?.data?.groups;
  if (!Array.isArray(groups)) return [];

  const snapshots = [];
  for (const group of groups) {
    if (!group || typeof group !== "object") continue;
    const pool = classifyAgyGroupPool(group.name);
    if (!pool) continue;
    const buckets = Array.isArray(group.buckets) ? group.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== "object") continue;
      const windowType = classifyAgyBucketWindow(bucket);
      if (!windowType) continue;
      const frac = Number(bucket.remaining_fraction);
      if (!Number.isFinite(frac)) continue;
      const clampedFrac = Math.max(0, Math.min(1, frac));
      const remainingPct = Math.round(clampedFrac * 10000) / 100;
      const resetTime = normalizeAgyResetTime(bucket.reset_time);
      const note =
        windowType === "5h"
          ? "agy CLI 5h 自动同步"
          : "agy CLI 每周自动同步";
      snapshots.push({
        pool,
        window_type: windowType,
        remaining_pct: remainingPct,
        reset_time: resetTime,
        note,
      });
    }
  }
  return snapshots;
}

/**
 * Evaluate strict anti-cross-pool guard before running `agy usage --json`.
 */
export function shouldSyncOfficialQuota({ enabled = true, boundEmailHash = null, cliMode = "unknown" } = {}) {
  if (!enabled) {
    return {
      allowed: false,
      accountVerified: false,
      status: "disabled",
      reason: "USAGE_SYNC_OFFICIAL_QUOTA disabled",
    };
  }
  const normBound = normalizeEmailHash(boundEmailHash);
  if (normBound) {
    if (cliMode === "carpool") {
      return {
        allowed: true,
        accountVerified: true,
        status: "allowed",
        reason: "cli_carpool_verified",
      };
    }
    if (cliMode === "other") {
      return {
        allowed: false,
        accountVerified: false,
        status: "skipped_other_account",
        reason: "CLI 当前为非车队账号，严禁同步官方池子快照以防串池",
      };
    }
    return {
      allowed: false,
      accountVerified: false,
      status: "skipped_unverified",
      reason: "已绑定上车邮箱，但 CLI 账号状态尚未验证为车队号，跳过自动同步",
    };
  }
  return {
    allowed: true,
    accountVerified: false,
    status: "allowed",
    reason: "unbound_mode",
  };
}

export class QuotaSyncService {
  constructor({
    enabled = true,
    minIntervalSeconds = DEFAULT_QUOTA_SYNC_INTERVAL,
    timeoutMs = 15000,
    agyBinPath = null,
    env = process.env,
    homeDir = os.homedir(),
    platform = process.platform,
    execFileImpl = null,
    fetchImpl = globalThis.fetch,
  } = {}) {
    this.enabled = Boolean(enabled);
    this.minIntervalSeconds = Math.max(10, Number(minIntervalSeconds) || DEFAULT_QUOTA_SYNC_INTERVAL);
    this.timeoutMs = Math.max(2000, Number(timeoutMs) || 15000);
    this._explicitAgyPath = agyBinPath;
    this._env = env;
    this._homeDir = homeDir;
    this._platform = platform;
    this._execFileImpl = execFileImpl;
    this._fetchImpl = fetchImpl;

    this.lastSyncAt = null;
    this._lastSyncMs = 0;
    this._inFlight = null;
    this.lastStatus = this.enabled ? "never" : "disabled";
    this.lastError = null;
    this.lastSnapshotsCount = 0;
  }

  _resolveAgyBin() {
    return findAgyExecutable({
      env: this._env,
      homeDir: this._homeDir,
      platform: this._platform,
      explicitPath: this._explicitAgyPath,
    });
  }

  async _runAgyUsage(binPath) {
    if (this._execFileImpl) {
      return this._execFileImpl(binPath, ["usage", "--json"], {
        timeout: this.timeoutMs,
        windowsHide: true,
      });
    }
    const { stdout } = await execFileAsync(binPath, ["usage", "--json"], {
      timeout: this.timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  }

  async syncIfDue(opts = {}) {
    if (this._inFlight) {
      return this._inFlight;
    }
    const p = this._doSyncIfDue(opts);
    this._inFlight = p;
    try {
      return await p;
    } finally {
      if (this._inFlight === p) this._inFlight = null;
    }
  }

  async _doSyncIfDue({
    serverUrl,
    apiToken,
    deviceName = "default",
    boundEmailHash = null,
    cliMode = "unknown",
    force = false,
    now = new Date(),
  } = {}) {
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now)) || Date.now();
    const guard = shouldSyncOfficialQuota({
      enabled: this.enabled,
      boundEmailHash,
      cliMode,
    });

    if (!guard.allowed) {
      this.lastStatus = guard.status;
      this.lastError = null;
      return {
        ok: true,
        synced: false,
        status: guard.status,
        reason: guard.reason,
      };
    }

    if (!apiToken || !serverUrl) {
      this.lastStatus = "skipped_unconfigured";
      return { ok: false, synced: false, status: this.lastStatus, reason: "missing serverUrl or apiToken" };
    }

    if (!force && this._lastSyncMs > 0 && nowMs - this._lastSyncMs < this.minIntervalSeconds * 1000) {
      return {
        ok: true,
        synced: false,
        status: "skipped_interval",
        reason: "min_interval_not_elapsed",
      };
    }

    const agyBin = this._execFileImpl ? this._explicitAgyPath || "agy" : this._resolveAgyBin();
    if (!agyBin) {
      this.lastStatus = "skipped_no_agy";
      this.lastError = null;
      return {
        ok: true,
        synced: false,
        status: "skipped_no_agy",
        reason: "agy executable not found",
      };
    }

    try {
      const stdout = await this._runAgyUsage(agyBin);
      const snapshots = parseAgyUsageJson(stdout);
      if (snapshots.length === 0) {
        this.lastStatus = "skipped_empty";
        this.lastError = null;
        return {
          ok: true,
          synced: false,
          status: "skipped_empty",
          reason: "no quota buckets parsed from agy usage --json",
        };
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      let data = {};
      try {
        const res = await this._fetchImpl(`${String(serverUrl).replace(/\/+$/, "")}/api/pool-snapshot-auto`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-API-Token": apiToken,
          },
          body: JSON.stringify({
            device_name: deviceName,
            account_verified: guard.accountVerified,
            snapshots,
          }),
          signal: controller.signal,
        });
        const text = await res.text();
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          data = { raw: text };
        }
        if (!res.ok) {
          const detail = data?.detail || data?.skipped_reason || `HTTP ${res.status}`;
          this.lastStatus = res.status === 409 ? "skipped_unverified" : "error";
          this.lastError = `自动池子同步返回 ${res.status}: ${detail}`;
          return {
            ok: false,
            synced: false,
            status: this.lastStatus,
            http_status: res.status,
            error: this.lastError,
            body: data,
          };
        }
      } finally {
        clearTimeout(timer);
      }

      this._lastSyncMs = nowMs;
      this.lastSyncAt = new Date(nowMs).toISOString().replace(/\.\d{3}Z$/, "Z");
      this.lastSnapshotsCount = snapshots.length;
      this.lastStatus = data.deduplicated ? "deduplicated" : "synced";
      this.lastError = null;

      return {
        ok: true,
        synced: true,
        status: this.lastStatus,
        snapshots_count: snapshots.length,
        snapshots,
        server_response: data,
      };
    } catch (err) {
      this.lastStatus = "error";
      this.lastError = err?.message || String(err);
      return {
        ok: false,
        synced: false,
        status: "error",
        error: this.lastError,
      };
    }
  }

  getStatus() {
    return {
      enabled: this.enabled,
      agy_available: Boolean(this._execFileImpl || this._resolveAgyBin()),
      min_interval_seconds: this.minIntervalSeconds,
      last_sync_at: this.lastSyncAt,
      last_status: this.lastStatus,
      last_error: this.lastError,
      last_snapshots_count: this.lastSnapshotsCount,
    };
  }
}
