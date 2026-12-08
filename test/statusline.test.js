import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  buildCachePatchFromMyUsage,
  readStatusCache,
  writeStatusCache,
} from "../src/status-cache.js";
import {
  displayWidth,
  renderStatusLine,
  stripAnsi,
} from "../src/statusline.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, "..", "bin", "antigravity-usage-mcp.js");

function runStatuslineCli(args = [], { input = "", env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const child = spawn(process.execPath, [BIN_PATH, "statusline", ...args], {
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c) => {
      stderr += c.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({
        code,
        stdout,
        stderr,
        elapsedMs: performance.now() - t0,
      });
    });
    if (input !== undefined && input !== null) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

test("status-cache atomically merges fields and never writes tokens or emails", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agm-cache-test-"));
  try {
    const cachePath = path.join(tmpDir, "status-cache.json");
    const patch = buildCachePatchFromMyUsage(
      {
        member: { seat_code: "车位1", account_filter_enabled: true },
        group: { name: "土区" },
        windows: {
          rolling_5h: { my_equivalent_points: 2022.3, share_pct: 100.0 },
        },
        overage: { is_overage: false },
        pool_snapshots: {
          official_latest: {
            gemini: {
              "5h": { remaining_pct: 90.0, reset_time: "2026-12-07T16:00:00Z" },
              weekly: { remaining_pct: 81.0, reset_time: "2026-12-13T05:00:00Z" },
            },
          },
        },
      },
      {
        account_status: "matched",
        account_modes: { desktop: "carpool", cli: "carpool" },
      }
    );

    // Even if extra sensitive keys were passed to writeStatusCache, they must be stripped
    writeStatusCache(cachePath, {
      ...patch,
      api_token: "agm_super_secret",
      email: "private@example.com",
    });

    const raw = fs.readFileSync(cachePath, "utf8");
    assert.ok(!raw.includes("agm_super_secret"));
    assert.ok(!raw.includes("private@example.com"));

    const loaded = readStatusCache(cachePath);
    assert.equal(loaded.group_name, "土区");
    assert.equal(loaded.seat_code, "车位1");
    assert.equal(loaded.my_points_5h, 2022.3);
    assert.equal(loaded.share_pct_5h, 100);
    assert.equal(loaded.account_status, "matched");
    assert.equal(loaded.official_latest.gemini["5h"].remaining_pct, 90);

    // Partial update preserves group_name & my_points_5h
    writeStatusCache(cachePath, {
      account_status: "switched_out",
      cli_mode: "other",
    });
    const after = readStatusCache(cachePath);
    assert.equal(after.group_name, "土区");
    assert.equal(after.my_points_5h, 2022.3);
    assert.equal(after.account_status, "switched_out");
    assert.equal(after.cli_mode, "other");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("renderStatusLine handles normal, stdin live quota override, switched_out, overage, narrow widths, and empty cache", () => {
  const baseCache = {
    updated_at: "2026-12-07T12:00:00Z",
    group_name: "土区",
    seat_code: "车位1",
    my_points_5h: 2022,
    share_pct_5h: 100,
    overage: false,
    account_status: "matched",
    desktop_mode: "carpool",
    cli_mode: "carpool",
    official_latest: {
      gemini: {
        "5h": { remaining_pct: 70, reset_time: null },
        weekly: { remaining_pct: 81, reset_time: null },
      },
      third_party: { "5h": null, weekly: null },
    },
  };

  // 1. Normal mode: stdin live quota (93%) overrides cached 70%
  const normal = renderStatusLine({
    cacheData: baseCache,
    stdinData: {
      quota: {
        "gemini-5h": { remaining_fraction: 0.93 },
      },
      terminal_width: 120,
    },
    noColor: true,
  });
  assert.equal(normal.state, "normal");
  assert.equal(normal.plain, "🚗 土区·车位1 │ 车队还剩 93%（本周 81%） │ 我占全车 100%（近5h） │ 车队号");
  assert.equal(normal.text, normal.plain);

  // Colored output contains ANSI escape codes and strips cleanly to the same plain text
  const colored = renderStatusLine({
    cacheData: baseCache,
    stdinData: { quota: { "gemini-5h": { remaining_fraction: 0.93 } }, terminal_width: 120 },
    noColor: false,
  });
  assert.ok(colored.text.includes("\x1b["));
  assert.equal(stripAnsi(colored.text), normal.plain);

  // 2. Switched out mode
  const switched = renderStatusLine({
    cacheData: { ...baseCache, account_status: "switched_out", cli_mode: "other" },
    noColor: true,
  });
  assert.equal(switched.state, "switched_out");
  assert.equal(switched.plain, "🚗 土区·车位1 │ 已切到非车队号（暂停统计）");

  // 3. Overage warning
  const over = renderStatusLine({
    cacheData: { ...baseCache, overage: true, share_pct_5h: 48 },
    noColor: true,
  });
  assert.equal(over.state, "overage");
  assert.ok(over.plain.includes("⚠超额"));
  assert.ok(over.plain.includes("我占全车 48%（近5h）"));

  // 4. Narrow terminal adaptation (must NEVER exceed terminal_width columns)
  for (const w of [58, 42, 28, 18]) {
    const narrow = renderStatusLine({
      cacheData: { ...baseCache, overage: true },
      stdinData: { terminal_width: w },
      noColor: true,
    });
    assert.ok(
      displayWidth(narrow.plain) <= w,
      `width=${w} exceeded: got ${displayWidth(narrow.plain)} for "${narrow.plain}"`
    );
  }

  // 5. No cache + live stdin quota
  const noCacheWithQuota = renderStatusLine({
    cacheData: null,
    stdinData: {
      quota: {
        "gemini-5h": { remaining_fraction: 0.88 },
        "gemini-weekly": { remaining_fraction: 0.77 },
      },
      terminal_width: 100,
    },
    noColor: true,
  });
  assert.equal(noCacheWithQuota.state, "unsynced");
  assert.ok(noCacheWithQuota.plain.includes("车队还剩 88%"));
  assert.ok(noCacheWithQuota.plain.includes("本周 77%"));
  assert.ok(noCacheWithQuota.plain.includes("待同步"));

  // 6. No cache + empty stdin
  const emptyFallback = renderStatusLine({
    cacheData: null,
    stdinData: null,
    noColor: true,
  });
  assert.equal(emptyFallback.state, "unsynced");
  assert.equal(emptyFallback.plain, "🚗 额度监控 · 待同步");
});

test("CLI statusline subcommand handles malformed stdin, --json, --no-color, and never echoes stdin email", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agm-statusline-cli-"));
  try {
    const cachePath = path.join(tmpDir, "status-cache.json");
    writeStatusCache(cachePath, {
      group_name: "土区",
      seat_code: "车位1",
      my_points_5h: 512,
      share_pct_5h: 25,
      overage: false,
      account_status: "matched",
      desktop_mode: "carpool",
      cli_mode: "carpool",
      official_latest: {
        gemini: {
          "5h": { remaining_pct: 91, reset_time: null },
          weekly: { remaining_pct: 84, reset_time: null },
        },
      },
    });

    // Normal JSON stdin with private email (email must NEVER appear in output)
    const res1 = await runStatuslineCli(["--no-color", "--cache-file", cachePath], {
      input: JSON.stringify({
        email: "very.private.user@example.com",
        terminal_width: 110,
        quota: { "gemini-5h": { remaining_fraction: 0.95 } },
      }),
    });
    assert.equal(res1.code, 0, `stderr=${res1.stderr}`);
    assert.ok(res1.stdout.includes("🚗 土区·车位1"));
    assert.ok(res1.stdout.includes("车队还剩 95%"));
    assert.ok(res1.stdout.includes("我占全车 25%"));
    assert.ok(!res1.stdout.includes("very.private.user@example.com"));
    assert.equal(res1.stdout.trim().split("\n").length, 1, "statusline must print a single line");

    // Malformed JSON stdin still succeeds cleanly using local cache
    const res2 = await runStatuslineCli(["--json", "--no-color", "--cache-file", cachePath], {
      input: "{not valid json",
    });
    assert.equal(res2.code, 0);
    const parsed = JSON.parse(res2.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.has_cache, true);
    assert.equal(parsed.state, "normal");
    assert.equal(parsed.quota.gemini_5h, 91);

    // Missing cache + empty stdin falls back cleanly
    const res3 = await runStatuslineCli(["--no-color", "--cache-file", path.join(tmpDir, "none.json")], {
      input: "",
    });
    assert.equal(res3.code, 0);
    assert.equal(res3.stdout.trim(), "🚗 额度监控 · 待同步");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("status line shows my share of the total quota against the fair share", async () => {
  const { renderStatusLine } = await import("../src/statusline.js");
  const { formatMyUsageChineseReport } = await import("../src/reporter.js");
  const now = new Date("2026-12-08T10:00:00Z");
  const quotaShare = {
    fair_share_pct: 20,
    seat_limit: 5,
    pools: {
      gemini: {
        "5h": { status: "ok", my_used_pct: 0.35, official_used_pct: 0.35, reset_time: "2026-12-08T12:03:02Z" },
        weekly: { status: "ok", my_used_pct: 23.4, official_used_pct: 40, reset_time: "2026-12-13T05:11:56Z" },
      },
      third_party: { "5h": null, weekly: null },
    },
  };
  const cache = {
    group_name: "土区",
    seat_code: "车位1",
    my_points_5h: 5753.65,
    share_pct_5h: 100,
    account_status: "matched",
    quota_share: quotaShare,
  };

  const wide = renderStatusLine({ cacheData: cache, noColor: true, now });
  assert.ok(wide.plain.includes("我用了总额度 本周 23.4% · 5h 0.4%（每人 20%）"), wide.plain);
  assert.ok(!wide.plain.includes("100%（近5h）"));
  const narrow = renderStatusLine({ cacheData: cache, noColor: true, now, terminalWidth: 40 });
  assert.ok(narrow.plain.includes("我本周 23.4%/20%"), narrow.plain);

  // Over the fair share is highlighted in red.
  const colored = renderStatusLine({ cacheData: cache, now });
  assert.ok(colored.text.includes("\x1b[1m\x1b[31m23.4%"), JSON.stringify(colored.text));

  // Once the official window has reset, the stale number is not shown.
  const later = renderStatusLine({ cacheData: cache, noColor: true, now: new Date("2026-12-14T00:00:00Z") });
  assert.ok(!later.plain.includes("23.4%"), later.plain);
  assert.ok(!later.plain.includes("我占全车"), later.plain);

  const report = formatMyUsageChineseReport({
    member: { seat_code: "车位1" },
    group: { name: "土区" },
    overage: { is_overage: false },
    windows: {},
    quota_share: quotaShare,
  });
  assert.ok(report.startsWith("【土区 · 车位1】⚠ 超出每人份额"), report);
  assert.ok(report.includes("本周 23.4%（超出份额）"), report);
});
