import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize } from "node:path";
import type { DesktopTutorialJourneyState, DesktopTutorialPhase } from "./contract.js";
import { renameReplaceSync } from "./platform-filesystem.js";

interface CorrelatedTutorialEvent {
  projectId: string;
  experimentId: string;
  sessionId: string;
}

export type DesktopTutorialAuthorityEvent =
  | (CorrelatedTutorialEvent & { type: "control-ready" })
  | (CorrelatedTutorialEvent & { type: "plan-observed"; planSha256: string })
  | (CorrelatedTutorialEvent & {
    type: "approval-pending";
    approvalId: string;
    actionId: string;
    operation: string;
    toolName: string;
    detailsSha256: string;
  })
  | (CorrelatedTutorialEvent & {
    type: "approval-resolved";
    approvalId: string;
    actionId: string;
    decision: "denied" | "allowed" | "always-allowed-session" | "expired";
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
  | (CorrelatedTutorialEvent & {
    type: "notebook-recorded";
    relativePath: string;
    contentSha256: string;
    executedCodeCells: number;
    outputCount: number;
    errorOutputCount: number;
    tutorialRunIds: string[];
  })
  | (CorrelatedTutorialEvent & { type: "runtime-failed" })
  | (CorrelatedTutorialEvent & { type: "runtime-recovered" })
  | (CorrelatedTutorialEvent & { type: "experiment-stopped" });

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
  renameReplaceSync(temporary, path);
}

function parseState(value: unknown): DesktopTutorialJourneyState {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Persisted Tutorial journey is invalid.");
  }
  const state = value as Partial<DesktopTutorialJourneyState>;
  if (
    state.schemaVersion !== "qdevbot.tutorial-journey/1" ||
    typeof state.tutorialId !== "string" ||
    typeof state.runId !== "string" || !state.runId ||
    typeof state.projectId !== "string" ||
    typeof state.experimentId !== "string" ||
    typeof state.stationId !== "string" ||
    typeof state.notebookPath !== "string" || !safeProjectRelativePath(state.notebookPath) ||
    typeof state.expectedMeasurementId !== "string" || !state.expectedMeasurementId ||
    typeof state.expectedOutputPath !== "string" || !safeProjectRelativePath(state.expectedOutputPath) ||
    !PHASE_ORDER.includes(state.phase as DesktopTutorialPhase) ||
    !Array.isArray(state.sessionLineage) ||
    state.sessionLineage.some((sessionId) => typeof sessionId !== "string" || !sessionId) ||
    new Set(state.sessionLineage).size !== state.sessionLineage.length ||
    (state.sessionId !== undefined && state.sessionLineage.at(-1) !== state.sessionId) ||
    !Number.isFinite(Date.parse(String(state.createdAt))) ||
    !Number.isFinite(Date.parse(String(state.updatedAt)))
  ) throw new Error("Persisted Tutorial journey is invalid.");
  const runIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  const hasSession = typeof state.sessionId === "string" && state.sessionId.length > 0;
  const promptValid = state.promptSha256 === undefined
    ? state.promptIssuedAt === undefined
    : SHA256.test(state.promptSha256) && Number.isFinite(Date.parse(String(state.promptIssuedAt)));
  const approvalValues = [
    state.approvalId,
    state.approvalActionId,
    state.approvalOperation,
    state.approvalToolName,
    state.approvalDetailsSha256,
  ];
  const approvalComplete = approvalValues.every((item) => typeof item === "string" && item.length > 0) &&
    SHA256.test(state.approvalActionId!) && SHA256.test(state.approvalDetailsSha256!) &&
    state.approvalOperation === "execute_cell" && state.approvalToolName === "notebook_execute_active_cell";
  const approvalAbsent = approvalValues.every((item) => item === undefined);
  const phasesRequiringPlan: DesktopTutorialPhase[] = [
    "plan-observed", "approval-pending", "approval-resolved", "scan-running",
    "result-recorded", "recovery-required", "recovered", "completed", "failed",
  ];
  const phasesRequiringApproval: DesktopTutorialPhase[] = [
    "approval-pending", "approval-resolved", "scan-running", "result-recorded",
    "recovery-required", "recovered", "completed", "failed",
  ];
  const phasesRequiringResult: DesktopTutorialPhase[] = ["result-recorded", "recovery-required", "recovered", "completed"];
  const outputValid = state.output === undefined || (
    typeof state.output.outputId === "string" && state.output.outputId.length > 0 &&
    state.output.measurementId === state.expectedMeasurementId &&
    normalize(state.output.relativePath) === normalize(state.expectedOutputPath!) &&
    SHA256.test(state.output.contentSha256) &&
    typeof state.output.provenanceId === "string" && state.output.provenanceId.length > 0
  );
  const notebookValid = state.notebook === undefined || (
    normalize(state.notebook.relativePath) === normalize(state.notebookPath!) &&
    SHA256.test(state.notebook.contentSha256) &&
    Number.isInteger(state.notebook.executedCodeCells) && state.notebook.executedCodeCells > 0 &&
    Number.isInteger(state.notebook.outputCount) && state.notebook.outputCount > 0 &&
    state.notebook.errorOutputCount === 0
  );
  if (
    !runIdPattern.test(state.runId!) ||
    state.expectedMeasurementId !== `tutorial-${state.runId}` ||
    normalize(state.expectedOutputPath!) !== normalize(["data", state.experimentId!, `tutorial-${state.runId}.csv`].join("/")) ||
    !promptValid ||
    (state.planSha256 !== undefined && !SHA256.test(state.planSha256)) ||
    (state.phase === "created" ? hasSession || state.sessionLineage.length !== 0 : !hasSession) ||
    (phasesRequiringPlan.includes(state.phase!) && (!state.promptSha256 || !state.planSha256)) ||
    (phasesRequiringApproval.includes(state.phase!) ? !approvalComplete : !approvalAbsent) ||
    (state.measurementId !== undefined && state.measurementId !== state.expectedMeasurementId) ||
    !outputValid || !notebookValid ||
    (phasesRequiringResult.includes(state.phase!) && (
      state.measurementCompleted !== true || !state.output || !state.notebook
    )) ||
    (state.recoveryObserved === true && state.phase !== "recovered" && state.phase !== "completed") ||
    (state.stopObserved === true && state.phase !== "completed") ||
    (state.phase === "completed" && (state.recoveryObserved !== true || state.stopObserved !== true)) ||
    (state.phase === "failed" && !state.failure)
  ) throw new Error("Persisted Tutorial journey is invalid.");
  return structuredClone(state as DesktopTutorialJourneyState);
}

