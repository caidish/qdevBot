import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
import type {
  DesktopInstalledPackageDriverAuthority,
  DesktopRuntimeFingerprint,
} from "./contract.js";
import { desktopRuntimeDistributions } from "./runtime-packages.js";
import { applyPrivateMode, isolatedExecutablePath, platformSystemEnvironment, renameReplaceSync } from "./platform-filesystem.js";
import { qdevbotHome } from "../qdevbot-home.js";

const DESKTOP_RUNTIME_DISTRIBUTIONS = desktopRuntimeDistributions();

export function runtimeMetadataProbeTimeoutMs(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? 30_000 : 10_000;
}

export function runtimeFingerprintProbeTimeoutMs(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? 120_000 : 30_000;
}

export type DesktopEnvironmentKind = "managed" | "conda" | "venv";

export interface DesktopRuntimeEnvironment {
  kind: DesktopEnvironmentKind;
  path: string;
  pythonPath: string;
  selected: boolean;
  status: "ready" | "missing" | "incompatible";
  versions: Record<string, string>;
  issues: string[];
}

interface EnvironmentSelectionFile {
  schemaVersion: 1;
  selected: { kind: DesktopEnvironmentKind; path: string };
}

interface RuntimeProbeResult {
  pythonVersion: string;
  packages: Record<string, string | null>;
}

interface RuntimeFingerprintProbeResult {
  python: DesktopRuntimeFingerprint["python"];
  packages: Record<string, string>;
  packageArtifacts: DesktopRuntimeFingerprint["packageArtifacts"];
  qcodesSchema: DesktopRuntimeFingerprint["qcodesSchema"];
  dependencies: DesktopRuntimeFingerprint["dependencies"];
}

interface NormalizedRuntimeDependency {
  inputIndex: number;
  requirement: string;
  distribution: string;
  installedVersion?: string;
  markerApplies: boolean;
  satisfied: boolean;
}

export interface DesktopRuntimeEnvironmentServiceOptions {
  configDirectory?: string;
  managedEnvironmentPath?: string;
  condaExecutable?: string;
  processEnvironment?: NodeJS.ProcessEnv;
  probeRunner?: (pythonPath: string) => RuntimeProbeResult;
  fingerprintRunner?: (pythonPath: string, dependencies: string[]) => RuntimeFingerprintProbeResult;
  dependencyNormalizer?: (pythonPath: string, dependencies: string[]) => NormalizedRuntimeDependency[];
  condaEnvironmentRunner?: () => string[];
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  applyPrivateMode(dirname(path), 0o700);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameReplaceSync(temporary, path);
  applyPrivateMode(path, 0o600);
}

/**
 * The interpreter a Windows venv actually runs, or null when that question does
 * not apply here.
 *
 * `<venv>\Scripts\python.exe` is not a copy of CPython on Windows. It is a
 * redirector that `CreateProcess`es the base interpreter, so whoever spawns it
 * never holds the process that runs Python: measured on the packaged runtime,
 * the redirector is 262,144 bytes against the real interpreter's 91,648, and
 * spawning it gives a parent-observed pid of 12256 against the child's own
 * getpid of 37228. Anything that has to identify the running interpreter — the
 * Jupyter runtime attestation does — must spawn the base one, which pyvenv.cfg
 * names in its `home` field. macOS has no redirector, which is why this never
 * came up there.
 *
 * Returns null for a non-Windows host, for an interpreter that is not inside a
 * venv's Scripts directory, and whenever the config or the interpreter it names
 * is absent. Callers then keep the path they already had.
 */
export function windowsVenvBaseInterpreter(
  pythonPath: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== "win32") return null;
  // Host path semantics, not win32 ones. Unlike pythonForEnvironment, which
  // only builds a string for a Windows target, this reads the filesystem — so
  // the separators have to be the ones the running host understands. The
  // platform argument selects the policy (is a redirector in play?), not the
  // path syntax. On Windows the two are the same; forcing win32 joins here made
  // the check fail on any other host, which is how CI caught it.
  if (basename(dirname(pythonPath)).toLowerCase() !== "scripts") return null;
  const config = join(dirname(dirname(pythonPath)), "pyvenv.cfg");
  if (!existsSync(config)) return null;
  const home = readFileSync(config, "utf8")
    .split(/\r?\n/)
    .map((line) => /^\s*home\s*=\s*(.+?)\s*$/.exec(line)?.[1])
    .find((value): value is string => Boolean(value));
  if (!home) return null;
  const base = join(home, basename(pythonPath));
  return existsSync(base) ? base : null;
}

export function pythonForEnvironment(
  path: string,
  kind: DesktopEnvironmentKind,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  if (targetPlatform !== "win32") return join(path, "bin", "python");
  if (kind === "managed") return win32.join(path, "venv", "Scripts", "python.exe");
  return kind === "conda" ? win32.join(path, "python.exe") : win32.join(path, "Scripts", "python.exe");
}

export function managedRuntimeReleasesDirectory(
  runtimeRoot: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  return join(runtimeRoot, targetPlatform === "win32" ? "r" : "releases");
}

/**
 * The interpreter to use when no caller supplies one.
 *
 * Production never reaches this. `adapter.ts` passes the selected path from
 * `DesktopRuntimeEnvironmentService` at both construction sites, so this is the
 * default a direct instantiation gets — and it used to be one developer's Conda
 * environment spelled in POSIX layout. That was wrong twice off macOS: a
 * Windows Conda environment keeps `python.exe` at its root, and the environment
 * need not exist at all, so callers failed on the spawn rather than on anything
 * they meant to exercise.
 *
 * The managed runtime comes first because it is the interpreter the product
 * installs and the one its pinned versions describe. The Conda environment
 * stays last so an existing developer setup keeps working. An explicitly set
 * `QDEVBOT_DESKTOP_PYTHON` still wins outright, existing or not, so a typo is
 * reported at the path that was asked for instead of being silently ignored.
 * Where nothing exists the managed path is returned, so a missing interpreter
 * is reported there rather than in someone else's home directory.
 */
export function defaultDesktopEnvironment(): { kind: DesktopEnvironmentKind; path: string } {
  const managed = join(qdevbotHome(), "runtime", "managed");
  if (existsSync(pythonForEnvironment(managed, "managed"))) return { kind: "managed", path: managed };
  const conda = join(homedir(), "anaconda3", "envs", "instrMCPdev");
  if (existsSync(pythonForEnvironment(conda, "conda"))) return { kind: "conda", path: conda };
  return { kind: "managed", path: managed };
}

export function defaultDesktopPython(): string {
  if (process.env.QDEVBOT_DESKTOP_PYTHON) return process.env.QDEVBOT_DESKTOP_PYTHON;
  const { kind, path } = defaultDesktopEnvironment();
  return pythonForEnvironment(path, kind);
}

