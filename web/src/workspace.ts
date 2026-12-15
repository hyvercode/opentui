/**
 * OpenTUI Workspace — file index with .gitignore-style filtering.
 *
 * A workspace is a project directory. The index is built once per openWorkspace
 * and re-built after every agent run, so newly created files appear in the tree.
 */
import { promises as fs } from "fs";
import * as path from "path";
import ignore, { Ignore } from "ignore";

export interface WorkspaceFile {
  /** POSIX-style path relative to the workspace root (dirs end with "/"). */
  rel: string;
  dir: boolean;
  size: number;
}

/** A single match; `column` is 1-based within the (possibly clipped) `text`. */
export interface SearchMatch {
  line: number;
  column: number;
  length: number;
  text: string;
}

export interface SearchFileResult {
  rel: string;
  matches: SearchMatch[];
}

export interface SearchResult {
  query: string;
  files: SearchFileResult[];
  total: number;
  truncated: boolean;
}

export interface SearchOptions {
  query: string;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
}

const SKIP = new Set(["node_modules", ".git", ".opentui", "dist", "out", "build", ".DS_Store"]);
const PROTECTED = new Set(["node_modules", ".git", ".opentui"]);
const MAX_WRITE = 1024 * 1024;
const MAX_FILES = 5000;
/** Text search only reads reasonably sized files and stops at a hard result cap. */
const MAX_SEARCH_FILE = 512 * 1024;
const MAX_SEARCH_MATCHES = 500;
const MAX_MATCHES_PER_LINE = 10;
const MAX_QUERY = 256;
const SNIPPET_WIDTH = 320;

/** Builds the match pattern; invalid user regexes throw with the engine message. */
function searchPattern(opts: SearchOptions): RegExp {
  const raw = String(opts.query ?? "");
  const body = opts.regex ? raw : raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = opts.wholeWord ? `\\b(?:${body})\\b` : body;
  return new RegExp(pattern, "g" + (opts.caseSensitive ? "" : "i"));
}

/** Clips a long line around a match, keeping the reported column aligned. */
function snippet(line: string, index: number, length: number): { text: string; column: number } {
  if (line.length <= SNIPPET_WIDTH) return { text: line, column: index + 1 };
  const lead = Math.max(0, Math.floor((SNIPPET_WIDTH - length) / 3));
  const start = Math.max(0, index - lead);
  const end = Math.min(line.length, start + SNIPPET_WIDTH);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < line.length ? "…" : "";
  return { text: prefix + line.slice(start, end) + suffix, column: prefix.length + (index - start) + 1 };
}

export class Workspace {
  readonly root: string;
  private ig: Ignore | null = null;

  constructor(root: string) { this.root = path.resolve(root); }

  /** Reads .gitignore at the root (if any) so generated files stay out of the tree. */
  async loadIgnore(): Promise<void> {
    try {
      const text = await fs.readFile(path.join(this.root, ".gitignore"), "utf8");
      this.ig = ignore().add(text);
    } catch { this.ig = null; }
  }

  private ignored(rel: string, isDir: boolean): boolean {
    if (SKIP.has(path.basename(rel))) return true;
    const test = isDir ? `${rel}/` : rel;
    return this.ig ? (this.ig.ignores(test) || this.ig.ignores(rel)) : false;
  }

  /** Depth-first walk with a hard cap; returns paths sorted dirs-first, then alpha. */
  async listFiles(): Promise<WorkspaceFile[]> {
    const out: WorkspaceFile[] = [];
    const walk = async (rel: string, depth: number): Promise<void> => {
      if (out.length >= MAX_FILES) return;
      const abs = rel ? path.join(this.root, rel) : this.root;
      const entries = await fs.readdir(abs, { withFileTypes: true }).catch(() => []);
      const dirs = entries.filter(e => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
      const files = entries.filter(e => e.isFile()).sort((a, b) => a.name.localeCompare(b.name));
      for (const e of [...dirs, ...files]) {
        const child = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (this.ignored(child, true)) continue;
          out.push({ rel: `${child}/`, dir: true, size: 0 });
          if (depth < 12) await walk(child, depth + 1);
          if (out.length >= MAX_FILES) return;
        } else if (e.isFile()) {
          if (this.ignored(child, false)) continue;
          const size = await fs.stat(abs === this.root ? path.join(this.root, e.name) : path.join(this.root, child))
            .then(s => s.size).catch(() => 0);
          out.push({ rel: child, dir: false, size });
          if (out.length >= MAX_FILES) return;
        }
      }
    };
    await walk("", 0);
    return out;
  }

  /** Resolves a workspace-relative path, refusing anything outside the root. */
  private resolveSafe(rel: string): string {
    const abs = path.resolve(this.root, rel);
    const rootPrefix = this.root + path.sep;
    if (abs !== this.root && !abs.startsWith(rootPrefix)) throw new Error("outside workspace");
    return abs;
  }

  /** Reads a file for preview. Refuses anything escaping the root (traversal guard). */
  async read(rel: string): Promise<{ text: string; truncated: boolean }> {
    const abs = this.resolveSafe(rel);
    const stat = await fs.stat(abs);
    if (stat.isDirectory()) throw new Error("is a directory");
    const MAX = 512 * 1024; // 512 KB preview cap
    const buf = await fs.readFile(abs);
    const slice = buf.subarray(0, MAX);
    return { text: slice.toString("utf8"), truncated: buf.length > MAX };
  }

