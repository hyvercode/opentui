// Adapter layer: registry, detection, Open parser, transport and session migration.
// Run: npm test
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Keep tests out of the real ~/.opentui cache before importing modules that read it.
process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-agents-"));

const { sessionStore } = require("../out/sessionStore");
const { agentIds, DEFAULT_AGENT, getAdapter, isKnownAgent, listAdapters, registerAdapter } = require("../out/agents/registry");
const { parseOpenLine, openAdapter, OPEN_MODELS } = require("../out/agents/adapters/open");
const { isSystemOpenerOutput, probeBinary, resolveBin } = require("../out/agents/detect");
const { AgentProcess } = require("../out/agents/transport");
const { cliOptions } = require("../out/server");

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), "opentui-agents-test-")); }

function state() { return { sawText: false, tools: new Map(), outputs: new Map() }; }

test("registry exposes open as the default and rejects unknown ids", () => {
  assert.equal(DEFAULT_AGENT, "open");
  assert.ok(isKnownAgent("open"));
  assert.equal(getAdapter(undefined).id, "open");
  assert.equal(getAdapter("open").id, "open");
  assert.equal(getAdapter("nope"), undefined);
  assert.ok(agentIds().includes("open"));
  assert.ok(listAdapters().every(a => a.id && a.capabilities));
});

test("registerAdapter replaces an existing adapter without duplicating the picker entry", () => {
  const fake = {
    id: "fake", label: "Fake", defaultBin: "fake", installHint: "n/a",
    capabilities: { streamText: true, toolEvents: false, diffEvents: false, dynamicModels: false,
      modelFlag: false, presets: false, resume: false, images: false, stdinPrompt: false, interactiveOnly: false },
    detect: async () => ({ available: true }), listModels: async () => [], buildRun: () => ({ bin: "fake", args: [] }),
    parseLine: () => null,
  };
  registerAdapter(fake);
  registerAdapter({ ...fake, label: "Fake v2" });
  assert.equal(getAdapter("fake").label, "Fake v2");
  assert.equal(agentIds().filter(id => id === "fake").length, 1);
});

test("Open adapter builds headless exec args without shell interpolation", () => {
  const plan = openAdapter.buildRun({ prompt: "fix \"quoted\" $(x)", model: "m", preset: "p", context: [] });
  assert.equal(plan.bin, "open");
  assert.deepEqual(plan.args, ["exec", "--json", "--model", "m", "--preset", "p", "--", "fix \"quoted\" $(x)"]);
  const bare = openAdapter.buildRun({ prompt: "hi", model: "", preset: "", context: [] });
  assert.deepEqual(bare.args, ["exec", "--json", "--", "hi"]);
});

test("Open parser understands legacy events and MSP deltas/tool results", () => {
  assert.deepEqual(parseOpenLine('{"type":"token","text":"hi"}', state()), [{ type: "token", text: "hi" }]);
  assert.deepEqual(parseOpenLine('{"type":"error","message":"boom"}', state()), [{ type: "error", message: "boom" }]);
  assert.deepEqual(parseOpenLine('{"type":"done"}', state()), [{ type: "done" }]);
  assert.equal(parseOpenLine("plain text", state()), null);

  const st = state();
  assert.deepEqual(parseOpenLine(JSON.stringify({ payload_type: "run.output.delta", payload: { text: "hello" } }), st),
    [{ type: "token", text: "hello" }]);
  const tool = parseOpenLine(JSON.stringify({
    payload_type: "tool.result",
    payload: { tool_call_id: "c1", tool_name: "read_file", text: "contents" },
  }), st);
  assert.equal(tool[0].type, "toolCall");
  assert.equal(tool[0].tool.name, "read_file");
  assert.equal(tool[0].tool.output, "contents");
});

test("session migration defaults old sessions to open and preserves explicit agents", async () => {
  const root = tmpRoot();
  fs.mkdirSync(sessionStore.dir(root), { recursive: true });
  fs.writeFileSync(sessionStore.file(root), JSON.stringify([
    { id: "old", title: "Old", model: "", messages: [], updatedAt: 1 },
    { id: "new", title: "New", model: "", agent: "opencode", messages: [], updatedAt: 2 },
  ]));
  const loaded = await sessionStore.load(root);
  assert.equal(loaded[0].agent, "open");
  assert.equal(loaded[1].agent, "opencode");
});

