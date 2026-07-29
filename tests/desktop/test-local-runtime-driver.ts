import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyReadingsAgainstBounds,
  declaredStationHealthQueries,
  LocalDesktopRuntimeDriver,
  normalizeQcodesParameterBounds,
} from "../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../src/desktop/simulated-station-provider.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("LocalDesktopRuntimeDriver validator projection", () => {
  it("accepts only finite QCoDeS validator bounds and classifies fresh readbacks", () => {
    expect(normalizeQcodesParameterBounds({ vals: { type: "Numbers", min_value: -1, max_value: 1 } })).toEqual({ min: -1, max: 1 });
    expect(normalizeQcodesParameterBounds({ vals: { type: "Anything" } })).toBeNull();
    expect(normalizeQcodesParameterBounds({ vals: { min_value: Number.NaN, max_value: "1" } })).toBeNull();
    expect(classifyReadingsAgainstBounds({ dac1: 0.5 }, { "dac1.min": -1, "dac1.max": 1 })).toEqual({ status: "healthy" });
    expect(classifyReadingsAgainstBounds({ dac1: 1.5 }, { "dac1.min": -1, "dac1.max": 1 })).toEqual({
      status: "degraded",
      error: "Live value outside declared bounds: dac1=1.5 (expected -1…1).",
    });
  });

  it("executes both declared health readbacks and read-only identity queries as fresh reads", () => {
    expect(declaredStationHealthQueries({
      schemaVersion: "qdevbot.station-control/1",
      health: {
        readbacks: [{ instrument: "source", parameter: "voltage" }],
        identityQueries: [{ instrument: "wrapper", parameter: "status" }],
      },
      safetyProvider: simulatedStationControlDescriptor().safetyProvider,
    })).toEqual([
      { instrument: "source", parameter: "voltage", fresh: true },
      { instrument: "wrapper", parameter: "status", fresh: true },
    ]);
  });
});

describe.skipIf(process.env.QDEVBOT_REAL_RUNTIME_TEST !== "1")("LocalDesktopRuntimeDriver integration", () => {
  it("starts the real stack but refuses control readiness without a JupyterLab consent frontend", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-real-runtime-"));
    roots.push(root);
    const projectPath = join(root, "project");
    const store = DesktopProjectStore.create(projectPath, "Runtime Integration");
    const registry = new DesktopStationRegistry(join(root, "stations"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const experiment = store.createExperiment({ name: "Simulator", stationId: station.stationId });
    const driver = new LocalDesktopRuntimeDriver({
      pythonPath: "/Users/andrewwayne/anaconda3/envs/instrMCPdev/bin/python",
      runtimeRoot: join(root, "runtime"),
      startTimeoutMs: 60_000,
    });
    const identity = driver.getRuntimeIdentity();
    const snapshot = registry.snapshot(projectPath, station.stationId, identity);
    store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);

    try {
      const server = await driver.startProjectServer(projectPath);
      expect(server.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/lab\?token=/);
      const jupyterPage = await fetch(server.url);
      expect(jupyterPage.ok).toBe(true);
      expect(jupyterPage.headers.get("content-security-policy")).toContain("frame-ancestors 'self' https://*.vscode-cdn.net");

      const analysis = await driver.startKernel(projectPath, experiment.experimentId, "analysis");
      expect(analysis.kernelId).toEqual(expect.any(String));
      await driver.stopKernel(analysis.kernelId);

      const control = await driver.startKernel(
        projectPath,
        experiment.experimentId,
        "control",
        snapshot.snapshotId,
      );
      const endpoint = await driver.bindInstrMcp(control.kernelId, snapshot.snapshotId);
      const health = await driver.checkStation(snapshot.snapshotId);
      const live = await driver.readLiveObservability(snapshot.snapshotId);
      expect(existsSync(join(projectPath, "data", experiment.experimentId, "qcodes.db"))).toBe(true);

      expect(endpoint).toEqual({
        url: "http://127.0.0.1:8123/mcp",
        transport: "http",
        local: true,
      });
      expect(health).toMatchObject({
        endpointStatus: "reachable",
        failures: ["InstrMCP consent frontend is not attested for the active control kernel."],
        instruments: [expect.objectContaining({
          id: "demo_gate",
          status: "healthy",
          limits: { "dac1.min": -1, "dac1.max": 1 },
        })],
      });
      expect(health.instruments.map((instrument) => instrument.id)).toEqual(["demo_gate"]);
      expect(live).toMatchObject({
        checkedAt: expect.any(String),
        readings: [{ instrumentId: "demo_gate", values: { dac1: 0 } }],
        measurements: [],
      });
      await driver.stopKernel(control.kernelId);
      await expect(driver.requestEmergencyStop(snapshot.snapshotId, {
        operationId: "runtime-smoke-emergency",
        reason: "prove the provider does not depend on the kernel",
      })).resolves.toEqual({ finalReadbacks: { "demo_gate.dac1": 0 } });
      await driver.stopProjectServer();

      const restartedDesktop = new LocalDesktopRuntimeDriver({
        projectPath,
        pythonPath: "/Users/andrewwayne/anaconda3/envs/instrMCPdev/bin/python",
        runtimeRoot: join(root, "runtime-restarted"),
      });
      await expect(restartedDesktop.verifySafetyState(snapshot.snapshotId)).resolves.toEqual({
        safe: true,
        failedInstruments: [],
        readbacks: { "demo_gate.dac1": 0 },
      });
      await restartedDesktop.stopProjectServer();
    } finally {
      await driver.stopProjectServer();
    }
  }, 90_000);
});
