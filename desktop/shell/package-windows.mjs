
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { packageWindows } from "./package-macos.mjs";

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    const known = new Set(["--reuse-built-host", "--require-authenticode"]);
    if (args.some((argument) => !known.has(argument))) {
      throw new Error(`Unknown argument: ${args.find((argument) => !known.has(argument))}`);
    }
    const result = packageWindows({
      reuseBuiltHost: args.includes("--reuse-built-host"),
      ...(args.includes("--require-authenticode") ? { requireAuthenticode: true } : {}),
    });
    console.log(`[package-windows] app: ${result.appPath}`);
    console.log(`[package-windows] manifest: ${result.manifestPath}`);
  } catch (error) {
    console.error(`[package-windows] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
