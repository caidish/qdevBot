import { describe, it, expect } from "vitest";
import {
  findExactMatches,
  findNormalizedMatch,
  applyMatch,
} from "../../../src/tools/internal/patch-match.js";

describe("findExactMatches", () => {
  it("finds a single match", () => {
    const matches = findExactMatches("hello world", "world");
    expect(matches).toEqual([{ start: 6, end: 11, line: 1 }]);
  });

  it("finds multiple matches", () => {
    const matches = findExactMatches("aa bb aa cc aa", "aa");
    expect(matches.length).toBe(3);
    expect(matches[0]).toEqual({ start: 0, end: 2, line: 1 });
  });

  it("returns empty array on no match", () => {
    expect(findExactMatches("hello", "xyz")).toEqual([]);
  });

  it("returns line numbers (1-indexed) for each match", () => {
    const text = "line1\nline2 foo\nline3\nline4 foo\n";
    const matches = findExactMatches(text, "foo");
    expect(matches.map((m) => m.line)).toEqual([2, 4]);
  });
});

describe("findNormalizedMatch", () => {
  it("matches when needle has different leading indentation", () => {
    const haystack = "    return true;\n";
    const needle = "return true;\n";
    const m = findNormalizedMatch(haystack, needle);
    expect(m).not.toBeNull();
    // back-mapped range should cover only the "return true;" portion in original
    expect(m!.start).toBe(4);
  });

  it("matches across CRLF/LF boundary", () => {
    const haystack = "a\r\nb\r\nc\r\n";
    const needle = "a\nb\n";
    const m = findNormalizedMatch(haystack, needle);
    expect(m).not.toBeNull();
  });

  it("matches when trailing whitespace differs", () => {
    const haystack = "foo   \nbar\n";
    const needle = "foo\nbar\n";
    const m = findNormalizedMatch(haystack, needle);
    expect(m).not.toBeNull();
  });

  it("returns null when no normalized match", () => {
    expect(findNormalizedMatch("foo bar", "baz")).toBeNull();
  });

  it("returns null when normalized match is ambiguous", () => {
    const haystack = "foo bar\nfoo  bar\n";
    const needle = "foo bar";
    expect(findNormalizedMatch(haystack, needle)).toBeNull();
  });
});

describe("applyMatch — preserves original whitespace on splice", () => {
  it("preserves indentation when fallback matched", () => {
    const haystack = "    return true;\n";
    const m = findNormalizedMatch(haystack, "return true;\n");
    expect(m).not.toBeNull();
    const out = applyMatch(haystack, m!, "return false;\n");
    // original 4-space indent must be preserved BEFORE the splice
    expect(out).toBe("    return false;\n");
  });

  it("substitutes a single exact match", () => {
    const haystack = "hello world";
    const m = findExactMatches(haystack, "world")[0];
    const out = applyMatch(haystack, m, "there");
    expect(out).toBe("hello there");
  });
});
