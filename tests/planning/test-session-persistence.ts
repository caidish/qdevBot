import { afterEach, describe, expect, it, vi } from "vitest";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlanningSystem, TodoManager, TodoStore } from "../../src/planning/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function planning(sessionId: string, root: string) {
  return createPlanningSystem({
    workspaceDir: join(root, "workspace"),
    config: { pendingReminderEnabled: true },
    persistence: { sessionId, todosDir: join(root, "todos") },
  });
}

describe("session-scoped Plan/Todo persistence", () => {
  it("restores the complete state synchronously on same-session restart", () => {
    const root = tempDir("qdevbot-todo-restart-");
    const first = planning("session-a", root);
    first.manager.upsert([
      { content: "Wire station", status: "completed" },
      { content: "Run sweep", status: "in_progress" },
    ]);

    const resumed = planning("session-a", root);
    expect(resumed.manager.getAll()).toEqual([
      { content: "Wire station", status: "completed" },
      { content: "Run sweep", status: "in_progress" },
    ]);

    resumed.manager.upsert([{ content: "Run sweep", status: "completed" }]);
    expect(planning("session-a", root).manager.getAll()).toEqual([
      { content: "Wire station", status: "completed" },
      { content: "Run sweep", status: "completed" },
    ]);
  });

  it("isolates different sessions even when they share a workspace", () => {
    const root = tempDir("qdevbot-todo-isolation-");
    planning("session-a", root).manager.upsert([{ content: "A only", status: "pending" }]);

    const other = planning("session-b", root);
    expect(other.manager.getAll()).toEqual([]);
    other.manager.upsert([{ content: "B only", status: "in_progress" }]);

    expect(planning("session-a", root).manager.getAll()).toEqual([
      { content: "A only", status: "pending" },
    ]);
    expect(planning("session-b", root).manager.getAll()).toEqual([
      { content: "B only", status: "in_progress" },
    ]);
  });

  it("uses a fixed-length hash filename and leaves no temporary file after save", () => {
    const root = tempDir("qdevbot-todo-path-");
    const sessionId = "../session/with/path-separators";
    planning(sessionId, root).manager.upsert([{ content: "Safe", status: "pending" }]);

    const expected = `${createHash("sha256").update(sessionId).digest("hex")}.json`;
    expect(readdirSync(join(root, "todos"))).toEqual([expected]);
    expect(JSON.parse(readFileSync(join(root, "todos", expected), "utf-8"))).toMatchObject({
      schemaVersion: 1,
      sessionId,
      todos: [{ content: "Safe", status: "pending" }],
    });
    if (process.platform !== "win32") expect(lstatSync(join(root, "todos")).mode & 0o777).toBe(0o700);
    if (process.platform !== "win32") expect(lstatSync(join(root, "todos", expected)).mode & 0o777).toBe(0o600);
  });

  it("rejects symbolic sidecar and todos directory paths", () => {
    const root = tempDir("qdevbot-todo-symlink-");
    const target = join(root, "target");
    mkdirSync(target);
    symlinkSync(target, join(root, "todos"));

    expect(() => planning("session-a", root).manager.upsert([
      { content: "Must not escape", status: "pending" },
    ])).toThrow(/todosDir must be a regular directory/);

    rmSync(join(root, "todos"));
    mkdirSync(join(root, "todos"));
    const digest = createHash("sha256").update("session-a").digest("hex");
    const foreign = join(root, "foreign.json");
    writeFileSync(foreign, JSON.stringify({ schemaVersion: 1, sessionId: "session-a", todos: [] }));
    symlinkSync(foreign, join(root, "todos", `${digest}.json`));
    expect(() => planning("session-a", root)).toThrow(/regular single-link file/);
  });

  it("fails closed for corrupt or mismatched sidecars", () => {
    const root = tempDir("qdevbot-todo-corrupt-");
    const todosDir = join(root, "todos");
    const store = new TodoStore("session-a", { todosDir });
    store.save([{ content: "Original", status: "pending" }]);
    const [file] = readdirSync(todosDir);

    writeFileSync(join(todosDir, file), "not-json", "utf-8");
    expect(() => planning("session-a", root)).toThrow(/invalid sidecar/);

    writeFileSync(join(todosDir, file), JSON.stringify({
      schemaVersion: 1,
      sessionId: "session-b",
      todos: [{ content: "Foreign", status: "pending" }],
    }), "utf-8");
    expect(() => planning("session-a", root)).toThrow(/sessionId does not match/);
  });

  it("does not publish or mutate memory when the durable write fails", () => {
    const manager = new TodoManager();
    manager.attachPersistence({
      load: () => [{ content: "Existing", status: "pending" }],
      save: () => { throw new Error("disk full"); },
    });
    const listener = vi.fn();
    manager.subscribe(listener);

    expect(() => manager.upsert([{ content: "Existing", status: "completed" }])).toThrow("disk full");
    expect(manager.getAll()).toEqual([{ content: "Existing", status: "pending" }]);
    expect(listener).not.toHaveBeenCalled();
  });
});
