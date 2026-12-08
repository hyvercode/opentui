# Changelog

## Unreleased

### Added
- Multi-agent web host support with per-session agent selection, adapter registry, and capability-aware UI (Open/Muse, OpenCode, Claude Code, Codex CLI [unverified], Ollama, Aider [text-only/unverified], Gemini CLI [unverified], Agy).
- Agent onboarding docs: `docs/agent-cli-setup.md` with install/login/model examples, status/capability notes, secrets guidance, and migration notes.
- `web/scripts/smoke-agents.js` and `npm run smoke:agents` to probe installed agent binaries (missing CLIs are skipped).
- Git diff fallback for agents without native diff events: captures a pre-run baseline and emits only run-time file diffs (excludes pre-existing dirty files, dedupes adapter diffs, caps patch/total size). Includes optional bounded non-git hash-snapshot fallback. Covered by `web/test/diffFallback.test.js`.
- Transport hardening in `web/src/agents/transport.ts`: bounded stdout line buffering/stderr/event counts, single terminal `done`, safer custom-runner completion, and process-group stop/kill behavior. Covered by `web/test/transport.test.js` and `web/test/transportEdge.test.js`.
- Transport edge/error coverage: `web/test/agents/edgeCases.test.js` for provider error/shape handling; `web/test/agents/integration.test.js` for fake-CLI/fake-HTTP adapter integration and stop behavior; VS Code vendored agent transport synced with web hardening and macOS `/usr/bin/open` demo-fallback behavior.
- In-app workspace session-config help for unavailable agents (setup path + copy install hint).
- Composio managed-tools bridge for agents (docs: `docs/composio-setup.md`). A dedicated Integrations activity-bar view holds a Composio card (paste key → Test → Browse); the key stays machine-local (`~/.opentui/composio.json`, mode 0600). Agents get an `opentui-composio` helper (`status`/`list`/`execute`) on `PATH` plus prompt instructions, served by loopback-only bridge routes with per-session HMAC tokens, slug/args validation, a 500 ms per-session execute cooldown, capped responses, and redacted audit entries in `<workspace>/.opentui/composio.log`. Covered by `web/test/composio.test.js` (Composio cloud fully stubbed).
- File-claim enforcement: a `send` whose file/folder/code references touch another session's claimed file is refused with an actionable error before anything is recorded (own claims never block); a run that still edits a claimed file emits a `conflictWarning` event, shows an inline warning on the finished turn (web, desktop, and IDE panels), and records the overlap in its auto-handoff note. Covered by `web/test/server.test.js`.

### Fixed
- Agent picker no longer snaps back to the default provider when changed before a session exists or while the async CLI probe refreshes the catalog; new sessions keep the selected agent (web/desktop and IDE UI).
- Switching agents no longer empties the Model control: providers with a CLI model catalogue now populate it dynamically, and providers without one get a free-text model override in the composer and session config (web/desktop and IDE UI).
- IntelliJ plugin no longer restricts compatibility to build `243.*`; `untilBuild` is unset so IC-252 and newer can load it. Fixed Kotlin sources that blocked building against 2025.2.

### Changed
- `README.md` updated with multi-agent architecture, supported-agent matrix/status, per-session agent/migration notes, `--agent`/`OPENTUI_AGENT`, secret handling guidance, and `smoke:agents` usage.
- `docs/multi-agent-cli-tasklist.md` updated to reflect completed Fase 5/7/8 items delivered in this pass.

### Migration / compatibility
- Existing sessions without `agent` default to `open` (Open/Muse); transcripts and existing model/preset data are preserved where valid.
- `open.cliPath` / `OPEN_CLI_PATH` / `--cli` remain supported for the default Open agent; per-agent overrides can be provided via `~/.opentui/agents.json` (paths/URLs only, no secrets).

### Security
- API keys and provider credentials must be supplied through each CLI's own env/config/login flow; OpenTUI session/config/protocol data must not store or log secrets.
- Agent database bridge hardening: fixed a read-only SQL gate bypass where backslash handling disagreed with the database about string boundaries (a `WITH … DELETE` hidden behind a phantom string passed as read-only); read-only connections now use the strict agent gate (blocks `SELECT … INTO`, CTE writes, locking reads) and MongoDB read-only connections reject write/code-execution operators; bridge tokens are HMAC-bound per session so they cannot be replayed under another session id; audit log entries redact credential-shaped query text.
