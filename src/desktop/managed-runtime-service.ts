import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { arch, platform } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { desktopRuntimeDistributions } from "./runtime-packages.js";
import { applyPrivateMode, fsyncDirectory, isolatedExecutablePath, openNoFollowSync, platformSystemEnvironment, renameReplaceSync, toPosixRelativePath } from "./platform-filesystem.js";
import { managedRuntimeReleasesDirectory, pythonForEnvironment, resolveSelectedPythonLayout } from "./runtime-environment-service.js";
import { qdevbotHome } from "../qdevbot-home.js";

export { managedRuntimeReleasesDirectory } from "./runtime-environment-service.js";

export interface DesktopManagedRuntimeManifest {
  schemaVersion: 1;
  runtimeId: string;
  platform: NodeJS.Platform;
  arch: string;
  archive: string;
  archiveSha256: string;
  pythonRelativePath: string;
  versions: Record<string, string>;
  files: Record<string, { sha256: string } | { symlink: string } | { venvConfig: string[] }>;
}

export interface DesktopManagedRuntimeStatus {
  state: "bundle-missing" | "not-installed" | "update-available" | "ready" | "invalid";
  managedPath: string;
  runtimeId?: string;
  releasePath?: string;
  manifestHash?: string;
  versions: Record<string, string>;
  issues: string[];
}

export interface DesktopManagedRuntimeProgress {
  phase: "verify" | "extract" | "probe" | "activate" | "complete";
  completed: number;
  total: number;
  summary: string;
}

export interface DesktopRetainedRuntimePython {
  releasePath: string;
  pythonPath: string;
}

interface ManagedRuntimeOptions {
  managedPath?: string;
  manifestPath?: string;
  probeRunner?: (pythonPath: string) => { pythonVersion: string; packages: Record<string, string | null> };
  onProgress?: (progress: DesktopManagedRuntimeProgress) => void;
}

const REQUIRED_PACKAGES = desktopRuntimeDistributions(platform());
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024 * 1024;

function within(root: string, candidate: string): boolean {
  const path = relative(root, candidate);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !path.startsWith(sep));
}

const FILE_HASH_BUFFER = Buffer.allocUnsafe(1024 * 1024);

function sha256File(path: string): string {
  const descriptor = openNoFollowSync(path, constants.O_RDONLY);
  try {
    if (!fstatSync(descriptor).isFile()) throw new Error("Managed runtime hash target is not a regular file.");
    const hash = createHash("sha256");
    for (;;) {
      const bytes = readSync(descriptor, FILE_HASH_BUFFER, 0, FILE_HASH_BUFFER.length, null);
      if (bytes === 0) return hash.digest("hex");
      hash.update(FILE_HASH_BUFFER.subarray(0, bytes));
    }
  } finally {
    closeSync(descriptor);
  }
}

function manifestHash(manifest: DesktopManagedRuntimeManifest): string {
  return createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
}

export function managedRuntimeReleaseDirectoryName(
  runtimeId: string,
  hash: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  // Keep the interpreter-facing Windows prefix short enough for packages with
  // valid paths near MAX_PATH. The full manifest is still verified on reuse.
  return targetPlatform === "win32"
    ? BigInt(`0x${hash.slice(0, 16)}`).toString(36).padStart(13, "0")
    : `${runtimeId}-${hash.slice(0, 16)}`;
}

function validateRelativePath(value: string, label: string): string {
  if (!value || isAbsolute(value) || value.includes("\0")) throw new Error(`${label} must be a safe relative path.`);
  const normalized = value.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error(`${label} must be a safe relative path.`);
  }
  return normalized;
}

