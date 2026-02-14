# Subagent System for qdevBot

## Context

qdevBot is a single-agent system built on Pi-Agent SDK (v0.52.9). Pi-Agent has **no built-in subagent support** — it's a single Agent + AgentSession model. Long measurement sessions suffer from context bloat, and the parent agent currently handles everything: instrument discovery, measurement planning, execution, and analysis. A subagent system allows delegating specialized subtasks to isolated, role-specific agents with controlled tool access and bounded context.

## Design Decisions

| Decision | Choice | Rationale |
|----------|--------|-----------|
| Architecture | **Tool-as-agent** — `delegate` tool spawns fresh Agent+Session | Strongest isolation, no context bleed (codex eval: 8/10) |
| Roles | **Task-specific** — Scout, Worker, Analyst, Planner | Each with tailored tools and prompts |
| Safety context | **On-demand read** — subagent reads safety files via `read` tool | Avoids injecting stale state |
| Result capture | **`submit_result` tool** + **fallback transcript file** | Tool-call schema more reliable than free-text XML; file fallback if tool not called |
| Memory | **Read-only** — `memory_search` only, no `memory_save` | Parent decides what to persist |
| MCP access | **Role-dependent** — shared read-only or own read-write | Annotation-based deny-by-default (keep simple for v1) |
| Coordination | **Parent orchestrates** | Decides which subagent, passes task text, receives result |
| Async support | **Integrate with existing BackgroundTaskManager** | `delegate` wrapped with `wrapToolDefinitionForBackground`; parent can Ctrl+B |
| Budget model | **Token-primary** — maxTokens is the real constraint, maxTurns=100 ceiling | Turns are not the main limiter; token budget is |
| Context string | **Free string for v1** | Simpler; evolve to typed later if needed |

## Architecture

```
Parent Agent
  └── delegate tool (ToolDefinition, bg-wrappable via BackgroundTaskManager)
        └── SubagentRunner.run(role, task, context?)
              ├── Creates ephemeral Agent + AgentSession (in-memory)
              ├── Role-specific: system prompt, tools, MCP access
              ├── Runs to completion (bounded by maxTokens, maxTurns=100 ceiling)
              ├── Subagent calls submit_result tool → structured result captured
              ├── Fallback: transcript saved to ~/.qdevbot/subagent-logs/{ts}-{role}.md
              └── Returns SubagentResult to parent (~200 tokens)
```

## New Files

```
src/subagent/
  types.ts           — SubagentRole, RoleConfig, SubagentResult, SubagentRunOptions
  role-registry.ts   — DEFAULT_ROLES for 4 roles, resolveRoleConfig()
  runner.ts          — SubagentRunner class (creates Agent+Session, runs, captures)
  prompt-builder.ts  — Builds role-specific system prompt from workspace files
  tool-factory.ts    — Creates role-scoped tools (read-only MCP wrapper, memory_search only)
  transcript.ts      — TranscriptLogger class (captures events → markdown file)
  index.ts           — Re-exports

src/tools/delegate.ts    — The parent-facing `delegate` tool
src/tools/submit-result.ts — The `submit_result` tool (subagent-only, captures structured result)

workspace/subagent/
  SCOUT.md           — Scout role instructions
  WORKER.md          — Worker role instructions
  ANALYST.md         — Analyst role instructions
  PLANNER.md         — Planner role instructions
```

## Modified Files

| File | Change |
|------|--------|
| `src/config.ts` | Add `SubagentConfig` to `SettingConfig`, `resolveSubagentConfig()`, wire into `splitOldConfig`/`composeConfig` |
| `src/tools/index.ts` | Accept `SubagentRunner` in `createCustomTools()`, register `delegate` tool (bg-wrapped) |
| `src/agent.ts` | Create `SubagentRunner`, pass to tool factory, expose on `QdevBotSession`, dispose |
| `src/prompts/sections/tooling.ts` | Add `delegate` tool usage instructions in system prompt |
| `src/tui/types.ts` | Add `SUBAGENT_START`/`SUBAGENT_END` actions |
| `src/tui/reducer.ts` | Handle subagent TUI actions |
| `src/tui/App.tsx` | Wire subagent events to TUI |
| `src/tui/components/ToolPanel.tsx` | Delegate tool compact header + result summary rendering |

