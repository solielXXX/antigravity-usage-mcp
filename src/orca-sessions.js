/**
 * Antigravity sessions started from Orca (its "antigravity" agent).
 *
 * Orca runs the agy CLI with its own app data folder per session instead of
 * `~/.gemini/antigravity-cli`, e.g. on macOS:
 *
 *   ~/Library/Application Support/Orca/agy-sessions/<session>/brain/<conversation>/.system_generated/logs/transcript.jsonl
 *   ~/Library/Application Support/Orca/agy-sessions/<session>/log/acp-server-YYYYMMDD_HHMMSS-<pid>.log
 *
 * Each session signs in on its own (Orca can hold several Antigravity accounts), so the
 * account of a record is read from that session's own logs ("applyAuthResult: email=...").
 * Plaintext emails never leave this module: only SHA-256 hashes are kept.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { hashEmail, normalizeEmailHash } from "./account-tracker.js";

export const ORCA_SURFACE = "orca";

const AUTH_LINE_RE = /^[IWEF](\d{2})(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.\d+)?\s.*?applyAuthResult:\s*email=([^,\s]+)/;
const LOG_NAME_DATE_RE = /(\d{4})(\d{2})(\d{2})_\d{6}/;
// A session usually signs in a moment after its first request is logged.
const AUTH_TOLERANCE_MS = 5 * 60 * 1000;

export function getDefaultOrcaSessionsRoot({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  if (env && typeof env.ORCA_AGY_SESSIONS_DIR === "string" && env.ORCA_AGY_SESSIONS_DIR.trim()) {
    return path.resolve(env.ORCA_AGY_SESSIONS_DIR.trim());
  }
  if (platform === "darwin") {
    return path.join(homeDir, "Library", "Application Support", "Orca", "agy-sessions");
  }
  if (platform === "win32") {
    const appData = (env && env.APPDATA) || path.join(homeDir, "AppData", "Roaming");
    return path.join(appData, "Orca", "agy-sessions");
  }
  const xdg = (env && env.XDG_CONFIG_HOME) || path.join(homeDir, ".config");
  return path.join(xdg, "Orca", "agy-sessions");
}

function splitPath(p) {
  return path.resolve(p).split(/[\\/]+/);
}

/**
 * For a file inside `.../agy-sessions/<session>/...` return
 * `{ sessionDir, inBrain }`; otherwise null.
 */
export function locateOrcaSession(filePath) {
  if (!filePath) return null;
  const parts = splitPath(filePath);
  const idx = parts.findIndex((seg) => seg.toLowerCase() === "agy-sessions");
  if (idx < 0 || idx + 1 >= parts.length - 1) return null;
  const sessionDir = parts.slice(0, idx + 2).join(path.sep) || path.sep;
  return { sessionDir, inBrain: parts[idx + 2] === "brain" };
}

export function isOrcaBrainFile(filePath) {
  const loc = locateOrcaSession(filePath);
  return Boolean(loc && loc.inBrain);
}

const timelineCache = new Map(); // logPath -> { mtimeMs, size, events }

function parseAuthEventsFromLog(logPath) {
  let st;
  try {
    st = fs.statSync(logPath);
  } catch {
    return [];
  }
  const cached = timelineCache.get(logPath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.events;

  const dateMatch = LOG_NAME_DATE_RE.exec(path.basename(logPath));
  const year = dateMatch ? Number(dateMatch[1]) : new Date(st.mtimeMs).getFullYear();
  const events = [];
  let text = "";
  try {
    text = fs.readFileSync(logPath, "utf8");
  } catch {
    text = "";
  }
  for (const line of text.split("\n")) {
    if (!line.includes("applyAuthResult")) continue;
    const m = AUTH_LINE_RE.exec(line);
    if (!m) continue;
    // glog timestamps are in the machine's local time and carry no year.
    const ts = new Date(year, Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5])).getTime();
    const emailHash = hashEmail(m[6]);
    if (Number.isFinite(ts) && emailHash) events.push({ ts, emailHash });
  }
  timelineCache.set(logPath, { mtimeMs: st.mtimeMs, size: st.size, events });
  return events;
}

/** Sign-in events of one Orca session, oldest first: [{ ts, emailHash }]. */
export function readOrcaSessionAuthTimeline(sessionDir) {
  const logDir = path.join(sessionDir, "log");
  let names = [];
  try {
    names = fs.readdirSync(logDir).filter((n) => n.endsWith(".log"));
  } catch {
    return [];
  }
  const events = [];
  for (const name of names) events.push(...parseAuthEventsFromLog(path.join(logDir, name)));
  events.sort((a, b) => a.ts - b.ts);
  return events;
}

/**
 * Was this Orca record made with the bound carpool account?
 * Fails closed: a session whose account cannot be read is not counted while a
 * carpool email is bound.
 */
export function isOrcaRecordAllowed(filePath, timestampIso, boundEmailHash) {
  const bound = normalizeEmailHash(boundEmailHash);
  if (!bound) return true;
  const loc = locateOrcaSession(filePath);
  if (!loc) return false;
  const events = readOrcaSessionAuthTimeline(loc.sessionDir);
  if (events.length === 0) return false;
  const ts = Date.parse(String(timestampIso || ""));
  let current = events[0];
  if (Number.isFinite(ts)) {
    for (const ev of events) {
      if (ev.ts <= ts + AUTH_TOLERANCE_MS) current = ev;
      else break;
    }
  } else {
    current = events[events.length - 1];
  }
  return current.emailHash === bound;
}
