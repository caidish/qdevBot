import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File } from "../shell/integrity.mjs";

// Keep this distribution list aligned with src/desktop/runtime-packages.ts. This
// module is plain ESM so the package builder can run before TypeScript is built.
const MANAGED_RUNTIME_CORE_DISTRIBUTIONS = [
  "ipykernel",
  "instrmcp",
  "jupyterlab",
  "qcodes",
  "qmeasure",
];

const MODULE_BY_DISTRIBUTION = {
  ipykernel: "ipykernel",
  instrmcp: "instrmcp",
  jupyterlab: "jupyterlab",
  qcodes: "qcodes",
  qmeasure: "measureit",
  pywin32: "pywintypes",
};

export function managedRuntimeDistributions(targetPlatform = process.platform) {
  return targetPlatform === "win32"
    ? [...MANAGED_RUNTIME_CORE_DISTRIBUTIONS, "pywin32"]
    : [...MANAGED_RUNTIME_CORE_DISTRIBUTIONS];
}

export const MANAGED_RUNTIME_DISTRIBUTIONS = managedRuntimeDistributions();
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024 * 1024;
const MAX_FILES = 250_000;

export function platformSystemEnvironment(home = process.env.USERPROFILE) {
  if (process.platform !== "win32") return {};
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return {
    ...(systemRoot ? { SystemRoot: systemRoot, WINDIR: systemRoot } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    // Keep driver log paths absolute when the isolated Python loads graphics.
    ...(process.env.ProgramData ? { ProgramData: process.env.ProgramData } : {}),
    ...(home ? { USERPROFILE: home } : {}),
  };
}

function isolatedExecutablePath(executable) {
  if (process.platform !== "win32") return `${dirname(executable)}:/usr/bin:/bin`;
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return [dirname(executable), systemRoot, systemRoot && join(systemRoot, "System32")].filter(Boolean).join(delimiter);
}

function within(root, candidate, allowRoot = true) {
  const path = relative(resolve(root), resolve(candidate));
  return (allowRoot && path === "")
    || (path !== "" && path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep));
}

/** The one file in a managed runtime whose content must change when the tree
 * moves. Windows resolves a venv's base interpreter through pyvenv.cfg `home`,
 * and CPython there rejects a relative value — verified directly: an absolute
 * home works, `..\python` fails with "No Python at". POSIX gets relocation
 * from relative symlinks instead, which Windows has no equivalent for.
 *
 * So this file cannot carry a fixed hash. It is attested by content rule
 * instead: every field except `home` is recorded verbatim in the manifest, and
 * `home` must equal the python directory of the tree being verified. The
 * content stays fully determined — nothing else can be substituted — while the
 * bundle stays relocatable. */
export const RELOCATABLE_VENV_CONFIG = "venv/pyvenv.cfg";

function venvConfigText(root, fields) {
  const home = join(resolve(root), "python");
  return [`home = ${home}`, ...fields].join("\n") + "\n";
}

/** Split a built pyvenv.cfg into the fields the manifest records verbatim. */
export function venvConfigFields(path) {
  const lines = readFileSync(path, "utf8").split(/\r?\n/).filter((line) => line.length > 0);
  const fields = lines.filter((line) => !/^home\s*=/.test(line));
  if (fields.length === lines.length) throw new Error("Managed runtime venv config has no home entry.");
  return fields;
}

/** Point a materialised runtime's venv at its own interpreter. Idempotent. */
export function relocateVenvConfig(root, fields) {
  writeFileSync(join(root, "venv", "pyvenv.cfg"), venvConfigText(root, fields), "utf8");
}

/** Exact-content check replacing the hash for the relocated config. */
export function verifyVenvConfig(root, path, fields) {
  const expected = venvConfigText(root, fields);
  if (readFileSync(path, "utf8").replace(/\r\n/g, "\n") !== expected) {
    throw new Error(`Managed runtime venv config does not match its manifest rule: ${RELOCATABLE_VENV_CONFIG}.`);
  }
}

