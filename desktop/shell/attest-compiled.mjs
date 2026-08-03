#!/usr/bin/env node
/** Bind the executable QDevBot Code OSS outputs to the prepared source stamp. */

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { preparedSourceSha256, sha256File, sha256Text } from "./integrity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

export const COMPILED_OUTPUTS = [
  "out-build/main.js",
  "out-build/vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotWorkbenchHost.js",
  "out-build/vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotWorkbenchServices.js",
  "out-build/vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotSafetyClient.js",
  "out-build/vs/workbench/contrib/qdevbot/common/qdevbotBridgeRouter.js",
  "out-build/vs/workbench/contrib/qdevbot/common/qdevbotDeepLink.js",
  "out-build/vs/workbench/contrib/qdevbot/common/qdevbotPathPolicy.js",
  "out-build/vs/workbench/contrib/qdevbot/common/qdevbotRestorePolicy.js",
  "out-build/vs/workbench/contrib/qdevbot/common/qdevbotLifecycleState.js",
  "out-build/vs/workbench/contrib/qdevbot/common/qdevbotJupyterPolicy.js",
  "out-build/vs/workbench/contrib/qdevbot/common/qdevbotTerminalPolicy.js",
  "out-build/vs/code/electron-main/qdevbotSafetyMain.js",
  "out-build/vs/code/electron-main/qdevbotMainSupervisorClient.js",
  "out-build/vs/code/electron-main/qdevbotBackgroundNotifications.js",
  "out-build/vs/platform/windows/electron-main/windowImpl.js",
];

function atomicJson(path, value) {
  const temporary = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function attestCompiled(options = {}) {
  const cacheDir = options.cacheDir ?? process.env.QDEVBOT_SHELL_CACHE ?? join(REPO_ROOT, ".cache", "qdevbot-desktop-shell");
  const stampPath = join(cacheDir, "PREPARED.json");
  if (!existsSync(stampPath)) throw new Error("No prepared Code OSS stamp. Run desktop:prepare first.");
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  const tree = join(cacheDir, `vscode-${stamp.commit}`);
  if (!existsSync(tree)) throw new Error(`Prepared Code OSS tree is missing: ${tree}`);
  const sourceHash = preparedSourceSha256(tree);
  if (sourceHash !== stamp.preparedSourceSha256) {
    throw new Error("Refusing to attest outputs from stale or modified prepared source.");
  }
  const compiledOutputHashes = Object.fromEntries(COMPILED_OUTPUTS.map((path) => {
    const absolute = join(tree, path);
    if (!existsSync(absolute) || !lstatSync(absolute).isFile() || lstatSync(absolute).isSymbolicLink()) {
      throw new Error(`Compiled Code OSS output is missing or is not a regular file: ${path}`);
    }
    return [path, sha256File(absolute)];
  }));
  const compiledOutputsSha256 = sha256Text(
    [...COMPILED_OUTPUTS].sort().map((path) => `${path}:${compiledOutputHashes[path]}`).join("\n"),
  );
  const next = {
    ...stamp,
    compiledFromPreparedSourceSha256: sourceHash,
    compiledOutputHashes,
    compiledOutputsSha256,
  };
  atomicJson(stampPath, next);
  return { tree, compiledOutputsSha256, outputs: COMPILED_OUTPUTS.length };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const result = attestCompiled();
    console.log(`[attest-compiled] bound ${result.outputs} outputs to ${result.compiledOutputsSha256}`);
  } catch (error) {
    console.error(`[attest-compiled] FAILED: ${error.message}`);
    process.exit(1);
  }
}