  /** Reads raw bytes (markdown images). Capped so a preview can't pull a huge blob. */
  async readBinary(rel: string): Promise<Buffer> {
    const abs = this.resolveSafe(rel);
    const stat = await fs.stat(abs);
    if (!stat.isFile()) throw new Error("not a file");
    if (stat.size > 10 * 1024 * 1024) throw new Error("file too large");
    return fs.readFile(abs);
  }

  /** Validates a user-supplied path for mutation; never allows root/protected paths. */
  private mutableRel(rel: string): string {
    const clean = String(rel ?? "").replace(/\\/g, "/").replace(/^\/+/, "").trim().replace(/\/+$/, "");
    if (!clean) throw new Error("Path is required.");
    if (path.isAbsolute(clean) || clean.split("/").includes("..")) throw new Error("Use a workspace-relative path.");
    const segments = clean.split("/").filter(Boolean);
    if (segments.some(x => PROTECTED.has(x))) throw new Error(`Cannot modify protected path: ${clean}`);
    this.resolveSafe(clean);
    return clean;
  }

  /** Creates an empty file or folder (parents are created as needed). */
  async create(rel: string, dir: boolean): Promise<string> {
    const clean = this.mutableRel(rel);
    const abs = this.resolveSafe(clean);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    if (dir) await fs.mkdir(abs);
    else await fs.writeFile(abs, "", { encoding: "utf8", flag: "wx" });
    return clean;
  }

  /** Saves text to an existing file. Refuses directories and oversized writes. */
  async write(rel: string, text: string): Promise<string> {
    const clean = this.mutableRel(rel);
    const abs = this.resolveSafe(clean);
    const stat = await fs.stat(abs).catch(() => null);
    if (!stat || !stat.isFile()) throw new Error("File not found.");
    const body = String(text ?? "");
    if (body.length > MAX_WRITE) throw new Error("File is too large to edit here (max 1 MB).");
    await fs.writeFile(abs, body, "utf8");
    return clean;
  }

  /** Renames/moves a file or folder inside the workspace. */
  async rename(fromRel: string, toRel: string): Promise<{ from: string; to: string }> {
    const from = this.mutableRel(fromRel);
    const to = this.mutableRel(toRel);
    if (from === to) throw new Error("Source and destination are the same.");
    const absFrom = this.resolveSafe(from);
    const absTo = this.resolveSafe(to);
    const stat = await fs.stat(absFrom).catch(() => null);
    if (!stat) throw new Error("Source not found.");
    if (stat.isDirectory() && (absTo === absFrom || absTo.startsWith(absFrom + path.sep))) {
      throw new Error("A folder cannot be moved into itself.");
    }
    if (await fs.stat(absTo).catch(() => null)) throw new Error("Destination already exists.");
    await fs.mkdir(path.dirname(absTo), { recursive: true });
    await fs.rename(absFrom, absTo);
    return { from, to };
  }

  /** Deletes a file or folder; protected paths and the workspace root are refused. */
  async remove(rel: string): Promise<string> {
    const clean = this.mutableRel(rel);
    const abs = this.resolveSafe(clean);
    const stat = await fs.stat(abs).catch(() => null);
    if (!stat) throw new Error("Path not found.");
    await fs.rm(abs, { recursive: stat.isDirectory(), force: false });
    return clean;
  }

  /** Snapshot of the tree used as the workspace's shared context baseline. */
  async contextList(): Promise<string[]> {
    return (await this.listFiles()).filter(f => !f.dir && f.size < 256 * 1024).map(f => f.rel);
  }

  /**
   * Text search across the indexed tree. Ignores binary/large files and stops
   * once the result cap is reached so a broad query cannot stall the host.
   */
  async search(opts: SearchOptions): Promise<SearchResult> {
    const query = String(opts.query ?? "");
    if (!query) return { query, files: [], total: 0, truncated: false };
    if (query.length > MAX_QUERY) throw new Error(`Search query is too long (max ${MAX_QUERY} characters).`);
    const re = searchPattern(opts);
    const files: SearchFileResult[] = [];
    let total = 0;
    let truncated = false;

    for (const entry of await this.listFiles()) {
      if (entry.dir || entry.size > MAX_SEARCH_FILE) continue;
      if (total >= MAX_SEARCH_MATCHES) { truncated = true; break; }

      const buf = await fs.readFile(this.resolveSafe(entry.rel)).catch(() => null);
      if (!buf || buf.includes(0)) continue; // unreadable or binary

      const matches: SearchMatch[] = [];
      const lines = buf.toString("utf8").replace(/\r\n?/g, "\n").split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        re.lastIndex = 0;
        let m: RegExpExecArray | null;
        let onLine = 0;
        while ((m = re.exec(line)) !== null) {
          if (m[0].length === 0) { re.lastIndex++; continue; } // zero-width match: skip, never loop forever
          if (onLine >= MAX_MATCHES_PER_LINE) break;
          onLine++;
          const s = snippet(line, m.index, m[0].length);
          matches.push({ line: i + 1, column: s.column, length: m[0].length, text: s.text });
          if (++total >= MAX_SEARCH_MATCHES) { truncated = true; break; }
        }
        if (truncated) break;
      }
      if (matches.length) files.push({ rel: entry.rel, matches });
      if (truncated) break;
    }

    return { query, files, total, truncated };
  }
}
