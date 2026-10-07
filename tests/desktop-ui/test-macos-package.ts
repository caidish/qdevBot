import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { __testUtils, packageMacOS } from "../../desktop/shell/package-macos.mjs";
import { preparedSourceSha256, sha256Tree } from "../../desktop/shell/integrity.mjs";
import { beginReplacement } from "../../desktop/shell/directory-transaction.mjs";
import { acquireDesktopBuildLock } from "../../desktop/shell/build-lock.mjs";
import { buildCodeOssTestHost } from "../../desktop/shell/build-codeoss-test-host.mjs";
import { preparedCacheJournalPath } from "../../desktop/shell/prepare.mjs";
import { readManagedRuntimeBuildLock } from "../../desktop/runtime/build-managed-runtime.mjs";
import { fileURLToPath } from "node:url";
import { symlinksAllowed } from "../desktop/posix-support.js";

let temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const sha256File = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const expectedPatches = [
  "0001-qdevbot-build-info.patch",
  "0002-qdevbot-extension-policy.patch",
  "0003-qdevbot-extension-mutation-lockdown.patch",
  "0004-qdevbot-vscode-type-resolution.patch",
  "0005-qdevbot-primary-workbench.patch",
  "0006-qdevbot-background-notifications.patch",
];

function write(path: string, value: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, value);
}

