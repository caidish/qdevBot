import { randomUUID } from "node:crypto";
import type {
  DesktopEvent,
  DesktopEventPayloads,
  DesktopEventType,
  DesktopKernelMode,
  DesktopMcpEndpoint,
  DesktopRuntimeStatus,
  DesktopSessionSummary,
  DesktopStationHealth,
} from "./contract.js";
import { DESKTOP_SCHEMA_VERSION } from "./contract.js";
import type { DesktopProjectStore } from "./project-store.js";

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
  ): Promise<{ kernelId: string }>;
  stopKernel(kernelId: string): Promise<void>;
  bindInstrMcp(kernelId: string, stationSnapshotId: string): Promise<DesktopMcpEndpoint | void>;
  checkStation(stationSnapshotId: string): Promise<DesktopStationHealth>;
  requestGracefulStop(experimentId: string): Promise<{ taskStatus: string }>;
  runSafetyFinalization(
    stationSnapshotId: string,
    options: { preserveDeclaredState: boolean },
  ): Promise<{ finalReadbacks: Record<string, unknown> }>;
  requestEmergencyStop(stationSnapshotId: string): Promise<{ finalReadbacks: Record<string, unknown> }>;
}

export type DesktopLifecycleEventSink = (event: DesktopEvent) => void;

interface ActiveKernel {
  kernelId: string;
  sessionId: string;
  experimentId: string;
  mode: DesktopKernelMode;
  stationSnapshotId?: string;
}

export interface StartExperimentInput {
  experimentId: string;
  kernelMode: DesktopKernelMode;
  model: string;
  thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  confirmConcurrentAnalysis?: boolean;
}

const initialRuntime = (): DesktopRuntimeStatus => ({
  projectServer: "stopped",
  agent: "stopped",
  kernel: "stopped",
  instrMcp: "disconnected",
  safetyLock: false,
});

export class DesktopLifecycleSupervisor {
  private runtime = initialRuntime();
  private readonly kernels = new Map<string, ActiveKernel>();
  private control: ActiveKernel | null = null;

  constructor(
    private readonly store: DesktopProjectStore,
    private readonly driver: DesktopRuntimeDriver,
    private readonly emitEvent: DesktopLifecycleEventSink = () => {},
  ) {}

