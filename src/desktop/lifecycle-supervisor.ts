import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
  DesktopAgentProfile,
  DesktopIdentityQueryConsentReceipt,
  DesktopIdentityQueryConsentScope,
  DesktopEvent,
  DesktopEventPayloads,
  DesktopEventType,
  DesktopKernelMode,
  DesktopMcpEndpoint,
  DesktopRetiredControlExperiment,
  DesktopRuntimeStatus,
  DesktopSafetyState,
  DesktopSessionSummary,
  DesktopStationHealth,
} from "./contract.js";
import { DESKTOP_SCHEMA_VERSION } from "./contract.js";
import type { DesktopProjectStore } from "./project-store.js";
import { DesktopOperationLedger, type DesktopOperationKind } from "./operation-ledger.js";
import { RUNTIME_MAP_MAX_CELLS } from "./runtime-observability-bridge.js";
import type { InstrMCPAdapter } from "../mcp/instrmcp-adapter.js";
import { fsyncDirectory, fsyncFile, O_NOFOLLOW, openNoFollowSync, renameReplaceSync } from "./platform-filesystem.js";

const EMERGENCY_RUNTIME_CLEANUP_TIMEOUT_MS = 30_000;
const SAFETY_VERIFICATION_TIMEOUT_MS = 5_000;
/** S12: shown whenever control of an Experiment retired by a corrected-Station recovery is requested. */
export const RETIRED_CONTROL_EXPERIMENT_MESSAGE =
  "This Experiment's safety lock was resolved with a corrected Station, so its old frozen Station no longer controls instruments. Start a new Experiment with the corrected Station. This Experiment's history, Notebook, data, and analysis Sessions remain available.";

export interface DesktopSafetyExecutionEvidence {
  operationId?: string;
  safe?: boolean;
  safetyRuleId?: string;
  finalReadbacks: Record<string, unknown>;
  finalReadbackEvidence?: Array<{
    instrument: string;
    parameter: string;
    value?: unknown;
    observedAt?: string;
  }>;
  stepResults?: NonNullable<NonNullable<DesktopSafetyState["lastFailure"]>["stepResults"]>;
}

export interface DesktopSafetyStopResult extends DesktopSafetyExecutionEvidence {
  operationId: string;
  session: DesktopSessionSummary;
  runtime: DesktopRuntimeStatus;
}

interface InFlightSafetyOperation {
  experimentId: string;
  kind: "ordinary" | "emergency";
  phase: "graceful" | "provider";
  operationId?: string;
  replacement?: Promise<DesktopSafetyStopResult>;
  promise: Promise<DesktopSafetyStopResult>;
}

const PROJECT_SAFETY_OPERATIONS = new Map<string, InFlightSafetyOperation>();

export interface DesktopRuntimeDriver {
  getRuntimeIdentity?(): {
    interpreter: string;
    dependencies: string[];
    endpoint: DesktopMcpEndpoint;
  };
  startProjectServer(projectPath: string): Promise<{ url: string }>;
  stopProjectServer(): Promise<void>;
  startKernel(
    projectPath: string,
    experimentId: string,
    mode: DesktopKernelMode,
    stationSnapshotId?: string,
    sessionScope?: DesktopKernelSessionScope,
  ): Promise<{ kernelId: string }>;
  flushNotebook?(projectPath: string, experimentId: string): Promise<{ notebookPath: string; saved: true }>;
  stopKernel(kernelId: string, options?: { preserveSessionAuthority?: boolean }): Promise<void>;
  bindInstrMcp(kernelId: string, stationSnapshotId: string): Promise<DesktopMcpEndpoint | void>;
  /** Borrow the single Desktop-owned, health-verified control connection. */
  getAgentInstrMcpAdapter?(): InstrMCPAdapter | null;
  waitForControlFrontend(
    kernelId: string,
    stationSnapshotId: string,
    timeoutMs?: number,
  ): Promise<void | "attested" | "safety-only">;
  issueIdentityQueryConsentReceipt(
    scope: DesktopIdentityQueryConsentScope,
  ): DesktopIdentityQueryConsentReceipt;
  checkStation(
    scope: DesktopIdentityQueryConsentScope,
    receipt?: DesktopIdentityQueryConsentReceipt,
  ): Promise<DesktopStationHealth>;
  requestGracefulStop(experimentId: string): Promise<{ taskStatus: string }>;
  runSafetyFinalization(
    stationSnapshotId: string,
    options: { preserveDeclaredState: boolean; operationId: string },
  ): Promise<DesktopSafetyExecutionEvidence>;
  requestEmergencyStop(
    stationSnapshotId: string,
    options: { operationId: string; reason?: string },
  ): Promise<DesktopSafetyExecutionEvidence>;
  verifySafetyState(stationSnapshotId: string): Promise<{
    safe: boolean;
    failedInstruments: string[];
    readbacks: Record<string, unknown>;
    verificationEvidence?: unknown;
    provider?: {
      providerId: string;
      providerRevision: string;
      authorization: "verified";
      packageIntegrity: "verified";
    };
  }>;
  authorizeStationSafetyProvider?(
    stationSnapshotId: string,
    confirmation?: { confirmed: true; manualEvidenceSha256: string },
  ): Promise<{
    authorizationId: string;
    authoritySha256: string;
    manualEvidenceSha256: string;
    providerId: string;
    providerRevision: string;
    issued: boolean;
  }>;
  revokeDeviceWrites?(operationId: string): Promise<unknown>;
  recoverDeviceWrites?(operationId: string): Promise<unknown>;
  previewSafetyFinalization?(
    stationSnapshotId: string,
    options: { preserveDeclaredState: boolean },
  ): Promise<{
    preserveDeclaredStateAllowed: boolean;
    authoritySha256: string;
    providerId: string;
    providerRevision: string;
  }>;
  readLiveObservability?(
    stationSnapshotId: string,
    additionalReadbacks?: Array<{ instrument: string; parameter: string }>,
  ): Promise<DesktopLiveObservabilitySnapshot>;
}

export interface DesktopKernelSessionScope {
  projectId: string;
  experimentId: string;
  sessionId: string;
  stationSnapshotId: string | undefined;
}

export interface DesktopLiveObservabilitySnapshot {
  checkedAt: string;
  stationHealth?: DesktopStationHealth;
  readings: Array<{
    instrumentId: string;
    values: Record<string, string | number | boolean | null>;
  }>;
  measurements: Array<{
    measurementId: string;
    completed: number;
    total: number;
    unit?: string;
    status: "queued" | "running" | "completed" | "failed" | "aborted";
    series?: Record<string, Array<{ x: number; y: number }>>;
    map?: {
      xChannel: string;
      yChannel: string;
      valueChannel: string;
      width: number;
      height: number;
      values: number[];
    };
  }>;
  outputs?: Array<{
    outputId: string;
    measurementId: string;
    relativePath: string;
    sourceKind: "measureit" | "qdevbot" | "instrmcp";
    contentSha256: string;
  }>;
  consentEvents?: Array<{
    eventId: string;
    approvalId: string;
    actionId: string;
    phase: "pending" | "resolved";
    operation?: string;
    toolName?: string;
    detailsSha256?: string;
    decision?: "denied" | "allowed" | "always-allowed-session" | "expired";
    occurredAt: string;
  }>;
  notebook?: {
    relativePath: string;
    contentSha256: string;
    codeCellCount: number;
    executedCodeCells: number;
    outputCount: number;
    errorOutputCount: number;
    tutorialRunIds: string[];
  };
}

export type DesktopLifecycleEventSink = (event: DesktopEvent) => void;

interface ActiveKernel {
  kernelId: string;
  kernelIdentity?: Promise<string>;
  sessionId: string;
  experimentId: string;
  mode: DesktopKernelMode;
  stationSnapshotId?: string;
  identityQueryConsentScope?: DesktopIdentityQueryConsentScope;
  identityQueryConsentReceipt?: DesktopIdentityQueryConsentReceipt;
  cancelledByEmergency?: boolean;
  emergencyKernelCleanup?: Promise<void>;
  mcpEndpoint?: DesktopMcpEndpoint;
  startCommitted?: boolean;
}

export interface StartExperimentInput {
  experimentId: string;
  kernelMode: DesktopKernelMode;
  model: string;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  profile?: DesktopAgentProfile;
  confirmConcurrentAnalysis?: boolean;
  confirmIdentityQueries?: boolean;
  /** Desktop Adapter commits only after its Agent has attached. */
  deferAgentAttachment?: boolean;
}

const initialRuntime = (safetyLock = false): DesktopRuntimeStatus => ({
  projectServer: "stopped",
  agent: "stopped",
  kernel: "stopped",
  instrMcp: "disconnected",
  safetyLock,
});

interface PersistedDesktopSafetyState extends DesktopSafetyState {
  schemaVersion: 1;
}

interface PersistedControlRetirements {
  schemaVersion: 1;
  experiments: DesktopRetiredControlExperiment[];
}

interface DesktopSafetyOperationClaim {
  schemaVersion: 1;
  token: string;
  operationId: string;
  kind: "safety-finalization" | "emergency-stop";
  stationSnapshotId: string;
  ownerPid: number;
  acquiredAt: string;
}

interface DesktopSafetyRecoveryClaim {
  schemaVersion: 1;
  token: string;
  operationId: string;
  ownerPid: number;
  acquiredAt: string;
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  fsyncFile(temporary);
  renameReplaceSync(temporary, path);
  fsyncDirectory(dirname(path));
}


function stationHealthOperationalSignature(health: DesktopStationHealth | null): string | null {
  if (!health) return null;
  return JSON.stringify({
    endpointStatus: health.endpointStatus,
    safetyLock: health.safetyLock,
    failures: health.failures,
    instruments: health.instruments.map((instrument) => ({
      id: instrument.id,
      name: instrument.name,
      status: instrument.status,
      error: instrument.error,
      limits: instrument.limits,
    })),
  });
}

export class DesktopLifecycleSupervisor {
  private runtime: DesktopRuntimeStatus;
  private readonly kernels = new Map<string, ActiveKernel>();
  private control: ActiveKernel | null = null;
  private pendingControl: ActiveKernel | null = null;
  private readonly emergencyKernelQuarantines = new Map<string, Promise<void>>();
  private readonly safetyStatePath: string;
  private readonly controlRetirementsPath: string;
  private readonly safetyOperationClaimPath: string;
  private readonly safetyRecoveryClaimPath: string;
  private heldSafetyOperationClaim: DesktopSafetyOperationClaim | null = null;
  private heldSafetyRecoveryClaim: DesktopSafetyRecoveryClaim | null = null;
  private readonly operationLedger: DesktopOperationLedger;
  private observabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private observabilityGeneration = 0;
  private observabilityFailureReported = false;
  private observabilityConsecutiveFailures = 0;
  private stationReadQueue: Promise<void> = Promise.resolve();
  private lastControlHealth: DesktopStationHealth | null = null;
  private observabilityOutputSessionId: string | null = null;
  private dashboardReadbacks: Array<{ instrument: string; parameter: string }> = [];
  private readonly observedOutputs = new Map<string, string>();
  private readonly observedMeasurementSnapshots = new Map<string, string>();
  private readonly observedConsentEvents = new Set<string>();
  private observedNotebookSha256: string | null = null;
  private lastRecoveryEvidence: Record<string, unknown> | null = null;

  constructor(
    private readonly store: DesktopProjectStore,
    private readonly driver: DesktopRuntimeDriver,
    private readonly emitEvent: DesktopLifecycleEventSink = () => {},
    private readonly observabilityPollIntervalMs = 1_000,
  ) {
    if (!Number.isFinite(observabilityPollIntervalMs) || observabilityPollIntervalMs < 1) {
      throw new Error("Observability poll interval must be a positive number of milliseconds.");
    }
    this.safetyStatePath = join(store.projectPath, ".qdevbot", "safety-state.json");
    this.controlRetirementsPath = join(store.projectPath, ".qdevbot", "control-retirements.json");
    this.safetyOperationClaimPath = join(store.projectPath, ".qdevbot", "safety-operation.claim");
    this.safetyRecoveryClaimPath = join(store.projectPath, ".qdevbot", "safety-recovery.claim");
    this.operationLedger = new DesktopOperationLedger(join(store.projectPath, ".qdevbot", "operations.jsonl"));
    const persisted = this.readSafetyState();
    const sharedOperation = PROJECT_SAFETY_OPERATIONS.get(store.projectPath);
    const persistedClaim = this.readSafetyOperationClaim();
    const unacknowledged = persisted.pendingOperation
      ?? (persistedClaim ? {
          operationId: persistedClaim.operationId,
          kind: persistedClaim.kind,
          stationSnapshotId: persistedClaim.stationSnapshotId,
          startedAt: persistedClaim.acquiredAt,
        } : undefined);
    if (unacknowledged && sharedOperation?.operationId !== unacknowledged.operationId) {
      persisted.safetyLock = true;
      persisted.lastFailure = {
        occurredAt: new Date().toISOString(),
        summary: `Desktop restarted before ${unacknowledged.kind} ${unacknowledged.operationId} was acknowledged.`,
        ...(unacknowledged.experimentId ? { experimentId: unacknowledged.experimentId } : {}),
        operationId: unacknowledged.operationId,
        kind: unacknowledged.kind,
        failedInstruments: [],
        lastReadings: {},
      };
      writeJsonAtomic(this.safetyStatePath, persisted);
    }
    this.runtime = initialRuntime(persisted.safetyLock);
    const cleanupSteps = persisted.lastFailure?.stepResults?.filter((step) => step.phase === "cleanup") ?? [];
    const agentCleanup = cleanupSteps.find((step) => step.stepId === "control-agent-cleanup");
    const kernelCleanup = cleanupSteps.find((step) => step.stepId === "control-kernel-stop");
    if (agentCleanup && agentCleanup.status !== "completed") this.runtime.agent = "failed";
    if (kernelCleanup && kernelCleanup.status !== "completed") {
      this.runtime.kernel = "failed";
      this.runtime.instrMcp = "failed";
    }
  }

