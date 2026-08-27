/**
 * TodoManager — in-memory session-scoped todo list with hash-based dedup
 * for the pending-reminder transformContext stage and TUI subscribers.
 */

import { createHash } from "crypto";
import type { Todo, TodoStatus, TodoEventListener, TodoWriteResult } from "./types.js";

export interface TodoPersistence {
  load(): Todo[];
  save(todos: readonly Todo[]): void;
}

export class TodoManager {
  private _todos: Map<string, Todo> = new Map();
  private _listeners: TodoEventListener[] = [];
  private _persistence: TodoPersistence | null = null;
  /** Hash of the last set we injected as a reminder. Mutated by pending-reminder transform. */
  private _lastInjectedHash: string | null = null;

  get lastInjectedHash(): string | null {
    return this._lastInjectedHash;
  }

  /** Attach once and synchronously restore before the owning Session is exposed. */
  attachPersistence(persistence: TodoPersistence): void {
    if (this._persistence) throw new Error("TodoManager: persistence is already attached.");
    const restored = persistence.load();
    this._todos = new Map(restored.map((todo) => [todo.content, { ...todo }]));
    this._lastInjectedHash = null;
    this._persistence = persistence;
  }

  /** Insert / update / cancel todos. Returns the full updated list. */
  upsert(items: Array<{ content: string; status: TodoStatus }>): Todo[] {
    return this.upsertWithDiff(items).after;
  }

  /**
   * Insert / update / cancel todos and return the diff.
   * `before` is a snapshot prior to this call; `after` is the new state;
   * `change` classifies each item as added / updated / removed.
   * `noop` is true when nothing changed.
   */
  upsertWithDiff(
    items: Array<{ content: string; status: TodoStatus }>,
  ): TodoWriteResult {
    const before = this.getAll();
    const beforeMap = new Map(before.map((t) => [t.content, t]));
    const nextTodos = new Map(this._todos);

    const added: Todo[] = [];
    const updated: Array<{ prev: Todo; next: Todo }> = [];
    const removed: Todo[] = [];

    let changed = false;
    for (const item of items) {
      if (item.status === "cancelled") {
        const prev = beforeMap.get(item.content);
        if (prev && nextTodos.delete(item.content)) {
          removed.push(prev);
          changed = true;
        }
      } else {
        const prev = beforeMap.get(item.content);
        if (!prev) {
          const next: Todo = { content: item.content, status: item.status };
          nextTodos.set(item.content, next);
          added.push(next);
          changed = true;
        } else if (prev.status !== item.status) {
          const next: Todo = { content: item.content, status: item.status };
          nextTodos.set(item.content, next);
          updated.push({ prev, next });
          changed = true;
        }
      }
    }

    if (changed) {
      const snapshot = [...nextTodos.values()];
      this._persistence?.save(snapshot);
      this._todos = nextTodos;
      this._emit();
    }

    const after = this.getAll();
    const noop = added.length === 0 && updated.length === 0 && removed.length === 0;
    return { before, after, change: { added, updated, removed }, noop };
  }

  getAll(): Todo[] {
    return [...this._todos.values()];
  }

  /** Active = pending or in_progress. */
  getActive(): Todo[] {
    return this.getAll().filter(
      (t) => t.status === "pending" || t.status === "in_progress",
    );
  }

  /** Stable hash of the active set (sorted by content). */
  getActiveHash(): string {
    const active = this.getActive()
      .map((t) => `${t.content}:${t.status}`)
      .sort()
      .join("\n");
    return createHash("sha1").update(active).digest("hex");
  }

  markInjected(hash: string): void {
    this._lastInjectedHash = hash;
  }

  /** Replace the entire todo set (used after compaction restore). */
  replaceAll(todos: Todo[]): void {
    const nextTodos = new Map(todos.map((todo) => [todo.content, { ...todo }]));
    this._persistence?.save([...nextTodos.values()]);
    this._todos = nextTodos;
    this._lastInjectedHash = null;
    this._emit();
  }

  subscribe(listener: TodoEventListener): () => void {
    this._listeners.push(listener);
    return () => {
      this._listeners = this._listeners.filter((l) => l !== listener);
    };
  }

  private _emit(): void {
    const snapshot = this.getAll();
    for (const l of this._listeners) {
      try {
        l(snapshot);
      } catch {
        /* swallow */
      }
    }
  }
}
