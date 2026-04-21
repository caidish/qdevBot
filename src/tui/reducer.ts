/**
 * State reducer for qdevBot TUI.
 * All state transitions are handled here via useReducer.
 *
 * Maintains an ordered `segments[]` array for chronological rendering,
 * plus legacy flat arrays (textChunks, thinkingChunks, tools) for backward compat.
 */

import type { TUIState, TUIAction, AssistantMessageData, AssistantSegment, ToolExecution } from "./types.js";

let messageCounter = 0;

function newAssistantMessage(): AssistantMessageData {
  return {
    id: `assistant-${++messageCounter}`,
    role: "assistant",
    segments: [],
    textChunks: [],
    thinkingChunks: [],
    tools: [],
    isStreaming: true,
    startedAt: Date.now(),
  };
}

/** Return the last segment or undefined. */
function lastSegment(msg: AssistantMessageData): AssistantSegment | undefined {
  return msg.segments.length > 0 ? msg.segments[msg.segments.length - 1] : undefined;
}

export const initialState: TUIState = {
  phase: "initializing",
  modelName: "",
  thinkingLevel: "",
  messages: [],
  currentAssistant: null,
  error: null,
  tokenUsage: null,
  backgroundTasks: [],
  contextUsage: null,
  isCompacting: false,
  activeSubagents: 0,
  todoActiveCount: 0,
  todoTotalCount: 0,
};

