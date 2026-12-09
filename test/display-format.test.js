import test from "node:test";
import assert from "node:assert/strict";

import { fmtModelName, fmtResetIn, splitQuotaWindow } from "../src/display-format.js";

test("reset time reads as time left", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  assert.equal(fmtResetIn("2026-12-08T12:45:00Z", now), "45 分钟后重置");
  assert.equal(fmtResetIn("2026-12-08T15:30:00Z", now), "3.5 小时后重置");
  assert.equal(fmtResetIn("2026-12-12T09:00:00Z", now), "4 天后重置");
  assert.equal(fmtResetIn("2026-12-08T11:00:00Z", now), null);
  assert.equal(fmtResetIn(null, now), null);
});

test("model ids read as names", () => {
  assert.equal(fmtModelName("gemini-4-neon"), "Gemini 4 Neon");
  assert.equal(fmtModelName("claude-opus"), "Claude Opus");
  assert.equal(fmtModelName("gpt-5"), "GPT 5");
  assert.equal(fmtModelName(""), "未知模型");
});

test("a window splits into mine / others / unreported / remaining", () => {
  const now = new Date("2026-12-08T12:00:00Z");
  const live = { status: "ok", reset_time: "2026-12-09T00:00:00Z" };
  assert.deepEqual(splitQuotaWindow({ ...live, official_used_pct: 40, my_used_pct: 10, unattributed_pct: 0 }, now), {
    used: 40, mine: 10, others: 30, unreported: 0, remaining: 60,
  });
  assert.deepEqual(splitQuotaWindow({ ...live, official_used_pct: 10.64, my_used_pct: 0, unattributed_pct: 10.64 }, now), {
    used: 10.64, mine: 0, others: 0, unreported: 10.64, remaining: 89.36,
  });
  assert.equal(splitQuotaWindow({ status: "reset", my_used_pct: 1 }, now), null);
});
