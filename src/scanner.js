/**
 * Cross-platform (macOS / Windows / Linux) incremental JSONL usage scanner.
 *
 * Transparency & Minimal-Data Guarantee:
 * - Reads ONLY `.jsonl` files under configured / auto-detected Antigravity brain directories.
 * - Extracts ONLY numeric/enum metadata (model, thinking_level, token counts or
 *   character-length fallback estimates, turns, timestamp).
 * - NEVER reads credentials, cookies, OAuth tokens, or retains/sends conversation text,
 *   thinking text, tool arguments, or source code.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
  ORCA_SURFACE,
  OTHER_AGY_SURFACE,
  getDefaultOrcaSessionsRoot,
  isOrcaBrainFile,
  locateAgyDataDir,
  locateOrcaSession,
  looksLikeAgyDataDir,
} from "./agy-data-dirs.js";
import {
  calculateEquivalentPoints,
  estimateTokensFromText,
  normalizeModel,
  normalizeThinkingLevel,
} from "./pricing.js";

const ANTIGRAVITY_SKIP_TYPES = new Set([
  "USER_INPUT",
  "GENERIC",
  "SYSTEM_MESSAGE",
  "ERROR_MESSAGE",
]);

const ANTIGRAVITY_BILLING_TYPES = new Set([
  "PLANNER_RESPONSE",
  "CHECKPOINT",
]);

export function utcNowIso() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function expandHome(inputPath) {
  if (!inputPath) return inputPath;
  const str = String(inputPath).trim();
  if (str === "~") return os.homedir();
  if (str.startsWith("~/") || str.startsWith("~\\")) {
    return path.join(os.homedir(), str.slice(2));
  }
  return str;
}

/**
 * Split ANTIGRAVITY_LOG_DIRS safely on both POSIX and Windows without breaking `C:\...` drive letters.
 */
export function splitLogDirSpec(spec) {
  if (!spec) return [];
  const raw = String(spec).trim();
  if (!raw) return [];

  // First split by comma or semicolon.
  const firstPass = raw.split(/[,;]+/).map((s) => s.trim()).filter(Boolean);
  const results = [];

  for (const part of firstPass) {
    // On POSIX (not Windows), also allow `:` as separator unless it looks like a Windows drive path.
    if (process.platform !== "win32" && part.includes(":") && !/^[A-Za-z]:[\\/]/.test(part)) {
      for (const seg of part.split(":")) {
        if (seg.trim()) results.push(seg.trim());
      }
    } else {
      results.push(part);
    }
  }
  return results;
}

export function getDefaultLogDirs(homeDir = os.homedir(), { platform = process.platform, env = process.env } = {}) {
  return [
    path.join(homeDir, ".gemini", "antigravity", "brain"),
    path.join(homeDir, ".gemini", "antigravity-cli", "brain"),
    // Antigravity sessions started from Orca keep their own data folder per session.
    getDefaultOrcaSessionsRoot({ platform, homeDir, env }),
  ];
}

export function resolveLogDirs(env = process.env, explicitDirs = null) {
  let rawList = [];
  if (Array.isArray(explicitDirs) && explicitDirs.length > 0) {
    rawList = explicitDirs;
  } else if (env.ANTIGRAVITY_LOG_DIRS && env.ANTIGRAVITY_LOG_DIRS.trim()) {
    rawList = splitLogDirSpec(env.ANTIGRAVITY_LOG_DIRS);
  } else if (env.ANTIGRAVITY_LOG_DIR && env.ANTIGRAVITY_LOG_DIR.trim()) {
    rawList = [env.ANTIGRAVITY_LOG_DIR.trim()];
  } else {
    rawList = getDefaultLogDirs();
  }

  const seen = new Set();
  const resolved = [];
  for (const item of rawList) {
    const p = path.resolve(expandHome(item));
    if (!seen.has(p)) {
      seen.add(p);
      resolved.push(p);
    }
  }
  return resolved;
}

