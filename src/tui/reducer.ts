/**
 * State reducer for qdevBot TUI.
 * All state transitions are handled here via useReducer.
 */

import type { TUIState, TUIAction, AssistantMessageData } from "./types.js";

let messageCounter = 0;

function newAssistantMessage(): AssistantMessageData {
  return {
    id: `assistant-${++messageCounter}`,
    role: "assistant",
    textChunks: [],
    thinkingChunks: [],
    tools: [],
    isStreaming: true,
  };
}

export const initialState: TUIState = {
  phase: "initializing",
  modelName: "",
  thinkingLevel: "",
  messages: [],
  currentAssistant: null,
  error: null,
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
      };
    }

    case "TEXT_DELTA": {
      if (!state.currentAssistant) {
        const msg = newAssistantMessage();
        msg.textChunks.push(action.delta);
        return { ...state, phase: "streaming", currentAssistant: msg };
      }
      return {
        ...state,
        currentAssistant: {
          ...state.currentAssistant,
          textChunks: [...state.currentAssistant.textChunks, action.delta],
        },
      };
    }

    case "THINKING_DELTA": {
      if (!state.currentAssistant) {
        const msg = newAssistantMessage();
        msg.thinkingChunks.push(action.delta);
        return { ...state, phase: "streaming", currentAssistant: msg };
      }
      return {
        ...state,
        currentAssistant: {
          ...state.currentAssistant,
          thinkingChunks: [...state.currentAssistant.thinkingChunks, action.delta],
        },
      };
    }

    case "TOOL_START": {
      if (!state.currentAssistant) {
        const msg = newAssistantMessage();
        msg.tools.push({
          id: action.toolCallId,
          toolName: action.toolName,
          args: action.args,
          status: "running",
          startTime: Date.now(),
        });
        return { ...state, phase: "tool_executing", currentAssistant: msg };
      }
      return {
        ...state,
        phase: "tool_executing",
        currentAssistant: {
          ...state.currentAssistant,
          tools: [
            ...state.currentAssistant.tools,
            {
              id: action.toolCallId,
              toolName: action.toolName,
              args: action.args,
              status: "running",
              startTime: Date.now(),
            },
          ],
        },
      };
    }

    case "TOOL_UPDATE": {
      if (!state.currentAssistant) return state;
      return {
        ...state,
        currentAssistant: {
          ...state.currentAssistant,
          tools: state.currentAssistant.tools.map((t) =>
            t.id === action.toolCallId
              ? { ...t, result: action.partialResult }
              : t
          ),
        },
      };
    }

    case "TOOL_END": {
      if (!state.currentAssistant) return state;
      const tools = state.currentAssistant.tools.map((t) =>
        t.id === action.toolCallId
          ? {
              ...t,
              status: action.isError ? ("error" as const) : ("completed" as const),
              result: action.result,
              endTime: Date.now(),
            }
          : t
      );
      const anyRunning = tools.some((t) => t.status === "running");
      return {
        ...state,
        phase: anyRunning ? "tool_executing" : "streaming",
        currentAssistant: {
          ...state.currentAssistant,
          tools,
        },
      };
    }

    case "AGENT_END": {
      if (!state.currentAssistant) {
        return { ...state, phase: "ready" };
      }
      // Force-complete any tools still marked "running" (safety net)
      const finalTools = state.currentAssistant.tools.map((t) =>
        t.status === "running"
          ? { ...t, status: "completed" as const, endTime: Date.now() }
          : t
      );
      const finalized: AssistantMessageData = {
        ...state.currentAssistant,
        tools: finalTools,
        isStreaming: false,
      };
      return {
        ...state,
        phase: "ready",
        messages: [...state.messages, finalized],
        currentAssistant: null,
      };
    }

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
          { id: `user-${++messageCounter}`, role: "user", text: action.text },
        ],
      };

    default:
      return state;
  }
}
