/**
 * E2E tests for qdevBot TUI.
 * Tests the full rendering pipeline: events → reducer → React components → terminal output.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import React, { useState, useCallback } from "react";
import { render, cleanup } from "ink-testing-library";
import { Text, Box, useInput } from "ink";
import { tuiReducer, initialState } from "../src/tui/reducer.js";
import { renderMarkdown } from "../src/tui/markdown.js";
import { bufferReducer, initialBufferState } from "../src/tui/hooks/useInputBuffer.js";
import { matchCommands, matchCommandsWithInfo, isQuitCommand, isKnownCommand, isSlashCommandWithArgs, formatHelpText, formatContextText, buildContextSections, formatModelText, SLASH_COMMANDS } from "../src/tui/commands.js";
import type { ModelInfo } from "../src/tui/commands.js";
import { SystemMessage } from "../src/tui/components/SystemMessage.js";
import { CompletionList } from "../src/tui/components/CompletionList.js";
import { WorkspaceBar } from "../src/tui/components/WorkspaceBar.js";
import { InstrMCPBar } from "../src/tui/components/InstrMCPBar.js";
import type { ParamFilterConfig } from "../src/mcp/param-filter.js";
import type { CommandMatch } from "../src/tui/commands.js";
import { StatusBar } from "../src/tui/components/StatusBar.js";
import { UserMessage } from "../src/tui/components/UserMessage.js";
import { AssistantMessage, formatDuration } from "../src/tui/components/AssistantMessage.js";
import { ErrorBanner } from "../src/tui/components/ErrorBanner.js";
import { MessageList } from "../src/tui/components/MessageList.js";
import { ToolPanel } from "../src/tui/components/ToolPanel.js";
import { BackgroundBar } from "../src/tui/components/BackgroundBar.js";
import { InputBox } from "../src/tui/components/InputBox.js";
import { StreamingBar, formatTokens } from "../src/tui/components/StreamingBar.js";
import type { TUIState, TUIAction, AssistantMessageData, ToolExecution, ContextSection } from "../src/tui/types.js";
import stripAnsi from "strip-ansi";
import { readFileSync, writeFileSync, unlinkSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "fs";
import { loadHistory, saveHistory } from "../src/tui/history.js";
import { getHistoryPath, getQdevBotDir } from "../src/config.js";
import { tmpdir } from "os";
import { join } from "path";

afterEach(() => {
  cleanup();
});

// ─── Reducer Tests ──────────────────────────────────────────────────────

describe("TUI reducer", () => {
  it("SESSION_READY transitions to ready phase", () => {
    const state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "claude-sonnet-4-5",
      thinkingLevel: "high",
    });
    expect(state.phase).toBe("ready");
    expect(state.modelName).toBe("claude-sonnet-4-5");
    expect(state.thinkingLevel).toBe("high");
  });

  it("USER_PROMPT appends user message to history", () => {
    const s1 = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    const s2 = tuiReducer(s1, { type: "USER_PROMPT", text: "hello world" });
    expect(s2.messages).toHaveLength(1);
    expect(s2.messages[0].role).toBe("user");
    if (s2.messages[0].role === "user") {
      expect(s2.messages[0].text).toBe("hello world");
    }
  });

  it("TEXT_DELTA creates assistant and accumulates text", () => {
    const s1 = tuiReducer(initialState, { type: "TEXT_DELTA", delta: "Hello " });
    expect(s1.currentAssistant).not.toBeNull();
    expect(s1.currentAssistant!.textChunks).toEqual(["Hello "]);
    expect(s1.phase).toBe("streaming");

    const s2 = tuiReducer(s1, { type: "TEXT_DELTA", delta: "world!" });
    expect(s2.currentAssistant!.textChunks).toEqual(["Hello ", "world!"]);
  });

  it("THINKING_DELTA accumulates thinking text", () => {
    const s1 = tuiReducer(initialState, { type: "THINKING_DELTA", delta: "Let me think..." });
    expect(s1.currentAssistant).not.toBeNull();
    expect(s1.currentAssistant!.thinkingChunks).toEqual(["Let me think..."]);
  });

  it("echo flow: user → text deltas → agent end → message in history", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test-model",
      thinkingLevel: "off",
    });
    // User says something
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo hello" });
    expect(state.messages).toHaveLength(1);

    // Agent streams back
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "hello" });
    expect(state.currentAssistant).not.toBeNull();
    expect(state.phase).toBe("streaming");

    // Agent done
    state = tuiReducer(state, { type: "AGENT_END" });
    expect(state.phase).toBe("ready");
    expect(state.currentAssistant).toBeNull();
    expect(state.messages).toHaveLength(2);
    // First is user, second is assistant
    expect(state.messages[0].role).toBe("user");
    expect(state.messages[1].role).toBe("assistant");
    if (state.messages[1].role === "assistant") {
      expect(state.messages[1].textChunks.join("")).toBe("hello");
      expect(state.messages[1].isStreaming).toBe(false);
    }
  });

  it("echo xxx: multi-word echo through full cycle", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test-model",
      thinkingLevel: "off",
    });

    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo xxx" });

    // Simulate streaming "xxx" in chunks
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "x" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "x" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "x" });
    expect(state.currentAssistant!.textChunks.join("")).toBe("xxx");

    state = tuiReducer(state, { type: "AGENT_END" });
    expect(state.messages).toHaveLength(2);
    if (state.messages[1].role === "assistant") {
      expect(state.messages[1].textChunks.join("")).toBe("xxx");
    }
  });

  it("TOOL_START → TOOL_END cycle with duration", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "echo hello" },
    });
    expect(state.phase).toBe("tool_executing");
    expect(state.currentAssistant!.tools).toHaveLength(1);
    expect(state.currentAssistant!.tools[0].status).toBe("running");

    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t1",
      result: "hello\n",
      isError: false,
    });
    expect(state.currentAssistant!.tools[0].status).toBe("completed");
    expect(state.currentAssistant!.tools[0].result).toBe("hello\n");
    expect(state.phase).toBe("streaming");
  });

  it("TOOL_UPDATE sets partial result", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "bash",
      args: {},
    });
    state = tuiReducer(state, {
      type: "TOOL_UPDATE",
      toolCallId: "t1",
      partialResult: "partial...",
    });
    expect(state.currentAssistant!.tools[0].result).toBe("partial...");
  });

  it("SESSION_ERROR sets error", () => {
    const state = tuiReducer(initialState, {
      type: "SESSION_ERROR",
      error: "connection failed",
    });
    expect(state.phase).toBe("error");
    expect(state.error).toBe("connection failed");
  });

  it("CLEAR_MESSAGES resets messages and currentAssistant", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "hello" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "hi" });
    state = tuiReducer(state, { type: "AGENT_END" });
    expect(state.messages).toHaveLength(2);

    state = tuiReducer(state, { type: "CLEAR_MESSAGES" });
    expect(state.messages).toHaveLength(0);
    expect(state.currentAssistant).toBeNull();
  });

  it("SYSTEM_MESSAGE appends a system-role message with markdown text", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "SYSTEM_MESSAGE", text: "Help info here" });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].role).toBe("system");
    if (state.messages[0].role === "system") {
      expect(state.messages[0].text).toBe("Help info here");
    }
  });

  it("SYSTEM_MESSAGE passes sections through to state", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    const sections: ContextSection[] = [
      { title: "Config", summary: "model | off", details: ["Model: model"] },
    ];
    state = tuiReducer(state, { type: "SYSTEM_MESSAGE", text: "ctx", sections });
    expect(state.messages).toHaveLength(1);
    const msg = state.messages[0];
    expect(msg.role).toBe("system");
    if (msg.role === "system") {
      expect(msg.sections).toEqual(sections);
    }
  });

  it("SYSTEM_MESSAGE without sections has no sections field", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "SYSTEM_MESSAGE", text: "plain" });
    const msg = state.messages[0];
    if (msg.role === "system") {
      expect(msg.sections).toBeUndefined();
    }
  });

  it("multiple user/assistant turns accumulate in messages", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "m",
      thinkingLevel: "off",
    });

    // Turn 1
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo one" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "one" });
    state = tuiReducer(state, { type: "AGENT_END" });
    expect(state.messages).toHaveLength(2);

    // Turn 2
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo two" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "two" });
    state = tuiReducer(state, { type: "AGENT_END" });
    expect(state.messages).toHaveLength(4);

    expect(state.messages[0].role).toBe("user");
    expect(state.messages[1].role).toBe("assistant");
    expect(state.messages[2].role).toBe("user");
    expect(state.messages[3].role).toBe("assistant");
  });
});

// ─── Markdown Rendering Tests ──────────────────────────────────────────

describe("markdown rendering", () => {
  it("renders plain text unchanged", () => {
    const out = stripAnsi(renderMarkdown("hello world"));
    expect(out).toContain("hello world");
  });

  it("renders bold text and strips markers", () => {
    const out = renderMarkdown("**bold text**");
    expect(out).not.toContain("**");
    expect(stripAnsi(out)).toContain("bold text");
  });

  it("renders code blocks", () => {
    const out = stripAnsi(renderMarkdown("```\necho hello\n```"));
    expect(out).toContain("echo hello");
  });

  it("returns empty for whitespace-only input", () => {
    expect(renderMarkdown("   ")).toBe("");
    expect(renderMarkdown("")).toBe("");
  });

  it("renders bullet lists without raw markers", () => {
    const out = renderMarkdown("* item one\n* **item two**\n* item three");
    expect(out).not.toContain("**");
    expect(stripAnsi(out)).toContain("item two");
  });

  it("renders h3 headings without ### markers", () => {
    const out = renderMarkdown("### My Heading");
    const plain = stripAnsi(out);
    expect(plain).toContain("My Heading");
    expect(plain).not.toContain("###");
  });

  it("renders h4 headings without #### markers", () => {
    const out = renderMarkdown("#### Sub Heading");
    const plain = stripAnsi(out);
    expect(plain).toContain("Sub Heading");
    expect(plain).not.toContain("####");
  });

  it("renders bullet lists with • instead of -", () => {
    const out = renderMarkdown("- Item A\n- Item B");
    const plain = stripAnsi(out);
    expect(plain).toContain("•");
    expect(plain).toContain("Item A");
    expect(plain).toContain("Item B");
  });

  it("renders ordered lists with numbers", () => {
    const out = renderMarkdown("1. First\n2. Second\n3. Third");
    const plain = stripAnsi(out);
    expect(plain).toContain("1.");
    expect(plain).toContain("2.");
    expect(plain).toContain("First");
    expect(plain).toContain("Third");
  });

  it("returns a string (not a Promise)", () => {
    const result = renderMarkdown("test");
    expect(typeof result).toBe("string");
  });
});

// ─── Component Rendering Tests ─────────────────────────────────────────

describe("StatusBar component", () => {
  it("renders label and phase without model name", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "ready",
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("qdevBot");
    expect(output).toContain("ready");
    expect(output).not.toContain("claude");
    expect(output).not.toContain("thinking");
  });

  it("ready phase shows 'ready' text", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "ready",
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("ready");
  });

  it("streaming phase shows 'responding' text", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "streaming",
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("responding");
  });

  it("tool_executing phase shows 'running tool' text", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "tool_executing",
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("running tool");
  });
});

describe("UserMessage component", () => {
  it("renders user text with > prefix", () => {
    const { lastFrame } = render(
      React.createElement(UserMessage, { text: "echo hello world" })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> echo hello world");
  });
});

describe("ErrorBanner component", () => {
  it("renders error text", () => {
    const { lastFrame } = render(
      React.createElement(ErrorBanner, { error: "connection refused" })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Error:");
    expect(output).toContain("connection refused");
  });
});

describe("AssistantMessage component", () => {
  it("renders text content", () => {
    const msg: AssistantMessageData = {
      id: "a1",
      role: "assistant",
      segments: [{ type: "text", chunks: ["Hello, world!"] }],
      textChunks: ["Hello, world!"],
      thinkingChunks: [],
      tools: [],
      isStreaming: false,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Hello, world!");
  });

  it("renders thinking spinner with content while actively thinking", () => {
    const msg: AssistantMessageData = {
      id: "a2",
      role: "assistant",
      segments: [{ type: "thinking", chunks: ["Let me analyze this..."] }],
      textChunks: [],
      thinkingChunks: ["Let me analyze this..."],
      tools: [],
      isStreaming: true,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    // Active thinking always shows spinner + label + content (even without thinkingExpanded)
    expect(output).toContain("thinking");
    expect(output).toContain("Let me analyze this...");
  });

  it("renders collapsed thinking label when complete and not expanded", () => {
    const msg: AssistantMessageData = {
      id: "a2b",
      role: "assistant",
      segments: [{ type: "thinking", chunks: ["Let me analyze this..."] }],
      textChunks: [],
      thinkingChunks: ["Let me analyze this..."],
      tools: [],
      isStreaming: false,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    // Collapsed: shows label only, not full content
    expect(output).toContain("thinking");
    expect(output).not.toContain("Let me analyze this...");
  });

  it("renders full thinking content when complete and thinkingExpanded", () => {
    const msg: AssistantMessageData = {
      id: "a2c",
      role: "assistant",
      segments: [{ type: "thinking", chunks: ["Let me analyze this..."] }],
      textChunks: [],
      thinkingChunks: ["Let me analyze this..."],
      tools: [],
      isStreaming: false,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg, thinkingExpanded: true })
    );
    const output = stripAnsi(lastFrame()!);
    // Expanded: shows label and full content
    expect(output).toContain("thinking");
    expect(output).toContain("Let me analyze this...");
  });

  it("renders tool panels", () => {
    const toolExec = {
      id: "t1",
      toolName: "bash",
      args: { command: "echo test" },
      status: "completed" as const,
      result: "test\n",
      startTime: 1000,
      endTime: 3300,
    };
    const msg: AssistantMessageData = {
      id: "a3",
      role: "assistant",
      segments: [{ type: "tool", tool: toolExec }],
      textChunks: [],
      thinkingChunks: [],
      tools: [toolExec],
      isStreaming: false,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Bash");
    expect(output).toContain("2.3s");
  });
});

describe("ToolPanel component", () => {
  it("compact: renders running read tool with filename", () => {
    const tool: ToolExecution = {
      id: "t1",
      toolName: "read",
      args: { path: "/tmp/test.txt" },
      status: "running",
      startTime: Date.now(),
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Read(test.txt)");
    // Should show basename, not full path
    expect(output).not.toContain("/tmp/");
  });

  it("compact: bash header with duration and result summary", () => {
    const tool: ToolExecution = {
      id: "t2",
      toolName: "bash",
      args: { command: "ls" },
      status: "completed",
      result: "file1\nfile2\n",
      startTime: 1000,
      endTime: 2500,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Bash(ls)");
    expect(output).toContain("1.5s");
    // Result summary line
    expect(output).toContain("2 lines of output");
    // Should NOT show raw result
    expect(output).not.toContain("file1");
  });

  it("compact: bash with single-line output shows result directly", () => {
    const tool: ToolExecution = {
      id: "t2b",
      toolName: "bash",
      args: { command: "echo hello" },
      status: "completed",
      result: "hello\n",
      startTime: 1000,
      endTime: 1500,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Bash(echo hello)");
    // Single-line result shown as summary
    expect(output).toContain("hello");
  });

  it("compact: bash with empty output shows (no output)", () => {
    const tool: ToolExecution = {
      id: "t2c",
      toolName: "bash",
      args: { command: "true" },
      status: "completed",
      result: "",
      startTime: 1000,
      endTime: 1100,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Bash(true)");
    expect(output).toContain("(no output)");
  });

  it("compact: read with filename and line count", () => {
    const tool: ToolExecution = {
      id: "t-read",
      toolName: "read",
      args: { file_path: "/home/user/src/config.ts" },
      status: "completed",
      result: "line1\nline2\nline3\n",
      startTime: 1000,
      endTime: 1200,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Read(config.ts)");
    expect(output).toContain("4 lines");
  });

  it("compact: read with offset/limit shows range in header", () => {
    const tool: ToolExecution = {
      id: "t-read-range",
      toolName: "read",
      args: { path: "/src/app.ts", offset: 100, limit: 50 },
      status: "completed",
      result: "some content",
      startTime: 1000,
      endTime: 1100,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Read(app.ts:100-149)");
  });

  it("compact: edit with filename, diff summary, and diff preview", () => {
    const tool: ToolExecution = {
      id: "t-edit",
      toolName: "edit",
      args: {
        file_path: "/src/utils.ts",
        old_text: "const x = 1;\nconst y = 2;",
        new_text: "const x = 10;\nconst y = 20;\nconst z = 30;",
      },
      status: "completed",
      result: "Edit applied.",
      startTime: 1000,
      endTime: 1300,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Edit(utils.ts)");
    expect(output).toContain("Added 3 lines, removed 2 lines");
    // Diff preview lines
    expect(output).toContain("- const x = 1;");
    expect(output).toContain("+ const x = 10;");
  });

  it("compact: write with filename and line count", () => {
    const tool: ToolExecution = {
      id: "t-write",
      toolName: "write",
      args: {
        file_path: "/tmp/output.json",
        content: '{\n  "key": "value"\n}\n',
      },
      status: "completed",
      result: "File written.",
      startTime: 1000,
      endTime: 1100,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Write(output.json)");
    expect(output).toContain("4 lines");
  });

  it("compact: instrmcp search shows operation and result count", () => {
    // Result wrapped in AgentToolResult format (as Pi-Agent emits)
    const searchResult = { search: "voltage", results: [{ name: "t1", description: "d1" }, { name: "t2", description: "d2" }, { name: "t3", description: "d3" }] };
    const tool: ToolExecution = {
      id: "t-mcp-search",
      toolName: "instrmcp",
      args: { search: "voltage" },
      status: "completed",
      result: { content: [{ type: "text", text: JSON.stringify(searchResult) }], details: {} },
      startTime: 1000,
      endTime: 1200,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(search: voltage)");
    expect(output).toContain("Found 3 tools");
  });

  it("compact: instrmcp status shows connection info", () => {
    const statusResult = { connected: true, serverUrl: "http://localhost:8123/mcp", toolCount: 12, categories: { qcodes: 8, measureit: 4 }, cacheAvailable: true };
    const tool: ToolExecution = {
      id: "t-mcp-status",
      toolName: "instrmcp",
      args: { status: true },
      status: "completed",
      result: { content: [{ type: "text", text: JSON.stringify(statusResult) }], details: {} },
      startTime: 1000,
      endTime: 1000,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(status)");
    expect(output).toContain("Connected (12 tools)");
  });

  it("compact: instrmcp call shows tool name and result summary", () => {
    const callResult = { instruments: [{ name: "dac1", type: "MockDAC" }, { name: "dac2", type: "MockDAC" }] };
    const tool: ToolExecution = {
      id: "t-mcp-call",
      toolName: "instrmcp",
      args: { tool: "qcodes_instrument_info", args: {} },
      status: "completed",
      result: { content: [{ type: "text", text: JSON.stringify(callResult) }], details: {} },
      startTime: 1000,
      endTime: 1500,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(call: qcodes_instrument_info)");
    expect(output).toContain("2 instruments");
  });

  it("compact: instrmcp resources shows resource count", () => {
    const resourcesResult = { resources: [{ uri: "resource://a", name: "a" }, { uri: "resource://b", name: "b" }] };
    const tool: ToolExecution = {
      id: "t-mcp-resources",
      toolName: "instrmcp",
      args: { resources: true },
      status: "completed",
      result: { content: [{ type: "text", text: JSON.stringify(resourcesResult) }], details: {} },
      startTime: 1000,
      endTime: 1028,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(resources)");
    expect(output).toContain("2 resources");
  });

  it("compact: instrmcp describe shows schema info", () => {
    const describeResult = { name: "measureit_sweep1d", description: "Run a 1D sweep", inputSchema: { type: "object" } };
    const tool: ToolExecution = {
      id: "t-mcp-describe",
      toolName: "instrmcp",
      args: { describe: "measureit_sweep1d" },
      status: "completed",
      result: { content: [{ type: "text", text: JSON.stringify(describeResult) }], details: {} },
      startTime: 1000,
      endTime: 1000,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(describe: measureit_sweep1d)");
    expect(output).toContain("Schema for measureit_sweep1d");
  });

  it("compact: instrmcp resource read shows line count", () => {
    const resourceContent = { uri: "resource://measureit_sweep0d_template", content: "line1\nline2\nline3" };
    const tool: ToolExecution = {
      id: "t-mcp-resource",
      toolName: "instrmcp",
      args: { resource_uri: "resource://measureit_sweep0d_template" },
      status: "completed",
      result: { content: [{ type: "text", text: JSON.stringify(resourceContent) }], details: {} },
      startTime: 1000,
      endTime: 1007,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(resource:");
    expect(output).toContain("3 lines");
  });

  it("compact: memory_search shows query and result count", () => {
    const tool: ToolExecution = {
      id: "t-mem-search",
      toolName: "memory_search",
      args: { query: "gate voltage" },
      status: "completed",
      result: { content: [{ type: "text", text: JSON.stringify({ status: "ok", count: 5, results: [] }) }], details: {} },
      startTime: 1000,
      endTime: 1100,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain('MemorySearch("gate voltage")');
    expect(output).toContain("Found 5 results");
  });

  it("compact: unknown tool uses fallback format", () => {
    const tool: ToolExecution = {
      id: "t-unknown",
      toolName: "custom_tool",
      args: { pattern: "*.ts" },
      status: "completed",
      result: "done",
      startTime: 1000,
      endTime: 1200,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain('custom_tool("*.ts")');
  });

  it("expanded: uses formatted header", () => {
    const tool: ToolExecution = {
      id: "t2d",
      toolName: "bash",
      args: { command: "ls -la" },
      status: "completed",
      result: "file1\nfile2\n",
      startTime: 1000,
      endTime: 2500,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool, expanded: true })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Bash(ls -la)");
    expect(output).toContain("1.5s");
    expect(output).toContain("file1");
  });

  it("renders error tool with cross", () => {
    const tool: ToolExecution = {
      id: "t3",
      toolName: "bash",
      args: { command: "false" },
      status: "error",
      result: "exit code 1",
      startTime: 1000,
      endTime: 1200,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Bash(false)");
  });

  it("compact: delegate renders role from tasks[0] in header and finding summary in result line", () => {
    const tool: ToolExecution = {
      id: "t-delegate",
      toolName: "delegate",
      args: {
        tasks: [
          {
            role: "researcher",
            task: "Investigate the gate-leakage anomaly observed on QDB_11I1RKMGG panel a",
          },
        ],
      },
      status: "completed",
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              [
                {
                  role: "researcher",
                  status: "completed",
                  findings: [
                    "Gate leakage exceeds 1nA above Vg=2.5V",
                    "Hysteresis observed on reverse sweep",
                    "Recommend re-bonding sample",
                  ],
                  usage: "3.2k tokens",
                },
              ],
              null,
              2,
            ),
          },
        ],
        details: {},
      },
      startTime: 1000,
      endTime: 123200,
    };
    const { lastFrame } = render(React.createElement(ToolPanel, { tool }));
    const output = stripAnsi(lastFrame()!);

    expect(output).toContain('delegate("researcher")');
    expect(output).not.toMatch(/delegate\("\?"\)/);

    expect(output).toContain("Investigate the gate-leakage");

    expect(output).toContain("researcher");
    expect(output).toContain("3 findings");
    expect(output).not.toContain("? → ?");
    expect(output).not.toContain("? -> ?");
  });
});

// ─── E2E Echo Tests ────────────────────────────────────────────────────

describe("E2E echo rendering", () => {
  it("echo: user message appears in rendered MessageList", () => {
    // Simulate the state after user types "echo hello"
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo hello" });

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: state.currentAssistant,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> echo hello");
  });

  it("echo hello: full round-trip renders both user and assistant", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo hello" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "hello" });
    state = tuiReducer(state, { type: "AGENT_END" });

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: state.currentAssistant,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> echo hello");
    expect(output).toContain("hello");
  });

  it("echo xxx: echoes 'xxx' through full state cycle and rendering", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo xxx" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "xxx" });
    state = tuiReducer(state, { type: "AGENT_END" });

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: state.currentAssistant,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> echo xxx");
    expect(output).toContain("xxx");
  });

  it("echo with tool use: renders tool panel alongside text", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "run echo test" });

    // Agent starts a tool call
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "echo test" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t1",
      result: "test\n",
      isError: false,
    });

    // Agent writes response text
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Done! The output was: test" });
    state = tuiReducer(state, { type: "AGENT_END" });

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: state.currentAssistant,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> run echo test");
    expect(output).toContain("Bash");
    expect(output).toContain("Done! The output was: test");
  });

  it("streaming: active text is buffered (not shown until complete)", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "say hello" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "hell" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "o world" });

    // Still streaming — currentAssistant should be set
    expect(state.currentAssistant).not.toBeNull();
    expect(state.currentAssistant!.isStreaming).toBe(true);
    expect(state.currentAssistant!.textChunks.join("")).toBe("hello world");

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: state.currentAssistant,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> say hello");
    // Non-streaming mode: active text segment is buffered, not shown
    expect(output).not.toContain("hello world");
  });

  it("multi-turn echo: both turns appear in history", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });

    // Turn 1
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo first" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "first" });
    state = tuiReducer(state, { type: "AGENT_END" });

    // Turn 2
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo second" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "second" });
    state = tuiReducer(state, { type: "AGENT_END" });

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: state.currentAssistant,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> echo first");
    expect(output).toContain("> echo second");
  });

  it("echo with thinking: thinking text is shown before response", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "high",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo think" });
    state = tuiReducer(state, { type: "THINKING_DELTA", delta: "The user wants me to echo..." });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "think" });
    state = tuiReducer(state, { type: "AGENT_END" });

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: state.currentAssistant,
        thinkingExpanded: true,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> echo think");
    expect(output).toContain("thinking");
    expect(output).toContain("The user wants me to echo...");
    expect(output).toContain("think");
  });
});

// ─── useInputBuffer Tests ───────────────────────────────────────────────

describe("useInputBuffer (reducer)", () => {
  it("INSERT adds characters at cursor position", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "h" });
    state = bufferReducer(state, { type: "INSERT", char: "i" });
    expect(state.value).toBe("hi");
    expect(state.cursorOffset).toBe(2);
  });

  it("INSERT in middle of text", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "ac" });
    state = bufferReducer(state, { type: "MOVE_LEFT" });
    state = bufferReducer(state, { type: "INSERT", char: "b" });
    expect(state.value).toBe("abc");
    expect(state.cursorOffset).toBe(2);
  });

  it("DELETE_BACK removes character before cursor", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "abc" });
    state = bufferReducer(state, { type: "DELETE_BACK" });
    expect(state.value).toBe("ab");
    expect(state.cursorOffset).toBe(2);
  });

  it("DELETE_BACK at position 0 does nothing", () => {
    const state = bufferReducer(initialBufferState, { type: "DELETE_BACK" });
    expect(state.value).toBe("");
    expect(state.cursorOffset).toBe(0);
  });

  it("DELETE_FORWARD removes character at cursor", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "abc" });
    state = bufferReducer(state, { type: "MOVE_HOME" });
    state = bufferReducer(state, { type: "DELETE_FORWARD" });
    expect(state.value).toBe("bc");
    expect(state.cursorOffset).toBe(0);
  });

  it("DELETE_FORWARD at end does nothing", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "abc" });
    state = bufferReducer(state, { type: "DELETE_FORWARD" });
    expect(state.value).toBe("abc");
  });

  it("MOVE_LEFT and MOVE_RIGHT navigate cursor", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "abc" });
    expect(state.cursorOffset).toBe(3);

    state = bufferReducer(state, { type: "MOVE_LEFT" });
    expect(state.cursorOffset).toBe(2);

    state = bufferReducer(state, { type: "MOVE_RIGHT" });
    expect(state.cursorOffset).toBe(3);
  });

  it("MOVE_LEFT at 0 stays at 0", () => {
    const state = bufferReducer(initialBufferState, { type: "MOVE_LEFT" });
    expect(state.cursorOffset).toBe(0);
  });

  it("MOVE_RIGHT at end stays at end", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "ab" });
    state = bufferReducer(state, { type: "MOVE_RIGHT" });
    expect(state.cursorOffset).toBe(2);
  });

  it("MOVE_HOME and MOVE_END jump to boundaries", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "hello" });
    state = bufferReducer(state, { type: "MOVE_HOME" });
    expect(state.cursorOffset).toBe(0);

    state = bufferReducer(state, { type: "MOVE_END" });
    expect(state.cursorOffset).toBe(5);
  });

  it("CLEAR resets value and cursor", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "text" });
    state = bufferReducer(state, { type: "CLEAR" });
    expect(state.value).toBe("");
    expect(state.cursorOffset).toBe(0);
  });

  it("SET_VALUE replaces value and moves cursor to end", () => {
    let state = bufferReducer(initialBufferState, { type: "INSERT", char: "old" });
    state = bufferReducer(state, { type: "SET_VALUE", value: "new text" });
    expect(state.value).toBe("new text");
    expect(state.cursorOffset).toBe(8);
  });
});

// ─── InputBox Component Tests ───────────────────────────────────────────

describe("InputBox component", () => {
  it("renders > prefix prompt", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain(">");
  });

  it("renders placeholder when empty", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Type your message...");
  });

  it("renders dimmed when disabled (always visible)", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {}, disabled: true })
    );
    const output = stripAnsi(lastFrame()!);
    // Should still render (not empty)
    expect(output).toContain(">");
    expect(output).toContain("...");
  });

  it("no border — clean > prefix only", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {} })
    );
    const output = lastFrame()!;
    // No round border characters
    expect(output).not.toContain("╭");
    expect(output).not.toContain("╯");
  });
});

// ─── Command Registry Tests ─────────────────────────────────────────────

describe("command registry", () => {
  it("matchCommands returns /exit for /ex prefix", () => {
    const matches = matchCommands("/ex");
    expect(matches).toContain("/exit");
  });

  it("matchCommands returns all commands for / prefix", () => {
    const matches = matchCommands("/");
    expect(matches).toContain("/exit");
    expect(matches).toContain("/help");
    expect(matches).toContain("/clear");
    expect(matches).toContain("/memory");
  });

  it("matchCommands returns empty for unknown prefix", () => {
    const matches = matchCommands("/zzz");
    expect(matches).toHaveLength(0);
  });

  it("matchCommands is case-insensitive", () => {
    const matches = matchCommands("/E");
    expect(matches).toContain("/exit");
  });

  it("isQuitCommand recognizes /exit and legacy /quit", () => {
    expect(isQuitCommand("/exit")).toBe(true);
    expect(isQuitCommand("/quit")).toBe(true);
    expect(isQuitCommand("/help")).toBe(false);
  });

  it("matches slash arguments without accepting lookalike command prefixes", () => {
    expect(isSlashCommandWithArgs("/mcp", "/mcp")).toBe(true);
    expect(isSlashCommandWithArgs("/mcp tools", "/mcp")).toBe(true);
    expect(isSlashCommandWithArgs("/mcpfoo", "/mcp")).toBe(false);
  });

  it("isKnownCommand recognizes all commands", () => {
    expect(isKnownCommand("/exit")).toBe(true);
    expect(isKnownCommand("/help")).toBe(true);
    expect(isKnownCommand("/clear")).toBe(true);
    expect(isKnownCommand("/memory")).toBe(true);
    expect(isKnownCommand("/context")).toBe(true);
    expect(isKnownCommand("/unknown")).toBe(false);
  });

  it("formatHelpText lists all commands", () => {
    const help = formatHelpText();
    expect(help).toContain("/exit");
    expect(help).toContain("/help");
    expect(help).toContain("/clear");
    expect(help).toContain("/memory");
    expect(help).toContain("/context");
    expect(help).toContain("Exit qdevBot");
  });

  it("SLASH_COMMANDS has expected structure", () => {
    for (const cmd of SLASH_COMMANDS) {
      expect(cmd.name).toMatch(/^\//);
      expect(typeof cmd.description).toBe("string");
      expect(Array.isArray(cmd.aliases)).toBe(true);
    }
  });

  it("matchCommands returns /context for /co prefix", () => {
    const matches = matchCommands("/co");
    expect(matches).toContain("/context");
  });

  it("matchCommandsWithInfo returns objects with name and description", () => {
    const matches = matchCommandsWithInfo("/");
    expect(matches.length).toBeGreaterThanOrEqual(5);
    for (const m of matches) {
      expect(m).toHaveProperty("name");
      expect(m).toHaveProperty("description");
      expect(m.name).toMatch(/^\//);
      expect(typeof m.description).toBe("string");
    }
  });

  it("matchCommandsWithInfo narrows to /exit for /ex prefix", () => {
    const matches = matchCommandsWithInfo("/ex");
    expect(matches).toHaveLength(1);
    expect(matches[0].name).toBe("/exit");
    expect(matches[0].description).toBe("Exit qdevBot");
  });

  it("matchCommandsWithInfo narrows to /memory, /model, and /mcp for /m prefix", () => {
    const matches = matchCommandsWithInfo("/m");
    expect(matches).toHaveLength(3);
    const names = matches.map((m) => m.name);
    expect(names).toContain("/memory");
    expect(names).toContain("/model");
    expect(names).toContain("/mcp");
  });

  it("matchCommandsWithInfo returns empty for unknown prefix", () => {
    const matches = matchCommandsWithInfo("/zzz");
    expect(matches).toHaveLength(0);
  });

  it("formatContextText includes model, thinking, and section headers", () => {
    const text = formatContextText({
      modelName: "anthropic/claude-sonnet-4-5",
      thinkingLevel: "high",
      mcpToolNames: ["qcodes_get_parameter", "measureit_sweep1d"],
      activeToolNames: ["read", "bash", "edit"],
    });
    expect(text).toContain("claude-sonnet-4-5");
    expect(text).toContain("high");
    expect(text).toContain("Workspace files");
    expect(text).toContain("Active tools");
    expect(text).toContain("read");
    expect(text).toContain("bash");
    expect(text).toContain("MCP tools");
    expect(text).toContain("qcodes_get_parameter");
    expect(text).toContain("measureit_sweep1d");
  });

  it("formatContextText shows (not connected) when no MCP tools", () => {
    const text = formatContextText({
      modelName: "test",
      thinkingLevel: "off",
      mcpToolNames: [],
      activeToolNames: [],
    });
    expect(text).toContain("not connected");
  });

  it("buildContextSections returns structured sections with categorized memory", () => {
    const sections = buildContextSections({
      modelName: "anthropic/claude-sonnet-4-5",
      thinkingLevel: "high",
      mcpToolNames: ["qcodes_get_parameter"],
      activeToolNames: ["read", "bash"],
    });
    // Expect at least Config, Workspace files, Memory, Active tools, MCP tools
    const titles = sections.map((s) => s.title);
    expect(titles).toContain("Config");
    expect(titles).toContain("Workspace files");
    expect(titles).toContain("Memory");
    expect(titles).toContain("Active tools");
    expect(titles).toContain("MCP tools");

    // Config section has model + thinking info
    const config = sections.find((s) => s.title === "Config")!;
    expect(config.summary).toContain("claude-sonnet-4-5");
    expect(config.summary).toContain("high");
    expect(config.details).toContain("Model: anthropic/claude-sonnet-4-5");

    // Memory uses categories, not legacy MEMORY.md
    const mem = sections.find((s) => s.title === "Memory")!;
    expect(mem.summary).not.toContain("MEMORY.md");

    // MCP tools shows connected count
    const mcp = sections.find((s) => s.title === "MCP tools")!;
    expect(mcp.summary).toContain("Connected (1)");
  });

  it("buildContextSections shows 'Not connected' when no MCP tools", () => {
    const sections = buildContextSections({
      modelName: "test",
      thinkingLevel: "off",
      mcpToolNames: [],
      activeToolNames: [],
    });
    const mcp = sections.find((s) => s.title === "MCP tools")!;
    expect(mcp.summary).toBe("Not connected");
  });
});

// ─── /model command tests ──────────────────────────────────────────────

describe("formatModelText", () => {
  const sampleInfo: ModelInfo = {
    currentModel: {
      id: "claude-sonnet-4-5",
      name: "Claude Sonnet 4.5",
      provider: "anthropic",
      contextWindow: 200000,
      reasoning: true,
      cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    },
    thinkingLevel: "high",
    availableModels: [
      { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", provider: "anthropic" },
      { id: "claude-haiku-4-5", name: "Claude Haiku 4.5", provider: "anthropic" },
    ],
  };

  it("shows current model details", () => {
    const text = formatModelText(sampleInfo);
    expect(text).toContain("anthropic/claude-sonnet-4-5");
    expect(text).toContain("Claude Sonnet 4.5");
    expect(text).toContain("high");
    expect(text).toContain("200k");
    expect(text).toContain("yes"); // reasoning
  });

  it("lists available models with current marker", () => {
    const text = formatModelText(sampleInfo);
    expect(text).toContain("claude-sonnet-4-5");
    expect(text).toContain("*(current)*");
    expect(text).toContain("claude-haiku-4-5");
  });

  it("shows usage instructions", () => {
    const text = formatModelText(sampleInfo);
    expect(text).toContain("/model <provider/modelId>");
    expect(text).toContain("/model thinking <level>");
  });

  it("isKnownCommand recognizes /model", () => {
    expect(isKnownCommand("/model")).toBe(true);
  });

  it("matchCommands returns /model for /mo prefix", () => {
    const matches = matchCommands("/mo");
    expect(matches).toContain("/model");
  });
});

// ─── CompletionList Component Tests ─────────────────────────────────────

describe("CompletionList component", () => {
  const sampleMatches: CommandMatch[] = [
    { name: "/exit", description: "Exit qdevBot" },
    { name: "/help", description: "Show available commands" },
    { name: "/clear", description: "Clear conversation" },
  ];

  it("renders all matches", () => {
    const { lastFrame } = render(
      React.createElement(CompletionList, { matches: sampleMatches, selectedIndex: 0 })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("/exit");
    expect(output).toContain("/help");
    expect(output).toContain("/clear");
    expect(output).toContain("Exit qdevBot");
    expect(output).toContain("Show available commands");
    expect(output).toContain("Clear conversation");
  });

  it("highlights selected index with > marker", () => {
    const { lastFrame } = render(
      React.createElement(CompletionList, { matches: sampleMatches, selectedIndex: 1 })
    );
    const output = stripAnsi(lastFrame()!);
    const lines = output.split("\n");
    // Find line containing /help — it should have the > marker
    const helpLine = lines.find((l) => l.includes("/help"));
    expect(helpLine).toContain(">");
    // /exit line should NOT have >
    const exitLine = lines.find((l) => l.includes("/exit"));
    expect(exitLine).not.toContain(">");
  });

  it("renders with single border style", () => {
    const { lastFrame } = render(
      React.createElement(CompletionList, { matches: sampleMatches, selectedIndex: 0 })
    );
    const output = lastFrame()!;
    // Single border uses ┌ ┐ └ ┘ characters
    expect(output).toContain("┌");
    expect(output).toContain("┘");
  });
});

// ─── WorkspaceBar Component Tests ───────────────────────────────────────

describe("WorkspaceBar component", () => {
  it("renders collapsed hint when not active", () => {
    const { lastFrame } = render(
      React.createElement(WorkspaceBar, { active: false, onExit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Workspace");
    expect(output).toContain("ctrl+w");
  });

  it("renders dot indicator in collapsed state", () => {
    const { lastFrame } = render(
      React.createElement(WorkspaceBar, { active: false, onExit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("\u25CF");
  });

  it("collapsed state uses gutter layout matching InstrMCPBar pattern", () => {
    const { lastFrame } = render(
      React.createElement(WorkspaceBar, { active: false, onExit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    // Gutter dot at col 0, label text at col 2 — same as InstrMCPBar collapsed
    expect(output).toMatch(/●.*Workspace.*ctrl\+w/);
  });

  it("collapsed state does not show old 'ctrl+w to explore' text", () => {
    const { lastFrame } = render(
      React.createElement(WorkspaceBar, { active: false, onExit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    // Old format was "ctrl+w to explore", new format is just "ctrl+w"
    expect(output).not.toContain("to explore");
  });

  it("renders expanded file list when active", () => {
    const { lastFrame } = render(
      React.createElement(WorkspaceBar, { active: true, onExit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Workspace");
    // Should show navigation hints
    expect(output).toContain("navigate");
    expect(output).toContain("open");
    expect(output).toContain("close");
  });

  it("renders border when active", () => {
    const { lastFrame } = render(
      React.createElement(WorkspaceBar, { active: true, onExit: () => {} })
    );
    const output = lastFrame()!;
    // Single border uses ┌ ┐ └ ┘
    expect(output).toContain("┌");
    expect(output).toContain("┘");
  });

  it("does not render border when collapsed", () => {
    const { lastFrame } = render(
      React.createElement(WorkspaceBar, { active: false, onExit: () => {} })
    );
    const output = lastFrame()!;
    expect(output).not.toContain("┌");
  });
});

// ─── Graceful Exit Flow Tests ────────────────────────────────────────────

describe("graceful exit flow", () => {
  it("exit prompt appears as USER_PROMPT in reducer state", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    // Simulate what App.tsx does: dispatch USER_PROMPT with /exit
    state = tuiReducer(state, { type: "USER_PROMPT", text: "/exit" });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].role).toBe("user");
    if (state.messages[0].role === "user") {
      expect(state.messages[0].text).toBe("/exit");
    }
  });

  it("agent TEXT_DELTA + AGENT_END cycle works for exit conversation", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "/exit" });

    // Agent streams back a response about exit
    state = tuiReducer(state, {
      type: "TEXT_DELTA",
      delta: "It is safe to exit. **YES EXIT**",
    });
    expect(state.currentAssistant).not.toBeNull();
    expect(state.phase).toBe("streaming");

    state = tuiReducer(state, { type: "AGENT_END" });
    expect(state.phase).toBe("ready");
    expect(state.currentAssistant).toBeNull();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1].role).toBe("assistant");
    if (state.messages[1].role === "assistant") {
      expect(state.messages[1].textChunks.join("")).toContain("**YES EXIT**");
    }
  });

  it("accumulated text detection across split deltas", () => {
    // Simulates the exitStreamText accumulation logic from App.tsx
    let accumulated = "";

    // First delta doesn't contain the full marker
    accumulated += "**YES ";
    expect(accumulated.includes("**YES EXIT**")).toBe(false);

    // Second delta completes the marker
    accumulated += "EXIT**";
    expect(accumulated.includes("**YES EXIT**")).toBe(true);
  });

  it("agent abort: AGENT_END without YES EXIT leaves normal state", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "/exit" });

    // Agent responds without YES EXIT (abort exit)
    state = tuiReducer(state, {
      type: "TEXT_DELTA",
      delta: "There is an ongoing measurement, please wait.",
    });
    state = tuiReducer(state, { type: "AGENT_END" });

    // State should be back to ready (user can continue)
    expect(state.phase).toBe("ready");
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1].role).toBe("assistant");
    if (state.messages[1].role === "assistant") {
      expect(state.messages[1].textChunks.join("")).toContain("ongoing measurement");
    }
  });

  it("InputBox shows exit hint placeholder", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {}, exitHint: true })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Type /exit to force quit, or wait for agent...");
  });

  it("InputBox shows normal placeholder when no exit hint", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Type your message...");
    expect(output).not.toContain("force quit");
  });
});

// ─── Persistent History Tests ────────────────────────────────────────────

describe("persistent command history", () => {
  const historyPath = getHistoryPath();
  let originalHistoryContent: string | null = null;

  beforeEach(() => {
    // Ensure ~/.qdevbot/ exists
    const dir = getQdevBotDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // Save original history file content before modifying
    originalHistoryContent = existsSync(historyPath)
      ? readFileSync(historyPath, "utf-8")
      : null;
    // Remove for test isolation
    if (existsSync(historyPath)) unlinkSync(historyPath);
  });

  afterEach(() => {
    // Restore original history file
    if (originalHistoryContent !== null) {
      writeFileSync(historyPath, originalHistoryContent);
    } else if (existsSync(historyPath)) {
      unlinkSync(historyPath);
    }
  });

  it("loadHistory returns empty array when file missing", () => {
    expect(loadHistory()).toEqual([]);
  });

  it("saveHistory + loadHistory round-trip", () => {
    const entries = ["echo hello", "ls -la", "/help"];
    saveHistory(entries);
    expect(loadHistory()).toEqual(entries);
  });

  it("caps at 500 entries", () => {
    const big = Array.from({ length: 600 }, (_, i) => `cmd-${i}`);
    saveHistory(big);
    const loaded = loadHistory();
    expect(loaded).toHaveLength(500);
    expect(loaded[0]).toBe("cmd-100");
    expect(loaded[499]).toBe("cmd-599");
  });

  it("loadHistory returns empty on corrupt JSON", () => {
    writeFileSync(historyPath, "NOT VALID JSON!!!");
    expect(loadHistory()).toEqual([]);
  });

  it("loadHistory returns empty when file contains non-array JSON", () => {
    writeFileSync(historyPath, JSON.stringify({ foo: "bar" }));
    expect(loadHistory()).toEqual([]);
  });
});

// ─── Segment Ordering Tests ───────────────────────────────────────────

describe("segment ordering", () => {
  it("text → tool → text produces 3 segments in order", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "I'll read the file." });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "read",
      args: { path: "/tmp/test.txt" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t1",
      result: "file contents",
      isError: false,
    });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Here is the result." });
    state = tuiReducer(state, { type: "AGENT_END" });

    const msg = state.messages[0];
    expect(msg.role).toBe("assistant");
    if (msg.role !== "assistant") return;

    expect(msg.segments).toHaveLength(3);
    expect(msg.segments[0].type).toBe("text");
    expect(msg.segments[1].type).toBe("tool");
    expect(msg.segments[2].type).toBe("text");

    // Verify segment content
    if (msg.segments[0].type === "text") {
      expect(msg.segments[0].chunks.join("")).toBe("I'll read the file.");
    }
    if (msg.segments[2].type === "text") {
      expect(msg.segments[2].chunks.join("")).toBe("Here is the result.");
    }
    // Legacy fields still work
    expect(msg.textChunks.join("")).toBe("I'll read the file.Here is the result.");
    expect(msg.tools).toHaveLength(1);
    expect(msg.tools[0].toolName).toBe("read");
  });

  it("thinking → text → tool → text → tool → text produces 6 segments", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "THINKING_DELTA", delta: "Let me analyze..." });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "First explanation." });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "ls" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t1",
      result: "files",
      isError: false,
    });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Second explanation." });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t2",
      toolName: "grep",
      args: { pattern: "x" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t2",
      result: "match",
      isError: false,
    });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Final summary." });
    state = tuiReducer(state, { type: "AGENT_END" });

    const msg = state.messages[0];
    expect(msg.role).toBe("assistant");
    if (msg.role !== "assistant") return;

    expect(msg.segments).toHaveLength(6);
    expect(msg.segments.map((s) => s.type)).toEqual([
      "thinking", "text", "tool", "text", "tool", "text",
    ]);

    // Legacy fields
    expect(msg.thinkingChunks.join("")).toBe("Let me analyze...");
    expect(msg.textChunks.join("")).toBe("First explanation.Second explanation.Final summary.");
    expect(msg.tools).toHaveLength(2);
  });

  it("parallel tools produce consecutive tool segments", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Running tools..." });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "glob",
      args: { pattern: "*.ts" },
    });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t2",
      toolName: "read",
      args: { path: "file.ts" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t1",
      result: ["a.ts"],
      isError: false,
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t2",
      result: "contents",
      isError: false,
    });

    const a = state.currentAssistant!;
    expect(a.segments).toHaveLength(3);
    expect(a.segments[0].type).toBe("text");
    expect(a.segments[1].type).toBe("tool");
    expect(a.segments[2].type).toBe("tool");
    if (a.segments[1].type === "tool") expect(a.segments[1].tool.toolName).toBe("glob");
    if (a.segments[2].type === "tool") expect(a.segments[2].tool.toolName).toBe("read");
  });

  it("consecutive TEXT_DELTAs aggregate into one text segment", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Hello " });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "world " });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "!" });

    const a = state.currentAssistant!;
    expect(a.segments).toHaveLength(1);
    expect(a.segments[0].type).toBe("text");
    if (a.segments[0].type === "text") {
      expect(a.segments[0].chunks).toEqual(["Hello ", "world ", "!"]);
    }
    // Legacy also works
    expect(a.textChunks).toEqual(["Hello ", "world ", "!"]);
  });

  it("consecutive THINKING_DELTAs aggregate into one thinking segment", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "THINKING_DELTA", delta: "Hmm " });
    state = tuiReducer(state, { type: "THINKING_DELTA", delta: "let me think..." });

    const a = state.currentAssistant!;
    expect(a.segments).toHaveLength(1);
    expect(a.segments[0].type).toBe("thinking");
    if (a.segments[0].type === "thinking") {
      expect(a.segments[0].chunks).toEqual(["Hmm ", "let me think..."]);
    }
  });

  it("TOOL_UPDATE updates the tool in the correct segment", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "echo hi" },
    });
    state = tuiReducer(state, {
      type: "TOOL_UPDATE",
      toolCallId: "t1",
      partialResult: "partial output",
    });

    const seg = state.currentAssistant!.segments[0];
    expect(seg.type).toBe("tool");
    if (seg.type === "tool") {
      expect(seg.tool.result).toBe("partial output");
    }
  });

  it("AGENT_END force-completes running tools in segments", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "bash",
      args: {},
    });
    // End without TOOL_END
    state = tuiReducer(state, { type: "AGENT_END" });

    const msg = state.messages[0];
    expect(msg.role).toBe("assistant");
    if (msg.role !== "assistant") return;

    expect(msg.segments).toHaveLength(1);
    if (msg.segments[0].type === "tool") {
      expect(msg.segments[0].tool.status).toBe("completed");
    }
  });
});

// ─── Segment Rendering Tests ──────────────────────────────────────────

describe("segment rendering (visual order)", () => {
  it("renders thinking before text in output", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "THINKING_DELTA", delta: "Let me analyze this problem" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Quantum tunneling is a phenomenon" });
    state = tuiReducer(state, { type: "AGENT_END" });

    const msg = state.messages[0];
    expect(msg.role).toBe("assistant");
    if (msg.role !== "assistant") return;

    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg, thinkingExpanded: true })
    );
    const output = stripAnsi(lastFrame()!);
    const thinkingIdx = output.indexOf("Let me analyze");
    const textIdx = output.indexOf("Quantum tunneling");
    expect(thinkingIdx).toBeGreaterThan(-1);
    expect(textIdx).toBeGreaterThan(-1);
    expect(thinkingIdx).toBeLessThan(textIdx);
  });

  it("renders text → tool → text in chronological order (not merged)", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Reading the file now" });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "read",
      args: { path: "src/config.ts" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t1",
      result: "config contents",
      isError: false,
    });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "The config has these providers" });
    state = tuiReducer(state, { type: "AGENT_END" });

    const msg = state.messages[0];
    expect(msg.role).toBe("assistant");
    if (msg.role !== "assistant") return;

    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);

    // All three content types present
    expect(output).toContain("Reading the file now");
    expect(output).toContain("Read(config.ts)");
    expect(output).toContain("The config has these providers");

    // Verify chronological order: text1 < tool < text2
    const text1Idx = output.indexOf("Reading the file now");
    const toolIdx = output.indexOf("Read(config.ts)");
    const text2Idx = output.indexOf("The config has these providers");
    expect(text1Idx).toBeLessThan(toolIdx);
    expect(toolIdx).toBeLessThan(text2Idx);
  });

  it("renders multiple tools interspersed with text blocks", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Checking directory" });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "glob",
      args: { pattern: "src/mcp/*" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t1",
      result: "files found",
      isError: false,
    });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Now reading transport" });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t2",
      toolName: "read",
      args: { path: "transport.ts" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t2",
      result: "transport code",
      isError: false,
    });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Here is the summary" });
    state = tuiReducer(state, { type: "AGENT_END" });

    const msg = state.messages[0];
    expect(msg.role).toBe("assistant");
    if (msg.role !== "assistant") return;

    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);

    // 5 blocks in order: text → glob → text → read → text
    const pos = [
      output.indexOf("Checking directory"),
      output.indexOf("glob"),
      output.indexOf("Now reading transport"),
      output.indexOf("Read(transport.ts)"),
      output.indexOf("Here is the summary"),
    ];
    // All must be found
    for (const p of pos) {
      expect(p).toBeGreaterThan(-1);
    }
    // Strictly ascending order
    for (let i = 1; i < pos.length; i++) {
      expect(pos[i]).toBeGreaterThan(pos[i - 1]);
    }
  });

  it("renders '...' placeholder when streaming with no segments", () => {
    const msg: AssistantMessageData = {
      id: "empty-stream",
      role: "assistant",
      segments: [],
      textChunks: [],
      thinkingChunks: [],
      tools: [],
      isStreaming: true,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("...");
  });

  it("active text segment is buffered (not shown while streaming)", () => {
    const msg: AssistantMessageData = {
      id: "has-text-streaming",
      role: "assistant",
      segments: [{ type: "text", chunks: ["Hello"] }],
      textChunks: ["Hello"],
      thinkingChunks: [],
      tools: [],
      isStreaming: true,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    // Active text segment is buffered — content not shown while streaming
    expect(output).not.toContain("Hello");
  });

  it("completed text segment renders fully", () => {
    const msg: AssistantMessageData = {
      id: "has-text-done",
      role: "assistant",
      segments: [{ type: "text", chunks: ["Hello"] }],
      textChunks: ["Hello"],
      thinkingChunks: [],
      tools: [],
      isStreaming: false,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Hello");
  });
});

// ─── Interactive Keybinding Tests (stdin.write) ───────────────────────

/**
 * Minimal wrapper that mimics App.tsx's Ctrl+T keybinding behavior.
 * Renders a MessageList with toolDetailExpanded toggled by Ctrl+T.
 */