function runtimeFixture(root: string) {
  const buildLock = readManagedRuntimeBuildLock(undefined, { platform: "darwin", arch: "arm64" });
  const source = join(root, "runtime-source");
  const bundle = join(root, "runtime-bundle");
  const pythonPath = join(source, "bin", "python");
  const markerPath = join(source, "share", "runtime.txt");
  write(pythonPath, "#!/bin/sh\nexit 0\n");
  chmodSync(pythonPath, 0o755);
  write(markerPath, "managed runtime\n");
  mkdirSync(bundle, { recursive: true });
  const archivePath = join(bundle, "runtime.tar.gz");
  execFileSync(process.platform === "win32" ? "tar" : "/usr/bin/tar", ["-czf", archivePath, "-C", source, "."]);
  const packages = {
    ipykernel: "6.31.0",
    instrmcp: "2.5.0",
    jupyterlab: "4.6.2",
    qcodes: "0.56.0",
    qmeasure: "1.2.7",
  };
  const manifest = {
    schemaVersion: 1,
    runtimeId: "qdevbot-runtime-darwin-arm64-test",
    platform: "darwin",
    arch: "arm64",
    archive: "runtime.tar.gz",
    archiveSha256: sha256File(archivePath),
    pythonRelativePath: "bin/python",
    versions: { python: "3.12.12", ...packages },
    buildLock: {
      sha256: buildLock.lockSha256,
      constraintsSha256: buildLock.lock.constraintsSha256,
      sourceRevisions: {
        instrmcp: buildLock.lock.sources.instrmcp.revision,
        qmeasure: buildLock.lock.sources.qmeasure.revision,
      },
    },
    files: {
      "bin/python": { sha256: sha256File(pythonPath) },
      "share/runtime.txt": { sha256: sha256File(markerPath) },
    },
  };
  const manifestPath = join(bundle, "manifest.json");
  write(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return {
    archivePath,
    bundle,
    manifest,
    probe: () => ({ pythonVersion: "3.12.12", packages }),
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "qdb-macos-package-"));
  temporaryRoots.push(root);
  const repoRoot = join(root, "repo");
  const cacheDir = join(root, "cache");
  const commit = "a".repeat(40);
  const tree = join(cacheDir, `vscode-${commit}`);
  const pinPath = join(repoRoot, "desktop", "shell", "UPSTREAM.json");
  const policyPath = fileURLToPath(new URL("../../desktop/shell/extensions.allowlist.json", import.meta.url));
  const overlayPath = join(repoRoot, "desktop", "shell", "product.qdevbot.json");
  const seriesPath = join(repoRoot, "desktop", "shell", "patches", "series");
  const overlay = JSON.stringify({ applicationName: "qdevbot-desktop" });
  const patches = Object.fromEntries(expectedPatches.map((name, index) => [name, `fixture patch ${index + 1}\n`]));
  write(pinPath, JSON.stringify({ commit, tarballUrl: "fixture", tarballSha256: "b".repeat(64) }));
  write(overlayPath, overlay);
  write(seriesPath, `${expectedPatches.join("\n")}\n`);
  for (const [name, contents] of Object.entries(patches)) write(join(repoRoot, "desktop", "shell", "patches", name), contents);
  write(join(tree, "product.json"), JSON.stringify({ applicationName: "qdevbot-desktop", nameLong: "QDevBot Desktop" }));
  write(
    join(tree, "src", "main.ts"),
    [
      "// qdevbot-extension-policy: user extensions disabled",
      ...[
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
      ].map((flag) => `'${flag}'`),
      "args['disable-extensions'] = true;",
      "qdevbotArgumentsWithValues = new Set(['--file-uri', '--folder-uri', '--profile']);",
      "qdevbotArgumentsWithoutValues = new Set(['--profile-temp', '--goto', '--diff', '--merge', '--add']);",
      "process.argv.splice(0, process.argv.length, ...qdevbotSanitizedArgv);",
      "argument.startsWith(`${product.urlProtocol}://`);",
    ].join("\n"),
  );
  write(
    join(tree, "src/vs/platform/extensionManagement/common/abstractExtensionManagementService.ts"),
    "qdevbot-extension-mutation-policy: install/uninstall disabled\n",
  );
  write(
    join(tree, "src/vs/platform/extensionManagement/node/extensionManagementService.ts"),
    "qdevbot-extension-mutation-policy: install/uninstall disabled\n",
  );
  write(join(tree, "node_modules", ".bin", "gulp"), "#!/bin/sh\n");
  write(join(cacheDir, "PREPARED.json"), JSON.stringify({
    commit,
    tarballSha256: "b".repeat(64),
    productOverlayHash: sha256(overlay),
    patches: expectedPatches,
    patchesHash: sha256(expectedPatches.map((name) => `${name}:${sha256(patches[name])}`).join("\n")),
    preparedSourceSha256: preparedSourceSha256(tree),
  }));

  const extensionSrc = join(repoRoot, "desktop", "extension");
  const webviewDist = join(repoRoot, "desktop", "webview", "dist");
  const adapterDist = join(repoRoot, "dist");
  const adapterNodeModulesPath = join(root, "adapter-node-modules");
  write(join(extensionSrc, "package.json"), JSON.stringify({ publisher: "qdevbot", name: "qdevbot-desktop" }));
  write(join(extensionSrc, "dist", "extension.js"), "export {};\n");
  write(join(extensionSrc, "dist", ".DS_Store"), "finder metadata\n");
  write(join(extensionSrc, "resources", "icon.svg"), "<svg/>\n");
  write(join(webviewDist, "index.html"), "<main/>\n");
  write(join(webviewDist, "assets", "index.js"), "export {};\n");
  write(join(webviewDist, ".DS_Store"), "finder metadata\n");
  write(join(adapterDist, "cli.js"), "console.log('adapter');\n");
  write(join(adapterDist, ".DS_Store"), "finder metadata\n");
  write(join(repoRoot, "workspace", "AGENTS.md"), "# Fixture workspace\n");
  write(join(repoRoot, "workspace", ".DS_Store"), "finder metadata\n");
  write(join(adapterNodeModulesPath, "dependency", "index.js"), "module.exports = {};\n");
  write(join(adapterNodeModulesPath, "dependency", "index.js.map"), "{}\n");
  mkdirSync(join(adapterNodeModulesPath, ".bin"), { recursive: true });
  // A real node_modules keeps `.bin` entries as links; a regular file stands in
  // where the host grants no symlink privilege. What the package owes `.bin` is
  // to leave it out, which does not depend on which of the two it finds.
  const binEntry = join(adapterNodeModulesPath, ".bin", "dependency");
  if (symlinksAllowed(join(adapterNodeModulesPath, ".bin"))) symlinkSync("../dependency/index.js", binEntry);
  else writeFileSync(binEntry, "module.exports = {};\n");
  const runtime = runtimeFixture(root);

  return {
    root,
    repoRoot,
    cacheDir,
    tree,
    commit,
    pinPath,
    policyPath,
    overlayPath,
    seriesPath,
    runtime,
    managedRuntimeBundlePath: runtime.bundle,
    managedRuntimeProbeRunner: runtime.probe,
    qdevbotSourceEvidence: {
      commit: "c".repeat(40),
      tree: "d".repeat(40),
      releaseRegistrySha256: "e".repeat(64),
      releaseOraclePlanSha256: "f".repeat(64),
    },
    installOptions: { cacheDir, extensionSrc, webviewDist, adapterDist, adapterNodeModulesPath },
  };
}

