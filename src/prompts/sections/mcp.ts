/**
 * instrMCP usage instructions for the system prompt.
 */

export function buildMCPSection(mcpToolNames: string[]): string {
  const lines: string[] = [
    "## instrMCP Usage",
    "",
    "Use `instrmcp_call` to proxy tool calls to the instrMCP MCP server.",
    "Pass the tool name and arguments as JSON.",
    "",
    "### Tool Categories",
    "- **qcodes_*** — Instrument control (list, get_info, get, set, snapshot)",
    "- **notebook_*** — Jupyter control (execute_cell, get_variables, get_variable_value)",
    "- **measureit_*** — Sweep measurements (sweep1d, sweep2d, sweep0d)",
    "- **database_*** — Data management (initialize, get_runs, get_run_data)",
    "",
    "### Calling Convention",
    '```',
    "instrmcp_call({",
    '  tool_name: "qcodes_get_parameter",',
    '  arguments: { instrument: "dac", parameter: "ch01.voltage" }',
    "})",
    '```',
    "",
    "### Important",
    "- Always verify instrument connections before sweeping.",
    "- Use `qcodes_snapshot` to inspect station state.",
    "- Save data to database after measurements.",
  ];

  if (mcpToolNames.length > 0) {
    lines.push("");
    lines.push("### Discovered MCP Tools");
    for (const name of mcpToolNames) {
      lines.push(`- ${name}`);
    }
  }

  return lines.join("\n");
}
