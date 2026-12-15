/**
 * OpenTUI Workspace web host.
 *
 * One HTTP server + one WebSocket per browser tab. The workspace (project
 * directory) is process-wide and shared by every session, which is what makes
 * the sessions "connected": files an agent creates/edits land in the same
 * directory and re-index the shared tree for all clients.
 *
 * UI  ⇄  this file (WebSocket JSON, mirrors shared/workspace-protocol.md)
 *         ⇄  open CLI via vendored openProcess (same as the VS Code host)
 */
import * as http from "http";
import * as fs from "fs";
import * as path from "path";
import * as zlib from "zlib";
import * as crypto from "crypto";
import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { AgentProcess } from "./agents/transport";
import { AgentAdapter, AgentCapabilities, AgentDetectResult, AgentEvent } from "./agents/types";
import { LEGACY_OPEN_MODELS } from "./agents/adapters/open";
import { DEFAULT_AGENT, agentIds, getAdapter, isKnownAgent, listAdapters } from "./agents/registry";
import { agentConfigPaths, resolveBin } from "./agents/detect";
import { Terminal } from "./terminal";
import { Workspace, WorkspaceFile } from "./workspace";
import { detectRunConfig } from "./runConfig";
import { GitWorkspace, GitWorkspaceStatus } from "./git";
import { captureGitBaseline, collectFallbackDiffs, DiffFallbackBaseline } from "./diffFallback";
import { sessionStore, StoredSession, SessionConfig, PathRef } from "./sessionStore";
import { loadRecentProjects, pushRecentProject, removeRecentProject, clearRecentProjects, loadLastAgent, saveLastAgent } from "./appCache";
import { addManualModel, listManualModels, removeManualModel } from "./settingsStore";
import { memberStore, Member, MemberPublic } from "./memberStore";
import { loadEnv, env } from "./env";
import { DatabaseManager, DB_TYPES, AgentDbConnection } from "./database";
import { agentDbEnv, agentDbTokenFor, appendAgentDbAudit, formatAgentDbPrompt, verifyAgentDbToken } from "./agentDbBridge";
import {
  appendComposioAudit, assertToolSlug, clearComposioKey, composioClient, composioConfigured,
  loadComposioKey, setComposioKey, ComposioError,
} from "./composio";
import { composioEnv, formatComposioPrompt } from "./composioBridge";
import { formatCodeRefs } from "./codeRefs";
import {
  collabStore, emptyCollabState, formatCollabPrompt, formatIncomingMessagePrompt,
  cleanCollabPath, cleanCollabText, redactSecrets, COLLAB_LIMITS,
  CollabAgent, CollabMessage, CollabNote, CollabNoteKind, CollabState, CollabTask, CollabTaskStatus,
} from "./collabStore";

interface Msg { id: string; role: string; text: string; tools: unknown[]; diffs: unknown[]; refs?: PathRef[]; from?: string; fromTitle?: string; time?: string; error?: string; interrupted?: boolean }
interface Session extends StoredSession {}

/** Skill catalog surfaced in the config UI; free-form values are always allowed. */
const SKILL_CATALOG = ["code-review", "testing", "refactoring", "debugging", "docs",
  "frontend", "backend", "devops", "security", "performance", "data", "architecture"];
/** Persona catalog; free-form values are always allowed. */
const PERSONA_CATALOG = ["Architect", "Senior Engineer", "Reviewer", "Tutor", "Pair Programmer",
  "Debugger", "Tech Writer", "SRE"];

/** Direct-message guard rails: stop agent-to-agent loops and duplicate sends. */
const MESSAGE_MAX_HOPS = 3;
const MESSAGE_DEDUPE_MS = 15_000;
const MESSAGE_COOLDOWN_MS = 750;

/** Image types the markdown preview may fetch from the open workspace. */
const RAW_IMAGE_TYPES: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif",
  webp: "image/webp", avif: "image/avif", bmp: "image/bmp", ico: "image/x-icon",
  svg: "image/svg+xml",
};

/** Content types for the static live preview (`/workspace/preview/*`). */
const PREVIEW_TYPES: Record<string, string> = {
  ...RAW_IMAGE_TYPES,
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8", js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8", cjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8", map: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8",
  woff: "font/woff", woff2: "font/woff2", ttf: "font/ttf", otf: "font/otf",
  mp4: "video/mp4", webm: "video/webm", mp3: "audio/mpeg", wav: "audio/wav",
};

/** Element-picker bridge injected into previewed HTML pages (same-origin). */
const INSPECT_SNIPPET = '<script src="/inspect-client.js" defer></script>';
function injectInspect(html: string): string {
  if (html.includes("inspect-client.js")) return html;
  if (/<\/head>/i.test(html)) return html.replace(/<\/head>/i, `${INSPECT_SNIPPET}</head>`);
  if (/<body[^>]*>/i.test(html)) return html.replace(/<body[^>]*>/i, (m) => `${m}${INSPECT_SNIPPET}`);
  return INSPECT_SNIPPET + html;
}

