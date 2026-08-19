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
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { DesktopDashboardLayout, DesktopDashboardTemplate, DesktopNotebookSummary } from "./contract.js";
import type { DesktopProjectStore } from "./project-store.js";
import { openNoFollowSync, renameReplaceSync, toPosixRelativePath } from "./platform-filesystem.js";

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !path.startsWith(sep));
}

function isPrivateMetadataPath(relativePath: string): boolean {
  const first = relativePath.split(/[\\/]/).filter(Boolean)[0];
  return first === ".qdevbot";
}

const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DASHBOARD_TEMPLATE_BYTES = 1024 * 1024;
const MAX_DASHBOARD_CARDS = 100;

function notebookOutputText(output: unknown): string | null {
  if (!output || typeof output !== "object" || Array.isArray(output)) return null;
  const value = output as { output_type?: unknown; text?: unknown; data?: unknown };
  let text: unknown;
  if (value.output_type === "stream") {
    text = value.text;
  } else if (
    (value.output_type === "execute_result" || value.output_type === "display_data") &&
    value.data && typeof value.data === "object" && !Array.isArray(value.data)
  ) {
    text = (value.data as Record<string, unknown>)["text/plain"];
  }
  const normalized = Array.isArray(text)
    ? text.every((item) => typeof item === "string") ? text.join("") : ""
    : typeof text === "string" ? text : "";
  const compact = normalized.trim().replace(/\u001b\[[0-9;]*m/g, "");
  return compact ? compact.slice(0, 240) : null;
}

function validateDashboardCards(cards: DesktopDashboardLayout["cards"]): void {
  if (!Array.isArray(cards) || cards.length > MAX_DASHBOARD_CARDS) {
    throw new Error(`Dashboard templates may contain at most ${MAX_DASHBOARD_CARDS} cards.`);
  }
  for (const card of cards) {
    if (
      !card ||
      typeof card.cardId !== "string" || !card.cardId || card.cardId.length > 200 ||
      !["progress", "time-series", "map-2d", "status", "reading"].includes(card.kind) ||
      typeof card.title !== "string" || !card.title || card.title.length > 200 ||
      typeof card.source !== "string" || !card.source || card.source.length > 500 ||
      !card.position ||
      ![card.position.x, card.position.y, card.position.width, card.position.height].every(Number.isFinite) ||
      card.position.width <= 0 || card.position.height <= 0
    ) throw new Error("Dashboard template contains an invalid card.");
  }
}

function validateDashboardLayout(layout: DesktopDashboardLayout, experimentId: string): void {
  if (
    !layout ||
    layout.experimentId !== experimentId ||
    typeof layout.name !== "string" || !layout.name.trim() || layout.name.length > 100 ||
    !Number.isFinite(Date.parse(layout.updatedAt))
  ) throw new Error("Dashboard layout metadata is invalid.");
  validateDashboardCards(layout.cards);
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameReplaceSync(temporary, path);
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
          path: toPosixRelativePath(relative(root, absolute)),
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
    const descriptor = openNoFollowSync(canonical, constants.O_RDONLY);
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
        path: toPosixRelativePath(relative(root, canonical)),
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
        const error = outputs.find((output) =>
          Boolean(output) && typeof output === "object" && !Array.isArray(output) &&
          (output as { output_type?: unknown }).output_type === "error"
        ) as { ename?: unknown; evalue?: unknown } | undefined;
        const errorSummary = error
          ? [error.ename, error.evalue].filter((value) => typeof value === "string" && value.length > 0).join(": ")
          : "";
        const renderedOutput = outputs.map(notebookOutputText).find((value) => value !== null);
        return {
          cellId: cell.id ?? `cell-${index}`,
          cellType: cell.cell_type ?? "raw",
          sourcePreview: source.slice(0, 240),
          executionCount: cell.execution_count ?? null,
          status: error ? "failed" as const : outputs.length > 0 ? "completed" as const : "idle" as const,
          outputSummary: errorSummary || renderedOutput || (outputs.length > 0
            ? `${outputs.length} output${outputs.length === 1 ? "" : "s"}`
            : undefined),
        };
      }),
      modifiedAt: statSync(path).mtime.toISOString(),
    };
  }

  getDashboardLayout(experimentId: string): DesktopDashboardLayout | null {
    this.requireExperiment(experimentId);
    const path = this.dashboardPath(experimentId);
    if (!existsSync(path)) return null;
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Dashboard layout is not a regular file.");
    if (info.size > MAX_DASHBOARD_TEMPLATE_BYTES) throw new Error("Dashboard layout exceeds 1 MiB.");
    const layout = JSON.parse(readFileSync(path, "utf8")) as DesktopDashboardLayout;
    validateDashboardLayout(layout, experimentId);
    return layout;
  }

  saveDashboardLayout(experimentId: string, layout: DesktopDashboardLayout): DesktopDashboardLayout {
    this.requireExperiment(experimentId);
    if (layout.experimentId !== experimentId) throw new Error("Dashboard layout Experiment does not match the request.");
    const saved = { ...structuredClone(layout), updatedAt: new Date().toISOString() };
    validateDashboardLayout(saved, experimentId);
    writeJsonAtomic(this.dashboardPath(experimentId), saved);
    return saved;
  }

  listDashboardTemplates(): DesktopDashboardTemplate[] {
    const directory = this.dashboardTemplateDirectory();
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .map((name) => {
        const path = join(directory, name);
        const info = lstatSync(path);
        if (!info.isFile() || info.isSymbolicLink()) throw new Error(`Dashboard template is not a regular file: ${name}`);
        if (info.size > MAX_DASHBOARD_TEMPLATE_BYTES) throw new Error(`Dashboard template exceeds 1 MiB: ${name}`);
        const template = JSON.parse(readFileSync(path, "utf8")) as DesktopDashboardTemplate;
        if (
          !/^[a-f0-9]{24}$/.test(template.templateId) ||
          `${template.templateId}.json` !== name ||
          !template.name || template.name.length > 100 ||
          !Number.isFinite(Date.parse(template.updatedAt))
        ) throw new Error(`Dashboard template metadata is invalid: ${name}`);
        validateDashboardCards(template.cards);
        return template;
      })
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  applyDashboardTemplate(experimentId: string, templateId: string): DesktopDashboardLayout {
    const template = this.listDashboardTemplates().find((candidate) => candidate.templateId === templateId);
    if (!template) throw new Error(`Unknown Dashboard template: ${templateId}`);
    return this.saveDashboardLayout(experimentId, {
      experimentId,
      name: template.name,
      cards: structuredClone(template.cards),
      templateName: template.name,
      updatedAt: new Date().toISOString(),
    });
  }

  saveDashboardTemplate(
    name: string,
    cards: DesktopDashboardLayout["cards"],
    confirmOverwrite = false,
  ): { template: DesktopDashboardTemplate | null; overwriteRequired: boolean } {
    const normalized = name.trim();
    if (!normalized || normalized.length > 100) throw new Error("Dashboard template name must contain 1–100 characters.");
    validateDashboardCards(cards);
    const template: DesktopDashboardTemplate = {
      templateId: createHash("sha256").update(normalized).digest("hex").slice(0, 24),
      name: normalized,
      cards: structuredClone(cards),
      updatedAt: new Date().toISOString(),
    };
    const path = join(this.dashboardTemplateDirectory(), `${template.templateId}.json`);
    if (existsSync(path) && !confirmOverwrite) return { template: null, overwriteRequired: true };
    writeJsonAtomic(path, template);
    return { template, overwriteRequired: false };
  }

  private requireExperiment(experimentId: string) {
    const experiment = this.store.getProject().experiments.find((item) => item.experimentId === experimentId);
    if (!experiment) throw new Error(`Unknown Desktop Experiment: ${experimentId}`);
    return experiment;
  }

  private dashboardPath(experimentId: string): string {
    const directory = join(this.store.projectPath, ".qdevbot", "dashboard-layouts");
    if (existsSync(directory)) {
      const info = lstatSync(directory);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Dashboard layout directory is unsafe.");
    }
    return join(directory, `${experimentId}.json`);
  }

  private dashboardTemplateDirectory(): string {
    const directory = join(this.store.projectPath, ".qdevbot", "dashboard-templates");
    if (existsSync(directory)) {
      const info = lstatSync(directory);
      if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("Dashboard template directory is unsafe.");
    }
    return directory;
  }
}