function isGeneratedPythonCache(
  itemPath: string,
  info: NonNullable<ReturnType<typeof lstatSync>>,
  expected: DesktopManagedRuntimeManifest["files"],
): boolean {
  if (!info.isFile()) return false;
  const match = /^(.*\/)?__pycache__\/([^/]+?)\.(?:cpython|pypy)-\d+(?:\.[A-Za-z0-9_-]+)*\.(?:pyc|pyo)$/.exec(itemPath);
  if (!match) return false;
  return `${match[1] ?? ""}${match[2]}.py` in expected;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function removeActivationLink(path: string): void {
  if (process.platform === "win32") rmSync(path, { force: true });
  else unlinkSync(path);
}

function readManifest(path: string): DesktopManagedRuntimeManifest {
  if (lstatSync(path).isSymbolicLink()) throw new Error("Managed runtime manifest cannot be a symbolic link.");
  const value = JSON.parse(readFileSync(path, "utf8")) as Partial<DesktopManagedRuntimeManifest>;
  if (
    value.schemaVersion !== 1
    || typeof value.runtimeId !== "string"
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,99}$/.test(value.runtimeId)
    || value.platform !== platform()
    || value.arch !== arch()
    || typeof value.archive !== "string"
    || typeof value.archiveSha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(value.archiveSha256)
    || typeof value.pythonRelativePath !== "string"
    || !value.versions
    || typeof value.versions !== "object"
    || Array.isArray(value.versions)
    || !value.files
    || typeof value.files !== "object"
    || Array.isArray(value.files)
  ) {
    throw new Error("Managed runtime manifest is invalid or incompatible with this machine.");
  }
  validateRelativePath(value.archive, "Managed runtime archive");
  validateRelativePath(value.pythonRelativePath, "Managed runtime Python path");
  const versionNames = ["python", ...REQUIRED_PACKAGES];
  if (Object.keys(value.versions).some((name) => !versionNames.includes(name as typeof versionNames[number]))) {
    throw new Error("Managed runtime manifest contains an unsupported version attestation.");
  }
  for (const name of versionNames) {
    const version = value.versions[name];
    if (typeof version !== "string" || !version || version.length > 200 || /\p{C}/u.test(version)) {
      throw new Error(`Managed runtime manifest is missing exact ${name} version.`);
    }
  }
  const files = Object.entries(value.files);
  if (files.length < 1 || files.length > 250_000) throw new Error("Managed runtime manifest has an invalid file count.");
  const caseFoldedPaths = new Set<string>();
  for (const [path, attestation] of files) {
    validateRelativePath(path, "Managed runtime file");
    const caseFolded = path.toLocaleLowerCase("en-US");
    if (caseFoldedPaths.has(caseFolded)) throw new Error("Managed runtime manifest contains case-colliding file paths.");
    caseFoldedPaths.add(caseFolded);
    if (!attestation || typeof attestation !== "object" || Array.isArray(attestation)) {
      throw new Error("Managed runtime manifest contains invalid file attestation.");
    }
    const item = attestation as { sha256?: unknown; symlink?: unknown; venvConfig?: unknown };
    if (
      (typeof item.sha256 === "string" && /^[a-f0-9]{64}$/.test(item.sha256) && item.symlink === undefined)
      || (
        typeof item.symlink === "string"
        && item.symlink.length > 0
        && item.symlink.length <= 1_000
        && !isAbsolute(item.symlink)
        && !/\p{C}/u.test(item.symlink)
        && item.sha256 === undefined
      )
      // Content-rule attestation is confined to the one relocatable file;
      // permitting it elsewhere would opt arbitrary files out of hashing.
      || (
        path === RELOCATABLE_VENV_CONFIG
        && Array.isArray(item.venvConfig)
        && item.venvConfig.length > 0
        && item.venvConfig.length <= 64
        && item.venvConfig.every((line) => (
          typeof line === "string" && line.length > 0 && line.length <= 1_000
          && !/\p{C}/u.test(line) && !/^home\s*=/.test(line)
        ))
        && item.sha256 === undefined
        && item.symlink === undefined
      )
    ) continue;
    throw new Error("Managed runtime manifest contains invalid file attestation.");
  }
  if (!value.files[value.pythonRelativePath] || !("sha256" in value.files[value.pythonRelativePath])) {
    throw new Error("Managed runtime Python executable is not file-attested.");
  }
  return value as DesktopManagedRuntimeManifest;
}

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Windows resolves a venv's base interpreter through pyvenv.cfg `home`, and
 * CPython there rejects a relative value, so a relocated runtime must have this
 * one file rewritten. The content is fully determined by the tree plus the
 * fields the manifest records, which is what lets it be attested without a
 * fixed hash. Keep this in step with runtime-bundle.mjs. */
