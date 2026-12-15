/* OpenTUI Workspace front-end — top-bar session tabs, collapsible explorer,
   resizable panels. Talks to the web host over WebSocket (shared/workspace-protocol.md). */
"use strict";

const ws = new WebSocket(`ws://${location.host}`);
function post(msg) { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg)); }

/* A session can be opened as its own window: the URL carries `?session=<id>`,
   the window keeps the same WebSocket protocol and only renders that session. */
const params = new URLSearchParams(location.search);
const detachedSessionId = params.get("session");
const isSessionWindow = !!detachedSessionId;
if (isSessionWindow) document.body.classList.add("session-window");

const state = {
  sessions: [], activeId: detachedSessionId, models: [""], presets: [""],
  agents: [], defaultAgent: "open", composerAgent: null,
  skills: [], personas: [],
  root: null, files: [], context: [], streaming: new Set(),
  stepsOpen: new Map(),    // messageId -> user's explicit expand choice for its steps group
  toolOpen: new Map(),     // toolId -> user's explicit expand choice for one tool body
  view: "explorer",        // active sidebar view: "explorer" | "search" | "git" | "office"
  openFile: null,          // relative path currently previewed
  selectedRel: "",         // last clicked tree path ("dir/" for folders)
  editingFile: false,      // textarea is the active editor for the open file
  editorDirty: false,      // unsaved changes in the active editor
  previewTruncated: false, // preview was clipped; editing is disabled
  openDiff: null,          // { rel, staged } when the editor shows a git diff
  previewText: "",         // last fileContent, so the md view can re-render without refetching
  mdView: "preview",       // "preview" | "code" for markdown files
  pendingReveal: null,     // { rel, line, column, length } highlighted after fileContent
  collapsed: new Set(),    // collapsed folder paths
  filter: "",              // explorer filter text
  search: {                // workspace text search (host-side, request-id guarded)
    query: "", caseSensitive: false, wholeWord: false, regex: false,
    results: [], total: 0, truncated: false, pending: false, error: "", gen: 0,
  },
  busy: new Set(),         // sessionIds with a live run
  order: [],               // user-defined session tab order
  recent: [],              // recent project paths (app cache: ~/.opentui)
  git: {                   // last gitStatus payload from the host (one or more repos)
    repo: false, loaded: false, repos: [], error: null, selected: "",
  },
  gitDrafts: {},           // per-repo commit message drafts, keyed by repo id
  collab: {                // shared cross-session board (host-owned, persisted)
    version: 1, tasks: [], notes: [], locks: [], messages: [], agents: [], updatedAt: 0,
  },
  composerRefs: [],        // { path, kind } attached to the next message
  chatClosed: false,       // chat panel hidden (Ctrl/Cmd+Shift+C or ✕ restores it)
  liveOn: false,           // editor panel shows the live browser preview
  liveUrl: "",             // current live preview URL (persisted per workspace)
  liveInspect: false,      // element picker active inside the preview frame
  codeInspect: false,      // click a code line to reference file:line in chat
  codePickAnchor: null,    // { path, line } for Shift-click range selection
  liveReturnFile: null,    // file preview to restore when Live is toggled off
  teamAuth: { hasMembers: false, members: [], invites: [], me: null },
  terminal: {               // xterm views + their PTY backend ids (one per tab)
    open: false,
    tabs: [],               // { id, label, term, fit, el, alive }
    activeId: null,
    cwd: "",
  },
  run: {                    // activity-bar Run button + its dedicated terminal tab
    tabId: null, config: null, pending: false, running: false, gen: 0, openedUrl: false,
    openedByRun: false,     // true when Run opened the Live preview (auto-close on stop)
  },
  db: {                     // database connections (machine-local, host-cached)
    connections: [], types: [],
    activeId: null,         // selected connection
    schemas: {},            // connectionId -> { objects, serverVersion, database, error }
    expanded: {},           // connectionId -> Set of expanded table names
    workbench: false,       // editor panel shows the query workbench
    query: "",              // current query text (per connection, see sqlByConn)
    sqlByConn: {},          // connectionId -> last query text
    result: null,           // last dbQueryResult
    error: "",              // last query/schema error
    pending: false,
    gen: 0,
    catalogTree: {},        // connectionId -> { catalog -> { open, pending, objects, error } }
    queryCatalog: {},       // connectionId -> catalog the next query should target
    composio: {             // managed-tools bridge (machine-local key, host-held)
      known: false,         // status fetched at least once
      requested: false,     // status request in flight
      configured: false,    // host holds a Composio API key
      testing: false,       // key validation in flight
      listing: false,       // tools browse in flight
      tools: [],            // last browsed tool summaries
      query: "",            // last browse query (persisted in the input)
    },
  },
};

const $ = (id) => document.getElementById(id);
const els = {
  tabs: $("sessionTabs"), messages: $("messages"), input: $("input"),
  title: $("sessionTitle"), meta: $("sessionMeta"),
  agent: $("agentSelect"), agentWrap: $("agentSelectWrap"),
  model: $("modelSelect"), modelCustom: $("modelCustom"), preset: $("presetSelect"),
  send: $("sendBtn"), stop: $("stopBtn"), tree: $("fileTree"),
  preview: $("preview"), previewCode: $("previewCode"), previewMarkdown: $("previewMarkdown"),
  fileEditor: $("fileEditor"),
  mdMode: $("mdMode"), mdPreviewBtn: $("mdPreviewBtn"), mdCodeBtn: $("mdCodeBtn"),
  editorBody: $("editorBody"),
  editorTabName: $("editorTabName"), editorTabIcon: $("editorTabIcon"),
  breadcrumbs: $("previewBreadcrumbs"), truncatedNote: $("truncatedNote"),
  liveBtn: $("liveBtn"), liveBar: $("liveBar"), liveUrl: $("liveUrl"),
  liveGo: $("liveGo"), liveReload: $("liveReload"), liveInspect: $("liveInspect"),
  codeInspectGroup: $("codeInspectGroup"), codeInspect: $("codeInspect"),
  liveOpen: $("liveOpen"), liveFrame: $("liveFrame"), liveEmpty: $("liveEmpty"),
  statusProject: $("statusProject"), statusLang: $("statusLang"),
  statusLines: $("statusLines"), statusSize: $("statusSize"),
  wsRoot: $("wsRoot"), wsName: $("wsName"), fileCount: $("fileCount"), ctxInfo: $("ctxInfo"),
  treeFilter: $("treeFilter"), dropLine: $("dropLine"), layoutAnnounce: $("layoutAnnounce"),
  detachHint: $("detachHint"), recentMenu: $("recentMenu"),
  cliNote: $("cliNote"), empty: $("emptyState"), openWsBtn: $("openWsBtn"),
  sidebar: $("sidebar"), resizeSidebar: $("resizeSidebar"), resizePreview: $("resizePreview"),
  chatPanel: $("chatPanel"),
  mainRow: $("mainRow"), terminal: $("terminalPanel"), resizeTerminal: $("resizeTerminal"),
  termTabs: $("termTabs"), termHost: $("termHost"), termCwd: $("termCwd"),
  sideTitle: $("sideTitle"), explorerPanel: $("explorerPanel"), gitPanel: $("gitPanel"),
  searchPanel: $("searchPanel"), searchInput: $("searchInput"), searchResults: $("searchResults"),
  searchSummary: $("searchSummary"), searchClear: $("searchClear"),
  searchCase: $("searchCase"), searchWord: $("searchWord"), searchRegex: $("searchRegex"),
  sideFoot: $("sideFoot"), gitBranchBtn: $("gitBranchBtn"), gitBranchName: $("gitBranchName"),
  gitSync: $("gitSync"), gitBranchMenu: $("gitBranchMenu"), gitMessage: $("gitMessage"),
  gitCommitBtn: $("gitCommitBtn"), gitStageAllBtn: $("gitStageAllBtn"),
  gitHint: $("gitHint"), gitChanges: $("gitChanges"),
  gitRepoPick: $("gitRepoPick"), gitRepoSelect: $("gitRepoSelect"),
  composerRefs: $("composerRefs"), ctxMenu: $("ctxMenu"),
  officePanel: $("officePanel"), officeFloor: $("officeFloor"), officeWorking: $("officeWorking"),
  officeIdle: $("officeIdle"), officeBadge: $("officeBadge"),
  teamPanel: $("teamPanel"), teamRoster: $("teamRoster"), teamTasks: $("teamTasks"),
  teamNotes: $("teamNotes"), teamLocks: $("teamLocks"), teamHint: $("teamHint"),
  teamAgentCount: $("teamAgentCount"), teamTaskCount: $("teamTaskCount"),
  teamNoteCount: $("teamNoteCount"), teamLockCount: $("teamLockCount"),
  teamTaskInput: $("teamTaskInput"), teamTaskForm: $("teamTaskForm"),
  teamNoteKind: $("teamNoteKind"), teamNoteInput: $("teamNoteInput"),
  teamNoteSend: $("teamNoteSend"), teamClaimFile: $("teamClaimFile"), teamBadge: $("teamBadge"),
  teamMessageTo: $("teamMessageTo"), teamMessageInput: $("teamMessageInput"),
  teamMessageSend: $("teamMessageSend"), teamMessageBroadcast: $("teamMessageBroadcast"),
  teamMessageCount: $("teamMessageCount"),
  abRun: $("abRun"), runPlay: $("runPlayIcon"), runStop: $("runStopIcon"),
  dbPanel: $("dbPanel"), dbConnections: $("dbConnections"), dbSchema: $("dbSchema"),
  dbSchemaWrap: $("dbSchemaWrap"), dbSchemaName: $("dbSchemaName"), dbHint: $("dbHint"),
  dbCatalogTitle: $("dbCatalogTitle"),
  integrationsPanel: $("integrationsPanel"), integrationsBody: $("integrationsBody"),
  cxHint: $("cxHint"),
  dbWorkbench: $("dbWorkbench"), dbQueryInput: $("dbQueryInput"), dbQueryStatus: $("dbQueryStatus"),
  dbQueryResize: $("dbQueryResize"),
  dbResultArea: $("dbResultArea"), dbWorkLabel: $("dbWorkLabel"), dbWorkReadonly: $("dbWorkReadonly"),
  dbLimit: $("dbLimit"), dbRunBtn: $("dbRunBtn"),
};
const rendered = new Map();
const uid = (p) => p + "_" + Math.random().toString(36).slice(2, 9);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&#38;", "<": "&#60;", ">": "&#62;", "\"": "&#34;", "'": "&#39;" }[c]));
const inline = (s) => esc(s).replace(/`([^`\n]+)`/g, "<code>$1</code>");
const option = (v) => `<option value="${esc(v)}">${v ? esc(v) : "Default (CLI)"}</option>`;
const active = () => state.sessions.find(s => s.id === state.activeId) || null;
const time = () => new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
const fmtSize = (n) => n < 1024 ? n + " B" : n < 1048576 ? (n / 1024).toFixed(1) + " KB" : (n / 1048576).toFixed(1) + " MB";
const baseName = (rel) => rel.replace(/\/$/, "").split("/").pop();
const rootName = (p) => String(p || "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || "";

/* ── VS Code-style icons ──────────────────────────────────── */
const EXT_COLORS = {
  ts: "#3178c6", tsx: "#3178c6", mts: "#3178c6", cts: "#3178c6",
  js: "#f1e05a", jsx: "#f1e05a", mjs: "#f1e05a", cjs: "#f1e05a",
  json: "#cbcb41", jsonc: "#cbcb41", lock: "#cbcb41",
  css: "#42a5f5", scss: "#cf649a", sass: "#cf649a", less: "#cf649a",
  html: "#e44d26", htm: "#e44d26", vue: "#41b883", svelte: "#ff3e00",
  xml: "#e37933", svg: "#ffb13b",
  md: "#519aba", markdown: "#519aba", mdx: "#519aba",
  py: "#3572a5", rb: "#cc342d", go: "#00add8", rs: "#dea584",
  java: "#b07219", kt: "#a97bff", kts: "#a97bff",
  c: "#599eff", h: "#599eff", cpp: "#f34b7d", cc: "#f34b7d", cxx: "#f34b7d", hpp: "#f34b7d",
  cs: "#178600", php: "#a97bff", swift: "#f05138", dart: "#00b4ab", scala: "#c22d40",
  sh: "#89e051", bash: "#89e051", zsh: "#89e051", fish: "#89e051",
  yml: "#cb171e", yaml: "#cb171e", toml: "#9c4221", ini: "#9c4221",
  sql: "#dad8d8", lua: "#51a0cf", r: "#198ce7",
  gitignore: "#f14e32", dockerfile: "#2496ed", makefile: "#6d8086",
};
const FILE_SVG = (color) =>
  `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 2H6.5A1.5 1.5 0 0 0 5 3.5v17A1.5 1.5 0 0 0 6.5 22h11a1.5 1.5 0 0 0 1.5-1.5V7z" fill="${color}" opacity=".92"/><path d="M14 2v5h5" fill="#000" opacity=".22"/></svg>`;
const FOLDER_SVG = (open) => open
  ? `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="#dcb67a" stroke-width="1.4" stroke-linejoin="round"><path fill="#dcb67a" fill-opacity=".2" d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v1H5z"/><path fill="#dcb67a" fill-opacity=".2" d="M3.5 10h17l-1.9 9.2a2 2 0 0 1-2 1.8H7.4a2 2 0 0 1-2-1.8z"/></svg>`
  : `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="#dcb67a" stroke-width="1.4" stroke-linejoin="round"><path fill="#dcb67a" fill-opacity=".2" d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>`;
const CHEVRON_SVG = `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>`;
const extOf = (name) => {
  const base = baseName(name).toLowerCase();
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  return base.includes(".") ? base.split(".").pop() : "";
};
const fileIcon = (name) => FILE_SVG(EXT_COLORS[extOf(name)] || "#c5c5c5");
const folderIcon = (open) => FOLDER_SVG(open);

/* ── Language detection ───────────────────────────────────── */
const LANG_BY_EXT = {
  ts: ["c", "TypeScript"], tsx: ["c", "TypeScript React"], mts: ["c", "TypeScript"], cts: ["c", "TypeScript"],
  js: ["c", "JavaScript"], jsx: ["c", "JavaScript React"], mjs: ["c", "JavaScript"], cjs: ["c", "JavaScript"],
  json: ["json", "JSON"], jsonc: ["json", "JSON with Comments"],
  css: ["css", "CSS"], scss: ["css", "SCSS"], sass: ["css", "Sass"], less: ["css", "Less"],
  html: ["markup", "HTML"], htm: ["markup", "HTML"], xml: ["markup", "XML"], svg: ["markup", "XML"],
  vue: ["markup", "Vue"], svelte: ["markup", "Svelte"],
  md: ["markdown", "Markdown"], markdown: ["markdown", "Markdown"], mdx: ["markdown", "MDX"],
  py: ["hash", "Python"], rb: ["hash", "Ruby"], sh: ["hash", "Shell Script"], bash: ["hash", "Shell Script"],
  zsh: ["hash", "Shell Script"], fish: ["hash", "Shell Script"], yml: ["hash", "YAML"], yaml: ["hash", "YAML"],
  toml: ["hash", "TOML"], ini: ["hash", "INI"], gitignore: ["hash", "Ignore"],
  go: ["c", "Go"], rs: ["c", "Rust"], java: ["c", "Java"], kt: ["c", "Kotlin"], kts: ["c", "Kotlin"],
  c: ["c", "C"], h: ["c", "C"], cpp: ["c", "C++"], cc: ["c", "C++"], cxx: ["c", "C++"], hpp: ["c", "C++"],
  cs: ["c", "C#"], php: ["c", "PHP"], swift: ["c", "Swift"], dart: ["c", "Dart"], scala: ["c", "Scala"],
  sql: ["dash", "SQL"], lua: ["dash", "Lua"],
  txt: ["plain", "Plain Text"], log: ["plain", "Log"], env: ["hash", "Dotenv"],
};
const COMMENT_BY_GROUP = { c: "//", hash: "#", dash: "--", css: null, json: null, plain: null };
function langOf(rel) {
  const entry = LANG_BY_EXT[extOf(rel)];
  return entry ? { id: entry[0], label: entry[1] } : { id: "plain", label: "Plain Text" };
}

/* ── Lightweight Dark+ syntax highlighting ────────────────── */
const CTRL_KW = new Set(("if else for while do switch case default break continue return yield await async try catch finally throw with in of new delete typeof instanceof not and or is as when match elif except raise pass assert del lambda").split(" "));
const DECL_KW = new Set(("function class extends implements interface enum type const let var def fun fn val struct impl trait pub use mod import export from package namespace public private protected static final abstract open override sealed data object").split(" "));
const TYPES = new Set(("int float double string bool boolean char byte long short number any unknown never object void String Number Boolean Array Object Promise Map Set Date Error RegExp Symbol BigInt List Dict Tuple Optional Union Any Callable Iterable Iterator Self").split(" "));
const CONSTANTS = new Set(("true false null undefined None True False nil NaN Infinity this super self").split(" "));

function span(cls, text) { return `<span class="${cls}">${esc(text)}</span>`; }
function readString(line, start) {
  const quote = line[start];
  let i = start + 1;
  while (i < line.length) {
    if (line[i] === "\\") { i += 2; continue; }
    if (line[i] === quote) { i++; break; }
    i++;
  }
  return { text: line.slice(start, i), end: i };
}
function highlightCodeLine(line, group, st) {
  if (!line) return "";
  const comment = COMMENT_BY_GROUP[group] ?? null;
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (st.block) {
      const end = line.indexOf("*/", i);
      if (end < 0) return out + span("tok-comment", line.slice(i));
      out += span("tok-comment", line.slice(i, end + 2));
      i = end + 2; st.block = false; continue;
    }
    const c = line[i];
    if (c === " " || c === "\t") { out += c; i++; continue; }
    if (comment && line.startsWith(comment, i)) return out + span("tok-comment", line.slice(i));
    if (group !== "json" && c === "/" && line[i + 1] === "*") {
      const end = line.indexOf("*/", i + 2);
      if (end < 0) { st.block = true; return out + span("tok-comment", line.slice(i)); }
      out += span("tok-comment", line.slice(i, end + 2));
      i = end + 2; continue;
    }
    if (c === "\"" || c === "'" || c === "`") {
      const { text, end } = readString(line, i);
      const isKey = (group === "json" || group === "css") && /^\s*:/.test(line.slice(end));
      out += span(isKey ? "tok-var" : "tok-string", text);
      i = end; continue;
    }
    if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(line[i + 1] || ""))) {
      const m = line.slice(i).match(/^(?:0[xX][\da-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?n?|\.\d+)/);
      if (m) { out += span("tok-number", m[0]); i += m[0].length; continue; }
    }
    if (/[A-Za-z_$]/.test(c)) {
      const word = line.slice(i).match(/^[A-Za-z_$][\w$]*/)[0];
      let cls = "";
      if (CONSTANTS.has(word)) cls = "tok-const";
      else if (TYPES.has(word)) cls = "tok-type";
      else if (DECL_KW.has(word)) cls = "tok-decl";
      else if (CTRL_KW.has(word)) cls = "tok-keyword";
      else {
        const rest = line.slice(i + word.length);
        if (/^\s*\(/.test(rest)) cls = "tok-func";
        else if (/^\s*:/.test(rest) && group === "css") cls = "tok-var";
        else if (word[0] === word[0].toUpperCase() && word[0] !== word[0].toLowerCase()) cls = "tok-type";
      }
      out += cls ? span(cls, word) : esc(word);
      i += word.length; continue;
    }
    const punct = line.slice(i).match(/^(?:=>|===|!==|==|!=|<=|>=|&&|\|\||\+\+|--|[-+*/%=<>!&|^~?:;,.()[\]{}])/);
    if (punct) { out += span("tok-punct", punct[0]); i += punct[0].length; continue; }
    out += esc(c); i++;
  }
  return out;
}
function highlightMarkupLine(line, st) {
  let out = "";
  let i = 0;
  while (i < line.length) {
    if (st.markupComment) {
      const end = line.indexOf("-->", i);
      if (end < 0) return out + span("tok-comment", line.slice(i));
      out += span("tok-comment", line.slice(i, end + 3));
      i = end + 3; st.markupComment = false; continue;
    }
    if (line.startsWith("<!--", i)) {
      const end = line.indexOf("-->", i + 4);
      if (end < 0) { st.markupComment = true; return out + span("tok-comment", line.slice(i)); }
      out += span("tok-comment", line.slice(i, end + 3));
      i = end + 3; continue;
    }
    const open = line.slice(i).match(/^(<\/?)([\w:-]+)/);
    if (open) {
      out += span("tok-punct", open[1]) + span("tok-tag", open[2]);
      let j = i + open[0].length;
      while (j < line.length && line[j] !== ">") {
        const attr = line.slice(j).match(/^(\s+)([\w:@.-]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)?/);
        if (!attr) { out += esc(line[j]); j++; continue; }
        out += attr[1] + span("tok-attr", attr[2]) + span("tok-punct", attr[3]);
        if (attr[4]) out += span("tok-string", attr[4]);
        j += attr[0].length;
      }
      if (line[j] === ">") { out += span("tok-punct", ">"); j++; }
      i = j; continue;
    }
    out += esc(line[i]); i++;
  }
  return out;
}
function inlineMd(text) {
  const re = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g;
  let out = "";
  let i = 0;
  let m;
  while ((m = re.exec(text))) {
    out += esc(text.slice(i, m.index));
    const token = m[0];
    const cls = token.startsWith("`") ? "tok-string" : token.startsWith("**") ? "tok-heading" : "tok-link";
    out += span(cls, token);
    i = m.index + token.length;
  }
  return out + esc(text.slice(i));
}
function highlightMarkdownLine(line, st) {
  if (/^\s*```/.test(line)) { st.fence = !st.fence; return span("tok-meta", line); }
  if (st.fence) return span("tok-string", line);
  const heading = line.match(/^(\s*)(#{1,6})(\s+.*)$/);
  if (heading) return esc(heading[1]) + span("tok-meta", heading[2]) + span("tok-heading", heading[3]);
  const list = line.match(/^(\s*)((?:[-*+]|\d+\.))(\s.*)$/);
  if (list) return esc(list[1]) + span("tok-keyword", list[2]) + inlineMd(list[3]);
  if (/^\s*>/.test(line)) return span("tok-comment", line);
  return inlineMd(line);
}

/** Resolves a markdown-relative href against the file that contains it. */
function resolveWorkspaceRel(baseRel, href) {
  let raw = String(href || "").split("#")[0].split("?")[0];
  if (!raw) return "";
  try { raw = decodeURIComponent(raw); } catch { /* keep the literal path */ }
  const parts = raw.startsWith("/") ? [] : baseRel.split("/").slice(0, -1);
  for (const part of raw.replace(/^\/+/, "").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return "";
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
}

/** Renders untrusted markdown to sanitized HTML and rewrites workspace links. */
function renderMarkdown(src, rel) {
  if (!window.marked || !window.DOMPurify) {
    return '<p class="md-error">Markdown renderer failed to load.</p>';
  }
  const raw = window.marked.parse(src, { gfm: true, breaks: false, async: false });
  const clean = window.DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ["style", "form", "textarea", "select", "button", "iframe", "object", "embed"],
    FORBID_ATTR: ["style"],
  });
  const box = document.createElement("div");
  box.innerHTML = clean;

  for (const img of box.querySelectorAll("img[src]")) {
    const source = img.getAttribute("src") || "";
    img.loading = "lazy";
    img.alt = img.alt || "image";
    if (/^(?:https?:|data:|blob:)/i.test(source) || source.startsWith("//")) continue;
    const resolved = resolveWorkspaceRel(rel, source);
    if (!resolved) { img.remove(); continue; }
    img.src = "/workspace/raw?rel=" + encodeURIComponent(resolved);
  }

  for (const a of box.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href") || "";
    if (/^https?:/i.test(href)) {
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      continue;
    }
    if (!href || href.startsWith("#") || href.startsWith("mailto:")) continue;
    const resolved = resolveWorkspaceRel(rel, href);
    if (!resolved) continue;
    a.dataset.rel = resolved;
    a.classList.add("md-file-link");
  }
  return box.innerHTML;
}

function canEditFile() {
  return !!state.openFile && !state.liveOn && !state.db.workbench && !state.previewTruncated;
}
function markDirty(dirty) {
  state.editorDirty = !!dirty;
  const base = state.openFile ? baseName(state.openFile) : "—";
  els.editorTabName.textContent = state.editorDirty ? `${base} •` : base;
  els.editorTabName.title = state.openFile
    ? (state.editorDirty ? `${state.openFile} — unsaved (Ctrl/Cmd+S)` : state.openFile) : "";
  $("saveState")?.classList.toggle("hidden", !state.editorDirty);
}
function syncEditorVisibility() {
  const on = !!state.openFile && state.editingFile && !state.liveOn && !state.db.workbench && !state.previewTruncated;
  els.fileEditor.classList.toggle("hidden", !on);
  els.editorBody.classList.toggle("editing", on);
  const mdPreview = !!state.openFile && langOf(state.openFile).id === "markdown" && state.mdView === "preview";
  els.previewCode.classList.toggle("hidden", mdPreview);
  if (on) {
    els.fileEditor.style.height = Math.max(els.editorBody.clientHeight, els.previewCode.scrollHeight) + "px";
    els.fileEditor.style.width = Math.max(els.editorBody.clientWidth, els.previewCode.scrollWidth) + "px";
    if (document.activeElement !== els.fileEditor) {
      const end = els.fileEditor.value.length;
      els.fileEditor.focus();
      if (!els.fileEditor.dataset.focused) { els.fileEditor.setSelectionRange(end, end); els.fileEditor.dataset.focused = "1"; }
    }
  } else {
    delete els.fileEditor.dataset.focused;
  }
  syncCodeInspectButton();
}
function saveEdit() {
  if (!canEditFile() || !state.editingFile) return;
  post({ type: "writeFile", rel: state.openFile, text: els.fileEditor.value });
}

function renderPreview(text, rel) {
  const lang = langOf(rel);
  const src = String(text ?? "").replace(/\r\n?/g, "\n");
  state.previewText = src;
  const lines = src.split("\n");
  // Very large previews render as plain text to keep the DOM responsive.
  const plain = src.length > 150000 || lines.length > 4000;
  const isMd = lang.id === "markdown" && !plain;
  const showMd = isMd && state.mdView === "preview";
  els.mdMode.classList.toggle("hidden", !isMd);
  els.previewMarkdown.classList.toggle("hidden", !showMd);
  els.previewCode.classList.toggle("hidden", showMd);
  els.mdPreviewBtn.classList.toggle("active", showMd);
  els.mdPreviewBtn.setAttribute("aria-pressed", String(showMd));
  els.mdCodeBtn.classList.toggle("active", isMd && !showMd);
  els.mdCodeBtn.setAttribute("aria-pressed", String(isMd && !showMd));

  if (showMd) {
    els.previewMarkdown.innerHTML = renderMarkdown(src, rel);
    els.previewCode.innerHTML = "";
  } else {
    const st = { block: false, fence: false, markupComment: false };
    let html = "";
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      let body;
      if (plain || lang.id === "plain") body = esc(line);
      else if (lang.id === "markup") body = highlightMarkupLine(line, st);
      else if (lang.id === "markdown") body = highlightMarkdownLine(line, st);
      else body = highlightCodeLine(line, lang.id, st);
      html += `<div class="code-line"><span class="ln">${i + 1}</span><span class="lc">${body || "&nbsp;"}</span></div>`;
    }
    els.previewCode.innerHTML = html;
    els.previewCode.style.setProperty("--ln-w", (Math.max(2, String(lines.length).length) * 7 + 28) + "px");
  }
  els.previewCode.classList.toggle("inspecting", state.codeInspect);
  applyCodePickHighlights();
  syncEditorVisibility();
  els.editorBody.scrollTop = 0;
  els.editorBody.scrollLeft = 0;
  els.statusLang.textContent = lang.label;
  els.statusLines.textContent = `${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
}

function revealSearchHit() {
  const target = state.pendingReveal;
  state.pendingReveal = null;
  if (!target) return;
  if (state.editingFile) {
    const lines = els.fileEditor.value.split("\n");
    const at = lines.slice(0, Math.max(0, target.line - 1)).join("\n").length
      + (target.line > 1 ? 1 : 0) + Math.max(0, (target.column || 1) - 1);
    els.fileEditor.focus();
    els.fileEditor.setSelectionRange(at, at + Math.max(0, target.length || 0));
    return;
  }
  els.previewCode.querySelectorAll(".code-line.search-hit")
    .forEach(el => el.classList.remove("search-hit"));
  const line = els.previewCode.querySelectorAll(".code-line")[target.line - 1];
  if (!line) return;
  line.classList.add("search-hit");
  requestAnimationFrame(() => line.scrollIntoView({ block: "center", inline: "nearest" }));
}

function setMdView(mode) {
  if (!state.openFile) return;
  if (state.editorDirty && mode === "preview") { flashError("Simpan dulu perubahan (Ctrl/Cmd+S)."); return; }
  state.mdView = mode === "code" ? "code" : "preview";
  if (state.mdView === "preview" && state.codeInspect) setCodeInspect(false);
  state.editingFile = state.mdView === "code" && canEditFile();
  els.fileEditor.value = state.previewText;
  renderPreview(state.previewText, state.openFile);
  syncEditorVisibility();
}

function resetEditor() {
  closeLive();
  hideDbWorkbench();
  state.editingFile = false;
  state.editorDirty = false;
  state.previewTruncated = false;
  els.fileEditor.classList.add("hidden");
  markDirty(false);
  state.pendingReveal = null;
  setCodeInspect(false);
  syncCodeInspectButton();
  els.editorTabName.textContent = "—";
  els.editorTabName.title = "";
  els.editorTabIcon.innerHTML = "";
  els.breadcrumbs.innerHTML = "";
  els.previewCode.innerHTML = "";
  els.previewMarkdown.innerHTML = "";
  els.previewMarkdown.classList.add("hidden");
  els.previewCode.classList.remove("hidden");
  els.mdMode.classList.add("hidden");
  state.previewText = "";
  els.truncatedNote.classList.add("hidden");
  els.statusProject.textContent = "";
  els.statusLang.textContent = "";
  els.statusLines.textContent = "";
  els.statusSize.textContent = "";
}
function renderBreadcrumbs(rel) {
  const parts = rel.split("/");
  els.breadcrumbs.innerHTML = parts.map((part, i) => {
    const last = i === parts.length - 1;
    const icon = `<span class="crumb-icon">${last ? fileIcon(part) : folderIcon(false)}</span>`;
    return `<span class="crumb${last ? " current" : ""}">${icon}${esc(part)}</span>` +
      (last ? "" : `<span class="crumb-sep">›</span>`);
  }).join("");
}


/* ── Session tabs ─────────────────────────────────────────── */
const SESSION_ORDER_KEY = "opentui.sessionOrder";

/** Applies the user's tab order on top of the host's session list. */
function orderedSessions() {
  if (!state.order.length) return state.sessions;
  const rank = new Map(state.order.map((id, i) => [id, i]));
  return [...state.sessions].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER;
    return ra === rb ? 0 : ra - rb;
  });
}
function saveSessionOrder() {
  state.order = orderedSessions().map(s => s.id);
  try { localStorage.setItem(SESSION_ORDER_KEY, JSON.stringify(state.order)); } catch { /* storage blocked */ }
}
function restoreSessionOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem(SESSION_ORDER_KEY) || "[]");
    if (Array.isArray(saved)) state.order = saved.map(String);
  } catch { /* ignore */ }
}
/** Moves `draggedId` before/after `targetId` in the visible tab order. */
function reorderSession(draggedId, targetId, after) {
  const list = orderedSessions().map(s => s.id).filter(id => id !== draggedId);
  const at = list.indexOf(targetId);
  if (at < 0) return;
  list.splice(after ? at + 1 : at, 0, draggedId);
  state.order = list;
  saveSessionOrder();
  renderTabs();
  els.layoutAnnounce.textContent = `Moved ${sessionTitle(draggedId)} tab.`;
}
function sessionTitle(id) {
  return state.sessions.find(s => s.id === id)?.title || "session";
}

