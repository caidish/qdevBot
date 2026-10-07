import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { frozenSourceAuthorizationRuntimeIsCompatible } from "../../src/desktop/adapter.js";
import type { DesktopStationHealth } from "../../src/desktop/contract.js";
import {
  DesktopLifecycleSupervisor,
  type DesktopRuntimeDriver,
} from "../../src/desktop/lifecycle-supervisor.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";

const roots: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function healthy(): DesktopStationHealth {
  return {
    checkedAt: new Date().toISOString(),
    endpointStatus: "reachable",
    instruments: [{ id: "source", name: "simulated source", status: "healthy" }],
    failures: [],
    safetyLock: false,
  };
}

describe("long-running Desktop Session resilience", () => {
  it("keeps source-driver authorization valid 31 days later after a packaged Runtime update", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
    const authorization = {
      authorizedRuntimeKind: "managed",
      authorizedRuntimeFingerprintHash: "a".repeat(64),
      snapshotRuntimeFingerprintHash: "a".repeat(64),
      sourceOnlyAuthorization: true,
    } as const;

    vi.setSystemTime(new Date("2026-08-01T00:00:00.000Z"));

    expect(frozenSourceAuthorizationRuntimeIsCompatible({
      ...authorization,
      currentRuntimeFingerprintHash: "b".repeat(64),
      selectedRuntimeKind: "managed",
      selectedRuntimeIsPackagedManaged: true,
    })).toBe(true);
  });

  it("keeps an active control Session running after the clock advances eight days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-08-01T00:00:00.000Z"));

    const root = mkdtempSync(join(tmpdir(), "qdevbot-eight-day-session-"));
    roots.push(root);
    const store = DesktopProjectStore.create(root, "Eight day control");
    const experiment = store.createExperiment({ name: "Control", stationSnapshotId: "snapshot-a" });
    const driver: DesktopRuntimeDriver = {
      startProjectServer: vi.fn(async () => ({ url: "http://127.0.0.1:8888/lab" })),
      stopProjectServer: vi.fn(async () => {}),
      startKernel: vi.fn(async () => ({ kernelId: "control-kernel" })),
      stopKernel: vi.fn(async () => {}),
      bindInstrMcp: vi.fn(async () => {}),
      waitForControlFrontend: vi.fn(async () => {}),
      checkStation: vi.fn(async () => healthy()),
      requestGracefulStop: vi.fn(async () => ({ taskStatus: "stopped" })),
      runSafetyFinalization: vi.fn(async () => ({ finalReadbacks: { voltage: 0 } })),
      revokeDeviceWrites: vi.fn(async () => {}),
      recoverDeviceWrites: vi.fn(async () => {}),
      requestEmergencyStop: vi.fn(async () => ({ finalReadbacks: { voltage: 0 } })),
      verifySafetyState: vi.fn(async () => ({ safe: true, failedInstruments: [], readbacks: { voltage: 0 } })),
    };
    const supervisor = new DesktopLifecycleSupervisor(store, driver);

    const started = await supervisor.startExperiment({
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });

    vi.setSystemTime(new Date("2026-08-09T00:00:00.000Z"));
    const refreshedHealth = await supervisor.checkActiveControlStation(experiment.experimentId, false);

    expect(started.session.status).toBe("running");
    expect(refreshedHealth.endpointStatus).toBe("reachable");
    expect(supervisor.getControlSession()).toEqual({
      experimentId: experiment.experimentId,
      sessionId: started.session.sessionId,
    });
    expect(supervisor.getStatus()).toMatchObject({
      agent: "ready",
      kernel: "ready",
      instrMcp: "connected",
      controlSessionId: started.session.sessionId,
      safetyLock: false,
    });
    const persistedSession = store.getProject().experiments[0]!.sessions[0]!;
    expect(persistedSession).toMatchObject({
      sessionId: started.session.sessionId,
      status: "running",
    });
    expect("endedAt" in persistedSession).toBe(false);

    await supervisor.stopExperiment(experiment.experimentId);
  });
});
