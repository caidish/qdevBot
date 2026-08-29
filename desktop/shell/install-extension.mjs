#!/usr/bin/env node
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
import { sha256Entries, sha256File, sha256Text, sha256Tree, treeEntries } from "./integrity.mjs";
import { stageAdapterDeps } from "./stage-adapter.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const ADAPTER_MODULE_PACKAGE = `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`;

function packagingNoise(path) {
  const normalized = path.replaceAll("\\", "/");
  return normalized.endsWith(".map") || normalized.split("/").at(-1) === ".DS_Store";
}

function paths(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const cacheDir = options.cacheDir ?? process.env.QDEVBOT_SHELL_CACHE ?? join(repoRoot, ".cache", "qdevbot-desktop-shell");
  const extensionSrc = options.extensionSrc ?? process.env.QDEVBOT_EXT_SRC ?? join(repoRoot, "desktop", "extension");
  const webviewDist = options.webviewDist ?? join(repoRoot, "desktop", "webview", "dist");
  const adapterDist = options.adapterDist ?? join(repoRoot, "dist");
  const workspaceTemplate = options.workspaceTemplate ?? join(repoRoot, "workspace");
  const packageLockPath = options.packageLockPath ?? join(repoRoot, "package-lock.json");
  return { repoRoot, cacheDir, extensionSrc, webviewDist, adapterDist, workspaceTemplate, packageLockPath };
}

function requireArtifacts(resolved) {
  for (const required of [
    join(resolved.extensionSrc, "package.json"),
    join(resolved.extensionSrc, "dist", "extension.js"),
    join(resolved.extensionSrc, "resources", "icon.svg"),
    join(resolved.webviewDist, "index.html"),
    join(resolved.adapterDist, "cli.js"),
    resolved.workspaceTemplate,
  ]) {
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
  const excludeAdapterDependency = (path) => packagingNoise(path) || path.split("/").includes(".bin");
  return {
    extensionPackageSha256: sha256File(join(resolved.extensionSrc, "package.json")),
    extensionDistSha256: sha256Tree(join(resolved.extensionSrc, "dist"), { rejectSymlinks: true, exclude: packagingNoise }),
    extensionResourcesSha256: sha256Tree(join(resolved.extensionSrc, "resources"), { rejectSymlinks: true, exclude: packagingNoise }),
    webviewDistSha256: sha256Tree(resolved.webviewDist, { rejectSymlinks: true, exclude: packagingNoise }),
    adapterDistSha256: sha256Tree(resolved.adapterDist, { rejectSymlinks: true, exclude: packagingNoise }),
    workspaceTemplateSha256: sha256Tree(resolved.workspaceTemplate, { rejectSymlinks: true, exclude: packagingNoise }),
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
  const include = (source) => !packagingNoise(source);
  cpSync(join(resolved.extensionSrc, "dist"), join(staging, "dist"), { recursive: true, filter: include });
  cpSync(join(resolved.extensionSrc, "resources"), join(staging, "resources"), { recursive: true, filter: include });
  cpSync(resolved.webviewDist, join(staging, "webview-ui"), { recursive: true, filter: include });
  cpSync(resolved.adapterDist, join(staging, "adapter"), { recursive: true, filter: include });
  cpSync(resolved.workspaceTemplate, join(staging, "workspace"), { recursive: true, filter: include });
  rmSync(join(staging, "adapter", "node_modules"), { recursive: true, force: true });
  writeFileSync(join(staging, "adapter", "package.json"), ADAPTER_MODULE_PACKAGE, "utf8");
  // The adapter imports libraries directly and never executes npm shims.
  // Omit every nested node_modules/.bin directory so the packaged extension
  // is symlink-free even when a production dependency has its own lockfile.
  const includeAdapterDependency = (source) => {
    const path = relative(nodeModules, source);
    return !packagingNoise(source) && !path.split(sep).includes(".bin");
  };
  cpSync(nodeModules, join(staging, "adapter", "node_modules"), {
    recursive: true,
    verbatimSymlinks: true,
    filter: includeAdapterDependency,
  });
  for (const entry of treeEntries(staging)) {
    if (packagingNoise(entry.path)) throw new Error(`packaging noise leaked into the packaged extension: ${entry.path}`);
  }
}

/** Build into a sibling directory, verify it, then swap it into place. */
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
  const target = join(extensionsRoot, "qdevbot-desktop");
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
