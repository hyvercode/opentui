/**
 * Open / Muse adapter (`open` or `muse`).
 *
 * Headless: `exec --json [--model M] [--preset P] -- "<prompt>"`.
 * stdout is JSONL in the MSP shape (`payload_type` / `payload`); the legacy
 * `{type:...}` protocol is also accepted because the fake CLIs in tests and the
 * older host emit it.
 */
import {
  AgentAdapter, AgentCapabilities, AgentDetectResult, AgentEvent, AgentParseState,
  AgentRunRequest, AgentSpawnPlan, AgentTool,
} from "../types";
import { isSystemOpenerOutput, probeBinary } from "../detect";

export const OPEN_MODELS = ["", "muse-spark-1.3", "muse-spark-1.2", "muse-spark-1.3-contributor",
  "muse-spark-1.3-internal", "muse-spark-1.2-internal",
  "open-spark-1.3", "open-spark-1.2", "open-spark-1.3-internal",
  "open-spark-1.3-contributor", "open-spark-1.2-internal"];
export const OPEN_PRESETS = ["", "native-basic", "miniswe", "empty", "ac_orch", "openai-apply-patch"];
export const LEGACY_OPEN_MODELS = new Set(["open-wonder-1.0", "open-wonder-1.0-mini", "open-sonnet", "open-haiku"]);

const CAPABILITIES: AgentCapabilities = {
  streamText: true,
  toolEvents: true,
  diffEvents: true,
  dynamicModels: false,
  modelFlag: true,
  presets: true,
  resume: false,
  images: false,
  stdinPrompt: false,
  interactiveOnly: false,
};

export class OpenAdapter implements AgentAdapter {
  id = "open";
  label = "Open / Muse";
  defaultBin = "open";
  installHint = "Install the Open CLI or set open.cliPath / OPEN_CLI_PATH.";
  capabilities = CAPABILITIES;
  staticModels = OPEN_MODELS;
  staticPresets = OPEN_PRESETS;
  demoFallback = true;

  async detect(bin?: string): Promise<AgentDetectResult> {
    const probe = await probeBinary(bin || this.defaultBin);
    // macOS ships `/usr/bin/open`, which prints a usage error instead of a version.
    const available = probe.available && !isSystemOpenerOutput(probe.output);
    return { available, version: available ? probe.version : undefined };
  }

  async listModels(): Promise<string[]> {
    return OPEN_MODELS.filter(Boolean);
  }

  buildRun(req: AgentRunRequest): AgentSpawnPlan {
    const fullPrompt = req.context.length
      ? `Context files: ${req.context.join(", ")}\n\n${req.prompt}` : req.prompt;
    const args: string[] = ["exec", "--json"];
    if (req.model) args.push("--model", req.model);
    if (req.preset) args.push("--preset", req.preset);
    args.push("--", fullPrompt);
    return { bin: req.bin || this.defaultBin, args, env: req.env, cwd: req.cwd };
  }

  parseLine(line: string, state: AgentParseState): AgentEvent[] | null {
    return parseOpenLine(line, state);
  }
}

export const openAdapter = new OpenAdapter();

/**
 * Parses one stdout line. Returns null for non-JSON text (raw fallback).
 * Supports both the legacy `{type:...}` protocol and real `open exec --json`
 * MSP records (`payload_type` / `payload`).
 */
