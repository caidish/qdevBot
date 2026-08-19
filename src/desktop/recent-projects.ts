import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { DesktopProjectSummary } from "./contract.js";
import { renameReplaceSync } from "./platform-filesystem.js";

export interface DesktopRecentProject {
  projectId: string;
  name: string;
  path: string;
  lastOpenedAt: string;
  available: boolean;
}

export class DesktopRecentProjects {
  constructor(readonly path = join(homedir(), ".qdevbot", "desktop", "recent-projects.json")) {}

  record(project: DesktopProjectSummary): void {
    const records = this.read().filter((item) => item.projectId !== project.projectId && item.path !== project.path);
    records.unshift({
      projectId: project.projectId,
      name: project.name,
      path: project.path,
      lastOpenedAt: new Date().toISOString(),
      available: true,
    });
    this.write(records.slice(0, 20));
  }

  list(): DesktopRecentProject[] {
    return this.read().map((item) => ({ ...item, available: existsSync(item.path) }));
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
    chmodSync(directory, 0o700);
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(records, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameReplaceSync(temporary, this.path);
    chmodSync(this.path, 0o600);
  }
}
