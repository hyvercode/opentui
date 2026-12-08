"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");

process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-agent-models-cache-"));

const { registerAdapter } = require("../out/agents/registry");
const { createServer } = require("../out/server");

function waitFor(ws, type) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting " + type)), 15000);
    const on = (raw) => {
      const m = JSON.parse(raw);
      if (m.type !== type) return;
      clearTimeout(t); ws.off("message", on); resolve(m);
    };
    ws.on("message", on);
  });
}

test("agentsUpdated advertises models discovered from a provider CLI", async () => {
  registerAdapter({
    id: "fake-models", label: "Fake Models", defaultBin: "fake-models", installHint: "n/a",
    capabilities: { streamText: true, toolEvents: false, diffEvents: false, dynamicModels: true,
      modelFlag: true, presets: false, resume: false, images: false, stdinPrompt: true, interactiveOnly: false },
    detect: async () => ({ available: true, version: "1" }),
    listModels: async () => ["fake-a", "fake-b"],
    buildRun: () => ({ bin: "fake-models", args: [] }),
    parseLine: () => null,
  });

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-agent-models-"));
  const { server } = createServer({ cwd: root, uiRoot: path.join(__dirname, "..", "public") });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  try {
    await new Promise(r => ws.on("open", r));
    const updated = waitFor(ws, "agentsUpdated");
    ws.send(JSON.stringify({ type: "ready" }));
    const fake = (await updated).agents.find(a => a.id === "fake-models");
    assert.deepEqual(fake.models, ["fake-a", "fake-b"]);
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
  }
});
