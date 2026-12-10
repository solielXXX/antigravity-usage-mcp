import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { UsageReporterService, loadReporterConfig } from "../src/reporter.js";
import { loadStateFile } from "../src/scanner.js";
import { hashEmail } from "../src/account-tracker.js";

const DAY = 86_400_000;

function line(i, msAgo) {
  return JSON.stringify({
    model: "gemini-4-neon",
    usage: { input_tokens: 1000 + i, output_tokens: 500 },
    created_at: new Date(Date.now() - msAgo).toISOString(),
  });
}

async function startBackend({ reportPlan = [], backfillSince = null, joinedAt = null, boundEmailHash = null } = {}) {
  const reports = [];
  let call = 0;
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
        return send(200, { ok: true, bound_email_hash: boundEmailHash, backfill_since: backfillSince, joined_at: joinedAt });
      }
      if (url === "/api/report") {
        const parsed = JSON.parse(body);
        const status = parsed.backfill ? reportPlan[call++] ?? 200 : 200;
        const turns = parsed.records.reduce((s, r) => s + r.turns, 0);
        reports.push({ status, backfill: Boolean(parsed.backfill), upgraded: Boolean(parsed.backfill_upgraded), key: req.headers["idempotency-key"], turns });
        return send(status, status === 200 ? { ok: true, accepted: parsed.records.length, dropped: 0 } : { detail: "boom" });
      }
      return send(200, { ok: true });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, reports, close: () => new Promise((r) => server.close(r)) };
}

function setup(state = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agm-bf-"));
  const logDir = path.join(root, "logs");
  fs.mkdirSync(logDir);
  const stateFile = path.join(root, "state.json");
  if (state) fs.writeFileSync(stateFile, JSON.stringify(state));
  return { root, logDir, stateFile, transcript: path.join(logDir, "transcript.jsonl") };
}

function service(url, dirs) {
  return new UsageReporterService(
    loadReporterConfig({
      serverUrl: url,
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

test("a fresh install backfills the last 7 days once, and normal reports carry on after it", async () => {
  const backend = await startBackend();
  const dirs = setup();
  try {
    // History on disk before the install: 3 days ago (kept) and 10 days ago (too old).
    fs.writeFileSync(dirs.transcript, [line(1, 3 * DAY), line(2, 3 * DAY - 60_000), line(3, 10 * DAY)].join("\n") + "\n");
    const svc = service(backend.url, dirs);

    const preview = await svc.backfillNow({ dryRun: true });
    assert.equal(preview.ok, true);
    assert.equal(preview.total_turns, 2);
    assert.equal(backend.reports.length, 0, "a preview uploads nothing");

    const res = await svc.backfillNow();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.reported, true);
    assert.equal(res.total_turns, 2);
    const sent = backend.reports.filter((r) => r.backfill);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].turns, 2);
    assert.ok(sent[0].key.startsWith("backfill-"));
    // The first normal run that marked the history uploaded none of it.
    assert.equal(backend.reports.filter((r) => !r.backfill).length, 0);
    const st = loadStateFile(dirs.stateFile);
    assert.ok(st.backfill_done_at);
    assert.equal(st.backfill_batch, undefined);

    const again = await svc.backfillNow();
    assert.equal(again.ok, false);
    assert.match(again.error, /已经/);
    assert.equal(backend.reports.filter((r) => r.backfill).length, 1);

    // New use after the install goes through normal reports, not the backfill.
    fs.appendFileSync(dirs.transcript, line(4, 0) + "\n");
    const normal = await svc.reportNow({ waitForQuotaSync: false });
    assert.equal(normal.ok, true);
    assert.deepEqual(
      backend.reports.filter((r) => !r.backfill).map((r) => r.turns),
      [1]
    );
  } finally {
    await backend.close();
  }
});

test("a computer upgraded from an older version backfills only by hand, flagged for the server", async () => {
  const backend = await startBackend();
  const dirs = setup({ version: 1, files: {}, baseline_at: new Date(Date.now() - DAY).toISOString() });
  try {
    fs.writeFileSync(dirs.transcript, line(1, 2 * DAY) + "\n");
    const svc = service(backend.url, dirs);
    const auto = await svc.backfillNow({ auto: true });
    assert.equal(auto.ok, false);
    assert.match(auto.error, /旧版本/);
    assert.equal(backend.reports.length, 0);

    const res = await svc.backfillNow();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.upgraded, true);
    const sent = backend.reports.filter((r) => r.backfill);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].upgraded, true, "the server cuts off at the member's first report");
  } finally {
    await backend.close();
  }
});

test("a failed backfill is retried with the same Idempotency-Key", async () => {
  const backend = await startBackend({ reportPlan: [500, 200] });
  const dirs = setup();
  try {
    fs.writeFileSync(dirs.transcript, line(1, 2 * DAY) + "\n");
    const svc = service(backend.url, dirs);
    const first = await svc.backfillNow();
    assert.equal(first.ok, false);
    assert.ok(loadStateFile(dirs.stateFile).backfill_batch?.id);
    const second = await svc.backfillNow();
    assert.equal(second.ok, true, second.error);
    const keys = backend.reports.filter((r) => r.backfill).map((r) => r.key);
    assert.equal(keys.length, 2);
    assert.equal(keys[0], keys[1]);
  } finally {
    await backend.close();
  }
});

