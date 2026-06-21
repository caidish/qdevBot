import { describe, it, expect } from "vitest";
import { needsAnalyticalConclusion } from "../src/final-response.js";

describe("final response guard", () => {
  it("requires a conclusion for log-style measurement status responses", () => {
    const response = [
      "Completed the requested sweep over the configured range.",
      "Ran a second sweep with the smaller step size.",
      "Saved the database to /artifacts/qdevbot.db.",
      "Generated the plot at /artifacts/pinch_off.png.",
      "No further tool calls are running.",
    ].join(" ");

    expect(response.length).toBeGreaterThan(120);
    expect(needsAnalyticalConclusion(response)).toBe(true);
  });
});
