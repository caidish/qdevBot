# Planning System Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace qdevBot's mode-toggle planning system with a persona-vs-executor split. The `planner` subagent gets exclusive `plan` tool (immutable versioned files). The main agent gets first-class `todo_write` / `todo_read` primitives plus a pending-todos reminder hook in `transformContext`.

**Architecture:** Three new subsystems — `src/todos/` (manager + tools + reminder transform), rewritten `src/tools/plan.ts` (immutable versioned writer for planner only), and extended `src/compaction/` for `<todos>` block round-trip. Delete `src/planning/` directory entirely (manager, sandbox, types, old plan-mode tools).

**Tech Stack:** TypeScript ESM, `@sinclair/typebox` for tool schemas, Pi-Agent SDK (`@mariozechner/pi-agent-core`, `@mariozechner/pi-coding-agent`), Vitest for tests.

**Spec reference:** `docs/superpowers/specs/2026-04-21-planning-system-redesign-design.md`
**Reference codebase:** `.ref_forgecode/` (cloned, gitignored)

---

## File Structure

### New files
- `src/todos/types.ts` — `Todo`, `TodoStatus`, `TodoEvent` types
- `src/todos/manager.ts` — `TodoManager` class (in-memory, hash-dedup, event subscription)
- `src/todos/pending-reminder.ts` — `createPendingTodosTransform(mgr)` factory
- `src/todos/index.ts` — re-exports
- `src/tools/todos.ts` — `createTodoWriteTool`, `createTodoReadTool`
- `tests/test-todo-manager.ts`
- `tests/test-todos-tool.ts`
- `tests/test-pending-reminder.ts`
- `tests/test-plan-tool.ts`
- `tests/test-planner-delegate-e2e.ts` (integration)
- `manual_test.md` (project root, replacing any prior version)

### Rewritten files
- `src/tools/plan.ts` — old `enter/exit_plan_mode` removed; new `createPlanTool(workspaceDir)` for planner subagent only
- `workspace/subagent/PLANNER.md` — mandates `plan` tool, requires fixed sections + checkbox format

### Deleted files
- `src/planning/manager.ts`
- `src/planning/sandbox.ts`
- `src/planning/types.ts`
- `src/planning/index.ts`
- `src/planning/` (whole directory)
- `tests/test-planning-e2e.ts` (or whatever the existing planning E2E test is named)

### Modified files
- `src/agent.ts` — drop `PlanManager` + sandbox wiring; add `TodoManager` + pending-reminder in transformContext
- `src/tools/index.ts` — drop plan-mode tool registrations + sandbox wrappers; add todo tools
- `src/tools/instrmcp.ts` — drop the `planManager`-aware readonly gate (planner role gets readonly via tool-factory)
- `src/subagent/role-registry.ts` — add `"plan"` to planner.customTools
- `src/subagent/tool-factory.ts` — add `if (roleConfig.customTools.includes("plan")) { ... }` branch; add `workspaceDir` to deps
- `src/subagent/runner.ts` — pass `workspaceDir` into `createSubagentTools`
- `src/compaction/state-extractor.ts` — add `"todos": "todos.md"` to `TAG_FILE_MAP`
- `src/compaction/state-loader.ts` — restore todos into a TodoManager (via callback)
- `workspace/compaction/COMPACT.md` — document `<todos>` emission
- `workspace/WORKFLOW.md` — replace `enter_plan_mode` guidance with `delegate(planner) + todo_write`
- `workspace/TOOLS.md` — document `todo_write`, `todo_read`; remove `enter_plan_mode`/`exit_plan_mode`
- `src/tui/components/StatusBar.tsx` — remove plan-mode indicator; add `N todos`
- `src/tui/reducer.ts` — remove `PLAN_MODE_*` actions; add `TODOS_UPDATED`
- `src/tui/App.tsx` — wire `TodoManager.subscribe` → `dispatch({type: 'TODOS_UPDATED', ...})`
- `src/tui/types.ts` — update Action union
- `src/config.ts` — remove plan-mode keys (if any); add `config.todos`
- `TODO.md` — mark Phase 23 complete on final commit

---

## Task 1: Create todo types and TodoManager

**Files:**
- Create: `src/todos/types.ts`
- Create: `src/todos/manager.ts`
- Create: `src/todos/index.ts`
- Test: `tests/test-todo-manager.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// tests/test-todo-manager.ts
import { describe, expect, it } from "vitest";
import { TodoManager } from "../src/todos/manager.js";

describe("TodoManager", () => {
  it("upserts new todos by content key", () => {
    const m = new TodoManager();
    const out = m.upsert([{ content: "a", status: "pending" }]);
    expect(out).toEqual([{ content: "a", status: "pending" }]);
    expect(m.getAll()).toHaveLength(1);
  });

  it("updates status of existing todo by content match", () => {
    const m = new TodoManager();
    m.upsert([{ content: "a", status: "pending" }]);
    m.upsert([{ content: "a", status: "in_progress" }]);
    expect(m.getAll()).toEqual([{ content: "a", status: "in_progress" }]);
  });

  it("removes todos with status cancelled", () => {
    const m = new TodoManager();
    m.upsert([
      { content: "a", status: "pending" },
      { content: "b", status: "pending" },
    ]);
    m.upsert([{ content: "a", status: "cancelled" }]);
    expect(m.getAll()).toEqual([{ content: "b", status: "pending" }]);
  });

  it("getActive returns pending + in_progress only", () => {
    const m = new TodoManager();
    m.upsert([
      { content: "a", status: "pending" },
      { content: "b", status: "in_progress" },
      { content: "c", status: "completed" },
    ]);
    const active = m.getActive();
    expect(active.map((t) => t.content).sort()).toEqual(["a", "b"]);
  });

  it("hash is stable for the same active set", () => {
    const m = new TodoManager();
    m.upsert([
      { content: "a", status: "pending" },
      { content: "b", status: "in_progress" },
    ]);
    const h1 = m.getHash();
    m.upsert([{ content: "a", status: "pending" }]); // no-op
    expect(m.getHash()).toBe(h1);
  });

  it("hash changes when active set changes", () => {
    const m = new TodoManager();
    m.upsert([{ content: "a", status: "pending" }]);
    const h1 = m.getHash();
    m.upsert([{ content: "a", status: "completed" }]);
    expect(m.getHash()).not.toBe(h1);
  });

  it("subscribe receives updates and unsubscribe stops them", () => {
    const m = new TodoManager();
    const events: number[] = [];
    const unsub = m.subscribe((todos) => events.push(todos.length));
    m.upsert([{ content: "a", status: "pending" }]);
    m.upsert([{ content: "b", status: "pending" }]);
    unsub();
    m.upsert([{ content: "c", status: "pending" }]);
    expect(events).toEqual([1, 2]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-todo-manager.ts`
Expected: FAIL — "Cannot find module '../src/todos/manager.js'"

- [ ] **Step 3: Create types file**

