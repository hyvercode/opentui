// Database manager + connection protocol tests. Run: npm test
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseManager, isReadOnlySql, isAgentReadOnlySql, assertReadOnlyMongoQuery, jsonSafe } = require("../out/database");
const { createServer } = require("../out/server");
const WebSocket = require("ws");

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function useCache() {
  const dir = tmp("opentui-dbcache-");
  process.env.OPENTUI_CACHE_DIR = dir;
  return dir;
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

test("read-only SQL detection accepts queries and rejects writes / multi-statements", () => {
  assert.equal(isReadOnlySql("SELECT * FROM users"), true);
  assert.equal(isReadOnlySql("  with x as (select 1) select * from x;"), true);
  assert.equal(isReadOnlySql("EXPLAIN SELECT 1"), true);
  assert.equal(isReadOnlySql("PRAGMA table_info(users)"), true);
  assert.equal(isReadOnlySql("/* hi */ SELECT 1 -- trailing"), true);
  assert.equal(isReadOnlySql("INSERT INTO users VALUES (1)"), false);
  assert.equal(isReadOnlySql("UPDATE users SET x = 1"), false);
  assert.equal(isReadOnlySql("SELECT 1; DELETE FROM users"), false);
  // A quoted semicolon is not a statement boundary.
  assert.equal(isReadOnlySql("SELECT ';' AS semi"), true);
});

test("agent SQL guard rejects writes hidden inside CTEs, INTO and PRAGMA assignments", () => {
  assert.equal(isAgentReadOnlySql("SELECT * FROM users"), true);
  assert.equal(isAgentReadOnlySql("WITH x AS (SELECT 1) SELECT * FROM x"), true);
  assert.equal(isAgentReadOnlySql("SELECT 'delete from users' AS note"), true);
  assert.equal(isAgentReadOnlySql("SHOW CREATE TABLE users"), true);
  assert.equal(isAgentReadOnlySql("WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x"), false);
  assert.equal(isAgentReadOnlySql("SELECT * INTO backup FROM users"), false);
  assert.equal(isAgentReadOnlySql("SELECT 1; UPDATE users SET x = 1"), false);
  // Comments inside a string must not hide a second statement from the guard.
  assert.equal(isAgentReadOnlySql("SELECT '/*' ; DELETE FROM users; -- '*/'"), false);
  assert.equal(isAgentReadOnlySql("PRAGMA journal_mode = WAL"), false);
  // Backslash is literal in standard strings: a quote after a backslash still
  // ends the string, so writes hidden behind a phantom string are rejected…
  assert.equal(isAgentReadOnlySql("WITH x AS (SELECT 'a\\' ) DELETE FROM users -- ') SELECT 1"), false);
  assert.equal(isAgentReadOnlySql("SELECT 'a\\' ; DROP TABLE t; -- '"), false);
  // …while ordinary backslash content without hidden code still passes.
  assert.equal(isAgentReadOnlySql("SELECT 'a\\\\b' AS path"), true);
  assert.doesNotThrow(() => assertReadOnlyMongoQuery('{"operation":"find","find":"users"}'));
  assert.throws(() => assertReadOnlyMongoQuery('{"operation":"deleteMany"}'), /read-only/);
  assert.throws(() => assertReadOnlyMongoQuery('{"operation":"aggregate","aggregate":"users","pipeline":[{"$out":"x"}]}'), /\$out/);
  assert.throws(() => assertReadOnlyMongoQuery('{"aggregate":"users","pipeline":[{"$function":{}}]}'), /\$function/);
});

test("jsonSafe normalizes dates, buffers, bigints and nested objects", () => {
  assert.equal(jsonSafe(10n), "10");
  assert.equal(jsonSafe(new Date("2020-01-02T03:04:05Z")), "2020-01-02T03:04:05.000Z");
  assert.equal(jsonSafe(Buffer.from([1, 2])), "0x0102");
  assert.deepEqual(jsonSafe({ a: 1n, b: [2n] }), { a: "1", b: ["2"] });
  assert.equal(jsonSafe(null), null);
});

test("SQLite connection round-trip: create, query, schema, read-only", async () => {
  useCache();
  const root = tmp("opentui-dbroot-");
  const db = new DatabaseManager(() => root);
  try {
    const info = await db.upsert({ type: "sqlite", name: "Local", file: "data.db" });
    assert.equal(info.type, "sqlite");
    assert.equal(info.connected, false);
    assert.equal(info.hasPassword, false);
    assert.ok(info.id.startsWith("db_"));

    const conn = await db.connect(info.id);
    assert.equal(conn.id, info.id);
    assert.equal(conn.connection.connected, true);
    assert.match(conn.serverVersion, /SQLite/);

    await db.query(info.id, "CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT, age INTEGER)");
    await db.query(info.id, "INSERT INTO users(name, age) VALUES ('ann', 30), ('bob', 41), ('cy', 25)");

    const all = await db.query(info.id, "SELECT * FROM users ORDER BY id");
    assert.deepEqual(all.columns, ["id", "name", "age"]);
    assert.equal(all.rowCount, 3);
    assert.deepEqual(all.rows[0], [1, "ann", 30]);

    const limited = await db.query(info.id, "SELECT * FROM users ORDER BY id", { limit: 2 });
    assert.equal(limited.rows.length, 2);
    assert.equal(limited.truncated, true);

    const schema = await db.schema(info.id);
    const users = schema.objects.find(o => o.name === "users");
    assert.ok(users, "users table is listed");
    assert.equal(users.kind, "table");
    assert.deepEqual(users.columns.map(c => c.name), ["id", "name", "age"]);
    assert.equal(users.columns[0].primary, true);

    // Every catalog the server exposes is reported; SQLite has exactly one.
    assert.ok(Array.isArray(schema.databases) && schema.databases.length === 1);
    assert.equal(schema.databases[0].name, "data.db");
    assert.equal(schema.databases[0].current, true);
    assert.equal(schema.objects[0].catalog, "data.db", "objects carry their catalog");

    // Browsing the catalog's own node returns its objects; unknown ones reject.
    const own = await db.catalogObjects(info.id, "data.db");
    assert.equal(own.database, "data.db");
    assert.ok(own.objects.some(o => o.name === "users"));
    await assert.rejects(() => db.catalogObjects(info.id, "nope"), /Unknown database/);

    // Switching the config to read-only closes the old handle; a write is then
    // rejected by the driver itself.
    await db.disconnect(info.id);
    await db.upsert({ id: info.id, type: "sqlite", file: "data.db", readOnly: true });
    await db.connect(info.id);
    await assert.rejects(
      () => db.query(info.id, "INSERT INTO users(name) VALUES ('dee')"),
      /read-only|readonly|attempt to write/i,
    );
    // The read-only gate also stops SELECT … INTO and CTE writes, which the
    // plain leading-keyword check used to let through on read-only handles.
    await assert.rejects(() => db.query(info.id, "SELECT * INTO backup FROM users"), /read-only/i);
    await assert.rejects(
      () => db.query(info.id, "WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x"),
      /read-only/i,
    );
    const still = await db.query(info.id, "SELECT COUNT(*) AS n FROM users");
    assert.deepEqual(still.rows, [[3]]);

    const removed = await db.remove(info.id);
    assert.equal(removed.length, 0);
  } finally {
    await db.closeAll();
  }
});

test("agentDbBridge session tokens are bound, deterministic and strict", () => {
  const { agentDbTokenFor, verifyAgentDbToken } = require("../out/agentDbBridge");
  const master = "m".repeat(48);
  assert.equal(agentDbTokenFor(master, "s_1"), agentDbTokenFor(master, "s_1"));
  assert.notEqual(agentDbTokenFor(master, "s_1"), agentDbTokenFor(master, "s_2"));
  assert.equal(verifyAgentDbToken(master, "s_1", agentDbTokenFor(master, "s_1")), true);
  assert.equal(verifyAgentDbToken(master, "s_1", agentDbTokenFor(master, "s_2")), false);
  assert.equal(verifyAgentDbToken(master, "s_1", master), false, "master secret alone is not a token");
  assert.equal(verifyAgentDbToken(master, "", agentDbTokenFor(master, "s_1")), false);
  assert.equal(verifyAgentDbToken(master, "s_1", "nope"), false);
  assert.equal(verifyAgentDbToken("", "s_1", "x"), false);
});

test("agent access is opt-in, credential-free and always read-only", async () => {
  useCache();
  const root = tmp("opentui-agentdb-");
  const db = new DatabaseManager(() => root);
  try {
    const info = await db.upsert({ type: "sqlite", name: "Agent DB", file: "agent.db", agentAccess: true });
    await db.connect(info.id);
    await db.query(info.id, "CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT)");
    await db.query(info.id, "INSERT INTO items(label) VALUES ('one'), ('two')");

    const exposed = db.agentConnections();
    assert.equal(exposed.length, 1);
    assert.equal(exposed[0].id, info.id);
    assert.equal(exposed[0].agentAccess, undefined, "cache is password-free and shaped for agents");
    assert.equal("password" in exposed[0], false);

    const result = await db.agentQuery(info.id, "SELECT label FROM items ORDER BY id", { limit: 1 });
    assert.deepEqual(result.rows, [["one"]]);
    assert.equal(result.truncated, true);

    const schema = await db.agentSchema(info.id);
    assert.ok(schema.objects.some((o) => o.name === "items"));

    await assert.rejects(() => db.agentQuery(info.id, "INSERT INTO items(label) VALUES ('nope')"), /read-only/i);
    await assert.rejects(
      () => db.agentQuery(info.id, "WITH x AS (DELETE FROM items RETURNING *) SELECT * FROM x"),
      /read-only/i,
    );

    await db.upsert({ id: info.id, type: "sqlite", name: "Agent DB", file: "agent.db", agentAccess: false });
    assert.equal(db.agentConnections().length, 0);
    await assert.rejects(() => db.agentQuery(info.id, "SELECT 1"), /disabled/i);
    await assert.rejects(() => db.agentSchema(info.id), /disabled/i);
  } finally {
    await db.closeAll();
  }
});

test("connections persist and blank password updates keep the stored secret", async () => {
  useCache();
  const db = new DatabaseManager(() => null);
  const created = await db.upsert({
    type: "postgres", name: "Prod", host: "db.example.com", port: 5432,
    user: "alice", password: "s3cret", database: "app",
  });
  assert.equal(created.hasPassword, true);

  // Undefined password keeps the old one.
  const kept = await db.upsert({ id: created.id, type: "postgres", name: "Prod 2", host: "db.example.com",
    port: 5432, user: "alice", database: "app" });
  assert.equal(kept.name, "Prod 2");
  assert.equal(kept.hasPassword, true);
  assert.equal(kept.password, undefined, "password is never sent to the UI");

  const changed = await db.upsert({ id: created.id, type: "postgres", host: "db.example.com",
    port: 5432, user: "alice", password: "newpass", database: "app" });
  assert.equal(changed.hasPassword, true);

  // A fresh manager sees the same catalog from the app cache.
  const reloaded = new DatabaseManager(() => null);
  const list = await reloaded.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].name, "Prod 2");
  assert.equal(list[0].hasPassword, true);
  assert.equal(list[0].password, undefined);
});

