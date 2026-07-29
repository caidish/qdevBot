import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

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
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, "$1[REDACTED]@")
    .replace(/([?&](?:access_?token|api_?key|token|password|secret|credential)=)[^&#\s"']+/gi, "$1[REDACTED]")
    .replace(/\b(authorization|api[-_]?key|token|password|secret|credential)\s*[:=]\s*[^\s,;&"']+/gi, "$1=[REDACTED]");
}

function redact(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === "string") return redactString(value);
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

  constructor(projectPath: string, experimentId: string) {
    if (!EXPERIMENT_ID.test(experimentId)) throw new Error("Raw log Experiment ID is invalid.");
    const projectRoot = realpathSync(resolve(projectPath));
    const metadataRoot = join(projectRoot, ".qdevbot");
    if (!existsSync(metadataRoot) || lstatSync(metadataRoot).isSymbolicLink() || !lstatSync(metadataRoot).isDirectory()) {
      throw new Error("Project metadata directory must be a non-symbolic-link directory.");
    }

    const rawRoot = join(metadataRoot, "raw-logs");
    mkdirSync(rawRoot, { recursive: true, mode: 0o700 });
    if (lstatSync(rawRoot).isSymbolicLink() || !lstatSync(rawRoot).isDirectory()) {
      throw new Error("Raw log root must be a non-symbolic-link directory.");
    }
    this.directory = join(rawRoot, experimentId);
    mkdirSync(this.directory, { mode: 0o700 });
    if (
      lstatSync(this.directory).isSymbolicLink()
      || !lstatSync(this.directory).isDirectory()
      || !within(projectRoot, realpathSync(this.directory))
    ) {
      throw new Error("Raw log directory must be a non-symbolic-link Project directory.");
    }
    chmodSync(rawRoot, 0o700);
    chmodSync(this.directory, 0o700);
  }

  append(input: {
    source: DesktopRawLogSource;
    event: string;
    sessionId?: string;
    payload: unknown;
  }): DesktopRawLogRecord {
    requireSource(input.source);
    const event = input.event.trim();
    if (!EVENT_NAME.test(event)) throw new Error("Raw log event must be a safe name containing 1 to 200 characters.");
    if (input.sessionId !== undefined && (!input.sessionId.trim() || input.sessionId.length > 200)) {
      throw new Error("Raw log Session ID must contain 1 to 200 characters.");
    }
    const record: DesktopRawLogRecord = {
      recordId: randomUUID(),
      occurredAt: new Date().toISOString(),
      source: input.source,
      event,
      sessionId: input.sessionId,
      payload: redact(input.payload),
    };
    const serialized = `${JSON.stringify(record)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_RECORD_BYTES) {
      throw new Error("Raw log record exceeds the 1 MiB limit.");
    }

    const path = this.pathFor(input.source);
    if (existsSync(path)) this.requireSafeStream(path);
    const descriptor = openSync(
      path,
      constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      const before = fstatSync(descriptor);
      const current = lstatSync(path);
      if (
        !before.isFile()
        || before.nlink !== 1
        || current.isSymbolicLink()
        || current.dev !== before.dev
        || current.ino !== before.ino
      ) {
        throw new Error("Raw log stream changed while it was being opened; retry the append.");
      }
      if (before.size + Buffer.byteLength(serialized, "utf8") > MAX_STREAM_BYTES) {
        throw new Error("Raw log stream exceeds the 128 MiB limit.");
      }
      fchmodSync(descriptor, 0o600);
      writeFileSync(descriptor, serialized, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    return record;
  }

  list(): DesktopRawLogDescriptor[] {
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
    requireSource(options.source);
    if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1_000)) {
      throw new Error("Raw log page limit must be an integer from 1 to 1000.");
    }
    const path = this.pathFor(options.source);
    if (!existsSync(path)) return { records: [] };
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
    if (!info.isFile() || info.nlink !== 1) throw new Error("Raw log stream must be a private regular file.");
  }

  private readStream(source: DesktopRawLogSource): {
    records: DesktopRawLogRecord[];
    stat: Stats;
  } {
    const path = this.pathFor(source);
    this.requireSafeStream(path);
    const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = fstatSync(descriptor);
      const current = lstatSync(path);
      if (
        !opened.isFile()
        || opened.nlink !== 1
        || current.isSymbolicLink()
        || current.dev !== opened.dev
        || current.ino !== opened.ino
      ) {
        throw new Error("Raw log stream changed while it was being opened; retry the request.");
      }
      if (opened.size > MAX_STREAM_BYTES) throw new Error("Raw log stream exceeds the 128 MiB read limit.");
      const raw = readFileSync(descriptor, "utf8");
      const finished = fstatSync(descriptor);
      if (opened.size !== finished.size || opened.mtimeMs !== finished.mtimeMs) {
        throw new Error("Raw log stream changed while it was being read; retry the request.");
      }
      const records = raw.split("\n").filter(Boolean).map((line, index) => {
        try {
          const value = JSON.parse(line) as DesktopRawLogRecord;
          if (
            !value
            || typeof value.recordId !== "string"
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
