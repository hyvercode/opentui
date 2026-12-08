// Per-session config + memory persistence tests. Run: npm test
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { sessionStore } = require("../out/sessionStore");

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), "opentui-store-")); }

test("save → load roundtrip keeps config, messages and interrupted flags", async () => {
  const root = tmpRoot();
  const sessions = [{
    id: "s_1", title: "Auth refactor", model: "open-spark-1.3",
    config: { persona: "Reviewer", instructions: "run tests first", skills: ["testing", "code-review"], avatar: "🦉" },
    updatedAt: 123,
    messages: [
      { id: "m1", role: "user", text: "fix it", tools: [], diffs: [] },
      { id: "m2", role: "assistant", text: "half done", tools: [], diffs: [], interrupted: true, error: "Interrupted (stopped)" },
    ],
  }];
  await sessionStore.save(root, sessions);
  const loaded = await sessionStore.load(root);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].title, "Auth refactor");
  assert.deepEqual(loaded[0].config, { persona: "Reviewer", instructions: "run tests first", skills: ["testing", "code-review"], avatar: "🦉" });
  assert.equal(loaded[0].messages[1].interrupted, true);
});

test("load of a missing/corrupt file yields [] without throwing", async () => {
  const root = tmpRoot();
  assert.deepEqual(await sessionStore.load(root), []);
  fs.mkdirSync(sessionStore.dir(root), { recursive: true });
  fs.writeFileSync(sessionStore.file(root), "{ not json");
  assert.deepEqual(await sessionStore.load(root), []);
});

test("save is atomic: no tmp files left behind, output is valid JSON", async () => {
  const root = tmpRoot();
  await sessionStore.save(root, [{ id: "s", title: "t", model: "", config: { persona: "", instructions: "", skills: [], avatar: "" }, messages: [], updatedAt: 1 }]);
  const dir = sessionStore.dir(root);
  const entries = fs.readdirSync(dir);
  assert.deepEqual(entries, ["sessions.json"], "only the final file, no .tmp residue: " + entries);
  JSON.parse(fs.readFileSync(path.join(dir, "sessions.json"), "utf8"));
});

test("partial config objects are merged over defaults", async () => {
  const root = tmpRoot();
  fs.mkdirSync(sessionStore.dir(root), { recursive: true });
  fs.writeFileSync(sessionStore.file(root), JSON.stringify([{ id: "s", title: "t", model: "", messages: [], updatedAt: 0, config: { persona: "Tutor" } }]));
  const [s] = await sessionStore.load(root);
  assert.equal(s.config.persona, "Tutor");
  assert.deepEqual(s.config.skills, []);
  assert.equal(s.config.avatar, "");
});

test("load drops corrupt message entries and coerces shapes", async () => {
  const root = tmpRoot();
  fs.mkdirSync(sessionStore.dir(root), { recursive: true });
  fs.writeFileSync(sessionStore.file(root), JSON.stringify([{
    id: "s", title: "t", model: "", agent: "open", preset: "", updatedAt: 1,
    config: { persona: "", instructions: "", skills: [], avatar: "" },
    messages: [null, "x", 42, { id: "m1" }, { id: "m2", role: "assistant", text: "hi", tools: null, diffs: null }],
  }]));
  const [s] = await sessionStore.load(root);
  assert.equal(s.messages.length, 2);
  assert.deepEqual(s.messages[0], { id: "m1", role: "", text: "", tools: [], diffs: [] });
  assert.deepEqual(s.messages[1], { id: "m2", role: "assistant", text: "hi", tools: [], diffs: [] });
});
