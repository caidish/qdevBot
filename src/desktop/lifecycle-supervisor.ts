import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  DesktopRuntimeStatus,
  DesktopSafetyState,
  DesktopSessionSummary,
  DesktopStationHealth,
} from "./contract.js";
import { DESKTOP_SCHEMA_VERSION } from "./contract.js";
import type { DesktopProjectStore } from "./project-store.js";
import { DesktopOperationLedger, type DesktopOperationKind } from "./operation-ledger.js";
import { RUNTIME_MAP_MAX_CELLS } from "./runtime-observability-bridge.js";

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
  stopKernel(kernelId: string): Promise<void>;
  bindInstrMcp(kernelId: string, stationSnapshotId: string): Promise<DesktopMcpEndpoint | void>;
  waitForControlFrontend(kernelId: string, stationSnapshotId: string): Promise<void>;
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
  ): Promise<{ finalReadbacks: Record<string, unknown> }>;
  requestEmergencyStop(
    stationSnapshotId: string,
    options: { operationId: string; reason?: string },
  ): Promise<{ finalReadbacks: Record<string, unknown> }>;
  verifySafetyState(stationSnapshotId: string): Promise<{
    safe: boolean;
    failedInstruments: string[];
    readbacks: Record<string, unknown>;
  }>;
  readLiveObservability?(stationSnapshotId: string): Promise<DesktopLiveObservabilitySnapshot>;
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
    decision?: "denied" | "allowed" | "always-allowed-session";
    occurredAt: string;
  }>;
  notebook?: {
    relativePath: string;
    contentSha256: string;
    codeCellCount: number;
    executedCodeCells: number;
    outputCount: number;
    tutorialRunIds: string[];
  };
}

export type DesktopLifecycleEventSink = (event: DesktopEvent) => void;

interface ActiveKernel {
  kernelId: string;
  sessionId: string;
  experimentId: string;
  mode: DesktopKernelMode;
  stationSnapshotId?: string;
  identityQueryConsentScope?: DesktopIdentityQueryConsentScope;
  identityQueryConsentReceipt?: DesktopIdentityQueryConsentReceipt;
}

export interface StartExperimentInput {
  experimentId: string;
  kernelMode: DesktopKernelMode;
  model: string;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  profile?: DesktopAgentProfile;
  confirmConcurrentAnalysis?: boolean;
  confirmIdentityQueries?: boolean;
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

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporary, path);
}

