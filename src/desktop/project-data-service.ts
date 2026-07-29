import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { DesktopDashboardLayout, DesktopNotebookSummary } from "./contract.js";
import type { DesktopProjectStore } from "./project-store.js";

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !path.startsWith(sep));
}

function isPrivateMetadataPath(relativePath: string): boolean {
  const first = relativePath.split(/[\\/]/).filter(Boolean)[0];
  return first === ".qdevbot";
}

const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;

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
    if (isPrivateMetadataPath(relativePath)) throw new Error("Private Desktop metadata is not available through Project files.");
    const directory = resolve(root, relativePath);
    if (!within(root, directory)) throw new Error("Project file path escapes the Project directory.");
    if (isPrivateMetadataPath(relative(root, directory))) throw new Error("Private Desktop metadata is not available through Project files.");
    if (!existsSync(directory) || lstatSync(directory).isSymbolicLink() || !statSync(directory).isDirectory()) {
      throw new Error(`Project directory does not exist: ${relativePath}`);
    }
    if (!within(root, realpathSync(directory))) throw new Error("Project directory resolves outside the Project directory.");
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

  readTextFile(relativePath: string) {
    const requested = relativePath.trim();
    if (!requested) throw new Error("Project file path is required.");
    if (isPrivateMetadataPath(requested)) throw new Error("Private Desktop metadata is not available through Project files.");
    const root = resolve(this.store.projectPath);
    const path = resolve(root, requested);
    if (!within(root, path)) throw new Error("Project file path escapes the Project directory.");
    if (isPrivateMetadataPath(relative(root, path))) throw new Error("Private Desktop metadata is not available through Project files.");
    if (!existsSync(path)) throw new Error(`Project file does not exist: ${requested}`);
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) throw new Error("Project file must be a regular non-symbolic-link file.");
    const canonical = realpathSync(path);
    if (!within(root, canonical)) throw new Error("Project file resolves outside the Project directory.");
    const descriptor = openSync(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(descriptor);
      const current = lstatSync(path);
      if (!opened.isFile() || current.isSymbolicLink() || opened.dev !== current.dev || opened.ino !== current.ino) {
        throw new Error("Project file changed while it was being opened; retry the preview.");
      }
      if (!within(root, realpathSync(path))) throw new Error("Project file resolves outside the Project directory.");
      if (opened.size > MAX_TEXT_FILE_BYTES) {
        throw new Error("Project text preview is limited to 2 MiB; open this file in JupyterLab instead.");
      }
      const bytes = readFileSync(descriptor);
      const finished = fstatSync(descriptor);
      if (finished.size !== opened.size || finished.mtimeMs !== opened.mtimeMs) {
        throw new Error("Project file changed while it was being read; retry the preview.");
      }
      if (bytes.includes(0)) throw new Error("Project file is binary; open it with an appropriate local viewer.");
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error("Project file is not valid UTF-8 text; open it with an appropriate local viewer.");
      }
      return {
        path: relative(root, canonical),
        content,
        encoding: "utf8" as const,
        size: bytes.byteLength,
        modifiedAt: opened.mtime.toISOString(),
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    } finally {
      closeSync(descriptor);
    }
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
