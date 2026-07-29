import { generateKeyPairSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { delimiter, dirname, isAbsolute, resolve } from "node:path";
import process from "node:process";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  bindPlaywrightTraceEvidence,
  bindNegativeObservation,
  bindCleanMacMatrixEvidence,
  createArtifactSchemaValidator,
  extractVitestResults,
  PROCESS_INJECTION_ENVIRONMENT_NAMES,
  sha256File,
  sha256Path,
  sourceSnapshot,
  validateAttestation,
  validateManualEvidence,
  validateManualRunMetadata,
  validateManualTemplate,
  validateNativeReport,
  validateNegativeObservation,
  validateRegistrySchema,
  verifySignedLiveProbeRecord,
} from "./release-gate-lib.mjs";
import { evaluateNegativeOracleProbe } from "./negative-oracle-probe.mjs";

const releaseDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(releaseDir, "../../..");
const registryPath = resolve(repoRoot, "tests/desktop/release-test-registry.json");
const manualPath = resolve(repoRoot, "manual_test.md");
const registry = JSON.parse(readFileSync(registryPath, "utf8"));
const manualText = readFileSync(manualPath, "utf8");
const auditText = readFileSync(resolve(repoRoot, registry.source.frontendGapAudit), "utf8");
const playwrightVersion = JSON.parse(readFileSync(resolve(repoRoot, "node_modules/playwright-core/package.json"), "utf8")).version;
const schemaOnly = process.argv.includes("--schema-only");
const preflightOnly = process.argv.includes("--preflight");
const levelIndex = process.argv.indexOf("--level");
const requestedLevel = levelIndex >= 0 ? process.argv[levelIndex + 1]?.toUpperCase() : "RELEASE";
const validLevels = new Set(["L0", "L1", "L2", "L3", "L4", "L5", "L6", "L7", "RELEASE"]);
const errors = [];
const statuses = [];
const artifactSchemas = createArtifactSchemaValidator(repoRoot);

function sanitizedEnvironment(additions = {}) {
  const environment = { ...process.env, ...additions };
  for (const name of PROCESS_INJECTION_ENVIRONMENT_NAMES) delete environment[name];
  return environment;
}

function status(scope, code, detail) {
  statuses.push({ scope, code, detail });
  if (code !== "PASS") errors.push(`${scope}: ${code}${detail ? ` ${detail}` : ""}`);
}

function readJson(path, scope, schemaKind = null) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (schemaKind) {
      const schemaErrors = artifactSchemas.validate(schemaKind, value);
      for (const error of schemaErrors) status(scope, "ARTIFACT_SCHEMA_INVALID", error);
      if (schemaErrors.length) return null;
    }
    return value;
  }
  catch (error) { status(scope, "INVALID_JSON", `${path}: ${error.message}`); return null; }
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writeValidatedJson(path, value, schemaKind, scope) {
  const schemaErrors = artifactSchemas.validate(schemaKind, value);
  for (const error of schemaErrors) status(scope, "ARTIFACT_SCHEMA_INVALID", error);
  if (schemaErrors.length) return false;
  writeJson(path, value);
  const roundTrip = readJson(path, scope, schemaKind);
  return roundTrip !== null;
}

function loadDotEnv() {
  const path = resolve(repoRoot, ".env");
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[match[1]] = value;
  }
}

function commandResult(scope, command, args, reportPath) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    env: sanitizedEnvironment(),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  writeFileSync(reportPath, `${result.stdout ?? ""}${result.stderr ?? ""}`, "utf8");
  if (result.error) status(scope, "RUNNER_ERROR", result.error.message);
  else if (result.status !== 0) status(scope, "RUNNER_FAILED", `exit=${result.status}`);
  else status(scope, "PASS", null);
  return result;
}

const schema = validateRegistrySchema({ registry, repoRoot, manualText, auditText });
for (const error of schema.errors) status("schema", "INVALID", error);
if (!validLevels.has(requestedLevel)) status("release", "INVALID_LEVEL", requestedLevel ?? "missing");

if (schemaOnly) {
  const summary = { mode: "schema-only", ...schema.counts, errors: errors.length };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  for (const error of errors) process.stderr.write(`- ${error}\n`);
  if (errors.length) process.exitCode = 1;
  process.exit();
}

