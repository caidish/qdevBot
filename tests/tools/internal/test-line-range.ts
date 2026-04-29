import { describe, it, expect } from "vitest";
import {
  resolveRange,
  formatLineNumber,
  truncateLineByCodepoints,
  formatNumberedLines,
} from "../../../src/tools/internal/line-range.js";

describe("resolveRange", () => {
  it("clamps to file length when no range given (small file)", () => {
    expect(resolveRange(undefined, undefined, 50, 2000)).toEqual([1, 50]);
  });

  it("uses default cap when no range given (large file)", () => {
    expect(resolveRange(undefined, undefined, 5000, 2000)).toEqual([1, 2000]);
  });

  it("respects explicit range", () => {
    expect(resolveRange(100, 200, 5000, 2000)).toEqual([100, 200]);
  });

  it("clamps end_line to total", () => {
    expect(resolveRange(10, 9999, 50, 2000)).toEqual([10, 50]);
  });

  it("clamps start_line below 1 to 1", () => {
    expect(resolveRange(0, 50, 100, 2000)).toEqual([1, 50]);
  });

  it("returns [1, 0] for empty file", () => {
    expect(resolveRange(undefined, undefined, 0, 2000)).toEqual([1, 0]);
  });

  it("swaps when start > end (defensive)", () => {
    const [s, e] = resolveRange(200, 100, 500, 2000);
    expect(s).toBeLessThanOrEqual(e);
  });
});

describe("formatLineNumber", () => {
  it("right-aligns to width 5 with arrow", () => {
    expect(formatLineNumber(42)).toBe("   42→");
  });

  it("handles single digit", () => {
    expect(formatLineNumber(1)).toBe("    1→");
  });

  it("handles 6-digit lines without breaking layout", () => {
    expect(formatLineNumber(123456)).toBe("123456→");
  });
});

describe("truncateLineByCodepoints", () => {
  it("does not truncate short ASCII lines", () => {
    expect(truncateLineByCodepoints("hello", 500)).toBe("hello");
  });

  it("truncates long ASCII lines with marker", () => {
    const line = "x".repeat(600);
    const out = truncateLineByCodepoints(line, 500);
    expect(out.startsWith("x".repeat(500))).toBe(true);
    expect(out).toContain("[truncated, line exceeds 500 chars]");
  });

  it("truncates at code-point boundary, not UTF-16 unit", () => {
    // "🦀" is one code point, two UTF-16 units. Limit at 1 codepoint.
    expect(truncateLineByCodepoints("🦀🦀🦀", 1)).toContain("[truncated");
    expect(truncateLineByCodepoints("🦀", 1)).toBe("🦀");
  });
});

describe("formatNumberedLines", () => {
  it("formats lines with right-aligned numbers", () => {
    const out = formatNumberedLines(["a", "b", "c"], 1);
    expect(out).toBe("    1→a\n    2→b\n    3→c");
  });

  it("starts numbering from given offset", () => {
    const out = formatNumberedLines(["x"], 100);
    expect(out).toBe("  100→x");
  });
});
