import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import {
  DesktopLifecycleSupervisor,
  type DesktopRuntimeDriver,
} from "../../src/desktop/lifecycle-supervisor.js";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";
import type {
  DesktopIdentityQueryConsentScope,
  DesktopStationHealth,
} from "../../src/desktop/contract.js";
import type { DesktopStationSnapshot } from "../../src/desktop/station-registry.js";
import {
  SIMULATED_STATION_DRIVER_FILENAME,
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  simulatedStationControlDescriptor,
} from "../../src/desktop/simulated-station-provider.js";
import {
  DesktopStationSafetyProviderRegistry,
  type DesktopStationSafetyProvider,
} from "../../src/desktop/station-safety-provider-registry.js";
import { testIdentityQueryConsentReceipt } from "./identity-consent-test-support.mjs";
import { suitePython } from "./suite-python.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function healthy(): DesktopStationHealth {
  return {
    checkedAt: new Date().toISOString(),
    endpointStatus: "reachable",
    instruments: [{ id: "source", name: "GS210", status: "healthy" }],
    failures: [],
    safetyLock: false,
  };
}

function writeFrozenSimulatorSnapshot(projectPath: string, snapshotId: string): void {
  const snapshotRoot = join(projectPath, ".qdevbot", "station-snapshots", snapshotId);
  const profilePath = join(snapshotRoot, "station.yaml");
  const driverPath = join(snapshotRoot, SIMULATED_STATION_DRIVER_FILENAME);
  const controlDescriptorPath = join(snapshotRoot, "station.control.json");
  const manifestPath = join(snapshotRoot, "snapshot.json");
  const descriptorText = JSON.stringify(simulatedStationControlDescriptor());
  mkdirSync(snapshotRoot, { recursive: true });
  writeFileSync(profilePath, SIMULATED_STATION_PROFILE_YAML);
  writeFileSync(driverPath, SIMULATED_STATION_DRIVER_SOURCE);
  writeFileSync(controlDescriptorPath, descriptorText);
  const snapshot: DesktopStationSnapshot = {
    snapshotId,
    stationId: "qdst_lifecycle_safety",
    profilePath,
    manifestPath,
    profileHash: createHash("sha256").update(SIMULATED_STATION_PROFILE_YAML).digest("hex"),
    controlDescriptorPath,
    controlDescriptorHash: createHash("sha256").update(descriptorText).digest("hex"),
    safetyProvider: {
      providerId: SIMULATED_STATION_PROVIDER_ID,
      providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
    },
    driverSources: [{
      relativePath: SIMULATED_STATION_DRIVER_FILENAME,
      path: driverPath,
      sha256: createHash("sha256").update(SIMULATED_STATION_DRIVER_SOURCE).digest("hex"),
    }],
    interpreter: "/managed/python",
    dependencies: ["qcodes==0.56.0"],
    endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    createdAt: "2026-07-30T00:00:00.000Z",
    executionTrustStatus: "bundled-pinned",
  };
  writeFileSync(manifestPath, JSON.stringify(snapshot));
}

function localDriverWithRegisteredProvider(
  projectPath: string,
  provider: DesktopStationSafetyProvider,
): LocalDesktopRuntimeDriver {
  writeFrozenSimulatorSnapshot(projectPath, "snapshot-a");
  const stationSafetyProviderRegistry = new DesktopStationSafetyProviderRegistry();
  stationSafetyProviderRegistry.registerBundledSimulator(provider);
  return new LocalDesktopRuntimeDriver({ projectPath, stationSafetyProviderRegistry });
}

function setup(health = healthy()) {
  const path = mkdtempSync(join(tmpdir(), "qdevbot-lifecycle-"));
  roots.push(path);
  const store = DesktopProjectStore.create(path, "Lifecycle");
  const first = store.createExperiment({ name: "Control A", stationSnapshotId: "snapshot-a" });
  const second = store.createExperiment({ name: "Control B", stationSnapshotId: "snapshot-b" });
  let receiptSequence = 0;
  const sessionIdsObservedAtReceiptIssuance: string[] = [];
  const kernelStartObservations: Array<{
    binding: unknown;
    persistedSessionIds: string[];
  }> = [];
  const issueIdentityQueryConsentReceipt = vi.fn((scope: DesktopIdentityQueryConsentScope) => {
    const sessionExists = store.getProject().experiments
      .find((experiment) => experiment.experimentId === scope.experimentId)
      ?.sessions.some((session) => session.sessionId === scope.sessionId);
    if (sessionExists) sessionIdsObservedAtReceiptIssuance.push(scope.sessionId);
    receiptSequence += 1;
    return testIdentityQueryConsentReceipt(scope, receiptSequence);
  });
  const startKernel = vi.fn(async (...args: unknown[]) => {
    kernelStartObservations.push({
      binding: structuredClone(args[4]),
      persistedSessionIds: store.getProject().experiments
        .flatMap((experiment) => experiment.sessions.map((session) => session.sessionId)),
    });
    return { kernelId: `${String(args[2])}-kernel` };
  });
  const driver: DesktopRuntimeDriver = {
    startProjectServer: vi.fn(async () => ({ url: "http://127.0.0.1:8888/lab" })),
    stopProjectServer: vi.fn(async () => {}),
    startKernel: startKernel as unknown as DesktopRuntimeDriver["startKernel"],
    stopKernel: vi.fn(async () => {}),
    bindInstrMcp: vi.fn(async () => {}),
    waitForControlFrontend: vi.fn(async () => {}),
    issueIdentityQueryConsentReceipt,
    checkStation: vi.fn(async () => health),
    requestGracefulStop: vi.fn(async () => ({ taskStatus: "stopped" })),
    runSafetyFinalization: vi.fn(async () => ({ finalReadbacks: { voltage: 0 } })),
    revokeDeviceWrites: vi.fn(async () => {}),
    recoverDeviceWrites: vi.fn(async () => {}),
    requestEmergencyStop: vi.fn(async () => ({ finalReadbacks: { voltage: 0 } })),
    verifySafetyState: vi.fn(async () => ({ safe: true, failedInstruments: [], readbacks: { voltage: 0 } })),
  };
  const events: string[] = [];
  const eventEnvelopes: any[] = [];
  const supervisor = new DesktopLifecycleSupervisor(store, driver, (event) => {
    events.push(event.eventType);
    eventEnvelopes.push(event);
  }, 10);
  return {
    store,
    first,
    second,
    driver,
    events,
    eventEnvelopes,
    issueIdentityQueryConsentReceipt,
    kernelStartObservations,
    sessionIdsObservedAtReceiptIssuance,
    supervisor,
  };
}

function expectKernelStartBoundToScope(
  call: unknown[],
  scope: Omit<DesktopIdentityQueryConsentScope, "stationSnapshotId"> & {
    stationSnapshotId: string | undefined;
  },
): void {
  expect(call.slice(0, 4)).toEqual([
    expect.any(String),
    scope.experimentId,
    expect.any(String),
    scope.stationSnapshotId,
  ]);
  expect(call[4]).toEqual(scope);
}

