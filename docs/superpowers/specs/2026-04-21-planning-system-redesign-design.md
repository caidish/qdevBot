# Planning System Redesign — Design Spec

**Date:** 2026-04-21
**Status:** Approved for implementation planning
**Reference codebase:** `.ref_forgecode/` (Rust CLI cloned from `tailcallhq/forgecode`) — specifically `crates/forge_repo/src/agents/muse.md`, `crates/forge_app/src/hooks/pending_todos.rs`, `crates/forge_domain/src/tools/catalog.rs`

## Objective

Redesign qdevBot's planning system around a cleaner persona-vs-executor split, replacing the current mode-toggle + sandbox-wrapper approach. Introduce a first-class todo primitive with dynamic reminder injection. Remove redundant code paths and runtime machinery.

## Motivation

The current system has three distinct problems:

1. **Two planning paths.** `enter_plan_mode` (inline, with sandbox wrappers) and `delegate("planner", ...)` (subagent) both exist. Callers have to choose between them and neither path is clearly dominant.
2. **No runtime task tracking.** Tasks live only inside a plan markdown file's `## Tasks` checklist. If the agent forgets a task mid-session, nothing reminds it.
3. **Sandbox-wrapper complexity.** `src/planning/sandbox.ts` wraps `bash`, `edit`, `write` at runtime to restrict the planning agent's writes. The same effect is achievable by simply not giving the planner those tools — cleaner and easier to reason about.

## Architecture

### Before

- Main agent has `enter_plan_mode` / `exit_plan_mode` → flips a mode flag on `PlanManager`
- During plan mode, `bash` / `edit` / `write` are wrapped by `src/planning/sandbox.ts` to restrict writes to `workspace/plans/`
- `PlanManager` tracks a single "current plan" in memory with `active → approved/abandoned` status transitions
- `planner` subagent also exists, callable via the `delegate` tool — redundant second path
- No todo primitive

### After

- **Main agent** gets `todo_write` / `todo_read` alongside existing `delegate`
- **`planner` subagent** gets a new `plan` tool that writes immutable versioned markdown; it is the *only* role with plan-write capability
- **`transformContext` pipeline** gains a `pending_todos` reminder hook (4th stage, after auto-recall)
- **Deleted:** `enter_plan_mode`, `exit_plan_mode`, `PlanManager`, `src/planning/` directory, sandbox wrappers, plan-mode event types

### Rationale

- Clean persona-vs-executor split — no mode bookkeeping
- Sandbox wrappers become unnecessary: the planner simply doesn't have `write` / `bash` / `edit` in its toolset, same effect with less machinery
- One planning path instead of two
- Todo system gives the main agent a runtime-enforced task list — qdevBot's biggest current gap

### Tradeoffs

- Lose the "agent fluidly enters plan mode mid-turn" UX. Planning now always means spawning the subagent.
- For qdevBot's measurement workflows (which already lean on subagent delegation), this is acceptable. The todo system partially fills the gap for lighter "think through this" moments.

## Components

### A. `plan` tool (planner subagent only)

**Location:** `src/tools/plan.ts` (rewrite)

**Input:**
```typescript
{
  plan_name: string,   // e.g. "charge-stability-sweep"
  version: string,     // e.g. "v1", "v2"
  content: string,     // full markdown body
}
```

**Behavior:**
- Slugifies `plan_name` (lowercase, hyphens, strip non-alphanumeric)
- Writes to `{workspaceDir}/plans/{YYYY-MM-DD}-{slug}-{version}.md`
- Refuses overwrite — if path exists, returns error `"Plan file already exists at {path}. Bump the version."`
- Creates `plans/` directory on demand
- Returns `{filepath, plan_name, version}`

**Registration:** only in `planner` role's `customTools` (not exposed to the main agent).

### B. `todo_write` tool (main agent)

**Location:** `src/tools/todos.ts` (new)

**Input:**
```typescript
{
  todos: Array<{
    content: string,  // unique key — used for matching
    status: "pending" | "in_progress" | "completed" | "cancelled"
  }>
}
```

**Behavior:**
- Matches existing todos by exact `content` string
- New content → inserts; existing content → updates status
- Status `cancelled` → removes the entry
- Only changed items need to be sent per call; unchanged items persist
- Returns the updated full list

**Storage:** session-scoped in-memory `TodoManager` (`src/todos/manager.ts`). One instance per agent session, created alongside the session in `src/agent.ts`.

### C. `todo_read` tool (main agent)

**Input:** `{}`

**Behavior:** returns the current todo list. Primary use: re-orienting after compaction or after a subagent call.

### D. `pending_todos` reminder transform

