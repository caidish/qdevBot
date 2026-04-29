# qdevBot Agent Loop Architecture

## Overview

qdevBot is a three-layer system. The outermost layer is qdevBot itself (session setup, physics context, custom tools). The middle layer is Pi-Agent SDK (`@mariozechner/pi-coding-agent`), which handles the agentic session, tool dispatch, and persistence. The innermost layer is the core agent loop (`@mariozechner/pi-agent-core`), which drives the LLM turn cycle.

```
┌─────────────────────────────────────────────────────────────────┐
│  Entry Points                                                    │
│  cli.ts (interactive / json / rpc) or qdevbot/compat.py (bench) │
└───────────────────────────┬─────────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────────┐
│  qdevBot Layer                                                   │
│  agent.ts   → createQdevBotSession() (direct AgentSession)       │
│  config.ts  → ~/.qdevbot/config.json, auth, models               │
│  context.ts → workspace/ markdown loaders                        │
│  prompts/   → buildQdevBotSystemPrompt() (Full/Sub modes)        │
│  tools/     → baseToolsOverride (read/bash/write) + customTools  │
│              (patch, multi_patch, fs_search, find_files, ...)    │
│  mcp/       → InstrMCPManager (STDIO JSON-RPC to instrMCP)       │
│  events.ts  → subscribeToSession() (unified event handler)       │
└───────────────────────────┬─────────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────────┐
│  Pi-Agent SDK Layer  (@mariozechner/pi-coding-agent)             │
│  AgentSession.prompt() → extensions → validation → Agent.prompt()│
│  SessionManager        → JSONL persistence                       │
│  DefaultResourceLoader → system prompt injection                 │
│  baseToolsOverride     → qdevBot's read, bash, write             │
└───────────────────────────┬─────────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────────┐
│  Core Agent Loop  (@mariozechner/pi-agent-core)                  │
│  agentLoop() → streamAssistantResponse() → executeToolCalls()    │
│  Nested while loops: outer (follow-ups) × inner (tool calls)     │
└───────────────────────────┬─────────────────────────────────────┘
                            │
┌───────────────────────────▼─────────────────────────────────────┐
│  LLM Streaming  (@mariozechner/pi-ai)                            │
│  streamSimple(model, context, options) → provider HTTP → SSE     │
└─────────────────────────────────────────────────────────────────┘
```

---

## Full Agent Loop: Step by Step

### 1. Session Creation

When qdevBot starts (any mode), `createQdevBotSession()` in `agent.ts` runs:

```
loadConfig()                         → ~/.qdevbot/config.json
SessionManager.create(cwd, dir)      → JSONL session file or in-memory
SettingsManager.create(cwd, agentDir)→ merge global + project settings
AuthStorage(auth.json)               → API credentials
ModelRegistry(authStorage, models)   → register custom providers from config
InstrMCPManager.connect()            → STDIO subprocess to instrMCP (optional)
resolveToolsConfig(config)           → read/search/findFiles/patch.validation defaults
SnapshotMap (per session)            → first-write-wins backup for patch tool
createBaseToolsOverride(cwd, ...)    → our read (line ranges, hash), bash (conda), write
MemoryManager(memoryDir)             → shared instance for tools + auto-recall
createCustomTools(cwd, snaps, mcp..) → patch, multi_patch, fs_search, find_files,
                                       instrmcp, safety_check, measurement_plan,
                                       memory_save, memory_search, ...
resolveHooksConfig(config)           → doom-loop + reflection enabled flags
createDoomLoopTransform(cfg)         → transformContext stage: detect repeating patterns
wrapToolForReflection / wrapToolDefinitionForReflection → augment error results with reflection prompt XML
createAutoRecallTransform(mm, cfg)   → transformContext callback (FTS5 search on each user turn)
buildQdevBotSystemPrompt({mode,...}) → assemble 9 sections (Full or Sub mode)
DefaultResourceLoader({systemPrompt})→ inject physics persona as system prompt
new Agent({transformContext, ...})    → core LLM loop engine with auto-recall hook
new AgentSession({baseToolsOverride})→ direct construction with our tools
```

