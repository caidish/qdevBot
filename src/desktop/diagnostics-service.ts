import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  linkSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopDiagnosticsSummary,
  type DesktopRuntimeEnvironmentSummary,
} from "./contract.js";
import type { DesktopProjectStore } from "./project-store.js";
import { applyPrivateMode, hasCurrentUserOwnership, isGroupOrWorldAccessible, openNoFollowSync, renameReplaceSync, toPosixRelativePath } from "./platform-filesystem.js";

const MAX_LOG_BYTES = 10 * 1024 * 1024;
const MAX_BUNDLE_SOURCE_BYTES = 50 * 1024 * 1024;

function isPrivateLogFile(path: string, info: Stats): boolean {
  return info.isFile()
    && !info.isSymbolicLink()
    && info.nlink === 1
    && hasCurrentUserOwnership(info, path)
    && !isGroupOrWorldAccessible(info, path)
    && (process.platform === "win32" || (info.mode & 0o777) === 0o600);
}

export interface DesktopDiagnosticsServiceOptions {
  adapterVersion: string;
  codeOssRevision: string;
  runtime?: DesktopRuntimeEnvironmentSummary;
}

export interface DesktopDiagnosticsExportInput {
  destinationPath: string;
  confirmOverwrite?: boolean;
}

function redactSecrets(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[a-zA-Z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:access_?token|api_?key|token|password|secret|credential)=)[^&#\s"']+/gi, "$1[REDACTED]")
    .replace(/("(?:authorization|api[-_]?key|token|password|secret|credential)"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2")
    .replace(/\b(authorization|api[-_]?key|token|password|secret|credential)\s*[:=]\s*[^\s,;&"']+/gi, "$1=[REDACTED]");
}

function redactDiagnosticValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value);
  if (Array.isArray(value)) return value.map(redactDiagnosticValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    /(?:authorization|api[-_]?key|token|password|secret|credential)/i.test(key)
      ? "[REDACTED]"
      : redactDiagnosticValue(item),
  ]));
}

export class DesktopDiagnosticsService {
  constructor(
    private readonly store: DesktopProjectStore,
    private readonly options: DesktopDiagnosticsServiceOptions,
  ) {}

  summary(): DesktopDiagnosticsSummary {
    return {
      privacy: {
        telemetryEnabled: false,
        supportBackendConfigured: false,
        automaticUpdatesEnabled: false,
        exportIsLocalOnly: true,
      },
      adapter: { version: this.options.adapterVersion, schemaVersion: DESKTOP_SCHEMA_VERSION },
      codeOss: { revision: this.options.codeOssRevision },
      runtime: this.options.runtime ? structuredClone(this.options.runtime) : undefined,
    };
  }

  export(input: DesktopDiagnosticsExportInput): {
    path: string;
    sha256: string;
    size: number;
    logCount: number;
    uploaded: false;
  } {
    const destinationPath = input.destinationPath.trim();
    if (!destinationPath || !isAbsolute(destinationPath)) {
      throw new Error("Diagnostics export destination must be an absolute local path.");
    }
    const destination = resolve(destinationPath);
    const parent = resolve(destination, "..");
    if (!existsSync(parent) || lstatSync(parent).isSymbolicLink() || !statSync(parent).isDirectory()) {
      throw new Error("Diagnostics export destination directory must be an existing non-symbolic-link directory.");
    }
    if (existsSync(destination)) {
      if (lstatSync(destination).isSymbolicLink()) throw new Error("Diagnostics export destination cannot be a symbolic link.");
      if (!input.confirmOverwrite) throw new Error("Diagnostics export destination already exists; explicit overwrite confirmation is required.");
      if (!statSync(destination).isFile()) throw new Error("Diagnostics export destination must be a regular file.");
    }

    const logs = this.collectLogs();
    const project = this.store.getProject();
    const bundle = {
      schemaVersion: 1,
      generatedAt: new Date().toISOString(),
      privacy: {
        ...this.summary().privacy,
        uploaded: false,
        note: "This archive was written only to the user-selected local path.",
      },
      components: this.summary(),
      project: {
        projectId: project.projectId,
        name: project.name,
        path: project.path,
        experiments: project.experiments.map((experiment) => ({
          experimentId: experiment.experimentId,
          name: experiment.name,
          sessions: experiment.sessions.map((session) => ({
            sessionId: session.sessionId,
            status: session.status,
            kernelMode: session.kernelMode,
            model: session.model,
            profile: session.profile,
            startedAt: session.startedAt,
            endedAt: session.endedAt,
          })),
        })),
      },
      logs,
    };
    const compressed = gzipSync(Buffer.from(`${JSON.stringify(redactDiagnosticValue(bundle), null, 2)}\n`, "utf8"));
    const temporary = join(parent, `.${relative(parent, destination)}.${process.pid}.${randomUUID()}.tmp`);
    let descriptor: number | null = null;
    try {
      descriptor = openSync(temporary, "wx", 0o600);
      writeFileSync(descriptor, compressed);
      fsyncSync(descriptor);
      const written = fstatSync(descriptor);
      if (written.size !== compressed.byteLength) throw new Error("Diagnostics export was not written completely.");
      closeSync(descriptor);
      descriptor = null;
      if (existsSync(destination)) {
        if (!input.confirmOverwrite) throw new Error("Diagnostics export destination appeared before commit; retry with explicit overwrite confirmation.");
        renameReplaceSync(temporary, destination);
      } else {
        linkSync(temporary, destination);
        unlinkSync(temporary);
      }
      applyPrivateMode(destination, 0o600);
      if (process.platform !== "win32") {
        const parentDescriptor = openSync(realpathSync(parent), "r");
        try {
          fsyncSync(parentDescriptor);
        } finally {
          closeSync(parentDescriptor);
        }
      }
      return {
        path: destination,
        sha256: createHash("sha256").update(compressed).digest("hex"),
        size: compressed.byteLength,
        logCount: logs.length,
        uploaded: false,
      };
    } catch (error) {
      if (descriptor !== null) closeSync(descriptor);
      if (existsSync(temporary)) unlinkSync(temporary);
      throw error;
    }
  }

