/**
 * HTTP usage reporter, heartbeat client, dual-surface account filter coordinator,
 * official quota auto-sync, self-usage query, and background poller.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  expandHome,
  loadStateFile,
  resolveLogDirs,
  saveStateFile,
  scanIncremental,
  utcNowIso,
} from "./scanner.js";
import {
  AccountTracker,
  hashEmail,
  normalizeEmailHash,
} from "./account-tracker.js";
import {
  DEFAULT_QUOTA_SYNC_INTERVAL,
  QuotaSyncService,
  parseBoolEnv,
} from "./quota-sync.js";
import {
  buildCachePatchFromMyUsage,
  resolveStatusCachePath,
  snapshotsArrayToOfficialLatest,
  writeStatusCache,
} from "./status-cache.js";

export const CLIENT_VERSION = "2.2.0";
export const CLIENT_TYPE = "mcp-node";
export const DEFAULT_ACCOUNT_POLL_INTERVAL = 15;

export function loadReporterConfig(overrides = {}, env = process.env) {
  const serverUrl = String(overrides.serverUrl ?? env.USAGE_SERVER_URL ?? "http://127.0.0.1:8787")
    .trim()
    .replace(/\/+$/, "");
  const apiToken = String(overrides.apiToken ?? env.USAGE_API_TOKEN ?? "").trim();
  const logDirs = resolveLogDirs(env, overrides.logDirs);
  const pollIntervalRaw = overrides.pollInterval ?? env.USAGE_POLL_INTERVAL ?? "300";
  const pollInterval = Math.max(5, parseInt(String(pollIntervalRaw), 10) || 300);
  const accountPollRaw =
    overrides.accountPollInterval ?? env.USAGE_ACCOUNT_POLL_INTERVAL ?? String(DEFAULT_ACCOUNT_POLL_INTERVAL);
  const accountPollInterval = Math.max(5, parseInt(String(accountPollRaw), 10) || DEFAULT_ACCOUNT_POLL_INTERVAL);
  const stateFile = path.resolve(
    expandHome(
      overrides.stateFile ??
        env.USAGE_STATE_FILE ??
        path.join(os.homedir(), ".antigravity-usage-monitor", "state.json")
    )
  );
  const statusCacheFile = resolveStatusCachePath({
    explicitPath: overrides.statusCacheFile ?? null,
    stateFile,
    env,
  });
  const deviceName =
    String(overrides.deviceName ?? env.USAGE_DEVICE_NAME ?? os.hostname()).trim() || os.hostname();
  const timeoutMs = Math.max(2000, Number(overrides.timeoutMs ?? 15000));
  const clientType = String(overrides.clientType ?? CLIENT_TYPE);

  // Never keep plaintext email on config; immediately normalize & SHA-256 hash if provided locally.
  const localBoundEmailHash =
    normalizeEmailHash(overrides.boundEmailHash ?? env.USAGE_BOUND_EMAIL_HASH) ||
    hashEmail(overrides.boundEmail ?? env.USAGE_BOUND_EMAIL) ||
    null;

  const appStoragePath =
    overrides.appStoragePath ?? (env.ANTIGRAVITY_APP_STORAGE_PATH ? env.ANTIGRAVITY_APP_STORAGE_PATH.trim() : null);
  const cliLogPath =
    overrides.cliLogPath ?? (env.ANTIGRAVITY_CLI_LOG_PATH ? env.ANTIGRAVITY_CLI_LOG_PATH.trim() : null);

  const syncOfficialQuota =
    overrides.syncOfficialQuota !== undefined
      ? Boolean(overrides.syncOfficialQuota)
      : parseBoolEnv(env.USAGE_SYNC_OFFICIAL_QUOTA, true);
  const quotaSyncRaw =
    overrides.quotaSyncInterval ?? env.USAGE_QUOTA_SYNC_INTERVAL ?? String(DEFAULT_QUOTA_SYNC_INTERVAL);
  const quotaSyncInterval = Math.max(10, parseInt(String(quotaSyncRaw), 10) || DEFAULT_QUOTA_SYNC_INTERVAL);
  const agyBinPath = overrides.agyBinPath ?? (env.AGY_BIN_PATH ? env.AGY_BIN_PATH.trim() : null);

  return {
    serverUrl,
    apiToken,
    logDirs,
    pollInterval,
    accountPollInterval,
    stateFile,
    statusCacheFile,
    deviceName,
    timeoutMs,
    clientType,
    localBoundEmailHash,
    appStoragePath,
    cliLogPath,
    syncOfficialQuota,
    quotaSyncInterval,
    agyBinPath,
  };
}

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: controller.signal });
    const text = await res.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const detail = data?.detail || data?.message || `HTTP ${res.status}`;
      const err = new Error(`服务端返回 ${res.status}: ${detail}`);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export class UsageReporterService {
  constructor(config, deps = {}) {
    this.config = config;
    this._timer = null;
    this._accountTimer = null;
    this._running = false;
    this._inFlight = null;

    const initialState = loadStateFile(config.stateFile);
    this.accountTracker =
      deps.accountTracker ||
      new AccountTracker({
        appStoragePath: config.appStoragePath,
        cliLogPath: config.cliLogPath,
        initialWindows: initialState.account_windows,
      });

    this.quotaSync =
      deps.quotaSync ||
      new QuotaSyncService({
        enabled: config.syncOfficialQuota,
        minIntervalSeconds: config.quotaSyncInterval,
        timeoutMs: config.timeoutMs,
        agyBinPath: config.agyBinPath,
      });

    this._serverClientConfigFetched = false;
    this._serverBoundEmailHash = null;
    this._lastClientConfigFetchMs = 0;

    this.startedAt = null;
    this.lastReportAt = null;
    this.lastError = null;
    this.errorCount = 0;
    this.totalReportRuns = 0;
    this.totalRecordsReported = 0;
    this.totalRecordsSkippedOtherAccount = 0;
    this.lastRunSkippedOtherAccount = 0;
    this.totalEquivalentPoints = 0;
  }

  isRunning() {
    return this._running;
  }

  _updateStatusCacheSafe(patch) {
    if (!this.config.statusCacheFile || !patch) return;
    try {
      writeStatusCache(this.config.statusCacheFile, patch);
    } catch {
      // Never fail reporter/heartbeat on status-cache write errors.
    }
  }

  getEffectiveBoundEmailHash() {
    if (this._serverBoundEmailHash) return this._serverBoundEmailHash;
    return this.config.localBoundEmailHash || null;
  }

  async refreshClientConfig({ force = false } = {}) {
    if (!this.config.apiToken) return null;
    const nowMs = Date.now();
    if (!force && this._serverClientConfigFetched && nowMs - this._lastClientConfigFetchMs < 30000) {
      return { bound_email_hash: this._serverBoundEmailHash };
    }
    try {
      const data = await fetchJson(
        `${this.config.serverUrl}/api/client-config`,
        {
          method: "GET",
          headers: {
            "X-API-Token": this.config.apiToken,
          },
        },
        this.config.timeoutMs
      );
      this._serverClientConfigFetched = true;
      this._lastClientConfigFetchMs = Date.now();
      this._serverBoundEmailHash = normalizeEmailHash(data?.bound_email_hash);
      return data;
    } catch {
      // Fault-tolerant fallback (e.g. older V2.0 backend or transient network hiccup).
      return null;
    }
  }

  async _sendAccountStateChange(change, desktopMode, cliMode) {
    if (!this.config.apiToken) return;
    try {
      await fetchJson(
        `${this.config.serverUrl}/api/account-state`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-API-Token": this.config.apiToken,
          },
          body: JSON.stringify({
            device_name: this.config.deviceName,
            surface: change.surface,
            mode: change.mode,
            event_time: change.event_time,
            desktop_mode: desktopMode,
            cli_mode: cliMode,
            client_type: this.config.clientType,
            client_version: CLIENT_VERSION,
          }),
        },
        this.config.timeoutMs
      );
    } catch {
      // Never crash background poller on account-state upload error.
    }
  }

  async pollAccountState({ persist = true, reportChanges = true } = {}) {
    const boundHash = this.getEffectiveBoundEmailHash();
    const pollRes = this.accountTracker.poll(boundHash);

    if (persist && pollRes.stateChanged) {
      try {
        const curState = loadStateFile(this.config.stateFile);
        curState.account_windows = pollRes.account_windows;
        saveStateFile(this.config.stateFile, curState);
      } catch {
        // Ignore transient state save errors during background account polling.
      }
      this._updateStatusCacheSafe({
        account_status: pollRes.account_status,
        desktop_mode: pollRes.desktop_mode,
        cli_mode: pollRes.cli_mode,
      });
    }

    if (reportChanges && this.config.apiToken && pollRes.changes.length > 0) {
      for (const ch of pollRes.changes) {
        await this._sendAccountStateChange(ch, pollRes.desktop_mode, pollRes.cli_mode);
      }
    }

    return pollRes;
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.startedAt = utcNowIso();

    // Run an initial report asynchronously without blocking MCP handshake.
    this.reportNow({ dryRun: false, waitForQuotaSync: false }).catch(() => {});

    this._timer = setInterval(() => {
      this.reportNow({ dryRun: false, waitForQuotaSync: false }).catch(() => {});
    }, this.config.pollInterval * 1000);
    if (typeof this._timer.unref === "function") {
      this._timer.unref();
    }

    // Lightweight 15s dual-surface account state poller.
    this._accountTimer = setInterval(() => {
      this.pollAccountState({ persist: true, reportChanges: true }).catch(() => {});
    }, this.config.accountPollInterval * 1000);
    if (typeof this._accountTimer.unref === "function") {
      this._accountTimer.unref();
    }
  }

  stop() {
    this._running = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    if (this._accountTimer) {
      clearInterval(this._accountTimer);
      this._accountTimer = null;
    }
  }

  async reportNow({ dryRun = false, fromBeginning = false, waitForQuotaSync = true } = {}) {
    // Serialize concurrent scans so offsets don't race.
    if (this._inFlight) {
      try {
        await this._inFlight;
      } catch {
        // ignore prior error before starting next run
      }
    }
    const runPromise = this._executeReport({ dryRun, fromBeginning, waitForQuotaSync });
    this._inFlight = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this._inFlight === runPromise) this._inFlight = null;
    }
  }

  async _executeReport({ dryRun, fromBeginning, waitForQuotaSync = true }) {
    if (!dryRun && this.config.apiToken) {
      await this.refreshClientConfig({ force: true });
    }

    const boundHash = this.getEffectiveBoundEmailHash();
    const pollRes = await this.pollAccountState({
      persist: false,
      reportChanges: !dryRun && Boolean(this.config.apiToken),
    });

    const accountFilter = boundHash
      ? {
          isTimestampAllowed: (surface, ts) =>
            this.accountTracker.isTimestampAllowed(surface, ts, boundHash),
        }
      : null;

    const scan = scanIncremental({
      logDirs: this.config.logDirs,
      stateFile: this.config.stateFile,
      fromBeginning,
      accountFilter,
    });
    scan.new_state.account_windows = pollRes.account_windows;

    const summary = {
      files_discovered: scan.files_discovered,
      files_skipped_mirrors: scan.files_skipped_mirrors,
      files_with_new_bytes: scan.files_with_new_bytes,
      raw_records_parsed: scan.raw_records_parsed,
      records_skipped_other_account: scan.records_skipped_other_account,
      aggregated_buckets: scan.aggregated_buckets,
      total_turns: scan.total_turns,
      total_input_tokens: scan.total_input_tokens,
      total_output_tokens: scan.total_output_tokens,
      total_thinking_tokens: scan.total_thinking_tokens,
      total_cache_read_tokens: scan.total_cache_read_tokens,
      estimated_equivalent_points: scan.estimated_equivalent_points,
      models: scan.models,
      account_filter_enabled: Boolean(boundHash),
      account_status: pollRes.account_status,
      account_modes: {
        desktop: pollRes.desktop_mode,
        cli: pollRes.cli_mode,
      },
    };

    if (dryRun) {
      return {
        ok: true,
        dry_run: true,
        reported: false,
        heartbeat_sent: false,
        log_dirs: this.config.logDirs,
        ...summary,
      };
    }

    if (!this.config.apiToken) {
      const errMsg = "未配置 USAGE_API_TOKEN，无法向服务端上报";
      this.errorCount += 1;
      this.lastError = errMsg;
      return {
        ok: false,
        dry_run: false,
        reported: false,
        error: errMsg,
        server_url: this.config.serverUrl,
        log_dirs: this.config.logDirs,
      };
    }

    try {
      let serverResponse;
      if (scan.aggregated_records.length > 0) {
        serverResponse = await fetchJson(
          `${this.config.serverUrl}/api/report`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-API-Token": this.config.apiToken,
            },
            body: JSON.stringify({
              device_name: this.config.deviceName,
              client_type: this.config.clientType,
              client_version: CLIENT_VERSION,
              desktop_mode: pollRes.desktop_mode,
              cli_mode: pollRes.cli_mode,
              account_status: pollRes.account_status,
              records: scan.aggregated_records,
            }),
          },
          this.config.timeoutMs
        );
      } else {
        serverResponse = await fetchJson(
          `${this.config.serverUrl}/api/heartbeat`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-API-Token": this.config.apiToken,
            },
            body: JSON.stringify({
              device_name: this.config.deviceName,
              client_type: this.config.clientType,
              client_version: CLIENT_VERSION,
              status: "active",
              desktop_mode: pollRes.desktop_mode,
              cli_mode: pollRes.cli_mode,
              account_status: pollRes.account_status,
            }),
          },
          this.config.timeoutMs
        );
      }

      // Persist offsets & account_windows ONLY after HTTP 2xx succeeds.
      saveStateFile(this.config.stateFile, scan.new_state);

      this.lastReportAt = utcNowIso();
      this.totalReportRuns += 1;
      this.totalRecordsReported += scan.raw_records_parsed;
      this.lastRunSkippedOtherAccount = scan.records_skipped_other_account;
      this.totalRecordsSkippedOtherAccount += scan.records_skipped_other_account;
      this.totalEquivalentPoints = Number(
        (this.totalEquivalentPoints + scan.estimated_equivalent_points).toFixed(4)
      );
      this.lastError = null;

      // Update lightweight status-cache for CLI statusLine (zero sensitive data).
      this._updateStatusCacheSafe({
        seat_code:
          typeof serverResponse?.seat_code === "string" && serverResponse.seat_code.trim()
            ? serverResponse.seat_code.trim()
            : undefined,
        account_status: pollRes.account_status,
        desktop_mode: pollRes.desktop_mode,
        cli_mode: pollRes.cli_mode,
      });

      // Trigger official `agy usage --json` quota sync if due (strictly guarded against cross-pool).
      const quotaPromise = this.quotaSync
        .syncIfDue({
          serverUrl: this.config.serverUrl,
          apiToken: this.config.apiToken,
          deviceName: this.config.deviceName,
          boundEmailHash: boundHash,
          cliMode: pollRes.cli_mode,
        })
        .then((res) => {
          if (res?.synced && Array.isArray(res.snapshots) && res.snapshots.length > 0) {
            const officialPatch = snapshotsArrayToOfficialLatest(res.snapshots);
            if (officialPatch) {
              this._updateStatusCacheSafe({ official_latest: officialPatch });
            }
          }
          return res;
        });
      let quotaSyncRes;
      if (waitForQuotaSync) {
        quotaSyncRes = await quotaPromise;
      } else {
        quotaPromise.catch(() => {});
        quotaSyncRes = { ok: true, synced: false, status: "triggered_async" };
      }

      return {
        ok: true,
        dry_run: false,
        reported: scan.aggregated_records.length > 0,
        heartbeat_sent: true,
        server_url: this.config.serverUrl,
        log_dirs: this.config.logDirs,
        server_response: serverResponse,
        official_quota_sync: quotaSyncRes,
        ...summary,
      };
    } catch (err) {
      const errMsg = err?.message || String(err);
      this.errorCount += 1;
      this.lastError = errMsg;
      return {
        ok: false,
        dry_run: false,
        reported: false,
        error: errMsg,
        server_url: this.config.serverUrl,
        log_dirs: this.config.logDirs,
      };
    }
  }

  async fetchMyUsage({ skipSync = false } = {}) {
    let syncNote = null;
    let skippedThisRun = 0;

    if (!skipSync) {
      const syncRes = await this.reportNow({ dryRun: false, waitForQuotaSync: false });
      skippedThisRun = Number(syncRes.records_skipped_other_account || 0);
      if (!syncRes.ok) {
        syncNote = `本地增量同步失败（${syncRes.error}），以下为服务端已有数据`;
      } else if (syncRes.reported) {
        syncNote = `已先同步本地新增 ${syncRes.raw_records_parsed} 条记录（约 ${syncRes.estimated_equivalent_points} pt）${
          skippedThisRun > 0 ? `，已跳过非车队号记录 ${skippedThisRun} 条` : ""
        }`;
      } else {
        syncNote =
          skippedThisRun > 0
            ? `本地新增 ${skippedThisRun} 条非车队号记录已自动跳过，已发送在线心跳`
            : "本地暂无新增记录，已发送在线心跳";
      }
    }

    if (!this.config.apiToken) {
      throw new Error("未配置 USAGE_API_TOKEN，无法查询个人额度");
    }

    const tzOffset = -new Date().getTimezoneOffset();
    const data = await fetchJson(
      `${this.config.serverUrl}/api/my-usage?tz_offset_minutes=${tzOffset}`,
      {
        method: "GET",
        headers: {
          "X-API-Token": this.config.apiToken,
        },
      },
      this.config.timeoutMs
    );

    const boundHash = this.getEffectiveBoundEmailHash();
    const localMeta = {
      account_filter_enabled: Boolean(boundHash || data?.member?.account_filter_enabled),
      account_status: this.accountTracker.getAccountStatus(boundHash),
      account_modes: this.accountTracker.getModes(),
      records_skipped_this_run: skippedThisRun,
      records_skipped_total: this.totalRecordsSkippedOtherAccount,
    };

    this._updateStatusCacheSafe(buildCachePatchFromMyUsage(data, localMeta));

    return { data, syncNote, localMeta };
  }

  getStatus() {
    const existingDirs = this.config.logDirs.filter((d) => fs.existsSync(d));
    const boundHash = this.getEffectiveBoundEmailHash();
    return {
      running: this._running,
      client_type: this.config.clientType,
      client_version: CLIENT_VERSION,
      server_url: this.config.serverUrl,
      log_dirs: this.config.logDirs,
      existing_log_dirs: existingDirs,
      state_file: this.config.stateFile,
      status_cache_file: this.config.statusCacheFile,
      device_name: this.config.deviceName,
      poll_interval_seconds: this.config.pollInterval,
      account_poll_interval_seconds: this.config.accountPollInterval,
      token_configured: Boolean(this.config.apiToken),
      account_filter_enabled: Boolean(boundHash),
      account_status: this.accountTracker.getAccountStatus(boundHash),
      account_modes: this.accountTracker.getModes(),
      records_skipped_other_account: this.totalRecordsSkippedOtherAccount,
      last_run_skipped_other_account: this.lastRunSkippedOtherAccount,
      official_quota_sync: this.quotaSync.getStatus(),
      started_at: this.startedAt,
      last_report_at: this.lastReportAt,
      total_report_runs: this.totalReportRuns,
      total_records_reported: this.totalRecordsReported,
      total_equivalent_points: this.totalEquivalentPoints,
      error_count: this.errorCount,
      last_error: this.lastError,
    };
  }
}

function fmtNum(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtModeCn(mode) {
  return { carpool: "车队号", other: "已切他号", unknown: "未知" }[mode] || String(mode || "未知");
}

function fmtResetBrief(resetIso) {
  if (!resetIso) return "满额/未计时";
  const ts = Date.parse(resetIso);
  if (Number.isNaN(ts) || new Date(ts).getUTCFullYear() <= 1970) return "满额/未计时";
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return `重置 ${resetIso}`;
  const totalMins = Math.ceil(diffMs / 60000);
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${days}天${hours}h后重置（${resetIso}）`;
  if (hours > 0) return `${hours}h${mins}m后重置（${resetIso}）`;
  return `${Math.max(1, mins)}m后重置（${resetIso}）`;
}

export function formatMyUsageChineseReport(data, syncNote = null, localMeta = null) {
  const m = data.member || {};
  const g = data.group || {};
  const w5 = data.windows?.rolling_5h || {};
  const wt = data.windows?.today || {};
  const w7 = data.windows?.rolling_7d || {};
  const over = data.overage || {};

  const lines = [];
  lines.push(`【${g.name || "家庭组"} · 我的反重力额度报告（${m.seat_code || "本车位"}）】`);
  if (syncNote) lines.push(`同步状态：${syncNote}`);
  lines.push(
    `状态：${over.is_overage ? `⚠ 触发超额提醒（${(over.reasons || []).join("；")}）` : "✓ 用量均衡正常"}`
  );
  if (localMeta) {
    if (localMeta.account_filter_enabled) {
      const dm = fmtModeCn(localMeta.account_modes?.desktop);
      const cm = fmtModeCn(localMeta.account_modes?.cli);
      const skippedPart =
        localMeta.records_skipped_this_run > 0
          ? `，本次跳过非车队记录 ${localMeta.records_skipped_this_run} 条`
          : "";
      lines.push(`账号过滤：已启用（桌面：${dm} / CLI：${cm}${skippedPart}）`);
    } else {
      lines.push("账号过滤：未启用（全量统计）");
    }
  }
  if (m.expires_at) lines.push(`车位到期日：${m.expires_at}`);
  lines.push("");

  const fmtWin = (w) => {
    const budgetPart =
      w.group_budget_points != null
        ? ` / 参考预算 ${w.group_budget_points} pt（全车已用 ${w.group_budget_used_pct ?? 0}%）`
        : "";
    return [
      `▸ ${w.label || ""}：我的消耗 ${Number(w.my_equivalent_points || 0).toFixed(1)} pt（占全车 ${Number(
        w.share_pct || 0
      ).toFixed(1)}%）`,
      `  Token：输入 ${fmtNum(w.my_input_tokens)} / 输出 ${fmtNum(w.my_output_tokens)}${
        w.my_thinking_tokens ? ` / 思考 ${fmtNum(w.my_thinking_tokens)}` : ""
      }${w.my_cache_read_tokens ? ` / 缓存 ${fmtNum(w.my_cache_read_tokens)}` : ""}（${w.my_turns || 0} 轮）`,
      `  全车累计：${Number(w.group_total_equivalent_points || 0).toFixed(1)} pt${budgetPart}`,
    ].join("\n");
  };

  lines.push(fmtWin(w5));
  lines.push(fmtWin(wt));
  lines.push(fmtWin(w7));

  const models5h = w5.my_models || [];
  if (models5h.length > 0) {
    lines.push("");
    lines.push(
      `近 5h 主要模型：${models5h
        .slice(0, 5)
        .map((md) => `${md.model} ${Number(md.equivalent_points).toFixed(1)}pt(${md.turns}轮)`)
        .join("、")}`
    );
  }

  const official = data.pool_snapshots?.official_latest || null;
  const g5 = official?.gemini?.["5h"];
  const gw = official?.gemini?.weekly;
  const t5 = official?.third_party?.["5h"];
  const tw = official?.third_party?.weekly;

  if (g5 || gw || t5 || tw) {
    lines.push("");
    lines.push("本车官方实时池子水位：");
    if (g5 || gw) {
      const parts = [];
      if (g5) parts.push(`5h 剩余 ${g5.remaining_pct}%（${fmtResetBrief(g5.reset_time)}）`);
      if (gw) parts.push(`每周剩余 ${gw.remaining_pct}%（${fmtResetBrief(gw.reset_time)}）`);
      lines.push(`  - Gemini 池：${parts.join(" | ")}`);
    }
    if (t5 || tw) {
      const parts = [];
      if (t5) parts.push(`5h 剩余 ${t5.remaining_pct}%（${fmtResetBrief(t5.reset_time)}）`);
      if (tw) parts.push(`每周剩余 ${tw.remaining_pct}%（${fmtResetBrief(tw.reset_time)}）`);
      lines.push(`  - Claude & GPT 池：${parts.join(" | ")}`);
    }
  } else {
    const snapG = data.latest_pool_snapshots?.gemini;
    const snapT = data.latest_pool_snapshots?.third_party;
    if (snapG || snapT) {
      const snapParts = [];
      if (snapG) snapParts.push(`Gemini 池剩余 ${snapG.remaining_pct}%`);
      if (snapT) snapParts.push(`第三方池剩余 ${snapT.remaining_pct}%`);
      lines.push(`官方池子最新快照：${snapParts.join(" | ")}`);
    }
  }

  lines.push("");
  lines.push(`本车脱敏公平看板：${g.share_url || g.share_path || ""}`);
  lines.push(
    "（透明承诺：仅统计模型名与 Token 数字，切号过滤仅在本地做 SHA-256 哈希比对，绝不上传其他私人邮箱、对话正文、思考过程或任何凭证。）"
  );
  return lines.join("\n");
}

function normalizeWindowStruct(win, defaultLabel) {
  const w = win || {};
  const models = Array.isArray(w.my_models)
    ? w.my_models.map((md) => ({
        model: String(md.model || "unknown"),
        pool: md.pool === "third_party" ? "third_party" : "gemini",
        equivalent_points: Number(md.equivalent_points || 0),
        turns: Number(md.turns || 0),
      }))
    : [];
  return {
    label: String(w.label || defaultLabel),
    my_equivalent_points: Number(w.my_equivalent_points || 0),
    share_pct: Number(w.share_pct || 0),
    my_turns: Number(w.my_turns || 0),
    my_input_tokens: Number(w.my_input_tokens || 0),
    my_output_tokens: Number(w.my_output_tokens || 0),
    my_thinking_tokens: Number(w.my_thinking_tokens || 0),
    my_cache_read_tokens: Number(w.my_cache_read_tokens || 0),
    my_models: models,
    group_total_equivalent_points: Number(w.group_total_equivalent_points || 0),
    group_budget_points: w.group_budget_points != null ? Number(w.group_budget_points) : null,
    group_budget_used_pct: w.group_budget_used_pct != null ? Number(w.group_budget_used_pct) : null,
    overage: Boolean(w.overage),
  };
}

/**
 * Build strictly sanitized `structuredContent` consumed by the Antigravity 2.0 MCP App UI.
 */