const uid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 9)}`;
const now = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const newConfig = (): SessionConfig => ({ persona: "", instructions: "", skills: [], avatar: "" });
const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);

/** Stable default title ("Session 3"), independent of the chat text. */
function nextSessionTitle(): string {
  let max = 0;
  for (const s of state.sessions) {
    const m = /^Session (\d+)$/.exec(s.title || "");
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `Session ${max + 1}`;
}

interface ServerState {
  sessions: Session[];
  activeId: string | null;
  workspace: Workspace | null;
  git: GitWorkspace | null;
  db: DatabaseManager;
  files: WorkspaceFile[];
  processes: Map<string, AgentProcess>;
  /** Shared cross-session board (tasks, notes, claimed files). */
  collab: CollabState;
  /** --cwd opens on the first client's `ready`. */
  pendingCwd: string | null;
}

/** In-memory sessions shared by all connected clients (single-user tool). */
const state: ServerState = {
  sessions: [],
  activeId: null,
  workspace: null,
  git: null,
  db: new DatabaseManager(() => state.workspace?.root ?? null),
  files: [],
  processes: new Map<string, AgentProcess>(),
  collab: emptyCollabState(),
  pendingCwd: null,
};
const clients = new Set<WebSocket>();
/** Shells are per browser tab: one map of terminalId -> Terminal for each socket. */
const terminals = new Map<WebSocket, Map<string, Terminal>>();
/** Authenticated member per socket (per workspace). */
const wsMembers = new Map<WebSocket, Member>();
/** Hop count of the message currently driving each session (loop prevention). */
const sessionHops = new Map<string, number>();
/** Recent outgoing messages and per-pair cooldowns, in memory only. */
const messageDedupe = new Map<string, number>();
const messageCooldown = new Map<string, number>();

function killTerminals(ws: WebSocket): void {
  const owned = terminals.get(ws);
  if (!owned) return;
  for (const term of owned.values()) term.kill();
  terminals.delete(ws);
}

/** Workspace switches invalidate every shell's cwd, so stop them all. */
function killAllTerminals(): void {
  for (const ws of [...terminals.keys()]) killTerminals(ws);
}


async function publicMembers(root: string) {
  const online = new Set<string>();
  for (const m of wsMembers.values()) online.add(m.id);
  const list = await memberStore.listMembers(root);
  return list.map(m => ({ ...m, online: online.has(m.id) }));
}
async function collabAuthPayload(root: string) {
  const hasMembers = await memberStore.hasMembers(root);
  return { hasMembers, members: await publicMembers(root), invites: await memberStore.listInvites(root) };
}
async function sendAuthState(ws: WebSocket): Promise<void> {
  if (!state.workspace) return;
  const root = state.workspace.root;
  const m = wsMembers.get(ws);
  send(ws, { type: "authState", ...(await collabAuthPayload(root)), me: m ? { id: m.id, name: m.name, role: m.role } : null });
}
function broadcastAuthState(): void {
  if (!state.workspace) return;
  for (const c of clients) void sendAuthState(c);
}
async function requireMember(ws: WebSocket): Promise<Member | null> {
  if (!state.workspace) return null;
  const root = state.workspace.root;
  if (!await memberStore.hasMembers(root)) return { id: "local", name: "Local", role: "owner", token: "", createdAt: 0 }; // no team configured -> open
  const m = wsMembers.get(ws);
  if (!m) {
    send(ws, { type: "authRequired", message: "Join this workspace with an invite token to collaborate." });
    return null;
  }
  // ensure still exists
  const fresh = await memberStore.getByToken(root, m.token);
  if (!fresh) { wsMembers.delete(ws); send(ws, { type: "authRequired", message: "Your access was revoked." }); return null; }
  wsMembers.set(ws, fresh);
  return fresh;
}
async function isOwner(ws: WebSocket): Promise<boolean> {
  const m = await requireMember(ws);
  return !!m && m.role === "owner";
}
async function canMutateWorkspace(ws: WebSocket): Promise<boolean> {
  if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); return false; }
  return !!(await requireMember(ws));
}
async function commitWorkspaceChange(payload: Record<string, unknown>): Promise<void> {
  await refreshIndex();
  broadcast({ type: "workspaceEntry", ...payload, at: Date.now() });
}
/** Persist sessions into the workspace memory; never blocks the stream. */
function remember(): void {
  if (!state.workspace) return;
  void sessionStore.save(state.workspace.root, state.sessions).catch(() => { /* best effort */ });
}

/** Broadcast to every connected tab; `except` skips the originating socket. */
function broadcast(msg: unknown, except?: WebSocket): void {
  const raw = JSON.stringify(msg);
  for (const ws of clients) if (ws !== except && ws.readyState === WebSocket.OPEN) ws.send(raw);
}
const send = (ws: WebSocket, msg: unknown): void => {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
};

/** Every session in the workspace shares this context: the full file index. */
function sharedContext(): string[] {
  return state.files.filter(f => !f.dir && f.size < 256 * 1024).map(f => f.rel);
}

/** Live roster shown on the board and in every prompt; never persisted. */
function collabRoster(): CollabAgent[] {
  return state.sessions.map(s => ({
    sessionId: s.id,
    title: s.title,
    persona: s.config.persona,
    status: state.processes.has(s.id) ? "working" : "idle",
    agent: s.agent,
    agentLabel: getAdapter(s.agent)?.label,
  }));
}

function collabPayload(): CollabState & { agents: CollabAgent[] } {
  return { ...state.collab, agents: collabRoster() };
}

function saveCollab(): void {
  if (!state.workspace) return;
  void collabStore.save(state.workspace.root, state.collab).catch(() => { /* best effort */ });
}

function broadcastCollab(except?: WebSocket): void {
  broadcast({ type: "collabUpdated", collab: collabPayload() }, except);
}

function pruneCollab(): void {
  const c = state.collab;
  if (c.tasks.length > COLLAB_LIMITS.tasks) c.tasks = c.tasks.slice(-COLLAB_LIMITS.tasks);
  if (c.notes.length > COLLAB_LIMITS.notes) c.notes = c.notes.slice(-COLLAB_LIMITS.notes);
  if (c.locks.length > COLLAB_LIMITS.locks) c.locks = c.locks.slice(-COLLAB_LIMITS.locks);
  if (c.messages.length > COLLAB_LIMITS.messages) c.messages = c.messages.slice(-COLLAB_LIMITS.messages);
}

/** Persist + broadcast one board mutation to every client (including the author). */
function commitCollab(): void {
  pruneCollab();
  state.collab.updatedAt = Date.now();
  saveCollab();
  broadcastCollab();
}

function sessionFor(m: Record<string, unknown>): Session | undefined {
  return state.sessions.find(s => s.id === String(m.sessionId ?? ""));
}

/** Session deletion must not leave dangling owners or permanent file claims. */
function releaseCollabSession(sessionId: string): void {
  let changed = false;
  for (const task of state.collab.tasks) {
    if (task.owner !== sessionId) continue;
    task.owner = "";
    if (task.status === "doing") task.status = "todo";
    task.updatedAt = Date.now();
    changed = true;
  }
  const before = state.collab.locks.length;
  state.collab.locks = state.collab.locks.filter(lock => lock.sessionId !== sessionId);
  if (state.collab.locks.length !== before) changed = true;
  const beforeMessages = state.collab.messages.length;
  state.collab.messages = state.collab.messages.filter(msg => msg.from !== sessionId && msg.to !== sessionId);
  if (state.collab.messages.length !== beforeMessages) changed = true;
  sessionHops.delete(sessionId);
  if (changed) commitCollab();
}

/** Renames should not leave old titles on notes/claims (roster resolves owner titles live). */
function retitleCollabSession(sessionId: string, title: string): void {
  let changed = false;
  for (const note of state.collab.notes) {
    if (note.sessionId === sessionId && note.sessionTitle !== title) { note.sessionTitle = title; changed = true; }
  }
  for (const lock of state.collab.locks) {
    if (lock.sessionId === sessionId && lock.sessionTitle !== title) { lock.sessionTitle = title; changed = true; }
  }
  if (changed) commitCollab();
}

function fileSnapshot(): Map<string, number> {
  const map = new Map<string, number>();
  for (const file of state.files) if (!file.dir) map.set(file.rel, file.size);
  return map;
}

/** Best-effort changed-file list: index size delta + diff events (same-size edits). */
function changedFilesSince(before: Map<string, number>, diffs: unknown[]): string[] {
  const after = fileSnapshot();
  const changed = new Set<string>();
  for (const [rel, size] of after) {
    if (!before.has(rel) || before.get(rel) !== size) changed.add(rel);
  }
  for (const rel of before.keys()) if (!after.has(rel)) changed.add(rel);
  for (const diff of diffs) {
    if (!diff || typeof diff !== "object") continue;
    const rel = cleanCollabPath((diff as Record<string, unknown>).file);
    if (rel) changed.add(rel);
  }
  return [...changed].sort().slice(0, 20);
}

/** Writes a bounded handoff note after a completed agent turn. */
function addAutoHandoff(session: Session, assistant: Msg, before: Map<string, number>): void {
  const summary = String(assistant.text ?? "").trim();
  if (!summary || /^Demo mode\b/i.test(summary)) return;
  const changed = changedFilesSince(before, assistant.diffs);
  let text = summary.slice(0, 1800);
  if (changed.length) text += "\n\nFiles changed:\n" + changed.map(rel => `- ${rel}`).join("\n");
  if (assistant.error) text += `\n\nNote: ${assistant.error}`;
  // Files the run touched that another session claims: warn the board and the
  // UI so the overlap is visible instead of a silent double-edit.
  const seen = new Map<string, LockConflict>();
  for (const lock of state.collab.locks) {
    if (lock.sessionId === session.id || seen.has(lock.path)) continue;
    if (!changed.includes(lock.path)) continue;
    const owner = state.sessions.find(s => s.id === lock.sessionId);
    seen.set(lock.path, {
      rel: lock.path, owner: lock.sessionId,
      ownerTitle: owner?.title || lock.sessionTitle || lock.sessionId,
    });
  }
  const overlap = [...seen.values()];
  if (overlap.length) {
    const detail = overlap.map(c => `${c.rel} (claimed by ${c.ownerTitle})`).join(", ");
    text += `\n\nWarning: edited file claimed by another session: ${detail}. Coordinate before editing further.`;
    broadcast({
      type: "conflictWarning", sessionId: session.id, messageId: assistant.id,
      files: overlap, message: `Conflict warning: this run edited ${detail}.`,
    });
  }
  text = redactSecrets(text).slice(0, COLLAB_LIMITS.noteText);
  // Re-running the same prompt must not spam the board with duplicate handoffs.
  const last = [...state.collab.notes].reverse().find(n => n.sessionId === session.id);
  if (last && last.kind === "handoff" && last.text === text) return;
  const note: CollabNote = {
    id: uid("note"),
    sessionId: session.id,
    sessionTitle: session.title,
    kind: "handoff",
    text: text.slice(0, COLLAB_LIMITS.noteText),
    createdAt: Date.now(),
  };
  state.collab.notes.push(note);
  commitCollab();
}

/** Appends an incoming direct/broadcast message to the target transcript + UI. */
function appendIncomingMessage(session: Session, message: CollabMessage): void {
  const incoming: Msg = {
    id: uid("m"), role: "agent", text: message.text,
    from: message.from || undefined, fromTitle: message.fromTitle || undefined,
    tools: [], diffs: [], time: now(),
  };
  session.messages.push(incoming);
  session.updatedAt = Date.now();
  remember();
  broadcast({ type: "agentMessage", sessionId: session.id, message: incoming });
}

/**
 * Queues one message for a target. When the target is idle the message is
 * marked delivered immediately and the caller should start the run.
 */
function queueAgentMessage(
  from: Session | undefined, to: Session, text: string, hop: number,
): { message: CollabMessage; run: boolean } {
  const message: CollabMessage = {
    id: uid("msg"), from: from?.id ?? "", fromTitle: from?.title ?? "Operator",
    to: to.id, text, status: "queued", hop, createdAt: Date.now(), deliveredAt: 0,
  };
  state.collab.messages.push(message);
  appendIncomingMessage(to, message);
  const run = !state.processes.has(to.id);
  if (run) {
    message.status = "delivered";
    message.deliveredAt = Date.now();
    sessionHops.set(to.id, hop);
  }
  return { message, run };
}

/** Hands an idle session its oldest queued message, if any. */
function startQueuedMessage(session: Session): boolean {
  if (state.processes.has(session.id)) return false;
  if (!state.sessions.some(s => s.id === session.id)) return false;
  const message = state.collab.messages.find(m => m.to === session.id && m.status === "queued");
  if (!message) return false;
  message.status = "delivered";
  message.deliveredAt = Date.now();
  sessionHops.set(session.id, message.hop);
  commitCollab();
  runStream(session, formatIncomingMessagePrompt(message), undefined, []);
  return true;
}

/** After a run finishes, hand the target its next queued message. */
function drainMailbox(sessionId: string): void {
  const session = state.sessions.find(s => s.id === sessionId);
  if (!session) return;
  startQueuedMessage(session);
}

/** Each reply bumps the hop count; an operator message starts a new chain. */
function nextMessageHop(from: Session | undefined, rawHop: unknown): number {
  if (!from) {
    const explicit = Number(rawHop);
    return Number.isInteger(explicit) && explicit >= 0 ? explicit : 0;
  }
  return (sessionHops.get(from.id) ?? 0) + 1;
}

/** Rejects loops/duplicates and records an accepted send. */
function guardMessage(fromKey: string, toKey: string, text: string, hop: number): string | null {
  if (!Number.isInteger(hop) || hop < 0) return "Invalid message hop.";
  if (hop > MESSAGE_MAX_HOPS) {
    return `Message hop limit reached (${MESSAGE_MAX_HOPS}); the agent conversation was stopped.`;
  }
  const nowMs = Date.now();
  const dedupeKey = `${fromKey}|${toKey}|${text}`;
  if (nowMs - (messageDedupe.get(dedupeKey) ?? 0) < MESSAGE_DEDUPE_MS) {
    return "Duplicate message suppressed (same sender, target and text).";
  }
  const cooldownKey = `${fromKey}|${toKey}`;
  if (nowMs - (messageCooldown.get(cooldownKey) ?? 0) < MESSAGE_COOLDOWN_MS) {
    return "Slow down: a message was just sent to this agent.";
  }
  messageDedupe.set(dedupeKey, nowMs);
  messageCooldown.set(cooldownKey, nowMs);
  // Keep the guard maps bounded for long-lived hosts.
  for (const map of [messageDedupe, messageCooldown]) {
    if (map.size <= 500) continue;
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  return null;
}

/** Validates UI-attached file/folder references against the current tree. */
function parseRefs(raw: unknown): PathRef[] {
  if (!Array.isArray(raw)) return [];
  const out: PathRef[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, 20)) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    if (obj.kind === "dom") {
      // DOM refs are CSS selectors picked from the live preview — not paths,
      // so they are length/sanitized but never validated against the tree.
      const sel = String(obj.path ?? "").trim();
      if (!sel || sel.length > 512 || /[\u0000-\u001f\u007f]/.test(sel)) continue;
      if (sel.startsWith("/") || /(^|\.)\.\.|\.\.($|\.)/.test(sel)) continue; // never a path
      const key = "dom:" + sel;
      if (seen.has(key)) continue;
      seen.add(key);
      const label = typeof obj.label === "string" ? obj.label.slice(0, 160) : undefined;
      out.push(label ? { path: sel, kind: "dom", label } : { path: sel, kind: "dom" });
      continue;
    }
    const isCode = obj.kind === "code";
    const kind: PathRef["kind"] = obj.kind === "folder" ? "folder" : "file";
    const rawPath = String(obj.path ?? "").replace(/\\/g, "/").trim();
    if (!rawPath || rawPath.length > 512 || /[\u0000-\u001f\u007f]/.test(rawPath)) continue;
    if (rawPath.startsWith("/") || /^[A-Za-z]:/.test(rawPath)) continue;
    const pathValue = rawPath.replace(/^\.\/+/, "").replace(/\/+$/, "");
    if (!pathValue || pathValue.split("/").includes("..")) continue;
    const rel = kind === "folder" ? pathValue + "/" : pathValue;
    if (!state.files.some(f => f.rel === rel && f.dir === (kind === "folder"))) continue;
    if (isCode) {
      const line = Math.trunc(Number(obj.line) || 0);
      if (line < 1 || line > 5_000_000) continue;
      const requestedEnd = Math.trunc(Number(obj.endLine) || line);
      const endLine = Math.max(line, Math.min(requestedEnd, line + 499));
      const symbol = typeof obj.symbol === "string" ? obj.symbol.trim().slice(0, 160) : "";
      const key = `code:${rel}:${line}:${endLine}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(symbol
        ? { path: rel, kind: "code", line, endLine, symbol }
        : { path: rel, kind: "code", line, endLine });
      continue;
    }
    const key = kind + ":" + rel;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ path: rel, kind });
  }
  return out;
}
export interface LockConflict { rel: string; owner: string; ownerTitle: string }

/**
 * Finds workspace files a run would explicitly touch (via point-to-chat refs)
 * that another session currently claims. A folder ref covers every claimed
 * file inside it; the session's own claims never block. DOM refs are element
 * selectors, not files, so they are ignored here.
 */
function lockConflicts(sessionId: string, refs: PathRef[]): LockConflict[] {
  const out = new Map<string, LockConflict>();
  for (const ref of refs) {
    if (ref.kind === "dom") continue;
    const base = ref.kind === "folder" ? ref.path.replace(/\/+$/, "") : ref.path;
    if (!base) continue;
    for (const lock of state.collab.locks) {
      if (lock.sessionId === sessionId) continue;
      const hit = ref.kind === "folder"
        ? (lock.path === base || lock.path.startsWith(base + "/"))
        : lock.path === base;
      if (!hit || out.has(lock.path)) continue;
      const owner = state.sessions.find(s => s.id === lock.sessionId);
      out.set(lock.path, {
        rel: lock.path,
        owner: lock.sessionId,
        ownerTitle: owner?.title || lock.sessionTitle || lock.sessionId,
      });
    }
  }
  return [...out.values()];
}

/** Recent-projects history from the app cache (~/.opentui). */
let recentCache: string[] | null = null;
async function recentProjects(): Promise<string[]> {
  if (!recentCache) recentCache = await loadRecentProjects();
  return recentCache;
}
function broadcastRecent(list: string[], except?: WebSocket): void {
  recentCache = list;
  broadcast({ type: "recentProjects", projects: list }, except);
}