const RELOCATABLE_VENV_CONFIG = "venv/pyvenv.cfg";

/** Reads in flight while verifying a release. The work is per-file latency, not
 * bandwidth. Measured on native Windows x64 over the packaged runtime's 30,961
 * files: 209.9s one at a time, 50.8s at 16, 50.0s at 32. The plateau is at or
 * below 16, so raising it buys nothing and only asks more of the disk. */
const VERIFY_READ_CONCURRENCY = 16;

function venvConfigText(root: string, fields: string[]): string {
  return [`home = ${join(resolve(root), "python")}`, ...fields].join("\n") + "\n";
}

function relocateVenvConfig(root: string, fields: string[]): void {
  writeFileSync(join(root, "venv", "pyvenv.cfg"), venvConfigText(root, fields), "utf8");
}

/** The one manifest entry attested by content rule instead of by hash. Its
 * expected text is a function of where the tree currently sits, so it has to be
 * re-checked wherever the tree ends up — which is why both the full tree walk
 * and the post-activation check call this rather than each spelling it out. */
function assertVenvConfigMatchesRule(root: string, rule: string[], itemPath: string): void {
  const path = join(root, ...itemPath.split("/"));
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error(`Managed runtime venv config is not a regular file: ${itemPath}.`);
  }
  if (readFileSync(path, "utf8").replace(/\r\n/g, "\n") !== venvConfigText(root, rule)) {
    throw new Error(`Managed runtime venv config does not match its manifest rule: ${itemPath}.`);
  }
}

function venvConfigRule(manifest: DesktopManagedRuntimeManifest): string[] | null {
  const entry = manifest.files[RELOCATABLE_VENV_CONFIG];
  return entry && "venvConfig" in entry ? entry.venvConfig : null;
}

export class DesktopManagedRuntimeService {
  readonly managedPath: string;
  readonly manifestPath: string;
  private readonly runtimeRoot: string;
  private readonly releasesPath: string;
  private readonly lockPath: string;
  private readonly probeRunner: NonNullable<ManagedRuntimeOptions["probeRunner"]>;
  private readonly progressListeners = new Set<NonNullable<ManagedRuntimeOptions["onProgress"]>>();

  constructor(options: ManagedRuntimeOptions = {}) {
    this.managedPath = resolve(options.managedPath ?? join(qdevbotHome(), "runtime", "managed"));
    this.runtimeRoot = dirname(this.managedPath);
    this.releasesPath = managedRuntimeReleasesDirectory(this.runtimeRoot);
    this.lockPath = join(this.runtimeRoot, "managed-runtime.lock");
    const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath ?? dirname(process.execPath);
    this.manifestPath = resolve(
      options.manifestPath
      ?? process.env.QDEVBOT_MANAGED_RUNTIME_MANIFEST
      ?? join(resourcesPath, "qdevbot-runtime", "manifest.json"),
    );
    this.probeRunner = options.probeRunner ?? ((pythonPath) => this.runProbe(pythonPath));
    if (options.onProgress) this.progressListeners.add(options.onProgress);
  }

  subscribeProgress(listener: (progress: DesktopManagedRuntimeProgress) => void): () => void {
    this.progressListeners.add(listener);
    return () => this.progressListeners.delete(listener);
  }

