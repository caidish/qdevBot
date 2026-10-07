import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import type {
  DesktopAgentProfile,
  DesktopExperimentSummary,
  DesktopKernelMode,
  DesktopLibraryAction,
  DesktopProjectSummary,
  DesktopSessionStatus,
  DesktopSessionSummary,
} from "./contract.js";
import { applyPrivateMode, renameReplaceSync, toPosixRelativePath } from "./platform-filesystem.js";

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
  profile?: DesktopAgentProfile;
  qdevbotSessionRef?: string;
}

const METADATA_PATH = join(".qdevbot", "project.json");
const LOCK_PATH = join(".qdevbot", "project.lock");

function pathContains(parent: string, child: string): boolean {
  const remainder = relative(parent, child);
  return remainder === "" || (remainder !== ".." && !remainder.startsWith(`..${sep}`) && !isAbsolute(remainder));
}

function samePath(left: string, right: string): boolean {
  return relative(left, right) === "";
}

function canonicalConfiguredBoundary(path: string | undefined): string | null {
  if (!path || !isAbsolute(path)) return null;
  const requested = resolve(path);
  return existsSync(requested) ? realpathSync(requested) : requested;
}

function trustedDarwinSystemAlias(path: string): boolean {
  if (process.platform !== "darwin") return false;
  if (path === "/var") return realpathSync(path) === "/private/var";
  if (path === "/tmp") return realpathSync(path) === "/private/tmp";
  return false;
}

/** Validate before any Project filesystem mutation. Existing user-selected
 * symlinks are rejected; only macOS's fixed /var and /tmp system aliases are
 * tolerated so ordinary canonical temporary paths remain usable. */
export function validateDesktopProjectPath(projectPath: string): string {
  const requested = resolve(projectPath);
  const chain: string[] = [];
  for (let current = requested; current !== dirname(current); current = dirname(current)) chain.push(current);
  chain.reverse();
  for (const component of chain) {
    if (!existsSync(component)) break;
    const status = lstatSync(component);
    if (status.isSymbolicLink() && !trustedDarwinSystemAlias(component)) {
      throw new Error("Project directory cannot be or traverse a symbolic link.");
    }
  }

  const existing = existsSync(requested);
  if (existing && !lstatSync(requested).isDirectory()) throw new Error("Project path must be a directory.");
  const canonical = existing ? realpathSync(requested) : requested;
  const homes = [...new Set([
    canonicalConfiguredBoundary(homedir()),
    canonicalConfiguredBoundary(process.env.HOME),
    canonicalConfiguredBoundary(process.platform === "win32" ? process.env.USERPROFILE : undefined),
  ].filter((path): path is string => path !== null))];
  const privateStates = [...new Set([
    ...homes.map((home) => canonicalConfiguredBoundary(join(home, ".qdevbot"))),
    canonicalConfiguredBoundary(process.env.QDEVBOT_HOME),
  ].filter((path): path is string => path !== null))];
  if (samePath(canonical, parse(canonical).root) || homes.some((home) => samePath(canonical, home))) {
    throw new Error("Project directory cannot be the filesystem root or HOME directory.");
  }
  if (privateStates.some((privateState) => pathContains(privateState, canonical))) {
    throw new Error("Project directory cannot be inside QDevBot private state.");
  }
  if (existing) {
    try {
      accessSync(canonical, constants.W_OK | constants.X_OK);
    } catch {
      throw new Error("Project directory must be writable by the current user.");
    }
  }
  return canonical;
}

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
  let descriptor: number | null = null;
  try {
    descriptor = openSync(temporary, "wx", 0o600);
    writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameReplaceSync(temporary, path);
    if (process.platform !== "win32") {
      const directoryDescriptor = openSync(dirname(path), "r");
      try {
        fsyncSync(directoryDescriptor);
      } finally {
        closeSync(directoryDescriptor);
      }
    }
  } catch (error) {
    if (descriptor !== null) closeSync(descriptor);
    if (existsSync(temporary)) unlinkSync(temporary);
    throw error;
  }
}

function requireNonEmptyName(value: string, label: string): string {
  const name = value.trim();
  if (!name || name.length > 200) throw new Error(`${label} must contain 1 to 200 characters.`);
  return name;
}

