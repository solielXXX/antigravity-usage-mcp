import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { UsageReporterService, loadReporterConfig } from "../src/reporter.js";
import { hashEmail } from "../src/account-tracker.js";
import { cliAccountHashAt, _clearCliTimelineCache } from "../src/cli-auth-timeline.js";
import { getDeviceId } from "../src/device-id.js";
import { calculateEquivalentPoints } from "../src/pricing.js";

const SEAT = "seat@example.com";
const HOUR = 3_600_000;

function pad(n) {
  return String(n).padStart(2, "0");
}

/** One agy CLI run's log, named and stamped in local time like the real ones. */
function writeCliRun(logDir, atMs, email) {
  const d = new Date(atMs);
  const name = `cli-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.log`;
  const line = `I${pad(d.getMonth() + 1)}${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.123456       1 server_oauth.go:221] applyAuthResult: email=${email}, authMethod=consumer`;
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, name), line + "\n");
}

function cliLine(i, atMs) {
  return JSON.stringify({
    model: "gemini-4-neon",
    usage: { input_tokens: 1000 + i, output_tokens: 500 },
    created_at: new Date(atMs).toISOString(),
  });
}

async function startBackend() {
  const reports = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = (req.url || "").split("?")[0];
      res.setHeader("Content-Type", "application/json");
      if (url === "/api/client-config") return res.end(JSON.stringify({ ok: true, bound_email_hash: hashEmail(SEAT) }));
      if (url === "/api/report") {
        const parsed = JSON.parse(body);
        reports.push(parsed);
        return res.end(JSON.stringify({ ok: true, accepted: parsed.records.length, dropped: 0 }));
      }
      return res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, reports, close: () => new Promise((r) => server.close(r)) };
}

function cliSetup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agm-acc-"));
  const cliHome = path.join(root, ".gemini", "antigravity-cli");
  const transcriptDir = path.join(cliHome, "brain", "conv-1", ".system_generated", "logs");
  fs.mkdirSync(transcriptDir, { recursive: true });
  return {
    root,
    logDir: path.join(cliHome, "log"),
    transcript: path.join(transcriptDir, "transcript.jsonl"),
    service: (url) =>
      new UsageReporterService(
        loadReporterConfig({
          serverUrl: url,
          apiToken: "agm_test",
          logDirs: [path.join(cliHome, "brain")],
          stateFile: path.join(root, "state.json"),
          statusCacheFile: path.join(root, "status-cache.json"),
          syncOfficialQuota: false,
          appStoragePath: path.join(root, "missing_storage.json"),
          cliLogPath: path.join(cliHome, "cli.log"),
          deviceId: "test-device-0001",
        })
      ),
  };
}

test("the CLI's own logs say which account each moment's use belongs to", () => {
  _clearCliTimelineCache();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agm-clilog-"));
  const now = Date.now();
  writeCliRun(root, now - 5 * HOUR, "personal@example.com");
  writeCliRun(root, now - 2 * HOUR, SEAT);
  assert.equal(cliAccountHashAt(root, now - 4 * HOUR), hashEmail("personal@example.com"));
  assert.equal(cliAccountHashAt(root, now - HOUR), hashEmail(SEAT));
  assert.equal(cliAccountHashAt(root, now - 6 * HOUR), null, "before any log: unknown");
});

test("CLI use while the plugin was not running is judged by the CLI logs, not the current account", async () => {
  _clearCliTimelineCache();
  const backend = await startBackend();
  const env = cliSetup();
  try {
    const svc = env.service(backend.url);
    await svc.reportNow({ waitForQuotaSync: false }); // install: nothing yet
    const now = Date.now();
    // Installed 4 hours ago.
    const st = JSON.parse(fs.readFileSync(path.join(env.root, "state.json"), "utf8"));
    st.baseline_at = new Date(now - 4 * HOUR).toISOString().replace(/\.\d{3}Z$/, "Z");
    fs.writeFileSync(path.join(env.root, "state.json"), JSON.stringify(st));
    // While the plugin was off: personal account 3h ago, then back on the carpool one.
    writeCliRun(env.logDir, now - 3 * HOUR - 60_000, "personal@example.com");
    writeCliRun(env.logDir, now - HOUR - 60_000, SEAT);
    fs.writeFileSync(env.transcript, [cliLine(1, now - 3 * HOUR), cliLine(2, now - HOUR)].join("\n") + "\n");
    const res = await svc.reportNow({ waitForQuotaSync: false });
    assert.equal(res.ok, true, res.error);
    const sent = backend.reports.flatMap((r) => r.records);
    assert.equal(sent.reduce((n, r) => n + r.turns, 0), 1, "only the carpool hour counts");
    assert.ok(backend.reports.every((r) => r.device_id === "test-device-0001"));
  } finally {
    await backend.close();
  }
});

test("CLI history is backfilled by the account each run used", async () => {
  _clearCliTimelineCache();
  const backend = await startBackend();
  const env = cliSetup();
  try {
    const now = Date.now();
    writeCliRun(env.logDir, now - 30 * HOUR, "personal@example.com");
    writeCliRun(env.logDir, now - 10 * HOUR, SEAT);
    fs.writeFileSync(env.transcript, [cliLine(1, now - 29 * HOUR), cliLine(2, now - 9 * HOUR)].join("\n") + "\n");
    const svc = env.service(backend.url);
    await svc.reportNow({ waitForQuotaSync: false }); // install marks history
    const res = await svc.backfillNow();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.total_turns, 1);
    const bf = backend.reports.find((r) => r.backfill);
    assert.deepEqual(bf.backfill_scopes, ["separate", "desktop", "cli"]);
    assert.equal(bf.device_id, "test-device-0001");
  } finally {
    await backend.close();
  }
});

test("device id: stable, overridable, never the host name", () => {
  const a = getDeviceId({ env: {} });
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.equal(getDeviceId({ env: {} }), a);
  assert.notEqual(a, os.hostname());
  assert.equal(getDeviceId({ env: { USAGE_DEVICE_ID: "my-fixed-id-123" } }), "my-fixed-id-123");
});

test("real token counts are not multiplied again by the thinking level", () => {
  const real = calculateEquivalentPoints({ model: "gemini-4-neon", outputTokens: 10_000, thinkingLevel: "xhigh", estimated: false });
  const plain = calculateEquivalentPoints({ model: "gemini-4-neon", outputTokens: 10_000, estimated: false });
  const guess = calculateEquivalentPoints({ model: "gemini-4-neon", outputTokens: 10_000, thinkingLevel: "xhigh", estimated: true });
  assert.equal(real.equivalent_points, plain.equivalent_points);
  assert.ok(guess.equivalent_points > real.equivalent_points);
});
