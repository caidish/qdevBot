import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { writeFakeJupyterRuntime } from "./fake-jupyter-runtime-support.js";

/**
 * The Project server (JupyterLab) and its analysis kernel are launched from
 * the selected interpreter's probed runtime: the same code path on every
 * platform, with the Windows-only parts (pywin32 DLL directories) empty on
 * macOS/Linux.
 */

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function stopRecordedChildren(spawnLedgerPath: string): void {
  if (!existsSync(spawnLedgerPath)) return;
  for (const line of readFileSync(spawnLedgerPath, "utf8").split("\n").filter(Boolean)) {
    const pid = (JSON.parse(line) as { pid?: unknown }).pid;
    if (typeof pid === "number" && pid > 0) {
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
  }
}

/** What the fake interpreter reports to the runtime probe. */
function expectedLaunchContext(pythonPath: string): { importPath: string; dllDirectories: string[] } {
  if (process.platform === "win32") {
    const environmentRoot = realpathSync(dirname(pythonPath));
    return { importPath: environmentRoot, dllDirectories: [join(environmentRoot, "pywin32_system32")] };
  }
  return { importPath: realpathSync("/usr/lib"), dllDirectories: [] };
}

describe("Project server launch from the selected runtime", () => {
  it("writes the selected interpreter's complete launch context into the analysis kernel spec", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-analysis-kernelspec-"));
    roots.push(root);
    const projectPath = join(root, "project");
    DesktopProjectStore.create(projectPath, "Analysis kernel spec");
    const runtimeRoot = join(root, "runtime");
    const fakeRuntime = writeFakeJupyterRuntime(root);
    const driver = new LocalDesktopRuntimeDriver({ runtimeRoot, pythonPath: fakeRuntime.pythonPath, startTimeoutMs: 10_000 });

    try {
      await driver.startProjectServer(projectPath);
      const projectRuntime = join(
        runtimeRoot,
        createHash("sha256").update(realpathSync(projectPath)).digest("hex").slice(0, 16),
      );
      const kernelSpec = JSON.parse(readFileSync(
        join(projectRuntime, "jupyter-path", "kernels", "qdevbot-analysis", "kernel.json"),
        "utf8",
      )) as { argv: string[] };
      const expected = expectedLaunchContext(fakeRuntime.pythonPath);

      expect(kernelSpec.argv[0]).toBe(fakeRuntime.pythonPath);
      expect(kernelSpec.argv[5]).toContain(JSON.stringify(expected.importPath));
      expect(kernelSpec.argv[5]).toContain(`for path in ${JSON.stringify(expected.dllDirectories)}`);
    } finally {
      await driver.stopProjectServer().catch(() => {});
      stopRecordedChildren(fakeRuntime.spawnLedgerPath);
    }
  });
});