describe("DesktopLifecycleSupervisor", () => {
  it("starts one healthy control combination and emits lifecycle events", async () => {
    const { first, driver, events, eventEnvelopes, supervisor } = setup();
    await supervisor.openProject();
    const result = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    expect(result.runtime.controlExperimentId).toBe(first.experimentId);
    expect(result.session.status).toBe("running");
    expect(driver.bindInstrMcp).toHaveBeenCalledOnce();
    expect(driver.waitForControlFrontend).toHaveBeenCalledWith("control-kernel", "snapshot-a");
    expect(vi.mocked(driver.waitForControlFrontend!).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(driver.checkStation).mock.invocationCallOrder[0]);
    expect(events).toContain("project.server.ready");
    expect(events).toContain("experiment.control.frontend.required");
    expect(events).toContain("experiment.control.frontend.attested");
    expect(events).toContain("station.health");
    expect(events).toContain("experiment.control.ready");
    expect(events.indexOf("experiment.control.frontend.required"))
      .toBeLessThan(events.indexOf("experiment.control.frontend.attested"));
    expect(events.indexOf("experiment.control.frontend.attested"))
      .toBeLessThan(events.indexOf("station.health"));
    expect(eventEnvelopes.find((event) => event.eventType === "station.health")).toMatchObject({
      experimentId: first.experimentId,
      sessionId: result.session.sessionId,
    });
    expect(eventEnvelopes.find((event) => event.eventType === "experiment.control.frontend.required")).toMatchObject({
      payload: {
        experimentId: first.experimentId,
        sessionId: result.session.sessionId,
        controlKernelId: "control-kernel",
        jupyterLabUrl: "http://127.0.0.1:8888/lab",
        notebookPath: first.mainNotebook,
      },
    });
    expect(result.runtime.controlFrontend).toEqual({
      phase: "attested",
      experimentId: first.experimentId,
      sessionId: result.session.sessionId,
      controlKernelId: "control-kernel",
      jupyterLabUrl: "http://127.0.0.1:8888/lab",
      notebookPath: first.mainNotebook,
    });
  });

  it("does not issue identity consent when a control start was not explicitly confirmed", async () => {
    const { store, first, driver, issueIdentityQueryConsentReceipt, supervisor } = setup();

    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
    expect(vi.mocked(driver.checkStation).mock.calls[0]?.[0]).toEqual({
      projectId: store.getProject().projectId,
      experimentId: first.experimentId,
      sessionId: expect.any(String),
      stationSnapshotId: "snapshot-a",
    });
    expect(vi.mocked(driver.checkStation).mock.calls[0]?.[1]).toBeUndefined();
  });

  it("issues consent only after creating the authoritative control Session and passes it internally to health", async () => {
    const {
      store,
      first,
      driver,
      issueIdentityQueryConsentReceipt,
      kernelStartObservations,
      sessionIdsObservedAtReceiptIssuance,
      supervisor,
    } = setup();

    const started = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    });
    const receipt = issueIdentityQueryConsentReceipt.mock.results[0]?.value;

    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledOnce();
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledWith({
      projectId: store.getProject().projectId,
      experimentId: first.experimentId,
      sessionId: started.session.sessionId,
      stationSnapshotId: "snapshot-a",
    });
    expect(receipt).toBeDefined();
    expect(sessionIdsObservedAtReceiptIssuance).toEqual([started.session.sessionId]);
    expect(kernelStartObservations).toEqual([{
      binding: expect.anything(),
      persistedSessionIds: [started.session.sessionId],
    }]);
    expectKernelStartBoundToScope(
      vi.mocked(driver.startKernel).mock.calls[0] as unknown[],
      {
        projectId: store.getProject().projectId,
        experimentId: first.experimentId,
        sessionId: started.session.sessionId,
        stationSnapshotId: "snapshot-a",
      },
    );
    expect(vi.mocked(driver.checkStation).mock.calls[0]).toEqual([{
      projectId: store.getProject().projectId,
      experimentId: first.experimentId,
      sessionId: started.session.sessionId,
      stationSnapshotId: "snapshot-a",
    }, receipt]);
  });

  it("never issues an identity-query receipt for analysis mode", async () => {
    const {
      store,
      first,
      driver,
      issueIdentityQueryConsentReceipt,
      kernelStartObservations,
      supervisor,
    } = setup();

    const started = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    });

    expect(started.session.kernelMode).toBe("analysis");
    expect(kernelStartObservations).toEqual([{
      binding: expect.anything(),
      persistedSessionIds: [started.session.sessionId],
    }]);
    expectKernelStartBoundToScope(
      vi.mocked(driver.startKernel).mock.calls[0] as unknown[],
      {
        projectId: store.getProject().projectId,
        experimentId: first.experimentId,
        sessionId: started.session.sessionId,
        stationSnapshotId: undefined,
      },
    );
    expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
    expect(driver.checkStation).not.toHaveBeenCalled();
  });

  it("reuses the exact same internal receipt for same-Session recovery without reissuing it", async () => {
    const { store, first, driver, eventEnvelopes, issueIdentityQueryConsentReceipt, supervisor } = setup();
    const started = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    });
    const receipt = issueIdentityQueryConsentReceipt.mock.results[0]?.value;

    await supervisor.recoverExperiment(first.experimentId, "instrmcp");

    expect(supervisor.getControlSession()?.sessionId).toBe(started.session.sessionId);
    expect(driver.startProjectServer).toHaveBeenCalledTimes(2);
    expect(vi.mocked(driver.startProjectServer).mock.invocationCallOrder[1])
      .toBeLessThan(vi.mocked(driver.startKernel).mock.invocationCallOrder[1]!);
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledOnce();
    const scope = {
      projectId: store.getProject().projectId,
      experimentId: first.experimentId,
      sessionId: started.session.sessionId,
      stationSnapshotId: "snapshot-a",
    };
    expect(vi.mocked(driver.checkStation).mock.calls).toEqual([
      [scope, receipt],
      [scope, receipt],
    ]);
    const startCalls = vi.mocked(driver.startKernel).mock.calls as unknown[][];
    expect(startCalls).toHaveLength(2);
    expectKernelStartBoundToScope(startCalls[0]!, scope);
    expectKernelStartBoundToScope(startCalls[1]!, scope);
    expect(eventEnvelopes.filter((event) => event.eventType === "experiment.control.ready").at(-1))
      .toMatchObject({
        experimentId: first.experimentId,
        sessionId: started.session.sessionId,
        payload: { controlKernelId: expect.any(String), stationSnapshotId: "snapshot-a" },
      });
  });

  it("reconnects a healthy live-observability stream without replacing the control kernel", async () => {
    const { first, driver, eventEnvelopes, supervisor } = setup();
    const started = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    vi.mocked(driver.checkStation).mockClear();

    const reconnected = await supervisor.reconnectActiveObservability(
      first.experimentId,
      "live-observability",
    );

    expect(reconnected).toMatchObject({
      runtime: { kernel: "ready", instrMcp: "connected", controlSessionId: started.session.sessionId },
      stationHealth: { endpointStatus: "reachable", failures: [] },
    });
    expect(driver.startKernel).toHaveBeenCalledOnce();
    expect(driver.stopKernel).not.toHaveBeenCalled();
    expect(driver.checkStation).toHaveBeenCalledOnce();
    expect(eventEnvelopes.filter((event) => event.eventType === "runtime.recovered")).toHaveLength(1);
    await supervisor.stopExperiment(first.experimentId);
  });

  it("persists a failed kernel-start Session and leaves no stale consent authority before a clean retry", async () => {
    const { store, first, driver, issueIdentityQueryConsentReceipt, supervisor } = setup();
    vi.mocked(driver.startKernel).mockRejectedValueOnce(new Error("kernel launch failed"));

    await expect(supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    })).rejects.toThrow(/kernel launch failed/i);

    const failedSession = store.getProject().experiments
      .find((experiment) => experiment.experimentId === first.experimentId)!
      .sessions.at(-1)!;
    expect(failedSession).toMatchObject({
      kernelMode: "control",
      status: "failed",
      endedAt: expect.any(String),
    });
    expect(supervisor.getStatus().kernel).toBe("failed");
    expect(supervisor.getControlSession()).toBeNull();
    expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
    expect(driver.bindInstrMcp).not.toHaveBeenCalled();
    expect(driver.checkStation).not.toHaveBeenCalled();

    const retried = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    });
    expect(retried.session.sessionId).not.toBe(failedSession.sessionId);
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledOnce();
    expect(issueIdentityQueryConsentReceipt.mock.calls[0]?.[0].sessionId).toBe(retried.session.sessionId);
    expectKernelStartBoundToScope(
      vi.mocked(driver.startKernel).mock.calls[1] as unknown[],
      {
        projectId: store.getProject().projectId,
        experimentId: first.experimentId,
        sessionId: retried.session.sessionId,
        stationSnapshotId: "snapshot-a",
      },
    );
  });

  it("does not latch analysis confirmation into a later unconfirmed control Session", async () => {
    const { store, first, second, driver, issueIdentityQueryConsentReceipt, supervisor } = setup();
    const analysis = await supervisor.startExperiment({
      experimentId: second.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    });

    const control = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    expect(analysis.session.kernelMode).toBe("analysis");
    expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
    expect(vi.mocked(driver.checkStation).mock.calls).toEqual([[
      {
        projectId: store.getProject().projectId,
        experimentId: first.experimentId,
        sessionId: control.session.sessionId,
        stationSnapshotId: "snapshot-a",
      },
      undefined,
    ]]);
  });

  it("projects the pending frontend handshake durably while start is blocked", async () => {
    const { first, driver, supervisor } = setup();
    let attest!: () => void;
    vi.mocked(driver.waitForControlFrontend!).mockImplementationOnce(
      () => new Promise<void>((resolve) => { attest = resolve; }),
    );
    await supervisor.openProject();

    const starting = supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    await vi.waitFor(() => expect(supervisor.getStatus().controlFrontend).toMatchObject({
      phase: "required",
      experimentId: first.experimentId,
      controlKernelId: "control-kernel",
      notebookPath: first.mainNotebook,
    }));
    expect(supervisor.getStatus()).toMatchObject({ instrMcp: "connecting" });

    attest();
    const started = await starting;
    expect(started.runtime.controlFrontend?.phase).toBe("attested");
  });

  it("fails closed before Station reads when the consent frontend does not attest", async () => {
    const { store, first, driver, events, supervisor } = setup();
    vi.mocked(driver.waitForControlFrontend!).mockRejectedValueOnce(new Error("frontend attestation timed out"));
    vi.mocked(driver.stopKernel).mockImplementationOnce(async (_kernelId, options) => {
      if (options?.preserveSessionAuthority) return;
      const session = store.getProject().experiments
        .find((experiment) => experiment.experimentId === first.experimentId)
        ?.sessions.find((candidate) => candidate.status === "starting");
      if (session) store.updateSession(session.sessionId, { status: "stopped", endedAt: new Date().toISOString() });
    });
    await supervisor.openProject();

    await expect(supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })).rejects.toThrow(/attestation timed out/i);
    expect(driver.bindInstrMcp).toHaveBeenCalledOnce();
    expect(driver.checkStation).not.toHaveBeenCalled();
    expect(driver.stopKernel).toHaveBeenCalledWith("control-kernel", { preserveSessionAuthority: true });
    expect(store.getProject().experiments
      .find((experiment) => experiment.experimentId === first.experimentId)
      ?.sessions.at(-1)?.status).toBe("failed");
    expect(events).toContain("experiment.control.frontend.required");
    expect(events).not.toContain("experiment.control.frontend.attested");
    expect(events).not.toContain("station.health");
    expect(supervisor.getStatus()).toMatchObject({
      kernel: "stopped",
      instrMcp: "failed",
      agent: "stopped",
      controlFrontend: {
        phase: "failed",
        experimentId: first.experimentId,
        notebookPath: first.mainNotebook,
        failure: "attestation-failed",
      },
    });
  });

  it("reserves the public control slot before startKernel returns and rejects a concurrent control start", async () => {
    const projectPath = mkdtempSync(join(tmpdir(), "qdevbot-pre-start-kernel-control-race-"));
    roots.push(projectPath);
    const store = DesktopProjectStore.create(projectPath, "Pre-startKernel control race");
    const first = store.createExperiment({ name: "First control", stationSnapshotId: "snapshot-a" });
    const second = store.createExperiment({ name: "Second control", stationSnapshotId: "snapshot-a" });
    const driver = new LocalDesktopRuntimeDriver({ projectPath });
    const broker = driver.getDeviceWriteBroker();
    const supervisor = new DesktopLifecycleSupervisor(store, driver);
    vi.spyOn(driver, "startProjectServer").mockResolvedValue({ url: "http://127.0.0.1:8888/lab" });
    let markFirstStartKernelEntered!: () => void;
    const firstStartKernelEntered = new Promise<void>((resolve) => { markFirstStartKernelEntered = resolve; });
    let releaseFirstStartKernel!: () => void;
    const firstStartKernelMayReturn = new Promise<void>((resolve) => { releaseFirstStartKernel = resolve; });
    let startKernelCallCount = 0;
    const startKernel = vi.spyOn(driver, "startKernel").mockImplementation(async () => {
      startKernelCallCount += 1;
      if (startKernelCallCount === 1) {
        markFirstStartKernelEntered();
        await firstStartKernelMayReturn;
        return { kernelId: "first-authoritative-control-kernel" };
      }
      return { kernelId: "second-forbidden-control-kernel" };
    });
    const bindInstrMcp = vi.spyOn(driver, "bindInstrMcp").mockImplementation(async (kernelId) => {
      await broker.bindRuntime({ kernelId, mcpEndpoint: "http://127.0.0.1:8123/mcp" });
      return { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true };
    });
    const waitForControlFrontend = vi.spyOn(driver, "waitForControlFrontend").mockImplementation(async (kernelId) => {
      const status = broker.getStatus();
      await broker.setNormalWritesAuthorized(true, {
        expectedEpoch: status.epoch,
        expectedKernelId: kernelId,
      });
      return "attested";
    });
    vi.spyOn(driver, "checkStation").mockResolvedValue(healthy());

    await supervisor.openProject();
    const firstOutcomePromise = supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await firstStartKernelEntered;
    let secondSettledBeforeFirstRelease = false;
    const secondOutcomePromise = supervisor.startExperiment({
      experimentId: second.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    ).finally(() => {
      secondSettledBeforeFirstRelease = true;
    });
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    const observedSecondSettledBeforeFirstRelease = secondSettledBeforeFirstRelease;
    const observedBeforeFirstRelease = {
      bindCalls: bindInstrMcp.mock.calls.length,
      persistedSessions: store.getProject().experiments.flatMap((experiment) => experiment.sessions.map((session) => ({
        experimentId: experiment.experimentId,
        ...session,
      }))),
      startKernelCalls: startKernel.mock.calls.length,
    };
    releaseFirstStartKernel();
    const [firstOutcome, secondOutcome] = await Promise.all([firstOutcomePromise, secondOutcomePromise]);
    const experiments = store.getProject().experiments;
    const persistedSessions = experiments.flatMap((experiment) => experiment.sessions.map((session) => ({
      experimentId: experiment.experimentId,
      ...session,
    })));

    expect.soft(observedSecondSettledBeforeFirstRelease).toBe(true);
    expect.soft(observedBeforeFirstRelease.startKernelCalls).toBe(1);
    expect.soft(observedBeforeFirstRelease.bindCalls).toBe(0);
    expect.soft(observedBeforeFirstRelease.persistedSessions).toHaveLength(1);
    expect.soft(observedBeforeFirstRelease.persistedSessions[0]).toMatchObject({
      experimentId: first.experimentId,
      kernelMode: "control",
      status: "starting",
    });
    expect.soft(secondOutcome).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/already controls instruments/i),
    });
    expect.soft(firstOutcome).toMatchObject({
      status: "fulfilled",
      value: {
        session: { status: "running" },
        runtime: {
          controlExperimentId: first.experimentId,
          controlSessionId: expect.any(String),
        },
      },
    });
    expect.soft(startKernel).toHaveBeenCalledTimes(1);
    expect.soft(bindInstrMcp).toHaveBeenCalledTimes(1);
    expect.soft(bindInstrMcp).toHaveBeenCalledWith("first-authoritative-control-kernel", "snapshot-a");
    expect.soft(waitForControlFrontend).toHaveBeenCalledTimes(1);
    expect.soft(waitForControlFrontend).toHaveBeenCalledWith("first-authoritative-control-kernel", "snapshot-a");
    expect.soft(persistedSessions).toHaveLength(1);
    expect.soft(persistedSessions[0]).toMatchObject({
      experimentId: first.experimentId,
      kernelMode: "control",
      status: "running",
    });
    expect.soft(experiments.find((experiment) => experiment.experimentId === second.experimentId)?.sessions).toEqual([]);
    expect.soft(supervisor.getControlSession()).toEqual({
      experimentId: first.experimentId,
      sessionId: persistedSessions[0]?.sessionId,
    });
    expect.soft(broker.getStatus()).toMatchObject({
      writesRevoked: false,
      normalWritesAuthorized: true,
      boundKernelId: "first-authoritative-control-kernel",
      boundMcpEndpoint: "http://127.0.0.1:8123/mcp",
    });
  });

  it("rejects a concurrent control start while one real Jupyter startKernel Session Response remains pending", () => {
    try {
      execFileSync(
        process.execPath,
        [
          join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"),
          join(process.cwd(), "tests", "desktop", "fixtures", "pre-start-kernel-control-race-runtime.mts"),
        ],
        {
          cwd: process.cwd(),
          encoding: "utf8",
          stdio: "pipe",
          timeout: 300_000,
          env: {
            ...process.env,
            QDEVBOT_DESKTOP_PYTHON: suitePython(),
            PYTHONNOUSERSITE: "1",
          },
        },
      );
    } catch (error) {
      const command = error as { stdout?: string | Buffer; stderr?: string | Buffer };
      throw new Error([
        "Real Jupyter pre-startKernel race fixture failed.",
        `stdout: ${String(command.stdout ?? "")}`,
        `stderr: ${String(command.stderr ?? "")}`,
      ].join("\n"), { cause: error });
    }
  }, 305_000);

  it("waits for the eventual control kernel identity when E-stop wins before startKernel returns", async () => {
    const projectPath = mkdtempSync(join(tmpdir(), "qdevbot-estop-before-start-kernel-return-"));
    roots.push(projectPath);
    const store = DesktopProjectStore.create(projectPath, "E-stop before kernel identity");
    const experiment = store.createExperiment({ name: "Pending control", stationSnapshotId: "snapshot-a" });
    writeFrozenSimulatorSnapshot(projectPath, "snapshot-a");
    const sessionUpdates: Array<{ sessionId: string; status?: string; endedAt?: string }> = [];
    const updateSession = store.updateSession.bind(store);
    vi.spyOn(store, "updateSession").mockImplementation((sessionId, update) => {
      sessionUpdates.push({ sessionId, ...structuredClone(update) });
      return updateSession(sessionId, update);
    });
    const driver = new LocalDesktopRuntimeDriver({ projectPath });
    const broker = driver.getDeviceWriteBroker();
    const events: any[] = [];
    const supervisor = new DesktopLifecycleSupervisor(store, driver, (event) => events.push(event), 10);
    vi.spyOn(driver, "startProjectServer").mockResolvedValue({ url: "http://127.0.0.1:8888/lab" });
    let markStartKernelEntered!: () => void;
    const startKernelEntered = new Promise<void>((resolve) => { markStartKernelEntered = resolve; });
    let releaseStartKernel!: () => void;
    const startKernelMayReturn = new Promise<void>((resolve) => { releaseStartKernel = resolve; });
    const startKernel = vi.spyOn(driver, "startKernel").mockImplementation(async () => {
      markStartKernelEntered();
      await startKernelMayReturn;
      return { kernelId: "eventual-authoritative-control-kernel" };
    });
    const bindInstrMcp = vi.spyOn(driver, "bindInstrMcp").mockResolvedValue({
      url: "http://127.0.0.1:8123/mcp",
      transport: "http",
      local: true,
    });
    const waitForControlFrontend = vi.spyOn(driver, "waitForControlFrontend").mockResolvedValue("attested");
    const checkStation = vi.spyOn(driver, "checkStation").mockResolvedValue(healthy());
    const revokeDeviceWrites = vi.spyOn(driver, "revokeDeviceWrites");
    let markProviderEntered!: (operationId: string) => void;
    const providerEntered = new Promise<string>((resolve) => { markProviderEntered = resolve; });
    let releaseProvider!: () => void;
    const providerMayReturn = new Promise<void>((resolve) => { releaseProvider = resolve; });
    let markProviderReturned!: () => void;
    const providerReturned = new Promise<void>((resolve) => { markProviderReturned = resolve; });
    const requestEmergencyStop = vi.spyOn(driver, "requestEmergencyStop").mockImplementation(async (_snapshotId, options) => {
      markProviderEntered(options.operationId);
      await providerMayReturn;
      markProviderReturned();
      return {
        operationId: options.operationId,
        safe: true,
        safetyRuleId: "provider-first-pending-kernel-v1",
        finalReadbacks: { voltage: 0 },
        finalReadbackEvidence: [{
          instrument: "source",
          parameter: "voltage",
          value: 0,
          observedAt: new Date().toISOString(),
        }],
        stepResults: [
          { phase: "abort", stepId: "abort-source", status: "completed", detail: "source aborted" },
          { phase: "finalize", stepId: "zero-source", status: "completed", detail: "source zeroed" },
          { phase: "read-final", stepId: "read-final", status: "completed", detail: "source verified" },
        ],
      };
    });
    const settlementOrder: string[] = [];
    const stopKernel = vi.spyOn(driver, "stopKernel").mockImplementation(async (kernelId) => {
      settlementOrder.push(`stop:${kernelId}`);
    });

    await supervisor.openProject();
    const startOutcomePromise = supervisor.startExperiment({
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await startKernelEntered;
    const startingSession = store.getProject().experiments[0]!.sessions[0]!;
    let emergencySettled = false;
    const emergencyOutcomePromise = supervisor.emergencyStop(
      experiment.experimentId,
      "operator E-stop before startKernel returned an identity",
    ).then(
      (value) => ({ status: "fulfilled" as const, value }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    ).finally(() => {
      emergencySettled = true;
      settlementOrder.push("emergency-settled");
    });
    const providerOperationId = await providerEntered;
    const statusAtProviderDispatch = broker.getStatus();
    const revokeOrder = revokeDeviceWrites.mock.invocationCallOrder[0];
    const providerOrder = requestEmergencyStop.mock.invocationCallOrder[0];

    releaseProvider();
    await providerReturned;
    const providerCallPromise = requestEmergencyStop.mock.results[0]?.value;
    if (!(providerCallPromise instanceof Promise)) throw new Error("E-stop provider test double did not return its public Promise.");
    await providerCallPromise;
    await Promise.resolve();
    const updatesBeforeKernelIdentity = sessionUpdates.filter(({ sessionId }) => sessionId === startingSession.sessionId);
    const terminalUpdatesBeforeKernelIdentity = updatesBeforeKernelIdentity.filter(({ status }) => (
      status === "stopped" || status === "failed" || status === "interrupted" || status === "completed"
    ));
    expect.soft(emergencySettled).toBe(false);
    expect.soft(stopKernel).not.toHaveBeenCalled();
    expect.soft(terminalUpdatesBeforeKernelIdentity).toEqual([]);
    expect.soft(settlementOrder).toEqual([]);

    releaseStartKernel();
    const [startOutcome, emergencyOutcome] = await Promise.all([startOutcomePromise, emergencyOutcomePromise]);
    const beforeProjectCloseStopCalls = structuredClone(stopKernel.mock.calls);
    const finalRuntime = supervisor.getStatus();
    const finalControlSession = supervisor.getControlSession();
    const finalBroker = broker.getStatus();
    const finalSessions = store.getProject().experiments[0]!.sessions;
    await supervisor.closeProject();
    const afterProjectCloseStopCalls = structuredClone(stopKernel.mock.calls);
    const updatesForSession = sessionUpdates.filter(({ sessionId }) => sessionId === startingSession.sessionId);
    const terminalUpdates = updatesForSession.filter(({ status }) => (
      status === "stopped" || status === "failed" || status === "interrupted" || status === "completed"
    ));

    expect.soft(statusAtProviderDispatch).toMatchObject({
      writesRevoked: true,
      normalWritesAuthorized: false,
      operationId: providerOperationId,
    });
    expect.soft(revokeOrder).toBeLessThan(providerOrder!);
    expect.soft(startOutcome).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/stop|revok|emergency|fenc|cancel/i),
    });
    expect.soft(emergencyOutcome).toMatchObject({
      status: "fulfilled",
      value: {
        operationId: providerOperationId,
        session: { sessionId: startingSession.sessionId, status: "stopped", endedAt: expect.any(String) },
        runtime: {
          safetyLock: true,
          kernel: "stopped",
          instrMcp: "disconnected",
          agent: "stopped",
        },
      },
    });
    expect.soft(startKernel).toHaveBeenCalledTimes(1);
    expect.soft(bindInstrMcp).not.toHaveBeenCalled();
    expect.soft(waitForControlFrontend).not.toHaveBeenCalled();
    expect.soft(checkStation).not.toHaveBeenCalled();
    expect.soft(beforeProjectCloseStopCalls).toEqual([["eventual-authoritative-control-kernel"]]);
    expect.soft(afterProjectCloseStopCalls).toEqual(beforeProjectCloseStopCalls);
    expect.soft(settlementOrder).toEqual([
      "stop:eventual-authoritative-control-kernel",
      "emergency-settled",
    ]);
    expect.soft(updatesForSession).toEqual([{
      sessionId: startingSession.sessionId,
      status: "stopped",
      endedAt: expect.any(String),
    }]);
    expect.soft(terminalUpdates).toHaveLength(1);
    expect.soft(finalSessions).toEqual([expect.objectContaining({
      sessionId: startingSession.sessionId,
      status: "stopped",
      endedAt: expect.any(String),
    })]);
    expect.soft(finalRuntime).toMatchObject({
      safetyLock: true,
      kernel: "stopped",
      instrMcp: "disconnected",
      agent: "stopped",
    });
    expect.soft(finalRuntime).not.toHaveProperty("controlExperimentId");
    expect.soft(finalRuntime).not.toHaveProperty("controlSessionId");
    expect.soft(finalRuntime).not.toHaveProperty("controlFrontend");
    expect.soft(finalControlSession).toBeNull();
    expect.soft(finalBroker).toMatchObject({
      writesRevoked: true,
      normalWritesAuthorized: false,
      operationId: providerOperationId,
    });
    expect.soft(events.some(({ eventType }) => eventType === "experiment.control.frontend.required")).toBe(false);
    expect.soft(events.some(({ eventType }) => eventType === "experiment.control.frontend.attested")).toBe(false);
    expect.soft(events.some(({ eventType }) => eventType === "station.health")).toBe(false);
    expect.soft(events.some(({ eventType }) => eventType === "experiment.control.ready")).toBe(false);
  });

  it("releases an E-stop claim and the pending control reservation when startKernel rejects without an identity", async () => {
    vi.useFakeTimers();
    try {
      const { store, first, driver, events, supervisor } = setup();
      const sessionUpdates: Array<{ sessionId: string; status?: string; endedAt?: string }> = [];
      const updateSession = store.updateSession.bind(store);
      vi.spyOn(store, "updateSession").mockImplementation((sessionId, update) => {
        sessionUpdates.push({ sessionId, ...structuredClone(update) });
        return updateSession(sessionId, update);
      });
      let markKernelEntered!: () => void;
      const kernelEntered = new Promise<void>((resolve) => { markKernelEntered = resolve; });
      let rejectKernel!: (error: Error) => void;
      const firstKernel = new Promise<{ kernelId: string }>((_resolve, reject) => { rejectKernel = reject; });
      vi.mocked(driver.startKernel)
        .mockImplementationOnce(async () => {
          markKernelEntered();
          return firstKernel;
        })
        .mockResolvedValueOnce({ kernelId: "fresh-control-after-recovery" });
      let markProviderDispatched!: (operationId: string) => void;
      const providerDispatched = new Promise<string>((resolve) => { markProviderDispatched = resolve; });
      vi.mocked(driver.requestEmergencyStop).mockImplementationOnce(async (_snapshotId, options) => {
        markProviderDispatched(options.operationId);
        return {
          operationId: options.operationId,
          safe: true,
          safetyRuleId: "rejecting-kernel-estop-v1",
          finalReadbacks: { voltage: 0 },
        };
      });

      await supervisor.openProject();
      const start = supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      }).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
      );
      await kernelEntered;
      const startingSession = store.getProject().experiments[0]!.sessions[0]!;
      let emergencySettled = false;
      const emergency = supervisor.emergencyStop(first.experimentId, "kernel creation rejected").then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
      ).finally(() => { emergencySettled = true; });
      const operationId = await providerDispatched;
      rejectKernel(new Error("kernel launcher rejected before identity"));
      await vi.advanceTimersByTimeAsync(0);
      expect.soft(emergencySettled, "a rejected kernel identity must not consume the 30000ms cleanup budget").toBe(true);
      await vi.advanceTimersByTimeAsync(29_999);
      const [startOutcome, emergencyOutcome] = await Promise.all([start, emergency]);
      const updatesForStartingSession = sessionUpdates.filter(({ sessionId }) => (
        sessionId === startingSession.sessionId
      ));
      const claimPath = join(store.projectPath, ".qdevbot", "safety-operation.claim");
      const eventsBeforeRecovery = [...events];

      expect.soft(startOutcome).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/kernel launcher rejected before identity/i),
      });
      expect.soft(emergencyOutcome).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/kernel|identity|cleanup|creation failed/i),
      });
      expect.soft(existsSync(claimPath), "the settled E-stop must release its cross-process operation claim").toBe(false);
      expect.soft(supervisor.getControlSession(), "the failed pending control must not remain publicly reserved").toBeNull();
      expect.soft(updatesForStartingSession, "the rejecting start may persist exactly one legal terminal transition").toEqual([{
        sessionId: startingSession.sessionId,
        status: expect.stringMatching(/^(?:failed|stopped)$/),
        endedAt: expect.any(String),
      }]);
      expect.soft(vi.mocked(driver.stopKernel).mock.calls, "no empty kernel identity may reach runtime cleanup").toEqual([]);
      expect.soft(vi.mocked(driver.bindInstrMcp)).not.toHaveBeenCalled();
      expect.soft(vi.mocked(driver.waitForControlFrontend!)).not.toHaveBeenCalled();
      expect.soft(eventsBeforeRecovery).not.toContain("experiment.control.frontend.required");
      expect.soft(eventsBeforeRecovery).not.toContain("experiment.control.frontend.attested");
      expect.soft(eventsBeforeRecovery).not.toContain("experiment.control.ready");
      expect.soft(supervisor.getSafetyState()).toMatchObject({
        safetyLock: true,
        lastFailure: { operationId, kind: "emergency-stop" },
      });

      await expect(supervisor.resolveSafetyLock(first.experimentId, true)).resolves.toMatchObject({
        safety: { safetyLock: false },
      });
      const fresh = await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      }).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
      );
      expect.soft(fresh).toMatchObject({
        status: "fulfilled",
        value: {
          session: { status: "running" },
          runtime: { controlExperimentId: first.experimentId, kernel: "ready" },
        },
      });
      expect.soft(vi.mocked(driver.startKernel)).toHaveBeenCalledTimes(2);
      expect.soft(vi.mocked(driver.bindInstrMcp)).toHaveBeenCalledOnce();
      expect.soft(vi.mocked(driver.bindInstrMcp)).toHaveBeenCalledWith("fresh-control-after-recovery", "snapshot-a");
      await supervisor.closeProject(true);
      expect.soft(sessionUpdates.filter(({ sessionId }) => sessionId === startingSession.sessionId))
        .toEqual(updatesForStartingSession);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("times out E-stop at the cleanup deadline while quarantining a never-settling late kernel identity", async () => {
    vi.useFakeTimers();
    try {
      const { store, first, driver, events, supervisor } = setup();
      const sessionUpdates: Array<{ sessionId: string; status?: string; endedAt?: string }> = [];
      const updateSession = store.updateSession.bind(store);
      vi.spyOn(store, "updateSession").mockImplementation((sessionId, update) => {
        sessionUpdates.push({ sessionId, ...structuredClone(update) });
        return updateSession(sessionId, update);
      });
      let markKernelEntered!: () => void;
      const kernelEntered = new Promise<void>((resolve) => { markKernelEntered = resolve; });
      let releaseLateKernel!: () => void;
      const lateKernelMayReturn = new Promise<void>((resolve) => { releaseLateKernel = resolve; });
      vi.mocked(driver.startKernel)
        .mockImplementationOnce(async () => {
          markKernelEntered();
          await lateKernelMayReturn;
          return { kernelId: "late-quarantined-control-kernel" };
        })
        .mockResolvedValueOnce({ kernelId: "fresh-control-after-late-quarantine" });
      let markProviderReturned!: (operationId: string) => void;
      const providerReturned = new Promise<string>((resolve) => { markProviderReturned = resolve; });
      vi.mocked(driver.requestEmergencyStop).mockImplementationOnce(async (_snapshotId, options) => {
        markProviderReturned(options.operationId);
        return {
          operationId: options.operationId,
          safe: true,
          safetyRuleId: "bounded-pending-kernel-estop-v1",
          finalReadbacks: { voltage: 0 },
        };
      });
      let markLateKernelStopEntered!: () => void;
      const lateKernelStopEntered = new Promise<void>((resolve) => { markLateKernelStopEntered = resolve; });
      let releaseLateKernelStop!: () => void;
      const lateKernelStopMayComplete = new Promise<void>((resolve) => { releaseLateKernelStop = resolve; });
      let markLateKernelStopped!: () => void;
      const lateKernelStopped = new Promise<void>((resolve) => { markLateKernelStopped = resolve; });
      vi.mocked(driver.stopKernel).mockImplementation(async (kernelId) => {
        if (kernelId !== "late-quarantined-control-kernel") return;
        markLateKernelStopEntered();
        await lateKernelStopMayComplete;
        markLateKernelStopped();
      });

      await supervisor.openProject();
      const start = supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      }).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
      );
      await kernelEntered;
      const startingSession = store.getProject().experiments[0]!.sessions[0]!;
      let emergencySettled = false;
      let deadlineOutcome: unknown;
      const emergency = supervisor.emergencyStop(first.experimentId, "never-settling kernel creation").then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
      ).then((outcome) => {
        deadlineOutcome = outcome;
        return outcome;
      }).finally(() => { emergencySettled = true; });
      const operationId = await providerReturned;
      await vi.advanceTimersByTimeAsync(29_999);
      expect.soft(emergencySettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const settledAtExactDeadline = emergencySettled;
      const claimPresentAtDeadline = existsSync(join(store.projectPath, ".qdevbot", "safety-operation.claim"));
      const safetyAtDeadline = supervisor.getSafetyState();
      const recoveryWhileUnresolved = await supervisor.resolveSafetyLock(first.experimentId, true).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
      );

      releaseLateKernel();
      await lateKernelStopEntered;
      const updatesAtStopEntry = structuredClone(
        sessionUpdates.filter(({ sessionId }) => sessionId === startingSession.sessionId),
      );
      const recoveryAtStopEntry = await supervisor.resolveSafetyLock(first.experimentId, true).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
      );
      expect.soft(recoveryAtStopEntry, "late identity quarantine remains authoritative when stopKernel first enters")
        .toMatchObject({
          status: "rejected",
          error: expect.stringMatching(/kernel|pending|quarantine|cleanup|unresolved|safety|stop/i),
        });
      for (let microtask = 0; microtask < 6; microtask += 1) await Promise.resolve();
      for (let turn = 0; turn < 2; turn += 1) {
        let immediateRan = false;
        const immediate = new Promise<void>((resolveImmediate) => {
          setImmediate(() => { immediateRan = true; resolveImmediate(); });
        });
        await vi.advanceTimersByTimeAsync(0);
        await immediate;
        expect.soft(immediateRan, `late stop barrier setImmediate turn ${turn + 1} completed`).toBe(true);
      }
      const recoveryAfterQueuedTurns = await supervisor.resolveSafetyLock(first.experimentId, true).then(
        (value) => ({ status: "fulfilled" as const, value }),
        (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
      );
      expect.soft(recoveryAfterQueuedTurns, "queued microtasks/immediates cannot clear quarantine before stop completion")
        .toMatchObject({
          status: "rejected",
          error: expect.stringMatching(/kernel|pending|quarantine|cleanup|unresolved|safety|stop/i),
        });
      expect.soft(sessionUpdates.filter(({ sessionId }) => sessionId === startingSession.sessionId))
        .toEqual(updatesAtStopEntry);
      expect.soft(vi.mocked(driver.stopKernel).mock.calls.filter(([kernelId]) => kernelId === "late-quarantined-control-kernel"))
        .toEqual([["late-quarantined-control-kernel"]]);
      releaseLateKernelStop();
      await lateKernelStopped;
      const [startOutcome, emergencyOutcome] = await Promise.all([start, emergency]);
      const updatesBeforeClose = sessionUpdates.filter(({ sessionId }) => sessionId === startingSession.sessionId);
      const lateStopCallsBeforeRecovery = vi.mocked(driver.stopKernel).mock.calls
        .filter(([kernelId]) => kernelId === "late-quarantined-control-kernel");

      expect.soft(settledAtExactDeadline, "E-stop must settle at exactly its existing 30000ms cleanup bound").toBe(true);
      expect.soft(deadlineOutcome).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/kernel|identity|cleanup|timed out/i),
      });
      expect.soft(claimPresentAtDeadline, "a timed-out E-stop must release the cross-process claim").toBe(false);
      expect.soft(safetyAtDeadline).toMatchObject({
        safetyLock: true,
        lastFailure: {
          operationId,
          kind: "emergency-stop",
          stepResults: expect.arrayContaining([
            expect.objectContaining({ phase: "cleanup", stepId: "control-kernel-stop", status: "timed-out" }),
          ]),
        },
      });
      expect.soft(recoveryWhileUnresolved).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/kernel|pending|quarantine|cleanup|unresolved|safety/i),
      });
      expect.soft(startOutcome).toMatchObject({
        status: "rejected",
        error: expect.stringMatching(/stop|revok|emergency|fenc|cancel/i),
      });
      expect.soft(emergencyOutcome).toMatchObject({ status: "rejected" });
      expect.soft(lateStopCallsBeforeRecovery).toEqual([["late-quarantined-control-kernel"]]);
      expect.soft(vi.mocked(driver.stopKernel).mock.calls.some(([kernelId]) => kernelId === "")).toBe(false);
      expect.soft(vi.mocked(driver.bindInstrMcp)).not.toHaveBeenCalled();
      expect.soft(vi.mocked(driver.waitForControlFrontend!)).not.toHaveBeenCalled();
      expect.soft(events).not.toContain("experiment.control.frontend.required");
      expect.soft(events).not.toContain("experiment.control.frontend.attested");
      expect.soft(events).not.toContain("experiment.control.ready");
      expect.soft(updatesBeforeClose, "late quarantine may persist exactly one legal terminal transition").toEqual([{
        sessionId: startingSession.sessionId,
        status: expect.stringMatching(/^(?:failed|stopped)$/),
        endedAt: expect.any(String),
      }]);
      expect.soft(supervisor.getControlSession()).toBeNull();

      await expect(supervisor.resolveSafetyLock(first.experimentId, true)).resolves.toMatchObject({
        safety: { safetyLock: false },
      });
      const fresh = await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });
      expect.soft(fresh).toMatchObject({
        session: { status: "running" },
        runtime: { controlExperimentId: first.experimentId, kernel: "ready" },
      });
      await supervisor.closeProject(true);
      const updatesAfterClose = sessionUpdates.filter(({ sessionId }) => sessionId === startingSession.sessionId);
      expect.soft(updatesAfterClose).toEqual(updatesBeforeClose);
      expect.soft(vi.mocked(driver.stopKernel).mock.calls.filter(([kernelId]) => kernelId === "late-quarantined-control-kernel"))
        .toHaveLength(1);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("rejects a second control experiment until the active one is stopped", async () => {
    const { first, second, supervisor } = setup();
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    await expect(supervisor.startExperiment({
      experimentId: second.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })).rejects.toThrow(/already controls instruments/i);
  });

  it("starts confirmed analysis kernels without Station or InstrMCP binding", async () => {
    const { first, second, driver, supervisor } = setup();
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    await expect(supervisor.startExperiment({
      experimentId: second.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })).rejects.toThrow(/confirmation/i);
    const analysis = await supervisor.startExperiment({
      experimentId: second.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmConcurrentAnalysis: true,
    });

    expect(analysis.session.kernelMode).toBe("analysis");
    expect(driver.bindInstrMcp).toHaveBeenCalledTimes(1);
    expect(driver.checkStation).toHaveBeenCalledTimes(1);
  });

  it("stops one analysis Session without tearing down concurrent control", async () => {
    const { first, second, driver, eventEnvelopes, supervisor } = setup();
    await supervisor.openProject();
    const control = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    const analysis = await supervisor.startExperiment({
      experimentId: second.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmConcurrentAnalysis: true,
    });

    const stopped = await supervisor.stopAnalysisSession(analysis.session.sessionId, "exit");

    expect(stopped.session).toMatchObject({ status: "stopped", endedAt: expect.any(String) });
    expect(driver.stopKernel).toHaveBeenCalledWith("analysis-kernel");
    expect(driver.runSafetyFinalization).not.toHaveBeenCalled();
    expect(supervisor.getControlSession()).toEqual({
      experimentId: first.experimentId,
      sessionId: control.session.sessionId,
    });
    expect(supervisor.getStatus()).toMatchObject({
      controlExperimentId: first.experimentId,
      kernel: "ready",
      instrMcp: "connected",
    });
    expect(eventEnvelopes.find((event) => (
      event.eventType === "experiment.stopped" && event.sessionId === analysis.session.sessionId
    ))).toMatchObject({
      experimentId: second.experimentId,
      payload: { source: "exit", safetyFinalization: "not-required" },
    });
  });

  it("records a failed analysis Session when its kernel cannot be stopped", async () => {
    const { store, first, driver, eventEnvelopes, supervisor } = setup();
    await supervisor.openProject();
    const analysis = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "analysis",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    vi.mocked(driver.stopKernel).mockRejectedValueOnce(new Error("kernel did not exit"));

    await expect(supervisor.stopAnalysisSession(analysis.session.sessionId, "exit"))
      .rejects.toThrow(/kernel did not exit/i);

    expect(store.getProject().experiments[0].sessions.find(
      (session) => session.sessionId === analysis.session.sessionId,
    )).toMatchObject({ status: "failed", endedAt: expect.any(String) });
    expect(supervisor.getStatus()).toMatchObject({ kernel: "stopped", agent: "stopped" });
    expect(eventEnvelopes).toEqual(expect.arrayContaining([
      expect.objectContaining({
        eventType: "runtime.failed",
        sessionId: analysis.session.sessionId,
        payload: expect.objectContaining({ component: "analysis-kernel-stop" }),
      }),
      expect.objectContaining({
        eventType: "experiment.stopped",
        sessionId: analysis.session.sessionId,
        payload: expect.objectContaining({ taskStatus: expect.stringContaining("kernel did not exit") }),
      }),
    ]));
  });

  it("blocks hardware execution after a failed health check", async () => {
    const health = healthy();
    health.endpointStatus = "unreachable";
    health.failures = ["InstrMCP unavailable"];
    const { first, driver, supervisor } = setup(health);
    await supervisor.openProject();

    await expect(supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })).rejects.toThrow(/health check/i);
    expect(driver.startKernel).toHaveBeenCalledOnce();
    expect(driver.bindInstrMcp).toHaveBeenCalledOnce();
    expect(driver.stopKernel).toHaveBeenCalledWith("control-kernel", { preserveSessionAuthority: true });
    expect(supervisor.getStatus()).toMatchObject({
      agent: "stopped",
      kernel: "stopped",
      instrMcp: "failed",
    });
  });

  it("fails closed when a fresh declared readback is outside validator bounds", async () => {
    const health = healthy();
    health.instruments[0] = {
      ...health.instruments[0]!,
      status: "degraded",
      readings: { voltage: 1.5 },
      limits: { "voltage.min": -1, "voltage.max": 1 },
      error: "Live value outside declared bounds: voltage=1.5 (expected -1…1).",
    };
    const { store, first, driver, events, supervisor } = setup(health);
    await supervisor.openProject();

    await expect(supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })).rejects.toThrow(/health check/i);

    expect(driver.stopKernel).toHaveBeenCalledWith("control-kernel", { preserveSessionAuthority: true });
    expect(supervisor.getStatus()).toMatchObject({ agent: "stopped", kernel: "stopped", instrMcp: "failed" });
    expect(store.getProject().experiments[0]!.sessions.at(-1)).toMatchObject({ status: "failed", endedAt: expect.any(String) });
    expect(events).not.toContain("experiment.control.ready");
  });

  it("enters safety-state-unknown when finalization fails", async () => {
    const { store, first, driver, events, supervisor } = setup();
    vi.mocked(driver.runSafetyFinalization).mockRejectedValueOnce(new Error("source did not reach zero"));
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    const result = await supervisor.stopExperiment(first.experimentId, "user");
    expect(result.runtime.safetyLock).toBe(true);
    expect(events).toContain("runtime.failed");
    expect(events).toContain("experiment.stopped");
    const restarted = new DesktopLifecycleSupervisor(store, driver);
    expect(restarted.getStatus().safetyLock).toBe(true);
  });

  it("preserves a Session already stopped by the backend when safety finalization fails", async () => {
    const { store, first, driver, events, supervisor } = setup();
    vi.mocked(driver.requestGracefulStop).mockImplementationOnce(async () => {
      const session = store.getProject().experiments[0]!.sessions.at(-1)!;
      store.updateSession(session.sessionId, {
        status: "stopped",
        endedAt: "2026-08-12T12:00:00.000Z",
      });
      return { taskStatus: "stopped" };
    });
    vi.mocked(driver.runSafetyFinalization).mockRejectedValueOnce(new Error("final readback authority mismatch"));
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    await expect(supervisor.stopExperiment(first.experimentId, "user")).resolves.toMatchObject({
      session: { status: "stopped", endedAt: "2026-08-12T12:00:00.000Z" },
      runtime: { safetyLock: true, kernel: "stopped", instrMcp: "disconnected" },
    });
    expect(events).toContain("runtime.failed");
    expect(events).toContain("experiment.stopped");
  });

  it.each([
    { status: "failed" as const, stepId: "preserve-source", detail: "provider refused declared bias" },
    { status: "timed-out" as const, stepId: "zero-source", detail: "source finalization deadline exceeded" },
  ])("persists structured ordinary-Stop evidence when provider finalization is $status", async (failure) => {
    const { store, first, driver, supervisor } = setup();
    const provider: DesktopStationSafetyProvider = {
      providerId: SIMULATED_STATION_PROVIDER_ID,
      providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
      checkHealth: vi.fn(async () => ({ healthy: false, readbacks: [] })),
      abort: vi.fn(async (operationId: string) => ({ operationId, steps: [] })),
      finalize: vi.fn(async (operationId: string) => ({
        operationId,
        steps: [{ stepId: failure.stepId, status: failure.status, detail: failure.detail }],
      })),
      readFinal: vi.fn(async (operationId: string) => ({
        operationId,
        safe: false,
        ruleId: "failed-finalization-v1",
        readbacks: [],
      })),
    };
    const realRuntimeDriver = localDriverWithRegisteredProvider(store.projectPath, provider);
    vi.mocked(driver.runSafetyFinalization).mockImplementation((stationSnapshotId, options) => (
      realRuntimeDriver.runSafetyFinalization(stationSnapshotId, options)
    ));
    vi.mocked(driver.verifySafetyState).mockResolvedValueOnce({
      safe: false,
      failedInstruments: ["source"],
      readbacks: { "source.voltage": 0.4 },
    });
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    const result = await supervisor.stopExperiment(first.experimentId);
    const operationId = vi.mocked(provider.finalize).mock.calls[0]?.[0];
    const expectedEvidence = [{
      phase: "finalize",
      stepId: failure.stepId,
      status: failure.status,
      detail: failure.detail,
    }];

    expect(operationId).toEqual(expect.any(String));
    expect(provider.finalize).toHaveBeenCalledWith(operationId, false);
    expect(provider.readFinal).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      session: { status: "failed", endedAt: expect.any(String) },
      runtime: { safetyLock: true, kernel: "stopped", instrMcp: "disconnected" },
    });
    const persistedSafety = JSON.parse(readFileSync(
      join(store.projectPath, ".qdevbot", "safety-state.json"),
      "utf8",
    ));
    expect(persistedSafety).toEqual({
      schemaVersion: 1,
      safetyLock: true,
      lastFailure: {
        occurredAt: expect.any(String),
        summary: `Station safety finalization failed at ${failure.stepId}: ${failure.detail}.`,
        experimentId: first.experimentId,
        operationId,
        kind: "safety-finalization",
        failedInstruments: ["source"],
        lastReadings: { "source.voltage": 0.4 },
        stepResults: expectedEvidence,
      },
    });
    expect(supervisor.getSafetyState()).toEqual({
      safetyLock: true,
      lastFailure: persistedSafety.lastFailure,
    });
    const operationEntries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as {
        operationId: string;
        phase: string;
        details?: { summary?: string; stepResults?: unknown };
      })
      .filter((entry) => entry.operationId === operationId);
    expect(operationEntries.map((entry) => entry.phase)).toEqual(["before-send", "sent", "failed"]);
    expect(operationEntries.at(-1)?.details).toEqual({
      summary: `Station safety finalization failed at ${failure.stepId}: ${failure.detail}.`,
      stepResults: expectedEvidence,
    });
  });

  it("persists operationId before dispatch and records a completed finalization", async () => {
    const { store, first, driver, supervisor } = setup();
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    await supervisor.stopExperiment(first.experimentId);
    const call = vi.mocked(driver.runSafetyFinalization).mock.calls[0];
    expect(call[0]).toBe("snapshot-a");
    expect(call[1]).toMatchObject({ preserveDeclaredState: false, operationId: expect.any(String) });
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { operationId: string; phase: string });
    expect(entries.map((entry) => entry.phase)).toEqual(["before-send", "sent", "result-received", "committed"]);
    expect(new Set(entries.map((entry) => entry.operationId))).toEqual(new Set([call[1].operationId]));
    expect(vi.mocked(driver.requestGracefulStop).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(driver.runSafetyFinalization).mock.invocationCallOrder[0]);
    expect(vi.mocked(driver.runSafetyFinalization).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(driver.stopKernel).mock.invocationCallOrder[0]);
  });

  it("keeps ordinary Stop fenced through proven kernel cleanup and reauthorizes only after a fresh control frontend attests", async () => {
    const { first, driver, eventEnvelopes, supervisor } = setup();
    const authority = { epoch: 1, writesRevoked: false, normalWritesAuthorized: false };
    let controlKernelSequence = 0;
    const frontendAttestations: Array<{ kernelId: string; stationSnapshotId: string }> = [];
    vi.mocked(driver.startKernel).mockImplementation(async (_projectPath, _experimentId, mode) => ({
      kernelId: mode === "control" ? `control-kernel-${++controlKernelSequence}` : "analysis-kernel",
    }));
    const acquireLease = (source: string) => {
      if (authority.writesRevoked) throw new Error(`${source}: normal writes are revoked`);
      const epoch = authority.epoch;
      return {
        async dispatch(action: () => Promise<void>): Promise<void> {
          if (authority.writesRevoked || !authority.normalWritesAuthorized || authority.epoch !== epoch) {
            throw new Error(`${source}: normal write lease is unauthorized, revoked, or stale`);
          }
          await action();
          if (authority.writesRevoked || !authority.normalWritesAuthorized || authority.epoch !== epoch) {
            throw new Error(`${source}: normal write dispatch crossed an unauthorized, revoked, or stale epoch`);
          }
        },
      };
    };
    vi.mocked(driver.waitForControlFrontend).mockImplementation(async (kernelId, stationSnapshotId) => {
      frontendAttestations.push({ kernelId, stationSnapshotId });
      authority.normalWritesAuthorized = true;
      return "attested";
    });
    vi.mocked(driver.revokeDeviceWrites!).mockImplementation(async () => {
      authority.epoch += 1;
      authority.writesRevoked = true;
      authority.normalWritesAuthorized = false;
    });

    let releaseFinalization!: () => void;
    let markFinalizationStarted!: () => void;
    const finalizationStarted = new Promise<void>((resolve) => { markFinalizationStarted = resolve; });
    const finalizationMayReturn = new Promise<void>((resolve) => { releaseFinalization = resolve; });
    vi.mocked(driver.runSafetyFinalization).mockImplementationOnce(async () => {
      markFinalizationStarted();
      await finalizationMayReturn;
      return { finalReadbacks: { voltage: 0 } };
    });

    let recordFirstPostProviderAction!: (action: "kernel-stop" | "recover") => void;
    let firstActionRecorded = false;
    const firstPostProviderAction = new Promise<"kernel-stop" | "recover">((resolve) => {
      recordFirstPostProviderAction = (action) => {
        if (firstActionRecorded) return;
        firstActionRecorded = true;
        resolve(action);
      };
    });
    let releaseKernelCleanup!: () => void;
    const kernelCleanupMayFinish = new Promise<void>((resolve) => { releaseKernelCleanup = resolve; });
    let kernelStopRequested = false;
    vi.mocked(driver.stopKernel).mockImplementationOnce(async () => {
      kernelStopRequested = true;
      authority.normalWritesAuthorized = false;
      recordFirstPostProviderAction("kernel-stop");
      await kernelCleanupMayFinish;
    });
    const recoverySnapshots: Array<{
      normalWritesAuthorized: boolean;
      writesRevoked: boolean;
      kernelStopRequested: boolean;
    }> = [];
    vi.mocked(driver.recoverDeviceWrites!).mockImplementationOnce(async () => {
      recoverySnapshots.push({
        normalWritesAuthorized: authority.normalWritesAuthorized,
        writesRevoked: authority.writesRevoked,
        kernelStopRequested,
      });
      recordFirstPostProviderAction("recover");
      authority.epoch += 1;
      authority.writesRevoked = false;
    });

    await supervisor.openProject();
    const firstStart = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    expect(firstStart.runtime.controlFrontend).toMatchObject({ phase: "attested", controlKernelId: "control-kernel-1" });
    expect(frontendAttestations).toEqual([{ kernelId: "control-kernel-1", stationSnapshotId: "snapshot-a" }]);
    expect(authority).toMatchObject({ writesRevoked: false, normalWritesAuthorized: true });
    const preStopLease = acquireLease("pre-stop-writer");
    let writeProof = 0;
    await preStopLease.dispatch(async () => { writeProof = 1; });

    const stopping = supervisor.stopExperiment(first.experimentId);
    await finalizationStarted;
    expect(authority).toMatchObject({ writesRevoked: true, normalWritesAuthorized: false });
    await expect(preStopLease.dispatch(async () => { writeProof = 2; })).rejects.toThrow(/revok|stale|unauthor/i);
    expect(() => acquireLease("provider-pending-new-writer")).toThrow(/revok/i);
    releaseFinalization();
    try {
      expect(await firstPostProviderAction).toBe("kernel-stop");
      expect(kernelStopRequested).toBe(true);
      expect(authority).toMatchObject({ writesRevoked: true, normalWritesAuthorized: false });
      expect(recoverySnapshots).toEqual([]);
      expect(supervisor.getStatus().safetyLock).toBe(true);
      await expect(preStopLease.dispatch(async () => { writeProof = 3; })).rejects.toThrow(/revok|stale|unauthor/i);
      expect(() => acquireLease("kernel-cleanup-pending-new-writer")).toThrow(/revok/i);

      releaseKernelCleanup();
      const stopped = await stopping;
      expect(stopped).toMatchObject({ session: { status: "stopped" }, runtime: { safetyLock: false, kernel: "stopped" } });
      expect(recoverySnapshots).toEqual([{
        normalWritesAuthorized: false,
        writesRevoked: true,
        kernelStopRequested: true,
      }]);
      expect(authority).toMatchObject({ writesRevoked: false, normalWritesAuthorized: false });
      await expect(preStopLease.dispatch(async () => { writeProof = 4; })).rejects.toThrow(/revok|stale|unauthor/i);
      const stoppedLease = acquireLease("post-stop-pre-attestation-writer");
      await expect(stoppedLease.dispatch(async () => { writeProof = 5; })).rejects.toThrow(/revok|stale|unauthor/i);
      expect(writeProof).toBe(1);

      const freshStart = await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });
      const freshSessionId = freshStart.session.sessionId;
      expect(freshStart.runtime.controlFrontend).toEqual({
        phase: "attested",
        experimentId: first.experimentId,
        sessionId: freshSessionId,
        controlKernelId: "control-kernel-2",
        jupyterLabUrl: "http://127.0.0.1:8888/lab",
        notebookPath: first.mainNotebook,
      });
      expect(eventEnvelopes.filter((event) => event.eventType === "experiment.control.frontend.attested").at(-1)).toMatchObject({
        sessionId: freshSessionId,
        experimentId: first.experimentId,
        payload: {
          experimentId: first.experimentId,
          sessionId: freshSessionId,
          controlKernelId: "control-kernel-2",
        },
      });
      expect(frontendAttestations).toEqual([
        { kernelId: "control-kernel-1", stationSnapshotId: "snapshot-a" },
        { kernelId: "control-kernel-2", stationSnapshotId: "snapshot-a" },
      ]);
      expect(authority).toMatchObject({ writesRevoked: false, normalWritesAuthorized: true });
      const freshAttestedLease = acquireLease("fresh-attested-writer");
      await freshAttestedLease.dispatch(async () => { writeProof = 6; });
      expect(writeProof).toBe(6);
    } finally {
      releaseFinalization();
      releaseKernelCleanup();
      await stopping.catch(() => undefined);
    }
  });

  it("keeps ordinary Stop locked and write-fenced when control-kernel cleanup fails", async () => {
    const { first, driver, supervisor } = setup();
    const authority = { writesRevoked: false, normalWritesAuthorized: false };
    vi.mocked(driver.waitForControlFrontend).mockImplementation(async () => {
      authority.normalWritesAuthorized = true;
      return "attested";
    });
    vi.mocked(driver.revokeDeviceWrites!).mockImplementation(async () => {
      authority.writesRevoked = true;
    });
    vi.mocked(driver.stopKernel).mockImplementationOnce(async () => {
      authority.normalWritesAuthorized = false;
      throw new Error("control kernel cleanup failed");
    });
    vi.mocked(driver.recoverDeviceWrites!).mockImplementation(async () => {
      authority.writesRevoked = false;
    });
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    const stopped = await supervisor.stopExperiment(first.experimentId);

    expect(stopped).toMatchObject({
      session: { status: "failed" },
      runtime: { safetyLock: true, kernel: "failed", instrMcp: "failed" },
    });
    expect(driver.recoverDeviceWrites).not.toHaveBeenCalled();
    expect(authority).toEqual({ writesRevoked: true, normalWritesAuthorized: false });
    expect(supervisor.getSafetyState()).toMatchObject({
      safetyLock: true,
      lastFailure: {
        kind: "safety-finalization",
        stepResults: expect.arrayContaining([
          expect.objectContaining({ phase: "cleanup", stepId: "control-kernel-stop", status: "failed" }),
        ]),
      },
    });
  });

  it("bounds ordinary Stop kernel cleanup at 30000ms and leaves writes fenced on timeout", async () => {
    vi.useFakeTimers();
    const { first, driver, supervisor } = setup();
    const authority = { writesRevoked: false, normalWritesAuthorized: false };
    let releaseKernelCleanup!: () => void;
    const kernelCleanupMayFinish = new Promise<void>((resolve) => { releaseKernelCleanup = resolve; });
    vi.mocked(driver.waitForControlFrontend).mockImplementation(async () => {
      authority.normalWritesAuthorized = true;
      return "attested";
    });
    vi.mocked(driver.revokeDeviceWrites!).mockImplementation(async () => {
      authority.writesRevoked = true;
    });
    vi.mocked(driver.stopKernel).mockImplementationOnce(async () => {
      authority.normalWritesAuthorized = false;
      await kernelCleanupMayFinish;
    });
    vi.mocked(driver.recoverDeviceWrites!).mockImplementation(async () => {
      authority.writesRevoked = false;
    });
    let settled = false;
    let stopped: Awaited<ReturnType<typeof supervisor.stopExperiment>> | undefined;
    try {
      await supervisor.openProject();
      await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });
      const pendingStop = supervisor.stopExperiment(first.experimentId);
      void pendingStop.then((result) => {
        stopped = result;
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(29_999);
      expect(settled).toBe(false);
      expect(authority).toEqual({ writesRevoked: true, normalWritesAuthorized: false });
      expect(driver.recoverDeviceWrites).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(true);
      expect(stopped).toMatchObject({
        session: { status: "failed" },
        runtime: { safetyLock: true, kernel: "failed", instrMcp: "failed" },
      });
      expect(driver.recoverDeviceWrites).not.toHaveBeenCalled();
      expect(authority).toEqual({ writesRevoked: true, normalWritesAuthorized: false });
    } finally {
      releaseKernelCleanup();
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });


  it("persists complete ordered success evidence and readbacks instead of only a lossy value map", async () => {
    const { store, first, driver, eventEnvelopes, supervisor } = setup();
    let observedAt = "";
    const provider: DesktopStationSafetyProvider = {
      providerId: SIMULATED_STATION_PROVIDER_ID,
      providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
      checkHealth: vi.fn(async () => ({ healthy: true, readbacks: [] })),
      abort: vi.fn(async (operationId: string) => ({ operationId, steps: [] })),
      finalize: vi.fn(async (operationId: string) => ({
        operationId,
        steps: [
          { stepId: "stop-sweep", status: "completed", detail: "sweep stopped" },
          { stepId: "zero-gate", status: "completed", detail: "gate reached zero" },
        ],
      })),
      readFinal: vi.fn(async (operationId: string) => {
        observedAt = new Date().toISOString();
        return {
          operationId,
          safe: true as const,
          ruleId: "frozen-final-readbacks-v1",
          readbacks: [{
            instrument: "demo_gate",
            parameter: "dac1",
            value: 0,
            observedAt,
          }],
        };
      }),
    };
    const realRuntimeDriver = localDriverWithRegisteredProvider(store.projectPath, provider);
    vi.mocked(driver.runSafetyFinalization).mockImplementation((stationSnapshotId, options) => (
      realRuntimeDriver.runSafetyFinalization(stationSnapshotId, options)
    ));
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    const result = await supervisor.stopExperiment(first.experimentId);
    const operationId = vi.mocked(provider.finalize).mock.calls[0]![0];
    const orderedSteps = [
      { phase: "finalize", stepId: "stop-sweep", status: "completed", detail: "sweep stopped" },
      { phase: "finalize", stepId: "zero-gate", status: "completed", detail: "gate reached zero" },
      { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
    ];
    const orderedReadbacks = [{
      instrument: "demo_gate",
      parameter: "dac1",
      value: 0,
      observedAt,
    }];
    expect(result).toMatchObject({
      operationId,
      session: { status: "stopped" },
      runtime: { safetyLock: false },
      finalReadbacks: { "demo_gate.dac1": 0 },
      finalReadbackEvidence: orderedReadbacks,
      stepResults: orderedSteps,
      safetyRuleId: "frozen-final-readbacks-v1",
    });
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as {
        operationId: string;
        phase: string;
        details?: Record<string, unknown>;
      });
    expect(entries).toEqual([
      expect.objectContaining({ operationId, phase: "before-send" }),
      expect.objectContaining({ operationId, phase: "sent" }),
      expect.objectContaining({
        operationId,
        phase: "result-received",
        details: {
          safe: true,
          safetyRuleId: "frozen-final-readbacks-v1",
          finalReadbacks: { "demo_gate.dac1": 0 },
          finalReadbackEvidence: orderedReadbacks,
          stepResults: orderedSteps,
        },
      }),
      expect.objectContaining({ operationId, phase: "committed" }),
    ]);
    expect(eventEnvelopes.find((event) => event.eventType === "experiment.stopped")).toMatchObject({
      payload: {
        operationId,
        safetyFinalization: "completed",
        finalReadbacks: { "demo_gate.dac1": 0 },
        finalReadbackEvidence: orderedReadbacks,
        stepResults: orderedSteps,
      },
    });
  });

  it("linearizes concurrent Emergency Stop requests into one idempotent provider operation", async () => {
    const { store, first, driver, supervisor } = setup();
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    let providerStarted!: (operationId: string) => void;
    let releaseProvider!: () => void;
    const dispatch = new Promise<string>((resolve) => { providerStarted = resolve; });
    const providerMayReturn = new Promise<void>((resolve) => { releaseProvider = resolve; });
    vi.mocked(driver.requestEmergencyStop).mockImplementation(async (_snapshotId, options) => {
      providerStarted(options.operationId);
      await providerMayReturn;
      return { finalReadbacks: { voltage: 0 } };
    });

    const firstStop = supervisor.emergencyStop(first.experimentId, "first click");
    const operationId = await dispatch;
    const secondStop = supervisor.emergencyStop(first.experimentId, "second click");
    expect(driver.requestEmergencyStop).toHaveBeenCalledOnce();
    expect(JSON.parse(readFileSync(join(store.projectPath, ".qdevbot", "safety-state.json"), "utf8")))
      .toMatchObject({ pendingOperation: { operationId, kind: "emergency-stop" } });

    releaseProvider();
    const results = await Promise.all([firstStop, secondStop]);
    expect(results[1]).toEqual(results[0]);
    expect(results[0]).toMatchObject({
      session: { status: "stopped" },
      runtime: { safetyLock: true },
      finalReadbacks: { voltage: 0 },
    });
    expect(driver.requestEmergencyStop).toHaveBeenCalledOnce();
    expect(driver.stopKernel).toHaveBeenCalledOnce();
    const persistedSafety = JSON.parse(readFileSync(
      join(store.projectPath, ".qdevbot", "safety-state.json"),
      "utf8",
    ));
    expect(persistedSafety).toMatchObject({
      schemaVersion: 1,
      safetyLock: true,
      lastFailure: {
        occurredAt: expect.any(String),
        summary: expect.stringMatching(/emergency stop.*(?:recovery|verification|resume|writes)/i),
        operationId,
        kind: "emergency-stop",
        failedInstruments: [],
        lastReadings: { voltage: 0 },
      },
    });
    expect(persistedSafety.pendingOperation).toBeUndefined();
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { operationId: string; phase: string });
    expect(entries).toEqual([
      expect.objectContaining({ operationId, phase: "before-send" }),
      expect.objectContaining({ operationId, phase: "sent" }),
      expect.objectContaining({ operationId, phase: "result-received" }),
      expect.objectContaining({ operationId, phase: "committed" }),
    ]);
    const restarted = new DesktopLifecycleSupervisor(DesktopProjectStore.open(store.projectPath), driver);
    expect(restarted.getStatus().safetyLock).toBe(true);
    expect(restarted.getSafetyState()).toEqual({
      safetyLock: true,
      lastFailure: persistedSafety.lastFailure,
    });
    await expect(restarted.resolveSafetyLock(first.experimentId, false)).rejects.toThrow(/explicit confirmation/i);
    await expect(restarted.resolveSafetyLock(first.experimentId, true)).resolves.toEqual({
      safety: { safetyLock: false },
      runtime: {
        projectServer: "stopped",
        agent: "stopped",
        kernel: "stopped",
        instrMcp: "disconnected",
        safetyLock: false,
      },
      verificationReadbacks: { voltage: 0 },
    });
  });

  it("lets Emergency Stop subsume a concurrent ordinary Stop without a second provider write or pending-operation overwrite", async () => {
    const { store, first, driver, supervisor } = setup();
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    let gracefulStarted!: () => void;
    let releaseGraceful!: () => void;
    const gracefulDispatch = new Promise<void>((resolve) => { gracefulStarted = resolve; });
    const gracefulMayReturn = new Promise<void>((resolve) => { releaseGraceful = resolve; });
    vi.mocked(driver.requestGracefulStop).mockImplementationOnce(async () => {
      gracefulStarted();
      await gracefulMayReturn;
      return { taskStatus: "stopped" };
    });
    let emergencyStarted!: (operationId: string) => void;
    let releaseEmergency!: () => void;
    const emergencyDispatch = new Promise<string>((resolve) => { emergencyStarted = resolve; });
    const emergencyMayReturn = new Promise<void>((resolve) => { releaseEmergency = resolve; });
    vi.mocked(driver.requestEmergencyStop).mockImplementationOnce(async (_snapshotId, options) => {
      emergencyStarted(options.operationId);
      await emergencyMayReturn;
      return { finalReadbacks: { voltage: 0 } };
    });

    const ordinary = supervisor.stopExperiment(first.experimentId);
    await gracefulDispatch;
    const emergency = supervisor.emergencyStop(first.experimentId, "preempt ordinary Stop");
    const operationId = await emergencyDispatch;
    const stateDuringEmergency = JSON.parse(readFileSync(
      join(store.projectPath, ".qdevbot", "safety-state.json"),
      "utf8",
    ));
    expect(stateDuringEmergency.pendingOperation).toMatchObject({ operationId, kind: "emergency-stop" });

    releaseEmergency();
    releaseGraceful();
    const [ordinaryResult, emergencyResult] = await Promise.all([ordinary, emergency]);
    expect(ordinaryResult).toEqual(emergencyResult);
    expect(driver.requestEmergencyStop).toHaveBeenCalledOnce();
    expect(driver.runSafetyFinalization).not.toHaveBeenCalled();
    expect(driver.stopKernel).toHaveBeenCalledOnce();
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { operationId: string; kind: string; phase: string });
    expect(new Set(entries.map((entry) => entry.operationId))).toEqual(new Set([operationId]));
    expect(new Set(entries.map((entry) => entry.kind))).toEqual(new Set(["emergency-stop"]));
  });

  it.each([
    { condition: "ordinary finalization succeeds", finalizationError: null },
    { condition: "ordinary finalization fails", finalizationError: "ordinary provider finalization failed" },
  ])("joins E-stop to the already-dispatched ordinary safety operation when $condition and preserves failure dominance", async ({ finalizationError }) => {
    const { store, first, driver, supervisor } = setup();
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    let finalizationStarted!: (operationId: string) => void;
    let releaseFinalization!: () => void;
    const dispatch = new Promise<string>((resolve) => { finalizationStarted = resolve; });
    const mayReturn = new Promise<void>((resolve) => { releaseFinalization = resolve; });
    vi.mocked(driver.runSafetyFinalization).mockImplementationOnce(async (_snapshotId, options) => {
      finalizationStarted(options.operationId);
      await mayReturn;
      if (finalizationError) throw new Error(finalizationError);
      return {
        operationId: options.operationId,
        safe: true,
        safetyRuleId: "frozen-final-readbacks-v1",
        finalReadbacks: { "source.voltage": 0 },
        finalReadbackEvidence: [{
          instrument: "source", parameter: "voltage", value: 0, observedAt: new Date().toISOString(),
        }],
        stepResults: [
          { phase: "finalize", stepId: "zero-source", status: "completed", detail: "source finalized at zero" },
          { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
        ],
      };
    });
    vi.mocked(driver.requestEmergencyStop).mockImplementation(async () => {
      throw new Error("a colliding E-stop must not dispatch a second privileged provider operation");
    });
    if (finalizationError) {
      vi.mocked(driver.verifySafetyState).mockResolvedValue({
        safe: false,
        failedInstruments: ["source"],
        readbacks: { "source.voltage": 0.4 },
      });
    }

    const ordinary = supervisor.stopExperiment(first.experimentId);
    const operationId = await dispatch;
    expect(JSON.parse(readFileSync(join(store.projectPath, ".qdevbot", "safety-state.json"), "utf8")))
      .toMatchObject({ safetyLock: true, pendingOperation: { operationId, kind: "safety-finalization" } });
    const emergency = supervisor.emergencyStop(first.experimentId, "collision after finalization dispatch");
    releaseFinalization();
    const [ordinaryResult, emergencyResult] = await Promise.all([ordinary, emergency]);

    expect(emergencyResult).toEqual(ordinaryResult);
    expect(driver.requestGracefulStop).toHaveBeenCalledOnce();
    expect(driver.runSafetyFinalization).toHaveBeenCalledOnce();
    expect(driver.requestEmergencyStop).not.toHaveBeenCalled();
    expect(driver.stopKernel).toHaveBeenCalledOnce();
    expect(ordinaryResult.runtime.safetyLock).toBe(Boolean(finalizationError));
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { operationId: string; kind: string; phase: string });
    expect(new Set(entries.map((entry) => entry.operationId))).toEqual(new Set([operationId]));
    expect(new Set(entries.map((entry) => entry.kind))).toEqual(new Set(["safety-finalization"]));
    if (finalizationError) {
      expect(entries.some((entry) => entry.phase === "committed")).toBe(false);
      expect(supervisor.getSafetyState()).toMatchObject({
        safetyLock: true,
        lastFailure: { operationId, summary: finalizationError },
      });
    }
  });

  it("linearizes the same pending E-stop durably across two supervisor instances on one Project", async () => {
    const { store, first, driver, supervisor } = setup();
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    let providerStarted!: (operationId: string) => void;
    let releaseProvider!: () => void;
    const dispatch = new Promise<string>((resolve) => { providerStarted = resolve; });
    const mayReturn = new Promise<void>((resolve) => { releaseProvider = resolve; });
    vi.mocked(driver.requestEmergencyStop).mockImplementationOnce(async (_snapshotId, options) => {
      providerStarted(options.operationId);
      await mayReturn;
      return { operationId: options.operationId, finalReadbacks: { "source.voltage": 0 } };
    });

    const firstRequest = supervisor.emergencyStop(first.experimentId, "first connection");
    const operationId = await dispatch;
    const secondStore = DesktopProjectStore.open(store.projectPath);
    const secondDriver: DesktopRuntimeDriver = {
      ...driver,
      requestEmergencyStop: vi.fn(async () => {
        throw new Error("cross-instance duplicate provider dispatch");
      }),
    };
    const secondSupervisor = new DesktopLifecycleSupervisor(secondStore, secondDriver);
    await secondSupervisor.openProject();
    const secondRequest = secondSupervisor.emergencyStop(first.experimentId, "second connection");
    releaseProvider();
    const [firstResult, secondResult] = await Promise.all([firstRequest, secondRequest]);

    expect(secondResult).toEqual(firstResult);
    expect(driver.requestEmergencyStop).toHaveBeenCalledOnce();
    expect(secondDriver.requestEmergencyStop).not.toHaveBeenCalled();
    expect(firstResult.operationId).toBe(operationId);
    expect(firstResult.runtime.safetyLock).toBe(true);
    expect(secondSupervisor.getSafetyState()).toMatchObject({
      safetyLock: true,
      lastFailure: { operationId, kind: "emergency-stop", lastReadings: { "source.voltage": 0 } },
    });
    expect(JSON.parse(readFileSync(join(store.projectPath, ".qdevbot", "safety-state.json"), "utf8"))).toMatchObject({
      safetyLock: true,
      lastFailure: { operationId, kind: "emergency-stop", lastReadings: { "source.voltage": 0 } },
    });
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { operationId: string; phase: string });
    expect(entries.filter((entry) => entry.operationId === operationId).map((entry) => entry.phase)).toEqual([
      "before-send", "sent", "result-received", "committed",
    ]);
  });

  it("coalesces repeated ordinary Stop requests into one reconciliation/finalization operation", async () => {
    const { store, first, driver, supervisor } = setup();
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    let finalizationStarted!: (operationId: string) => void;
    let releaseFinalization!: () => void;
    const finalizationDispatch = new Promise<string>((resolve) => { finalizationStarted = resolve; });
    const finalizationMayReturn = new Promise<void>((resolve) => { releaseFinalization = resolve; });
    vi.mocked(driver.runSafetyFinalization).mockImplementation(async (_snapshotId, options) => {
      finalizationStarted(options.operationId);
      await finalizationMayReturn;
      return { finalReadbacks: { voltage: 0 } };
    });

    const firstStop = supervisor.stopExperiment(first.experimentId);
    const operationId = await finalizationDispatch;
    const secondStop = supervisor.stopExperiment(first.experimentId);
    expect(driver.requestGracefulStop).toHaveBeenCalledOnce();
    expect(driver.runSafetyFinalization).toHaveBeenCalledOnce();
    releaseFinalization();

    const results = await Promise.all([firstStop, secondStop]);
    expect(results[1]).toEqual(results[0]);
    expect(driver.stopKernel).toHaveBeenCalledOnce();
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { operationId: string });
    expect(new Set(entries.map((entry) => entry.operationId))).toEqual(new Set([operationId]));
  });

  it("does not let a concurrent later success erase an earlier unknown-safety Emergency Stop failure", async () => {
    const { store, first, driver, supervisor } = setup();
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    let providerStarted!: (operationId: string) => void;
    let releaseFailure!: () => void;
    const dispatch = new Promise<string>((resolve) => { providerStarted = resolve; });
    const mayFail = new Promise<void>((resolve) => { releaseFailure = resolve; });
    vi.mocked(driver.requestEmergencyStop)
      .mockImplementationOnce(async (_snapshotId, options) => {
        providerStarted(options.operationId);
        await mayFail;
        throw new Error("provider transport unknown");
      })
      .mockResolvedValue({ finalReadbacks: { voltage: 0 } });
    vi.mocked(driver.verifySafetyState).mockResolvedValue({
      safe: false,
      failedInstruments: ["source"],
      readbacks: { voltage: 0.4 },
    });

    const firstStop = supervisor.emergencyStop(first.experimentId, "first click");
    const operationId = await dispatch;
    const secondStop = supervisor.emergencyStop(first.experimentId, "second click");
    releaseFailure();
    await expect(firstStop).rejects.toThrow("provider transport unknown");
    await expect(secondStop).rejects.toThrow("provider transport unknown");

    expect(driver.requestEmergencyStop).toHaveBeenCalledOnce();
    expect(supervisor.getSafetyState()).toMatchObject({
      safetyLock: true,
      lastFailure: { operationId, summary: "provider transport unknown" },
    });
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as { operationId: string; phase: string });
    expect(new Set(entries.map((entry) => entry.operationId))).toEqual(new Set([operationId]));
    expect(entries.some((entry) => entry.phase === "committed")).toBe(false);
  });

  it("bounds post-failure safety verification and persists its structured timeout evidence", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
      const { store, first, driver, supervisor } = setup();
      await supervisor.openProject();
      await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });
      vi.mocked(driver.requestEmergencyStop).mockRejectedValueOnce(new Error("provider transport failed"));
      vi.mocked(driver.verifySafetyState).mockImplementationOnce(() => new Promise(() => {}));

      let settled = false;
      const pending = supervisor.emergencyStop(first.experimentId, "verification deadline proof");
      const observed = pending.then(
        (value) => ({ kind: "fulfilled" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      expect(supervisor.getSafetyState()).toMatchObject({
        pendingOperation: { operationId: expect.any(String), kind: "emergency-stop" },
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(settled, "post-failure verification must settle at the exact 5000ms deadline").toBe(true);
      await expect(observed).resolves.toMatchObject({
        kind: "rejected",
        error: expect.objectContaining({ message: expect.stringMatching(/provider transport failed/i) }),
      });

      const persisted = JSON.parse(readFileSync(join(store.projectPath, ".qdevbot", "safety-state.json"), "utf8"));
      expect(persisted).toMatchObject({
        safetyLock: true,
        lastFailure: {
          operationId: expect.any(String),
          summary: "provider transport failed",
          verification: {
            status: "timed-out",
            timeoutMs: 5_000,
            detail: expect.stringMatching(/verify.*(?:timeout|timed out|deadline)/i),
          },
        },
      });
      const operationId = persisted.lastFailure.operationId;
      const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
        .trim().split("\n").map((line) => JSON.parse(line) as { operationId: string; phase: string; details?: unknown });
      expect(entries.filter((entry) => entry.operationId === operationId)).toEqual(expect.arrayContaining([
        expect.objectContaining({
          phase: "failed",
          details: expect.objectContaining({
            verification: { status: "timed-out", timeoutMs: 5_000, detail: expect.any(String) },
          }),
        }),
      ]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("still attempts Station safety finalization and locks unknown state when ordinary graceful stop fails", async () => {
    const { store, first, driver, events, supervisor } = setup();
    vi.mocked(driver.requestGracefulStop).mockRejectedValueOnce(new Error("MeasureIt kill transport unavailable"));
    const observedAt = "2026-07-30T00:00:01.000Z";
    vi.mocked(driver.runSafetyFinalization).mockImplementationOnce(async (_stationSnapshotId, options) => ({
      operationId: options.operationId,
      safe: true,
      safetyRuleId: "frozen-final-readbacks-v1",
      finalReadbacks: { "source.voltage": 0 },
      finalReadbackEvidence: [{ instrument: "source", parameter: "voltage", value: 0, observedAt }],
      stepResults: [
        { phase: "finalize", stepId: "zero-source", status: "completed", detail: "source finalized at zero" },
        { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
      ],
    }));
    await supervisor.openProject();
    const started = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    const result = await supervisor.stopExperiment(first.experimentId);

    expect(driver.runSafetyFinalization).toHaveBeenCalledWith("snapshot-a", {
      operationId: expect.any(String),
      preserveDeclaredState: false,
    });
    expect(driver.stopKernel).toHaveBeenCalledWith("control-kernel");
    expect(result).toMatchObject({
      session: { sessionId: started.session.sessionId, status: "failed", endedAt: expect.any(String) },
      runtime: { safetyLock: true, agent: "stopped", kernel: "stopped", instrMcp: "disconnected" },
    });
    const persisted = JSON.parse(readFileSync(join(store.projectPath, ".qdevbot", "safety-state.json"), "utf8"));
    expect(persisted).toMatchObject({
      schemaVersion: 1,
      safetyLock: true,
      lastFailure: {
        occurredAt: expect.any(String),
        summary: "MeasureIt kill transport unavailable",
        operationId: expect.any(String),
        kind: "safety-finalization",
        failedInstruments: [],
        lastReadings: { "source.voltage": 0 },
        safetyRuleId: "frozen-final-readbacks-v1",
        finalReadbackEvidence: [{ instrument: "source", parameter: "voltage", value: 0, observedAt }],
        stepResults: [
          {
            phase: "graceful-stop",
            stepId: "measureit-cleanup",
            status: "failed",
            detail: "MeasureIt kill transport unavailable",
          },
          { phase: "finalize", stepId: "zero-source", status: "completed", detail: "source finalized at zero" },
          { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
        ],
      },
    });
    const operationId = persisted.lastFailure.operationId;
    const failed = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as {
        operationId: string; phase: string; details?: Record<string, unknown>;
      }).find((entry) => entry.operationId === operationId && entry.phase === "failed");
    expect(failed?.details).toMatchObject({
      safetyRuleId: "frozen-final-readbacks-v1",
      finalReadbackEvidence: [{ instrument: "source", parameter: "voltage", value: 0, observedAt }],
      stepResults: persisted.lastFailure.stepResults,
    });
    expect(events).toEqual(expect.arrayContaining(["runtime.failed", "safety.locked", "experiment.stopped"]));
  });

  it.each([
    {
      condition: "abort throws",
      failurePhase: "abort",
      failureStatus: "failed",
      failureStepId: "abort.exception",
      failureDetail: "abort transport unavailable",
      failureKind: "throw",
    },
    {
      condition: "abort returns timed-out",
      failurePhase: "abort",
      failureStatus: "timed-out",
      failureStepId: "abort-source",
      failureDetail: "abort deadline exceeded",
      failureKind: "result",
    },
    {
      condition: "abort returns failed",
      failurePhase: "abort",
      failureStatus: "failed",
      failureStepId: "abort-source",
      failureDetail: "abort controller refused",
      failureKind: "result",
    },
    {
      condition: "finalize returns failed",
      failurePhase: "finalize",
      failureStatus: "failed",
      failureStepId: "zero-source",
      failureDetail: "zeroing failed",
      failureKind: "result",
    },
    {
      condition: "readFinal throws",
      failurePhase: "read-final",
      failureStatus: "failed",
      failureStepId: "read-final.exception",
      failureDetail: "final readback unavailable",
      failureKind: "throw",
    },
  ] as const)("fences, persists ordered provider evidence, and tears down when $condition", async (scenario) => {
    const { store, first, driver, events, supervisor } = setup();
    const order: string[] = [];
    const abortStatus = scenario.failurePhase === "abort" && scenario.failureKind === "result"
      ? scenario.failureStatus
      : "completed" as const;
    const abortDetail = scenario.failurePhase === "abort" && scenario.failureKind === "result"
      ? scenario.failureDetail
      : "source abort completed";
    const finalizeStatus = scenario.failurePhase === "finalize" ? "failed" as const : "completed" as const;
    const provider: DesktopStationSafetyProvider = {
      providerId: SIMULATED_STATION_PROVIDER_ID,
      providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
      checkHealth: vi.fn(async () => ({ healthy: true, readbacks: [] })),
      abort: vi.fn(async (operationId: string) => {
        order.push("provider.abort");
        if (scenario.failurePhase === "abort" && scenario.failureKind === "throw") {
          throw new Error(scenario.failureDetail);
        }
        return {
          operationId,
          steps: [{ stepId: "abort-source", status: abortStatus, detail: abortDetail }],
        };
      }),
      finalize: vi.fn(async (operationId: string) => {
        order.push("provider.finalize");
        return {
          operationId,
          steps: [{
            stepId: "zero-source",
            status: finalizeStatus,
            detail: finalizeStatus === "failed" ? scenario.failureDetail : "source finalized at zero",
          }],
        };
      }),
      readFinal: vi.fn(async (operationId: string) => {
        order.push("provider.read-final");
        if (scenario.failurePhase === "read-final") throw new Error(scenario.failureDetail);
        return {
          operationId,
          safe: true,
          ruleId: "frozen-final-readbacks-v1",
          readbacks: [{ instrument: "source", parameter: "voltage", value: 0.7, observedAt: new Date().toISOString() }],
        };
      }),
    };
    const realRuntimeDriver = localDriverWithRegisteredProvider(store.projectPath, provider);
    let dispatchEvidence: {
      operationId: string;
      runtimeSafetyLock: boolean;
      pendingOperation: { operationId: string; kind: string } | undefined;
      beforeSendOperationId: string | undefined;
      kernelStopRequested: boolean;
    } | undefined;
    vi.mocked(driver.stopKernel).mockImplementation(async () => {
      order.push("kernel.stop");
    });
    vi.mocked(driver.requestEmergencyStop).mockImplementation(async (stationSnapshotId, options) => {
      order.push("provider.dispatch");
      const persistedSafety = JSON.parse(readFileSync(
        join(store.projectPath, ".qdevbot", "safety-state.json"),
        "utf8",
      )) as { safetyLock: boolean; pendingOperation?: { operationId: string; kind: string } };
      const beforeSend = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { operationId: string; phase: string })
        .find((entry) => entry.phase === "before-send");
      expect(persistedSafety).toMatchObject({
        safetyLock: true,
        pendingOperation: { operationId: options.operationId, kind: "emergency-stop" },
      });
      expect(beforeSend).toMatchObject({ operationId: options.operationId, phase: "before-send" });
      dispatchEvidence = {
        operationId: options.operationId,
        runtimeSafetyLock: supervisor.getStatus().safetyLock,
        pendingOperation: persistedSafety.pendingOperation,
        beforeSendOperationId: beforeSend?.operationId,
        kernelStopRequested: vi.mocked(driver.stopKernel).mock.calls.length > 0,
      };
      return realRuntimeDriver.requestEmergencyStop(stationSnapshotId, options);
    });
    vi.mocked(driver.verifySafetyState).mockResolvedValueOnce({
      safe: false,
      failedInstruments: ["source"],
      readbacks: { voltage: 0.7 },
    });
    await supervisor.openProject();
    const started = await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    await expect(supervisor.emergencyStop(first.experimentId, "operator pressed E-stop"))
      .rejects.toThrow(scenario.failureDetail);

    expect(driver.stopKernel).toHaveBeenCalledWith("control-kernel");
    expect(dispatchEvidence).toMatchObject({
      runtimeSafetyLock: true,
      pendingOperation: { operationId: expect.any(String), kind: "emergency-stop" },
      beforeSendOperationId: expect.any(String),
      kernelStopRequested: false,
    });
    expect(dispatchEvidence?.pendingOperation?.operationId).toBe(dispatchEvidence?.operationId);
    expect(dispatchEvidence?.beforeSendOperationId).toBe(dispatchEvidence?.operationId);
    expect(supervisor.getStatus()).toMatchObject({
      safetyLock: true,
      kernel: "stopped",
      instrMcp: "disconnected",
      agent: "stopped",
    });
    expect(supervisor.getStatus().controlExperimentId).toBeUndefined();
    const expectedStepResults = [
      scenario.failurePhase === "abort" && scenario.failureKind === "throw"
        ? { phase: "abort", stepId: "abort.exception", status: "failed", detail: scenario.failureDetail }
        : { phase: "abort", stepId: "abort-source", status: abortStatus, detail: abortDetail },
      {
        phase: "finalize",
        stepId: "zero-source",
        status: finalizeStatus,
        detail: finalizeStatus === "failed" ? scenario.failureDetail : "source finalized at zero",
      },
      scenario.failurePhase === "read-final"
        ? { phase: "read-final", stepId: "read-final.exception", status: "failed", detail: scenario.failureDetail }
        : { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
    ];
    expect.soft(supervisor.getSafetyState()).toMatchObject({
      safetyLock: true,
      lastFailure: {
        failedInstruments: ["source"],
        lastReadings: { voltage: 0.7 },
        stepResults: expectedStepResults,
      },
    });
    const failedLedgerEntry = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { phase: string; details?: Record<string, unknown> })
      .find((entry) => entry.phase === "failed");
    expect.soft(failedLedgerEntry?.details).toMatchObject({
      summary: expect.stringContaining(scenario.failureDetail),
      stepResults: expectedStepResults,
    });
    expect.soft(order).toEqual([
      "provider.dispatch",
      "provider.abort",
      "provider.finalize",
      "provider.read-final",
      "kernel.stop",
    ]);
    expect.soft(provider.abort).toHaveBeenCalledWith(dispatchEvidence?.operationId);
    expect.soft(provider.finalize).toHaveBeenCalledWith(dispatchEvidence?.operationId, false);
    expect.soft(provider.readFinal).toHaveBeenCalledWith(dispatchEvidence?.operationId);
    const persisted = store.getProject().experiments[0].sessions.find(
      (session) => session.sessionId === started.session.sessionId,
    );
    expect(persisted).toMatchObject({ status: "failed", endedAt: expect.any(String) });
    expect(events).toContain("safety.locked");
    expect(events).toContain("experiment.stopped");
  });

  it("keeps safety unknown and locked when final readbacks do not exactly match the frozen descriptor authority", async () => {
    const { store, first, driver, supervisor } = setup();
    const provider: DesktopStationSafetyProvider = {
      providerId: SIMULATED_STATION_PROVIDER_ID,
      providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
      checkHealth: vi.fn(async () => ({ healthy: false, readbacks: [] })),
      abort: vi.fn(async (operationId: string) => ({
        operationId,
        steps: [{ stepId: "abort-source", status: "completed", detail: "source abort completed" }],
      })),
      finalize: vi.fn(async (operationId: string) => ({
        operationId,
        steps: [{ stepId: "zero-source", status: "completed", detail: "source finalized at zero" }],
      })),
      readFinal: vi.fn(async (operationId: string) => ({
        operationId,
        safe: true,
        ruleId: "frozen-final-readbacks-v1",
        readbacks: [
          { instrument: "demo_gate", parameter: "dac1", value: 0, observedAt: new Date().toISOString() },
          { instrument: "demo_gate", parameter: "undeclared", value: 0, observedAt: new Date().toISOString() },
        ],
      })),
    };
    const realRuntimeDriver = localDriverWithRegisteredProvider(store.projectPath, provider);
    vi.mocked(driver.requestEmergencyStop).mockImplementation((stationSnapshotId, options) => (
      realRuntimeDriver.requestEmergencyStop(stationSnapshotId, options)
    ));
    vi.mocked(driver.verifySafetyState).mockResolvedValue({
      safe: false,
      failedInstruments: ["demo_gate"],
      readbacks: { "demo_gate.dac1": 0, "demo_gate.undeclared": 0 },
    });
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    await expect(supervisor.emergencyStop(first.experimentId, "readback authority proof"))
      .rejects.toThrow(/readback.*(?:exact|extra|declared|authority)/i);
    expect(supervisor.getStatus().safetyLock).toBe(true);
    expect(supervisor.getSafetyState()).toMatchObject({
      safetyLock: true,
      lastFailure: {
        operationId: expect.any(String),
        kind: "emergency-stop",
        failedInstruments: ["demo_gate"],
        stepResults: [
          expect.objectContaining({ phase: "abort", status: "completed" }),
          expect.objectContaining({ phase: "finalize", status: "completed" }),
          expect.objectContaining({ phase: "read-final", status: "failed" }),
        ],
      },
    });
    const persisted = JSON.parse(readFileSync(join(store.projectPath, ".qdevbot", "safety-state.json"), "utf8"));
    expect(persisted).toMatchObject({ safetyLock: true, lastFailure: supervisor.getSafetyState().lastFailure });
  });

  it("fails closed after restart with an unacknowledged operation and never redispatches its provider command", async () => {
    const { store, driver } = setup();
    writeFileSync(join(store.projectPath, ".qdevbot", "safety-state.json"), JSON.stringify({
      schemaVersion: 1,
      safetyLock: false,
      pendingOperation: {
        operationId: "pending-operation",
        kind: "emergency-stop",
        stationSnapshotId: "snapshot-a",
        startedAt: new Date().toISOString(),
      },
    }), "utf8");

    const restarted = new DesktopLifecycleSupervisor(store, driver);
    expect(restarted.getStatus().safetyLock).toBe(true);
    expect(restarted.getSafetyState()).toMatchObject({
      safetyLock: true,
      pendingOperation: {
        operationId: "pending-operation",
        kind: "emergency-stop",
        stationSnapshotId: "snapshot-a",
      },
      lastFailure: {
        operationId: "pending-operation",
        summary: expect.stringMatching(/restarted before.*acknowledged|unacknowledged.*restart/i),
      },
    });
    await expect(restarted.emergencyStop("missing-runtime-owner", "must not replay after restart"))
      .rejects.toThrow(/pending-operation|unacknowledged|restart|safety.*lock/i);
    expect(driver.requestEmergencyStop).not.toHaveBeenCalled();
    expect(restarted.getSafetyState()).toMatchObject({
      safetyLock: true,
      pendingOperation: { operationId: "pending-operation" },
      lastFailure: { operationId: "pending-operation" },
    });
  });

  it("reports failed instruments and clears the lock only after explicit safe-state verification", async () => {
    const { store, first, driver, events, eventEnvelopes, supervisor } = setup();
    vi.mocked(driver.runSafetyFinalization).mockRejectedValueOnce(new Error("final readback missed zero"));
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

    expect(supervisor.getSafetyState()).toMatchObject({
      safetyLock: true,
      lastFailure: {
        summary: "final readback missed zero",
        failedInstruments: ["source"],
        lastReadings: { voltage: 0.4 },
      },
    });
    expect(events).toContain("safety.locked");
    expect(events).toContain("notification");
    expect(eventEnvelopes.find((event) => event.eventType === "safety.locked")).toMatchObject({
      experimentId: first.experimentId,
      sessionId: expect.any(String),
    });
    expect(eventEnvelopes.find((event) => event.eventType === "notification")).toMatchObject({
      experimentId: first.experimentId,
      sessionId: expect.any(String),
    });
    await expect(supervisor.resolveSafetyLock(first.experimentId, false)).rejects.toThrow(/explicit confirmation/i);

    const resolved = await supervisor.resolveSafetyLock(first.experimentId, true);
    expect(resolved).toEqual({
      safety: { safetyLock: false },
      runtime: {
        projectServer: "ready",
        agent: "stopped",
        kernel: "stopped",
        instrMcp: "disconnected",
        jupyterLabUrl: "http://127.0.0.1:8888/lab",
        safetyLock: false,
      },
      verificationReadbacks: { voltage: 0 },
    });
    expect(resolved.runtime.controlExperimentId).toBeUndefined();
    expect(resolved.runtime.controlSessionId).toBeUndefined();
    expect(supervisor.getStatus().safetyLock).toBe(false);
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { phase: string });
    expect(entries.at(-1)?.phase).toBe("reconciled");
  });

  it("can verify a locked Experiment through an explicit compatible Station revision without changing its frozen snapshot", async () => {
    const { first, driver, supervisor } = setup();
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

    const recoveryAuthority = {
      stationSnapshotId: "snapshot-corrected",
      stationId: "station-corrected",
      stationRevisionId: "b".repeat(64),
      profileHash: "c".repeat(64),
      controlDescriptorHash: "d".repeat(64),
    };
    await expect(supervisor.resolveSafetyLock(first.experimentId, true, recoveryAuthority)).resolves.toMatchObject({
      safety: { safetyLock: false },
      verificationReadbacks: { voltage: 0 },
    });
    expect(driver.verifySafetyState).toHaveBeenLastCalledWith("snapshot-corrected");
    expect(supervisor.getLastRecoveryEvidence()).toMatchObject({
      recoverySemantics: "explicit-compatible-station-revision-verification",
      recoveryAuthority,
    });
  });

  it("publishes each binding-validated Jupyter consent event exactly once across repeated polls", async () => {
    vi.useFakeTimers();
    try {
      const { first, driver, eventEnvelopes, supervisor } = setup();
      driver.readLiveObservability = vi.fn(async () => ({
        checkedAt: "2026-07-29T01:02:03.000Z",
        readings: [],
        measurements: [],
        outputs: [],
        consentEvents: [
          {
            eventId: "approval-1:pending",
            approvalId: "approval-1",
            actionId: "a".repeat(64),
            phase: "pending" as const,
            operation: "execute_cell",
            toolName: "notebook_execute_active_cell",
            detailsSha256: "b".repeat(64),
            occurredAt: "2026-07-29T01:02:01.000Z",
          },
          {
            eventId: "approval-1:resolved",
            approvalId: "approval-1",
            actionId: "a".repeat(64),
            phase: "resolved" as const,
            decision: "allowed" as const,
            occurredAt: "2026-07-29T01:02:02.000Z",
          },
        ],
      }));
      await supervisor.openProject();
      const started = await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });

      await vi.advanceTimersByTimeAsync(40);
      expect(eventEnvelopes.filter((event) => event.eventType === "approval.pending")).toEqual([
        expect.objectContaining({
          experimentId: first.experimentId,
          sessionId: started.session.sessionId,
          payload: {
            approvalId: "approval-1",
            summary: "execute_cell: notebook_execute_active_cell",
            sessionScopedAlwaysAllow: false,
            authority: {
              source: "jupyter-runtime",
              actionId: "a".repeat(64),
              operation: "execute_cell",
              toolName: "notebook_execute_active_cell",
              detailsSha256: "b".repeat(64),
            },
          },
        }),
      ]);
      expect(eventEnvelopes.filter((event) => event.eventType === "approval.resolved")).toEqual([
        expect.objectContaining({
          experimentId: first.experimentId,
          sessionId: started.session.sessionId,
          payload: {
            approvalId: "approval-1",
            decision: "allowed",
            authority: { source: "jupyter-runtime", actionId: "a".repeat(64) },
          },
        }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not append unchanged Station health or measurement snapshots on every observability poll", async () => {
    vi.useFakeTimers();
    try {
      const { first, driver, eventEnvelopes, supervisor } = setup();
      driver.readLiveObservability = vi.fn(async () => ({
        checkedAt: "2026-07-29T01:02:03.000Z",
        stationHealth: {
          checkedAt: "2026-07-29T01:02:03.000Z",
          endpointStatus: "reachable" as const,
          instruments: [{ id: "source", name: "GS210", status: "healthy" as const }],
          failures: [],
          safetyLock: false,
        },
        readings: [],
        measurements: [{
          measurementId: "finished-sweep",
          completed: 9,
          total: 9,
          unit: "points",
          status: "completed" as const,
          series: { readback: [{ x: 0, y: 0 }] },
          map: {
            xChannel: "gate_x",
            yChannel: "gate_y",
            valueChannel: "readback",
            width: 1,
            height: 1,
            values: [0],
          },
        }],
      }));
      await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });

      await vi.advanceTimersByTimeAsync(40);

      expect(driver.readLiveObservability).toHaveBeenCalledTimes(5);
      expect(eventEnvelopes.filter((event) => event.eventType === "station.health")).toHaveLength(1);
      expect(eventEnvelopes.filter((event) => event.eventType === "measurement.progress")).toHaveLength(1);
      expect(eventEnvelopes.filter((event) => event.eventType === "measurement.series")).toHaveLength(1);
      expect(eventEnvelopes.filter((event) => event.eventType === "measurement.map")).toHaveLength(1);
      await supervisor.stopExperiment(first.experimentId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams correlated live readings and MeasureIt progress without overlapping or emitting after stop", async () => {
    vi.useFakeTimers();
    try {
      const { first, driver, eventEnvelopes, supervisor } = setup();
      let resolveFirst!: (value: any) => void;
      driver.readLiveObservability = vi.fn(() => new Promise((resolve) => { resolveFirst = resolve; }));
      await supervisor.openProject();
      const started = await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });

      await vi.advanceTimersByTimeAsync(100);
      expect(driver.readLiveObservability).toHaveBeenCalledOnce();
      resolveFirst({
        checkedAt: "2026-07-29T01:02:03.000Z",
        stationHealth: {
          checkedAt: "2026-07-29T01:02:03.000Z",
          endpointStatus: "reachable",
          instruments: [{
            id: "source",
            name: "GS210",
            status: "degraded",
            readings: { voltage: 1.25 },
            limits: { "voltage.min": -1, "voltage.max": 1 },
            error: "Live value outside declared bounds: voltage=1.25 (expected -1…1).",
          }],
          failures: ["source: Live value outside declared bounds: voltage=1.25 (expected -1…1)."],
          safetyLock: false,
        },
        readings: [{ instrumentId: "source", values: { voltage: 1.25 } }],
        measurements: [{
          measurementId: "sweep",
          completed: 25,
          total: 100,
          unit: "%",
          status: "running",
          series: { current: [{ x: 0, y: 0.1 }, { x: 1, y: 0.2 }] },
          map: {
            xChannel: "gate_x",
            yChannel: "gate_y",
            valueChannel: "current",
            width: 2,
            height: 2,
            values: [1, 2, 3, 4],
          },
        }],
        outputs: [{ outputId: "sweep-csv-v1", measurementId: "sweep", relativePath: "data/control-a/sweep.csv", sourceKind: "qdevbot", contentSha256: "a".repeat(64) }],
      });
      await vi.advanceTimersByTimeAsync(0);

      const readings = eventEnvelopes.find((event) => event.eventType === "instrument.readings");
      expect(readings).toMatchObject({
        experimentId: first.experimentId,
        sessionId: started.session.sessionId,
        payload: { readings: [{ instrumentId: "source", values: { voltage: 1.25 } }] },
      });
      const progress = eventEnvelopes.find((event) => event.eventType === "measurement.progress");
      expect(progress).toMatchObject({
        experimentId: first.experimentId,
        sessionId: started.session.sessionId,
        payload: { measurementId: "sweep", completed: 25, total: 100, status: "running" },
      });
      expect(progress?.payload).not.toHaveProperty("series");
      expect(progress?.payload).not.toHaveProperty("map");
      expect(eventEnvelopes.find((event) => event.eventType === "measurement.map")).toMatchObject({
        experimentId: first.experimentId,
        sessionId: started.session.sessionId,
        payload: { measurementId: "sweep", width: 2, height: 2, values: [1, 2, 3, 4] },
      });
      expect(eventEnvelopes.find((event) => event.eventType === "measurement.series" && event.payload.channel === "current")).toMatchObject({
        payload: { measurementId: "sweep", points: [{ x: 0, y: 0.1 }, { x: 1, y: 0.2 }], append: false },
      });
      expect(eventEnvelopes.find((event) => event.eventType === "data.output.created")).toMatchObject({
        experimentId: first.experimentId,
        sessionId: started.session.sessionId,
        payload: { outputId: "sweep-csv-v1", measurementId: "sweep", relativePath: "data/control-a/sweep.csv", sourceKind: "qdevbot", contentSha256: "a".repeat(64) },
      });
      expect(eventEnvelopes.filter((event) => event.eventType === "station.health").at(-1)).toMatchObject({
        experimentId: first.experimentId,
        sessionId: started.session.sessionId,
        payload: {
          checkedAt: "2026-07-29T01:02:03.000Z",
          instruments: [expect.objectContaining({ id: "source", status: "degraded" })],
        },
      });
      expect(eventEnvelopes.find((event) => event.eventType === "measurement.series" && event.payload.channel === "source.voltage")).toMatchObject({
        experimentId: first.experimentId,
        sessionId: started.session.sessionId,
        payload: {
          measurementId: "sweep",
          channel: "source.voltage",
          points: [{ x: Date.parse("2026-07-29T01:02:03.000Z"), y: 1.25 }],
          append: true,
        },
      });

      await supervisor.stopExperiment(first.experimentId);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(driver.readLiveObservability).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes a manual Station health check with the live readback poll", async () => {
    vi.useFakeTimers();
    try {
      const { first, driver, supervisor } = setup();
      let markPollStarted!: () => void;
      const pollStarted = new Promise<void>((resolve) => { markPollStarted = resolve; });
      let releasePoll!: () => void;
      const pollMayFinish = new Promise<void>((resolve) => { releasePoll = resolve; });
      driver.readLiveObservability = vi.fn(async () => {
        markPollStarted();
        await pollMayFinish;
        return {
          checkedAt: "2026-07-29T01:02:03.000Z",
          stationHealth: {
            checkedAt: "2026-07-29T01:02:03.000Z",
            endpointStatus: "reachable",
            instruments: [{ id: "source", name: "Source", status: "healthy", readings: { voltage: 1.25 } }],
            failures: [],
            safetyLock: false,
          },
          readings: [{ instrumentId: "source", values: { voltage: 1.25 } }],
          measurements: [],
        };
      });
      const started = await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });
      vi.mocked(driver.checkStation).mockClear();
      await vi.advanceTimersByTimeAsync(0);
      await pollStarted;

      const manualCheck = supervisor.checkActiveControlStation(first.experimentId, false);
      await Promise.resolve();
      expect(driver.checkStation).not.toHaveBeenCalled();

      releasePoll();
      await manualCheck;
      expect(driver.checkStation).toHaveBeenCalledOnce();
      expect(started.session.status).toBe("running");
      await supervisor.stopExperiment(first.experimentId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps control connected through one transient observability failure", async () => {
    vi.useFakeTimers();
    try {
      const { first, driver, eventEnvelopes, supervisor } = setup();
      driver.readLiveObservability = vi.fn()
        .mockRejectedValueOnce(new Error("fetch failed"))
        .mockResolvedValue({
          checkedAt: "2026-07-29T01:02:03.000Z",
          stationHealth: {
            checkedAt: "2026-07-29T01:02:03.000Z",
            endpointStatus: "reachable",
            instruments: [{ id: "source", name: "Source", status: "healthy", readings: { voltage: 1.25 } }],
            failures: [],
            safetyLock: false,
          },
          readings: [{ instrumentId: "source", values: { voltage: 1.25 } }],
          measurements: [],
        });
      await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });

      await vi.advanceTimersByTimeAsync(15);

      expect(driver.readLiveObservability).toHaveBeenCalledTimes(2);
      expect(eventEnvelopes.filter((event) => event.eventType === "runtime.failed")).toHaveLength(0);
      expect(supervisor.getStatus()).toMatchObject({ agent: "ready", kernel: "ready", instrMcp: "connected" });
      await supervisor.stopExperiment(first.experimentId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a sustained observability outage once and recovers automatically", async () => {
    vi.useFakeTimers();
    try {
      const { first, driver, eventEnvelopes, supervisor } = setup();
      const healthy = {
        checkedAt: "2026-07-29T01:02:03.000Z",
        stationHealth: {
          checkedAt: "2026-07-29T01:02:03.000Z",
          endpointStatus: "reachable" as const,
          instruments: [{ id: "source", name: "Source", status: "healthy" as const, readings: { voltage: 1.25 } }],
          failures: [],
          safetyLock: false,
        },
        readings: [{ instrumentId: "source", values: { voltage: 1.25 } }],
        measurements: [],
      };
      driver.readLiveObservability = vi.fn().mockRejectedValue(new Error("fetch failed"));
      await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });

      await vi.advanceTimersByTimeAsync(25);

      expect(driver.readLiveObservability).toHaveBeenCalledTimes(3);
      expect(eventEnvelopes.filter((event) => event.eventType === "runtime.failed")).toHaveLength(1);
      expect(supervisor.getStatus()).toMatchObject({ agent: "ready", kernel: "ready", instrMcp: "connected" });

      vi.mocked(driver.readLiveObservability).mockResolvedValue(healthy);
      await vi.advanceTimersByTimeAsync(10);

      expect(eventEnvelopes.filter((event) => event.eventType === "runtime.recovered")).toHaveLength(1);
      expect(supervisor.getStatus()).toMatchObject({ agent: "ready", kernel: "ready", instrMcp: "connected" });
      await supervisor.stopExperiment(first.experimentId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps retrying a prolonged observability outage without ending control", async () => {
    vi.useFakeTimers();
    try {
      const { first, driver, eventEnvelopes, supervisor } = setup();
      const healthy = {
        checkedAt: "2026-07-29T01:02:03.000Z",
        stationHealth: {
          checkedAt: "2026-07-29T01:02:03.000Z",
          endpointStatus: "reachable" as const,
          instruments: [{ id: "source", name: "Source", status: "healthy" as const, readings: { voltage: 1.25 } }],
          failures: [],
          safetyLock: false,
        },
        readings: [{ instrumentId: "source", values: { voltage: 1.25 } }],
        measurements: [],
      };
      driver.readLiveObservability = vi.fn().mockRejectedValue(new Error("fetch failed"));
      const started = await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });

      await vi.advanceTimersByTimeAsync(600);

      expect(driver.readLiveObservability).toHaveBeenCalledTimes(10);
      expect(eventEnvelopes.filter((event) => event.eventType === "runtime.failed")).toHaveLength(1);
      expect(driver.startKernel).toHaveBeenCalledOnce();
      expect(driver.stopKernel).not.toHaveBeenCalled();
      expect(supervisor.getStatus()).toMatchObject({
        agent: "ready",
        kernel: "ready",
        instrMcp: "connected",
        controlSessionId: started.session.sessionId,
      });

      vi.mocked(driver.readLiveObservability).mockResolvedValue(healthy);
      await vi.advanceTimersByTimeAsync(100);

      expect(eventEnvelopes.filter((event) => event.eventType === "runtime.recovered")).toHaveLength(1);
      expect(driver.startKernel).toHaveBeenCalledOnce();
      expect(driver.stopKernel).not.toHaveBeenCalled();
      expect(supervisor.getStatus()).toMatchObject({
        agent: "ready",
        kernel: "ready",
        instrMcp: "connected",
        controlSessionId: started.session.sessionId,
      });
      await supervisor.stopExperiment(first.experimentId);
    } finally {
      vi.useRealTimers();
    }
  });
});
