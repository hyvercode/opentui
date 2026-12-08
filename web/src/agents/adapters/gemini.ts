/**
 * Gemini CLI adapter — candidate/unverified. Tries `-p <prompt> --output-format json` style.
 * Parser defensive; refine with verified fixtures.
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

export class GeminiAdapter implements AgentAdapter {
  id = "gemini";
  label = "Gemini CLI";
  defaultBin = "gemini";
  installHint = "Install Gemini CLI or set its path in ~/.opentui/agents.json.";
  capabilities = CAPABILITIES;
  demoFallback = false;

  async detect(bin?: string): Promise<{ available: boolean; version?: string }> {
    const probe = await probeBinary(bin || this.defaultBin);
    return { available: probe.available, version: probe.available ? probe.version : undefined };
  }

  async listModels(): Promise<string[]> { return []; }

  buildRun(req: AgentRunRequest): AgentSpawnPlan {
    const fullPrompt = req.context.length ? `Context files: ${req.context.join(", ")}\n\n${req.prompt}` : req.prompt;
    const args = ["-p", fullPrompt, "--output-format", "json"];
    if (req.model) args.push("--model", req.model);
    return { bin: req.bin || this.defaultBin, args, env: req.env, cwd: req.cwd };
  }

  parseLine(line: string, state: AgentParseState): AgentEvent[] | null {
    if (!line.startsWith("{")) return null;
    let obj: any;
    try { obj = JSON.parse(line); } catch { return null; }
    if (!obj || typeof obj !== "object") return null;
    const out: AgentEvent[] = [];
    // common shapes: {response:"..."}, {result:"..."}, {type:"text",text:""}, tool events
    const text = str(obj.response) ?? str(obj.result) ?? str(obj.text) ?? str(obj.content);
    if (text) { state.sawText = true; out.push({ type: "token", text }); }
    if (str(obj.type) === "error" || obj.error) out.push({ type: "error", message: str(obj.message) ?? str(obj.error) ?? "Gemini error" });
    if (str(obj.type) === "tool_call" || str(obj.type) === "tool") {
      out.push({ type: "toolCall", tool: { id: str(obj.id) || "tool", name: str(obj.name) || str(obj.tool) || "tool", input: textOf(obj.input ?? obj.arguments), output: textOf(obj.output ?? obj.result), status: "done" } });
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

export const geminiAdapter = new GeminiAdapter();
