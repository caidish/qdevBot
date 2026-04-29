import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";

const CLI = "dist/cli.js"; // built JS path

describe("CLI --profile flag", () => {
  it("accepts --profile coding", () => {
    const r = spawnSync("node", [CLI, "--profile", "coding", "--help"], { encoding: "utf-8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("--profile");
  });

  it("accepts --profile measurement", () => {
    const r = spawnSync("node", [CLI, "--profile", "measurement", "--help"], { encoding: "utf-8" });
    expect(r.status).toBe(0);
  });

  it("rejects --profile foo", () => {
    const r = spawnSync("node", [CLI, "--profile", "foo", "-m", "x"], { encoding: "utf-8" });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("unknown profile: foo");
    expect(r.stderr).toContain("expected: measurement, coding");
  });

  it("help text includes --profile description", () => {
    const r = spawnSync("node", [CLI, "--help"], { encoding: "utf-8" });
    expect(r.stdout).toMatch(/--profile.*Agent profile.*measurement.*coding/);
  });
});
