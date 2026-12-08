/**
 * Cross-process advisory lock for `state.json`.
 *
 * Antigravity Desktop and every `agy` CLI session spawn their own MCP server process,
 * all sharing the same `state.json`. Without a lock, two processes can scan the same
 * byte range and both upload it (double counting). The lock file is created with
 * `O_EXCL` (`wx`), so only one process can hold it at a time.
 *
 * Stale locks (holder crashed or was killed) are reclaimed when the holder PID is gone
 * on this host, or when the lock file is older than `staleMs`.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_LOCK_STALE_MS = 90 * 1000;

export function getStateLockPath(stateFile) {
  return `${stateFile}.lock`;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: process exists but belongs to another user.
    return err?.code === "EPERM";
  }
}

function readLockInfo(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function isLockStale(lockPath, staleMs, nowMs = Date.now()) {
  let st;
  try {
    st = fs.statSync(lockPath);
  } catch {
    return false; // vanished: caller simply retries
  }
  if (nowMs - st.mtimeMs > staleMs) return true;
  const info = readLockInfo(lockPath);
  if (info && info.host === os.hostname() && Number.isInteger(info.pid) && !isPidAlive(info.pid)) {
    return true;
  }
  return false;
}

/**
 * Try to take the lock once, without waiting.
 * Returns a `release()` function on success, or `null` if another live process holds it.
 */
export function tryAcquireStateLock(stateFile, { staleMs = DEFAULT_LOCK_STALE_MS } = {}) {
  const lockPath = getStateLockPath(stateFile);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = crypto.randomBytes(8).toString("hex");
  const payload = JSON.stringify({
    pid: process.pid,
    host: os.hostname(),
    token,
    created_at: new Date().toISOString(),
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(lockPath, payload, { flag: "wx" });
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const info = readLockInfo(lockPath);
        if (info && info.token === token) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // ignore
          }
        }
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      if (attempt === 0 && isLockStale(lockPath, staleMs)) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // another process may have reclaimed it first
        }
        continue;
      }
      return null;
    }
  }
  return null;
}

/**
 * Wait up to `waitMs` for the lock. Returns `release()` or `null` on timeout.
 */
export async function acquireStateLock(
  stateFile,
  { waitMs = 30000, pollMs = 100, staleMs = DEFAULT_LOCK_STALE_MS } = {}
) {
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const release = tryAcquireStateLock(stateFile, { staleMs });
    if (release) return release;
    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
