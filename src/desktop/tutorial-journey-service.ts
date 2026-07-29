import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";

export type DesktopTutorialPhase =
  | "created"
  | "control-ready"
  | "plan-observed"
  | "approval-pending"
  | "approval-resolved"
  | "scan-running"
  | "result-recorded"
  | "recovery-required"
  | "recovered"
  | "completed"
  | "failed";

interface CorrelatedTutorialEvent {
  projectId: string;
  experimentId: string;
  sessionId: string;
}

export type DesktopTutorialAuthorityEvent =
  | (CorrelatedTutorialEvent & { type: "control-ready" })
  | (CorrelatedTutorialEvent & { type: "plan-observed" })
  | (CorrelatedTutorialEvent & { type: "approval-pending"; approvalId: string })
  | (CorrelatedTutorialEvent & {
    type: "approval-resolved";
    approvalId: string;
    decision: "denied" | "allowed" | "always-allowed-session";
  })
  | (CorrelatedTutorialEvent & {
    type: "measurement";
    measurementId: string;
    status: "running" | "completed" | "failed" | "aborted";
  })
  | (CorrelatedTutorialEvent & {
    type: "output-recorded";
    measurementId: string;
    outputId: string;
    relativePath: string;
    contentSha256: string;
    provenanceId: string;
  })
  | (CorrelatedTutorialEvent & { type: "runtime-failed" })
  | (CorrelatedTutorialEvent & { type: "runtime-recovered" })
  | (CorrelatedTutorialEvent & { type: "experiment-stopped" });

export interface DesktopTutorialJourneyState {
  schemaVersion: "qdevbot.tutorial-journey/1";
  tutorialId: string;
  projectId: string;
  experimentId: string;
  stationId: string;
  phase: DesktopTutorialPhase;
  createdAt: string;
  updatedAt: string;
  sessionId?: string;
  approvalId?: string;
  measurementId?: string;
  measurementCompleted?: boolean;
  output?: {
    outputId: string;
    measurementId: string;
    relativePath: string;
    contentSha256: string;
    provenanceId: string;
  };
  recoveryObserved?: boolean;
  stopObserved?: boolean;
  failure?: "measurement-failed" | "measurement-aborted";
}

const STATE_FILE = join(".qdevbot", "tutorial-journey.json");
const SHA256 = /^[a-f0-9]{64}$/;
const PHASE_ORDER: DesktopTutorialPhase[] = [
  "created", "control-ready", "plan-observed", "approval-pending", "approval-resolved",
  "scan-running", "result-recorded", "recovery-required", "recovered", "completed", "failed",
];

function requireId(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${label} is required.`);
  return value;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

function parseState(value: unknown): DesktopTutorialJourneyState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Persisted Tutorial journey is invalid.");
  }
  const state = value as Partial<DesktopTutorialJourneyState>;
  if (
    state.schemaVersion !== "qdevbot.tutorial-journey/1" ||
    typeof state.tutorialId !== "string" ||
    typeof state.projectId !== "string" ||
    typeof state.experimentId !== "string" ||
    typeof state.stationId !== "string" ||
    !PHASE_ORDER.includes(state.phase as DesktopTutorialPhase) ||
    !Number.isFinite(Date.parse(String(state.createdAt))) ||
    !Number.isFinite(Date.parse(String(state.updatedAt)))
  ) throw new Error("Persisted Tutorial journey is invalid.");
  return structuredClone(state as DesktopTutorialJourneyState);
}

function safeProjectRelativePath(value: string): boolean {
  if (!value || isAbsolute(value)) return false;
  const normalized = normalize(value);
  return normalized !== ".." && !normalized.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`);
}

/**
 * Persists the public Tutorial's authority-derived progress. UI actions do not
 * advance this state machine: only correlated backend lifecycle, Agent,
 * approval, measurement, provenance, recovery, and Stop observations do.
 */
export class DesktopTutorialJourneyService {
  private readonly statePath: string;

  constructor(projectPath: string) {
    this.statePath = join(projectPath, STATE_FILE);
  }

