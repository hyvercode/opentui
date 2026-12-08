/**
 * Binary discovery and probing for agent CLIs.
 *
 * Electron and the browser host do not always inherit a login shell's PATH, so
 * we check a few common install locations and fall back to letting `spawn`
 * search PATH. Probes are always time-bounded: a hanging `--version` must never
 * block a prompt.
 */
import { spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { cacheDir } from "../appCache";

const VERSION_TIMEOUT_MS = 1500;

/** True when stderr is the usage text of macOS's `/usr/bin/open`, not the Open CLI. */
export function isSystemOpenerOutput(text: string): boolean {
  return /unrecognized option .*--(?:json|version)|Usage: open \[-e\]/i.test(text);
}

/** Directories a GUI-launched host often misses. `/usr/bin` is excluded so the
 *  macOS system `open` is never mistaken for the Open CLI. */
function commonDirs(): string[] {
  const home = os.homedir();
  return [
    path.join(home, ".local", "bin"),
    path.join(home, ".bun", "bin"),
    path.join(home, ".npm-global", "bin"),
    path.join(home, ".cargo", "bin"),
    path.join(home, ".local", "share", "pnpm"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ];
}

function isExecutable(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (process.platform !== "win32") fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidates(bin: string): string[] {
  if (process.platform !== "win32") return [bin];
  if (/\.(?:exe|cmd|bat)$/i.test(bin)) return [bin];
  return [bin, bin + ".exe", bin + ".cmd", bin + ".bat"];
}

/**
 * Resolves a bare command to an absolute path when it lives in a common install
 * dir. An explicit path (contains a separator) is returned unchanged, and a
 * bare name that is not found is returned as-is so `spawn` can still search PATH.
 */
export function resolveBin(bin: string): string {
  if (!bin) return bin;
  if (bin.includes("/") || bin.includes("\\") || /^[A-Za-z]:/.test(bin)) return bin;
  for (const dir of commonDirs()) {
    for (const name of candidates(bin)) {
      const full = path.join(dir, name);
      if (isExecutable(full)) return full;
    }
  }
  return bin;
}

export interface BinaryProbe {
  available: boolean;
  path: string;
  version?: string;
  output: string;
}

function firstVersionLine(output: string): string | undefined {
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && /\d+\.\d+/.test(trimmed)) return trimmed.slice(0, 120);
  }
  return output.trim().split(/\r?\n/)[0]?.slice(0, 120) || undefined;
}

/**
 * Spawns `bin args` and settles within ~1.5s. Never rejects: a missing or
 * hanging binary simply returns `available: false`.
 */
export function probeBinary(bin: string, args: string[] = ["--version"]): Promise<BinaryProbe> {
  const resolved = resolveBin(bin);
  return new Promise((resolve) => {
    let settled = false;
    let output = "";
    const done = (available: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ available, path: resolved, output, version: available ? firstVersionLine(output) : undefined });
    };
    let p: ReturnType<typeof spawn>;
    try {
      p = spawn(resolved, args, { shell: false });
    } catch {
      done(false);
      return;
    }
    const capture = (d: Buffer) => { output += d.toString("utf8"); if (output.length > 8192) output = output.slice(0, 8192); };
    p.stdout?.on("data", capture);
    p.stderr?.on("data", capture);
    p.on("error", () => done(false));
    p.on("close", (code) => done(code === 0 || code === 1));
    // Deliberately NOT unref'd: this timer settles the promise if the CLI hangs.
    setTimeout(() => { try { p.kill("SIGKILL"); } catch { /* already gone */ } done(output.length > 0); }, VERSION_TIMEOUT_MS);
  });
}

interface AgentConfigCache {
  mtimeMs: number;
  paths: Record<string, string>;
}
let configCache: AgentConfigCache | null = null;

/**
 * Optional per-agent binary overrides from `~/.opentui/agents.json`.
 * Accepts either `{ "open": "/path/to/open" }` or `{ "paths": { ... } }`.
 * Secrets are never stored here — only executable paths.
 */
export function agentConfigPaths(): Record<string, string> {
  const file = path.join(cacheDir(), "agents.json");
  try {
    const stat = fs.statSync(file);
    if (configCache && configCache.mtimeMs === stat.mtimeMs) return configCache.paths;
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const source = raw && typeof raw === "object" && raw.paths && typeof raw.paths === "object" ? raw.paths : raw;
    const paths: Record<string, string> = {};
    if (source && typeof source === "object" && !Array.isArray(source)) {
      for (const [id, value] of Object.entries(source)) {
        if (typeof value === "string" && value.trim()) paths[id] = value.trim();
      }
    }
    configCache = { mtimeMs: stat.mtimeMs, paths };
    return paths;
  } catch {
    return {};
  }
}
