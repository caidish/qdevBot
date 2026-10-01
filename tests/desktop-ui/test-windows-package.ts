import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { packageWindows } from "../../desktop/shell/package-macos.mjs";
import { stageAdapterDeps } from "../../desktop/shell/stage-adapter.mjs";
import { preparedSourceSha256, sha256Tree } from "../../desktop/shell/integrity.mjs";
import { readManagedRuntimeBuildLock } from "../../desktop/runtime/build-managed-runtime.mjs";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const WINDOWS_RUNTIME_LOCK = join(REPO_ROOT, "desktop", "runtime", "managed-runtime.win32-x64.lock.json");
const POLICY = join(REPO_ROOT, "desktop", "shell", "extensions.allowlist.json");
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const sha256File = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

function write(path: string, value: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function windowsRuntimeBundle(root: string) {
  const lock = readManagedRuntimeBuildLock(WINDOWS_RUNTIME_LOCK, { platform: "win32", arch: "x64" });
  const source = join(root, "runtime-source");
  const bundle = join(root, "runtime-bundle");
  write(join(source, "Scripts", "python.exe"), "fixture interpreter\n");
  mkdirSync(bundle, { recursive: true });
  const archivePath = join(bundle, "runtime.tar.gz");
  execFileSync("tar", ["-czf", archivePath, "-C", source, "."]);
  const packages = {
    ipykernel: lock.constraints.get("ipykernel")!,
    instrmcp: lock.lock.sources.instrmcp.version,
    jupyterlab: lock.constraints.get("jupyterlab")!,
    qcodes: lock.constraints.get("qcodes")!,
    qmeasure: lock.lock.sources.qmeasure.version,
    pywin32: "311",
  };
  const manifest = {
    schemaVersion: 1,
    runtimeId: "qdevbot-runtime-win32-x64-test",
    platform: "win32",
    arch: "x64",
    archive: "runtime.tar.gz",
    archiveSha256: sha256File(archivePath),
    pythonRelativePath: "Scripts/python.exe",
    versions: { python: lock.lock.python, ...packages },
    buildLock: {
      sha256: lock.lockSha256,
      constraintsSha256: lock.lock.constraintsSha256,
      sourceRevisions: { instrmcp: lock.lock.sources.instrmcp.revision, qmeasure: lock.lock.sources.qmeasure.revision },
    },
    files: { "Scripts/python.exe": { sha256: sha256File(join(source, "Scripts", "python.exe")) } },
  };
  write(join(bundle, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { bundle, probe: () => ({ pythonVersion: lock.lock.python, packages }) };
}

/** What the Code OSS Windows build leaves at its fixed output path, reduced to what packaging checks. */
function windowsBuild(observed: { tasks?: string[] }) {
  return ({ environment, outputDirectory, tasks, tree }: { environment: NodeJS.ProcessEnv; outputDirectory: string; tasks: string[]; tree: string }) => {
    observed.tasks = tasks;
    const appRoot = join(outputDirectory, "resources", "app");
    write(join(outputDirectory, "QDevBot Desktop.exe"), "binary");
    write(join(appRoot, "product.json"), JSON.stringify({ applicationName: "qdevbot-desktop", commit: environment.BUILD_SOURCEVERSION }));
    write(join(appRoot, "out", "main.js"), [
      "const message = `QDevBot Desktop does not permit extension injection or mutation: ${argument}`;",
      "args[\"disable-extensions\"]=!0;",
      "'qdevbot-extension-mutation-policy: install/uninstall disabled';",
      "'QDevBot supervisor socket is unavailable.';",
      "'Unknown QDevBot safety dispatch.';",
      "'QDevBot: approval needed';",
      "'QDevBot Desktop needs recovery';",
      "'Recovery never replays a notebook cell, measurement, or hardware action.';",
    ].join("\n"));
    write(join(appRoot, "out", "vs/workbench/workbench.desktop.main.js"), "'QDevBot Desktop supervisor attachment has not started.';\n");
    write(join(appRoot, "out", "nls.keys.json"), JSON.stringify([["vs/platform/windows/electron-main/windowImpl", [
      "qdevbotRetry", "qdevbotDiagnostics", "qdevbotQuit", "qdevbotRecoveryTitle", "qdevbotRecoveryMessage",
      "qdevbotRecoveryDetail", "qdevbotRetryAfterDiagnostics", "qdevbotQuitAfterDiagnostics",
      "qdevbotDiagnosticsTitle", "qdevbotDiagnosticsMessage", "qdevbotDiagnosticsDetail",
    ]]]));
    write(join(appRoot, "out", "nls.messages.json"), JSON.stringify([
      "QDevBot Desktop needs recovery",
      "Recovery never replays a notebook cell, measurement, or hardware action.",
    ]));
    cpSync(join(tree, "extensions"), join(appRoot, "extensions"), { recursive: true });
    for (const [directory, name] of [["theme-defaults", "theme-defaults"], ["theme-seti", "vscode-theme-seti"]]) {
      write(join(appRoot, "extensions", directory, "package.json"), JSON.stringify({ publisher: "vscode", name }));
    }
  };
}

/** The adapter stage, produced by the real staging entry point (npm and Electron probes injected). */
function stageAdapter(cacheDir: string): string {
  const ripgrepVersion = JSON.parse(readFileSync(join(REPO_ROOT, "node_modules", "@vscode", "ripgrep", "package.json"), "utf8")).version;
  const stage = stageAdapterDeps({
    cacheDir,
    electronExecutable: "fixture-electron",
    inspectElectron: () => ({ electron: "32.2.6", modules: "128" }),
    verifyRuntime: () => {},
    runNpm: (args: string[], { cwd }: { cwd: string }) => {
      if (args[0] !== "ci") return;
      const nodeModules = join(cwd, "node_modules");
      write(join(nodeModules, "@vscode", "ripgrep", "package.json"), JSON.stringify({ version: ripgrepVersion }));
      write(join(nodeModules, "undici", "package.json"), JSON.stringify({ version: "7.29.0" }));
      write(join(nodeModules, "@earendil-works", "pi-coding-agent", "package.json"), JSON.stringify({ version: "0.84.4" }));
      write(join(nodeModules, "@earendil-works", "pi-coding-agent", "dist", "core", "package-manager.js"), [
        'import { chmodSync, existsSync, globSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, } from "node:fs";',
        "export const expand = (pattern, root) => { return globSync(pattern, { cwd: root }) };",
      ].join("\n"));
      write(join(nodeModules, "koffi", "build", "koffi", "win32_x64", "koffi.node"), "native\n");
    },
  });
  return join(stage, "node_modules");
}

function windowsFixture() {
  const root = mkdtempSync(join(tmpdir(), "qdb-windows-package-"));
  roots.push(root);
  const repoRoot = join(root, "repo");
  const cacheDir = join(root, "cache");
  const commit = "a".repeat(40);
  const tree = join(cacheDir, `vscode-${commit}`);
  const patches = ["0001-fixture.patch"];
  const overlay = JSON.stringify({ applicationName: "qdevbot-desktop" });
  write(join(repoRoot, "desktop", "shell", "UPSTREAM.json"), JSON.stringify({ commit, tarballUrl: "fixture", tarballSha256: "b".repeat(64) }));
  write(join(repoRoot, "desktop", "shell", "product.qdevbot.json"), overlay);
  write(join(repoRoot, "desktop", "shell", "patches", "series"), `${patches.join("\n")}\n`);
  write(join(repoRoot, "desktop", "shell", "patches", patches[0]), "fixture patch\n");
  write(join(tree, "product.json"), JSON.stringify({ applicationName: "qdevbot-desktop", nameLong: "QDevBot Desktop", nameShort: "QDevBot Desktop" }));
  write(join(tree, "src", "main.ts"), [
    "// qdevbot-extension-policy: user extensions disabled",
    ...["--extensions-dir", "--extensions-download-dir", "--builtin-extensions-dir", "--extensionDevelopmentPath",
      "--extensionTestsPath", "--install-extension", "--install-builtin-extension", "--uninstall-extension",
      "--update-extensions", "--disable-extension"].map((flag) => `'${flag}'`),
    "args['disable-extensions'] = true;",
    "qdevbotArgumentsWithValues = new Set(['--file-uri', '--folder-uri', '--profile']);",
    "qdevbotArgumentsWithoutValues = new Set(['--profile-temp', '--goto', '--diff', '--merge', '--add']);",
    "process.argv.splice(0, process.argv.length, ...qdevbotSanitizedArgv);",
    "argument.startsWith(`${product.urlProtocol}://`);",
  ].join("\n"));
  for (const path of [
    "src/vs/platform/extensionManagement/common/abstractExtensionManagementService.ts",
    "src/vs/platform/extensionManagement/node/extensionManagementService.ts",
  ]) write(join(tree, path), "qdevbot-extension-mutation-policy: install/uninstall disabled\n");
  write(join(tree, "node_modules", ".bin", "gulp"), "#!/bin/sh\n");
  write(join(tree, "extensions", "theme-defaults", "node_modules", "nested", "index.js"), "module.exports = {};\n");
  write(join(cacheDir, "PREPARED.json"), JSON.stringify({
    commit,
    tarballSha256: "b".repeat(64),
    productOverlayHash: sha256(overlay),
    patches,
    patchesHash: sha256(`${patches[0]}:${sha256("fixture patch\n")}`),
    preparedSourceSha256: preparedSourceSha256(tree),
  }));

  const extensionSrc = join(repoRoot, "desktop", "extension");
  const webviewDist = join(repoRoot, "desktop", "webview", "dist");
  const adapterDist = join(repoRoot, "dist");
  write(join(extensionSrc, "package.json"), JSON.stringify({ publisher: "qdevbot", name: "qdevbot-desktop" }));
  write(join(extensionSrc, "dist", "extension.js"), "export {};\n");
  write(join(extensionSrc, "resources", "icon.svg"), "<svg/>\n");
  write(join(webviewDist, "index.html"), "<main/>\n");
  write(join(adapterDist, "cli.js"), "console.log('adapter');\n");
  for (const file of ["qdevbot-windows-sandbox-host.exe", "qdevbot-windows-sandbox-host.exe.attestation.json"]) {
    mkdirSync(join(adapterDist, "desktop"), { recursive: true });
    copyFileSync(join(REPO_ROOT, "dist", "desktop", file), join(adapterDist, "desktop", file));
  }
  write(join(repoRoot, "workspace", "AGENTS.md"), "# Fixture workspace\n");
  const runtime = windowsRuntimeBundle(root);
  const adapterNodeModulesPath = stageAdapter(cacheDir);

  return {
    root,
    cacheDir,
    commit,
    options: {
      repoRoot,
      cacheDir,
      policyPath: POLICY,
      platform: "win32",
      hostArch: "x64",
      authenticodeEnvironment: {},
      managedRuntimeBundlePath: runtime.bundle,
      managedRuntimeProbeRunner: runtime.probe,
      managedRuntimeBuildLockPath: WINDOWS_RUNTIME_LOCK,
      qdevbotSourceEvidence: {
        commit: "c".repeat(40),
        tree: "d".repeat(40),
        releaseRegistrySha256: "e".repeat(64),
        releaseOraclePlanSha256: "f".repeat(64),
      },
      installOptions: { cacheDir, extensionSrc, webviewDist, adapterDist, adapterNodeModulesPath },
    },
  };
}

describe("SHELL: Windows packaging through the real packageWindows entry point (isolated fixture)", () => {
  it.runIf(process.platform === "win32")("writes the Windows App and manifest at the Windows output paths, with the staged rg.exe packaged", () => {
    const item = windowsFixture();
    const observed: { tasks?: string[] } = {};

    const result = packageWindows({ ...item.options, runBuild: windowsBuild(observed) });

    expect(result.appPath).toBe(join(item.cacheDir, "VSCode-win32-x64"));
    expect(result.manifestPath).toBe(join(item.cacheDir, "PACKAGE-windows-x64.json"));
    expect(observed.tasks).toContain("vscode-win32-x64-min-ci");
    expect(observed.tasks?.some((task) => task.includes("darwin"))).toBe(false);
    const manifest = JSON.parse(readFileSync(result.manifestPath, "utf8"));
    expect(manifest).toMatchObject({
      kind: "qdevbot-code-oss-windows-phase-one",
      arch: "x64",
      appDirectory: "VSCode-win32-x64",
      codeOssCommit: item.commit,
      authenticode: { status: "unsigned" },
    });
    expect(manifest.appSha256).toBe(sha256Tree(result.appPath));
    expect(existsSync(join(result.appPath, "resources", "qdevbot-runtime", "manifest.json"))).toBe(true);
    const packagedRipgrep = join(result.appPath, "resources", "app", "extensions", "qdevbot-desktop", "adapter", "node_modules", "@vscode", "ripgrep", "bin", "rg.exe");
    expect(existsSync(packagedRipgrep), "the staged rg.exe must reach the packaged adapter").toBe(true);
    expect(sha256File(packagedRipgrep)).toBe(sha256File(join(REPO_ROOT, "node_modules", "@vscode", "ripgrep", "bin", "rg.exe")));
    expect(readdirSync(item.cacheDir).sort()).toEqual([
      "PACKAGE-windows-x64.json",
      "PREPARED.json",
      "VSCode-win32-x64",
      "adapter-stage",
      `vscode-${item.commit}`,
    ]);

    // A QDevBot-only refresh of the attested Windows host keeps the same paths.
    const refreshed = packageWindows({
      ...item.options,
      reuseBuiltHost: true,
      runBuild: () => { throw new Error("reuse must not rebuild Code OSS"); },
    });
    expect(refreshed.appPath).toBe(result.appPath);
    expect(JSON.parse(readFileSync(refreshed.manifestPath, "utf8")).appSha256).toBe(sha256Tree(refreshed.appPath));
    expect(readdirSync(item.cacheDir).filter((name) => /darwin|macos|^\./i.test(name))).toEqual([]);
  });
});
