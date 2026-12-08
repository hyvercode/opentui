# OpenTUI Workspace Protocol (web + desktop)

One contract, two parties: **UI** (workspace-ui) and **Host** (web server; the Electron
desktop app bundles the same server). The host owns the `open` CLI subprocesses via the
same `openProcess` module as the VS Code host (shared/protocol.md §3).

The workspace is a single project **directory** shared by all sessions — that is what
makes sessions "connected": every session's prompt is prefixed with the shared file
index, and agent-created files re-index the tree for all connected clients.

## 1. UI → Host (WebSocket JSON)

```jsonc
{ "type": "ready" }
{ "type": "openWorkspace", "dir": "/path/to/project" }   // re-index; also re-opens
{ "type": "readFile", "rel": "src/app.ts" }              // preview (read-only, ≤512KB)
// Detect the project's run command (language/framework-aware). `id` is echoed
// so the UI can discard a superseded detection.
{ "type": "detectRun", "id": 3 }
// Workspace text search (case/whole-word/regex). `id` is echoed back so the UI
// can discard results from a superseded query. Binary files, .gitignored paths
// and files over 512KB are skipped; results stop at 500 matches.
{ "type": "search", "id": 7, "query": "app",
  "caseSensitive": false, "wholeWord": false, "regex": false }
// Markdown previews may load workspace-relative images over HTTP:
// GET /workspace/raw?rel=docs/img/diagram.png  (images only, ≤10MB, traversal-guarded)
{ "type": "newSession", "agent": "claude" } // agent optional; unknown ids fall back to the host default
{ "type": "deleteSession", "sessionId": "s_1719" }
{ "type": "renameSession", "sessionId": "s_1719", "title": "Auth refactor" }
{ "type": "send", "text": "fix the flaky test", "model": "", "preset": "", "sessionId": "s_1719",
  "refs": [{ "path": "src/app.ts", "kind": "file" }, { "path": "docs/", "kind": "folder" }] }
// refs are optional: file/folder paths must exist in the indexed tree (folders end
// with "/"). `kind: "dom"` refs are CSS selectors picked from the live preview —
// sanitized, not tree-validated; `label` carries the element's visible text.
// `kind: "code"` refs point at a line/range in an indexed text file (`line`,
// optional `endLine`, optional `symbol`); the host re-reads the file and adds only
// a small snippet (picked lines marked ">") to the prompt. The host validates and
// limits every ref, stores it on the user message and puts a focus section into
// the prompt.
{ "type": "stop", "sessionId": "s_1719" }

// Per-session config: persona, skills, standing instructions, agent, model, preset.
// `avatar` is an optional emoji shown on the session's Virtual Office desk.
{ "type": "configureSession", "sessionId": "s_1719", "agent": "open", "model": "open-spark-1.3", "preset": "",
  "config": { "persona": "Reviewer", "instructions": "always run the tests",
              "skills": ["testing", "code-review"], "avatar": "🦉" } }

// Continue an interrupted turn (Stop, token exhaustion, crash) from its handoff.
{ "type": "resumeSession", "sessionId": "s_1719" }

{ "type": "getSession", "sessionId": "s_1719" }          // inspect current state
// Truncate the transcript after `messageId` (keeps that message, deletes the rest).
// Rejected while the session is running; file changes are never rolled back.
{ "type": "revertChat", "sessionId": "s_1719", "messageId": "m_42" }

// Shared collaboration board (workspace-wide, persisted to
// <project>/.opentui/collab.json). Every mutation is broadcast back as
// `collabUpdated` to all connected tabs, including the author.
{ "type": "getCollab" }
{ "type": "postNote", "sessionId": "s_1719", "kind": "note|finding|handoff|blocker", "text": "…" }
{ "type": "createTask", "title": "Fix login", "owner": "s_1719"? }  // owner optional; used = doing
{ "type": "claimTask", "sessionId": "s_1719", "id": "task_ab12" }   // or { "title": "…" } to create+claim
{ "type": "completeTask", "sessionId": "s_1719", "id": "task_ab12" } // owner only
{ "type": "deleteTask", "sessionId": "s_1719", "id": "task_ab12" }   // owner only
{ "type": "lockFile", "sessionId": "s_1719", "path": "src/auth.ts" }   // existing workspace file
{ "type": "unlockFile", "sessionId": "s_1719", "path": "src/auth.ts" } // owner only

// Enforcement: a `send` whose file/folder/code refs touch a file claimed by
// another session is refused with an `error` before anything is recorded
// (own claims never block; DOM refs are selectors, not files). A run that
// still edits another session's claimed file (no refs attached) finishes but
// emits `conflictWarning` and records the overlap in its auto-handoff note.

// Direct messaging. `from` is optional (empty = the human operator). The host
// appends the message to the target transcript as a role:"agent" message and
// starts a run when the target is idle; a busy target keeps it queued until its
// current run ends. Each reply bumps `hop`; sends over the hop limit, duplicate
// payloads within 15s, and rapid repeat sends are rejected.
{ "type": "sendAgent", "from": "s_1719", "to": "s_1720", "text": "Please review src/auth.ts" }
{ "type": "broadcast", "from": "s_1719", "text": "All hands: auth is frozen" }

// Integrated terminal: each terminalId is a separate PTY (many per browser tab).
{ "type": "terminalStart", "terminalId": "t_42", "cols": 100, "rows": 30 }
{ "type": "terminalInput", "terminalId": "t_42", "data": "ls -la\r" }   // raw xterm keys
{ "type": "terminalResize", "terminalId": "t_42", "cols": 120, "rows": 40 }
{ "type": "terminalKill", "terminalId": "t_42" }         // terminate the shell

// Recent-projects history (app cache ~/.opentui, override OPENTUI_CACHE_DIR).
{ "type": "removeRecentProject", "dir": "/path/to/project" }
{ "type": "clearRecentProjects" }

// Source control (git). A workspace may contain several repositories; `repo`
// identifies one by its workspace-relative path ("" = workspace root, "proj1" =
// a nested project repo). File paths are relative to that repo. Mutations are serialized.
{ "type": "gitRefresh" }                                  // discover repos + fresh status
{ "type": "gitInit", "repo": "" }                         // git init in the workspace root
{ "type": "gitDiff", "repo": "proj1", "rel": "src/app.ts", "staged": false, "untracked": false }
{ "type": "gitStage", "repo": "proj1", "paths": ["src/app.ts"] }    // or { "all": true }
{ "type": "gitUnstage", "repo": "proj1", "paths": ["src/app.ts"] }  // or { "all": true }
{ "type": "gitCommit", "repo": "proj1", "message": "fix: …" }       // commits that repo's index
{ "type": "gitBranches", "repo": "proj1" }                          // list local branches
{ "type": "gitCheckout", "repo": "proj1", "branch": "feature" }     // switch branch

// Database connections. Configs are machine-local (~/.opentui/databases.json,
// mode 0600) and shared by every tab. Passwords are never echoed back; the UI
// only learns `hasPassword`. On update, omit `password` to keep the saved one.
{ "type": "dbList" }                                      // catalog + supported types
{ "type": "dbUpsertConnection", "connection": { "type": "postgres", "name": "Local",
  "host": "127.0.0.1", "port": 5432, "user": "me", "database": "app",
  "ssl": false, "readOnly": false, "agentAccess": false }, "password": "…" }    // id present = update
{ "type": "dbRemoveConnection", "id": "db_ab12" }
{ "type": "dbTestConnection", "connection": { … }, "password": "…" }   // probes a draft
{ "type": "dbConnect", "id": "db_ab12" }                  // opens a live handle + schema
{ "type": "dbDisconnect", "id": "db_ab12" }
{ "type": "dbSchema", "id": "db_ab12" }                   // refresh tables/collections
{ "type": "dbCatalogObjects", "id": "db_ab12", "database": "other" }  // lazy-load one catalog's objects
{ "type": "dbQuery", "id": "db_ab12", "requestId": 9, "sql": "SELECT …", "limit": 200 }
// SQLite uses "file" (absolute, or relative to the workspace root) instead of
// host/port. MongoDB queries are JSON: { "collection": "users", "filter": {}, "limit": 50 }
// (or { "collection": "users", "aggregate": [ … ] } / { "collection": "users", "count": true }).
// Read-only connections accept only SELECT/WITH/EXPLAIN/SHOW/DESCRIBE/PRAGMA
// (and find/aggregate/count for MongoDB); writes are rejected before reaching the driver.

// Composio managed tools. The API key is machine-local (~/.opentui/composio.json,
// mode 0600) and never leaves the host; agents reach tools through a loopback
// bridge guarded by a per-session token (`x-opentui-token` + `x-opentui-session`).
{ "type": "composioStatus" }                                  // → { configured: bool }
{ "type": "composioSetKey", "apiKey": "ak_…" }                 // stores the key, broadcasts status
{ "type": "composioClearKey" }                                // deletes the key, broadcasts status
{ "type": "composioTestKey" }                                 // → { ok, message } (lists 1 tool)
{ "type": "composioTools", "requestId": 9, "search": "gmail", "app": "gmail", "limit": 25 }
```

