import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { openNoFollowSync } from "./platform-filesystem.js";

export const RUNTIME_CONSENT_SCHEMA = "qdevbot.consent-events/1" as const;
export const RUNTIME_CONSENT_MAX_BYTES = 256 * 1024;

export type RuntimeConsentEvent = {
  eventId: string;
  approvalId: string;
  actionId: string;
  phase: "pending";
  operation: string;
  toolName: string;
  detailsSha256: string;
  occurredAt: string;
} | {
  eventId: string;
  approvalId: string;
  actionId: string;
  phase: "resolved";
  decision: "denied" | "allowed" | "always-allowed-session" | "expired";
  occurredAt: string;
};

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) throw new Error(`${label} contains unknown fields: ${unknown.join(", ")}.`);
}

function boundedText(value: unknown, label: string, maximum = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) throw new Error(`${label} is invalid.`);
  return value;
}

export function normalizeRuntimeConsentEvents(value: unknown, expectedBinding: string): RuntimeConsentEvent[] {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Runtime consent envelope is malformed.");
  const envelope = value as Record<string, unknown>;
  exactKeys(envelope, ["schemaVersion", "binding", "events"], "Runtime consent envelope");
  if (envelope.schemaVersion !== RUNTIME_CONSENT_SCHEMA || envelope.binding !== expectedBinding) {
    throw new Error("Runtime consent envelope does not match the active frozen Station binding.");
  }
  if (!Array.isArray(envelope.events) || envelope.events.length > 512) {
    throw new Error("Runtime consent event collection is invalid.");
  }
  const eventIds = new Set<string>();
  const phasesByApproval = new Map<string, Set<string>>();
  const actionByApproval = new Map<string, string>();
  return envelope.events.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error(`Runtime consent event ${index + 1} is malformed.`);
    }
    const event = raw as Record<string, unknown>;
    const phase = boundedText(event.phase, "Runtime consent phase", 16);
    const eventId = boundedText(event.eventId, "Runtime consent event ID", 128);
    const approvalId = boundedText(event.approvalId, "Runtime consent approval ID", 128);
    const actionId = boundedText(event.actionId, "Runtime consent action ID", 64);
    if (!/^[a-f0-9]{64}$/.test(actionId)) throw new Error("Runtime consent action ID is invalid.");
    const occurredAt = boundedText(event.occurredAt, "Runtime consent timestamp", 64);
    if (!Number.isFinite(Date.parse(occurredAt))) throw new Error("Runtime consent timestamp is invalid.");
    if (eventIds.has(eventId)) throw new Error("Runtime consent event ID is duplicated.");
    eventIds.add(eventId);
    const phases = phasesByApproval.get(approvalId) ?? new Set<string>();
    if (phases.has(phase)) throw new Error("Runtime consent approval phase is duplicated.");
    if (phase === "resolved" && !phases.has("pending")) {
      throw new Error("Runtime consent resolution has no preceding pending event.");
    }
    const existingActionId = actionByApproval.get(approvalId);
    if (existingActionId && existingActionId !== actionId) {
      throw new Error("Runtime consent approval changed its bound action identity.");
    }
    actionByApproval.set(approvalId, actionId);
    phases.add(phase);
    phasesByApproval.set(approvalId, phases);
    if (phase === "pending") {
      exactKeys(event, ["eventId", "approvalId", "actionId", "phase", "operation", "toolName", "detailsSha256", "occurredAt"], `Runtime consent event ${index + 1}`);
      const detailsSha256 = boundedText(event.detailsSha256, "Runtime consent details digest", 64);
      if (!/^[a-f0-9]{64}$/.test(detailsSha256)) throw new Error("Runtime consent details digest is invalid.");
      return {
        eventId,
        approvalId,
        actionId,
        phase,
        operation: boundedText(event.operation, "Runtime consent operation", 128),
        toolName: boundedText(event.toolName, "Runtime consent tool name", 200),
        detailsSha256,
        occurredAt,
      };
    }
    if (phase === "resolved") {
      exactKeys(event, ["eventId", "approvalId", "actionId", "phase", "decision", "occurredAt"], `Runtime consent event ${index + 1}`);
      if (!["denied", "allowed", "always-allowed-session", "expired"].includes(String(event.decision))) {
        throw new Error("Runtime consent decision is invalid.");
      }
      return {
        eventId,
        approvalId,
        actionId,
        phase,
        decision: event.decision as "denied" | "allowed" | "always-allowed-session" | "expired",
        occurredAt,
      };
    }
    throw new Error("Runtime consent phase is invalid.");
  });
}

export function readRuntimeConsentEvents(path: string, expectedBinding: string): RuntimeConsentEvent[] {
  if (!existsSync(path)) return [];
  const descriptor = openNoFollowSync(path, constants.O_RDONLY);
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size < 2 || before.size > RUNTIME_CONSENT_MAX_BYTES) {
      throw new Error("Runtime consent file is not a bounded regular file.");
    }
    const raw = readFileSync(descriptor, "utf8");
    const after = fstatSync(descriptor);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error("Runtime consent file changed while it was read.");
    }
    return normalizeRuntimeConsentEvents(JSON.parse(raw) as unknown, expectedBinding);
  } finally {
    closeSync(descriptor);
  }
}
