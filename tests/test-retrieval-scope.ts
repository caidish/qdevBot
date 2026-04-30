import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enumerateScope } from "../src/retrieval/scope.js";

describe("enumerateScope", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-scope-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function touch(rel: string, body: string = "x"): void {
    const abs = join(dir, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, body, "utf8");
  }

  it("includes top-level *.md files", () => {
    touch("SOUL.md");
    touch("AGENTS.md");
    touch("WORKFLOW.md");
    const result = enumerateScope(dir);
    const rels = result.map((f) => f.relPath).sort();
    expect(rels).toEqual(["AGENTS.md", "SOUL.md", "WORKFLOW.md"]);
  });

  it("includes agents/**/*.md and skills/**/*.md", () => {
    touch("agents/scout.md");
    touch("agents/qdev-research.md");
    touch("skills/physicist/intro.md");
    touch("skills/measureit/sweep.md");
    const result = enumerateScope(dir);
    const rels = result.map((f) => f.relPath).sort();
    expect(rels).toEqual([
      "agents/qdev-research.md",
      "agents/scout.md",
      "skills/measureit/sweep.md",
      "skills/physicist/intro.md",
    ]);
  });

  it("excludes memory/ and compaction/", () => {
    touch("memory/knowledge.md");
    touch("compaction/COMPACT.md");
    touch("SOUL.md");
    const result = enumerateScope(dir);
    expect(result.map((f) => f.relPath)).toEqual(["SOUL.md"]);
  });

  it("excludes hidden files (leading dot)", () => {
    touch(".hidden.md");
    touch("SOUL.md");
    const result = enumerateScope(dir);
    expect(result.map((f) => f.relPath)).toEqual(["SOUL.md"]);
  });

  it("excludes non-markdown files", () => {
    touch("SOUL.md");
    touch("notes.txt");
    touch("config.json");
    const result = enumerateScope(dir);
    expect(result.map((f) => f.relPath)).toEqual(["SOUL.md"]);
  });

  it("skips files larger than 1MB and warns", () => {
    const big = "x".repeat(1_048_577);  // 1MB + 1
    touch("BIG.md", big);
    touch("SOUL.md");
    const warns: string[] = [];
    const orig = console.warn;
    console.warn = (m: string) => warns.push(m);
    try {
      const result = enumerateScope(dir);
      expect(result.map((f) => f.relPath)).toEqual(["SOUL.md"]);
      expect(warns.some((w) => w.includes("[retrieval] skipping large file") && w.includes("BIG.md"))).toBe(true);
    } finally {
      console.warn = orig;
    }
  });

  it("returns empty array when workspace dir does not exist", () => {
    const missing = join(dir, "nope");
    expect(enumerateScope(missing)).toEqual([]);
  });

  it("returns absPath alongside relPath", () => {
    touch("agents/scout.md");
    const result = enumerateScope(dir);
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      relPath: "agents/scout.md",
      absPath: join(dir, "agents/scout.md"),
    });
  });
});
