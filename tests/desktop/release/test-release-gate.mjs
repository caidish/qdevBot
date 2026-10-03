import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { sha256File, sha256Text, sha256Tree, treeEntries } from "../../../desktop/shell/integrity.mjs";
import { EXPECTED_PATCHES, verifyObservedProcessTree, verifyPackageEvidence } from "./package-evidence.mjs";
import {
  evaluateManualOraclePlan,
  evaluateNodeTap,
  evaluatePlaywrightReport,
  evaluateVitestReport,
  evaluateVitestSurveyReport,
  verifyBehavioralComponentOracleTitles,
  verifyRuntimeOracleTitles,
} from "./release-gate-lib.mjs";
import { validateGlobalOracleTitleBindings, validateReleaseRegistry } from "./registry-lib.mjs";
import { verifyDisposableGuiSession } from "./disposable-session.mjs";
import { isolateSourceSuiteEnvironment } from "./suite-environment.mjs";
import { observedProcessSnapshot } from "./process-observer-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const registry = JSON.parse(readFileSync(resolve(repoRoot, "tests/desktop/release-test-registry.json"), "utf8"));
const clone = () => structuredClone(registry);

function write(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value, { encoding: "utf8", ...(mode ? { mode } : {}) });
}

test("Windows native alert automation canonicalizes localized action buttons", () => {
  const source = readFileSync(resolve(repoRoot, "tests/desktop-release/support/windows-shell.ts"), "utf8");
  const canonicalizer = source.slice(source.indexOf("function CanonicalAlertLabel"), source.indexOf("function ProcessOwnerSid"));
  const buttons = source.slice(source.indexOf("if ($mode -eq 'buttons')"), source.indexOf("if ($mode -eq 'press-label')"));
  assert.match(canonicalizer, /重试/);
  assert.match(canonicalizer, /return 'Retry'/);
  assert.match(buttons, /CanonicalAlertLabel/);
  for (const titleBarButton of ["Close", "Maximize", "Minimize"]) {
    assert.doesNotMatch(canonicalizer, new RegExp(`return '${titleBarButton}'`));
  }
});

test("managed runtime probe requires the notebook-save bridge", () => {
  const source = readFileSync(resolve(repoRoot, "desktop/runtime/runtime-bundle.mjs"), "utf8");
  assert.match(source, /import save_active_notebook/);
  assert.match(source, /callable\(save_active_notebook\)/);
  assert.match(source, /qdevbot-runtime-probe-/);
  assert.match(source, /removeAfterRuntimeUse\(probeHome/);
});

test("source release suites use isolated home, state, app-data, and temporary paths", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-release-environment-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const inherited = {
    HOME: "/real/home",
    USERPROFILE: "C:\\Users\\real",
    APPDATA: "C:\\Users\\real\\AppData\\Roaming",
    LOCALAPPDATA: "C:\\Users\\real\\AppData\\Local",
    TEMP: "C:\\Users\\real\\AppData\\Local\\Temp",
    PLAYWRIGHT_BROWSERS_PATH: "C:\\runner\\ms-playwright",
    PATH: "fixture-path",
  };
  const source = isolateSourceSuiteEnvironment({
    environment: inherited,
    suite: { id: "integration", packageRequired: false },
    stateRoot: root,
    platform: "win32",
  });
  const profile = resolve(root, "integration", "profile");
  assert.equal(source.HOME, profile);
  assert.equal(source.USERPROFILE, profile);
  assert.equal(source.QDEVBOT_HOME, join(profile, ".qdevbot"));
  assert.equal(source.APPDATA, join(profile, "AppData", "Roaming"));
  assert.equal(source.LOCALAPPDATA, join(profile, "AppData", "Local"));
  assert.equal(source.TEMP, join(profile, "tmp"));
  assert.equal(source.TMP, join(profile, "tmp"));
  assert.equal(source.PLAYWRIGHT_BROWSERS_PATH, inherited.PLAYWRIGHT_BROWSERS_PATH);
  assert.equal(source.PATH, inherited.PATH);

  const packaged = isolateSourceSuiteEnvironment({
    environment: inherited,
    suite: { id: "native-package", packageRequired: true },
    stateRoot: root,
    platform: "win32",
  });
  assert.deepEqual(packaged, inherited);
});

