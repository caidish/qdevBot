/**
 * TodoManager — in-memory session-scoped todo list with hash-based dedup
 * for the pending-reminder transformContext stage and TUI subscribers.
 */

import { createHash } from "crypto";
import type { Todo, TodoStatus, TodoEventListener } from "./types.js";

export class TodoManager {
  private _todos: Map<string, Todo> = new Map();
  private _listeners: TodoEventListener[] = [];
  /** Hash of the last set we injected as a reminder. Mutated by pending-reminder transform. */
  private _lastInjectedHash: string | null = null;

  get lastInjectedHash(): string | null {
    return this._lastInjectedHash;
  }

  /** Insert / update / cancel todos. Returns the full updated list. */
  upsert(items: Array<{ content: string; status: TodoStatus }>): Todo[] {
    let changed = false;
    for (const item of items) {
      if (item.status === "cancelled") {
        if (this._todos.delete(item.content)) changed = true;
      } else {
        const prev = this._todos.get(item.content);
        if (!prev || prev.status !== item.status) {
          this._todos.set(item.content, { content: item.content, status: item.status });
          changed = true;
        }
      }
    }
    if (changed) this._emit();
    return this.getAll();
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
    this._todos.clear();
    for (const t of todos) this._todos.set(t.content, t);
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
