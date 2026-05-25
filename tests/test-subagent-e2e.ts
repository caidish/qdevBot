/**
 * E2E integration tests for the qdevBot subagent system.
 * Covers delegate tool invocation, TUI reducer/component integration,
 * and the SUBAGENT_START/END actions.
 *
 * Follows patterns from test-planning-e2e.ts and test-tui.tsx.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import React from "react";
import { render, cleanup } from "ink-testing-library";
import stripAnsi from "strip-ansi";
import { tuiReducer, initialState } from "../src/tui/reducer.js";
import { ToolPanel } from "../src/tui/components/ToolPanel.js";
import { StatusBar } from "../src/tui/components/StatusBar.js";
import type { TUIState, TUIAction, AssistantMessageData, ToolExecution } from "../src/tui/types.js";
import type { ToolAnnotations } from "../src/mcp/types.js";
import type { InstrMCPAdapter } from "../src/mcp/instrmcp-adapter.js";
import { createDelegateTool } from "../src/tools/delegate.js";
import { DelegateOrchestrator } from "../src/subagent/orchestrator.js";
import type { SubagentRunner } from "../src/subagent/runner.js";
import type { RoleConfig, SubagentResult } from "../src/subagent/types.js";

afterEach(() => {
  cleanup();
});

// ── Shared Helpers ──────────────────────────────────────────────────────

/** Parse JSON from tool result content. */
function parseResult(result: any): any {
  return JSON.parse(result.content[0].text);
}

/** Apply a sequence of TUI actions to build state. */
function applyActions(actions: TUIAction[]): TUIState {
  return actions.reduce((state, action) => tuiReducer(state, action), initialState);
}

/** Create a mock SubagentRunner that returns scripted results. */
function createMockRunner(result: SubagentResult): SubagentRunner {
  return {
    run: vi.fn().mockResolvedValue(result),
  } as unknown as SubagentRunner;
}

/** Create a minimal roles map for delegate tool tests. */
function createMockRoles(roleName: string, mcpAccess: RoleConfig["mcpAccess"] = "shared-readonly"): Map<string, RoleConfig> {
  const roles = new Map<string, RoleConfig>();
  roles.set(roleName, {
    role: roleName,
    label: roleName,
    workspaceFiles: [],
    baseTools: ["read"],
    customTools: ["instrmcp", "submit_result"],
    mcpAccess,
    maxTurns: 10,
    maxTokens: 50000,
    promptBody: `${roleName} role.`,
  });
  return roles;
}

/** Create a DelegateOrchestrator + roles map from a mock runner. */
function createMockOrchAndRoles(runner: SubagentRunner, role: string, mcpAccess: RoleConfig["mcpAccess"] = "shared-readonly"): {
  orch: DelegateOrchestrator;
  roles: Map<string, RoleConfig>;
} {
  return { orch: new DelegateOrchestrator(runner), roles: createMockRoles(role, mcpAccess) };
}

/** Create a standard SubagentResult for testing. */
function mockSubagentResult(overrides?: Partial<SubagentResult>): SubagentResult {
  return {
    role: "scout",
    task: "List instruments",
    status: "completed",
    findings: ["Found dac1 (MockDAC)", "Found lockin1 (SR830)", "Found dmm1 (Keithley2450)"],
    warnings: [],
    dataPaths: [],
    tokenUsage: { inputTokens: 5000, outputTokens: 2000, totalTokens: 7000, turns: 3 },
    transcriptPath: "/tmp/subagent-logs/2026-02-14T10-00-00-scout.md",
    ...overrides,
  };
}

// ═══════════════════════════════════════════════════════════════════════
// E2E: Delegate Tool
// ═══════════════════════════════════════════════════════════════════════

