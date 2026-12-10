import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { UsageReporterService, loadReporterConfig } from "../src/reporter.js";
import { hashEmail } from "../src/account-tracker.js";
import { formatAccountCheck } from "../src/display-format.js";

const CARPOOL = "carpool-seat@example.com";

async function startBackend(boundEmailHash) {
  const server = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/client-config") {
      res.end(JSON.stringify({ ok: true, bound_email_hash: boundEmailHash }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

function service(url, signedInAs) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agm-account-check-"));
  const appStoragePath = path.join(root, "storage.json");
  if (signedInAs) fs.writeFileSync(appStoragePath, JSON.stringify({ "agy.onboarding.lastLoginUsername": signedInAs }));
  return new UsageReporterService(
    loadReporterConfig({
      serverUrl: url,
      apiToken: "agm_test",
      logDirs: [path.join(root, "brain")],
      stateFile: path.join(root, "state.json"),
      statusCacheFile: path.join(root, "status-cache.json"),
      syncOfficialQuota: false,
      appStoragePath,
      cliLogPath: path.join(root, "missing_cli.log"),
    })
  );
}

test("install-time account check warns when Desktop is signed in with another account", async () => {
  const backend = await startBackend(hashEmail(CARPOOL));
  try {
    const other = await service(backend.url, "someone-else@example.com").checkSignedInAccount();
    assert.deepEqual(other, { ok: true, bound: true, desktop_mode: "other", cli_mode: "unknown" });
    const text = formatAccountCheck(other);
    assert.match(text, /桌面版现在登录的不是车队号/);
    assert.doesNotMatch(text, /example\.com/, "never prints an email");

    const ok = await service(backend.url, CARPOOL.toUpperCase()).checkSignedInAccount();
    assert.equal(ok.desktop_mode, "carpool");
    assert.match(formatAccountCheck(ok), /✓ 桌面版登录的是车队号/);

    const none = await service(backend.url, null).checkSignedInAccount();
    assert.match(formatAccountCheck(none), /还没检测到/);
  } finally {
    await backend.close();
  }
});

test("install-time account check tells the carmate when the seat has no email set", async () => {
  const backend = await startBackend(null);
  try {
    const res = await service(backend.url, "anyone@example.com").checkSignedInAccount();
    assert.deepEqual(res, { ok: true, bound: false });
    assert.match(formatAccountCheck(res), /还没在后台给你的车位填「上车邮箱」/);
  } finally {
    await backend.close();
  }
  const down = await service("http://127.0.0.1:9", "anyone@example.com").checkSignedInAccount();
  assert.equal(down.ok, false);
  assert.match(formatAccountCheck(down), /没能核对登录的账号/);
});
