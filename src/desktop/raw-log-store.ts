import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { applyPrivateMode, hasCurrentUserOwnership, isGroupOrWorldAccessible, openCreateNoFollowResultSync, openNoFollowSync } from "./platform-filesystem.js";

export const DESKTOP_RAW_LOG_SOURCES = [
  "agent",
  "instrmcp",
  "jupyter",
  "runtime",
  "safety-provider",
] as const;

export type DesktopRawLogSource = typeof DESKTOP_RAW_LOG_SOURCES[number];

export interface DesktopRawLogRecord {
  recordId: string;
  occurredAt: string;
  source: DesktopRawLogSource;
  event: string;
  sessionId?: string;
  payload: unknown;
}

export interface DesktopRawLogDescriptor {
  source: DesktopRawLogSource;
  size: number;
  recordCount: number;
  updatedAt: string;
}

export interface DesktopRawLogPageOptions {
  source: DesktopRawLogSource;
  after?: string;
  limit?: number;
}

const SOURCE_SET = new Set<string>(DESKTOP_RAW_LOG_SOURCES);
const SECRET_KEY = /(?:authorization|api[-_]?key|token|password|secret|credential)/i;
const EXPERIMENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/;
const EVENT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,199}$/;
const RECORD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const RECORD_KEYS = new Set(["recordId", "occurredAt", "source", "event", "sessionId", "payload"]);
const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_STREAM_BYTES = 128 * 1024 * 1024;

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !path.startsWith(sep));
}

