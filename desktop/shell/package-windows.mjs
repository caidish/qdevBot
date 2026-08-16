#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { packageWindows } from "./package-macos.mjs";

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    if (args.some((argument) => argument !== "--reuse-built-host")) {
      throw new Error(`Unknown argument: ${args.find((argument) => argument !== "--reuse-built-host")}`);
    }
    const result = packageWindows({ reuseBuiltHost: args.includes("--reuse-built-host") });
    console.log(`[package-windows] app: ${result.appPath}`);
    console.log(`[package-windows] manifest: ${result.manifestPath}`);
  } catch (error) {
    console.error(`[package-windows] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