## 2. Host → UI

```jsonc
{ "type": "init", "sessions": [Session], "models": [""], "presets": [""],
  "defaultModel": "", "cliAvailable": true,
  "agents": [ProviderInfo], "defaultAgent": "open",
  "skills": ["code-review"], "personas": ["Reviewer"],
  "recentProjects": ["/path/to/project"] }               // app-cache history
{ "type": "agentsUpdated", "agents": [ProviderInfo], "defaultAgent": "open" } // async availability
{ "type": "recentProjects", "projects": ["/path/to/project"] }  // after any change
{ "type": "workspaceOpened", "root": "/path/to/project", "files": [File],
  "context": ["src/app.ts"] }
{ "type": "workspaceFiles", "files": [File], "context": ["src/app.ts"] }  // re-index after runs
{ "type": "fileContent", "rel": "src/app.ts", "text": "…", "truncated": false }
// Run detection reply. `config` is null with a `reason` when nothing matched.
{ "type": "runConfig", "id": 3, "config": {
  "command": "npm run dev", "framework": "Vite", "language": "Node.js",
  "source": "package.json", "url": "http://localhost:5173" } }
{ "type": "runConfig", "id": 4, "config": null, "reason": "No run command detected." }
// Search reply. `column` is 1-based within the (possibly clipped) `text`;
// `length` is the matched run length. `truncated` means the 500-match cap hit.
{ "type": "searchResults", "id": 7, "query": "app",
  "files": [{ "rel": "src/app.ts",
              "matches": [{ "line": 12, "column": 7, "length": 3, "text": "const app = 1;" }] }],
  "total": 1, "truncated": false }
{ "type": "searchError", "id": 8, "message": "Invalid regular expression: …" }
{ "type": "cliStatus", "cliAvailable": true }                            // advisory probe result
{ "type": "sessionCreated", "session": Session }
{ "type": "sessionsChanged", "sessions": [Session], "activeId": "s_1719" }
{ "type": "sessionConfigured", "sessionId": "s_1719", "config": SessionConfig, "model": "…" }
{ "type": "sessionState", "session": Session }                           // reply to getSession
{ "type": "streamStart" | "token" | "toolCall" | "diff" | "streamEnd" | "error",
  "sessionId": "s_1719", "messageId": "m_42", ... }   // same payload shapes as shared/protocol.md §2

// Shared collaboration board. Also included in `init` and `workspaceOpened`;
// broadcast after every board mutation and after run start/finish (live roster).
{ "type": "collabUpdated", "collab": {
  "version": 1, "updatedAt": 0,
  "tasks": [CollabTask], "notes": [CollabNote], "locks": [CollabLock],
  "messages": [CollabMessage], "agents": [CollabAgent] } }

// A direct/broadcast message was appended to a session transcript. The target
// run then follows as the usual streamStart → token → streamEnd sequence.
{ "type": "agentMessage", "sessionId": "s_1720", "message": {
  "id": "m_42", "role": "agent", "text": "Please review src/auth.ts",
  "from": "s_1719", "fromTitle": "Session 1", "tools": [], "diffs": [], "time": "10:42" } }

// A finished run edited a file claimed by another session. The UI attaches
// `message` to the finished assistant turn as a warning; tabs without that
// turn show it as a transient error instead.
{ "type": "conflictWarning", "sessionId": "s_1720", "messageId": "m_42",
  "files": [{ "rel": "src/auth.ts", "owner": "s_1719", "ownerTitle": "Session 1" }],
  "message": "Conflict warning: this run edited src/auth.ts (claimed by Session 1)." }

// Integrated terminal (raw bytes from the PTY owned by this tab).
{ "type": "terminalStarted", "terminalId": "t_42", "cwd": "/p", "shell": "/bin/zsh" }
{ "type": "terminalData", "terminalId": "t_42", "data": "total 8\n…" }
{ "type": "terminalError", "terminalId": "t_42", "message": "…" }
{ "type": "terminalExit", "terminalId": "t_42", "code": 0 }

// Source control (git). One status object carries every discovered repo.
// Broadcast after every mutation so all tabs stay in sync.
{ "type": "gitStatus", "repo": true, "repos": [GitRepo], "error": "…"? }
{ "type": "gitDiff", "repo": "proj1", "rel": "src/app.ts", "staged": false,
  "diff": "diff --git …" }
{ "type": "gitBranches", "repo": "proj1", "branches": ["main", "feature"] }
{ "type": "gitCommitted", "repo": "proj1", "commit": "a1b2c3d", "subject": "fix: …" }
{ "type": "gitError", "message": "…" }

// Databases. `connections` never carries passwords (`hasPassword` instead).
{ "type": "dbConnections", "connections": [DbConnectionInfo], "types": ["postgres", "mysql", "sqlite"] }
{ "type": "dbConnectionSaved", "connection": DbConnectionInfo }
{ "type": "dbTestResult", "id": "db_ab12", "requestId": 9, "ok": true,
  "message": "Connected to PostgreSQL.", "serverVersion": "PostgreSQL 16.2" }
{ "type": "dbConnected", "id": "db_ab12", "connection": DbConnectionInfo,
  "objects": [DbObject], "serverVersion": "…", "database": "app", "databases": [DbCatalog] }
{ "type": "dbDisconnected", "id": "db_ab12" }
{ "type": "dbSchema", "id": "db_ab12", "objects": [DbObject],
  "serverVersion": "…", "database": "app", "databases": [DbCatalog] }
{ "type": "dbCatalogObjects", "id": "db_ab12", "database": "other", "objects": [DbObject] }
{ "type": "dbCatalogUnavailable", "id": "db_ab12", "database": "other" }
{ "type": "dbQueryResult", "id": "db_ab12", "requestId": 9,
  "columns": ["id", "name"], "rows": [[1, "ann"]], "rowCount": 1,
  "elapsedMs": 4, "truncated": false, "message": "…"? }
{ "type": "dbQueryError", "id": "db_ab12", "requestId": 9, "message": "…" }
{ "type": "dbError", "id": "db_ab12", "message": "…" }

// Composio. The key itself is never sent to the UI — only its presence.
{ "type": "composioStatus", "configured": true }
{ "type": "composioTestResult", "ok": true, "message": "Connected to Composio." }
{ "type": "composioTools", "requestId": 9,
  "tools": [{ "slug": "GMAIL_SEND_EMAIL", "name": "Send email", "app": "gmail", "description": "…" }] }
{ "type": "composioError", "requestId": 9, "message": "…" }
```

