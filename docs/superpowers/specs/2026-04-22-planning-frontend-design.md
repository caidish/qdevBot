# Planning Frontend & Standalone Module — Design Spec

**Date:** 2026-04-22
**Status:** Draft, awaiting user review
**Reference codebase:** `.ref_forgecode/` (specifically `crates/forge_app/src/fmt/todo_fmt.rs`, `crates/forge_app/src/user_prompt.rs`, `crates/forge_main/src/title_display.rs`)
**Builds on:** `2026-04-21-planning-system-redesign-design.md` (planning-system redesign already shipped on `main`)

## Objective

Give the planning system a real frontend (persistent TodoPanel + inline diff render + plan-file toast) **and** restructure it as a self-contained module under `src/planning/` so other code only touches a single facade.

## Motivation

The planning-system redesign (shipped 2026-04-21) wired `TodoManager` + `todo_write`/`todo_read` + `pending-todos` transform + `plan` tool. The TUI surface was minimal: a `{N} todos` count in the StatusBar. Three gaps:

1. **No always-visible state.** User has to scroll back and reconstruct from `todo_write` tool results, or trust the count. Multi-step measurements lose track easily.
2. **Tool result is raw JSON.** When `todo_write` fires, the user sees `✓ todo_write {"todos":[...full JSON...]}`. No diff signal, no styling, no idea what just changed.
3. **Plan files are invisible.** When the planner subagent writes `workspace/plans/*.md`, only the `delegate` tool's summary mentions it — buried in JSON.

Concurrently, planning code is scattered: `src/todos/` for state + transform, `src/tools/{plan,todos}.ts` for tools, scattered hooks in `src/agent.ts` / `src/tui/components/StatusBar.tsx` / `src/tui/App.tsx` / `src/compaction/state-extractor.ts`. Hard to reason about as a unit.

## Architecture

### Before
- `src/todos/` (manager, transform, types)
- `src/tools/{todos,plan}.ts` (tools)
- `src/compaction/state-extractor.ts` handles `<todos>` tag inline
- TUI exposes only counts via StatusBar

### After
- `src/planning/` is the single home for everything plan/todo-related, including its own React components.
- A single facade `createPlanningSystem({workspaceDir})` returns the manager, tools, transform, compaction restore, and two TUI components.
- `src/agent.ts`, `src/tui/App.tsx`, `src/tui/components/ToolPanel.tsx`, and `src/compaction/state-extractor.ts` are the *only* files outside `src/planning/` that import from it. Each integration is a one-call wiring point.

### Tradeoffs
- Putting `.tsx` files inside `src/planning/` (as `ui-*.tsx` siblings) breaks the convention that all TUI components live in `src/tui/components/`. Accepting this — "self-contained module" is the explicit user constraint.
- Toggle key `ctrl+\` is unusual; we accept it because `ctrl+l` collides with terminal clear and `ctrl+t` is already taken.
- Diff-only inline render means scrolling back through old conversations shows fragments — full state lives only in the panel. Accepted for noise reduction.

## Components

### A. Module structure (`src/planning/`)

```
src/planning/
├── index.ts              # createPlanningSystem facade
├── types.ts              # Todo, TodoStatus, TodoChange, TodoWriteResult, PlanningConfig
├── manager.ts            # TodoManager (moved + augmented with upsertWithDiff)
├── transform.ts          # createPendingTodosTransform (moved)
├── compaction.ts         # extractTodosBlock, restoreFromCompaction
├── render.ts             # pure: statusIcon, statusColor, formatTodoLine, diffSummary
├── tool-plan.ts          # createPlanTool (moved)
├── tool-todo-write.ts    # createTodoWriteTool — returns {before, after, change}
├── tool-todo-read.ts     # createTodoReadTool (moved)
├── ui-panel.tsx          # TodoPanel — persistent panel above input
├── ui-inline.tsx         # TodoInline — diff-only render in tool result slot
└── ui-plan-inline.tsx    # PlanInline — one-line plan-file toast
```
Flat layout, 12 files. All siblings; no subfolders. Matches existing `src/{memory,compaction}/` flat convention.

### B. `TodoManager.upsertWithDiff` (new method)

```typescript
interface TodoChange {
  added: Todo[];
  updated: Array<{ prev: Todo; next: Todo }>;
  removed: Todo[];
}
interface TodoWriteResult {
  before: Todo[];   // snapshot before this call
  after: Todo[];    // snapshot after this call
  change: TodoChange;
}

