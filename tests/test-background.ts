/**
 * Tests for background tool execution system.
 * Covers BackgroundTaskManager, BackgroundSignal, tool wrappers,
 * check_background tool, and TUI reducer integration.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { BackgroundTaskManager } from "../src/background/manager.js";
import { BackgroundSignal } from "../src/background/signal.js";
import { wrapToolForBackground, wrapToolDefinitionForBackground } from "../src/background/wrapper.js";
import { createCheckBackgroundTool } from "../src/tools/check-background.js";
import { tuiReducer, initialState } from "../src/tui/reducer.js";
import type { AgentTool, AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-agent-core";
import type { TUIState, TUIAction } from "../src/tui/types.js";
import { Type } from "typebox";

// ── Helpers ──

function makeResult(text: string): AgentToolResult<unknown> {
  return { content: [{ type: "text", text }], details: {} };
}

function makeTool(name: string, executeFn: (...args: any[]) => Promise<AgentToolResult<unknown>>): AgentTool {
  return {
    name,
    label: name,
    description: `Test tool: ${name}`,
    parameters: Type.Object({}),
    execute: executeFn,
  };
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ── BackgroundTaskManager ──

describe("BackgroundTaskManager", () => {
  let mgr: BackgroundTaskManager;

  beforeEach(() => {
    mgr = new BackgroundTaskManager();
  });

  it("creates tasks with incrementing IDs", () => {
    const t1 = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    const t2 = mgr.create({ toolCallId: "tc-2", toolName: "instrmcp", args: {}, triggerReason: "user" });
    expect(t1.id).toBe("bg-001");
    expect(t2.id).toBe("bg-002");
    expect(t1.status).toBe("running");
    expect(t2.triggerReason).toBe("user");
  });

  it("completes a task with result", () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.complete(t.id, makeResult("done"));
    const updated = mgr.get(t.id)!;
    expect(updated.status).toBe("completed");
    expect(updated.result).toBeDefined();
    expect(updated.completedAt).toBeGreaterThan(0);
    expect(updated.isError).toBe(false);
  });

  it("completes a task with error", () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.complete(t.id, makeResult("fail"), true);
    const updated = mgr.get(t.id)!;
    expect(updated.status).toBe("error");
    expect(updated.isError).toBe(true);
  });

  it("cancels a running task", () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.cancel(t.id);
    expect(mgr.get(t.id)!.status).toBe("cancelled");
  });

  it("ignores complete on non-running task", () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.cancel(t.id);
    mgr.complete(t.id, makeResult("late"));
    expect(mgr.get(t.id)!.status).toBe("cancelled");
  });

  it("getAll and getRunning", () => {
    mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.create({ toolCallId: "tc-2", toolName: "bash", args: {}, triggerReason: "timeout" });
    const t3 = mgr.create({ toolCallId: "tc-3", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.complete(t3.id, makeResult("done"));

    expect(mgr.getAll()).toHaveLength(3);
    expect(mgr.getRunning()).toHaveLength(2);
  });

  it("getSummaries returns summary objects", () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "instrmcp", args: {}, triggerReason: "user" });
    mgr.complete(t.id, makeResult("ok"));
    const summaries = mgr.getSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0].toolName).toBe("instrmcp");
    expect(summaries[0].durationMs).toBeGreaterThanOrEqual(0);
  });

  it("emits events on create, complete, cancel", () => {
    const events: string[] = [];
    mgr.subscribe((e) => events.push(`${e.type}:${e.task.id}`));

    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.complete(t.id, makeResult("ok"));

    const t2 = mgr.create({ toolCallId: "tc-2", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.cancel(t2.id);

    expect(events).toEqual(["created:bg-001", "completed:bg-001", "created:bg-002", "cancelled:bg-002"]);
  });

  it("drainNotifications returns completed tasks and clears buffer", () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.complete(t.id, makeResult("done"));

    const drained = mgr.drainNotifications();
    expect(drained).toHaveLength(1);
    expect(drained[0].id).toBe(t.id);

    // Second drain should be empty
    expect(mgr.drainNotifications()).toHaveLength(0);
  });

  it("waitFor resolves immediately for completed task", async () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.complete(t.id, makeResult("done"));

    const result = await mgr.waitFor(t.id);
    expect(result?.status).toBe("completed");
  });

  it("waitFor resolves when task completes", async () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });

    // Complete after 50ms
    setTimeout(() => mgr.complete(t.id, makeResult("done")), 50);

    const result = await mgr.waitFor(t.id, 5000);
    expect(result?.status).toBe("completed");
  });

  it("waitFor returns running status on timeout", async () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });

    const result = await mgr.waitFor(t.id, 50);
    expect(result?.status).toBe("running");
  });

  it("waitFor returns undefined for unknown task", async () => {
    const result = await mgr.waitFor("bg-999");
    expect(result).toBeUndefined();
  });

  it("dispose cancels all and clears listeners", () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    const events: string[] = [];
    mgr.subscribe((e) => events.push(e.type));

    mgr.dispose();
    expect(mgr.get(t.id)!.status).toBe("cancelled");
    // After dispose, events should not fire (listeners cleared)
    // But cancelAll fires before clear, so "cancelled" should be there
    expect(events).toContain("cancelled");
  });

  it("cancelAll cancels only running tasks", () => {
    const t1 = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    const t2 = mgr.create({ toolCallId: "tc-2", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.complete(t1.id, makeResult("done"));
    mgr.cancelAll();

    expect(mgr.get(t1.id)!.status).toBe("completed"); // Already completed
    expect(mgr.get(t2.id)!.status).toBe("cancelled");
  });

  it("invokes each registered execution abort exactly once before reporting cancellation", () => {
    const firstAbort = vi.fn();
    const secondAbort = vi.fn();
    const first = mgr.create({
      toolCallId: "tc-1",
      toolName: "bash",
      args: {},
      triggerReason: "timeout",
      abortExecution: firstAbort,
    });
    const second = mgr.create({
      toolCallId: "tc-2",
      toolName: "instrmcp",
      args: {},
      triggerReason: "user",
      abortExecution: secondAbort,
    });

    expect(mgr.cancelAll()).toEqual([first.id, second.id]);
    expect(firstAbort).toHaveBeenCalledOnce();
    expect(secondAbort).toHaveBeenCalledOnce();
    expect(mgr.cancel(first.id)).toBe(false);
    expect(firstAbort).toHaveBeenCalledOnce();
  });

  it("waits for detached execution settlement and reports an uncooperative remainder honestly", async () => {
    let settleFirst!: () => void;
    const firstSettled = new Promise<void>((resolve) => { settleFirst = resolve; });
    const first = mgr.create({
      toolCallId: "tc-1",
      toolName: "bash",
      args: {},
      triggerReason: "timeout",
      abortExecution: settleFirst,
      executionSettled: firstSettled,
    });
    const neverSettled = new Promise<void>(() => {});
    const second = mgr.create({
      toolCallId: "tc-2",
      toolName: "instrmcp",
      args: {},
      triggerReason: "user",
      abortExecution: vi.fn(),
      executionSettled: neverSettled,
    });

    await expect(mgr.cancelAllAndWait(25)).resolves.toEqual({
      requestedIds: [first.id, second.id],
      remainingIds: [second.id],
    });
  });
});

// ── BackgroundSignal ──

describe("BackgroundSignal", () => {
  let signal: BackgroundSignal;

  beforeEach(() => {
    signal = new BackgroundSignal();
  });

  it("triggers callback for current tool call", () => {
    const cb = vi.fn();
    signal.onBackground("tc-1", cb);
    const triggered = signal.triggerCurrentBackground();
    expect(triggered).toBe(true);
    expect(cb).toHaveBeenCalledOnce();
  });

  it("returns false when no active tool", () => {
    expect(signal.triggerCurrentBackground()).toBe(false);
  });

  it("cleanup removes listener", () => {
    const cb = vi.fn();
    signal.onBackground("tc-1", cb);
    signal.cleanup("tc-1");
    expect(signal.triggerCurrentBackground()).toBe(false);
  });

  it("dispose clears all", () => {
    const cb = vi.fn();
    signal.onBackground("tc-1", cb);
    signal.dispose();
    expect(signal.triggerCurrentBackground()).toBe(false);
  });

  it("unsubscribe from onBackground removes listener", () => {
    const cb = vi.fn();
    const unsub = signal.onBackground("tc-1", cb);
    unsub();
    expect(signal.triggerCurrentBackground()).toBe(false);
  });
});

// ── Tool Wrapper ──

describe("wrapToolForBackground", () => {
  let mgr: BackgroundTaskManager;
  let signal: BackgroundSignal;

  beforeEach(() => {
    mgr = new BackgroundTaskManager();
    signal = new BackgroundSignal();
  });

  it("passes through fast tool results unchanged", async () => {
    const tool = makeTool("fast", async () => makeResult("quick"));
    const wrapped = wrapToolForBackground(tool, {
      autoBackgroundMs: 1000,
      manager: mgr,
      signal,
    });

    const result = await wrapped.execute("tc-1", {});
    expect(result.content[0]).toEqual({ type: "text", text: "quick" });
    expect(mgr.getAll()).toHaveLength(0); // No background task created
  });

  it("backgrounds slow tool on timeout", async () => {
    const tool = makeTool("slow", async () => {
      await delay(200);
      return makeResult("eventually done");
    });
    const wrapped = wrapToolForBackground(tool, {
      autoBackgroundMs: 50,
      manager: mgr,
      signal,
    });

    const result = await wrapped.execute("tc-1", {});
    const text = JSON.parse(result.content[0].text as string);
    expect(text.backgrounded).toBe(true);
    expect(text.taskId).toBe("bg-001");

    // Wait for real execution to complete
    await delay(250);
    const task = mgr.get("bg-001")!;
    expect(task.status).toBe("completed");
  });

  it("backgrounds tool on user signal (Ctrl+B)", async () => {
    const tool = makeTool("long", async () => {
      await delay(500);
      return makeResult("done");
    });
    const wrapped = wrapToolForBackground(tool, {
      autoBackgroundMs: 0, // Disable auto-timeout
      manager: mgr,
      signal,
    });

    // Start execution, trigger background after 30ms
    const resultPromise = wrapped.execute("tc-1", {});
    setTimeout(() => signal.triggerCurrentBackground(), 30);

    const result = await resultPromise;
    const text = JSON.parse(result.content[0].text as string);
    expect(text.backgrounded).toBe(true);
    expect(text.taskId).toBe("bg-001");

    // Verify the real execution continues
    const task = await mgr.waitFor("bg-001", 2000);
    expect(task?.status).toBe("completed");
  });

  it("captures errors from backgrounded execution", async () => {
    const tool = makeTool("failing", async () => {
      await delay(100);
      throw new Error("tool failed");
    });
    const wrapped = wrapToolForBackground(tool, {
      autoBackgroundMs: 30,
      manager: mgr,
      signal,
    });

    const result = await wrapped.execute("tc-1", {});
    const text = JSON.parse(result.content[0].text as string);
    expect(text.backgrounded).toBe(true);

    // Wait for error to be captured
    await delay(200);
    const task = mgr.get("bg-001")!;
    expect(task.status).toBe("error");
    expect(task.isError).toBe(true);
  });

  it("parent abort does not kill backgrounded task", async () => {
    const parentAbort = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const tool = makeTool("slow", async (_tc: string, _p: any, sig?: AbortSignal) => {
      receivedSignal = sig;
      await delay(200);
      if (sig?.aborted) throw new Error("aborted");
      return makeResult("survived");
    });
    const wrapped = wrapToolForBackground(tool, {
      autoBackgroundMs: 30,
      manager: mgr,
      signal,
    });

    // Start with parent signal
    const resultPromise = wrapped.execute("tc-1", {}, parentAbort.signal);
    const result = await resultPromise;
    const text = JSON.parse(result.content[0].text as string);
    expect(text.backgrounded).toBe(true);

    // Parent abort fires AFTER backgrounding — should NOT kill the bg task
    parentAbort.abort();
    expect(receivedSignal?.aborted).toBe(false);

    // Wait for the bg task to complete successfully
    await delay(250);
    const task = mgr.get("bg-001")!;
    expect(task.status).toBe("completed");
    expect(task.isError).toBeFalsy();
  });

  it("manager cancellation aborts the detached execution instead of only relabeling it", async () => {
    let receivedSignal: AbortSignal | undefined;
    let observedAbort!: () => void;
    const aborted = new Promise<void>((resolve) => { observedAbort = resolve; });
    const tool = makeTool("long", async (_tc: string, _p: any, signal?: AbortSignal) => {
      receivedSignal = signal;
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          observedAbort();
          reject(signal.reason);
        }, { once: true });
      });
      return makeResult("unreachable");
    });
    const wrapped = wrapToolForBackground(tool, {
      autoBackgroundMs: 20,
      manager: mgr,
      signal,
    });

    const result = await wrapped.execute("tc-1", {});
    expect(JSON.parse(result.content[0].text as string).taskId).toBe("bg-001");
    expect(receivedSignal?.aborted).toBe(false);

    const reconciliation = mgr.cancelAllAndWait(1_000);
    await aborted;
    await expect(reconciliation).resolves.toEqual({ requestedIds: ["bg-001"], remainingIds: [] });
    expect(receivedSignal?.aborted).toBe(true);
    expect(mgr.get("bg-001")?.status).toBe("cancelled");
  });

  it("parent abort before backgrounding propagates to detached signal", async () => {
    const parentAbort = new AbortController();
    let receivedSignal: AbortSignal | undefined;
    const tool = makeTool("fast", async (_tc: string, _p: any, sig?: AbortSignal) => {
      receivedSignal = sig;
      await delay(10);
      return makeResult("done");
    });
    const wrapped = wrapToolForBackground(tool, {
      autoBackgroundMs: 500,
      manager: mgr,
      signal,
    });

    // Abort parent immediately (before backgrounding)
    parentAbort.abort();
    await wrapped.execute("tc-1", {}, parentAbort.signal);

    // The detached signal should have been aborted because parent was already aborted
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("preserves tool properties on wrapped tool", () => {
    const tool = makeTool("myTool", async () => makeResult("ok"));
    const wrapped = wrapToolForBackground(tool, {
      autoBackgroundMs: 1000,
      manager: mgr,
      signal,
    });

    expect(wrapped.name).toBe("myTool");
    expect(wrapped.label).toBe("myTool");
    expect(wrapped.description).toBe("Test tool: myTool");
  });
});

describe("wrapToolDefinitionForBackground", () => {
  let mgr: BackgroundTaskManager;
  let signal: BackgroundSignal;

  beforeEach(() => {
    mgr = new BackgroundTaskManager();
    signal = new BackgroundSignal();
  });

  it("wraps ToolDefinition with 5-param execute", async () => {
    const tool = {
      name: "custom",
      label: "Custom",
      description: "Test custom tool",
      parameters: Type.Object({}),
      execute: async (
        _toolCallId: string,
        _params: any,
        _signal?: AbortSignal,
        _onUpdate?: any,
        _ctx?: any,
      ): Promise<AgentToolResult<unknown>> => {
        await delay(200);
        return makeResult("custom done");
      },
    };

    const wrapped = wrapToolDefinitionForBackground(tool, {
      autoBackgroundMs: 50,
      manager: mgr,
      signal,
    });

    const result = await wrapped.execute("tc-1", {}, undefined, undefined, {});
    const text = JSON.parse(result.content[0].text as string);
    expect(text.backgrounded).toBe(true);

    await delay(250);
    expect(mgr.get("bg-001")!.status).toBe("completed");
  });
});

// ── check_background Tool ──

describe("check_background tool", () => {
  let mgr: BackgroundTaskManager;
  let tool: ReturnType<typeof createCheckBackgroundTool>;

  beforeEach(() => {
    mgr = new BackgroundTaskManager();
    tool = createCheckBackgroundTool(mgr);
  });

  function getResult(result: AgentToolResult<unknown>): any {
    return JSON.parse(result.content[0].text as string);
  }

  it("lists empty tasks", async () => {
    const result = await tool.execute("tc-1", { list: true });
    const data = getResult(result);
    expect(data.tasks).toEqual([]);
    expect(data.message).toBe("No background tasks.");
  });

  it("lists tasks with status", async () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.complete(t.id, makeResult("done"));
    mgr.create({ toolCallId: "tc-2", toolName: "instrmcp", args: {}, triggerReason: "user" });

    const result = await tool.execute("tc-check", { list: true });
    const data = getResult(result);
    expect(data.count).toBe(2);
    expect(data.tasks[0].status).toBe("completed");
    expect(data.tasks[1].status).toBe("running");
  });

  it("checks specific task", async () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    const result = await tool.execute("tc-check", { task_id: t.id });
    const data = getResult(result);
    expect(data.task_id).toBe(t.id);
    expect(data.status).toBe("running");
  });

  it("returns error for unknown task", async () => {
    const result = await tool.execute("tc-check", { task_id: "bg-999" });
    const data = getResult(result);
    expect(data.error).toContain("bg-999");
  });

  it("waits for task completion", async () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    setTimeout(() => mgr.complete(t.id, makeResult("done")), 50);

    const result = await tool.execute("tc-check", { task_id: t.id, wait: true, wait_timeout: 5 });
    const data = getResult(result);
    expect(data.status).toBe("completed");
  });

  it("wait timeout returns running status", async () => {
    mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });

    const result = await tool.execute("tc-check", { task_id: "bg-001", wait: true, wait_timeout: 0.05 });
    const data = getResult(result);
    expect(data.status).toBe("running");
  });

  it("stops waiting promptly when the Agent turn is aborted", async () => {
    mgr.create({ toolCallId: "tc-1", toolName: "delegate", args: {}, triggerReason: "timeout" });
    const controller = new AbortController();
    const pending = tool.execute("tc-check", { task_id: "bg-001", wait: true, wait_timeout: 300 }, controller.signal);

    controller.abort();

    const data = getResult(await pending);
    expect(data).toMatchObject({ task_id: "bg-001", status: "running" });
    expect(data.message).toContain("cancelled");
  });

  it("returns error when no task_id or list", async () => {
    const result = await tool.execute("tc-check", {});
    const data = getResult(result);
    expect(data.error).toContain("Specify");
  });

  it("unwraps AgentToolResult so agent sees actual data", async () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "instrmcp", args: {}, triggerReason: "timeout" });
    // Simulate a typical instrmcp result: AgentToolResult with JSON text
    const instrResult = {
      content: [{ type: "text", text: JSON.stringify({ instruments: ["DAC1", "DMM1"], count: 2 }) }],
      details: {},
    };
    mgr.complete(t.id, instrResult);

    const result = await tool.execute("tc-check", { task_id: t.id });
    const data = getResult(result);
    // Should be unwrapped: the agent sees the parsed object directly, not nested content array
    expect(data.result).toEqual({ instruments: ["DAC1", "DMM1"], count: 2 });
    expect(data.result.content).toBeUndefined(); // NOT the raw AgentToolResult wrapper
  });

  it("unwraps plain text result without JSON parsing", async () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    mgr.complete(t.id, makeResult("command output here"));

    const result = await tool.execute("tc-check", { task_id: t.id });
    const data = getResult(result);
    expect(data.result).toBe("command output here");
  });

  it("unwraps result in wait mode too", async () => {
    const t = mgr.create({ toolCallId: "tc-1", toolName: "bash", args: {}, triggerReason: "timeout" });
    setTimeout(() => mgr.complete(t.id, makeResult("waited result")), 30);

    const result = await tool.execute("tc-check", { task_id: t.id, wait: true, wait_timeout: 5 });
    const data = getResult(result);
    expect(data.result).toBe("waited result");
  });
});

// ── TUI Reducer ──

describe("TUI reducer — background actions", () => {
  function applyActions(actions: TUIAction[]): TUIState {
    return actions.reduce((state, action) => tuiReducer(state, action), initialState);
  }

  it("initialState has empty backgroundTasks", () => {
    expect(initialState.backgroundTasks).toEqual([]);
  });

  it("BG_TASK_CREATED adds to backgroundTasks", () => {
    const state = tuiReducer(initialState, {
      type: "BG_TASK_CREATED",
      taskId: "bg-001",
      toolName: "bash",
      startedAt: 1000,
    });
    expect(state.backgroundTasks).toHaveLength(1);
    expect(state.backgroundTasks[0]).toEqual({ id: "bg-001", toolName: "bash", status: "running", startedAt: 1000 });
  });

  it("BG_TASK_COMPLETED updates status", () => {
    let state = tuiReducer(initialState, { type: "BG_TASK_CREATED", taskId: "bg-001", toolName: "bash", startedAt: 1000 });
    state = tuiReducer(state, { type: "BG_TASK_COMPLETED", taskId: "bg-001" });
    expect(state.backgroundTasks[0].status).toBe("completed");
  });

  it("BG_TASK_CANCELLED updates status", () => {
    let state = tuiReducer(initialState, { type: "BG_TASK_CREATED", taskId: "bg-001", toolName: "bash", startedAt: 1000 });
    state = tuiReducer(state, { type: "BG_TASK_CANCELLED", taskId: "bg-001" });
    expect(state.backgroundTasks[0].status).toBe("cancelled");
  });

  it("TOOL_END detects backgrounded result", () => {
    const bgResult = {
      content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-001", message: "..." }) }],
      details: {},
    };

    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TOOL_START", toolCallId: "tc-1", toolName: "instrmcp", args: {} },
      { type: "TOOL_END", toolCallId: "tc-1", result: bgResult, isError: false },
    ]);

    const tool = state.currentAssistant!.tools[0];
    expect(tool.status).toBe("backgrounded");
    expect(tool.backgroundTaskId).toBe("bg-001");
  });

  it("TOOL_END without backgrounded result sets completed", () => {
    const normalResult = {
      content: [{ type: "text", text: JSON.stringify({ data: "hello" }) }],
      details: {},
    };

    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TOOL_START", toolCallId: "tc-1", toolName: "bash", args: {} },
      { type: "TOOL_END", toolCallId: "tc-1", result: normalResult, isError: false },
    ]);

    const tool = state.currentAssistant!.tools[0];
    expect(tool.status).toBe("completed");
    expect(tool.backgroundTaskId).toBeUndefined();
  });

  it("TOOL_UPDATE is ignored for backgrounded tools", () => {
    const bgResult = {
      content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-001", message: "..." }) }],
      details: {},
    };

    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TOOL_START", toolCallId: "tc-1", toolName: "instrmcp", args: {} },
      { type: "TOOL_END", toolCallId: "tc-1", result: bgResult, isError: false },
      { type: "TOOL_UPDATE", toolCallId: "tc-1", partialResult: { stale: true } },
    ]);

    // Update should be ignored — result should still be bgResult
    const tool = state.currentAssistant!.tools[0];
    expect(tool.status).toBe("backgrounded");
    expect(tool.result).toBe(bgResult);
  });

  it("AGENT_END does not force-complete backgrounded tools", () => {
    const bgResult = {
      content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-001", message: "..." }) }],
      details: {},
    };

    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TOOL_START", toolCallId: "tc-1", toolName: "instrmcp", args: {} },
      { type: "TOOL_END", toolCallId: "tc-1", result: bgResult, isError: false },
      { type: "AGENT_END" },
    ]);

    // Finalized message should have tool with backgrounded status (not force-completed)
    const msg = state.messages[0];
    expect(msg.role).toBe("assistant");
    const assistMsg = msg as import("../src/tui/types.js").AssistantMessageData;
    expect(assistMsg.tools[0].status).toBe("backgrounded");
  });
});

// ── Config ──

describe("resolveBackgroundConfig", () => {
  it("returns defaults when no background config", async () => {
    const { resolveBackgroundConfig } = await import("../src/config.js");
    const config = { models: { providers: {} }, agent: { defaultModel: "test", workspace: "test", thinkingLevel: "off" as const }, mcp: {} };
    const bg = resolveBackgroundConfig(config);
    expect(bg.enabled).toBe(true);
    expect(bg.instrMcpTimeoutMs).toBe(60_000);
    expect(bg.bashTimeoutMs).toBe(120_000);
    expect(bg.delegateTimeoutMs).toBe(60_000);
  });

  it("merges partial overrides", async () => {
    const { resolveBackgroundConfig } = await import("../src/config.js");
    const config = {
      models: { providers: {} },
      agent: { defaultModel: "test", workspace: "test", thinkingLevel: "off" as const },
      mcp: {},
      background: { enabled: false, bashTimeoutMs: 60_000 },
    };
    const bg = resolveBackgroundConfig(config);
    expect(bg.enabled).toBe(false);
    expect(bg.instrMcpTimeoutMs).toBe(60_000); // Default
    expect(bg.bashTimeoutMs).toBe(60_000); // Overridden
    expect(bg.delegateTimeoutMs).toBe(60_000); // Default
  });
});
