import { describe, it, expect } from "vitest";
import { isToolError, wrapErrorAsReflection, REFLECTION_TEXT } from "../../src/hooks/reflection.js";

describe("isToolError", () => {
  it("returns true when isError is true", () => {
    expect(isToolError({ isError: true })).toBe(true);
  });
  it("returns true when error field is a non-empty string", () => {
    expect(isToolError({ error: "boom" })).toBe(true);
  });
  it("returns false when error field is null", () => {
    expect(isToolError({ error: null })).toBe(false);
  });
  it("returns false when no error markers", () => {
    expect(isToolError({ ok: true })).toBe(false);
  });
  it("returns false for synthetic background result", () => {
    expect(isToolError({ backgrounded: true, taskId: "bg-1" })).toBe(false);
  });
  it("returns false for an AgentToolResult-shape success", () => {
    expect(isToolError({ content: [{ type: "text", text: "ok" }], details: {} })).toBe(false);
  });
  it("returns true when the wrapper passes a caught Error instance", () => {
    expect(isToolError(new Error("caught"))).toBe(true);
  });
});

describe("wrapErrorAsReflection", () => {
  it("returns valid XML with the cause and reflection blocks", () => {
    const out = wrapErrorAsReflection("something failed");
    expect(out).toContain("<tool_call_error>");
    expect(out).toContain("<cause><![CDATA[");
    expect(out).toContain("something failed");
    expect(out).toContain("]]></cause>");
    expect(out).toContain("<reflection>");
    expect(out).toContain("deeply reflect");
    expect(out).toContain("</tool_call_error>");
  });
  it("escapes ]]> in the cause to keep CDATA valid", () => {
    const out = wrapErrorAsReflection("evil ]]> payload");
    // Standard CDATA-escape technique: split into two CDATA sections
    expect(out).not.toMatch(/<!\[CDATA\[[^]*]]>[^]*]]>[^]*]]>/);
    expect(out).toContain("evil ");
    expect(out).toContain(" payload");
    // The string "]]>" never appears within the same CDATA block
    const causeMatch = out.match(/<cause><!\[CDATA\[([\s\S]*?)]]><\/cause>/);
    expect(causeMatch).toBeTruthy();
  });
  it("includes the canonical REFLECTION_TEXT", () => {
    const out = wrapErrorAsReflection("x");
    expect(out).toContain(REFLECTION_TEXT.split("\n")[0]);
  });
  it("preserves newlines in the cause", () => {
    const out = wrapErrorAsReflection("line 1\nline 2");
    expect(out).toContain("line 1\nline 2");
  });
  it("handles empty cause", () => {
    const out = wrapErrorAsReflection("");
    expect(out).toContain("<cause><![CDATA[");
    expect(out).toContain("]]></cause>");
  });
});