function redactString(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer [REDACTED]")
    .replace(/\bsk-[a-zA-Z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@")
    .replace(/([?&][^&#=]*(?:authorization|api[-_]?key|token|password|secret|credential)[^&#=]*=)[^&#\s"']*/gi, "$1[REDACTED]")
    .replace(/(["']?(?:authorization|api[-_]?key|token|password|secret|credential)["']?\s*[:=]\s*)(["'])[^"']*\2/gi, "$1$2[REDACTED]$2")
    .replace(/\b(authorization|api[-_]?key|token|password|secret|credential)\s*[:=]\s*[^\s,;&"']+/gi, "$1=[REDACTED]");
}

function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactString(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") return "[Unsupported]";
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redact(item, seen));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    SECRET_KEY.test(key) ? "[REDACTED]" : redact(item, seen),
  ]));
}

function requireSource(source: string): asserts source is DesktopRawLogSource {
  if (!SOURCE_SET.has(source)) throw new Error("Raw log source is not allowlisted.");
}

export class DesktopRawLogStore {
  readonly directory: string;
  private readonly metadataRoot: string;
  private readonly rawRoot: string;
  private readonly projectRoot: string;

  constructor(projectPath: string, experimentId: string) {
    if (!EXPERIMENT_ID.test(experimentId)) throw new Error("Raw log Experiment ID is invalid.");
    this.projectRoot = realpathSync(resolve(projectPath));
    this.metadataRoot = join(this.projectRoot, ".qdevbot");
    this.requirePrivateDirectory(this.metadataRoot, "Project metadata directory");

    this.rawRoot = join(this.metadataRoot, "raw-logs");
    if (!existsSync(this.rawRoot)) {
      mkdirSync(this.rawRoot, { mode: 0o700 });
      applyPrivateMode(this.rawRoot, 0o700);
    }
    this.requirePrivateDirectory(this.rawRoot, "Raw log root");
    this.directory = join(this.rawRoot, experimentId);
    if (!existsSync(this.directory)) {
      mkdirSync(this.directory, { mode: 0o700 });
      applyPrivateMode(this.directory, 0o700);
    }
    this.requireSafeDirectoryTree();
  }

  append(input: {
    source: DesktopRawLogSource;
    event: string;
    sessionId?: string;
    payload: unknown;
  }): DesktopRawLogRecord {
    this.requireSafeDirectoryTree();
    requireSource(input.source);
    const event = input.event.trim();
    if (!EVENT_NAME.test(event)) throw new Error("Raw log event must be a safe name containing 1 to 200 characters.");
    if (input.sessionId !== undefined && (!input.sessionId.trim() || input.sessionId.length > 200)) {
      throw new Error("Raw log Session ID must contain 1 to 200 characters.");
    }
    if (!Object.prototype.hasOwnProperty.call(input, "payload") || input.payload === undefined) {
      throw new Error("Raw log payload must be present.");
    }
    const record: DesktopRawLogRecord = {
      recordId: randomUUID(),
      occurredAt: new Date().toISOString(),
      source: input.source,
      event,
      sessionId: input.sessionId,
      payload: redact(input.payload),
    };
    let serialized: string;
    try {
      const body = JSON.stringify(record);
      const persisted = JSON.parse(body) as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(persisted, "payload")) {
        throw new Error("missing payload");
      }
      serialized = `${body}\n`;
    } catch {
      throw new Error("Raw log payload must be JSON serializable and present.");
    }
    if (Buffer.byteLength(serialized, "utf8") > MAX_RECORD_BYTES) {
      throw new Error("Raw log record exceeds the 1 MiB limit.");
    }

    const path = this.pathFor(input.source);
    if (existsSync(path)) this.requireSafeStream(path);
    const opened = openCreateNoFollowResultSync(
      path,
      constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY,
      0o600,
    );
    const descriptor = opened.descriptor;
    try {
      if (opened.created) applyPrivateMode(path, 0o600);
      const before = fstatSync(descriptor);
      const current = lstatSync(path);
      if (
        !this.isPrivateFile(path, before)
        || !this.isPrivateFile(path, current)
        || current.isSymbolicLink()
        || current.dev !== before.dev
        || current.ino !== before.ino
      ) {
        throw new Error("Raw log stream changed while it was being opened; retry the append.");
      }
      if (before.size + Buffer.byteLength(serialized, "utf8") > MAX_STREAM_BYTES) {
        throw new Error("Raw log stream exceeds the 128 MiB limit.");
      }
      writeFileSync(descriptor, serialized, "utf8");
      fsyncSync(descriptor);
      const finished = fstatSync(descriptor);
      const after = lstatSync(path);
      if (
        !this.isPrivateFile(path, finished)
        || !this.isPrivateFile(path, after)
        || after.isSymbolicLink()
        || finished.dev !== before.dev
        || finished.ino !== before.ino
        || after.dev !== before.dev
        || after.ino !== before.ino
        || finished.size !== before.size + Buffer.byteLength(serialized, "utf8")
        || after.size !== finished.size
      ) {
        throw new Error("Raw log stream changed while it was being written; append result is not trusted.");
      }
    } finally {
      closeSync(descriptor);
    }
    return record;
  }

  list(): DesktopRawLogDescriptor[] {
    this.requireSafeDirectoryTree();
    return DESKTOP_RAW_LOG_SOURCES.flatMap((source) => {
      const path = this.pathFor(source);
      if (!existsSync(path)) return [];
      const { records, stat } = this.readStream(source);
      return [{
        source,
        size: stat.size,
        recordCount: records.length,
        updatedAt: new Date(stat.mtimeMs).toISOString(),
      }];
    });
  }

  page(options: DesktopRawLogPageOptions): { records: DesktopRawLogRecord[]; next?: string } {
    this.requireSafeDirectoryTree();
    requireSource(options.source);
    if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1_000)) {
      throw new Error("Raw log page limit must be an integer from 1 to 1000.");
    }
    const path = this.pathFor(options.source);
    if (!existsSync(path)) {
      if (options.after) throw new Error("Raw log pagination cursor is not present in this Experiment stream.");
      return { records: [] };
    }
    const { records } = this.readStream(options.source);
    const afterIndex = options.after
      ? records.findIndex((record) => record.recordId === options.after)
      : -1;
    if (options.after && afterIndex < 0) throw new Error("Raw log pagination cursor is not present in this Experiment stream.");
    const remaining = records.slice(afterIndex + 1);
    if (options.limit === undefined || remaining.length <= options.limit) return { records: remaining };
    const page = remaining.slice(0, options.limit);
    return { records: page, next: page[page.length - 1]!.recordId };
  }

  private pathFor(source: DesktopRawLogSource): string {
    return join(this.directory, `${source}.jsonl`);
  }

  private requireSafeStream(path: string): void {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error("Raw log stream cannot be a symbolic link.");
    if (!this.isPrivateFile(path, info)) {
      throw new Error("Raw log stream must be a current-user 0600 private regular file with one link.");
    }
  }

  private isPrivateFile(path: string, info: Stats): boolean {
    return info.isFile()
      && info.nlink === 1
      && hasCurrentUserOwnership(info, path)
      && !isGroupOrWorldAccessible(info, path)
      && (process.platform === "win32" || (info.mode & 0o777) === 0o600);
  }

  private requirePrivateDirectory(path: string, label: string): void {
    if (!existsSync(path)) throw new Error(`${label} must exist.`);
    const info = lstatSync(path);
    if (
      info.isSymbolicLink()
      || !info.isDirectory()
      || !hasCurrentUserOwnership(info, path)
      || isGroupOrWorldAccessible(info, path)
      || (process.platform !== "win32" && (info.mode & 0o777) !== 0o700)
    ) {
      throw new Error(`${label} must be a current-user 0700 private directory, not a symbolic link.`);
    }
  }

  private requireSafeDirectoryTree(): void {
    this.requirePrivateDirectory(this.metadataRoot, "Project metadata directory");
    this.requirePrivateDirectory(this.rawRoot, "Raw log root");
    this.requirePrivateDirectory(this.directory, "Raw log Experiment directory");
    if (!within(this.projectRoot, realpathSync(this.directory))) {
      throw new Error("Raw log directory must remain inside the Project directory.");
    }
  }

  private readStream(source: DesktopRawLogSource): {
    records: DesktopRawLogRecord[];
    stat: Stats;
  } {
    const path = this.pathFor(source);
    this.requireSafeStream(path);
    const descriptor = openNoFollowSync(path, constants.O_RDONLY);
    try {
      const opened = fstatSync(descriptor);
      const current = lstatSync(path);
      if (
        !this.isPrivateFile(path, opened)
        || !this.isPrivateFile(path, current)
        || current.isSymbolicLink()
        || current.dev !== opened.dev
        || current.ino !== opened.ino
      ) {
        throw new Error("Raw log stream changed while it was being opened; retry the request.");
      }
      if (opened.size > MAX_STREAM_BYTES) throw new Error("Raw log stream exceeds the 128 MiB read limit.");
      const raw = readFileSync(descriptor, "utf8");
      const finished = fstatSync(descriptor);
      const after = lstatSync(path);
      if (
        !this.isPrivateFile(path, finished)
        || !this.isPrivateFile(path, after)
        || after.isSymbolicLink()
        || opened.dev !== finished.dev
        || opened.ino !== finished.ino
        || opened.dev !== after.dev
        || opened.ino !== after.ino
        || opened.size !== finished.size
        || opened.mtimeMs !== finished.mtimeMs
        || finished.size !== after.size
      ) {
        throw new Error("Raw log stream changed while it was being read; retry the request.");
      }
      const recordIds = new Set<string>();
      const records = raw.split("\n").filter(Boolean).map((line, index) => {
        try {
          const value = JSON.parse(line) as DesktopRawLogRecord;
          const keys = value && typeof value === "object" ? Object.keys(value) : [];
          if (
            !value
            || typeof value !== "object"
            || keys.some((key) => !RECORD_KEYS.has(key))
            || !Object.prototype.hasOwnProperty.call(value, "recordId")
            || !Object.prototype.hasOwnProperty.call(value, "occurredAt")
            || !Object.prototype.hasOwnProperty.call(value, "source")
            || !Object.prototype.hasOwnProperty.call(value, "event")
            || !Object.prototype.hasOwnProperty.call(value, "payload")
            || typeof value.recordId !== "string"
            || !RECORD_ID.test(value.recordId)
            || recordIds.has(value.recordId)
            || typeof value.occurredAt !== "string"
            || !Number.isFinite(Date.parse(value.occurredAt))
            || value.source !== source
            || typeof value.event !== "string"
            || !EVENT_NAME.test(value.event)
            || (value.sessionId !== undefined && (
              typeof value.sessionId !== "string"
              || !value.sessionId.trim()
              || value.sessionId.length > 200
            ))
          ) {
            throw new Error("invalid record");
          }
          recordIds.add(value.recordId);
          return { ...value, payload: redact(value.payload) };
        } catch {
          throw new Error(`Raw log stream is corrupted at record ${index + 1}.`);
        }
      });
      return { records, stat: opened };
    } finally {
      closeSync(descriptor);
    }
  }
}
