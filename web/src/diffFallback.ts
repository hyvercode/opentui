/**
 * Fallback diffs for agents that do not emit native diff events.
 *
 * Git workspaces: snapshot dirty paths before a run and emit unified diffs only
 * for files that changed during the run (pre-existing dirty files excluded).
 * Non-git workspaces (optional): snapshot file hashes/content (size-capped)
 * before a run and emit capped diffs for files changed during the run.
 * Adapter-emitted diffs take precedence (deduped by file path).
 */
import { promises as fs } from "fs";
import * as path from "path";
import * as crypto from "crypto";
import { AgentDiff } from "./agents/types";
import { GitWorkspace, GitWorkspaceStatus, GitRepoStatus, GitFile } from "./git";

interface SnapshotEntry {
  hash: string;
  size: number;
  /** Stored only for small text files so a during-run diff can be computed. */
  text?: string;
}

export type DiffFallbackBaseline =
  | { kind: "git"; gitDirty: Set<string> }
  | { kind: "snapshot"; files: Map<string, SnapshotEntry> };

const MAX_FILES = 40;
const MAX_PATCH_BYTES = 100 * 1024;
const MAX_TOTAL_BYTES = 300 * 1024;

// Non-git snapshot caps (best-effort, bounded).
const SNAP_MAX_FILES = 400;
const SNAP_MAX_FILE_BYTES = 128 * 1024;
const SNAP_MAX_TEXT_BYTES = 64 * 1024;
const SNAP_MAX_TOTAL_TEXT_BYTES = 2 * 1024 * 1024;
const SNAP_SKIP_DIRS = new Set([".git", ".opentui", "node_modules", "dist", "out", "build", ".next", ".turbo", ".cache", "coverage"]);

/** Workspace-relative path for a repo-relative git status entry. */
function wsRel(repoId: string, rel: string): string {
  return repoId ? `${repoId}/${rel}` : rel;
}

/** Finds the git repo that owns a workspace-relative file (longest prefix wins). */
function repoForFile(status: GitWorkspaceStatus, fileRel: string): GitRepoStatus | null {
  let best: GitRepoStatus | null = null;
  for (const repo of status.repos) {
    const id = repo.id;
    if (id === "") {
      if (!best) best = repo;
      continue;
    }
    if (fileRel === id || fileRel.startsWith(id + "/")) {
      if (!best || id.length > best.id.length) best = repo;
    }
  }
  return best;
}

function repoRel(repo: GitRepoStatus, fileRel: string): string {
  return repo.id === "" ? fileRel : fileRel.slice(repo.id.length + 1);
}

function fileIn(list: GitFile[], rel: string): GitFile | undefined {
  return list.find(f => f.rel === rel);
}

function trimPatch(patch: string, maxBytes: number): string {
  if (Buffer.byteLength(patch, "utf8") <= maxBytes) return patch;
  let out = Buffer.from(patch, "utf8").subarray(0, Math.max(0, maxBytes)).toString("utf8");
  out = out.replace(/\uFFFD/g, "");
  return `${out}\n… (diff truncated, ${Buffer.byteLength(patch, "utf8")} bytes total)`;
}

export interface WorkspaceLike {
  root: string;
}

/** Snapshot of dirty paths/files before a run. Git takes precedence; non-git may use a capped hash snapshot. */
export async function captureGitBaseline(
  git: GitWorkspace | null,
  workspace?: WorkspaceLike | null,
): Promise<DiffFallbackBaseline | null> {
  if (git) {
    try {
      const status = await git.status();
      if (status.repo) {
        const gitDirty = new Set<string>();
        for (const repo of status.repos) {
          for (const list of [repo.staged, repo.unstaged, repo.untracked, repo.conflicted]) {
            for (const f of list) gitDirty.add(wsRel(repo.id, f.rel));
          }
        }
        return { kind: "git", gitDirty };
      }
      // git workspace handle exists but directory is not a repo: fall through to snapshot
    } catch {
      // fall through to snapshot if available
    }
  }
  if (workspace?.root) {
    try {
      const files = await snapshotWorkspace(workspace.root);
      return { kind: "snapshot", files };
    } catch {
      return { kind: "snapshot", files: new Map() };
    }
  }
  return null;
}

