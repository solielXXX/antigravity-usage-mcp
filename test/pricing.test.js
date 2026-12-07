import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateEquivalentPoints,
  estimateTokensFromText,
  extractThinkingLevelFromModel,
  normalizeModel,
} from "../src/pricing.js";

test("model normalization and thinking suffix parity with Python", () => {
  assert.deepEqual(normalizeModel("gemini-4-carbon-high"), {
    canonicalModel: "gemini-4-carbon",
    pool: "gemini",
    thinkingLevel: "high",
  });
  assert.deepEqual(normalizeModel("gemini-4-neon-xhigh"), {
    canonicalModel: "gemini-4-neon",
    pool: "gemini",
    thinkingLevel: "xhigh",
  });
  assert.deepEqual(normalizeModel("gemini-4-hydrogen-tiered-xhigh"), {
    canonicalModel: "gemini-4-hydrogen",
    pool: "gemini",
    thinkingLevel: "xhigh",
  });
  assert.deepEqual(normalizeModel("claude-sonnet-4-5"), {
    canonicalModel: "claude-sonnet",
    pool: "third_party",
    thinkingLevel: null,
  });
  assert.deepEqual(normalizeModel("anthropic/claude-opus-4-1"), {
    canonicalModel: "claude-opus",
    pool: "third_party",
    thinkingLevel: null,
  });
  assert.deepEqual(normalizeModel("gemini-4-carbon-high", "low"), {
    canonicalModel: "gemini-4-carbon",
    pool: "gemini",
    thinkingLevel: "low",
  });
});

test("extract xhigh before high", () => {
  assert.deepEqual(extractThinkingLevelFromModel("models/gemini-4-carbon-xhigh"), {
    model: "gemini-4-carbon",
    thinkingLevel: "xhigh",
  });
});

test("equivalent points pricing and thinking multiplier rules", () => {
  const carbon = calculateEquivalentPoints({
    model: "gemini-4-carbon",
    inputTokens: 1_000_000,
    outputTokens: 1_000_000,
  });
  assert.equal(carbon.pool, "gemini");
  assert.equal(carbon.equivalent_points, 2400);

  const xhigh = calculateEquivalentPoints({
    model: "gemini-4-carbon",
    inputTokens: 100_000,
    outputTokens: 100_000,
    thinkingLevel: "xhigh",
  });
  // 40 + 200 * 2.6 = 560
  assert.equal(xhigh.applied_thinking_multiplier, 2.6);
  assert.equal(xhigh.equivalent_points, 560);

  // Explicit thinking tokens must NOT double-apply multiplier
  const explicit = calculateEquivalentPoints({
    model: "gemini-4-carbon",
    inputTokens: 100_000,
    outputTokens: 50_000,
    thinkingTokens: 50_000,
    thinkingLevel: "xhigh",
  });
  assert.equal(explicit.applied_thinking_multiplier, 1.0);
  assert.equal(explicit.equivalent_points, 240);
});

test("mixed CJK and ASCII token estimation", () => {
  assert.equal(estimateTokensFromText(""), 0);
  assert.equal(estimateTokensFromText(null), 0);
  assert.equal(estimateTokensFromText("hello world!"), 3);
  assert.equal(estimateTokensFromText("反重力测"), 6);
  assert.equal(estimateTokensFromText("test中文"), Math.ceil(4 / 4 + 2 * 1.5));
});