export function validateRuntimeRelativePath(value, label) {
  if (typeof value !== "string" || !value || isAbsolute(value) || value.includes("\0")) {
    throw new Error(`${label} must be a safe relative path.`);
  }
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${label} must be a safe relative path.`);
  }
  return normalized;
}

function readRuntimeManifest(manifestPath, expectedPlatform, expectedArch) {
  if (!existsSync(manifestPath) || lstatSync(manifestPath).isSymbolicLink() || !statSync(manifestPath).isFile()) {
    throw new Error(`Managed runtime manifest is missing or unsafe: ${manifestPath}`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (
    manifest.schemaVersion !== 1
    || typeof manifest.runtimeId !== "string"
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(manifest.runtimeId)
    || manifest.platform !== expectedPlatform
    || manifest.arch !== expectedArch
    || typeof manifest.archive !== "string"
    || typeof manifest.archiveSha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(manifest.archiveSha256)
    || typeof manifest.pythonRelativePath !== "string"
    || !manifest.versions
    || typeof manifest.versions !== "object"
    || Array.isArray(manifest.versions)
    || !manifest.files
    || typeof manifest.files !== "object"
    || Array.isArray(manifest.files)
  ) {
    throw new Error("Managed runtime manifest is invalid or incompatible with the package target.");
  }
  validateRuntimeRelativePath(manifest.archive, "Managed runtime archive");
  validateRuntimeRelativePath(manifest.pythonRelativePath, "Managed runtime Python path");
  const versionNames = ["python", ...managedRuntimeDistributions(expectedPlatform)];
  if (Object.keys(manifest.versions).some((name) => !versionNames.includes(name))) {
    throw new Error("Managed runtime manifest contains an unsupported version attestation.");
  }
  for (const name of versionNames) {
    const version = manifest.versions[name];
    if (typeof version !== "string" || !version || version.length > 200 || /\p{C}/u.test(version)) {
      throw new Error(`Managed runtime manifest is missing exact ${name} version.`);
    }
  }
  const entries = Object.entries(manifest.files);
  if (entries.length < 1 || entries.length > MAX_FILES) {
    throw new Error("Managed runtime manifest has an invalid file count.");
  }
  const folded = new Set();
  for (const [path, attestation] of entries) {
    const normalized = validateRuntimeRelativePath(path, "Managed runtime file");
    const caseFolded = normalized.toLocaleLowerCase("en-US");
    if (folded.has(caseFolded)) throw new Error("Managed runtime manifest contains case-colliding file paths.");
    folded.add(caseFolded);
    const hashIsValid = attestation
      && typeof attestation === "object"
      && !Array.isArray(attestation)
      && typeof attestation.sha256 === "string"
      && /^[a-f0-9]{64}$/.test(attestation.sha256)
      && attestation.symlink === undefined;
    const linkIsValid = attestation
      && typeof attestation === "object"
      && !Array.isArray(attestation)
      && typeof attestation.symlink === "string"
      && attestation.symlink.length > 0
      && attestation.symlink.length <= 1_000
      && !isAbsolute(attestation.symlink)
      && !/\p{C}/u.test(attestation.symlink)
      && attestation.sha256 === undefined;
    // Content-rule attestation is confined to the one relocatable file. Allowing
    // it anywhere else would let a manifest opt any file out of hashing.
    const configIsValid = attestation
      && typeof attestation === "object"
      && !Array.isArray(attestation)
      && normalized === RELOCATABLE_VENV_CONFIG
      && Array.isArray(attestation.venvConfig)
      && attestation.venvConfig.length > 0
      && attestation.venvConfig.length <= 64
      && attestation.venvConfig.every((line) => (
        typeof line === "string" && line.length > 0 && line.length <= 1_000
        && !/\p{C}/u.test(line) && !/^home\s*=/.test(line)
      ))
      && attestation.sha256 === undefined
      && attestation.symlink === undefined;
    if (!hashIsValid && !linkIsValid && !configIsValid) {
      throw new Error(`Managed runtime manifest contains invalid file attestation: ${path}.`);
    }
    if (linkIsValid) {
      const lexicalTarget = resolve("/runtime", dirname(normalized), attestation.symlink);
      if (!within("/runtime", lexicalTarget)) {
        throw new Error(`Managed runtime symbolic link escapes its release: ${path}.`);
      }
    }
  }
  if (!manifest.files[manifest.pythonRelativePath] || !("sha256" in manifest.files[manifest.pythonRelativePath])) {
    throw new Error("Managed runtime Python executable is not file-attested.");
  }
  return manifest;
}

function validateArchiveEntries(archivePath, tarExecutable) {
  const output = execFileSync(tarExecutable, ["-tzf", archivePath], {
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const entries = output.split(/\r?\n/).filter(Boolean);
  if (entries.length < 1 || entries.length > MAX_FILES) {
    throw new Error("Managed runtime archive has an invalid entry count.");
  }
  for (const entry of entries) {
    if (/\p{C}/u.test(entry)) throw new Error("Managed runtime archive contains a control character in a path.");
    const normalized = entry.replace(/\/$/, "").replace(/^\.\//, "");
    if (!normalized || normalized === ".") continue;
    validateRuntimeRelativePath(normalized, "Managed runtime archive entry");
  }
}

function verifyExtractedTree(root, expected) {
  const canonicalRoot = realpathSync(root);
  const actual = new Set();
  const visit = (directory) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const itemPath = relative(root, path).split(sep).join("/");
      const info = lstatSync(path);
      if (info.isDirectory()) {
        visit(path);
        continue;
      }
      actual.add(itemPath);
      const attestation = expected[itemPath];
      if (!attestation) {
        const match = /^(.*\/)?__pycache__\/([^/]+?)\.(?:cpython|pypy)-\d+(?:\.[A-Za-z0-9_-]+)*\.(?:pyc|pyo)$/.exec(itemPath);
        const sourcePath = match ? `${match[1] ?? ""}${match[2]}.py` : null;
        if (info.isFile() && sourcePath && expected[sourcePath]) continue;
        throw new Error(`Managed runtime contains an unattested file: ${itemPath}.`);
      }
      if (info.isSymbolicLink()) {
        if (!("symlink" in attestation) || readlinkSync(path) !== attestation.symlink) {
          throw new Error(`Managed runtime symbolic link does not match its manifest: ${itemPath}.`);
        }
        const lexicalTarget = resolve(dirname(path), attestation.symlink);
        if (!within(root, lexicalTarget)) throw new Error(`Managed runtime symbolic link escapes its release: ${itemPath}.`);
        let target;
        try {
          target = realpathSync(path);
        } catch {
          throw new Error(`Managed runtime contains a broken symbolic link: ${itemPath}.`);
        }
        if (!within(canonicalRoot, target)) throw new Error(`Managed runtime symbolic link resolves outside its release: ${itemPath}.`);
      } else if (itemPath === RELOCATABLE_VENV_CONFIG && "venvConfig" in attestation) {
        if (!info.isFile()) throw new Error(`Managed runtime venv config is not a regular file: ${itemPath}.`);
        verifyVenvConfig(root, path, attestation.venvConfig);
      } else if (!info.isFile() || !("sha256" in attestation) || sha256File(path) !== attestation.sha256) {
        throw new Error(`Managed runtime file does not match its manifest: ${itemPath}.`);
      }
    }
  };
  visit(root);
  const missing = Object.keys(expected).find((path) => !actual.has(path));
  if (missing) throw new Error(`Managed runtime manifest file is missing: ${missing}.`);
}

/**
 * Remove a temporary tree a runtime interpreter just used. Windows briefly
 * refuses to delete such files (EBUSY/EPERM): the interpreter behind a venv's
 * Scripts\python.exe is a separate process that can outlive the launcher, and
 * a scanner reads new files and DLLs right after they are closed. Retry, and
 * when the work itself already failed never let a cleanup failure replace
 * that error; warn instead, naming the tree that was left behind.
 */
export function removeAfterRuntimeUse(path, succeeded) {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (error) {
    if (succeeded) throw error;
    process.emitWarning(
      `Could not remove the managed-runtime scratch tree ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { code: "QDEVBOT_RUNTIME_SCRATCH_LEFT" },
    );
  }
}