function normalizeTimestamp(raw) {
  if (raw === null || raw === undefined || raw === "") return utcNowIso();
  if (typeof raw === "number" && Number.isFinite(raw)) {
    const ms = raw > 1e12 ? raw : raw * 1000;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) return d.toISOString().replace(/\.\d{3}Z$/, "Z");
    return utcNowIso();
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return utcNowIso();
    const d = new Date(trimmed);
    if (!Number.isNaN(d.getTime())) return d.toISOString().replace(/\.\d{3}Z$/, "Z");
  }
  return utcNowIso();
}

function safeNonnegInt(val) {
  if (val === null || val === undefined || typeof val === "boolean") return null;
  if (typeof val === "number" && Number.isFinite(val)) return Math.max(0, Math.trunc(val));
  if (typeof val === "string" && /^\d+$/.test(val.trim())) return Math.max(0, parseInt(val.trim(), 10));
  return null;
}

function firstInt(obj, keys) {
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      const v = safeNonnegInt(obj[k]);
      if (v !== null) return v;
    }
  }
  return null;
}

function extractModelName(record) {
  const keys = ["model", "model_name", "modelVersion", "model_id", "modelId"];
  for (const k of keys) {
    if (typeof record[k] === "string" && record[k].trim()) return record[k].trim();
  }
  for (const nested of ["response", "message", "metadata", "request", "config"]) {
    const sub = record[nested];
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      for (const k of keys) {
        if (typeof sub[k] === "string" && sub[k].trim()) return sub[k].trim();
      }
    }
  }
  return null;
}

function extractExplicitThinkingLevel(record) {
  const keys = [
    "thinking_level",
    "thinkingLevel",
    "reasoning_effort",
    "reasoningEffort",
    "effort",
    "thinking_tier",
  ];
  for (const k of keys) {
    const v = normalizeThinkingLevel(record[k]);
    if (v) return v;
  }
  for (const nested of ["metadata", "config", "request", "generationConfig", "thinkingConfig", "thinking_config"]) {
    const sub = record[nested];
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      for (const k of keys) {
        const v = normalizeThinkingLevel(sub[k]);
        if (v) return v;
      }
    }
  }
  return null;
}

function extractUsageDict(record) {
  const keys = ["usage", "usageMetadata", "usage_metadata", "token_usage", "metrics"];
  for (const k of keys) {
    const v = record[k];
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
  }
  for (const parent of ["response", "message", "result", "metadata"]) {
    const sub = record[parent];
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      for (const k of ["usage", "usageMetadata", "usage_metadata", "token_usage"]) {
        const v = sub[k];
        if (v && typeof v === "object" && !Array.isArray(v)) return v;
      }
    }
  }
  return null;
}

function extractTokensFromUsage(usage) {
  const inTok = firstInt(usage, [
    "input_tokens",
    "prompt_tokens",
    "promptTokenCount",
    "prompt_token_count",
    "inputTokenCount",
  ]);
  const outTok = firstInt(usage, [
    "output_tokens",
    "completion_tokens",
    "candidatesTokenCount",
    "candidates_token_count",
    "outputTokenCount",
  ]);
  let thinkTok = firstInt(usage, [
    "thinking_tokens",
    "thoughtsTokenCount",
    "thoughts_token_count",
    "reasoning_tokens",
    "thought_tokens",
  ]);
  if (thinkTok === null) {
    for (const detailKey of ["completion_tokens_details", "output_tokens_details"]) {
      const details = usage[detailKey];
      if (details && typeof details === "object") {
        thinkTok = firstInt(details, ["reasoning_tokens", "thinking_tokens", "thoughts_tokens"]);
        if (thinkTok !== null) break;
      }
    }
  }
  let cacheTok = firstInt(usage, [
    "cache_read_tokens",
    "cache_read_input_tokens",
    "cachedContentTokenCount",
    "cached_content_token_count",
    "cached_tokens",
  ]);
  if (cacheTok === null) {
    const pDetails = usage.prompt_tokens_details || usage.input_tokens_details;
    if (pDetails && typeof pDetails === "object") {
      cacheTok = firstInt(pDetails, ["cached_tokens", "cache_read_tokens"]);
    }
  }
  const found = inTok !== null || outTok !== null || thinkTok !== null || cacheTok !== null;
  return {
    inputTokens: inTok ?? 0,
    outputTokens: outTok ?? 0,
    thinkingTokens: thinkTok ?? 0,
    cacheReadTokens: cacheTok ?? 0,
    found,
  };
}

