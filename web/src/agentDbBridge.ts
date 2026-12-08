/**
 * Agent database bridge.
 *
 * The agent CLI never receives database credentials. Instead the host starts a
 * loopback HTTP bridge (routes live in server.ts) and puts a tiny `opentui-db`
 * helper on the spawned CLI's PATH. The helper calls the bridge with a random
 * per-host token; the bridge enforces:
 *   - the connection opted in via `agentAccess`;
 *   - read-only statements only;
 *   - row limits and a local-only socket;
 *   - an audit log in `<workspace>/.opentui/agent-db.log`.
 */
import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import { cacheDir } from "./appCache";
import type { AgentDbConnection } from "./database";

/**
 * Derives the bridge token for one session from the host's per-process
 * master secret. Tokens are session-bound: a token minted for session A is
 * useless with session B's id, so a leaked token cannot be replayed under a
 * different identity and audit records cannot be spoofed to another session.
 * Stateless (HMAC) so no token registry can leak or go stale.
 */
export function agentDbTokenFor(master: string, sessionId: string): string {
  return crypto.createHmac("sha256", String(master)).update(String(sessionId)).digest("hex");
}

/** Constant-time check of a presented session token. */
export function verifyAgentDbToken(master: string, sessionId: string, got: unknown): boolean {
  const session = String(sessionId ?? "");
  if (!session || !master) return false;
  const expected = Buffer.from(agentDbTokenFor(master, session), "utf8");
  const actual = Buffer.from(String(got ?? ""), "utf8");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const HELPER = `#!/usr/bin/env node
"use strict";
const base = String(process.env.OPENTUI_DB_URL || "").replace(/\\/+$/, "");
const token = String(process.env.OPENTUI_DB_TOKEN || "");
const session = String(process.env.OPENTUI_DB_SESSION || "");
if (!base || !token) {
  console.error("opentui-db: the OpenTUI agent bridge is not configured.");
  process.exit(1);
}
function fail(message, code = 1) {
  console.error("opentui-db: " + message);
  process.exit(code);
}
async function call(method, route, body) {
  const controller = typeof AbortSignal !== "undefined" && AbortSignal.timeout
    ? AbortSignal.timeout(45000) : undefined;
  let res;
  try {
    res = await fetch(base + route, {
      method,
      headers: {
        "content-type": "application/json",
        "x-opentui-token": token,
        "x-opentui-session": session,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller,
    });
  } catch (err) {
    fail("cannot reach the OpenTUI host: " + (err && err.message ? err.message : err));
  }
  const text = await res.text();
  let data;
  try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
  if (!res.ok) fail(data.error || data.message || ("host returned HTTP " + res.status));
  return data;
}
function takeFlag(name) {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  return args.splice(i, 2)[1];
}
const args = process.argv.slice(2);
const cmd = args.shift();
const limit = takeFlag("--limit");
const catalog = takeFlag("--catalog");
async function main() {
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log([
      "Usage:",
      "  opentui-db list",
      "  opentui-db schema <connectionId>",
      "  opentui-db query <connectionId> <SQL or MongoDB JSON> [--limit N] [--catalog NAME]",
      "",
      "Only connections enabled for agent access and read-only queries are accepted.",
    ].join("\\n"));
    return;
  }
  if (cmd === "list") {
    console.log(JSON.stringify(await call("GET", "/agent-db/list"), null, 2));
    return;
  }
  if (cmd === "schema") {
    const connectionId = args.shift();
    if (!connectionId) fail("schema needs a connection id (see 'opentui-db list').");
    console.log(JSON.stringify(await call("POST", "/agent-db/schema", { connectionId, session }), null, 2));
    return;
  }
  if (cmd === "query") {
    const connectionId = args.shift();
    if (!connectionId) fail("query needs a connection id (see 'opentui-db list').");
    const sql = args.join(" ").trim();
    if (!sql) fail("query needs a SQL statement or MongoDB JSON object.");
    const body = { connectionId, sql, session };
    if (limit !== undefined) body.limit = Number(limit) || undefined;
    if (catalog !== undefined) body.catalog = catalog;
    console.log(JSON.stringify(await call("POST", "/agent-db/query", body), null, 2));
    return;
  }
  fail("unknown command: " + cmd + " (try 'opentui-db help')");
}
main().catch((err) => fail(err && err.message ? err.message : String(err)));
`;

const WINDOWS_WRAPPER = `@echo off\r\nnode "%~dp0opentui-db" %*\r\n`;

/** Writes the helper into the app cache and returns the directory to prepend to PATH. */
export function ensureAgentDbHelper(): string {
  const dir = path.join(cacheDir(), "bin");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "opentui-db");
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== HELPER) {
      fs.writeFileSync(file, HELPER, { mode: 0o755 });
    }
    fs.chmodSync(file, 0o755);
  } catch { /* best effort; the helper may be read-only on exotic FS */ }
  if (process.platform === "win32") {
    try { fs.writeFileSync(path.join(dir, "opentui-db.cmd"), WINDOWS_WRAPPER, { mode: 0o755 }); } catch { /* best effort */ }
  }
  return dir;
}

/** Environment overrides for one agent run; OpenProcess merges these over process.env. */
export function agentDbEnv(baseUrl: string, token: string, sessionId: string): NodeJS.ProcessEnv {
  const dir = ensureAgentDbHelper();
  const pathParts = [dir, path.dirname(process.execPath), process.env.PATH || ""].filter(Boolean);
  return {
    PATH: pathParts.join(path.delimiter),
    OPENTUI_DB_URL: baseUrl,
    OPENTUI_DB_TOKEN: token,
    OPENTUI_DB_SESSION: sessionId,
  };
}

/** Prompt section that teaches the agent how to use the bridge. */
export function formatAgentDbPrompt(connections: AgentDbConnection[]): string {
  if (!connections.length) return "";
  const lines = [
    "Database access (read-only):",
    "The user connected databases in OpenTUI. Use the `opentui-db` command already on PATH; it hides credentials and only runs read-only queries.",
    "- `opentui-db list` — list agent-enabled connections.",
    "- `opentui-db schema <connectionId>` — tables/collections and columns.",
    "- `opentui-db query <connectionId> <SQL or MongoDB JSON> --limit 50` — run a read-only query.",
    "Writes and multi-statement SQL are rejected. Never ask for or print credentials. Available connections:",
    ...connections.map((c) => {
      const db = c.database ? ` · ${c.database}` : "";
      return `- ${c.id} — ${c.name} (${c.label}${db}${c.readOnly ? ", read-only" : ""})`;
    }),
  ];
  return lines.join("\n");
}

/** Appends one audit record; query text is truncated and credentials never logged. */
export async function appendAgentDbAudit(root: string | null, entry: Record<string, unknown>): Promise<void> {
  if (!root) return;
  const dir = path.join(root, ".opentui");
  const file = path.join(dir, "agent-db.log");
  try {
    await fs.promises.mkdir(dir, { recursive: true });
    const stat = await fs.promises.stat(file).catch(() => null);
    if (stat && stat.size > 2 * 1024 * 1024) {
      const old = `${file}.1`;
      await fs.promises.unlink(old).catch(() => {});
      await fs.promises.rename(file, old).catch(() => {});
    }
    const record = { ts: new Date().toISOString(), ...entry };
    await fs.promises.appendFile(file, JSON.stringify(record) + "\n", { mode: 0o600 });
  } catch { /* auditing must never break a query */ }
}
