// Live preview: static /workspace/preview route, localhost dev-server proxy,
// and DOM ("dom") references attached to chat messages. Run: npm test
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const zlib = require("node:zlib");
const WebSocket = require("ws");
const { WebSocketServer } = require("ws");
const { createServer } = require("../out/server");

// Keep test runs out of the real ~/.opentui app cache.
process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-appcache-preview-"));

function fakeCli(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-cli-"));
  const file = path.join(dir, "fake-open.sh");
  fs.writeFileSync(file, "#!/bin/sh\n" + body + "\n");
  fs.chmodSync(file, 0o755);
  return file;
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

async function boot(root, cli = "open") {
  const { server } = createServer({ cli, cwd: root, port: 0, uiRoot: path.join(__dirname, "..", "public") });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await new Promise(r => ws.on("open", r));
  ws.send(JSON.stringify({ type: "openWorkspace", dir: root }));
  await once(ws, "workspaceOpened");
  return { server, ws, base: `http://127.0.0.1:${server.address().port}` };
}

test("static live preview serves files, injects the picker and blocks traversal", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-preview-"));
  fs.writeFileSync(path.join(root, "index.html"),
    '<!doctype html><html><head><title>demo</title></head><body><h1>hi</h1></body></html>');
  fs.mkdirSync(path.join(root, "assets"));
  fs.writeFileSync(path.join(root, "assets", "app.js"), "console.log('hi');");
  fs.writeFileSync(path.join(root, "style.css"), "body{color:#111}");
  fs.writeFileSync(path.join(root, "secret.txt"), "outside-context");
  const { server, ws, base } = await boot(root);
  try {
    const html = await fetch(`${base}/workspace/preview/`);
    assert.equal(html.status, 200);
    assert.match(html.headers.get("content-type") ?? "", /text\/html/);
    const htmlBody = await html.text();
    assert.ok(htmlBody.includes("inspect-client.js"), "picker must be injected into HTML");
    assert.ok(htmlBody.includes("<h1>hi</h1>"));

    const js = await fetch(`${base}/workspace/preview/assets/app.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get("content-type") ?? "", /javascript/);

    const css = await fetch(`${base}/workspace/preview/style.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get("content-type") ?? "", /text\/css/);

    const traversal = await fetch(`${base}/workspace/preview/..%2Fsecret.txt`);
    assert.equal(traversal.status, 404, "encoded traversal must be refused");

    const missing = await fetch(`${base}/workspace/preview/nope.html`);
    assert.equal(missing.status, 404);
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
  }
});

test("localhost proxy rewrites HTML, strips frame guards and rejects bad ports", async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === "/data.json") { res.writeHead(200, { "Content-Type": "application/json" }); res.end('{"ok":true}'); return; }
    res.writeHead(200, { "Content-Type": "text/html", "X-Frame-Options": "DENY" });
    res.end('<html><head><link rel="stylesheet" href="/style.css"></head>' +
      '<body><a href="/next">go</a><script src="/app.js"></script></body></html>');
  });
  await new Promise(r => upstream.listen(0, "127.0.0.1", r));
  const upstreamPort = upstream.address().port;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-proxy-"));
  fs.writeFileSync(path.join(root, "README.md"), "# demo");
  const { server, ws, base } = await boot(root);
  try {
    const res = await fetch(`${base}/workspace/proxy/${upstreamPort}/`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.ok(body.includes(`/workspace/proxy/${upstreamPort}/style.css`), "absolute href must be rewritten");
    assert.ok(body.includes(`/workspace/proxy/${upstreamPort}/app.js`), "absolute src must be rewritten");
    assert.ok(body.includes("inspect-client.js"), "picker must be injected");
    assert.equal(res.headers.get("x-frame-options"), null, "frame guard must be stripped");

    const json = await fetch(`${base}/workspace/proxy/${upstreamPort}/data.json`);
    assert.equal(await json.text(), '{"ok":true}', "non-HTML bodies pass through untouched");

    const badPort = await fetch(`${base}/workspace/proxy/70000/`);
    assert.equal(badPort.status, 400);

    const dead = await fetch(`${base}/workspace/proxy/59999/`);
    assert.equal(dead.status, 502);
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
    await new Promise(r => upstream.close(r));
  }
});

