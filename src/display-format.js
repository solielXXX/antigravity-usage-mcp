/**
 * Plain-language display helpers shared by the CLI status line, the chat report
 * and the MCP App panel (pure functions, no Node APIs, so the UI bundle can import them).
 *
 * "点" (equivalent points): usage converted at each model's official API list price,
 * 100 点 ≈ 1 USD. It only exists so that usage of cheap and expensive models can be compared.
 */

export const POINTS_PER_USD = 100;

export const POINTS_HINT = "「点」= 按各模型官方 API 价格折算的用量，100 点 ≈ 1 美元，用来比较不同模型的消耗。";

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
