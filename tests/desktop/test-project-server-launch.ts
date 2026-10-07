import { afterEach, describe, expect, it } from "vitest";
import type { ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LocalDesktopRuntimeDriver } from "../../src/desktop/local-runtime-driver.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { windowsVenvBaseInterpreter } from "../../src/desktop/runtime-environment-service.js";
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

  it("spawns JupyterLab on the interpreter that runs Python, with the same launch context", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-project-server-spawn-"));
    roots.push(root);
    const projectPath = join(root, "project");
    DesktopProjectStore.create(projectPath, "Project server spawn");
    const fakeRuntime = writeFakeJupyterRuntime(root);
    const driver = new LocalDesktopRuntimeDriver({
      runtimeRoot: join(root, "runtime"),
      pythonPath: fakeRuntime.pythonPath,
      startTimeoutMs: 10_000,
    });
    const published: ChildProcess[] = [];
    const childProcessChannel = channel("child_process");
    const subscriber = (message: unknown): void => {
      const child = (message as { process?: unknown } | null)?.process;
      if (child && typeof child === "object" && typeof (child as { once?: unknown }).once === "function") {
        published.push(child as ChildProcess);
      }
    };
    childProcessChannel.subscribe(subscriber);

    try {
      await driver.startProjectServer(projectPath);
      const jupyterLab = published.filter((child) => child.spawnargs.includes("lab"));
      const expected = expectedLaunchContext(fakeRuntime.pythonPath);

      expect(jupyterLab).toHaveLength(1);
      // Windows spawns the base interpreter behind a venv redirector so the pid it
      // holds is the pid that attests; elsewhere (and for this non-venv fake) it is
      // the selected interpreter itself.
      expect(jupyterLab[0]!.spawnfile).toBe(windowsVenvBaseInterpreter(fakeRuntime.pythonPath) ?? fakeRuntime.pythonPath);
      expect(jupyterLab[0]!.spawnargs.slice(1, 5)).toEqual(["-I", "-S", "-B", "-c"]);
      expect(jupyterLab[0]!.spawnargs[5]).toContain(JSON.stringify(expected.importPath));
      expect(jupyterLab[0]!.spawnargs[5]).toContain(`for path in ${JSON.stringify(expected.dllDirectories)}`);
    } finally {
      childProcessChannel.unsubscribe(subscriber);
      await driver.stopProjectServer().catch(() => {});
      stopRecordedChildren(fakeRuntime.spawnLedgerPath);
    }
  });
});
