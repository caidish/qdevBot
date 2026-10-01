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
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Entries, sha256File, sha256Text, sha256Tree, shellCacheDir, treeEntries } from "./integrity.mjs";
import { excludeAdapterDependency, stageAdapterDeps, STAGE_SCHEMA_VERSION } from "./stage-adapter.mjs";
import { withDesktopBuildLock } from "./build-lock.mjs";
import { recoverPreparedCache } from "./prepare.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const ADAPTER_MODULE_PACKAGE = `${JSON.stringify({ private: true, type: "module" }, null, 2)}\n`;
const ADAPTER_DEPENDENCIES_PREFIX = "adapter/node_modules";

function packagingNoise(path) {
  const normalized = path.replaceAll("\\", "/");
  return normalized.endsWith(".map") || normalized.split("/").at(-1) === ".DS_Store";
}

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
  const stage = stageAdapterDeps({ cacheDir: paths(options).cacheDir, buildLock: options.buildLock });
  return join(stage, "node_modules");
}

function adapterDependenciesSha256(nodeModules, packageLockSha256, cachedSha256) {
  if (/^[a-f0-9]{64}$/.test(cachedSha256 ?? "")) return cachedSha256;
  const markerPath = join(nodeModules, "..", ".stage-marker");
  if (existsSync(markerPath)) {
    try {
      const marker = JSON.parse(readFileSync(markerPath, "utf8"));
      if (
        marker.schemaVersion === STAGE_SCHEMA_VERSION
        && marker.platform === process.platform
        && marker.arch === process.arch
        && marker.packageLockSha256 === packageLockSha256
        && /^[a-f0-9]{64}$/.test(marker.adapterDependenciesSha256 ?? "")
        && marker.adapterDependenciesSha256 === adapterDependenciesSha256(nodeModules, packageLockSha256)
      ) {
        return marker.adapterDependenciesSha256;
      }
    } catch {
      // Fall back to hashing explicitly for ad-hoc or stale dependency stages.
    }
  }
  return sha256Tree(nodeModules, { exclude: excludeAdapterDependency });
}

/** Hash every input that contributes packaged extension bytes. */
export function computeInstallSourceInputs(options = {}) {
  const resolved = paths(options);
  requireArtifacts(resolved);
  const nodeModules = adapterNodeModules(options);
  if (!existsSync(nodeModules)) throw new Error(`Adapter production dependencies are missing: ${nodeModules}`);
  const packageLockSha256 = existsSync(resolved.packageLockPath) ? sha256File(resolved.packageLockPath) : null;
  return {
    extensionPackageSha256: sha256File(join(resolved.extensionSrc, "package.json")),
    extensionDistSha256: sha256Tree(join(resolved.extensionSrc, "dist"), { rejectSymlinks: true, exclude: packagingNoise }),
    extensionResourcesSha256: sha256Tree(join(resolved.extensionSrc, "resources"), { rejectSymlinks: true, exclude: packagingNoise }),
    webviewDistSha256: sha256Tree(resolved.webviewDist, { rejectSymlinks: true, exclude: packagingNoise }),
    adapterDistSha256: sha256Tree(resolved.adapterDist, { rejectSymlinks: true, exclude: packagingNoise }),
    workspaceTemplateSha256: sha256Tree(resolved.workspaceTemplate, { rejectSymlinks: true, exclude: packagingNoise }),
    adapterModulePackageSha256: sha256Text(ADAPTER_MODULE_PACKAGE),
    adapterDependenciesSha256: packageLockSha256
      ? adapterDependenciesSha256(nodeModules, packageLockSha256, options.adapterDependenciesSha256)
      : sha256Tree(nodeModules, { exclude: excludeAdapterDependency }),
    packageLockSha256,
  };
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** Verify the staged payload byte-for-byte and bind it to current sources. */
function readInstallManifest(target) {
  const manifestPath = join(target, "INSTALL-MANIFEST.json");
  if (!existsSync(manifestPath)) throw new Error(`Installed extension manifest is missing: ${manifestPath}`);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files) || typeof manifest.payloadSha256 !== "string") {
    throw new Error("Installed extension manifest is invalid.");
  }
  return manifest;
}

export function verifyInstalledExtension(target, expectedSourceInputs) {
  const manifest = readInstallManifest(target);
  if (!same(manifest.sourceInputs, expectedSourceInputs)) {
    throw new Error("Installed extension is stale relative to its source inputs.");
  }
  const files = treeEntries(target, { exclude: (path) => path === "INSTALL-MANIFEST.json" });
  if (!same(files, manifest.files) || sha256Entries(files) !== manifest.payloadSha256) {
    throw new Error("Installed extension payload does not match INSTALL-MANIFEST.json.");
  }
  return manifest;
}

function reusableInstallManifest(target, expectedSourceInputs) {
  try {
    const manifest = readInstallManifest(target);
    return same(manifest.sourceInputs, expectedSourceInputs) ? manifest : null;
  } catch {
    return null;
  }
}

function adapterDependencyManifestFiles(manifest) {
  if (!Array.isArray(manifest?.files)) return null;
  const files = manifest.files.filter((entry) => typeof entry?.path === "string" && entry.path.startsWith(`${ADAPTER_DEPENDENCIES_PREFIX}/`));
  return files.length > 0 ? files : null;
}

