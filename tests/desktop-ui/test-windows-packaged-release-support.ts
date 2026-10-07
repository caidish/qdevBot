import childProcess, { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildWindowsSandboxHost } from "../../desktop/native/build-windows-sandbox-host.mjs";
import { sha256File } from "../../desktop/shell/integrity.mjs";
import { runWindowsInstaller } from "../../desktop/shell/run-windows-installer.mjs";
import { __nativeRuntime, codeOssNativeBinaries, codeOssNativeModules, inventoryNativeModules, prepareNativeRuntime, readAsarHeader, verifyNativeRuntime, verifyPackagedNativeRuntime } from "../../desktop/shell/prepare-native.mjs";
import { acquireDesktopBuildLock } from "../../desktop/shell/build-lock.mjs";
import { beginReplacement } from "../../desktop/shell/directory-transaction.mjs";
import { preparedCacheJournalPath } from "../../desktop/shell/prepare.mjs";
import { __testUtils as __packagerTestUtils, buildCodeOssTasks } from "../../desktop/shell/package-macos.mjs";
import {
  disposeWindowsEnvironmentReader,
  windowsAccessibilitySnapshot,
  windowsCurrentUserSid,
  windowsFrameworkAssemblyPath,
  windowsProcessPerformanceTable,
  windowsProcessSecurityInventory,
  windowsProcessTable,
} from "../desktop-release/support/windows-shell.js";
import { windowsNotificationCenterIsOpen } from "../desktop-release/support/windows-notification-center.js";

const roots: string[] = [];

function write(path: string, value: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, value);
}

