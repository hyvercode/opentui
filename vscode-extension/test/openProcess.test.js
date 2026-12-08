// Regression tests for OpenProcess (compiled output in ../out).
// Run: npm test   (compiles first, then node --test)
// Covers the demo-fallback bugs: spawn error+close double-fire truncating the
// stream, and the double chunk-advance that garbled demo text.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { OpenProcess, cliAvailable } = require("../out/openProcess.js");

const REQ = { prompt: "hello", model: "m", preset: "native-basic", context: [] };

function collect(proc, req, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const events = [];
    proc.on("event", (e) => {
      events.push(e);
      if (e.type === "done") resolve(events);
    });
    proc.run(req);
    setTimeout(() => reject(new Error("no done event: " + events.map((e) => e.type).join(","))), timeoutMs);
  });
}

function fakeCli(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-test-"));
  const file = path.join(dir, "fake-open.sh");
  fs.writeFileSync(file, "#!/bin/sh\n" + body + "\n");
  fs.chmodSync(file, 0o755);
  return file;
}

test("invokes headless `open exec --json`, never the removed --agent flag", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const events = await collect(new OpenProcess(fakeCli('printf "%s\\n" "$*"'), process.cwd()), REQ);
  const text = events.filter((e) => e.type === "token").map((e) => e.text).join("").trim();
  assert.equal(text, "exec --json --model m --preset native-basic -- hello");
  assert.ok(!text.includes("--agent"), "must not pass the invalid --agent option");
});

test("real MSP JSONL: text delta and terminal final text are not duplicated", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const cli = fakeCli(
    `echo '{"payload_type":"run.output.delta","payload":{"kind":"run_output_delta","text":"Hel"}}'\n` +
    `echo '{"payload_type":"run.output.delta","payload":{"kind":"run_output_delta","text":"lo"}}'\n` +
    `echo '{"payload_type":"run.terminal.completed","payload":{"kind":"run_terminal","terminal":"completed","text":"Hello"}}'`
  );
  const events = await collect(new OpenProcess(cli, process.cwd()), REQ);
  assert.equal(events.filter((e) => e.type === "token").map((e) => e.text).join(""), "Hello");
  assert.equal(events.filter((e) => e.type === "error").length, 0);
});

test("real MSP JSONL: terminal text is used when no deltas were streamed", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const cli = fakeCli(
    `echo '{"payload_type":"run.terminal.completed","payload":{"kind":"run_terminal","terminal":"completed","text":"final answer"}}'`
  );
  const events = await collect(new OpenProcess(cli, process.cwd()), REQ);
  assert.equal(events.filter((e) => e.type === "token").map((e) => e.text).join(""), "final answer");
});

test("real MSP JSONL: failed terminal surfaces an error and tool results render", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const cli = fakeCli(
    `echo '{"payload_type":"tool.result","payload":{"kind":"tool_result","call_id":"t1","correlation_facts":{"tool_name":"read_file","outcome":"completed"},"event":{"text":"contents"}}}'\n` +
    `echo '{"payload_type":"run.terminal.failed","payload":{"kind":"run_terminal","terminal":"failed","reason":"bad model"}}'`
  );
  const events = await collect(new OpenProcess(cli, process.cwd()), REQ);
  assert.equal(events.filter((e) => e.type === "toolCall")[0].tool.name, "read_file");
  assert.deepEqual(events.filter((e) => e.type === "error").map((e) => e.message), ["bad model"]);
});

test("real MSP JSONL: task lifecycle tool deltas accumulate into one tool result", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const cli = fakeCli(
    `echo '{"payload_type":"task.lifecycle.proposed","payload":{"task_id":"t2","task_kind":"tool.shell"}}'\n` +
    `echo '{"payload_type":"task.lifecycle.tool_delta","payload":{"task_id":"t2","chunk":"out"}}'\n` +
    `echo '{"payload_type":"task.lifecycle.tool_delta","payload":{"task_id":"t2","chunk":"put"}}'\n` +
    `echo '{"payload_type":"task.lifecycle.completed","payload":{"task_id":"t2"}}'`
  );
  const events = await collect(new OpenProcess(cli, process.cwd()), REQ);
  const tools = events.filter((e) => e.type === "toolCall");
  assert.equal(tools.length, 1);
  assert.equal(tools[0].tool.name, "shell");
  assert.equal(tools[0].tool.output, "output");
  assert.equal(tools[0].tool.status, "done");
});

