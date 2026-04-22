import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { extractStateFiles } from "../../src/compaction/state-extractor.js";
import { restoreTodosFromCompaction } from "../../src/compaction/state-loader.js";
import { TodoManager } from "../../src/planning/manager.js";

describe("todos compaction round-trip", () => {
  let workspaceDir: string;
  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), "qdevbot-todo-rt-"));
    mkdirSync(join(workspaceDir, "compaction"), { recursive: true });
  });
  afterEach(() => rmSync(workspaceDir, { recursive: true, force: true }));

  it("writes todos.md from extractor and restores into a fresh TodoManager", () => {
    const summary = `
<todos>
- [pending] Sweep gate voltage
- [in_progress] Calibrate amplifier
- [completed] Cool to base temp
</todos>
`;
    extractStateFiles(summary, workspaceDir);
    const m = new TodoManager();
    restoreTodosFromCompaction(workspaceDir, m);
    const all = m.getAll();
    expect(all).toHaveLength(3);
    expect(all.find((t) => t.content === "Sweep gate voltage")?.status).toBe("pending");
    expect(all.find((t) => t.content === "Calibrate amplifier")?.status).toBe("in_progress");
  });

  it("leaves manager untouched when no todos.md exists", () => {
    const m = new TodoManager();
    m.upsert([{ content: "x", status: "pending" }]);
    restoreTodosFromCompaction(workspaceDir, m);
    expect(m.getAll()).toEqual([{ content: "x", status: "pending" }]);
  });
});
