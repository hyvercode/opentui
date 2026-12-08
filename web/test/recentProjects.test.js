// Recent-projects history: the ~/.opentui app cache and its WS protocol.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const WebSocket = require("ws");

// Point the app cache at a throwaway dir (explicit override, not just HOME)
// before the modules load.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-cache-"));
process.env.OPENTUI_CACHE_DIR = path.join(home, ".opentui");
process.env.HOME = home;          // posix
process.env.USERPROFILE = home;   // windows

const appCache = require("../out/appCache");
const { createServer } = require("../out/server");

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

/** Like `once`, but keeps waiting until the message matches (module-level
 *  host state is shared across server instances in one test process). */
function onceMatching(ws, type, predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting " + type)), timeoutMs);
    const on = (raw) => {
      const m = JSON.parse(raw);
      if (m.type === type && predicate(m)) { clearTimeout(t); ws.off("message", on); resolve(m); }
    };
    ws.on("message", on);
  });
}

test("appCache: push dedupes, caps, writes atomically into ~/.opentui", async () => {
  const a = path.join(home, "proj-a");
  const b = path.join(home, "proj-b");
  fs.mkdirSync(a); fs.mkdirSync(b);

  await appCache.pushRecentProject(a);
  await appCache.pushRecentProject(b);
  await appCache.pushRecentProject(a);          // re-open a → moves to front, no dup

  assert.deepEqual(await appCache.loadRecentProjects(), [a, b]);
  const file = path.join(home, ".opentui", "recent-projects.json");
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), [a, b]);
  // Atomic write leaves no tmp files behind.
  assert.deepEqual(fs.readdirSync(path.join(home, ".opentui")).filter(f => f.includes(".tmp")), []);

  // Cap the list.
  for (let i = 0; i < 15; i++) {
    const dir = path.join(home, "many-" + i);
    fs.mkdirSync(dir);
    await appCache.pushRecentProject(dir);
  }
  assert.equal((await appCache.loadRecentProjects()).length, 12);

  // Removing a project drops exactly that entry (pick one that survived the cap).
  const kept = await appCache.removeRecentProject(path.join(home, "many-5"));
  assert.equal(kept.length, 11);
  assert.ok(!kept.includes(path.join(home, "many-5")));

  // Missing directories are filtered out on read.
  await appCache.pushRecentProject(path.join(home, "ghost"));
  const withoutGhost = await appCache.loadRecentProjects();
  assert.ok(!withoutGhost.includes(path.join(home, "ghost")));

  // Clear empties the file, not the folder.
  await appCache.clearRecentProjects();
  assert.deepEqual(await appCache.loadRecentProjects(), []);
  assert.ok(fs.existsSync(path.join(home, ".opentui")));
});

test("protocol: init carries recent projects; open/remove/clear broadcast updates", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-recent-"));
  fs.writeFileSync(path.join(root, "README.md"), "# proj");
  const { server } = createServer({ cli: "open", uiRoot: path.join(__dirname, "..", "public") });
  await new Promise(r => server.listen(0, "127.0.0.1", r));

  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  try {
    await new Promise(r => ws.on("open", r));
    ws.send(JSON.stringify({ type: "ready" }));
    const init = await once(ws, "init");
    assert.ok(Array.isArray(init.recentProjects), "init must carry the recent list");

    ws.send(JSON.stringify({ type: "openWorkspace", dir: root }));
    await once(ws, "workspaceOpened");
    const pushed = await once(ws, "recentProjects");
    assert.ok(pushed.projects.includes(root), "opening a workspace records it as recent");

    // A second client sees the same list at init.
    const ws2 = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
    await new Promise(r => ws2.on("open", r));
    ws2.send(JSON.stringify({ type: "ready" }));
    const init2 = await once(ws2, "init");
    assert.ok(init2.recentProjects.includes(root));

    ws.send(JSON.stringify({ type: "removeRecentProject", dir: root }));
    const removed = await once(ws, "recentProjects");
    assert.ok(!removed.projects.includes(root));

    ws.send(JSON.stringify({ type: "clearRecentProjects" }));
    const cleared = await once(ws, "recentProjects");
    assert.deepEqual(cleared.projects, []);
    ws2.close();
  } finally {
    try { ws.close(); } catch { /* noop */ }
    await new Promise(r => server.close(r));
  }
});

test("--cwd opens the workspace automatically on the first client's ready", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-cwdflag-"));
  fs.writeFileSync(path.join(root, "app.txt"), "hi");
  const { server } = createServer({ cli: "open", cwd: root, uiRoot: path.join(__dirname, "..", "public") });
  await new Promise(r => server.listen(0, "127.0.0.1", r));

  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  try {
    await new Promise(r => ws.on("open", r));
    ws.send(JSON.stringify({ type: "ready" }));
    // A prior test in this process may have left a workspace open; wait for ours.
    await onceMatching(ws, "workspaceOpened", m => m.root === root);
    const recent = await onceMatching(ws, "recentProjects", m => m.projects.includes(root));
    assert.ok(recent.projects.includes(root), "--cwd also lands in the recent list");
  } finally {
    try { ws.close(); } catch { /* noop */ }
    await new Promise(r => server.close(r));
  }
});
