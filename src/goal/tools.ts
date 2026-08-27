/**
 * Goal model tools (Spec 2):
 *   - update_goal(status) — the model's single stop lever on the current goal.
 *   - enqueue_goal(objective) — register follow-up work (added in P5).
 *   - set_goal_budget(...) — set the current goal's budget; the model converts
 *     human units (2B tokens, 30h) to the base units this tool takes.
 *
 * Always registered but no-op with a clear message when no goal is active.
 * Callback pattern (like submit_result): the callback updates GoalStore + sets
 * the controller's pending status, which the driver reads at the turn boundary.
 *
 * See: docs/superpowers/specs/2026-06-22-loop-goal-mode-spec.html#goal-tools
 */

import { Type, type Static } from "typebox";
import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { GoalBudgetLimits, GoalStatus } from "./store.js";

/** Result of an update_goal callback. */
export interface UpdateGoalOutcome {
  ok: boolean;
  message: string;
}

/**
 * update_goal — status enum only (the model explains itself in its reply). The
 * driver reads the resulting status at the turn boundary and stops or continues.
 */
export function createUpdateGoalTool(
  onUpdate: (status: GoalStatus) => UpdateGoalOutcome,
): ToolDefinition {
  const params = Type.Object({
    status: Type.Union(
      [
        Type.Literal("active"),
        Type.Literal("complete"),
        Type.Literal("paused"),
        Type.Literal("blocked"),
      ],
      {
        description:
          "Lifecycle status for the current goal: 'complete' when fully achieved " +
          "and verified; 'blocked' when it cannot proceed (explain why in your reply); " +
          "'paused' to hold; 'active' to resume.",
      },
    ),
  });

  return {
    name: "update_goal",
    label: "Update Goal",
    description:
      "Set the lifecycle status of the CURRENT goal. Call with status='complete' " +
      "the moment the objective is achieved and verified, or status='blocked' if it " +
      "cannot be achieved. Only effective during an active /goal run.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const outcome = onUpdate(p.status as GoalStatus);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              acknowledged: outcome.ok,
              message: outcome.message,
            }),
          },
        ],
        details: {},
      };
    },
  } as ToolDefinition;
}

/**
 * enqueue_goal — the model registers discovered follow-up work. Bounded by a
 * spawn cap (max enqueues per run + max queue length); over-cap returns a clear
 * refusal so the model stops spawning. Only meaningful during an active /goal run.
 */
export function createEnqueueGoalTool(
  onEnqueue: (objective: string) => UpdateGoalOutcome,
): ToolDefinition {
  const params = Type.Object({
    objective: Type.String({
      description:
        "A concise objective for a follow-up goal to pursue after the current goal completes.",
    }),
  });

  return {
    name: "enqueue_goal",
    label: "Enqueue Goal",
    description:
      "Register a follow-up goal to pursue after the current goal completes. Use sparingly for " +
      "genuinely distinct follow-up work you discover. Subject to a spawn cap — over the limit it " +
      "is refused.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const outcome = onEnqueue(p.objective);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              acknowledged: outcome.ok,
              message: outcome.message,
            }),
          },
        ],
        details: {},
      };
    },
  } as ToolDefinition;
}

/**
 * set_goal_budget — set/adjust the CURRENT goal's hard budget. The tool takes
 * BASE UNITS; the model is responsible for converting any human expression the
 * user gives into them (e.g. "2B tokens" → 2000000000, "30h" → 108000000 ms).
 * Omitted axes are left unchanged. No-op with a clear message when no goal exists.
 */
export function createSetGoalBudgetTool(
  onSetBudget: (limits: GoalBudgetLimits) => UpdateGoalOutcome,
): ToolDefinition {
  const params = Type.Object({
    turnBudget: Type.Optional(
      Type.Number({
        description: "Max number of continuation turns (a plain integer count, no unit).",
      }),
    ),
    tokenBudget: Type.Optional(
      Type.Number({
        description:
          "Max tokens, as a RAW token count. Convert human units yourself: " +
          "500k → 500000, 1.5M → 1500000, 2B → 2000000000.",
      }),
    ),
    wallClockBudgetMs: Type.Optional(
      Type.Number({
        description:
          "Max active wall-clock time in MILLISECONDS. Convert human durations yourself: " +
          "90s → 90000, 30m → 1800000, 30h → 108000000.",
      }),
    ),
  });

  return {
    name: "set_goal_budget",
    label: "Set Goal Budget",
    description:
      "Set or adjust the CURRENT goal's hard budget. Pass values in base units (turns / " +
      "raw tokens / milliseconds) — convert any human expression the user gives (e.g. '2B " +
      "tokens', '30h') into those base units yourself. Include only the axes the user " +
      "specified; omitted axes are left unchanged.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const limits: GoalBudgetLimits = {};
      if (typeof p.turnBudget === "number") limits.turnBudget = p.turnBudget;
      if (typeof p.tokenBudget === "number") limits.tokenBudget = p.tokenBudget;
      if (typeof p.wallClockBudgetMs === "number") limits.wallClockBudgetMs = p.wallClockBudgetMs;
      const outcome = onSetBudget(limits);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              acknowledged: outcome.ok,
              message: outcome.message,
            }),
          },
        ],
        details: {},
      };
    },
  } as ToolDefinition;
}
