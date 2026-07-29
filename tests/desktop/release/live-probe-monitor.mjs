import { sign as signRecord } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { fileURLToPath } from "node:url";
import { canonicalJson, probeRuntimeComponents, sha256File, sha256Text } from "./release-gate-lib.mjs";

const [attestationPath, outputPath, ackPath] = process.argv.slice(2);
const required = [attestationPath, outputPath, ackPath, process.env.QDEVBOT_RELEASE_RUN_ID, process.env.QDEVBOT_RELEASE_GATE_ID, process.env.QDEVBOT_RELEASE_CHALLENGE, process.env.QDEVBOT_RELEASE_RUNNER_PID, process.env.QDEVBOT_RELEASE_NEGATIVE_ORACLE_ENDPOINT, process.env.QDEVBOT_RELEASE_NEGATIVE_ORACLE_LEDGER, process.env.QDEVBOT_RELEASE_NEGATIVE_ORACLE_COMPONENT];
if (required.some((value) => !value)) throw new Error("live probe monitor requires attestation/output/ack paths and release identity");

let privateKey = "";
for await (const chunk of process.stdin) privateKey += chunk.toString("utf8");
if (!privateKey.includes("BEGIN PRIVATE KEY")) throw new Error("live probe monitor did not receive its runner-only signing key over the private pipe");

function queryNegativeOracle(endpointPath, request) {
  return new Promise((resolveResponse, rejectResponse) => {
    const socket = createConnection({ path: endpointPath });
    let payload = "";
    const timer = setTimeout(() => socket.destroy(new Error("negative oracle endpoint timeout")), 10_000);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.on("data", (chunk) => {
      payload += chunk;
      const newline = payload.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        socket.end();
        try { resolveResponse(JSON.parse(payload.slice(0, newline))); }
        catch (error) { rejectResponse(error); }
      }
    });
    socket.on("error", (error) => { clearTimeout(timer); rejectResponse(error); });
  });
}

const deadline = Date.now() + 190_000;
let attestation = null;
while (Date.now() < deadline) {
  if (existsSync(attestationPath)) {
    try {
      const candidate = JSON.parse(readFileSync(attestationPath, "utf8"));
      if (candidate.runId === process.env.QDEVBOT_RELEASE_RUN_ID
        && candidate.gateId === process.env.QDEVBOT_RELEASE_GATE_ID
        && candidate.challenge === process.env.QDEVBOT_RELEASE_CHALLENGE
        && candidate.appSha256 === process.env.QDEVBOT_RELEASE_APP_SHA256
        && candidate.registrySha256 === process.env.QDEVBOT_RELEASE_REGISTRY_SHA256
        && Array.isArray(candidate.components)) {
        attestation = candidate;
        break;
      }
    } catch {}
  }
  await new Promise((resolveWait) => setTimeout(resolveWait, 25));
}

if (!attestation) throw new Error("live probe monitor did not receive a matching attestation while the native runner was active");
const monitorPath = fileURLToPath(import.meta.url);
const probeOptions = { gateDirectory: process.env.QDEVBOT_RELEASE_GATE_DIRECTORY, runtimeLedgerPath: process.env.QDEVBOT_RELEASE_NEGATIVE_ORACLE_LEDGER };
const initialProbes = probeRuntimeComponents(attestation.components, probeOptions);
const endpoint = attestation.negativeOracleEndpoint;
if (endpoint?.path !== process.env.QDEVBOT_RELEASE_NEGATIVE_ORACLE_ENDPOINT
  || endpoint?.componentType !== process.env.QDEVBOT_RELEASE_NEGATIVE_ORACLE_COMPONENT) throw new Error("negative oracle endpoint does not match the runner-owned endpoint contract");
const endpointProbe = initialProbes.find((probe) => probe.type === endpoint?.componentType && probe.alive === true && String(probe.unixSockets ?? "").includes(endpoint.path));
if (!endpointProbe) throw new Error("negative oracle endpoint is not owned by a live attested component");
const negativeOracleResponse = await queryNegativeOracle(endpoint.path, {
  schemaVersion: 1,
  method: "release.negativeOracle",
  runId: attestation.runId,
  gateId: attestation.gateId,
  challenge: attestation.challenge,
  oracleId: `NEG-${attestation.gateId.replace(/^AUTO-/, "")}`,
  oracleSha256: sha256Text(process.env.QDEVBOT_RELEASE_NEGATIVE_ORACLE ?? ""),
  ledgerPath: process.env.QDEVBOT_RELEASE_NEGATIVE_ORACLE_LEDGER,
  correlations: attestation.correlations,
});
const probes = probeRuntimeComponents(attestation.components, probeOptions);
const finalOracleProbe = probes.find((probe) => probe.type === endpoint.componentType && probe.processId === endpointProbe.processId);
if (!finalOracleProbe || finalOracleProbe.alive !== true || finalOracleProbe.runtimeLedgerOwned !== true) throw new Error("selected runtime component did not retain ownership of the fixed negative-oracle ledger");
const unsignedRecord = {
  schemaVersion: 1,
  producer: "qdevbot-release-live-probe-monitor",
  runId: process.env.QDEVBOT_RELEASE_RUN_ID,
  gateId: process.env.QDEVBOT_RELEASE_GATE_ID,
  challenge: process.env.QDEVBOT_RELEASE_CHALLENGE,
  appSha256: process.env.QDEVBOT_RELEASE_APP_SHA256,
  registrySha256: process.env.QDEVBOT_RELEASE_REGISTRY_SHA256,
  attestationSha256: sha256File(attestationPath),
  monitorSha256: sha256File(monitorPath),
  releaseRunnerProcessId: Number(process.env.QDEVBOT_RELEASE_RUNNER_PID),
  recordedAt: new Date().toISOString(),
  probes,
  negativeOracleResponse,
};
const record = {
  ...unsignedRecord,
  signature: signRecord(null, Buffer.from(canonicalJson(unsignedRecord), "utf8"), privateKey).toString("base64"),
};
writeFileSync(outputPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
writeFileSync(ackPath, `${JSON.stringify({
  producer: record.producer,
  runId: record.runId,
  gateId: record.gateId,
  challenge: record.challenge,
  monitorSha256: record.monitorSha256,
  recordedAt: record.recordedAt,
}, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
