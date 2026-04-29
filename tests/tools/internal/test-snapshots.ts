import { describe, it, expect } from "vitest";
import { SnapshotMap } from "../../../src/tools/internal/snapshots.js";

describe("SnapshotMap", () => {
  it("stores and recalls a snapshot", () => {
    const m = new SnapshotMap();
    m.store("/abs/foo.ts", "old content");
    expect(m.get("/abs/foo.ts")).toBe("old content");
    expect(m.has("/abs/foo.ts")).toBe(true);
  });

  it("preserves the FIRST snapshot when same path is stored twice", () => {
    const m = new SnapshotMap();
    m.store("/abs/foo.ts", "v1");
    m.store("/abs/foo.ts", "v2");
    // Snapshots should be the original pre-edit content; subsequent writes
    // do not overwrite (otherwise we lose the rollback target).
    expect(m.get("/abs/foo.ts")).toBe("v1");
  });

  it("returns undefined for unknown path", () => {
    const m = new SnapshotMap();
    expect(m.get("/nope")).toBeUndefined();
    expect(m.has("/nope")).toBe(false);
  });

  it("clear() drops all entries", () => {
    const m = new SnapshotMap();
    m.store("/a", "x");
    m.store("/b", "y");
    m.clear();
    expect(m.has("/a")).toBe(false);
    expect(m.has("/b")).toBe(false);
  });
});