/** Opens a session in its own window (Electron BrowserWindow or a browser popup). */
async function detachSession(sessionId) {
  if (window.openNative?.openSessionWindow) {
    await window.openNative.openSessionWindow(sessionId);
    return;
  }
  const url = `${location.origin}${location.pathname}?session=${encodeURIComponent(sessionId)}`;
  const win = window.open(url, `opentui-session-${sessionId}`, "popup,width=620,height=820");
  if (!win) flashError("Popup blocked — allow popups to open a session window.");
  else win.focus();
}

function renderTabs() {
  els.tabs.innerHTML = "";
  if (isSessionWindow) return;      // one session per window, no tab strip
  for (const s of orderedSessions()) {
    const tab = document.createElement("div");
    tab.className = "tab" + (s.id === state.activeId ? " active" : "");
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", String(s.id === state.activeId));
    tab.title = `${s.title || "Untitled"} — drag to reorder, drag out to open a window`;
    tab.dataset.sessionId = s.id;
    tab.innerHTML =
      (state.busy.has(s.id) ? '<span class="tab-dot" title="generating"></span>' : "") +
      `<span class="tab-title">${esc(s.title || "Untitled")}</span>` +
      `<button class="tab-close" title="Close session" aria-label="Close session">✕</button>`;
    tab.onclick = (e) => {
      if (tab.dataset.dragged === "1") { delete tab.dataset.dragged; return; }
      if (e.target.classList.contains("tab-close")) {
        post({ type: "deleteSession", sessionId: s.id });
        return;
      }
      if (s.id !== state.activeId) { state.activeId = s.id; renderAll(); }
    };
    tab.ondblclick = (e) => { if (!e.target.classList.contains("tab-close")) renameSession(s); };
    enableTabDrag(tab, s.id);
    els.tabs.appendChild(tab);
  }
}

/* ── Virtual office ─────────────────────────────────────── */
function agentInitials(s) {
  const words = String(s.title || s.config?.persona || "Agent").trim().split(/\s+/).filter(Boolean);
  const first = Array.from(words[0] || "A")[0] || "A";
  const second = Array.from(words[1] || "")[0] || "";
  return (first + second).toUpperCase();
}

function agentHue(s) {
  let hue = 0;
  for (const ch of String(s.id || s.title || "agent")) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  return hue;
}

function agentActivity(s) {
  if (!state.busy.has(s.id)) {
    return { working: false, label: (s.messages || []).length ? "Idle" : "Ready" };
  }
  const live = (s.messages || []).filter(m => state.streaming.has(m.id));
  const message = live[live.length - 1];
  const tools = (message?.tools || []).filter(t => t && typeof t.name === "string");
  const tool = tools[tools.length - 1];
  if (tool) return { working: true, label: `${tool.name}${tool.status === "running" ? "…" : ""}` };
  return { working: true, label: "Working…" };
}

function renderOffice() {
  if (!els.officeFloor) return;
  const sessions = orderedSessions();
  const working = sessions.filter(s => state.busy.has(s.id)).length;
  const idle = sessions.length - working;
  els.officeWorking.textContent = `${working} working`;
  els.officeIdle.textContent = `${idle} idle`;
  els.officeBadge.textContent = String(working);
  els.officeBadge.classList.toggle("hidden", working === 0);

  els.officeFloor.innerHTML = "";
  if (!state.root) {
    els.officeFloor.innerHTML = '<p class="office-empty">Open a project to bring your agents online.</p>';
    return;
  }
  if (!sessions.length) {
    els.officeFloor.innerHTML = '<p class="office-empty">No agents yet. New sessions appear here as desks.</p>';
    return;
  }

  const sorted = sessions.slice().sort((a, b) => {
    const aw = state.busy.has(a.id) ? 1 : 0;
    const bw = state.busy.has(b.id) ? 1 : 0;
    if (aw !== bw) return bw - aw;
    if (a.id === state.activeId) return -1;
    if (b.id === state.activeId) return 1;
    return 0;
  });
  for (const s of sorted) {
    const activity = agentActivity(s);
    const avatar = s.config?.avatar || agentInitials(s);
    const desk = document.createElement("button");
    desk.type = "button";
    desk.className = "office-desk" + (activity.working ? " working" : "")
      + (s.id === state.activeId ? " active" : "");
    desk.dataset.sessionId = s.id;
    desk.title = `${s.title || "Untitled"} — ${activity.label}`;
    desk.setAttribute("aria-label", `${s.title || "Untitled"}, ${activity.label}`);
    desk.innerHTML =
      `<span class="od-screen" aria-hidden="true"><span class="od-code"></span></span>` +
      avatarMarkup(avatar, agentHue(s), "", activity.working ? '<span class="od-pulse" aria-hidden="true"></span>' : "") +
      `<span class="od-name">${esc(s.title || "Untitled")}</span>` +
      `<span class="od-status${activity.working ? " live" : ""}"><span class="od-dot"></span>${esc(activity.label)}</span>` +
      (activity.working ? '<span class="od-typing" aria-hidden="true"><i></i><i></i><i></i></span>' : "");
    desk.onclick = () => {
      if (s.id === state.activeId) return;
      state.activeId = s.id;
      renderAll();
    };
    els.officeFloor.appendChild(desk);
  }
}

/* ── Team board (shared tasks, notes, roster and file claims) ─ */
function setCollab(collab) {
  const c = collab && typeof collab === "object" ? collab : {};
  state.collab = {
    version: 1,
    tasks: Array.isArray(c.tasks) ? c.tasks : [],
    notes: Array.isArray(c.notes) ? c.notes : [],
    locks: Array.isArray(c.locks) ? c.locks : [],
    messages: Array.isArray(c.messages) ? c.messages : [],
    agents: Array.isArray(c.agents) ? c.agents : [],
    updatedAt: Number(c.updatedAt) || 0,
  };
  if (state.view === "team") renderTeam();
}

function memberStoreKey(root) { return "opentui.memberToken." + String(root || ""); }
function loadMemberToken(root) { try { return localStorage.getItem(memberStoreKey(root)) || ""; } catch { return ""; } }
function saveMemberToken(root, token) { try { if (token) localStorage.setItem(memberStoreKey(root), token); else localStorage.removeItem(memberStoreKey(root)); } catch {} }
function setTeamAuth(msg) {
  if (!msg || typeof msg !== "object") return;
  state.teamAuth = {
    hasMembers: !!msg.hasMembers,
    members: Array.isArray(msg.members) ? msg.members : [],
    invites: Array.isArray(msg.invites) ? msg.invites : [],
    me: msg.me || null,
  };
  if (state.teamAuth.me && state.teamAuth.me.role) {
    // token is stored only on authJoined
  }
  if (state.view === "team") renderTeam();
}

function teamAgents() {
  if (state.collab.agents.length) {
    return state.collab.agents.map(a => ({
      sessionId: a.sessionId,
      title: a.title || sessionTitle(a.sessionId),
      persona: a.persona || "",
      status: (a.status === "working" || state.busy.has(a.sessionId)) ? "working" : "idle",
      avatar: state.sessions.find(s => s.id === a.sessionId)?.config?.avatar || "",
      agent: a.agent || state.sessions.find(s => s.id === a.sessionId)?.agent,
      agentLabel: a.agentLabel || agentLabel(a.agent || state.sessions.find(s => s.id === a.sessionId)?.agent),
    }));
  }
  return orderedSessions().map(s => ({
    sessionId: s.id, title: s.title || "Untitled", persona: s.config?.persona || "",
    status: state.busy.has(s.id) ? "working" : "idle", avatar: s.config?.avatar || "",
    agent: s.agent, agentLabel: agentLabel(s.agent),
  }));
}

function teamName(id) {
  if (!id) return "unassigned";
  return teamAgents().find(a => a.sessionId === id)?.title || sessionTitle(id);
}

function teamAgo(ts) {
  const n = Number(ts) || 0;
  if (!n) return "";
  const s = Math.max(0, Math.round((Date.now() - n) / 1000));
  if (s < 45) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

function showTeamHint(text, kind = "info") {
  if (!els.teamHint) return;
  els.teamHint.textContent = text || "";
  els.teamHint.className = "git-hint" + (text ? "" : " hidden")
    + (kind === "error" ? " error" : kind === "ok" ? " ok" : "");
  clearTimeout(showTeamHint.timer);
  if (text) showTeamHint.timer = setTimeout(() => {
    els.teamHint.textContent = "";
    els.teamHint.classList.add("hidden");
  }, 4000);
}

function renderTeamAuth() {
  const auth = state.teamAuth || { hasMembers:false, members:[], invites:[], me:null };
  const root = state.root || "";
  const me = auth.me;
  const isOwner = !!me && me.role === "owner";
  const hasMembers = !!auth.hasMembers;
  const needsJoin = hasMembers && !me;
  const canManage = !hasMembers || isOwner; // bootstrap: first user becomes owner
  $("teamMemberCount").textContent = String((auth.members||[]).length || 0);
  $("teamAuthStatus").textContent = !root ? "Buka workspace dulu."
    : !hasMembers ? "Belum ada member. Buat invite pertama untuk jadi owner dan mulai kolaborasi."
    : me ? `Login sebagai ${me.name} (${me.role}). Hanya member yang di-invite bisa kolaborasi.`
    : "Workspace ini butuh invite token untuk kolaborasi.";
  $("teamInviteOwner").classList.toggle("hidden", !root || !canManage);
  $("teamJoinBox").classList.toggle("hidden", !root || !needsJoin);
  $("teamMembers").innerHTML = (auth.members||[]).length ? (auth.members||[]).map(m =>
    `<div class="team-agent">
      <span class="ta-main">
        <span class="ta-name">${esc(m.name||"Member")}${me && me.id===m.id ? " <em>you</em>" : ""}</span>
        <span class="ta-status"><span class="team-dot${m.online ? " working" : ""}"></span>${esc(m.role||"member")}${m.online ? " · online" : ""}</span>
      </span>
      ${isOwner && m.role !== "owner" ? `<button type="button" class="tl-unlock" data-auth-act="remove-member" data-member-id="${esc(m.id)}">Remove</button>` : ""}
    </div>`).join("") : '<p class="team-empty">Belum ada member.</p>';
  const invites = auth.invites || [];
  $("teamInvites").innerHTML = invites.length ? invites.map(inv =>
    `<div class="team-task">
      <div class="team-task-head"><span class="tt-status ${inv.usedBy ? "done":"todo"}">${inv.usedBy ? "used":"pending"}</span><span class="tt-title">${esc(inv.name||"Invite")}</span></div>
      <span class="tt-owner">${esc(inv.tokenPreview||"")}</span>
      <div class="tt-actions">${!inv.usedBy ? `<button type="button" data-auth-act="revoke-invite" data-invite-id="${esc(inv.id)}">Revoke</button>`:""}</div>
    </div>`).join("") : "";
}

function renderTeam() {
  if (!els.teamPanel) return;
  renderTeamAuth();
  const agents = teamAgents();
  const { tasks, notes, locks } = state.collab;
  const messages = state.collab.messages;
  const working = agents.filter(a => a.status === "working").length;
  const open = tasks.filter(t => t.status !== "done").length;
  const queued = messages.filter(m => m.status === "queued").length;
  els.teamAgentCount.textContent = `${agents.length}`;
  els.teamTaskCount.textContent = `${open} open`;
  els.teamNoteCount.textContent = `${notes.length}`;
  els.teamLockCount.textContent = `${locks.length}`;
  if (els.teamMessageCount) els.teamMessageCount.textContent = queued ? `${queued} queued` : `${messages.length}`;
  els.teamBadge.textContent = String(open);
  els.teamBadge.classList.toggle("hidden", open === 0);
  els.teamBadge.title = `${working} working · ${open} open`;

  els.teamRoster.innerHTML = agents.length ? agents.map(a => {
    const self = a.sessionId === state.activeId;
    const live = a.status === "working";
    const avatar = a.avatar || agentInitials({ title: a.title, config: { persona: a.persona } });
    const hue = agentHue({ id: a.sessionId, title: a.title });
    const av = isImageAvatar(avatar)
      ? `<span class="ta-avatar avatar-img" style="--hue:${hue}"><img src="${esc(avatar)}" alt="avatar"></span>`
      : `<span class="ta-avatar${a.avatar ? " emoji" : ""}" style="--hue:${hue}">${esc(avatar)}</span>`;
    return `<button type="button" class="team-agent${self ? " active" : ""}" data-session="${esc(a.sessionId)}"
        title="${esc(a.title)} — ${live ? "working" : "idle"}">
      ${av}
      <span class="ta-main">
        <span class="ta-name">${esc(a.title || "Untitled")}${self ? ' <em>you</em>' : ""}</span>
        <span class="ta-status${live ? " live" : ""}"><span class="team-dot${live ? " working" : ""}"></span>${live ? "working" : "idle"}${a.persona ? ` · ${esc(a.persona)}` : ""}${a.agentLabel || a.agent ? ` · ${esc(a.agentLabel || a.agent)}` : ""}</span>
      </span>
    </button>`;
  }).join("") : '<p class="team-empty">No sessions yet. New sessions appear here as agents.</p>';

  els.teamTasks.innerHTML = tasks.length ? tasks.map(t => {
    const mine = !!t.owner && t.owner === state.activeId;
    const unowned = !t.owner;
    const canClaim = t.status !== "done" && unowned;
    const canFinish = t.status !== "done" && (unowned || mine);
    const canDelete = unowned || mine;
    return `<div class="team-task${t.status === "done" ? " done" : ""}" data-id="${esc(t.id)}">
      <div class="team-task-head">
        <span class="tt-status ${esc(t.status)}">${esc(t.status)}</span>
        <span class="tt-title">${esc(t.title)}</span>
      </div>
      <span class="tt-owner">${t.owner ? esc(teamName(t.owner)) : "unassigned"}</span>
      <div class="tt-actions">
        ${canClaim ? `<button type="button" data-act="claim" data-id="${esc(t.id)}">Claim</button>` : ""}
        ${canFinish ? `<button type="button" data-act="done" data-id="${esc(t.id)}">Done</button>` : ""}
        ${canDelete ? `<button type="button" class="danger" data-act="delete" data-id="${esc(t.id)}">Delete</button>` : ""}
      </div>
    </div>`;
  }).join("") : '<p class="team-empty">The board is clear. Add the first task above.</p>';

  const recentNotes = notes.slice(-30).reverse();
  els.teamNotes.innerHTML = recentNotes.length ? recentNotes.map(n =>
    `<div class="team-note">
      <div class="tn-head">
        <span class="tn-kind ${esc(n.kind)}">${esc(n.kind)}</span>
        <span class="tn-author">${esc(n.sessionTitle || teamName(n.sessionId))}</span>
        <span class="tn-time">${esc(teamAgo(n.createdAt))}</span>
      </div>
      <p class="tn-text">${esc(n.text)}</p>
    </div>`).join("") : '<p class="team-empty">No shared notes yet. Findings and handoffs appear here.</p>';

  els.teamLocks.innerHTML = locks.length ? locks.map(l => {
    const own = l.sessionId === state.activeId;
    return `<div class="team-lock${own ? " own" : ""}">
      <button type="button" class="tl-path" data-act="open" data-path="${esc(l.path)}"
              title="Open ${esc(l.path)}">${esc(l.path)}</button>
      <span class="tl-owner">${esc(l.sessionTitle || teamName(l.sessionId))}</span>
      ${own ? `<button type="button" class="tl-unlock" data-act="unlock" data-path="${esc(l.path)}" title="Release claim">Release</button>` : ""}
    </div>`;
  }).join("") : '<p class="team-empty">No files claimed. Claim the open file before editing it.</p>';

  const claimedByOther = !!state.openFile && locks.some(l => l.path === state.openFile && l.sessionId !== state.activeId);
  els.teamClaimFile.disabled = !state.activeId || !state.openFile || claimedByOther;
  els.teamClaimFile.title = !state.activeId ? "Select a session first"
    : !state.openFile ? "Open a file to claim it"
      : claimedByOther ? "This file is already claimed by another agent"
        : `Claim ${state.openFile}`;

  const others = agents.filter(a => a.sessionId !== state.activeId);
  if (els.teamMessageTo) {
    const previous = els.teamMessageTo.value;
    els.teamMessageTo.innerHTML = others.length
      ? others.map(a => `<option value="${esc(a.sessionId)}">${esc(a.title || "Untitled")}${a.status === "working" ? " · working" : ""}</option>`).join("")
      : '<option value="">No other agents</option>';
    els.teamMessageTo.value = others.some(a => a.sessionId === previous) ? previous : (others[0]?.sessionId || "");
    els.teamMessageTo.disabled = !state.activeId || !others.length;
    els.teamMessageSend.disabled = els.teamMessageTo.disabled;
    els.teamMessageBroadcast.disabled = !state.activeId || !others.length;
  }
}

function onTeamClick(e) {
  const authEl = e.target.closest("[data-auth-act]");
  if (authEl) {
    const act = authEl.dataset.authAct;
    if (act === "revoke-invite") post({ type: "revokeInvite", inviteId: authEl.dataset.inviteId || "" });
    if (act === "remove-member") post({ type: "removeMember", memberId: authEl.dataset.memberId || "" });
    return;
  }
  const el = e.target.closest("[data-act], [data-session]");
  if (!el) return;
  if (el.dataset.session) {
    if (el.dataset.session !== state.activeId) { state.activeId = el.dataset.session; renderAll(); }
    return;
  }
  const act = el.dataset.act;
  const id = el.dataset.id || "";
  const rel = el.dataset.path || "";
  if (act === "open") { openPreview(rel); return; }
  if (!state.activeId) { showTeamHint("Select a session first.", "error"); return; }
  if (act === "claim") post({ type: "claimTask", sessionId: state.activeId, id });
  else if (act === "done") post({ type: "completeTask", sessionId: state.activeId, id });
  else if (act === "delete") post({ type: "deleteTask", sessionId: state.activeId, id });
  else if (act === "unlock") post({ type: "unlockFile", sessionId: state.activeId, path: rel });
}

/** Drag a tab sideways to reorder, or drag it out of the tab bar to detach. */
function enableTabDrag(tab, sessionId) {
  let drag = null;
  const clearMarks = () => {
    els.tabs.querySelectorAll(".tab").forEach(n =>
      n.classList.remove("drop-before", "drop-after", "dragging", "detach-armed"));
  };
  const end = () => {
    if (!drag) return;
    const { moved, detach } = drag;
    drag = null;
    clearMarks();
    els.detachHint.classList.add("hidden");
    if (!moved) return;
    if (detach) detachSession(sessionId);
  };
  tab.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.classList.contains("tab-close")) return;
    drag = { pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, moved: false, detach: false, target: null, after: false };
    try { tab.setPointerCapture?.(e.pointerId); } catch { /* synthetic pointer */ }
  });
  tab.addEventListener("pointermove", (e) => {
    if (!drag) return;
    const dist = Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0);
    if (!drag.moved && dist < 6) return;
    if (!drag.moved) { drag.moved = true; tab.classList.add("dragging"); }
    const bar = els.tabs.getBoundingClientRect();
    // Dragging the tab down into the chat area (or outside the window) detaches
    // it into its own window; horizontal movement reorders instead.
    const detach = e.clientY > bar.bottom + 24 || e.clientX < -12 || e.clientX > window.innerWidth + 12;
    drag.detach = detach;
    tab.classList.toggle("detach-armed", detach);
    els.detachHint.classList.toggle("hidden", !detach);
    if (detach) {
      els.tabs.querySelectorAll(".tab").forEach(n => n.classList.remove("drop-before", "drop-after"));
      drag.target = null;
      return;
    }
    const hit = [...els.tabs.querySelectorAll(".tab")].find(n => {
      const r = n.getBoundingClientRect();
      return n !== tab && e.clientX >= r.left && e.clientX <= r.right;
    });
    els.tabs.querySelectorAll(".tab").forEach(n => n.classList.remove("drop-before", "drop-after"));
    drag.target = hit?.dataset.sessionId ?? null;
    if (hit) {
      const r = hit.getBoundingClientRect();
      drag.after = e.clientX > r.left + r.width / 2;
      hit.classList.add(drag.after ? "drop-after" : "drop-before");
    }
  });
  tab.addEventListener("pointerup", () => {
    if (!drag) return;
    const { moved, detach, target, after } = drag;
    end();
    if (!moved) return;
    // The click that follows a drag must not switch sessions.
    tab.dataset.dragged = "1";
    setTimeout(() => { delete tab.dataset.dragged; }, 0);
    if (detach) return;                      // handled inside end()
    if (target) reorderSession(sessionId, target, after);
  });
  tab.addEventListener("pointercancel", end);
  tab.addEventListener("lostpointercapture", end);
}

/* ── Recent projects menu (~/.opentui cache) ───────────── */
const recentMenuOpen = () => !els.recentMenu.classList.contains("hidden");

function renderRecentMenu() {
  const menu = els.recentMenu;
  menu.innerHTML = "";
  const head = document.createElement("div");
  head.className = "recent-head";
  head.innerHTML = `<span>Recent projects</span>` +
    `<span class="recent-count">${state.recent.length ? state.recent.length + (state.recent.length === 1 ? " project" : " projects") : ""}</span>`;
  menu.appendChild(head);

  const list = document.createElement("div");
  list.className = "recent-list";
  if (!state.recent.length) {
    const empty = document.createElement("p");
    empty.className = "recent-empty";
    empty.textContent = "No recent projects yet. Open a folder and it will be remembered here.";
    list.appendChild(empty);
  }
  for (const dir of state.recent) {
    const row = document.createElement("div");
    row.className = "recent-item" + (state.root === dir ? " current" : "");
    row.setAttribute("role", "menuitem");
    row.tabIndex = -1;
    row.title = dir;
    const name = rootName(dir) || dir;
    row.innerHTML =
      `<span class="ri-icon">${folderIcon(false)}</span>` +
      `<span class="ri-name">${esc(name)}<span class="ri-path">${esc(dir)}</span></span>` +
      `<button class="ri-remove" title="Remove from recent list" aria-label="Remove ${esc(name)} from the recent list">✕</button>`;
    row.onclick = () => { closeRecentMenu(); post({ type: "openWorkspace", dir }); };
    row.onkeydown = (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); row.click(); } };
    row.querySelector(".ri-remove").onclick = (e) => {
      e.stopPropagation();
      state.recent = state.recent.filter(d => d !== dir);
      renderRecentMenu();
      post({ type: "removeRecentProject", dir });
    };
    list.appendChild(row);
  }
  menu.appendChild(list);

  const foot = document.createElement("div");
  foot.className = "recent-foot";
  const browse = document.createElement("button");
  browse.className = "recent-action";
  browse.textContent = "Open folder…";
  browse.title = "Browse for a project folder";
  browse.onclick = () => { closeRecentMenu(); void pickWorkspace(); };
  foot.appendChild(browse);
  if (state.recent.length) {
    const clear = document.createElement("button");
    clear.className = "recent-action danger";
    clear.textContent = "Clear list";
    clear.title = "Forget every recent project";
    clear.onclick = () => {
      state.recent = [];
      renderRecentMenu();
      post({ type: "clearRecentProjects" });
    };
    foot.appendChild(clear);
  }
  menu.appendChild(foot);
}

function openRecentMenu() {
  renderRecentMenu();
  els.recentMenu.classList.remove("hidden");
  els.openWsBtn.setAttribute("aria-expanded", "true");
  const first = els.recentMenu.querySelector(".recent-item") ?? els.recentMenu.querySelector(".recent-action");
  first?.focus();
}
function closeRecentMenu() {
  els.recentMenu.classList.add("hidden");
  els.openWsBtn.setAttribute("aria-expanded", "false");
}

/* Open project: native picker on desktop, prompt in a plain browser. */
async function pickWorkspace() {
  if (window.openNative?.pickFolder) {
    const dir = await window.openNative.pickFolder();
    if (dir) post({ type: "openWorkspace", dir });
  } else {
    const dir = prompt("Project directory to open as workspace:", state.root || "");
    if (dir) post({ type: "openWorkspace", dir });
  }
}

