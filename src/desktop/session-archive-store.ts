import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { DesktopHarnessState, DesktopSessionViewItem } from "./contract.js";
import { renameReplaceSync } from "./platform-filesystem.js";

const ARCHIVE_SCHEMA = "qdevbot.desktop-session-archive/1" as const;
const MAX_ARCHIVE_BYTES = 2 * 1024 * 1024;

export interface DesktopSessionArchive {
  schemaVersion: typeof ARCHIVE_SCHEMA;
  projectId: string;
  experimentId: string;
  sessionId: string;
  agentSessionId: string;
  historyLeafId: string;
  archivedAt: string;
  items: DesktopSessionViewItem[];
  truncated: boolean;
  harness: DesktopHarnessState;
}

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function nonEmpty(value: unknown, max = 2_000): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function validateHarness(value: unknown): value is DesktopHarnessState {
  if (!record(value)) return false;
  const goal = value.goal;
  if (goal !== null && (!record(goal)
    || !nonEmpty(goal.id, 256)
    || !nonEmpty(goal.objective, 100_000)
    || typeof goal.status !== "string"
    || !Number.isFinite(goal.turnsUsed)
    || !Number.isFinite(goal.tokensUsed)
    || !Number.isFinite(goal.wallClockMs)
    || !record(goal.budgetLimits))) return false;
  if (!Array.isArray(value.queue) || value.queue.length > 1_000
    || value.queue.some((item) => !record(item) || !nonEmpty(item.id, 256) || !nonEmpty(item.objective, 100_000) || !Number.isInteger(item.position))) return false;
  if (!Array.isArray(value.todos) || value.todos.length > 10_000
    || value.todos.some((item) => !record(item) || typeof item.content !== "string" || typeof item.status !== "string")) return false;
  if (!Array.isArray(value.subagents) || value.subagents.length > 1_000
    || value.subagents.some((item) => !record(item) || !nonEmpty(item.id, 256) || typeof item.role !== "string" || typeof item.task !== "string" || typeof item.status !== "string")) return false;
  if (!Array.isArray(value.backgroundTasks) || value.backgroundTasks.length > 1_000
    || value.backgroundTasks.some((item) => !record(item) || !nonEmpty(item.id, 256) || typeof item.toolName !== "string" || typeof item.status !== "string" || !Number.isFinite(item.startedAt))) return false;
  if (!record(value.loop) || typeof value.loop.active !== "boolean" || !Number.isInteger(value.loop.iteration)) return false;
  if (!record(value.execution) || typeof value.execution.agentTurnRunning !== "boolean" || typeof value.execution.modeRunning !== "boolean") return false;
  if (!record(value.model) || typeof value.model.provider !== "string" || typeof value.model.modelId !== "string" || typeof value.model.thinkingLevel !== "string") return false;
  if (value.context !== null && (!record(value.context) || !Number.isFinite(value.context.tokens) || !Number.isFinite(value.context.contextWindow) || !Number.isFinite(value.context.percent))) return false;
  if (!record(value.memory) || !Array.isArray(value.memory.categories) || value.memory.categories.some((item) => typeof item !== "string")) return false;
  if (!record(value.mcp) || typeof value.mcp.connected !== "boolean" || !Array.isArray(value.mcp.toolNames) || value.mcp.toolNames.some((item) => typeof item !== "string")) return false;
  if (!record(value.workspace) || typeof value.workspace.path !== "string") return false;
  if (!record(value.approval) || typeof value.approval.pending !== "boolean") return false;
  if (value.plan !== null && (!record(value.plan)
    || typeof value.plan.path !== "string"
    || typeof value.plan.name !== "string"
    || typeof value.plan.version !== "string"
    || !Array.isArray(value.plan.steps)
    || value.plan.steps.length > 10_000
    || value.plan.steps.some((step) => !record(step) || typeof step.text !== "string" || typeof step.status !== "string"))) return false;
  return true;
}

function validateItem(value: unknown): value is DesktopSessionViewItem {
  if (!record(value) || !nonEmpty(value.id, 1_000) || !nonEmpty(value.timestamp, 100)) return false;
  if (value.kind === "user" || value.kind === "assistant" || value.kind === "thinking") {
    return typeof value.text === "string";
  }
  return value.kind === "tool"
    && nonEmpty(value.toolCallId, 1_000)
    && nonEmpty(value.name, 1_000)
    && (value.status === "running" || value.status === "done")
    && (value.isError === undefined || typeof value.isError === "boolean");
}

