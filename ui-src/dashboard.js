import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";

const AUTO_REFRESH_SECONDS = 60;
const FALLBACK_FETCH_DELAY_MS = 1500;

const state = {
  snapshot: null,
  loading: true,
  refreshing: false,
  error: null,
  selectedWindow: "rolling_5h", // "rolling_5h" | "today" | "rolling_7d"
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

function fmtNum(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v)) return "0";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtPts(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v)) return "0.0";
  return v >= 1000 ? v.toFixed(0) : v.toFixed(1);
}

function fmtPct(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v)) return "0%";
  const clamped = Math.max(0, Math.min(100, v));
  return clamped % 1 === 0 ? `${clamped.toFixed(0)}%` : `${clamped.toFixed(1)}%`;
}

function fmtResetCountdown(resetIso) {
  if (!resetIso) return "满额/未计时";
  const ts = Date.parse(resetIso);
  if (Number.isNaN(ts) || new Date(ts).getUTCFullYear() <= 1970) return "满额/未计时";
  const diffMs = ts - Date.now();
  if (diffMs <= 0) return "即将重置";
  const totalMins = Math.ceil(diffMs / 60000);
  const days = Math.floor(totalMins / (24 * 60));
  const hours = Math.floor((totalMins % (24 * 60)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return `${days}天${hours}h 后重置`;
  if (hours > 0) return `${hours}h${mins}m 后重置`;
  return `${Math.max(1, mins)}m 后重置`;
}

function fmtLocalTime(isoStr) {
  if (!isoStr) return "尚未同步";
  const dt = new Date(isoStr);
  if (Number.isNaN(dt.getTime())) return String(isoStr);
  const pad = (x) => String(x).padStart(2, "0");
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`;
}

function fmtModeCn(mode) {
  return { carpool: "车队号", other: "已切他号", unknown: "待识别" }[mode] || "未知";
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
            <span class="quota-label">5h 池</span>
            <span>
              <span class="quota-val">${esc(fmtPct(pct))}</span>
              <span class="quota-reset"> · ${esc(fmtResetCountdown(b5.reset_time))}</span>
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
            <span class="quota-label">每周池</span>
            <span>
              <span class="quota-val">${esc(fmtPct(pct))}</span>
              <span class="quota-reset"> · ${esc(fmtResetCountdown(bw.reset_time))}</span>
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
          <span class="quota-label">最新快照</span>
          <span class="quota-val">${esc(fmtPct(pct))}</span>
        </div>
        <div class="bar-track"><div class="bar-fill ${quotaBarClass(pct)}" style="width:${pct}%"></div></div>
      </div>
    `;
  } else {
    bodyHtml = `<div class="card-sub">暂无官方池子快照（待 agy CLI 自动同步）</div>`;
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
    return `<span class="pill neutral">全量统计（未绑邮箱过滤）</span>`;
  }
  if (acc.account_status === "switched_out") {
    return `<span class="pill warn">已切他号 · 暂停统计</span>`;
  }
  const dm = fmtModeCn(acc.desktop_mode);
  const cm = fmtModeCn(acc.cli_mode);
  const cls = acc.account_status === "matched" ? "ok" : "neutral";
  return `<span class="pill ${cls}">桌面:${esc(dm)} / CLI:${esc(cm)}</span>`;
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
  const curWin =
    state.selectedWindow === "today"
      ? wt
      : state.selectedWindow === "rolling_7d"
        ? w7
        : w5;

  const official = snap.official_pools || {};
  const seats = Array.isArray(snap.group_seats) ? snap.group_seats : [];
  const use7dSeats = state.selectedWindow === "rolling_7d";

  const models = Array.isArray(curWin.my_models) ? curWin.my_models : [];
  const maxModelPts = models.reduce((m, item) => Math.max(m, Number(item.equivalent_points || 0)), 0) || 1;

  const canOpenLink = Boolean(state.hostCaps?.openLinks) && isHttpUrl(group.share_url);
  const autoLabel = state.autoRefreshEnabled
    ? `自动 ${state.countdownSec}s`
    : "自动已停";

  const overageBanner = overage.is_overage
    ? `
      <div class="banner danger">
        <div>
          <strong>⚠ 超额预警：</strong>${esc((overage.reasons || []).join("；") || "当前消耗占比超出车队均衡阈值")}
        </div>
      </div>
    `
    : "";

  const errBanner = state.error
    ? `<div class="banner warning"><span>刷新提示：${esc(state.error)}</span></div>`
    : "";

  const budgetHtml =
    curWin.group_budget_points != null && Number(curWin.group_budget_points) > 0
      ? (() => {
          const usedPct = Math.max(0, Math.min(100, Number(curWin.group_budget_used_pct || 0)));
          const barCls = usedPct >= 85 ? "bar-low" : usedPct >= 60 ? "bar-mid" : "bar-gemini";
          return `
            <div class="quota-row">
              <div class="quota-meta">
                <span class="quota-label">全车参考预算进度</span>
                <span class="quota-val">${esc(fmtPts(curWin.group_total_equivalent_points))} / ${esc(
                  fmtPts(curWin.group_budget_points)
                )} pt (${esc(fmtPct(usedPct))})</span>
              </div>
              <div class="bar-track"><div class="bar-fill ${barCls}" style="width:${usedPct}%"></div></div>
            </div>
          `;
        })()
      : "";

  const modelsHtml =
    models.length > 0
      ? models
          .slice(0, 6)
          .map((md) => {
            const pts = Number(md.equivalent_points || 0);
            const width = Math.max(4, Math.min(100, Math.round((pts / maxModelPts) * 100)));
            const barCls = md.pool === "third_party" ? "bar-3p" : "bar-gemini";
            return `
              <div class="list-item">
                <div class="list-row">
                  <span class="list-name" title="${esc(md.model)}">
                    <span class="pool-dot ${md.pool === "third_party" ? "third_party" : "gemini"}"></span>
                    ${esc(md.model)}
                  </span>
                  <span class="list-val">${esc(fmtPts(pts))} pt · ${esc(md.turns || 0)} 轮</span>
                </div>
                <div class="bar-track"><div class="bar-fill ${barCls}" style="width:${width}%"></div></div>
              </div>
            `;
          })
          .join("")
      : `<div class="card-sub">当前窗口暂无个人消耗记录</div>`;

  const seatsHtml =
    seats.length > 0
      ? seats
          .map((s) => {
            const pts = use7dSeats ? Number(s.points_7d || 0) : Number(s.points_5h || 0);
            const share = Math.max(
              0,
              Math.min(100, Number(use7dSeats ? s.share_pct_7d || 0 : s.share_pct_5h || 0))
            );
            const switchedTag =
              s.account_status === "switched_out"
                ? `<span class="tag-mini">切他号</span>`
                : "";
            return `
              <div class="list-item">
                <div class="list-row">
                  <span class="list-name">
                    <span class="seat-dot ${s.online ? "online" : "offline"}" title="${
                      s.online ? "在线" : "离线"
                    }"></span>
                    ${esc(s.seat_code || "车位")}
                    ${s.is_me ? '<span class="tag-me">我</span>' : ""}
                    ${switchedTag}
                  </span>
                  <span class="list-val">${esc(fmtPts(pts))} pt · ${esc(fmtPct(share))}</span>
                </div>
                <div class="bar-track">
                  <div class="bar-fill ${s.is_me ? "bar-me" : "bar-peer"}" style="width:${
                    share > 0 ? Math.max(3, share) : 0
                  }%"></div>
                </div>
              </div>
            `;
          })
          .join("")
      : `<div class="card-sub">暂无全车车位对比数据（服务端升级 V2.2 后展示）</div>`;

  const skippedText =
    Number(acc.records_skipped_total || 0) > 0
      ? ` · 已跳过非车队 ${acc.records_skipped_total} 条`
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
            <span class="pill ${overage.is_overage ? "danger" : "ok"}">${
              overage.is_overage ? "⚠ 超额预警" : "✓ 用量正常"
            }</span>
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
          <span class="card-title">官方实时池子水位</span>
          <span class="card-sub">${
            collector.official_quota_last_sync_at
              ? `同步于 ${esc(fmtLocalTime(collector.official_quota_last_sync_at))}`
              : "由 agy CLI 自动上报"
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
            <span class="card-title">我的额度与占比</span>
            <span class="card-sub">全车累计 ${esc(fmtPts(curWin.group_total_equivalent_points))} pt</span>
          </div>
          <div class="win-tabs">
            <button class="win-tab ${state.selectedWindow === "rolling_5h" ? "active" : ""}" data-win="rolling_5h">
              <span class="win-tab-label">近 5h</span>
              <span class="win-tab-pts">${esc(fmtPts(w5.my_equivalent_points))} pt</span>
              <span class="win-tab-share">占 ${esc(fmtPct(w5.share_pct))}</span>
            </button>
            <button class="win-tab ${state.selectedWindow === "today" ? "active" : ""}" data-win="today">
              <span class="win-tab-label">今日</span>
              <span class="win-tab-pts">${esc(fmtPts(wt.my_equivalent_points))} pt</span>
              <span class="win-tab-share">占 ${esc(fmtPct(wt.share_pct))}</span>
            </button>
            <button class="win-tab ${state.selectedWindow === "rolling_7d" ? "active" : ""}" data-win="rolling_7d">
              <span class="win-tab-label">近 7d</span>
              <span class="win-tab-pts">${esc(fmtPts(w7.my_equivalent_points))} pt</span>
              <span class="win-tab-share">占 ${esc(fmtPct(w7.share_pct))}</span>
            </button>
          </div>
          <div class="win-detail">
            <div class="kv-grid">
              <div class="kv-item">
                <span class="kv-k">我的等效点数</span>
                <span class="kv-v">${esc(fmtPts(curWin.my_equivalent_points))} pt</span>
              </div>
              <div class="kv-item">
                <span class="kv-k">占全车比例</span>
                <span class="kv-v">${esc(fmtPct(curWin.share_pct))}</span>
              </div>
              <div class="kv-item">
                <span class="kv-k">对话轮次</span>
                <span class="kv-v">${esc(curWin.my_turns || 0)} 轮</span>
              </div>
              <div class="kv-item">
                <span class="kv-k">输入 / 输出</span>
                <span class="kv-v">${esc(fmtNum(curWin.my_input_tokens))} / ${esc(
                  fmtNum(curWin.my_output_tokens)
                )}</span>
              </div>
            </div>
            ${budgetHtml}
          </div>
          <div class="card-head">
            <span class="card-title">按模型消耗（${esc(curWin.label || "当前窗口")}）</span>
          </div>
          <div class="list-block">${modelsHtml}</div>
        </section>

        <section class="card">
          <div class="card-head">
            <span class="card-title">全车车位公平占比</span>
            <span class="card-sub">${use7dSeats ? "近 7 天" : "近 5 小时"} · 纯脱敏</span>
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
          透明隐私承诺：仅统计模型名与 Token 数字，切号过滤仅在本机做 SHA-256 哈希比对，绝不上传对话正文、私人邮箱或任何凭证。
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