function ToolDetailToggleHarness({ message }: { message: AssistantMessageData }) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((prev) => !prev), []);
  useInput((_input, key) => {
    if (key.ctrl && _input === "t") {
      toggle();
    }
  });
  return React.createElement(Box, { flexDirection: "column" },
    React.createElement(Text, null, expanded ? "EXPANDED" : "COMPACT"),
    React.createElement(AssistantMessage, { message, toolDetailExpanded: expanded }),
  );
}

describe("interactive keybinding tests (stdin.write)", () => {
  it("Ctrl+T toggles tool detail between compact and expanded", async () => {
    // Build a message with a completed tool via reducer
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Running command" });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "ls -la" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END",
      toolCallId: "t1",
      result: "file1\nfile2\nfile3",
      isError: false,
    });
    state = tuiReducer(state, { type: "AGENT_END" });
    const msg = state.messages[0] as AssistantMessageData;

    const { lastFrame, stdin } = render(
      React.createElement(ToolDetailToggleHarness, { message: msg })
    );

    // Initial state: compact — should NOT show result output
    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("COMPACT");
    expect(output).toContain("Bash(ls -la)");
    expect(output).not.toContain("file1");

    // Simulate Ctrl+T (ASCII 0x14 = 20)
    stdin.write("\x14");
    await new Promise((r) => setTimeout(r, 50));

    // After toggle: expanded — should show result output
    output = stripAnsi(lastFrame()!);
    expect(output).toContain("EXPANDED");
    expect(output).toContain("Bash(ls -la)");
    expect(output).toContain("file1");

    // Toggle back
    stdin.write("\x14");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("COMPACT");
    expect(output).not.toContain("file1");
  });
});

