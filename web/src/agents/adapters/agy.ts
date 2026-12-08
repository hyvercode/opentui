/**
 * Agy adapter — headless stream-json (verified). Prompt via stdin (no -p to avoid flag-swallow).
 * stdout NDJSON: {event:"init"|"step_update"|"result", ...}
 */
import { spawn } from "child_process";
import { AgentAdapter, AgentCapabilities, AgentEvent, AgentParseState, AgentRunRequest, AgentSpawnPlan } from "../types";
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

export class AgyAdapter implements AgentAdapter {
  id = "agy";
  label = "Agy";
  defaultBin = "agy";
  installHint = "Install Agy CLI or set its path in ~/.opentui/agents.json.";
  capabilities = CAPABILITIES;
  demoFallback = false;

  async detect(bin?: string): Promise<{ available: boolean; version?: string }> {
    const probe = await probeBinary(bin || this.defaultBin);
    return { available: probe.available, version: probe.available ? probe.version : undefined };
  }

  async listModels(bin?: string): Promise<string[]> {
    const resolved = bin || this.defaultBin;
    return new Promise((resolve) => {
      let settled = false, out = "";
      let p: ReturnType<typeof spawn>;
      try { p = spawn(resolved, ["models"], { shell: false }); } catch { resolve([]); return; }
      const done = () => {
        if (settled) return; settled = true;
        const models = out.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith("{") && !/\s/.test(l) && !/^models/i.test(l));
        resolve(models);
      };
      p.stdout?.on("data", d => { out += d.toString("utf8"); if (out.length > 200000) out = out.slice(0, 200000); });
      p.on("error", () => { settled = true; resolve([]); });
      p.on("close", done);
      setTimeout(() => { try { p.kill("SIGKILL"); } catch {} done(); }, 4000);
    });
  }

  buildRun(req: AgentRunRequest): AgentSpawnPlan {
    const fullPrompt = req.context.length ? `Context files: ${req.context.join(", ")}\n\n${req.prompt}` : req.prompt;
    const args = ["--output-format", "stream-json"];
    if (req.model) args.push("--model", req.model);
    // prompt via stdin (safer; -p must be last and swallows flags)
    return { bin: req.bin || this.defaultBin, args, env: req.env, cwd: req.cwd, stdin: fullPrompt };
  }

  parseLine(line: string, state: AgentParseState): AgentEvent[] | null {
    if (!line.startsWith("{")) return null;
    let obj: any;
    try { obj = JSON.parse(line); } catch { return null; }
    if (!obj || typeof obj !== "object") return null;
    const out: AgentEvent[] = [];
    const ev = String(obj.event || "");
    if (ev === "step_update") {
      const su = obj.step_update || {};
      const stype = String(su.step_type || "");
      const stepState = String(su.state || "");
      if (stype === "agent_response" && typeof su.text_delta === "string" && su.text_delta) {
        state.sawText = true;
        out.push({ type: "token", text: su.text_delta });
      } else if (stype === "tool") {
        const id = String(su.step_index ?? su.tool_name ?? "tool");
        const name = String(su.tool_name || su.tool_info?.name || "tool");
        const status = stepState === "DONE" ? "done" : "running";
        const input = textOf(su.tool_info?.parameters ?? su.tool_info?.input);
        const output = textOf(su.tool_info?.output);
        out.push({ type: "toolCall", tool: { id, name, input, output, status } });
      }
    } else if (ev === "result") {
      const r = obj.result || {};
      const status = String(r.status || "").toUpperCase();
      if (status && status !== "SUCCESS") {
        out.push({ type: "error", message: String(r.error || r.response || `Agy: ${status}`) });
      } else if (!state.sawText && typeof r.response === "string" && r.response) {
        state.sawText = true; out.push({ type: "token", text: r.response });
      }
    }
    return out;
  }
}

function textOf(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

export const agyAdapter = new AgyAdapter();