function safeProjectRelativePath(value: string): boolean {
  if (!value || isAbsolute(value)) return false;
  const normalized = normalize(value);
  return normalized !== ".." && !normalized.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`);
}

function completeResultWhenProven(next: DesktopTutorialJourneyState): void {
  if (
    (next.phase === "approval-resolved" || next.phase === "scan-running") &&
    next.measurementCompleted && next.output && next.notebook
  ) next.phase = "result-recorded";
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

  create(input: {
    projectId: string;
    experimentId: string;
    stationId: string;
    notebookPath: string;
  }): DesktopTutorialJourneyState {
    const authority = {
      projectId: requireId(input.projectId, "Tutorial Project ID"),
      experimentId: requireId(input.experimentId, "Tutorial Experiment ID"),
      stationId: requireId(input.stationId, "Tutorial Station ID"),
      notebookPath: input.notebookPath,
    };
    if (!safeProjectRelativePath(authority.notebookPath)) {
      throw new Error("Tutorial notebook must use a safe Project-relative path.");
    }
    if (existsSync(this.statePath)) {
      const existing = this.read();
      if (
        existing.projectId !== authority.projectId ||
        existing.experimentId !== authority.experimentId ||
        existing.stationId !== authority.stationId ||
        existing.notebookPath !== authority.notebookPath
      ) throw new Error("This Project already contains a different Tutorial journey.");
      return existing;
    }
    const timestamp = new Date().toISOString();
    const runId = randomUUID();
    const state: DesktopTutorialJourneyState = {
      schemaVersion: "qdevbot.tutorial-journey/1",
      tutorialId: randomUUID(),
      runId,
      ...authority,
      expectedMeasurementId: `tutorial-${runId}`,
      expectedOutputPath: ["data", authority.experimentId, `tutorial-${runId}.csv`].join("/"),
      phase: "created",
      sessionLineage: [],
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

  statusOrNull(): DesktopTutorialJourneyState | null {
    return existsSync(this.statePath) ? this.read() : null;
  }

  recordPrompt(promptSha256: string): DesktopTutorialJourneyState {
    const state = this.status();
    if (state.phase !== "control-ready" && state.phase !== "plan-observed") {
      throw new Error(`Tutorial phase ${state.phase} cannot issue its guided Agent prompt.`);
    }
    if (!SHA256.test(promptSha256)) throw new Error("Tutorial prompt requires a lowercase SHA-256 digest.");
    if (state.promptSha256 && state.promptSha256 !== promptSha256) {
      throw new Error("The Tutorial guided prompt cannot change within one run.");
    }
    const next = structuredClone(state);
    next.promptSha256 = promptSha256;
    next.promptIssuedAt = new Date().toISOString();
    next.updatedAt = next.promptIssuedAt;
    writeJsonAtomic(this.statePath, next);
    return structuredClone(next);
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
        next.sessionLineage = [next.sessionId];
        next.phase = "control-ready";
        break;
      case "plan-observed":
        if (
          state.phase !== "control-ready"
          && PHASE_ORDER.indexOf(state.phase) < PHASE_ORDER.indexOf("plan-observed")
        ) {
          throw new Error(`Tutorial phase ${state.phase} cannot accept ${event.type}; expected control-ready or later.`);
        }
        if (!state.promptSha256) throw new Error("Tutorial plan evidence requires the guided Agent prompt first.");
        if (!SHA256.test(event.planSha256)) throw new Error("Tutorial plan requires a lowercase SHA-256 digest.");
        next.planSha256 = event.planSha256;
        if (state.phase === "control-ready") next.phase = "plan-observed";
        break;
      case "approval-pending":
        expectPhase("plan-observed");
        if (event.operation !== "execute_cell" || event.toolName !== "notebook_execute_active_cell") {
          throw new Error("Tutorial consent must authorize execution of the guided Jupyter notebook cell.");
        }
        if (!SHA256.test(event.actionId) || !SHA256.test(event.detailsSha256)) {
          throw new Error("Tutorial consent requires bound action and details digests.");
        }
        next.approvalId = requireId(event.approvalId, "Tutorial approval ID");
        next.approvalActionId = event.actionId;
        next.approvalOperation = event.operation;
        next.approvalToolName = requireId(event.toolName, "Tutorial approval tool name");
        next.approvalDetailsSha256 = event.detailsSha256;
        next.phase = "approval-pending";
        break;
      case "approval-resolved":
        expectPhase("approval-pending");
        if (event.approvalId !== state.approvalId) throw new Error("Tutorial approval does not match the pending approval.");
        if (event.actionId !== state.approvalActionId) throw new Error("Tutorial approval does not match the pending execution action.");
        if (event.decision === "denied" || event.decision === "expired") {
          next.approvalId = undefined;
          next.approvalActionId = undefined;
          next.approvalOperation = undefined;
          next.approvalToolName = undefined;
          next.approvalDetailsSha256 = undefined;
          next.measurementId = undefined;
          next.measurementCompleted = undefined;
          next.output = undefined;
          next.notebook = undefined;
          next.failure = undefined;
          next.phase = "plan-observed";
        } else if (state.failure) {
          next.phase = "failed";
        } else {
          next.phase = state.measurementId ? "scan-running" : "approval-resolved";
          completeResultWhenProven(next);
        }
        break;
      case "measurement":
        expectPhase("approval-pending", "approval-resolved", "scan-running");
        if (event.measurementId !== state.expectedMeasurementId) {
          throw new Error("Tutorial measurement does not match the guided run identity.");
        }
        if (state.measurementId !== undefined && event.measurementId !== state.measurementId) {
          throw new Error("Tutorial measurement identity changed.");
        }
        next.measurementId = requireId(event.measurementId, "Tutorial measurement ID");
        if (event.status === "running") {
          if (state.phase !== "approval-pending") next.phase = "scan-running";
        } else if (event.status === "completed") {
          next.measurementCompleted = true;
          if (state.phase !== "approval-pending") next.phase = "scan-running";
        } else {
          next.failure = event.status === "failed" ? "measurement-failed" : "measurement-aborted";
          if (state.phase !== "approval-pending") next.phase = "failed";
        }
        completeResultWhenProven(next);
        break;
      case "output-recorded":
        expectPhase("approval-pending", "approval-resolved", "scan-running");
        if (!state.measurementCompleted || event.measurementId !== state.measurementId) {
          throw new Error("Tutorial output must match a completed Tutorial measurement.");
        }
        if (!safeProjectRelativePath(event.relativePath)) throw new Error("Tutorial output must use a safe Project-relative path.");
        if (normalize(event.relativePath) !== normalize(state.expectedOutputPath)) {
          throw new Error("Tutorial output does not match the guided run destination.");
        }
        if (!SHA256.test(event.contentSha256)) throw new Error("Tutorial output requires a lowercase SHA-256 digest.");
        next.output = {
          outputId: requireId(event.outputId, "Tutorial output ID"),
          measurementId: event.measurementId,
          relativePath: event.relativePath,
          contentSha256: event.contentSha256,
          provenanceId: requireId(event.provenanceId, "Tutorial provenance ID"),
        };
        completeResultWhenProven(next);
        break;
      case "notebook-recorded":
        expectPhase("approval-pending", "approval-resolved", "scan-running");
        if (normalize(event.relativePath) !== normalize(state.notebookPath)) {
          throw new Error("Tutorial notebook evidence does not match the guided control notebook.");
        }
        if (!SHA256.test(event.contentSha256)) throw new Error("Tutorial notebook evidence requires a lowercase SHA-256 digest.");
        if (!Number.isInteger(event.executedCodeCells) || event.executedCodeCells < 1 ||
          !Number.isInteger(event.outputCount) || event.outputCount < 1) {
          throw new Error("Tutorial notebook must contain an executed code cell with visible output.");
        }
        if (!Number.isInteger(event.errorOutputCount) || event.errorOutputCount !== 0) {
          throw new Error("Tutorial notebook execution must be error-free.");
        }
        if (!event.tutorialRunIds.includes(state.runId)) {
          throw new Error("Tutorial notebook does not contain the guided run marker.");
        }
        next.notebook = {
          relativePath: event.relativePath,
          contentSha256: event.contentSha256,
          executedCodeCells: event.executedCodeCells,
          outputCount: event.outputCount,
          errorOutputCount: event.errorOutputCount,
        };
        completeResultWhenProven(next);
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

  /**
   * Transfers an incomplete Tutorial to a newly created Desktop run segment
   * only after the persistent Agent has resumed successfully. Session-scoped
   * consent never crosses this boundary.
   */
  resumeSession(input: {
    projectId: string;
    experimentId: string;
    sourceSessionId: string;
    resumedSessionId: string;
  }): DesktopTutorialJourneyState {
    const state = this.status();
    if (input.projectId !== state.projectId || input.experimentId !== state.experimentId) {
      throw new Error("The resumed Session does not belong to this Tutorial journey.");
    }
    if (!state.sessionId || input.sourceSessionId !== state.sessionId) {
      throw new Error("Only the current Tutorial Session can be resumed as a new run segment.");
    }
    const resumedSessionId = requireId(input.resumedSessionId, "Resumed Tutorial Session ID");
    if (resumedSessionId === state.sessionId) return state;
    if (state.sessionLineage.includes(resumedSessionId)) {
      throw new Error("A prior Tutorial run segment cannot be replayed as a new Session.");
    }
    if (state.phase === "completed" || state.phase === "failed") {
      throw new Error(`Tutorial phase ${state.phase} cannot move to a new Session.`);
    }
    const next = structuredClone(state);
    next.sessionId = resumedSessionId;
    next.sessionLineage.push(resumedSessionId);
    // Pending/allowed consent is scoped to the old Session. An incomplete scan
    // also requires a fresh plan and approval instead of implicit replay.
    if (
      state.phase === "approval-pending" ||
      state.phase === "approval-resolved" ||
      state.phase === "scan-running"
    ) {
      next.phase = "plan-observed";
      next.approvalId = undefined;
      next.approvalActionId = undefined;
      next.approvalOperation = undefined;
      next.approvalToolName = undefined;
      next.approvalDetailsSha256 = undefined;
      next.measurementId = undefined;
      next.measurementCompleted = undefined;
      next.output = undefined;
      next.notebook = undefined;
      next.failure = undefined;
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
        return atLeast("plan-observed") && state.planSha256 === event.planSha256;
      case "approval-pending":
        return atLeast("approval-pending") && state.approvalId === event.approvalId && state.approvalActionId === event.actionId;
      case "approval-resolved":
        return atLeast("approval-resolved") && state.approvalId === event.approvalId &&
          state.approvalActionId === event.actionId && event.decision !== "denied" && event.decision !== "expired";
      case "measurement":
        return atLeast("scan-running") && state.measurementId === event.measurementId && (
          event.status === "running" ||
          (event.status === "completed" && state.measurementCompleted === true)
        );
      case "output-recorded":
        return state.output !== undefined && JSON.stringify(state.output) === JSON.stringify({
          outputId: event.outputId,
          measurementId: event.measurementId,
          relativePath: event.relativePath,
          contentSha256: event.contentSha256,
          provenanceId: event.provenanceId,
        });
      case "notebook-recorded":
        return state.notebook !== undefined && JSON.stringify(state.notebook) === JSON.stringify({
          relativePath: event.relativePath,
          contentSha256: event.contentSha256,
          executedCodeCells: event.executedCodeCells,
          outputCount: event.outputCount,
          errorOutputCount: event.errorOutputCount,
        }) && event.tutorialRunIds.includes(state.runId);
      case "runtime-failed":
        return atLeast("recovery-required");
      case "runtime-recovered":
        return state.recoveryObserved === true && atLeast("recovered");
      case "experiment-stopped":
        return state.stopObserved === true && state.phase === "completed";
    }
  }
}
