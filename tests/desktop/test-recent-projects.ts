import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopRecentProjects } from "../../src/desktop/recent-projects.js";
import { expectPrivateMode } from "./private-mode-support.js";

describe("DesktopRecentProjects", () => {
  it("tracks recency, availability, and owner-only persistence", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-recent-"));
    const projectPath = join(root, "project");
    const project = DesktopProjectStore.create(projectPath, "Project").getProject();
    const recent = new DesktopRecentProjects(join(root, "state", "recent.json"));
    recent.record(project);

    expect(recent.list()).toMatchObject([{ projectId: project.projectId, available: true }]);
    expectPrivateMode(recent.path, 0o600);
    rmSync(projectPath, { recursive: true, force: true });
    expect(recent.list()[0].available).toBe(false);
  });
});
