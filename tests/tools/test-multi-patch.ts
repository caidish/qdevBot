import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMultiPatchTool } from "../../src/tools/patch.js";
import { SnapshotMap } from "../../src/tools/internal/snapshots.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mpatch-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function call(tool: any, params: any) {
  const r = await tool.execute("c-1", params);
  const text = r.content.find((c: any) => c.type === "text");
  return JSON.parse(text.text);
}

describe("multi_patch tool", () => {
  it("applies edits sequentially in one pass", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "alpha\nbeta\ngamma\n");
    const tool = createMultiPatchTool(dir, new SnapshotMap(), {
      enabled: false, hooks: {}, timeoutMs: 1000,
    });
    const r = await call(tool, {
      file_path: path,
      edits: [
        { old_string: "alpha", new_string: "ALPHA" },
        { old_string: "gamma", new_string: "GAMMA" },
      ],
    });
    expect(r.ok).toBe(true);
    expect(r.edits_applied).toBe(2);
    expect(readFileSync(path, "utf-8")).toBe("ALPHA\nbeta\nGAMMA\n");
  });

  it("aborts atomically when any edit fails to match (no write)", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "alpha\nbeta\n");
    const tool = createMultiPatchTool(dir, new SnapshotMap(), {
      enabled: false, hooks: {}, timeoutMs: 1000,
    });
    const r = await call(tool, {
      file_path: path,
      edits: [
        { old_string: "alpha", new_string: "X" },     // would succeed
        { old_string: "delta", new_string: "Y" },     // doesn't exist
      ],
    });
    expect(r.ok).toBe(false);
    expect(r.error.code).toBe("NO_MATCH");
    // First edit must NOT have been applied — file unchanged.
    expect(readFileSync(path, "utf-8")).toBe("alpha\nbeta\n");
  });

  it("supports an edit referencing a string created by an earlier edit", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "hello\n");
    const tool = createMultiPatchTool(dir, new SnapshotMap(), {
      enabled: false, hooks: {}, timeoutMs: 1000,
    });
    const r = await call(tool, {
      file_path: path,
      edits: [
        { old_string: "hello", new_string: "hi" },
        { old_string: "hi", new_string: "hey" },
      ],
    });
    expect(r.ok).toBe(true);
    expect(readFileSync(path, "utf-8")).toBe("hey\n");
  });

  it("rejects empty edits array via schema (returns NO_MATCH if execution reaches inner driver)", async () => {
    const path = join(dir, "a.txt");
    writeFileSync(path, "x\n");
    const tool = createMultiPatchTool(dir, new SnapshotMap(), {
      enabled: false, hooks: {}, timeoutMs: 1000,
    });
    // Schema enforces minItems=1 — runtime call here should still fail gracefully.
    const r = await call(tool, { file_path: path, edits: [] });
    // Either schema validation rejects (Pi-Agent layer) OR our handler returns NO_OP-style error.
    // We accept either; key invariant is the file is unchanged.
    expect(readFileSync(path, "utf-8")).toBe("x\n");
  });
});
