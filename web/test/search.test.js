// Workspace text search: unit coverage plus the WebSocket request/response path.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");
const { Workspace } = require("../out/workspace");
const { createServer } = require("../out/server");

process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-appcache-"));

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opentui-search-"));
}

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

test("search is case-insensitive by default and reports line/column", async () => {
  const root = tmpRoot();
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "app.ts"), "const Foo = 1;\nfoo bar foo\n");
  fs.writeFileSync(path.join(root, "README.md"), "foo\n");
  fs.mkdirSync(path.join(root, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "x", "i.js"), "foo");
  fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([0, 102, 111, 111]));

  const ws = new Workspace(root);
  await ws.loadIgnore();
  const result = await ws.search({ query: "foo" });

  assert.equal(result.total, 4);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.files.map(f => f.rel), ["src/app.ts", "README.md"]);

  const app = result.files.find(f => f.rel === "src/app.ts");
  assert.equal(app.matches.length, 3);
  assert.deepEqual(
    app.matches.map(m => [m.line, m.column, m.length]),
    [[1, 7, 3], [2, 1, 3], [2, 9, 3]],
  );
  assert.equal(app.matches[0].text, "const Foo = 1;");
});

test("caseSensitive and wholeWord narrow the matches", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "a.txt"), "Foo foo foobar\n");
  const ws = new Workspace(root);
  await ws.loadIgnore();

  const sensitive = await ws.search({ query: "foo", caseSensitive: true });
  assert.deepEqual(sensitive.files[0].matches.map(m => m.column), [5, 9]);

  const whole = await ws.search({ query: "foo", wholeWord: true });
  assert.deepEqual(whole.files[0].matches.map(m => m.column), [1, 5]);
});

test("regex queries work and invalid patterns reject", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "a.txt"), "foo\nf12\nbar\n");
  const ws = new Workspace(root);
  await ws.loadIgnore();

  const result = await ws.search({ query: "f(o+|\\d+)", regex: true });
  assert.deepEqual(result.files[0].matches.map(m => m.text), ["foo", "f12"]);
  const anchors = await ws.search({ query: "^", regex: true });
  assert.equal(anchors.total, 0, "zero-width matches are ignored");
  await assert.rejects(() => ws.search({ query: "(", regex: true }), /Invalid regular expression/);
});

test("long lines are clipped around the match and columns stay aligned", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "long.txt"), "x".repeat(600) + "needle" + "y".repeat(600));
  const ws = new Workspace(root);
  await ws.loadIgnore();

  const result = await ws.search({ query: "needle" });
  const match = result.files[0].matches[0];
  assert.ok(match.text.length <= 322, "snippet is clipped");
  assert.equal(match.text.slice(match.column - 1, match.column - 1 + match.length), "needle");
});

test("search stops at the result cap and reports truncation", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "many.txt"), Array.from({ length: 600 }, () => "foo").join("\n"));
  const ws = new Workspace(root);
  await ws.loadIgnore();

  const result = await ws.search({ query: "foo" });
  assert.equal(result.total, 500);
  assert.equal(result.truncated, true);
  assert.equal(result.files[0].matches.length, 500);
});

test("search over WebSocket echoes the request id and reports regex errors", async () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, "app.js"), "const needle = 1;\n");
  const { server } = createServer({ cli: "open", cwd: root, port: 0, uiRoot: path.join(__dirname, "..", "public") });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await new Promise(r => ws.on("open", r));
  try {
    ws.send(JSON.stringify({ type: "openWorkspace", dir: root }));
    await once(ws, "workspaceOpened");

    ws.send(JSON.stringify({ type: "search", id: 7, query: "needle" }));
    const found = await once(ws, "searchResults");
    assert.equal(found.id, 7);
    assert.equal(found.query, "needle");
    assert.equal(found.total, 1);
    assert.equal(found.files[0].rel, "app.js");
    assert.equal(found.files[0].matches[0].line, 1);

    ws.send(JSON.stringify({ type: "search", id: 8, query: "(", regex: true }));
    const failed = await once(ws, "searchError");
    assert.equal(failed.id, 8);
    assert.match(failed.message, /Invalid regular expression/);
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
  }
});