**Location:** `src/todos/pending-reminder.ts` (new). Wired into `transformContext` in `src/agent.ts`.

**Pipeline position:** `pruner → state-loader → auto-recall → pending-todos` (last, so it sits closest to the user message).

**Logic:**
- On each `transformContext` call, read `TodoManager.getActive()` (pending + in_progress)
- Maintain `lastInjectedHash` on TodoManager; if current set hash equals last, skip (dedup)
- Skip injection entirely when the last message is a tool result (avoid noisy mid-tool-chain reminders)
- If non-empty and hash changed, prepend a system-reminder block to the last user message:

```
<pending-todos>
Reminder: active todos remain. Continue them or mark cancelled if no longer relevant.
- [pending] {content}
- [in_progress] {content}
</pending-todos>
```

**Config:** `config.todos = { enabled: true, reminderDedup: true }`

### E. Planner subagent updates

**`src/subagent/role-registry.ts:43`**
- Add `"plan"` to `customTools`
- Keep `submit_result` — now returns `{planFilepath, summary}` instead of inline plan content

**`workspace/subagent/PLANNER.md`** (rewrite)
- Mandate `plan` tool usage before `submit_result`
- Require checkbox format `- [ ]` in Tasks section
- Require sections: `## Objective`, `## Implementation Plan`, `## Verification`, `## Risks`

### F. TodoManager

**Location:** `src/todos/manager.ts` (new)

**Interface:**
```typescript
class TodoManager {
  upsert(todos: Array<{content: string, status: TodoStatus}>): Todo[];
  getAll(): Todo[];
  getActive(): Todo[];              // pending + in_progress
  getHash(): string;                // stable hash of active set
  markInjected(hash: string): void; // used by pending-todos transform
  lastInjectedHash: string | null;
  subscribe(listener: (todos: Todo[]) => void): () => void;  // for TUI
}
```

### G. TUI changes

- Remove plan-mode indicator from StatusBar
- Add `todos: {N} pending` — cyan when N > 0, dim when 0
- Remove `plan_mode_entered` / `plan_mode_exited` reducer actions
- Add `TODO_UPDATED` reducer action

## Data flow

### Main agent creates/updates todos

1. Agent calls `todo_write` with new or changed items
2. Tool handler upserts into `TodoManager`, emits `TODO_UPDATED` for TUI
3. Returns full current list as tool result
4. On next LLM call, `transformContext` pipeline runs; pending-todos transform sees hash changed, injects reminder block
5. Agent sees reminder, acts accordingly

### Main agent delegates to planner

1. Agent calls `delegate("planner", ...)`
2. New ephemeral Agent+AgentSession spawned with planner's system prompt (PLANNER.md) and toolset (`read`, `instrmcp` readonly, `memory_search`, `safety_check`, `plan`, `submit_result`)
3. Planner researches, designs, calls `plan` → file written to `workspace/plans/{date}-{slug}-v1.md`
4. Planner calls `submit_result({planFilepath, summary})`
5. Parent receives structured result, can read the plan file via `read` tool

## State persistence

### Todos across compaction

Todos live in `TodoManager` memory only. To survive compaction:

- Extend `src/compaction/state-extractor.ts` to recognize a `<todos>` XML block in compaction summary and write it to `{workspaceDir}/compaction/todos.md`
- Extend `src/compaction/state-loader.ts` to read that file and restore entries into `TodoManager` post-compaction
- Update `workspace/compaction/COMPACT.md` template to instruct the LLM to emit `<todos>` block alongside existing `<safety-boundaries>`, `<device-state>`, `<data-files>` blocks

### Plans across compaction

Plans are already durable on disk. No state transfer needed — the agent reads them via the `read` tool when relevant.

## File changes

### Deletions
- `src/planning/manager.ts`
- `src/planning/sandbox.ts`
- `src/planning/types.ts`
- `src/planning/` (entire directory)
- `tests/test-planning-e2e.ts`

### Rewrites
- `src/tools/plan.ts` — old `enter_plan_mode` / `exit_plan_mode` out, new `plan` tool in
- `workspace/subagent/PLANNER.md` — per spec E

### New files
- `src/todos/types.ts`
- `src/todos/manager.ts`
- `src/todos/pending-reminder.ts`
- `src/tools/todos.ts`
- `tests/test-plan-tool.ts`
- `tests/test-todo-manager.ts`
- `tests/test-pending-reminder.ts`
- `tests/test-agent-todos-e2e.ts`
- `tests/test-planner-delegate.ts`

