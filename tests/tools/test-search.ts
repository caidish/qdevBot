import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFsSearchTool } from "../../src/tools/search.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "search-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function call(tool: any, params: any) {
  const r = await tool.execute("c-1", params);
  const text = r.content.find((c: any) => c.type === "text");
  return JSON.parse(text.text);
}

describe("fs_search tool", () => {
  it("returns content matches by default", async () => {
    writeFileSync(join(dir, "a.ts"), "export const x = 1;\nexport const y = 2;\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, { pattern: "export const" });
    expect(r.matches.length).toBe(2);
    expect(r.matches[0]).toHaveProperty("line_number");
    expect(r.matches[0]).toHaveProperty("line");
  });

  it("supports files_with_matches mode", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    writeFileSync(join(dir, "b.ts"), "foo\nfoo\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, { pattern: "foo", output_mode: "files_with_matches" });
    expect(r.matches.length).toBe(2);
    expect(r.matches[0]).not.toHaveProperty("line_number");
  });

  it("supports count mode", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\nfoo\nfoo\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, { pattern: "foo", output_mode: "count" });
    const aMatch = r.matches.find((m: any) => m.path.endsWith("a.ts"));
    expect(aMatch.count).toBe(3);
  });

  it("respects glob filter", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    writeFileSync(join(dir, "a.py"), "foo\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, {
      pattern: "foo", output_mode: "files_with_matches", glob: "*.ts",
    });
    expect(r.matches.length).toBe(1);
    expect(r.matches[0].path.endsWith("a.ts")).toBe(true);
  });

  it("applies head_limit and reports truncated", async () => {
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, `f${i}.ts`), "match\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const r = await call(tool, {
      pattern: "match", output_mode: "files_with_matches", head_limit: 3,
    });
    expect(r.matches.length).toBe(3);
    expect(r.truncated).toBe(true);
  });

  it("supports offset for pagination", async () => {
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, `f${i}.ts`), "match\n");
    const tool = createFsSearchTool(dir, { spawnTimeoutMs: 30000, defaultHeadLimit: 50 });
    const first = await call(tool, {
      pattern: "match", output_mode: "files_with_matches", head_limit: 5, offset: 0,
    });
    const next = await call(tool, {
      pattern: "match", output_mode: "files_with_matches", head_limit: 5, offset: 5,
    });
    expect(first.matches.length).toBe(5);
    expect(next.matches.length).toBe(5);
    // disjoint
    const overlap = first.matches.filter((f: any) =>
      next.matches.some((n: any) => n.path === f.path),
    );
    expect(overlap.length).toBe(0);
  });
});
