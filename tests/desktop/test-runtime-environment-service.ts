import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopInstalledPackageDriverAuthority, DesktopRuntimeFingerprint } from "../../src/desktop/contract.js";
import {
  DesktopRuntimeEnvironmentService,
  installedPackageAuthorityMatchesRuntime,
  managedRuntimeReleasesDirectory,
  pythonForEnvironment,
  resolveSelectedPythonLayout,
  RUNTIME_MACHINE_PROBE,
  runtimeFingerprintEvidenceMatches,
  runtimeFingerprintProbeTimeoutMs,
  runtimeMetadataProbeTimeoutMs,
} from "../../src/desktop/runtime-environment-service.js";
import { desktopRuntimeDistributions } from "../../src/desktop/runtime-packages.js";
import type { DesktopEnvironmentKind } from "../../src/desktop/runtime-environment-service.js";
import { expectPrivateMode, expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";
import { prepareCopiedVenvPython } from "../support/copied-venv-python.js";
import { suitePython } from "./suite-python.js";

const ownedRoots = new Set<string>();
function trackedRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  ownedRoots.add(root);
  return root;
}
afterEach(() => {
  for (const root of ownedRoots) rmSync(root, { recursive: true, force: true });
  ownedRoots.clear();
});

/**
 * Builds the layout the host platform actually uses. POSIX puts the interpreter
 * at <env>/bin/python whatever the kind; Windows splits them, keeping python.exe
 * at the Conda environment root and under Scripts for a venv. The kind is
 * therefore a parameter rather than something inferred from the directory name,
 * which is what previously made one shared helper look impossible.
 */
function makeEnvironment(root: string, name: string, kind: DesktopEnvironmentKind = "conda"): string {
  const path = join(root, name);
  const python = pythonForEnvironment(path, kind);
  mkdirSync(dirname(python), { recursive: true });
  if (process.platform === "win32" && kind === "managed") {
    mkdirSync(join(path, "python"), { recursive: true });
    writeFileSync(join(path, "venv", "pyvenv.cfg"), `home = ${join(path, "python")}\nversion = 3.13.5\nrelocatable = true\n`, "utf8");
  }
  const qcodesRoot = process.platform === "win32" && kind === "managed" ? join(path, "venv") : path;
  mkdirSync(join(qcodesRoot, "qcodes", "dist", "schemas"), { recursive: true });
  writeFileSync(python, "#!/bin/sh\n", "utf8");
  writeFileSync(join(qcodesRoot, "qcodes", "dist", "schemas", "station-template.schema.json"), "{}\n", "utf8");
  if (process.platform !== "win32") chmodSync(python, 0o700);
  return path;
}

function compatibleProbe() {
  return {
    pythonVersion: "3.13.5",
    packages: {
      ipykernel: "6.30.0",
      instrmcp: "2.3.5",
      jupyterlab: "4.5.6",
      qcodes: "0.56.0",
      qmeasure: "1.2.7",
      ...(process.platform === "win32" ? { pywin32: "311" } : {}),
    },
  };
}

