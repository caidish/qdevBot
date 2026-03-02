# qdevBot Project Plan

## Context

qdevBot is a minimal quantum device measurement bot built on **Pi-Agent** (the open-source agent harness powering OpenClaw). It wraps Pi-Agent with physics-domain knowledge, instrument control via instrmcp (MCP), and qdevbench benchmark integration. It should "think like a physicist" for nano device measurement and analysis.

**Architecture model**: OpenClaw embeds Pi-Agent as an npm SDK dependency (`createAgentSession()`) and manages its own state directory (`~/.openclaw/`). qdevBot follows the same SDK embedding pattern but for the physics/quantum device domain, with state at `~/.qdevbot/`.

**Inspiration**: nanobot (~3,500 lines, configuration-driven, markdown-based skills) -- we aim for similar minimalism. OpenClaw's Pi-Agent embedding pattern is the implementation reference.

---

## Phase 1: Create Subagent Configurations (.claude/)

Create three expert subagent markdown files for **development assistance** (used by developers working on qdevBot via Claude Code). These help contributors understand the ecosystem.

### `.claude/agents/instrmcp-expert.md`
- Deep knowledge of all instrMCP MCP tools (qcodes_*, notebook_*, measureit_*, database_*)
- Tool parameter patterns, error recovery, mode awareness (safe/unsafe/dangerous)
- MCP resource discovery workflow
- How instrmcp connects: HTTP server in Jupyter (port 8123) + STDIO proxy

### `.claude/agents/measureit-expert.md`
- Sweep design: Sweep0D, Sweep1D, Sweep2D, SimulSweep, SweepQueue
- Timing constraints (inter_delay >= 0.01s, outer_delay >= 0.1s)
- Follow_param patterns, database initialization, data export
- Qt threading model awareness, error recovery

### `.claude/agents/qdevbench-expert.md`
- Benchmark task structure (golden dirs: task.json, task.ipynb, station.yaml, devices/)
- Evaluation criteria: measurement code, computation, visualization, physical analysis
- Two-stage grading pipeline (code analyzer + judge, 0-4 scale)
- Agent execution flow: Jupyter+MCP setup thread + Agent execution thread

---

## Phase 2: Project Skeleton

### Architecture: TypeScript app embedding Pi-Agent SDK (OpenClaw pattern)

```
┌──────────────────────────────────────────────────────────────┐
│  qdevBot (TypeScript, npm package)                            │
│                                                               │
│  src/                                                         │
│  ├── agent.ts          createAgentSession() from Pi SDK       │
│  ├── tools.ts          custom tools (instrMCP wrappers)       │
│  ├── context.ts        build system prompt from workspace     │
│  └── cli.ts            CLI entry point (interactive/RPC/json) │
│                                                               │
│  ~/.qdevbot/           User state directory                   │
│  ├── sessions/         Persistent session state               │
│  ├── workspace/        SOUL.md, MEMORY.md, skills/, memory/   │
│  ├── models.json       Custom model providers                 │
│  └── auth.json         API credentials                        │
│                                                               │
│  instrMCP integration via MCP (mcporter or native)            │
│  qdevbench integration via Python thin wrapper                │
└──────────────────────────────────────────────────────────────┘
```

**How OpenClaw does it (our reference):**
```typescript
import { createAgentSession, SessionManager, SettingsManager,
         codingTools } from "@mariozechner/pi-coding-agent";

const sessionManager = SessionManager.open(`~/.openclaw/sessions/${id}.json`);
const settingsManager = SettingsManager.create(workspace, agentDir);

const { session } = await createAgentSession({
  cwd: workspace,
  agentDir: "~/.openclaw",
  model, thinkingLevel, tools: codingTools,
  customTools: [...],       // OpenClaw-specific tools
  sessionManager,
  settingsManager
});
```

qdevBot follows the same pattern but with `~/.qdevbot/` and physics-domain tools/context.

### Directory Structure

```
qdevBot/
├── package.json                       # npm package (Pi-Agent SDK dependency)
├── tsconfig.json                      # TypeScript config
├── README.md
├── TODO.md
├── .gitignore
│
├── .claude/                           # Dev-time subagents (for contributors)
│   ├── CLAUDE.md                      # Dev instructions for this repo
│   └── agents/
│       ├── instrmcp-expert.md
│       ├── measureit-expert.md
│       └── qdevbench-expert.md
│
├── src/                               # TypeScript source (main application)
│   ├── index.ts                       # Main entry point
│   ├── agent.ts                       # createAgentSession wrapper
│   ├── context.ts                     # System prompt builder from workspace files
│   ├── tools.ts                       # Custom tools (instrMCP bridge, etc.)
│   ├── config.ts                      # Config loading (~/.qdevbot/)
│   ├── cli.ts                         # CLI commands (run, setup, onboard)
│   └── rpc.ts                         # RPC mode for Python integration
│
├── workspace/                         # Default workspace template (copied to ~/.qdevbot/workspace/)
│   ├── SOUL.md                        # Physics persona (like OpenClaw's SOUL.md)
│   ├── AGENTS.md                      # Agent operating instructions
│   ├── TOOLS.md                       # Tool usage reference
│   ├── WORKFLOW.md                    # 4-phase measurement protocol
│   ├── MEASUREIT.md                   # MeasureIt sweep patterns
│   ├── INSTRUMENTS.md                 # QCoDeS instrument reference
│   ├── SAFETY.md                      # Instrument safety guidelines
│   ├── RESPONSE_FORMAT.md             # Output specification
│   ├── memory/                        # Daily memory logs (auto-created)
│   └── skills/                        # Skills loaded by Pi
│       ├── physicist/SKILL.md
│       ├── measureit/SKILL.md
│       ├── instruments/SKILL.md
│       └── safety/SKILL.md
│
├── qdevbot/                           # Python package (thin CLI for qdevbench only)
│   ├── __init__.py
│   ├── pyproject.toml
│   └── compat.py                      # qdevbench PiAgentExecutor
│
└── tests/
    ├── test-agent.ts                  # TypeScript tests
    └── test_compat.py                 # Python qdevbench tests
```

