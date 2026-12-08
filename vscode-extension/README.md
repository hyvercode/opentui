# OpenTUI — Open CLI (OpenCode-style)

OpenCode-style chat UI for the Open CLI (`open`) in VS Code: session sidebar, token-by-token streaming, inline tool calls, and a diff viewer.

## Install from file

1. In VS Code: **Extensions** view → `…` menu → **Install from VSIX…** → pick `opentui-0.1.0.vsix`.
2. Click the **Open** icon in the Activity Bar.

Or from a terminal: `code --install-extension opentui-0.1.0.vsix`

## Setup

The extension runs `open exec --json` per prompt (the CLI's headless one-shot mode). If `open` is not on your `PATH`, a clearly labelled demo stream is shown instead.

| Setting | Default | Description |
|---|---|---|
| `open.agent` (default agent), `open.cliPath` (Open binary override), `open.agentPaths` (per-agent paths) | `open` | Path to the Open CLI binary |
| `open.defaultModel` | *(empty)* | Model preselected in the composer; empty = CLI default |
| `open.cwd` | *(workspace root)* | Working directory for the `open` process |

Commands: **Open: New Session** · **Open: Focus Chat** · **Open: Stop Generation**.

Shortcuts in chat: `Enter` send · `Shift+Enter` newline · `Ctrl/Cmd+K` new session · `Esc` stop.