function fileHash(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function signedManagedFingerprint(releaseId: string): DesktopRuntimeFingerprint {
  const release = `/Users/test/.qdevbot/runtime/releases/${releaseId}`;
  const identity: Omit<DesktopRuntimeFingerprint, "fingerprintHash" | "createdAt"> = {
    schemaVersion: "qdevbot.runtime-fingerprint/1",
    environment: {
      kind: "managed",
      path: "/Users/test/.qdevbot/runtime/managed",
      pythonPath: "/Users/test/.qdevbot/runtime/managed/bin/python",
    },
    python: {
      executableRealPath: `${release}/python/bin/python3.12`,
      executableSha256: "1".repeat(64),
      prefixRealPath: `${release}/venv`,
      basePrefixRealPath: `${release}/python`,
      environmentMarkerSha256: createHash("sha256").update(`build-home:${releaseId}`).digest("hex"),
      basePackagesIncluded: false,
      sitePackagesRealPaths: [`${release}/venv/lib/python3.12/site-packages`],
      siteStartup: {
        policy: "hashed-not-executed-v1",
        targetsAttested: false,
        sha256: "2".repeat(64),
        pthFileCount: 1,
        executablePthFileCount: 1,
      },
      version: "3.12.12",
      implementation: "CPython",
      platform: "Darwin",
      machine: "arm64",
    },
    packages: { instrmcp: "2.4.3", qcodes: "0.56.0" },
    packageArtifacts: {
      instrmcp: {
        version: "2.4.3",
        metadataSha256: "3".repeat(64),
        recordSha256: "4".repeat(64),
        installedFilesSha256: "5".repeat(64),
        recordVerified: true,
        editable: false,
      },
      qcodes: {
        version: "0.56.0",
        metadataSha256: "6".repeat(64),
        recordSha256: "7".repeat(64),
        installedFilesSha256: "8".repeat(64),
        recordVerified: true,
        editable: false,
      },
    },
    qcodesSchema: {
      path: `${release}/venv/lib/python3.12/site-packages/qcodes/dist/schemas/station-template.schema.json`,
      sha256: "9".repeat(64),
    },
    dependencies: [{
      requirement: "qcodes==0.56.0",
      distribution: "qcodes",
      installedVersion: "0.56.0",
      distributionRecordSha256: "7".repeat(64),
      markerApplies: true,
      satisfied: true,
    }],
  };
  return {
    ...identity,
    fingerprintHash: createHash("sha256").update(canonicalJson(identity)).digest("hex"),
    createdAt: "2026-08-12T00:00:00.000Z",
  };
}

function resignFingerprint(fingerprint: DesktopRuntimeFingerprint): DesktopRuntimeFingerprint {
  const { fingerprintHash: _fingerprintHash, createdAt, ...identity } = fingerprint;
  return {
    ...identity,
    fingerprintHash: createHash("sha256").update(canonicalJson(identity)).digest("hex"),
    createdAt,
  };
}

describe("installedPackageAuthorityMatchesRuntime", () => {
  it("ignores QDevBot-managed Runtime updates but rejects target package changes and user-managed drift", () => {
    const reviewed = signedManagedFingerprint("runtime-old");
    const authority = {
      runtimeFingerprintHash: reviewed.fingerprintHash,
      pythonExecutableRealPath: reviewed.python.executableRealPath,
      pythonExecutableSha256: reviewed.python.executableSha256,
      distribution: "qcodes",
      version: reviewed.packages.qcodes!,
      packageArtifact: structuredClone(reviewed.packageArtifacts.qcodes!),
    } as DesktopInstalledPackageDriverAuthority;
    const current = resignFingerprint({
      ...signedManagedFingerprint("runtime-current"),
      packages: { qcodes: "0.56.0", instrmcp: "2.4.4" },
      packageArtifacts: {
        qcodes: structuredClone(reviewed.packageArtifacts.qcodes!),
        instrmcp: {
          ...reviewed.packageArtifacts.instrmcp!,
          version: "2.4.4",
          installedFilesSha256: "a".repeat(64),
        },
      },
    });

    expect(installedPackageAuthorityMatchesRuntime({
      authority,
      currentRuntime: current,
      currentRuntimeIsPackagedManaged: true,
    })).toBe(true);
    expect(installedPackageAuthorityMatchesRuntime({
      authority,
      currentRuntime: current,
      currentRuntimeIsPackagedManaged: false,
    })).toBe(false);
    expect(installedPackageAuthorityMatchesRuntime({
      authority,
      currentRuntime: resignFingerprint({
        ...current,
        packageArtifacts: {
          ...current.packageArtifacts,
          qcodes: { ...current.packageArtifacts.qcodes!, installedFilesSha256: "b".repeat(64) },
        },
      }),
      currentRuntimeIsPackagedManaged: true,
    })).toBe(false);
    expect(installedPackageAuthorityMatchesRuntime({
      authority,
      currentRuntime: resignFingerprint({
        ...current,
        python: { ...current.python, executableSha256: "c".repeat(64) },
      }),
      currentRuntimeIsPackagedManaged: true,
    })).toBe(true);
    expect(installedPackageAuthorityMatchesRuntime({
      authority,
      currentRuntime: resignFingerprint({
        ...current,
        python: { ...current.python, executableSha256: "c".repeat(64) },
      }),
      currentRuntimeIsPackagedManaged: false,
    })).toBe(false);
  });
});

function normalizedDependencies(dependencies: string[]) {
  const normalized: Array<{
    inputIndex: number;
    requirement: string;
    distribution: string;
    installedVersion?: string;
    markerApplies: boolean;
    satisfied: boolean;
  }> = [];
  for (const [inputIndex, raw] of dependencies.entries()) {
    const requirement = raw.replace(/\s+/g, "").replace(/^[A-Za-z0-9_.-]+/, (name) => name.toLowerCase());
    const distribution = requirement.split(/[<>=!~;]/, 1)[0];
    normalized.push({
      inputIndex,
      requirement,
      distribution,
      installedVersion: distribution === "pyvisa" ? "1.15.0" : "0.56.0",
      markerApplies: true,
      satisfied: true,
    });
  }
  return normalized;
}

/**
 * The environment root that owns a fixture interpreter. POSIX always nests it
 * one level below bin/, so two dirnames reach it. Windows only nests a venv
 * interpreter, under Scripts; a Conda interpreter sits directly at the root,
 * where two dirnames overshoot into its parent — which is what made every
 * fingerprint case fail once the fixtures started using the real Windows shape.
 */
function environmentRootOf(pythonPath: string): string {
  if (process.platform !== "win32") return dirname(dirname(pythonPath));
  if (basename(dirname(dirname(pythonPath))).toLowerCase() === "venv") return dirname(dirname(dirname(pythonPath)));
  return basename(dirname(pythonPath)).toLowerCase() === "scripts"
    ? dirname(dirname(pythonPath))
    : dirname(pythonPath);
}

function compatibleFingerprint(pythonPath: string, dependencies: string[] = []) {
  const versions: Record<string, string> = {
    ipykernel: "6.30.0",
    instrmcp: "2.3.5",
    jupyterlab: "4.5.6",
    qcodes: "0.56.0",
    qmeasure: "1.2.7",
    ...(process.platform === "win32" ? { pywin32: "311" } : {}),
  };
  for (const requirement of dependencies) {
    const distribution = requirement.split(/[<>=!~;]/, 1)[0];
    if (distribution === "pyvisa") versions.pyvisa = "1.15.0";
  }
  const artifactEntries = Object.entries(versions).map(([name, version], index) => [name, {
    version,
    metadataSha256: createHash("sha256").update(`metadata:${index}`).digest("hex"),
    recordSha256: createHash("sha256").update(`record:${index}`).digest("hex"),
    installedFilesSha256: createHash("sha256").update(`files:${index}`).digest("hex"),
    recordVerified: true as const,
    editable: false,
  }] as const);
  const artifactByName = Object.fromEntries(artifactEntries);
  const managedWindows = process.platform === "win32" && basename(dirname(dirname(pythonPath))).toLowerCase() === "venv";
  const environmentPath = environmentRootOf(pythonPath);
  const qcodesRoot = managedWindows ? join(environmentPath, "venv") : environmentPath;
  const prefixPath = managedWindows ? join(environmentPath, "venv") : environmentPath;
  const basePrefixPath = managedWindows ? join(environmentPath, "python") : environmentPath;
  return {
    python: {
      executableRealPath: realpathSync(pythonPath),
      executableSha256: fileHash(realpathSync(pythonPath)),
      prefixRealPath: realpathSync(prefixPath),
      basePrefixRealPath: realpathSync(basePrefixPath),
      environmentMarkerSha256: managedWindows ? fileHash(join(environmentPath, "venv", "pyvenv.cfg")) : undefined,
      basePackagesIncluded: false,
      sitePackagesRealPaths: [],
      siteStartup: {
        policy: "hashed-not-executed-v1" as const,
        targetsAttested: false as const,
        sha256: createHash("sha256").update("[]").digest("hex"),
        pthFileCount: 0,
        executablePthFileCount: 0,
      },
      version: "3.13.5",
      implementation: "CPython",
      platform: "Darwin",
      machine: "arm64",
    },
    packages: versions,
    packageArtifacts: artifactByName,
    qcodesSchema: {
      path: realpathSync(join(qcodesRoot, "qcodes", "dist", "schemas", "station-template.schema.json")),
      sha256: fileHash(join(qcodesRoot, "qcodes", "dist", "schemas", "station-template.schema.json")),
    },
    dependencies: dependencies.map((requirement) => ({
      requirement,
      distribution: requirement.split(/[<>=!~ ]/, 1)[0],
      installedVersion: requirement.startsWith("pyvisa") ? "1.15.0" : "0.56.0",
      distributionRecordSha256: artifactByName[requirement.startsWith("pyvisa") ? "pyvisa" : "qcodes"].recordSha256,
      markerApplies: true,
      satisfied: true,
    })),
  };
}

function makeFingerprintService(root: string, conda: string, overrides: ConstructorParameters<typeof DesktopRuntimeEnvironmentService>[0] = {}) {
  const service = new DesktopRuntimeEnvironmentService({
    configDirectory: join(root, "config"),
    managedEnvironmentPath: join(root, "managed"),
    processEnvironment: { CONDA_PREFIX: conda },
    condaEnvironmentRunner: () => [],
    probeRunner: compatibleProbe,
    dependencyNormalizer: (_pythonPath, dependencies) => normalizedDependencies(dependencies),
    fingerprintRunner: (pythonPath, dependencies) => compatibleFingerprint(pythonPath, dependencies),
    ...overrides,
  });
  service.select("conda", conda);
  return service;
}

// The packaged managed runtime is the one layout with no shared shape: POSIX
// activates it through a bin/python shell shim that execs a venv/bin/python
// symlink into the base prefix, while Windows has no shim at all and keeps a
// real python.exe inside venv\\Scripts. resolveSelectedPythonLayout accepts each
// on its own terms, so each gets its own fixture rather than one bent to cover
// both. Everything below this pair is shape-independent and runs on both.
describe("DesktopRuntimeEnvironmentService managed layout", () => {
  it("accepts a content-identical managed runtime after release relocation without weakening artifact checks", () => {
    const previous = signedManagedFingerprint("runtime-old");
    const current = signedManagedFingerprint("runtime-new");

    expect(runtimeFingerprintEvidenceMatches(current, previous)).toBe(true);

    const changedArtifact = structuredClone(current);
    changedArtifact.packageArtifacts.qcodes.installedFilesSha256 = "a".repeat(64);
    expect(runtimeFingerprintEvidenceMatches(resignFingerprint(changedArtifact), previous)).toBe(false);

    const tampered = structuredClone(previous);
    tampered.python.executableSha256 = "b".repeat(64);
    expect(runtimeFingerprintEvidenceMatches(current, tampered)).toBe(false);

    const nonManaged = resignFingerprint({
      ...structuredClone(current),
      environment: { ...current.environment, kind: "venv" },
    });
    expect(runtimeFingerprintEvidenceMatches(nonManaged, previous)).toBe(false);
  });

  it("recognizes only the exact packaged managed-runtime launcher layout", () => {
    const root = trackedRoot("qdevbot-runtime-layout-");
    const release = join(root, "release");
    if (process.platform === "win32") {
      mkdirSync(join(release, "venv", "Scripts"), { recursive: true });
      mkdirSync(join(release, "python"), { recursive: true });
      writeFileSync(join(release, "venv", "pyvenv.cfg"), "relocatable = true\nversion_info = 3.12.12\n", "utf8");
      writeFileSync(join(release, "venv", "Scripts", "python.exe"), "python\n", "utf8");
      symlinkSync(release, join(root, "managed"), "junction");

      const requested = join(root, "managed", "venv", "Scripts", "python.exe");
      expect(resolveSelectedPythonLayout(requested)).toEqual({
        declaredRootRealPath: realpathSync(release),
        prefixRealPath: realpathSync(join(release, "venv")),
        invocationPath: join(realpathSync(join(release, "venv")), "Scripts", "python.exe"),
        executableRealPath: realpathSync(join(release, "venv", "Scripts", "python.exe")),
        managedBasePrefixRealPath: realpathSync(join(release, "python")),
        managedRelocatable: true,
      });

      rmSync(join(release, "python"), { recursive: true });
      expect(resolveSelectedPythonLayout(requested)).toMatchObject({
        declaredRootRealPath: realpathSync(join(release, "venv")),
        prefixRealPath: realpathSync(join(release, "venv")),
        managedRelocatable: false,
      });
      return;
    }
    mkdirSync(join(release, "bin"), { recursive: true });
    mkdirSync(join(release, "venv", "bin"), { recursive: true });
    mkdirSync(join(release, "python", "bin"), { recursive: true });
    writeFileSync(
      join(release, "bin", "python"),
      "#!/bin/sh\nRUNTIME_ROOT=$(CDPATH= cd -- \"$(dirname -- \"$0\")/..\" && pwd -P)\nexec \"$RUNTIME_ROOT/venv/bin/python\" \"$@\"\n",
      { mode: 0o700 },
    );
    writeFileSync(join(release, "venv", "pyvenv.cfg"), "relocatable = true\nversion_info = 3.12.12\n", "utf8");
    writeFileSync(join(release, "python", "bin", "python3.12"), "python\n", { mode: 0o700 });
    symlinkSync("../../python/bin/python3.12", join(release, "venv", "bin", "python"));
    symlinkSync(release, join(root, "managed"));

    expect(resolveSelectedPythonLayout(join(root, "managed", "bin", "python"))).toEqual({
      declaredRootRealPath: realpathSync(release),
      prefixRealPath: realpathSync(join(release, "venv")),
      invocationPath: join(realpathSync(join(release, "venv")), "bin", "python"),
      executableRealPath: realpathSync(join(release, "python", "bin", "python3.12")),
      managedBasePrefixRealPath: realpathSync(join(release, "python")),
      managedRelocatable: true,
    });

    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: compatibleProbe,
    });
    const packaged = signedManagedFingerprint("unused");
    packaged.environment = {
      kind: "managed",
      path: join(root, "managed"),
      pythonPath: join(root, "managed", "bin", "python"),
    };
    packaged.python.executableRealPath = realpathSync(join(release, "python", "bin", "python3.12"));
    packaged.python.prefixRealPath = realpathSync(join(release, "venv"));
    packaged.python.basePrefixRealPath = realpathSync(join(release, "python"));
    expect(service.isPackagedManagedRuntime(packaged)).toBe(true);
    expect(service.isPackagedManagedRuntime({
      ...packaged,
      environment: { ...packaged.environment, path: release },
    })).toBe(false);

    writeFileSync(join(release, "bin", "python"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    expect(resolveSelectedPythonLayout(join(root, "managed", "bin", "python"))).toMatchObject({
      declaredRootRealPath: realpathSync(release),
      prefixRealPath: realpathSync(release),
      managedRelocatable: false,
    });
  });

});

if (process.platform === "win32") describe("DesktopRuntimeEnvironmentService managed layout on Windows", () => {
  it("recognizes only the exact packaged managed-runtime layout", () => {
    const root = trackedRoot("qdevbot-runtime-layout-");
    const release = join(root, "release");
    mkdirSync(join(release, "venv", "Scripts"), { recursive: true });
    mkdirSync(join(release, "python"), { recursive: true });
    writeFileSync(join(release, "venv", "pyvenv.cfg"), "relocatable = true\nversion_info = 3.12.12\n", "utf8");
    // Windows keeps a real interpreter inside the venv instead of a symlink to
    // the base prefix, which is why the containment check below is against the
    // venv rather than against python/.
    writeFileSync(join(release, "venv", "Scripts", "python.exe"), "python\n", "utf8");
    // A junction, not a symlink: Windows grants junction creation to an
    // unprivileged process, and the packaged runtime is activated through one.
    symlinkSync(release, join(root, "managed"), "junction");

    const requested = join(root, "managed", "venv", "Scripts", "python.exe");
    expect(resolveSelectedPythonLayout(requested)).toEqual({
      declaredRootRealPath: realpathSync(release),
      prefixRealPath: realpathSync(join(release, "venv")),
      invocationPath: join(realpathSync(join(release, "venv")), "Scripts", "python.exe"),
      executableRealPath: realpathSync(join(release, "venv", "Scripts", "python.exe")),
      managedBasePrefixRealPath: realpathSync(join(release, "python")),
      managedRelocatable: true,
    });

    // There is no shim to break here, so the layout itself is what decides:
    // remove the base prefix and the release stops qualifying as managed. What
    // it resolves to instead is the venv it structurally is, whose prefix is
    // the venv directory and not the release above it.
    rmSync(join(release, "python"), { recursive: true });
    expect(resolveSelectedPythonLayout(requested)).toMatchObject({
      declaredRootRealPath: realpathSync(join(release, "venv")),
      prefixRealPath: realpathSync(join(release, "venv")),
      managedRelocatable: false,
    });
  });

  it("resolves an ordinary venv to its own prefix rather than to the directory above it", () => {
    // Every Windows venv keeps its interpreter at `venv\Scripts\python.exe`,
    // so the managed layout cannot be recognized by that shape alone. While it
    // was, an ordinary venv was read as a managed runtime, failed the base-prefix
    // guard, and kept a prefix one level too high — the bootstrap then found no
    // `pyvenv.cfg` there and reported the environment as unavailable.
    const root = trackedRoot("qdevbot-plain-venv-");
    mkdirSync(join(root, "venv", "Scripts"), { recursive: true });
    writeFileSync(join(root, "venv", "pyvenv.cfg"), "version_info = 3.12.12\n", "utf8");
    writeFileSync(join(root, "venv", "Scripts", "python.exe"), "python\n", "utf8");

    expect(resolveSelectedPythonLayout(join(root, "venv", "Scripts", "python.exe"))).toMatchObject({
      declaredRootRealPath: realpathSync(join(root, "venv")),
      prefixRealPath: realpathSync(join(root, "venv")),
      managedRelocatable: false,
    });
  });
});

describe("DesktopRuntimeEnvironmentService", () => {
  it("keeps runtime workers bounded while allowing Windows antivirus-filtered scans", () => {
    expect(runtimeMetadataProbeTimeoutMs("win32")).toBe(30_000);
    expect(runtimeMetadataProbeTimeoutMs("linux")).toBe(10_000);
    expect(runtimeMetadataProbeTimeoutMs("darwin")).toBe(10_000);
    expect(runtimeFingerprintProbeTimeoutMs("win32")).toBe(120_000);
    expect(runtimeFingerprintProbeTimeoutMs("linux")).toBe(30_000);
    expect(runtimeFingerprintProbeTimeoutMs("darwin")).toBe(30_000);
  });

  it("discovers managed, Conda, and venv candidates and reports exact compatibility", () => {
    const root = trackedRoot("qdevbot-runtime-env-");
    const conda = makeEnvironment(root, "conda-env");
    const venv = makeEnvironment(root, "venv", "venv");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed-missing"),
      processEnvironment: { CONDA_PREFIX: conda, VIRTUAL_ENV: venv },
      condaEnvironmentRunner: () => [conda],
      probeRunner: compatibleProbe,
    });

    expect(service.list()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "conda",
        path: conda,
        status: "ready",
        versions: {
          qcodes: "0.56.0",
          qmeasure: "1.2.7",
          instrmcp: "2.3.5",
          jupyterlab: "4.5.6",
          ipykernel: "6.30.0",
          python: "3.13.5",
          ...(process.platform === "win32" ? { pywin32: "311" } : {}),
        },
      }),
      expect.objectContaining({ kind: "venv", path: venv, status: "ready" }),
      expect.objectContaining({ kind: "managed", status: "missing", issues: ["Python executable is missing."] }),
    ]));
  });

  it("persists only a ready explicit selection with private permissions", () => {
    const root = trackedRoot("qdevbot-runtime-env-");
    const conda = makeEnvironment(root, "conda-env");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: compatibleProbe,
    });

    expect(service.select("conda", conda)).toMatchObject({ selected: true, status: "ready", path: conda });
    expectPrivateMode(service.selectionPath, 0o600);
    expect(JSON.parse(readFileSync(service.selectionPath, "utf8"))).toEqual({
      schemaVersion: 1,
      selected: { kind: "conda", path: conda },
    });
    expect(service.getSelectedPythonPath()).toBe(pythonForEnvironment(conda, "conda"));
  });

  it("defaults to the managed runtime instead of silently selecting a discovered environment", () => {
    const root = trackedRoot("qdevbot-runtime-env-");
    const conda = makeEnvironment(root, "conda-env");
    const managed = join(root, "managed-missing");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: managed,
      processEnvironment: { CONDA_PREFIX: conda },
      condaEnvironmentRunner: () => [conda],
      probeRunner: compatibleProbe,
    });

    expect(service.list()).toContainEqual(expect.objectContaining({ path: conda, status: "ready", selected: false }));
    expect(service.getSelected()).toMatchObject({ kind: "managed", path: managed, status: "missing", selected: true });
    expect(() => service.getSelectedPythonPath()).toThrow(/no compatible Desktop Python runtime is selected/i);
  });

  it("uses an explicit Desktop Python environment override without persisting a user selection", () => {
    const root = trackedRoot("qdevbot-runtime-env-");
    const conda = makeEnvironment(root, "configured-conda");
    const pythonPath = pythonForEnvironment(conda, "conda");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed-missing"),
      processEnvironment: { QDEVBOT_DESKTOP_PYTHON: pythonPath },
      condaEnvironmentRunner: () => [],
      probeRunner: compatibleProbe,
    });

    expect(service.getSelected()).toMatchObject({
      kind: "conda",
      path: conda,
      pythonPath,
      selected: true,
      status: "ready",
    });
    expect(service.list()).toContainEqual(expect.objectContaining({ path: conda, selected: true, status: "ready" }));
    expect(existsSync(service.selectionPath)).toBe(false);
  });

  it("blocks incompatible selection and surfaces all missing runtime packages", () => {
    const root = trackedRoot("qdevbot-runtime-env-");
    const venv = makeEnvironment(root, "venv", "venv");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: vi.fn(() => ({
        pythonVersion: "3.10.9",
        packages: {
          ipykernel: null,
          instrmcp: null,
          jupyterlab: "4.1.0",
          qcodes: null,
          qmeasure: null,
          ...(process.platform === "win32" ? { pywin32: null } : {}),
        },
      })),
    });

    const probed = service.probe("venv", venv);
    expect(probed.status).toBe("incompatible");
    expect(probed.issues).toEqual(expect.arrayContaining([
      "ipykernel is not installed.",
      "instrmcp is not installed.",
      "qcodes is not installed.",
      "qmeasure is not installed.",
      ...(process.platform === "win32" ? ["pywin32 is not installed."] : []),
      "Python 3.11 or newer is required.",
      "JupyterLab 4.2 or newer is required.",
    ]));
    expect(() => service.select("venv", venv)).toThrow(/not ready/i);
  });

  it("fails closed on a corrupted persisted selection", () => {
    const root = trackedRoot("qdevbot-runtime-env-");
    const config = join(root, "config");
    mkdirSync(config);
    writeFileSync(join(config, "desktop-runtime.json"), JSON.stringify({ schemaVersion: 99, selected: { kind: "conda", path: "relative" } }), "utf8");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: config,
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: compatibleProbe,
    });

    expect(() => service.getSelected()).toThrow(/selection is invalid/i);
  });

  it("attests a stable exact runtime fingerprint bound to canonical dependency requirements", () => {
    const root = trackedRoot("qdevbot-runtime-fingerprint-");
    const conda = makeEnvironment(root, "conda-env");
    const runner = vi.fn((pythonPath: string, dependencies: string[]) => compatibleFingerprint(pythonPath, dependencies));
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: { CONDA_PREFIX: conda },
      condaEnvironmentRunner: () => [],
      probeRunner: compatibleProbe,
      fingerprintRunner: runner,
      dependencyNormalizer: (_pythonPath, dependencies) => normalizedDependencies(dependencies),
    });
    service.select("conda", conda);

    const first = service.fingerprint(["pyvisa>=1.14", "qcodes==0.56.0"]);
    const reordered = service.fingerprint(["qcodes==0.56.0", "pyvisa>=1.14", "qcodes==0.56.0"]);
    expect(first).toMatchObject({
      schemaVersion: "qdevbot.runtime-fingerprint/1",
      fingerprintHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      environment: { kind: "conda", path: conda, pythonPath: pythonForEnvironment(conda, "conda") },
      python: { executableSha256: fileHash(pythonForEnvironment(conda, "conda")), version: "3.13.5" },
      qcodesSchema: { sha256: fileHash(join(conda, "qcodes", "dist", "schemas", "station-template.schema.json")) },
      dependencies: [
        expect.objectContaining({ requirement: "pyvisa>=1.14", satisfied: true }),
        expect.objectContaining({ requirement: "qcodes==0.56.0", satisfied: true }),
      ],
    });
    expect(reordered.fingerprintHash).toBe(first.fingerprintHash);
    expect(reordered.createdAt).not.toBe("");
    expect(runner).toHaveBeenLastCalledWith(pythonForEnvironment(conda, "conda"), ["pyvisa>=1.14", "qcodes==0.56.0"]);
    expect(() => service.fingerprint(["https://example.invalid/package.whl"])).toThrow(/package requirement/i);
  });

  it("re-attests a retained managed release while preserving the frozen logical runtime identity", () => {
    const root = trackedRoot("qdevbot-retained-runtime-fingerprint-");
    const runtimeRoot = join(root, "runtime");
    const releasesRoot = managedRuntimeReleasesDirectory(runtimeRoot);
    const oldRelease = makeEnvironment(releasesRoot, "old-release", "managed");
    const currentRelease = makeEnvironment(releasesRoot, "current-release", "managed");
    const managed = join(runtimeRoot, "managed");
    symlinkSync(currentRelease, managed, "dir");
    const runner = vi.fn((pythonPath: string, dependencies: string[]) => compatibleFingerprint(pythonPath, dependencies));
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: managed,
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: compatibleProbe,
      fingerprintRunner: runner,
      dependencyNormalizer: (_pythonPath, dependencies) => normalizedDependencies(dependencies),
    });
    const recordedEnvironment = {
      kind: "managed" as const,
      path: managed,
      pythonPath: pythonForEnvironment(managed, "managed"),
    };

    const fingerprint = service.fingerprintRetainedManagedRelease(
      oldRelease,
      ["qcodes==0.56.0"],
      recordedEnvironment,
    );

    expect(runner).toHaveBeenCalledWith(pythonForEnvironment(realpathSync(oldRelease), "managed"), ["qcodes==0.56.0"]);
    expect(fingerprint.environment).toEqual(recordedEnvironment);
    expect(fingerprint.python.executableRealPath).toBe(realpathSync(pythonForEnvironment(oldRelease, "managed")));
    expect(() => service.fingerprintRetainedManagedRelease(
      join(root, "outside"),
      [],
      recordedEnvironment,
    )).toThrow(/retained managed release/i);
  });

  it("re-attests an unchanged recorded Conda environment even when another runtime is selected", () => {
    const root = trackedRoot("qdevbot-recorded-conda-fingerprint-");
    const recorded = makeEnvironment(root, "recorded-conda");
    const selected = makeEnvironment(root, "selected-conda");
    const service = makeFingerprintService(root, selected);
    const recordedEnvironment = {
      kind: "conda" as const,
      path: recorded,
      pythonPath: pythonForEnvironment(recorded, "conda"),
    };

    const fingerprint = service.fingerprintRecordedEnvironment(
      recordedEnvironment,
      ["qcodes==0.56.0"],
    );

    expect(fingerprint.environment).toEqual(recordedEnvironment);
    expect(fingerprint.python.executableRealPath).toBe(realpathSync(pythonForEnvironment(recorded, "conda")));
    expect(service.getSelectedPythonPath()).toBe(pythonForEnvironment(selected, "conda"));
  });

  it("reuses one expensive fingerprint during a Station-list verification window", () => {
    const root = trackedRoot("qdevbot-runtime-verification-cache-");
    const conda = makeEnvironment(root, "conda-env");
    const runner = vi.fn((pythonPath: string, dependencies: string[]) => compatibleFingerprint(pythonPath, dependencies));
    const service = makeFingerprintService(root, conda, { fingerprintRunner: runner });
    const dependencies = ["qcodes==0.56.0"];
    const fingerprintHash = service.fingerprint(dependencies).fingerprintHash;
    runner.mockClear();

    expect(service.verifyFingerprint(dependencies, fingerprintHash)).toBe(true);
    expect(service.verifyFingerprint(dependencies, fingerprintHash)).toBe(true);
    expect(service.verifyFingerprint(dependencies, "0".repeat(64))).toBe(false);
    expect(runner).toHaveBeenCalledTimes(1);

    service.invalidateFingerprintVerificationCache();
    expect(service.verifyFingerprint(dependencies, fingerprintHash)).toBe(true);
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it("rejects incomplete or malformed fingerprint evidence", () => {
    const root = trackedRoot("qdevbot-runtime-fingerprint-invalid-");
    const conda = makeEnvironment(root, "conda-env");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: { CONDA_PREFIX: conda },
      condaEnvironmentRunner: () => [],
      probeRunner: compatibleProbe,
      fingerprintRunner: (pythonPath) => ({ ...compatibleFingerprint(pythonPath), packages: { qcodes: "0.56.0" } }),
    });
    service.select("conda", conda);

    expect(() => service.fingerprint()).toThrow(/package identity/i);
  });

  it("names the invalid Python identity fields without their values", () => {
    const root = trackedRoot("qdevbot-runtime-fingerprint-field-");
    const conda = makeEnvironment(root, "conda-env");
    const messageFor = (python: Record<string, unknown>): string => {
      const service = makeFingerprintService(root, conda, {
        fingerprintRunner: (pythonPath, dependencies) => {
          const result = compatibleFingerprint(pythonPath, dependencies);
          return { ...result, python: { ...result.python, ...python } };
        },
      });
      try {
        service.fingerprint();
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      throw new Error("fingerprint unexpectedly succeeded");
    };

    expect(messageFor({ machine: "" })).toBe("Runtime fingerprint Python identity is invalid (machine).");
    const secretPath = join(root, "secret-token-value", "python.exe");
    expect(messageFor({ machine: "", executableRealPath: secretPath })).toBe(
      "Runtime fingerprint Python identity is invalid (executableRealPath, machine).",
    );
  });

  it("returns explicit missing and marker-inapplicable dependency evidence", () => {
    const root = trackedRoot("qdevbot-runtime-fingerprint-missing-");
    const conda = makeEnvironment(root, "conda-env");
    const service = makeFingerprintService(root, conda, {
      dependencyNormalizer: (_pythonPath, dependencies) => dependencies.map((requirement, inputIndex) => ({
        inputIndex,
        requirement,
        distribution: "missing-pkg",
        markerApplies: !requirement.includes("python_version <"),
        satisfied: requirement.includes("python_version <"),
      })),
      fingerprintRunner: (pythonPath, dependencies) => ({
        ...compatibleFingerprint(pythonPath),
        dependencies: dependencies.map((requirement) => ({
          requirement,
          distribution: "missing-pkg",
          markerApplies: !requirement.includes("python_version <"),
          satisfied: requirement.includes("python_version <"),
        })),
      }),
    });

    expect(service.fingerprint(["missing-pkg>=1"]).dependencies).toEqual([{
      requirement: "missing-pkg>=1",
      distribution: "missing-pkg",
      markerApplies: true,
      satisfied: false,
    }]);
    expect(service.fingerprint(['missing-pkg>=1; python_version < "2"']).dependencies).toEqual([{
      requirement: 'missing-pkg>=1; python_version < "2"',
      distribution: "missing-pkg",
      markerApplies: false,
      satisfied: true,
    }]);
  });

  it("fails closed on dependency-normalizer omission, remapping, extras, and credentials", () => {
    const root = trackedRoot("qdevbot-runtime-fingerprint-normalizer-");
    const conda = makeEnvironment(root, "conda-env");
    const omitted = makeFingerprintService(root, conda, {
      dependencyNormalizer: (_pythonPath, dependencies) => normalizedDependencies(dependencies).slice(0, 1),
    });
    expect(() => omitted.fingerprint(["qcodes==0.56.0", "pyvisa>=1.14"])).toThrow(/normalizer returned an invalid result/i);

    const remapped = makeFingerprintService(root, conda, {
      dependencyNormalizer: () => [{
        inputIndex: 0, requirement: "instrmcp==2.3.5", distribution: "instrmcp",
        installedVersion: "2.3.5", markerApplies: true, satisfied: true,
      }],
    });
    expect(() => remapped.fingerprint(["qcodes==0.56.0"])).toThrow(/normalizer returned an invalid result/i);
    expect(() => remapped.fingerprint(["qcodes[visa]>=0.56"])).toThrow(/package requirement/i);
    expect(() => remapped.fingerprint(["qcodes==0.56; token=sk-abcdefgh"])).toThrow(/package requirement/i);
  });

  it("rejects mismatched dependency, schema, and package artifact evidence", () => {
    const root = trackedRoot("qdevbot-runtime-fingerprint-evidence-");
    const conda = makeEnvironment(root, "conda-env");
    const mismatch = makeFingerprintService(root, conda, {
      fingerprintRunner: (pythonPath, dependencies) => {
        const value = compatibleFingerprint(pythonPath, dependencies);
        value.dependencies[0]!.satisfied = false;
        return value;
      },
    });
    expect(() => mismatch.fingerprint(["qcodes==0.56.0"])).toThrow(/dependency fingerprint/i);

    const wrongSchema = makeFingerprintService(root, conda, {
      fingerprintRunner: (pythonPath) => ({
        ...compatibleFingerprint(pythonPath),
        qcodesSchema: { ...compatibleFingerprint(pythonPath).qcodesSchema, sha256: "f".repeat(64) },
      }),
    });
    expect(() => wrongSchema.fingerprint()).toThrow(/schema hash/i);

    const unverifiedRecord = makeFingerprintService(root, conda, {
      fingerprintRunner: (pythonPath) => {
        const value = compatibleFingerprint(pythonPath);
        value.packageArtifacts.qcodes!.recordVerified = false as true;
        return value;
      },
    });
    expect(() => unverifiedRecord.fingerprint()).toThrow(/artifact evidence/i);
  });

  it("strips unknown worker fields and never returns raw probe failures", () => {
    const root = trackedRoot("qdevbot-runtime-fingerprint-redaction-");
    const conda = makeEnvironment(root, "conda-env");
    const secret = "sk-supersecretvalue";
    const sanitized = makeFingerprintService(root, conda, {
      fingerprintRunner: (pythonPath) => {
        const value = compatibleFingerprint(pythonPath) as ReturnType<typeof compatibleFingerprint> & {
          ignoredSecret?: string;
          python: ReturnType<typeof compatibleFingerprint>["python"] & { ignoredSecret?: string };
        };
        value.ignoredSecret = secret;
        value.python.ignoredSecret = secret;
        (value.packageArtifacts.qcodes as typeof value.packageArtifacts.qcodes & { ignoredSecret?: string }).ignoredSecret = secret;
        return value;
      },
    });
    expect(JSON.stringify(sanitized.fingerprint())).not.toContain(secret);

    const failed = makeFingerprintService(root, conda, {
      fingerprintRunner: () => { throw new Error(`/private/secret ${secret} API_KEY=value`); },
    });
    expect(() => failed.fingerprint()).toThrow(/Runtime fingerprint probe failed in the selected environment:/);
    try {
      failed.fingerprint();
    } catch (error) {
      expect(String(error)).not.toContain(secret);
      expect(String(error)).not.toContain("/private/secret");
    }
  });
});

