import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

export type DesktopOperationKind =
  | "cell-execution"
  | "tool-enqueue"
  | "measurement-run"
  | "hardware-operation"
  | "safety-finalization"
  | "emergency-stop"
  | "identity-query";

export type DesktopOperationPhase =
  | "before-send"
  | "sent"
  | "committed"
  | "acknowledged"
  | "result-received"
  | "failed"
  | "reconciled";

export interface DesktopOperationLedgerEntry {
  ledgerEntryId: string;
  operationId: string;
  kind: DesktopOperationKind;
  phase: DesktopOperationPhase;
  occurredAt: string;
  details?: Record<string, unknown>;
}

const SECRET = /(?:authorization|api[-_]?key|token|password|secret|credential)/i;

function redactString(value: string): string {
  return value
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/\b(authorization|api[-_]?key|token|password|secret|credential)\s*[:=]\s*[^\s,;&]+/gi, "$1=[REDACTED]")
    .replace(/\bsk-[a-zA-Z0-9_-]{8,}\b/g, "[REDACTED]");
}

function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(redactValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, nested]) => [
    key,
    SECRET.test(key) ? "[REDACTED]" : redactValue(nested),
  ]));
}

function redactDetails(details: Record<string, unknown>): Record<string, unknown> {
  return redactValue(details) as Record<string, unknown>;
}

export class DesktopOperationLedger {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  append(input: Omit<DesktopOperationLedgerEntry, "ledgerEntryId" | "occurredAt">): DesktopOperationLedgerEntry {
    if (!input.operationId.trim()) throw new Error("Operation ID is required.");
    const entry: DesktopOperationLedgerEntry = {
      ledgerEntryId: randomUUID(),
      operationId: input.operationId,
      kind: input.kind,
      phase: input.phase,
      occurredAt: new Date().toISOString(),
      details: input.details ? redactDetails(input.details) : undefined,
    };
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { encoding: "utf8", mode: 0o600 });
    return entry;
  }

  list(kind?: DesktopOperationKind): DesktopOperationLedgerEntry[] {
    if (!existsSync(this.path)) return [];
    const entries = readFileSync(this.path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as DesktopOperationLedgerEntry);
    return kind ? entries.filter((entry) => entry.kind === kind) : entries;
  }

  count(operationId: string, phase?: DesktopOperationPhase): number {
    return this.list().filter((entry) => (
      entry.operationId === operationId && (!phase || entry.phase === phase)
    )).length;
  }

  assertNotCommitted(operationId: string, kind: DesktopOperationKind): void {
    if (this.list(kind).some((entry) => entry.operationId === operationId && entry.phase === "committed")) {
      throw new Error(`Operation ${operationId} is already committed; automatic replay is forbidden.`);
    }
  }
}

export type DesktopFaultWindow =
  | "before-send"
  | "after-send-before-ack"
  | "after-commit-before-ack"
  | "after-result";

export class DesktopFaultInjector {
  private readonly pending = new Map<string, number>();

  arm(window: DesktopFaultWindow, count = 1): void {
    if (!Number.isInteger(count) || count < 1) throw new Error("Fault count must be a positive integer.");
    this.pending.set(window, count);
  }

  trigger(window: DesktopFaultWindow): void {
    const remaining = this.pending.get(window) ?? 0;
    if (remaining === 0) return;
    if (remaining === 1) this.pending.delete(window);
    else this.pending.set(window, remaining - 1);
    throw new Error(`Injected Desktop fault at ${window}.`);
  }
}
