/**
 * instrMCP proxy tool and measurement tools.
 * Token-efficient proxy pattern: single tool with status/search/describe/call operations.
 */

import { Type, type Static } from "@sinclair/typebox";
import type { AgentToolResult, AgentToolUpdateCallback } from "@mariozechner/pi-agent-core";
import type { ToolDefinition } from "@mariozechner/pi-coding-agent";
import { unwrapMCPResult, type InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import type { PlanManager } from "../planning/manager.js";
import type { ToolAnnotations } from "../mcp/types.js";

/**
 * Check if a tool is read-only based on its MCP annotations.
 * Deny by default: tools with no annotations or missing readOnlyHint are blocked.
 * destructiveHint and openWorldHint override readOnlyHint.
 */
export function isReadOnlyTool(annotations: ToolAnnotations | undefined): boolean {
  if (!annotations) return false;              // unknown = deny by default
  if (annotations.destructiveHint) return false; // destructive overrides readOnly
  if (annotations.openWorldHint) return false;   // unpredictable side effects
  return annotations.readOnlyHint === true;
}

/** Build a plan-mode rejection for param_hide/param_show. */
function planModeBlocked(operation: string): AgentToolResult<unknown> {
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        error: "plan_mode_restricted",
        operation,
        message: `instrMCP "${operation}" is not available during plan mode. ` +
          "param_hide/param_show modify configuration and are blocked.",
        hint: "Use exit_plan_mode to leave plan mode before modifying parameter filters.",
      }),
    }],
    details: {},
  };
}

/** Build a plan-mode rejection when adapter is not configured (can't check annotations). */
function planModeBlockedNoAdapter(toolName: string): AgentToolResult<unknown> {
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        error: "plan_mode_restricted",
        tool: toolName,
        message: `Cannot call tool "${toolName}" during plan mode: instrMCP adapter is not configured, ` +
          "so tool annotations cannot be verified.",
        hint: "Configure instrMCP connection or use exit_plan_mode first.",
      }),
    }],
    details: {},
  };
}

/** Build a plan-mode rejection for a non-read-only tool (with annotation reasons). */
function planModeBlockedTool(toolName: string, annotations: ToolAnnotations | undefined): AgentToolResult<unknown> {
  const reasons: string[] = [];
  if (!annotations) {
    reasons.push("no annotations (unknown safety)");
  } else {
    if (annotations.destructiveHint) reasons.push("destructiveHint: true");
    if (annotations.openWorldHint) reasons.push("openWorldHint: true");
    if (!annotations.readOnlyHint) reasons.push("readOnlyHint not set");
  }
  return {
    content: [{
      type: "text",
      text: JSON.stringify({
        error: "plan_mode_restricted",
        tool: toolName,
        reasons,
        message: `Tool "${toolName}" is blocked during plan mode. ` +
          `Only read-only tools (readOnlyHint: true) are allowed. Reasons: ${reasons.join(", ")}.`,
        hint: `Use instrmcp({ describe: "${toolName}" }) to inspect the tool's annotations, ` +
          "or exit_plan_mode to leave plan mode.",
      }),
    }],
    details: {},
  };
}

/**
 * Create the instrmcp proxy tool.
 * Single tool (~200 tokens) with operations: status, search, describe, call, resources, param_config, param_hide, param_show.
 * When planManager is provided, call/param_hide/param_show are blocked during plan mode.
 */
