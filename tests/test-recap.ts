/**
 * P6-T1 (part 1) — recap pure functions: extractRecap, captureRecap
 * (found → truncate; missing → keep prior; maxChars), RECAP_INSTRUCTION shape.
 */

import { describe, it, expect } from "vitest";
import { extractRecap, captureRecap, RECAP_INSTRUCTION } from "../src/goal/recap.js";

describe("recap — extractRecap", () => {
  it("returns the trimmed inner content or null", () => {
    expect(extractRecap("<recap>State: x\nNext: y</recap> then work")).toBe("State: x\nNext: y");
    expect(extractRecap("no recap block here")).toBeNull();
  });
});

describe("recap — captureRecap", () => {
  it("returns the fresh recap when a block is present", () => {
    expect(captureRecap("<recap>fresh</recap>", "old", 1500)).toBe("fresh");
  });

  it("keeps the prior value when no block is present (graceful)", () => {
    expect(captureRecap("just working, no block", "old", 1500)).toBe("old");
    expect(captureRecap("no block", null, 1500)).toBeNull();
  });

  it("truncates to maxChars", () => {
    const long = "x".repeat(50);
    expect(captureRecap(`<recap>${long}</recap>`, null, 10)).toBe("x".repeat(10));
  });
});

describe("recap — RECAP_INSTRUCTION", () => {
  it("asks for a <recap> with State/Done/Next", () => {
    expect(RECAP_INSTRUCTION).toContain("<recap>");
    expect(RECAP_INSTRUCTION).toMatch(/State/);
    expect(RECAP_INSTRUCTION).toMatch(/Done/);
    expect(RECAP_INSTRUCTION).toMatch(/Next/);
  });
});
