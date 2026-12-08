/**
 * OpenTUI Git — small, dependency-free wrapper around the `git` binary.
 *
 * Every command runs with `execFile` (argv, never a shell) inside the
 * workspace root. Mutating commands are serialized so the index lock is
 * never contended by two UI actions at once.
 */
import { execFile } from "child_process";
import { promises as fs } from "fs";
import * as path from "path";
import ignore, { Ignore } from "ignore";

export interface GitFile {
  /** POSIX-style path relative to the workspace root. */
  rel: string;
  /** Single-letter porcelain status (M, A, D, R, C, U…). */
  status: string;
  /** Original path for renames/copies. */
  origPath?: string;
}

export interface GitStatus {
  repo: boolean;
  root?: string;
  branch?: string;
  detached?: boolean;
  ahead?: number;
  behind?: number;
  staged: GitFile[];
  unstaged: GitFile[];
  untracked: GitFile[];
  conflicted: GitFile[];
  clean: boolean;
  error?: string;
}

export interface GitDiff {
  rel: string;
  staged: boolean;
  diff: string;
}

const MAX_BUFFER = 16 * 1024 * 1024;
const TIMEOUT = 20000;
const MAX_DIFF_FILE = 1024 * 1024;
const CONFLICT_PAIRS = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

export class GitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitError";
  }
}

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

function run(cwd: string, args: string[], allowFail = false): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    execFile("git", args, {
      cwd,
      timeout: TIMEOUT,
      maxBuffer: MAX_BUFFER,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    }, (err, stdout, stderr) => {
      const out = String(stdout ?? "");
      const errOut = String(stderr ?? "");
      const code = err && typeof (err as NodeJS.ErrnoException).code === "number"
        ? Number((err as NodeJS.ErrnoException).code)
        : err ? 1 : 0;
      if (err && !allowFail) {
        const message = (errOut || err.message || `git ${args[0] ?? ""} failed`).trim();
        reject(new GitError(message));
        return;
      }
      resolve({ stdout: out, stderr: errOut, code });
    });
  });
}

const emptyStatus = (error?: string): GitStatus => ({
  repo: false, staged: [], unstaged: [], untracked: [], conflicted: [], clean: true, error,
});

/** Rejects absolute paths and traversal; returns a normalized POSIX relative path. */
function safeRel(rel: string): string {
  const raw = String(rel ?? "").replace(/\\/g, "/");
  if (!raw || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw new GitError("Invalid path.");
  const normalized = path.posix.normalize(raw);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
    throw new GitError("Path is outside the workspace.");
  }
  return normalized;
}

/** Pathspec magic keeps git from interpreting file names as globs or magic. */
const literal = (rel: string): string => `:(literal)${safeRel(rel)}`;

