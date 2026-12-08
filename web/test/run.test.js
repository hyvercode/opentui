// Run-project protocol: detectRun → runConfig over the real WebSocket host.
// NOTE: host `state` is module-scoped, so the no-workspace case must run first.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { createServer } = require("../out/server");

// Keep test runs out of the real ~/.opentui app cache.
process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-appcache-run-"));

function once(ws, type, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting " + type)), timeoutMs);
    const on = (raw) => {
      const m = JSON.parse(raw);
      if (m.type === type) { clearTimeout(t); ws.off("message", on); resolve(m); }
    };
    ws.on("message", on);
  });
}

async function boot(cwd) {
  const { server } = createServer({ cli: "open", cwd, port: 0, uiRoot: path.join(__dirname, "..", "public") });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await new Promise(r => ws.on("open", r));
  return { server, ws };
}

test("detectRun without a workspace reports a reason", async () => {
  const { server, ws } = await boot(null);
  try {
    // No `ready`/`openWorkspace` yet: the host must still answer, with no config.
    ws.send(JSON.stringify({ type: "detectRun", id: 7 }));
    const reply = await once(ws, "runConfig");
    assert.equal(reply.id, 7);
    assert.equal(reply.config, null);
    assert.match(reply.reason, /Open a workspace/);
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
  }
});

test("detectRun replies with a runConfig for a Vite workspace", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-runws-"));
  fs.writeFileSync(path.join(root, "package.json"),
    JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "1" } }));
  fs.writeFileSync(path.join(root, "README.md"), "# demo");
  const { server, ws } = await boot(null);
  try {
    ws.send(JSON.stringify({ type: "openWorkspace", dir: root }));
    await once(ws, "workspaceOpened");

    ws.send(JSON.stringify({ type: "detectRun", id: 1 }));
    const reply = await once(ws, "runConfig");
    assert.equal(reply.id, 1);
    assert.equal(reply.config.command, "npm run dev");
    assert.equal(reply.config.framework, "Vite");
    assert.equal(reply.config.url, "http://localhost:5173");

    // A second detection (new id) is answered independently.
    ws.send(JSON.stringify({ type: "detectRun", id: 2 }));
    const second = await once(ws, "runConfig");
    assert.equal(second.id, 2);
    assert.equal(second.config.framework, "Vite");
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
  }
});
