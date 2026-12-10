/**
 * Antigravity data folders outside the two standard ones.
 *
 * The desktop app and the agy CLI keep their data in `~/.gemini/antigravity` and
 * `~/.gemini/antigravity-cli`. Any other program that runs agy for you can give it a
 * data folder of its own, and usage there still spends the same quota. Known case:
 * Orca keeps one folder per session, e.g. on macOS
 *
 *   ~/Library/Application Support/Orca/agy-sessions/<session>/brain/<conversation>/.system_generated/logs/transcript.jsonl
 *   ~/Library/Application Support/Orca/agy-sessions/<session>/log/acp-server-YYYYMMDD_HHMMSS-<pid>.log
 *
 * Unknown programs are found by looking for folders that have agy's own layout
 * (`brain/` plus an `installation_id` file) in the usual app-data places.
 *
 * Such a folder signs in on its own (it may use another account), so the account of a
 * record is read from that folder's own logs ("applyAuthResult: email=..."). Plaintext
 * emails never leave this module: only SHA-256 hashes are kept.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { hashEmail, normalizeEmailHash } from "./account-tracker.js";

/** Surface of a transcript in Orca's per-session folders. */
export const ORCA_SURFACE = "orca";
/** Surface of a transcript in any other agy data folder found on this machine. */
export const OTHER_AGY_SURFACE = "agy-other";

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

/** The agy data folder a transcript belongs to: the folder holding its `brain/`. */
export function locateAgyDataDir(filePath) {
  if (!filePath) return null;
  const parts = splitPath(filePath);
  const idx = parts.indexOf("brain");
  if (idx < 1 || idx >= parts.length - 1) return null;
  return parts.slice(0, idx).join(path.sep) || path.sep;
}

/** Does this folder have agy's own data layout? */
export function looksLikeAgyDataDir(dir) {
  try {
    return (
      fs.statSync(path.join(dir, "brain")).isDirectory() && fs.statSync(path.join(dir, "installation_id")).isFile()
    );
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Finding agy data folders of other programs
// ---------------------------------------------------------------------------

// Never descend into these: big caches, package stores, other apps' sandboxes, and agy's
// own subfolders (a data folder never contains another one).
const PRUNE_NAMES = new Set([
  "node_modules",
  ".git",
  ".Trash",
  "Containers",
  "Group Containers",
  "Caches",
  "Cache",
  "CachedData",
  "Code Cache",
  "GPUCache",
  "DawnCache",
  "IndexedDB",
  "Local Storage",
  "Session Storage",
  "Service Worker",
  "WebStorage",
  "blob_storage",
  "Crashpad",
  "MobileSync",
  "CloudStorage",
  "Mobile Documents",
  ".npm",
  ".cache",
  ".cargo",
  ".rustup",
  ".pyenv",
  ".nvm",
  ".bun",
  ".pnpm-store",
  ".docker",
  ".vscode",
  ".cursor",
  "brain",
  "conversations",
  "annotations",
]);
const MAX_DIRS_VISITED = 20000;

/** Places other programs usually keep app data, with how deep a data folder may sit. */
export function getAgyDiscoveryRoots({ platform = process.platform, homeDir = os.homedir(), env = process.env } = {}) {
  const roots = [{ dir: homeDir, depth: 3, dotOnly: true }];
  if (platform === "darwin") {
    roots.push({ dir: path.join(homeDir, "Library", "Application Support"), depth: 4 });
  } else if (platform === "win32") {
    roots.push({ dir: (env && env.APPDATA) || path.join(homeDir, "AppData", "Roaming"), depth: 4 });
    roots.push({ dir: (env && env.LOCALAPPDATA) || path.join(homeDir, "AppData", "Local"), depth: 4 });
  } else {
    roots.push({ dir: (env && env.XDG_CONFIG_HOME) || path.join(homeDir, ".config"), depth: 4 });
    roots.push({ dir: (env && env.XDG_DATA_HOME) || path.join(homeDir, ".local", "share"), depth: 4 });
  }
  return roots;
}

/**
 * Find agy data folders on this machine (folders with `brain/` + `installation_id`).
 * `exclude` lists folders already scanned some other way; folders inside them are skipped.
 * Returns resolved paths, sorted.
 */
export function discoverAgyDataDirs({
  platform = process.platform,
  homeDir = os.homedir(),
  env = process.env,
  exclude = [],
  roots = null,
} = {}) {
  // Compare real paths: on macOS "Orca" and "orca" are the same folder.
  const real = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const excluded = exclude.flatMap((d) => [path.resolve(d), real(d)]);
  const isExcluded = (dir) => excluded.some((ex) => dir === ex || dir.startsWith(ex + path.sep));
  const found = new Set();
  const seen = new Set();
  let visited = 0;

  function walk(dir, depthLeft, dotOnly) {
    if (visited >= MAX_DIRS_VISITED || seen.has(dir)) return;
    seen.add(dir);
    visited += 1;
    if (isExcluded(dir)) return;
    if (looksLikeAgyDataDir(dir)) {
      if (!isExcluded(real(dir))) found.add(dir);
      return;
    }
    if (depthLeft <= 0) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue; // symlinks are not followed
      if (PRUNE_NAMES.has(entry.name)) continue;
      if (dotOnly && !entry.name.startsWith(".")) continue;
      walk(path.join(dir, entry.name), depthLeft - 1, false);
    }
  }

  for (const root of roots || getAgyDiscoveryRoots({ platform, homeDir, env })) {
    walk(path.resolve(root.dir), root.depth, Boolean(root.dotOnly));
  }
  return Array.from(found).sort();
}

// ---------------------------------------------------------------------------
// Which account a data folder was signed in with
// ---------------------------------------------------------------------------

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

/** Sign-in events in one agy log file, oldest first: [{ ts, emailHash }] (cached by size and time). */
export function readAgyLogAuthEvents(logPath) {
  return parseAuthEventsFromLog(logPath);
}

/** Sign-in events of one agy data folder, oldest first: [{ ts, emailHash }]. */
export function readAgyDataDirAuthTimeline(dataDir) {
  const logDir = path.join(dataDir, "log");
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
 * Was this record (in an Orca session or another program's agy data folder) made with
 * the bound carpool account? Fails closed: a folder whose account cannot be read is not
 * counted while a carpool email is bound.
 */
export function isSeparateDataDirRecordAllowed(filePath, timestampIso, boundEmailHash) {
  const bound = normalizeEmailHash(boundEmailHash);
  if (!bound) return true;
  const orca = locateOrcaSession(filePath);
  const dataDir = orca ? orca.sessionDir : locateAgyDataDir(filePath);
  if (!dataDir) return false;
  const events = readAgyDataDirAuthTimeline(dataDir);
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
