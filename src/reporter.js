/**
 * HTTP usage reporter, heartbeat client, self-usage query, and background poller.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  expandHome,
  resolveLogDirs,
  saveStateFile,
  scanIncremental,
  utcNowIso,
} from "./scanner.js";

export const CLIENT_VERSION = "2.0.0";
export const CLIENT_TYPE = "mcp-node";

export function loadReporterConfig(overrides = {}, env = process.env) {
  const serverUrl = String(overrides.serverUrl ?? env.USAGE_SERVER_URL ?? "http://127.0.0.1:8787")
    .trim()
    .replace(/\/+$/, "");
  const apiToken = String(overrides.apiToken ?? env.USAGE_API_TOKEN ?? "").trim();
  const logDirs = resolveLogDirs(env, overrides.logDirs);
  const pollIntervalRaw = overrides.pollInterval ?? env.USAGE_POLL_INTERVAL ?? "300";
  const pollInterval = Math.max(5, parseInt(String(pollIntervalRaw), 10) || 300);
  const stateFile = path.resolve(
    expandHome(
      overrides.stateFile ??
        env.USAGE_STATE_FILE ??
        path.join(os.homedir(), ".antigravity-usage-monitor", "state.json")
    )
  );
  const deviceName =
    String(overrides.deviceName ?? env.USAGE_DEVICE_NAME ?? os.hostname()).trim() || os.hostname();
  const timeoutMs = Math.max(2000, Number(overrides.timeoutMs ?? 15000));
  const clientType = String(overrides.clientType ?? CLIENT_TYPE);

  return {
    serverUrl,
    apiToken,
    logDirs,
    pollInterval,
    stateFile,
    deviceName,
    timeoutMs,
    clientType,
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
  constructor(config) {
    this.config = config;
    this._timer = null;
    this._running = false;
    this._inFlight = null;

    this.startedAt = null;
    this.lastReportAt = null;
    this.lastError = null;
    this.errorCount = 0;
    this.totalReportRuns = 0;
    this.totalRecordsReported = 0;
    this.totalEquivalentPoints = 0;
  }

  isRunning() {
    return this._running;
  }

  start() {
    if (this._running) return;
    this._running = true;
    this.startedAt = utcNowIso();

    // Run an initial report asynchronously without blocking MCP handshake.
    this.reportNow({ dryRun: false }).catch(() => {});

    this._timer = setInterval(() => {
      this.reportNow({ dryRun: false }).catch(() => {});
    }, this.config.pollInterval * 1000);
    if (typeof this._timer.unref === "function") {
      this._timer.unref();
    }
  }

  stop() {
    this._running = false;
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  async reportNow({ dryRun = false, fromBeginning = false } = {}) {
    // Serialize concurrent scans so offsets don't race.
    if (this._inFlight) {
      try {
        await this._inFlight;
      } catch {
        // ignore prior error before starting next run
      }
    }
    const runPromise = this._executeReport({ dryRun, fromBeginning });
    this._inFlight = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this._inFlight === runPromise) this._inFlight = null;
    }
  }

  async _executeReport({ dryRun, fromBeginning }) {
    const scan = scanIncremental({
      logDirs: this.config.logDirs,
      stateFile: this.config.stateFile,
      fromBeginning,
    });

    const summary = {
      files_discovered: scan.files_discovered,
      files_skipped_mirrors: scan.files_skipped_mirrors,
      files_with_new_bytes: scan.files_with_new_bytes,
      raw_records_parsed: scan.raw_records_parsed,
      aggregated_buckets: scan.aggregated_buckets,
      total_turns: scan.total_turns,
      total_input_tokens: scan.total_input_tokens,
      total_output_tokens: scan.total_output_tokens,
      total_thinking_tokens: scan.total_thinking_tokens,
      total_cache_read_tokens: scan.total_cache_read_tokens,
      estimated_equivalent_points: scan.estimated_equivalent_points,
      models: scan.models,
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
            }),
          },
          this.config.timeoutMs
        );
      }

      // Persist offsets ONLY after HTTP 2xx succeeds.
      saveStateFile(this.config.stateFile, scan.new_state);

      this.lastReportAt = utcNowIso();
      this.totalReportRuns += 1;
      this.totalRecordsReported += scan.raw_records_parsed;
      this.totalEquivalentPoints = Number(
        (this.totalEquivalentPoints + scan.estimated_equivalent_points).toFixed(4)
      );
      this.lastError = null;

      return {
        ok: true,
        dry_run: false,
        reported: scan.aggregated_records.length > 0,
        heartbeat_sent: true,
        server_url: this.config.serverUrl,
        log_dirs: this.config.logDirs,
        server_response: serverResponse,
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
    if (!skipSync) {
      const syncRes = await this.reportNow({ dryRun: false });
      if (!syncRes.ok) {
        syncNote = `本地增量同步失败（${syncRes.error}），以下为服务端已有数据`;
      } else if (syncRes.reported) {
        syncNote = `已先同步本地新增 ${syncRes.raw_records_parsed} 条记录（约 ${syncRes.estimated_equivalent_points} pt）`;
      } else {
        syncNote = "本地暂无新增记录，已发送在线心跳";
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

    return { data, syncNote };
  }

  getStatus() {
    const existingDirs = this.config.logDirs.filter((d) => fs.existsSync(d));
    return {
      running: this._running,
      client_type: this.config.clientType,
      client_version: CLIENT_VERSION,
      server_url: this.config.serverUrl,
      log_dirs: this.config.logDirs,
      existing_log_dirs: existingDirs,
      state_file: this.config.stateFile,
      device_name: this.config.deviceName,
      poll_interval_seconds: this.config.pollInterval,
      token_configured: Boolean(this.config.apiToken),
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

export function formatMyUsageChineseReport(data, syncNote = null) {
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

  const snapG = data.latest_pool_snapshots?.gemini;
  const snapT = data.latest_pool_snapshots?.third_party;
  if (snapG || snapT) {
    const snapParts = [];
    if (snapG) snapParts.push(`Gemini 池剩余 ${snapG.remaining_pct}%`);
    if (snapT) snapParts.push(`第三方池剩余 ${snapT.remaining_pct}%`);
    lines.push(`官方池子最新快照：${snapParts.join(" | ")}`);
  }

  lines.push("");
  lines.push(`本车脱敏公平看板：${g.share_url || g.share_path || ""}`);
  lines.push("（透明承诺：仅统计模型名与 Token 数字，不采集任何对话正文、思考过程或凭证。）");
  return lines.join("\n");
}
