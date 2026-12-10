/**
 * Plain-language display helpers shared by the CLI status line, the chat report
 * and the MCP App panel (pure functions, no Node APIs, so the UI bundle can import them).
 *
 * What users see is "how much of the car's total official quota I used", e.g. 本周 12%
 * against a fair share of 20% in a 5-seat car. The server estimates it by splitting the
 * official used percentage between seats in proportion to their reported usage
 * ("equivalent points", priced at each model's API list price). Points are only that
 * internal weight and are not shown to users any more.
 */

export const POINTS_PER_USD = 100;

export const QUOTA_SHARE_HINT =
  "「用了总额度 X%」= 官方显示整个账号用掉的额度，按每次同步之间谁上报了用量分给那个人（估算）；那段时间没人上报的消耗算作「没人上报」，不记到任何人头上。每人份额 = 100% ÷ 车位数。";

function num(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v : 0;
}

/** 210.5 -> "210.5", 2100.4 -> "2100" */
export function fmtPoints(pts) {
  const v = Math.max(0, num(pts));
  return v >= 1000 ? v.toFixed(0) : v.toFixed(1);
}

/** 210.5 点 -> "$2.11" */
export function fmtUsdFromPoints(pts) {
  const usd = Math.max(0, num(pts)) / POINTS_PER_USD;
  if (usd > 0 && usd < 0.01) return "<$0.01";
  return `$${usd.toFixed(2)}`;
}

/** Pool remaining percentage: whole number is precise enough (90.56 -> "91%"). */
export function fmtPctInt(pct) {
  const v = Math.max(0, Math.min(100, num(pct)));
  return `${Math.round(v)}%`;
}

/** Share of the car: keep one decimal when it is not a whole number (22.5 -> "22.5%"). */
export function fmtShare(pct) {
  const v = Math.max(0, Math.min(100, num(pct)));
  const r = Math.round(v * 10) / 10;
  return r % 1 === 0 ? `${r.toFixed(0)}%` : `${r.toFixed(1)}%`;
}

/**
 * Reset time in the viewer's local time zone: "今天 17:56" / "明天 09:00" / "12月12日 14:56".
 * Returns null for missing, invalid, or 1970 placeholder timestamps.
 */
