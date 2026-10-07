import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shellCacheDir } from "./integrity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

function exactExecutable(path, label) {
  if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`);
  const info = lstatSync(path);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${label} must be a regular non-symlink file: ${path}`);
  return realpathSync(path);
}

export function runWindowsInstaller(mode, options = {}) {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") throw new Error(`Windows installation requires Windows (this host: ${platform}).`);
  const installedModes = new Set(["--verify-installed", "--uninstall"]);
  if (!new Set(["--install", "--verify", ...installedModes]).has(mode)) throw new Error(`Unknown Windows installer mode: ${mode}`);
  let executable;
  if (installedModes.has(mode)) {
    const localAppData = options.localAppData ?? process.env.LOCALAPPDATA;
    if (!localAppData) throw new Error("LOCALAPPDATA is required to locate the installed uninstaller.");
    executable = options.executable ?? join(
      localAppData,
      "Programs",
      "QDevBot Desktop",
      "Uninstall QDevBot Desktop.exe",
    );
  } else {
    const cacheDir = shellCacheDir(options.repoRoot ?? REPO_ROOT, options.cacheDir);
    executable = options.executable ?? join(
      cacheDir,
      "QDevBot-Desktop-windows-x64-installer",
      "QDevBot Desktop Installer.exe",
    );
  }
  console.log(`[run-windows-installer] running ${mode}: ${executable}`);
  const verifiedExecutable = exactExecutable(executable, "QDevBot Desktop installer");
  const execute = options.execFileSync ?? execFileSync;
  const result = execute(verifiedExecutable, [mode], {
    stdio: "inherit",
    timeout: 30 * 60_000,
  });
  console.log(`[run-windows-installer] completed ${mode}: ${executable}`);
  return { executable: verifiedExecutable, result };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 1) throw new Error("Usage: run-windows-installer.mjs --install|--verify|--verify-installed|--uninstall");
    runWindowsInstaller(args[0]);
  } catch (error) {
    console.error(`[run-windows-installer] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
