import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSelectedPythonLayout } from "../../src/desktop/runtime-environment-service.js";
import { suitePython } from "./suite-python.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform !== "win32")("Windows capability sandbox host", () => {
  it("launches the exact selected Python inside the AppContainer job with bounded stdio", () => {
    const runRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-windows-sandbox-probe-")));
    roots.push(runRoot);
    const pythonPath = suitePython();
    const layout = resolveSelectedPythonLayout(pythonPath);
    const sitePackages = [
      join(layout.prefixRealPath, "Lib", "site-packages"),
      join(layout.managedBasePrefixRealPath ?? layout.prefixRealPath, "Lib", "site-packages"),
    ];
    const hostPath = resolve("dist/desktop/qdevbot-windows-sandbox-host.exe");
    const preparation = spawnSync(hostPath, [
      "--prepare-runtime",
      "--runtime-root", layout.prefixRealPath,
      "--base-runtime-root", layout.managedBasePrefixRealPath ?? layout.prefixRealPath,
      "--executable", layout.executableRealPath,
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
    const result = spawnSync(hostPath, [
      "--run-root", runRoot,
      "--runtime-root", layout.prefixRealPath,
      "--base-runtime-root", layout.managedBasePrefixRealPath ?? layout.prefixRealPath,
      "--timeout-ms", "5000",
      "--",
      layout.executableRealPath,
      "-I", "-S", "-B", "-c",
      `import os, sys\nsys.path[:0] = ${JSON.stringify(sitePackages)}\nimport qcodes\nfrom qcodes.utils.path_helpers import get_qcodes_user_path\nassert os.path.normcase(os.path.abspath(get_qcodes_user_path())) == os.path.normcase(os.path.join(os.getcwd(), '.qcodes'))\nprint('sandbox-host-ok')`,
    ], {
      cwd: runRoot,
      encoding: "utf8",
      timeout: 10_000,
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
      stdout: result.stdout,
    }).toEqual({
      error: undefined,
      signal: null,
      status: 0,
      stderr: "",
      stdout: "sandbox-host-ok\r\n",
    });
    expect(existsSync(join(runRoot, ".qcodes"))).toBe(false);
  }, 240_000);

  it("kills the attested Python job before returning from a wall-clock timeout", () => {
    const runRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-windows-sandbox-timeout-")));
    roots.push(runRoot);
    const layout = resolveSelectedPythonLayout(suitePython());
    const hostPath = resolve("dist/desktop/qdevbot-windows-sandbox-host.exe");
    const preparation = spawnSync(hostPath, [
      "--prepare-runtime",
      "--runtime-root", layout.prefixRealPath,
      "--base-runtime-root", layout.managedBasePrefixRealPath ?? layout.prefixRealPath,
      "--executable", layout.executableRealPath,
    ], { encoding: "utf8", timeout: 180_000, windowsHide: true });
    expect(preparation.status).toBe(0);
    const result = spawnSync(hostPath, [
      "--run-root", runRoot,
      "--runtime-root", layout.prefixRealPath,
      "--base-runtime-root", layout.managedBasePrefixRealPath ?? layout.prefixRealPath,
      "--timeout-ms", "2000",
      "--",
      layout.executableRealPath,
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
