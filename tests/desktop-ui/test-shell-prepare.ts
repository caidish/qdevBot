/**
 * SHELL-* reproducibility tests for the Code - OSS base: pin parsing, sha256
 * verification (and hard failure on tampering), patch-queue application, the
 * product brand overlay, and idempotent re-prepare. Runs against a tiny local
 * fixture upstream — never downloads the real ~200 MB tree.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const PREPARE = new URL("../../desktop/shell/prepare.mjs", import.meta.url).pathname;

let root: string;
let cacheDir: string;
let pinPath: string;
let tarballPath: string;

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Build a tiny fake upstream tree and pack it like a GitHub tarball. */
function makeFixtureUpstream(): void {
  const tree = join(root, "upstream");
  mkdirSync(join(tree, "src"), { recursive: true });
  writeFileSync(join(tree, "product.json"), JSON.stringify({ nameShort: "Code - OSS", version: "1.96.2" }, null, 2));
  writeFileSync(join(tree, "package.json"), JSON.stringify({ name: "code-oss-dev", version: "1.96.2" }));
  writeFileSync(join(tree, "src", "hello.txt"), "upstream\n");
  writeFileSync(join(tree, "src", "tsconfig.base.json"), [
    "{",
    '\t"compilerOptions": {',
    '\t\t"baseUrl": ".",',
    '\t\t"paths": {',
    '\t\t\t"vs/*": [',
    '\t\t\t\t"./vs/*"',
    "\t\t\t]",
    "\t\t}",
    "\t}",
    "}",
  ].join("\n"));
  writeFileSync(
    join(tree, "src", "main.ts"),
    "const portable = configurePortable(product);\n\nconst args = parseCLIArgs();\n// Configure static command line arguments\n",
  );
  const commonManagement = join(tree, "src", "vs", "platform", "extensionManagement", "common", "abstractExtensionManagementService.ts");
  mkdirSync(join(commonManagement, ".."), { recursive: true });
  const commonLines = Array.from({ length: 715 }, () => "// fixture");
  commonLines[179] = "\tasync installGalleryExtensions(extensions: InstallExtensionInfo[]): Promise<InstallExtensionResult[]> {";
  commonLines[180] = "\t\tif (!this.galleryService.isEnabled()) {";
  commonLines[203] = "\tasync uninstall(extension: ILocalExtension, options?: UninstallOptions): Promise<void> {";
  commonLines[204] = "\t\tthis.logService.trace('ExtensionManagementService#uninstall', extension.identifier.id);";
  commonLines[275] = "\tprotected async installExtensions(extensions: InstallableExtension[]): Promise<InstallExtensionResult[]> {";
  commonLines[276] = "\t\tconst installExtensionResultsMap = new Map<string, InstallExtensionResult & { profileLocation: URI }>();";
  commonLines[712] = "\tasync uninstallExtensions(extensions: UninstallExtensionInfo[]): Promise<void> {";
  commonLines[713] = "";
  writeFileSync(
    commonManagement,
    commonLines.join("\n"),
  );
  const nodeManagement = join(tree, "src", "vs", "platform", "extensionManagement", "node", "extensionManagementService.ts");
  mkdirSync(join(nodeManagement, ".."), { recursive: true });
  const nodeLines = Array.from({ length: 191 }, () => "// fixture");
  nodeLines[143] = "\tasync install(vsix: URI, options: InstallOptions = {}): Promise<ILocalExtension> {";
  nodeLines[144] = "\t\tthis.logService.trace('ExtensionManagementService#install', vsix.toString());";
  nodeLines[176] = "\tasync installFromLocation(location: URI, profileLocation: URI): Promise<ILocalExtension> {";
  nodeLines[177] = "\t\tthis.logService.trace('ExtensionManagementService#installFromLocation', location.toString());";
  nodeLines[187] = "\tasync installExtensionsFromProfile(extensions: IExtensionIdentifier[], fromProfileLocation: URI, toProfileLocation: URI): Promise<ILocalExtension[]> {";
  nodeLines[188] = "\t\tthis.logService.trace('ExtensionManagementService#installExtensionsFromProfile', extensions, fromProfileLocation.toString(), toProfileLocation.toString());";
  writeFileSync(
    nodeManagement,
    nodeLines.join("\n"),
  );
  tarballPath = join(root, "upstream.tar.gz");
  execFileSync("tar", ["-czf", tarballPath, "-C", root, "upstream"]);
}

