/**
 * A stable id for this computer, so the server can tell computers apart even when
 * the host name changes (macOS renames "MacBook-Pro" to "MacBook-Pro-2" after a
 * network clash) or two computers share a name.
 *
 * Derived from the operating system's machine id, so it survives reinstalling the
 * plugin; only a salted hash leaves the computer. Falls back to a random id kept
 * next to the plugin's state.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SALT = "antigravity-usage-monitor/device-id/v1";
let cached = null;

function readMachineId(platform) {
  try {
    if (platform === "darwin") {
      const out = execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      const m = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out);
      return m ? m[1] : null;
    }
    if (platform === "win32") {
      const out = execFileSync("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], {
        encoding: "utf8",
        timeout: 3000,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      const m = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(out);
      return m ? m[1] : null;
    }
    for (const f of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
      try {
        const id = fs.readFileSync(f, "utf8").trim();
        if (id) return id;
      } catch {
        // try the next one
      }
    }
  } catch {
    // fall through to the random id
  }
  return null;
}

function randomIdFile(stateDir) {
  const file = path.join(stateDir, "device-id");
  try {
    const id = fs.readFileSync(file, "utf8").trim();
    if (/^[A-Za-z0-9_-]{8,64}$/.test(id)) return id;
  } catch {
    // create below
  }
  const id = crypto.randomBytes(16).toString("hex");
  try {
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(file, id + "\n");
  } catch {
    // not fatal: this process still uses it
  }
  return id;
}

/**
 * This computer's id: USAGE_DEVICE_ID if set, else a hash of the machine id, else a
 * random id stored in `stateDir`.
 */
export function getDeviceId({ env = process.env, platform = process.platform, stateDir = null } = {}) {
  const fromEnv = String(env?.USAGE_DEVICE_ID || "").trim();
  if (/^[A-Za-z0-9_-]{8,64}$/.test(fromEnv)) return fromEnv;
  if (cached) return cached;
  const machineId = readMachineId(platform);
  if (machineId) {
    cached = crypto.createHash("sha256").update(`${SALT}:${machineId}`).digest("hex").slice(0, 32);
    return cached;
  }
  cached = randomIdFile(stateDir || path.join(os.homedir(), ".antigravity-usage-monitor"));
  return cached;
}
