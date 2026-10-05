import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

/** Keep a copied venv executable byte-identical and runnable with shared macOS Python. */
export function prepareCopiedVenvPython(sourcePython: string, copiedPython: string): void {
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
