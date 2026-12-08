"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");

process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-tier1-"));

const { openCodeAdapter } = require("../../out/agents/adapters/opencode");
const { claudeAdapter } = require("../../out/agents/adapters/claude");
const { codexAdapter } = require("../../out/agents/adapters/codex");
const { openAdapter } = require("../../out/agents/adapters/open");
const { getAdapter, agentIds } = require("../../out/agents/registry");

function state() { return { sawText: false, tools: new Map(), outputs: new Map() }; }
function fixture(name) {
  return fs.readFileSync(path.join(__dirname, "fixtures", name), "utf8").trim().split(/\r?\n/);
}
function replay(adapter, name) {
  const st = state();
  const events = [];
  for (const line of fixture(name)) {
    const ev = adapter.parseLine(line, st);
    if (ev) events.push(...ev);
  }
  return events;
}

test("Tier 1 adapters registered and Open unchanged", () => {
  const ids = agentIds();
  assert.ok(ids.includes("open"));
  assert.ok(ids.includes("opencode"));
  assert.ok(ids.includes("claude"));
  assert.ok(ids.includes("codex"));
  assert.equal(getAdapter("opencode").label, "OpenCode");
  assert.equal(getAdapter("open").id, "open");
  const plan = openAdapter.buildRun({ prompt: "hi", model: "", preset: "", context: [] });
  assert.deepEqual(plan.args, ["exec", "--json", "--", "hi"]);
});

test("OpenCode buildRun uses stdin and --model", () => {
  const plan = openCodeAdapter.buildRun({ prompt: "hello", model: "m1", preset: "", context: ["a.ts"] });
  assert.equal(plan.bin, "opencode");
  assert.deepEqual(plan.args, ["run", "--format", "json", "--model", "m1"]);
  assert.match(plan.stdin, /Context files: a\.ts/);
  assert.match(plan.stdin, /hello/);
});

test("OpenCode parses text fixture", () => {
  const events = replay(openCodeAdapter, "opencode-run.jsonl");
  const tokens = events.filter(e => e.type === "token").map(e => e.text).join("");
  assert.ok(tokens.length > 0);
  assert.ok(!events.some(e => e.type === "error"));
});

test("OpenCode parses tool fixture", () => {
  const events = replay(openCodeAdapter, "opencode-tool.jsonl");
  const tools = events.filter(e => e.type === "toolCall");
  assert.ok(tools.length >= 1);
  assert.ok(tools.some(e => e.tool.name === "bash"));
  const done = tools.find(e => e.tool.status === "done");
  assert.ok(done);
  assert.match(done.tool.output || "", /TOOLOK/);
});

test("OpenCode parses error fixture", () => {
  const events = replay(openCodeAdapter, "opencode-error.jsonl");
  const errs = events.filter(e => e.type === "error");
  assert.ok(errs.length >= 1);
  assert.match(errs[0].message, /Unexpected server error/);
});

test("Claude buildRun uses stdin, stream-json and verbose", () => {
  const plan = claudeAdapter.buildRun({ prompt: "hello", model: "sonnet", preset: "", context: [] });
  assert.equal(plan.bin, "claude");
  assert.ok(plan.args.includes("-p"));
  assert.ok(plan.args.includes("stream-json"));
  assert.ok(plan.args.includes("--verbose"));
  assert.ok(plan.args.includes("--model"));
  assert.ok(plan.args.includes("sonnet"));
  assert.equal(plan.stdin, "hello");
});

test("Claude parses stream fixture error/result", () => {
  const events = replay(claudeAdapter, "claude-stream.jsonl");
  const errs = events.filter(e => e.type === "error");
  assert.ok(errs.length >= 1);
  assert.match(errs.map(e => e.message).join(" "), /model|access|issue/i);
});

test("Codex buildRun uses stdin and exec --json", () => {
  const plan = codexAdapter.buildRun({ prompt: "hello", model: "o3", preset: "", context: [] });
  assert.equal(plan.bin, "codex");
  assert.deepEqual(plan.args, ["exec", "--json", "--model", "o3"]);
  assert.equal(plan.stdin, "hello");
});

test("Codex parser handles common token/error/tool/done shapes (defensive)", () => {
  const st = state();
  const tok = codexAdapter.parseLine(JSON.stringify({ type: "token", text: "hi" }), st);
  assert.deepEqual(tok, [{ type: "token", text: "hi" }]);
  const err = codexAdapter.parseLine(JSON.stringify({ type: "error", message: "boom" }), st);
  assert.deepEqual(err, [{ type: "error", message: "boom" }]);
  const done = codexAdapter.parseLine(JSON.stringify({ type: "response.completed" }), st);
  assert.deepEqual(done, [{ type: "done" }]);
  const tool = codexAdapter.parseLine(JSON.stringify({ type: "tool_call", id: "t1", name: "bash", status: "done", output: "ok" }), st);
  assert.equal(tool[0].type, "toolCall");
  assert.equal(tool[0].tool.name, "bash");
});