function packageFixture(t, packagePlatform = "darwin") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-package-evidence-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const isWindows = packagePlatform === "win32";
  const appDirectory = isWindows ? `VSCode-win32-${process.arch}` : "QDevBot Desktop.app";
  const appPath = join(root, appDirectory);
  const resourcesRoot = isWindows ? join(appPath, "resources") : join(appPath, "Contents", "Resources");
  const appRoot = join(resourcesRoot, "app");
  const extension = join(appRoot, "extensions", "qdevbot-desktop");
  const executable = isWindows
    ? join(appPath, "QDevBot Desktop.exe")
    : join(appPath, "Contents", "MacOS", "QDevBot Desktop");
  write(executable, "fixture executable\n", 0o700);
  chmodSync(executable, 0o700);
  write(join(appRoot, "product.json"), JSON.stringify({
    applicationName: "qdevbot-desktop",
    nameLong: "QDevBot Desktop",
    ...(isWindows ? {
      win32AppUserModelId: "QDevBot.Desktop",
      win32x64AppId: "{{6EDFA875-A2C6-4CA2-9C31-0BA864A4033D}",
      win32x64UserAppId: "{{458E58BF-E63C-411E-91D6-33D4EA76A4EA}",
    } : { darwinBundleIdentifier: "com.qdevbot.desktop" }),
    commit: "fabdb6a30b49f79a7aba0f2ad9df9b399473380f",
    extensionsGallery: null,
  }));
  for (const theme of ["theme-defaults", "theme-seti"]) write(join(appRoot, "extensions", theme, "package.json"), "{}\n");
  const primary = join(appRoot, "out", "vs", "workbench", "workbench.desktop.main.js");
  const main = join(appRoot, "out", "main.js");
  const rendererRecovery = join(appRoot, "out", "nls.keys.json");
  write(primary, "QDevBot Desktop supervisor attachment has not started.\n");
  write(main, [
    "QDevBot supervisor socket is unavailable.",
    "Unknown QDevBot safety dispatch.",
    "QDevBot: approval needed",
    "QDevBot Desktop needs recovery",
    "Recovery never replays a notebook cell, measurement, or hardware action.",
  ].join("\n"));
  write(rendererRecovery, JSON.stringify([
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
  write(join(extension, "webview-ui", "index.html"), "<!doctype html>\n");
  write(join(extension, "dist", "extension.js"), "export {};\n");
  write(join(extension, "adapter", "cli.js"), "export {};\n");
  if (isWindows) {
    const sandboxHost = join(extension, "adapter", "desktop", "qdevbot-windows-sandbox-host.exe");
    write(sandboxHost, "signed sandbox host fixture\n", 0o700);
    write(`${sandboxHost}.attestation.json`, JSON.stringify({
      schemaVersion: 1,
      providerId: "qdevbot.windows-appcontainer-job",
      policyRevision: "qdevbot.windows-appcontainer-job/4",
      sourceSha256: "d".repeat(64),
      executableSha256: sha256File(sandboxHost),
    }));
  }
  const installManifest = { schemaVersion: 1, payloadSha256: "a".repeat(64), files: [], sourceInputs: {} };
  write(join(extension, "INSTALL-MANIFEST.json"), JSON.stringify(installManifest));
  const runtimePath = join(resourcesRoot, "qdevbot-runtime");
  const runtimeManifestPath = join(runtimePath, "manifest.json");
  const runtimeArchivePath = join(runtimePath, "runtime.tar.gz");
  const runtimeManifest = { schemaVersion: 1, runtimeId: "fixture-runtime", archive: "runtime.tar.gz" };
  write(runtimeManifestPath, JSON.stringify(runtimeManifest));
  write(runtimeArchivePath, "runtime\n");
  const runtime = {
    manifest: runtimeManifest,
    manifestPath: runtimeManifestPath,
    archivePath: runtimeArchivePath,
    manifestHash: sha256Text(JSON.stringify(runtimeManifest)),
    archiveSha256: sha256File(runtimeArchivePath),
  };
  const runtimeLockPath = join(
    repoRoot,
    "desktop",
    "runtime",
    isWindows ? "managed-runtime.win32-x64.lock.json" : "managed-runtime.lock.json",
  );
  const runtimeConstraintsPath = join(repoRoot, "desktop", "runtime", "managed-runtime.constraints.txt");
  const runtimeLock = JSON.parse(readFileSync(runtimeLockPath, "utf8"));
  const releaseRegistryPath = join(repoRoot, "tests", "desktop", "release-test-registry.json");
  const releaseRegistry = JSON.parse(readFileSync(releaseRegistryPath, "utf8"));
  const manifest = {
    schemaVersion: 1,
    kind: isWindows ? "qdevbot-code-oss-windows-phase-one" : "qdevbot-code-oss-macos-phase-one",
    arch: process.arch,
    universal: false,
    appDirectory,
    codeOssCommit: "fabdb6a30b49f79a7aba0f2ad9df9b399473380f",
    qdevbotCommit: execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim(),
    qdevbotTree: execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: repoRoot, encoding: "utf8" }).trim(),
    releaseRegistrySha256: sha256File(releaseRegistryPath),
    releaseOraclePlanSha256: sha256File(join(repoRoot, releaseRegistry.oraclePlan)),
    patches: EXPECTED_PATCHES,
    preparedSourceSha256: "b".repeat(64),
    policySha256: sha256File(join(repoRoot, "desktop", "shell", "extensions.allowlist.json")),
    builtInExtensions: ["qdevbot-desktop", "theme-defaults", "theme-seti"],
    primaryWorkbenchSha256: sha256File(primary),
    mainSafetySha256: sha256File(main),
    mainSupervisorClientSha256: sha256File(main),
    backgroundNotificationsSha256: sha256File(main),
    rendererRecoverySha256: sha256File(rendererRecovery),
    webAppSha256: sha256Tree(join(extension, "webview-ui"), { rejectSymlinks: true }),
    adapterSha256: sha256Tree(join(extension, "adapter"), { rejectSymlinks: true }),
    extensionSha256: sha256Tree(extension),
    extensionManifestSha256: sha256Text(JSON.stringify(installManifest)),
    managedRuntimeBundled: true,
    managedRuntimeId: runtimeManifest.runtimeId,
    managedRuntimeManifestHash: runtime.manifestHash,
    managedRuntimeManifestSha256: sha256File(runtimeManifestPath),
    managedRuntimeArchiveSha256: runtime.archiveSha256,
    managedRuntimeBuildLockSha256: sha256File(runtimeLockPath),
    managedRuntimeConstraintsSha256: sha256File(runtimeConstraintsPath),
    managedRuntimeSourceRevisions: {
      instrmcp: runtimeLock.sources.instrmcp.revision,
      qmeasure: runtimeLock.sources.qmeasure.revision,
    },
    appSha256: sha256Tree(appPath),
    ...(isWindows ? (() => {
      const peHashes = treeEntries(appPath, { rejectSymlinks: true })
        .filter((entry) => "sha256" in entry && /\.(?:exe|dll|node)$/i.test(entry.path))
        .map((entry) => [entry.path, entry.sha256]);
      return {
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
    })() : {}),
  };
  const manifestPath = join(root, `PACKAGE-${isWindows ? "windows" : "macos"}-${process.arch}.json`);
  write(manifestPath, JSON.stringify(manifest));
  let uninstaller;
  if (isWindows) {
    uninstaller = join(root, "Uninstall QDevBot Desktop.exe");
    write(uninstaller, "signed uninstaller fixture\n", 0o700);
    write(join(root, "INSTALL-STATE.json"), JSON.stringify({
      schemaVersion: 1,
      productId: "QDevBot.Desktop",
      installRoot: root,
      applicationExecutable: `${appDirectory}/QDevBot Desktop.exe`,
      packageManifestFile: `PACKAGE-windows-${process.arch}.json`,
      packageManifestSha256: sha256File(manifestPath),
      installerManifestSha256: "c".repeat(64),
      authenticodeStatus: "verified",
      signerThumbprint: "A".repeat(40),
      urlProtocol: "qdevbot-desktop",
      appUserModelId: "QDevBot.Desktop",
      installedAtUtc: "2026-08-27T00:00:00.000Z",
    }));
  }
  return { root, appPath, appRoot, executable, manifestPath, manifest, runtime, uninstaller };
}

function fixtureWindowsSignatureEvidence(fixture) {
  return {
    status: "verified",
    application: {
      status: "verified",
      signedFileCount: fixture.manifest.authenticode.signedFileCount,
      signedFilesSha256: fixture.manifest.authenticode.signedFilesSha256,
      signerThumbprint: fixture.manifest.authenticode.certificate.thumbprint,
    },
    installer: {
      status: "verified",
      signedFileCount: 1,
      signerThumbprint: fixture.manifest.authenticode.certificate.thumbprint,
    },
    nativeInstalledState: true,
  };
}

test("the checked-in release registry is valid and complete", () => {
  const result = validateReleaseRegistry(registry, repoRoot);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.counts, { requirements: 50, suites: 22, files: 117, oracles: 94 });
});

