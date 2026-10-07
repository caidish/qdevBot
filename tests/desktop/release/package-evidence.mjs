import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyManagedRuntimeBundle } from "../../../desktop/runtime/runtime-bundle.mjs";
import { sha256File, sha256Text, sha256Tree, treeEntries } from "../../../desktop/shell/integrity.mjs";
import { verifyPackagedQdevbotBundles } from "../../../desktop/shell/extension-policy.mjs";
import {
  verifyWindowsApplicationSignatures,
  verifyWindowsExecutableSignature,
  verifyWindowsSandboxHostAttestation,
} from "../../../desktop/shell/windows-authenticode.mjs";

const SHA256 = /^[a-f0-9]{64}$/;
const SHA1 = /^[A-F0-9]{40}$/;
const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const WINDOWS_SANDBOX_HOST_RELATIVE = [
  "extensions",
  "qdevbot-desktop",
  "adapter",
  "desktop",
  "qdevbot-windows-sandbox-host.exe",
];

function expectedPatches(repoRoot) {
  const patchesRoot = join(repoRoot, "desktop", "shell", "patches");
  const entries = readFileSync(join(patchesRoot, "series"), "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  if (entries.length === 0 || new Set(entries).size !== entries.length) fail("patch series must be non-empty and contain no duplicates");
  for (const entry of entries) {
    if (basename(entry) !== entry || !entry.endsWith(".patch")) fail(`invalid patch series entry: ${entry}`);
    regularFile(join(patchesRoot, entry), `patch series entry ${entry}`);
  }
  return entries;
}

export const EXPECTED_PATCHES = expectedPatches(DEFAULT_REPO_ROOT);

function fail(message) {
  throw new Error(`Package evidence rejected: ${message}`);
}

function json(path, label) {
  let bytes;
  try {
    bytes = readFileSync(path, "utf8");
  } catch (error) {
    fail(`${label} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(bytes);
  } catch (error) {
    fail(`${label} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function realDirectory(path, label) {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    fail(`${label} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (info.isSymbolicLink() || !info.isDirectory()) fail(`${label} must be a real directory`);
  return realpathSync(path);
}

function regularFile(path, label, executable = false) {
  let info;
  try {
    info = lstatSync(path);
  } catch (error) {
    fail(`${label} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (info.isSymbolicLink() || !info.isFile()) fail(`${label} must be a regular non-symlink file`);
  if (executable) {
    try {
      accessSync(path, constants.X_OK);
    } catch {
      fail(`${label} is not executable`);
    }
  }
  return realpathSync(path);
}

function inside(root, candidate) {
  const back = relative(root, candidate);
  return back !== "" && back !== ".." && !back.startsWith(`..${sep}`) && !back.startsWith(sep);
}

function exactSha(manifest, field, actual) {
  if (!SHA256.test(manifest[field] ?? "")) fail(`${field} is not a SHA-256`);
  if (manifest[field] !== actual) fail(`${field} does not match packaged bytes`);
}

function git(repoRoot, ...args) {
  try {
    return execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    fail(`QDevBot source provenance is unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function packagedExecutable(appPath, packagePlatform) {
  if (packagePlatform === "win32") {
    const executable = regularFile(join(appPath, "QDevBot Desktop.exe"), "application executable");
    if (!inside(appPath, executable)) fail("application executable escapes the bundle");
    return executable;
  }
  const macos = realDirectory(join(appPath, "Contents", "MacOS"), "Contents/MacOS");
  const candidates = readdirSync(macos).map((name) => join(macos, name)).filter((path) => {
    const info = lstatSync(path);
    return info.isFile() && !info.isSymbolicLink() && !/helper/i.test(basename(path));
  });
  if (candidates.length !== 1) fail(`expected one application executable, found ${candidates.length}`);
  const executable = regularFile(candidates[0], "application executable", true);
  if (!inside(appPath, executable)) fail("application executable escapes the bundle");
  return executable;
}

export function verifyPackageEvidence({
  appPath,
  manifestPath,
  repoRoot,
  runtimeVerifier = verifyManagedRuntimeBundle,
  windowsSignatureVerifier,
}) {
  const requestedApp = resolve(appPath);
  const manifestFile = regularFile(resolve(manifestPath), "package manifest");
  const manifest = json(manifestFile, "package manifest");
  const packagePlatform = manifest.kind === "qdevbot-code-oss-macos-phase-one" ? "darwin"
    : manifest.kind === "qdevbot-code-oss-windows-phase-one" ? "win32"
      : null;
  if (manifest.schemaVersion !== 1 || packagePlatform === null) fail("manifest identity is invalid");
  const app = realDirectory(requestedApp, packagePlatform === "darwin" ? "packaged .app" : "packaged Windows application");
  if (app !== requestedApp || (packagePlatform === "darwin" && !app.endsWith(".app"))) {
    fail("QDEVBOT_DESKTOP_APP_PATH must be a canonical packaged application path, not an alias");
  }
  if (manifest.arch !== process.arch || manifest.universal !== false) fail("manifest architecture is not the running host architecture");
  if (
    typeof manifest.appDirectory !== "string"
    || basename(manifest.appDirectory) !== basename(app)
    || (packagePlatform === "darwin" && !manifest.appDirectory.endsWith(".app"))
  ) fail("manifest appDirectory does not name the supplied app");
  let manifestApp;
  try {
    const manifestRoot = dirname(manifestFile);
    const candidate = resolve(manifestRoot, manifest.appDirectory);
    if (!inside(manifestRoot, candidate)) fail("manifest appDirectory escapes the manifest directory");
    manifestApp = realpathSync(candidate);
  } catch {
    fail("manifest appDirectory does not resolve beside the manifest");
  }
  if (manifestApp !== app) fail("manifest and QDEVBOT_DESKTOP_APP_PATH identify different bundles");

  if (manifest.qdevbotCommit !== git(repoRoot, "rev-parse", "HEAD")) fail("QDevBot commit does not match the verifier checkout");
  if (manifest.qdevbotTree !== git(repoRoot, "rev-parse", "HEAD^{tree}")) fail("QDevBot tree does not match the verifier checkout");
  const releaseRegistryPath = regularFile(join(repoRoot, "tests", "desktop", "release-test-registry.json"), "release registry");
  const releaseRegistry = json(releaseRegistryPath, "release registry");
  if (typeof releaseRegistry.oraclePlan !== "string") fail("release registry does not identify its oracle plan");
  exactSha(manifest, "releaseRegistrySha256", sha256File(releaseRegistryPath));
  exactSha(manifest, "releaseOraclePlanSha256", sha256File(regularFile(join(repoRoot, releaseRegistry.oraclePlan), "release oracle plan")));

  const upstream = json(join(repoRoot, "desktop", "shell", "UPSTREAM.json"), "Code OSS pin");
  if (manifest.codeOssCommit !== upstream.commit || upstream.commit !== "fabdb6a30b49f79a7aba0f2ad9df9b399473380f") {
    fail("Code OSS commit does not match the immutable release pin");
  }
  if (JSON.stringify(manifest.patches) !== JSON.stringify(expectedPatches(repoRoot))) fail("manifest does not attest the exact ordered patch queue");
  if (!SHA256.test(manifest.preparedSourceSha256 ?? "")) fail("preparedSourceSha256 is not a SHA-256");
  exactSha(manifest, "policySha256", sha256File(regularFile(join(repoRoot, "desktop", "shell", "extensions.allowlist.json"), "extension policy")));
  const runtimeLockPath = regularFile(join(
    repoRoot,
    "desktop",
    "runtime",
    packagePlatform === "win32" ? "managed-runtime.win32-x64.lock.json" : "managed-runtime.lock.json",
  ), "managed runtime build lock");
  const runtimeConstraintsPath = regularFile(join(repoRoot, "desktop", "runtime", "managed-runtime.constraints.txt"), "managed runtime constraints");
  const runtimeLock = json(runtimeLockPath, "managed runtime build lock");
  exactSha(manifest, "managedRuntimeBuildLockSha256", sha256File(runtimeLockPath));
  exactSha(manifest, "managedRuntimeConstraintsSha256", sha256File(runtimeConstraintsPath));
  if (runtimeLock.constraintsSha256 !== manifest.managedRuntimeConstraintsSha256) fail("managed runtime constraints lock is stale");
  const sourceRevisions = { instrmcp: runtimeLock.sources?.instrmcp?.revision, qmeasure: runtimeLock.sources?.qmeasure?.revision };
  if (JSON.stringify(manifest.managedRuntimeSourceRevisions) !== JSON.stringify(sourceRevisions)) fail("managed runtime source revisions do not match the build lock");

  const resourcesRoot = packagePlatform === "darwin" ? join(app, "Contents", "Resources") : join(app, "resources");
  const appRoot = realDirectory(join(resourcesRoot, "app"), "packaged Code OSS app root");
  const product = json(join(appRoot, "product.json"), "packaged product.json");
  if (
    product.applicationName !== "qdevbot-desktop"
    || product.nameLong !== "QDevBot Desktop"
    || product.commit !== upstream.commit
    || product.extensionsGallery !== null
    || (packagePlatform === "darwin" && product.darwinBundleIdentifier !== "com.qdevbot.desktop")
    || (packagePlatform === "win32" && product.win32AppUserModelId !== "QDevBot.Desktop")
    || (packagePlatform === "win32" && product.win32x64AppId !== "{{6EDFA875-A2C6-4CA2-9C31-0BA864A4033D}")
    || (packagePlatform === "win32" && product.win32x64UserAppId !== "{{458E58BF-E63C-411E-91D6-33D4EA76A4EA}")
    || (packagePlatform === "win32" && ("win32arm64AppId" in product || "win32arm64UserAppId" in product))
  ) fail("packaged product identity does not match QDevBot Desktop");

  const extensionsRoot = realDirectory(join(appRoot, "extensions"), "built-in extensions");
  const builtIns = readdirSync(extensionsRoot).sort();
  if (JSON.stringify(builtIns) !== JSON.stringify(["qdevbot-desktop", "theme-defaults", "theme-seti"])) fail("built-in extension allowlist is not exact");
  if (JSON.stringify(manifest.builtInExtensions) !== JSON.stringify(builtIns)) fail("manifest built-in extension inventory is stale");

  const extension = realDirectory(join(extensionsRoot, "qdevbot-desktop"), "QDevBot built-in extension");
  for (const authoredDirectory of ["dist", "webview-ui"]) {
    const directory = realDirectory(join(extension, authoredDirectory), `QDevBot ${authoredDirectory}`);
    const entries = treeEntries(directory, { rejectSymlinks: true });
    const forbiddenPath = entries.find((entry) => /(?:^|\/)(?:__mocks__|fixtures?|mocks?|dev\.html|test-rpc)(?:[./_-]|$)/i.test(entry.path));
    if (forbiddenPath) fail(`product-authored mock/fixture artifact is packaged: ${authoredDirectory}/${forbiddenPath.path}`);
    for (const entry of entries) {
      if (!("sha256" in entry) || !/\.(?:js|mjs|cjs|json|html)$/i.test(entry.path)) continue;
      const bytes = readFileSync(join(directory, entry.path), "utf8");
      if (/qdevbot\._smoke|QDEVBOT_SMOKE_REPORT|smoke-report-request|product-authored-pass/i.test(bytes)) {
        fail(`product-authored release-oracle hook is packaged: ${authoredDirectory}/${entry.path}`);
      }
    }
  }
  let qdevbotBundles;
  try {
    qdevbotBundles = verifyPackagedQdevbotBundles(appRoot);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  const modulePaths = {
    primaryWorkbenchSha256: qdevbotBundles.workbench,
    mainSafetySha256: qdevbotBundles.main,
    mainSupervisorClientSha256: qdevbotBundles.main,
    backgroundNotificationsSha256: qdevbotBundles.main,
    rendererRecoverySha256: qdevbotBundles.rendererRecovery,
  };
  for (const [field, path] of Object.entries(modulePaths)) exactSha(manifest, field, sha256File(regularFile(path, field)));
  exactSha(manifest, "webAppSha256", sha256Tree(realDirectory(join(extension, "webview-ui"), "packaged WebApp"), { rejectSymlinks: true }));
  exactSha(manifest, "adapterSha256", sha256Tree(realDirectory(join(extension, "adapter"), "packaged adapter"), { rejectSymlinks: true }));
  exactSha(manifest, "extensionSha256", sha256Tree(extension));

  const installManifestPath = regularFile(join(extension, "INSTALL-MANIFEST.json"), "installed extension manifest");
  const installManifest = json(installManifestPath, "installed extension manifest");
  exactSha(manifest, "extensionManifestSha256", sha256Text(JSON.stringify(installManifest)));

  const runtimePath = realDirectory(join(resourcesRoot, "qdevbot-runtime"), "managed runtime bundle");
  const runtime = runtimeVerifier(runtimePath, { platform: packagePlatform, arch: process.arch });
  exactSha(manifest, "managedRuntimeManifestSha256", sha256File(runtime.manifestPath));
  if (manifest.managedRuntimeManifestHash !== runtime.manifestHash) fail("managedRuntimeManifestHash does not match the runtime manifest");
  if (manifest.managedRuntimeArchiveSha256 !== runtime.archiveSha256) fail("managedRuntimeArchiveSha256 does not match the runtime archive");
  if (manifest.managedRuntimeId !== runtime.manifest.runtimeId || manifest.managedRuntimeBundled !== true) fail("managed runtime identity is invalid");

  exactSha(manifest, "appSha256", sha256Tree(app));
  let windowsInstallation = null;
  if (packagePlatform === "win32") {
    const signing = manifest.authenticode;
    const peHashes = treeEntries(app, { rejectSymlinks: true })
      .filter((entry) => "sha256" in entry && /\.(?:exe|dll|node)$/i.test(entry.path))
      .map((entry) => [entry.path, entry.sha256]);
    const signed = signing?.schemaVersion === 1
      && signing.status === "verified"
      && signing.digestAlgorithm === "sha256"
      && signing.timestampProtocol === "rfc3161"
      && SHA1.test(signing.certificate?.thumbprint ?? "");
    const unsigned = signing?.schemaVersion === 1
      && signing.status === "unsigned"
      && JSON.stringify(Object.keys(signing).sort()) === JSON.stringify(["schemaVersion", "status"]);
    if (!signed && !unsigned) fail("Windows package Authenticode evidence must be exactly verified or explicitly unsigned");
    const signerThumbprint = signed ? signing.certificate.thumbprint : null;
    if (signed) {
      let timestampUrl;
      try {
        timestampUrl = new URL(signing.timestampUrl);
      } catch {
        fail("Windows package Authenticode timestamp evidence is invalid");
      }
      if (!["http:", "https:"].includes(timestampUrl.protocol) || timestampUrl.username || timestampUrl.password || timestampUrl.hash) {
        fail("Windows package Authenticode timestamp evidence is invalid");
      }
      if (
        signing.signedFileCount !== peHashes.length
        || signing.signedFilesSha256 !== sha256Text(JSON.stringify(peHashes))
      ) fail("Windows Authenticode evidence does not cover the exact packaged PE inventory");
    }
    const sandboxHostAttestation = verifyWindowsSandboxHostAttestation(join(appRoot, ...WINDOWS_SANDBOX_HOST_RELATIVE));

    const installRoot = realDirectory(dirname(app), "installed Windows application root");
    if (dirname(manifestFile) !== installRoot) fail("installed Windows package manifest must be beside its application directory");
    const statePath = regularFile(join(installRoot, "INSTALL-STATE.json"), "Windows installation state");
    const state = json(statePath, "Windows installation state");
    const uninstaller = regularFile(join(installRoot, "Uninstall QDevBot Desktop.exe"), "signed Windows uninstaller");
    if (
      state.schemaVersion !== 1
      || state.productId !== "QDevBot.Desktop"
      || resolve(state.installRoot ?? "") !== installRoot
      || state.applicationExecutable !== `${manifest.appDirectory}/QDevBot Desktop.exe`
      || state.packageManifestFile !== basename(manifestFile)
      || state.packageManifestSha256 !== sha256File(manifestFile)
      || !SHA256.test(state.installerManifestSha256 ?? "")
      || state.authenticodeStatus !== signing.status
      || state.signerThumbprint !== signerThumbprint
      || state.urlProtocol !== "qdevbot-desktop"
      || state.appUserModelId !== "QDevBot.Desktop"
    ) fail("Windows installation state does not bind the installed package and shell identity");

    const verifySignatures = windowsSignatureVerifier ?? ((input) => {
      execFileSync(input.uninstaller, ["--verify-installed"], {
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5 * 60_000,
      });
      if (input.authenticodeStatus === "unsigned") {
        return { status: "not-required", nativeInstalledState: true };
      }
      const application = verifyWindowsApplicationSignatures(input.appPath, input.signerThumbprint);
      const installer = verifyWindowsExecutableSignature(input.uninstaller, input.signerThumbprint);
      return { status: "verified", application, installer, nativeInstalledState: true };
    });
    const signatureEvidence = verifySignatures({ appPath: app, uninstaller, authenticodeStatus: signing.status, signerThumbprint });
    if (signatureEvidence?.nativeInstalledState !== true) {
      fail("live Windows installer and installed shell registration were not verified");
    }
    if (signed && (
      signatureEvidence.status !== "verified"
      || signatureEvidence.application?.signedFileCount !== peHashes.length
      || signatureEvidence.application?.signedFilesSha256 !== signing.signedFilesSha256
      || signatureEvidence.application?.signerThumbprint !== signerThumbprint
      || signatureEvidence.installer?.signedFileCount !== 1
      || signatureEvidence.installer?.signerThumbprint !== signerThumbprint
    )) fail("live Windows package signatures were not verified");
    if (unsigned && (
      signatureEvidence.status !== "not-required"
      || signatureEvidence.application !== undefined
      || signatureEvidence.installer !== undefined
    )) fail("unsigned Windows package evidence must not claim verified signatures");
    windowsInstallation = {
      statePath,
      stateSha256: sha256File(statePath),
      uninstaller,
      authenticodeStatus: signing.status,
      signerThumbprint,
      sandboxHostAttestation,
      signatureEvidence,
    };
  }
  const executable = packagedExecutable(app, packagePlatform);
  return {
    platform: packagePlatform,
    appPath: app,
    manifestPath: manifestFile,
    executable,
    appSha256: manifest.appSha256,
    manifestSha256: sha256File(manifestFile),
    ...(windowsInstallation ? { windowsInstallation } : {}),
    moduleHashes: Object.fromEntries([
      "primaryWorkbenchSha256", "mainSafetySha256", "mainSupervisorClientSha256", "backgroundNotificationsSha256", "rendererRecoverySha256",
      "webAppSha256", "extensionSha256", "adapterSha256", "managedRuntimeManifestSha256",
      "preparedSourceSha256", "policySha256", "managedRuntimeBuildLockSha256", "managedRuntimeConstraintsSha256",
      "qdevbotCommit", "qdevbotTree", "releaseRegistrySha256", "releaseOraclePlanSha256",
    ].map((field) => [field, manifest[field]])),
  };
}

export function verifyObservedProcessTree(evidence, packageEvidence, requiredComponents) {
  if (!evidence || evidence.schemaVersion !== 1 || !Array.isArray(evidence.samples) || evidence.samples.length === 0) {
    fail("runner-owned process tree evidence is missing or empty");
  }
  const rows = evidence.samples.flatMap((sample) => Array.isArray(sample.processes) ? sample.processes : []);
  const executable = packageEvidence.executable;
  if (evidence.expectedPackageExecutable !== executable) fail("runner process observer was not bound to the attested packaged executable");
  const commandStartsExecutable = (command) => {
    if (typeof command !== "string") return false;
    if (packageEvidence.platform !== "win32") return command === executable || command.startsWith(`${executable} `);
    const normalizedCommand = command.toLowerCase();
    const normalizedExecutable = executable.toLowerCase();
    return normalizedCommand === normalizedExecutable
      || normalizedCommand.startsWith(`${normalizedExecutable} `)
      || normalizedCommand === `"${normalizedExecutable}"`
      || normalizedCommand.startsWith(`"${normalizedExecutable}" `);
  };
  const packageRoots = rows.filter((row) => row.packageExecutableRoot === true && commandStartsExecutable(row.command));
  if (packageRoots.length === 0) {
    fail("the packaged application executable was not observed in the runner-owned process tree");
  }
  if (!Array.isArray(evidence.observedPackageRootPids) || evidence.observedPackageRootPids.length === 0) fail("package root PID lineage is missing");
  const probes = {
    "codeoss-process-model": packageEvidence.platform === "win32"
      ? /QDevBot Desktop\.exe[^\n]*--type=(?:renderer|gpu-process|utility|plugin)/i
      : /QDevBot Desktop Helper(?: \((?:Renderer|GPU|Plugin)\))?/,
    adapter: /--mode desktop-supervisor|qdevbot-desktop-supervisor/,
    jupyterlab: /(?:^|[\\/])python(?:3(?:\.\d+)?)?(?:\.exe)?["']?\s+-I\s+-S(?:\s+-B)?\s+-c\s+[\s\S]*(?:run_module\(["']jupyter["']|jupyter(?:-lab|\s+lab))[\s\S]*\s+lab(?:\s|$)/i,
  };
  const embedded = new Set([
    "packaged-app", "primary-workbench", "native-file-dialog", "native-safety",
    "background-notifications", "advanced-terminal", "native-url-handler", "real-component-fault-injection",
  ]);
  const required = [...new Set(requiredComponents ?? [])];
  const unknown = required.filter((component) => !probes[component] && !embedded.has(component));
  if (unknown.length > 0) fail(`required component evidence classification is unknown: ${unknown.join(", ")}`);
  const packageOwnedRows = rows.filter((row) => row.packageOwned === true);
  const missing = required.filter((component) => probes[component] && !packageOwnedRows.some((row) => probes[component].test(row.command ?? "")));
  if (missing.length > 0) fail(`required real processes were not observed: ${missing.join(", ")}`);
  const spoofed = required.filter((component) => probes[component]
    && rows.some((row) => probes[component].test(row.command ?? ""))
    && !packageOwnedRows.some((row) => probes[component].test(row.command ?? "")));
  if (spoofed.length > 0) fail(`required process evidence was not descended from the packaged executable: ${spoofed.join(", ")}`);
  return {
    samples: evidence.samples.length,
    observedPids: [...new Set(packageOwnedRows.map((row) => row.pid))].length,
    packagedExecutablePids: [...new Set(packageRoots.map((row) => row.pid))],
    processComponents: required.filter((component) => probes[component]),
    embeddedComponents: required.filter((component) => embedded.has(component)),
    sha256: createHash("sha256").update(JSON.stringify(evidence)).digest("hex"),
  };
}
