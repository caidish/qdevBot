/** Build the pinned prepared Code OSS tree used by the source-level L3 gate. */

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { attestCompiled } from "./attest-compiled.mjs";
import {
  defaultBuild,
  ensurePreparedDependencies,
  validatePreparedInputs,
  verifyBuildNodeVersion,
  verifyExtensionTypeIsolation,
} from "./package-macos.mjs";
import { prepareNativeRuntime } from "./prepare-native.mjs";

export const CODEOSS_TEST_HOST_TASKS = ["compile-build-pr", "compile-client"];

export function buildCodeOssTestHost(options = {}) {
  const prepared = validatePreparedInputs(options);
  const gulpPath = options.gulpPath ?? ensurePreparedDependencies(prepared.tree, true);
  if (!options.skipProductionChecks) {
    verifyBuildNodeVersion(prepared.tree);
    verifyExtensionTypeIsolation(prepared.tree);
  }
  const nativeRuntime = (options.prepareNativeRuntime ?? prepareNativeRuntime)({ tree: prepared.tree });
  (options.runBuild ?? defaultBuild)({
    environment: { ...process.env, BUILD_SOURCEVERSION: prepared.pin.commit },
    gulpPath,
    tasks: [...CODEOSS_TEST_HOST_TASKS],
    tree: prepared.tree,
  });
  const compiled = (options.attestCompiled ?? attestCompiled)({ cacheDir: prepared.cacheDir });
  return { tree: prepared.tree, nativeRuntime, compiled };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const result = buildCodeOssTestHost();
    console.log(`[build-codeoss-test-host] tree: ${result.tree}`);
    console.log(`[build-codeoss-test-host] compiled: ${result.compiled.compiledOutputsSha256}`);
  } catch (error) {
    console.error(`[build-codeoss-test-host] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