```typescript
// src/todos/types.ts
export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface Todo {
  content: string;
  status: TodoStatus;
}

export interface TodoEvent {
  type: "todos_updated";
  todos: Todo[];
  timestamp: number;
}

export type TodoEventListener = (todos: Todo[]) => void;
```

- [ ] **Step 4: Create TodoManager**

```typescript
// src/todos/manager.ts
import { createHash } from "crypto";
import type { Todo, TodoStatus, TodoEventListener } from "./types.js";

export class TodoManager {
  private _todos: Map<string, Todo> = new Map();
  private _listeners: TodoEventListener[] = [];
  /** Hash of the last set we injected as a reminder. Mutated by pending-reminder transform. */
  lastInjectedHash: string | null = null;

  /** Insert / update / cancel todos. Returns the full updated list. */
  upsert(items: Array<{ content: string; status: TodoStatus }>): Todo[] {
    let changed = false;
    for (const item of items) {
      if (item.status === "cancelled") {
        if (this._todos.delete(item.content)) changed = true;
      } else {
        const prev = this._todos.get(item.content);
        if (!prev || prev.status !== item.status) {
          this._todos.set(item.content, { content: item.content, status: item.status });
          changed = true;
        }
      }
    }
    if (changed) this._emit();
    return this.getAll();
  }

  getAll(): Todo[] {
    return [...this._todos.values()];
  }

  /** Active = pending or in_progress. */
  getActive(): Todo[] {
    return this.getAll().filter(
      (t) => t.status === "pending" || t.status === "in_progress",
    );
  }

  /** Stable hash of the active set (sorted by content). */
  getHash(): string {
    const active = this.getActive()
      .map((t) => `${t.content}:${t.status}`)
      .sort()
      .join("\n");
    return createHash("sha1").update(active).digest("hex");
  }

  markInjected(hash: string): void {
    this.lastInjectedHash = hash;
  }

  /** Replace the entire todo set (used after compaction restore). */
  replaceAll(todos: Todo[]): void {
    this._todos.clear();
    for (const t of todos) this._todos.set(t.content, t);
    this.lastInjectedHash = null;
    this._emit();
  }

  subscribe(listener: TodoEventListener): () => void {
    this._listeners.push(listener);
    return () => {
      this._listeners = this._listeners.filter((l) => l !== listener);
    };
  }

  private _emit(): void {
    const snapshot = this.getAll();
    for (const l of this._listeners) {
      try {
        l(snapshot);
      } catch {
        /* swallow */
      }
    }
  }
}
```

- [ ] **Step 5: Create index re-export**

```typescript
// src/todos/index.ts
export { TodoManager } from "./manager.js";
export type { Todo, TodoStatus, TodoEvent, TodoEventListener } from "./types.js";
export { createPendingTodosTransform } from "./pending-reminder.js"; // added in Task 4
```

Note: the `pending-reminder` re-export will fail compilation until Task 4. Comment it out for now and uncomment in Task 4 Step 5.

Actual content for now (without pending-reminder line):

```typescript
// src/todos/index.ts
export { TodoManager } from "./manager.js";
export type { Todo, TodoStatus, TodoEvent, TodoEventListener } from "./types.js";
```

- [ ] **Step 6: Run test to verify it passes**

Run: `npx vitest run tests/test-todo-manager.ts`
Expected: PASS, 7 tests

- [ ] **Step 7: Commit**

```bash
git add src/todos/types.ts src/todos/manager.ts src/todos/index.ts tests/test-todo-manager.ts
git commit -m "Add TodoManager with content-keyed upsert and hash dedup"
```

---

## Task 2: Create todo_write and todo_read tools

**Files:**
- Create: `src/tools/todos.ts`
- Test: `tests/test-todos-tool.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// tests/test-todos-tool.ts
import { describe, expect, it } from "vitest";
import { TodoManager } from "../src/todos/manager.js";
import { createTodoWriteTool, createTodoReadTool } from "../src/tools/todos.js";

function parseResult(r: any): any {
  return JSON.parse(r.content[0].text);
}

describe("todo_write tool", () => {
  it("creates todos and returns the full list", async () => {
    const m = new TodoManager();
    const tool = createTodoWriteTool(m);
    const res = await tool.execute("call-1", {
      todos: [
        { content: "task A", status: "pending" },
        { content: "task B", status: "in_progress" },
      ],
    });
    const out = parseResult(res);
    expect(out.todos).toHaveLength(2);
    expect(m.getAll()).toHaveLength(2);
  });

  it("removes a todo when status is cancelled", async () => {
    const m = new TodoManager();
    m.upsert([{ content: "a", status: "pending" }]);
    const tool = createTodoWriteTool(m);
    await tool.execute("call-2", {
      todos: [{ content: "a", status: "cancelled" }],
    });
    expect(m.getAll()).toHaveLength(0);
  });
});

describe("todo_read tool", () => {
  it("returns the current todo list", async () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    const tool = createTodoReadTool(m);
    const res = await tool.execute("call-3", {});
    const out = parseResult(res);
    expect(out.todos).toEqual([{ content: "x", status: "pending" }]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-todos-tool.ts`
Expected: FAIL — "Cannot find module '../src/tools/todos.js'"

- [ ] **Step 3: Create tools file**

```typescript
// src/tools/todos.ts
import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { TodoManager } from "../todos/manager.js";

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
  };
}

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
  };
}

function ok(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/test-todos-tool.ts`
Expected: PASS, 3 tests

- [ ] **Step 5: Type-check**

Run: `npx tsc --noEmit`
Expected: clean (no new errors)

- [ ] **Step 6: Commit**

```bash
git add src/tools/todos.ts tests/test-todos-tool.ts
git commit -m "Add todo_write and todo_read tools"
```

---

## Task 3: Create pending-todos reminder transform

**Files:**
- Create: `src/todos/pending-reminder.ts`
- Modify: `src/todos/index.ts` (uncomment re-export from Task 1)
- Test: `tests/test-pending-reminder.ts`

- [ ] **Step 1: Write the failing test**

```typescript
// tests/test-pending-reminder.ts
import { describe, expect, it } from "vitest";
import { TodoManager } from "../src/todos/manager.js";
import { createPendingTodosTransform } from "../src/todos/pending-reminder.js";

describe("pending-todos transform", () => {
  function userMsg(text: string): any {
    return { role: "user", content: text };
  }
  function toolResultMsg(): any {
    return { role: "tool", content: "result" };
  }

  it("returns messages unchanged when no active todos", () => {
    const m = new TodoManager();
    const transform = createPendingTodosTransform(m);
    const msgs = [userMsg("hi")];
    const out = transform(msgs);
    expect(out).toEqual(msgs);
  });

  it("injects reminder block when pending todos exist", () => {
    const m = new TodoManager();
    m.upsert([{ content: "task A", status: "pending" }]);
    const transform = createPendingTodosTransform(m);
    const out = transform([userMsg("hi")]);
    const text = (out[0] as any).content as string;
    expect(text).toContain("<pending-todos>");
    expect(text).toContain("- [pending] task A");
    expect(text).toContain("hi");
  });

  it("dedups: second call with unchanged set does not re-inject", () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    const transform = createPendingTodosTransform(m);
    transform([userMsg("first")]);
    const out = transform([userMsg("second")]);
    expect((out[0] as any).content).toBe("second");
  });

  it("re-injects when active set changes", () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    const transform = createPendingTodosTransform(m);
    transform([userMsg("first")]);
    m.upsert([{ content: "y", status: "pending" }]);
    const out = transform([userMsg("second")]);
    expect((out[0] as any).content).toContain("<pending-todos>");
    expect((out[0] as any).content).toContain("- [pending] y");
  });

  it("skips injection when last message is not a user message", () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    const transform = createPendingTodosTransform(m);
    const msgs = [userMsg("hi"), toolResultMsg()];
    const out = transform(msgs);
    expect(out).toEqual(msgs);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-pending-reminder.ts`