class TodoManager {
  // existing methods preserved
  upsertWithDiff(items: Array<{content: string, status: TodoStatus}>): TodoWriteResult;
}
```

The existing `upsert` method is kept (callers in tests etc.) and now calls `upsertWithDiff` internally, returning `result.after`.

### C. `todo_write` tool — return shape change

The tool's `execute` returns `TodoWriteResult` (JSON-serialized) instead of just the post-state list. This is what `TodoInline` reads to render the diff. Existing LLM-facing description text is unchanged — the LLM doesn't need to think about diff structure; it just calls the tool.

A `noop` flag is added when `change.added.length === 0 && change.updated.length === 0 && change.removed.length === 0`. `TodoInline` returns `null` for noop (suppresses inline render).

### D. `render.ts` (pure, no React)

```typescript
export type StatusIcon = "✓" | "⏵" | "○" | "✗";
export type StatusColor = "green" | "cyan" | "white" | "red";

export function statusIcon(status: TodoStatus): StatusIcon;
export function statusColor(status: TodoStatus): StatusColor;
export function formatTodoLine(todo: Todo): { icon: StatusIcon; color: StatusColor; text: string; strikethrough: boolean; bold: boolean; dim: boolean };
export function diffSummary(change: TodoChange): string;  // e.g. "1 changed, 2 added"
```

Used by both `TodoPanel` and `TodoInline`. Keeps style decisions in one file. No ANSI codes here — components apply Ink styling.

### E. `TodoPanel.tsx` (persistent, above input)

```
─── todos (3) ─────────────────────────────────────────
  ✓ Generate JSONL input file              (green, strikethrough)
  ⏵ Create JSON schema                     (cyan, bold)
  ○ Run for all cases                      (white)
───────────────────────────────────────────────────────
```

- Mounted in `src/tui/App.tsx` directly above `<InputBox>`.
- Subscribes to `manager` via `useEffect` (returns unsubscribe).
- Renders only when `manager.getAll().filter(t => t.status !== "cancelled").length > 0`.
- Cancelled items not shown (they're "removed" in the user's mental model).
- `panelCollapsed` state lives in TUI reducer (`PANEL_TOGGLED` action). Default `false`.
- Collapsed view: single line `─── todos: ✓3 ⏵1 ○2 (ctrl+\ to expand) ───`.
- Width: full terminal width. Height: 2 + N lines (N = visible items, no internal scroll — if huge, expect user to collapse).

### F. `TodoInline.tsx` (in conversation)

Mounted via one-line delegation in `src/tui/components/ToolPanel.tsx`:
```typescript
case "todo_write":
  return <TodoInline tool={tool} />;
```

Renders body only (Pi-Agent header `✓ todo_write` is already there). Diff-only:
```
  ⎿  ✓ Generate JSONL input file       (was ⏵ in_progress)
     ⏵ Create JSON schema              (was ○ pending)
```
- Returns `null` if result is `noop`. Suppressed entirely (no body line — Pi-Agent's tool header still renders).
- If result has no `change` field (older sessions / parse failure), also returns `null`. The integration in `ToolPanel.tsx` is:
  ```typescript
  if (tool.toolName === "todo_write") {
    const inline = <TodoInline tool={tool} />;
    if (inline.props.tool /* delegate decides null */) {
      const rendered = renderTodoInline(tool);  // pure function variant
      if (rendered !== null) return rendered;
    }
    // fall through to default ToolPanel render below
  }
  ```
  Concretely: expose both a pure function `renderTodoInline(tool): JSX | null` and the React component `TodoInline`. `ToolPanel.tsx` calls the pure variant so it can branch on null without rendering a wasted component.
- Removed items: red strikethrough with their previous status icon, suffix `(removed)`.

### G. `PlanInline.tsx` (plan-file toast)

```typescript
case "plan":
  return <PlanInline tool={tool} />;
