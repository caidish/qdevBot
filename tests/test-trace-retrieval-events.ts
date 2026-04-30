import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraceEmitter } from "../src/telemetry/trace.js";

describe("TraceEmitter retrieval events", () => {
  let dir: string;
  let path: string;
  let emitter: TraceEmitter;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "qdev-trace-"));
    path = join(dir, "trace.jsonl");
    emitter = new TraceEmitter(path);
  });

  function readLines(): any[] {
    return readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  it("recordSemSearch emits sem_search event", () => {
    emitter.recordSemSearch({ query: "pinch-off", results: 3, latency_ms: 12 });
    const events = readLines();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "sem_search",
      query: "pinch-off",
      results: 3,
      latency_ms: 12,
    });
    expect(typeof events[0].t).toBe("number");
    rmSync(dir, { recursive: true, force: true });
  });

  it("recordWorkspaceReindex emits workspace_reindex event", () => {
    emitter.recordWorkspaceReindex({ files_changed: 2, sections_total: 47, latency_ms: 5 });
    const events = readLines();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "workspace_reindex",
      files_changed: 2,
      sections_total: 47,
      latency_ms: 5,
    });
    rmSync(dir, { recursive: true, force: true });
  });
});
