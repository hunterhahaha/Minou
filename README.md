<div align="center">

<img src="resources/minou.png" width="96" height="96" alt="Minou logo" />

# Minou

**A local-first coding agent with an Electron desktop workbench and a headless Node.js CLI.**

**English** · [简体中文](README.zh-CN.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](package.json)
[![Electron](https://img.shields.io/badge/Electron-Desktop-47848F?style=flat-square&logo=electron&logoColor=white)](package.json)
[![Status](https://img.shields.io/badge/Status-V1%20Active%20Development-orange?style=flat-square)](docs/project-overview.md)

[Features](#features) · [Supported Providers](#supported-providers) · [Quick Start](#quick-start) · [Headless CLI](#headless-cli) · [Architecture](#architecture) · [Local Storage](#local-storage) · [Documentation](#documentation)

</div>

---

Minou runs locally on your machine with your own model and search API keys. Both the **Electron desktop workbench** and the **headless Node.js CLI** share the same TypeScript runtime—unifying multi-protocol model streaming, concurrent tool scheduling, permissions and OS sandboxing, MCP connections, skills, project memory, and crash-resilient per-session JSONL event logs backed by SQLite metadata stores.

> [!NOTE]
> Minou is in active V1 development and currently runs from source (`private: true`). Packaged desktop installers are not yet available. Windows is the primary verified platform; macOS and Linux paths exist in parts of the codebase but have not been fully verified end-to-end.

## Features

### Desktop Workbench
- **Projects, Conversations & Archives:** Organize standalone chats (`default`) and multi-directory Projects, stream Markdown with collapsible thinking and tool execution blocks, queue follow-up messages (FIFO) while a run is active, interrupt tasks at any time, auto-name new conversations, and archive/restore chats (archiving or restoring a Team Router atomically updates all members in its Workspace).
- **Rich Composer with `@` File References:** Powered by Tiptap with ripgrep-backed `@` file mentions that expand to verified absolute paths and render as clickable inline file chips.
- **Interactive Agent Flows:** Answer clarifying questions via inline `ask_user` cards (single/multi-select or free text), track task steps via `update_plan`, and jump across long conversations using the floating message jump rail.
- **Integrated Split Workbench:** Resizable side panel alongside chat with tabs for:
  - Read-only **File Explorer & Previews** (syntax-highlighted code, rendered Markdown, raster images, and PDF via `pdfjs-dist`).
  - Per-turn **Patch Diff Viewer** for files modified by the agent.
  - **Embedded Web Browser** (`WebContentsView` with an isolated sandboxed session).
  - Live read-only **Team Member Transcripts**.
- **Developer Ergonomics & Customization:** Inspect and switch local Git branches (`git switch`), track context window usage and prompt cache hit rate, customize appearance (system/light/dark modes, theme presets and custom palettes, contrast, UI/code fonts, prose size, chat width, reduced motion), search conversations/projects (`Ctrl/Cmd+K`), toggle sidebar (`Ctrl/Cmd+B`), start a new chat (`Ctrl/Cmd+Shift+O`), open settings (`Ctrl/Cmd+,`), and configure system tray close behavior.

### Team Mode (Multi-Agent Collaboration)
- **Router and member sessions:** Start a Team conversation to create and close members, assign tasks or let members claim them, and track submissions and reviews as Workspace Issues.
- **Durable Issue notifications:** Directed notifications wake idle recipients immediately. Adjust the idle polling interval for unread Issues in **Settings → Team**.
- **Member history and recovery:** Open live read-only member transcripts or recover an interrupted member from the Router page. Members inherit the Router's sandbox and use model-based review for triggered approvals.

### Multi-Protocol & Multi-Vendor Model Gateway
- **Three Protocols:** Native support for **Anthropic Messages**, **OpenAI Chat Completions**, and **OpenAI Responses**.
- **Dedicated Vendor Adapters:** 11 vendor-specific adapters plus 3 generic protocol fallbacks handle vendor reasoning fields, configurable reasoning effort levels, native thinking / encrypted reasoning replay across turns, normalized token & cache usage accounting, and automatic retries (up to 3 attempts before first streamed output).
- **Presets & Custom Endpoints:** 21 built-in provider presets (including regional and Coding Plan endpoints), plus full support for custom providers, endpoints, headers, context windows, and output limits.

### Built-in Coding, Terminal & Web Tools

| Category | Tools | Highlights |
| --- | --- | --- |
| **Files** | `glob`, `grep`, `read`, `write`, `edit` | Bundled ripgrep search, line/column paginated reads with Unicode surrogate-pair safety, exact-match edits, per-turn diff tracking |
| **Shell & PTY** | `shell`, `shell_input` | System shell, persistent PTYs, and incremental UTF-8 output in 32 shared slots (with a Go-based Windows Job Object runner) |
| **Web** | `web_search`, `web_fetch` | Configurable search providers with JMESPath mapping; HTTP/HTTPS fetcher with 5-redirect cap, 5 MiB stream cap, HTML-to-Markdown conversion, and 32 KiB `tool_output/` overflow storage |
| **MCP** | `tool_search` (plus dynamically loaded remote tools) | STDIO and Streamable HTTP servers, BM25 search that auto-loads up to 8 matching tools within a 5% context-window token budget with LRU eviction and 60s catalog refresh |
| **Skills & Memory** | `skill_load` (file tools for memory) | Global and per-Project `SKILL.md` directories (Project overrides Global); cross-conversation `memory/` directory (`MEMORY.md` fixed baseline with diff/full sync + flat YAML leaf files + `_archive/`) |
| **Interaction, Permissions & Team** | `ask_user`, `update_plan`, `request_permissions`, `issue_list`, `issue_read`, `issue_create`, `issue_update_task`, `issue_manage_task`, `team_member_manage`, `team_member_list` | Desktop clarifying questions, task plans, durable session permission requests, and role-bound Workspace Issue & member tools in Team Mode |

Consecutive read-only tools (`glob`, `grep`, `read`, `skill_load`, `web_search`, `web_fetch`) are scheduled **concurrently** within the same round, while mutating, process, planning, Team, and dynamic MCP tools execute **exclusively** in order.

### Security, OS Sandboxing & Approvals
- **OS-Level Process Containment (Desktop):** Uses `@microsoft/mxc-sdk` for Windows 11 24H2+ `processcontainer` and Linux `bubblewrap` sandboxing. If startup probing fails, Minou enters blocked mode and requires explicit human approval (`unrestricted`) for native process execution. Configure MXC environment passing (`sdk-default` or `inherit-filtered` with built-in and custom excluded variables) in **Settings → MXC Sandbox**.
- **Per-Session & Per-Project Permission Policies:** New desktop conversations default to read-only workspace access with unlisted paths and process networking denied. Static Bash/PowerShell command analysis auto-allows verified read-only commands inside the sandbox, while `sessions/<group>/permissions.json` persists per-project Shell prefix/exact rules and MCP allow/deny/definition-hash (`SHA-256`) approvals. Models can request durable path/network grants via `request_permissions`, one-off `temporary` grants, or `unrestricted` commands (always requiring human confirmation).
- **Four Permission Modes:**

| Mode | Behavior |
| --- | --- |
| `sandbox-read-only` | Read-only within workspace roots (default on desktop); writes, out-of-root paths, and commands require approval or grants |
| `sandbox-full-access` | Read/write within workspace roots (default on CLI); out-of-root access, process execution, and MCP calls follow approval rules |
| `auto` | Workspace read/write boundary with independent **model-assisted approval review** for triggered requests (`unrestricted` still requires human approval) |
| `full-access` | Allows built-in file, process, and MCP operations without interactive approval prompts (project MCP `deny` rules still take precedence) |

- **Hardened Electron Boundary:** `contextIsolation: true`, `nodeIntegration: false`, trusted main-frame IPC origin validation, and external HTTP(S) links routed to the OS browser.

### Context Lifecycle & Crash Recovery
- **`AGENTS.md` & `MEMORY.md` Tracking:** Injects workspace `AGENTS.md` and project `MEMORY.md` as fixed baselines and appends incremental `context_update` diffs (or full snapshots when needed) when files change.
- **Automatic Context Compaction (Desktop):** Monitors token pressure before each step and generates a standalone summary checkpoint (`summary/start` → `summary/end`) with a folded MCP tool snapshot while preserving the full underlying log.
- **Per-Session JSONL Event Log:** Committed turns, content blocks, tool results, and file changes are stored in each session's `events.jsonl`, allowing session state, metadata, and interrupted turns to recover cleanly after restarts.

## Supported Providers

### Model Providers & Adapters

The provider database starts empty (**bring your own API key**). You can create providers from built-in presets or add any custom endpoint compatible with the three supported protocols.

| Vendor / Adapter | Adapter Protocols | Built-in Presets |
| --- | --- | --- |
| **Anthropic** | `anthropic_messages` | Anthropic (`anthropic_messages`) |
| **OpenAI** | `responses`, `chat_completions` | OpenAI (`responses`, `chat_completions`) |
| **DeepSeek** | `chat_completions`, `responses`, `anthropic_messages` | DeepSeek (`chat_completions`, `responses`, `anthropic_messages`) |
| **Alibaba Cloud Bailian (Qwen)** | `responses`, `chat_completions`, `anthropic_messages` | Beijing, Singapore, Virginia, Hong Kong (`chat_completions`, `anthropic_messages`) |
| **GLM (BigModel / Z.AI)** | `chat_completions`, `responses`, `anthropic_messages` | BigModel & Z.AI API (`chat_completions`), Coding Plan (`chat_completions`, `anthropic_messages`, `responses`) |
| **Kimi (Moonshot)** | `chat_completions` | CN & International API / Coding Plan (`chat_completions`) |
| **MiniMax** | `responses`, `chat_completions` | CN & International (`chat_completions`) |
| **Gemini** | `chat_completions` | Google AI Studio OpenAI-compatible endpoint (`chat_completions`) |
| **xAI** | `responses`, `chat_completions` | xAI (`responses`, `chat_completions`) |
| **OpenRouter** | `chat_completions` | OpenRouter (`chat_completions`) |
| **NVIDIA** | `chat_completions` | NVIDIA NIM (`chat_completions`) |
| **Generic Fallback** | `anthropic_messages`, `chat_completions`, `responses` | Any custom compatible provider |

### Web Search Providers

Configure and activate one search provider at a time in **Settings → Search** (backed by `.minou/web-search.sqlite`), with built-in templates for **Tavily**, **DeepSeek Search**, **Exa**, and **Bocha**.

## Quick Start

### Prerequisites
- **Node.js 24+** (required for built-in `node:sqlite`) and **npm**
- **Windows x64 / ARM64:** Go on `PATH` (Go 1.24+ recommended) to build the native Windows Shell runner (`resources/shell-runner/minou-shell-runner.exe`). `npm run dev`, `npm start`, `npm run build`, and `npm run build:cli` compile it automatically; run `npm run build:shell-runner` before executing Shell tests directly.
- A system shell (`pwsh`, `powershell`, or `cmd` on Windows; `bash`, `zsh`, or `sh` on Unix)

### Install & Launch Desktop App

```powershell
npm ci
npm start
```

- `npm start` builds the Windows Shell runner (when on Windows), main process, preload, CLI, and Vite renderer, then opens the Electron window.
- For UI development with Vite HMR, use `npm run dev` instead (main/preload changes still require restarting the command).

### First-Run Setup

1. Open **Settings → Models** (`Ctrl/Cmd+,`) and add a provider from a preset or custom configuration (protocol, endpoint, API key).
2. Add or verify models under that provider and choose a default model. Configure reasoning levels and request fields if supported.
3. *(Optional)* Configure **Appearance**, **Shell**, **MXC Sandbox**, **MCP**, **Skills**, **Search**, and **Team** settings.
4. Create or select a **Project** with its working directory (or use the default workspace), pick **Chat** or **Team Mode**, select a permission mode, and send your first task.

## Headless CLI

The CLI runs in a standalone Node.js process without Electron. Build it first, then configure a model in desktop Settings or with the CLI `provider` subcommands.

```powershell
npm run build:cli
node dist/src/cli/main.js run --help
```

Optionally link the `minou` binary globally from the repository root:

```powershell
npm link
minou run --help
```

### Examples

**Manage providers and models from the CLI:**

```powershell
minou provider list-compatible
minou provider create compatible --name DeepSeek --protocol chat_completions --api-key-env DEEPSEEK_API_KEY
minou provider list-models
```

**Start a run, stream JSONL events, and save the answer and run summary:**

```powershell
minou run `
  --prompt "Summarize the repository architecture and list all entry points" `
  --workspace . `
  --output ./answer.txt `
  --outputjson ./run.json `
  1> ./events.jsonl
```

**Continue an existing CLI session (reusing its saved workspace, model, and tool settings):**

```powershell
minou continue --session-id <session-uuid> --prompt "Now check whether README matches package.json scripts"
```

**Run with module isolation, built-in tool whitelist, and model-assisted auto-review:**

```powershell
minou run `
  --prompt "Audit runtime/model for error handling gaps" `
  --workspace . `
  --isolate skill,memory,mcp `
  --restrict-system-tools true `
  --system-tools glob,grep,read `
  --sandbox-mode auto `
  --max-steps 30 `
  --timeout 600
```

### Key Options & Exit Codes

Common flags include `--modelid`, `--supportreason <true|false>`, `--reasoning-level`, `--workspace`, `--max-steps` (default `100`), `--timeout` (default `1800`s), `--shell-timeout-ms` (default `120000` ms, also supported by `continue`), `--isolate <skill,memory,mcp>`, `--mcp-config <path>`, `--use-configured-mcp <true|false>`, `--restrict-system-tools`, `--system-tools`, `--sandbox-mode`, `--auto-approve-groups`, `--auto-approve-tools`, `--output`, and `--outputjson`.

| Exit Code | `status` | `stop_reason` | Meaning |
| ---: | --- | --- | --- |
| `0` | `completed` | `finished` | Model finished normally |
| `2` | `failed` | `invalid_request` | Invalid flags, model, or adapter routing error |
| `10` | `stopped` | `max_steps` | Reached `--max-steps` limit |
| `124` | `stopped` | `timeout` | Reached `--timeout` limit |
| `130` | `stopped` | `interrupted` | Interrupted via `SIGINT` / `SIGTERM` |
| `1` | `stopped` / `failed` | `model_incomplete` / `error` | Incomplete stream, runtime, cleanup, or output error |

See the full [CLI Usage Guide (Chinese)](docs/cli-usage.md) for JSONL schema, `provider` commands, MCP config files, auto-approval groups, and troubleshooting.

## Architecture

```mermaid
flowchart LR
  UI["React Renderer (Desktop UI)"] --> Preload["Preload (contextBridge)"]
  Preload --> Main["Electron Main Process (IPC / TeamMode)"]
  Main --> Session["SessionRuntime"]
  CLI["Headless Node CLI"] --> Loop["Shared runAgentLoop"]
  Session --> Loop
  Loop --> Gateway["Model Gateway (11 Vendor + 3 Generic Adapters)"]
  Loop --> Scheduler["ToolScheduler & ToolExecutor"]
  Scheduler --> Builtins["Files / Shell & PTY / Web / Skills / Memory / Ask / Plan / Team"]
  Scheduler --> MCP["MCPManager (STDIO & Streamable HTTP)"]
  Session --> Store["JSONL Event Log & SQLite Meta"]
  CLI --> Store
```

### Repository Structure

```text
Minou/
├── src/
│   ├── main/          # Electron entry, trusted IPC, SQLite stores, TeamMode, Git & file explorer
│   ├── preload/       # contextBridge APIs (minou, minouWindow, minouBrowser)
│   ├── renderer/      # React + Vite workspace UI, Tiptap composer, split workbench, settings
│   └── cli/           # Headless CLI entry, protocol V1, provider CLI, per-session store
├── runtime/
│   ├── agent/         # SessionRuntime, runAgentLoop, model-assisted tool approval
│   ├── model/         # Unified model types, gateway router, 11 vendor + 3 generic adapters
│   ├── session/       # JSONL event log, SQLite meta, state recovery, file change tracker, TeamStore
│   ├── context/       # Automatic context summary compaction
│   ├── tools/         # Tool registry, scheduler, MXC sandbox, Go Windows runner, file/shell/PTY/web/MCP/skill/ask/plan/team tools
│   ├── mcp/           # MCP client manager, BM25 search, token-budgeted tool loading
│   ├── skill/         # Global & Project SKILL.md registry and loader
│   ├── memory/        # Per-Project Markdown memory manager & background archival
│   └── network/       # Undici HTTP dispatcher & retry policy (plus error/, credential/)
├── scripts/           # Windows Go Shell runner builder, Vite/Electron dev launcher, PowerShell 7 setup
├── resources/         # App & tray icons, built Windows Shell runner, optional PowerShell resources
├── docs/              # Architecture, storage, CLI, adapter guide, and development docs
└── test/              # Main, preload, renderer (Electron), and CLI integration tests
```

## Local Storage

All local state is stored under `%USERPROFILE%\.minou` on Windows (falling back to the Node home directory on macOS/Linux and CLI when `USERPROFILE` is unset):

```text
.minou/
├── config.json              # Global V2 settings (MCP servers, Shell, MXC env, Team wakeup config)
├── desktop-settings.json    # Window close behavior preference
├── providers.sqlite         # Providers, models, default model, and API keys
├── web-search.sqlite        # Web search provider configs and JMESPath mappings
├── workspace.sqlite         # Projects, linked directories, and conversation index
├── meta.sqlite              # Session metadata, permissions, and usage metrics
├── session-runtime.sqlite   # Desktop queue, archive status, and Team state
├── skills/                  # Global SKILL.md registry and skill folders
├── sessions/<group>/        # permissions.json, built-in workspace, project memory/, project skills, per-session events.jsonl & derived state
└── logs/cli/<session-id>/   # Standalone CLI events.jsonl, cli-session.sqlite, snapshots, and tool outputs
```

> [!IMPORTANT]
> `providers.sqlite` and `web-search.sqlite` store API credentials locally in plaintext. Keep your `.minou` directory private and review tasks and permission modes before running an agent on sensitive codebases.

## Development

```powershell
npm run dev                  # Build TS + Go runner & launch Vite HMR + Electron
npm run typecheck            # Run TypeScript checks (runtime/main/tests + renderer)
npm run build                # Full production build (Go runner + tsc + vite build)
npm run build:cli            # Build Go runner + compile TypeScript outputs (including CLI)
npm run build:shell-runner   # Build Windows native Go Shell runner (skipped on non-Windows)
npm run cli -- run --help    # Invoke the compiled CLI directly
npm run test:cli             # Build CLI and run protocol, provider & subprocess integration tests
```

Minou uses Node's built-in `node:assert/strict` and `--experimental-strip-types` for module tests, plus headless Electron `.cjs` integration suites. See [docs/development.md](docs/development.md) for targeted test commands.

## Documentation

| Document | Description |
| --- | --- |
| [docs/project-overview.md](docs/project-overview.md) | Capabilities overview, tech stack, and implementation boundaries |
| [docs/architecture.md](docs/architecture.md) | Process boundaries, Turn/Step lifecycle, protocols, Team Mode, and recovery |
| [docs/configuration-and-storage.md](docs/configuration-and-storage.md) | `.minou` directory layout, SQLite schemas, provider & search templates |
| [docs/cli-usage.md](docs/cli-usage.md) | Headless CLI options, `provider` commands, JSONL events, isolation, approvals, and exit codes |
| [docs/model-adapter-guide.md](docs/model-adapter-guide.md) | How to implement and register a new vendor model adapter |
| [docs/development.md](docs/development.md) | Source map, engineering commands, and targeted test entry points |
| [DESIGN.md](DESIGN.md) | Frontend design tokens, layout, accessibility, and UI acceptance rules |
| [AGENTS.md](AGENTS.md) | Engineering rules, coding conventions, and workflow guidelines |

## Current Boundaries

- **Source-only V1:** No packaged `.exe` / `.dmg` / `.AppImage` installer scripts yet.
- **Provider & search setup:** Desktop Settings and the CLI (`minou provider ...`) share model provider configuration; search providers are configured in desktop Settings.
- **CLI scope:** The CLI executes one turn per invocation (`run` / `continue`) and does not attach to desktop IPC, message queuing, `ask_user` / `update_plan` UI flows, or desktop session-level automatic summary compaction.
- **Shell backend:** Desktop **Settings → Shell** lets you configure an absolute shell executable path and non-interactive command timeout (`1–600000` ms, default `120000` ms); the CLI accepts `--shell-timeout-ms` per invocation.

## License

Licensed under the [MIT License](LICENSE).