```

Single line in conversation:
```
  ⎿  📋 Plan written: workspace/plans/2026-04-22-charge-stability-v1.md
```
- Cyan/yellow color (matches existing tool result styling).
- Path is relative to `workspaceDir` (resolved by `render.ts` helper, no hardcoded paths).
- On error (overwrite refused), shows `⚠ Plan exists: ... (bump version)` in red.

### H. Reducer changes

`src/tui/reducer.ts`:
- New action `TODOS_UPDATED` already exists (carries `todos: Array<{content, status}>`). Extend with optional `change` field for inline rendering metadata. Update count derivation to exclude cancelled.
- New action `PANEL_TOGGLED` flips `panelCollapsed` boolean.
- `AppState` gains `todos: Todo[]` (full list, not just counts) and `panelCollapsed: boolean`. Counts derived from `todos`.

### I. Key binding

`src/tui/App.tsx` adds `useInput` handler: when `key.ctrl && input === "\\"`, dispatch `{type: "PANEL_TOGGLED"}`.

### J. Compaction integration

`src/compaction/state-extractor.ts` keeps the generic `<safety-boundaries>`, `<device-state>`, `<data-files>` handling but the `<todos>` case becomes a one-line delegation:
```typescript
case "todos":
  planning.compaction.extract(content);  // workspaceDir captured in facade closure
  break;