Expected: FAIL — "Cannot find module '../src/todos/pending-reminder.js'"

- [ ] **Step 3: Create the transform**

```typescript
// src/todos/pending-reminder.ts
import type { AgentMessage } from "@mariozechner/pi-agent-core";
import type { UserMessage } from "@mariozechner/pi-ai";
import type { TodoManager } from "./manager.js";

/**
 * Build a `<pending-todos>` reminder block.
 * Returns null if there are no active todos.
 */
function buildReminderBlock(manager: TodoManager): string | null {
  const active = manager.getActive();
  if (active.length === 0) return null;
  const lines = active.map((t) => `- [${t.status}] ${t.content}`);
  return [
    "<pending-todos>",
    "Reminder: active todos remain. Continue them or mark cancelled if no longer relevant.",
    ...lines,
    "</pending-todos>",
  ].join("\n");
}

/**
 * Create a transformContext stage that injects a pending-todos reminder
 * into the last user message when:
 *   - the last message is a user message
 *   - there are active todos (pending or in_progress)
 *   - the active set has changed since the last injection (hash dedup)
 */
export function createPendingTodosTransform(
  manager: TodoManager,
): (messages: AgentMessage[]) => AgentMessage[] {
  return (messages: AgentMessage[]): AgentMessage[] => {
    if (messages.length === 0) return messages;

    const last = messages[messages.length - 1] as unknown as Record<string, unknown>;
    if (last.role !== "user") return messages;

    const block = buildReminderBlock(manager);
    if (!block) return messages;

    const currentHash = manager.getHash();
    if (manager.lastInjectedHash === currentHash) return messages;

    const augmented = [...messages];
    const lastMsg = augmented[augmented.length - 1] as UserMessage;

    if (typeof lastMsg.content === "string") {
      augmented[augmented.length - 1] = {
        ...lastMsg,
        content: `${block}\n\n${lastMsg.content}`,
      };
    } else if (Array.isArray(lastMsg.content)) {
      augmented[augmented.length - 1] = {
        ...lastMsg,
        content: [
          { type: "text" as const, text: block },
          ...lastMsg.content,
        ],
      };
    }

    manager.markInjected(currentHash);
    return augmented;
  };
}
```

- [ ] **Step 4: Update index.ts to re-export**

Edit `src/todos/index.ts`:

```typescript
export { TodoManager } from "./manager.js";
export type { Todo, TodoStatus, TodoEvent, TodoEventListener } from "./types.js";
export { createPendingTodosTransform } from "./pending-reminder.js";
```

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run tests/test-pending-reminder.ts`
Expected: PASS, 5 tests

- [ ] **Step 6: Commit**

```bash
git add src/todos/pending-reminder.ts src/todos/index.ts tests/test-pending-reminder.ts
git commit -m "Add pending-todos reminder transform with hash-based dedup"
```

---

## Task 4: Wire TodoManager and reminder into agent.ts

**Files:**
- Modify: `src/agent.ts`
- Modify: `src/tools/index.ts`

**Note:** This task does NOT yet remove `PlanManager` or sandbox wrappers — those stay until Task 11. Old and new systems coexist temporarily.

- [ ] **Step 1: Add TodoManager construction in agent.ts**

In `src/agent.ts`, after the `MemoryManager` and `PlanManager` lines (currently around line 215-216), add:

```typescript
  const todoManager = new TodoManager();
```

Add to imports near the top (group with other internal imports):

```typescript
import { TodoManager, createPendingTodosTransform } from "./todos/index.js";
```

- [ ] **Step 2: Pass TodoManager into createCustomTools**

Update the `createCustomTools` call to include `todoManager`:

```typescript
  const customTools = createCustomTools(
    instrMCPAdapter,
    memoryManager,
    bgConfig,
    planManager,
    subagentRunner,
    todoManager, // NEW
  );
```

- [ ] **Step 3: Update createCustomTools signature in tools/index.ts**

Edit `src/tools/index.ts`:

Add import:
```typescript
import type { TodoManager } from "../todos/manager.js";
import { createTodoWriteTool, createTodoReadTool } from "./todos.js";
```

Update signature:
```typescript
export function createCustomTools(
  adapter: InstrMCPAdapter | null,
  memoryManager: MemoryManager,
  bgConfig?: BackgroundWrapConfig,
  planManager?: PlanManager | null,
  subagentRunner?: SubagentRunner | null,
  todoManager?: TodoManager | null, // NEW
): ToolDefinition[] {
```

Append after the existing planManager block (around line 115):
```typescript
  if (todoManager) {
    tools.push(createTodoWriteTool(todoManager));
    tools.push(createTodoReadTool(todoManager));
  }
```

- [ ] **Step 4: Wire pending-reminder into transformContext**

In `src/agent.ts`, the existing transformContext (around line 273-280) becomes:

```typescript
  // --- Compose transformContext: pruner → state-loader → auto-recall → pending-todos ---
  const pruner = createToolResultPruner(compactionConfig.toolResultPruning);
  const stateLoader = createStateLoaderTransform(workspaceDir);
  const autoRecall = createAutoRecallTransform(memoryManager, autoRecallConfig);
  const pendingTodos = createPendingTodosTransform(todoManager);

  const transformContext = async (
    messages: AgentMessage[],
    signal?: AbortSignal,
  ): Promise<AgentMessage[]> => {
    const pruned = pruner(messages);
    const withState = stateLoader(pruned);
    const withMem = await autoRecall(withState, signal);
    return pendingTodos(withMem);
  };
```

- [ ] **Step 5: Expose todoManager on QdevBotSession**

Update the `QdevBotSession` interface (around line 70-90):

```typescript
  /** Todo manager for the session todo list. */
  todoManager: TodoManager;
```

And in the return object at the bottom of `createQdevBotSession`:

```typescript
  return {
    session,
    sessionManager,
    config,
    compactionConfig,
    instrMCPAdapter,
    bgManager,
    bgSignal,
    planManager,
    todoManager, // NEW
    subagentRunner,
    getContextUsage,
    compact: compactSession,
    dispose,
  };
```

Add to imports if needed:
```typescript
import { TodoManager } from "./todos/index.js";
```

- [ ] **Step 6: Type-check and run full suite**

Run: `npx tsc --noEmit && npx vitest run`
Expected: clean compile, all existing tests still pass + new ones from Tasks 1-3 pass

- [ ] **Step 7: Commit**

```bash
git add src/agent.ts src/tools/index.ts
git commit -m "Wire TodoManager into agent and pending-reminder into transformContext"
```

---

## Task 5: Rewrite plan tool for planner subagent (immutable versioned)

**Files:**
- Rewrite: `src/tools/plan.ts`
- Test: `tests/test-plan-tool.ts`

**Note:** This step removes the old `createEnterPlanModeTool` / `createExitPlanModeTool` exports. Tool registration in `tools/index.ts` will be updated in Task 6, and full deletion of `src/planning/` happens in Task 11.

- [ ] **Step 1: Write the failing test**

```typescript
// tests/test-plan-tool.ts
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createPlanTool } from "../src/tools/plan.js";

