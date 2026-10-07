import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopRecentProjects } from "../../src/desktop/recent-projects.js";
import { expectPrivateMode } from "./posix-support.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DesktopRecentProjects", () => {
  it("tracks recency, availability, and owner-only persistence", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-recent-"));
    roots.push(root);
    const projectPath = join(root, "project");
    const project = DesktopProjectStore.create(projectPath, "Project").getProject();
    const recent = new DesktopRecentProjects(join(root, "state", "recent.json"));
    recent.record(project);

    expect(recent.list()).toMatchObject([{ projectId: project.projectId, available: true }]);
    expectPrivateMode(recent.path, 0o600);
    rmSync(projectPath, { recursive: true, force: true });
    expect(recent.list()[0].available).toBe(false);
  });

  it("pins, archives, soft-deletes, and restores without deleting Project files", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-desktop-recent-manage-"));
    roots.push(root);
    const project = DesktopProjectStore.create(join(root, "project"), "Managed Project").getProject();
    const recent = new DesktopRecentProjects(join(root, "state", "recent.json"));
    recent.record(project);

    expect(recent.manage(project.projectId, project.path, "pin").pinned).toBe(true);
    expect(recent.manage(project.projectId, project.path, "archive").archivedAt).toEqual(expect.any(String));
    expect(recent.manage(project.projectId, project.path, "delete")).toMatchObject({
      deletedAt: expect.any(String),
      available: true,
    });
    expect(recent.manage(project.projectId, project.path, "restore")).toMatchObject({
      available: true,
      archivedAt: undefined,
      deletedAt: undefined,
    });
  });
});
