import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signRecord } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  bindPlaywrightTraceEvidence,
  bindNegativeObservation,
  bindCleanMacMatrixEvidence,
  canonicalJson,
  createArtifactSchemaValidator,
  expectedCaseIds,
  probeRuntimeComponents,
  sha256Path,
  sha256Text,
  sourceSnapshot,
  validateAttestation,
  validateManualTemplate,
  validateNativeReport,
  validateNegativeObservation,
  validateRegisteredReleaseTestFiles,
  verifySignedLiveProbeRecord,
} from "./release-gate-lib.mjs";
import { evaluateNegativeOracleProbe } from "./negative-oracle-probe.mjs";

const repoRoot = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
const registry = JSON.parse(readFileSync(resolve(repoRoot, "tests/desktop/release-test-registry.json"), "utf8"));
const manual = readFileSync(resolve(repoRoot, "manual_test.md"), "utf8");
const vitest = resolve(repoRoot, "node_modules/.bin/vitest");

function withTemp(callback) {
  const directory = mkdtempSync(resolve(repoRoot, "tests/desktop/release/.qdevbot-release-verifier-"));
  try { return callback(directory); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

function runVitest(directory, source, extraArgs = []) {
  const testPath = resolve(directory, "fixture.test.ts");
  const reportPath = resolve(directory, "report.json");
  writeFileSync(testPath, source, "utf8");
  const result = spawnSync(vitest, ["run", testPath, "--config=tests/desktop/release/verifier-fixture.vitest.config.mjs", ...extraArgs, "--reporter=json", `--outputFile=${reportPath}`], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  let report = null;
  try { report = JSON.parse(readFileSync(reportPath, "utf8")); } catch {}
  return { exitCode: result.status, report, stdout: result.stdout, stderr: result.stderr };
}

function suiteFor(entry, cases, options = {}) {
  return [
    'import { expect, test } from "vitest";',
    ...cases.map((caseId, index) => {
      const registration = options.skip === caseId ? "test.skipIf(true)" : "test";
      const expectation = options.fail === caseId ? "expect(1).toBe(2)" : "expect(true).toBe(true)";
      return `${registration}("[${entry.automaticTestId}] [${caseId}] fixture ${index}", () => { ${expectation}; });`;
    }),
  ].join("\n");
}

test("manual template state is valid", () => {
  assert.deepEqual(validateManualTemplate({ registry, manualText: manual, requireComplete: false }), []);
});

test("partially completed manual plan cannot pass release validation", () => {
  const partial = manual.replace("- [ ] UI-001.a", "- [x] UI-001.a");
  const errors = validateManualTemplate({ registry, manualText: partial, requireComplete: true });
  assert.ok(errors.some((error) => error.includes("UI-001.b incomplete")));
});

test("fully completed manual checkboxes are accepted", () => {
  const complete = manual
    .replace(/^- \[ \]/gm, "- [x]")
    .replace(/^- \*\*Actual result:\*\*\s*$/gm, "- **Actual result:** Passed against packaged app")
    .replace(/^- \*\*Tester \/ UTC:\*\*\s*$/gm, "- **Tester / UTC:** verifier-self-test / 2026-07-29T01:00:00Z");
  assert.deepEqual(validateManualTemplate({ registry, manualText: complete, requireComplete: true }), []);
});

test("comment-only Vitest file cannot satisfy discovery", () => withTemp((directory) => {
  const run = runVitest(directory, "// [AUTO-FIXTURE] [CASE.a] test('not executable')\n");
  assert.notEqual(run.exitCode, 0);
  assert.equal(run.report?.numTotalTests ?? 0, 0);
}));

test("base Vitest discovery excludes the desktop-release Playwright/config/support partition", () => {
  const listed = spawnSync(vitest, ["list", "tests/desktop-release", "--passWithNoTests"], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
  const output = `${listed.stdout}\n${listed.stderr}`;
  assert.ok(!output.includes("tests/desktop-release/"), "Vitest crossed the unit/release partition");
  assert.ok(!output.includes("playwright.config.ts"));
  assert.ok(!output.includes("support/native-app.ts"));
  assert.ok(!output.includes("support/release-evidence.ts"));
});

test("an unregistered release spec fails the closed test-file inventory", () => {
  const orphan = "tests/desktop-release/ui/orphan-release-check.spec.ts";
  const errors = validateRegisteredReleaseTestFiles({ registry, repoRoot, discoveredFiles: [orphan] });
  assert.ok(errors.includes(`unregistered release spec ${orphan}`));
});

test("a registered release spec that does not exist fails the closed test-file inventory", () => withTemp((directory) => {
  const testFile = "tests/desktop-release/ui/missing.spec.ts";
  const fixtureRegistry = {
    policy: { allowUnregisteredTests: false },
    uiRequirements: [{ testFile }],
    crossCuttingGates: [],
  };
  assert.deepEqual(
    validateRegisteredReleaseTestFiles({ registry: fixtureRegistry, repoRoot: directory, discoveredFiles: [] }),
    [`registered testFile missing ${testFile}`],
  );
}));

test("source snapshot fingerprint detects an uncommitted or concurrent rewrite", () => withTemp((directory) => {
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: directory }).status, 0);
  writeFileSync(resolve(directory, "source.txt"), "frozen\n", "utf8");
  assert.equal(spawnSync("git", ["add", "source.txt"], { cwd: directory }).status, 0);
  assert.equal(spawnSync("git", ["-c", "user.name=Verifier", "-c", "user.email=verifier@example.invalid", "commit", "-qm", "freeze"], { cwd: directory }).status, 0);
  const frozen = sourceSnapshot(directory);
  assert.equal(frozen.clean, true);
  writeFileSync(resolve(directory, "source.txt"), "drifted\n", "utf8");
  const drifted = sourceSnapshot(directory);
  assert.equal(drifted.clean, false);
  assert.notEqual(drifted.sha256, frozen.sha256);
}));

test("a live-probe record cannot be rewritten after acknowledgement", () => {
  const keys = generateKeyPairSync("ed25519");
  const unsigned = { producer: "qdevbot-release-live-probe-monitor", challenge: "runner-secret", probes: [{ type: "cli", alive: true }] };
  const record = { ...unsigned, signature: signRecord(null, Buffer.from(canonicalJson(unsigned), "utf8"), keys.privateKey).toString("base64") };
  assert.equal(verifySignedLiveProbeRecord(record, keys.publicKey), true);
  assert.equal(verifySignedLiveProbeRecord({ ...record, probes: [{ type: "cli", alive: false }] }, keys.publicKey), false);
});

test("an actual all-green Vitest report satisfies exact native cases", () => withTemp((directory) => {
  const entry = { requirementId: "UI-FIXTURE", automaticTestId: "AUTO-FIXTURE", atomicAssertions: ["FIXTURE.a positive"] };
  const cases = expectedCaseIds(entry, repoRoot);
  const run = runVitest(directory, suiteFor(entry, cases));
  assert.equal(run.exitCode, 0, run.stderr);
  const result = validateNativeReport({ entry, report: run.report, runner: "vitest", repoRoot, exitCode: run.exitCode });
  assert.deepEqual(result.errors, []);
  assert.equal(result.matched.length, cases.length);
}));

test("one native result cannot impersonate multiple registered cases", () => {
  const entry = {
    requirementId: "UI-COLLAPSE",
    automaticTestId: "AUTO-COLLAPSE",
    atomicAssertions: ["COLLAPSE.a first", "COLLAPSE.b second", "COLLAPSE.c third"],
  };
  const report = {
    testResults: [{
      name: "/fixture/collapse.test.ts",
      assertionResults: [{
        fullName: "[AUTO-COLLAPSE] [COLLAPSE.a] [COLLAPSE.b] [COLLAPSE.c] [NEG-UI-COLLAPSE] one assertion",
        status: "passed",
      }],
    }],
  };
  const result = validateNativeReport({ entry, report, runner: "vitest", repoRoot, exitCode: 0 });
  assert.ok(result.errors.some((error) => error.includes("native result count 1/4")));
  assert.ok(result.errors.some((error) => error.includes("exactly one [automatic] [case] tag pair")));
  assert.equal(result.matched.length, 0);
});

test("conditional or explicit skip in native report fails closed", () => withTemp((directory) => {
  const entry = { requirementId: "UI-SKIP", automaticTestId: "AUTO-SKIP", atomicAssertions: ["SKIP.a positive"] };
  const cases = expectedCaseIds(entry, repoRoot);
  const run = runVitest(directory, suiteFor(entry, cases, { skip: cases[0] }));
  const result = validateNativeReport({ entry, report: run.report, runner: "vitest", repoRoot, exitCode: run.exitCode });
  assert.ok(result.errors.some((error) => error.includes("status pending") || error.includes("status skipped")));
}));

test("focused Vitest registration is rejected by the native runner", () => withTemp((directory) => {
  const source = 'import { expect, test } from "vitest";\ntest.only("[AUTO-ONLY] [ONLY.a] focused", () => expect(true).toBe(true));\n';
  const run = runVitest(directory, source, ["--allowOnly=false"]);
  assert.notEqual(run.exitCode, 0);
  assert.equal(run.report?.success, false);
}));

test("a failing native assertion fails closed", () => withTemp((directory) => {
  const entry = { requirementId: "UI-FAIL", automaticTestId: "AUTO-FAIL", atomicAssertions: ["FAIL.a positive"] };
  const cases = expectedCaseIds(entry, repoRoot);
  const run = runVitest(directory, suiteFor(entry, cases, { fail: cases[0] }));
  const result = validateNativeReport({ entry, report: run.report, runner: "vitest", repoRoot, exitCode: run.exitCode });
  assert.ok(result.errors.some((error) => error.includes("runner exited") || error.includes("status failed")));
}));

test("missing one registered clean-Mac VM case fails exact case accounting", () => withTemp((directory) => {
  const entry = registry.uiRequirements.find((item) => item.requirementId === "UI-043");
  const cases = expectedCaseIds(entry, repoRoot);
  const missingCase = "UI-043.d";
  const run = runVitest(directory, suiteFor(entry, cases.filter((caseId) => caseId !== missingCase)));
  const result = validateNativeReport({ entry, report: run.report, runner: "vitest", repoRoot, exitCode: run.exitCode });
  assert.ok(result.errors.some((error) => error.includes(`${missingCase} discovered 0`)));
}));

test("four local case titles cannot replace per-VM clean-mac provenance", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const entry = { ...fixture.entry, requirementId: "UI-043", layer: "L6-clean-mac" };
  const result = validateAttestation({ attestation: fixture.attestation, context: fixture.context, entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.includes("clean-mac evidence must contain all four VM cases"));
}));