function treeEntryOrder(left, right) {
  // Match treeEntries(): sort each directory's names by UTF-16, then descend.
  const leftParts = left.path.split("/");
  const rightParts = right.path.split("/");
  const sharedLength = Math.min(leftParts.length, rightParts.length);
  for (let index = 0; index < sharedLength; index += 1) {
    if (leftParts[index] === rightParts[index]) continue;
    return leftParts[index] < rightParts[index] ? -1 : 1;
  }
  return leftParts.length - rightParts.length;
}

function manifestFilesForStaging(staging, previousAdapterDependencyFiles) {
  if (!previousAdapterDependencyFiles) return treeEntries(staging);
  const files = [
    ...treeEntries(staging, {
      exclude: (path) => path === ADAPTER_DEPENDENCIES_PREFIX || path.startsWith(`${ADAPTER_DEPENDENCIES_PREFIX}/`),
    }),
    ...previousAdapterDependencyFiles,
  ].sort(treeEntryOrder);
  return files;
}

function assertNoSourceMaps(files) {
  const leaked = files.find((entry) => packagingNoise(entry.path));
  if (leaked) throw new Error(`packaging noise leaked into the packaged extension: ${leaked.path}`);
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
}

function cleanupInterruptedInstallArtifacts(extensionsRoot) {
  for (const name of readdirSync(extensionsRoot)) {
    if (!/^\.qdevbot-desktop\.(?:staging|backup)-[0-9a-f-]+$/i.test(name)) continue;
    try {
      rmSync(join(extensionsRoot, name), { recursive: true, force: true });
    } catch {
      // A concurrent antivirus scan can leave stale staging briefly locked.
      // The next random staging name does not depend on cleanup succeeding.
    }
  }
}

/** Build into a sibling directory, verify it, then swap it into place. */
/** Where the built-in QDevBot extension lands inside a prepared tree. Exported
 * so the packager can clear it before a build rather than spelling the path a
 * second time. */
export function installedExtensionPath(tree) {
  return join(tree, "extensions", "qdevbot-desktop");
}

/**
 * Install under the cache lock: the target lives inside the prepared tree that
 * prepare replaces. Packaging, which already owns the lock, passes `buildLock`.
 */
export function install(options = {}) {
  const resolved = paths(options);
  return withDesktopBuildLock(resolved.cacheDir, "install-extension", options.buildLock, (buildLock) => {
    recoverPreparedCache(resolved.cacheDir);
    return installUnlocked({ ...options, buildLock }, resolved);
  });
}

function installUnlocked(options, resolved) {
  const stampPath = join(resolved.cacheDir, "PREPARED.json");
  if (!existsSync(stampPath)) throw new Error("No prepared Code - OSS tree. Run `npm run desktop:prepare` first.");
  const stamp = JSON.parse(readFileSync(stampPath, "utf8"));
  const tree = join(resolved.cacheDir, `vscode-${stamp.commit}`);
  if (!existsSync(tree)) throw new Error(`Prepared tree missing: ${tree}`);

  // Validate and hash all sources before changing the last valid target.
  const nodeModules = adapterNodeModules(options);
  const extensionsRoot = join(tree, "extensions");
  mkdirSync(extensionsRoot, { recursive: true });
  cleanupInterruptedInstallArtifacts(extensionsRoot);
  const target = installedExtensionPath(tree);
  let previousManifest = null;
  try {
    previousManifest = readInstallManifest(target);
  } catch {
    previousManifest = null;
  }
  const packageLockSha256 = existsSync(resolved.packageLockPath) ? sha256File(resolved.packageLockPath) : null;
  const previousAdapterDependenciesSha256 = packageLockSha256
    && previousManifest?.sourceInputs?.packageLockSha256 === packageLockSha256
    && /^[a-f0-9]{64}$/.test(previousManifest.sourceInputs.adapterDependenciesSha256 ?? "")
      ? previousManifest.sourceInputs.adapterDependenciesSha256
      : null;
  const previousAdapterDependencyFiles = previousAdapterDependenciesSha256
    ? adapterDependencyManifestFiles(previousManifest)
    : null;
  const sourceInputs = computeInstallSourceInputs({
    ...options,
    adapterNodeModulesPath: nodeModules,
    ...(previousAdapterDependenciesSha256 ? { adapterDependenciesSha256: previousAdapterDependenciesSha256 } : {}),
  });
  if (existsSync(target)) {
    const manifest = reusableInstallManifest(target, sourceInputs);
    if (manifest) {
      console.log(`[install-extension] reused ${manifest.files.length} files at ${target}`);
      return { target, files: manifest.files.length, manifest };
    }
  }
  const staging = join(extensionsRoot, `.qdevbot-desktop.staging-${randomUUID()}`);
  const backup = join(extensionsRoot, `.qdevbot-desktop.backup-${randomUUID()}`);
  let movedOldTarget = false;
  try {
    mkdirSync(staging, { recursive: true });
    copyPayload(staging, resolved, nodeModules);
    const files = manifestFilesForStaging(staging, previousAdapterDependencyFiles);
    assertNoSourceMaps(files);
    const manifest = {
      schemaVersion: 1,
      sourceInputs,
      payloadSha256: sha256Entries(files),
      files,
    };
    writeFileSync(join(staging, "INSTALL-MANIFEST.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    if (previousAdapterDependencyFiles) readInstallManifest(staging);
    else verifyInstalledExtension(staging, sourceInputs);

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
