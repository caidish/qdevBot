import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DesktopDataProvenanceEntry } from "./contract.js";
import type { DesktopProjectStore } from "./project-store.js";
import { openNoFollowSync, toPosixRelativePath } from "./platform-filesystem.js";

const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_PROVENANCE_LOG_BYTES = 10 * 1024 * 1024;
const COPY_BUFFER_BYTES = 1024 * 1024;

export interface DesktopExternalDataInput {
  experimentId: string;
  sessionId?: string;
  sourcePath: string;
}

export interface DesktopExternalDataCopyInput extends DesktopExternalDataInput {
  destinationKind: "data" | "artifacts";
  destinationName?: string;
}

export interface DesktopProjectOutputInput {
  experimentId: string;
  sessionId?: string;
  sourceKind: "measureit" | "qdevbot" | "instrmcp";
  relativePath: string;
  outputId?: string;
  measurementId?: string;
  expectedSha256?: string;
}

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !path.startsWith(sep));
}

function appendJsonLine(path: string, value: unknown): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory()) {
    throw new Error("Data provenance directory must be a non-symbolic-link directory.");
  }
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new Error("Data provenance log cannot be a symbolic link.");
  }
  const descriptor = openSync(
    path,
    constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(descriptor, `${JSON.stringify(value)}\n`, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export class DesktopDataProvenanceService {
  constructor(private readonly store: DesktopProjectStore) {}

  pathFor(experimentId: string): string {
    this.requireExperiment(experimentId);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(experimentId)) {
      throw new Error("Data provenance Experiment ID is invalid.");
    }
    const projectRoot = realpathSync(this.store.projectPath);
    const metadataRoot = join(projectRoot, ".qdevbot");
    if (!existsSync(metadataRoot) || lstatSync(metadataRoot).isSymbolicLink() || !lstatSync(metadataRoot).isDirectory()) {
      throw new Error("Project metadata directory must be a non-symbolic-link directory.");
    }
    if (!within(projectRoot, realpathSync(metadataRoot))) {
      throw new Error("Project metadata directory resolves outside the Project.");
    }
    return join(metadataRoot, "data-provenance", `${experimentId}.jsonl`);
  }

  discoverExternal(input: DesktopExternalDataInput): {
    provenance: DesktopDataProvenanceEntry;
    sourceType: "file" | "directory";
  } {
    this.requireOwnership(input.experimentId, input.sessionId);
    const source = this.resolveExternal(input.sourcePath);
    const info = statSync(source.canonical);
    if (!info.isFile() && !info.isDirectory()) {
      throw new Error("External data source must be a regular file or directory.");
    }
    const provenance = this.record({
      experimentId: input.experimentId,
      sessionId: input.sessionId,
      operation: "discover",
      sourceKind: "external",
      sourcePath: source.canonical,
      sourceModifiedAt: info.mtime.toISOString(),
      sourceSize: info.isFile() ? info.size : undefined,
    });
    return { provenance, sourceType: info.isFile() ? "file" : "directory" };
  }

  readExternalText(input: DesktopExternalDataInput): {
    file: { path: string; content: string; encoding: "utf8"; size: number; modifiedAt: string };
    provenance: DesktopDataProvenanceEntry;
  } {
    this.requireOwnership(input.experimentId, input.sessionId);
    const source = this.resolveExternal(input.sourcePath, true);
    const descriptor = openNoFollowSync(source.canonical, constants.O_RDONLY);
    try {
      const opened = fstatSync(descriptor);
      if (!opened.isFile()) throw new Error("External data source must be a regular file.");
      const current = lstatSync(source.canonical);
      if (current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error("External data source changed while it was being opened; retry the preview.");
      }
      if (opened.size > MAX_TEXT_FILE_BYTES) {
        throw new Error("External text preview is limited to 2 MiB; copy or open the file with an appropriate local tool.");
      }
      const bytes = readFileSync(descriptor);
      const finished = fstatSync(descriptor);
      if (finished.size !== opened.size || finished.mtimeMs !== opened.mtimeMs) {
        throw new Error("External data source changed while it was being read; retry the preview.");
      }
      if (bytes.includes(0)) throw new Error("External data source is binary; use an appropriate local viewer.");
      let content: string;
      try {
        content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch {
        throw new Error("External data source is not valid UTF-8 text; use an appropriate local viewer.");
      }
      const provenance = this.record({
        experimentId: input.experimentId,
        sessionId: input.sessionId,
        operation: "read",
        sourceKind: "external",
        sourcePath: source.canonical,
        sourceModifiedAt: opened.mtime.toISOString(),
        sourceSize: opened.size,
      });
      return {
        file: {
          path: source.canonical,
          content,
          encoding: "utf8",
          size: bytes.byteLength,
          modifiedAt: opened.mtime.toISOString(),
        },
        provenance,
      };
    } finally {
      closeSync(descriptor);
    }
  }

  copyExternal(input: DesktopExternalDataCopyInput): { provenance: DesktopDataProvenanceEntry } {
    this.requireOwnership(input.experimentId, input.sessionId);
    const source = this.resolveExternal(input.sourcePath, true);
    const name = input.destinationName?.trim() || basename(source.canonical);
    if (!name || name.length > 255 || name.includes("\0") || name !== basename(name) || name === "." || name === "..") {
      throw new Error("External copy destination must be a single file name.");
    }
    const destinationDirectory = this.requireExperimentDirectory(input.destinationKind, input.experimentId);
    const destination = join(destinationDirectory, name);
    if (existsSync(destination)) throw new Error(`Project destination already exists: ${relative(this.store.projectPath, destination)}`);
    const temporary = join(destinationDirectory, `.${name}.${process.pid}.${randomUUID()}.tmp`);
    let sourceDescriptor: number | null = null;
    let destinationDescriptor: number | null = null;
    let destinationCommitted = false;
    try {
      sourceDescriptor = openNoFollowSync(source.canonical, constants.O_RDONLY);
      const opened = fstatSync(sourceDescriptor);
      if (!opened.isFile()) throw new Error("External data source must be a regular file.");
      const current = lstatSync(source.canonical);
      if (current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error("External data source changed while it was being opened; no Project copy was committed.");
      }
      destinationDescriptor = openSync(temporary, "wx", 0o600);
      const digest = createHash("sha256");
      const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
      let offset = 0;
      while (offset < opened.size) {
        const count = readSync(sourceDescriptor, buffer, 0, Math.min(buffer.length, opened.size - offset), offset);
        if (count === 0) break;
        digest.update(buffer.subarray(0, count));
        let written = 0;
        while (written < count) {
          const countWritten = writeSync(destinationDescriptor, buffer, written, count - written);
          if (countWritten <= 0) throw new Error("Project copy stopped before all bytes were written.");
          written += countWritten;
        }
        offset += count;
      }
      if (offset !== opened.size) throw new Error("External data source ended before the copy completed.");
      fsyncSync(destinationDescriptor);
      const finished = fstatSync(sourceDescriptor);
      if (finished.size !== opened.size || finished.mtimeMs !== opened.mtimeMs) {
        throw new Error("External data source changed while it was being copied; no Project copy was committed.");
      }
      closeSync(destinationDescriptor);
      destinationDescriptor = null;
      linkSync(temporary, destination);
      destinationCommitted = true;
      unlinkSync(temporary);
      if (process.platform !== "win32") {
        const directoryDescriptor = openSync(destinationDirectory, "r");
        try {
          fsyncSync(directoryDescriptor);
        } finally {
          closeSync(directoryDescriptor);
        }
      }
      const copiedAt = new Date().toISOString();
      const provenance = this.record({
        experimentId: input.experimentId,
        sessionId: input.sessionId,
        operation: "copy",
        sourceKind: "external",
        sourcePath: source.canonical,
        sourceModifiedAt: opened.mtime.toISOString(),
        sourceSize: opened.size,
        destinationPath: toPosixRelativePath(relative(this.store.projectPath, destination)),
        copiedAt,
        sha256: digest.digest("hex"),
      });
      return { provenance };
    } catch (error) {
      if (destinationDescriptor !== null) closeSync(destinationDescriptor);
      if (existsSync(temporary)) unlinkSync(temporary);
      if (destinationCommitted && existsSync(destination)) unlinkSync(destination);
      throw error;
    } finally {
      if (sourceDescriptor !== null) closeSync(sourceDescriptor);
    }
  }

  recordProjectOutput(input: DesktopProjectOutputInput): DesktopDataProvenanceEntry {
    this.requireOwnership(input.experimentId, input.sessionId);
    if (input.expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(input.expectedSha256)) {
      throw new Error("Expected Project output SHA-256 is invalid.");
    }
    const projectRoot = realpathSync(this.store.projectPath);
    const requested = resolve(projectRoot, input.relativePath);
    if (!within(projectRoot, requested)) throw new Error("Project output path escapes the Project directory.");
    const allowedRoots = [
      this.requireExperimentDirectory("data", input.experimentId),
      this.requireExperimentDirectory("artifacts", input.experimentId),
    ];
    if (!allowedRoots.some((root) => within(root, requested))) {
      throw new Error("Project output must belong to the Experiment data or artifact directory.");
    }
    if (!existsSync(requested) || lstatSync(requested).isSymbolicLink() || !lstatSync(requested).isFile()) {
      throw new Error("Project output must be an existing regular non-symbolic-link file.");
    }
    const canonical = realpathSync(requested);
    if (!allowedRoots.some((root) => within(root, canonical))) {
      throw new Error("Project output resolves outside the Experiment data or artifact directory.");
    }
    const descriptor = openNoFollowSync(canonical, constants.O_RDONLY);
    try {
      const opened = fstatSync(descriptor);
      const current = lstatSync(requested);
      if (current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error("Project output changed while it was being opened; retry after the write completes.");
      }
      const digest = createHash("sha256");
      const buffer = Buffer.allocUnsafe(COPY_BUFFER_BYTES);
      let offset = 0;
      while (offset < opened.size) {
        const count = readSync(descriptor, buffer, 0, Math.min(buffer.length, opened.size - offset), offset);
        if (count === 0) break;
        digest.update(buffer.subarray(0, count));
        offset += count;
      }
      if (offset !== opened.size) throw new Error("Project output ended before provenance hashing completed.");
      const finished = fstatSync(descriptor);
      if (finished.size !== opened.size || finished.mtimeMs !== opened.mtimeMs) {
        throw new Error("Project output changed while provenance was recorded; retry after the write completes.");
      }
      const sha256 = digest.digest("hex");
      if (input.expectedSha256 !== undefined && sha256 !== input.expectedSha256) {
        throw new Error(`Published output ${input.outputId ?? input.relativePath} does not match its declared content SHA-256.`);
      }
      const candidate: Omit<DesktopDataProvenanceEntry, "provenanceId" | "observedAt"> = {
        experimentId: input.experimentId,
        sessionId: input.sessionId,
        operation: "output",
        sourceKind: input.sourceKind,
        sourcePath: toPosixRelativePath(relative(projectRoot, canonical)),
        sourceModifiedAt: opened.mtime.toISOString(),
        sourceSize: opened.size,
        sha256,
        ...(input.outputId ? { outputId: input.outputId } : {}),
        ...(input.measurementId ? { measurementId: input.measurementId } : {}),
      };
      if (input.outputId) {
        const existing = this.list(input.experimentId).find((entry) => (
          entry.operation === "output" &&
          entry.sessionId === input.sessionId &&
          entry.outputId === input.outputId
        ));
        if (existing) {
          if (
            existing.sourceKind !== candidate.sourceKind ||
            existing.sourcePath !== candidate.sourcePath ||
            existing.sha256 !== candidate.sha256 ||
            existing.measurementId !== candidate.measurementId
          ) {
            throw new Error(`Published output ${input.outputId} is immutable within its Session.`);
          }
          return existing;
        }
      }
      return this.record(candidate);
    } finally {
      closeSync(descriptor);
    }
  }

  list(experimentId: string): DesktopDataProvenanceEntry[] {
    const path = this.pathFor(experimentId);
    if (!existsSync(path)) return [];
    const info = lstatSync(path);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error("Data provenance log must be a regular non-symbolic-link file.");
    }
    if (info.size > MAX_PROVENANCE_LOG_BYTES) throw new Error("Data provenance log exceeds the 10 MiB read limit.");
    const descriptor = openNoFollowSync(path, constants.O_RDONLY);
    let raw: string;
    try {
      const opened = fstatSync(descriptor);
      raw = readFileSync(descriptor, "utf8");
      const finished = fstatSync(descriptor);
      if (finished.size !== opened.size || finished.mtimeMs !== opened.mtimeMs) {
        throw new Error("Data provenance log changed while it was being read; retry the request.");
      }
    } finally {
      closeSync(descriptor);
    }
    return raw
      .split("\n")
      .filter(Boolean)
      .map((line, index) => {
        try {
          const entry = JSON.parse(line) as DesktopDataProvenanceEntry;
          if (
            !entry
            || typeof entry.provenanceId !== "string"
            || entry.experimentId !== experimentId
            || (entry.sessionId !== undefined && typeof entry.sessionId !== "string")
            || !["discover", "read", "copy", "output"].includes(entry.operation)
            || !["external", "measureit", "qdevbot", "instrmcp"].includes(entry.sourceKind)
            || typeof entry.sourcePath !== "string"
            || !Number.isFinite(Date.parse(entry.observedAt))
            || !Number.isFinite(Date.parse(entry.sourceModifiedAt))
            || (entry.outputId !== undefined && typeof entry.outputId !== "string")
            || (entry.measurementId !== undefined && typeof entry.measurementId !== "string")
          ) {
            throw new Error("invalid record");
          }
          return entry;
        } catch {
          throw new Error(`Data provenance log is corrupted at record ${index + 1}.`);
        }
      });
  }

  private record(input: Omit<DesktopDataProvenanceEntry, "provenanceId" | "observedAt">): DesktopDataProvenanceEntry {
    const entry: DesktopDataProvenanceEntry = {
      provenanceId: randomUUID(),
      observedAt: new Date().toISOString(),
      ...input,
    };
    appendJsonLine(this.pathFor(input.experimentId), entry);
    return entry;
  }

  private resolveExternal(sourcePath: string, requireFile = false): { canonical: string } {
    const requested = sourcePath.trim();
    if (!requested || !isAbsolute(requested)) throw new Error("External data source path must be absolute.");
    const resolved = resolve(requested);
    if (!existsSync(resolved)) throw new Error(`External data source does not exist: ${requested}`);
    const requestedInfo = lstatSync(resolved);
    if (requestedInfo.isSymbolicLink()) throw new Error("External data source cannot be a symbolic link.");
    if (requireFile && !requestedInfo.isFile()) throw new Error("External data source must be a regular file.");
    const canonical = realpathSync(resolved);
    const projectRoot = realpathSync(this.store.projectPath);
    if (within(projectRoot, canonical)) {
      throw new Error("External data source must be outside the Project; use Project file browsing for Project-owned data.");
    }
    return { canonical };
  }

  private requireExperimentDirectory(kind: "data" | "artifacts", experimentId: string): string {
    const projectRoot = realpathSync(this.store.projectPath);
    const root = join(projectRoot, kind);
    if (!existsSync(root)) mkdirSync(root, { mode: 0o700 });
    if (lstatSync(root).isSymbolicLink() || !lstatSync(root).isDirectory()) {
      throw new Error(`Project ${kind} root must be a non-symbolic-link directory.`);
    }
    if (!within(projectRoot, realpathSync(root))) throw new Error(`Project ${kind} root resolves outside the Project.`);
    const directory = join(root, experimentId);
    if (!existsSync(directory)) mkdirSync(directory, { mode: 0o700 });
    if (lstatSync(directory).isSymbolicLink() || !lstatSync(directory).isDirectory()) {
      throw new Error(`Experiment ${kind} directory must be a non-symbolic-link directory.`);
    }
    const canonical = realpathSync(directory);
    if (!within(projectRoot, canonical)) throw new Error(`Experiment ${kind} directory resolves outside the Project.`);
    return canonical;
  }

  private requireOwnership(experimentId: string, sessionId?: string): void {
    const experiment = this.requireExperiment(experimentId);
    if (sessionId && !experiment.sessions.some((session) => session.sessionId === sessionId)) {
      throw new Error(`Session ${sessionId} does not belong to Experiment ${experimentId}.`);
    }
  }

  private requireExperiment(experimentId: string) {
    const experiment = this.store.getProject().experiments.find((item) => item.experimentId === experimentId);
    if (!experiment) throw new Error(`Unknown Desktop Experiment: ${experimentId}`);
    return experiment;
  }
}