const realInstrMcpPython = suitePython();

describe.skipIf(!existsSync(realInstrMcpPython))("DesktopRuntimeEnvironmentService real worker", () => {
  function pythonCanonicalPath(path: string): string {
    return execFileSync(realInstrMcpPython, [
      "-I", "-S", "-B", "-c",
      "import pathlib, sys; print(pathlib.Path(sys.argv[1]).resolve(strict=True))",
      path,
    ], { encoding: "utf8" }).trim();
  }

  function sitePackages(pythonPath: string, environmentPath: string): string {
    return execFileSync(pythonPath, ["-I", "-S", "-c", [
      "import pathlib, sys, sysconfig",
      "root = pathlib.Path(sys.argv[1]).resolve()",
      "variables = {'base': str(root), 'platbase': str(root), 'installed_base': str(root), 'installed_platbase': str(root)}",
      "print(sysconfig.get_path('purelib', vars=variables))",
    ].join("\n"), environmentPath], { encoding: "utf8" }).trim();
  }

  function copyRuntimeImportPackage(sitePath: string, importName: string): void {
    const sourcePath = JSON.parse(execFileSync(realInstrMcpPython, ["-I", "-B", "-c", [
      "import importlib.util, json, pathlib, sys",
      "spec = importlib.util.find_spec(sys.argv[1])",
      "if spec is None or spec.origin is None: raise SystemExit(1)",
      "path = pathlib.Path(spec.submodule_search_locations[0] if spec.submodule_search_locations else spec.origin).resolve()",
      "print(json.dumps(str(path)))",
    ].join("\n"), importName], { encoding: "utf8" }).trim()) as string;
    const targetPath = join(sitePath, basename(sourcePath));
    rmSync(targetPath, { recursive: true, force: true });
    cpSync(sourcePath, targetPath, { recursive: true, dereference: false });
  }

  function writeSyntheticDistribution(sitePath: string): void {
    const packagePath = join(sitePath, "mutationpkg");
    const distInfoPath = join(sitePath, "mutationpkg-1.0.dist-info");
    mkdirSync(packagePath, { recursive: true });
    mkdirSync(distInfoPath, { recursive: true });
    const sourcePath = join(packagePath, "__init__.py");
    const metadataPath = join(distInfoPath, "METADATA");
    const recordPath = join(distInfoPath, "RECORD");
    writeFileSync(sourcePath, "VALUE = 1\n", "utf8");
    writeFileSync(metadataPath, "Metadata-Version: 2.1\nName: mutationpkg\nVersion: 1.0\n", "utf8");
    const recordLine = (relativePath: string, path: string) => {
      const content = readFileSync(path);
      return `${relativePath},sha256=${createHash("sha256").update(content).digest("base64url")},${content.length}`;
    };
    writeFileSync(recordPath, [
      recordLine("mutationpkg/__init__.py", sourcePath),
      recordLine("mutationpkg-1.0.dist-info/METADATA", metadataPath),
      "mutationpkg-1.0.dist-info/RECORD,,",
    ].join("\n") + "\n", "utf8");
  }

  function writeSyntheticRuntimeDistribution(sitePath: string, name: string, version: string): void {
    const moduleName = name.replace(/[-.]+/g, "_");
    const packagePath = join(sitePath, moduleName);
    const distInfoPath = join(sitePath, `${name}-${version}.dist-info`);
    mkdirSync(packagePath, { recursive: true });
    mkdirSync(distInfoPath, { recursive: true });
    const files: Array<[string, string]> = [];
    const addFile = (relativePath: string, content: string): void => {
      const path = join(sitePath, ...relativePath.split("/"));
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content, "utf8");
      files.push([relativePath, path]);
    };
    addFile(`${moduleName}/__init__.py`, `__version__ = ${JSON.stringify(version)}\n`);
    if (name === "qcodes") {
      addFile("qcodes/dist/schemas/station-template.schema.json", "{}\n");
    }
    addFile(`${name}-${version}.dist-info/METADATA`, `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`);
    const recordPath = join(distInfoPath, "RECORD");
    const recordLines = files.map(([relativePath, path]) => {
      const content = readFileSync(path);
      return `${relativePath},sha256=${createHash("sha256").update(content).digest("base64url")},${content.length}`;
    });
    recordLines.push(`${name}-${version}.dist-info/RECORD,,`);
    writeFileSync(recordPath, `${recordLines.join("\n")}\n`, "utf8");
  }

  function writeSyntheticRuntimeDistributions(sitePath: string): void {
    const versions: Record<string, string> = {
      ipykernel: "1.0.0",
      instrmcp: "1.0.0",
      jupyterlab: "4.5.6",
      qcodes: "0.56.0",
      qmeasure: "1.0.0",
      pywin32: "311",
    };
    for (const name of desktopRuntimeDistributions()) {
      writeSyntheticRuntimeDistribution(sitePath, name, versions[name] ?? "1.0.0");
    }
  }

  function writeSyntheticEditableDistribution(sitePath: string, sourceRoot: string): void {
    const packagePath = join(sourceRoot, "editpkg", "app", "webapp");
    const distInfoPath = join(sitePath, "editpkg-1.0.dist-info");
    mkdirSync(packagePath, { recursive: true });
    mkdirSync(distInfoPath, { recursive: true });
    writeFileSync(join(sourceRoot, "editpkg", "__init__.py"), "VALUE = 1\n", "utf8");
    writeFileSync(join(packagePath, "index.html"), "<main>one</main>\n", "utf8");
    writeFileSync(join(packagePath, "style.css"), "main { color: blue; }\n", "utf8");
    writeFileSync(join(packagePath, "app.js"), "export const value = 1;\n", "utf8");
    const files = new Map<string, string>([
      ["editpkg-1.0.dist-info/METADATA", join(distInfoPath, "METADATA")],
      ["editpkg-1.0.dist-info/direct_url.json", join(distInfoPath, "direct_url.json")],
      ["editpkg-1.0.dist-info/top_level.txt", join(distInfoPath, "top_level.txt")],
      ["editpkg.pth", join(sitePath, "editpkg.pth")],
    ]);
    writeFileSync(files.get("editpkg-1.0.dist-info/METADATA")!, "Metadata-Version: 2.1\nName: editpkg\nVersion: 1.0\n", "utf8");
    writeFileSync(files.get("editpkg-1.0.dist-info/direct_url.json")!, JSON.stringify({
      dir_info: { editable: true },
      url: pathToFileURL(sourceRoot).href,
    }), "utf8");
    writeFileSync(files.get("editpkg-1.0.dist-info/top_level.txt")!, "editpkg\n", "utf8");
    writeFileSync(files.get("editpkg.pth")!, `${sourceRoot}\n`, "utf8");
    const lines = [...files].map(([relativePath, path]) => {
      const content = readFileSync(path);
      return `${relativePath},sha256=${createHash("sha256").update(content).digest("base64url")},${content.length}`;
    });
    lines.push("editpkg-1.0.dist-info/RECORD,,");
    writeFileSync(join(distInfoPath, "RECORD"), `${lines.join("\n")}\n`, "utf8");
  }

  it("attests symlinked and copied venvs without executing .pth hooks and detects package-tree mutation", () => {
    const temporaryRoot = trackedRoot("qdevbot-runtime-real-worker-");
    const root = pythonCanonicalPath(temporaryRoot);
    try {
      const isolatedEnvironment = join(root, "isolated");
      execFileSync(realInstrMcpPython, ["-m", "venv", "--without-pip", isolatedEnvironment], { timeout: 30_000 });
      const isolatedService = new DesktopRuntimeEnvironmentService({
        configDirectory: join(root, "isolated-config"),
        managedEnvironmentPath: join(root, "isolated-managed"),
        processEnvironment: { VIRTUAL_ENV: isolatedEnvironment },
        condaEnvironmentRunner: () => [],
      });
      expect(isolatedService.probe("venv", isolatedEnvironment)).toMatchObject({
        status: "incompatible",
        issues: expect.arrayContaining(["qcodes is not installed.", "instrmcp is not installed."]),
      });
      expect(() => isolatedService.fingerprint()).toThrow(/No compatible Desktop Python runtime/i);
      const isolatedSitePath = sitePackages(pythonForEnvironment(isolatedEnvironment, "venv"), isolatedEnvironment);
      for (const suffix of ["one", "two"]) {
        const duplicatePath = join(isolatedSitePath, `qcodes-${suffix}.dist-info`);
        mkdirSync(duplicatePath, { recursive: true });
        writeFileSync(join(duplicatePath, "METADATA"), `Metadata-Version: 2.1\nName: qcodes\nVersion: 0.56.${suffix === "one" ? "1" : "2"}\n`, "utf8");
      }
      expect(isolatedService.probe("venv", isolatedEnvironment)).toMatchObject({
        status: "incompatible",
        issues: ["Runtime probe failed in the selected environment."],
      });

      const fakeEnvironment = join(root, "fake-symlink");
      const fakePythonPath = pythonForEnvironment(fakeEnvironment, "venv");
      mkdirSync(dirname(fakePythonPath), { recursive: true });
      if (symlinksAllowed(dirname(fakePythonPath))) {
        symlinkSync(realpathSync(realInstrMcpPython), fakePythonPath);
        const fakeService = new DesktopRuntimeEnvironmentService({
          configDirectory: join(root, "fake-config"),
          managedEnvironmentPath: join(root, "fake-managed"),
          processEnvironment: {},
          condaEnvironmentRunner: () => [],
        });
        expect(fakeService.probe("venv", fakeEnvironment)).toMatchObject({
          status: "incompatible",
          issues: ["Runtime probe failed in the selected environment."],
        });
      } else {
        expectSymlinkPlantingRefused(realpathSync(realInstrMcpPython), fakePythonPath);
      }

      for (const [name, copy] of [["linked", false], ["copied", true]] as const) {
        const environmentPath = join(root, name);
        execFileSync(realInstrMcpPython, ["-m", "venv", "--without-pip", "--system-site-packages", ...(copy ? ["--copies"] : []), environmentPath], { timeout: 30_000 });
        const pythonPath = pythonForEnvironment(environmentPath, "venv");
        if (copy) {
          prepareCopiedVenvPython(realInstrMcpPython, pythonPath);
          expect(lstatSync(pythonPath).isFile()).toBe(true);
        }
        const sitePath = sitePackages(pythonPath, environmentPath);
        mkdirSync(sitePath, { recursive: true });
        const markerPath = join(root, `${name}-pth-executed`);
        writeFileSync(join(sitePath, "qdevbot-startup-test.pth"), `import pathlib; pathlib.Path(${JSON.stringify(markerPath)}).write_text('executed')\n`, "utf8");
        if (copy) {
          writeSyntheticDistribution(sitePath);
          writeSyntheticEditableDistribution(sitePath, join(root, "editable-source"));
        }
        const service = new DesktopRuntimeEnvironmentService({
          configDirectory: join(root, `${name}-config`),
          managedEnvironmentPath: join(root, `${name}-managed`),
          processEnvironment: { VIRTUAL_ENV: environmentPath },
          condaEnvironmentRunner: () => [],
        });
        const inheritedProbe = service.probe("venv", environmentPath);
        if (inheritedProbe.status !== "ready") {
          copyRuntimeImportPackage(sitePath, "packaging");
          writeSyntheticRuntimeDistributions(sitePath);
          expect(service.probe("venv", environmentPath)).toMatchObject({ status: "ready" });
        }
        service.select("venv", environmentPath);
        const dependencies = copy ? ["editpkg==1.0", "mutationpkg==1.0"] : ["qcodes==0.56.0"];
        const first = service.fingerprint(dependencies);
        if (process.platform === "win32") {
          expect(first.python.machine).toBe(process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE);
        }
        expect(first.python.prefixRealPath).toBe(realpathSync(environmentPath));
        expect(first.python.executableSha256).toBe(fileHash(realpathSync(pythonPath)));
        expect(first.qcodesSchema.path.replaceAll("\\", "/"))
          .toMatch(/qcodes\/dist\/schemas\/station-template\.schema\.json$/);
        expect(first.packageArtifacts.qcodes).toMatchObject({ recordVerified: true, editable: false });
        const instrmcpArtifact = first.packageArtifacts.instrmcp!;
        expect(instrmcpArtifact.recordVerified).toBe(true);
        if (instrmcpArtifact.editable) {
          expect(instrmcpArtifact).toMatchObject({
            editableSourcePolicy: "runtime-tree-v1",
            editableSourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          });
        } else {
          expect(instrmcpArtifact.editableSourcePolicy).toBeUndefined();
          expect(instrmcpArtifact.editableSourceSha256).toBeUndefined();
        }
        expect(existsSync(markerPath)).toBe(false);
        writeFileSync(join(sitePath, "qdevbot-startup-test.pth"), `# changed but not executed\nimport pathlib; pathlib.Path(${JSON.stringify(markerPath)}).write_text('executed')\n`, "utf8");
        const changedStartup = service.fingerprint(dependencies);
        expect(changedStartup.python.siteStartup.sha256).not.toBe(first.python.siteStartup.sha256);
        expect(changedStartup.fingerprintHash).not.toBe(first.fingerprintHash);
        expect(existsSync(markerPath)).toBe(false);
        if (copy) {
          const beforeAsset = changedStartup.packageArtifacts.editpkg!.editableSourceSha256;
          writeFileSync(join(root, "editable-source", "editpkg", "app", "webapp", "app.js"), "export const value = 2;\n", "utf8");
          const changedAsset = service.fingerprint(dependencies);
          expect(changedAsset.packageArtifacts.editpkg!.editableSourceSha256).not.toBe(beforeAsset);
          const cachePath = join(sitePath, "mutationpkg", "__pycache__");
          mkdirSync(cachePath, { recursive: true });
          writeFileSync(join(cachePath, "__init__.cpython-312.pyc"), "generated bytecode\n", "utf8");
          const withGeneratedBytecode = service.fingerprint(dependencies);
          expect(withGeneratedBytecode.packageArtifacts.mutationpkg!.installedFilesSha256)
            .toBe(changedAsset.packageArtifacts.mutationpkg!.installedFilesSha256);
          writeFileSync(join(sitePath, "mutationpkg", "extra.py"), "EXTRA = 1\n", "utf8");
          const withExtra = service.fingerprint(dependencies);
          expect(withExtra.packageArtifacts.mutationpkg!.installedFilesSha256)
            .not.toBe(changedAsset.packageArtifacts.mutationpkg!.installedFilesSha256);
          writeFileSync(join(sitePath, "mutationpkg", "__init__.py"), "VALUE = 2\n", "utf8");
          expect(() => service.fingerprint(dependencies)).toThrow(/artifact evidence/i);
        }
      }
    } finally {
      rmSync(temporaryRoot, { recursive: true, force: true });
    }
  }, 240_000);
});

