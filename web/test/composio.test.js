// Composio managed-tools bridge tests. Run: npm test
// The Composio cloud is stubbed with a local HTTP server: no test may touch
// the network. The API key lives in an isolated OPENTUI_CACHE_DIR.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const WebSocket = require("ws");

process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-cx-cache-"));

const {
  ComposioClient, assertToolSlug, setComposioKey, clearComposioKey,
  loadComposioKey, resetComposioKeyCache, composioConfigured,
} = require("../out/composio");
const { agentDbTokenFor } = require("../out/agentDbBridge");
const { ensureComposioHelper, formatComposioPrompt } = require("../out/composioBridge");
const { createServer } = require("../out/server");

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Local stub of backend.composio.dev/api/v3. Records headers for auth asserts. */
async function stubComposio(handlers = {}) {
  const seen = { keys: [], paths: [] };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      seen.keys.push(req.headers["x-api-key"]);
      seen.paths.push(`${req.method} ${req.url}`);
      const url = new URL(req.url, "http://127.0.0.1");
      try {
        if (handlers.route) return handlers.route(req, res, url, body ? JSON.parse(body) : undefined, seen);
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: String(err && err.message || err) }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no stub route" }));
    });
  });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  return { server, seen, base: `http://127.0.0.1:${server.address().port}` };
}

function waitFor(ws, predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off("message", on); reject(new Error("timeout waiting for message")); }, timeoutMs);
    const on = (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!predicate(msg)) return;
      clearTimeout(timer);
      ws.off("message", on);
      resolve(msg);
    };
    ws.on("message", on);
  });
}

test("API key store round-trips, rejects blanks and keeps secrets off disk readable", async () => {
  resetComposioKeyCache();
  assert.equal(await loadComposioKey(), null);
  await assert.rejects(() => setComposioKey("   "), /required/i);
  await setComposioKey("ak_test_123");
  assert.equal(await loadComposioKey(), "ak_test_123");
  assert.equal(composioConfigured(), true);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(path.join(process.env.OPENTUI_CACHE_DIR, "composio.json")).mode & 0o777, 0o600);
  }
  await clearComposioKey();
  assert.equal(await loadComposioKey(), null);
  assert.equal(composioConfigured(), false);
});

test("tool slugs are path-safe; anything else is rejected before the network", () => {
  assert.equal(assertToolSlug("GMAIL_SEND_EMAIL"), "GMAIL_SEND_EMAIL");
  assert.equal(assertToolSlug("  github.star-repo  "), "github.star-repo");
  for (const bad of ["", "../x", "/etc/passwd", "a b", "x?y", "x".repeat(200)]) {
    assert.throws(() => assertToolSlug(bad), /slug/i);
  }
});

test("client lists and executes tools through the stub, filtering locally", async () => {
  const tools = [
    { slug: "GMAIL_SEND_EMAIL", name: "Send email", toolkit: { slug: "gmail" }, description: "Sends an email" },
    { slug: "GITHUB_STAR_REPO", name: "Star repo", toolkit: { slug: "github" }, description: "Stars a repo" },
  ];
  const { server, seen, base } = await stubComposio({
    route(req, res, url, body) {
      if (req.method === "GET" && url.pathname === "/tools") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(tools));
        return;
      }
      if (req.method === "POST" && url.pathname === "/tools/execute/GMAIL_SEND_EMAIL") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ successful: true, data: { echoed: body.arguments } }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no stub route" }));
    },
  });
  const oldBase = process.env.COMPOSIO_BASE_URL;
  process.env.COMPOSIO_BASE_URL = base;
  try {
    const client = new ComposioClient("ak_test_123");
    const all = await client.listTools({});
    assert.equal(all.length, 2);
    assert.equal(all[0].app, "gmail");
    const gmail = await client.listTools({ search: "email" });
    assert.deepEqual(gmail.map(t => t.slug), ["GMAIL_SEND_EMAIL"]);
    const scoped = await client.listTools({ app: "github" });
    assert.deepEqual(scoped.map(t => t.slug), ["GITHUB_STAR_REPO"]);
    assert.ok(seen.keys.every(k => k === "ak_test_123"), "API key travels as x-api-key header");
    assert.ok(seen.paths.some(p => p.startsWith("GET /tools?")), "list hits GET /tools");

    const out = await client.executeTool({ toolSlug: "GMAIL_SEND_EMAIL", args: { to: "a@b.c" } });
    assert.equal(out.truncated, false);
    assert.deepEqual(out.result.data.echoed, { to: "a@b.c" });
    await assert.rejects(() => client.executeTool({ toolSlug: "../evil" }), /slug/i);
    await assert.rejects(() => client.executeTool({ toolSlug: "GMAIL_SEND_EMAIL", args: [1] }), /object/i);
  } finally {
    if (oldBase === undefined) delete process.env.COMPOSIO_BASE_URL;
    else process.env.COMPOSIO_BASE_URL = oldBase;
    await new Promise(r => server.close(r));
  }
});

test("client truncates oversized Composio responses", async () => {
  const { server, base } = await stubComposio({
    route(req, res) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ big: "x".repeat(300_000) }));
    },
  });
  const oldBase = process.env.COMPOSIO_BASE_URL;
  process.env.COMPOSIO_BASE_URL = base;
  try {
    const client = new ComposioClient("ak_test_123");
    const out = await client.executeTool({ toolSlug: "BIG_TOOL", args: {} });
    assert.equal(out.truncated, true);
    assert.ok(out.result.preview.length <= 200_000);
  } finally {
    if (oldBase === undefined) delete process.env.COMPOSIO_BASE_URL;
    else process.env.COMPOSIO_BASE_URL = oldBase;
    await new Promise(r => server.close(r));
  }
});