/**
 * Best-effort unified diff for one changed file in the current git state.
 * Prefers unstaged/staged/untracked views based on where the file appears now.
 */
async function diffForFile(
  git: GitWorkspace, repo: GitRepoStatus, fileRel: string,
): Promise<string> {
  const rel = repoRel(repo, fileRel);
  const parts: string[] = [];

  if (fileIn(repo.untracked, rel)) {
    const d = await git.diff(repo.id, rel, { untracked: true }).catch(() => null);
    if (d?.diff) parts.push(d.diff);
    return parts.join("\n");
  }

  if (fileIn(repo.unstaged, rel) || fileIn(repo.conflicted, rel)) {
    const d = await git.diff(repo.id, rel).catch(() => null);
    if (d?.diff) parts.push(d.diff);
  }
  if (fileIn(repo.staged, rel)) {
    const d = await git.diff(repo.id, rel, { staged: true }).catch(() => null);
    if (d?.diff && !parts.includes(d.diff)) parts.push(d.diff);
  }
  if (parts.length) return parts.join("\n");

  // Fallback: ask git anyway (covers edge cases in status bucketing).
  const wt = await git.diff(repo.id, rel).catch(() => null);
  if (wt?.diff) return wt.diff;
  const st = await git.diff(repo.id, rel, { staged: true }).catch(() => null);
  return st?.diff ?? "";
}

export interface CollectOpts {
  git: GitWorkspace | null;
  workspace?: WorkspaceLike | null;
  baseline: DiffFallbackBaseline | null;
  /** Adapter-emitted diff file paths (workspace-relative) to never duplicate. */
  existingDiffFiles: Set<string>;
  maxFiles?: number;
  maxPatchBytes?: number;
  maxTotalBytes?: number;
}

/**
 * Collects fallback diffs for files changed during the run.
 * Supports git baselines and capped non-git hash snapshots.
 */
export async function collectFallbackDiffs(opts: CollectOpts): Promise<AgentDiff[]> {
  const { git, workspace, baseline, existingDiffFiles } = opts;
  if (!baseline) return [];

  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const maxPatchBytes = opts.maxPatchBytes ?? MAX_PATCH_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_BYTES;

  if (baseline.kind === "git") {
    if (!git) return [];
    let status: GitWorkspaceStatus;
    try { status = await git.status(); } catch { return []; }
    if (!status.repo) return [];

    const changed: string[] = [];
    for (const repo of status.repos) {
      for (const list of [repo.staged, repo.unstaged, repo.untracked, repo.conflicted]) {
        for (const f of list) {
          const rel = wsRel(repo.id, f.rel);
          if (!baseline.gitDirty.has(rel)) changed.push(rel);
        }
      }
    }
    const unique = [...new Set(changed)].sort();
    const out: AgentDiff[] = [];
    let total = 0;
    for (const fileRel of unique) {
      if (out.length >= maxFiles || total >= maxTotalBytes) break;
      if (!fileRel || existingDiffFiles.has(fileRel)) continue;
      const repo = repoForFile(status, fileRel);
      if (!repo) continue;
      let patch = "";
      try { patch = await diffForFile(git, repo, fileRel); } catch { continue; }
      if (!patch) continue;
      patch = trimPatch(patch, Math.min(maxPatchBytes, maxTotalBytes - total));
      if (!patch) continue;
      out.push({ file: fileRel, patch });
      total += Buffer.byteLength(patch, "utf8");
    }
    return out;
  }

  if (baseline.kind === "snapshot") {
    if (!workspace?.root) return [];
    return collectSnapshotFallbackDiffs(workspace.root, baseline.files, existingDiffFiles, {
      maxFiles, maxPatchBytes, maxTotalBytes,
    });
  }
  return [];
}

