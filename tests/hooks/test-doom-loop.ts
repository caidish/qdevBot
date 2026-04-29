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
