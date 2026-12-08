/**
 * Lightweight, strictly sanitized local status cache (`~/.antigravity-usage-monitor/status-cache.json`)
 * shared between the background MCP reporter and the ultra-fast `statusline` CLI subcommand.
 *
 * Security & Privacy Guarantee:
 * - NEVER stores API tokens, plaintext emails, email hashes, member real names, or private content.
 * - Uses atomic temp-file + rename writes so concurrent readers never see partial JSON.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function expandCacheHome(p, homeDir = os.homedir()) {
  if (!p) return p;
  const s = String(p);
  if (s === "~") return homeDir;
  if (s.startsWith("~/") || s.startsWith("~\\")) {
    return path.join(homeDir, s.slice(2));
  }
  return s;
}

export function getDefaultStatusCachePath(homeDir = os.homedir()) {
  return path.join(homeDir, ".antigravity-usage-monitor", "status-cache.json");
}

export function resolveStatusCachePath({
  explicitPath = null,
  stateFile = null,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const raw =
    explicitPath ||
    (env && env.USAGE_STATUS_CACHE_FILE && env.USAGE_STATUS_CACHE_FILE.trim()) ||
    null;
  if (raw) {
    return path.resolve(expandCacheHome(raw, homeDir));
  }
  if (stateFile) {
    return path.join(path.dirname(path.resolve(expandCacheHome(stateFile, homeDir))), "status-cache.json");
  }
  return path.resolve(getDefaultStatusCachePath(homeDir));
}

function sanitizeBucket(raw) {
  if (!raw || typeof raw !== "object") return null;
  const pct = Number(raw.remaining_pct);
  if (!Number.isFinite(pct)) return null;
  const clamped = Math.round(Math.max(0, Math.min(100, pct)) * 100) / 100;
  const resetTime = typeof raw.reset_time === "string" && raw.reset_time.trim() ? raw.reset_time.trim() : null;
  return {
    remaining_pct: clamped,
    reset_time: resetTime,
  };
}

export function sanitizeOfficialLatest(raw) {
  if (!raw || typeof raw !== "object") return null;
  const g5 = sanitizeBucket(raw?.gemini?.["5h"]);
  const gw = sanitizeBucket(raw?.gemini?.weekly);
  const t5 = sanitizeBucket(raw?.third_party?.["5h"]);
  const tw = sanitizeBucket(raw?.third_party?.weekly);
  if (!g5 && !gw && !t5 && !tw) return null;
  return {
    gemini: {
      "5h": g5,
      weekly: gw,
    },
    third_party: {
      "5h": t5,
      weekly: tw,
    },
  };
}

export function snapshotsArrayToOfficialLatest(snapshots) {
  if (!Array.isArray(snapshots) || snapshots.length === 0) return null;
  const built = {
    gemini: { "5h": null, weekly: null },
    third_party: { "5h": null, weekly: null },
  };
  let any = false;
  for (const item of snapshots) {
    if (!item || typeof item !== "object") continue;
    const pool = item.pool === "gemini" || item.pool === "third_party" ? item.pool : null;
    const win = item.window_type === "5h" || item.window_type === "weekly" ? item.window_type : null;
    if (!pool || !win) continue;
    const bucket = sanitizeBucket(item);
    if (bucket) {
      built[pool][win] = bucket;
      any = true;
    }
  }
  return any ? built : null;
}

function mergeOfficialLatest(prev, next) {
  const a = sanitizeOfficialLatest(prev);
  const b = sanitizeOfficialLatest(next);
  if (!a) return b;
  if (!b) return a;
  return {
    gemini: {
      "5h": b.gemini["5h"] || a.gemini["5h"] || null,
      weekly: b.gemini.weekly || a.gemini.weekly || null,
    },
    third_party: {
      "5h": b.third_party["5h"] || a.third_party["5h"] || null,
      weekly: b.third_party.weekly || a.third_party.weekly || null,
    },
  };
}

const VALID_MODES = new Set(["carpool", "other", "unknown"]);
const VALID_ACCOUNT_STATUSES = new Set(["matched", "switched_out", "unbound", "unknown"]);

export function readStatusCache(cachePath) {
  if (!cachePath) return null;
  try {
    if (!fs.existsSync(cachePath)) return null;
    const raw = fs.readFileSync(cachePath, "utf8");
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Keep only what the status line needs from the server's `quota_share`
 * (my own percentages, never other seats).
 */
export function sanitizeQuotaShare(qs) {
  if (!qs || typeof qs !== "object" || !qs.pools || typeof qs.pools !== "object") return null;
  const n = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Math.round(Number(v) * 100) / 100);
  const out = {
    fair_share_pct: n(qs.fair_share_pct),
    seat_limit: Number.isFinite(Number(qs.seat_limit)) ? Number(qs.seat_limit) : null,
    pools: {},
  };
  for (const pool of ["gemini", "third_party"]) {
    const wins = qs.pools[pool] || {};
    out.pools[pool] = {};
    for (const win of ["5h", "weekly"]) {
      const e = wins[win];
      out.pools[pool][win] =
        e && typeof e === "object"
          ? {
              status: ["ok", "reset", "no_data"].includes(e.status) ? e.status : "no_data",
              my_used_pct: n(e.my_used_pct),
              official_used_pct: n(e.official_used_pct),
              reset_time: typeof e.reset_time === "string" ? e.reset_time : null,
            }
          : null;
    }
  }
  return out;
}

