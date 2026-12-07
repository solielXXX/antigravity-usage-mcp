import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AccountTracker,
  getDefaultAppStoragePath,
  hashEmail,
  readCliEmailHash,
  readDesktopEmailHash,
} from "../src/account-tracker.js";
import { classifyFileSurface, saveStateFile, scanIncremental } from "../src/scanner.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agm-acct-test-"));
}

test("AccountTracker hashes Desktop app_storage.json and CLI cli.log switches without storing plaintext emails", () => {
  const root = makeTempDir();
  try {
    const carpoolEmail = "carpool.member@example.com";
    const personalEmail = "personal.private@example.com";
    const boundHash = hashEmail(carpoolEmail);
    assert.equal(boundHash.length, 64);
    assert.equal(hashEmail("  CARPOOL.MEMBER@EXAMPLE.COM  "), boundHash);

    const appStoragePath = path.join(root, "app_storage.json");
    const cliLogPath = path.join(root, "cli.log");

    // Start both desktop and CLI logged into carpool account
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({ "agy.onboarding.lastLoginUsername": "  Carpool.Member@Example.COM " }),
      "utf8"
    );
    fs.writeFileSync(
      cliLogPath,
      "2026-12-07T10:00:00Z INFO applyAuthResult: email=carpool.member@example.com, ok=true\n",
      "utf8"
    );

    const tracker = new AccountTracker({ appStoragePath, cliLogPath });

    // T0: Both matched -> opens carpool windows for desktop and cli
    const t0 = new Date("2026-12-07T10:00:00Z");
    const p0 = tracker.poll(boundHash, t0);
    assert.equal(p0.desktop_mode, "carpool");
    assert.equal(p0.cli_mode, "carpool");
    assert.equal(p0.account_status, "matched");
    assert.equal(p0.changes.length, 2);
    assert.equal(p0.account_windows.desktop.windows.length, 1);
    assert.equal(p0.account_windows.desktop.windows[0].start, "2026-12-07T10:00:00Z");
    assert.equal(p0.account_windows.desktop.windows[0].end, null);

    // Record during carpool window is allowed (including -5s tolerance)
    assert.equal(
      tracker.isTimestampAllowed("desktop", "2026-12-07T09:59:56Z", boundHash, new Date("2026-12-07T10:05:00Z")),
      true
    );
    assert.equal(
      tracker.isTimestampAllowed("desktop", "2026-12-07T10:04:00Z", boundHash, new Date("2026-12-07T10:05:00Z")),
      true
    );
    // Record well before carpool window is rejected
    assert.equal(
      tracker.isTimestampAllowed("desktop", "2026-12-07T09:30:00Z", boundHash, new Date("2026-12-07T10:05:00Z")),
      false
    );

    // T1: Desktop switches to personal account, CLI stays carpool
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({ "agy.onboarding.lastLoginUsername": personalEmail }),
      "utf8"
    );
    // Bump mtime explicitly to ensure cache invalidation even on fast filesystems
    const bump1 = new Date(Date.now() + 2000);
    fs.utimesSync(appStoragePath, bump1, bump1);

    const t1 = new Date("2026-12-07T10:30:00Z");
    const p1 = tracker.poll(boundHash, t1);
    assert.equal(p1.desktop_mode, "other");
    assert.equal(p1.cli_mode, "carpool");
    assert.equal(p1.account_status, "switched_out");
    assert.equal(p1.changes.length, 1);
    assert.equal(p1.changes[0].surface, "desktop");
    assert.equal(p1.changes[0].mode, "other");
    assert.equal(p1.account_windows.desktop.windows[0].end, "2026-12-07T10:30:00Z");

    // Late-flushed record from during [T0, T1] is STILL allowed on desktop
    assert.equal(
      tracker.isTimestampAllowed("desktop", "2026-12-07T10:15:00Z", boundHash, new Date("2026-12-07T10:45:00Z")),
      true
    );
    // New record during personal account [T1+] is SKIPPED on desktop, while CLI is still allowed!
    assert.equal(
      tracker.isTimestampAllowed("desktop", "2026-12-07T10:40:00Z", boundHash, new Date("2026-12-07T10:45:00Z")),
      false
    );
    assert.equal(
      tracker.isTimestampAllowed("cli", "2026-12-07T10:40:00Z", boundHash, new Date("2026-12-07T10:45:00Z")),
      true
    );

    // T2: CLI switches to personal account via `authenticated successfully as ...`
    fs.appendFileSync(
      cliLogPath,
      `2026-12-07T11:00:00Z INFO authenticated successfully as ${personalEmail}\n`,
      "utf8"
    );
    const bump2 = new Date(Date.now() + 4000);
    fs.utimesSync(cliLogPath, bump2, bump2);

    const t2 = new Date("2026-12-07T11:00:00Z");
    const p2 = tracker.poll(boundHash, t2);
    assert.equal(p2.cli_mode, "other");
    assert.equal(p2.account_windows.cli.windows[0].end, "2026-12-07T11:00:00Z");
    assert.equal(
      tracker.isTimestampAllowed("cli", "2026-12-07T11:05:00Z", boundHash, new Date("2026-12-07T11:10:00Z")),
      false
    );

    // T3: Desktop switches back to carpool -> opens second window
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({ "agy.onboarding.lastLoginUsername": carpoolEmail }),
      "utf8"
    );
    const bump3 = new Date(Date.now() + 6000);
    fs.utimesSync(appStoragePath, bump3, bump3);

    const t3 = new Date("2026-12-07T11:30:00Z");
    const p3 = tracker.poll(boundHash, t3);
    assert.equal(p3.desktop_mode, "carpool");
    assert.equal(p3.account_windows.desktop.windows.length, 2);
    assert.equal(p3.account_windows.desktop.windows[1].start, "2026-12-07T11:30:00Z");
    assert.equal(p3.account_windows.desktop.windows[1].end, null);

    // Record in gap [10:30, 11:30] still blocked; record after 11:30 allowed
    assert.equal(
      tracker.isTimestampAllowed("desktop", "2026-12-07T11:00:00Z", boundHash, new Date("2026-12-07T11:40:00Z")),
      false
    );
    assert.equal(
      tracker.isTimestampAllowed("desktop", "2026-12-07T11:35:00Z", boundHash, new Date("2026-12-07T11:40:00Z")),
      true
    );

    // STRICT PRIVACY CHECK: neither plaintext email may EVER appear in exported state or poll outputs
    const serialized = JSON.stringify({ p0, p1, p2, p3, exported: tracker.exportAccountWindows() });
    assert.equal(serialized.includes(personalEmail), false, "Personal email must NEVER be stored");
    assert.equal(serialized.includes(carpoolEmail), false, "Carpool plaintext email must NEVER be stored");
    assert.equal(serialized.includes("@"), false, "No email addresses may appear in tracker state");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("AccountTracker safe fallbacks: unbound allows all, missing account files (unknown) allow all, CLI fallback dir works", () => {
  const root = makeTempDir();
  try {
    const missingStorage = path.join(root, "does-not-exist-storage.json");
    const emptyCliLog = path.join(root, "cli.log");
    fs.writeFileSync(emptyCliLog, "", "utf8");

    const tracker = new AccountTracker({
      appStoragePath: missingStorage,
      cliLogPath: emptyCliLog,
    });
    const boundHash = hashEmail("carpool@example.com");

    // Never detected any account file -> current_mode=unknown & ever_detected=false -> safe fallback returns true
    const p = tracker.poll(boundHash, new Date("2026-12-07T12:00:00Z"));
    assert.equal(p.desktop_mode, "unknown");
    assert.equal(p.cli_mode, "unknown");
    assert.equal(p.account_status, "unknown");
    assert.equal(
      tracker.isTimestampAllowed("desktop", "2026-12-07T12:00:00Z", boundHash, new Date("2026-12-07T12:01:00Z")),
      true
    );
    assert.equal(
      tracker.isTimestampAllowed("cli", "2026-12-07T12:00:00Z", boundHash, new Date("2026-12-07T12:01:00Z")),
      true
    );

    // When boundEmailHash is null (unbound), always allowed
    assert.equal(tracker.isTimestampAllowed("desktop", "2026-12-07T01:00:00Z", null), true);
    assert.equal(tracker.getAccountStatus(null), "unbound");

    // Fallback to `log/cli-*.log` when primary cli.log is empty
    const logDir = path.join(root, "log");
    fs.mkdirSync(logDir, { recursive: true });
    const olderLog = path.join(logDir, "cli-20261206.log");
    const newerLog = path.join(logDir, "cli-20261207.log");
    fs.writeFileSync(olderLog, "applyAuthResult: email=other@example.com\n", "utf8");
    fs.writeFileSync(newerLog, "applyAuthResult: email=carpool@example.com\n", "utf8");
    const oldTime = new Date(Date.now() - 60_000);
    const newTime = new Date(Date.now() + 2000);
    fs.utimesSync(olderLog, oldTime, oldTime);
    fs.utimesSync(newerLog, newTime, newTime);

    const cliRead = readCliEmailHash(emptyCliLog, new Map(), logDir);
    assert.equal(cliRead.found, true);
    assert.equal(cliRead.emailHash, boundHash);

    // Desktop cache returns cached=true when mtime unchanged
    fs.writeFileSync(missingStorage, JSON.stringify({ "agy.onboarding.lastLoginUsername": "carpool@example.com" }));
    const dCache = {};
    const d1 = readDesktopEmailHash(missingStorage, dCache);
    assert.equal(d1.found, true);
    assert.equal(d1.emailHash, boundHash);
    assert.equal(d1.cached, false);
    const d2 = readDesktopEmailHash(missingStorage, dCache);
    assert.equal(d2.cached, true);
    assert.equal(d2.emailHash, boundHash);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scanIncremental classifies desktop/cli/custom surfaces and skips non-carpool records while advancing offsets", () => {
  const root = makeTempDir();
  try {
    const desktopBrain = path.join(root, ".gemini", "antigravity", "brain");
    const cliBrain = path.join(root, ".gemini", "antigravity-cli", "brain");
    const desktopLogs = path.join(desktopBrain, "conv-d", ".system_generated", "logs");
    const cliLogs = path.join(cliBrain, "conv-c", ".system_generated", "logs");
    fs.mkdirSync(desktopLogs, { recursive: true });
    fs.mkdirSync(cliLogs, { recursive: true });

    const desktopFile = path.join(desktopLogs, "transcript.jsonl");
    const cliFile = path.join(cliLogs, "transcript.jsonl");

    assert.equal(classifyFileSurface(desktopFile, root), "desktop");
    assert.equal(classifyFileSurface(cliFile, root), "cli");
    assert.equal(classifyFileSurface(path.join(root, "custom-dir", "transcript.jsonl"), root), "custom");

    const boundHash = hashEmail("carpool@example.com");
    const tracker = new AccountTracker({
      appStoragePath: path.join(root, "app_storage.json"),
      cliLogPath: path.join(root, "cli.log"),
      initialWindows: {
        desktop: {
          current_mode: "other",
          ever_detected: true,
          last_checked_at: "2026-12-07T11:00:00Z",
          windows: [{ start: "2026-12-07T10:00:00Z", end: "2026-12-07T10:30:00Z" }],
        },
        cli: {
          current_mode: "carpool",
          ever_detected: true,
          last_checked_at: "2026-12-07T11:00:00Z",
          windows: [{ start: "2026-12-07T10:00:00Z", end: null }],
        },
      },
    });

    // Desktop has 1 carpool record (10:15) + 1 other-account record (10:45)
    fs.writeFileSync(
      desktopFile,
      [
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon",
          created_at: "2026-12-07T10:15:00Z",
          input_tokens: 1000,
          output_tokens: 200,
        }),
        JSON.stringify({
          type: "PLANNER_RESPONSE",
          model: "gemini-4-carbon",
          created_at: "2026-12-07T10:45:00Z",
          input_tokens: 99999,
          output_tokens: 9999,
        }),
      ].join("\n") + "\n",
      "utf8"
    );

    // CLI has 1 carpool record (10:50) -> allowed
    fs.writeFileSync(
      cliFile,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-hydrogen",
        created_at: "2026-12-07T10:50:00Z",
        input_tokens: 2000,
        output_tokens: 300,
      }) + "\n",
      "utf8"
    );

    const stateFile = path.join(root, "state.json");
    const evalNow = new Date("2026-12-07T11:00:00Z");
    const res1 = scanIncremental({
      logDirs: [desktopBrain, cliBrain],
      stateFile,
      homeDir: root,
      accountFilter: (surface, ts) => tracker.isTimestampAllowed(surface, ts, boundHash, evalNow),
    });

    assert.equal(res1.raw_records_parsed, 2);
    assert.equal(res1.records_skipped_other_account, 1);
    assert.equal(res1.total_input_tokens, 3000);
    assert.equal(res1.total_output_tokens, 500);

    // Persist state and verify byte offset advanced past the skipped record (no re-scan)
    saveStateFile(stateFile, res1.new_state);
    const res2 = scanIncremental({
      logDirs: [desktopBrain, cliBrain],
      stateFile,
      homeDir: root,
      accountFilter: (surface, ts) => tracker.isTimestampAllowed(surface, ts, boundHash, evalNow),
    });
    assert.equal(res2.files_with_new_bytes, 0);
    assert.equal(res2.raw_records_parsed, 0);
    assert.equal(res2.records_skipped_other_account, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("getDefaultAppStoragePath resolves cross-platform paths for macOS, Windows, and Linux", () => {
  const macPath = getDefaultAppStoragePath("darwin", "/home/demo", {});
  assert.ok(macPath.includes("Library") && macPath.includes("Antigravity") && macPath.endsWith("app_storage.json"));

  const winAppData = getDefaultAppStoragePath("win32", "C:\\Users\\demo", { APPDATA: "C:\\Users\\demo\\AppData\\Roaming" });
  assert.ok(winAppData.includes("AppData") && winAppData.includes("Antigravity") && winAppData.endsWith("app_storage.json"));

  const winFallback = getDefaultAppStoragePath("win32", "C:\\Users\\demo", {});
  assert.ok(winFallback.includes("Roaming") && winFallback.endsWith("app_storage.json"));

  const linuxPath = getDefaultAppStoragePath("linux", "/home/demo", {});
  assert.ok(linuxPath.includes(".config") && linuxPath.endsWith("app_storage.json"));
});