/** What the Code OSS build leaves at its fixed output path, reduced to what packaging checks. */
function fixtureBuild({ environment, outputDirectory, tree }: { environment: NodeJS.ProcessEnv; outputDirectory: string; tree: string }) {
  const app = join(outputDirectory, "QDevBot Desktop.app");
  const appRoot = join(app, "Contents", "Resources", "app");
  mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(app, "Contents", "MacOS", "Electron"), "binary");
  write(join(appRoot, "product.json"), JSON.stringify({
    applicationName: "qdevbot-desktop",
    commit: environment.BUILD_SOURCEVERSION,
  }));
  write(
    join(appRoot, "out", "main.js"),
    [
      "const message = `QDevBot Desktop does not permit extension injection or mutation: ${argument}`;",
      "args[\"disable-extensions\"]=!0;",
      "'qdevbot-extension-mutation-policy: install/uninstall disabled';",
      "'QDevBot supervisor socket is unavailable.';",
      "'Unknown QDevBot safety dispatch.';",
      "'QDevBot: approval needed';",
      "'QDevBot Desktop needs recovery';",
      "'Recovery never replays a notebook cell, measurement, or hardware action.';",
    ].join("\n"),
  );
  write(
    join(appRoot, "out", "vs/workbench/workbench.desktop.main.js"),
    "'QDevBot Desktop supervisor attachment has not started.';\n",
  );
  write(join(appRoot, "out", "nls.keys.json"), JSON.stringify([
    ["vs/platform/windows/electron-main/windowImpl", [
      "qdevbotRetry", "qdevbotDiagnostics", "qdevbotQuit", "qdevbotRecoveryTitle",
      "qdevbotRecoveryMessage", "qdevbotRecoveryDetail", "qdevbotRetryAfterDiagnostics",
      "qdevbotQuitAfterDiagnostics", "qdevbotDiagnosticsTitle", "qdevbotDiagnosticsMessage",
      "qdevbotDiagnosticsDetail",
    ]],
  ]));
  write(join(appRoot, "out", "nls.messages.json"), JSON.stringify([
    "QDevBot Desktop needs recovery",
    "Recovery never replays a notebook cell, measurement, or hardware action.",
  ]));
  cpSync(join(tree, "extensions"), join(appRoot, "extensions"), { recursive: true });
  for (const extra of ["theme-defaults", "theme-seti", "github-authentication"]) {
    const identity = extra === "theme-seti"
      ? { publisher: "vscode", name: "vscode-theme-seti" }
      : { publisher: "vscode", name: extra };
    write(join(appRoot, "extensions", extra, "package.json"), JSON.stringify(identity));
  }
}

function fixtureSign(appPath: string): void {
  write(join(appPath, "Contents", "_CodeSignature", "fixture-signature"), "signed\n");
}

/** The published pair: every App byte (relative tree hash) and the manifest bytes. */
function publishedPair(cacheDir: string) {
  return {
    app: sha256Tree(join(cacheDir, "VSCode-darwin-arm64")),
    manifest: readFileSync(join(cacheDir, "PACKAGE-macos-arm64.json"), "utf8"),
  };
}

function transientEntries(cacheDir: string): string[] {
  return readdirSync(cacheDir).filter((name) => name.startsWith(".VSCode-") || name.startsWith(".PACKAGE-") || name.includes(".refresh-"));
}

/**
 * Make the next rename onto `destination` fail, or let it land and then tear the promoted App.
 * `refuseFirstAttempt` makes the first real rename onto it fail with EPERM, as a scanner holding a
 * handle does on Windows; the product retries that rename by design.
 */
function interceptRenameOnto(destination: string, effect: "fail" | "tear", refuseFirstAttempt = false): () => boolean {
  const nativeRename = fs.renameSync;
  let refusals = refuseFirstAttempt ? 1 : 0;
  const realRename = (from: fs.PathLike, to: fs.PathLike): void => {
    if (refusals > 0 && resolve(String(to)) === resolve(destination)) {
      refusals -= 1;
      throw Object.assign(new Error(`simulated scanner refusal onto ${String(to)}`), { code: "EPERM" });
    }
    nativeRename(from, to);
  };
  let fired = false;
  vi.spyOn(fs, "renameSync").mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
    if (!fired && resolve(String(to)) === resolve(destination)) {
      if (effect === "fail") {
        fired = true;
        throw Object.assign(new Error(`simulated rename failure onto ${String(to)}`), { code: "EIO" });
      }
      // Only a rename that landed counts: a refused attempt is retried and must tear too.
      realRename(from, to);
      fired = true;
      writeFileSync(join(String(to), "QDevBot Desktop.app", "torn.txt"), "torn\n");
      return;
    }
    realRename(from, to);
  });
  syncBuiltinESMExports();
  return () => fired;
}

