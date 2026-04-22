# Planning Frontend & Standalone Module Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restructure the planning system into a self-contained `src/planning/` module and add a hybrid frontend (persistent `TodoPanel` above input + diff-only inline render on `todo_write` + plan-file toast).

**Architecture:** Move existing code (`src/todos/` + `src/tools/{plan,todos}.ts`) under `src/planning/` (flat, 12 files), expose a `createPlanningSystem({workspaceDir})` facade that returns `{manager, tools, transform, compaction, TodoPanel, TodoInline, PlanInline}`. Outside callers (`src/agent.ts`, `src/tui/App.tsx`, `src/tui/components/ToolPanel.tsx`, `src/compaction/state-extractor.ts`) only touch the facade. `TodoPanel` lives above `<InputBox>`, toggleable with `ctrl+\`. `TodoInline` and `PlanInline` are delegated from `ToolPanel.tsx` via one-line `case` switches.

**Tech Stack:** TypeScript ESM, React via Ink, `@sinclair/typebox` for tool schemas, `@mariozechner/pi-agent-core` + `@mariozechner/pi-coding-agent` SDK, vitest, ink-testing-library.

**Spec:** `docs/superpowers/specs/2026-04-22-planning-frontend-design.md`

**Reference:** `.ref_forgecode/crates/forge_app/src/fmt/todo_fmt.rs` (status icons, color rules, diff styling)

---

### Task 1: Rename `src/todos/` → `src/planning/` (no behavior change)

Pure mechanical move. Same exports, same logic, all imports updated. Establishes the new module home before any feature work.

**Files:**
- Move: `src/todos/types.ts` → `src/planning/types.ts`
- Move: `src/todos/manager.ts` → `src/planning/manager.ts`
- Move: `src/todos/pending-reminder.ts` → `src/planning/transform.ts` (rename)
- Move: `src/todos/index.ts` → `src/planning/index.ts`
- Modify: `src/agent.ts:39-40` (imports), `src/tools/index.ts:29-30` (imports), `src/tools/todos.ts:9` (import), `src/compaction/state-loader.ts:11-12` (imports)
- Move: `tests/test-todo-manager.ts` → `tests/planning/test-manager.ts`
- Move: `tests/test-pending-reminder.ts` → `tests/planning/test-transform.ts`
- Move: `tests/test-todos-compaction-roundtrip.ts` → `tests/planning/test-compaction-roundtrip.ts`

- [ ] **Step 1: Move files using git mv to preserve history**

```bash
mkdir -p src/planning tests/planning
git mv src/todos/types.ts src/planning/types.ts
git mv src/todos/manager.ts src/planning/manager.ts
git mv src/todos/pending-reminder.ts src/planning/transform.ts
git mv src/todos/index.ts src/planning/index.ts
rmdir src/todos
git mv tests/test-todo-manager.ts tests/planning/test-manager.ts
git mv tests/test-pending-reminder.ts tests/planning/test-transform.ts
git mv tests/test-todos-compaction-roundtrip.ts tests/planning/test-compaction-roundtrip.ts
```

- [ ] **Step 2: Update src/planning/index.ts to reference renamed transform file**

```typescript
export { TodoManager } from "./manager.js";
export type { Todo, TodoStatus, TodoEventListener } from "./types.js";
export { createPendingTodosTransform } from "./transform.js";
```

- [ ] **Step 3: Update src/agent.ts imports (lines 39-40)**

Find:
```typescript
import { createToolResultPruner, buildCompactInstructions, extractStateFiles, createStateLoaderTransform, restoreTodosFromCompaction } from "./compaction/index.js";
import { TodoManager, createPendingTodosTransform } from "./todos/index.js";
```
Replace with:
```typescript
import { createToolResultPruner, buildCompactInstructions, extractStateFiles, createStateLoaderTransform, restoreTodosFromCompaction } from "./compaction/index.js";
import { TodoManager, createPendingTodosTransform } from "./planning/index.js";
```

- [ ] **Step 4: Update src/tools/index.ts imports (lines 29-30)**

Find:
```typescript
import type { TodoManager } from "../todos/manager.js";
import { createTodoWriteTool, createTodoReadTool } from "./todos.js";
```
Replace with:
```typescript
import type { TodoManager } from "../planning/manager.js";
import { createTodoWriteTool, createTodoReadTool } from "./todos.js";
```

- [ ] **Step 5: Update src/tools/todos.ts import (line 9)**

Find:
```typescript
import type { TodoManager } from "../todos/manager.js";
```
Replace with:
```typescript
import type { TodoManager } from "../planning/manager.js";
```

- [ ] **Step 6: Update src/compaction/state-loader.ts imports (lines 11-12)**

Find:
```typescript
import type { TodoManager } from "../todos/manager.js";
import type { Todo, TodoStatus } from "../todos/types.js";
```
Replace with:
```typescript
import type { TodoManager } from "../planning/manager.js";
import type { Todo, TodoStatus } from "../planning/types.js";
```

- [ ] **Step 7: Update relative imports inside moved files**

In `src/planning/transform.ts` and `src/planning/manager.ts`, the `./types.js` and `./manager.js` relative imports already work without changes (siblings).

- [ ] **Step 8: Update test-file imports**

In `tests/planning/test-manager.ts`, `tests/planning/test-transform.ts`, `tests/planning/test-compaction-roundtrip.ts`: any `from "../src/todos/..."` → `from "../../src/planning/..."`. Use:

```bash
sed -i '' 's|../src/todos/|../../src/planning/|g' tests/planning/test-manager.ts tests/planning/test-transform.ts tests/planning/test-compaction-roundtrip.ts
```

- [ ] **Step 9: Verify TypeScript clean**

Run: `npx tsc --noEmit`
Expected: No errors. If any "Cannot find module './todos/...'" appears, you missed an import; grep `src/todos` to find stragglers.

- [ ] **Step 10: Verify all tests still pass**

Run: `npx vitest run`
Expected: 678 tests pass (same count as before; pure rename).

- [ ] **Step 11: Commit**

```bash
git add -A
git commit -m "refactor(planning): rename src/todos → src/planning (no behavior change)"
```

---

### Task 2: Move plan/todo tools into `src/planning/`

Move the two tool files from `src/tools/` into the planning module. Split `todos.ts` into separate write/read files for clarity.

**Files:**
- Create: `src/planning/tool-plan.ts` (move from `src/tools/plan.ts`)
- Create: `src/planning/tool-todo-write.ts` (extracted from `src/tools/todos.ts`)
- Create: `src/planning/tool-todo-read.ts` (extracted from `src/tools/todos.ts`)
- Delete: `src/tools/plan.ts`, `src/tools/todos.ts`
- Modify: `src/tools/index.ts:27,30,127` (imports + re-exports), `src/subagent/tool-factory.ts:21` (import)
- Move: `tests/test-plan-tool.ts` → `tests/planning/test-tool-plan.ts`
- Move: `tests/test-todos-tool.ts` → `tests/planning/test-tool-todos.ts`

- [ ] **Step 1: Move plan.ts**

```bash
git mv src/tools/plan.ts src/planning/tool-plan.ts
```

- [ ] **Step 2: Split todos.ts into two files — create tool-todo-write.ts**

Write `src/planning/tool-todo-write.ts`:
```typescript
/**
 * todo_write tool — wraps a TodoManager.
 * Inserts, updates, or removes items in the session todo list.
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { TodoManager } from "./manager.js";

const TodoStatusSchema = Type.Union([
  Type.Literal("pending"),
  Type.Literal("in_progress"),
  Type.Literal("completed"),
  Type.Literal("cancelled"),
]);

export function createTodoWriteTool(manager: TodoManager): ToolDefinition {
  const params = Type.Object({
    todos: Type.Array(
      Type.Object({
        content: Type.String({
          description:
            "Task description. Acts as a unique key — re-using the same content updates the existing entry.",
        }),
        status: TodoStatusSchema,
      }),
      {
        description:
          "List of todo items to insert or update. Use status='cancelled' to remove an entry. " +
          "Only changed items need to be sent — unchanged items persist across calls.",
      },
    ),
  });

  return {
    name: "todo_write",
    label: "Write Todos",
    description:
      "Create, update, or remove items in the session todo list. " +
      "Use this VERY frequently to track multi-step work. Mark todos in_progress when starting and completed when done. " +
      "Pending todos trigger an automatic reminder at the start of subsequent turns until they are completed or cancelled.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const updated = manager.upsert(p.todos);
      return ok({ todos: updated });
    },
  } as ToolDefinition;
}

function ok(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}
```

- [ ] **Step 3: Create tool-todo-read.ts**

Write `src/planning/tool-todo-read.ts`:
```typescript
/**
 * todo_read tool — wraps a TodoManager.
 * Returns the full current todo list for re-orientation (e.g., after compaction).
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { TodoManager } from "./manager.js";

export function createTodoReadTool(manager: TodoManager): ToolDefinition {
  const params = Type.Object({});

  return {
    name: "todo_read",
    label: "Read Todos",
    description:
      "Retrieve the current todo list for this session. Use after compaction or after a subagent call to re-orient.",
    parameters: params,
    async execute(
      _toolCallId: string,
      _p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      return ok({ todos: manager.getAll() });
    },
  } as ToolDefinition;
}

function ok(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}
```

- [ ] **Step 4: Delete the old combined file**

```bash
git rm src/tools/todos.ts
```

- [ ] **Step 5: Update src/planning/index.ts to export tools**

Replace contents:
```typescript
export { TodoManager } from "./manager.js";
export type { Todo, TodoStatus, TodoEventListener } from "./types.js";
export { createPendingTodosTransform } from "./transform.js";
export { createTodoWriteTool } from "./tool-todo-write.js";
export { createTodoReadTool } from "./tool-todo-read.js";
export { createPlanTool } from "./tool-plan.js";
```

- [ ] **Step 6: Update src/tools/index.ts**

Find (line 27): `import { createPlanTool } from "./plan.js";`
Replace: `import { createPlanTool } from "../planning/tool-plan.js";`

Find (line 30): `import { createTodoWriteTool, createTodoReadTool } from "./todos.js";`
Replace: `import { createTodoWriteTool, createTodoReadTool } from "../planning/index.js";`

Find (line 127): `export { createPlanTool } from "./plan.js";`
Replace: `export { createPlanTool } from "../planning/tool-plan.js";`

- [ ] **Step 7: Update src/subagent/tool-factory.ts (line 21)**

Find: `import { createPlanTool } from "../tools/plan.js";`
Replace: `import { createPlanTool } from "../planning/tool-plan.js";`

- [ ] **Step 8: Move test files**

```bash
git mv tests/test-plan-tool.ts tests/planning/test-tool-plan.ts
git mv tests/test-todos-tool.ts tests/planning/test-tool-todos.ts
sed -i '' 's|../src/tools/plan|../../src/planning/tool-plan|g; s|../src/tools/todos|../../src/planning/index|g' tests/planning/test-tool-plan.ts tests/planning/test-tool-todos.ts
```

- [ ] **Step 9: Verify TypeScript and tests**

Run: `npx tsc --noEmit && npx vitest run`
Expected: No errors. 678 tests pass.

- [ ] **Step 10: Commit**

```bash
git add -A
git commit -m "refactor(planning): move plan/todo tools into src/planning/"
```

---

### Task 3: Add diff-related types

Extend `src/planning/types.ts` with `TodoChange`, `TodoWriteResult`, `PlanningConfig`. These are pure type additions; no runtime behavior.

**Files:**
- Modify: `src/planning/types.ts`

- [ ] **Step 1: Replace src/planning/types.ts contents**

```typescript
export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface Todo {
  /** Unique key for this todo. Re-using a content string updates the existing entry. */
  content: string;
  status: TodoStatus;
}