/* ── Explorer tree (folders collapsible) ──────────────────── */
/** Builds a nested view model from the flat rel-path list. */
function buildTree(files) {
  const root = { children: new Map() };
  for (const f of files) {
    const parts = f.rel.replace(/\/$/, "").split("/");
    let node = root;
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i];
      const isDir = f.dir || i < parts.length - 1;
      if (!node.children.has(name)) {
        node.children.set(name, { name, dir: isDir, size: f.size, path: parts.slice(0, i + 1).join("/") + (isDir ? "/" : ""), children: new Map() });
      }
      node = node.children.get(name);
    }
  }
  return root;
}
function renderTree() {
  els.tree.innerHTML = "";
  els.fileCount.textContent = state.files.filter(f => !f.dir).length + " files";
  els.ctxInfo.textContent = `Shared context: ${state.context.length} files`;

  if (!state.root) {
    els.tree.innerHTML = '<p class="tree-empty">No folder open.<br>Use the workspace button above.</p>';
    return;
  }

  const query = state.filter.trim().toLowerCase();
  const matches = (node) => !query || node.name.toLowerCase().includes(query)
    || node.path.toLowerCase().includes(query)
    || [...node.children.values()].some(matches);

  const tree = buildTree(state.files);
  const frag = document.createDocumentFragment();
  const walk = (node, depth) => {
    const entries = [...node.children.values()].sort((a, b) =>
      (a.dir === b.dir) ? a.name.localeCompare(b.name) : (a.dir ? -1 : 1));
    for (const e of entries) {
      if (!matches(e)) continue;
      const isOpen = e.dir && (query ? true : !state.collapsed.has(e.path));
      const row = document.createElement("button");
      row.className = "tree-node " + (e.dir ? "dir" : "file")
        + (isOpen ? " open" : "") + (!e.dir && e.path === state.openFile ? " active" : "");
      row.style.paddingLeft = (4 + depth * 10) + "px";
      row.setAttribute("role", "treeitem");
      if (e.dir) row.setAttribute("aria-expanded", String(isOpen));
      row.title = e.path + (!e.dir && e.size ? " · " + fmtSize(e.size) : "");
      row.innerHTML =
        `<span class="tw">${e.dir ? CHEVRON_SVG : ""}</span>` +
        `<span class="ico">${e.dir ? folderIcon(isOpen) : fileIcon(e.name)}</span>` +
        `<span class="name">${esc(e.name)}</span>` +
        (!e.dir && e.size ? `<span class="fsize">${fmtSize(e.size)}</span>` : "");
      row.onclick = () => {
        state.selectedRel = e.path;
        if (e.dir) {
          if (query) { state.filter = ""; els.treeFilter.value = ""; }
          if (state.collapsed.has(e.path)) state.collapsed.delete(e.path);
          else state.collapsed.add(e.path);
          renderTree();
        } else {
          openPreview(e.path);
        }
      };
      row.oncontextmenu = (ev) => { state.selectedRel = e.path; openExplorerMenu(ev, e); };
      frag.appendChild(row);
      if (e.dir && isOpen) walk(e, depth + 1);
    }
  };
  walk(tree, 0);
  if (!frag.childNodes.length) {
    els.tree.innerHTML = `<p class="tree-empty">${query ? "No matching files." : "Folder is empty."}</p>`;
    return;
  }
  els.tree.appendChild(frag);
}

/* ── Workspace text search ───────────────────────────────── */
let searchTimer = null;

function resetSearchState() {
  clearTimeout(searchTimer);
  state.search.gen++;
  state.search.query = "";
  state.search.results = [];
  state.search.total = 0;
  state.search.truncated = false;
  state.search.pending = false;
  state.search.error = "";
  if (els.searchInput) els.searchInput.value = "";
  renderSearch();
}

/** Debounced host query; bumping the generation invalidates in-flight results. */
function queueSearch(delay = 220) {
  clearTimeout(searchTimer);
  state.search.gen++;
  state.search.query = els.searchInput.value;
  state.search.results = [];
  state.search.total = 0;
  state.search.truncated = false;
  state.search.error = "";
  if (!state.search.query.trim() || !state.root) {
    state.search.pending = false;
    renderSearch();
    return;
  }
  state.search.pending = true;
  renderSearch();
  searchTimer = setTimeout(runSearch, delay);
}

function runSearch() {
  if (!state.root || !state.search.query.trim()) return;
  state.search.pending = true;
  post({
    type: "search",
    id: state.search.gen,
    query: state.search.query,
    caseSensitive: state.search.caseSensitive,
    wholeWord: state.search.wholeWord,
    regex: state.search.regex,
  });
  renderSearch();
}

function searchSnippetHtml(match) {
  const text = String(match.text ?? "");
  const start = Math.min(text.length, Math.max(0, (Number(match.column) || 1) - 1));
  const end = Math.min(text.length, start + Math.max(0, Number(match.length) || 0));
  const hit = esc(text.slice(start, end));
  return esc(text.slice(0, start)) + (hit ? `<mark>${hit}</mark>` : "") + esc(text.slice(end));
}

function openSearchHit(rel, match) {
  if (!match) { openPreview(rel); return; }
  openPreview(rel, { line: match.line, column: match.column, length: match.length });
}

function renderSearch() {
  const s = state.search;
  let summary;
  if (!state.root) summary = "Open a folder to search.";
  else if (s.error) summary = s.error;
  else if (!s.query.trim()) summary = "Type to search across the workspace.";
  else if (s.pending) summary = "Searching…";
  else if (!s.total) summary = "No results.";
  else {
    const n = s.results.length;
    summary = `${s.total} result${s.total === 1 ? "" : "s"} in ${n} file${n === 1 ? "" : "s"}`
      + (s.truncated ? " · first 500 shown" : "");
  }
  els.searchSummary.textContent = summary;
  els.searchSummary.classList.toggle("error", !!(state.root && s.error));

  els.searchResults.innerHTML = "";
  if (!state.root || !s.query.trim() || s.error || s.pending) {
    if (!state.root) {
      els.searchResults.innerHTML = '<p class="search-empty">No folder open.<br>Use the workspace button above.</p>';
    } else if (s.error) {
      els.searchResults.innerHTML = '<p class="search-empty">Check the pattern and try again.</p>';
    }
    return;
  }
  if (!s.results.length) {
    els.searchResults.innerHTML = '<p class="search-empty">No matches found.</p>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const file of s.results) {
    const rel = String(file.rel ?? "");
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    const fileRow = document.createElement("button");
    fileRow.type = "button";
    fileRow.className = "search-file";
    fileRow.title = rel;
    fileRow.innerHTML =
      `<span class="ico">${fileIcon(baseName(rel))}</span>` +
      `<span class="search-file-name">${esc(baseName(rel))}</span>` +
      (dir ? `<span class="search-file-dir">${esc(dir)}</span>` : "") +
      `<span class="search-file-count">${file.matches.length}</span>`;
    fileRow.onclick = () => openSearchHit(rel, file.matches[0]);
    frag.appendChild(fileRow);

    for (const match of file.matches) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "search-hit";
      row.title = `${rel}:${match.line}`;
      row.innerHTML = `<span class="sl">${match.line}</span>` +
        `<span class="st">${searchSnippetHtml(match)}</span>`;
      row.onclick = () => openSearchHit(rel, match);
      frag.appendChild(row);
    }
  }
  els.searchResults.appendChild(frag);
}

/* ── Explorer context menu + chat references ─────────────── */
/** Normalizes a tree entry to a safe workspace path, or "" when it is unknown. */
function refPath(path, kind) {
  const base = String(path || "").replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (!base || base.startsWith("/") || /^[A-Za-z]:/.test(base) || base.split("/").includes("..")
    || /[\u0000-\u001f\u007f]/.test(base)) return "";
  const rel = kind === "folder" ? base + "/" : base;
  return state.files.some(f => f.rel === rel && f.dir === (kind === "folder")) ? rel : "";
}

function addComposerRef(path, kind) {
  const rel = refPath(path, kind);
  if (!rel) return;
  if (!state.composerRefs.some(r => r.path === rel && r.kind === kind)) {
    state.composerRefs.push({ path: rel, kind });
  }
  renderComposerRefs();
  els.input.focus();
}

function renderComposerRefs() {
  const box = els.composerRefs;
  box.innerHTML = "";
  box.classList.toggle("hidden", !state.composerRefs.length);
  state.composerRefs.forEach((r, i) => {
    const chip = document.createElement("span");
    const code = r.kind === "code";
    const label = code ? codeRefLabel(r) : r.path;
    chip.className = "ref-chip " + r.kind;
    chip.title = code ? `${label}${r.symbol ? " — " + r.symbol : ""}`
      : r.kind === "dom" && r.label ? `${r.path} — "${r.label}"` : r.path;
    const icon = document.createElement("span");
    icon.className = "ref-ico";
    icon.innerHTML = r.kind === "dom" ? domIcon()
      : r.kind === "folder" ? folderIcon(true)
        : code ? codeIcon() : fileIcon(baseName(r.path));
    const name = document.createElement("span");
    name.className = "ref-name";
    name.textContent = label;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "ref-x";
    remove.textContent = "×";
    remove.title = "Remove reference";
    remove.setAttribute("aria-label", `Remove ${label}`);
    remove.onclick = (e) => {
      e.stopPropagation();
      state.composerRefs.splice(i, 1);
      renderComposerRefs();
      els.input.focus();
    };
    chip.onclick = () => {
      if (r.kind === "dom") { if (state.liveOn) highlightDomRef(r.path); return; }
      if (code) openPreview(r.path, { line: r.line, length: 0 });
      else openPreview(r.path);
    };
    chip.append(icon, name, remove);
    box.appendChild(chip);
  });
  applyCodePickHighlights();
}

function pruneComposerRefs() {
  const next = state.composerRefs.filter(r =>
    r.kind === "dom" ? !!r.path : state.files.some(f => f.rel === r.path && f.dir === (r.kind === "folder")));
  if (next.length === state.composerRefs.length) return;
  state.composerRefs = next;
  renderComposerRefs();
}

function closeCtxMenu() {
  els.ctxMenu.classList.add("hidden");
  els.ctxMenu.innerHTML = "";
}

function copyText(text) {
  if (navigator.clipboard?.writeText) { navigator.clipboard.writeText(text).catch(() => {}); return; }
  const area = document.createElement("textarea");
  area.value = text;
  area.style.cssText = "position:fixed;opacity:0;pointer-events:none";
  document.body.appendChild(area);
  area.select();
  try { document.execCommand("copy"); } catch { /* clipboard unavailable */ }
  area.remove();
}

function parentOf(rel) {
  const clean = String(rel || "").replace(/\/$/, "");
  const i = clean.lastIndexOf("/");
  return i < 0 ? "" : clean.slice(0, i);
}
function selectedFolder() {
  const sel = state.selectedRel || state.openFile || "";
  if (sel.endsWith("/")) return sel.replace(/\/$/, "");
  return parentOf(sel);
}
function newWorkspaceEntry(dir, base = selectedFolder()) {
  if (!state.root) { flashError("Open a workspace first."); return; }
  const label = dir ? "Folder path (relative to workspace):" : "File name (relative to workspace):";
  const name = window.prompt(label, base ? base + "/" : "");
  if (!name || !name.trim()) return;
  post({ type: "createWorkspaceEntry", rel: name.trim(), dir });
}
function renameWorkspaceEntry(entry) {
  if (!state.root) { flashError("Open a workspace first."); return; }
  const to = window.prompt("New path:", entry.path);
  if (!to || !to.trim() || to.trim() === entry.path) return;
  post({ type: "renameWorkspaceEntry", from: entry.path, to: to.trim() });
}
function deleteWorkspaceEntry(entry) {
  if (!state.root) { flashError("Open a workspace first."); return; }
  const what = entry.dir ? "folder" : "file";
  if (!window.confirm(`Delete ${what} "${entry.path.replace(/\/$/, "")}"?`)) return;
  post({ type: "deleteWorkspaceEntry", rel: entry.path });
}

function addCtxItem(menu, label, fn) {
  const item = document.createElement("button");
  item.type = "button";
  item.setAttribute("role", "menuitem");
  item.textContent = label;
  item.onclick = () => { closeCtxMenu(); fn(); };
  menu.appendChild(item);
}
function placeCtxMenu(x, y) {
  const menu = els.ctxMenu;
  menu.classList.remove("hidden");
  menu.style.left = x + "px";
  menu.style.top = y + "px";
  const rect = menu.getBoundingClientRect();
  if (rect.right > innerWidth - 8) menu.style.left = Math.max(8, innerWidth - rect.width - 8) + "px";
  if (rect.bottom > innerHeight - 8) menu.style.top = Math.max(8, innerHeight - rect.height - 8) + "px";
  menu.querySelector("button")?.focus();
}
function sendCodeToChat(code, rel, lang) {
  const body = String(code || "").replace(/\s+$/, "");
  if (!body) return;
  const fence = lang || "";
  const source = rel ? `Dari \`${rel}\`:\n` : "";
  const snippet = `${source}\n\`\`\`${fence}\n${body}\n\`\`\`\n`;
  const input = els.input;
  const prefix = input.value.trim() ? input.value.replace(/\s+$/, "") + "\n\n" : "";
  input.value = prefix + snippet;
  autoGrow();
  input.focus();
  input.setSelectionRange(input.value.length, input.value.length);
}
function showCodeBlockMenu(x, y, code, rel, lang) {
  closeCtxMenu();
  const menu = els.ctxMenu;
  addCtxItem(menu, "Send code to chat", () => sendCodeToChat(code, rel, lang));
  addCtxItem(menu, "Copy code", () => copyText(code));
  placeCtxMenu(x, y);
}

function showCtxMenu(x, y, entry) {
  closeCtxMenu();
  const menu = els.ctxMenu;
  const addItem = (label, fn) => addCtxItem(menu, label, fn);
  if (!entry.dir) addItem("Open preview", () => openPreview(entry.path));
  if (entry.dir) {
    addItem("New file here", () => newWorkspaceEntry(false, entry.path.replace(/\/$/, "")));
    addItem("New folder here", () => newWorkspaceEntry(true, entry.path.replace(/\/$/, "")));
  }
  addItem("Rename", () => renameWorkspaceEntry(entry));
  addItem("Delete", () => deleteWorkspaceEntry(entry));
  addItem(entry.dir ? "Add folder to chat" : "Add file to chat",
    () => addComposerRef(entry.path, entry.dir ? "folder" : "file"));
  const sep = document.createElement("div");
  sep.className = "ctx-sep";
  menu.appendChild(sep);
  addItem("Copy path", () => copyText(entry.path.replace(/\/$/, "")));
  placeCtxMenu(x, y);
}

function openExplorerMenu(e, entry) {
  e.preventDefault();
  e.stopPropagation();
  showCtxMenu(e.clientX, e.clientY, entry);
}

document.addEventListener("pointerdown", (e) => {
  if (!els.ctxMenu.classList.contains("hidden") && !els.ctxMenu.contains(e.target)) closeCtxMenu();
});
document.addEventListener("keydown", (e) => {
  if (els.ctxMenu.classList.contains("hidden")) return;
  const items = [...els.ctxMenu.querySelectorAll("button")];
  const current = items.indexOf(document.activeElement);
  if (e.key === "Escape") { e.preventDefault(); closeCtxMenu(); els.tree.querySelector(".tree-node")?.focus(); }
  else if (e.key === "ArrowDown") { e.preventDefault(); items[(current + 1 + items.length) % items.length]?.focus(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); items[(current - 1 + items.length) % items.length]?.focus(); }
}, true);
window.addEventListener("blur", closeCtxMenu);
window.addEventListener("resize", closeCtxMenu);

/* ── Source control (git, one or many repos) ─────────────── */
const blankGit = (error = null) => ({
  repo: false, loaded: false, repos: [], error, selected: "",
});

function statusClass(code) {
  if (code === "U") return "added";
  if (code === "A") return "added";
  if (code === "D") return "deleted";
  if (code === "R") return "renamed";
  if (code === "C") return "copied";
  if (code === "M" || code === "T") return "modified";
  return "other";
}

function selectedRepo() {
  const g = state.git;
  return g.repos.find(r => r.id === g.selected) || g.repos[0] || null;
}

function showGitHint(text, kind = "info") {
  els.gitHint.textContent = text || "";
  els.gitHint.className = "git-hint" + (kind === "error" ? " error" : kind === "ok" ? " ok" : "");
  els.gitHint.classList.toggle("hidden", !text);
}

function updateGitButtons() {
  const repo = selectedRepo();
  const staged = repo?.staged || [];
  const dirty = repo ? (repo.unstaged || []).length + (repo.untracked || []).length
    + (repo.conflicted || []).length : 0;
  els.gitCommitBtn.disabled = !repo || staged.length === 0 || !els.gitMessage.value.trim();
  els.gitStageAllBtn.disabled = !repo || dirty === 0;
}

function syncRepoSelect(repos) {
  const show = repos.length > 1;
  els.gitRepoPick.classList.toggle("hidden", !show);
  const signature = repos.map(r => `${r.id}:${r.name}`).join("|");
  if (els.gitRepoSelect.dataset.sig !== signature) {
    els.gitRepoSelect.innerHTML = repos
      .map(r => `<option value="${esc(r.id)}">${esc(r.id || r.name)}</option>`)
      .join("");
    els.gitRepoSelect.dataset.sig = signature;
  }
  els.gitRepoSelect.value = state.git.selected;
}

function gitFileRow(f, staged, conflict, repoId) {
  const row = document.createElement("div");
  row.className = "git-file";
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.title = f.rel + (f.origPath ? ` (from ${f.origPath})` : "");
  const status = document.createElement("span");
  status.className = "git-status s-" + (conflict ? "deleted" : statusClass(f.status));
  status.textContent = f.status === "U" && !staged ? "U" : f.status;
  const name = document.createElement("span");
  name.className = "git-name";
  const base = document.createElement("span");
  base.className = "gn-base";
  base.textContent = baseName(f.rel);
  const dir = document.createElement("span");
  dir.className = "gn-dir";
  dir.textContent = f.rel.includes("/") ? f.rel.slice(0, f.rel.lastIndexOf("/") + 1) : "";
  name.append(base, dir);
  const act = document.createElement("button");
  act.className = "git-mini";
  act.textContent = staged ? "−" : "+";
  act.title = staged ? "Unstage" : "Stage";
  act.setAttribute("aria-label", act.title);
  act.onclick = (e) => {
    e.stopPropagation();
    const paths = staged && f.origPath ? [f.rel, f.origPath] : [f.rel];
    post({ type: staged ? "gitUnstage" : "gitStage", repo: repoId, paths });
    showGitHint(staged ? "Unstaging…" : "Staging…");
  };
  row.append(status, name, act);
  row.onclick = (e) => {
    if (e.target.closest(".git-mini")) return;
    openGitDiff(repoId, f.rel, staged, f.status === "U" && !staged);
  };
  row.onkeydown = (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    row.click();
  };
  return row;
}

function gitGroup(title, files, staged, allAction, conflict, repoId) {
  if (!files.length) return null;
  const sec = document.createElement("section");
  sec.className = "git-group";
  const head = document.createElement("div");
  head.className = "git-group-head";
  const label = document.createElement("span");
  label.className = "git-group-title";
  label.textContent = title;
  const count = document.createElement("span");
  count.className = "git-group-count";
  count.textContent = String(files.length);
  head.append(label, count);
  if (allAction) {
    const all = document.createElement("button");
    all.className = "git-group-action";
    all.textContent = staged ? "Unstage All" : "Stage All";
    all.onclick = () => {
      post({ type: staged ? "gitUnstage" : "gitStage", repo: repoId, all: true });
      showGitHint(staged ? "Unstaging all…" : "Staging all…");
    };
    head.appendChild(all);
  }
  sec.appendChild(head);
  for (const f of files) sec.appendChild(gitFileRow(f, staged, conflict, repoId));
  return sec;
}

function renderRepoSection(repo) {
  const multi = state.git.repos.length > 1;
  const sec = document.createElement("section");
  sec.className = "git-repo" + (repo.id === state.git.selected ? " selected" : "");

  if (multi) {
    const head = document.createElement("div");
    head.className = "git-repo-head";
    head.tabIndex = 0;
    head.setAttribute("role", "button");
    head.title = `Commit to ${repo.name}`;
    const name = document.createElement("span");
    name.className = "git-repo-name";
    name.textContent = repo.name;
    const branch = document.createElement("span");
    branch.className = "git-repo-branch";
    branch.textContent = repo.branch || "HEAD";
    const count = document.createElement("span");
    count.className = "git-repo-count";
    count.textContent = String(
      (repo.staged || []).length + (repo.unstaged || []).length
      + (repo.untracked || []).length + (repo.conflicted || []).length,
    );
    head.append(name, branch, count);
    const select = () => {
      if (repo.id === state.git.selected) return;
      state.git.selected = repo.id;
      renderGit();
      els.gitMessage.focus();
    };
    head.onclick = select;
    head.onkeydown = (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      select();
    };
    sec.appendChild(head);
  }

  const staged = repo.staged || [];
  const changed = (repo.unstaged || []).concat(repo.untracked || []);
  const conflicts = repo.conflicted || [];
  const groups = [
    gitGroup("Staged Changes", staged, true, true, false, repo.id),
    gitGroup("Merge Conflicts", conflicts, false, false, true, repo.id),
    gitGroup("Changes", changed, false, true, false, repo.id),
  ].filter(Boolean);
  if (!groups.length) {
    const p = document.createElement("p");
    p.className = "tree-empty git-repo-clean";
    p.textContent = "Working tree clean.";
    sec.appendChild(p);
  } else {
    for (const group of groups) sec.appendChild(group);
  }
  return sec;
}

function renderGit() {
  const g = state.git;
  const repos = g.repos || [];
  if (!repos.some(r => r.id === g.selected)) g.selected = repos[0]?.id ?? "";
  const repo = selectedRepo();

  els.gitBranchName.textContent = !state.root ? "—" : !g.loaded ? "…" : repo ? (repo.branch || "HEAD") : "—";
  els.gitBranchBtn.disabled = !repo;
  const tracking = repo && (repo.ahead || repo.behind);
  els.gitSync.textContent = tracking ? `↑${repo.ahead || 0} ↓${repo.behind || 0}` : "";
  els.gitSync.title = tracking ? `${repo.ahead || 0} ahead · ${repo.behind || 0} behind` : "";

  syncRepoSelect(repos);
  if (document.activeElement !== els.gitMessage) {
    els.gitMessage.value = repo ? (state.gitDrafts[repo.id] ?? "") : "";
  }
  updateGitButtons();

  els.gitChanges.innerHTML = "";
  if (!state.root) {
    els.gitChanges.innerHTML = '<p class="tree-empty">No folder open.<br>Use the workspace button above.</p>';
    return;
  }
  if (!g.loaded) {
    els.gitChanges.innerHTML = '<p class="tree-empty">Looking for repositories…</p>';
    return;
  }
  if (!g.repo) {
    const box = document.createElement("div");
    box.className = "git-empty";
    const p = document.createElement("p");
    p.className = "tree-empty";
    p.textContent = g.error
      ? `Source control unavailable: ${g.error}`
      : "No git repository found in this folder (including subfolders).";
    box.appendChild(p);
    const init = document.createElement("button");
    init.className = "btn";
    init.textContent = "Initialize Repository";
    init.onclick = () => { showGitHint("Initializing…"); post({ type: "gitInit" }); };
    box.appendChild(init);
    els.gitChanges.appendChild(box);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const r of repos) frag.appendChild(renderRepoSection(r));
  els.gitChanges.appendChild(frag);
}

function renderBranchMenu(repoId, branches) {
  const repo = selectedRepo();
  const current = repo && repo.id === repoId ? repo.branch : "";
  els.gitBranchMenu.innerHTML = "";
  if (!branches.length) {
    const empty = document.createElement("div");
    empty.className = "git-branch-empty";
    empty.textContent = "No branches yet.";
    els.gitBranchMenu.appendChild(empty);
  }
  for (const branch of branches) {
    const item = document.createElement("button");
    item.className = "git-branch-item" + (branch === current ? " current" : "");
    item.setAttribute("role", "menuitem");
    item.textContent = branch;
    item.onclick = () => {
      els.gitBranchMenu.classList.add("hidden");
      if (branch === current) return;
      showGitHint(`Checking out ${branch}…`);
      post({ type: "gitCheckout", repo: repoId, branch });
    };
    els.gitBranchMenu.appendChild(item);
  }
  els.gitBranchMenu.classList.toggle("hidden", false);
}

function openGitDiff(repoId, rel, staged, untracked) {
  state.openFile = null;
  state.openDiff = { repo: repoId, rel, staged: !!staged };
  state.mdView = "code";
  const display = repoId ? `${repoId}/${rel}` : rel;
  els.preview.classList.remove("hidden");
  els.resizePreview.classList.remove("hidden");
  els.editorTabName.textContent = baseName(rel) + (staged ? " (staged)" : "");
  els.editorTabName.title = display;
  els.editorTabIcon.innerHTML = fileIcon(rel);
  renderBreadcrumbs(display);
  els.breadcrumbs.classList.remove("hidden");
  els.truncatedNote.classList.add("hidden");
  els.mdMode.classList.add("hidden");
  els.previewMarkdown.classList.add("hidden");
  els.previewMarkdown.innerHTML = "";
  els.previewCode.classList.remove("hidden");
  els.previewCode.innerHTML = '<div class="code-line"><span class="lc">Loading diff…</span></div>';
  els.statusProject.textContent = rootName(state.root) || "";
  els.statusLang.textContent = `${repoId ? repoId + " · " : ""}${staged ? "Git diff (staged)" : "Git diff"}`;
  els.statusLines.textContent = "";
  els.statusSize.textContent = "";
  renderTree();
  syncPanelGrips();
  post({ type: "gitDiff", repo: repoId, rel, staged: !!staged, untracked: !!untracked });
}

function renderDiffView(msg) {
  const diff = String(msg.diff ?? "").replace(/\r\n?/g, "\n");
  const lines = diff ? diff.split("\n") : [];
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (!lines.length) {
    els.previewCode.innerHTML = '<div class="diff-empty">No changes to show.</div>';
    els.statusLines.textContent = "";
    return;
  }
  const html = lines.map((line) => {
    let cls = "context";
    if (/^(diff --git|index |new file|deleted file|similarity|rename |old mode|new mode|Binary)/.test(line)) cls = "meta";
    else if (line.startsWith("+++") || line.startsWith("---")) cls = "file";
    else if (line.startsWith("@@")) cls = "hunk";
    else if (line.startsWith("+")) cls = "add";
    else if (line.startsWith("-")) cls = "del";
    return `<div class="diff-line ${cls}"><span class="dl-text">${line ? esc(line) : "&nbsp;"}</span></div>`;
  }).join("");
  els.previewCode.innerHTML = html;
  els.statusLines.textContent = `${lines.length} ${lines.length === 1 ? "line" : "lines"}`;
  els.editorBody.scrollTop = 0;
}

