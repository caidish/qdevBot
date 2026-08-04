import { linkSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readLatestPlanArtifact, readPlanArtifact } from "../src/planning/plan-artifacts.js";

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

  it("reads only the exact regular single-link artifact beneath the canonical plans directory", () => {
    const workspace = mkdtempSync(join(tmpdir(), "qdevbot-plan-artifact-"));
    const plans = join(workspace, "plans");
    const outside = mkdtempSync(join(tmpdir(), "qdevbot-plan-outside-"));
    mkdirSync(plans);
    const exact = join(plans, "2026-08-04-exact-v2.md");
    const outsideFile = join(outside, "2026-08-04-outside-v1.md");
    writeFileSync(exact, "- [x] Exact Session plan\n");
    writeFileSync(outsideFile, "- [ ] outside\n");

    expect(readPlanArtifact(workspace, exact)).toMatchObject({
      name: "exact",
      version: "v2",
      steps: [{ text: "Exact Session plan", status: "completed" }],
    });
    expect(readPlanArtifact(workspace, outsideFile)).toBeNull();

    const symlink = join(plans, "2026-08-04-symlink-v1.md");
    symlinkSync(outsideFile, symlink);
    expect(readPlanArtifact(workspace, symlink)).toBeNull();

    const hardlink = join(plans, "2026-08-04-hardlink-v1.md");
    linkSync(outsideFile, hardlink);
    expect(readPlanArtifact(workspace, hardlink)).toBeNull();
  });
});
