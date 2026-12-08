import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { AgentProcess } from "./agents/transport";
import { AgentAdapter, AgentEvent } from "./agents/types";
import { agentConfigPaths } from "./agents/detect";
import { DEFAULT_AGENT, getAdapter, listAdapters } from "./agents/registry";

interface Msg { id: string; role: string; text: string; tools: unknown[]; diffs: unknown[]; time?: string; error?: string }
interface Session { id: string; title: string; agent: string; model: string; preset: string; messages: Msg[] }

// Fallback models/presets for Open adapter (kept for init compat)
const OPEN_MODELS = ["", "muse-spark-1.3", "muse-spark-1.2", "muse-spark-1.3-contributor",
  "muse-spark-1.3-internal", "muse-spark-1.2-internal",
  "open-spark-1.3", "open-spark-1.2", "open-spark-1.3-internal",
  "open-spark-1.3-contributor", "open-spark-1.2-internal"];
const OPEN_PRESETS = ["", "native-basic", "miniswe", "empty", "ac_orch", "openai-apply-patch"];
const uid = (p: string) => `${p}_${Math.random().toString(36).slice(2, 9)}`;
const now = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Webview host: loads shared-ui verbatim, bridges postMessage <-> agent adapters. */
export class ChatViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  public static readonly viewType = "opentui.chat";
  private view?: vscode.WebviewView;
  private sessions: Session[] = [];
  private activeId: string | null = null;
  private processes = new Map<string, AgentProcess>();

  constructor(private context: vscode.ExtensionContext) {
    const raw = context.workspaceState.get<any[]>("opentui.sessions", []);
    this.sessions = raw.map(s => ({
      id: String(s.id ?? uid("s")),
      title: String(s.title ?? "New session"),
      agent: typeof s.agent === "string" && s.agent ? s.agent : DEFAULT_AGENT,
      model: String(s.model ?? ""),
      preset: typeof s.preset === "string" ? s.preset : "",
      messages: Array.isArray(s.messages) ? s.messages : [],
    }));
    this.activeId = context.workspaceState.get<string | null>("opentui.activeId", this.sessions[0]?.id ?? null);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const uiRoot = this.uiRoot();
    view.webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.file(uiRoot)] };
    view.webview.html = this.html(view.webview, uiRoot);
    view.webview.onDidReceiveMessage((m) => void this.onUiMessage(m), undefined, this.context.subscriptions);
  }

  postToUi(msg: unknown): void { void this.view?.webview.postMessage(msg); }
  newSession(): void { void this.onUiMessage({ type: "newSession" }); }
  stopAll(): void { for (const p of [...this.processes.values()]) p.stop(); }

  dispose(): void {
    this.stopAll();
    this.processes.clear();
  }

  private async onUiMessage(m: { type: string; [k: string]: unknown }): Promise<void> {
    switch (m.type) {
      case "ready": {
        const defAgent = this.defaultAgent();
        const adapter = getAdapter(defAgent) || getAdapter(DEFAULT_AGENT)!;
        const available = (await adapter.detect(this.sessionBin(defAgent)).catch(() => ({ available: false }))).available;
        this.postToUi({ type: "init", sessions: this.sessions, activeSessionId: this.activeId,
          models: adapter.staticModels ?? OPEN_MODELS, presets: adapter.staticPresets ?? OPEN_PRESETS,
          defaultModel: this.defaultModel(), cliAvailable: available,
          agents: await this.agentSummaries(), defaultAgent: defAgent });
        break;
      }
      case "newSession": {
        const requested = typeof m.agent === "string" && m.agent.trim() ? m.agent.trim() : "";
        const agent = requested && getAdapter(requested) ? requested : this.defaultAgent();
        const s: Session = { id: uid("s"), title: "New session", agent, model: this.defaultModel(), preset: "", messages: [] };
        this.sessions.unshift(s); this.activeId = s.id; await this.persist();
        this.postToUi({ type: "sessionCreated", session: s });
        break;
      }
      case "switchSession": this.activeId = String(m.sessionId); await this.persist(); break;
      case "renameSession": {
        const s = this.find(String(m.sessionId)); if (s) { s.title = String(m.title); await this.persist(); } break;
      }
      case "deleteSession": {
        this.processes.get(String(m.sessionId))?.stop();
        this.sessions = this.sessions.filter(s => s.id !== m.sessionId);
        if (this.activeId === m.sessionId) this.activeId = this.sessions[0]?.id ?? null;
        await this.persist(); break;
      }
      case "pickFile": {
        const picked = await vscode.window.showOpenDialog({ canSelectMany: true, openLabel: "Attach as context" });
        if (picked?.length) this.postToUi({ type: "contextAdded",
          files: picked.map(u => vscode.workspace.asRelativePath(u)) });
        break;
      }
      case "stop": this.processes.get(String(m.sessionId))?.stop(); break;
      case "send": void this.handleSend(m); break;
    }
  }

  private async handleSend(m: { [k: string]: unknown }): Promise<void> {
    const sessionId = String(m.sessionId);
    this.processes.get(sessionId)?.stop();

    let session = this.find(sessionId);
    if (!session) {
      const agent = typeof m.agent === "string" && m.agent ? String(m.agent) : this.defaultAgent();
      session = { id: sessionId, title: String(m.text).slice(0, 42), agent, model: String(m.model || this.defaultModel()), preset: String(m.preset || ""), messages: [] };
      this.sessions.unshift(session); this.activeId = sessionId;
    }
    if (session.messages.length === 0) session.title = String(m.text).slice(0, 42);
    if (typeof m.agent === "string" && m.agent) session.agent = String(m.agent);
    session.model = String(m.model || this.defaultModel());
    session.preset = typeof m.preset === "string" ? String(m.preset) : session.preset;
    session.messages.push({ id: uid("m"), role: "user", text: String(m.text), tools: [], diffs: [], time: now() });

    const adapter = getAdapter(session.agent) || getAdapter(DEFAULT_AGENT)!;
    const messageId = uid("m");
    const assistant: Msg = { id: messageId, role: "assistant", text: "", tools: [], diffs: [], time: now() };
    session.messages.push(assistant);
    await this.persist();
    this.postToUi({ type: "streamStart", sessionId, messageId });

    const cwd = this.cwd();
    const proc = new AgentProcess({ adapter, bin: this.sessionBin(session.agent), cwd, demoFallback: adapter.demoFallback !== false });
    this.processes.set(sessionId, proc);
    const isCurrent = () => this.processes.get(sessionId) === proc;
    proc.on("event", (evt: AgentEvent) => {
      switch (evt.type) {
        case "token": assistant.text += evt.text; if (isCurrent()) this.postToUi({ type: "token", sessionId, messageId, text: evt.text }); break;
        case "toolCall": (assistant.tools as unknown[]).push(evt.tool); if (isCurrent()) this.postToUi({ type: "toolCall", sessionId, messageId, tool: evt.tool }); break;
        case "diff": (assistant.diffs as unknown[]).push(evt.diff); if (isCurrent()) this.postToUi({ type: "diff", sessionId, messageId, diff: evt.diff }); break;
        case "error": assistant.error = evt.message; if (isCurrent()) this.postToUi({ type: "error", sessionId, messageId, message: evt.message }); break;
        case "done": if (isCurrent()) this.processes.delete(sessionId); void this.persist(); this.postToUi({ type: "streamEnd", sessionId, messageId }); break;
      }
    });
    proc.run({
      prompt: String(m.text),
      model: session.model,
      preset: session.preset,
      context: Array.isArray(m.context) ? (m.context as string[]) : [],
      cwd,
    });
  }

  private defaultAgent(): string {
    const cfg = vscode.workspace.getConfiguration("open");
    const a = (cfg.get<string>("agent", "") || DEFAULT_AGENT).trim();
    return getAdapter(a) ? a : DEFAULT_AGENT;
  }
  private defaultModel(): string { return vscode.workspace.getConfiguration("open").get<string>("defaultModel", "") || ""; }
  private cwd(): string {
    const cfg = vscode.workspace.getConfiguration("open");
    return cfg.get<string>("cwd") || vscode.workspace.workspaceFolders?.[0]?.uri.fsPath || process.cwd();
  }
  private sessionBin(agentId: string): string {
    const adapter = getAdapter(agentId) || getAdapter(DEFAULT_AGENT)!;
    const cfg = vscode.workspace.getConfiguration("open");
    if (agentId === DEFAULT_AGENT || agentId === "open") {
      const cli = (cfg.get<string>("cliPath", "") || "").trim();
      if (cli) return cli;
    }
    return agentConfigPaths()[agentId] || adapter.defaultBin;
  }
  private async agentSummaries() {
    const out = [] as any[];
    for (const a of listAdapters()) {
      const bin = this.sessionBin(a.id);
      const r = await a.detect(bin).catch(() => ({ available: false, version: undefined }));
      const models = r.available ? await a.listModels(bin).catch(() => []) : [];
      out.push({ id: a.id, label: a.label, available: r.available, version: r.version, capabilities: a.capabilities,
        models: models.length ? models.slice(0, 200) : (a.staticModels ?? []), presets: a.staticPresets ?? [], installHint: a.installHint });
    }
    return out;
  }
  private find(id: string): Session | undefined { return this.sessions.find(s => s.id === id); }
  private async persist(): Promise<void> {
    await this.context.workspaceState.update("opentui.sessions", this.sessions);
    await this.context.workspaceState.update("opentui.activeId", this.activeId);
  }
  private uiRoot(): string {
    const bundled = path.join(this.context.extensionPath, "media");
    return fs.existsSync(path.join(bundled, "index.html")) ? bundled : path.join(this.context.extensionPath, "..", "shared-ui");
  }
  private html(webview: vscode.Webview, uiRoot: string): string {
    const nonce = Math.random().toString(36).slice(2);
    const uri = (f: string) => webview.asWebviewUri(vscode.Uri.file(path.join(uiRoot, f)));
    const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html><html lang="en"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${uri("styles.css")}">
<title>Open</title></head><body>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  window.openHost = { post: (msg) => vscode.postMessage(JSON.parse(msg)) };
  window.addEventListener('message', e => window.__openReceive && window.__openReceive(e.data));
</script>
<script nonce="${nonce}" src="${uri("app.js")}"></script>
</body></html>`;
  }
}