  getStatus(): DesktopRuntimeStatus {
    return structuredClone(this.runtime);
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

    this.runtime.kernel = "starting";
    const kernel = await this.driver.startKernel(
      this.store.projectPath,
      input.experimentId,
      input.kernelMode,
      experiment.stationSnapshotId,
    );
    const session = this.store.createSession({
      experimentId: input.experimentId,
      kernelMode: input.kernelMode,
      model: input.model,
    });
    const active: ActiveKernel = {
      kernelId: kernel.kernelId,
      sessionId: session.sessionId,
      experimentId: input.experimentId,
      mode: input.kernelMode,
      stationSnapshotId: experiment.stationSnapshotId,
    };
    this.kernels.set(session.sessionId, active);

    if (input.kernelMode === "control") {
      try {
        this.runtime.instrMcp = "connecting";
        const endpoint = await this.driver.bindInstrMcp(kernel.kernelId, experiment.stationSnapshotId!);
        mcpEndpoint = endpoint || undefined;
        stationHealth = await this.driver.checkStation(experiment.stationSnapshotId!);
        this.emit("station.health", stationHealth, input.experimentId);
        if (
          stationHealth.endpointStatus !== "reachable" ||
          stationHealth.safetyLock ||
          stationHealth.failures.length > 0
        ) {
          throw new Error("Station health check failed; hardware execution remains blocked.");
        }
        this.runtime.instrMcp = "connected";
        this.runtime.controlExperimentId = input.experimentId;
        this.control = active;
        this.emit("experiment.control.ready", {
          experimentId: input.experimentId,
          sessionId: session.sessionId,
          controlKernelId: kernel.kernelId,
          instrMcpEndpoint: endpoint ?? { url: "managed://instrmcp", transport: "stdio", local: true },
          stationSnapshotId: experiment.stationSnapshotId!,
        }, input.experimentId, session.sessionId);
      } catch (error) {
        await this.driver.stopKernel(kernel.kernelId).catch(() => {});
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
    let taskStatus = "unknown";
    let finalReadbacks: Record<string, unknown> = {};
    let safetyFinalization: "completed" | "failed" = "completed";
    try {
      taskStatus = (await this.driver.requestGracefulStop(experimentId)).taskStatus;
      finalReadbacks = (await this.driver.runSafetyFinalization(active.stationSnapshotId!, {
        preserveDeclaredState,
      })).finalReadbacks;
    } catch (error) {
      safetyFinalization = "failed";
      this.runtime.safetyLock = true;
      this.emitRuntimeFailure("safety-finalization", error, false, active.sessionId);
    } finally {
      await this.driver.stopKernel(active.kernelId);
      this.kernels.delete(active.sessionId);
      this.control = null;
      delete this.runtime.controlExperimentId;
      this.runtime.kernel = this.kernels.size > 0 ? "ready" : "stopped";
      this.runtime.instrMcp = "disconnected";
      this.runtime.agent = "stopped";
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
    try {
      const result = await this.driver.requestEmergencyStop(active.stationSnapshotId!);
      await this.driver.stopKernel(active.kernelId);
      this.control = null;
      this.kernels.delete(active.sessionId);
      delete this.runtime.controlExperimentId;
      this.runtime.kernel = this.kernels.size > 0 ? "ready" : "stopped";
      this.runtime.instrMcp = "disconnected";
      this.runtime.agent = "stopped";
      const session = this.store.updateSession(active.sessionId, {
        status: "stopped",
        endedAt: new Date().toISOString(),
      });
      this.emit("experiment.stopped", {
        source: "emergency",
        taskStatus: reason || "emergency stop",
        safetyFinalization: "completed",
        finalReadbacks: result.finalReadbacks,
      }, experimentId, active.sessionId);
      return { session, runtime: this.getStatus(), finalReadbacks: result.finalReadbacks };
    } catch (error) {
      this.runtime.safetyLock = true;
      this.emitRuntimeFailure("emergency-stop", error, false, active.sessionId);
      throw error;
    }
  }

  async recoverExperiment(experimentId: string, component: string): Promise<{
    runtime: DesktopRuntimeStatus;
    stationHealth: DesktopStationHealth;
    mcpEndpoint?: DesktopMcpEndpoint;
  }> {
    if (!this.control || this.control.experimentId !== experimentId) {
      throw new Error(`Experiment ${experimentId} is not the active control Experiment.`);
    }
    const active = this.control;
    if (!active.stationSnapshotId) throw new Error("The control Session has no frozen Station snapshot.");
    await this.driver.stopKernel(active.kernelId).catch(() => {});
    this.runtime.kernel = "starting";
    this.runtime.instrMcp = "connecting";
    const kernel = await this.driver.startKernel(
      this.store.projectPath,
      active.experimentId,
      "control",
      active.stationSnapshotId,
    );
    const endpoint = await this.driver.bindInstrMcp(kernel.kernelId, active.stationSnapshotId);
    const stationHealth = await this.driver.checkStation(active.stationSnapshotId);
    this.emit("station.health", stationHealth, active.experimentId, active.sessionId);
    if (
      stationHealth.endpointStatus !== "reachable" ||
      stationHealth.safetyLock ||
      stationHealth.failures.length > 0
    ) {
      await this.driver.stopKernel(kernel.kernelId).catch(() => {});
      this.runtime.kernel = "failed";
      this.runtime.instrMcp = "failed";
      throw new Error("Station health check failed after runtime recovery; hardware execution remains blocked.");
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
    return { runtime: this.getStatus(), stationHealth, mcpEndpoint: endpoint || undefined };
  }

  async closeProject(confirmStop = false): Promise<void> {
    if (this.control && !confirmStop) {
      throw new Error("Closing this Project affects an active control Experiment; confirmation is required.");
    }
    if (this.control) await this.stopExperiment(this.control.experimentId, "project-close");
    for (const kernel of [...this.kernels.values()]) {
      await this.driver.stopKernel(kernel.kernelId);
      this.store.updateSession(kernel.sessionId, { status: "stopped", endedAt: new Date().toISOString() });
    }
    this.kernels.clear();
    await this.driver.stopProjectServer();
    this.runtime = initialRuntime();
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

  private emitRuntimeFailure(
    component: string,
    error: unknown,
    recoverable: boolean,
    affectedSessionId?: string,
  ): void {
    this.emit("runtime.failed", {
      component,
      summary: error instanceof Error ? error.message : String(error),
      recoverable,
      affectedSessionId,
    });
  }
}