function updateView() {
  const gitView = state.view === "git";
  const officeView = state.view === "office";
  const searchView = state.view === "search";
  const dbView = state.view === "db";
  const teamView = state.view === "team";
  const integrationsView = state.view === "integrations";
  const explorerView = !gitView && !officeView && !searchView && !dbView && !teamView && !integrationsView;
  const collapsed = els.sidebar.classList.contains("collapsed");
  els.sideTitle.textContent = searchView ? "Search"
    : officeView ? "Virtual Office" : gitView ? "Source Control"
      : dbView ? "Databases" : teamView ? "Team"
      : integrationsView ? "Integrations" : "Explorer";
  els.explorerPanel.classList.toggle("hidden", !explorerView);
  els.searchPanel.classList.toggle("hidden", !searchView);
  els.gitPanel.classList.toggle("hidden", !gitView);
  els.dbPanel.classList.toggle("hidden", !dbView);
  els.teamPanel.classList.toggle("hidden", !teamView);
  els.officePanel.classList.toggle("hidden", !officeView);
  els.integrationsPanel.classList.toggle("hidden", !integrationsView);
  els.sideFoot.classList.toggle("hidden", !explorerView);
  $("collapseTree").classList.toggle("hidden", !explorerView);
  $("refreshTree").classList.toggle("hidden", officeView || dbView || teamView || integrationsView);
  $("abExplorer").classList.toggle("active", explorerView && !collapsed);
  $("abSearch").classList.toggle("active", searchView && !collapsed);
  $("abGit").classList.toggle("active", gitView && !collapsed);
  $("abDb").classList.toggle("active", dbView && !collapsed);
  $("abTeam").classList.toggle("active", teamView && !collapsed);
  $("abOffice").classList.toggle("active", officeView && !collapsed);
  $("abIntegrations").classList.toggle("active", integrationsView && !collapsed);
  if (gitView) renderGit();
  if (dbView) renderDb();
  if (teamView) renderTeam();
  if (officeView) renderOffice();
  if (integrationsView) renderIntegrations();
}

function setView(view, { toggle = false } = {}) {
  if (state.view === view && toggle) { toggleSidebar(); return; }
  state.view = view;
  els.sidebar.classList.remove("collapsed");
  updateView();
  if (view === "git") post({ type: "gitRefresh" });
  if (view === "db") post({ type: "dbList" });
  if (view === "team") post({ type: "getCollab" });
}

function commitGit() {
  const repo = selectedRepo();
  if (!repo) return;
  const message = els.gitMessage.value.trim();
  if (!message) { els.gitMessage.focus(); return; }
  showGitHint(`Committing ${repo.name}…`);
  post({ type: "gitCommit", repo: repo.id, message });
}

/* ── Preview (VS Code-style editor) ──────────────────────── */
function openPreview(rel, reveal) {
  if (state.liveOn) closeLive();
  hideDbWorkbench();
  state.openFile = rel;
  state.selectedRel = rel;
  state.editingFile = false;
  state.editorDirty = false;
  state.previewTruncated = false;
  els.fileEditor.classList.add("hidden");
  markDirty(false);
  state.openDiff = null;
  state.pendingReveal = reveal
    ? { rel, line: reveal.line, column: reveal.column, length: reveal.length }
    : null;
  state.mdView = reveal && langOf(rel).id === "markdown" ? "code" : "preview";
  state.previewText = "";
  els.preview.classList.remove("hidden");
  els.resizePreview.classList.remove("hidden");
  els.editorTabName.textContent = baseName(rel);
  els.editorTabName.title = rel;
  els.editorTabIcon.innerHTML = fileIcon(rel);
  renderBreadcrumbs(rel);
  els.breadcrumbs.classList.remove("hidden");
  els.truncatedNote.classList.add("hidden");
  els.previewMarkdown.classList.add("hidden");
  els.previewMarkdown.innerHTML = "";
  els.previewCode.classList.remove("hidden");
  els.previewCode.innerHTML = '<div class="code-line"><span class="ln">1</span><span class="lc">Loading…</span></div>';
  els.statusProject.textContent = rootName(state.root) || "";
  els.statusLang.textContent = langOf(rel).label;
  els.statusLines.textContent = "";
  els.statusSize.textContent = "";
  renderTree();
  syncPanelGrips();
  syncEditorVisibility();
  post({ type: "readFile", rel });
}
function closePreview() {
  state.openFile = null;
  state.openDiff = null;
  els.preview.classList.add("hidden");
  els.resizePreview.classList.add("hidden");
  resetEditor();
  syncPanelGrips();
  renderTree();
}

/* ── Live browser preview (static / dev-server proxy + element picker) ── */
const domIcon = () =>
  '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M2.7 1.6 13.4 6.9l-4.4 1.3-1.4 4.4z"/></svg>';

function storedLiveUrl() {
  try { return localStorage.getItem("opentui-live:" + (state.root || "")) || ""; } catch { return ""; }
}

function defaultLiveUrl() {
  return state.files.some(f => f.rel === "index.html") ? "/workspace/preview/" : "";
}

/** Local dev servers are routed through the host proxy so the preview iframe
 *  stays same-origin and the element picker can be injected automatically. */
function proxiedUrl(url) {
  const m = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^#]*)?$/i.exec(String(url || "").trim());
  if (!m) return String(url || "").trim();
  const port = Number((m[2] || ":80").slice(1)) || 80;
  return `/workspace/proxy/${port}${m[3] || "/"}`;
}

function openLive(url) {
  if (!state.root) { flashError("Open a workspace first."); return; }
  hideDbWorkbench();
  setCodeInspect(false);
  state.liveReturnFile = state.openFile;
  state.openFile = null;
  state.openDiff = null;
  state.liveOn = true;
  els.preview.classList.remove("hidden");
  els.resizePreview.classList.remove("hidden");
  els.editorTabName.textContent = "Live Preview";
  els.editorTabName.title = "Live browser preview";
  els.editorTabIcon.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round">' +
    '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.9 5.7 3.9 9S14.5 18.4 12 21c-2.5-2.6-3.9-5.7-3.9-9S9.5 5.6 12 3z"/></svg>';
  els.breadcrumbs.classList.add("hidden");
  els.liveBar.classList.remove("hidden");
  els.previewCode.classList.add("hidden");
  els.previewMarkdown.classList.add("hidden");
  els.mdMode.classList.add("hidden");
  els.truncatedNote.classList.add("hidden");
  els.editorBody.classList.add("live");
  els.liveBtn.classList.add("active");
  els.liveBtn.setAttribute("aria-pressed", "true");
  els.statusProject.textContent = rootName(state.root) || "";
  els.statusLang.textContent = "Live";
  els.statusLines.textContent = "";
  els.statusSize.textContent = "";
  renderTree();
  syncPanelGrips();
  syncCodeInspectButton();
  navigateLive(url ?? (storedLiveUrl() || defaultLiveUrl()));
}

function navigateLive(url) {
  const clean = String(url || "").trim();
  state.liveUrl = clean;
  try { localStorage.setItem("opentui-live:" + (state.root || ""), clean); } catch { /* private mode */ }
  els.liveUrl.value = clean;
  if (!clean) {
    els.liveFrame.classList.add("hidden");
    els.liveFrame.removeAttribute("src");
    els.liveEmpty.classList.remove("hidden");
    return;
  }
  els.liveEmpty.classList.add("hidden");
  els.liveFrame.classList.remove("hidden");
  els.liveFrame.src = clean.startsWith("/") ? clean : proxiedUrl(/^https?:\/\//i.test(clean) ? clean : "http://" + clean);
}

function setLiveInspect(on) {
  state.liveInspect = !!on;
  els.liveInspect.classList.toggle("active", state.liveInspect);
  els.liveInspect.setAttribute("aria-pressed", String(state.liveInspect));
  try { els.liveFrame.contentWindow?.postMessage({ source: "opentui-live", type: "setInspect", on: state.liveInspect }, "*"); } catch { /* not loaded */ }
}

function closeLive() {
  state.liveOn = false;
  state.liveInspect = false;
  els.editorBody.classList.remove("live");
  els.liveBar.classList.add("hidden");
  els.liveFrame.classList.add("hidden");
  els.liveFrame.removeAttribute("src");
  els.liveEmpty.classList.add("hidden");
  els.breadcrumbs.classList.remove("hidden");
  els.liveBtn.classList.remove("active");
  els.liveBtn.setAttribute("aria-pressed", "false");
  syncCodeInspectButton();
}

const codeIcon = () =>
  '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M6.2 3.5 2.4 8l3.8 4.5 1.1-.9L4.5 8l2.8-3.6zM9.8 3.5 8.7 4.4 11.5 8l-2.8 3.6 1.1.9L13.6 8z"/></svg>';

const CODE_SYMBOL_PATTERNS = [
  [/^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+|final\s+|public\s+|private\s+|protected\s+|static\s+)*(?:class|interface|enum|record|struct|trait|object)\s+([A-Za-z_$][\w$]*)/, "class"],
  [/^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, "function"],
  [/^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/, "function"],
  [/^\s*(?:public\s+|private\s+|protected\s+|internal\s+|static\s+|async\s+|override\s+|get\s+|set\s+)*([A-Za-z_$][\w$]*)\s*\([^;{}]*\)\s*(?::\s*[^{}]+)?\s*\{/, "method"],
  [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, "function"],
  [/^\s*(?:export\s+)?(?:type|interface)\s+([A-Za-z_$][\w$]*)/, "type"],
  [/^\s*([.#][A-Za-z_][\w-]*(?:[^{};]*))\s*\{/, "selector"],
];
const CODE_CONTROL_NAMES = new Set(["if", "for", "while", "switch", "catch", "try", "do", "return", "else", "with"]);

/** Best-effort nearest class/function/selector for the picked line. */
function codeSymbolAt(line) {
  const lines = String(state.previewText || "").split("\n");
  const start = Math.min(Math.max(1, Math.trunc(Number(line) || 1)), Math.max(1, lines.length)) - 1;
  for (let i = start; i >= 0 && i >= start - 400; i--) {
    const text = lines[i];
    for (const [re, kind] of CODE_SYMBOL_PATTERNS) {
      const m = re.exec(text);
      if (!m || !m[1] || CODE_CONTROL_NAMES.has(m[1])) continue;
      return kind + " `" + m[1].trim() + "`";
    }
  }
  return "";
}

function codeRefLabel(ref) {
  const line = Math.max(1, Math.trunc(Number(ref.line) || 1));
  const end = Math.max(line, Math.trunc(Number(ref.endLine) || line));
  return ref.path + ":" + line + (end > line ? "-" + end : "");
}

function applyCodePickHighlights() {
  if (!els.previewCode) return;
  els.previewCode.querySelectorAll(".code-line.code-picked")
    .forEach(el => el.classList.remove("code-picked"));
  const rel = state.openFile;
  if (!rel) return;
  const nodes = els.previewCode.querySelectorAll(".code-line");
  if (!nodes.length) return;
  for (const ref of state.composerRefs) {
    if (!ref || ref.kind !== "code" || ref.path !== rel) continue;
    const start = Math.max(1, Math.trunc(Number(ref.line) || 1));
    const end = Math.max(start, Math.trunc(Number(ref.endLine) || start));
    for (let n = start; n <= end && n <= nodes.length; n++) nodes[n - 1].classList.add("code-picked");
  }
}

function setCodeInspect(on) {
  state.codeInspect = !!on;
  if (state.codeInspect && state.openFile && state.mdView === "preview" && langOf(state.openFile).id === "markdown") {
    state.mdView = "code";
    renderPreview(state.previewText, state.openFile);
  }
  els.codeInspect?.classList.toggle("active", state.codeInspect);
  els.codeInspect?.setAttribute("aria-pressed", String(state.codeInspect));
  els.previewCode?.classList.toggle("inspecting", state.codeInspect);
}

function syncCodeInspectButton() {
  const available = !!(state.openFile && !state.liveOn && !state.db.workbench && !state.editingFile);
  els.codeInspectGroup?.classList.toggle("hidden", !available);
  if (!available && state.codeInspect) setCodeInspect(false);
}

/** Attaches one line, or extends the current range when Shift is held. */
function pickCodeLine(line, shiftKey) {
  if (!state.openFile) return;
  const rel = state.openFile;
  const targetLine = Math.max(1, Math.trunc(Number(line) || 1));
  let ref = null;
  if (shiftKey && state.codePickAnchor && state.codePickAnchor.path === rel) {
    const anchor = state.codePickAnchor.line;
    ref = [...state.composerRefs].reverse().find(r => r.kind === "code" && r.path === rel
      && (r.line === anchor || r.endLine === anchor));
    if (ref) {
      ref.line = Math.min(anchor, targetLine);
      ref.endLine = Math.max(anchor, targetLine);
    }
  }
  if (!ref) {
    ref = { path: rel, kind: "code", line: targetLine, endLine: targetLine };
    state.codePickAnchor = { path: rel, line: targetLine };
    if (state.composerRefs.some(r => r.kind === "code" && r.path === rel
      && r.line === targetLine && r.endLine === targetLine)) {
      els.input.focus();
      return;
    }
    state.composerRefs.push(ref);
  }
  ref.symbol = codeSymbolAt(ref.line);
  renderComposerRefs();
  applyCodePickHighlights();
  els.input.focus();
}

/** Adds a picked element as a DOM reference chip on the composer. */
function addDomRef(selector, label) {
  const sel = String(selector || "").trim();
  if (!sel) return;
  if (!state.composerRefs.some(r => r.kind === "dom" && r.path === sel)) {
    state.composerRefs.push(label ? { path: sel, kind: "dom", label } : { path: sel, kind: "dom" });
  }
  renderComposerRefs();
}

function highlightDomRef(selector) {
  try { els.liveFrame.contentWindow?.postMessage({ source: "opentui-live", type: "highlight", selector }, "*"); } catch { /* not loaded */ }
}

/* ── Integrated terminal (xterm.js + PTY) ───────────────── */
let termSeq = 0;

function termTab(id) { return state.terminal.tabs.find(t => t.id === id) || null; }
function activeTermTab() { return termTab(state.terminal.activeId); }
function updateTermCwd() {
  const cwd = state.terminal.cwd || state.root || "";
  els.termCwd.textContent = cwd || "—";
  els.termCwd.title = cwd || "";
}
function fitTerm(tab) {
  if (!tab || !tab.fit) return;
  try {
    tab.fit.fit();
    tab.term?.refresh(0, Math.max(0, (tab.term.rows || 1) - 1));
  } catch { /* panel is hidden or has no size yet */ }
}
function renderTermTabs() {
  els.termTabs.innerHTML = "";
  for (const tab of state.terminal.tabs) {
    const row = document.createElement("div");
    row.className = "term-tab" + (tab.id === state.terminal.activeId ? " active" : "")
      + (tab.alive ? "" : " dead");
    row.setAttribute("role", "tab");
    row.setAttribute("aria-selected", String(tab.id === state.terminal.activeId));
    row.tabIndex = 0;
    const dot = document.createElement("span");
    dot.className = "tt-dot";
    const title = document.createElement("span");
    title.className = "tt-title";
    title.textContent = tab.label;
    const close = document.createElement("button");
    close.className = "tt-close";
    close.title = "Close terminal";
    close.setAttribute("aria-label", "Close " + tab.label);
    close.textContent = "✕";
    row.append(dot, title, close);
    row.onclick = (e) => { if (!e.target.closest(".tt-close")) activateTerm(tab.id); };
    row.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activateTerm(tab.id); }
      else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); closeTermTab(tab.id); }
    };
    close.onclick = (e) => { e.stopPropagation(); closeTermTab(tab.id); };
    els.termTabs.appendChild(row);
  }
}
function createXterm(tab) {
  const host = document.createElement("div");
  host.className = "term-view hidden";
  host.dataset.id = tab.id;
  els.termHost.appendChild(host);
  const term = new Terminal({
    fontFamily: 'ui-monospace,"SF Mono",SFMono-Regular,Menlo,Consolas,"JetBrains Mono",monospace',
    fontSize: 12,
    lineHeight: 1.2,
    cursorBlink: true,
    scrollback: 5000,
    theme: {
      background: "#1e1e1e", foreground: "#d4d4d4", cursor: "#aeafad",
      selectionBackground: "#264f78", black: "#000000", red: "#f48771",
      green: "#89d185", yellow: "#e2c08d", blue: "#75beff", magenta: "#c586c0",
      cyan: "#4ec9b0", white: "#cccccc",
    },
  });
  const fit = new window.FitAddon.FitAddon();
  term.loadAddon(fit);
  term.open(host);
  tab.term = term; tab.fit = fit; tab.el = host;
  // xterm sends raw keystrokes; the PTY handles echo, editing and history.
  term.onData((data) => { if (tab.id) post({ type: "terminalInput", terminalId: tab.id, data }); });
  term.onResize(({ cols, rows }) => {
    if (tab.id) post({ type: "terminalResize", terminalId: tab.id, cols, rows });
  });
}
function startTermTab(tab) {
  post({
    type: "terminalStart", terminalId: tab.id,
    cols: tab.term?.cols || 80, rows: tab.term?.rows || 24,
  });
}
function createTermTab(opts = {}) {
  if (!state.root) { flashError("Open a project first."); return null; }
  if (!window.Terminal || !window.FitAddon) { flashError("Terminal assets failed to load."); return null; }
  els.termHost.querySelector(".term-empty")?.remove();
  const label = opts.label || ("Terminal " + (++termSeq));
  const tab = {
    id: uid("t"), label, term: null, fit: null, el: null, alive: true,
    pendingCommand: opts.command || "", scan: "", commandTimer: 0, _sendCommand: null,
  };
  state.terminal.tabs.push(tab);
  createXterm(tab);
  renderTermTabs();
  activateTerm(tab.id, { focus: false });
  startTermTab(tab);
  return tab;
}
function activateTerm(id, { focus = true } = {}) {
  const tab = termTab(id);
  if (!tab) return;
  state.terminal.activeId = id;
  for (const t of state.terminal.tabs) t.el?.classList.toggle("hidden", t.id !== id);
  renderTermTabs();
  updateTermCwd();
  requestAnimationFrame(() => {
    fitTerm(tab);
    if (focus) tab.term?.focus();
  });
}
function ensureTerminal() {
  if (!state.terminal.open) return;
  if (!state.root) {
    if (!state.terminal.tabs.length) {
      els.termHost.innerHTML = '<div class="term-empty">Open a project to use the terminal.</div>';
    }
    return;
  }
  if (!state.terminal.tabs.length) { createTermTab(); return; }
  const tab = activeTermTab() || state.terminal.tabs[0];
  activateTerm(tab.id, { focus: false });
}
function showTerminalPanel() {
  state.terminal.open = true;
  els.terminal.classList.remove("hidden");
  els.resizeTerminal.classList.remove("hidden");
  $("abTerminal").classList.add("active");
  updateTermCwd();
}
function openTerminal() {
  showTerminalPanel();
  ensureTerminal();
  requestAnimationFrame(() => {
    const tab = activeTermTab();
    fitTerm(tab);
    tab?.term?.focus();
  });
}
function closeTerminal() {
  state.terminal.open = false;
  els.terminal.classList.add("hidden");
  els.resizeTerminal.classList.add("hidden");
  $("abTerminal").classList.remove("active");
}
function toggleTerminal() {
  if (state.terminal.open) closeTerminal(); else openTerminal();
}
function newTerminal() {
  if (!state.terminal.open) openTerminal();
  createTermTab();
}
function disposeTermTab(tab) {
  if (tab.commandTimer) { clearTimeout(tab.commandTimer); tab.commandTimer = 0; }
  tab.pendingCommand = "";
  tab._sendCommand = null;
  if (tab.id) post({ type: "terminalKill", terminalId: tab.id });
  try { tab.term?.dispose(); } catch { /* already disposed */ }
  tab.el?.remove();
  tab.el = null; tab.term = null; tab.fit = null;
}
function closeTermTab(id) {
  const idx = state.terminal.tabs.findIndex(t => t.id === id);
  if (idx < 0) return;
  const wasActive = state.terminal.activeId === id;
  const [tab] = state.terminal.tabs.splice(idx, 1);
  disposeTermTab(tab);
  if (state.run.tabId === id) {
    state.run.tabId = null;
    state.run.config = null;
    endRunLive();
  }
  if (!state.terminal.tabs.length) {
    state.terminal.activeId = null;
    renderTermTabs();
    closeTerminal();
    return;
  }
  if (wasActive) {
    const next = state.terminal.tabs[Math.min(idx, state.terminal.tabs.length - 1)];
    activateTerm(next.id);
  } else {
    renderTermTabs();
  }
}
function restartTermTab() {
  const tab = activeTermTab();
  if (!tab) { createTermTab(); return; }
  if (tab.id) post({ type: "terminalKill", terminalId: tab.id });
  tab.id = uid("t");
  tab.alive = true;
  try { tab.term?.reset(); } catch { /* ignore */ }
  renderTermTabs();
  startTermTab(tab);
}
/** A new workspace invalidates every shell; start over with a fresh tab. */
function resetTerminalForWorkspace(root) {
  resetRun();
  for (const tab of state.terminal.tabs) disposeTermTab(tab);
  state.terminal.tabs = [];
  state.terminal.activeId = null;
  state.terminal.cwd = root || "";
  termSeq = 0;
  els.termHost.innerHTML = "";
  renderTermTabs();
  updateTermCwd();
  if (state.terminal.open) createTermTab();
}

/* ── Run project (activity-bar play button) ─────────────── */
const stripAnsi = (text) => String(text).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");

function setRunButton() {
  const running = !!state.run.running;
  els.abRun.classList.toggle("running", running);
  els.abRun.setAttribute("aria-pressed", String(running));
  els.runPlay.classList.toggle("hidden", running);
  els.runStop.classList.toggle("hidden", !running);
  if (!state.root) {
    els.abRun.title = "Open a project to run it";
  } else if (state.run.pending) {
    els.abRun.title = "Detecting run command…";
  } else if (running) {
    const cfg = state.run.config;
    els.abRun.title = `Stop ${cfg?.framework || "project"}${cfg?.command ? ` — ${cfg.command}` : ""}`;
  } else {
    els.abRun.title = "Run project";
  }
}

function resetRun() {
  state.run.tabId = null;
  state.run.config = null;
  state.run.pending = false;
  state.run.running = false;
  state.run.openedUrl = false;
  state.run.gen++;
  endRunLive();
}

function detectRun() {
  if (!state.root) { flashError("Open a project first."); return; }
  if (state.run.pending) return;
  state.run.pending = true;
  state.run.gen++;
  setRunButton();
  post({ type: "detectRun", id: state.run.gen });
}

function startRun(config) {
  const previous = state.run.tabId ? termTab(state.run.tabId) : null;
  if (previous) closeTermTab(previous.id);
  showTerminalPanel();
  const tab = createTermTab({ label: "Run " + (config.framework || "project"), command: config.command });
  if (!tab) { state.run.pending = false; setRunButton(); return; }
  state.run = {
    tabId: tab.id, config, pending: false, running: true,
    gen: state.run.gen, openedUrl: false, openedByRun: false,
  };
  setRunButton();
  requestAnimationFrame(() => { fitTerm(tab); tab.term?.focus(); });
}

function stopRun() {
  const tab = state.run.tabId ? termTab(state.run.tabId) : null;
  if (tab) { closeTermTab(tab.id); return; }
  resetRun();
}

function failRun(message) {
  state.run.pending = false;
  state.run.running = false;
  state.run.tabId = null;
  state.run.config = null;
  endRunLive();
  flashError(message || "No run command detected.");
}

/** Called when the run process stops (stop button, tab close, exit, crash). */
function endRunLive() {
  state.run.running = false;
  state.run.openedUrl = false;
  setRunButton();
  // The Live preview was opened by Run — closing the run closes it too.
  if (state.run.openedByRun && state.liveOn) {
    state.run.openedByRun = false;
    closeLive();
  } else {
    state.run.openedByRun = false;
  }
}

/** Called from terminalData: the first local URL a dev server prints opens Live. */
function scanRunUrl(tab, data) {
  if (state.run.tabId !== tab.id || !state.run.running || state.run.openedUrl) return;
  tab.scan = (tab.scan + stripAnsi(data)).slice(-4000);
  const match = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d+)?(?:\/[^\s"'<>]*)?/i.exec(tab.scan);
  if (!match) return;
  const url = match[0].replace(/[),.;]+$/, "");
  state.run.openedUrl = true;
  state.run.openedByRun = true;
  if (state.liveOn) navigateLive(url); else openLive(url);
}