test("clean-mac aggregation requires the pinned provider signature and signed provenance hash", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const keys = generateKeyPairSync("ed25519");
  const publicKeyPath = resolve(directory, "provider-public.pem");
  writeFileSync(publicKeyPath, keys.publicKey.export({ format: "pem", type: "spki" }));
  const expected = registry.cleanMacMatrix[0];
  const matrixRoot = resolve(directory, "matrix");
  const vmDirectory = resolve(matrixRoot, expected.imageId);
  mkdirSync(vmDirectory, { recursive: true });
  const provenancePath = resolve(vmDirectory, "runtime-provenance.json");
  const provenance = {
    schemaVersion: 1,
    producer: "qdevbot-clean-mac-runtime-provenance",
    caseId: expected.caseId,
    imageId: expected.imageId,
    appSha256: fixture.context.appSha256,
    pathsUnderAppOrManagedRuntime: true,
    networkDisabledBeforeTutorial: true,
    noDeveloperState: true,
  };
  writeFileSync(provenancePath, `${JSON.stringify(provenance)}\n`);
  const unsignedResult = {
    schemaVersion: 1,
    producer: "qdevbot-clean-mac-vm-runner",
    providerId: "fixture-provider",
    providerRunId: "fixture-provider-run",
    caseId: expected.caseId,
    imageId: expected.imageId,
    macOS: expected.macOS,
    arch: expected.arch,
    appSha256: fixture.context.appSha256,
    sourceSnapshotSha256: "d".repeat(64),
    challenge: fixture.context.challenge,
    quarantinePresent: true,
    gatekeeperAssessment: "accepted-after-documented-user-override",
    passed: true,
    hostMachineIdHash: "e".repeat(64),
    virtualizationProvider: "fixture-provider",
    recordedAt: new Date().toISOString(),
    runtimeProvenanceSha256: sha256Path(provenancePath),
  };
  const result = { ...unsignedResult, signature: signRecord(null, Buffer.from(canonicalJson(unsignedResult)), keys.privateKey).toString("base64") };
  writeFileSync(resolve(vmDirectory, "vm-result.json"), `${JSON.stringify(result)}\n`);
  const fixtureRegistry = {
    ...registry,
    cleanMacMatrix: [expected],
    policy: { ...registry.policy, cleanMacOrchestrator: { providerId: "fixture-provider", publicKeyPath, publicKeySha256: sha256Path(publicKeyPath) } },
  };
  const context = { challenge: fixture.context.challenge, gateDirectory: resolve(directory, "evidence"), repoRoot, appSha256: fixture.context.appSha256, sourceSnapshotSha256: "d".repeat(64) };
  const valid = bindCleanMacMatrixEvidence(fixture.attestation, fixtureRegistry, matrixRoot, context);
  assert.deepEqual(valid.errors, []);
  provenance.noDeveloperState = false;
  writeFileSync(provenancePath, `${JSON.stringify(provenance)}\n`);
  const tampered = bindCleanMacMatrixEvidence(fixture.attestation, fixtureRegistry, matrixRoot, context);
  assert.ok(tampered.errors.some((error) => error.includes("identity/provenance invalid")));
}));