  getStatus(): DesktopRuntimeStatus {
    return structuredClone(this.runtime);
  }

  getSafetyState(): DesktopSafetyState {
    const { schemaVersion: _schemaVersion, ...state } = this.readSafetyState();
    let retired: DesktopRetiredControlExperiment[] = [];
    try {
      retired = this.readControlRetirements();
    } catch {
      // Reported by assertControlNotRetired, which refuses every control start.
    }
    return structuredClone(retired.length > 0 ? { ...state, retiredControlExperiments: retired } : state);
  }

  /**
   * S12: after a safety lock resolved with a corrected recovery Station, the
   * old Experiment never gets instrument control again (no control start, no
   * control resume). Read-only use stays allowed.
   */
  assertControlNotRetired(experimentId: string): void {
    if (this.readControlRetirements().some((entry) => entry.experimentId === experimentId)) {
      throw new Error(RETIRED_CONTROL_EXPERIMENT_MESSAGE);
    }
  }

  getLastRecoveryEvidence(): Record<string, unknown> | null {
    return this.lastRecoveryEvidence ? structuredClone(this.lastRecoveryEvidence) : null;
  }

  getControlSession(): { experimentId: string; sessionId: string } | null {
    const active = this.control ?? this.pendingControl;
    if (!active) return null;
    return {
      experimentId: active.experimentId,
      sessionId: active.sessionId,
    };
  }

  getActiveSessionIds(): string[] {
    const ids = new Set([...this.kernels.keys()]);
    if (this.pendingControl?.sessionId) ids.add(this.pendingControl.sessionId);
    return [...ids];
  }

  /** Refresh read-only Station connectivity through the exact active control authority. */
  async checkActiveControlStation(
    experimentId: string,
    allowIdentityQueries: boolean,
  ): Promise<DesktopStationHealth> {
    const active = this.control;
    if (!active || active.experimentId !== experimentId) {
      throw new Error("The requested Experiment is not the active control Session.");
    }
    if (!active.identityQueryConsentScope) {
      throw new Error("The active control Session has no Station health authority.");
    }
    if (this.runtime.instrMcp !== "connected" || this.runtime.kernel !== "ready") {
      throw new Error("The active control runtime is not ready for a Station health check.");
    }
    const health = await this.withStationRead(() => this.driver.checkStation(
      active.identityQueryConsentScope!,
      allowIdentityQueries ? active.identityQueryConsentReceipt : undefined,
    ));
    this.lastControlHealth = structuredClone(health);
    return health;
  }

  async resolveSafetyLock(
    experimentId: string,
    confirmVerifiedRecovery: boolean,
    recoveryAuthority?: {
      stationSnapshotId: string;
      stationId: string;
      stationRevisionId?: string;
      profileHash: string;
      controlDescriptorHash: string;
    },
  ): Promise<{
    safety: DesktopSafetyState;
    runtime: DesktopRuntimeStatus;
    verificationReadbacks: Record<string, unknown>;
    verificationEvidence?: unknown;
  }> {
    if (!confirmVerifiedRecovery) throw new Error("Explicit confirmation is required to resolve a safety-state-unknown lock.");
    if (!this.runtime.safetyLock) throw new Error("The Project does not have a safety-state-unknown lock.");
    if (this.emergencyKernelQuarantines.size > 0) {
      throw new Error("Emergency kernel cleanup remains unresolved; recovery is blocked until the quarantined kernel is stopped.");
    }
    const outstandingClaim = this.readSafetyOperationClaim();
    if (outstandingClaim && this.isProcessAlive(outstandingClaim.ownerPid)) {
      throw new Error(`Safety operation ${outstandingClaim.operationId} is still owned by a live Desktop process.`);
    }
    if (this.control && this.runtime.agent !== "failed" && this.runtime.kernel !== "failed" && this.runtime.instrMcp !== "failed") {
      throw new Error("Stop the active control Experiment before resolving its safety lock.");
    }
    const experiment = this.store.getProject().experiments.find((candidate) => candidate.experimentId === experimentId);
    if (!experiment?.stationSnapshotId) throw new Error("The Experiment has no frozen Station snapshot to verify.");
    const initial = this.readSafetyState();
    const recoveryOperationId = initial.lastFailure?.operationId ?? randomUUID();
    this.lastRecoveryEvidence = null;
    this.acquireSafetyRecoveryClaim(recoveryOperationId);
    try {
      const verificationSnapshotId = recoveryAuthority?.stationSnapshotId ?? experiment.stationSnapshotId;
      const verification = await this.driver.verifySafetyState(verificationSnapshotId);
      if (!verification.safe || verification.failedInstruments.length > 0) {
        const current = this.readSafetyState();
        current.safetyLock = true;
        current.lastFailure = {
          ...current.lastFailure,
          occurredAt: new Date().toISOString(),
          summary: "Station safety verification did not match the provider's reviewed safe state.",
          failedInstruments: verification.failedInstruments,
          lastReadings: verification.readbacks,
          ...(verification.verificationEvidence === undefined
            ? {}
            : { verificationEvidence: structuredClone(verification.verificationEvidence) }),
        };
        writeJsonAtomic(this.safetyStatePath, current);
        const error = new Error(
          `Station remains unsafe: ${verification.failedInstruments.join(", ") || "safe-state verification failed"}.`,
        ) as Error & { details: unknown };
        error.details = {
          safety: { safetyLock: true },
          verificationReadbacks: verification.readbacks,
          ...(verification.verificationEvidence === undefined
            ? {}
            : { verificationEvidence: structuredClone(verification.verificationEvidence) }),
        };
        throw error;
      }
      const previous = this.readSafetyState();
      if (
        outstandingClaim
        && previous.lastFailure?.operationId
        && outstandingClaim.operationId !== previous.lastFailure.operationId
      ) {
        throw new Error("The stale safety-operation claim does not match the persisted recovery authority.");
      }
      if (outstandingClaim) this.releaseSafetyOperationClaim(outstandingClaim.operationId, true);
      if (previous.lastFailure?.operationId) {
        await this.driver.recoverDeviceWrites?.(previous.lastFailure.operationId);
      }
      const recoveryEvidence: Record<string, unknown> = {
        ...(previous.lastFailure?.operationId ? { operationId: previous.lastFailure.operationId } : {}),
        ...(previous.lastFailure?.kind ? { operationKind: previous.lastFailure.kind } : {}),
        recoverySemantics: recoveryAuthority
          ? "explicit-compatible-station-revision-verification"
          : "explicit-provider-verification",
        ...(recoveryAuthority
          ? { recoveryAuthority: structuredClone(recoveryAuthority), oldExperimentControlRetired: true }
          : {}),
        ...(previous.lastFailure?.safetyRuleId ? { safetyRuleId: previous.lastFailure.safetyRuleId } : {}),
        ...(verification.provider ? {
          provider: {
            providerId: verification.provider.providerId,
            providerRevision: verification.provider.providerRevision,
          },
        } : {}),
        verificationReadbacks: structuredClone(verification.readbacks),
        ...(verification.verificationEvidence === undefined
          ? {}
          : { verificationEvidence: structuredClone(verification.verificationEvidence) }),
        ...(previous.lastFailure?.finalReadbackEvidence
          ? { finalReadbackEvidence: structuredClone(previous.lastFailure.finalReadbackEvidence) }
          : {}),
        ...(previous.lastFailure?.stepResults
          ? { stepResults: structuredClone(previous.lastFailure.stepResults) }
          : {}),
      };
      if (previous.lastFailure?.operationId && previous.lastFailure.kind) {
        this.operationLedger.append({
          operationId: previous.lastFailure.operationId,
          kind: previous.lastFailure.kind,
          phase: "reconciled",
          details: recoveryEvidence,
        });
      }
      // Persist the corrected-Station outcome before the lock clears, so a crash
      // in between leaves the lock set rather than an unretired old Experiment.
      if (recoveryAuthority) {
        this.retireExperimentControl({
          experimentId,
          reason: "corrected-station-recovery",
          recoveryStationId: recoveryAuthority.stationId,
          recoveryStationSnapshotId: recoveryAuthority.stationSnapshotId,
          retiredAt: new Date().toISOString(),
        });
      }
      this.runtime.safetyLock = false;
      if (this.control) {
        this.kernels.delete(this.control.sessionId);
        this.control = null;
        this.lastControlHealth = null;
        delete this.runtime.controlExperimentId;
        delete this.runtime.controlSessionId;
        delete this.runtime.controlFrontend;
        this.runtime.agent = this.kernels.size > 0 ? "ready" : "stopped";
        this.runtime.kernel = this.kernels.size > 0 ? "ready" : "stopped";
        this.runtime.instrMcp = "disconnected";
      }
      writeJsonAtomic(this.safetyStatePath, { schemaVersion: 1, safetyLock: false } satisfies PersistedDesktopSafetyState);
      this.emit("safety.resolved", { experimentId, verificationReadbacks: verification.readbacks }, experimentId);
      this.lastRecoveryEvidence = structuredClone(recoveryEvidence);
      return {
        safety: this.getSafetyState(),
        runtime: this.getStatus(),
        verificationReadbacks: verification.readbacks,
        ...(verification.verificationEvidence === undefined
          ? {}
          : { verificationEvidence: structuredClone(verification.verificationEvidence) }),
      };
    } finally {
      this.releaseSafetyRecoveryClaim(recoveryOperationId);
    }
  }

  async openProject(): Promise<DesktopRuntimeStatus> {
    if (this.runtime.projectServer === "ready") return this.getStatus();
    this.runtime.projectServer = "starting";
    try {
      const server = await this.driver.startProjectServer(this.store.projectPath);
      this.runtime.projectServer = "ready";
      this.runtime.jupyterLabUrl = server.url;
      this.emit("project.server.ready", {
        projectId: this.store.getProject().projectId,
        jupyterLabUrl: server.url,
        processState: "ready",
      });
      return this.getStatus();
    } catch (error) {
      this.runtime.projectServer = "failed";
      this.emitRuntimeFailure("jupyterlab", error, true);
      throw error;
    }
  }

  async flushNotebook(experimentId: string): Promise<{ notebookPath: string; saved: true }> {
    const experiment = this.store.getProject().experiments.find(
      (candidate) => candidate.experimentId === experimentId,
    );
    if (!experiment) throw new Error(`Unknown Desktop Experiment: ${experimentId}`);
    if (this.runtime.projectServer !== "ready") await this.openProject();
    if (!this.driver.flushNotebook) {
      throw new Error("The selected runtime cannot synchronize an open JupyterLab notebook.");
    }
    const result = await this.driver.flushNotebook(this.store.projectPath, experimentId);
    if (result.saved !== true || result.notebookPath !== experiment.mainNotebook) {
      throw new Error("JupyterLab saved a different notebook than the selected Experiment binding.");
    }
    return result;
  }

