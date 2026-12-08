/**
 * One CLI process per prompt.
 *
 * The transport is adapter-agnostic: it spawns the plan the adapter builds,
 * buffers stdout by line, feeds each line to `adapter.parseLine()`, and emits
 * canonical events. `stop()` kills the process group (SIGTERM, then SIGKILL).
 */
import { ChildProcess, spawn } from "child_process";
import { EventEmitter } from "events";
import { isSystemOpenerOutput } from "./detect";
import {
  AgentAdapter, AgentEvent, AgentParseState, AgentRunRequest,
} from "./types";

const MAX_LINE_BYTES = 256 * 1024;
const MAX_STDERR_BYTES = 128 * 1024;
const MAX_EVENTS_PER_RUN = 20000;

export interface AgentProcessOptions {
  adapter: AgentAdapter;
  /** Resolved binary path or bare command. */
  bin: string;
  cwd: string;
  /** When false, a missing binary errors instead of streaming a demo reply. */
  demoFallback?: boolean;
}

export class AgentProcess extends EventEmitter {
  private child: ChildProcess | null = null;
  private buffer = "";
  private demoTimer: NodeJS.Timeout | null = null;
  private custom: { stop(): void } | null = null;
  /** Bumped on every run so late events from a superseded run are ignored. */
  private runId = 0;

  constructor(private opts: AgentProcessOptions) { super(); }

  get running(): boolean { return this.child !== null || this.demoTimer !== null || this.custom !== null; }

