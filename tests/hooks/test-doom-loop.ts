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
