/**
 * Ollama adapter — HTTP `/api/chat` (primary) or CLI `ollama run` (fallback, text-only).
 * Uses startRun (custom transport). Tools partial (model-dependent); diff fallback Git.
 */
import * as http from "http";
import * as https from "https";
import { spawn } from "child_process";
import { URL } from "url";
import { AgentAdapter, AgentCapabilities, AgentEvent, AgentParseState, AgentRunHandle, AgentRunRequest, AgentSpawnPlan } from "../types";
import { probeBinary } from "../detect";

const CAPABILITIES: AgentCapabilities = {
  streamText: true,
  toolEvents: true,
  diffEvents: false,
  dynamicModels: true,
  modelFlag: true,
  presets: false,
  resume: false,
  images: false,
  stdinPrompt: true,
  interactiveOnly: false,
};

function isHttpBin(bin?: string): boolean {
  return /^https?:\/\//i.test((bin || "").trim());
}
function ollamaBase(bin?: string): string {
  const b = (bin || "http://127.0.0.1:11434").trim().replace(/\/$/, "");
  if (/^https?:\/\//i.test(b)) return b;
  return "http://127.0.0.1:11434";
}

function httpJson(base: string, path: string, method: "GET" | "POST", body?: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const u = new URL(path, base);
    const mod = u.protocol === "https:" ? https : http;
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = mod.request(u, { method, headers: payload ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } : {} }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", c => data += c);
      res.on("end", () => {
        try { resolve(JSON.parse(data || "null")); } catch { resolve(data); }
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export class OllamaAdapter implements AgentAdapter {
  id = "ollama";
  label = "Ollama";
  defaultBin = "http://127.0.0.1:11434";
  installHint = "Run `ollama serve` and pull a model (e.g. `ollama pull qwen2.5-coder`), or set host/binary in ~/.opentui/agents.json.";
  capabilities = CAPABILITIES;
  demoFallback = false;

  async detect(bin?: string): Promise<{ available: boolean; version?: string }> {
    const b = (bin || this.defaultBin).trim();
    if (isHttpBin(b)) {
      try {
        const tags = await Promise.race([
          httpJson(ollamaBase(b), "/api/tags", "GET"),
          new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 1500)),
        ]) as any;
        const ok = !!(tags && Array.isArray(tags.models));
        return { available: ok, version: ok ? "http" : undefined };
      } catch { return { available: false }; }
    }
    const probe = await probeBinary(b || "ollama");
    return { available: probe.available, version: probe.available ? (probe.version || "cli") : undefined };
  }

  async listModels(bin?: string): Promise<string[]> {
    const b = (bin || this.defaultBin).trim();
    if (isHttpBin(b)) {
      try {
        const tags = await httpJson(ollamaBase(b), "/api/tags", "GET") as any;
        if (!tags || !Array.isArray(tags.models)) return [];
        return tags.models.map((m: any) => String(m?.name || m?.model || "")).filter(Boolean);
      } catch { return []; }
    }
    const cli = b || "ollama";
    return new Promise((resolve) => {
      let settled = false, out = "";
      let p: ReturnType<typeof spawn>;
      try { p = spawn(cli, ["list"], { shell: false }); } catch { resolve([]); return; }
      const done = () => {
        if (settled) return; settled = true;
        const lines = out.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const models = lines.slice(1).map(l => l.split(/\s+/)[0]).filter(n => n && n !== "NAME" && !/\s/.test(n));
        resolve(models.length ? models : lines.filter(l => l && !/^NAME/i.test(l)));
      };
      p.stdout?.on("data", d => { out += d.toString("utf8"); if (out.length > 200000) out = out.slice(0, 200000); });
      p.on("error", () => { settled = true; resolve([]); });
      p.on("close", done);
      setTimeout(() => { try { p.kill("SIGKILL"); } catch {} done(); }, 4000);
    });
  }

  buildRun(req: AgentRunRequest): AgentSpawnPlan {
    const b = (req.bin || this.defaultBin).trim();
    if (isHttpBin(b)) return { bin: b, args: [], cwd: req.cwd };
    const fullPrompt = req.context.length ? `Context files: ${req.context.join(", ")}\n\n${req.prompt}` : req.prompt;
    const model = req.model || "llama3.2";
    return { bin: b || "ollama", args: ["run", model], env: req.env, cwd: req.cwd, stdin: fullPrompt };
  }

  parseLine(_line: string, _state: AgentParseState): AgentEvent[] | null { return null; }

  startRun(req: AgentRunRequest, emit: (evt: AgentEvent) => void, done: () => void): AgentRunHandle {
    const b = (req.bin || this.defaultBin).trim();
    if (!isHttpBin(b)) return this.startCliRun(req, emit, done);
    const base = ollamaBase(b);
    const fullPrompt = req.context.length ? `Context files: ${req.context.join(", ")}\n\n${req.prompt}` : req.prompt;
    const body = { model: req.model || "llama3.2", messages: [{ role: "user", content: fullPrompt }], stream: true };
    let stopped = false;
    let reqObj: http.ClientRequest | null = null;
    const u = new URL("/api/chat", base);
    const mod = u.protocol === "https:" ? https : http;
    const payload = JSON.stringify(body);
    reqObj = mod.request(u, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) } }, (res) => {
      let buf = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        if (stopped) return;
        buf += chunk;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            const obj = JSON.parse(line);
            const msg = obj?.message || {};
            if (typeof msg.content === "string" && msg.content) emit({ type: "token", text: msg.content });
            if (Array.isArray(msg.tool_calls)) {
              for (const tc of msg.tool_calls) {
                const fn = tc?.function || tc;
                emit({ type: "toolCall", tool: { id: String(tc?.id || fn?.name || "tool"), name: String(fn?.name || "tool"), input: textOf(fn?.arguments), status: "done" } });
              }
            }
            if (obj?.error) emit({ type: "error", message: String(obj.error?.message || obj.error) });
          } catch { /* ignore non-json */ }
        }
      });
      res.on("end", () => { if (!stopped) done(); });
      res.on("error", (e) => { if (!stopped) { emit({ type: "error", message: e.message }); done(); } });
    });
    reqObj.on("error", (e) => { if (!stopped) { emit({ type: "error", message: `Ollama: ${e.message}` }); done(); } });
    reqObj.write(payload);
    reqObj.end();
    return { stop() { stopped = true; try { reqObj?.destroy(); } catch {} } };
  }

  private startCliRun(req: AgentRunRequest, emit: (evt: AgentEvent) => void, done: () => void): AgentRunHandle {
    const plan = this.buildRun(req);
    let stopped = false;
    let p: ReturnType<typeof spawn> | null = null;
    try {
      const env = plan.env ? { ...process.env, ...plan.env } : process.env;
      p = spawn(plan.bin, plan.args, { cwd: plan.cwd, shell: false, env });
      if (plan.stdin !== undefined) { try { p.stdin?.end(plan.stdin); } catch {} }
      p.stdout?.on("data", d => { if (!stopped) emit({ type: "token", text: d.toString("utf8") }); });
      let stderr = "";
      p.stderr?.on("data", d => { stderr += d.toString("utf8"); });
      p.on("error", e => { if (!stopped) { emit({ type: "error", message: e.message }); done(); } });
      p.on("close", code => { if (stopped) return; if (code && code !== 0 && stderr.trim()) emit({ type: "error", message: stderr.trim() }); done(); });
    } catch (e) {
      if (!stopped) { emit({ type: "error", message: e instanceof Error ? e.message : String(e) }); done(); }
    }
    return { stop() { stopped = true; try { p?.kill("SIGTERM"); } catch {} setTimeout(() => { try { p?.kill("SIGKILL"); } catch {} }, 2000).unref(); } };
  }
}

function textOf(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

export const ollamaAdapter = new OllamaAdapter();