**Key change**: We construct `Agent` and `AgentSession` directly (bypassing `piCreateAgentSession()`), using `baseToolsOverride` to replace Pi's default tools with our own (e.g., bash with conda prefix). Pi's `edit` is dropped entirely — qdevBot uses `patch`/`multi_patch` (custom tools) for in-place file edits.

**Result**: An `AgentSession` with physics-domain system prompt, our base tools (read/bash/write), and qdevBot custom tools (patch, multi_patch, fs_search, find_files, instrMCP bridge, safety, planning, memory).

### 2. User Prompt Enters the System

Depending on mode:

| Mode | Entry | Flow |
|------|-------|------|
| Interactive | `rl.on("line")` → `session.prompt(input)` | User types at `qdevbot>` prompt |
| JSON | `session.prompt(args.message)` | Single-shot from `-m` flag |
| RPC | JSON-RPC `"prompt"` method → `session.prompt(message)` | Python subprocess sends JSON |
| qdevbench | `PiAgentExecutor.execute()` → RPC → `session.prompt()` | Benchmark harness |

### 3. AgentSession.prompt() (Pi-Agent SDK)

`AgentSession.prompt(text)` runs a pipeline before reaching the core loop:

```
1. Extension command check     → /slash commands handled early
2. Extension input event       → extensions can intercept/transform input
3. Skill/template expansion    → expand prompt templates
4. Streaming guard             → if already streaming, queue via steer() or followUp()
5. Validation                  → flush pending bash, verify model, verify API key
6. Message assembly            → create user message with text + images
7. Extension before_agent_start→ extensions can inject messages, modify system prompt
8. Delegate to Agent.prompt()  → enter the core loop
```

### 4. The Core Agent Loop

`Agent.prompt(messages)` in `@mariozechner/pi-agent-core` runs `agentLoop()`:

```
                    ┌──────────────────────┐
                    │  User message(s)     │
                    └──────────┬───────────┘
                               │
              ┌────────────────▼────────────────┐
              │  OUTER LOOP (follow-ups)         │
              │                                  │
              │  ┌──────────────────────────┐    │
              │  │  INNER LOOP (tool calls) │    │
              │  │                          │    │
              │  │  1. Emit turn_start      │    │
              │  │  2. Process pending msgs │    │
              │  │  3. Call LLM (streaming) │◄───┼──── streamAssistantResponse()
              │  │  4. Check stop reason    │    │
              │  │  5. Execute tool calls   │◄───┼──── executeToolCalls()
              │  │  6. Check steering       │    │
              │  │  7. Emit turn_end        │    │
              │  │                          │    │
              │  │  Loop if: tool calls     │    │
              │  │    OR steering messages   │    │
              │  └──────────────────────────┘    │
              │                                  │
              │  Check follow-up queue           │
              │  Loop if: follow-up messages     │
              └────────────────┬────────────────┘
                               │
                    ┌──────────▼───────────┐
                    │  Emit agent_end      │
                    │  Check auto-retry    │
                    │  Check auto-compact  │
                    └──────────────────────┘
```

### 5. LLM Call (streamAssistantResponse)

Each turn calls the LLM:

```
1. transformContext()     → auto-recall: search memory, inject <recalled-memories> into user message
2. convertToLlm()        → AgentMessage[] → LLM Message[] (filter to user/assistant/toolResult)
3. Resolve API key       → dynamic for OAuth/expiring tokens
4. streamSimple(model, context, options)
   └─ Provider HTTP request (Anthropic, OpenAI, etc.)
   └─ Stream SSE events:
       start → text_delta* → toolcall_start → toolcall_delta* → toolcall_end → done
5. Emit events to subscribers:
   message_start → message_update* → message_end
```

