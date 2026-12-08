import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  POOL_LABELS,
  QUOTA_SHARE_HINT,
  fmtAccountModeCn,
  fmtQuotaPct,
  fmtResetLocal,
  isQuotaShareLive,
  pickMyQuotaShare,
  quotaShareLevel,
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
  hostCaps: {},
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

function fmtPct(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v)) return "0%";
  const clamped = Math.max(0, Math.min(100, v));
  return clamped % 1 === 0 ? `${clamped.toFixed(0)}%` : `${clamped.toFixed(1)}%`;
}

function fmtResetCountdown(resetIso) {
  const local = fmtResetLocal(resetIso);
  return local ? `${local} 重置` : "";
}

function fmtLocalTime(isoStr) {
  if (!isoStr) return "尚未同步";
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime())) return String(isoStr);
  const pad = (x) => String(x).padStart(2, "0");
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

function fmtModeCn(mode) {
  return fmtAccountModeCn(mode);
}

function quotaBarClass(pct) {
  const v = Number(pct || 0);
  if (v >= 50) return "bar-high";
  if (v >= 20) return "bar-mid";
  return "bar-low";
}

function isHttpUrl(url) {
  if (typeof url !== "string") return false;
  return /^https?:\/\/[^\s]+$/i.test(url.trim());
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

function resetSpan(resetIso) {
  const txt = fmtResetCountdown(resetIso);
  return txt ? `<span class="quota-reset"> · ${esc(txt)}</span>` : "";
}

function renderPoolBox(title, poolKey, officialPool, fallbackSnap) {
  const b5 = officialPool?.["5h"] || null;
  const bw = officialPool?.weekly || null;

  let bodyHtml = "";
  if (b5 || bw) {
    const rows = [];
    if (b5) {
      const pct = Math.max(0, Math.min(100, Number(b5.remaining_pct || 0)));
      rows.push(`
        <div class="quota-row">
          <div class="quota-meta">
            <span class="quota-label">5 小时额度</span>
            <span>
              <span class="quota-val">还剩 ${esc(fmtPct(pct))}</span>
              ${resetSpan(b5.reset_time)}
            </span>
          </div>
          <div class="bar-track"><div class="bar-fill ${quotaBarClass(pct)}" style="width:${pct}%"></div></div>
        </div>
      `);
    }
    if (bw) {
      const pct = Math.max(0, Math.min(100, Number(bw.remaining_pct || 0)));
      rows.push(`
        <div class="quota-row">
          <div class="quota-meta">
            <span class="quota-label">本周额度</span>
            <span>
              <span class="quota-val">还剩 ${esc(fmtPct(pct))}</span>
              ${resetSpan(bw.reset_time)}
            </span>
          </div>
          <div class="bar-track"><div class="bar-fill ${quotaBarClass(pct)}" style="width:${pct}%"></div></div>
        </div>
      `);
    }
    bodyHtml = rows.join("");
  } else if (fallbackSnap && fallbackSnap.remaining_pct != null) {
    const pct = Math.max(0, Math.min(100, Number(fallbackSnap.remaining_pct || 0)));
    bodyHtml = `
      <div class="quota-row">
        <div class="quota-meta">
          <span class="quota-label">最近一次</span>
          <span class="quota-val">还剩 ${esc(fmtPct(pct))}</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${quotaBarClass(pct)}" style="width:${pct}%"></div></div>
      </div>
    `;
  } else {
    bodyHtml = `<div class="card-sub">暂无官方数据（等 agy CLI 自动同步）</div>`;
  }

  return `
    <div class="pool-box">
      <div class="pool-header">
        <span class="pool-name"><span class="pool-dot ${esc(poolKey)}"></span>${esc(title)}</span>
      </div>
      ${bodyHtml}
    </div>
  `;
}

function renderAccountBadge(acc) {
  if (!acc || !acc.filter_enabled) {
    return `<span class="pill neutral">未绑定车队邮箱 · 全部计入</span>`;
  }
  if (acc.account_status === "switched_out") {
    return `<span class="pill warn">已切到非车队号 · 暂停统计</span>`;
  }
  const dm = fmtModeCn(acc.desktop_mode);
  const cm = fmtModeCn(acc.cli_mode);
  const cls = acc.account_status === "matched" ? "ok" : "neutral";
  return `<span class="pill ${cls}">桌面端 ${esc(dm)} · CLI ${esc(cm)}</span>`;
}

function render() {
  const root = document.getElementById("root");
  if (!root) return;

  if (state.loading && !state.snapshot) {
    root.innerHTML = `
      <div class="app-shell">
        <div class="topbar">
          <div class="topbar-row">
            <div class="identity">
              <span class="brand-mark">A</span>
              <span class="group-title">反重力额度监控</span>
            </div>
            <span class="pill neutral"><span class="spinner"></span> 正在同步数据…</span>
          </div>
        </div>
        <div class="card">
          <div class="empty-state">正在读取本车官方水位与你的额度占比…</div>
        </div>
      </div>
    `;
    return;
  }

  const snap = state.snapshot;
  if (!snap) {
    root.innerHTML = `
      <div class="app-shell">
        <div class="topbar">
          <div class="topbar-row">
            <div class="identity">
              <span class="brand-mark">A</span>
              <span class="group-title">反重力额度监控</span>
            </div>
            <button id="btn-refresh" class="btn primary" ${state.refreshing ? "disabled" : ""}>
              ${state.refreshing ? '<span class="spinner"></span> 同步中' : "重试刷新"}
            </button>
          </div>
        </div>
        <div class="banner danger">
          <span>${esc(state.error || "暂未能获取额度数据，请检查服务端连通性与 Token 配置。")}</span>
        </div>
      </div>
    `;
    bindActions();
    return;
  }

  const group = snap.group || {};
  const member = snap.member || {};
  const overage = snap.overage || {};
  const acc = snap.account || {};
  const collector = snap.collector || {};
  const wins = snap.windows || {};
  const w5 = wins.rolling_5h || {};
  const wt = wins.today || {};
  const w7 = wins.rolling_7d || {};
  const selWin = state.selectedWindow === "5h" ? "5h" : "weekly";
  const selWinLabel = selWin === "5h" ? "这 5 小时" : "本周";
  const curWin = selWin === "5h" ? w5 : w7;

  const official = snap.official_pools || {};
  const seats = Array.isArray(snap.group_seats) ? snap.group_seats : [];
  const qs = snap.quota_share && snap.quota_share.pools ? snap.quota_share : null;
  const fair = Number(qs?.fair_share_pct || 0);
  const picked = pickMyQuotaShare(qs);
  const seatPool = picked ? picked.pool : "gemini";

  const models = Array.isArray(curWin.my_models) ? curWin.my_models : [];

  const canOpenLink = Boolean(state.hostCaps?.openLinks) && isHttpUrl(group.share_url);
  const autoLabel = state.autoRefreshEnabled
    ? `自动 ${state.countdownSec}s`
    : "自动已停";

  const overageBanner = overage.is_overage
    ? `
      <div class="banner danger">
        <div>
          <strong>⚠ 用量偏高：</strong>${esc((overage.reasons || []).join("；") || "你的用量占比超出了车队约定的均衡范围")}
        </div>
      </div>
    `
    : "";

  const errBanner = state.error
    ? `<div class="banner warning"><span>刷新提示：${esc(state.error)}</span></div>`
    : "";

  // Bars are scaled so the fair-share line sits at the same place for everyone.
  const shareBar = (used, cls) => {
    const scale = Math.max(fair * 1.5, Number(used || 0), 1);
    const width = Math.min(100, (Number(used || 0) / scale) * 100);
    const fairLeft = fair > 0 ? Math.min(100, (fair / scale) * 100) : null;
    const level = quotaShareLevel(used, fair);
    const fillCls = level === "over" ? "bar-low" : level === "near" ? "bar-mid" : cls;
    return `
      <div class="bar-track" style="position:relative">
        <div class="bar-fill ${fillCls}" style="width:${used > 0 ? Math.max(2, width) : 0}%"></div>
        ${
          fairLeft !== null
            ? `<div title="每人份额 ${esc(fmtQuotaPct(fair))}" style="position:absolute;top:-3px;bottom:-3px;left:${fairLeft}%;width:2px;background:currentColor;opacity:.45"></div>`
            : ""
        }
      </div>`;
  };

  let myShareHtml = "";
  let overFair = false;
  if (qs) {
    const rows = [];
    for (const pool of ["gemini", "third_party"]) {
      const p = qs.pools[pool] || {};
      for (const [win, label] of [
        ["weekly", "本周"],
        ["5h", "这 5 小时"],
      ]) {
        const e = p[win];
        if (!e || e.status === "no_data") continue;
        if (!isQuotaShareLive(e)) {
          rows.push(`
            <div class="quota-row">
              <div class="quota-meta">
                <span class="quota-label">${esc(POOL_LABELS[pool])} · ${label}</span>
                <span class="quota-val">刚重置，等下一次同步</span>
              </div>
            </div>`);
          continue;
        }
        const level = quotaShareLevel(e.my_used_pct, fair);
        if (level === "over") overFair = true;
        const tag = level === "over" ? " · 超出份额" : level === "near" ? " · 接近份额" : "";
        rows.push(`
          <div class="quota-row">
            <div class="quota-meta">
              <span class="quota-label">${esc(POOL_LABELS[pool])} · ${label}</span>
              <span class="quota-val">${esc(fmtQuotaPct(e.my_used_pct))}${esc(tag)}${resetSpan(e.reset_time)}</span>
            </div>
            ${shareBar(e.my_used_pct, pool === "third_party" ? "bar-3p" : "bar-me")}
            <div class="card-sub">全车已用 ${esc(fmtQuotaPct(e.official_used_pct))}${
              Number(e.unattributed_pct || 0) > 0
                ? `，其中 ${esc(fmtQuotaPct(e.unattributed_pct))} 没有车位上报`
                : ""
            }</div>
          </div>`);
      }
    }
    myShareHtml = rows.length
      ? rows.join("")
      : `<div class="card-sub">还没有官方额度数据（等 agy CLI 自动同步）</div>`;
  } else {
    myShareHtml = `
      <div class="kv-grid">
        <div class="kv-item"><span class="kv-k">近 5 小时占全车用量</span><span class="kv-v">${esc(fmtQuotaPct(w5.share_pct))}</span></div>
        <div class="kv-item"><span class="kv-k">近 7 天占全车用量</span><span class="kv-v">${esc(fmtQuotaPct(w7.share_pct))}</span></div>
      </div>
      <div class="card-sub">服务端版本较旧，暂时无法换算成占总额度的比例。</div>`;
  }

  const modelsHtml =
    models.length > 0
      ? models
          .slice(0, 6)
          .map((md) => {
            const share = Math.max(0, Math.min(100, Number(md.share_pct || 0)));
            const barCls = md.pool === "third_party" ? "bar-3p" : "bar-gemini";
            return `
              <div class="list-item">
                <div class="list-row">
                  <span class="list-name" title="${esc(md.model)}">
                    <span class="pool-dot ${md.pool === "third_party" ? "third_party" : "gemini"}"></span>
                    ${esc(md.model)}
                  </span>
                  <span class="list-val">${esc(fmtQuotaPct(share))} · ${esc(md.turns || 0)} 轮</span>
                </div>
                <div class="bar-track"><div class="bar-fill ${barCls}" style="width:${share > 0 ? Math.max(3, share) : 0}%"></div></div>
              </div>
            `;
          })
          .join("")
      : `<div class="card-sub">这段时间你没有用过</div>`;

  const seatEntry = qs?.pools?.[seatPool]?.[selWin];
  const seatOnline = new Map(seats.map((s) => [s.seat_code, s]));
  let seatsHtml;
  if (qs && isQuotaShareLive(seatEntry) && Array.isArray(seatEntry.seats) && seatEntry.seats.length > 0) {
    seatsHtml = seatEntry.seats
      .map((s) => {
        const extra = seatOnline.get(s.seat_code) || {};
        const switchedTag =
          extra.account_status === "switched_out" ? `<span class="tag-mini">非车队号</span>` : "";
        return `
          <div class="list-item">
            <div class="list-row">
              <span class="list-name">
                <span class="seat-dot ${extra.online ? "online" : "offline"}" title="${
                  extra.online ? "在线" : "离线"
                }"></span>
                ${esc(s.seat_code || "车位")}
                ${s.is_me ? '<span class="tag-me">我</span>' : ""}
                ${switchedTag}
              </span>
              <span class="list-val">${esc(fmtQuotaPct(s.used_pct))}</span>
            </div>
            ${shareBar(s.used_pct, s.is_me ? "bar-me" : "bar-peer")}
          </div>
        `;
      })
      .join("");
  } else if (seats.length > 0) {
    const use7d = selWin === "weekly";
    seatsHtml = seats
      .map((s) => {
        const share = Math.max(0, Math.min(100, Number(use7d ? s.share_pct_7d || 0 : s.share_pct_5h || 0)));
        return `
          <div class="list-item">
            <div class="list-row">
              <span class="list-name">
                <span class="seat-dot ${s.online ? "online" : "offline"}"></span>
                ${esc(s.seat_code || "车位")}
                ${s.is_me ? '<span class="tag-me">我</span>' : ""}
              </span>
              <span class="list-val">占全车用量 ${esc(fmtQuotaPct(share))}</span>
            </div>
            <div class="bar-track"><div class="bar-fill ${s.is_me ? "bar-me" : "bar-peer"}" style="width:${
              share > 0 ? Math.max(3, share) : 0
            }%"></div></div>
          </div>
        `;
      })
      .join("");
  } else {
    seatsHtml = `<div class="card-sub">暂无全车对比数据</div>`;
  }
  const statusBad = overage.is_overage || overFair;
  const statusText = overage.is_overage ? "⚠ 用量偏高" : overFair ? "⚠ 超出每人份额" : "✓ 用量正常";

  const skippedText =
    Number(acc.records_skipped_total || 0) > 0
      ? ` · 已跳过非车队号记录 ${acc.records_skipped_total} 条`
      : "";
  const errCountText =
    Number(collector.error_count || 0) > 0 ? ` · 异常 ${collector.error_count} 次` : "";

  root.innerHTML = `
    <div class="app-shell">
      <header class="topbar">
        <div class="topbar-row">
          <div class="identity">
            <span class="brand-mark">A</span>
            <span class="group-title" title="${esc(group.name || "家庭组")}">${esc(
              group.name || "家庭组"
            )}</span>
            <span class="pill seat">${esc(member.seat_code || "本车位")}</span>
            <span class="pill ${statusBad ? "danger" : "ok"}">${esc(statusText)}</span>
          </div>
          <div class="actions">
            <button id="btn-auto" class="btn ${
              state.autoRefreshEnabled ? "auto-on" : "auto-off"
            }" title="点击切换 60 秒自动静默刷新">
              ${esc(autoLabel)}
            </button>
            <button id="btn-refresh" class="btn primary" ${state.refreshing ? "disabled" : ""}>
              ${state.refreshing ? '<span class="spinner"></span> 同步中' : "立即刷新"}
            </button>
          </div>
        </div>
        <div class="badges-row">
          ${renderAccountBadge(acc)}
          ${
            member.expires_at
              ? `<span class="pill neutral">到期 ${esc(member.expires_at)}</span>`
              : ""
          }
          ${
            group.active_member_count
              ? `<span class="pill neutral">车位 ${esc(group.active_member_count)}/${esc(
                  group.seat_limit || group.active_member_count
                )}</span>`
              : ""
          }
        </div>
      </header>

      ${overageBanner}
      ${errBanner}

      <section class="card">
        <div class="card-head">
          <span class="card-title">车队额度还剩多少</span>
          <span class="card-sub">${
            collector.official_quota_last_sync_at
              ? `同步于 ${esc(fmtLocalTime(collector.official_quota_last_sync_at))}`
              : "官方数据，由 agy CLI 自动同步"
          }</span>
        </div>
        <div class="pools-grid">
          ${renderPoolBox("Gemini 池", "gemini", official.gemini, official.fallback_latest?.gemini)}
          ${renderPoolBox(
            "Claude & GPT 池",
            "third_party",
            official.third_party,
            official.fallback_latest?.third_party
          )}
        </div>
      </section>

      <div class="grid-main">
        <section class="card">
          <div class="card-head">
            <span class="card-title">我用了总额度多少</span>
            <span class="card-sub">${
              fair > 0
                ? `${esc(qs?.seat_limit || group.seat_limit || "")} 人车 · 每人份额 ${esc(fmtQuotaPct(fair))}`
                : ""
            }</span>
          </div>
          <div class="list-block">${myShareHtml}</div>
          ${qs ? `<div class="card-sub">${esc(QUOTA_SHARE_HINT)}</div>` : ""}
          <div class="win-tabs">
            <button class="win-tab ${selWin === "weekly" ? "active" : ""}" data-win="weekly">
              <span class="win-tab-label">本周</span>
            </button>
            <button class="win-tab ${selWin === "5h" ? "active" : ""}" data-win="5h">
              <span class="win-tab-label">这 5 小时</span>
            </button>
          </div>
          <div class="card-head">
            <span class="card-title">主要用在哪些模型</span>
            <span class="card-sub">${selWin === "5h" ? "近 5 小时" : "近 7 天"} · ${esc(curWin.my_turns || 0)} 轮</span>
          </div>
          <div class="list-block">${modelsHtml}</div>
        </section>

        <section class="card">
          <div class="card-head">
            <span class="card-title">全车谁用得多</span>
            <span class="card-sub">${
              qs ? `${esc(POOL_LABELS[seatPool])} · ${selWinLabel} · 占总额度` : selWin === "5h" ? "近 5 小时" : "近 7 天"
            } · 只显示车位号</span>
          </div>
          <div class="list-block">${seatsHtml}</div>
        </section>
      </div>

      <footer class="footer">
        <div class="footer-top">
          <div class="sync-meta">
            <span class="seat-dot ${collector.running ? "online" : "offline"}"></span>
            <span>上次同步：${esc(fmtLocalTime(snap.fetched_at || collector.last_report_at))}${esc(
              skippedText
            )}${esc(errCountText)}</span>
          </div>
          ${
            canOpenLink
              ? `<button id="btn-open-board" class="btn">打开浏览器看板 ↗</button>`
              : ""
          }
        </div>
        <div class="privacy-note">
          只统计模型名和用量数字，不上传对话内容、邮箱或密码。
        </div>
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

  const openBtn = document.getElementById("btn-open-board");
  if (openBtn) {
    openBtn.addEventListener("click", async () => {
      const url = state.snapshot?.group?.share_url;
      if (!isHttpUrl(url)) return;
      try {
        await app.openLink({ url });
      } catch {
        // Ignore if host declines openLink
      }
    });
  }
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
    state.hostCaps = app.getHostCapabilities() || {};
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