export function tuiReducer(state: TUIState, action: TUIAction): TUIState {
  switch (action.type) {
    case "SESSION_READY":
      return {
        ...state,
        phase: "ready",
        modelName: action.modelName,
        thinkingLevel: action.thinkingLevel,
        error: null,
      };

    case "USER_PROMPT":
      return {
        ...state,
        messages: [
          ...state.messages,
          { id: `user-${++messageCounter}`, role: "user", text: action.text },
        ],
        error: null,
      };

    case "STREAM_START": {
      const msg = newAssistantMessage();
      return {
        ...state,
        phase: "streaming",
        currentAssistant: msg,
        error: null,
        tokenUsage: null,
      };
    }

    case "TEXT_DELTA": {
      if (!state.currentAssistant) {
        const msg = newAssistantMessage();
        msg.textChunks.push(action.delta);
        msg.segments.push({ type: "text", chunks: [action.delta] });
        return { ...state, phase: "streaming", currentAssistant: msg };
      }
      const last = lastSegment(state.currentAssistant);
      let newSegments: AssistantSegment[];
      if (last && last.type === "text") {
        // Append to existing text segment
        newSegments = [
          ...state.currentAssistant.segments.slice(0, -1),
          { type: "text", chunks: [...last.chunks, action.delta] },
        ];
      } else {
        // Create new text segment (after tool/thinking/empty)
        newSegments = [
          ...state.currentAssistant.segments,
          { type: "text", chunks: [action.delta] },
        ];
      }
      return {
        ...state,
        currentAssistant: {
          ...state.currentAssistant,
          textChunks: [...state.currentAssistant.textChunks, action.delta],
          segments: newSegments,
        },
      };
    }

    case "THINKING_DELTA": {
      if (!state.currentAssistant) {
        const msg = newAssistantMessage();
        msg.thinkingChunks.push(action.delta);
        msg.segments.push({ type: "thinking", chunks: [action.delta] });
        return { ...state, phase: "streaming", currentAssistant: msg };
      }
      const last = lastSegment(state.currentAssistant);
      let newSegments: AssistantSegment[];
      if (last && last.type === "thinking") {
        newSegments = [
          ...state.currentAssistant.segments.slice(0, -1),
          { type: "thinking", chunks: [...last.chunks, action.delta] },
        ];
      } else {
        newSegments = [
          ...state.currentAssistant.segments,
          { type: "thinking", chunks: [action.delta] },
        ];
      }
      return {
        ...state,
        currentAssistant: {
          ...state.currentAssistant,
          thinkingChunks: [...state.currentAssistant.thinkingChunks, action.delta],
          segments: newSegments,
        },
      };
    }

    case "TOOL_START": {
      const toolExec: ToolExecution = {
        id: action.toolCallId,
        toolName: action.toolName,
        args: action.args,
        status: "running",
        startTime: Date.now(),
      };
      if (!state.currentAssistant) {
        const msg = newAssistantMessage();
        msg.tools.push(toolExec);
        msg.segments.push({ type: "tool", tool: toolExec });
        return { ...state, phase: "tool_executing", currentAssistant: msg };
      }
      return {
        ...state,
        phase: "tool_executing",
        currentAssistant: {
          ...state.currentAssistant,
          tools: [...state.currentAssistant.tools, toolExec],
          segments: [...state.currentAssistant.segments, { type: "tool", tool: toolExec }],
        },
      };
    }

    case "TOOL_UPDATE": {
      if (!state.currentAssistant) return state;
      // Ignore updates for tools already moved to background
      const targetTool = state.currentAssistant.tools.find((t) => t.id === action.toolCallId);
      if (targetTool?.status === "backgrounded") return state;

      const updatedTools = state.currentAssistant.tools.map((t) =>
        t.id === action.toolCallId
          ? { ...t, result: action.partialResult }
          : t
      );
      const updatedSegments = state.currentAssistant.segments.map((seg) =>
        seg.type === "tool" && seg.tool.id === action.toolCallId
          ? { ...seg, tool: { ...seg.tool, result: action.partialResult } }
          : seg
      );
      return {
        ...state,
        currentAssistant: {
          ...state.currentAssistant,
          tools: updatedTools,
          segments: updatedSegments,
        },
      };
    }

    case "TOOL_END": {
      if (!state.currentAssistant) return state;

      // Detect if the result indicates the tool was moved to background
      const bgTaskId = extractBackgroundTaskId(action.result);
      const endedStatus = bgTaskId
        ? ("backgrounded" as const)
        : action.isError
          ? ("error" as const)
          : ("completed" as const);
      const endTime = Date.now();
      const tools = state.currentAssistant.tools.map((t) =>
        t.id === action.toolCallId
          ? { ...t, status: endedStatus, result: action.result, endTime, ...(bgTaskId ? { backgroundTaskId: bgTaskId } : {}) }
          : t
      );
      const segments = state.currentAssistant.segments.map((seg) =>
        seg.type === "tool" && seg.tool.id === action.toolCallId
          ? { ...seg, tool: { ...seg.tool, status: endedStatus, result: action.result, endTime, ...(bgTaskId ? { backgroundTaskId: bgTaskId } : {}) } }
          : seg
      );
      const anyRunning = tools.some((t) => t.status === "running");
      return {
        ...state,
        phase: anyRunning ? "tool_executing" : "streaming",
        currentAssistant: {
          ...state.currentAssistant,
          tools,
          segments,
        },
      };
    }

    case "AGENT_END": {
      if (!state.currentAssistant) {
        return { ...state, phase: "ready" };
      }
      // Force-complete any tools still marked "running" (safety net)
      // Skip tools already "backgrounded" — they're still running in background
      const finalTools = state.currentAssistant.tools.map((t) =>
        t.status === "running"
          ? { ...t, status: "completed" as const, endTime: Date.now() }
          : t
      );
      const finalSegments = state.currentAssistant.segments.map((seg) =>
        seg.type === "tool" && seg.tool.status === "running"
          ? { ...seg, tool: { ...seg.tool, status: "completed" as const, endTime: Date.now() } }
          : seg
      );
      const finalized: AssistantMessageData = {
        ...state.currentAssistant,
        tools: finalTools,
        segments: finalSegments,
        isStreaming: false,
        completedAt: Date.now(),
      };
      return {
        ...state,
        phase: "ready",
        messages: [...state.messages, finalized],
        currentAssistant: null,
        tokenUsage: null,
      };
    }

    case "USAGE_UPDATE":
      return {
        ...state,
        tokenUsage: {
          input: action.input,
          output: action.output,
          cacheRead: action.cacheRead,
          cacheWrite: action.cacheWrite,
          totalTokens: action.totalTokens,
        },
      };

    case "SESSION_ERROR":
      return {
        ...state,
        phase: "error",
        error: action.error,
      };

    case "CLEAR_MESSAGES":
      return {
        ...state,
        messages: [],
        currentAssistant: null,
      };

    case "SYSTEM_MESSAGE":
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            id: `sys-${++messageCounter}`,
            role: "system" as const,
            text: action.text,
            ...(action.sections ? { sections: action.sections } : {}),
          },
        ],
      };

    case "BG_TASK_CREATED":
      return {
        ...state,
        backgroundTasks: [
          ...state.backgroundTasks,
          { id: action.taskId, toolName: action.toolName, status: "running", startedAt: action.startedAt },
        ],
      };

    case "BG_TASK_COMPLETED":
      return {
        ...state,
        backgroundTasks: state.backgroundTasks.map((t) =>
          t.id === action.taskId ? { ...t, status: "completed" } : t
        ),
      };

    case "BG_TASK_CANCELLED":
      return {
        ...state,
        backgroundTasks: state.backgroundTasks.map((t) =>
          t.id === action.taskId ? { ...t, status: "cancelled" } : t
        ),
      };

    case "CONTEXT_USAGE_UPDATE":
      return {
        ...state,
        contextUsage: {
          tokens: action.tokens,
          contextWindow: action.contextWindow,
          percent: action.percent,
        },
      };

    case "COMPACTION_START":
      return {
        ...state,
        isCompacting: true,
      };

    case "COMPACTION_END":
      return {
        ...state,
        isCompacting: false,
      };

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

    case "SUBAGENT_START":
      return {
        ...state,
        activeSubagents: state.activeSubagents + 1,
      };

    case "SUBAGENT_END":
      return {
        ...state,
        activeSubagents: Math.max(0, state.activeSubagents - 1),
      };

    default:
      return state;
  }
}

/**
 * Extract background task ID from a tool result if it's a backgrounded result.
 * The wrapper returns: { content: [{ type: "text", text: JSON.stringify({ backgrounded: true, taskId, ... }) }] }
 */
function extractBackgroundTaskId(result: unknown): string | undefined {
  if (result == null || typeof result !== "object") return undefined;
  const obj = result as Record<string, unknown>;
  if (!Array.isArray(obj.content)) return undefined;
  for (const item of obj.content as Array<Record<string, unknown>>) {
    if (item.type === "text" && typeof item.text === "string") {
      try {
        const parsed = JSON.parse(item.text);
        if (parsed?.backgrounded === true && typeof parsed.taskId === "string") {
          return parsed.taskId;
        }
      } catch {
        // Not JSON, skip
      }
    }
  }
  return undefined;
}
