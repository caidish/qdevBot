#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  evaluateManualOraclePlan,
  evaluateNodeTap,
  evaluatePlaywrightReport,
  evaluateVitestReport,
  readJsonReport,
  verifyBehavioralComponentOracleTitles,
  verifyRuntimeOracleTitles,
} from "./release-gate-lib.mjs";
import { verifyDisposableGuiSession } from "./disposable-session.mjs";
import { verifyObservedProcessTree, verifyPackageEvidence } from "./package-evidence.mjs";
import { CREDENTIAL_NAME, LEVELS, readReleaseRegistry } from "./registry-lib.mjs";
import { isolateSourceSuiteEnvironment } from "./suite-environment.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const registryPath = resolve(repoRoot, "tests/desktop/release-test-registry.json");
const loaded = readReleaseRegistry(registryPath, repoRoot);
if (loaded.errors.length > 0) {
  for (const error of loaded.errors) process.stderr.write(`- ${error}\n`);
  process.exit(1);
}
const registry = loaded.registry;
const hostPlatform = process.platform;
const levelArgument = process.argv.indexOf("--level");
const requested = (levelArgument >= 0 ? process.argv[levelArgument + 1] : "release")?.toUpperCase();
const preflight = process.argv.includes("--preflight");
if (requested !== "RELEASE" && !LEVELS.includes(requested)) {
  process.stderr.write(`Invalid release level: ${String(requested)}\n`);
  process.exit(1);
}
const requestedIndex = requested === "RELEASE" ? LEVELS.length - 1 : LEVELS.indexOf(requested);
const requestedSuites = registry.suites.filter((suite) => LEVELS.indexOf(suite.level) <= requestedIndex);
const nonApplicableSuites = requestedSuites.filter((suite) => suite.platforms && !suite.platforms.includes(hostPlatform));
const applicableSuites = requestedSuites.filter((suite) => !nonApplicableSuites.includes(suite));
const platformBlockedSuites = [];
const suites = applicableSuites;
const appPath = process.env.QDEVBOT_DESKTOP_APP_PATH ? resolve(process.env.QDEVBOT_DESKTOP_APP_PATH) : null;
const packageManifestPath = process.env.QDEVBOT_DESKTOP_PACKAGE_MANIFEST
  ? resolve(process.env.QDEVBOT_DESKTOP_PACKAGE_MANIFEST)
  : appPath
    ? hostPlatform === "win32"
      ? resolve(appPath, "..", `PACKAGE-windows-${process.arch}.json`)
      : resolve(appPath, "../..", `PACKAGE-macos-${process.arch}.json`)
    : null;
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
const artifactDirectory = resolve(repoRoot, registry.artifactRoot, runId);
mkdirSync(artifactDirectory, { recursive: true });
const manualEvidence = hostPlatform === "darwin" && requestedIndex >= LEVELS.indexOf("L6")
  ? evaluateManualOraclePlan(
    readFileSync(resolve(repoRoot, registry.manualPlan), "utf8"),
    registry.manualCases,
  )
  : null;

function loadDotEnvValue(name) {
  const path = resolve(repoRoot, ".env");
  if (!existsSync(path)) return undefined;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!match || match[1] !== name) continue;
    const raw = match[2];
    return ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) ? raw.slice(1, -1) : raw;
  }
  return undefined;
}

function credentialValue(name) {
  return process.env[name] ?? loadDotEnvValue(name);
}