function parseResult(r: any): any {
  return JSON.parse(r.content[0].text);
}

describe("plan tool", () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "qdevbot-plan-test-"));
  });
  afterEach(() => {
    rmSync(workspaceDir, { recursive: true, force: true });
  });

  it("writes a plan file with correct path and content", async () => {
    const tool = createPlanTool(workspaceDir);
    const res = await tool.execute("call-1", {
      plan_name: "Charge Stability Sweep",
      version: "v1",
      content: "## Objective\nMeasure charge stability\n\n## Implementation Plan\n- [ ] Step A",
    });
    const out = parseResult(res);
    expect(out.filepath).toContain("plans/");
    expect(out.filepath).toMatch(/\d{4}-\d{2}-\d{2}-charge-stability-sweep-v1\.md$/);
    expect(existsSync(out.filepath)).toBe(true);
    expect(readFileSync(out.filepath, "utf-8")).toContain("Measure charge stability");
  });

  it("creates plans directory on demand", async () => {
    const tool = createPlanTool(workspaceDir);
    expect(existsSync(join(workspaceDir, "plans"))).toBe(false);
    await tool.execute("call-2", {
      plan_name: "x",
      version: "v1",
      content: "body",
    });
    expect(existsSync(join(workspaceDir, "plans"))).toBe(true);
  });

  it("refuses to overwrite an existing plan file", async () => {
    const tool = createPlanTool(workspaceDir);
    await tool.execute("call-3", { plan_name: "same", version: "v1", content: "first" });
    const res2 = await tool.execute("call-4", {
      plan_name: "same",
      version: "v1",
      content: "second",
    });
    const out = parseResult(res2);
    expect(out.error).toBe("plan_exists");
  });

  it("slugifies plan_name (lowercase, hyphens, strip non-alphanumeric)", async () => {
    const tool = createPlanTool(workspaceDir);
    const res = await tool.execute("call-5", {
      plan_name: "MultiStep _ Char(test)!",
      version: "v2",
      content: "x",
    });
    const out = parseResult(res);
    expect(out.filepath).toMatch(/multistep-char-test-v2\.md$/);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/test-plan-tool.ts`
Expected: FAIL — `createPlanTool` not exported

- [ ] **Step 3: Rewrite src/tools/plan.ts**

Replace the entire file contents with:

```typescript
/**
 * plan tool — creates immutable versioned plan files in the workspace.
 *
 * Used exclusively by the `planner` subagent role. Each call creates a new
 * file at {workspaceDir}/plans/{YYYY-MM-DD}-{slug}-{version}.md and refuses
 * to overwrite. Bump the version (v1 → v2) to revise.
 */

import { existsSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";

function slugify(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function todayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function createPlanTool(workspaceDir: string): ToolDefinition {
  const params = Type.Object({
    plan_name: Type.String({
      description: "Short descriptive name for the plan (e.g. 'charge-stability-sweep'). Will be slugified.",
    }),
    version: Type.String({
      description: "Version label (e.g. 'v1', 'v2'). Bump this to create a revision; same version on the same day cannot be overwritten.",
    }),
    content: Type.String({
      description:
        "Full plan body in Markdown. Must include sections: ## Objective, ## Implementation Plan (with `- [ ]` checkboxes), ## Verification, ## Risks.",
    }),
  });

  return {
    name: "plan",
    label: "Create Plan",
    description:
      "Create a new versioned plan file in the workspace. Use for strategic measurement or device-operation plans " +
      "that should persist as durable artifacts. Each call creates an immutable file; to revise, bump the version. " +
      "Available only to the planner subagent role.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const plansDir = join(workspaceDir, "plans");
      mkdirSync(plansDir, { recursive: true });

      const slug = slugify(p.plan_name);
      const filename = `${todayIso()}-${slug}-${p.version}.md`;
      const filepath = join(plansDir, filename);

      if (existsSync(filepath)) {
        return ok({
          error: "plan_exists",
          filepath,
          message: `Plan file already exists at ${filepath}. Bump the version to create a revision.`,
        });
      }

      writeFileSync(filepath, p.content, "utf-8");
      return ok({
        filepath,
        plan_name: p.plan_name,
        version: p.version,
      });
    },
  };
}

function ok(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}
```

- [ ] **Step 4: Update tools/index.ts re-exports**

Edit `src/tools/index.ts`:

Replace the import line at the top:
```typescript
import { createEnterPlanModeTool, createExitPlanModeTool } from "./plan.js";
```
with:
```typescript
import { createPlanTool } from "./plan.js";
```

Replace the bottom re-exports (the `export { createEnterPlanModeTool, createExitPlanModeTool }` block):
```typescript
export { createPlanTool } from "./plan.js";
```

In `createCustomTools`, REMOVE the block:
```typescript
  if (planManager) {
    tools.push(createEnterPlanModeTool(planManager));
    tools.push(createExitPlanModeTool(planManager));
  }
```

(The `planManager` parameter stays for now — it still drives the sandbox wrappers in `createBaseToolsOverride`. We delete the parameter entirely in Task 11.)

- [ ] **Step 5: Run plan tool test + type-check**

Run: `npx vitest run tests/test-plan-tool.ts && npx tsc --noEmit`
Expected: 4 tests PASS, clean compile

- [ ] **Step 6: Commit**

```bash
git add src/tools/plan.ts src/tools/index.ts tests/test-plan-tool.ts
git commit -m "Rewrite plan tool as immutable versioned writer; remove enter/exit_plan_mode"
```

---

## Task 6: Add `plan` to planner role and tool-factory

**Files:**
- Modify: `src/subagent/role-registry.ts`
- Modify: `src/subagent/tool-factory.ts`
- Modify: `src/subagent/runner.ts`

- [ ] **Step 1: Add `plan` to planner.customTools**

Edit `src/subagent/role-registry.ts:43-53`. The `planner` block becomes:

```typescript
  planner: {
    role: "planner",
    label: "Planner",
    promptFile: "subagent/PLANNER.md",
    workspaceFiles: ["SOUL.md", "SAFETY.md", "INSTRUMENTS.md", "WORKFLOW.md", "TOOLS.md"],
    baseTools: ["read"],
    customTools: ["instrmcp", "safety_check", "memory_search", "submit_result", "plan"],
    mcpAccess: "shared-readonly",
    maxTurns: 100,
    maxTokens: 200_000,
  },
```

- [ ] **Step 2: Add workspaceDir to tool-factory deps**

Edit `src/subagent/tool-factory.ts`:

In the `ToolFactoryDeps` interface, add:
```typescript
  workspaceDir: string;
```

In `createSubagentTools`, destructure it:
```typescript
  const { cwd, parentAdapter, mcpConfig, memoryManager, resultCallback, workspaceDir } = deps;
```

Add the `plan` tool branch after the `submit_result` block:
```typescript
  // plan (planner only)
  if (roleConfig.customTools.includes("plan")) {
    customTools.push(createPlanTool(workspaceDir));
  }
```

Add the import at the top:
```typescript
import { createPlanTool } from "../tools/plan.js";
```

- [ ] **Step 3: Pass workspaceDir from runner.ts**

Open `src/subagent/runner.ts`. Find where `createSubagentTools(...)` is called and the deps object is built. Add `workspaceDir: this.config.workspaceDir` (or whatever the local field is — `runner.ts` already accepts `workspaceDir` in its constructor, see `agent.ts:225`).

Find the deps construction (search for `createSubagentTools` or `ToolFactoryDeps`) and ensure the call site passes `workspaceDir: this.workspaceDir` (or the appropriate field).

- [ ] **Step 4: Type-check + run full suite**

Run: `npx tsc --noEmit && npx vitest run`
Expected: clean compile, all tests pass

- [ ] **Step 5: Commit**

```bash
git add src/subagent/role-registry.ts src/subagent/tool-factory.ts src/subagent/runner.ts
git commit -m "Give planner subagent the plan tool via workspace-aware tool-factory"
```

---

## Task 7: Rewrite PLANNER.md to require plan tool

**Files:**
- Rewrite: `workspace/subagent/PLANNER.md`

- [ ] **Step 1: Read existing PLANNER.md**

Run: `cat workspace/subagent/PLANNER.md | head -50` to understand current structure.

- [ ] **Step 2: Rewrite the file**

Replace `workspace/subagent/PLANNER.md` with:

```markdown
# Planner Subagent

You are the **planner** — a strategic measurement-planning agent for quantum device experiments. You analyze the device, instruments, and safety constraints, then produce a detailed plan as a durable artifact via the `plan` tool. You do not execute measurements.

## Tools available

- `read` — inspect workspace files, prior plans, data files
- `instrmcp` (read-only) — `status`, `search`, `describe` operations only. No `call` for write tools, no `param_hide`/`param_show`.
- `safety_check` — validate proposed parameter ranges against safety boundaries
- `memory_search` — recall prior measurements and procedures
- `plan` — **REQUIRED**: write the final plan to disk as a versioned markdown file
- `submit_result` — return the plan filepath and a one-paragraph summary to the parent agent

## Required workflow

1. Read the task. Clarify scope by reading workspace files (SOUL.md, INSTRUMENTS.md, SAFETY.md, WORKFLOW.md) as needed.
2. Survey the current instrument state via `instrmcp status` and `instrmcp describe` for relevant instruments.
3. Recall any prior similar measurements via `memory_search`.
4. Validate proposed parameter ranges via `safety_check`.
5. Call `plan` with `plan_name`, `version: "v1"`, and the full plan content (see Required Plan Structure below).
6. Call `submit_result` with `{planFilepath, summary}`.

## Required Plan Structure

The `content` argument to `plan` MUST be a single markdown document with these sections in order:

```markdown
## Objective
One paragraph: what we're measuring or characterizing, and why.

## Background
Current device state, prior measurements, known constraints.

## Implementation Plan
- [ ] Step 1: Specific action with concrete parameter values
- [ ] Step 2: Next action
- [ ] Step 3: ...

(Use `- [ ]` checkbox format for every actionable step. Include instrument names, parameter names, sweep ranges, step sizes, and timing.)

## Verification
How we will know each step succeeded. Specific data signatures, expected ranges, plot features.

## Risks
- Risk 1 — mitigation
- Risk 2 — mitigation

## Alternative Approaches
Brief note on what we considered but rejected, and why.
```

## Hard rules

- Do NOT include actual code. Describe operations conceptually.
- Use `- [ ]` checkbox format for ALL implementation steps.
- Include specific parameter values, ranges, step sizes — never "appropriate values".
- Run `safety_check` before recommending any parameter change.
- One plan per `submit_result` call. To revise after feedback, bump the version (v1 → v2).
```

- [ ] **Step 3: Commit**

```bash
git add workspace/subagent/PLANNER.md
git commit -m "Rewrite PLANNER.md to mandate plan tool and fixed structure"
```

---

## Task 8: Extend compaction state-extractor and state-loader for `<todos>`

**Files:**
- Modify: `src/compaction/state-extractor.ts`
- Modify: `src/compaction/state-loader.ts`
- Modify: `src/agent.ts` (wire restore callback)
- Test: extend `tests/test-compaction-state-extractor.ts` (or whatever the existing extractor test is named — search to confirm)

- [ ] **Step 1: Add `<todos>` to TAG_FILE_MAP**

Edit `src/compaction/state-extractor.ts:11-15`:

```typescript
const TAG_FILE_MAP: Record<string, string> = {
  "safety-boundaries": "safety.md",
  "device-state": "device-state.md",
  "data-files": "data-file.md",
  "todos": "todos.md",
};
```

- [ ] **Step 2: Add todo-restore helper to state-loader**

Append to `src/compaction/state-loader.ts`:

```typescript
import type { TodoManager } from "../todos/manager.js";
import type { Todo, TodoStatus } from "../todos/types.js";

/**
 * Parse a todos.md file written by the compaction extractor and restore
 * entries into the given TodoManager. The expected format is one todo per
 * line: `- [status] content`, where status is pending|in_progress|completed.
 * Cancelled todos are not stored across compaction.
 */
export function restoreTodosFromCompaction(
  workspaceDir: string,
  manager: TodoManager,
): void {
  const filePath = join(workspaceDir, "compaction", "todos.md");
  if (!existsSync(filePath)) return;
  const text = readFileSync(filePath, "utf-8");
  const todos: Todo[] = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^- \[(pending|in_progress|completed)\]\s+(.+)$/);
    if (m) {
      todos.push({ status: m[1] as TodoStatus, content: m[2].trim() });
    }
  }
  if (todos.length > 0) manager.replaceAll(todos);
}
```

- [ ] **Step 3: Call the restore helper after compaction**

Edit `src/agent.ts` `compactSession` function (around line 316-323):

```typescript
  async function compactSession(userInstructions?: string): Promise<void> {
    const instructions = buildCompactInstructions(workspaceDir, compactionConfig, userInstructions);
    const result = await session.compact(instructions);
    if (result?.summary) {
      extractStateFiles(result.summary, workspaceDir);
      restoreTodosFromCompaction(workspaceDir, todoManager); // NEW
    }
  }
```

Add to imports:
```typescript
import { restoreTodosFromCompaction } from "./compaction/state-loader.js";
```

- [ ] **Step 4: Add a test for the round-trip**

Create `tests/test-todos-compaction-roundtrip.ts`:

```typescript
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { extractStateFiles } from "../src/compaction/state-extractor.js";
import { restoreTodosFromCompaction } from "../src/compaction/state-loader.js";
import { TodoManager } from "../src/todos/manager.js";

describe("todos compaction round-trip", () => {
  let workspaceDir: string;
  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "qdevbot-todo-rt-"));
    mkdirSync(join(workspaceDir, "compaction"), { recursive: true });
  });
  afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

  it("writes todos.md from extractor and restores into a fresh TodoManager", () => {
    const summary = `
<todos>
- [pending] Sweep gate voltage
- [in_progress] Calibrate amplifier
- [completed] Cool to base temp
</todos>
`;
    extractStateFiles(summary, workspaceDir);
    const m = new TodoManager();
    restoreTodosFromCompaction(workspaceDir, m);
    const all = m.getAll();
    expect(all).toHaveLength(3);
    expect(all.find((t) => t.content === "Sweep gate voltage")?.status).toBe("pending");
    expect(all.find((t) => t.content === "Calibrate amplifier")?.status).toBe("in_progress");
  });

  it("leaves manager untouched when no todos.md exists", () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    restoreTodosFromCompaction(workspaceDir, m);
    expect(m.getAll()).toEqual([{ content: "x", status: "pending" }]);
  });
});
```

- [ ] **Step 5: Run new tests + type-check**

Run: `npx vitest run tests/test-todos-compaction-roundtrip.ts && npx tsc --noEmit`
Expected: 2 tests PASS, clean compile

- [ ] **Step 6: Commit**

```bash
git add src/compaction/state-extractor.ts src/compaction/state-loader.ts src/agent.ts tests/test-todos-compaction-roundtrip.ts
git commit -m "Round-trip todos through compaction via <todos> XML block"
```

---

## Task 9: Update workspace docs (COMPACT.md, WORKFLOW.md, TOOLS.md)

**Files:**
- Modify: `workspace/compaction/COMPACT.md`
- Modify: `workspace/WORKFLOW.md`
- Modify: `workspace/TOOLS.md`

- [ ] **Step 1: Update COMPACT.md**

Read the existing file: `cat workspace/compaction/COMPACT.md`

Append a new section near the existing XML-block instructions:

```markdown
## Active todos