async function openWorkspace(dir: string, ws?: WebSocket): Promise<void> {
  const resolved = path.resolve(dir);
  const stat = await fs.promises.stat(resolved).then(s => s.isDirectory()).catch(() => false);
  if (!stat) { if (ws) send(ws, { type: "error", message: `Not a directory: ${resolved}` }); return; }
  const workspaceChanged = state.workspace?.root !== resolved;
  if (workspaceChanged) {
    killAllTerminals();
    // SQLite paths are resolved against the workspace root; never reuse a
    // connection that was opened for a different project.
    void state.db.closeAll().then(() => broadcastDbConnections()).catch(() => {});
  }
  state.workspace = new Workspace(resolved);
  state.git = new GitWorkspace(resolved);
  await state.workspace.loadIgnore();
  state.files = await state.workspace.listFiles();
  // Load the workspace memory: sessions + config + the shared collab board.
  state.sessions = await sessionStore.load(resolved);
  state.activeId = state.sessions[0]?.id ?? null;
  state.collab = await collabStore.load(resolved);
  if (!cliHolder.locked) {
    const last = await loadLastAgent();
    if (last && isKnownAgent(last)) cliHolder.agent = last;
  }
  // Coordination guards are per-workspace/session; never carry them across projects.
  sessionHops.clear();
  messageDedupe.clear();
  messageCooldown.clear();
  // Answer immediately; the CLI probe is advisory and must never gate the tree.
  const payload = {
    type: "workspaceOpened", root: resolved, files: state.files, context: sharedContext(),
    collab: collabPayload(),
  };
  if (ws) send(ws, payload);
  broadcast({ type: "workspaceOpened", root: resolved, files: state.files, context: sharedContext(),
    collab: collabPayload() }, ws);
  if (ws) { await refreshSessions(ws); await sendAuthState(ws); }
  broadcastAuthState();
  void pushRecentProject(resolved).then(list => broadcastRecent(list));
  void cliAvailableCheck().then(available => broadcast({ type: "cliStatus", cliAvailable: available }));
  void probeAgents();
  void broadcastGitStatus();
}

async function refreshIndex(): Promise<void> {
  if (!state.workspace) return;
  await state.workspace.loadIgnore();
  state.files = await state.workspace.listFiles();
  broadcast({ type: "workspaceFiles", files: state.files, context: sharedContext() });
  void broadcastGitStatus();
}

const emptyGitStatus = (error?: string): GitWorkspaceStatus => ({ repo: false, repos: [], error });

/** Status is advisory: a missing git binary or non-repo must never break the UI. */
async function currentGitStatus(fresh = false): Promise<GitWorkspaceStatus> {
  if (!state.git) return emptyGitStatus();
  try {
    return await state.git.status(fresh);
  } catch (err) {
    return emptyGitStatus(err instanceof Error ? err.message : String(err));
  }
}

async function sendGitStatus(ws: WebSocket, fresh = false): Promise<void> {
  send(ws, { type: "gitStatus", ...(await currentGitStatus(fresh)) });
}

async function broadcastGitStatus(fresh = false): Promise<void> {
  const status = await currentGitStatus(fresh);
  broadcast({ type: "gitStatus", ...status });
}

/** Connection list is machine-local; every tab sees the same catalog. */
async function dbConnectionsPayload(): Promise<{ type: string; connections: unknown[]; types: unknown[] }> {
  return { type: "dbConnections", connections: await state.db.list(), types: DB_TYPES };
}
async function broadcastDbConnections(except?: WebSocket): Promise<void> {
  const payload = await dbConnectionsPayload().catch(() => null);
  if (payload) broadcast(payload, except);
}

/** Marks the last unfinished assistant turn of a session as interrupted. */
function markInterrupted(sessionId: string, cause: string): void {
  const s = state.sessions.find(x => x.id === sessionId);
  if (!s) return;
  for (let i = s.messages.length - 1; i >= 0; i--) {
    const m = s.messages[i];
    if (m.role === "assistant" && !m.interrupted) {
      m.interrupted = true;
      m.error = m.error ?? `Interrupted (${cause}) — resume to continue from here.`;
      break;
    }
  }
  remember();
}

/** Builds the handoff for the newest interrupted turn, or reports why resume can't start. */
function resumeLastInterrupted(s: Session): { ok: true; prompt: string; partial: string; refs: PathRef[] } | { ok: false; error: string } {
  const idx = s.messages.map(m => m.interrupted === true).lastIndexOf(true);
  if (idx < 0) return { ok: false, error: "Nothing to resume — no interrupted turn in this session." };
  const interrupted = s.messages[idx];
  const user = [...s.messages.slice(0, idx)].reverse().find(m => m.role === "user");
  if (!user) return { ok: false, error: "Cannot resume: the interrupted turn has no original task." };
  const partial = interrupted.text || "";
  // Replace the dead turn in place (keeps the transcript honest).
  s.messages.splice(idx, 1);
  return { ok: true, prompt: user.text, partial, refs: user.refs || [] };
}

/** Wire a successful resume lookup into a live stream. */
function startResume(session: Session): { ok: true } | { ok: false; error: string } {
  const r = resumeLastInterrupted(session);
  if (!r.ok) return r;
  runStream(session, r.prompt, { originalText: r.prompt, partialOutput: r.partial }, r.refs);
  return { ok: true };
}
function cliAvailableCheck(): Promise<boolean> {
  const adapter = getAdapter(defaultAgentId());
  if (!adapter) return Promise.resolve(false);
  return adapter.detect(sessionBin(adapter.id)).then(r => r.available).catch(() => false);
}

export interface CliOptions { agent: string; cli: string | null; model: string; cwd: string | null }

/** Startup flags, with env fallbacks. Agent ids are validated later so an
 *  unknown `--agent` fails with a clear error instead of silently using open. */
export function cliOptions(argv: string[]): CliOptions {
  let agent = process.env.OPENTUI_AGENT || DEFAULT_AGENT;
  let cli: string | null = process.env.OPEN_CLI_PATH || null;
  let model = process.env.OPEN_MODEL || "";
  let cwd: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--agent" && argv[i + 1]) agent = argv[++i];
    else if (argv[i] === "--cli" && argv[i + 1]) cli = argv[++i];
    else if (argv[i] === "--model" && argv[i + 1]) model = argv[++i];
    else if (argv[i] === "--cwd" && argv[i + 1]) cwd = path.resolve(argv[++i]);
  }
  agent = agent.trim() || DEFAULT_AGENT;
  if (model && LEGACY_OPEN_MODELS.has(model)) model = "";
  return { agent, cli: cli && cli.trim() ? cli.trim() : null, model, cwd };
}

/**
 * Builds the effective prompt for a session: persona/instructions/skills
 * preamble + shared workspace context + the user's text (or a resume handoff).
 */
function buildPrompt(text: string, config: SessionConfig, context: string[], resume?: ResumeHandoff,
  refs: PathRef[] = [], collab?: CollabState, agents: CollabAgent[] = [], selfId = "",
  dbs: AgentDbConnection[] = [], root: string | null = null, composio = false): string {
  const lines: string[] = [];
  if (config.persona) lines.push(`Persona: act as ${config.persona}.`);
  if (config.skills.length) lines.push(`Skills to apply: ${config.skills.join(", ")}.`);
  if (config.instructions) lines.push(`Standing instructions:\n${config.instructions}`);
  if (lines.length) lines.push("");
  if (context.length) lines.push(`Context files: ${context.join(", ")}`, "");
  if (refs.length) {
    const codeRefs = refs.filter(r => r.kind === "code");
    const fileRefs = refs.filter(r => r.kind !== "dom" && r.kind !== "code");
    const domRefs = refs.filter(r => r.kind === "dom");
    if (fileRefs.length) {
      lines.push("The user explicitly referenced these workspace paths. Focus on them and inspect their contents before acting:",
        ...fileRefs.map(r => `- ${r.path} (${r.kind})`), "");
    }
    const codePrompt = formatCodeRefs(codeRefs, root);
    if (codePrompt) lines.push(codePrompt, "");
    if (domRefs.length) {
      lines.push("The user picked these elements in the live browser preview. Target these exact elements when changing markup, styles or behavior:",
        ...domRefs.map(r => `- \`${r.path}\`${r.label ? ` — visible text: "${r.label}"` : ""}`), "");
    }
  }
  if (collab) {
    const board = formatCollabPrompt(collab, agents, selfId);
    if (board) lines.push(board, "");
  }
  const dbPrompt = formatAgentDbPrompt(dbs);
  if (dbPrompt) lines.push(dbPrompt, "");
  const composioPrompt = formatComposioPrompt(composio);
  if (composioPrompt) lines.push(composioPrompt, "");
  if (resume) {
    lines.push(
      "The previous run was interrupted before it could finish. Continue the work from where it stopped.",
      "",
      "Original task:",
      resume.originalText,
      "",
      "Transcript so far (may be partial):",
      resume.partialOutput || "(no output was produced)",
      "",
      "Do not redo completed steps unless something looks wrong. Finish the remaining work.",
    );
    return lines.join("\n");
  }
  return lines.join("\n") + text;
}

interface ResumeHandoff { originalText: string; partialOutput: string }

/** Resolved default agent and optional `--cli` override; set in main()/createServer(). */
const cliHolder = { agent: DEFAULT_AGENT, cli: null as string | null, locked: false };

/** Agent used by new sessions. Falls back to `open` if the configured id is gone. */
function defaultAgentId(): string {
  return isKnownAgent(cliHolder.agent) ? cliHolder.agent : DEFAULT_AGENT;
}

/** Resolves the executable for an agent: `--cli` (default agent only) →
 *  `~/.opentui/agents.json` → the adapter's default command. */
function sessionBin(agentId: string): string {
  const adapter = getAdapter(agentId);
  if (!adapter) return "";
  if (agentId === defaultAgentId() && cliHolder.cli) return resolveBin(cliHolder.cli);
  return resolveBin(agentConfigPaths()[agentId] || adapter.defaultBin);
}

/** Unknown agent id from a session or protocol message. */
function unknownAgentMessage(agentId: string): string {
  return `Unknown agent "${agentId}". Available agents: ${agentIds().join(", ") || "(none)"}.`;
}

interface AgentStatus { available?: boolean; version?: string; installHint: string; checkedAt: number }
const agentStatus = new Map<string, AgentStatus>();
const agentModels = new Map<string, string[]>();
let agentProbe: Promise<void> | null = null;

function mergeModels(...lists: Array<string[] | undefined | null>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const list of lists) {
    for (const item of list || []) {
      const m = String(item || "").trim();
      if (!m || seen.has(m)) continue;
      seen.add(m);
      out.push(m);
      if (out.length >= 300) return out;
    }
  }
  return out;
}

async function modelsForAgent(a: AgentAdapter): Promise<string[]> {
  const manual = await listManualModels(a.id);
  const probed = agentModels.get(a.id);
  return mergeModels(probed, a.staticModels ?? [], manual);
}

async function probeAgentModels(agentId: string): Promise<string[]> {
  const adapter = getAdapter(agentId);
  if (!adapter) return [];
  const bin = sessionBin(agentId);
  const result: AgentDetectResult = await adapter.detect(bin).catch(
    (): AgentDetectResult => ({ available: false }),
  );
  agentStatus.set(agentId, {
    available: result.available, version: result.version,
    installHint: adapter.installHint, checkedAt: Date.now(),
  });
  let models: string[] = [];
  if (result.available) {
    models = await adapter.listModels(bin).catch((): string[] => []);
    if (models.length) agentModels.set(agentId, models.slice(0, 200));
  }
  return modelsForAgent(adapter);
}

/** Compact adapter info advertised to the UI (`available` unknown until probed). */
async function agentSummaries(): Promise<Array<{ id: string; label: string; available?: boolean; version?: string;
  installHint: string; models: string[]; presets: string[]; capabilities: AgentCapabilities }>> {
  return Promise.all(listAdapters().map(async (a: AgentAdapter) => {
    const status = agentStatus.get(a.id);
    return {
      id: a.id, label: a.label, available: status?.available, version: status?.version,
      installHint: a.installHint, models: await modelsForAgent(a), presets: a.staticPresets ?? [],
      capabilities: a.capabilities,
    };
  }));
}

/** Probes every adapter once (bounded by the adapter's version timeout) and
 *  broadcasts the result, so a slow CLI never delays the first `init`. */
function probeAgents(): Promise<void> {
  if (agentProbe) return agentProbe;
  agentProbe = Promise.all(listAdapters().map(async (a: AgentAdapter) => {
    await probeAgentModels(a.id);
  })).then(() => {
    void agentSummaries().then(agents => broadcast({ type: "agentsUpdated", agents, defaultAgent: defaultAgentId() }));
  }).finally(() => { agentProbe = null; });
  return agentProbe;
}

/** Agent DB bridge: random token + loopback base URL set by createServer(). */
const dbBridge = {
  token: crypto.randomBytes(24).toString("hex"),
  baseUrl: (): string => "",
};

