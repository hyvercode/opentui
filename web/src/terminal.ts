/**
 * OpenTUI Workspace — real PTY shell session.
 *
 * One `Terminal` wraps one pseudo-terminal (node-pty) whose working directory
 * starts at the workspace root. Because it is a real PTY, interactive programs,
 * colors, prompts, resize and full-screen TUIs all work exactly as in a native
 * terminal.
 *
 * node-pty is loaded lazily so a missing/broken native build cannot take the
 * whole host down: the failure is reported as a terminal error instead.
 */
import { EventEmitter } from "events";
import type { IPty } from "node-pty";

export interface TerminalOptions {
  cwd: string;
  /** Shell binary; defaults to $SHELL (POSIX) or cmd.exe (Windows). */
  shell?: string;
  env?: NodeJS.ProcessEnv;
  cols?: number;
  rows?: number;
}

interface PtyModule {
  spawn(file: string, args: string[], opts: {
    name: string; cols: number; rows: number; cwd: string; env: NodeJS.ProcessEnv;
  }): IPty;
}

const IS_WINDOWS = process.platform === "win32";

function defaultShell(): string {
  if (IS_WINDOWS) return process.env.ComSpec || "cmd.exe";
  return process.env.SHELL || "/bin/sh";
}

/** Lazy, cached loader: a failed native module must not crash the host. */
let ptyModule: PtyModule | null | undefined;
function loadPty(): PtyModule | null {
  if (ptyModule !== undefined) return ptyModule;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    ptyModule = require("node-pty") as PtyModule;
  } catch {
    ptyModule = null;
  }
  return ptyModule;
}

export class Terminal extends EventEmitter {
  private term: IPty | null = null;
  private shellPath: string;
  private currentCwd: string;
  private started = false;
  private exited = false;
  private killed = false;
  private cols: number;
  private rows: number;

  constructor(private opts: TerminalOptions) {
    super();
    this.shellPath = opts.shell || defaultShell();
    this.currentCwd = opts.cwd;
    this.cols = Number.isFinite(opts.cols) && opts.cols! > 0 ? Math.min(1000, Math.floor(opts.cols!)) : 80;
    this.rows = Number.isFinite(opts.rows) && opts.rows! > 0 ? Math.min(500, Math.floor(opts.rows!)) : 24;
  }

  get cwd(): string { return this.currentCwd; }
  get shell(): string { return this.shellPath; }
  get running(): boolean { return this.started && !this.exited && !this.killed; }

  /** Spawns the PTY. Idempotent while running. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.exited = false;
    this.killed = false;
    const pty = loadPty();
    if (!pty) {
      this.emit("error", "node-pty is not available on this host (native module failed to load).");
      this.finish(1);
      return;
    }
    try {
      this.term = pty.spawn(this.shellPath, [], {
        name: "xterm-256color",
        cols: this.cols,
        rows: this.rows,
        cwd: this.currentCwd,
        env: { ...process.env, ...this.opts.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      });
    } catch (err) {
      this.emit("error", err instanceof Error ? err.message : String(err));
      this.finish(1);
      return;
    }
    const term = this.term;
    term.onData((data: string) => this.emit("data", data));
    term.onExit(({ exitCode }: { exitCode: number }) => this.finish(exitCode));
  }

  /** Raw keystrokes from xterm (control sequences included). */
  write(data: string): void {
    if (!this.running || !this.term) return;
    try { this.term.write(data); } catch { /* pty is going away */ }
  }

  /** Resizes the PTY so full-screen programs reflow correctly. */
  resize(cols: number, rows: number): void {
    if (!this.running || !this.term) return;
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return;
    const c = Math.max(1, Math.min(1000, Math.floor(cols)));
    const r = Math.max(1, Math.min(500, Math.floor(rows)));
    this.cols = c;
    this.rows = r;
    try { this.term.resize(c, r); } catch { /* pty is gone */ }
  }

  /** Terminates the shell. */
  kill(): void {
    if (this.killed) return;
    this.killed = true;
    const term = this.term;
    if (!term) { this.finish(0); return; }
    try { term.kill(); } catch { /* already gone */ }
    // A wedged child could ignore SIGHUP; make sure the session is released.
    setTimeout(() => this.finish(0), 1500).unref();
  }

  /** Emits `exit` exactly once; safe from exit, error and kill paths. */
  private finish(code: number): void {
    if (this.exited) return;
    this.exited = true;
    this.term = null;
    this.emit("exit", code);
  }
}