/* ── Messages ────────────────────────────────────────────── */
function toolHtml(t, open) {
  return `<div class="tool${open ? " open" : ""}" data-tool="${esc(t.id)}"><button class="tool-head">
    <span class="tool-chev">▸</span><span class="tool-icon">⚒</span><span class="tool-name">${esc(t.name)}</span>
    <span class="tool-status ${esc(t.status || "done")}">${esc(t.status || "done")}</span></button>
    <div class="tool-body">${t.input ? `<span class="lbl">Input</span>${esc(t.input)}` : ""}` +
    `${t.output ? `<span class="lbl">Output</span>${esc(t.output)}` : ""}</div></div>`;
}
/** Whether a message's steps group is expanded. Defaults to open while the run is live. */
function stepsOpenFor(m) {
  if (state.stepsOpen.has(m.id)) return state.stepsOpen.get(m.id);
  const tools = m.tools || [];
  return state.streaming.has(m.id) || tools.some(t => t.status === "running");
}
/** Whether one tool body is expanded. Inherits the group unless the user toggled it. */
function toolOpenFor(t, groupOpen) {
  return state.toolOpen.has(t.id) ? state.toolOpen.get(t.id) : groupOpen;
}
/** All tool calls of a message, grouped behind a single summary so they expand at once. */
function stepsHtml(m, groupOpen) {
  const tools = (m.tools || []).filter(t => t && typeof t.name === "string");
  if (!tools.length) return "";
  const running = tools.some(t => (t.status || "done") === "running");
  const errors = tools.filter(t => t.status === "error").length;
  const label = `${tools.length} step${tools.length === 1 ? "" : "s"}`;
  const meta = running ? "working…" : errors ? `${errors} error${errors === 1 ? "" : "s"}` : "done";
  const metaCls = running ? " running" : errors ? " error" : "";
  const body = tools.map(t => toolHtml(t, toolOpenFor(t, groupOpen))).join("");
  return `<div class="steps${groupOpen ? " open" : ""}" data-mid="${esc(m.id)}">
    <button class="steps-head" aria-expanded="${groupOpen}"><span class="steps-chev">▸</span>
    <span class="steps-title">⚒ ${esc(label)}</span>
    <span class="steps-meta${metaCls}">${esc(meta)}</span></button>
    <div class="steps-body">${body}</div></div>`;
}
function diffHtml(d) {
  const lines = String(d.patch || "").split("\n").map(l => {
    const cls = l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : l.startsWith("@@") ? "hunk" : "";
    return `<span class="dl ${cls}">${esc(l) || " "}</span>`;
  }).join("");
  return `<div class="diff"><div class="diff-head">± ${esc(d.file || "file")}</div><pre>${lines}</pre></div>`;
}
function errorBoxHtml(m) {
  const resume = m.interrupted
    ? `<button class="resume-btn" data-mid="${esc(m.id)}" title="Continue from where it stopped">↻ Continue</button>` : "";
  return `<div class="error-box${m.interrupted ? " resume-row" : ""}"><span>${esc(m.error)}</span>${resume}</div>`;
}
function warningBoxHtml(m) {
  return `<div class="warn-box"><span>${esc(m.warning)}</span></div>`;
}
function refsHtml(refs) {
  if (!Array.isArray(refs) || !refs.length) return "";
  return `<div class="msg-refs">` + refs.filter(r =>
    r && typeof r === "object" && typeof r.path === "string" && r.path).map(r => {
    const kind = r.kind === "folder" ? "folder" : r.kind === "dom" ? "dom"
      : r.kind === "code" ? "code" : "file";
    const code = kind === "code";
    const label = code ? codeRefLabel(r) : r.path;
    const title = code ? `${label}${r.symbol ? " — " + r.symbol : ""}`
      : kind === "dom" && r.label ? `${r.path} — "${r.label}"` : r.path;
    const lineAttrs = code
      ? ` data-line="${esc(Math.max(1, Math.trunc(Number(r.line) || 1)))}" data-end-line="${esc(Math.max(1, Math.trunc(Number(r.endLine) || Number(r.line) || 1)))}"`
      : "";
    const icon = kind === "dom" ? domIcon()
      : kind === "folder" ? folderIcon(true)
        : code ? codeIcon() : fileIcon(baseName(r.path));
    return `<span class="msg-ref ${kind}" data-path="${esc(r.path)}"${lineAttrs} title="${esc(title)}">`
      + `<span class="ref-ico">${icon}</span>`
      + `<span class="ref-name">${esc(label)}</span></span>`;
  }).join("") + `</div>`;
}
function buildMessage(m) {
  const div = document.createElement("div");
  div.className = "msg " + m.role; div.dataset.mid = m.id;
  const groupOpen = stepsOpenFor(m);
  const roleLabel = m.role === "user" ? "You"
    : m.role === "agent" ? `✉ ${m.fromTitle || "Agent"}`
      : m.role === "system" ? "System" : "Open";
  const session = active();
  const sessionMessages = (session && session.messages) || [];
  const canRevert = !!session && m.id !== sessionMessages[sessionMessages.length - 1]?.id;
  div.innerHTML = `<div class="msg-head"><span class="msg-role">${esc(roleLabel)}</span>` +
    `<span class="msg-time">${esc(m.time || "")}</span>` +
    `<span class="msg-actions">` +
      `<button type="button" class="msg-act msg-copy" title="Copy message" aria-label="Copy message">⧉</button>` +
      (canRevert ? `<button type="button" class="msg-act msg-revert" title="Revert chat to this message" aria-label="Revert chat to this message">↺</button>` : "") +
    `</span></div>` +
    `<div class="msg-body">${refsHtml(m.refs)}<span class="msg-text">${inline(m.text || "")}${state.streaming.has(m.id) ? '<span class="cursor"></span>' : ""}</span></div>` +
    stepsHtml(m, groupOpen) + (m.diffs || []).map(diffHtml).join("") +
    (m.error ? errorBoxHtml(m) : "") + (m.warning ? warningBoxHtml(m) : "");
  const copyBtn = div.querySelector(".msg-copy");
  if (copyBtn) copyBtn.onclick = () => {
    copyText(m.text || "");
    copyBtn.title = "Copied";
    setTimeout(() => { copyBtn.title = "Copy message"; }, 1200);
  };
  const revertBtn = div.querySelector(".msg-revert");
  if (revertBtn) revertBtn.onclick = () => {
    const s = active();
    if (!s || !window.confirm("Revert the chat to this message? Later messages will be deleted.")) return;
    post({ type: "revertChat", sessionId: s.id, messageId: m.id });
  };
  div.querySelectorAll(".steps").forEach(group => {
    group.querySelector(".steps-head").onclick = () => {
      const next = !group.classList.contains("open");
      state.stepsOpen.set(m.id, next);
      for (const t of (m.tools || [])) state.toolOpen.delete(t.id);
      group.classList.toggle("open", next);
      group.querySelector(".steps-head").setAttribute("aria-expanded", String(next));
      group.querySelectorAll(".tool").forEach(t => t.classList.toggle("open", next));
    };
  });
  div.querySelectorAll(".tool").forEach(tool => {
    tool.querySelector(".tool-head").onclick = (e) => {
      e.stopPropagation();
      const next = !tool.classList.contains("open");
      state.toolOpen.set(tool.dataset.tool, next);
      tool.classList.toggle("open", next);
    };
  });
  div.querySelectorAll(".resume-btn").forEach(b => b.onclick = () => post({ type: "resumeSession", sessionId: state.activeId }));
  div.querySelectorAll(".msg-ref.file").forEach(chip => {
    chip.onclick = () => openPreview(chip.dataset.path);
  });
  div.querySelectorAll(".msg-ref.code").forEach(chip => {
    chip.onclick = () => openPreview(chip.dataset.path, {
      line: Number(chip.dataset.line) || 1,
      length: 0,
    });
  });
  return div;
}
const nearBottom = () => els.messages.scrollHeight - els.messages.scrollTop - els.messages.clientHeight < 80;
function renderMessages() {
  const s = active();
  els.messages.querySelectorAll(".msg").forEach(n => n.remove());
  rendered.clear();
  if (s) s.messages = s.messages || [];
  els.empty.style.display = (!s || !s.messages.length) ? "" : "none";
  if (isSessionWindow) {
    const title = els.empty.querySelector(".empty-title");
    const sub = els.empty.querySelector(".empty-sub");
    if (title) title.textContent = s ? "New session" : "Session unavailable";
    if (sub) sub.textContent = s
      ? "Send a message below to start working. This window stays on this session."
      : "This session may have been deleted, or the project is not open yet.";
  }
  els.title.textContent = s ? (s.title || "Untitled") : (isSessionWindow ? "Session unavailable" : "No session");
  els.meta.textContent = s ? describe(s) : "";
  if (!s) return;
  for (const m of s.messages) { const div = buildMessage(m); rendered.set(m.id, div); els.messages.appendChild(div); }
  els.messages.scrollTop = els.messages.scrollHeight;
}
/** Compact summary of the active session's config, shown in the chat header. */
function describe(s) {
  const bits = [];
  if (s.config?.persona) bits.push(s.config.persona);
  if (s.config?.skills?.length) bits.push(s.config.skills.join(", "));
  if (s.model) bits.push(s.model);
  return bits.join(" · ");
}
function updateMessage(m) {
  if (!m) return;
  const stick = nearBottom();
  const div = buildMessage(m);
  const old = rendered.get(m.id);
  if (old) old.replaceWith(div); else els.messages.appendChild(div);
  rendered.set(m.id, div);
  if (stick) els.messages.scrollTop = els.messages.scrollHeight;
}
const activeBusy = () => { const s = active(); return !!s && (s.messages || []).some(m => state.streaming.has(m.id)); };
function renderComposer() {
  const busy = activeBusy();
  els.stop.classList.toggle("hidden", !busy);
  els.send.disabled = busy;
}
function renderAll() {
  syncComposerAgent();
  const s = active();
  if (s && s.model && state.models.includes(s.model)) els.model.value = s.model;
  if (s && s.model && els.modelCustom && !els.modelCustom.classList.contains("hidden")) els.modelCustom.value = s.model;
  if (s && s.preset && state.presets.includes(s.preset) && els.preset) els.preset.value = s.preset;
  renderTabs(); renderMessages(); renderComposer(); renderOffice(); renderTeam();
}

/* ── Databases (connections · schema · query workbench) ──── */
const DB_TYPES = ["postgres", "mysql", "mariadb", "sqlserver", "mongodb", "sqlite"];
const DB_LABELS = {
  postgres: "PostgreSQL", mysql: "MySQL", mariadb: "MariaDB",
  sqlserver: "SQL Server", mongodb: "MongoDB", sqlite: "SQLite",
};
const DB_DEFAULT_PORTS = { postgres: 5432, mysql: 3306, mariadb: 3306, sqlserver: 1433, mongodb: 27017, sqlite: 0 };
const DB_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
  '<ellipse cx="12" cy="5.6" rx="6.6" ry="2.7"/><path d="M5.4 5.6v12.8c0 1.5 2.95 2.7 6.6 2.7s6.6-1.2 6.6-2.7V5.6"/>' +
  '<path d="M5.4 12c0 1.5 2.95 2.7 6.6 2.7s6.6-1.2 6.6-2.7"/></svg>';

/* Driver-style glyphs shown on coloured tiles, plus small tree/action icons. */
const DB_GLYPHS = {
  postgres:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<ellipse cx="12" cy="5.6" rx="6.6" ry="2.7"/><path d="M5.4 5.6v12.8c0 1.5 2.95 2.7 6.6 2.7s6.6-1.2 6.6-2.7V5.6"/>' +
    '<path d="M5.4 12c0 1.5 2.95 2.7 6.6 2.7s6.6-1.2 6.6-2.7"/></svg>',
  mysql:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<ellipse cx="12" cy="5.2" rx="6.6" ry="2.5"/><path d="M5.4 5.2v5.4c0 1.4 2.95 2.5 6.6 2.5s6.6-1.1 6.6-2.5V5.2"/>' +
    '<path d="M5.4 12.4v5.4c0 1.4 2.95 2.5 6.6 2.5s6.6-1.1 6.6-2.5v-5.4"/></svg>',
  sqlserver:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<ellipse cx="12" cy="5.4" rx="6.6" ry="2.5"/><path d="M5.4 5.4v13.2c0 1.4 2.95 2.5 6.6 2.5s6.6-1.1 6.6-2.5V5.4"/>' +
    '<path d="M8.5 9.9h7v5.4h-7z"/><path d="M8.5 12.6h7M12 9.9v5.4"/></svg>',
  mongodb:
    '<svg viewBox="0 0 24 24" fill="currentColor">' +
    '<path d="M12.1 2.2c.3 1.1 1 2 1.9 2.8 2.2 2 3.5 4.5 3.5 7.2 0 3.1-1.8 5.9-4.6 7.5l-.7 2.3h-.4l-.7-2.3c-2.8-1.6-4.6-4.4-4.6-7.5 0-2.7 1.3-5.2 3.5-7.2.9-.8 1.6-1.7 1.9-2.8h.2z"/>' +
    '<path d="M12.2 6.2v13" stroke="rgba(0,0,0,.30)" stroke-width="1.2" stroke-linecap="round" fill="none"/></svg>',
  sqlite:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M19.4 4.1c-6.9.7-11.7 4.4-12.9 10.4-.3 1.6.2 3.1 1.1 4.3l11.8-14.7z"/>' +
    '<path d="M7.6 18.8 4 22.4"/><path d="M9.6 12.9h6M8.4 15.9h5"/></svg>',
};
DB_GLYPHS.mariadb = DB_GLYPHS.mysql;
const DB_MONO = { postgres: "PG", mysql: "MY", mariadb: "MA", sqlserver: "MS", mongodb: "MG", sqlite: "SQ" };
const DB_UI = {
  play: '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5 3.2v9.6L13 8 5 3.2z"/></svg>',
  pencil: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linejoin="round" aria-hidden="true"><path d="M11.2 2.3l2.5 2.5-8.3 8.3H2.9v-2.5l8.3-8.3z"/><path d="M9.5 4l2.5 2.5"/></svg>',
  trash: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.6 4.2h10.8M6.1 4.2V2.6h3.8v1.6"/><path d="M3.9 4.2l.7 9.2h6.8l.7-9.2"/><path d="M6.6 6.8v4M9.4 6.8v4"/></svg>',
  caret: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 3.5 4.5 4.5L6 12.5"/></svg>',
  table: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" aria-hidden="true"><rect x="2.2" y="3.2" width="11.6" height="9.6" rx="1.2"/><path d="M2.2 6.4h11.6M6.4 6.4v6.4"/></svg>',
  view: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" aria-hidden="true"><path d="M1.6 8s2.3-3.9 6.4-3.9S14.4 8 14.4 8s-2.3 3.9-6.4 3.9S1.6 8 1.6 8z"/><circle cx="8" cy="8" r="1.7"/></svg>',
  collection: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25" stroke-linejoin="round" aria-hidden="true"><path d="M8 2 1.9 5.1 8 8.2l6.1-3.1L8 2z"/><path d="m2.2 8 5.8 2.9L13.8 8"/><path d="m2.2 10.8 5.8 2.9 5.8-2.9"/></svg>',
  key: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" aria-hidden="true"><circle cx="5.3" cy="5.3" r="2.2"/><path d="m6.9 6.9 6.3 6.3M10.9 10.9l1.5-1.5M12.5 12.5l1.5-1.5"/></svg>',
  col: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" aria-hidden="true"><path d="M3 4.2h10M3 8h10M3 11.8h6"/></svg>',
  check: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.2 8.4 3.1 3.1 6.5-6.9"/></svg>',
  dbMini: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="8" cy="3.9" rx="4.8" ry="2"/><path d="M3.2 3.9v8.2c0 1.1 2.15 2 4.8 2s4.8-.9 4.8-2V3.9"/><path d="M3.2 8c0 1.1 2.15 2 4.8 2s4.8-.9 4.8-2"/></svg>',
  emptyDb: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><ellipse cx="12" cy="5.6" rx="6.6" ry="2.7"/><path d="M5.4 5.6v12.8c0 1.5 2.95 2.7 6.6 2.7s6.6-1.2 6.6-2.7V5.6"/><path d="M5.4 12c0 1.5 2.95 2.7 6.6 2.7s6.6-1.2 6.6-2.7"/></svg>',
};

const dbConn = (id) => state.db.connections.find(c => c.id === id) || null;
const activeDbConn = () => dbConn(state.db.activeId);
const dbSchemaOf = (id) => state.db.schemas[id] || null;
const dbLabel = (type) => DB_LABELS[type] || type;
const dbSubtitle = (c) => c.type === "sqlite"
  ? (c.file || "no file")
  : `${c.user ? c.user + "@" : ""}${c.host || "127.0.0.1"}${c.port ? ":" + c.port : ""}${c.database ? "/" + c.database : ""}`;

function showDbHint(text, kind = "info") {
  if (!els.dbHint) return;
  els.dbHint.textContent = text || "";
  els.dbHint.className = "git-hint" + (kind === "error" ? " error" : kind === "ok" ? " ok" : "");
  els.dbHint.classList.toggle("hidden", !text);
}
function showCxHint(text, kind = "info") {
  if (!els.cxHint) return;
  els.cxHint.textContent = text || "";
  els.cxHint.className = "git-hint" + (kind === "error" ? " error" : kind === "ok" ? " ok" : "");
  els.cxHint.classList.toggle("hidden", !text);
}
function showDbModalHint(text, kind = "info") {
  const hint = $("dbModalHint");
  if (!hint) return;
  hint.textContent = text || "";
  hint.className = "git-hint" + (kind === "error" ? " error" : kind === "ok" ? " ok" : "");
  hint.classList.toggle("hidden", !text);
}

/** Composio managed-tools card at the top of the Database view. */
function composioCard() {
  const cx = state.db.composio;
  const card = document.createElement("div");
  card.className = "cx-card";
  const head = document.createElement("div");
  head.className = "cx-head";
  const title = document.createElement("span");
  title.className = "cx-title";
  title.textContent = "Composio";
  const pill = document.createElement("span");
  pill.className = "cx-pill" + (cx.configured ? " on" : "");
  pill.textContent = !cx.known ? "Checking…" : cx.configured ? "Connected" : "Not configured";
  head.append(title, pill);
  card.appendChild(head);
  const hint = document.createElement("div");
  hint.className = "cx-sub";
  hint.textContent = "Managed integration tools for agents (Gmail, GitHub, Slack, …). The API key stays on this machine.";
  card.appendChild(hint);

  if (!cx.known) {
    if (!cx.requested) { cx.requested = true; post({ type: "composioStatus" }); }
    return card;
  }
  if (!cx.configured) {
    const row = document.createElement("div");
    row.className = "cx-row";
    const input = document.createElement("input");
    input.type = "password";
    input.id = "cxKey";
    input.className = "cx-input";
    input.placeholder = "Composio API key (ak_…)";
    input.autocomplete = "off";
    input.spellcheck = false;
    const save = document.createElement("button");
    save.type = "button";
    save.className = "btn btn-accent";
    save.textContent = "Save key";
    const doSave = () => {
      const key = input.value.trim();
      if (!key) { showCxHint("Paste a Composio API key first.", "error"); return; }
      input.value = "";
      post({ type: "composioSetKey", apiKey: key });
    };
    save.onclick = doSave;
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doSave(); } });
    row.append(input, save);
    card.appendChild(row);
    return card;
  }
  const row = document.createElement("div");
  row.className = "cx-row";
  const test = document.createElement("button");
  test.type = "button";
  test.className = "btn";
  test.textContent = cx.testing ? "Testing…" : "Test";
  test.disabled = cx.testing;
  test.onclick = () => { cx.testing = true; renderIntegrations(); post({ type: "composioTestKey" }); };
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "btn";
  clear.textContent = "Remove key";
  clear.onclick = () => {
    if (!window.confirm("Remove the stored Composio API key? Agents will lose tool access.")) return;
    post({ type: "composioClearKey" });
  };
  row.append(test, clear);
  card.appendChild(row);

  const browse = document.createElement("div");
  browse.className = "cx-row";
  const search = document.createElement("input");
  search.type = "text";
  search.id = "cxSearch";
  search.className = "cx-input";
  search.placeholder = "Browse tools — name, app or keyword";
  search.value = cx.query || "";
  search.spellcheck = false;
  const go = document.createElement("button");
  go.type = "button";
  go.className = "btn";
  go.textContent = cx.listing ? "…" : "Browse";
  go.disabled = cx.listing;
  const doBrowse = () => {
    cx.query = search.value.trim();
    cx.listing = true;
    renderIntegrations();
    post({ type: "composioTools", search: cx.query || undefined, limit: 25 });
  };
  go.onclick = doBrowse;
  search.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); doBrowse(); } });
  browse.append(search, go);
  card.appendChild(browse);

  if (cx.tools.length) {
    const list = document.createElement("div");
    list.className = "cx-tools";
    for (const t of cx.tools.slice(0, 25)) {
      const item = document.createElement("div");
      item.className = "cx-tool";
      const slug = document.createElement("span");
      slug.className = "cx-slug";
      slug.textContent = t.slug;
      const meta = document.createElement("span");
      meta.className = "cx-meta";
      meta.textContent = [t.app, t.description].filter(Boolean).join(" — ").slice(0, 140);
      item.append(slug, meta);
      list.appendChild(item);
    }
    card.appendChild(list);
  }
  return card;
}

/** Renders the dedicated Integrations view (currently: the Composio card). */
function renderIntegrations() {
  const box = els.integrationsBody;
  if (!box) return;
  box.innerHTML = "";
  box.appendChild(composioCard());
}

function renderDbConnections() {
  const box = els.dbConnections;
  if (!box) return;
  box.innerHTML = "";
  if (!state.db.connections.length) {
    const empty = document.createElement("div");
    empty.className = "db-empty-stack";
    empty.innerHTML = '<span class="db-empty-ico">' + DB_UI.emptyDb + "</span>"
      + "<span>No database connections yet.<br>Add PostgreSQL, MySQL/MariaDB, SQL Server, MongoDB or SQLite.</span>";
    box.appendChild(empty);
    return;
  }
  for (const c of state.db.connections) {
    const row = document.createElement("div");
    row.className = "db-conn" + (c.id === state.db.activeId ? " active" : "") + (c.connected ? " connected" : "");
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    row.title = `${c.name} — ${dbLabel(c.type)}${c.readOnly ? " (read-only)" : ""}${c.agentAccess ? " · agents allowed" : ""}`;
    const badge = document.createElement("span");
    badge.className = "dbc-badge t-" + c.type;
    badge.setAttribute("aria-hidden", "true");
    badge.innerHTML = (DB_GLYPHS[c.type] || DB_GLYPHS.postgres)
      + '<span class="dbc-mono">' + esc(DB_MONO[c.type] || "DB") + "</span>";
    const text = document.createElement("span");
    text.className = "dbc-text";
    const name = document.createElement("span");
    name.className = "dbc-name";
    name.textContent = c.name;
    const sub = document.createElement("span");
    sub.className = "dbc-sub";
    sub.textContent = dbSubtitle(c) + (c.agentAccess ? " · agent access" : "");
    text.append(name, sub);
    const dot = document.createElement("span");
    dot.className = "dbc-dot";
    dot.setAttribute("aria-hidden", "true");
    dot.innerHTML = DB_UI.check;
    dot.title = c.connected ? "Connected" : "Not connected";
    const actions = document.createElement("span");
    actions.className = "dbc-actions";
    const edit = document.createElement("button");
    edit.className = "dbc-act";
    edit.innerHTML = DB_UI.pencil;
    edit.title = "Edit connection";
    edit.setAttribute("aria-label", "Edit connection");
    edit.onclick = (e) => { e.stopPropagation(); openDbModal(c); };
    const del = document.createElement("button");
    del.className = "dbc-act";
    del.innerHTML = DB_UI.trash;
    del.title = "Delete connection";
    del.setAttribute("aria-label", "Delete connection");
    del.onclick = (e) => { e.stopPropagation(); deleteDbConnection(c); };
    actions.append(edit, del);
    row.append(badge, text, dot, actions);
    const select = () => {
      const changed = state.db.activeId !== c.id;
      if (!c.connected) post({ type: "dbConnect", id: c.id });
      else if (!state.db.schemas[c.id]) post({ type: "dbSchema", id: c.id });
      if (changed && state.db.workbench) { openDbWorkbench(c.id); return; }
      state.db.activeId = c.id;
      renderDb();
    };
    row.onclick = select;
    row.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); select(); }
    };
    row.ondblclick = () => openDbWorkbench(c.id);
    box.appendChild(row);
  }
}

/**
 * Renders one object row (table/view/collection) with optional expandable
 * columns, shared by the main list and catalog tree nodes.
 */
function dbObjectRow(conn, obj, indent) {
  const expanded = state.db.expanded[conn.id] || (state.db.expanded[conn.id] = new Set());
  const key = (obj.catalog ? obj.catalog + "\u0000" : "")
    + (obj.schema ? obj.schema + "." : "") + obj.name;
  const row = document.createElement("div");
  row.className = "db-obj" + (indent ? " db-obj-sub" : "");
  row.tabIndex = 0;
  row.setAttribute("role", "treeitem");
  const isOpen = expanded.has(key);
  row.setAttribute("aria-expanded", String(isOpen));
  row.title = `${obj.name} — click for columns, ▶ to query`;
  const chev = document.createElement("span");
  chev.className = "dbo-ico";
  if (obj.columns && obj.columns.length) chev.innerHTML = DB_UI.caret;
  const kindIco = document.createElement("span");
  kindIco.className = "dbo-kind-ico k-" + (obj.kind || "table");
  kindIco.setAttribute("aria-hidden", "true");
  kindIco.innerHTML = obj.kind === "collection" ? DB_UI.collection
    : obj.kind === "view" ? DB_UI.view : DB_UI.table;
  const name = document.createElement("span");
  name.className = "dbo-name";
  name.textContent = obj.name;
  const run = document.createElement("button");
  run.type = "button";
  run.className = "dbc-act dbo-run";
  run.innerHTML = DB_UI.play;
  run.title = "Query this table";
  run.setAttribute("aria-label", `Query ${obj.name}`);
  run.onclick = (e) => { e.stopPropagation(); queryDbObject(conn, obj); };
  row.append(chev, kindIco, name, run);
  const toggle = () => {
    if (!obj.columns || !obj.columns.length) { queryDbObject(conn, obj); return; }
    if (expanded.has(key)) expanded.delete(key); else expanded.add(key);
    renderDbSchema();
  };
  row.onclick = toggle;
  row.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
  };
  row.ondblclick = () => queryDbObject(conn, obj);
  const frag = document.createDocumentFragment();
  frag.appendChild(row);
  if (isOpen && obj.columns) {
    const cols = document.createElement("div");
    cols.className = "db-cols";
    for (const col of obj.columns) {
      const line = document.createElement("div");
      line.className = "db-col";
      const ico = document.createElement("span");
      ico.className = "dcol-ico" + (col.primary ? " pk" : "");
      ico.setAttribute("aria-hidden", "true");
      ico.innerHTML = col.primary ? DB_UI.key : DB_UI.col;
      if (col.primary) ico.title = "Primary key";
      const cname = document.createElement("span");
      cname.textContent = col.name;
      const ctype = document.createElement("span");
      ctype.className = "dcol-type";
      ctype.textContent = (col.type || "") + (col.nullable ? "" : " · not null");
      line.append(ico, cname, ctype);
      cols.appendChild(line);
    }
    frag.appendChild(cols);
  }
  return frag;
}

function renderDbSchema() {
  if (!els.dbSchemaWrap) return;
  const conn = activeDbConn();
  const schema = conn ? dbSchemaOf(conn.id) : null;
  els.dbSchemaWrap.classList.toggle("hidden", !conn || !schema);
  if (!conn || !schema) {
    if (els.dbCatalogTitle) els.dbCatalogTitle.classList.add("hidden");
    return;
  }
  els.dbSchemaName.textContent = (schema.database || conn.name) + (schema.serverVersion ? " · " + schema.serverVersion : "");
  els.dbSchemaName.title = els.dbSchemaName.textContent;
  if (schema.error) {
    els.dbSchema.innerHTML = `<p class="db-error-line">${esc(schema.error)}</p>`;
    if (els.dbCatalogTitle) els.dbCatalogTitle.classList.add("hidden");
    return;
  }
  const catalogs = Array.isArray(schema.databases) ? schema.databases : [];
  if (els.dbCatalogTitle) els.dbCatalogTitle.classList.toggle("hidden", catalogs.length <= 1);
  els.dbSchema.innerHTML = "";
  const tree = state.db.catalogTree[conn.id] || (state.db.catalogTree[conn.id] = {});
  // Objects cached in the tree may be newer than the main list — prefer them.
  const byCatalog = new Map();
  for (const [name, node] of Object.entries(tree)) {
    if (Array.isArray(node.objects)) byCatalog.set(name, node.objects);
  }
  const current = schema.database || "";
  for (const cat of catalogs.length ? catalogs : [{ name: current, current: true, system: false }]) {
    const node = tree[cat.name] || (tree[cat.name] = { open: false, pending: false, objects: null, error: "" });
    const isCurrent = cat.name === current;
    // The active catalog opens automatically so its tables are immediately visible.
    if (isCurrent && !node.opened) { node.open = true; node.opened = true; }
    const row = document.createElement("div");
    row.className = "db-obj db-cat-node" + (cat.system ? " system" : "")
      + (isCurrent ? " current" : "") + (node.pending ? " pending" : "");
    row.tabIndex = 0;
    row.setAttribute("role", "treeitem");
    row.title = `${cat.name}${isCurrent ? " — current database" : ""}`;
    const caret = document.createElement("span");
    caret.className = "dbo-ico";
    if (node.objects !== null) {
      caret.innerHTML = DB_UI.caret;
      row.setAttribute("aria-expanded", String(node.open));
    }
    const ico = document.createElement("span");
    ico.className = "dbo-kind-ico db-cat-ico";
    ico.innerHTML = DB_UI.dbMini;
    const name = document.createElement("span");
    name.className = "dbo-name";
    name.textContent = cat.name;
    const flag = document.createElement("span");
    flag.className = "db-cat-flag";
    if (isCurrent) flag.innerHTML = DB_UI.check;
    row.append(caret, ico, name, flag);
    const toggle = () => {
      if (node.pending) return;
      if (node.objects === null) {
        node.pending = true;
        post({ type: "dbCatalogObjects", id: conn.id, database: cat.name });
        renderDbSchema();
        return;
      }
      node.open = !node.open;
      renderDbSchema();
    };
    row.onclick = toggle;
    row.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
    };
    const frag = document.createDocumentFragment();
    frag.appendChild(row);
    els.dbSchema.appendChild(frag);
    if (node.objects === null) continue;
    if (node.error) {
      const err = document.createElement("div");
      err.className = "db-cat-error";
      err.textContent = node.error;
      els.dbSchema.appendChild(err);
      continue;
    }
    if (!node.open) continue;
    const children = node.objects.length ? node.objects : (isCurrent ? (schema.objects || []) : []);
    if (!children.length) {
      const empty = document.createElement("div");
      empty.className = "db-cat-empty";
      empty.textContent = "No tables or collections.";
      els.dbSchema.appendChild(empty);
      continue;
    }
    const box = document.createElement("div");
    box.className = "db-catalog-children";
    box.setAttribute("role", "group");
    // Group by schema (Postgres/SQL Server) inside each catalog node.
    const groups = new Map();
    for (const obj of children) {
      const key = obj.schema || "";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(obj);
    }
    for (const [groupName, list] of groups) {
      if (groupName) {
        const head = document.createElement("div");
        head.className = "db-group-head db-group-sub";
        head.textContent = groupName;
        box.appendChild(head);
      }
      for (const obj of list) box.appendChild(dbObjectRow(conn, obj, true));
    }
    els.dbSchema.appendChild(box);
  }
}

function renderDb() {
  renderDbConnections();
  renderDbSchema();
  updateDbWorkbenchHeader();
}