test("missing binary: demo stream is complete, untruncated, and ends cleanly", async () => {
  const events = await collect(new OpenProcess("/nonexistent/open", process.cwd()), REQ);
  const text = events.filter((e) => e.type === "token").map((e) => e.text).join("");
  assert.ok(text.startsWith("Demo mode"), "demo text must start intact, got: " + JSON.stringify(text.slice(0, 40)));
  assert.ok(text.includes("canned response"), "demo text must not drop chunks: " + JSON.stringify(text.slice(0, 80)));
  assert.ok(text.includes("live stream"), "demo text must run to the end");
  assert.equal(events.filter((e) => e.type === "error").length, 0, "spawn failure must not surface an error mid-demo");
  assert.equal(events.filter((e) => e.type === "done").length, 1, "exactly one done event");
  assert.equal(events.at(-1).type, "done");
  assert.equal(events.filter((e) => e.type === "toolCall").length, 1);
});

test("plain-text CLI output streams as tokens", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const events = await collect(new OpenProcess(fakeCli('echo "line one"\necho "line two"'), process.cwd()), REQ);
  const text = events.filter((e) => e.type === "token").map((e) => e.text).join("");
  assert.equal(text, "line one\nline two\n");
  assert.equal(events.at(-1).type, "done");
});

test("JSON-lines CLI output maps tool events", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const cli = fakeCli(
    `echo '{"type":"token","text":"A"}'\n` +
    `echo '{"type":"tool","tool":{"id":"t1","name":"read_file","status":"done"}}'`
  );
  const events = await collect(new OpenProcess(cli, process.cwd()), REQ);
  assert.deepEqual(events.map((e) => e.type), ["token", "toolCall", "done"]);
  assert.equal(events[1].tool.name, "read_file");
});

test("stop() terminates a hanging CLI promptly", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const proc = new OpenProcess(fakeCli("sleep 30"), process.cwd());
  const done = new Promise((res) => proc.on("event", (e) => e.type === "done" && res()));
  const t0 = Date.now();
  proc.run(REQ);
  setTimeout(() => proc.stop(), 120);
  await done;
  assert.ok(Date.now() - t0 < 1500, "stop must complete well before the CLI would exit");
});

test("stop() on an idle process emits nothing", () => {
  const proc = new OpenProcess("open", process.cwd());
  const events = [];
  proc.on("event", (e) => events.push(e));
  proc.stop();
  assert.deepEqual(events, []);
  assert.equal(proc.running, false);
});

test("non-zero exit surfaces stderr as an error, then done", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const events = await collect(new OpenProcess(fakeCli('echo "boom" >&2\nexit 2'), process.cwd()), REQ);
  assert.deepEqual(events.filter((e) => e.type === "error").map((e) => e.message.trim()), ["boom"]);
  assert.equal(events.at(-1).type, "done");
});

test("a JSON done event does not leak as text and is not emitted twice", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const cli = fakeCli(
    `echo '{"type":"token","text":"hi"}'\n` +
    `echo '{"type":"done"}'\n` +
    `sleep 0.15`
  );
  const proc = new OpenProcess(cli, process.cwd());
  const events = await collect(proc, REQ);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(events.filter((e) => e.type === "token").map((e) => e.text).join(""), "hi");
  assert.equal(events.filter((e) => e.type === "done").length, 1);
});

test("macOS /usr/bin/open usage error falls back to demo instead of surfacing an error", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const cli = fakeCli('echo "open: unrecognized option --json" >&2\necho "Usage: open [-e] [-t]" >&2\nexit 1');
  const events = await collect(new OpenProcess(cli, process.cwd()), REQ);
  const text = events.filter((e) => e.type === "token").map((e) => e.text).join("");
  assert.ok(text.startsWith("Demo mode"), "must fall back to demo, got: " + JSON.stringify(text.slice(0, 80)));
  assert.equal(events.filter((e) => e.type === "error").length, 0);
});

test("cliAvailable rejects macOS /usr/bin/open", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const systemOpen = fakeCli('echo "Usage: open [-e] [-t]" >&2\nexit 1');
  assert.equal(await cliAvailable(systemOpen), false);
});

test("cliAvailable accepts a real CLI", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  assert.equal(await cliAvailable(fakeCli('echo "open 1.0.0"')), true);
});

test("re-running the same instance cancels the previous run", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const cli = fakeCli('case "$*" in *second*) echo "second";; *) echo "old"; sleep 30;; esac');
  const proc = new OpenProcess(cli, process.cwd());
  const events = [];
  proc.on("event", (e) => events.push(e));
  proc.run(REQ);
  await new Promise((r) => setTimeout(r, 200));
  const before = events.length;
  proc.run({ ...REQ, prompt: "second" });
  await new Promise((r) => setTimeout(r, 300));
  proc.stop();
  const fromSecond = events.slice(before);
  assert.ok(!fromSecond.some((e) => e.type === "token" && e.text.includes("old")), "stale output must be ignored");
  assert.equal(events.filter((e) => e.type === "done").length, 1, "only the current run may end the stream");
});
