import { describe, it, expect } from "vitest";
import { canonicalizeArgs } from "../../src/hooks/doom-loop.js";

describe("canonicalizeArgs", () => {
  it("returns a stable string for identical args", () => {
    expect(canonicalizeArgs({ a: 1, b: 2 })).toBe(canonicalizeArgs({ a: 1, b: 2 }));
  });

  it("sorts top-level keys alphabetically", () => {
    expect(canonicalizeArgs({ b: 2, a: 1 })).toBe(canonicalizeArgs({ a: 1, b: 2 }));
  });

  it("sorts nested object keys recursively", () => {
    expect(canonicalizeArgs({ x: { b: 2, a: 1 } })).toBe(canonicalizeArgs({ x: { a: 1, b: 2 } }));
  });

  it("preserves array order (arrays are positional)", () => {
    expect(canonicalizeArgs([1, 2, 3])).not.toBe(canonicalizeArgs([3, 2, 1]));
  });

  it("handles null and undefined args as empty signature", () => {
    expect(canonicalizeArgs(null)).toBe("");
    expect(canonicalizeArgs(undefined)).toBe("");
  });

  it("handles primitives", () => {
    expect(canonicalizeArgs("x")).toBe('"x"');
    expect(canonicalizeArgs(42)).toBe("42");
  });

  it("handles unstringifiable input by returning empty string (never throws)", () => {
    const circ: any = {};
    circ.self = circ;
    expect(() => canonicalizeArgs(circ)).not.toThrow();
    expect(canonicalizeArgs(circ)).toBe("");
  });
});

import { extractSignatures, extractErrorMap } from "../../src/hooks/doom-loop.js";
import type { AgentMessage } from "@mariozechner/pi-agent-core";

function asstWithToolUse(id: string, name: string, args: unknown): AgentMessage {
  return {
    role: "assistant",
    content: [{ type: "tool_use", id, name, input: args } as any],
  } as unknown as AgentMessage;
}
function toolResult(id: string, text: string, isError = false): AgentMessage {
  return {
    role: "tool",
    tool_use_id: id,
    content: [{ type: "text", text }],
    is_error: isError,
  } as unknown as AgentMessage;
}

describe("extractSignatures", () => {
  it("returns empty array for an empty conversation", () => {
    expect(extractSignatures([])).toEqual([]);
  });

  it("extracts a single tool call", () => {
    const m = [asstWithToolUse("c1", "read", { path: "x" })];
    const sigs = extractSignatures(m);
    expect(sigs).toEqual([{ toolName: "read", canonicalArgs: '{"path":"x"}', callId: "c1" }]);
  });

  it("extracts multiple tool calls in chronological order", () => {
    const m = [
      asstWithToolUse("c1", "read", { path: "x" }),
      toolResult("c1", "ok"),
      asstWithToolUse("c2", "patch", { path: "x" }),
      toolResult("c2", "ok"),
    ];
    const sigs = extractSignatures(m);
    expect(sigs.map((s) => s.toolName)).toEqual(["read", "patch"]);
  });

  it("canonicalizes args so key order doesn't matter", () => {
    const m = [
      asstWithToolUse("c1", "read", { a: 1, b: 2 }),
      asstWithToolUse("c2", "read", { b: 2, a: 1 }),
    ];
    const sigs = extractSignatures(m);
    expect(sigs[0].canonicalArgs).toBe(sigs[1].canonicalArgs);
  });

  it("skips tool_use blocks with no resolvable name (defensive)", () => {
    const malformed = {
      role: "assistant",
      content: [{ type: "tool_use", id: "x", input: {} } as any],
    } as unknown as AgentMessage;
    expect(extractSignatures([malformed])).toEqual([]);
  });
});