  async startExperiment(input: StartExperimentInput): Promise<{
    session: DesktopSessionSummary;
    runtime: DesktopRuntimeStatus;
    stationHealth?: DesktopStationHealth;
    mcpEndpoint?: DesktopMcpEndpoint;
  }> {
    if (this.runtime.projectServer !== "ready") await this.openProject();
    const experiment = this.store.getProject().experiments.find(
      (candidate) => candidate.experimentId === input.experimentId,
    );
    if (!experiment) throw new Error(`Unknown Desktop Experiment: ${input.experimentId}`);
    if (input.kernelMode === "control") this.assertControlNotRetired(input.experimentId);
    if (input.kernelMode === "control" && this.runtime.safetyLock) {
      throw new Error("Hardware writes are blocked by the safety lock because cleanup or Station state remains unverified.");
    }
    if (input.kernelMode === "control" && (this.control || this.pendingControl)) {
      const owner = this.control ?? this.pendingControl!;
      throw new Error(`Experiment ${owner.experimentId} already controls instruments; stop it first.`);
    }
    if (input.kernelMode === "analysis" && this.control && !input.confirmConcurrentAnalysis) {
      throw new Error("Confirmation is required before starting analysis while another Experiment controls instruments.");
    }

    let stationHealth: DesktopStationHealth | undefined;
    let mcpEndpoint: DesktopMcpEndpoint | undefined;
    if (input.kernelMode === "control") {
      if (!experiment.stationSnapshotId) throw new Error("A control Experiment requires a frozen Station snapshot.");
    }

    const session = this.store.createSession({
      experimentId: input.experimentId,
      kernelMode: input.kernelMode,
      model: input.model,
      profile: input.profile,
    });
    const stationSnapshotId = input.kernelMode === "control"
      ? experiment.stationSnapshotId
      : undefined;
    const sessionScope: DesktopKernelSessionScope = {
      projectId: this.store.getProject().projectId,
      experimentId: input.experimentId,
      sessionId: session.sessionId,
      stationSnapshotId,
    };
    const active: ActiveKernel = {
      kernelId: "",
      sessionId: session.sessionId,
      experimentId: input.experimentId,
      mode: input.kernelMode,
      stationSnapshotId,
    };
    if (input.kernelMode === "control") {
      active.identityQueryConsentScope = {
        projectId: sessionScope.projectId,
        experimentId: sessionScope.experimentId,
        sessionId: sessionScope.sessionId,
        stationSnapshotId: experiment.stationSnapshotId!,
      };
      // Reserve the single public control slot before yielding to the runtime
      // driver. A concurrent caller must not create a second Session merely
      // because the first kernel is still being created.
      this.pendingControl = active;
    }
    this.runtime.kernel = "starting";
    let kernel: { kernelId: string };
    try {
      const kernelIdentity = this.driver.startKernel(
        this.store.projectPath,
        input.experimentId,
        input.kernelMode,
        stationSnapshotId,
        sessionScope,
      ).then((startedKernel) => {
        if (typeof startedKernel.kernelId !== "string" || startedKernel.kernelId.length === 0) {
          throw new Error("The runtime returned an empty kernel identity.");
        }
        active.kernelId = startedKernel.kernelId;
        return startedKernel.kernelId;
      });
      active.kernelIdentity = kernelIdentity;
      kernel = { kernelId: await kernelIdentity };
    } catch (error) {
      if (active.cancelledByEmergency) throw error;
      if (input.kernelMode === "control" && this.pendingControl !== active) throw error;
      if (this.pendingControl === active) this.pendingControl = null;
      this.store.updateSession(session.sessionId, {
        status: "failed",
        endedAt: new Date().toISOString(),
      });
      this.runtime.kernel = "failed";
      throw error;
    }
    if (
      input.kernelMode === "control"
      && active.cancelledByEmergency
    ) {
      // The provider may have completed while kernel creation was still in
      // flight. Publish the authoritative identity to E-stop, but never bind
      // or attest a control runtime that has already lost its write authority.
      throw new Error("The starting control Session was cancelled by Emergency Stop before its kernel became ready.");
    }
    this.kernels.set(session.sessionId, active);

    if (input.kernelMode === "control") {
      try {
        if (input.confirmIdentityQueries === true) {
          active.identityQueryConsentReceipt = this.driver.issueIdentityQueryConsentReceipt(
            active.identityQueryConsentScope!,
          );
        }
        this.runtime.instrMcp = "connecting";
        const endpoint = await this.driver.bindInstrMcp(kernel.kernelId, experiment.stationSnapshotId!);
        mcpEndpoint = endpoint || undefined;
        const controlFrontend = {
          phase: "required" as const,
          experimentId: input.experimentId,
          sessionId: session.sessionId,
          controlKernelId: kernel.kernelId,
          jupyterLabUrl: this.runtime.jupyterLabUrl!,
          notebookPath: experiment.mainNotebook,
        };
        this.runtime.controlFrontend = controlFrontend;
        this.emit("experiment.control.frontend.required", controlFrontend, input.experimentId, session.sessionId);
        const frontendMode = await this.driver.waitForControlFrontend(kernel.kernelId, experiment.stationSnapshotId!);
        if (this.pendingControl !== active || this.runtime.safetyLock) {
          throw new Error("The starting control Session was stopped before frontend attestation completed.");
        }
        if (frontendMode === "safety-only") {
          this.runtime.controlFrontend = { ...controlFrontend, phase: "safety-only" };
          this.emit("experiment.control.frontend.safety-only", {
            experimentId: input.experimentId,
            sessionId: session.sessionId,
            controlKernelId: kernel.kernelId,
            normalWritesAllowed: false,
          }, input.experimentId, session.sessionId);
        } else {
          this.runtime.controlFrontend = { ...controlFrontend, phase: "attested" };
          this.emit("experiment.control.frontend.attested", {
            experimentId: input.experimentId,
            sessionId: session.sessionId,
            controlKernelId: kernel.kernelId,
          }, input.experimentId, session.sessionId);
        }
        stationHealth = await this.driver.checkStation(
          active.identityQueryConsentScope!,
          active.identityQueryConsentReceipt,
        );
        this.lastControlHealth = structuredClone(stationHealth);
        this.emit("station.health", stationHealth, input.experimentId, session.sessionId);
        if (
          stationHealth.endpointStatus !== "reachable" ||
          stationHealth.safetyLock ||
          stationHealth.instruments.some((instrument) => instrument.status !== "healthy") ||
          stationHealth.failures.length > 0
        ) {
          const failureSummary = stationHealth.failures.slice(0, 8).join("; ");
          throw new Error(
            `Station health check failed; hardware execution remains blocked.${failureSummary ? ` ${failureSummary}` : ""}`,
          );
        }
        this.runtime.instrMcp = "connected";
        this.runtime.controlExperimentId = input.experimentId;
        this.runtime.controlSessionId = session.sessionId;
        // Reading cards are Experiment-scoped. Do not let a newly-started
        // Station inherit even one poll of the previous Experiment's reads;
        // the webview re-registers this Experiment's saved cards after start.
        this.dashboardReadbacks = [];
        this.control = active;
        this.pendingControl = null;
        active.mcpEndpoint = endpoint ?? undefined;
        this.emitHealthReadings(stationHealth, active);
      } catch (error) {
        const stillOwnsPendingStart = this.pendingControl === active;
        if (!stillOwnsPendingStart) throw error;
        if (active.cancelledByEmergency) {
          // E-stop owns cleanup and the sole terminal Session transition once
          // it has fenced writes. The late startup path must only reject.
          throw error;
        }
        this.pendingControl = null;
        if (
          this.runtime.controlFrontend?.sessionId === session.sessionId &&
          this.runtime.controlFrontend.phase === "required"
        ) {
          this.runtime.controlFrontend = {
            ...this.runtime.controlFrontend,
            phase: "failed",
            failure: "attestation-failed",
          };
        }
        // The supervisor owns this failed-start terminal transition. The
        // runtime cleanup must not first persist the same Session as stopped,
        // otherwise the authoritative failure would become an illegal
        // stopped -> failed transition and hide the original startup error.
        await this.driver.stopKernel(kernel.kernelId, { preserveSessionAuthority: true }).catch(() => {});
        this.lastControlHealth = null;
        this.kernels.delete(session.sessionId);
        this.store.updateSession(session.sessionId, {
          status: "failed",
          endedAt: new Date().toISOString(),
        });
        this.runtime.kernel = this.kernels.size > 0 ? "ready" : "stopped";
        this.runtime.instrMcp = "failed";
        this.runtime.agent = "stopped";
        throw error;
      }
    }
    this.runtime.kernel = "ready";
    this.runtime.agent = this.runtime.controlFrontend?.phase === "safety-only" ? "stopped" : "starting";
    if (!input.deferAgentAttachment) {
      const committed = this.commitExperimentStart(session.sessionId);
      return { ...committed, stationHealth, mcpEndpoint };
    }
    return { session, runtime: this.getStatus(), stationHealth, mcpEndpoint };
  }

  /**
   * Publish a Session as ready only after the Desktop Agent has attached to
   * the same prepared runtime. This is the commit point for experiment.start.
   */
  commitExperimentStart(sessionId: string): { session: DesktopSessionSummary; runtime: DesktopRuntimeStatus } {
    const active = this.kernels.get(sessionId);
    if (!active) throw new Error(`Prepared Desktop Session is unavailable: ${sessionId}.`);
    if (active.startCommitted) throw new Error(`Desktop Session ${sessionId} is already committed.`);
    const session = this.store.getProject().experiments
      .flatMap((experiment) => experiment.sessions)
      .find((candidate) => candidate.sessionId === sessionId);
    if (!session || session.status !== "starting") {
      throw new Error(`Desktop Session ${sessionId} is not awaiting Agent attachment.`);
    }
    if (active.mode === "control") {
      if (this.control !== active || !active.stationSnapshotId) {
        throw new Error("Prepared control ownership changed before the Agent attachment committed.");
      }
    }
    active.startCommitted = true;
    const updated = this.store.updateSession(sessionId, { status: "running" });
    if (active.mode === "control") {
      const readyPayload = {
        experimentId: active.experimentId,
        sessionId: active.sessionId,
        controlKernelId: active.kernelId,
        instrMcpEndpoint: active.mcpEndpoint
          ?? { url: "managed://instrmcp", transport: "stdio" as const, local: true },
        stationSnapshotId: active.stationSnapshotId!,
      };
      if (this.runtime.controlFrontend?.phase === "safety-only") {
        this.emit("experiment.control.safety-only.ready", {
          ...readyPayload,
          normalWritesAllowed: false,
          agentAvailable: false,
        }, active.experimentId, active.sessionId);
        this.runtime.agent = "stopped";
      } else {
        this.startObservability(active);
        this.emit("experiment.control.ready", readyPayload, active.experimentId, active.sessionId);
        this.runtime.agent = "ready";
      }
    } else {
      this.emit("experiment.analysis.ready", {
        experimentId: active.experimentId,
        sessionId: active.sessionId,
        analysisKernelId: active.kernelId,
        instrumentControl: false,
      }, active.experimentId, active.sessionId);
      this.runtime.agent = "ready";
    }
    return {
      session: updated,
      runtime: this.getStatus(),
    };
  }

  async stopExperiment(
    experimentId: string,
    source: "user" | "switch" | "project-close" | "exit" = "user",
    preserveDeclaredState = false,
    reconciliationError?: Error,
  ): Promise<DesktopSafetyStopResult> {
    const shared = PROJECT_SAFETY_OPERATIONS.get(this.store.projectPath);
    if (shared) {
      if (shared.experimentId !== experimentId) throw new Error("Another Station safety operation is already active for this Project.");
      return shared.promise;
    }
    if (!this.control || this.control.experimentId !== experimentId) {
      throw new Error(`Experiment ${experimentId} is not the active control Experiment.`);
    }
    const active = this.control;
    const operation = {} as InFlightSafetyOperation;
    operation.experimentId = experimentId;
    operation.kind = "ordinary";
    operation.phase = "graceful";
    operation.promise = this.performOrdinaryStop(operation, active, source, preserveDeclaredState, reconciliationError)
      .finally(() => {
        if (PROJECT_SAFETY_OPERATIONS.get(this.store.projectPath) === operation) {
          PROJECT_SAFETY_OPERATIONS.delete(this.store.projectPath);
        }
      });
    PROJECT_SAFETY_OPERATIONS.set(this.store.projectPath, operation);
    return operation.promise;
  }

  private async performOrdinaryStop(
    operation: InFlightSafetyOperation,
    active: ActiveKernel,
    source: "user" | "switch" | "project-close" | "exit",
    preserveDeclaredState: boolean,
    reconciliationError?: Error,
  ): Promise<DesktopSafetyStopResult> {
    let taskStatus = "stopped";
    let gracefulStopError: unknown = reconciliationError;
    let safetyResult: DesktopSafetyExecutionEvidence = { finalReadbacks: {} };
    let safetyFinalization: "completed" | "failed" = "completed";
    try {
      taskStatus = (await this.driver.requestGracefulStop(active.experimentId)).taskStatus;
    } catch (error) {
      gracefulStopError = reconciliationError
        ? new Error(`${reconciliationError.message}; MeasureIt graceful Stop also failed: ${error instanceof Error ? error.message : String(error)}`)
        : error;
      taskStatus = `graceful stop failed: ${error instanceof Error ? error.message : String(error)}`;
      this.emitRuntimeFailure("agent-stop", error, true, active.sessionId);
    }
    if (operation.replacement) return operation.replacement;
    operation.phase = "provider";
    this.stopObservability();
    this.runtime.safetyLock = true;
    const operationId = this.beginSafetyOperation("safety-finalization", active.experimentId, active.stationSnapshotId!);
    operation.operationId = operationId;
    let finalizationError: unknown;
    try {
      await this.driver.revokeDeviceWrites?.(operationId);
      this.markSafetyOperationSent(operationId, "safety-finalization");
      safetyResult = await this.driver.runSafetyFinalization(active.stationSnapshotId!, {
        preserveDeclaredState,
        operationId,
      });
    } catch (error) {
      finalizationError = error;
    }
    let safetyError = this.combineSafetyErrors(gracefulStopError, finalizationError, safetyResult);
    try {
      const cleanupStep = await this.runBoundedEmergencyCleanup(
        "control-kernel-stop",
        () => this.driver.stopKernel(active.kernelId),
        active.sessionId,
        operationId,
      );
      const cleanupSucceeded = cleanupStep.status === "completed";
      if (!cleanupSucceeded) {
        const priorEvidence = this.safetyEvidenceFromError(safetyError);
        const cleanupError = new Error(cleanupStep.detail) as Error & DesktopSafetyExecutionEvidence;
        cleanupError.operationId = operationId;
        cleanupError.safe = priorEvidence.safe ?? safetyResult.safe;
        cleanupError.safetyRuleId = priorEvidence.safetyRuleId ?? safetyResult.safetyRuleId;
        cleanupError.finalReadbacks = priorEvidence.finalReadbacks ?? safetyResult.finalReadbacks;
        cleanupError.finalReadbackEvidence = priorEvidence.finalReadbackEvidence ?? safetyResult.finalReadbackEvidence;
        cleanupError.stepResults = [
          ...(priorEvidence.stepResults ?? safetyResult.stepResults ?? []),
          cleanupStep,
        ];
        if (safetyError) {
          cleanupError.message = `${safetyError instanceof Error ? safetyError.message : String(safetyError)}; ${cleanupStep.detail}`;
        }
        safetyError = cleanupError;
      }

      if (!safetyError && cleanupSucceeded) {
        try {
          await this.driver.recoverDeviceWrites?.(operationId);
        } catch (error) {
          safetyError = error;
        }
      }

      if (safetyError) {
        safetyFinalization = "failed";
        await this.failSafetyOperation(operationId, "safety-finalization", active.stationSnapshotId!, safetyError);
        this.emitRuntimeFailure("safety-finalization", safetyError, false, active.sessionId);
      } else {
        this.completeSafetyOperation(operationId, "safety-finalization", safetyResult);
      }

      if (cleanupSucceeded) {
        this.kernels.delete(active.sessionId);
        this.control = null;
        if (this.pendingControl === active) this.pendingControl = null;
        this.lastControlHealth = null;
        delete this.runtime.controlExperimentId;
        delete this.runtime.controlSessionId;
        delete this.runtime.controlFrontend;
        this.runtime.kernel = this.kernels.size > 0 ? "ready" : "stopped";
        this.runtime.instrMcp = "disconnected";
        this.runtime.agent = this.kernels.size > 0 ? "ready" : "stopped";
      } else {
        this.runtime.kernel = "failed";
        this.runtime.instrMcp = "failed";
        this.runtime.agent = "failed";
      }
      const persistedSession = this.store.getProject().experiments
        .flatMap((experiment) => experiment.sessions)
        .find((candidate) => candidate.sessionId === active.sessionId);
      const terminalStatus = persistedSession && ["completed", "failed", "interrupted", "stopped"].includes(persistedSession.status)
        ? persistedSession.status
        : safetyFinalization === "completed" && cleanupSucceeded ? "stopped" : "failed";
      const session = this.store.updateSession(active.sessionId, {
        status: terminalStatus,
        endedAt: persistedSession?.endedAt ?? new Date().toISOString(),
      });
      this.emit("experiment.stopped", {
        source,
        taskStatus,
        safetyFinalization,
        operationId,
        ...safetyResult,
      }, active.experimentId, active.sessionId);
      return { operationId, session, runtime: this.getStatus(), ...safetyResult };
    } finally {
      this.releaseSafetyOperationClaim(operationId);
    }
  }

