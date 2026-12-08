/**
 * OpenTUI application cache — `~/.opentui`.
 *
 * One home for machine-local app state that is NOT part of any project
 * (per-project memory lives in `<project>/.opentui/`). Currently it stores the
 * recent-projects history; future caches (UI prefs, CLI probes) go here too.
 *
 * Writes are atomic (tmp file + rename) so a crash mid-save can never leave a
 * torn JSON file behind.
 */
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

/** The app-level cache directory: `<home>/.opentui` (override with OPENTUI_CACHE_DIR). */
export function cacheDir(): string {
  return process.env.OPENTUI_CACHE_DIR || path.join(os.homedir(), ".opentui");
}

/** Serialize writes so concurrent snapshots can never race. */
let writeChain: Promise<void> = Promise.resolve();

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await fs.promises.readFile(path.join(cacheDir(), file), "utf8")) as T;
  } catch {
    return fallback;                                   // missing or corrupt → default
  }
}

export async function writeJson(file: string, data: unknown): Promise<void> {
  const run = writeChain.then(async () => {
    const dir = cacheDir();
    await fs.promises.mkdir(dir, { recursive: true });
    const target = path.join(dir, file);
    const tmp = path.join(dir, `.${file}-${process.pid}-${Date.now()}.tmp`);
    await fs.promises.writeFile(tmp, JSON.stringify(data, null, 2));
    await fs.promises.rename(tmp, target);
  });
  writeChain = run.catch(() => {});                    // keep the chain alive on failure
  await run;
}

const RECENT_FILE = "recent-projects.json";
const RECENT_LIMIT = 12;
const PREFS_FILE = "prefs.json";

interface Prefs { lastAgent?: string }

/** Remembers the agent the user last chose, so new sessions/workspaces can default to it. */
export async function loadLastAgent(): Promise<string | null> {
  const prefs = await readJson<Prefs>(PREFS_FILE, {});
  const agent = typeof prefs.lastAgent === "string" ? prefs.lastAgent.trim() : "";
  return agent || null;
}

/** Persists the last chosen agent (best-effort; never overwrites existing sessions). */
export async function saveLastAgent(agent: string): Promise<void> {
  const prefs = await readJson<Prefs>(PREFS_FILE, {});
  prefs.lastAgent = String(agent || "").trim();
  await writeJson(PREFS_FILE, prefs);
}

/** Reads the recent list, dropping entries whose directory no longer exists. */
export async function loadRecentProjects(): Promise<string[]> {
  const raw = await readJson<unknown>(RECENT_FILE, []);
  if (!Array.isArray(raw)) return [];
  const paths = raw.map(String).filter(Boolean);
  const existing: string[] = [];
  for (const dir of paths) {
    const isDir = await fs.promises.stat(dir).then(s => s.isDirectory()).catch(() => false);
    if (isDir) existing.push(dir);
  }
  return existing;
}

/** Moves `dir` to the front of the recent list (deduped, capped). */
export async function pushRecentProject(dir: string): Promise<string[]> {
  const resolved = path.resolve(dir);
  const list = [resolved, ...(await loadRecentProjects()).filter(p => p !== resolved)].slice(0, RECENT_LIMIT);
  await writeJson(RECENT_FILE, list);
  return list;
}

export async function removeRecentProject(dir: string): Promise<string[]> {
  const resolved = path.resolve(dir);
  const list = (await loadRecentProjects()).filter(p => p !== resolved);
  await writeJson(RECENT_FILE, list);
  return list;
}

export async function clearRecentProjects(): Promise<string[]> {
  await writeJson(RECENT_FILE, []);
  return [];
}