/**
 * The probe runs against a runtime that was just installed or just extracted,
 * so it imports InstrMCP cold: no bytecode (-B), and on Windows every new
 * .pyd/.dll is scanned on its first load. On Windows a cold probe of the
 * freshly built runtime overran 30 s (the build failed on it every time); the
 * same tree took 17 s once warm. The limit is there to catch a hung
 * interpreter, not to bound a slow first import.
 */
export const RUNTIME_PROBE_TIMEOUT_MS = 180_000;

export function probeRuntimePython(pythonPath, runtimeRoot) {
  const canonicalRuntimeRoot = realpathSync(runtimeRoot);
  const script = [
    "import contextlib, importlib.metadata as metadata, importlib.util, io, json, os, platform, sys",
    `modules = ${JSON.stringify(Object.fromEntries(
      managedRuntimeDistributions().map((name) => [name, MODULE_BY_DISTRIBUTION[name]]),
    ))}`,
    "packages, modulePaths = {}, {}",
    "for distribution, module in modules.items():",
    "    packages[distribution] = metadata.version(distribution)",
    "    spec = importlib.util.find_spec(module)",
    "    if spec is None or not spec.origin: raise RuntimeError(f'module unavailable: {module}')",
    "    modulePaths[distribution] = os.path.realpath(spec.origin)",
    "with contextlib.redirect_stdout(io.StringIO()):",
    "    from instrmcp.servers.jupyter_qcodes.active_cell_bridge import save_active_notebook",
    "if not callable(save_active_notebook): raise RuntimeError('InstrMCP notebook-save bridge is unavailable')",
    "print(json.dumps({'pythonVersion': platform.python_version(), 'packages': packages, 'executable': os.path.realpath(sys.executable), 'modulePaths': modulePaths}))",
  ].join("\n");
  const probeHome = mkdtempSync(join(tmpdir(), "qdevbot-runtime-probe-"));
  let output;
  let probed = false;
  try {
    output = execFileSync(pythonPath, ["-I", "-B", "-c", script], {
      encoding: "utf8",
      timeout: RUNTIME_PROBE_TIMEOUT_MS,
      env: {
        ...platformSystemEnvironment(probeHome),
        HOME: probeHome,
        PATH: isolatedExecutablePath(pythonPath),
        PYTHONNOUSERSITE: "1",
        PYTHONDONTWRITEBYTECODE: "1",
      },
    });
    probed = true;
  } finally {
    removeAfterRuntimeUse(probeHome, probed);
  }
  const result = JSON.parse(output.trim());
  if (!within(canonicalRuntimeRoot, result.executable)) {
    throw new Error(`Managed runtime Python resolves outside the packaged runtime: ${result.executable}`);
  }
  for (const name of MANAGED_RUNTIME_DISTRIBUTIONS) {
    if (typeof result.packages?.[name] !== "string" || !result.packages[name]) {
      throw new Error(`Managed runtime package is missing: ${name}.`);
    }
    if (typeof result.modulePaths?.[name] !== "string" || !within(canonicalRuntimeRoot, result.modulePaths[name])) {
      throw new Error(`Managed runtime module resolves outside the packaged runtime: ${name}.`);
    }
  }
  return result;
}