function dbIdent(type, name, schema, catalog) {
  const clean = (v) => String(v ?? "");
  if (type === "postgres") return [schema, name].filter(Boolean).map(v => '"' + clean(v).replace(/"/g, '""') + '"').join(".");
  if (type === "mysql" || type === "mariadb") return [schema, name].filter(Boolean).map(v => "`" + clean(v).replace(/`/g, "``") + "`").join(".");
  if (type === "sqlserver") return [catalog, schema, name].filter(Boolean).map(v => "[" + clean(v).replace(/]/g, "]]") + "]").join(".");
  return '"' + clean(name).replace(/"/g, '""') + '"';
}

function dbDefaultQuery(conn, obj) {
  if (conn.type === "mongodb") {
    const spec = { collection: obj?.name || "collection", filter: {}, limit: 50 };
    if (obj?.catalog) spec.database = obj.catalog;
    return JSON.stringify(spec, null, 2);
  }
  const limit = Math.max(1, Math.min(1000, Number(els.dbLimit?.value) || 200));
  const target = obj ? dbIdent(conn.type, obj.name, obj.schema, obj.catalog) : "";
  if (!target) return conn.type === "sqlserver" ? "SELECT TOP (200) * FROM [table];" : "SELECT * FROM table LIMIT 200;";
  return conn.type === "sqlserver"
    ? `SELECT TOP (${limit}) * FROM ${target};`
    : `SELECT * FROM ${target} LIMIT ${limit};`;
}

function queryDbObject(conn, obj) {
  if (obj.catalog) state.db.queryCatalog[conn.id] = obj.catalog;
  else delete state.db.queryCatalog[conn.id];
  openDbWorkbench(conn.id, dbDefaultQuery(conn, obj));
  runDbQuery();
}

function updateDbWorkbenchHeader() {
  if (!els.dbWorkbench || !state.db.workbench) return;
  const conn = activeDbConn();
  els.dbWorkLabel.textContent = conn
    ? `${conn.name} · ${dbLabel(conn.type)}` + (state.db.queryCatalog[conn.id] ? ` · ${state.db.queryCatalog[conn.id]}` : "")
    : "No connection";
  els.dbWorkReadonly.classList.toggle("hidden", !conn || !conn.readOnly);
  els.dbRunBtn.disabled = !conn || !conn.connected;
}

function hideDbWorkbench() {
  state.db.workbench = false;
  els.dbWorkbench?.classList.add("hidden");
}

function openDbWorkbench(connId, sql, catalog) {
  const conn = dbConn(connId);
  if (!conn) return;
  if (state.liveOn) closeLive();
  if (state.db.activeId !== connId) {
    state.db.result = null;
    state.db.error = "";
    state.db.pending = false;
  }
  if (catalog) state.db.queryCatalog[connId] = catalog;
  else if (state.db.activeId !== connId) delete state.db.queryCatalog[connId];
  state.db.activeId = connId;
  state.db.workbench = true;
  state.openFile = null;
  state.openDiff = null;
  setCodeInspect(false);
  syncCodeInspectButton();
  els.preview.classList.remove("hidden");
  els.resizePreview.classList.remove("hidden");
  els.editorTabName.textContent = "Query · " + conn.name;
  els.editorTabName.title = `${dbLabel(conn.type)} — ${conn.name}`;
  els.editorTabIcon.innerHTML = DB_GLYPHS[conn.type] || DB_ICON_SVG;
  els.breadcrumbs.classList.add("hidden");
  els.breadcrumbs.innerHTML = "";
  els.mdMode.classList.add("hidden");
  els.liveBar.classList.add("hidden");
  els.truncatedNote.classList.add("hidden");
  els.previewCode.classList.add("hidden");
  els.previewMarkdown.classList.add("hidden");
  els.liveFrame.classList.add("hidden");
  els.liveEmpty.classList.add("hidden");
  els.dbWorkbench.classList.remove("hidden");
  els.statusProject.textContent = conn.name;
  els.statusLang.textContent = conn.type === "mongodb" ? "MongoDB query" : "SQL";
  els.statusLines.textContent = "";
  els.statusSize.textContent = "";
  if (sql !== undefined) {
    state.db.sqlByConn[conn.id] = sql;
  }
  els.dbQueryInput.value = state.db.sqlByConn[conn.id] ?? dbDefaultQuery(conn);
  renderDb();
  renderDbResult(state.db.result);
  syncPanelGrips();
  renderTree();
  setTimeout(() => els.dbQueryInput.focus(), 0);
}

function renderDbQueryStatus(text, kind = "") {
  if (!els.dbQueryStatus) return;
  els.dbQueryStatus.textContent = text || "";
  els.dbQueryStatus.className = "db-query-status" + (kind ? " " + kind : "");
}

function dbCellText(value) {
  if (value === null || value === undefined) return { text: "NULL", cls: "db-null", nil: true };
  if (typeof value === "number") return { text: String(value), cls: "db-num" };
  if (typeof value === "boolean") return { text: String(value), cls: "db-bool" };
  if (typeof value === "object") return { text: JSON.stringify(value), cls: "" };
  return { text: String(value), cls: "" };
}

function renderDbResult(result) {
  const area = els.dbResultArea;
  if (!area) return;
  area.innerHTML = "";
  if (!result) {
    area.innerHTML = '<div class="db-result-empty"><span class="db-result-ico">' + DB_UI.table
      + "</span><span>Run a query to see results.</span></div>";
    return;
  }
  if (result.error) {
    area.innerHTML = `<div class="db-error-line">${esc(result.error)}</div>`;
    return;
  }
  if (!result.columns || !result.columns.length) {
    area.innerHTML = '<div class="db-result-empty"><span class="db-result-ico">' + DB_UI.check
      + "</span><span>" + esc(result.message || "Statement executed.") + "</span></div>";
    return;
  }
  const table = document.createElement("table");
  table.className = "db-table";
  const thead = document.createElement("thead");
  const htr = document.createElement("tr");
  for (const col of result.columns) {
    const th = document.createElement("th");
    th.textContent = col;
    htr.appendChild(th);
  }
  thead.appendChild(htr);
  table.appendChild(thead);
  const tbody = document.createElement("tbody");
  for (const row of result.rows || []) {
    const tr = document.createElement("tr");
    for (let i = 0; i < result.columns.length; i++) {
      const td = document.createElement("td");
      const cell = dbCellText(row[i]);
      if (cell.cls) td.className = cell.cls;
      if (cell.nil) {
        const span = document.createElement("span");
        span.className = "db-null";
        span.textContent = "NULL";
        td.appendChild(span);
      } else {
        td.textContent = cell.text;
      }
      if (cell.text.length > 200) td.title = cell.text;
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  area.appendChild(table);
  if (result.truncated) {
    const note = document.createElement("div");
    note.className = "db-truncated-note";
    note.textContent = `Showing the first ${result.rows.length} of ${result.rowCount} rows — increase Rows or add a LIMIT to refine.`;
    area.appendChild(note);
  }
}

function runDbQuery() {
  const conn = activeDbConn();
  if (!conn) { showDbHint("Select a database connection first.", "error"); return; }
  if (!conn.connected) { showDbHint("Connecting — try again in a moment.", "info"); post({ type: "dbConnect", id: conn.id }); return; }
  const sql = els.dbQueryInput.value.trim();
  if (!sql) { els.dbQueryInput.focus(); return; }
  state.db.sqlByConn[conn.id] = els.dbQueryInput.value;
  state.db.gen++;
  state.db.pending = true;
  state.db.result = null;
  state.db.error = "";
  els.dbResultArea.innerHTML = "";
  renderDbQueryStatus("Running…", "running");
  els.dbRunBtn.disabled = true;
  els.statusLines.textContent = "";
  els.statusSize.textContent = "";
  post({
    type: "dbQuery", id: conn.id, requestId: state.db.gen, sql,
    limit: Math.max(1, Math.min(2000, Number(els.dbLimit.value) || 200)),
    database: state.db.queryCatalog[conn.id] || undefined,
  });
}

function finishDbQuery(result) {
  state.db.pending = false;
  state.db.result = result;
  els.dbRunBtn.disabled = false;
  if (result.error) {
    renderDbQueryStatus(result.error, "error");
    renderDbResult(result);
    return;
  }
  const rows = (result.rows || []).length;
  renderDbQueryStatus(
    `${result.rowCount} row(s) returned${result.truncated ? " (truncated)" : ""} · ${result.elapsedMs} ms`
    + (result.message ? " · " + result.message : ""),
    "",
  );
  els.statusLines.textContent = `${rows} ${rows === 1 ? "row" : "rows"}`;
  els.statusSize.textContent = result.elapsedMs + " ms";
  renderDbResult(result);
}

/* ── Connection modal ─────────────────────────────────────── */
let dbPortTouched = false;
function ensureDbTypes() {
  const select = $("dbType");
  if (!select) return;
  const types = state.db.types.length ? state.db.types : DB_TYPES;
  const signature = types.join("|");
  if (select.dataset.sig !== signature) {
    select.innerHTML = types.map(t => `<option value="${esc(t)}">${esc(dbLabel(t))}</option>`).join("");
    select.dataset.sig = signature;
  }
}
function syncDbTypeFields(previousType) {
  const type = $("dbType").value;
  const sqlite = type === "sqlite";
  $("dbNetFields").classList.toggle("hidden", sqlite);
  $("dbFileField").classList.toggle("hidden", !sqlite);
  const port = $("dbPort");
  if (!port.value || Number(port.value) === Number(DB_DEFAULT_PORTS[previousType])) {
    port.value = DB_DEFAULT_PORTS[type] || "";
  }
  port.placeholder = String(DB_DEFAULT_PORTS[type] || "");
  const icon = $("dbTypeIcon");
  if (icon) {
    icon.className = "db-type-ico t-" + type;
    icon.innerHTML = DB_GLYPHS[type] || DB_GLYPHS.postgres;
  }
}
function openDbModal(conn) {
  ensureDbTypes();
  $("dbConnId").value = conn?.id || "";
  $("dbModalTitle").textContent = conn ? "Edit database connection" : "New database connection";
  $("dbName").value = conn?.name || "";
  $("dbType").value = conn?.type || "postgres";
  $("dbHost").value = conn?.host || "127.0.0.1";
  $("dbPort").value = conn?.port || DB_DEFAULT_PORTS[conn?.type || "postgres"] || "";
  $("dbUser").value = conn?.user || "";
  $("dbPassword").value = "";
  $("dbPassword").placeholder = conn?.hasPassword ? "(unchanged)" : "";
  $("dbDatabase").value = conn?.database || "";
  $("dbFile").value = conn?.file || "";
  $("dbSsl").checked = !!conn?.ssl;
  $("dbReadOnly").checked = !!conn?.readOnly;
  $("dbAgentAccess").checked = !!conn?.agentAccess;
  $("dbDeleteBtn").classList.toggle("hidden", !conn);
  dbPortTouched = false;
  dbPrevType = conn?.type || "postgres";
  showDbModalHint("");
  syncDbTypeFields(conn?.type);
  $("dbModal").classList.remove("hidden");
  setTimeout(() => $("dbName").focus(), 0);
}
function closeDbModal() { $("dbModal").classList.add("hidden"); }

function readDbForm() {
  const type = $("dbType").value;
  return {
    id: $("dbConnId").value || undefined,
    name: $("dbName").value.trim(),
    type,
    host: $("dbHost").value.trim(),
    port: Number($("dbPort").value) || DB_DEFAULT_PORTS[type] || 0,
    user: $("dbUser").value.trim(),
    database: $("dbDatabase").value.trim(),
    file: $("dbFile").value.trim(),
    ssl: $("dbSsl").checked,
    readOnly: $("dbReadOnly").checked,
    agentAccess: $("dbAgentAccess").checked,
  };
}
function saveDbConnection() {
  const connection = readDbForm();
  if (!connection.name) connection.name = dbLabel(connection.type) + (connection.database ? " · " + connection.database : "");
  if (connection.type === "sqlite" && !connection.file) {
    showDbModalHint("SQLite needs a database file path.", "error");
    return;
  }
  const msg = { type: "dbUpsertConnection", connection };
  const password = $("dbPassword").value;
  if (password) msg.password = password;
  showDbModalHint("Saving…");
  post(msg);
}
function testDbConnection() {
  const connection = readDbForm();
  if (connection.type === "sqlite" && !connection.file) {
    showDbModalHint("SQLite needs a database file path.", "error");
    return;
  }
  const msg = { type: "dbTestConnection", connection };
  const password = $("dbPassword").value;
  if (password) msg.password = password;
  showDbModalHint("Testing connection…");
  post(msg);
}
function deleteDbConnection(conn) {
  if (!conn) return;
  if (!window.confirm(`Delete the connection "${conn.name}"?`)) return;
  post({ type: "dbRemoveConnection", id: conn.id });
  if (state.db.activeId === conn.id) state.db.activeId = null;
  closeDbModal();
}


function agentInfo(id) {
  if (!state.agents.length) return null;
  return state.agents.find(a => a.id === id)
    || state.agents.find(a => a.id === state.defaultAgent)
    || state.agents[0];
}
function modelsForAgent(id) { return agentInfo(id)?.models?.length ? agentInfo(id).models : [""]; }
function presetsForAgent(id) { return agentInfo(id)?.presets?.length ? agentInfo(id).presets : [""]; }
function agentLabel(id) { return agentInfo(id)?.label || id || "Agent"; }
function composerModelValue() {
  return els.modelCustom && !els.modelCustom.classList.contains("hidden") ? els.modelCustom.value.trim() : (els.model ? els.model.value : "");
}
function syncComposerAgent() {
  if (state.composerAgent && state.agents.length && !state.agents.some(a => a.id === state.composerAgent)) state.composerAgent = null;
  const s = active();
  const agentId = s?.agent || state.composerAgent || state.defaultAgent;
  const agent = agentInfo(agentId);
  state.models = agent?.models?.length ? [...agent.models] : [""];
  state.presets = agent?.presets?.length ? [...agent.presets] : [""];
  if (els.agent) {
    const agents = state.agents.length ? state.agents : [{ id: agent?.id || state.defaultAgent || "open", label: agentLabel(agent?.id || state.defaultAgent || "open") }];
    els.agent.innerHTML = agents.map(a => `<option value="${esc(a.id)}">${esc(a.label)}${a.available === false ? " (not installed)" : ""}</option>`).join("");
    const wanted = agentId;
    els.agent.value = agents.some(a => a.id === wanted) ? wanted : (agents[0]?.id || wanted);
  }
  const hasModels = state.models.some(v => v);
  if (els.model) {
    els.model.innerHTML = state.models.map(option).join("");
    els.model.disabled = agent?.capabilities?.modelFlag === false;
    els.model.classList.toggle("hidden", !hasModels);
  }
  if (els.modelCustom) {
    els.modelCustom.classList.toggle("hidden", hasModels);
    els.modelCustom.disabled = agent?.capabilities?.modelFlag === false;
    if (!hasModels && s?.model) els.modelCustom.value = s.model;
    else if (hasModels) els.modelCustom.value = "";
  }
  if (els.preset) {
    els.preset.innerHTML = state.presets.map(option).join("");
    const showPreset = agent?.capabilities?.presets !== false;
    els.preset.disabled = !showPreset;
    els.preset.parentElement?.classList.toggle("hidden", !showPreset);
  }
}
function renderAgentConfigHint(agent) {
  const hint = $("cfgAgentHint");
  if (!hint) return;
  if (!agent) { hint.textContent = ""; hint.className = "muted small"; return; }
  const caps = [];
  if (agent.capabilities?.streamText) caps.push("stream");
  if (agent.capabilities?.toolEvents) caps.push("tools");
  if (agent.capabilities?.diffEvents) caps.push("diffs");
  const status = agent.available === false ? "Not installed"
    : agent.available === true ? (agent.version ? `Available (${agent.version})` : "Available")
    : "Checking…";
  const base = `${agent.label} · ${status}${caps.length ? " · " + caps.join("/") : ""}. ${agent.installHint || ""}`;
  if (agent.available === false) {
    const help = `${base} Setup: docs/agent-cli-setup.md`;
    hint.className = "muted small error";
    hint.innerHTML = `<span>${esc(help)}</span> <button type="button" class="btn" id="cfgAgentCopyHint" style="margin-left:6px;padding:1px 6px;font-size:11px;line-height:1.4">Copy hint</button>`;
    const btn = $("cfgAgentCopyHint");
    if (btn) btn.onclick = (e) => { e.preventDefault(); e.stopPropagation(); copyText(agent.installHint || help); const old = btn.textContent; btn.textContent = "Copied"; setTimeout(() => { if (btn.isConnected) btn.textContent = old; }, 1200); };
  } else {
    hint.textContent = base;
    hint.className = "muted small";
  }
}
function currentConfigModelValue(agentId) {
  const agent = agentInfo(agentId);
  const hasModels = !!agent?.models?.some(v => v);
  const custom = $("cfgModelCustom");
  if (!hasModels && custom && !custom.classList.contains("hidden")) return custom.value.trim();
  return $("cfgModel").value || "";
}

function renderModelConfigHint(agent, note) {
  const hint = $("cfgModelHint");
  if (!hint) return;
  const parts = [];
  const count = (agent?.models || []).filter(Boolean).length;
  if (count) parts.push(`${count} model(s) tersedia`);
  else parts.push("Belum ada model terdeteksi; bisa refresh atau tambah manual.");
  if (note) parts.push(note);
  hint.textContent = parts.join(" · ");
}

function applyAgentToConfig(agentId, model, preset) {
  const agent = agentInfo(agentId);
  const modelList = (agent?.models || []).filter(Boolean);
  const presets = agent?.presets?.length ? agent.presets : [""];
  const hasModels = modelList.length > 0;
  const keepCustom = !hasModels ? (model || "") : "";
  $("cfgModel").innerHTML = (hasModels ? ["", ...modelList] : [""]).map(option).join("");
  $("cfgModel").value = hasModels && modelList.includes(model) ? model : "";
  $("cfgModel").disabled = agent?.capabilities?.modelFlag === false;
  $("cfgModel").classList.toggle("hidden", !hasModels);
  const custom = $("cfgModelCustom");
  if (custom) {
    custom.classList.toggle("hidden", hasModels);
    custom.disabled = agent?.capabilities?.modelFlag === false;
    custom.value = keepCustom;
  }
  $("cfgPreset").innerHTML = presets.map(option).join("");
  $("cfgPreset").value = presets.includes(preset) ? preset : "";
  const showPreset = agent?.capabilities?.presets !== false;
  $("cfgPreset").disabled = !showPreset;
  $("cfgPresetField")?.classList.toggle("hidden", !showPreset);
  renderAgentConfigHint(agent);
  renderModelConfigHint(agent);
}

/* ── Host → UI ───────────────────────────────────────────── */
function ensureMsg(sessionId, messageId) {
  let s = state.sessions.find(x => x.id === sessionId);
  if (!s) { s = { id: sessionId, title: "Session", messages: [] }; state.sessions.unshift(s); }
  s.messages = s.messages || [];
  let m = s.messages.find(x => x.id === messageId);
  if (!m) { m = { id: messageId, role: "assistant", text: "", tools: [], diffs: [], time: time() }; s.messages.push(m); }
  return m;
}
function handleHostMessage(msg) {
  switch (msg.type) {
    case "init": {
      state.sessions = msg.sessions || [];
      if (isSessionWindow) {
        // A detached window always stays on the session it was opened for.
        state.activeId = state.sessions.some(s => s.id === detachedSessionId) ? detachedSessionId : null;
      } else {
        state.activeId = msg.activeSessionId || state.sessions[0]?.id || null;
      }
      state.agents = Array.isArray(msg.agents) ? msg.agents : state.agents;
      if (msg.defaultAgent) state.defaultAgent = msg.defaultAgent;
      state.models = msg.models?.length ? [...msg.models] : state.models;
      if (msg.presets?.length) state.presets = msg.presets;
      if (msg.skills?.length) state.skills = msg.skills;
      if (msg.personas?.length) state.personas = msg.personas;
      state.recent = msg.recentProjects || [];
      setCollab(msg.collab);
      syncComposerAgent();
      renderAll();
      break;
    }
    case "agentsUpdated":
      state.agents = Array.isArray(msg.agents) ? msg.agents : state.agents;
      if (msg.defaultAgent) state.defaultAgent = msg.defaultAgent;
      syncComposerAgent();
      if (active()) renderAll();
      if (!$("configModal").classList.contains("hidden")) {
        const s = active();
        const selected = populateAgentConfigSelect($("cfgAgent").value || s?.agent || state.defaultAgent);
        const keepModel = currentConfigModelValue(selected) || s?.model || "";
        applyAgentToConfig(selected, keepModel, $("cfgPreset").value || s?.preset);
      }
      break;
    case "agentModels": {
      if (msg.agent && Array.isArray(msg.models)) {
        const a = agentInfo(msg.agent);
        if (a) a.models = msg.models;
        else state.agents.push({ id: msg.agent, label: msg.agent, models: msg.models, presets: [], capabilities: {}, installHint: "" });
      }
      if (!$("configModal").classList.contains("hidden")) {
        const selected = populateAgentConfigSelect($("cfgAgent").value || msg.agent || state.defaultAgent);
        if (selected === msg.agent) {
          const manual = $("cfgModelManual");
          const added = manual && manual.value.trim() && (msg.manualModels || []).includes(manual.value.trim());
          if (added) manual.value = "";
          const keep = currentConfigModelValue(selected) || (added ? msg.manualModels[msg.manualModels.length - 1] : "");
          applyAgentToConfig(selected, keep, $("cfgPreset").value || "");
          renderModelConfigHint(agentInfo(selected), msg.models?.length ? "Model diperbarui." : "Agent tidak mengembalikan daftar model.");
        }
      }
      syncComposerAgent();
      break;
    }
    case "sessionConfigured": {
      const s = state.sessions.find(x => x.id === msg.sessionId);
      if (s) {
        if (msg.config) s.config = msg.config;
        if (msg.model !== undefined) s.model = msg.model;
        if (msg.preset !== undefined) s.preset = msg.preset;
        if (msg.agent) s.agent = msg.agent;
      }
      if (msg.config) closeConfig();
      renderAll();
      break;
    }
    case "workspaceOpened": {
      const rootChanged = state.root !== msg.root;
      state.root = msg.root; state.files = msg.files || []; state.context = msg.context || [];
      setCollab(msg.collab);
      state.teamAuth = { hasMembers: false, members: [], invites: [], me: null };
      const savedToken = loadMemberToken(msg.root);
      if (savedToken) post({ type: "authResume", token: savedToken });
      else post({ type: "getTeamAuth" });
      state.collapsed.clear(); state.openFile = null; state.openDiff = null; state.filter = "";
      els.treeFilter.value = "";
      els.preview.classList.add("hidden"); els.resizePreview.classList.add("hidden");
      resetEditor();
      syncPanelGrips();
      els.wsRoot.textContent = msg.root;
      els.wsRoot.parentElement.title = msg.root;
      els.wsName.textContent = rootName(msg.root) || "NO FOLDER OPENED";
      els.wsName.title = msg.root || "";
      els.openWsBtn.classList.add("has-project");
      if (rootChanged) {
        state.composerRefs = [];
        renderComposerRefs();
        resetSearchState();
      }
      pruneComposerRefs();
      renderTree();
      if (rootChanged) {
        state.git = blankGit();
        state.gitDrafts = {};
        els.gitBranchMenu.classList.add("hidden");
        showGitHint("");
        resetTerminalForWorkspace(msg.root);
      }
      els.abRun.disabled = false;
      setRunButton();
      renderGit();
      post({ type: "gitRefresh" });
      break;
    }
    case "workspaceFiles":
      state.files = msg.files || []; state.context = msg.context || [];
      pruneComposerRefs();
      renderTree();
      if (state.view === "team") renderTeam();
      if (state.view === "search" && state.search.query.trim()) queueSearch(0);
      if (state.openFile) post({ type: "readFile", rel: state.openFile });
      if (state.liveOn && (els.liveFrame.src || state.liveUrl)) {
        try { els.liveFrame.contentWindow?.location.reload(); }
        catch { if (els.liveFrame.src) els.liveFrame.src = els.liveFrame.src; else navigateLive(state.liveUrl); }
      }
      break;
    case "collabUpdated":
      setCollab(msg.collab);
      if (active()) renderAll();
      break;
    case "authState":
      setTeamAuth(msg);
      break;
    case "authRequired":
      if (state.root) saveMemberToken(state.root, "");
      setTeamAuth({ ...(state.teamAuth||{}), me: null, hasMembers: true });
      if (msg.message) showTeamHint(msg.message, "error");
      break;
    case "inviteCreated":
      if (msg.invite?.token) {
        const f = $("teamInviteToken"); if (f) f.value = msg.invite.token;
        const b = $("teamCopyInvite"); if (b) b.disabled = false;
        showTeamHint("Invite dibuat. Kirim token ke member.", "ok");
      }
      break;
    case "authJoined":
      if (state.root && msg.token) saveMemberToken(state.root, msg.token);
      setTeamAuth({ ...(state.teamAuth||{}), me: msg.me || null });
      if (msg.me) showTeamHint(`Bergabung sebagai ${msg.me.name}.`, "ok");
      post({ type: "getCollab" });
      break;
    case "agentMessage": {
      const s = state.sessions.find(x => x.id === msg.sessionId);
      if (!s || !msg.message) break;
      s.messages = s.messages || [];
      if (!s.messages.some(m => m.id === msg.message.id)) s.messages.push(msg.message);
      if (msg.sessionId === state.activeId) updateMessage(msg.message);
      renderTabs();
      break;
    }
    case "fileContent": {
      if (state.openFile !== msg.rel) break;
      state.previewTruncated = !!msg.truncated;
      renderPreview(msg.text, msg.rel);
      const mdPreview = langOf(msg.rel).id === "markdown" && state.mdView === "preview";
      state.editingFile = canEditFile() && !mdPreview;
      if (state.editingFile) { delete els.fileEditor.dataset.focused; els.fileEditor.value = state.previewText; syncEditorOverlay(); }
      syncEditorVisibility();
      revealSearchHit();
      const file = state.files.find(f => !f.dir && f.rel === msg.rel);
      els.statusSize.textContent = file ? fmtSize(file.size) : "";
      els.truncatedNote.textContent = "Preview truncated at 512 KB — open the file in your editor for the rest.";
      els.truncatedNote.classList.toggle("hidden", !msg.truncated);
      break;
    }
    case "workspaceEntry": {
      if (msg.action === "create" && msg.dir === false && msg.rel) openPreview(msg.rel);
      if (msg.action === "delete" && state.openFile
          && (state.openFile === msg.rel || state.openFile.startsWith(String(msg.rel) + "/"))) closePreview();
      if (msg.action === "rename" && state.openFile) {
        if (state.openFile === msg.from) openPreview(msg.to);
        else if (state.openFile.startsWith(String(msg.from) + "/")) closePreview();
      }
      if (state.selectedRel && msg.action === "delete"
          && (state.selectedRel === msg.rel || state.selectedRel.startsWith(String(msg.rel) + "/"))) state.selectedRel = "";
      if (state.selectedRel && msg.action === "rename" && state.selectedRel === msg.from) state.selectedRel = msg.to;
      if (msg.action === "update" && state.openFile === msg.rel) {
        markDirty(false);
        post({ type: "readFile", rel: state.openFile });
      }
      break;
    }
    case "searchResults": {
      if (msg.id !== state.search.gen) break;   // a newer query superseded this one
      state.search.pending = false;
      state.search.error = "";
      state.search.results = Array.isArray(msg.files) ? msg.files : [];
      state.search.total = Number(msg.total) || 0;
      state.search.truncated = !!msg.truncated;
      renderSearch();
      break;
    }
    case "searchError": {
      if (msg.id !== state.search.gen) break;
      state.search.pending = false;
      state.search.results = [];
      state.search.total = 0;
      state.search.truncated = false;
      state.search.error = msg.message || "Search failed.";
      renderSearch();
      break;
    }
    case "cliStatus":
      els.cliNote.textContent = msg.cliAvailable ? "open ✓" : "open ✕ demo";
      els.cliNote.className = "badge " + (msg.cliAvailable ? "badge-ok" : "badge-warn");
      els.cliNote.title = msg.cliAvailable ? "Open CLI detected" : "open not found on PATH — demo mode";
      break;
    case "terminalStarted": {
      const tab = termTab(msg.terminalId);
      if (!tab) break;
      tab.alive = true;
      state.terminal.cwd = msg.cwd || state.terminal.cwd || state.root || "";
      updateTermCwd();
      renderTermTabs();
      if (tab.pendingCommand) {
        const sendCommand = () => {
          if (!tab.pendingCommand) return;
          const command = tab.pendingCommand;
          tab.pendingCommand = "";
          if (tab.commandTimer) { clearTimeout(tab.commandTimer); tab.commandTimer = 0; }
          if (termTab(tab.id) === tab) post({ type: "terminalInput", terminalId: tab.id, data: command + "\r" });
        };
        tab._sendCommand = sendCommand;
        // Run the command once the shell is ready (first output) or after a fallback delay.
        tab.commandTimer = setTimeout(sendCommand, 800);
      }
      break;
    }
    case "terminalData": {
      const tab = termTab(msg.terminalId);
      if (!tab) break;
      tab.term?.write(msg.data || "");
      if (tab.pendingCommand && tab._sendCommand) tab._sendCommand();
      scanRunUrl(tab, msg.data || "");
      break;
    }
    case "terminalError": {
      const tab = termTab(msg.terminalId);
      if (!tab) break;
      tab.alive = false;
      tab.term?.write(`\r\n\x1b[31m[error] ${msg.message ?? "terminal failed"}\x1b[0m\r\n`);
      renderTermTabs();
      if (state.run.tabId === tab.id) {
        state.run.tabId = null;
        state.run.config = null;
        endRunLive();
      }
      break;
    }
    case "terminalExit": {
      const tab = termTab(msg.terminalId);
      if (!tab) break;
      tab.alive = false;
      tab.term?.write(`\r\n\x1b[90m[process exited with code ${msg.code}]\x1b[0m\r\n`);
      renderTermTabs();
      if (state.run.tabId === tab.id) {
        state.run.tabId = null;
        state.run.config = null;
        endRunLive();
      }
      break;
    }
    case "runConfig": {
      if (msg.id !== state.run.gen) break;   // a newer detection superseded this one
      state.run.pending = false;
      if (!msg.config) { failRun(msg.reason || "No run command detected."); break; }
      startRun(msg.config);
      break;
    }
    case "recentProjects":
      state.recent = msg.projects || [];
      if (recentMenuOpen()) renderRecentMenu();
      break;
    case "gitStatus": {
      const repos = Array.isArray(msg.repos) ? msg.repos : [];
      const ids = new Set(repos.map(r => r.id));
      for (const id of Object.keys(state.gitDrafts)) if (!ids.has(id)) delete state.gitDrafts[id];
      const selected = ids.has(state.git.selected) ? state.git.selected : (repos[0]?.id ?? "");
      state.git = { repo: !!msg.repo, loaded: true, repos, error: msg.error || null, selected };
      if (msg.error) showGitHint(msg.error, "error");
      else if (/…$/.test(els.gitHint.textContent)) showGitHint("");
      renderGit();
      break;
    }
    case "gitDiff":
      if (state.openDiff && state.openDiff.repo === msg.repo
        && state.openDiff.rel === msg.rel && state.openDiff.staged === !!msg.staged) {
        renderDiffView(msg);
      }
      break;
    case "gitCommitted": {
      const repo = state.git.repos.find(r => r.id === msg.repo);
      delete state.gitDrafts[msg.repo ?? ""];
      if (state.git.selected === (msg.repo ?? "")) els.gitMessage.value = "";
      showGitHint(`Committed ${repo?.name || msg.repo || ""} · ${msg.commit || ""}`
        + (msg.subject ? " · " + msg.subject : ""), "ok");
      renderGit();
      setTimeout(() => { if (els.gitHint.classList.contains("ok")) showGitHint(""); }, 6000);
      break;
    }
    case "gitBranches":
      if ((msg.repo ?? "") === state.git.selected) renderBranchMenu(msg.repo ?? "", msg.branches || []);
      break;
    case "gitError":
      showGitHint(msg.message || "Git command failed.", "error");
      if (state.openDiff && !els.preview.classList.contains("hidden")) {
        els.previewCode.innerHTML = `<div class="diff-empty">${esc(msg.message || "Git command failed.")}</div>`;
      }
      break;
    /* ── Databases ─────────────────────────────────────────── */
    case "dbConnections": {
      state.db.connections = Array.isArray(msg.connections) ? msg.connections : [];
      if (Array.isArray(msg.types) && msg.types.length) state.db.types = msg.types.map(String);
      const ids = new Set(state.db.connections.map(c => c.id));
      if (state.db.activeId && !ids.has(state.db.activeId)) state.db.activeId = null;
      if (!state.db.activeId) state.db.activeId = state.db.connections[0]?.id ?? null;
      for (const id of Object.keys(state.db.schemas)) {
        const c = state.db.connections.find(x => x.id === id);
        if (!c || !c.connected) delete state.db.schemas[id];
      }
      if (state.db.workbench && !state.db.activeId) hideDbWorkbench();
      const active = activeDbConn();
      if (active && active.connected && !state.db.schemas[active.id]) post({ type: "dbSchema", id: active.id });
      ensureDbTypes();
      renderDb();
      break;
    }
    case "dbConnectionSaved": {
      closeDbModal();
      if (msg.connection?.id) {
        state.db.activeId = msg.connection.id;
        showDbHint(`Saved “${msg.connection.name}”.`);
        post({ type: "dbConnect", id: msg.connection.id });
      }
      break;
    }
    case "dbTestResult": {
      const detail = msg.serverVersion ? ` ${msg.serverVersion}` : "";
      const text = (msg.ok ? "✓ " : "✕ ") + (msg.message || (msg.ok ? "Connected." : "Connection failed.")) + (msg.ok ? detail : "");
      if (!$("dbModal").classList.contains("hidden")) showDbModalHint(text, msg.ok ? "ok" : "error");
      else showDbHint(text, msg.ok ? "ok" : "error");
      break;
    }
    case "dbConnected": {
      state.db.activeId = msg.id || state.db.activeId;
      state.db.schemas[msg.id] = {
        objects: Array.isArray(msg.objects) ? msg.objects : [],
        serverVersion: msg.serverVersion || "",
        database: msg.database || "",
        databases: Array.isArray(msg.databases) ? msg.databases : [],
      };
      state.db.expanded[msg.id] = state.db.expanded[msg.id] || new Set();
      if (state.db.workbench && state.db.activeId === msg.id) {
        els.dbWorkLabel.textContent = `${msg.connection?.name || activeDbConn()?.name || ""} · ${dbLabel(msg.connection?.type || activeDbConn()?.type)}`;
        els.dbWorkReadonly.classList.toggle("hidden", !msg.connection?.readOnly);
        els.dbRunBtn.disabled = false;
      }
      renderDb();
      break;
    }
    case "dbDisconnected": {
      delete state.db.schemas[msg.id];
      delete state.db.catalogTree[msg.id];
      if (state.db.switching === msg.id) state.db.switching = null;
      if (state.db.workbench && state.db.activeId === msg.id) {
        els.dbRunBtn.disabled = true;
        renderDbQueryStatus("Disconnected.", "error");
      }
      renderDb();
      break;
    }
    case "dbSchema": {
      const prev = state.db.schemas[msg.id];
      if (prev && msg.database && prev.database && prev.database !== msg.database) {
        state.db.expanded[msg.id] = new Set();
        if (state.db.activeId === msg.id) {
          state.db.result = null;
          state.db.error = "";
        }
      }
      state.db.schemas[msg.id] = {
        objects: Array.isArray(msg.objects) ? msg.objects : [],
        serverVersion: msg.serverVersion || "",
        database: msg.database || "",
        databases: Array.isArray(msg.databases) ? msg.databases : (prev?.databases || []),
      };
      renderDb();
      break;
    }
    case "dbCatalogObjects": {
      const tree = state.db.catalogTree[msg.id] || (state.db.catalogTree[msg.id] = {});
      const node = tree[msg.database] || (tree[msg.database] = {});
      node.pending = false;
      node.objects = Array.isArray(msg.objects) ? msg.objects : [];
      node.error = "";
      node.open = true;
      renderDb();
      break;
    }
    case "dbQueryResult": {
      if (msg.id !== state.db.activeId) break;
      if (msg.requestId !== undefined && msg.requestId !== null && msg.requestId !== state.db.gen) break;
      finishDbQuery(msg);
      break;
    }
    case "dbQueryError": {
      if (msg.id !== state.db.activeId) break;
      if (msg.requestId !== undefined && msg.requestId !== null && msg.requestId !== state.db.gen) break;
      finishDbQuery({ columns: [], rows: [], rowCount: 0, elapsedMs: 0, truncated: false, error: msg.message || "Query failed." });
      break;
    }
    case "dbError": {
      const text = msg.message || "Database error.";
      if (msg.id && state.db.catalogTree[msg.id]) {
        for (const node of Object.values(state.db.catalogTree[msg.id])) {
          if (node.pending) node.pending = false;
        }
      }
      if (!$("dbModal").classList.contains("hidden")) showDbModalHint(text, "error");
      else showDbHint(text, "error");
      if (msg.id && state.db.workbench && msg.id === state.db.activeId) {
        state.db.pending = false;
        finishDbQuery({ columns: [], rows: [], rowCount: 0, elapsedMs: 0, truncated: false, error: text });
      }
      break;
    }
    case "composioStatus": {
      const cx = state.db.composio;
      cx.known = true; cx.requested = false;
      cx.configured = msg.configured === true;
      if (!cx.configured) { cx.tools = []; cx.testing = false; cx.listing = false; }
      renderIntegrations();
      break;
    }
    case "composioTestResult": {
      state.db.composio.testing = false;
      if (msg.ok) showCxHint(msg.message || "Connected to Composio.", "ok");
      else showCxHint(msg.message || "Composio connection failed.", "error");
      renderIntegrations();
      break;
    }
    case "composioTools": {
      const cx = state.db.composio;
      cx.listing = false;
      cx.tools = Array.isArray(msg.tools) ? msg.tools : [];
      renderIntegrations();
      break;
    }
    case "composioError": {
      state.db.composio.testing = false;
      state.db.composio.listing = false;
      showCxHint(msg.message || "Composio error.", "error");
      renderIntegrations();
      break;
    }
    case "sessionCreated":
      if (!state.sessions.find(s => s.id === msg.session.id)) state.sessions.unshift(msg.session);
      if (!isSessionWindow) state.activeId = msg.session.id;
      renderAll();
      break;
    case "sessionsChanged":
      state.sessions = msg.sessions || [];
      if (isSessionWindow) {
        state.activeId = state.sessions.some(s => s.id === detachedSessionId) ? detachedSessionId : null;
      } else {
        if (msg.activeId !== undefined) state.activeId = msg.activeId;
        if (!state.sessions.some(s => s.id === state.activeId)) state.activeId = state.sessions[0]?.id ?? null;
      }
      renderAll();
      break;
    case "sessionConfigured": {
      const s = state.sessions.find(x => x.id === msg.sessionId);
      if (s) { s.config = msg.config; s.model = msg.model; }
      closeConfig(); renderAll();
      break;
    }
    case "streamStart": {
      const m = ensureMsg(msg.sessionId, msg.messageId);
      state.streaming.add(m.id); state.busy.add(msg.sessionId);
      if (msg.sessionId === state.activeId) updateMessage(m);
      renderTabs(); renderComposer(); renderOffice(); renderTeam();
      break;
    }
    case "token": {
      const m = ensureMsg(msg.sessionId, msg.messageId);
      m.text += msg.text || "";
      if (msg.sessionId === state.activeId) updateMessage(m);
      break;
    }
    case "toolCall": {
      const m = ensureMsg(msg.sessionId, msg.messageId);
      m.tools = m.tools || [];
      const i = m.tools.findIndex(t => t.id === msg.tool.id);
      if (i >= 0) m.tools[i] = msg.tool; else m.tools.push(msg.tool);
      if (msg.sessionId === state.activeId) updateMessage(m);
      renderOffice();
      break;
    }
    case "diff": {
      const m = ensureMsg(msg.sessionId, msg.messageId);
      (m.diffs = m.diffs || []).push(msg.diff);
      if (msg.sessionId === state.activeId) updateMessage(m);
      break;
    }
    case "streamEnd": {
      state.streaming.delete(msg.messageId);
      const s = state.sessions.find(x => x.id === msg.sessionId);
      const m = (s?.messages || []).find(x => x.id === msg.messageId);
      const runEnded = !(s?.messages || []).some(x => state.streaming.has(x.id));
      if (runEnded) {
        state.busy.delete(msg.sessionId);
        // Fallback refresh: reindex may land just after streamEnd, but ensure
        // open preview/live update once the agent run finishes.
        setTimeout(() => {
          if (state.openFile) post({ type: "readFile", rel: state.openFile });
          if (state.liveOn && (els.liveFrame.src || state.liveUrl)) {
            try { els.liveFrame.contentWindow?.location.reload(); }
            catch { if (els.liveFrame.src) els.liveFrame.src = els.liveFrame.src; else navigateLive(state.liveUrl); }
          }
        }, 900);
      }
      if (m && msg.sessionId === state.activeId) updateMessage(m);
      renderTabs(); renderComposer(); renderOffice(); renderTeam();
      break;
    }
    case "error": {
      const s = state.sessions.find(x => x.id === msg.sessionId);
      const m = (s?.messages || []).find(x => x.id === msg.messageId);
      if (m) {
        m.error = msg.message; state.streaming.delete(m.id);
        if (msg.sessionId === state.activeId) updateMessage(m);
      } else {
        if (state.view === "team") showTeamHint(msg.message, "error");
        flashError(msg.message);
      }
      renderTabs(); renderComposer(); renderOffice(); renderTeam();
      break;
    }
    case "conflictWarning": {
      const s = state.sessions.find(x => x.id === msg.sessionId);
      const m = (s?.messages || []).find(x => x.id === msg.messageId);
      if (m) {
        m.warning = msg.message;
        if (msg.sessionId === state.activeId) updateMessage(m);
      } else {
        flashError(msg.message);
      }
      renderTabs(); renderComposer(); renderOffice(); renderTeam();
      break;
    }
  }
}

function flashError(message) {
  const box = document.createElement("div");
  box.className = "error-box";
  box.textContent = message;
  els.messages.appendChild(box);
  els.messages.scrollTop = els.messages.scrollHeight;
  setTimeout(() => box.remove(), 8000);
}

/* ── Session config modal ────────────────────────────────── */
let cfgDraft = null;
const AVATAR_EMOJIS = ["🤖", "🦊", "🐙", "🦉", "🐝", "🐼", "🦄", "🚀", "🧠", "⚡", "🎨", "📚", "🔧", "🌿"];
let cfgAvatar = "";

function isImageAvatar(v) {
  return typeof v === "string" && v.startsWith("data:image/");
}
function avatarMarkup(value, hue, sizeClass, extraHtml = "") {
  const v = String(value || "");
  if (isImageAvatar(v)) {
    return `<span class="od-avatar avatar-img ${sizeClass||""}" style="--hue:${hue}"><img src="${esc(v)}" alt="avatar">${extraHtml}</span>`;
  }
  return `<span class="od-avatar${v ? " emoji" : ""} ${sizeClass||""}" style="--hue:${hue}">${esc(v)}${extraHtml}</span>`;
}
function openConfig() {
  const s = active();
  if (!s) return;
  s.config = s.config || { persona: "", instructions: "", skills: [], avatar: "" };
  cfgDraft = [...(s.config.skills || [])];
  cfgAvatar = s.config.avatar || "";
  $("cfgPersona").value = s.config.persona || "";
  $("personaList").innerHTML = state.personas.map(p => `<option value="${esc(p)}">`).join("");
  $("cfgInstructions").value = s.config.instructions || "";
  const agentId = populateAgentConfigSelect(s.agent || state.defaultAgent);
  applyAgentToConfig(agentId, s.model || "", s.preset || "");
  $("cfgAvatarFree").value = isImageAvatar(cfgAvatar) ? "" : (cfgAvatar || "");
  renderSkillChips();
  renderAvatarGrid();
  $("configModal").classList.remove("hidden");
  $("cfgPersona").focus();
}
function renderSkillChips() {
  const all = [...new Set([...state.skills, ...(cfgDraft || [])])];
  $("cfgSkills").innerHTML = all.map(k =>
    `<button type="button" class="skill-chip${(cfgDraft || []).includes(k) ? " on" : ""}" data-skill="${esc(k)}">${esc(k)}</button>`).join("");
  $("cfgSkills").querySelectorAll(".skill-chip").forEach(b => b.onclick = () => {
    const k = b.dataset.skill;
    const i = cfgDraft.indexOf(k);
    if (i >= 0) cfgDraft.splice(i, 1); else cfgDraft.push(k);
    b.classList.toggle("on");
  });
}
function renderAvatarGrid() {
  $("cfgAvatarGrid").innerHTML = AVATAR_EMOJIS.map(e =>
    `<button type="button" class="avatar-chip${cfgAvatar === e ? " on" : ""}" data-avatar="${esc(e)}" aria-label="Avatar ${esc(e)}">${esc(e)}</button>`).join("") +
    (isImageAvatar(cfgAvatar) ? `<button type="button" class="avatar-chip on" data-avatar="__image__" aria-label="Uploaded avatar"><img src="${esc(cfgAvatar)}" alt="avatar" style="width:100%;height:100%;object-fit:cover;border-radius:6px"></button>` : "");
  $("cfgAvatarGrid").querySelectorAll(".avatar-chip").forEach(b => b.onclick = () => {
    const e = b.dataset.avatar;
    if (e === "__image__") return;
    cfgAvatar = cfgAvatar === e ? "" : e;
    $("cfgAvatarFree").value = "";
    renderAvatarGrid();
    renderAvatarPreview();
  });
  renderAvatarPreview();
}
function renderAvatarPreview() {
  const p = $("cfgAvatarPreview");
  if (!p) return;
  if (isImageAvatar(cfgAvatar)) p.textContent = "Avatar: gambar upload (tersimpan di config session).";
  else if (cfgAvatar) p.textContent = `Avatar: ${cfgAvatar}`;
  else p.textContent = "Avatar: default inisial agent.";
}
function populateAgentConfigSelect(selectedId) {
  const sel = $("cfgAgent");
  if (!sel) return selectedId || state.defaultAgent || "open";
  const agents = state.agents.length ? state.agents : [{ id: selectedId || state.defaultAgent || "open", label: selectedId || state.defaultAgent || "Open" }];
  sel.innerHTML = agents.map(a => `<option value="${esc(a.id)}">${esc(a.label)}${a.available === false ? " (not installed)" : ""}</option>`).join("");
  const wanted = selectedId || state.defaultAgent || agents[0]?.id || "open";
  sel.value = agents.some(a => a.id === wanted) ? wanted : (agents[0]?.id || wanted);
  return sel.value || wanted;
}
function closeConfig() { $("configModal").classList.add("hidden"); cfgDraft = null; cfgAvatar = ""; const up=$("cfgAvatarUpload"); if(up) up.value=""; }

/* ── Inline rename ───────────────────────────────────────── */
function renameSession(s) {
  const idx = orderedSessions().indexOf(s);
  const node = els.tabs.children[idx]?.querySelector(".tab-title");
  if (!node) return;
  const input = document.createElement("input");
  input.value = s.title || "";
  input.style.cssText = "flex:1;min-width:0;width:110px;background:var(--bg);border:1px solid var(--accent);border-radius:4px;padding:1px 5px;font-size:12.5px;outline:none;color:var(--text)";
  node.replaceWith(input);
  input.focus(); input.select();
  let done = false;
  const commit = (save) => {
    if (done) return;
    done = true;
    const title = input.value.trim();
    if (save && title) { s.title = title; post({ type: "renameSession", sessionId: s.id, title }); }
    renderAll();
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(true); }
    else if (e.key === "Escape") { e.preventDefault(); commit(false); }
  };
  input.onblur = () => commit(true);
}

/* ── Composer ────────────────────────────────────────────── */
function send() {
  const text = els.input.value.trim();
  if (!text || activeBusy()) return;
  if (isSessionWindow && !active()) return;   // a session window never creates new sessions
  const refs = state.composerRefs.slice();
  let s = active();
  if (!s) { s = { id: uid("s"), title: "New session", agent: els.agent ? els.agent.value : state.defaultAgent, messages: [] }; state.sessions.unshift(s); state.activeId = s.id; }
  s.messages = s.messages || [];
  s.agent = els.agent ? els.agent.value : (s.agent || state.defaultAgent);
  const model = composerModelValue();
  s.model = model;
  if (els.preset) s.preset = els.preset.value;
  s.messages.push({ id: uid("m"), role: "user", text, refs, tools: [], diffs: [], time: time() });
  state.composerRefs = []; renderComposerRefs();
  els.input.value = ""; autoGrow(); renderAll();
  post({ type: "send", text, refs, agent: s.agent, model, preset: els.preset ? els.preset.value : "", sessionId: s.id });
}
function autoGrow() { els.input.style.height = "auto"; els.input.style.height = Math.min(els.input.scrollHeight, 180) + "px"; }

/* ── Resizable panels ────────────────────────────────────── */
function makeResizer(handle, opts) {
  if (!handle) return;
  const { onMove, onEnd } = opts;
  const axis = opts.axis === "y" ? "y" : "x";
  const pos = (e) => axis === "y" ? e.clientY : e.clientX;
  let dragging = false;
  const down = (e) => {
    dragging = true;
    handle.classList.add("dragging");
    document.body.classList.add(axis === "y" ? "resizing-row" : "resizing");
    try { handle.setPointerCapture?.(e.pointerId); } catch { /* pointer already gone */ }
    // Window-level listeners keep the drag alive even when pointer capture is
    // unavailable (some webviews) or the pointer leaves the 5px handle.
    window.addEventListener("pointermove", move, { passive: false });
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    e.preventDefault();
  };
  const move = (e) => {
    if (!dragging) return;
    onMove(pos(e));
    e.preventDefault();
  };
  const up = (e) => {
    if (!dragging) return;
    dragging = false;
    handle.classList.remove("dragging");
    document.body.classList.remove("resizing", "resizing-row");
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    try { handle.releasePointerCapture?.(e.pointerId); } catch { /* capture already lost */ }
    onEnd?.();
  };
  handle.addEventListener("pointerdown", down);
  // Keyboard resize for accessibility.
  const keyPos = () => axis === "y"
    ? (opts.keyboardPos?.() ?? handle.getBoundingClientRect().top)
    : (opts.keyboardPos?.() ?? handle.getBoundingClientRect().left);
  handle.addEventListener("keydown", (e) => {
    const step = e.shiftKey ? 40 : 12;
    if (axis === "y") {
      if (e.key === "ArrowUp") { onMove(keyPos() - step); e.preventDefault(); }
      if (e.key === "ArrowDown") { onMove(keyPos() + step); e.preventDefault(); }
      return;
    }
    if (e.key === "ArrowLeft") { onMove(keyPos() - step); e.preventDefault(); }
    if (e.key === "ArrowRight") { onMove(keyPos() + step); e.preventDefault(); }
  });
}
const root = document.documentElement;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const px = (v) => Math.round(v) + "px";
const chatPanel = $("chatPanel");

/* Editor width depends on which side it sits: right → measured from the right
   edge, left → measured from the sidebar edge. */
function previewWidthFromPointer(x) {
  return els.preview.classList.contains("hidden") ? null
    : document.body.classList.contains("editor-left")
      ? x - (els.sidebar.getBoundingClientRect().right)
      : window.innerWidth - x;
}
makeResizer(els.resizeSidebar, {
  onMove: (x) => root.style.setProperty("--sidebar-w", px(clamp(x - $("activityBar").getBoundingClientRect().left, 160, 520))),
  onEnd: () => saveLayout(),
});
makeResizer(els.resizePreview, {
  onMove: (x) => {
    const w = previewWidthFromPointer(x);
    if (w != null) root.style.setProperty("--preview-w", px(clamp(w, 260, window.innerWidth - 420)));
  },
  onEnd: () => saveLayout(),
});
makeResizer(els.resizeTerminal, {
  axis: "y",
  onMove: (y) => {
    const bottom = els.mainRow.getBoundingClientRect().bottom;
    root.style.setProperty("--terminal-h", px(clamp(bottom - y, 120, window.innerHeight - 220)));
  },
  onEnd: () => saveLayout(),
});
const dbQueryTop = () => els.dbQueryInput.getBoundingClientRect().top;
makeResizer(els.dbQueryResize, {
  axis: "y",
  keyboardPos: () => dbQueryTop() + els.dbQueryInput.getBoundingClientRect().height,
  onMove: (y) => {
    const max = Math.max(70, els.dbWorkbench.clientHeight - 120);
    const top = dbQueryTop();
    root.style.setProperty("--db-query-h", px(clamp(y - top, 70, max)));
  },
  onEnd: () => saveLayout(),
});
els.dbQueryResize?.addEventListener("dblclick", () => {
  root.style.removeProperty("--db-query-h");
  saveLayout();
});

/* ── Panel reorder (drag & drop chat ↔ editor) ───────────── */
const PANEL_ORDER_KEY = "opentui.panelOrder";
let panelOrder = "chat-first";     // "chat-first" = chat left/editor right

function applyPanelOrder(order, { animate = false, announce = false } = {}) {
  panelOrder = order === "editor-first" ? "editor-first" : "chat-first";
  document.body.classList.toggle("editor-left", panelOrder === "editor-first");
  if (animate) {
    const el = panelOrder === "editor-first" ? els.preview : chatPanel;
    el.classList.remove("panel-flash");
    void el.offsetWidth;             // restart the animation
    el.classList.add("panel-flash");
    setTimeout(() => el.classList.remove("panel-flash"), 700);
  }
  if (announce) {
    els.layoutAnnounce.textContent = panelOrder === "editor-first"
      ? "Editor moved to the left of AI chat."
      : "AI chat moved to the left of the editor.";
  }
  syncPanelGrips();
}
function updateGripLabels() {
  const leftIsEditor = panelOrder === "editor-first";
  const chatGrip = $("chatDrag"), editorGrip = $("editorDrag");
  chatGrip.title = `Drag to move AI chat — press ← / → (currently ${leftIsEditor ? "right" : "left"})`;
  editorGrip.title = `Drag to move editor — press ← / → (currently ${leftIsEditor ? "left" : "right"})`;
  chatGrip.setAttribute("aria-label", `Move AI chat panel. Currently on the ${leftIsEditor ? "right" : "left"}.`);
  editorGrip.setAttribute("aria-label", `Move editor panel. Currently on the ${leftIsEditor ? "left" : "right"}.`);
}
/** Reordering needs both panels visible; disable the grips until a file is open. */
function syncPanelGrips() {
  const editorClosed = els.preview.classList.contains("hidden");
  const chatClosed = els.chatPanel.classList.contains("hidden");
  const disabled = editorClosed || chatClosed;
  for (const id of ["chatDrag", "editorDrag"]) {
    const grip = $(id);
    grip.setAttribute("aria-disabled", String(disabled));
    grip.tabIndex = disabled ? -1 : 0;
  }
  if (chatClosed) {
    $("chatDrag").title = "Chat panel is closed — reopen it with Ctrl/Cmd+Shift+C";
    $("editorDrag").title = "Chat panel is closed — reopen it with Ctrl/Cmd+Shift+C";
  } else if (editorClosed) {
    $("chatDrag").title = "Open a file to enable panel reordering";
    $("editorDrag").title = "Open a file to enable panel reordering";
  } else {
    updateGripLabels();
  }
}
function savePanelOrder() {
  try { localStorage.setItem(PANEL_ORDER_KEY, panelOrder); } catch { /* storage may be blocked */ }
}

function movePanel(panel, side) {
  const desired = panel === "editor"
    ? (side === "left" ? "editor-first" : "chat-first")
    : (side === "left" ? "chat-first" : "editor-first");
  if (desired === panelOrder) return;
  applyPanelOrder(desired, { animate: true, announce: true });
  savePanelOrder();
}

function enablePanelDrag(handle, panel) {
  let drag = null;
  const endDrag = () => {
    if (!drag) return;
    const pointerId = drag.pointerId;
    drag = null;
    document.body.classList.remove("panel-dragging");
    els.dropLine.classList.add("hidden");
    document.querySelectorAll(".panel-drop-target").forEach(n => n.classList.remove("panel-drop-target"));
    try { handle.releasePointerCapture?.(pointerId); } catch { /* capture already lost */ }
  };
  const updateDrop = (e) => {
    const bodyRect = els.mainRow.getBoundingClientRect();
    const chatRect = chatPanel.getBoundingClientRect();
    const previewRect = els.preview.getBoundingClientRect();
    const editorVisible = !els.preview.classList.contains("hidden");
    // The movable track spans from the sidebar edge to the window edge.
    const left = editorVisible ? Math.min(chatRect.left, previewRect.left) : chatRect.left;
    const right = editorVisible ? Math.max(chatRect.right, previewRect.right) : chatRect.right;
    const side = e.clientX < (left + right) / 2 ? "left" : "right";
    const first = chatRect.left <= previewRect.left ? chatPanel : els.preview;
    const target = editorVisible ? (side === "left" ? first : first === chatPanel ? els.preview : chatPanel) : null;
    const targetIsDragged = target === (panel === "chat" ? chatPanel : els.preview);
    els.dropLine.classList.remove("hidden");
    els.dropLine.style.top = (bodyRect.top + 1) + "px";
    els.dropLine.style.bottom = (bodyRect.bottom - 1) + "px";
    els.dropLine.style.left = ((side === "left" ? left : right) - 1) + "px";
    document.querySelectorAll(".panel-drop-target").forEach(n => n.classList.remove("panel-drop-target"));
    if (target && !targetIsDragged) target.classList.add("panel-drop-target");
    drag.side = side;
    drag.valid = !!target && !targetIsDragged;
  };
  handle.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || els.preview.classList.contains("hidden")) return;
    drag = { pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, moved: false, side: null, valid: false };
    try { handle.setPointerCapture?.(e.pointerId); } catch { /* synthetic or stale pointer */ }
    e.preventDefault();
  });
  handle.addEventListener("pointermove", (e) => {
    if (!drag) return;
    if (!drag.moved && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 4) return;
    if (!drag.moved) { drag.moved = true; document.body.classList.add("panel-dragging"); }
    updateDrop(e);
  });
  handle.addEventListener("pointerup", () => {
    if (!drag) return;
    const { moved, side, valid } = drag;
    endDrag();
    if (moved && valid) movePanel(panel, side);
  });
  handle.addEventListener("pointercancel", endDrag);
  handle.addEventListener("lostpointercapture", endDrag);
  // Keyboard: arrows move this panel to the opposite side.
  handle.addEventListener("keydown", (e) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (els.preview.classList.contains("hidden")) return;
    e.preventDefault();
    e.stopPropagation();
    const currentSide = panel === "editor"
      ? (panelOrder === "editor-first" ? "left" : "right")
      : (panelOrder === "chat-first" ? "left" : "right");
    const targetSide = e.key === "ArrowLeft" ? "left" : "right";
    if (targetSide === currentSide) return;
    movePanel(panel, targetSide);
    handle.focus();
  });
}
enablePanelDrag($("chatDrag"), "chat");
enablePanelDrag($("editorDrag"), "editor");

const saveLayout = () => {
  try {
    localStorage.setItem("opentui.layout", JSON.stringify({
      sidebar: getComputedStyle(root).getPropertyValue("--sidebar-w").trim(),
      preview: getComputedStyle(root).getPropertyValue("--preview-w").trim(),
      terminal: getComputedStyle(root).getPropertyValue("--terminal-h").trim(),
      dbQuery: getComputedStyle(root).getPropertyValue("--db-query-h").trim(),
      panelOrder,
      chatClosed: state.chatClosed,
    }));
  } catch { /* storage may be blocked */ }
};
function restoreLayout() {
  try {
    const l = JSON.parse(localStorage.getItem("opentui.layout") || "null");
    if (l?.sidebar) root.style.setProperty("--sidebar-w", l.sidebar);
    if (l?.preview) root.style.setProperty("--preview-w", l.preview);
    if (l?.terminal) root.style.setProperty("--terminal-h", l.terminal);
    if (l?.dbQuery) root.style.setProperty("--db-query-h", l.dbQuery);
    if (l?.panelOrder) applyPanelOrder(l.panelOrder);
    toggleChatPanel(!!l?.chatClosed);
  } catch { /* ignore */ }
  try {
    const saved = localStorage.getItem(PANEL_ORDER_KEY);
    if (saved) applyPanelOrder(saved);
  } catch { /* ignore */ }
}

/* ── Wiring ──────────────────────────────────────────────── */
els.send.onclick = send;
els.stop.onclick = () => { const s = active(); if (s) post({ type: "stop", sessionId: s.id }); };
$("newSessionBtn").onclick = () => { if (!isSessionWindow) post({ type: "newSession", agent: els.agent?.value || undefined }); };
$("configBtn").onclick = openConfig;
$("renameBtn").onclick = () => { const s = active(); if (s) renameSession(s); };
$("deleteBtn").onclick = () => { const s = active(); if (s) post({ type: "deleteSession", sessionId: s.id }); };
$("closePreview").onclick = () => {
  if (state.liveOn) { closeLive(); return; }
  if (state.db.workbench) { hideDbWorkbench(); closePreview(); return; }
  closePreview();
};
els.mdPreviewBtn.onclick = () => setMdView("preview");
els.mdCodeBtn.onclick = () => setMdView("code");
els.codeInspect.onclick = () => setCodeInspect(!state.codeInspect);
els.previewCode.addEventListener("click", (e) => {
  if (!state.codeInspect || e.button !== 0) return;
  const target = e.target instanceof Element ? e.target.closest(".code-line") : null;
  if (!target || !els.previewCode.contains(target)) return;
  if (String(window.getSelection?.() || "").trim()) return;
  const lines = els.previewCode.querySelectorAll(".code-line");
  const line = Array.prototype.indexOf.call(lines, target) + 1;
  if (line > 0) pickCodeLine(line, e.shiftKey);
});
els.liveBtn.onclick = () => {
  if (!state.liveOn) { openLive(); return; }
  closeLive();
  if (state.liveReturnFile) { const rel = state.liveReturnFile; state.liveReturnFile = null; openPreview(rel); }
  else closePreview();
};
els.liveGo.onclick = () => navigateLive(els.liveUrl.value);
els.liveUrl.addEventListener("keydown", (e) => {
  if (e.key === "Enter") { e.preventDefault(); navigateLive(els.liveUrl.value); }
});
els.liveReload.onclick = () => {
  if (!state.liveUrl) return;
  try { els.liveFrame.contentWindow?.location.reload(); }
  catch { els.liveFrame.src = els.liveFrame.src; }   // cross-origin fallback
};
els.liveInspect.onclick = () => setLiveInspect(!state.liveInspect);
els.liveOpen.onclick = () => {
  const url = els.liveFrame.src || els.liveUrl.value;
  if (!url) { flashError("No preview URL yet."); return; }
  window.open(url, "_blank", "noopener");
};
els.liveFrame.addEventListener("load", () => { if (state.liveInspect) setLiveInspect(true); });
window.addEventListener("message", (e) => {
  const d = e.data;
  if (!d || d.source !== "opentui-live" || e.source !== els.liveFrame.contentWindow) return;
  if (d.type === "pick" && typeof d.selector === "string") {
    addDomRef(d.selector.slice(0, 512), typeof d.text === "string" ? d.text.slice(0, 160) : "");
  } else if (d.type === "inspectOff" && state.liveInspect) {
    state.liveInspect = false;
    els.liveInspect.classList.remove("active");
    els.liveInspect.setAttribute("aria-pressed", "false");
  }
});
for (const host of [els.previewMarkdown, els.messages]) {
  host.addEventListener("contextmenu", (e) => {
    const pre = e.target instanceof Element ? e.target.closest("pre") : null;
    if (!pre) return;
    e.preventDefault();
    e.stopPropagation();
    const code = pre.querySelector("code") || pre;
    const lang = [...code.classList].find(c => c.startsWith("language-"))?.slice(9) || "";
    showCodeBlockMenu(e.clientX, e.clientY, code.textContent || "", state.openFile || "", lang);
  });
}
els.previewMarkdown.addEventListener("click", (e) => {
  const link = e.target instanceof Element ? e.target.closest("a.md-file-link") : null;
  if (!link) return;
  e.preventDefault();
  const rel = link.dataset.rel;
  if (rel) openPreview(rel);
});
$("popOutBtn").onclick = () => { const s = active(); if (s) detachSession(s.id); };
$("dockBtn").onclick = () => window.close();
$("configClose").onclick = closeConfig;
$("cfgCancel").onclick = closeConfig;
$("cfgAgent")?.addEventListener("change", () => applyAgentToConfig($("cfgAgent").value, "", ""));
els.agent?.addEventListener("change", () => {
  const agentId = els.agent.value;
  state.composerAgent = agentId;
  const s = active();
  if (s) { s.agent = agentId; s.model = ""; s.preset = ""; }
  if (s?.id) post({ type: "configureSession", sessionId: s.id, agent: agentId, model: "", preset: "" });
  renderAll();
});
els.model?.addEventListener("change", () => {
  const s = active(); if (!s) return;
  s.model = composerModelValue();
  if (els.preset) s.preset = els.preset.value;
  post({ type: "configureSession", sessionId: s.id, agent: s.agent, model: s.model, preset: s.preset || "" });
});
els.modelCustom?.addEventListener("change", () => {
  const s = active(); if (!s) return;
  s.model = composerModelValue();
  post({ type: "configureSession", sessionId: s.id, agent: s.agent, model: s.model, preset: s.preset || "" });
});
els.preset?.addEventListener("change", () => {
  const s = active(); if (!s) return;
  s.preset = els.preset.value;
  post({ type: "configureSession", sessionId: s.id, agent: s.agent, model: composerModelValue(), preset: s.preset });
});
$("cfgSave").onclick = () => {
  const s = active();
  if (!s) return closeConfig();
  const agentId = $("cfgAgent")?.value;
  post({ type: "configureSession", sessionId: s.id,
    agent: agentId,
    preset: $("cfgPreset") ? $("cfgPreset").value : "",
    config: {
      persona: $("cfgPersona").value.trim(), instructions: $("cfgInstructions").value.trim(), skills: [...cfgDraft],
      avatar: cfgAvatar || $("cfgAvatarFree").value.trim(),
    },
    model: currentConfigModelValue(agentId) });
};
$("cfgAgent")?.addEventListener("change", () => {
  const agentId = $("cfgAgent").value;
  applyAgentToConfig(agentId, "", "");
  renderModelConfigHint(agentInfo(agentId), "Memuat model dari agent…");
  post({ type: "refreshAgentModels", agent: agentId });
});
$("cfgRefreshModels")?.addEventListener("click", (e) => {
  e.preventDefault();
  const agentId = $("cfgAgent")?.value || state.defaultAgent;
  renderModelConfigHint(agentInfo(agentId), "Memuat model dari agent…");
  post({ type: "refreshAgentModels", agent: agentId });
});
$("cfgAddModel")?.addEventListener("click", (e) => {
  e.preventDefault();
  const agentId = $("cfgAgent")?.value || state.defaultAgent;
  const model = $("cfgModelManual")?.value.trim();
  if (!model) { $("cfgModelManual")?.focus(); return; }
  post({ type: "addManualModel", agent: agentId, model });
});
$("cfgModelManual")?.addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  $("cfgAddModel")?.click();
});
$("configModal").addEventListener("click", (e) => { if (e.target === $("configModal")) closeConfig(); });
$("cfgAvatarFree").addEventListener("input", () => {
  const v = $("cfgAvatarFree").value.trim();
  if (v) cfgAvatar = v;
  else if (!isImageAvatar(cfgAvatar)) cfgAvatar = "";
  renderAvatarGrid();
});
$("cfgAvatarUploadBtn")?.addEventListener("click", (e) => { e.preventDefault(); $("cfgAvatarUpload")?.click(); });
$("cfgAvatarUpload")?.addEventListener("change", () => {
  const file = $("cfgAvatarUpload").files?.[0];
  if (!file) return;
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) { flashError("Avatar harus gambar PNG/JPG/WEBP/GIF."); return; }
  if (file.size > 256 * 1024) { flashError("Avatar image max 256KB."); $("cfgAvatarUpload").value = ""; return; }
  const reader = new FileReader();
  reader.onload = () => {
    const data = String(reader.result || "");
    if (!data.startsWith("data:image/")) { flashError("Gagal membaca gambar avatar."); return; }
    cfgAvatar = data;
    $("cfgAvatarFree").value = "";
    renderAvatarGrid();
    $("cfgAvatarUpload").value = "";
  };
  reader.onerror = () => { flashError("Gagal membaca file avatar."); };
  reader.readAsDataURL(file);
});
$("cfgAvatarClear")?.addEventListener("click", (e) => {
  e.preventDefault();
  cfgAvatar = "";
  if ($("cfgAvatarFree")) $("cfgAvatarFree").value = "";
  if ($("cfgAvatarUpload")) $("cfgAvatarUpload").value = "";
  renderAvatarGrid();
});
$("cfgSkillFree").addEventListener("keydown", (e) => {
  if (e.key !== "Enter") return;
  e.preventDefault();
  const k = $("cfgSkillFree").value.trim();
  if (!k) return;
  if (!cfgDraft.includes(k)) { cfgDraft.push(k); renderSkillChips(); }
  $("cfgSkillFree").value = "";
});