  run(req: AgentRunRequest): void {
    this.reset(); // discard a previous run without emitting a spurious `done`
    const runId = ++this.runId;
    const reqWithBin = { ...req, bin: this.opts.bin, cwd: this.opts.cwd };
    if (this.opts.adapter.startRun) {
      let finished = false;
      let eventCount = 0;
      let eventCapHit = false;
      const finish = () => {
        if (finished || runId !== this.runId) return;
        finished = true;
        this.custom = null;
        this.emit("event", { type: "done" } as AgentEvent);
      };
      const emit = (evt: AgentEvent) => {
        if (runId !== this.runId || finished) return;
        if (evt.type === "done") { finish(); return; }
        eventCount++;
        if (eventCount > MAX_EVENTS_PER_RUN) {
          if (!eventCapHit) {
            eventCapHit = true;
            this.emit("event", { type: "error", message: "Agent output exceeded event limit; remaining events dropped." } as AgentEvent);
          }
          return;
        }
        this.emit("event", evt);
      };
      try {
        this.custom = this.opts.adapter.startRun(reqWithBin, emit, finish);
      } catch (e) {
        this.custom = null;
        this.emit("event", { type: "error", message: e instanceof Error ? e.message : String(e) } as AgentEvent);
        this.emit("event", { type: "done" } as AgentEvent);
      }
      return;
    }
    const plan = this.opts.adapter.buildRun(reqWithBin);

    let child: ChildProcess;
    try {
      const env = plan.env ? { ...process.env, ...plan.env } : process.env;
      child = spawn(plan.bin, plan.args, {
        cwd: plan.cwd ?? this.opts.cwd,
        shell: false,
        env,
        detached: process.platform !== "win32",
      });
    } catch {
      this.fallback({ ...req, bin: this.opts.bin }, runId);
      return;
    }
    this.child = child;
    if (plan.stdin !== undefined) {
      try { child.stdin?.end(plan.stdin); } catch { /* child already gone */ }
    }

    let sawJson = false;
    let sawDone = false;
    let sawError = false;
    let spawnFailed = false;
    let stderr = "";
    let eventCount = 0;
    let eventCapHit = false;
    const parseState: AgentParseState = { sawText: false, tools: new Map(), outputs: new Map() };

    const emitEvent = (evt: AgentEvent) => {
      if (runId !== this.runId) return;
      if (evt.type === "done") {
        if (sawDone) return;
        sawDone = true;
        this.emit("event", evt);
        return;
      }
      eventCount++;
      if (eventCount > MAX_EVENTS_PER_RUN) {
        if (!eventCapHit) {
          eventCapHit = true;
          this.emit("event", { type: "error", message: "Agent output exceeded event limit; remaining events dropped." } as AgentEvent);
        }
        return;
      }
      if (evt.type === "error") sawError = true;
      this.emit("event", evt);
    };

    const emitLine = (rawLine: string) => {
      if (runId !== this.runId) return;
      const line = rawLine.length > MAX_LINE_BYTES ? rawLine.slice(0, MAX_LINE_BYTES) : rawLine;
      // JSON detection runs on a trimmed view so padded payloads still parse;
      // the plain-text fallback below keeps the original spacing verbatim.
      const events = this.opts.adapter.parseLine(line.trim(), parseState);
      if (events) {
        sawJson = true;
        for (const evt of events) emitEvent(evt);
        return;
      }
      if (!sawJson) emitEvent({ type: "token", text: line + "\n" } as AgentEvent);
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (runId !== this.runId) return;
      this.buffer += chunk.toString("utf8");
      let nl: number;
      while (true) {
        nl = this.buffer.indexOf("\n");
        if (nl < 0) {
          if (this.buffer.length <= MAX_LINE_BYTES) break;
          nl = MAX_LINE_BYTES; // force flush oversized line without newline
        }
        const raw = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + (this.buffer[nl] === "\n" ? 1 : 0));
        emitLine(raw.replace(/\r$/, ""));
      }
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
      if (stderr.length > MAX_STDERR_BYTES) stderr = stderr.slice(-MAX_STDERR_BYTES);
    });
    child.on("error", () => {
      // Binary missing -> demo/error (close also fires; it must not double-emit).
      if (runId !== this.runId) return;
      spawnFailed = true; this.child = null; this.fallback(req, runId);
    });
    child.on("close", (code) => {
      if (runId !== this.runId || spawnFailed) return;
      const rest = this.buffer.replace(/\r$/, "");
      if (rest) emitLine(rest);
      this.buffer = ""; this.child = null;
      if (code && code !== 0 && !sawError) {
        const stderrText = stderr.trim();
        if (this.opts.demoFallback !== false && isSystemOpenerOutput(stderrText)) {
          this.fallback(req, runId);
          return;
        }
        emitEvent({
          type: "error",
          message: stderrText || `${this.opts.adapter.label} exited with code ${code}`,
        } as AgentEvent);
      }
      if (!sawDone) emitEvent({ type: "done" } as AgentEvent);
    });
  }

  stop(): void {
    const wasRunning = this.running;
    this.runId++; // invalidate callbacks from the run being torn down
    this.reset();
    if (wasRunning) this.emit("event", { type: "done" } as AgentEvent);
  }

  /** Tears down the active child/demo/custom run without emitting any events. */
  private reset(): void {
    if (this.demoTimer) { clearTimeout(this.demoTimer); this.demoTimer = null; }
    this.buffer = "";
    const custom = this.custom;
    if (custom) { this.custom = null; try { custom.stop(); } catch { /* ignore */ } }
    const child = this.child;
    if (!child) return;
    this.child = null;
    killChild(child, "SIGTERM");
    setTimeout(() => { killChild(child, "SIGKILL"); }, 2000).unref();
  }

  /** Missing binary: an actionable error, or a labelled demo stream for `open`. */
  private fallback(req: AgentRunRequest, runId: number): void {
    if (this.opts.demoFallback === false) {
      this.emit("event", {
        type: "error",
        message: `Agent "${this.opts.adapter.label}" is not available: "${this.opts.bin}" was not found. ${this.opts.adapter.installHint}`,
      } as AgentEvent);
      this.emit("event", { type: "done" } as AgentEvent);
      return;
    }
    this.runDemo(req, runId);
  }

  /** Canned stream used when the real CLI is unavailable. Always labelled as demo. */
  private runDemo(req: AgentRunRequest, runId: number): void {
    const bin = this.opts.adapter.defaultBin;
    const reply =
      `Demo mode — the \`${bin}\` CLI was not found on PATH, so this is a canned response.\n\n` +
      `You asked (${req.preset || "default"}/${req.model || "default model"}): "${req.prompt}"\n\n` +
      `Install the CLI or set its path, then ask again to get a live stream with real tool calls and diffs.`;
    let i = 0;
    const tick = () => {
      if (runId !== this.runId) return;
      if (i >= reply.length) {
        this.demoTimer = null;
        this.emit("event", {
          type: "toolCall",
          tool: { id: "demo-tool", name: "read_file", input: "README.md", output: "(demo output)", status: "done" },
        } as AgentEvent);
        this.emit("event", { type: "done" } as AgentEvent);
        return;
      }
      this.emit("event", { type: "token", text: reply.slice(i, i += 4) } as AgentEvent);
      this.demoTimer = setTimeout(tick, 18);
    };
    tick();
  }
}

function killChild(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  try {
    if (pid && process.platform !== "win32") {
      process.kill(-pid, signal);
      return;
    }
  } catch { /* group kill failed, fall through */ }
  try { child.kill(signal); } catch { /* already gone */ }
}