  private collectLogs(): Array<{ relativePath: string; content: string }> {
    const metadataRoot = join(this.store.projectPath, ".qdevbot");
    const candidates = [
      join(metadataRoot, "operations.jsonl"),
      join(metadataRoot, "safety-state.json"),
      ...this.filesIn(join(metadataRoot, "audit"), ".jsonl"),
      ...this.filesIn(join(metadataRoot, "data-provenance"), ".jsonl"),
      ...this.filesInExperimentDirectories(join(metadataRoot, "raw-logs"), ".jsonl"),
    ];
    let total = 0;
    return candidates.flatMap((path) => {
      if (!existsSync(path)) return [];
      const info = lstatSync(path);
      if (info.isSymbolicLink()) throw new Error(`Diagnostics log cannot be a symbolic link: ${relative(metadataRoot, path)}`);
      if (!isPrivateLogFile(path, info)) {
        throw new Error(`Diagnostics log must be a current-user 0600 private regular file with one link: ${relative(metadataRoot, path)}`);
      }
      if (info.size > MAX_LOG_BYTES) throw new Error(`Diagnostics log exceeds the 10 MiB limit: ${relative(metadataRoot, path)}`);
      total += info.size;
      if (total > MAX_BUNDLE_SOURCE_BYTES) throw new Error("Diagnostics logs exceed the 50 MiB export limit.");
      const descriptor = openNoFollowSync(path, constants.O_RDONLY);
      try {
        const opened = fstatSync(descriptor);
        const current = lstatSync(path);
        if (
          !isPrivateLogFile(path, opened)
          || !isPrivateLogFile(path, current)
          || opened.dev !== current.dev
          || opened.ino !== current.ino
        ) throw new Error(`Diagnostics log changed while it was being opened: ${relative(metadataRoot, path)}`);
        const content = readFileSync(descriptor, "utf8");
        const finished = fstatSync(descriptor);
        const after = lstatSync(path);
        if (
          !isPrivateLogFile(path, finished)
          || !isPrivateLogFile(path, after)
          || opened.dev !== finished.dev
          || opened.ino !== finished.ino
          || opened.dev !== after.dev
          || opened.ino !== after.ino
          || finished.size !== opened.size
          || finished.mtimeMs !== opened.mtimeMs
          || after.size !== finished.size
        ) {
          throw new Error(`Diagnostics log changed during export: ${relative(metadataRoot, path)}`);
        }
        return [{ relativePath: toPosixRelativePath(relative(metadataRoot, path)), content: redactSecrets(content) }];
      } finally {
        closeSync(descriptor);
      }
    });
  }

  private filesIn(directory: string, suffix: string): string[] {
    if (!existsSync(directory)) return [];
    if (lstatSync(directory).isSymbolicLink() || !statSync(directory).isDirectory()) {
      throw new Error(`Diagnostics log directory is invalid: ${relative(this.store.projectPath, directory)}`);
    }
    return readdirSync(directory)
      .filter((name) => name.endsWith(suffix))
      .sort()
      .map((name) => join(directory, name));
  }

  private filesInExperimentDirectories(directory: string, suffix: string): string[] {
    if (!existsSync(directory)) return [];
    if (lstatSync(directory).isSymbolicLink() || !statSync(directory).isDirectory()) {
      throw new Error(`Diagnostics log directory is invalid: ${relative(this.store.projectPath, directory)}`);
    }
    return readdirSync(directory).sort().flatMap((experimentId) => {
      const experimentDirectory = join(directory, experimentId);
      if (lstatSync(experimentDirectory).isSymbolicLink() || !statSync(experimentDirectory).isDirectory()) {
        throw new Error(`Diagnostics Experiment log directory is invalid: ${relative(this.store.projectPath, experimentDirectory)}`);
      }
      return readdirSync(experimentDirectory)
        .filter((name) => name.endsWith(suffix))
        .sort()
        .map((name) => join(experimentDirectory, name));
    });
  }
}
