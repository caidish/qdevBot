/** Build the relocatable Python runtime consumed by QDevBot Desktop. */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  renameSync,
  symlinkSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File } from "../shell/integrity.mjs";
import {
  probeRuntimePython,
  RELOCATABLE_VENV_CONFIG,
  relocateVenvConfig,
  removeAfterRuntimeUse,
  validateRuntimeRelativePath,
  venvConfigFields,
  verifyManagedRuntimeBundle,
} from "./runtime-bundle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const BUILD_LOCK_PATH = join(HERE, "managed-runtime.lock.json");
const WINDOWS_BUILD_LOCK_PATH = join(HERE, "managed-runtime.win32-x64.lock.json");
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const REVISION_PATTERN = /^[a-f0-9]{40}$/;
const DISTRIBUTION_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;
/** The only hosts that may build a managed runtime; also the exhaustive set of
 * platforms a `sys_platform` constraint marker is validated against. */
const SUPPORTED_RUNTIME_PLATFORMS = ["darwin", "win32"];

function within(root, candidate) {
  const path = relative(resolve(root), resolve(candidate));
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep));
}

function parseArguments(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (!argument.startsWith("--") || value === undefined || value.startsWith("--")) {
      throw new Error(`Expected --name value, received: ${argument}`);
    }
    const name = argument.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    options[name] = value;
    index += 1;
  }
  return options;
}

function command(executable, args, options = {}) {
  return execFileSync(executable, args, {
    encoding: options.encoding ?? "utf8",
    stdio: options.stdio ?? ["ignore", "pipe", "inherit"],
    timeout: options.timeout ?? 30 * 60_000,
    env: options.env ?? process.env,
    cwd: options.cwd,
  });
}

