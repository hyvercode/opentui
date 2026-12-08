/**
 * Per-workspace session persistence — the workspace "memory".
 *
 * Everything (sessions, per-session config, transcripts) is stored inside the
 * project itself at <project>/.opentui/sessions.json so:
 *  - memory survives reloads, crashes and `token habis` interruptions;
 *  - the workspace can be moved between machines (web host ↔ desktop) and the
 *    sessions follow the project.
 *
 * Writes are atomic (tmp file + rename) because saves happen mid-stream while
 * the CLI is still streaming into the transcript.
 */
import { promises as fs } from "fs";
import * as path from "path";

export interface SessionConfig {
  /** Persona name shown in the UI and baked into the prompt preamble. */
  persona: string;
  /** Free-form operating instructions ("always run tests before committing"). */
  instructions: string;
  /** Named skills the agent should lean on (free-form tags, CLI-agnostic). */
  skills: string[];
  /** Optional emoji avatar shown on the session's Virtual Office desk. */
  avatar: string;
}

export interface PathRef {
  /** Workspace-relative path (folders end with "/"), or a CSS selector for DOM refs. */
  path: string;
  kind: "file" | "folder" | "dom" | "code";
  /** For DOM refs: best-effort visible text of the picked element. */
  label?: string;
  /** For code refs: 1-based line picked in the preview. */
  line?: number;
  /** For code refs: optional 1-based end of a picked range. */
  endLine?: number;
  /** For code refs: nearest class/function/selector (display hint). */
  symbol?: string;
}

export interface StoredMsg {
  id: string; role: string; text: string;
  tools: unknown[]; diffs: unknown[];
  refs?: PathRef[];
  /** For role "agent": the session id/title that sent the incoming message. */
  from?: string; fromTitle?: string;
  time?: string; error?: string; interrupted?: boolean;
}
export interface StoredSession {
  id: string; title: string; model: string;
  /** Agent adapter id (e.g. "open", "opencode"). Older sessions default to "open". */
  agent: string;
  /** Provider-specific preset; empty when unsupported. */
  preset: string;
  config: SessionConfig;
  messages: StoredMsg[];
  updatedAt: number;
}

const DEFAULT_CONFIG: SessionConfig = { persona: "", instructions: "", skills: [], avatar: "" };
const DEFAULT_AGENT = "open";

/** Tolerantly normalizes one transcript entry; corrupt entries are dropped. */
function normalizeMsg(m: unknown): StoredMsg | null {
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  const r = m as Record<string, unknown>;
  const msg: StoredMsg = {
    id: String(r.id ?? ""),
    role: String(r.role ?? ""),
    text: String(r.text ?? ""),
    tools: Array.isArray(r.tools) ? r.tools : [],
    diffs: Array.isArray(r.diffs) ? r.diffs : [],
  };
  if (Array.isArray(r.refs)) {
    const refs = r.refs.filter((q) => q && typeof q === "object");
    if (refs.length) msg.refs = refs as PathRef[];
  }
  if (typeof r.from === "string") msg.from = r.from;
  if (typeof r.fromTitle === "string") msg.fromTitle = r.fromTitle;
  if (typeof r.time === "string") msg.time = r.time;
  if (typeof r.error === "string") msg.error = r.error;
  if (r.interrupted === true) msg.interrupted = true;
  return msg;
}

/** Serializes all saves so concurrent snapshots cannot reorder their renames. */
let saveChain: Promise<void> = Promise.resolve();

export const sessionStore = {
  dir(root: string): string { return path.join(root, ".opentui"); },
  file(root: string): string { return path.join(root, ".opentui", "sessions.json"); },

  async load(root: string): Promise<StoredSession[]> {
    try {
      const raw = await fs.readFile(this.file(root), "utf8");
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr.map((s: any) => ({
        id: String(s.id ?? ""),
        title: String(s.title ?? "New session"),
        model: String(s.model ?? ""),
        // Migration: sessions saved before multi-agent support have no agent.
        agent: typeof s.agent === "string" && s.agent.trim() ? s.agent.trim() : DEFAULT_AGENT,
        preset: typeof s.preset === "string" ? s.preset : "",
        config: {
          ...DEFAULT_CONFIG,
          ...(s.config && typeof s.config === "object" ? s.config : {}),
          avatar: typeof s.config?.avatar === "string" ? s.config.avatar : DEFAULT_CONFIG.avatar,
        },
        messages: Array.isArray(s.messages)
          ? s.messages.map(normalizeMsg).filter((x: StoredMsg | null): x is StoredMsg => x !== null)
          : [],
        updatedAt: Number(s.updatedAt) || 0,
      }));
    } catch { return []; }
  },

  /** Atomic save: write to a tmp file in the same dir, then rename over the target.
   *  Chained so a snapshot saved later can never be overwritten by an older one. */
  async save(root: string, sessions: StoredSession[]): Promise<void> {
    const run = saveChain.then(async () => {
      const dir = this.dir(root);
      await fs.mkdir(dir, { recursive: true });
      const target = this.file(root);
      const tmp = path.join(dir, `.sessions-${process.pid}-${Date.now()}.tmp`);
      // Keep the memory file out of the agent's own file index.
      await fs.writeFile(tmp, JSON.stringify(sessions, null, 2));
      await fs.rename(tmp, target);
    });
    // Keep the chain alive even if one save fails; the error still propagates to the caller.
    saveChain = run.catch(() => {});
    await run;
  },
};
