/**
 * Agent-facing half of the Composio bridge.
 *
 * The CLI agent never sees the Composio API key. The host puts a tiny
 * `opentui-composio` helper on the spawned CLI's PATH; the helper calls the
 * loopback bridge with a per-session token the host minted for that run.
 * The bridge enforces: local-only socket, session-bound token, tool-slug
 * charset, JSON-object arguments, response caps, a per-session cooldown, and
 * a redacted audit log in `<workspace>/.opentui/composio.log`.
 */
import * as fs from "fs";
import * as path from "path";
import { cacheDir } from "./appCache";
import type { ComposioToolSummary } from "./composio";

const HELPER = `#!/usr/bin/env node
"use strict";
const base = String(process.env.OPENTUI_COMPOSIO_URL || "").replace(/\\/+$/, "");
const token = String(process.env.OPENTUI_COMPOSIO_TOKEN || "");
const session = String(process.env.OPENTUI_COMPOSIO_SESSION || "");
if (!base || !token) {
  console.error("opentui-composio: the OpenTUI Composio bridge is not configured.");
  process.exit(1);
}
function fail(message, code = 1) {
  console.error("opentui-composio: " + message);
  process.exit(code);
}
async function call(method, route, body) {
  const controller = typeof AbortSignal !== "undefined" && AbortSignal.timeout
    ? AbortSignal.timeout(90000) : undefined;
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
const search = takeFlag("--search");
const app = takeFlag("--app");
const limit = takeFlag("--limit");
const account = takeFlag("--connected-account");
const userId = takeFlag("--user-id");
async function main() {
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log([
      "Usage:",
      "  opentui-composio status",
      "  opentui-composio list [--search QUERY] [--app TOOLKIT_SLUG] [--limit N]",
      "  opentui-composio execute <TOOL_SLUG> '<JSON object>' [--connected-account ID] [--user-id ID]",
      "",
      "Runs Composio managed tools through the OpenTUI host. The host holds",
      "the API key; executions are attributed to your session and audited.",
    ].join("\\n"));
    return;
  }
  if (cmd === "status") {
    console.log(JSON.stringify(await call("GET", "/agent-composio/status"), null, 2));
    return;
  }
  if (cmd === "list") {
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    if (app) params.set("app", app);
    if (limit) params.set("limit", limit);
    const qs = params.toString();
    console.log(JSON.stringify(await call("GET", "/agent-composio/tools" + (qs ? "?" + qs : "")), null, 2));
    return;
  }
  if (cmd === "execute") {
    const toolSlug = args.shift();
    if (!toolSlug) fail("execute needs a tool slug (see 'opentui-composio list').");
    const rawArgs = args.join(" ").trim() || "{}";
    let parsed;
    try { parsed = JSON.parse(rawArgs); } catch { fail("execute needs a JSON object as arguments."); }
    const body = { toolSlug, arguments: parsed };
    if (account) body.connectedAccountId = account;
    if (userId) body.userId = userId;
    console.log(JSON.stringify(await call("POST", "/agent-composio/execute", body), null, 2));
    return;
  }
  fail("unknown command: " + cmd + " (try 'opentui-composio help')");
}
main().catch((err) => fail(err && err.message ? err.message : String(err)));
`;

const WINDOWS_WRAPPER = `@echo off\r\nnode "%~dp0opentui-composio" %*\r\n`;

/** Writes the helper into the app cache and returns the directory to prepend to PATH. */
export function ensureComposioHelper(): string {
  const dir = path.join(cacheDir(), "bin");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "opentui-composio");
  try {
    if (!fs.existsSync(file) || fs.readFileSync(file, "utf8") !== HELPER) {
      fs.writeFileSync(file, HELPER, { mode: 0o755 });
    }
    fs.chmodSync(file, 0o755);
  } catch { /* best effort; the helper may be read-only on exotic FS */ }
  if (process.platform === "win32") {
    try { fs.writeFileSync(path.join(dir, "opentui-composio.cmd"), WINDOWS_WRAPPER, { mode: 0o755 }); } catch { /* best effort */ }
  }
  return dir;
}

/** Environment overrides for one agent run; OpenProcess merges these over process.env. */
export function composioEnv(baseUrl: string, token: string, sessionId: string): NodeJS.ProcessEnv {
  const dir = ensureComposioHelper();
  const pathParts = [dir, path.dirname(process.execPath), process.env.PATH || ""].filter(Boolean);
  return {
    PATH: pathParts.join(path.delimiter),
    OPENTUI_COMPOSIO_URL: baseUrl,
    OPENTUI_COMPOSIO_TOKEN: token,
    OPENTUI_COMPOSIO_SESSION: sessionId,
  };
}

/** Prompt section that teaches the agent how to reach managed tools. */
export function formatComposioPrompt(configured: boolean, tools: ComposioToolSummary[] = []): string {
  if (!configured) return "";
  const lines = [
    "Composio managed tools:",
    "The user connected Composio in OpenTUI. Use the `opentui-composio` command already on PATH to run managed integration tools (Gmail, GitHub, Slack, …). The host holds the API key; executions are attributed to your session and audited.",
    "- `opentui-composio status` — check the bridge.",
    "- `opentui-composio list [--search QUERY] [--app TOOLKIT_SLUG] [--limit N]` — find tool slugs.",
    "- `opentui-composio execute <TOOL_SLUG> '<JSON object>' [--connected-account ID] [--user-id ID]` — run one tool.",
    "Pass the smallest arguments the tool needs. Never ask for or print API keys.",
  ];
  if (tools.length) {
    lines.push("Some available tools:");
    for (const t of tools.slice(0, 12)) lines.push(`- ${t.slug}${t.app ? ` (${t.app})` : ""}${t.description ? ` — ${t.description}` : ""}`);
  }
  return lines.join("\n");
}
