// Workspace collaboration board: persistence, limits and prompt injection.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  collabStore, emptyCollabState, normalizeCollabState, formatCollabPrompt,
  formatIncomingMessagePrompt, redactSecrets, COLLAB_LIMITS,
} = require("../out/collabStore");

function tmpRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), "opentui-collab-")); }
const now = 1700000000000;

test("save → load roundtrip keeps tasks, notes, locks and messages", async () => {
  const root = tmpRoot();
  const collab = {
    version: 1, updatedAt: now,
    tasks: [{ id: "task_1", title: "Fix login", owner: "s_2", status: "doing", createdAt: now, updatedAt: now }],
    notes: [{ id: "note_1", sessionId: "s_2", sessionTitle: "Session 2", kind: "finding", text: "Found the bug", createdAt: now }],
    locks: [{ path: "src/auth.ts", sessionId: "s_2", sessionTitle: "Session 2", createdAt: now }],
    messages: [{
      id: "msg_1", from: "s_2", fromTitle: "Session 2", to: "s_3", text: "Please review",
      status: "queued", hop: 1, createdAt: now, deliveredAt: 0,
    }],
  };
  await collabStore.save(root, collab);
  assert.deepEqual(await collabStore.load(root), collab);
});

test("load of a missing/corrupt file yields an empty board", async () => {
  const root = tmpRoot();
  assert.deepEqual(await collabStore.load(root), emptyCollabState());
  fs.mkdirSync(collabStore.dir(root), { recursive: true });
  fs.writeFileSync(collabStore.file(root), "{ not json");
  assert.deepEqual(await collabStore.load(root), emptyCollabState());
});

test("normalizer drops invalid entries, traversal paths and duplicate locks", () => {
  const normalized = normalizeCollabState({
    tasks: [{ title: "" }, { title: "Ship it", status: "urgent" }],
    notes: [{ text: "ok", kind: "weird" }, { text: "" }],
    locks: [
      { path: "../secret", sessionId: "s_1" },
      { path: "/etc/passwd", sessionId: "s_1" },
      { path: "src/app.ts", sessionId: "s_1" },
      { path: "./src/app.ts", sessionId: "s_2" },
      { path: "src/app.ts", sessionId: "s_3" },
    ],
  });
  assert.equal(normalized.tasks.length, 1);
  assert.equal(normalized.tasks[0].status, "todo");
  assert.equal(normalized.notes.length, 1);
  assert.equal(normalized.notes[0].kind, "note");
  assert.deepEqual(normalized.locks.map(l => l.path), ["src/app.ts"]);
  assert.equal(normalized.locks[0].sessionId, "s_1");
});

test("normalizer caps oversized collections", () => {
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const normalized = normalizeCollabState({
    tasks: many(COLLAB_LIMITS.tasks + 5, i => ({ id: "t" + i, title: "Task " + i })),
    notes: many(COLLAB_LIMITS.notes + 5, i => ({ id: "n" + i, text: "Note " + i })),
  });
  assert.equal(normalized.tasks.length, COLLAB_LIMITS.tasks);
  assert.equal(normalized.notes.length, COLLAB_LIMITS.notes);
});

test("save is atomic: no tmp files left behind", async () => {
  const root = tmpRoot();
  await collabStore.save(root, emptyCollabState());
  const entries = fs.readdirSync(collabStore.dir(root));
  assert.deepEqual(entries, ["collab.json"], "only the final file: " + entries);
  JSON.parse(fs.readFileSync(collabStore.file(root), "utf8"));
});

test("prompt section is empty for a lone agent with an empty board", () => {
  assert.equal(formatCollabPrompt(emptyCollabState(), [{ sessionId: "s_1", title: "Session 1", persona: "", status: "idle" }], "s_1"), "");
});

test("prompt section carries roster, tasks, notes and claims", () => {
  const collab = {
    version: 1, updatedAt: now,
    tasks: [
      { id: "t1", title: "Fix login", owner: "s_2", status: "doing", createdAt: now, updatedAt: now },
      { id: "t2", title: "Write tests", owner: "", status: "todo", createdAt: now, updatedAt: now },
    ],
    notes: [{
      id: "n1", sessionId: "s_2", sessionTitle: "Session 2", kind: "handoff",
      text: "Login now validates tokens.\nNext: add refresh rotation.", createdAt: now,
    }],
    locks: [{ path: "src/auth.ts", sessionId: "s_2", sessionTitle: "Session 2", createdAt: now }],
  };
  const agents = [
    { sessionId: "s_1", title: "Session 1", persona: "Reviewer", status: "idle" },
    { sessionId: "s_2", title: "Session 2", persona: "Architect", status: "working" },
  ];
  const prompt = formatCollabPrompt(collab, agents, "s_1");
  assert.match(prompt, /Shared collaboration board/);
  assert.match(prompt, /Session 1 \(Reviewer\) \[idle\] — you/);
  assert.match(prompt, /Session 2 \(Architect\) \[working\]/);
  assert.match(prompt, /\[doing\] Fix login — Session 2/);
  assert.match(prompt, /\[todo\] Write tests — unassigned/);
  assert.match(prompt, /\[handoff\] Session 2: Login now validates tokens\. Next: add refresh rotation\./);
  assert.match(prompt, /src\/auth\.ts — Session 2/);
  assert.match(prompt, /Coordination rules/);
});

