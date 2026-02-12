/**
 * Type definitions for the background tool execution system.
 */

export type BackgroundTaskStatus = "running" | "completed" | "error" | "cancelled";
export type BackgroundTriggerReason = "timeout" | "user";

export interface BackgroundTask {
  id: string;
  toolCallId: string;
  toolName: string;
  args: unknown;
  status: BackgroundTaskStatus;
  triggerReason: BackgroundTriggerReason;
  startedAt: number;
  completedAt?: number;
  result?: unknown;
  isError?: boolean;
}

export interface BackgroundTaskSummary {
  id: string;
  toolName: string;
  status: BackgroundTaskStatus;
  startedAt: number;
  completedAt?: number;
  durationMs?: number;
}

export type BackgroundEventType = "created" | "completed" | "cancelled";

export interface BackgroundEvent {
  type: BackgroundEventType;
  task: BackgroundTask;
}

export type BackgroundEventListener = (event: BackgroundEvent) => void;
