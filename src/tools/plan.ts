/**
 * enter_plan_mode tool — allows the agent to enter plan mode for complex tasks.
 *
 * Inspired by Claude Code's EnterPlanMode: the agent proactively calls this tool
 * when it detects a task that benefits from planning before execution.
 * Plan mode restricts the agent to read-only exploration and plan writing.
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { PlanManager } from "../planning/manager.js";

const PLAN_MODE_INSTRUCTIONS = `You are now in **plan mode**. Your goal is to explore the current state, understand the task requirements, and produce a detailed plan before making any changes.

## Rules in plan mode
1. **Read-only**: Do NOT use edit, write, or bash. Use read, memory_search, and instrmcp.
   - Always available: status, search, describe, resources, resource_uri, param_config
   - Tool calls: ONLY read-only tools allowed (those with readOnlyHint annotation,
     e.g., qcodes_instrument_info, qcodes_get_parameter_values, database_list_experiments).
     Destructive or unknown tools are blocked.
   - param_hide/param_show: blocked (they modify configuration)
2. **Explore first**: Use instrmcp to read instrument states (qcodes_instrument_info,
   qcodes_get_parameter_values), check database contents (database_list_experiments),
   review safety boundaries, and understand the current experimental setup.
3. **Ask if unclear**: If the task has ambiguities that cannot be resolved by exploration, ask the user for clarification.
4. **Write the plan**: Update the plan file with your findings and proposed approach. Include:
   - Current state summary (instruments, parameters, safety boundaries)
   - Proposed measurement steps (with specific parameter values)
   - Safety checks required before each step
   - Expected outcomes and decision points
   - Rollback actions if something goes wrong
5. **Call exit_plan_mode** when the plan is complete and ready for user review.

## Plan structure
Your plan should be detailed enough that it could be executed step-by-step without additional decisions. Include specific instrument names, parameter values, sweep ranges, and timing.`;

export function createEnterPlanModeTool(planManager: PlanManager): ToolDefinition {
  const params = Type.Object({
    task: Type.String({
      description:
        "Description of the task that needs planning. Be specific about what measurement " +
        "or device operation you intend to perform.",
    }),
    reason: Type.Optional(
      Type.String({
        description:
          "Why planning is beneficial for this task (e.g., 'multi-step measurement with safety implications').",
      })
    ),
  });

  return {
    name: "enter_plan_mode",
    label: "Enter Plan Mode",
    description:
      "Enter plan mode for complex measurement tasks that benefit from exploration and " +
      "planning before execution. Use this when a task involves: (1) multi-step measurements " +
      "with dependencies, (2) safety-critical operations near device limits, (3) new device " +
      "characterization with unknown parameter ranges, (4) complex sweep configurations, or " +
      "(5) tasks where mistakes could damage the device. Plan mode restricts you to read-only " +
      "operations until the plan is approved.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      // Already in plan mode?
      if (planManager.inPlanMode) {
        const current = planManager.currentPlan;
        return ok({
          status: "already_in_plan_mode",
          plan_id: current?.id,
          plan_file: current?.filePath,
          message: "Already in plan mode. Continue working on the current plan or call exit_plan_mode first.",
        });
      }

      const plan = planManager.enterPlanMode(p.task, undefined);

      return ok({
        status: "plan_mode_active",
        plan_id: plan.id,
        plan_file: plan.filePath,
        instructions: PLAN_MODE_INSTRUCTIONS,
        task: p.task,
        reason: p.reason || "Complex task requiring planning",
      });
    },
  };
}

export function createExitPlanModeTool(planManager: PlanManager): ToolDefinition {
  const params = Type.Object({
    approved: Type.Optional(
      Type.Boolean({
        description:
          "Whether the plan is complete and ready for execution. " +
          "Set to false to abandon the plan. Default: true.",
      })
    ),
    summary: Type.Optional(
      Type.String({
        description: "Brief summary of the plan for the user to review.",
      })
    ),
  });

  return {
    name: "exit_plan_mode",
    label: "Exit Plan Mode",
    description:
      "Exit plan mode after the plan is complete. The plan file will be preserved " +
      "for reference during execution. Call this when your plan is detailed enough " +
      "to execute step-by-step, or set approved=false to abandon the plan.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      if (!planManager.inPlanMode) {
        return ok({
          status: "not_in_plan_mode",
          message: "Not currently in plan mode. Use enter_plan_mode first.",
        });
      }

      const approved = p.approved !== false; // default true
      const plan = planManager.exitPlanMode(approved);

      if (!plan) {
        return ok({ status: "error", message: "Failed to exit plan mode." });
      }

      if (approved) {
        return ok({
          status: "plan_approved",
          plan_id: plan.id,
          plan_file: plan.filePath,
          summary: p.summary || "Plan approved. You may now execute the plan.",
          message:
            "Plan mode exited. You now have full tool access. " +
            "Execute the plan step-by-step. Reference the plan file if needed: " +
            plan.filePath,
        });
      }

      return ok({
        status: "plan_abandoned",
        plan_id: plan.id,
        message: "Plan abandoned. You may proceed without a formal plan.",
      });
    },
  };
}

function ok(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data) }],
    details: {},
  };
}