```jsonc
// GitRepo { "id": "proj1", "name": "proj1", "root": "/workspace/proj1",
//           "branch": "main", "detached": false, "ahead": 0, "behind": 0,
//           "clean": false, "staged": [GitFile], "unstaged": [GitFile],
//           "untracked": [GitFile], "conflicted": [GitFile] }
//           id "" is the workspace root; nested repos are discovered up to 5 levels
//           (node_modules/.opentui/build dirs and .gitignored paths are skipped).
// GitFile { "rel": "src/app.ts", "status": "M", "origPath": "src/old.ts"? }
//          status: M modified · A added · D deleted · R renamed · C copied
//                  U untracked/conflict · T type changed
// DbConnectionInfo { "id", "name", "type": "postgres"|"mysql"|"mariadb"|"sqlserver"|"mongodb"|"sqlite",
//                    "label", "host", "port", "user", "database", "file", "ssl", "readOnly",
//                    "agentAccess", "hasPassword", "connected" }
// DbObject     { "name": "users", "schema"?: "public", "catalog"?: "app",
//                "kind": "table"|"view"|"collection",
//                "columns"?: [ { "name", "type", "nullable", "primary" } ] }
// DbCatalog    { "name": "app", "current"?: true, "system"?: true }   — every database on the server
```