  async emergencyStop(
    experimentId: string,
    reason?: string,
    afterProviderDispatch?: (operationId: string) => Promise<void>,
  ): Promise<DesktopSafetyStopResult> {
    const shared = PROJECT_SAFETY_OPERATIONS.get(this.store.projectPath);
    if (shared) {
      if (shared.experimentId !== experimentId) throw new Error("Another Station safety operation is already active for this Project.");
      if (shared.kind === "emergency" || shared.phase === "provider") return shared.promise;
      const active = this.control ?? this.pendingControl;
      if (!active || active.experimentId !== experimentId) return shared.promise;
      const emergency = {} as InFlightSafetyOperation;
      emergency.experimentId = experimentId;
      emergency.kind = "emergency";
      emergency.phase = "provider";
      emergency.promise = this.performEmergencyStop(emergency, active, reason, afterProviderDispatch)
        .finally(() => {
          if (PROJECT_SAFETY_OPERATIONS.get(this.store.projectPath) === emergency) {
            PROJECT_SAFETY_OPERATIONS.delete(this.store.projectPath);
          }
        });
      shared.replacement = emergency.promise;
      PROJECT_SAFETY_OPERATIONS.set(this.store.projectPath, emergency);
      return emergency.promise;
    }
    const persisted = this.readSafetyState();
    if (persisted.pendingOperation) {
      throw new Error(`Safety operation ${persisted.pendingOperation.operationId} is unacknowledged after restart; the safety lock must be resolved without replay.`);
    }
    const currentControl = this.control ?? this.pendingControl;
    if (!currentControl || currentControl.experimentId !== experimentId) {
      throw new Error(`Experiment ${experimentId} is not the active control Experiment.`);
    }
    const active = currentControl;
    const operation = {} as InFlightSafetyOperation;
    operation.experimentId = experimentId;
    operation.kind = "emergency";
    operation.phase = "provider";
    operation.promise = this.performEmergencyStop(operation, active, reason, afterProviderDispatch)
      .finally(() => {
        if (PROJECT_SAFETY_OPERATIONS.get(this.store.projectPath) === operation) {
          PROJECT_SAFETY_OPERATIONS.delete(this.store.projectPath);
        }
      });
    PROJECT_SAFETY_OPERATIONS.set(this.store.projectPath, operation);
    return operation.promise;
  }

  private async performEmergencyStop(
    operation: InFlightSafetyOperation,
    active: ActiveKernel,
    reason?: string,
    afterProviderDispatch?: (operationId: string) => Promise<void>,
  ): Promise<DesktopSafetyStopResult> {
    const wasPendingControl = this.pendingControl === active && this.control !== active;
    this.stopObservability();
    active.cancelledByEmergency = true;
    // Persist the write fence before dispatching the independent provider.
    // Runtime cleanup begins only after provider dispatch and therefore cannot
    // delay or race the safety path.
    this.runtime.safetyLock = true;
    const operationId = this.beginSafetyOperation("emergency-stop", active.experimentId, active.stationSnapshotId!);
    operation.operationId = operationId;
    let safetyResult: DesktopSafetyExecutionEvidence = { finalReadbacks: {} };
    let emergencyError: unknown;
    try {
      await this.driver.revokeDeviceWrites?.(operationId);
      this.markSafetyOperationSent(operationId, "emergency-stop");
      const result = await this.driver.requestEmergencyStop(active.stationSnapshotId!, { operationId, reason });
      safetyResult = result;
      this.completeEmergencyOperation(operationId, safetyResult);
    } catch (error) {
      await this.failSafetyOperation(operationId, "emergency-stop", active.stationSnapshotId!, error);
      this.emitRuntimeFailure("emergency-stop", error, false, active.sessionId);
      safetyResult = {
        finalReadbacks: this.getSafetyState().lastFailure?.lastReadings ?? {},
        ...this.safetyEvidenceFromError(error),
      };
      emergencyError = error;
    }
    try {
      const agentCleanup = afterProviderDispatch
        ? this.runBoundedEmergencyCleanup(
            "control-agent-cleanup",
            () => afterProviderDispatch(operationId),
            active.sessionId,
            operationId,
          )
        : Promise.resolve({
            phase: "cleanup" as const,
            stepId: "control-agent-cleanup",
            status: "completed" as const,
            detail: "Control Agent cleanup completed.",
          });
      const kernelCleanup = this.runBoundedEmergencyCleanup(
        "control-kernel-stop",
        () => this.quarantineEmergencyKernel(active),
        active.sessionId,
        operationId,
      );
      const cleanupResults = await Promise.all([agentCleanup, kernelCleanup]);
      safetyResult = {
        ...safetyResult,
        stepResults: [...(safetyResult.stepResults ?? []), ...cleanupResults],
      };
      const failedCleanup = cleanupResults.filter((step) => step.status !== "completed");
      let cleanupError: unknown;
      if (failedCleanup.length > 0) {
        const detail = failedCleanup.map((step) => `${step.stepId}: ${step.detail}`).join("; ");
        const error = new Error(
          `Emergency Stop cleanup failed; runtime termination is not proven: ${detail}`,
        ) as Error & DesktopSafetyExecutionEvidence;
        error.operationId = operationId;
        error.safe = safetyResult.safe;
        error.safetyRuleId = safetyResult.safetyRuleId;
        error.finalReadbacks = structuredClone(safetyResult.finalReadbacks);
        error.finalReadbackEvidence = safetyResult.finalReadbackEvidence
          ? structuredClone(safetyResult.finalReadbackEvidence)
          : undefined;
        error.stepResults = structuredClone(safetyResult.stepResults);
        await this.failSafetyOperation(operationId, "emergency-stop", active.stationSnapshotId!, error, false);
        cleanupError = error;
      }
      const agentClean = cleanupResults[0]!.status === "completed";
      const kernelClean = cleanupResults[1]!.status === "completed";
      const kernelCleanupStep = cleanupResults[1]!;
      if (wasPendingControl && kernelCleanupStep.status === "failed" && !active.kernelId) {
        this.finalizePendingEmergencyControl(active);
      } else if (wasPendingControl && kernelCleanupStep.status === "timed-out") {
        void active.emergencyKernelCleanup?.then(
          () => this.finalizePendingEmergencyControl(active),
          () => { if (!active.kernelId) this.finalizePendingEmergencyControl(active); },
        );
      }
      this.runtime.agent = agentClean ? (this.kernels.size > 1 ? "ready" : "stopped") : "failed";
      this.runtime.kernel = kernelClean ? (this.kernels.size > 1 ? "ready" : "stopped") : "failed";
      this.runtime.instrMcp = kernelClean ? "disconnected" : "failed";
      let session: DesktopSessionSummary;
      if (failedCleanup.length === 0) {
        this.control = null;
        if (this.pendingControl === active) this.pendingControl = null;
        this.lastControlHealth = null;
        this.kernels.delete(active.sessionId);
        delete this.runtime.controlExperimentId;
        delete this.runtime.controlSessionId;
        delete this.runtime.controlFrontend;
        session = this.terminalizeSessionOnce(active.sessionId, emergencyError ? "failed" : "stopped");
      } else {
        // A provider-success E-stop fences device writes, but failed or timed
        // out runtime cleanup is not proof that the control process ended.
        // Preserve its authoritative identity and omit endedAt until a fresh
        // process can reconcile the orphan under the durable safety lock.
        const current = this.store.getProject().experiments
          .flatMap((experiment) => experiment.sessions)
          .find((candidate) => candidate.sessionId === active.sessionId);
        if (!current) throw new Error(`Unknown Desktop Session: ${active.sessionId}`);
        session = wasPendingControl && kernelCleanupStep.status === "timed-out"
          ? current
          : current.endedAt
            ? current
            : this.store.updateSession(active.sessionId, { status: "failed" });
      }
      this.emit("experiment.stopped", {
        source: "emergency",
        taskStatus: reason || "emergency stop",
        safetyFinalization: emergencyError || cleanupError ? "failed" : "completed",
        operationId,
        ...safetyResult,
      }, active.experimentId, active.sessionId);
      if (cleanupError) throw cleanupError;
      if (emergencyError) throw emergencyError;
      return { operationId, session, runtime: this.getStatus(), ...safetyResult };
    } finally {
      this.releaseSafetyOperationClaim(operationId);
    }
  }

  private quarantineEmergencyKernel(active: ActiveKernel): Promise<void> {
    if (active.emergencyKernelCleanup) return active.emergencyKernelCleanup;
    const cleanup = (async () => {
      if (!active.kernelId) {
        if (!active.kernelIdentity) return;
        active.kernelId = await active.kernelIdentity;
      }
      if (active.kernelId) await this.driver.stopKernel(active.kernelId);
    })();
    active.emergencyKernelCleanup = cleanup;
    this.emergencyKernelQuarantines.set(active.sessionId, cleanup);
    void cleanup.then(
      () => this.emergencyKernelQuarantines.delete(active.sessionId),
      () => this.emergencyKernelQuarantines.delete(active.sessionId),
    );
    return cleanup;
  }

  private finalizePendingEmergencyControl(active: ActiveKernel): void {
    if (this.pendingControl !== active || this.control === active) return;
    this.pendingControl = null;
    this.lastControlHealth = null;
    this.kernels.delete(active.sessionId);
    if (this.runtime.controlSessionId === active.sessionId) {
      delete this.runtime.controlExperimentId;
      delete this.runtime.controlSessionId;
    }
    if (this.runtime.controlFrontend?.sessionId === active.sessionId) delete this.runtime.controlFrontend;
    const existing = this.store.getProject().experiments
      .flatMap((experiment) => experiment.sessions)
      .find((session) => session.sessionId === active.sessionId);
    if (!existing) throw new Error(`Unknown Desktop Session: ${active.sessionId}`);
    if (!existing.endedAt) {
      this.store.updateSession(active.sessionId, {
        status: existing.status === "starting" || existing.status === "running" ? "failed" : existing.status,
        endedAt: new Date().toISOString(),
      });
    }
  }

  private terminalizeSessionOnce(
    sessionId: string,
    status: "failed" | "stopped",
  ): DesktopSessionSummary {
    const existing = this.store.getProject().experiments
      .flatMap((experiment) => experiment.sessions)
      .find((session) => session.sessionId === sessionId);
    if (!existing) throw new Error(`Unknown Desktop Session: ${sessionId}`);
    if (["failed", "stopped", "interrupted", "completed"].includes(existing.status)) {
      return existing;
    }
    return this.store.updateSession(sessionId, {
      status,
      endedAt: new Date().toISOString(),
    });
  }

