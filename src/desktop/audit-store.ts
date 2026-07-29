import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { DesktopAuditEntry } from "./contract.js";

const SECRET_KEY = /(?:authorization|api[-_]?key|token|password|secret|credential)/i;
const MAX_DETAILS_BYTES = 64 * 1024;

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
    this.path = join(projectPath, ".qdevbot", "audit", `${experimentId}.jsonl`);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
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
    const descriptor = openSync(this.path, "a", 0o600);
    try {
      writeFileSync(descriptor, `${JSON.stringify(entry)}\n`, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    return entry;
  }

  list(options: { after?: string; limit?: number } = {}): DesktopAuditEntry[] {
    if (!existsSync(this.path)) return [];
    if (options.limit !== undefined && (!Number.isInteger(options.limit) || options.limit < 1 || options.limit > 1_000)) {
      throw new Error("Audit list limit must be an integer from 1 to 1000.");
    }
    const entries = readFileSync(this.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line, index) => {
        try {
          return JSON.parse(line) as DesktopAuditEntry;
        } catch {
          throw new Error(`Audit log is corrupted at record ${index + 1}.`);
        }
      });
    const afterIndex = options.after
      ? entries.findIndex((entry) => entry.auditId === options.after)
      : -1;
    if (options.after && afterIndex < 0) throw new Error("Audit pagination cursor is not present in this Experiment.");
    const result = entries.slice(afterIndex + 1);
    return options.limit === undefined ? result : result.slice(0, options.limit);
  }
}