```jsonc
// File          { "rel": "src/app.ts", "dir": false, "size": 1234 }
// SessionConfig { "persona": "Reviewer", "instructions": "…", "skills": ["testing"], "avatar": "🦉" }
// Session       { "id", "title", "model", "config": SessionConfig,
//                 "messages": [ { "id", "role", "text", "tools", "diffs",
//                                 "refs"?: [PathRef], "error"?, "interrupted"? } ],
//                 "updatedAt": 0 }
// PathRef       { "path": "src/app.ts" | "docs/" | "button#save",
//                 "kind": "file" | "folder" | "dom" | "code",
//                 "label"?: "Save", "line"?: 42, "endLine"?: 47,
//                 "symbol"?: "class `Card` › function `render`" }
// CollabTask    { "id", "title", "owner": "s_1719" | "", "status": "todo"|"doing"|"done",
//                 "createdAt", "updatedAt" }
// CollabNote    { "id", "sessionId", "sessionTitle", "kind": "note"|"finding"|"handoff"|"blocker",
//                 "text", "createdAt" }
// CollabLock    { "path": "src/auth.ts", "sessionId", "sessionTitle", "createdAt" }
// CollabMessage { "id", "from": "s_1719" | "" (operator), "fromTitle", "to": "s_1720",
//                 "text", "status": "queued"|"delivered", "hop": 1,
//                 "createdAt", "deliveredAt": 0 }
// CollabAgent   { "sessionId", "title", "persona", "status": "working"|"idle" }  // live roster
```