test("localhost proxy rewrites module specifiers without corrupting literals, CSS urls and gzip HTML", async () => {
  const upstream = http.createServer((req, res) => {
    if (req.url === "/main.js") {
      res.writeHead(200, { "Content-Type": "application/javascript" });
      res.end([
        'import React from "/node_modules/.vite/deps/react.js?v=1";',
        'import "/index.css";',
        'const lazy = () => import("/Lazy.tsx");',
        'export { shared } from "/shared.js";',
        'const csv = sub.name.replace(/"/g, \'""\');',
        'const label = "see /docs";',
        'fetch("/api/data");',
      ].join("\n"));
      return;
    }
    if (req.url === "/style.css") {
      res.writeHead(200, { "Content-Type": "text/css" });
      res.end('body{background:url(/bg.png)}@font-face{src:url("/f.woff2")}');
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip" });
    res.end(zlib.gzipSync('<html><head><link rel="stylesheet" href="/a.css"></head>' +
      '<body><script src="/main.js"></script></body></html>'));
  });
  await new Promise(r => upstream.listen(0, "127.0.0.1", r));
  const upstreamPort = upstream.address().port;
  const prefix = `/workspace/proxy/${upstreamPort}`;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-proxy-rewrite-"));
  fs.writeFileSync(path.join(root, "README.md"), "# demo");
  const { server, ws, base } = await boot(root);
  try {
    const js = await (await fetch(`${base}${prefix}/main.js`)).text();
    assert.ok(js.includes(`from "${prefix}/node_modules/.vite/deps/react.js?v=1"`), "static import rewritten");
    assert.ok(js.includes(`import "${prefix}/index.css"`), "side-effect import rewritten");
    assert.ok(js.includes(`import("${prefix}/Lazy.tsx")`), "dynamic import rewritten");
    assert.ok(js.includes(`from "${prefix}/shared.js"`), "re-export rewritten");
    assert.ok(js.includes(`replace(/"/g, '""')`), "regex literal must stay intact");
    assert.ok(js.includes('"see /docs"'), "plain string literals must stay intact");
    assert.ok(js.includes('fetch("/api/data")'), "non-module URLs must stay intact");

    const css = await (await fetch(`${base}${prefix}/style.css`)).text();
    assert.ok(css.includes(`url(${prefix}/bg.png)`), "unquoted css url rewritten");
    assert.ok(css.includes(`url("${prefix}/f.woff2")`), "quoted css url rewritten");

    const htmlRes = await fetch(`${base}${prefix}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("content-encoding"), null, "gzip must be decoded");
    const html = await htmlRes.text();
    assert.ok(html.includes(`href="${prefix}/a.css"`), "html asset rewritten after decode");
    assert.ok(html.includes(`src="${prefix}/main.js"`), "html script rewritten after decode");
    assert.ok(html.includes('src="/inspect-client.js"'), "picker stays on the host origin");
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
    await new Promise(r => upstream.close(r));
  }
});

test("Vite HMR socket opened at the origin root reaches the previewed dev server", async () => {
  const upstream = http.createServer((req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" });
    res.end("<html><body>ok</body></html>");
  });
  const upstreamWss = new WebSocketServer({ server: upstream });
  upstreamWss.on("connection", (socket, req) => {
    if (String(req.headers["sec-websocket-protocol"] ?? "").includes("vite-hmr")) {
      socket.send('{"type":"connected"}');
    }
  });
  await new Promise(r => upstream.listen(0, "127.0.0.1", r));
  const upstreamPort = upstream.address().port;

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-proxy-hmr-"));
  fs.writeFileSync(path.join(root, "README.md"), "# demo");
  const { server, ws, base } = await boot(root);
  try {
    await fetch(`${base}/workspace/proxy/${upstreamPort}/`);
    const hmr = new WebSocket(`ws://127.0.0.1:${server.address().port}/?token=test`, ["vite-hmr"]);
    const message = await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("timeout waiting for HMR message")), 4000);
      hmr.on("message", (data) => { clearTimeout(t); resolve(String(data)); });
      hmr.on("error", (err) => { clearTimeout(t); reject(err); });
    });
    assert.equal(message, '{"type":"connected"}');
    assert.equal(hmr.protocol, "vite-hmr");
    hmr.close();
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
    upstreamWss.close();
    await new Promise(r => upstream.close(r));
  }
});

test("dom refs are stored, reach the prompt and skip tree validation", async () => {
  if (process.platform === "win32") return; // sh fake CLI
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-domrefs-"));
  fs.writeFileSync(path.join(root, "index.html"), "<button id='save'>Save</button>");

  const cli = fakeCli(
    `case "$*" in\n` +
    `  *"Target these exact elements"*) echo '{"type":"token","text":"dom-ok"}' ;;\n` +
    `  *) echo '{"type":"token","text":"dom-missing"}' ;;\n` +
    `esac`
  );
  const { server, ws } = await boot(root, cli);
  try {
    ws.send(JSON.stringify({ type: "newSession" }));
    const sid = (await once(ws, "sessionCreated")).session.id;
    const tokens = [];
    const done = new Promise((resolve) => {
      const on = (raw) => {
        const m = JSON.parse(raw);
        if (m.type === "token" && m.sessionId === sid) tokens.push(m.text);
        if (m.type === "streamEnd" && m.sessionId === sid) { ws.off("message", on); resolve(); }
      };
      ws.on("message", on);
    });
    ws.send(JSON.stringify({
      type: "send", text: "wire this button", model: "", preset: "", sessionId: sid,
      refs: [
        { path: "button#save", kind: "dom", label: "Save" },
        { path: "../../etc/passwd", kind: "dom" },
      ],
    }));
    await done;
    assert.equal(tokens.join(""), "dom-ok", "dom refs must reach the prompt");

    ws.send(JSON.stringify({ type: "getSession", sessionId: sid }));
    const session = (await once(ws, "sessionState")).session;
    const user = session.messages.find(m => m.role === "user");
    assert.deepEqual(user.refs, [
      { path: "button#save", kind: "dom", label: "Save" },
    ], "dom selectors are sanitized, not tree-validated");
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
  }
});
