import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { DesktopLibraryAction, DesktopProjectSummary } from "./contract.js";
import { qdevbotHome } from "../qdevbot-home.js";
import { applyPrivateMode, renameReplaceSync } from "./platform-filesystem.js";

export interface DesktopRecentProject {
  projectId: string;
  name: string;
  path: string;
  lastOpenedAt: string;
  available: boolean;
  pinned?: boolean;
  archivedAt?: string;
  deletedAt?: string;
}

export class DesktopRecentProjects {
  constructor(readonly path = join(qdevbotHome(), "desktop", "recent-projects.json")) {}

  record(project: DesktopProjectSummary): void {
    const current = this.read().find((item) => item.projectId === project.projectId || item.path === project.path);
    const records = this.read().filter((item) => item.projectId !== project.projectId && item.path !== project.path);
    records.unshift({
      projectId: project.projectId,
      name: project.name,
      path: project.path,
      lastOpenedAt: new Date().toISOString(),
      available: true,
      ...(current?.pinned ? { pinned: true } : {}),
    });
    this.write(records.slice(0, 100));
  }

  list(): DesktopRecentProject[] {
    return this.read()
      .map((item) => ({ ...item, available: existsSync(item.path) }))
      .sort((left, right) => {
        const leftGroup = left.deletedAt ? 3 : left.archivedAt ? 2 : left.pinned ? 0 : 1;
        const rightGroup = right.deletedAt ? 3 : right.archivedAt ? 2 : right.pinned ? 0 : 1;
        return leftGroup - rightGroup || right.lastOpenedAt.localeCompare(left.lastOpenedAt);
      });
  }

  manage(projectId: string, projectPath: string, action: DesktopLibraryAction): DesktopRecentProject {
    if (!["pin", "unpin", "archive", "delete", "restore"].includes(action)) {
      throw new Error("Unsupported Project management action.");
    }
    const records = this.read();
    const index = records.findIndex((item) => item.projectId === projectId && item.path === projectPath);
    if (index < 0) throw new Error("Recent Project is no longer in the Library.");
    const current = records[index]!;
    const timestamp = new Date().toISOString();
    const updated: DesktopRecentProject = action === "pin"
      ? { ...current, pinned: true }
      : action === "unpin"
        ? { ...current, pinned: undefined }
        : action === "archive"
          ? { ...current, archivedAt: timestamp, deletedAt: undefined }
          : action === "delete"
            ? { ...current, deletedAt: timestamp, archivedAt: undefined, pinned: undefined }
            : { ...current, archivedAt: undefined, deletedAt: undefined };
    records[index] = updated;
    this.write(records);
    return { ...updated, available: existsSync(updated.path) };
  }

  remove(projectId: string, projectPath: string): void {
    this.write(this.read().filter((item) => item.projectId !== projectId && item.path !== projectPath));
  }

  private read(): DesktopRecentProject[] {
    if (!existsSync(this.path)) return [];
    const parsed = JSON.parse(readFileSync(this.path, "utf8"));
    return Array.isArray(parsed) ? parsed as DesktopRecentProject[] : [];
  }

  private write(records: DesktopRecentProject[]): void {
    const directory = dirname(this.path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    applyPrivateMode(directory, 0o700);
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(records, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameReplaceSync(temporary, this.path);
    applyPrivateMode(this.path, 0o600);
  }
}