  // TODO(ledger:S07): Windows side kept pending PM ruling. Desktop side: added findRetainedPython (frozen-Station retained release lookup) and kept status() synchronous. Carried for compilation only: findRetainedPython (auto-merged frozen-runtime-recovery.ts calls it); status() stays async as on the Windows side.
  /** Resolve only a still-present managed release whose executable bytes match
   * the exact identity frozen with an older Station. */
  findRetainedPython(input: {
    executableRealPath: string;
    executableSha256: string;
  }): DesktopRetainedRuntimePython | null {
    if (
      !isAbsolute(input.executableRealPath)
      || !/^[a-f0-9]{64}$/.test(input.executableSha256)
      || !pathExists(this.releasesPath)
    ) return null;
    try {
      const releasesPath = realpathSync(this.releasesPath);
      const executableRealPath = realpathSync(input.executableRealPath);
      if (
        executableRealPath !== resolve(input.executableRealPath)
        || !within(releasesPath, executableRealPath)
        || executableRealPath === releasesPath
        || sha256File(executableRealPath) !== input.executableSha256
      ) return null;
      const releaseName = relative(releasesPath, executableRealPath).split(sep)[0];
      if (!releaseName || releaseName === "." || releaseName === "..") return null;
      const releasePath = join(releasesPath, releaseName);
      const releaseInfo = lstatSync(releasePath);
      if (releaseInfo.isSymbolicLink() || !releaseInfo.isDirectory()) return null;
      if (process.platform !== "win32") {
        const managedLauncher = join(releasePath, "bin", "python");
        if (pathExists(managedLauncher)) {
          const layout = resolveSelectedPythonLayout(managedLauncher);
          if (layout.managedRelocatable && layout.executableRealPath === executableRealPath) {
            return { releasePath, pythonPath: managedLauncher };
          }
        }
      }
      const candidates = process.platform === "win32"
        ? [pythonForEnvironment(releasePath, "managed")]
        : [join(releasePath, "bin", "python"), join(releasePath, "venv", "bin", "python")];
      for (const pythonPath of candidates) {
        if (!pathExists(pythonPath)) continue;
        const info = lstatSync(pythonPath);
        if ((!info.isFile() && !info.isSymbolicLink()) || (process.platform !== "win32" && (info.mode & 0o111) === 0)) continue;
        if (realpathSync(pythonPath) !== executableRealPath) continue;
        return { releasePath, pythonPath };
      }
      return null;
    } catch {
      return null;
    }
  }

