import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readLatestPlanArtifact } from "../src/planning/plan-artifacts.js";

describe("readLatestPlanArtifact", () => {
  it("returns the newest immutable planner file rather than Todo state", () => {
    const workspace = mkdtempSync(join(tmpdir(), "qdevbot-plan-artifact-"));
    const plans = join(workspace, "plans");
    mkdirSync(plans);
    writeFileSync(join(plans, "2026-08-04-gate-sweep-v1.md"), "- [x] Inspect Station\n- [>] Sweep gate\n- [ ] Fit trace\n");

    expect(readLatestPlanArtifact(workspace)).toMatchObject({
      name: "gate-sweep",
      version: "v1",
      steps: [
        { text: "Inspect Station", status: "completed" },
        { text: "Sweep gate", status: "in_progress" },
        { text: "Fit trace", status: "pending" },
      ],
    });
  });

  it("does not follow a plans-directory symlink", () => {
    const workspace = mkdtempSync(join(tmpdir(), "qdevbot-plan-artifact-"));
    const outside = mkdtempSync(join(tmpdir(), "qdevbot-plan-outside-"));
    writeFileSync(join(outside, "2026-08-04-secret-v1.md"), "- [ ] must not appear\n");
    symlinkSync(outside, join(workspace, "plans"));

    expect(readLatestPlanArtifact(workspace)).toBeNull();
  });
});
