/**
 * Agent adapter contract.
 *
 * The host only knows these types: it asks an adapter how to spawn a CLI and
 * how to turn that CLI's stdout lines into canonical events. Everything above
 * the transport (transcript, UI, collaboration) stays provider-agnostic.
 */

export interface AgentTool {
  id: string;
  name: string;
  input?: string;
  output?: string;
  status: string;
}

export interface AgentDiff {
  file: string;
  patch: string;
}

/** Canonical events streamed to the UI. Mirrors shared/protocol.md §2. */
export type AgentEvent =
  | { type: "token"; text: string }
  | { type: "toolCall"; tool: AgentTool }
  | { type: "diff"; diff: AgentDiff }
  | { type: "error"; message: string }
  | { type: "done" };

export interface AgentCapabilities {
  /** Streams assistant text incrementally. */
  streamText: boolean;
  /** Emits structured tool call/result events. */
  toolEvents: boolean;
  /** Emits real diffs; otherwise the host falls back to Git. */
  diffEvents: boolean;
  /** Model list can be discovered at runtime. */
  dynamicModels: boolean;
  /** Accepts a model flag. */
  modelFlag: boolean;
  /** Accepts provider-specific presets. */
  presets: boolean;
  /** Can resume an interrupted session natively. */
  resume: boolean;
  /** Accepts image input. */
  images: boolean;
  /** Prompt is sent through stdin (no argv length limit). */
  stdinPrompt: boolean;
  /** Headless mode is unsupported; TUI only. */
  interactiveOnly: boolean;
}

export interface AgentRunRequest {
  prompt: string;
  model: string;
  preset: string;
  context: string[];
  env?: NodeJS.ProcessEnv;
  /** Resolved binary; filled in by the transport when not supplied. */
  bin?: string;
  /** Working directory for the child process. */
  cwd?: string;
}

export interface AgentSpawnPlan {
  bin: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** When set, the prompt is written here and stdin is closed. */
  stdin?: string;
  cwd?: string;
}

export interface AgentDetectResult {
  available: boolean;
  version?: string;
  /** Actionable hint shown when the CLI is missing or not authenticated. */
  authHint?: string;
}

export interface AgentParseState {
  /** True once any assistant text has been streamed for this run. */
  sawText: boolean;
  /** task/call id -> tool name, used to enrich later result events. */
  tools: Map<string, string>;
  /** task/call id -> streamed tool output chunks. */
  outputs: Map<string, string>;
}

export interface AgentRunHandle {
  stop(): void;
}

export interface AgentAdapter {
  /** Stable id persisted with sessions, e.g. "open", "opencode", "claude". */
  id: string;
  label: string;
  defaultBin: string;
  installHint: string;
  capabilities: AgentCapabilities;
  /** Static model list for the UI; dynamic adapters override listModels(). */
  staticModels?: string[];
  /** Static preset list; omitted when capabilities.presets is false. */
  staticPresets?: string[];
  /** When true (default) a missing binary streams a labelled demo reply. */
  demoFallback?: boolean;
  detect(bin?: string): Promise<AgentDetectResult>;
  listModels(bin?: string): Promise<string[]>;
  buildRun(req: AgentRunRequest): AgentSpawnPlan;
  parseLine(line: string, state: AgentParseState): AgentEvent[] | null;
  /** Optional custom runner (e.g. HTTP). When set, transport delegates run/stop to it. */
  startRun?(req: AgentRunRequest, emit: (evt: AgentEvent) => void, done: () => void): AgentRunHandle;
}
