import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSelectedPythonLayout, windowsVenvBaseInterpreter } from "../../src/desktop/runtime-environment-service.js";
import { CAPABILITY_WORKER } from "../../src/desktop/station-driver-capability-service.js";
import { suitePython } from "./suite-python.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "win32")("Windows capability sandbox host", () => {
  it("runs the real capability worker protocol inside the AppContainer job", () => {
    const runRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-windows-sandbox-probe-")));
    roots.push(runRoot);
    const pythonPath = suitePython();
    const layout = resolveSelectedPythonLayout(pythonPath);
    const childPython = windowsVenvBaseInterpreter(pythonPath) ?? layout.executableRealPath;
    const baseRuntimeRoot = layout.managedBasePrefixRealPath ?? (
      childPython === layout.executableRealPath ? layout.prefixRealPath : dirname(childPython)
    );
    const sitePackages = [
      join(layout.prefixRealPath, "Lib", "site-packages"),
      join(baseRuntimeRoot, "Lib", "site-packages"),
    ];
    const hostPath = resolve("dist/desktop/qdevbot-windows-sandbox-host.exe");
    const preparation = spawnSync(hostPath, [
      "--prepare-runtime",
      "--runtime-root", layout.prefixRealPath,
      "--base-runtime-root", baseRuntimeRoot,
      "--executable", childPython,
    ], {
      encoding: "utf8",
      timeout: 180_000,
      windowsHide: true,
    });
    expect({
      error: preparation.error?.message,
      signal: preparation.signal,
      status: preparation.status,
      stderr: preparation.stderr,
      stdout: preparation.stdout,
    }).toEqual({
      error: undefined,
      signal: null,
      status: 0,
      stderr: "",
      stdout: "{\"prepared\":true}\r\n",
    });
    const workerPath = join(runRoot, "capability-worker.py");
    const sourcePath = join(runRoot, "sandbox_probe.py");
    const requestPath = join(runRoot, "request.json");
    const source = [
      "import ctypes",
      "from qcodes.instrument import Instrument",
      "class SandboxProbe(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        ctypes.WinDLL('kernel32', use_last_error=True)",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='reading')",
      "",
    ].join("\n");
    writeFileSync(workerPath, CAPABILITY_WORKER, "utf8");
    writeFileSync(sourcePath, source, "utf8");
    writeFileSync(requestPath, `${JSON.stringify({
      artifactKind: "source",
      sourcePath,
      sourceSha256: createHash("sha256").update(source).digest("hex"),
      moduleName: "sandbox_probe",
      className: "SandboxProbe",
      qcodesVersion: "0.56.0",
      sitePackages,
      allowedReadRoots: [runRoot, layout.prefixRealPath, baseRuntimeRoot],
      constructorArguments: { name: "probe" },
      maxDepth: 8,
      maxItems: 2_048,
      maxOutputBytes: 2 * 1024 * 1024,
      maxSourceBytes: 512 * 1024,
    })}\n`, "utf8");
    const result = spawnSync(hostPath, [
      "--run-root", runRoot,
      "--runtime-root", layout.prefixRealPath,
      "--base-runtime-root", baseRuntimeRoot,
      "--timeout-ms", "30000",
      "--",
      childPython,
      "-I", "-S", "-B", workerPath, requestPath,
    ], {
      cwd: runRoot,
      encoding: "utf8",
      timeout: 40_000,
      windowsHide: true,
      env: {
        HOME: runRoot,
        USERPROFILE: runRoot,
        TEMP: runRoot,
        TMP: runRoot,
        TMPDIR: runRoot,
        QCODES_USER_PATH: ".\\.qcodes",
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONNOUSERSITE: "1",
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
        WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? process.env.SYSTEMROOT,
      },
    });

    expect({
      error: result.error?.message,
      signal: result.signal,
      status: result.status,
      stderr: result.stderr,
    }).toEqual({
      error: undefined,
      signal: null,
      status: 0,
      stderr: "",
    });
    const workerResult = JSON.parse(result.stdout.trim()) as {
      failureCode?: unknown;
      parameters: unknown[];
    };
    expect(workerResult).toMatchObject({
      qcodesVersion: "0.56.0",
      instrumentInstantiated: true,
      snapshotUpdateFalse: true,
      attempts: [],
    });
    expect(workerResult.failureCode).toBeUndefined();
    expect(workerResult.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: "reading", name: "reading" }),
    ]));
    expect(existsSync(join(runRoot, ".qcodes"))).toBe(false);
  }, 240_000);

  it("kills the attested Python job before returning from a wall-clock timeout", () => {
    const runRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-windows-sandbox-timeout-")));
    roots.push(runRoot);
    const pythonPath = suitePython();
    const layout = resolveSelectedPythonLayout(pythonPath);
    const childPython = windowsVenvBaseInterpreter(pythonPath) ?? layout.executableRealPath;
    const baseRuntimeRoot = layout.managedBasePrefixRealPath ?? (
      childPython === layout.executableRealPath ? layout.prefixRealPath : dirname(childPython)
    );
    const hostPath = resolve("dist/desktop/qdevbot-windows-sandbox-host.exe");
    const preparation = spawnSync(hostPath, [
      "--prepare-runtime",
      "--runtime-root", layout.prefixRealPath,
      "--base-runtime-root", baseRuntimeRoot,
      "--executable", childPython,
    ], { encoding: "utf8", timeout: 180_000, windowsHide: true });
    expect(preparation.status).toBe(0);
    const result = spawnSync(hostPath, [
      "--run-root", runRoot,
      "--runtime-root", layout.prefixRealPath,
      "--base-runtime-root", baseRuntimeRoot,
      "--timeout-ms", "2000",
      "--",
      childPython,
      "-I", "-S", "-B", "-c",
      "import os, time\nprint(os.getpid(), flush=True)\nwhile True: time.sleep(1)",
    ], {
      cwd: runRoot,
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
      env: {
        HOME: runRoot,
        USERPROFILE: runRoot,
        TEMP: runRoot,
        TMP: runRoot,
        TMPDIR: runRoot,
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONNOUSERSITE: "1",
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
        WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? process.env.SYSTEMROOT,
      },
    });
    expect({ status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr }).toEqual({
      status: 124,
      signal: null,
      stdout: expect.stringMatching(/^\d+\r?\n$/),
      stderr: "",
    });
    const pid = Number(result.stdout.trim());
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    expect(() => process.kill(pid, 0)).toThrow();
  }, 240_000);
});