function writePin(hash: string | null): void {
  pinPath = join(root, "pin.json");
  writeFileSync(
    pinPath,
    JSON.stringify({
      repository: "fixture/upstream",
      tag: "0.0.0-test",
      commit: "fixturecommit0001",
      tarballUrl: tarballPath,
      tarballSha256: hash,
    }),
  );
}

function runPrepare(extraEnvironment: NodeJS.ProcessEnv = {}): { code: number; output: string } {
  try {
    const output = execFileSync("node", [PREPARE], {
      env: {
        ...process.env,
        QDEVBOT_SHELL_SOURCE: tarballPath,
        QDEVBOT_SHELL_PIN: pinPath,
        QDEVBOT_SHELL_CACHE: cacheDir,
        ...extraEnvironment,
      },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { code: 0, output };
  } catch (error: any) {
    return { code: error.status ?? 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "qdb-shell-test-"));
  cacheDir = join(root, "cache");
  mkdirSync(cacheDir, { recursive: true });
  makeFixtureUpstream();
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("SHELL: Code - OSS reproducible prepare", () => {
  it("SHELL-1 fetches, verifies, extracts, patches, overlays, and stamps", () => {
    writePin(sha256(tarballPath));
    const result = runPrepare();
    expect(result.code, result.output).toBe(0);

    const extractDir = join(cacheDir, "vscode-fixturecommit0001");
    expect(existsSync(extractDir)).toBe(true);

    // Patch queue applied: 0001-qdevbot-build-info.patch adds this file.
    expect(existsSync(join(extractDir, "qdevbot-desktop.md"))).toBe(true);

    // Brand overlay merged over upstream product.json.
    const product = JSON.parse(readFileSync(join(extractDir, "product.json"), "utf8"));
    expect(product.nameShort).toBe("QDevBot Desktop");
    expect(product.applicationName).toBe("qdevbot-desktop");
    expect(product.version).toBe("1.96.2"); // upstream key preserved
    expect(product.extensionsGallery).toBeNull();
    expect(product.builtInExtensions).toEqual([]);
    expect(Object.keys(product).every((key) => key === key.trim())).toBe(true);

    // Stamp records pin + patches for reproducibility.
    const stamp = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
    expect(stamp.commit).toBe("fixturecommit0001");
    expect(stamp.tarballSha256).toBe(sha256(tarballPath));
    expect(stamp.patches).toEqual([
      "0001-qdevbot-build-info.patch",
      "0002-qdevbot-extension-policy.patch",
      "0003-qdevbot-extension-mutation-lockdown.patch",
      "0004-qdevbot-vscode-type-resolution.patch",
    ]);
    const mainSource = readFileSync(join(extractDir, "src", "main.ts"), "utf8");
    expect(mainSource).toContain("qdevbot-extension-policy: user extensions disabled");
    expect(mainSource).toContain("args['disable-extensions'] = true");
    for (const flag of [
      "--extensions-dir",
      "--extensions-download-dir",
      "--builtin-extensions-dir",
      "--extensionDevelopmentPath",
      "--extensionTestsPath",
      "--install-extension",
      "--install-builtin-extension",
      "--uninstall-extension",
      "--update-extensions",
      "--disable-extension",
    ]) expect(mainSource).toContain(`'${flag}'`);
    expect(readFileSync(join(extractDir, "src/vs/platform/extensionManagement/common/abstractExtensionManagementService.ts"), "utf8"))
      .toContain("qdevbot-extension-mutation-policy: install/uninstall disabled");
    expect(readFileSync(join(extractDir, "src/vs/platform/extensionManagement/node/extensionManagementService.ts"), "utf8"))
      .toContain("qdevbot-extension-mutation-policy: install/uninstall disabled");
    expect(JSON.parse(readFileSync(join(extractDir, "src/tsconfig.base.json"), "utf8")).compilerOptions.paths.vscode)
      .toEqual(["./vscode-dts/vscode.d.ts"]);
    expect(stamp.productOverlayKeys).toContain("applicationName");
    expect(stamp.productOverlayHash).toMatch(/^[a-f0-9]{64}$/);
    expect(stamp.preparedSourceSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("SHELL-2 aborts on tarball hash mismatch and removes the cache payload", () => {
    writePin(sha256(tarballPath));
    // Tamper with the source after pinning.
    writeFileSync(tarballPath, `${readFileSync(tarballPath)}tampered`);
    const result = runPrepare();
    expect(result.code).not.toBe(0);
    expect(result.output).toContain("hash mismatch");
    expect(existsSync(join(cacheDir, "vscode-fixturecommit0001"))).toBe(false);
  });

  it("SHELL-3 requires a recorded hash unless --record-hash is used", () => {
    writePin(null);
    const result = runPrepare();
    expect(result.code).toBe(0);
    expect(result.output).toContain("no tarballSha256 recorded");
    expect(result.output).toContain(sha256(tarballPath));
  });

  it("SHELL-4 second prepare with identical pin and patches is idempotent", () => {
    writePin(sha256(tarballPath));
    expect(runPrepare().code).toBe(0);
    const first = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
    const second = runPrepare();
    expect(second.code).toBe(0);
    expect(second.output).toContain("up to date");
    const stamp = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
    expect(stamp.stampId).toBe(first.stampId); // not re-prepared
  });

  it("SHELL-7 invalidates the prepared tree when the product overlay changes", () => {
    writePin(sha256(tarballPath));
    const overlayPath = join(root, "product-overlay.json");
    writeFileSync(overlayPath, JSON.stringify({ nameShort: "QDevBot Desktop A", applicationName: "qdevbot-desktop" }));
    const environment = { QDEVBOT_SHELL_PRODUCT_OVERLAY: overlayPath };
    expect(runPrepare(environment).code).toBe(0);
    const first = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
    const preservedBuildArtifact = join(cacheDir, "vscode-fixturecommit0001", "out", "compiled-native-sentinel");
    mkdirSync(join(preservedBuildArtifact, ".."), { recursive: true });
    writeFileSync(preservedBuildArtifact, "preserve me");

    writeFileSync(overlayPath, JSON.stringify({ nameShort: "QDevBot Desktop B", applicationName: "qdevbot-desktop" }));
    const secondRun = runPrepare(environment);
    expect(secondRun.code).toBe(0);
    expect(secondRun.output).not.toContain("up to date");
    expect(secondRun.output).toContain("refreshed product overlay in place");
    const second = JSON.parse(readFileSync(join(cacheDir, "PREPARED.json"), "utf8"));
    expect(second.productOverlayHash).not.toBe(first.productOverlayHash);
    expect(second.stampId).not.toBe(first.stampId);
    expect(readFileSync(preservedBuildArtifact, "utf8")).toBe("preserve me");
    expect(JSON.parse(readFileSync(join(cacheDir, "vscode-fixturecommit0001", "product.json"), "utf8")).nameShort)
      .toBe("QDevBot Desktop B");
  });

  it("SHELL-5 upstream tree stays out of the repository (cache is git-ignored)", () => {
    const gitignore = readFileSync(new URL("../../.gitignore", import.meta.url), "utf8");
    expect(gitignore).toContain(".cache/qdevbot-desktop-shell/");
  });

  it("SHELL-6 install fails hard when the manifest-referenced icon is missing", async () => {
    // A prepared tree in a tmp cache.
    const cache = join(root, "install-cache");
    const tree = join(cache, "vscode-fixturecommit0001");
    mkdirSync(tree, { recursive: true });
    writeFileSync(join(cache, "PREPARED.json"), JSON.stringify({ commit: "fixturecommit0001" }));
    // A sabotaged extension source: has manifest + dist, NO resources/icon.svg.
    const extSrc = join(root, "ext-src");
    mkdirSync(join(extSrc, "dist"), { recursive: true });
    writeFileSync(join(extSrc, "package.json"), JSON.stringify({ name: "qdevbot-desktop" }));
    writeFileSync(join(extSrc, "dist", "extension.js"), "module.exports = {};\n");

    const { execFileSync: exec } = await import("node:child_process");
    expect(() =>
      exec("node", [new URL("../../desktop/shell/install-extension.mjs", import.meta.url).pathname], {
        env: { ...process.env, QDEVBOT_SHELL_CACHE: cache, QDEVBOT_EXT_SRC: extSrc },
        stdio: "pipe",
      }),
    ).toThrow(/icon\.svg/);
  });
});