describe("SHELL: macOS package output is replaced as one transaction with its manifest", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });

  function packagedFixture() {
    const item = fixture();
    write(join(item.tree, "extensions", "theme-defaults", "node_modules", "nested-dependency", "index.js"), "module.exports = {};\n");
    packageMacOS({ ...item, platform: "darwin", hostArch: "arm64", runBuild: fixtureBuild, signApplication: fixtureSign });
    write(join(item.installOptions.webviewDist, "assets", "index.js"), "export const refreshed = true;\n");
    return item;
  }

  for (const reuseBuiltHost of [false, true]) {
    const mode = reuseBuiltHost ? "reuse" : "rebuild";
    const failures: Array<[string, (item: ReturnType<typeof fixture>) => { options: Record<string, unknown>; fired?: () => boolean }]> = [
      ["the signer fails after the new App is assembled", () => ({
        options: { signApplication: () => { throw new Error("simulated signing failure"); } },
      })],
      ["the App promotion rename fails", (item) => ({
        options: {},
        fired: interceptRenameOnto(join(item.cacheDir, "VSCode-darwin-arm64"), "fail"),
      })],
      ["the manifest publication fails", (item) => ({
        options: {},
        fired: interceptRenameOnto(join(item.cacheDir, "PACKAGE-macos-arm64.json"), "fail"),
      })],
      ["the promoted App no longer matches its new manifest", (item) => ({
        options: {},
        fired: interceptRenameOnto(join(item.cacheDir, "VSCode-darwin-arm64"), "tear"),
      })],
      // Only Windows retries a refused rename (directory-transaction.mjs).
      ...(process.platform === "win32" ? [
        ["a scanner refuses the first App promotion attempt and the promoted App then no longer matches its new manifest", (item) => ({
          options: {},
          fired: interceptRenameOnto(join(item.cacheDir, "VSCode-darwin-arm64"), "tear", true),
        })],
      ] : []),
    ];
    for (const [label, inject] of failures) {
      it(`${mode}: keeps the previous App and manifest byte for byte when ${label}`, () => {
        const item = packagedFixture();
        const before = publishedPair(item.cacheDir);
        const injected = inject(item);
        expect(() => packageMacOS({
          ...item,
          platform: "darwin",
          hostArch: "arm64",
          reuseBuiltHost,
          runBuild: fixtureBuild,
          signApplication: fixtureSign,
          ...injected.options,
        })).toThrow();
        vi.restoreAllMocks();
        syncBuiltinESMExports();
        if (injected.fired) expect(injected.fired(), "the injected failure point was reached").toBe(true);
        expect(publishedPair(item.cacheDir)).toEqual(before);
        expect(transientEntries(item.cacheDir)).toEqual([]);
      });
    }
  }

  it("restores the previous App and manifest after a crash in the middle of the swap", () => {
    const item = packagedFixture();
    const before = publishedPair(item.cacheDir);
    const replacement = beginReplacement(
      __testUtils.packageJournalPath(item.cacheDir, "darwin", "arm64"),
      [join(item.cacheDir, "VSCode-darwin-arm64"), join(item.cacheDir, "PACKAGE-macos-arm64.json")],
    );
    write(join(replacement.entries[0].candidate, "QDevBot Desktop.app", "half.txt"), "half-built\n");
    writeFileSync(replacement.entries[1].candidate, "{}\n");
    const steps = replacement.commitSteps(() => {});
    for (const step of steps.slice(0, 3)) step.run(); // both backed up, half-built App promoted; crash.

    // The next package run recovers before anything else; a failing signer
    // then leaves whatever recovery produced untouched.
    expect(() => packageMacOS({
      ...item,
      platform: "darwin",
      hostArch: "arm64",
      reuseBuiltHost: true,
      runBuild: fixtureBuild,
      signApplication: () => { throw new Error("stop after recovery"); },
    })).toThrow(/stop after recovery/);
    expect(publishedPair(item.cacheDir)).toEqual(before);
    expect(transientEntries(item.cacheDir)).toEqual([]);
  });
});