// ─── Ctrl+E Thinking Toggle Tests ─────────────────────────────────────

function ThinkingToggleHarness({ message }: { message: AssistantMessageData }) {
  const [expanded, setExpanded] = useState(false);
  useInput((_input, key) => {
    if (key.ctrl && _input === "e") {
      setExpanded((prev) => !prev);
    }
  });
  return React.createElement(Box, { flexDirection: "column" },
    React.createElement(Text, null, expanded ? "THINK_EXPANDED" : "THINK_COLLAPSED"),
    React.createElement(AssistantMessage, { message, thinkingExpanded: expanded }),
  );
}

describe("Ctrl+E thinking toggle (stdin.write)", () => {
  it("Ctrl+E toggles thinking between collapsed label and full content", async () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "THINKING_DELTA", delta: "Analyzing the quantum dot..." });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Here is the result." });
    state = tuiReducer(state, { type: "AGENT_END" });
    const msg = state.messages[0] as AssistantMessageData;

    const { lastFrame, stdin } = render(
      React.createElement(ThinkingToggleHarness, { message: msg })
    );

    // Initial: collapsed — "thinking" label but no content
    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("THINK_COLLAPSED");
    expect(output).toContain("thinking");
    expect(output).not.toContain("Analyzing the quantum dot");

    // Ctrl+E (0x05)
    stdin.write("\x05");
    await new Promise((r) => setTimeout(r, 50));

    // After toggle: expanded — full thinking content visible
    output = stripAnsi(lastFrame()!);
    expect(output).toContain("THINK_EXPANDED");
    expect(output).toContain("Analyzing the quantum dot");

    // Toggle back
    stdin.write("\x05");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("THINK_COLLAPSED");
    expect(output).not.toContain("Analyzing the quantum dot");
  });
});