export function parseOpenLine(line: string, st: AgentParseState): AgentEvent[] | null {
  if (!line.startsWith("{")) return null;
  let obj: any;
  try { obj = JSON.parse(line); } catch { return null; }
  if (!obj || typeof obj !== "object") return null;

  // Legacy/simple protocol (also used by the fake CLIs in tests).
  if (typeof obj.type === "string") {
    switch (obj.type) {
      case "token": return [{ type: "token", text: String(obj.text ?? "") }];
      case "tool": case "toolCall": return [{ type: "toolCall", tool: obj.tool ?? obj }];
      case "diff": return [{ type: "diff", diff: obj.diff ?? obj }];
      case "error": return [{ type: "error", message: String(obj.message ?? "CLI error") }];
      case "done": return [{ type: "done" }];
      default: return [];
    }
  }

  const payloadType = str(obj.payload_type);
  const payload: Record<string, any> = isObj(obj.payload) ? obj.payload : {};
  const event: Record<string, any> = isObj(payload.event) ? payload.event : payload;
  const out: AgentEvent[] = [];

  switch (payloadType) {
    case "run.output.delta": {
      const text = str(payload.text) ?? str(event.text);
      if (text) { st.sawText = true; out.push({ type: "token", text }); }
      break;
    }
    case "run.terminal.completed": {
      // Some providers only return the final answer here, with no deltas.
      if (!st.sawText) {
        const text = str(payload.text) ?? str(event.text);
        if (text) { st.sawText = true; out.push({ type: "token", text }); }
      }
      break;
    }
    case "run.terminal.failed": {
      const message = str(payload.reason) ?? str(payload.text) ?? str(event.reason) ?? "Open run failed";
      out.push({ type: "error", message });
      break;
    }
    case "run.terminal.cancelled": break;
    case "tool.result": {
      const tool = toolFromPayload(payload, event, st);
      if (tool) out.push({ type: "toolCall", tool });
      const diff = diffFromPayload(payload, event);
      if (diff) out.push({ type: "diff", diff });
      break;
    }
    default: {
      // Session-style agent events (also useful if the CLI changes projection).
      if (payloadType === "task.lifecycle.proposed" || payloadType === "task.lifecycle.started") {
        const taskId = str(payload.task_id) ?? str(event.task_id);
        const kind = str(payload.task_kind) ?? str(event.task_kind) ?? "";
        if (taskId && kind.startsWith("tool.")) st.tools.set(taskId, kind.slice(5));
      } else if (payloadType === "task.lifecycle.tool_delta" || payloadType === "task.lifecycle.output") {
        const taskId = str(payload.task_id) ?? str(event.task_id);
        const chunk = str(payload.chunk) ?? str(event.chunk) ?? str(payload.tool_delta)
          ?? str(event.tool_delta) ?? str(payload.text) ?? str(event.text);
        if (taskId && chunk) st.outputs.set(taskId, (st.outputs.get(taskId) ?? "") + chunk);
      } else if (payloadType === "task.lifecycle.completed" || payloadType === "task.lifecycle.failed") {
        const taskId = str(payload.task_id) ?? str(event.task_id);
        const name = taskId ? st.tools.get(taskId) : undefined;
        if (taskId && name) {
          const output = textOf(payload.output) ?? textOf(event.output) ?? textOf(payload.final_result)
            ?? st.outputs.get(taskId) ?? "";
          out.push({ type: "toolCall", tool: {
            id: taskId, name, output, status: payloadType.endsWith("failed") ? "failed" : "done",
          } });
        }
      } else if (Array.isArray(payload.tool_calls) || Array.isArray(event.tool_calls)) {
        const calls = (payload.tool_calls ?? event.tool_calls) as any[];
        for (const call of calls) {
          if (!isObj(call)) continue;
          const id = str(call.call_id) ?? str(call.id) ?? "";
          const name = str(call.name) ?? "tool";
          const input = textOf(call.args) ?? textOf(call.arguments);
          if (id) st.tools.set(id, name);
          out.push({ type: "toolCall", tool: { id, name, input, status: "done" } });
          if (name === "apply_patch") {
            const diff = diffFromPayload(call, call);
            if (diff) out.push({ type: "diff", diff });
          }
        }
      }
      // Generic diff fallback for providers that attach one to any event.
      const diff = diffFromPayload(payload, event);
      if (diff) out.push({ type: "diff", diff });
      break;
    }
  }
  return out;
}

function toolFromPayload(payload: any, event: any, st: AgentParseState): AgentTool {
  const callId = str(payload.tool_call_id) ?? str(payload.call_id) ?? str(payload.task_id)
    ?? str(event.tool_call_id) ?? str(event.call_id) ?? str(event.task_id) ?? "";
  const taskKind = str(payload.task_kind) ?? str(event.task_kind) ?? "";
  const correlation = isObj(payload.correlation_facts) ? payload.correlation_facts
    : isObj(event.correlation_facts) ? event.correlation_facts : {};
  const name = str(payload.tool_name) ?? str(payload.name) ?? str(payload.tool)
    ?? (isObj(payload.tool) ? str(payload.tool.name) : undefined)
    ?? str(correlation.tool_name)
    ?? st.tools.get(callId) ?? (taskKind.startsWith("tool.") ? taskKind.slice(5) : "tool");
  const input = textOf(payload.args) ?? textOf(payload.arguments) ?? textOf(event.args) ?? textOf(event.arguments);
  const output = textOf(payload.text) ?? textOf(payload.output) ?? textOf(payload.result)
    ?? textOf(event.text) ?? textOf(event.output) ?? textOf(event.result)
    ?? st.outputs.get(callId) ?? "";
  const status = str(payload.status) ?? str(event.status)
    ?? (str(correlation.outcome) === "failed" ? "failed" : "done");
  if (callId) st.tools.set(callId, name);
  return { id: callId || name, name, input, output, status };
}

function diffFromPayload(payload: any, event: any): { file: string; patch: string } | null {
  const patch = str(payload.patch) ?? str(payload.diff) ?? str(event.patch) ?? str(event.diff);
  if (!patch || !patch.includes("\n")) return null;
  const file = str(payload.path) ?? str(payload.file) ?? str(payload.file_path)
    ?? str(event.path) ?? str(event.file) ?? str(event.file_path) ?? "file";
  return { file, patch };
}

function isObj(v: unknown): v is Record<string, any> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function textOf(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (v === null || v === undefined) return undefined;
  try { return JSON.stringify(v); } catch { return undefined; }
}