export type TodoEventListener = (todos: Todo[]) => void;

/** Diff between two todo list snapshots, computed by TodoManager.upsertWithDiff. */
export interface TodoChange {
  added: Todo[];
  updated: Array<{ prev: Todo; next: Todo }>;
  removed: Todo[];
}

/** Return shape of TodoManager.upsertWithDiff and the todo_write tool result. */
export interface TodoWriteResult {
  before: Todo[];
  after: Todo[];
  change: TodoChange;
  /** True when no items were added, updated, or removed. */
  noop: boolean;
}

/** Configuration for the planning system. */
export interface PlanningConfig {
  pendingReminderEnabled: boolean;
}
```

- [ ] **Step 2: Verify TypeScript clean**

Run: `npx tsc --noEmit`
Expected: No errors. The new types are unused; that's fine.

- [ ] **Step 3: Commit**

```bash
git add src/planning/types.ts
git commit -m "feat(planning): add TodoChange, TodoWriteResult, PlanningConfig types"
```

---

### Task 4: Add `upsertWithDiff` to TodoManager

Add a method that returns a complete diff alongside the new state. Existing `upsert` delegates so callers don't break.

**Files:**
- Modify: `src/planning/manager.ts`
- Test: `tests/planning/test-manager-diff.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-manager-diff.ts`:
```typescript
import { describe, it, expect } from "vitest";
import { TodoManager } from "../../src/planning/manager.js";

