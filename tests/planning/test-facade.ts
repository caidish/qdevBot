import { afterEach, describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createPlanningSystem } from "../../src/planning/index.js";

describe("createPlanningSystem", () => {
  let workspaceDir: string;
  afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));
  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "planning-facade-"));
  });

  it("returns manager, tools, transform, and compaction", () => {
    const planning = createPlanningSystem({ workspaceDir, config: { pendingReminderEnabled: true } });
    expect(planning.manager).toBeDefined();
    expect(planning.tools.todo_write).toBeDefined();
    expect(planning.tools.todo_read).toBeDefined();
    expect(planning.tools.plan).toBeDefined();
    expect(typeof planning.transform).toBe("function");
    expect(typeof planning.compaction.restore).toBe("function");
    expect(typeof planning.compaction.extract).toBe("function");
  });

  it("compaction.restore wires manager and workspaceDir", () => {
    mkdirSync(join(workspaceDir, "compaction"), { recursive: true });
    writeFileSync(join(workspaceDir, "compaction", "todos.md"), "- [pending] X", "utf-8");
    const planning = createPlanningSystem({ workspaceDir, config: { pendingReminderEnabled: true } });
    planning.compaction.restore();
    expect(planning.manager.getAll()).toEqual([{ content: "X", status: "pending" }]);
  });
});
