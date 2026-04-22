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
  status: "running" | "completed" | "error" | "backgrounded";
  result?: unknown;
  startTime: number;
  endTime?: number;
  /** Set when status is "backgrounded" — the background task ID. */
  backgroundTaskId?: string;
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

export interface BackgroundTaskSummaryTUI {
  id: string;
  toolName: string;
  status: string;
  startedAt: number;
}

export interface ContextUsageTUI {
  tokens: number;
  contextWindow: number;
  percent: number;
}

export interface TUIState {
  phase: SessionPhase;
  modelName: string;
  thinkingLevel: string;
  messages: MessageData[];
  currentAssistant: AssistantMessageData | null;
  error: string | null;
  tokenUsage: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number } | null;
  backgroundTasks: BackgroundTaskSummaryTUI[];
  contextUsage: ContextUsageTUI | null;
  isCompacting: boolean;
  /** Number of currently running subagent delegations. */
  activeSubagents: number;
  /** Full session todo list. Used by TodoPanel and StatusBar. */
  todos: Array<{ content: string; status: string }>;
  /** Whether the persistent TodoPanel is collapsed (single-line summary). */
  panelCollapsed: boolean;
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
  | { type: "USAGE_UPDATE"; input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number }
  | { type: "CLEAR_MESSAGES" }
  | { type: "SYSTEM_MESSAGE"; text: string; sections?: ContextSection[] }
  | { type: "BG_TASK_CREATED"; taskId: string; toolName: string; startedAt: number }
  | { type: "BG_TASK_COMPLETED"; taskId: string }
  | { type: "BG_TASK_CANCELLED"; taskId: string }
  | { type: "CONTEXT_USAGE_UPDATE"; tokens: number; contextWindow: number; percent: number }
  | { type: "COMPACTION_START" }
  | { type: "COMPACTION_END" }
  | { type: "TODOS_UPDATED"; todos: Array<{ content: string; status: string }> }
  | { type: "PANEL_TOGGLED" }
  | { type: "SUBAGENT_START"; role: string; task: string; toolCallId: string }
  | { type: "SUBAGENT_END"; role: string; status: string; findingsCount: number; warningsCount: number; tokenUsage: string; toolCallId: string };
