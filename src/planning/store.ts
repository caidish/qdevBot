/** Durable, session-scoped persistence for the Plan/Todo state. */

import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Todo, TodoStatus } from "./types.js";

const TODO_SCHEMA_VERSION = 1 as const;
const MAX_SIDECAR_BYTES = 1024 * 1024;
const PERSISTED_STATUSES = new Set<TodoStatus>(["pending", "in_progress", "completed"]);

interface TodoSidecar {
  schemaVersion: typeof TODO_SCHEMA_VERSION;
  sessionId: string;
  todos: Todo[];
}

export interface TodoStoreOptions {
  todosDir: string;
}

/**
 * One atomic JSON sidecar per Agent session. The filename is derived only from
 * a fixed-length hash, so an untrusted session id cannot escape `todosDir`.
 */
export class TodoStore {
  private readonly file: string;

  constructor(
    private readonly sessionId: string,
    private readonly opts: TodoStoreOptions,
  ) {
    if (!sessionId.trim()) throw new Error("TodoStore: sessionId must be non-empty.");
    const digest = createHash("sha256").update(sessionId).digest("hex");
    this.file = join(opts.todosDir, `${digest}.json`);
  }

  load(): Todo[] {
    if (!existsSync(this.file)) return [];

    const info = lstatSync(this.file);
    if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1) {
      throw new Error("TodoStore: sidecar must be a regular single-link file.");
    }
    if (info.size > MAX_SIDECAR_BYTES) {
      throw new Error("TodoStore: sidecar exceeds the 1 MiB size limit.");
    }

    let value: unknown;
    try {
      value = JSON.parse(readFileSync(this.file, "utf-8"));
    } catch (error) {
      throw new Error(`TodoStore: invalid sidecar for session '${this.sessionId}': ${errorMessage(error)}`);
    }

    return validateSidecar(value, this.sessionId).todos.map((todo) => ({ ...todo }));
  }

  save(todos: readonly Todo[]): void {
    const sidecar = validateSidecar({
      schemaVersion: TODO_SCHEMA_VERSION,
      sessionId: this.sessionId,
      todos,
    }, this.sessionId);

    this.ensureDirectory();
    const tempFile = join(this.opts.todosDir, `.${randomUUID()}.tmp`);
    try {
      writeFileSync(tempFile, `${JSON.stringify(sidecar, null, 2)}\n`, {
        encoding: "utf-8",
        flag: "wx",
        mode: 0o600,
      });
      renameSync(tempFile, this.file);
      chmodSync(this.file, 0o600);
    } catch (error) {
      try {
        unlinkSync(tempFile);
      } catch {
        // The temporary file may not have been created.
      }
      throw error;
    }
  }

  private ensureDirectory(): void {
    mkdirSync(this.opts.todosDir, { recursive: true, mode: 0o700 });
    const info = lstatSync(this.opts.todosDir);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("TodoStore: todosDir must be a regular directory.");
    }
    chmodSync(this.opts.todosDir, 0o700);
  }
}

function validateSidecar(value: unknown, expectedSessionId: string): TodoSidecar {
  if (!isRecord(value)) throw new Error("TodoStore: sidecar must be an object.");
  if (value.schemaVersion !== TODO_SCHEMA_VERSION) {
    throw new Error(`TodoStore: unsupported schemaVersion '${String(value.schemaVersion)}'.`);
  }
  if (value.sessionId !== expectedSessionId) {
    throw new Error("TodoStore: sidecar sessionId does not match the active session.");
  }
  if (!Array.isArray(value.todos)) throw new Error("TodoStore: sidecar todos must be an array.");

  const seen = new Set<string>();
  const todos = value.todos.map((item, index): Todo => {
    if (!isRecord(item)) throw new Error(`TodoStore: todo ${index} must be an object.`);
    if (typeof item.content !== "string" || item.content.trim().length === 0) {
      throw new Error(`TodoStore: todo ${index} has invalid content.`);
    }
    if (typeof item.status !== "string" || !PERSISTED_STATUSES.has(item.status as TodoStatus)) {
      throw new Error(`TodoStore: todo ${index} has invalid status.`);
    }
    if (seen.has(item.content)) throw new Error(`TodoStore: duplicate todo '${item.content}'.`);
    seen.add(item.content);
    return { content: item.content, status: item.status as TodoStatus };
  });

  return { schemaVersion: TODO_SCHEMA_VERSION, sessionId: expectedSessionId, todos };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
