import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export type Correlations = {
  projectId: string;
  experimentId: string;
  sessionId: string;
  requestId: string;
  operationId: string;
  eventId: string;
};

export type RuntimeComponent = {
  type: string;
  path: string;
  version: string;
  processId: number;
  transportPeer: string;
};

export type SurfaceObservation = {
  requirementId: string;
  route: string;
  landmark: string;
  observedWindowUrl: string;
  locatorCount: number;
  visible: boolean;
  appProcessId: number;
  playwrightTestId: string;
  recordedAt: string;
};

export type EvidenceObservation = {
  route: string;
  landmark: string;
  correlations: Correlations;
  components: RuntimeComponent[];
  negativeOracleEndpoint: { componentType: string; path: string };
  surfaces?: SurfaceObservation[];
  cleanMacMatrix?: Array<{
    caseId: string;
    imageId: string;
    macOS: string;
    arch: string;
    hostMachineIdHash: string;
    virtualizationProvider: string;
    providerRunId: string;
    appSha256: string;
    sourceSnapshotSha256: string;
    quarantinePresent: boolean;
    gatekeeperAssessment: string;
    runtimeProvenancePath: string;
    runtimeProvenanceSha256: string;
    childResultPath: string;
    childResultSha256: string;
    recordedAt: string;
    challengeResponseHash: string;
  }>;
  negative: {
    artifacts: Array<{ path: string; mediaType: string }>;
  };
};

const sha256Buffer = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");

function sha256Path(path: string): string {
  const stat = statSync(path);
  if (stat.isFile()) return sha256Buffer(readFileSync(path));
  const entries: string[] = [];
  const walk = (directory: string, prefix = "") => {
    for (const name of readdirSync(directory).sort()) {
      const child = resolve(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      const childStat = statSync(child);
      if (childStat.isDirectory()) walk(child, relative);
      else if (childStat.isFile()) entries.push(`${relative}\0${sha256Buffer(readFileSync(child))}`);
    }
  };
  walk(path);
  return sha256Buffer(entries.join("\n"));
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required by the native release harness`);
  return value;
}

function waitForLiveProbeAck(): void {
  const ackPath = resolve(requireEnv("QDEVBOT_RELEASE_LIVE_PROBE_ACK_PATH"));
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (existsSync(ackPath)) {
      const ack = JSON.parse(readFileSync(ackPath, "utf8")) as Record<string, unknown>;
      if (ack.producer === "qdevbot-release-live-probe-monitor"
        && ack.runId === process.env.QDEVBOT_RELEASE_RUN_ID
        && ack.gateId === process.env.QDEVBOT_RELEASE_GATE_ID
        && ack.challenge === process.env.QDEVBOT_RELEASE_CHALLENGE) return;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  }
  throw new Error("runner-owned live component probe did not acknowledge evidence before native teardown");
}

export function recordReleaseEvidence(observation: EvidenceObservation): void {
  const runId = requireEnv("QDEVBOT_RELEASE_RUN_ID");
  const gateId = requireEnv("QDEVBOT_RELEASE_GATE_ID");
  const challenge = requireEnv("QDEVBOT_RELEASE_CHALLENGE");
  const appSha256 = requireEnv("QDEVBOT_RELEASE_APP_SHA256");
  const registrySha256 = requireEnv("QDEVBOT_RELEASE_REGISTRY_SHA256");
  const recordedAt = new Date().toISOString();
  const components = observation.components.map((component) => {
    const path = resolve(component.path);
    const sha256 = sha256Path(path);
    return {
      ...component,
      path,
      sha256,
      version: `sha256:${sha256}`,
      challengeResponseHash: sha256Buffer(`${challenge}:${component.type}:${path}:${sha256}:${component.transportPeer}`),
    };
  });
  const common = { schemaVersion: 1, producer: "qdevbot-native-release-harness", runId, gateId, challenge, recordedAt, appSha256, registrySha256 };
  writeFileSync(requireEnv("QDEVBOT_RELEASE_ATTESTATION_PATH"), `${JSON.stringify({
    ...common,
    route: observation.route,
    landmark: observation.landmark,
    correlations: observation.correlations,
    components,
    negativeOracleEndpoint: observation.negativeOracleEndpoint,
    surfaces: observation.surfaces ?? [],
    ...(observation.cleanMacMatrix ? { cleanMacMatrix: observation.cleanMacMatrix } : {}),
  }, null, 2)}\n`);
  const requirementId = gateId.replace(/^AUTO-/, "");
  const oracleSha256 = sha256Buffer(requireEnv("QDEVBOT_RELEASE_NEGATIVE_ORACLE"));
  writeFileSync(requireEnv("QDEVBOT_RELEASE_NEGATIVE_PATH"), `${JSON.stringify({
    ...common,
    oracleSha256,
    correlations: observation.correlations,
    assertions: [{
      caseId: `NEG-${requirementId}`,
      oracleSha256,
      evidence: observation.negative.artifacts.map((artifact) => ({
        path: resolve(artifact.path),
        sha256: sha256Path(resolve(artifact.path)),
        mediaType: artifact.mediaType,
      })),
    }],
  }, null, 2)}\n`);
  waitForLiveProbeAck();
}