function versionAtLeast(version: string | undefined, major: number, minor: number): boolean {
  if (!version) return false;
  const match = /^(\d+)\.(\d+)/.exec(version);
  return Boolean(match) && (Number(match![1]) > major || Number(match![1]) === major && Number(match![2]) >= minor);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

export type RuntimeFingerprintEvidence = Omit<DesktopRuntimeFingerprint, "createdAt"> & {
  createdAt?: DesktopRuntimeFingerprint["createdAt"];
};

function verifiedFingerprintIdentity(
  evidence: RuntimeFingerprintEvidence,
): Omit<DesktopRuntimeFingerprint, "fingerprintHash" | "createdAt"> | null {
  const { fingerprintHash, createdAt: _createdAt, ...identity } = evidence;
  if (
    !/^[a-f0-9]{64}$/.test(fingerprintHash) ||
    createHash("sha256").update(canonicalJson(identity)).digest("hex") !== fingerprintHash
  ) return null;
  return identity;
}

function managedRuntimeLocation(
  path: string,
  python: DesktopRuntimeFingerprint["python"],
): string | null {
  if (!isAbsolute(path)) return null;
  for (const [label, root] of [["environment", python.prefixRealPath], ["base", python.basePrefixRealPath]] as const) {
    if (!isAbsolute(root)) return null;
    const relation = relative(root, path);
    if (relation === "") return label;
    if (!relation.startsWith("..") && !isAbsolute(relation)) {
      return `${label}/${relation.split(sep).join("/")}`;
    }
  }
  return null;
}

function managedRelocationIdentity(
  identity: Omit<DesktopRuntimeFingerprint, "fingerprintHash" | "createdAt">,
): unknown | null {
  if (identity.environment.kind !== "managed") return null;
  const executableLocation = managedRuntimeLocation(identity.python.executableRealPath, identity.python);
  const sitePackagesLocations = identity.python.sitePackagesRealPaths.map(
    (path) => managedRuntimeLocation(path, identity.python),
  );
  const qcodesSchemaLocation = managedRuntimeLocation(identity.qcodesSchema.path, identity.python);
  if (!executableLocation || !qcodesSchemaLocation || sitePackagesLocations.some((path) => path === null)) return null;
  const {
    executableRealPath: _executableRealPath,
    prefixRealPath: _prefixRealPath,
    basePrefixRealPath: _basePrefixRealPath,
    environmentMarkerSha256: _environmentMarkerSha256,
    sitePackagesRealPaths: _sitePackagesRealPaths,
    ...python
  } = identity.python;
  const { path: _qcodesSchemaPath, ...qcodesSchema } = identity.qcodesSchema;
  return {
    ...identity,
    python: { ...python, executableLocation, sitePackagesLocations },
    qcodesSchema: { ...qcodesSchema, location: qcodesSchemaLocation },
  };
}

/**
 * Compare authenticated runtime evidence while treating QDevBot's verified,
 * relocatable managed-runtime release directory as a deployment detail.
 * Ordinary venv/Conda paths and every content-bearing hash remain exact.
 */
export function runtimeFingerprintEvidenceMatches(
  current: RuntimeFingerprintEvidence,
  expected: RuntimeFingerprintEvidence,
): boolean {
  const currentIdentity = verifiedFingerprintIdentity(current);
  const expectedIdentity = verifiedFingerprintIdentity(expected);
  if (!currentIdentity || !expectedIdentity) return false;
  if (canonicalJson(currentIdentity) === canonicalJson(expectedIdentity)) return true;
  const currentManaged = managedRelocationIdentity(currentIdentity);
  const expectedManaged = managedRelocationIdentity(expectedIdentity);
  return currentManaged !== null && expectedManaged !== null &&
    canonicalJson(currentManaged) === canonicalJson(expectedManaged);
}

/** Keep source-only Driver approval across QDevBot's own attested managed
 * Runtime updates. Installed-package Drivers use their own package-scoped
 * compatibility check; user-managed environments remain exactly bound. */
export function frozenSourceAuthorizationRuntimeIsCompatible(input: {
  authorizedRuntimeKind: "managed" | "conda" | "venv";
  authorizedRuntimeFingerprintHash: string;
  currentRuntimeFingerprintHash: string;
  selectedRuntimeKind: "managed" | "conda" | "venv";
  selectedRuntimeIsPackagedManaged: boolean;
  snapshotRuntimeFingerprintHash: string;
  sourceOnlyAuthorization: boolean;
}): boolean {
  if (input.snapshotRuntimeFingerprintHash !== input.authorizedRuntimeFingerprintHash) return false;
  if (input.currentRuntimeFingerprintHash === input.authorizedRuntimeFingerprintHash) return true;
  return input.authorizedRuntimeKind === "managed" &&
    input.selectedRuntimeKind === "managed" &&
    input.selectedRuntimeIsPackagedManaged &&
    input.sourceOnlyAuthorization;
}

/** Accept an installed Driver after a packaged managed Runtime update only
 * when that exact installed distribution is byte-identical. Changes elsewhere
 * in the host-attested Runtime do not invalidate an unrelated Driver. */
export function installedPackageAuthorityMatchesRuntime(input: {
  authority: DesktopInstalledPackageDriverAuthority;
  currentRuntime: RuntimeFingerprintEvidence;
  currentRuntimeIsPackagedManaged: boolean;
}): boolean {
  const { authority, currentRuntime } = input;
  const currentArtifact = currentRuntime.packageArtifacts[authority.distribution];
  const packageMatches = currentRuntime.packages[authority.distribution] === authority.version &&
    currentArtifact !== undefined &&
    canonicalJson(currentArtifact) === canonicalJson(authority.packageArtifact);
  if (!packageMatches) return false;
  if (currentRuntime.fingerprintHash === authority.runtimeFingerprintHash) return true;
  return currentRuntime.environment.kind === "managed" && input.currentRuntimeIsPackagedManaged;
}

function validateFingerprintDependencyInputs(values: string[]): string[] {
  if (!Array.isArray(values) || values.length > 64) throw new Error("Runtime fingerprint accepts at most 64 dependencies.");
  return values.map((value, index) => {
    if (
      typeof value !== "string" || !value.trim() || value.length > 500 ||
      /[\u0000-\u001f\u007f]/.test(value) || value.includes("@") || /:\/\//.test(value) || /[\[\]]/.test(value) ||
      /\bsk-[a-zA-Z0-9_-]{8,}\b|bearer\s+\S|(?:token|api[_-]?key|password|secret|credential)\s*[:=]\s*\S/i.test(value)
    ) throw new Error(`Runtime dependency ${index + 1} must be a package requirement without a URL or credential.`);
    return value.trim();
  });
}

function containsCredentialMaterial(value: string): boolean {
  return /\bsk-[a-zA-Z0-9_-]{8,}\b|bearer\s+\S|(?:token|api[_-]?key|password|secret|credential)\s*[:=]\s*\S|:\/\/[^/@\s]+:[^/@\s]+@/i.test(value);
}

function boundedWorkerText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value) && !containsCredentialMaterial(value);
}

const SAFE_FINGERPRINT_WORKER_FAILURES = new Set([
  "selected environment is not a verified Python prefix",
  "selected environment base prefix is invalid",
  "selected environment Python version is invalid",
  "duplicate distribution metadata in one package layer",
  "package file is outside the selected environment or symbolic",
  "package file is not a bounded regular file",
  "package file changed during attestation",
  "runtime site startup file is invalid",
  "QCoDeS Station schema is unavailable",
]);

function fingerprintWorkerFailure(error: unknown): string {
  const failure = error as { code?: unknown; status?: unknown; signal?: unknown; stderr?: unknown };
  if (failure.code === "ETIMEDOUT") return "the bounded worker timed out";
  if (typeof failure.signal === "string" && failure.signal) return "the bounded worker was terminated";
  const stderr = typeof failure.stderr === "string"
    ? failure.stderr
    : Buffer.isBuffer(failure.stderr) ? failure.stderr.toString("utf8") : "";
  const reported = stderr.match(/ValueError: ([^\r\n]+)\s*$/)?.[1];
  if (reported && SAFE_FINGERPRINT_WORKER_FAILURES.has(reported)) {
    return `the bounded worker rejected the environment (${reported})`;
  }
  if (/PackageNotFoundError:[^\r\n]*\bqcodes\b/i.test(stderr)) {
    return "the bounded worker could not attest the QCoDeS distribution";
  }
  return Number.isInteger(failure.status)
    ? `the bounded worker exited with status ${String(failure.status)}`
    : "the bounded worker could not be started";
}

