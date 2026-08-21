import { defaultDesktopPython } from "../../src/desktop/runtime-environment-service.js";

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