/* Explorer toolbar, filter and activity bar */
$("newFileBtn").onclick = () => newWorkspaceEntry(false);
$("newFolderBtn").onclick = () => newWorkspaceEntry(true);
function syncEditorOverlay() {
  if (!state.editingFile || !state.openFile) return;
  renderPreview(els.fileEditor.value, state.openFile);
  els.fileEditor.style.height = Math.max(els.editorBody.clientHeight, els.previewCode.scrollHeight) + "px";
  els.fileEditor.style.width = Math.max(els.editorBody.clientWidth, els.previewCode.scrollWidth) + "px";
}
els.fileEditor.addEventListener("input", () => { markDirty(true); syncEditorOverlay(); });
els.fileEditor.addEventListener("scroll", () => {
  els.editorBody.scrollTop = els.fileEditor.scrollTop;
  els.editorBody.scrollLeft = els.fileEditor.scrollLeft;
});
els.editorBody.addEventListener("mousedown", (e) => {
  if (!state.editingFile || state.previewTruncated) return;
  if (e.target === els.fileEditor) return;
  els.fileEditor.focus();
});
document.addEventListener("keydown", (e) => {
  if (!state.openFile || state.previewTruncated || state.liveOn || state.db.workbench) return;
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
    e.preventDefault(); e.stopPropagation(); saveEdit();
  }
}, true);
$("refreshTree").onclick = () => {
  if (state.view === "git") { post({ type: "gitRefresh" }); return; }
  if (state.view === "search") { queueSearch(0); return; }
  if (state.root) post({ type: "openWorkspace", dir: state.root });
};
$("collapseTree").onclick = () => {
  if (!state.root) return;
  const add = (node) => { for (const e of node.children.values()) { if (e.dir) { state.collapsed.add(e.path); add(e); } } };
  add(buildTree(state.files));
  renderTree();
};
els.treeFilter.addEventListener("input", () => { state.filter = els.treeFilter.value; renderTree(); });
els.treeFilter.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  e.preventDefault();
  e.stopPropagation(); // keep Esc from also closing the editor preview
  els.treeFilter.value = ""; state.filter = ""; renderTree();
  els.treeFilter.blur();
});
els.searchInput.addEventListener("input", () => queueSearch());
els.searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation(); // keep Esc from also closing the editor preview
    els.searchInput.value = "";
    queueSearch(0);
    els.searchInput.blur();
  } else if (e.key === "Enter") {
    e.preventDefault();
    clearTimeout(searchTimer);
    queueSearch(0);
  }
});
els.searchClear.onclick = () => {
  els.searchInput.value = "";
  queueSearch(0);
  els.searchInput.focus();
};
function toggleSearchOption(key) {
  state.search[key] = !state.search[key];
  const buttons = { caseSensitive: els.searchCase, wholeWord: els.searchWord, regex: els.searchRegex };
  buttons[key].setAttribute("aria-pressed", String(state.search[key]));
  if (state.search.query.trim()) queueSearch(0);
}
els.searchCase.onclick = () => toggleSearchOption("caseSensitive");
els.searchWord.onclick = () => toggleSearchOption("wholeWord");
els.searchRegex.onclick = () => toggleSearchOption("regex");
$("abExplorer").onclick = () => setView("explorer", { toggle: true });
$("abSearch").onclick = () => {
  const opening = state.view !== "search" || els.sidebar.classList.contains("collapsed");
  setView("search", { toggle: true });
  if (opening) setTimeout(() => { els.searchInput.focus(); els.searchInput.select(); }, 0);
};
$("abOffice").onclick = () => setView("office", { toggle: true });
$("abTeam").onclick = () => setView("team", { toggle: true });
$("abGit").onclick = () => setView("git", { toggle: true });
$("abDb").onclick = () => setView("db", { toggle: true });
$("abIntegrations").onclick = () => setView("integrations", { toggle: true });
$("abSettings").onclick = () => openConfig();