### Modifications
- `src/agent.ts` — remove `PlanManager` + sandbox wiring; add `TodoManager` + pending-todos transform (4th pipeline stage)
- `src/tools/index.ts` — drop `enter_plan_mode` / `exit_plan_mode`; add `todo_write` / `todo_read`
- `src/tools/instrmcp.ts:160` — drop the plan-mode readonly gate (plan mode no longer exists; planner gets readonly access via role config)
- `src/subagent/role-registry.ts:43` — add `"plan"` to planner's `customTools`
- `src/tools/delegate.ts` — verify `planner` still registered (likely no change)
- `src/tui/StatusBar.tsx` + reducer — remove plan-mode indicator; add pending-todo count; swap reducer actions
- `src/config.ts` — drop plan-mode config keys; add `config.todos`
- `src/compaction/state-extractor.ts` + `state-loader.ts` — add `<todos>` block handling
- `workspace/compaction/COMPACT.md` — document `<todos>` block
- `workspace/WORKFLOW.md` — replace `enter_plan_mode` guidance with "delegate to planner; use todo_write for session tasks"
- `workspace/TOOLS.md` — document `todo_write`, `todo_read`; remove `enter_plan_mode` / `exit_plan_mode`
- `TODO.md` — mark planning-redesign phase complete on implementation

## Verification criteria

- [ ] Unit tests pass for `plan` tool, `TodoManager`, pending-reminder transform
- [ ] Integration test: main agent calls `todo_write`, reminder appears on next turn, dedup suppresses duplicate reminder
- [ ] Integration test: `delegate("planner", ...)` produces a file on disk at `workspace/plans/{date}-{slug}-v1.md` with correct structure
- [ ] `npx tsc` clean
- [ ] `npx vitest run` full suite green (462 existing + new tests)
- [ ] Manual test plan in `manual_test.md` passes — see Manual Testing section below
- [ ] TUI StatusBar shows `todos: N pending` correctly
- [ ] Compaction round-trip preserves active todos

## Manual testing

Per project convention, a `manual_test.md` is added at repo root with these cases:

1. **Plan delegation.** Start agent, ask "plan a charge stability measurement of my device". Expect delegation to planner, expect a new file at `workspace/plans/{today}-charge-stability-...-v1.md`, expect the plan content to include `## Objective`, `## Implementation Plan` (with `- [ ]` checkboxes), `## Verification`, `## Risks`.
2. **Todo lifecycle.** Start agent, ask a 3-step task. Expect `todo_write` call with 3 pending items. After agent completes step 1, expect `todo_write` updating status to completed. Interrupt with unrelated question — on the next turn, expect `<pending-todos>` block to appear.
3. **Todo dedup.** Same session, send a second unrelated message without changing todos — expect no `<pending-todos>` injection.
4. **Plan immutability.** Ask planner to "regenerate the plan with different parameters". Expect a `v2` file alongside `v1`, not an overwrite.
5. **Onboarding.** Run `qdevbot onboard` in a fresh dir. Expect new planner/todo docs in workspace template, config preserved if already present.

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| Existing users have `enter_plan_mode` muscle memory | Release note + updated WORKFLOW.md. qdevBot is pre-1.0; no migration shim. |
| Todo reminder becomes spammy for long sessions | Hash-based dedup; skip injection on tool-result turns. If still noisy, add cap (e.g., inject at most once per N turns). |
| Compaction loses todos | State-extractor / state-loader extension preserves `<todos>` block across compactions. |
| Planner produces sloppy plans without external validation | Accept for v1. Port `validate-plan.sh` from `.ref_forgecode/.forge/skills/create-plan/` if quality is insufficient in practice. |
| Plan file proliferation | Acceptable — immutability is the point. User can clean up manually. |

## Non-goals

- No `validate-plan.sh` in v1 (deferred)
- No todo-list persistence outside compaction state (todos are session-scoped)
- No changes to `measurement_plan` tool in `src/tools/instrmcp.ts` (domain-specific, unrelated)
- No hard cap on todo count (warn in StatusBar if >20)
- No backwards-compatibility shims for `enter_plan_mode` / `exit_plan_mode`

## Rollout order (to keep main green at each commit)

1. Add todo system (TodoManager, todo_write, todo_read, tests) — tools exist but unused by agent flow
2. Add pending-todos transform — wire into transformContext, tests
3. Add new `plan` tool + update planner role + PLANNER.md — old `enter/exit_plan_mode` and new `plan` coexist temporarily
4. Update workspace docs (WORKFLOW.md, TOOLS.md)
5. Extend compaction state-extractor / state-loader for `<todos>`
6. Delete `enter_plan_mode`, `exit_plan_mode`, `src/planning/`, sandbox wrappers, old tests — single mechanical commit
7. TUI updates — StatusBar, reducer
8. Update TODO.md