function compile(source: string, references: string[]): string {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
  if (!systemRoot) throw new Error("SystemRoot is required for the Windows helper compile contract.");
  const compiler = [
    join(systemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(systemRoot, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ].find(existsSync);
  if (!compiler) throw new Error("The in-box C# compiler is unavailable.");
  const root = mkdtempSync(join(tmpdir(), "qdevbot-windows-release-helper-test-"));
  roots.push(root);
  const output = join(root, "helper.exe");
  execFileSync(compiler, [
    "/nologo", "/optimize+", "/target:exe", "/platform:x64",
    ...references.map((reference) => `/reference:${reference.startsWith("UIAutomation")
      ? windowsFrameworkAssemblyPath(reference)
      : reference}`),
    `/out:${output}`,
    source,
  ], { encoding: "utf8", stdio: "pipe", timeout: 60_000 });
  return output;
}

afterEach(() => {
  disposeWindowsEnvironmentReader();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Windows packaged release evidence helpers", () => {
  it("does not resolve the installed uninstaller again after a successful uninstall", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-windows-uninstall-test-"));
    roots.push(root);
    const executable = join(root, "Uninstall QDevBot Desktop.exe");
    writeFileSync(executable, "fixture");
    let invoked = false;

    const result = runWindowsInstaller("--uninstall", {
      platform: "win32",
      localAppData: root,
      executable,
      execFileSync(command: string, args: string[]) {
        invoked = true;
        expect(command).toBe(executable);
        expect(args).toEqual(["--uninstall"]);
        rmSync(executable);
        return Buffer.from("ok");
      },
    });

    expect(invoked).toBe(true);
    expect(result.executable).toBe(executable);
    expect(result.result).toEqual(Buffer.from("ok"));
  });

  it("runs packaged gates against the installer-owned application and manifest", () => {
    const source = readFileSync(new URL("../../.github/workflows/desktop-windows-packaged.yml", import.meta.url), "utf8");
    const runner = readFileSync(new URL("../../desktop/shell/run-windows-installer.mjs", import.meta.url), "utf8");
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { scripts: Record<string, string> };
    expect(source).toContain("$app = Join-Path $installRoot 'VSCode-win32-x64'");
    expect(source).toContain("$manifest = Join-Path $installRoot 'PACKAGE-windows-x64.json'");
    expect(source).toContain("npm run desktop:verify-installed:windows");
    expect(manifest.scripts["desktop:package:windows:installer"]).toContain("run-windows-installer.mjs --verify");
    expect(manifest.scripts["desktop:verify-installed:windows"]).toBe("node desktop/shell/run-windows-installer.mjs --verify-installed");
    expect(runner).toContain('const installedModes = new Set(["--verify-installed", "--uninstall"])');
    expect(runner).toContain("Usage: run-windows-installer.mjs --install|--verify|--verify-installed|--uninstall");
    expect(source).not.toContain("QDEVBOT_DESKTOP_PACKAGE_MANIFEST=$PWD");
  });

  it("declares the external Windows bash prerequisite in package evidence", () => {
    const packager = readFileSync(new URL("../../desktop/shell/package-macos.mjs", import.meta.url), "utf8");
    expect(packager).toContain("The Windows package does not bundle bash.");
    expect(packager).toContain("tools.bash.shellPath");
  });

  it("derives Windows build paths from the target platform instead of hardcoded darwin names", () => {
    const tasks = buildCodeOssTasks("win32", "x64");
    expect(tasks).toContain("vscode-win32-x64-min-ci");
    expect(tasks.some((task) => task.includes("darwin"))).toBe(false);
  });

  describe("prepared Code OSS dependency dispatch with a conflicting ambient npm_execpath", () => {
    const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));

    /** Intercept only the npm dispatches; everything else (Electron's install.js) really runs. */
    function recordNpmDispatches(tree: string) {
      const calls: Array<{ command: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
      const realExecFileSync = childProcess.execFileSync;
      vi.spyOn(childProcess, "execFileSync").mockImplementation(((command: string, args?: readonly string[], options?: childProcess.ExecFileSyncOptions) => {
        if (Array.isArray(args) && args.includes("ci")) {
          calls.push({ command, args: [...args], env: options?.env ?? {} });
          if (options?.cwd === tree) write(join(tree, "node_modules", ".bin", "gulp"), "#!/bin/sh\n");
          return Buffer.from("");
        }
        return realExecFileSync(command, args as string[], options as childProcess.ExecFileSyncOptions);
      }) as typeof childProcess.execFileSync);
      syncBuiltinESMExports();
      return calls;
    }

    function withEnvironment<T>(overrides: Record<string, string | undefined>, action: () => T): T {
      const saved = Object.fromEntries(Object.keys(overrides).map((key) => [key, process.env[key]]));
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      try {
        return action();
      } finally {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
        vi.restoreAllMocks();
        syncBuiltinESMExports();
      }
    }

    function preparedTree() {
      const root = mkdtempSync(join(tmpdir(), "qdevbot-npm-dispatch-"));
      roots.push(root);
      const tree = join(root, "prepared-code-oss");
      write(join(tree, "package.json"), "{}\n");
      write(join(tree, "node_modules", "electron", "install.js"), "\n");
      write(join(tree, "build", "npm", "dirs.js"), "exports.dirs = [];\n");
      const ambient = join(root, "ambient-npm-cli.cjs");
      writeFileSync(ambient, "require('node:fs').writeFileSync(process.env.QDEVBOT_TEST_AMBIENT_NPM, 'ran');\n");
      const seeded: string[] = [];
      // The target platform is injected so every branch runs on every host; the
      // macOS download-cache seeding (network, persistent caches) is recorded instead.
      const options = (platform: string) => ({
        platform,
        seedDownloadCaches: (_tree: string, seededPlatform: string) => { seeded.push(seededPlatform); },
      });
      return { root, tree, ambient, ambientMarker: join(root, "ambient-npm-ran"), seeded, options };
    }

    it("dispatches Windows installs through the pinned npm CLI with the discovered Visual Studio and no stale node-gyp", () => {
      const { root, tree, ambient, ambientMarker, seeded, options } = preparedTree();
      const visualStudio = join(root, "VisualStudio");
      mkdirSync(visualStudio);
      const calls = recordNpmDispatches(tree);
      withEnvironment({
        npm_execpath: ambient,
        QDEVBOT_TEST_AMBIENT_NPM: ambientMarker,
        vs2022_install: visualStudio,
        VSINSTALLDIR: undefined,
        npm_config_node_gyp: join(root, "stale-node-gyp.js"),
      }, () => __packagerTestUtils.ensurePreparedDependencies(tree, true, options("win32")));

      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe(process.execPath);
      expect(calls[0].args).toEqual([join(REPO_ROOT, "node_modules", "npm", "bin", "npm-cli.js"), "ci", "--ignore-scripts"]);
      expect(calls[0].env.vs2022_install).toBe(visualStudio);
      expect(Object.keys(calls[0].env).some((key) => key.toLowerCase() === "npm_config_node_gyp")).toBe(false);
      expect(calls[0].env.CXXFLAGS ?? "").not.toContain("-DFMT_CONSTEVAL=");
      expect(seeded).toEqual(["win32"]);
      expect(existsSync(ambientMarker), "the ambient npm must never run").toBe(false);
    });

    it("fails the Windows Visual Studio preflight before any npm runs, whatever npm_execpath says", () => {
      const { root, tree, ambient, ambientMarker, options } = preparedTree();
      const calls = recordNpmDispatches(tree);
      expect(() => withEnvironment({
        npm_execpath: ambient,
        QDEVBOT_TEST_AMBIENT_NPM: ambientMarker,
        vs2022_install: undefined,
        VSINSTALLDIR: undefined,
        "ProgramFiles(x86)": root,
      }, () => __packagerTestUtils.ensurePreparedDependencies(tree, true, options("win32")))).toThrow(/discoverable Visual Studio/);
      expect(calls).toEqual([]);
      expect(existsSync(ambientMarker)).toBe(false);
    });

    it("keeps macOS on the invoking npm (npm_execpath), executed directly, without the Windows preflight", () => {
      const { root, tree, ambient, ambientMarker, seeded, options } = preparedTree();
      const calls = recordNpmDispatches(tree);
      withEnvironment({
        npm_execpath: ambient,
        QDEVBOT_TEST_AMBIENT_NPM: ambientMarker,
        vs2022_install: undefined,
        VSINSTALLDIR: undefined,
        "ProgramFiles(x86)": root,
      }, () => __packagerTestUtils.ensurePreparedDependencies(tree, true, options("darwin")));
      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe(ambient);
      expect(calls[0].args).toEqual(["ci", "--ignore-scripts"]);
      expect(calls[0].env.CXXFLAGS).toContain("-DFMT_CONSTEVAL=");
      expect(calls[0].env.vs2022_install).toBeUndefined();
      expect(seeded).toEqual(["darwin"]);
    });
  });

  it("routes registered Windows dispatches into reusable packaged gates without job-wide secrets", () => {
    const packaged = readFileSync(new URL("../../.github/workflows/desktop-windows-packaged.yml", import.meta.url), "utf8");
    const registered = readFileSync(new URL("../../.github/workflows/desktop-windows.yml", import.meta.url), "utf8");
    expect(packaged).toContain("workflow_call:");
    expect(registered).toContain("uses: ./.github/workflows/desktop-windows-packaged.yml");
    expect(registered).toContain("secrets: inherit");
    expect(registered).not.toMatch(/^\s+push:/m);
    expect(registered).toMatch(/^  pull_request:\n    branches: \[main\]$/m);
    expect(registered).toMatch(/^  workflow_dispatch:/m);
    expect(registered).not.toContain("branches: [codex/windows-release-hardening");

    const jobEnvironment = packaged.slice(packaged.indexOf("    env:"), packaged.indexOf("    steps:"));
    expect(jobEnvironment).not.toMatch(/OPENAI_(?:API_KEY|BASE_URL)|PFX_PASSWORD|PFX_BASE64|TIMESTAMP_URL/);
    expect(jobEnvironment).not.toContain("runner.temp");
    expect(packaged).toMatch(/name: Configure runner-local Playwright cache[\s\S]*?PLAYWRIGHT_BROWSERS_PATH=.*RUNNER_TEMP[\s\S]*?GITHUB_ENV/);
    expect(packaged).not.toMatch(/QDEVBOT_WINDOWS_SIGNING_PFX|QDEVBOT_AUTHENTICODE_(?:PFX|TIMESTAMP)/);
    expect(packaged).toMatch(/name: Install dependencies and real Windows runtime inputs[\s\S]*?npm ci[\s\S]*?npx playwright install chromium/);
    expect(packaged).toMatch(/name: Build managed runtime and installer[\s\S]*?npm run desktop:package:windows:installer/);
    expect(packaged).toMatch(/name: Execute cumulative packaged release gate[\s\S]*?OPENAI_BASE_URL:[\s\S]*?OPENAI_API_KEY:/);
  });

  it("builds and stages the pinned compiled Code OSS test host before the Windows L3 gate", () => {
    const workflow = readFileSync(new URL("../../.github/workflows/desktop-windows.yml", import.meta.url), "utf8");
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    const builder = readFileSync(new URL("../../desktop/shell/build-codeoss-test-host.mjs", import.meta.url), "utf8");
    const packager = readFileSync(new URL("../../desktop/shell/package-macos.mjs", import.meta.url), "utf8");
    const nativePreparation = readFileSync(new URL("../../desktop/shell/prepare-native.mjs", import.meta.url), "utf8");
    const adapterStaging = readFileSync(new URL("../../desktop/shell/stage-adapter.mjs", import.meta.url), "utf8");
    const fixture = readFileSync(new URL("../desktop-codeoss/support/prepared-codeoss.ts", import.meta.url), "utf8");
    const unitFixture = readFileSync(new URL("../desktop-codeoss/runtime-contracts.unit.ts", import.meta.url), "utf8");
    const workbenchFixture = readFileSync(new URL("../desktop-codeoss/workbench-fixture.spec.ts", import.meta.url), "utf8");
    const prepareSource = readFileSync(new URL("../../desktop/shell/prepare.mjs", import.meta.url), "utf8");
    const terminalFixture = readFileSync(new URL("../desktop-release/e2e/advanced-terminal.spec.ts", import.meta.url), "utf8");
    expect(workflow).toMatch(/name: Configure runner-local Playwright cache[\s\S]*?PLAYWRIGHT_BROWSERS_PATH=.*RUNNER_TEMP[\s\S]*?name: Install Playwright Chromium/);
    const prepare = workflow.indexOf("npm run desktop:prepare");
    const build = workflow.indexOf("npm run desktop:codeoss:test-host");
    const stage = workflow.indexOf("npm run desktop:install-extension");
    const attest = workflow.indexOf("npm run desktop:attest-compiled");
    const gate = workflow.indexOf("npm run test:desktop:l3");
    const l2Gate = workflow.indexOf("npm run test:desktop:l2");
    expect([l2Gate, prepare, build, stage, attest, gate].every((index) => index >= 0)).toBe(true);
    expect(prepare).toBeLessThan(build);
    expect(prepare).toBeLessThan(l2Gate);
    expect(l2Gate).toBeLessThan(build);
    expect(build).toBeLessThan(stage);
    expect(stage).toBeLessThan(attest);
    expect(attest).toBeLessThan(gate);
    expect(workflow).toMatch(/name: Prepare compiled Code OSS test host for L3[\s\S]*?shell: bash[\s\S]*?set -euo pipefail/);
    expect(manifest.scripts["desktop:codeoss:test-host"]).toContain("node@20.18.0");
    expect(manifest.devDependencies.npm).toBe("11.19.1");
    expect(builder).toContain('["compile-build-pr", "compile-client"]');
    expect(builder).toContain("prepareNativeRuntime");
    expect(builder).toContain("attestCompiled");
    expect(adapterStaging).toContain("STAGE_SCHEMA_VERSION = 6");
    expect(adapterStaging).toContain("pruneAdapterNativeDependencies(staging)");
    expect(adapterStaging).toContain("koffi/build/koffi");
    expect(adapterStaging).toContain("const koffi = require('koffi');");
    for (const source of [packager, nativePreparation, adapterStaging]) {
      expect(source).toContain('"node_modules", "npm", "bin", "npm-cli.js"');
      expect(source).toContain('key.toLowerCase() === "npm_config_node_gyp"');
    }
    expect(packager).toContain('"Microsoft Visual Studio", "Installer", "vswhere.exe"');
    expect(packager).toContain("Microsoft.VisualStudio.Component.VC.Tools.x86.x64");
    expect(packager).toContain("vs2022_install: visualStudioInstall");
    expect(packager).toContain("withTemporaryGitMetadata");
    expect(packager).toContain('"init", "--quiet"');
    expect(packager).toContain('rmSync(gitDirectory, { recursive: true, force: true');
    expect(fixture).toContain('join(tree, "node_modules", "electron", "dist", "electron.exe")');
    expect(fixture).toContain("windowsProcessTable()");
    expect(fixture).toContain('Database from "better-sqlite3"');
    expect(fixture.indexOf("await app.close()")).toBeLessThan(fixture.indexOf("await stopPreparedSupervisor("));
    expect(fixture).toContain("snapshotWindowsProtocolRegistration(codeossHome)");
    expect(fixture).toContain("restoreWindowsProtocolRegistration(protocolRegistration)");
    expect(fixture.indexOf("await stopPreparedSupervisor(")).toBeLessThan(fixture.indexOf("restoreWindowsProtocolRegistration(protocolRegistration)"));
    for (const flag of ["--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling", "--disable-renderer-backgrounding"]) {
      expect(fixture).toContain(`"${flag}"`);
    }
    expect(unitFixture).toContain('client && process.platform !== "win32"');
    expect(workbenchFixture).toContain('process.platform === "win32" ? "Control" : "Meta"');
    expect(workbenchFixture).toContain('import { suiteEnvironment } from "../desktop/suite-python.js"');
    expect(workbenchFixture).toContain("const environment = suiteEnvironment()");
    expect(prepareSource).toContain('relative(destination, tarballPath).split(sep).join("/")');
    expect(prepareSource).toContain("cwd: destination");
    expect(prepareSource).toContain('"apply", "--unsafe-paths", "--whitespace=nowarn", patchPath');
    expect(prepareSource).not.toContain('spawnSync("patch"');
    expect(terminalFixture).toContain("windowsPowerShellCommand(");
    expect(terminalFixture).toContain('set "QDB_PTY_MARKER=qdevbot-pty-preserved"');
  });

  it("reports the desktop survey's JSON verdict without losing its artifact", () => {
    const workflow = readFileSync(new URL("../../.github/workflows/desktop-windows.yml", import.meta.url), "utf8");
    const surveyStart = workflow.indexOf("\n  survey:");
    const surveyEnd = workflow.indexOf("\n  packaged:", surveyStart);
    const survey = workflow.slice(surveyStart, surveyEnd);
    const jobHeader = survey.slice(0, survey.indexOf("\n    steps:"));

    expect(surveyStart).toBeGreaterThanOrEqual(0);
    expect(surveyEnd).toBeGreaterThan(surveyStart);
    expect(jobHeader).not.toContain("continue-on-error:");
    expect(jobHeader).toContain("runs-on: windows-latest");
    expect(jobHeader).not.toContain("matrix:");
    expect(survey).toMatch(/name: Run the desktop suites\n\s+continue-on-error: true/);
    expect(survey).toContain("node tests/desktop/release/summarize-survey.mjs vitest-survey.json");
    expect(survey).toMatch(/uses: actions\/upload-artifact@v7\n\s+if: always\(\)/);
    expect(survey).toContain("name: survey-windows-latest");
  });

  it("keeps the local Windows release harness on pinned persistent inputs through L7", () => {
    const source = readFileSync(new URL("../../desktop/windows/Invoke-LocalL3.ps1", import.meta.url), "utf8");
    expect(source).toContain('foreach ($child in @("node", "npm", "pip", "playwright", "shell", "python-qcodes", "tmp", "uv", "markers"))');
    expect(source).not.toContain('SetEnv "TEMP"');
    expect(source).not.toContain('SetEnv "TMP"');
    expect(source).toContain("function EnsurePinnedNode");
    expect(source).toContain('"https://nodejs.org/dist/v$Version"');
    expect(source).toContain("SHASUMS256.txt");
    expect(source).toContain("Local Windows L3 must run with repo-pinned Node.js");
    expect(source).toContain("function TestRootNativeModules");
    expect(source).toContain("new Database(':memory:')");
    expect(source).toContain("process.versions.modules");
    expect(source).toContain("Node dependencies match package-lock but not Node ABI");
    expect(source).toContain('[ValidateSet("L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7")]');
    expect(source).toContain('if ($LevelIndex -lt 2) { return }');
    expect(source).toContain('if ($LevelIndex -lt 3) { return }');
    expect(source).toContain('SetEnv "QDEVBOT_TEST_PYTHON" $venvPython');
    expect(source).toContain('SetEnv "QDEVBOT_DESKTOP_PYTHON" $venvPython');
    expect(source).toContain('SetEnv "QDEVBOT_DESKTOP_APP_PATH" $DesktopAppPath');
    expect(source).toContain('SetEnv "QDEVBOT_DESKTOP_PACKAGE_MANIFEST" $DesktopPackageManifest');
    expect(source).toContain('SetEnv "QDEVBOT_DISPOSABLE_SESSION_ATTESTATION" $DisposableSessionAttestation');
    expect(source).toContain('if ($LevelIndex -ge 7) { SetEnv "QDEVBOT_PAID_E2E" "1" }');
    expect(source).not.toContain("Repo pins Node $pinned; observed");
  });

  it("attests the real packaged main process instead of Playwright's Windows shell wrapper", () => {
    const source = readFileSync(new URL("../desktop-release/security/package-boundaries.spec.ts", import.meta.url), "utf8");
    expect(source).toContain("packagedMainProcessId");
    expect(source).toContain("await packagedMainProcessId(nativeApp)");
    expect(source).not.toContain("processBoundaryEvidence(nativeApp.process().pid");
    expect(source).toContain('(?:"--inspect=0"|--inspect=0)(?=\\s|$)');
    expect(source).toContain('(?:"--remote-debugging-port=0"|--remote-debugging-port=0)(?=\\s|$)');
  });

  it("distinguishes an exited Windows supervisor from a live ownership ambiguity", () => {
    const source = readFileSync(new URL("../desktop-release/support/native-app.ts", import.meta.url), "utf8");
    expect(source).toContain("Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction Stop");
    expect(source).toContain('Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue');
    expect(source).toContain("if (-not $remaining) { exit 3 }");
    expect(source).toContain("if ((error as { status?: unknown }).status === 3) return null");
    expect(source).toContain("if ($remaining) { [pscustomobject]@{ pid = $pidValue; owned = $false");
  });

  it("keeps local Authenticode setup script-based and password-free", () => {
    const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      scripts: Record<string, string>;
    };
    const source = readFileSync(new URL("../../desktop/windows/Initialize-LocalAuthenticode.ps1", import.meta.url), "utf8");
    const authenticode = readFileSync(new URL("../../desktop/shell/windows-authenticode.mjs", import.meta.url), "utf8");
    const readme = readFileSync(new URL("../../desktop/windows/README.md", import.meta.url), "utf8");
    expect(manifest.scripts["desktop:windows:authenticode:local"]).toContain("Initialize-LocalAuthenticode.ps1");
    expect(manifest.scripts["desktop:windows:authenticode:verify"]).toContain("windows-authenticode.mjs --preflight");
    expect(source).toContain("New-SelfSignedCertificate");
    expect(source).toContain("Cert:\\CurrentUser\\My");
    expect(source).toContain("QDEVBOT_AUTHENTICODE_THUMBPRINT");
    expect(source).toContain("QDEVBOT_AUTHENTICODE_PFX_PASSWORD");
    expect(source).toContain("qdevbot-release-env.ps1");
    expect(source).toContain("$repoRoot = [System.IO.Path]::GetFullPath((Get-Location))");
    expect(source).toContain("$nodeVersionPath = Join-Path $repoRoot '.nvmrc'");
    expect(source).toContain('"node-v$nodeVersion-win-x64"');
    expect(source).not.toContain("__NODE_VERSION__");
    expect(source).not.toContain("Read-Host");
    expect(authenticode).toContain("--preflight");
    expect(authenticode).toContain("preflightWindowsAuthenticode()");
    expect(readme).toContain("npm run desktop:windows:authenticode:local");
    expect(readme).toContain("npm run desktop:windows:authenticode:verify");
    expect(readme).toContain("Authenticode is optional and is not a release gate");
  });

  it("preflights optional Windows Authenticode only for explicitly signed builds", () => {
    const source = readFileSync(new URL("../../desktop/shell/package-macos.mjs", import.meta.url), "utf8");
    const packaged = readFileSync(new URL("../../.github/workflows/desktop-windows-packaged.yml", import.meta.url), "utf8");
    const preflight = source.indexOf("preflightWindowsAuthenticode({ platform, environment: authenticodeEnvironment })");
    const runtime = source.indexOf("resolveManagedRuntimeBundlePath");
    const workflowPreflight = packaged.indexOf("npm run desktop:windows:authenticode:verify");
    const workflowPrepare = packaged.indexOf("npm run desktop:prepare");
    expect(preflight).toBeGreaterThan(0);
    expect(runtime).toBeGreaterThan(0);
    expect(workflowPreflight).toBe(-1);
    expect(workflowPrepare).toBeGreaterThan(0);
    expect(runtime).toBeGreaterThan(0);
    expect(packaged).not.toContain("QDEVBOT_AUTHENTICODE_PFX");
  });

  it("reuses an attested Windows sandbox host when the C# source is unchanged", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-sandbox-host-build-test-"));
    roots.push(root);
    const source = join(root, "windows-sandbox-host.cs");
    const output = join(root, "dist", "qdevbot-windows-sandbox-host.exe");
    const attestation = `${output}.attestation.json`;
    writeFileSync(source, "source v1\n");
    write(output, "compiled v1\n");
    write(attestation, `${JSON.stringify({
      schemaVersion: 1,
      providerId: "qdevbot.windows-appcontainer-job",
      policyRevision: "qdevbot.windows-appcontainer-job/4",
      sourceSha256: sha256File(source),
      executableSha256: sha256File(output),
    })}\n`);

    let compilerCalled = false;
    const reused = buildWindowsSandboxHost({
      platform: "win32",
      source,
      output,
      attestation,
      compilerCandidates: [join(root, "missing-csc.exe")],
      execFileSync: () => { compilerCalled = true; },
    });
    expect(reused?.reused).toBe(true);
    expect(compilerCalled).toBe(false);

    const compiler = join(root, "csc.exe");
    writeFileSync(compiler, "fixture compiler\n");
    writeFileSync(attestation, "{not-json\n");
    compilerCalled = false;
    const rebuiltCorruptAttestation = buildWindowsSandboxHost({
      platform: "win32",
      source,
      output,
      attestation,
      compilerCandidates: [compiler],
      execFileSync: () => {
        compilerCalled = true;
        writeFileSync(output, "compiled after corrupt attestation\n");
      },
    });
    expect(rebuiltCorruptAttestation?.reused).toBe(false);
    expect(compilerCalled).toBe(true);
    expect(JSON.parse(readFileSync(attestation, "utf8")).executableSha256).toBe(sha256File(output));

    writeFileSync(source, "source v2\n");
    compilerCalled = false;
    const rebuilt = buildWindowsSandboxHost({
      platform: "win32",
      source,
      output,
      attestation,
      compilerCandidates: [compiler],
      execFileSync: () => {
        compilerCalled = true;
        writeFileSync(output, "compiled v2\n");
      },
    });
    expect(rebuilt?.reused).toBe(false);
    expect(compilerCalled).toBe(true);
    expect(JSON.parse(readFileSync(attestation, "utf8")).sourceSha256).toBe(sha256File(source));
  });

  it("compiles both native x64 evidence readers with only in-box framework assemblies", () => {
    const environmentSource = fileURLToPath(new URL("../desktop-release/support/windows-process-environment.cs", import.meta.url));
    const frameSource = fileURLToPath(new URL("../desktop-release/support/windows-native-first-frame.cs", import.meta.url));
    if (process.platform !== "win32") {
      expect(readFileSync(environmentSource, "utf8")).toContain("NtQueryInformationProcess");
      expect(readFileSync(frameSource, "utf8")).toContain("DwmFlush");
      expect(readFileSync(frameSource, "utf8")).toContain("PrintWindow");
      expect(readFileSync(frameSource, "utf8")).toContain("JobObjectLimitKillOnJobClose");
      expect(readFileSync(frameSource, "utf8")).toContain("ReportError(\"helper\", error)");
      expect(readFileSync(new URL("../desktop-release/support/windows-native-first-frame.ts", import.meta.url), "utf8"))
        .toContain("windowsFrameworkAssemblyPath");
      expect(readFileSync(new URL("../desktop-release/support/windows-shell.ts", import.meta.url), "utf8"))
        .toContain("$snapshot = @($rows | ForEach-Object { $_ })");
      return;
    }
    expect(existsSync(compile(environmentSource, ["System.Web.Extensions.dll"]))).toBe(true);
    expect(existsSync(compile(frameSource, [
      "System.Drawing.dll", "System.Web.Extensions.dll", "UIAutomationClient.dll", "UIAutomationTypes.dll",
    ]))).toBe(true);
  });

  it("reads the real Windows process, environment, performance, accessibility, SID, and notification-host boundaries", () => {
    const windowsShellSource = readFileSync(new URL("../desktop-release/support/windows-shell.ts", import.meta.url), "utf8");
    expect(windowsShellSource).toContain("$applicationWindows = @($windows | Where-Object");
    expect(windowsShellSource).toContain("windowCount = $applicationWindows.Count");
    const nativeDialogSource = readFileSync(new URL("../desktop-release/support/macos-native-dialog.ts", import.meta.url), "utf8");
    const quitRequest = nativeDialogSource.slice(
      nativeDialogSource.indexOf("export async function requestQdevbotNativeQuit"),
      nativeDialogSource.indexOf("export function cancelQdevbotNativePanel"),
    );
    expect(quitRequest).toContain('getMenuItemById("qdevbot.quit")');
    expect(quitRequest).toContain("item.click(item, window, { triggeredByAccelerator: false } as never);");
    expect(windowsShellSource).not.toContain("SendInput");
    const primaryPatch = readFileSync(new URL("../../desktop/shell/patches/0005-qdevbot-primary-workbench.patch", import.meta.url), "utf8");
    expect(primaryPatch).not.toContain("force-renderer-accessibility");
    expect(primaryPatch).toContain(" app.once('ready', function () {\n+\t// Expose the native QDevBot window and its safety controls");
    expect(primaryPatch).toContain("product.applicationName === 'qdevbot-desktop') app.setAccessibilitySupportEnabled(true)");
    expect(primaryPatch).not.toContain("+if (process.platform === 'win32') app.setAccessibilitySupportEnabled(true);");
    expect(windowsShellSource).toContain("function AttestedPackageProcessIds");
    expect(windowsShellSource).toContain("function AttestedAutomationProcessIds");
    expect(windowsShellSource).toContain('Get-CimInstance Win32_Process -Filter ("ProcessId=" + $pidValue)');
    expect(windowsShellSource).toContain('Get-CimInstance Win32_Process -Filter ("Name=\'" + $escapedProcessName + "\'")');
    expect(windowsShellSource).toContain("$attestedProcessIds -contains [int]$window.Current.ProcessId");
    expect(windowsShellSource).toContain("$window.FindAll([Windows.Automation.TreeScope]::Descendants, $buttonCondition)");
    expect(windowsShellSource).toContain("if ($alertLabels.Count -ge 2) { return $window }");
    const alertAutomation = windowsShellSource.slice(
      windowsShellSource.indexOf("function windowsNativeAlertAutomation"),
      windowsShellSource.indexOf("export function windowsNativeAlertButtons"),
    );
    expect(alertAutomation).toContain('className.ToString() != "#32770"');
    expect(alertAutomation).toContain("owner != IntPtr.Zero && ownerPid == expectedPid");
    expect(alertAutomation).toContain("The native alert owner is not the expected QDevBot package executable");
    expect(alertAutomation).toContain("AutomationElement]::FromHandle");
    expect(alertAutomation).toContain("$controls = $dialog.FindAll([Windows.Automation.TreeScope]::Descendants, [Windows.Automation.Condition]::TrueCondition)");
    expect(alertAutomation).not.toContain("ControlType]::Button");
    expect(alertAutomation).toContain("const uint TaskDialogClickButton = 0x0400 + 102");
    expect(alertAutomation).toContain("'^CommandButton_(\\d+)$'");
    expect(alertAutomation).not.toContain("GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern)");
    expect(alertAutomation).not.toContain("Get-CimInstance");
    expect(alertAutomation).not.toContain("AutomationElement]::RootElement");
    expect(windowsShellSource).toContain("function ProcessOwnerSid");
    expect(windowsShellSource).toContain('Get-CimInstance Win32_Process -Filter ("ProcessId=" + $processId)');
    expect(windowsShellSource).toContain("if ($null -eq $ownerSid) { continue }");
    expect(windowsShellSource).toContain("$allowed.Contains([int]$process.ParentProcessId)");
    expect(windowsShellSource).toContain("SetSelectedPath($dialog, $dialogOwner");
    if (process.platform !== "win32") {
      expect(windowsShellSource).toContain("Win32_PerfFormattedData_PerfProc_Process");
      expect(windowsShellSource).toContain("windowsProcessSecurityInventory");
      expect(windowsShellSource).toContain("$observerPid = [int]$PID");
      expect(windowsShellSource).toContain("const retryRows = rows.filter");
      expect(windowsShellSource).toContain("UIAutomationClient");
      return;
    }
    expect(windowsCurrentUserSid()).toMatch(/^S-1-/);
    expect(windowsProcessTable().some((row) => row.pid === process.pid)).toBe(true);
    expect(windowsProcessPerformanceTable().some((row) => row.pid === process.pid)).toBe(true);
    const security = windowsProcessSecurityInventory(process.pid);
    expect(security.find((row) => row.pid === process.pid)?.sid).toBe(windowsCurrentUserSid());
    expect(security.some((row) => row.pid === process.pid
      && row.environment.split("\0").some((entry) => /^SystemRoot=/i.test(entry)))).toBe(true);
    expect(windowsAccessibilitySnapshot(process.pid)).toEqual([]);
    expect(typeof windowsNotificationCenterIsOpen()).toBe("boolean");
  });
});

