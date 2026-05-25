/**
 * Displays a tool execution with Claude Code-style informative summaries.
 * Compact mode (default): header line + result summary + optional diff preview.
 * Expanded mode (ctrl+t): full args + result output.
 */

import React, { useMemo, useContext } from "react";
import { Text, Box } from "ink";
import { Spinner } from "@inkjs/ui";
import figures from "figures";
import cliTruncate from "cli-truncate";
import { theme } from "../theme.js";
import type { ToolExecution } from "../types.js";
import { TodoInline, PlanInline } from "../../planning/index.js";
import { WorkspaceDirContext } from "../App.js";

interface ToolPanelProps {
  tool: ToolExecution;
  expanded?: boolean;
}

const MAX_RESULT_LINES = 8;
const MAX_DIFF_LINES = 3;

// ── Utility helpers ──

function basename(filePath: string): string {
  const parts = filePath.replace(/\\/g, "/").split("/");
  return parts[parts.length - 1] || filePath;
}

function getPath(args: unknown): string {
  if (args == null || typeof args !== "object" || Array.isArray(args)) return "";
  const obj = args as Record<string, unknown>;
  const p = obj.file_path ?? obj.path;
  return typeof p === "string" ? p : "";
}

/**
 * Extract the text content from a tool result.
 * Pi-Agent results are AgentToolResult: { content: [{type: "text", text: "..."}], details: {} }
 * Falls back to JSON.stringify for other shapes.
 */