describe("extractErrorMap", () => {
  it("returns empty map when no tool results present", () => {
    const m = [asstWithToolUse("c1", "read", {})];
    expect(extractErrorMap(m).size).toBe(0);
  });

  it("records is_error: true results", () => {
    const m = [
      asstWithToolUse("c1", "read", {}),
      toolResult("c1", "boom", true),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(true);
  });

  it("records is_error: false results", () => {
    const m = [
      asstWithToolUse("c1", "read", {}),
      toolResult("c1", "ok", false),
    ];
    expect(extractErrorMap(m).get("c1")).toBe(false);
  });
});

import { findRepeatingPattern, hasErrorMajority } from "../../src/hooks/doom-loop.js";

describe("findRepeatingPattern", () => {
  const T = 3;
  it("returns null for an empty sequence", () => {
    expect(findRepeatingPattern([], T)).toBeNull();
  });

  it("returns null for a single element below threshold", () => {
    expect(findRepeatingPattern(["A"], T)).toBeNull();
  });

  it("returns null for two consecutive identical (below threshold)", () => {
    expect(findRepeatingPattern(["A", "A"], T)).toBeNull();
  });

  it("detects three consecutive identical at length 1", () => {
    expect(findRepeatingPattern(["A", "A", "A"], T)).toEqual({ patternLength: 1, repetitions: 3 });
  });

  it("detects [A,B][A,B][A,B] at length 2", () => {
    expect(findRepeatingPattern(["A","B","A","B","A","B"], T)).toEqual({ patternLength: 2, repetitions: 3 });
  });

  it("detects [A,B,C]x3 at length 3", () => {
    expect(findRepeatingPattern(["A","B","C","A","B","C","A","B","C"], T)).toEqual({ patternLength: 3, repetitions: 3 });
  });

  it("returns null when the trailing partial pattern is incomplete", () => {
    expect(findRepeatingPattern(["A","B","C","A","B"], T)).toBeNull();
  });

  it("does not detect when most recent breaks the pattern", () => {
    expect(findRepeatingPattern(["A","A","B"], T)).toBeNull();
  });

  it("detects the [4,5]x3 suffix in a longer mixed history", () => {
    const seq = ["1","2","3","1","2","3","4","5","4","5","4","5"];
    expect(findRepeatingPattern(seq, T)).toEqual({ patternLength: 2, repetitions: 3 });
  });

  it("custom threshold of 2 fires earlier", () => {
    expect(findRepeatingPattern(["A","A"], 2)).toEqual({ patternLength: 1, repetitions: 2 });
  });

  it("prefers shorter patterns when both match (consecutive-identical takes precedence)", () => {
    // [A,A,A] is length-1 x3; do not return length-3 x1
    expect(findRepeatingPattern(["A","A","A"], T)?.patternLength).toBe(1);
  });
});

import type { Signature } from "../../src/hooks/doom-loop.js";

describe("hasErrorMajority", () => {
  function sigs(callIds: string[]): Signature[] {
    return callIds.map((id) => ({ toolName: "x", canonicalArgs: "{}", callId: id }));
  }

  it("returns true when all matched calls errored (1.0 ≥ 0.5)", () => {
    const errs = new Map([["c1", true], ["c2", true], ["c3", true]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3"]), errs, 0.5)).toBe(true);
  });

  it("returns false when no matched calls errored (0.0 < 0.5)", () => {
    const errs = new Map([["c1", false], ["c2", false], ["c3", false]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3"]), errs, 0.5)).toBe(false);
  });

  it("returns true at exactly the fraction (0.5 ≥ 0.5)", () => {
    const errs = new Map([["c1", true], ["c2", false], ["c3", true], ["c4", false]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3","c4"]), errs, 0.5)).toBe(true);
  });

  it("returns false when below the fraction (0.5 < 0.66)", () => {
    const errs = new Map([["c1", true], ["c2", false], ["c3", true], ["c4", false]]);
    expect(hasErrorMajority(sigs(["c1","c2","c3","c4"]), errs, 0.66)).toBe(false);
  });

  it("treats unknown call IDs as non-error (no entry in map)", () => {
    const errs = new Map([["c1", true]]);
    expect(hasErrorMajority(sigs(["c1","c2"]), errs, 0.5)).toBe(true);
    expect(hasErrorMajority(sigs(["c1","c2","c3","c4"]), errs, 0.5)).toBe(false);
  });

  it("returns false on empty signature list (vacuously)", () => {
    expect(hasErrorMajority([], new Map(), 0.5)).toBe(false);
  });
});
