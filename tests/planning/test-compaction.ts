import { afterEach, describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { extractTodosBlock, restoreFromCompaction } from "../../src/planning/compaction.js";
import { TodoManager } from "../../src/planning/manager.js";

describe("planning/compaction", () => {
  let workspaceDir: string;
  afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "planning-compaction-"));
  });

  it("extractTodosBlock writes todos.md when block has content", () => {
    const block = "- [pending] Task A\n- [in_progress] Task B";
    extractTodosBlock(block, workspaceDir);
    const written = readFileSync(join(workspaceDir, "compaction", "todos.md"), "utf-8");
    expect(written).toBe(block);
  });

  it("restoreFromCompaction loads todos.md into manager", () => {
    mkdirSync(join(workspaceDir, "compaction"), { recursive: true });
    writeFileSync(
      join(workspaceDir, "compaction", "todos.md"),
      "- [pending] Task A\n- [in_progress] Task B\n- [completed] Task C",
      "utf-8",
    );
    const manager = new TodoManager();
    restoreFromCompaction(workspaceDir, manager);
    expect(manager.getAll()).toEqual([
      { content: "Task A", status: "pending" },
      { content: "Task B", status: "in_progress" },
      { content: "Task C", status: "completed" },
    ]);
  });

  it("restoreFromCompaction is a no-op when todos.md is missing", () => {
    const manager = new TodoManager();
    restoreFromCompaction(workspaceDir, manager);
    expect(manager.getAll()).toEqual([]);
  });
});