export class Git {
  readonly root: string;
  /** Mutations are serialized: git's index lock is a single global resource. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.then(() => undefined, () => undefined);
    return next;
  }

  async status(): Promise<GitStatus> {
    return this.enqueue(() => this.readStatus());
  }

  private async readStatus(): Promise<GitStatus> {
    const probe = await run(this.root, ["rev-parse", "--is-inside-work-tree"], true);
    if (probe.code !== 0 || probe.stdout.trim() !== "true") {
      return emptyStatus(probe.code !== 0 ? (probe.stderr.trim() || undefined) : undefined);
    }

    let branch = "";
    let detached = false;
    const symbolic = await run(this.root, ["symbolic-ref", "--short", "-q", "HEAD"], true);
    if (symbolic.code === 0) {
      branch = symbolic.stdout.trim();
    } else {
      detached = true;
      const oid = await run(this.root, ["rev-parse", "--short", "HEAD"], true);
      branch = oid.stdout.trim() || "HEAD";
    }

    let ahead = 0;
    let behind = 0;
    const ab = await run(this.root, ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"], true);
    if (ab.code === 0) {
      const [b, a] = ab.stdout.trim().split(/\s+/).map(n => Number(n) || 0);
      behind = b ?? 0;
      ahead = a ?? 0;
    }

    const raw = await run(this.root, [
      "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none",
    ]);
    const tokens = raw.stdout.split("\0");
    const staged: GitFile[] = [];
    const unstaged: GitFile[] = [];
    const untracked: GitFile[] = [];
    const conflicted: GitFile[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token || token.length < 3) continue;
      const x = token[0];
      const y = token[1];
      const rel = token.slice(3);
      if (x === "!" && y === "!") continue; // ignored
      const pair = `${x}${y}`;
      let origPath: string | undefined;
      if (x === "R" || x === "C" || y === "R" || y === "C") {
        const orig = tokens[++i];
        if (orig) origPath = orig;
      }
      const file: GitFile = origPath ? { rel, status: x, origPath } : { rel, status: x };
      if (CONFLICT_PAIRS.has(pair)) {
        conflicted.push({ rel, status: pair.includes("D") ? "D" : "U", origPath });
        continue;
      }
      if (x === "?" && y === "?") {
        untracked.push({ rel, status: "U" });
        continue;
      }
      if (x !== " " && x !== "?") staged.push(file);
      if (y !== " " && y !== "?") unstaged.push({ rel, status: y, origPath });
    }

    staged.sort(byPath);
    unstaged.sort(byPath);
    untracked.sort(byPath);
    conflicted.sort(byPath);
    return {
      repo: true,
      root: this.root,
      branch,
      detached,
      ahead,
      behind,
      staged,
      unstaged,
      untracked,
      conflicted,
      clean: !staged.length && !unstaged.length && !untracked.length && !conflicted.length,
    };
  }

  async diff(rel: string, opts: { staged?: boolean; untracked?: boolean } = {}): Promise<GitDiff> {
    const safe = safeRel(rel);
    return this.enqueue(async () => {
      if (opts.untracked && !opts.staged) {
        return { rel: safe, staged: false, diff: await this.untrackedDiff(safe) };
      }
      const args = ["diff", "--no-color", "--no-ext-diff"];
      if (opts.staged) args.push("--cached");
      args.push("--", literal(safe));
      const r = await run(this.root, args);
      return { rel: safe, staged: !!opts.staged, diff: r.stdout };
    });
  }

  /** Synthesizes a unified diff for a file git does not track yet. */
  private async untrackedDiff(rel: string): Promise<string> {
    const abs = path.resolve(this.root, rel);
    const stat = await fs.stat(abs).catch(() => null);
    if (!stat || !stat.isFile()) return "";
    if (stat.size > MAX_DIFF_FILE) return `Binary or large file (${stat.size} bytes) — not previewable.`;
    const buf = await fs.readFile(abs);
    if (buf.includes(0)) return "Binary file — not previewable.";
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    const header = [
      `diff --git a/${rel} b/${rel}`,
      "new file mode 100644",
      "index 0000000..0000000",
      "--- /dev/null",
      `+++ b/${rel}`,
      `@@ -0,0 +1,${lines.length} @@`,
    ];
    return header.concat(lines.map(line => `+${line}`)).join("\n");
  }

  async stage(paths: string[], all = false): Promise<void> {
    return this.enqueue(async () => {
      if (all) {
        await run(this.root, ["add", "-A", "--", "."]);
        return;
      }
      const rels = paths.map(safeRel);
      if (!rels.length) return;
      await run(this.root, ["add", "--", ...rels.map(literal)]);
    });
  }

  async unstage(paths: string[], all = false): Promise<void> {
    return this.enqueue(async () => {
      const rels = all ? ["."] : paths.map(safeRel);
      if (!rels.length) return;
      const hasHead = (await run(this.root, ["rev-parse", "--verify", "-q", "HEAD"], true)).code === 0;
      if (hasHead) {
        await run(this.root, ["reset", "-q", "HEAD", "--", ...(all ? ["."] : rels.map(literal))]);
      } else {
        // No commits yet: drop the entries from the index instead.
        await run(this.root, ["rm", "-r", "--cached", "--quiet", "--", ...(all ? ["."] : rels.map(literal))], true);
      }
    });
  }

