"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-transport-edge-"));

const { AgentProcess } = require("../out/agents/transport");

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), "opentui-transport-edge-test-")); }

function baseAdapter(overrides = {}) {
  return {
    id: "edge", label: "Edge", defaultBin: "edge", installHint: "install edge", demoFallback: false,
    capabilities: { streamText: true, toolEvents: false, diffEvents: false, dynamicModels: false, modelFlag: false, presets: false, resume: false, images: false, stdinPrompt: false, interactiveOnly: false },
    detect: async () => ({ available: true }), listModels: async () => [],
    parseLine: (line) => {
      if (!line.startsWith("{")) return null;
      try {
        const obj = JSON.parse(line);
        if (obj.type === "token") return [{ type: "token", text: obj.text }];
        if (obj.type === "error") return [{ type: "error", message: obj.message }];
        if (obj.type === "done") return [{ type: "done" }];
      } catch { /* ignore */ }
      return null;
    },
    ...overrides,
  };
}

async function runAndCollect(proc) {
  const events = [];
  return await new Promise((resolve) => {
    proc.on("event", (e) => { events.push(e); if (e.type === "done") resolve(events); });
    proc.run({ prompt: "x", model: "", preset: "", context: [] });
  });
}

test("handles CRLF and split JSON across stdout chunks", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const dir = tmpRoot();
  const script = path.join(dir, "split.js");
  fs.writeFileSync(script, [
    "process.stdout.write('{\"type\":\"tok');",
    "setTimeout(() => {",
    "  process.stdout.write('en\",\"text\":\"hi\"}\\r\\n');",
    "  process.stdout.write('{\"type\":\"done\"}\\r\\n');",
    "}, 30);",
  ].join("\n"));
  const adapter = baseAdapter({ buildRun: () => ({ bin: process.execPath, args: [script] }) });
  const proc = new AgentProcess({ adapter, bin: "node", cwd: dir, demoFallback: false });
  const events = await runAndCollect(proc);
  assert.equal(events.filter(e => e.type === "token").map(e => e.text).join(""), "hi");
  assert.equal(events.filter(e => e.type === "done").length, 1);
});

test("plain non-JSON output streams as tokens and ends with done", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const adapter = baseAdapter({
    buildRun: () => ({ bin: "/bin/sh", args: ["-c", "printf 'hello\\nworld\\n'"] }),
    parseLine: () => null,
  });
  const proc = new AgentProcess({ adapter, bin: "x", cwd: tmpRoot(), demoFallback: false });
  const events = await runAndCollect(proc);
  assert.equal(events.filter(e => e.type === "token").map(e => e.text).join(""), "hello\nworld\n");
  assert.equal(events.at(-1).type, "done");
});

test("UTF-8 text is preserved", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const text = "こんにちは 🌍 — مرحبا";
  const payload = JSON.stringify({ type: "token", text });
  const adapter = baseAdapter({
    buildRun: () => ({ bin: "/bin/sh", args: ["-c", `printf '%s\\n' '${payload.replace(/'/g, "'\\''")}'`] }),
  });
  const proc = new AgentProcess({ adapter, bin: "x", cwd: tmpRoot(), demoFallback: false });
  const events = await runAndCollect(proc);
  assert.equal(events.filter(e => e.type === "token").map(e => e.text).join(""), text);
});

test("stderr on non-zero exit is surfaced as error (trimmed) then done", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const adapter = baseAdapter({ buildRun: () => ({ bin: "/bin/sh", args: ["-c", "echo 'rate limit' >&2; exit 2"] }) });
  const proc = new AgentProcess({ adapter, bin: "x", cwd: tmpRoot(), demoFallback: false });
  const events = await runAndCollect(proc);
  const err = events.find(e => e.type === "error");
  assert.ok(err);
  assert.match(err.message, /rate limit/);
  assert.equal(events.at(-1).type, "done");
});

test("plain-text output keeps indentation and blank lines verbatim", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const adapter = baseAdapter({
    buildRun: () => ({ bin: "/bin/sh", args: ["-c", "printf '  indented\\n\\nline\\n'"] }),
    parseLine: () => null,
  });
  const proc = new AgentProcess({ adapter, bin: "x", cwd: tmpRoot(), demoFallback: false });
  const events = await runAndCollect(proc);
  assert.equal(events.filter(e => e.type === "token").map(e => e.text).join(""), "  indented\n\nline\n");
  assert.equal(events.at(-1).type, "done");
});

test("indented JSON still parses and leading text keeps its spacing", async (t) => {
  if (process.platform === "win32") return t.skip("sh fake CLI");
  const adapter = baseAdapter({
    buildRun: () => ({ bin: "/bin/sh", args: ["-c", "printf '  plain\\n  {\"type\":\"token\",\"text\":\"hi\"}  \\n'"] }),
  });
  const proc = new AgentProcess({ adapter, bin: "x", cwd: tmpRoot(), demoFallback: false });
  const events = await runAndCollect(proc);
  assert.equal(events.filter(e => e.type === "token").map(e => e.text).join(""), "  plain\nhi");
  assert.equal(events.at(-1).type, "done");
});