export function buildDashboardStructuredContent(data, syncNote = null, localMeta = null, collectorStatus = null) {
  const m = data?.member || {};
  const g = data?.group || {};
  const over = data?.overage || {};
  const official = data?.pool_snapshots?.official_latest || {};
  const fallbackLatest = data?.pool_snapshots?.latest || data?.latest_pool_snapshots || {};

  const seats = Array.isArray(data?.group_seats)
    ? data.group_seats.map((s) => ({
        seat_code: String(s.seat_code || ""),
        is_me: Boolean(s.is_me),
        online: Boolean(s.online),
        points_5h: Number(s.points_5h || 0),
        share_pct_5h: Number(s.share_pct_5h || 0),
        points_7d: Number(s.points_7d || 0),
        share_pct_7d: Number(s.share_pct_7d || 0),
        account_status: String(s.account_status || "unknown"),
      }))
    : [];

  return {
    version: CLIENT_VERSION,
    fetched_at: data?.generated_at || utcNowIso(),
    sync_note: syncNote || null,
    member: {
      seat_code: String(m.seat_code || "本车位"),
      status: String(m.status || "active"),
      expires_at: m.expires_at || null,
      account_filter_enabled: Boolean(localMeta?.account_filter_enabled ?? m.account_filter_enabled),
      max_points_5h: m.max_points_5h != null ? Number(m.max_points_5h) : null,
      max_points_7d: m.max_points_7d != null ? Number(m.max_points_7d) : null,
    },
    group: {
      name: String(g.name || "家庭组"),
      plan_tier: String(g.plan_tier || "ultra_20x"),
      seat_limit: Number(g.seat_limit || 0),
      active_member_count: Number(g.active_member_count || 0),
      budget_points_5h: g.budget_points_5h != null ? Number(g.budget_points_5h) : null,
      budget_points_7d: g.budget_points_7d != null ? Number(g.budget_points_7d) : null,
      overage_share_pct: g.overage_share_pct != null ? Number(g.overage_share_pct) : null,
      share_path: g.share_path || null,
      share_url: g.share_url || null,
    },
    overage: {
      is_overage: Boolean(over.is_overage),
      reasons: Array.isArray(over.reasons) ? over.reasons.map(String) : [],
    },
    windows: {
      rolling_5h: normalizeWindowStruct(data?.windows?.rolling_5h, "近 5 小时"),
      today: normalizeWindowStruct(data?.windows?.today, "今日"),
      rolling_7d: normalizeWindowStruct(data?.windows?.rolling_7d, "近 7 天"),
    },
    group_seats: seats,
    official_pools: {
      gemini: {
        "5h": official?.gemini?.["5h"] || null,
        weekly: official?.gemini?.weekly || null,
      },
      third_party: {
        "5h": official?.third_party?.["5h"] || null,
        weekly: official?.third_party?.weekly || null,
      },
      fallback_latest: {
        gemini: fallbackLatest?.gemini || null,
        third_party: fallbackLatest?.third_party || null,
      },
    },
    account: {
      filter_enabled: Boolean(localMeta?.account_filter_enabled ?? m.account_filter_enabled),
      account_status: String(localMeta?.account_status || "unknown"),
      desktop_mode: String(localMeta?.account_modes?.desktop || "unknown"),
      cli_mode: String(localMeta?.account_modes?.cli || "unknown"),
      records_skipped_this_run: Number(localMeta?.records_skipped_this_run || 0),
      records_skipped_total: Number(localMeta?.records_skipped_total || 0),
    },
    collector: {
      running: Boolean(collectorStatus?.running),
      client_version: CLIENT_VERSION,
      last_report_at: collectorStatus?.last_report_at || null,
      error_count: Number(collectorStatus?.error_count || 0),
      last_error: collectorStatus?.last_error || null,
      poll_interval_seconds: Number(collectorStatus?.poll_interval_seconds || 300),
      official_quota_sync_status: collectorStatus?.official_quota_sync?.last_status || "never",
      official_quota_last_sync_at: collectorStatus?.official_quota_sync?.last_sync_at || null,
    },
  };
}
