import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createPatchTool } from "../../src/tools/patch.js";
import { SnapshotMap } from "../../src/tools/internal/snapshots.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "patch-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function call(tool: any, params: any) {
  const r = await tool.execute("c-1", params);
  const text = r.content.find((c: any) => c.type === "text");
  return JSON.parse(text.text);
}

describe("patch tool", () => {
  it("replaces a single occurrence", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "hello world\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, { file_path: path, old_string: "world", new_string: "there" });
    expect(r.ok).toBe(true);
    expect(r.edits_applied).toBe(1);
    expect(readFileSync(path, "utf-8")).toBe("hello there\n");
    expect(r.content_hash.startsWith("sha256:")).toBe(true);
  });

  it("errors with MULTIPLE_MATCHES when old_string is ambiguous and replace_all is false", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "foo\nfoo\nfoo\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, { file_path: path, old_string: "foo", new_string: "bar" });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("MULTIPLE_MATCHES");
    expect(r.error.locations).toEqual([1, 2, 3]);
    expect(readFileSync(path, "utf-8")).toBe("foo\nfoo\nfoo\n"); // unchanged
  });

  it("replace_all replaces every occurrence", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "foo\nfoo\nfoo\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, {
      file_path: path, old_string: "foo", new_string: "bar", replace_all: true,
    });
    expect(r.ok).toBe(true);
    expect(r.edits_applied).toBe(3);
    expect(readFileSync(path, "utf-8")).toBe("bar\nbar\nbar\n");
  });

  it("errors with NO_MATCH when neither exact nor normalized matches", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "alpha\nbeta\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, { file_path: path, old_string: "gamma", new_string: "delta" });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("NO_MATCH");
  });

  it("falls back to whitespace-normalized match preserving original indentation", async () => {
    const path = join(dir, "a.ts");
    writeFileSync(path, "function f() {\n    return true;\n}\n");
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    // Note: model emitted no leading whitespace. Should match via normalized fallback.
    const r = await call(tool, {
      file_path: path,
      old_string: "return true;\n",
      new_string: "return false;\n",
    });
    expect(r.ok).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("function f() {\n    return false;\n}\n");
  });

  it("records a snapshot of the original content", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "before\n");
    const snaps = new SnapshotMap();
    const tool = createPatchTool(dir, snaps, { enabled: false, hooks: {}, timeoutMs: 1000 });
    await call(tool, { file_path: path, old_string: "before", new_string: "after" });
    expect(snaps.get(path)).toBe("before\n");
  });

  it("runs validation hook and surfaces failure without rolling back", async () => {
    const path = join(dir, "a.ts");
    writeFileSync(path, "const x = 1;\n");
    // Hook that always fails.
    const tool = createPatchTool(dir, new SnapshotMap(), {
      enabled: true,
      hooks: { ".ts": "exit 1" },
      timeoutMs: 5000,
    });
    const r = await call(tool, { file_path: path, old_string: "1", new_string: "2" });
    expect(r.ok).toBe(true); // write succeeded
    expect(r.validation.ok).toBe(false);
    expect(readFileSync(path, "utf-8")).toBe("const x = 2;\n"); // not rolled back
  });

  it("returns FILE_NOT_FOUND for missing files", async () => {
    const tool = createPatchTool(dir, new SnapshotMap(), { enabled: false, hooks: {}, timeoutMs: 1000 });
    const r = await call(tool, { file_path: join(dir, "nope.txt"), old_string: "x", new_string: "y" });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("FILE_NOT_FOUND");
  });
});