  async stopAnalysisSession(
    sessionId: string,
    source: "user" | "switch" | "project-close" | "exit" = "user",
  ): Promise<{ session: DesktopSessionSummary; runtime: DesktopRuntimeStatus }> {
    const active = this.kernels.get(sessionId);
    if (!active || active.mode !== "analysis") {
      throw new Error(`Analysis Session ${sessionId} is not active.`);
    }
    let stopError: unknown;
    try {
      await this.driver.stopKernel(active.kernelId);
    } catch (error) {
      stopError = error;
      this.emitRuntimeFailure("analysis-kernel-stop", error, true, active.sessionId);
    } finally {
      this.kernels.delete(sessionId);
      this.runtime.kernel = this.kernels.size > 0 ? "ready" : "stopped";
      this.runtime.agent = this.kernels.size > 0 ? "ready" : "stopped";
    }
    const session = this.store.updateSession(sessionId, {
      status: stopError ? "failed" : "stopped",
      endedAt: new Date().toISOString(),
    });
    this.emit("experiment.stopped", {
      source,
      taskStatus: stopError
        ? `analysis kernel stop failed: ${stopError instanceof Error ? stopError.message : String(stopError)}`
        : "analysis stopped",
      safetyFinalization: "not-required",
      finalReadbacks: {},
    }, active.experimentId, active.sessionId);
    if (stopError) throw stopError;
    return { session, runtime: this.getStatus() };
  }

  async recoverExperiment(experimentId: string, component: string): Promise<{
    runtime: DesktopRuntimeStatus;
    stationHealth: DesktopStationHealth;
    mcpEndpoint?: DesktopMcpEndpoint;
  }> {
    if (this.runtime.safetyLock) {
      throw new Error("Recovery is blocked by the safety-state-unknown lock; resolve and verify Station state first.");
    }
    if (!this.control || this.control.experimentId !== experimentId) {
      throw new Error(`Experiment ${experimentId} is not the active control Experiment.`);
    }
    const active = this.control;
    this.stopObservability();
    if (!active.stationSnapshotId) throw new Error("The control Session has no frozen Station snapshot.");
    await this.driver.stopKernel(active.kernelId, { preserveSessionAuthority: true }).catch(() => {});
    // A live-observability failure may be the symptom of the Project-scoped
    // Jupyter process exiting, not merely a failed kernel. Re-enter the public
    // server startup boundary before creating the replacement kernel. Runtime
    // drivers must make this idempotent for a healthy server and start a fresh
    // attested child after a process failure.
    this.runtime.projectServer = "failed";
    try {
      await this.openProject();
    } catch (error) {
      this.runtime.kernel = "failed";
      this.runtime.instrMcp = "failed";
      this.runtime.agent = "failed";
      throw error;
    }
    this.runtime.kernel = "starting";
    this.runtime.instrMcp = "connecting";
    const kernel = await this.driver.startKernel(
      this.store.projectPath,
      active.experimentId,
      "control",
      active.stationSnapshotId,
      active.identityQueryConsentScope,
    );
    let endpoint: DesktopMcpEndpoint | void;
    let stationHealth: DesktopStationHealth;
    try {
      endpoint = await this.driver.bindInstrMcp(kernel.kernelId, active.stationSnapshotId);
      const experiment = this.store.getProject().experiments.find(
        (candidate) => candidate.experimentId === active.experimentId,
      );
      if (!experiment) throw new Error(`Unknown Desktop Experiment: ${active.experimentId}`);
      const controlFrontend = {
        phase: "required" as const,
        experimentId: active.experimentId,
        sessionId: active.sessionId,
        controlKernelId: kernel.kernelId,
        jupyterLabUrl: this.runtime.jupyterLabUrl!,
        notebookPath: experiment.mainNotebook,
      };
      this.runtime.controlFrontend = controlFrontend;
      this.emit("experiment.control.frontend.required", controlFrontend, active.experimentId, active.sessionId);
      const frontendMode = await this.driver.waitForControlFrontend(kernel.kernelId, active.stationSnapshotId);
      if (frontendMode === "safety-only") {
        this.runtime.controlFrontend = { ...controlFrontend, phase: "safety-only" };
        this.emit("experiment.control.frontend.safety-only", {
          experimentId: active.experimentId,
          sessionId: active.sessionId,
          controlKernelId: kernel.kernelId,
          normalWritesAllowed: false,
        }, active.experimentId, active.sessionId);
      } else {
        this.runtime.controlFrontend = { ...controlFrontend, phase: "attested" };
        this.emit("experiment.control.frontend.attested", {
          experimentId: active.experimentId,
          sessionId: active.sessionId,
          controlKernelId: kernel.kernelId,
        }, active.experimentId, active.sessionId);
      }
      stationHealth = await this.driver.checkStation(
        active.identityQueryConsentScope!,
        active.identityQueryConsentReceipt,
      );
      this.lastControlHealth = structuredClone(stationHealth);
      this.emit("station.health", stationHealth, active.experimentId, active.sessionId);
      if (
        stationHealth.endpointStatus !== "reachable" ||
        stationHealth.safetyLock ||
        stationHealth.instruments.some((instrument) => instrument.status !== "healthy") ||
        stationHealth.failures.length > 0
      ) throw new Error("Station health check failed after runtime recovery; hardware execution remains blocked.");
    } catch (error) {
      if (
        this.runtime.controlFrontend?.sessionId === active.sessionId &&
        this.runtime.controlFrontend.phase === "required"
      ) {
        this.runtime.controlFrontend = {
          ...this.runtime.controlFrontend,
          phase: "failed",
          failure: "attestation-failed",
        };
      }
      await this.driver.stopKernel(kernel.kernelId, { preserveSessionAuthority: true }).catch(() => {});
      this.lastControlHealth = null;
      this.runtime.kernel = "failed";
      this.runtime.instrMcp = "failed";
      throw error;
    }
    const recovered: ActiveKernel = {
      ...active,
      kernelId: kernel.kernelId,
      mcpEndpoint: endpoint ?? active.mcpEndpoint,
    };
    this.control = recovered;
    this.kernels.set(active.sessionId, recovered);
    this.runtime.kernel = "ready";
    this.runtime.instrMcp = "connected";
    this.runtime.agent = this.runtime.controlFrontend?.phase === "safety-only" ? "stopped" : "ready";
    const readyPayload = {
      experimentId: recovered.experimentId,
      sessionId: recovered.sessionId,
      controlKernelId: recovered.kernelId,
      instrMcpEndpoint: recovered.mcpEndpoint
        ?? { url: "managed://instrmcp", transport: "stdio" as const, local: true },
      stationSnapshotId: recovered.stationSnapshotId!,
    };
    if (this.runtime.controlFrontend?.phase === "safety-only") {
      this.emit("experiment.control.safety-only.ready", {
        ...readyPayload,
        normalWritesAllowed: false,
        agentAvailable: false,
      }, recovered.experimentId, recovered.sessionId);
    } else {
      this.emit("experiment.control.ready", readyPayload, recovered.experimentId, recovered.sessionId);
    }
    this.emit("runtime.recovered", {
      component,
      stationHealth,
      sessionId: active.sessionId,
    }, active.experimentId, active.sessionId);
    this.emitHealthReadings(stationHealth, recovered);
    this.startObservability(recovered);
    return { runtime: this.getStatus(), stationHealth, mcpEndpoint: endpoint || undefined };
  }

  async reconnectActiveObservability(experimentId: string, component: string): Promise<{
    runtime: DesktopRuntimeStatus;
    stationHealth: DesktopStationHealth;
    mcpEndpoint?: DesktopMcpEndpoint;
  } | null> {
    if (component !== "live-observability" || this.runtime.safetyLock) return null;
    const active = this.control;
    if (!active || active.experimentId !== experimentId || !active.identityQueryConsentScope) return null;
    this.stopObservability();
    try {
      const stationHealth = await this.withStationRead(() => this.driver.checkStation(
        active.identityQueryConsentScope!,
        active.identityQueryConsentReceipt,
      ));
      if (
        stationHealth.endpointStatus !== "reachable"
        || stationHealth.safetyLock
        || stationHealth.failures.length > 0
        || stationHealth.instruments.some((instrument) => instrument.status !== "healthy")
      ) return null;
      this.lastControlHealth = structuredClone(stationHealth);
      this.runtime.instrMcp = "connected";
      this.emit("station.health", stationHealth, active.experimentId, active.sessionId);
      this.emit("runtime.recovered", {
        component,
        stationHealth,
        sessionId: active.sessionId,
      }, active.experimentId, active.sessionId);
      this.emitHealthReadings(stationHealth, active);
      this.startObservability(active);
      return {
        runtime: this.getStatus(),
        stationHealth,
        ...(active.mcpEndpoint ? { mcpEndpoint: active.mcpEndpoint } : {}),
      };
    } catch {
      return null;
    }
  }

  /**
   * Stops the active control kernel to demonstrate the real recovery path in
   * the bundled simulated Tutorial. The adapter owns the simulator-only
   * authorization check; this supervisor only performs the recoverable
   * lifecycle transition and preserves the Session identity for restart.
   */
  async demonstrateRecoverableControlFailure(experimentId: string): Promise<DesktopRuntimeStatus> {
    if (this.runtime.safetyLock) {
      throw new Error("Tutorial recovery cannot start while the Station safety state is unknown.");
    }
    if (!this.control || this.control.experimentId !== experimentId) {
      throw new Error(`Experiment ${experimentId} is not the active control Experiment.`);
    }
    if (this.runtime.kernel !== "ready" || this.runtime.instrMcp !== "connected") {
      throw new Error("Tutorial recovery requires a healthy active control runtime.");
    }
    const active = this.control;
    this.stopObservability();
    await this.driver.stopKernel(active.kernelId, { preserveSessionAuthority: true });
    this.runtime.kernel = "failed";
    this.runtime.instrMcp = "failed";
    this.runtime.agent = "failed";
    this.runtime.controlFrontend = undefined;
    this.emitRuntimeFailure(
      "tutorial-simulated-control-kernel",
      new Error("The Tutorial intentionally stopped its simulated control kernel to demonstrate Session recovery."),
      true,
      active.sessionId,
    );
    return this.getStatus();
  }

  async closeProject(confirmStop = false): Promise<void> {
    if (this.control && !confirmStop) {
      throw new Error("Closing this Project affects an active control Experiment; confirmation is required.");
    }
    if (this.control) await this.stopExperiment(this.control.experimentId, "project-close");
    this.stopObservability();
    this.lastControlHealth = null;
    for (const kernel of [...this.kernels.values()]) {
      await this.driver.stopKernel(kernel.kernelId);
      this.store.updateSession(kernel.sessionId, { status: "stopped", endedAt: new Date().toISOString() });
    }
    this.kernels.clear();
    await this.driver.stopProjectServer();
    this.runtime = initialRuntime(this.readSafetyState().safetyLock);
  }

  private emitHealthReadings(health: DesktopStationHealth, active: ActiveKernel): void {
    const readings = health.instruments.flatMap((instrument) => instrument.readings
      ? [{ instrumentId: instrument.id, values: instrument.readings }]
      : []);
    if (readings.length > 0) {
      this.emit("instrument.readings", { checkedAt: health.checkedAt, readings }, active.experimentId, active.sessionId);
    }
  }

