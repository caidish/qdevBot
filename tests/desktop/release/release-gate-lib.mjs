import { createHash, verify as verifySignature } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const ARTIFACT_SCHEMAS = {
  attestation: "attestation.schema.json",
  manualResult: "manual-result.schema.json",
  negativeObservation: "negative-observation.schema.json",
  runManifest: "run-manifest.schema.json",
  runnerResult: "runner-result.schema.json",
};

const COMPONENT_PATH_PATTERNS = {
  "code-oss": /(?:QDevBot|Code - OSS|Contents\/MacOS|code-oss)/i,
  "qdevbot-extension": /(?:qdevbot|extension|\.vsix)/i,
  "desktop-host": /(?:QDevBot|Code - OSS|extension.?host|desktop.?host)/i,
  "desktop-adapter": /(?:qdevbot|desktop.?adapter|dist\/cli)/i,
  "managed-runtime": /(?:managed|runtime|python|jupyter)/i,
  jupyter: /jupyter/i,
  kernel: /(?:kernel|python)/i,
  instrmcp: /instrmcp/i,
  qcodes: /qcodes/i,
  "station-driver": /(?:station|driver|instrument)/i,
  "provider-proxy": /(?:provider|proxy|qdevbot)/i,
  cli: /(?:qdevbot|(?:^|\/)cli(?:\.|$)|dist\/cli)/i,
};

const PROCESS_BOUND_COMPONENTS = new Set([
  "code-oss",
  "desktop-host",
  "desktop-adapter",
  "managed-runtime",
  "jupyter",
  "kernel",
  "instrmcp",
  "provider-proxy",
  "cli",
]);

export const PROCESS_INJECTION_ENVIRONMENT_NAMES = Object.freeze([
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONPATH",
  "PYTHONHOME",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "RUBYOPT",
  "ELECTRON_RUN_AS_NODE",
]);

export const sha256Buffer = (value) => createHash("sha256").update(value).digest("hex");
export const sha256Text = (value) => sha256Buffer(Buffer.from(value, "utf8"));
export const sha256File = (path) => sha256Buffer(readFileSync(path));

export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

export function verifySignedLiveProbeRecord(record, publicKey) {
  if (!record || typeof record !== "object" || typeof record.signature !== "string") return false;
  const { signature, ...unsigned } = record;
  try {
    return verifySignature(null, Buffer.from(canonicalJson(unsigned), "utf8"), publicKey, Buffer.from(signature, "base64"));
  } catch {
    return false;
  }
}

export function createArtifactSchemaValidator(repoRoot) {
  const errors = [];
  const validators = new Map();
  try {
    const ajv = new Ajv2020({ allErrors: true, strict: true });
    addFormats(ajv);
    const schemas = Object.values(ARTIFACT_SCHEMAS).map((file) => ({
      file,
      schema: JSON.parse(readFileSync(resolve(repoRoot, "tests/desktop/release/schemas", file), "utf8")),
    }));
    for (const { schema } of schemas) ajv.addSchema(schema);
    for (const [kind, file] of Object.entries(ARTIFACT_SCHEMAS)) {
      const schema = schemas.find((item) => item.file === file)?.schema;
      validators.set(kind, ajv.getSchema(schema.$id));
      if (!validators.get(kind)) errors.push(`schema ${file} did not compile`);
    }
  } catch (error) {
    errors.push(`artifact schema compilation failed: ${error.message}`);
  }
  return {
    errors,
    validate(kind, value) {
      const validator = validators.get(kind);
      if (!validator) return [`${kind}: schema validator unavailable`];
      if (validator(value)) return [];
      return (validator.errors ?? []).map((error) => `${kind}${error.instancePath || "/"} ${error.message}`);
    },
  };
}

export function sourceSnapshot(repoRoot) {
  const listed = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: repoRoot,
    encoding: "buffer",
  });
  if (listed.status !== 0) throw new Error(`git ls-files failed: ${listed.stderr?.toString("utf8") ?? "unknown error"}`);
  const paths = listed.stdout.toString("utf8").split("\0").filter(Boolean).sort();
  const parts = [];
  for (const relativePath of paths) {
    const absolute = resolve(repoRoot, relativePath);
    if (!existsSync(absolute) || !statSync(absolute).isFile()) continue;
    parts.push(`${relativePath}\0${sha256File(absolute)}`);
  }
  const porcelain = spawnSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (porcelain.status !== 0) throw new Error(`git status failed: ${porcelain.stderr ?? "unknown error"}`);
  return {
    sha256: sha256Text(parts.join("\n")),
    clean: porcelain.stdout.trim().length === 0,
    files: paths.length,
  };
}

