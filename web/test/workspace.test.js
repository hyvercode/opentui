// Tests for the workspace web host internals. Run: npm test
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Workspace } = require("../out/workspace");

test("listFiles skips node_modules/.git and respects .gitignore", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-ws-"));
  fs.writeFileSync(path.join(root, "README.md"), "hi");
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "app.ts"), "export {}");
  fs.mkdirSync(path.join(root, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "x", "i.js"), "");
  fs.mkdirSync(path.join(root, ".git"), { recursive: true });
  fs.writeFileSync(path.join(root, ".gitignore"), "secret.txt\n");
  fs.writeFileSync(path.join(root, "secret.txt"), "");

  const ws = new Workspace(root);
  await ws.loadIgnore();
  const files = await ws.listFiles();
  const rels = files.map(f => f.rel);
  assert.ok(rels.includes("README.md"));
  assert.ok(rels.includes("src/"));
  assert.ok(rels.includes("src/app.ts"));
  assert.ok(!rels.some(r => r.includes("node_modules")));
  assert.ok(!rels.some(r => r.split("/").includes(".git")), "the .git directory is skipped");
  assert.ok(rels.includes(".gitignore"), ".gitignore itself stays visible");
  assert.ok(!rels.includes("secret.txt"));
  assert.equal(rels[0].endsWith("/"), true, "a directory comes first");
});

test("read() returns file text and rejects traversal outside the root", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-ws-"));
  fs.writeFileSync(path.join(root, "a.txt"), "content");
  const ws = new Workspace(root);
  const r = await ws.read("a.txt");
  assert.equal(r.text, "content");
  assert.equal(r.truncated, false);
  await assert.rejects(() => ws.read("../outside.txt"), /outside workspace/);
  await assert.rejects(() => ws.read("nope.txt"));
});

test("read() truncates very large files at 512 KB", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-ws-"));
  fs.writeFileSync(path.join(root, "big.txt"), "x".repeat(600 * 1024));
  const ws = new Workspace(root);
  const r = await ws.read("big.txt");
  assert.equal(r.truncated, true);
  assert.ok(r.text.length <= 512 * 1024);
});

test("contextList returns small files only", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-ws-"));
  fs.writeFileSync(path.join(root, "small.txt"), "ok");
  fs.writeFileSync(path.join(root, "huge.bin"), Buffer.alloc(300 * 1024, 1));
  const ws = new Workspace(root);
  const ctx = await ws.contextList();
  assert.deepEqual(ctx, ["small.txt"]);
});


test("create/write/rename/remove files and folders safely", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-ws-edit-"));
  const ws = new Workspace(root);

  assert.equal(await ws.create("src/notes.txt", false), "src/notes.txt");
  assert.equal(fs.readFileSync(path.join(root, "src", "notes.txt"), "utf8"), "");
  await ws.write("src/notes.txt", "hello");
  assert.equal((await ws.read("src/notes.txt")).text, "hello");

  await ws.create("src/lib", true);
  assert.equal(fs.statSync(path.join(root, "src", "lib")).isDirectory(), true);
  await ws.rename("src/notes.txt", "src/lib/notes.txt");
  assert.equal(fs.existsSync(path.join(root, "src", "notes.txt")), false);
  assert.equal((await ws.read("src/lib/notes.txt")).text, "hello");

  await assert.rejects(() => ws.remove(".git"), /protected path/);
  await assert.rejects(() => ws.create("../escape.txt", false), /workspace-relative/);
  await assert.rejects(() => ws.write("src/lib", "x"), /File not found/);

  await ws.remove("src");
  assert.equal(fs.existsSync(path.join(root, "src")), false);
});
