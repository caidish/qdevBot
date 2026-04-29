import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createFindFilesTool } from "../../src/tools/search.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "find-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function call(tool: any, params: any) {
  const r = await tool.execute("c-1", params);
  const text = r.content.find((c: any) => c.type === "text");
  return JSON.parse(text.text);
}

describe("find_files tool", () => {
  it("returns files matching a glob", async () => {
    writeFileSync(join(dir, "a.ts"), "");
    writeFileSync(join(dir, "b.ts"), "");
    writeFileSync(join(dir, "c.py"), "");
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "*.ts" });
    expect(r.files.length).toBe(2);
    expect(r.files.every((f: string) => f.endsWith(".ts"))).toBe(true);
  });

  it("respects .gitignore by default", async () => {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    writeFileSync(join(dir, "node_modules", "ignored.ts"), "");
    writeFileSync(join(dir, "kept.ts"), "");
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "**/*.ts" });
    expect(r.files.includes("kept.ts")).toBe(true);
    expect(r.files.some((f: string) => f.includes("node_modules"))).toBe(false);
  });

  it("returns ignored files when respect_gitignore=false", async () => {
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules\n");
    writeFileSync(join(dir, "node_modules", "ignored.ts"), "");
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "**/*.ts", respect_gitignore: false });
    expect(r.files.some((f: string) => f.includes("node_modules"))).toBe(true);
  });

  it("truncates at head_limit", async () => {
    for (let i = 0; i < 10; i++) writeFileSync(join(dir, `f${i}.ts`), "");
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "*.ts", head_limit: 3 });
    expect(r.files.length).toBe(3);
    expect(r.truncated).toBe(true);
  });

  it("returns empty array (not error) on no match", async () => {
    const tool = createFindFilesTool(dir, { defaultHeadLimit: 200 });
    const r = await call(tool, { pattern: "*.zzz" });
    expect(r.files).toEqual([]);
    expect(r.truncated).toBe(false);
  });
});
