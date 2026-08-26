/**
 * Atomically stages the QDevBot built-in extension into a prepared Code - OSS
 * tree. INSTALL-MANIFEST.json binds the installed bytes to deterministic
 * source-input hashes; no timestamps or machine-local paths are recorded.
 */

import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Entries, sha256File, sha256Text, sha256Tree, shellCacheDir, treeEntries } from "./integrity.mjs";
import { stageAdapterDeps } from "./stage-adapter.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const ADAPTER_MODULE_PACKAGE = `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`;

function paths(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const platform = options.platform ?? process.platform;
  const cacheDir = shellCacheDir(repoRoot, options.cacheDir);
  const extensionSrc = options.extensionSrc ?? process.env.QDEVBOT_EXT_SRC ?? join(repoRoot, "desktop", "extension");
  const webviewDist = options.webviewDist ?? join(repoRoot, "desktop", "webview", "dist");
  const adapterDist = options.adapterDist ?? join(repoRoot, "dist");
  const workspaceTemplate = options.workspaceTemplate ?? join(repoRoot, "workspace");
  const packageLockPath = options.packageLockPath ?? join(repoRoot, "package-lock.json");
  return { repoRoot, platform, cacheDir, extensionSrc, webviewDist, adapterDist, workspaceTemplate, packageLockPath };
}

function requireArtifacts(resolved) {
  const requiredArtifacts = [
    join(resolved.extensionSrc, "package.json"),
    join(resolved.extensionSrc, "dist", "extension.js"),
    join(resolved.extensionSrc, "resources", "icon.svg"),
    join(resolved.webviewDist, "index.html"),
    join(resolved.adapterDist, "cli.js"),
    resolved.workspaceTemplate,
  ];
  if (resolved.platform === "win32") requiredArtifacts.push(
    join(resolved.adapterDist, "desktop", "qdevbot-windows-sandbox-host.exe"),
    join(resolved.adapterDist, "desktop", "qdevbot-windows-sandbox-host.exe.attestation.json"),
  );
  for (const required of requiredArtifacts) {
    if (!existsSync(required)) {
      throw new Error(`Build artifact missing: ${required} — run desktop:build, desktop:ext:build and npm run build first.`);
    }
  }
}

function adapterNodeModules(options) {
  if (options.adapterNodeModulesPath) return options.adapterNodeModulesPath;
  const stage = stageAdapterDeps();
  return join(stage, "node_modules");
}