### User State Directory (`~/.qdevbot/`)

Created on first run (like `~/.openclaw/`):
```
~/.qdevbot/
├── config.json                        # User config (model, channels, etc.)
├── models.json                        # Custom providers (bench.physcai.com/api)
├── auth.json                          # API credentials
├── workspace/                         # User's workspace (initialized from template)
│   ├── SOUL.md                        # Customizable physics persona
│   ├── AGENTS.md                      # Agent instructions
│   ├── TOOLS.md                       # Tool reference
│   ├── USER.md                        # User profile (auto-created on onboard)
│   ├── MEMORY.md                      # Long-term memory
│   ├── memory/                        # Daily memory logs
│   │   └── YYYY-MM-DD.md
│   └── skills/                        # User-installed skills
├── sessions/                          # Persistent agent sessions
│   └── {sessionId}.json
└── logs/                              # Agent logs
```

**Estimated size**: ~15 TypeScript files (~1,500 lines) + ~2,500 lines markdown + ~100 lines Python.

### Key Design Decisions

**Pi-Agent embedded as SDK** (OpenClaw pattern):
- Import `createAgentSession`, `SessionManager`, `codingTools` from `@mariozechner/pi-coding-agent`
- qdevBot is a TypeScript npm package, not a config overlay
- Own state directory `~/.qdevbot/` (sessions, workspace, auth, models)
- `qdevbot onboard` command for first-time setup (like `openclaw onboard`)

**instrmcp via MCP or mcporter**:
- MCP config in `~/.qdevbot/config.json` for instrMCP server connection
- Custom tools in `src/tools.ts` can wrap instrMCP MCP calls
- mcporter optional for CLI-based MCP bridging

**Domain knowledge as workspace context files** (OpenClaw + nanobot pattern):
- `~/.qdevbot/workspace/SOUL.md` -- physics persona (like OpenClaw's SOUL.md)
- `~/.qdevbot/workspace/AGENTS.md` -- operating instructions
- `~/.qdevbot/workspace/skills/` -- domain skills loaded by Pi
- Context files assembled into system prompt at session start
- Users can customize by editing workspace files

**Python thin wrapper for qdevbench only**:
- `qdevbot/compat.py` -- `PiAgentExecutor` subclass for benchmarks
- Launches `qdevbot --mode rpc` subprocess and parses JSON events
- Everything else is TypeScript

---

## Phase 3: Pi-Agent SDK Embedding (following OpenClaw pattern)

### Core SDK Usage (`src/agent.ts`)

```typescript
import { createAgentSession, SessionManager, SettingsManager,
         codingTools } from "@mariozechner/pi-coding-agent";
import { loadConfig, resolveModel } from "./config";
import { buildSystemPrompt, loadWorkspaceContext } from "./context";
import { createInstrMCPTools } from "./tools";

export async function createQdevBotSession(opts) {
  const config = loadConfig("~/.qdevbot/config.json");
  const { model, authStorage, modelRegistry } = resolveModel(config);

  const sessionManager = SessionManager.open(
    `~/.qdevbot/sessions/${opts.sessionId}.json`
  );
  const settingsManager = SettingsManager.create(
    "~/.qdevbot/workspace",
    "~/.qdevbot"
  );

  // Load domain context (SOUL.md, WORKFLOW.md, etc.)
  const contextFiles = loadWorkspaceContext("~/.qdevbot/workspace");
  const systemPrompt = buildSystemPrompt(contextFiles);

  // Create session with Pi SDK
  const { session } = await createAgentSession({
    cwd: opts.cwd,
    agentDir: "~/.qdevbot",
    authStorage, modelRegistry, model,
    thinkingLevel: opts.thinkingLevel || "high",
    tools: codingTools,
    customTools: createInstrMCPTools(config),
    sessionManager, settingsManager
  });

  // Apply physics-domain system prompt
  applySystemPromptOverride(session, systemPrompt);
  return { session, sessionManager };
}
```

### Default Config (`~/.qdevbot/config.json`)
Created on `qdevbot onboard`, matching user's OpenClaw provider setup:
```json
{
  "models": {
    "providers": {
      "custom-anthropic": {
        "baseUrl": "https://bench.physcai.com/api",
        "apiKey": "cr_...",
        "api": "anthropic-messages",
        "models": [
          {
            "id": "claude-opus-4-5",
            "name": "Claude Opus 4.5",
            "reasoning": false,
            "input": ["text"],
            "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
            "contextWindow": 200000,
            "maxTokens": 8192
          }
        ]
      }
    }
  },
  "agent": {
    "defaultModel": "custom-anthropic/claude-opus-4-5",
    "workspace": "~/.qdevbot/workspace",
    "thinkingLevel": "high"
  },
  "mcp": {
    "instrMCP": {
      "command": "python",
      "args": ["${INSTRMCP_PATH}/agentsetting/claudedesktopsetting/claude_launcher.py"],
      "env": {
        "instrMCP_PATH": "${INSTRMCP_PATH}",
        "PYTHONPATH": "${INSTRMCP_PATH}"
      }
    }
  }
}
```

### Running Modes (CLI)

**Interactive** (physicist at terminal):
```bash
qdevbot                    # interactive TUI (like `openclaw agent --local`)
qdevbot -m "sweep Vtg"    # single-shot message
```

**RPC** (Python subprocess control for qdevbench):
```bash
qdevbot --mode rpc         # JSON-RPC over stdin/stdout
```

**JSON** (non-interactive, structured output):
```bash
qdevbot --mode json -m "$(cat task_prompt.txt)"
```

---

## Phase 4: qdevbench Integration

### Executor Pattern
- New `PiAgentExecutor` class in `qdevbot/compat.py`
- Implements qdevbench's `CodeAgentExecutor` ABC
- Launches Pi-Agent subprocess with qdevBot skills loaded
- Parses Pi's JSON streaming output (similar to Claude Code's stream-json)
- Collects artifacts (databases, figures, notebooks)