test("prompt truncates very long notes and keeps the newest ones", () => {
  const notes = Array.from({ length: 20 }, (_, i) => ({
    id: "n" + i, sessionId: "s_1", sessionTitle: "Session 1", kind: "note",
    text: `Note ${i} ` + "x".repeat(1000), createdAt: now + i,
  }));
  const prompt = formatCollabPrompt({ ...emptyCollabState(), notes }, [], "s_2");
  assert.match(prompt, /Note 19/);
  assert.doesNotMatch(prompt, /Note 7 /);
  assert.match(prompt, /x{400}/, "note bodies are truncated to the prompt budget");
});

test("normalizer drops duplicate task and note ids", () => {
  const normalized = normalizeCollabState({
    tasks: [
      { id: "task_1", title: "First" },
      { id: "task_1", title: "Duplicate" },
    ],
    notes: [
      { id: "note_1", text: "First note" },
      { id: "note_1", text: "Duplicate note" },
    ],
  });
  assert.deepEqual(normalized.tasks.map(t => t.title), ["First"]);
  assert.deepEqual(normalized.notes.map(n => n.text), ["First note"]);
});

test("normalizer keeps valid messages and normalizes their status", () => {
  const normalized = normalizeCollabState({
    messages: [
      { id: "msg_1", from: "s_1", fromTitle: "Session 1", to: "s_2", text: "Review this", hop: 2, status: "delivered" },
      { id: "msg_2", from: "", fromTitle: "Operator", to: "s_2", text: "Do it", hop: 0, status: "weird" },
      { id: "msg_3", to: "s_2", text: "" },
      { id: "msg_4", from: "s_1", text: "no target" },
      { id: "msg_2", from: "s_1", to: "s_3", text: "duplicate id" },
    ],
  });
  assert.equal(normalized.messages.length, 2);
  assert.equal(normalized.messages[0].status, "delivered");
  assert.equal(normalized.messages[1].status, "queued");
  assert.equal(normalized.messages[1].hop, 0);
});

test("normalizer caps oversized message history", () => {
  const messages = Array.from({ length: COLLAB_LIMITS.messages + 5 }, (_, i) => ({
    id: "msg_" + i, from: "", fromTitle: "Operator", to: "s_1", text: "Message " + i, hop: 0,
  }));
  const normalized = normalizeCollabState({ messages });
  assert.equal(normalized.messages.length, COLLAB_LIMITS.messages);
  assert.equal(normalized.messages.at(-1).text, "Message " + (COLLAB_LIMITS.messages + 4));
});

test("incoming message prompt names the sender and carries the text", () => {
  const prompt = formatIncomingMessagePrompt({
    id: "msg_1", from: "s_2", fromTitle: "Session 2", to: "s_1",
    text: "Please review the auth change.", status: "delivered", hop: 1, createdAt: 0, deliveredAt: 0,
  });
  assert.match(prompt, /Incoming message from Session 2/);
  assert.match(prompt, /Please review the auth change\./);
  assert.match(prompt, /post a short handoff/);
});

test("redactSecrets removes common credentials but keeps ordinary prose", () => {
  const input = [
    "OpenAI key sk-abcdefghijklmnop12345 and GitHub ghp_" + "a".repeat(30),
    "Authorization: Bearer abcdefghijklmnop",
    "DATABASE_URL=postgres://user:s3cret@db.local:5432/app",
    "password=hunter2 api_key: 'xyzzy-123'",
    "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    "We discussed authentication and token rotation today.",
  ].join("\n");
  const out = redactSecrets(input);
  assert.doesNotMatch(out, /sk-abcdefghijklmnop12345/);
  assert.doesNotMatch(out, /ghp_a{30}/);
  assert.doesNotMatch(out, /Bearer abcdefghijklmnop/);
  assert.doesNotMatch(out, /s3cret/);
  assert.doesNotMatch(out, /hunter2/);
  assert.doesNotMatch(out, /xyzzy-123/);
  assert.doesNotMatch(out, /eyJhbGciOiJIUzI1NiJ9\./);
  assert.match(out, /\[REDACTED\]/);
  assert.match(out, /We discussed authentication and token rotation today\./);
});

test("note injection redacts credentials even from already-stored notes", () => {
  const collab = {
    ...emptyCollabState(),
    notes: [{
      id: "n1", sessionId: "s_1", sessionTitle: "Session 1", kind: "handoff",
      text: "Deployed with API_KEY=sk-abcdefghijklmnop12345", createdAt: now,
    }],
  };
  const prompt = formatCollabPrompt(collab, [], "s_2");
  assert.doesNotMatch(prompt, /sk-abcdefghijklmnop12345/);
  assert.match(prompt, /\[REDACTED\]/);
});

test("incoming message prompt redacts credentials", () => {
  const prompt = formatIncomingMessagePrompt({
    id: "m1", from: "s_2", fromTitle: "Session 2", to: "s_1",
    text: "Use token ghp_" + "a".repeat(30), status: "queued", hop: 1, createdAt: 0, deliveredAt: 0,
  });
  assert.doesNotMatch(prompt, /ghp_a{30}/);
  assert.match(prompt, /\[REDACTED\]/);
});