describe("SHELL: Code OSS test-host build under the cache lock", () => {
  it("refuses while another build owns the cache, finishes a pending prepare first, and hands its lock to the native step", () => {
    const item = fixture();
    const host = (prepareNativeRuntime: (options: Record<string, unknown>) => unknown) => buildCodeOssTestHost({
      ...item,
      gulpPath: join(item.tree, "node_modules", ".bin", "gulp"),
      skipProductionChecks: true,
      prepareNativeRuntime,
      runBuild: () => {},
      attestCompiled: () => ({ compiledOutputsSha256: "0".repeat(64) }),
    });

    const owner = acquireDesktopBuildLock(item.cacheDir, "package-macos");
    try {
      expect(() => host(() => { throw new Error("the native step must not run"); })).toThrow(/already running/i);
    } finally {
      owner.release();
    }

    // A crashed prepare left the usable cache parked in its backup.
    const stamp = readFileSync(join(item.cacheDir, "PREPARED.json"), "utf8");
    const journal = preparedCacheJournalPath(item.cacheDir);
    const replacement = beginReplacement(journal, [item.cacheDir]);
    mkdirSync(replacement.entries[0].candidate);
    replacement.commitSteps(() => {})[0].run();

    let handedDown: { cacheDir?: unknown; tree?: unknown; ownsLock?: boolean } = {};
    const result = host((options) => {
      handedDown = {
        cacheDir: options.cacheDir,
        tree: options.tree,
        ownsLock: (options.buildLock as { owns(): boolean } | undefined)?.owns(),
      };
      return { sha256: "1".repeat(64) };
    });
    expect(result.tree).toBe(item.tree);
    expect(readFileSync(join(item.cacheDir, "PREPARED.json"), "utf8")).toBe(stamp);
    expect(fs.existsSync(journal)).toBe(false);
    expect(handedDown).toEqual({ cacheDir: item.cacheDir, tree: item.tree, ownsLock: true });
    expect(fs.existsSync(`${item.cacheDir}.build.lock`)).toBe(false);
  });
});
describe("SHELL: controlled macOS package pipeline", () => {
  it("refuses a concurrent prepare/package owner before touching App output", () => {
    const item = fixture();
    writeFileSync(`${item.cacheDir}.build.lock`, JSON.stringify({
      schemaVersion: 1,
      pid: process.pid,
      nonce: "b".repeat(32),
      startedAt: new Date().toISOString(),
    }));

    expect(() => packageMacOS({
      ...item,
      platform: "darwin",
      hostArch: "arm64",
      runBuild: () => { throw new Error("build must not start while locked"); },
    })).toThrow(/already running/i);
  });

  it("installs prepared dependencies with npm ci only, and runs Electron's installer directly with the pinned Node", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-package-ci-"));
    temporaryRoots.push(root);
    const tree = join(root, "prepared-code-oss");
    const npmLog = join(root, "npm-invocations.jsonl");
    const electronLog = join(root, "electron-install.json");
    const npmCli = join(root, "npm-cli.cjs");
    // A faithful stand-in for npm: it accepts only the commands the packager
    // is allowed to send (`ci`, optionally `--ignore-scripts`), rejects anything
    // else the way npm does ("Unknown command"), and records each invocation in
    // its own log. It carries a shebang and the exec bit because macOS runs the
    // npm CLI directly.
    writeFileSync(npmCli, [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const args = process.argv.slice(2);",
      "fs.appendFileSync(process.env.QDEVBOT_TEST_NPM_LOG, JSON.stringify({ args, cwd: process.cwd(), ci: process.env.CI }) + '\\n');",
      "if (args[0] !== 'ci' || args.slice(1).some((arg) => arg !== '--ignore-scripts')) {",
      "  console.error(`Unknown command: \"${args.join(' ')}\"`);",
      "  process.exit(1);",
      "}",
      "if (args.includes('--ignore-scripts')) {",
      "  const bin = path.join(process.cwd(), 'node_modules', '.bin');",
      "  fs.mkdirSync(bin, { recursive: true });",
      "  fs.writeFileSync(path.join(bin, 'gulp'), '#!/bin/sh\\n');",
      "}",
      "",
    ].join("\n"));
    chmodSync(npmCli, 0o755);
    write(join(tree, "package.json"), "{}\n");
    write(join(tree, "node_modules", "electron", "install.js"), [
      "require('node:fs').writeFileSync(process.env.QDEVBOT_TEST_ELECTRON_LOG, JSON.stringify({",
      "  script: __filename, node: process.execPath, args: process.argv.slice(2), ci: process.env.CI,",
      "}));",
      "",
    ].join("\n"));
    write(join(tree, "build", "npm", "dirs.js"), "exports.dirs = ['build', 'extensions', 'extensions/with-lock', 'remote'];\n");
    write(join(tree, "build", "package-lock.json"), "{}\n");
    write(join(tree, "extensions", "with-lock", "package-lock.json"), "{}\n");
    write(join(tree, "remote", "package-lock.json"), "{}\n");

    const saved = { npm_execpath: process.env.npm_execpath, CI: process.env.CI, npmLog: process.env.QDEVBOT_TEST_NPM_LOG, electronLog: process.env.QDEVBOT_TEST_ELECTRON_LOG };
    // As under `npm run`, the ambient npm is the same CLI.
    process.env.npm_execpath = npmCli;
    process.env.QDEVBOT_TEST_NPM_LOG = npmLog;
    process.env.QDEVBOT_TEST_ELECTRON_LOG = electronLog;
    process.env.CI = "false";
    let gulp: string;
    const seeded: Array<[string, string]> = [];
    try {
      // The download-cache seeding (network, persistent caches on a Mac) is injected.
      gulp = __testUtils.ensurePreparedDependencies(tree, true, {
        npmCli,
        seedDownloadCaches: (seededTree: string, platform: string) => { seeded.push([seededTree, platform]); },
      });
    } finally {
      for (const [key, value] of [["npm_execpath", saved.npm_execpath], ["CI", saved.CI], ["QDEVBOT_TEST_NPM_LOG", saved.npmLog], ["QDEVBOT_TEST_ELECTRON_LOG", saved.electronLog]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    const npmCalls = readFileSync(npmLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(npmCalls.map((call) => ({ ...call, cwd: resolve(call.cwd) }))).toEqual([
      { args: ["ci", "--ignore-scripts"], cwd: resolve(tree), ci: "true" },
      { args: ["ci"], cwd: resolve(tree, "build"), ci: "true" },
      { args: ["ci"], cwd: resolve(tree, "extensions", "with-lock"), ci: "true" },
    ]);
    const electron = JSON.parse(readFileSync(electronLog, "utf8"));
    expect(resolve(electron.script)).toBe(resolve(tree, "node_modules", "electron", "install.js"));
    expect(electron.node).toBe(process.execPath);
    expect(electron.args).toEqual([]);
    expect(electron.ci).toBe("true");
    expect(gulp).toBe(join(tree, "node_modules", ".bin", "gulp"));
    expect(seeded).toEqual([[tree, process.platform]]);
  });

  it("keeps prepared-source attestation stable across repeat Code OSS builds", () => {
    const root = mkdtempSync(join(tmpdir(), "qdb-prepared-source-"));
    temporaryRoots.push(root);
    write(join(root, "src", "main.ts"), "source\n");
    const prepared = preparedSourceSha256(root);

    write(join(root, "out-build", "vs", "workbench.js"), "compiled once\n");
    write(join(root, "out-vscode", "main.js"), "packaged once\n");
    write(join(root, "out-vscode-min", "main.js"), "minified once\n");
    expect(preparedSourceSha256(root)).toBe(prepared);

    write(join(root, "src", "main.ts"), "source drift\n");
    expect(preparedSourceSha256(root)).not.toBe(prepared);
  });

  it("injects the exact Code-OSS commit, enforces staged freshness/allowlist, and emits honest phase-one evidence", () => {
    const item = fixture();
    // Code-OSS postinstall installs dependencies in extension and test
    // subprojects. They are lockfile outputs, not prepared-source drift.
    write(join(item.tree, "extensions", "theme-defaults", "node_modules", "nested-dependency", "index.js"), "module.exports = {};\n");
    let observedEnvironment: NodeJS.ProcessEnv | undefined;
    let observedTasks: string[] | undefined;
    const result = packageMacOS({
      ...item,
      platform: "darwin",
      hostArch: "arm64",
      runBuild: (build) => {
        observedEnvironment = build.environment;
        observedTasks = build.tasks;
        fixtureBuild(build);
      },
      signApplication: fixtureSign,
    });

    expect(observedEnvironment?.BUILD_SOURCEVERSION).toBe(item.commit);
    expect(observedTasks).toEqual([
      "compile-build-pr",
      "compile-extensions-build-pr",
      "compile-extension-media-build",
      "minify-vscode",
      "vscode-darwin-arm64-min-ci",
      "compile-client",
    ]);
    // The bytes the signer produced are the bytes that were published.
    expect(readFileSync(join(result.appPath, "Contents", "_CodeSignature", "fixture-signature"), "utf8")).toBe("signed\n");
    expect(result.manifest.codeOssCommit).toBe(item.commit);
    expect(result.manifest.qdevbotCommit).toBe(item.qdevbotSourceEvidence.commit);
    expect(result.manifest.qdevbotTree).toBe(item.qdevbotSourceEvidence.tree);
    expect(result.manifest.releaseRegistrySha256).toBe(item.qdevbotSourceEvidence.releaseRegistrySha256);
    expect(result.manifest.releaseOraclePlanSha256).toBe(item.qdevbotSourceEvidence.releaseOraclePlanSha256);
    expect(result.manifest.appDirectory).toBe("VSCode-darwin-arm64/QDevBot Desktop.app");
    expect(result.manifest.universal).toBe(false);
    expect(result.manifest.managedRuntimeBundled).toBe(true);
    expect(result.manifest.managedRuntimeId).toBe(item.runtime.manifest.runtimeId);
    expect(result.manifest.managedRuntimeManifestHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.manifest.managedRuntimeArchiveSha256).toBe(item.runtime.manifest.archiveSha256);
    expect(result.manifest.managedRuntimeBuildLockSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.manifest.managedRuntimeConstraintsSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.manifest.managedRuntimeSourceRevisions).toEqual(item.runtime.manifest.buildLock.sourceRevisions);
    expect(result.manifest.patches).toEqual(expectedPatches);
    for (const field of [
      "primaryWorkbenchSha256",
      "mainSafetySha256",
      "mainSupervisorClientSha256",
      "backgroundNotificationsSha256",
      "rendererRecoverySha256",
      "webAppSha256",
      "extensionSha256",
      "adapterSha256",
    ]) expect(result.manifest[field], `${field} must attest a packaged module`).toMatch(/^[a-f0-9]{64}$/);
    expect(result.manifest.cleanMachineAttested).toBe(false);
    expect(result.manifest.builtInExtensions).toEqual(["qdevbot-desktop", "theme-defaults", "theme-seti"]);
    expect(JSON.stringify(result.manifest)).not.toContain(item.root);
    expect(result.manifest).not.toHaveProperty("builtAt");
    expect(() => readFileSync(join(result.appPath, "Contents/Resources/app/extensions/github-authentication/package.json"))).toThrow();
    const packagedQdevbot = join(result.appPath, "Contents/Resources/app/extensions/qdevbot-desktop");
    for (const relativePath of ["dist/.DS_Store", "webview-ui/.DS_Store", "adapter/.DS_Store", "workspace/.DS_Store"]) {
      expect(() => readFileSync(join(packagedQdevbot, relativePath)), relativePath).toThrow();
    }
    const packagedRuntime = join(result.appPath, "Contents", "Resources", "qdevbot-runtime");
    expect(JSON.parse(readFileSync(join(packagedRuntime, "manifest.json"), "utf8"))).toEqual(item.runtime.manifest);
    expect(sha256File(join(packagedRuntime, "runtime.tar.gz"))).toBe(item.runtime.manifest.archiveSha256);

    const previousManifest = readFileSync(result.manifestPath, "utf8");
    const previousProduct = readFileSync(join(result.appPath, "Contents", "Resources", "app", "product.json"), "utf8");
    expect(() => packageMacOS({
      ...item,
      platform: "darwin",
      hostArch: "arm64",
      runBuild: () => { throw new Error("simulated replacement build failure"); },
      signApplication: () => {},
    })).toThrow(/simulated replacement build failure/i);
    expect(readFileSync(result.manifestPath, "utf8")).toBe(previousManifest);
    expect(readFileSync(join(result.appPath, "Contents", "Resources", "app", "product.json"), "utf8")).toBe(previousProduct);

    // A previously attested host may be reused for a QDevBot-only refresh,
    // but only while its entire App tree still matches the prior manifest.
    write(join(item.installOptions.webviewDist, "assets", "index.js"), "export const refreshed = true;\n");
    const refreshed = packageMacOS({
      ...item,
      platform: "darwin",
      hostArch: "arm64",
      reuseBuiltHost: true,
      runBuild: () => { throw new Error("reuse must not rebuild Code OSS"); },
      signApplication: () => {},
    });
    expect(refreshed.manifest.webAppSha256).not.toBe(result.manifest.webAppSha256);
    expect(readFileSync(join(
      refreshed.appPath,
      "Contents/Resources/app/extensions/qdevbot-desktop/webview-ui/assets/index.js",
    ), "utf8")).toContain("refreshed");

    write(join(refreshed.appPath, "Contents", "Resources", "app", "tampered.txt"), "drift\n");
    expect(() => packageMacOS({
      ...item,
      platform: "darwin",
      hostArch: "arm64",
      reuseBuiltHost: true,
      runBuild: () => {},
      signApplication: () => {},
    })).toThrow(/bytes.*previous package manifest/i);
  });

  it("fails closed before the host build when the managed runtime is missing or tampered", () => {
    const missing = fixture();
    expect(() => packageMacOS({
      ...missing,
      managedRuntimeBundlePath: join(missing.root, "missing-runtime"),
      platform: "darwin",
      hostArch: "arm64",
      runBuild: () => {},
    })).toThrow(/managed runtime bundle.*missing/i);

    const tampered = fixture();
    writeFileSync(tampered.runtime.archivePath, "tampered runtime", "utf8");
    expect(() => packageMacOS({ ...tampered, platform: "darwin", hostArch: "arm64", runBuild: () => {} }))
      .toThrow(/archive hash/i);

    const unsafe = fixture();
    write(join(unsafe.runtime.bundle, "manifest.json"), `${JSON.stringify({
      ...unsafe.runtime.manifest,
      files: {
        ...unsafe.runtime.manifest.files,
        "share/outside": { symlink: "../../../etc/passwd" },
      },
    }, null, 2)}\n`);
    expect(() => packageMacOS({ ...unsafe, platform: "darwin", hostArch: "arm64", runBuild: () => {} }))
      .toThrow(/symbolic link escapes/i);

    const unlocked = fixture();
    write(join(unlocked.runtime.bundle, "manifest.json"), `${JSON.stringify({
      ...unlocked.runtime.manifest,
      buildLock: { ...unlocked.runtime.manifest.buildLock, sha256: "0".repeat(64) },
    }, null, 2)}\n`);
    expect(() => packageMacOS({ ...unlocked, platform: "darwin", hostArch: "arm64", runBuild: () => {} }))
      .toThrow(/exact checked-in build lock/i);
  });

  it("finds the managed runtime beside a shared shell cache without an extra path setting", () => {
    const item = fixture();
    expect(__testUtils.resolveManagedRuntimeBundlePath({
      repoRoot: item.repoRoot,
      cacheDir: item.cacheDir,
    }, "arm64")).toBe(join(item.root, "qdevbot-managed-runtime", "macos-arm64"));
  });

  it("fails closed before build on pin drift, stale prepared inputs, or a missing upstream gulp", () => {
    const pinDrift = fixture();
    writeFileSync(pinDrift.pinPath, JSON.stringify({ commit: "c".repeat(40), tarballUrl: "fixture", tarballSha256: "b".repeat(64) }));
    expect(() => packageMacOS({ ...pinDrift, platform: "darwin", hostArch: "arm64", runBuild: () => {} })).toThrow(/pin drift/i);

    const stale = fixture();
    writeFileSync(stale.overlayPath, JSON.stringify({ applicationName: "changed" }));
    expect(() => packageMacOS({ ...stale, platform: "darwin", hostArch: "arm64", runBuild: () => {} })).toThrow(/overlay.*stale/i);

    const modified = fixture();
    writeFileSync(join(modified.tree, "src", "unexpected.ts"), "drift\n");
    expect(() => packageMacOS({ ...modified, platform: "darwin", hostArch: "arm64", runBuild: () => {} })).toThrow(/source tree.*stale|modified/i);

    const missing = fixture();
    rmSync(join(missing.tree, "node_modules", ".bin", "gulp"), { force: true });
    expect(() => packageMacOS({ ...missing, platform: "darwin", hostArch: "arm64", runBuild: () => {} })).toThrow(/upstream.*gulp/i);

    const malformedSource = fixture();
    malformedSource.qdevbotSourceEvidence.commit = "not-a-git-object";
    expect(() => packageMacOS({ ...malformedSource, platform: "darwin", hostArch: "arm64", runBuild: () => {} }))
      .toThrow(/source evidence.*malformed/i);
  });

  it("rejects a packaged host that retains only a source comment instead of compiled policy behavior", () => {
    const item = fixture();
    // The build below copies the prepared tree's extensions into the bundle, so
    // the tree has to have some. Without this the copy fails first and the
    // policy rejection this case exists to prove is never reached. It goes
    // under node_modules for the same reason the freshness case above does:
    // those are lockfile outputs and do not count as prepared-source drift.
    write(join(item.tree, "extensions", "theme-defaults", "node_modules", "nested-dependency", "index.js"), "module.exports = {};\n");
    expect(() => packageMacOS({
      ...item,
      platform: "darwin",
      hostArch: "arm64",
      runBuild: ({ outputDirectory, tree }) => {
        const app = join(outputDirectory, "QDevBot Desktop.app");
        const appRoot = join(app, "Contents", "Resources", "app");
        mkdirSync(join(app, "Contents", "MacOS"), { recursive: true });
        writeFileSync(join(app, "Contents", "MacOS", "Electron"), "binary");
        write(join(appRoot, "product.json"), JSON.stringify({
          applicationName: "qdevbot-desktop",
          commit: item.commit,
        }));
        write(
          join(appRoot, "out", "main.js"),
          "// qdevbot-extension-policy: user extensions disabled\n'qdevbot-extension-mutation-policy: install/uninstall disabled';\n",
        );
        cpSync(join(tree, "extensions"), join(appRoot, "extensions"), { recursive: true });
      },
    })).toThrow(/compiled QDevBot extension policy/i);
  });
});