function validateArchive(value: unknown): DesktopSessionArchive {
  if (!record(value)
    || value.schemaVersion !== ARCHIVE_SCHEMA
    || !nonEmpty(value.projectId, 256)
    || !nonEmpty(value.experimentId, 256)
    || !nonEmpty(value.sessionId, 256)
    || !nonEmpty(value.agentSessionId, 256)
    || !nonEmpty(value.historyLeafId, 1_000)
    || !nonEmpty(value.archivedAt, 100)
    || Number.isNaN(Date.parse(value.archivedAt as string))
    || !Array.isArray(value.items)
    || value.items.length > 10_000
    || value.items.some((item) => !validateItem(item))
    || typeof value.truncated !== "boolean"
    || !validateHarness(value.harness)) {
    throw new Error("Desktop Session archive is invalid or unsafe.");
  }
  return value as unknown as DesktopSessionArchive;
}

export class DesktopSessionArchiveStore {
  private readonly root: string;

  constructor(private readonly projectPath: string) {
    this.root = join(projectPath, ".qdevbot", "session-archives");
  }

  read(sessionId: string): DesktopSessionArchive | null {
    if (!existsSync(this.root)) return null;
    const rootInfo = lstatSync(this.root);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new Error("Desktop Session archive directory is unsafe.");
    }
    const path = this.pathFor(sessionId);
    if (!existsSync(path)) return null;
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile() || info.size <= 0 || info.size > MAX_ARCHIVE_BYTES) {
      throw new Error("Desktop Session archive must be a bounded regular file.");
    }
    const archive = validateArchive(JSON.parse(readFileSync(path, "utf8")) as unknown);
    if (archive.sessionId !== sessionId) throw new Error("Desktop Session archive identity does not match its lookup key.");
    return archive;
  }

  write(input: Omit<DesktopSessionArchive, "schemaVersion" | "archivedAt">): DesktopSessionArchive {
    const archive = validateArchive({
      schemaVersion: ARCHIVE_SCHEMA,
      ...structuredClone(input),
      archivedAt: new Date().toISOString(),
    });
    const encoded = `${JSON.stringify(archive, null, 2)}\n`;
    if (Buffer.byteLength(encoded) > MAX_ARCHIVE_BYTES) throw new Error("Desktop Session archive exceeds its size limit.");
    this.ensureRoot();
    const path = this.pathFor(archive.sessionId);
    const existing = this.read(archive.sessionId);
    if (existing) {
      const comparable = ({ archivedAt: _ignored, ...value }: DesktopSessionArchive) => value;
      if (JSON.stringify(comparable(existing)) !== JSON.stringify(comparable(archive))) {
        throw new Error("Desktop Session archive is immutable and already contains different evidence.");
      }
      return existing;
    }
    const temporary = join(this.root, `.${randomUUID()}.tmp`);
    let descriptor: number | null = null;
    try {
      descriptor = openSync(temporary, "wx", 0o600);
      writeFileSync(descriptor, encoded, "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = null;
      renameReplaceSync(temporary, path);
      if (process.platform !== "win32") {
        const directory = openSync(dirname(path), "r");
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
      return archive;
    } catch (error) {
      if (descriptor !== null) closeSync(descriptor);
      if (existsSync(temporary)) unlinkSync(temporary);
      throw error;
    }
  }

  private ensureRoot(): void {
    const stateRoot = join(this.projectPath, ".qdevbot");
    const stateInfo = lstatSync(stateRoot);
    if (stateInfo.isSymbolicLink() || !stateInfo.isDirectory()) throw new Error("Project private state directory is unsafe.");
    if (!existsSync(this.root)) mkdirSync(this.root, { mode: 0o700 });
    const info = lstatSync(this.root);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Desktop Session archive directory is unsafe.");
  }

  private pathFor(sessionId: string): string {
    if (!nonEmpty(sessionId, 256)) throw new Error("Desktop Session archive requires a bounded Session identity.");
    return join(this.root, `${createHash("sha256").update(sessionId).digest("hex")}.json`);
  }
}
