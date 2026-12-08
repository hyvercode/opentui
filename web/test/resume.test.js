// E2E: an interrupted run (Stop) is flagged in the session state and persisted to
// the workspace memory; resumeSession restarts the work as a continuation prompt.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { createServer } = require("../out/server");

// Keep test runs out of the real ~/.opentui app cache.
process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-appcache-"));

function fakeCli(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-cli-"));
  const file = path.join(dir, "fake-open.sh");
  fs.writeFileSync(file, "#!/bin/sh\n" + body + "\n");
  fs.chmodSync(file, 0o755);
  return file;
}

function once(ws, type, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { ws.off("message", on); reject(new Error("timeout waiting " + type)); }, timeoutMs);
    const on = (raw) => {
      const m = JSON.parse(raw);
      if (m.type === type) { clearTimeout(t); ws.off("message", on); resolve(m); }
    };
    ws.on("message", on);
  });
}

test("stop mid-stream → interrupted flag → resume sends handoff", async () => {
  if (process.platform === "win32") return;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-resume-"));
  // The fake CLI hangs on the first run (so we can interrupt it) and, when the
  // prompt contains the resume handoff, echoes what it received.
  const cli = fakeCli(`
    case "$*" in
      *"interrupted before it could finish"*) echo "resumed:"; printf '%s' "$*" | grep -q "Transcript so far" && echo " has transcript" ;;
      *) echo "working…"; sleep 30 ;;
    esac
  `);
  const created = createServer({ cli, uiRoot: path.join(__dirname, "..", "public") });
  const { server } = created;
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  try {
    await new Promise((resolve, reject) => {
      ws.on("open", resolve);
      ws.on("error", reject);
    });

    ws.send(JSON.stringify({ type: "openWorkspace", dir: root }));
    await once(ws, "workspaceOpened");
    ws.send(JSON.stringify({ type: "newSession" }));
    const sid = (await once(ws, "sessionCreated")).session.id;

    // Per-session config: persona + skills + instructions + model.
    ws.send(JSON.stringify({
      type: "configureSession", sessionId: sid,
      config: { persona: "Debugger", instructions: "be terse", skills: ["debugging"], avatar: "🦊" },
      model: "open-spark-1.3",
    }));
    await once(ws, "sessionConfigured");

    // Start the long run and stop it once it has produced output.
    const firstToken = once(ws, "token");
    ws.send(JSON.stringify({ type: "send", text: "do the thing", model: "open-spark-1.3", preset: "", sessionId: sid }));
    await firstToken;
    ws.send(JSON.stringify({ type: "stop", sessionId: sid }));
    await once(ws, "streamEnd");

    // The stop must be recorded as an interrupted turn with its partial output.
    ws.send(JSON.stringify({ type: "getSession", sessionId: sid }));
    const state = (await once(ws, "sessionState")).session;
    assert.equal(state.config.persona, "Debugger");
    assert.deepEqual(state.config.skills, ["debugging"]);
    assert.equal(state.config.avatar, "🦊");
    const dead = state.messages.find(m => m.role === "assistant");
    assert.equal(dead.interrupted, true, "stop must flag the turn as interrupted");
    assert.ok(dead.text.length > 0, "partial output must be preserved for the handoff");

    // Memory file: written asynchronously, so allow a moment for the queued save.
    let onDisk = null;
    for (let i = 0; i < 30 && !onDisk; i++) {
      try {
        const arr = JSON.parse(fs.readFileSync(path.join(root, ".opentui", "sessions.json"), "utf8"));
        onDisk = arr.find(s => s.id === sid && s.messages.some(m => m.interrupted)) ?? null;
      } catch { /* not flushed yet */ }
      if (!onDisk) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(onDisk, "interrupted turn must reach the workspace memory file");
    assert.equal(onDisk.config.persona, "Debugger");

    // Resume: the CLI only answers "resumed:" when the handoff prompt arrives.
    const tokens = [];
    const resumed = new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("resume produced no streamEnd")), 10000);
      const on = (raw) => {
        const m = JSON.parse(raw);
        if (m.type === "token" && m.sessionId === sid) tokens.push(m.text);
        if (m.type === "streamEnd" && m.sessionId === sid) { clearTimeout(t); ws.off("message", on); resolve(); }
      };
      ws.on("message", on);
    });
    ws.send(JSON.stringify({ type: "resumeSession", sessionId: sid }));
    await resumed;
    const text = tokens.join("");
    assert.ok(text.includes("resumed:"), "resume must send the interruption handoff, got: " + JSON.stringify(text));
    assert.ok(text.includes("has transcript"), "resume must include the partial transcript, got: " + JSON.stringify(text));
  } finally {
    // http.Server.close() waits for open sockets; terminate first so the test can exit.
    try { ws.terminate(); } catch { /* already closed */ }
    created.wss.clients.forEach(c => { try { c.terminate(); } catch { /* noop */ } });
    await new Promise(r => server.close(r));
  }
});