function defaultModel(): string {
  const env = process.env.OPEN_MODEL || "";
  return LEGACY_OPEN_MODELS.has(env) ? "" : env;
}

function handleSend(ws: WebSocket, m: Record<string, unknown>): void {
  if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); return; }
  const sessionId = String(m.sessionId);
  state.processes.get(sessionId)?.stop();

  let session = state.sessions.find(s => s.id === sessionId);
  if (!session) {
    const title = typeof m.title === "string" && m.title.trim() ? String(m.title).slice(0, 60) : nextSessionTitle();
    const agent = typeof m.agent === "string" && m.agent.trim() ? String(m.agent).trim() : defaultAgentId();
    if (!isKnownAgent(agent)) { send(ws, { type: "error", message: unknownAgentMessage(agent) }); return; }
    session = { id: sessionId, title, model: String(m.model), agent, preset: "", config: newConfig(), messages: [], updatedAt: Date.now() };
    state.sessions.unshift(session); state.activeId = sessionId;
  }
  // Titles are user-owned: a session keeps its name until the user renames it
  // (double-click the tab), instead of silently becoming the first message.
  const refs = parseRefs(m.refs);
  // A run that explicitly targets files claimed by another session is refused
  // before anything is recorded, so two agents cannot edit the same file
  // through point-to-chat context. The session's own claims never block it.
  const conflicts = lockConflicts(sessionId, refs);
  if (conflicts.length) {
    const detail = conflicts.map(c => `${c.rel} (claimed by ${c.ownerTitle})`).join(", ");
    send(ws, { type: "error", message: `Cannot start: ${detail}. Ask the owner to release the claim or drop those references and retry.` });
    return;
  }
  session.model = String(m.model || defaultModel());
  // The composer's preset belongs to the session; runStream reads it back.
  if (typeof m.preset === "string") session.preset = m.preset;
  // A user prompt starts a fresh chain (any prior agent-message hop is done).
  sessionHops.delete(sessionId);
  session.messages.push({
    id: uid("m"), role: "user", text: String(m.text), refs,
    tools: [], diffs: [], time: now(),
  });
  runStream(session, String(m.text), undefined, refs);
}

/**
 * Streams one assistant turn for `session`.
 * `resume` (when given) turns the run into a continuation of a previously
 * interrupted turn instead of a fresh task.
 */
function runStream(session: Session, text: string, resume?: ResumeHandoff, refs: PathRef[] = []): void {
  const sessionId = session.id;
  const messageId = uid("m");
  const assistant: Msg = { id: messageId, role: "assistant", text: "", tools: [], diffs: [], time: now() };
  session.messages.push(assistant);
  session.updatedAt = Date.now();
  remember();
  broadcast({ type: "streamStart", sessionId, messageId });

  // Resolve the per-session agent before spawning anything.
  const adapter = getAdapter(session.agent);
  if (!adapter) {
    const message = unknownAgentMessage(session.agent);
    assistant.error = message;
    broadcast({ type: "error", sessionId, messageId, message });
    broadcast({ type: "streamEnd", sessionId, messageId });
    remember();
    return;
  }

  // Shared context: every session gets the workspace file list + board prepended.
  const context = sharedContext();
  const agentDbs = state.db.agentConnections();
  const composioOn = composioConfigured();
  const prompt = buildPrompt(text, session.config, context, resume, refs,
    state.collab, collabRoster(), sessionId, agentDbs, state.workspace?.root ?? null, composioOn);
  const filesBefore = fileSnapshot();
  const wantsFallbackDiff = !adapter.capabilities.diffEvents;
  const proc = new AgentProcess({
    adapter,
    bin: sessionBin(session.agent),
    cwd: state.workspace!.root,
    demoFallback: adapter.demoFallback !== false,
  });
  state.processes.set(sessionId, proc);
  broadcastCollab();
  const isCurrent = () => state.processes.get(sessionId) === proc;

  proc.on("event", (evt: AgentEvent) => {
    switch (evt.type) {
      case "token": assistant.text += evt.text; if (isCurrent()) broadcast({ type: "token", sessionId, messageId, text: evt.text }); break;
      case "toolCall": (assistant.tools as unknown[]).push(evt.tool); if (isCurrent()) broadcast({ type: "toolCall", sessionId, messageId, tool: evt.tool }); break;
      case "diff": (assistant.diffs as unknown[]).push(evt.diff); if (isCurrent()) broadcast({ type: "diff", sessionId, messageId, diff: evt.diff }); break;
      case "error": assistant.error = evt.message; if (isCurrent()) broadcast({ type: "error", sessionId, messageId, message: evt.message }); break;
      case "done": {
        const current = isCurrent();
        if (current) state.processes.delete(sessionId);
        broadcast({ type: "streamEnd", sessionId, messageId });
        broadcastCollab();
        // Re-index first so the handoff can list files the agent just created.
        if (current) {
          const finalize = () => {
            addAutoHandoff(session, assistant, filesBefore);
            // A message that arrived during this run waits here for its turn.
            drainMailbox(sessionId);
          };
          const finish = async () => {
            await refreshIndex();
            if (wantsFallbackDiff) {
              try {
                const existing = new Set<string>(
                  (assistant.diffs as Array<{ file?: unknown }>).map(d => String(d?.file ?? "")).filter(Boolean),
                );
                const fallback = await collectFallbackDiffs({
                  git: state.git, workspace: state.workspace, baseline: diffBaseline, existingDiffFiles: existing,
                });
                for (const diff of fallback) {
                  if (existing.has(diff.file)) continue;
                  (assistant.diffs as unknown[]).push(diff);
                  existing.add(diff.file);
                  broadcast({ type: "diff", sessionId, messageId, diff });
                }
              } catch { /* best-effort */ }
            }
            finalize();
          };
          void finish().catch(finalize);
        }
        break;
      }
    }
  });
  // Save as we go: tokens/tools land in the memory file even if the run dies.
  const saveTick = setInterval(() => { if (assistant.text) remember(); }, 1500);
  proc.on("event", (evt: AgentEvent) => { if (evt.type === "done") { clearInterval(saveTick); remember(); } });

  let diffBaseline: DiffFallbackBaseline | null = null;
  const startRun = async () => {
    if (wantsFallbackDiff) diffBaseline = await captureGitBaseline(state.git, state.workspace);
    proc.run({
      prompt,
      model: String(session.model),
      preset: String(session.preset ?? ""),
      context: [],
      env: mergeBridgeEnv(agentDbs.length, sessionId),
    });
  };
  void startRun();
}

/**
 * Merges the per-run bridge environments (agent databases, Composio tools).
 * Both helpers live in the same cache bin dir, so PATH is joined once.
 */
function mergeBridgeEnv(agentDbCount: number, sessionId: string): NodeJS.ProcessEnv | undefined {
  const dbEnv = agentDbCount
    ? agentDbEnv(dbBridge.baseUrl(), agentDbTokenFor(dbBridge.token, sessionId), sessionId)
    : undefined;
  const cxEnv = composioConfigured()
    ? composioEnv(dbBridge.baseUrl(), agentDbTokenFor(dbBridge.token, sessionId), sessionId)
    : undefined;
  if (!dbEnv && !cxEnv) return undefined;
  return { ...dbEnv, ...cxEnv };
}