/** Hash every input that contributes packaged extension bytes. */
export function computeInstallSourceInputs(options = {}) {
  const resolved = paths(options);
  requireArtifacts(resolved);
  const nodeModules = adapterNodeModules(options);
  if (!existsSync(nodeModules)) throw new Error(`Adapter production dependencies are missing: ${nodeModules}`);
  const excludeSourceMap = (path) => path.endsWith(".map");
  const excludeAdapterDependency = (path) => excludeSourceMap(path) || path.split("/").includes(".bin");
  return {
    extensionPackageSha256: sha256File(join(resolved.extensionSrc, "package.json")),
    extensionDistSha256: sha256Tree(join(resolved.extensionSrc, "dist"), { rejectSymlinks: true }),
    extensionResourcesSha256: sha256Tree(join(resolved.extensionSrc, "resources"), { rejectSymlinks: true }),
    webviewDistSha256: sha256Tree(resolved.webviewDist, { rejectSymlinks: true, exclude: excludeSourceMap }),
    adapterDistSha256: sha256Tree(resolved.adapterDist, { rejectSymlinks: true, exclude: excludeSourceMap }),
    workspaceTemplateSha256: sha256Tree(resolved.workspaceTemplate, { rejectSymlinks: true }),
    adapterModulePackageSha256: sha256Text(ADAPTER_MODULE_PACKAGE),
    adapterDependenciesSha256: sha256Tree(nodeModules, { exclude: excludeAdapterDependency }),
    packageLockSha256: existsSync(resolved.packageLockPath) ? sha256File(resolved.packageLockPath) : null,
  };
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Verify the staged payload byte-for-byte and bind it to current sources. */
export function verifyInstalledExtension(target, expectedSourceInputs) {
  const manifestPath = join(target, "INSTALL-MANIFEST.json");
  if (!existsSync(manifestPath)) throw new Error(`Installed extension manifest is missing: ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || typeof manifest.payloadSha256 !== "string") {
    throw new Error("Installed extension manifest is invalid.");
  }
  if (!same(manifest.sourceInputs, expectedSourceInputs)) {
    throw new Error("Installed extension is stale relative to its source inputs.");
  }
  const files = treeEntries(target, { exclude: (path) => path === "INSTALL-MANIFEST.json" });
  if (!same(files, manifest.files) || sha256Entries(files) !== manifest.payloadSha256) {
    throw new Error("Installed extension payload does not match INSTALL-MANIFEST.json.");
  }
  return manifest;
}

function copyPayload(staging, resolved, nodeModules) {
  cpSync(join(resolved.extensionSrc, "package.json"), join(staging, "package.json"));
  cpSync(join(resolved.extensionSrc, "dist"), join(staging, "dist"), { recursive: true });
  cpSync(join(resolved.extensionSrc, "resources"), join(staging, "resources"), { recursive: true });
  const excludeSourceMap = (source) => !source.endsWith(".map");
  cpSync(resolved.webviewDist, join(staging, "webview-ui"), { recursive: true, filter: excludeSourceMap });
  cpSync(resolved.adapterDist, join(staging, "adapter"), { recursive: true, filter: excludeSourceMap });
  cpSync(resolved.workspaceTemplate, join(staging, "workspace"), { recursive: true });
  rmSync(join(staging, "adapter", "node_modules"), { recursive: true, force: true });
  writeFileSync(join(staging, "adapter", "package.json"), ADAPTER_MODULE_PACKAGE, "utf8");
  // The adapter imports libraries directly and never executes npm shims.
  // Omit every nested node_modules/.bin directory so the packaged extension
  // is symlink-free even when a production dependency has its own lockfile.
  const includeAdapterDependency = (source) => {
    const path = relative(nodeModules, source);
    return !source.endsWith(".map") && !path.split(sep).includes(".bin");
  };
  cpSync(nodeModules, join(staging, "adapter", "node_modules"), {
    recursive: true,
    verbatimSymlinks: true,
    filter: includeAdapterDependency,
  });
  for (const entry of treeEntries(staging)) {
    if (entry.path.endsWith(".map")) throw new Error(`source map leaked into the packaged extension: ${entry.path}`);
  }
}

/** Build into a sibling directory, verify it, then swap it into place. */
/** Where the built-in QDevBot extension lands inside a prepared tree. Exported
 * so the packager can clear it before a build rather than spelling the path a
 * second time. */
export function installedExtensionPath(tree) {
  return join(tree, "extensions", "qdevbot-desktop");
}

export function install(options = {}) {
  const resolved = paths(options);
  const stampPath = join(resolved.cacheDir, "PREPARED.json");
  if (!existsSync(stampPath)) throw new Error("No prepared Code - OSS tree. Run `npm run desktop:prepare` first.");
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  const tree = join(resolved.cacheDir, `vscode-${stamp.commit}`);
  if (!existsSync(tree)) throw new Error(`Prepared tree missing: ${tree}`);

  // Validate and hash all sources before changing the last valid target.
  const sourceInputs = computeInstallSourceInputs(options);
  const nodeModules = adapterNodeModules(options);
  const extensionsRoot = join(tree, "extensions");
  mkdirSync(extensionsRoot, { recursive: true });
  const target = installedExtensionPath(tree);
  const staging = join(extensionsRoot, `.qdevbot-desktop.staging-${randomUUID()}`);
  const backup = join(extensionsRoot, `.qdevbot-desktop.backup-${randomUUID()}`);
  let movedOldTarget = false;
  try {
    mkdirSync(staging, { recursive: true });
    copyPayload(staging, resolved, nodeModules);
    const files = treeEntries(staging);
    const manifest = {
      schemaVersion: 1,
      sourceInputs,
      payloadSha256: sha256Entries(files),
      files,
    };
    writeFileSync(join(staging, "INSTALL-MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    verifyInstalledExtension(staging, sourceInputs);

    if (existsSync(target)) {
      renameSync(target, backup);
      movedOldTarget = true;
    }
    renameSync(staging, target);
    rmSync(backup, { recursive: true, force: true });
    console.log(`[install-extension] installed ${manifest.files.length} files into ${target}`);
    return { target, files: manifest.files.length, manifest };
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    if (movedOldTarget && !existsSync(target) && existsSync(backup)) renameSync(backup, target);
    throw error;
  } finally {
    rmSync(backup, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    install();
  } catch (error) {
    console.error(`[install-extension] FAILED: ${error.message}`);
    process.exit(1);
  }
}
