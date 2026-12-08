/* Open shared UI — identical in VS Code (postMessage) and IntelliJ (JCEF bridge).
   Protocol: see ../shared/protocol.md */
"use strict";

/* ── Host bridge ─────────────────────────────────────────────── */
const vscodeApi = (typeof acquireVsCodeApi === "function") ? acquireVsCodeApi() : null;
function hostPost(msg) {
  if (vscodeApi) { vscodeApi.postMessage(msg); return; }
  if (window.openHost && typeof window.openHost.post === "function") { window.openHost.post(JSON.stringify(msg)); return; }
  if (window.__openReceive) { setTimeout(() => standaloneHost(msg), 30); return; } // standalone browser demo
  console.log("[OpenTUI → host]", msg);
}
window.__openReceive = function (raw) {          // hosts call this to push events into the UI
  const msg = (typeof raw === "string") ? JSON.parse(raw) : raw;
  handleHostMessage(msg);
};

/* ── State ───────────────────────────────────────────────────── */
const state = {
  sessions: [], activeId: null, models: [""], presets: [""],
  agents: [], defaultAgent: "open", composerAgent: null,
  cliAvailable: false, streaming: new Set(), context: [],
};
const $ = (id) => document.getElementById(id);
const els = { list: $("sessionList"), messages: $("messages"), input: $("input"), title: $("sessionTitle"),
  agent: $("agentSelect"), model: $("modelSelect"), modelCustom: $("modelCustom"), preset: $("presetSelect"),
  send: $("sendBtn"), stop: $("stopBtn"), badge: $("cliBadge"), stream: $("streamState"),
  ctxRow: $("contextRow"), empty: $("emptyState") };

function agentInfo(id) {
  if (!state.agents.length) return null;
  return state.agents.find(a => a.id === id) || state.agents.find(a => a.id === state.defaultAgent) || state.agents[0];
}
function composerModelValue() {
  return els.modelCustom && !els.modelCustom.classList.contains("hidden") ? els.modelCustom.value.trim() : (els.model ? els.model.value : "");
}
function syncComposerAgent() {
  if (state.composerAgent && state.agents.length && !state.agents.some(a => a.id === state.composerAgent)) state.composerAgent = null;
  const s = active();
  const agentId = s?.agent || state.composerAgent || state.defaultAgent;
  const agent = agentInfo(agentId);
  const models = !state.agents.length ? state.models : (agent?.models?.length ? [...agent.models] : [""]);
  const presets = agent?.presets?.length ? [...agent.presets] : state.presets;
  if (els.agent) {
    if (state.agents.length) {
      els.agent.innerHTML = state.agents.map(a => `<option value="${esc(a.id)}">${esc(a.label)}${a.available===false?" (not installed)":""}</option>`).join("");
      els.agent.value = state.agents.some(a => a.id === agentId) ? agentId : (state.agents[0]?.id || agentId);
      els.agent.parentElement.classList.toggle("hidden", state.agents.length <= 1);
    } else {
      els.agent.parentElement.classList.add("hidden");
    }
  }
  const hasModels = models.some(v => v);
  if (els.model) {
    els.model.innerHTML = models.map(v => `<option value="${esc(v)}">${v ? esc(v) : "Default (CLI)"}</option>`).join("");
    els.model.disabled = agent?.capabilities?.modelFlag === false;
    els.model.classList.toggle("hidden", !hasModels);
  }
  if (els.modelCustom) {
    els.modelCustom.classList.toggle("hidden", hasModels);
    els.modelCustom.disabled = agent?.capabilities?.modelFlag === false;
    if (hasModels) els.modelCustom.value = "";
    else if (s?.model) els.modelCustom.value = s.model;
  }
  if (els.preset) {
    const showPreset = agent ? agent.capabilities?.presets !== false : true;
    els.preset.innerHTML = presets.map(v => `<option value="${esc(v)}">${v ? esc(v) : "Default (CLI)"}</option>`).join("");
    els.preset.parentElement.classList.toggle("hidden", !showPreset);
  }
}