function flattenTextLenEstimate(obj) {
  if (obj === null || obj === undefined) return 0;
  if (typeof obj === "string") return estimateTokensFromText(obj);
  if (Array.isArray(obj)) {
    let total = 0;
    for (const item of obj) {
      if (typeof item === "string") total += estimateTokensFromText(item);
      else if (item && typeof item === "object") {
        for (const k of ["text", "content"]) {
          if (typeof item[k] === "string") total += estimateTokensFromText(item[k]);
        }
      }
    }
    return total;
  }
  if (typeof obj === "object") {
    let total = 0;
    for (const k of ["text", "content"]) {
      if (typeof obj[k] === "string") total += estimateTokensFromText(obj[k]);
    }
    return total;
  }
  return 0;
}

export function parseJsonlRecord(record, fallbackModel = null) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;

  const recType = typeof record.type === "string" ? record.type.toUpperCase() : "";
  const rawModel = extractModelName(record) || fallbackModel || "default";
  const explicitThinking = extractExplicitThinkingLevel(record);

  const timestamp = normalizeTimestamp(
    record.created_at ?? record.timestamp ?? record.createdAt ?? record.time ?? record.ts
  );
  const turns = Math.max(1, safeNonnegInt(record.turns) || 1);

  // Tier 1: Nested usage / usageMetadata
  const usageDict = extractUsageDict(record);
  if (usageDict) {
    const t = extractTokensFromUsage(usageDict);
    if (t.found && (t.inputTokens || t.outputTokens || t.thinkingTokens || t.cacheReadTokens)) {
      const norm = normalizeModel(rawModel, explicitThinking);
      return {
        model: rawModel,
        canonical_model: norm.canonicalModel,
        pool: norm.pool,
        thinking_level: norm.thinkingLevel,
        input_tokens: t.inputTokens,
        output_tokens: t.outputTokens,
        thinking_tokens: t.thinkingTokens,
        cache_read_tokens: t.cacheReadTokens,
        turns,
        estimated: false,
        timestamp,
      };
    }
  }

  // Tier 2: Top-level token fields (Antigravity PLANNER_RESPONSE / CHECKPOINT)
  const top = extractTokensFromUsage(record);
  if (top.found && (top.inputTokens || top.outputTokens || top.thinkingTokens || top.cacheReadTokens)) {
    const norm = normalizeModel(rawModel, explicitThinking);
    return {
      model: rawModel,
      canonical_model: norm.canonicalModel,
      pool: norm.pool,
      thinking_level: norm.thinkingLevel,
      input_tokens: top.inputTokens,
      output_tokens: top.outputTokens,
      thinking_tokens: top.thinkingTokens,
      cache_read_tokens: top.cacheReadTokens,
      turns,
      estimated: false,
      timestamp,
    };
  }

  if (ANTIGRAVITY_SKIP_TYPES.has(recType)) return null;

  // Tier 3: Text-length fallback estimation (discards all text immediately)
  const role = String(record.role || "").trim().toLowerCase();
  let inEst = 0;
  let outEst = 0;
  let thinkEst = 0;

  for (const k of ["prompt", "input", "user_message", "request_text"]) {
    if (Object.prototype.hasOwnProperty.call(record, k)) {
      inEst += flattenTextLenEstimate(record[k]);
    }
  }

  if (Array.isArray(record.messages)) {
    for (const msg of record.messages) {
      if (!msg || typeof msg !== "object") continue;
      const mRole = String(msg.role || "").trim().toLowerCase();
      const est = flattenTextLenEstimate(msg.content ?? msg.text);
      if (mRole === "assistant" || mRole === "model") outEst += est;
      else inEst += est;
    }
  }

  for (const k of ["response", "output", "completion", "assistant_message", "reply"]) {
    if (Object.prototype.hasOwnProperty.call(record, k)) {
      outEst += flattenTextLenEstimate(record[k]);
    }
  }

  if (Object.prototype.hasOwnProperty.call(record, "content") || Object.prototype.hasOwnProperty.call(record, "text")) {
    const cEst = flattenTextLenEstimate(
      Object.prototype.hasOwnProperty.call(record, "content") ? record.content : record.text
    );
    if (
      role === "assistant" ||
      role === "model" ||
      ANTIGRAVITY_BILLING_TYPES.has(recType) ||
      extractModelName(record)
    ) {
      outEst += cEst;
    } else if (role === "user" || role === "system") {
      inEst += cEst;
    }
  }

  for (const k of ["thinking", "reasoning", "thought", "reasoning_content"]) {
    if (Object.prototype.hasOwnProperty.call(record, k)) {
      thinkEst += flattenTextLenEstimate(record[k]);
    }
  }

  if (!inEst && !outEst && !thinkEst) return null;

  const norm = normalizeModel(rawModel, explicitThinking);
  return {
    model: rawModel,
    canonical_model: norm.canonicalModel,
    pool: norm.pool,
    thinking_level: norm.thinkingLevel,
    input_tokens: inEst,
    output_tokens: outEst,
    thinking_tokens: thinkEst,
    cache_read_tokens: 0,
    turns,
    estimated: true,
    timestamp,
  };
}