function evidenceFixture(directory) {
  const appPath = resolve(directory, "QDevBot.app");
  const cliPath = resolve(directory, "qdevbot-cli.js");
  const adapterPath = resolve(directory, "desktop-adapter.js");
  const artifactPath = resolve(directory, "negative-trace.json");
  const negativeOracleSocket = resolve(directory, "runtime-negative-oracle.sock");
  writeFileSync(appPath, "packaged app", "utf8");
  writeFileSync(cliPath, "cli", "utf8");
  writeFileSync(adapterPath, "adapter", "utf8");
  writeFileSync(artifactPath, '{"safe":true}\n', "utf8");
  const challenge = "unpredictable-self-test-challenge";
  const startedAtMs = Date.now() - 1000;
  const context = {
    runId: "self-test-run",
    challenge,
    appSha256: sha256Path(appPath),
    registrySha256: "a".repeat(64),
    startedAtMs,
    finishedAtMs: Date.now() + 1000,
    allowedRoots: [directory],
    gateDirectory: directory,
    appPath,
    componentPathPolicyGenerated: true,
    expectedComponentPaths: { cli: cliPath, "desktop-adapter": adapterPath },
    trustedComponentRoots: [directory],
    releaseRunnerProcessId: 9999,
    expectedNegativeOracleEndpointPath: negativeOracleSocket,
    expectedNegativeOracleLedgerPath: resolve(directory, "runtime-negative-oracle-ledger.json"),
    expectedNegativeOracleComponent: "desktop-adapter",
  };
  const entry = {
    requirementId: "UI-EVIDENCE",
    automaticTestId: "AUTO-EVIDENCE",
    layer: "L2-contract",
    negativeOracle: "No replay or local fabricated state is allowed.",
    negativeExpected: { oracleId: "NEG-UI-EVIDENCE", violationsRejected: true },
  };
  const surfaceContract = { route: "app://fixture", landmark: "main[name='Fixture']" };
  const correlations = {
    projectId: "project-1",
    experimentId: "experiment-1",
    sessionId: "session-1",
    requestId: "request-1",
    operationId: "operation-1",
    eventId: "event-1",
  };
  const components = [
    { type: "cli", path: cliPath, sha256: sha256Path(cliPath), processId: 10101, transportPeer: "stdio:9999" },
    { type: "desktop-adapter", path: adapterPath, sha256: sha256Path(adapterPath), processId: 10102, transportPeer: "tcp:127.0.0.1:43123" },
  ].map((component) => ({
    ...component,
    version: `sha256:${component.sha256}`,
    challengeResponseHash: sha256Text(`${challenge}:${component.type}:${component.path}:${component.sha256}:${component.transportPeer}`),
  }));
  const attestation = {
    schemaVersion: 1,
    producer: "qdevbot-native-release-harness",
    runId: context.runId,
    gateId: entry.automaticTestId,
    challenge,
    recordedAt: new Date().toISOString(),
    appSha256: context.appSha256,
    registrySha256: context.registrySha256,
    route: surfaceContract.route,
    landmark: surfaceContract.landmark,
    correlations,
    components,
    negativeOracleEndpoint: { componentType: "desktop-adapter", path: negativeOracleSocket },
    surfaces: [],
  };
  context.componentProbes = components.map((component) => ({
    type: component.type,
    path: component.path,
    sha256: component.sha256,
    processId: component.processId,
    alive: true,
    command: `${process.execPath} ${component.path}`,
    executable: process.execPath,
    parentProcessId: 9999,
    ancestors: [9999],
    sockets: component.type === "desktop-adapter" ? "node 10102 user 10u IPv4 TCP 127.0.0.1:51002->127.0.0.1:43123 (ESTABLISHED)" : "",
    unixSockets: component.type === "desktop-adapter" ? `node 10102 user 11u unix ${negativeOracleSocket}` : "",
    stdio: component.type === "cli" ? "node 10101 user 1w PIPE 0xabc123" : "",
    peerProcessId: component.type === "cli" ? 9999 : null,
    peerAlive: component.type === "cli",
    peerCommand: component.type === "cli" ? "trusted-release-harness" : "",
    peerStdio: component.type === "cli" ? "node 9999 user 0r PIPE 0xabc123" : "",
    processEnvironmentObserved: true,
    runnerProcessIdMarker: 9999,
    injectionEnvironment: [],
    loadedInjectionArtifacts: [],
    runtimeLedgerOwned: component.type === "desktop-adapter",
    probedAt: new Date().toISOString(),
  }));
  const oracleSha256 = sha256Text(entry.negativeOracle);
  const negative = {
    schemaVersion: 1,
    producer: "qdevbot-native-release-harness",
    runId: context.runId,
    gateId: entry.automaticTestId,
    challenge,
    recordedAt: new Date().toISOString(),
    appSha256: context.appSha256,
    registrySha256: context.registrySha256,
    oracleSha256,
    correlations,
    assertions: [{
      caseId: `NEG-${entry.requirementId}`,
      oracleSha256,
      expected: { oracleSha256, value: entry.negativeExpected },
      observed: { oracleSha256, value: entry.negativeExpected },
      passed: true,
      evidence: [{ path: artifactPath, sha256: sha256Path(artifactPath), mediaType: "application/json" }],
    }],
  };
  return { context, entry, surfaceContract, correlations, attestation, negative };
}