/* Team board wiring */
els.teamPanel.addEventListener("click", onTeamClick);
els.teamTaskForm.addEventListener("submit", (e) => {
  e.preventDefault();
  const title = els.teamTaskInput.value.trim();
  if (!title) { els.teamTaskInput.focus(); return; }
  post({ type: "createTask", title });
  els.teamTaskInput.value = "";
});
els.teamNoteSend.onclick = () => {
  if (!state.activeId) { showTeamHint("Select a session before posting a note.", "error"); return; }
  const text = els.teamNoteInput.value.trim();
  if (!text) { els.teamNoteInput.focus(); return; }
  post({ type: "postNote", sessionId: state.activeId, kind: els.teamNoteKind.value, text });
  els.teamNoteInput.value = "";
};
els.teamNoteInput.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); els.teamNoteSend.click(); }
});
$("teamCreateInvite")?.addEventListener("click", () => {
  const inviteName = $("teamInviteName")?.value.trim() || "Member";
  const name = (state.teamAuth?.me?.name) || $("teamJoinName")?.value.trim() || "Owner";
  post({ type: "createInvite", inviteName, name });
});
$("teamCopyInvite")?.addEventListener("click", async () => {
  const token = $("teamInviteToken")?.value.trim();
  if (!token) return;
  try { await navigator.clipboard.writeText(token); showTeamHint("Invite token disalin.", "ok"); }
  catch { $("teamInviteToken")?.select(); document.execCommand("copy"); showTeamHint("Invite token disalin.", "ok"); }
});
$("teamJoinBtn")?.addEventListener("click", () => {
  const token = $("teamJoinToken")?.value.trim();
  const name = $("teamJoinName")?.value.trim() || "Member";
  if (!token) { showTeamHint("Invite token wajib diisi.", "error"); return; }
  post({ type: "acceptInvite", token, name });
});
function sendTeamMessage(broadcast) {
  if (!state.activeId) { showTeamHint("Select a session before messaging another agent.", "error"); return; }
  const text = els.teamMessageInput.value.trim();
  if (!text) { els.teamMessageInput.focus(); return; }
  const msg = { type: broadcast ? "broadcast" : "sendAgent", from: state.activeId, text };
  if (!broadcast) {
    const to = els.teamMessageTo.value;
    if (!to) { showTeamHint("No other agent to message.", "error"); return; }
    msg.to = to;
  }
  post(msg);
  els.teamMessageInput.value = "";
  showTeamHint(broadcast ? "Broadcast sent to the team." : "Message sent.", "ok");
}
els.teamMessageSend.onclick = () => sendTeamMessage(false);
els.teamMessageBroadcast.onclick = () => sendTeamMessage(true);
els.teamMessageInput.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); els.teamMessageSend.click(); }
});
els.teamClaimFile.onclick = () => {
  if (!state.activeId || !state.openFile) return;
  post({ type: "lockFile", sessionId: state.activeId, path: state.openFile });
};
$("closeSide").onclick = closeSidePanel;
$("closeChat").onclick = () => toggleChatPanel(true);

/* Databases wiring */
$("dbAddBtn").onclick = () => openDbModal();
$("dbRefreshBtn").onclick = () => {
  post({ type: "dbList" });
  post({ type: "composioStatus" });
  const c = activeDbConn();
  if (c && c.connected) post({ type: "dbSchema", id: c.id });
};
$("dbQueryBtn").onclick = () => {
  const c = activeDbConn();
  if (!c) { showDbHint("Select a connection first.", "error"); return; }
  openDbWorkbench(c.id);
};
$("dbModalClose").onclick = closeDbModal;
$("dbCancelBtn").onclick = closeDbModal;
$("dbSaveBtn").onclick = saveDbConnection;
$("dbTestBtn").onclick = testDbConnection;
$("dbDeleteBtn").onclick = () => deleteDbConnection(dbConn($("dbConnId").value) || activeDbConn());
$("dbModal").addEventListener("click", (e) => { if (e.target === $("dbModal")) closeDbModal(); });
let dbPrevType = "postgres";
$("dbType").addEventListener("change", () => {
  syncDbTypeFields(dbPrevType);
  dbPrevType = $("dbType").value;
});
$("dbPort").addEventListener("input", () => { dbPortTouched = true; });
$("dbFile").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); saveDbConnection(); } });
$("dbRunBtn").onclick = runDbQuery;
els.dbQueryInput.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); runDbQuery(); }
});
els.dbQueryInput.addEventListener("input", () => {
  const c = activeDbConn();
  if (c) state.db.sqlByConn[c.id] = els.dbQueryInput.value;
});

/* Source control wiring */
$("gitRefreshBtn")?.addEventListener("click", () => post({ type: "gitRefresh" }));
els.gitCommitBtn.onclick = commitGit;
els.gitStageAllBtn.onclick = () => {
  const repo = selectedRepo();
  if (!repo) return;
  showGitHint(`Staging all in ${repo.name}…`);
  post({ type: "gitStage", repo: repo.id, all: true });
};
els.gitMessage.addEventListener("input", () => {
  const repo = selectedRepo();
  if (repo) state.gitDrafts[repo.id] = els.gitMessage.value;
  updateGitButtons();
});
els.gitMessage.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") { e.preventDefault(); commitGit(); }
});
els.gitRepoSelect.onchange = () => {
  state.git.selected = els.gitRepoSelect.value;
  renderGit();
};
els.gitBranchBtn.onclick = () => {
  const repo = selectedRepo();
  if (!repo) return;
  if (els.gitBranchMenu.classList.contains("hidden")) {
    els.gitBranchMenu.classList.add("hidden");
    post({ type: "gitBranches", repo: repo.id });
  } else {
    els.gitBranchMenu.classList.add("hidden");
  }
};
document.addEventListener("pointerdown", (e) => {
  if (els.gitBranchMenu.classList.contains("hidden")) return;
  if (els.gitBranchMenu.contains(e.target) || els.gitBranchBtn.contains(e.target)) return;
  els.gitBranchMenu.classList.add("hidden");
});

/* Terminal wiring */
$("abTerminal").onclick = toggleTerminal;
$("termClose").onclick = closeTerminal;
$("termNew").onclick = newTerminal;
$("termClear").onclick = () => activeTermTab()?.term?.clear();
$("termRestart").onclick = restartTermTab;
if (window.ResizeObserver) {
  new ResizeObserver(() => fitTerm(activeTermTab())).observe(els.termHost);
}

/* Run project wiring: play starts (detect → run in a terminal tab), stop kills. */
els.abRun.onclick = () => {
  if (state.run.pending) return;
  if (state.run.running) stopRun(); else detectRun();
};

/* Open project: the workspace button toggles the recent-projects menu;
   "Open folder…" inside it uses the native picker on desktop, prompt on web. */
els.openWsBtn.onclick = () => {
  if (recentMenuOpen()) closeRecentMenu();
  else openRecentMenu();
};
document.addEventListener("pointerdown", (e) => {
  if (!recentMenuOpen()) return;
  if (els.recentMenu.contains(e.target) || els.openWsBtn.contains(e.target)) return;
  closeRecentMenu();
});
els.recentMenu.addEventListener("keydown", (e) => {
  if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
  const items = [...els.recentMenu.querySelectorAll(".recent-item")];
  if (!items.length) return;
  e.preventDefault();
  const idx = items.indexOf(document.activeElement);
  const next = e.key === "ArrowDown" ? (idx + 1) % items.length : (idx - 1 + items.length) % items.length;
  items[next].focus();
});

els.input.addEventListener("input", autoGrow);
els.input.addEventListener("keydown", (e) => {
  if (e.key === "Backspace" && !els.input.value && state.composerRefs.length) {
    e.preventDefault();
    state.composerRefs.pop();
    renderComposerRefs();
  } else if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
document.addEventListener("keydown", (e) => {
  const modalOpen = !$("configModal").classList.contains("hidden");
  const inTerminal = e.target instanceof Element && !!e.target.closest("#termHost");
  // Let the shell own Esc and line-editing keys while the terminal has focus.
  if (inTerminal && (e.key === "Escape"
    || ((e.ctrlKey || e.metaKey) && !e.shiftKey && ["k", "b"].includes(e.key.toLowerCase())))) return;
  if ((e.ctrlKey || e.metaKey) && (e.key === "`" || e.code === "Backquote")) {
    e.preventDefault();
    if (!isSessionWindow) { if (e.shiftKey) newTerminal(); else toggleTerminal(); }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "f") {
    e.preventDefault();
    if (!isSessionWindow) {
      if (state.view !== "search" || els.sidebar.classList.contains("collapsed")) setView("search");
      els.searchInput.focus();
      els.searchInput.select();
    }
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    if (!isSessionWindow) post({ type: "newSession", agent: els.agent?.value || undefined });
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "g") {
    e.preventDefault();
    if (!isSessionWindow) setView("git", { toggle: true });
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "d") {
    e.preventDefault();
    if (!isSessionWindow) setView("db", { toggle: true });
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
    e.preventDefault();
    if (!isSessionWindow) toggleSidebar();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "c") {
    e.preventDefault();
    if (!isSessionWindow) toggleChatPanel();
    return;
  }
  if (e.key === "Escape") {
    if (recentMenuOpen()) closeRecentMenu();
    else if (modalOpen) closeConfig();
    else if (activeBusy()) els.stop.click();
    else if (state.liveOn && state.liveInspect) setLiveInspect(false);
    else if (state.codeInspect) setCodeInspect(false);
    else if (state.liveOn) { closeLive(); }
    else if (state.db.workbench) { hideDbWorkbench(); closePreview(); }
    else if (state.openFile) closePreview();
    else if (!isSessionWindow && !els.sidebar.classList.contains("collapsed")) toggleSidebar();
  }
});
function toggleSidebar() {
  els.sidebar.classList.toggle("collapsed");
  updateView();
}

/** Hides or shows the AI chat panel; the remaining panels fill the row. */
function toggleChatPanel(force) {
  const closed = typeof force === "boolean" ? force : !state.chatClosed;
  state.chatClosed = closed;
  els.chatPanel.classList.toggle("hidden", closed);
  syncPanelGrips();
  try { localStorage.setItem("opentui.chatClosed", closed ? "1" : ""); } catch { /* ignore */ }
}

/** Closes the active sidebar panel (or the whole sidebar when in explorer view). */
function closeSidePanel() {
  if (!isSessionWindow && state.view !== "explorer") {
    state.view = "explorer";
    els.sidebar.classList.remove("collapsed");
    updateView();
    return;
  }
  els.sidebar.classList.add("collapsed");
  updateView();
}

ws.addEventListener("message", (e) => {
  let msg;
  try { msg = JSON.parse(e.data); } catch { return; }        // ignore non-JSON frames
  try { handleHostMessage(msg); }
  catch (err) { console.error("[OpenTUI] failed to handle", msg?.type, err); }  // never hide bugs
});
ws.addEventListener("open", () => { post({ type: "ready" }); post({ type: "dbList" }); });

restoreLayout();
restoreSessionOrder();
syncPanelGrips();
syncCodeInspectButton();
renderTree();
renderComposerRefs();
updateView();
renderSearch();
renderGit();
renderDb();