loadDotEnv();
const now = new Date();
const runId = process.env.QDEVBOT_RELEASE_RUN_ID ?? `${now.toISOString().replace(/[:.]/g, "-")}-${randomBytes(4).toString("hex")}`;
if (!/^[A-Za-z0-9._-]+$/.test(runId)) {
  status("release", "INVALID_RUN_ID", runId);
  process.stdout.write(`${JSON.stringify({ mode: requestedLevel, runId, errors: errors.length }, null, 2)}\n`);
  for (const error of errors) process.stderr.write(`- ${error}\n`);
  process.exit(1);
}
const releaseRoot = resolve(repoRoot, registry.policy.releaseEvidenceRoot.replace("{runId}", runId));
if (existsSync(releaseRoot) && readdirSync(releaseRoot).length > 0 && process.env.QDEVBOT_RELEASE_RESUME !== "1") {
  status("release", "EVIDENCE_ROOT_EXISTS", releaseRoot);
  process.stdout.write(`${JSON.stringify({ mode: requestedLevel, runId, errors: errors.length, evidenceRoot: releaseRoot }, null, 2)}\n`);
  for (const error of errors) process.stderr.write(`- ${error}\n`);
  process.exit(1);
}
mkdirSync(releaseRoot, { recursive: true });

const git = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
const gitCommit = git.status === 0 ? git.stdout.trim() : "UNKNOWN";
if (gitCommit === "UNKNOWN") status("release", "GIT_IDENTITY_MISSING", null);
let initialSourceSnapshot;
try { initialSourceSnapshot = sourceSnapshot(repoRoot); }
catch (error) {
  initialSourceSnapshot = { sha256: "0".repeat(64), clean: false, files: 0 };
  status("release", "SOURCE_SNAPSHOT_FAILED", error.message);
}
if ((requestedLevel === "RELEASE" || preflightOnly) && !initialSourceSnapshot.clean) {
  status("release", "UNFROZEN_WORKTREE", "release evidence requires one clean committed source snapshot");
}
function assertSourceSnapshotStable(scope) {
  try {
    const current = sourceSnapshot(repoRoot);
    if (current.sha256 !== initialSourceSnapshot.sha256) {
      status(scope, "SOURCE_SNAPSHOT_DRIFT", `${initialSourceSnapshot.sha256} -> ${current.sha256}`);
      return false;
    }
    return true;
  } catch (error) {
    status(scope, "SOURCE_SNAPSHOT_FAILED", error.message);
    return false;
  }
}
const appPathValue = process.env.QDEVBOT_DESKTOP_APP_PATH;
const appPath = appPathValue ? resolve(appPathValue) : null;
const needsApp = requestedLevel === "RELEASE" || !["L0", "L1"].includes(requestedLevel);
if (needsApp && (!appPathValue || !isAbsolute(appPathValue) || !existsSync(appPath))) status("release", "MISSING_APP", "set QDEVBOT_DESKTOP_APP_PATH to the packaged .app or executable");
const appSha256 = appPath && existsSync(appPath) ? sha256Path(appPath) : null;
const registrySha256 = sha256File(registryPath);
const startedAtMs = Date.now();
const configuredComponentRoots = (process.env.QDEVBOT_RELEASE_COMPONENT_ROOTS ?? "").split(delimiter).filter(Boolean).map((item) => resolve(item));
const allowedRoots = [repoRoot, ...(appPath ? [appPath, dirname(appPath)] : []), ...configuredComponentRoots];
const context = {
  runId,
  releaseRoot,
  appPath,
  appSha256,
  gitCommit,
  registrySha256,
  registryVersion: registry.schemaVersion,
  sourceSnapshotSha256: initialSourceSnapshot.sha256,
  startedAtMs,
  finishedAtMs: startedAtMs,
  allowedRoots,
  artifactSchemas,
};
const monitorKeyPair = generateKeyPairSync("ed25519");
const monitorPrivateKey = monitorKeyPair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
const monitorPublicKey = monitorKeyPair.publicKey.export({ format: "pem", type: "spki" }).toString();
const manifest = {
  schemaVersion: 1,
  runId,
  requestedLevel,
  startedAt: new Date(startedAtMs).toISOString(),
  finishedAt: null,
  gitCommit,
  sourceSnapshotSha256: initialSourceSnapshot.sha256,
  worktreeClean: initialSourceSnapshot.clean,
  runnerSha256: sha256File(resolve(releaseDir, "run-release-gate.mjs")),
  validatorSha256: sha256File(resolve(releaseDir, "release-gate-lib.mjs")),
  probeMonitorSha256: sha256File(resolve(releaseDir, "live-probe-monitor.mjs")),
  negativeOracleProbeSha256: sha256File(resolve(releaseDir, "negative-oracle-probe.mjs")),
  cleanMacProviderPublicKeySha256: registry.policy.cleanMacOrchestrator.publicKeySha256,
  probeMonitorPublicKey: monitorPublicKey,
  appPath,
  appSha256,
  registryPath,
  registrySha256,
  registryVersion: registry.schemaVersion,
  sourceHashes: registry.source.hashes,
  model: "gpt-5.6-terra",
  thinkingEffort: "xhigh",
  statuses: [],
  outcome: "running",
};
if (existsSync(releaseRoot)) writeValidatedJson(resolve(releaseRoot, "run-manifest.json"), manifest, "runManifest", "manifest/start");