test("a server that already has this device's backfill stops further attempts", async () => {
  const backend = await startBackend({ reportPlan: [409] });
  const dirs = setup();
  try {
    fs.writeFileSync(dirs.transcript, line(1, 2 * DAY) + "\n");
    const svc = service(backend.url, dirs);
    const res = await svc.backfillNow();
    assert.equal(res.ok, false);
    assert.ok(loadStateFile(dirs.stateFile).backfill_done_at);
    const again = await svc.backfillNow();
    assert.equal(again.ok, false);
    assert.equal(backend.reports.filter((r) => r.backfill).length, 1);
  } finally {
    await backend.close();
  }
});


test("a new install backfills from the join date on its own, once", async () => {
  const joined = new Date(Date.now() - 10 * DAY);
  const backend = await startBackend({ backfillSince: joined.toISOString(), joinedAt: joined.toISOString().slice(0, 10) });
  const dirs = setup();
  try {
    // 9 days ago is after joining (beyond the old 7-day default); 12 days ago is before.
    fs.writeFileSync(dirs.transcript, [line(1, 9 * DAY), line(2, 2 * DAY), line(3, 12 * DAY)].join("\n") + "\n");
    const svc = service(backend.url, dirs);
    await svc.reportNow({ waitForQuotaSync: false }); // first start: marks history

    const res = await svc.autoBackfillIfDue();
    assert.equal(res.ok, true, res.error);
    assert.equal(res.total_turns, 2);
    assert.equal(res.joined_at, joined.toISOString().slice(0, 10));
    assert.equal(backend.reports.filter((r) => r.backfill).length, 1);

    // Later starts/polls do nothing.
    assert.equal(await svc.autoBackfillIfDue({ now: Date.now() + 3600_000 }), null);
    assert.equal(backend.reports.filter((r) => r.backfill).length, 1);
  } finally {
    await backend.close();
  }
});

test("auto backfill retries a failure only after 30 minutes and skips upgraded computers", async () => {
  const backend = await startBackend({ reportPlan: [500, 200] });
  const dirs = setup();
  try {
    fs.writeFileSync(dirs.transcript, line(1, 2 * DAY) + "\n");
    const svc = service(backend.url, dirs);
    await svc.reportNow({ waitForQuotaSync: false });
    const t0 = Date.now();
    assert.equal((await svc.autoBackfillIfDue({ now: t0 })).ok, false);
    assert.equal(await svc.autoBackfillIfDue({ now: t0 + 60_000 }), null, "no retry within 30 minutes");
    assert.equal((await svc.autoBackfillIfDue({ now: t0 + 31 * 60_000 })).ok, true);
  } finally {
    await backend.close();
  }

  const backend2 = await startBackend();
  const old = setup({ version: 1, files: {}, baseline_at: new Date(Date.now() - DAY).toISOString() });
  try {
    fs.writeFileSync(old.transcript, line(1, 2 * DAY) + "\n");
    assert.equal(await service(backend2.url, old).autoBackfillIfDue(), null);
    assert.equal(backend2.reports.length, 0);
  } finally {
    await backend2.close();
  }
});


test("backfill waits while Desktop is on another account, then runs after switching to the carpool one", async () => {
  const backend = await startBackend({ boundEmailHash: hashEmail("seat@example.com") });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agm-bf-acct-"));
  // A Desktop conversation (the path decides the surface).
  const logDir = path.join(root, ".gemini", "antigravity", "brain", "conv-1", ".system_generated", "logs");
  fs.mkdirSync(logDir, { recursive: true });
  fs.writeFileSync(path.join(logDir, "transcript.jsonl"), [line(1, 2 * DAY), line(2, DAY)].join("\n") + "\n");
  const storage = path.join(root, "storage.json");
  const signIn = (email) => fs.writeFileSync(storage, JSON.stringify({ "agy.onboarding.lastLoginUsername": email }));
  const svc = new UsageReporterService(
    loadReporterConfig({
      serverUrl: backend.url,
      apiToken: "agm_test",
      logDirs: [path.join(root, ".gemini", "antigravity", "brain")],
      stateFile: path.join(root, "state.json"),
      statusCacheFile: path.join(root, "status-cache.json"),
      syncOfficialQuota: false,
      appStoragePath: storage,
      cliLogPath: path.join(root, "missing_cli.log"),
    })
  );
  try {
    signIn("personal@example.com");
    const waiting = await svc.backfillNow();
    // The other parts (CLI, other folders) have nothing to bring in; Desktop waits.
    assert.equal(waiting.ok, true, waiting.error);
    assert.deepEqual(waiting.waiting_scopes, ["desktop"]);
    const st = loadStateFile(path.join(root, "state.json"));
    assert.equal(st.backfill_done_at, undefined, "Desktop's backfill is not used up");
    assert.ok(st.backfill_scopes_done.cli && st.backfill_scopes_done.separate && !st.backfill_scopes_done.desktop);
    assert.equal(backend.reports.filter((r) => r.backfill).length, 0);

    // Still on the other account: only Desktop is left, so the attempt is deferred.
    const again = await svc.backfillNow();
    assert.equal(again.ok, false);
    assert.equal(again.deferred, true);

    signIn("seat@example.com");
    const done = await svc.autoBackfillIfDue({ now: Date.now() + 31 * 60_000 });
    assert.equal(done.ok, true, done.error);
    assert.equal(done.total_turns, 2);
    const sent = backend.reports.filter((r) => r.backfill);
    assert.equal(sent.length, 1);
    assert.ok(loadStateFile(path.join(root, "state.json")).backfill_done_at, "every part is done now");
  } finally {
    await backend.close();
  }
});