## Key Types

```typescript
// src/subagent/types.ts
type SubagentRole = "scout" | "worker" | "analyst" | "planner";
type MCPAccessMode = "shared-readonly" | "own-readwrite" | "none";

interface RoleConfig {
  role: SubagentRole;
  label: string;
  promptFile: string;              // e.g. "subagent/SCOUT.md"
  workspaceFiles: string[];        // subset of workspace files to include
  baseTools: string[];             // "read", "bash", "write"
  customTools: string[];           // "instrmcp", "memory_search", "safety_check", "submit_result"
  mcpAccess: MCPAccessMode;
  maxTurns: number;                // ceiling (default 100), not the primary budget
  maxTokens: number;               // primary budget constraint (default 200_000)
  model?: string;                  // override parent model
  thinkingLevel?: string;
}

interface SubagentResult {
  role: SubagentRole;
  task: string;
  status: "completed" | "partial" | "error";
  findings: string[];
  warnings: string[];
  dataPaths: string[];
  tokenUsage: { inputTokens: number; outputTokens: number; totalTokens: number; turns: number };
  transcriptPath: string;          // ~/.qdevbot/subagent-logs/{ts}-{role}.md
  errorMessage?: string;
}
```

## Role Configurations

All roles: maxTurns=100 (ceiling), maxTokens=200,000 (primary budget). Token budget is the real constraint.

| Role | Base Tools | Custom Tools | MCP Access | Workspace Files |
|------|-----------|-------------|------------|-----------------|
| **Scout** | read | instrmcp, memory_search, submit_result | shared-readonly | SOUL.md, INSTRUMENTS.md |
| **Worker** | read, bash | instrmcp, safety_check, memory_search, submit_result | own-readwrite | SOUL.md, SAFETY.md, INSTRUMENTS.md, WORKFLOW.md |
| **Analyst** | read, bash, write | instrmcp, memory_search, submit_result | shared-readonly | SOUL.md, TOOLS.md |
| **Planner** | read | instrmcp, safety_check, memory_search, submit_result | shared-readonly | SOUL.md, SAFETY.md, INSTRUMENTS.md, WORKFLOW.md, TOOLS.md |

**Key restrictions**: No subagent gets `edit`, `memory_save`, `enter_plan_mode`, `exit_plan_mode`, `check_background`, `measurement_plan`, or `delegate` (prevents recursion).

## Tool Scoping Details

### Read-only MCP wrapper (Scout, Analyst, Planner)
- Wraps parent's `InstrMCPAdapter` instance
- Allows: `status`, `search`, `describe`, `resources`, `resource_uri`, `param_config`
- Allows `call` only for tools with `readOnlyHint: true` (reuse `isReadOnlyTool()` from `src/tools/instrmcp.ts:18`)
- Blocks: `param_hide`, `param_show`, and `call` for non-read-only tools

### Own MCP adapter (Worker)
- Creates new `InstrMCPAdapter(mcpConfig)` — fully isolated session
- Full read-write access to all instrMCP tools
- Adapter created in `tool-factory.ts`, disposed by `runner.ts` after completion

### Memory (all roles)
- `createMemorySearchTool(parentMemoryManager)` — read-only FTS5 search via parent's `MemoryManager`
- No `createMemorySaveTool()` — subagents cannot write memories

## Result Capture: `submit_result` Tool + File Fallback

**Primary**: Subagent calls `submit_result` tool with structured fields (status, findings, warnings, dataPaths). The runner captures this tool call's arguments directly — no LLM output parsing needed. More reliable than XML extraction.