function exactKeys(value, expected, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object.`);
  }
  const keys = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (keys.length !== wanted.length || keys.some((key, index) => key !== wanted[index])) {
    throw new Error(`${label} must contain exactly: ${wanted.join(", ")}.`);
  }
}

function normalizeDistribution(value) {
  return value.toLowerCase().replace(/[._]+/g, "-");
}

export function readManagedRuntimeBuildLock(lockPath = BUILD_LOCK_PATH, expected = {}) {
  const canonicalLock = resolve(lockPath);
  const lock = JSON.parse(readFileSync(canonicalLock, "utf8"));
  exactKeys(lock, ["schemaVersion", "platform", "arch", "python", "constraints", "constraintsSha256", "sources"], "Managed runtime build lock");
  if (
    lock.schemaVersion !== 1
    || lock.platform !== (expected.platform ?? process.platform)
    || lock.arch !== (expected.arch ?? process.arch)
    || typeof lock.python !== "string"
    || !/^3\.\d+\.\d+$/.test(lock.python)
    || typeof lock.constraints !== "string"
    || basename(lock.constraints) !== lock.constraints
    || !SHA256_PATTERN.test(lock.constraintsSha256)
  ) {
    throw new Error("Managed runtime build lock is invalid or incompatible with this build host.");
  }
  exactKeys(lock.sources, ["instrmcp", "qmeasure"], "Managed runtime source lock");
  for (const [name, source] of Object.entries(lock.sources)) {
    exactKeys(source, ["version", "revision"], `Managed runtime ${name} source lock`);
    if (
      typeof source.version !== "string"
      || !source.version
      || source.version.length > 100
      || !REVISION_PATTERN.test(source.revision)
    ) {
      throw new Error(`Managed runtime ${name} source lock is invalid.`);
    }
  }
  const constraintsPath = resolve(dirname(canonicalLock), lock.constraints);
  if (!within(dirname(canonicalLock), constraintsPath) || !existsSync(constraintsPath) || sha256File(constraintsPath) !== lock.constraintsSha256) {
    throw new Error("Managed runtime constraints do not match the build lock.");
  }
  const constraints = new Map();
  // A distribution may appear once per supported platform so that a pin can
  // differ where the upstream wheel coverage differs (PyQt5-Qt5 only ships a
  // Windows wheel at 5.15.2). Claim the platforms each line resolves to so a
  // name can never resolve to two versions on any one platform, whichever host
  // reads this lock.
  const claimed = new Map();
  let previous = "";
  for (const rawLine of readFileSync(constraintsPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-z0-9][a-z0-9._-]*)==([^\s;]+)(?:;\s*sys_platform\s*(==|!=)\s*"(darwin|win32)")?$/.exec(line);
    if (!match || !DISTRIBUTION_PATTERN.test(match[1])) {
      throw new Error(`Managed runtime constraint must be an exact distribution pin: ${line}`);
    }
    const name = normalizeDistribution(match[1]);
    if (previous && name.localeCompare(previous, "en-US") < 0) {
      throw new Error("Managed runtime constraints must be sorted by normalized distribution name.");
    }
    previous = name;
    const appliesTo = (platform) => !match[3] || (match[3] === "==") === (platform === match[4]);
    let owned = claimed.get(name);
    if (!owned) {
      owned = new Set();
      claimed.set(name, owned);
    }
    for (const platform of SUPPORTED_RUNTIME_PLATFORMS) {
      if (!appliesTo(platform)) continue;
      if (owned.has(platform)) throw new Error(`Managed runtime constraint is duplicated: ${name}.`);
      owned.add(platform);
    }
    if (!appliesTo(lock.platform)) continue;
    constraints.set(name, match[2]);
  }
  for (const [name, version] of [
    ["instrmcp", lock.sources.instrmcp.version],
    ["qmeasure", lock.sources.qmeasure.version],
    ["ipykernel", "6.31.0"],
    ["jupyterlab", "4.6.2"],
    ["qcodes", "0.56.0"],
    ...(lock.platform === "win32" ? [["pywin32", "311"]] : []),
  ]) {
    if (constraints.get(name) !== version) throw new Error(`Managed runtime build lock does not pin ${name} to ${version}.`);
  }
  return { lock, lockPath: canonicalLock, lockSha256: sha256File(canonicalLock), constraintsPath, constraints };
}

function exportPinnedPythonSource(repositoryPath, revision, destination, label) {
  const repository = assertPythonSource(repositoryPath, label);
  let resolvedRevision;
  try {
    resolvedRevision = command("git", ["-C", repository, "rev-parse", "--verify", `${revision}^{commit}`]).trim();
  } catch {
    throw new Error(`${label} does not contain locked revision ${revision}.`);
  }
  if (resolvedRevision !== revision) throw new Error(`${label} revision does not match the build lock.`);
  const archivePath = `${destination}.tar`;
  command("git", ["-C", repository, "archive", "--format=tar", `--output=${archivePath}`, revision]);
  mkdirSync(destination, { recursive: true });
  command("tar", ["-xf", archivePath, "-C", destination]);
  unlinkSync(archivePath);
  if (!existsSync(join(destination, "pyproject.toml"))) throw new Error(`${label} locked revision has no pyproject.toml.`);
  return destination;
}

function assertLockedEnvironment(pythonPath, constraints) {
  const script = [
    "import importlib.metadata as metadata, json",
    "items = {}",
    "for distribution in metadata.distributions():",
    "    name = distribution.metadata.get('Name')",
    "    if name: items[name] = distribution.version",
    "print(json.dumps(items, sort_keys=True))",
  ].join("\n");
  const environmentHome = dirname(dirname(pythonPath));
  const output = command(pythonPath, ["-I", "-c", script], {
    env: {
      ...platformSystemEnvironment(environmentHome),
      HOME: environmentHome,
      PATH: isolatedPath(pythonPath),
      PYTHONNOUSERSITE: "1",
      PYTHONDONTWRITEBYTECODE: "1",
    },
  });
  const installed = new Map(Object.entries(JSON.parse(output)).map(([name, version]) => [normalizeDistribution(name), version]));
  const unpinned = [...installed].filter(([name, version]) => constraints.get(name) !== version);
  const missing = [...constraints].filter(([name, version]) => installed.get(name) !== version);
  if (unpinned.length > 0 || missing.length > 0) {
    const problem = unpinned[0] ?? missing[0];
    throw new Error(`Managed runtime environment differs from its exact constraint lock: ${problem[0]}==${problem[1]}.`);
  }
}

function assertPythonSource(path, label) {
  const requested = resolve(path);
  let resolved;
  try {
    resolved = realpathSync(requested);
  } catch {
    throw new Error(`${label} must be a real Python source tree with pyproject.toml: ${requested}`);
  }
  if (!statSync(resolved).isDirectory() || !existsSync(join(resolved, "pyproject.toml"))) {
    throw new Error(`${label} must be a real Python source tree with pyproject.toml: ${requested}`);
  }
  return resolved;
}

function resolveUv(configuredPath) {
  if (configuredPath) return resolve(configuredPath);
  const userInstall = join(homedir(), ".local", "bin", process.platform === "win32" ? "uv.exe" : "uv");
  if (existsSync(userInstall)) return userInstall;
  try {
    const discovered = command(process.platform === "win32" ? "where.exe" : "which", ["uv"])
      .split(/\r?\n/)[0]
      .trim();
    if (isAbsolute(discovered)) return discovered;
  } catch {
    // The caller emits one stable diagnostic below.
  }
  return userInstall;
}

function isolatedPath(pythonPath) {
  if (process.platform !== "win32") return `${dirname(pythonPath)}:/usr/bin:/bin`;
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return [dirname(pythonPath), systemRoot, systemRoot && join(systemRoot, "System32")].filter(Boolean).join(delimiter);
}

export function platformSystemEnvironment(home = process.env.USERPROFILE) {
  if (process.platform !== "win32") return {};
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  return {
    ...(systemRoot ? { SystemRoot: systemRoot, WINDIR: systemRoot } : {}),
    ...(process.env.ComSpec ? { ComSpec: process.env.ComSpec } : {}),
    ...(process.env.PATHEXT ? { PATHEXT: process.env.PATHEXT } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    ...(process.env.TMP ? { TMP: process.env.TMP } : {}),
    // Match the runtime launch environment so native driver logs stay off the drive root.
    ...(process.env.ProgramData ? { ProgramData: process.env.ProgramData } : {}),
    ...(home ? { USERPROFILE: home } : {}),
  };
}

function venvPython(venvRoot) {
  return process.platform === "win32"
    ? join(venvRoot, "Scripts", "python.exe")
    : join(venvRoot, "bin", "python");
}

function replaceVenvPythonLinks(venvRoot, packagedPythonPath) {
  const binPath = join(venvRoot, "bin");
  const target = relative(binPath, packagedPythonPath);
  for (const name of readdirSync(binPath)) {
    const path = join(binPath, name);
    if (/^python(?:\d+(?:\.\d+)?)?$/.test(name) && lstatSync(path).isSymbolicLink()) {
      unlinkSync(path);
      symlinkSync(target, path);
    }
  }
  if (!existsSync(join(binPath, "python"))) symlinkSync(target, join(binPath, "python"));
}

function enumerateRuntime(root) {
  const files = {};
  const visit = (directory) => {
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      const relativePath = relative(root, path).split(sep).join("/");
      validateRuntimeRelativePath(relativePath, "Managed runtime file");
      const info = lstatSync(path);
      if (info.isDirectory()) {
        visit(path);
      } else if (info.isSymbolicLink()) {
        const target = readlinkSync(path);
        if (isAbsolute(target) || !within(root, resolve(dirname(path), target))) {
          throw new Error(`Managed runtime symbolic link escapes the bundle: ${relativePath} -> ${target}`);
        }
        files[relativePath] = { symlink: target };
      } else if (relativePath === RELOCATABLE_VENV_CONFIG) {
        // Attested by content rule, not hash: its `home` must follow the tree.
        files[relativePath] = { venvConfig: venvConfigFields(path) };
      } else if (info.isFile()) {
        files[relativePath] = { sha256: sha256File(path) };
      } else {
        throw new Error(`Managed runtime contains an unsupported filesystem entry: ${relativePath}`);
      }
    }
  };
  visit(root);
  return files;
}

export function buildManagedRuntime(options = {}) {
  if (!SUPPORTED_RUNTIME_PLATFORMS.includes(process.platform)) {
    throw new Error("Managed Desktop runtime builds require macOS or Windows.");
  }
  const defaultLockPath = process.platform === "win32" ? WINDOWS_BUILD_LOCK_PATH : BUILD_LOCK_PATH;
  const buildLock = readManagedRuntimeBuildLock(options.lockPath ?? defaultLockPath);
  const uvPath = resolveUv(options.uvPath ?? process.env.UV);
  if (!existsSync(uvPath)) throw new Error(`uv is required to build the managed runtime: ${uvPath}`);
  const pythonVersion = options.pythonVersion ?? process.env.QDEVBOT_RUNTIME_PYTHON ?? buildLock.lock.python;
  if (pythonVersion !== buildLock.lock.python) throw new Error(`Managed Python must match the build lock: ${buildLock.lock.python}.`);
  const instrmcpSource = assertPythonSource(
    options.instrmcpSource ?? process.env.QDEVBOT_INSTRMCP_SOURCE ?? join(homedir(), "instrMCP"),
    "InstrMCP source",
  );
  const defaultQmeasure = join(homedir(), "Tencent_Delivery", "MeasureIt");
  const qmeasureSource = assertPythonSource(options.qmeasureSource ?? process.env.QDEVBOT_QMEASURE_SOURCE ?? defaultQmeasure, "qmeasure source");

  const outputPath = resolve(
    options.output ?? process.env.QDEVBOT_MANAGED_RUNTIME_BUNDLE
      ?? join(
        REPO_ROOT,
        ".cache",
        "qdevbot-managed-runtime",
        `${process.platform === "win32" ? "windows" : "macos"}-${process.arch}`,
      ),
  );
  if (existsSync(outputPath)) throw new Error(`Managed runtime output already exists; remove or archive it explicitly: ${outputPath}`);
  mkdirSync(dirname(outputPath), { recursive: true });
  // Keep this prefix short. Windows MAX_PATH is 260 and the deepest file in
  // the instrmcp wheel — a JupyterLab labextension asset — already lands at
  // 265 characters with a UUID here, which fails as "No such file or
  // directory". mkdtempSync already guarantees a unique directory by creating
  // it atomically, so the UUID bought nothing and cost 37 characters.
  const buildRoot = mkdtempSync(join(dirname(outputPath), ".build-"));
  const runtimeRoot = join(buildRoot, "runtime");
  const bundleRoot = join(buildRoot, "bundle");
  let built = false;

  try {
    const lockedSourceRoot = join(buildRoot, "sources");
    mkdirSync(lockedSourceRoot, { recursive: true });
    const instrmcpInstall = exportPinnedPythonSource(instrmcpSource, buildLock.lock.sources.instrmcp.revision, join(lockedSourceRoot, "instrmcp"), "InstrMCP source");
    const qmeasureInstall = exportPinnedPythonSource(qmeasureSource, buildLock.lock.sources.qmeasure.revision, join(lockedSourceRoot, "qmeasure"), "qmeasure source");
    command(uvPath, ["python", "install", pythonVersion], { stdio: "inherit" });
    const managedPython = command(uvPath, ["python", "find", "--managed-python", "--resolve-links", pythonVersion]).trim();
    if (!isAbsolute(managedPython) || !existsSync(managedPython)) throw new Error("uv did not resolve an exact managed Python executable.");
    const managedPythonRoot = process.platform === "win32" ? dirname(managedPython) : dirname(dirname(managedPython));
    const packagedPythonRoot = join(runtimeRoot, "python");
    mkdirSync(runtimeRoot, { recursive: true });
    cpSync(managedPythonRoot, packagedPythonRoot, { recursive: true, verbatimSymlinks: true });
    const packagedPythonPath = process.platform === "win32"
      ? join(packagedPythonRoot, basename(managedPython))
      : join(packagedPythonRoot, "bin", basename(managedPython));

    const venvRoot = join(runtimeRoot, "venv");
    command(uvPath, [
      "venv",
      "--python", packagedPythonPath,
      "--no-managed-python",
      "--no-python-downloads",
      "--relocatable",
      venvRoot,
    ], { stdio: "inherit" });
    if (process.platform !== "win32") replaceVenvPythonLinks(venvRoot, packagedPythonPath);
    // Windows has no relative-symlink equivalent, so the venv's base interpreter
    // is recorded in pyvenv.cfg. Rewrite it for this tree; every consumer does the
    // same after extracting, which is what makes the bundle relocatable.
    relocateVenvConfig(runtimeRoot, venvConfigFields(join(venvRoot, "pyvenv.cfg")));
    const dependencyLockPath = join(buildRoot, "managed-runtime.dependencies.txt");
    writeFileSync(
      dependencyLockPath,
      `${[...buildLock.constraints]
        .filter(([name]) => name !== "instrmcp" && name !== "qmeasure")
        .map(([name, version]) => `${name}==${version}`)
        .join("\n")}\n`,
      "utf8",
    );
    command(uvPath, [
      "pip", "install",
      "--python", venvPython(venvRoot),
      "--link-mode", "copy",
      "--requirement", dependencyLockPath,
    ], { stdio: "inherit", timeout: 60 * 60_000 });
    command(uvPath, [
      "pip", "install",
      "--python", venvPython(venvRoot),
      "--link-mode", "copy",
      "--no-cache",
      "--no-deps",
      instrmcpInstall,
      qmeasureInstall,
    ], { stdio: "inherit", timeout: 60 * 60_000 });
    command(uvPath, ["pip", "check", "--python", venvPython(venvRoot)], { stdio: "inherit" });
    assertLockedEnvironment(venvPython(venvRoot), buildLock.constraints);

    let launcherPath = venvPython(venvRoot);
    if (process.platform !== "win32") {
      launcherPath = join(runtimeRoot, "bin", "python");
      mkdirSync(dirname(launcherPath), { recursive: true });
      writeFileSync(
        launcherPath,
        "#!/bin/sh\nRUNTIME_ROOT=$(CDPATH= cd -- \"$(dirname -- \"$0\")/..\" && pwd -P)\nexec \"$RUNTIME_ROOT/venv/bin/python\" \"$@\"\n",
        { mode: 0o755 },
      );
      chmodSync(launcherPath, 0o755);
    }

    const probe = probeRuntimePython(launcherPath, runtimeRoot);
    const sourceIdentity = {
      instrmcp: buildLock.lock.sources.instrmcp.revision,
      qmeasure: buildLock.lock.sources.qmeasure.revision,
    };
    const identityHash = createHash("sha256")
      .update(JSON.stringify({ buildLockSha256: buildLock.lockSha256, versions: { python: probe.pythonVersion, ...probe.packages }, sourceIdentity }))
      .digest("hex")
      .slice(0, 16);
    const runtimeId = `qdevbot-runtime-${process.platform}-${process.arch}-py${probe.pythonVersion}-${identityHash}`;
    const files = enumerateRuntime(runtimeRoot);

    mkdirSync(bundleRoot);
    const archivePath = join(bundleRoot, "runtime.tar.gz");
    command("tar", ["-czf", archivePath, "-C", runtimeRoot, "."], { stdio: "inherit" });
    const manifest = {
      schemaVersion: 1,
      runtimeId,
      platform: process.platform,
      arch: process.arch,
      archive: "runtime.tar.gz",
      archiveSha256: sha256File(archivePath),
      pythonRelativePath: relative(runtimeRoot, launcherPath).split(sep).join("/"),
      versions: { python: probe.pythonVersion, ...probe.packages },
      buildLock: {
        sha256: buildLock.lockSha256,
        constraintsSha256: buildLock.lock.constraintsSha256,
        sourceRevisions: sourceIdentity,
      },
      files,
    };
    writeFileSync(join(bundleRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    verifyManagedRuntimeBundle(bundleRoot);
    renameSync(bundleRoot, outputPath);
    built = true;
    return { outputPath, manifest };
  } finally {
    removeAfterRuntimeUse(buildRoot, built);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const result = buildManagedRuntime(parseArguments(process.argv.slice(2)));
    console.log(`[managed-runtime] bundle: ${result.outputPath}`);
    console.log(`[managed-runtime] runtime: ${result.manifest.runtimeId}`);
  } catch (error) {
    console.error(`[managed-runtime] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
