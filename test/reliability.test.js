import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { UsageReporterService, loadReporterConfig } from "../src/reporter.js";
import { loadStateFile } from "../src/scanner.js";
import { getStateLockPath, tryAcquireStateLock } from "../src/state-lock.js";

function line(i, ts = new Date().toISOString()) {
  return JSON.stringify({
    model: "gemini-4-neon",
    usage: { input_tokens: 1000 + i, output_tokens: 500 },
    created_at: ts,
  });
}

async function startBackend({ clientConfigStatus = 200, reportPlan = [], reportDelayMs = 0 } = {}) {
  const received = { reports: [], heartbeats: 0, clientConfig: 0 };
  let reportCall = 0;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const url = (req.url || "").split("?")[0];
      const send = (status, obj) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(obj));
      };
      if (url === "/api/client-config") {
        received.clientConfig += 1;
        if (clientConfigStatus !== 200) return send(clientConfigStatus, { detail: "boom" });
        return send(200, { ok: true, bound_email_hash: null });
      }
      if (url === "/api/report") {
        const status = reportPlan[reportCall] ?? 200;
        reportCall += 1;
        const parsed = JSON.parse(body);
        received.reports.push({
          status,
          key: req.headers["idempotency-key"],
          turns: parsed.records.reduce((s, r) => s + r.turns, 0),
        });
        return setTimeout(() => send(status, { ok: status === 200 }), reportDelayMs);
      }
      if (url === "/api/heartbeat") {
        received.heartbeats += 1;
        return send(200, { ok: true });
      }
      return send(200, { ok: true });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    received,
    close: () => new Promise((r) => server.close(r)),
  };
}

