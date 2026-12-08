/**
 * Codex CLI adapter (`codex`) — best-effort (unverified; binary absent at spike).
 *
 * Candidate headless: `codex exec --json [--model M] -- "<prompt>"` or stdin.
 * Parser is defensive: accepts common {type:token|tool|diff|error|done} shapes and
 * text deltas similar to other agents. Refine when a verified fixture is available.
 */
import { AgentAdapter, AgentCapabilities, AgentEvent, AgentParseState, AgentRunRequest, AgentSpawnPlan } from "../types";
import { probeBinary } from "../detect";

const CAPABILITIES: AgentCapabilities = {
  streamText: true,
  toolEvents: true,
  diffEvents: false,
  dynamicModels: false,
  modelFlag: true,
  presets: false,
  resume: false,
  images: false,
  stdinPrompt: true,
  interactiveOnly: false,
};

export class CodexAdapter implements AgentAdapter {
  id = "codex";
  label = "Codex CLI";
  defaultBin = "codex";
  installHint = "Install Codex CLI and sign in, or set its path in ~/.opentui/agents.json.";
  capabilities = CAPABILITIES;
  demoFallback = false;

  async detect(bin?: string): Promise<{ available: boolean; version?: string }> {
    const probe = await probeBinary(bin || this.defaultBin);
    return { available: probe.available, version: probe.available ? probe.version : undefined };
  }

  async listModels(): Promise<string[]> { return []; }

  buildRun(req: AgentRunRequest): AgentSpawnPlan {
    const fullPrompt = req.context.length
      ? `Context files: ${req.context.join(", ")}\n\n${req.prompt}` : req.prompt;
    const args = ["exec", "--json"];
    if (req.model) args.push("--model", req.model);
    // prefer stdin for safety; keep prompt out of argv
    return { bin: req.bin || this.defaultBin, args, env: req.env, cwd: req.cwd, stdin: fullPrompt };
  }

  parseLine(line: string, state: AgentParseState): AgentEvent[] | null {
    if (!line.startsWith("{")) return null;
    let obj: any;
    try { obj = JSON.parse(line); } catch { return null; }
    if (!obj || typeof obj !== "object") return null;
    const out: AgentEvent[] = [];
    const type = str(obj.type) ?? str(obj.event) ?? "";

    if (type === "token" || type === "text" || type === "output_text.delta" || type === "response.output_text.delta") {
      const text = str(obj.text) ?? str(obj.delta) ?? str(obj.content);
      if (text) { state.sawText = true; out.push({ type: "token", text }); }
      return out;
    }
    if (type === "tool" || type === "tool_call" || type === "tool_use" || type === "function_call") {
      const id = str(obj.id) ?? str(obj.call_id) ?? "";
      const name = str(obj.name) ?? str(obj.tool) ?? "tool";
      const status = str(obj.status) === "failed" ? "failed" : str(obj.status) === "running" ? "running" : "done";
      out.push({ type: "toolCall", tool: { id: id || name, name, input: textOf(obj.input ?? obj.arguments), output: textOf(obj.output ?? obj.result), status } });
      return out;
    }
    if (type === "diff") {
      const patch = str(obj.patch) ?? str(obj.diff);
      if (patch) out.push({ type: "diff", diff: { file: str(obj.file) ?? str(obj.path) ?? "file", patch } });
      return out;
    }
    if (type === "error") {
      out.push({ type: "error", message: str(obj.message) ?? str(obj.error) ?? "Codex error" });
      return out;
    }
    if (type === "done" || type === "completed" || type === "response.completed") return [{ type: "done" }];
    // generic: some CLIs emit {delta:{content:"..."}} or {text:"..."} without type
    if (!type) {
      const text = str(obj.text) ?? str(obj.delta?.content) ?? str(obj.delta);
      if (text) { state.sawText = true; out.push({ type: "token", text }); }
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

export const codexAdapter = new CodexAdapter();
