import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { canonicalJson, expectedMatchesObserved, sha256Path, sha256Text } from "./release-gate-lib.mjs";

function pathWithin(path, root) {
  const suffix = relative(resolve(root), resolve(path));
  return suffix === "" || (!suffix.startsWith("..") && !isAbsolute(suffix));
}

function exactKeys(value, keys) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const actual = Object.keys(value).sort();
  return JSON.stringify(actual) === JSON.stringify([...keys].sort());
}

export function evaluateNegativeOracleProbe({ rawObservation, entry, registry, context, attestation }) {
  const errors = [];
  const expected = registry.negativeExpectedByRequirement?.[entry.requirementId];
  const rawAssertion = Array.isArray(rawObservation?.assertions) && rawObservation.assertions.length === 1 ? rawObservation.assertions[0] : null;
  if (!Array.isArray(rawAssertion?.evidence) || rawAssertion.evidence.length === 0) errors.push("negative oracle supporting evidence is missing");
  const record = context.liveProbeRecord?.negativeOracleResponse;
  if (!record) return { errors: [...errors, "runner monitor did not capture a runtime negative oracle response over the owned socket"], observedValue: null };
  const fields = ["schemaVersion", "producer", "runId", "gateId", "challenge", "appSha256", "registrySha256", "oracleId", "oracleSha256", "correlations", "producerComponent", "producerProcessId", "recordedAt", "value", "checks"];
  if (!exactKeys(record, fields)) errors.push("runtime negative oracle record fields invalid");
  if (record.schemaVersion !== 1
    || record.producer !== "qdevbot-runtime-negative-oracle"
    || record.runId !== context.runId
    || record.gateId !== entry.automaticTestId
    || record.challenge !== context.challenge
    || record.appSha256 !== context.appSha256
    || record.registrySha256 !== context.registrySha256
    || record.oracleId !== `NEG-${entry.requirementId}`
    || record.oracleSha256 !== sha256Text(entry.negativeOracle)) errors.push("runtime negative oracle identity mismatch");
  if (JSON.stringify(record.correlations) !== JSON.stringify(attestation?.correlations)) errors.push("runtime negative oracle correlation mismatch");
  const recordedAt = Date.parse(record.recordedAt);
  if (!Number.isFinite(recordedAt) || recordedAt < context.startedAtMs || recordedAt > context.finishedAtMs + 5000) errors.push("runtime negative oracle timestamp invalid");
  const component = (attestation?.components ?? []).find((item) => item.type === record.producerComponent && item.processId === record.producerProcessId);
  const probe = (context.componentProbes ?? []).find((item) => item.type === record.producerComponent && item.processId === record.producerProcessId && item.alive === true);
  if (!component
    || !probe
    || record.producerComponent !== context.expectedNegativeOracleComponent
    || attestation?.negativeOracleEndpoint?.componentType !== context.expectedNegativeOracleComponent
    || resolve(attestation?.negativeOracleEndpoint?.path ?? "") !== resolve(context.expectedNegativeOracleEndpointPath ?? "")
    || !(registry.requiredComponentsByLayer[entry.layer] ?? []).includes(record.producerComponent)) errors.push("runtime negative oracle producer is not the runner-selected live attested component");
  if (!expectedMatchesObserved(expected, record.value) || !expectedMatchesObserved(record.value, expected)) errors.push("runtime negative oracle value does not match the registered expectation");
  if (!Array.isArray(record.checks) || record.checks.length !== 1) errors.push("runtime negative oracle must contain the one registry-owned gate check");
  for (const check of record.checks ?? []) {
    if (!exactKeys(check, ["checkId", "expected", "observed", "passed", "sourcePath", "sourceSha256"])) {
      errors.push("runtime negative oracle check fields invalid");
      continue;
    }
    const sourceValid = check.sourcePath
      && isAbsolute(check.sourcePath)
      && resolve(check.sourcePath) === resolve(context.expectedNegativeOracleLedgerPath ?? "")
      && pathWithin(check.sourcePath, context.gateDirectory)
      && existsSync(check.sourcePath)
      && pathWithin(realpathSync(check.sourcePath), realpathSync(context.gateDirectory))
      && sha256Path(check.sourcePath) === check.sourceSha256;
    if (!sourceValid) {
      errors.push(`runtime negative oracle check source invalid ${check.checkId ?? "unknown"}`);
      continue;
    }
    const supportingEvidence = rawAssertion.evidence.filter((item) => item.path === check.sourcePath && item.sha256 === check.sourceSha256 && item.mediaType === "application/json");
    if (supportingEvidence.length !== 1) errors.push(`runtime negative oracle ledger is not bound to exactly one native evidence artifact ${check.checkId ?? "unknown"}`);
    let ledger = null;
    try { ledger = JSON.parse(readFileSync(check.sourcePath, "utf8")); }
    catch { errors.push(`runtime negative oracle ledger is not valid JSON ${check.checkId ?? "unknown"}`); }
    const ledgerFields = ["schemaVersion", "producer", "runId", "gateId", "challenge", "oracleId", "oracleSha256", "producerComponent", "correlations", "entries"];
    if (!exactKeys(ledger, ledgerFields)
      || ledger.schemaVersion !== 1
      || ledger.producer !== "qdevbot-runtime-ledger"
      || ledger.runId !== context.runId
      || ledger.gateId !== entry.automaticTestId
      || ledger.challenge !== context.challenge
      || ledger.oracleId !== expected?.oracleId
      || ledger.oracleSha256 !== sha256Text(entry.negativeOracle)
      || ledger.producerComponent !== record.producerComponent
      || JSON.stringify(ledger.correlations) !== JSON.stringify(attestation?.correlations)
      || !Array.isArray(ledger.entries)
      || ledger.entries.length !== 1) errors.push(`runtime negative oracle ledger identity or cardinality invalid ${check.checkId ?? "unknown"}`);
    const ledgerEntry = ledger?.entries?.[0];
    const ledgerEntryFields = ["sequence", "eventId", "checkId", "expected", "observed", "previousHash", "entryHash"];
    const unsignedLedgerEntry = ledgerEntry && typeof ledgerEntry === "object" ? Object.fromEntries(Object.entries(ledgerEntry).filter(([key]) => key !== "entryHash")) : null;
    const ledgerEntryValid = exactKeys(ledgerEntry, ledgerEntryFields)
      && ledgerEntry.sequence === 1
      && ledgerEntry.eventId === attestation?.correlations?.eventId
      && ledgerEntry.checkId === expected?.oracleId
      && ledgerEntry.previousHash === "0".repeat(64)
      && ledgerEntry.entryHash === sha256Text(canonicalJson(unsignedLedgerEntry))
      && expectedMatchesObserved(ledgerEntry.expected, expected)
      && expectedMatchesObserved(expected, ledgerEntry.expected)
      && expectedMatchesObserved(ledgerEntry.observed, expected)
      && expectedMatchesObserved(expected, ledgerEntry.observed);
    if (!ledgerEntryValid) errors.push(`runtime negative oracle ledger entry invalid ${check.checkId ?? "unknown"}`);
    const registeredCheck = check.checkId === expected?.oracleId
      && expectedMatchesObserved(check.expected, expected)
      && expectedMatchesObserved(expected, check.expected);
    const recomputed = registeredCheck
      && ledgerEntryValid
      && expectedMatchesObserved(check.expected, check.observed)
      && expectedMatchesObserved(check.observed, check.expected)
      && expectedMatchesObserved(check.observed, ledgerEntry.observed)
      && expectedMatchesObserved(record.value, ledgerEntry.observed);
    if (check.passed !== recomputed || recomputed !== true) errors.push(`runtime negative oracle check failed ${check.checkId ?? "unknown"}`);
  }
  return { errors, observedValue: record.value };
}
