import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, isAbsolute } from "node:path";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../src/desktop/simulated-station-provider.js";
import { resolveSelectedPythonLayout } from "../../src/desktop/runtime-environment-service.js";
import { suitePython } from "./suite-python.js";

/**
 * Real-runtime check for H9 and C-x.1, opt-in like the other real-runtime
 * suites. It needs two complete Desktop runtimes: the selected one
 * (QDEVBOT_TEST_PYTHON / the suite default) runs JupyterLab, and
 * QDEVBOT_FROZEN_TEST_PYTHON is the interpreter the Station was frozen on.
 * A plain copy of the selected venv is enough. Nothing here opens a window.
 */

const frozenPython = process.env.QDEVBOT_FROZEN_TEST_PYTHON;
const roots: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

// The native realpath expands Windows 8.3 short names, as Python's does; the
// JS one keeps them, so paths spelled differently would not compare.
function canonical(path: string): string {
  return process.platform === "win32" ? realpathSync.native(path).toLowerCase() : realpathSync(path);
}

function within(root: string, candidate: string): boolean {
  const relation = relative(canonical(root), canonical(candidate));
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

function sameFile(left: string, right: string): boolean {
  return canonical(left) === canonical(right);
}

const kernelIdentityProbe = [
  "import json, pathlib, queue, sys, time",
  "from jupyter_client import BlockingKernelClient",
  "matches = list(pathlib.Path(sys.argv[1]).glob('**/kernel-' + sys.argv[2] + '.json'))",
  "assert len(matches) == 1, matches",
  "client = BlockingKernelClient(connection_file=str(matches[0]))",
  "client.load_connection_file()",
  "client.start_channels()",
  "try:",
  "    client.wait_for_ready(timeout=30)",
  "    code = 'import json as _j, sys as _s, qcodes as _q\\nopen(' + repr(sys.argv[3]) + \", 'w', encoding='utf-8').write(_j.dumps({'executable': _s.executable, 'prefix': _s.prefix, 'qcodes': _q.__file__, 'path': list(_s.path)}))\"",
  "    message_id = client.execute(code, store_history=False, allow_stdin=False)",
  "    deadline = time.monotonic() + 30",
  "    while time.monotonic() < deadline:",
  "        try:",
  "            reply = client.get_shell_msg(timeout=1)",
  "        except queue.Empty:",
  "            continue",
  "        if reply.get('parent_header', {}).get('msg_id') != message_id:",
  "            continue",
  "        assert reply.get('content', {}).get('status') == 'ok', reply",
  "        break",
  "    else:",
  "        raise RuntimeError('identity probe execute reply timed out')",
  "finally:",
  "    client.stop_channels()",
].join("\n");

describe.skipIf(process.env.QDEVBOT_REAL_RUNTIME_TEST !== "1" || !frozenPython)("frozen Station runtime on the real stack", () => {
  it("runs the control kernel on the frozen interpreter and refuses a kernel started on any other", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-real-frozen-runtime-"));
    roots.push(root);
    const selectedPython = suitePython();
    const frozen = frozenPython!;
    expect(sameFile(selectedPython, frozen), "the two runtimes must be different interpreters").toBe(false);
    const projectPath = join(root, "project");
    const store = DesktopProjectStore.create(projectPath, "Frozen runtime");
    const registry = new DesktopStationRegistry(join(root, "stations"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const experiment = store.createExperiment({ name: "Frozen", stationId: station.stationId });
    const runtimeRoot = join(root, "runtime");
    const driver = new LocalDesktopRuntimeDriver({
      projectPath,
      pythonPath: selectedPython,
      runtimeRoot,
      startTimeoutMs: 60_000,
      resolveControlPythonPath: () => frozen,
    });
    const snapshot = registry.snapshot(projectPath, station.stationId, driver.getRuntimeIdentity());
    store.freezeExperimentStation(experiment.experimentId, snapshot.snapshotId);
    const scope = {
      projectId: store.getProject().projectId,
      experimentId: experiment.experimentId,
      sessionId: "session-real-frozen",
      stationSnapshotId: snapshot.snapshotId,
    };
    const frozenRoot = resolveSelectedPythonLayout(frozen).prefixRealPath;
    const selectedRoot = resolveSelectedPythonLayout(selectedPython).prefixRealPath;

    try {
      await driver.startProjectServer(projectPath);
      const control = await driver.startKernel(projectPath, experiment.experimentId, "control", snapshot.snapshotId, scope);
      const reportPath = join(root, "kernel-identity.json");
      execFileSync(selectedPython, ["-c", kernelIdentityProbe, runtimeRoot, control.kernelId, reportPath], { timeout: 90_000 });
      const report = JSON.parse(readFileSync(reportPath, "utf8")) as {
        executable: string;
        prefix: string;
        qcodes: string;
        path: string[];
      };
      console.info(`[frozen-runtime] kernel sys.executable=${report.executable} sys.prefix=${report.prefix} qcodes=${report.qcodes}`);

      expect(sameFile(report.executable, frozen)).toBe(true);
      expect(within(frozenRoot, report.qcodes)).toBe(true);
      expect(report.path.filter((entry) => {
        try { return within(selectedRoot, entry); } catch { return false; }
      })).toEqual([]);
      await driver.stopKernel(control.kernelId, { preserveSessionAuthority: true });

      // The kernel spec names the frozen interpreter; start the kernel on the
      // selected one instead, as a confused launcher would.
      const kernelName = `qdevbot-control-${snapshot.snapshotId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}`;
      const internals = driver as unknown as { removeOrphanNotebookSessions(path: string): Promise<void>; runtimePath: string };
      const removeOrphans = internals.removeOrphanNotebookSessions.bind(driver);
      vi.spyOn(internals, "removeOrphanNotebookSessions").mockImplementation(async (notebookPath) => {
        const kernelJsonPath = join(internals.runtimePath, "jupyter-path", "kernels", kernelName, "kernel.json");
        const kernelSpec = JSON.parse(readFileSync(kernelJsonPath, "utf8")) as { argv: string[] };
        kernelSpec.argv[0] = selectedPython;
        writeFileSync(kernelJsonPath, `${JSON.stringify(kernelSpec, null, 2)}\n`, "utf8");
        return removeOrphans(notebookPath);
      });
      await expect(driver.startKernel(projectPath, experiment.experimentId, "control", snapshot.snapshotId, scope))
        .rejects.toThrow(/Control kernel Python is not the interpreter the launcher chose/);
    } finally {
      await driver.stopProjectServer();
    }
  }, 300_000);
});