describe("Delegate tool — invocation and result", () => {
  it("returns structured SubagentResult for scout", async () => {
    const result = mockSubagentResult();
    const runner = createMockRunner(result);
    const { orch, roles } = createMockOrchAndRoles(runner, "scout");
    const tool = createDelegateTool(orch, roles);

    expect(tool.name).toBe("delegate");

    const toolResult = await tool.execute("tc-1", {
      tasks: [{ role: "scout", task: "List all available instruments" }],
    }, undefined, undefined, undefined as any);

    const data = parseResult(toolResult);
    expect(data[0].role).toBe("scout");
    expect(data[0].status).toBe("completed");
    expect(data[0].findings).toEqual([
      "Found dac1 (MockDAC)",
      "Found lockin1 (SR830)",
      "Found dmm1 (Keithley2450)",
    ]);
    expect(data[0].usage).toContain("7.0k tokens");
    expect(data[0].usage).toContain("3 turns");
    expect(data[0].transcript).toContain("scout.md");
    // Warnings omitted when empty
    expect(data[0].warnings).toBeUndefined();
  });

  it("includes warnings and dataPaths when present", async () => {
    const result = mockSubagentResult({
      warnings: ["dac1.ch01 voltage near limit"],
      dataPaths: ["/tmp/data/sweep_001.csv"],
    });
    const runner = createMockRunner(result);
    const { orch, roles } = createMockOrchAndRoles(runner, "worker");
    const tool = createDelegateTool(orch, roles);

    const toolResult = await tool.execute("tc-1", {
      tasks: [{ role: "worker", task: "Run 1D sweep" }],
    }, undefined, undefined, undefined as any);

    const data = parseResult(toolResult);
    expect(data[0].warnings).toEqual(["dac1.ch01 voltage near limit"]);
    expect(data[0].dataPaths).toEqual(["/tmp/data/sweep_001.csv"]);
  });

  it("passes context string through to runner", async () => {
    const result = mockSubagentResult();
    const runner = createMockRunner(result);
    const { orch, roles } = createMockOrchAndRoles(runner, "scout");
    const tool = createDelegateTool(orch, roles);

    await tool.execute("tc-1", {
      tasks: [{ role: "scout", task: "Find instruments", context: "Parent measured pinch-off at -1.2V" }],
    }, undefined, undefined, undefined as any);

    expect(runner.run).toHaveBeenCalledWith({
      role: "scout",
      task: "Find instruments",
      context: "Parent measured pinch-off at -1.2V",
    });
  });

  it("handles runner errors gracefully", async () => {
    const runner = {
      run: vi.fn().mockRejectedValue(new Error("MCP connection refused")),
    } as unknown as SubagentRunner;
    const { orch, roles } = createMockOrchAndRoles(runner, "worker");
    const tool = createDelegateTool(orch, roles);

    const toolResult = await tool.execute("tc-1", {
      tasks: [{ role: "worker", task: "Run sweep" }],
    }, undefined, undefined, undefined as any);

    const data = parseResult(toolResult);
    expect(data[0].role).toBe("worker");
    expect(data[0].status).toBe("error");
    expect(data[0].error).toBe("MCP connection refused");
  });

  it("returns partial status with transcript reference", async () => {
    const result = mockSubagentResult({
      status: "partial",
      findings: ["Subagent did not call submit_result. See transcript: /tmp/log.md"],
      warnings: ["submit_result tool was not called"],
    });
    const runner = createMockRunner(result);
    const { orch, roles } = createMockOrchAndRoles(runner, "analyst");
    const tool = createDelegateTool(orch, roles);

    const toolResult = await tool.execute("tc-1", {
      tasks: [{ role: "analyst", task: "Analyze data" }],
    }, undefined, undefined, undefined as any);

    const data = parseResult(toolResult);
    expect(data[0].status).toBe("partial");
    expect(data[0].findings[0]).toContain("transcript");
    expect(data[0].warnings).toBeDefined();
  });

  it("returns error status with errorMessage", async () => {
    const result = mockSubagentResult({
      status: "error",
      findings: [],
      errorMessage: "Token budget exceeded",
    });
    const runner = createMockRunner(result);
    const { orch, roles } = createMockOrchAndRoles(runner, "planner");
    const tool = createDelegateTool(orch, roles);

    const toolResult = await tool.execute("tc-1", {
      tasks: [{ role: "planner", task: "Design experiment" }],
    }, undefined, undefined, undefined as any);

    const data = parseResult(toolResult);
    expect(data[0].status).toBe("error");
    expect(data[0].error).toBe("Token budget exceeded");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// TUI: SUBAGENT_START/END Reducer Actions
// ═══════════════════════════════════════════════════════════════════════

describe("TUI reducer — SUBAGENT_START/END actions", () => {
  it("initialState has 0 activeSubagents", () => {
    expect(initialState.activeSubagents).toBe(0);
  });

  it("SUBAGENT_START increments activeSubagents", () => {
    const state = tuiReducer(initialState, {
      type: "SUBAGENT_START",
      role: "scout",
      task: "List instruments",
      toolCallId: "tc-del-1",
    });
    expect(state.activeSubagents).toBe(1);
  });

  it("SUBAGENT_END decrements activeSubagents", () => {
    let state = tuiReducer(initialState, {
      type: "SUBAGENT_START",
      role: "scout",
      task: "List instruments",
      toolCallId: "tc-del-1",
    });
    state = tuiReducer(state, {
      type: "SUBAGENT_END",
      role: "scout",
      status: "completed",
      findingsCount: 3,
      warningsCount: 0,
      tokenUsage: "7.0k",
      toolCallId: "tc-del-1",
    });
    expect(state.activeSubagents).toBe(0);
  });

  it("activeSubagents never goes below 0", () => {
    const state = tuiReducer(initialState, {
      type: "SUBAGENT_END",
      role: "scout",
      status: "completed",
      findingsCount: 0,
      warningsCount: 0,
      tokenUsage: "0k",
      toolCallId: "tc-1",
    });
    expect(state.activeSubagents).toBe(0);
  });

  it("multiple concurrent subagents tracked correctly", () => {
    let state = applyActions([
      { type: "SUBAGENT_START", role: "scout", task: "Task A", toolCallId: "tc-1" },
      { type: "SUBAGENT_START", role: "analyst", task: "Task B", toolCallId: "tc-2" },
    ]);
    expect(state.activeSubagents).toBe(2);

    state = tuiReducer(state, {
      type: "SUBAGENT_END", role: "scout", status: "completed",
      findingsCount: 1, warningsCount: 0, tokenUsage: "5k", toolCallId: "tc-1",
    });
    expect(state.activeSubagents).toBe(1);

    state = tuiReducer(state, {
      type: "SUBAGENT_END", role: "analyst", status: "completed",
      findingsCount: 2, warningsCount: 1, tokenUsage: "12k", toolCallId: "tc-2",
    });
    expect(state.activeSubagents).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
// TUI: Delegate tool rendering in reducer pipeline
// ═══════════════════════════════════════════════════════════════════════

describe("TUI reducer — delegate tool in message flow", () => {
  it("delegate tool start tracked via TOOL_START", () => {
    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TOOL_START", toolCallId: "tc-del-1", toolName: "delegate", args: { role: "scout", task: "List instruments" } },
    ]);

    expect(state.currentAssistant).not.toBeNull();
    const tool = state.currentAssistant!.tools[0];
    expect(tool.toolName).toBe("delegate");
    expect(tool.status).toBe("running");
    expect((tool.args as any).role).toBe("scout");
  });

  it("delegate tool completion tracked via TOOL_END", () => {
    const mockResult = {
      content: [{ type: "text", text: JSON.stringify({
        role: "scout", status: "completed",
        findings: ["Found dac1", "Found lockin1"],
        usage: "7.0k tokens, 3 turns",
        transcript: "/tmp/test.md",
      }) }],
      details: {},
    };

    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TOOL_START", toolCallId: "tc-del-1", toolName: "delegate", args: { role: "scout", task: "List instruments" } },
      { type: "TOOL_END", toolCallId: "tc-del-1", result: mockResult, isError: false },
    ]);

    const tool = state.currentAssistant!.tools[0];
    expect(tool.status).toBe("completed");
    expect(tool.result).toBe(mockResult);
  });

  it("delegate tool backgrounded via TOOL_END with bg result", () => {
    const bgResult = {
      content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-001", message: "Delegate backgrounded" }) }],
      details: {},
    };

    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TOOL_START", toolCallId: "tc-del-1", toolName: "delegate", args: { role: "worker", task: "Run sweep" } },
      { type: "TOOL_END", toolCallId: "tc-del-1", result: bgResult, isError: false },
    ]);

    const tool = state.currentAssistant!.tools[0];
    expect(tool.status).toBe("backgrounded");
    expect(tool.backgroundTaskId).toBe("bg-001");
  });

  it("delegate tool appears in finalized message after AGENT_END", () => {
    const mockResult = {
      content: [{ type: "text", text: JSON.stringify({
        role: "scout", status: "completed",
        findings: ["Found 3 instruments"],
        usage: "7.0k tokens, 3 turns",
        transcript: "/tmp/test.md",
      }) }],
      details: {},
    };

    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TEXT_DELTA", delta: "Let me check." },
      { type: "TOOL_START", toolCallId: "tc-del-1", toolName: "delegate", args: { role: "scout", task: "List instruments" } },
      { type: "TOOL_END", toolCallId: "tc-del-1", result: mockResult, isError: false },
      { type: "TEXT_DELTA", delta: "Found instruments." },
      { type: "AGENT_END" },
    ]);

    expect(state.messages).toHaveLength(1);
    const msg = state.messages[0] as AssistantMessageData;
    expect(msg.tools).toHaveLength(1);
    expect(msg.tools[0].toolName).toBe("delegate");
    expect(msg.tools[0].status).toBe("completed");

    // Segments in chronological order: text → tool → text
    expect(msg.segments.length).toBeGreaterThanOrEqual(3);
  });

  it("delegate tool error tracked correctly", () => {
    const errorResult = {
      content: [{ type: "text", text: JSON.stringify({ role: "worker", status: "error", error: "MCP failed" }) }],
      details: {},
    };

    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TOOL_START", toolCallId: "tc-del-1", toolName: "delegate", args: { role: "worker", task: "Run sweep" } },
      { type: "TOOL_END", toolCallId: "tc-del-1", result: errorResult, isError: true },
      { type: "AGENT_END" },
    ]);

    const msg = state.messages[0] as AssistantMessageData;
    expect(msg.tools[0].status).toBe("error");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// TUI: ToolPanel rendering for delegate tool
// ═══════════════════════════════════════════════════════════════════════

describe("ToolPanel — delegate tool rendering", () => {
  it("renders delegate compact header with role and task", () => {
    const toolExec: ToolExecution = {
      id: "tc-del-1",
      toolName: "delegate",
      args: { role: "scout", task: "List all available instruments" },
      status: "completed",
      result: {
        content: [{ type: "text", text: JSON.stringify({
          role: "scout", status: "completed",
          findings: ["Found dac1", "Found lockin1", "Found dmm1"],
          usage: "7.0k tokens, 3 turns",
          transcript: "/tmp/test.md",
        }) }],
        details: {},
      },
      startTime: Date.now() - 5000,
      endTime: Date.now(),
    };

    const { lastFrame } = render(
      React.createElement(ToolPanel, {
        tool: toolExec,
        toolDetailExpanded: false,
        width: 120,
      }),
    );

    const output = stripAnsi(lastFrame()!);
    // Should show delegate with role
    expect(output).toContain("delegate");
    expect(output).toContain("scout");
  });

  it("renders delegate result summary with findings count", () => {
    const toolExec: ToolExecution = {
      id: "tc-del-1",
      toolName: "delegate",
      args: { role: "scout", task: "List instruments" },
      status: "completed",
      result: {
        content: [{ type: "text", text: JSON.stringify({
          role: "scout", status: "completed",
          findings: ["Found dac1", "Found lockin1", "Found dmm1"],
          usage: "7.0k tokens, 3 turns",
          transcript: "/tmp/test.md",
        }) }],
        details: {},
      },
      startTime: Date.now() - 5000,
      endTime: Date.now(),
    };

    const { lastFrame } = render(
      React.createElement(ToolPanel, {
        tool: toolExec,
        toolDetailExpanded: false,
        width: 120,
      }),
    );

    const output = stripAnsi(lastFrame()!);
    // Should show result summary — "3 findings" or similar
    expect(output).toContain("3 findings");
  });

  it("renders delegate running status", () => {
    const toolExec: ToolExecution = {
      id: "tc-del-1",
      toolName: "delegate",
      args: { tasks: [{ role: "worker", task: "Run 1D sweep on QPC1" }] },
      status: "running",
      startTime: Date.now(),
    };

    const { lastFrame } = render(
      React.createElement(ToolPanel, {
        tool: toolExec,
        toolDetailExpanded: false,
        width: 120,
      }),
    );

    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("delegate");
    expect(output).toContain("worker");
  });

  it("renders delegate backgrounded status", () => {
    const toolExec: ToolExecution = {
      id: "tc-del-1",
      toolName: "delegate",
      args: { role: "worker", task: "Run sweep" },
      status: "backgrounded",
      backgroundTaskId: "bg-001",
      result: {
        content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-001", message: "Backgrounded" }) }],
        details: {},
      },
      startTime: Date.now() - 1000,
    };

    const { lastFrame } = render(
      React.createElement(ToolPanel, {
        tool: toolExec,
        toolDetailExpanded: false,
        width: 120,
      }),
    );

    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("delegate");
    // Backgrounded indicator
    expect(output).toContain("bg-001");
  });

  it("renders delegate error result", () => {
    const toolExec: ToolExecution = {
      id: "tc-del-1",
      toolName: "delegate",
      args: { role: "worker", task: "Run sweep" },
      status: "error",
      result: {
        content: [{ type: "text", text: JSON.stringify({
          role: "worker", status: "error",
          error: "MCP connection refused",
          message: "Subagent (worker) failed: MCP connection refused",
        }) }],
        details: {},
      },
      startTime: Date.now() - 2000,
      endTime: Date.now(),
    };

    const { lastFrame } = render(
      React.createElement(ToolPanel, {
        tool: toolExec,
        toolDetailExpanded: false,
        width: 120,
      }),
    );

    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("delegate");
    expect(output).toContain("MCP connection refused");
  });
});

// ═══════════════════════════════════════════════════════════════════════
// TUI: StatusBar with activeSubagents
// ═══════════════════════════════════════════════════════════════════════

describe("StatusBar — activeSubagents display", () => {
  it("shows subagent count when active", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "streaming" as const,
        activeSubagents: 2,
      }),
    );

    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("2 sub");
  });

  it("hides subagent count when 0", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "ready" as const,
        activeSubagents: 0,
      }),
    );

    const output = stripAnsi(lastFrame()!);
    expect(output).not.toContain("sub");
  });

  it("shows subagent count alongside other indicators", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "streaming" as const,
        activeSubagents: 1,
        backgroundTaskCount: 2,
      }),
    );

    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("1 sub");
    expect(output).toContain("2 bg");
  });
});
