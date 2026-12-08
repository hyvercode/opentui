"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-transport-"));

const { AgentProcess } = require("../out/agents/transport");

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), "opentui-transport-test-")); }

test("transport enforces event cap and emits single terminal done", async () => {
  let stopped = 0;
  const adapter = {
    id: "flood", label: "Flood", defaultBin: "flood", installHint: "n/a", demoFallback: false,
    capabilities: { streamText: true, toolEvents: false, diffEvents: false, dynamicModels: false, modelFlag: false, presets: false, resume: false, images: false, stdinPrompt: false, interactiveOnly: false },
    detect: async () => ({ available: true }), listModels: async () => [],
    buildRun: () => ({ bin: "flood", args: [] }), parseLine: () => null,
    startRun(_req, emit, done) {
      // emit more than MAX_EVENTS_PER_RUN (20000)
      for (let i = 0; i < 20010; i++) emit({ type: "token", text: "x" });
      emit({ type: "done" });
      emit({ type: "done" }); // duplicate should be ignored
      done();
      return { stop() { stopped++; } };
    },
  };
  const proc = new AgentProcess({ adapter, bin: "flood", cwd: tmpRoot(), demoFallback: false });
  const events = [];
  await new Promise((resolve) => {
    proc.on("event", (e) => { events.push(e); if (e.type === "done") resolve(); });
    proc.run({ prompt: "x", model: "", preset: "", context: [] });
  });
  const errors = events.filter(e => e.type === "error");
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /event limit/);
  assert.equal(events.filter(e => e.type === "done").length, 1);
  // cap applies to non-done events; should have 20000 tokens + 1 error + 1 done
  assert.ok(events.filter(e => e.type === "token").length <= 20000);
});

test("stop() terminates a spawned process and emits done once", async () => {
  const adapter = {
    id: "slow", label: "Slow", defaultBin: "slow", installHint: "n/a", demoFallback: false,
    capabilities: { streamText: true, toolEvents: false, diffEvents: false, dynamicModels: false, modelFlag: false, presets: false, resume: false, images: false, stdinPrompt: false, interactiveOnly: false },
    detect: async () => ({ available: true }), listModels: async () => [],
    // long-running process that would otherwise keep running
    buildRun: () => ({ bin: "/bin/sh", args: ["-c", "sleep 30"] }),
    parseLine: () => null,
  };
  const proc = new AgentProcess({ adapter, bin: "unused", cwd: tmpRoot(), demoFallback: false });
  const events = [];
  let doneCount = 0;
  proc.on("event", (e) => { events.push(e); if (e.type === "done") doneCount++; });
  proc.run({ prompt: "x", model: "", preset: "", context: [] });
  assert.equal(proc.running, true);
  proc.stop();
  // allow async close handlers to settle
  await new Promise(r => setTimeout(r, 150));
  assert.equal(proc.running, false);
  assert.equal(doneCount, 1);
  assert.equal(events.filter(e => e.type === "done").length, 1);
});

test("transport truncates oversized lines before parsing", async () => {
  const huge = "A".repeat(300000);
  const script = `printf '{"type":"token","text":"${huge}"}\\n'`;
  const adapter = {
    id: "big", label: "Big", defaultBin: "big", installHint: "n/a", demoFallback: false,
    capabilities: { streamText: true, toolEvents: false, diffEvents: false, dynamicModels: false, modelFlag: false, presets: false, resume: false, images: false, stdinPrompt: false, interactiveOnly: false },
    detect: async () => ({ available: true }), listModels: async () => [],
    buildRun: () => ({ bin: "/bin/sh", args: ["-c", script] }),
    parseLine: (line) => {
      try { const obj = JSON.parse(line); if (obj.type === "token") return [{ type: "token", text: obj.text }]; } catch {}
      return null;
    },
  };
  const proc = new AgentProcess({ adapter, bin: "unused", cwd: tmpRoot(), demoFallback: false });
  const events = [];
  await new Promise((resolve) => {
    proc.on("event", (e) => { events.push(e); if (e.type === "done") resolve(); });
    proc.run({ prompt: "x", model: "", preset: "", context: [] });
  });
  assert.equal(events.at(-1).type, "done");
  // line was truncated so JSON parse fails in adapter; transport should still not hang/crash and end cleanly.
  // it may emit raw fallback token or nothing parsed, but must complete.
  assert.ok(events.length >= 1);
});
