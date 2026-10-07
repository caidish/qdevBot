/** Controlled first-phase packager for the pinned Code - OSS host. */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import {
  enforceBuiltInAllowlist,
  loadExtensionPolicy,
  verifyBuiltHostPolicy,
  verifyPackagedQdevbotBundles,
  verifyPreparedHostPolicy,
} from "./extension-policy.mjs";
import { computeInstallSourceInputs, install, installedExtensionPath, verifyInstalledExtension } from "./install-extension.mjs";
import { preparedSourceSha256, sha256File, sha256Text, sha256Tree, shellCacheDir } from "./integrity.mjs";
import { attestCompiled } from "./attest-compiled.mjs";
import { verifyManagedRuntimeBundle } from "../runtime/runtime-bundle.mjs";
import { readManagedRuntimeBuildLock } from "../runtime/build-managed-runtime.mjs";
import { prepareNativeRuntime, verifyPackagedNativeRuntime } from "./prepare-native.mjs";
import { acquireDesktopBuildLock } from "./build-lock.mjs";
import { beginReplacement, recoverReplacement, rename } from "./directory-transaction.mjs";
import { recoverPreparedCache } from "./prepare.mjs";
import {
  authenticodeIsConfigured,
  preflightWindowsAuthenticode,
  readAuthenticodeRequest,
  signWindowsApplication,
} from "./windows-authenticode.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

