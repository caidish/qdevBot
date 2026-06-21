/**
 * end_loop tool (Spec 1) — early-stop lever for bare loop mode.
 *
 * Callback pattern (like submit_result): when the model calls end_loop, the
 * callback fires and the driver sets its stop flag → stopReason = model_stop.
 *
 * P0 scaffolding stub. Implemented in P1.
 */

import type { ToolDefinition } from "@mariozechner/pi-coding-agent";

// eslint-disable-next-line @typescript-eslint/no-unused-vars
export function createEndLoopTool(_onEndLoop: () => void): ToolDefinition {
  throw new Error("createEndLoopTool is not implemented yet (P1).");
}
