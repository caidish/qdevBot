import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { DesktopDashboardLayout, DesktopNotebookSummary } from "./contract.js";
import type { DesktopProjectStore } from "./project-store.js";

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !path.startsWith(sep));
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

export class DesktopProjectDataService {
  constructor(private readonly store: DesktopProjectStore) {}

  listFiles(relativePath = "") {
    const root = resolve(this.store.projectPath);
    const directory = resolve(root, relativePath);
    if (!within(root, directory)) throw new Error("Project file path escapes the Project directory.");
    if (!existsSync(directory) || !statSync(directory).isDirectory()) {
      throw new Error(`Project directory does not exist: ${relativePath}`);
    }
    return readdirSync(directory)
      .filter((name) => !(relativePath === "" && name === ".qdevbot"))
      .flatMap((name) => {
        const absolute = join(directory, name);
        const info = lstatSync(absolute);
        if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) return [];
        return [{
          name,
          path: relative(root, absolute),
          type: info.isDirectory() ? "directory" as const : "file" as const,
          modifiedAt: info.mtime.toISOString(),
        }];
      })
      .sort((left, right) => left.type === right.type
        ? left.name.localeCompare(right.name)
        : left.type === "directory" ? -1 : 1);
  }

  notebookSummary(experimentId: string): DesktopNotebookSummary {
    const experiment = this.requireExperiment(experimentId);
    const root = resolve(this.store.projectPath);
    const path = resolve(root, experiment.mainNotebook);
    if (!within(root, path)) throw new Error("Main notebook path escapes the Project directory.");
    const notebook = JSON.parse(readFileSync(path, "utf8")) as {
      cells?: Array<{
        id?: string;
        cell_type?: "code" | "markdown" | "raw";
        source?: string | string[];
        execution_count?: number | null;
        outputs?: unknown[];
        metadata?: { execution?: { iopub?: { status?: string } } };
      }>;
    };
    return {
      path: experiment.mainNotebook,
      cells: (notebook.cells ?? []).map((cell, index) => {
        const source = Array.isArray(cell.source) ? cell.source.join("") : cell.source ?? "";
        const outputs = cell.outputs ?? [];
        return {
          cellId: cell.id ?? `cell-${index}`,
          cellType: cell.cell_type ?? "raw",
          sourcePreview: source.slice(0, 240),
          executionCount: cell.execution_count ?? null,
          status: outputs.length > 0 ? "completed" as const : "idle" as const,
          outputSummary: outputs.length > 0 ? `${outputs.length} output${outputs.length === 1 ? "" : "s"}` : undefined,
        };
      }),
      modifiedAt: statSync(path).mtime.toISOString(),
    };
  }

  getDashboardLayout(experimentId: string): DesktopDashboardLayout | null {
    this.requireExperiment(experimentId);
    const path = this.dashboardPath(experimentId);
    return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as DesktopDashboardLayout : null;
  }

  saveDashboardLayout(experimentId: string, layout: DesktopDashboardLayout): DesktopDashboardLayout {
    this.requireExperiment(experimentId);
    if (layout.experimentId !== experimentId) throw new Error("Dashboard layout Experiment does not match the request.");
    const saved = { ...structuredClone(layout), updatedAt: new Date().toISOString() };
    writeJsonAtomic(this.dashboardPath(experimentId), saved);
    return saved;
  }

  private requireExperiment(experimentId: string) {
    const experiment = this.store.getProject().experiments.find((item) => item.experimentId === experimentId);
    if (!experiment) throw new Error(`Unknown Desktop Experiment: ${experimentId}`);
    return experiment;
  }

  private dashboardPath(experimentId: string): string {
    return join(this.store.projectPath, ".qdevbot", "dashboard-layouts", `${experimentId}.json`);
  }
}