export class DesktopLifecycleSupervisor {
  private runtime: DesktopRuntimeStatus;
  private readonly kernels = new Map<string, ActiveKernel>();
  private control: ActiveKernel | null = null;
  private readonly safetyStatePath: string;
  private readonly operationLedger: DesktopOperationLedger;
  private observabilityTimer: ReturnType<typeof setTimeout> | null = null;
  private observabilityGeneration = 0;
  private observabilityFailureReported = false;
  private lastControlHealth: DesktopStationHealth | null = null;
  private observabilityOutputSessionId: string | null = null;
  private readonly observedOutputs = new Map<string, string>();
  private readonly observedConsentEvents = new Set<string>();
  private observedNotebookSha256: string | null = null;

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
    this.operationLedger = new DesktopOperationLedger(join(store.projectPath, ".qdevbot", "operations.jsonl"));
    const persisted = this.readSafetyState();
    if (persisted.pendingOperation) {
      persisted.safetyLock = true;
      persisted.lastFailure = {
        occurredAt: new Date().toISOString(),
        summary: `Desktop restarted before ${persisted.pendingOperation.kind} ${persisted.pendingOperation.operationId} was acknowledged.`,
        operationId: persisted.pendingOperation.operationId,
        kind: persisted.pendingOperation.kind,
        failedInstruments: [],
        lastReadings: {},
      };
      writeJsonAtomic(this.safetyStatePath, persisted);
    }
    this.runtime = initialRuntime(persisted.safetyLock);
  }

  getStatus(): DesktopRuntimeStatus {
    return structuredClone(this.runtime);
  }

  getSafetyState(): DesktopSafetyState {
    const { schemaVersion: _schemaVersion, ...state } = this.readSafetyState();
    return structuredClone(state);
  }

  getControlSession(): { experimentId: string; sessionId: string } | null {
    if (!this.control) return null;
    return {
      experimentId: this.control.experimentId,
      sessionId: this.control.sessionId,
    };
  }

  async resolveSafetyLock(
    experimentId: string,
    confirmVerifiedRecovery: boolean,
  ): Promise<{ safety: DesktopSafetyState; verificationReadbacks: Record<string, unknown> }> {
    if (!confirmVerifiedRecovery) throw new Error("Explicit confirmation is required to resolve a safety-state-unknown lock.");
    if (!this.runtime.safetyLock) throw new Error("The Project does not have a safety-state-unknown lock.");
    if (this.control) throw new Error("Stop the active control Experiment before resolving its safety lock.");
    const experiment = this.store.getProject().experiments.find((candidate) => candidate.experimentId === experimentId);
    if (!experiment?.stationSnapshotId) throw new Error("The Experiment has no frozen Station snapshot to verify.");
    const verification = await this.driver.verifySafetyState(experiment.stationSnapshotId);
    if (!verification.safe || verification.failedInstruments.length > 0) {
      const current = this.readSafetyState();
      current.safetyLock = true;
      current.lastFailure = {
        occurredAt: new Date().toISOString(),
        summary: "Station safety verification did not match the provider's reviewed safe state.",
        operationId: current.lastFailure?.operationId,
        kind: current.lastFailure?.kind,
        failedInstruments: verification.failedInstruments,
        lastReadings: verification.readbacks,
      };
      writeJsonAtomic(this.safetyStatePath, current);
      throw new Error(`Station remains unsafe: ${verification.failedInstruments.join(", ") || "safe-state verification failed"}.`);
    }
    const previous = this.readSafetyState();
    if (previous.lastFailure?.operationId && previous.lastFailure.kind) {
      this.operationLedger.append({
        operationId: previous.lastFailure.operationId,
        kind: previous.lastFailure.kind,
        phase: "reconciled",
        details: { verificationReadbacks: verification.readbacks },
      });
    }
    this.runtime.safetyLock = false;
    writeJsonAtomic(this.safetyStatePath, { schemaVersion: 1, safetyLock: false } satisfies PersistedDesktopSafetyState);
    this.emit("safety.resolved", { experimentId, verificationReadbacks: verification.readbacks }, experimentId);
    return { safety: this.getSafetyState(), verificationReadbacks: verification.readbacks };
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
    if (input.kernelMode === "control" && this.control) {
      throw new Error(`Experiment ${this.control.experimentId} already controls instruments; stop it first.`);
    }
    if (input.kernelMode === "analysis" && this.control && !input.confirmConcurrentAnalysis) {
      throw new Error("Confirmation is required before starting analysis while another Experiment controls instruments.");
    }

    let stationHealth: DesktopStationHealth | undefined;
    let mcpEndpoint: DesktopMcpEndpoint | undefined;
    if (input.kernelMode === "control") {
      if (this.runtime.safetyLock) throw new Error("Hardware writes are blocked by the safety-state-unknown lock.");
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
    this.runtime.kernel = "starting";
    let kernel: { kernelId: string };
    try {
      kernel = await this.driver.startKernel(
        this.store.projectPath,
        input.experimentId,
        input.kernelMode,
        stationSnapshotId,
        sessionScope,
      );
    } catch (error) {
      this.store.updateSession(session.sessionId, {
        status: "failed",
        endedAt: new Date().toISOString(),
      });
      this.runtime.kernel = "failed";
      throw error;
    }
    const active: ActiveKernel = {
      kernelId: kernel.kernelId,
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
        await this.driver.waitForControlFrontend(kernel.kernelId, experiment.stationSnapshotId!);
        this.runtime.controlFrontend = { ...controlFrontend, phase: "attested" };
        this.emit("experiment.control.frontend.attested", {
          experimentId: input.experimentId,
          sessionId: session.sessionId,
          controlKernelId: kernel.kernelId,
        }, input.experimentId, session.sessionId);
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
          throw new Error("Station health check failed; hardware execution remains blocked.");
        }
        this.runtime.instrMcp = "connected";
        this.runtime.controlExperimentId = input.experimentId;
        this.runtime.controlSessionId = session.sessionId;
        this.control = active;
        this.emitHealthReadings(stationHealth, active);
        this.startObservability(active);
        this.emit("experiment.control.ready", {
          experimentId: input.experimentId,
          sessionId: session.sessionId,
          controlKernelId: kernel.kernelId,
          instrMcpEndpoint: endpoint ?? { url: "managed://instrmcp", transport: "stdio", local: true },
          stationSnapshotId: experiment.stationSnapshotId!,
        }, input.experimentId, session.sessionId);
      } catch (error) {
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
        await this.driver.stopKernel(kernel.kernelId).catch(() => {});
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
    } else {
      this.emit("experiment.analysis.ready", {
        experimentId: input.experimentId,
        sessionId: session.sessionId,
        analysisKernelId: kernel.kernelId,
        instrumentControl: false,
      }, input.experimentId, session.sessionId);
    }
    this.runtime.kernel = "ready";
    this.runtime.agent = "ready";
    const updated = this.store.updateSession(session.sessionId, { status: "running" });
    return { session: updated, runtime: this.getStatus(), stationHealth, mcpEndpoint };
  }

  async stopExperiment(
    experimentId: string,
    source: "user" | "switch" | "project-close" | "exit" = "user",
    preserveDeclaredState = false,
  ): Promise<{ session: DesktopSessionSummary; runtime: DesktopRuntimeStatus; finalReadbacks: Record<string, unknown> }> {
    if (!this.control || this.control.experimentId !== experimentId) {
      throw new Error(`Experiment ${experimentId} is not the active control Experiment.`);
    }
    const active = this.control;
    this.stopObservability();
    let taskStatus = "unknown";
    let finalReadbacks: Record<string, unknown> = {};
    let safetyFinalization: "completed" | "failed" = "completed";
    try {
      taskStatus = (await this.driver.requestGracefulStop(experimentId)).taskStatus;
    } catch (error) {
      taskStatus = `graceful stop failed: ${error instanceof Error ? error.message : String(error)}`;
      this.emitRuntimeFailure("agent-stop", error, true, active.sessionId);
    }
    const operationId = this.beginSafetyOperation("safety-finalization", active.stationSnapshotId!);
    try {
      this.markSafetyOperationSent(operationId, "safety-finalization");
      finalReadbacks = (await this.driver.runSafetyFinalization(active.stationSnapshotId!, {
        preserveDeclaredState,
        operationId,
      })).finalReadbacks;
      this.completeSafetyOperation(operationId, "safety-finalization", finalReadbacks);
    } catch (error) {
      safetyFinalization = "failed";
      await this.failSafetyOperation(operationId, "safety-finalization", active.stationSnapshotId!, error);
      this.emitRuntimeFailure("safety-finalization", error, false, active.sessionId);
    } finally {
      try {
        await this.driver.stopKernel(active.kernelId);
      } catch (error) {
        this.emitRuntimeFailure("control-kernel-stop", error, true, active.sessionId);
      }
      this.kernels.delete(active.sessionId);
      this.control = null;
      this.lastControlHealth = null;
      delete this.runtime.controlExperimentId;
      delete this.runtime.controlSessionId;
      delete this.runtime.controlFrontend;
      this.runtime.kernel = this.kernels.size > 0 ? "ready" : "stopped";
      this.runtime.instrMcp = "disconnected";
      this.runtime.agent = this.kernels.size > 0 ? "ready" : "stopped";
    }
    const session = this.store.updateSession(active.sessionId, {
      status: safetyFinalization === "completed" ? "stopped" : "failed",
      endedAt: new Date().toISOString(),
    });
    this.emit("experiment.stopped", {
      source,
      taskStatus,
      safetyFinalization,
      finalReadbacks,
    }, experimentId, active.sessionId);
    return { session, runtime: this.getStatus(), finalReadbacks };
  }

  async emergencyStop(experimentId: string, reason?: string): Promise<{
    session: DesktopSessionSummary;
    runtime: DesktopRuntimeStatus;
    finalReadbacks: Record<string, unknown>;
  }> {
    if (!this.control || this.control.experimentId !== experimentId) {
      throw new Error(`Experiment ${experimentId} is not the active control Experiment.`);
    }
    const active = this.control;
    this.stopObservability();
    // Fence new writes before dispatching the out-of-band provider. The
    // control kernel owns the live InstrMCP connection, so tearing it down
    // first prevents a concurrent/late Agent action from racing the E-stop.
    this.runtime.safetyLock = true;
    const operationId = this.beginSafetyOperation("emergency-stop", active.stationSnapshotId!);
    let finalReadbacks: Record<string, unknown> = {};
    let emergencyError: unknown;
    try {
      await this.driver.stopKernel(active.kernelId);
    } catch (error) {
      this.emitRuntimeFailure("control-kernel-stop", error, true, active.sessionId);
    }
    try {
      this.markSafetyOperationSent(operationId, "emergency-stop");
      const result = await this.driver.requestEmergencyStop(active.stationSnapshotId!, { operationId, reason });
      finalReadbacks = result.finalReadbacks;
      this.completeSafetyOperation(operationId, "emergency-stop", finalReadbacks);
    } catch (error) {
      await this.failSafetyOperation(operationId, "emergency-stop", active.stationSnapshotId!, error);
      this.emitRuntimeFailure("emergency-stop", error, false, active.sessionId);
      finalReadbacks = this.getSafetyState().lastFailure?.lastReadings ?? {};
      emergencyError = error;
    }
    this.control = null;
    this.lastControlHealth = null;
    this.kernels.delete(active.sessionId);
    delete this.runtime.controlExperimentId;
    delete this.runtime.controlSessionId;
    delete this.runtime.controlFrontend;
    this.runtime.kernel = this.kernels.size > 0 ? "ready" : "stopped";
    this.runtime.instrMcp = "disconnected";
    this.runtime.agent = this.kernels.size > 0 ? "ready" : "stopped";
    const session = this.store.updateSession(active.sessionId, {
      status: emergencyError ? "failed" : "stopped",
      endedAt: new Date().toISOString(),
    });
    this.emit("experiment.stopped", {
      source: "emergency",
      taskStatus: reason || "emergency stop",
      safetyFinalization: emergencyError ? "failed" : "completed",
      finalReadbacks,
    }, experimentId, active.sessionId);
    if (emergencyError) throw emergencyError;
    return { session, runtime: this.getStatus(), finalReadbacks };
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
    await this.driver.stopKernel(active.kernelId).catch(() => {});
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
      await this.driver.waitForControlFrontend(kernel.kernelId, active.stationSnapshotId);
      this.runtime.controlFrontend = { ...controlFrontend, phase: "attested" };
      this.emit("experiment.control.frontend.attested", {
        experimentId: active.experimentId,
        sessionId: active.sessionId,
        controlKernelId: kernel.kernelId,
      }, active.experimentId, active.sessionId);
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
      await this.driver.stopKernel(kernel.kernelId).catch(() => {});
      this.lastControlHealth = null;
      this.runtime.kernel = "failed";
      this.runtime.instrMcp = "failed";
      throw error;
    }
    const recovered: ActiveKernel = { ...active, kernelId: kernel.kernelId };
    this.control = recovered;
    this.kernels.set(active.sessionId, recovered);
    this.runtime.kernel = "ready";
    this.runtime.instrMcp = "connected";
    this.runtime.agent = "ready";
    this.emit("runtime.recovered", {
      component,
      stationHealth,
      sessionId: active.sessionId,
    }, active.experimentId, active.sessionId);
    this.emitHealthReadings(stationHealth, recovered);
    this.startObservability(recovered);
    return { runtime: this.getStatus(), stationHealth, mcpEndpoint: endpoint || undefined };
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
    await this.driver.stopKernel(active.kernelId);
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
      this.observedConsentEvents.clear();
      this.observedNotebookSha256 = null;
    }
    if (!this.driver.readLiveObservability || !active.stationSnapshotId) return;
    const generation = this.observabilityGeneration;
    const poll = async () => {
      if (generation !== this.observabilityGeneration || this.control?.sessionId !== active.sessionId) return;
      try {
        const snapshot = await this.driver.readLiveObservability!(active.stationSnapshotId!);
        if (generation !== this.observabilityGeneration || this.control?.sessionId !== active.sessionId) return;
        this.validateObservabilitySnapshot(snapshot);
        this.observabilityFailureReported = false;
        if (snapshot.stationHealth) {
          this.lastControlHealth = structuredClone(snapshot.stationHealth);
          this.emit("station.health", snapshot.stationHealth, active.experimentId, active.sessionId);
        }
        this.emit("instrument.readings", {
          checkedAt: snapshot.checkedAt,
          readings: snapshot.readings,
        }, active.experimentId, active.sessionId);
        for (const measurement of snapshot.measurements) {
          this.emit("measurement.progress", {
            measurementId: measurement.measurementId,
            completed: measurement.completed,
            total: measurement.total,
            ...(measurement.unit === undefined ? {} : { unit: measurement.unit }),
            status: measurement.status,
          }, active.experimentId, active.sessionId);
          for (const [channel, points] of Object.entries(measurement.series ?? {})) {
            this.emit("measurement.series", {
              measurementId: measurement.measurementId,
              channel,
              points,
              append: false,
            }, active.experimentId, active.sessionId);
          }
          if (measurement.map) {
            this.emit("measurement.map", {
              measurementId: measurement.measurementId,
              ...measurement.map,
            }, active.experimentId, active.sessionId);
          }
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
      } catch (error) {
        if (!this.observabilityFailureReported && generation === this.observabilityGeneration) {
          this.observabilityFailureReported = true;
          const checkedAt = new Date().toISOString();
          const summary = error instanceof Error ? error.message : String(error);
          this.runtime.instrMcp = "failed";
          this.emit("station.health", {
            checkedAt,
            endpointStatus: "unreachable",
            instruments: (this.lastControlHealth?.instruments ?? []).map((instrument) => ({
              ...instrument,
              status: "failed" as const,
              error: `Live observability disconnected: ${summary}`,
              logs: [
                ...(instrument.logs ?? []).slice(-9),
                { occurredAt: checkedAt, level: "error" as const, message: `Live observability disconnected: ${summary}` },
              ],
            })),
            failures: [`Live observability disconnected: ${summary}`],
            safetyLock: this.runtime.safetyLock,
          }, active.experimentId, active.sessionId);
          this.emitRuntimeFailure("live-observability", error, true, active.sessionId);
          this.stopObservability();
        }
      }
      if (generation === this.observabilityGeneration && this.control?.sessionId === active.sessionId) {
        this.observabilityTimer = setTimeout(() => void poll(), this.observabilityPollIntervalMs);
        this.observabilityTimer.unref?.();
      }
    };
    this.observabilityTimer = setTimeout(() => void poll(), 0);
    this.observabilityTimer.unref?.();
  }

  private stopObservability(): void {
    this.observabilityGeneration += 1;
    this.observabilityFailureReported = false;
    if (this.observabilityTimer) clearTimeout(this.observabilityTimer);
    this.observabilityTimer = null;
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
        : !["denied", "allowed", "always-allowed-session"].includes(String(event.decision)) ||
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

  private beginSafetyOperation(
    kind: "safety-finalization" | "emergency-stop",
    stationSnapshotId: string,
  ): string {
    const operationId = randomUUID();
    const state: PersistedDesktopSafetyState = {
      schemaVersion: 1,
      safetyLock: this.runtime.safetyLock,
      pendingOperation: { operationId, kind, stationSnapshotId, startedAt: new Date().toISOString() },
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
    finalReadbacks: Record<string, unknown>,
  ): void {
    this.operationLedger.append({ operationId, kind, phase: "result-received", details: { finalReadbacks } });
    this.operationLedger.append({ operationId, kind, phase: "committed" });
    this.runtime.safetyLock = false;
    writeJsonAtomic(this.safetyStatePath, { schemaVersion: 1, safetyLock: false } satisfies PersistedDesktopSafetyState);
  }

  private async failSafetyOperation(
    operationId: string,
    kind: "safety-finalization" | "emergency-stop",
    stationSnapshotId: string,
    error: unknown,
  ): Promise<void> {
    const summary = error instanceof Error ? error.message : String(error);
    this.operationLedger.append({ operationId, kind, phase: "failed", details: { summary } });
    let failedInstruments: string[] = [];
    let lastReadings: Record<string, unknown> = {};
    try {
      const verification = await this.driver.verifySafetyState(stationSnapshotId);
      failedInstruments = verification.failedInstruments;
      lastReadings = verification.readbacks;
    } catch (verificationError) {
      this.operationLedger.append({
        operationId,
        kind,
        phase: "failed",
        details: { verificationFailure: verificationError instanceof Error ? verificationError.message : String(verificationError) },
      });
    }
    this.runtime.safetyLock = true;
    writeJsonAtomic(this.safetyStatePath, {
      schemaVersion: 1,
      safetyLock: true,
      lastFailure: {
        occurredAt: new Date().toISOString(),
        summary,
        operationId,
        kind,
        failedInstruments,
        lastReadings,
      },
    } satisfies PersistedDesktopSafetyState);
    const active = this.control;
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

  private emitRuntimeFailure(
    component: string,
    error: unknown,
    recoverable: boolean,
    affectedSessionId?: string,
  ): void {
    const active = affectedSessionId ? this.kernels.get(affectedSessionId) : this.control;
    this.emit("runtime.failed", {
      component,
      summary: error instanceof Error ? error.message : String(error),
      recoverable,
      affectedSessionId,
    }, active?.experimentId ?? null, active?.sessionId ?? affectedSessionId ?? null);
  }
}
