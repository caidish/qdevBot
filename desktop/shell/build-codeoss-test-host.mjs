/** Build the pinned prepared Code OSS tree used by the source-level L3 gate. */

import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { attestCompiled } from "./attest-compiled.mjs";
import { withDesktopBuildLock } from "./build-lock.mjs";
import { shellCacheDir } from "./integrity.mjs";
import {
  defaultBuild,
  ensurePreparedDependencies,
  validatePreparedInputs,
  verifyBuildNodeVersion,
  verifyExtensionTypeIsolation,
} from "./package-macos.mjs";
import { recoverPreparedCache } from "./prepare.mjs";
import { prepareNativeRuntime } from "./prepare-native.mjs";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));

export const CODEOSS_TEST_HOST_TASKS = ["compile-build-pr", "compile-client"];

/**
 * Install, rebuild and compile under the cache lock (`<cache>.build.lock`):
 * every step writes into the prepared tree that prepare replaces. A pending
 * prepare transaction is finished or rolled back before the tree is read.
 */
export function buildCodeOssTestHost(options = {}) {
  const cacheDir = shellCacheDir(options.repoRoot ?? resolve(HERE, "../.."), options.cacheDir);
  return withDesktopBuildLock(cacheDir, "codeoss-test-host", options.buildLock, (buildLock) => {
    recoverPreparedCache(cacheDir);
    return buildCodeOssTestHostUnlocked(options, buildLock);
  });
}

function buildCodeOssTestHostUnlocked(options, buildLock) {
  const prepared = validatePreparedInputs(options);
  const gulpPath = options.gulpPath ?? ensurePreparedDependencies(prepared.tree, true);
  if (!options.skipProductionChecks) {
    verifyBuildNodeVersion(prepared.tree);
    verifyExtensionTypeIsolation(prepared.tree);
  }
  const nativeRuntime = (options.prepareNativeRuntime ?? prepareNativeRuntime)({
    tree: prepared.tree,
    cacheDir: prepared.cacheDir,
    buildLock,
  });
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
