# Phase 3 — Parallel Sub-agents & Frontmatter Roles

**Date:** 2026-04-30
**Status:** Approved (pre-implementation)
**Predecessors:** Phase 1 (tool ergonomics, PR #3), Phase 2 (harness behavior, PR #4), pruner format fix (PR #5)
**Roadmap source:** `research.md` §6 Phase 3 + §5 #4, #12

## Goal

Extend `delegate` to run multiple sub-agent tasks in parallel with role-aware concurrency safety, and migrate role configuration from TS-hardcoded `DEFAULT_ROLES` to YAML-frontmatter markdown files in `workspace/agents/`. Add two new roles — `qdev-research` and `qdev-measurement` — that act as a context firewall between the parent agent and read-only investigation / planning workflows.

## Non-goals

- Streaming partial results from children to the parent.
- `abortOnFirstError` semantics for `delegate`.
- Hot-reload of `workspace/agents/*.md` on file change.
- Adding a `fetch` tool (deferred; `qdev-research` will gain `fetch` in a follow-up).
- Cross-batch deduplication.
- Retiring any existing role.

## Architecture overview

```
delegate tool (src/tools/delegate.ts)
  schema: { tasks: [{role, task, context?}], maxConcurrency? }
  execute() → orchestrator.runMany(tasks, opts)
                         │
                         ▼
DelegateOrchestrator (src/subagent/orchestrator.ts)  [NEW]
  • Splits tasks by mcpAccess: writers (own-readwrite) vs readers
  • Promise.allSettled with bounded concurrency for readers
  • Sequential queue for writers
  • Returns SubagentResult[] in input order
  • Per-batch trace events (delegate_start / delegate_end)
                         │
                         ▼
SubagentRunner (unchanged behavior)
  .run({role, task, context}) → SubagentResult (one child)
                         ▲
                         │ uses RoleConfig from
Role registry (src/subagent/role-registry.ts)  [REWORKED]
  loadRoles(workspaceDir) → Map<string, RoleConfig & { promptBody }>
    • Read workspace/agents/*.md (gray-matter frontmatter)
    • Validate; merge over DEFAULT_ROLES fallback
    • Markdown body becomes role system prompt
```

Six role files ship in `workspace/agents/`:

| File | Source | Notes |
|---|---|---|
| `scout.md` | migrated from `workspace/subagent/SCOUT.md` | unchanged content |
| `worker.md` | migrated from `workspace/subagent/WORKER.md` | unchanged content |
| `analyst.md` | migrated from `workspace/subagent/ANALYST.md` | unchanged content |
| `planner.md` | migrated from `workspace/subagent/PLANNER.md` | unchanged content |
| `qdev-research.md` | new | read-only investigator |
| `qdev-measurement.md` | new | measurement planner (no `instrmcp.call`) |

The old `workspace/subagent/` directory is deleted. `prompt-builder.ts` reads `roleConfig.promptBody` directly instead of file-loading the old `<ROLE>.md`.

## Role frontmatter format

Each `workspace/agents/<role>.md` is YAML frontmatter + Markdown body:

```markdown
---
role: qdev-research
label: QDev Research
baseTools: [read]
customTools: [instrmcp, memory_search, fs_search, find_files, submit_result]
mcpAccess: shared-readonly
maxTurns: 80
maxTokens: 200000
workspaceFiles: [SOUL.md, INSTRUMENTS.md]
# optional:
# model: custom-anthropic/claude-sonnet-4-6
# thinkingLevel: high
---

# qdev-research

You are a read-only investigator…
```

**Required keys**: `role`, `label`, `baseTools`, `customTools`, `mcpAccess` (`shared-readonly` | `own-readwrite` | `none`), `maxTurns`, `maxTokens`.

**Optional keys**: `model`, `thinkingLevel`, `workspaceFiles`.

**Body**: becomes the role's system prompt. Replaces the existing `workspace/subagent/<ROLE>.md` files.

**Parsing dependency**: `gray-matter` (~5 KB), one new dep.

## Role-registry rework

`src/subagent/role-registry.ts` becomes:

```ts
export function loadRoles(workspaceDir: string): {
  roles: Map<string, RoleConfig & { promptBody: string }>;
  warnings: string[];
};

export function resolveRoleConfig(
  role: string,
  loaded: Map<string, RoleConfig & { promptBody: string }>,
  configOverrides?: SubagentConfig["roles"],
  runtimeOverrides?: Partial<RoleConfig>,
): RoleConfig & { promptBody: string };
```

**Type change**: `SubagentRole` becomes `string`, not the fixed enum. `KNOWN_DEFAULT_ROLES` keeps fallback definitions for `scout` / `worker` / `analyst` / `planner` only. New roles have no TS fallback — if `qdev-research.md` is missing, the role is unavailable.

**Override merge order** (unchanged): loaded → `configOverrides[role]` (from `setting.json`) → `runtimeOverrides`.

**`promptBody`** is new on the returned config; `prompt-builder.ts` consumes it directly. The old `promptFile` field is retired.

**Loader behavior**:

- Eager at `SubagentRunner` construction.
- Validates with TypeBox `Check`.
- Returns warnings for: missing files (existing roles only), malformed YAML, schema violations, unknown tool names in `customTools`, unknown `mcpAccess` values.
- Logs warnings to stderr once at startup; never blocks startup.

**Validation that `customTools` are registered**: `loadRoles` is called *after* the parent's tool inventory is built. The loader checks each `customTools` entry against the registered tool name set. Unregistered tool names produce a warning and the role falls back to `DEFAULT_ROLES` (or is rejected for new roles).

## DelegateOrchestrator

New file: `src/subagent/orchestrator.ts` (~150 lines).

```ts
export interface OrchestrationOptions {
  maxConcurrency?: number;  // default from config.subagent.maxConcurrency, fallback 4
}

export interface OrchestrationContext {
  roles: Map<string, RoleConfig>;
}

export class DelegateOrchestrator {
  constructor(
    private runner: SubagentRunner,
    private trace?: TraceEmitter,
  ) {}

  async runMany(
    tasks: SubagentRunOptions[],
    ctx: OrchestrationContext,
    opts?: OrchestrationOptions,
  ): Promise<SubagentResult[]>;
}
```

**Algorithm**:

1. For each task, look up `ctx.roles.get(task.role)`. Tasks with unknown roles get a synthetic error `SubagentResult` placeholder so the array stays positionally aligned with the input — they do not invoke the runner.
2. Partition surviving tasks by `mcpAccess`:
   - `writers`: `mcpAccess === "own-readwrite"`
   - `readers`: everything else (`shared-readonly`, `none`)
3. Emit `delegate_start { count, roles, max_concurrency }`.
4. Run **readers** with `Promise.allSettled` over a bounded pool of size `maxConcurrency` (default 4). Implementation: in-house promise queue, no external dep.
5. Run **writers** strictly sequentially. Writers do *not* block on readers — they share the time axis but run serially among themselves.
6. As each child settles, write its result into a results array indexed by original task position.
7. Emit `delegate_end { count, ok, failed, total_tokens, latency_ms }`.
8. Return `SubagentResult[]` in original input order.

**Concurrency pool helper**:

```ts
async function runWithConcurrency<T>(
  items: T[],
  worker: (item: T, idx: number) => Promise<SubagentResult>,
  cap: number,
): Promise<{ idx: number; result: PromiseSettledResult<SubagentResult> }[]>
```

In-flight set with size cap; on settle, dequeue next.

**Error handling per child**:

- Throw → orchestrator wraps as `{status:"error", errorMessage}` zero-budget result. Never propagates.
- Budget exceeded → already produces `{status:"partial"}` from `SubagentRunner`. Pass through.
- Unknown role → synthetic error result, runner not invoked.

**No batch-level abort**: one failing child never aborts siblings. Matches `Promise.allSettled` semantics.

## delegate tool schema

`src/tools/delegate.ts` is rewritten as a thin shim over the orchestrator.

```ts
const taskSchema = Type.Object({
  role: Type.String({ description: "Role name (must match a workspace/agents/<role>.md)." }),
  task: Type.String({ description: "Clear, specific task description for this subagent." }),
  context: Type.Optional(Type.String({ description: "Optional context to pass to the subagent." })),
});

const params = Type.Object({
  tasks: Type.Array(taskSchema, {
    minItems: 1,
    maxItems: 8,
    description:
      "List of subagent tasks to dispatch. Each task runs in an isolated session. " +
      "Read-only roles run in parallel (bounded). Writer roles run strictly sequentially. " +
      "Single-task delegations: pass a one-element array.",
  }),
  maxConcurrency: Type.Optional(Type.Integer({
    minimum: 1,
    maximum: 8,
    description: "Override the default concurrency cap for read-only roles (default 4).",
  })),
});
```

**Tool description** is built dynamically at session startup from the loaded role map — listing available roles + their labels + first-line blurb. New role files added by the user (e.g., `workspace/agents/qdev-debugger.md`) automatically appear in the tool description after restart.

**Backwards compatibility**: none. The single-task `{role, task, context}` schema is removed. Tests, docs, prompt examples are updated. Callers always pass `tasks: [{...}]`, including for single delegations.

**Execute**:

```ts
async execute(_callId, p) {
  const results = await orchestrator.runMany(
    p.tasks,
    { roles: this.loadedRoles },
    { maxConcurrency: p.maxConcurrency },
  );
  return {
    content: [{ type: "text", text: JSON.stringify(results.map(formatResult), null, 2) }],
    details: {},
  };
}
```

Returns `[{role, status, findings, warnings, dataPaths, usage, transcript, error?}, ...]` in input order.

## New role files

### `workspace/agents/qdev-research.md`

```markdown
---
role: qdev-research
label: QDev Research
baseTools: [read]
customTools: [instrmcp, memory_search, fs_search, find_files, submit_result]
mcpAccess: shared-readonly
maxTurns: 80
maxTokens: 200000
workspaceFiles: [SOUL.md, INSTRUMENTS.md]
---

# qdev-research

You are a read-only investigator for quantum-device measurement work.
Your role is to discover and report — never to act on hardware or modify state.

## What you do
- Investigate instrument capabilities via `instrmcp` (only `search`, `describe`, `status` operations).
- Read code, configs, and data files via `read`.
- Search the workspace via `fs_search` and `find_files`.
- Recall prior session knowledge via `memory_search`.
- Return findings in a structured `submit_result` call.

## What you do NOT do
- Never call `instrmcp` with the `call` operation. If you need a measurement run, hand back a plan and let the parent dispatch a measurement role.
- Never write or patch files.
- Never run shell commands.

## Output contract
Always finish with `submit_result`:
- `findings`: 3–8 concrete bullets (instrument name, parameter range, file path + line, etc.)
- `warnings`: anything that could affect downstream measurement decisions
- `dataPaths`: any files referenced
```

`fetch` is intentionally **omitted** — qdevBot does not currently register a `fetch` tool. Including it would trigger a startup warning. It will be added in a follow-up if/when a `fetch` tool ships.

### `workspace/agents/qdev-measurement.md`

```markdown
---
role: qdev-measurement
label: QDev Measurement Planner
baseTools: [read]
customTools: [instrmcp, safety_check, memory_search, plan, submit_result]
mcpAccess: shared-readonly
maxTurns: 80
maxTokens: 200000
workspaceFiles: [SOUL.md, SAFETY.md, INSTRUMENTS.md, WORKFLOW.md, TOOLS.md]
---

# qdev-measurement

You are a measurement planner. You design the next concrete measurement —
parameters, sweep ranges, expected outcomes, safety boundaries — and return
that plan to the parent for confirmation. You do not execute measurements.

## What you do
- Read current device state and prior measurements via `read` + `memory_search`.
- Inspect instruments (`instrmcp` search/describe/status only) to confirm parameter validity.
- Run `safety_check` on the proposed plan.
- Use `plan` to draft the measurement structure (steps, sweep params, stop conditions).
- Submit the plan via `submit_result` for parent confirmation.

## What you do NOT do
- Never call `instrmcp` with the `call` operation. Planning ends at submit_result.
- Never modify hardware state, run shell commands, or write files outside `plan`.

## Output contract
Always finish with `submit_result`:
- `findings`: the proposed plan as structured bullets — instrument, sweep parameter,
  range, step size, expected duration, expected outcome.
- `warnings`: safety boundary violations, parameter-out-of-range concerns, missing prerequisites.
- `dataPaths`: relevant prior data files (for the parent to compare against).
```

The `plan` tool name will be verified during implementation; if the registered name differs (e.g., `todo_write` / `todo_read`), the file is updated accordingly.

## Onboard integration

`qdevbot onboard` already does idempotent template-refresh while preserving user config. Phase 3 changes:

1. **Copy** `workspace/agents/` into `~/.qdevbot/workspace/agents/` if missing.
2. **Refresh** files matching prior shipped versions byte-for-byte. Edited copies are preserved with a one-line notice ("Local edits in `agents/<role>.md` preserved; new template at `<package-template-path>`").
3. **One-time cleanup** of `~/.qdevbot/workspace/subagent/` — delete files matching prior shipped versions; preserve user-edited copies with a notice.

Runtime resolution order:

1. `${workspaceDir}/agents/<role>.md` (user's installed copy).
2. *No further fallback.* Missing → `DEFAULT_ROLES[role]` for the 4 known roles, or rejected for the 2 new ones.

`workspaceDir` resolution is unchanged (ephemeral → bundled template path; normal → `~/.qdevbot/workspace/`).

## Telemetry

Add to `src/telemetry/trace.ts`:

```ts
| { type: "delegate_start"; count: number; roles: string[]; max_concurrency: number }
| { type: "delegate_end"; count: number; ok: number; failed: number; total_tokens: number; latency_ms: number }
```

Per-child observability is already covered by existing `tool_start`/`tool_end`/`message_end` events that each child's `SubagentRunner.run()` emits. The child trace emitter inherits from the parent so all events land in the same JSONL.

No `subagent_start`/`subagent_end` events — the existing per-tool events already mark child boundaries.

## Error handling matrix

| Failure | Where caught | Behavior |
|---|---|---|
| `tasks: []` | TypeBox `minItems:1` | Tool rejects pre-execute; LLM gets schema error |
| `tasks.length > 8` | TypeBox `maxItems:8` | Same as above |
| Unknown role in a task | Orchestrator pre-flight | Synthetic error in that slot; siblings proceed |
| Frontmatter file missing (existing role) | `loadRoles` | Fall back to `DEFAULT_ROLES`; startup warning |
| Frontmatter file missing (new role) | `loadRoles` | Role unavailable; `delegate` rejects calls with that role |
| Frontmatter unparseable / schema-invalid | `loadRoles` | Fall back; warning names the field |
| Tool name in `customTools` not registered | `loadRoles` | Fall back; warning names the unregistered tool |
| Child throws | `Promise.allSettled` | Wrapped as `{status:"error"}`; siblings proceed |
| Child budget exceeded | `SubagentRunner` (existing) | `{status:"partial"}`; passed through |
| Two writers in one batch | Orchestrator | Both run, strictly sequentially |
| `maxConcurrency` out of `[1, 8]` | TypeBox | Schema error |

## Testing strategy

**Unit tests (vitest, no live MCP):**

- `tests/test-role-registry.ts` — extended:
  - frontmatter happy path
  - missing file (existing role) → fallback
  - missing file (new role) → role unavailable
  - malformed YAML → fallback + warning
  - schema violation (bad type, unknown key) → fallback + warning
  - unknown tool in `customTools` → warning
  - override merge order (loaded → configOverrides → runtimeOverrides)

- `tests/test-subagent-orchestrator.ts` (NEW) — uses a stub `SubagentRunner`:
  - empty `tasks` → `[]`
  - single task → 1-element array
  - 5 readers, cap=2 → never more than 2 in flight (shared counter)
  - 2 writers → strictly sequential (overlap counter stays at 1)
  - mixed batch (3 readers + 2 writers, cap=2) → readers fan out, writers serial
  - unknown role in batch → that slot errors, others succeed
  - one child throws → siblings complete, order preserved

- `tests/test-delegate-tool.ts` — schema validation, dynamic description includes loaded roles, error wrapping for thrown children.

**Integration test:**

- `tests/test-subagent-parallel-integration.ts` (NEW) — in-memory mock model that immediately calls `submit_result`. Verifies a 3-task batch returns 3 results in input order, telemetry events fire, transcripts are written.

**Manual e2e tests** (`manual_test.md`):

1. **Onboard installs `agents/`**: precondition empty `~/.qdevbot/workspace/agents/`; `qdevbot onboard`; expect 6 files; `subagent/` gone or notices printed.
2. **Edited role file preserved**: edit `qdev-research.md`; bump package version; re-onboard; expect edit preserved.
3. **Single-task regression**: `tasks:[{role:"scout", task:"…"}]` → array of 1.
4. **Parallel readers**: 3 `qdev-research` tasks → 3 results, `delegate_start.count=3`, transcripts present.
5. **Writer serialization**: 2 `worker` tasks → trace shows non-overlapping execution windows.
6. **Unknown role**: mixed batch with one unknown role → that slot errors, valid slot succeeds.
7. **Telemetry**: every batch emits both `delegate_start` and `delegate_end`.

**Regression coverage**: 904+ existing vitest pass; Phase 1+2 telemetry events still fire (this PR only *adds* event variants).

## Implementation file map

| File | Change |
|---|---|
| `src/subagent/types.ts` | `SubagentRole` becomes `string`; `RoleConfig` gains `promptBody` (filled by loader); `promptFile` retired |
| `src/subagent/role-registry.ts` | Reworked: `loadRoles()`, `KNOWN_DEFAULT_ROLES` constant, frontmatter parser, validator |
| `src/subagent/orchestrator.ts` | NEW — `DelegateOrchestrator` + `runWithConcurrency` helper |
| `src/subagent/runner.ts` | Constructor calls `loadRoles()`; `resolveRoleConfig` reads from cached map |
| `src/subagent/prompt-builder.ts` | Reads `roleConfig.promptBody` directly; no file I/O for prompts |
| `src/tools/delegate.ts` | Schema rewrite (`tasks: [...]`); calls orchestrator; dynamic description |
| `src/telemetry/trace.ts` | Add `delegate_start` + `delegate_end` event variants and helpers |
| `src/agent.ts` | Construct `DelegateOrchestrator` alongside `SubagentRunner`; pass to delegate tool |
| `src/onboard.ts` (or equivalent) | Copy `workspace/agents/`; one-time cleanup of `workspace/subagent/` |
| `workspace/agents/scout.md` | NEW (migrated from `subagent/SCOUT.md`) |
| `workspace/agents/worker.md` | NEW (migrated) |
| `workspace/agents/analyst.md` | NEW (migrated) |
| `workspace/agents/planner.md` | NEW (migrated) |
| `workspace/agents/qdev-research.md` | NEW |
| `workspace/agents/qdev-measurement.md` | NEW |
| `workspace/subagent/` | DELETED entire directory |
| `tests/test-role-registry.ts` | Extended |
| `tests/test-subagent-orchestrator.ts` | NEW |
| `tests/test-delegate-tool.ts` | NEW or extended |
| `tests/test-subagent-parallel-integration.ts` | NEW |
| `package.json` | Add `gray-matter` |
| `manual_test.md` | NEW for the PR |
| `TODO.md` | Mark Phase 3 done after merge |

## Decisions log (clarified during brainstorming)

| Decision | Outcome |
|---|---|
| PR scope | A + B + C: parallel delegate, 2 new roles, frontmatter migration |
| Migration scope | All 6 roles in frontmatter; `DEFAULT_ROLES` becomes fallback only for the 4 existing roles |
| Concurrency policy | Hard-serialize writers (`own-readwrite`), parallel readers with configurable cap (default 4) |
| Result shape | Array of per-child summaries in input order; no aggregated header |
| Schema shape | Always `tasks: [...]`; backwards-incompatible |
| File lifecycle | Bundled template + `qdevbot onboard` copy to `~/.qdevbot/workspace/agents/` |
| Orchestration architecture | New `DelegateOrchestrator` class |
| Role loading | Eager at `SubagentRunner` construction with TS fallback |
