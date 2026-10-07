import { join } from "node:path";
// Packaging utilities are intentionally plain ESM and do not emit declarations.
// @ts-expect-error verified production ESM helper
import { sha256File, sha256Text } from "../../../desktop/shell/integrity.mjs";

export const PREPARED_COMPILED_OUTPUTS = [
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
] as const;

export type PreparedPatchFileEvidence = {
  kind: "modified" | "new";
  preimageSha256?: string;
  postimageSha256: string;
};

export type PreparedStamp = {
  tag: string;
  commit: string;
  tarballSha256: string;
  patches: string[];
  patchesHash: string;
  patchHashes: Record<string, string>;
  patchFileHashes: Record<string, Record<string, PreparedPatchFileEvidence>>;
  auditedPre0005Anchors: Record<string, string>;
  productOverlayHash: string;
  preparedSourceSha256: string;
  compiledFromPreparedSourceSha256?: string;
  compiledOutputHashes?: Record<string, string>;
  compiledOutputsSha256?: string;
};

/** Cryptographically binds every executable QDevBot output to prepared source. */
export function verifyPreparedCompiledOutputs(tree: string, stamp: PreparedStamp): void {
  if (stamp.compiledFromPreparedSourceSha256 !== stamp.preparedSourceSha256) {
    throw new Error("Prepared Code OSS compiled outputs are not bound to the stamped prepared source");
  }
  const actual = Object.fromEntries(PREPARED_COMPILED_OUTPUTS.map((path) => [path, sha256File(join(tree, path))]));
  for (const path of PREPARED_COMPILED_OUTPUTS) {
    if (stamp.compiledOutputHashes?.[path] !== actual[path]) {
      throw new Error(`Prepared Code OSS compiled output hash is missing or stale: ${path}`);
    }
  }
  const declaredKeys = Object.keys(stamp.compiledOutputHashes ?? {}).sort();
  const requiredKeys = [...PREPARED_COMPILED_OUTPUTS].sort();
  if (JSON.stringify(declaredKeys) !== JSON.stringify(requiredKeys)) {
    throw new Error("Prepared Code OSS compiled output inventory must be exact");
  }
  const aggregate = sha256Text(requiredKeys.map((path) => `${path}:${actual[path]}`).join("\n"));
  if (stamp.compiledOutputsSha256 !== aggregate) {
    throw new Error("Prepared Code OSS compiled output aggregate does not match PREPARED.json");
  }
}
