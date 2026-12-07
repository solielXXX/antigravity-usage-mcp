import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { hashEmail } from "../src/account-tracker.js";
import {
  QuotaSyncService,
  normalizeAgyResetTime,
  parseAgyUsageJson,
  shouldSyncOfficialQuota,
} from "../src/quota-sync.js";

const SAMPLE_AGY_USAGE_JSON = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.8825693130493164,
              reset_time: "2026-12-13T05:11:56Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.9055997729301453,
              reset_time: "2026-12-07T16:03:02Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            {
              id: "3p-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "1970-01-01T00:00:00Z",
            },
            {
              id: "3p-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.955,
              reset_time: "1970-01-01T00:00:00Z",
            },
          ],
        },
      ],
    },
  },
});

function startAutoSnapshotMock() {
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const body = bodyStr ? JSON.parse(bodyStr) : {};
      received.push({
        method: req.method,
        url: req.url,
        token: req.headers["x-api-token"],
        body,
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          accepted: (body.snapshots || []).length,
          deduplicated: false,
        })
      );
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        received,
      });
    });
  });
}

test("parseAgyUsageJson extracts Gemini & Claude/GPT 5h/weekly pools and normalizes 1970-01-01 to null", () => {
  assert.equal(normalizeAgyResetTime("1970-01-01T00:00:00Z"), null);
  assert.equal(normalizeAgyResetTime("1970-01-01T00:00:00.000Z"), null);
  assert.equal(normalizeAgyResetTime("2026-12-13T05:11:56Z"), "2026-12-13T05:11:56Z");
  assert.equal(normalizeAgyResetTime(null), null);

  const snaps = parseAgyUsageJson(SAMPLE_AGY_USAGE_JSON);
  assert.equal(snaps.length, 4);

  const gWeekly = snaps.find((s) => s.pool === "gemini" && s.window_type === "weekly");
  const g5h = snaps.find((s) => s.pool === "gemini" && s.window_type === "5h");
  const tpWeekly = snaps.find((s) => s.pool === "third_party" && s.window_type === "weekly");
  const tp5h = snaps.find((s) => s.pool === "third_party" && s.window_type === "5h");

  assert.equal(gWeekly.remaining_pct, 88.26);
  assert.equal(gWeekly.reset_time, "2026-12-13T05:11:56Z");
  assert.equal(g5h.remaining_pct, 90.56);
  assert.equal(g5h.reset_time, "2026-12-07T16:03:02Z");
  assert.equal(tpWeekly.remaining_pct, 100);
  assert.equal(tpWeekly.reset_time, null);
  assert.equal(tp5h.remaining_pct, 95.5);
  assert.equal(tp5h.reset_time, null);
});

test("QuotaSyncService enforces strict anti-cross-pool guard: cli=carpool syncs, cli=other/unknown strictly blocked", async () => {
  const boundHash = hashEmail("carpool@example.com");

  assert.equal(
    shouldSyncOfficialQuota({ enabled: true, boundEmailHash: boundHash, cliMode: "carpool" }).allowed,
    true
  );
  assert.equal(
    shouldSyncOfficialQuota({ enabled: true, boundEmailHash: boundHash, cliMode: "carpool" }).accountVerified,
    true
  );
  assert.equal(
    shouldSyncOfficialQuota({ enabled: true, boundEmailHash: boundHash, cliMode: "other" }).allowed,
    false
  );
  assert.equal(
    shouldSyncOfficialQuota({ enabled: true, boundEmailHash: boundHash, cliMode: "unknown" }).allowed,
    false
  );
  assert.equal(
    shouldSyncOfficialQuota({ enabled: false, boundEmailHash: boundHash, cliMode: "carpool" }).allowed,
    false
  );

  const mock = await startAutoSnapshotMock();
  try {
    let agyExecCount = 0;
    const svc = new QuotaSyncService({
      enabled: true,
      minIntervalSeconds: 300,
      execFileImpl: async () => {
        agyExecCount += 1;
        return SAMPLE_AGY_USAGE_JSON;
      },
    });

    // 1. CLI switched to personal account -> MUST NOT run agy or POST to server!
    const blockedOther = await svc.syncIfDue({
      serverUrl: mock.url,
      apiToken: "agm_demo_tok",
      deviceName: "Test-Mac",
      boundEmailHash: boundHash,
      cliMode: "other",
      now: new Date("2026-12-07T12:00:00Z"),
    });
    assert.equal(blockedOther.synced, false);
    assert.equal(blockedOther.status, "skipped_other_account");
    assert.equal(agyExecCount, 0);
    assert.equal(mock.received.length, 0);

    // 2. CLI unverified (unknown) while bound -> MUST NOT run agy or POST!
    const blockedUnknown = await svc.syncIfDue({
      serverUrl: mock.url,
      apiToken: "agm_demo_tok",
      deviceName: "Test-Mac",
      boundEmailHash: boundHash,
      cliMode: "unknown",
      now: new Date("2026-12-07T12:00:30Z"),
    });
    assert.equal(blockedUnknown.synced, false);
    assert.equal(blockedUnknown.status, "skipped_unverified");
    assert.equal(agyExecCount, 0);
    assert.equal(mock.received.length, 0);

    // 3. CLI verified as carpool -> runs agy and uploads with account_verified=true
    const okRes = await svc.syncIfDue({
      serverUrl: mock.url,
      apiToken: "agm_demo_tok",
      deviceName: "Test-Mac",
      boundEmailHash: boundHash,
      cliMode: "carpool",
      now: new Date("2026-12-07T12:01:00Z"),
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.synced, true);
    assert.equal(okRes.status, "synced");
    assert.equal(agyExecCount, 1);
    assert.equal(mock.received.length, 1);
    assert.equal(mock.received[0].url, "/api/pool-snapshot-auto");
    assert.equal(mock.received[0].body.account_verified, true);
    assert.equal(mock.received[0].body.snapshots.length, 4);

    // 4. Within 300s minInterval -> skipped without running agy again
    const throttled = await svc.syncIfDue({
      serverUrl: mock.url,
      apiToken: "agm_demo_tok",
      deviceName: "Test-Mac",
      boundEmailHash: boundHash,
      cliMode: "carpool",
      now: new Date("2026-12-07T12:02:00Z"),
    });
    assert.equal(throttled.synced, false);
    assert.equal(throttled.status, "skipped_interval");
    assert.equal(agyExecCount, 1);

    // 5. Missing agy binary skips quietly without error
    const noAgySvc = new QuotaSyncService({
      enabled: true,
      agyBinPath: "/nonexistent/path/to/agy",
    });
    const noAgyRes = await noAgySvc.syncIfDue({
      serverUrl: mock.url,
      apiToken: "agm_demo_tok",
      deviceName: "Test-Mac",
      boundEmailHash: boundHash,
      cliMode: "carpool",
    });
    assert.equal(noAgyRes.ok, true);
    assert.equal(noAgyRes.synced, false);
    assert.equal(noAgyRes.status, "skipped_no_agy");
  } finally {
    mock.server.closeAllConnections?.();
    await new Promise((r) => mock.server.close(r));
  }
});