### Benchmark Flow
```
1. qdevbot setup <run_dir>     # Copy skills + configs into run dir
2. Jupyter + instrMCP start     # qdevbench handles this (runner.py)
3. Pi-Agent launched            # With qdevBot skills + mcporter for instrMCP
4. Task prompt injected         # From task.json + device context
5. Agent executes               # Uses instrMCP tools via mcporter
6. Results collected            # Databases, figures, notebooks
7. Grading pipeline             # Two-stage LLM grading (0-4 scale)
```

### Key Files to Reference
- `qdevbench/benchmark/code_agents/base.py` -- CodeAgentExecutor ABC
- `qdevbench/benchmark/code_agents/claude_code.py` -- reference executor
- `qdevbench/benchmark/code_agents/agent_memory.md` -- baseline prompts to improve
- `qdevbench/benchmark/code_agents/runner.py` -- orchestration framework
- `qdevbench/configs/safety/claude/mcp.json` -- MCP config template

---

## Phase 5: Development Guidelines

### Standards
- TypeScript (main app): ESM, strict typing, follow Pi SDK conventions
- Python (qdevbench glue only): Black formatting, type hints, pathlib
- Markdown (workspace/skills): < 200 lines each, clear imperative instructions
- Testing: `npx vitest` for TypeScript, `pytest` for Python compat layer
- Update TODO.md after major changes

### Prerequisites & Installation
```bash
# 1. Initialize npm project and install Pi-Agent SDK
cd ~/Documents/GitHub/qdevBot
npm init -y
npm install @mariozechner/pi-coding-agent @mariozechner/pi-ai
npm install -D typescript @types/node vitest

# 2. Build
npx tsc

# 3. Link globally for CLI access
npm link    # makes `qdevbot` available

# 4. First-time setup (creates ~/.qdevbot/)
qdevbot onboard

# 5. Python deps (for qdevbench integration only)
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
cd qdevbot && pip install -e .
```

### Iteration Strategy
1. **Skeleton**: `npm init`, tsconfig, package.json with Pi SDK dep, directory structure
2. **Core**: `src/agent.ts` (session creation), `src/config.ts` (config loading), `src/cli.ts`
3. **Workspace**: SOUL.md, AGENTS.md, skills/ with physics domain knowledge
4. **MCP bridge**: instrMCP connection via mcporter or custom tools
5. **CLI modes**: Interactive, RPC, JSON output
6. **qdevbench**: Python `PiAgentExecutor` using RPC mode
7. **Benchmark**: Run golden tasks, compare grades, refine workspace content

---

## Verification

1. **Build**: `npx tsc` compiles without errors
2. **Onboard**: `qdevbot onboard` creates `~/.qdevbot/` with config + workspace
3. **Dev subagents**: Claude Code recognizes `.claude/agents/` for development
4. **Interactive**: `qdevbot` launches TUI, connects to LLM, responds
5. **instrMCP**: MCP tools (qcodes_*, notebook_*) available in agent session
6. **Benchmark**: `qdevbot --mode json -m "task prompt"` produces structured output
7. **qdevbench**: Python executor launches qdevbot via RPC, grading pipeline scores 0-4
