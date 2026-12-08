/**
 * Composio managed-tools bridge.
 *
 * Composio (https://backend.composio.dev/api/v3) hosts thousands of managed
 * integration tools (Gmail, GitHub, Slack, …). The host keeps the user's
 * Composio API key machine-local (app cache, mode 0600, never sent to the
 * browser or to agents) and proxies a small, audited subset for agents:
 *
 *   - GET  /agent-composio/status            (bridge token, per session)
 *   - GET  /agent-composio/tools?app=&search=&limit=
 *   - POST /agent-composio/execute { toolSlug, arguments, userId?,
 *                                      connectedAccountId?, version? }
 *
 * Agents reach the bridge through the `opentui-composio` helper (see
 * composioBridge.ts), which carries only a per-session token minted by the
 * host. Direct tool execution needs no approval UI here: every call is
 * attributed to its session in `<workspace>/.opentui/composio.log`.
 */
import * as crypto from "crypto";
import { promises as fs } from "fs";
import * as path from "path";
import { cacheDir } from "./appCache";
import { redactSecrets } from "./collabStore";

export const COMPOSIO_API_BASE = "https://backend.composio.dev/api/v3";
const STORE_FILE = "composio.json";
const LIST_TIMEOUT_MS = 20000;
const EXEC_TIMEOUT_MS = 60000;
const MAX_TOOLS = 100;
const DEFAULT_TOOL_LIMIT = 25;
const MAX_RESPONSE_CHARS = 200_000;
const MAX_AUDIT_ARGS_CHARS = 2000;

const SECRET_KEY = /(api[_-]?key|secret|token|password|passwd|private[_-]?key|access[_-]?key|client[_-]?secret|credentials?|authorization)/i;

/**
 * Deep-scrubs credential-shaped values from structured tool arguments.
 * The shared text redactor targets `KEY=value` prose, not JSON, so object
 * args get their own pass: any value under a sensitive key becomes
 * `[REDACTED]`, at any nesting depth.
 */
function scrubJsonSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrubJsonSecrets);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = SECRET_KEY.test(key) ? "[REDACTED]" : scrubJsonSecrets(val);
  }
  return out;
}

/** Operator override for tests and self-hosted gateways (env only, never from requests). */
export function composioBaseUrl(): string {
  return (process.env.COMPOSIO_BASE_URL || COMPOSIO_API_BASE).replace(/\/+$/, "");
}

export class ComposioError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ComposioError";
    this.status = status;
  }
}

export interface ComposioToolSummary {
  slug: string;
  name: string;
  app: string;
  description: string;
}

const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);

/** Tool slugs are URL path segments: strict charset, no traversal possible. */
export function assertToolSlug(slug: unknown): string {
  const value = String(slug ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value)) {
    throw new ComposioError(`Invalid tool slug: ${value || "(empty)"}.`, 400);
  }
  return value;
}

function assertArgsObject(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new ComposioError("Tool arguments must be a JSON object.", 400);
  }
  return args as Record<string, unknown>;
}

function str(value: unknown, max = 256): string {
  return String(value ?? "").trim().slice(0, max);
}

export interface ComposioClientOptions {
  fetchImpl?: typeof fetch;
}

