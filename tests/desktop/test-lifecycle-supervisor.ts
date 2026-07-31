import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import {
  DesktopLifecycleSupervisor,
  type DesktopRuntimeDriver,
} from "../../src/desktop/lifecycle-supervisor.js";
import type {
  DesktopIdentityQueryConsentScope,
  DesktopStationHealth,
} from "../../src/desktop/contract.js";
import { testIdentityQueryConsentReceipt } from "./identity-consent-test-support.mjs";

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
    const { store, first, driver, issueIdentityQueryConsentReceipt, supervisor } = setup();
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
  });

  it("still runs safety finalization when the Agent graceful-stop request fails", async () => {
    const { first, driver, supervisor } = setup();
    vi.mocked(driver.requestGracefulStop).mockRejectedValueOnce(new Error("Agent is hung"));
    await supervisor.openProject();
    await supervisor.startExperiment({
      experimentId: first.experimentId,
      kernelMode: "control",
      model: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    const result = await supervisor.stopExperiment(first.experimentId);
    expect(driver.runSafetyFinalization).toHaveBeenCalledOnce();
    expect(result.runtime.safetyLock).toBe(false);
    expect(result.session.status).toBe("stopped");
  });

  it("fences and tears down control even when the Emergency Stop provider fails", async () => {
    const { store, first, driver, events, supervisor } = setup();
    vi.mocked(driver.requestEmergencyStop).mockRejectedValueOnce(new Error("out-of-band provider unavailable"));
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
      .rejects.toThrow(/provider unavailable/i);

    expect(driver.stopKernel).toHaveBeenCalledWith("control-kernel");
    expect(vi.mocked(driver.stopKernel).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(driver.requestEmergencyStop).mock.invocationCallOrder[0]);
    expect(supervisor.getStatus()).toMatchObject({
      safetyLock: true,
      kernel: "stopped",
      instrMcp: "disconnected",
      agent: "stopped",
    });
    expect(supervisor.getStatus().controlExperimentId).toBeUndefined();
    expect(supervisor.getSafetyState()).toMatchObject({
      safetyLock: true,
      lastFailure: { failedInstruments: ["source"], lastReadings: { voltage: 0.7 } },
    });
    const persisted = store.getProject().experiments[0].sessions.find(
      (session) => session.sessionId === started.session.sessionId,
    );
    expect(persisted).toMatchObject({ status: "failed", endedAt: expect.any(String) });
    expect(events).toContain("safety.locked");
    expect(events).toContain("experiment.stopped");
  });

  it("fails closed after a restart with an unacknowledged safety operation", () => {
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
      verificationReadbacks: { voltage: 0 },
    });
    expect(supervisor.getStatus().safetyLock).toBe(false);
    const entries = readFileSync(join(store.projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { phase: string });
    expect(entries.at(-1)?.phase).toBe("reconciled");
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

  it("projects a live readback disconnect as failed and stops polling until recovery", async () => {
    vi.useFakeTimers();
    try {
      const { first, driver, eventEnvelopes, supervisor } = setup();
      driver.readLiveObservability = vi.fn(async () => ({
        checkedAt: "not-a-timestamp",
        readings: [{ instrumentId: "source", values: { voltage: Number.NaN } }],
        measurements: [],
      }));
      await supervisor.startExperiment({
        experimentId: first.experimentId,
        kernelMode: "control",
        model: "gpt-5.6-terra",
        thinkingLevel: "xhigh",
      });

      await vi.advanceTimersByTimeAsync(50);

      expect(eventEnvelopes.filter((event) => event.eventType === "runtime.failed")).toHaveLength(1);
      expect(eventEnvelopes.find((event) => event.eventType === "runtime.failed")).toMatchObject({
        experimentId: first.experimentId,
        sessionId: expect.any(String),
        payload: { component: "live-observability", recoverable: true },
      });
      expect(eventEnvelopes.filter((event) => event.eventType === "station.health").at(-1)).toMatchObject({
        experimentId: first.experimentId,
        sessionId: expect.any(String),
        payload: {
          endpointStatus: "unreachable",
          instruments: [expect.objectContaining({ id: "source", status: "failed" })],
          failures: [expect.stringContaining("Live observability disconnected")],
        },
      });
      expect(supervisor.getStatus()).toMatchObject({ agent: "ready", kernel: "ready", instrMcp: "failed" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(driver.readLiveObservability).toHaveBeenCalledOnce();
      await supervisor.stopExperiment(first.experimentId);
    } finally {
      vi.useRealTimers();
    }
  });
});
