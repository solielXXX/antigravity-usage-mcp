import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  discoverJsonlFiles,
  parseJsonlRecord,
  saveStateFile,
  scanIncremental,
  splitLogDirSpec,
} from "../src/scanner.js";

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "agm-node-test-"));
}

test("parseJsonlRecord handles Antigravity native, OpenAI, Gemini, and text fallback without leaking text", () => {
  const planner = {
    type: "PLANNER_RESPONSE",
    model: "gemini-4-carbon-high",
    created_at: "2026-12-06T10:00:00Z",
    input_tokens: 12000,
    output_tokens: 1800,
    cache_read_tokens: 25000,
    thinking: "private reasoning placeholder",
    content: "private content placeholder",
  };
  const p = parseJsonlRecord(planner);
  assert.equal(p.canonical_model, "gemini-4-carbon");
  assert.equal(p.thinking_level, "high");
  assert.equal(p.input_tokens, 12000);
  assert.equal(p.output_tokens, 1800);
  assert.equal(p.cache_read_tokens, 25000);
  assert.equal(p.estimated, false);
  assert.equal("content" in p, false);
  assert.equal("thinking" in p, false);

  // Skip non-billing events
  for (const t of ["USER_INPUT", "GENERIC", "SYSTEM_MESSAGE", "ERROR_MESSAGE"]) {
    assert.equal(parseJsonlRecord({ type: t, content: "ignored" }), null);
  }

  // Fallback mixed text estimation
  const txt = parseJsonlRecord({
    model: "gemini-4-neon",
    thinking_level: "medium",
    prompt: "测试prompt",
    response: "回答ok",
  });
  assert.equal(txt.estimated, true);
  assert.equal(txt.input_tokens, 5);
  assert.equal(txt.output_tokens, 4);
  assert.equal("prompt" in txt, false);
  assert.equal("response" in txt, false);
});

test("discoverJsonlFiles deduplicates mirrors across IDE and CLI brain directories", () => {
  const root = makeTempDir();
  try {
    const ideLogs = path.join(root, "antigravity", "brain", "conv-ide", ".system_generated", "logs");
    const ideChunks = path.join(ideLogs, "chunks", "transcript");
    const ideFullChunks = path.join(ideLogs, "chunks", "transcript_full");
    fs.mkdirSync(ideChunks, { recursive: true });
    fs.mkdirSync(ideFullChunks, { recursive: true });

    fs.writeFileSync(path.join(ideLogs, "transcript.jsonl"), "");
    fs.writeFileSync(path.join(ideLogs, "transcript_full.jsonl"), "");
    fs.writeFileSync(path.join(ideChunks, "00000000.jsonl"), "");
    fs.writeFileSync(path.join(ideFullChunks, "00000000.jsonl"), "");

    const cliLogs = path.join(root, "antigravity-cli", "brain", "conv-cli", ".system_generated", "logs");
    fs.mkdirSync(cliLogs, { recursive: true });
    fs.writeFileSync(path.join(cliLogs, "transcript.jsonl"), "");
    fs.writeFileSync(path.join(cliLogs, "transcript_full.jsonl"), "");

    const { selected, skipped } = discoverJsonlFiles([
      path.join(root, "antigravity", "brain"),
      path.join(root, "antigravity-cli", "brain"),
    ]);

    assert.equal(selected.length, 2);
    assert.equal(skipped, 4);
    assert.ok(selected.every((f) => path.basename(f) === "transcript.jsonl"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scanIncremental handles UTF-8 byte offsets, partial lines, and truncation reset", () => {
  const root = makeTempDir();
  try {
    const logsDir = path.join(root, "brain", "conv-1", ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, "transcript.jsonl");
    const stateFile = path.join(root, "state.json");

    fs.writeFileSync(
      logFile,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-neon-high",
        created_at: "2026-12-06T12:00:00Z",
        input_tokens: 1000,
        output_tokens: 200,
        content: "中文UTF8多字节内容不影响精确字节偏移",
      }) + "\n",
      "utf8"
    );

    // First scan
    const s1 = scanIncremental({ logDirs: [path.join(root, "brain")], stateFile });
    assert.equal(s1.raw_records_parsed, 1);
    assert.equal(s1.total_input_tokens, 1000);
    assert.equal(fs.existsSync(stateFile), false);

    saveStateFile(stateFile, s1.new_state);

    // No new bytes -> 0 records
    const sEmpty = scanIncremental({ logDirs: [path.join(root, "brain")], stateFile });
    assert.equal(sEmpty.raw_records_parsed, 0);
    assert.equal(sEmpty.files_with_new_bytes, 0);

    // Append complete line + incomplete trailing partial line
    fs.appendFileSync(
      logFile,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "gemini-4-carbon-xhigh",
        created_at: "2026-12-06T12:01:00Z",
        input_tokens: 2000,
        output_tokens: 500,
      }) +
        "\n" +
        '{"type":"PLANNER_RESPONSE","input_tokens":',
      "utf8"
    );

    const s2 = scanIncremental({ logDirs: [path.join(root, "brain")], stateFile });
    assert.equal(s2.raw_records_parsed, 1);
    assert.equal(s2.total_input_tokens, 2000);
    assert.equal(s2.total_output_tokens, 500);
    saveStateFile(stateFile, s2.new_state);

    // Finish partial line
    fs.appendFileSync(logFile, '300,"output_tokens":100,"model":"gemini-4-hydrogen"}\n', "utf8");
    const s3 = scanIncremental({ logDirs: [path.join(root, "brain")], stateFile });
    assert.equal(s3.raw_records_parsed, 1);
    assert.equal(s3.total_input_tokens, 300);
    saveStateFile(stateFile, s3.new_state);

    // Truncate file to smaller size -> automatic reset to offset 0
    fs.writeFileSync(
      logFile,
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        model: "claude-sonnet",
        created_at: "2026-12-06T12:05:00Z",
        input_tokens: 777,
        output_tokens: 111,
      }) + "\n",
      "utf8"
    );
    const sTrunc = scanIncremental({ logDirs: [path.join(root, "brain")], stateFile });
    assert.equal(sTrunc.raw_records_parsed, 1);
    assert.equal(sTrunc.total_input_tokens, 777);
    assert.equal(sTrunc.total_output_tokens, 111);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("splitLogDirSpec preserves Windows drive letters while splitting comma/semicolon lists", () => {
  assert.deepEqual(splitLogDirSpec("C:\\Users\\a\\.gemini,D:\\logs\\brain"), [
    "C:\\Users\\a\\.gemini",
    "D:\\logs\\brain",
  ]);
  assert.deepEqual(splitLogDirSpec("/tmp/a;/tmp/b"), ["/tmp/a", "/tmp/b"]);
});