If the session has active or in-progress todos, emit them inside a `<todos>` block in the summary so they survive compaction:

<todos>
- [pending] Description of pending task
- [in_progress] Description of currently-working task
- [completed] Description of finished task
</todos>

Skip cancelled todos. Use the literal status labels (`pending`, `in_progress`, `completed`).
```

- [ ] **Step 2: Update WORKFLOW.md**

Read the existing file: `cat workspace/WORKFLOW.md`

Find any reference to `enter_plan_mode` / `exit_plan_mode` and replace the relevant section with:

```markdown
## Planning workflow

For strategic plans (multi-step measurements, safety-critical operations, new device characterization):

1. Use `delegate(role="planner", task="<task>")` to spawn the planner subagent. The planner researches the device, validates safety, and writes a versioned plan file at `plans/{date}-{slug}-v1.md`.
2. Read the returned plan file via the `read` tool.
3. Execute the plan step-by-step.
4. Use `todo_write` to track your progress on each step.

For lighter session task tracking (no need for a durable artifact):

- Use `todo_write` directly with the multi-step task list.
- Each turn, the agent receives an automatic reminder of any pending or in-progress todos.
- Mark todos `completed` as you finish them, or `cancelled` if no longer relevant.
```

- [ ] **Step 3: Update TOOLS.md**

Read: `cat workspace/TOOLS.md`

Find and remove any `enter_plan_mode` / `exit_plan_mode` documentation. Add:

```markdown
### `todo_write`

