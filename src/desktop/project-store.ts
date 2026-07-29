import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, relative } from "node:path";
import type {
  DesktopExperimentSummary,
  DesktopKernelMode,
  DesktopProjectSummary,
  DesktopSessionStatus,
  DesktopSessionSummary,
} from "./contract.js";

interface ProjectMetadata extends DesktopProjectSummary {
  metadataVersion: 1;
}

export interface CreateExperimentInput {
  name: string;
  mainNotebook?: string;
  stationSnapshotId?: string;
  stationId?: string;
}

export interface CreateSessionInput {
  experimentId: string;
  kernelMode: DesktopKernelMode;
  model: string;
  qdevbotSessionRef?: string;
}

const METADATA_PATH = join(".qdevbot", "project.json");

function now(): string {
  return new Date().toISOString();
}

function safeSlug(value: string): string {
  const slug = value
    .normalize("NFKD")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return slug || "experiment";
}

function writeJsonAtomic(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

function emptyNotebook(): string {
  return `${JSON.stringify({
    cells: [],
    metadata: { kernelspec: { display_name: "Python 3", language: "python", name: "python3" } },
    nbformat: 4,
    nbformat_minor: 5,
  }, null, 2)}\n`;
}

export class DesktopProjectStore {
  private constructor(
    readonly projectPath: string,
    private metadata: ProjectMetadata,
  ) {}

  static create(
    projectPath: string,
    name: string,
    options: { confirmExisting?: boolean } = {},
  ): DesktopProjectStore {
    mkdirSync(projectPath, { recursive: true });
    const metadataPath = join(projectPath, METADATA_PATH);
    if (existsSync(metadataPath)) return DesktopProjectStore.open(projectPath);

    const existing = readdirSync(projectPath).filter((entry) => entry !== ".DS_Store");
    if (existing.length > 0 && !options.confirmExisting) {
      throw new Error("Project directory is not empty; confirm initialization of the existing directory.");
    }

    for (const directory of ["experiments", "data", "artifacts", ".qdevbot"]) {
      mkdirSync(join(projectPath, directory), { recursive: true });
    }

    const timestamp = now();
    const metadata: ProjectMetadata = {
      metadataVersion: 1,
      projectId: randomUUID(),
      name,
      path: projectPath,
      experiments: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    writeJsonAtomic(metadataPath, metadata);
    return new DesktopProjectStore(projectPath, metadata);
  }

  static open(projectPath: string): DesktopProjectStore {
    const metadataPath = join(projectPath, METADATA_PATH);
    if (!existsSync(metadataPath)) {
      throw new Error("Directory is not an initialized QDevBot Desktop Project.");
    }
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as ProjectMetadata;
    if (metadata.metadataVersion !== 1 || !metadata.projectId || !Array.isArray(metadata.experiments)) {
      throw new Error("Unsupported or invalid QDevBot Desktop Project metadata.");
    }
    metadata.path = projectPath;
    return new DesktopProjectStore(projectPath, metadata);
  }

  getProject(): DesktopProjectSummary {
    return structuredClone(this.metadata);
  }

  createExperiment(input: CreateExperimentInput): DesktopExperimentSummary {
    const experimentId = `${safeSlug(input.name)}-${randomUUID().slice(0, 8)}`;
    const notebookName = input.mainNotebook ? basename(input.mainNotebook) : "experiment.ipynb";
    if (!notebookName.endsWith(".ipynb")) {
      throw new Error("The main notebook must use the .ipynb extension.");
    }

    const experimentDirectory = join(this.projectPath, "experiments", experimentId);
    const notebookPath = join(experimentDirectory, notebookName);
    mkdirSync(experimentDirectory, { recursive: true });
    mkdirSync(join(this.projectPath, "data", experimentId), { recursive: true });
    mkdirSync(join(this.projectPath, "artifacts", experimentId), { recursive: true });
    if (!existsSync(notebookPath)) writeFileSync(notebookPath, emptyNotebook(), "utf8");

    const experiment: DesktopExperimentSummary = {
      experimentId,
      name: input.name,
      mainNotebook: relative(this.projectPath, notebookPath),
      stationSnapshotId: input.stationSnapshotId,
      stationId: input.stationId,
      sessions: [],
      createdAt: now(),
    };
    this.metadata.experiments.push(experiment);
    this.persist();
    return structuredClone(experiment);
  }

  createSession(input: CreateSessionInput): DesktopSessionSummary {
    const experiment = this.requireExperiment(input.experimentId);
    const session: DesktopSessionSummary = {
      sessionId: randomUUID(),
      experimentId: input.experimentId,
      status: "starting",
      kernelMode: input.kernelMode,
      model: input.model,
      qdevbotSessionRef: input.qdevbotSessionRef,
      startedAt: now(),
    };
    experiment.sessions.push(session);
    this.persist();
    return structuredClone(session);
  }

  freezeExperimentStation(experimentId: string, stationSnapshotId: string): DesktopExperimentSummary {
    const experiment = this.requireExperiment(experimentId);
    if (experiment.stationSnapshotId && experiment.stationSnapshotId !== stationSnapshotId) {
      throw new Error("An Experiment's frozen Station snapshot cannot be replaced.");
    }
    experiment.stationSnapshotId = stationSnapshotId;
    this.persist();
    return structuredClone(experiment);
  }

  updateSession(
    sessionId: string,
    update: Partial<Pick<DesktopSessionSummary, "status" | "qdevbotSessionRef" | "endedAt">>,
  ): DesktopSessionSummary {
    for (const experiment of this.metadata.experiments) {
      const session = experiment.sessions.find((candidate) => candidate.sessionId === sessionId);
      if (!session) continue;
      if (update.status) session.status = update.status as DesktopSessionStatus;
      if (update.qdevbotSessionRef !== undefined) session.qdevbotSessionRef = update.qdevbotSessionRef;
      if (update.endedAt !== undefined) session.endedAt = update.endedAt;
      this.persist();
      return structuredClone(session);
    }
    throw new Error(`Unknown Desktop Session: ${sessionId}`);
  }

  private requireExperiment(experimentId: string): DesktopExperimentSummary {
    const experiment = this.metadata.experiments.find((candidate) => candidate.experimentId === experimentId);
    if (!experiment) throw new Error(`Unknown Desktop Experiment: ${experimentId}`);
    return experiment;
  }

  private persist(): void {
    this.metadata.updatedAt = now();
    const metadataPath = join(this.projectPath, METADATA_PATH);
    mkdirSync(dirname(metadataPath), { recursive: true });
    writeJsonAtomic(metadataPath, this.metadata);
  }
}
