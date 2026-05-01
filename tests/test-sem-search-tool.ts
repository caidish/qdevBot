import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkspaceIndexer } from "../src/retrieval/index.js";
import { createSemSearchTool } from "../src/tools/sem-search.js";

describe("sem_search tool", () => {
  let dir: string;
  let indexer: WorkspaceIndexer;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-semtool-"));
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "WORKFLOW.md"), "# Phase 1\nUse the planner role to design measurements.");
    writeFileSync(join(dir, "agents/scout.md"), "---\nrole: scout\n---\n# Scout\nThe scout explores instruments.");
    indexer = new WorkspaceIndexer(dir);
    indexer.reindex();
  });

  afterEach(() => {
    indexer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns ToolDefinition with name 'sem_search'", () => {
    const tool = createSemSearchTool(indexer);
    expect(tool.name).toBe("sem_search");
    expect(tool.label).toBe("Workspace Search");
    expect(tool.description.length).toBeGreaterThan(20);
  });

  it("execute() returns results envelope on a successful query", async () => {
    const tool = createSemSearchTool(indexer);
    const out = await tool.execute("call-1", { query: "planner" });
    const text = (out.content[0] as { text: string }).text;
    const parsed = JSON.parse(text);
    expect(parsed.total).toBeGreaterThan(0);
    expect(parsed.results[0]).toMatchObject({
      path: expect.any(String),
      line: expect.any(Number),
      heading: expect.any(String),
      snippet: expect.any(String),
      matched_terms: expect.any(Array),
    });
  });

  it("respects limit parameter", async () => {
    writeFileSync(join(dir, "WORKFLOW.md"), `# A\nplanner one\n# B\nplanner two\n# C\nplanner three`);
    indexer.reindex();
    const tool = createSemSearchTool(indexer);
    const out = await tool.execute("call-2", { query: "planner", limit: 2 });
    const parsed = JSON.parse((out.content[0] as { text: string }).text);
    expect(parsed.total).toBe(2);
  });

  it("returns total: 0 envelope when no matches", async () => {
    const tool = createSemSearchTool(indexer);
    const out = await tool.execute("call-3", { query: "zzz-nonexistent-zzz" });
    const parsed = JSON.parse((out.content[0] as { text: string }).text);
    expect(parsed.total).toBe(0);
    expect(parsed.results).toEqual([]);
  });

  it("default limit is 5 when omitted", async () => {
    let body = "";
    for (let i = 0; i < 10; i++) body += `# Section ${i}\nplanner content ${i}\n`;
    writeFileSync(join(dir, "WORKFLOW.md"), body);
    indexer.reindex();
    const tool = createSemSearchTool(indexer);
    const out = await tool.execute("call-4", { query: "planner" });
    const parsed = JSON.parse((out.content[0] as { text: string }).text);
    expect(parsed.total).toBeLessThanOrEqual(5);
  });
});