export function verifyManagedRuntimeBundle(bundlePath, options = {}) {
  const expectedPlatform = options.platform ?? process.platform;
  const expectedArch = options.arch ?? process.arch;
  const canonicalBundle = resolve(bundlePath);
  if (!existsSync(canonicalBundle) || lstatSync(canonicalBundle).isSymbolicLink() || !statSync(canonicalBundle).isDirectory()) {
    throw new Error(`Managed runtime bundle is missing or unsafe: ${canonicalBundle}`);
  }
  const manifestPath = join(canonicalBundle, "manifest.json");
  const manifest = readRuntimeManifest(manifestPath, expectedPlatform, expectedArch);
  const archivePath = resolve(canonicalBundle, validateRuntimeRelativePath(manifest.archive, "Managed runtime archive"));
  if (
    !within(canonicalBundle, archivePath)
    || !existsSync(archivePath)
    || lstatSync(archivePath).isSymbolicLink()
    || !statSync(archivePath).isFile()
  ) {
    throw new Error("Managed runtime archive is missing or unsafe.");
  }
  if (statSync(archivePath).size > MAX_ARCHIVE_BYTES) throw new Error("Managed runtime archive exceeds 8 GiB.");
  if (sha256File(archivePath) !== manifest.archiveSha256) {
    throw new Error("Managed runtime archive hash does not match its manifest.");
  }
  const tarExecutable = options.tarExecutable ?? process.env.QDEVBOT_TAR ?? "tar";
  validateArchiveEntries(archivePath, tarExecutable);

  const extractionRoot = mkdtempSync(join(tmpdir(), "qdevbot-runtime-verify-"));
  let verified = false;
  try {
    execFileSync(tarExecutable, ["-xzf", archivePath, "-C", extractionRoot], {
      stdio: "pipe",
      timeout: 10 * 60_000,
    });
    // Point the venv at this extraction before anything runs it, then verify —
    // the manifest rule requires `home` to match the tree it is checking.
    const venvRule = manifest.files[RELOCATABLE_VENV_CONFIG];
    if (venvRule && "venvConfig" in venvRule) relocateVenvConfig(extractionRoot, venvRule.venvConfig);
    verifyExtractedTree(extractionRoot, manifest.files);
    const pythonPath = resolve(extractionRoot, manifest.pythonRelativePath);
    if (!within(extractionRoot, pythonPath) || !existsSync(pythonPath) || !statSync(pythonPath).isFile()) {
      throw new Error("Managed runtime Python executable is missing.");
    }
    accessSync(pythonPath, constants.X_OK);
    const probe = (options.probeRunner ?? probeRuntimePython)(pythonPath, extractionRoot);
    if (probe.pythonVersion !== manifest.versions.python) {
      throw new Error(`Managed runtime python version mismatch: expected ${manifest.versions.python}, received ${probe.pythonVersion}.`);
    }
    for (const name of managedRuntimeDistributions(expectedPlatform)) {
      if (probe.packages?.[name] !== manifest.versions[name]) {
        throw new Error(`Managed runtime ${name} version mismatch: expected ${manifest.versions[name]}, received ${probe.packages?.[name] ?? "missing"}.`);
      }
    }
    verified = true;
  } finally {
    removeAfterRuntimeUse(extractionRoot, verified);
  }

  return {
    bundlePath: canonicalBundle,
    manifestPath,
    archivePath,
    manifest,
    manifestSha256: sha256File(manifestPath),
    manifestHash: createHash("sha256").update(JSON.stringify(manifest)).digest("hex"),
    archiveSha256: manifest.archiveSha256,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const [command, bundlePath, ...extra] = process.argv.slice(2);
    if (command !== "verify" || !bundlePath || extra.length > 0) {
      throw new Error("Usage: node desktop/runtime/runtime-bundle.mjs verify <bundle-path>");
    }
    const result = verifyManagedRuntimeBundle(bundlePath);
    console.log(`[managed-runtime] verified: ${result.manifest.runtimeId}`);
    console.log(`[managed-runtime] archive: ${result.archiveSha256}`);
  } catch (error) {
    console.error(`[managed-runtime] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
