import { existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  defaultDesktopEnvironment,
  defaultDesktopPython,
  pythonForEnvironment,
  resolveSelectedPythonLayout,
  type DesktopEnvironmentKind,
} from "../../src/desktop/runtime-environment-service.js";

/**
 * A real interpreter for suites that spawn Python.
 *
 * Three suites each hard-coded `~/anaconda3/envs/instrMCPdev/bin/python`. Two
 * things were wrong with that and both showed up only off macOS. The layout is
 * POSIX — a Windows Conda environment keeps `python.exe` at its root — and more
 * fundamentally the environment need not exist at all, so the suites failed on
 * the spawn rather than on anything they assert, which reads as a platform
 * defect and is not one.
 *
 * The same default now lives in `defaultDesktopPython`, because the production
 * constructors carried that Conda path too and a suite that resolves its
 * interpreter differently from the code under test is measuring something else.
 * `QDEVBOT_TEST_PYTHON` stays a separate override so a suite can be pointed at
 * one interpreter without redirecting the product's own default.
 */
export function suitePython(): string {
  return process.env.QDEVBOT_TEST_PYTHON ?? defaultDesktopPython();
}

/**
 * The same interpreter as a selectable environment.
 *
 * A suite that calls `DesktopRuntimeEnvironmentService.select` needs the kind
 * and the environment root, not the executable. Deriving them from the path —
 * `select("conda", dirname(dirname(python)))` — only works for the POSIX
 * `bin/python` layout and only when the environment really is a Conda one.
 * Off macOS it named `<managed>\venv` as a Conda root, `select` found no
 * `python.exe` there, and the whole suite was reported skipped.
 */
export function suiteEnvironment(): { kind: DesktopEnvironmentKind; path: string } {
  if (process.env.QDEVBOT_TEST_PYTHON) {
    const pythonPath = resolve(process.env.QDEVBOT_TEST_PYTHON);
    const layout = resolveSelectedPythonLayout(pythonPath);
    if (layout.managedRelocatable) return { kind: "managed", path: layout.declaredRootRealPath };
    const path = process.platform === "win32" && basename(dirname(pythonPath)).toLowerCase() !== "scripts"
      ? dirname(pythonPath)
      : dirname(dirname(pythonPath));
    const kind: DesktopEnvironmentKind = existsSync(join(path, "pyvenv.cfg")) ? "venv" : "conda";
    if (resolve(pythonForEnvironment(path, kind)) !== pythonPath) {
      throw new Error("QDEVBOT_TEST_PYTHON does not name a selectable Desktop environment interpreter.");
    }
    return { kind, path };
  }
  return defaultDesktopEnvironment();
}
