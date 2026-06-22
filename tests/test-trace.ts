import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraceEmitter } from "../src/telemetry/trace.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "trace-test-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("TraceEmitter", () => {
  it("writes well-formed JSONL", () => {
    const path = join(dir, "trace.jsonl");
    const emitter = new TraceEmitter(path);
    emitter.emit({ type: "agent_start", model: "m" });
    emitter.emit({ type: "tool_start", name: "bash", args_bytes: 5, call_id: "c1" });
    emitter.emit({ type: "tool_end", call_id: "c1", ok: true, latency_ms: 100, result_bytes: 20 });
    emitter.emit({ type: "agent_end", status: "completed" });
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    for (const l of lines) {
      const obj = JSON.parse(l);
      expect(typeof obj.type).toBe("string");
      expect(typeof obj.t).toBe("number");
    }
  });

  it("noops gracefully when path is unwritable", () => {
    // /unwritable does not exist and root is not writable in tests — should
    // log a warning but not throw.
    const emitter = new TraceEmitter("/proc/1/cannot/write/here.jsonl");
    expect(() => emitter.emit({ type: "agent_start" })).not.toThrow();
    expect(() => emitter.emit({ type: "agent_end", status: "completed" })).not.toThrow();
  });

  it("computes args_bytes/result_bytes consistently", () => {
    const path = join(dir, "trace.jsonl");
    const emitter = new TraceEmitter(path);
    emitter.recordToolStart("c1", "bash", { cmd: "ls" });
    emitter.recordToolEnd("c1", "bash", "stdout output", false);
    const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].name).toBe("bash");
    expect(lines[0].args_bytes).toBeGreaterThan(0);
    expect(lines[1].ok).toBe(true);
    expect(lines[1].result_bytes).toBe("stdout output".length);
    expect(typeof lines[1].latency_ms).toBe("number");
  });

  it("records tool args and result preview for analyzer traces", () => {
    const path = join(dir, "trace.jsonl");
    const emitter = new TraceEmitter(path);
    const args = { code: "print('pinch off')", filename: "analysis.py" };
    const result = { stdout: "analysis.py written", stderr: "" };
    emitter.recordToolStart("c1", "instrmcp", args);
    emitter.recordToolEnd("c1", "instrmcp", result, false);
    const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0]).toMatchObject({
      type: "tool_start",
      name: "instrmcp",
      call_id: "c1",
      args,
    });
    expect(lines[1]).toMatchObject({
      type: "tool_end",
      call_id: "c1",
      ok: true,
      result_preview: JSON.stringify(result),
    });
  });
});

describe("phase 2 trace events", () => {
  it("agent_start carries profile field", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-"));
    const path = join(dir, "trace.jsonl");
    const t = new TraceEmitter(path);
    t.emit({ type: "agent_start", model: "x", profile: "coding" });
    const line = readFileSync(path, "utf-8").trim();
    const obj = JSON.parse(line);
    expect(obj.profile).toBe("coding");
    rmSync(dir, { recursive: true, force: true });
  });

  it("recordDoomLoop emits a doom_loop_detected event", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-"));
    const path = join(dir, "trace.jsonl");
    const t = new TraceEmitter(path);
    t.recordDoomLoop({ pattern_length: 2, repetitions: 3, suppressed_by_guard: false });
    const obj = JSON.parse(readFileSync(path, "utf-8").trim());
    expect(obj).toMatchObject({
      type: "doom_loop_detected",
      pattern_length: 2,
      repetitions: 3,
      suppressed_by_guard: false,
    });
    rmSync(dir, { recursive: true, force: true });
  });

  it("recordReflectionInjected emits a reflection_injected event", () => {
    const dir = mkdtempSync(join(tmpdir(), "trace-"));
    const path = join(dir, "trace.jsonl");
    const t = new TraceEmitter(path);
    t.recordReflectionInjected("patch", "call-42");
    const obj = JSON.parse(readFileSync(path, "utf-8").trim());
    expect(obj).toMatchObject({
      type: "reflection_injected",
      tool_name: "patch",
      call_id: "call-42",
    });
    rmSync(dir, { recursive: true, force: true });
  });
});
