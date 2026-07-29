import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";
import type { DesktopStationControlDescriptorV1 } from "../../src/desktop/contract.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.env.QDEVBOT_REAL_RUNTIME_TEST !== "1")("LocalDesktopRuntimeDriver integration", () => {
  it("starts real Jupyter sessions, binds InstrMCP, and reads a QCoDeS simulator", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-real-runtime-"));
    roots.push(root);
    const projectPath = join(root, "project");
    const store = DesktopProjectStore.create(projectPath, "Runtime Integration");
    const registry = new DesktopStationRegistry(join(root, "stations"));
    const descriptor: DesktopStationControlDescriptorV1 = {
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [{ instrument: "demo_gate", parameter: "dac1" }], identityQueries: [] },
      safetyProvider: {
        providerId: "test.runtime-smoke-provider",
        providerRevision: "d".repeat(64),
        abortSummary: "Abort simulator",
        finalizationSummary: "Finalize simulator",
        finalReadbacks: [{ instrument: "demo_gate", parameter: "dac1" }],
        preserveStateSupported: false,
      },
    };
    const station = registry.createSimulated(descriptor, "ready");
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

      expect(endpoint).toEqual({
        url: "http://127.0.0.1:8123/mcp",
        transport: "http",
        local: true,
      });
      expect(health).toMatchObject({
        endpointStatus: "reachable",
        failures: [],
        instruments: [expect.objectContaining({ id: "demo_gate", status: "healthy" })],
      });
      await driver.stopKernel(control.kernelId);
    } finally {
      await driver.stopProjectServer();
    }
  }, 90_000);
});