function resultAsString(result: unknown): string {
  if (result == null) return "";
  if (typeof result === "string") return result;
  // Extract text from AgentToolResult content array
  if (typeof result === "object" && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    if (Array.isArray(obj.content)) {
      const textParts = (obj.content as Array<Record<string, unknown>>)
        .filter((c) => c.type === "text" && typeof c.text === "string")
        .map((c) => c.text as string);
      if (textParts.length > 0) return textParts.join("\n");
    }
  }
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

/**
 * Parse the tool result as a JSON object.
 * Handles both raw strings and AgentToolResult wrappers.
 */
function resultAsObject(result: unknown): Record<string, unknown> | null {
  const text = resultAsString(result);
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

function truncate(s: string, maxLen: number): string {
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen - 1) + "\u2026";
}

// ── Compact header (tool name + key arg) ──

function compactHeader(tool: ToolExecution, maxWidth: number): string {
  const args = tool.args as Record<string, unknown> | null;

  switch (tool.toolName) {
    case "bash": {
      const cmd = (args?.command as string) || "";
      const available = maxWidth - 6; // "Bash(" + ")"
      return `Bash(${truncate(cmd, available)})`;
    }
    case "read": {
      const p = getPath(args);
      const name = basename(p) || "?";
      const offset = args?.offset as number | undefined;
      const limit = args?.limit as number | undefined;
      if (offset != null && limit != null) {
        return `Read(${name}:${offset}-${offset + limit - 1})`;
      }
      if (offset != null) {
        return `Read(${name}:${offset})`;
      }
      return `Read(${name})`;
    }
    case "edit": {
      const p = getPath(args);
      return `Edit(${basename(p) || "?"})`;
    }
    case "write": {
      const p = getPath(args);
      return `Write(${basename(p) || "?"})`;
    }
    case "instrmcp": {
      if (args == null) return "instrMCP()";
      if (args.search != null) return `instrMCP(search: ${args.search})`;
      if (args.describe != null) return `instrMCP(describe: ${args.describe})`;
      if (args.tool != null) return `instrMCP(call: ${args.tool})`;
      if (args.resource_uri != null) return `instrMCP(resource: ${args.resource_uri})`;
      if (args.resources != null) return `instrMCP(resources)`;
      if (args.status != null) return `instrMCP(status)`;
      if (args.param_config != null) return `instrMCP(param_config)`;
      if (args.param_hide != null) return `instrMCP(param_hide: ${args.param_hide})`;
      if (args.param_show != null) return `instrMCP(param_show: ${args.param_show})`;
      return "instrMCP()";
    }
    case "memory_save": {
      const cat = (args?.category as string) || "?";
      return `MemorySave(${cat})`;
    }
    case "memory_search": {
      const q = (args?.query as string) || "?";
      return `MemorySearch("${truncate(q, maxWidth - 16)}")`;
    }
    case "safety_check": {
      const st = (args?.sweep_type as string) || "?";
      return `SafetyCheck(${st})`;
    }
    case "delegate": {
      const first = (Array.isArray(args?.tasks) ? args!.tasks[0] : undefined) as
        | Record<string, unknown>
        | undefined;
      const role = (first?.role as string) || "?";
      const task = (first?.task as string) || "";
      const available = maxWidth - role.length - 14; // "delegate(" + ") " + truncated task
      return task
        ? `delegate("${role}") ${truncate(task, available)}`
        : `delegate("${role}")`;
    }
    default: {
      // Fallback: ToolName("first_string_arg")
      const name = tool.toolName;
      let argSnippet = "";
      if (args != null && typeof args === "object") {
        for (const val of Object.values(args)) {
          if (typeof val === "string") {
            argSnippet = val;
            break;
          }
        }
      }
      if (argSnippet) {
        const available = maxWidth - name.length - 4;
        return `${name}("${truncate(argSnippet, available)}")`;
      }
      return name;
    }
  }
}

// ── Compact result summary (second line with ⎿ prefix) ──

function compactResultSummary(tool: ToolExecution): string | null {
  if (tool.status === "running") return null;
  if (tool.status === "backgrounded") {
    return tool.backgroundTaskId
      ? `\u2192 ${tool.backgroundTaskId} (running in background)`
      : "running in background";
  }

  const args = tool.args as Record<string, unknown> | null;
  const result = resultAsString(tool.result);

  switch (tool.toolName) {
    case "bash": {
      if (!result || result.trim() === "") return "(no output)";
      const lines = result.split("\n").filter((l) => l !== "");
      if (lines.length === 1) return truncate(lines[0], 60);
      return `${lines.length} lines of output`;
    }
    case "read": {
      if (!result) return null;
      const lineCount = result.split("\n").length;
      return `${lineCount} lines`;
    }
    case "edit": {
      const oldText = (args?.oldText ?? args?.old_text ?? "") as string;
      const newText = (args?.newText ?? args?.new_text ?? "") as string;
      const removed = oldText ? oldText.split("\n").length : 0;
      const added = newText ? newText.split("\n").length : 0;
      if (removed === 0 && added === 0) return "Changed";
      if (removed === added) return `Changed ${removed} lines`;
      return `Added ${added} lines, removed ${removed} lines`;
    }
    case "write": {
      const content = (args?.content as string) || "";
      if (!content) return null;
      const lineCount = content.split("\n").length;
      return `${lineCount} lines`;
    }
    case "instrmcp": {
      const parsed = resultAsObject(tool.result);
      if (!parsed) return null;
      if (parsed.error) return truncate(String(parsed.error), 60);
      // status: { connected, toolCount, ... }
      if (parsed.connected != null) {
        return parsed.connected ? `Connected (${parsed.toolCount ?? "?"} tools)` : "Disconnected";
      }
      // search: { search, results: [...] }
      if (Array.isArray(parsed.results)) {
        const count = parsed.results.length;
        return count === 0 ? "No tools found" : `Found ${count} tools`;
      }
      // describe: { name, description, inputSchema }
      if (parsed.name && parsed.inputSchema) return `Schema for ${parsed.name}`;
      // resources list: { resources: [...] }
      if (Array.isArray(parsed.resources)) return `${parsed.resources.length} resources`;
      // resource read: { uri, content }
      if (parsed.uri && parsed.content != null) {
        const content = String(parsed.content);
        const lines = content.split("\n").length;
        return `${lines} lines`;
      }
      // call results — try to summarize
      if (parsed.instruments) return `${(parsed.instruments as unknown[]).length} instruments`;
      if (parsed.parameters) return `${(parsed.parameters as unknown[]).length} parameters`;
      if (parsed.variables) return `${(parsed.variables as unknown[]).length} variables`;
      // param_config/param_hide/param_show
      if (parsed.hidden != null && parsed.filter) return `Hidden: ${parsed.hidden}`;
      if (parsed.shown != null && parsed.filter) return `Shown: ${parsed.shown}`;
      if (parsed.drivers) return "Parameter config";
      // Generic: show number of top-level keys
      const keys = Object.keys(parsed);
      if (keys.length <= 3) return keys.join(", ");
      return `${keys.length} fields`;
    }
    case "memory_search": {
      const parsed = resultAsObject(tool.result);
      if (parsed?.count != null) {
        return parsed.count === 0 ? "No results" : `Found ${parsed.count} results`;
      }
      return null;
    }
    case "memory_save": {
      const parsed = resultAsObject(tool.result);
      if (parsed?.category) return `Saved to ${parsed.category}`;
      return null;
    }
    case "safety_check": {
      if (!result) return null;
      const lower = result.toLowerCase();
      if (lower.includes("safe") && !lower.includes("warning") && !lower.includes("unsafe")) return "Safe";
      const warnMatch = result.match(/(\d+)\s*warning/i);
      if (warnMatch) return `${warnMatch[1]} warnings`;
      return null;
    }
    case "delegate": {
      const parsedRaw = resultAsObject(tool.result);
      // delegate.execute() returns JSON.stringify(results.map(formatResult)) — an array.
      // The compact summary shows the first task's result; multi-task delegations
      // still render only the first child's role/status/findings here.
      const parsed = (Array.isArray(parsedRaw)
        ? (parsedRaw[0] as Record<string, unknown> | undefined) ?? null
        : parsedRaw) as Record<string, unknown> | null;
      if (!parsed) return null;
      if (parsed.error) return truncate(String(parsed.error), 60);
      const role = (parsed.role as string) || "?";
      const status = (parsed.status as string) || "?";
      const findings = Array.isArray(parsed.findings) ? parsed.findings.length : 0;
      const warnings = Array.isArray(parsed.warnings) ? parsed.warnings.length : 0;
      const usage = (parsed.usage as string) || "";
      if (status === "completed" || status === "partial") {
        const parts = [`${role} \u2192 ${status === "partial" ? "partial" : `${findings} findings`}`];
        if (warnings > 0) parts.push(`${warnings} warnings`);
        if (usage) parts.push(`(${usage})`);
        return parts.join(", ");
      }
      if (status === "error") {
        const errMsg = (parsed.error as string) || "unknown error";
        return `${role} \u2192 error: ${truncate(errMsg, 40)}`;
      }
      return `${role} \u2192 ${status}`;
    }
    default:
      return null;
  }
}

// ── Edit diff preview ──

function editDiffPreview(tool: ToolExecution): string[] | null {
  if (tool.toolName !== "edit" || tool.status !== "completed") return null;

  const args = tool.args as Record<string, unknown> | null;
  if (!args) return null;

  const oldText = ((args.oldText ?? args.old_text ?? "") as string).trimEnd();
  const newText = ((args.newText ?? args.new_text ?? "") as string).trimEnd();
  if (!oldText && !newText) return null;

  const removedLines = oldText ? oldText.split("\n") : [];
  const addedLines = newText ? newText.split("\n") : [];
  const lines: string[] = [];

  const showRemoved = removedLines.slice(0, MAX_DIFF_LINES);
  for (const l of showRemoved) {
    lines.push(`- ${l}`);
  }
  if (removedLines.length > MAX_DIFF_LINES) {
    lines.push(`  ... ${removedLines.length - MAX_DIFF_LINES} more removed`);
  }

  const showAdded = addedLines.slice(0, MAX_DIFF_LINES);
  for (const l of showAdded) {
    lines.push(`+ ${l}`);
  }
  if (addedLines.length > MAX_DIFF_LINES) {
    lines.push(`  ... ${addedLines.length - MAX_DIFF_LINES} more added`);
  }

  return lines.length > 0 ? lines : null;
}

// ── Formatting helpers (for expanded view) ──

function formatArgs(args: unknown): string {
  if (args == null) return "";
  try {
    return JSON.stringify(args, null, 2);
  } catch {
    return String(args);
  }
}

function formatResult(result: unknown): string {
  if (result == null) return "";
  const s = typeof result === "string" ? result : JSON.stringify(result, null, 2);
  const lines = s.split("\n");
  if (lines.length <= MAX_RESULT_LINES * 2) return s;
  const head = lines.slice(0, MAX_RESULT_LINES).join("\n");
  const tail = lines.slice(-MAX_RESULT_LINES).join("\n");
  return `${head}\n  ... ${lines.length - MAX_RESULT_LINES * 2} lines hidden ...\n${tail}`;
}

function formatDuration(tool: ToolExecution): string {
  if (!tool.endTime) return "";
  const ms = tool.endTime - tool.startTime;
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

// ── Component ──

export function ToolPanel({ tool, expanded }: ToolPanelProps) {
  const workspaceDir = useContext(WorkspaceDirContext);
  const cols = process.stdout.columns || 80;

  const statusIcon = useMemo(() => {
    switch (tool.status) {
      case "running":
        return <Spinner label="" />;
      case "completed":
        return <Text>{theme.toolSuccess(figures.tick)}</Text>;
      case "error":
        return <Text>{theme.toolError(figures.cross)}</Text>;
      case "backgrounded":
        return <Text color="cyan">{"\u21E1"}</Text>;
    }
  }, [tool.status]);

  const duration = formatDuration(tool);
  const durationSuffix = duration ? ` (${duration})` : "";

  if (tool.toolName === "todo_write" && tool.status === "completed") {
    return (
      <Box flexDirection="column">
        <Box>
          {statusIcon}
          <Text> </Text>
          <Text>{theme.toolName(`todo_write${durationSuffix}`)}</Text>
        </Box>
        <TodoInline tool={tool} />
      </Box>
    );
  }

  if (tool.toolName === "plan" && tool.status === "completed") {
    return (
      <Box flexDirection="column">
        <Box>
          {statusIcon}
          <Text> </Text>
          <Text>{theme.toolName(`plan${durationSuffix}`)}</Text>
        </Box>
        <PlanInline tool={tool} workspaceDir={workspaceDir} />
      </Box>
    );
  }

  // ── Compact view (default) ──
  if (!expanded) {
    const header = compactHeader(tool, cols - 10);
    const headerLine = header + durationSuffix;
    const summary = compactResultSummary(tool);
    const diffLines = editDiffPreview(tool);

    return (
      <Box flexDirection="column">
        <Box>
          {statusIcon}
          <Text> </Text>
          <Text>{tool.status === "error"
            ? theme.toolError(headerLine)
            : tool.status === "backgrounded"
              ? theme.toolName(headerLine)
              : theme.toolName(headerLine)}</Text>
        </Box>
        {summary && (
          <Box marginLeft={3}>
            <Text>{theme.muted(`⎿  ${summary}`)}</Text>
          </Box>
        )}
        {diffLines && diffLines.map((line, i) => (
          <Box key={i} marginLeft={3}>
            <Text>
              {line.startsWith("+ ")
                ? theme.toolSuccess(`   ${line}`)
                : line.startsWith("- ")
                  ? theme.toolError(`   ${line}`)
                  : theme.muted(`   ${line}`)}
            </Text>
          </Box>
        ))}
      </Box>
    );
  }

  // ── Expanded view ──
  const header = compactHeader(tool, cols - 10);
  const headerText = `${header}${durationSuffix}`;
  const argsStr = formatArgs(tool.args);

  return (
    <Box flexDirection="column" marginY={0}>
      <Box>
        {statusIcon}
        <Text> </Text>
        <Text>{tool.status === "error" ? theme.toolError(headerText) : theme.toolName(headerText)}</Text>
      </Box>
      {argsStr && (
        <Box marginLeft={3}>
          <Text>{theme.toolArgs(cliTruncate(argsStr, cols - 6))}</Text>
        </Box>
      )}
      {tool.status !== "running" && tool.result != null && (
        <Box marginLeft={3}>
          <Text>{theme.muted(cliTruncate(formatResult(tool.result), cols - 6))}</Text>
        </Box>
      )}
    </Box>
  );
}
