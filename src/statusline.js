/**
 * Ultra-fast (< 30ms) native statusLine renderer for Antigravity CLI (`agy`).
 *
 * Reads Antigravity CLI session JSON from stdin + local `status-cache.json`
 * (zero synchronous HTTP calls, never blocks, never leaks tokens or email plaintext),
 * and prints a single-line terminal-width-adaptive ANSI status bar.
 */

import { readStatusCache, resolveStatusCachePath } from "./status-cache.js";
import { fmtQuotaPct, pickMyQuotaShare, quotaShareLevel } from "./display-format.js";

const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  cyan: "\x1b[36m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  magenta: "\x1b[35m",
  gray: "\x1b[90m",
};

const ANSI_STRIP_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(str) {
  return String(str || "").replace(ANSI_STRIP_RE, "");
}

/**
 * Approximate terminal display column width (CJK & wide emojis count as 2 columns).
 */
export function displayWidth(str) {
  const clean = stripAnsi(str);
  let width = 0;
  for (const ch of clean) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    // Zero-width / variation selectors
    if (cp === 0xfe0f || cp === 0xfe0e || cp === 0x200d) continue;
    // Wide CJK, fullwidth forms, and common emoji blocks
    if (
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0x9fff) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      cp >= 0x1f300
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

export function truncateToWidth(str, maxWidth) {
  const limit = Number(maxWidth);
  if (!Number.isFinite(limit) || limit <= 0) return str;
  const plain = stripAnsi(str);
  if (displayWidth(plain) <= limit) return str;
  if (limit <= 1) return "…";
  let out = "";
  let cur = 0;
  for (const ch of plain) {
    const w = displayWidth(ch);
    if (cur + w > limit - 1) break;
    out += ch;
    cur += w;
  }
  return `${out}…`;
}

export function parseStdinPayload(rawText) {
  if (typeof rawText !== "string" || !rawText.trim()) return null;
  try {
    const parsed = JSON.parse(rawText);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extract live pool remaining percentages (0..100) from Antigravity CLI stdin `quota` map.
 */
export function extractStdinQuota(stdinObj) {
  const quota = stdinObj?.quota;
  if (!quota || typeof quota !== "object" || Array.isArray(quota)) return null;

  const out = {
    gemini_5h: null,
    gemini_weekly: null,
    third_party_5h: null,
    third_party_weekly: null,
  };
  let foundAny = false;

  for (const [key, val] of Object.entries(quota)) {
    if (!val || typeof val !== "object" || val.disabled) continue;
    const frac = Number(val.remaining_fraction);
    if (!Number.isFinite(frac)) continue;
    const pct = Math.round(Math.max(0, Math.min(1, frac)) * 100);
    const k = key.toLowerCase();

    const isWeekly = k.includes("weekly") || k.includes("week") || k.includes("7d");
    const is5h = k.includes("5h") || k.includes("five") || (!isWeekly && k.includes("hour"));
    const isGemini = k.includes("gemini");
    const is3p = k.includes("3p") || k.includes("claude") || k.includes("gpt") || k.includes("third");

    if (isGemini && is5h) {
      out.gemini_5h = pct;
      foundAny = true;
    } else if (isGemini && isWeekly) {
      out.gemini_weekly = pct;
      foundAny = true;
    } else if (is3p && is5h) {
      out.third_party_5h = pct;
      foundAny = true;
    } else if (is3p && isWeekly) {
      out.third_party_weekly = pct;
      foundAny = true;
    }
  }

  return foundAny ? out : null;
}

function mergeQuotaNumbers(stdinQuota, cacheOfficial) {
  const fromCache = (pool, win) => {
    const raw = cacheOfficial?.[pool]?.[win]?.remaining_pct;
    const num = Number(raw);
    return Number.isFinite(num) ? Math.round(Math.max(0, Math.min(100, num))) : null;
  };
  return {
    gemini_5h: stdinQuota?.gemini_5h ?? fromCache("gemini", "5h"),
    gemini_weekly: stdinQuota?.gemini_weekly ?? fromCache("gemini", "weekly"),
    third_party_5h: stdinQuota?.third_party_5h ?? fromCache("third_party", "5h"),
    third_party_weekly: stdinQuota?.third_party_weekly ?? fromCache("third_party", "weekly"),
  };
}

function fmtPctCompact(pct) {
  const v = Number(pct);
  if (!Number.isFinite(v)) return "0%";
  const rounded = Math.round(v);
  return `${Math.max(0, Math.min(100, rounded))}%`;
}

function colorize(text, code, useColor) {
  if (!useColor || !code) return text;
  return `${code}${text}${ANSI.reset}`;
}

function pctColor(pct) {
  if (pct === null || pct === undefined) return ANSI.gray;
  if (pct >= 50) return ANSI.green;
  if (pct >= 20) return ANSI.yellow;
  return ANSI.red;
}

function shortGroupLabel(groupName, seatCode) {
  const g = typeof groupName === "string" ? groupName.trim() : "";
  const s = typeof seatCode === "string" ? seatCode.trim() : "";
  if (g && s) {
    // Keep group name concise when very long
    const shortG = g.length > 10 ? g.slice(0, 10) : g;
    return `${shortG}·${s}`;
  }
  return g || s || "额度监控";
}

/**
 * How much of the car's official quota is left. Gemini is the main pool; the Claude/GPT
 * pool is shown only when Gemini numbers are unavailable.
 *   full:    "车队还剩 93%（本周 81%）"
 *   compact: "剩 93%"
 */
function formatQuotaPart(q, { compact = false, useColor = true } = {}) {
  const pct = (v) => colorize(`${v}%`, pctColor(v), useColor);
  const build = (prefix, fiveH, weekly) => {
    if (fiveH !== null) {
      if (compact) return `剩 ${pct(fiveH)}`;
      return `${prefix}还剩 ${pct(fiveH)}${weekly !== null ? `（本周 ${pct(weekly)}）` : ""}`;
    }
    if (weekly !== null) {
      return compact ? `本周剩 ${pct(weekly)}` : `${prefix}本周还剩 ${pct(weekly)}`;
    }
    return "";
  };
  return (
    build("车队", q.gemini_5h, q.gemini_weekly) ||
    build("Claude/GPT ", q.third_party_5h, q.third_party_weekly)
  );
}

/**
 * Render a single-line status bar string from parsed stdin payload + local status cache.
 *
 *   🚗 美区1号车·车位1 │ 车队还剩 93%（本周 81%）│ 我用了总额度 本周 12% · 5h 3%（每人 20%）│ 车队号
 */
export function renderStatusLine({
  stdinData = null,
  cacheData = null,
  noColor = false,
  terminalWidth = null,
  now = new Date(),
} = {}) {
  const useColor = !noColor;
  const width =
    Number.isFinite(Number(terminalWidth)) && Number(terminalWidth) > 0
      ? Number(terminalWidth)
      : Number.isFinite(Number(stdinData?.terminal_width)) && Number(stdinData?.terminal_width) > 0
        ? Number(stdinData.terminal_width)
        : null;

  const stdinQuota = extractStdinQuota(stdinData);
  const cache = cacheData && typeof cacheData === "object" ? cacheData : null;
  const mergedQuota = mergeQuotaNumbers(stdinQuota, cache?.official_latest);
  const sep = colorize(" │ ", ANSI.gray, useColor);
  const fit = (candidates) => {
    if (!width) return candidates[0];
    return (
      candidates.find((c) => displayWidth(c) <= width) ||
      truncateToWidth(candidates[candidates.length - 1], width)
    );
  };

  // Case 1: No cache yet
  if (!cache || (!cache.group_name && !cache.seat_code && cache.my_points_5h === null)) {
    const quotaFull = formatQuotaPart(mergedQuota, { compact: false, useColor });
    const quotaCompact = formatQuotaPart(mergedQuota, { compact: true, useColor });
    const waiting = colorize("待同步", ANSI.gray, useColor);
    const line = quotaFull
      ? fit([
          `${colorize("🚗 额度监控", ANSI.cyan, useColor)}${sep}${quotaFull}${sep}${waiting}`,
          `${colorize("🚗", ANSI.cyan, useColor)} ${quotaCompact} ${waiting}`,
        ])
      : fit([colorize("🚗 额度监控 · 待同步", ANSI.gray, useColor)]);
    return {
      text: line,
      plain: stripAnsi(line),
      state: "unsynced",
      quota: mergedQuota,
    };
  }

  const labelFull = shortGroupLabel(cache.group_name, cache.seat_code);
  const labelShort = cache.seat_code || labelFull;
  const switchedOut =
    cache.account_status === "switched_out" || cache.cli_mode === "other";
  const isOverage = Boolean(cache.overage);

  // Case 2: Switched out to a non-carpool account
  if (switchedOut) {
    const chosen = fit([
      `${colorize(`🚗 ${labelFull}`, ANSI.cyan, useColor)}${sep}${colorize("已切到非车队号（暂停统计）", ANSI.yellow, useColor)}`,
      `${colorize(`🚗 ${labelShort}`, ANSI.cyan, useColor)}${sep}${colorize("非车队号", ANSI.yellow, useColor)}`,
    ]);
    return {
      text: chosen,
      plain: stripAnsi(chosen),
      state: "switched_out",
      quota: mergedQuota,
    };
  }

  // Case 3: Active carpool (normal or overage)
  const overageBadge = isOverage
    ? colorize("⚠超额", `${ANSI.bold}${ANSI.red}`, useColor)
    : "";
  const quotaFull = formatQuotaPart(mergedQuota, { compact: false, useColor });
  const quotaCompact = formatQuotaPart(mergedQuota, { compact: true, useColor });

  // How much of the car's total official quota I used, against my fair share
  // ("我本周 12%/20%"). Old servers that send no quota_share fall back to "my share of the car's usage".
  const mine = pickMyQuotaShare(cache.quota_share, now);
  let myFull = "";
  let myShort = "";
  let myTiny = "";
  if (mine) {
    const fair = mine.fair;
    const poolPrefix = mine.pool === "gemini" ? "" : `${mine.label} `;
    const colored = (entry) => {
      const level = quotaShareLevel(entry.my_used_pct, fair);
      const code = level === "over" ? `${ANSI.bold}${ANSI.red}` : level === "near" ? ANSI.yellow : ANSI.bold;
      return colorize(fmtQuotaPct(entry.my_used_pct), code, useColor);
    };
    const fairText = fair > 0 ? fmtQuotaPct(fair) : "";
    const main = mine.weekly || mine.fiveH;
    const mainLabel = mine.weekly ? "本周" : "5h";
    const parts = [];
    if (mine.weekly) parts.push(`本周 ${colored(mine.weekly)}`);
    if (mine.fiveH) parts.push(`5h ${colored(mine.fiveH)}`);
    myFull = `我用了${poolPrefix}总额度 ${parts.join(" · ")}${fairText ? `（每人 ${fairText}）` : ""}`;
    myShort = `我${mainLabel} ${colored(main)}${fairText ? `/${fairText}` : ""}`;
    myTiny = `我 ${colored(main)}`;
  } else if (
    !cache.quota_share &&
    cache.share_pct_5h !== null &&
    cache.share_pct_5h !== undefined &&
    Number.isFinite(Number(cache.share_pct_5h))
  ) {
    const shareText = colorize(fmtPctCompact(cache.share_pct_5h), isOverage ? ANSI.yellow : ANSI.bold, useColor);
    myFull = `我占全车 ${shareText}（近5h）`;
    myShort = `我占 ${shareText}`;
    myTiny = `我 ${shareText}`;
  }

  const accTag = cache.account_status === "matched" ? colorize("车队号", ANSI.green, useColor) : "";

  const buildSegments = (segs) => segs.filter(Boolean).join(sep);
  const chosen = fit([
    buildSegments([colorize(`🚗 ${labelFull}`, ANSI.cyan, useColor), overageBadge, quotaFull, myFull, accTag]),
    buildSegments([colorize(`🚗 ${labelFull}`, ANSI.cyan, useColor), overageBadge, quotaFull, myFull]),
    buildSegments([colorize(`🚗 ${labelShort}`, ANSI.cyan, useColor), overageBadge, quotaFull, myShort]),
    buildSegments([colorize(`🚗 ${labelShort}`, ANSI.cyan, useColor), overageBadge, quotaCompact, myShort]),
    buildSegments([colorize(`🚗 ${labelShort}`, ANSI.cyan, useColor), overageBadge, quotaCompact, myTiny]),
  ]);

  return {
    text: chosen,
    plain: stripAnsi(chosen),
    state: isOverage ? "overage" : "normal",
    quota: mergedQuota,
  };
}

/**
 * Read stdin quickly without blocking forever if attached to a TTY or slow pipe.
 */
export function readStdinFast(stdin = process.stdin, timeoutMs = 150) {
  if (!stdin || stdin.isTTY) {
    return Promise.resolve("");
  }
  return new Promise((resolve) => {
    let buf = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stdin.removeListener("data", onData);
      stdin.removeListener("end", finish);
      stdin.removeListener("error", finish);
      try {
        stdin.pause();
      } catch {
        // ignore
      }
      resolve(buf);
    };
    const onData = (chunk) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      if (buf.length > 256 * 1024) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    stdin.on("data", onData);
    stdin.once("end", finish);
    stdin.once("error", finish);
    try {
      stdin.resume();
    } catch {
      finish();
    }
  });
}

export async function runStatusLineCommand(argv = [], { stdin = process.stdin, env = process.env } = {}) {
  let noColor = Boolean(env && env.NO_COLOR);
  let asJson = false;
  let help = false;
  let cacheFileOverride = null;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === "--no-color") {
      noColor = true;
    } else if (raw === "--json") {
      asJson = true;
    } else if (raw === "-h" || raw === "--help") {
      help = true;
    } else if (raw === "--cache-file" && i + 1 < argv.length) {
      cacheFileOverride = argv[++i];
    } else if (raw.startsWith("--cache-file=")) {
      cacheFileOverride = raw.slice("--cache-file=".length);
    }
  }

  if (help) {
    return {
      exitCode: 0,
      output: [
        "antigravity-usage-mcp statusline — Antigravity CLI 原生底部状态栏渲染器",
        "",
        "用法 / Usage:",
        "  antigravity-usage-mcp statusline [--no-color] [--json] [--cache-file <PATH>]",
        "",
        "说明：",
        "  从 stdin 读取 Antigravity CLI 传入的实时会话 JSON，结合本地缓存 ~/.antigravity-usage-monitor/status-cache.json",
        "  在 <30ms 内输出单行 ANSI 状态条（不发起任何同步 HTTP 请求，绝不输出 Token 或邮箱明文）。",
      ].join("\n"),
    };
  }

  const rawStdin = await readStdinFast(stdin);
  const stdinData = parseStdinPayload(rawStdin);
  const cachePath = resolveStatusCachePath({ explicitPath: cacheFileOverride, env });
  const cacheData = readStatusCache(cachePath);

  const rendered = renderStatusLine({
    stdinData,
    cacheData,
    noColor,
  });

  if (asJson) {
    return {
      exitCode: 0,
      output: JSON.stringify(
        {
          ok: true,
          cache_path: cachePath,
          has_cache: Boolean(cacheData),
          state: rendered.state,
          text: rendered.text,
          plain: rendered.plain,
          quota: rendered.quota,
        },
        null,
        2
      ),
    };
  }

  return {
    exitCode: 0,
    output: rendered.text,
  };
}
