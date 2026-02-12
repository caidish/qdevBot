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

export type AssistantSegment =
  | { type: "thinking"; chunks: string[] }
  | { type: "text"; chunks: string[] }
  | { type: "tool"; tool: ToolExecution };

export interface UserMessageData {
  id: string;
  role: "user";
  text: string;
}

export interface ContextSection {
  title: string;
  summary: string;
  details: string[];
}

export interface SystemMessageData {
  id: string;
  role: "system";
  text: string;
  sections?: ContextSection[];
}

export interface AssistantMessageData {
  id: string;
  role: "assistant";
  /** Ordered segments for chronological turn-based rendering. */
  segments: AssistantSegment[];
  /** @deprecated Legacy field — use segments instead. Dual-written for backward compat. */
  textChunks: string[];
  /** @deprecated Legacy field — use segments instead. Dual-written for backward compat. */
  thinkingChunks: string[];
  /** @deprecated Legacy field — use segments instead. Dual-written for backward compat. */
  tools: ToolExecution[];
  isStreaming: boolean;
  startedAt?: number;
  completedAt?: number;
}

export type MessageData = UserMessageData | AssistantMessageData | SystemMessageData;

export interface TUIState {
  phase: SessionPhase;
  modelName: string;
  thinkingLevel: string;
  messages: MessageData[];
  currentAssistant: AssistantMessageData | null;
  error: string | null;
  tokenUsage: { input: number; output: number } | null;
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
  | { type: "USAGE_UPDATE"; input: number; output: number }
  | { type: "CLEAR_MESSAGES" }
  | { type: "SYSTEM_MESSAGE"; text: string; sections?: ContextSection[] };