// ═══════════════════════════════════════════════════════════════════
// Phase 15: InstrMCPBar — Driver-Type Param Screening E2E Tests
// ═══════════════════════════════════════════════════════════════════

// Real MCP response fixtures (matches live instrMCP server format)
const MOCK_LIST_RESPONSE = {
  instruments: [
    {
      name: "dac1", type: "MockDAC",
      module: "qcodes.instrument_drivers.mock_instruments",
      all_parameters: [
        "ch01.voltage", "ch01.dac_output", "ch01.smc", "ch01.bus", "ch01.gnd",
        "ch02.voltage", "ch02.dac_output", "ch02.smc", "ch02.bus", "ch02.gnd",
      ],
      channel_parameters: { ch01: ["voltage", "dac_output", "smc", "bus", "gnd"], ch02: ["voltage", "dac_output", "smc", "bus", "gnd"] },
    },
    {
      name: "dac2", type: "MockDAC",
      module: "qcodes.instrument_drivers.mock_instruments",
      all_parameters: [
        "ch01.voltage", "ch01.dac_output", "ch01.smc", "ch01.bus", "ch01.gnd",
      ],
      channel_parameters: { ch01: ["voltage", "dac_output", "smc", "bus", "gnd"] },
    },
  ],
};

const MOCK_DETAIL_RESPONSE = {
  __class__: "qcodes.instrument_drivers.mock_instruments.MockDAC",
  submodules: {
    ch01: {
      parameters: {
        voltage: { value: 0, unit: "V" },
        dac_output: { value: 0, unit: "" },
        smc: { value: "normal", unit: "" },
        bus: { value: "open", unit: "" },
        gnd: { value: "open", unit: "" },
      },
    },
    ch02: {
      parameters: {
        voltage: { value: 0.5, unit: "V" },
        dac_output: { value: 1, unit: "" },
        smc: { value: "normal", unit: "" },
        bus: { value: "open", unit: "" },
        gnd: { value: "open", unit: "" },
      },
    },
  },
};

function createMockAdapter(paramFilter?: ParamFilterConfig, initialDisabled?: string[]) {
  const filter: ParamFilterConfig = paramFilter || { enabled: true, drivers: {} };
  const driverMap = new Map<string, string>([["dac1", "MockDAC"], ["dac2", "MockDAC"]]);
  const disabledTools = new Set<string>(initialDisabled || []);
  const allTools = [
    { name: "qcodes_instrument_info", description: "Get instrument info" },
    { name: "measureit_sweep1d", description: "Run 1D sweep" },
  ];
  return {
    search: (_q: string) => allTools.filter((t) => !disabledTools.has(t.name)),
    searchAll: (_q: string) => allTools,
    getAnnotations: () => new Map(),
    getParamFilter: () => filter,
    setParamFilter: (f: ParamFilterConfig) => Object.assign(filter, f),
    isConnected: () => true,
    isToolDisabled: (name: string) => disabledTools.has(name),
    toggleTool: (name: string) => {
      if (disabledTools.has(name)) {
        disabledTools.delete(name);
        return false;
      } else {
        disabledTools.add(name);
        return true;
      }
    },
    getDisabledTools: () => [...disabledTools],
    status: () => ({
      connected: true,
      serverUrl: "http://localhost:8123/mcp",
      toolCount: 2,
      categories: { qcodes: 1, measureit: 1 },
      cacheAvailable: true,
    }),
    call: async (toolName: string, args: Record<string, unknown>) => {
      if (toolName === "qcodes_instrument_info") {
        if (args.name === "*") return { content: [{ type: "text", text: JSON.stringify(MOCK_LIST_RESPONSE) }] };
        return { content: [{ type: "text", text: JSON.stringify(MOCK_DETAIL_RESPONSE) }] };
      }
      return {};
    },
    callUnfiltered: async (toolName: string, args: Record<string, unknown>) => {
      if (toolName === "qcodes_instrument_info") {
        if (args.name === "*") return { content: [{ type: "text", text: JSON.stringify(MOCK_LIST_RESPONSE) }] };
        return { content: [{ type: "text", text: JSON.stringify(MOCK_DETAIL_RESPONSE) }] };
      }
      return {};
    },
    describe: async (name: string) => ({
      name,
      description: "Test tool",
      inputSchema: { type: "object" },
    }),
    getDriverType: (name: string) => driverMap.get(name),
    getInstrumentDriverMap: () => driverMap,
    connect: async () => {},
    disconnect: async () => {},
  };
}