function isPathInside(childPath, parentPath) {
  const rel = path.relative(parentPath, childPath);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Classify which Antigravity surface a JSONL file belongs to:
 * - `~/.gemini/antigravity/brain` -> "desktop"
 * - `~/.gemini/antigravity-cli/brain` -> "cli"
 * - `.../Orca/agy-sessions/<session>/brain` -> "orca" (account checked per session)
 * - `<any other agy data folder>/brain` -> "agy-other" (account checked per folder)
 * - Any other custom log directory -> "custom"
 */
export function classifyFileSurface(filePath, homeDir = os.homedir()) {
  if (!filePath) return "custom";
  const resolved = path.resolve(expandHome(filePath));
  const cliRoot = path.resolve(homeDir, ".gemini", "antigravity-cli", "brain");
  const desktopRoot = path.resolve(homeDir, ".gemini", "antigravity", "brain");

  if (isPathInside(resolved, cliRoot)) return "cli";
  if (isPathInside(resolved, desktopRoot)) return "desktop";
  if (isOrcaBrainFile(resolved)) return ORCA_SURFACE;
  const dataDir = locateAgyDataDir(resolved);
  if (dataDir && looksLikeAgyDataDir(dataDir)) return OTHER_AGY_SURFACE;

  const norm = resolved.replace(/\\/g, "/");
  const cmp = process.platform === "win32" ? norm.toLowerCase() : norm;
  if (cmp.includes("/.gemini/antigravity-cli/brain/") || cmp.includes("/antigravity-cli/brain/")) {
    return "cli";
  }
  if (cmp.includes("/.gemini/antigravity/brain/") || cmp.includes("/antigravity/brain/")) {
    return "desktop";
  }
  return "custom";
}

/**
 * Recursively discover `.jsonl` files across one or more log directories while
 * deduplicating Antigravity's mirror copies (`transcript_full.jsonl` and `chunks/`).
 */
export function discoverJsonlFiles(logDirs, homeDir = os.homedir()) {
  const dirs = Array.isArray(logDirs) ? logDirs : [logDirs];
  const transcriptLogDirs = new Set();
  const allJsonlSet = new Set();

  function walk(dirPath) {
    let entries;
    try {
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    const resolvedDir = path.resolve(dirPath);
    for (const entry of entries) {
      const fullPath = path.join(resolvedDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        if (entry.name === "transcript.jsonl") {
          transcriptLogDirs.add(resolvedDir);
        }
        allJsonlSet.add(path.resolve(fullPath));
      }
    }
  }

  for (const d of dirs) {
    if (!d) continue;
    const resolved = path.resolve(expandHome(d));
    if (fs.existsSync(resolved)) {
      walk(resolved);
    }
  }

  const allJsonl = Array.from(allJsonlSet).sort();
  const selected = [];
  const entries = [];
  let skipped = 0;

  for (const filePath of allJsonl) {
    const parent = path.dirname(filePath);
    const baseName = path.basename(filePath);

    // Inside an Orca session only conversations count (not its logs, caches or plugin data).
    const orca = locateOrcaSession(filePath);
    if (orca && !orca.inBrain) {
      skipped += 1;
      continue;
    }

    if (baseName === "transcript_full.jsonl" && transcriptLogDirs.has(parent)) {
      skipped += 1;
      continue;
    }

    let isChunkMirror = false;
    for (const logsDir of transcriptLogDirs) {
      const chunksDir = path.join(logsDir, "chunks");
      if (isPathInside(filePath, chunksDir)) {
        isChunkMirror = true;
        break;
      }
    }
    if (isChunkMirror) {
      skipped += 1;
      continue;
    }

    selected.push(filePath);
    entries.push({ path: filePath, surface: classifyFileSurface(filePath, homeDir) });
  }

  return { selected, entries, skipped };
}

export function aggregateRecords(records) {
  const buckets = new Map();
  for (const rec of records) {
    const ts = String(rec.timestamp || utcNowIso());
    const minuteTs = ts.length >= 16 ? `${ts.slice(0, 16)}:00Z` : utcNowIso();
    const canonicalModel = rec.canonical_model || rec.model || "default";
    const thinkingLevel = rec.thinking_level ?? null;
    const estimated = Boolean(rec.estimated);
    const key = JSON.stringify([minuteTs, canonicalModel, thinkingLevel, estimated]);

    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        model: canonicalModel,
        thinking_level: thinkingLevel,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        turns: 0,
        estimated,
        timestamp: minuteTs,
      };
      buckets.set(key, bucket);
    }

    bucket.input_tokens += Math.trunc(Number(rec.input_tokens || 0));
    bucket.output_tokens += Math.trunc(Number(rec.output_tokens || 0));
    bucket.thinking_tokens += Math.trunc(Number(rec.thinking_tokens || 0));
    bucket.cache_read_tokens += Math.trunc(Number(rec.cache_read_tokens || 0));
    bucket.turns += Math.trunc(Number(rec.turns || 1));
  }

  return Array.from(buckets.values()).sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp.localeCompare(b.timestamp);
    if (a.model !== b.model) return a.model.localeCompare(b.model);
    const ta = a.thinking_level || "";
    const tb = b.thinking_level || "";
    if (ta !== tb) return ta.localeCompare(tb);
    return Number(a.estimated) - Number(b.estimated);
  });
}

