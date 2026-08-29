/**
 * end_loop tool (Spec 1) — early-stop lever for bare loop mode.
 *
 * Callback pattern (like submit_result): when the model calls end_loop, the
 * callback fires and the driver's bare-loop policy returns stop → stopReason
 * = model_stop. Always registered; outside a /loop run the callback is simply
 * not read (the reminder/continuation prompt gates the model's awareness).
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";

export function createEndLoopTool(
  onEndLoop: (reason?: string) => void,
): ToolDefinition {
  const params = Type.Object({
    reason: Type.Optional(
      Type.String({
        description:
          "Optional one-line note on why the looped task is complete (for the log).",
      }),
    ),
  });

  return {
    name: "end_loop",
    label: "End Loop",
    description:
      "Stop the autonomous loop. Call this ONLY during a /loop run, when the " +
      "looped task is fully complete and no further iterations are needed. " +
      "Has no effect outside an active loop.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      onEndLoop(p.reason);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              acknowledged: true,
              message: "Loop will stop after this turn.",
            }),
          },
        ],
        details: {},
      };
    },
  } as ToolDefinition;
}
