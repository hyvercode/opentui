// Terminal session tests. Run: npm test
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { Terminal } = require("../out/terminal");
const { createServer } = require("../out/server");

const posixOnly = process.platform === "win32";

function waitFor(ws, predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting for terminal message")), timeoutMs);
    const on = (raw) => {
      const msg = JSON.parse(raw);
      if (!predicate(msg)) return;
      clearTimeout(t);
      ws.off("message", on);
      resolve(msg);
    };
    ws.on("message", on);
  });
}

test("runs commands in a real PTY and streams output", { skip: posixOnly }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-term-"));
  fs.mkdirSync(path.join(root, "sub"));
  const term = new Terminal({ cwd: root, shell: "/bin/sh", cols: 90, rows: 30 });

  let out = "";
  term.on("data", (d) => { out += d; });
  const exited = new Promise((resolve) => term.on("exit", resolve));

  term.start();
  term.write("echo hello\r");
  term.write("cd sub\r");
  term.write("pwd\r");
  term.resize(100, 40);

  await new Promise((r) => setTimeout(r, 500));
  term.kill();
  await exited;

  assert.match(out, /hello/);
  assert.match(out, /sub/);
  assert.ok(fs.existsSync(path.join(root, "sub")));
});

test("write() is ignored after kill()", { skip: posixOnly }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-term-"));
  const term = new Terminal({ cwd: root, shell: "/bin/sh" });
  let out = "";
  term.on("data", (d) => { out += d; });
  const exited = new Promise((resolve) => term.on("exit", resolve));
  term.start();
  term.kill();
  term.write("echo should-not-run\r");
  await exited;
  assert.doesNotMatch(out, /should-not-run/);
});

test("terminal over WebSocket: start → resize → input → streamed output → kill", { skip: posixOnly }, async () => {
  process.env.OPENTUI_SHELL = "/bin/sh";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-termws-"));
  const { server } = createServer({ cli: "open", uiRoot: path.join(__dirname, "..", "public") });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await new Promise((r) => ws.on("open", r));

  ws.send(JSON.stringify({ type: "openWorkspace", dir: root }));
  await waitFor(ws, (m) => m.type === "workspaceOpened");

  ws.send(JSON.stringify({ type: "terminalStart", terminalId: "t1", cols: 92, rows: 28 }));
  const started = await waitFor(ws, (m) => m.type === "terminalStarted" && m.terminalId === "t1");
  assert.equal(started.cwd, root);
  assert.equal(started.shell, "/bin/sh");

  ws.send(JSON.stringify({ type: "terminalResize", terminalId: "t1", cols: 100, rows: 32 }));

  const output = waitFor(ws, (m) => m.type === "terminalData" && m.terminalId === "t1" && m.data.includes("hi-there"));
  ws.send(JSON.stringify({ type: "terminalInput", terminalId: "t1", data: "echo hi-there\r" }));
  await output;

  const exited = waitFor(ws, (m) => m.type === "terminalExit" && m.terminalId === "t1");
  ws.send(JSON.stringify({ type: "terminalKill", terminalId: "t1" }));
  await exited;

  ws.close();
  await new Promise((r) => server.close(r));
});

test("terminal over WebSocket: two tabs own independent PTYs", { skip: posixOnly }, async () => {
  process.env.OPENTUI_SHELL = "/bin/sh";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-termws2-"));
  const { server } = createServer({ cli: "open", uiRoot: path.join(__dirname, "..", "public") });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await new Promise((r) => ws.on("open", r));

  ws.send(JSON.stringify({ type: "openWorkspace", dir: root }));
  await waitFor(ws, (m) => m.type === "workspaceOpened");

  const started1 = waitFor(ws, (m) => m.type === "terminalStarted" && m.terminalId === "t1");
  const started2 = waitFor(ws, (m) => m.type === "terminalStarted" && m.terminalId === "t2");
  ws.send(JSON.stringify({ type: "terminalStart", terminalId: "t1", cols: 80, rows: 24 }));
  ws.send(JSON.stringify({ type: "terminalStart", terminalId: "t2", cols: 80, rows: 24 }));
  await Promise.all([started1, started2]);

  const one = waitFor(ws, (m) => m.type === "terminalData" && m.terminalId === "t1" && m.data.includes("one"));
  const two = waitFor(ws, (m) => m.type === "terminalData" && m.terminalId === "t2" && m.data.includes("two"));
  ws.send(JSON.stringify({ type: "terminalInput", terminalId: "t1", data: "echo one\r" }));
  ws.send(JSON.stringify({ type: "terminalInput", terminalId: "t2", data: "echo two\r" }));
  await Promise.all([one, two]);

  const exits = [];
  exits.push(waitFor(ws, (m) => m.type === "terminalExit" && m.terminalId === "t1"));
  exits.push(waitFor(ws, (m) => m.type === "terminalExit" && m.terminalId === "t2"));
  ws.send(JSON.stringify({ type: "terminalKill", terminalId: "t1" }));
  ws.send(JSON.stringify({ type: "terminalKill", terminalId: "t2" }));
  await Promise.all(exits);

  ws.close();
  await new Promise((r) => server.close(r));
});
