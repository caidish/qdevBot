import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopStationRegistry, type DesktopStationSnapshot } from "../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../src/desktop/simulated-station-provider.js";
import { writeFakeInterpreter } from "./fake-interpreter.js";

/**
 * S04 keeps the Windows-line protection around the frozen-runtime launch: the
 * snapshot is read again after the (slow) runtime probe, and a launch whose
 * snapshot changed in between is refused before any kernel spec is written.
 */

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface SnapshotRereadInternals {
  runtimePath: string | null;
  baseUrl: string | null;
  token: string | null;
  getExactRuntimeDependencies(): string[];
  parseStationSnapshot(projectPath: string, snapshotId: string): DesktopStationSnapshot;
  providerForSnapshotId(snapshotId: string): Promise<unknown>;
  requireSimulatedProvider(snapshot: unknown): Promise<unknown>;
  removeOrphanNotebookSessions(notebookPath: string): Promise<void>;
}

describe("control kernel launch snapshot re-read (S04)", () => {
  it("refuses the launch when the frozen snapshot changes while the runtime is probed", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-s04-snapshot-reread-"));
    roots.push(root);
    const environment = join(root, "frozen-env");
    mkdirSync(environment, { recursive: true });
    const frozenPython = writeFakeInterpreter(environment, "frozen-python", [
      "const code = args[args.indexOf('-c') + 1] ?? '';",
      "if (!code.includes('pywin32_evidence')) process.exit(3);",
      "process.stdout.write(JSON.stringify(typeof __qdevbotFakeDiscovery === 'undefined'",
      "  ? { prefix: __dirname, scripts: __dirname, pythonVersion: '3.12.12', paths: [__dirname], external: [] }",
      "  : __qdevbotFakeDiscovery) + '\\n');",
    ].join("\n"));
    const projectPath = join(root, "project");
    const store = DesktopProjectStore.create(projectPath, "Snapshot re-read");
    const registry = new DesktopStationRegistry(join(root, "stations"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const experiment = store.createExperiment({ name: "Re-read", stationId: station.stationId });
    const driver = new LocalDesktopRuntimeDriver({
      projectPath,
      pythonPath: frozenPython,
      runtimeRoot: join(root, "runtime"),
      resolveControlPythonPath: () => frozenPython,
    });
    const internals = driver as unknown as SnapshotRereadInternals;
    vi.spyOn(internals, "getExactRuntimeDependencies").mockReturnValue([]);
    const snapshot = registry.snapshot(projectPath, station.stationId, driver.getRuntimeIdentity());
    store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);
    const runtimePath = join(root, "runtime", "project");
    mkdirSync(runtimePath, { recursive: true });
    internals.runtimePath = runtimePath;
    internals.baseUrl = "http://127.0.0.1:9";
    internals.token = "token";
    vi.spyOn(internals, "providerForSnapshotId").mockResolvedValue({});
    vi.spyOn(internals, "requireSimulatedProvider").mockResolvedValue({
      start: async () => ({ url: "http://127.0.0.1:9/", token: "simulator-token" }),
      stop: async () => {},
    });
    const removeOrphans = vi.spyOn(internals, "removeOrphanNotebookSessions").mockResolvedValue();
    const parse = internals.parseStationSnapshot.bind(driver);
    let reads = 0;
    vi.spyOn(internals, "parseStationSnapshot").mockImplementation((path, snapshotId) => {
      reads += 1;
      const parsed = parse(path, snapshotId);
      return reads === 1 ? parsed : { ...parsed, runtimeFingerprintHash: "f".repeat(64) };
    });

    await expect(driver.startKernel(projectPath, experiment.experimentId, "control", snapshot.snapshotId, {
      projectId: store.getProject().projectId,
      experimentId: experiment.experimentId,
      sessionId: "session-s04",
      stationSnapshotId: snapshot.snapshotId,
    })).rejects.toThrow("Station snapshot or runtime fingerprint changed while the control launch context was validated.");

    const kernelName = `qdevbot-control-${snapshot.snapshotId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}`;
    expect(existsSync(join(runtimePath, "jupyter-path", "kernels", kernelName))).toBe(false);
    expect(removeOrphans).not.toHaveBeenCalled();
  });
});