## 2a. Session memory & resume

Sessions (with their config and full transcript) are persisted to
`<project>/.opentui/sessions.json` inside the workspace, written atomically and
serialized so an older snapshot can never overwrite a newer one. `.opentui/` is
excluded from the file index and therefore from the shared context.

When a run is stopped or dies, the in-flight assistant turn is flagged
`interrupted: true` and keeps its partial output. `resumeSession` then:

1. finds the newest interrupted turn and its originating user task;
2. removes the dead turn from the transcript;
3. starts a new run whose prompt contains the persona/skills/instructions
   preamble, the shared context list, the original task and the partial
   transcript, plus an instruction to continue rather than restart.

That makes token exhaustion and dropped connections recoverable without
re-explaining the task.

## 2b. Integrated terminal

Every terminal tab is a real PTY (`node-pty`) rendered with `xterm.js`. The UI
sends raw keystrokes with `terminalInput` and viewport changes with
`terminalResize`, so colors, prompts, full-screen TUIs, `cd`, exported variables
and shell history behave exactly as in a native terminal. Multiple tabs can run
in parallel; `terminalId` is client-generated and the host only routes messages
for the socket that owns it, so one window never steals another's input.

The shell defaults to `$SHELL` (POSIX) or `cmd.exe` (Windows) and can be
overridden with `OPENTUI_SHELL`. Terminals are killed when the tab closes, when
`terminalKill` arrives, or when a different workspace is opened. If the native
`node-pty` module cannot load, the host reports `terminalError` instead of
crashing.

## 2c. Run project

