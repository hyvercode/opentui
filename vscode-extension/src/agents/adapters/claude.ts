/**
 * Claude Code adapter (`claude`).
 *
 * Headless: `claude -p --output-format stream-json --verbose [--model M]`.
 * Prompt is passed via stdin (safe for large/UTF-8). stdout is stream-json:
 *   system/init, assistant (message.content: text/tool_use/tool_result blocks),
 *   user (tool results), result (final).
 */
import { AgentAdapter, AgentCapabilities, AgentEvent, AgentParseState, AgentRunRequest, AgentSpawnPlan } from "../types";
import { probeBinary } from "../detect";

const CAPABILITIES: AgentCapabilities = {
  streamText: true,
  toolEvents: true,
  diffEvents: false,   // fallback to Git
  dynamicModels: false,
  modelFlag: true,
  presets: false,
  resume: true,
  images: false,
  stdinPrompt: true,
  interactiveOnly: false,
};

export class ClaudeAdapter implements AgentAdapter {
  id = "claude";
  label = "Claude Code";
  defaultBin = "claude";
  installHint = "Install Claude Code (https://claude.ai/code) and sign in, or set its path in ~/.opentui/agents.json.";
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
    const args = ["-p", "--output-format", "stream-json", "--verbose"];
    if (req.model) args.push("--model", req.model);
    return { bin: req.bin || this.defaultBin, args, env: req.env, cwd: req.cwd, stdin: fullPrompt };
  }

  parseLine(line: string, state: AgentParseState): AgentEvent[] | null {
    if (!line.startsWith("{")) return null;
    let obj: any;
    try { obj = JSON.parse(line); } catch { return null; }
    if (!obj || typeof obj !== "object") return null;
    const out: AgentEvent[] = [];
    const type = typeof obj.type === "string" ? obj.type : "";

    if (type === "assistant") {
      const content = obj.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "text" && typeof block.text === "string") {
            state.sawText = true;
            out.push({ type: "token", text: block.text });
          } else if (block.type === "tool_use") {
            const id = str(block.id) ?? str(block.tool_use_id) ?? "";
            const name = str(block.name) ?? "tool";
            const input = textOf(block.input);
            if (id) state.tools.set(id, name);
            out.push({ type: "toolCall", tool: { id: id || name, name, input, status: "running" } });
          }
        }
      }
    } else if (type === "user") {
      const content = obj.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== "object") continue;
          if (block.type === "tool_result") {
            const id = str(block.tool_use_id) ?? str(block.id) ?? "";
            const name = (id && state.tools.get(id)) || "tool";
            const output = textOf(block.content) ?? textOf(block.output);
            const failed = block.is_error === true;
            out.push({ type: "toolCall", tool: { id: id || name, name, output, status: failed ? "failed" : "done" } });
          }
        }
      }
    } else if (type === "result") {
      const isError = obj.is_error === true || obj.terminal_reason === "api_error" || obj.subtype === "error";
      if (isError) {
        const msg = str(obj.result) ?? str(obj.error) ?? "Claude Code error";
        out.push({ type: "error", message: msg });
      } else if (!state.sawText && typeof obj.result === "string" && obj.result) {
        state.sawText = true;
        out.push({ type: "token", text: obj.result });
      }
    } else if (type === "error") {
      out.push({ type: "error", message: str(obj.error?.message) ?? str(obj.message) ?? "Claude Code error" });
    }
    // system/init and other events ignored
    return out;
  }
}

function str(v: unknown): string | undefined { return typeof v === "string" && v.length ? v : undefined; }
function textOf(v: unknown): string | undefined {
  if (v == null) return undefined;
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

export const claudeAdapter = new ClaudeAdapter();
