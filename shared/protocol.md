# OpenTUI Protocol

One contract, three parties: **UI** (shared-ui), **Host** (VS Code extension or IntelliJ plugin), **CLI** (the `open` process). The UI never talks to the CLI directly.

## 1. UI → Host (user intent)

Sent via `postMessage` (VS Code) or the JCEF JS bridge (`window.openHost.post`, IntelliJ). The UI calls the single helper `hostPost(msg)` in `app.js`, so this shape is identical in both IDEs.

```jsonc
{ "type": "ready" }                                            // UI loaded, request initial state
{ "type": "send", "text": "fix the flaky test", "agent": "open", "model": "open-spark-1.3",
  "preset": "native-basic", "sessionId": "s_1719", "context": ["src/app.ts"] }
{ "type": "stop", "sessionId": "s_1719" }
{ "type": "newSession", "agent": "claude" }                      // agent optional
{ "type": "switchSession", "sessionId": "s_1719" }
{ "type": "deleteSession", "sessionId": "s_1719" }
{ "type": "renameSession", "sessionId": "s_1719", "title": "Auth refactor" }
{ "type": "pickFile" }                                          // host opens its native file picker
```
`agent` optional (defaults to host/session agent, backward compatible).

## 2. Host → UI (state + stream)

```jsonc
{ "type": "init", "sessions": [Session], "models": ["", "open-spark-1.3"],
  "presets": ["", "native-basic"], "defaultModel": "", "cliAvailable": true, "activeSessionId": "s_1719",
  "agents": [ProviderInfo], "defaultAgent": "open" }
{ "type": "agentsUpdated", "agents": [ProviderInfo], "defaultAgent": "open" } // async availability probe
{ "type": "sessionCreated", "session": Session }
{ "type": "streamStart", "sessionId": "s_1719", "messageId": "m_42" }
{ "type": "token", "sessionId": "s_1719", "messageId": "m_42", "text": "partial…" }
{ "type": "toolCall", "sessionId": "s_1719", "messageId": "m_42",
  "tool": { "id": "t1", "name": "edit_file", "input": "…", "output": "…", "status": "done" } }
{ "type": "diff", "sessionId": "s_1719", "messageId": "m_42",
  "diff": { "file": "src/app.ts", "patch": "@@ …" } }           // unified diff text
{ "type": "streamEnd", "sessionId": "s_1719", "messageId": "m_42" }
{ "type": "error", "sessionId": "s_1719", "message": "open exited with code 1" }
{ "type": "contextAdded", "files": ["src/app.ts"] }
```

```jsonc
// Session
{ "id": "s_1719", "title": "Fix flaky test", "agent": "open", "model": "open-spark-1.3",
  "messages": [ { "id": "m_1", "role": "user"|"assistant"|"agent", "text": "…",
                  "from": "s_1720", "fromTitle": "Session 2", // agent deliveries only
                  "tools": [Tool], "diffs": [Diff], "time": "09:41" } ] }
// ProviderInfo { "id","label","available?","version?","capabilities","models","presets","installHint" }
```

## 3. Host → CLI (the `open` subprocess)

The host spawns the CLI once per **prompt** (stateless, simple to stop = kill):

```
open exec --json [--model <model>] [--preset <preset>] -- <prompt>
```

- `exec` is the CLI's non-interactive one-shot command. Plain `open <prompt>` launches the
  interactive TUI and must not be used by the hosts.
- Prompt is passed as a single argv argument after `--`; `cwd` is the workspace/project root.
- `--preset` accepts only the CLI's built-in names (`native-basic`, `miniswe`, `empty`,
  `ac_orch`, `openai-apply-patch`); empty means the CLI's default agent configuration.
- `--model` is omitted when empty so the CLI uses its configured default.
- **Preferred:** `exec --json` emits line-delimited MSP records. The hosts read assistant text
  from `run.output.delta.payload.text`, the final answer from `run.terminal.*`, tool results
  from `tool.result`, and terminal failures from `run.terminal.failed.payload.reason`.
- **Fallback:** plain-text stdout is forwarded as `token` events, chunked as it arrives.
- stderr is surfaced as an `error` event only if the process exits non-zero.
- `stop` = `SIGTERM`, escalating to `SIGKILL` after 2s.
- **Demo fallback:** if the binary is missing/unspawnable, the host synthesizes a short
  canned stream (clearly badged "demo mode" in the UI) so the plugin is explorable without the CLI installed.
