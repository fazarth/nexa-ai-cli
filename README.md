# `nexa-ai-cli`

Official fullscreen terminal coding agent & multi-tool auto-configurator for **[NEXA AI](https://nexagate.dev)** (`https://api.nexagate.dev/v1`).

[![npm version](https://img.shields.io/npm/v/nexa-ai-cli.svg)](https://www.npmjs.com/package/nexa-ai-cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

```bash
npm i -g nexa-ai-cli
# or run without installing:
npx nexa-ai-cli
```

## Features

1. **Fullscreen TUI Coding Agent (`nexa` / `nexa <model>`)**
   - Launch directly with `nexa` or `nexa deepseek-v4.1-flash` (`nexa code` also works as an alias).
   - Real-time SSE token and reasoning streaming with Markdown rendering, tables, syntax-highlighted code blocks, and colored unified diffs.
   - **Image & File Attachments**: Paste screenshots (`Alt+V`, `F3`, `/paste`, drag-and-drop image paths, `/attach <path>`, or `@screenshot.png`) and workspace files/folders (`Ctrl+P`, `/files`, `@src/app.ts`, `@src/`) directly into prompts.
   - **Project Switcher & Session Manager**: Switch workspaces (`Ctrl+O`, `/project`, `/cd <path>`, or `--cwd <path>`) and manage saved sessions across projects (`/sessions` to toggle Workspace / All Projects, rename with `Ctrl+R`, delete with `Del`, or `nexa sessions [--all]`).
   - **Token-Efficient Context**: Compact system prompt (~1.4k baseline tokens), lazy deferred MCP tool schemas (`mcp_search` / `mcp_call` when >8 MCP tools are connected), and automatic pruning of stale tool outputs.
   - **Built-in MCP Client (`/mcp`, `nexa mcp`)**: Auto-discovers and connects stdio & HTTP MCP servers from `.mcp.json`, `.nexa/mcp.json`, `~/.nexa/mcp.json`, `~/.claude.json`, and `~/.config/opencode/opencode.jsonc`.
   - **Skills System (`/skills`, `nexa skills`)**: Ships with built-in `antislop`, `ponytail`, `debugging`, `code-review`, `frontend-ui`, and `conventional-commit`, plus auto-discovers OpenCode, Claude, Agents, Gemini, and `.clinerules` skills.
   - **Auto-Compact Context (`/compact`)**: Automatically summarizes older turns at 78% of the model context window (`/compact auto on|off`).
   - **Full Coding Toolset**: `read_file`, `write_file`, `edit_file` (with `/undo`), `list_files`, `find_files`, `grep_search`, `run_command`, `web_fetch`, `use_skill`, and `todo_write`.
   - **Live Cost Bar**: Per-prompt cost, session spend, `/budget` cap, cache hit %, context usage, and tok/s.
   - **In-Terminal Top-Up (`/topup`, `nexa topup`)**: Choose a package or custom amount and complete QRIS payment right from the terminal.

2. **One-Command Multi-Tool Configurator (`nexa setup`)**
   - Automatically configures **OpenCode Desktop & CLI**, **Claude Code**, **OpenAI Codex CLI**, **Continue.dev**, **Aider**, **Zed Editor**, and **Goose CLI** with live NEXA models and automatic `.nexa-backup` snapshots.
   - Preview target paths with `nexa setup --list` or target specific tools with `nexa setup --only opencode,claude,zed`.

3. **Wallet & Catalog Inspector (`nexa balance`, `nexa usage`, `nexa models`)**
   - Inspect live balance, token usage, and search all live models served by `https://api.nexagate.dev/v1`.

## Quick Start

```bash
# 1. Authenticate with your NEXA API key (get one at https://nexagate.dev)
nexa login

# 2. Launch the TUI coding agent
nexa
nexa gemini-3.8-flash-high
nexa --model claude-sonnet-4.6 --budget 10000

# 3. Resume the last session or run one-shot with an image attachment
nexa --continue
nexa -p "review this UI screenshot" -i screenshot.png

# 4. Auto-configure external tools
nexa setup
nexa setup --only opencode,zed --model deepseek-v4.1-flash
nexa setup --list

# 5. Inspect MCP servers, skills, sessions, balance, and models
nexa mcp
nexa skills
nexa sessions --all
nexa balance
nexa models deepseek
```

## Keybindings & Slash Commands

| Shortcut / Command | Action |
|---|---|
| `Tab` | Cycle agent mode (`BUILD` -> `AUTO` -> `PLAN`) |
| `Ctrl+K` / `/model` | Open searchable live model picker (or `/model <id>`) |
| `Ctrl+O` / `/project` / `/cd <path>` | Browse & switch active workspace folder |
| `Ctrl+P` / `/files` | Search & attach workspace `@file` or `@folder/` |
| `Ctrl+V` / `Alt+V` / `F3` / `/paste` | Attach image from clipboard (`Alt+V` / `F3` recommended on Windows Terminal) |
| `Shift+Enter` / `Ctrl+Enter` / `Alt+Enter` / `Ctrl+J` | Insert newline in composer |
| `PgUp` / `PgDn` / Mouse Wheel | Scroll conversation history (`/mouse` toggles mouse tracking) |
| `Esc` | Abort active streaming or tool execution |
| `/mcp` | Inspect, connect/disconnect, or reload MCP servers |
| `/skills` | View and pin/unpin skills |
| `/compact` | Compact history now, or `/compact auto on|off` |
| `/budget <amount>` | Set session spend cap |
| `/undo` | Revert the last file edit/write by the agent |
| `/sessions` | Browse saved sessions (`Tab` Workspace/All, `Ctrl+R` rename, `Del` delete) |
| `/copy` | Copy last assistant reply to clipboard |
| `/thinking` (`Ctrl+T`) | Toggle reasoning/thinking block display |
| `/balance` | Refresh live wallet balance |
| `/topup [amount]` | Create payment invoice directly in terminal |
| `/exit` | Quit and print session summary |

## Environment Variables

- `NEXA_API_KEY`: Your API key (`sk-nxw-syn-...`).
- `NEXA_SITE_URL`: Override web base URL (default: `https://nexagate.dev`).
- `NEXA_API_BASE`: Override OpenAI-compatible API base URL (default: `https://nexagate.dev/v1`).

## Verify Model Authenticity

NEXA publishes a free, BYOK anti-masking verifier at [nexagate.dev/validator](https://nexagate.dev/validator) so you can independently verify model fingerprints on NEXA or any other OpenAI-compatible gateway.

## License

MIT © [NEXA AI / fazarth](https://nexagate.dev)
