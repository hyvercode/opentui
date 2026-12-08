"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");

process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-tier2-"));

const { ollamaAdapter } = require("../../out/agents/adapters/ollama");
const { agyAdapter } = require("../../out/agents/adapters/agy");
const { aiderAdapter } = require("../../out/agents/adapters/aider");
const { geminiAdapter } = require("../../out/agents/adapters/gemini");
const { getAdapter, agentIds } = require("../../out/agents/registry");
const { AgentProcess } = require("../../out/agents/transport");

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

test("Tier 2 adapters registered", () => {
  const ids = agentIds();
  for (const id of ["ollama", "aider", "gemini", "agy"]) assert.ok(ids.includes(id), id);
  assert.equal(getAdapter("ollama").label, "Ollama");
});

test("Agy parses stream fixture (text delta + tools)", () => {
  const simple = replay(agyAdapter, "agy-simple.jsonl");
  const text = simple.filter(e => e.type === "token").map(e => e.text).join("");
  assert.equal(text, "PONG\n");
  const stream = replay(agyAdapter, "agy-stream.jsonl");
  const tools = stream.filter(e => e.type === "toolCall");
  assert.ok(tools.length >= 1);
  assert.ok(tools.some(e => e.tool.name === "read_file"));
  assert.ok(tools.some(e => e.tool.status === "done"));
});

test("Agy buildRun uses stdin and stream-json", () => {
  const plan = agyAdapter.buildRun({ prompt: "hi", model: "m", preset: "", context: [] });
  assert.deepEqual(plan.args, ["--output-format", "stream-json", "--model", "m"]);
  assert.equal(plan.stdin, "hi");
});

test("Aider buildRun is one-shot text mode, no auto-commits", () => {
  const plan = aiderAdapter.buildRun({ prompt: "fix", model: "m", preset: "", context: ["x"] });
  assert.ok(plan.args.includes("--message"));
  assert.ok(plan.args.includes("--yes"));
  assert.ok(plan.args.includes("--no-pretty"));
  assert.ok(plan.args.includes("--no-auto-commits"));
  assert.ok(plan.args.includes("--model"));
});

test("Aider parses plain text lines as tokens", () => {
  const ev = aiderAdapter.parseLine("hello world", state());
  assert.deepEqual(ev, [{ type: "token", text: "hello world\n" }]);
});

test("Gemini buildRun and defensive parse", () => {
  const plan = geminiAdapter.buildRun({ prompt: "hi", model: "g", preset: "", context: [] });
  assert.ok(plan.args.includes("-p"));
  assert.ok(plan.args.includes("--output-format"));
  assert.ok(plan.args.includes("json"));
  const st = state();
  const ev = geminiAdapter.parseLine(JSON.stringify({ response: "ok" }), st);
  assert.deepEqual(ev, [{ type: "token", text: "ok" }]);
  const err = geminiAdapter.parseLine(JSON.stringify({ type: "error", message: "bad" }), state());
  assert.deepEqual(err, [{ type: "error", message: "bad" }]);
});

test("Ollama HTTP: detect/listModels and chat stream (fake server)", async () => {
  const chatLines = fs.readFileSync(path.join(__dirname, "fixtures", "ollama-chat.ndjson"), "utf8").trim().split(/\r?\n/);
  const toolLine = fs.readFileSync(path.join(__dirname, "fixtures", "ollama-tool.json"), "utf8").trim();
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/tags") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ models: [{ name: "qwen2.5-coder:7b" }, { name: "muse-lokal:latest" }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/chat") {
      let body = "";
      req.on("data", c => body += c);
      req.on("end", () => {
        const parsed = JSON.parse(body || "{}");
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        if (parsed.model === "tool-model") {
          res.end(toolLine + "\n");
        } else {
          for (const l of chatLines) res.write(l + "\n");
          res.end();
        }
      });
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const det = await ollamaAdapter.detect(base);
    assert.equal(det.available, true);
    const models = await ollamaAdapter.listModels(base);
    assert.ok(models.includes("qwen2.5-coder:7b"));

    const proc = new AgentProcess({ adapter: ollamaAdapter, bin: base, cwd: process.cwd(), demoFallback: false });
    const events = [];
    const done = new Promise(resolve => proc.on("event", e => { events.push(e); if (e.type === "done") resolve(); }));
    proc.run({ prompt: "hi", model: "qwen2.5-coder:7b", preset: "", context: [] });
    await done;
    assert.equal(events.filter(e => e.type === "token").map(e => e.text).join(""), "PONG");

    const proc2 = new AgentProcess({ adapter: ollamaAdapter, bin: base, cwd: process.cwd(), demoFallback: false });
    const events2 = [];
    const done2 = new Promise(resolve => proc2.on("event", e => { events2.push(e); if (e.type === "done") resolve(); }));
    proc2.run({ prompt: "hi", model: "tool-model", preset: "", context: [] });
    await done2;
    const tools = events2.filter(e => e.type === "toolCall");
    assert.ok(tools.length >= 1);
    assert.equal(tools[0].tool.name, "get_weather");
  } finally {
    server.close();
  }
});


test("Aider filters unsafe context paths (no absolute/traversal)", () => {
  const plan = aiderAdapter.buildRun({ prompt: "fix", model: "", preset: "", context: ["src/a.ts", "/etc/passwd", "../x", "C:\\x"] });
  const msg = plan.args[plan.args.indexOf("--message") + 1];
  assert.match(msg, /src\/a\.ts/);
  assert.doesNotMatch(msg, /\/etc\/passwd/);
  assert.doesNotMatch(msg, /\.\.\/x/);
  assert.doesNotMatch(msg, /C:/);
});

test("Ollama CLI fallback: run <model> via stdin text stream (fake cli)", async () => {
  if (process.platform === "win32") return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ollama-cli-"));
  const cli = path.join(dir, "fake-ollama.sh");
  fs.writeFileSync(cli, "#!/bin/sh\ncat >/dev/null\nprintf 'hello'\nprintf ' world'\n");
  fs.chmodSync(cli, 0o755);
  const proc = new AgentProcess({ adapter: ollamaAdapter, bin: cli, cwd: dir, demoFallback: false });
  const events = [];
  const done = new Promise(resolve => proc.on("event", e => { events.push(e); if (e.type === "done") resolve(); }));
  proc.run({ prompt: "hi", model: "m", preset: "", context: [] });
  await done;
  assert.equal(events.filter(e => e.type === "token").map(e => e.text).join(""), "hello world");
});