function setupDirs({ seedBaseline = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agm-rel-"));
  const logDir = path.join(root, "logs");
  fs.mkdirSync(logDir);
  const stateFile = path.join(root, "state.json");
  if (seedBaseline) {
    fs.writeFileSync(stateFile, JSON.stringify({ version: 1, files: {}, baseline_at: "2026-01-01T00:00:00Z" }));
  }
  return { root, logDir, stateFile, transcript: path.join(logDir, "transcript.jsonl") };
}

function makeService(backendUrl, dirs) {
  return new UsageReporterService(
    loadReporterConfig({
      serverUrl: backendUrl,
      apiToken: "agm_test",
      logDirs: [dirs.logDir],
      stateFile: dirs.stateFile,
      statusCacheFile: path.join(dirs.root, "status-cache.json"),
      syncOfficialQuota: false,
      appStoragePath: path.join(dirs.root, "missing_app_storage.json"),
      cliLogPath: path.join(dirs.root, "missing_cli.log"),
    })
  );
}

test("two processes sharing state.json never upload the same records twice", async () => {
  const backend = await startBackend({ reportDelayMs: 150 });
  const dirs = setupDirs();
  try {
    fs.writeFileSync(dirs.transcript, Array.from({ length: 10 }, (_, i) => line(i)).join("\n") + "\n");
    const a = makeService(backend.url, dirs);
    const b = makeService(backend.url, dirs);
    const [ra, rb] = await Promise.all([
      a.reportNow({ waitForQuotaSync: false }),
      b.reportNow({ waitForQuotaSync: false }),
    ]);
    assert.equal(ra.ok, true);
    assert.equal(rb.ok, true);
    const totalTurns = backend.received.reports.reduce((s, r) => s + r.turns, 0);
    assert.equal(totalTurns, 10);
    assert.equal(fs.existsSync(getStateLockPath(dirs.stateFile)), false, "lock must be released");
  } finally {
    await backend.close();
  }
});

test("a failed upload is retried later with the same Idempotency-Key and offsets advance only after success", async () => {
  const backend = await startBackend({ reportPlan: [500, 200] });
  const dirs = setupDirs();
  try {
    fs.writeFileSync(dirs.transcript, [line(1), line(2)].join("\n") + "\n");
    const svc = makeService(backend.url, dirs);

    const r1 = await svc.reportNow({ waitForQuotaSync: false });
    assert.equal(r1.ok, false);
    const st1 = loadStateFile(dirs.stateFile);
    assert.ok(st1.pending_batch, "batch must stay in the outbox after a failed upload");
    assert.equal(st1.files[dirs.transcript], undefined, "offsets must not advance before the server confirms");

    // New bytes arrive before the retry: they must go in a separate, later batch.
    fs.appendFileSync(dirs.transcript, line(3) + "\n");
    const r2 = await svc.reportNow({ waitForQuotaSync: false });
    assert.equal(r2.ok, true);
    assert.equal(r2.pending_batch_resent, true);

    const [first, retry, fresh] = backend.received.reports;
    assert.equal(retry.key, first.key, "retry must reuse the same idempotency key");
    assert.equal(retry.turns, 2);
    assert.notEqual(fresh.key, first.key);
    assert.equal(fresh.turns, 1);

    const st2 = loadStateFile(dirs.stateFile);
    assert.equal(st2.pending_batch, undefined);
    assert.equal(st2.files[dirs.transcript].offset, fs.statSync(dirs.transcript).size);
  } finally {
    await backend.close();
  }
});

test("upload pauses (fail closed) when the account binding cannot be fetched; 404 old backend still reports", async () => {
  const down = await startBackend({ clientConfigStatus: 503 });
  const dirs = setupDirs();
  try {
    fs.writeFileSync(dirs.transcript, line(1) + "\n");
    const svc = makeService(down.url, dirs);
    const res = await svc.reportNow({ waitForQuotaSync: false });
    assert.equal(res.ok, false);
    assert.match(res.error, /暂停上报/);
    assert.equal(down.received.reports.length, 0);
    assert.equal(loadStateFile(dirs.stateFile).files[dirs.transcript], undefined);
  } finally {
    await down.close();
  }

  const oldBackend = await startBackend({ clientConfigStatus: 404 });
  try {
    const svc = makeService(oldBackend.url, dirs);
    const res = await svc.reportNow({ waitForQuotaSync: false });
    assert.equal(res.ok, true);
    assert.equal(oldBackend.received.reports.length, 1);
  } finally {
    await oldBackend.close();
  }
});

test("first run baselines pre-existing history; legacy states keep offsets; from_beginning upload is refused", async () => {
  const backend = await startBackend();
  const dirs = setupDirs({ seedBaseline: false });
  try {
    fs.writeFileSync(dirs.transcript, [line(1, "2025-01-01T00:00:00Z"), line(2, "2025-01-02T00:00:00Z")].join("\n") + "\n");
    const svc = makeService(backend.url, dirs);

    const r1 = await svc.reportNow({ waitForQuotaSync: false });
    assert.equal(r1.ok, true);
    assert.equal(r1.files_baselined, 1);
    assert.equal(r1.raw_records_parsed, 0);
    assert.equal(backend.received.reports.length, 0, "history from before install must not be uploaded");
    const st = loadStateFile(dirs.stateFile);
    assert.ok(st.baseline_at);
    assert.equal(st.files[dirs.transcript].last_model, "gemini-4-neon");

    fs.appendFileSync(dirs.transcript, line(3) + "\n");
    const r2 = await svc.reportNow({ waitForQuotaSync: false });
    assert.equal(r2.raw_records_parsed, 1);
    assert.equal(backend.received.reports.length, 1);

    const refused = await svc.reportNow({ fromBeginning: true, waitForQuotaSync: false });
    assert.equal(refused.ok, false);
    assert.match(refused.error, /dry_run/);
    assert.equal(backend.received.reports.length, 1);

    const dry = await svc.reportNow({ dryRun: true, fromBeginning: true });
    assert.equal(dry.ok, true);
    assert.equal(dry.raw_records_parsed, 3);
  } finally {
    await backend.close();
  }

  // State written by v2.2.0 (has offsets, no baseline_at): nothing is skipped.
  const legacy = setupDirs({ seedBaseline: false });
  const backend2 = await startBackend();
  try {
    const other = path.join(legacy.logDir, "other.jsonl");
    fs.writeFileSync(legacy.transcript, line(1) + "\n");
    fs.writeFileSync(other, line(2) + "\n");
    fs.writeFileSync(
      legacy.stateFile,
      JSON.stringify({ version: 1, files: { [legacy.transcript]: { offset: fs.statSync(legacy.transcript).size } } })
    );
    const svc = makeService(backend2.url, legacy);
    const res = await svc.reportNow({ waitForQuotaSync: false });
    assert.equal(res.files_baselined, 0);
    assert.equal(res.raw_records_parsed, 1, "new file in an upgraded install is still reported");
  } finally {
    await backend2.close();
  }
});

test("state lock reclaims a lock left by a dead process", () => {
  const dirs = setupDirs();
  fs.writeFileSync(
    getStateLockPath(dirs.stateFile),
    JSON.stringify({ pid: 999999, host: os.hostname(), token: "x" })
  );
  const release = tryAcquireStateLock(dirs.stateFile);
  assert.ok(release, "stale lock from a dead pid must be reclaimed");
  assert.equal(tryAcquireStateLock(dirs.stateFile), null, "second holder must be refused");
  release();
  assert.equal(fs.existsSync(getStateLockPath(dirs.stateFile)), false);
});