export function sha256Path(path) {
  if (!existsSync(path)) return null;
  const stat = statSync(path);
  if (stat.isFile()) return sha256File(path);
  const parts = [];
  const walk = (directory, prefix = "") => {
    for (const name of readdirSync(directory).sort()) {
      const child = resolve(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const childStat = statSync(child);
      if (childStat.isDirectory()) walk(child, relative);
      else if (childStat.isFile()) parts.push(`${relative}\0${sha256File(child)}`);
    }
  };
  walk(path);
  return sha256Text(parts.join("\n"));
}

export function atomicCaseId(assertion) {
  return assertion.split(" ", 1)[0];
}

export function inventoryCaseIds(entry, repoRoot) {
  if (!entry.caseInventoryFile) return [];
  const inventory = JSON.parse(readFileSync(resolve(repoRoot, entry.caseInventoryFile), "utf8"));
  return [
    ...inventory.commands.flatMap((command) => command.cases.map((item) => item.caseId)),
    ...inventory.harnessCases.map((item) => item.caseId),
  ];
}

export function expectedCaseIds(entry, repoRoot) {
  const cases = (entry.atomicAssertions ?? []).map(atomicCaseId);
  cases.push(...inventoryCaseIds(entry, repoRoot));
  cases.push(...(entry.reachabilityRequirementIds ?? []).map((requirementId) => `REACH-${requirementId}`));
  cases.push(`NEG-${entry.requirementId}`);
  return cases;
}

export function bindPlaywrightTraceEvidence(attestation, nativeMatched) {
  return {
    ...attestation,
    surfaces: (attestation.surfaces ?? []).map((surface) => {
      const { tracePath: _untrustedTracePath, traceSha256: _untrustedTraceSha256, ...observed } = surface;
      const nativeCase = nativeMatched.filter((item) => item.caseId === `REACH-${surface.requirementId}` && item.status === "passed" && item.testId === surface.playwrightTestId);
      const traceAttachments = nativeCase.flatMap((item) => item.attachments ?? []).filter((attachment) => attachment.name === "trace" && attachment.contentType === "application/zip" && attachment.path && existsSync(attachment.path));
      if (nativeCase.length !== 1 || traceAttachments.length !== 1) return observed;
      return { ...observed, tracePath: traceAttachments[0].path, traceSha256: sha256Path(traceAttachments[0].path) };
    }),
  };
}

export function bindNegativeObservation(observation, entry, registry, probeResult) {
  const expectedValue = registry.negativeExpectedByRequirement?.[entry.requirementId];
  const expectedCaseId = `NEG-${entry.requirementId}`;
  const oracleSha256 = sha256Text(entry.negativeOracle);
  const rawAssertion = Array.isArray(observation?.assertions) && observation.assertions.length === 1 ? observation.assertions[0] : {};
  const observedValue = probeResult?.observedValue ?? { oracleId: expectedCaseId, violationsRejected: false };
  const passed = (probeResult?.errors ?? ["probe unavailable"]).length === 0
    && expectedMatchesObserved(expectedValue, observedValue)
    && expectedMatchesObserved(observedValue, expectedValue);
  return {
    ...observation,
    assertions: [{
      caseId: expectedCaseId,
      oracleSha256,
      expected: { oracleSha256, value: expectedValue },
      observed: { oracleSha256, value: observedValue },
      passed,
      evidence: Array.isArray(rawAssertion.evidence) ? rawAssertion.evidence : [],
    }],
  };
}

export function bindCleanMacMatrixEvidence(attestation, registry, matrixRoot, context) {
  const errors = [];
  const matrix = [];
  const evidenceRoot = resolve(context.gateDirectory, "clean-mac-vms");
  const providerPolicy = registry.policy.cleanMacOrchestrator;
  const publicKeyPath = resolve(context.repoRoot, providerPolicy.publicKeyPath);
  if (!existsSync(publicKeyPath) || sha256File(publicKeyPath) !== providerPolicy.publicKeySha256) {
    return { attestation, errors: ["clean-mac provider public key is missing or changed"] };
  }
  const publicKey = readFileSync(publicKeyPath, "utf8");
  mkdirSync(evidenceRoot, { recursive: true });
  for (const expected of registry.cleanMacMatrix) {
    const sourceDirectory = resolve(matrixRoot, expected.imageId);
    const sourceResult = resolve(sourceDirectory, "vm-result.json");
    const sourceProvenance = resolve(sourceDirectory, "runtime-provenance.json");
    if (!existsSync(sourceResult) || !existsSync(sourceProvenance)) {
      errors.push(`clean-mac ${expected.caseId} orchestrator bundle missing`);
      continue;
    }
    let result;
    let provenance;
    try {
      result = JSON.parse(readFileSync(sourceResult, "utf8"));
      provenance = JSON.parse(readFileSync(sourceProvenance, "utf8"));
    } catch (error) {
      errors.push(`clean-mac ${expected.caseId} orchestrator JSON invalid: ${error.message}`);
      continue;
    }
    const resultFields = ["schemaVersion", "producer", "providerId", "providerRunId", "caseId", "imageId", "macOS", "arch", "appSha256", "sourceSnapshotSha256", "challenge", "quarantinePresent", "gatekeeperAssessment", "passed", "hostMachineIdHash", "virtualizationProvider", "recordedAt", "runtimeProvenanceSha256", "signature"];
    const provenanceFields = ["schemaVersion", "producer", "caseId", "imageId", "appSha256", "pathsUnderAppOrManagedRuntime", "networkDisabledBeforeTutorial", "noDeveloperState"];
    const resultValid = JSON.stringify(Object.keys(result).sort()) === JSON.stringify(resultFields.sort())
      && result.schemaVersion === 1
      && result.producer === "qdevbot-clean-mac-vm-runner"
      && result.providerId === providerPolicy.providerId
      && typeof result.providerRunId === "string"
      && result.providerRunId.length > 0
      && result.caseId === expected.caseId
      && result.imageId === expected.imageId
      && result.macOS === expected.macOS
      && result.arch === expected.arch
      && result.appSha256 === context.appSha256
      && result.sourceSnapshotSha256 === context.sourceSnapshotSha256
      && result.challenge === context.challenge
      && result.quarantinePresent === true
      && result.gatekeeperAssessment === "accepted-after-documented-user-override"
      && result.passed === true
      && typeof result.hostMachineIdHash === "string"
      && result.virtualizationProvider === providerPolicy.providerId
      && result.runtimeProvenanceSha256 === sha256File(sourceProvenance);
    const { signature, ...signedResult } = result;
    let signatureValid = false;
    try {
      signatureValid = typeof signature === "string"
        && verifySignature(null, Buffer.from(canonicalJson(signedResult), "utf8"), publicKey, Buffer.from(signature, "base64"));
    } catch {}
    const provenanceValid = JSON.stringify(Object.keys(provenance).sort()) === JSON.stringify(provenanceFields.sort())
      && provenance.schemaVersion === 1
      && provenance.producer === "qdevbot-clean-mac-runtime-provenance"
      && provenance.caseId === expected.caseId
      && provenance.imageId === expected.imageId
      && provenance.appSha256 === context.appSha256
      && provenance.pathsUnderAppOrManagedRuntime === true
      && provenance.networkDisabledBeforeTutorial === true
      && provenance.noDeveloperState === true;
    if (!resultValid || !provenanceValid || !signatureValid) {
      errors.push(`clean-mac ${expected.caseId} orchestrator identity/provenance invalid`);
      continue;
    }
    const destinationDirectory = resolve(evidenceRoot, expected.caseId);
    mkdirSync(destinationDirectory, { recursive: true });
    const childResultPath = resolve(destinationDirectory, "vm-result.json");
    const runtimeProvenancePath = resolve(destinationDirectory, "runtime-provenance.json");
    copyFileSync(sourceResult, childResultPath);
    copyFileSync(sourceProvenance, runtimeProvenancePath);
    const childResultSha256 = sha256File(childResultPath);
    const runtimeProvenanceSha256 = sha256File(runtimeProvenancePath);
    matrix.push({
      caseId: expected.caseId,
      imageId: expected.imageId,
      macOS: expected.macOS,
      arch: expected.arch,
      hostMachineIdHash: result.hostMachineIdHash,
      virtualizationProvider: result.virtualizationProvider,
      providerRunId: result.providerRunId,
      appSha256: result.appSha256,
      sourceSnapshotSha256: result.sourceSnapshotSha256,
      quarantinePresent: result.quarantinePresent,
      gatekeeperAssessment: result.gatekeeperAssessment,
      runtimeProvenancePath,
      runtimeProvenanceSha256,
      childResultPath,
      childResultSha256,
      recordedAt: result.recordedAt,
      challengeResponseHash: sha256Text(`${context.challenge}:${expected.caseId}:${expected.imageId}:${result.hostMachineIdHash}:${runtimeProvenanceSha256}:${childResultSha256}`),
    });
  }
  const { cleanMacMatrix: _untrustedMatrix, ...rawAttestation } = attestation;
  return { attestation: { ...rawAttestation, cleanMacMatrix: matrix }, errors };
}

function exactKeys(record, allowed, owner, errors) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    errors.push(`${owner} must be an object`);
    return;
  }
  const expected = new Set(allowed);
  for (const key of Object.keys(record)) if (!expected.has(key)) errors.push(`${owner} unexpected field ${key}`);
  for (const key of allowed) if (!(key in record)) errors.push(`${owner} missing field ${key}`);
}

function pathWithin(path, root) {
  const suffix = relative(resolve(root), resolve(path));
  return suffix === "" || (!suffix.startsWith("..") && !isAbsolute(suffix));
}

export function extractVitestResults(report) {
  const results = [];
  for (const file of report.testResults ?? []) {
    for (const assertion of file.assertionResults ?? []) {
      results.push({
        fullName: assertion.fullName,
        status: assertion.status,
        file: file.name,
        durationMs: assertion.duration ?? null,
        failureMessages: assertion.failureMessages ?? [],
      });
    }
  }
  return results;
}

function extractPlaywrightSuite(suite, ancestors, results) {
  const current = suite.title ? [...ancestors, suite.title] : ancestors;
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      const attempts = test.results ?? [];
      const finalAttempt = attempts.at(-1);
      results.push({
        fullName: [...current, spec.title].filter(Boolean).join(" "),
        testId: test.testId ?? spec.id ?? null,
        status: finalAttempt?.status ?? test.status ?? "unknown",
        file: spec.file ?? suite.file ?? null,
        durationMs: finalAttempt?.duration ?? null,
        failureMessages: (finalAttempt?.errors ?? []).map((error) => error.message ?? String(error)),
        attachments: finalAttempt?.attachments ?? [],
      });
    }
  }
  for (const child of suite.suites ?? []) extractPlaywrightSuite(child, current, results);
}

export function extractPlaywrightResults(report) {
  const results = [];
  for (const suite of report.suites ?? []) extractPlaywrightSuite(suite, [], results);
  return results;
}

export function validateNativeReport({ entry, report, runner, repoRoot, exitCode }) {
  const errors = [];
  const nativeResults = runner === "vitest" ? extractVitestResults(report) : extractPlaywrightResults(report);
  const expected = expectedCaseIds(entry, repoRoot);
  const expectedSet = new Set(expected);
  if (new Set(expected).size !== expected.length) errors.push(`${entry.requirementId}: duplicate expected case IDs`);
  if (exitCode !== 0) errors.push(`${entry.requirementId}: runner exited ${exitCode}`);
  if (nativeResults.length !== expected.length) errors.push(`${entry.requirementId}: native result count ${nativeResults.length}/${expected.length}`);
  const byCase = new Map();
  let invalidTaggedResults = 0;
  for (const item of nativeResults) {
    const tags = [...String(item.fullName ?? "").matchAll(/\[([^\]\r\n]+)\]/g)].map((match) => match[1]);
    const automaticTags = tags.filter((tag) => tag.startsWith("AUTO-"));
    const caseTags = tags.filter((tag) => expectedSet.has(tag));
    if (tags.length !== 2 || automaticTags.length !== 1 || automaticTags[0] !== entry.automaticTestId || caseTags.length !== 1) {
      invalidTaggedResults += 1;
      continue;
    }
    const caseId = caseTags[0];
    if (byCase.has(caseId)) {
      errors.push(`${entry.requirementId}: ${caseId} has multiple native results`);
      continue;
    }
    byCase.set(caseId, item);
  }
  if (invalidTaggedResults) errors.push(`${entry.requirementId}: ${invalidTaggedResults} native cases do not contain exactly one [automatic] [case] tag pair`);
  const matched = [];
  for (const caseId of expected) {
    const hit = byCase.get(caseId);
    if (!hit) {
      errors.push(`${entry.requirementId}: ${caseId} discovered 0, expected 1`);
      continue;
    }
    matched.push({ caseId, ...hit });
    if (hit.status !== "passed") errors.push(`${entry.requirementId}: ${caseId} status ${hit.status}`);
  }
  if (matched.length !== expected.length) errors.push(`${entry.requirementId}: run count ${matched.length}/${expected.length}`);
  return { errors, expectedCaseIds: expected, matched, nativeResults };
}