describe("Code OSS native modules after the --ignore-scripts install", () => {
  const WINDOWS_ONLY = [
    "@vscode/policy-watcher",
    "@vscode/windows-ca-certs",
    "@vscode/windows-mutex",
    "@vscode/windows-process-tree",
    "@vscode/windows-registry",
    "native-is-elevated",
    "windows-foreground-love",
  ];
  const EVERY_PLATFORM = [
    "@parcel/watcher",
    "@vscode/deviceid",
    "@vscode/spdlog",
    "@vscode/sqlite3",
    "kerberos",
    "native-keymap",
    "native-watchdog",
    "node-pty",
  ];
  const WINDOWS_BINARIES = [
    "@parcel/watcher/build/Release/watcher.node",
    "@vscode/deviceid/build/Release/windows.node",
    "@vscode/policy-watcher/build/Release/vscode-policy-watcher.node",
    "@vscode/spdlog/build/Release/spdlog.node",
    "@vscode/sqlite3/build/Release/vscode-sqlite3.node",
    "@vscode/windows-ca-certs/build/Release/crypt32.node",
    "@vscode/windows-mutex/build/Release/CreateMutex.node",
    "@vscode/windows-process-tree/build/Release/windows_process_tree.node",
    "@vscode/windows-registry/build/Release/winregistry.node",
    "kerberos/build/Release/kerberos.node",
    "native-is-elevated/build/Release/iselevated.node",
    "native-keymap/build/Release/keymapping.node",
    "native-watchdog/build/Release/watchdog.node",
    "node-pty/build/Release/pty.node",
    "node-pty/build/Release/conpty.node",
    "node-pty/build/Release/conpty_console_list.node",
    "windows-foreground-love/build/Release/foreground_love.node",
  ];
  const MACOS_BINARIES = [
    "@parcel/watcher/build/Release/watcher.node",
    "@vscode/spdlog/build/Release/spdlog.node",
    "@vscode/sqlite3/build/Release/vscode-sqlite3.node",
    "kerberos/build/Release/kerberos.node",
    "native-keymap/build/Release/keymapping.node",
    "native-watchdog/build/Release/watchdog.node",
    "node-pty/build/Release/pty.node",
  ];
  // prepareNativeRuntime prepares the host's own list; its tests pass the platform explicitly so they run
  // on every host: the host's own list on Windows and macOS, the Windows list on Linux (not a shipped
  // platform; CI runs Linux as a control).
  const nativePlatform = process.platform === "darwin" ? "darwin" : "win32";

  /** A prepared tree right after `npm ci --ignore-scripts`: every native package present, none compiled. */
  function installedTree() {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-native-modules-"));
    roots.push(root);
    const cacheDir = join(root, "cache");
    const tree = join(cacheDir, "vscode-fixture");
    const lockPackages: Record<string, { version: string; dev?: boolean }> = {};
    const nativePackage = (key: string, options: { dev?: boolean } = {}) => {
      write(join(tree, key, "package.json"), JSON.stringify({ name: key.slice(key.lastIndexOf("node_modules/") + 13), version: "1.0.0" }));
      write(join(tree, key, "binding.gyp"), "{ 'targets': [] }\n");
      lockPackages[key] = { version: "1.0.0", ...(options.dev ? { dev: true } : {}) };
    };
    for (const name of [...EVERY_PLATFORM, ...WINDOWS_ONLY]) nativePackage(`node_modules/${name}`);
    // The tarball's N-API prebuilds do not count: packaging ships only build/Release.
    write(join(tree, "node_modules", "@parcel", "watcher", "prebuilds", `${process.platform}-${process.arch}`, "node.napi.node"), "prebuilt\n");
    nativePackage("node_modules/unlisted-native");
    nativePackage("node_modules/host/node_modules/nested-native");
    nativePackage("node_modules/build-tool-native", { dev: true });
    write(join(tree, "node_modules", "host", "package.json"), JSON.stringify({ name: "host" }));
    // A test fixture inside a package is not a package.
    write(join(tree, "node_modules", "host", "test", "fixtures", "addon", "binding.gyp"), "{ 'targets': [] }\n");
    write(join(tree, "node_modules", "host", "test", "fixtures", "addon", "package.json"), "{}\n");
    write(join(tree, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: lockPackages }));
    return { root, cacheDir, tree };
  }

  function compile(tree: string, key: string, binary = "build/Release/addon.node") {
    write(join(tree, key, ...binary.split("/")), `compiled ${key}/${binary}\n`);
  }

  function compileDeclared(tree: string, platform: string, except?: string) {
    for (const binary of codeOssNativeBinaries(platform)) {
      if (binary !== except) write(join(tree, "node_modules", ...binary.split("/")), `compiled ${binary}\n`);
    }
  }

  function inventoryError(tree: string, platform: string): string {
    try {
      inventoryNativeModules(tree, { platform });
    } catch (error) {
      return String((error as Error).message);
    }
    return "";
  }

  it("names the complete native module list and the exact runtime binaries per platform", () => {
    expect(codeOssNativeModules("win32").sort()).toEqual([...EVERY_PLATFORM, ...WINDOWS_ONLY].sort());
    expect(codeOssNativeModules("darwin").sort()).toEqual([...EVERY_PLATFORM].sort());
    expect(codeOssNativeBinaries("win32").sort()).toEqual([...WINDOWS_BINARIES].sort());
    expect(codeOssNativeBinaries("darwin").sort()).toEqual([...MACOS_BINARIES].sort());
  });

  it.each(["win32", "darwin"])("fails closed on %s naming every missing runtime binary, then accepts the built tree", (platform) => {
    const { tree } = installedTree();
    const declared = codeOssNativeBinaries(platform);

    const message = inventoryError(tree, platform);
    expect(message).toMatch(new RegExp(`not built for ${platform}`));
    for (const binary of declared) {
      const name = binary.slice(0, binary.indexOf("/build/"));
      expect(message, binary).toContain(`node_modules/${name} (missing ${binary.slice(name.length + 1)})`);
    }
    expect(message).toContain("node_modules/unlisted-native (no build/Release/*.node; not in the Code OSS native module list");
    expect(message).toContain("node_modules/host/node_modules/nested-native (no build/Release/*.node;");
    expect(message).not.toContain("build-tool-native");
    expect(message).not.toContain("fixtures");
    if (platform === "darwin") for (const name of WINDOWS_ONLY) expect(message, name).not.toContain(`node_modules/${name} `);

    compileDeclared(tree, platform);
    compile(tree, "node_modules/unlisted-native");
    compile(tree, "node_modules/host/node_modules/nested-native");
    const inventory = inventoryNativeModules(tree, { platform });
    expect(inventory.binaries).toEqual(expect.arrayContaining(declared.map((binary) => `node_modules/${binary}`)));
    expect(inventory.binaries).toContain("node_modules/unlisted-native/build/Release/addon.node");
    expect(inventory.skipped).toContainEqual({ package: "node_modules/build-tool-native", reason: "development-only dependency, not part of the Code OSS application" });
    if (platform === "darwin") {
      for (const name of WINDOWS_ONLY) expect(inventory.skipped).toContainEqual({ package: `node_modules/${name}`, reason: "Code OSS does not load it on darwin" });
      expect(inventory.binaries.some((binary) => WINDOWS_ONLY.some((name) => binary.includes(name)))).toBe(false);
    }
  });

  it.each(["win32", "darwin"])("on %s requires each declared binary by name even when another loadable binary of the package remains", (platform) => {
    for (const binary of codeOssNativeBinaries(platform)) {
      const { tree } = installedTree();
      compile(tree, "node_modules/unlisted-native");
      compile(tree, "node_modules/host/node_modules/nested-native");
      compileDeclared(tree, platform, binary);
      const name = binary.slice(0, binary.indexOf("/build/"));
      // Another binary that would load stays in the same package.
      compile(tree, `node_modules/${name}`, "build/Release/other-loadable.node");
      expect(inventoryError(tree, platform), binary).toBe(
        `Code OSS native modules are not built for ${platform}: node_modules/${name} (missing ${binary.slice(name.length + 1)}).`
        + " The prepared tree is installed with --ignore-scripts; run desktop:prepare-native --force to rebuild"
        + " the native module list against the Electron target in the tree's .npmrc.",
      );
    }
  });

  it("requires @vscode/deviceid's JavaScript on macOS but neither builds nor requires its Windows-only binary there", () => {
    expect(codeOssNativeModules("darwin")).toContain("@vscode/deviceid");
    expect(codeOssNativeBinaries("darwin").some((binary) => binary.startsWith("@vscode/deviceid/"))).toBe(false);
    expect(__nativeRuntime.nativeModulesToBuild("darwin")).not.toContain("@vscode/deviceid");
    expect(__nativeRuntime.nativeModulesToBuild("win32")).toContain("@vscode/deviceid");
    const { tree } = installedTree();
    compileDeclared(tree, "darwin");
    compile(tree, "node_modules/unlisted-native");
    compile(tree, "node_modules/host/node_modules/nested-native");
    // No binary under @vscode/deviceid at all, as on a Mac.
    const inventory = inventoryNativeModules(tree, { platform: "darwin" });
    expect(inventory.binaries.some((binary) => binary.includes("@vscode/deviceid"))).toBe(false);
    // It is still a runtime package there: absent JS fails closed.
    rmSync(join(tree, "node_modules", "@vscode", "deviceid"), { recursive: true, force: true });
    expect(inventoryError(tree, "darwin")).toContain("node_modules/@vscode/deviceid (not installed)");
  });
  it("keeps the upstream-optional windows-foreground-love required on Windows, missing or broken", () => {
    expect(codeOssNativeBinaries("win32")).toContain("windows-foreground-love/build/Release/foreground_love.node");
    expect(codeOssNativeModules("darwin")).not.toContain("windows-foreground-love");
    const { tree } = installedTree();
    compileDeclared(tree, "win32", "windows-foreground-love/build/Release/foreground_love.node");
    compile(tree, "node_modules/unlisted-native");
    compile(tree, "node_modules/host/node_modules/nested-native");
    expect(inventoryError(tree, "win32")).toContain("node_modules/windows-foreground-love (missing build/Release/foreground_love.node)");
    rmSync(join(tree, "node_modules", "windows-foreground-love"), { recursive: true, force: true });
    expect(inventoryError(tree, "win32")).toContain("node_modules/windows-foreground-love (not installed)");
  });

  it("rebuilds only while owning the cache lock beside the cache, and finishes a pending prepare before reading the tree", () => {
    const { cacheDir, tree } = installedTree();
    const injections = {
      platform: nativePlatform,
      electronExecutable: join(tree, "missing-electron"),
      rebuild: () => {},
      smokeNativeRuntime: () => {},
    };
    const owner = acquireDesktopBuildLock(cacheDir, "prepare");
    try {
      let rebuilt = false;
      expect(() => prepareNativeRuntime({ tree, ...injections, rebuild: () => { rebuilt = true; } })).toThrow(/already running/i);
      expect(rebuilt, "nothing may be rebuilt while prepare owns the cache").toBe(false);
      // The owner hands its lock down (packaging, the test-host build).
      expect(() => prepareNativeRuntime({ tree, buildLock: owner, ...injections, rebuild: () => { rebuilt = true; } })).toThrow(/missing or unsafe/);
      expect(rebuilt).toBe(true);
    } finally {
      owner.release();
    }

    // A crashed prepare left the cache parked in its backup.
    write(join(tree, "marker.txt"), "the usable prepared tree\n");
    const journal = preparedCacheJournalPath(cacheDir);
    const replacement = beginReplacement(journal, [cacheDir]);
    mkdirSync(replacement.entries[0].candidate);
    replacement.commitSteps(() => {})[0].run();
    expect(existsSync(tree)).toBe(false);
    let seen = "";
    expect(() => prepareNativeRuntime({
      tree,
      ...injections,
      rebuild: (rebuildTree: string) => { seen = readFileSync(join(rebuildTree, "marker.txt"), "utf8"); },
    })).toThrow(/missing or unsafe/);
    expect(seen, "the rebuild ran on the restored tree").toBe("the usable prepared tree\n");
    expect(existsSync(journal)).toBe(false);
    expect(existsSync(`${cacheDir}.build.lock`)).toBe(false);
  });

  it.each(["win32", "darwin"])("on %s reports a required native package that was never installed", (platform) => {
    const { tree } = installedTree();
    rmSync(join(tree, "node_modules", "kerberos"), { recursive: true, force: true });
    expect(inventoryError(tree, platform)).toContain("node_modules/kerberos (not installed)");
  });

  it("refuses a platform the list does not cover instead of reporting its native runtime complete", () => {
    const refusal = "Code OSS native modules are declared only for win32 and darwin, the platforms QDevBot Desktop ships;"
      + " there is no native module list for linux.";
    const { root, tree } = installedTree();
    // Even a tree where every declared binary of both shipped platforms is present.
    compileDeclared(tree, "win32");
    compileDeclared(tree, "darwin");
    compile(tree, "node_modules/unlisted-native");
    compile(tree, "node_modules/host/node_modules/nested-native");
    expect(inventoryError(tree, "linux")).toBe(refusal);
    const electron = join(root, "electron");
    write(electron, "electron\n");
    const smoked: unknown[] = [];
    expect(() => verifyNativeRuntime({ tree, platform: "linux", electronExecutable: electron, smokeNativeRuntime: (plan: unknown) => { smoked.push(plan); } }))
      .toThrow(refusal);
    // Nothing is rebuilt for it.
    let rebuilt = false;
    expect(() => prepareNativeRuntime({
      tree,
      platform: "linux",
      electronExecutable: electron,
      rebuild: () => { rebuilt = true; },
      smokeNativeRuntime: (plan: unknown) => { smoked.push(plan); },
    })).toThrow(refusal);
    expect(rebuilt).toBe(false);
    expect(() => verifyPackagedNativeRuntime({ appRoot: join(root, "app"), platform: "linux", electronExecutable: electron, smokeNativeRuntime: (plan: unknown) => { smoked.push(plan); } }))
      .toThrow(refusal);
    expect(smoked).toEqual([]);
  });

  it("rebuilds one package per npm call so node-gyp configures never race on a shared dependency", () => {
    const { tree } = installedTree();
    const rebuilds: string[][] = [];
    const realExecFileSync = childProcess.execFileSync;
    vi.spyOn(childProcess, "execFileSync").mockImplementation(((command: string, args?: readonly string[], options?: childProcess.ExecFileSyncOptions) => {
      if (Array.isArray(args) && args.includes("rebuild")) {
        rebuilds.push(args.slice(args.indexOf("rebuild") + 1).filter((arg) => !arg.startsWith("--")));
        return Buffer.from("");
      }
      return realExecFileSync(command, args as string[], options as childProcess.ExecFileSyncOptions);
    }) as typeof childProcess.execFileSync);
    syncBuiltinESMExports();
    try {
      // Nothing gets compiled by the stub, so the preparation must still fail closed afterwards.
      expect(() => prepareNativeRuntime({ tree, platform: nativePlatform, electronExecutable: join(tree, "missing-electron") })).toThrow();
    } finally {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
    expect(rebuilds).toEqual([...__nativeRuntime.nativeModulesToBuild(nativePlatform), "@vscode/ripgrep"].map((name) => [name]));
  });

  it("rebuilds the complete list, loads every declared binary, and fails closed when a rebuild leaves one out", () => {
    const fixedArtifacts = (tree: string) => {
      const release = join(tree, "node_modules", "node-pty", "build", "Release");
      for (const binary of nativePlatform === "win32" ? ["winpty-agent.exe", "winpty.dll"] : ["spawn-helper"]) {
        write(join(release, binary), "helper\n");
        if (nativePlatform !== "win32") chmodSync(join(release, binary), 0o755);
      }
      const ripgrep = join(tree, "node_modules", "@vscode", "ripgrep", "bin", nativePlatform === "win32" ? "rg.exe" : "rg");
      write(ripgrep, "rg\n");
      if (nativePlatform !== "win32") chmodSync(ripgrep, 0o755);
    };
    const setUp = () => {
      const { root, tree } = installedTree();
      rmSync(join(tree, "node_modules", "unlisted-native"), { recursive: true, force: true });
      rmSync(join(tree, "node_modules", "host"), { recursive: true, force: true });
      const electron = join(root, nativePlatform === "win32" ? "electron.exe" : "Electron");
      write(electron, "electron\n");
      if (nativePlatform !== "win32") chmodSync(electron, 0o755);
      return { tree, electron };
    };
    const declared = codeOssNativeBinaries(nativePlatform);

    const { tree, electron } = setUp();
    const rebuilt: string[][] = [];
    const smoked: Array<{ packages: string[]; binaries: string[] }> = [];
    const result = prepareNativeRuntime({
      tree,
      platform: nativePlatform,
      electronExecutable: electron,
      rebuild: (rebuildTree: string, packages: string[]) => {
        rebuilt.push(packages);
        compileDeclared(rebuildTree, nativePlatform);
        fixedArtifacts(rebuildTree);
      },
      smokeNativeRuntime: ({ packages, binaries }: { packages: string[]; binaries: string[] }) => { smoked.push({ packages, binaries }); },
    });
    expect(result.rebuilt).toBe(true);
    expect(rebuilt).toEqual([[...__nativeRuntime.nativeModulesToBuild(nativePlatform), "@vscode/ripgrep"]]);
    expect(smoked).toHaveLength(1);
    expect(smoked[0].packages).toEqual(codeOssNativeModules(nativePlatform));
    expect(smoked[0].binaries.sort()).toEqual(declared.map((binary) => `node_modules/${binary}`).sort());
    expect(Object.keys(result.hashes)).toEqual(expect.arrayContaining(smoked[0].binaries));

    // A rebuild that silently leaves one binary uncompiled stops the preparation.
    const second = setUp();
    expect(() => prepareNativeRuntime({
      tree: second.tree,
      platform: nativePlatform,
      electronExecutable: second.electron,
      rebuild: (rebuildTree: string) => {
        compileDeclared(rebuildTree, nativePlatform, "kerberos/build/Release/kerberos.node");
        fixedArtifacts(rebuildTree);
      },
      smokeNativeRuntime: () => {},
    })).toThrow(/not built for .*node_modules\/kerberos \(missing build\/Release\/kerberos\.node\)/);
  });
});

