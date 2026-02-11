/**
 * Tooling section: lists available tools for the system prompt.
 */

import type { PromptBuildContext } from "../types.js";

export function buildToolingSection(ctx: PromptBuildContext): string {
  const lines: string[] = ["## Available Tools"];

  // Base file tools
  if (ctx.activeTools.length > 0) {
    lines.push("");
    lines.push("### File & System Tools");
    for (const name of ctx.activeTools) {
      switch (name) {
        case "read":
          lines.push("- **read** — Read file contents (with optional offset/limit for large files)");
          break;
        case "bash":
          lines.push("- **bash** — Execute shell commands (conda instrMCPdev environment)");
          break;
        case "edit":
          lines.push("- **edit** — Edit files with exact string replacement");
          break;
        case "write":
          lines.push("- **write** — Write or overwrite file contents");
          break;
        case "grep":
          lines.push("- **grep** — Search file contents with regex patterns");
          break;
        case "find":
          lines.push("- **find** — Find files by glob pattern");
          break;
        default:
          lines.push(`- **${name}**`);
          break;
      }
    }
  }

  // MCP tools
  if (ctx.mcpToolNames.length > 0) {
    lines.push("");
    lines.push("### instrMCP Tools (via instrmcp_call)");
    for (const name of ctx.mcpToolNames) {
      lines.push(`- ${name}`);
    }
  }

  // Custom tools (always present when instrMCP is configured)
  lines.push("");
  lines.push("### Domain Tools");
  lines.push("- **instrmcp_call** — Proxy MCP tool calls to instrMCP server");
  lines.push("- **safety_check** — Validate measurement parameters before execution");
  lines.push("- **measurement_plan** — Structure a measurement workflow");
  lines.push("- **memory_save** — Save information to persistent categorized memory");
  lines.push("- **memory_search** — Search past memories by keyword (FTS5 full-text search)");

  return lines.join("\n");
}