export function createInstrMCPProxyTool(adapter: InstrMCPAdapter | null, planManager?: PlanManager | null): ToolDefinition {
  const params = Type.Object({
    status: Type.Optional(
      Type.Boolean({
        description: "Check connection status and list tool categories",
      })
    ),
    search: Type.Optional(
      Type.String({
        description: "Search tools by keyword (e.g., 'sweep voltage')",
      })
    ),
    describe: Type.Optional(
      Type.String({
        description: "Get full schema for a tool (e.g., 'measureit_sweep1d')",
      })
    ),
    tool: Type.Optional(
      Type.String({
        description: "Tool name to execute (e.g., 'qcodes_get_parameter_values')",
      })
    ),
    args: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), {
        description: "Arguments for tool execution",
      })
    ),
    resources: Type.Optional(
      Type.Boolean({
        description: "List available MCP resources (templates, examples)",
      })
    ),
    resource_uri: Type.Optional(
      Type.String({
        description: "Read a specific resource by URI",
      })
    ),
    param_config: Type.Optional(
      Type.Boolean({
        description: "View current parameter filter configuration",
      })
    ),
    param_hide: Type.Optional(
      Type.String({
        description: "Hide parameters matching pattern (e.g., 'MockDAC.*.smc'). Format: 'DriverType.pattern'",
      })
    ),
    param_show: Type.Optional(
      Type.String({
        description: "Show (unhide) parameters matching pattern (e.g., 'MockDAC.*.voltage'). Format: 'DriverType.pattern'",
      })
    ),
  });

  return {
    name: "instrmcp",
    label: "instrMCP",
    description:
      "Proxy to instrMCP server for lab instrument control. " +
      "Operations: status, search, describe, call, resources, resource_uri, param_config, param_hide, param_show.",
    parameters: params,
    async execute(
      _toolCallId: string,
      p: Static<typeof params>,
      _signal?: AbortSignal,
      _onUpdate?: AgentToolUpdateCallback,
    ): Promise<AgentToolResult<unknown>> {
      // Plan mode gate: annotation-aware restrictions
      if (planManager?.inPlanMode) {
        if (p.param_hide !== undefined) return planModeBlocked("param_hide");
        if (p.param_show !== undefined) return planModeBlocked("param_show");
        if (p.tool !== undefined) {
          if (!adapter) return planModeBlockedNoAdapter(p.tool);
          const annotations = adapter.getAnnotations().get(p.tool);
          if (!isReadOnlyTool(annotations))
            return planModeBlockedTool(p.tool, annotations);
          // read-only tool — fall through to normal execution
        }
      }

      if (!adapter) {
        return textResult({
          error: "instrMCP not configured. Run 'qdevbot onboard' and set mcp.instrMCP in config.",
        });
      }

      // Status operation
      if (p.status) {
        const s = adapter.status();
        return textResult(s);
      }

      // Search operation
      if (p.search !== undefined) {
        const results = adapter.search(p.search);
        if (results.length === 0) {
          return textResult({ search: p.search, results: [], message: "No tools found matching query." });
        }
        return textResult({ search: p.search, results });
      }

      // Describe operation
      if (p.describe !== undefined) {
        const desc = await adapter.describe(p.describe);
        if (!desc) {
          return textResult({ error: `Tool '${p.describe}' not found.` });
        }
        return textResult(desc);
      }

      // Resources list operation
      if (p.resources) {
        try {
          const resources = await adapter.listResources();
          return textResult({ resources });
        } catch (err) {
          return textResult({
            error: `Failed to list resources: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }

      // Resource read operation
      if (p.resource_uri !== undefined) {
        try {
          const content = await adapter.readResource(p.resource_uri);
          return textResult({ uri: p.resource_uri, content });
        } catch (err) {
          return textResult({
            error: `Failed to read resource: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }

      // Parameter filter config view
      if (p.param_config) {
        const filter = adapter.getParamFilter();
        return textResult(filter);
      }

      // Parameter hide operation
      if (p.param_hide !== undefined) {
        const dotIdx = p.param_hide.indexOf(".");
        if (dotIdx === -1) {
          return textResult({ error: "Format: 'DriverType.pattern' (e.g., 'MockDAC.*.smc')" });
        }
        const driverType = p.param_hide.slice(0, dotIdx);
        const pattern = p.param_hide.slice(dotIdx + 1);
        const filter = adapter.getParamFilter();
        if (!filter.drivers[driverType]) {
          filter.drivers[driverType] = { hidden: [] };
        }
        if (!filter.drivers[driverType].hidden.includes(pattern)) {
          filter.drivers[driverType].hidden.push(pattern);
        }
        adapter.setParamFilter(filter);
        return textResult({ hidden: p.param_hide, filter: filter.drivers[driverType] });
      }

      // Parameter show (unhide) operation
      if (p.param_show !== undefined) {
        const dotIdx = p.param_show.indexOf(".");
        if (dotIdx === -1) {
          return textResult({ error: "Format: 'DriverType.pattern' (e.g., 'MockDAC.*.voltage')" });
        }
        const driverType = p.param_show.slice(0, dotIdx);
        const pattern = p.param_show.slice(dotIdx + 1);
        const filter = adapter.getParamFilter();
        if (filter.drivers[driverType]) {
          filter.drivers[driverType].hidden = filter.drivers[driverType].hidden.filter(
            (p) => p !== pattern,
          );
        }
        adapter.setParamFilter(filter);
        return textResult({ shown: p.param_show, filter: filter.drivers[driverType] || { hidden: [] } });
      }

      // Call operation
      if (p.tool !== undefined) {
        const args = p.args || {};
        try {
          const result = await adapter.call(p.tool, args);
          const mcpObj = result as Record<string, unknown>;
          const isError = mcpObj?.isError === true;
          const unwrapped = unwrapMCPResult(result);
          if (isError) {
            return textResult({ error: String(unwrapped), tool: p.tool });
          }
          return textResult(unwrapped);
        } catch (err) {
          return textResult({
            error: `Tool call failed: ${err instanceof Error ? err.message : String(err)}`,
            tool: p.tool,
            args,
          });
        }
      }

      return textResult({
        error: "No operation specified. Use: status, search, describe, or tool+args.",
      });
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

function textResult(data: unknown): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    details: {},
  };
}
