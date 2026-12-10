import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  POOL_LABELS,
  QUOTA_SHARE_HINT,
  fmtModelName,
  fmtQuotaPct,
  fmtResetIn,
  isQuotaShareLive,
  pickMyQuotaShare,
  quotaShareLevel,
  splitQuotaWindow,
} from "../src/display-format.js";

const AUTO_REFRESH_SECONDS = 60;
const FALLBACK_FETCH_DELAY_MS = 1500;

const state = {
  snapshot: null,
  loading: true,
  refreshing: false,
  error: null,
  selectedWindow: "weekly", // official window: "weekly" | "5h"
  autoRefreshEnabled: true,
  countdownSec: AUTO_REFRESH_SECONDS,
  hasReceivedToolResult: false,
  theme: "light",
};

const app = new App(
  { name: "Usage Monitor", version: "2.2.0" },
  {},
  { autoResize: true }
);

function esc(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmtLocalTime(isoStr) {
  if (!isoStr) return "尚未同步";
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime())) return String(isoStr);
  const pad = (x) => String(x).padStart(2, "0");
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
}

function applyThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    state.theme = ctx.theme;
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute("data-theme", ctx.theme);
    document.body.setAttribute("data-theme", ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

function extractSnapshotFromToolResult(result) {
  if (!result || typeof result !== "object") return { error: "未收到有效结果" };
  if (result.isError) {
    const msg =
      (Array.isArray(result.content) &&
        result.content.find((c) => c && c.type === "text")?.text) ||
      "数据获取失败";
    return { error: msg };
  }
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return { snapshot: result.structuredContent };
  }
  const textBlock =
    Array.isArray(result.content) && result.content.find((c) => c && c.type === "text")?.text;
  if (textBlock) {
    try {
      const parsed = JSON.parse(textBlock);
      if (parsed && typeof parsed === "object" && parsed.group) {
        return { snapshot: parsed };
      }
    } catch {
      // Plain Chinese text fallback
      return { error: textBlock };
    }
  }
  return { error: "返回中不包含结构化额度数据" };
}

const LEVEL_TEXT = { over: "超出份额", near: "接近份额", ok: "正常" };

function levelOf(used, fair) {
  return quotaShareLevel(used, fair) || "ok";
}

/** One official window: the account's used / left on top, a stacked bar (me | other seats | nobody reported), then my part. */
function renderWindowRow(label, entry, fair) {
  const split = splitQuotaWindow(entry);
  if (!split) {
    const expired = entry && (entry.status === "reset" || (entry.reset_time && Date.parse(entry.reset_time) <= Date.now()));
    const why = expired ? "已重置，等下一次同步" : "暂无官方数据";
    return `
      <div class="win-row">
        <div class="win-row-head"><span class="win-label">${esc(label)}</span><span class="muted">${esc(why)}</span></div>
        <div class="stack-track"></div>
      </div>`;
  }
  const level = levelOf(split.mine, fair);
  // The account as a whole: only worth a colour once it runs low.
  const acctLevel = split.used >= 95 ? "over" : split.used >= 80 ? "near" : "ok";
  const seg = (cls, pct, title) =>
    pct > 0 ? `<div class="seg ${cls}" style="width:${Math.max(pct, 0.8)}%" title="${esc(title)}"></div>` : "";
  const tick =
    fair > 0
      ? `<div class="fair-tick" style="left:${Math.min(100, fair)}%" title="每人份额 ${esc(fmtQuotaPct(fair))}"></div>`
      : "";
  const resetIn = fmtResetIn(entry.reset_time);
  return `
    <div class="win-row">
      <div class="win-row-head">
        <span class="win-label">${esc(label)}</span>
        <span class="win-nums"><span class="num acct-${acctLevel}">已用 ${esc(fmtQuotaPct(split.used))}</span><span class="muted"> · 剩 ${esc(
          fmtQuotaPct(split.remaining)
        )}</span></span>
      </div>
      <div class="stack-track">
        ${seg(`me lvl-${level}`, split.mine, `我 ${fmtQuotaPct(split.mine)}`)}
        ${seg("others", split.others, `其他车位 ${fmtQuotaPct(split.others)}`)}
        ${seg("unreported", split.unreported, `没人上报 ${fmtQuotaPct(split.unreported)}`)}
        ${tick}
      </div>
      <div class="win-row-foot muted">
        <span><span class="lvl-${level}">我 ${esc(fmtQuotaPct(split.mine))}</span>${
          split.others > 0 ? ` · 其他车位 ${esc(fmtQuotaPct(split.others))}` : ""
        }${split.unreported > 0 ? ` · 没人上报 ${esc(fmtQuotaPct(split.unreported))}` : ""}</span>
        <span>${esc(resetIn || "")}</span>
      </div>
    </div>`;
}