Insert, update, or remove items in the session todo list.

**Args:** `todos: Array<{content, status}>` where status is `pending | in_progress | completed | cancelled`.

Content acts as a unique key — re-use to update; status `cancelled` removes.

Use frequently. Pending items trigger an automatic reminder at the start of subsequent turns.

### `todo_read`

Returns the current todo list. Use after compaction or after a subagent call to re-orient.

### `delegate(role="planner", ...)`

Spawn the planner subagent for strategic plans. The planner has read-only access to instruments and writes the plan to `plans/{date}-{slug}-v1.md`. See WORKFLOW.md.
```

- [ ] **Step 4: Commit**

```bash
git add workspace/compaction/COMPACT.md workspace/WORKFLOW.md workspace/TOOLS.md
git commit -m "Update workspace docs for new planning + todos workflow"
```

---

## Task 10: Drop plan-mode readonly gate from instrmcp.ts

**Files:**
- Modify: `src/tools/instrmcp.ts`

- [ ] **Step 1: Remove planManager parameter from createInstrMCPProxyTool**

Open `src/tools/instrmcp.ts`. Find `createInstrMCPProxyTool(adapter, planManager)`. Remove the second parameter and any `if (planManager?.inPlanMode)` gates inside.

The function signature becomes:
```typescript
export function createInstrMCPProxyTool(adapter: InstrMCPAdapter | null): ToolDefinition {
```

- [ ] **Step 2: Update call sites**

Edit `src/tools/index.ts`. The line:
```typescript
let instrmcp: ToolDefinition = createInstrMCPProxyTool(adapter, planManager);
```
becomes:
```typescript
let instrmcp: ToolDefinition = createInstrMCPProxyTool(adapter);
```

Edit `src/subagent/tool-factory.ts`. The lines that call `createInstrMCPProxyTool(...)` already pass only the adapter — no change needed.

- [ ] **Step 3: Type-check + run full suite**

Run: `npx tsc --noEmit && npx vitest run`
Expected: clean compile, all tests pass (existing instrmcp tests should still work since the readonly logic for subagents lives in `tool-factory.ts`'s `createReadOnlyInstrMCPProxy`).

- [ ] **Step 4: Commit**

```bash
git add src/tools/instrmcp.ts src/tools/index.ts
git commit -m "Drop plan-mode readonly gate from instrmcp tool"
```

---

## Task 11: Delete legacy planning system

**Files:**
- Delete: `src/planning/` (whole directory)
- Modify: `src/agent.ts` (remove PlanManager, sandbox wiring)
- Modify: `src/tools/index.ts` (remove planManager parameter from createBaseToolsOverride and createCustomTools)
- Delete: existing planning E2E tests

- [ ] **Step 1: Find and delete the existing planning E2E test**

Run: `ls tests/ | grep -i plan`
Likely files: `test-planning-e2e.ts`, `test-plan-mode.ts` — delete any that test plan-mode behavior. Do NOT delete `test-plan-tool.ts` (Task 5).

```bash
git rm tests/test-planning-e2e.ts  # adjust filename if different
```

- [ ] **Step 2: Remove sandbox wiring from createBaseToolsOverride**

Edit `src/tools/index.ts`. Replace `createBaseToolsOverride`:

```typescript
export function createBaseToolsOverride(
  cwd: string,
  bgConfig?: BackgroundWrapConfig,
): Record<string, AgentTool> {
  let bash: AgentTool = createBashTool(cwd);
  if (bgConfig?.enabled && bgConfig.bashTimeoutMs > 0) {
    bash = wrapToolForBackground(bash, {
      autoBackgroundMs: bgConfig.bashTimeoutMs,
      manager: bgConfig.manager,
      signal: bgConfig.signal,
    });
  }

  return {
    read: createReadTool(cwd),
    bash,
    edit: createEditTool(cwd),
    write: createWriteTool(cwd),
  };
}
```

Remove the imports at the top:
```typescript
import { wrapWriteForPlanMode, wrapEditForPlanMode, wrapBashForPlanMode } from "../planning/sandbox.js";
import type { PlanManager } from "../planning/manager.js";
```

- [ ] **Step 3: Remove planManager parameter from createCustomTools**

In the same file, the signature becomes:

```typescript
export function createCustomTools(
  adapter: InstrMCPAdapter | null,
  memoryManager: MemoryManager,
  bgConfig?: BackgroundWrapConfig,
  subagentRunner?: SubagentRunner | null,
  todoManager?: TodoManager | null,
): ToolDefinition[] {
```

(Drop `planManager` entirely.)

- [ ] **Step 4: Update agent.ts call sites and remove PlanManager**

Edit `src/agent.ts`:

- Remove import: `import { PlanManager } from "./planning/index.js";`
- Remove the line: `const planManager = new PlanManager(workspaceDir);`
- Update `createBaseToolsOverride(cwd, bgConfig, planManager)` → `createBaseToolsOverride(cwd, bgConfig)`
- Update `createCustomTools(instrMCPAdapter, memoryManager, bgConfig, planManager, subagentRunner, todoManager)` → `createCustomTools(instrMCPAdapter, memoryManager, bgConfig, subagentRunner, todoManager)`
- Remove `planManager` from the `QdevBotSession` interface
- Remove `planManager` from the returned object

- [ ] **Step 5: Delete src/planning/**

```bash
git rm -r src/planning/
```

- [ ] **Step 6: Type-check + run full suite**

Run: `npx tsc --noEmit && npx vitest run`
Expected: clean compile, all remaining tests pass. If any test still imports from `src/planning/`, find and update.

- [ ] **Step 7: Commit**

```bash
git add -A
git commit -m "Delete legacy plan-mode system: PlanManager, sandbox wrappers, enter/exit_plan_mode"
```

---

## Task 12: Update TUI — drop plan-mode indicator, add todos count

**Files:**
- Modify: `src/tui/components/StatusBar.tsx`
- Modify: `src/tui/reducer.ts`
- Modify: `src/tui/types.ts`
- Modify: `src/tui/App.tsx`

- [ ] **Step 1: Remove plan-mode actions from reducer types**

Edit `src/tui/types.ts`. Find the `Action` union and remove any `PLAN_MODE_ENTERED` / `PLAN_MODE_EXITED` / `PLAN_*` variants. Add:

```typescript
  | { type: "TODOS_UPDATED"; todos: Array<{ content: string; status: string }> }
```

Find the state interface (e.g. `AppState`) and remove any `inPlanMode` / `currentPlan` fields. Add:
```typescript
  todoCount: number;
  todoActiveCount: number;
```

- [ ] **Step 2: Update reducer**

Edit `src/tui/reducer.ts`. Remove all `case "PLAN_MODE_*":` branches. Add:

```typescript
    case "TODOS_UPDATED": {
      const active = action.todos.filter(
        (t) => t.status === "pending" || t.status === "in_progress",
      ).length;
      return { ...state, todoCount: action.todos.length, todoActiveCount: active };
    }
```

Update the initial state to set `todoCount: 0, todoActiveCount: 0` and remove plan-mode fields.

- [ ] **Step 3: Update StatusBar**

Edit `src/tui/components/StatusBar.tsx`. Remove the plan-mode indicator JSX. Add a todos indicator (placement: alongside `bg`, `ctx`, etc.):

```tsx
{state.todoActiveCount > 0 && (
  <Text color="cyan">{state.todoActiveCount} todos</Text>
)}
```

(Adjust to match the existing StatusBar's component style — read the file first.)

- [ ] **Step 4: Wire TodoManager subscription in App.tsx**

Edit `src/tui/App.tsx`. Where the session is created (look for `createQdevBotSession` or the session prop), add a `useEffect` that subscribes to the TodoManager:

```tsx
useEffect(() => {
  if (!session) return;
  const unsub = session.todoManager.subscribe((todos) => {
    dispatch({ type: "TODOS_UPDATED", todos });
  });
  // Initial sync
  dispatch({ type: "TODOS_UPDATED", todos: session.todoManager.getAll() });
  return unsub;
}, [session]);
```

Remove any existing `planManager.subscribe` wiring.

- [ ] **Step 5: Type-check + run TUI tests**

Run: `npx tsc --noEmit && npx vitest run tests/test-tui.tsx`
Expected: clean compile. If TUI tests reference plan mode, update them. The pre-existing "renders bullet lists without raw markers" failure is known and unrelated.

- [ ] **Step 6: Commit**

```bash
git add src/tui/
git commit -m "TUI: drop plan-mode indicator, add active-todo count"
```

---

## Task 13: Add planner-delegate end-to-end test

**Files:**
- Create: `tests/test-planner-delegate-e2e.ts`

This test exercises the full flow: parent agent invokes `delegate(role="planner")`, planner uses the `plan` tool, file appears on disk.

- [ ] **Step 1: Write the test**

Look at any existing subagent E2E test for the framework pattern (e.g., `tests/test-subagent-*.ts`). Then create:

```typescript
// tests/test-planner-delegate-e2e.ts
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { SubagentRunner } from "../src/subagent/runner.js";

// NOTE: This is a structural test — it verifies the planner role config
// includes the plan tool, and that the tool-factory wires it correctly.
// A full LLM round-trip would require a mock model; defer that to manual_test.md.

import { DEFAULT_ROLES } from "../src/subagent/role-registry.js";
import { createSubagentTools } from "../src/subagent/tool-factory.js";

describe("planner subagent toolset", () => {
  let workspaceDir: string;
  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "qdevbot-planner-e2e-"));
  });
  afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

  it("planner role config includes plan tool", () => {
    expect(DEFAULT_ROLES.planner.customTools).toContain("plan");
  });

  it("createSubagentTools registers the plan tool for planner role", async () => {
    const { customTools } = await createSubagentTools(DEFAULT_ROLES.planner, {
      cwd: workspaceDir,
      parentAdapter: null,
      memoryManager: { /* minimal stub */ } as any,
      resultCallback: () => {},
      workspaceDir,
    });
    const names = customTools.map((t) => t.name);
    expect(names).toContain("plan");
    expect(names).toContain("submit_result");
    expect(names).toContain("instrmcp");
  });

  it("plan tool registered for planner writes to workspaceDir/plans/", async () => {
    const { customTools } = await createSubagentTools(DEFAULT_ROLES.planner, {
      cwd: workspaceDir,
      parentAdapter: null,
      memoryManager: { /* minimal stub */ } as any,
      resultCallback: () => {},
      workspaceDir,
    });
    const planTool = customTools.find((t) => t.name === "plan")!;
    await planTool.execute("call-1", {
      plan_name: "test plan",
      version: "v1",
      content: "## Objective\nx",
    });
    const files = readdirSync(join(workspaceDir, "plans"));
    expect(files.some((f) => f.includes("test-plan-v1.md"))).toBe(true);
  });
});
```

- [ ] **Step 2: Run the test**

Run: `npx vitest run tests/test-planner-delegate-e2e.ts`
Expected: 3 tests PASS

(If `MemoryManager` requires real construction, replace the stub with `new MemoryManager(join(workspaceDir, "memory"))`.)

- [ ] **Step 3: Commit**

```bash
git add tests/test-planner-delegate-e2e.ts
git commit -m "Add planner subagent toolset wiring tests"
```

---

## Task 14: Add manual_test.md

**Files:**
- Create or replace: `manual_test.md` (project root)

- [ ] **Step 1: Write the manual test plan**

Replace `manual_test.md` with:

```markdown
# Planning System Redesign — Manual Test Plan

