/**
 * instrMCP usage instructions for the system prompt.
 * Includes proxy operations, concise mode, tool safety annotations, and resources.
 */

import type { ToolAnnotations, MCPToolInfo, InstrumentInventoryEntry } from "../../mcp/types.js";

const CORE_TOOL_NAMES = new Set([
  "measureit_sweep1d",
  "measureit_sweep2d",
  "notebook_add_cell",
  "notebook_execute_active_cell",
  "qcodes_get_parameter_values",
  "qcodes_instrument_info",
]);

function isCoreTool(name: string): boolean {
  return CORE_TOOL_NAMES.has(name) || name.startsWith("database_");
}

export function buildMCPSection(
  mcpToolNames: string[],
  annotations?: Map<string, ToolAnnotations>,
  disabledTools?: Set<string>,
  mcpToolSchemas: MCPToolInfo[] = [],
  instrumentInventory: InstrumentInventoryEntry[] = [],
  desktopObservability = false,
): string {
  const lines: string[] = [
    "## instrMCP",
    "",
    "Use `instrmcp` to interact with lab instruments via the instrMCP server.",
    "",
    "### Operations",
    "- `instrmcp({ status: true })` — Check connection and list tool categories",
    '- `instrmcp({ search: "keyword" })` — Find tools by name or description',
    '- `instrmcp({ describe: "tool_name" })` — Get tool parameters and schema',
    '- `instrmcp({ tool: "tool_name", args: {...} })` — Execute a tool',
    "- `instrmcp({ resources: true })` — List available resources (templates, examples)",
    '- `instrmcp({ resource_uri: "..." })` — Read a specific resource',
    "",
    "### Concise Mode",
    "Most instrMCP tools accept `detailed: false` (default) for compact output.",
    "Use `detailed: true` only when you need full schema or verbose results.",
    "When exploring, always use concise mode first.",
    "",
    "### Tool Categories",
    "- `qcodes_*` — Instrument control (info, parameters, values)",
    "- `notebook_*` — Jupyter control (cells, variables, execution)",
    "- `measureit_*` — Sweep measurements and status (Desktop does not expose `measureit_wait_for_sweep`)",
    "- `database_*` — Data management (experiments, datasets, stats)",
    "- `mcp_*` — MCP resources (list, get)",
    "",
    "### Reproducible measurement workflow",
    "Keep every measurement visible and reproducible in the Experiment notebook. By default, add the complete code with `notebook_add_cell` using `position: \"end\"`, then execute that new cell with `notebook_execute_active_cell` and wait for the user's Jupyter consent decision.",
    "Do not use `notebook_execute_code` as the normal execution path. It runs code directly on the kernel without adding a notebook cell, so its code and output are not visible in Notebook or Compact Flow.",
    "Use only current Station instruments and data explicitly produced or selected for the current Experiment. Do not load an unrelated historical database merely because it is discoverable.",
    "Never report commanded setpoints as measured readbacks. When the user asks for actual values, call each readable parameter after every set operation, store those returned values, and base plots and statistics on the returned values. Verify the requested final safe state with fresh readbacks before claiming completion.",
    "A declined Notebook consent rejects only that proposed execution. If the user explains what was wrong or supplies a correction, rewrite the cell to satisfy the corrected measurement goal and request consent again. Do not stop at explaining syntax, and do not claim the measurement completed unless the corrected cell actually ran and produced the requested data.",
    "For a short bounded measurement, ask at most one clarification round. Once the controlled parameters, range, step, requested readbacks, and final state are explicit, do not ask again whether to execute and do not demand an unrelated response channel. After one parameter/validator inspection and the required safety check, proceed to the visible Notebook cell and consent request.",
    "When a bounded scan has a small explicit point list and its requested responses are fresh readbacks of the controlled parameters themselves, use one direct visible Notebook loop with each set followed by a parameter read. Do not search for MeasureIt, SimulSweep, resource templates, or additional measurement channels for that case. Put final-state restoration and verification in `finally`.",
    "Treat the tools actually listed for this Session as authoritative. A direct parameter-write tool is not guaranteed: do not search repeatedly for `qcodes_set_parameter` when it is not listed. In that case, add a visible notebook cell and use the Station-bound QCoDeS parameter (`parameter.set(value)` or `parameter(value)`) under Jupyter consent; use `qcodes_get_parameter_values` for supported read-only multi-reads.",
    "Before starting any MeasureIt `Sweep1D`, `Sweep2D`, `SweepQueue`, or `SimulSweep`, import `ensure_qt` from `measureit.tools` and call `ensure_qt()` in the same visible notebook cell before `.start()` or `.run()`. Follow the matching MeasureIt resource template exactly; do not invent a callable sweep tool when the server exposes only a resource template.",
    "Never use `time.sleep()` to pace a measurement notebook. Use MeasureIt `inter_delay` and `outer_delay`, so timing, cancellation, and data capture remain lifecycle-controlled.",
    "After starting a sweep, monitor it with bounded `measureit_get_status` calls using `detailed: true`. Desktop does not expose `measureit_wait_for_sweep`. If progress and elapsed time remain at zero after two status checks while setpoints have moved, stop the stalled sweep, return controlled parameters to their safe values, and report the failure instead of polling indefinitely.",
    "For QCoDeS analysis in the packaged runtime, use `load_by_id(run_id)` without a `path` keyword. Inspect `dataset.get_parameter_data().keys()` before indexing; setpoints are normally nested under the dependent-parameter entry, so never guess the top-level key.",
    "If changing a selector makes a readout non-finite at a condition-specific boundary, do not reinterpret or discard the NaN. Choose a conservative shared interior setpoint, preflight both selector states there, and compare matched traces only after both reads are finite.",
    "A Station explicitly registered as simulated or virtual, with its resolved virtual safety provider, already has the applicable virtual acceptance basis. Do not demand a separate physical-lab compliance record for that Session. For a simple bounded experiment, execute it directly instead of delegating a planning subtask.",
    "Keep ordinary diagnostics visible too: use notebook cells rather than `notebook_execute_code` unless the notebook bridge has actually failed as described below.",
  ];

  if (desktopObservability) {
    lines.push(
      "",
      "### Live Measurement Dashboard",
      "This Desktop control kernel preloads `qdevbot_publish_observability(payload)`. Every measurement must publish its current bounded snapshot so progress and data appear automatically in the Measurement Dashboard. This is internal plumbing: let the user describe the physics only; never ask them for measurement IDs, source IDs, or channel strings.",
      "The required top-level envelope is exact: `qdevbot_publish_observability({\"measurements\": [measurement], \"outputs\": outputs})`. Never pass a measurement object directly. `measurement` contains `measurementId`, progress, `series`, and optional `map`; `outputs` is a separate top-level array and may be empty.",
      "Use one stable descriptive `measurementId`. Include `completed`, `total`, `unit`, `status`, and `series`, where each channel is an array of finite `{x, y}` points. The only valid statuses are `queued`, `running`, `completed`, `failed`, and `aborted`; never publish `error`. Publish after the first point, periodically during acquisition, and once more with `status: \"completed\"`; each call replaces the snapshot, so send the accumulated points rather than a delta.",
      "For a completed rectangular 2D scan, also include `map: {xChannel, yChannel, valueChannel, width, height, values}` with finite row-major values and exactly `width * height` entries. Keep a progress series while the grid is incomplete.",
      "Only include an output after its file exists under this Experiment's managed data directory. For Notebook-created files, use `experiment_data_dir = Path(qdevbot_database_path).resolve().parent`, derive `project_root = Path(qdevbot_database_path).resolve().parents[2]`, and publish `output_path.relative_to(project_root).as_posix()` as `relativePath`. `qdevbot_database_path` is preloaded; do not invent `qdevbot_project_root` or `qdevbot_experiment_id` globals.",
      "Every output is exactly `{outputId, measurementId, relativePath, sourceKind}`. Valid `sourceKind` values are `measureit`, `qdevbot`, and `instrmcp`; use `qdevbot` for a CSV or other file written directly by the Notebook. If Dashboard publication fails, keep the Notebook and saved data authoritative and report the publication failure separately instead of hiding it.",
    );
  }

  lines.push(
    "",
    "### If the notebook bridge stops responding",
    "`notebook_*` cell control (add_cell, execute_active_cell, apply_patch, move_cursor, positioned reads) runs through a live JupyterLab frontend bridge that can degrade mid-session: those calls start timing out or returning stale/`is_stale` data while the kernel and instruments stay reachable (`qcodes_*` still works).",
    "Only after two consecutive notebook frontend calls for the same operation time out or return stale data, treat the bridge as down and STOP retrying it — more add/execute/cursor calls will keep timing out, and re-executing the active cell only re-runs a stale one.",
    "Then recover bridge-free with `notebook_execute_code`: it executes a code string directly on the kernel. Tell the user that this emergency result is not yet saved in the notebook; when the frontend is healthy again, add a cell containing the exact executed code so the Experiment record is complete.",
    "Only if `notebook_execute_code` is also unavailable or fails, deliver the best supported, explicitly-caveated answer from what you CAN read — current `qcodes_get_parameter_values`/`qcodes_get_parameter_info`, prior sweep results, and `database_*`/`measureit_*` status — and state plainly that a fresh measurement could not be completed because the notebook execution channel was unavailable. A hedged partial conclusion beats a bare refusal.",
  );

  if (instrumentInventory.length > 0) {
    lines.push("");
    lines.push("### Station Instruments");
    for (const instr of instrumentInventory) {
      const type = instr.type ? ` (${instr.type})` : "";
      const params = formatParameterList(instr.parameters || []);
      lines.push(`- \`${instr.name}\`${type}${params}`);
    }
  }

  const coreTools = mcpToolSchemas.filter(
    (tool) => isCoreTool(tool.name) && !disabledTools?.has(tool.name),
  );
  const coreToolNames = new Set(coreTools.map((tool) => tool.name));
  const coreToolsWithoutSchemas = mcpToolNames.filter(
    (name) => isCoreTool(name) && !disabledTools?.has(name) && !coreToolNames.has(name),
  );
  if (coreTools.length > 0 || coreToolsWithoutSchemas.length > 0) {
    lines.push("");
    lines.push("### Preloaded Core Tools");
    lines.push("Call these directly with `instrmcp({ tool: \"tool_name\", args: {...} })`; no search/describe is needed first.");
    for (const tool of coreTools) {
      lines.push("");
      lines.push(`#### \`${tool.name}\``);
      if (tool.description) lines.push(tool.description);
      lines.push("Input schema:");
      lines.push("```json");
      lines.push(formatSchema(tool.inputSchema || {}));
      lines.push("```");
    }
    if (coreToolsWithoutSchemas.length > 0) {
      lines.push("");
      lines.push(`Core tools loaded without schemas: ${coreToolsWithoutSchemas.map((name) => `\`${name}\``).join(", ")}`);
    }
  }

  // Tool safety classification from annotations
  if (annotations && annotations.size > 0) {
    const readOnly: string[] = [];
    const destructive: string[] = [];

    for (const [name, ann] of annotations) {
      if (disabledTools?.has(name)) continue;
      if (ann.readOnlyHint) readOnly.push(name);
      if (ann.destructiveHint) destructive.push(name);
    }

    lines.push("");
    lines.push("### Tool Safety");
    if (readOnly.length > 0) {
      lines.push(`Read-only (safe to call freely): ${readOnly.join(", ")}`);
    }
    if (destructive.length > 0) {
      lines.push(`Destructive (require user confirmation): ${destructive.join(", ")}`);
    }
  }

  lines.push("");
  if (coreTools.length > 0 || coreToolsWithoutSchemas.length > 0) {
    lines.push("Use `search`/`describe` for long-tail tools or when a needed schema is not preloaded.");
  } else {
    lines.push("Search for tools before calling. Describe before first use.");
  }

  return lines.join("\n");
}

function formatParameterList(parameters: string[]): string {
  if (parameters.length === 0) return "";
  const maxParams = 12;
  const shown = parameters.slice(0, maxParams);
  const suffix = parameters.length > maxParams ? `, ... (+${parameters.length - maxParams} more)` : "";
  return `: ${shown.map((p) => `\`${p}\``).join(", ")}${suffix}`;
}

function formatSchema(schema: Record<string, unknown>): string {
  return JSON.stringify(schema, null, 2);
}
