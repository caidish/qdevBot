import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

/** Keep a copied venv executable byte-identical and runnable with shared macOS Python. */
export function prepareCopiedVenvPython(sourcePython: string, copiedPython: string): void {
  // On Windows a venv's Scripts\python.exe is a launcher, not the interpreter.
  // Replacing it with a copy of the base interpreter makes the copied
  // environment resolve its own prefix to the base installation, and the
  // runtime bootstrap refuses it ("selected environment base prefix is
  // invalid"); the launcher also needs no library beside it, so there is
  // nothing to repair here. This matters when the interpreter a suite is
  // pointed at is not itself a venv (the CI runners' actions/setup-python
  // install), where the two files are not byte-identical.
  if (process.platform === "win32") return;
  const executable = realpathSync(sourcePython);
  rmSync(copiedPython, { force: true });
  copyFileSync(executable, copiedPython);
  if (process.platform !== "darwin") return;

  const sourceLibraries = join(dirname(dirname(executable)), "lib");
  if (!existsSync(sourceLibraries)) return;
  const copiedLibraries = join(dirname(dirname(copiedPython)), "lib");
  mkdirSync(copiedLibraries, { recursive: true });
  for (const name of readdirSync(sourceLibraries)) {
    if (/^libpython[\d.]+\.dylib$/.test(name)) {
      copyFileSync(join(sourceLibraries, name), join(copiedLibraries, name));
    }
  }
}