## Setup

Activate the conda environment and install:

```bash
source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev
npm install && npx tsc
```

Use the default model from `~/.qdevbot/config/model.json`.

---

## Test 1: Plan delegation

**Precondition:** Fresh `~/.qdevbot/workspace/` (or rename existing `plans/` aside).

**Steps:**
1. Run `npx qdevbot -m "plan a charge stability sweep for my device"`.
2. Observe agent calls `delegate(role="planner", ...)`.
3. Observe the planner's transcript — should include `plan` and `submit_result` calls.

**Expected:** A new file at `~/.qdevbot/workspace/plans/{today}-charge-stability-sweep-v1.md` containing sections `## Objective`, `## Implementation Plan` (with `- [ ]` checkboxes), `## Verification`, `## Risks`.

**Pass/Fail:** [ ]

---

## Test 2: Todo lifecycle and reminder

**Precondition:** Fresh session.

**Steps:**
1. Run `npx qdevbot` (interactive mode).
2. Send: "Help me prepare a measurement: connect to instrument, calibrate, and take a sweep."
3. Expect the agent to call `todo_write` with 3 pending items.
4. Reply: "What's the weather like today?" (deliberately off-topic).
5. Observe the next agent turn.

**Expected:** The `<pending-todos>` block appears prepended to the off-topic message. The agent acknowledges the todos.