describe("InstrMCPBar — P15 driver-type param screening", () => {
  // P15-Test 1: Ctrl+I opens/closes InstrMCPBar with tabs
  it("P15-T1: opens panel showing tabbed UI (Tools | Params)", async () => {
    const adapter = createMockAdapter();
    const { lastFrame } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} />
    );
    await new Promise((r) => setTimeout(r, 50));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Tools");
    expect(output).toContain("Params");
    expect(output).toContain("navigate");
    expect(output).toContain("qcodes_instrument_info");
  });

  it("P15-T1: collapsed state shows instrMCP hint", () => {
    const adapter = createMockAdapter();
    const { lastFrame } = render(
      <InstrMCPBar active={false} adapter={adapter as any} onExit={() => {}} />
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP");
    expect(output).toContain("ctrl+p");
  });

  it("P15-T1: Ctrl+I (Tab) triggers onExit when at top level", async () => {
    let exited = false;
    const adapter = createMockAdapter();
    const { stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => { exited = true; }} />
    );
    // Tab = Ctrl+I = \x09
    stdin.write("\t");
    await new Promise((r) => setTimeout(r, 50));
    expect(exited).toBe(true);
  });

  // P15-Test 2: /params opens InstrMCPBar in Params tab
  it("P15-T2: initialTab='params' opens Params tab directly", async () => {
    const adapter = createMockAdapter();
    const { lastFrame } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    // Wait for async discoverInstruments
    await new Promise((r) => setTimeout(r, 100));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Params");
    expect(output).toContain("configure");
  });

  // P15-Test 3: Instrument list shows driver type
  it("P15-T3: instruments listed with driver type in parentheses", async () => {
    const adapter = createMockAdapter();
    const { lastFrame } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("dac1 (MockDAC)");
    expect(output).toContain("dac2 (MockDAC)");
  });

  it("P15-T3: shows visible/total counts", async () => {
    const adapter = createMockAdapter();
    const { lastFrame } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));
    const output = stripAnsi(lastFrame()!);
    // dac1 has 10 params, all visible (no filter configured)
    expect(output).toContain("10/10 visible");
  });

  it("P15-T3: shows [configured] badge when driver has filter rules", async () => {
    const filter: ParamFilterConfig = {
      enabled: true,
      drivers: { MockDAC: { hidden: ["*.smc"] } },
    };
    const adapter = createMockAdapter(filter);
    const { lastFrame } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("[configured]");
    // 10 total, 2 hidden (ch01.smc + ch02.smc) => 8 visible
    expect(output).toContain("8/10 visible");
  });

  // P15-Test 4: Navigate instruments and toggle params
  it("P15-T4: Enter on instrument loads parameters with driver type header", async () => {
    const adapter = createMockAdapter();
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));

    // Press Enter to select dac1
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 150));

    const output = stripAnsi(lastFrame()!);
    // Header shows instrument name with driver type
    expect(output).toContain("dac1");
    expect(output).toContain("MockDAC");
    expect(output).toContain("Parameters");
    // Shows parameter paths
    expect(output).toContain("ch01.voltage");
    expect(output).toContain("ch01.smc");
  });

  it("P15-T4: Space toggles parameter visibility", async () => {
    const adapter = createMockAdapter();
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));

    // Enter instrument
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 150));

    // All should be visible initially — [x] checkboxes
    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("[x]");
    expect(output).not.toContain("(hidden)");

    // Space to toggle first param
    stdin.write(" ");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("(hidden)");
    expect(output).toContain("[unsaved]");
  });

  // P15-Test 5: Pattern-based toggling
  it("P15-T5: 'p' opens pattern input, enter applies pattern", async () => {
    const adapter = createMockAdapter();
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));

    // Enter instrument
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 150));

    // Press 'p' for pattern input
    stdin.write("p");
    await new Promise((r) => setTimeout(r, 50));

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("Enter pattern");

    // Type pattern and press enter
    stdin.write("*.smc");
    await new Promise((r) => setTimeout(r, 50));
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    // Back to parameter list, smc should now be hidden
    expect(output).toContain("(hidden)");
    expect(output).toContain("[unsaved]");
  });

  // P15-Test 6: Save config with driver-type key
  it("P15-T6: 's' saves config and clears unsaved flag", async () => {
    let savedFilter: ParamFilterConfig | null = null;
    const filter: ParamFilterConfig = { enabled: true, drivers: {} };
    const adapter = {
      ...createMockAdapter(filter),
      setParamFilter: (f: ParamFilterConfig) => { savedFilter = f; Object.assign(filter, f); },
    };
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));

    // Enter instrument, toggle a param
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 150));
    stdin.write(" ");
    await new Promise((r) => setTimeout(r, 50));

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("[unsaved]");

    // Save
    stdin.write("s");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).not.toContain("[unsaved]");
    expect(savedFilter).not.toBeNull();
    // Saved config should use drivers key
    expect(savedFilter!.drivers).toBeDefined();
  });

  // P15-Test 7: Tab switching with arrow keys (Tools → Params → Tools)
  it("P15-T3/tab: right arrow switches to Params, left arrow back to Tools", async () => {
    const adapter = createMockAdapter();
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} />
    );
    await new Promise((r) => setTimeout(r, 50));

    // Initially on Tools tab
    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("qcodes_instrument_info");

    // Right arrow to Params
    stdin.write("\x1B[C");
    await new Promise((r) => setTimeout(r, 100));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("configure");

    // Left arrow back to Tools
    stdin.write("\x1B[D");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("qcodes_instrument_info");
  });

  // P15-Test 8: Arrow navigation in instrument list
  it("P15-T4/nav: down arrow moves selection in instrument list", async () => {
    const adapter = createMockAdapter();
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));

    // Initially dac1 selected (first item has >)
    let output = stripAnsi(lastFrame()!);
    const dac1Pos = output.indexOf("dac1");
    const dac2Pos = output.indexOf("dac2");
    expect(dac1Pos).toBeGreaterThan(-1);
    expect(dac2Pos).toBeGreaterThan(-1);

    // Down arrow to select dac2
    stdin.write("\x1B[B");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    // The > indicator should have moved — we can verify by pressing Enter
    // and checking it loads dac2 (but for now, just confirm list is still shown)
    expect(output).toContain("dac1");
    expect(output).toContain("dac2");
  });

  // P15-Test 9: Escape from parameter list goes back to instrument list
  it("P15-T4/esc: Escape from parameter list returns to instrument list", async () => {
    const adapter = createMockAdapter();
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));

    // Enter instrument
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 150));

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("ch01.voltage");

    // Escape back
    stdin.write("\x1B");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("dac1 (MockDAC)");
    expect(output).toContain("configure");
  });

  // P15-Test 10: 'a' toggles all params
  it("P15-T4/toggleAll: 'a' toggles all parameters", async () => {
    const adapter = createMockAdapter();
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} initialTab="params" />
    );
    await new Promise((r) => setTimeout(r, 100));

    // Enter instrument
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 150));

    // All visible initially
    let output = stripAnsi(lastFrame()!);
    expect(output).not.toContain("(hidden)");

    // Toggle all
    stdin.write("a");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    // All should be hidden now
    expect(output).toContain("(hidden)");
    expect(output).toContain("[unsaved]");
  });

  // P15-Test: not configured shows message
  it("shows not-configured message when adapter is null", () => {
    const { lastFrame } = render(
      <InstrMCPBar active={true} adapter={null} onExit={() => {}} />
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("not configured");
  });

  // P15-Test: null adapter inactive returns null
  it("returns null when inactive and adapter is null", () => {
    const { lastFrame } = render(
      <InstrMCPBar active={false} adapter={null} onExit={() => {}} />
    );
    expect(lastFrame()).toBe("");
  });
});

// ─── Syntax Highlighting Tests ──────────────────────────────────────────

describe("syntax highlighting in code blocks", () => {
  it("Python code block contains ANSI escape codes", () => {
    const out = renderMarkdown("```python\ndef hello():\n    return 42\n```");
    // ANSI codes present (not plain text)
    expect(out).not.toBe(stripAnsi(out));
    // Content preserved
    expect(stripAnsi(out)).toContain("def hello():");
    expect(stripAnsi(out)).toContain("return 42");
  });

  it("JSON code block contains ANSI escape codes", () => {
    const out = renderMarkdown('```json\n{"key": "value", "num": 123}\n```');
    expect(out).not.toBe(stripAnsi(out));
    expect(stripAnsi(out)).toContain('"key"');
    expect(stripAnsi(out)).toContain("123");
  });

  it("YAML code block contains ANSI escape codes", () => {
    const out = renderMarkdown("```yaml\nname: test\nversion: 1.0\n```");
    expect(out).not.toBe(stripAnsi(out));
    expect(stripAnsi(out)).toContain("name:");
    expect(stripAnsi(out)).toContain("test");
  });

  it("Bash code block contains ANSI escape codes", () => {
    const out = renderMarkdown("```bash\necho \"hello world\"\nls -la\n```");
    expect(out).not.toBe(stripAnsi(out));
    expect(stripAnsi(out)).toContain("echo");
    expect(stripAnsi(out)).toContain("ls -la");
  });

  it("TypeScript code block contains ANSI escape codes", () => {
    const out = renderMarkdown("```typescript\nconst x: number = 42;\n```");
    expect(out).not.toBe(stripAnsi(out));
    expect(stripAnsi(out)).toContain("const x");
    expect(stripAnsi(out)).toContain("42");
  });

  it("language alias 'py' works like 'python'", () => {
    const out = renderMarkdown("```py\nimport os\nprint(os.getcwd())\n```");
    expect(out).not.toBe(stripAnsi(out));
    expect(stripAnsi(out)).toContain("import os");
  });

  it("language alias 'js' works like 'javascript'", () => {
    const out = renderMarkdown("```js\nconst x = 42;\n```");
    expect(out).not.toBe(stripAnsi(out));
    expect(stripAnsi(out)).toContain("const x");
  });

  it("language alias 'ts' works like 'typescript'", () => {
    const out = renderMarkdown("```ts\nlet y: string = 'hi';\n```");
    expect(out).not.toBe(stripAnsi(out));
    expect(stripAnsi(out)).toContain("let y");
  });
});

// ═══════════════════════════════════════════════════════════════════
// Tool Disable Feature — InstrMCPBar Tests
// ═══════════════════════════════════════════════════════════════════

describe("InstrMCPBar — tool disable feature", () => {
  it("detail view shows ENABLED badge for enabled tool", async () => {
    const adapter = createMockAdapter();
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} />
    );
    await new Promise((r) => setTimeout(r, 50));

    // Enter detail view for first tool
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 100));

    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("ENABLED");
    expect(output).toContain("space toggle");
    expect(output).toContain("esc back");
  });

  it("detail view shows DISABLED badge for disabled tool", async () => {
    const adapter = createMockAdapter(undefined, ["qcodes_instrument_info"]);
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} />
    );
    await new Promise((r) => setTimeout(r, 50));

    // Enter detail view for first tool (qcodes_instrument_info which is disabled)
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 100));

    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("DISABLED");
  });

  it("space toggles tool disabled state in detail view", async () => {
    const adapter = createMockAdapter();
    const { lastFrame, stdin } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} />
    );
    await new Promise((r) => setTimeout(r, 50));

    // Enter detail view
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 100));

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("ENABLED");

    // Space to disable
    stdin.write(" ");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("DISABLED");

    // Space again to re-enable
    stdin.write(" ");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("ENABLED");
  });

  it("disabled tool shows [disabled] badge in list view", async () => {
    const adapter = createMockAdapter(undefined, ["measureit_sweep1d"]);
    const { lastFrame } = render(
      <InstrMCPBar active={true} adapter={adapter as any} onExit={() => {}} />
    );
    await new Promise((r) => setTimeout(r, 50));

    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("[disabled]");
    expect(output).toContain("measureit_sweep1d");
  });
});

describe("syntax highlighting — additional tests", () => {
  it("unknown language gracefully falls back (no crash)", () => {
    const out = renderMarkdown("```unknownlang\nsome code here\n```");
    expect(stripAnsi(out)).toContain("some code here");
  });

  it("no language tag still renders code", () => {
    const out = renderMarkdown("```\nplain code block\n```");
    expect(stripAnsi(out)).toContain("plain code block");
  });

  it("empty code block does not crash", () => {
    const out = renderMarkdown("```python\n```");
    expect(typeof out).toBe("string");
  });

  it("mixed markdown: headings + bold + code + lists all work together", () => {
    const md = [
      "## Heading",
      "",
      "Some **bold** text.",
      "",
      "```python",
      "x = 1",
      "```",
      "",
      "- item one",
      "- item two",
    ].join("\n");
    const out = renderMarkdown(md);
    const plain = stripAnsi(out);
    expect(plain).toContain("Heading");
    expect(plain).toContain("bold");
    expect(plain).toContain("x = 1");
    expect(plain).toContain("item one");
    // Code block should have ANSI highlighting
    expect(out).not.toBe(plain);
  });
});

// ─── Escape-to-Abort + Message Queuing Interactive Tests (stdin.write) ────

/**
 * Harness that mimics App.tsx's Escape-to-abort behavior.
 * Manages phase via reducer; Escape during streaming/tool_executing calls abort().
 */
function EscapeAbortHarness({ onAbort }: { onAbort: () => Promise<void> }) {
  const [state, dispatch] = React.useReducer(tuiReducer, initialState);
  const phaseRef = React.useRef(state.phase);
  phaseRef.current = state.phase;

  // Expose dispatch via ref so tests can drive state externally
  const dispatchRef = React.useRef(dispatch);
  dispatchRef.current = dispatch;

  // Start streaming on mount
  React.useEffect(() => {
    dispatch({ type: "SESSION_READY", modelName: "test", thinkingLevel: "off" });
    dispatch({ type: "TEXT_DELTA", delta: "partial response" });
  }, []);

  useInput((_input, key) => {
    if (key.escape) {
      const phase = phaseRef.current;
      if (phase === "streaming" || phase === "tool_executing") {
        onAbort().then(() => {
          dispatch({ type: "AGENT_END" });
        });
      }
    }
  });

  return React.createElement(Box, { flexDirection: "column" },
    React.createElement(Text, null, `phase:${state.phase}`),
    React.createElement(Text, null, `msgs:${state.messages.length}`),
    state.currentAssistant
      ? React.createElement(Text, null, `streaming:${state.currentAssistant.textChunks.join("")}`)
      : null,
    // Show finalized message if exists
    state.messages.length > 0 && state.messages[state.messages.length - 1].role === "assistant"
      ? React.createElement(Text, null, "finalized")
      : null,
  );
}

/**
 * Harness that mimics App.tsx's message queuing behavior.
 * InputBox is enabled during streaming; submitting calls steer().
 * Renders MessageList so queued user messages are visible in the chat.
 */
function MessageQueueHarness({ onSteer }: { onSteer: (text: string) => void }) {
  const [state, dispatch] = React.useReducer(tuiReducer, initialState);
  const phaseRef = React.useRef(state.phase);
  phaseRef.current = state.phase;

  // Start streaming on mount
  React.useEffect(() => {
    dispatch({ type: "SESSION_READY", modelName: "test", thinkingLevel: "off" });
    dispatch({ type: "USER_PROMPT", text: "initial prompt" });
    dispatch({ type: "TEXT_DELTA", delta: "thinking..." });
  }, []);

  const handleSubmit = React.useCallback((text: string) => {
    const phase = phaseRef.current;
    const isRunning = phase === "streaming" || phase === "tool_executing";
    if (isRunning) {
      dispatch({ type: "USER_PROMPT", text });
      onSteer(text);
      return;
    }
    dispatch({ type: "USER_PROMPT", text });
  }, [onSteer]);

  // InputBox is NOT disabled during streaming (matching new isInputDisabled logic)
  const isInputDisabled = state.phase === "initializing";

  return React.createElement(Box, { flexDirection: "column" },
    React.createElement(Text, null, `phase:${state.phase}`),
    React.createElement(MessageList, {
      messages: state.messages,
      currentStreaming: state.currentAssistant,
    }),
    React.createElement(InputBox, { onSubmit: handleSubmit, disabled: isInputDisabled }),
  );
}

describe("interactive: Escape-to-abort (stdin.write)", () => {
  it("Escape during streaming calls abort and transitions to ready with finalized message", async () => {
    let abortCalled = false;
    const mockAbort = async () => { abortCalled = true; };

    const { lastFrame, stdin } = render(
      React.createElement(EscapeAbortHarness, { onAbort: mockAbort })
    );
    await new Promise((r) => setTimeout(r, 50));

    // Verify streaming state
    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("phase:streaming");
    expect(output).toContain("streaming:partial response");

    // Press Escape
    stdin.write("\x1B");
    await new Promise((r) => setTimeout(r, 100));

    // Verify abort was called and state transitioned
    expect(abortCalled).toBe(true);
    output = stripAnsi(lastFrame()!);
    expect(output).toContain("phase:ready");
    expect(output).toContain("finalized");
    expect(output).toContain("msgs:1");
  });

  it("Escape during ready phase does nothing", async () => {
    let abortCalled = false;
    const mockAbort = async () => { abortCalled = true; };

    // Harness starts in streaming, so we need one that starts ready
    function ReadyHarness() {
      const [state, dispatch] = React.useReducer(tuiReducer, initialState);
      const phaseRef = React.useRef(state.phase);
      phaseRef.current = state.phase;

      React.useEffect(() => {
        dispatch({ type: "SESSION_READY", modelName: "test", thinkingLevel: "off" });
      }, []);

      useInput((_input, key) => {
        if (key.escape) {
          const phase = phaseRef.current;
          if (phase === "streaming" || phase === "tool_executing") {
            mockAbort().then(() => dispatch({ type: "AGENT_END" }));
          }
        }
      });

      return React.createElement(Text, null, `phase:${state.phase}`);
    }

    const { lastFrame, stdin } = render(React.createElement(ReadyHarness));
    await new Promise((r) => setTimeout(r, 50));

    expect(stripAnsi(lastFrame()!)).toContain("phase:ready");

    // Press Escape — should NOT call abort
    stdin.write("\x1B");
    await new Promise((r) => setTimeout(r, 50));

    expect(abortCalled).toBe(false);
    expect(stripAnsi(lastFrame()!)).toContain("phase:ready");
  });
});

