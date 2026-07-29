import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { DesktopAuditEntry } from "./contract.js";

const SECRET_KEY = /(?:authorization|api[-_]?key|token|password|secret|credential)/i;

function redact(value: unknown, seen = new WeakSet<object>()): unknown {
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
    this.path = join(projectPath, ".qdevbot", "audit", `${experimentId}.jsonl`);
    mkdirSync(dirname(this.path), { recursive: true });
  }

  append(input: Omit<DesktopAuditEntry, "auditId" | "occurredAt">): DesktopAuditEntry {
    const entry: DesktopAuditEntry = {
      auditId: randomUUID(),
      occurredAt: new Date().toISOString(),
      category: input.category,
      summary: input.summary,
      details: input.details ? redact(input.details) as Record<string, unknown> : undefined,
    };
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    return entry;
  }

  list(options: { after?: string; limit?: number } = {}): DesktopAuditEntry[] {
    if (!existsSync(this.path)) return [];
    const entries = readFileSync(this.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as DesktopAuditEntry);
    const afterIndex = options.after
      ? entries.findIndex((entry) => entry.auditId === options.after)
      : -1;
    const result = entries.slice(afterIndex + 1);
    return options.limit === undefined ? result : result.slice(0, Math.max(0, options.limit));
  }
}