The activity-bar play button asks the host for a run command with `detectRun`.
The host inspects manifests in the workspace root — `package.json` scripts
(including nested `apps/*`/`packages/*` packages and the lockfile-selected
package manager), `manage.py` / FastAPI / Flask / Streamlit, `go.mod`,
`Cargo.toml`, Maven/Gradle Spring Boot, `.csproj`, Composer/Laravel, Rails,
`Package.swift`, `pubspec.yaml`, `mix.exs`, or a bare `index.html` — and replies
with a `runConfig`.

The UI types that command into a dedicated integrated-terminal tab. When the
server prints a `localhost`/`127.0.0.1` URL, the editor automatically switches
to Live preview at that URL (routed through `/workspace/proxy/:port`). The play
button becomes a stop button while the run tab is alive; stopping kills the PTY.
Detection never invents arbitrary commands: it only uses the project's own
manifests and known entry points.

## 2d. Databases

The activity-bar **Databases** view (Ctrl/Cmd+Shift+D) manages connections to
**PostgreSQL**, **MySQL/MariaDB**, **Microsoft SQL Server**, **MongoDB** and
**SQLite**. Drivers (`pg`, `mysql2`, `mssql`, `mongodb`, `better-sqlite3`) are
required lazily: a missing package disables only that database type and reports a
clear install hint.

- **Connections** are machine-local, stored in `~/.opentui/databases.json`
  (mode 0600, atomic writes) and shared by every tab. The browser never receives
  passwords — only `hasPassword`; submitting an edit without a password keeps the
  saved secret.
- **Schema browsing** groups tables/views by schema (Postgres/SQL Server) and
  lists columns with type, nullability and primary-key markers. MongoDB
  collections are listed from `listCollections`.
- **All databases on the server** — the schema tree lists every catalog the
  server exposes (`pg_database` / `SHOW DATABASES` / `sys.databases` /
  `listDatabases`, capped at 200; system databases dimmed). Expanding a
  database lazy-loads its tables/collections (`dbCatalogObjects`): MySQL and
  SQL Server read metadata cross-database, MongoDB opens the database from the
  same client, and Postgres gets a dedicated per-catalog session. Queries
  spawned from a tree node carry that catalog (`dbQuery.database`) and are
  routed to the matching session, so any table on the server can be queried.
- **Query workbench** lives in the editor panel: a SQL editor (or MongoDB JSON
  for `find`/`aggregate`/`count`), a rows cap and a result grid. Results are
  capped to the requested limit and flagged `truncated`; values are JSON-safe
  (BigInt → string, Buffer → `0x…`, Date → ISO, ObjectId → hex).
- **Read-only mode** rejects writes before they reach the driver (SQL: only
  SELECT/WITH/EXPLAIN/SHOW/DESCRIBE/PRAGMA, single statement; MongoDB: only
  find/aggregate/count). SQLite additionally opens the file with `readonly`.
- **Agent access** is opt-in per connection (`agentAccess`). The host writes a
  credential-free `opentui-db` helper to `~/.opentui/bin`, prepends it to the
  spawned CLI's `PATH`, and exposes a loopback-only bridge guarded by
  `x-opentui-token`: `GET /agent-db/list`, `POST /agent-db/schema`,
  `POST /agent-db/query`. Agent queries are read-only, capped at 500 rows, and
  audited in `<workspace>/.opentui/agent-db.log`.
- **Composio tools** work the same way for managed integrations: the Integrations
  activity-bar view holds a Composio card (paste key → Test → Browse), the key stays in
  `~/.opentui/composio.json` (mode 0600), and agents get an `opentui-composio`
  helper (`list`, `execute`, `status`) on `PATH` plus prompt instructions.
  Bridge: `GET /agent-composio/status`, `GET /agent-composio/tools`,
  `POST /agent-composio/execute` (same local-only, per-session-token perimeter;
  executions are capped, cooldown-guarded and audited with redacted args in
  `<workspace>/.opentui/composio.log`).
- Switching workspaces closes live handles because relative SQLite paths resolve
  against the workspace root.

## 2e. Team collaboration

Sessions are separate CLI processes, so they coordinate only through the host's
workspace-wide board. It lives in `<project>/.opentui/collab.json` (atomic,
serialized writes) next to `sessions.json`; `.opentui/` stays out of the file
index and is injected into prompts explicitly instead.