/** Pool card when the server has no quota_share yet: remaining only. */
function renderLegacyPool(officialPool) {
  const rows = [];
  for (const [win, label] of [["weekly", "本周"], ["5h", "5 小时"]]) {
    const b = officialPool?.[win];
    if (!b) continue;
    const left = Math.max(0, Math.min(100, Number(b.remaining_pct || 0)));
    const resetIn = fmtResetIn(b.reset_time);
    rows.push(`
      <div class="win-row">
        <div class="win-row-head"><span class="win-label">${label}</span><span class="num">还剩 ${esc(fmtQuotaPct(left))}</span></div>
        <div class="stack-track"><div class="seg others" style="width:${100 - left}%"></div></div>
        <div class="win-row-foot muted"><span></span><span>${esc(resetIn || "")}</span></div>
      </div>`);
  }
  return rows.join("") || `<div class="muted">暂无官方数据（等 agy CLI 自动同步）</div>`;
}

function render() {
  const root = document.getElementById("root");
  if (!root) return;

  const shellHead = (right) => `
    <header class="topbar">
      <div class="identity"><span class="brand-mark">A</span><span class="group-title">反重力额度监控</span></div>
      ${right}
    </header>`;

  if (state.loading && !state.snapshot) {
    root.innerHTML = `
      <div class="app-shell">
        ${shellHead('<span class="muted"><span class="spinner"></span> 正在同步…</span>')}
        <section class="card"><div class="empty-state">正在读取车队额度和你的用量…</div></section>
      </div>`;
    return;
  }

  const snap = state.snapshot;
  if (!snap) {
    root.innerHTML = `
      <div class="app-shell">
        ${shellHead(`<button id="btn-refresh" class="btn primary" ${state.refreshing ? "disabled" : ""}>${
          state.refreshing ? '<span class="spinner"></span> 同步中' : "重试"
        }</button>`)}
        <div class="banner danger"><span>${esc(state.error || "暂时拿不到额度数据，请检查网络和插件配置。")}</span></div>
      </div>`;
    bindActions();
    return;
  }

  const group = snap.group || {};
  const member = snap.member || {};
  const overage = snap.overage || {};
  const acc = snap.account || {};
  const collector = snap.collector || {};
  const wins = snap.windows || {};
  const selWin = state.selectedWindow === "5h" ? "5h" : "weekly";
  const curWin = selWin === "5h" ? wins.rolling_5h || {} : wins.rolling_7d || {};
  const official = snap.official_pools || {};
  const seats = Array.isArray(snap.group_seats) ? snap.group_seats : [];
  const qs = snap.quota_share && snap.quota_share.pools ? snap.quota_share : null;
  const fair = Number(qs?.fair_share_pct || 0);
  const seatLimit = Number(qs?.seat_limit || group.seat_limit || 0);
  const picked = pickMyQuotaShare(qs);

  // ---- Hero: the one number people open the panel for.
  let heroHtml;
  let heroLevel = "ok";
  let overFair = false;
  if (picked) {
    const main = picked.weekly || picked.fiveH;
    const mainLabel = picked.weekly ? "本周" : "这 5 小时";
    const level = levelOf(main.my_used_pct, fair);
    heroLevel = level;
    overFair = ["gemini", "third_party"].some((pool) =>
      ["weekly", "5h"].some((win) => {
        const e = qs.pools[pool]?.[win];
        return isQuotaShareLive(e) && quotaShareLevel(e.my_used_pct, fair) === "over";
      })
    );
    const others = [];
    if (picked.weekly && picked.fiveH) others.push(`这 5 小时 ${fmtQuotaPct(picked.fiveH.my_used_pct)}`);
    const otherPool = picked.pool === "gemini" ? "third_party" : "gemini";
    const ow = qs.pools[otherPool]?.weekly;
    if (isQuotaShareLive(ow)) others.push(`${POOL_LABELS[otherPool]} 本周 ${fmtQuotaPct(ow.my_used_pct)}`);
    heroHtml = `
      <section class="card hero lvl-${level}">
        <div class="hero-label">${esc(mainLabel)} · 我用了 ${esc(picked.label)} 总额度</div>
        <div class="hero-main">
          <span class="hero-num">${esc(fmtQuotaPct(main.my_used_pct))}</span>
          ${fair > 0 ? `<span class="hero-fair">/ 每人份额 ${esc(fmtQuotaPct(fair))}</span>` : ""}
          <span class="chip lvl-${level}">${esc(LEVEL_TEXT[level])}</span>
        </div>
        ${others.length ? `<div class="hero-sub">${esc(others.join(" · "))}</div>` : ""}
      </section>`;
  } else {
    heroHtml = `
      <section class="card hero">
        <div class="hero-label">我用了总额度多少</div>
        <div class="hero-sub">${
          qs ? "官方额度刚重置或还没同步，等下一次同步后显示。" : "服务端版本较旧，暂时只能显示车队剩余额度。"
        }</div>
      </section>`;
  }

  // Only one seat reporting: other people's use can only show up as "nobody reported".
  const reportingSeats = seats.length;
  const soloNote =
    qs && seatLimit > 1 && reportingSeats <= 1
      ? `<div class="note">目前只有你在上报。你没在用、额度却在减少的那部分算作“没人上报”，不会记到你头上；车友装上插件后才能分清是谁。</div>`
      : "";

  // ---- Pools: car total, with my part highlighted.
  const poolCard = (pool, title) => {
    const body = qs
      ? renderWindowRow("本周", qs.pools[pool]?.weekly, fair) + renderWindowRow("5 小时", qs.pools[pool]?.["5h"], fair)
      : renderLegacyPool(official[pool]);
    return `
      <div class="pool">
        <div class="pool-title"><span class="pool-dot ${pool}"></span>${esc(title)}</div>
        ${body}
      </div>`;
  };
  const legend = qs
    ? `<div class="legend">
         <span><i class="sw me lvl-${esc(heroLevel)}"></i>我</span><span><i class="sw others"></i>其他车位</span>
         <span><i class="sw unreported"></i>没人上报</span><span><i class="sw tick"></i>每人份额</span>
       </div>`
    : "";

  // ---- Models.
  const models = Array.isArray(curWin.my_models) ? curWin.my_models : [];
  const maxShare = Math.max(1, ...models.map((m) => Number(m.share_pct || 0)));
  const modelsHtml = models.length
    ? models
        .slice(0, 6)
        .map((md) => {
          const share = Math.max(0, Math.min(100, Number(md.share_pct || 0)));
          const pool = md.pool === "third_party" ? "third_party" : "gemini";
          return `
            <div class="row">
              <div class="row-head">
                <span class="row-name" title="${esc(md.model)}"><span class="pool-dot ${pool}"></span>${esc(
                  fmtModelName(md.model)
                )}</span>
                <span class="row-val">${esc(fmtQuotaPct(share))}<span class="muted"> · ${esc(md.turns || 0)} 轮</span></span>
              </div>
              <div class="thin-track"><div class="thin-fill" style="width:${share > 0 ? Math.max(2, (share / maxShare) * 100) : 0}%"></div></div>
            </div>`;
        })
        .join("")
    : `<div class="muted">这段时间你没有用过</div>`;

  // ---- Seats (Gemini weekly, or whichever pool the hero shows).
  const seatPool = picked ? picked.pool : "gemini";
  const seatEntry = qs?.pools?.[seatPool]?.weekly;
  const seatMeta = new Map(seats.map((s) => [s.seat_code, s]));
  const seatRows = [];
  if (qs && isQuotaShareLive(seatEntry) && Array.isArray(seatEntry.seats)) {
    const scale = Math.max(fair * 1.5, ...seatEntry.seats.map((s) => Number(s.used_pct || 0)), 1);
    for (const s of seatEntry.seats) {
      const extra = seatMeta.get(s.seat_code) || {};
      const level = levelOf(s.used_pct, fair);
      seatRows.push(`
        <div class="row">
          <div class="row-head">
            <span class="row-name"><span class="seat-dot ${extra.online ? "online" : "offline"}" title="${
              extra.online ? "在线" : "离线"
            }"></span>${esc(s.seat_code || "车位")}${s.is_me ? '<span class="tag-me">我</span>' : ""}${
              extra.account_status === "switched_out" ? '<span class="tag-mini">非车队号</span>' : ""
            }</span>
            <span class="row-val lvl-${level}">${esc(fmtQuotaPct(s.used_pct))}</span>
          </div>
          <div class="thin-track rel">
            <div class="thin-fill lvl-${level}" style="width:${Number(s.used_pct) > 0 ? Math.max(2, (Number(s.used_pct) / scale) * 100) : 0}%"></div>
            ${fair > 0 ? `<div class="fair-tick" style="left:${(fair / scale) * 100}%"></div>` : ""}
          </div>
        </div>`);
    }
  } else {
    for (const s of seats) {
      seatRows.push(`
        <div class="row"><div class="row-head">
          <span class="row-name"><span class="seat-dot ${s.online ? "online" : "offline"}"></span>${esc(s.seat_code || "车位")}${
            s.is_me ? '<span class="tag-me">我</span>' : ""
          }</span>
          <span class="row-val muted">—</span>
        </div></div>`);
    }
  }
  const emptySeats = Math.max(0, seatLimit - Number(group.active_member_count || seats.length || 0));
  for (let i = 0; i < emptySeats; i += 1) {
    seatRows.push(`
      <div class="row empty-seat"><div class="row-head">
        <span class="row-name"><span class="seat-dot offline"></span>空车位</span>
        <span class="row-val muted">还没加入</span>
      </div></div>`);
  }

  // ---- Status + banners.
  const statusBad = overage.is_overage || overFair;
  const accountWarn = acc.filter_enabled && acc.account_status === "switched_out";
  const banners = [
    overage.is_overage
      ? `<div class="banner danger"><span><strong>用量偏高：</strong>${esc(
          (overage.reasons || []).join("；") || "你的用量超出了车队约定的范围"
        )}</span></div>`
      : "",
    accountWarn ? `<div class="banner warning"><span>你切到了非车队号，这段时间的用量不计入车队。</span></div>` : "",
    state.error ? `<div class="banner warning"><span>刷新失败：${esc(state.error)}</span></div>` : "",
  ].join("");

  const accountText = !acc.filter_enabled
    ? "未绑定车队邮箱，本机用量全部计入"
    : acc.account_status === "switched_out"
      ? "当前是非车队号"
      : `账号：车队号`;
  const syncBits = [];
  if (collector.official_quota_last_sync_at) syncBits.push(`额度 ${fmtLocalTime(collector.official_quota_last_sync_at)}`);
  const reportAt = collector.last_report_at || snap.fetched_at;
  if (reportAt) syncBits.push(`用量 ${fmtLocalTime(reportAt)}`);
  const skipped = Number(acc.records_skipped_total || 0);
  const errCount = Number(collector.error_count || 0);

  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="identity">
          <span class="brand-mark">A</span>
          <div class="identity-text">
            <div class="group-title" title="${esc(group.name || "家庭组")}">${esc(group.name || "家庭组")} · ${esc(
              member.seat_code || "本车位"
            )}</div>
            <div class="identity-sub">${esc(accountText)}${
              member.expires_at ? ` · 到期 ${esc(member.expires_at)}` : ""
            }</div>
          </div>
        </div>
        <div class="actions">
          <span class="status-dot ${statusBad ? "bad" : "good"}" title="${statusBad ? "有提醒" : "一切正常"}"></span>
          <button id="btn-auto" class="btn ghost" title="点击开关 60 秒自动刷新">${
            state.autoRefreshEnabled ? `自动 ${state.countdownSec}s` : "自动已关"
          }</button>
          <button id="btn-refresh" class="btn primary" ${state.refreshing ? "disabled" : ""}>${
            state.refreshing ? '<span class="spinner"></span>' : "刷新"
          }</button>
        </div>
      </header>

      ${banners}

      <div class="layout">
        <div class="col">
          ${heroHtml}
          <section class="card">
            <div class="card-head">
              <span class="card-title">账号总额度</span>
              ${fair > 0 ? `<span class="muted">${esc(seatLimit)} 人车 · 每人份额 ${esc(fmtQuotaPct(fair))}</span>` : ""}
            </div>
            ${soloNote}
            ${poolCard("gemini", "Gemini")}
            ${poolCard("third_party", "Claude & GPT")}
            ${legend}
          </section>
        </div>
        <div class="col">
          <section class="card">
            <div class="card-head">
              <span class="card-title">用在哪些模型</span>
              <div class="seg-ctl" role="tablist">
                <button class="win-tab ${selWin === "weekly" ? "active" : ""}" data-win="weekly">近 7 天</button>
                <button class="win-tab ${selWin === "5h" ? "active" : ""}" data-win="5h">近 5 小时</button>
              </div>
            </div>
            <div class="muted">${esc(curWin.my_turns || 0)} 轮对话，按用量占比</div>
            <div class="rows">${modelsHtml}</div>
          </section>
          <section class="card">
            <div class="card-head">
              <span class="card-title">全车谁用得多</span>
              <span class="muted">${esc(POOL_LABELS[seatPool])} · 本周 · 只显示车位号</span>
            </div>
            <div class="rows">${seatRows.join("") || '<div class="muted">暂无数据</div>'}</div>
          </section>
        </div>
      </div>

      <footer class="footer">
        <div class="sync-meta">
          <span class="seat-dot ${collector.running ? "online" : "offline"}"></span>
          <span>${esc(syncBits.length ? `同步：${syncBits.join(" · ")}` : "尚未同步")}${
            skipped > 0 ? ` · 跳过非车队号 ${esc(skipped)} 条` : ""
          }${errCount > 0 ? ` · 异常 ${esc(errCount)} 次` : ""}</span>
        </div>
        <details class="about">
          <summary>这些数字怎么算的？</summary>
          <p>${esc(QUOTA_SHARE_HINT)}</p>
          <p>只统计模型名和用量数字，不上传对话内容、邮箱或密码。</p>
        </details>
      </footer>
    </div>
  `;

  bindActions();
}

function bindActions() {
  const refreshBtn = document.getElementById("btn-refresh");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      refreshSnapshot({ sync: true });
    });
  }

  const autoBtn = document.getElementById("btn-auto");
  if (autoBtn) {
    autoBtn.addEventListener("click", () => {
      state.autoRefreshEnabled = !state.autoRefreshEnabled;
      if (state.autoRefreshEnabled) {
        state.countdownSec = AUTO_REFRESH_SECONDS;
      }
      render();
    });
  }

  document.querySelectorAll(".win-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const win = btn.getAttribute("data-win");
      if (win && win !== state.selectedWindow) {
        state.selectedWindow = win;
        render();
      }
    });
  });
}

async function refreshSnapshot({ sync = false } = {}) {
  if (state.refreshing) return;
  state.refreshing = true;
  state.error = null;
  render();
  try {
    const result = await app.callServerTool({
      name: "app_dashboard_snapshot",
      arguments: { sync: Boolean(sync) },
    });
    const parsed = extractSnapshotFromToolResult(result);
    if (parsed.snapshot) {
      state.snapshot = parsed.snapshot;
      state.error = null;
    } else if (parsed.error) {
      state.error = parsed.error;
    }
  } catch (err) {
    state.error = err?.message || String(err);
  } finally {
    state.loading = false;
    state.refreshing = false;
    state.countdownSec = AUTO_REFRESH_SECONDS;
    render();
  }
}

// Strictly register handlers BEFORE app.connect() so no initial notification is missed.
app.ontoolinput = () => {
  if (!state.snapshot) {
    state.loading = true;
    render();
  }
};

app.ontoolresult = (result) => {
  state.hasReceivedToolResult = true;
  const parsed = extractSnapshotFromToolResult(result);
  if (parsed.snapshot) {
    state.snapshot = parsed.snapshot;
    state.error = null;
  } else if (parsed.error) {
    state.error = parsed.error;
  }
  state.loading = false;
  state.countdownSec = AUTO_REFRESH_SECONDS;
  render();
};

app.onhostcontextchanged = (ctx) => {
  applyThemeContext(ctx);
};

async function boot() {
  render();

  try {
    await app.connect();
    applyThemeContext(app.getHostContext());
  } catch (err) {
    state.loading = false;
    state.error = `未能连接到 Antigravity MCP Apps 宿主：${err?.message || String(err)}`;
    render();
    return;
  }

  // Fallback for aux_pane / global entrypoint launches where initial toolresult may be delayed or absent.
  setTimeout(() => {
    if (!state.hasReceivedToolResult && !state.snapshot && !state.refreshing) {
      refreshSnapshot({ sync: false });
    }
  }, FALLBACK_FETCH_DELAY_MS);

  // Silent 60s auto-refresh ticker.
  setInterval(() => {
    if (!state.autoRefreshEnabled || state.refreshing || state.loading) return;
    state.countdownSec -= 1;
    if (state.countdownSec <= 0) {
      state.countdownSec = AUTO_REFRESH_SECONDS;
      refreshSnapshot({ sync: false });
    } else {
      const autoBtn = document.getElementById("btn-auto");
      if (autoBtn) {
        autoBtn.textContent = `自动 ${state.countdownSec}s`;
      }
    }
  }, 1000);
}

boot();