function json(path, label) {
  if (!existsSync(path)) throw new Error(`${label} is missing: ${path}`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function series(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

function patchFingerprint(seriesPath, entries) {
  const patchRoot = dirname(seriesPath);
  return sha256Text(entries.map((entry) => `${entry}:${sha256File(join(patchRoot, entry))}`).join("\n"));
}

function equal(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function within(root, candidate) {
  const path = relative(resolve(root), resolve(candidate));
  return path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep);
}

function resolveManagedRuntimeBundlePath(options, requestedArch, targetPlatform = "darwin") {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const cacheDir = shellCacheDir(repoRoot, options.cacheDir);
  const targetSlug = targetPlatform === "darwin" ? "macos" : "windows";
  return resolve(
    options.managedRuntimeBundlePath
      ?? process.env.QDEVBOT_MANAGED_RUNTIME_BUNDLE
      ?? join(dirname(cacheDir), "qdevbot-managed-runtime", `${targetSlug}-${requestedArch}`),
  );
}

export function validatePreparedInputs(options) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const cacheDir = shellCacheDir(repoRoot, options.cacheDir);
  const pinPath = options.pinPath ?? join(repoRoot, "desktop", "shell", "UPSTREAM.json");
  const overlayPath = options.overlayPath ?? join(repoRoot, "desktop", "shell", "product.qdevbot.json");
  const seriesPath = options.seriesPath ?? join(repoRoot, "desktop", "shell", "patches", "series");
  const policyPath = options.policyPath ?? join(repoRoot, "desktop", "shell", "extensions.allowlist.json");
  const stampPath = join(cacheDir, "PREPARED.json");
  const pin = json(pinPath, "Code - OSS pin");
  const stamp = json(stampPath, "Prepared-tree stamp");
  if (typeof pin.commit !== "string" || !/^[a-f0-9]{40}$/.test(pin.commit)) {
    throw new Error("Code - OSS pin must contain an exact 40-character commit SHA.");
  }
  if (stamp.commit !== pin.commit || (options.commit && options.commit !== pin.commit)) {
    throw new Error(`Code - OSS pin drift: pin=${pin.commit}, prepared=${stamp.commit}.`);
  }
  if (stamp.tarballSha256 !== pin.tarballSha256) throw new Error("Prepared Code - OSS tarball pin is stale.");
  if (sha256File(overlayPath) !== stamp.productOverlayHash) throw new Error("Product overlay is stale relative to PREPARED.json.");
  const patchEntries = series(seriesPath);
  if (!equal(patchEntries, stamp.patches) || patchFingerprint(seriesPath, patchEntries) !== stamp.patchesHash) {
    throw new Error("Prepared Code - OSS patch queue is stale relative to PREPARED.json.");
  }
  const tree = join(cacheDir, `vscode-${pin.commit}`);
  if (options.tree && resolve(options.tree) !== resolve(tree)) throw new Error("Prepared Code - OSS tree path does not match its pin.");
  if (!existsSync(tree)) throw new Error(`Prepared Code - OSS tree is missing: ${tree}`);
  const product = json(join(tree, "product.json"), "Prepared product.json");
  const overlay = json(overlayPath, "Product overlay");
  const removals = overlay.$remove ?? [];
  if (!Array.isArray(removals) || removals.some((key) => typeof key !== "string")) {
    throw new Error("Prepared product overlay removal list is invalid.");
  }
  for (const [key, value] of Object.entries(overlay)) {
    if (key !== "$comment" && key !== "$remove" && !equal(product[key], value)) throw new Error(`Prepared product overlay value is stale: ${key}.`);
  }
  for (const key of removals) if (Object.prototype.hasOwnProperty.call(product, key)) {
    throw new Error(`Prepared product overlay removal is stale: ${key}.`);
  }
  const policy = loadExtensionPolicy(policyPath);
  verifyPreparedHostPolicy(tree, policy);
  const preparedHash = preparedSourceSha256(tree);
  if (typeof stamp.preparedSourceSha256 !== "string" || stamp.preparedSourceSha256 !== preparedHash) {
    throw new Error("Prepared Code - OSS source tree is stale or modified; rerun desktop:prepare.");
  }
  return { repoRoot, cacheDir, pin, stamp, tree, product, policy, policyPath, preparedSourceSha256: preparedHash };
}

// Code - OSS's compile tasks exceed Node's default old-space and abort with
// "Ineffective mark-compacts near heap limit". Raise the ceiling for the gulp
// process and, through NODE_OPTIONS, for the workers it forks to compile
// TypeScript. An operator-supplied NODE_OPTIONS wins, so this only supplies a
// default where none was chosen.
const BUILD_HEAP_MB = 8192;

export function defaultBuild({ gulpPath, tasks, tree, environment }) {
  // Forward slashes: Node treats a backslash inside a quoted NODE_OPTIONS
  // value as an escape, so a Windows path silently loses its separators.
  const shim = fileURLToPath(new URL("./build-emfile-shim.cjs", import.meta.url)).replace(/\\/g, "/");
  const env = environment.NODE_OPTIONS
    ? environment
    : { ...environment, NODE_OPTIONS: `--max-old-space-size=${BUILD_HEAP_MB} --require "${shim}"` };
  for (const task of tasks) {
    execFileSync(process.execPath, [`--max-old-space-size=${BUILD_HEAP_MB}`, gulpPath, task], {
      cwd: tree,
      env,
      stdio: "inherit",
      timeout: 60 * 60 * 1000,
    });
  }
}

export function verifyExtensionTypeIsolation(tree) {
  const compiler = join(tree, "node_modules", "typescript", "bin", "tsc");
  const config = join(tree, "extensions", "ipynb", "tsconfig.json");
  if (!existsSync(compiler) || !existsSync(config)) {
    throw new Error("Code - OSS extension type-isolation prerequisites are missing.");
  }
  execFileSync(process.execPath, [compiler, "-p", config, "--noEmit", "--pretty", "false"], {
    cwd: tree,
    stdio: "inherit",
    timeout: 2 * 60 * 1000,
  });
}

export function verifyBuildNodeVersion(tree) {
  const required = readFileSync(join(tree, ".nvmrc"), "utf8").trim();
  const observed = process.version.replace(/^v/, "");
  if (!/^\d+\.\d+\.\d+$/.test(required) || observed !== required) {
    throw new Error(`Code - OSS packaging requires Node ${required || "from .nvmrc"}; observed ${observed}.`);
  }
}

function windowsVisualStudioInstallPath(environment = process.env) {
  for (const key of ["vs2022_install", "VSINSTALLDIR"]) {
    const candidate = environment[key]?.trim();
    if (candidate && existsSync(candidate)) return candidate;
  }
  const programFiles86 = environment["ProgramFiles(x86)"]?.trim();
  if (!programFiles86) return null;
  const vswhere = join(programFiles86, "Microsoft Visual Studio", "Installer", "vswhere.exe");
  if (!existsSync(vswhere)) return null;
  const installationPath = execFileSync(vswhere, [
    "-latest",
    "-products", "*",
    "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
    "-property", "installationPath",
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  return installationPath && existsSync(installationPath) ? installationPath : null;
}

function withTemporaryGitMetadata(tree, action) {
  const gitDirectory = join(tree, ".git");
  if (existsSync(gitDirectory)) return action();
  execFileSync("git", ["init", "--quiet"], {
    cwd: tree,
    stdio: "ignore",
    timeout: 60_000,
  });
  try {
    return action();
  } finally {
    rmSync(gitDirectory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

const PREPARED_RIPGREP = {
  arm64: { target: "aarch64-apple-darwin", sha256: "de44338ca53677968bdd7403ddc1cf9c735e708f7b63e3b34367f9411010a7db" },
  x64: { target: "x86_64-apple-darwin", sha256: "3b501c05ff9b1d24ae8897dd1c6b5bf842fd12a6f7114264407ac42bc222b25b" },
};
const PREPARED_ELECTRON = {
  arm64: "fcb6bbb6aa3c1020b4045dbe9f2a5286173d5025248550f55631e70568e91775",
  x64: "c0964ee5fdcefb1003ffd7ef574b07e5147856f3a94bb4335f78c409f8cf2eca",
};

function downloadPinnedCacheAsset(url, cachePath, expectedSha256) {
  if (existsSync(cachePath) && sha256File(cachePath) === expectedSha256) return;
  mkdirSync(dirname(cachePath), { recursive: true });
  const temporary = `${cachePath}.tmp-${randomUUID()}`;
  try {
    execFileSync("/usr/bin/curl", ["--fail", "--silent", "--show-error", "--location", "--retry", "5", "--retry-all-errors", "--connect-timeout", "20", "--max-time", "900", "--output", temporary, url], { stdio: "inherit", timeout: 16 * 60 * 1000 });
    if (sha256File(temporary) !== expectedSha256) throw new Error(`Downloaded build dependency failed its pinned checksum: ${url}`);
    renameSync(temporary, cachePath);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function seedPreparedRipgrepCache(tree, platform) {
  if (platform !== "darwin") return;
  const release = PREPARED_RIPGREP[process.arch];
  if (!release) return;
  const lock = json(join(tree, "package-lock.json"), "Prepared Code OSS package lock");
  const packageVersion = lock.packages?.["node_modules/@vscode/ripgrep"]?.version;
  if (packageVersion !== "1.15.9") throw new Error(`Unsupported prepared Code OSS ripgrep package: ${packageVersion ?? "missing"}.`);
  const tag = "v13.0.0-10";
  const asset = `ripgrep-${tag}-${release.target}.tar.gz`;
  const cachePath = join(tmpdir(), `vscode-ripgrep-cache-${packageVersion}`, asset);
  downloadPinnedCacheAsset(`https://github.com/microsoft/ripgrep-prebuilt/releases/download/${tag}/${asset}`, cachePath, release.sha256);
}

function seedPreparedElectronCache(tree, platform) {
  if (platform !== "darwin") return;
  const expectedSha256 = PREPARED_ELECTRON[process.arch];
  if (!expectedSha256) return;
  const lock = json(join(tree, "package-lock.json"), "Prepared Code OSS package lock");
  const version = lock.packages?.["node_modules/electron"]?.version;
  if (version !== "32.2.6") throw new Error(`Unsupported prepared Code OSS Electron package: ${version ?? "missing"}.`);
  const asset = `electron-v${version}-darwin-${process.arch}.zip`;
  const cacheDirectory = "0d24fd8359e267e80123906724347b2a149ae200d517a26bfa317070c42f8e39";
  const cachePath = join(homedir(), "Library", "Caches", "electron", cacheDirectory, asset);
  downloadPinnedCacheAsset(`https://github.com/electron/electron/releases/download/v${version}/${asset}`, cachePath, expectedSha256);
}

/** macOS: pre-fill the pinned ripgrep and Electron download caches (network, persistent caches). */
function seedPreparedDownloadCaches(tree, platform) {
  seedPreparedRipgrepCache(tree, platform);
  seedPreparedElectronCache(tree, platform);
}

export function ensurePreparedDependencies(tree, allowInstall, options = {}) {
  const directGulpPath = join(tree, "node_modules", "gulp", "bin", "gulp.js");
  const shimGulpPath = join(tree, "node_modules", ".bin", "gulp");
  const gulpPath = existsSync(directGulpPath) ? directGulpPath : shimGulpPath;
  if (existsSync(gulpPath)) return gulpPath;
  if (!allowInstall) {
    throw new Error(`Upstream Code - OSS gulp prerequisite is missing: ${gulpPath}. Install the pinned upstream dependencies first.`);
  }
  // The target platform is explicit so contract tests can exercise both branches on any host.
  const platform = options.platform ?? process.platform;
  // npm 10 bundles node-gyp 10, which cannot discover Visual Studio 2026.
  // Run the upstream install through our pinned npm 11 toolchain so every
  // lifecycle build receives its bundled VS-2026-aware node-gyp 12.
  const pinnedWindowsNpmCli = join(REPO_ROOT, "node_modules", "npm", "bin", "npm-cli.js");
  const npmCli = options.npmCli ?? (platform === "win32" ? pinnedWindowsNpmCli : process.env.npm_execpath);
  if (!npmCli || !existsSync(npmCli)) {
    throw new Error("Prepared Code - OSS dependencies are missing and the invoking npm CLI is unavailable.");
  }
  const npmEnvironment = { ...process.env };
  let visualStudioInstall = null;
  if (platform === "win32") {
    for (const key of Object.keys(npmEnvironment)) {
      if (key.toLowerCase() === "npm_config_node_gyp") delete npmEnvironment[key];
    }
    visualStudioInstall = windowsVisualStudioInstallPath(npmEnvironment);
    if (!visualStudioInstall && npmCli === pinnedWindowsNpmCli) {
      throw new Error("Windows Code OSS dependency builds require a discoverable Visual Studio C++ installation.");
    }
  }
  const compatibilityFlag = "-DFMT_CONSTEVAL=";
  const inheritedFlags = process.env.CXXFLAGS?.trim();
  // Explicit test injection: unit fixtures must not download or write persistent caches.
  (options.seedDownloadCaches ?? seedPreparedDownloadCaches)(tree, platform);
  const inheritedPath = process.env.PATH?.trim();
  const environment = {
    ...npmEnvironment,
    CI: "true",
    ...(platform === "darwin"
      ? { CXXFLAGS: inheritedFlags ? `${inheritedFlags} ${compatibilityFlag}` : compatibilityFlag }
      : {}),
    PATH: [dirname(process.execPath), inheritedPath].filter(Boolean).join(delimiter),
    npm_config_audit: process.env.npm_config_audit ?? "false",
    npm_config_fetch_retries: process.env.npm_config_fetch_retries ?? "5",
    npm_config_fetch_retry_factor: process.env.npm_config_fetch_retry_factor ?? "2",
    npm_config_fetch_retry_mintimeout: process.env.npm_config_fetch_retry_mintimeout ?? "1000",
    npm_config_fetch_retry_maxtimeout: process.env.npm_config_fetch_retry_maxtimeout ?? "30000",
    npm_config_fund: process.env.npm_config_fund ?? "false",
    npm_config_prefer_offline: process.env.npm_config_prefer_offline ?? "true",
    ...(visualStudioInstall ? { vs2022_install: visualStudioInstall } : {}),
  };
  const npmCommand = platform === "win32" ? process.execPath : npmCli;
  const npmPrefix = platform === "win32" ? [npmCli] : [];
  const runNpm = (cwd, args, timeout) => execFileSync(npmCommand, [...npmPrefix, ...args], { cwd, env: environment, stdio: "inherit", timeout });
  runNpm(tree, ["ci", "--ignore-scripts"], 15 * 60 * 1000);
  if (!existsSync(join(tree, "package.json"))) return gulpPath;
  execFileSync(process.execPath, [join(tree, "node_modules", "electron", "install.js")], {
    cwd: tree,
    env: environment,
    stdio: "inherit",
    timeout: 5 * 60 * 1000,
  });
  const require = createRequire(import.meta.url);
  const dirsPath = join(tree, "build", "npm", "dirs.js");
  if (!existsSync(dirsPath)) return gulpPath;
  const { dirs } = require(dirsPath);
  const desktopBuildDirs = dirs
    .filter((dir) => dir === "build" || dir === "extensions" || dir.startsWith("extensions/"))
    .filter((dir) => existsSync(join(tree, dir, "package-lock.json")));
  for (const directory of desktopBuildDirs) runNpm(join(tree, directory), ["ci"], 5 * 60 * 1000);
  if (existsSync(directGulpPath)) return directGulpPath;
  if (!existsSync(shimGulpPath)) throw new Error(`Code - OSS dependency installation did not produce ${directGulpPath}.`);
  return shimGulpPath;
}

function signMacOSApplication(appPath) {
  execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", appPath], {
    stdio: "inherit",
    timeout: 5 * 60 * 1000,
  });
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath], {
    stdio: "inherit",
    timeout: 5 * 60 * 1000,
  });
}

function writeDurableJson(path, value) {
  const descriptor = openSync(path, "w", 0o644);
  try {
    writeFileSync(descriptor, `${JSON.stringify(value, null, 2)}\n`, "utf8");
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Where a package lands: the app directory, its manifest, and their shared journal. */
function packageOutputPaths(cacheDir, targetPlatform, arch) {
  const slug = targetPlatform === "darwin" ? "macos" : "windows";
  return {
    outputDirectory: join(cacheDir, `VSCode-${targetPlatform}-${arch}`),
    manifestPath: join(cacheDir, `PACKAGE-${slug}-${arch}.json`),
    journalPath: join(cacheDir, `.PACKAGE-${slug}-${arch}.transaction.json`),
  };
}

function packageJournalPath(cacheDir, targetPlatform, arch) {
  return packageOutputPaths(cacheDir, targetPlatform, arch).journalPath;
}

/** A usable package: the manifest names an app inside the output directory whose bytes hash to it. */
function validatePackagedOutput(cacheDir, targetPlatform, arch) {
  const { outputDirectory, manifestPath } = packageOutputPaths(cacheDir, targetPlatform, arch);
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const appPath = typeof manifest?.appDirectory === "string" ? resolve(cacheDir, manifest.appDirectory) : null;
  const relation = appPath === null ? ".." : relative(outputDirectory, appPath);
  if (relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw new Error(`Package manifest does not describe its output directory: ${manifestPath}`);
  }
  if (!existsSync(appPath) || sha256Tree(appPath) !== manifest.appSha256) {
    throw new Error(`Packaged app bytes do not match ${manifestPath}.`);
  }
}

function validateSourceEvidence(evidence) {
  const gitObject = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
  const sha256 = /^[a-f0-9]{64}$/;
  if (
    !evidence
    || !gitObject.test(evidence.commit ?? "")
    || !gitObject.test(evidence.tree ?? "")
    || !sha256.test(evidence.releaseRegistrySha256 ?? "")
    || !sha256.test(evidence.releaseOraclePlanSha256 ?? "")
  ) {
    throw new Error("QDevBot source evidence is incomplete or malformed.");
  }
  return evidence;
}

function qdevbotSourceEvidence(repoRoot, injected) {
  if (injected) return validateSourceEvidence(injected);
  const git = (...args) => execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const dirty = git("status", "--porcelain=v1", "--untracked-files=no");
  if (dirty) throw new Error("QDevBot tracked source is dirty; commit the exact release source before packaging.");
  const releaseRegistryPath = join(repoRoot, "tests", "desktop", "release-test-registry.json");
  const releaseRegistry = json(releaseRegistryPath, "Release test registry");
  if (typeof releaseRegistry.oraclePlan !== "string") throw new Error("Release test registry does not identify its oracle plan.");
  return validateSourceEvidence({
    commit: git("rev-parse", "HEAD"),
    tree: git("rev-parse", "HEAD^{tree}"),
    releaseRegistrySha256: sha256File(releaseRegistryPath),
    releaseOraclePlanSha256: sha256File(join(repoRoot, releaseRegistry.oraclePlan)),
  });
}

function verifyReusableBuiltHost({ appPath, cacheDir, manifestPath, prepared }) {
  const previous = json(manifestPath, "Previous package manifest");
  if (
    previous.codeOssCommit !== prepared.pin.commit
    || previous.preparedSourceSha256 !== prepared.preparedSourceSha256
    || previous.appDirectory !== manifestRelativePath(cacheDir, appPath)
  ) {
    throw new Error("Reusable packaged host does not match the current prepared Code - OSS source.");
  }
  if (previous.appSha256 !== sha256Tree(appPath)) {
    throw new Error("Reusable packaged host bytes do not match the previous package manifest.");
  }
}

/** Manifest paths are evidence: they must not depend on the host separator. */
function manifestRelativePath(from, to) {
  return relative(from, to).split(sep).join("/");
}

export function buildCodeOssTasks(targetPlatform, requestedArch) {
  return [
    "compile-build-pr",
    "compile-extensions-build-pr",
    "compile-extension-media-build",
    "minify-vscode",
    `vscode-${targetPlatform}-${requestedArch}-min-ci`,
    "compile-client",
  ];
}

function packageDesktopUnlocked(options, targetPlatform, buildLock) {
  const platform = options.platform ?? process.platform;
  const hostArch = options.hostArch ?? process.arch;
  const requestedArch = options.arch ?? hostArch;
  const targetName = targetPlatform === "darwin" ? "macOS" : "Windows";
  if (platform !== targetPlatform) throw new Error(`desktop:package:${targetName.toLowerCase()} requires ${targetName}.`);
  const supportedArchitectures = targetPlatform === "darwin" ? new Set(["arm64", "x64"]) : new Set(["x64"]);
  if (!supportedArchitectures.has(requestedArch)) throw new Error(`Unsupported ${targetName} architecture: ${requestedArch}`);
  if (requestedArch !== hostArch) {
    throw new Error(`Phase-one ${targetName} packaging supports the current host architecture only; cross-architecture packaging is not attested.`);
  }

  const targetSlug = targetPlatform === "darwin" ? "macos" : "windows";
  // Finish or roll back anything a crashed prepare or package left behind
  // before reading the prepared tree or the previous package.
  const lockedCacheDir = shellCacheDir(options.repoRoot ?? REPO_ROOT, options.cacheDir);
  recoverPreparedCache(lockedCacheDir);
  const packageTargets = packageOutputPaths(lockedCacheDir, targetPlatform, requestedArch);
  recoverReplacement(
    packageTargets.journalPath,
    [packageTargets.outputDirectory, packageTargets.manifestPath],
    () => validatePackagedOutput(lockedCacheDir, targetPlatform, requestedArch),
  );
  const authenticodeEnvironment = options.authenticodeEnvironment ?? process.env;
  let requireAuthenticode = false;
  let configuredAuthenticode = false;
  if (targetPlatform === "win32") {
    const requireAuthenticodeValue = options.requireAuthenticode === undefined
      ? authenticodeEnvironment.QDEVBOT_REQUIRE_AUTHENTICODE
      : options.requireAuthenticode ? "1" : "0";
    if (requireAuthenticodeValue !== undefined && !new Set(["0", "1"]).has(requireAuthenticodeValue)) {
      throw new Error("QDEVBOT_REQUIRE_AUTHENTICODE must be 0 or 1.");
    }
    requireAuthenticode = requireAuthenticodeValue === "1";
    configuredAuthenticode = authenticodeIsConfigured(authenticodeEnvironment);
    if (requireAuthenticode || configuredAuthenticode) readAuthenticodeRequest(authenticodeEnvironment);
    if (options.runBuild === undefined && (requireAuthenticode || configuredAuthenticode)) {
      preflightWindowsAuthenticode({ platform, environment: authenticodeEnvironment });
    }
  }

  const runtimeBundlePath = resolveManagedRuntimeBundlePath(options, requestedArch, targetPlatform);
  // Verify before the expensive Code - OSS build, then verify the copied bytes
  // again in the final application. A fixture probe is an explicit test-only
  // injection; production packaging always executes the bundled Python probe.
  const runtimeBundle = verifyManagedRuntimeBundle(runtimeBundlePath, {
    platform,
    arch: requestedArch,
    probeRunner: options.managedRuntimeProbeRunner,
  });
  const runtimeBuildLockPath = options.managedRuntimeBuildLockPath ?? (targetPlatform === "win32"
    ? join(options.repoRoot ?? REPO_ROOT, "desktop", "runtime", "managed-runtime.win32-x64.lock.json")
    : undefined);
  const runtimeBuildLock = readManagedRuntimeBuildLock(runtimeBuildLockPath, {
    platform,
    arch: requestedArch,
  });
  const runtimeBuildEvidence = runtimeBundle.manifest.buildLock;
  if (
    !runtimeBuildEvidence
    || runtimeBuildEvidence.sha256 !== runtimeBuildLock.lockSha256
    || runtimeBuildEvidence.constraintsSha256 !== runtimeBuildLock.lock.constraintsSha256
    || !equal(runtimeBuildEvidence.sourceRevisions, {
      instrmcp: runtimeBuildLock.lock.sources.instrmcp.revision,
      qmeasure: runtimeBuildLock.lock.sources.qmeasure.revision,
    })
    || runtimeBundle.manifest.versions.python !== runtimeBuildLock.lock.python
    || runtimeBundle.manifest.versions.instrmcp !== runtimeBuildLock.lock.sources.instrmcp.version
    || runtimeBundle.manifest.versions.qmeasure !== runtimeBuildLock.lock.sources.qmeasure.version
    || runtimeBundle.manifest.versions.qcodes !== runtimeBuildLock.constraints.get("qcodes")
    || runtimeBundle.manifest.versions.ipykernel !== runtimeBuildLock.constraints.get("ipykernel")
    || runtimeBundle.manifest.versions.jupyterlab !== runtimeBuildLock.constraints.get("jupyterlab")
  ) {
    throw new Error("Managed runtime bundle was not built from the exact checked-in build lock.");
  }

  const prepared = validatePreparedInputs(options);
  const sourceEvidence = qdevbotSourceEvidence(prepared.repoRoot, options.qdevbotSourceEvidence);
  const gulpPath = ensurePreparedDependencies(prepared.tree, options.runBuild === undefined);
  if (options.runBuild === undefined) {
    verifyBuildNodeVersion(prepared.tree);
    verifyExtensionTypeIsolation(prepared.tree);
  }
  const nativeRuntime = options.runBuild === undefined
    ? prepareNativeRuntime({ tree: prepared.tree, cacheDir: prepared.cacheDir, buildLock })
    : null;

  const installOptions = {
    repoRoot: prepared.repoRoot,
    cacheDir: prepared.cacheDir,
    ...(options.installOptions ?? {}),
    platform: targetPlatform,
    buildLock,
  };
  const sourceInputs = computeInstallSourceInputs(installOptions);

  const { outputDirectory, manifestPath, journalPath } = packageOutputPaths(prepared.cacheDir, targetPlatform, requestedArch);
  if (!within(prepared.cacheDir, outputDirectory)) throw new Error("Refusing to clean an uncontrolled package output path.");
  const finalAppPath = targetPlatform === "darwin"
    ? join(outputDirectory, `${prepared.product.nameLong}.app`)
    : outputDirectory;
  if (options.reuseBuiltHost) {
    if (!existsSync(finalAppPath)) throw new Error(`Reusable packaged host is missing: ${finalAppPath}`);
    verifyReusableBuiltHost({ appPath: finalAppPath, cacheDir: prepared.cacheDir, manifestPath, prepared });
  }
  // The app and its manifest are one transaction: the new pair is assembled
  // beside the old one and swapped in only after it validates; any failure
  // or crash restores the previous app and manifest together.
  const replacement = beginReplacement(journalPath, [outputDirectory, manifestPath]);
  const [appEntry, manifestEntry] = replacement.entries;
  const workingOutputDirectory = appEntry.candidate;
  const appPath = targetPlatform === "darwin"
    ? join(workingOutputDirectory, `${prepared.product.nameLong}.app`)
    : workingOutputDirectory;
  let packageCompleted = false;
  try {
  if (options.reuseBuiltHost) {
    cpSync(outputDirectory, workingOutputDirectory, { recursive: true, verbatimSymlinks: true });
  } else {
    // The Code - OSS build writes to the fixed output path, so the previous
    // output is parked in its backup first and the result is moved into the
    // candidate slot afterwards.
    replacement.park(0);
    // A previous package leaves the staged extension behind in the prepared
    // tree, and `prepare` will not clear it while the patch queue is unchanged.
    // The staging below therefore only orders things correctly the first time:
    // on any later run the build walks last run's copy and dies on EMFILE. The
    // packager owns this directory's lifetime, so it removes it here.
    rmSync(installedExtensionPath(prepared.tree), { recursive: true, force: true });
    const environment = { ...process.env, BUILD_SOURCEVERSION: prepared.pin.commit };
    const tasks = buildCodeOssTasks(targetPlatform, requestedArch);
    (options.runBuild ?? defaultBuild)({ environment, outputDirectory, tree: prepared.tree, tasks, gulpPath });
    if (!existsSync(outputDirectory)) throw new Error(`Code - OSS build did not produce its output directory: ${outputDirectory}`);
    rename(outputDirectory, workingOutputDirectory);
  }

  // Stage the QDevBot extension only after Code - OSS has been built. It lands
  // in <tree>/extensions, where bundle-extensions-build-pr walks every built-in
  // extension — and ours carries 21,360 files under adapter/node_modules, which
  // exhausts the Windows descriptor budget and fails the build with EMFILE.
  // Nothing in the build consumes it: the packaged copy below is written fresh
  // from the staged tree, so whatever the build produced for it was discarded.
  const staged = install(installOptions);
  verifyInstalledExtension(staged.target, sourceInputs);

  if (!existsSync(appPath)) throw new Error(`Code - OSS build did not produce the expected app: ${appPath}`);
  if (options.runBuild === undefined) attestCompiled({ cacheDir: prepared.cacheDir });
  const resourcesRoot = targetPlatform === "darwin" ? join(appPath, "Contents", "Resources") : join(appPath, "resources");
  const appRoot = join(resourcesRoot, "app");
  const packagedNativeRuntime = options.runBuild === undefined
    ? verifyPackagedNativeRuntime({
        appRoot,
        platform: targetPlatform,
        electronExecutable: targetPlatform === "darwin"
          ? join(appPath, "Contents", "MacOS", "Electron")
          : join(appPath, `${prepared.product.nameShort}.exe`),
      })
    : null;
  const packagedProduct = json(join(appRoot, "product.json"), "Packaged product.json");
  if (packagedProduct.applicationName !== prepared.product.applicationName) {
    throw new Error("Packaged product identity does not match the prepared QDevBot product.");
  }
  if (packagedProduct.commit !== prepared.pin.commit) {
    throw new Error(`Packaged Code - OSS commit mismatch: expected ${prepared.pin.commit}, observed ${packagedProduct.commit}.`);
  }
  verifyBuiltHostPolicy(appRoot);
  const qdevbotBundles = verifyPackagedQdevbotBundles(appRoot);

  const packagedExtensions = join(appRoot, "extensions");
  const packagedQdevbot = join(packagedExtensions, "qdevbot-desktop");
  rmSync(packagedQdevbot, { recursive: true, force: true });
  cpSync(staged.target, packagedQdevbot, { recursive: true, verbatimSymlinks: true });
  const inventory = enforceBuiltInAllowlist(packagedExtensions, prepared.policy);
  const packagedExtensionManifest = verifyInstalledExtension(packagedQdevbot, sourceInputs);

  const packagedRuntime = join(resourcesRoot, "qdevbot-runtime");
  rmSync(packagedRuntime, { recursive: true, force: true });
  mkdirSync(packagedRuntime, { recursive: true });
  cpSync(runtimeBundle.manifestPath, join(packagedRuntime, "manifest.json"));
  cpSync(runtimeBundle.archivePath, join(packagedRuntime, runtimeBundle.manifest.archive));
  const verifiedPackagedRuntime = verifyManagedRuntimeBundle(packagedRuntime, {
    platform,
    arch: requestedArch,
    probeRunner: options.managedRuntimeProbeRunner,
  });
  if (
    verifiedPackagedRuntime.manifestHash !== runtimeBundle.manifestHash
    || verifiedPackagedRuntime.archiveSha256 !== runtimeBundle.archiveSha256
  ) {
    throw new Error("Packaged managed runtime does not match the verified source bundle.");
  }

  const signApplication = options.signApplication
    ?? (targetPlatform === "darwin" && options.runBuild === undefined
      ? signMacOSApplication
      : targetPlatform === "win32" && options.runBuild === undefined && (requireAuthenticode || configuredAuthenticode)
        ? (path) => signWindowsApplication(path, { environment: authenticodeEnvironment })
        : null);
  const signingEvidence = signApplication?.(appPath) ?? null;
  if (requireAuthenticode && signingEvidence?.status !== "verified") {
    throw new Error("QDEVBOT_REQUIRE_AUTHENTICODE=1 requires verified Authenticode evidence from the package signer.");
  }

  const manifest = {
    schemaVersion: 1,
    kind: `qdevbot-code-oss-${targetSlug}-phase-one`,
    arch: requestedArch,
    codeOssCommit: prepared.pin.commit,
    qdevbotCommit: sourceEvidence.commit,
    qdevbotTree: sourceEvidence.tree,
    releaseRegistrySha256: sourceEvidence.releaseRegistrySha256,
    releaseOraclePlanSha256: sourceEvidence.releaseOraclePlanSha256,
    appDirectory: manifestRelativePath(prepared.cacheDir, finalAppPath),
    appSha256: sha256Tree(appPath),
    patches: prepared.stamp.patches,
    preparedSourceSha256: prepared.preparedSourceSha256,
    extensionManifestSha256: sha256Text(JSON.stringify(packagedExtensionManifest)),
    policySha256: sha256File(prepared.policyPath),
    builtInExtensions: inventory.retained,
    primaryWorkbenchSha256: sha256File(qdevbotBundles.workbench),
    mainSafetySha256: sha256File(qdevbotBundles.main),
    mainSupervisorClientSha256: sha256File(qdevbotBundles.main),
    backgroundNotificationsSha256: sha256File(qdevbotBundles.main),
    rendererRecoverySha256: sha256File(qdevbotBundles.rendererRecovery),
    webAppSha256: sha256Tree(join(packagedQdevbot, "webview-ui"), { rejectSymlinks: true }),
    adapterSha256: sha256Tree(join(packagedQdevbot, "adapter"), { rejectSymlinks: true }),
    extensionSha256: sha256Tree(packagedQdevbot),
    universal: false,
    managedRuntimeBundled: true,
    managedRuntimeId: verifiedPackagedRuntime.manifest.runtimeId,
    managedRuntimeManifestHash: verifiedPackagedRuntime.manifestHash,
    managedRuntimeManifestSha256: verifiedPackagedRuntime.manifestSha256,
    managedRuntimeArchiveSha256: verifiedPackagedRuntime.archiveSha256,
    managedRuntimeBuildLockSha256: runtimeBuildLock.lockSha256,
    managedRuntimeConstraintsSha256: runtimeBuildLock.lock.constraintsSha256,
    managedRuntimeSourceRevisions: runtimeBuildEvidence.sourceRevisions,
    ...(nativeRuntime && packagedNativeRuntime ? {
      nativeRuntimeSourceSha256: nativeRuntime.sha256,
      nativeRuntimePackagedSha256: packagedNativeRuntime.sha256,
    } : {}),
    ...(targetPlatform === "win32" ? {
      authenticode: signingEvidence?.status === "verified" ? signingEvidence : { schemaVersion: 1, status: "unsigned" },
    } : {}),
    cleanMachineAttested: false,
    limitations: [
      `Current-host architecture only; no cross-architecture ${targetName} attestation.`,
      ...(targetPlatform === "win32" ? [
        ...(signingEvidence?.status === "verified" ? [] : ["Windows package signing has not been attested by this build step."]),
        "The Windows package does not bundle bash. Install Git for Windows or configure tools.bash.shellPath"
          + " to a compatible Cygwin/MSYS2 bash.exe before using the agent bash tool.",
        "A bare Windows application directory is not an installed release: native notifications and deep links"
          + " require the verified Start Menu AUMID shortcut and HKCU protocol registration. Build and run"
          + " desktop:package:windows:installer; desktop:install:windows-shortcut is diagnostics-only.",
      ] : []),
      "Clean-machine launch has not been attested by this build step.",
    ],
  };
  writeDurableJson(manifestEntry.candidate, manifest);
  replacement.commit(() => validatePackagedOutput(prepared.cacheDir, targetPlatform, requestedArch));
  packageCompleted = true;
  return { appPath: finalAppPath, manifestPath, manifest };
  } finally {
    if (!packageCompleted) replacement.abort();
  }
}

export function packageMacOS(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const cacheDir = shellCacheDir(repoRoot, options.cacheDir);
  const buildLock = acquireDesktopBuildLock(cacheDir, "package-macos");
  try {
    return packageDesktopUnlocked(options, "darwin", buildLock);
  } finally {
    buildLock.release();
  }
}

export function packageWindows(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const cacheDir = shellCacheDir(repoRoot, options.cacheDir);
  const buildLock = acquireDesktopBuildLock(cacheDir, "package-windows");
  try {
    return packageDesktopUnlocked(options, "win32", buildLock);
  } finally {
    buildLock.release();
  }
}

export const __testUtils = { ensurePreparedDependencies, packageJournalPath, resolveManagedRuntimeBundlePath };

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const args = process.argv.slice(2);
    if (args.some((argument) => argument !== "--reuse-built-host")) {
      throw new Error(`Unknown argument: ${args.find((argument) => argument !== "--reuse-built-host")}`);
    }
    const result = packageMacOS({ reuseBuiltHost: args.includes("--reuse-built-host") });
    console.log(`[package-macos] app: ${result.appPath}`);
    console.log(`[package-macos] manifest: ${result.manifestPath}`);
  } catch (error) {
    console.error(`[package-macos] FAILED: ${error.message}`);
    process.exit(1);
  }
}