**Fallback**: If subagent never calls `submit_result` (context loss, early termination, token exhaustion), the runner:
1. Saves full transcript to `~/.qdevbot/subagent-logs/{ts}-{role}.md`
2. Synthesizes a minimal `SubagentResult` with `status: "partial"`, `findings: ["See transcript: {path}"]`
3. Parent can grep the transcript file for details

```typescript
// src/tools/submit-result.ts — only given to subagents, never to parent
createSubmitResultTool(resultCallback: (result: SubagentResult) => void): ToolDefinition
// When subagent calls this tool, resultCallback fires and runner captures the structured data
```

## SubagentRunner Lifecycle

```
run(role, task, context?) →
  1. Resolve role config (defaults + user overrides from config.subagent.roles)
  2. Build system prompt (prompt-builder.ts — role prompt + workspace subset + tool listing + submit_result instructions)
  3. Create role-scoped tools including submit_result (tool-factory.ts)
  4. Create ephemeral SessionManager.inMemory(cwd), SettingsManager.inMemory()
  5. Reuse parent's ModelRegistry, AuthStorage, configApiKeyResolver
  6. Create Agent with transformContext = toolResultPruner only (no auto-recall, no state loader)
  7. Create AgentSession with scoped tools
  8. Subscribe for transcript capture + token counting (token budget = primary limit)
  9. session.sendMessage(taskPrompt) — blocks until done or token budget exceeded
  10. Check if submit_result was called → use captured result; else → save transcript, synthesize partial result
  11. Write transcript to ~/.qdevbot/subagent-logs/{ISO-ts}-{role}.md
  12. Dispose session + own MCP adapter (if Worker)
  13. Return SubagentResult
```

## Context Contamination Prevention

1. **Complete isolation** — fresh Agent+Session per call, no parent messages in subagent context
2. **Explicit input only** — subagent receives only: role prompt + workspace subset + task text + optional context string
3. **Bounded output** — only structured `SubagentResult` (~200 tokens) returns to parent, not raw transcript
4. **Transcript to file** — full log saved to disk for grep, never enters parent context
5. **Pruning** — subagent's transformContext uses tool result pruner with `keepRecentResults: 3` (same as parent)
6. **Token budget** — 200k token ceiling prevents runaway subagents; maxTurns=100 as backstop

## Config

```typescript
// Added to SettingConfig in src/config.ts
interface SubagentConfig {
  enabled: boolean;                    // default: true
  logDir: string;                      // default: ~/.qdevbot/subagent-logs
  maxLogFiles: number;                 // default: 100, auto-cleanup oldest
  roles: Partial<Record<SubagentRole, Partial<RoleConfig>>>;
}
```

Follows existing patterns: `resolveSubagentConfig()` merges with defaults, stored in `config/setting.json`.

## TUI Integration

- ToolPanel: `delegate("scout", "Explore available instruments")` compact header
- While running: spinner with `Delegating to scout...`
- On completion: `delegate("scout") → 3 findings, 0 warnings (12.5k tokens)`
- `SUBAGENT_START`/`SUBAGENT_END` actions for state tracking (informational)

## Background/Async Integration

The `delegate` tool is wrapped with `wrapToolDefinitionForBackground()` (existing BackgroundTaskManager system from Phase 21):

- **Short tasks** (Scout, Planner): finish before timeout → zero-overhead path, no background task created
- **Long tasks** (Worker sweeps): if delegate exceeds `instrMcpTimeoutMs`, it backgrounds automatically
- **User-initiated**: Parent can Ctrl+B to force-background a running delegate call
- **Result retrieval**: Parent uses `check_background` tool to poll/wait for backgrounded delegate results

Config: reuse existing `config.background.instrMcpTimeoutMs` for delegate timeout.

## Implementation Sequence

