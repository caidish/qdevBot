import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  attestWindowsAuthenticodeHost,
  authenticodeIsConfigured,
  preflightWindowsAuthenticode,
  readAuthenticodeRequest,
  refreshWindowsSandboxHostAttestation,
  signWindowsApplication,
  signWindowsExecutable,
  verifyWindowsSandboxHostAttestation,
} from "../../desktop/shell/windows-authenticode.mjs";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "../desktop/posix-support.js";
import {
  buildWindowsInstaller,
  createWindowsInstallerManifest,
  verifyWindowsInstallerPayload,
} from "../../desktop/shell/build-windows-installer.mjs";
import { sha256File, sha256Text, sha256Tree, treeEntries } from "../../desktop/shell/integrity.mjs";

const roots: string[] = [];

function write(path: string, value: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, value);
}

function installerFixture() {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-windows-installer-test-"));
  roots.push(root);
  const appPath = join(root, "VSCode-win32-x64");
  const packageManifestPath = join(root, "PACKAGE-windows-x64.json");
  write(join(appPath, "QDevBot Desktop.exe"), "signed main fixture\n");
  write(join(appPath, "resources", "native.node"), "signed native fixture\n");
  write(join(appPath, "resources", "helper.dll"), "signed helper fixture\n");
  write(join(appPath, "resources", "app", "main.js"), "export {};\n");
  const sandboxHost = join(appPath, "resources", "app", "extensions", "qdevbot-desktop", "adapter", "desktop", "qdevbot-windows-sandbox-host.exe");
  write(sandboxHost, "signed sandbox host fixture\n");
  write(`${sandboxHost}.attestation.json`, JSON.stringify({
    schemaVersion: 1,
    providerId: "qdevbot.windows-appcontainer-job",
    policyRevision: "qdevbot.windows-appcontainer-job/3",
    sourceSha256: "b".repeat(64),
    executableSha256: sha256File(sandboxHost),
  }));
  write(join(appPath, "resources", "app", "product.json"), JSON.stringify({
    applicationName: "qdevbot-desktop",
    nameLong: "QDevBot Desktop",
    win32AppUserModelId: "QDevBot.Desktop",
    win32ShellNameShort: "QDevBot Desktop",
    win32DirName: "QDevBot Desktop",
    urlProtocol: "qdevbot-desktop",
  }));
  const peHashes = treeEntries(appPath, { rejectSymlinks: true })
    .filter((entry): entry is { path: string; sha256: string; size: number } => "sha256" in entry && /\.(?:exe|dll|node)$/i.test(entry.path))
    .map((entry) => [entry.path, entry.sha256]);
  const packageManifest = {
    schemaVersion: 1,
    kind: "qdevbot-code-oss-windows-phase-one",
    arch: "x64",
    universal: false,
    appDirectory: "VSCode-win32-x64",
    appSha256: sha256Tree(appPath),
    authenticode: {
      schemaVersion: 1,
      status: "verified",
      digestAlgorithm: "sha256",
      timestampProtocol: "rfc3161",
      timestampUrl: "http://timestamp.example.test/",
      certificate: { thumbprint: "A".repeat(40) },
      signedFileCount: peHashes.length,
      signedFilesSha256: sha256Text(JSON.stringify(peHashes)),
    },
  };
  write(packageManifestPath, `${JSON.stringify(packageManifest, null, 2)}\n`);
  return { root, appPath, packageManifestPath, packageManifest };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Windows Authenticode release signing", () => {
  it("accepts one exact store certificate and a credential-free RFC3161 endpoint", () => {
    const request = readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_THUMBPRINT: ` ${"a".repeat(20)} ${"b".repeat(20)} `,
      QDEVBOT_AUTHENTICODE_TIMESTAMP_URL: "http://timestamp.example.test/rfc3161",
    });

    expect(request).toEqual({
      timestampUrl: "http://timestamp.example.test/rfc3161",
      thumbprint: `${"A".repeat(20)}${"B".repeat(20)}`,
      pfxPath: null,
      pfxPassword: null,
    });
    expect(authenticodeIsConfigured({ QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(40) })).toBe(true);
    expect(authenticodeIsConfigured({})).toBe(false);
  });

  it("accepts a bounded PFX only with a separate password", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-authenticode-test-"));
    roots.push(root);
    const pfx = join(root, "release.pfx");
    writeFileSync(pfx, "fixture certificate bytes");

    expect(readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_PFX: pfx,
      QDEVBOT_AUTHENTICODE_PFX_PASSWORD: "fixture-only-password",
    })).toMatchObject({
      timestampUrl: "http://timestamp.digicert.com/",
      pfxPath: pfx,
      pfxPassword: "fixture-only-password",
      thumbprint: null,
    });
    expect(() => readAuthenticodeRequest({ QDEVBOT_AUTHENTICODE_PFX: pfx }))
      .toThrow(/PFX_PASSWORD is required/);
  });

  it("fails closed on missing, ambiguous, malformed, or insecure signing inputs", () => {
    expect(() => readAuthenticodeRequest({})).toThrow(/requires.*THUMBPRINT.*PFX/i);
    expect(() => readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(40),
      QDEVBOT_AUTHENTICODE_PFX: "C:\\release.pfx",
    })).toThrow(/either.*never both/i);
    expect(() => readAuthenticodeRequest({ QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(39) }))
      .toThrow(/exact SHA-1/);
    expect(() => readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(40),
      QDEVBOT_AUTHENTICODE_TIMESTAMP_URL: "ftp://timestamp.example.test",
    })).toThrow(/credential-free HTTP\(S\)/);
    expect(() => readAuthenticodeRequest({
      QDEVBOT_AUTHENTICODE_THUMBPRINT: "A".repeat(40),
      QDEVBOT_AUTHENTICODE_TIMESTAMP_URL: "https://user:pass@timestamp.example.test/#unsafe",
    })).toThrow(/credential-free HTTP\(S\)/);
    expect(() => signWindowsApplication("C:\\QDevBot", { platform: "darwin" }))
      .toThrow(/requires Windows/);
    expect(() => signWindowsExecutable("C:\\QDevBot Installer.exe", { platform: "darwin" }))
      .toThrow(/regular non-symlink file|requires Windows/);
    expect(() => preflightWindowsAuthenticode({ platform: "darwin" }))
      .toThrow(/preflight requires Windows/);
  });

  it("refreshes the Windows sandbox-host attestation after Authenticode changes executable bytes", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-signed-sandbox-host-test-"));
    roots.push(root);
    const executable = join(root, "qdevbot-windows-sandbox-host.exe");
    const attestation = `${executable}.attestation.json`;
    writeFileSync(executable, "unsigned helper bytes\n");
    writeFileSync(attestation, `${JSON.stringify({
      schemaVersion: 1,
      providerId: "qdevbot.windows-appcontainer-job",
      policyRevision: "qdevbot.windows-appcontainer-job/3",
      sourceSha256: "c".repeat(64),
      executableSha256: sha256File(executable),
    })}\n`);

    writeFileSync(executable, "signed helper bytes\n");
    expect(() => verifyWindowsSandboxHostAttestation(executable)).toThrow(/does not match the signed executable/);

    const refreshed = refreshWindowsSandboxHostAttestation(executable);
    expect(refreshed).toMatchObject({
      executableSha256: sha256File(executable),
      refreshed: true,
    });
    expect(JSON.parse(readFileSync(attestation, "utf8")).executableSha256).toBe(sha256File(executable));
    expect(verifyWindowsSandboxHostAttestation(executable)).toMatchObject({
      executableSha256: sha256File(executable),
      refreshed: false,
    });
  });

  it("binds the signed package, exact payload inventory, product identity, and install surfaces into one installer manifest", () => {
    const item = installerFixture();
    const manifest = createWindowsInstallerManifest(item);

    expect(manifest).toMatchObject({
      schemaVersion: 1,
      kind: "qdevbot-windows-user-installer",
      productId: "QDevBot.Desktop",
      architecture: "x64",
      applicationDirectory: "VSCode-win32-x64",
      applicationExecutable: "VSCode-win32-x64/QDevBot Desktop.exe",
      packageManifestFile: "PACKAGE-windows-x64.json",
      packageManifestSha256: sha256File(item.packageManifestPath),
      applicationSha256: sha256Tree(item.appPath),
      authenticodeStatus: "verified",
      signerThumbprint: "A".repeat(40),
      appUserModelId: "QDevBot.Desktop",
      urlProtocol: "qdevbot-desktop",
      shellName: "QDevBot Desktop",
      installDirectoryName: "QDevBot Desktop",
    });
    expect(manifest.fileCount).toBe(manifest.files.length);
    expect(manifest.files.filter((entry: { pe: boolean }) => entry.pe)).toHaveLength(4);
    expect(manifest.filesSha256).toBe(sha256Text(JSON.stringify(manifest.files)));

    const payload = join(item.root, "payload");
    mkdirSync(payload);
    cpSync(item.appPath, join(payload, "VSCode-win32-x64"), { recursive: true });
    cpSync(item.packageManifestPath, join(payload, "PACKAGE-windows-x64.json"));
    expect(verifyWindowsInstallerPayload(payload, manifest)).toMatchObject({
      fileCount: manifest.fileCount,
      totalBytes: manifest.totalBytes,
    });
  });

  it("accepts explicitly unsigned packages while refusing ambiguous, extra, tampered, and linked payloads", () => {
    const unsigned = installerFixture();
    write(unsigned.packageManifestPath, `${JSON.stringify({ ...unsigned.packageManifest, authenticode: { schemaVersion: 1, status: "unsigned" } })}\n`);
    expect(createWindowsInstallerManifest(unsigned)).toMatchObject({
      authenticodeStatus: "unsigned",
      signerThumbprint: null,
    });

    const ambiguous = installerFixture();
    write(ambiguous.packageManifestPath, `${JSON.stringify({
      ...ambiguous.packageManifest,
      authenticode: { schemaVersion: 1, status: "unsigned", certificate: { thumbprint: "A".repeat(40) } },
    })}\n`);
    expect(() => createWindowsInstallerManifest(ambiguous)).toThrow(/exactly verified or explicitly unsigned/i);

    const item = installerFixture();
    const manifest = createWindowsInstallerManifest(item);
    const payload = join(item.root, "payload");
    mkdirSync(payload);
    cpSync(item.appPath, join(payload, "VSCode-win32-x64"), { recursive: true });
    cpSync(item.packageManifestPath, join(payload, "PACKAGE-windows-x64.json"));
    write(join(payload, "extra.txt"), "unmanifested\n");
    expect(() => verifyWindowsInstallerPayload(payload, manifest)).toThrow(/inventory is not exact/i);
    rmSync(join(payload, "extra.txt"));
    write(join(payload, "VSCode-win32-x64", "resources", "app", "main.js"), "tampered\n");
    expect(() => verifyWindowsInstallerPayload(payload, manifest)).toThrow(/does not match/i);

    const linked = installerFixture();
    const target = join(linked.appPath, "resources", "app", "main.js");
    const path = join(linked.appPath, "linked.js");
    if (!symlinksAllowed(linked.appPath)) {
      expectSymlinkPlantingRefused(target, path);
      return;
    }
    symlinkSync(target, path);
    expect(() => createWindowsInstallerManifest(linked)).toThrow(/symbolic link/i);
  });

  it("keeps native installation user-scoped, atomic, reversible, and separate from user data", () => {
    const source = readFileSync(fileURLToPath(new URL("../../desktop/shell/windows-installer.cs", import.meta.url)), "utf8");

    expect(source).toContain('Environment.SpecialFolder.LocalApplicationData');
    expect(source).toContain('Path.Combine(local, "Programs", manifest.installDirectoryName)');
    expect(source).toContain("MoveDirectory(target, backup)");
    expect(source).toContain("MoveDirectory(stage, target)");
    expect(source).toContain("MoveDirectory(backup, target)");
    expect(source).toContain("Directory.Move(ExtendedPath(source), ExtendedPath(destination))");
    expect(source).toContain('"INSTALL-STATE.json"');
    expect(source).toContain('"Software\\\\Classes\\\\" + manifest.urlProtocol');
    expect(source).toContain('AppUserModelIdKey');
    expect(source).toContain(String.raw`return Quote(executable) + " \"--open-url\" \"--\" \"%1\"";`);
    expect(source).toContain(String.raw`return Quote(executable) + " --open-url -- \"%1\"";`);
    expect(source).toContain("IsOwnedProtocolCommand(prior, executable)");
    expect(source).toContain('"Uninstall QDevBot Desktop.exe"');
    expect(source).toContain('private const string LongPathPrefix = @"\\\\?\\";');
    expect(source).toContain('AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false)');
    expect(source).toContain('AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false)');
    expect(source).toContain("File.GetAttributes(ExtendedPath(path))");
    expect(source).toContain("Directory.GetFiles(ExtendedPath(path)).Select(NormalPath).ToArray()");
    expect(source).toContain("Console.Error.WriteLine(error.ToString())");
    expect(source).toContain('bool verifyOnly = args.Length == 1 && args[0] == "--verify";');
    expect(source).toContain("bool interactive = args.Length == 0;");
    expect(source).toContain('if (interactive) MessageBoxW(IntPtr.Zero, "QDevBot Desktop was installed successfully.');
    expect(source).toContain('if (interactive) MessageBoxW(IntPtr.Zero, error.Message, "QDevBot Desktop installer failed"');
    expect(source).toContain("IPropertyStore store = (IPropertyStore)link");
    expect(source).toContain("ContainsUtf16String(linkPath, appUserModelId)");
    expect(source).toContain("if (FileExists(link)) DeleteFile(link);");
    expect(source).toContain("string desktop = DesktopShortcut(manifest);");
    expect(source).toContain('Shortcut.Create(desktop, executable, Path.GetDirectoryName(executable), manifest.shellName, manifest.appUserModelId, "--reuse-window");');
    expect(source).toContain('Shortcut.Validate(desktop, executable, manifest.appUserModelId, "--reuse-window");');
    expect(source).toContain('Console.Error.WriteLine("[windows-installer] " + message)');
    expect(source).not.toMatch(/\.qdevbot(?:-desktop)?["']/i);
    expect(source).not.toContain('Environment.SpecialFolder.UserProfile');
  });

  it("does not allow a cross-platform or cross-architecture installer build to begin", () => {
    expect(() => buildWindowsInstaller({ platform: "darwin", arch: "x64" })).toThrow(/requires Windows/i);
    expect(() => buildWindowsInstaller({ platform: "win32", arch: "arm64" })).toThrow(/supports x64 only/i);
  });

  it.runIf(process.platform === "win32")("compiles the native installer with the in-box x64 C# toolchain", () => {
    const item = installerFixture();
    const manifestPath = join(item.root, "INSTALLER-MANIFEST.json");
    const executable = join(item.root, "QDevBot Desktop Installer.exe");
    write(manifestPath, `${JSON.stringify(createWindowsInstallerManifest(item), null, 2)}\n`);
    const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
    expect(systemRoot).toBeTruthy();
    const compiler = [
      join(systemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
      join(systemRoot!, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
    ].find(existsSync);
    expect(compiler).toBeTruthy();
    execFileSync(compiler!, [
      "/nologo",
      "/optimize+",
      "/target:winexe",
      "/platform:x64",
      "/reference:System.Web.Extensions.dll",
      `/resource:${manifestPath},QDevBot.Installer.Manifest.json`,
      `/out:${executable}`,
      fileURLToPath(new URL("../../desktop/shell/windows-installer.cs", import.meta.url)),
    ], { stdio: "pipe" });
    expect(existsSync(executable)).toBe(true);
  });

  it.runIf(process.platform === "win32")("attests the real Windows certificate store and SDK SignTool", () => {
    expect(attestWindowsAuthenticodeHost()).toMatchObject({
      schemaVersion: 1,
      status: "available",
      certificateStore: "CurrentUser/My",
      powershellSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      signtoolSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
  });
});
