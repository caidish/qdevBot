import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File, sha256Text, sha256Tree, shellCacheDir, treeEntries } from "./integrity.mjs";
import {
  signWindowsExecutable,
  verifyWindowsApplicationSignatures,
  verifyWindowsExecutableSignature,
  verifyWindowsSandboxHostAttestation,
} from "./windows-authenticode.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const INSTALLER_SOURCE = join(HERE, "windows-installer.cs");
const INSTALLER_FILE = "QDevBot Desktop Installer.exe";
const INSTALLER_MANIFEST_FILE = "INSTALLER-MANIFEST.json";
const DISTRIBUTION_MANIFEST_FILE = "DISTRIBUTION.json";
const EMBEDDED_RESOURCE = "QDevBot.Installer.Manifest.json";
const SHA1 = /^[A-F0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const PE_EXTENSION = /\.(?:exe|dll|node)$/i;
const MAX_PAYLOAD_FILES = 100_000;
const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024 * 1024;
const WINDOWS_SANDBOX_HOST_RELATIVE = [
  "resources",
  "app",
  "extensions",
  "qdevbot-desktop",
  "adapter",
  "desktop",
  "qdevbot-windows-sandbox-host.exe",
];

function log(message) {
  console.log(`[build-windows-installer] ${message}`);
}

function json(path, label) {
  let bytes;
  try {
    bytes = readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`${label} is unreadable: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(bytes);
  } catch (error) {
    throw new Error(`${label} is invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function regularFile(path, label) {
  const requested = resolve(path);
  const info = lstatSync(requested);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`${label} must be a regular non-symlink file: ${requested}`);
  return realpathSync(requested);
}

function realDirectory(path, label) {
  const requested = resolve(path);
  const info = lstatSync(requested);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${label} must be a real non-symlink directory: ${requested}`);
  return realpathSync(requested);
}

function inside(root, candidate) {
  const back = relative(resolve(root), resolve(candidate));
  return back !== "" && back !== ".." && !back.startsWith(`..${sep}`) && !back.startsWith(sep);
}

function safePayloadName(value, label) {
  if (
    typeof value !== "string"
    || value.length === 0
    || value !== basename(value)
    || isAbsolute(value)
    || value === "."
    || value === ".."
  ) throw new Error(`${label} must be one safe path segment.`);
  return value;
}

function exactProduct(appPath) {
  const path = regularFile(join(appPath, "resources", "app", "product.json"), "Packaged product.json");
  const product = json(path, "Packaged product.json");
  const expected = {
    applicationName: "qdevbot-desktop",
    nameLong: "QDevBot Desktop",
    win32AppUserModelId: "QDevBot.Desktop",
    win32ShellNameShort: "QDevBot Desktop",
    win32DirName: "QDevBot Desktop",
    urlProtocol: "qdevbot-desktop",
  };
  for (const [field, value] of Object.entries(expected)) {
    if (product[field] !== value) throw new Error(`Packaged product.json has an unexpected ${field}.`);
  }
  return expected;
}

function payloadFiles(appPath, applicationDirectory, packageManifestPath, packageManifestFile) {
  const applicationEntries = treeEntries(appPath, { rejectSymlinks: true });
  if (applicationEntries.some((entry) => !("sha256" in entry))) {
    throw new Error("The Windows installer payload must not contain symbolic links.");
  }
  const files = [
    {
      path: packageManifestFile,
      sha256: sha256File(packageManifestPath),
      size: lstatSync(packageManifestPath).size,
      pe: false,
    },
    ...applicationEntries.map((entry) => ({
      path: `${applicationDirectory}/${entry.path}`,
      sha256: entry.sha256,
      size: entry.size,
      pe: PE_EXTENSION.test(entry.path),
    })),
  ];
  const totalBytes = files.reduce((total, file) => total + file.size, 0);
  if (files.length === 0 || files.length > MAX_PAYLOAD_FILES) throw new Error("Windows installer payload file count is outside its release bound.");
  if (!Number.isSafeInteger(totalBytes) || totalBytes <= 0 || totalBytes > MAX_PAYLOAD_BYTES) {
    throw new Error("Windows installer payload size is outside its release bound.");
  }
  return { files, totalBytes, applicationEntries };
}

export function createWindowsInstallerManifest(options = {}) {
  const appPath = realDirectory(options.appPath, "Packaged Windows application");
  const packageManifestPath = regularFile(options.packageManifestPath, "Windows package manifest");
  const packageManifest = json(packageManifestPath, "Windows package manifest");
  if (
    packageManifest.schemaVersion !== 1
    || packageManifest.kind !== "qdevbot-code-oss-windows-phase-one"
    || packageManifest.arch !== "x64"
    || packageManifest.universal !== false
  ) throw new Error("Windows package manifest identity is invalid for the x64 installer.");

  const applicationDirectory = safePayloadName(packageManifest.appDirectory, "Windows package appDirectory");
  const manifestRoot = dirname(packageManifestPath);
  const declaredApplication = realDirectory(join(manifestRoot, applicationDirectory), "Manifest-declared Windows application");
  if (!inside(manifestRoot, declaredApplication) || declaredApplication !== appPath) {
    throw new Error("Windows package manifest and installer input identify different applications.");
  }
  if (!SHA256.test(packageManifest.appSha256 ?? "") || packageManifest.appSha256 !== sha256Tree(appPath)) {
    throw new Error("Windows package manifest does not attest the supplied application bytes.");
  }
  const signing = packageManifest.authenticode;
  const signed = signing?.schemaVersion === 1
    && signing.status === "verified"
    && SHA1.test(signing.certificate?.thumbprint ?? "")
    && signing.digestAlgorithm === "sha256"
    && signing.timestampProtocol === "rfc3161";
  const unsigned = signing?.schemaVersion === 1
    && signing.status === "unsigned"
    && JSON.stringify(Object.keys(signing).sort()) === JSON.stringify(["schemaVersion", "status"]);
  if (!signed && !unsigned) {
    throw new Error("Windows package Authenticode evidence must be exactly verified or explicitly unsigned.");
  }
  if (signed) {
    let timestampUrl;
    try {
      timestampUrl = new URL(signing.timestampUrl);
    } catch {
      throw new Error("Windows package Authenticode timestamp evidence is invalid.");
    }
    if (!["http:", "https:"].includes(timestampUrl.protocol) || timestampUrl.username || timestampUrl.password || timestampUrl.hash) {
      throw new Error("Windows package Authenticode timestamp evidence is invalid.");
    }
  }
  const signerThumbprint = signed ? signing.certificate.thumbprint : null;

  const product = exactProduct(appPath);
  verifyWindowsSandboxHostAttestation(join(appPath, ...WINDOWS_SANDBOX_HOST_RELATIVE));
  const packageManifestFile = safePayloadName(basename(packageManifestPath), "Windows package manifest filename");
  const payload = payloadFiles(appPath, applicationDirectory, packageManifestPath, packageManifestFile);
  const applicationPeHashes = payload.applicationEntries
    .filter((entry) => PE_EXTENSION.test(entry.path))
    .map((entry) => [entry.path, entry.sha256]);
  if (signed && (
    signing.signedFileCount !== applicationPeHashes.length
    || signing.signedFilesSha256 !== sha256Text(JSON.stringify(applicationPeHashes))
  )) throw new Error("Windows package Authenticode evidence does not cover the exact PE payload.");

  const applicationExecutable = `${applicationDirectory}/${product.nameLong}.exe`;
  const executableEntry = payload.files.find((entry) => entry.path === applicationExecutable);
  if (!executableEntry?.pe) throw new Error("Windows installer payload has no exact packaged application executable.");

  const filesSha256 = sha256Text(JSON.stringify(payload.files));
  return {
    schemaVersion: 1,
    kind: "qdevbot-windows-user-installer",
    productId: product.win32AppUserModelId,
    architecture: "x64",
    applicationDirectory,
    applicationExecutable,
    packageManifestFile,
    packageManifestSha256: sha256File(packageManifestPath),
    applicationSha256: packageManifest.appSha256,
    filesSha256,
    fileCount: payload.files.length,
    totalBytes: payload.totalBytes,
    authenticodeStatus: signing.status,
    signerThumbprint,
    appUserModelId: product.win32AppUserModelId,
    urlProtocol: product.urlProtocol,
    shellName: product.win32ShellNameShort,
    installDirectoryName: product.win32DirName,
    files: payload.files,
  };
}

export function verifyWindowsInstallerPayload(payloadRoot, manifest) {
  const root = realDirectory(payloadRoot, "Windows installer payload");
  if (!manifest || manifest.schemaVersion !== 1 || manifest.kind !== "qdevbot-windows-user-installer") {
    throw new Error("Windows installer manifest identity is invalid.");
  }
  if (!Array.isArray(manifest.files) || manifest.files.length !== manifest.fileCount || manifest.files.length > MAX_PAYLOAD_FILES) {
    throw new Error("Windows installer manifest file inventory is invalid.");
  }
  if (manifest.filesSha256 !== sha256Text(JSON.stringify(manifest.files))) {
    throw new Error("Windows installer manifest file inventory hash is invalid.");
  }
  const actual = treeEntries(root, { rejectSymlinks: true });
  if (actual.length !== manifest.files.length) throw new Error("Windows installer payload file inventory is not exact.");
  let totalBytes = 0;
  for (let index = 0; index < manifest.files.length; index += 1) {
    const expected = manifest.files[index];
    const observed = actual[index];
    if (
      !expected || !observed || !("sha256" in observed)
      || expected.path !== observed.path
      || expected.sha256 !== observed.sha256
      || expected.size !== observed.size
      || expected.pe !== PE_EXTENSION.test(observed.path)
    ) throw new Error(`Windows installer payload entry does not match its manifest: ${String(expected?.path ?? observed?.path)}.`);
    totalBytes += observed.size;
  }
  if (totalBytes !== manifest.totalBytes || totalBytes > MAX_PAYLOAD_BYTES) {
    throw new Error("Windows installer payload size does not match its manifest.");
  }
  if (sha256File(join(root, manifest.packageManifestFile)) !== manifest.packageManifestSha256) {
    throw new Error("Windows installer package manifest hash does not match.");
  }
  const applicationPath = realDirectory(join(root, manifest.applicationDirectory), "Installer application payload");
  if (!inside(root, applicationPath) || sha256Tree(applicationPath) !== manifest.applicationSha256) {
    throw new Error("Windows installer application tree does not match its package evidence.");
  }
  regularFile(join(root, ...manifest.applicationExecutable.split("/")), "Installer application executable");
  return { root, applicationPath, fileCount: actual.length, totalBytes };
}

function compilerPath() {
  const root = process.env.SystemRoot ?? process.env.WINDIR;
  if (!root) throw new Error("SystemRoot is required to resolve the in-box C# compiler.");
  const candidates = [
    join(root, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(root, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  const selected = candidates.find(existsSync);
  if (!selected) throw new Error("The Windows installer requires the in-box .NET Framework C# compiler.");
  return regularFile(selected, "Windows C# compiler");
}

function replaceDirectoryAtomically(stagePath, outputPath) {
  const backupPath = `${outputPath}.previous-${randomUUID()}`;
  let backedUp = false;
  try {
    if (existsSync(outputPath)) {
      renameSync(outputPath, backupPath);
      backedUp = true;
    }
    renameSync(stagePath, outputPath);
    if (backedUp) rmSync(backupPath, { recursive: true, force: true });
  } catch (error) {
    if (!existsSync(outputPath) && backedUp && existsSync(backupPath)) renameSync(backupPath, outputPath);
    throw error;
  }
}

export function buildWindowsInstaller(options = {}) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  if (platform !== "win32") throw new Error(`Windows installer creation requires Windows (this host: ${platform}).`);
  if (arch !== "x64") throw new Error(`Windows installer creation supports x64 only (requested: ${arch}).`);
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const cacheDir = shellCacheDir(repoRoot, options.cacheDir);
  const appPath = options.appPath ?? join(cacheDir, "VSCode-win32-x64");
  const packageManifestPath = options.packageManifestPath ?? join(cacheDir, "PACKAGE-windows-x64.json");
  const outputPath = resolve(options.outputPath ?? join(cacheDir, "QDevBot-Desktop-windows-x64-installer"));
  if (!inside(cacheDir, outputPath)) throw new Error("Windows installer output must stay inside the controlled shell cache.");

  log(`creating manifest from ${appPath}`);
  const manifest = createWindowsInstallerManifest({ appPath, packageManifestPath });
  log(`manifest covers ${manifest.fileCount} files and ${manifest.totalBytes} bytes`);
  const requiresAuthenticode = manifest.authenticodeStatus === "verified";
  if (requiresAuthenticode) {
    log("verifying live Authenticode signatures");
    const verifiedApplicationSignatures = verifyWindowsApplicationSignatures(
      appPath,
      manifest.signerThumbprint,
      { environment: options.authenticodeEnvironment ?? process.env },
    );
    if (
      verifiedApplicationSignatures.signedFileCount !== manifest.files.filter((entry) => entry.pe).length
      || verifiedApplicationSignatures.signedFilesSha256
        !== sha256Text(JSON.stringify(manifest.files
          .filter((entry) => entry.pe)
          .map((entry) => [entry.path.slice(`${manifest.applicationDirectory}/`.length), entry.sha256])))
    ) throw new Error("Live Authenticode verification did not cover the exact installer application payload.");
  }

  mkdirSync(cacheDir, { recursive: true });
  const stagePath = join(cacheDir, `.windows-installer-stage-${randomUUID()}`);
  const payloadRoot = join(stagePath, "payload");
  try {
    log(`staging payload in ${stagePath}`);
    mkdirSync(payloadRoot, { recursive: true });
    log("copying application payload");
    cpSync(appPath, join(payloadRoot, manifest.applicationDirectory), { recursive: true, verbatimSymlinks: true });
    cpSync(packageManifestPath, join(payloadRoot, manifest.packageManifestFile));
    log("verifying staged payload hashes");
    verifyWindowsInstallerPayload(payloadRoot, manifest);

    const manifestPath = join(stagePath, INSTALLER_MANIFEST_FILE);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    const installerPath = join(stagePath, INSTALLER_FILE);
    log("compiling native installer");
    execFileSync(compilerPath(), [
      "/nologo",
      "/optimize+",
      "/target:winexe",
      "/platform:x64",
      "/reference:System.Web.Extensions.dll",
      `/resource:${manifestPath},${EMBEDDED_RESOURCE}`,
      `/out:${installerPath}`,
      INSTALLER_SOURCE,
    ], { stdio: ["ignore", "pipe", "pipe"], timeout: 2 * 60_000 });

    let signatureVerification = { schemaVersion: 1, status: "not-required" };
    if (requiresAuthenticode) {
      log("signing native installer");
      const signing = signWindowsExecutable(installerPath, {
        environment: options.authenticodeEnvironment ?? process.env,
      });
      if (signing.certificate.thumbprint !== manifest.signerThumbprint) {
        throw new Error("Windows installer signer does not match the packaged application signer.");
      }
      log("verifying native installer signature");
      signatureVerification = verifyWindowsExecutableSignature(installerPath, manifest.signerThumbprint, {
        environment: options.authenticodeEnvironment ?? process.env,
      });
    }
    log("writing distribution manifest");
    const distribution = {
      schemaVersion: 1,
      kind: "qdevbot-windows-user-installer-distribution",
      installer: INSTALLER_FILE,
      installerSha256: sha256File(installerPath),
      installerManifest: INSTALLER_MANIFEST_FILE,
      installerManifestSha256: sha256File(manifestPath),
      payloadDirectory: "payload",
      payloadFilesSha256: manifest.filesSha256,
      authenticodeStatus: manifest.authenticodeStatus,
      signerThumbprint: manifest.signerThumbprint,
      signatureVerification,
    };
    writeFileSync(join(stagePath, DISTRIBUTION_MANIFEST_FILE), `${JSON.stringify(distribution, null, 2)}\n`, "utf8");
    log(`publishing installer directory ${outputPath}`);
    replaceDirectoryAtomically(stagePath, outputPath);
    return {
      outputPath,
      installerPath: join(outputPath, INSTALLER_FILE),
      manifestPath: join(outputPath, INSTALLER_MANIFEST_FILE),
      distributionPath: join(outputPath, DISTRIBUTION_MANIFEST_FILE),
      manifest,
      distribution,
    };
  } finally {
    if (existsSync(stagePath)) rmSync(stagePath, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    if (process.argv.length !== 2) throw new Error("This command takes no arguments; package paths come from the controlled shell cache.");
    const result = buildWindowsInstaller();
    console.log(`[build-windows-installer] installer: ${result.installerPath}`);
    console.log(`[build-windows-installer] manifest:  ${result.manifestPath}`);
    console.log(`[build-windows-installer] signing:   ${result.manifest.authenticodeStatus}`);
  } catch (error) {
    console.error(`[build-windows-installer] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
