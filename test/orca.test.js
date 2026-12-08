import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { hashEmail } from "../src/account-tracker.js";
import {
  getDefaultOrcaSessionsRoot,
  isOrcaRecordAllowed,
  locateOrcaSession,
} from "../src/orca-sessions.js";
import { classifyFileSurface, discoverJsonlFiles, getDefaultLogDirs, scanIncremental } from "../src/scanner.js";

const pad = (n) => String(n).padStart(2, "0");

/** glog-style line in local time, like agy writes. */
function authLine(date, email) {
  return `I${pad(date.getMonth() + 1)}${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(
    date.getSeconds()
  )}.123456       1 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer, quotaProject=`;
}

function logName(date) {
  return `acp-server-${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(
    date.getMinutes()
  )}${pad(date.getSeconds())}-123.log`;
}

function plannerLine(date, inputTokens) {
  return JSON.stringify({
    type: "PLANNER_RESPONSE",
    created_at: date.toISOString(),
    model: "gemini-4-neon",
    input_tokens: inputTokens,
    output_tokens: 100,
    cache_read_tokens: 0,
    source: "MODEL",
    status: "DONE",
    step_index: 1,
  });
}

function makeSession(root, id, { email, signInAt, records }) {
  const sessionDir = path.join(root, id);
  fs.mkdirSync(path.join(sessionDir, "log"), { recursive: true });
  if (email) {
    fs.writeFileSync(path.join(sessionDir, "log", logName(signInAt)), `${authLine(signInAt, email)}\n`);
  }
  const logsDir = path.join(sessionDir, "brain", "conv-1", ".system_generated", "logs");
  fs.mkdirSync(path.join(logsDir, "chunks", "transcript"), { recursive: true });
  const body = records.map(([at, tokens]) => plannerLine(at, tokens)).join("\n") + "\n";
  fs.writeFileSync(path.join(logsDir, "transcript.jsonl"), body);
  fs.writeFileSync(path.join(logsDir, "transcript_full.jsonl"), body);
  fs.writeFileSync(path.join(logsDir, "chunks", "transcript", "00000000.jsonl"), body);
  // Session files outside brain/ must be ignored.
  fs.mkdirSync(path.join(sessionDir, "plugin_data"), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, "plugin_data", "events.jsonl"), body);
  return path.join(logsDir, "transcript.jsonl");
}

test("Orca sessions folder is scanned by default on every platform", () => {
  const home = "/home/u";
  assert.equal(
    getDefaultOrcaSessionsRoot({ platform: "darwin", homeDir: "/Users/u", env: {} }),
    "/Users/u/Library/Application Support/Orca/agy-sessions"
  );
  assert.equal(getDefaultOrcaSessionsRoot({ platform: "linux", homeDir: home, env: {} }), "/home/u/.config/Orca/agy-sessions");
  assert.equal(
    getDefaultOrcaSessionsRoot({ platform: "linux", homeDir: home, env: { ORCA_AGY_SESSIONS_DIR: "/tmp/x" } }),
    "/tmp/x"
  );
  const dirs = getDefaultLogDirs("/Users/u", { platform: "darwin", env: {} });
  assert.ok(dirs.includes("/Users/u/Library/Application Support/Orca/agy-sessions"));
});

test("Orca transcripts are discovered once, classified as orca, and counted only for the carpool account", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orca-"));
  const root = path.join(tmp, "Orca", "agy-sessions");
  const now = Date.now();
  const at = (minAgo) => new Date(now - minAgo * 60e3);

  const carFile = makeSession(root, "aaa", {
    email: "car@example.com",
    signInAt: at(60),
    records: [[at(50), 1000], [at(10), 2000]],
  });
  makeSession(root, "bbb", { email: "other@example.com", signInAt: at(60), records: [[at(40), 5000]] });
  makeSession(root, "ccc", { email: null, signInAt: at(60), records: [[at(30), 7000]] });

  const { entries, selected } = discoverJsonlFiles([root], tmp);
  assert.equal(selected.length, 3, "one transcript per session; mirrors, chunks and non-brain files skipped");
  assert.ok(entries.every((e) => e.surface === "orca"));
  assert.equal(classifyFileSurface(carFile, tmp), "orca");
  assert.equal(locateOrcaSession(carFile).sessionDir, path.join(root, "aaa"));

  const bound = hashEmail("car@example.com");
  assert.equal(isOrcaRecordAllowed(carFile, at(10).toISOString(), bound), true);
  assert.equal(isOrcaRecordAllowed(carFile, at(10).toISOString(), hashEmail("someone@else.com")), false);
  assert.equal(isOrcaRecordAllowed(carFile, at(10).toISOString(), null), true, "no bound email: no filtering");

  const stateFile = path.join(tmp, "state.json");
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, files: {}, baseline_at: new Date(now - 120 * 60e3).toISOString() }));
  const scan = scanIncremental({
    logDirs: [root],
    stateFile,
    homeDir: tmp,
    accountFilter: {
      isTimestampAllowed: (surface, ts, filePath) =>
        surface === "orca" ? isOrcaRecordAllowed(filePath, ts, bound) : true,
    },
  });
  assert.equal(scan.raw_records_parsed, 2, "only the carpool session's two turns count");
  assert.equal(scan.records_skipped_other_account, 2, "other account + unknown account are skipped");
  assert.equal(scan.total_input_tokens, 3000);
});

test("history older than the baseline in a newly discovered folder is not uploaded", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-orca-base-"));
  const root = path.join(tmp, "Orca", "agy-sessions");
  const now = Date.now();
  const at = (minAgo) => new Date(now - minAgo * 60e3);
  makeSession(root, "aaa", {
    email: "car@example.com",
    signInAt: at(600),
    records: [[at(500), 1000], [at(5), 2000]],
  });
  const stateFile = path.join(tmp, "state.json");
  // Installed 60 minutes ago; the Orca folder was not scanned until now.
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, files: {}, baseline_at: at(60).toISOString() }));
  const scan = scanIncremental({ logDirs: [root], stateFile, homeDir: tmp });
  assert.equal(scan.raw_records_parsed, 1);
  assert.equal(scan.records_before_baseline, 1);
  assert.equal(scan.total_input_tokens, 2000);
});
