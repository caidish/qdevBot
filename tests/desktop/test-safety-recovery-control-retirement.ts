/**
 * S12 (PM ruling 2026-10-01): after a safety lock is resolved with a corrected
 * recovery Station, the old Experiment is never resumed or restarted for
 * instrument control. The backend is the authoritative guard; read-only use of
 * the old Experiment (history, Notebook, data, analysis) stays allowed, and the
 * work continues in a NEW Experiment with the corrected Station.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  DesktopAdapter,
  type CreateDesktopAgentBridgeOptions,
  type DesktopAgentBridge,
  type DesktopAgentBridgeEvent,
  type DesktopAdapterOptions,
} from "../../src/desktop/adapter.js";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopHarnessState,
  type DesktopIdentityQueryConsentScope,
  type DesktopRequest,
  type DesktopStationHealth,
} from "../../src/desktop/contract.js";
import { DesktopConfigService } from "../../src/desktop/config-service.js";
import {
  DesktopLifecycleSupervisor,
  RETIRED_CONTROL_EXPERIMENT_MESSAGE,
  type DesktopRuntimeDriver,
} from "../../src/desktop/lifecycle-supervisor.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopRecentProjects } from "../../src/desktop/recent-projects.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../src/desktop/simulated-station-provider.js";
import type { InstrMCPAdapter } from "../../src/mcp/instrmcp-adapter.js";
import { testIdentityQueryConsentReceipt } from "./identity-consent-test-support.mjs";

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

const recoveryAuthority = {
  stationSnapshotId: "snapshot-corrected",
  stationId: "station-corrected",
  stationRevisionId: "b".repeat(64),
  profileHash: "c".repeat(64),
  controlDescriptorHash: "d".repeat(64),
};

function lifecycleSetup(path = tempRoot("qdevbot-s12-lifecycle-")) {
  const store = existsSync(join(path, ".qdevbot", "project.json"))
    ? DesktopProjectStore.open(path)
    : DesktopProjectStore.create(path, "S12 lifecycle");
  const experiments = store.getProject().experiments;
  const first = experiments[0] ?? store.createExperiment({ name: "Control A", stationSnapshotId: "snapshot-a" });
  const second = experiments[1] ?? store.createExperiment({ name: "Control B", stationSnapshotId: "snapshot-b" });
  let receipts = 0;
  const driver: DesktopRuntimeDriver = {
    startProjectServer: vi.fn(async () => ({ url: "http://127.0.0.1:8888/lab" })),
    stopProjectServer: vi.fn(async () => {}),
    startKernel: vi.fn(async (_projectPath: string, _experimentId: string, mode: string) => ({ kernelId: `${mode}-kernel` })),
    stopKernel: vi.fn(async () => {}),
    bindInstrMcp: vi.fn(async () => {}),
    waitForControlFrontend: vi.fn(async () => {}),
    issueIdentityQueryConsentReceipt: vi.fn((scope: DesktopIdentityQueryConsentScope) => {
      receipts += 1;
      return testIdentityQueryConsentReceipt(scope, receipts);
    }),
    checkStation: vi.fn(async (): Promise<DesktopStationHealth> => ({
      checkedAt: new Date().toISOString(),
      endpointStatus: "reachable",
      instruments: [{ id: "source", name: "GS210", status: "healthy" }],
      failures: [],
      safetyLock: false,
    })),
    requestGracefulStop: vi.fn(async () => ({ taskStatus: "stopped" })),
    runSafetyFinalization: vi.fn(async () => ({ finalReadbacks: { voltage: 0 } })),
    revokeDeviceWrites: vi.fn(async () => {}),
    recoverDeviceWrites: vi.fn(async () => {}),
    requestEmergencyStop: vi.fn(async () => ({ finalReadbacks: { voltage: 0 } })),
    verifySafetyState: vi.fn(async () => ({ safe: true, failedInstruments: [], readbacks: { voltage: 0 } })),
  } as unknown as DesktopRuntimeDriver;
  const supervisor = new DesktopLifecycleSupervisor(store, driver, () => {}, 10);
  return { path, store, first, second, driver, supervisor };
}

async function lockAfterFailedFinalization(fixture: ReturnType<typeof lifecycleSetup>): Promise<void> {
  const { driver, first, supervisor } = fixture;
  vi.mocked(driver.runSafetyFinalization).mockRejectedValueOnce(new Error("frozen safety plan is invalid"));
  vi.mocked(driver.verifySafetyState)
    .mockResolvedValueOnce({ safe: false, failedInstruments: ["source"], readbacks: { voltage: 0.4 } })
    .mockResolvedValueOnce({ safe: true, failedInstruments: [], readbacks: { voltage: 0 } });
  await supervisor.openProject();
  await supervisor.startExperiment({
    experimentId: first.experimentId,
    kernelMode: "control",
    model: "gpt-5.6-terra",
    thinkingLevel: "xhigh",
  });
  await supervisor.stopExperiment(first.experimentId);
  expect(supervisor.getSafetyState().safetyLock).toBe(true);
}

describe("S12 lifecycle: a corrected-Station recovery retires the old Experiment from control", () => {
  it("persists the outcome on the old Experiment and refuses its control start, also after a restart", async () => {
    const fixture = lifecycleSetup();
    await lockAfterFailedFinalization(fixture);
    const { first, second, store, supervisor, driver } = fixture;

    const resolved = await supervisor.resolveSafetyLock(first.experimentId, true, recoveryAuthority);
    expect(resolved.safety).toMatchObject({
      safetyLock: false,
      retiredControlExperiments: [{
        experimentId: first.experimentId,
        reason: "corrected-station-recovery",
        recoveryStationId: "station-corrected",
        recoveryStationSnapshotId: "snapshot-corrected",
      }],
    });
    expect(supervisor.getLastRecoveryEvidence()).toMatchObject({ oldExperimentControlRetired: true });
    const persisted = JSON.parse(readFileSync(join(store.projectPath, ".qdevbot", "control-retirements.json"), "utf8"));
    expect(persisted).toMatchObject({
      schemaVersion: 1,
      experiments: [{ experimentId: first.experimentId, recoveryStationId: "station-corrected" }],
    });

    const kernelStarts = vi.mocked(driver.startKernel).mock.calls.length;
    const sessionCount = store.getProject().experiments[0]!.sessions.length;
    await expect(supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })).rejects.toThrow(RETIRED_CONTROL_EXPERIMENT_MESSAGE);
    // Refused before any Session record or kernel exists.
    expect(vi.mocked(driver.startKernel).mock.calls.length).toBe(kernelStarts);
    expect(store.getProject().experiments[0]!.sessions.length).toBe(sessionCount);

    // Read-only use of the old Experiment stays allowed.
    await expect(supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })).resolves.toMatchObject({ session: { kernelMode: "analysis" } });

    // Another Experiment is unaffected.
    expect(() => supervisor.assertControlNotRetired(second.experimentId)).not.toThrow();

    // A fresh supervisor over the same Project (app restart) still refuses.
    const restarted = lifecycleSetup(fixture.path);
    expect(restarted.supervisor.getSafetyState().retiredControlExperiments).toEqual([
      expect.objectContaining({ experimentId: first.experimentId }),
    ]);
    await restarted.supervisor.openProject();
    await expect(restarted.supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })).rejects.toThrow(RETIRED_CONTROL_EXPERIMENT_MESSAGE);
  });

  it("does not retire the Experiment when the lock is resolved with its own frozen Station", async () => {
    const fixture = lifecycleSetup();
    await lockAfterFailedFinalization(fixture);
    const resolved = await fixture.supervisor.resolveSafetyLock(fixture.first.experimentId, true);
    expect(resolved.safety).toEqual({ safetyLock: false });
    expect(existsSync(join(fixture.store.projectPath, ".qdevbot", "control-retirements.json"))).toBe(false);
    expect(() => fixture.supervisor.assertControlNotRetired(fixture.first.experimentId)).not.toThrow();
  });

  it("blocks control when the retirement record is unreadable instead of forgetting it", async () => {
    const fixture = lifecycleSetup();
    writeFileSync(join(fixture.store.projectPath, ".qdevbot", "control-retirements.json"), "{not json");
    expect(() => fixture.supervisor.assertControlNotRetired(fixture.second.experimentId))
      .toThrow(/control-retirement record could not be read/);
  });
});

class FakeBridge implements DesktopAgentBridge {
  constructor(readonly sessionRef: string) {}
  readonly prompt = vi.fn(async () => {});
  readonly abort = vi.fn(async () => {});
  readonly reconcileForStop = vi.fn(async (_timeoutMs: number) => ({
    sessionAbortRequested: true as const,
    sessionAbortError: null,
    agentTurnRemaining: false,
    modeAbortRequested: false,
    modeRemaining: false,
    background: { requestedIds: [], remainingIds: [] },
    subagents: { requestedIds: [], remainingIds: [] },
  }));
  readonly dispose = vi.fn(async () => {});
  readonly continueAfterResume = vi.fn(async () => {});
  private readonly listeners = new Set<(event: DesktopAgentBridgeEvent) => void>();
  subscribe(listener: (event: DesktopAgentBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  getHarnessState(): DesktopHarnessState {
    return {
      goal: null,
      queue: [],
      loop: { active: false, iteration: 0 },
      todos: [],
      subagents: [],
      backgroundTasks: [],
      execution: { agentTurnRunning: false, modeRunning: false },
      model: { provider: "openai", modelId: "gpt-5.6-terra", thinkingLevel: "xhigh" },
      context: null,
      memory: { categories: [] },
      mcp: { connected: true, toolNames: [] },
      plan: null,
      workspace: { path: "" },
      approval: { pending: false },
    } as DesktopHarnessState;
  }
  getInstrMcpConfiguration() {
    return {
      available: true,
      connected: true,
      tools: [],
      instruments: [],
      paramFilter: { enabled: true, drivers: {} as Record<string, { hidden: string[] }> },
    };
  }
  setInstrMcpToolEnabled() {
    return this.getInstrMcpConfiguration();
  }
  setInstrMcpParamFilter() {
    return this.getInstrMcpConfiguration();
  }
  requestExit(): void {}
}

function request<M extends DesktopRequest["method"]>(method: M, payload: unknown): DesktopRequest<M> {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: `request-${method}`,
    sessionId: null,
    method,
    payload,
  } as DesktopRequest<M>;
}

function adapterSetup() {
  const projectPath = tempRoot("qdevbot-s12-adapter-");
  const trustedConfigDirectory = `${projectPath}-trusted-config`;
  roots.push(trustedConfigDirectory);
  const projectStore = DesktopProjectStore.create(projectPath, "S12 adapter");
  const agentStateDirectory = join(projectPath, "agent-state");
  mkdirSync(join(agentStateDirectory, "workspace"), { recursive: true });
  const fakeSessionRef = join(projectPath, "fake-session.jsonl");
  writeFileSync(fakeSessionRef, `${JSON.stringify({
    type: "session",
    version: 3,
    id: `pi-session-${basename(projectPath)}`,
    timestamp: "2026-10-01T00:00:00.000Z",
    cwd: projectPath,
  })}\n`);
  const stationRegistry = new DesktopStationRegistry(join(projectPath, "test-stations"));
  const station = stationRegistry.createSimulated(simulatedStationControlDescriptor(), "ready", "Lab rack");
  const corrected = stationRegistry.createSimulated(simulatedStationControlDescriptor(), "ready", "Lab rack (corrected)");
  expect(corrected.profileHash).toBe(station.profileHash);
  // The failed Experiment's frozen snapshot (a promoted revision carries its
  // runtime fingerprint, which the corrected-Station recovery checks).
  const stationSnapshotId = "qdsnap_s12_failed_run";
  const snapshotRoot = join(projectPath, ".qdevbot", "station-snapshots", stationSnapshotId);
  mkdirSync(snapshotRoot, { recursive: true });
  const descriptorText = JSON.stringify(simulatedStationControlDescriptor());
  writeFileSync(join(snapshotRoot, "station.yaml"), "instruments: {}\n");
  writeFileSync(join(snapshotRoot, "station.control.json"), descriptorText);
  writeFileSync(join(snapshotRoot, "snapshot.json"), JSON.stringify({
    snapshotId: stationSnapshotId,
    stationId: station.stationId,
    profilePath: join(snapshotRoot, "station.yaml"),
    manifestPath: join(snapshotRoot, "snapshot.json"),
    profileHash: station.profileHash,
    controlDescriptorPath: join(snapshotRoot, "station.control.json"),
    controlDescriptorHash: createHash("sha256").update(descriptorText).digest("hex"),
    safetyProvider: simulatedStationControlDescriptor().safetyProvider,
    runtimeFingerprintHash: createHash("sha256").update("s12-runtime").digest("hex"),
    driverSources: [],
    interpreter: "/managed/python",
    dependencies: ["instrmcp==2.4.4", "qcodes==0.56.0"],
    endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    createdAt: "2026-10-01T00:00:00.000Z",
    executionTrustStatus: "bundled-pinned",
  }));
  const experiment = projectStore.createExperiment({
    name: "Failed run",
    stationId: station.stationId,
    stationSnapshotId,
  });
  let kernels = 0;
  let receipts = 0;
  const runtimeDriver: DesktopRuntimeDriver = {
    getRuntimeIdentity: () => ({
      interpreter: "/managed/python",
      dependencies: ["instrmcp==2.4.4", "qcodes==0.56.0"],
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    }),
    startProjectServer: vi.fn(async () => ({ url: "http://127.0.0.1:9999/lab" })),
    stopProjectServer: vi.fn(async () => {}),
    startKernel: vi.fn(async () => ({ kernelId: `kernel-${++kernels}` })),
    stopKernel: vi.fn(async () => {}),
    bindInstrMcp: vi.fn(async () => ({ url: "http://127.0.0.1:8123/mcp", transport: "http", local: true })),
    getAgentInstrMcpAdapter: vi.fn(() => ({ isConnected: () => true }) as unknown as InstrMCPAdapter),
    waitForControlFrontend: vi.fn(async () => {}),
    issueIdentityQueryConsentReceipt: vi.fn((scope: DesktopIdentityQueryConsentScope) => {
      receipts += 1;
      return testIdentityQueryConsentReceipt(scope, receipts);
    }),
    checkStation: vi.fn(async (): Promise<DesktopStationHealth> => ({
      checkedAt: "2026-10-01T00:00:00.000Z",
      endpointStatus: "reachable",
      instruments: [{ id: "demo_gate", name: "demo_gate", status: "healthy", readings: { dac1: 0 } }],
      failures: [],
      safetyLock: false,
    })),
    requestGracefulStop: vi.fn(async () => ({ taskStatus: "stopped" })),
    runSafetyFinalization: vi.fn(async () => ({ finalReadbacks: { "demo_gate.dac1": 0 } })),
    requestEmergencyStop: vi.fn(async () => ({ finalReadbacks: { "demo_gate.dac1": 0 } })),
    verifySafetyState: vi.fn(async () => ({ safe: true, failedInstruments: [], readbacks: { "demo_gate.dac1": 0 } })),
    authorizeStationSafetyProvider: vi.fn(async (_snapshotId: string, confirmation?: { manualEvidenceSha256: string }) => ({
      authorizationId: "qdsafety_s12_test",
      authoritySha256: createHash("sha256").update("s12-authority").digest("hex"),
      manualEvidenceSha256: confirmation?.manualEvidenceSha256 ?? "",
      providerId: "qdevbot.simulated-station",
      providerRevision: createHash("sha256").update("s12-provider").digest("hex"),
      issued: Boolean(confirmation),
    })),
  } as unknown as DesktopRuntimeDriver;
  const createAdapter = () => new DesktopAdapter({
    createAgentBridge: vi.fn(async (_options: CreateDesktopAgentBridgeOptions) => new FakeBridge(fakeSessionRef)),
    emitEvent: () => {},
    configService: new DesktopConfigService(trustedConfigDirectory),
    stationRegistry,
    recentProjects: new DesktopRecentProjects(join(projectPath, "recent-projects.json")),
    agentStateDirectory,
    createRuntimeDriver: (() => runtimeDriver) as unknown as NonNullable<DesktopAdapterOptions["createRuntimeDriver"]>,
  });
  return { createAdapter, corrected, experiment, fakeSessionRef, projectPath, runtimeDriver, station };
}

describe("S12 adapter: the backend refuses control start and resume of the retired Experiment", () => {
  it("rejects experiment.start and session.resume for control, keeps analysis, and lets a new Experiment take over", async () => {
    const { createAdapter, corrected, experiment, fakeSessionRef, projectPath, runtimeDriver } = adapterSetup();
    let adapter = createAdapter();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const control = {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    };
    const started = await adapter.handle(request("experiment.start", control));
    expect(started.ok).toBe(true);
    const controlSessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;

    vi.mocked(runtimeDriver.runSafetyFinalization).mockRejectedValueOnce(new Error("frozen safety plan is invalid"));
    vi.mocked(runtimeDriver.verifySafetyState)
      .mockResolvedValueOnce({ safe: false, failedInstruments: ["demo_gate"], readbacks: { "demo_gate.dac1": 0.2 } })
      .mockResolvedValueOnce({ safe: true, failedInstruments: [], readbacks: { "demo_gate.dac1": 0 } });
    await adapter.handle(request("experiment.stop", { projectId, experimentId: experiment.experimentId }));
    const locked = await adapter.handle(request("safety.status", { projectId }));
    expect(locked).toMatchObject({ ok: true, payload: { safety: { safetyLock: true } } });

    const resolved = await adapter.handle(request("safety.resolve", {
      projectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: true,
      recoveryStationId: corrected.stationId,
      confirmSafetyProvider: true,
      manualSafetyEvidence: "Virtual rack zero-state check, 2026-10-01",
    }));
    if (!resolved.ok) throw new Error(JSON.stringify(resolved));
    expect(resolved).toMatchObject({
      ok: true,
      payload: {
        safety: {
          safetyLock: false,
          retiredControlExperiments: [{
            experimentId: experiment.experimentId,
            reason: "corrected-station-recovery",
            recoveryStationId: corrected.stationId,
          }],
        },
      },
    });

    const kernelStarts = vi.mocked(runtimeDriver.startKernel).mock.calls.length;
    const restart = await adapter.handle(request("experiment.start", control));
    expect(restart).toMatchObject({ ok: false, error: { message: RETIRED_CONTROL_EXPERIMENT_MESSAGE } });
    const resume = await adapter.handle(request("session.resume", {
      sessionRef: fakeSessionRef,
      sourceSessionId: controlSessionId,
      projectPath,
      experimentId: experiment.experimentId,
    }));
    expect(resume).toMatchObject({ ok: false, error: { message: RETIRED_CONTROL_EXPERIMENT_MESSAGE } });
    expect(vi.mocked(runtimeDriver.startKernel).mock.calls.length).toBe(kernelStarts);

    // App restart: a new adapter over the same Project still refuses.
    await adapter.handle(request("project.close", { projectId, confirmStop: false }));
    adapter = createAdapter();
    const reopened = await adapter.handle(request("initialize", { projectPath }));
    expect(reopened).toMatchObject({
      ok: true,
      payload: { safety: { safetyLock: false, retiredControlExperiments: [{ experimentId: experiment.experimentId }] } },
    });
    await expect(adapter.handle(request("experiment.start", control)))
      .resolves.toMatchObject({ ok: false, error: { message: RETIRED_CONTROL_EXPERIMENT_MESSAGE } });

    // Read-only use stays allowed: an analysis Session on the old Experiment.
    const analysis = await adapter.handle(request("experiment.start", { ...control, kernelMode: "analysis" }));
    expect(analysis).toMatchObject({ ok: true, payload: { session: { kernelMode: "analysis" } } });

    // The work continues in a NEW Experiment with the corrected Station.
    const created = await adapter.handle(request("experiment.create", {
      projectId,
      name: "Continue with corrected Station",
      stationId: corrected.stationId,
    }));
    expect(created.ok).toBe(true);
    const replacement = (created.payload as { experiment: { experimentId: string } }).experiment;
    const replacementStart = await adapter.handle(request("experiment.start", {
      ...control,
      experimentId: replacement.experimentId,
      confirmConcurrentAnalysis: true,
    }));
    expect(replacementStart).toMatchObject({ ok: true, payload: { session: { kernelMode: "control" } } });
  });
});
