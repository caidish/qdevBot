import {
  chmodSync,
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
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { DesktopAuditEntry } from "./contract.js";
import { openNoFollowSync } from "./platform-filesystem.js";

const SECRET_KEY = /(?:authorization|api[-_]?key|token|password|secret|credential)/i;
const MAX_DETAILS_BYTES = 64 * 1024;
const MAX_AUDIT_BYTES = 64 * 1024 * 1024;
const AUDIT_CATEGORIES = new Set<DesktopAuditEntry["category"]>([
  "agent", "station", "consent", "tool", "lifecycle", "data", "safety", "recovery",
]);

export interface DesktopAuditListOptions {
  after?: string;
  limit?: number;
  categories?: DesktopAuditEntry["category"][];
  sessionId?: string;
  query?: string;
}

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !path.startsWith(sep));
}

function redactString(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/\b(authorization|api[-_]?key|token|password|secret|credential)\s*[:=]\s*[^\s,;&]+/gi, "$1=[REDACTED]")
    .replace(/\bsk-[a-zA-Z0-9_-]{8,}\b/g, "[REDACTED]");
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
export class DesktopAuditStore {
  readonly path: string;

  constructor(projectPath: string, experimentId: string) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}$/.test(experimentId)) {
      throw new Error("Audit Experiment ID is invalid.");
    }
    const projectRoot = realpathSync(resolve(projectPath));
    const metadataRoot = join(projectRoot, ".qdevbot");
    if (!existsSync(metadataRoot) || lstatSync(metadataRoot).isSymbolicLink() || !lstatSync(metadataRoot).isDirectory()) {
      throw new Error("Project metadata directory must be a non-symbolic-link directory.");
    }
    this.path = join(metadataRoot, "audit", `${experimentId}.jsonl`);
    const directory = dirname(this.path);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (
      lstatSync(directory).isSymbolicLink()
      || !lstatSync(directory).isDirectory()
      || !within(projectRoot, realpathSync(directory))
    ) {
      throw new Error("Audit directory must be a non-symbolic-link directory.");
    }
  }

  append(input: Omit<DesktopAuditEntry, "auditId" | "occurredAt">): DesktopAuditEntry {
    const summary = redactString(input.summary.trim());
    if (!summary || summary.length > 500) throw new Error("Audit summary must contain 1 to 500 characters.");
    const details = input.details ? redact(input.details) as Record<string, unknown> : undefined;
    if (details && Buffer.byteLength(JSON.stringify(details), "utf8") > MAX_DETAILS_BYTES) {
      throw new Error("Audit details exceed the 64 KiB record limit.");
    }
    const entry: DesktopAuditEntry = {
      auditId: randomUUID(),
      occurredAt: new Date().toISOString(),
      category: input.category,
      summary,
      requestId: input.requestId,
      sessionId: input.sessionId,
      operationId: input.operationId,
      details,
    };
    if (existsSync(this.path) && lstatSync(this.path).isSymbolicLink()) {
      throw new Error("Audit log cannot be a symbolic link.");
    }
    const descriptor = openSync(
      this.path,
      constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      chmodSync(this.path, 0o600);
      writeFileSync(descriptor, `${JSON.stringify(entry)}\n`, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    return entry;
  }

  list(options: DesktopAuditListOptions = {}): DesktopAuditEntry[] {
    return this.page(options).entries;
  }

  page(options: DesktopAuditListOptions = {}): { entries: DesktopAuditEntry[]; next?: string } {
    if (!existsSync(this.path)) return { entries: [] };
    if (lstatSync(this.path).isSymbolicLink() || !lstatSync(this.path).isFile()) {
      throw new Error("Audit log must be a regular non-symbolic-link file.");
    }
    if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1_000)) {
      throw new Error("Audit list limit must be an integer from 1 to 1000.");
    }
    if (options.categories && (
      options.categories.length < 1
      || options.categories.some((category) => !AUDIT_CATEGORIES.has(category))
    )) {
      throw new Error("Audit category filter is invalid.");
    }
    if (options.query !== undefined && (!options.query.trim() || options.query.length > 200)) {
      throw new Error("Audit search query must contain 1 to 200 characters.");
    }
    if (options.sessionId !== undefined && (!options.sessionId.trim() || options.sessionId.length > 200)) {
      throw new Error("Audit Session filter must contain 1 to 200 characters.");
    }
    const descriptor = openNoFollowSync(this.path, constants.O_RDONLY);
    let raw: string;
    try {
      const opened = fstatSync(descriptor);
      const current = lstatSync(this.path);
      if (current.isSymbolicLink() || current.dev !== opened.dev || current.ino !== opened.ino) {
        throw new Error("Audit log changed while it was being opened; retry the request.");
      }
      if (opened.size > MAX_AUDIT_BYTES) throw new Error("Audit log exceeds the 64 MiB read limit.");
      const before = readFileSync(descriptor, "utf8");
      const finished = fstatSync(descriptor);
      if (opened.size !== finished.size || opened.mtimeMs !== finished.mtimeMs) {
        throw new Error("Audit log changed while it was being read; retry the request.");
      }
      raw = before;
    } finally {
      closeSync(descriptor);
    }
    const entries = raw
      .split("\n")
      .filter(Boolean)
      .map((line, index) => {
        try {
          const entry = JSON.parse(line) as DesktopAuditEntry;
          if (
            !entry
            || typeof entry.auditId !== "string"
            || typeof entry.occurredAt !== "string"
            || !Number.isFinite(Date.parse(entry.occurredAt))
            || !AUDIT_CATEGORIES.has(entry.category)
            || typeof entry.summary !== "string"
          ) {
            throw new Error("invalid record");
          }
          return entry;
        } catch {
          throw new Error(`Audit log is corrupted at record ${index + 1}.`);
        }
      });
    const afterIndex = options.after
      ? entries.findIndex((entry) => entry.auditId === options.after)
      : -1;
    if (options.after && afterIndex < 0) throw new Error("Audit pagination cursor is not present in this Experiment.");
    const categories = options.categories ? new Set(options.categories) : null;
    const query = options.query?.trim().toLocaleLowerCase();
    const result = entries.slice(afterIndex + 1).filter((entry) => (
      (!categories || categories.has(entry.category))
      && (!options.sessionId || entry.sessionId === options.sessionId)
      && (!query || entry.summary.toLocaleLowerCase().includes(query))
    ));
    if (options.limit === undefined || result.length <= options.limit) return { entries: result };
    const page = result.slice(0, options.limit);
    return { entries: page, next: page[page.length - 1]!.auditId };
  }
}
