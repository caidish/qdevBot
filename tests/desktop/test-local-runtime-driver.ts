import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyReadingsAgainstBounds,
  captureFrozenStationExecutionPayload,
  declaredStationHealthQueries,
  LocalDesktopRuntimeDriver,
  matchesActiveCellFrontendSnapshot,
  normalizeQcodesParameterBounds,
} from "../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import type { DesktopStationSnapshot } from "../../src/desktop/station-registry.js";
import {
  SIMULATED_STATION_DRIVER_FILENAME,
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  simulatedStationControlDescriptor,
} from "../../src/desktop/simulated-station-provider.js";

const roots: string[] = [];

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function frozenSimulatorSnapshot(root: string): DesktopStationSnapshot {
  const profilePath = join(root, "station.yaml");
  const driverPath = join(root, SIMULATED_STATION_DRIVER_FILENAME);
  const descriptorPath = join(root, "control.json");
  const manifestPath = join(root, "snapshot.json");
  mkdirSync(root, { recursive: true });
  writeFileSync(profilePath, SIMULATED_STATION_PROFILE_YAML);
  writeFileSync(driverPath, SIMULATED_STATION_DRIVER_SOURCE);
  writeFileSync(descriptorPath, JSON.stringify(simulatedStationControlDescriptor()));
  return {
    snapshotId: "qdsnap_test",
    stationId: "qdst_test",
    profilePath,
    manifestPath,
    profileHash: sha256(SIMULATED_STATION_PROFILE_YAML),
    controlDescriptorPath: descriptorPath,
    controlDescriptorHash: sha256(JSON.stringify(simulatedStationControlDescriptor())),
    safetyProvider: {
      providerId: SIMULATED_STATION_PROVIDER_ID,
      providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
    },
    driverSources: [{
      relativePath: SIMULATED_STATION_DRIVER_FILENAME,
      path: driverPath,
      sha256: sha256(SIMULATED_STATION_DRIVER_SOURCE),
    }],
    interpreter: "/managed/python",
    dependencies: ["qcodes==0.56.0"],
    endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    createdAt: "2026-07-29T00:00:00.000Z",
    executionTrustStatus: "bundled-pinned",
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("LocalDesktopRuntimeDriver validator projection", () => {
  it("requires a real active-cell snapshot before treating the consent frontend as ready", () => {
    expect(matchesActiveCellFrontendSnapshot({ cell_type: "code", cell_index: 0, cell_content: "" })).toBe(true);
    expect(matchesActiveCellFrontendSnapshot({ cell_type: "code", cell_index: 0, cell_content: null })).toBe(false);
    expect(matchesActiveCellFrontendSnapshot({ message: "No editing cell captured from frontend." })).toBe(false);
    expect(matchesActiveCellFrontendSnapshot(null)).toBe(false);
  });

  it("captures exact authenticated Station YAML and driver bytes for path-free kernel execution", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-execution-payload-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);

    expect(captureFrozenStationExecutionPayload(snapshot)).toEqual({
      stationYaml: SIMULATED_STATION_PROFILE_YAML,
      drivers: [{
        moduleName: "qdevbot_desktop_simulator",
        sourceSha256: sha256(SIMULATED_STATION_DRIVER_SOURCE),
        source: SIMULATED_STATION_DRIVER_SOURCE,
      }],
    });
  });

  it("fails closed when executable Station bytes change after snapshot validation", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-execution-drift-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);

    writeFileSync(snapshot.profilePath, `${SIMULATED_STATION_PROFILE_YAML}# replaced\n`);
    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow(/no longer matches the frozen Station authority/);

    writeFileSync(snapshot.profilePath, SIMULATED_STATION_PROFILE_YAML);
    writeFileSync(snapshot.driverSources[0].path, `${SIMULATED_STATION_DRIVER_SOURCE}\n# replaced\n`);
    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow(/no longer matches the frozen Station authority/);
  });

  it("refuses symlinked executable inputs even when their bytes match", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-execution-symlink-"));
    roots.push(root);
    const snapshot = frozenSimulatorSnapshot(root);
    const target = join(root, "driver-target.py");
    writeFileSync(target, SIMULATED_STATION_DRIVER_SOURCE);
    rmSync(snapshot.driverSources[0].path);
    symlinkSync(target, snapshot.driverSources[0].path);

    expect(() => captureFrozenStationExecutionPayload(snapshot)).toThrow();
  });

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
  it("starts the real stack, executes its publisher in the control kernel, and refuses readiness without consent", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-real-runtime-"));
    roots.push(root);
    const projectPath = join(root, "project");
    const store = DesktopProjectStore.create(projectPath, "Runtime Integration");
    const projectShadowMarker = join(root, "project-shadow-imported.txt");
    writeFileSync(join(projectPath, "secrets.py"), [
      "from pathlib import Path",
      `Path(${JSON.stringify(projectShadowMarker)}).write_text('unsafe project import')`,
      "raise RuntimeError('Project shadow module must never load during managed runtime startup')",
      "",
    ].join("\n"));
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
      expect(existsSync(projectShadowMarker)).toBe(false);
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
      expect(existsSync(projectShadowMarker)).toBe(false);
      const endpoint = await driver.bindInstrMcp(control.kernelId, snapshot.snapshotId);
      const health = await driver.checkStation(snapshot.snapshotId);
      const outputDirectory = join(projectPath, "data", experiment.experimentId);
      mkdirSync(outputDirectory, { recursive: true });
      const outputContent = "gate_x,gate_y,current\n0,0,1\n1,0,2\n0,1,3\n1,1,4\n";
      writeFileSync(join(outputDirectory, "map.csv"), outputContent);
      const publishPayload = {
        measurements: [{
          measurementId: "real-map",
          completed: 4,
          total: 4,
          unit: "points",
          status: "completed",
          series: { current: [{ x: 0, y: 1 }, { x: 1, y: 2 }] },
          map: {
            xChannel: "gate_x",
            yChannel: "gate_y",
            valueChannel: "current",
            width: 2,
            height: 2,
            values: [1, 2, 3, 4],
          },
        }],
        outputs: [{
          outputId: "real-map-csv-v1",
          measurementId: "real-map",
          relativePath: `data/${experiment.experimentId}/map.csv`,
          sourceKind: "qdevbot",
        }],
      };
      const publisherProbe = [
        "import json, pathlib, queue, sys, time",
        "from jupyter_client import BlockingKernelClient",
        "matches = list(pathlib.Path(sys.argv[1]).glob('**/kernel-' + sys.argv[2] + '.json'))",
        "assert len(matches) == 1, matches",
        "payload = json.loads(sys.argv[3])",
        "client = BlockingKernelClient(connection_file=str(matches[0]))",
        "client.load_connection_file()",
        "client.start_channels()",
        "try:",
        "    client.wait_for_ready(timeout=15)",
        "    message_id = client.execute('qdevbot_publish_observability(' + repr(payload) + ')', store_history=False, allow_stdin=False)",
        "    deadline = time.monotonic() + 15",
        "    while time.monotonic() < deadline:",
        "        try:",
        "            reply = client.get_shell_msg(timeout=1)",
        "        except queue.Empty:",
        "            continue",
        "        if reply.get('parent_header', {}).get('msg_id') != message_id:",
        "            continue",
        "        assert reply.get('header', {}).get('msg_type') == 'execute_reply', reply",
        "        assert reply.get('content', {}).get('status') == 'ok', reply",
        "        break",
        "    else:",
        "        raise RuntimeError('publisher execute reply timed out')",
        "finally:",
        "    client.stop_channels()",
      ].join("\n");
      execFileSync("/Users/andrewwayne/anaconda3/envs/instrMCPdev/bin/python", [
        "-c",
        publisherProbe,
        join(root, "runtime"),
        control.kernelId,
        JSON.stringify(publishPayload),
      ], { timeout: 40_000 });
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
        consentEvents: [],
        measurements: [{
          measurementId: "real-map",
          completed: 4,
          total: 4,
          status: "completed",
          series: { current: [{ x: 0, y: 1 }, { x: 1, y: 2 }] },
          map: { width: 2, height: 2, values: [1, 2, 3, 4] },
        }],
        outputs: [{
          outputId: "real-map-csv-v1",
          measurementId: "real-map",
          relativePath: `data/${experiment.experimentId}/map.csv`,
          sourceKind: "qdevbot",
          contentSha256: createHash("sha256").update(outputContent).digest("hex"),
        }],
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
