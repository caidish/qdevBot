/**
 * Regression test for Phase 4 bug C1:
 * sem_search must be dispatched in createSubagentTools when the role declares it
 * and a WorkspaceIndexer is provided.
 */

import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSubagentTools } from "../src/subagent/tool-factory.js";
import { WorkspaceIndexer } from "../src/retrieval/index.js";
import { MemoryManager } from "../src/memory/index.js";
import { resolveToolsConfig } from "../src/config.js";
import { DEFAULT_HOOKS } from "../src/hooks/index.js";
import type { RoleConfig } from "../src/subagent/types.js";

function makeRole(customTools: string[]): RoleConfig {
  return {
    role: "test",
    label: "Test",
    baseTools: [],
    customTools,
    mcpAccess: "shared-readonly",
    maxTurns: 10,
    maxTokens: 10_000,
    workspaceFiles: [],
    promptBody: "test prompt body",
  };
}

describe("subagent tool-factory: sem_search dispatch (Phase 4 bug C1)", () => {
  it("registers sem_search when role declares it and indexer is provided", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qdev-subagent-sem-"));
    mkdirSync(join(dir, "memory"), { recursive: true });
    const memoryManager = new MemoryManager(join(dir, "memory"));
    // Write a minimal markdown file so the indexer has something to index
    writeFileSync(join(dir, "SOUL.md"), "# Soul\nThis is the workspace soul.");
    const indexer = new WorkspaceIndexer(dir);
    indexer.reindex();

    try {
      const toolSet = await createSubagentTools(makeRole(["sem_search"]), {
        cwd: dir,
        parentAdapter: null,
        memoryManager,
        indexer,
        resultCallback: () => {},
        workspaceDir: dir,
        toolsConfig: resolveToolsConfig({} as any),
        hooksConfig: DEFAULT_HOOKS,
      });

      const names = toolSet.customTools.map((t) => t.name);
      expect(names).toContain("sem_search");
    } finally {
      indexer.close();
      memoryManager.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not register sem_search when indexer is null", async () => {
    const dir = mkdtempSync(join(tmpdir(), "qdev-subagent-nosem-"));
    mkdirSync(join(dir, "memory"), { recursive: true });
    const memoryManager = new MemoryManager(join(dir, "memory"));

    try {
      const toolSet = await createSubagentTools(makeRole(["sem_search"]), {
        cwd: dir,
        parentAdapter: null,
        memoryManager,
        indexer: null,
        resultCallback: () => {},
        workspaceDir: dir,
        toolsConfig: resolveToolsConfig({} as any),
        hooksConfig: DEFAULT_HOOKS,
      });

      const names = toolSet.customTools.map((t) => t.name);
      expect(names).not.toContain("sem_search");
    } finally {
      memoryManager.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