  async commit(message: string): Promise<{ commit: string; subject: string }> {
    const msg = String(message ?? "").trim();
    if (!msg) throw new GitError("Commit message is required.");
    return this.enqueue(async () => {
      await run(this.root, ["commit", "--no-gpg-sign", "-m", msg]);
      const short = (await run(this.root, ["rev-parse", "--short", "HEAD"], true)).stdout.trim();
      const subject = (await run(this.root, ["log", "-1", "--pretty=%s"], true)).stdout.trim();
      return { commit: short, subject };
    });
  }

  async init(): Promise<void> {
    return this.enqueue(async () => { await run(this.root, ["init", "-q"]); });
  }

  async branches(): Promise<string[]> {
    return this.enqueue(async () => {
      const r = await run(this.root, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], true);
      if (r.code !== 0) return [];
      return r.stdout.split("\n").map(s => s.trim()).filter(Boolean).sort((a, b) => a.localeCompare(b));
    });
  }

  async checkout(branch: string): Promise<void> {
    const name = String(branch ?? "").trim();
    if (!name || name.startsWith("-") || /[\0\r\n]/.test(name)) throw new GitError("Invalid branch name.");
    return this.enqueue(async () => { await run(this.root, ["checkout", name]); });
  }
}

function byPath(a: GitFile, b: GitFile): number {
  return a.rel.localeCompare(b.rel);
}

export interface GitRepoStatus extends GitStatus {
  /** Workspace-relative repo id: "" for the workspace root, "proj1" for a nested repo. */
  id: string;
  /** Short display name (folder name). */
  name: string;
}

export interface GitWorkspaceStatus {
  repo: boolean;
  repos: GitRepoStatus[];
  error?: string;
}

/** Directories that never contain a project we want to surface. */
const SKIP_DIRS = new Set(["node_modules", ".git", ".opentui", "dist", "out", "build", ".DS_Store"]);
const MAX_DEPTH = 5;
const MAX_REPOS = 12;
const DISCOVERY_TTL = 5000;

/**
 * Discovers and manages every git repository inside one workspace.
 *
 * A single project folder usually has one repo at the root; a "container"
 * folder may hold several projects with their own `.git`. Repositories are
 * identified by their workspace-relative path (`""` = root), so every action
 * can be routed to the right repository without ever accepting arbitrary paths.
 */
export class GitWorkspace {
  readonly root: string;
  private ig: Ignore | null = null;
  private discovered: string[] | null = null;
  private discoveredAt = 0;
  private gitByRepo = new Map<string, Git>();

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  /** Clears caches after a repo is created/moved or when a manual refresh is requested. */
  invalidate(): void {
    this.discovered = null;
    this.discoveredAt = 0;
    this.gitByRepo.clear();
    this.ig = null;
  }

  private async loadIgnore(): Promise<Ignore | null> {
    if (this.ig) return this.ig;
    try {
      const text = await fs.readFile(path.join(this.root, ".gitignore"), "utf8");
      this.ig = ignore().add(text);
    } catch {
      this.ig = null;
    }
    return this.ig;
  }

  private ignored(rel: string): boolean {
    return this.ig ? (this.ig.ignores(rel) || this.ig.ignores(`${rel}/`)) : false;
  }

