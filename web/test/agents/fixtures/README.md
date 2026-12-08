# Agent CLI output fixtures (Fase 0)

Real CLI output captured 2026-11-11 on macOS arm64, **redacted** (paths → `/WORKSPACE`
or `/HOME`, ids/states → `REDACTED-*`). Used by parser unit tests so they never need
the real CLI or network. When a CLI changes its stream format, re-capture and note
the new version here.

| File | Provider | CLI version | What it exercises |
|---|---|---|---|
| `open-msp.jsonl` | Open / Muse | 1.4.15-R8339.1 | full `muse exec --json` MSP stream (`run.output.delta`, `task.lifecycle.*`, `run.terminal.completed`, `run.usage`) via `--provider echo` |
| `open-text.txt` | Open / Muse | 1.4.15-R8339.1 | non-JSON text fallback |
| `open-legacy.jsonl` | Open / Muse | n/a | legacy `{type:...}` test protocol (token/tool/diff/done) |
| `opencode-run.jsonl` | OpenCode | 1.19.0 | `run --format json` text turn (`step_start`/`text`/`step_finish`), UTF-8 text |
| `opencode-tool.jsonl` | OpenCode | 1.19.0 | `tool` part with `state.status` running→completed (shape from binary schema) |
| `opencode-error.jsonl` | OpenCode | 1.19.0 | `{type:"error"}` event |
| `claude-stream.jsonl` | Claude Code | 2.1.295 | `system` init + `assistant` content + `result` (captured on a proxy that rejected the model → error path) |
| `agy-stream.jsonl` | Agy | 1.5.4 | `init` + `step_update` (`agent_response` text, `tool` read_file) + `result` |
| `agy-simple.jsonl` | Agy | 1.5.4 | `step_update` text delta + `result` |
| `ollama-chat.ndjson` | Ollama | 0.40.11 | HTTP `/api/chat` streaming NDJSON |
| `ollama-tool.json` | Ollama | 0.40.11 | `/api/chat` non-stream with `message.tool_calls` |

Capture commands and findings: see `docs/multi-agent-cli-tasklist.md` → **Fase 0**.