```
Restoration on session start similarly delegates.

### K. `createPlanningSystem` facade

```typescript
export function createPlanningSystem(opts: { workspaceDir: string; config: PlanningConfig }) {
  const manager = new TodoManager();
  const tools = {
    todo_write: createTodoWriteTool(manager),
    todo_read: createTodoReadTool(manager),
    plan: createPlanTool(opts.workspaceDir),
  };
  const transform = createPendingTodosTransform(manager);
  const compaction = {
    restore: () => restoreFromCompaction(opts.workspaceDir, manager),
    extract: (content: string) => extractTodosBlock(content, opts.workspaceDir),
  };
  return { manager, tools, transform, compaction, TodoPanel, TodoInline, PlanInline };
}
```

`PlanningConfig` type lives in `src/planning/types.ts` (currently the only field is `pendingReminderEnabled`, may grow).

## Data flow

### `todo_write` lifecycle

1. LLM calls `todo_write({todos: [...]})`
2. Tool handler calls `manager.upsertWithDiff(items)` → `{before, after, change}`
3. Manager emits to subscribers → TUI dispatches `TODOS_UPDATED` → reducer updates `state.todos` → `TodoPanel` re-renders
4. Tool returns JSON `{before, after, change, noop}` as result
5. Pi-Agent sends result to LLM AND emits `tool_end` to TUI
6. TUI's `MessageList` renders the tool result via `ToolPanel.tsx` → delegates to `<TodoInline>` → renders diff (or null if noop)
7. On next LLM turn, `pending-todos` transform fires (unchanged behavior)

### `plan` tool lifecycle

1. Planner subagent calls `plan({plan_name, version, content})`
2. Tool writes file at `{workspaceDir}/plans/{date}-{slug}-{version}.md`
3. Returns `{filepath, plan_name, version}` (or error)
4. TUI's `ToolPanel` delegates to `<PlanInline>` → toast line

### Panel toggle

1. User presses `ctrl+\`
2. `useInput` handler in `App.tsx` dispatches `{type: "PANEL_TOGGLED"}`
3. Reducer flips `panelCollapsed`
4. `<TodoPanel collapsed={panelCollapsed}>` re-renders

## File changes

### New files
- `src/planning/index.ts`
- `src/planning/render.ts`
- `src/planning/ui-panel.tsx`
- `src/planning/ui-inline.tsx`
- `src/planning/ui-plan-inline.tsx`
- `src/planning/compaction.ts` (extracted from `src/compaction/state-extractor.ts` + `state-loader.ts`)
- `tests/planning/test-render.ts`
- `tests/planning/test-todo-panel.tsx`
- `tests/planning/test-todo-inline.tsx`
- `tests/planning/test-plan-inline.tsx`
- `tests/planning/test-manager-diff.ts`
- `tests/planning/test-e2e-real-conversation.ts` (gated on `RUN_E2E=1`)

### Moved / renamed
- `src/todos/types.ts` → `src/planning/types.ts` (extended with `TodoChange`, `TodoWriteResult`, `PlanningConfig`)
- `src/todos/manager.ts` → `src/planning/manager.ts` (adds `upsertWithDiff`)
- `src/todos/pending-reminder.ts` → `src/planning/transform.ts`
- `src/tools/plan.ts` → `src/planning/tool-plan.ts`
- `src/tools/todos.ts` → split into `src/planning/tool-todo-write.ts` + `src/planning/tool-todo-read.ts`
- `tests/test-todo-*.ts` → `tests/planning/test-*.ts`

### Modified
- `src/agent.ts` — replace direct `TodoManager`/transform/tool wiring with `createPlanningSystem` call; pass `manager` and `transform` into Pi-Agent as before; wire `compaction.restore` into `compactSession`
- `src/tui/App.tsx` — mount `<TodoPanel>` above `<InputBox>`; subscribe to manager; add `useInput` for `ctrl+\`; remove old `TODOS_UPDATED` count-only handling (now derived)
- `src/tui/components/ToolPanel.tsx` — add `case "todo_write" → <TodoInline>` and `case "plan" → <PlanInline>` (each one line)
- `src/tui/components/StatusBar.tsx` — change `{N} todos` to forgecode-style `✓N ⏵N ○N` breakdown
- `src/tui/reducer.ts` — switch `todoActiveCount`/`todoTotalCount` to `todos: Todo[]` + `panelCollapsed: boolean`; add `PANEL_TOGGLED`
- `src/tui/types.ts` — same shape changes
- `src/compaction/state-extractor.ts` — `<todos>` case delegates to planning
- `src/compaction/state-loader.ts` — `restoreTodosFromCompaction` becomes a thin re-export of `planning.compaction.restore` (or deleted entirely if no other callers)

### Deleted (after migration verified)
- `src/todos/` directory
- `src/tools/plan.ts`, `src/tools/todos.ts` (after re-export shims removed)

## Verification criteria

- [ ] `npx tsc` clean
- [ ] Unit tests pass: render functions, manager diff API, transform unchanged behavior
- [ ] Component tests (ink-testing-library): TodoPanel renders all states correctly, collapses/expands on PANEL_TOGGLED, hides when empty; TodoInline renders diff and returns null for noop; PlanInline renders toast
- [ ] Reducer tests: TODOS_UPDATED with diff, PANEL_TOGGLED toggles state
- [ ] Existing 678 tests still green after restructure (no regression)
- [ ] **Real-conversation e2e** (see Manual Testing section)

## Manual testing

`manual_test.md` is rewritten with these cases. The agent-test skill auto-runs them. Each must be executed against a real LLM call — no mocks.

### Test 1: Multi-step todo lifecycle (real conversation)
**Precondition:** clean session, `npx qdevbot` interactive in a real terminal.
**Steps:**
1. Prompt: "Calculate 1+1, then 1+2, then 1+3. Use the todo system."
2. Observe agent calls `todo_write` with 3 pending items.
**Expected:**
- Panel above input box shows all 3 items, all `○` white
- Inline render in conversation shows `(3 added)` diff
- StatusBar shows `○ 3` breakdown
3. Wait for agent to mark item 1 in_progress, then completed, then start item 2, etc.
**Expected after each transition:**
- Panel updates live (in_progress item shown `⏵` cyan bold; completed `✓` green strikethrough)
- Inline diff appears in conversation showing only the changed item with "(was X)" suffix
- StatusBar count updates
**Pass/Fail:** [ ]

### Test 2: ctrl+\ panel toggle
**Precondition:** session from Test 1 with active todos, panel visible.
**Steps:**
1. Press `ctrl+\`.
**Expected:** Panel collapses to single line `─── todos: ✓N ⏵N ○N (ctrl+\ to expand) ───`.
2. Press `ctrl+\` again.
**Expected:** Panel re-expands to full list.
**Pass/Fail:** [ ]

### Test 3: Plan-file toast (real subagent delegation)
**Precondition:** clean session.
**Steps:**
1. Prompt: "Plan a charge stability sweep of gate Vg1 with reasonable parameters."
2. Wait for `delegate("planner", ...)` call to complete.
**Expected:**
- Conversation shows `📋 Plan written: workspace/plans/2026-04-22-charge-stability-v1.md`
- File exists on disk at that path with the expected sections
**Pass/Fail:** [ ]

### Test 4: Empty-state hiding
**Precondition:** session with all todos completed or no todos.
**Steps:**
1. Mark all todos completed (or start fresh session).
**Expected:** Panel auto-hides; StatusBar shows no todo indicator.
**Pass/Fail:** [ ]

### Test 5: Compaction round-trip with real LLM
**Precondition:** session with 3+ active todos at varying statuses, near 90% context usage.
**Steps:**
1. Trigger `/compact`.
2. After compaction completes, observe panel.
**Expected:** Panel still shows the same todos with the same statuses (restored from `compaction/todos.md`).
**Pass/Fail:** [ ]

### Test 6: Docker E2E (regression)
**Precondition:** `docker/.env` configured, `qdevbench-sidecar-base:latest` built.
**Steps:**
1. Run `./docker/run.sh`.
**Expected:** `docker/artifacts/reward.txt` contains `1`. The agent log shows `delegate(planner)` and `todo_write` calls firing as before.
**Pass/Fail:** [ ]

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| `ctrl+\` may not work in some terminals (Windows, certain emulators) | Document that the binding can be remapped via env var `QDEVBOT_PANEL_TOGGLE`; default to `ctrl+\`. |
| Putting React components inside `src/planning/` (as `ui-*.tsx`) breaks the existing convention (TUI components in `src/tui/components/`) | Accepted — explicit user requirement for self-containment. Add a one-line comment in `src/planning/index.ts` documenting the deliberate divergence. |
| `TodoPanel` height grows unbounded with many todos | No internal scroll; user can press `ctrl+\` to collapse. If empirically painful, add scroll later. |
| Diff-only inline render loses information when scrolling back through old conversations | Accepted (user choice over verbose mode). Panel always shows current state. |
| Adding `before/after/change` to `todo_write` result inflates LLM context | The result was already the full post-state list; we're adding `before` (same size) and a `change` summary (small). Roughly 2× growth on `todo_write` results, but tool-result pruning already handles this for older calls. |
| Docker E2E might not exercise the new UI | Accepted — Docker E2E validates agent-side only. UI verification is the manual_test.md flow. |

## Non-goals

- No subagent-progress UI (planner's intermediate state stays invisible; existing `N sub` count is unchanged)
- No plan-file viewer / browser
- No drag-to-reorder, hover preview, or other rich interactions
- No persistence of `panelCollapsed` across sessions (resets to expanded each session)
- No live update during compaction (panel just refreshes after restore)

## Rollout order (one PR, single mechanical change)

This is a refactor + feature addition; main stays green throughout but the natural commit shape is:

1. Move `src/todos/` → `src/planning/`, update imports, no behavior change. `npx tsc` + tests green.
2. Add `upsertWithDiff` to `TodoManager`, change `todo_write` tool to return `TodoWriteResult`. Tests green.
3. Add `render.ts` with pure functions + tests.
4. Add `TodoPanel.tsx` + integration in `App.tsx` + reducer changes. Manual smoke.
5. Add `TodoInline.tsx` + delegation in `ToolPanel.tsx`. Manual smoke.
6. Add `PlanInline.tsx` + delegation. Manual smoke.
7. Add `ctrl+\` handler. Manual smoke.
8. Update StatusBar to forgecode-style breakdown.
9. Refactor `src/compaction/state-extractor.ts` to delegate the `<todos>` case.
10. Run all manual tests against real LLM. Update `manual_test.md` results.
11. Run Docker E2E. Verify reward=1.
12. Update `TODO.md` to mark this phase complete.
