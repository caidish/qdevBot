import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { runRipgrep } from "../../../src/tools/internal/rg.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "rg-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("runRipgrep", () => {
  it("returns content matches with line numbers and the matched line", async () => {
    writeFileSync(join(dir, "a.ts"), "alpha\nbeta\ngamma\nbeta\n");
    const r = await runRipgrep({ pattern: "beta", path: dir, mode: "content" });
    expect(r.ok).toBe(true);
    const aMatches = r.matches.filter((m) => m.path.endsWith("a.ts"));
    expect(aMatches.length).toBe(2);
    expect(aMatches[0].line).toBe("beta");
    expect(aMatches[0].lineNumber).toBe(2);
    expect(aMatches[1].lineNumber).toBe(4);
  });

  it("returns one entry per file in files_with_matches mode", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    writeFileSync(join(dir, "b.ts"), "foo bar\nfoo baz\n");
    writeFileSync(join(dir, "c.ts"), "bar\n");
    const r = await runRipgrep({ pattern: "foo", path: dir, mode: "files_with_matches" });
    expect(r.ok).toBe(true);
    const paths = r.matches.map((m) => m.path).sort();
    expect(paths.length).toBe(2);
    expect(paths.some((p) => p.endsWith("a.ts"))).toBe(true);
    expect(paths.some((p) => p.endsWith("b.ts"))).toBe(true);
  });

  it("returns counts in count mode", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\nfoo\nfoo\n");
    writeFileSync(join(dir, "b.ts"), "foo\n");
    const r = await runRipgrep({ pattern: "foo", path: dir, mode: "count" });
    expect(r.ok).toBe(true);
    const a = r.matches.find((m) => m.path.endsWith("a.ts"));
    const b = r.matches.find((m) => m.path.endsWith("b.ts"));
    expect(a?.count).toBe(3);
    expect(b?.count).toBe(1);
  });

  it("supports glob filter", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    writeFileSync(join(dir, "a.py"), "foo\n");
    const r = await runRipgrep({
      pattern: "foo", path: dir, mode: "files_with_matches", glob: "*.ts",
    });
    expect(r.matches.length).toBe(1);
    expect(r.matches[0].path.endsWith("a.ts")).toBe(true);
  });

  it("supports case-insensitive search", async () => {
    writeFileSync(join(dir, "a.ts"), "Hello\n");
    const r = await runRipgrep({
      pattern: "hello", path: dir, mode: "content", caseInsensitive: true,
    });
    expect(r.matches.length).toBe(1);
  });

  it("returns empty matches array on no result (still ok)", async () => {
    writeFileSync(join(dir, "a.ts"), "foo\n");
    const r = await runRipgrep({ pattern: "zzznotpresent", path: dir, mode: "content" });
    expect(r.ok).toBe(true);
    expect(r.matches).toEqual([]);
  });

  it("returns context lines in content mode when context > 0", async () => {
    writeFileSync(join(dir, "a.ts"), "L1\nL2\nL3-target\nL4\nL5\n");
    const r = await runRipgrep({
      pattern: "target", path: dir, mode: "content", context: 1,
    });
    const m = r.matches.find((x) => x.line?.includes("target"));
    expect(m).toBeDefined();
    expect(m!.beforeContext).toEqual(["L2"]);
    expect(m!.afterContext).toEqual(["L4"]);
  });
});