**System prompt** is included as the first message in the LLM context. For qdevBot this contains the assembled workspace content: SOUL.md (persona) → AGENTS.md (instructions) → skills/ → categorized memory (preferences, knowledge, procedures, daily logs) with memory tool instructions. Reference files (WORKFLOW.md, TOOLS.md, INSTRUMENTS.md, SAFETY.md) are read on demand by the agent.

### 6. Tool Execution

When the LLM response contains tool calls:

```
For each toolCall in response:
  1. Find tool by name in registry
  2. Validate arguments against schema
  3. Emit tool_execution_start
  4. Execute tool (await tool.execute())
  5. Emit tool_execution_end
  6. Create ToolResultMessage
  7. Poll for steering (user interrupt?)
     → If steering: skip remaining tools, return to LLM
```

**Available tools in a qdevBot session:**

| Tool | Source | Purpose |
|------|--------|---------|
| `read` | baseToolsOverride | Read files: line ranges, SHA-256 hash, image/PDF base64, line truncation, next_range_hint |
| `bash` | baseToolsOverride | Execute shell commands (conda instrMCPdev prefix) |
| `write` | baseToolsOverride | Write files (wraps Pi's createWriteTool) |
| `patch` | customTools | Edit files: exact-match-first with whitespace/EOL-tolerant fallback (replaces Pi's edit) |
| `multi_patch` | customTools | Apply multiple edits to one file atomically (all-or-nothing) |
| `fs_search` | customTools | Regex content search via @vscode/ripgrep (content / files_with_matches / count modes) |
| `find_files` | customTools | Glob-based file lookup via fast-glob with .gitignore filtering |
| `instrmcp` | customTools | Proxy MCP calls to instrMCP via InstrMCPManager (status/search/describe/call) |
| `safety_check` | customTools | Validate sweep parameters |
| `measurement_plan` | customTools | Structure measurement workflow |
| `memory_save` | customTools | Save categorized memory entries (knowledge/procedures/preferences/log) |
| `memory_search` | customTools | FTS5 full-text search across all memory files |

Tool calls execute **sequentially** (not parallel). After each tool, the loop checks for steering messages (user interrupts). If interrupted, remaining tools are skipped and the LLM sees the interrupt.

### 7. Loop Termination

The agent stops when:

| Condition | What happens |
|-----------|--------------|
| No tool calls in LLM response | Normal stop — check follow-ups, then `agent_end` |
| `stopReason === "error"` | Error stop — check auto-retry |
| `stopReason === "aborted"` | User abort — immediate exit |
| `stopReason === "length"` (max tokens) | Check for queued messages, otherwise stop |
| Context overflow | Auto-compaction: summarize history, truncate, retry |

### 8. Event Flow to Subscribers

Events propagate upward through three layers:

```
agentLoop() events
    ↓
Agent._runLoop() → update _state, emit to listeners
    ↓
AgentSession._handleAgentEvent()
    ├─ Emit to extension runner
    ├─ Emit to session listeners (UI/CLI subscribers)
    ├─ Persist to SessionManager (on message_end)
    ├─ Check auto-retry (on agent_end + retryable error)
    └─ Check auto-compaction (on agent_end + overflow)
```

**qdevBot subscribers** receive these events:

All modes use `subscribeToSession()` from `events.ts` for unified event handling:

| Mode | Subscriber behavior |
|------|-------------------|
| Interactive | `onTextDelta` → `process.stdout.write(text)` |
| JSON | `onTextDelta` → collect chunks → JSON output |
| RPC | `onTextDelta` → content_delta, `onToolStart`/`onToolEnd` → JSON-RPC events |

### 9. Session Persistence

On every `message_end` event, the SessionManager appends to the JSONL session file:

```
User message      → { role: "user", content: [...], timestamp }
Assistant message  → { role: "assistant", content: [text, toolCall, thinking], stopReason }
Tool result        → { role: "toolResult", toolCallId, content, isError }
```

Sessions live at `~/.qdevbot/sessions/` and can be resumed with `--session <id>`.

### 10. Auto-Compaction

When context approaches the model's window limit:

```
1. Detect overflow (agent_end event)
2. Abort current operation
3. Summarize conversation history into a compact message
4. Truncate old messages, keep recent
5. Resume agent turn with compacted context
```

---

## Concrete Example: "Measure pinch-off of Vg1"

```
User: "Measure the pinch-off curve of gate Vg1 from -2V to 0V"
  │
  ▼
AgentSession.prompt("Measure the pinch-off...")
  │
  ▼ Extensions, validation, model check
  │
  ▼
Agent.prompt() → agentLoop()
  │
  ├─ Turn 1: LLM call
  │   System: [SOUL.md + AGENTS.md + skills/ + categorized memory + ...]
  │   User: "Measure the pinch-off curve of gate Vg1 from -2V to 0V"
  │   → LLM responds with tool_call: safety_check(sweep_type="1d", ...)
  │   → Execute safety_check → "PASSED"
  │   → Tool result added to context
  │
  ├─ Turn 2: LLM call (with tool result in context)
  │   → LLM responds with tool_call: instrmcp_call(tool_name="database_initialize", ...)
  │   → Execute instrmcp_call → proxy to instrMCP HTTP server
  │   → Tool result added to context
  │
  ├─ Turn 3: LLM call
  │   → LLM responds with tool_call: instrmcp_call(tool_name="measureit_sweep1d", ...)
  │   → Execute → sweep runs on instruments via instrMCP
  │   → Tool result with run_id added to context
  │
  ├─ Turn 4: LLM call
  │   → LLM responds with tool_call: bash("python analysis_script.py") or
  │     notebook_execute_cell with matplotlib code
  │   → Execute → generates plot, extracts pinch-off voltage
  │   → Tool result added to context
  │
  └─ Turn 5: LLM call
      → LLM responds with text (no tool calls):
        "The pinch-off voltage of Vg1 is -1.23V. The device shows clean
         depletion with a threshold slope of 42 mV/decade..."
      → No tool calls → loop exits
      → agent_end event
      → Session persisted to JSONL
```

---

## Categorized Memory System

qdevBot uses a categorized markdown-based memory system with SQLite FTS5 full-text search. Memory files live at `~/.qdevbot/workspace/memory/`.

### Storage Structure

```
~/.qdevbot/workspace/memory/
├── knowledge.md       Factual: device params, measurement results, configs
├── procedures.md      Experiential: workflows, recipes, how-tos
├── preferences.md     User habits: preferred settings, conventions
├── log/
│   ├── 2026-02-10.md  Yesterday's session log
│   └── 2026-02-11.md  Today's session log
└── index.sqlite       FTS5 search index (rebuilt on each session start)
```

### Entry Format

Each entry in a memory file follows this format:

```
## YYYY-MM-DDTHH:mm:ss | tag1, tag2
Content of the memory entry...
```

Tags are optional. The `log` category auto-routes to `log/YYYY-MM-DD.md` based on today's date.

### Prompt Loading

Recent memories are included in the system prompt (Full mode only):

| Category | Loading strategy |
|----------|-----------------|
| `preferences.md` | All entries (small file) |
| `knowledge.md` | Last 20 lines |
| `procedures.md` | Last 20 lines |
| `log/today.md` | Full file |
| `log/yesterday.md` | Full file |

### Agent Tools

- **`memory_save`** — Appends a timestamped entry to the appropriate category file. Explicit-only: the agent saves only when the user asks (e.g., "remember this", "log that").
- **`memory_search`** — FTS5 full-text search across all memory files. Returns matching snippets with category, timestamp, and tags. Falls back to LIKE-based search if FTS5 query syntax fails.

### Search Index

`MemoryManager.reindex()` rebuilds the SQLite FTS5 index from all `memory/**/*.md` files. Each `## entry` block is one row, chunked at paragraph level. No vector embeddings — FTS5 keyword search is sufficient for the small memory corpus.

Reindexing is throttled: `reindexIfStale(maxAgeMs = 5000)` skips if the last reindex was less than 5 seconds ago. This avoids redundant work when auto-recall fires on every LLM turn.

### Auto-Recall

Before each LLM call, qdevBot automatically searches memory for content relevant to the user's current message and injects matching results into the context. This uses Pi-Agent's `transformContext` hook on the `Agent` class.

**Flow:**

```
User message → extractLastUserText()
                    │
                    ▼
              sanitizeForSearch()     Strip punctuation, remove stop words
                    │
                    ▼
              memoryManager.search()  FTS5 query (throttled reindex)
                    │
                    ▼
              formatRecalledMemories()
                    │
                    ▼
              Prepend <recalled-memories> block to user message content
```

**Guard**: Only fires when the last message is a user message. Skips tool-result follow-up turns, preventing re-searching on every tool execution cycle within the same user prompt.

**Query sanitization**: Natural language is cleaned before passing to FTS5. The `sanitizeForSearch()` function strips Unicode punctuation (FTS5 treats `-` as NOT operator, `?` causes errors), removes common English stop words, and joins remaining words with spaces (implicit AND).

**Injected format:**

```
<recalled-memories>
[knowledge] QPC1 pinch-off voltage: -1.2V (2026-02-11T14:30:00, tags: QPC1, pinch-off)
[procedures] To find pinch-off: sweep gate from 0 to -2V (2026-02-10T09:15:00)
</recalled-memories>

{original user message}
```

**Configuration** (`~/.qdevbot/config.json`):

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

Both fields are optional with defaults: `enabled: true`, `limit: 3`. Set `enabled: false` to disable auto-recall entirely.

### Implementation Files

| File | Purpose |
|------|---------|
| `src/memory/parser.ts` | Parse/serialize `## timestamp \| tags` entry format |
| `src/memory/index.ts` | `MemoryManager` class (save, loadRecentForPrompt, search, reindex, reindexIfStale) |
| `src/memory/auto-recall.ts` | `createAutoRecallTransform()` factory, `sanitizeForSearch()`, `extractLastUserText()` |
| `src/tools/memory.ts` | `memory_save` and `memory_search` tool definitions |

---

## Phase 2: Harness Behavior

### src/hooks/

- **`src/hooks/`** — Phase 2 harness-behavior hooks. `doom-loop.ts` is a `transformContext` stage that detects repeating tool-call patterns and appends a synthetic reminder. `reflection.ts` is a tool-execute wrapper that augments error results with a reflection prompt. `index.ts` exposes `HooksConfig` types and `resolveHooksConfig`. Each behavior has its own `enabled` flag for lab-control safety.

### Agent profile (Phase 2)

`profile: 'measurement' | 'coding'` (config field + `--profile` CLI flag, default `measurement`). Coding profile inserts a coding-focused prompt section (Karpathy-style discipline + Forge-style tooling guidance) and flips the default for `tools.patch.validation.enabled` to `true`. Measurement profile is the production default and does not include coding guidance.

### Trace events (Phase 2)

Phase 2 adds three trace events: `agent_start.profile` (records the active profile), `doom_loop_detected` (with `pattern_length`, `repetitions`, `suppressed_by_guard`), and `reflection_injected` (with `tool_name`, `call_id`).

---

## qdevbench Integration Path

For benchmarks, the loop is wrapped in a Python → RPC → TypeScript chain:

```
qdevbench runner.py
  └─ PiAgentExecutor.execute(environment, task_prompt)
      └─ subprocess: qdevbot --mode rpc
          └─ startRPCServer()
              ├─ JSON-RPC "initialize" → createQdevBotSession(ephemeral=true)
              ├─ JSON-RPC "prompt"     → session.prompt(task_prompt)
              │   └─ [full agent loop runs, events streamed as JSON-RPC notifications]
              └─ JSON-RPC "shutdown"   → session.dispose()
      └─ Collect artifacts (notebooks, databases, figures)
      └─ Return ExecutionResult for grading
```