describe("Packaged App native runtime in the layout packaging produced", () => {
  function pickleUInt32(value: number): Buffer {
    const buffer = Buffer.alloc(8);
    buffer.writeUInt32LE(4, 0);
    buffer.writeUInt32LE(value, 4);
    return buffer;
  }
  function pickleString(text: string): Buffer {
    const bytes = Buffer.from(text, "utf8");
    const padded = Math.ceil((4 + bytes.length) / 4) * 4;
    const buffer = Buffer.alloc(4 + padded);
    buffer.writeUInt32LE(padded, 0);
    buffer.writeUInt32LE(bytes.length, 4);
    bytes.copy(buffer, 8);
    return buffer;
  }
  type ArchiveFile = { contents: string } | { unpacked: string } | { unpackedMissing: true };
  /** The ASAR format build/lib/asar.js writes: size pickle, header pickle, packed file bodies; unpacked files beside. */
  function writeAsar(archive: string, files: Record<string, ArchiveFile>) {
    const header: { files: Record<string, any> } = { files: {} };
    const bodies: Buffer[] = [];
    let offset = 0;
    for (const [path, entry] of Object.entries(files)) {
      const parts = path.split("/");
      let node = header;
      for (const part of parts.slice(0, -1)) node = (node.files[part] ??= { files: {} });
      if ("contents" in entry) {
        const body = Buffer.from(entry.contents);
        node.files[parts.at(-1)!] = { size: body.length, offset: String(offset) };
        bodies.push(body);
        offset += body.length;
      } else {
        const body = Buffer.from("unpacked" in entry ? entry.unpacked : "");
        node.files[parts.at(-1)!] = { size: body.length, unpacked: true };
        if ("unpacked" in entry) write(join(`${archive}.unpacked`, ...parts), entry.unpacked);
      }
    }
    const headerBuffer = pickleString(JSON.stringify(header));
    mkdirSync(join(archive, ".."), { recursive: true });
    writeFileSync(archive, Buffer.concat([pickleUInt32(headerBuffer.length), headerBuffer, ...bodies]));
  }

  const platform = process.platform === "darwin" ? "darwin" : "win32";
  const helpers = () => __nativeRuntime.nativeArtifacts(platform).map((path: string) => path.slice("node_modules/".length));

  /**
   * "loose": what Code OSS 1.96.2 packaging actually emits (build/lib/asar.js with
   * the gulpfile's skip glob "!node_modules/vsda/**" leaves every other file loose;
   * the archive holds only vsda). "archive": node_modules.asar with every native
   * file in node_modules.asar.unpacked, as the archive's unpack globs describe.
   */
  function packagedApp(layout: "loose" | "archive", change: (files: Record<string, ArchiveFile>) => void = () => {}) {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-packaged-native-"));
    roots.push(root);
    const appRoot = join(root, "resources", "app");
    const electron = join(root, platform === "win32" ? "QDevBot Desktop.exe" : "Electron");
    write(electron, "electron\n");
    if (platform !== "win32") chmodSync(electron, 0o755);
    const files: Record<string, ArchiveFile> = {};
    for (const name of codeOssNativeModules(platform)) {
      files[`${name}/package.json`] = { contents: JSON.stringify({ name, main: "index.js" }) };
      files[`${name}/index.js`] = { contents: "module.exports = {};\n" };
    }
    for (const path of [...codeOssNativeBinaries(platform), ...helpers()]) files[path] = { unpacked: `binary ${path}\n` };
    change(files);
    if (layout === "loose") {
      for (const [path, entry] of Object.entries(files)) {
        if ("contents" in entry) write(join(appRoot, "node_modules", ...path.split("/")), entry.contents);
        else if ("unpacked" in entry) write(join(appRoot, "node_modules", ...path.split("/")), entry.unpacked);
        if (platform !== "win32" && (path.endsWith("/spawn-helper") || path.endsWith("/rg"))) chmodSync(join(appRoot, "node_modules", ...path.split("/")), 0o755);
      }
      writeAsar(join(appRoot, "node_modules.asar"), { "vsda/index.js": { contents: "module.exports = {};\n" } });
    } else {
      writeAsar(join(appRoot, "node_modules.asar"), files);
      for (const path of helpers()) {
        const unpacked = join(appRoot, "node_modules.asar.unpacked", ...path.split("/"));
        if (platform !== "win32" && existsSync(unpacked)) chmodSync(unpacked, 0o755);
      }
    }
    return { appRoot, electron };
  }

  function verify(app: { appRoot: string; electron: string }) {
    const smoked: Array<{ packages: Array<{ name: string; kind: string }>; binaries: string[]; ripgrep: string }> = [];
    const result = verifyPackagedNativeRuntime({
      appRoot: app.appRoot,
      platform,
      electronExecutable: app.electron,
      smokeNativeRuntime: (plan: { packages: Array<{ name: string; kind: string }>; binaries: string[]; ripgrep: string }) => { smoked.push(plan); },
    });
    return { result, smoked };
  }

  function failure(app: { appRoot: string; electron: string }): string {
    try {
      verify(app);
    } catch (error) {
      return String((error as Error).message);
    }
    return "";
  }

  it("reads the archive header build/lib/asar.js writes", () => {
    const { appRoot } = packagedApp("archive");
    const header = readAsarHeader(join(appRoot, "node_modules.asar"));
    expect(header.files["node-pty"].files["package.json"]).toEqual({ size: expect.any(Number), offset: expect.any(String) });
    expect(header.files["node-pty"].files.build.files.Release.files["pty.node"]).toMatchObject({ unpacked: true });
  });

  it("verifies loose node_modules, the layout Code OSS 1.96.2 packaging emits, resolving packages from the App", () => {
    const app = packagedApp("loose");
    const { result, smoked } = verify(app);
    expect(smoked).toHaveLength(1);
    expect(smoked[0].packages).toEqual(codeOssNativeModules(platform).map((name) => ({ name, kind: "loose" })));
    expect(smoked[0].binaries).toEqual(codeOssNativeBinaries(platform).map((path) => join(app.appRoot, "node_modules", ...path.split("/"))));
    expect(smoked[0].ripgrep).toBe(join(app.appRoot, "node_modules", "@vscode", "ripgrep", "bin", platform === "win32" ? "rg.exe" : "rg"));
    expect(Object.keys(result.hashes).every((key) => key.startsWith("node_modules/"))).toBe(true);
  });

  it("verifies an ASAR layout: packages resolved through the archive, binaries inspected in node_modules.asar.unpacked", () => {
    const app = packagedApp("archive");
    expect(existsSync(join(app.appRoot, "node_modules"))).toBe(false);
    const { result, smoked } = verify(app);
    expect(smoked[0].packages).toEqual(codeOssNativeModules(platform).map((name) => ({ name, kind: "archived" })));
    expect(smoked[0].binaries).toEqual(codeOssNativeBinaries(platform).map((path) => join(app.appRoot, "node_modules.asar.unpacked", ...path.split("/"))));
    expect(smoked[0].ripgrep).toBe(join(app.appRoot, "node_modules.asar.unpacked", "@vscode", "ripgrep", "bin", platform === "win32" ? "rg.exe" : "rg"));
    expect(Object.keys(result.hashes).every((key) => key.startsWith("node_modules.asar.unpacked/"))).toBe(true);
  });

  it("fails closed on a native binary stored inside the archive instead of unpacked", () => {
    const binary = codeOssNativeBinaries(platform).find((path) => path.startsWith("kerberos/"))!;
    const message = failure(packagedApp("archive", (files) => { files[binary] = { contents: "packed binary\n" }; }));
    expect(message).toContain(`${binary} (stored inside node_modules.asar, not unpacked)`);
  });

  it("fails closed on a binary the archive marks unpacked that is not on disk", () => {
    const binary = codeOssNativeBinaries(platform).find((path) => path.startsWith("node-pty/"))!;
    const message = failure(packagedApp("archive", (files) => { files[binary] = { unpackedMissing: true }; }));
    expect(message).toMatch(new RegExp(`${binary.replaceAll("/", "\\/").replaceAll(".", "\\.")} \\(marked unpacked but missing`));
  });

  it.each(["loose", "archive"] as const)("fails closed in the %s layout on a missing package or a missing declared binary, even with another binary left", (layout) => {
    const name = codeOssNativeModules(platform).find((module) => module === "native-keymap")!;
    expect(failure(packagedApp(layout, (files) => {
      delete files[`${name}/package.json`];
      delete files[`${name}/index.js`];
    }))).toContain(`${name} (package not in node_modules or node_modules.asar)`);
    const binary = codeOssNativeBinaries(platform).find((path) => path.startsWith(`${name}/`))!;
    expect(failure(packagedApp(layout, (files) => {
      delete files[binary];
      files[`${name}/build/Release/other-loadable.node`] = { unpacked: "other\n" };
    }))).toContain(`${binary} (missing)`);
  });
});
