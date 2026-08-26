import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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
      "-I", "-S", "-B", "-c", "print('sandbox-host-ok')",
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
  }, 240_000);
});