export function loadStateFile(stateFilePath) {
  try {
    if (!fs.existsSync(stateFilePath)) return { version: 1, files: {} };
    const raw = fs.readFileSync(stateFilePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.files && typeof parsed.files === "object") {
      return parsed;
    }
  } catch {
    // Corrupted or unreadable state resets safely.
  }
  return { version: 1, files: {} };
}

export function saveStateFile(stateFilePath, stateObj) {
  const dir = path.dirname(stateFilePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `.state_${process.pid}_${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(stateObj, null, 2), "utf8");
    fs.renameSync(tmpPath, stateFilePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

/**
 * Incrementally read newly appended bytes from a single JSONL file.
 * Handles UTF-8 multibyte chars cleanly via exact byte offsets and defers partial lines.
 */
function readIncrementalJsonlFile(filePath, savedOffset, initialLastModel) {
  let fd;
  const parsedRecords = [];
  let newOffset = savedOffset;
  let lastModel = initialLastModel;

  try {
    fd = fs.openSync(filePath, "r");
    const st = fs.fstatSync(fd);
    const remaining = st.size - savedOffset;
    if (remaining <= 0) {
      return { newOffset: savedOffset, lastModel, parsedRecords };
    }

    const buf = Buffer.allocUnsafe(remaining);
    let totalRead = 0;
    while (totalRead < remaining) {
      const n = fs.readSync(fd, buf, totalRead, remaining - totalRead, savedOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }

    const slice = totalRead === remaining ? buf : buf.subarray(0, totalRead);
    let pos = 0;
    while (pos < slice.length) {
      const nlIdx = slice.indexOf(0x0a, pos);
      const hasNewline = nlIdx !== -1;
      const lineEnd = hasNewline ? nlIdx + 1 : slice.length;
      const lineBuf = slice.subarray(pos, hasNewline ? nlIdx : slice.length);
      const decoded = lineBuf.toString("utf8").trim();

      if (!decoded) {
        pos = lineEnd;
        newOffset = savedOffset + pos;
        continue;
      }

      let obj;
      try {
        obj = JSON.parse(decoded);
      } catch {
        if (!hasNewline) {
          // Incomplete trailing line still being flushed by writer: keep offset before this line.
          newOffset = savedOffset + pos;
          break;
        }
        // Malformed completed line: skip past it.
        pos = lineEnd;
        newOffset = savedOffset + pos;
        continue;
      }

      pos = lineEnd;
      newOffset = savedOffset + pos;
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const foundModel = extractModelName(obj);
        if (foundModel) lastModel = foundModel;
        const parsed = parseJsonlRecord(obj, lastModel);
        if (parsed !== null) parsedRecords.push(parsed);
      }
    }
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  return { newOffset, lastModel, parsedRecords };
}

const BASELINE_TAIL_BYTES = 256 * 1024;

/**
 * Find where a pre-existing file's history ends: just after its last complete line.
 * Also recovers the most recent model name from the tail so later records without
 * an explicit `model` field are still priced correctly.
 */
export function findBaselinePosition(filePath, fileSize) {
  if (fileSize <= 0) return { offset: 0, lastModel: null };
  const readLen = Math.min(fileSize, BASELINE_TAIL_BYTES);
  const start = fileSize - readLen;
  const buf = Buffer.allocUnsafe(readLen);
  const fd = fs.openSync(filePath, "r");
  let n = 0;
  try {
    while (n < readLen) {
      const r = fs.readSync(fd, buf, n, readLen - n, start + n);
      if (r <= 0) break;
      n += r;
    }
  } finally {
    fs.closeSync(fd);
  }
  const tail = buf.subarray(0, n);
  const lastNl = tail.lastIndexOf(0x0a);
  if (lastNl === -1) {
    // Whole file is a single unfinished line: read it once it is completed.
    // Huge file with no newline in its tail: treat everything as history.
    return { offset: start === 0 ? 0 : fileSize, lastModel: null };
  }

  let lastModel = null;
  const lines = tail.subarray(0, lastNl).toString("utf8").split("\n");
  for (let i = lines.length - 1; i >= 0 && !lastModel; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) lastModel = extractModelName(obj);
    } catch {
      // first line of the tail window may be cut in half; ignore
    }
  }
  return { offset: start + lastNl + 1, lastModel };
}

export function scanIncremental({
  logDirs,
  stateFile,
  fromBeginning = false,
  accountFilter = null,
  homeDir = os.homedir(),
  baselineIfFresh = false,
}) {
  const loadedState = loadStateFile(stateFile);
  const state = fromBeginning
    ? {
        version: 1,
        files: {},
        ...(loadedState.account_windows ? { account_windows: structuredClone(loadedState.account_windows) } : {}),
      }
    : structuredClone(loadedState);
  if (!state.files || typeof state.files !== "object") state.files = {};
  // An in-flight upload batch belongs to the reporter, never to a scan result.
  delete state.pending_batch;

  const { selected, entries, skipped } = discoverJsonlFiles(logDirs, homeDir);
  const parsedRecords = [];
  let filesWithNewBytes = 0;
  let recordsSkippedOtherAccount = 0;
  let filesBaselined = 0;
  let recordsBeforeBaseline = 0;

  // First run ever (no offsets saved yet): mark everything already on disk as history,
  // so installing the plugin never uploads usage from before the install.
  // States written by older versions already have offsets: keep them, just stamp baseline_at.
  let baselineThisRun = false;
  if (baselineIfFresh && !fromBeginning && !state.baseline_at) {
    baselineThisRun = Object.keys(state.files).length === 0;
    state.baseline_at = utcNowIso();
    // Only a fresh install may backfill: an upgraded state may have uploaded older history.
    if (baselineThisRun) state.baseline_fresh = true;
  }
  const baselineParsed = !fromBeginning && state.baseline_at ? Date.parse(state.baseline_at) : NaN;
  const baselineMs = Number.isFinite(baselineParsed) ? baselineParsed : null;

  for (const fileEntry of entries) {
    if (baselineThisRun) {
      try {
        const st = fs.statSync(fileEntry.path);
        const pos = findBaselinePosition(fileEntry.path, st.size);
        state.files[fileEntry.path] = {
          offset: pos.offset,
          inode: typeof st.ino === "number" && st.ino > 0 ? st.ino : null,
          last_model: pos.lastModel,
          surface: fileEntry.surface,
          updated_at: utcNowIso(),
        };
        filesBaselined += 1;
      } catch {
        // unreadable file: it will be picked up from offset 0 on a later run
      }
      continue;
    }

    const filePath = fileEntry.path;
    const surface = fileEntry.surface;
    let st;
    try {
      st = fs.statSync(filePath);
    } catch {
      continue;
    }

    const fileSize = st.size;
    const fileInode = typeof st.ino === "number" && st.ino > 0 ? st.ino : null;
    const isNewFile = !state.files[filePath];
    const prev = state.files[filePath] || {};
    let savedOffset = Math.max(0, Math.trunc(Number(prev.offset || 0)));
    const savedInode = prev.inode ?? null;
    let lastModel = prev.last_model ?? null;

    if (
      fileSize < savedOffset ||
      (savedInode !== null && fileInode !== null && savedInode !== fileInode)
    ) {
      savedOffset = 0;
      lastModel = null;
    }

    if (fileSize === savedOffset) continue;

    filesWithNewBytes += 1;
    let readRes;
    try {
      readRes = readIncrementalJsonlFile(filePath, savedOffset, lastModel);
    } catch {
      continue;
    }

    for (const r of readRes.parsedRecords) {
      // A file seen for the first time (e.g. in a newly supported folder such as Orca's)
      // may hold history from before the install: do not upload that part.
      if (isNewFile && baselineMs !== null) {
        const ts = Date.parse(r.timestamp);
        if (Number.isFinite(ts) && ts < baselineMs) {
          recordsBeforeBaseline += 1;
          continue;
        }
      }
      if (accountFilter) {
        const allowed =
          typeof accountFilter === "function"
            ? Boolean(accountFilter(surface, r.timestamp, filePath))
            : Boolean(accountFilter.isTimestampAllowed(surface, r.timestamp, filePath));
        if (!allowed) {
          recordsSkippedOtherAccount += 1;
          continue;
        }
      }
      parsedRecords.push(r);
    }
    state.files[filePath] = {
      offset: readRes.newOffset,
      inode: fileInode,
      last_model: readRes.lastModel,
      surface,
      updated_at: utcNowIso(),
    };
  }

  const totals = summarizeRecords(parsedRecords);

  return {
    files_discovered: selected.length,
    files_skipped_mirrors: skipped,
    files_with_new_bytes: filesWithNewBytes,
    files_baselined: filesBaselined,
    raw_records_parsed: parsedRecords.length,
    records_skipped_other_account: recordsSkippedOtherAccount,
    records_before_baseline: recordsBeforeBaseline,
    ...totals,
    new_state: state,
  };
}

/** Aggregate parsed records into upload buckets plus totals and a per-model breakdown. */
function summarizeRecords(parsedRecords) {
  const aggregated = aggregateRecords(parsedRecords);
  let totalInput = 0;
  let totalOutput = 0;
  let totalThinking = 0;
  let totalCache = 0;
  let totalTurns = 0;
  let estPoints = 0;
  const byModel = new Map();

  for (const rec of aggregated) {
    totalInput += rec.input_tokens;
    totalOutput += rec.output_tokens;
    totalThinking += rec.thinking_tokens;
    totalCache += rec.cache_read_tokens;
    totalTurns += rec.turns;

    const calc = calculateEquivalentPoints({
      model: rec.model,
      inputTokens: rec.input_tokens,
      outputTokens: rec.output_tokens,
      thinkingTokens: rec.thinking_tokens,
      cacheReadTokens: rec.cache_read_tokens,
      thinkingLevel: rec.thinking_level,
      estimated: Boolean(rec.estimated),
    });
    estPoints += calc.equivalent_points;

    let entry = byModel.get(calc.canonical_model);
    if (!entry) {
      entry = {
        model: calc.canonical_model,
        pool: calc.pool,
        turns: 0,
        input_tokens: 0,
        output_tokens: 0,
        thinking_tokens: 0,
        cache_read_tokens: 0,
        equivalent_points: 0,
      };
      byModel.set(calc.canonical_model, entry);
    }
    entry.turns += rec.turns;
    entry.input_tokens += rec.input_tokens;
    entry.output_tokens += rec.output_tokens;
    entry.thinking_tokens += rec.thinking_tokens;
    entry.cache_read_tokens += rec.cache_read_tokens;
    entry.equivalent_points = Number((entry.equivalent_points + calc.equivalent_points).toFixed(4));
  }

  const models = Array.from(byModel.values()).sort(
    (a, b) => b.equivalent_points - a.equivalent_points || a.model.localeCompare(b.model)
  );

  return {
    aggregated_buckets: aggregated.length,
    aggregated_records: aggregated,
    total_turns: totalTurns,
    total_input_tokens: totalInput,
    total_output_tokens: totalOutput,
    total_thinking_tokens: totalThinking,
    total_cache_read_tokens: totalCache,
    estimated_equivalent_points: Number(estPoints.toFixed(4)),
    models,
  };
}

/**
 * Read history that the first run marked as "before install": every record with
 * since <= timestamp < until, from the start of every transcript. Offsets are not
 * touched; this is only for the one-time backfill.
 */
export function scanHistory({ logDirs, since, until, accountFilter = null, homeDir = os.homedir() }) {
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);
  const { selected, entries, skipped } = discoverJsonlFiles(logDirs, homeDir);
  const parsedRecords = [];
  let recordsSkippedOtherAccount = 0;
  let recordsOutOfRange = 0;
  let filesWithHistory = 0;
  for (const { path: filePath, surface } of entries) {
    let readRes;
    try {
      readRes = readIncrementalJsonlFile(filePath, 0, null);
    } catch {
      continue;
    }
    let found = false;
    for (const r of readRes.parsedRecords) {
      const ts = Date.parse(r.timestamp);
      if (!Number.isFinite(ts) || ts < sinceMs || ts >= untilMs) {
        recordsOutOfRange += 1;
        continue;
      }
      if (accountFilter && !accountFilter(surface, r.timestamp, filePath)) {
        recordsSkippedOtherAccount += 1;
        continue;
      }
      parsedRecords.push(r);
      found = true;
    }
    if (found) filesWithHistory += 1;
  }
  return {
    files_discovered: selected.length,
    files_skipped_mirrors: skipped,
    files_with_history: filesWithHistory,
    raw_records_parsed: parsedRecords.length,
    records_skipped_other_account: recordsSkippedOtherAccount,
    records_out_of_range: recordsOutOfRange,
    ...summarizeRecords(parsedRecords),
  };
}
