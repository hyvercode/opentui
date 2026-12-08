"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");

process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-agent-int-"));

const { AgentProcess } = require("../../out/agents/transport");
const { openAdapter } = require("../../out/agents/adapters/open");
const { openCodeAdapter } = require("../../out/agents/adapters/opencode");
const { claudeAdapter } = require("../../out/agents/adapters/claude");
const { codexAdapter } = require("../../out/agents/adapters/codex");
const { ollamaAdapter } = require("../../out/agents/adapters/ollama");
const { aiderAdapter } = require("../../out/agents/adapters/aider");
const { geminiAdapter } = require("../../out/agents/adapters/gemini");
const { agyAdapter } = require("../../out/agents/adapters/agy");

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), "opentui-agent-int-test-")); }

function writeNodeCli(dir, name, source) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "#!/usr/bin/env node\n" + source + "\n", "utf8");
  fs.chmodSync(file, 0o755);
  return file;
}

function collect(proc, req = { prompt: "hello", model: "", preset: "", context: [] }, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const events = [];
    proc.on("event", (e) => { events.push(e); if (e.type === "done") resolve(events); });
    proc.run(req);
    setTimeout(() => reject(new Error("timeout: " + JSON.stringify(events.map(e => e.type)))), timeoutMs);
  });
}

function tokenText(events) { return events.filter(e => e.type === "token").map(e => e.text).join(""); }

test("integration: Open adapter fake CLI streams via transport", async () => {
  const dir = tmpRoot();
  const cli = writeNodeCli(dir, "fake-open.js", `
const fs = require('fs');
const args = process.argv.slice(2);
if (!args.includes('exec') || !args.includes('--json')) process.exit(2);
const prompt = args[args.length - 1];
if (!/hello/.test(prompt)) process.exit(3);
console.log(JSON.stringify({type:'token', text:'hi '}));
console.log(JSON.stringify({type:'token', text:'open'}));
console.log(JSON.stringify({type:'done'}));
`);
  const proc = new AgentProcess({ adapter: openAdapter, bin: cli, cwd: dir, demoFallback: false });
  const events = await collect(proc);
  assert.equal(tokenText(events), "hi open");
  assert.equal(events.at(-1).type, "done");
});

test("integration: OpenCode fake CLI reads stdin prompt and streams JSON", async () => {
  const dir = tmpRoot();
  const cli = writeNodeCli(dir, "fake-opencode.js", `
const fs = require('fs');
const args = process.argv.slice(2);
if (!(args[0]==='run' && args.includes('--format') && args.includes('json'))) process.exit(2);
const input = fs.readFileSync(0,'utf8');
if (!input.includes('hello')) process.exit(3);
console.log(JSON.stringify({type:'text', part:{text:'hi '}}));
console.log(JSON.stringify({type:'text', part:{text:'oc'}}));
`);
  const proc = new AgentProcess({ adapter: openCodeAdapter, bin: cli, cwd: dir, demoFallback: false });
  const events = await collect(proc);
  assert.equal(tokenText(events), "hi oc");
  assert.equal(events.at(-1).type, "done");
});

test("integration: Claude fake CLI reads stdin and streams stream-json", async () => {
  const dir = tmpRoot();
  const cli = writeNodeCli(dir, "fake-claude.js", `
const fs = require('fs');
const args = process.argv.slice(2);
if (!(args.includes('-p') && args.includes('stream-json') && args.includes('--verbose'))) process.exit(2);
const input = fs.readFileSync(0,'utf8');
if (!input.includes('hello')) process.exit(3);
console.log(JSON.stringify({type:'assistant', message:{content:[{type:'text', text:'hi claude'}]}}));
console.log(JSON.stringify({type:'result', is_error:false, result:'hi claude'}));
`);
  const proc = new AgentProcess({ adapter: claudeAdapter, bin: cli, cwd: dir, demoFallback: false });
  const events = await collect(proc);
  assert.match(tokenText(events), /hi claude/);
  assert.ok(!events.some(e => e.type === 'error'));
  assert.equal(events.at(-1).type, "done");
});

test("integration: Codex fake CLI reads stdin and streams exec json", async () => {
  const dir = tmpRoot();
  const cli = writeNodeCli(dir, "fake-codex.js", `
const fs = require('fs');
const args = process.argv.slice(2);
if (!(args[0]==='exec' && args.includes('--json'))) process.exit(2);
const input = fs.readFileSync(0,'utf8');
if (!input.includes('hello')) process.exit(3);
console.log(JSON.stringify({type:'token', text:'hi codex'}));
console.log(JSON.stringify({type:'response.completed'}));
`);
  const proc = new AgentProcess({ adapter: codexAdapter, bin: cli, cwd: dir, demoFallback: false });
  const events = await collect(proc);
  assert.equal(tokenText(events), "hi codex");
  assert.equal(events.at(-1).type, "done");
});

