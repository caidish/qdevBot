/**
 * Transcript logger for subagent sessions.
 * Captures agent events (messages, tool calls, tool results) and writes
 * a markdown file to ~/.qdevbot/subagent-logs/{ts}-{role}.md.
 */

import { existsSync, mkdirSync, writeFileSync, readdirSync, unlinkSync } from "fs";
import { join } from "path";
import type { SubagentRole } from "./types.js";

export interface TranscriptEntry {
  timestamp: number;
  type: "user" | "assistant" | "tool_call" | "tool_result";
  content: string;
}

export class TranscriptLogger {
  private entries: TranscriptEntry[] = [];
  private readonly role: SubagentRole;
  private readonly task: string;
  private readonly logDir: string;
  private readonly maxLogFiles: number;

  constructor(role: SubagentRole, task: string, logDir: string, maxLogFiles: number = 100) {
    this.role = role;
    this.task = task;
    this.logDir = logDir;
    this.maxLogFiles = maxLogFiles;
  }

  /** Log a user message. */
  logUser(content: string): void {
    this.entries.push({ timestamp: Date.now(), type: "user", content });
  }

  /** Log an assistant message. */
  logAssistant(content: string): void {
    this.entries.push({ timestamp: Date.now(), type: "assistant", content });
  }

  /** Log a tool call. */
  logToolCall(toolName: string, args: unknown): void {
    const argsStr = typeof args === "string" ? args : JSON.stringify(args, null, 2);
    this.entries.push({
      timestamp: Date.now(),
      type: "tool_call",
      content: `**${toolName}**\n\`\`\`json\n${argsStr}\n\`\`\``,
    });
  }

  /** Log a tool result. */
  logToolResult(toolName: string, result: string): void {
    // Truncate very long results in transcript
    const truncated = result.length > 2000
      ? result.slice(0, 2000) + `\n... (truncated, ${result.length} bytes total)`
      : result;
    this.entries.push({
      timestamp: Date.now(),
      type: "tool_result",
      content: `**${toolName}** result:\n\`\`\`\n${truncated}\n\`\`\``,
    });
  }

  /** Write the transcript to disk and return the file path. */
  save(): string {
    if (!existsSync(this.logDir)) {
      mkdirSync(this.logDir, { recursive: true });
    }

    // Clean up old log files if over limit
    this.cleanupOldLogs();

    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const filename = `${ts}-${this.role}.md`;
    const filepath = join(this.logDir, filename);

    const lines: string[] = [
      `# Subagent Transcript: ${this.role}`,
      "",
      `**Task:** ${this.task}`,
      `**Timestamp:** ${new Date().toISOString()}`,
      `**Entries:** ${this.entries.length}`,
      "",
      "---",
      "",
    ];

    for (const entry of this.entries) {
      const time = new Date(entry.timestamp).toISOString().slice(11, 19);
      switch (entry.type) {
        case "user":
          lines.push(`### [${time}] User`, "", entry.content, "");
          break;
        case "assistant":
          lines.push(`### [${time}] Assistant`, "", entry.content, "");
          break;
        case "tool_call":
          lines.push(`### [${time}] Tool Call`, "", entry.content, "");
          break;
        case "tool_result":
          lines.push(`### [${time}] Tool Result`, "", entry.content, "");
          break;
      }
    }

    writeFileSync(filepath, lines.join("\n"), "utf-8");
    return filepath;
  }

  /** Get number of entries recorded. */
  get entryCount(): number {
    return this.entries.length;
  }

  /** Delete oldest log files when count exceeds maxLogFiles. */
  private cleanupOldLogs(): void {
    if (!existsSync(this.logDir)) return;

    const files = readdirSync(this.logDir)
      .filter((f) => f.endsWith(".md"))
      .sort(); // ISO timestamp prefix → chronological order

    // +1 accounts for the new file about to be written
    const excess = files.length - this.maxLogFiles + 1;
    if (excess > 0) {
      for (let i = 0; i < excess; i++) {
        try {
          unlinkSync(join(this.logDir, files[i]));
        } catch {
          // Ignore cleanup errors
        }
      }
    }
  }
}
