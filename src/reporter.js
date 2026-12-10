/**
 * HTTP usage reporter, heartbeat client, dual-surface account filter coordinator,
 * official quota auto-sync, self-usage query, and background poller.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireStateLock, tryAcquireStateLock } from "./state-lock.js";
import {
  expandHome,
  loadStateFile,
  resolveLogDirs,
  saveStateFile,
  scanHistory,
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
  POOL_LABELS,
  QUOTA_SHARE_HINT,
  fmtAccountModeCn,
  fmtPctInt,
  fmtQuotaPct,
  fmtRemaining,
  fmtShare,
  isQuotaShareLive,
  quotaShareLevel,
} from "./display-format.js";
import { ORCA_SURFACE, OTHER_AGY_SURFACE, discoverAgyDataDirs, isSeparateDataDirRecordAllowed } from "./agy-data-dirs.js";
import { cliAccountHashAt } from "./cli-auth-timeline.js";
import { getDeviceId } from "./device-id.js";
import {
  buildCachePatchFromMyUsage,
  resolveStatusCachePath,
  snapshotsArrayToOfficialLatest,
  writeStatusCache,
} from "./status-cache.js";

export const CLIENT_VERSION = "2.2.0";
export const CLIENT_TYPE = "mcp-node";
export const DEFAULT_ACCOUNT_POLL_INTERVAL = 15;
/** How far back a one-time backfill reaches (one weekly quota window). */
const BACKFILL_DAYS = 7;
// Parts of a computer that are backfilled separately (see backfillNow).
const BACKFILL_SCOPES = ["separate", "desktop", "cli"];
const SCOPE_LABELS = { desktop: "桌面版", cli: "命令行", separate: "Orca 等其他程序" };
const DISCOVERY_TTL_MS = 10 * 60 * 1000;