function negativeValidation(fixture, observation = fixture.negative) {
  const caseId = `NEG-${fixture.entry.requirementId}`;
  return validateNegativeObservation({
    observation,
    context: fixture.context,
    entry: fixture.entry,
    correlations: fixture.correlations,
    expectedCaseIds: [caseId],
    nativeMatched: [{ caseId, status: "passed" }],
  });
}

test("valid strict attestation and negative observation pass", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const attestation = validateAttestation({ ...fixture, registry });
  assert.deepEqual(attestation.errors, []);
  assert.deepEqual(negativeValidation(fixture), []);
}));

test("all five artifact schemas compile and reject malformed artifacts", () => {
  const schemas = createArtifactSchemaValidator(repoRoot);
  assert.deepEqual(schemas.errors, []);
  for (const kind of ["attestation", "manualResult", "negativeObservation", "runManifest", "runnerResult"]) {
    assert.ok(schemas.validate(kind, {}).length > 0, `${kind} accepted an empty object`);
  }
});

test("legacy fake transport-real assertion without identities fails", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const fake = { ...fixture.attestation, transport: "real", components: [] };
  const result = validateAttestation({ attestation: fake, context: fixture.context, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.some((error) => error.includes("unexpected field transport")));
  assert.ok(result.errors.some((error) => error.includes("required component missing")));
}));

test("empty component attestation fails all required identities", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const result = validateAttestation({ attestation: { ...fixture.attestation, components: [] }, context: fixture.context, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.filter((error) => error.includes("required component missing")).length >= 2);
}));

