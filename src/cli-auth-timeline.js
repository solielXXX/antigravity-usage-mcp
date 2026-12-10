/**
 * Which account the agy CLI was signed in with at a given moment, from its own logs.
 *
 * Every agy CLI run writes `log/cli-YYYYMMDD_HHMMSS.log` (local time) with an
 * `applyAuthResult` line naming the account. So CLI history can be judged by when it
 * happened, even if the plugin was not running then, instead of by the account the
 * CLI is on right now. Only hashes are kept.
 */
import fs from "node:fs";
import path from "node:path";

import { readAgyLogAuthEvents } from "./agy-data-dirs.js";

const NAME_RE = /^cli-(\d{4})(\d{2})(\d{2})_(\d{2})(\d{2})(\d{2})\.log$/;
const LIST_TTL_MS = 60_000;
// A run's log is named when it starts; sign-in follows within seconds.
const START_TOLERANCE_MS = 5_000;
// Look back at most this many runs for one that logged a sign-in.
const MAX_LOOKBACK = 30;

const listCache = new Map(); // logDir -> { at, runs: [{ ts, file }] }

function listRuns(logDir, nowMs) {
  const hit = listCache.get(logDir);
  if (hit && nowMs - hit.at < LIST_TTL_MS) return hit.runs;
  let names = [];
  try {
    names = fs.readdirSync(logDir);
  } catch {
    names = [];
  }
  const runs = [];
  for (const name of names) {
    const m = NAME_RE.exec(name);
    if (!m) continue;
    const ts = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
    if (Number.isFinite(ts)) runs.push({ ts, file: path.join(logDir, name) });
  }
  runs.sort((a, b) => a.ts - b.ts);
  listCache.set(logDir, { at: nowMs, runs });
  return runs;
}

/**
 * Hash of the account the CLI was signed in with at `tsMs`, or null when its logs do
 * not say (no logs, or none from before that moment).
 */
export function cliAccountHashAt(logDir, tsMs, { nowMs = Date.now() } = {}) {
  if (!logDir || !Number.isFinite(tsMs)) return null;
  const runs = listRuns(logDir, nowMs);
  // Last run that started no later than the record.
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (runs[mid].ts <= tsMs + START_TOLERANCE_MS) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo - 1, seen = 0; i >= 0 && seen < MAX_LOOKBACK; i -= 1, seen += 1) {
    const events = readAgyLogAuthEvents(runs[i].file);
    if (events.length > 0) return events[events.length - 1].emailHash;
  }
  return null;
}

export function _clearCliTimelineCache() {
  listCache.clear();
}