export function loadReporterConfig(overrides = {}, env = process.env) {
  const serverUrl = String(overrides.serverUrl ?? env.USAGE_SERVER_URL ?? "http://127.0.0.1:8787")
    .trim()
    .replace(/\/+$/, "");
  const apiToken = String(overrides.apiToken ?? env.USAGE_API_TOKEN ?? "").trim();
  const logDirs = resolveLogDirs(env, overrides.logDirs);
  // With the default folders, also look for agy data folders of other programs.
  const explicitDirs =
    (Array.isArray(overrides.logDirs) && overrides.logDirs.length > 0) ||
    Boolean(env.ANTIGRAVITY_LOG_DIRS && env.ANTIGRAVITY_LOG_DIRS.trim()) ||
    Boolean(env.ANTIGRAVITY_LOG_DIR && env.ANTIGRAVITY_LOG_DIR.trim());
  const autoDiscoverDirs = overrides.autoDiscoverDirs ?? (!explicitDirs && env.ANTIGRAVITY_DISCOVER_DIRS !== "0");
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
  const deviceId = String(overrides.deviceId ?? "").trim() || null;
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
  // A fresh install backfills its pre-install usage (since the member's join date) on its own.
  const autoBackfill =
    overrides.autoBackfill !== undefined ? Boolean(overrides.autoBackfill) : parseBoolEnv(env.USAGE_AUTO_BACKFILL, true);
  const quotaSyncRaw =
    overrides.quotaSyncInterval ?? env.USAGE_QUOTA_SYNC_INTERVAL ?? String(DEFAULT_QUOTA_SYNC_INTERVAL);
  const quotaSyncInterval = Math.max(10, parseInt(String(quotaSyncRaw), 10) || DEFAULT_QUOTA_SYNC_INTERVAL);
  const agyBinPath = overrides.agyBinPath ?? (env.AGY_BIN_PATH ? env.AGY_BIN_PATH.trim() : null);

  return {
    serverUrl,
    apiToken,
    logDirs,
    autoDiscoverDirs,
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
    autoBackfill,
    deviceId,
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
    // True once the server has told us (at least once in this process) whether a carpool
    // email is bound, or answered 404 (pre-V2.1 backend without account filtering).
    this._clientConfigResolved = false;
    this._lastClientConfigError = null;

    this.startedAt = null;
    this.lastReportAt = null;
    this.lastError = null;
    this.errorCount = 0;
    this.totalReportRuns = 0;
    this.totalRecordsReported = 0;
    this.totalRecordsSkippedOtherAccount = 0;
    this.lastRunSkippedOtherAccount = 0;
    this.totalEquivalentPoints = 0;
    this._lastShareRefreshMs = 0;
    this._discoverAgyDataDirs = deps.discoverAgyDataDirs || discoverAgyDataDirs;
    this._discoveredDirs = null; // { at, dirs }
  }

  isRunning() {
    return this._running;
  }

  async _refreshQuotaShareCacheIfDue() {
    const intervalMs = Math.max(0, Number(this.config.shareRefreshSeconds ?? 300)) * 1000;
    if (!intervalMs || !this.config.apiToken || !this.config.statusCacheFile) return;
    if (Date.now() - this._lastShareRefreshMs < intervalMs) return;
    this._lastShareRefreshMs = Date.now();
    try {
      const tzOffset = -new Date().getTimezoneOffset();
      const data = await fetchJson(
        `${this.config.serverUrl}/api/my-usage?tz_offset_minutes=${tzOffset}`,
        { method: "GET", headers: { "X-API-Token": this.config.apiToken } },
        this.config.timeoutMs
      );
      const patch = buildCachePatchFromMyUsage(data, null);
      // Account fields come from the local tracker, not from this background refresh.
      delete patch.account_status;
      this._updateStatusCacheSafe(patch);
    } catch {
      // Best effort: the next cycle tries again.
    }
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
      this._clientConfigResolved = true;
      this._lastClientConfigError = null;
      this._lastClientConfigFetchMs = Date.now();
      this._serverBoundEmailHash = normalizeEmailHash(data?.bound_email_hash);
      this._backfillSince = typeof data?.backfill_since === "string" ? data.backfill_since : null;
      this._joinedAt = typeof data?.joined_at === "string" ? data.joined_at : null;
      return data;
    } catch (err) {
      if (err?.status === 404) {
        // Older V2.0 backend without /api/client-config: account filtering does not exist there.
        this._clientConfigResolved = true;
        this._lastClientConfigError = null;
      } else {
        // Transient failure: keep the last known binding (if any) for this process.
        this._lastClientConfigError = err?.message || String(err);
      }
      return null;
    }
  }

  /**
   * Fail closed: if we have never learned whether this seat has a bound carpool email,
   * uploading now could count a personal account's usage against the carpool.
   */
  _accountBindingUnknown() {
    return !this.getEffectiveBoundEmailHash() && !this._clientConfigResolved;
  }

  _lockWaitMs() {
    return this.config.timeoutMs * 2 + 5000;
  }

  async _postReport(body, batchId) {
    return fetchJson(
      `${this.config.serverUrl}/api/report`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-API-Token": this.config.apiToken,
          // Same key on every retry of the same batch, so the server can drop duplicates.
          "Idempotency-Key": batchId,
        },
        body: JSON.stringify(body),
      },
      this.config.timeoutMs
    );
  }

  /**
   * Upload the batch stored in `state.pending_batch` (if any) and only then advance offsets.
   * Must be called while holding the state lock.
   */
  async _flushPendingBatch(accountWindows = null) {
    const st = loadStateFile(this.config.stateFile);
    const pending = st.pending_batch;
    if (!pending || typeof pending !== "object" || !pending.id || !pending.body) {
      return { ok: true, sent: false, records: 0, rawRecords: 0, points: 0 };
    }

    let serverResponse;
    try {
      serverResponse = await this._postReport(pending.body, pending.id);
    } catch (err) {
      if (err?.status === 409) {
        // Server already has this batch (idempotency hit): treat as delivered.
        serverResponse = err.body || {};
      } else {
        return { ok: false, sent: false, records: 0, rawRecords: 0, points: 0, error: err?.message || String(err) };
      }
    }

    const cur = loadStateFile(this.config.stateFile);
    if (pending.files && typeof pending.files === "object") cur.files = pending.files;
    if (pending.baseline_at) cur.baseline_at = pending.baseline_at;
    if (accountWindows) cur.account_windows = accountWindows;
    delete cur.pending_batch;
    saveStateFile(this.config.stateFile, cur);

    const recordsCount = Array.isArray(pending.body.records) ? pending.body.records.length : 0;
    return {
      ok: true,
      sent: true,
      records: recordsCount,
      rawRecords: Number(pending.raw_records || 0),
      points: Number(pending.points || 0),
      serverResponse,
    };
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
      // Read-modify-write of state.json must not interleave with another process's report,
      // or it could roll offsets back. If the lock is busy, skip: the next report run
      // persists account_windows from this same in-memory tracker anyway.
      let release = null;
      try {
        release = tryAcquireStateLock(this.config.stateFile);
        if (release) {
          const curState = loadStateFile(this.config.stateFile);
          curState.account_windows = pollRes.account_windows;
          saveStateFile(this.config.stateFile, curState);
        }
      } catch {
        // Ignore transient state save errors during background account polling.
      } finally {
        if (release) release();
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

  /** This computer's stable id (see device-id.js). */
  getDeviceId() {
    if (!this._deviceId) {
      this._deviceId = this.config.deviceId || getDeviceId({ stateDir: path.dirname(this.config.stateFile) });
    }
    return this._deviceId;
  }

  /**
   * Which account Desktop and the CLI are signed in with right now, compared with this
   * seat's bound carpool email (only modes, never an email). Used by the install command
   * to warn when usage on this computer would not be counted.
   */
  async checkSignedInAccount() {
    if (!this.config.apiToken) return { ok: false, error: "没有配置 Token" };
    const cfg = await this.refreshClientConfig({ force: true });
    if (!cfg && !this._clientConfigResolved) {
      return { ok: false, error: this._lastClientConfigError || "连不上服务端" };
    }
    if (!this.getEffectiveBoundEmailHash()) return { ok: true, bound: false };
    const res = await this.pollAccountState({ persist: false, reportChanges: false });
    return { ok: true, bound: true, desktop_mode: res.desktop_mode, cli_mode: res.cli_mode };
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.startedAt = utcNowIso();

    // Run an initial report asynchronously without blocking MCP handshake; a new install
    // then backfills its pre-install usage on its own.
    this.reportNow({ dryRun: false, waitForQuotaSync: false })
      .then(() => this.autoBackfillIfDue())
      .catch(() => {});

    this._timer = setInterval(() => {
      this.reportNow({ dryRun: false, waitForQuotaSync: false })
        .then(() => this.autoBackfillIfDue())
        .catch(() => {});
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

  /**
   * Backfill on its own once, on a fresh install only. Retried at most every 30 minutes
   * while it fails (e.g. offline); a computer that cannot backfill is left alone.
   */
  async autoBackfillIfDue({ now = Date.now() } = {}) {
    if (!this.config.apiToken || !this.config.autoBackfill) return null;
    const st = loadStateFile(this.config.stateFile);
    if (!st.baseline_fresh || st.backfill_done_at) return null;
    if (this._lastAutoBackfillAt && now - this._lastAutoBackfillAt < 30 * 60 * 1000) return null;
    this._lastAutoBackfillAt = now;
    const res = await this.backfillNow({ auto: true });
    this.lastBackfill = res;
    return res;
  }

  /**
   * One-time upload of what this computer used before the plugin was installed here (the
   * first run marks that history and never uploads it): from the member's join date, as
   * the server's client-config says, or the last `days` days on older servers.
   *
   * Safe to run once per computer: only a fresh install qualifies (an upgraded state may
   * have uploaded older history), the server keeps only rows older than anything this
   * device reported and refuses a second backfill from the same device. Account check:
   * Orca / other agy folders by their own login logs; Desktop / CLI history cannot be
   * checked line by line, so it counts only while that surface is signed in to the
   * carpool account now.
   */
  async backfillNow({ dryRun = false, days = BACKFILL_DAYS, auto = false } = {}) {
    const fail = (error, extra = {}) => ({ ok: false, dry_run: Boolean(dryRun), backfill: true, error, ...extra });
    if (!dryRun && !this.config.apiToken) return fail("未配置 USAGE_API_TOKEN，无法补报");

    let st = loadStateFile(this.config.stateFile);
    if (st.backfill_done_at) return fail(`这台电脑已经在 ${st.backfill_done_at} 补报过一次，不能再补`);
    // Upgraded from an older plugin: its earlier reports may carry another name and no
    // device id, so the server only keeps what is older than this member's first report
    // from any computer. Only when asked for by hand.
    const upgraded = Boolean(st.baseline_at && !st.baseline_fresh);
    if (upgraded && auto) {
      return fail("这台电脑的插件是从旧版本升级来的，不会自动补报；需要的话运行 antigravity-usage-mcp --backfill");
    }
    if (!st.baseline_at && !dryRun) {
      // Never ran here yet: run once so history and normal reports split at one moment.
      const first = await this.reportNow();
      if (!first.ok) return fail(`第一次上报失败：${first.error}`);
      st = loadStateFile(this.config.stateFile);
      if (!st.baseline_at || !st.baseline_fresh) return fail("这台电脑不是全新安装，不能补报");
    }

    if (this.config.apiToken) await this.refreshClientConfig({ force: true });
    if (this.config.apiToken && this._accountBindingUnknown()) {
      return fail(`无法从服务端获取车队绑定配置（${this._lastClientConfigError || "未知错误"}），稍后再试`);
    }
    const boundHash = this.getEffectiveBoundEmailHash();
    const pollRes = await this.pollAccountState({ persist: false, reportChanges: false });

    // Each part of the computer is backfilled once; a part whose history cannot be told
    // apart yet (Desktop / CLI not on the carpool account now) waits for a later try.
    const scopesDone = { ...(st.backfill_scopes_done || {}) };
    const pending = BACKFILL_SCOPES.filter((sc) => !scopesDone[sc]);
    const waiting = { desktop: 0, cli: 0 };
    let otherAccount = 0;
    const cliLogDir = this.accountTracker.cliFallbackLogDir;
    const accountFilter = (surface, ts, filePath) => {
      const scope = surface === "desktop" || surface === "cli" ? surface : "separate";
      if (!pending.includes(scope)) return false;
      if (!boundHash) return true;
      if (scope === "separate") {
        const ok =
          surface === ORCA_SURFACE || surface === OTHER_AGY_SURFACE
            ? isSeparateDataDirRecordAllowed(filePath, ts, boundHash)
            : true;
        if (!ok) otherAccount += 1;
        return ok;
      }
      if (scope === "cli") {
        // The CLI's own logs say which account each run used.
        const atTime = cliAccountHashAt(cliLogDir, Date.parse(String(ts || "")));
        if (atTime) {
          if (atTime !== boundHash) otherAccount += 1;
          return atTime === boundHash;
        }
        if (pollRes.cli_mode === "carpool") return true;
        waiting.cli += 1;
        return false;
      }
      // Desktop keeps no sign-in log: its history counts only while it is on the carpool account.
      if (pollRes.desktop_mode === "carpool") return true;
      waiting.desktop += 1;
      return false;
    };

    const until = st.baseline_at || utcNowIso();
    const fallbackSince = new Date(Date.now() - days * 86_400_000).toISOString().replace(/\.\d{3}Z$/, "Z");
    const since = this._backfillSince && Number.isFinite(Date.parse(this._backfillSince)) ? this._backfillSince : fallbackSince;
    const scan = scanHistory({ logDirs: this.getScanLogDirs(), since, until, accountFilter });
    const sendScopes = pending.filter((sc) => !(waiting[sc] > 0));
    const waitingScopes = pending.filter((sc) => waiting[sc] > 0);
    const summary = {
      since,
      until,
      joined_at: this._joinedAt || null,
      files_with_history: scan.files_with_history,
      raw_records_parsed: scan.raw_records_parsed,
      // Made with another account (not counting parts that are waiting or already done).
      records_skipped_other_account: otherAccount,
      records_waiting: waiting.desktop + waiting.cli,
      aggregated_buckets: scan.aggregated_buckets,
      total_turns: scan.total_turns,
      estimated_equivalent_points: scan.estimated_equivalent_points,
      models: scan.models,
      account_filter_enabled: Boolean(boundHash),
      account_modes: { desktop: pollRes.desktop_mode, cli: pollRes.cli_mode },
      scopes: sendScopes,
      waiting_scopes: waitingScopes,
      upgraded,
    };
    if (dryRun) return { ok: true, dry_run: true, backfill: true, reported: false, ...summary };
    if (sendScopes.length === 0) {
      return fail(`${waitingScopes.map((sc) => SCOPE_LABELS[sc]).join("和")}现在没登录车队号，这部分先不补报；换成车队号以后插件会自动补报`, {
        deferred: true,
        ...summary,
      });
    }

    const release = await acquireStateLock(this.config.stateFile, { waitMs: this._lockWaitMs() });
    if (!release) return fail("插件正在上报，稍后再试");
    const markDone = (scopes) => {
      const cur = loadStateFile(this.config.stateFile);
      const doneAt = utcNowIso();
      cur.backfill_scopes_done = { ...(cur.backfill_scopes_done || {}) };
      for (const sc of scopes) cur.backfill_scopes_done[sc] = doneAt;
      if (BACKFILL_SCOPES.every((sc) => cur.backfill_scopes_done[sc])) cur.backfill_done_at = doneAt;
      delete cur.backfill_batch;
      delete cur.backfill_batch_id;
      saveStateFile(this.config.stateFile, cur);
    };
    try {
      if (scan.aggregated_records.length === 0) {
        // Nothing from before the install in these parts: done, so they are not looked for again.
        markDone(sendScopes);
        return { ok: true, dry_run: false, backfill: true, reported: false, accepted: 0, ...summary };
      }
      const cur = loadStateFile(this.config.stateFile);
      const scopeKey = sendScopes.join(",");
      // Kept until the server confirms, so a retry after a lost response is counted once.
      if (!cur.backfill_batch || cur.backfill_batch.scopes !== scopeKey) {
        const legacyId = scopeKey === BACKFILL_SCOPES.join(",") ? cur.backfill_batch_id : null;
        cur.backfill_batch = { id: legacyId || `backfill-${crypto.randomUUID()}`, scopes: scopeKey };
        delete cur.backfill_batch_id;
        saveStateFile(this.config.stateFile, cur);
      }
      const body = {
        device_name: this.config.deviceName,
        device_id: this.getDeviceId(),
        client_type: this.config.clientType,
        client_version: CLIENT_VERSION,
        backfill: true,
        backfill_scopes: sendScopes,
        backfill_upgraded: upgraded,
        refresh_heartbeat: false,
        records: scan.aggregated_records,
      };
      let res;
      try {
        res = await this._postReport(body, cur.backfill_batch.id);
      } catch (err) {
        if (err?.status === 409) {
          markDone(sendScopes);
          return fail(err?.body?.detail || "这台电脑已经补报过一次，不能再补", summary);
        }
        return fail(`补报失败（可以稍后重试）：${err?.message || String(err)}`, summary);
      }
      markDone(sendScopes);
      return {
        ok: true,
        dry_run: false,
        backfill: true,
        reported: true,
        accepted: Number(res?.accepted || 0),
        dropped: Number(res?.dropped || 0),
        ...summary,
      };
    } finally {
      release();
    }
  }

  /**
   * Folders to scan: the configured ones plus agy data folders other programs made
   * (looked up again every few minutes, so a newly installed tool is picked up).
   */
  getScanLogDirs() {
    if (!this.config.autoDiscoverDirs) return this.config.logDirs;
    const now = Date.now();
    if (!this._discoveredDirs || now - this._discoveredDirs.at > DISCOVERY_TTL_MS) {
      let found = [];
      try {
        found = this._discoverAgyDataDirs({
          exclude: this.config.logDirs.map((d) => (path.basename(d) === "brain" ? path.dirname(d) : d)),
        });
      } catch {
        found = [];
      }
      this._discoveredDirs = { at: now, dirs: found.map((d) => path.join(d, "brain")) };
    }
    return [...this.config.logDirs, ...this._discoveredDirs.dirs];
  }

  async _executeReport({ dryRun, fromBeginning, waitForQuotaSync = true }) {
    const baseFail = (errMsg, extra = {}) => {
      this.errorCount += 1;
      this.lastError = errMsg;
      return {
        ok: false,
        dry_run: Boolean(dryRun),
        reported: false,
        error: errMsg,
        log_dirs: this.getScanLogDirs(),
        ...extra,
      };
    };

    // Re-scanning from the beginning and *uploading* would count all history a second time.
    if (fromBeginning && !dryRun) {
      return baseFail("from_beginning 只能配合 dry_run 使用：真实上报时从头扫描会把全部历史用量重复计入车队");
    }

    if (!dryRun && this.config.apiToken) {
      await this.refreshClientConfig({ force: true });
    }

    if (!dryRun && this.config.apiToken && this._accountBindingUnknown()) {
      return baseFail(
        `无法从服务端获取车队绑定配置（${this._lastClientConfigError || "未知错误"}），为避免把私人账号用量计入车队，本次暂停上报，稍后自动重试`
      );
    }

    const boundHash = this.getEffectiveBoundEmailHash();
    const pollRes = await this.pollAccountState({
      persist: false,
      reportChanges: !dryRun && Boolean(this.config.apiToken),
    });

    const accountFilter = boundHash
      ? {
          isTimestampAllowed: (surface, ts, filePath) => {
            if (surface === ORCA_SURFACE || surface === OTHER_AGY_SURFACE) {
              return isSeparateDataDirRecordAllowed(filePath, ts, boundHash);
            }
            if (surface === "cli") {
              // The CLI logs which account each run used: judge by when, even if the plugin
              // was not running then.
              const atTime = cliAccountHashAt(this.accountTracker.cliFallbackLogDir, Date.parse(String(ts || "")));
              if (atTime) return atTime === boundHash;
            }
            return this.accountTracker.isTimestampAllowed(surface, ts, boundHash);
          },
        }
      : null;

    const runScan = () => {
      const scan = scanIncremental({
        logDirs: this.getScanLogDirs(),
        stateFile: this.config.stateFile,
        fromBeginning,
        accountFilter,
        baselineIfFresh: !fromBeginning,
      });
      scan.new_state.account_windows = pollRes.account_windows;
      return scan;
    };

    const buildSummary = (scan) => ({
      files_discovered: scan.files_discovered,
      files_skipped_mirrors: scan.files_skipped_mirrors,
      files_with_new_bytes: scan.files_with_new_bytes,
      files_baselined: scan.files_baselined,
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
    });

    if (dryRun) {
      const scan = runScan();
      return {
        ok: true,
        dry_run: true,
        reported: false,
        heartbeat_sent: false,
        log_dirs: this.getScanLogDirs(),
        ...buildSummary(scan),
      };
    }

    if (!this.config.apiToken) {
      return baseFail("未配置 USAGE_API_TOKEN，无法向服务端上报");
    }

    // Only one process (Desktop / each agy CLI session) may scan + upload + save at a time.
    const release = await acquireStateLock(this.config.stateFile, { waitMs: this._lockWaitMs() });
    if (!release) {
      return {
        ok: true,
        dry_run: false,
        reported: false,
        heartbeat_sent: false,
        skipped: "lock_busy",
        log_dirs: this.getScanLogDirs(),
      };
    }

    let scan;
    let serverResponse;
    let pendingFlushed = { sent: false, records: 0, rawRecords: 0, points: 0 };
    try {
      // 1. Deliver a batch left over from a previous run (e.g. response timed out).
      pendingFlushed = await this._flushPendingBatch(pollRes.account_windows);
      if (!pendingFlushed.ok) {
        return baseFail(`补发上次未确认的上报批次失败：${pendingFlushed.error}`);
      }

      // 2. Scan new bytes. Offsets only advance after the server confirms.
      scan = runScan();

      if (scan.aggregated_records.length > 0) {
        const pending = {
          id: crypto.randomUUID(),
          created_at: utcNowIso(),
          raw_records: scan.raw_records_parsed,
          points: scan.estimated_equivalent_points,
          body: {
            device_name: this.config.deviceName,
            device_id: this.getDeviceId(),
            client_type: this.config.clientType,
            client_version: CLIENT_VERSION,
            desktop_mode: pollRes.desktop_mode,
            cli_mode: pollRes.cli_mode,
            account_status: pollRes.account_status,
            records: scan.aggregated_records,
          },
          files: scan.new_state.files,
          baseline_at: scan.new_state.baseline_at || null,
        };
        // Write the outbox first, so a lost response is retried with the same batch id.
        const outbox = loadStateFile(this.config.stateFile);
        outbox.pending_batch = pending;
        outbox.account_windows = pollRes.account_windows;
        saveStateFile(this.config.stateFile, outbox);

        const sent = await this._flushPendingBatch(pollRes.account_windows);
        if (!sent.ok) {
          return baseFail(sent.error);
        }
        serverResponse = sent.serverResponse;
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
        // Nothing to upload: persist offsets (skipped/baselined bytes) & account_windows.
        saveStateFile(this.config.stateFile, scan.new_state);
      }
    } catch (err) {
      return baseFail(err?.message || String(err));
    } finally {
      release();
    }

    this.lastReportAt = utcNowIso();
    this.totalReportRuns += 1;
    this.totalRecordsReported += scan.raw_records_parsed + pendingFlushed.rawRecords;
    this.lastRunSkippedOtherAccount = scan.records_skipped_other_account;
    this.totalRecordsSkippedOtherAccount += scan.records_skipped_other_account;
    this.totalEquivalentPoints = Number(
      (this.totalEquivalentPoints + scan.estimated_equivalent_points + pendingFlushed.points).toFixed(4)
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
      // Keep the status line's "我用了总额度 X%" fresh without the user asking.
      await this._refreshQuotaShareCacheIfDue();
    } else {
      quotaPromise.catch(() => {});
      quotaSyncRes = { ok: true, synced: false, status: "triggered_async" };
    }

    return {
      ok: true,
      dry_run: false,
      reported: scan.aggregated_records.length > 0,
      heartbeat_sent: true,
      pending_batch_resent: pendingFlushed.sent,
      pending_batch_records: pendingFlushed.records,
      log_dirs: this.getScanLogDirs(),
      server_response: serverResponse,
      official_quota_sync: quotaSyncRes,
      ...buildSummary(scan),
    };
  }

  async fetchMyUsage({ skipSync = false } = {}) {
    let syncNote = null;
    let skippedThisRun = 0;

    if (!skipSync) {
      const syncRes = await this.reportNow({ dryRun: false, waitForQuotaSync: false });
      skippedThisRun = Number(syncRes.records_skipped_other_account || 0);
      if (syncRes.skipped === "lock_busy") {
        syncNote = "其他 Antigravity 进程正在同步本地记录，本次已跳过，以下为服务端已有数据";
      } else if (!syncRes.ok) {
        syncNote = `本地增量同步失败（${syncRes.error}），以下为服务端已有数据`;
      } else if (syncRes.reported) {
        syncNote = `已先同步本地新增 ${syncRes.raw_records_parsed} 条记录${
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
    this._lastShareRefreshMs = Date.now();

    return { data, syncNote, localMeta };
  }

  getStatus() {
    const existingDirs = this.getScanLogDirs().filter((d) => fs.existsSync(d));
    const boundHash = this.getEffectiveBoundEmailHash();
    return {
      running: this._running,
      client_type: this.config.clientType,
      client_version: CLIENT_VERSION,
      log_dirs: this.getScanLogDirs(),
      existing_log_dirs: existingDirs,
      state_file: this.config.stateFile,
      status_cache_file: this.config.statusCacheFile,
      device_name: this.config.deviceName,
      poll_interval_seconds: this.config.pollInterval,
      account_poll_interval_seconds: this.config.accountPollInterval,
      token_configured: Boolean(this.config.apiToken),
      account_filter_enabled: Boolean(boundHash),
      account_binding_known: !this._accountBindingUnknown(),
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

/**
 * Plain-language report shown when the user asks "我的额度" in chat / `--my-usage`.
 * Order: is everything OK → how much quota the car has left → how much I used.
 * Token-level details stay in structuredContent / the panel, not in this text.
 */
export function formatMyUsageChineseReport(data, syncNote = null, localMeta = null) {
  const m = data.member || {};
  const g = data.group || {};
  const over = data.overage || {};
  const wins = data.windows || {};

  const lines = [];
  lines.push(
    `【${g.name || "家庭组"} · ${m.seat_code || "本车位"}】${over.is_overage ? "⚠ 用量偏高" : "✓ 用量正常"}`
  );
  const headerIndex = lines.length - 1;
  if (over.is_overage && Array.isArray(over.reasons) && over.reasons.length > 0) {
    lines.push(`原因：${over.reasons.join("；")}`);
  }
  lines.push("");

  // 1. How much of the car's official quota is left
  const official = data.pool_snapshots?.official_latest || null;
  const poolLine = (name, pool) => {
    const parts = [];
    const five = fmtRemaining(pool?.["5h"]);
    const weekly = fmtRemaining(pool?.weekly);
    if (five) parts.push(`5 小时内${five}`);
    if (weekly) parts.push(`本周${weekly}`);
    return parts.length ? `  ${name}：${parts.join("，")}` : null;
  };
  const poolLines = official
    ? [poolLine("Gemini", official.gemini), poolLine("Claude / GPT", official.third_party)].filter(Boolean)
    : [];
  if (poolLines.length > 0) {
    lines.push("车队额度（官方剩余）：");
    lines.push(...poolLines);
  } else {
    const snapG = data.latest_pool_snapshots?.gemini;
    const snapT = data.latest_pool_snapshots?.third_party;
    const parts = [];
    if (snapG) parts.push(`Gemini 还剩 ${fmtPctInt(snapG.remaining_pct)}`);
    if (snapT) parts.push(`Claude / GPT 还剩 ${fmtPctInt(snapT.remaining_pct)}`);
    lines.push(parts.length ? `车队额度：${parts.join("，")}` : "车队额度：暂无官方数据（等 agy CLI 自动同步）");
  }
  lines.push("");

  // 2. How much of the car's total quota I used, against my fair share
  const qs = data.quota_share;
  const shareLines = [];
  let overFair = false;
  if (qs && qs.pools) {
    const fair = Number(qs.fair_share_pct || 0);
    for (const pool of ["gemini", "third_party"]) {
      const p = qs.pools[pool] || {};
      const parts = [];
      for (const [win, label] of [
        ["weekly", "本周"],
        ["5h", "这 5 小时"],
      ]) {
        const e = p[win];
        if (isQuotaShareLive(e)) {
          const level = quotaShareLevel(e.my_used_pct, fair);
          if (level === "over") overFair = true;
          const tag = level === "over" ? "（超出份额）" : level === "near" ? "（接近份额）" : "";
          parts.push(`${label} ${fmtQuotaPct(e.my_used_pct)}${tag}`);
        } else if (e && e.status === "reset") {
          parts.push(`${label}刚重置`);
        }
      }
      if (parts.length) shareLines.push(`  ${POOL_LABELS[pool]}：${parts.join("，")}`);
      const unattributed = Number(p.weekly?.unattributed_pct || 0);
      if (unattributed > 0) {
        shareLines.push(`  （${POOL_LABELS[pool]} 本周另有 ${fmtQuotaPct(unattributed)} 用量没有任何车位上报）`);
      }
    }
    if (shareLines.length) {
      const seatLimit = Number(qs.seat_limit || 0);
      lines.push(
        `我用了多少（占全车总额度${fair > 0 ? `，${seatLimit ? `${seatLimit} 人车` : ""}每人份额 ${fmtQuotaPct(fair)}` : ""}）：`
      );
      lines.push(...shareLines);
    }
  }
  if (!shareLines.length) {
    // Older server without quota_share, or no official numbers yet.
    lines.push("我用了多少（占全车用量）：");
    for (const [key, label] of [
      ["rolling_5h", "近 5 小时"],
      ["today", "今天"],
      ["rolling_7d", "近 7 天"],
    ]) {
      lines.push(`  ${label}：${fmtShare(wins[key]?.share_pct)}`);
    }
  }
  const models5h = Array.isArray(wins.rolling_5h?.my_models) ? wins.rolling_5h.my_models : [];
  if (models5h.length > 0) {
    lines.push(
      `  近 5 小时主要用在：${models5h
        .slice(0, 3)
        .map((md) => `${md.model} ${fmtShare(md.share_pct)}`)
        .join("、")}`
    );
  }
  lines.push("");
  if (shareLines.length) lines.push(QUOTA_SHARE_HINT);

  // 3. Small print
  if (localMeta) {
    if (localMeta.account_filter_enabled) {
      const dm = localMeta.account_modes?.desktop;
      const cm = localMeta.account_modes?.cli;
      const skipped =
        localMeta.records_skipped_this_run > 0
          ? `，本次已跳过 ${localMeta.records_skipped_this_run} 条非车队号记录`
          : "";
      if (dm === "carpool" && cm === "carpool") {
        lines.push(`账号：桌面端和 CLI 登录的都是车队号${skipped}`);
      } else {
        lines.push(
          `账号：桌面端 ${fmtAccountModeCn(dm)}，CLI ${fmtAccountModeCn(cm)}（非车队号的用量不计入）${skipped}`
        );
      }
    } else {
      lines.push("账号：未绑定车队邮箱，本机所有用量都计入车队");
    }
  }
  if (m.expires_at) lines.push(`车位到期：${m.expires_at}`);
  if (syncNote) lines.push(`同步：${syncNote}`);
  if (overFair && !over.is_overage) {
    lines[headerIndex] = lines[headerIndex].replace("✓ 用量正常", "⚠ 超出每人份额");
  }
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
        share_pct: Number(md.share_pct || 0),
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

function sanitizeQuotaShareForPanel(qs) {
  if (!qs || typeof qs !== "object" || !qs.pools) return null;
  const n = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
  const out = {
    seat_limit: n(qs.seat_limit),
    fair_share_pct: n(qs.fair_share_pct),
    pools: {},
  };
  for (const pool of ["gemini", "third_party"]) {
    out.pools[pool] = {};
    for (const win of ["5h", "weekly"]) {
      const e = qs.pools?.[pool]?.[win];
      out.pools[pool][win] = e
        ? {
            status: String(e.status || "no_data"),
            window_start: e.window_start || null,
            reset_time: e.reset_time || null,
            official_used_pct: n(e.official_used_pct),
            my_used_pct: n(e.my_used_pct),
            unattributed_pct: n(e.unattributed_pct) || 0,
            seats: Array.isArray(e.seats)
              ? e.seats.map((s) => ({
                  seat_code: String(s.seat_code || ""),
                  is_me: Boolean(s.is_me),
                  used_pct: Number(s.used_pct || 0),
                }))
              : [],
          }
        : null;
    }
  }
  return out;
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
    quota_share: sanitizeQuotaShareForPanel(data?.quota_share),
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