  /** Depth-limited walk; finds repos even inside a parent repo (nested projects). */
  async discover(force = false): Promise<string[]> {
    if (!force && this.discovered && Date.now() - this.discoveredAt < DISCOVERY_TTL) {
      return this.discovered;
    }
    await this.loadIgnore();
    const found: string[] = [];
    const walk = async (rel: string, depth: number): Promise<void> => {
      if (found.length >= MAX_REPOS) return;
      const abs = rel ? path.join(this.root, rel) : this.root;
      const isRepo = await fs.stat(path.join(abs, ".git")).then(() => true).catch(() => false);
      if (isRepo) found.push(rel);
      if (depth >= MAX_DEPTH || found.length >= MAX_REPOS) return;
      const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
      const dirs = entries
        .filter(e => e.isDirectory())
        .map(e => e.name)
        .filter(name => !SKIP_DIRS.has(name) && !name.startsWith("."))
        .sort((a, b) => a.localeCompare(b));
      for (const name of dirs) {
        if (found.length >= MAX_REPOS) return;
        const child = rel ? `${rel}/${name}` : name;
        if (this.ignored(child)) continue;
        await walk(child, depth + 1);
      }
    };
    await walk("", 0);
    // Root repo first, then nested repos alphabetically by id.
    found.sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a.localeCompare(b)));
    this.discovered = found;
    this.discoveredAt = Date.now();
    return found;
  }

  /** Normalizes a repo id and refuses anything outside the workspace. */
  private repoId(id: string): string {
    const raw = String(id ?? "").replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (!raw) return "";
    if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw new GitError("Invalid repository.");
    const normalized = path.posix.normalize(raw);
    if (normalized === "." || normalized === ".." || normalized.startsWith("../")) {
      throw new GitError("Repository is outside the workspace.");
    }
    return normalized;
  }

  private async gitFor(id: string, fresh = false): Promise<Git> {
    const repoId = this.repoId(id);
    const repos = await this.discover(fresh);
    if (!repos.includes(repoId)) throw new GitError("Unknown git repository.");
    let git = this.gitByRepo.get(repoId);
    if (!git) {
      git = new Git(path.join(this.root, repoId));
      this.gitByRepo.set(repoId, git);
    }
    return git;
  }

  async status(fresh = false): Promise<GitWorkspaceStatus> {
    if (fresh) this.discovered = null;
    const ids = await this.discover(fresh);
    const repos: GitRepoStatus[] = [];
    let lastError: string | undefined;
    for (const id of ids) {
      const git = await this.gitFor(id);
      try {
        const status = await git.status();
        if (!status.repo) continue;
        const name = id ? id.split("/").pop()! : path.basename(this.root) || "workspace";
        repos.push({ ...status, id, name });
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }
    return {
      repo: repos.length > 0,
      repos,
      error: repos.length ? undefined : lastError,
    };
  }

  async diff(repo: string, rel: string, opts: { staged?: boolean; untracked?: boolean } = {}): Promise<GitDiff & { repo: string }> {
    const git = await this.gitFor(repo);
    const result = await git.diff(rel, opts);
    return { ...result, repo: this.repoId(repo) };
  }

  async stage(repo: string, paths: string[], all = false): Promise<void> {
    await (await this.gitFor(repo)).stage(paths, all);
  }

  async unstage(repo: string, paths: string[], all = false): Promise<void> {
    await (await this.gitFor(repo)).unstage(paths, all);
  }

  async commit(repo: string, message: string): Promise<{ repo: string; commit: string; subject: string }> {
    const result = await (await this.gitFor(repo)).commit(message);
    return { repo: this.repoId(repo), ...result };
  }

  async init(repo = ""): Promise<string> {
    const repoId = this.repoId(repo);
    const abs = path.join(this.root, repoId);
    const stat = await fs.stat(abs).catch(() => null);
    if (!stat || !stat.isDirectory()) throw new GitError("Repository folder not found.");
    await new Git(abs).init();
    this.invalidate();
    return repoId;
  }

  async branches(repo: string): Promise<string[]> {
    return (await this.gitFor(repo)).branches();
  }

  async checkout(repo: string, branch: string): Promise<void> {
    await (await this.gitFor(repo)).checkout(branch);
  }
}
