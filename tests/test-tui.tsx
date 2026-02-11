/**
 * E2E tests for qdevBot TUI.
 * Tests the full rendering pipeline: events → reducer → React components → terminal output.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import React from "react";
import { render, cleanup } from "ink-testing-library";
import { Text, Box } from "ink";
import { tuiReducer, initialState } from "../src/tui/reducer.js";
import { renderMarkdown } from "../src/tui/markdown.js";
import { bufferReducer, initialBufferState } from "../src/tui/hooks/useInputBuffer.js";
import { matchCommands, matchCommandsWithInfo, isQuitCommand, isKnownCommand, formatHelpText, formatContextText, SLASH_COMMANDS } from "../src/tui/commands.js";
import { CompletionList } from "../src/tui/components/CompletionList.js";
import { WorkspaceBar } from "../src/tui/components/WorkspaceBar.js";
import type { CommandMatch } from "../src/tui/commands.js";
import { StatusBar } from "../src/tui/components/StatusBar.js";
import { UserMessage } from "../src/tui/components/UserMessage.js";
import { AssistantMessage } from "../src/tui/components/AssistantMessage.js";
import { ErrorBanner } from "../src/tui/components/ErrorBanner.js";
import { MessageList } from "../src/tui/components/MessageList.js";
import { ToolPanel } from "../src/tui/components/ToolPanel.js";
import { InputBox } from "../src/tui/components/InputBox.js";
import type { TUIState, TUIAction, AssistantMessageData, ToolExecution } from "../src/tui/types.js";
import stripAnsi from "strip-ansi";
import { writeFileSync, unlinkSync, existsSync, mkdirSync } from "fs";
import { loadHistory, saveHistory } from "../src/tui/history.js";
import { getHistoryPath, getQdevBotDir } from "../src/config.js";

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

  it("SYSTEM_MESSAGE appends a user-role message with system text", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "SYSTEM_MESSAGE", text: "Help info here" });
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].role).toBe("user");
    if (state.messages[0].role === "user") {
      expect(state.messages[0].text).toBe("Help info here");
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

  it("returns a string (not a Promise)", () => {
    const result = renderMarkdown("test");
    expect(typeof result).toBe("string");
  });
});

// ─── Component Rendering Tests ─────────────────────────────────────────

describe("StatusBar component", () => {
  it("renders model name and phase", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        modelName: "claude-sonnet-4-5",
        thinkingLevel: "high",
        phase: "ready",
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("qdevBot");
    expect(output).toContain("claude-sonnet-4-5");
    expect(output).toContain("thinking: high");
    expect(output).toContain("ready");
  });

  it("hides thinking when off", () => {
    const { lastFrame } = render(
      React.createElement(StatusBar, {
        modelName: "test",
        thinkingLevel: "off",
        phase: "streaming",
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).not.toContain("thinking");
    expect(output).toContain("responding...");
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

  it("renders thinking indicator when thinking chunks present", () => {
    const msg: AssistantMessageData = {
      id: "a2",
      role: "assistant",
      textChunks: [],
      thinkingChunks: ["Let me analyze this..."],
      tools: [],
      isStreaming: true,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("thinking");
    expect(output).toContain("Let me analyze this...");
  });

  it("renders tool panels", () => {
    const msg: AssistantMessageData = {
      id: "a3",
      role: "assistant",
      textChunks: [],
      thinkingChunks: [],
      tools: [
        {
          id: "t1",
          toolName: "bash",
          args: { command: "echo test" },
          status: "completed",
          result: "test\n",
          startTime: 1000,
          endTime: 3300,
        },
      ],
      isStreaming: false,
    };
    const { lastFrame } = render(
      React.createElement(AssistantMessage, { message: msg })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("bash");
    expect(output).toContain("2.3s");
  });
});

describe("ToolPanel component", () => {
  it("compact: renders running tool with name and arg snippet", () => {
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
    expect(output).toContain("read");
    expect(output).toContain("/tmp/test.txt");
  });

  it("compact: renders one-line summary with duration", () => {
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
    expect(output).toContain('bash("ls")');
    expect(output).toContain("1.5s");
    // Compact mode should NOT show result
    expect(output).not.toContain("file1");
  });

  it("compact: does not show result output", () => {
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
    expect(output).toContain('bash("echo hello")');
    expect(output).not.toContain("hello\n");
  });

  it("expanded: shows full args and result", () => {
    const tool: ToolExecution = {
      id: "t2c",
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
    expect(output).toContain("bash");
    expect(output).toContain("1.5s");
    expect(output).toContain("ls -la");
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
    expect(output).toContain("bash");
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
    expect(output).toContain("bash");
    expect(output).toContain("Done! The output was: test");
  });

  it("streaming: current message renders during streaming", () => {
    let state = tuiReducer(initialState, {
      type: "SESSION_READY",
      modelName: "test",
      thinkingLevel: "off",
    });
    state = tuiReducer(state, { type: "USER_PROMPT", text: "echo streaming" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "stre" });
    state = tuiReducer(state, { type: "TEXT_DELTA", delta: "aming" });

    // Still streaming — currentAssistant should be set
    expect(state.currentAssistant).not.toBeNull();
    expect(state.currentAssistant!.isStreaming).toBe(true);

    const { lastFrame } = render(
      React.createElement(MessageList, {
        messages: state.messages,
        currentStreaming: state.currentAssistant,
      })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("> echo streaming");
    // Streaming message is rendered live
    expect(output).toContain("streaming");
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
  it("renders bordered input with prompt", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("qdevbot>");
  });

  it("renders placeholder when empty", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {} })
    );
    const output = stripAnsi(lastFrame()!);
    expect(output).toContain("Type your message...");
  });

  it("renders nothing when disabled", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {}, disabled: true })
    );
    expect(lastFrame()).toBe("");
  });

  it("renders border with round style", () => {
    const { lastFrame } = render(
      React.createElement(InputBox, { onSubmit: () => {} })
    );
    const output = lastFrame()!;
    // Round border uses ╭ ╮ ╰ ╯ characters
    expect(output).toContain("╭");
    expect(output).toContain("╯");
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

  it("matchCommandsWithInfo narrows to /memory for /m prefix", () => {
    const matches = matchCommandsWithInfo("/m");
    expect(matches).toHaveLength(1);
    expect(matches[0].name).toBe("/memory");
    expect(matches[0].description).toBe("Show workspace memory");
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

  beforeEach(() => {
    // Ensure ~/.qdevbot/ exists
    const dir = getQdevBotDir();
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    // Remove any leftover history file
    if (existsSync(historyPath)) unlinkSync(historyPath);
  });

  afterEach(() => {
    if (existsSync(historyPath)) unlinkSync(historyPath);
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