const active = () => state.sessions.find(s => s.id === state.activeId) || null;
const rendered = new Map(); // messageId -> DOM node, so streaming updates only repaint one message
const uid = (p) => p + "_" + Math.random().toString(36).slice(2, 9);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const inline = (s) => esc(s).replace(/`([^`\n]+)`/g, "<code>$1</code>");

/* ── Rendering ───────────────────────────────────────────────── */
function renderSessions() {
  els.list.innerHTML = "";
  for (const s of state.sessions) {
    const b = document.createElement("div");
    b.className = "session-item" + (s.id === state.activeId ? " active" : "");
    b.dataset.sid = s.id;
    b.setAttribute("role", "button");
    b.tabIndex = 0;
    b.innerHTML = `<span class="s-title">${esc(s.title || "Untitled")}</span>` +
      `<span class="s-meta">${s.messages ? s.messages.length : 0}</span>` +
      `<span class="s-del" title="Delete session">✕</span>`;
    b.onkeydown = (e) => { if (e.target === b && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); b.click(); } };
    b.onclick = (e) => {
      if (e.target.classList.contains("s-del")) { hostPost({ type: "deleteSession", sessionId: s.id }); removeSession(s.id); }
      else {
        if (s.id !== state.activeId) { state.activeId = s.id; hostPost({ type: "switchSession", sessionId: s.id }); renderAll(); }
        if (isNarrow()) setSidebar(false); // narrow panels: picking a session closes the drawer
      }
    };
    b.ondblclick = () => renameSession(s);
    els.list.appendChild(b);
  }
}
function toolHtml(t) {
  return `<div class="tool" data-tool="${esc(t.id)}"><button class="tool-head">
    <span class="tool-icon">⚒</span><span class="tool-name">${esc(t.name)}</span>
    <span class="tool-status ${esc(t.status || "done")}">${esc(t.status || "done")}</span></button>
    <div class="tool-body">${t.input ? `<span class="lbl">Input</span>${esc(t.input)}` : ""}` +
    `${t.output ? `<span class="lbl">Output</span>${esc(t.output)}` : ""}</div></div>`;
}
function diffHtml(d) {
  const lines = String(d.patch || "").split("\n").map(l => {
    const cls = l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : l.startsWith("@@") ? "hunk" : "";
    return `<span class="dl ${cls}">${esc(l) || " "}</span>`;
  }).join("");
  return `<div class="diff"><div class="diff-head">± ${esc(d.file || "file")}</div><pre>${lines}</pre></div>`;
}
function buildMessage(m) {
  const div = document.createElement("div");
  div.className = "msg " + m.role; div.dataset.mid = m.id;
  div.innerHTML = `<div class="msg-head"><span class="msg-role">${m.role === "user" ? "You" : "Open"}</span>` +
    `<span class="msg-time">${esc(m.time || "")}</span></div>` +
    `<div class="msg-body">${inline(m.text || "")}${state.streaming.has(m.id) ? '<span class="cursor"></span>' : ""}</div>` +
    (m.tools || []).map(toolHtml).join("") + (m.diffs || []).map(diffHtml).join("") +
    (m.error ? `<div class="error-box">${esc(m.error)}</div>` : "") +
    (m.warning ? `<div class="warn-box">${esc(m.warning)}</div>` : "");
  div.querySelectorAll(".tool-head").forEach(h => h.onclick = () => h.parentElement.classList.toggle("open"));
  return div;
}
function nearBottom() {
  return els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 80;
}
function renderMessages() {
  const s = active();
  els.messages.querySelectorAll(".msg, .error-box.flash").forEach(n => n.remove());
  rendered.clear();
  if (s) s.messages = s.messages || [];
  els.empty.style.display = (!s || !s.messages.length) ? "" : "none";
  els.title.textContent = s ? (s.title || "Untitled") : "New session";
  if (!s) return;
  for (const m of s.messages) {
    const div = buildMessage(m);
    rendered.set(m.id, div);
    els.messages.appendChild(div);
  }
  els.messages.scrollTop = els.messages.scrollHeight;
}
/** Repaints a single message in place; keeps other messages' tool blocks and scroll intact. */
function updateMessage(m) {
  const s = active();
  if (!m || !s) return;
  s.messages = s.messages || [];
  if (!s.messages.includes(m)) return;
  els.empty.style.display = s.messages.length ? "none" : "";
  const stick = nearBottom();
  const div = buildMessage(m);
  const old = rendered.get(m.id);
  if (old) old.replaceWith(div); else els.messages.appendChild(div);
  rendered.set(m.id, div);
  if (stick) els.messages.scrollTop = els.messages.scrollHeight;
}
function activeBusy() {
  const s = active();
  return !!s && (s.messages || []).some(m => state.streaming.has(m.id));
}
function renderComposer() {
  const busy = activeBusy();
  els.stop.classList.toggle("hidden", !busy);
  els.stream.classList.toggle("hidden", !busy);
  els.send.disabled = busy;
  els.ctxRow.classList.toggle("hidden", !state.context.length);
  els.ctxRow.innerHTML = state.context.map((f, i) =>
    `<span class="ctx-chip">@ ${esc(f)}<button data-i="${i}" title="Remove">✕</button></span>`).join("");
  els.ctxRow.querySelectorAll("button").forEach(b => b.onclick = () => { state.context.splice(+b.dataset.i, 1); renderComposer(); });
}
function renderAll() {
  syncComposerAgent();
  const s = active();
  if (s && s.model && els.model && [...els.model.options].some(o => o.value === s.model)) els.model.value = s.model;
  if (s && s.model && els.modelCustom && !els.modelCustom.classList.contains("hidden")) els.modelCustom.value = s.model;
  if (s && s.preset && els.preset && [...els.preset.options].some(o => o.value === s.preset)) els.preset.value = s.preset;
  renderSessions(); renderMessages(); renderComposer();
}

/* ── Host → UI events ────────────────────────────────────────── */
function ensureMsg(sessionId, messageId, role) {
  let s = state.sessions.find(x => x.id === sessionId);
  if (!s) { s = { id: sessionId, title: "Session", messages: [] }; state.sessions.unshift(s); }
  s.messages = s.messages || [];
  let m = s.messages.find(x => x.id === messageId);
  if (!m) { m = { id: messageId, role: role || "assistant", text: "", tools: [], diffs: [], time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }; s.messages.push(m); }
  return m;
}
function removeSession(id) {
  state.sessions = state.sessions.filter(s => s.id !== id);
  if (state.activeId === id) state.activeId = state.sessions[0]?.id || null;
  renderAll();
}
function handleHostMessage(msg) {
  switch (msg.type) {
    case "init":
      state.sessions = msg.sessions || []; state.activeId = msg.activeSessionId || state.sessions[0]?.id || null;
      state.streaming.clear();
      state.agents = Array.isArray(msg.agents) ? msg.agents : state.agents;
      if (msg.defaultAgent) state.defaultAgent = msg.defaultAgent;
      state.models = msg.models?.length ? [...msg.models] : state.models;
      if (msg.defaultModel && !state.models.includes(msg.defaultModel)) state.models.unshift(msg.defaultModel);
      if (msg.presets?.length) state.presets = msg.presets;
      state.cliAvailable = !!msg.cliAvailable;
      const opt = (v) => `<option value="${esc(v)}">${v ? esc(v) : "Default (CLI)"}</option>`;
      els.model.innerHTML = state.models.map(opt).join("");
      els.preset.innerHTML = state.presets.map(opt).join("");
      if (msg.defaultModel) els.model.value = msg.defaultModel;
      const agent = agentInfo(state.defaultAgent);
      const label = agent?.label || "open";
      els.badge.textContent = state.cliAvailable ? `${label} ✓ connected` : `${label} ✕ not found`;
      els.badge.className = "badge " + (state.cliAvailable ? "badge-ok" : "badge-warn");
      els.badge.title = agent?.installHint || "";
      $("demoNote").classList.toggle("hidden", state.cliAvailable);
      $("hostHint").classList.toggle("hidden", !state.cliAvailable);
      syncComposerAgent();
      renderAll(); break;
    case "agentsUpdated":
      state.agents = Array.isArray(msg.agents) ? msg.agents : state.agents;
      if (msg.defaultAgent) state.defaultAgent = msg.defaultAgent;
      syncComposerAgent(); renderAll(); break;
    case "sessionCreated":
      if (msg.session && !msg.session.agent) msg.session.agent = state.composerAgent || state.defaultAgent;
      if (!state.sessions.find(s => s.id === msg.session.id)) state.sessions.unshift(msg.session);
      state.activeId = msg.session.id; renderAll(); break;
    case "streamStart": { const m = ensureMsg(msg.sessionId, msg.messageId); state.streaming.add(m.id);
      updateMessage(m); renderSessions(); renderComposer(); break; }
    case "token": { const m = ensureMsg(msg.sessionId, msg.messageId); m.text += msg.text || ""; updateMessage(m); break; }
    case "toolCall": { const m = ensureMsg(msg.sessionId, msg.messageId); m.tools = m.tools || [];
      const i = m.tools.findIndex(t => t.id === msg.tool.id); if (i >= 0) m.tools[i] = msg.tool; else m.tools.push(msg.tool);
      updateMessage(m); break; }
    case "diff": { const m = ensureMsg(msg.sessionId, msg.messageId); (m.diffs = m.diffs || []).push(msg.diff); updateMessage(m); break; }
    case "streamEnd": { state.streaming.delete(msg.messageId);
      const s = state.sessions.find(x => x.id === msg.sessionId);
      const m = (s?.messages || []).find(x => x.id === msg.messageId);
      if (m) updateMessage(m);
      renderSessions(); renderComposer(); break; }
    case "error": { const m = msg.messageId ? ensureMsg(msg.sessionId, msg.messageId) : null;
      if (m) { m.error = msg.message; state.streaming.delete(m.id); updateMessage(m); }
      else flashError(msg.message);
      renderSessions(); renderComposer(); break; }
    case "conflictWarning": { const m = msg.messageId ? ensureMsg(msg.sessionId, msg.messageId) : null;
      if (m) { m.warning = msg.message; updateMessage(m); }
      else flashError(msg.message);
      renderSessions(); renderComposer(); break; }
    case "contextAdded": state.context = [...new Set([...state.context, ...(msg.files || [])])]; renderComposer(); break;
  }
}

/* ── User actions ────────────────────────────────────────────── */
function flashError(message) {
  const box = document.createElement("div");
  box.className = "error-box flash";
  box.textContent = message;
  els.messages.appendChild(box);
  els.messages.scrollTop = els.messages.scrollHeight;
  setTimeout(() => box.remove(), 8000);
}
/** Inline rename: window.prompt() is unavailable in sandboxed VS Code webviews. */
function renameSession(s) {
  const node = els.list.querySelector(`.session-item[data-sid="${s.id}"] .s-title`);
  if (!node) return;
  const input = document.createElement("input");
  input.className = "s-rename";
  input.value = s.title || "";
  node.replaceWith(input);
  input.focus(); input.select();
  let finished = false;
  const commit = (save) => {
    if (finished) return;
    finished = true;
    const title = input.value.trim();
    if (save && title) {
      s.title = title;
      hostPost({ type: "renameSession", sessionId: s.id, title });
    }
    renderAll();
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(true); }
    else if (e.key === "Escape") { e.preventDefault(); commit(false); }
  };
  input.onblur = () => commit(true);
}
function send() {
  const text = els.input.value.trim();
  if (!text || activeBusy()) return;
  let s = active();
  if (!s) { s = { id: uid("s"), title: text.slice(0, 42), agent: els.agent ? els.agent.value : state.defaultAgent, messages: [] }; state.sessions.unshift(s); state.activeId = s.id; }
  s.messages = s.messages || [];
  if (s.messages.length === 0) s.title = text.slice(0, 42);
  const model = composerModelValue();
  s.model = model;
  s.messages.push({ id: uid("m"), role: "user", text, tools: [], diffs: [], time: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) });
  s.agent = els.agent ? els.agent.value : (s.agent || state.defaultAgent);
  s.preset = els.preset ? els.preset.value : "";
  els.input.value = ""; autoGrow(); renderAll();
  hostPost({ type: "send", text, agent: s.agent, model, preset: els.preset ? els.preset.value : "", sessionId: s.id, context: [...state.context] });
}
function autoGrow() { els.input.style.height = "auto"; els.input.style.height = Math.min(els.input.scrollHeight, 180) + "px"; }

els.send.onclick = send;
els.stop.onclick = () => { if (active()) hostPost({ type: "stop", sessionId: active().id }); };
if (els.agent) els.agent.onchange = () => { const agentId = els.agent.value; state.composerAgent = agentId; const s = active(); if (s) { s.agent = agentId; s.model = ""; s.preset = ""; } syncComposerAgent(); };
if (els.modelCustom) els.modelCustom.onchange = () => { const s = active(); if (s) s.model = composerModelValue(); };
$("newSessionBtn").onclick = () => { hostPost({ type: "newSession", agent: els.agent?.value || undefined }); if (isNarrow()) setSidebar(false); };
$("attachBtn").onclick = () => hostPost({ type: "pickFile" });
$("renameBtn").onclick = () => active() && renameSession(active());
$("deleteBtn").onclick = () => { if (active()) { hostPost({ type: "deleteSession", sessionId: active().id }); removeSession(active().id); } };
document.querySelectorAll(".hint-chip").forEach(c => c.onclick = () => { els.input.value = c.dataset.prompt; send(); });
els.input.addEventListener("input", autoGrow);
els.input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); }
});
/* ── Responsive: sessions drawer on narrow panels ────────────── */
const NARROW_MAX = 640; // keep in sync with the CSS breakpoint
const isNarrow = () => window.innerWidth <= NARROW_MAX;
const sidebarOpen = () => !$("sidebar").classList.contains("collapsed");
function setSidebar(open) {
  $("sidebar").classList.toggle("collapsed", !open);
  $("sidebarToggle").setAttribute("aria-expanded", String(open));
  $("scrim").classList.toggle("hidden", !open || !isNarrow());
}
const inputPlaceholder = els.input.placeholder;
function syncResponsive() {
  const narrow = isNarrow();
  els.input.placeholder = narrow ? "Message Open…" : inputPlaceholder;
  $("scrim").classList.toggle("hidden", !sidebarOpen() || !narrow);
}
$("sidebarToggle").onclick = () => setSidebar(!sidebarOpen());
$("scrim").onclick = () => setSidebar(false);
if (isNarrow()) setSidebar(false); else syncResponsive();
let wasNarrow = isNarrow();
const onViewportChange = () => {
  const narrow = isNarrow();
  if (narrow !== wasNarrow) { wasNarrow = narrow; setSidebar(!narrow); }
  syncResponsive();
};
if (typeof ResizeObserver === "function") new ResizeObserver(onViewportChange).observe(document.body);
window.addEventListener("resize", onViewportChange);
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") { e.preventDefault(); hostPost({ type: "newSession", agent: els.agent?.value || undefined }); }
  if (e.key === "Escape") {
    if (isNarrow() && sidebarOpen()) setSidebar(false);
    else if (activeBusy()) els.stop.click();
  }
});
window.addEventListener("message", (e) => handleHostMessage(e.data)); // VS Code
hostPost({ type: "ready" });

/* ── Standalone fallback (open index.html directly in a browser) ── */
let standaloneTimer = null, standaloneRun = null;
function standaloneHost(msg) {
  if (msg.type === "ready") return window.__openReceive({ type: "init", cliAvailable: false,
    models: state.models, presets: state.presets, sessions: [], activeSessionId: null });
  if (msg.type === "newSession") { const s = { id: uid("s"), title: "New session", messages: [] };
    return window.__openReceive({ type: "sessionCreated", session: s }); }
  if (msg.type === "stop") {
    if (standaloneTimer) { clearTimeout(standaloneTimer); standaloneTimer = null; }
    if (standaloneRun) window.__openReceive({ type: "streamEnd", ...standaloneRun });
    standaloneRun = null;
    return;
  }
  if (msg.type !== "send") return;
  const run = { sessionId: msg.sessionId, messageId: uid("m") };
  standaloneRun = run;
  window.__openReceive({ type: "streamStart", ...run });
  const reply = "Demo mode: the `open` CLI was not found, so this is a canned stream.\n\n" +
    "In VS Code or IntelliJ this same UI streams live output from the real `open` process — " +
    "including tool calls and file diffs rendered inline, exactly like OpenCode.";
  let i = 0;
  const tick = () => {
    if (standaloneRun !== run) return;
    if (i >= reply.length) {
      window.__openReceive({ type: "toolCall", ...run,
        tool: { id: "t1", name: "read_file", input: "README.md", output: "1  # OpenTUI …", status: "done" } });
      standaloneRun = null;
      return window.__openReceive({ type: "streamEnd", ...run });
    }
    window.__openReceive({ type: "token", ...run, text: reply.slice(i, i += 4) });
    standaloneTimer = setTimeout(tick, 18);
  };
  tick();
}
