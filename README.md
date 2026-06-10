# qdevBot

Quantum device measurement bot built on [Pi-Agent](https://github.com/badlogic/pi-mono) SDK. Wraps Pi-Agent with physics-domain knowledge, instrument control via [instrMCP](https://github.com/caidish/instrMCP) (MCP), and qdevbench benchmark integration.

## Prerequisites

- Node.js 20.x or >= 22
- npm
- (Optional) conda with `instrMCPdev` environment for instrument control
- (Optional) Python >= 3.10 for qdevbench integration

## Quick Start

```bash
# Install dependencies and build
npm install
npm run build

# First-time setup (creates ~/.qdevbot/)
npx qdevbot onboard

# Configure your model provider
# Edit ~/.qdevbot/config/model.json (see Configuration below)

# Start an interactive session
npx qdevbot
```

## Usage

### Commands

| Command | Description |
|---------|-------------|
| `qdevbot` | Interactive mode (TUI) |
| `qdevbot onboard` | First-time setup — creates `~/.qdevbot/` |
| `qdevbot uninstall` | Remove `~/.qdevbot/` to start fresh |
| `qdevbot setup <dir>` | Setup workspace in a benchmark run directory |
| `qdevbot index` | Rebuild the workspace search index |
| `qdevbot index --status` | Show workspace index statistics |
| `qdevbot help` | Show help |

### Modes

```bash
# Interactive — type at a prompt, see streamed responses
npx qdevbot

# Single-shot — send one message, get JSON output
npx qdevbot -m "Characterize the pinch-off voltage of gate Vg1"

# RPC — stdin/stdout JSON-RPC for qdevbench integration
npx qdevbot --mode rpc
```

### Options

| Option | Description |
|--------|-------------|
| `--mode <mode>` | `interactive`, `json`, or `rpc` (default: `interactive`) |
| `-m, --message <msg>` | Send single message (implies JSON mode) |
| `--model <ref>` | Model to use (format: `provider/modelId`) |
| `--thinking <level>` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh` |
| `--profile <name>` | `measurement` (default) or `coding` — selects agent prompt profile |
| `--cwd <path>` | Working directory |
| `--session <id>` | Resume a previous session |

### Examples

```bash
# Use a specific model with high thinking
npx qdevbot --model anthropic/claude-opus-4-5 --thinking high

# Resume an existing session
npx qdevbot --session abc123

# Single-shot measurement task
npx qdevbot -m "Sweep Vg1 from -2V to 0V and plot the pinch-off curve"
```

### Coding profile (Phase 2)

For software-engineering tasks, run with `--profile coding` to load a coding-focused prompt section (verify with tools, prefer `patch`/`multi_patch`, mark todos complete only after verification):

```bash
npx qdevbot --profile coding -m "Refactor src/foo.ts to use the new logger"
```

The default `measurement` profile is unchanged.

## Configuration

After running `qdevbot onboard`, edit the split config files under
`~/.qdevbot/config/` (Windows: `%USERPROFILE%\.qdevbot\config\`):

- `model.json` — model provider, default model, thinking level
- `instrmcp.json` — instrMCP connection and parameter filtering
- `mcp.json` — other MCP servers
- `setting.json` — memory/background/subagent settings

Example `model.json`:

```json
{
  "defaultModel": "anthropic/claude-sonnet-4-5-20250929",
  "thinkingLevel": "high",
  "providers": {
    "anthropic": {
      "baseUrl": "https://api.anthropic.com",
      "apiKey": "sk-ant-...",
      "api": "anthropic-messages",
      "models": [
        {
          "id": "claude-sonnet-4-5-20250929",
          "name": "Claude Sonnet 4.5",
          "reasoning": true,
          "input": ["text", "image"],
          "cost": { "input": 3, "output": 15, "cacheRead": 0.3, "cacheWrite": 3.75 },
          "contextWindow": 200000,
          "maxTokens": 16384
        }
      ]
    }
  }
}
```

Example `instrmcp.json`:

```json
{
  "command": "python",
  "args": ["path/to/claude_launcher.py"]
}
```

Legacy `~/.qdevbot/config.json` is only used for automatic migration.

### Windows Notes

- Use `npm ci` for reproducible installs. If `better-sqlite3` needs to build
  from source, install Visual Studio 2022 Build Tools with C++ support.
- The `bash` tool uses Git Bash when available and falls back to PowerShell on
  native Windows. Without Git Bash, use PowerShell syntax in shell commands.
- Set `QDEVBOT_HOME` to relocate user state; Windows also honors
  `%USERPROFILE%` and normalizes Git Bash-style `/c/Users/...` paths.
- Docker benchmark runs use Python to call `docker compose` directly; the
  optional `docker/run*.sh` scripts still require Git Bash or WSL.

### instrMCP Connection

When `instrmcp.json` is configured, qdevBot spawns or connects to the instrMCP
server and communicates via MCP protocol (STDIO JSON-RPC or HTTP). This gives
the agent access to:

- **qcodes_\*** — Instrument control (list, get_info, get, set, snapshot)
- **notebook_\*** — Jupyter control (execute_cell, get_variables)
- **measureit_\*** — Sweep measurements (sweep1d, sweep2d, sweep0d)
- **database_\*** — Data management (initialize, get_runs, get_run_data)

For HTTP mode:

```json
{
  "url": "http://localhost:8123/mcp"
}
```

For STDIO mode:

```json
{
  "command": "python",
  "args": ["path/to/claude_launcher.py"]
}
```

## User State

All persistent state lives under `~/.qdevbot/`:

| Path | Contents |
|------|----------|
| `config/model.json` | Model providers, default model, thinking level |
| `config/instrmcp.json` | instrMCP connection, parameter filter, disabled tools |
| `config/mcp.json` | Generic MCP servers |
| `config/setting.json` | Memory, background, compaction, subagents |
| `workspace/` | Physics domain knowledge (SOUL.md, AGENTS.md, skills/, etc.) |
| `workspace/memory/` | Categorized persistent memory (knowledge, procedures, preferences, daily logs) |
| `sessions/` | Persistent session history (JSONL) |
| `logs/` | Agent logs |
| `auth.json` | Authentication tokens (created at runtime) |
| `models.json` | Model registry cache (created at runtime) |

To reset everything: `qdevbot uninstall` then `qdevbot onboard`.

## Memory System

qdevBot has a categorized memory system that persists information across sessions. The agent saves memories only when explicitly asked (e.g., "remember this", "log that").

### Categories

| Category | File | What goes here |
|----------|------|---------------|
| Knowledge | `memory/knowledge.md` | Device parameters, measurement results, instrument configs |
| Procedures | `memory/procedures.md` | Learned workflows, recipes, step-by-step how-tos |
| Preferences | `memory/preferences.md` | User habits, preferred settings, conventions |
| Daily Log | `memory/log/YYYY-MM-DD.md` | Session observations and notes |

### Tools

- **`memory_save`** — Save information to a specific category with optional tags
- **`memory_search`** — Full-text search across all memory files (SQLite FTS5)

### Examples

```bash
# Save a measurement result
npx qdevbot -m "Remember that QPC1 pinch-off is at -1.2V"

# Recall saved information
npx qdevbot -m "What do you remember about QPC1?"

# Log a session note
npx qdevbot -m "Log that we ran a gate sweep today from -2V to 0V on Vg1"
```

Recent memories are automatically included in the system prompt: all preferences, last 20 lines of knowledge/procedures, and today + yesterday's logs.

### Auto-Recall

In addition to static prompt loading, qdevBot automatically searches memory before each LLM turn using Pi-Agent's `transformContext` hook. When you ask a question, relevant memories are found via FTS5 full-text search and injected as a `<recalled-memories>` block into the context — no need for the agent to explicitly call `memory_search`.

Configure auto-recall in `~/.qdevbot/config/setting.json`:

```json
{
  "memory": {
    "autoRecall": {
      "enabled": true,
      "limit": 3
    }
  }
}
```

Both fields are optional (defaults: `enabled: true`, `limit: 3`). Set `enabled: false` to disable.

## Programmatic Usage

qdevBot can be used as a library:

```typescript
import {
  createQdevBotSession,
  subscribeToSession,
  PromptMode,
} from "qdevbot";

const botSession = await createQdevBotSession({
  ephemeral: true,
  promptMode: PromptMode.Full,
});

const unsubscribe = subscribeToSession(botSession.session, {
  onTextDelta: (text) => process.stdout.write(text),
  onToolStart: (name) => console.log(`\n[tool: ${name}]`),
});

await botSession.session.prompt("Measure pinch-off of Vg1");

unsubscribe();
await botSession.dispose();
```

## Python / qdevbench Integration

```bash
conda activate instrMCPdev  # or your preferred Python environment
python -m pip install -e "./qdevbot[bench]"
```

PowerShell:

```powershell
conda activate instrMCPdev  # after `conda init powershell`
python -m pip install -e ".\qdevbot[bench]"
```

```python
from qdevbot import PiAgentExecutor

executor = PiAgentExecutor()
result = executor.execute(environment, "Sweep Vg1 from -2V to 0V")
print(result.notebook_path, result.database_path)
```

## Development

```bash
# Build
npm run build

# Watch mode
npm run dev

# TypeScript tests
npm test

# Python tests
conda activate instrMCPdev  # or your preferred Python environment
python -m pip install -e "./qdevbot[bench]"
python -m pytest tests/test_compat.py
```

## Project Structure

```
src/
├── agent.ts              Agent session (direct Agent + AgentSession construction)
├── config.ts             Config loading, ~/.qdevbot/ management
├── context.ts            Workspace markdown loaders
├── cli.ts                CLI entry point (interactive/json/rpc)
├── rpc.ts                JSON-RPC server for Python integration
├── events.ts             Unified event subscription (subscribeToSession)
├── index.ts              Public API exports
├── memory/
│   ├── parser.ts         Memory entry parser/serializer (## timestamp | tags)
│   ├── index.ts          MemoryManager (save, load, search, reindex via FTS5)
│   └── auto-recall.ts    Auto-recall: transformContext hook, FTS5 search per turn
├── prompts/
│   ├── types.ts          PromptMode enum, PromptBuildContext
│   ├── index.ts          buildQdevBotSystemPrompt (assembles sections)
│   └── sections/         9 prompt section builders (tooling, mcp, skills, memory, etc.)
├── tools/
│   ├── read.ts           Read tool: ranges, hash, image/PDF, line truncation
│   ├── bash.ts           Shell tool (Bash, or PowerShell fallback on Windows)
│   ├── write.ts          Write tool (wraps Pi-Agent)
│   ├── patch.ts          patch + multi_patch (replaces edit; whitespace-tolerant)
│   ├── search.ts         fs_search (ripgrep) + find_files (fast-glob)
│   ├── instrmcp.ts       instrMCP bridge, safety_check, measurement_plan
│   ├── memory.ts         memory_save and memory_search tool definitions
│   ├── internal/         Shared helpers: fingerprint, line-range, patch-match,
│   │                                     snapshots, validate, rg
│   └── index.ts          createBaseToolsOverride, createCustomTools
├── tui/                  Ink-based terminal UI
│   ├── App.tsx           Root component
│   ├── render.ts         Ink render entry point
│   ├── reducer.ts        useReducer state machine
│   ├── commands.ts       Slash command registry
│   ├── components/       UI components (MessageList, InputBox, ToolPanel, etc.)
│   └── hooks/            Custom hooks (useInputBuffer, useCommandHistory)
└── mcp/
    ├── transport.ts      STDIO JSON-RPC transport
    └── manager.ts        InstrMCPManager (connect, discover tools, callTool)

workspace/                Physics domain knowledge template
├── SOUL.md               Physicist persona
├── AGENTS.md             Agent operating instructions (references on-demand files)
├── WORKFLOW.md           4-phase measurement protocol (on-demand)
├── TOOLS.md              instrMCP tool reference (on-demand)
├── INSTRUMENTS.md        QCoDeS instrument reference (on-demand)
├── SAFETY.md             Safety guidelines (on-demand)
├── memory/               Categorized persistent memory
│   └── log/              Daily session logs (YYYY-MM-DD.md)
└── skills/               Domain expert skills
    ├── physicist/
    └── measureit/

qdevbot/                  Python package (qdevbench compatibility only)
├── __init__.py
├── compat.py             PiAgentExecutor
└── pyproject.toml

tests/
├── test-agent.ts         Agent core tests (37 tests: tools, auto-recall, config)
├── test-memory.ts        Memory system tests (25 tests: parser, manager, reindex throttle)
├── test-tui.tsx          TUI component tests (86 tests)
└── test_compat.py        Python tests (pytest)
```

## License

MIT