export function manualSections(manualText) {
  const sections = new Map();
  const regex = /^## Test (MAN-UI-\d{3}):/gm;
  const matches = [...manualText.matchAll(regex)];
  for (let index = 0; index < matches.length; index += 1) {
    const start = matches[index].index;
    const nextHeadingOffset = manualText.slice(start + 3).search(/^## /m);
    const end = nextHeadingOffset >= 0 ? start + 3 + nextHeadingOffset : manualText.length;
    sections.set(matches[index][1], manualText.slice(start, end));
  }
  return sections;
}

export function validateManualTemplate({ registry, manualText, requireComplete }) {
  const errors = [];
  const sections = manualSections(manualText);
  const declaredSections = [...manualText.matchAll(/^## Test (MAN-UI-\d{3}):/gm)].map((match) => match[1]);
  if (declaredSections.length !== registry.uiRequirements.length) errors.push(`manual sections ${declaredSections.length} != ${registry.uiRequirements.length}`);
  for (const id of new Set(declaredSections)) if (declaredSections.filter((item) => item === id).length !== 1) errors.push(`${id}: duplicate manual section`);
  const registeredManualIds = new Set(registry.uiRequirements.map((entry) => entry.manualTestId));
  for (const id of declaredSections) if (!registeredManualIds.has(id)) errors.push(`${id}: unregistered manual section`);
  for (const entry of registry.uiRequirements) {
    const section = sections.get(entry.manualTestId);
    if (!section) {
      errors.push(`${entry.manualTestId}: missing section`);
      continue;
    }
    for (const field of ["Precondition", "Steps", "Expected", "Negative oracle", "Actual result", "Evidence path", "Tester / UTC"]) {
      if (!section.includes(`**${field}:**`)) errors.push(`${entry.manualTestId}: missing ${field}`);
    }
    for (const assertion of entry.atomicAssertions) {
      const caseId = atomicCaseId(assertion);
      const escapedCaseId = caseId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const matches = [...section.matchAll(new RegExp(`^- \\[([ xX])\\] ${escapedCaseId} `, "gm"))];
      if (matches.length !== 1) errors.push(`${entry.manualTestId}: ${caseId} checkbox count ${matches.length}`);
      else if (requireComplete && !/[xX]/.test(matches[0][1])) errors.push(`${entry.manualTestId}: ${caseId} incomplete`);
    }
    const expectedCases = new Set(entry.atomicAssertions.map(atomicCaseId));
    for (const match of section.matchAll(/^- \[[ xX]\] (\S+) /gm)) if (!expectedCases.has(match[1])) errors.push(`${entry.manualTestId}: unregistered checkbox ${match[1]}`);
    if (requireComplete) {
      if (/\*\*Actual result:\*\*\s*$/m.test(section)) errors.push(`${entry.manualTestId}: missing actual result`);
      if (/\*\*Tester \/ UTC:\*\*\s*$/m.test(section)) errors.push(`${entry.manualTestId}: missing tester/time`);
    }
  }
  return errors;
}

export function validateRegistrySchema({ registry, repoRoot, manualText, auditText }) {
  const errors = [];
  const artifactSchemas = createArtifactSchemaValidator(repoRoot);
  errors.push(...artifactSchemas.errors);
  for (const kind of Object.keys(ARTIFACT_SCHEMAS)) {
    if (artifactSchemas.validate(kind, {}).length === 0) errors.push(`${kind}: malformed empty artifact unexpectedly passed its JSON Schema`);
  }
  const prdText = readFileSync(resolve(repoRoot, registry.source.prd), "utf8");
  const prdHeadings = new Set([...prdText.matchAll(/^#{2,4}\s+(.+)$/gm)].map((match) => match[1].trim()));
  for (const schemaPath of registry.policy?.evidenceSchemas ?? []) {
    const absolute = resolve(repoRoot, schemaPath);
    if (!existsSync(absolute)) errors.push(`missing evidence schema ${schemaPath}`);
    else {
      try { JSON.parse(readFileSync(absolute, "utf8")); }
      catch (error) { errors.push(`invalid evidence schema ${schemaPath}: ${error.message}`); }
    }
  }
  if ((registry.policy?.evidenceSchemas ?? []).length !== 5) errors.push("five strict evidence schemas are required");
  if (registry.policy?.negativeOracleProbe !== "tests/desktop/release/negative-oracle-probe.mjs" || !existsSync(resolve(repoRoot, registry.policy.negativeOracleProbe))) errors.push("runner-owned negative oracle probe is missing or unregistered");
  const oracleComponentsByLayer = registry.policy?.negativeOracleComponentByLayer ?? {};
  const runnerLayers = Object.keys(registry.runners ?? {});
  if (JSON.stringify(Object.keys(oracleComponentsByLayer).sort()) !== JSON.stringify([...runnerLayers].sort())) errors.push("negative oracle component policy must cover every runner layer exactly");
  for (const layer of runnerLayers) {
    if (!(registry.requiredComponentsByLayer?.[layer] ?? []).includes(oracleComponentsByLayer[layer])) errors.push(`${layer}: negative oracle component is not required by the layer`);
  }
  const requirementOracleComponents = registry.policy?.negativeOracleComponentByRequirement ?? {};
  for (const [requirementId, componentType] of Object.entries(requirementOracleComponents)) {
    const owner = [...registry.uiRequirements, ...registry.crossCuttingGates].find((entry) => entry.requirementId === requirementId);
    if (!owner) errors.push(`unregistered requirement-specific negative oracle component ${requirementId}`);
    else if (!(registry.requiredComponentsByLayer?.[owner.layer] ?? []).includes(componentType)) errors.push(`${requirementId}: requirement-specific negative oracle component is not required`);
  }
  const cleanMacProvider = registry.policy?.cleanMacOrchestrator;
  if (!cleanMacProvider?.providerId || !cleanMacProvider.publicKeyPath || !cleanMacProvider.publicKeySha256) errors.push("clean-mac signed orchestrator policy missing");
  else {
    const publicKeyPath = resolve(repoRoot, cleanMacProvider.publicKeyPath);
    if (!existsSync(publicKeyPath) || sha256File(publicKeyPath) !== cleanMacProvider.publicKeySha256) errors.push("clean-mac provider public key missing or changed");
  }
  const rows = [];
  let inTable = false;
  for (const line of auditText.split("\n")) {
    if (line.startsWith("| PRD surface |")) { inTable = true; continue; }
    if (inTable && line.startsWith("|---")) continue;
    if (inTable && !line.startsWith("|")) break;
    if (inTable) {
      const cells = line.split("|").slice(1, -1).map((cell) => cell.trim());
      rows.push({ surface: cells[0], status: cells[1] });
    }
  }
  if (rows.length !== registry.uiRequirements.length) errors.push(`audit rows ${rows.length} != UI registry ${registry.uiRequirements.length}`);
  const requirementIds = new Set();
  const automaticIds = new Set();
  const manualIds = new Set();
  const caseIds = new Set();
  const registeredTestFiles = new Set();
  const reachability = new Map(registry.surfaceContracts.map((item) => [item.requirementId, item]));
  if (reachability.size !== registry.uiRequirements.length) errors.push(`surfaceContracts ${reachability.size} != UI registry ${registry.uiRequirements.length}`);

  for (const [relative, expectedHash] of Object.entries(registry.source.hashes)) {
    const path = resolve(repoRoot, relative);
    if (!existsSync(path)) errors.push(`missing source ${relative}`);
    else if (sha256File(path) !== expectedHash) errors.push(`source hash changed: ${relative}`);
  }

  const uiById = new Map(registry.uiRequirements.map((entry) => [entry.requirementId, entry]));
  for (const matrix of registry.parameterMatrices ?? []) {
    const owner = uiById.get(matrix.requirementId);
    const ownerCases = new Set((owner?.atomicAssertions ?? []).map(atomicCaseId));
    if (!owner || !matrix.name || !Array.isArray(matrix.caseIds) || matrix.caseIds.length === 0) errors.push(`invalid parameter matrix ${matrix.requirementId ?? "unknown"}`);
    if (new Set(matrix.caseIds ?? []).size !== (matrix.caseIds ?? []).length) errors.push(`duplicate parameter cases ${matrix.requirementId}`);
    for (const caseId of matrix.caseIds ?? []) if (!ownerCases.has(caseId)) errors.push(`${matrix.requirementId}: matrix case ${caseId} is not atomic`);
  }
  const cleanMacCases = new Set((registry.cleanMacMatrix ?? []).map((item) => item.caseId));
  if (cleanMacCases.size !== 4 || !(registry.cleanMacMatrix ?? []).every((item) => item.imageId && item.macOS && item.arch)) errors.push("cleanMacMatrix must contain four frozen case identities");
  const reachabilityGate = registry.crossCuttingGates.find((entry) => entry.requirementId === "GATE-ATTEST-001");
  const expectedReachabilityIds = registry.uiRequirements.map((entry) => entry.requirementId);
  if (JSON.stringify(reachabilityGate?.reachabilityRequirementIds) !== JSON.stringify(expectedReachabilityIds)) errors.push("GATE-ATTEST-001 must enumerate all 43 UI reachability requirements in audit order");
  const allRequirementIds = [...registry.uiRequirements, ...registry.crossCuttingGates].map((entry) => entry.requirementId);
  const negativeContractIds = Object.keys(registry.negativeExpectedByRequirement ?? {});
  if (negativeContractIds.length !== allRequirementIds.length) errors.push("every automatic gate requires exactly one registered negative expected contract");
  for (const requirementId of allRequirementIds) {
    const contract = registry.negativeExpectedByRequirement?.[requirementId];
    const requiredSignals = Object.entries(contract ?? {}).filter(([key]) => !["oracleId", "violationsRejected"].includes(key));
    if (!contract
      || contract.oracleId !== `NEG-${requirementId}`
      || contract.violationsRejected !== true
      || requiredSignals.some(([, value]) => value !== true)) errors.push(`${requirementId}: invalid registered negative expected contract`);
  }
  for (const requirementId of negativeContractIds) if (!allRequirementIds.includes(requirementId)) errors.push(`unregistered negative expected contract ${requirementId}`);

  for (const [index, entry] of [...registry.uiRequirements, ...registry.crossCuttingGates].entries()) {
    for (const field of ["requirementId", "automaticTestId", "layer", "testFile", "testName", "realWiringOracle", "negativeOracle", "evidencePath", "currentStatus"]) {
      if (typeof entry[field] !== "string" || !entry[field].trim()) errors.push(`${entry.requirementId ?? index}: missing ${field}`);
    }
    if (requirementIds.has(entry.requirementId)) errors.push(`duplicate requirement ${entry.requirementId}`);
    requirementIds.add(entry.requirementId);
    if (automaticIds.has(entry.automaticTestId)) errors.push(`duplicate automatic ID ${entry.automaticTestId}`);
    automaticIds.add(entry.automaticTestId);
    if (entry.manualTestId) {
      if (manualIds.has(entry.manualTestId)) errors.push(`duplicate manual ID ${entry.manualTestId}`);
      manualIds.add(entry.manualTestId);
    }
    if (!Array.isArray(entry.atomicAssertions) || entry.atomicAssertions.length === 0) errors.push(`${entry.requirementId}: no atomic assertions`);
    for (const item of entry.atomicAssertions ?? []) {
      const id = atomicCaseId(item);
      if (caseIds.has(id)) errors.push(`duplicate atomic case ${id}`);
      caseIds.add(id);
    }
    if (!registry.runners[entry.layer]) errors.push(`${entry.requirementId}: no runner for ${entry.layer}`);
    if (!registry.requiredComponentsByLayer[entry.layer]?.length) errors.push(`${entry.requirementId}: no component policy for ${entry.layer}`);
    if (entry.releaseGating !== true) errors.push(`${entry.requirementId}: not release gating`);
    if (entry.mockAllowed !== false) errors.push(`${entry.requirementId}: mockAllowed must be false`);
    if (!entry.evidencePath.includes(entry.automaticTestId)) errors.push(`${entry.requirementId}: evidence path not gate-specific`);
    if (registeredTestFiles.has(entry.testFile)) errors.push(`${entry.requirementId}: testFile is registered more than once`);
    registeredTestFiles.add(entry.testFile);
    const expected = expectedCaseIds(entry, repoRoot);
    if (new Set(expected).size !== expected.length) errors.push(`${entry.requirementId}: duplicate expected case IDs`);
  }
  registry.uiRequirements.forEach((entry, index) => {
    if (entry.auditRow !== index + 1) errors.push(`${entry.requirementId}: audit row mismatch`);
    if (rows[index]?.surface !== entry.surface) errors.push(`${entry.requirementId}: audit surface mismatch`);
    if (rows[index]?.status !== "Present" && entry.currentStatus === "PRESENT_REAL_WIRING") errors.push(`${entry.requirementId}: registry claims Present against ${rows[index]?.status}`);
    const contract = reachability.get(entry.requirementId);
    for (const field of ["prdAnchor", "route", "componentModule", "landmark"]) {
      if (!contract?.[field]) errors.push(`${entry.requirementId}: missing reachability ${field}`);
    }
    const anchorSegments = contract?.prdAnchor?.split(" > ") ?? [];
    for (const anchor of anchorSegments) if (!prdHeadings.has(anchor)) errors.push(`${entry.requirementId}: PRD heading not found: ${anchor}`);
    if (contract?.route && !contract.route.startsWith("app://")) errors.push(`${entry.requirementId}: route must use app://`);
    if (contract?.componentModule && (isAbsolute(contract.componentModule) || contract.componentModule.includes(".."))) errors.push(`${entry.requirementId}: componentModule must be repository-relative`);
    if (contract?.landmark && !/^[a-z]+(?:\[[^\]]+\])?$/i.test(contract.landmark)) errors.push(`${entry.requirementId}: landmark must be a stable accessible selector`);
  });
  errors.push(...validateRegisteredReleaseTestFiles({ registry, repoRoot }));
  errors.push(...validateManualTemplate({ registry, manualText, requireComplete: false }));
  return { errors, counts: { auditRows: rows.length, uiRequirements: registry.uiRequirements.length, crossCuttingGates: registry.crossCuttingGates.length, automaticIds: automaticIds.size, manualIds: manualIds.size, atomicCases: caseIds.size } };
}

const RELEASE_SPEC_DIRECTORIES = ["contract", "integration", "ui", "e2e", "package", "paid", "security"];

export function validateRegisteredReleaseTestFiles({ registry, repoRoot, discoveredFiles = null }) {
  const errors = [];
  if (registry.policy?.allowUnregisteredTests !== false) {
    errors.push("policy.allowUnregisteredTests must be false");
    return errors;
  }
  const registered = new Set([...registry.uiRequirements, ...registry.crossCuttingGates].map((entry) => entry.testFile));
  const discovered = discoveredFiles ?? RELEASE_SPEC_DIRECTORIES.flatMap((directory) => {
    const root = resolve(repoRoot, "tests/desktop-release", directory);
    if (!existsSync(root)) return [];
    return readdirSync(root, { recursive: true })
      .filter((relativePath) => typeof relativePath === "string" && relativePath.endsWith(".spec.ts"))
      .map((relativePath) => `tests/desktop-release/${directory}/${relativePath}`);
  });
  for (const file of discovered) if (!registered.has(file)) errors.push(`unregistered release spec ${file}`);
  for (const file of registered) {
    if (!/^tests\/desktop-release\/(?:contract|integration|ui|e2e|package|paid|security)\/.+\.spec\.ts$/.test(file)) errors.push(`registered testFile outside runner partitions ${file}`);
    else if (!existsSync(resolve(repoRoot, file))) errors.push(`registered testFile missing ${file}`);
  }
  return errors;
}

function sameCorrelations(left, right) {
  const fields = ["projectId", "experimentId", "sessionId", "requestId", "operationId", "eventId"];
  return Boolean(left && right && fields.every((field) => left[field] === right[field]));
}

function readProcessField(processId, field) {
  const result = spawnSync("ps", ["-p", String(processId), "-o", `${field}=`], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : "";
}

export function probeRuntimeComponents(components, options = {}) {
  return (components ?? []).map((component) => {
    const processId = Number(component.processId);
    const command = Number.isInteger(processId) && processId > 0 ? readProcessField(processId, "command") : "";
    const executable = Number.isInteger(processId) && processId > 0 ? readProcessField(processId, "comm") : "";
    const processWithEnvironment = Number.isInteger(processId) && processId > 0
      ? spawnSync("ps", ["Eww", "-p", String(processId), "-o", "command="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).stdout?.trim() ?? ""
      : "";
    const runnerMarker = String(processWithEnvironment).match(/(?:^|\s)QDEVBOT_RELEASE_RUNNER_PID=(\d+)(?:\s|$)/);
    const injectionEnvironment = PROCESS_INJECTION_ENVIRONMENT_NAMES.filter((name) => new RegExp(`(?:^|\\s)${name}=`).test(processWithEnvironment));
    const parentProcessId = Number(readProcessField(processId, "ppid")) || null;
    const ancestors = [];
    let ancestorId = parentProcessId;
    for (let depth = 0; ancestorId && ancestorId > 1 && depth < 32; depth += 1) {
      ancestors.push(ancestorId);
      const next = Number(readProcessField(ancestorId, "ppid")) || null;
      if (!next || next === ancestorId) break;
      ancestorId = next;
    }
    const sockets = Number.isInteger(processId) && processId > 0
      ? spawnSync("lsof", ["-Pan", "-p", String(processId), "-iTCP", "-iUDP"], { encoding: "utf8" }).stdout?.trim() ?? ""
      : "";
    const unixSockets = Number.isInteger(processId) && processId > 0
      ? spawnSync("lsof", ["-Pan", "-a", "-p", String(processId), "-U"], { encoding: "utf8" }).stdout?.trim() ?? ""
      : "";
    const stdio = Number.isInteger(processId) && processId > 0
      ? spawnSync("lsof", ["-Pan", "-a", "-p", String(processId), "-d", "0,1,2"], { encoding: "utf8" }).stdout?.trim() ?? ""
      : "";
    const peerMatch = String(component.transportPeer ?? "").match(/^stdio:(\d+)$/);
    const peerProcessId = peerMatch ? Number(peerMatch[1]) : null;
    const peerCommand = peerProcessId ? readProcessField(peerProcessId, "command") : "";
    const peerStdio = peerProcessId
      ? spawnSync("lsof", ["-Pan", "-a", "-p", String(peerProcessId), "-d", "0,1,2"], { encoding: "utf8" }).stdout?.trim() ?? ""
      : "";
    const openFiles = Number.isInteger(processId) && processId > 0
      ? spawnSync("lsof", ["-Pan", "-p", String(processId)], { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }).stdout?.trim() ?? ""
      : "";
    const loadedInjectionArtifacts = options.gateDirectory
      ? openFiles.split(/\r?\n/).filter((line) => line.includes(resolve(options.gateDirectory)) && /\.(?:c?js|mjs|py|dylib|so|node)(?:\s|$)/i.test(line))
      : [];
    const runtimeLedgerOwned = options.runtimeLedgerPath
      ? openFiles.split(/\r?\n/).some((line) => line.includes(resolve(options.runtimeLedgerPath)))
      : false;
    return {
      type: component.type,
      path: component.path,
      sha256: component.sha256,
      processId,
      alive: Boolean(command),
      command,
      executable,
      parentProcessId,
      ancestors,
      sockets,
      unixSockets,
      stdio,
      peerProcessId,
      peerAlive: Boolean(peerCommand),
      peerCommand,
      peerStdio,
      processEnvironmentObserved: Boolean(runnerMarker),
      runnerProcessIdMarker: runnerMarker ? Number(runnerMarker[1]) : null,
      injectionEnvironment,
      loadedInjectionArtifacts,
      runtimeLedgerOwned,
      probedAt: new Date().toISOString(),
    };
  });
}

function componentPeerIsObserved(component, probe) {
  const stdio = String(component.transportPeer ?? "").match(/^stdio:(\d+)$/);
  if (stdio) {
    const peerProcessId = Number(stdio[1]);
    const componentPipeIds = new Set(String(probe.stdio ?? "").match(/0x[a-f0-9]+/gi) ?? []);
    const peerPipeIds = new Set(String(probe.peerStdio ?? "").match(/0x[a-f0-9]+/gi) ?? []);
    const sharedPipe = [...componentPipeIds].some((id) => peerPipeIds.has(id));
    return peerProcessId !== component.processId
      && probe.peerProcessId === peerProcessId
      && probe.peerAlive === true
      && (probe.parentProcessId === peerProcessId || (probe.ancestors ?? []).includes(peerProcessId))
      && sharedPipe;
  }
  const ipc = String(component.transportPeer ?? "").match(/^ipc:(\/.+)$/);
  if (ipc) return String(probe.unixSockets ?? "").includes(ipc[1]);
  const tcp = String(component.transportPeer ?? "").match(/^tcp:(\[[0-9a-f:]+\]|(?:\d{1,3}\.){3}\d{1,3}):(\d+)$/i);
  if (tcp) {
    const peer = `${tcp[1]}:${tcp[2]}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return String(probe.sockets ?? "").split(/\r?\n/).some((line) => new RegExp(`->${peer}\\s+\\(ESTABLISHED\\)$`, "i").test(line.trim()));
  }
  return false;
}

function processExecutesComponent(component, probe) {
  const command = String(probe.command ?? "").trim();
  if (!command) return false;
  const escaped = component.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^(?:"${escaped}"|'${escaped}'|${escaped})(?:\\s|$)`).test(command)
    || new RegExp(`^(?:"[^\"]+"|'[^']+'|\\S+)\\s+(?:"${escaped}"|'${escaped}'|${escaped})(?:\\s|$)`).test(command);
}

function releaseWindowUrlIsAllowed(value, context) {
  let url;
  try { url = new URL(value); }
  catch { return false; }
  if (/localhost|127\.0\.0\.1|vite|\/fake\/|\/desktop\/webview\/(?:src|dist)/i.test(value)) return false;
  if (!["file:", "vscode-file:", "vscode-webview:", "qdevbot:", "app:"].includes(url.protocol)) return false;
  if (url.protocol === "file:") {
    if (!context.appPath) return false;
    const appRoot = statSync(context.appPath).isDirectory() ? context.appPath : resolve(context.appPath, "..");
    return pathWithin(decodeURIComponent(url.pathname), appRoot);
  }
  return true;
}

function validatePlaywrightTrace(surface, context) {
  const errors = [];
  if (!surface.tracePath || !isAbsolute(surface.tracePath) || !existsSync(surface.tracePath)) return ["trace path unavailable"];
  if (context.gateDirectory && !pathWithin(surface.tracePath, context.gateDirectory)) errors.push("trace outside gate evidence directory");
  if (sha256Path(surface.tracePath) !== surface.traceSha256) errors.push("trace hash mismatch");
  const listing = spawnSync("unzip", ["-Z1", surface.tracePath], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const entries = listing.status === 0 ? listing.stdout.split(/\r?\n/).filter(Boolean) : [];
  const hasTrace = entries.some((name) => /(?:^|\/)(?:\d+-)?trace\.trace$/.test(name));
  const hasNetwork = entries.some((name) => /(?:^|\/)(?:\d+-)?trace\.network$/.test(name));
  const hasStacks = entries.some((name) => /(?:^|\/)trace\.stacks$/.test(name));
  if (!hasTrace || !hasNetwork || !hasStacks) {
    errors.push("trace is not a Playwright trace archive");
    return errors;
  }
  const trace = spawnSync("unzip", ["-p", surface.tracePath, "*trace.trace"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (trace.status !== 0) errors.push("trace payload unreadable");
  else {
    const events = [];
    for (const line of trace.stdout.split(/\r?\n/).filter(Boolean)) {
      try { events.push(JSON.parse(line)); }
      catch { errors.push("trace contains malformed event JSON"); break; }
    }
    const windowObserved = events.some((event) => event.type === "frame-snapshot" && JSON.stringify(event).includes(surface.observedWindowUrl));
    const contextOptions = events.filter((event) => event.type === "context-options");
    const locatorObserved = events.some((event) =>
      event.type === "before"
      && typeof event.apiName === "string"
      && /locator\.(?:count|isVisible|waitFor)/.test(event.apiName)
      && event.params?.selector === surface.landmark,
    );
    if (contextOptions.length !== 1
      || contextOptions[0].origin !== "library"
      || contextOptions[0].playwrightVersion !== context.playwrightVersion
      || contextOptions[0].platform !== process.platform
      || typeof contextOptions[0].contextId !== "string"
      || contextOptions[0].contextId.length < 8) errors.push("trace context metadata mismatch");
    if (!windowObserved) errors.push("observed window URL is not present in a Playwright frame snapshot");
    if (!locatorObserved) errors.push("landmark has no Playwright locator observation");
  }
  return errors;
}

export function validateAttestation({ attestation, context, entry, registry, surfaceContract, nativeMatched = [] }) {
  const errors = [];
  const required = registry.requiredComponentsByLayer[entry.layer] ?? [];
  const attestationKeys = ["schemaVersion", "producer", "runId", "gateId", "challenge", "recordedAt", "appSha256", "registrySha256", "route", "landmark", "correlations", "components", "negativeOracleEndpoint", "surfaces"];
  if (Object.prototype.hasOwnProperty.call(attestation, "cleanMacMatrix")) attestationKeys.push("cleanMacMatrix");
  exactKeys(attestation, attestationKeys, "attestation", errors);
  if (attestation.schemaVersion !== 1) errors.push("attestation schemaVersion");
  if (attestation.producer !== "qdevbot-native-release-harness") errors.push("attestation producer mismatch");
  for (const field of ["runId", "gateId", "challenge", "recordedAt", "appSha256", "registrySha256"]) if (!attestation[field]) errors.push(`attestation missing ${field}`);
  if (attestation.runId !== context.runId || attestation.gateId !== entry.automaticTestId || attestation.challenge !== context.challenge) errors.push("attestation run/gate/challenge mismatch");
  if (attestation.appSha256 !== context.appSha256 || attestation.registrySha256 !== context.registrySha256) errors.push("attestation build/registry mismatch");
  if (typeof attestation.route !== "string" || !attestation.route || typeof attestation.landmark !== "string" || !attestation.landmark) errors.push("attestation route/landmark missing");
  const time = Date.parse(attestation.recordedAt);
  if (!Number.isFinite(time) || time < context.startedAtMs || time > context.finishedAtMs + 5000) errors.push("attestation stale or future");
  exactKeys(attestation.correlations, ["projectId", "experimentId", "sessionId", "requestId", "operationId", "eventId"], "attestation correlations", errors);
  if (!attestation.correlations || !attestation.correlations.projectId || !attestation.correlations.experimentId || !attestation.correlations.sessionId || !attestation.correlations.requestId || !attestation.correlations.operationId || !attestation.correlations.eventId) errors.push("attestation incomplete correlations");
  if (surfaceContract && (attestation.route !== surfaceContract.route || attestation.landmark !== surfaceContract.landmark)) errors.push("attestation route/landmark mismatch");
  if (!Array.isArray(attestation.surfaces)) errors.push("attestation surfaces missing");
  if (entry.reachabilityRequirementIds?.length) {
    if (attestation.surfaces?.length !== entry.reachabilityRequirementIds.length) errors.push("attestation surface count mismatch");
    const actualOrder = (attestation.surfaces ?? []).map((item) => item.requirementId);
    if (JSON.stringify(actualOrder) !== JSON.stringify(entry.reachabilityRequirementIds)) errors.push("attestation surfaces are not in frozen audit order");
    let previousRecordedAt = -Infinity;
    for (const requirementId of entry.reachabilityRequirementIds) {
      const contract = registry.surfaceContracts.find((item) => item.requirementId === requirementId);
      const hits = (attestation.surfaces ?? []).filter((item) => item.requirementId === requirementId);
      if (hits.length !== 1) { errors.push(`surface ${requirementId} evidence count ${hits.length}`); continue; }
      exactKeys(hits[0], ["requirementId", "route", "landmark", "observedWindowUrl", "locatorCount", "visible", "appProcessId", "playwrightTestId", "tracePath", "traceSha256", "recordedAt"], `surface ${requirementId}`, errors);
      if (hits[0].route !== contract?.route || hits[0].landmark !== contract?.landmark || !hits[0].observedWindowUrl) errors.push(`surface ${requirementId} route/landmark observation mismatch`);
      if (hits[0].locatorCount !== 1 || hits[0].visible !== true) errors.push(`surface ${requirementId} landmark was not uniquely visible`);
      const codeOssPid = (attestation.components ?? []).find((component) => component.type === "code-oss")?.processId;
      if (!codeOssPid || hits[0].appProcessId !== codeOssPid) errors.push(`surface ${requirementId} app PID does not match the probed packaged root`);
      if (!releaseWindowUrlIsAllowed(hits[0].observedWindowUrl, context)) errors.push(`surface ${requirementId} observed in untrusted/dev/demo window`);
      const recordedAt = Date.parse(hits[0].recordedAt);
      if (!Number.isFinite(recordedAt) || recordedAt < context.startedAtMs || recordedAt > context.finishedAtMs + 5000 || recordedAt < previousRecordedAt) errors.push(`surface ${requirementId} timestamp/order invalid`);
      previousRecordedAt = recordedAt;
      for (const traceError of validatePlaywrightTrace(hits[0], context)) errors.push(`surface ${requirementId} ${traceError}`);
      const matchingNative = nativeMatched.filter((item) => item.caseId === `REACH-${requirementId}` && item.status === "passed" && item.testId === hits[0].playwrightTestId);
      const traceAttachments = matchingNative.flatMap((item) => item.attachments ?? []).filter((attachment) => attachment.name === "trace" && attachment.contentType === "application/zip");
      const attached = matchingNative.length === 1
        && traceAttachments.length === 1
        && traceAttachments[0].path
        && existsSync(traceAttachments[0].path)
        && sha256Path(traceAttachments[0].path) === hits[0].traceSha256;
      if (!attached) errors.push(`surface ${requirementId} trace is not attached to a passed native Playwright result`);
    }
  } else if ((attestation.surfaces ?? []).length !== 0) {
    errors.push("non-reachability gate must not attach unrelated surfaces");
  }
  if (entry.requirementId === "UI-043") {
    const matrix = attestation.cleanMacMatrix;
    if (!Array.isArray(matrix) || matrix.length !== registry.cleanMacMatrix.length) errors.push("clean-mac evidence must contain all four VM cases");
    const expectedOrder = registry.cleanMacMatrix.map((item) => item.caseId);
    if (JSON.stringify((matrix ?? []).map((item) => item.caseId)) !== JSON.stringify(expectedOrder)) errors.push("clean-mac VM cases are not in frozen matrix order");
    const hosts = new Set();
    const providerRuns = new Set();
    const artifactPaths = new Set();
    for (const expectedVm of registry.cleanMacMatrix) {
      const hits = (matrix ?? []).filter((item) => item.caseId === expectedVm.caseId);
      if (hits.length !== 1) { errors.push(`clean-mac ${expectedVm.caseId} evidence count ${hits.length}`); continue; }
      const item = hits[0];
      exactKeys(item, ["caseId", "imageId", "macOS", "arch", "hostMachineIdHash", "virtualizationProvider", "providerRunId", "appSha256", "sourceSnapshotSha256", "quarantinePresent", "gatekeeperAssessment", "runtimeProvenancePath", "runtimeProvenanceSha256", "childResultPath", "childResultSha256", "recordedAt", "challengeResponseHash"], `clean-mac ${item.caseId}`, errors);
      if (item.imageId !== expectedVm.imageId || item.macOS !== expectedVm.macOS || item.arch !== expectedVm.arch) errors.push(`clean-mac ${item.caseId} image identity mismatch`);
      if (item.appSha256 !== context.appSha256 || item.sourceSnapshotSha256 !== context.sourceSnapshotSha256) errors.push(`clean-mac ${item.caseId} build/source mismatch`);
      if (item.quarantinePresent !== true || item.gatekeeperAssessment !== "accepted-after-documented-user-override") errors.push(`clean-mac ${item.caseId} quarantine/Gatekeeper evidence mismatch`);
      if (!item.hostMachineIdHash || hosts.has(item.hostMachineIdHash)) errors.push(`clean-mac ${item.caseId} host identity missing or reused`);
      hosts.add(item.hostMachineIdHash);
      providerRuns.add(item.providerRunId);
      for (const [pathField, hashField] of [["runtimeProvenancePath", "runtimeProvenanceSha256"], ["childResultPath", "childResultSha256"]]) {
        const artifactPath = item[pathField];
        if (!artifactPath || !isAbsolute(artifactPath) || !pathWithin(artifactPath, context.gateDirectory) || !existsSync(artifactPath) || sha256Path(artifactPath) !== item[hashField]) errors.push(`clean-mac ${item.caseId} ${pathField} invalid`);
        if (artifactPaths.has(artifactPath)) errors.push(`clean-mac ${item.caseId} reuses a per-VM artifact path`);
        artifactPaths.add(artifactPath);
      }
      let childResult = null;
      try { childResult = JSON.parse(readFileSync(item.childResultPath, "utf8")); } catch {}
      if (!childResult
        || childResult.schemaVersion !== 1
        || childResult.producer !== "qdevbot-clean-mac-vm-runner"
        || childResult.providerId !== registry.policy.cleanMacOrchestrator.providerId
        || childResult.providerRunId !== item.providerRunId
        || childResult.caseId !== item.caseId
        || childResult.imageId !== item.imageId
        || childResult.macOS !== item.macOS
        || childResult.arch !== item.arch
        || childResult.appSha256 !== item.appSha256
        || childResult.sourceSnapshotSha256 !== item.sourceSnapshotSha256
        || childResult.runtimeProvenanceSha256 !== item.runtimeProvenanceSha256
        || childResult.challenge !== context.challenge
        || childResult.passed !== true) errors.push(`clean-mac ${item.caseId} child runner result invalid`);
      const expectedChallenge = sha256Text(`${context.challenge}:${item.caseId}:${item.imageId}:${item.hostMachineIdHash}:${item.runtimeProvenanceSha256}:${item.childResultSha256}`);
      if (item.challengeResponseHash !== expectedChallenge) errors.push(`clean-mac ${item.caseId} challenge response mismatch`);
      const recordedAt = Date.parse(item.recordedAt);
      if (!Number.isFinite(recordedAt) || recordedAt < context.startedAtMs || recordedAt > context.finishedAtMs + 5000) errors.push(`clean-mac ${item.caseId} timestamp invalid`);
    }
    if (providerRuns.size !== 1) errors.push("clean-mac VM cases do not belong to one signed provider run");
  } else if (attestation.cleanMacMatrix !== undefined) {
    errors.push("non-clean-mac gate must not attach clean-mac matrix evidence");
  }
  if (!Array.isArray(attestation.components)) errors.push("attestation components missing");
  if (context.componentPathPolicyGenerated !== true) errors.push("runner component path policy missing");
  const componentTypes = new Set();
  const componentPaths = new Set();
  const processOwners = new Map();
  const probes = new Map((context.componentProbes ?? []).map((probe) => [probe.type, probe]));
  const declaredComponents = new Map((attestation.components ?? []).map((component) => [component.type, component]));
  const codeOssProcessId = declaredComponents.get("code-oss")?.processId ?? null;
  for (const component of attestation.components ?? []) {
    exactKeys(component, ["type", "path", "sha256", "version", "processId", "transportPeer", "challengeResponseHash"], `component ${component?.type ?? "unknown"}`, errors);
    if (componentTypes.has(component.type)) errors.push(`duplicate component ${component.type}`);
    componentTypes.add(component.type);
    if (!required.includes(component.type)) errors.push(`unregistered component ${component.type}`);
    if (!component.path || !component.sha256 || !component.version || !component.transportPeer || !component.challengeResponseHash || !Number.isInteger(component.processId) || component.processId <= 0) errors.push(`incomplete component ${component.type}`);
    if (!component.path || !isAbsolute(component.path) || !existsSync(component.path)) errors.push(`component path unavailable ${component.type}`);
    else if (sha256Path(component.path) !== component.sha256) errors.push(`component hash mismatch ${component.type}`);
    if (component.sha256 && component.version !== `sha256:${component.sha256}`) errors.push(`component version is not independently bound to its content hash ${component.type}`);
    if (componentPaths.has(component.path)) errors.push(`component path reused by multiple component types ${component.path}`);
    componentPaths.add(component.path);
    if (PROCESS_BOUND_COMPONENTS.has(component.type)) {
      const previousOwner = processOwners.get(component.processId);
      if (previousOwner) errors.push(`process-bound components reuse PID ${component.processId}: ${previousOwner}, ${component.type}`);
      processOwners.set(component.processId, component.type);
    }
    if (component.path && context.allowedRoots?.length && !context.allowedRoots.some((root) => pathWithin(component.path, root))) errors.push(`component outside allowlisted roots ${component.type}`);
    if (/MockTransport|FakeBridge|\/demo\/|\/qdevbot\/desktop\/webview\/(?:src|dist)/i.test(`${component.path} ${component.transportPeer}`)) errors.push(`mock/dev component ${component.type}`);
    const pathPattern = COMPONENT_PATH_PATTERNS[component.type];
    if (!pathPattern || !pathPattern.test(component.path)) errors.push(`component path/type mismatch ${component.type}`);
    const expectedPath = context.expectedComponentPaths?.[component.type];
    const trustedRoots = context.trustedComponentRoots ?? [];
    if (expectedPath) {
      if (resolve(component.path) !== resolve(expectedPath)) errors.push(`component path violates runner policy ${component.type}`);
    } else if (!trustedRoots.some((root) => pathWithin(component.path, root))) {
      errors.push(`component path lacks a trusted runner root ${component.type}`);
    }
    const expectedChallenge = sha256Text(`${context.challenge}:${component.type}:${component.path}:${component.sha256}:${component.transportPeer}`);
    if (component.challengeResponseHash !== expectedChallenge) errors.push(`component challenge mismatch ${component.type}`);
    const probe = probes.get(component.type);
    if (!probe || probe.path !== component.path || probe.sha256 !== component.sha256 || probe.processId !== component.processId || probe.alive !== true) {
      errors.push(`component lacks matching live runner probe ${component.type}`);
    } else {
      if (PROCESS_BOUND_COMPONENTS.has(component.type) && !processExecutesComponent(component, probe)) errors.push(`component process did not execute the registered artifact ${component.type}`);
      if (PROCESS_BOUND_COMPONENTS.has(component.type)
        && (!Number.isInteger(context.releaseRunnerProcessId)
          || probe.processEnvironmentObserved !== true
          || probe.runnerProcessIdMarker !== context.releaseRunnerProcessId
          || !(probe.ancestors ?? []).includes(context.releaseRunnerProcessId))) errors.push(`component is not bound to the release runner launch lineage ${component.type}`);
      if (PROCESS_BOUND_COMPONENTS.has(component.type)
        && ((probe.injectionEnvironment ?? []).length > 0 || (probe.loadedInjectionArtifacts ?? []).length > 0)) errors.push(`component launch contains untrusted runtime injection ${component.type}`);
      if (!componentPeerIsObserved(component, probe)) errors.push(`component transport peer not observed ${component.type}`);
      if (codeOssProcessId && component.type !== "code-oss" && PROCESS_BOUND_COMPONENTS.has(component.type) && component.processId !== codeOssProcessId && !(probe.ancestors ?? []).includes(codeOssProcessId)) errors.push(`component process is outside packaged app lineage ${component.type}`);
    }
  }
  for (const type of required) if (!componentTypes.has(type)) errors.push(`required component missing ${type}`);
  for (const type of probes.keys()) if (!componentTypes.has(type)) errors.push(`unregistered runner component probe ${type}`);
  exactKeys(attestation.negativeOracleEndpoint, ["componentType", "path"], "negative oracle endpoint", errors);
  const oracleEndpoint = attestation.negativeOracleEndpoint;
  const oracleComponent = declaredComponents.get(oracleEndpoint?.componentType);
  const oracleProbe = probes.get(oracleEndpoint?.componentType);
  const expectedOracleComponent = context.expectedNegativeOracleComponent;
  const expectedOracleEndpointPath = context.expectedNegativeOracleEndpointPath;
  if (!oracleComponent
    || !oracleProbe
    || oracleProbe.alive !== true
    || !required.includes(oracleEndpoint.componentType)
    || oracleEndpoint.componentType !== expectedOracleComponent
    || !oracleEndpoint.path
    || !isAbsolute(oracleEndpoint.path)
    || resolve(oracleEndpoint.path) !== resolve(expectedOracleEndpointPath ?? "")
    || !pathWithin(oracleEndpoint.path, context.gateDirectory)
    || !String(oracleProbe.unixSockets ?? "").includes(oracleEndpoint.path)) errors.push("negative oracle endpoint is not an OS-observed socket owned by a live required component");
  if (!oracleProbe || oracleProbe.runtimeLedgerOwned !== true) errors.push("negative oracle ledger is not OS-observed as open by the selected live component");
  return { errors, correlations: attestation.correlations };
}

export function expectedMatchesObserved(expected, observed) {
  if (Object.is(expected, observed)) return true;
  if (Array.isArray(expected)) {
    return Array.isArray(observed) && expected.length === observed.length && expected.every((item, index) => expectedMatchesObserved(item, observed[index]));
  }
  if (expected && typeof expected === "object") {
    if (!observed || typeof observed !== "object" || Array.isArray(observed)) return false;
    const expectedKeys = Object.keys(expected);
    const observedKeys = Object.keys(observed);
    return expectedKeys.length === observedKeys.length
      && expectedKeys.every((key) => Object.prototype.hasOwnProperty.call(observed, key) && expectedMatchesObserved(expected[key], observed[key]));
  }
  return false;
}

function hasSubstantiveExpectation(value) {
  if (Array.isArray(value)) return value.length > 0 && value.every(hasSubstantiveExpectation);
  if (value && typeof value === "object") {
    const values = Object.values(value);
    return values.length > 0 && values.every(hasSubstantiveExpectation);
  }
  return value !== undefined;
}

export function validateNegativeObservation({ observation, context, entry, registry, correlations, expectedCaseIds: cases, nativeMatched = [] }) {
  const errors = [];
  exactKeys(observation, ["schemaVersion", "producer", "runId", "gateId", "challenge", "recordedAt", "appSha256", "registrySha256", "oracleSha256", "correlations", "assertions"], "negative observation", errors);
  if (observation.schemaVersion !== 1 || observation.runId !== context.runId || observation.gateId !== entry.automaticTestId || observation.challenge !== context.challenge) errors.push("negative observation identity mismatch");
  if (observation.producer !== "qdevbot-native-release-harness") errors.push("negative observation producer mismatch");
  if (observation.appSha256 !== context.appSha256 || observation.registrySha256 !== context.registrySha256) errors.push("negative observation build mismatch");
  if (observation.oracleSha256 !== sha256Text(entry.negativeOracle)) errors.push("negative oracle relevance hash mismatch");
  if (!sameCorrelations(observation.correlations, correlations)) errors.push("negative observation correlation mismatch");
  const time = Date.parse(observation.recordedAt);
  if (!Number.isFinite(time) || time < context.startedAtMs || time > context.finishedAtMs + 5000) errors.push("negative observation stale or future");
  const expectedNegative = `NEG-${entry.requirementId}`;
  if (!cases.includes(expectedNegative)) errors.push("native negative case missing");
  const nativeNegative = nativeMatched.filter((item) => item.caseId === expectedNegative);
  if (nativeNegative.length !== 1 || nativeNegative[0]?.status !== "passed") errors.push("negative observation is not bound to one passed native negative case");
  exactKeys(observation.correlations, ["projectId", "experimentId", "sessionId", "requestId", "operationId", "eventId"], "negative correlations", errors);
  if (!Array.isArray(observation.assertions) || observation.assertions.length !== 1) errors.push("negative assertions must contain exactly one gate oracle");
  for (const assertion of observation.assertions ?? []) {
    exactKeys(assertion, ["caseId", "oracleSha256", "expected", "observed", "passed", "evidence"], "negative assertion", errors);
    exactKeys(assertion.expected, ["oracleSha256", "value"], "negative expected contract", errors);
    exactKeys(assertion.observed, ["oracleSha256", "value"], "negative observed contract", errors);
    const approvedOracleSha256 = sha256Text(entry.negativeOracle);
    const registeredExpected = registry?.negativeExpectedByRequirement?.[entry.requirementId] ?? entry.negativeExpected;
    const contractBound = assertion.expected?.oracleSha256 === approvedOracleSha256
      && assertion.observed?.oracleSha256 === approvedOracleSha256
      && hasSubstantiveExpectation(registeredExpected)
      && expectedMatchesObserved(assertion.expected?.value, registeredExpected)
      && expectedMatchesObserved(registeredExpected, assertion.expected?.value);
    const oraclePassed = contractBound && expectedMatchesObserved(assertion.expected, assertion.observed);
    if (assertion.caseId !== expectedNegative || assertion.oracleSha256 !== sha256Text(entry.negativeOracle) || assertion.passed !== oraclePassed || oraclePassed !== true || assertion.expected === undefined || assertion.observed === undefined) errors.push("negative assertion invalid or expected/observed mismatch");
    if (!Array.isArray(assertion.evidence) || assertion.evidence.length === 0) errors.push("negative assertion evidence missing");
    for (const artifact of assertion.evidence ?? []) {
      exactKeys(artifact, ["path", "sha256", "mediaType"], "negative evidence", errors);
      if (!artifact.path || !existsSync(artifact.path) || sha256Path(artifact.path) !== artifact.sha256) errors.push("negative evidence hash/path mismatch");
      if (!isAbsolute(artifact.path) || (context.gateDirectory && !pathWithin(artifact.path, context.gateDirectory))) errors.push("negative evidence outside gate directory");
      if (!artifact.mediaType) errors.push("negative evidence mediaType missing");
    }
  }
  return errors;
}

export function validateManualRunMetadata({ manualText, context }) {
  const errors = [];
  const fields = Object.fromEntries([...manualText.matchAll(/^- ([^:]+):[ \t]*(.*)$/gm)].map((match) => [match[1], match[2].trim()]));
  for (const field of ["Build path", "App SHA-256", "Git commit", "Registry schema/version", "macOS / architecture / VM image", "UTC start/end", "Tester", "Evidence root", "Station/simulator revision"]) {
    if (!fields[field]) errors.push(`manual run metadata missing ${field}`);
  }
  const clean = (value) => value?.replace(/^`|`$/g, "");
  if (clean(fields["Build path"]) && (!context.appPath || resolve(clean(fields["Build path"])) !== resolve(context.appPath))) errors.push("manual build path mismatch");
  if (clean(fields["App SHA-256"]) && clean(fields["App SHA-256"]) !== context.appSha256) errors.push("manual app hash mismatch");
  if (clean(fields["Git commit"]) && clean(fields["Git commit"]) !== context.gitCommit) errors.push("manual git commit mismatch");
  if (clean(fields["Registry schema/version"]) && clean(fields["Registry schema/version"]) !== `${context.registryVersion}/${context.registrySha256}`) errors.push("manual registry mismatch");
  if (clean(fields["Evidence root"]) && !clean(fields["Evidence root"]).includes(context.runId)) errors.push("manual run ID mismatch");
  const times = clean(fields["UTC start/end"])?.split("/").map((item) => Date.parse(item.trim()));
  if (times && (times.length !== 2 || times.some((time) => !Number.isFinite(time)))) errors.push("manual UTC start/end invalid");
  return errors;
}

export function validateManualEvidence({ manualText, registry, context, automaticResults }) {
  const errors = [];
  const sections = manualSections(manualText);
  for (const entry of registry.uiRequirements) {
    const section = sections.get(entry.manualTestId);
    if (!section) continue;
    const evidenceMatch = section.match(/\*\*Evidence path:\*\*\s+`([^`]+)`/);
    if (!evidenceMatch) {
      errors.push(`${entry.manualTestId}: invalid evidence path`);
      continue;
    }
    const directory = resolve(context.releaseRoot, evidenceMatch[1]);
    if (!pathWithin(directory, context.releaseRoot)) {
      errors.push(`${entry.manualTestId}: evidence escapes release root`);
      continue;
    }
    const resultPath = resolve(directory, "manual-result.json");
    if (!existsSync(resultPath)) {
      errors.push(`${entry.manualTestId}: missing manual-result.json`);
      continue;
    }
    let result;
    try { result = JSON.parse(readFileSync(resultPath, "utf8")); }
    catch (error) { errors.push(`${entry.manualTestId}: invalid manual-result.json (${error.message})`); continue; }
    const schemaErrors = context.artifactSchemas?.validate("manualResult", result) ?? ["manualResult schema validator unavailable"];
    if (schemaErrors.length) {
      for (const error of schemaErrors) errors.push(`${entry.manualTestId}: ${error}`);
      continue;
    }
    exactKeys(result, ["schemaVersion", "runId", "manualTestId", "automaticTestId", "recordedAt", "tester", "appSha256", "registrySha256", "correlations", "cases", "artifacts"], `${entry.manualTestId} result`, errors);
    const automatic = automaticResults.get(entry.automaticTestId);
    if (result.schemaVersion !== 1 || result.runId !== context.runId || result.manualTestId !== entry.manualTestId || result.automaticTestId !== entry.automaticTestId) errors.push(`${entry.manualTestId}: identity mismatch`);
    if (result.appSha256 !== context.appSha256 || result.registrySha256 !== context.registrySha256) errors.push(`${entry.manualTestId}: build mismatch`);
    if (!automatic || !sameCorrelations(result.correlations, automatic.correlations)) errors.push(`${entry.manualTestId}: automatic correlation mismatch`);
    const recordedAt = Date.parse(result.recordedAt);
    if (!Number.isFinite(recordedAt) || recordedAt < context.startedAtMs || recordedAt > Date.now() + 5000) errors.push(`${entry.manualTestId}: stale or future evidence`);
    const expected = entry.atomicAssertions.map(atomicCaseId);
    if (!Array.isArray(result.cases) || result.cases.length !== expected.length) errors.push(`${entry.manualTestId}: case count mismatch`);
    for (const caseId of expected) {
      const hits = (result.cases ?? []).filter((item) => item.caseId === caseId && item.passed === true);
      if (hits.length !== 1) errors.push(`${entry.manualTestId}: ${caseId} manual evidence count ${hits.length}`);
    }
    for (const item of result.cases ?? []) {
      exactKeys(item, ["caseId", "passed"], `${entry.manualTestId} case`, errors);
      if (!expected.includes(item.caseId)) errors.push(`${entry.manualTestId}: unregistered evidence case ${item.caseId}`);
    }
    if (!result.tester) errors.push(`${entry.manualTestId}: tester missing`);
    if (!Array.isArray(result.artifacts) || result.artifacts.length === 0) errors.push(`${entry.manualTestId}: artifacts missing`);
    for (const artifact of result.artifacts ?? []) {
      exactKeys(artifact, ["path", "sha256", "mediaType"], `${entry.manualTestId} artifact`, errors);
      if (!artifact.path || !isAbsolute(artifact.path) || !pathWithin(artifact.path, directory) || !existsSync(artifact.path) || sha256Path(artifact.path) !== artifact.sha256 || !artifact.mediaType) errors.push(`${entry.manualTestId}: artifact invalid`);
    }
  }
  return errors;
}
