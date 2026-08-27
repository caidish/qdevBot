/**
 * Tooling section: lists available tools for the system prompt.
 */

import type { PromptBuildContext } from "../types.js";

export function buildToolingSection(ctx: PromptBuildContext): string {
  const lines: string[] = ["## Available Tools"];

  // Base file tools (in baseToolsOverride)
  if (ctx.activeTools.length > 0) {
    lines.push("");
    lines.push("### File & System Tools");
    for (const name of ctx.activeTools) {
      switch (name) {
        case "read":
          lines.push(
            "- **read** — Read file contents with line numbers. Use start_line/end_line for large files. Returns image base64 for PNG/JPG/PDF.",
          );
          break;
        case "bash":
          lines.push("- **bash** — Execute shell commands (conda instrMCPdev environment).");
          break;
        case "write":
          lines.push("- **write** — Write or overwrite full file contents (use patch for in-place edits).");
          break;
        default:
          lines.push(`- **${name}**`);
          break;
      }
    }
  }

  // File-ergonomics custom tools (Phase 1)
  lines.push("");
  lines.push("### File Editing & Search");
  lines.push(
    "- **patch** — Edit a file by replacing exact text. " +
      "Errors if old_string is ambiguous (set replace_all=true). " +
      "Falls back to whitespace/EOL-tolerant matching when exact match fails. " +
      "Example: `patch({ file_path: 'src/foo.ts', old_string: 'const x = 1', new_string: 'const x = 2' })`",
  );
  lines.push(
    "- **multi_patch** — Apply multiple edits to one file atomically. " +
      "If any edit fails to match, none are written. Use this when several changes in the same file must succeed together.",
  );
  lines.push(
    "- **fs_search** — Regex search across files (ripgrep). " +
      "Default returns content with line numbers. Modes: 'content', 'files_with_matches', 'count'. " +
      "Supports glob filter, type filter ('ts', 'py'), context lines. " +
      "Example: `fs_search({ pattern: 'createSession', glob: '**/*.ts' })`",
  );
  lines.push(
    "- **find_files** — List files by glob. Honors .gitignore by default. " +
      "Use this for 'where are the X files?' rather than searching content. " +
      "Example: `find_files({ pattern: '**/*.test.ts' })`",
  );
  lines.push("");
  lines.push(
    "Always use **patch** instead of write for in-place edits — patch preserves the rest of the file and validates after writing.",
  );

  // Custom domain tools
  lines.push("");
  lines.push("### Domain Tools");
  lines.push("- **instrmcp** — Proxy to instrMCP server (status/search/describe/call operations).");
  lines.push("- **station_onboard** — Inspect legacy Python hardware source and persist a reviewed non-Desktop Station adapter; SG384 control onboarding starts with readbacks only and never invents setters.");
  lines.push("- **safety_check** — Validate measurement parameters before execution.");
  lines.push("- **measurement_plan** — Structure a measurement workflow.");
  lines.push("- **memory_save** — Save information to persistent categorized memory.");
  lines.push("- **memory_search** — Search past memories by keyword (FTS5 full-text search).");
  lines.push("- **check_background** — Check status of background tasks, list all, or wait for completion.");
  lines.push("- **todo_write** — Track genuinely multi-step work. Do not create a todo list for a short bounded measurement.");
  lines.push("- **todo_read** — View the current todo list (useful after compaction or a subagent call).");

  if (ctx.hasDelegate) {
    lines.push("- **delegate** — Delegate a task to a specialized subagent (scout/worker/analyst/planner).");
    lines.push("");
    lines.push("### Delegation");
    lines.push("Use `delegate` only when an independent specialist is genuinely needed. Execute short bounded measurements directly.");
    lines.push("- **scout**: Explore instruments, discover parameters, query databases (read-only MCP access).");
    lines.push("- **worker**: Execute measurements safely with full instrument access (own MCP session).");
    lines.push("- **analyst**: Analyze data with Python, create plots, extract insights (read-only MCP).");
    lines.push("- **planner**: Design measurement plans, analyze safety constraints (read-only MCP).");
    lines.push("Subagents run in isolation with bounded context (200k tokens, 100 turns).");
    lines.push("They return structured results via `submit_result` tool. Full transcript saved to disk.");
    lines.push("Long-running delegates (e.g., worker sweeps) automatically background after timeout.");
  }

  // Planning workflow
  lines.push("");
  lines.push("### Planning Workflow");
  lines.push("For a short bounded measurement with known Station parameters, do not delegate or create a durable plan.");
  lines.push("Inspect the relevant live values and limits, run the safety check, write one clear Notebook cell, execute it, and report the result.");
  lines.push("For strategic plans (multi-step measurements, safety-critical operations, new device characterization),");
  lines.push("use `delegate(role=\"planner\", task=\"<task>\")` to spawn the planner subagent. The planner has read-only");
  lines.push("MCP access, validates safety, and writes a versioned plan file to `plans/{date}-{slug}-v1.md`. Read the");
  lines.push("returned plan and execute it step-by-step, tracking progress with `todo_write`.");
  lines.push("For genuinely multi-step session work, call `todo_write` directly. Pending items trigger an automatic reminder");
  lines.push("at the start of subsequent turns; mark `completed` as you finish or `cancelled` if no longer relevant.");

  // Background tool execution
  lines.push("");
  lines.push("### Background Tool Execution");
  lines.push("Long-running tool calls (instrmcp measurements, bash commands) automatically move to background");
  lines.push("after a timeout (instrmcp: 60s, bash: 120s). The user can also press Ctrl+B to move a tool to");
  lines.push("background manually. When this happens:");
  lines.push("1. You receive a result with `backgrounded: true` and a `taskId` (e.g., `bg-001`)");
  lines.push("2. The real execution continues in the background — do NOT re-run the same tool call");
  lines.push("3. Continue working on other tasks while waiting");
  lines.push("4. Use `check_background({ task_id: \"bg-001\" })` to check status");
  lines.push("5. Use `check_background({ task_id: \"bg-001\", wait: true })` to block until done");
  lines.push("6. Use `check_background({ list: true })` to see all background tasks");

  return lines.join("\n");
}