  async status(): Promise<DesktopManagedRuntimeStatus> {
    if (!pathExists(this.manifestPath)) {
      return { state: "bundle-missing", managedPath: this.managedPath, versions: {}, issues: ["Packaged managed runtime bundle is missing."] };
    }
    let manifest: DesktopManagedRuntimeManifest;
    try {
      manifest = readManifest(this.manifestPath);
    } catch (error) {
      return { state: "invalid", managedPath: this.managedPath, versions: {}, issues: [error instanceof Error ? error.message : String(error)] };
    }
    const hash = manifestHash(manifest);
    const expectedRelease = this.releasePath(manifest, hash);
    if (!pathExists(this.managedPath)) {
      return {
        state: "not-installed", managedPath: this.managedPath, runtimeId: manifest.runtimeId,
        releasePath: expectedRelease, manifestHash: hash, versions: {}, issues: ["Managed runtime is not installed."],
      };
    }
    try {
      const releasePath = this.resolveActivationLink();
      if (!pathExists(expectedRelease)) {
        const versions = this.probeRelease(releasePath, manifest);
        return {
          state: "update-available", managedPath: this.managedPath, runtimeId: manifest.runtimeId,
          releasePath: expectedRelease, manifestHash: hash, versions,
          issues: ["A newer packaged managed runtime is available."],
        };
      }
      if (releasePath !== realpathSync(expectedRelease)) {
        throw new Error("Managed runtime activation does not match the packaged manifest.");
      }
      const versions = await this.verifyRelease(releasePath, manifest);
      return { state: "ready", managedPath: this.managedPath, runtimeId: manifest.runtimeId, releasePath, manifestHash: hash, versions, issues: [] };
    } catch (error) {
      return {
        state: "invalid", managedPath: this.managedPath, runtimeId: manifest.runtimeId,
        releasePath: expectedRelease, manifestHash: hash, versions: {}, issues: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  /** Re-check only the rule-attested file. Constant cost, and the one thing the
   * discarded full pass established that the activation check does not. */
  private verifyVenvConfigRule(root: string, manifest: DesktopManagedRuntimeManifest): void {
    const rule = venvConfigRule(manifest);
    if (rule) assertVenvConfigMatchesRule(root, rule, RELOCATABLE_VENV_CONFIG);
  }

  /** Where the activation link points, with the containment checks that make
   * following it safe. Constant cost, unlike the tree hash beside it. */
  private resolveActivationLink(): string {
    if (!lstatSync(this.managedPath).isSymbolicLink()) throw new Error("Managed runtime activation path is not an atomic release link.");
    const releasePath = realpathSync(this.managedPath);
    const canonicalReleasesPath = realpathSync(this.releasesPath);
    if (!within(canonicalReleasesPath, releasePath)) throw new Error("Managed runtime activation resolves outside its release directory.");
    return releasePath;
  }

  async install(options: { repair?: boolean; confirmRepair?: boolean } = {}): Promise<DesktopManagedRuntimeStatus> {
    return this.withLock(async () => {
      if (!pathExists(this.manifestPath)) throw new Error("Packaged managed runtime bundle is missing.");
      const manifest = readManifest(this.manifestPath);
      const hash = manifestHash(manifest);
      const archivePath = resolve(dirname(this.manifestPath), validateRelativePath(manifest.archive, "Managed runtime archive"));
      if (
        !within(dirname(this.manifestPath), archivePath)
        || !pathExists(archivePath)
        || lstatSync(archivePath).isSymbolicLink()
        || !statSync(archivePath).isFile()
      ) {
        throw new Error("Managed runtime archive is missing.");
      }
      if (statSync(archivePath).size > MAX_ARCHIVE_BYTES) throw new Error("Managed runtime archive exceeds 8 GiB.");
      await this.progressAndYield("verify", 1, 5, "Verifying the packaged runtime archive");
      if (sha256File(archivePath) !== manifest.archiveSha256) throw new Error("Managed runtime archive hash does not match its manifest.");
      this.validateArchiveEntries(archivePath);

      const releasePath = this.releasePath(manifest, hash);
      let versions: Record<string, string>;
      if (pathExists(releasePath) && !options.repair) {
        versions = await this.verifyRelease(releasePath, manifest);
      } else {
        if (options.repair && !options.confirmRepair) throw new Error("Explicit confirmation is required to repair the managed runtime.");
        const temporary = join(this.releasesPath, `.install-${manifest.runtimeId}-${randomUUID()}`);
        mkdirSync(temporary, { recursive: false, mode: 0o700 });
        try {
          await this.progressAndYield("extract", 2, 5, "Extracting the managed runtime into an isolated release");
          execFileSync("tar", ["-xzf", archivePath, "-C", temporary], { stdio: "pipe", timeout: 10 * 60_000 });
          this.validateExtractedTree(temporary);
          // Point the venv at this location before anything executes it. The
          // manifest rule requires `home` to match whichever tree is verified,
          // so relocation has to precede both the probe and verifyTree.
          const venvRule = venvConfigRule(manifest);
          if (venvRule) relocateVenvConfig(temporary, venvRule);
          await this.progressAndYield("probe", 3, 5, "Checking Python and exact runtime package versions");
          versions = await this.verifyRelease(temporary, manifest);
          if (pathExists(releasePath)) {
            const quarantined = `${releasePath}.replaced-${Date.now()}-${randomUUID()}`;
            renameReplaceSync(releasePath, quarantined);
          }
          renameReplaceSync(temporary, releasePath);
          // The rename changed the tree's location, so `home` points at the
          // staging directory again. Re-apply before the release is activated.
          if (venvRule) relocateVenvConfig(releasePath, venvRule);
        } catch (error) {
          rmSync(temporary, { recursive: true, force: true });
          throw error;
        }
      }

      await this.progressAndYield("activate", 4, 5, "Activating the verified runtime atomically");
      this.activateRelease(releasePath, options.repair === true && options.confirmRepair === true);
      await this.progressAndYield("complete", 5, 5, "Managed runtime is ready");
      // Confirm the activation, not the tree. These exact bytes were verified a
      // moment ago and only a rename happened since, so calling status() here
      // re-hashed every file for no added guarantee — about 210 seconds of it
      // on Windows, where per-file cost dominates, doubling every install.
      const activated = this.resolveActivationLink();
      if (activated !== realpathSync(releasePath)) {
        throw new Error("Managed runtime activation does not match the release that was just verified.");
      }
      // The relocation after the rename rewrote pyvenv.cfg, and the discarded
      // full pass happened to re-check it at its final location. That check was
      // worth keeping; it costs one file read.
      this.verifyVenvConfigRule(activated, manifest);
      return {
        state: "ready", managedPath: this.managedPath, runtimeId: manifest.runtimeId,
        releasePath: activated, manifestHash: hash, versions, issues: [],
      };
    });
  }

  private releasePath(manifest: DesktopManagedRuntimeManifest, hash: string): string {
    return join(this.releasesPath, managedRuntimeReleaseDirectoryName(manifest.runtimeId, hash));
  }

  private async verifyRelease(releasePath: string, manifest: DesktopManagedRuntimeManifest): Promise<Record<string, string>> {
    const canonical = realpathSync(releasePath);
    const canonicalReleasesPath = realpathSync(this.releasesPath);
    if (!within(canonicalReleasesPath, canonical)) {
      throw new Error("Managed runtime release resolves outside its release directory.");
    }
    const versions = this.probeRelease(canonical, manifest);
    await this.verifyTree(canonical, manifest.files);
    for (const [name, expected] of Object.entries(manifest.versions)) {
      if (versions[name] !== expected) throw new Error(`Managed runtime ${name} version mismatch: expected ${expected}, received ${versions[name] ?? "missing"}.`);
    }
    return versions;
  }

  private probeRelease(releasePath: string, manifest: DesktopManagedRuntimeManifest): Record<string, string> {
    const canonical = realpathSync(releasePath);
    const canonicalReleasesPath = realpathSync(this.releasesPath);
    if (!within(canonicalReleasesPath, canonical)) {
      throw new Error("Managed runtime release resolves outside its release directory.");
    }
    const pythonPath = resolve(canonical, validateRelativePath(manifest.pythonRelativePath, "Managed runtime Python path"));
    if (!within(canonical, pythonPath) || !existsSync(pythonPath) || !statSync(pythonPath).isFile()) {
      throw new Error("Managed runtime Python executable is missing.");
    }
    try {
      accessSync(pythonPath, constants.X_OK);
    } catch {
      throw new Error("Managed runtime Python executable is not executable.");
    }
    const result = this.probeRunner(pythonPath);
    const versions: Record<string, string> = { python: result.pythonVersion };
    for (const name of REQUIRED_PACKAGES) {
      const version = result.packages[name];
      if (!version) throw new Error(`Managed runtime package is missing: ${name}.`);
      versions[name] = version;
    }
    return versions;
  }

  private activateRelease(releasePath: string, confirmedRepair: boolean): void {
    mkdirSync(this.runtimeRoot, { recursive: true, mode: 0o700 });
    applyPrivateMode(this.runtimeRoot, 0o700);
    const temporaryLink = join(this.runtimeRoot, `.managed-${randomUUID()}`);
    symlinkSync(releasePath, temporaryLink, process.platform === "win32" ? "junction" : "dir");
    let previousLink: string | null = null;
    try {
      if (pathExists(this.managedPath) && !lstatSync(this.managedPath).isSymbolicLink()) {
        if (!confirmedRepair) throw new Error("Managed runtime path is not an activation link; confirmed repair is required.");
        renameReplaceSync(this.managedPath, `${this.managedPath}.backup-${Date.now()}`);
      } else if (process.platform === "win32" && pathExists(this.managedPath)) {
        previousLink = `${this.managedPath}.previous-${randomUUID()}`;
        renameReplaceSync(this.managedPath, previousLink);
      }
      try {
        renameReplaceSync(temporaryLink, this.managedPath);
      } catch (error) {
        if (previousLink && pathExists(previousLink) && !pathExists(this.managedPath)) {
          renameReplaceSync(previousLink, this.managedPath);
        }
        throw error;
      }
      if (previousLink && pathExists(previousLink)) removeActivationLink(previousLink);
      fsyncDirectory(this.runtimeRoot);
    } finally {
      if (pathExists(temporaryLink)) removeActivationLink(temporaryLink);
    }
  }

  private validateArchiveEntries(archivePath: string): void {
    const output = execFileSync("tar", ["-tzf", archivePath], { encoding: "utf8", timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    const entries = output.split(/\r?\n/).filter(Boolean);
    if (entries.length < 1 || entries.length > 250_000) throw new Error("Managed runtime archive has an invalid entry count.");
    for (const entry of entries) {
      if (/\p{C}/u.test(entry)) throw new Error("Managed runtime archive contains a control character in a path.");
      const normalized = entry.replace(/\/$/, "").replace(/^\.\//, "");
      if (!normalized || normalized === ".") continue;
      validateRelativePath(normalized, "Managed runtime archive entry");
    }
  }

  private validateExtractedTree(root: string): void {
    const canonicalRoot = realpathSync(root);
    const visit = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        const info = lstatSync(path);
        if (info.isSymbolicLink()) {
          let target: string;
          try {
            target = realpathSync(path);
          } catch {
            throw new Error("Managed runtime archive contains a broken or outside symbolic link.");
          }
          if (!within(canonicalRoot, target)) throw new Error("Managed runtime archive contains a link outside the release.");
        } else if (info.isDirectory()) {
          visit(path);
        } else if (!info.isFile()) {
          throw new Error("Managed runtime archive contains an unsupported filesystem entry.");
        }
      }
    };
    visit(root);
  }

  /**
   * Walks the release and checks every entry against the manifest.
   *
   * The walk stays synchronous — 30,961 entries cost about 0.4s — but the
   * hashing does not. Reading each file in turn is latency-bound, not
   * throughput-bound: the same 795 MB hashes in 0.3s as one archive read and
   * 209.9s as thirty thousand separate ones, because Windows charges roughly
   * 7ms for every open. Overlapping the reads keeps exactly the same guarantee
   * — every attested file is still hashed and compared — and it lets the event
   * loop run, so the progress the UI shows stops lagging two steps behind the
   * work.
   */
  private async verifyTree(root: string, expected: DesktopManagedRuntimeManifest["files"]): Promise<void> {
    const actual = new Set<string>();
    const hashWork: Array<{ path: string; itemPath: string; sha256: string }> = [];
    const visit = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const path = join(directory, name);
        const itemPath = toPosixRelativePath(relative(root, path));
        const info = lstatSync(path);
        if (info.isDirectory()) {
          visit(path);
          continue;
        }
        actual.add(itemPath);
        const attestation = expected[itemPath];
        if (!attestation) {
          // Python and import hooks can add implementation-specific tags to
          // caches. Ignore only bytecode derived from an attested source file;
          // an arbitrary cache without trusted source remains executable input.
          if (isGeneratedPythonCache(itemPath, info, expected)) continue;
          throw new Error(`Managed runtime contains an unattested file: ${itemPath}.`);
        }
        if (info.isSymbolicLink()) {
          if (!("symlink" in attestation) || readlinkSync(path) !== attestation.symlink) {
            throw new Error(`Managed runtime symbolic link does not match its manifest: ${itemPath}.`);
          }
          const resolvedTarget = resolve(dirname(path), attestation.symlink);
          if (!within(root, resolvedTarget)) throw new Error(`Managed runtime symbolic link escapes its release: ${itemPath}.`);
        } else if ("venvConfig" in attestation) {
          // Attested by content rule rather than hash: Windows resolves a venv's
          // base interpreter through pyvenv.cfg `home`, and CPython there rejects
          // a relative value, so this one file has to follow the tree.
          assertVenvConfigMatchesRule(root, attestation.venvConfig, itemPath);
        } else if (!info.isFile() || !("sha256" in attestation)) {
          throw new Error(`Managed runtime file does not match its manifest: ${itemPath}.`);
        } else {
          hashWork.push({ path, itemPath, sha256: attestation.sha256 });
        }
      }
    };
    visit(root);
    const missing = Object.keys(expected).find((path) => !actual.has(path));
    if (missing) throw new Error(`Managed runtime manifest file is missing: ${missing}.`);
    await this.verifyHashes(hashWork);
  }

  /**
   * Hashes the collected files with a bounded number of reads in flight.
   *
   * Reports the earliest mismatch in walk order rather than whichever worker
   * happened to notice first, so the error a user sees does not depend on
   * scheduling. Workers stop claiming new files once any mismatch is recorded:
   * the release is already untrustworthy, and there is nothing to gain from
   * hashing the rest of it.
   */
  private async verifyHashes(work: Array<{ path: string; itemPath: string; sha256: string }>): Promise<void> {
    let next = 0;
    const mismatches: Array<{ index: number; itemPath: string }> = [];
    const worker = async (): Promise<void> => {
      while (mismatches.length === 0) {
        const index = next;
        next += 1;
        if (index >= work.length) return;
        const item = work[index];
        const digest = createHash("sha256").update(await readFile(item.path)).digest("hex");
        if (digest !== item.sha256) mismatches.push({ index, itemPath: item.itemPath });
      }
    };
    await Promise.all(Array.from(
      { length: Math.min(VERIFY_READ_CONCURRENCY, work.length) },
      () => worker(),
    ));
    if (mismatches.length > 0) {
      const earliest = mismatches.reduce((left, right) => (right.index < left.index ? right : left));
      throw new Error(`Managed runtime file does not match its manifest: ${earliest.itemPath}.`);
    }
  }

  private runProbe(pythonPath: string) {
    const script = [
      "import importlib.metadata as metadata, json, platform",
      `names = ${JSON.stringify([...REQUIRED_PACKAGES])}`,
      "packages = {}",
      "for name in names:",
      "    try: packages[name] = metadata.version(name)",
      "    except metadata.PackageNotFoundError: packages[name] = None",
      "print(json.dumps({'pythonVersion': platform.python_version(), 'packages': packages}))",
    ].join("\n");
    const output = execFileSync(pythonPath, ["-I", "-B", "-c", script], {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...platformSystemEnvironment(this.runtimeRoot),
        HOME: this.runtimeRoot,
        PATH: isolatedExecutablePath(pythonPath),
        PYTHONNOUSERSITE: "1",
        PYTHONDONTWRITEBYTECODE: "1",
      },
    });
    return JSON.parse(output.trim()) as { pythonVersion: string; packages: Record<string, string | null> };
  }

  private progress(phase: DesktopManagedRuntimeProgress["phase"], completed: number, total: number, summary: string): void {
    const event = { phase, completed, total, summary };
    for (const listener of this.progressListeners) listener(event);
  }

  private async progressAndYield(
    phase: DesktopManagedRuntimeProgress["phase"],
    completed: number,
    total: number,
    summary: string,
  ): Promise<void> {
    this.progress(phase, completed, total, summary);
    // Let the extension forward this phase before the next synchronous archive
    // or filesystem operation occupies the event loop.
    await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
  }

  /** Holds the on-disk lock for the whole operation. `await` inside the `try`
   * matters: returning the promise directly would release the lock while the
   * work it guards was still running. */
  private async withLock<T>(operation: () => Promise<T>): Promise<T> {
    mkdirSync(this.releasesPath, { recursive: true, mode: 0o700 });
    applyPrivateMode(this.runtimeRoot, 0o700);
    const acquire = (): number => {
      try {
        return openSync(this.lockPath, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !this.recoverStaleLock()) throw error;
        return openSync(this.lockPath, "wx", 0o600);
      }
    };
    let descriptor: number;
    try {
      descriptor = acquire();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Managed runtime setup is already running in another Desktop process.");
      throw error;
    }
    const inode = fstatSync(descriptor).ino;
    try {
      writeFileSync(descriptor, `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`, "utf8");
      fsyncSync(descriptor);
      return await operation();
    } finally {
      closeSync(descriptor);
      if (pathExists(this.lockPath) && !lstatSync(this.lockPath).isSymbolicLink() && lstatSync(this.lockPath).ino === inode) unlinkSync(this.lockPath);
    }
  }

  private recoverStaleLock(): boolean {
    try {
      if (lstatSync(this.lockPath).isSymbolicLink()) return false;
      const value = JSON.parse(readFileSync(this.lockPath, "utf8")) as { pid?: unknown };
      if (typeof value.pid !== "number" || processIsAlive(value.pid)) return false;
      unlinkSync(this.lockPath);
      return true;
    } catch {
      if (!pathExists(this.lockPath) || lstatSync(this.lockPath).isSymbolicLink()) return false;
      if (statSync(this.lockPath).mtimeMs >= Date.now() - 10 * 60_000) return false;
      unlinkSync(this.lockPath);
      return true;
    }
  }
}