  private startObservability(active: ActiveKernel): void {
    this.stopObservability();
    if (this.observabilityOutputSessionId !== active.sessionId) {
      this.observabilityOutputSessionId = active.sessionId;
      this.observedOutputs.clear();
      this.observedMeasurementSnapshots.clear();
      this.observedConsentEvents.clear();
      this.observedNotebookSha256 = null;
    }
    if (!this.driver.readLiveObservability || !active.stationSnapshotId) return;
    const generation = this.observabilityGeneration;
    const poll = async () => {
      if (generation !== this.observabilityGeneration || this.control?.sessionId !== active.sessionId) return;
      let nextPollDelayMs = this.observabilityPollIntervalMs;
      try {
        const snapshot = await this.withStationRead(() => this.driver.readLiveObservability!(
          active.stationSnapshotId!,
          this.dashboardReadbacks,
        ));
        if (generation !== this.observabilityGeneration || this.control?.sessionId !== active.sessionId) return;
        this.validateObservabilitySnapshot(snapshot);
        const recoveredFromFailure = this.observabilityFailureReported;
        if (snapshot.stationHealth) {
          const previousSignature = stationHealthOperationalSignature(this.lastControlHealth);
          this.lastControlHealth = structuredClone(snapshot.stationHealth);
          if (
            recoveredFromFailure
            || previousSignature !== stationHealthOperationalSignature(snapshot.stationHealth)
          ) {
            this.emit("station.health", snapshot.stationHealth, active.experimentId, active.sessionId);
          }
        }
        this.emit("instrument.readings", {
          checkedAt: snapshot.checkedAt,
          readings: snapshot.readings,
        }, active.experimentId, active.sessionId);
        const currentMeasurementSnapshotKeys = new Set<string>();
        for (const measurement of snapshot.measurements) {
          const progressPayload = {
            measurementId: measurement.measurementId,
            completed: measurement.completed,
            total: measurement.total,
            ...(measurement.unit === undefined ? {} : { unit: measurement.unit }),
            status: measurement.status,
          };
          const progressKey = `progress\0${measurement.measurementId}`;
          const progressSignature = JSON.stringify(progressPayload);
          currentMeasurementSnapshotKeys.add(progressKey);
          if (this.observedMeasurementSnapshots.get(progressKey) !== progressSignature) {
            this.observedMeasurementSnapshots.set(progressKey, progressSignature);
            this.emit("measurement.progress", progressPayload, active.experimentId, active.sessionId);
          }
          for (const [channel, points] of Object.entries(measurement.series ?? {})) {
            const seriesPayload = {
              measurementId: measurement.measurementId,
              channel,
              points,
              append: false,
            };
            const seriesKey = `series\0${measurement.measurementId}\0${channel}`;
            const seriesSignature = JSON.stringify(seriesPayload);
            currentMeasurementSnapshotKeys.add(seriesKey);
            if (this.observedMeasurementSnapshots.get(seriesKey) !== seriesSignature) {
              this.observedMeasurementSnapshots.set(seriesKey, seriesSignature);
              this.emit("measurement.series", seriesPayload, active.experimentId, active.sessionId);
            }
          }
          if (measurement.map) {
            const mapPayload = {
              measurementId: measurement.measurementId,
              ...measurement.map,
            };
            const mapKey = `map\0${measurement.measurementId}`;
            const mapSignature = JSON.stringify(mapPayload);
            currentMeasurementSnapshotKeys.add(mapKey);
            if (this.observedMeasurementSnapshots.get(mapKey) !== mapSignature) {
              this.observedMeasurementSnapshots.set(mapKey, mapSignature);
              this.emit("measurement.map", mapPayload, active.experimentId, active.sessionId);
            }
          }
        }
        for (const key of this.observedMeasurementSnapshots.keys()) {
          if (!currentMeasurementSnapshotKeys.has(key)) this.observedMeasurementSnapshots.delete(key);
        }
        for (const output of snapshot.outputs ?? []) {
          const signature = JSON.stringify([output.measurementId, output.relativePath, output.sourceKind, output.contentSha256]);
          if (this.observedOutputs.get(output.outputId) === signature) continue;
          this.emit("data.output.created", output, active.experimentId, active.sessionId);
          this.observedOutputs.delete(output.outputId);
          this.observedOutputs.set(output.outputId, signature);
          if (this.observedOutputs.size > 1_024) {
            const oldest = this.observedOutputs.keys().next().value as string | undefined;
            if (oldest) this.observedOutputs.delete(oldest);
          }
        }
        for (const consent of snapshot.consentEvents ?? []) {
          if (this.observedConsentEvents.has(consent.eventId)) continue;
          this.observedConsentEvents.add(consent.eventId);
          if (this.observedConsentEvents.size > 1_024) {
            const oldest = this.observedConsentEvents.values().next().value as string | undefined;
            if (oldest) this.observedConsentEvents.delete(oldest);
          }
          if (consent.phase === "pending") {
            this.emit("approval.pending", {
              approvalId: consent.approvalId,
              summary: `${consent.operation}: ${consent.toolName}`,
              sessionScopedAlwaysAllow: false,
              authority: {
                source: "jupyter-runtime",
                actionId: consent.actionId,
                operation: consent.operation!,
                toolName: consent.toolName!,
                detailsSha256: consent.detailsSha256!,
              },
            }, active.experimentId, active.sessionId);
          } else {
            this.emit("approval.resolved", {
              approvalId: consent.approvalId,
              decision: consent.decision!,
              authority: { source: "jupyter-runtime", actionId: consent.actionId },
            }, active.experimentId, active.sessionId);
          }
        }
        if (snapshot.notebook && snapshot.notebook.contentSha256 !== this.observedNotebookSha256) {
          this.observedNotebookSha256 = snapshot.notebook.contentSha256;
          this.emit("notebook.evidence", snapshot.notebook, active.experimentId, active.sessionId);
        }
        const seriesMeasurementId = snapshot.measurements.find((measurement) => measurement.status === "running")?.measurementId
          ?? snapshot.measurements[0]?.measurementId
          ?? "station-readbacks";
        const x = Date.parse(snapshot.checkedAt);
        for (const reading of snapshot.readings) {
          for (const [channel, value] of Object.entries(reading.values)) {
            if (typeof value !== "number" || !Number.isFinite(value)) continue;
            this.emit("measurement.series", {
              measurementId: seriesMeasurementId,
              channel: `${reading.instrumentId}.${channel}`,
              points: [{ x, y: value }],
              append: true,
            }, active.experimentId, active.sessionId);
          }
        }
        if (recoveredFromFailure && snapshot.stationHealth) {
          this.runtime.instrMcp = "connected";
          this.emit("runtime.recovered", {
            component: "live-observability",
            stationHealth: snapshot.stationHealth,
            sessionId: active.sessionId,
          }, active.experimentId, active.sessionId);
        }
        this.observabilityConsecutiveFailures = 0;
        this.observabilityFailureReported = false;
      } catch (error) {
        this.observabilityConsecutiveFailures += 1;
        if (
          this.observabilityConsecutiveFailures >= 3
          && !this.observabilityFailureReported
          && generation === this.observabilityGeneration
        ) {
          this.observabilityFailureReported = true;
          try {
            this.emitRuntimeFailure("live-observability", error, true, active.sessionId);
          } catch {
            // The Project may have been removed or closed while an in-flight
            // poll was settling. The generation fence above still terminates it.
          }
        }
        if (this.observabilityConsecutiveFailures >= 6) {
          nextPollDelayMs = Math.min(
            30_000,
            this.observabilityPollIntervalMs * (2 ** Math.min(this.observabilityConsecutiveFailures - 5, 5)),
          );
        }
      }
      if (generation === this.observabilityGeneration && this.control?.sessionId === active.sessionId) {
        this.observabilityTimer = setTimeout(() => void poll(), nextPollDelayMs);
        this.observabilityTimer.unref?.();
      }
    };
    this.observabilityTimer = setTimeout(() => void poll(), 0);
    this.observabilityTimer.unref?.();
  }

