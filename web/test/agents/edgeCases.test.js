"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-agent-edge-"));

const { openCodeAdapter } = require("../../out/agents/adapters/opencode");
const { claudeAdapter } = require("../../out/agents/adapters/claude");
const { codexAdapter } = require("../../out/agents/adapters/codex");
const { geminiAdapter } = require("../../out/agents/adapters/gemini");
const { ollamaAdapter } = require("../../out/agents/adapters/ollama");

function state() { return { sawText: false, tools: new Map(), outputs: new Map() }; }

test("OpenCode maps structured error payloads", () => {
  const ev = openCodeAdapter.parseLine(JSON.stringify({
    type: "error",
    error: { name: "AuthError", data: { message: "unauthorized: login required" } },
  }), state());
  assert.ok(ev && ev.some(e => e.type === "error" && /unauthorized/i.test(e.message)));
});

test("Claude maps auth/rate-limit style result errors", () => {
  const line = JSON.stringify({ type: "result", is_error: true, terminal_reason: "api_error", result: "rate limit exceeded" });
  const ev = claudeAdapter.parseLine(line, state());
  assert.ok(ev && ev.some(e => e.type === "error" && /rate limit|api/i.test(e.message)));
});

test("Codex and Gemini tolerate plain error and text shapes", () => {
  const st = state();
  const c = codexAdapter.parseLine(JSON.stringify({ type: "error", message: "quota exceeded" }), st);
  assert.ok(c && c.some(e => e.type === "error" && /quota/i.test(e.message)));
  const g = geminiAdapter.parseLine(JSON.stringify({ error: "authentication failed" }), state());
  assert.ok(g && g.some(e => e.type === "error" && /authentication/i.test(e.message)));
  const gt = geminiAdapter.parseLine(JSON.stringify({ text: "ok" }), state());
  assert.ok(gt && gt.some(e => e.type === "token" && e.text === "ok"));
});

test("Ollama buildRun prefers stdin prompt for CLI fallback", () => {
  const plan = ollamaAdapter.buildRun({ bin: "/usr/local/bin/ollama", prompt: "hello 世界", model: "m", preset: "", context: [] });
  assert.equal(plan.bin, "/usr/local/bin/ollama");
  assert.deepEqual(plan.args, ["run", "m"]);
  assert.equal(plan.stdin, "hello 世界");
});
