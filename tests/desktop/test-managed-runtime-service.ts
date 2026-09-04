import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DesktopManagedRuntimeService,
  type DesktopManagedRuntimeManifest,
  type DesktopManagedRuntimeProgress,
} from "../../src/desktop/managed-runtime-service.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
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
    },
  };
}

function makeFixture(options: { omitMarkerAttestation?: boolean; escapingLink?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-managed-runtime-"));
  roots.push(root);
  const source = join(root, "source");
  const bundle = join(root, "bundle");
  const managedPath = join(root, "state", "managed");
  mkdirSync(join(source, "bin"), { recursive: true });
  mkdirSync(join(source, "share"), { recursive: true });
  mkdirSync(join(source, "lib", "python3.13", "site-packages"), { recursive: true });
  mkdirSync(bundle);
  const pythonPath = join(source, "bin", "python");
  const markerPath = join(source, "share", "marker.txt");
  const modulePath = join(source, "lib", "python3.13", "site-packages", "demo_runtime.py");
  writeFileSync(pythonPath, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(pythonPath, 0o755);
  writeFileSync(markerPath, "qdevbot-managed-runtime\n", "utf8");
  writeFileSync(modulePath, "RUNTIME_MARKER = True\n", "utf8");

  const files: DesktopManagedRuntimeManifest["files"] = {
    "bin/python": { sha256: sha256(pythonPath) },
    "lib/python3.13/site-packages/demo_runtime.py": { sha256: sha256(modulePath) },
  };
  if (!options.omitMarkerAttestation) files["share/marker.txt"] = { sha256: sha256(markerPath) };
  if (options.escapingLink) {
    const outsideTarget = "../../../../../../../../../../../../../../../../../../../../etc/hosts";
    symlinkSync(outsideTarget, join(source, "share", "outside"));
    files["share/outside"] = { symlink: outsideTarget };
  }

  const archivePath = join(bundle, "runtime.tar.gz");
  execFileSync("tar", ["-czf", archivePath, "-C", source, "."]);
  const manifest: DesktopManagedRuntimeManifest = {
    schemaVersion: 1,
    runtimeId: "qdevbot-python-3.13.5",
    platform: platform(),
    arch: arch(),
    archive: "runtime.tar.gz",
    archiveSha256: sha256(archivePath),
    pythonRelativePath: "bin/python",
    versions: compatibleProbe().packages as Record<string, string>,
    files,
  };
  manifest.versions = { python: "3.13.5", ...manifest.versions };
  const manifestPath = join(bundle, "manifest.json");
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

  const progress: DesktopManagedRuntimeProgress[] = [];
  const service = new DesktopManagedRuntimeService({
    managedPath,
    manifestPath,
    probeRunner: compatibleProbe,
    onProgress: (event) => progress.push(event),
  });
  return { root, source, bundle, managedPath, manifestPath, archivePath, manifest, progress, service };
}

describe("DesktopManagedRuntimeService", () => {
  it("installs an exact release and activates it through an atomic managed link", () => {
    const fixture = makeFixture();

    expect(fixture.service.status()).toMatchObject({ state: "not-installed", versions: {} });
    const installed = fixture.service.install();

    expect(installed).toMatchObject({
      state: "ready",
      runtimeId: "qdevbot-python-3.13.5",
      versions: compatibleProbe().packages,
    });
    expect(installed.versions.python).toBe("3.13.5");
    expect(lstatSync(fixture.managedPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(fixture.managedPath)).toBe(installed.releasePath);
    expect(fixture.progress.map((event) => event.phase)).toEqual(["verify", "extract", "probe", "activate", "complete"]);
    expect(fixture.service.install()).toMatchObject({ state: "ready", releasePath: installed.releasePath });
  });

  it("fails closed when the packaged archive does not match its manifest", () => {
    const fixture = makeFixture();
    writeFileSync(fixture.archivePath, "tampered", "utf8");

    expect(() => fixture.service.install()).toThrow(/archive hash/i);
    expect(fixture.service.status().state).toBe("not-installed");
  });

  it("requires explicit confirmation to replace a damaged release and quarantines it", () => {
    const fixture = makeFixture();
    const installed = fixture.service.install();
    writeFileSync(join(installed.releasePath!, "share", "marker.txt"), "tampered\n", "utf8");

    expect(fixture.service.status()).toMatchObject({ state: "invalid", issues: [expect.stringMatching(/does not match/i)] });
    expect(() => fixture.service.install({ repair: true })).toThrow(/explicit confirmation/i);
    expect(fixture.service.install({ repair: true, confirmRepair: true }).state).toBe("ready");
    expect(readdirSync(dirname(installed.releasePath!)).some((name) => name.includes(".replaced-"))).toBe(true);
  });

  it("reports an active older release as update-available and switches atomically without repair", () => {
    const fixture = makeFixture();
    const installed = fixture.service.install();
    const oldRelease = installed.releasePath!;
    const markerPath = join(fixture.source, "share", "marker.txt");
    writeFileSync(markerPath, "qdevbot-managed-runtime-v2\n", "utf8");
    fixture.manifest.files["share/marker.txt"] = { sha256: sha256(markerPath) };
    rmSync(fixture.archivePath);
    execFileSync("tar", ["-czf", fixture.archivePath, "-C", fixture.source, "."]);
    fixture.manifest.archiveSha256 = sha256(fixture.archivePath);
    writeFileSync(fixture.manifestPath, `${JSON.stringify(fixture.manifest, null, 2)}\n`, "utf8");

    const available = fixture.service.status();
    expect(available).toMatchObject({ state: "update-available" });
    expect(available.releasePath).not.toBe(oldRelease);

    const updated = fixture.service.install();
    expect(updated).toMatchObject({ state: "ready" });
    expect(realpathSync(available.releasePath!)).toBe(updated.releasePath);
    expect(realpathSync(fixture.managedPath)).toBe(updated.releasePath);
    expect(lstatSync(oldRelease).isDirectory()).toBe(true);
  });

  it("finds an unchanged retained release by the frozen Python identity after an update", () => {
    const fixture = makeFixture();
    const installed = fixture.service.install();
    const oldRelease = installed.releasePath!;
    const oldPython = join(oldRelease, "bin", "python");
    const oldPythonSha256 = sha256(oldPython);

    const markerPath = join(fixture.source, "share", "marker.txt");
    writeFileSync(markerPath, "qdevbot-managed-runtime-v2\n", "utf8");
    fixture.manifest.files["share/marker.txt"] = { sha256: sha256(markerPath) };
    rmSync(fixture.archivePath);
    execFileSync("tar", ["-czf", fixture.archivePath, "-C", fixture.source, "."]);
    fixture.manifest.archiveSha256 = sha256(fixture.archivePath);
    writeFileSync(fixture.manifestPath, `${JSON.stringify(fixture.manifest, null, 2)}\n`, "utf8");
    fixture.service.install();

    expect(fixture.service.findRetainedPython({
      executableRealPath: oldPython,
      executableSha256: oldPythonSha256,
    })).toEqual({ releasePath: oldRelease, pythonPath: oldPython });

    writeFileSync(oldPython, "#!/bin/sh\nexit 9\n", "utf8");
    expect(fixture.service.findRetainedPython({
      executableRealPath: oldPython,
      executableSha256: oldPythonSha256,
    })).toBeNull();
  });

  it("reports a broken activation link as invalid and repairs it only when confirmed", () => {
    const fixture = makeFixture();
    mkdirSync(dirname(fixture.managedPath), { recursive: true });
    symlinkSync(join(fixture.root, "missing-release"), fixture.managedPath, "dir");

    expect(fixture.service.status()).toMatchObject({ state: "invalid" });
    expect(() => fixture.service.install({ repair: true })).toThrow(/explicit confirmation/i);
    expect(fixture.service.install({ repair: true, confirmRepair: true }).state).toBe("ready");
  });

  it("rejects unattested files and links that escape the isolated release", () => {
    const extraFile = makeFixture({ omitMarkerAttestation: true });
    expect(() => extraFile.service.install()).toThrow(/unattested file/i);

    const escapingLink = makeFixture({ escapingLink: true });
    expect(() => escapingLink.service.install()).toThrow(/link outside|escapes its release/i);
  });

  it("ignores import-hook Python caches only when they derive from attested source", () => {
    const fixture = makeFixture();
    const installed = fixture.service.install();
    const cacheDirectory = join(installed.releasePath!, "lib", "python3.13", "site-packages", "__pycache__");
    mkdirSync(cacheDirectory);
    writeFileSync(join(cacheDirectory, "demo_runtime.cpython-313.pyc"), "generated bytecode", "utf8");
    writeFileSync(join(cacheDirectory, "demo_runtime.cpython-313.opt-beartype0v22v9.pyc"), "generated bytecode", "utf8");

    expect(fixture.service.status()).toMatchObject({ state: "ready" });

    writeFileSync(join(cacheDirectory, "generated_without_source.cpython-313.pyc"), "generated bytecode", "utf8");
    expect(fixture.service.status()).toMatchObject({ state: "invalid" });
  });

  it("refuses installation while another live Desktop process owns the setup lock", () => {
    const fixture = makeFixture();
    const lockPath = join(dirname(fixture.managedPath), "managed-runtime.lock");
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid })}\n`, "utf8");

    expect(() => fixture.service.install()).toThrow(/already running/i);
  });

  it("surfaces missing and malformed packaged manifests without guessing a fallback", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-managed-runtime-missing-"));
    roots.push(root);
    const missing = new DesktopManagedRuntimeService({ managedPath: join(root, "managed"), manifestPath: join(root, "missing.json") });
    expect(missing.status()).toMatchObject({ state: "bundle-missing" });
    expect(() => missing.install()).toThrow(/bundle is missing/i);

    const fixture = makeFixture();
    writeFileSync(fixture.manifestPath, "{}\n", "utf8");
    expect(fixture.service.status()).toMatchObject({ state: "invalid" });
  });
});
