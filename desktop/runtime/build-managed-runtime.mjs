#!/usr/bin/env node
/** Build the relocatable macOS Python runtime consumed by QDevBot Desktop. */

import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256File } from "../shell/integrity.mjs";
import {
  probeRuntimePython,
  validateRuntimeRelativePath,
  verifyManagedRuntimeBundle,
} from "./runtime-bundle.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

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

function gitRevision(path) {
  if (!existsSync(join(path, ".git"))) return "source";
  const revision = command("/usr/bin/git", ["-C", path, "rev-parse", "HEAD"]).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error(`Could not attest source revision: ${path}`);
  return revision;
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
  const userInstall = join(homedir(), ".local", "bin", "uv");
  if (existsSync(userInstall)) return userInstall;
  try {
    const discovered = command("/usr/bin/which", ["uv"]).trim();
    if (isAbsolute(discovered)) return discovered;
  } catch {
    // The caller emits one stable diagnostic below.
  }
  return userInstall;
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
  if (process.platform !== "darwin") throw new Error("Managed Desktop runtime builds currently require macOS.");
  const uvPath = resolveUv(options.uvPath ?? process.env.UV);
  if (!existsSync(uvPath)) throw new Error(`uv is required to build the managed runtime: ${uvPath}`);
  const pythonVersion = options.pythonVersion ?? process.env.QDEVBOT_RUNTIME_PYTHON ?? "3.12";
  if (!/^3\.(?:10|11|12|13)(?:\.\d+)?$/.test(pythonVersion)) throw new Error(`Unsupported managed Python request: ${pythonVersion}`);
  const instrmcpSource = assertPythonSource(
    options.instrmcpSource ?? process.env.QDEVBOT_INSTRMCP_SOURCE ?? join(homedir(), "instrMCP"),
    "InstrMCP source",
  );
  const defaultQmeasure = join(homedir(), "Tencent_Delivery", "MeasureIt");
  const qmeasureInput = options.qmeasureSource ?? process.env.QDEVBOT_QMEASURE_SOURCE ?? (existsSync(defaultQmeasure) ? defaultQmeasure : "qmeasure");
  const qmeasureInstall = existsSync(resolve(qmeasureInput))
    ? assertPythonSource(qmeasureInput, "qmeasure source")
    : qmeasureInput;
  if (typeof qmeasureInstall !== "string" || !qmeasureInstall || /[\0\r\n]/.test(qmeasureInstall)) {
    throw new Error("qmeasure source or package requirement is invalid.");
  }

  const outputPath = resolve(
    options.output ?? process.env.QDEVBOT_MANAGED_RUNTIME_BUNDLE
      ?? join(REPO_ROOT, ".cache", "qdevbot-managed-runtime", `macos-${process.arch}`),
  );
  if (existsSync(outputPath)) throw new Error(`Managed runtime output already exists; remove or archive it explicitly: ${outputPath}`);
  mkdirSync(dirname(outputPath), { recursive: true });
  const buildRoot = mkdtempSync(join(dirname(outputPath), `.build-${randomUUID()}-`));
  const runtimeRoot = join(buildRoot, "runtime");
  const bundleRoot = join(buildRoot, "bundle");

  try {
    command(uvPath, ["python", "install", pythonVersion], { stdio: "inherit" });
    const managedPython = command(uvPath, ["python", "find", "--managed-python", "--resolve-links", pythonVersion]).trim();
    if (!isAbsolute(managedPython) || !existsSync(managedPython)) throw new Error("uv did not resolve an exact managed Python executable.");
    const managedPythonRoot = dirname(dirname(managedPython));
    const packagedPythonRoot = join(runtimeRoot, "python");
    mkdirSync(runtimeRoot, { recursive: true });
    cpSync(managedPythonRoot, packagedPythonRoot, { recursive: true, verbatimSymlinks: true });
    const packagedPythonPath = join(packagedPythonRoot, "bin", basename(managedPython));

    const venvRoot = join(runtimeRoot, "venv");
    command(uvPath, [
      "venv",
      "--python", packagedPythonPath,
      "--no-managed-python",
      "--no-python-downloads",
      "--relocatable",
      venvRoot,
    ], { stdio: "inherit" });
    replaceVenvPythonLinks(venvRoot, packagedPythonPath);
    command(uvPath, [
      "pip", "install",
      "--python", join(venvRoot, "bin", "python"),
      "--link-mode", "copy",
      "ipykernel",
      instrmcpSource,
      qmeasureInstall,
    ], { stdio: "inherit", timeout: 60 * 60_000 });
    command(uvPath, ["pip", "check", "--python", join(venvRoot, "bin", "python")], { stdio: "inherit" });

    const launcherPath = join(runtimeRoot, "bin", "python");
    mkdirSync(dirname(launcherPath), { recursive: true });
    writeFileSync(
      launcherPath,
      "#!/bin/sh\nRUNTIME_ROOT=$(CDPATH= cd -- \"$(dirname -- \"$0\")/..\" && pwd -P)\nexec \"$RUNTIME_ROOT/venv/bin/python\" \"$@\"\n",
      { mode: 0o755 },
    );
    chmodSync(launcherPath, 0o755);

    const probe = probeRuntimePython(launcherPath, runtimeRoot);
    const sourceIdentity = {
      instrmcp: gitRevision(instrmcpSource),
      qmeasure: existsSync(resolve(qmeasureInstall)) ? gitRevision(resolve(qmeasureInstall)) : qmeasureInstall,
    };
    const identityHash = createHash("sha256")
      .update(JSON.stringify({ versions: { python: probe.pythonVersion, ...probe.packages }, sourceIdentity }))
      .digest("hex")
      .slice(0, 16);
    const runtimeId = `qdevbot-runtime-${process.platform}-${process.arch}-py${probe.pythonVersion}-${identityHash}`;
    const files = enumerateRuntime(runtimeRoot);

    mkdirSync(bundleRoot);
    const archivePath = join(bundleRoot, "runtime.tar.gz");
    command("/usr/bin/tar", ["-czf", archivePath, "-C", runtimeRoot, "."], { stdio: "inherit" });
    const manifest = {
      schemaVersion: 1,
      runtimeId,
      platform: process.platform,
      arch: process.arch,
      archive: "runtime.tar.gz",
      archiveSha256: sha256File(archivePath),
      pythonRelativePath: "bin/python",
      versions: { python: probe.pythonVersion, ...probe.packages },
      files,
    };
    writeFileSync(join(bundleRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    verifyManagedRuntimeBundle(bundleRoot);
    renameSync(bundleRoot, outputPath);
    return { outputPath, manifest };
  } finally {
    rmSync(buildRoot, { recursive: true, force: true });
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
