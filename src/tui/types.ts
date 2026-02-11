/**
 * Type definitions for the qdevBot TUI.
 */

export type SessionPhase =
  | "initializing"
  | "ready"
  | "streaming"
  | "tool_executing"
  | "error"
  | "disposed";

export interface ToolExecution {
  id: string;
  toolName: string;
  args: unknown;
  status: "running" | "completed" | "error";
  result?: unknown;
  startTime: number;
  endTime?: number;
}

export interface UserMessageData {
  id: string;
  role: "user";
  text: string;
}

export interface AssistantMessageData {
  id: string;
  role: "assistant";
  textChunks: string[];
  thinkingChunks: string[];
  tools: ToolExecution[];
  isStreaming: boolean;
}

export type MessageData = UserMessageData | AssistantMessageData;

export interface TUIState {
  phase: SessionPhase;
  modelName: string;
  thinkingLevel: string;
  messages: MessageData[];
  currentAssistant: AssistantMessageData | null;
  error: string | null;
}

export type TUIAction =
  | { type: "SESSION_READY"; modelName: string; thinkingLevel: string }
  | { type: "USER_PROMPT"; text: string }
  | { type: "STREAM_START" }
  | { type: "TEXT_DELTA"; delta: string }
  | { type: "THINKING_DELTA"; delta: string }
  | { type: "TOOL_START"; toolCallId: string; toolName: string; args: unknown }
  | { type: "TOOL_UPDATE"; toolCallId: string; partialResult: unknown }
  | { type: "TOOL_END"; toolCallId: string; result: unknown; isError: boolean }
  | { type: "AGENT_END" }
  | { type: "SESSION_ERROR"; error: string }
  | { type: "CLEAR_MESSAGES" }
  | { type: "SYSTEM_MESSAGE"; text: string };