function requireSafeStationSnapshotId(value: string): string {
  if (!/^[a-z0-9][a-z0-9_-]{0,127}$/.test(value)) {
    throw new Error("Unsafe or invalid stationSnapshotId in QDevBot Desktop Project metadata.");
  }
  return value;
}

function parseMetadata(path: string): ProjectMetadata {
  if (lstatSync(path).isSymbolicLink()) throw new Error("Project metadata cannot be a symbolic link.");
  const metadata = JSON.parse(readFileSync(path, "utf8")) as Partial<ProjectMetadata>;
  if (
    metadata.metadataVersion !== 1
    || typeof metadata.projectId !== "string"
    || typeof metadata.name !== "string"
    || typeof metadata.createdAt !== "string"
    || typeof metadata.updatedAt !== "string"
    || !Array.isArray(metadata.experiments)
  ) {
    throw new Error("Unsupported or invalid QDevBot Desktop Project metadata.");
  }
  for (const experiment of metadata.experiments) {
    if (
      !experiment
      || typeof experiment.experimentId !== "string"
      || typeof experiment.name !== "string"
      || typeof experiment.mainNotebook !== "string"
      || typeof experiment.createdAt !== "string"
      || !Array.isArray(experiment.sessions)
    ) {
      throw new Error("Unsupported or invalid QDevBot Desktop Experiment metadata.");
    }
    for (const session of experiment.sessions) {
      if (
        !session
        || typeof session.sessionId !== "string"
        || session.experimentId !== experiment.experimentId
        || !["control", "analysis"].includes(session.kernelMode)
        || !["starting", "running", "completed", "interrupted", "failed", "stopped"].includes(session.status)
        || typeof session.model !== "string"
        || (session.profile !== undefined && !["measurement", "coding"].includes(session.profile))
        || typeof session.startedAt !== "string"
      ) {
        throw new Error("Unsupported or invalid QDevBot Desktop Session metadata.");
      }
      if (
        (session.pinned !== undefined && typeof session.pinned !== "boolean")
        || (session.archivedAt !== undefined && typeof session.archivedAt !== "string")
        || (session.deletedAt !== undefined && typeof session.deletedAt !== "string")
      ) throw new Error("Unsupported or invalid QDevBot Desktop Session management metadata.");
    }
    if (
      (experiment.pinned !== undefined && typeof experiment.pinned !== "boolean")
      || (experiment.archivedAt !== undefined && typeof experiment.archivedAt !== "string")
      || (experiment.deletedAt !== undefined && typeof experiment.deletedAt !== "string")
    ) throw new Error("Unsupported or invalid QDevBot Desktop Experiment management metadata.");
    if (experiment.stationSnapshotId !== undefined) {
      if (typeof experiment.stationSnapshotId !== "string") {
        throw new Error("Unsafe or invalid stationSnapshotId in QDevBot Desktop Project metadata.");
      }
      requireSafeStationSnapshotId(experiment.stationSnapshotId);
    }
  }
  return metadata as ProjectMetadata;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const SESSION_TRANSITIONS: Readonly<Record<DesktopSessionStatus, readonly DesktopSessionStatus[]>> = {
  starting: ["running", "failed", "interrupted", "stopped"],
  running: ["completed", "failed", "interrupted", "stopped"],
  completed: [],
  interrupted: [],
  failed: [],
  stopped: [],
};

function emptyNotebook(): string {
  return `${JSON.stringify({
    cells: [{
      id: "qdevbot-start",
      cell_type: "code",
      source: [],
      metadata: {},
      execution_count: null,
      outputs: [],
    }],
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
    const normalizedName = requireNonEmptyName(name, "Project name");
    const validatedProjectPath = validateDesktopProjectPath(projectPath);
    mkdirSync(validatedProjectPath, { recursive: true });
    const canonicalProjectPath = validateDesktopProjectPath(validatedProjectPath);
    const metadataPath = join(canonicalProjectPath, METADATA_PATH);
    if (existsSync(metadataPath)) return DesktopProjectStore.open(canonicalProjectPath);

    const existing = readdirSync(canonicalProjectPath).filter((entry) => entry !== ".DS_Store");
    if (existing.length > 0 && !options.confirmExisting) {
      throw new Error("Project directory is not empty; confirm initialization of the existing directory.");
    }

    for (const directory of ["experiments", "data", "artifacts", ".qdevbot"]) {
      mkdirSync(join(canonicalProjectPath, directory), { recursive: true });
    }
    applyPrivateMode(join(canonicalProjectPath, ".qdevbot"), 0o700);

    const timestamp = now();
    const metadata: ProjectMetadata = {
      metadataVersion: 1,
      projectId: randomUUID(),
      name: normalizedName,
      path: canonicalProjectPath,
      experiments: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    writeJsonAtomic(metadataPath, metadata);
    return new DesktopProjectStore(canonicalProjectPath, metadata);
  }

  static open(projectPath: string): DesktopProjectStore {
    const canonicalProjectPath = validateDesktopProjectPath(projectPath);
    const metadataPath = join(canonicalProjectPath, METADATA_PATH);
    if (!existsSync(metadataPath)) {
      throw new Error("Directory is not an initialized QDevBot Desktop Project.");
    }
    const metadata = parseMetadata(metadataPath);
    metadata.path = canonicalProjectPath;
    return new DesktopProjectStore(canonicalProjectPath, metadata);
  }

  getProject(): DesktopProjectSummary {
    this.reload();
    return structuredClone(this.metadata);
  }

  createExperiment(input: CreateExperimentInput): DesktopExperimentSummary {
    const name = requireNonEmptyName(input.name, "Experiment name");
    const experimentId = `${safeSlug(name)}-${randomUUID().slice(0, 8)}`;
    const notebookName = input.mainNotebook ? basename(input.mainNotebook) : "experiment.ipynb";
    if (!notebookName.endsWith(".ipynb")) {
      throw new Error("The main notebook must use the .ipynb extension.");
    }

    return this.mutate(() => {
      if (this.metadata.experiments.some((experiment) => experiment.name.localeCompare(name, undefined, { sensitivity: "accent" }) === 0)) {
        throw new Error(`An Experiment named “${name}” already exists in this Project.`);
      }
      const experimentDirectory = join(this.projectPath, "experiments", experimentId);
      const notebookPath = join(experimentDirectory, notebookName);
      mkdirSync(experimentDirectory, { recursive: false });
      mkdirSync(join(this.projectPath, "data", experimentId), { recursive: false });
      mkdirSync(join(this.projectPath, "artifacts", experimentId), { recursive: false });
      if (!existsSync(notebookPath)) writeFileSync(notebookPath, emptyNotebook(), { encoding: "utf8", mode: 0o600 });

      const experiment: DesktopExperimentSummary = {
        experimentId,
        name,
        mainNotebook: toPosixRelativePath(relative(this.projectPath, notebookPath)),
        stationSnapshotId: input.stationSnapshotId,
        stationId: input.stationId,
        sessions: [],
        createdAt: now(),
      };
      this.metadata.experiments.push(experiment);
      return structuredClone(experiment);
    });
  }

  createSession(input: CreateSessionInput): DesktopSessionSummary {
    const model = requireNonEmptyName(input.model, "Session model");
    return this.mutate(() => {
      const experiment = this.requireExperiment(input.experimentId);
      const session: DesktopSessionSummary = {
        sessionId: randomUUID(),
        experimentId: input.experimentId,
        status: "starting",
        kernelMode: input.kernelMode,
        model,
        profile: input.profile ?? "measurement",
        qdevbotSessionRef: input.qdevbotSessionRef,
        startedAt: now(),
      };
      experiment.sessions.push(session);
      return structuredClone(session);
    });
  }

  freezeExperimentStation(experimentId: string, stationSnapshotId: string): DesktopExperimentSummary {
    const safeStationSnapshotId = requireSafeStationSnapshotId(stationSnapshotId);
    return this.mutate(() => {
      const experiment = this.requireExperiment(experimentId);
      if (experiment.stationSnapshotId && experiment.stationSnapshotId !== safeStationSnapshotId) {
        throw new Error("An Experiment's frozen Station snapshot cannot be replaced.");
      }
      experiment.stationSnapshotId = safeStationSnapshotId;
      return structuredClone(experiment);
    });
  }

  updateSession(
    sessionId: string,
    update: Partial<Pick<DesktopSessionSummary, "status" | "qdevbotSessionRef" | "endedAt">>,
  ): DesktopSessionSummary {
    return this.mutate(() => {
      for (const experiment of this.metadata.experiments) {
        const session = experiment.sessions.find((candidate) => candidate.sessionId === sessionId);
        if (!session) continue;
        if (update.status && update.status !== session.status) {
          if (!SESSION_TRANSITIONS[session.status].includes(update.status)) {
            throw new Error(`Session status cannot transition from ${session.status} to ${update.status}.`);
          }
          session.status = update.status;
        }
        if (update.qdevbotSessionRef !== undefined) session.qdevbotSessionRef = update.qdevbotSessionRef;
        if (update.endedAt !== undefined) session.endedAt = update.endedAt;
        return structuredClone(session);
      }
      throw new Error(`Unknown Desktop Session: ${sessionId}`);
    });
  }

  manageExperiment(experimentId: string, action: DesktopLibraryAction): DesktopExperimentSummary {
    return this.mutate(() => {
      const experiment = this.requireExperiment(experimentId);
      this.applyLibraryAction(experiment, action);
      return structuredClone(experiment);
    });
  }

  manageSession(experimentId: string, sessionId: string, action: DesktopLibraryAction): DesktopSessionSummary {
    return this.mutate(() => {
      const experiment = this.requireExperiment(experimentId);
      const session = experiment.sessions.find((candidate) => candidate.sessionId === sessionId);
      if (!session) throw new Error(`Unknown Desktop Session: ${sessionId}`);
      this.applyLibraryAction(session, action);
      return structuredClone(session);
    });
  }

  private applyLibraryAction(
    item: { pinned?: boolean; archivedAt?: string; deletedAt?: string },
    action: DesktopLibraryAction,
  ): void {
    if (!["pin", "unpin", "archive", "delete", "restore"].includes(action)) {
      throw new Error("Unsupported Project Library management action.");
    }
    const timestamp = now();
    if (action === "pin") item.pinned = true;
    else if (action === "unpin") delete item.pinned;
    else if (action === "archive") {
      item.archivedAt = timestamp;
      delete item.deletedAt;
    } else if (action === "delete") {
      item.deletedAt = timestamp;
      delete item.archivedAt;
      delete item.pinned;
    } else {
      delete item.archivedAt;
      delete item.deletedAt;
    }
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

  private reload(): void {
    const metadataPath = join(this.projectPath, METADATA_PATH);
    const latest = parseMetadata(metadataPath);
    if (latest.projectId !== this.metadata.projectId) {
      throw new Error("Project identity changed on disk; reopen the Project explicitly.");
    }
    latest.path = this.projectPath;
    this.metadata = latest;
  }

  private mutate<T>(operation: () => T): T {
    const lockPath = join(this.projectPath, LOCK_PATH);
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    const acquire = (): number => {
      try {
        return openSync(lockPath, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !this.recoverStaleLock(lockPath)) throw error;
        return openSync(lockPath, "wx", 0o600);
      }
    };
    let descriptor: number;
    try {
      descriptor = acquire();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error("Project metadata is being changed by another Desktop process; retry after it finishes.");
      }
      throw error;
    }
    const lockIdentity = fstatSync(descriptor);
    try {
      writeFileSync(descriptor, `${JSON.stringify({ pid: process.pid, createdAt: now() })}\n`, "utf8");
      fsyncSync(descriptor);
      this.reload();
      const result = operation();
      this.persist();
      return result;
    } finally {
      closeSync(descriptor);
      if (existsSync(lockPath) && lstatSync(lockPath).ino === lockIdentity.ino) unlinkSync(lockPath);
    }
  }

  private recoverStaleLock(lockPath: string): boolean {
    try {
      if (lstatSync(lockPath).isSymbolicLink()) return false;
      const record = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
      if (typeof record.pid !== "number" || processIsAlive(record.pid)) return false;
      unlinkSync(lockPath);
      return true;
    } catch {
      // A just-created or malformed lock is not safe to remove immediately.
      return statSync(lockPath).mtimeMs < Date.now() - 10 * 60 * 1000
        ? (unlinkSync(lockPath), true)
        : false;
    }
  }
}