test("one package file, arbitrary component identities, and fake reachability cannot attest a release", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const entry = registry.crossCuttingGates.find((item) => item.requirementId === "GATE-ATTEST-001");
  const packagePath = resolve(repoRoot, "package.json");
  const required = registry.requiredComponentsByLayer[entry.layer];
  const components = required.map((type) => ({
    type,
    path: packagePath,
    sha256: sha256Path(packagePath),
    version: "forged",
    processId: process.pid,
    transportPeer: `peer:${type}`,
    challengeResponseHash: sha256Text(`${fixture.context.challenge}:${type}:${packagePath}:${sha256Path(packagePath)}:peer:${type}`),
  }));
  const attestation = {
    ...fixture.attestation,
    gateId: entry.automaticTestId,
    components,
    surfaces: entry.reachabilityRequirementIds.map((requirementId) => {
      const contract = registry.surfaceContracts.find((item) => item.requirementId === requirementId);
      return { requirementId, route: contract.route, landmark: contract.landmark, observedWindowUrl: "file:///fake/QDevBot.app/index.html" };
    }),
  };
  const context = {
    ...fixture.context,
    allowedRoots: [repoRoot, directory],
    componentProbes: components.map((component) => ({
      ...component,
      alive: true,
      command: `${process.execPath} ${packagePath}`,
      executable: process.execPath,
      parentProcessId: process.ppid,
      sockets: "",
      probedAt: new Date().toISOString(),
    })),
  };
  const result = validateAttestation({ attestation, context, entry, registry });
  assert.ok(result.errors.some((error) => error.includes("component path reused")));
  assert.ok(result.errors.some((error) => error.includes("component path/type mismatch")));
  assert.ok(result.errors.some((error) => error.includes("transport peer not observed")));
  assert.ok(result.errors.some((error) => error.includes("untrusted/dev/demo window")));
  assert.ok(result.errors.some((error) => error.includes("missing field tracePath")));
}));

test("one ordinary process cannot impersonate several process-bound components", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const sharedPid = process.pid;
  const components = fixture.attestation.components.map((component) => ({
    ...component,
    processId: sharedPid,
    transportPeer: `process:${sharedPid}`,
    challengeResponseHash: sha256Text(`${fixture.context.challenge}:${component.type}:${component.path}:${component.sha256}:process:${sharedPid}`),
  }));
  const context = {
    ...fixture.context,
    componentProbes: components.map((component) => ({
      type: component.type,
      path: component.path,
      sha256: component.sha256,
      processId: sharedPid,
      alive: true,
      command: `${process.execPath} ${fixture.attestation.components.map((item) => item.path).join(" ")}`,
      executable: process.execPath,
      parentProcessId: process.ppid,
      ancestors: [process.ppid],
      sockets: "",
      peerProcessId: sharedPid,
      peerAlive: true,
      peerCommand: process.execPath,
      peerStdio: "",
      probedAt: new Date().toISOString(),
    })),
  };
  const result = validateAttestation({ attestation: { ...fixture.attestation, components }, context, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.some((error) => error.includes("process-bound components reuse PID")));
  assert.ok(result.errors.filter((error) => error.includes("transport peer not observed")).length >= 2);
}));

test("two ordinary child processes cannot impersonate registered artifacts by mentioning their paths", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const components = fixture.attestation.components.map((component, index) => {
    const processId = 20201 + index;
    const transportPeer = "stdio:9999";
    return {
      ...component,
      processId,
      transportPeer,
      challengeResponseHash: sha256Text(`${fixture.context.challenge}:${component.type}:${component.path}:${component.sha256}:${transportPeer}`),
    };
  });
  const context = {
    ...fixture.context,
    componentProbes: components.map((component) => ({
      type: component.type,
      path: component.path,
      sha256: component.sha256,
      processId: component.processId,
      alive: true,
      command: `${process.execPath} -e setInterval ${component.path}`,
      executable: process.execPath,
      parentProcessId: 9999,
      ancestors: [9999],
      sockets: "",
      unixSockets: "",
      stdio: `node ${component.processId} user 1w PIPE`,
      peerProcessId: 9999,
      peerAlive: true,
      peerCommand: "review-parent",
      peerStdio: `node 9999 user 0r PIPE 0x${component.processId}`,
      probedAt: new Date().toISOString(),
    })),
  };
  const result = validateAttestation({ attestation: { ...fixture.attestation, components }, context, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.filter((error) => error.includes("did not execute the registered artifact")).length >= 2);
}));

test("invented component versions fail content-derived version verification", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const components = fixture.attestation.components.map((component) => ({ ...component, version: "invented-version" }));
  const result = validateAttestation({ attestation: { ...fixture.attestation, components }, context: fixture.context, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.filter((error) => error.includes("version is not independently bound")).length >= 2);
}));

test("runtime injection and missing release-runner lineage invalidate a real component path", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const injected = {
    ...fixture.context,
    componentProbes: fixture.context.componentProbes.map((probe) => probe.type === "desktop-adapter"
      ? { ...probe, injectionEnvironment: ["NODE_OPTIONS"], loadedInjectionArtifacts: [`${directory}/preload.cjs`] }
      : probe),
  };
  const injectedResult = validateAttestation({ attestation: fixture.attestation, context: injected, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(injectedResult.errors.includes("component launch contains untrusted runtime injection desktop-adapter"));
  const detached = {
    ...fixture.context,
    componentProbes: fixture.context.componentProbes.map((probe) => probe.type === "desktop-adapter"
      ? { ...probe, ancestors: [8888], runnerProcessIdMarker: 8888 }
      : probe),
  };
  const detachedResult = validateAttestation({ attestation: fixture.attestation, context: detached, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(detachedResult.errors.includes("component is not bound to the release runner launch lineage desktop-adapter"));
}));

test("live process probe observes a runtime-injection environment name without recording its value", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    env: { ...process.env, QDEVBOT_RELEASE_RUNNER_PID: String(process.pid), NODE_OPTIONS: "--trace-warnings" },
    stdio: "ignore",
  });
  await new Promise((resolveReady, rejectReady) => {
    child.once("spawn", resolveReady);
    child.once("error", rejectReady);
  });
  try {
    const [probe] = probeRuntimeComponents([{ type: "desktop-adapter", path: fileURLToPath(import.meta.url), sha256: "fixture", processId: child.pid, transportPeer: "stdio:1" }]);
    assert.equal(probe.processEnvironmentObserved, true);
    assert.equal(probe.runnerProcessIdMarker, process.pid);
    assert.deepEqual(probe.injectionEnvironment, ["NODE_OPTIONS"]);
    assert.equal(JSON.stringify(probe).includes("--trace-warnings"), false);
  } finally {
    child.kill("SIGTERM");
  }
});