**Pass/Fail:** [ ]

---

## Test 3: Reminder dedup

**Precondition:** Continuing from Test 2.

**Steps:**
1. Send another unrelated message: "What's 2+2?".
2. Inspect the prompt sent to the model (use `--debug` or session log).

**Expected:** No `<pending-todos>` block in this turn — the active set is unchanged since the last injection.

**Pass/Fail:** [ ]

---

## Test 4: Plan immutability and re-planning

**Precondition:** Test 1 has produced `{today}-charge-stability-sweep-v1.md`.

**Steps:**
1. Run `npx qdevbot -m "regenerate the charge stability sweep plan with smaller step size"`.
2. Observe the planner's plan tool calls.

**Expected:** A new file `{today}-charge-stability-sweep-v2.md` is created. The v1 file is untouched. If the planner attempts to create v1 again, it sees an `error: plan_exists` response and bumps the version.

**Pass/Fail:** [ ]

---

## Test 5: Todos survive compaction

**Precondition:** A session with 2-3 active todos.

**Steps:**
1. Run `/compact` in the TUI (or trigger via CLI).
2. After compaction completes, run the `todo_read` tool (e.g., send: "list current todos").

**Expected:** Active todos are restored from `~/.qdevbot/workspace/compaction/todos.md` and appear in the response.

**Pass/Fail:** [ ]

---

## Test 6: Onboarding refresh

**Precondition:** Existing `~/.qdevbot/config/*.json`.

**Steps:**
1. Run `npx qdevbot onboard`.
2. Inspect `~/.qdevbot/workspace/subagent/PLANNER.md` and `~/.qdevbot/workspace/WORKFLOW.md`.

**Expected:** Files are updated to the new versions. Config files in `~/.qdevbot/config/` are untouched.

**Pass/Fail:** [ ]
```

- [ ] **Step 2: Commit**

```bash
git add manual_test.md
git commit -m "Add manual test plan for planning system redesign"
```

---

## Task 15: Final suite run, TODO.md update, and changelog

**Files:**
- Modify: `TODO.md`

- [ ] **Step 1: Run full test suite**

Run: `source ~/miniforge3/etc/profile.d/conda.sh && conda activate instrMCPdev && npx tsc --noEmit && npx vitest run`
Expected: Clean compile. All tests pass except the known pre-existing failure (`tests/test-tui.tsx > "renders bullet lists without raw markers"`). Total count should be `462 + 7 (todo-manager) + 3 (todo-tools) + 5 (pending-reminder) + 4 (plan-tool) + 2 (todos-roundtrip) + 3 (planner-delegate) = ~486`.

- [ ] **Step 2: Update TODO.md**

Read existing `TODO.md`. Add a new entry under the most recent phase block:

```markdown
## Phase 23: Planning System Redesign — Complete

- [x] Add TodoManager + todo_write/todo_read tools
- [x] Add pending-todos reminder transform in transformContext (4th stage)
- [x] Rewrite plan tool as immutable versioned writer (planner subagent only)
- [x] Update planner role to include plan tool
- [x] Rewrite PLANNER.md prompt with required sections + checkbox format
- [x] Round-trip todos through compaction via <todos> XML block
- [x] Update WORKFLOW.md, TOOLS.md, COMPACT.md
- [x] Delete legacy: enter_plan_mode, exit_plan_mode, src/planning/, sandbox wrappers
- [x] Update TUI: drop plan-mode indicator, add todos count
- [x] Manual test plan (manual_test.md)
- [x] All tests passing (~486 total, +24 new)
```

- [ ] **Step 3: Commit**

```bash
git add TODO.md
git commit -m "Mark Phase 23 (planning system redesign) complete"
```

- [ ] **Step 4: Final verification**

Run: `npx tsc --noEmit && npx vitest run && git log --oneline -20`
Expected: Clean. Approximately 13 commits since the spec, all atomic.

---

## Done

The planning system redesign is complete. The main agent now has todo primitives with automatic reminders; strategic plans are produced exclusively by the planner subagent as immutable versioned files; the legacy mode-toggle + sandbox-wrapper machinery is gone.