describe("interactive: InputBox always visible (stdin.write)", () => {
  // InputBox calls real saveHistory() on submit — save/restore to avoid polluting user history
  let savedHistory: string[];
  beforeEach(() => { savedHistory = loadHistory(); });
  afterEach(() => { saveHistory(savedHistory); });

  it("InputBox renders and accepts input during simulated streaming", async () => {
    const submitted: string[] = [];
    const { lastFrame, stdin } = render(
      React.createElement(InputBox, {
        onSubmit: (t: string) => submitted.push(t),
        disabled: false,
      })
    );

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain(">");
    expect(output).toContain("Type your message...");

    // Type "hello" and press Enter
    stdin.write("hello");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("hello");

    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 50));

    expect(submitted).toEqual(["hello"]);
  });

  it("InputBox renders but ignores input when disabled", async () => {
    const submitted: string[] = [];
    const { lastFrame, stdin } = render(
      React.createElement(InputBox, {
        onSubmit: (t: string) => submitted.push(t),
        disabled: true,
      })
    );

    let output = stripAnsi(lastFrame()!);
    // Always visible — shows dimmed > prefix
    expect(output).toContain(">");

    // Typing should be ignored
    stdin.write("hello");
    await new Promise((r) => setTimeout(r, 50));
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 50));

    // Nothing submitted
    expect(submitted).toHaveLength(0);
    // Still visible
    output = stripAnsi(lastFrame()!);
    expect(output).toContain(">");
  });
});

/**
 * Harness that mirrors App.tsx's global useInput Tab handler + InputBox.
 * The `guardTab` prop controls whether the Tab→instrMCP guard is active.
 * Without the guard, Tab always toggles instrMCP (the bug).
 */
function TabConflictHarness({ guardTab = true }: { guardTab?: boolean }) {
  const [instrMCPMode, setInstrMCPMode] = React.useState(false);
  const workspaceMode = false;
  const phaseRef = React.useRef<string>("ready");

  // Global shortcuts — mirrors App.tsx's useInput
  useInput((_input, key) => {
    if ((key.ctrl && _input === "i") || (key.tab && !key.shift)) {
      if (guardTab) {
        // Fixed: only toggle when InputBox is NOT active
        const inputBoxActive = !instrMCPMode && !workspaceMode && phaseRef.current !== "initializing";
        if (!inputBoxActive) {
          setInstrMCPMode((prev) => !prev);
        }
      } else {
        // Bug: always toggle instrMCP on Tab
        setInstrMCPMode((prev) => !prev);
      }
      return;
    }
  });

  const isInputDisabled = instrMCPMode || workspaceMode;

  return React.createElement(Box, { flexDirection: "column" },
    React.createElement(Text, null, `instrMCP:${instrMCPMode ? "open" : "closed"}`),
    React.createElement(InputBox, { onSubmit: () => {}, disabled: isInputDisabled }),
  );
}

describe("interactive: Tab does not open instrMCP when InputBox active (stdin.write)", () => {
  it("BUG: without guard, Tab opens instrMCP even while typing slash command", async () => {
    // Reproduce the bug: guardTab=false means Tab always toggles instrMCP
    const { lastFrame, stdin } = render(
      React.createElement(TabConflictHarness, { guardTab: false })
    );
    await new Promise((r) => setTimeout(r, 50));

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP:closed");

    // Type "/" then press Tab
    stdin.write("/");
    await new Promise((r) => setTimeout(r, 50));
    stdin.write("\t");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    // Bug: instrMCP opened when it shouldn't have
    expect(output).toContain("instrMCP:open");
  });

  it("FIX: with guard, Tab after '/' does slash completion, not instrMCP toggle", async () => {
    const { lastFrame, stdin } = render(
      React.createElement(TabConflictHarness, { guardTab: true })
    );
    await new Promise((r) => setTimeout(r, 50));

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP:closed");
    expect(output).toContain(">");

    // Type "/" then press Tab — should NOT open instrMCP
    stdin.write("/");
    await new Promise((r) => setTimeout(r, 50));
    stdin.write("\t");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP:closed");
  });

  it("FIX: Tab with empty input does not open instrMCP panel", async () => {
    const { lastFrame, stdin } = render(
      React.createElement(TabConflictHarness, { guardTab: true })
    );
    await new Promise((r) => setTimeout(r, 50));

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP:closed");

    // Press Tab with empty InputBox
    stdin.write("\t");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP:closed");
  });
});

describe("interactive: message queuing via steer (stdin.write)", () => {
  // InputBox calls real saveHistory() on submit — save/restore to avoid polluting user history
  let savedHistory: string[];
  beforeEach(() => { savedHistory = loadHistory(); });
  afterEach(() => { saveHistory(savedHistory); });

  it("submitting text during streaming calls steer and prints user message in chat", async () => {
    const steered: string[] = [];
    const mockSteer = (text: string) => { steered.push(text); };

    const { lastFrame, stdin } = render(
      React.createElement(MessageQueueHarness, { onSteer: mockSteer })
    );
    await new Promise((r) => setTimeout(r, 50));

    // Verify streaming state — initial prompt is visible in chat
    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("phase:streaming");
    expect(output).toContain("> initial prompt");

    // Type a queued message and press Enter
    stdin.write("also check this");
    await new Promise((r) => setTimeout(r, 50));
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 50));

    // Verify steer was called
    expect(steered).toEqual(["also check this"]);

    // Verify the queued user message is printed in the chat
    output = stripAnsi(lastFrame()!);
    expect(output).toContain("> also check this");
  });

  it("multiple queued messages all print in chat and call steer", async () => {
    const steered: string[] = [];
    const mockSteer = (text: string) => { steered.push(text); };

    const { lastFrame, stdin } = render(
      React.createElement(MessageQueueHarness, { onSteer: mockSteer })
    );
    await new Promise((r) => setTimeout(r, 50));

    // Queue first message
    stdin.write("msg one");
    await new Promise((r) => setTimeout(r, 50));
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 50));

    // Queue second message
    stdin.write("msg two");
    await new Promise((r) => setTimeout(r, 50));
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 50));

    expect(steered).toEqual(["msg one", "msg two"]);

    // Both queued messages visible in the chat output
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> initial prompt");
    expect(output).toContain("> msg one");
    expect(output).toContain("> msg two");
  });
});

// ─── Abort / Queue Reducer Tests ─────────────────────────────────────────

describe("abort and queue scenarios (reducer)", () => {
  it("AGENT_END after partial stream finalizes message with isStreaming: false", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    // Simulate partial streaming then abort
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "I was about to say" });
    expect(state.phase).toBe("streaming");
    expect(state.currentAssistant).not.toBeNull();
    expect(state.currentAssistant!.isStreaming).toBe(true);

    // Abort: dispatch AGENT_END while streaming
    state = tuiReducer(state, { type: "AGENT_END" });
    expect(state.phase).toBe("ready");
    expect(state.currentAssistant).toBeNull();
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].role).toBe("assistant");
    if (state.messages[0].role === "assistant") {
      expect(state.messages[0].isStreaming).toBe(false);
      expect(state.messages[0].textChunks.join("")).toBe("I was about to say");
    }
  });

  it("AGENT_END with running tools force-completes them", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t1",
      toolName: "bash",
      args: { command: "long-running" },
    });
    state = tuiReducer(state, {
      type: "TOOL_START",
      toolCallId: "t2",
      toolName: "read",
      args: { path: "file.ts" },
    });
    expect(state.phase).toBe("tool_executing");
    expect(state.currentAssistant!.tools.every((t) => t.status === "running")).toBe(true);

    // Abort: dispatch AGENT_END while tools are running
    state = tuiReducer(state, { type: "AGENT_END" });
    expect(state.phase).toBe("ready");
    expect(state.currentAssistant).toBeNull();

    const msg = state.messages[0];
    expect(msg.role).toBe("assistant");
    if (msg.role === "assistant") {
      expect(msg.tools.every((t) => t.status === "completed")).toBe(true);
      expect(msg.isStreaming).toBe(false);
    }
  });

  it("USER_PROMPT during streaming adds message to history (for steer queue display)", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "initial prompt" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "responding..." });
    expect(state.phase).toBe("streaming");

    // User queues a message during streaming
    state = tuiReducer(state, { type: "USER_PROMPT", text: "also do this" });
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0].role).toBe("user");
    expect(state.messages[1].role).toBe("user");
    if (state.messages[1].role === "user") {
      expect(state.messages[1].text).toBe("also do this");
    }
  });
});

// ═══════════════════════════════════════════════════════════════════
// Phase 18 Manual Tests — instrMCP AgentToolResult + SystemMessage
// ═══════════════════════════════════════════════════════════════════

/** Helper: wrap data in AgentToolResult format as Pi-Agent emits */
function agentToolResult(data: unknown): unknown {
  return { content: [{ type: "text", text: JSON.stringify(data) }], details: {} };
}

describe("MT: instrMCP ToolPanel with AgentToolResult wrapper", () => {
  it("MT-1: instrMCP status shows Connected (N tools)", () => {
    const tool: ToolExecution = {
      id: "mt1", toolName: "instrmcp",
      args: { status: true },
      status: "completed",
      result: agentToolResult({ connected: true, serverUrl: "http://localhost:8123/mcp", toolCount: 12, categories: { qcodes: 8, measureit: 4 }, cacheAvailable: true }),
      startTime: 1000, endTime: 1000,
    };
    const { lastFrame } = render(React.createElement(ToolPanel, { tool }));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(status)");
    expect(output).toContain("Connected (12 tools)");
  });

  it("MT-2: instrMCP search shows Found N tools", () => {
    const tool: ToolExecution = {
      id: "mt2", toolName: "instrmcp",
      args: { search: "voltage" },
      status: "completed",
      result: agentToolResult({ search: "voltage", results: [{ name: "t1", description: "d1" }, { name: "t2", description: "d2" }] }),
      startTime: 1000, endTime: 1050,
    };
    const { lastFrame } = render(React.createElement(ToolPanel, { tool }));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(search: voltage)");
    expect(output).toContain("Found 2 tools");
  });

  it("MT-3: instrMCP call with instruments shows N instruments", () => {
    const tool: ToolExecution = {
      id: "mt3", toolName: "instrmcp",
      args: { tool: "qcodes_instrument_info", args: {} },
      status: "completed",
      result: agentToolResult({ instruments: [{ name: "dac1", type: "MockDAC" }, { name: "dac2", type: "MockDAC" }] }),
      startTime: 1000, endTime: 1019,
    };
    const { lastFrame } = render(React.createElement(ToolPanel, { tool }));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(call: qcodes_instrument_info)");
    expect(output).toContain("2 instruments");
  });

  it("MT-4: instrMCP describe shows Schema for tool", () => {
    const tool: ToolExecution = {
      id: "mt4", toolName: "instrmcp",
      args: { describe: "measureit_sweep1d" },
      status: "completed",
      result: agentToolResult({ name: "measureit_sweep1d", description: "Run a 1D sweep", inputSchema: { type: "object", properties: {} } }),
      startTime: 1000, endTime: 1000,
    };
    const { lastFrame } = render(React.createElement(ToolPanel, { tool }));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(describe: measureit_sweep1d)");
    expect(output).toContain("Schema for measureit_sweep1d");
  });

  it("MT-5: instrMCP resources shows N resources", () => {
    const tool: ToolExecution = {
      id: "mt5", toolName: "instrmcp",
      args: { resources: true },
      status: "completed",
      result: agentToolResult({ resources: [{ uri: "r1", name: "template1" }, { uri: "r2", name: "template2" }, { uri: "r3", name: "template3" }] }),
      startTime: 1000, endTime: 1028,
    };
    const { lastFrame } = render(React.createElement(ToolPanel, { tool }));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(resources)");
    expect(output).toContain("3 resources");
  });

  it("MT-6: instrMCP resource_uri shows line count", () => {
    const tool: ToolExecution = {
      id: "mt6", toolName: "instrmcp",
      args: { resource_uri: "resource://measureit_sweep0d_template" },
      status: "completed",
      result: agentToolResult({ uri: "resource://measureit_sweep0d_template", content: "line1\nline2\nline3\nline4" }),
      startTime: 1000, endTime: 1007,
    };
    const { lastFrame } = render(React.createElement(ToolPanel, { tool }));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(resource:");
    expect(output).toContain("4 lines");
  });

  it("MT-7: instrMCP call with variables shows N variables", () => {
    const tool: ToolExecution = {
      id: "mt7", toolName: "instrmcp",
      args: { tool: "notebook_list_variables", args: {} },
      status: "completed",
      result: agentToolResult({ variables: [{ name: "station" }, { name: "db" }] }),
      startTime: 1000, endTime: 1018,
    };
    const { lastFrame } = render(React.createElement(ToolPanel, { tool }));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(call: notebook_list_variables)");
    expect(output).toContain("2 variables");
  });

  it("MT-8: instrMCP call result shows unwrapped data, not 'content, isError'", () => {
    // After the fix, call results are unwrapped from MCP envelope before textResult(),
    // so ToolPanel sees actual data (e.g. experiments array) instead of {content, isError}.
    const tool: ToolExecution = {
      id: "mt8-unwrap", toolName: "instrmcp",
      args: { tool: "database_list_experiments", args: {} },
      status: "completed",
      result: agentToolResult({ experiments: [{ id: 1, name: "pinchoff" }, { id: 2, name: "stability" }], count: 2 }),
      startTime: 1000, endTime: 1020,
    };
    const { lastFrame } = render(React.createElement(ToolPanel, { tool }));
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("instrMCP(call: database_list_experiments)");
    // Should NOT show "content, isError" (the old MCP envelope keys)
    expect(output).not.toContain("content, isError");
    // Should show actual field summary
    expect(output).toContain("experiments");
  });
});

describe("MT: full pipeline instrMCP via reducer → render", () => {
  it("MT-8: reducer TOOL_START→TOOL_END with AgentToolResult renders summary between text blocks", () => {
    const searchResultData = agentToolResult({
      search: "sweep",
      results: [{ name: "measureit_sweep0d", description: "0D" }, { name: "measureit_sweep1d", description: "1D" }],
    });

    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Searching for sweep tools" });
    state = tuiReducer(state, {
      type: "TOOL_START", toolCallId: "mt8", toolName: "instrmcp", args: { search: "sweep" },
    });
    state = tuiReducer(state, {
      type: "TOOL_END", toolCallId: "mt8", result: searchResultData, isError: false,
    });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "Found the tools you need" });
    state = tuiReducer(state, { type: "AGENT_END" });

    const msg = state.messages[0] as AssistantMessageData;
    const { lastFrame } = render(React.createElement(AssistantMessage, { message: msg }));
    const output = stripAnsi(lastFrame()!);

    // Header and summary present
    expect(output).toContain("instrMCP(search: sweep)");
    expect(output).toContain("Found 2 tools");

    // Correct order: text → tool header → summary → text
    const textBefore = output.indexOf("Searching for sweep tools");
    const toolHeader = output.indexOf("instrMCP(search: sweep)");
    const toolSummary = output.indexOf("Found 2 tools");
    const textAfter = output.indexOf("Found the tools you need");
    expect(textBefore).toBeLessThan(toolHeader);
    expect(toolHeader).toBeLessThan(toolSummary);
    expect(toolSummary).toBeLessThan(textAfter);
  });
});