async function snapshotWorkspace(root: string): Promise<Map<string, SnapshotEntry>> {
  const files = new Map<string, SnapshotEntry>();
  let totalText = 0;

  const walk = async (absDir: string, relDir: string): Promise<void> => {
    if (files.size >= SNAP_MAX_FILES) return;
    let entries: import("fs").Dirent[];
    try { entries = await fs.readdir(absDir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (files.size >= SNAP_MAX_FILES) return;
      if (e.name === "." || e.name === "..") continue;
      const childRel = relDir ? `${relDir}/${e.name}` : e.name;
      const childAbs = path.join(absDir, e.name);
      if (e.isDirectory()) {
        if (SNAP_SKIP_DIRS.has(e.name)) continue;
        await walk(childAbs, childRel);
      } else if (e.isFile()) {
        let st: import("fs").Stats;
        try { st = await fs.stat(childAbs); } catch { continue; }
        if (!st.isFile() || st.size > SNAP_MAX_FILE_BYTES) continue;
        let buf: Buffer;
        try { buf = await fs.readFile(childAbs); } catch { continue; }
        if (buf.includes(0)) continue; // binary
        const hash = crypto.createHash("sha1").update(buf).digest("hex");
        const entry: SnapshotEntry = { hash, size: buf.length };
        if (buf.length <= SNAP_MAX_TEXT_BYTES && totalText + buf.length <= SNAP_MAX_TOTAL_TEXT_BYTES) {
          entry.text = buf.toString("utf8");
          totalText += buf.length;
        }
        files.set(childRel, entry);
      }
    }
  };

  await walk(root, "");
  return files;
}

function unifiedDiff(file: string, oldText: string, newText: string): string {
  if (oldText === newText) return "";
  const a = oldText.replace(/\r\n?/g, "\n").split("\n");
  const b = newText.replace(/\r\n?/g, "\n").split("\n");
  if (a.length && a[a.length - 1] === "") a.pop();
  if (b.length && b[b.length - 1] === "") b.pop();
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  let ae = a.length, be = b.length;
  while (ae > i && be > i && a[ae - 1] === b[be - 1]) { ae--; be--; }
  if (i === ae && i === be) return "";
  const lines = [
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -${i + 1},${ae - i} +${i + 1},${be - i} @@`,
  ];
  for (let k = i; k < ae; k++) lines.push("-" + a[k]);
  for (let k = i; k < be; k++) lines.push("+" + b[k]);
  return lines.join("\n") + "\n";
}

async function collectSnapshotFallbackDiffs(
  root: string,
  baseline: Map<string, SnapshotEntry>,
  existingDiffFiles: Set<string>,
  caps: { maxFiles: number; maxPatchBytes: number; maxTotalBytes: number },
): Promise<AgentDiff[]> {
  const current = await snapshotWorkspace(root).catch(() => new Map<string, SnapshotEntry>());
  const changed: string[] = [];
  for (const [rel, entry] of current.entries()) {
    const prev = baseline.get(rel);
    if (!prev || prev.hash !== entry.hash) changed.push(rel);
  }
  // deletions: present before, missing now (and within snapshot scope)
  for (const rel of baseline.keys()) {
    if (!current.has(rel)) changed.push(rel);
  }
  changed.sort();

  const out: AgentDiff[] = [];
  let total = 0;
  for (const rel of changed) {
    if (out.length >= caps.maxFiles || total >= caps.maxTotalBytes) break;
    if (!rel || existingDiffFiles.has(rel)) continue;
    const prev = baseline.get(rel);
    const now = current.get(rel);
    if (prev && now && prev.hash === now.hash) continue;

    let patch = "";
    if (!now) {
      if (typeof prev?.text === "string") patch = unifiedDiff(rel, prev.text, "");
      else continue; // deletion without stored base text: skip to stay bounded/accurate
    } else {
      const newText = typeof now.text === "string" ? now.text : undefined;
      const oldText = typeof prev?.text === "string" ? prev.text : "";
      if (newText === undefined) {
        // changed/new but too large to store text: emit a small placeholder diff
        if (!prev) patch = `--- /dev/null\n+++ b/${rel}\n@@ -0,0 +1 @@\n+(binary or large file changed)\n`;
        else if (prev.hash !== now.hash) patch = `--- a/${rel}\n+++ b/${rel}\n@@ -1 +1 @@\n-(large file changed)\n+(large file changed)\n`;
        else continue;
      } else {
        patch = unifiedDiff(rel, oldText, newText);
      }
    }
    if (!patch) continue;
    patch = trimPatch(patch, Math.min(caps.maxPatchBytes, caps.maxTotalBytes - total));
    if (!patch) continue;
    out.push({ file: rel, patch });
    total += Buffer.byteLength(patch, "utf8");
  }
  return out;
}