test("integration: Aider fake CLI receives --message prompt and streams text", async () => {
  const dir = tmpRoot();
  const cli = writeNodeCli(dir, "fake-aider.js", `
const args = process.argv.slice(2);
const i = args.indexOf('--message');
if (i < 0 || !/hello/.test(args[i+1]||'')) process.exit(2);
if (!args.includes('--no-auto-commits')) process.exit(3);
console.log('hi aider');
`);
  const proc = new AgentProcess({ adapter: aiderAdapter, bin: cli, cwd: dir, demoFallback: false });
  const events = await collect(proc);
  assert.match(tokenText(events), /hi aider/);
  assert.equal(events.at(-1).type, "done");
});

test("integration: Gemini fake CLI receives -p prompt and streams json", async () => {
  const dir = tmpRoot();
  const cli = writeNodeCli(dir, "fake-gemini.js", `
const args = process.argv.slice(2);
const i = args.indexOf('-p');
if (i < 0 || !/hello/.test(args[i+1]||'')) process.exit(2);
if (!args.includes('--output-format') || !args.includes('json')) process.exit(3);
console.log(JSON.stringify({response:'hi gemini'}));
`);
  const proc = new AgentProcess({ adapter: geminiAdapter, bin: cli, cwd: dir, demoFallback: false });
  const events = await collect(proc);
  assert.match(tokenText(events), /hi gemini/);
  assert.equal(events.at(-1).type, "done");
});

test("integration: Agy fake CLI reads stdin and streams step_update/result", async () => {
  const dir = tmpRoot();
  const cli = writeNodeCli(dir, "fake-agy.js", `
const fs = require('fs');
const args = process.argv.slice(2);
if (!args.includes('--output-format') || !args.includes('stream-json')) process.exit(2);
const input = fs.readFileSync(0,'utf8');
if (!input.includes('hello')) process.exit(3);
console.log(JSON.stringify({event:'step_update', step_update:{step_type:'agent_response', state:'ACTIVE', text_delta:'hi agy'}}));
console.log(JSON.stringify({event:'result', result:{status:'ok', response:'hi agy'}}));
`);
  const proc = new AgentProcess({ adapter: agyAdapter, bin: cli, cwd: dir, demoFallback: false });
  const events = await collect(proc);
  assert.match(tokenText(events), /hi agy/);
  assert.equal(events.at(-1).type, "done");
});

test("integration: Ollama HTTP custom runner streams and can be stopped", async () => {
  const server = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/chat") {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write(JSON.stringify({ message: { content: "hi " }, done: false }) + "\n");
      setTimeout(() => {
        try { res.write(JSON.stringify({ message: { content: "ollama" }, done: false }) + "\n"); } catch {}
        setTimeout(() => { try { res.end(JSON.stringify({ done: true }) + "\n"); } catch {} }, 30);
      }, 30);
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const proc = new AgentProcess({ adapter: ollamaAdapter, bin: base, cwd: process.cwd(), demoFallback: false });
    const events = await collect(proc, { prompt: "hello", model: "m", preset: "", context: [] });
    assert.equal(tokenText(events), "hi ollama");

    // stop mid-stream: should end promptly with done once
    const proc2 = new AgentProcess({ adapter: ollamaAdapter, bin: base, cwd: process.cwd(), demoFallback: false });
    const ev2 = [];
    let doneCount = 0;
    proc2.on("event", e => { ev2.push(e); if (e.type === "done") doneCount++; });
    proc2.run({ prompt: "hello", model: "m", preset: "", context: [] });
    await new Promise(r => setTimeout(r, 20));
    proc2.stop();
    await new Promise(r => setTimeout(r, 120));
    assert.equal(doneCount, 1);
    assert.equal(proc2.running, false);
  } finally {
    server.close();
  }
});

test("integration: stop() terminates spawned adapter process", async () => {
  if (process.platform === "win32") return;
  const dir = tmpRoot();
  const cli = writeNodeCli(dir, "fake-slow-open.js", `
setInterval(() => {}, 1000);
`);
  const proc = new AgentProcess({ adapter: openAdapter, bin: cli, cwd: dir, demoFallback: false });
  let doneCount = 0;
  proc.on("event", e => { if (e.type === "done") doneCount++; });
  proc.run({ prompt: "hello", model: "", preset: "", context: [] });
  assert.equal(proc.running, true);
  proc.stop();
  await new Promise(r => setTimeout(r, 180));
  assert.equal(proc.running, false);
  assert.equal(doneCount, 1);
});