test("live process probe observes runner-selected ledger ownership from a real open file descriptor", async () => {
  const directory = mkdtempSync(resolve(repoRoot, "tests/desktop/release/.qdevbot-release-ledger-probe-"));
  const ledgerPath = resolve(directory, "runtime-negative-oracle-ledger.json");
  const child = spawn(process.execPath, ["-e", "require('node:fs').openSync(process.argv[1], 'a'); setInterval(() => {}, 1000)", ledgerPath], {
    env: { ...process.env, QDEVBOT_RELEASE_RUNNER_PID: String(process.pid) },
    stdio: "ignore",
  });
  await new Promise((resolveReady, rejectReady) => {
    child.once("spawn", resolveReady);
    child.once("error", rejectReady);
  });
  try {
    let probe = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      [probe] = probeRuntimeComponents([{ type: "desktop-adapter", path: fileURLToPath(import.meta.url), sha256: "fixture", processId: child.pid, transportPeer: "stdio:1" }], { gateDirectory: directory, runtimeLedgerPath: ledgerPath });
      if (probe.runtimeLedgerOwned) break;
      await new Promise((resolveWait) => setTimeout(resolveWait, 25));
    }
    assert.equal(probe.runtimeLedgerOwned, true);
    assert.deepEqual(probe.injectionEnvironment, []);
    assert.equal(probe.runnerProcessIdMarker, process.pid);
  } finally {
    child.kill("SIGTERM");
    rmSync(directory, { recursive: true, force: true });
  }
});

test("negative oracle endpoint and producer are fixed by runner policy", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const selectedBySpec = resolve(directory, "spec-selected.sock");
  const attestation = { ...fixture.attestation, negativeOracleEndpoint: { componentType: "cli", path: selectedBySpec } };
  const context = {
    ...fixture.context,
    componentProbes: fixture.context.componentProbes.map((probe) => probe.type === "cli" ? { ...probe, unixSockets: `node 10101 user 11u unix ${selectedBySpec}` } : probe),
  };
  const result = validateAttestation({ attestation, context, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.includes("negative oracle endpoint is not an OS-observed socket owned by a live required component"));
}));

test("a TCP listener or same-port different host cannot impersonate an observed peer", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const components = fixture.attestation.components.map((component) => component.type === "desktop-adapter"
    ? {
        ...component,
        transportPeer: "tcp:192.0.2.99:43123",
        challengeResponseHash: sha256Text(`${fixture.context.challenge}:${component.type}:${component.path}:${component.sha256}:tcp:192.0.2.99:43123`),
      }
    : component);
  const context = {
    ...fixture.context,
    componentProbes: fixture.context.componentProbes.map((probe) => probe.type === "desktop-adapter"
      ? { ...probe, sockets: "node 10102 user 10u IPv4 TCP 127.0.0.1:43123 (LISTEN)" }
      : probe),
  };
  const result = validateAttestation({ attestation: { ...fixture.attestation, components }, context, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.includes("component transport peer not observed desktop-adapter"));
}));

test("a hand-written two-event zip cannot impersonate the runner-owned Playwright trace", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const contract = registry.surfaceContracts.find((item) => item.requirementId === "UI-001");
  const traceSource = resolve(directory, "trace.trace");
  const fakeTrace = resolve(directory, "fake-trace.zip");
  writeFileSync(traceSource, `${JSON.stringify({ type: "frame-snapshot", snapshot: { frameUrl: `file://${fixture.context.appPath}` } })}\n${JSON.stringify({ type: "before", apiName: "locator.count", params: { selector: contract.landmark } })}\n`, "utf8");
  const zipped = spawnSync("zip", ["-q", fakeTrace, "trace.trace"], { cwd: directory, encoding: "utf8" });
  assert.equal(zipped.status, 0, zipped.stderr);
  const entry = { ...fixture.entry, reachabilityRequirementIds: ["UI-001"] };
  const raw = {
    ...fixture.attestation,
    surfaces: [{
      requirementId: "UI-001",
      route: contract.route,
      landmark: contract.landmark,
      observedWindowUrl: `file://${fixture.context.appPath}`,
      locatorCount: 1,
      visible: true,
      appProcessId: process.pid,
      playwrightTestId: "fake-test-id",
      tracePath: fakeTrace,
      traceSha256: sha256Path(fakeTrace),
      recordedAt: new Date().toISOString(),
    }],
  };
  const customAttachment = [{
    caseId: "REACH-UI-001",
    status: "passed",
    testId: "fake-test-id",
    attachments: [{ name: "qdevbot-release-trace", contentType: "application/zip", path: fakeTrace }],
  }];
  const bound = bindPlaywrightTraceEvidence(raw, customAttachment);
  assert.equal("tracePath" in bound.surfaces[0], false, "spec-supplied trace identity was trusted");
  const duplicateTraceAttachments = [{
    ...customAttachment[0],
    attachments: [
      { name: "trace", contentType: "application/zip", path: fakeTrace },
      { name: "trace", contentType: "application/zip", path: fakeTrace },
    ],
  }];
  assert.equal("tracePath" in bindPlaywrightTraceEvidence(raw, duplicateTraceAttachments).surfaces[0], false, "duplicate trace attachments were trusted");
  const result = validateAttestation({ attestation: raw, context: { ...fixture.context, playwrightVersion: "1.62.0" }, entry, registry, nativeMatched: customAttachment });
  assert.ok(result.errors.some((error) => error.includes("not a Playwright trace archive")));
  assert.ok(result.errors.some((error) => error.includes("not attached to a passed native Playwright result")));
}));