/** One WebSocket = one tab. All tabs see the same sessions and file tree. */
function onConnection(ws: WebSocket): void {
  clients.add(ws);
  ws.on("message", (data) => {
    void (async () => {
      let m: Record<string, unknown>;
      try { m = JSON.parse(String(data)); } catch { return; }
      try {
      switch (m.type) {
      case "ready": {
        const recent = await recentProjects();          // make sure init carries the cached list
        await refreshSessions(ws);
        // `--cwd` is explicit startup intent: open it on the first client's
        // ready (or replay the state if that workspace is already open).
        if (state.pendingCwd && path.resolve(state.pendingCwd) !== state.workspace?.root) {
          const dir = state.pendingCwd;
          state.pendingCwd = null;
          await openWorkspace(dir, ws);
        } else if (!state.workspace && recent[0]) {
          await openWorkspace(recent[0], ws);
        } else {
          sendWorkspaceState(ws);
          if (state.workspace) void sendGitStatus(ws);
        }
        break;
      }
      case "openWorkspace": void openWorkspace(String(m.dir), ws); break;
      case "removeRecentProject": void removeRecentProject(String(m.dir)).then(list => broadcastRecent(list)); break;
      case "clearRecentProjects": void clearRecentProjects().then(list => broadcastRecent(list)); break;
      case "readFile": {
        if (!state.workspace) { send(ws, { type: "error", message: "No workspace open." }); break; }
        state.workspace.read(String(m.rel))
          .then(r => send(ws, { type: "fileContent", rel: String(m.rel), text: r.text, truncated: r.truncated }))
          .catch((e: Error) => send(ws, { type: "error", message: e.message }));
        break;
      }
      case "createWorkspaceEntry": {
        if (!await canMutateWorkspace(ws)) break;
        try {
          const dir = m.dir === true;
          const rel = await state.workspace!.create(String(m.rel ?? ""), dir);
          await commitWorkspaceChange({ action: "create", rel, dir });
        } catch (err) { send(ws, { type: "error", message: errorMessage(err) }); }
        break;
      }
      case "writeFile": {
        if (!await canMutateWorkspace(ws)) break;
        try {
          const rel = await state.workspace!.write(String(m.rel ?? ""), String(m.text ?? ""));
          await commitWorkspaceChange({ action: "update", rel });
        } catch (err) { send(ws, { type: "error", message: errorMessage(err) }); }
        break;
      }
      case "renameWorkspaceEntry": {
        if (!await canMutateWorkspace(ws)) break;
        try {
          const moved = await state.workspace!.rename(String(m.from ?? ""), String(m.to ?? ""));
          await commitWorkspaceChange({ action: "rename", from: moved.from, to: moved.to });
        } catch (err) { send(ws, { type: "error", message: errorMessage(err) }); }
        break;
      }
      case "deleteWorkspaceEntry": {
        if (!await canMutateWorkspace(ws)) break;
        try {
          const rel = await state.workspace!.remove(String(m.rel ?? ""));
          await commitWorkspaceChange({ action: "delete", rel });
        } catch (err) { send(ws, { type: "error", message: errorMessage(err) }); }
        break;
      }
      case "detectRun": {
        const id = m.id ?? null;
        if (!state.workspace) {
          send(ws, { type: "runConfig", id, config: null, reason: "Open a workspace first." });
          break;
        }
        void detectRunConfig(state.workspace.root)
          .then(result => send(ws, { type: "runConfig", id, ...result }))
          .catch((err: unknown) => send(ws, { type: "runConfig", id, config: null, reason: errorMessage(err) }));
        break;
      }
      case "search": {
        const id = m.id ?? null;
        if (!state.workspace) {
          send(ws, { type: "searchResults", id, query: String(m.query ?? ""), files: [], total: 0, truncated: false });
          break;
        }
        void state.workspace.search({
          query: String(m.query ?? ""),
          caseSensitive: m.caseSensitive === true,
          wholeWord: m.wholeWord === true,
          regex: m.regex === true,
        })
          .then(result => send(ws, { type: "searchResults", id, ...result }))
          .catch((err: unknown) => send(ws, { type: "searchError", id, message: errorMessage(err) }));
        break;
      }
      case "terminalStart": {
        if (!state.workspace) {
          send(ws, { type: "terminalError", terminalId: String(m.terminalId), message: "Open a workspace first." });
          break;
        }
        const terminalId = String(m.terminalId || uid("t"));
        let owned = terminals.get(ws);
        if (!owned) { owned = new Map(); terminals.set(ws, owned); }
        const existing = owned.get(terminalId);
        if (existing?.running) {
          send(ws, { type: "terminalStarted", terminalId, cwd: existing.cwd, shell: existing.shell });
          break;
        }
        existing?.kill();
        const term = new Terminal({
          cwd: state.workspace.root,
          shell: process.env.OPENTUI_SHELL || undefined,
          cols: Number(m.cols) || 80,
          rows: Number(m.rows) || 24,
        });
        owned.set(terminalId, term);
        term.on("data", (data: string) => send(ws, { type: "terminalData", terminalId, data }));
        term.on("error", (message: string) => send(ws, { type: "terminalError", terminalId, message }));
        term.on("exit", (code: number) => {
          send(ws, { type: "terminalExit", terminalId, code });
          if (owned?.get(terminalId) === term) owned.delete(terminalId);
        });
        term.start();
        send(ws, { type: "terminalStarted", terminalId, cwd: term.cwd, shell: term.shell });
        break;
      }
      case "terminalInput": {
        terminals.get(ws)?.get(String(m.terminalId))?.write(String(m.data ?? ""));
        break;
      }
      case "terminalResize": {
        terminals.get(ws)?.get(String(m.terminalId))?.resize(Number(m.cols) || 80, Number(m.rows) || 24);
        break;
      }
      case "terminalKill": {
        const owned = terminals.get(ws);
        const terminalId = String(m.terminalId);
        const term = owned?.get(terminalId);
        if (term) { term.kill(); owned!.delete(terminalId); }
        break;
      }
      case "newSession": {
        const requested = typeof m.agent === "string" && m.agent.trim() ? m.agent.trim() : "";
        const agent = requested && isKnownAgent(requested) ? requested : defaultAgentId();
        const s: Session = { id: uid("s"), title: nextSessionTitle(), model: defaultModel(), agent, preset: "", config: newConfig(), messages: [], updatedAt: Date.now() };
        state.sessions.unshift(s); state.activeId = s.id;
        remember();
        broadcast({ type: "sessionCreated", session: s });
        broadcastCollab();
        break;
      }
      case "switchSession": state.activeId = String(m.sessionId); break;
      case "renameSession": {
        const s = state.sessions.find(x => x.id === m.sessionId);
        if (s) {
          const title = String(m.title ?? "").trim().slice(0, COLLAB_LIMITS.sessionTitle);
          if (!title) { send(ws, { type: "error", message: "Session title is required." }); break; }
          s.title = title;
          remember();
          retitleCollabSession(s.id, s.title);
        }
        broadcast({ type: "sessionsChanged", sessions: state.sessions, activeId: state.activeId });
        broadcastCollab();
        break;
      }
      case "deleteSession": {
        state.processes.get(String(m.sessionId))?.stop();
        state.sessions = state.sessions.filter(s => s.id !== m.sessionId);
        if (state.activeId === m.sessionId) state.activeId = state.sessions[0]?.id ?? null;
        remember();
        releaseCollabSession(String(m.sessionId));
        broadcast({ type: "sessionsChanged", sessions: state.sessions, activeId: state.activeId });
        broadcastCollab();
        break;
      }
      case "getSession": {
        const s = state.sessions.find(x => x.id === m.sessionId);
        if (s) send(ws, { type: "sessionState", session: s });
        break;
      }
      case "revertChat": {
        const s = state.sessions.find(x => x.id === String(m.sessionId ?? ""));
        if (!s) { send(ws, { type: "error", message: "Unknown session." }); break; }
        if (state.processes.has(s.id)) {
          send(ws, { type: "error", message: "Stop the current run before reverting the chat." });
          break;
        }
        const at = s.messages.findIndex(x => x.id === String(m.messageId ?? ""));
        if (at < 0) { send(ws, { type: "error", message: "Message not found in this session." }); break; }
        if (at === s.messages.length - 1) {
          send(ws, { type: "error", message: "There are no messages after that point." });
          break;
        }
        s.messages = s.messages.slice(0, at + 1);
        s.updatedAt = Date.now();
        sessionHops.delete(s.id);
        remember();
        broadcast({ type: "sessionsChanged", sessions: state.sessions, activeId: state.activeId });
        break;
      }
      case "stop": {
        const id = String(m.sessionId);
        state.processes.get(id)?.stop();
        markInterrupted(id, "stopped");
        break;
      }
      case "configureSession": {
        const s = state.sessions.find(x => x.id === m.sessionId);
        if (s) {
          const cfg = (m.config ?? {}) as Partial<SessionConfig>;
          const nextAgent = typeof m.agent === "string" && m.agent.trim() ? m.agent.trim() : s.agent;
          if (!isKnownAgent(nextAgent)) { send(ws, { type: "error", message: unknownAgentMessage(nextAgent) }); break; }
          const adapter = getAdapter(nextAgent)!;
          const agentChanged = nextAgent !== s.agent;
          s.config = {
            persona: String(cfg.persona ?? s.config.persona),
            instructions: String(cfg.instructions ?? s.config.instructions),
            skills: Array.isArray(cfg.skills) ? cfg.skills.map(String) : s.config.skills,
            avatar: typeof cfg.avatar === "string" ? cfg.avatar : (s.config.avatar ?? ""),
          };
          s.agent = nextAgent;
          // A model/preset from another agent must not leak into this one.
          let nextModel = String(m.model ?? s.model);
          if (!adapter.capabilities.modelFlag) nextModel = "";
          // Keep manual/custom model values; only clear when switching agents and the
          // previous model is not known to the target agent (static/probed/manual).
          else if (agentChanged && nextModel) {
            const known = new Set(await modelsForAgent(adapter));
            if (known.size && !known.has(nextModel)) nextModel = "";
          }
          let nextPreset = typeof m.preset === "string" ? String(m.preset) : (s.preset ?? "");
          if (!adapter.capabilities.presets) nextPreset = "";
          else if (adapter.staticPresets?.length && nextPreset && !adapter.staticPresets.includes(nextPreset)) nextPreset = "";
          s.model = nextModel;
          s.preset = nextPreset;
          s.updatedAt = Date.now();
          remember();
          broadcast({ type: "sessionConfigured", sessionId: s.id, config: s.config,
            model: s.model, preset: s.preset, agent: s.agent });
          if (agentChanged) {
            void saveLastAgent(nextAgent);
            // Auto-fetch models for the newly selected agent so the UI can populate.
            void probeAgentModels(nextAgent).then(() => {
              void agentSummaries().then(agents => broadcast({ type: "agentsUpdated", agents, defaultAgent: defaultAgentId() }));
            });
          }
          broadcastCollab();
        }
        break;
      }
      case "refreshAgentModels": {
        const agentId = typeof m.agent === "string" ? m.agent.trim() : defaultAgentId();
        if (!isKnownAgent(agentId)) { send(ws, { type: "error", message: unknownAgentMessage(agentId) }); break; }
        void (async () => {
          const models = await probeAgentModels(agentId);
          const agents = await agentSummaries();
          broadcast({ type: "agentsUpdated", agents, defaultAgent: defaultAgentId() });
          send(ws, { type: "agentModels", agent: agentId, models, manualModels: await listManualModels(agentId) });
        })();
        break;
      }
      case "addManualModel": {
        const agentId = typeof m.agent === "string" ? m.agent.trim() : "";
        const model = typeof m.model === "string" ? m.model.trim() : "";
        if (!isKnownAgent(agentId)) { send(ws, { type: "error", message: unknownAgentMessage(agentId) }); break; }
        if (!model) { send(ws, { type: "error", message: "Model name is required." }); break; }
        await addManualModel(agentId, model);
        const models = await modelsForAgent(getAdapter(agentId)!);
        send(ws, { type: "agentModels", agent: agentId, models, manualModels: await listManualModels(agentId) });
        const agents = await agentSummaries();
        broadcast({ type: "agentsUpdated", agents, defaultAgent: defaultAgentId() });
        break;
      }
      case "removeManualModel": {
        const agentId = typeof m.agent === "string" ? m.agent.trim() : "";
        const model = typeof m.model === "string" ? m.model.trim() : "";
        if (!isKnownAgent(agentId)) { send(ws, { type: "error", message: unknownAgentMessage(agentId) }); break; }
        if (!model) { send(ws, { type: "error", message: "Model name is required." }); break; }
        await removeManualModel(agentId, model);
        const models = await modelsForAgent(getAdapter(agentId)!);
        send(ws, { type: "agentModels", agent: agentId, models, manualModels: await listManualModels(agentId) });
        const agents = await agentSummaries();
        broadcast({ type: "agentsUpdated", agents, defaultAgent: defaultAgentId() });
        break;
      }
      case "resumeSession": {
        const s = state.sessions.find(x => x.id === m.sessionId);
        if (!s) break;
        const result = startResume(s);
        if (!result.ok) send(ws, { type: "error", message: result.error });
        break;
      }
      // ── Shared collaboration board ────────────────────────────
      case "getCollab":
        send(ws, { type: "collabUpdated", collab: collabPayload() });
        await sendAuthState(ws);
        break;
      case "getTeamAuth":
        await sendAuthState(ws);
        break;
      case "createInvite": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        // First invite bootstraps owner identity for this browser.
        let me = wsMembers.get(ws);
        if (!await memberStore.hasMembers(state.workspace.root)) {
          me = await memberStore.ensureOwner(state.workspace.root, String(m.name || "Owner"));
          wsMembers.set(ws, me);
        } else {
          if (!await isOwner(ws)) { send(ws, { type: "error", message: "Only owner can invite members." }); break; }
        }
        const inv = await memberStore.createInvite(state.workspace.root, String(m.inviteName || "Member"), (wsMembers.get(ws) || me)!.id);
        send(ws, { type: "inviteCreated", invite: { id: inv.id, name: inv.name, token: inv.token, createdAt: inv.createdAt } });
        broadcastAuthState();
        break;
      }
      case "acceptInvite": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        const mem = await memberStore.acceptInvite(state.workspace.root, String(m.token || ""), typeof m.name === "string" ? m.name : undefined);
        if (!mem) { send(ws, { type: "error", message: "Invite token invalid or already used." }); break; }
        wsMembers.set(ws, mem);
        send(ws, { type: "authJoined", me: { id: mem.id, name: mem.name, role: mem.role }, token: mem.token });
        broadcastAuthState();
        break;
      }
      case "revokeInvite": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await isOwner(ws)) { send(ws, { type: "error", message: "Only owner can revoke invites." }); break; }
        await memberStore.revokeInvite(state.workspace.root, String(m.inviteId || ""));
        broadcastAuthState();
        break;
      }
      case "removeMember": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await isOwner(ws)) { send(ws, { type: "error", message: "Only owner can remove members." }); break; }
        await memberStore.removeMember(state.workspace.root, String(m.memberId || ""));
        // drop sockets of removed member
        for (const [sock, mem] of wsMembers.entries()) {
          if (mem.id === String(m.memberId || "")) { wsMembers.delete(sock); send(sock, { type: "authRequired", message: "Your access was removed." }); }
        }
        broadcastAuthState();
        break;
      }
      case "authResume": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        const mem = await memberStore.getByToken(state.workspace.root, String(m.token || ""));
        if (!mem) { send(ws, { type: "authRequired", message: "Session member tidak valid. Gunakan invite token." }); break; }
        wsMembers.set(ws, mem);
        send(ws, { type: "authJoined", me: { id: mem.id, name: mem.name, role: mem.role }, token: mem.token });
        await sendAuthState(ws);
        broadcastAuthState();
        break;
      }
      case "postNote": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await requireMember(ws)) break;
        const session = sessionFor(m);
        if (!session) { send(ws, { type: "error", message: "Unknown session." }); break; }
        const text = redactSecrets(cleanCollabText(m.text, COLLAB_LIMITS.noteText)).slice(0, COLLAB_LIMITS.noteText);
        if (!text) { send(ws, { type: "error", message: "Note text is required." }); break; }
        const kind = (["note", "handoff", "finding", "blocker"] as CollabNoteKind[])
          .includes(m.kind as CollabNoteKind) ? m.kind as CollabNoteKind : "note";
        state.collab.notes.push({
          id: uid("note"), sessionId: session.id, sessionTitle: session.title,
          kind, text, createdAt: Date.now(),
        });
        commitCollab();
        break;
      }
      case "sendAgent": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await requireMember(ws)) break;
        const fromId = String(m.from ?? "");
        const from = fromId ? state.sessions.find(s => s.id === fromId) : undefined;
        if (fromId && !from) { send(ws, { type: "error", message: "Unknown sender session." }); break; }
        const to = state.sessions.find(s => s.id === String(m.to ?? ""));
        if (!to) { send(ws, { type: "error", message: "Unknown target session." }); break; }
        if (from && from.id === to.id) {
          send(ws, { type: "error", message: "Cannot send a message to the same session." });
          break;
        }
        const text = redactSecrets(cleanCollabText(m.text, COLLAB_LIMITS.messageText)).slice(0, COLLAB_LIMITS.messageText);
        if (!text) { send(ws, { type: "error", message: "Message text is required." }); break; }
        const hop = nextMessageHop(from, m.hop);
        const guard = guardMessage(from?.id || "operator", to.id, text, hop);
        if (guard) { send(ws, { type: "error", message: guard }); break; }
        const pending = queueAgentMessage(from, to, text, hop);
        commitCollab();
        if (pending.run) runStream(to, formatIncomingMessagePrompt(pending.message), undefined, []);
        break;
      }
      case "broadcast": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await requireMember(ws)) break;
        const fromId = String(m.from ?? "");
        const from = fromId ? state.sessions.find(s => s.id === fromId) : undefined;
        if (fromId && !from) { send(ws, { type: "error", message: "Unknown sender session." }); break; }
        const text = redactSecrets(cleanCollabText(m.text, COLLAB_LIMITS.messageText)).slice(0, COLLAB_LIMITS.messageText);
        if (!text) { send(ws, { type: "error", message: "Message text is required." }); break; }
        const targets = state.sessions.filter(s => s.id !== from?.id);
        if (!targets.length) { send(ws, { type: "error", message: "No other sessions to broadcast to." }); break; }
        const hop = nextMessageHop(from, m.hop);
        const guard = guardMessage(from?.id || "operator", "*", text, hop);
        if (guard) { send(ws, { type: "error", message: guard }); break; }
        const pending = targets.map(target => ({ target, ...queueAgentMessage(from, target, text, hop) }));
        commitCollab();
        for (const item of pending) {
          if (item.run) runStream(item.target, formatIncomingMessagePrompt(item.message), undefined, []);
        }
        break;
      }
      case "createTask": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await requireMember(ws)) break;
        const title = cleanCollabText(m.title, COLLAB_LIMITS.taskTitle);
        if (!title) { send(ws, { type: "error", message: "Task title is required." }); break; }
        let owner = "";
        if (m.owner) {
          const session = sessionFor({ sessionId: m.owner });
          if (!session) { send(ws, { type: "error", message: "Unknown owner session." }); break; }
          owner = session.id;
        }
        const t = Date.now();
        state.collab.tasks.push({
          id: uid("task"), title, owner, status: owner ? "doing" : "todo", createdAt: t, updatedAt: t,
        });
        commitCollab();
        break;
      }
      case "claimTask": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await requireMember(ws)) break;
        const session = sessionFor(m);
        if (!session) { send(ws, { type: "error", message: "Claim a task from a real session." }); break; }
        const id = String(m.id ?? "");
        let task = id ? state.collab.tasks.find(t => t.id === id) : undefined;
        if (id && !task) { send(ws, { type: "error", message: "Task not found." }); break; }
        if (!task) {
          const title = cleanCollabText(m.title, COLLAB_LIMITS.taskTitle);
          if (!title) { send(ws, { type: "error", message: "Task id or title is required." }); break; }
          const t = Date.now();
          task = { id: uid("task"), title, owner: "", status: "todo", createdAt: t, updatedAt: t };
          state.collab.tasks.push(task);
        }
        if (task.owner && task.owner !== session.id) {
          const owner = state.sessions.find(s => s.id === task!.owner);
          send(ws, { type: "error", message: `Task is already claimed by ${owner?.title || task.owner}.` });
          break;
        }
        task.owner = session.id;
        task.status = "doing";
        task.updatedAt = Date.now();
        commitCollab();
        break;
      }
      case "completeTask": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await requireMember(ws)) break;
        const session = sessionFor(m);
        const task = state.collab.tasks.find(t => t.id === String(m.id ?? ""));
        if (!task) { send(ws, { type: "error", message: "Task not found." }); break; }
        if (task.owner && task.owner !== session?.id) {
          const owner = state.sessions.find(s => s.id === task.owner);
          send(ws, { type: "error", message: `Only ${owner?.title || task.owner} can complete this task.` });
          break;
        }
        task.status = "done";
        task.updatedAt = Date.now();
        commitCollab();
        break;
      }
      case "deleteTask": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await requireMember(ws)) break;
        const session = sessionFor(m);
        const task = state.collab.tasks.find(t => t.id === String(m.id ?? ""));
        if (!task) { send(ws, { type: "error", message: "Task not found." }); break; }
        if (task.owner && task.owner !== session?.id) {
          send(ws, { type: "error", message: "Only the owner can delete a claimed task." });
          break;
        }
        state.collab.tasks = state.collab.tasks.filter(t => t.id !== task.id);
        commitCollab();
        break;
      }
      case "lockFile": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await requireMember(ws)) break;
        const session = sessionFor(m);
        if (!session) { send(ws, { type: "error", message: "Claim files from a real session." }); break; }
        const rel = cleanCollabPath(m.path);
        if (!rel || !state.files.some(f => !f.dir && f.rel === rel)) {
          send(ws, { type: "error", message: "Claim a file that exists in the workspace." });
          break;
        }
        const existing = state.collab.locks.find(l => l.path === rel);
        if (existing && existing.sessionId !== session.id) {
          const owner = state.sessions.find(s => s.id === existing.sessionId);
          send(ws, { type: "error", message: `${rel} is already claimed by ${owner?.title || existing.sessionId}.` });
          break;
        }
        if (!existing) {
          state.collab.locks.push({
            path: rel, sessionId: session.id, sessionTitle: session.title, createdAt: Date.now(),
          });
          commitCollab();
        }
        break;
      }
      case "unlockFile": {
        if (!state.workspace) { send(ws, { type: "error", message: "Open a workspace first." }); break; }
        if (!await requireMember(ws)) break;
        const session = sessionFor(m);
        const rel = cleanCollabPath(m.path);
        const lock = state.collab.locks.find(l => l.path === rel);
        if (!lock) { send(ws, { type: "error", message: "File is not claimed." }); break; }
        if (lock.sessionId !== session?.id) {
          send(ws, { type: "error", message: "Only the owner can release this claim." });
          break;
        }
        state.collab.locks = state.collab.locks.filter(l => l.path !== rel);
        commitCollab();
        break;
      }
      // ── Source control (git) ──────────────────────────────────
      case "gitRefresh": void sendGitStatus(ws, true); break;
      case "gitInit": {
        const git = state.git;
        if (!git) { send(ws, { type: "gitError", message: "No workspace open." }); break; }
        void (async () => {
          try { await git.init(String(m.repo ?? "")); await broadcastGitStatus(true); }
          catch (err) { send(ws, { type: "gitError", message: errorMessage(err) }); }
        })();
        break;
      }
      case "gitDiff": {
        const git = state.git;
        if (!git) { send(ws, { type: "gitError", message: "No workspace open." }); break; }
        void (async () => {
          try {
            const result = await git.diff(String(m.repo ?? ""), String(m.rel), {
              staged: m.staged === true, untracked: m.untracked === true,
            });
            send(ws, { type: "gitDiff", ...result });
          } catch (err) { send(ws, { type: "gitError", message: errorMessage(err) }); }
        })();
        break;
      }
      case "gitStage":
      case "gitUnstage": {
        const git = state.git;
        if (!git) { send(ws, { type: "gitError", message: "No workspace open." }); break; }
        const repo = String(m.repo ?? "");
        const paths = Array.isArray(m.paths) ? m.paths.map(String) : [];
        void (async () => {
          try {
            if (m.type === "gitStage") await git.stage(repo, paths, m.all === true);
            else await git.unstage(repo, paths, m.all === true);
            await broadcastGitStatus();
          } catch (err) { send(ws, { type: "gitError", message: errorMessage(err) }); }
        })();
        break;
      }
      case "gitCommit": {
        const git = state.git;
        if (!git) { send(ws, { type: "gitError", message: "No workspace open." }); break; }
        void (async () => {
          try {
            const result = await git.commit(String(m.repo ?? ""), String(m.message ?? ""));
            send(ws, { type: "gitCommitted", ...result });
            await broadcastGitStatus();
          } catch (err) { send(ws, { type: "gitError", message: errorMessage(err) }); }
        })();
        break;
      }
      case "gitBranches": {
        const git = state.git;
        if (!git) { send(ws, { type: "gitError", message: "No workspace open." }); break; }
        const repo = String(m.repo ?? "");
        void (async () => {
          try {
            const branches = await git.branches(repo);
            send(ws, { type: "gitBranches", repo, branches });
          } catch (err) { send(ws, { type: "gitError", message: errorMessage(err) }); }
        })();
        break;
      }
      case "gitCheckout": {
        const git = state.git;
        if (!git) { send(ws, { type: "gitError", message: "No workspace open." }); break; }
        const repo = String(m.repo ?? "");
        void (async () => {
          try {
            await git.checkout(repo, String(m.branch ?? ""));
            await broadcastGitStatus();
            void refreshIndex();
          } catch (err) { send(ws, { type: "gitError", message: errorMessage(err) }); }
        })();
        break;
      }
      // ── Database connections ──────────────────────────────────
      case "dbList": {
        void dbConnectionsPayload()
          .then(payload => send(ws, payload))
          .catch((err: unknown) => send(ws, { type: "dbError", message: errorMessage(err) }));
        break;
      }
      case "dbUpsertConnection": {
        const input = (m.connection && typeof m.connection === "object")
          ? m.connection as Record<string, unknown> : { ...m };
        // Only forward a password the user actually typed; blank on edit means
        // "keep the saved secret".
        if (typeof m.password === "string") input.password = m.password;
        void (async () => {
          try {
            const connection = await state.db.upsert(input);
            send(ws, { type: "dbConnectionSaved", connection });
            await broadcastDbConnections();
          } catch (err) {
            send(ws, { type: "dbError", message: errorMessage(err), requestId: m.requestId ?? null });
          }
        })();
        break;
      }
      case "dbRemoveConnection": {
        void (async () => {
          try {
            await state.db.remove(String(m.id));
            await broadcastDbConnections();
          } catch (err) {
            send(ws, { type: "dbError", message: errorMessage(err) });
          }
        })();
        break;
      }
      case "dbTestConnection": {
        void (async () => {
          try {
            const target = (m.connection && typeof m.connection === "object")
              ? m.connection as Record<string, unknown> : String(m.id ?? "");
            if (typeof m.password === "string") (target as Record<string, unknown>).password = m.password;
            const result = await state.db.test(target);
            send(ws, { type: "dbTestResult", id: m.id ?? null, requestId: m.requestId ?? null, ...result });
            await broadcastDbConnections();
          } catch (err) {
            send(ws, { type: "dbTestResult", id: m.id ?? null, requestId: m.requestId ?? null, ok: false, message: errorMessage(err) });
          }
        })();
        break;
      }
      case "dbConnect": {
        void (async () => {
          try {
            const result = await state.db.connect(String(m.id));
            send(ws, { type: "dbConnected", id: result.id, connection: result.connection,
              objects: result.objects, serverVersion: result.serverVersion, database: result.database,
              databases: result.databases });
            await broadcastDbConnections();
          } catch (err) {
            send(ws, { type: "dbError", id: String(m.id), message: errorMessage(err) });
          }
        })();
        break;
      }
      case "dbDisconnect": {
        void (async () => {
          try {
            await state.db.disconnect(String(m.id));
            send(ws, { type: "dbDisconnected", id: String(m.id) });
            await broadcastDbConnections();
          } catch (err) {
            send(ws, { type: "dbError", id: String(m.id), message: errorMessage(err) });
          }
        })();
        break;
      }
      case "dbSchema": {
        void (async () => {
          try {
            const schema = await state.db.schema(String(m.id));
            send(ws, { type: "dbSchema", id: String(m.id),
              objects: schema.objects, serverVersion: schema.serverVersion, database: schema.database,
              databases: schema.databases });
          } catch (err) {
            send(ws, { type: "dbError", id: String(m.id), message: errorMessage(err) });
          }
        })();
        break;
      }
      case "dbCatalogObjects": {
        void (async () => {
          try {
            const result = await state.db.catalogObjects(String(m.id), String(m.database ?? ""));
            if (result) {
              send(ws, { type: "dbCatalogObjects", id: String(m.id), database: String(m.database ?? ""),
                objects: result.objects });
            } else {
              // Driver cannot browse that catalog from here — tell the UI so it
              // keeps its cached rows and shows a hint instead of an empty node.
              send(ws, { type: "dbCatalogUnavailable", id: String(m.id), database: String(m.database ?? "") });
            }
          } catch (err) {
            send(ws, { type: "dbError", id: String(m.id), message: errorMessage(err) });
          }
        })();
        break;
      }
      case "dbQuery": {
        const id = String(m.id);
        const requestId = m.requestId ?? null;
        void (async () => {
          try {
            const result = await state.db.query(id, String(m.sql ?? ""), {
              limit: Number(m.limit) || undefined,
              catalog: typeof m.database === "string" ? m.database : undefined,
            });
            send(ws, { type: "dbQueryResult", id, requestId, ...result });
          } catch (err) {
            send(ws, { type: "dbQueryError", id, requestId, message: errorMessage(err) });
          }
        })();
        break;
      }
      // ── Composio managed tools ────────────────────────────────
      case "composioStatus": {
        send(ws, { type: "composioStatus", configured: composioConfigured() });
        break;
      }
      case "composioSetKey": {
        void (async () => {
          try {
            await setComposioKey(m.apiKey);
            broadcast({ type: "composioStatus", configured: true });
          } catch (err) {
            send(ws, { type: "composioError", message: errorMessage(err) });
          }
        })();
        break;
      }
      case "composioClearKey": {
        void (async () => {
          await clearComposioKey();
          broadcast({ type: "composioStatus", configured: false });
        })();
        break;
      }
      case "composioTestKey": {
        void (async () => {
          try {
            const client = await composioClient();
            await client.listTools({ limit: 1 });
            send(ws, { type: "composioTestResult", ok: true, message: "Connected to Composio." });
          } catch (err) {
            send(ws, { type: "composioTestResult", ok: false, message: errorMessage(err) });
          }
        })();
        break;
      }
      case "composioTools": {
        const requestId = m.requestId ?? null;
        void (async () => {
          try {
            const client = await composioClient();
            const tools = await client.listTools({
              search: typeof m.search === "string" ? m.search : undefined,
              app: typeof m.app === "string" ? m.app : undefined,
              limit: Number(m.limit) || undefined,
            });
            send(ws, { type: "composioTools", requestId, tools });
          } catch (err) {
            send(ws, { type: "composioError", requestId, message: errorMessage(err) });
          }
        })();
        break;
      }
      case "send": handleSend(ws, m); break;
    }
    } catch (err) {
      // Handler errors must not kill the socket — report and keep serving.
      send(ws, { type: "error", message: err instanceof Error ? err.message : String(err) });
    }
    })();
  });
  ws.on("close", () => { clients.delete(ws); wsMembers.delete(ws); killTerminals(ws); broadcastAuthState(); });
}

