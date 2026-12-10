/**
 * Model normalization, pool routing, equivalent-point pricing, and mixed CJK/ASCII
 * token estimation. Mirrors `common/pricing.py` for 100% parity.
 */

export const DEFAULT_PRICING = {
  points_per_usd: 100.0,
  cache_read_discount: 0.1,
  models: {
    "gemini-4-carbon": {
      pool: "gemini",
      input_per_million: 4.0,
      output_per_million: 20.0,
    },
    "gemini-4-neon": {
      pool: "gemini",
      input_per_million: 3.0,
      output_per_million: 15.0,
    },
    "gemini-4-hydrogen": {
      pool: "gemini",
      input_per_million: 0.5,
      output_per_million: 2.5,
    },
    default: {
      pool: "gemini",
      input_per_million: 3.0,
      output_per_million: 15.0,
    },
    "claude-sonnet": {
      pool: "third_party",
      input_per_million: 3.0,
      output_per_million: 15.0,
    },
    "claude-opus": {
      pool: "third_party",
      input_per_million: 15.0,
      output_per_million: 75.0,
    },
  },
  thinking_multipliers: {
    low: 1.0,
    medium: 1.3,
    high: 1.8,
    xhigh: 2.6,
  },
};

const THINKING_ALIASES = {
  low: "low",
  min: "low",
  minimal: "low",
  none: "low",
  off: "low",
  medium: "medium",
  med: "medium",
  mid: "medium",
  normal: "medium",
  standard: "medium",
  high: "high",
  xhigh: "xhigh",
  extra_high: "xhigh",
  "extra-high": "xhigh",
  extrahigh: "xhigh",
  very_high: "xhigh",
  "very-high": "xhigh",
  max: "xhigh",
  ultra: "xhigh",
};

const PROVIDER_PREFIX_RE =
  /^(?:models\/|google\/|vertex\/|anthropic\/|openai\/|openrouter\/|bedrock\/)/i;

// Order matters: check xhigh/extra-high before high!
const MODEL_THINKING_SUFFIX_RE =
  /(?:[\s_\-:/]+|\()(?<level>xhigh|extra[-_ ]?high|very[-_ ]?high|high|medium|med|low)\)?$/i;

const THIRD_PARTY_HINTS = [
  "claude",
  "anthropic",
  "gpt-",
  "gpt4",
  "chatgpt",
  "openai",
  "o1-",
  "o3-",
  "o4-",
  "deepseek",
  "qwen",
  "llama",
  "mistral",
  "grok",
];

export function normalizeThinkingLevel(level) {
  if (level === null || level === undefined) return null;
  const cleaned = String(level).trim().toLowerCase();
  if (!cleaned) return null;
  return THINKING_ALIASES[cleaned] ?? null;
}

export function extractThinkingLevelFromModel(rawModel) {
  if (!rawModel) return { model: "default", thinkingLevel: null };
  let cleaned = String(rawModel).trim();
  if (!cleaned) return { model: "default", thinkingLevel: null };

  cleaned = cleaned.replace(PROVIDER_PREFIX_RE, "").trim();
  let thinkingLevel = null;

  const match = cleaned.match(MODEL_THINKING_SUFFIX_RE);
  if (match && match.index !== undefined) {
    thinkingLevel = normalizeThinkingLevel(match.groups?.level);
    cleaned = cleaned.slice(0, match.index).replace(/^[\s\-_:/()]+|[\s\-_:/()]+$/g, "");
  }

  return {
    model: cleaned.toLowerCase() || "default",
    thinkingLevel,
  };
}