test("helper installs next to the db helper and the prompt teaches its use", () => {
  const dir = ensureComposioHelper();
  const file = path.join(dir, "opentui-composio");
  assert.ok(fs.existsSync(file));
  assert.ok(fs.readFileSync(file, "utf8").includes("opentui-composio execute"));
  assert.equal(formatComposioPrompt(false), "");
  const prompt = formatComposioPrompt(true);
  assert.match(prompt, /opentui-composio list/);
  assert.match(prompt, /opentui-composio execute/);
  assert.match(prompt, /API key/);
});

test("bridge works end-to-end: key setup, browse, execute, auth and audit", async () => {
  resetComposioKeyCache();
  const root = tmp("opentui-cx-e2e-");
  const tools = [
    { slug: "GMAIL_SEND_EMAIL", name: "Send email", toolkit: { slug: "gmail" }, description: "Sends an email" },
    { slug: "SLACK_SEND_MESSAGE", name: "Send message", toolkit: { slug: "slack" }, description: "Posts a message" },
  ];
  const stub = await stubComposio({
    route(req, res, url, body) {
      if (req.method === "GET" && url.pathname === "/tools") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(tools));
        return;
      }
      if (req.method === "POST" && url.pathname.startsWith("/tools/execute/")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ successful: true, data: { slug: url.pathname.split("/").pop(), got: body } }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "no stub route" }));
    },
  });
  const oldBase = process.env.COMPOSIO_BASE_URL;
  process.env.COMPOSIO_BASE_URL = stub.base;
  const { server, agentDbToken } = createServer({ cli: "open", cwd: root, uiRoot: path.join(__dirname, "..", "public") });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await new Promise(r => ws.on("open", r));
  try {
    ws.send(JSON.stringify({ type: "openWorkspace", dir: root }));
    await waitFor(ws, m => m.type === "workspaceOpened");
    ws.send(JSON.stringify({ type: "composioStatus" }));
    assert.equal((await waitFor(ws, m => m.type === "composioStatus")).configured, false);

    ws.send(JSON.stringify({ type: "composioSetKey", apiKey: "  " }));
    assert.match((await waitFor(ws, m => m.type === "composioError")).message, /required/i);

    ws.send(JSON.stringify({ type: "composioSetKey", apiKey: "ak_e2e" }));
    assert.equal((await waitFor(ws, m => m.type === "composioStatus")).configured, true);

    ws.send(JSON.stringify({ type: "composioTestKey" }));
    const tested = await waitFor(ws, m => m.type === "composioTestResult");
    assert.equal(tested.ok, true);

    ws.send(JSON.stringify({ type: "composioTools", search: "slack", requestId: 7 }));
    const listed = await waitFor(ws, m => m.type === "composioTools" && m.requestId === 7);
    assert.deepEqual(listed.tools.map(t => t.slug), ["SLACK_SEND_MESSAGE"]);

    const tokenFor = (s) => agentDbTokenFor(agentDbToken, s);
    const call = async (route, opts = {}) => {
      const { method = "GET", body, token = tokenFor("s_cx"), session = "s_cx" } = opts;
      const res = await fetch(base + route, {
        method,
        headers: {
          "content-type": "application/json",
          "x-opentui-token": token,
          "x-opentui-session": session,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };

    const status = await call("/agent-composio/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.toolsAvailable, true);

    const anon = await call("/agent-composio/tools", { token: "nope" });
    assert.equal(anon.status, 401);
    const cross = await call("/agent-composio/tools", { token: tokenFor("s_other"), session: "s_cx" });
    assert.equal(cross.status, 401);

    const listed2 = await call("/agent-composio/tools?search=gmail");
    assert.equal(listed2.status, 200);
    assert.deepEqual(listed2.body.tools.map(t => t.slug), ["GMAIL_SEND_EMAIL"]);

    const exec = await call("/agent-composio/execute", {
      method: "POST", session: "s_exec1",
      token: tokenFor("s_exec1"),
      body: { toolSlug: "GMAIL_SEND_EMAIL", arguments: { to: "a@b.c", password: "supersecret" } },
    });
    assert.equal(exec.status, 200);
    assert.equal(exec.body.truncated, false);
    assert.equal(exec.body.result.data.slug, "GMAIL_SEND_EMAIL");

    const fast = await call("/agent-composio/execute", {
      method: "POST", session: "s_exec1",
      token: tokenFor("s_exec1"),
      body: { toolSlug: "GMAIL_SEND_EMAIL", arguments: {} },
    });
    assert.equal(fast.status, 429);

    const badSlug = await call("/agent-composio/execute", {
      method: "POST", session: "s_exec2",
      token: tokenFor("s_exec2"),
      body: { toolSlug: "../etc/passwd", arguments: {} },
    });
    assert.equal(badSlug.status, 400);

    const logPath = path.join(root, ".opentui", "composio.log");
    const log = fs.readFileSync(logPath, "utf8");
    assert.ok(log.includes('"op":"execute"'), "executions are audited");
    assert.ok(!log.includes("supersecret"), "audit redacts credential-shaped args");
    assert.ok(log.includes("[REDACTED]"), "redaction marker is recorded instead");
    assert.ok(!log.includes("ak_e2e"), "audit never carries the API key");

    ws.send(JSON.stringify({ type: "composioClearKey" }));
    assert.equal((await waitFor(ws, m => m.type === "composioStatus")).configured, false);
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
    await new Promise(r => stub.server.close(r));
    if (oldBase === undefined) delete process.env.COMPOSIO_BASE_URL;
    else process.env.COMPOSIO_BASE_URL = oldBase;
  }
});
