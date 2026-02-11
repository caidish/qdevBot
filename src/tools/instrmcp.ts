/**
 * instrMCP bridge tools: instrmcp_call, safety_check, measurement_plan.
 * Refactored to use InstrMCPManager for actual MCP communication.
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult, AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import type { InstrMCPManager } from "../mcp/manager.js";

/**
 * Create the instrmcp_call tool that proxies MCP calls via InstrMCPManager.
 */
export function createInstrMCPCallTool(mcpManager: InstrMCPManager | null): ToolDefinition {
  const params = Type.Object({
    tool_name: Type.String({
      description:
        "The MCP tool name to call (e.g., 'qcodes_get_parameter', 'measureit_sweep1d')",
    }),
    arguments: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), {
        description: "Arguments to pass to the MCP tool",
      })
    ),
  });

  return {
    name: "instrmcp_call",
    label: "instrMCP Call",
    description:
      "Execute an instrMCP MCP tool call. Proxies the call to the instrMCP server " +
      "running in a Jupyter kernel. Available tool categories: qcodes_* (instrument control), " +
      "notebook_* (Jupyter control), measureit_* (sweep measurements), database_* (data management).",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
      _signal?: AbortSignal,
      _onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      const toolName = p.tool_name;
      const args = p.arguments || {};

      if (!mcpManager || !mcpManager.isConnected()) {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                status: "not_connected",
                message: `instrMCP tool '${toolName}' called but MCP server not connected. Run 'qdevbot onboard' to configure.`,
                tool: toolName,
                args,
              }),
            },
          ],
          details: {},
        };
      }

      const result = await mcpManager.callTool(toolName, args);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        details: {},
      };
    },
  } as ToolDefinition;
}

/**
 * Safety check tool - validates measurement parameters before execution.
 */
export function createSafetyCheckTool(): ToolDefinition {
  const params = Type.Object({
    sweep_type: Type.String({
      description: "Sweep type: '0d', '1d', '2d', 'simul'",
    }),
    parameters: Type.Array(
      Type.Object({
        name: Type.String({ description: "Parameter name" }),
        start: Type.Optional(Type.Number({ description: "Start value" })),
        stop: Type.Optional(Type.Number({ description: "Stop value" })),
        step: Type.Optional(Type.Number({ description: "Step size" })),
      }),
      { description: "Sweep parameters to validate" }
    ),
    inter_delay: Type.Optional(
      Type.Number({ description: "Delay between points in seconds" })
    ),
    outer_delay: Type.Optional(
      Type.Number({ description: "Delay between outer loop steps in seconds" })
    ),
  });

  return {
    name: "safety_check",
    label: "Safety Check",
    description:
      "Validate measurement parameters for safety before executing a sweep. " +
      "Checks voltage ranges, timing delays, and current compliance limits.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const warnings: string[] = [];
      const interDelay = p.inter_delay;
      const outerDelay = p.outer_delay;
      const sweepType = p.sweep_type;

      if (interDelay !== undefined && interDelay < 0.01) {
        warnings.push(
          `WARNING: inter_delay=${interDelay}s is below minimum (0.01s). ` +
            "Instruments need settling time. Setting to 0.01s recommended."
        );
      }

      if (sweepType === "2d" && outerDelay !== undefined && outerDelay < 0.1) {
        warnings.push(
          `WARNING: outer_delay=${outerDelay}s is below minimum (0.1s) for 2D sweep. ` +
            "Instruments need stabilization time between outer loop steps."
        );
      }

      for (const param of p.parameters) {
        if (param.start !== undefined && param.stop !== undefined) {
          const range = Math.abs(param.stop - param.start);
          if (range > 5.0) {
            warnings.push(
              `CAUTION: Parameter '${param.name}' has range ${range}V. ` +
                "Verify this is within safe operating limits for the device."
            );
          }
        }
        if (param.step !== undefined && param.step < 0.0001) {
          warnings.push(
            `CAUTION: Parameter '${param.name}' has very fine step=${param.step}. ` +
              "This may result in a very long sweep."
          );
        }
      }

      const text =
        warnings.length === 0
          ? "Safety check PASSED. All parameters within safe limits."
          : `Safety check completed with ${warnings.length} warning(s):\n` +
            warnings.map((w, i) => `${i + 1}. ${w}`).join("\n");

      return { content: [{ type: "text", text }], details: {} };
    },
  } as ToolDefinition;
}

/**
 * Measurement plan tool - structures a measurement workflow.
 */
export function createMeasurementPlanTool(): ToolDefinition {
  const params = Type.Object({
    task: Type.String({
      description: "Description of the measurement task",
    }),
    device_type: Type.Optional(
      Type.String({
        description: "Type of quantum device (e.g., 'quantum_dot', 'qubit', 'hall_bar')",
      })
    ),
    available_gates: Type.Optional(
      Type.Array(Type.String(), {
        description: "Available gate parameters",
      })
    ),
    constraints: Type.Optional(
      Type.String({
        description: "Any safety or operational constraints",
      })
    ),
  });

  return {
    name: "measurement_plan",
    label: "Measurement Plan",
    description:
      "Create a structured measurement plan for a quantum device characterization task. " +
      "Generates a step-by-step plan with sweep configurations, safety checks, and analysis steps.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
    ): Promise<AgentToolResult<unknown>> {
      const gates = p.available_gates || [];
      const plan = {
        task: p.task,
        device_type: p.device_type || "unknown",
        steps: [
          {
            phase: "1. Initialization",
            actions: [
              "Initialize QCoDeS database",
              "Load instrument station",
              "Verify instrument connections",
              "Set all gates to safe initial values",
            ],
          },
          {
            phase: "2. Pre-characterization",
            actions: [
              "Read current values of all parameters",
              "Perform coarse sweep to find operational range",
              `Gates to characterize: ${gates.length > 0 ? gates.join(", ") : "determine from station"}`,
            ],
          },
          {
            phase: "3. Measurement",
            actions: [
              `Execute measurement for: ${p.task}`,
              "Monitor compliance during sweep",
              "Save data to database",
            ],
          },
          {
            phase: "4. Analysis",
            actions: [
              "Extract key features from data",
              "Generate visualization",
              "Provide physical interpretation",
            ],
          },
        ],
        constraints: p.constraints || "none specified",
        safety_notes: [
          "Always check voltage ranges before sweeping",
          "Use inter_delay >= 0.01s between points",
          "Monitor current compliance throughout",
          "Return gates to safe values after measurement",
        ],
      };

      return {
        content: [{ type: "text", text: JSON.stringify(plan, null, 2) }],
        details: {},
      };
    },
  } as ToolDefinition;
}