test("cliOptions reads --agent/--cli/--model/--cwd with env fallbacks", () => {
  const saved = { ...process.env };
  try {
    delete process.env.OPENTUI_AGENT;
    delete process.env.OPEN_CLI_PATH;
    delete process.env.OPEN_MODEL;
    assert.deepEqual(cliOptions([]), { agent: "open", cli: null, model: "", cwd: null });

    const opts = cliOptions(["--agent", "opencode", "--cli", "/tmp/x", "--model", "m", "--cwd", "."]);
    assert.equal(opts.agent, "opencode");
    assert.equal(opts.cli, "/tmp/x");
    assert.equal(opts.model, "m");
    assert.equal(opts.cwd, path.resolve("."));

    process.env.OPENTUI_AGENT = "claude";
    process.env.OPEN_CLI_PATH = "/tmp/env-cli";
    process.env.OPEN_MODEL = "open-sonnet"; // legacy → cleared
    assert.deepEqual(cliOptions([]), { agent: "claude", cli: "/tmp/env-cli", model: "", cwd: null });
  } finally {
    for (const key of ["OPENTUI_AGENT", "OPEN_CLI_PATH", "OPEN_MODEL"]) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
});

test("detect: resolveBin keeps explicit paths and isSystemOpenerOutput flags macOS open", async () => {
  assert.equal(resolveBin("/tmp/custom"), "/tmp/custom");
  assert.equal(resolveBin("definitely-not-a-real-agent-xyz"), "definitely-not-a-real-agent-xyz");
  assert.equal(isSystemOpenerOutput("Usage: open [-e] file"), true);
  assert.equal(isSystemOpenerOutput("open 1.2.3"), false);

  const dir = tmpRoot();
  const bin = path.join(dir, "fake-version.sh");
  fs.writeFileSync(bin, "#!/bin/sh\necho fake 9.9.9\n");
  fs.chmodSync(bin, 0o755);
  const probe = await probeBinary(bin);
  assert.equal(probe.available, true);
  assert.ok(probe.version.includes("9.9.9"));
  const missing = await probeBinary(path.join(dir, "nope"));
  assert.equal(missing.available, false);
});

test("transport spawns, parses lines and always ends with done", async () => {
  const adapter = {
    id: "fake", label: "Fake", defaultBin: "fake", installHint: "install fake",
    capabilities: { streamText: true, toolEvents: false, diffEvents: false, dynamicModels: false,
      modelFlag: false, presets: false, resume: false, images: false, stdinPrompt: false, interactiveOnly: false },
    detect: async () => ({ available: true }), listModels: async () => [],
    buildRun: () => ({ bin: "/bin/sh", args: ["-c", "echo '{\"type\":\"token\",\"text\":\"hi\"}'; echo '{\"type\":\"done\"}'"] }),
    parseLine: (line, st) => {
      if (!line.startsWith("{")) return null;
      const m = JSON.parse(line);
      if (m.type === "token") return [{ type: "token", text: m.text }];
      if (m.type === "done") return [{ type: "done" }];
      return [];
    },
  };
  const proc = new AgentProcess({ adapter, bin: "unused", cwd: tmpRoot(), demoFallback: false });
  const events = [];
  const done = new Promise((resolve) => {
    proc.on("event", (e) => { events.push(e); if (e.type === "done") resolve(); });
  });
  proc.run({ prompt: "x", model: "", preset: "", context: [] });
  await done;
  assert.equal(events.filter(e => e.type === "token").map(e => e.text).join(""), "hi");
  assert.equal(events.at(-1).type, "done");
});

test("transport reports an actionable error when the binary is missing", async () => {
  const adapter = {
    id: "missing", label: "Missing", defaultBin: "nope-binary", installHint: "run: install missing",
    capabilities: { streamText: false, toolEvents: false, diffEvents: false, dynamicModels: false,
      modelFlag: false, presets: false, resume: false, images: false, stdinPrompt: false, interactiveOnly: false },
    detect: async () => ({ available: false }), listModels: async () => [],
    buildRun: () => ({ bin: "nope-binary-xyz", args: [] }), parseLine: () => null,
  };
  const proc = new AgentProcess({ adapter, bin: "nope-binary-xyz", cwd: tmpRoot(), demoFallback: false });
  const events = [];
  await new Promise((resolve) => {
    proc.on("event", (e) => { events.push(e); if (e.type === "done") resolve(); });
    proc.run({ prompt: "x", model: "", preset: "", context: [] });
  });
  const error = events.find(e => e.type === "error");
  assert.ok(error, "expected an error event");
  assert.match(error.message, /not available/);
  assert.match(error.message, /run: install missing/);
});

test("Open adapter advertises the model catalogue", async () => {
  assert.deepEqual(await openAdapter.listModels(), OPEN_MODELS.filter(Boolean));
});