test("registry validation fails closed on a missing registered file", () => {
  const candidate = clone();
  candidate.suites[0].files[0] = "tests/desktop/release/does-not-exist.mjs";
  assert.match(validateReleaseRegistry(candidate, repoRoot).errors.join("\n"), /file is missing/);
});

test("registry validation rejects missing, duplicate, and one-way requirement coverage", () => {
  const missing = clone();
  missing.requirements = missing.requirements.filter((entry) => entry.id !== "UI-043");
  assert.match(validateReleaseRegistry(missing, repoRoot).errors.join("\n"), /requirement is missing: UI-043/);

  const duplicate = clone();
  duplicate.suites.push(structuredClone(duplicate.suites[0]));
  assert.match(validateReleaseRegistry(duplicate, repoRoot).errors.join("\n"), /duplicate id registry-self/);

  const oneWay = clone();
  oneWay.requirements.find((entry) => entry.id === "UI-001").coveredBy.push("contracts");
  assert.match(validateReleaseRegistry(oneWay, repoRoot).errors.join("\n"), /contracts does not reciprocally list/);
});

test("registry validation keeps package and credentials at their real boundaries", () => {
  const packageLie = clone();
  packageLie.suites.find((entry) => entry.id === "native-package").packageRequired = false;
  assert.match(validateReleaseRegistry(packageLie, repoRoot).errors.join("\n"), /packageRequired must be true/);

  for (const name of ["OPENAI_API_KEY", "QDEVBOT_AUTHENTICODE_PFX", "QDEVBOT_AUTHENTICODE_PFX_PASSWORD", "SSH_PRIVATE_KEY"]) {
    const credentialLeak = clone();
    credentialLeak.suites.find((entry) => entry.id === "contracts").environment = { [name]: "unsafe" };
    assert.match(validateReleaseRegistry(credentialLeak, repoRoot).errors.join("\n"), /credential-like environment is forbidden/);
  }

  for (const name of ["NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "ELECTRON_RUN_AS_NODE"]) {
    const injection = clone();
    injection.suites.find((entry) => entry.id === "contracts").environment = { [name]: "unsafe" };
    assert.match(validateReleaseRegistry(injection, repoRoot).errors.join("\n"), /runtime-injection environment is forbidden/);
  }

  const paidTrace = clone();
  paidTrace.suites.find((entry) => entry.id === "native-paid").trace = "retain-on-failure";
  assert.match(validateReleaseRegistry(paidTrace, repoRoot).errors.join("\n"), /credential provisioning requires trace=off/);

  const missingDisposable = clone();
  delete missingDisposable.suites.find((entry) => entry.id === "native-cold-deeplink").requiresDisposableGuiSession;
  assert.match(validateReleaseRegistry(missingDisposable, repoRoot).errors.join("\n"), /requiresDisposableGuiSession must be true/);

  const disposableLie = clone();
  disposableLie.suites.find((entry) => entry.id === "native-package").requiresDisposableGuiSession = true;
  assert.match(validateReleaseRegistry(disposableLie, repoRoot).errors.join("\n"), /requiresDisposableGuiSession belongs only/);

  const platformLie = clone();
  platformLie.suites.find((entry) => entry.id === "native-driver-capability-windows").platforms = ["win32", "darwin"];
  assert.match(validateReleaseRegistry(platformLie, repoRoot).errors.join("\n"), /canonical host-platform order/);

  const unknownPlatform = clone();
  unknownPlatform.suites.find((entry) => entry.id === "native-driver-capability-windows").platforms = ["freebsd"];
  assert.match(validateReleaseRegistry(unknownPlatform, repoRoot).errors.join("\n"), /supported host-platform array/);

  const platformEscape = clone();
  platformEscape.suites.find((entry) => entry.id === "contracts").platforms = ["win32"];
  assert.match(validateReleaseRegistry(platformEscape, repoRoot).errors.join("\n"), /allowed only for a registered native boundary suite/);
});

test("L3 preflight records the exact native boundary selected for this host", () => {
  const result = spawnSync(process.execPath, [resolve(here, "run-release-gate.mjs"), "--level", "L3", "--preflight"], {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const preflight = JSON.parse(result.stdout);
  const nativeSuites = ["native-driver-probe-macos", "native-driver-capability-windows", "native-driver-probe-windows"];
  const expectedApplicable = process.platform === "darwin"
    ? ["native-driver-probe-macos"]
    : process.platform === "win32"
      ? ["native-driver-capability-windows", "native-driver-probe-windows"]
      : [];
  assert.deepEqual(
    preflight.nonApplicableSuites.filter((id) => nativeSuites.includes(id)),
    nativeSuites.filter((id) => !expectedApplicable.includes(id)),
  );
  assert.deepEqual(
    preflight.suites.map((suite) => suite.id).filter((id) => nativeSuites.includes(id)),
    expectedApplicable,
  );
  assert.deepEqual(preflight.errors, []);
});

test("registry validation rejects false final-product evidence and undeclared fixtures", () => {
  const unitLie = clone();
  Object.assign(unitLie.suites.find((entry) => entry.id === "contracts"), {
    finalProductEvidence: true,
  });
  assert.match(validateReleaseRegistry(unitLie, repoRoot).errors.join("\n"), /requires evidenceClass packaged-native/);

  const productMock = clone();
  productMock.suites.find((entry) => entry.id === "native-simulated-journey").allowedProductMocks = ["fake-adapter"];
  assert.match(validateReleaseRegistry(productMock, repoRoot).errors.join("\n"), /forbids product mocks|product-authored mocks/);

  const noExactFinalOracle = clone();
  noExactFinalOracle.oracles = noExactFinalOracle.oracles.filter((entry) => entry.suite !== "native-paid");
  assert.match(validateReleaseRegistry(noExactFinalOracle, repoRoot).errors.join("\n"), /native-paid: finalProductEvidence requires at least one exact automated oracle/);

  const externalFixture = clone();
  externalFixture.suites.find((entry) => entry.id === "native-security").allowedExternalBoundaryFixtures = ["deterministic-model-provider"];
  assert.match(validateReleaseRegistry(externalFixture, repoRoot).errors.join("\n"), /allowedExternalBoundaryFixtures/);

  const missingPackage = clone();
  missingPackage.suites.find((entry) => entry.id === "native-package").requiresRealComponents = ["primary-workbench", "adapter"];
  assert.match(validateReleaseRegistry(missingPackage, repoRoot).errors.join("\n"), /requires the real packaged-app/);

  const behavioralLie = clone();
  behavioralLie.suites.find((entry) => entry.id === "native-simulated-boundaries").requiresBehavioralComponents.instrmcp = "WB-PKG-FIRSTFRAME-01";
  assert.match(validateReleaseRegistry(behavioralLie, repoRoot).errors.join("\n"), /must use an automated oracle in the same suite/);

  const inventedBehavioralComponent = clone();
  inventedBehavioralComponent.suites.find((entry) => entry.id === "native-simulated-boundaries").requiresBehavioralComponents.fake = "WB-PKG-JUPYTER-01";
  assert.match(validateReleaseRegistry(inventedBehavioralComponent, repoRoot).errors.join("\n"), /unknown behavioral component fake/);
});

test("registry validation requires packaged-native closure for native PRD requirements", () => {
  const candidate = clone();
  const ui005 = candidate.requirements.find((entry) => entry.id === "UI-005");
  ui005.coveredBy = ui005.coveredBy.filter((suiteId) => suiteId !== "native-picker");
  candidate.suites.find((entry) => entry.id === "native-picker").requirements =
    candidate.suites.find((entry) => entry.id === "native-picker").requirements.filter((id) => id !== "UI-005");
  assert.match(validateReleaseRegistry(candidate, repoRoot).errors.join("\n"), /UI-005: requires packaged-native final-product closure/);
});

test("registry validation requires every approved oracle to map to a registered executable test", () => {
  const missing = clone();
  missing.oracles = missing.oracles.filter((entry) => entry.id !== "WB-SAFE-UNIT-01");
  assert.match(validateReleaseRegistry(missing, repoRoot).errors.join("\n"), /approved oracle is missing: WB-SAFE-UNIT-01/);

  const unregistered = clone();
  unregistered.oracles.find((entry) => entry.id === "WB-BRIDGE-01").file = "tests/desktop-codeoss/workbench-fixture.spec.ts";
  assert.match(validateReleaseRegistry(unregistered, repoRoot).errors.join("\n"), /oracle file is not registered by suite codeoss-unit/);

  const inventedPass = clone();
  inventedPass.oracles.find((entry) => entry.id === "WB-BRIDGE-01").test = "this test does not exist";
  assert.match(validateReleaseRegistry(inventedPass, repoRoot).errors.join("\n"), /exact executable test title must be discovered once/);

  const inventedManual = clone();
  inventedManual.oracles.find((entry) => entry.id === "WB-A11Y-VO-01").test = "invented manual verdict";
  assert.match(validateReleaseRegistry(inventedManual, repoRoot).errors.join("\n"), /exact manual oracle heading must occur once/);

  const omittedManualCase = clone();
  omittedManualCase.manualCases = omittedManualCase.manualCases.filter((entry) => entry.id !== "MANUAL-ESTOP-01");
  assert.match(validateReleaseRegistry(omittedManualCase, repoRoot).errors.join("\n"), /manualPlan has unregistered mandatory case/);

  const inventedManualCase = clone();
  inventedManualCase.manualCases.push({ id: "MANUAL-INVENTED-01", test: "Test: invented manual pass" });
  assert.match(validateReleaseRegistry(inventedManualCase, repoRoot).errors.join("\n"), /heading\(s\) absent from manualPlan/);

  assert.match(validateGlobalOracleTitleBindings(
    [{ id: "WB-DUP-01", file: "one.ts", test: "WB-DUP-01 canonical" }],
    new Map([
      ["one.ts", ["WB-DUP-01 canonical"]],
      ["two.ts", ["second standalone occurrence (WB-DUP-01): duplicate"]],
    ]),
  ).join("\n"), /exactly one discovered executable title globally; found 2/);
});

test("Vitest report evaluation rejects zero discovery, skip, todo, and failure", () => {
  const pass = { numTotalTests: 2, numPassedTests: 2, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true, testResults: [{ assertionResults: [{ title: "one" }, { title: "two" }] }] };
  assert.deepEqual(evaluateVitestReport(pass), { tests: 2, titles: ["one", "two"], errors: [] });
  for (const report of [
    { ...pass, numTotalTests: 0, numPassedTests: 0 },
    { ...pass, numPassedTests: 1, numPendingTests: 1 },
    { ...pass, numPassedTests: 1, numTodoTests: 1 },
    { ...pass, numPassedTests: 1, numFailedTests: 1, success: false },
  ]) assert.notEqual(evaluateVitestReport(report).errors.length, 0);
});

test("Vitest survey evaluation allows pending tests but rejects false or empty reports", () => {
  const pass = {
    numTotalTests: 2,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 1,
    numTodoTests: 0,
    success: true,
    testResults: [{ name: "one.ts", status: "passed" }],
  };
  assert.deepEqual(evaluateVitestSurveyReport(pass), {
    tests: 2,
    passed: 1,
    failed: 0,
    pending: 1,
    todo: 0,
    failedFiles: [],
    errors: [],
  });
  for (const report of [
    { ...pass, numTotalTests: 0, numPassedTests: 0, numPendingTests: 0 },
    { ...pass, numPassedTests: 0, numFailedTests: 1, success: false, testResults: [{ name: "one.ts", status: "failed" }] },
    { ...pass, testResults: [] },
    { ...pass, numTotalTests: 3 },
  ]) assert.notEqual(evaluateVitestSurveyReport(report).errors.length, 0);
});

test("Playwright report evaluation rejects zero discovery and skipped/unexpected results", () => {
  const passedTest = { projectName: "", status: "expected", results: [{ status: "passed" }] };
  const pass = { suites: [{ specs: [{ title: "journey", tests: [passedTest] }] }], stats: { expected: 1, skipped: 0, unexpected: 0 } };
  assert.deepEqual(evaluatePlaywrightReport(pass), { tests: 1, titles: ["journey"], errors: [] });
  assert.notEqual(evaluatePlaywrightReport({ suites: [], stats: { expected: 0, skipped: 0, unexpected: 0 } }).errors.length, 0);
  assert.notEqual(evaluatePlaywrightReport({ suites: [{ specs: [{ title: "journey", tests: [{ ...passedTest, status: "skipped", results: [{ status: "skipped" }] }] }] }], stats: { expected: 0, skipped: 1, unexpected: 0 } }).errors.length, 0);
  assert.match(evaluatePlaywrightReport({ suites: [{ specs: [{ tests: [passedTest] }] }], stats: { expected: 1, skipped: 0, unexpected: 0 } }).errors.join("\n"), /no executable title/);
});

test("Node TAP evaluation rejects zero discovery and skips", () => {
  assert.deepEqual(evaluateNodeTap("# Subtest: one\n# Subtest: two\n# tests 2\n# pass 2\n# fail 0\n# skipped 0\n# todo 0\n"), { tests: 2, titles: ["one", "two"], errors: [] });
  assert.notEqual(evaluateNodeTap("# tests 0\n# pass 0\n# fail 0\n# skipped 0\n# todo 0\n").errors.length, 0);
  assert.notEqual(evaluateNodeTap("# tests 2\n# pass 1\n# fail 0\n# skipped 1\n# todo 0\n").errors.length, 0);
});

test("runtime oracle validation requires one independently reported executable title", () => {
  const oracles = [{ id: "WB-ONE-01", test: "WB-ONE-01 exact oracle" }];
  assert.deepEqual(verifyRuntimeOracleTitles(oracles, ["WB-ONE-01 exact oracle"]), []);
  assert.match(verifyRuntimeOracleTitles(oracles, []).join("\n"), /found 0/);
  assert.match(verifyRuntimeOracleTitles(oracles, ["WB-ONE-01 exact oracle", "WB-ONE-01 exact oracle"]).join("\n"), /found 2/);
  assert.deepEqual(verifyBehavioralComponentOracleTitles({ instrmcp: "WB-ONE-01" }, oracles, ["WB-ONE-01 exact oracle"]), []);
  assert.match(verifyBehavioralComponentOracleTitles({ instrmcp: "WB-ONE-01" }, oracles, []).join("\n"), /did not pass exactly once/);
  assert.match(verifyBehavioralComponentOracleTitles({ instrmcp: "WB-MISSING-01" }, oracles, []).join("\n"), /not uniquely registered/);
});

test("manual oracle evaluation requires every registered exact checked human verdict", () => {
  const oracles = [
    { id: "MANUAL-REAL-HARDWARE-01", test: "Test: real hardware" },
    { id: "WB-A11Y-VO-01", test: "WB-A11Y-VO-01 — packaged VoiceOver journey" },
  ];
  const pass = "## Test: real hardware\n\n- [x] Pass\n\n## WB-A11Y-VO-01 — packaged VoiceOver journey\n\n- [x] Pass\n";
  assert.deepEqual(evaluateManualOraclePlan(pass, oracles), {
    evidence: [
      { id: "MANUAL-REAL-HARDWARE-01", title: oracles[0].test, status: "passed" },
      { id: "WB-A11Y-VO-01", title: oracles[1].test, status: "passed" },
    ],
    errors: [],
  });
  assert.match(evaluateManualOraclePlan(pass.replace("## Test: real hardware\n\n- [x] Pass", "## Test: real hardware\n\n- [ ] Pass / Fail"), oracles).errors.join("\n"), /MANUAL-REAL-HARDWARE-01: mandatory human sign-off is not passed/);
  assert.match(evaluateManualOraclePlan(pass.replace("[x] Pass", "[ ] Skipped (requires human)"), oracles).errors.join("\n"), /not passed/);
  assert.match(evaluateManualOraclePlan(`${pass}${pass}`, oracles).errors.join("\n"), /exactly once/);
  assert.match(evaluateManualOraclePlan("", oracles).errors.join("\n"), /found 0/);
});

test("L4 fails before executing any suite when the packaged app is absent", () => {
  const environment = { ...process.env };
  delete environment.QDEVBOT_DESKTOP_APP_PATH;
  delete environment.QDEVBOT_DESKTOP_APP_EXECUTABLE;
  const result = spawnSync(process.execPath, [resolve(here, "run-release-gate.mjs"), "--level", "L4"], {
    cwd: repoRoot,
    env: environment,
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /QDEVBOT_DESKTOP_APP_PATH is required/);
  assert.doesNotMatch(result.stdout, /\[desktop-release\]/);
});

test("package evidence verifies identity and every declared hash cryptographically", (t) => {
  const fixture = packageFixture(t);
  const evidence = verifyPackageEvidence({
    appPath: fixture.appPath,
    manifestPath: fixture.manifestPath,
    repoRoot,
    runtimeVerifier: () => fixture.runtime,
  });
  assert.equal(evidence.executable, fixture.executable);
  assert.equal(evidence.appSha256, fixture.manifest.appSha256);
});

test("Windows package evidence accepts explicit unsigned policy and rejects stale installed state", (t) => {
  const unsigned = packageFixture(t, "win32");
  unsigned.manifest.authenticode = { schemaVersion: 1, status: "unsigned" };
  write(unsigned.manifestPath, JSON.stringify(unsigned.manifest));
  const unsignedStatePath = join(unsigned.root, "INSTALL-STATE.json");
  const unsignedState = JSON.parse(readFileSync(unsignedStatePath, "utf8"));
  unsignedState.packageManifestSha256 = sha256File(unsigned.manifestPath);
  unsignedState.authenticodeStatus = "unsigned";
  unsignedState.signerThumbprint = null;
  write(unsignedStatePath, JSON.stringify(unsignedState));
  const unsignedEvidence = verifyPackageEvidence({
    appPath: unsigned.appPath,
    manifestPath: unsigned.manifestPath,
    repoRoot,
    runtimeVerifier: () => unsigned.runtime,
    windowsSignatureVerifier: () => ({ status: "not-required", nativeInstalledState: true }),
  });
  assert.equal(unsignedEvidence.windowsInstallation.authenticodeStatus, "unsigned");
  assert.equal(unsignedEvidence.windowsInstallation.signerThumbprint, null);

  const stale = packageFixture(t, "win32");
  const statePath = join(stale.root, "INSTALL-STATE.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.packageManifestSha256 = "0".repeat(64);
  write(statePath, JSON.stringify(state));
  assert.throws(() => verifyPackageEvidence({
    appPath: stale.appPath,
    manifestPath: stale.manifestPath,
    repoRoot,
    runtimeVerifier: () => stale.runtime,
    windowsSignatureVerifier: () => fixtureWindowsSignatureEvidence(stale),
  }), /installation state/i);
});

test("Windows package evidence verifies the native layout and product identity", (t) => {
  const fixture = packageFixture(t, "win32");
  const evidence = verifyPackageEvidence({
    appPath: fixture.appPath,
    manifestPath: fixture.manifestPath,
    repoRoot,
    runtimeVerifier: () => fixture.runtime,
    windowsSignatureVerifier: () => fixtureWindowsSignatureEvidence(fixture),
  });
  assert.equal(evidence.platform, "win32");
  assert.equal(evidence.executable, fixture.executable);
  assert.equal(evidence.appSha256, fixture.manifest.appSha256);
  assert.equal(evidence.windowsInstallation.signerThumbprint, fixture.manifest.authenticode.certificate.thumbprint);
});

test("Windows package evidence rejects a stale signed sandbox-host attestation", (t) => {
  const fixture = packageFixture(t, "win32");
  const extension = join(fixture.appRoot, "extensions", "qdevbot-desktop");
  const sandboxHost = join(extension, "adapter", "desktop", "qdevbot-windows-sandbox-host.exe");
  const attestationPath = `${sandboxHost}.attestation.json`;
  const attestation = JSON.parse(readFileSync(attestationPath, "utf8"));
  attestation.executableSha256 = "0".repeat(64);
  write(attestationPath, JSON.stringify(attestation));
  fixture.manifest.adapterSha256 = sha256Tree(join(extension, "adapter"), { rejectSymlinks: true });
  fixture.manifest.extensionSha256 = sha256Tree(extension);
  fixture.manifest.appSha256 = sha256Tree(fixture.appPath);
  write(fixture.manifestPath, JSON.stringify(fixture.manifest));

  assert.throws(() => verifyPackageEvidence({
    appPath: fixture.appPath,
    manifestPath: fixture.manifestPath,
    repoRoot,
    runtimeVerifier: () => fixture.runtime,
    windowsSignatureVerifier: () => fixtureWindowsSignatureEvidence(fixture),
  }), /sandbox host attestation does not match the signed executable/i);
});

test("cold native URL readiness proves a clean disposable GUI user before open", (t) => {
  if (process.platform === "win32") {
    const fixture = packageFixture(t, "win32");
    const home = join(fixture.root, "qdevbot-release-fixture01");
    mkdirSync(home, { mode: 0o700 });
    const marker = join(home, ".qdevbot-disposable-session.json");
    const sid = "S-1-5-21-1000-1001-1002-1003";
    const username = "FIXTURE\\qdevbot-release-fixture01";
    write(marker, `${JSON.stringify({
      schemaVersion: 1,
      kind: "qdevbot-disposable-windows-gui-session",
      purpose: "qdevbot-native-cold-launch",
      username,
      sid,
      home,
      sessionId: 1,
      shellPid: 42,
      nonce: "a".repeat(64),
      bootIdentity: "fixture-boot-session",
      createdAt: new Date().toISOString(),
    })}\n`, 0o600);
    const observed = {
      platform: "win32",
      sid,
      username,
      profileHome: home,
      effectiveHome: home,
      roamingAppData: join(home, "AppData", "Roaming"),
      localAppData: join(home, "AppData", "Local"),
      sessionId: 1,
      shellPids: [42],
      bootIdentity: "fixture-boot-session",
      markerSecurity: {
        ownerSid: sid,
        protected: true,
        rules: [{ sid, type: "Allow", rights: "FullControl" }],
      },
      processes: [],
    };
    const evidence = verifyDisposableGuiSession({ attestationPath: marker, executable: fixture.executable, observed });
    assert.equal(evidence.currentUserSid, sid);
    assert.deepEqual(evidence.initialPackageProcessPids, []);
    assert.throws(() => verifyDisposableGuiSession({
      attestationPath: marker,
      executable: fixture.executable,
      observed: { ...observed, processes: [{ pid: 91, ppid: 1, sid, sessionId: 1, command: `"${fixture.executable}"`, executable: fixture.executable }] },
    }), /zero existing packaged-app processes/);
    assert.throws(() => verifyDisposableGuiSession({
      attestationPath: marker,
      executable: fixture.executable,
      observed: { ...observed, shellPids: [] },
    }), /interactive Explorer GUI session/);
    return;
  }
  const fixture = packageFixture(t);
  const username = "qdevbot-release-fixture01";
  // This branch never runs on Windows. Use the owner of the real fixture bytes
  // so the test reaches the disposable-session checks without forging a file
  // ownership boundary that the verifier correctly rejects.
  const fixtureUid = process.getuid();
  const home = join(fixture.root, username);
  mkdirSync(home, { mode: 0o700 });
  chmodSync(home, 0o700);
  const marker = join(home, ".qdevbot-disposable-session.json");
  write(marker, `${JSON.stringify({
    schemaVersion: 1,
    kind: "qdevbot-disposable-macos-gui-session",
    purpose: "qdevbot-native-cold-launch",
    username,
    uid: fixtureUid,
    home,
    nonce: "a".repeat(64),
    bootSessionUuid: "fixture-boot-session",
    createdAt: new Date().toISOString(),
  })}\n`, 0o600);
  const observed = {
    platform: "darwin",
    uid: fixtureUid,
    username,
    passwdHome: home,
    effectiveHome: home,
    consoleUser: username,
    bootSessionUuid: "fixture-boot-session",
    processes: [],
  };
  const evidence = verifyDisposableGuiSession({ attestationPath: marker, executable: fixture.executable, observed });
  assert.equal(evidence.home, home);
  assert.deepEqual(evidence.initialPackageProcessPids, []);
  assert.throws(() => verifyDisposableGuiSession({
    attestationPath: marker,
    executable: fixture.executable,
    observed: { ...observed, processes: [{ pid: 91, ppid: 1, uid: observed.uid, command: fixture.executable }] },
  }), /zero existing packaged-app processes/);
  assert.throws(() => verifyDisposableGuiSession({
    attestationPath: marker,
    executable: fixture.executable,
    observed: { ...observed, consoleUser: "somebody-else" },
  }), /active GUI console session/);
});

test("package evidence fails closed on a tampered module, app hash, or manifest alias", (t) => {
  const moduleTamper = packageFixture(t);
  write(join(moduleTamper.appRoot, "out", "main.js"), "tampered\n");
  assert.throws(() => verifyPackageEvidence({ appPath: moduleTamper.appPath, manifestPath: moduleTamper.manifestPath, repoRoot, runtimeVerifier: () => moduleTamper.runtime }), /main process bundle.*missing compiled behavior/i);

  const appTamper = packageFixture(t);
  write(join(appTamper.appRoot, "unexpected.js"), "tampered\n");
  assert.throws(() => verifyPackageEvidence({ appPath: appTamper.appPath, manifestPath: appTamper.manifestPath, repoRoot, runtimeVerifier: () => appTamper.runtime }), /appSha256/);

  const alias = packageFixture(t);
  alias.manifest.appDirectory = "Different.app";
  write(alias.manifestPath, JSON.stringify(alias.manifest));
  assert.throws(() => verifyPackageEvidence({ appPath: alias.appPath, manifestPath: alias.manifestPath, repoRoot, runtimeVerifier: () => alias.runtime }), /appDirectory/);

  const escape = packageFixture(t);
  escape.manifest.appDirectory = `../${escape.manifest.appDirectory}`;
  write(escape.manifestPath, JSON.stringify(escape.manifest));
  assert.throws(() => verifyPackageEvidence({ appPath: escape.appPath, manifestPath: escape.manifestPath, repoRoot, runtimeVerifier: () => escape.runtime }), /appDirectory/);

  const productMock = packageFixture(t);
  write(join(productMock.appRoot, "extensions", "qdevbot-desktop", "dist", "fixture-pass.js"), "export const pass = true;\n");
  assert.throws(() => verifyPackageEvidence({ appPath: productMock.appPath, manifestPath: productMock.manifestPath, repoRoot, runtimeVerifier: () => productMock.runtime }), /mock\/fixture artifact/);

  const buildInputTamper = packageFixture(t);
  buildInputTamper.manifest.policySha256 = "0".repeat(64);
  write(buildInputTamper.manifestPath, JSON.stringify(buildInputTamper.manifest));
  assert.throws(() => verifyPackageEvidence({ appPath: buildInputTamper.appPath, manifestPath: buildInputTamper.manifestPath, repoRoot, runtimeVerifier: () => buildInputTamper.runtime }), /policySha256/);

  const sourceCommitTamper = packageFixture(t);
  sourceCommitTamper.manifest.qdevbotCommit = "0".repeat(40);
  write(sourceCommitTamper.manifestPath, JSON.stringify(sourceCommitTamper.manifest));
  assert.throws(() => verifyPackageEvidence({ appPath: sourceCommitTamper.appPath, manifestPath: sourceCommitTamper.manifestPath, repoRoot, runtimeVerifier: () => sourceCommitTamper.runtime }), /QDevBot commit/);

  const oracleTamper = packageFixture(t);
  oracleTamper.manifest.releaseOraclePlanSha256 = "0".repeat(64);
  write(oracleTamper.manifestPath, JSON.stringify(oracleTamper.manifest));
  assert.throws(() => verifyPackageEvidence({ appPath: oracleTamper.appPath, manifestPath: oracleTamper.manifestPath, repoRoot, runtimeVerifier: () => oracleTamper.runtime }), /releaseOraclePlanSha256/);
});

test("process evidence requires the actual executable and named real components", (t) => {
  const fixture = packageFixture(t);
  const evidence = { schemaVersion: 1, expectedPackageExecutable: fixture.executable, observedPackageRootPids: [41], observedPackageOwnedPids: [41, 42, 43, 44], samples: [{ processes: [
    { pid: 41, command: fixture.executable, packageOwned: true, packageExecutableRoot: true },
    { pid: 42, command: `${fixture.appPath}/Contents/Frameworks/QDevBot Desktop Helper (Renderer)`, packageOwned: true, packageExecutableRoot: false },
    { pid: 43, command: `${fixture.appPath}/Contents/MacOS/QDevBot Desktop --mode desktop-supervisor`, packageOwned: true, packageExecutableRoot: false },
    { pid: 44, command: "/private/tmp/qdevbot-runtime/bin/python -I -S -c import runpy; runpy.run_module(\"jupyter\", run_name=\"__main__\") lab --no-browser", packageOwned: true, packageExecutableRoot: false },
  ] }] };
  assert.equal(verifyObservedProcessTree(evidence, { executable: fixture.executable }, ["codeoss-process-model", "adapter", "jupyterlab"]).observedPids, 4);
  const withoutJupyter = structuredClone(evidence);
  withoutJupyter.samples[0].processes = withoutJupyter.samples[0].processes.filter((row) => row.pid !== 44);
  assert.throws(() => verifyObservedProcessTree(withoutJupyter, { executable: fixture.executable }, ["jupyterlab"]), /jupyterlab/);
  const spoofedJupyter = structuredClone(evidence);
  spoofedJupyter.samples[0].processes.find((row) => row.pid === 44).packageOwned = false;
  assert.throws(() => verifyObservedProcessTree(spoofedJupyter, { executable: fixture.executable }, ["jupyterlab"]), /jupyterlab/);
  assert.throws(() => verifyObservedProcessTree(evidence, { executable: fixture.executable }, ["invented-component"]), /classification is unknown/);
  assert.throws(() => verifyObservedProcessTree(evidence, { executable: fixture.executable }, ["instrmcp"]), /classification is unknown/);
  assert.throws(() => verifyObservedProcessTree(evidence, { executable: fixture.executable }, ["qcodes"]), /classification is unknown/);
  assert.throws(() => verifyObservedProcessTree({ schemaVersion: 1, samples: [] }, { executable: fixture.executable }, []), /missing or empty/);
  assert.throws(() => verifyObservedProcessTree({
    schemaVersion: 1,
    expectedPackageExecutable: fixture.executable,
    observedPackageRootPids: [],
    observedPackageOwnedPids: [],
    samples: [{ processes: [] }],
  }, { executable: fixture.executable }, []), /application executable/);
});

test("Windows process evidence accepts Electron children and a quoted managed Python executable", (t) => {
  const fixture = packageFixture(t, "win32");
  const evidence = {
    schemaVersion: 1,
    expectedPackageExecutable: fixture.executable,
    observedPackageRootPids: [51],
    observedPackageOwnedPids: [51, 52, 53, 54],
    samples: [{ processes: [
      { pid: 51, command: `"${fixture.executable}"`, packageOwned: true, packageExecutableRoot: true },
      { pid: 52, command: `"${fixture.executable}" --type=renderer`, packageOwned: true, packageExecutableRoot: false },
      { pid: 53, command: `"${fixture.executable}" --mode desktop-supervisor`, packageOwned: true, packageExecutableRoot: false },
      { pid: 54, command: `"C:\\QDevBot\\runtime\\python.exe" -I -S -B -c "import hashlib\nimport runpy\nrunpy.run_module('jupyter', run_name='__main__')" lab --no-browser`, packageOwned: true, packageExecutableRoot: false },
    ] }],
  };
  const verified = verifyObservedProcessTree(
    evidence,
    { executable: fixture.executable, platform: "win32" },
    ["codeoss-process-model", "adapter", "jupyterlab"],
  );
  assert.deepEqual(verified.processComponents, ["codeoss-process-model", "adapter", "jupyterlab"]);
});

test("process observation retains OS-activated package roots outside the runner descendant tree", () => {
  const rows = [
    { pid: 11, ppid: 10, uid: null, executable: "node.exe", command: "playwright" },
    { pid: 21, ppid: 20, uid: null, executable: "QDevBot Desktop.exe", command: "QDevBot Desktop.exe" },
    { pid: 22, ppid: 21, uid: null, executable: "QDevBot Desktop.exe", command: "QDevBot Desktop.exe --type=renderer" },
    { pid: 31, ppid: 30, uid: null, executable: "other.exe", command: "other.exe" },
  ];
  const snapshot = observedProcessSnapshot(rows, {
    runnerDescendants: new Set([11]),
    packageLineage: new Set([21, 22]),
    packageOwnedPids: new Set([21, 22]),
    packageRootPids: new Set([21]),
    uid: undefined,
  });
  assert.deepEqual(snapshot.map((row) => row.pid), [11, 21, 22]);
  assert.deepEqual(snapshot.filter((row) => row.packageOwned).map((row) => row.pid), [21, 22]);
  assert.deepEqual(snapshot.filter((row) => row.packageExecutableRoot).map((row) => row.pid), [21]);
});