let verifiedPackage = null;
let packageVerificationError = null;
let verifiedDisposableSession = null;
let disposableSessionVerificationError = null;
function packageEvidence() {
  if (verifiedPackage || packageVerificationError) return verifiedPackage;
  if (!appPath || !packageManifestPath || !existsSync(appPath) || !existsSync(packageManifestPath)) return null;
  try {
    verifiedPackage = verifyPackageEvidence({ appPath, manifestPath: packageManifestPath, repoRoot });
    writeFileSync(resolve(artifactDirectory, "package-evidence.json"), `${JSON.stringify(verifiedPackage, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    packageVerificationError = error instanceof Error ? error.message : String(error);
  }
  return verifiedPackage;
}

function disposableSessionEvidence(suite) {
  if (verifiedDisposableSession || disposableSessionVerificationError) return verifiedDisposableSession;
  const attestationPath = process.env[suite.disposableSessionAttestationEnvironment];
  if (!attestationPath) return null;
  const pkg = packageEvidence();
  if (!pkg) return null;
  try {
    verifiedDisposableSession = verifyDisposableGuiSession({ attestationPath, executable: pkg.executable });
    writeFileSync(resolve(artifactDirectory, "disposable-session-evidence.json"), `${JSON.stringify(verifiedDisposableSession, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (error) {
    disposableSessionVerificationError = error instanceof Error ? error.message : String(error);
  }
  return verifiedDisposableSession;
}

function suiteReadiness(suite) {
  const errors = [];
  if (suite.packageRequired) {
    if (!appPath) errors.push("QDEVBOT_DESKTOP_APP_PATH is required");
    else if (!existsSync(appPath)) errors.push(`packaged application does not exist: ${appPath}`);
    else if (hostPlatform === "darwin" && !appPath.endsWith(".app")) errors.push(`packaged .app path is invalid: ${appPath}`);
    else if (!new Set(["darwin", "win32"]).has(hostPlatform)) errors.push(`packaged release suites do not support host platform ${hostPlatform}`);
    if (!packageManifestPath || !existsSync(packageManifestPath)) errors.push("the package integrity manifest is required");
    if (errors.length === 0 && !packageEvidence()) errors.push(packageVerificationError ?? "package cryptographic evidence is unavailable");
  }
  if (suite.paid) {
    if (process.env[suite.optInEnvironment] !== "1") errors.push(`${suite.optInEnvironment}=1 is required for the paid suite`);
    for (const name of suite.requiredCredentials) if (!credentialValue(name)) errors.push(`${name} is required for the paid suite`);
  }
  if (suite.requiresDisposableGuiSession) {
    const name = suite.disposableSessionAttestationEnvironment;
    if (!process.env[name]) errors.push(`${name} is required for the exact cold native URL suite`);
    else if (errors.length === 0 && !disposableSessionEvidence(suite)) {
      errors.push(disposableSessionVerificationError ?? "disposable GUI-session evidence is unavailable");
    }
  }
  return errors;
}

const readiness = [
  ...suites.flatMap((suite) => suiteReadiness(suite).map((error) => `${suite.id}: ${error}`)),
];
if (preflight) {
  const result = {
    schemaVersion: 1,
    mode: "preflight",
    platform: hostPlatform,
    requested,
    nonApplicableSuites: nonApplicableSuites.map((suite) => suite.id),
    platformBlockedSuites: platformBlockedSuites.map((suite) => suite.id),
    suites: suites.map((suite) => ({ id: suite.id, level: suite.level, ready: suiteReadiness(suite).length === 0 })),
    manualEvidence,
    errors: [...readiness, ...(manualEvidence?.errors ?? [])],
  };
  writeFileSync(resolve(artifactDirectory, "preflight.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (result.errors.length > 0) process.exitCode = 1;
  process.exit();
}
if (readiness.length > 0) {
  for (const error of readiness) process.stderr.write(`- ${error}\n`);
  process.stderr.write(`Preconditions failed; no suite was executed. Evidence: ${artifactDirectory}\n`);
  process.exit(1);
}

const credentialNames = new Set(registry.suites.flatMap((suite) => suite.requiredCredentials ?? []));
const injectionNames = new Set([
  "NODE_OPTIONS", "NODE_PATH", "PYTHONPATH", "PYTHONHOME", "CONDA_PREFIX", "VIRTUAL_ENV",
  "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "ELECTRON_RUN_AS_NODE",
]);
const sourceSuiteStateRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-release-source-")));

function environmentFor(suite, reportPath) {
  const environment = { ...process.env, ...(suite.environment ?? {}) };
  for (const name of Object.keys(environment)) {
    if (CREDENTIAL_NAME.test(name) || injectionNames.has(name)) delete environment[name];
  }
  Object.assign(environment, {
    QDEVBOT_RELEASE_SUITE: suite.id,
    QDEVBOT_NATIVE_TRACE_POLICY: suite.trace,
    QDEVBOT_RELEASE_ARTIFACT_DIRECTORY: artifactDirectory,
  });
  if (appPath) environment.QDEVBOT_DESKTOP_APP_PATH = appPath;
  if (packageManifestPath) environment.QDEVBOT_DESKTOP_PACKAGE_MANIFEST = packageManifestPath;
  if (suite.packageRequired) environment.QDEVBOT_EXPECTED_PACKAGE_EXECUTABLE = packageEvidence().executable;
  if (reportPath) environment.QDEVBOT_NATIVE_REPORT_PATH = reportPath;
  if (suite.paid) {
    environment[suite.optInEnvironment] = "1";
    for (const name of suite.requiredCredentials) environment[name] = credentialValue(name);
  }
  return isolateSourceSuiteEnvironment({
    environment,
    suite,
    stateRoot: sourceSuiteStateRoot,
    platform: hostPlatform,
  });
}

function redact(value, suite) {
  let output = value ?? "";
  if (!suite.paid) return output;
  for (const name of credentialNames) {
    const secret = credentialValue(name);
    if (secret) output = output.split(secret).join(`[REDACTED:${name}]`);
  }
  return output;
}

function portablePackageCommand(command, args) {
  if (hostPlatform !== "win32" || (command !== "npm" && command !== "npx")) return { command, args };
  const npmCli = process.env.npm_execpath;
  if (!npmCli || !existsSync(npmCli)) {
    throw new Error(`Windows release suites require the invoking npm CLI to run ${command}.`);
  }
  return {
    command: process.execPath,
    args: command === "npm" ? [npmCli, ...args] : [npmCli, "exec", "--", ...args],
  };
}

function spawnSuite(suite, command, args, reportPath, processEvidencePath) {
  const observed = suite.packageRequired && suite.runner === "playwright";
  const portable = portablePackageCommand(command, args);
  const launchedCommand = observed ? process.execPath : portable.command;
  const launchedArgs = observed
    ? [resolve(here, "run-and-observe.mjs"), processEvidencePath, "--", portable.command, ...portable.args]
    : portable.args;
  const result = spawnSync(launchedCommand, launchedArgs, {
    cwd: repoRoot,
    env: environmentFor(suite, reportPath),
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  return {
    status: result.status,
    signal: result.signal,
    error: result.error?.message ?? null,
    output: redact(`${result.stdout ?? ""}${result.stderr ?? ""}`, suite),
    processEvidencePath: observed ? processEvidencePath : null,
  };
}

function executeSuite(suite) {
  const reportPath = resolve(artifactDirectory, `${suite.id}-runner.json`);
  const logPath = resolve(artifactDirectory, `${suite.id}.log`);
  let tests = 0;
  let titles = [];
  const errors = [];
  const logs = [];
  const results = [];
  let invocation = 0;
  const run = (command, args) => {
    const processEvidencePath = resolve(artifactDirectory, `${suite.id}-process-${invocation++}.json`);
    const result = spawnSuite(suite, command, args, reportPath, processEvidencePath);
    let processEvidence = null;
    if (result.processEvidencePath) {
      const evidence = readJsonReport(result.processEvidencePath, "runner-owned process tree");
      if (evidence.error) errors.push(evidence.error);
      else {
        try {
          processEvidence = verifyObservedProcessTree(evidence.value, packageEvidence(), suite.requiresRealComponents);
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error));
        }
      }
    }
    results.push({ command: [command, ...args], status: result.status, signal: result.signal, error: result.error, processEvidence });
    logs.push(`$ ${[command, ...args].join(" ")}\n${result.output}`);
    if (result.error) errors.push(result.error);
    if (result.status !== 0) errors.push(`${command} exited ${String(result.status)}${result.signal ? ` (${result.signal})` : ""}`);
    return result;
  };

  if (suite.runner === "commands") {
    for (const [command, ...args] of suite.commands) {
      const result = run(command, args);
      if (result.status !== 0 || result.error) break;
    }
  } else if (suite.runner === "node-test") {
    const result = run(process.execPath, ["--test", "--test-reporter=tap", ...suite.files]);
    const evaluation = evaluateNodeTap(result.output);
    tests = evaluation.tests;
    titles = evaluation.titles;
    errors.push(...evaluation.errors);
  } else if (suite.runner === "vitest") {
    run("npx", [
      "vitest",
      "run",
      ...suite.files,
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${reportPath}`,
    ]);
    const report = readJsonReport(reportPath, "Vitest report");
    if (report.error) errors.push(report.error);
    else {
      const evaluation = evaluateVitestReport(report.value);
      tests = evaluation.tests;
      titles = evaluation.titles;
      errors.push(...evaluation.errors);
    }
  } else if (suite.runner === "playwright") {
    run("npx", ["playwright", "test", ...suite.files, `--config=${suite.playwrightConfig ?? "tests/desktop-release/playwright.config.ts"}`]);
    const report = readJsonReport(reportPath, "Playwright report");
    if (report.error) errors.push(report.error);
    else {
      const evaluation = evaluatePlaywrightReport(report.value);
      tests = evaluation.tests;
      titles = evaluation.titles;
      errors.push(...evaluation.errors);
    }
  }
  if (suite.runner !== "commands") {
    const suiteOracles = registry.oracles.filter((oracle) => oracle.suite === suite.id);
    errors.push(...verifyRuntimeOracleTitles(suiteOracles, titles));
    errors.push(...verifyBehavioralComponentOracleTitles(suite.requiresBehavioralComponents, suiteOracles, titles));
  }
  writeFileSync(logPath, `${logs.join("\n")}\n`, "utf8");
  const summary = {
    id: suite.id,
    level: suite.level,
    runner: suite.runner,
    evidenceClass: suite.evidenceClass,
    finalProductEvidence: suite.finalProductEvidence,
    packageRequired: suite.packageRequired,
    allowedProductMocks: suite.allowedProductMocks,
    allowedExternalBoundaryFixtures: suite.allowedExternalBoundaryFixtures,
    requiresRealComponents: suite.requiresRealComponents,
    requiresBehavioralComponents: suite.requiresBehavioralComponents ?? {},
    tests,
    executableTestTitles: titles,
    passed: errors.length === 0,
    errors: [...new Set(errors)],
    commands: results,
  };
  writeFileSync(resolve(artifactDirectory, `${suite.id}.json`), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return summary;
}

const results = [];
let sourceStateCleanupError = null;
try {
  for (const suite of suites) {
    process.stdout.write(`[desktop-release] ${suite.level} ${suite.id}\n`);
    const result = executeSuite(suite);
    results.push(result);
    if (!result.passed) break;
  }
} finally {
  try {
    rmSync(sourceSuiteStateRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    sourceStateCleanupError = `isolated source-suite state cleanup failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}
const summary = {
  schemaVersion: 1,
  runId,
  platform: hostPlatform,
  requested,
  nonApplicableSuites: nonApplicableSuites.map((suite) => suite.id),
  platformBlockedSuites: platformBlockedSuites.map((suite) => suite.id),
  registry: { requirements: loaded.counts.requirements, suites: loaded.counts.suites, files: loaded.counts.files, oracles: loaded.counts.oracles },
  packageEvidence: verifiedPackage,
  disposableSessionEvidence: verifiedDisposableSession,
  manualEvidence,
  errors: [...(manualEvidence?.errors ?? []), ...(sourceStateCleanupError ? [sourceStateCleanupError] : [])],
  results,
  passed: results.length === suites.length && results.every((result) => result.passed)
    && (manualEvidence?.errors.length ?? 0) === 0 && sourceStateCleanupError === null,
};
writeFileSync(resolve(artifactDirectory, "result.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (!summary.passed) process.exitCode = 1;