  create(input: { projectId: string; experimentId: string; stationId: string }): DesktopTutorialJourneyState {
    const authority = {
      projectId: requireId(input.projectId, "Tutorial Project ID"),
      experimentId: requireId(input.experimentId, "Tutorial Experiment ID"),
      stationId: requireId(input.stationId, "Tutorial Station ID"),
    };
    if (existsSync(this.statePath)) {
      const existing = this.read();
      if (
        existing.projectId !== authority.projectId ||
        existing.experimentId !== authority.experimentId ||
        existing.stationId !== authority.stationId
      ) throw new Error("This Project already contains a different Tutorial journey.");
      return existing;
    }
    const timestamp = new Date().toISOString();
    const state: DesktopTutorialJourneyState = {
      schemaVersion: "qdevbot.tutorial-journey/1",
      tutorialId: randomUUID(),
      ...authority,
      phase: "created",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    writeJsonAtomic(this.statePath, state);
    return structuredClone(state);
  }

  status(): DesktopTutorialJourneyState {
    if (!existsSync(this.statePath)) throw new Error("This Project has no Tutorial journey.");
    return this.read();
  }

  observe(event: DesktopTutorialAuthorityEvent): DesktopTutorialJourneyState {
    const state = this.status();
    if (event.projectId !== state.projectId || event.experimentId !== state.experimentId) {
      throw new Error("The authority event does not belong to this Tutorial journey.");
    }
    if (state.sessionId && event.sessionId !== state.sessionId) {
      throw new Error("The authority event does not belong to the Tutorial control Session.");
    }
    if (this.isExactReplay(state, event)) return state;

    const next = structuredClone(state);
    const expectPhase = (...allowed: DesktopTutorialPhase[]) => {
      if (!allowed.includes(state.phase)) {
        throw new Error(`Tutorial phase ${state.phase} cannot accept ${event.type}; expected ${allowed.join(" or ")}.`);
      }
    };
    switch (event.type) {
      case "control-ready":
        expectPhase("created");
        next.sessionId = requireId(event.sessionId, "Tutorial Session ID");
        next.phase = "control-ready";
        break;
      case "plan-observed":
        expectPhase("control-ready");
        next.phase = "plan-observed";
        break;
      case "approval-pending":
        expectPhase("plan-observed");
        next.approvalId = requireId(event.approvalId, "Tutorial approval ID");
        next.phase = "approval-pending";
        break;
      case "approval-resolved":
        expectPhase("approval-pending");
        if (event.approvalId !== state.approvalId) throw new Error("Tutorial approval does not match the pending approval.");
        if (event.decision !== "allowed" && event.decision !== "always-allowed-session") {
          throw new Error("Tutorial approval must be allowed before the simulated scan can run.");
        }
        next.phase = "approval-resolved";
        break;
      case "measurement":
        if (event.status === "running") {
          expectPhase("approval-resolved");
          next.measurementId = requireId(event.measurementId, "Tutorial measurement ID");
          next.phase = "scan-running";
        } else {
          expectPhase("scan-running");
          if (event.measurementId !== state.measurementId) throw new Error("Tutorial measurement identity changed.");
          if (event.status === "completed") next.measurementCompleted = true;
          else {
            next.phase = "failed";
            next.failure = event.status === "failed" ? "measurement-failed" : "measurement-aborted";
          }
        }
        break;
      case "output-recorded":
        expectPhase("scan-running");
        if (!state.measurementCompleted || event.measurementId !== state.measurementId) {
          throw new Error("Tutorial output must match a completed Tutorial measurement.");
        }
        if (!safeProjectRelativePath(event.relativePath)) throw new Error("Tutorial output must use a safe Project-relative path.");
        if (!SHA256.test(event.contentSha256)) throw new Error("Tutorial output requires a lowercase SHA-256 digest.");
        next.output = {
          outputId: requireId(event.outputId, "Tutorial output ID"),
          measurementId: event.measurementId,
          relativePath: event.relativePath,
          contentSha256: event.contentSha256,
          provenanceId: requireId(event.provenanceId, "Tutorial provenance ID"),
        };
        next.phase = "result-recorded";
        break;
      case "runtime-failed":
        expectPhase("result-recorded");
        next.phase = "recovery-required";
        break;
      case "runtime-recovered":
        expectPhase("recovery-required");
        next.recoveryObserved = true;
        next.phase = "recovered";
        break;
      case "experiment-stopped":
        expectPhase("recovered");
        next.stopObserved = true;
        next.phase = "completed";
        break;
    }
    next.updatedAt = new Date().toISOString();
    writeJsonAtomic(this.statePath, next);
    return structuredClone(next);
  }

  private read(): DesktopTutorialJourneyState {
    try {
      return parseState(JSON.parse(readFileSync(this.statePath, "utf8")));
    } catch (error) {
      if (error instanceof Error && error.message === "Persisted Tutorial journey is invalid.") throw error;
      throw new Error("Persisted Tutorial journey is invalid.");
    }
  }

  private isExactReplay(state: DesktopTutorialJourneyState, event: DesktopTutorialAuthorityEvent): boolean {
    if (state.phase === "failed") return false;
    const atLeast = (phase: DesktopTutorialPhase) => PHASE_ORDER.indexOf(state.phase) >= PHASE_ORDER.indexOf(phase);
    switch (event.type) {
      case "control-ready":
        return atLeast("control-ready") && state.sessionId === event.sessionId;
      case "plan-observed":
        return atLeast("plan-observed");
      case "approval-pending":
        return atLeast("approval-pending") && state.approvalId === event.approvalId;
      case "approval-resolved":
        return atLeast("approval-resolved") && state.approvalId === event.approvalId && event.decision !== "denied";
      case "measurement":
        return atLeast("scan-running") && state.measurementId === event.measurementId && (
          event.status === "running" ||
          (event.status === "completed" && state.measurementCompleted === true)
        );
      case "output-recorded":
        return atLeast("result-recorded") && JSON.stringify(state.output) === JSON.stringify({
          outputId: event.outputId,
          measurementId: event.measurementId,
          relativePath: event.relativePath,
          contentSha256: event.contentSha256,
          provenanceId: event.provenanceId,
        });
      case "runtime-failed":
        return atLeast("recovery-required");
      case "runtime-recovered":
        return state.recoveryObserved === true && atLeast("recovered");
      case "experiment-stopped":
        return state.stopObserved === true && state.phase === "completed";
    }
  }
}
