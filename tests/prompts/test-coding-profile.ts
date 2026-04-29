import { describe, it, expect } from "vitest";
import { buildCodingProfileSection } from "../../src/prompts/sections/coding-profile.js";

describe("buildCodingProfileSection", () => {
  it("returns null for measurement profile", () => {
    expect(buildCodingProfileSection("measurement")).toBeNull();
  });

  it("returns non-null for coding profile", () => {
    const s = buildCodingProfileSection("coding");
    expect(s).not.toBeNull();
    expect(typeof s).toBe("string");
  });

  it("returns null for undefined profile", () => {
    expect(buildCodingProfileSection(undefined)).toBeNull();
  });

  it("contains all four Karpathy block headings", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toMatch(/Think before coding/i);
    expect(s).toMatch(/Simplicity first/i);
    expect(s).toMatch(/Surgical changes/i);
    // Goal-driven is folded into "Edits and verification"
    expect(s).toMatch(/verifiable goals/i);
  });

  it("contains the four Forge-style block headings", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toMatch(/Verify, don't assume/i);
    expect(s).toMatch(/Edits and verification/i);
    expect(s).toMatch(/Todos/);
    expect(s).toMatch(/Failures/);
  });

  it("contains the lab-control footer mentioning safety_check and instrmcp", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toMatch(/Lab-control/i);
    expect(s).toMatch(/safety_check/);
    expect(s).toMatch(/instrmcp/i);
  });

  it("section length is under 60 lines (project convention)", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s.split("\n").length).toBeLessThanOrEqual(60);
  });

  it("starts with the standard heading", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s.split("\n")[0]).toMatch(/^## Coding profile/);
  });

  it("calls out patch / multi_patch by name", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toContain("`patch`");
    expect(s).toContain("`multi_patch`");
  });

  it("references todo_write by name", () => {
    const s = buildCodingProfileSection("coding")!;
    expect(s).toContain("`todo_write`");
  });
});
