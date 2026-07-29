#!/usr/bin/env node

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { evaluateNodeTap, evaluatePlaywrightReport, evaluateVitestReport, readJsonReport } from "./release-gate-lib.mjs";
import { LEVELS, readReleaseRegistry } from "./registry-lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const registryPath = resolve(repoRoot, "tests/desktop/release-test-registry.json");
const loaded = readReleaseRegistry(registryPath, repoRoot);
if (loaded.errors.length > 0) {
  for (const error of loaded.errors) process.stderr.write(`- ${error}\n`);
  process.exit(1);
}
const registry = loaded.registry;
const levelArgument = process.argv.indexOf("--level");
const requested = (levelArgument >= 0 ? process.argv[levelArgument + 1] : "release")?.toUpperCase();
const preflight = process.argv.includes("--preflight");
if (requested !== "RELEASE" && !LEVELS.includes(requested)) {
  process.stderr.write(`Invalid release level: ${String(requested)}\n`);
  process.exit(1);
}
const requestedIndex = requested === "RELEASE" ? LEVELS.length - 1 : LEVELS.indexOf(requested);
const suites = registry.suites.filter((suite) => LEVELS.indexOf(suite.level) <= requestedIndex);
const appPath = process.env.QDEVBOT_DESKTOP_APP_PATH ? resolve(process.env.QDEVBOT_DESKTOP_APP_PATH) : null;
const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}`;
const artifactDirectory = resolve(repoRoot, registry.artifactRoot, runId);
mkdirSync(artifactDirectory, { recursive: true });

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

function suiteReadiness(suite) {
  const errors = [];
  if (suite.packageRequired) {
    if (!appPath) errors.push("QDEVBOT_DESKTOP_APP_PATH is required");
    else if (!appPath.endsWith(".app") || !existsSync(appPath)) errors.push(`packaged .app does not exist: ${appPath}`);
  }
  if (suite.paid) {
    if (process.env[suite.optInEnvironment] !== "1") errors.push(`${suite.optInEnvironment}=1 is required for the paid suite`);
    for (const name of suite.requiredCredentials) if (!credentialValue(name)) errors.push(`${name} is required for the paid suite`);
  }
  return errors;
}

const readiness = suites.flatMap((suite) => suiteReadiness(suite).map((error) => `${suite.id}: ${error}`));
if (preflight) {
  const result = {
    schemaVersion: 1,
    mode: "preflight",
    requested,
    suites: suites.map((suite) => ({ id: suite.id, level: suite.level, ready: suiteReadiness(suite).length === 0 })),
    errors: readiness,
  };
  writeFileSync(resolve(artifactDirectory, "preflight.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (readiness.length > 0) process.exitCode = 1;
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

function environmentFor(suite, reportPath) {
  const environment = { ...process.env };
  for (const name of Object.keys(environment)) {
    if (/(?:API[_-]?KEY|BASE[_-]?URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL)/i.test(name) || injectionNames.has(name)) delete environment[name];
  }
  Object.assign(environment, suite.environment ?? {}, {
    QDEVBOT_RELEASE_SUITE: suite.id,
    QDEVBOT_NATIVE_TRACE_POLICY: suite.trace,
    QDEVBOT_RELEASE_ARTIFACT_DIRECTORY: artifactDirectory,
  });
  if (appPath) environment.QDEVBOT_DESKTOP_APP_PATH = appPath;
  if (reportPath) environment.QDEVBOT_NATIVE_REPORT_PATH = reportPath;
  if (suite.paid) {
    environment[suite.optInEnvironment] = "1";
    for (const name of suite.requiredCredentials) environment[name] = credentialValue(name);
  }
  return environment;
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

function spawnSuite(suite, command, args, reportPath) {
  const result = spawnSync(command, args, {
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
  };
}

function executeSuite(suite) {
  const reportPath = resolve(artifactDirectory, `${suite.id}-runner.json`);
  const logPath = resolve(artifactDirectory, `${suite.id}.log`);
  let tests = 0;
  const errors = [];
  const logs = [];
  const results = [];
  const run = (command, args) => {
    const result = spawnSuite(suite, command, args, reportPath);
    results.push({ command: [command, ...args], status: result.status, signal: result.signal, error: result.error });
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
    errors.push(...evaluation.errors);
  } else if (suite.runner === "vitest") {
    run("npx", ["vitest", "run", ...suite.files, "--reporter=json", `--outputFile=${reportPath}`]);
    const report = readJsonReport(reportPath, "Vitest report");
    if (report.error) errors.push(report.error);
    else {
      const evaluation = evaluateVitestReport(report.value);
      tests = evaluation.tests;
      errors.push(...evaluation.errors);
    }
  } else if (suite.runner === "playwright") {
    run("npx", ["playwright", "test", ...suite.files, "--config=tests/desktop-release/playwright.config.ts"]);
    const report = readJsonReport(reportPath, "Playwright report");
    if (report.error) errors.push(report.error);
    else {
      const evaluation = evaluatePlaywrightReport(report.value);
      tests = evaluation.tests;
      errors.push(...evaluation.errors);
    }
  }
  writeFileSync(logPath, `${logs.join("\n")}\n`, "utf8");
  const summary = { id: suite.id, level: suite.level, runner: suite.runner, tests, passed: errors.length === 0, errors: [...new Set(errors)], commands: results };
  writeFileSync(resolve(artifactDirectory, `${suite.id}.json`), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  return summary;
}

const results = [];
for (const suite of suites) {
  process.stdout.write(`[desktop-release] ${suite.level} ${suite.id}\n`);
  const result = executeSuite(suite);
  results.push(result);
  if (!result.passed) break;
}
const summary = {
  schemaVersion: 1,
  runId,
  requested,
  registry: { requirements: loaded.counts.requirements, suites: loaded.counts.suites, files: loaded.counts.files },
  results,
  passed: results.length === suites.length && results.every((result) => result.passed),
};
writeFileSync(resolve(artifactDirectory, "result.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
if (!summary.passed) process.exitCode = 1;