describe.skipIf(!existsSync(realInstrMcpPython))("runtime fingerprint machine field", () => {
  // On Windows CPython's platform.machine() asks WMI first and treats a WMI
  // timeout as OSError, then falls back to PROCESSOR_ARCHITEW6432 /
  // PROCESSOR_ARCHITECTURE. The stubs below stand in for WMI (no WMI call is
  // made); the probe fragment runs through the product's own isolated launcher,
  // with the environment the fingerprint probe gets.
  it("reports the same machine whether WMI times out or answers", () => {
    const root = trackedRoot("qdevbot-runtime-machine-");
    const service = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
    });
    const runIsolatedPython = (service as unknown as {
      runIsolatedPython(pythonPath: string, args: string[], options: { timeout: number; maxBuffer: number }): string;
    }).runIsolatedPython.bind(service);
    const script = [
      "import json, os, platform, sys",
      "def wmi_times_out(*_args): raise OSError('WMI did not answer in time')",
      "def wmi_answers(architecture):",
      "    def query(table, *_keys):",
      "        if table == 'CPU': return iter([architecture])",
      "        raise OSError('not stubbed')",
      "    return query",
      ...RUNTIME_MACHINE_PROBE,
      "results = {}",
      "for name, query in (('timedOut', wmi_times_out), ('amd64', wmi_answers('9')), ('arm64', wmi_answers('12'))):",
      "    platform._wmi_query = query",
      "    platform._uname_cache = None",
      "    results[name] = runtime_machine()",
      "print(json.dumps(results))",
    ].join("\n");
    const results = JSON.parse(runIsolatedPython(realInstrMcpPython, ["-I", "-S", "-B", "-c", script], {
      timeout: 30_000,
      maxBuffer: 64 * 1024,
    }).trim()) as { timedOut: string; amd64: string; arm64: string };

    expect(results.timedOut).not.toBe("");
    expect(results).toEqual({ timedOut: results.timedOut, amd64: results.timedOut, arm64: results.timedOut });
    if (process.platform === "win32") {
      expect(results.timedOut).toBe(process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE);
    }
  });
});