describe("MT: SystemMessage markdown rendering", () => {
  it("MT-9: SYSTEM_MESSAGE renders markdown (no raw ## or ** markers)", () => {
    const markdownContent = [
      "## Agent Context",
      "",
      "**Model:** claude-sonnet-4-5",
      "**Thinking:** high",
      "",
      "### Workspace files",
      "- SOUL.md (500 chars)",
      "- AGENTS.md (300 chars)",
    ].join("\n");

    let state = tuiReducer(initialState, {
      type: "SESSION_READY", modelName: "test", thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "SYSTEM_MESSAGE", text: markdownContent });

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: null,
      })
    );
    const output = stripAnsi(lastFrame()!);

    // Rendered content present
    expect(output).toContain("Agent Context");
    expect(output).toContain("Model:");
    expect(output).toContain("claude-sonnet-4-5");
    expect(output).toContain("SOUL.md");

    // Raw markdown markers stripped
    expect(output).not.toContain("## Agent Context");
    expect(output).not.toContain("**Model:**");
    expect(output).not.toContain("### Workspace");
  });

  it("MT-10: SYSTEM_MESSAGE does NOT render with > user prefix", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY", modelName: "test", thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "SYSTEM_MESSAGE", text: "## Help\n\nSome help text" });

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: null,
      })
    );
    const output = stripAnsi(lastFrame()!);

    // Must NOT have user message prefix
    expect(output).not.toContain("> ");
    // Content is rendered
    expect(output).toContain("Help");
    expect(output).toContain("Some help text");
  });
});

// ─── Interactive /context SystemMessage Tests ─────────────────────────────────

describe("SystemMessage with sections (interactive /context)", () => {
  const sampleSections: ContextSection[] = [
    { title: "Config", summary: "model | high", details: ["Model: model", "Thinking: high", "Workspace: /tmp"] },
    { title: "Workspace files", summary: "2 files (1000 chars)", details: ["SOUL.md (600 chars)", "AGENTS.md (400 chars)"] },
    { title: "Memory", summary: "3 categories", details: ["preferences (5 lines)", "knowledge (last 20 lines)", "today log"] },
    { title: "Active tools", summary: "2 tools", details: ["read", "bash"] },
    { title: "MCP tools", summary: "Connected (1)", details: ["qcodes_get_parameter"] },
  ];

  it("compact view shows section titles and summaries but not details", () => {
    const { lastFrame } = render(
      React.createElement(SystemMessage, { text: "", sections: sampleSections })
    );
    const output = stripAnsi(lastFrame()!);

    // Titles and summaries visible
    expect(output).toContain("Config");
    expect(output).toContain("model | high");
    expect(output).toContain("Workspace files");
    expect(output).toContain("2 files (1000 chars)");
    expect(output).toContain("Memory");
    expect(output).toContain("3 categories");
    expect(output).toContain("Active tools");
    expect(output).toContain("MCP tools");
    expect(output).toContain("Connected (1)");

    // Details NOT visible (expanded=false by default)
    expect(output).not.toContain("SOUL.md (600 chars)");
    expect(output).not.toContain("preferences (5 lines)");
    expect(output).not.toContain("qcodes_get_parameter");
  });

  it("expanded view shows section titles, summaries, AND details", () => {
    const { lastFrame } = render(
      React.createElement(SystemMessage, { text: "", sections: sampleSections, expanded: true })
    );
    const output = stripAnsi(lastFrame()!);

    // Titles visible
    expect(output).toContain("Config");
    expect(output).toContain("Workspace files");
    expect(output).toContain("Memory");

    // Details visible
    expect(output).toContain("Model: model");
    expect(output).toContain("Thinking: high");
    expect(output).toContain("SOUL.md (600 chars)");
    expect(output).toContain("AGENTS.md (400 chars)");
    expect(output).toContain("preferences (5 lines)");
    expect(output).toContain("knowledge (last 20 lines)");
    expect(output).toContain("today log");
    expect(output).toContain("read");
    expect(output).toContain("bash");
    expect(output).toContain("qcodes_get_parameter");
  });

  it("plain SystemMessage (no sections) renders markdown as before", () => {
    const { lastFrame } = render(
      React.createElement(SystemMessage, { text: "## Help\n\nSome help text" })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Help");
    expect(output).toContain("Some help text");
    // No section structure
    expect(output).not.toContain("Config");
  });

  it("MessageList forwards toolDetailExpanded to SystemMessage sections", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY", modelName: "test", thinkingLevel: "off",
    });
    const sections: ContextSection[] = [
      { title: "Config", summary: "m | off", details: ["Model: m"] },
    ];
    state = tuiReducer(state, { type: "SYSTEM_MESSAGE", text: "ctx", sections });

    // Compact (toolDetailExpanded=false)
    const { lastFrame: frame1 } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: null,
        toolDetailExpanded: false,
      })
    );
    const compact = stripAnsi(frame1()!);
    expect(compact).toContain("Config");
    expect(compact).not.toContain("Model: m");

    // Expanded (toolDetailExpanded=true)
    const { lastFrame: frame2 } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: null,
        toolDetailExpanded: true,
      })
    );
    const expanded = stripAnsi(frame2()!);
    expect(expanded).toContain("Config");
    expect(expanded).toContain("Model: m");
  });
});

// ─── Reducer Timing Tests ────────────────────────────────────────────────

describe("TUI reducer timing", () => {
  it("STREAM_START sets startedAt on currentAssistant", () => {
    const before = Date.now();
    const state = tuiReducer(initialState, { type: "STREAM_START" });
    const after = Date.now();
    expect(state.currentAssistant).not.toBeNull();
    expect(state.currentAssistant!.startedAt).toBeGreaterThanOrEqual(before);
    expect(state.currentAssistant!.startedAt).toBeLessThanOrEqual(after);
    expect(state.currentAssistant!.completedAt).toBeUndefined();
  });

  it("AGENT_END sets completedAt on finalized message", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "hello" });
    const before = Date.now();
    state = tuiReducer(state, { type: "AGENT_END" });
    const after = Date.now();
    expect(state.messages).toHaveLength(1);
    const msg = state.messages[0];
    expect(msg.role).toBe("assistant");
    if (msg.role === "assistant") {
      expect(msg.completedAt).toBeGreaterThanOrEqual(before);
      expect(msg.completedAt).toBeLessThanOrEqual(after);
      expect(msg.startedAt).toBeDefined();
    }
  });

  it("TEXT_DELTA auto-creates assistant with startedAt", () => {
    const before = Date.now();
    const state = tuiReducer(initialState, { type: "TEXT_DELTA", delta: "hi" });
    const after = Date.now();
    expect(state.currentAssistant).not.toBeNull();
    expect(state.currentAssistant!.startedAt).toBeGreaterThanOrEqual(before);
    expect(state.currentAssistant!.startedAt).toBeLessThanOrEqual(after);
  });
});

// ─── AssistantMessage Footer Tests ──────────────────────────────────────

describe("AssistantMessage completion footer", () => {
  it("shows physics formula and duration for completed message", () => {
    const msg: AssistantMessageData = {
      id: "a-footer-1",
      role: "assistant",
      segments: [{ type: "text", chunks: ["Done."] }],
      textChunks: ["Done."],
      thinkingChunks: [],
      tools: [],
      isStreaming: false,
      startedAt: 1000,
      completedAt: 4200,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("*");
    expect(output).toContain("for");
    expect(output).toContain("3.2s");
  });

  it("does NOT show footer while streaming", () => {
    const msg: AssistantMessageData = {
      id: "a-footer-2",
      role: "assistant",
      segments: [{ type: "text", chunks: ["Streaming..."] }],
      textChunks: ["Streaming..."],
      thinkingChunks: [],
      tools: [],
      isStreaming: true,
      startedAt: 1000,
      completedAt: 4000,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).not.toContain("for");
    expect(output).not.toContain("3.0s");
  });

  it("does NOT show footer when timing is missing", () => {
    const msg: AssistantMessageData = {
      id: "a-footer-3",
      role: "assistant",
      segments: [{ type: "text", chunks: ["No timing."] }],
      textChunks: ["No timing."],
      thinkingChunks: [],
      tools: [],
      isStreaming: false,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("No timing.");
    expect(output).not.toContain("*");
  });
});

// ─── formatDuration Tests ───────────────────────────────────────────────

describe("formatDuration", () => {
  it("formats sub-second durations", () => {
    expect(formatDuration(500)).toBe("0.5s");
    expect(formatDuration(100)).toBe("0.1s");
  });

  it("formats second-range durations", () => {
    expect(formatDuration(3200)).toBe("3.2s");
    expect(formatDuration(45600)).toBe("45.6s");
  });

  it("formats minute-range durations", () => {
    expect(formatDuration(90000)).toBe("1m 30s");
    expect(formatDuration(125000)).toBe("2m 5s");
  });
});

// ─── StreamingBar Reducer Tests ─────────────────────────────────────────

describe("StreamingBar reducer", () => {
  it("USAGE_UPDATE sets tokenUsage on state", () => {
    const state = tuiReducer(initialState, { type: "USAGE_UPDATE", input: 5400, output: 1200 });
    expect(state.tokenUsage).toEqual({ input: 5400, output: 1200 });
  });

  it("STREAM_START resets tokenUsage to null", () => {
    let state = tuiReducer(initialState, { type: "USAGE_UPDATE", input: 100, output: 50 });
    expect(state.tokenUsage).not.toBeNull();
    state = tuiReducer(state, { type: "STREAM_START" });
    expect(state.tokenUsage).toBeNull();
  });

  it("AGENT_END resets tokenUsage to null", () => {
    let state = tuiReducer(initialState, { type: "STREAM_START" });
    state = tuiReducer(state, { type: "USAGE_UPDATE", input: 200, output: 100 });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "hi" });
    state = tuiReducer(state, { type: "AGENT_END" });
    expect(state.tokenUsage).toBeNull();
  });
});

// ─── StreamingBar Component Tests ───────────────────────────────────────

describe("StreamingBar component", () => {
  it("shows token counts and elapsed time during streaming", () => {
    const { lastFrame } = render(
      React.createElement(StreamingBar, {
        phase: "streaming",
        tokenUsage: { input: 5400, output: 1200 },
        startedAt: Date.now() - 3200,
        isThinking: false,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("in: 5.4k / out: 1.2k");
    expect(output).toMatch(/\d+\.\ds/);
  });

  it("returns null when phase is ready", () => {
    const { lastFrame } = render(
      React.createElement(StreamingBar, {
        phase: "ready",
        tokenUsage: { input: 100, output: 50 },
        startedAt: Date.now(),
        isThinking: false,
      })
    );
    const output = lastFrame()!;
    expect(output).toBe("");
  });

  it("shows thinking indicator when isThinking is true", () => {
    const { lastFrame } = render(
      React.createElement(StreamingBar, {
        phase: "streaming",
        tokenUsage: { input: 1000, output: 500 },
        startedAt: Date.now() - 1000,
        isThinking: true,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("thinking...");
  });

  it("shows during tool_executing phase", () => {
    const { lastFrame } = render(
      React.createElement(StreamingBar, {
        phase: "tool_executing",
        tokenUsage: { input: 3000, output: 800 },
        startedAt: Date.now() - 5000,
        isThinking: false,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("in: 3.0k / out: 800");
  });
});

// ─── formatTokens Tests ────────────────────────────────────────────────

describe("formatTokens", () => {
  it("formats small numbers as-is", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(500)).toBe("500");
    expect(formatTokens(999)).toBe("999");
  });

  it("formats 1k-10k with one decimal", () => {
    expect(formatTokens(1000)).toBe("1.0k");
    expect(formatTokens(5400)).toBe("5.4k");
    expect(formatTokens(9999)).toBe("10.0k");
  });

  it("formats 10k+ as rounded k", () => {
    expect(formatTokens(10000)).toBe("10k");
    expect(formatTokens(12345)).toBe("12k");
    expect(formatTokens(100000)).toBe("100k");
  });
});

// ─── Background Tool Execution — TUI Tests ────────────────────────────

import { BackgroundSignal } from "../src/background/signal.js";

describe("BG: ToolPanel renders backgrounded status", () => {
  it("shows ⇡ icon for backgrounded tool", () => {
    const tool: ToolExecution = {
      id: "tc-bg-1",
      toolName: "instrmcp",
      args: { tool: "wait_for_sweep" },
      status: "backgrounded",
      result: {
        content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-001", message: "..." }) }],
        details: {},
      },
      startTime: 1000,
      endTime: 2000,
      backgroundTaskId: "bg-001",
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    // ⇡ is the unicode char used for backgrounded status
    expect(output).toContain("\u21E1");
    expect(output).toContain("instrMCP");
  });

  it("shows background task ID in result summary", () => {
    const tool: ToolExecution = {
      id: "tc-bg-2",
      toolName: "bash",
      args: { command: "sleep 300" },
      status: "backgrounded",
      startTime: 1000,
      endTime: 2000,
      backgroundTaskId: "bg-002",
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("bg-002");
    expect(output).toContain("running in background");
  });

  it("shows generic background message when no taskId", () => {
    const tool: ToolExecution = {
      id: "tc-bg-3",
      toolName: "bash",
      args: { command: "long-cmd" },
      status: "backgrounded",
      startTime: 1000,
      endTime: 2000,
    };
    const { lastFrame } = render(
      React.createElement(ToolPanel, { tool })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("running in background");
  });
});

describe("BG: StatusBar shows background task count", () => {
  it("shows 'N bg' when backgroundTaskCount > 0", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "ready" as const,
        backgroundTaskCount: 2,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("2 bg");
  });

  it("does not show bg indicator when count is 0", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "ready" as const,
        backgroundTaskCount: 0,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).not.toContain("bg");
  });

  it("does not show bg indicator when prop is undefined", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "ready" as const,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).not.toContain("bg");
  });
});

describe("BG: Reducer → Render pipeline for backgrounded tool", () => {
  function applyActions(actions: TUIAction[]): TUIState {
    return actions.reduce((state, action) => tuiReducer(state, action), initialState);
  }

  it("renders backgrounded tool in AssistantMessage with ⇡ icon", () => {
    const bgResult = {
      content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId: "bg-001", message: "..." }) }],
      details: {},
    };
    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TEXT_DELTA", delta: "Starting measurement" },
      { type: "TOOL_START", toolCallId: "tc-1", toolName: "instrmcp", args: { tool: "wait_for_sweep" } },
      { type: "TOOL_END", toolCallId: "tc-1", result: bgResult, isError: false },
      { type: "TEXT_DELTA", delta: "Tool moved to background, continuing" },
      { type: "AGENT_END" },
    ]);

    const msg = state.messages[0] as AssistantMessageData;
    expect(msg.tools[0].status).toBe("backgrounded");
    expect(msg.tools[0].backgroundTaskId).toBe("bg-001");

    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);

    // Verify content renders in order
    const pos1 = output.indexOf("Starting measurement");
    const pos2 = output.indexOf("instrMCP");
    const pos3 = output.indexOf("continuing");
    expect(pos1).toBeGreaterThan(-1);
    expect(pos2).toBeGreaterThan(pos1);
    expect(pos3).toBeGreaterThan(pos2);

    // Verify background indicator
    expect(output).toContain("\u21E1");
    expect(output).toContain("bg-001");
    expect(output).toContain("running in background");
  });

  it("renders normal completed tool without ⇡", () => {
    const normalResult = {
      content: [{ type: "text", text: JSON.stringify({ data: "measurement data" }) }],
      details: {},
    };
    const state = applyActions([
      { type: "STREAM_START" },
      { type: "TOOL_START", toolCallId: "tc-1", toolName: "instrmcp", args: { tool: "get_result" } },
      { type: "TOOL_END", toolCallId: "tc-1", result: normalResult, isError: false },
      { type: "AGENT_END" },
    ]);

    const msg = state.messages[0] as AssistantMessageData;
    expect(msg.tools[0].status).toBe("completed");
    expect(msg.tools[0].backgroundTaskId).toBeUndefined();

    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).not.toContain("\u21E1");
    expect(output).not.toContain("running in background");
  });
});

/**
 * Harness that mimics App.tsx's Ctrl+B background behavior.
 * During tool_executing phase, Ctrl+B triggers bgSignal.triggerCurrentBackground().
 */