### Phase A: Core Framework
1. **Types + Config** — `src/subagent/types.ts`, config additions (SubagentConfig, resolveSubagentConfig)
2. **Role Registry** — `src/subagent/role-registry.ts` with DEFAULT_ROLES + resolveRoleConfig
3. **Transcript Logger** — `src/subagent/transcript.ts` (capture events → markdown)
4. **Submit Result Tool** — `src/tools/submit-result.ts` (subagent-only tool with callback)
5. **Tool Factory** — `src/subagent/tool-factory.ts` (role-scoped tools, read-only MCP wrapper, submit_result)
6. **Prompt Builder** — `src/subagent/prompt-builder.ts` + workspace templates (SCOUT/WORKER/ANALYST/PLANNER.md)
7. **SubagentRunner** — `src/subagent/runner.ts` (core orchestration, submit_result capture, transcript fallback)
8. **Tests** — Unit tests for each module with mock model

### Phase B: Integration
9. **Delegate Tool** — `src/tools/delegate.ts` (bg-wrappable)
10. **Tool Registration** — Wire into `createCustomTools()` in `src/tools/index.ts`, bg-wrap delegate
11. **Agent Integration** — Create runner in `src/agent.ts`, expose on QdevBotSession
12. **System Prompt** — Add delegate usage guidance in `src/prompts/sections/tooling.ts`
13. **Tests** — Integration tests

### Phase C: TUI
14. **TUI Types + Reducer** — `SUBAGENT_START`/`SUBAGENT_END` actions
15. **ToolPanel** — Delegate tool rendering (compact header, result summary, bg status)
16. **App Wiring** — Subscribe to runner events

### Phase D: Workspace Templates
17. **SCOUT.md** — Instrument exploration, parameter discovery, database queries
18. **WORKER.md** — Safety-first measurement execution, compliance monitoring
19. **ANALYST.md** — Python data analysis, curve fitting, visualization
20. **PLANNER.md** — Measurement design, safety analysis, parameter selection

## Pitfalls & Mitigations

| Pitfall | Mitigation |
|---------|------------|
| Model/Auth reuse | Pass parent's `ModelRegistry` + `AuthStorage` directly (read-only lookup) |
| Concurrent MCP access (bg delegate) | HTTP transport is request-based; shared-readonly adapter is read-only; safe for concurrent use |
| Worker adapter leak | `try/finally` in runner.run() always calls `ownAdapter.disconnect()` |
| Token budget overshoot | Dual check: `usage_update` events + `getContextUsage()` on each turn_end |
| submit_result not called | Fallback: save transcript file, synthesize partial result with transcript path |
| Recursive delegation | `delegate` tool never included in any subagent's tool set |
| Log directory growth | Auto-cleanup: delete oldest files when count > `maxLogFiles` (default 100) |
| Shared MemoryManager | `MemoryManager.search()` is read-only FTS5; safe to share |

## Codex Review Summary (gpt-5.3-codex, xhigh, 4 evaluators)

| Dimension | Score | Key feedback incorporated |
|-----------|-------|--------------------------|
| Architecture | 8/10 | Kept tool-as-agent; added bg integration for async |
| Safety | 6/10 | Kept annotation-based (deny-by-default is already robust); deferred allowlist to v2 |
| Context | 7/10 | Added submit_result tool (more reliable than XML); kept free string context for v1 |
| Physics fit | 7/10 | Increased turn/token budgets; added bg support for long sweeps |

**Deferred to v2**: Typed SubagentContext object, explicit tool allowlist, Safety Monitor role, async job-state API.

## Verification Plan

1. `npx tsc` — zero TypeScript errors
2. `npx vitest run` — all tests pass (existing + new)
3. Manual test: `npx qdevbot -m "Use the scout to list all instruments"` → verify delegate tool invoked, submit_result captured, transcript file created
4. Manual test: verify read-only MCP enforcement (scout cannot call destructive tools)
5. Manual test: verify Worker creates own MCP session
6. Manual test: verify token budget causes early termination with `status: "partial"`
7. Manual test: Ctrl+B backgrounds a long-running delegate call, check_background retrieves result