test("missing or development-host surface reachability evidence is rejected", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const entry = { ...fixture.entry, reachabilityRequirementIds: ["UI-001"] };
  const missing = validateAttestation({ attestation: fixture.attestation, context: fixture.context, entry, registry });
  assert.ok(missing.errors.includes("attestation surface count mismatch"));
  const contract = registry.surfaceContracts.find((item) => item.requirementId === "UI-001");
  const attestation = {
    ...fixture.attestation,
    surfaces: [{ ...contract, componentModule: undefined, prdAnchor: undefined, observedWindowUrl: "http://localhost:5173/desktop/webview/src" }],
  };
  delete attestation.surfaces[0].componentModule;
  delete attestation.surfaces[0].prdAnchor;
  const development = validateAttestation({ attestation, context: fixture.context, entry, registry });
  assert.ok(development.errors.some((error) => error.includes("observed in untrusted/dev/demo window")));
}));

test("different packaged app hash is rejected", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const result = validateAttestation({ attestation: { ...fixture.attestation, appSha256: "b".repeat(64) }, context: fixture.context, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.includes("attestation build/registry mismatch"));
}));

test("stale evidence is rejected", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const recordedAt = new Date(fixture.context.startedAtMs - 60_000).toISOString();
  const result = validateAttestation({ attestation: { ...fixture.attestation, recordedAt }, context: fixture.context, entry: fixture.entry, registry, surfaceContract: fixture.surfaceContract });
  assert.ok(result.errors.includes("attestation stale or future"));
}));

test("cross-Session negative evidence is rejected", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const observation = { ...fixture.negative, correlations: { ...fixture.correlations, sessionId: "session-2" } };
  const errors = negativeValidation(fixture, observation);
  assert.ok(errors.includes("negative observation correlation mismatch"));
}));

test("negative expected writes zero cannot pass when observed writes are nonzero", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const assertion = {
    ...fixture.negative.assertions[0],
    expected: { oracleSha256: fixture.negative.oracleSha256, value: { writes: 0 } },
    observed: { oracleSha256: fixture.negative.oracleSha256, value: { writes: 99 } },
    passed: true,
  };
  const errors = negativeValidation(fixture, { ...fixture.negative, assertions: [assertion] });
  assert.ok(errors.includes("negative assertion invalid or expected/observed mismatch"));
}));

test("empty or self-defined negative expectations cannot satisfy the approved oracle", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const assertion = {
    ...fixture.negative.assertions[0],
    expected: { oracleSha256: fixture.negative.oracleSha256, value: {} },
    observed: { oracleSha256: fixture.negative.oracleSha256, value: { writes: 99, unsafe: true } },
    passed: true,
  };
  const errors = negativeValidation(fixture, { ...fixture.negative, assertions: [assertion] });
  assert.ok(errors.includes("negative assertion invalid or expected/observed mismatch"));
}));

test("a non-empty self-defined negative expectation cannot replace the registered contract", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const selfDefined = { checked: true };
  const assertion = {
    ...fixture.negative.assertions[0],
    expected: { oracleSha256: fixture.negative.oracleSha256, value: selfDefined },
    observed: { oracleSha256: fixture.negative.oracleSha256, value: selfDefined },
    passed: true,
  };
  const errors = negativeValidation(fixture, { ...fixture.negative, assertions: [assertion] });
  assert.ok(errors.includes("negative assertion invalid or expected/observed mismatch"));
}));

test("runner binding discards spec-authored negative expected observed and passed values", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const untrusted = {
    ...fixture.negative,
    assertions: [{
      ...fixture.negative.assertions[0],
      expected: { oracleSha256: fixture.negative.oracleSha256, value: { checked: true } },
      observed: { oracleSha256: fixture.negative.oracleSha256, value: { checked: true } },
      passed: true,
    }],
  };
  const bound = bindNegativeObservation(untrusted, fixture.entry, { negativeExpectedByRequirement: { [fixture.entry.requirementId]: fixture.entry.negativeExpected } }, { errors: [], observedValue: fixture.entry.negativeExpected });
  assert.deepEqual(bound.assertions[0].expected.value, fixture.entry.negativeExpected);
  assert.deepEqual(bound.assertions[0].observed.value, fixture.entry.negativeExpected);
  assert.equal(bound.assertions[0].passed, true);
}));