function pathIsWithin(path: string, root: string): boolean {
  const relation = relative(root, path);
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

const MANAGED_RUNTIME_PYTHON_LAUNCHER =
  "#!/bin/sh\nRUNTIME_ROOT=$(CDPATH= cd -- \"$(dirname -- \"$0\")/..\" && pwd -P)\nexec \"$RUNTIME_ROOT/venv/bin/python\" \"$@\"\n";

export interface SelectedPythonLayout {
  declaredRootRealPath: string;
  prefixRealPath: string;
  invocationPath: string;
  executableRealPath: string;
  managedBasePrefixRealPath?: string;
  managedRelocatable: boolean;
}

function environmentForConfiguredPython(pythonPath: string): {
  kind: DesktopEnvironmentKind;
  path: string;
  pythonPath: string;
} {
  const requestedPython = resolve(pythonPath);
  const windowsManagedRoot = process.platform === "win32"
    ? resolve(dirname(dirname(dirname(requestedPython))))
    : null;
  if (
    windowsManagedRoot !== null
    && requestedPython === join(windowsManagedRoot, "venv", "Scripts", "python.exe")
    && isRealDirectory(join(windowsManagedRoot, "python"))
  ) return { kind: "managed", path: windowsManagedRoot, pythonPath: requestedPython };

  if (process.platform !== "win32") {
    const root = resolve(dirname(dirname(requestedPython)));
    const launcher = join(root, "bin", "python");
    if (
      requestedPython === launcher
      && existsSync(launcher)
      && lstatSync(launcher).isFile()
      && !lstatSync(launcher).isSymbolicLink()
      && readFileSync(launcher, "utf8") === MANAGED_RUNTIME_PYTHON_LAUNCHER
    ) return { kind: "managed", path: root, pythonPath: requestedPython };
  }

  const path = process.platform === "win32" && basename(dirname(requestedPython)).toLowerCase() !== "scripts"
    ? dirname(requestedPython)
    : resolve(dirname(dirname(requestedPython)));
  const kind: DesktopEnvironmentKind = existsSync(join(path, "pyvenv.cfg")) ? "venv" : "conda";
  return { kind, path, pythonPath: requestedPython };
}

/** Resolve the one packaged managed-runtime launcher layout without treating
 * arbitrary shell launchers or relocated virtualenvs as trusted prefixes. */
function isRealDirectory(path: string): boolean {
  if (!existsSync(path)) return false;
  const stats = lstatSync(path);
  return stats.isDirectory() && !stats.isSymbolicLink();
}

export function resolveSelectedPythonLayout(pythonPath: string): SelectedPythonLayout {
  const requestedPython = resolve(pythonPath);
  const windowsManagedRoot = process.platform === "win32"
    ? resolve(dirname(dirname(dirname(requestedPython))))
    : null;
  /* The layout alone cannot identify the managed runtime, because every Windows
   * venv keeps its interpreter at `venv\Scripts\python.exe` under some root.
   * The base interpreter directory beside it is what distinguishes one — the
   * same reason the POSIX branch below identifies itself by the launcher's
   * contents rather than by its path. Without this an ordinary venv is read as
   * a managed runtime, the guard below then fails on the missing base, and
   * `declaredRoot` is left one level above the prefix, so the environment
   * resolves as unavailable rather than as the venv it is. */
  const isWindowsManaged = windowsManagedRoot !== null && requestedPython === join(
    windowsManagedRoot,
    "venv",
    "Scripts",
    "python.exe",
  ) && isRealDirectory(join(windowsManagedRoot, "python"));
  const declaredRoot = isWindowsManaged
    ? windowsManagedRoot!
    : process.platform === "win32" && basename(dirname(requestedPython)).toLowerCase() !== "scripts"
      ? dirname(requestedPython)
      : resolve(dirname(dirname(requestedPython)));
  const declaredRootRealPath = realpathSync(declaredRoot);
  const venvPath = join(declaredRootRealPath, "venv");
  const basePath = join(declaredRootRealPath, "python");
  const managedPythonPath = process.platform === "win32"
    ? join(venvPath, "Scripts", "python.exe")
    : join(venvPath, "bin", "python");
  const launcherPath = join(declaredRootRealPath, "bin", "python");
  const isPosixManaged = process.platform !== "win32" && requestedPython === join(declaredRoot, "bin", "python") &&
    existsSync(launcherPath) && lstatSync(launcherPath).isFile() && !lstatSync(launcherPath).isSymbolicLink() &&
    readFileSync(launcherPath, "utf8") === MANAGED_RUNTIME_PYTHON_LAUNCHER;
  if (
    (isWindowsManaged || isPosixManaged) &&
    existsSync(venvPath) && lstatSync(venvPath).isDirectory() && !lstatSync(venvPath).isSymbolicLink() &&
    existsSync(basePath) && lstatSync(basePath).isDirectory() && !lstatSync(basePath).isSymbolicLink() &&
    existsSync(join(venvPath, "pyvenv.cfg")) && existsSync(managedPythonPath)
  ) {
    const prefixRealPath = realpathSync(venvPath);
    const managedBasePrefixRealPath = realpathSync(basePath);
    const executableRealPath = realpathSync(managedPythonPath);
    if (
      !pathIsWithin(prefixRealPath, declaredRootRealPath) ||
      !pathIsWithin(managedBasePrefixRealPath, declaredRootRealPath) ||
      !pathIsWithin(executableRealPath, process.platform === "win32" ? prefixRealPath : managedBasePrefixRealPath)
    ) throw new Error("Managed runtime Python layout escapes its verified release.");
    return {
      declaredRootRealPath,
      prefixRealPath,
      invocationPath: managedPythonPath,
      executableRealPath,
      managedBasePrefixRealPath,
      managedRelocatable: true,
    };
  }
  return {
    declaredRootRealPath,
    prefixRealPath: declaredRootRealPath,
    invocationPath: pythonPath,
    executableRealPath: realpathSync(pythonPath),
    managedRelocatable: false,
  };
}

function hashRegularFile(path: string, maxBytes: number): string {
  const stats = statSync(path);
  if (!stats.isFile() || stats.size > maxBytes) throw new Error("Runtime fingerprint file is invalid.");
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * The fingerprint's `machine` field. On Windows CPython's platform.machine()
 * asks WMI first, gives up after a short wait, and then reads
 * PROCESSOR_ARCHITEW6432 / PROCESSOR_ARCHITECTURE. Reading those first, in the
 * same order, gives the value WMI gives for this x64 runtime ("AMD64"), so
 * recorded fingerprint hashes do not change, and the field no longer depends
 * on WMI answering in time on a busy machine. Elsewhere platform.machine()
 * reads os.uname() and is unchanged.
 */
export const RUNTIME_MACHINE_PROBE: readonly string[] = [
  "def runtime_machine():",
  "    if sys.platform == 'win32':",
  "        machine = os.environ.get('PROCESSOR_ARCHITEW6432', '') or os.environ.get('PROCESSOR_ARCHITECTURE', '')",
  "        if machine: return machine",
  "    return platform.machine()",
];

export function isolatedPythonEnvironmentBootstrap(
  environmentArgumentIndex: number,
  allowManagedRelocatable = false,
): string[] {
  return [
    "import hashlib, importlib.metadata as metadata, pathlib, platform, re, sys, sysconfig",
    `environment_root = pathlib.Path(sys.argv[${environmentArgumentIndex}]).resolve()`,
    "runtime_prefix = pathlib.Path(sys.prefix).resolve()",
    "base_environment_root = pathlib.Path(sys.base_prefix).resolve()",
    "environment_marker_sha256 = None",
    "include_base_packages = False",
    "marker = environment_root / 'pyvenv.cfg'",
    "if marker.exists():",
    "    if not marker.is_file() or marker.is_symlink() or marker.stat().st_size > 64 * 1024: raise ValueError('selected environment is not a verified Python prefix')",
    "    marker_bytes = marker.read_bytes()",
    "    environment_marker_sha256 = hashlib.sha256(marker_bytes).hexdigest()",
    "    marker_values = {key.strip().lower(): value.strip() for key, value in (line.split('=', 1) for line in marker_bytes.decode('utf-8', errors='strict').splitlines() if '=' in line)}",
    "    marker_home = pathlib.Path(marker_values.get('home', '')).resolve()",
    `    managed_relocatable = ${allowManagedRelocatable ? "True" : "False"}`,
    "    normal_home = marker_home in (base_environment_root, base_environment_root / 'bin', base_environment_root / 'Scripts')",
    "    verified_relocatable = managed_relocatable and marker_values.get('relocatable', '').lower() == 'true' and environment_root.name == 'venv' and base_environment_root.name == 'python' and environment_root.parent == base_environment_root.parent",
    "    if not normal_home and not verified_relocatable: raise ValueError('selected environment base prefix is invalid')",
    "    marker_version = marker_values.get('version', marker_values.get('version_info', ''))",
    "    if marker_version != platform.python_version(): raise ValueError('selected environment Python version is invalid')",
    "    include_base_packages = marker_values.get('include-system-site-packages', '').lower() == 'true'",
    "elif runtime_prefix != environment_root:",
    "    raise ValueError('selected environment is not a verified Python prefix')",
    "def package_locations(root):",
    "    variables = {'base': str(root), 'platbase': str(root), 'installed_base': str(root), 'installed_platbase': str(root)}",
    "    values = [sysconfig.get_path(name, vars=variables) for name in ('purelib', 'platlib')]",
    "    python_directory = 'python' + str(sys.version_info.major) + '.' + str(sys.version_info.minor)",
    "    values.extend((str(root / 'lib' / python_directory / 'site-packages'), str(root / 'lib64' / python_directory / 'site-packages'), str(root / 'Lib' / 'site-packages')))",
    "    return sorted(set(str(pathlib.Path(value).resolve()) for value in values if value and pathlib.Path(value).is_dir()))",
    "package_paths = package_locations(environment_root) + (package_locations(base_environment_root) if include_base_packages else [])",
    "sys.path.extend(path for path in package_paths if path not in sys.path)",
    "def canonical_distribution_name(value): return re.sub(r'[-_.]+', '-', value).lower()",
    "distribution_layers = []",
    "for package_path in package_paths:",
    "    layer = {}",
    "    for distribution in metadata.distributions(path=[package_path]):",
    "        raw_name = distribution.metadata.get('Name')",
    "        if not raw_name: continue",
    "        canonical_name = canonical_distribution_name(raw_name)",
    "        layer.setdefault(canonical_name, []).append(distribution)",
    "    distribution_layers.append(layer)",
    "def get_distribution(name):",
    "    canonical_name = canonical_distribution_name(name)",
    "    for layer in distribution_layers:",
    "        candidates = layer.get(canonical_name, [])",
    "        if len(candidates) > 1: raise ValueError('duplicate distribution metadata in one package layer')",
    "        if len(candidates) == 1: return candidates[0]",
    "    raise metadata.PackageNotFoundError(name)",
  ];
}

function expectedSitePackagePaths(
  environmentRoot: string,
  baseRoot: string,
  includeBase: boolean,
  pythonVersion: string,
): string[] {
  const match = /^(\d+)\.(\d+)/.exec(pythonVersion);
  if (!match) throw new Error("Runtime fingerprint Python version is invalid.");
  const roots = includeBase && baseRoot !== environmentRoot ? [environmentRoot, baseRoot] : [environmentRoot];
  return roots.flatMap((root) => [...new Set([
    join(root, "lib", `python${match[1]}.${match[2]}`, "site-packages"),
    join(root, "lib64", `python${match[1]}.${match[2]}`, "site-packages"),
    join(root, "Lib", "site-packages"),
  ].flatMap((path) => existsSync(path) && statSync(path).isDirectory() ? [realpathSync(path)] : []))].sort());
}

function siteStartupFingerprint(paths: string[]): DesktopRuntimeFingerprint["python"]["siteStartup"] {
  const entries: Array<[string, number, string]> = [];
  let pthFileCount = 0;
  let executablePthFileCount = 0;
  for (const [pathIndex, root] of paths.entries()) {
    for (const name of readdirSync(root).sort()) {
      if (!name.endsWith(".pth") && !["sitecustomize.py", "sitecustomize.pyc"].includes(name)) continue;
      const path = join(root, name);
      const stats = lstatSync(path);
      if (!stats.isFile() || stats.isSymbolicLink() || stats.size > 1024 * 1024) {
        throw new Error("Runtime site startup file is invalid.");
      }
      const content = readFileSync(path);
      entries.push([`${pathIndex}/${name}`, content.length, createHash("sha256").update(content).digest("hex")]);
      if (name.endsWith(".pth")) {
        pthFileCount += 1;
        if (content.toString("utf8").split(/\r?\n/).some((line) => /^\s*(?:import\s|import\t)/.test(line))) {
          executablePthFileCount += 1;
        }
      }
    }
  }
  return {
    policy: "hashed-not-executed-v1",
    targetsAttested: false,
    sha256: createHash("sha256").update(canonicalJson(entries)).digest("hex"),
    pthFileCount,
    executablePthFileCount,
  };
}

/** Discovers, probes, and persists Desktop Python selection without importing user drivers. */
export class DesktopRuntimeEnvironmentService {
  readonly selectionPath: string;
  readonly managedEnvironmentPath: string;
  private readonly processEnvironment: NodeJS.ProcessEnv;
  private readonly probeRunner: (pythonPath: string) => RuntimeProbeResult;
  private readonly fingerprintRunner: (pythonPath: string, dependencies: string[]) => RuntimeFingerprintProbeResult;
  private readonly dependencyNormalizer: (pythonPath: string, dependencies: string[]) => NormalizedRuntimeDependency[];
  private readonly condaEnvironmentRunner: () => string[];
  private readonly configuredEnvironment?: { kind: DesktopEnvironmentKind; path: string; pythonPath: string };
  private readonly verificationFingerprintCache = new Map<string, {
    fingerprintHash: string;
    expiresAt: number;
  }>();

  constructor(options: DesktopRuntimeEnvironmentServiceOptions = {}) {
    const configDirectory = options.configDirectory ?? join(qdevbotHome(), "config");
    this.selectionPath = join(configDirectory, "desktop-runtime.json");
    this.managedEnvironmentPath = resolve(
      options.managedEnvironmentPath ?? join(qdevbotHome(), "runtime", "managed"),
    );
    this.processEnvironment = options.processEnvironment ?? process.env;
    this.configuredEnvironment = this.processEnvironment.QDEVBOT_DESKTOP_PYTHON
      ? environmentForConfiguredPython(this.processEnvironment.QDEVBOT_DESKTOP_PYTHON)
      : undefined;
    this.probeRunner = options.probeRunner ?? ((pythonPath) => this.runProbe(pythonPath));
    this.fingerprintRunner = options.fingerprintRunner ?? ((pythonPath, dependencies) => this.runFingerprintProbe(pythonPath, dependencies));
    this.dependencyNormalizer = options.dependencyNormalizer ?? ((pythonPath, dependencies) => this.normalizeDependencies(pythonPath, dependencies));
    this.condaEnvironmentRunner = options.condaEnvironmentRunner ?? (() => this.discoverCondaEnvironments(
      options.condaExecutable ?? this.processEnvironment.CONDA_EXE ?? "conda",
    ));
  }

  private runIsolatedPython(
    pythonPath: string,
    args: string[],
    options: { timeout: number; maxBuffer: number },
  ): string {
    const temporaryHome = mkdtempSync(join(tmpdir(), "qdevbot-runtime-probe-"));
    applyPrivateMode(temporaryHome, 0o700);
    try {
      return execFileSync(pythonPath, args, {
        windowsHide: true,
        encoding: "utf8",
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
        stdio: ["ignore", "pipe", "pipe"],
        cwd: temporaryHome,
        env: {
          ...platformSystemEnvironment(temporaryHome),
          HOME: temporaryHome,
          PATH: isolatedExecutablePath(pythonPath),
          PYTHONNOUSERSITE: "1",
        },
      });
    } finally {
      rmSync(temporaryHome, { recursive: true, force: true });
    }
  }

  list(): DesktopRuntimeEnvironment[] {
    const selected = this.readSelection();
    const configured = selected ? undefined : this.configuredEnvironment;
    const candidates = new Map<string, DesktopEnvironmentKind>();
    candidates.set(this.managedEnvironmentPath, "managed");
    if (selected) candidates.set(resolve(selected.path), selected.kind);
    if (configured) candidates.set(configured.path, configured.kind);
    if (this.processEnvironment.CONDA_PREFIX) candidates.set(resolve(this.processEnvironment.CONDA_PREFIX), "conda");
    if (this.processEnvironment.VIRTUAL_ENV) candidates.set(resolve(this.processEnvironment.VIRTUAL_ENV), "venv");
    for (const path of this.condaEnvironmentRunner()) candidates.set(resolve(path), "conda");
    return [...candidates.entries()]
      .map(([path, kind]) => {
        const configuredCandidate = configured?.path === path && configured.kind === kind;
        return this.probeEnvironment(
          kind,
          path,
          selected?.path === path || configuredCandidate,
          configuredCandidate ? configured.pythonPath : undefined,
        );
      })
      .sort((left, right) => Number(right.selected) - Number(left.selected)
        || Number(right.status === "ready") - Number(left.status === "ready")
        || left.path.localeCompare(right.path));
  }

  probe(kind: DesktopEnvironmentKind, environmentPath: string, selected = false): DesktopRuntimeEnvironment {
    return this.probeEnvironment(kind, environmentPath, selected);
  }

  private probeEnvironment(
    kind: DesktopEnvironmentKind,
    environmentPath: string,
    selected = false,
    configuredPythonPath?: string,
  ): DesktopRuntimeEnvironment {
    if (!isAbsolute(environmentPath)) throw new Error("Runtime environment path must be absolute.");
    const path = resolve(environmentPath);
    const pythonPath = configuredPythonPath ?? pythonForEnvironment(path, kind);
    if (!existsSync(pythonPath) || !statSync(pythonPath).isFile()) {
      return { kind, path, pythonPath, selected, status: "missing", versions: {}, issues: ["Python executable is missing."] };
    }
    try {
      const result = this.probeRunner(pythonPath);
      const versions: Record<string, string> = { python: result.pythonVersion };
      const issues: string[] = [];
      for (const packageName of DESKTOP_RUNTIME_DISTRIBUTIONS) {
        const version = result.packages[packageName];
        if (version) versions[packageName] = version;
        else issues.push(`${packageName} is not installed.`);
      }
      if (!versionAtLeast(result.pythonVersion, 3, 11)) issues.push("Python 3.11 or newer is required.");
      if (result.packages.jupyterlab && !versionAtLeast(result.packages.jupyterlab, 4, 2)) {
        issues.push("JupyterLab 4.2 or newer is required.");
      }
      return {
        kind,
        path,
        pythonPath,
        selected,
        status: issues.length === 0 ? "ready" : "incompatible",
        versions,
        issues,
      };
    } catch (error) {
      return {
        kind,
        path,
        pythonPath,
        selected,
        status: "incompatible",
        versions: {},
        issues: ["Runtime probe failed in the selected environment."],
      };
    }
  }

  select(kind: DesktopEnvironmentKind, environmentPath: string): DesktopRuntimeEnvironment {
    const result = this.probe(kind, environmentPath, true);
    if (result.status !== "ready") {
      throw new Error(`Runtime environment is not ready: ${result.issues.join(" ")}`);
    }
    writeJsonAtomic(this.selectionPath, {
      schemaVersion: 1,
      selected: { kind, path: result.path },
    } satisfies EnvironmentSelectionFile);
    this.invalidateFingerprintVerificationCache();
    return result;
  }

  getSelected(): DesktopRuntimeEnvironment {
    const selection = this.readSelection();
    if (selection) return this.probe(selection.kind, selection.path, true);
    if (this.configuredEnvironment) {
      return this.probeEnvironment(
        this.configuredEnvironment.kind,
        this.configuredEnvironment.path,
        true,
        this.configuredEnvironment.pythonPath,
      );
    }
    return this.probe("managed", this.managedEnvironmentPath, true);
  }

  getSelectedPythonPath(): string {
    const selected = this.getSelected();
    if (selected.status !== "ready") {
      throw new Error(`No compatible Desktop Python runtime is selected: ${selected.issues.join(" ")}`);
    }
    return selected.pythonPath;
  }

  isPackagedManagedRuntime(fingerprint: RuntimeFingerprintEvidence): boolean {
    try {
      if (
        fingerprint.environment.kind !== "managed" ||
        resolve(fingerprint.environment.path) !== this.managedEnvironmentPath ||
        resolve(fingerprint.environment.pythonPath) !== pythonForEnvironment(this.managedEnvironmentPath, "managed")
      ) return false;
      const layout = resolveSelectedPythonLayout(fingerprint.environment.pythonPath);
      return layout.managedRelocatable &&
        layout.declaredRootRealPath === realpathSync(this.managedEnvironmentPath) &&
        fingerprint.python.executableRealPath === layout.executableRealPath &&
        fingerprint.python.prefixRealPath === layout.prefixRealPath &&
        fingerprint.python.basePrefixRealPath === layout.managedBasePrefixRealPath;
    } catch {
      return false;
    }
  }

  fingerprint(dependencies: string[] = []): DesktopRuntimeFingerprint {
    const environment = this.getSelected();
    if (environment.status !== "ready") {
      throw new Error(`No compatible Desktop Python runtime is selected: ${environment.issues.join(" ")}`);
    }
    return this.fingerprintEnvironment(environment, environment, dependencies);
  }

  fingerprintRetainedManagedRelease(
    releasePath: string,
    dependencies: string[],
    recordedEnvironment: DesktopRuntimeFingerprint["environment"],
  ): DesktopRuntimeFingerprint {
    try {
      const releasesPath = realpathSync(managedRuntimeReleasesDirectory(dirname(this.managedEnvironmentPath)));
      const canonicalReleasePath = realpathSync(releasePath);
      const relation = relative(releasesPath, canonicalReleasePath);
      if (
        !relation || relation === ".." || relation.startsWith(`..${sep}`) || relation.includes(sep)
        || lstatSync(canonicalReleasePath).isSymbolicLink()
        || !lstatSync(canonicalReleasePath).isDirectory()
        || recordedEnvironment.kind !== "managed"
        || resolve(recordedEnvironment.path) !== this.managedEnvironmentPath
        || resolve(recordedEnvironment.pythonPath) !== pythonForEnvironment(this.managedEnvironmentPath, "managed")
      ) throw new Error("invalid retained release");
      const environment = this.probe("managed", canonicalReleasePath, false);
      if (environment.status !== "ready") throw new Error("retained release is not compatible");
      return this.fingerprintEnvironment(environment, recordedEnvironment, dependencies);
    } catch (error) {
      if (error instanceof Error && /Runtime (?:dependency|fingerprint)|package|Python identity|QCoDeS/.test(error.message)) throw error;
      throw new Error("The retained managed release is missing, invalid, or incompatible.");
    }
  }

  fingerprintRecordedEnvironment(
    recordedEnvironment: DesktopRuntimeFingerprint["environment"],
    dependencies: string[],
  ): DesktopRuntimeFingerprint {
    try {
      if (
        recordedEnvironment.kind === "managed"
        || !isAbsolute(recordedEnvironment.path)
        || resolve(recordedEnvironment.pythonPath) !== pythonForEnvironment(recordedEnvironment.path, recordedEnvironment.kind)
      ) throw new Error("invalid recorded environment");
      const environment = this.probe(recordedEnvironment.kind, recordedEnvironment.path, false);
      if (environment.status !== "ready" || environment.pythonPath !== resolve(recordedEnvironment.pythonPath)) {
        throw new Error("recorded environment is not compatible");
      }
      return this.fingerprintEnvironment(environment, recordedEnvironment, dependencies);
    } catch (error) {
      if (error instanceof Error && /Runtime (?:dependency|fingerprint)|package|Python identity|QCoDeS/.test(error.message)) throw error;
      throw new Error("The recorded Python environment is missing, invalid, or incompatible.");
    }
  }

  private fingerprintEnvironment(
    environment: DesktopRuntimeEnvironment,
    identityEnvironment: Pick<DesktopRuntimeEnvironment, "kind" | "path" | "pythonPath">,
    dependencies: string[],
  ): DesktopRuntimeFingerprint {
    const dependencyInputs = validateFingerprintDependencyInputs(dependencies);
    let dependencyExpectations: NormalizedRuntimeDependency[];
    try {
      dependencyExpectations = dependencyInputs.length === 0
        ? []
        : this.dependencyNormalizer(environment.pythonPath, dependencyInputs);
    } catch {
      throw new Error("Runtime dependency normalization failed in the selected environment.");
    }
    if (
      !Array.isArray(dependencyExpectations) || dependencyExpectations.length !== dependencyInputs.length ||
      dependencyExpectations.some((value) => (
        !value || typeof value !== "object" || !Number.isInteger(value.inputIndex) ||
        value.inputIndex < 0 || value.inputIndex >= dependencyInputs.length ||
        !boundedWorkerText(value.requirement, 500) ||
        !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(value.distribution) ||
        value.distribution !== dependencyInputs[value.inputIndex]?.match(/^[A-Za-z0-9][A-Za-z0-9._-]*/)?.[0]
          ?.toLowerCase().replace(/[-_.]+/g, "-") ||
        typeof value.markerApplies !== "boolean" || typeof value.satisfied !== "boolean" ||
        (value.installedVersion !== undefined && !boundedWorkerText(value.installedVersion, 256)) ||
        (value.markerApplies && value.installedVersion === undefined && value.satisfied) ||
        (!value.markerApplies && !value.satisfied)
      )) || new Set(dependencyExpectations.map((value) => value.inputIndex)).size !== dependencyInputs.length
    ) throw new Error("Runtime dependency normalizer returned an invalid result.");
    const uniqueExpectations = new Map<string, NormalizedRuntimeDependency>();
    for (const expectation of dependencyExpectations) {
      const previous = uniqueExpectations.get(expectation.requirement);
      if (previous && (
        previous.distribution !== expectation.distribution ||
        previous.installedVersion !== expectation.installedVersion ||
        previous.markerApplies !== expectation.markerApplies || previous.satisfied !== expectation.satisfied
      )) throw new Error("Runtime dependency normalizer returned inconsistent duplicate requirements.");
      uniqueExpectations.set(expectation.requirement, expectation);
    }
    const normalizedExpectations = [...uniqueExpectations.values()]
      .sort((left, right) => left.requirement < right.requirement ? -1 : left.requirement > right.requirement ? 1 : 0);
    const normalizedDependencies = normalizedExpectations.map((value) => value.requirement);
    let rawResult: RuntimeFingerprintProbeResult;
    try {
      rawResult = this.fingerprintRunner(environment.pythonPath, normalizedDependencies);
    } catch (error) {
      throw new Error(`Runtime fingerprint probe failed in the selected environment: ${fingerprintWorkerFailure(error)}.`);
    }
    const result = this.normalizeFingerprintProbe(rawResult, normalizedExpectations, environment);
    const identity = {
      schemaVersion: "qdevbot.runtime-fingerprint/1" as const,
      environment: {
        kind: identityEnvironment.kind,
        path: identityEnvironment.path,
        pythonPath: identityEnvironment.pythonPath,
      },
      python: result.python,
      packages: Object.fromEntries(Object.entries(result.packages).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)),
      packageArtifacts: Object.fromEntries(Object.entries(result.packageArtifacts).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)),
      qcodesSchema: result.qcodesSchema,
      dependencies: [...result.dependencies].sort((left, right) => left.requirement < right.requirement ? -1 : left.requirement > right.requirement ? 1 : 0),
    };
    return {
      ...identity,
      fingerprintHash: createHash("sha256").update(canonicalJson(identity)).digest("hex"),
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Runtime verification is intentionally short-lived, but one Station list
   * may verify many immutable revisions against the same Python environment.
   * Reuse that expensive full-package attestation only within one UI refresh
   * window so listing Stations cannot block the supervisor once per revision.
   */
  verifyFingerprint(dependencies: string[], expectedFingerprintHash: string): boolean {
    const dependencyInputs = validateFingerprintDependencyInputs(dependencies);
    const key = JSON.stringify(dependencyInputs);
    const now = Date.now();
    const cached = this.verificationFingerprintCache.get(key);
    if (cached && cached.expiresAt > now) return cached.fingerprintHash === expectedFingerprintHash;
    const fingerprintHash = this.fingerprint(dependencyInputs).fingerprintHash;
    this.verificationFingerprintCache.set(key, { fingerprintHash, expiresAt: Date.now() + 5_000 });
    return fingerprintHash === expectedFingerprintHash;
  }

  invalidateFingerprintVerificationCache(): void {
    this.verificationFingerprintCache.clear();
  }

  private readSelection(): EnvironmentSelectionFile["selected"] | null {
    if (!existsSync(this.selectionPath)) return null;
    const parsed = JSON.parse(readFileSync(this.selectionPath, "utf8")) as Partial<EnvironmentSelectionFile>;
    if (
      parsed.schemaVersion !== 1
      || !parsed.selected
      || !["managed", "conda", "venv"].includes(parsed.selected.kind)
      || typeof parsed.selected.path !== "string"
      || !isAbsolute(parsed.selected.path)
    ) {
      throw new Error("Desktop runtime selection is invalid.");
    }
    return { kind: parsed.selected.kind, path: resolve(parsed.selected.path) };
  }

  private runProbe(pythonPath: string): RuntimeProbeResult {
    const layout = resolveSelectedPythonLayout(pythonPath);
    const script = [
      "import json, platform",
      ...isolatedPythonEnvironmentBootstrap(1, layout.managedRelocatable),
      `names = ${JSON.stringify([...DESKTOP_RUNTIME_DISTRIBUTIONS])}`,
      "packages = {}",
      "for name in names:",
      "    try: packages[name] = get_distribution(name).version",
      "    except metadata.PackageNotFoundError: packages[name] = None",
      "print(json.dumps({'pythonVersion': platform.python_version(), 'packages': packages}))",
    ].join("\n");
    const output = this.runIsolatedPython(layout.invocationPath, ["-I", "-S", "-B", "-c", script, layout.prefixRealPath], {
      timeout: runtimeMetadataProbeTimeoutMs(),
      maxBuffer: 128 * 1024,
    });
    return JSON.parse(output.trim()) as RuntimeProbeResult;
  }

  private runFingerprintProbe(pythonPath: string, dependencies: string[]): RuntimeFingerprintProbeResult {
    const layout = resolveSelectedPythonLayout(pythonPath);
    const script = [
      "import base64, binascii, csv, hashlib, io, json, os, platform, stat, urllib.parse, urllib.request",
      ...isolatedPythonEnvironmentBootstrap(1, layout.managedRelocatable),
      "from packaging.requirements import Requirement",
      "MAX_FILE_BYTES = 128 * 1024 * 1024",
      "MAX_PACKAGE_BYTES = 512 * 1024 * 1024",
      "MAX_PACKAGE_FILES = 100000",
      "allowed_roots = tuple(dict.fromkeys((environment_root, base_environment_root)))",
      "selected_executable = pathlib.Path(os.path.realpath(sys.executable)).resolve()",
      "def within(path, root):",
      "    try: path.relative_to(root); return True",
      "    except ValueError: return False",
      "def within_allowed(path): return any(within(path, root) for root in allowed_roots)",
      "def digest(path, limit=MAX_FILE_BYTES):",
      "    path = pathlib.Path(path)",
      "    resolved = path.resolve(strict=True)",
      "    if (not within_allowed(resolved) and resolved != selected_executable) or path.is_symlink(): raise ValueError('package file is outside the selected environment or symbolic')",
      "    before = resolved.stat()",
      "    if not stat.S_ISREG(before.st_mode) or before.st_size > limit: raise ValueError('package file is not a bounded regular file')",
      "    value = hashlib.sha256()",
      "    with open(resolved, 'rb') as source:",
      "        for chunk in iter(lambda: source.read(1024 * 1024), b''): value.update(chunk)",
      "    after = resolved.stat()",
      "    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns): raise ValueError('package file changed during attestation')",
      "    return value.hexdigest(), before.st_size, resolved",
      "site_entries, pth_file_count, executable_pth_file_count = [], 0, 0",
      "for path_index, package_path in enumerate(package_paths):",
      "    for startup_path in sorted(pathlib.Path(package_path).iterdir()):",
      "        if startup_path.name not in ('sitecustomize.py', 'sitecustomize.pyc') and not startup_path.name.endswith('.pth'): continue",
      "        try: startup_hash, startup_size, startup_resolved = digest(startup_path, 1024 * 1024)",
      "        except (OSError, ValueError): raise ValueError('runtime site startup file is invalid')",
      "        site_entries.append([str(path_index) + '/' + startup_path.name, startup_size, startup_hash])",
      "        if startup_path.name.endswith('.pth'):",
      "            pth_file_count += 1",
      "            startup_text = startup_resolved.read_text('utf-8', errors='strict')",
      "            if any(line.lstrip().startswith(('import ', 'import\\t')) for line in startup_text.splitlines()): executable_pth_file_count += 1",
      "site_startup_sha256 = hashlib.sha256(json.dumps(site_entries, separators=(',', ':'), ensure_ascii=False).encode('utf-8')).hexdigest()",
      "raw_requirements = json.loads(sys.argv[2])",
      "requirements = [Requirement(value) for value in raw_requirements]",
      `core = ${JSON.stringify([...DESKTOP_RUNTIME_DISTRIBUTIONS])}`,
      "names = sorted(set(core + [requirement.name for requirement in requirements]), key=str.lower)",
      "packages = {}",
      "package_artifacts = {}",
      "def distribution_file(distribution, filename):",
      "    matches = [item for item in (distribution.files or []) if item.name == filename and item.parent.name.endswith('.dist-info')]",
      "    if len(matches) != 1: return None, None",
      "    return matches[0], digest(distribution.locate_file(matches[0]))[0]",
      "def installed_files(distribution):",
      "    record_entry, record_hash = distribution_file(distribution, 'RECORD')",
      "    if record_entry is None or record_hash is None: return None",
      "    record_path = distribution.locate_file(record_entry)",
      "    record_digest, record_size, record_resolved = digest(record_path)",
      "    if record_size > 16 * 1024 * 1024: return None",
      "    record_bytes = record_resolved.read_bytes()",
      "    if len(record_bytes) != record_size or hashlib.sha256(record_bytes).hexdigest() != record_digest: return None",
      "    try: rows = list(csv.reader(io.StringIO(record_bytes.decode('utf-8', errors='strict'))))",
      "    except (UnicodeDecodeError, csv.Error): return None",
      "    base = pathlib.Path(distribution.locate_file('')).resolve()",
      "    if not within_allowed(base): return None",
      "    inventory, record_names, scan_roots, total = {}, set(), set(), 0",
      "    for row in rows:",
      "        if len(row) != 3 or not row[0] or '\\x00' in row[0]: return None",
      "        pure = pathlib.PurePosixPath(row[0])",
      "        if pure.is_absolute(): return None",
      "        normalized = pure.as_posix()",
      "        if normalized in record_names: return None",
      "        record_names.add(normalized)",
      "        try: actual_hex, size, resolved = digest(base.joinpath(*pure.parts))",
      "        except (OSError, ValueError): return None",
      "        total += size",
      "        if total > MAX_PACKAGE_BYTES: return None",
      "        if row[2] and (not row[2].isdigit() or int(row[2]) != size): return None",
      "        if row[1]:",
      "            try:",
      "                algorithm, encoded = row[1].split('=', 1)",
      "                expected = base64.b64decode(encoded + '=' * (-len(encoded) % 4), altchars=b'-_', validate=True)",
      "            except (ValueError, binascii.Error): return None",
      "            if algorithm != 'sha256' or len(expected) != 32 or bytes.fromhex(actual_hex) != expected: return None",
      "        containing = next(((index, root) for index, root in enumerate(allowed_roots) if within(resolved, root)), None)",
      "        if containing is None: return None",
      "        containing_index, containing_root = containing",
      "        key = ('environment/' if containing_index == 0 else 'base/') + resolved.relative_to(containing_root).as_posix()",
      "        inventory[key] = [size, actual_hex]",
      "        if len(inventory) > MAX_PACKAGE_FILES: return None",
      "        if within(resolved, base):",
      "            relative = resolved.relative_to(base)",
      "            if relative.parts: scan_roots.add(relative.parts[0])",
      "    for root_name in sorted(scan_roots):",
      "        root = base / root_name",
      "        if root.is_symlink(): return None",
      "        candidates = [root] if root.is_file() else sorted(root.rglob('*')) if root.is_dir() else []",
      "        for candidate in candidates:",
      "            if candidate.is_symlink(): return None",
      "            if candidate.is_dir(): continue",
      "            relative_candidate = candidate.relative_to(base)",
      "            if '__pycache__' in relative_candidate.parts or candidate.suffix in ('.pyc', '.pyo'): continue",
      "            try: actual_hex, size, resolved = digest(candidate)",
      "            except (OSError, ValueError): return None",
      "            containing = next(((index, allowed) for index, allowed in enumerate(allowed_roots) if within(resolved, allowed)), None)",
      "            if containing is None: return None",
      "            containing_index, containing_root = containing",
      "            key = ('environment/' if containing_index == 0 else 'base/') + resolved.relative_to(containing_root).as_posix()",
      "            if key not in inventory:",
      "                total += size",
      "                if total > MAX_PACKAGE_BYTES: return None",
      "                inventory[key] = [size, actual_hex]",
      "            if len(inventory) > MAX_PACKAGE_FILES: return None",
      "    if not inventory: return None",
      "    entries = [[path, values[0], values[1]] for path, values in sorted(inventory.items())]",
      "    return hashlib.sha256(json.dumps(entries, separators=(',', ':'), ensure_ascii=True).encode('utf-8')).hexdigest()",
      "def editable_source(distribution):",
      "    direct_text = distribution.read_text('direct_url.json')",
      "    metadata_path = pathlib.Path(getattr(distribution, '_path', environment_root)).resolve()",
      "    legacy_root = metadata_path.parent if not within_allowed(metadata_path) else None",
      "    if direct_text is None and legacy_root is None: return False, None",
      "    if direct_text is not None:",
      "        try: direct = json.loads(direct_text)",
      "        except json.JSONDecodeError: return True, None",
      "        editable = bool(direct.get('dir_info', {}).get('editable'))",
      "        if not editable: return False, None",
      "        parsed = urllib.parse.urlparse(direct.get('url', ''))",
      "        if parsed.scheme != 'file' or parsed.netloc not in ('', 'localhost'): return True, None",
      "        root = pathlib.Path(urllib.request.url2pathname(parsed.path)).resolve()",
      "    else: root = legacy_root",
      "    if root is None or not root.is_dir(): return True, None",
      "    top_levels = [line.strip() for line in (distribution.read_text('top_level.txt') or '').splitlines() if line.strip()]",
      "    entries, total = [], 0",
      "    for top_level in sorted(top_levels):",
      "        if not top_level.replace('_', '').isalnum(): return True, None",
      "        candidates = [candidate for candidate in (root / top_level, root / 'src' / top_level) if candidate.exists()]",
      "        if len(candidates) != 1: return True, None",
      "        candidate = candidates[0]",
      "        files = [candidate] if candidate.is_file() else sorted(candidate.rglob('*')) if candidate.is_dir() else []",
      "        for path in files:",
      "            relative_path = path.relative_to(root)",
      "            if any(part in ('.git', '.venv', '.pytest_cache', '.ruff_cache', '.yarn', 'node_modules') for part in relative_path.parts): continue",
      "            if path.is_symlink(): return True, None",
      "            if path.is_dir(): continue",
      "            if not path.is_file(): return True, None",
      "            size = path.stat().st_size",
      "            total += size",
      "            if size > MAX_FILE_BYTES or total > 100 * 1024 * 1024 or len(entries) >= MAX_PACKAGE_FILES: return True, None",
      "            before = path.stat()",
      "            value = hashlib.sha256()",
      "            with open(path, 'rb') as source:",
      "                for chunk in iter(lambda: source.read(1024 * 1024), b''): value.update(chunk)",
      "            after = path.stat()",
      "            if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns): return True, None",
      "            entries.append([path.relative_to(root).as_posix(), size, value.hexdigest()])",
      "    if not entries: return True, None",
      "    return True, hashlib.sha256(json.dumps(entries, separators=(',', ':'), ensure_ascii=True).encode('utf-8')).hexdigest()",
      "for name in names:",
      "    try:",
      "        distribution = get_distribution(name)",
      "        packages[name] = distribution.version",
      "        _, metadata_hash = distribution_file(distribution, 'METADATA')",
      "        _, record_hash = distribution_file(distribution, 'RECORD')",
      "        files_hash = installed_files(distribution)",
      "        editable, editable_hash = editable_source(distribution)",
      "        artifact = {'version': distribution.version, 'metadataSha256': metadata_hash, 'recordSha256': record_hash, 'installedFilesSha256': files_hash, 'recordVerified': files_hash is not None, 'editable': editable}",
      "        if editable: artifact['editableSourcePolicy'] = 'runtime-tree-v1'",
      "        if editable_hash is not None: artifact['editableSourceSha256'] = editable_hash",
      "        package_artifacts[name] = artifact",
      "    except metadata.PackageNotFoundError: pass",
      "dependencies = []",
      "for raw, requirement in zip(raw_requirements, requirements):",
      "    applies = requirement.marker is None or requirement.marker.evaluate()",
      "    installed = packages.get(requirement.name)",
      "    satisfied = (not applies) or (installed is not None and (not requirement.specifier or requirement.specifier.contains(installed, prereleases=True)))",
      "    dependency = {'requirement': raw, 'distribution': requirement.name, 'markerApplies': applies, 'satisfied': bool(satisfied)}",
      "    if installed is not None: dependency['installedVersion'] = installed",
      "    if installed is not None and requirement.name in package_artifacts and package_artifacts[requirement.name].get('recordSha256') is not None: dependency['distributionRecordSha256'] = package_artifacts[requirement.name]['recordSha256']",
      "    dependencies.append(dependency)",
      "qcodes_distribution = get_distribution('qcodes')",
      "schema_matches = [item for item in (qcodes_distribution.files or []) if item.as_posix().endswith('qcodes/dist/schemas/station-template.schema.json')]",
      "if len(schema_matches) != 1: raise ValueError('QCoDeS Station schema is unavailable')",
      "schema_path = pathlib.Path(qcodes_distribution.locate_file(schema_matches[0])).resolve()",
      "schema_hash, _, _ = digest(schema_path)",
      "executable = os.path.realpath(sys.executable)",
      "executable_hash, _, _ = digest(executable)",
      ...RUNTIME_MACHINE_PROBE,
      "print(json.dumps({",
      "    'python': {'executableRealPath': executable, 'executableSha256': executable_hash, 'prefixRealPath': str(environment_root), 'basePrefixRealPath': str(base_environment_root), **({'environmentMarkerSha256': environment_marker_sha256} if environment_marker_sha256 is not None else {}), 'basePackagesIncluded': include_base_packages, 'sitePackagesRealPaths': package_paths, 'siteStartup': {'policy': 'hashed-not-executed-v1', 'targetsAttested': False, 'sha256': site_startup_sha256, 'pthFileCount': pth_file_count, 'executablePthFileCount': executable_pth_file_count}, 'version': platform.python_version(), 'implementation': platform.python_implementation(), 'platform': platform.system(), 'machine': runtime_machine()},",
      "    'packages': packages,",
      "    'packageArtifacts': package_artifacts,",
      "    'qcodesSchema': {'path': str(schema_path), 'sha256': schema_hash},",
      "    'dependencies': dependencies,",
      "}, sort_keys=True))",
    ].join("\n");
    const output = this.runIsolatedPython(layout.invocationPath, ["-I", "-S", "-B", "-c", script, layout.prefixRealPath, JSON.stringify(dependencies)], {
      // Windows package attestation hashes the complete immutable runtime tree;
      // keep it bounded while allowing for slower antivirus-filtered disks.
      timeout: runtimeFingerprintProbeTimeoutMs(),
      maxBuffer: 1024 * 1024,
    });
    return JSON.parse(output.trim()) as RuntimeFingerprintProbeResult;
  }

  private normalizeDependencies(pythonPath: string, dependencies: string[]): NormalizedRuntimeDependency[] {
    const layout = resolveSelectedPythonLayout(pythonPath);
    const script = [
      "import json",
      ...isolatedPythonEnvironmentBootstrap(1, layout.managedRelocatable),
      "from packaging.requirements import Requirement",
      "from packaging.utils import canonicalize_name",
      "normalized = []",
      "for input_index, raw in enumerate(json.loads(sys.argv[2])):",
      "    requirement = Requirement(raw)",
      "    if requirement.extras: raise ValueError('dependency extras are not supported')",
      "    name = canonicalize_name(requirement.name)",
      "    specifier = str(requirement.specifier)",
      "    marker = ('; ' + str(requirement.marker)) if requirement.marker is not None else ''",
      "    canonical = name + specifier + marker",
      "    applies = requirement.marker is None or requirement.marker.evaluate()",
      "    try: installed = get_distribution(name).version",
      "    except metadata.PackageNotFoundError: installed = None",
      "    satisfied = (not applies) or (installed is not None and (not requirement.specifier or requirement.specifier.contains(installed, prereleases=True)))",
      "    item = {'inputIndex': input_index, 'requirement': canonical, 'distribution': name, 'markerApplies': applies, 'satisfied': bool(satisfied)}",
      "    if installed is not None: item['installedVersion'] = installed",
      "    normalized.append(item)",
      "print(json.dumps(normalized))",
    ].join("\n");
    const output = this.runIsolatedPython(layout.invocationPath, ["-I", "-S", "-B", "-c", script, layout.prefixRealPath, JSON.stringify(dependencies)], {
      timeout: runtimeMetadataProbeTimeoutMs(),
      maxBuffer: 128 * 1024,
    });
    return JSON.parse(output.trim()) as NormalizedRuntimeDependency[];
  }

  private normalizeFingerprintProbe(
    result: RuntimeFingerprintProbeResult,
    dependencies: NormalizedRuntimeDependency[],
    environment: DesktopRuntimeEnvironment,
  ): RuntimeFingerprintProbeResult {
    if (!result || typeof result !== "object" || !result.python || !result.qcodesSchema || !Array.isArray(result.dependencies)) {
      throw new Error("Runtime fingerprint probe returned an invalid result.");
    }
    const python = result.python;
    const layout = resolveSelectedPythonLayout(environment.pythonPath);
    const expectedPythonRealPath = layout.executableRealPath;
    const declaredEnvironmentRealPath = realpathSync(environment.path);
    if (layout.declaredRootRealPath !== declaredEnvironmentRealPath) {
      throw new Error("Runtime fingerprint Python environment layout is invalid.");
    }
    const environmentRealPath = layout.prefixRealPath;
    const environmentMarkerPath = join(environmentRealPath, "pyvenv.cfg");
    let expectedEnvironmentMarkerSha256: string | undefined;
    let expectedBasePrefixRealPath = environmentRealPath;
    let expectedBasePackagesIncluded = false;
    if (existsSync(environmentMarkerPath)) {
      const markerStats = lstatSync(environmentMarkerPath);
      if (!markerStats.isFile() || markerStats.isSymbolicLink() || markerStats.size > 64 * 1024) {
        throw new Error("Runtime fingerprint Python environment marker is invalid.");
      }
      expectedEnvironmentMarkerSha256 = hashRegularFile(environmentMarkerPath, 64 * 1024);
      const markerValues = Object.fromEntries(readFileSync(environmentMarkerPath, "utf8").split(/\r?\n/).flatMap((line) => {
        const separator = line.indexOf("=");
        return separator < 0 ? [] : [[line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim()]];
      }));
      const markerHome = markerValues.home;
      const markerVersion = markerValues.version ?? markerValues.version_info;
      if (!markerHome || !isAbsolute(markerHome) || markerVersion !== python.version) {
        throw new Error("Runtime fingerprint Python environment marker is invalid.");
      }
      if (layout.managedRelocatable) {
        if (markerValues.relocatable?.toLowerCase() !== "true" || !layout.managedBasePrefixRealPath) {
          throw new Error("Runtime fingerprint Python environment marker is invalid.");
        }
        expectedBasePrefixRealPath = layout.managedBasePrefixRealPath;
      } else {
        const homeRealPath = realpathSync(markerHome);
        expectedBasePrefixRealPath = ["bin", "Scripts"].includes(basename(homeRealPath))
          ? dirname(homeRealPath)
          : homeRealPath;
      }
      expectedBasePackagesIncluded = markerValues["include-system-site-packages"]?.toLowerCase() === "true";
    }
    const expectedSitePackagesRealPaths = expectedSitePackagePaths(
      environmentRealPath,
      expectedBasePrefixRealPath,
      expectedBasePackagesIncluded,
      python.version,
    );
    const expectedSiteStartup = siteStartupFingerprint(expectedSitePackagesRealPaths);
    // Field names only: the values are paths and hashes from the researcher's machine.
    const invalidPythonFields = Object.entries({
      executableRealPath: () => !boundedWorkerText(python.executableRealPath, 4_096) || !isAbsolute(python.executableRealPath) ||
        python.executableRealPath !== expectedPythonRealPath ||
        // Invalid prefixes are reported as their own fields.
        (boundedWorkerText(python.prefixRealPath, 4_096) && boundedWorkerText(python.basePrefixRealPath, 4_096) &&
          !pathIsWithin(python.executableRealPath, python.prefixRealPath) &&
          !pathIsWithin(python.executableRealPath, python.basePrefixRealPath)),
      executableSha256: () => !/^[a-f0-9]{64}$/.test(python.executableSha256) ||
        python.executableSha256 !== hashRegularFile(expectedPythonRealPath, 256 * 1024 * 1024),
      prefixRealPath: () => !boundedWorkerText(python.prefixRealPath, 4_096) || !isAbsolute(python.prefixRealPath) ||
        python.prefixRealPath !== environmentRealPath,
      basePrefixRealPath: () => !boundedWorkerText(python.basePrefixRealPath, 4_096) || !isAbsolute(python.basePrefixRealPath) ||
        python.basePrefixRealPath !== expectedBasePrefixRealPath,
      environmentMarkerSha256: () => python.environmentMarkerSha256 !== expectedEnvironmentMarkerSha256,
      basePackagesIncluded: () => python.basePackagesIncluded !== expectedBasePackagesIncluded,
      sitePackagesRealPaths: () => !Array.isArray(python.sitePackagesRealPaths) ||
        JSON.stringify(python.sitePackagesRealPaths) !== JSON.stringify(expectedSitePackagesRealPaths),
      siteStartup: () => !python.siteStartup || python.siteStartup.policy !== "hashed-not-executed-v1" ||
        python.siteStartup.targetsAttested !== false ||
        python.siteStartup.sha256 !== expectedSiteStartup.sha256 ||
        python.siteStartup.pthFileCount !== expectedSiteStartup.pthFileCount ||
        python.siteStartup.executablePthFileCount !== expectedSiteStartup.executablePthFileCount,
      version: () => !boundedWorkerText(python.version, 256) || python.version !== environment.versions.python,
      implementation: () => !boundedWorkerText(python.implementation, 128),
      platform: () => !boundedWorkerText(python.platform, 128),
      machine: () => !boundedWorkerText(python.machine, 128),
    }).filter(([, invalid]) => invalid()).map(([field]) => field);
    if (invalidPythonFields.length > 0) {
      throw new Error(`Runtime fingerprint Python identity is invalid (${invalidPythonFields.join(", ")}).`);
    }
    if (!boundedWorkerText(result.qcodesSchema.path, 4_096) || !isAbsolute(result.qcodesSchema.path)) {
      throw new Error("Runtime fingerprint QCoDeS schema identity is invalid.");
    }
    let schemaRealPath: string;
    try {
      schemaRealPath = realpathSync(result.qcodesSchema.path);
    } catch {
      throw new Error("Runtime fingerprint QCoDeS schema identity is invalid.");
    }
    if (result.qcodesSchema.path !== schemaRealPath) {
      throw new Error("Runtime fingerprint QCoDeS schema path is not canonical.");
    }
    if (!result.qcodesSchema.path.replace(/\\/g, "/").endsWith("/qcodes/dist/schemas/station-template.schema.json")) {
      throw new Error("Runtime fingerprint QCoDeS schema layout is invalid.");
    }
    if (!pathIsWithin(result.qcodesSchema.path, environmentRealPath) &&
      !pathIsWithin(result.qcodesSchema.path, python.basePrefixRealPath)) {
      throw new Error("Runtime fingerprint QCoDeS schema is outside the selected environment.");
    }
    if (!/^[a-f0-9]{64}$/.test(result.qcodesSchema.sha256) ||
      result.qcodesSchema.sha256 !== hashRegularFile(schemaRealPath, 16 * 1024 * 1024)) {
      throw new Error("Runtime fingerprint QCoDeS schema hash is invalid.");
    }
    if (
      !result.packages || typeof result.packages !== "object" || Array.isArray(result.packages) ||
      !result.packageArtifacts || typeof result.packageArtifacts !== "object" || Array.isArray(result.packageArtifacts) ||
      Object.entries(result.packages).some(([name, version]) => !/^[a-z0-9][a-z0-9_.-]{0,127}$/.test(name) || !boundedWorkerText(version, 256)) ||
      DESKTOP_RUNTIME_DISTRIBUTIONS.some((name) => !result.packages[name] || !result.packageArtifacts[name]) ||
      DESKTOP_RUNTIME_DISTRIBUTIONS.some((name) => result.packages[name] !== environment.versions[name])
    ) throw new Error("Runtime fingerprint package identity is invalid.");
    if (
      Object.entries(result.packageArtifacts).some(([name, artifact]) => (
        !name || !artifact || typeof artifact !== "object" || artifact.version !== result.packages[name] ||
        !/^[a-f0-9]{64}$/.test(artifact.metadataSha256) ||
        !/^[a-f0-9]{64}$/.test(artifact.recordSha256) ||
        !/^[a-f0-9]{64}$/.test(artifact.installedFilesSha256) || artifact.recordVerified !== true ||
        typeof artifact.editable !== "boolean" ||
        (artifact.editable && artifact.editableSourcePolicy !== "runtime-tree-v1") ||
        (artifact.editable && !/^[a-f0-9]{64}$/.test(artifact.editableSourceSha256 ?? "")) ||
        (!artifact.editable && (artifact.editableSourcePolicy !== undefined || artifact.editableSourceSha256 !== undefined))
      ))
    ) throw new Error("Runtime fingerprint package artifact evidence is invalid.");
    const expectedByRequirement = new Map(dependencies.map((dependency) => [dependency.requirement, dependency]));
    const expected = new Set(expectedByRequirement.keys());
    const returnedRequirements = result.dependencies.map((dependency) => dependency.requirement);
    if (
      result.dependencies.length !== dependencies.length ||
      new Set(returnedRequirements).size !== returnedRequirements.length ||
      returnedRequirements.some((requirement) => !expected.has(requirement)) ||
      result.dependencies.some((dependency) => (
        !boundedWorkerText(dependency.requirement, 500) || !expected.has(dependency.requirement) ||
        !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(dependency.distribution) ||
        typeof dependency.markerApplies !== "boolean" || typeof dependency.satisfied !== "boolean" ||
        (dependency.installedVersion !== undefined && !boundedWorkerText(dependency.installedVersion, 256)) ||
        (dependency.installedVersion !== undefined && !/^[a-f0-9]{64}$/.test(dependency.distributionRecordSha256 ?? "")) ||
        (dependency.installedVersion === undefined && dependency.distributionRecordSha256 !== undefined) ||
        dependency.distribution !== expectedByRequirement.get(dependency.requirement)?.distribution ||
        dependency.markerApplies !== expectedByRequirement.get(dependency.requirement)?.markerApplies ||
        dependency.satisfied !== expectedByRequirement.get(dependency.requirement)?.satisfied ||
        dependency.installedVersion !== expectedByRequirement.get(dependency.requirement)?.installedVersion ||
        (dependency.installedVersion !== undefined && result.packages[dependency.distribution] !== dependency.installedVersion) ||
        (dependency.distributionRecordSha256 !== undefined && result.packageArtifacts[dependency.distribution]?.recordSha256 !== dependency.distributionRecordSha256) ||
        (dependency.markerApplies && dependency.installedVersion === undefined && dependency.satisfied) ||
        (!dependency.markerApplies && !dependency.satisfied)
      ))
    ) throw new Error("Runtime dependency fingerprint is invalid or incomplete.");
    const expectedPackages = new Set([
      ...DESKTOP_RUNTIME_DISTRIBUTIONS,
      ...result.dependencies.flatMap((dependency) => dependency.installedVersion ? [dependency.distribution] : []),
    ]);
    if (
      Object.keys(result.packages).some((name) => !expectedPackages.has(name)) ||
      Object.keys(result.packageArtifacts).some((name) => !expectedPackages.has(name)) ||
      [...expectedPackages].some((name) => result.packages[name] === undefined || result.packageArtifacts[name] === undefined)
    ) throw new Error("Runtime fingerprint contains unexpected or missing package evidence.");
    return {
      python: {
        executableRealPath: result.python.executableRealPath,
        executableSha256: result.python.executableSha256,
        prefixRealPath: result.python.prefixRealPath,
        basePrefixRealPath: result.python.basePrefixRealPath,
        ...(result.python.environmentMarkerSha256 ? { environmentMarkerSha256: result.python.environmentMarkerSha256 } : {}),
        basePackagesIncluded: result.python.basePackagesIncluded,
        sitePackagesRealPaths: [...result.python.sitePackagesRealPaths],
        siteStartup: { ...result.python.siteStartup },
        version: result.python.version,
        implementation: result.python.implementation,
        platform: result.python.platform,
        machine: result.python.machine,
      },
      packages: Object.fromEntries([...expectedPackages].sort().map((name) => [name, result.packages[name]])),
      packageArtifacts: Object.fromEntries([...expectedPackages].sort().map((name) => {
        const artifact = result.packageArtifacts[name];
        return [name, {
          version: artifact.version,
          metadataSha256: artifact.metadataSha256,
          recordSha256: artifact.recordSha256,
          installedFilesSha256: artifact.installedFilesSha256,
          recordVerified: true as const,
          editable: artifact.editable,
          ...(artifact.editableSourcePolicy ? { editableSourcePolicy: artifact.editableSourcePolicy } : {}),
          ...(artifact.editableSourceSha256 ? { editableSourceSha256: artifact.editableSourceSha256 } : {}),
        }];
      })),
      qcodesSchema: { path: result.qcodesSchema.path, sha256: result.qcodesSchema.sha256 },
      dependencies: result.dependencies.map((dependency) => ({
        requirement: dependency.requirement,
        distribution: dependency.distribution,
        ...(dependency.installedVersion ? { installedVersion: dependency.installedVersion } : {}),
        ...(dependency.distributionRecordSha256 ? { distributionRecordSha256: dependency.distributionRecordSha256 } : {}),
        markerApplies: dependency.markerApplies,
        satisfied: dependency.satisfied,
      })),
    };
  }

  private discoverCondaEnvironments(condaExecutable: string): string[] {
    try {
      const systemEnvironment = platformSystemEnvironment(undefined, this.processEnvironment);
      const environmentHome = this.processEnvironment.HOME ?? systemEnvironment.USERPROFILE;
      const environmentPath = Object.entries(this.processEnvironment)
        .find(([name, value]) => name.toUpperCase() === "PATH" && value !== undefined)?.[1];
      const output = execFileSync(condaExecutable, ["env", "list", "--json"], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 5_000,
        env: {
          ...systemEnvironment,
          ...(environmentHome ? { HOME: environmentHome } : {}),
          ...(environmentPath ? { PATH: environmentPath } : {}),
        },
      });
      const parsed = JSON.parse(output) as { envs?: unknown };
      return Array.isArray(parsed.envs) ? parsed.envs.flatMap((path) => typeof path === "string" ? [path] : []) : [];
    } catch {
      return [];
    }
  }
}
