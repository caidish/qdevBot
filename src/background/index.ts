/**
 * Background tool execution system.
 * Re-exports all public APIs.
 */

export type {
  BackgroundTask,
  BackgroundTaskStatus,
  BackgroundTaskSummary,
  BackgroundTriggerReason,
  BackgroundEvent,
  BackgroundEventType,
  BackgroundEventListener,
} from "./types.js";

export { BackgroundTaskManager } from "./manager.js";
export type { CreateTaskOptions } from "./manager.js";

export { BackgroundSignal } from "./signal.js";

export {
  wrapToolForBackground,
  wrapToolDefinitionForBackground,
} from "./wrapper.js";