export function fmtResetLocal(resetIso, now = new Date()) {
  if (!resetIso) return null;
  const ts = Date.parse(resetIso);
  if (Number.isNaN(ts)) return null;
  const dt = new Date(ts);
  if (dt.getUTCFullYear() <= 1970) return null;
  const pad = (x) => String(x).padStart(2, "0");
  const hhmm = `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
  const dayKey = (d) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const tomorrow = new Date(now.getTime());
  tomorrow.setDate(tomorrow.getDate() + 1);
  if (dayKey(dt) === dayKey(now)) return `今天 ${hhmm}`;
  if (dayKey(dt) === dayKey(tomorrow)) return `明天 ${hhmm}`;
  return `${dt.getMonth() + 1}月${dt.getDate()}日 ${hhmm}`;
}

/** "还剩 93%（今天 17:56 重置）" */
export function fmtRemaining(bucket, now = new Date()) {
  if (!bucket || bucket.remaining_pct === null || bucket.remaining_pct === undefined) return null;
  const reset = fmtResetLocal(bucket.reset_time, now);
  return `还剩 ${fmtPctInt(bucket.remaining_pct)}${reset ? `（${reset} 重置）` : ""}`;
}

export function fmtAccountModeCn(mode) {
  return { carpool: "车队号", other: "非车队号", unknown: "未识别" }[mode] || "未识别";
}

/** Share of the official quota: 19.24 -> "19.2%", 0 -> "0%", 0.04 -> "<0.1%". */
export function fmtQuotaPct(pct) {
  const v = Math.max(0, num(pct));
  if (v > 0 && v < 0.1) return "<0.1%";
  const r = Math.round(v * 10) / 10;
  return r % 1 === 0 ? `${r.toFixed(0)}%` : `${r.toFixed(1)}%`;
}

export const POOL_LABELS = { gemini: "Gemini", third_party: "Claude/GPT" };

/** A window entry from `quota_share` that still describes the current official window. */
export function isQuotaShareLive(entry, now = new Date()) {
  if (!entry || entry.status !== "ok") return false;
  if (entry.my_used_pct === null || entry.my_used_pct === undefined) return false;
  if (entry.reset_time) {
    const ts = Date.parse(entry.reset_time);
    if (Number.isFinite(ts) && ts <= now.getTime()) return false;
  }
  return true;
}

/**
 * Pick the pool to headline: Gemini (the main pool) unless only Claude/GPT has data,
 * or I clearly used more of the Claude/GPT weekly quota.
 * Returns { pool, label, weekly, fiveH, fair } or null.
 */
export function pickMyQuotaShare(quotaShare, now = new Date()) {
  if (!quotaShare || typeof quotaShare !== "object" || !quotaShare.pools) return null;
  const fair = num(quotaShare.fair_share_pct);
  const view = (pool) => {
    const p = quotaShare.pools[pool] || {};
    const weekly = isQuotaShareLive(p.weekly, now) ? p.weekly : null;
    const fiveH = isQuotaShareLive(p["5h"], now) ? p["5h"] : null;
    if (!weekly && !fiveH) return null;
    return { pool, label: POOL_LABELS[pool], weekly, fiveH, fair };
  };
  const g = view("gemini");
  const t = view("third_party");
  if (g && t) {
    const gw = num(g.weekly?.my_used_pct);
    const tw = num(t.weekly?.my_used_pct);
    return tw > gw ? t : g;
  }
  return g || t;
}

/** "超出份额" when above the fair share, "接近份额" from 80% of it, otherwise null. */
export function quotaShareLevel(usedPct, fairPct) {
  const used = num(usedPct);
  const fair = num(fairPct);
  if (fair <= 0) return null;
  if (used > fair) return "over";
  if (used >= fair * 0.8) return "near";
  return null;
}

/**
 * Reset time relative to now: "45 分钟后重置" / "3 小时后重置" / "4 天后重置".
 * Returns null for missing, past or placeholder timestamps.
 */
export function fmtResetIn(resetIso, now = new Date()) {
  if (!resetIso) return null;
  const ts = Date.parse(resetIso);
  if (Number.isNaN(ts) || new Date(ts).getUTCFullYear() <= 1970) return null;
  const mins = Math.round((ts - now.getTime()) / 60000);
  if (mins <= 0) return null;
  if (mins < 60) return `${mins} 分钟后重置`;
  const hours = mins / 60;
  if (hours < 24) return `${hours < 10 ? Math.round(hours * 10) / 10 : Math.round(hours)} 小时后重置`;
  const days = Math.round(hours / 24);
  if (days > 30) {
    const local = fmtResetLocal(resetIso, now);
    return local ? `${local} 重置` : null;
  }
  return `${days} 天后重置`;
}

const MODEL_WORDS = { gpt: "GPT", oss: "OSS", gemini: "Gemini", claude: "Claude" };

/** "gemini-4-neon" -> "Gemini 4 Neon", "claude-opus" -> "Claude Opus", "gpt-5" -> "GPT 5". */
export function fmtModelName(model) {
  const raw = String(model || "").trim();
  if (!raw) return "未知模型";
  return raw
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => MODEL_WORDS[w.toLowerCase()] || (/^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(" ");
}

/**
 * Split one official window into what I used, what other seats used, what nobody reported
 * and what is left, all in % of the total quota. Returns null when the entry is not live.
 */
export function splitQuotaWindow(entry, now = new Date()) {
  if (!isQuotaShareLive(entry, now)) return null;
  const used = Math.max(0, Math.min(100, num(entry.official_used_pct)));
  const mine = Math.max(0, Math.min(used, num(entry.my_used_pct)));
  const unreported = Math.max(0, Math.min(used - mine, num(entry.unattributed_pct)));
  const others = Math.max(0, used - mine - unreported);
  return { used, mine, others, unreported, remaining: Math.max(0, 100 - used) };
}

const SURFACE_LABELS = { desktop: "桌面版", cli: "命令行" };

/** Install-time account check result in plain words (modes only, never an email). */
export function formatAccountCheck(res) {
  if (!res || !res.ok) {
    return `（没能核对登录的账号：${res?.error || "未知错误"}。插件启动后会自动检查，不是车队号的用量不会统计。）`;
  }
  if (!res.bound) {
    return [
      "提醒：车主还没在后台给你的车位填「上车邮箱」，插件分不清车队号和你自己的账号，",
      "这台电脑上用任何账号的用量都会算到你名下。请让车主在后台补上。",
    ].join("\n");
  }
  const lines = ["=== 账号检查 ==="];
  const modes = { desktop: res.desktop_mode, cli: res.cli_mode };
  for (const [surface, label] of Object.entries(SURFACE_LABELS)) {
    const mode = modes[surface];
    if (mode === "carpool") {
      lines.push(`✓ ${label}登录的是车队号，用量会正常统计。`);
    } else if (mode === "other") {
      lines.push(`⚠ ${label}现在登录的不是车队号，用这个账号的用量不会统计！`);
      lines.push(`  请在${label}里换成你上车用的 Google 账号；如果你确定登录的就是上车的账号，请让车主核对后台填的上车邮箱。`);
    }
  }
  if (modes.desktop !== "carpool" && modes.desktop !== "other" && modes.cli !== "carpool" && modes.cli !== "other") {
    lines.push("还没检测到桌面版或命令行登录的账号（可能还没登录过反重力）。用车队号登录后会自动开始统计。");
  }
  return lines.join("\n");
}