async function refreshSessions(ws: WebSocket): Promise<void> {
  const def = getAdapter(defaultAgentId());
  const agents = await agentSummaries();
  send(ws, { type: "init", sessions: state.sessions, activeSessionId: state.activeId,
    models: def?.staticModels ?? [], presets: def?.staticPresets ?? [], defaultModel: defaultModel(),
    agents, defaultAgent: defaultAgentId(),
    skills: SKILL_CATALOG, personas: PERSONA_CATALOG,
    recentProjects: recentCache ?? [], collab: collabPayload() });
}

/** Replays the currently open workspace to a client that just connected. */
function sendWorkspaceState(ws: WebSocket): void {
  if (!state.workspace) return;
  send(ws, { type: "workspaceOpened", root: state.workspace.root, files: state.files,
    context: sharedContext(), collab: collabPayload() });
  void sendAuthState(ws);
}

export function createServer(opts: { cli?: string; agent?: string; cwd?: string | null; uiRoot: string }) {
  const explicitAgent = !!(opts.agent || process.env.OPENTUI_AGENT);
  const agent = (opts.agent ?? process.env.OPENTUI_AGENT ?? DEFAULT_AGENT).trim() || DEFAULT_AGENT;
  if (!isKnownAgent(agent)) throw new Error(unknownAgentMessage(agent));
  cliHolder.agent = agent;
  cliHolder.cli = opts.cli && opts.cli.trim() ? opts.cli.trim() : null;
  cliHolder.locked = explicitAgent;
  state.pendingCwd = opts.cwd ?? null;   // auto-opened on the first client's `ready`
  void probeAgents();                    // cached until the first probe settles
  const app = express();
  // Markdown previews load workspace-relative images through this guarded route.
  app.get("/workspace/raw", async (req, res) => {
    if (!state.workspace) { res.status(404).json({ error: "No workspace open." }); return; }
    const rel = String(req.query.rel || "");
    const ext = path.extname(rel).slice(1).toLowerCase();
    const contentType = RAW_IMAGE_TYPES[ext];
    if (!contentType) { res.status(415).json({ error: "Unsupported file type." }); return; }
    try {
      const data = await state.workspace.readBinary(rel);
      res.setHeader("Content-Type", contentType);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "no-cache");
      // SVGs can carry script; sandbox them if opened as a top-level document.
      if (contentType === "image/svg+xml") {
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'");
      }
      res.end(data);
    } catch {
      res.status(404).json({ error: "Not found." });
    }
  });
  // Static live preview: serves workspace files so the browser iframe is
  // same-origin and the element picker can be injected. Traversal-safe via
  // Workspace.readBinary; directory URLs fall back to index.html.
  const servePreview: express.RequestHandler = async (req, res) => {
    if (!state.workspace) { res.status(404).json({ error: "No workspace open." }); return; }
    const ws = state.workspace;
    const raw = String(req.params[0] ?? "");
    const rel = decodeURIComponent(raw).replace(/\\/g, "/").replace(/^\/+/, "");
    const candidates = [rel, rel === "" || rel.endsWith("/") ? rel + "index.html" : rel.replace(/\/+$/, "") + "/index.html"];
    for (const candidate of candidates) {
      if (!candidate) continue;
      try {
        const data = await ws.readBinary(candidate);
        const ext = path.extname(candidate).slice(1).toLowerCase();
        const contentType = PREVIEW_TYPES[ext] ?? "application/octet-stream";
        res.setHeader("Content-Type", contentType);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "no-cache");
        if (contentType.startsWith("text/html")) {
          res.end(Buffer.from(injectInspect(data.toString("utf8")), "utf8"));
        } else {
          res.end(data);
        }
        return;
      } catch { /* try the next candidate */ }
    }
    res.status(404).json({ error: "Not found." });
  };
  app.get(["/workspace/preview", "/workspace/preview/*"], servePreview);

  // Best-effort reverse proxy for local dev servers. Only 127.0.0.1 targets,
  // path-prefixed so relative URLs keep resolving; HTML/CSS get their
  // absolute paths rewritten into the proxy prefix and the picker is injected.
  const PROXY_REWRITE_LIMIT = 4 * 1024 * 1024;
  const stripFrameHeaders = (headers: http.IncomingHttpHeaders): http.IncomingHttpHeaders => {
    const out = { ...headers };
    delete out["x-frame-options"];
    delete out["content-security-policy"];
    delete out["content-length"]; // body may be rewritten
    return out;
  };
  const proxyPrefix = (port: number) => `/workspace/proxy/${port}`;
  /** Rewrites quoted root-relative URLs (HTML attrs, JS imports, CSS @import).
   *  Already-prefixed URLs are left alone so the pass is idempotent. */
  const rewriteRootUrls = (body: string, port: number): string => {
    const prefix = proxyPrefix(port);
    return body.replace(/(["'`])\/(?!\/|workspace\/proxy\/)/g, `$1${prefix}/`);
  };
  /** Rewrites every root-relative URL in a srcset (not just the first). */
  const rewriteSrcset = (body: string, port: number): string => {
    const prefix = proxyPrefix(port);
    return body.replace(/\bsrcset=(["'])(.*?)\1/gi, (_m, quote: string, value: string) => {
      const urls = value.split(",").map((part) => {
        const lead = part.match(/^\s*/)?.[0] ?? "";
        const url = part.slice(lead.length);
        return url.startsWith("/") && !url.startsWith("//") && !url.startsWith(prefix + "/")
          ? `${lead}${prefix}${url}`
          : part;
      });
      return `srcset=${quote}${urls.join(",")}${quote}`;
    });
  };
  const rewriteHtml = (body: string, port: number): string =>
    injectInspect(rewriteRootUrls(rewriteSrcset(body, port), port));
  const rewriteCss = (body: string, port: number): string => {
    const prefix = proxyPrefix(port);
    return rewriteRootUrls(
      body.replace(/url\((["']?)\/(?!\/|workspace\/proxy\/)/g, `url($1${prefix}/`),
      port,
    );
  };
  /** Dev servers serve ESM modules with root-relative imports; rewrite only
   *  module specifiers (never arbitrary strings/regex literals) so React/Vite
   *  apps resolve their own bundles through the proxy. */
  const rewriteJs = (body: string, port: number): string => {
    const prefix = proxyPrefix(port);
    const fix = (spec: string): string =>
      spec.startsWith("//") || spec.startsWith(prefix + "/") ? spec : prefix + spec;
    return body
      .replace(/(\bimport\s*\(\s*)(["'])(\/[^"'\n]*)/g,
        (_m, head: string, q: string, spec: string) => `${head}${q}${fix(spec)}`)
      .replace(/(\bfrom\s*)(["'])(\/[^"'\n]*)/g,
        (_m, head: string, q: string, spec: string) => `${head}${q}${fix(spec)}`)
      .replace(/(\bimport\s*)(["'])(\/[^"'\n]*)/g,
        (_m, head: string, q: string, spec: string) => `${head}${q}${fix(spec)}`);
  };
  /** Last dev-server port seen through the proxy; used to route the Vite HMR
   *  socket, which clients open at the origin root instead of the path prefix. */
  let lastProxyPort: number | null = null;
  const proxyHandler: express.RequestHandler = (req, res) => {
    const port = Number(req.params.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      res.status(400).json({ error: "Invalid port." });
      return;
    }
    lastProxyPort = port;
    const incoming = new URL(req.originalUrl ?? req.url, "http://127.0.0.1");
    const sub = req.params[0] ?? "/";
    const target = `http://127.0.0.1:${port}${sub.startsWith("/") ? sub : "/" + sub}${incoming.search}`;
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    delete headers.host;
    delete headers.connection;
    delete headers["content-length"];
    // Ask for an uncompressed body: text responses are rewritten below.
    delete headers["accept-encoding"];
    headers["accept-encoding"] = "identity";
    headers.host = `127.0.0.1:${port}`;
    let settled = false;
    const upstream = http.request(target, { method: req.method, headers }, (up) => {
      settled = true;
      const ctype = String(up.headers["content-type"] ?? "").toLowerCase();
      const isHtml = ctype.includes("text/html");
      const isCss = ctype.includes("text/css");
      const isJs = /(javascript|ecmascript)/.test(ctype);
      if (up.headers.location) {
        try {
          const loc = new URL(String(up.headers.location), target);
          if (loc.origin === `http://127.0.0.1:${port}`) {
            up.headers.location = `${proxyPrefix(port)}${loc.pathname}${loc.search}`;
          }
        } catch { /* leave as-is */ }
      }
      if (isHtml || isCss || isJs) {
        const encoding = String(up.headers["content-encoding"] ?? "").trim().toLowerCase();
        const chunks: Buffer[] = [];
        let size = 0;
        let tooLarge = false;
        up.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > PROXY_REWRITE_LIMIT) { tooLarge = true; return; }
          chunks.push(chunk);
        });
        up.on("end", () => {
          if (tooLarge) { res.status(502).json({ error: "Upstream body too large." }); return; }
          let buf = Buffer.concat(chunks);
          try {
            if (encoding === "gzip" || encoding === "x-gzip") buf = zlib.gunzipSync(buf);
            else if (encoding === "deflate") buf = zlib.inflateSync(buf);
            else if (encoding === "br") buf = zlib.brotliDecompressSync(buf);
            else if (encoding && encoding !== "identity") throw new Error("unsupported encoding");
          } catch {
            res.status(502).json({ error: "Upstream encoding could not be decoded." });
            return;
          }
          const body = buf.toString("utf8");
          const outHeaders = stripFrameHeaders(up.headers);
          if (encoding && encoding !== "identity") delete outHeaders["content-encoding"];
          // Rewritten bodies must never be cached: a stale copy would keep a
          // broken pre-fix version alive through 304 revalidations.
          outHeaders["cache-control"] = "no-store";
          res.writeHead(up.statusCode ?? 502, outHeaders);
          res.end(isHtml ? rewriteHtml(body, port) : isCss ? rewriteCss(body, port) : rewriteJs(body, port));
        });
      } else {
        res.writeHead(up.statusCode ?? 502, stripFrameHeaders(up.headers));
        up.pipe(res);
      }
    });
    upstream.on("error", () => {
      if (!settled && !res.headersSent) res.status(502).json({ error: "Upstream unreachable." });
      else res.destroy();
    });
    req.pipe(upstream);
  };
  app.all("/workspace/proxy/:port", proxyHandler);
  app.all("/workspace/proxy/:port/*", proxyHandler);

  // Agent database bridge. Local-only + random per-process token; agents get a
  // helper CLI that calls these routes without ever seeing DB credentials.
  const localBridge = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
  const bridgeAuth: express.RequestHandler = (req, res, next) => {
    if (!localBridge.has(String(req.socket.remoteAddress ?? ""))) {
      res.status(403).json({ error: "The agent database bridge is local-only." });
      return;
    }
    // Session-bound token: the helper sends the token minted for its own
    // OPENTUI_DB_SESSION, so a token cannot be replayed under another
    // session id (which would also spoof that session's audit records).
    const session = String(req.get("x-opentui-session") || "");
    const got = String(req.get("x-opentui-token") || "");
    if (!verifyAgentDbToken(dbBridge.token, session, got)) {
      res.status(401).json({ error: "Invalid agent database bridge token or session." });
      return;
    }
    next();
  };
  const bridgeJson = express.json({ limit: "512kb" });
  app.get("/agent-db/list", bridgeAuth, (_req, res) => {
    res.json({ connections: state.db.agentConnections() });
  });
  app.post("/agent-db/schema", bridgeAuth, bridgeJson, (req, res) => {
    void (async () => {
      const id = String(req.body?.connectionId ?? "");
      const session = String(req.get("x-opentui-session") || req.body?.session || "");
      const started = Date.now();
      try {
        const schema = await state.db.agentSchema(id);
        void appendAgentDbAudit(state.workspace?.root ?? null, {
          op: "schema", session, connectionId: id, ok: true, ms: Date.now() - started,
        });
        const connection = state.db.agentConnections().find((c) => c.id === id) ?? null;
        res.json({ connection, ...schema });
      } catch (err) {
        void appendAgentDbAudit(state.workspace?.root ?? null, {
          op: "schema", session, connectionId: id, ok: false, ms: Date.now() - started,
          error: errorMessage(err),
        });
        res.status(400).json({ error: errorMessage(err) });
      }
    })();
  });
  app.post("/agent-db/query", bridgeAuth, bridgeJson, (req, res) => {
    void (async () => {
      const id = String(req.body?.connectionId ?? "");
      const sql = String(req.body?.sql ?? "");
      const session = String(req.get("x-opentui-session") || req.body?.session || "");
      const limit = Number(req.body?.limit) || undefined;
      const catalog = typeof req.body?.catalog === "string" ? req.body.catalog : undefined;
      const started = Date.now();
      try {
        const result = await state.db.agentQuery(id, sql, { limit, catalog });
        void appendAgentDbAudit(state.workspace?.root ?? null, {
          op: "query", session, connectionId: id, ok: true, ms: Date.now() - started,
          rowCount: result.rowCount, truncated: result.truncated,
          // Query literals can carry secrets (e.g. password comparisons);
          // the audit trail keeps the shape, never the values.
          query: redactSecrets(sql).slice(0, 4000),
        });
        res.json(result);
      } catch (err) {
        void appendAgentDbAudit(state.workspace?.root ?? null, {
          op: "query", session, connectionId: id, ok: false, ms: Date.now() - started,
          error: errorMessage(err), query: redactSecrets(sql).slice(0, 4000),
        });
        res.status(400).json({ error: errorMessage(err) });
      }
    })();
  });

  // Agent Composio bridge. Same perimeter as the database bridge: local-only
  // socket, per-session HMAC token, audited executions, and a per-session
  // cooldown so a looping agent cannot hammer paid tool calls.
  const composioCooldown = new Map<string, number>();
  const COMPOSIO_EXEC_COOLDOWN_MS = 500;
  app.get("/agent-composio/status", bridgeAuth, (req, res) => {
    res.json({
      ok: true,
      session: String(req.get("x-opentui-session") || ""),
      toolsAvailable: composioConfigured(),
    });
  });
  app.get("/agent-composio/tools", bridgeAuth, (req, res) => {
    void (async () => {
      try {
        const client = await composioClient();
        const tools = await client.listTools({
          search: String(req.query.search ?? ""),
          app: String(req.query.app ?? ""),
          limit: Number(req.query.limit) || undefined,
        });
        res.json({ tools });
      } catch (err) {
        res.status(400).json({ error: errorMessage(err) });
      }
    })();
  });
  app.post("/agent-composio/execute", bridgeAuth, bridgeJson, (req, res) => {
    void (async () => {
      const session = String(req.get("x-opentui-session") || "");
      const nowMs = Date.now();
      if (nowMs - (composioCooldown.get(session) ?? 0) < COMPOSIO_EXEC_COOLDOWN_MS) {
        res.status(429).json({ error: "Slow down: one Composio execution at a time per session." });
        return;
      }
      composioCooldown.set(session, nowMs);
      if (composioCooldown.size > 500) {
        const oldest = composioCooldown.keys().next().value;
        if (oldest !== undefined) composioCooldown.delete(oldest);
      }
      const started = Date.now();
      const toolSlug = req.body?.toolSlug;
      const args = req.body?.arguments;
      try {
        const slug = assertToolSlug(toolSlug);
        const client = await composioClient();
        const { result, truncated } = await client.executeTool({
          toolSlug: slug,
          args,
          userId: req.body?.userId,
          connectedAccountId: req.body?.connectedAccountId,
          version: req.body?.version,
        });
        void appendComposioAudit(state.workspace?.root ?? null, {
          op: "execute", session, toolSlug: slug, ok: true, ms: Date.now() - started, args,
        });
        res.json({ result, truncated });
      } catch (err) {
        void appendComposioAudit(state.workspace?.root ?? null, {
          op: "execute", session, toolSlug: String(toolSlug ?? ""), ok: false,
          ms: Date.now() - started, error: errorMessage(err),
        });
        const status = err instanceof ComposioError && typeof err.status === "number"
          ? (err.status >= 500 ? 502 : 400)
          : 502;
        res.status(status).json({ error: errorMessage(err) });
      }
    })();
  });

  app.use(express.static(opts.uiRoot, {
    etag: false,
    lastModified: false,
    setHeaders: (res) => res.setHeader("Cache-Control", "no-store"),
  }));
  const server = http.createServer(app);
  dbBridge.baseUrl = () => {
    const address = server.address();
    if (!address || typeof address === "string") return "";
    return `http://127.0.0.1:${address.port}`;
  };
  // Warm the agent allow-list so an immediate first prompt sees it.
  void state.db.list().catch(() => {});
  // Warm the Composio key cache so the first run knows the bridge state.
  void loadComposioKey().catch(() => {});
  // WebSocket: app sockets go through `wss`; `/workspace/proxy/:port/…` upgrades
  // are piped to the dev server's own WebSocket (HMR is best-effort).
  const wss = new WebSocketServer({ noServer: true });
  wss.on("connection", onConnection);
  const toText = (data: import("ws").RawData): string => {
    if (Array.isArray(data)) return Buffer.concat(data).toString();
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString();
    return data.toString();
  };
  const pipeUpgrade = (port: number, upstreamPath: string, req: http.IncomingMessage, socket: import("stream").Duplex, head: Buffer): void => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) { socket.destroy(); return; }
    let upstream: WebSocket;
    try {
      const protocols = String(req.headers["sec-websocket-protocol"] ?? "")
        .split(",").map((p) => p.trim()).filter(Boolean);
      upstream = new WebSocket(`ws://127.0.0.1:${port}${upstreamPath}`, protocols.length ? protocols : undefined, {
        headers: { origin: `http://127.0.0.1:${port}` },
      });
    } catch { socket.destroy(); return; }
    let client: WebSocket | null = null;
    let closed = false;
    const buffered: Array<{ data: string | import("ws").RawData; isBinary: boolean }> = [];
    const close = () => {
      if (closed) return;
      closed = true;
      try { client?.close(); } catch { /* already closed */ }
      try { upstream.close(); } catch { /* already closed */ }
    };
    // Attach listeners before the handshake completes so the first HMR message
    // (`connected`) is buffered instead of lost.
    upstream.on("message", (data, isBinary) => {
      const payload = isBinary ? data : toText(data);
      if (client && client.readyState === WebSocket.OPEN) client.send(payload, { binary: isBinary });
      else if (!closed) buffered.push({ data: payload, isBinary });
    });
    upstream.on("close", close);
    upstream.on("error", close);
    wss.handleUpgrade(req, socket, head, (ws) => {
      client = ws;
      if (closed) { try { ws.close(); } catch { /* already closed */ } return; }
      for (const msg of buffered) if (ws.readyState === WebSocket.OPEN) ws.send(msg.data, { binary: msg.isBinary });
      buffered.length = 0;
      ws.on("message", (data, isBinary) => {
        if (upstream.readyState === WebSocket.OPEN) upstream.send(isBinary ? data : toText(data), { binary: isBinary });
      });
      ws.on("close", close);
      ws.on("error", close);
    });
  };
  server.on("upgrade", (req, socket, head) => {
    const m = /^\/workspace\/proxy\/(\d+)(\/.*)$/.exec(req.url ?? "");
    if (m) {
      const port = Number(m[1]);
      lastProxyPort = port;
      const search = new URL(req.url ?? "/", "http://127.0.0.1").search;
      pipeUpgrade(port, `${m[2]}${search}`, req, socket, head);
      return;
    }
    // Vite opens its HMR/ping socket at the origin root (it builds the URL from
    // `import.meta.url`), so route those upgrades to the last previewed server.
    const protocol = String(req.headers["sec-websocket-protocol"] ?? "");
    if (lastProxyPort && /^vite-(hmr|ping)/.test(protocol)) {
      pipeUpgrade(lastProxyPort, req.url ?? "/", req, socket, head);
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });
  return { server, wss, agentDbToken: dbBridge.token };
}

// ── entry ──────────────────────────────────────────────────────
function main(): void {
  loadEnv();
  const argv = process.argv.slice(2);
  const portArg = argv.indexOf("--port");
  const port = portArg >= 0 ? Number(argv[portArg + 1]) || 7437 : Number(env("PORT", "7437")) || 7437;
  // The integrated terminal can run arbitrary commands, so bind to loopback
  // unless the user explicitly opts into another interface.
  const hostArg = argv.indexOf("--host");
  const host = hostArg >= 0 ? argv[hostArg + 1] : env("HOST", "127.0.0.1");
  const { agent, cli, cwd } = cliOptions(argv);
  const uiRoot = path.join(__dirname, "..", "public");

  const { server } = createServer({ agent, cli: cli ?? undefined, cwd, uiRoot });
  server.listen(port, host, () => {
    const shown = host === "0.0.0.0" || host === "::" ? "localhost" : host;
    const url = `http://${shown}:${port}`;
    console.log(`OpenTUI Workspace → ${url}  (agent: ${agent}, cli: ${cli ?? "default"}, demo if missing)`);
    if (!process.env.OPENTUI_NO_OPEN && argv.indexOf("--no-open") < 0) {
      // `open` is ESM-only; a lazy dynamic import keeps this file CommonJS-friendly
      // for the Electron desktop shell.
      void import("open").then(m => m.default(url)).catch(() => {});
    }
  });
}

if (require.main === module) main();