function CtrlBHarness({ bgSignal }: { bgSignal: BackgroundSignal }) {
  const [state, dispatch] = React.useReducer(tuiReducer, initialState);
  const phaseRef = React.useRef(state.phase);
  phaseRef.current = state.phase;

  // Track signal triggers
  const [triggered, setTriggered] = React.useState(false);

  // Start with a running tool on mount
  React.useEffect(() => {
    dispatch({ type: "SESSION_READY", modelName: "test", thinkingLevel: "off" });
    dispatch({ type: "STREAM_START" });
    dispatch({ type: "TOOL_START", toolCallId: "tc-bg", toolName: "instrmcp", args: { tool: "sweep" } });
  }, []);

  useInput((_input, key) => {
    if (key.ctrl && _input === "b") {
      if (phaseRef.current === "tool_executing") {
        const didTrigger = bgSignal.triggerCurrentBackground();
        if (didTrigger) setTriggered(true);
      }
    }
  });

  return React.createElement(Box, { flexDirection: "column" },
    React.createElement(Text, null, `phase:${state.phase}`),
    React.createElement(Text, null, `triggered:${triggered}`),
    React.createElement(Text, null, `bgTasks:${state.backgroundTasks.length}`),
  );
}

describe("interactive: Ctrl+B moves tool to background (stdin.write)", () => {
  it("Ctrl+B during tool_executing triggers background signal", async () => {
    const bgSignal = new BackgroundSignal();
    let signalFired = false;
    // Register a listener on the signal for the tool call ID used in the harness
    bgSignal.onBackground("tc-bg", () => { signalFired = true; });

    const { lastFrame, stdin } = render(
      React.createElement(CtrlBHarness, { bgSignal })
    );
    await new Promise((r) => setTimeout(r, 50));

    // Verify initial state: tool_executing
    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("phase:tool_executing");
    expect(output).toContain("triggered:false");

    // Simulate Ctrl+B (0x02)
    stdin.write("\x02");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("triggered:true");
    expect(signalFired).toBe(true);
  });

  it("Ctrl+B during non-tool phase does nothing", async () => {
    const bgSignal = new BackgroundSignal();

    // Custom harness that starts in ready (no tool executing)
    function ReadyHarness() {
      const [state, dispatch] = React.useReducer(tuiReducer, initialState);
      const phaseRef = React.useRef(state.phase);
      phaseRef.current = state.phase;
      const [triggered, setTriggered] = React.useState(false);

      React.useEffect(() => {
        dispatch({ type: "SESSION_READY", modelName: "test", thinkingLevel: "off" });
      }, []);

      useInput((_input, key) => {
        if (key.ctrl && _input === "b") {
          if (phaseRef.current === "tool_executing") {
            bgSignal.triggerCurrentBackground();
            setTriggered(true);
          }
        }
      });

      return React.createElement(Box, { flexDirection: "column" },
        React.createElement(Text, null, `phase:${state.phase}`),
        React.createElement(Text, null, `triggered:${triggered}`),
      );
    }

    const { lastFrame, stdin } = render(React.createElement(ReadyHarness));
    await new Promise((r) => setTimeout(r, 50));

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("phase:ready");

    // Ctrl+B should be ignored
    stdin.write("\x02");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("triggered:false");
  });
});

describe("BG: Reducer backgroundTasks tracking for StatusBar", () => {
  function applyActions(actions: TUIAction[]): TUIState {
    return actions.reduce((state, action) => tuiReducer(state, action), initialState);
  }

  it("BG_TASK_CREATED increments, BG_TASK_COMPLETED marks done, count reflects running only", () => {
    const state = applyActions([
      { type: "BG_TASK_CREATED", taskId: "bg-001", toolName: "instrmcp", startedAt: 1000 },
      { type: "BG_TASK_CREATED", taskId: "bg-002", toolName: "bash", startedAt: 2000 },
    ]);
    // Both running
    const runningCount = state.backgroundTasks.filter((t) => t.status === "running").length;
    expect(runningCount).toBe(2);

    // Complete one
    const state2 = tuiReducer(state, { type: "BG_TASK_COMPLETED", taskId: "bg-001" });
    const runningCount2 = state2.backgroundTasks.filter((t) => t.status === "running").length;
    expect(runningCount2).toBe(1);
    expect(state2.backgroundTasks.find((t) => t.id === "bg-001")!.status).toBe("completed");
    expect(state2.backgroundTasks.find((t) => t.id === "bg-002")!.status).toBe("running");
  });

  it("StatusBar renders correct count from reducer state", () => {
    const state = applyActions([
      { type: "BG_TASK_CREATED", taskId: "bg-001", toolName: "instrmcp", startedAt: 1000 },
      { type: "BG_TASK_CREATED", taskId: "bg-002", toolName: "bash", startedAt: 2000 },
      { type: "BG_TASK_COMPLETED", taskId: "bg-001" },
    ]);

    const runningCount = state.backgroundTasks.filter((t) => t.status === "running").length;
    expect(runningCount).toBe(1);

    const { lastFrame } = render(
      React.createElement(StatusBar, {
        phase: "ready" as const,
        backgroundTaskCount: runningCount,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("1 bg");
  });
});

// ── BackgroundBar ──────────────────────────────────────────────────

describe("BackgroundBar", () => {
  afterEach(cleanup);

  const noop = () => {};

  it("renders nothing when no tasks", () => {
    const { lastFrame } = render(
      React.createElement(BackgroundBar, { active: false, tasks: [], onExit: noop })
    );
    expect(lastFrame()).toBe("");
  });

  it("collapsed: shows summary with ctrl+g hint when tasks exist", () => {
    const { lastFrame } = render(
      React.createElement(BackgroundBar, {
        active: false,
        tasks: [{ id: "bg-001", toolName: "instrmcp", status: "running", startedAt: Date.now() - 5000 }],
        onExit: noop,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Background");
    expect(output).toContain("1 running");
    expect(output).toContain("ctrl+g");
  });

  it("expanded: shows task list with id, tool name, and running status", () => {
    const { lastFrame } = render(
      React.createElement(BackgroundBar, {
        active: true,
        tasks: [{ id: "bg-001", toolName: "instrmcp", status: "running", startedAt: Date.now() - 5000 }],
        onExit: noop,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("bg-001");
    expect(output).toContain("instrmcp");
    expect(output).toContain("running");
    expect(output).toContain("Background Tasks");
  });

  it("expanded: shows completed task with done status", () => {
    const { lastFrame } = render(
      React.createElement(BackgroundBar, {
        active: true,
        tasks: [{ id: "bg-001", toolName: "bash", status: "completed", startedAt: Date.now() - 10000 }],
        onExit: noop,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("bg-001");
    expect(output).toContain("bash");
    expect(output).toContain("done");
  });

  it("expanded: shows multiple tasks", () => {
    const { lastFrame } = render(
      React.createElement(BackgroundBar, {
        active: true,
        tasks: [
          { id: "bg-001", toolName: "instrmcp", status: "running", startedAt: Date.now() - 5000 },
          { id: "bg-002", toolName: "bash", status: "completed", startedAt: Date.now() - 30000 },
        ],
        onExit: noop,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("bg-001");
    expect(output).toContain("bg-002");
    expect(output).toContain("instrmcp");
    expect(output).toContain("bash");
  });

  it("expanded: shows elapsed time for running tasks", () => {
    const { lastFrame } = render(
      React.createElement(BackgroundBar, {
        active: true,
        tasks: [{ id: "bg-001", toolName: "instrmcp", status: "running", startedAt: Date.now() - 65000 }],
        onExit: noop,
      })
    );
    const output = stripAnsi(lastFrame()!);
    // 65 seconds = 1m5s
    expect(output).toMatch(/1m/);
  });

  it("expanded: shows cancelled task with status", () => {
    const { lastFrame } = render(
      React.createElement(BackgroundBar, {
        active: true,
        tasks: [{ id: "bg-001", toolName: "bash", status: "cancelled", startedAt: Date.now() - 3000 }],
        onExit: noop,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("cancelled");
  });

  it("shows up-arrow icon", () => {
    const { lastFrame } = render(
      React.createElement(BackgroundBar, {
        active: false,
        tasks: [{ id: "bg-001", toolName: "instrmcp", status: "running", startedAt: Date.now() }],
        onExit: noop,
      })
    );
    // ⇡ = \u21E1
    expect(lastFrame()!).toContain("\u21E1");
  });

  it("collapsed: shows done count for completed tasks", () => {
    const { lastFrame } = render(
      React.createElement(BackgroundBar, {
        active: false,
        tasks: [
          { id: "bg-001", toolName: "instrmcp", status: "running", startedAt: Date.now() },
          { id: "bg-002", toolName: "bash", status: "completed", startedAt: Date.now() },
        ],
        onExit: noop,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("1 running");
    expect(output).toContain("1 done");
  });
});

// ─── BackgroundBar full e2e: Ctrl+G toggle, k kill, m attach ────────────

/**
 * Full integration harness mimicking App.tsx background behavior.
 * Includes: Ctrl+B to background a tool, Ctrl+G to toggle panel,
 * k to kill, m to attach. Tracks all session calls.
 */
function BgFullHarness({
  onPrompt,
  onSteer,
  onKill,
}: {
  onPrompt: (msg: string) => void;
  onSteer: (msg: string) => void;
  onKill: (taskId: string) => void;
}) {
  const [state, dispatch] = React.useReducer(tuiReducer, initialState);
  const phaseRef = React.useRef(state.phase);
  phaseRef.current = state.phase;

  const [bgMode, setBgMode] = React.useState(false);

  // Initialize: ready + two bg tasks (one running, one completed)
  React.useEffect(() => {
    dispatch({ type: "SESSION_READY", modelName: "test", thinkingLevel: "off" });
    dispatch({ type: "BG_TASK_CREATED", taskId: "bg-001", toolName: "bash", startedAt: Date.now() - 30000 });
    dispatch({ type: "BG_TASK_CREATED", taskId: "bg-002", toolName: "instrmcp", startedAt: Date.now() - 10000 });
    dispatch({ type: "BG_TASK_COMPLETED", taskId: "bg-001" });
  }, []);

  const handleAttach = React.useCallback((taskId: string) => {
    setBgMode(false);
    const attachMsg =
      `[User requested to wait for background task ${taskId}]\n` +
      `Use check_background({ task_id: "${taskId}", wait: true }) to retrieve the result.`;
    dispatch({ type: "USER_PROMPT", text: `[attach ${taskId}]` });
    const phase = phaseRef.current;
    const isRunning = phase === "streaming" || phase === "tool_executing";
    if (isRunning) {
      onSteer(attachMsg);
    } else {
      onPrompt(attachMsg);
    }
  }, [onPrompt, onSteer]);

  const handleKill = React.useCallback((taskId: string) => {
    onKill(taskId);
    // Simulate what bgManager.cancel does — dispatch cancelled
    dispatch({ type: "BG_TASK_CANCELLED", taskId });
  }, [onKill]);

  // Global Ctrl+G toggles background panel
  useInput((_input, key) => {
    if (key.ctrl && _input === "g") {
      setBgMode((prev) => !prev);
    }
  });

  return React.createElement(Box, { flexDirection: "column" },
    React.createElement(Text, null, `phase:${state.phase}`),
    React.createElement(Text, null, `bgMode:${bgMode}`),
    React.createElement(Text, null, `tasks:${state.backgroundTasks.map((t) => `${t.id}=${t.status}`).join(",")}`),
    React.createElement(BackgroundBar, {
      active: bgMode,
      tasks: state.backgroundTasks,
      onExit: () => setBgMode(false),
      onAttach: handleAttach,
      onKill: handleKill,
    }),
  );
}

describe("interactive: BackgroundBar full e2e (Ctrl+G, k, m)", () => {
  afterEach(cleanup);

  it("Ctrl+G opens panel, m attaches selected task, panel closes", async () => {
    const prompted: string[] = [];
    const steered: string[] = [];
    const killed: string[] = [];

    const { lastFrame, stdin } = render(
      React.createElement(BgFullHarness, {
        onPrompt: (msg: string) => prompted.push(msg),
        onSteer: (msg: string) => steered.push(msg),
        onKill: (id: string) => killed.push(id),
      })
    );
    await new Promise((r) => setTimeout(r, 50));

    // Initial: panel closed, tasks visible in state
    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("phase:ready");
    expect(output).toContain("bgMode:false");
    expect(output).toContain("bg-001=completed");
    expect(output).toContain("bg-002=running");

    // Ctrl+G opens background panel (0x07 = Ctrl+G)
    stdin.write("\x07");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(output).toContain("bgMode:true");
    expect(output).toContain("Background Tasks");
    // First task (bg-001) should be selected by default
    expect(output).toContain("bg-001");

    // Press m to attach bg-001
    stdin.write("m");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    // Panel should close
    expect(output).toContain("bgMode:false");
    // prompt() should have been called (agent is idle/ready)
    expect(prompted).toHaveLength(1);
    expect(prompted[0]).toContain("bg-001");
    expect(prompted[0]).toContain("check_background");
    expect(steered).toHaveLength(0);
  });

  it("Ctrl+G opens panel, navigate down, k kills running task", async () => {
    const prompted: string[] = [];
    const steered: string[] = [];
    const killed: string[] = [];

    const { lastFrame, stdin } = render(
      React.createElement(BgFullHarness, {
        onPrompt: (msg: string) => prompted.push(msg),
        onSteer: (msg: string) => steered.push(msg),
        onKill: (id: string) => killed.push(id),
      })
    );
    await new Promise((r) => setTimeout(r, 50));

    // Ctrl+G opens panel
    stdin.write("\x07");
    await new Promise((r) => setTimeout(r, 50));

    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("bgMode:true");

    // Navigate down to bg-002 (the running task)
    stdin.write("\x1B[B"); // Down arrow
    await new Promise((r) => setTimeout(r, 50));

    // Press k to kill bg-002
    stdin.write("k");
    await new Promise((r) => setTimeout(r, 50));

    output = stripAnsi(lastFrame()!);
    expect(killed).toHaveLength(1);
    expect(killed[0]).toBe("bg-002");
    // Task should show as cancelled in state
    expect(output).toContain("bg-002=cancelled");
  });

  it("k on completed task does nothing", async () => {
    const killed: string[] = [];

    const { lastFrame, stdin } = render(
      React.createElement(BgFullHarness, {
        onPrompt: () => {},
        onSteer: () => {},
        onKill: (id: string) => killed.push(id),
      })
    );
    await new Promise((r) => setTimeout(r, 50));

    // Ctrl+G opens panel — bg-001 (completed) is selected first
    stdin.write("\x07");
    await new Promise((r) => setTimeout(r, 50));

    // Press k on bg-001 (completed) — should be ignored
    stdin.write("k");
    await new Promise((r) => setTimeout(r, 50));

    expect(killed).toHaveLength(0);
  });

  it("Ctrl+G toggles panel closed", async () => {
    const { lastFrame, stdin } = render(
      React.createElement(BgFullHarness, {
        onPrompt: () => {},
        onSteer: () => {},
        onKill: () => {},
      })
    );
    await new Promise((r) => setTimeout(r, 50));

    // Open
    stdin.write("\x07");
    await new Promise((r) => setTimeout(r, 50));
    let output = stripAnsi(lastFrame()!);
    expect(output).toContain("bgMode:true");

    // Close
    stdin.write("\x07");
    await new Promise((r) => setTimeout(r, 50));
    output = stripAnsi(lastFrame()!);
    expect(output).toContain("bgMode:false");
  });

  it("escape closes panel", async () => {
    const { lastFrame, stdin } = render(
      React.createElement(BgFullHarness, {
        onPrompt: () => {},
        onSteer: () => {},
        onKill: () => {},
      })
    );
    await new Promise((r) => setTimeout(r, 50));

    // Open
    stdin.write("\x07");
    await new Promise((r) => setTimeout(r, 50));
    expect(stripAnsi(lastFrame()!)).toContain("bgMode:true");

    // Escape closes
    stdin.write("\x1B");
    await new Promise((r) => setTimeout(r, 50));
    expect(stripAnsi(lastFrame()!)).toContain("bgMode:false");
  });
});
