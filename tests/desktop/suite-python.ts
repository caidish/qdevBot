import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pythonForEnvironment } from "../../src/desktop/runtime-environment-service.js";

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
 * The managed runtime is the better source: it is installed wherever the
 * runtime has been built, its activation link sits at a fixed path, and it is
 * the interpreter the product itself runs. `QDEVBOT_TEST_PYTHON` still wins for
 * anyone pointing at something specific, and the Conda environment stays last
 * so an existing developer setup keeps working.
 *
 * Returns the managed path when nothing exists, so callers report a missing
 * interpreter at that path rather than at someone else's home directory.
 */
export function suitePython(): string {
  const managed = pythonForEnvironment(join(homedir(), ".qdevbot", "runtime", "managed"), "managed");
  const candidates = [
    process.env.QDEVBOT_TEST_PYTHON,
    managed,
    pythonForEnvironment(join(homedir(), "anaconda3", "envs", "instrMCPdev"), "conda"),
  ];
  return candidates.find((candidate) => candidate && existsSync(candidate)) ?? managed;
}
