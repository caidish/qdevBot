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
import { dirname, join, relative, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DesktopManagedRuntimeService,
  managedRuntimeReleasesDirectory,
  managedRuntimeReleaseDirectoryName,
  type DesktopManagedRuntimeManifest,
  type DesktopManagedRuntimeProgress,
} from "../../src/desktop/managed-runtime-service.js";
import { pythonForEnvironment } from "../../src/desktop/runtime-environment-service.js";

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
      ...(process.platform === "win32" ? { pywin32: "311" } : {}),
    },
  };
}

function makeFixture(options: {
  omitMarkerAttestation?: boolean;
  escapingLink?: boolean;
  venvConfig?: boolean;
  venvConfigOnOtherPath?: boolean;
  venvConfigStaleField?: boolean;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-managed-runtime-"));
  roots.push(root);
  const source = join(root, "source");
  const bundle = join(root, "bundle");
  const managedPath = join(root, "state", "managed");
  mkdirSync(join(source, "share"), { recursive: true });
  mkdirSync(join(source, "lib", "python3.13", "site-packages"), { recursive: true });
  mkdirSync(bundle);
  const pythonPath = pythonForEnvironment(source, "managed");
  const pythonRelativePath = relative(source, pythonPath).split(sep).join("/");
  mkdirSync(dirname(pythonPath), { recursive: true });
  const markerPath = join(source, "share", "marker.txt");
  const modulePath = join(source, "lib", "python3.13", "site-packages", "demo_runtime.py");
  writeFileSync(pythonPath, "#!/bin/sh\nexit 0\n", "utf8");
  chmodSync(pythonPath, 0o755);
  writeFileSync(markerPath, "qdevbot-managed-runtime\n", "utf8");
  writeFileSync(modulePath, "RUNTIME_MARKER = True\n", "utf8");

  const files: DesktopManagedRuntimeManifest["files"] = {
    [pythonRelativePath]: { sha256: sha256(pythonPath) },
    "lib/python3.13/site-packages/demo_runtime.py": { sha256: sha256(modulePath) },
  };
  if (!options.omitMarkerAttestation) files["share/marker.txt"] = { sha256: sha256(markerPath) };
  if (options.venvConfig || options.venvConfigStaleField) {
    // A build writes an absolute home for wherever it happened to build; the
    // installer must rewrite it for the release it materialises.
    mkdirSync(join(source, "venv"), { recursive: true });
    const fields = ["implementation = CPython", "version_info = 3.13.5"];
    const built = options.venvConfigStaleField ? [...fields, "stale = from-the-build-host"] : fields;
    writeFileSync(
      join(source, "venv", "pyvenv.cfg"),
      [`home = ${join(root, "wherever-it-was-built", "python")}`, ...built].join("\n") + "\n",
      "utf8",
    );
    files["venv/pyvenv.cfg"] = { venvConfig: fields };
  }
  if (options.venvConfigOnOtherPath) {
    files["share/marker.txt"] = { venvConfig: ["implementation = CPython"] } as never;
  }
  if (options.escapingLink) {
    if (process.platform === "win32") {
      const outsideTarget = join(root, "outside-link-target");
      mkdirSync(outsideTarget);
      writeFileSync(join(outsideTarget, "marker.txt"), "outside release\n", "utf8");
      symlinkSync(outsideTarget, join(source, "share", "outside"), "junction");
      files["share/outside"] = { symlink: "../../outside-link-target" };
    } else {
      const outsideTarget = "../../../../../../../../../../../../../../../../../../../../etc/hosts";
      symlinkSync(outsideTarget, join(source, "share", "outside"));
      files["share/outside"] = { symlink: outsideTarget };
    }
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
    pythonRelativePath,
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
  it("uses the platform-specific managed runtime release directory", () => {
    const runtimeRoot = join("/controlled", "qdevbot", "runtime");
    expect(managedRuntimeReleasesDirectory(runtimeRoot, "win32")).toBe(join(runtimeRoot, "r"));
    expect(managedRuntimeReleasesDirectory(runtimeRoot, "darwin")).toBe(join(runtimeRoot, "releases"));
  });

  it("keeps Windows release names below the legacy interpreter path budget", () => {
    const runtimeId = "qdevbot-runtime-win32-x64-py3.12.12-" + "a".repeat(64);
    const hash = "b".repeat(64);

    expect(managedRuntimeReleaseDirectoryName(runtimeId, hash, "win32")).toBe(
      BigInt(`0x${hash.slice(0, 16)}`).toString(36).padStart(13, "0"),
    );
    expect(managedRuntimeReleaseDirectoryName(runtimeId, hash, "darwin")).toBe(`${runtimeId}-${hash.slice(0, 16)}`);
  });

  it("yields after publishing progress before starting the next blocking phase", async () => {
    const fixture = makeFixture();

    const installing = fixture.service.install();
    expect(fixture.progress.map((event) => event.phase)).toEqual(["verify"]);

    await expect(installing).resolves.toMatchObject({ state: "ready" });
    expect(fixture.progress.map((event) => event.phase)).toEqual(["verify", "extract", "probe", "activate", "complete"]);
  });

  it("installs an exact release and activates it through an atomic managed link", async () => {
    const fixture = makeFixture();

    expect(await fixture.service.status()).toMatchObject({ state: "not-installed", versions: {} });
    const installed = await fixture.service.install();

    expect(installed).toMatchObject({
      state: "ready",
      runtimeId: "qdevbot-python-3.13.5",
      versions: compatibleProbe().packages,
    });
    expect(installed.versions.python).toBe("3.13.5");
    expect(lstatSync(fixture.managedPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(fixture.managedPath)).toBe(installed.releasePath);
    expect(dirname(installed.releasePath!)).toBe(
      join(dirname(fixture.managedPath), process.platform === "win32" ? "r" : "releases"),
    );
    expect(fixture.progress.map((event) => event.phase)).toEqual(["verify", "extract", "probe", "activate", "complete"]);
    expect(await fixture.service.install()).toMatchObject({ state: "ready", releasePath: installed.releasePath });
  });

  it("fails closed when the packaged archive does not match its manifest", async () => {
    const fixture = makeFixture();
    writeFileSync(fixture.archivePath, "tampered", "utf8");

    await expect(fixture.service.install()).rejects.toThrow(/archive hash/i);
    expect((await fixture.service.status()).state).toBe("not-installed");
  });

  it("requires explicit confirmation to replace a damaged release and quarantines it", async () => {
    const fixture = makeFixture();
    const installed = await fixture.service.install();
    writeFileSync(join(installed.releasePath!, "share", "marker.txt"), "tampered\n", "utf8");

    expect(await fixture.service.status()).toMatchObject({ state: "invalid", issues: [expect.stringMatching(/does not match/i)] });
    await expect(fixture.service.install({ repair: true })).rejects.toThrow(/explicit confirmation/i);
    expect((await fixture.service.install({ repair: true, confirmRepair: true })).state).toBe("ready");
    expect(readdirSync(dirname(installed.releasePath!)).some((name) => name.includes(".replaced-"))).toBe(true);
  });

  it("reports an active older release as update-available and switches atomically without repair", async () => {
    const fixture = makeFixture();
    const installed = await fixture.service.install();
    const oldRelease = installed.releasePath!;
    const markerPath = join(fixture.source, "share", "marker.txt");
    writeFileSync(markerPath, "qdevbot-managed-runtime-v2\n", "utf8");
    fixture.manifest.files["share/marker.txt"] = { sha256: sha256(markerPath) };
    rmSync(fixture.archivePath);
    execFileSync("tar", ["-czf", fixture.archivePath, "-C", fixture.source, "."]);
    fixture.manifest.archiveSha256 = sha256(fixture.archivePath);
    writeFileSync(fixture.manifestPath, `${JSON.stringify(fixture.manifest, null, 2)}\n`, "utf8");

    const available = await fixture.service.status();
    expect(available).toMatchObject({ state: "update-available" });
    expect(available.releasePath).not.toBe(oldRelease);

    const updated = await fixture.service.install();
    expect(updated).toMatchObject({ state: "ready" });
    expect(realpathSync(available.releasePath!)).toBe(updated.releasePath);
    expect(realpathSync(fixture.managedPath)).toBe(updated.releasePath);
    expect(lstatSync(oldRelease).isDirectory()).toBe(true);
  });

  it("finds an unchanged retained release by the frozen Python identity after an update", async () => {
    const fixture = makeFixture();
    const installed = await fixture.service.install();
    const oldRelease = installed.releasePath!;
    const oldPython = pythonForEnvironment(oldRelease, "managed");
    const oldPythonSha256 = sha256(oldPython);

    const markerPath = join(fixture.source, "share", "marker.txt");
    writeFileSync(markerPath, "qdevbot-managed-runtime-v2\n", "utf8");
    fixture.manifest.files["share/marker.txt"] = { sha256: sha256(markerPath) };
    rmSync(fixture.archivePath);
    execFileSync("tar", ["-czf", fixture.archivePath, "-C", fixture.source, "."]);
    fixture.manifest.archiveSha256 = sha256(fixture.archivePath);
    writeFileSync(fixture.manifestPath, `${JSON.stringify(fixture.manifest, null, 2)}\n`, "utf8");
    await fixture.service.install();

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

  it("reports a broken activation link as invalid and repairs it only when confirmed", async () => {
    const fixture = makeFixture();
    mkdirSync(dirname(fixture.managedPath), { recursive: true });
    const missingRelease = join(fixture.root, "missing-release");
    if (process.platform === "win32") {
      mkdirSync(missingRelease);
      symlinkSync(missingRelease, fixture.managedPath, "junction");
      rmSync(missingRelease, { recursive: true });
    } else {
      symlinkSync(missingRelease, fixture.managedPath, "dir");
    }

    expect(await fixture.service.status()).toMatchObject({ state: "invalid" });
    await expect(fixture.service.install({ repair: true })).rejects.toThrow(/explicit confirmation/i);
    expect((await fixture.service.install({ repair: true, confirmRepair: true })).state).toBe("ready");
  });

  it("rejects unattested files and links that escape the isolated release", async () => {
    const extraFile = makeFixture({ omitMarkerAttestation: true });
    await expect(extraFile.service.install()).rejects.toThrow(/unattested file/i);

    const escapingLink = makeFixture({ escapingLink: true });
    await expect(escapingLink.service.install()).rejects.toThrow(
      /link outside|escapes its release|broken or outside|unattested file/i,
    );
  });

  it("relocates the venv config into the installed release and attests it by content", async () => {
    const fixture = makeFixture({ venvConfig: true });
    const installed = await fixture.service.install();

    // The bundle was built elsewhere; the installed tree must point at itself.
    const configPath = join(installed.releasePath!, "venv", "pyvenv.cfg");
    expect(readFileSync(configPath, "utf8")).toBe(
      [`home = ${join(realpathSync(installed.releasePath!), "python")}`,
        "implementation = CPython", "version_info = 3.13.5"].join("\n") + "\n",
    );
    expect(await fixture.service.status()).toMatchObject({ state: "ready" });

    // Everything except home is still pinned exactly.
    writeFileSync(configPath, readFileSync(configPath, "utf8").replace("CPython", "Jython"), "utf8");
    expect(await fixture.service.status()).toMatchObject({ state: "invalid" });
  });

  it("rejects a home that does not belong to the tree being verified", async () => {
    const fixture = makeFixture({ venvConfig: true });
    const installed = await fixture.service.install();
    const configPath = join(installed.releasePath!, "venv", "pyvenv.cfg");

    writeFileSync(
      configPath,
      readFileSync(configPath, "utf8").replace(/^home = .*$/m, "home = C:\\elsewhere\\python"),
      "utf8",
    );

    expect(await fixture.service.status()).toMatchObject({ state: "invalid" });
  });

  it("confines content-rule attestation to the venv config alone", async () => {
    // Allowing it on any other path would let a manifest opt that file out of
    // hashing entirely, which is the property the rule must not weaken.
    const fixture = makeFixture({ venvConfigOnOtherPath: true });
    await expect(fixture.service.install()).rejects.toThrow(/invalid file attestation/i);
  });

  it("normalises the venv config to exactly the fields the manifest records", async () => {
    // Relocation rewrites the file from the manifest, so the manifest is the
    // authority and nothing the build host left behind can survive into a
    // release — including a field the manifest never listed.
    const fixture = makeFixture({ venvConfigStaleField: true });
    const installed = await fixture.service.install();

    const config = readFileSync(join(installed.releasePath!, "venv", "pyvenv.cfg"), "utf8");
    expect(config).not.toContain("stale = from-the-build-host");
    expect(config).toBe(
      [`home = ${join(realpathSync(installed.releasePath!), "python")}`,
        "implementation = CPython", "version_info = 3.13.5"].join("\n") + "\n",
    );
  });

  it("ignores import-hook Python caches only when they derive from attested source", async () => {
    const fixture = makeFixture();
    const installed = await fixture.service.install();
    const cacheDirectory = join(installed.releasePath!, "lib", "python3.13", "site-packages", "__pycache__");
    mkdirSync(cacheDirectory);
    writeFileSync(join(cacheDirectory, "demo_runtime.cpython-313.pyc"), "generated bytecode", "utf8");
    writeFileSync(join(cacheDirectory, "demo_runtime.cpython-313.opt-beartype0v22v9.pyc"), "generated bytecode", "utf8");

    expect(await fixture.service.status()).toMatchObject({ state: "ready" });

    writeFileSync(join(cacheDirectory, "unattested_module.cpython-313.pyc"), "not derived", "utf8");
    expect(await fixture.service.status()).toMatchObject({ state: "invalid" });

    // Second counterexample checked on its own: remove the first so it cannot mask this one.
    rmSync(join(cacheDirectory, "unattested_module.cpython-313.pyc"));
    writeFileSync(join(cacheDirectory, "generated_without_source.cpython-313.pyc"), "generated bytecode", "utf8");
    expect(await fixture.service.status()).toMatchObject({ state: "invalid" });
  });

  it("refuses installation while another live Desktop process owns the setup lock", async () => {
    const fixture = makeFixture();
    const lockPath = join(dirname(fixture.managedPath), "managed-runtime.lock");
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid })}\n`, "utf8");

    await expect(fixture.service.install()).rejects.toThrow(/already running/i);
  });

  it("surfaces missing and malformed packaged manifests without guessing a fallback", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-managed-runtime-missing-"));
    roots.push(root);
    const missing = new DesktopManagedRuntimeService({ managedPath: join(root, "managed"), manifestPath: join(root, "missing.json") });
    expect(await missing.status()).toMatchObject({ state: "bundle-missing" });
    await expect(missing.install()).rejects.toThrow(/bundle is missing/i);

    const fixture = makeFixture();
    writeFileSync(fixture.manifestPath, "{}\n", "utf8");
    expect(await fixture.service.status()).toMatchObject({ state: "invalid" });
  });
});