function levelsRequested(level) {
  return requestedLevel === "RELEASE" || requestedLevel === level;
}

function runL0() {
  if (!assertSourceSnapshotStable("L0/pre")) return;
  const directory = resolve(releaseRoot, "L0");
  mkdirSync(directory, { recursive: true });
  commandResult("L0/build", "npm", ["run", "build"], resolve(directory, "build.log"));
  commandResult("L0/desktop-typecheck", "npm", ["run", "desktop:typecheck"], resolve(directory, "desktop-typecheck.log"));
  commandResult("L0/desktop-prepare", "npm", ["run", "desktop:prepare"], resolve(directory, "desktop-prepare.log"));
  commandResult("L0/desktop-extension-build", "npm", ["run", "desktop:ext:build"], resolve(directory, "desktop-extension-build.log"));
  commandResult("L0/desktop-build", "npm", ["run", "desktop:build"], resolve(directory, "desktop-build.log"));
  commandResult("L0/cli-inventory", process.execPath, [resolve(repoRoot, "tests/desktop/verify-cli-parity-inventory.mjs")], resolve(directory, "cli-inventory.log"));
  assertSourceSnapshotStable("L0/post");
}

function runL1() {
  if (!assertSourceSnapshotStable("L1/pre")) return;
  const directory = resolve(releaseRoot, "L1");
  mkdirSync(directory, { recursive: true });
  const reportPath = resolve(directory, "vitest-report.json");
  const bin = resolve(repoRoot, "node_modules/.bin/vitest");
  if (!existsSync(bin)) { status("L1", "MISSING_DEPENDENCY", bin); return; }
  const testFiles = ["tests/desktop", "tests/desktop-ui"].flatMap((relativeDirectory) =>
    readdirSync(resolve(repoRoot, relativeDirectory), { recursive: true })
      .filter((relativePath) => /(?:^|\/)test-[^/]+\.tsx?$/.test(relativePath))
      .map((relativePath) => `${relativeDirectory}/${relativePath}`),
  ).sort();
  if (testFiles.length === 0) { status("L1", "MISSING_TEST", "no L1 test files discovered"); return; }
  const result = spawnSync(bin, ["run", ...testFiles, "--allowOnly=false", "--reporter=json", `--outputFile=${reportPath}`], {
    cwd: repoRoot,
    env: sanitizedEnvironment({ QDEVBOT_REAL_RUNTIME_TEST: "1" }),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  writeFileSync(resolve(directory, "runner-output.log"), `${result.stdout ?? ""}${result.stderr ?? ""}`, "utf8");
  if (result.error) { status("L1", "RUNNER_ERROR", result.error.message); return; }
  if (!existsSync(reportPath)) { status("L1", "MISSING_NATIVE_REPORT", `exit=${result.status}`); return; }
  const report = readJson(reportPath, "L1");
  if (!report) return;
  const native = extractVitestResults(report);
  const passed = native.filter((item) => item.status === "passed").length;
  if (result.status !== 0 || native.length === 0 || passed !== native.length) status("L1", "NATIVE_RESULT_FAILED", `exit=${result.status} discovered=${native.length} passed=${passed}`);
  else status("L1", "PASS", `discovered=${native.length}`);
  assertSourceSnapshotStable("L1/post");
}

const levelEntries = (level) => [...registry.uiRequirements, ...registry.crossCuttingGates].filter((entry) => entry.layer.startsWith(`${level}-`));
const automaticResults = new Map();

function executeEntry(entry) {
  const scope = `${entry.layer}/${entry.automaticTestId}`;
  if (!assertSourceSnapshotStable(`${scope}/pre`)) return;
  const testPath = resolve(repoRoot, entry.testFile);
  const gateDirectory = resolve(repoRoot, entry.evidencePath.replace("{runId}", runId));
  mkdirSync(gateDirectory, { recursive: true });
  if (!existsSync(testPath)) { status(scope, "MISSING_TEST", entry.testFile); return; }
  if (entry.currentStatus !== "PRESENT_REAL_WIRING") status(scope, "REGISTRY_NOT_READY", entry.currentStatus);
  const surfaceContract = registry.surfaceContracts.find((item) => item.requirementId === entry.requirementId);
  if (surfaceContract && !existsSync(resolve(repoRoot, surfaceContract.componentModule))) status(scope, "MISSING_COMPONENT_MODULE", surfaceContract.componentModule);
  const runner = registry.runners[entry.layer];
  const bin = runner === "vitest" ? resolve(repoRoot, "node_modules/.bin/vitest") : resolve(repoRoot, "node_modules/.bin/playwright");
  if (!existsSync(bin)) { status(scope, "MISSING_DEPENDENCY", bin); return; }
  if (runner === "playwright-native" && process.env.QDEVBOT_RELEASE_ISOLATED_MACHINE !== "1") {
    status(scope, "MISSING_NATIVE_ISOLATION", "set QDEVBOT_RELEASE_ISOLATED_MACHINE=1 only inside a disposable release account/VM");
    return;
  }
  if (entry.requirementId === "UI-043") {
    const matrixRoot = process.env.QDEVBOT_CLEAN_MAC_MATRIX_ROOT;
    if (!matrixRoot || !isAbsolute(matrixRoot) || !existsSync(matrixRoot) || !statSync(matrixRoot).isDirectory()) {
      status(scope, "MISSING_CLEAN_MAC_MATRIX_ORCHESTRATOR", "QDEVBOT_CLEAN_MAC_MATRIX_ROOT must contain the four native VM result bundles; a local four-title run is not evidence");
      return;
    }
  }
  if (!appSha256) { status(scope, "MISSING_APP_IDENTITY", null); return; }
  if (entry.layer.startsWith("L7-")) {
    const paidMissing = [];
    if (process.env.QDEVBOT_PAID_E2E !== "1") paidMissing.push("QDEVBOT_PAID_E2E=1");
    if (!process.env.OPENAI_BASE_URL) paidMissing.push("OPENAI_BASE_URL");
    if (!process.env.OPENAI_API_KEY) paidMissing.push("OPENAI_API_KEY");
    if (paidMissing.length) { status(scope, "MISSING_PAID_CONFIGURATION", paidMissing.join(",")); return; }
  }
  if (preflightOnly) {
    if (!statuses.some((item) => item.scope === scope && item.code !== "PASS")) status(scope, "PASS", "preflight-ready");
    return;
  }
  const challenge = randomBytes(32).toString("hex");
  const attestationObservationPath = resolve(gateDirectory, "observed-attestation.json");
  const negativeObservationPath = resolve(gateDirectory, "observed-negative-oracle.json");
  const reportPath = resolve(gateDirectory, "native-report.json");
  const liveProbeAckPath = resolve(gateDirectory, `.live-probe-ack-${randomBytes(12).toString("hex")}.json`);
  const liveProbeRecordPath = resolve(gateDirectory, `.live-probe-record-${randomBytes(12).toString("hex")}.json`);
  const liveProbeMonitorPath = resolve(releaseDir, "live-probe-monitor.mjs");
  const expectedNegativeOracleEndpointPath = resolve(gateDirectory, "runtime-negative-oracle.sock");
  const expectedNegativeOracleLedgerPath = resolve(gateDirectory, "runtime-negative-oracle-ledger.json");
  const expectedNegativeOracleComponent = registry.policy.negativeOracleComponentByRequirement?.[entry.requirementId]
    ?? registry.policy.negativeOracleComponentByLayer[entry.layer];
  const env = sanitizedEnvironment({
    QDEVBOT_RELEASE_RUN_ID: runId,
    QDEVBOT_RELEASE_GATE_ID: entry.automaticTestId,
    QDEVBOT_RELEASE_CHALLENGE: challenge,
    QDEVBOT_RELEASE_REGISTRY_SHA256: registrySha256,
    QDEVBOT_RELEASE_APP_SHA256: appSha256,
    QDEVBOT_RELEASE_ATTESTATION_PATH: attestationObservationPath,
    QDEVBOT_RELEASE_NEGATIVE_PATH: negativeObservationPath,
    QDEVBOT_RELEASE_NEGATIVE_ORACLE: entry.negativeOracle,
    QDEVBOT_RELEASE_GATE_DIRECTORY: gateDirectory,
    QDEVBOT_DESKTOP_APP_PATH: appPath,
    QDEVBOT_TEST_MODEL: "gpt-5.6-terra",
    QDEVBOT_TEST_THINKING_EFFORT: "xhigh",
    QDEVBOT_NATIVE_REPORT_PATH: reportPath,
    QDEVBOT_RELEASE_LIVE_PROBE_ACK_PATH: liveProbeAckPath,
    QDEVBOT_RELEASE_RUNNER_PID: String(process.pid),
    QDEVBOT_RELEASE_NEGATIVE_ORACLE_ENDPOINT: expectedNegativeOracleEndpointPath,
    QDEVBOT_RELEASE_NEGATIVE_ORACLE_LEDGER: expectedNegativeOracleLedgerPath,
    QDEVBOT_RELEASE_NEGATIVE_ORACLE_COMPONENT: expectedNegativeOracleComponent,
  });
  const args = runner === "vitest"
    ? ["run", entry.testFile, "--config=tests/desktop-release/vitest.config.ts", "--allowOnly=false", "--reporter=json", `--outputFile=${reportPath}`]
    : ["test", entry.testFile, "--config=tests/desktop-release/playwright.config.ts"];
  const runStartedAt = Date.now();
  const monitor = spawn(process.execPath, [liveProbeMonitorPath, attestationObservationPath, liveProbeRecordPath, liveProbeAckPath], {
    cwd: repoRoot,
    env,
    stdio: ["pipe", "ignore", "ignore"],
  });
  monitor.stdin.end(monitorPrivateKey);
  const result = spawnSync(bin, args, { cwd: repoRoot, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  context.finishedAtMs = Date.now();
  if (!existsSync(liveProbeRecordPath)) monitor.kill("SIGTERM");
  writeFileSync(resolve(gateDirectory, "runner-output.log"), `${result.stdout ?? ""}${result.stderr ?? ""}`, "utf8");
  if (result.error) { status(scope, "RUNNER_ERROR", result.error.message); return; }
  if (!existsSync(reportPath)) { status(scope, "MISSING_NATIVE_REPORT", `exit=${result.status}`); return; }
  const report = readJson(reportPath, scope);
  if (!report) return;
  const native = validateNativeReport({ entry, report, runner, repoRoot, exitCode: result.status });
  for (const error of native.errors) status(scope, "NATIVE_REPORT_INVALID", error);
  if (!existsSync(attestationObservationPath)) status(scope, "MISSING_ATTESTATION", null);
  if (!existsSync(negativeObservationPath)) status(scope, "MISSING_NEGATIVE_EVIDENCE", null);
  const rawAttestation = existsSync(attestationObservationPath) ? readJson(attestationObservationPath, scope) : null;
  const liveProbeRecord = existsSync(liveProbeRecordPath) ? readJson(liveProbeRecordPath, scope) : null;
  if (!liveProbeRecord) status(scope, "MISSING_LIVE_PROBE", "runner-owned monitor did not probe components before native teardown");
  let attestation = rawAttestation;
  if (attestation && runner === "playwright-native") {
    attestation = bindPlaywrightTraceEvidence(attestation, native.matched);
  }
  if (attestation && entry.requirementId === "UI-043") {
    const matrixBinding = bindCleanMacMatrixEvidence(attestation, registry, resolve(process.env.QDEVBOT_CLEAN_MAC_MATRIX_ROOT), {
      challenge,
      gateDirectory,
      repoRoot,
      appSha256,
      sourceSnapshotSha256: initialSourceSnapshot.sha256,
    });
    attestation = matrixBinding.attestation;
    for (const error of matrixBinding.errors) status(scope, "CLEAN_MAC_MATRIX_INVALID", error);
  }
  if (attestation) {
    const schemaErrors = artifactSchemas.validate("attestation", attestation);
    for (const error of schemaErrors) status(scope, "ARTIFACT_SCHEMA_INVALID", error);
    if (schemaErrors.length) attestation = null;
  }
  const rawNegative = existsSync(negativeObservationPath) ? readJson(negativeObservationPath, scope) : null;
  const expectedComponentPaths = entry.layer.startsWith("L2-") || entry.layer.startsWith("L3-")
    ? {
        cli: resolve(repoRoot, "dist/cli.js"),
        "desktop-adapter": resolve(repoRoot, "dist/desktop/adapter.js"),
        "desktop-host": resolve(repoRoot, "desktop/extension/dist/activation.js"),
      }
    : {};
  const trustedComponentRoots = [
    ...(appPath ? [statSync(appPath).isDirectory() ? appPath : dirname(appPath)] : []),
    ...configuredComponentRoots,
  ];
  const gateContext = {
    ...context,
    challenge,
    gateDirectory,
    startedAtMs: runStartedAt,
    finishedAtMs: context.finishedAtMs,
    componentProbes: liveProbeRecord?.probes ?? [],
    liveProbeRecord,
    componentPathPolicyGenerated: true,
    expectedComponentPaths,
    trustedComponentRoots,
    playwrightVersion,
    releaseRunnerProcessId: process.pid,
    expectedNegativeOracleEndpointPath,
    expectedNegativeOracleLedgerPath,
    expectedNegativeOracleComponent,
  };
  if (liveProbeRecord) {
    const expectedMonitorSha256 = sha256File(liveProbeMonitorPath);
    const signatureMatches = verifySignedLiveProbeRecord(liveProbeRecord, monitorPublicKey);
    const identityMatches = liveProbeRecord.schemaVersion === 1
      && liveProbeRecord.producer === "qdevbot-release-live-probe-monitor"
      && liveProbeRecord.runId === runId
      && liveProbeRecord.gateId === entry.automaticTestId
      && liveProbeRecord.challenge === challenge
      && liveProbeRecord.appSha256 === appSha256
      && liveProbeRecord.registrySha256 === registrySha256
      && liveProbeRecord.attestationSha256 === sha256File(attestationObservationPath)
      && liveProbeRecord.monitorSha256 === expectedMonitorSha256
      && liveProbeRecord.releaseRunnerProcessId === process.pid
      && Array.isArray(liveProbeRecord.probes)
      && liveProbeRecord.negativeOracleResponse
      && signatureMatches;
    const probeTime = Date.parse(liveProbeRecord.recordedAt);
    if (!identityMatches || !Number.isFinite(probeTime) || probeTime < runStartedAt || probeTime > context.finishedAtMs + 5000) status(scope, "LIVE_PROBE_INVALID", "monitor identity, source, attestation hash, time or probe list mismatch");
  }
  const negativeProbe = rawNegative && attestation
    ? evaluateNegativeOracleProbe({ rawObservation: rawNegative, entry, registry, context: gateContext, attestation })
    : { errors: ["negative probe input unavailable"], observedValue: null };
  for (const error of negativeProbe.errors) status(scope, "NEGATIVE_PROBE_INVALID", error);
  let negative = rawNegative ? bindNegativeObservation(rawNegative, entry, registry, negativeProbe) : null;
  if (negative) {
    const schemaErrors = artifactSchemas.validate("negativeObservation", negative);
    for (const error of schemaErrors) status(scope, "ARTIFACT_SCHEMA_INVALID", error);
    if (schemaErrors.length) negative = null;
  }
  const attestationValidation = attestation ? validateAttestation({ attestation, context: gateContext, entry, registry, surfaceContract, nativeMatched: native.matched }) : { errors: [], correlations: null };
  for (const error of attestationValidation.errors) status(scope, "ATTESTATION_INVALID", error);
  const negativeErrors = negative ? validateNegativeObservation({ observation: negative, context: gateContext, entry, registry, correlations: attestationValidation.correlations, expectedCaseIds: native.expectedCaseIds, nativeMatched: native.matched }) : [];
  for (const error of negativeErrors) status(scope, "NEGATIVE_EVIDENCE_INVALID", error);
  const gateErrors = statuses.filter((item) => item.scope === scope && item.code !== "PASS");
  const outcome = gateErrors.length === 0 ? "passed" : "failed";
  const resultRecord = {
    schemaVersion: 1,
    runId,
    requirementId: entry.requirementId,
    testId: entry.automaticTestId,
    layer: entry.layer,
    runner,
    startedAt: new Date(runStartedAt).toISOString(),
    finishedAt: new Date(context.finishedAtMs).toISOString(),
    sourceSnapshotSha256: initialSourceSnapshot.sha256,
    appSha256,
    registrySha256,
    nativeReportPath: reportPath,
    nativeReportSha256: sha256File(reportPath),
    expected: native.expectedCaseIds.length,
    discovered: native.matched.length,
    passed: native.matched.filter((item) => item.status === "passed").length,
    failed: native.matched.filter((item) => item.status !== "passed").length,
    skipped: native.nativeResults.filter((item) => ["skipped", "pending", "todo", "disabled", "interrupted"].includes(item.status)).length,
    status: outcome,
    correlations: attestationValidation.correlations,
  };
  const resultWritten = writeValidatedJson(resolve(gateDirectory, "result.json"), resultRecord, "runnerResult", scope);
  if (attestation && attestationValidation.errors.length === 0) writeJson(resolve(gateDirectory, "attestation.json"), attestation);
  if (negative && negativeErrors.length === 0) writeJson(resolve(gateDirectory, "negative-oracle.json"), negative);
  if (outcome === "passed" && resultWritten && assertSourceSnapshotStable(`${scope}/post`)) {
    status(scope, "PASS", `cases=${native.expectedCaseIds.length}`);
    automaticResults.set(entry.automaticTestId, resultRecord);
  }
}

if (!preflightOnly && levelsRequested("L0")) runL0();
if (!preflightOnly && levelsRequested("L1")) runL1();
for (const level of ["L2", "L3", "L4", "L5", "L6", "L7"]) {
  if (!levelsRequested(level)) continue;
  for (const entry of levelEntries(level)) executeEntry(entry);
}

if (requestedLevel === "RELEASE") {
  for (const error of validateManualTemplate({ registry, manualText, requireComplete: true })) status("manual", "INCOMPLETE", error);
  for (const error of validateManualRunMetadata({ manualText, context })) status("manual", "METADATA_INVALID", error);
  for (const error of validateManualEvidence({ manualText, registry, context, automaticResults })) status("manual", "EVIDENCE_INVALID", error);
}

context.finishedAtMs = Date.now();
assertSourceSnapshotStable("release/final");
manifest.finishedAt = new Date(context.finishedAtMs).toISOString();
manifest.statuses = statuses;
manifest.outcome = errors.length === 0 ? "passed" : "failed";
if (existsSync(releaseRoot)) writeValidatedJson(resolve(releaseRoot, "run-manifest.json"), manifest, "runManifest", "manifest/final");
const summary = {
  mode: requestedLevel === "RELEASE" ? "release-gate" : requestedLevel,
  runId,
  uiRequirements: registry.uiRequirements.length,
  crossCuttingGates: registry.crossCuttingGates.length,
  statuses: statuses.length,
  passedStatuses: statuses.filter((item) => item.code === "PASS").length,
  errors: errors.length,
  evidenceRoot: releaseRoot,
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
for (const error of errors) process.stderr.write(`- ${error}\n`);
if (errors.length) process.exitCode = 1;