export class ComposioClient {
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly apiKey: string, opts: ComposioClientOptions = {}) {
    if (!apiKey) throw new ComposioError("Composio API key is not configured.", 400);
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown, timeoutMs = LIST_TIMEOUT_MS): Promise<unknown> {
    const controller = typeof AbortSignal !== "undefined" && AbortSignal.timeout
      ? AbortSignal.timeout(timeoutMs)
      : undefined;
    let res: Response;
    try {
      res = await this.fetchImpl(composioBaseUrl() + path, {
        method,
        headers: {
          "content-type": "application/json",
          "x-api-key": this.apiKey,
          "user-agent": "opentui-composio-bridge/1",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller,
      });
    } catch (err) {
      throw new ComposioError(`Composio request failed: ${errorMessage(err)}`);
    }
    const text = await res.text().catch(() => "");
    let data: unknown = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text.slice(0, 4000) }; }
    if (!res.ok) {
      const detail = data && typeof data === "object"
        ? String((data as Record<string, unknown>).message ?? (data as Record<string, unknown>).error ?? text).slice(0, 500)
        : text.slice(0, 500);
      throw new ComposioError(`Composio error (HTTP ${res.status}): ${detail || res.statusText}`, res.status);
    }
    return data;
  }

  /** Lists tools, optionally scoped to one toolkit slug; search filters locally. */
  async listTools(opts: { app?: string; search?: string; limit?: number } = {}): Promise<ComposioToolSummary[]> {
    const limit = Math.min(MAX_TOOLS, Math.max(1, Math.floor(Number(opts.limit) || DEFAULT_TOOL_LIMIT)));
    const params = new URLSearchParams({ limit: String(limit) });
    const app = str(opts.app, 120);
    if (app) params.set("toolkit_slug", app);
    const raw = await this.call("GET", `/tools?${params.toString()}`, undefined, LIST_TIMEOUT_MS);
    const items = Array.isArray(raw) ? raw : (raw as Record<string, unknown>)?.tools;
    if (!Array.isArray(items)) throw new ComposioError("Unexpected Composio tools response.");
    const query = str(opts.search, 120).toLowerCase();
    const appFilter = app.toLowerCase();
    const out: ComposioToolSummary[] = [];
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const slug = str(rec.slug ?? rec.name, 160);
      if (!slug) continue;
      const summary: ComposioToolSummary = {
        slug,
        name: str(rec.name ?? rec.displayName ?? slug, 160),
        app: str((rec.toolkit as Record<string, unknown> | undefined)?.slug ?? rec.app ?? rec.toolkit_slug ?? "", 120),
        description: str(rec.description, 300),
      };
      // Filter locally as well: servers may ignore unknown query params,
      // and the bridge must never return tools outside the requested scope.
      if (appFilter && summary.app.toLowerCase() !== appFilter) continue;
      if (query) {
        const hay = `${summary.slug} ${summary.name} ${summary.app} ${summary.description}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      out.push(summary);
      if (out.length >= limit) break;
    }
    return out;
  }

  /**
   * Executes one tool. Only a controlled subset of the Composio body is
   * forwarded; credentials always resolve server-side from the stored key.
   */
  async executeTool(opts: {
    toolSlug: unknown; args?: unknown; userId?: unknown; connectedAccountId?: unknown; version?: unknown;
  }): Promise<{ result: unknown; truncated: boolean }> {
    const toolSlug = assertToolSlug(opts.toolSlug);
    const args = opts.args === undefined ? {} : assertArgsObject(opts.args);
    const body: Record<string, unknown> = { arguments: args };
    const userId = str(opts.userId);
    if (userId) body.user_id = userId;
    const account = str(opts.connectedAccountId);
    if (account) body.connected_account_id = account;
    const version = str(opts.version, 64);
    if (version) body.version = version;
    const result = await this.call("POST", `/tools/execute/${toolSlug}`, body, EXEC_TIMEOUT_MS);
    const text = JSON.stringify(result);
    if (text.length > MAX_RESPONSE_CHARS) {
      return {
        result: { truncated: true, preview: text.slice(0, MAX_RESPONSE_CHARS) },
        truncated: true,
      };
    }
    return { result, truncated: false };
  }
}

// ── Machine-local API key store (0600, atomic, never leaves the host) ──

let keyCache: string | null | undefined;
let saveChain: Promise<void> = Promise.resolve();

function storePath(): string {
  return path.join(cacheDir(), STORE_FILE);
}

async function readStore(): Promise<string | null> {
  try {
    const raw = JSON.parse(await fs.readFile(storePath(), "utf8")) as Record<string, unknown>;
    const key = typeof raw.apiKey === "string" ? raw.apiKey.trim() : "";
    return key || null;
  } catch {
    return null;
  }
}

/** Cached key for the hot path; refreshed at startup and on every set/clear. */
export async function loadComposioKey(): Promise<string | null> {
  keyCache = await readStore();
  return keyCache;
}

export function composioConfigured(): boolean {
  return !!keyCache;
}

/** For tests: forget the cache without touching disk. */
export function resetComposioKeyCache(): void {
  keyCache = undefined;
}

export async function setComposioKey(apiKey: unknown): Promise<void> {
  const key = String(apiKey ?? "").trim();
  if (!key || key.length > 4096) throw new ComposioError("Composio API key is required.", 400);
  const run = saveChain.then(async () => {
    const dir = cacheDir();
    await fs.mkdir(dir, { recursive: true });
    const target = storePath();
    const tmp = path.join(dir, `.${STORE_FILE}-${process.pid}-${Date.now()}.tmp`);
    await fs.writeFile(tmp, JSON.stringify({ apiKey: key }), { mode: 0o600 });
    await fs.rename(tmp, target);
    try { await fs.chmod(target, 0o600); } catch { /* best effort on exotic FS */ }
  });
  saveChain = run.catch(() => {});
  await run;
  keyCache = key;
}

export async function clearComposioKey(): Promise<void> {
  const run = saveChain.then(async () => {
    await fs.unlink(storePath()).catch(() => {});
  });
  saveChain = run.catch(() => {});
  await run;
  keyCache = null;
}

export async function composioClient(opts: ComposioClientOptions = {}): Promise<ComposioClient> {
  if (keyCache === undefined) await loadComposioKey();
  if (!keyCache) throw new ComposioError("Composio API key is not configured.", 400);
  return new ComposioClient(keyCache, opts);
}

// ── Audit (workspace-local, redacted, rotated) ──

const AUDIT_MAX_BYTES = 2 * 1024 * 1024;

/** Appends one audit record; query-shaped args are redacted, never the key. */
export async function appendComposioAudit(
  root: string | null,
  entry: { op: string; session: string; toolSlug?: string; ok: boolean; ms: number; error?: string; args?: unknown },
): Promise<void> {
  if (!root) return;
  const dir = path.join(root, ".opentui");
  const file = path.join(dir, "composio.log");
  try {
    await fs.mkdir(dir, { recursive: true });
    const stat = await fs.stat(file).catch(() => null);
    if (stat && stat.size > AUDIT_MAX_BYTES) {
      const old = `${file}.1`;
      await fs.unlink(old).catch(() => {});
      await fs.rename(file, old).catch(() => {});
    }
    const record = {
      ts: new Date().toISOString(),
      op: entry.op,
      session: entry.session,
      toolSlug: entry.toolSlug,
      ok: entry.ok,
      ms: entry.ms,
      ...(entry.error ? { error: entry.error.slice(0, 500) } : {}),
      ...(entry.args !== undefined
        ? { args: redactSecrets(JSON.stringify(scrubJsonSecrets(entry.args))).slice(0, MAX_AUDIT_ARGS_CHARS) }
        : {}),
    };
    await fs.appendFile(file, JSON.stringify(record) + "\n", { mode: 0o600 });
  } catch { /* auditing must never break a tool call */ }
}
