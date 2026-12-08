# OpenTUI — AI coding agents in your IDE, OpenCode-style

OpenTUI brings AI coding CLIs into **VS Code**, **IntelliJ IDEA**, the **browser**, and the **desktop** with an [OpenCode](https://opencode.ai)-style interface: session sidebar, streaming chat, inline tool calls, and diff viewer — no terminal required.

All hosts share the **same web UIs** and **protocols**. The only difference is the thin native host that runs the selected agent CLI per prompt (default: **Open / Muse**, `open`).

```
OpenTUI/
├── shared-ui/            # Chat panel UI (used verbatim by both IDE plugins)
├── workspace-ui/         # AI Workspace UI (web + desktop): 3-panel layout
├── shared/               # Protocol docs (IDE protocol + workspace protocol)
├── vscode-extension/     # VS Code extension (TypeScript)
├── intellij-plugin/      # IntelliJ plugin (Kotlin, JCEF)
├── web/                  # Web host: Express + WebSocket bridge to agent CLIs
└── desktop/              # Electron shell around the web host
```

## How it works

```
┌─────────────┐  WebSocket /      ┌──────────────┐  stdio/HTTP (adapter-  ┌─────────┐
│  workspace-ui│  postMessage /   │  host         │  normalized events)    │  agent  │
│  shared-ui   │  JS bridge       │  web / desktop│ ───────────────────► │  CLI    │
│              │ ◄─────────────── │  / VS Code    │ ◄─────────────────── │         │
└─────────────┘  token/tool/diff  └──────────────┘  token/tool/diff     └─────────┘
```

1. You type a prompt and pick an agent, model, and preset (per session).
2. The host resolves the session's adapter and spawns the selected CLI headlessly (or uses an HTTP transport, e.g. Ollama).
3. Output streams back as canonical events; tool calls and file diffs render inline as collapsible blocks. Agents without native diff events use Git diff fallback for files changed during the run.
4. If the selected CLI is not installed, the host shows an actionable install hint. The **Open / Muse** adapter keeps a labelled demo stream when its binary is missing so the UI remains explorable offline.

## Supported agent CLIs

Agents run as external CLIs (one process per prompt). Install and sign in with each provider's own tooling; **OpenTUI never stores or logs API keys** (use provider env/config). See [docs/agent-cli-setup.md](docs/agent-cli-setup.md) for install/login/model examples and copyable commands.

| Agent | id | Status | Capabilities (typical) | Notes |
|---|---|---:|---|---|
| Open / Muse | `open` | stable | stream, tools, diffs | Default; demo fallback when binary missing. |
| OpenCode | `opencode` | beta | stream, tools, Git diff fallback | Dynamic models. |
| Claude Code | `claude` | beta | stream, tools, Git diff fallback | Verify auth/model for your environment. |
| Codex CLI | `codex` | unverified | stream/tools (candidate) | Requires real-binary verification. |
| Ollama | `ollama` | beta (text/tools partial) | stream, Git diff fallback | HTTP `/api/chat`; tools model-dependent. |
| Aider | `aider` | text-only, unverified | text, Git diff fallback | One-shot, no auto-commit. |
| Gemini CLI | `gemini` | unverified | candidate | Requires real-binary verification. |
| Agy | `agy` | beta | stream, tools, Git diff fallback | Dynamic models. |

- **Per-session agent:** choose in Session config (⚙). Existing sessions without `agent` default to `open` (migration-safe).
- **Binary overrides:** `~/.opentui/agents.json` (paths/URLs only), `--agent <id>`, `--cli <path>` / `OPEN_CLI_PATH` for the default Open agent, `OPENTUI_AGENT`.
- **Smoke check:** `cd web && npm run smoke:agents` (probes installed binaries, skips missing).


## AI Workspace (web + desktop) — v1

The IDE plugins host a single chat panel. The **AI Workspace** goes further: a three-panel
layout for working on a whole project.

- **Session tabs** — sessions live as tabs in the top bar (streaming indicator, inline rename, close); one click to switch, drag sideways to reorder, drag out of the tab bar (or use the pop-out button) to open the session in its own window
- **Session names are yours** — new sessions get a stable `Session N` title and only change when you rename them (double-click a tab); the first message no longer overwrites the title
- **Project explorer** — VS Code-style activity bar and collapsible folder tree with per-language file icons, quick filter, refresh and collapse-all actions; click a file to preview it
- **Workspace search** — the activity-bar Search view (Ctrl/Cmd+Shift+F) scans the indexed tree with case-sensitive, whole-word and regex toggles; results group by file with line snippets and matches highlighted, and clicking a hit opens the file at that line with the line highlighted (binary files, `.gitignored` paths and files over 512 KB are skipped; results cap at 500)
- **Point-to-chat context** — right-click any file or folder and choose *Add to chat* to attach it to the next message; removable chips sit above the composer (× or Backspace), the host validates every path against the indexed tree, and the prompt tells the model to focus on those paths
- **Virtual Office** — a dedicated activity-bar view turns every session into a desk on an office floor; working agents animate with live tool/status labels, idle agents stay dimmed, a badge shows how many are working, and clicking a desk switches to that session. Give each agent its own emoji avatar in session config (⚙)
- **Code inspect** — in the editor's code view, toggle **Inspect** (or press the code button) and click a line to attach it to the composer as a `path:line` chip; Shift-click extends the range. The host re-reads the file and sends only the picked lines plus a few lines of context, the nearest class/function/selector, and a note that the range was already inspected, so the agent can edit precisely without rereading whole files
- **Live browser preview** — the editor panel gains a *Live* mode: static sites are served same-origin from `/workspace/preview/`, and local dev servers (`localhost:5173` etc.) are auto-routed through a same-origin host proxy. **Inspect** highlights elements under the pointer; clicking one attaches its selector (e.g. `button#save`) plus visible text to the chat composer as a DOM reference chip — persisted like file refs, and the prompt tells the agent to target that exact element. Esc exits inspect
- **Resizable layout** — drag the explorer/chat/editor dividers (or use arrow keys when focused); sizes persist in `localStorage`
- **Per-session config** — persona, skills, standing instructions and model, edited per session (⚙ in the chat header) and persisted with the session
- **Team collaboration** — an activity-bar **Team** view with a live roster and status, a shared task board (claim, complete, delete with ownership rules), shared notes (note/finding/handoff/blocker) and exclusive file claims (a run whose file references touch another session's claim is refused; a run that still edits a claimed file raises a conflict warning and records it in its handoff note); every agent prompt carries a compact roster + task board + recent notes + claimed files, and a finished run auto-posts a handoff note with the files it changed. The board persists atomically in `<project>/.opentui/collab.json`
- **Direct messaging** — send a message to one teammate or broadcast to all from the Team view; the host appends it to the target transcript and starts a run immediately if the agent is idle, or queues it until the current run finishes. Hop limits, duplicate detection and a short cooldown stop agents from ping-ponging, and incoming messages render in the chat as a labelled agent message
- **Copy & revert per message** — hover any chat bubble for copy and revert actions; reverting truncates the transcript after that message so you can retry from an earlier point. Files on disk are left untouched, and reverting is refused while the session is still running
- **Session memory** — every session, its config and its transcript live in `<project>/.opentui/sessions.json`, written atomically; memory survives reloads, crashes and token exhaustion
- **Resume** — a stopped or interrupted run is flagged and keeps its partial output; **↻ Continue** restarts the work with a handoff (original task + partial transcript) instead of starting over
- **Shared context** — every session sees the same project directory and file index; a file
  created by session A is immediately in the tree and context of session B
- **Editor preview** — VS Code-style editor tab, breadcrumb path, line-number gutter, Dark+ syntax highlighting and status bar; `.md` files open in a sanitized Markdown preview (GFM tables/task lists, code blocks, relative links and workspace images) with a Preview/Code toggle; `.gitignore`-aware indexing, read-only preview up to 512 KB
- **Recent projects** — the workspace button opens a quick-open menu of previously opened folders (open, remove, clear); the history lives in the app cache `~/.opentui/recent-projects.json` and is shared by every window
- **App cache (`~/.opentui`)** — machine-local app state (recent projects today, more caches later), written atomically; override the location with `OPENTUI_CACHE_DIR`
- **Live re-index** — after every agent run the tree refreshes for all connected clients
- **Integrated terminal** — real PTY shells rendered with xterm.js, with multiple tabs (Ctrl/Cmd+backtick toggles, Ctrl/Cmd+Shift+backtick opens a tab), full-screen TUI support, resize and shell history
- **Run project** — the activity-bar play button detects the project type from its manifests (npm/pnpm/yarn/bun scripts for Vite/Next/Angular/CRA/SvelteKit/Astro/…, Django/FastAPI/Flask/Streamlit, Go, Rust, Spring Boot, .NET, Laravel/PHP, Rails, Swift, Flutter/Dart, Phoenix, static HTML), runs the matching command in a dedicated terminal tab, auto-opens Live preview when the server prints a `localhost` URL, and turns into a stop button while the app is running
- **Source Control** — the activity-bar Git view auto-discovers **every repo in the workspace** (root plus nested projects, up to 5 levels), shows each repo's branch/ahead-behind, staged, changed and untracked files, staged/unstaged diffs, stage/unstage (single or all), per-repo commit messages, init and branch switching (Ctrl/Cmd+Shift+G); status refreshes after every agent run
- **Databases** — the activity-bar Databases view (Ctrl/Cmd+Shift+D) connects to **PostgreSQL, MySQL/MariaDB, SQL Server, MongoDB and SQLite**, browses tables/views/collections and their columns in a **DBeaver-style tree** (every database on the server expands into its own tables), and runs queries in an editor-panel workbench with a result grid. Connections are machine-local (`~/.opentui/databases.json`, mode 0600, atomic writes), shared by every tab, and passwords never leave the host (`hasPassword` only; a blank password on edit keeps the saved one). Read-only connections reject writes before they reach the driver; SQLite can open files read-only. Per-connection **Allow agents (read-only)** exposes the connection to CLI agents through a loopback bridge and an `opentui-db` helper on `PATH` (no credentials in prompts, writes rejected, capped rows, audit in `.opentui/agent-db.log`). Drivers (`pg`, `mysql2`, `mssql`, `mongodb`, `better-sqlite3`) load lazily, so a missing package disables only that type. A separate activity-bar **Integrations** view hosts a **Composio** card: paste an API key (stored machine-local, mode 0600, never sent to browsers or agents) to give agents managed integration tools via an `opentui-composio` helper and a loopback bridge (`list`/`execute`, per-session tokens, capped responses, audited with redacted args)
- **Chat** — the same streaming/tool/diff experience as the IDE plugins

```bash
cd web
npm install && npm start          # → http://localhost:7437

# Options
npm start -- --port 7437 --agent open --cli /path/to/open --cwd /my/project --no-open
# --agent selects the default agent (or OPENTUI_AGENT); per-session choice lives in Session config (⚙)
# --cwd opens that project automatically when the first client connects
# --host defaults to 127.0.0.1 (the integrated terminal runs real commands)
# env: PORT, HOST, OPENTUI_AGENT, OPEN_CLI_PATH, OPEN_MODEL, OPENTUI_NO_OPEN=1, OPENTUI_CACHE_DIR, OPENTUI_SHELL
```

Probe installed agent CLIs: `npm run smoke:agents` (skips missing binaries).

The terminal is a native PTY (`node-pty`). `npm install` runs a postinstall step that
makes node-pty's `spawn-helper` executable and syncs the xterm.js assets into
`workspace-ui/vendor`; if no prebuilt binary exists for your platform, a C++ toolchain
is required to build it.

```bash
cd desktop
npm install && npm start          # Electron window around the same workspace
# native "Open project…" folder picker via the preload bridge
```

## VS Code — run it

```bash
cd vscode-extension
npm install
npm run compile        # tsc -> out/
npm test               # node:test suite for the open process bridge (demo fallback, streaming, stop)
# Press F5 in VS Code (Extension Development Host), then click the Open icon in the Activity Bar
# Or package it:  npx @vscode/vsce package
```

**Settings**

| Setting | Default | Description |
|---|---|---|
| `open.cliPath` | `open` | Path to the Open CLI binary |
| `open.defaultModel` | *(empty)* | Model preselected in the composer; empty = CLI default |
| `open.cwd` | *(workspace root)* | Working directory for the `open` process |

**Commands:** `Open: New Session` · `Open: Focus Chat` · `Open: Stop Generation` — also available from the Command Palette and the view title bar.

## IntelliJ IDEA — run it

Requires JDK 17+ and IntelliJ IDEA 2024.3+ (JCEF is bundled with the IDE). Sessions are persisted per project.

```bash
cd intellij-plugin
./gradlew runIde       # launches a sandbox IDE with the plugin loaded
./gradlew buildPlugin  # produces build/distributions/OpenTUI-*.zip

# Reuse an installed IntelliJ instead of downloading the platform:
./gradlew runIde -PuseLocalIde=true
```

Then open the **Open** tool window (right sidebar). Configure the CLI path under **Settings → Tools → Open**.
Chat sessions and the active session are persisted per project (`opentui-sessions.xml`).

## Features (v1)

- **Sessions** — create, switch, rename, reorder, delete, and pop a session out into its own window; persisted per workspace/project
- **Streaming chat** — token-by-token rendering with a live cursor, stop button
- **Tool calls** — collapsible blocks showing tool name, input, and output
- **Diff viewer** — inline unified diffs with +/- highlighting when the agent edits files
- **Model & preset picker** — in the composer, like OpenCode
- **Context chips** — attach the current file / selection with one click (`@file`) *IDE plugins*
- **Responsive drawer** — sessions become an overlay drawer in narrow panels *IDE plugins*
- **AI Workspace** — multi-session shared-context workspace with per-session persona/skills/instructions, persistent memory and resume-after-interruption *web + desktop*
- **Integrated terminal** — real node-pty shells in xterm.js tabs, with resize, clear/restart and a resizable bottom panel *web + desktop*
- **Keyboard** — `Enter` to send, `Shift+Enter` for newline, `Ctrl/Cmd+K` new session, `Ctrl/Cmd+B` toggle explorer, `Ctrl/Cmd+Shift+F` workspace search, `Ctrl/Cmd+Shift+D` databases, `Ctrl/Cmd+Shift+C` toggle chat panel, `Ctrl/Cmd+backtick` toggle terminal, `Ctrl/Cmd+Shift+backtick` new terminal tab, `Esc` to stop/close

## Protocol

- IDE plugins: [shared/protocol.md](shared/protocol.md)
- Web + desktop workspace: [shared/workspace-protocol.md](shared/workspace-protocol.md)
- Multi-agent CLI roadmap (Ollama, Claude, Codex, OpenCode, dll.): [docs/multi-agent-cli-tasklist.md](docs/multi-agent-cli-tasklist.md)

Adding a third IDE (Neovim, Zed, …) means implementing the IDE protocol's host side and reusing `shared-ui/` unchanged.

## License

MIT