- **Team roster** — every session plus its persona and live `working`/`idle`
  status. Not persisted; derived from the running processes on each broadcast.
- **Task board** — `todo` → `doing` → `done` tasks with an owner. Claiming is
  exclusive (another session's claim is rejected), and only the owner can
  complete or delete a claimed task.
- **Shared notes** — bounded notes (`note`/`finding`/`handoff`/`blocker`) visible
  to every agent's next prompt. A finished run automatically appends a `handoff`
  note with a short summary and the files it changed (duplicates are suppressed).
  Notes and direct messages are scrubbed of credentials before they are stored or
  injected (provider tokens, JWTs, `Authorization` headers, connection-string
  passwords, PEM private keys and `KEY=value` secrets become `[REDACTED]`).
- **File claims** — workspace-relative files locked by one session; claiming an
  already-claimed file, or releasing someone else's claim, is rejected.
- **Direct messaging** — `sendAgent` / `broadcast` append a `role:"agent"` message
  to the target transcript and immediately start a run when the target is idle.
  A busy target keeps the message `queued` and receives it after its current run
  ends. The message is also persisted in the board for the UI/audit trail.
  Every reply bumps the `hop` counter; messages over the hop limit (3), identical
  payloads within 15s, self-sends and sends less than 750ms apart are rejected,
  so two agents cannot ping-pong forever.

Every prompt gets a compact snapshot — at most 20 agents, 30 tasks, 12 newest
notes (500 chars each, one line) and 30 claims — so the board never floods the
model's context. Full transcripts are never shared. Example board:

```jsonc
{
  "version": 1,
  "updatedAt": 1700000000000,
  "tasks": [
    { "id": "task_1", "title": "Fix login", "owner": "s_2", "status": "doing",
      "createdAt": 1700000000000, "updatedAt": 1700000000000 }
  ],
  "notes": [
    { "id": "note_1", "sessionId": "s_2", "sessionTitle": "Session 2",
      "kind": "handoff", "text": "Login now validates tokens.\n\nFiles changed:\n- src/auth.ts",
      "createdAt": 1700000000000 }
  ],
  "locks": [
    { "path": "src/auth.ts", "sessionId": "s_2", "sessionTitle": "Session 2",
      "createdAt": 1700000000000 }
  ],
  "messages": [
    { "id": "msg_1", "from": "s_2", "fromTitle": "Session 2", "to": "s_3",
      "text": "Please review src/auth.ts", "status": "delivered", "hop": 1,
      "createdAt": 1700000000000, "deliveredAt": 1700000000100 }
  ]
}
```

Limits: 200 tasks, 200 notes, 500 locks, 200 messages, 200-char titles,
4000-char notes/messages, 3 message hops. Deleting a session releases its
claims, unassigns its tasks and drops its mailbox entries; renaming it updates
the titles on its notes and claims.

## 3. Host → CLI

Identical to shared/protocol.md §3 (`open exec --json [--model] [--preset] -- "<prompt>"`).
The prompt is composed by the host from the session config, so every run carries the
session's own behaviour:```
Persona: act as <persona>.
Skills to apply: <skill>, <skill>.
Standing instructions:
<instructions>

Context files: <shared workspace index>

<user text>            ← or the resume handoff (see §2a)
```

## 4. Server CLI flags / env

```
opentui-web [--port 7437] [--host 127.0.0.1] [--cli /path/to/open] [--model <id>] [--cwd /proj] [--no-open]
env: PORT, HOST, OPEN_CLI_PATH, OPEN_MODEL, OPENTUI_NO_OPEN=1, OPENTUI_CACHE_DIR,
     OPENTUI_SHELL (integrated terminal shell; default $SHELL)
```

The host binds to `127.0.0.1` by default because the integrated terminal can run
arbitrary commands; pass `--host 0.0.0.0` only on a trusted network.

`--cwd` is explicit startup intent: the workspace opens automatically when the
first client connects. The app cache lives in `~/.opentui` (recent-projects
history today; more caches later) and is written atomically.