test("unsupported database types are rejected", async () => {
  useCache();
  const db = new DatabaseManager(() => null);
  await assert.rejects(() => db.upsert({ type: "oracle", name: "x" }), /Unsupported database type/);
});

test("database protocol works end-to-end over the WebSocket host", async () => {
  const root = tmp("opentui-dbws-");
  useCache();
  const { server, agentDbToken } = createServer({ cli: "open", cwd: root, uiRoot: path.join(__dirname, "..", "public") });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await new Promise(r => ws.on("open", r));
  try {
    ws.send(JSON.stringify({ type: "ready" }));
    await waitFor(ws, m => m.type === "init");

    ws.send(JSON.stringify({ type: "dbList" }));
    const empty = await waitFor(ws, m => m.type === "dbConnections");
    assert.deepEqual(empty.connections, []);
    assert.ok(Array.isArray(empty.types) && empty.types.includes("sqlite"));

    const savedP = waitFor(ws, m => m.type === "dbConnectionSaved");
    ws.send(JSON.stringify({
      type: "dbUpsertConnection",
      connection: { type: "sqlite", name: "WS SQLite", file: "ws.db" },
    }));
    const saved = await savedP;
    assert.equal(saved.connection.name, "WS SQLite");
    const id = saved.connection.id;

    ws.send(JSON.stringify({ type: "dbConnect", id }));
    const connected = await waitFor(ws, m => m.type === "dbConnected" && m.id === id);
    assert.match(connected.serverVersion, /SQLite/);
    assert.equal(connected.connection.connected, true);
    assert.deepEqual(connected.objects, []);

    const createdP = waitFor(ws, m => m.type === "dbQueryResult" && m.requestId === 1);
    ws.send(JSON.stringify({ type: "dbQuery", id, requestId: 1, sql: "CREATE TABLE notes(body TEXT)" }));
    const created = await createdP;
    assert.equal(created.columns.length, 0);
    assert.match(created.message, /affected 0 row/);

    ws.send(JSON.stringify({ type: "dbQuery", id, requestId: 2, sql: "INSERT INTO notes VALUES ('hello')" }));
    await waitFor(ws, m => m.type === "dbQueryResult" && m.requestId === 2);

    ws.send(JSON.stringify({ type: "dbQuery", id, requestId: 3, sql: "SELECT body FROM notes" }));
    const result = await waitFor(ws, m => m.type === "dbQueryResult" && m.requestId === 3);
    assert.deepEqual(result.columns, ["body"]);
    assert.deepEqual(result.rows, [["hello"]]);
    assert.equal(result.rowCount, 1);
    assert.equal(result.truncated, false);

    ws.send(JSON.stringify({ type: "dbSchema", id }));
    const schema = await waitFor(ws, m => m.type === "dbSchema" && m.id === id);
    assert.ok(schema.objects.some(o => o.name === "notes"));
    assert.equal(schema.database, "ws.db");
    assert.deepEqual(schema.databases, [{ name: "ws.db", current: true }]);

    const errP = waitFor(ws, m => m.type === "dbQueryError" && m.requestId === 4);
    ws.send(JSON.stringify({ type: "dbQuery", id, requestId: 4, sql: "SELECT * FROM nope" }));
    assert.match((await errP).message, /no such table/i);

    // Read-only + agent access over the wire; the bridge hides credentials and
    // re-checks read-only even when the driver itself is writable.
    const roP = waitFor(ws, m => m.type === "dbConnectionSaved" && m.connection.readOnly === true);
    ws.send(JSON.stringify({ type: "dbUpsertConnection", connection: { id, type: "sqlite", name: "WS SQLite", file: "ws.db", readOnly: true, agentAccess: true } }));
    await roP;
    ws.send(JSON.stringify({ type: "dbDisconnect", id }));
    await waitFor(ws, m => m.type === "dbDisconnected" && m.id === id);
    ws.send(JSON.stringify({ type: "dbConnect", id }));
    await waitFor(ws, m => m.type === "dbConnected" && m.id === id);
    ws.send(JSON.stringify({ type: "dbQuery", id, requestId: 5, sql: "INSERT INTO notes VALUES ('blocked')" }));
    const roErr = await waitFor(ws, m => m.type === "dbQueryError" && m.requestId === 5);
    assert.match(roErr.message, /read-only/i);

    const base = `http://127.0.0.1:${server.address().port}`;
    const { agentDbTokenFor } = require("../out/agentDbBridge");
    const bridgeSession = "s_bridge";
    const sessionToken = agentDbTokenFor(agentDbToken, bridgeSession);
    const bridge = async (route, body, token = sessionToken, session = bridgeSession) => {
      const res = await fetch(base + route, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          "x-opentui-token": token,
          "x-opentui-session": session,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };

    const list = await bridge("/agent-db/list");
    assert.equal(list.status, 200);
    assert.equal(list.body.connections.length, 1);
    assert.equal(list.body.connections[0].id, id);
    assert.equal("password" in list.body.connections[0], false);

    const schemaBridge = await bridge("/agent-db/schema", { connectionId: id });
    assert.equal(schemaBridge.status, 200);
    assert.ok(schemaBridge.body.objects.some(o => o.name === "notes"));

    const readBridge = await bridge("/agent-db/query", { connectionId: id, sql: "SELECT body FROM notes", limit: 1 });
    assert.equal(readBridge.status, 200);
    assert.deepEqual(readBridge.body.rows, [["hello"]]);

    const writeBridge = await bridge("/agent-db/query", { connectionId: id, sql: "INSERT INTO notes VALUES ('via-agent')" });
    assert.equal(writeBridge.status, 400);
    assert.match(writeBridge.body.error, /read-only/i);

    const badToken = await bridge("/agent-db/query", { connectionId: id, sql: "SELECT 1" }, "nope");
    assert.equal(badToken.status, 401);

    // Session binding: the master secret alone, a missing session, and a
    // token minted for another session are all rejected.
    const masterDirect = await bridge("/agent-db/query", { connectionId: id, sql: "SELECT 1" }, agentDbToken);
    assert.equal(masterDirect.status, 401);
    const noSession = await bridge("/agent-db/query", { connectionId: id, sql: "SELECT 1" }, sessionToken, "");
    assert.equal(noSession.status, 401);
    const crossSession = await bridge(
      "/agent-db/query", { connectionId: id, sql: "SELECT 1" },
      agentDbTokenFor(agentDbToken, "s_other"), bridgeSession,
    );
    assert.equal(crossSession.status, 401);

    const hidden = waitFor(ws, m => m.type === "dbConnectionSaved" && m.connection.name === "Hidden");
    ws.send(JSON.stringify({ type: "dbUpsertConnection", connection: { type: "sqlite", name: "Hidden", file: "hidden.db", agentAccess: false } }));
    const hiddenConn = await hidden;
    const hiddenQuery = await bridge("/agent-db/query", { connectionId: hiddenConn.connection.id, sql: "SELECT 1" });
    assert.equal(hiddenQuery.status, 400);
    assert.match(hiddenQuery.body.error, /disabled/i);

    // Remove the hidden connection first so the final list is empty.
    const hiddenRemoved = waitFor(ws, m => m.type === "dbConnections" && (m.connections || []).every(c => c.id !== hiddenConn.connection.id));
    ws.send(JSON.stringify({ type: "dbRemoveConnection", id: hiddenConn.connection.id }));
    await hiddenRemoved;

    const removedP = waitFor(ws, m => m.type === "dbConnections" && (m.connections || []).length === 0);
    ws.send(JSON.stringify({ type: "dbRemoveConnection", id }));
    await removedP;
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
  }
});
