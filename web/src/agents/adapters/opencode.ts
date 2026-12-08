/**
 * OpenCode adapter (`opencode`).
 *
 * Headless: `opencode run --format json [--model M] [message..]` (argv) or
 * stdin when no message arg. We pass the prompt via stdin so large/UTF-8 prompts
 * are never limited by argv/ARG_MAX.
 * stdout is NDJSON: {type:"step_start"|"text"|"tool"|"step_finish"|"error", part, ...}
 */
import { spawn } from "child_process";
import { AgentAdapter, AgentCapabilities, AgentEvent, AgentParseState, AgentRunRequest, AgentSpawnPlan } from "../types";
import { probeBinary } from "../detect";

const CAPABILITIES: AgentCapabilities = {
  streamText: true,
  toolEvents: true,
  diffEvents: false,   // fallback to Git
  dynamicModels: true,
  modelFlag: true,
  presets: false,
  resume: false,
  images: false,
  stdinPrompt: true,
  interactiveOnly: false,
};

export class OpenCodeAdapter implements AgentAdapter {
  id = "opencode";
  label = "OpenCode";
  defaultBin = "opencode";
  installHint = "Install OpenCode (https://opencode.ai) or set its path in ~/.opentui/agents.json.";
  capabilities = CAPABILITIES;
  demoFallback = false;

  async detect(bin?: string): Promise<{ available: boolean; version?: string }> {
    const probe = await probeBinary(bin || this.defaultBin);
    return { available: probe.available, version: probe.available ? probe.version : undefined };
  }

  async listModels(bin?: string): Promise<string[]> {
    const resolved = bin || this.defaultBin;
    return new Promise((resolve) => {
      let settled = false;
      let out = "";
      let p: ReturnType<typeof spawn>;
      try { p = spawn(resolved, ["models"], { shell: false }); } catch { resolve([]); return; }
      const done = () => {
        if (settled) return; settled = true;
        const models = out.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("{") && !/\s/.test(l));
        resolve(models);
      };
      p.stdout?.on("data", (d) => { out += d.toString("utf8"); if (out.length > 200000) out = out.slice(0, 200000); });
      p.on("error", () => { settled = true; resolve([]); });
      p.on("close", done);
      setTimeout(() => { try { p.kill("SIGKILL"); } catch {} done(); }, 4000);
    });
  }

  buildRun(req: AgentRunRequest): AgentSpawnPlan {
    const fullPrompt = req.context.length
      ? `Context files: ${req.context.join(", ")}\n\n${req.prompt}` : req.prompt;
    const args = ["run", "--format", "json"];
    if (req.model) args.push("--model", req.model);
    return { bin: req.bin || this.defaultBin, args, env: req.env, cwd: req.cwd, stdin: fullPrompt };
  }

  parseLine(line: string, state: AgentParseState): AgentEvent[] | null {
    if (!line.startsWith("{")) return null;
    let obj: any;
    try { obj = JSON.parse(line); } catch { return null; }
    if (!obj || typeof obj.type !== "string") return null;
    const out: AgentEvent[] = [];
    const part = obj.part && typeof obj.part === "object" ? obj.part : obj;

    switch (obj.type) {
      case "text": {
        const text = typeof part.text === "string" ? part.text : undefined;
        if (text) { state.sawText = true; out.push({ type: "token", text }); }
        break;
      }
      case "tool": {
        const callId = str(part.callID) ?? str(part.callId) ?? str(part.id) ?? "";
        const name = str(part.tool) ?? str(part.name) ?? "tool";
        const st = part.state && typeof part.state === "object" ? part.state : {};
        const statusRaw = str(st.status) ?? "running";
        const status = statusRaw === "completed" ? "done" : statusRaw === "error" ? "failed" : "running";
        const input = textOf(st.input);
        const output = textOf(st.output) ?? textOf(st.error);
        if (callId) state.tools.set(callId, name);
        if (status !== "running" || !callId || !state.outputs.has(callId)) {
          if (callId) state.outputs.set(callId, "seen");
          out.push({ type: "toolCall", tool: { id: callId || name, name, input, output, status } });
        }
        break;
      }
      case "error": {
        const err = obj.error;
        const msg = (err && typeof err === "object" && (str(err.data?.message) || str(err.message)))
          || str(obj.message) || "OpenCode error";
        out.push({ type: "error", message: msg });
        break;
      }
      case "step_start":
      case "step_finish":
      default:
        break;
    }
    return out;
  }
}

function str(v: unknown): string | undefined { return typeof v === "string" && v.length ? v : undefined; }
function textOf(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

export const openCodeAdapter = new OpenCodeAdapter();
