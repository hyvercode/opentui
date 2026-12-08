/**
 * Aider adapter — one-shot text CLI (unverified). `--message`, `--yes`, `--no-pretty`.
 * Text-only; no auto-commit. Diff via Git fallback (Fase 5).
 */
import { AgentAdapter, AgentCapabilities, AgentEvent, AgentParseState, AgentRunRequest, AgentSpawnPlan } from "../types";
import { probeBinary } from "../detect";

const CAPABILITIES: AgentCapabilities = {
  streamText: true, // line-based text
  toolEvents: false,
  diffEvents: false,
  dynamicModels: false,
  modelFlag: true,
  presets: false,
  resume: false,
  images: false,
  stdinPrompt: false,
  interactiveOnly: false,
};

export class AiderAdapter implements AgentAdapter {
  id = "aider";
  label = "Aider";
  defaultBin = "aider";
  installHint = "Install Aider (`pip install aider-chat`) or set its path in ~/.opentui/agents.json.";
  capabilities = CAPABILITIES;
  demoFallback = false;

  async detect(bin?: string): Promise<{ available: boolean; version?: string }> {
    const probe = await probeBinary(bin || this.defaultBin);
    return { available: probe.available, version: probe.available ? probe.version : undefined };
  }

  async listModels(): Promise<string[]> { return []; }

  buildRun(req: AgentRunRequest): AgentSpawnPlan {
    const safeContext = (req.context || []).filter(isSafeContextPath);
    const fullPrompt = safeContext.length ? `Context files: ${safeContext.join(", ")}\n\n${req.prompt}` : req.prompt;
    const args = ["--message", fullPrompt, "--yes", "--no-pretty", "--no-auto-commits"];
    if (req.model) args.push("--model", req.model);
    return { bin: req.bin || this.defaultBin, args, env: req.env, cwd: req.cwd };
  }

  parseLine(line: string, _state: AgentParseState): AgentEvent[] | null {
    // plain text output -> token; non-JSON lines fall through transport as raw but return null for JSON attempts
    if (line.startsWith("{")) {
      try { JSON.parse(line); return null; } catch { /* not json */ }
    }
    return [{ type: "token", text: line + "\n" }];
  }
}

function isSafeContextPath(p: string): boolean {
  if (!p || typeof p !== "string") return false;
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p)) return false;
  if (p.split(/[\\/]+/).some(seg => seg === "..")) return false;
  return true;
}

export const aiderAdapter = new AiderAdapter();