describe("TodoManager.upsertWithDiff", () => {
  it("classifies first-time inserts as added", () => {
    const m = new TodoManager();
    const result = m.upsertWithDiff([
      { content: "A", status: "pending" },
      { content: "B", status: "pending" },
    ]);
    expect(result.before).toEqual([]);
    expect(result.after).toEqual([
      { content: "A", status: "pending" },
      { content: "B", status: "pending" },
    ]);
    expect(result.change.added).toEqual([
      { content: "A", status: "pending" },
      { content: "B", status: "pending" },
    ]);
    expect(result.change.updated).toEqual([]);
    expect(result.change.removed).toEqual([]);
    expect(result.noop).toBe(false);
  });

  it("classifies status changes as updated with prev/next", () => {
    const m = new TodoManager();
    m.upsertWithDiff([{ content: "A", status: "pending" }]);
    const result = m.upsertWithDiff([{ content: "A", status: "in_progress" }]);
    expect(result.before).toEqual([{ content: "A", status: "pending" }]);
    expect(result.after).toEqual([{ content: "A", status: "in_progress" }]);
    expect(result.change.updated).toEqual([
      { prev: { content: "A", status: "pending" }, next: { content: "A", status: "in_progress" } },
    ]);
    expect(result.change.added).toEqual([]);
    expect(result.change.removed).toEqual([]);
    expect(result.noop).toBe(false);
  });

  it("classifies cancelled status as removed", () => {
    const m = new TodoManager();
    m.upsertWithDiff([{ content: "A", status: "pending" }]);
    const result = m.upsertWithDiff([{ content: "A", status: "cancelled" }]);
    expect(result.after).toEqual([]);
    expect(result.change.removed).toEqual([{ content: "A", status: "pending" }]);
    expect(result.change.added).toEqual([]);
    expect(result.change.updated).toEqual([]);
  });

  it("returns noop=true when nothing changes", () => {
    const m = new TodoManager();
    m.upsertWithDiff([{ content: "A", status: "pending" }]);
    const result = m.upsertWithDiff([{ content: "A", status: "pending" }]);
    expect(result.noop).toBe(true);
    expect(result.change.added).toEqual([]);
    expect(result.change.updated).toEqual([]);
    expect(result.change.removed).toEqual([]);
  });

  it("upsert (legacy) still returns the full list", () => {
    const m = new TodoManager();
    const result = m.upsert([{ content: "A", status: "pending" }]);
    expect(result).toEqual([{ content: "A", status: "pending" }]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-manager-diff.ts`
Expected: FAIL with "manager.upsertWithDiff is not a function".

- [ ] **Step 3: Implement upsertWithDiff in src/planning/manager.ts**

Replace the `upsert` method block in `src/planning/manager.ts` (lines 19-35) with:
```typescript
  /** Insert / update / cancel todos. Returns the full updated list. */
  upsert(items: Array<{ content: string; status: TodoStatus }>): Todo[] {
    return this.upsertWithDiff(items).after;
  }

  /**
   * Insert / update / cancel todos and return the diff.
   * `before` is a snapshot prior to this call; `after` is the new state;
   * `change` classifies each item as added / updated / removed.
   * `noop` is true when nothing changed.
   */
  upsertWithDiff(
    items: Array<{ content: string; status: TodoStatus }>,
  ): TodoWriteResult {
    const before = this.getAll();
    const beforeMap = new Map(before.map((t) => [t.content, t]));

    const added: Todo[] = [];
    const updated: Array<{ prev: Todo; next: Todo }> = [];
    const removed: Todo[] = [];

    let changed = false;
    for (const item of items) {
      if (item.status === "cancelled") {
        const prev = beforeMap.get(item.content);
        if (prev && this._todos.delete(item.content)) {
          removed.push(prev);
          changed = true;
        }
      } else {
        const prev = beforeMap.get(item.content);
        if (!prev) {
          const next: Todo = { content: item.content, status: item.status };
          this._todos.set(item.content, next);
          added.push(next);
          changed = true;
        } else if (prev.status !== item.status) {
          const next: Todo = { content: item.content, status: item.status };
          this._todos.set(item.content, next);
          updated.push({ prev, next });
          changed = true;
        }
      }
    }

    if (changed) this._emit();

    const after = this.getAll();
    const noop = added.length === 0 && updated.length === 0 && removed.length === 0;
    return { before, after, change: { added, updated, removed }, noop };
  }
```

Also update the imports at the top of `src/planning/manager.ts`:
```typescript
import { createHash } from "crypto";
import type { Todo, TodoStatus, TodoEventListener, TodoWriteResult } from "./types.js";
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/planning/test-manager-diff.ts tests/planning/test-manager.ts`
Expected: All tests pass.

- [ ] **Step 5: Run the full suite to verify no regressions**

Run: `npx vitest run`
Expected: 683 tests pass (678 previous + 5 new).

- [ ] **Step 6: Commit**

```bash
git add tests/planning/test-manager-diff.ts src/planning/manager.ts
git commit -m "feat(planning): add TodoManager.upsertWithDiff"
```

---

### Task 5: Update `todo_write` tool to return `TodoWriteResult`

Change the tool's `execute` to call `upsertWithDiff` and return the full result. The LLM still sees a useful payload (the new state list); the additional fields enable diff rendering.

**Files:**
- Modify: `src/planning/tool-todo-write.ts`
- Test: `tests/planning/test-tool-todo-write.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-tool-todo-write.ts`:
```typescript
import { describe, it, expect } from "vitest";
import { TodoManager } from "../../src/planning/manager.js";
import { createTodoWriteTool } from "../../src/planning/tool-todo-write.js";

describe("todo_write tool", () => {
  it("returns TodoWriteResult JSON in tool result content", async () => {
    const manager = new TodoManager();
    const tool = createTodoWriteTool(manager);
    const result = await tool.execute("call-1", {
      todos: [
        { content: "A", status: "pending" },
        { content: "B", status: "pending" },
      ],
    });
    const text = (result.content[0] as { type: "text"; text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.before).toEqual([]);
    expect(parsed.after).toEqual([
      { content: "A", status: "pending" },
      { content: "B", status: "pending" },
    ]);
    expect(parsed.change.added).toHaveLength(2);
    expect(parsed.change.updated).toEqual([]);
    expect(parsed.change.removed).toEqual([]);
    expect(parsed.noop).toBe(false);
  });

  it("marks noop=true when nothing changes", async () => {
    const manager = new TodoManager();
    const tool = createTodoWriteTool(manager);
    await tool.execute("call-1", { todos: [{ content: "A", status: "pending" }] });
    const result = await tool.execute("call-2", {
      todos: [{ content: "A", status: "pending" }],
    });
    const text = (result.content[0] as { type: "text"; text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.noop).toBe(true);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-tool-todo-write.ts`
Expected: FAIL — `parsed.before` is undefined; current tool returns `{todos: [...]}`.

- [ ] **Step 3: Update tool-todo-write.ts execute method**

In `src/planning/tool-todo-write.ts`, change the `execute` body from:
```typescript
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const updated = manager.upsert(p.todos);
      return ok({ todos: updated });
    },
```
to:
```typescript
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const result = manager.upsertWithDiff(p.todos);
      return ok(result);
    },
```

- [ ] **Step 4: Run the new test and existing tool tests**

Run: `npx vitest run tests/planning/test-tool-todo-write.ts tests/planning/test-tool-todos.ts`
Expected: New test passes. The legacy `test-tool-todos.ts` may fail because it asserted on `{todos: [...]}` shape — fix it by updating those assertions to `parsed.after` (the new field equivalent), then both pass.

- [ ] **Step 5: Run the full suite**

Run: `npx vitest run`
Expected: All tests pass.

- [ ] **Step 6: Commit**

```bash
git add tests/planning/test-tool-todo-write.ts tests/planning/test-tool-todos.ts src/planning/tool-todo-write.ts
git commit -m "feat(planning): todo_write returns TodoWriteResult with diff"
```

---

### Task 6: Create `src/planning/render.ts` (pure functions)

Pure functions used by both `TodoPanel` and `TodoInline` for status rendering. No React, no ANSI codes — components apply Ink styling.

**Files:**
- Create: `src/planning/render.ts`
- Test: `tests/planning/test-render.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-render.ts`:
```typescript
import { describe, it, expect } from "vitest";
import {
  statusIcon,
  statusColor,
  formatTodoLine,
  diffSummary,
  formatPlanRelativePath,
} from "../../src/planning/render.js";
import type { Todo, TodoChange } from "../../src/planning/types.js";

describe("statusIcon", () => {
  it("maps each status to its icon", () => {
    expect(statusIcon("completed")).toBe("✓");
    expect(statusIcon("in_progress")).toBe("⏵");
    expect(statusIcon("pending")).toBe("○");
    expect(statusIcon("cancelled")).toBe("✗");
  });
});

describe("statusColor", () => {
  it("maps each status to its color", () => {
    expect(statusColor("completed")).toBe("green");
    expect(statusColor("in_progress")).toBe("cyan");
    expect(statusColor("pending")).toBe("white");
    expect(statusColor("cancelled")).toBe("red");
  });
});

describe("formatTodoLine", () => {
  it("returns icon, color, text, and styling flags for a pending todo", () => {
    const todo: Todo = { content: "Run sweep", status: "pending" };
    const line = formatTodoLine(todo);
    expect(line.icon).toBe("○");
    expect(line.color).toBe("white");
    expect(line.text).toBe("Run sweep");
    expect(line.strikethrough).toBe(false);
    expect(line.bold).toBe(false);
    expect(line.dim).toBe(false);
  });

  it("strikes through completed todos", () => {
    const todo: Todo = { content: "Done", status: "completed" };
    const line = formatTodoLine(todo);
    expect(line.strikethrough).toBe(true);
  });

  it("bolds in_progress todos", () => {
    const todo: Todo = { content: "Running", status: "in_progress" };
    const line = formatTodoLine(todo);
    expect(line.bold).toBe(true);
  });
});

describe("diffSummary", () => {
  it("summarizes a single update", () => {
    const change: TodoChange = {
      added: [],
      updated: [{ prev: { content: "A", status: "pending" }, next: { content: "A", status: "in_progress" } }],
      removed: [],
    };
    expect(diffSummary(change)).toBe("1 changed");
  });

  it("summarizes mixed changes with comma separation", () => {
    const change: TodoChange = {
      added: [{ content: "A", status: "pending" }, { content: "B", status: "pending" }],
      updated: [{ prev: { content: "C", status: "pending" }, next: { content: "C", status: "completed" } }],
      removed: [{ content: "D", status: "pending" }],
    };
    expect(diffSummary(change)).toBe("2 added, 1 changed, 1 removed");
  });

  it("returns empty string for empty change", () => {
    const change: TodoChange = { added: [], updated: [], removed: [] };
    expect(diffSummary(change)).toBe("");
  });
});

describe("formatPlanRelativePath", () => {
  it("strips workspaceDir prefix from absolute path", () => {
    expect(formatPlanRelativePath("/Users/me/.qdevbot/workspace/plans/2026-04-22-foo-v1.md", "/Users/me/.qdevbot/workspace")).toBe("plans/2026-04-22-foo-v1.md");
  });

  it("returns the path unchanged when prefix doesn't match", () => {
    expect(formatPlanRelativePath("/elsewhere/file.md", "/workspace")).toBe("/elsewhere/file.md");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-render.ts`
Expected: FAIL — module does not exist.

- [ ] **Step 3: Create src/planning/render.ts**

```typescript
/**
 * Pure rendering helpers shared by TodoPanel and TodoInline.
 * No React, no ANSI codes — callers apply Ink styling.
 */

import type { Todo, TodoStatus, TodoChange } from "./types.js";

export type StatusIcon = "✓" | "⏵" | "○" | "✗";
export type StatusColor = "green" | "cyan" | "white" | "red";

export function statusIcon(status: TodoStatus): StatusIcon {
  switch (status) {
    case "completed": return "✓";
    case "in_progress": return "⏵";
    case "pending": return "○";
    case "cancelled": return "✗";
  }
}

export function statusColor(status: TodoStatus): StatusColor {
  switch (status) {
    case "completed": return "green";
    case "in_progress": return "cyan";
    case "pending": return "white";
    case "cancelled": return "red";
  }
}

export interface TodoLineFormat {
  icon: StatusIcon;
  color: StatusColor;
  text: string;
  strikethrough: boolean;
  bold: boolean;
  dim: boolean;
}

export function formatTodoLine(todo: Todo): TodoLineFormat {
  return {
    icon: statusIcon(todo.status),
    color: statusColor(todo.status),
    text: todo.content,
    strikethrough: todo.status === "completed" || todo.status === "cancelled",
    bold: todo.status === "in_progress",
    dim: false,
  };
}

export function diffSummary(change: TodoChange): string {
  const parts: string[] = [];
  if (change.added.length > 0) parts.push(`${change.added.length} added`);
  if (change.updated.length > 0) parts.push(`${change.updated.length} changed`);
  if (change.removed.length > 0) parts.push(`${change.removed.length} removed`);
  return parts.join(", ");
}

/**
 * Strip the workspaceDir prefix from a plan filepath for display.
 * Falls back to the absolute path when the prefix doesn't match.
 */
export function formatPlanRelativePath(filepath: string, workspaceDir: string): string {
  const prefix = workspaceDir.endsWith("/") ? workspaceDir : workspaceDir + "/";
  if (filepath.startsWith(prefix)) return filepath.slice(prefix.length);
  return filepath;
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run tests/planning/test-render.ts`
Expected: All 13 assertions pass.

- [ ] **Step 5: Commit**

```bash
git add src/planning/render.ts tests/planning/test-render.ts
git commit -m "feat(planning): add pure render helpers"
```

---

### Task 7: Move compaction extract/restore into `src/planning/compaction.ts`

Extract todo-specific compaction logic from `src/compaction/state-extractor.ts` and `src/compaction/state-loader.ts` into the planning module. Existing extractor / loader delegate via the planning facade (added in Task 8).

**Files:**
- Create: `src/planning/compaction.ts`
- Test: `tests/planning/test-compaction.ts`
- Modify: (Task 9 will wire the delegation; this task only adds the new module + test)

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-compaction.ts`:
```typescript
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { extractTodosBlock, restoreFromCompaction } from "../../src/planning/compaction.js";
import { TodoManager } from "../../src/planning/manager.js";

describe("planning/compaction", () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "planning-compaction-"));
  });

  it("extractTodosBlock writes todos.md when block has content", () => {
    const block = "- [pending] Task A\n- [in_progress] Task B";
    extractTodosBlock(block, workspaceDir);
    const written = readFileSync(join(workspaceDir, "compaction", "todos.md"), "utf-8");
    expect(written).toBe(block);
  });

  it("restoreFromCompaction loads todos.md into manager", () => {
    mkdirSync(join(workspaceDir, "compaction"), { recursive: true });
    writeFileSync(
      join(workspaceDir, "compaction", "todos.md"),
      "- [pending] Task A\n- [in_progress] Task B\n- [completed] Task C",
      "utf-8",
    );
    const manager = new TodoManager();
    restoreFromCompaction(workspaceDir, manager);
    expect(manager.getAll()).toEqual([
      { content: "Task A", status: "pending" },
      { content: "Task B", status: "in_progress" },
      { content: "Task C", status: "completed" },
    ]);
  });

  it("restoreFromCompaction is a no-op when todos.md is missing", () => {
    const manager = new TodoManager();
    restoreFromCompaction(workspaceDir, manager);
    expect(manager.getAll()).toEqual([]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-compaction.ts`
Expected: FAIL — module does not exist.

- [ ] **Step 3: Create src/planning/compaction.ts**

```typescript
/**
 * Compaction integration for the planning system.
 * extractTodosBlock writes the <todos>...</todos> XML body verbatim to compaction/todos.md.
 * restoreFromCompaction reads compaction/todos.md and replaces the manager's state.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import type { TodoManager } from "./manager.js";
import type { Todo, TodoStatus } from "./types.js";

/**
 * Write the body of a <todos> compaction block to compaction/todos.md.
 * Caller has already extracted the inner content of the XML tag.
 */
export function extractTodosBlock(content: string, workspaceDir: string): void {
  const compactionDir = join(workspaceDir, "compaction");
  mkdirSync(compactionDir, { recursive: true });
  writeFileSync(join(compactionDir, "todos.md"), content, "utf-8");
}

/**
 * Read compaction/todos.md and restore entries into the given manager.
 * Each line should match `- [status] content` where status is one of
 * pending|in_progress|completed. Cancelled todos are not stored across compaction.
 * No-op when the file is absent.
 */
export function restoreFromCompaction(workspaceDir: string, manager: TodoManager): void {
  const filePath = join(workspaceDir, "compaction", "todos.md");
  if (!existsSync(filePath)) return;
  const text = readFileSync(filePath, "utf-8");
  const todos: Todo[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^- \[(pending|in_progress|completed)\]\s+(.+)$/);
    if (m) todos.push({ status: m[1] as TodoStatus, content: m[2].trim() });
  }
  if (todos.length > 0) manager.replaceAll(todos);
}
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `npx vitest run tests/planning/test-compaction.ts`
Expected: All 3 tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/planning/compaction.ts tests/planning/test-compaction.ts
git commit -m "feat(planning): add compaction extract/restore module"
```

---

### Task 8: Create `createPlanningSystem` facade

Single entry point exposing manager, tools, transform, compaction. UI components are added in later tasks and re-exported as they appear.

**Files:**
- Modify: `src/planning/index.ts` (replace simple re-exports with facade)
- Test: `tests/planning/test-facade.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-facade.ts`:
```typescript
import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createPlanningSystem } from "../../src/planning/index.js";

describe("createPlanningSystem", () => {
  let workspaceDir: string;
  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "planning-facade-"));
  });

  it("returns manager, tools, transform, and compaction", () => {
    const planning = createPlanningSystem({ workspaceDir, config: { pendingReminderEnabled: true } });
    expect(planning.manager).toBeDefined();
    expect(planning.tools.todo_write).toBeDefined();
    expect(planning.tools.todo_read).toBeDefined();
    expect(planning.tools.plan).toBeDefined();
    expect(typeof planning.transform).toBe("function");
    expect(typeof planning.compaction.restore).toBe("function");
    expect(typeof planning.compaction.extract).toBe("function");
  });

  it("compaction.restore wires manager and workspaceDir", () => {
    mkdirSync(join(workspaceDir, "compaction"), { recursive: true });
    writeFileSync(join(workspaceDir, "compaction", "todos.md"), "- [pending] X", "utf-8");
    const planning = createPlanningSystem({ workspaceDir, config: { pendingReminderEnabled: true } });
    planning.compaction.restore();
    expect(planning.manager.getAll()).toEqual([{ content: "X", status: "pending" }]);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-facade.ts`
Expected: FAIL — `createPlanningSystem` is not exported.

- [ ] **Step 3: Replace src/planning/index.ts with facade**

```typescript
/**
 * Planning module facade.
 *
 * NOTE: This module includes its own React (.tsx) UI components in
 * `ui-panel.tsx`, `ui-inline.tsx`, and `ui-plan-inline.tsx`. This deliberately
 * diverges from the convention that all TUI components live in
 * `src/tui/components/` — the planning system is intentionally self-contained
 * so that it can be reasoned about as a single unit.
 */

import { TodoManager } from "./manager.js";
import { createPendingTodosTransform } from "./transform.js";
import { createTodoWriteTool } from "./tool-todo-write.js";
import { createTodoReadTool } from "./tool-todo-read.js";
import { createPlanTool } from "./tool-plan.js";
import { extractTodosBlock, restoreFromCompaction } from "./compaction.js";
import type { PlanningConfig } from "./types.js";

export interface CreatePlanningSystemOptions {
  workspaceDir: string;
  config: PlanningConfig;
}

export function createPlanningSystem(opts: CreatePlanningSystemOptions) {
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
  return { manager, tools, transform, compaction };
}

// Existing exports kept for callers that don't use the facade (tests, etc.)
export { TodoManager } from "./manager.js";
export type {
  Todo,
  TodoStatus,
  TodoEventListener,
  TodoChange,
  TodoWriteResult,
  PlanningConfig,
} from "./types.js";
export { createPendingTodosTransform } from "./transform.js";
export { createTodoWriteTool } from "./tool-todo-write.js";
export { createTodoReadTool } from "./tool-todo-read.js";
export { createPlanTool } from "./tool-plan.js";
export { extractTodosBlock, restoreFromCompaction } from "./compaction.js";
```

- [ ] **Step 4: Run the test**

Run: `npx vitest run tests/planning/test-facade.ts`
Expected: Both tests pass.

- [ ] **Step 5: Run the full suite**

Run: `npx vitest run`
Expected: All tests pass (no regressions; existing imports still resolve).

- [ ] **Step 6: Commit**

```bash
git add src/planning/index.ts tests/planning/test-facade.ts
git commit -m "feat(planning): add createPlanningSystem facade"
```

---

### Task 9: Refactor `agent.ts` and compaction to use the facade

Remove direct `TodoManager`/transform wiring from `agent.ts` and delegate the `<todos>` compaction case through the facade.

**Files:**
- Modify: `src/agent.ts:39-40, 81, 216, 241, 278, 331, 353`
- Modify: `src/compaction/state-extractor.ts:11-16` (drop `<todos>` from generic map)
- Modify: `src/compaction/state-loader.ts` (delete `restoreTodosFromCompaction` — agent.ts now uses facade)
- Modify: `src/compaction/index.ts` (drop `restoreTodosFromCompaction` re-export if present)

- [ ] **Step 1: Update src/agent.ts imports (lines 39-40)**

Find:
```typescript
import { createToolResultPruner, buildCompactInstructions, extractStateFiles, createStateLoaderTransform, restoreTodosFromCompaction } from "./compaction/index.js";
import { TodoManager, createPendingTodosTransform } from "./planning/index.js";
```
Replace:
```typescript
import { createToolResultPruner, buildCompactInstructions, extractStateFiles, createStateLoaderTransform } from "./compaction/index.js";
import { createPlanningSystem } from "./planning/index.js";
import type { TodoManager } from "./planning/index.js";
```

- [ ] **Step 2: Replace direct TodoManager construction with the facade**

In `src/agent.ts`, find:
```typescript
  const todoManager = new TodoManager();
```
Replace with:
```typescript
  const planning = createPlanningSystem({
    workspaceDir,
    config: { pendingReminderEnabled: true },
  });
  const todoManager = planning.manager;
```

- [ ] **Step 3: Replace direct transform construction**

Find:
```typescript
  const pendingTodos = createPendingTodosTransform(todoManager);
```
Replace with:
```typescript
  const pendingTodos = planning.transform;
```

- [ ] **Step 4: Replace restoreTodosFromCompaction call**

Find (around line 331):
```typescript
      restoreTodosFromCompaction(workspaceDir, todoManager);
```
Replace with:
```typescript
      planning.compaction.restore();
```

- [ ] **Step 5: Update the compaction state-extractor to delegate**

Edit `src/compaction/state-extractor.ts`. The `<todos>` tag still needs to be extracted, but now via the planning facade. Replace the file with:
```typescript
/**
 * State extractor for compaction summaries.
 * Parses XML tags from the compaction summary and writes
 * structured state files to the workspace compaction directory.
 *
 * The <todos> tag is delegated to the planning module so the planning system
 * owns its own state extraction logic.
 */

import { writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { extractTodosBlock } from "../planning/index.js";

/** Map of generic XML tag names to output file names (excluding <todos>). */
const TAG_FILE_MAP: Record<string, string> = {
  "safety-boundaries": "safety.md",
  "device-state": "device-state.md",
  "data-files": "data-file.md",
};

export function extractTag(summary: string, tagName: string): string | null {
  const regex = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, "i");
  const match = summary.match(regex);
  if (!match) return null;
  return match[1].trim();
}

export function extractStateFiles(summary: string, workspaceDir: string): void {
  const compactionDir = join(workspaceDir, "compaction");
  mkdirSync(compactionDir, { recursive: true });

  for (const [tagName, fileName] of Object.entries(TAG_FILE_MAP)) {
    const content = extractTag(summary, tagName);
    if (content !== null) {
      writeFileSync(join(compactionDir, fileName), content, "utf-8");
    }
  }

  // Delegate the <todos> tag to the planning module
  const todosContent = extractTag(summary, "todos");
  if (todosContent !== null) {
    extractTodosBlock(todosContent, workspaceDir);
  }
}
```

- [ ] **Step 6: Drop restoreTodosFromCompaction from state-loader.ts**

Edit `src/compaction/state-loader.ts`: delete the `restoreTodosFromCompaction` export (lines 83-104) and remove now-unused imports:
- Remove `import type { TodoManager } from "../planning/manager.js";`
- Remove `import type { Todo, TodoStatus } from "../planning/types.js";`
- Remove the entire `restoreTodosFromCompaction` function

- [ ] **Step 7: Drop the re-export from src/compaction/index.ts**

Find any line in `src/compaction/index.ts` like:
```typescript
export { ..., restoreTodosFromCompaction } from "./state-loader.js";
```
Remove `restoreTodosFromCompaction` from the export list. If it was its own line, delete that line.

- [ ] **Step 8: Verify TypeScript and tests**

Run: `npx tsc --noEmit && npx vitest run`
Expected: Clean. Compaction round-trip test still passes (it now goes through the planning facade transparently).

- [ ] **Step 9: Commit**

```bash
git add src/agent.ts src/compaction/state-extractor.ts src/compaction/state-loader.ts src/compaction/index.ts
git commit -m "refactor(planning): wire createPlanningSystem facade through agent + compaction"
```

---

### Task 10: Build the rendered string for inline diff (pure function)

Pure function `renderTodoInlineLines(result)` that produces the array of lines for the inline diff. Returns `null` for noop. Used by the React component in Task 11 and tested standalone here.

**Files:**
- Create: `src/planning/render.ts` (extend with `renderTodoInlineLines`)
- Test: `tests/planning/test-render-inline.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-render-inline.ts`:
```typescript
import { describe, it, expect } from "vitest";
import { renderTodoInlineLines, renderPlanInlineLine } from "../../src/planning/render.js";
import type { TodoWriteResult } from "../../src/planning/types.js";

describe("renderTodoInlineLines", () => {
  it("returns null for noop result", () => {
    const result: TodoWriteResult = {
      before: [{ content: "A", status: "pending" }],
      after: [{ content: "A", status: "pending" }],
      change: { added: [], updated: [], removed: [] },
      noop: true,
    };
    expect(renderTodoInlineLines(result)).toBeNull();
  });

  it("renders one line per added todo", () => {
    const result: TodoWriteResult = {
      before: [],
      after: [
        { content: "A", status: "pending" },
        { content: "B", status: "pending" },
      ],
      change: {
        added: [
          { content: "A", status: "pending" },
          { content: "B", status: "pending" },
        ],
        updated: [],
        removed: [],
      },
      noop: false,
    };
    const lines = renderTodoInlineLines(result);
    expect(lines).toHaveLength(2);
    expect(lines![0]).toMatchObject({ icon: "○", text: "A", suffix: "(new)" });
    expect(lines![1]).toMatchObject({ icon: "○", text: "B", suffix: "(new)" });
  });

  it("renders one line per updated todo with (was X) suffix", () => {
    const result: TodoWriteResult = {
      before: [{ content: "A", status: "pending" }],
      after: [{ content: "A", status: "in_progress" }],
      change: {
        added: [],
        updated: [{ prev: { content: "A", status: "pending" }, next: { content: "A", status: "in_progress" } }],
        removed: [],
      },
      noop: false,
    };
    const lines = renderTodoInlineLines(result);
    expect(lines).toHaveLength(1);
    expect(lines![0]).toMatchObject({ icon: "⏵", text: "A", suffix: "(was pending)" });
  });

  it("renders removed todos with (removed) suffix using prior icon", () => {
    const result: TodoWriteResult = {
      before: [{ content: "A", status: "in_progress" }],
      after: [],
      change: {
        added: [],
        updated: [],
        removed: [{ content: "A", status: "in_progress" }],
      },
      noop: false,
    };
    const lines = renderTodoInlineLines(result);
    expect(lines).toHaveLength(1);
    expect(lines![0]).toMatchObject({ icon: "⏵", text: "A", suffix: "(removed)", color: "red", strikethrough: true });
  });
});

describe("renderPlanInlineLine", () => {
  it("renders success line with relative path", () => {
    const result = { filepath: "/ws/plans/2026-04-22-foo-v1.md", plan_name: "foo", version: "v1" };
    const line = renderPlanInlineLine(result, "/ws");
    expect(line).toEqual({
      kind: "success",
      icon: "📋",
      text: "Plan written: plans/2026-04-22-foo-v1.md",
    });
  });

  it("renders error line for plan_exists", () => {
    const result = { error: "plan_exists", filepath: "/ws/plans/2026-04-22-foo-v1.md", message: "..." };
    const line = renderPlanInlineLine(result, "/ws");
    expect(line).toEqual({
      kind: "error",
      icon: "⚠",
      text: "Plan exists: plans/2026-04-22-foo-v1.md (bump version)",
    });
  });

  it("returns null for unrecognized result shape", () => {
    expect(renderPlanInlineLine({}, "/ws")).toBeNull();
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-render-inline.ts`
Expected: FAIL — `renderTodoInlineLines` and `renderPlanInlineLine` are not exported.

- [ ] **Step 3: Append to src/planning/render.ts**

Append to `src/planning/render.ts`:
```typescript
import type { TodoWriteResult } from "./types.js";

export interface InlineTodoLine {
  icon: StatusIcon;
  color: StatusColor;
  text: string;
  suffix: string;        // e.g. "(was pending)", "(new)", "(removed)"
  strikethrough: boolean;
  bold: boolean;
}

export type PlanInlineLine =
  | { kind: "success"; icon: "📋"; text: string }
  | { kind: "error"; icon: "⚠"; text: string };

/**
 * Build inline diff lines for a todo_write result.
 * Returns null when noop. Order: removed → updated → added.
 */
export function renderTodoInlineLines(result: TodoWriteResult): InlineTodoLine[] | null {
  if (result.noop) return null;
  const lines: InlineTodoLine[] = [];

  for (const removedTodo of result.change.removed) {
    lines.push({
      icon: statusIcon(removedTodo.status),
      color: "red",
      text: removedTodo.content,
      suffix: "(removed)",
      strikethrough: true,
      bold: false,
    });
  }

  for (const { prev, next } of result.change.updated) {
    lines.push({
      icon: statusIcon(next.status),
      color: statusColor(next.status),
      text: next.content,
      suffix: `(was ${prev.status})`,
      strikethrough: next.status === "completed" || next.status === "cancelled",
      bold: next.status === "in_progress",
    });
  }

  for (const addedTodo of result.change.added) {
    lines.push({
      icon: statusIcon(addedTodo.status),
      color: statusColor(addedTodo.status),
      text: addedTodo.content,
      suffix: "(new)",
      strikethrough: addedTodo.status === "completed" || addedTodo.status === "cancelled",
      bold: addedTodo.status === "in_progress",
    });
  }

  return lines.length > 0 ? lines : null;
}

/**
 * Build a single inline line for a plan tool result.
 * Recognizes success ({filepath, plan_name, version}) and error ({error: "plan_exists", filepath, message}).
 * Returns null for any other shape.
 */
export function renderPlanInlineLine(
  result: unknown,
  workspaceDir: string,
): PlanInlineLine | null {
  if (result == null || typeof result !== "object") return null;
  const r = result as Record<string, unknown>;
  if (r.error === "plan_exists" && typeof r.filepath === "string") {
    const rel = formatPlanRelativePath(r.filepath, workspaceDir);
    return { kind: "error", icon: "⚠", text: `Plan exists: ${rel} (bump version)` };
  }
  if (typeof r.filepath === "string" && typeof r.plan_name === "string" && typeof r.version === "string") {
    const rel = formatPlanRelativePath(r.filepath, workspaceDir);
    return { kind: "success", icon: "📋", text: `Plan written: ${rel}` };
  }
  return null;
}
```

- [ ] **Step 4: Run tests**

Run: `npx vitest run tests/planning/test-render-inline.ts tests/planning/test-render.ts`
Expected: All tests pass.

- [ ] **Step 5: Commit**

```bash
git add src/planning/render.ts tests/planning/test-render-inline.ts
git commit -m "feat(planning): add renderTodoInlineLines and renderPlanInlineLine"
```

---

### Task 11: Reducer + types — switch to full `todos[]` array and `panelCollapsed`

Replace `todoActiveCount` / `todoTotalCount` (counts only) with the full `todos: Todo[]` array. Add `panelCollapsed: boolean` and `PANEL_TOGGLED` action.

**Files:**
- Modify: `src/tui/types.ts` (TUIState fields, add PANEL_TOGGLED action)
- Modify: `src/tui/reducer.ts` (initial state, TODOS_UPDATED, add PANEL_TOGGLED)
- Test: `tests/test-tui-reducer.ts` (extend existing) OR create `tests/planning/test-reducer.ts`

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-reducer.ts`:
```typescript
import { describe, it, expect } from "vitest";
import { tuiReducer, initialState } from "../../src/tui/reducer.js";

describe("TUI reducer — planning state", () => {
  it("initial state has empty todos and panel expanded", () => {
    expect(initialState.todos).toEqual([]);
    expect(initialState.panelCollapsed).toBe(false);
  });

  it("TODOS_UPDATED stores the full todos array", () => {
    const state = tuiReducer(initialState, {
      type: "TODOS_UPDATED",
      todos: [
        { content: "A", status: "pending" },
        { content: "B", status: "in_progress" },
        { content: "C", status: "completed" },
      ],
    });
    expect(state.todos).toEqual([
      { content: "A", status: "pending" },
      { content: "B", status: "in_progress" },
      { content: "C", status: "completed" },
    ]);
  });

  it("PANEL_TOGGLED flips panelCollapsed", () => {
    const a = tuiReducer(initialState, { type: "PANEL_TOGGLED" });
    expect(a.panelCollapsed).toBe(true);
    const b = tuiReducer(a, { type: "PANEL_TOGGLED" });
    expect(b.panelCollapsed).toBe(false);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-reducer.ts`
Expected: FAIL — `state.todos`, `state.panelCollapsed`, `PANEL_TOGGLED` undefined.

- [ ] **Step 3: Update src/tui/types.ts**

In `src/tui/types.ts`:

Find:
```typescript
  /** Number of pending + in_progress todos. */
  todoActiveCount: number;
  /** Total number of todos in the session. */
  todoTotalCount: number;
}
```
Replace with:
```typescript
  /** Full session todo list. Used by TodoPanel and StatusBar. */
  todos: Array<{ content: string; status: string }>;
  /** Whether the persistent TodoPanel is collapsed (single-line summary). */
  panelCollapsed: boolean;
}
```

In the `TUIAction` union, leave `TODOS_UPDATED` as is (signature unchanged) and add a new entry just below it:
```typescript
  | { type: "PANEL_TOGGLED" }
```

- [ ] **Step 4: Update src/tui/reducer.ts**

In `initialState`, replace:
```typescript
  activeSubagents: 0,
  todoActiveCount: 0,
  todoTotalCount: 0,
};
```
with:
```typescript
  activeSubagents: 0,
  todos: [],
  panelCollapsed: false,
};
```

In the `TODOS_UPDATED` case, replace:
```typescript
    case "TODOS_UPDATED": {
      const active = action.todos.filter(
        (t) => t.status === "pending" || t.status === "in_progress",
      ).length;
      return {
        ...state,
        todoActiveCount: active,
        todoTotalCount: action.todos.length,
      };
    }
```
with:
```typescript
    case "TODOS_UPDATED": {
      return { ...state, todos: action.todos };
    }

    case "PANEL_TOGGLED":
      return { ...state, panelCollapsed: !state.panelCollapsed };
```

- [ ] **Step 5: Run the new tests**

Run: `npx vitest run tests/planning/test-reducer.ts`
Expected: All 3 tests pass.

- [ ] **Step 6: Update StatusBar usage in App.tsx (temporary — full StatusBar redesign in Task 14)**

In `src/tui/App.tsx`, find:
```typescript
        todoActiveCount={state.todoActiveCount}
```
Replace with:
```typescript
        todos={state.todos}
```

In `src/tui/components/StatusBar.tsx`, replace the prop signature and rendering:

Find:
```typescript
  todoActiveCount?: number;
}
```
Replace with:
```typescript
  todos?: Array<{ content: string; status: string }>;
}
```

Find:
```typescript
export function StatusBar({ phase, mcpStatus, backgroundTaskCount, activeSubagents, contextUsage, isCompacting, todoActiveCount }: StatusBarProps) {
```
Replace with:
```typescript
export function StatusBar({ phase, mcpStatus, backgroundTaskCount, activeSubagents, contextUsage, isCompacting, todos }: StatusBarProps) {
  const todoActiveCount = todos
    ? todos.filter((t) => t.status === "pending" || t.status === "in_progress").length
    : 0;
```

This keeps the count-only display for now; Task 14 will add the breakdown.

- [ ] **Step 7: Verify TypeScript and full suite**

Run: `npx tsc --noEmit && npx vitest run`
Expected: Clean. The pre-existing `tests/test-tui.tsx` test that asserts on count display still passes because the formula is preserved.

- [ ] **Step 8: Commit**

```bash
git add src/tui/types.ts src/tui/reducer.ts src/tui/App.tsx src/tui/components/StatusBar.tsx tests/planning/test-reducer.ts
git commit -m "refactor(tui): switch reducer to full todos[] + panelCollapsed"
```

---

### Task 12: Build TodoPanel component

The persistent panel above `<InputBox>`. Renders only when at least one non-cancelled todo exists. Two visual modes: expanded (full list) and collapsed (single-line summary).

**Files:**
- Create: `src/planning/ui-panel.tsx`
- Test: `tests/planning/test-ui-panel.tsx`
- Modify: `src/planning/index.ts` (re-export TodoPanel)

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-ui-panel.tsx`:
```tsx
import React from "react";
import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import { TodoPanel } from "../../src/planning/ui-panel.js";

describe("TodoPanel", () => {
  it("renders nothing when todos is empty", () => {
    const { lastFrame } = render(<TodoPanel todos={[]} collapsed={false} />);
    expect(lastFrame() ?? "").toBe("");
  });

  it("renders nothing when only cancelled todos exist", () => {
    const { lastFrame } = render(
      <TodoPanel todos={[{ content: "X", status: "cancelled" }]} collapsed={false} />,
    );
    expect(lastFrame() ?? "").toBe("");
  });

  it("renders full list when expanded", () => {
    const { lastFrame } = render(
      <TodoPanel
        todos={[
          { content: "Task A", status: "completed" },
          { content: "Task B", status: "in_progress" },
          { content: "Task C", status: "pending" },
        ]}
        collapsed={false}
      />,
    );
    const out = lastFrame() ?? "";
    expect(out).toContain("todos (3)");
    expect(out).toContain("Task A");
    expect(out).toContain("Task B");
    expect(out).toContain("Task C");
    expect(out).toContain("✓");
    expect(out).toContain("⏵");
    expect(out).toContain("○");
  });

  it("renders single-line summary when collapsed", () => {
    const { lastFrame } = render(
      <TodoPanel
        todos={[
          { content: "A", status: "completed" },
          { content: "B", status: "in_progress" },
          { content: "C", status: "pending" },
          { content: "D", status: "pending" },
        ]}
        collapsed={true}
      />,
    );
    const out = lastFrame() ?? "";
    expect(out).toContain("todos:");
    expect(out).toContain("✓1");
    expect(out).toContain("⏵1");
    expect(out).toContain("○2");
    expect(out).toContain("ctrl+\\");
    expect(out).not.toContain("Task");
  });

  it("excludes cancelled items from the count and the list", () => {
    const { lastFrame } = render(
      <TodoPanel
        todos={[
          { content: "A", status: "pending" },
          { content: "X", status: "cancelled" },
        ]}
        collapsed={false}
      />,
    );
    const out = lastFrame() ?? "";
    expect(out).toContain("todos (1)");
    expect(out).not.toContain("X");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-ui-panel.tsx`
Expected: FAIL — `TodoPanel` not exported.

- [ ] **Step 3: Create src/planning/ui-panel.tsx**

```tsx
/**
 * TodoPanel — persistent panel above the input box, listing the session todos.
 * Two modes: expanded (full list) and collapsed (single-line summary).
 * Excludes cancelled items from both display and counts.
 */

import React from "react";
import { Box, Text } from "ink";
import { formatTodoLine } from "./render.js";
import type { Todo, TodoStatus } from "./types.js";

interface TodoPanelProps {
  todos: Array<{ content: string; status: string }>;
  collapsed: boolean;
}

function visibleTodos(todos: Array<{ content: string; status: string }>): Todo[] {
  return todos
    .filter((t) => t.status !== "cancelled")
    .map((t) => ({ content: t.content, status: t.status as TodoStatus }));
}

export function TodoPanel({ todos, collapsed }: TodoPanelProps) {
  const visible = visibleTodos(todos);
  if (visible.length === 0) return null;

  if (collapsed) {
    const counts = { completed: 0, in_progress: 0, pending: 0 };
    for (const t of visible) {
      if (t.status === "completed") counts.completed++;
      else if (t.status === "in_progress") counts.in_progress++;
      else if (t.status === "pending") counts.pending++;
    }
    return (
      <Box>
        <Text color="gray">─── todos: </Text>
        <Text color="green">✓{counts.completed}</Text>
        <Text color="gray"> </Text>
        <Text color="cyan">⏵{counts.in_progress}</Text>
        <Text color="gray"> </Text>
        <Text color="white">○{counts.pending}</Text>
        <Text color="gray"> (ctrl+\ to expand) ───</Text>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      <Text color="gray">─── todos ({visible.length}) ──────────</Text>
      {visible.map((todo) => {
        const f = formatTodoLine(todo);
        return (
          <Box key={todo.content}>
            <Text>  </Text>
            <Text color={f.color} bold={f.bold} strikethrough={f.strikethrough}>
              {f.icon} {f.text}
            </Text>
          </Box>
        );
      })}
    </Box>
  );
}
```

- [ ] **Step 4: Re-export from src/planning/index.ts**

Append to `src/planning/index.ts`:
```typescript
export { TodoPanel } from "./ui-panel.js";
```

- [ ] **Step 5: Run the test**

Run: `npx vitest run tests/planning/test-ui-panel.tsx`
Expected: All 5 tests pass.

- [ ] **Step 6: Commit**

```bash
git add src/planning/ui-panel.tsx src/planning/index.ts tests/planning/test-ui-panel.tsx
git commit -m "feat(planning): add TodoPanel component"
```

---

### Task 13: Wire TodoPanel into App.tsx + add `ctrl+\` toggle

Mount `<TodoPanel>` directly above `<InputBox>` and add the keyboard shortcut.

**Files:**
- Modify: `src/tui/App.tsx`
- Test: skipped (manual smoke; integration is glue, no isolated logic to unit-test)

- [ ] **Step 1: Add the TodoPanel import to App.tsx**

In `src/tui/App.tsx`, add to the imports:
```typescript
import { TodoPanel } from "../planning/index.js";
```

- [ ] **Step 2: Add the ctrl+\ handler to the global useInput**

In the global `useInput` block (`src/tui/App.tsx:66`), add a new case after the `ctrl+t` handler. Find:
```typescript
    if (key.ctrl && _input === "t") {
      toggleToolDetail();
      return;
    }
```
Add immediately after:
```typescript
    if (key.ctrl && _input === "\\") {
      dispatch({ type: "PANEL_TOGGLED" });
      return;
    }
```

- [ ] **Step 3: Mount TodoPanel above InputBox**

In `src/tui/App.tsx`, find:
```tsx
      {separator}
      <InputBox
        onSubmit={handleSubmit}
```
Replace with:
```tsx
      <TodoPanel todos={state.todos} collapsed={state.panelCollapsed} />
      {separator}
      <InputBox
        onSubmit={handleSubmit}
```

- [ ] **Step 4: Verify TypeScript**

Run: `npx tsc --noEmit`
Expected: Clean.

- [ ] **Step 5: Build dist and smoke test**

Run: `npx tsc && npx qdevbot -m "Use todo_write to create 3 pending todos: A, B, C. Don't do anything else."`

Expected: JSON output includes a `todo_write` tool_call entry with `args.todos` of length 3 and a `result` containing `before`, `after`, `change`, `noop` fields. (The TUI panel itself can't be verified from JSON mode; that happens in Task 18 manual tests.)

- [ ] **Step 6: Run full suite**

Run: `npx vitest run`
Expected: All tests pass.

- [ ] **Step 7: Commit**

```bash
git add src/tui/App.tsx
git commit -m "feat(tui): mount TodoPanel above input + add ctrl+\\ toggle"
```

---

### Task 14: Build TodoInline + delegate from ToolPanel

Inline diff render in the conversation when `todo_write` fires. One-line delegation in `ToolPanel.tsx`.

**Files:**
- Create: `src/planning/ui-inline.tsx`
- Modify: `src/planning/index.ts` (re-export)
- Modify: `src/tui/components/ToolPanel.tsx` (delegation)
- Test: `tests/planning/test-ui-inline.tsx`

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-ui-inline.tsx`:
```tsx
import React from "react";
import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import { TodoInline } from "../../src/planning/ui-inline.js";
import type { ToolExecution } from "../../src/tui/types.js";

function buildTool(resultObj: unknown): ToolExecution {
  return {
    id: "call-1",
    toolName: "todo_write",
    args: {},
    status: "completed",
    result: { content: [{ type: "text", text: JSON.stringify(resultObj) }] },
    startTime: 0,
    endTime: 1,
  };
}

describe("TodoInline", () => {
  it("renders nothing for noop", () => {
    const tool = buildTool({
      before: [],
      after: [],
      change: { added: [], updated: [], removed: [] },
      noop: true,
    });
    const { lastFrame } = render(<TodoInline tool={tool} />);
    expect(lastFrame() ?? "").toBe("");
  });

  it("renders one line per added todo with (new) suffix", () => {
    const tool = buildTool({
      before: [],
      after: [{ content: "A", status: "pending" }],
      change: {
        added: [{ content: "A", status: "pending" }],
        updated: [],
        removed: [],
      },
      noop: false,
    });
    const out = render(<TodoInline tool={tool} />).lastFrame() ?? "";
    expect(out).toContain("A");
    expect(out).toContain("(new)");
    expect(out).toContain("○");
  });

  it("renders updated todos with (was X) suffix", () => {
    const tool = buildTool({
      before: [{ content: "A", status: "pending" }],
      after: [{ content: "A", status: "in_progress" }],
      change: {
        added: [],
        updated: [{ prev: { content: "A", status: "pending" }, next: { content: "A", status: "in_progress" } }],
        removed: [],
      },
      noop: false,
    });
    const out = render(<TodoInline tool={tool} />).lastFrame() ?? "";
    expect(out).toContain("(was pending)");
    expect(out).toContain("⏵");
  });

  it("renders nothing when result has no parseable content", () => {
    const tool: ToolExecution = {
      id: "call-1",
      toolName: "todo_write",
      args: {},
      status: "completed",
      result: { content: [{ type: "text", text: "not json" }] },
      startTime: 0,
      endTime: 1,
    };
    const out = render(<TodoInline tool={tool} />).lastFrame() ?? "";
    expect(out).toBe("");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-ui-inline.tsx`
Expected: FAIL — `TodoInline` not exported.

- [ ] **Step 3: Create src/planning/ui-inline.tsx**

```tsx
/**
 * TodoInline — diff-only render of a todo_write tool result.
 * Mounted by ToolPanel.tsx for case "todo_write".
 * Returns null for noop or unparseable results so the parent can fall through.
 */

import React from "react";
import { Box, Text } from "ink";
import { renderTodoInlineLines } from "./render.js";
import type { TodoWriteResult } from "./types.js";
import type { ToolExecution } from "../tui/types.js";

interface TodoInlineProps {
  tool: ToolExecution;
}

function parseResult(tool: ToolExecution): TodoWriteResult | null {
  const r = tool.result;
  if (r == null || typeof r !== "object") return null;
  const obj = r as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return null;
  for (const item of obj.content as Array<Record<string, unknown>>) {
    if (item.type === "text" && typeof item.text === "string") {
      try {
        const parsed = JSON.parse(item.text);
        if (parsed && typeof parsed === "object" && "before" in parsed && "after" in parsed && "change" in parsed) {
          return parsed as TodoWriteResult;
        }
      } catch {
        // not JSON
      }
    }
  }
  return null;
}

export function TodoInline({ tool }: TodoInlineProps) {
  const parsed = parseResult(tool);
  if (!parsed) return null;
  const lines = renderTodoInlineLines(parsed);
  if (!lines || lines.length === 0) return null;

  return (
    <Box flexDirection="column" marginLeft={3}>
      {lines.map((line, i) => (
        <Box key={i}>
          <Text color="gray">⎿  </Text>
          <Text color={line.color} bold={line.bold} strikethrough={line.strikethrough}>
            {line.icon} {line.text}
          </Text>
          <Text color="gray">  {line.suffix}</Text>
        </Box>
      ))}
    </Box>
  );
}
```

- [ ] **Step 4: Re-export from src/planning/index.ts**

Append to `src/planning/index.ts`:
```typescript
export { TodoInline } from "./ui-inline.js";
```

- [ ] **Step 5: Delegate from ToolPanel.tsx**

In `src/tui/components/ToolPanel.tsx`, add the import at the top:
```typescript
import { TodoInline } from "../../planning/index.js";
```

In the `ToolPanel` function body, locate the line that declares `const durationSuffix = ...` (around line 372), and immediately after it (before the `// ── Compact view (default) ──` comment) insert:
```typescript
  if (tool.toolName === "todo_write" && tool.status === "completed") {
    return (
      <Box flexDirection="column">
        <Box>
          {statusIcon}
          <Text> </Text>
          <Text>{theme.toolName(`todo_write${durationSuffix}`)}</Text>
        </Box>
        <TodoInline tool={tool} />
      </Box>
    );
  }
```

`statusIcon` and `durationSuffix` are already in scope. `TodoInline` returns `null` for noop / unparseable results — in that case Ink simply renders the header line with no body, which is the desired behavior.

- [ ] **Step 6: Run the test**

Run: `npx vitest run tests/planning/test-ui-inline.tsx`
Expected: All 4 tests pass.

- [ ] **Step 7: Run the full suite**

Run: `npx vitest run`
Expected: All tests pass.

- [ ] **Step 8: Commit**

```bash
git add src/planning/ui-inline.tsx src/planning/index.ts src/tui/components/ToolPanel.tsx tests/planning/test-ui-inline.tsx
git commit -m "feat(planning): add TodoInline + delegate from ToolPanel"
```

---

### Task 15: Build PlanInline + delegate from ToolPanel

One-line plan-file toast for `plan` tool results.

**Files:**
- Create: `src/planning/ui-plan-inline.tsx`
- Modify: `src/planning/index.ts` (re-export)
- Modify: `src/tui/components/ToolPanel.tsx` (delegation)
- Test: `tests/planning/test-ui-plan-inline.tsx`

- [ ] **Step 1: Write the failing test**

Create `tests/planning/test-ui-plan-inline.tsx`:
```tsx
import React from "react";
import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import { PlanInline } from "../../src/planning/ui-plan-inline.js";
import type { ToolExecution } from "../../src/tui/types.js";

function buildTool(resultObj: unknown): ToolExecution {
  return {
    id: "call-1",
    toolName: "plan",
    args: {},
    status: "completed",
    result: { content: [{ type: "text", text: JSON.stringify(resultObj) }] },
    startTime: 0,
    endTime: 1,
  };
}

describe("PlanInline", () => {
  it("renders success line for a written plan", () => {
    const tool = buildTool({
      filepath: "/ws/plans/2026-04-22-foo-v1.md",
      plan_name: "foo",
      version: "v1",
    });
    const out = render(<PlanInline tool={tool} workspaceDir="/ws" />).lastFrame() ?? "";
    expect(out).toContain("📋");
    expect(out).toContain("Plan written");
    expect(out).toContain("plans/2026-04-22-foo-v1.md");
  });

  it("renders error line for plan_exists", () => {
    const tool = buildTool({
      error: "plan_exists",
      filepath: "/ws/plans/2026-04-22-foo-v1.md",
      message: "...",
    });
    const out = render(<PlanInline tool={tool} workspaceDir="/ws" />).lastFrame() ?? "";
    expect(out).toContain("⚠");
    expect(out).toContain("Plan exists");
    expect(out).toContain("(bump version)");
  });

  it("renders nothing for unrecognized result", () => {
    const tool = buildTool({ unrelated: true });
    const out = render(<PlanInline tool={tool} workspaceDir="/ws" />).lastFrame() ?? "";
    expect(out).toBe("");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/planning/test-ui-plan-inline.tsx`
Expected: FAIL — `PlanInline` not exported.

- [ ] **Step 3: Create src/planning/ui-plan-inline.tsx**

```tsx
/**
 * PlanInline — single-line toast for a plan tool result.
 * Mounted by ToolPanel.tsx for case "plan".
 * Returns null when the result doesn't match the expected success/error shapes.
 */

import React from "react";
import { Box, Text } from "ink";
import { renderPlanInlineLine } from "./render.js";
import type { ToolExecution } from "../tui/types.js";

interface PlanInlineProps {
  tool: ToolExecution;
  workspaceDir: string;
}

function parseResult(tool: ToolExecution): unknown {
  const r = tool.result;
  if (r == null || typeof r !== "object") return null;
  const obj = r as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return null;
  for (const item of obj.content as Array<Record<string, unknown>>) {
    if (item.type === "text" && typeof item.text === "string") {
      try {
        return JSON.parse(item.text);
      } catch {
        // not JSON
      }
    }
  }
  return null;
}

export function PlanInline({ tool, workspaceDir }: PlanInlineProps) {
  const parsed = parseResult(tool);
  const line = renderPlanInlineLine(parsed, workspaceDir);
  if (!line) return null;

  const color = line.kind === "success" ? "cyan" : "red";

  return (
    <Box marginLeft={3}>
      <Text color="gray">⎿  </Text>
      <Text color={color}>
        {line.icon} {line.text}
      </Text>
    </Box>
  );
}
```

- [ ] **Step 4: Re-export from src/planning/index.ts**

Append:
```typescript
export { PlanInline } from "./ui-plan-inline.js";
```

- [ ] **Step 5: Expose workspaceDir on QdevBotSession**

In `src/agent.ts`, find the `QdevBotSession` interface (line 70+) and add a new field after `todoManager`:
```typescript
  /** Absolute path to the workspace directory (used by TUI for plan-file display). */
  workspaceDir: string;
```

Find the returned object in `createQdevBotSession` (the `return {` at line 345) and add `workspaceDir,` to the returned object.

- [ ] **Step 6: Add WorkspaceDirContext in App.tsx**

In `src/tui/App.tsx`, change the React import:
```typescript
import React, { useReducer, useEffect, useCallback, useState, useRef, createContext } from "react";
```

Add right after the imports block:
```typescript
export const WorkspaceDirContext = createContext<string>("");
```

Wrap the JSX returned by `App` with the provider. Find:
```tsx
  return (
    <>
      <MessageList
```
Replace with:
```tsx
  return (
    <WorkspaceDirContext.Provider value={botSession.workspaceDir}>
      <MessageList
```

And the closing `</>` at the end of the return becomes `</WorkspaceDirContext.Provider>`.

- [ ] **Step 7: Delegate from ToolPanel.tsx**

In `src/tui/components/ToolPanel.tsx`, add imports:
```typescript
import { useContext } from "react";
import { PlanInline } from "../../planning/index.js";
import { WorkspaceDirContext } from "../App.js";
```

Inside the `ToolPanel` function, add at the very top of the function body (above `const cols = ...`):
```typescript
  const workspaceDir = useContext(WorkspaceDirContext);
```

Add a new branch immediately after the `todo_write` branch added in Task 14:
```typescript
  if (tool.toolName === "plan" && tool.status === "completed") {
    return (
      <Box flexDirection="column">
        <Box>
          {statusIcon}
          <Text> </Text>
          <Text>{theme.toolName(`plan${durationSuffix}`)}</Text>
        </Box>
        <PlanInline tool={tool} workspaceDir={workspaceDir} />
      </Box>
    );
  }
```

- [ ] **Step 8: Run the new test**

Run: `npx vitest run tests/planning/test-ui-plan-inline.tsx`
Expected: All 3 tests pass.

- [ ] **Step 9: Run the full suite**

Run: `npx tsc --noEmit && npx vitest run`
Expected: All tests pass.

- [ ] **Step 10: Commit**

```bash
git add src/planning/ui-plan-inline.tsx src/planning/index.ts src/tui/components/ToolPanel.tsx src/tui/App.tsx src/agent.ts tests/planning/test-ui-plan-inline.tsx
git commit -m "feat(planning): add PlanInline + delegate from ToolPanel via workspace context"
```

---

### Task 16: Update StatusBar to forgecode-style breakdown

Replace `{N} todos` with `✓N ⏵N ○N`.

**Files:**
- Modify: `src/tui/components/StatusBar.tsx`
- Test: `tests/test-statusbar-todos.tsx`

- [ ] **Step 1: Write the failing test**

Create `tests/test-statusbar-todos.tsx`:
```tsx
import React from "react";
import { describe, it, expect } from "vitest";
import { render } from "ink-testing-library";
import { StatusBar } from "../src/tui/components/StatusBar.js";

describe("StatusBar — todos breakdown", () => {
  it("does not render the todos slot when list is empty", () => {
    const out = render(<StatusBar phase="ready" todos={[]} />).lastFrame() ?? "";
    expect(out).not.toContain("✓");
    expect(out).not.toContain("⏵");
    expect(out).not.toContain("○");
  });

  it("renders status counts when todos exist", () => {
    const todos = [
      { content: "A", status: "completed" },
      { content: "B", status: "completed" },
      { content: "C", status: "in_progress" },
      { content: "D", status: "pending" },
      { content: "E", status: "pending" },
      { content: "F", status: "pending" },
    ];
    const out = render(<StatusBar phase="ready" todos={todos} />).lastFrame() ?? "";
    expect(out).toContain("✓2");
    expect(out).toContain("⏵1");
    expect(out).toContain("○3");
  });

  it("excludes cancelled todos from the breakdown", () => {
    const todos = [
      { content: "A", status: "pending" },
      { content: "X", status: "cancelled" },
    ];
    const out = render(<StatusBar phase="ready" todos={todos} />).lastFrame() ?? "";
    expect(out).toContain("○1");
    expect(out).not.toContain("✗");
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `npx vitest run tests/test-statusbar-todos.tsx`
Expected: FAIL — current StatusBar shows "N todos" not breakdown.

- [ ] **Step 3: Update StatusBar to render the breakdown**

In `src/tui/components/StatusBar.tsx`, find the existing block:
```tsx
        {todoActiveCount != null && todoActiveCount > 0 && (
          <Text>{theme.separator(" | ")}<Text color="cyan">{todoActiveCount} todos</Text></Text>
        )}
```
Replace with:
```tsx
        {todos && todos.length > 0 && (() => {
          const counts = { completed: 0, in_progress: 0, pending: 0 };
          for (const t of todos) {
            if (t.status === "completed") counts.completed++;
            else if (t.status === "in_progress") counts.in_progress++;
            else if (t.status === "pending") counts.pending++;
          }
          if (counts.completed + counts.in_progress + counts.pending === 0) return null;
          return (
            <Text>
              {theme.separator(" | ")}
              <Text color="green">✓{counts.completed}</Text>
              <Text> </Text>
              <Text color="cyan">⏵{counts.in_progress}</Text>
              <Text> </Text>
              <Text color="white">○{counts.pending}</Text>
            </Text>
          );
        })()}
```

Also remove the now-unused `todoActiveCount` derivation added in Task 11 step 6 (it was a placeholder). Find:
```typescript
  const todoActiveCount = todos
    ? todos.filter((t) => t.status === "pending" || t.status === "in_progress").length
    : 0;
```
Remove that line.

- [ ] **Step 4: Run the new test**

Run: `npx vitest run tests/test-statusbar-todos.tsx`
Expected: All 3 tests pass.

- [ ] **Step 5: Run the full suite**

Run: `npx vitest run`
Expected: All tests pass. The pre-existing `tests/test-tui.tsx` may fail if it asserted on "N todos" text — if so, update its assertion to use the new breakdown format (e.g., expect `✓` or `○`).

- [ ] **Step 6: Commit**

```bash
git add src/tui/components/StatusBar.tsx tests/test-statusbar-todos.tsx
git commit -m "feat(tui): StatusBar shows ✓N ⏵N ○N todo breakdown"
```

---

### Task 17: Rewrite manual_test.md and update TODO.md

Replace the existing `manual_test.md` with the 6 real-LLM e2e cases from the spec. Add a TODO.md entry for this phase.

**Files:**
- Modify: `manual_test.md` (replace)
- Modify: `TODO.md` (add entry)

- [ ] **Step 1: Write manual_test.md**

Replace the entire contents of `/Users/caijiaqi/Documents/GitHub/qdevBot/manual_test.md` with:

```markdown
# Manual Tests — Planning Frontend (2026-04-22)

All tests must run against a real LLM in a real terminal — no mocks.

## Test 1: Multi-step todo lifecycle (real conversation)
**Precondition:** clean session, `npx qdevbot` interactive in a real terminal (not --plain).
**Steps:**
1. Prompt: `Calculate 1+1, then 1+2, then 1+3. Use the todo system to track each calculation as a separate task.`
2. Observe agent calls `todo_write` with 3 pending items.
**Expected immediately after first todo_write:**
- TodoPanel above input box shows all 3 items, all with `○` (white).
- Inline render in conversation under the `todo_write` line shows `(new)` suffix on each.
- StatusBar shows `○3` (no completed/in_progress yet).
3. Wait for the agent to mark item 1 in_progress, then completed, then item 2, etc.
**Expected after each transition:**
- TodoPanel updates live (in_progress is `⏵` cyan bold; completed is `✓` green strikethrough).
- Inline diff appears in the conversation showing only the changed item with `(was X)` suffix.
- StatusBar count updates each time.
**Pass/Fail:** [ ]

## Test 2: ctrl+\ panel toggle
**Precondition:** session from Test 1 with active todos, panel visible.
**Steps:**
1. Press `ctrl+\`.
**Expected:** Panel collapses to single line `─── todos: ✓N ⏵N ○N (ctrl+\ to expand) ───`.
2. Press `ctrl+\` again.
**Expected:** Panel re-expands to full list.
**Pass/Fail:** [ ]

## Test 3: Plan-file toast (real subagent delegation)
**Precondition:** clean session.
**Steps:**
1. Prompt: `Plan a charge stability sweep of gate Vg1 with reasonable parameters.`
2. Wait for `delegate("planner", ...)` call to complete.
**Expected:**
- Conversation shows `📋 Plan written: plans/2026-04-22-charge-stability-...-v1.md` in cyan.
- File exists on disk at the indicated path.
- File contains sections: `## Objective`, `## Implementation Plan`, `## Verification`, `## Risks`.
**Pass/Fail:** [ ]

## Test 4: Empty-state hiding
**Precondition:** session with all todos completed (or no todos).
**Steps:**
1. From a session with 1+ todos, mark all completed via further prompts; then start a new session.
**Expected:**
- TodoPanel auto-hides when there are no non-cancelled todos.
- StatusBar omits the todo breakdown entirely (no `✓N` slot).
**Pass/Fail:** [ ]

## Test 5: Compaction round-trip with real LLM
**Precondition:** session with 3+ active todos at varying statuses, near 70%+ context usage.
**Steps:**
1. Trigger `/compact`.
2. Wait for compaction to complete.
3. Observe the panel.
**Expected:** Panel shows the same todos with the same statuses (restored from `compaction/todos.md`).
**Pass/Fail:** [ ]

## Test 6: Docker E2E (regression)
**Precondition:** `docker/.env` configured, `qdevbench-sidecar-base:latest` built.
**Steps:**
1. Run `./docker/run.sh`.
**Expected:**
- `docker/artifacts/reward.txt` contains `1`.
- The agent log (`docker/artifacts/agent.log`) shows at least one `delegate(planner)` and one `todo_write` call firing.
**Pass/Fail:** [ ]
```

- [ ] **Step 2: Add a TODO.md entry**

In `/Users/caijiaqi/Documents/GitHub/qdevBot/TODO.md`, near the top, add:
```markdown
- [ ] **Planning Frontend & Standalone Module (2026-04-22)** — TodoPanel above input, diff-only inline render, plan-file toast, ctrl+\ toggle, src/planning/ flat module. See `docs/superpowers/specs/2026-04-22-planning-frontend-design.md`.
```

(If TODO.md uses a different format, follow the existing convention.)

- [ ] **Step 3: Commit**

```bash
git add manual_test.md TODO.md
git commit -m "docs(planning): rewrite manual_test.md for new frontend + TODO entry"
```

---

### Task 18: Final verification

Run the full automated suite, the manual tests, and Docker E2E. Mark TODO.md complete on green. No code changes; this task only verifies and (potentially) catches regressions.

**Files:**
- Modify: `TODO.md` (mark complete on green)

- [ ] **Step 1: Full TypeScript check**

Run: `npx tsc --noEmit`
Expected: Clean.

- [ ] **Step 2: Full automated test suite**

Run: `npx vitest run`
Expected: All tests pass. Total count should be roughly 678 + ~30 new tests = ~708.

- [ ] **Step 3: Real-LLM smoke (JSON mode)**

Run: `npx tsc && npx qdevbot -m "Calculate 1+1, 1+2, 1+3 using the todo system." --thinking minimal`
Expected: JSON output includes 3+ `todo_write` tool_call entries with `result` containing `change` field. Status transitions visible.

- [ ] **Step 4: Run manual tests 1–5 in interactive mode**

Launch `npx qdevbot` and walk through `manual_test.md` Tests 1, 2, 3, 4, 5. Update each `Pass/Fail: [ ]` to `[x]` (or document failures).

- [ ] **Step 5: Run Docker E2E (Test 6)**

Run: `./docker/run.sh`
Expected: `docker/artifacts/reward.txt` contains `1`. Update Test 6 in `manual_test.md`.

- [ ] **Step 6: Mark TODO.md complete**

If all manual tests pass, update the TODO.md entry from `- [ ]` to `- [x]`.

- [ ] **Step 7: Commit verification results**

```bash
git add manual_test.md TODO.md
git commit -m "test(planning): manual + Docker E2E pass on planning-frontend-feature"
```