export function buildCachePatchFromMyUsage(data, localMeta = null) {
  if (!data || typeof data !== "object") return {};
  const g = data.group || {};
  const m = data.member || {};
  const w5 = data.windows?.rolling_5h || {};
  const over = data.overage || {};
  const official = data.pool_snapshots?.official_latest || null;

  const patch = {
    group_name: typeof g.name === "string" && g.name.trim() ? g.name.trim() : null,
    seat_code: typeof m.seat_code === "string" && m.seat_code.trim() ? m.seat_code.trim() : null,
    my_points_5h: Number.isFinite(Number(w5.my_equivalent_points))
      ? Math.round(Number(w5.my_equivalent_points) * 100) / 100
      : 0,
    share_pct_5h: Number.isFinite(Number(w5.share_pct))
      ? Math.round(Number(w5.share_pct) * 100) / 100
      : 0,
    overage: Boolean(over.is_overage),
  };

  const quotaShare = sanitizeQuotaShare(data.quota_share);
  if (quotaShare) {
    patch.quota_share = quotaShare;
  }

  const sanitizedOfficial = sanitizeOfficialLatest(official);
  if (sanitizedOfficial) {
    patch.official_latest = sanitizedOfficial;
  }

  if (localMeta && typeof localMeta === "object") {
    if (VALID_ACCOUNT_STATUSES.has(localMeta.account_status)) {
      patch.account_status = localMeta.account_status;
    }
    if (VALID_MODES.has(localMeta.account_modes?.desktop)) {
      patch.desktop_mode = localMeta.account_modes.desktop;
    }
    if (VALID_MODES.has(localMeta.account_modes?.cli)) {
      patch.cli_mode = localMeta.account_modes.cli;
    }
  } else if (m.account_filter_enabled === false) {
    patch.account_status = "unbound";
  }

  return patch;
}

/**
 * Atomically merge and write strictly sanitized fields into `status-cache.json`.
 */
export function writeStatusCache(cachePath, patch = {}, now = new Date()) {
  if (!cachePath) return null;
  const prev = readStatusCache(cachePath) || {};
  const updatedAt = (now instanceof Date ? now : new Date(now)).toISOString().replace(/\.\d{3}Z$/, "Z");

  const next = {
    updated_at: updatedAt,
    group_name:
      patch.group_name !== undefined
        ? (typeof patch.group_name === "string" && patch.group_name.trim() ? patch.group_name.trim() : null)
        : (typeof prev.group_name === "string" ? prev.group_name : null),
    seat_code:
      patch.seat_code !== undefined
        ? (typeof patch.seat_code === "string" && patch.seat_code.trim() ? patch.seat_code.trim() : null)
        : (typeof prev.seat_code === "string" ? prev.seat_code : null),
    my_points_5h:
      patch.my_points_5h !== undefined && Number.isFinite(Number(patch.my_points_5h))
        ? Math.round(Number(patch.my_points_5h) * 100) / 100
        : (Number.isFinite(Number(prev.my_points_5h)) ? Number(prev.my_points_5h) : null),
    share_pct_5h:
      patch.share_pct_5h !== undefined && Number.isFinite(Number(patch.share_pct_5h))
        ? Math.round(Number(patch.share_pct_5h) * 100) / 100
        : (Number.isFinite(Number(prev.share_pct_5h)) ? Number(prev.share_pct_5h) : null),
    overage:
      patch.overage !== undefined ? Boolean(patch.overage) : Boolean(prev.overage),
    account_status: VALID_ACCOUNT_STATUSES.has(patch.account_status)
      ? patch.account_status
      : (VALID_ACCOUNT_STATUSES.has(prev.account_status) ? prev.account_status : "unknown"),
    desktop_mode: VALID_MODES.has(patch.desktop_mode)
      ? patch.desktop_mode
      : (VALID_MODES.has(prev.desktop_mode) ? prev.desktop_mode : "unknown"),
    cli_mode: VALID_MODES.has(patch.cli_mode)
      ? patch.cli_mode
      : (VALID_MODES.has(prev.cli_mode) ? prev.cli_mode : "unknown"),
    official_latest: mergeOfficialLatest(prev.official_latest, patch.official_latest),
    quota_share:
      patch.quota_share !== undefined
        ? sanitizeQuotaShare(patch.quota_share)
        : sanitizeQuotaShare(prev.quota_share),
  };

  const dir = path.dirname(cachePath);
  fs.mkdirSync(dir, { recursive: true });
  const rand = `${process.hrtime.bigint().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const tmpName = `.${path.basename(cachePath)}.${process.pid}.${rand}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(next, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, cachePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
  return next;
}
