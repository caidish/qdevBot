import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../src/desktop/simulated-station-provider.js";
import { writeFakeInterpreter } from "./fake-interpreter.js";

/**
 * Hazard H9: a Station frozen on interpreter A must start its control kernel
 * on A, with A's import paths and A's environment root, even when the
 * researcher has since selected interpreter B. The two fake interpreters below
 * answer the runtime probe with their own directory as the environment, so
 * every value in the generated kernel spec says which interpreter it came from.
 */

const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function writeProbeAnsweringInterpreter(directory: string, name: string): string {
  mkdirSync(directory, { recursive: true });
  return writeFakeInterpreter(directory, name, [
    "const code = args[args.indexOf('-c') + 1] ?? '';",
    "if (!code.includes('pywin32_evidence')) process.exit(3);",
    "process.stdout.write(JSON.stringify(typeof __qdevbotFakeDiscovery === 'undefined'",
    "  ? { prefix: __dirname, scripts: __dirname, pythonVersion: '3.12.12', paths: [__dirname], external: [] }",
    "  : __qdevbotFakeDiscovery) + '\\n');",
  ].join("\n"));
}

interface ControlLaunchInternals {
  runtimePath: string | null;
  baseUrl: string | null;
  token: string | null;
  getExactRuntimeDependencies(): string[];
  providerForSnapshotId(snapshotId: string): Promise<unknown>;
  requireSimulatedProvider(snapshot: unknown): Promise<unknown>;
  removeOrphanNotebookSessions(notebookPath: string): Promise<void>;
}

describe("control kernel launch on a frozen Station runtime (H9)", () => {
  it("takes the interpreter, import paths and environment root from the frozen interpreter, not the selected one", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-h9-frozen-runtime-"));
    roots.push(root);
    const frozenDirectory = join(root, "frozen-env");
    const selectedDirectory = join(root, "selected-env");
    const frozenPython = writeProbeAnsweringInterpreter(frozenDirectory, "frozen-python");
    const selectedPython = writeProbeAnsweringInterpreter(selectedDirectory, "selected-python");
    const frozenRoot = realpathSync(frozenDirectory);
    const selectedRoot = realpathSync(selectedDirectory);

    const projectPath = join(root, "project");
    const store = DesktopProjectStore.create(projectPath, "Frozen runtime");
    const registry = new DesktopStationRegistry(join(root, "stations"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const experiment = store.createExperiment({ name: "Frozen", stationId: station.stationId });
    const driver = new LocalDesktopRuntimeDriver({
      projectPath,
      pythonPath: selectedPython,
      runtimeRoot: join(root, "runtime"),
      resolveControlPythonPath: () => frozenPython,
    });
    const internals = driver as unknown as ControlLaunchInternals;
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
    vi.spyOn(internals, "removeOrphanNotebookSessions")
      .mockRejectedValue(new Error("stop after the control kernel spec was written"));

    await expect(driver.startKernel(projectPath, experiment.experimentId, "control", snapshot.snapshotId, {
      projectId: store.getProject().projectId,
      experimentId: experiment.experimentId,
      sessionId: "session-h9",
      stationSnapshotId: snapshot.snapshotId,
    })).rejects.toThrow("stop after the control kernel spec was written");

    const kernelName = `qdevbot-control-${snapshot.snapshotId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}`;
    const kernelDirectory = join(runtimePath, "jupyter-path", "kernels", kernelName);
    const kernelSpec = JSON.parse(readFileSync(join(kernelDirectory, "kernel.json"), "utf8")) as { argv: string[] };
    const launcher = kernelSpec.argv[5]!;
    const startup = readFileSync(join(kernelDirectory, "qdevbot_startup.py"), "utf8");

    expect(kernelSpec.argv[0]).toBe(frozenPython);
    expect(launcher).toContain(JSON.stringify(frozenRoot).slice(1, -1));
    expect(launcher).not.toContain(JSON.stringify(selectedRoot).slice(1, -1));
    expect(startup).toContain(`__qdb_environment_root = pathlib.Path(${JSON.stringify(frozenRoot)}).resolve(strict=True)`);
    expect(startup).not.toContain(JSON.stringify(selectedRoot));
  });
});