  configureDashboardReadbacks(
    experimentId: string,
    readbacks: Array<{ instrument: string; parameter: string }>,
  ): { accepted: number; active: boolean } {
    if (!Array.isArray(readbacks) || readbacks.length > 64) {
      throw new Error("Dashboard live readbacks must contain at most 64 parameters.");
    }
    const seen = new Set<string>();
    const normalized = readbacks.map((readback) => {
      if (
        !readback || typeof readback !== "object"
        || typeof readback.instrument !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(readback.instrument)
        || typeof readback.parameter !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,499}$/.test(readback.parameter)
      ) throw new Error("Dashboard live readback contains an invalid Station parameter reference.");
      const key = `${readback.instrument}\0${readback.parameter}`;
      if (seen.has(key)) throw new Error("Dashboard live readback contains a duplicate parameter.");
      seen.add(key);
      return { instrument: readback.instrument, parameter: readback.parameter };
    });
    if (!this.control || this.control.experimentId !== experimentId) {
      return { accepted: 0, active: false };
    }
    this.dashboardReadbacks = normalized;
    return { accepted: normalized.length, active: true };
  }

  private stopObservability(): void {
    this.observabilityGeneration += 1;
    this.observabilityFailureReported = false;
    this.observabilityConsecutiveFailures = 0;
    if (this.observabilityTimer) clearTimeout(this.observabilityTimer);
    this.observabilityTimer = null;
  }

  private async withStationRead<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.stationReadQueue;
    let release!: () => void;
    this.stationReadQueue = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private validateObservabilitySnapshot(snapshot: DesktopLiveObservabilitySnapshot): void {
    if (!snapshot || !Number.isFinite(Date.parse(snapshot.checkedAt))) {
      throw new Error("Live observability returned an invalid timestamp.");
    }
    if (!Array.isArray(snapshot.readings) || snapshot.readings.length > 512) {
      throw new Error("Live observability returned an invalid instrument collection.");
    }
    if (
      snapshot.stationHealth && (
        snapshot.stationHealth.checkedAt !== snapshot.checkedAt ||
        snapshot.stationHealth.endpointStatus !== "reachable" ||
        !Array.isArray(snapshot.stationHealth.instruments) ||
        snapshot.stationHealth.instruments.length > 512 ||
        !Array.isArray(snapshot.stationHealth.failures)
      )
    ) {
      throw new Error("Live observability returned malformed Station health metadata.");
    }
    let valueCount = 0;
    for (const reading of snapshot.readings) {
      if (!reading || typeof reading.instrumentId !== "string" || !reading.instrumentId.trim() || reading.instrumentId.length > 200) {
        throw new Error("Live observability returned an invalid instrument identity.");
      }
      const entries = Object.entries(reading.values ?? {});
      valueCount += entries.length;
      if (entries.length > 512 || entries.some(([name, value]) => (
        !name || name.length > 200 || value !== null && !["string", "number", "boolean"].includes(typeof value)
        || typeof value === "number" && !Number.isFinite(value)
      ))) {
        throw new Error("Live observability returned invalid instrument values.");
      }
    }
    if (valueCount > 512) throw new Error("Live observability returned too many instrument channels.");
    if (!Array.isArray(snapshot.measurements) || snapshot.measurements.length > 256) {
      throw new Error("Live observability returned an invalid measurement collection.");
    }
    for (const measurement of snapshot.measurements) {
      if (
        !measurement
        || typeof measurement.measurementId !== "string"
        || !measurement.measurementId.trim()
        || measurement.measurementId.length > 200
        || !Number.isFinite(measurement.completed)
        || !Number.isFinite(measurement.total)
        || measurement.total <= 0
        || measurement.completed < 0
        || measurement.completed > measurement.total
        || !["queued", "running", "completed", "failed", "aborted"].includes(measurement.status)
      ) {
        throw new Error("Live observability returned invalid measurement progress.");
      }
      const series = measurement.series ?? {};
      if (!series || typeof series !== "object" || Array.isArray(series) || Object.keys(series).length > 512) {
        throw new Error("Live observability returned invalid measurement series.");
      }
      for (const [channel, points] of Object.entries(series)) {
        if (!channel || channel.length > 200 || !Array.isArray(points) || points.length > 10_000 || points.some((point) => (
          !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)
        ))) throw new Error("Live observability returned invalid measurement series.");
      }
      if (measurement.map && (
        !Number.isInteger(measurement.map.width) ||
        !Number.isInteger(measurement.map.height) ||
        measurement.map.width < 1 || measurement.map.height < 1 ||
        measurement.map.width > 512 || measurement.map.height > 512 ||
        measurement.map.width * measurement.map.height > RUNTIME_MAP_MAX_CELLS ||
        measurement.map.values.length !== measurement.map.width * measurement.map.height ||
        measurement.map.values.some((value) => !Number.isFinite(value))
      )) throw new Error("Live observability returned an invalid measurement map.");
    }
    const measurementIds = new Set(snapshot.measurements.map((measurement) => measurement.measurementId));
    if (!Array.isArray(snapshot.outputs ?? []) || (snapshot.outputs?.length ?? 0) > 256 || snapshot.outputs?.some((output) => (
      !output || typeof output.outputId !== "string" || !output.outputId || output.outputId.length > 200 ||
      typeof output.measurementId !== "string" || !output.measurementId || output.measurementId.length > 200 ||
      typeof output.relativePath !== "string" || !output.relativePath || output.relativePath.length > 1000 ||
      !["measureit", "qdevbot", "instrmcp"].includes(output.sourceKind) ||
      typeof output.contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(output.contentSha256) ||
      !measurementIds.has(output.measurementId)
    ))) throw new Error("Live observability returned an invalid output collection.");
    const consentEventIds = new Set<string>();
    const consentPhasesByApproval = new Map<string, Set<string>>();
    const consentActionByApproval = new Map<string, string>();
    if (!Array.isArray(snapshot.consentEvents ?? []) || (snapshot.consentEvents?.length ?? 0) > 512 || snapshot.consentEvents?.some((event) => {
      if (
        !event || typeof event.eventId !== "string" || !event.eventId || event.eventId.length > 128 ||
        typeof event.approvalId !== "string" || !event.approvalId || event.approvalId.length > 128 ||
        typeof event.actionId !== "string" || !/^[a-f0-9]{64}$/.test(event.actionId) ||
        !["pending", "resolved"].includes(event.phase) ||
        typeof event.occurredAt !== "string" || !Number.isFinite(Date.parse(event.occurredAt)) ||
        consentEventIds.has(event.eventId)
      ) return true;
      consentEventIds.add(event.eventId);
      const phases = consentPhasesByApproval.get(event.approvalId) ?? new Set<string>();
      if (phases.has(event.phase) || (event.phase === "resolved" && !phases.has("pending"))) return true;
      const actionId = consentActionByApproval.get(event.approvalId);
      if (actionId && actionId !== event.actionId) return true;
      consentActionByApproval.set(event.approvalId, event.actionId);
      phases.add(event.phase);
      consentPhasesByApproval.set(event.approvalId, phases);
      return event.phase === "pending"
        ? typeof event.operation !== "string" || !event.operation || event.operation.length > 128 ||
          typeof event.toolName !== "string" || !event.toolName || event.toolName.length > 200 ||
          typeof event.detailsSha256 !== "string" || !/^[a-f0-9]{64}$/.test(event.detailsSha256) ||
          event.decision !== undefined
        : !["denied", "allowed", "always-allowed-session", "expired"].includes(String(event.decision)) ||
          event.operation !== undefined || event.toolName !== undefined || event.detailsSha256 !== undefined;
    })) throw new Error("Live observability returned an invalid consent event collection.");
    const notebook = snapshot.notebook;
    if (notebook && (
      typeof notebook.relativePath !== "string" || !notebook.relativePath || notebook.relativePath.length > 1_000 ||
      notebook.relativePath.startsWith("/") || notebook.relativePath.split("/").includes("..") ||
      typeof notebook.contentSha256 !== "string" || !/^[a-f0-9]{64}$/.test(notebook.contentSha256) ||
      !Number.isInteger(notebook.codeCellCount) || notebook.codeCellCount < 0 || notebook.codeCellCount > 10_000 ||
      !Number.isInteger(notebook.executedCodeCells) || notebook.executedCodeCells < 0 || notebook.executedCodeCells > notebook.codeCellCount ||
      !Number.isInteger(notebook.outputCount) || notebook.outputCount < 0 || notebook.outputCount > 100_000 ||
      !Number.isInteger(notebook.errorOutputCount) || notebook.errorOutputCount < 0 || notebook.errorOutputCount > notebook.outputCount ||
      !Array.isArray(notebook.tutorialRunIds) || notebook.tutorialRunIds.length > 32 ||
      notebook.tutorialRunIds.some((runId) => typeof runId !== "string" || !/^[0-9a-f-]{36}$/.test(runId))
    )) throw new Error("Live observability returned invalid notebook evidence.");
  }

  private emit<E extends DesktopEventType>(
    eventType: E,
    payload: DesktopEventPayloads[E],
    experimentId: string | null = null,
    sessionId: string | null = null,
  ): void {
    const project = this.store.getProject();
    this.emitEvent({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      eventId: randomUUID(),
      requestId: null,
      sessionId,
      projectId: project.projectId,
      experimentId,
      eventType,
      occurredAt: new Date().toISOString(),
      payload,
    } as DesktopEvent);
  }

  private readSafetyState(): PersistedDesktopSafetyState {
    if (!existsSync(this.safetyStatePath)) return { schemaVersion: 1, safetyLock: false };
    try {
      const state = JSON.parse(readFileSync(this.safetyStatePath, "utf8")) as PersistedDesktopSafetyState;
      if (state.schemaVersion !== 1 || typeof state.safetyLock !== "boolean") throw new Error("invalid schema");
      return state;
    } catch (error) {
      return {
        schemaVersion: 1,
        safetyLock: true,
        lastFailure: {
          occurredAt: new Date().toISOString(),
          summary: `Safety state could not be read: ${error instanceof Error ? error.message : String(error)}`,
          failedInstruments: [],
          lastReadings: {},
        },
      };
    }
  }

  private readControlRetirements(): DesktopRetiredControlExperiment[] {
    if (!existsSync(this.controlRetirementsPath)) return [];
    let record: Partial<PersistedControlRetirements>;
    try {
      record = JSON.parse(readFileSync(this.controlRetirementsPath, "utf8")) as Partial<PersistedControlRetirements>;
    } catch (error) {
      throw new Error(`The Project's control-retirement record could not be read; instrument control stays blocked: ${
        error instanceof Error ? error.message : String(error)
      }`);
    }
    if (
      record.schemaVersion !== 1 || !Array.isArray(record.experiments)
      || !record.experiments.every((entry) => (
        entry && typeof entry.experimentId === "string" && entry.reason === "corrected-station-recovery"
        && typeof entry.recoveryStationId === "string" && typeof entry.recoveryStationSnapshotId === "string"
        && typeof entry.retiredAt === "string"
      ))
    ) {
      throw new Error("The Project's control-retirement record is invalid; instrument control stays blocked.");
    }
    return record.experiments;
  }

  private retireExperimentControl(entry: DesktopRetiredControlExperiment): void {
    const experiments = this.readControlRetirements().filter((existing) => existing.experimentId !== entry.experimentId);
    experiments.push(entry);
    writeJsonAtomic(this.controlRetirementsPath, {
      schemaVersion: 1,
      experiments,
    } satisfies PersistedControlRetirements);
  }

  private readSafetyOperationClaim(): DesktopSafetyOperationClaim | null {
    if (!existsSync(this.safetyOperationClaimPath)) return null;
    const before = lstatSync(this.safetyOperationClaimPath);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error("The Project safety-operation claim is not a regular non-symbolic-link file.");
    }
    const descriptor = openNoFollowSync(this.safetyOperationClaimPath, constants.O_RDONLY,);
    let text: string;
    try {
      const opened = fstatSync(descriptor);
      if (opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error("The Project safety-operation claim changed while it was opened.");
      }
      text = readFileSync(descriptor, "utf8");
      const after = fstatSync(descriptor);
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
        throw new Error("The Project safety-operation claim changed while it was read.");
      }
    } finally {
      closeSync(descriptor);
    }
    const claim = JSON.parse(text) as Partial<DesktopSafetyOperationClaim>;
    const keys = Object.keys(claim).sort();
    const expectedKeys = [
      "acquiredAt",
      "kind",
      "operationId",
      "ownerPid",
      "schemaVersion",
      "stationSnapshotId",
      "token",
    ];
    if (
      keys.length !== expectedKeys.length
      || keys.some((key, index) => key !== expectedKeys[index])
      || claim.schemaVersion !== 1
      || typeof claim.token !== "string"
      || !/^[a-f0-9-]{36}$/.test(claim.token)
      || typeof claim.operationId !== "string"
      || !/^[a-f0-9-]{36}$/.test(claim.operationId)
      || (claim.kind !== "safety-finalization" && claim.kind !== "emergency-stop")
      || typeof claim.stationSnapshotId !== "string"
      || claim.stationSnapshotId.length === 0
      || !Number.isSafeInteger(claim.ownerPid)
      || Number(claim.ownerPid) < 1
      || typeof claim.acquiredAt !== "string"
      || !Number.isFinite(Date.parse(claim.acquiredAt))
    ) {
      throw new Error("The Project safety-operation claim is malformed; hardware writes remain locked.");
    }
    return claim as DesktopSafetyOperationClaim;
  }

  private readSafetyRecoveryClaim(): DesktopSafetyRecoveryClaim | null {
    if (!existsSync(this.safetyRecoveryClaimPath)) return null;
    const before = lstatSync(this.safetyRecoveryClaimPath);
    if (!before.isFile() || before.isSymbolicLink()) {
      throw new Error("The Project safety-recovery claim is not a regular non-symbolic-link file.");
    }
    const descriptor = openNoFollowSync(this.safetyRecoveryClaimPath, constants.O_RDONLY,);
    let text: string;
    try {
      const opened = fstatSync(descriptor);
      if (opened.dev !== before.dev || opened.ino !== before.ino) {
        throw new Error("The Project safety-recovery claim changed while it was opened.");
      }
      text = readFileSync(descriptor, "utf8");
      const after = fstatSync(descriptor);
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) {
        throw new Error("The Project safety-recovery claim changed while it was read.");
      }
    } finally {
      closeSync(descriptor);
    }
    const claim = JSON.parse(text) as Partial<DesktopSafetyRecoveryClaim>;
    const keys = Object.keys(claim).sort();
    const expectedKeys = ["acquiredAt", "operationId", "ownerPid", "schemaVersion", "token"];
    if (
      keys.length !== expectedKeys.length
      || keys.some((key, index) => key !== expectedKeys[index])
      || claim.schemaVersion !== 1
      || typeof claim.token !== "string"
      || !/^[a-f0-9-]{36}$/.test(claim.token)
      || typeof claim.operationId !== "string"
      || !/^[a-f0-9-]{36}$/.test(claim.operationId)
      || !Number.isSafeInteger(claim.ownerPid)
      || Number(claim.ownerPid) < 1
      || typeof claim.acquiredAt !== "string"
      || !Number.isFinite(Date.parse(claim.acquiredAt))
    ) throw new Error("The Project safety-recovery claim is malformed; hardware writes remain locked.");
    return claim as DesktopSafetyRecoveryClaim;
  }

  private acquireSafetyRecoveryClaim(operationId: string): void {
    const claim: DesktopSafetyRecoveryClaim = {
      schemaVersion: 1,
      token: randomUUID(),
      operationId,
      ownerPid: process.pid,
      acquiredAt: new Date().toISOString(),
    };
    const candidate = `${this.safetyRecoveryClaimPath}.${process.pid}.${claim.token}.candidate`;
    let descriptor: number | null = null;
    try {
      descriptor = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      const encoded = Buffer.from(`${JSON.stringify(claim)}\n`, "utf8");
      let offset = 0;
      while (offset < encoded.length) offset += writeSync(descriptor, encoded, offset);
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = null;
      linkSync(candidate, this.safetyRecoveryClaimPath);
      unlinkSync(candidate);
      fsyncDirectory(dirname(this.safetyRecoveryClaimPath));
      this.heldSafetyRecoveryClaim = claim;
    } catch (error) {
      if (descriptor !== null) closeSync(descriptor);
      try {
        if (existsSync(candidate)) unlinkSync(candidate);
      } catch {
        // Candidate cleanup cannot authorize deleting the exclusive final claim.
      }
      const code = error && typeof error === "object" ? (error as { code?: string }).code : undefined;
      if (code !== "EEXIST") throw error;
      const existing = this.readSafetyRecoveryClaim();
      if (
        existing
        && !this.isProcessAlive(existing.ownerPid)
        && this.readSafetyRecoveryClaim()?.token === existing.token
      ) {
        unlinkSync(this.safetyRecoveryClaimPath);
        fsyncDirectory(dirname(this.safetyRecoveryClaimPath));
        throw new Error(`Stale safety recovery ${existing.operationId} was cleared; repeat explicit verified recovery.`);
      }
      throw new Error(`Safety recovery ${existing?.operationId ?? "unknown"} is already active for this Project.`);
    }
  }

  private releaseSafetyRecoveryClaim(operationId: string): void {
    const claim = this.readSafetyRecoveryClaim();
    if (!claim) {
      if (this.heldSafetyRecoveryClaim?.operationId === operationId) this.heldSafetyRecoveryClaim = null;
      return;
    }
    if (
      claim.operationId !== operationId
      || claim.ownerPid !== process.pid
      || this.heldSafetyRecoveryClaim?.token !== claim.token
    ) throw new Error(`Safety recovery ${operationId} is not owned by this Desktop supervisor.`);
    const confirmed = this.readSafetyRecoveryClaim();
    if (!confirmed || confirmed.token !== claim.token) {
      throw new Error(`Safety-recovery claim ${operationId} changed before release.`);
    }
    unlinkSync(this.safetyRecoveryClaimPath);
    fsyncDirectory(dirname(this.safetyRecoveryClaimPath));
    this.heldSafetyRecoveryClaim = null;
  }

  private acquireSafetyOperationClaim(
    operationId: string,
    kind: "safety-finalization" | "emergency-stop",
    stationSnapshotId: string,
  ): DesktopSafetyOperationClaim {
    mkdirSync(dirname(this.safetyOperationClaimPath), { recursive: true, mode: 0o700 });
    const claim: DesktopSafetyOperationClaim = {
      schemaVersion: 1,
      token: randomUUID(),
      operationId,
      kind,
      stationSnapshotId,
      ownerPid: process.pid,
      acquiredAt: new Date().toISOString(),
    };
    const candidate = `${this.safetyOperationClaimPath}.${process.pid}.${claim.token}.candidate`;
    let descriptor: number | null = null;
    try {
      descriptor = openSync(
        candidate,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
        0o600,
      );
      const encoded = Buffer.from(`${JSON.stringify(claim)}\n`, "utf8");
      let offset = 0;
      while (offset < encoded.length) offset += writeSync(descriptor, encoded, offset);
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = null;
      linkSync(candidate, this.safetyOperationClaimPath);
      unlinkSync(candidate);
      fsyncDirectory(dirname(this.safetyOperationClaimPath));
      this.heldSafetyOperationClaim = claim;
      return claim;
    } catch (error) {
      if (descriptor !== null) closeSync(descriptor);
      try {
        if (existsSync(candidate)) unlinkSync(candidate);
      } catch {
        // Candidate cleanup cannot authorize deleting the exclusive final claim.
      }
      const code = error && typeof error === "object" ? (error as { code?: string }).code : undefined;
      if (code === "EEXIST") {
        const existing = this.readSafetyOperationClaim();
        throw new Error(
          `Safety operation ${existing?.operationId ?? "unknown"} already owns the Project claim; it must be acknowledged without replay.`,
          { cause: error },
        );
      }
      throw error;
    }
  }

  private releaseSafetyOperationClaim(operationId: string, allowStaleOwner = false): void {
    const claim = this.readSafetyOperationClaim();
    if (!claim) {
      if (this.heldSafetyOperationClaim?.operationId === operationId) this.heldSafetyOperationClaim = null;
      return;
    }
    if (claim.operationId !== operationId) {
      throw new Error(`Safety-operation claim ${claim.operationId} does not match ${operationId}.`);
    }
    if (allowStaleOwner) {
      if (this.isProcessAlive(claim.ownerPid)) {
        throw new Error(`Safety operation ${operationId} is still owned by a live Desktop process.`);
      }
    } else if (
      claim.ownerPid !== process.pid
      || this.heldSafetyOperationClaim?.operationId !== operationId
      || this.heldSafetyOperationClaim.token !== claim.token
    ) {
      throw new Error(`Safety operation ${operationId} is not owned by this Desktop supervisor.`);
    }
    const confirmed = this.readSafetyOperationClaim();
    if (!confirmed || confirmed.token !== claim.token || confirmed.operationId !== operationId) {
      throw new Error(`Safety-operation claim ${operationId} changed before release.`);
    }
    unlinkSync(this.safetyOperationClaimPath);
    fsyncDirectory(dirname(this.safetyOperationClaimPath));
    if (this.heldSafetyOperationClaim?.token === claim.token) this.heldSafetyOperationClaim = null;
  }

  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code = error && typeof error === "object" ? (error as { code?: string }).code : undefined;
      return code !== "ESRCH";
    }
  }

  private beginSafetyOperation(
    kind: "safety-finalization" | "emergency-stop",
    experimentId: string,
    stationSnapshotId: string,
  ): string {
    const operationId = randomUUID();
    this.acquireSafetyOperationClaim(operationId, kind, stationSnapshotId);
    const state: PersistedDesktopSafetyState = {
      schemaVersion: 1,
      safetyLock: this.runtime.safetyLock,
      pendingOperation: { operationId, kind, experimentId, stationSnapshotId, startedAt: new Date().toISOString() },
    };
    writeJsonAtomic(this.safetyStatePath, state);
    this.operationLedger.append({
      operationId,
      kind,
      phase: "before-send",
      details: { stationSnapshotId },
    });
    return operationId;
  }

  private markSafetyOperationSent(operationId: string, kind: DesktopOperationKind): void {
    this.operationLedger.append({ operationId, kind, phase: "sent" });
  }

  private completeSafetyOperation(
    operationId: string,
    kind: DesktopOperationKind,
    result: DesktopSafetyExecutionEvidence,
  ): void {
    const details = this.safetyEvidenceDetails(result);
    this.operationLedger.append({ operationId, kind, phase: "result-received", details });
    this.operationLedger.append({ operationId, kind, phase: "committed" });
    this.runtime.safetyLock = false;
    writeJsonAtomic(this.safetyStatePath, { schemaVersion: 1, safetyLock: false } satisfies PersistedDesktopSafetyState);
  }

  private completeEmergencyOperation(operationId: string, result: DesktopSafetyExecutionEvidence): void {
    const summary = "Emergency Stop completed; explicit verified recovery is required before hardware writes can resume.";
    const details = this.safetyEvidenceDetails(result);
    this.operationLedger.append({ operationId, kind: "emergency-stop", phase: "result-received", details });
    this.operationLedger.append({ operationId, kind: "emergency-stop", phase: "committed" });
    this.runtime.safetyLock = true;
    const active = this.control;
    writeJsonAtomic(this.safetyStatePath, {
      schemaVersion: 1,
      safetyLock: true,
      lastFailure: {
        occurredAt: new Date().toISOString(),
        summary,
        ...(active?.experimentId ? { experimentId: active.experimentId } : {}),
        operationId,
        kind: "emergency-stop",
        failedInstruments: [],
        lastReadings: result.finalReadbacks,
        ...(result.safetyRuleId ? { safetyRuleId: result.safetyRuleId } : {}),
        ...(result.finalReadbackEvidence ? { finalReadbackEvidence: structuredClone(result.finalReadbackEvidence) } : {}),
        ...(result.stepResults ? { stepResults: structuredClone(result.stepResults) } : {}),
      },
    } satisfies PersistedDesktopSafetyState);
    this.emit(
      "safety.locked",
      { operationId, failedInstruments: [], lastReadings: result.finalReadbacks, summary },
      active?.experimentId ?? null,
      active?.sessionId ?? null,
    );
    this.emit("notification", {
      severity: "warning",
      title: "Emergency Stop completed",
      body: "Hardware writes remain blocked until Station state is explicitly verified.",
    }, active?.experimentId ?? null, active?.sessionId ?? null);
  }

  private async failSafetyOperation(
    operationId: string,
    kind: "safety-finalization" | "emergency-stop",
    stationSnapshotId: string,
    error: unknown,
    verifyAfterFailure = true,
  ): Promise<void> {
    const summary = error instanceof Error ? error.message : String(error);
    const evidence = this.safetyEvidenceFromError(error);
    let failedInstruments: string[] = [];
    let lastReadings: Record<string, unknown> = {};
    let verification: NonNullable<NonNullable<DesktopSafetyState["lastFailure"]>["verification"]> | undefined;
    let verificationTimer: ReturnType<typeof setTimeout> | undefined;
    if (verifyAfterFailure) {
      try {
        const observed = await Promise.race([
          this.driver.verifySafetyState(stationSnapshotId).then((value) => ({ kind: "completed" as const, value })),
          new Promise<{ kind: "timed-out" }>((resolveTimeout) => {
            verificationTimer = setTimeout(() => resolveTimeout({ kind: "timed-out" }), SAFETY_VERIFICATION_TIMEOUT_MS);
          }),
        ]);
        if (observed.kind === "timed-out") {
          verification = {
            status: "timed-out",
            timeoutMs: SAFETY_VERIFICATION_TIMEOUT_MS,
            detail: `Safety verify timed out after ${SAFETY_VERIFICATION_TIMEOUT_MS}ms.`,
          };
        } else {
          failedInstruments = observed.value.failedInstruments;
          lastReadings = observed.value.readbacks;
        }
      } catch (verificationError) {
        verification = {
          status: "failed",
          timeoutMs: SAFETY_VERIFICATION_TIMEOUT_MS,
          detail: verificationError instanceof Error ? verificationError.message : String(verificationError),
        };
      } finally {
        if (verificationTimer) clearTimeout(verificationTimer);
      }
    }
    const evidenceDetails = this.safetyEvidenceDetails({ finalReadbacks: evidence.finalReadbacks ?? {}, ...evidence });
    if (!evidence.finalReadbacks || Object.keys(evidence.finalReadbacks).length === 0) delete evidenceDetails.finalReadbacks;
    const details = {
      summary,
      ...evidenceDetails,
      ...(verification ? { verification } : {}),
    };
    this.operationLedger.append({ operationId, kind, phase: "failed", details });
    this.runtime.safetyLock = true;
    const active = this.control;
    writeJsonAtomic(this.safetyStatePath, {
      schemaVersion: 1,
      safetyLock: true,
      lastFailure: {
        occurredAt: new Date().toISOString(),
        summary,
        ...(active?.experimentId ? { experimentId: active.experimentId } : {}),
        operationId,
        kind,
        failedInstruments,
        lastReadings: Object.keys(evidence.finalReadbacks ?? {}).length > 0 ? evidence.finalReadbacks! : lastReadings,
        ...(evidence.safetyRuleId ? { safetyRuleId: evidence.safetyRuleId } : {}),
        ...(evidence.finalReadbackEvidence ? { finalReadbackEvidence: structuredClone(evidence.finalReadbackEvidence) } : {}),
        ...(evidence.stepResults ? { stepResults: structuredClone(evidence.stepResults) } : {}),
        ...(verification ? { verification } : {}),
      },
    } satisfies PersistedDesktopSafetyState);
    this.emit(
      "safety.locked",
      { operationId, failedInstruments, lastReadings, summary },
      active?.experimentId ?? null,
      active?.sessionId ?? null,
    );
    this.emit("notification", {
      severity: "error",
      title: "Station safety state is unknown",
      body: failedInstruments.length > 0
        ? `Hardware writes are blocked. Verify: ${failedInstruments.join(", ")}.`
        : "Hardware writes are blocked until Station state is explicitly verified.",
    }, active?.experimentId ?? null, active?.sessionId ?? null);
  }

  private combineSafetyErrors(
    primary: unknown,
    secondary: unknown,
    successfulResult: DesktopSafetyExecutionEvidence,
  ): unknown {
    if (primary === undefined || primary === null) return secondary;
    const primarySummary = primary instanceof Error ? primary.message : String(primary);
    if (secondary === undefined || secondary === null) {
      const combined = new Error(primarySummary) as Error & DesktopSafetyExecutionEvidence;
      combined.operationId = successfulResult.operationId;
      combined.safe = successfulResult.safe;
      combined.safetyRuleId = successfulResult.safetyRuleId;
      combined.finalReadbacks = successfulResult.finalReadbacks;
      combined.finalReadbackEvidence = successfulResult.finalReadbackEvidence;
      combined.stepResults = [
        {
          phase: "graceful-stop",
          stepId: "measureit-cleanup",
          status: "failed",
          detail: primarySummary,
        },
        ...(successfulResult.stepResults ?? []),
      ];
      return combined;
    }
    const secondarySummary = secondary instanceof Error ? secondary.message : String(secondary);
    const primarySteps = primary && typeof primary === "object" && Array.isArray(
      (primary as { stepResults?: unknown }).stepResults,
    ) ? (primary as { stepResults: NonNullable<DesktopSafetyState["lastFailure"]>["stepResults"] }).stepResults : [];
    const secondarySteps = secondary && typeof secondary === "object" && Array.isArray(
      (secondary as { stepResults?: unknown }).stepResults,
    ) ? (secondary as { stepResults: NonNullable<DesktopSafetyState["lastFailure"]>["stepResults"] }).stepResults : [];
    const combined = new Error(
      `Graceful Stop failed: ${primarySummary}; Station safety finalization also failed: ${secondarySummary}`,
    ) as Error & { stepResults?: NonNullable<DesktopSafetyState["lastFailure"]>["stepResults"] };
    const stepResults = [...(primarySteps ?? []), ...(secondarySteps ?? [])];
    if (stepResults.length > 0) combined.stepResults = structuredClone(stepResults);
    return combined;
  }

  private safetyEvidenceFromError(error: unknown): Partial<DesktopSafetyExecutionEvidence> {
    if (!error || typeof error !== "object") return {};
    const candidate = error as Partial<DesktopSafetyExecutionEvidence>;
    return {
      ...(candidate.safe === undefined ? {} : { safe: candidate.safe }),
      ...(typeof candidate.safetyRuleId === "string" ? { safetyRuleId: candidate.safetyRuleId } : {}),
      ...(candidate.finalReadbacks && typeof candidate.finalReadbacks === "object"
        ? { finalReadbacks: structuredClone(candidate.finalReadbacks) }
        : {}),
      ...(Array.isArray(candidate.finalReadbackEvidence)
        ? { finalReadbackEvidence: structuredClone(candidate.finalReadbackEvidence) }
        : {}),
      ...(Array.isArray(candidate.stepResults) ? { stepResults: structuredClone(candidate.stepResults) } : {}),
    };
  }

  private safetyEvidenceDetails(result: DesktopSafetyExecutionEvidence): Record<string, unknown> {
    return {
      ...(result.safe === undefined ? {} : { safe: result.safe }),
      ...(result.safetyRuleId ? { safetyRuleId: result.safetyRuleId } : {}),
      finalReadbacks: structuredClone(result.finalReadbacks),
      ...(result.finalReadbackEvidence ? { finalReadbackEvidence: structuredClone(result.finalReadbackEvidence) } : {}),
      ...(result.stepResults ? { stepResults: structuredClone(result.stepResults) } : {}),
    };
  }

  private async runBoundedEmergencyCleanup(
    component: "control-agent-cleanup" | "control-kernel-stop",
    action: () => Promise<void>,
    sessionId: string,
    operationId: string,
  ): Promise<NonNullable<NonNullable<DesktopSafetyState["lastFailure"]>["stepResults"]>[number]> {
    let operation: Promise<void>;
    try {
      operation = action();
    } catch (error) {
      this.emitRuntimeFailure(component, error, true, sessionId, {
        operationId,
        timeoutMs: EMERGENCY_RUNTIME_CLEANUP_TIMEOUT_MS,
        detail: error instanceof Error ? error.message : String(error),
      });
      return {
        phase: "cleanup",
        stepId: component,
        status: "failed",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ kind: "timeout" }>((resolveTimeout) => {
      timer = setTimeout(() => resolveTimeout({ kind: "timeout" }), EMERGENCY_RUNTIME_CLEANUP_TIMEOUT_MS);
    });
    const result = await Promise.race([
      operation.then(
        () => ({ kind: "completed" as const }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      ),
      timeout,
    ]);
    if (timer) clearTimeout(timer);
    if (result.kind === "completed") {
      return {
        phase: "cleanup",
        stepId: component,
        status: "completed",
        detail: component === "control-agent-cleanup"
          ? "Control Agent cleanup completed."
          : "Control kernel cleanup completed.",
      };
    }
    const error = result.kind === "timeout"
      ? new Error(`${component} timed out after ${EMERGENCY_RUNTIME_CLEANUP_TIMEOUT_MS}ms.`)
      : result.error;
    this.emitRuntimeFailure(component, error, true, sessionId, {
      operationId,
      timeoutMs: EMERGENCY_RUNTIME_CLEANUP_TIMEOUT_MS,
      detail: error instanceof Error ? error.message : String(error),
    });
    return {
      phase: "cleanup",
      stepId: component,
      status: result.kind === "timeout" ? "timed-out" : "failed",
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  private emitRuntimeFailure(
    component: string,
    error: unknown,
    recoverable: boolean,
    affectedSessionId?: string,
    evidence?: { operationId?: string; timeoutMs?: number; detail?: string },
  ): void {
    const active = affectedSessionId ? this.kernels.get(affectedSessionId) : this.control;
    this.emit("runtime.failed", {
      component,
      summary: error instanceof Error ? error.message : String(error),
      recoverable,
      affectedSessionId,
      ...evidence,
    }, active?.experimentId ?? null, active?.sessionId ?? affectedSessionId ?? null);
  }
}