export function normalizeModel(rawModel, explicitThinkingLevel = null, modelsConfig = null) {
  const modelsCfg = modelsConfig || DEFAULT_PRICING.models;
  const { model: cleaned, thinkingLevel: suffixThinking } = extractThinkingLevelFromModel(rawModel);

  const explicitNorm = normalizeThinkingLevel(explicitThinkingLevel);
  const resolvedThinking = explicitNorm !== null ? explicitNorm : suffixThinking;

  const slug = cleaned.replace(/[\s_]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug || slug === "default") {
    return {
      canonicalModel: "default",
      pool: modelsCfg.default?.pool || "gemini",
      thinkingLevel: resolvedThinking,
    };
  }

  if (slug !== "default" && Object.prototype.hasOwnProperty.call(modelsCfg, slug)) {
    return {
      canonicalModel: slug,
      pool: modelsCfg[slug].pool || "gemini",
      thinkingLevel: resolvedThinking,
    };
  }

  if (slug.includes("carbon")) {
    return {
      canonicalModel: "gemini-4-carbon",
      pool: modelsCfg["gemini-4-carbon"]?.pool || "gemini",
      thinkingLevel: resolvedThinking,
    };
  }
  if (slug.includes("neon")) {
    return {
      canonicalModel: "gemini-4-neon",
      pool: modelsCfg["gemini-4-neon"]?.pool || "gemini",
      thinkingLevel: resolvedThinking,
    };
  }
  if (slug.includes("hydrogen") || (slug.includes("gemini") && (slug.includes("flash") || slug.includes("lite")))) {
    return {
      canonicalModel: "gemini-4-hydrogen",
      pool: modelsCfg["gemini-4-hydrogen"]?.pool || "gemini",
      thinkingLevel: resolvedThinking,
    };
  }

  if (slug.includes("claude") && slug.includes("opus")) {
    return {
      canonicalModel: "claude-opus",
      pool: modelsCfg["claude-opus"]?.pool || "third_party",
      thinkingLevel: resolvedThinking,
    };
  }
  if (slug.includes("claude") || slug.includes("sonnet")) {
    return {
      canonicalModel: "claude-sonnet",
      pool: modelsCfg["claude-sonnet"]?.pool || "third_party",
      thinkingLevel: resolvedThinking,
    };
  }
  if (slug.includes("opus")) {
    return {
      canonicalModel: "claude-opus",
      pool: modelsCfg["claude-opus"]?.pool || "third_party",
      thinkingLevel: resolvedThinking,
    };
  }

  for (const [key, spec] of Object.entries(modelsCfg)) {
    if (key !== "default" && slug.startsWith(key.toLowerCase())) {
      return {
        canonicalModel: key,
        pool: spec.pool || "gemini",
        thinkingLevel: resolvedThinking,
      };
    }
  }

  if (THIRD_PARTY_HINTS.some((hint) => slug.includes(hint))) {
    return {
      canonicalModel: slug,
      pool: "third_party",
      thinkingLevel: resolvedThinking,
    };
  }

  return {
    canonicalModel: "default",
    pool: modelsCfg.default?.pool || "gemini",
    thinkingLevel: resolvedThinking,
  };
}

export function calculateEquivalentPoints({
  model = "default",
  inputTokens = 0,
  outputTokens = 0,
  thinkingTokens = 0,
  cacheReadTokens = 0,
  thinkingLevel = null,
  pricingConfig = null,
  // Real token counts already include the hidden reasoning in outputTokens; the
  // thinking-level multiplier only applies to tokens estimated from text length.
  estimated = true,
} = {}) {
  const cfg = pricingConfig || DEFAULT_PRICING;
  const modelsCfg = cfg.models || DEFAULT_PRICING.models;
  const multipliers = cfg.thinking_multipliers || DEFAULT_PRICING.thinking_multipliers;
  const pointsPerUsd = Number(cfg.points_per_usd ?? 100.0);
  const cacheDiscount = Number(cfg.cache_read_discount ?? 0.1);

  const inTok = Math.max(0, Math.trunc(Number(inputTokens || 0)));
  const outTok = Math.max(0, Math.trunc(Number(outputTokens || 0)));
  const thinkTok = Math.max(0, Math.trunc(Number(thinkingTokens || 0)));
  const cacheTok = Math.max(0, Math.trunc(Number(cacheReadTokens || 0)));

  const { canonicalModel, pool, thinkingLevel: resolvedThinking } = normalizeModel(
    model,
    thinkingLevel,
    modelsCfg
  );

  const spec = modelsCfg[canonicalModel] || modelsCfg.default || DEFAULT_PRICING.models.default;
  const inputPrice = Number(spec.input_per_million ?? 3.0);
  const outputPrice = Number(spec.output_per_million ?? 15.0);

  let appliedMultiplier = 1.0;
  let effectiveOutputTokens = 0.0;
  if (thinkTok > 0) {
    appliedMultiplier = 1.0;
    effectiveOutputTokens = outTok + thinkTok;
  } else if (!estimated) {
    appliedMultiplier = 1.0;
    effectiveOutputTokens = outTok;
  } else {
    appliedMultiplier = Number(multipliers[resolvedThinking || ""] ?? 1.0);
    effectiveOutputTokens = outTok * appliedMultiplier;
  }

  const inputUsd = (inTok / 1_000_000.0) * inputPrice;
  const cacheUsd = (cacheTok / 1_000_000.0) * (inputPrice * cacheDiscount);
  const outputUsd = (effectiveOutputTokens / 1_000_000.0) * outputPrice;
  const estimatedUsd = inputUsd + cacheUsd + outputUsd;
  const equivalentPoints = Number((estimatedUsd * pointsPerUsd).toFixed(6));

  return {
    canonical_model: canonicalModel,
    pool,
    thinking_level: resolvedThinking,
    applied_thinking_multiplier: appliedMultiplier,
    equivalent_points: equivalentPoints,
    estimated_usd: Number(estimatedUsd.toFixed(8)),
  };
}

export function estimateTokensFromText(text) {
  if (text === null || text === undefined || text === "") return 0;
  const str = typeof text === "string" ? text : String(text);
  if (!str) return 0;

  let asciiChars = 0;
  let totalChars = 0;
  for (const ch of str) {
    totalChars += 1;
    if (ch.codePointAt(0) < 128) asciiChars += 1;
  }
  const nonAsciiChars = totalChars - asciiChars;
  return Math.max(1, Math.ceil(asciiChars / 4.0 + nonAsciiChars * 1.5));
}