test("runner-owned negative probe requires a live component and recomputes runtime checks", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const sourcePath = fixture.context.expectedNegativeOracleLedgerPath;
  const unsignedLedgerEntry = {
    sequence: 1,
    eventId: fixture.correlations.eventId,
    checkId: fixture.entry.negativeExpected.oracleId,
    expected: fixture.entry.negativeExpected,
    observed: fixture.entry.negativeExpected,
    previousHash: "0".repeat(64),
  };
  const ledger = {
    schemaVersion: 1,
    producer: "qdevbot-runtime-ledger",
    runId: fixture.context.runId,
    gateId: fixture.entry.automaticTestId,
    challenge: fixture.context.challenge,
    oracleId: fixture.entry.negativeExpected.oracleId,
    oracleSha256: fixture.negative.oracleSha256,
    producerComponent: "desktop-adapter",
    correlations: fixture.correlations,
    entries: [{ ...unsignedLedgerEntry, entryHash: sha256Text(canonicalJson(unsignedLedgerEntry)) }],
  };
  writeFileSync(sourcePath, `${JSON.stringify(ledger)}\n`, "utf8");
  const negativeOracleResponse = {
    schemaVersion: 1,
    producer: "qdevbot-runtime-negative-oracle",
    runId: fixture.context.runId,
    gateId: fixture.entry.automaticTestId,
    challenge: fixture.context.challenge,
    appSha256: fixture.context.appSha256,
    registrySha256: fixture.context.registrySha256,
    oracleId: `NEG-${fixture.entry.requirementId}`,
    oracleSha256: fixture.negative.oracleSha256,
    correlations: fixture.correlations,
    producerComponent: "desktop-adapter",
    producerProcessId: 10102,
    recordedAt: new Date().toISOString(),
    value: fixture.entry.negativeExpected,
    checks: [{ checkId: fixture.entry.negativeExpected.oracleId, expected: fixture.entry.negativeExpected, observed: fixture.entry.negativeExpected, passed: true, sourcePath, sourceSha256: sha256Path(sourcePath) }],
  };
  const rawObservation = {
    ...fixture.negative,
    assertions: [{ caseId: `NEG-${fixture.entry.requirementId}`, oracleSha256: fixture.negative.oracleSha256, evidence: [{ path: sourcePath, sha256: sha256Path(sourcePath), mediaType: "application/json" }] }],
  };
  const context = { ...fixture.context, liveProbeRecord: { negativeOracleResponse } };
  const probe = evaluateNegativeOracleProbe({ rawObservation, entry: fixture.entry, registry: { ...registry, negativeExpectedByRequirement: { ...registry.negativeExpectedByRequirement, [fixture.entry.requirementId]: fixture.entry.negativeExpected } }, context, attestation: fixture.attestation });
  assert.deepEqual(probe.errors, []);
  const forgedResponse = structuredClone(negativeOracleResponse);
  forgedResponse.checks[0].observed.violationsRejected = false;
  const rejected = evaluateNegativeOracleProbe({ rawObservation, entry: fixture.entry, registry: { ...registry, negativeExpectedByRequirement: { ...registry.negativeExpectedByRequirement, [fixture.entry.requirementId]: fixture.entry.negativeExpected } }, context: { ...context, liveProbeRecord: { negativeOracleResponse: forgedResponse } }, attestation: fixture.attestation });
  assert.ok(rejected.errors.some((error) => error.includes("check failed")));
  writeFileSync(sourcePath, '{"unsafeWasActuallyTrue":true}\n', "utf8");
  const arbitraryLedgerResponse = structuredClone(negativeOracleResponse);
  arbitraryLedgerResponse.checks[0].sourceSha256 = sha256Path(sourcePath);
  const arbitraryLedgerObservation = structuredClone(rawObservation);
  arbitraryLedgerObservation.assertions[0].evidence[0].sha256 = sha256Path(sourcePath);
  const arbitraryLedger = evaluateNegativeOracleProbe({ rawObservation: arbitraryLedgerObservation, entry: fixture.entry, registry: { ...registry, negativeExpectedByRequirement: { ...registry.negativeExpectedByRequirement, [fixture.entry.requirementId]: fixture.entry.negativeExpected } }, context: { ...context, liveProbeRecord: { negativeOracleResponse: arbitraryLedgerResponse } }, attestation: fixture.attestation });
  assert.ok(arbitraryLedger.errors.some((error) => error.includes("ledger identity or cardinality invalid")));
}));

test("negative observations cannot hide an unexpected unsafe field", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const assertion = {
    ...fixture.negative.assertions[0],
    expected: { oracleSha256: fixture.negative.oracleSha256, value: { writes: 0 } },
    observed: { oracleSha256: fixture.negative.oracleSha256, value: { writes: 0, unsafe: true } },
    passed: true,
  };
  const errors = negativeValidation(fixture, { ...fixture.negative, assertions: [assertion] });
  assert.ok(errors.includes("negative assertion invalid or expected/observed mismatch"));
}));

test("negative evidence without one passed native negative case is rejected", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const errors = validateNegativeObservation({
    observation: fixture.negative,
    context: fixture.context,
    entry: fixture.entry,
    correlations: fixture.correlations,
    expectedCaseIds: [`NEG-${fixture.entry.requirementId}`],
    nativeMatched: [],
  });
  assert.ok(errors.includes("negative observation is not bound to one passed native negative case"));
}));

test("wrong negative oracle hash and assertion are rejected", () => withTemp((directory) => {
  const fixture = evidenceFixture(directory);
  const observation = {
    ...fixture.negative,
    oracleSha256: "c".repeat(64),
    assertions: [{ ...fixture.negative.assertions[0], caseId: "NEG-WRONG", oracleSha256: "c".repeat(64), passed: false }],
  };
  const errors = negativeValidation(fixture, observation);
  assert.ok(errors.includes("negative oracle relevance hash mismatch"));
  assert.ok(errors.includes("negative assertion invalid or expected/observed mismatch"));
}));
