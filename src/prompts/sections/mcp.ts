/**
 * instrMCP usage instructions for the system prompt.
 * Includes proxy operations, concise mode, tool safety annotations, and resources.
 */

import type { ToolAnnotations } from "../../mcp/types.js";

export function buildMCPSection(
  mcpToolNames: string[],
  annotations?: Map<string, ToolAnnotations>,
  disabledTools?: Set<string>,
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
    "- `measureit_*` — Sweep measurements (1d, 2d, status, wait)",
    "- `database_*` — Data management (experiments, datasets, stats)",
    "- `mcp_*` — MCP resources (list, get)",
  ];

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
  lines.push("Always search for tools before calling. Always describe before first use.");

  return lines.join("\n");
}
