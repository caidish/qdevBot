import {
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  DesktopMcpEndpoint,
  DesktopLibraryAction,
  DesktopStationControlDescriptorV1,
  DesktopStationDriverProbeEvidence,
  DesktopStationDriverProbeReceipt,
  DesktopStationDriverExecutionAuthorization,
  DesktopStationDriverExecutionAuthorizationReceipt,
  DesktopStationLibraryDriver,
  DesktopStationLibraryPackageDriver,
  DesktopStationPromotionEvidence,
  DesktopStationSummary,
} from "./contract.js";
import {
  SIMULATED_STATION_DRIVER_FILENAME,
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  simulatedStationControlDescriptor,
} from "./simulated-station-provider.js";
import type { DesktopImportedDriverCandidate } from "./station-import-preparation-service.js";
import { applyPrivateMode, fsyncDirectory, fsyncFile, renameReplaceSync } from "./platform-filesystem.js";

export interface DesktopFrozenDriverSource {
  relativePath: string;
  path: string;
  sha256: string;
}

export interface DesktopStationRecord extends DesktopStationSummary {
  controlDescriptorPath?: string;
  driverSources?: DesktopFrozenDriverSource[];
  /** Static, non-executed candidates captured with an imported station.yaml.
   * They are never execution authority; the Assistant must still stage and
   * receive an explicit local review before promotion. */
  importedDriverCandidates?: DesktopImportedDriverCandidate[];
  importedAt: string;
  endpoint?: Omit<DesktopMcpEndpoint, "headers">;
  /** Host-authenticated internal trust record; never exposed in Station summaries. */
  driverProbeReceipt?: DesktopStationDriverProbeReceipt;
  /** Host-authenticated execution authorization; MAC is not exposed in Station summaries. */
  driverExecutionAuthorizationReceipt?: DesktopStationDriverExecutionAuthorizationReceipt;
}

export interface DesktopStationSnapshot {
  snapshotId: string;
  stationId: string;
  profilePath: string;
  manifestPath: string;
  profileHash: string;
  controlDescriptorPath: string;
  controlDescriptorHash: string;
  safetyProvider: { providerId: string; providerRevision: string };
  driverSources: DesktopFrozenDriverSource[];
  packageDrivers?: DesktopStationLibraryPackageDriver[];
  interpreter: string;
  dependencies: string[];
  endpoint: Omit<DesktopMcpEndpoint, "headers">;
  createdAt: string;
  executionTrustStatus: "authorized" | "bundled-pinned";
  stationRevisionId?: string;
  stationRevisionManifestSha256?: string;
  runtimeFingerprintHash?: string;
  driverExecutionAuthorization?: DesktopStationDriverExecutionAuthorization;
  driverExecutionAuthorizationReceipt?: DesktopStationDriverExecutionAuthorizationReceipt;
}

export interface PersistValidatedStationInput {
  name: string;
  stationYaml: string;
  stationType: DesktopStationSummary["stationType"];
  origin?: DesktopStationSummary["origin"];
  controlReadiness: DesktopStationSummary["controlReadiness"];
  controlDescriptor?: DesktopStationControlDescriptorV1;
  driverSources?: Array<{ relativePath: string; source: string }>;
  importedDriverCandidates?: DesktopImportedDriverCandidate[];
  endpoint?: Omit<DesktopMcpEndpoint, "headers">;
}

export interface PersistPromotedStationInput extends PersistValidatedStationInput {
  stationRevisionId: string;
  stationRevisionManifestSha256: string;
  runtimeFingerprintHash: string;
  drivers: DesktopStationLibraryDriver[];
  packageDrivers?: DesktopStationLibraryPackageDriver[];
  promotion: DesktopStationPromotionEvidence;
  driverExecutionAuthorization?: DesktopStationDriverExecutionAuthorization;
  driverExecutionAuthorizationReceipt?: DesktopStationDriverExecutionAuthorizationReceipt;
}

export interface PersistStationDriverProbeInput {
  stationId: string;
  stationRevisionId: string;
  stationRevisionManifestSha256: string;
  runtimeFingerprintHash: string;
  evidence: DesktopStationDriverProbeEvidence;
  receipt: DesktopStationDriverProbeReceipt;
}

export type DesktopStationDriverProbeReceiptVerifier = (
  evidence: DesktopStationDriverProbeEvidence,
  receipt: DesktopStationDriverProbeReceipt,
) => boolean;

export type DesktopStationDriverProbeRuntimeVerifier = (
  station: Readonly<DesktopStationRecord>,
) => boolean;

export type DesktopStationDriverExecutionAuthorizationReceiptVerifier = (
  authorization: DesktopStationDriverExecutionAuthorization,
  receipt: DesktopStationDriverExecutionAuthorizationReceipt,
) => boolean;

export type DesktopStationDriverExecutionAuthorizationRuntimeVerifier = (
  station: Readonly<DesktopStationRecord>,
) => boolean;

export interface DesktopStationRegistryOptions {
  driverProbeReceiptVerifier?: DesktopStationDriverProbeReceiptVerifier;
  driverProbeRuntimeVerifier?: DesktopStationDriverProbeRuntimeVerifier;
  driverExecutionAuthorizationReceiptVerifier?: DesktopStationDriverExecutionAuthorizationReceiptVerifier;
  driverExecutionAuthorizationRuntimeVerifier?: DesktopStationDriverExecutionAuthorizationRuntimeVerifier;
  faultInjector?: (stage:
    | "before-promoted-station-publish"
    | "after-promoted-station-claim"
    | "after-promoted-station-reserve"
    | "after-promoted-station-publish"
    | "before-driver-probe-evidence-publish") => void;
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const STATION_ORIGINS = new Set<NonNullable<DesktopStationSummary["origin"]>>([
  "import", "legacy-create", "promotion", "simulated", "remote-endpoint",
]);
const STATION_ID_PATTERN = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|qdst_[a-f0-9]{64})$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DRIVER_PROBE_FAILURE_CODES = new Set([
  "sandbox-unavailable", "sandbox-attestation-failed", "sandbox-self-test-failed", "runtime-mismatch",
  "revision-mismatch", "driver-integrity-failed", "driver-import-failed", "driver-probe-timeout", "driver-probe-protocol",
]);
const DRIVER_RESULT_FAILURE_CODES = new Set([...DRIVER_PROBE_FAILURE_CODES]
  .filter((code) => code !== "runtime-mismatch" && code !== "revision-mismatch"));
const PUBLICATION_TRANSACTION_SUFFIX = ".publish";

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Station authority contains an unsupported value.");
  return encoded;
}

/**
 * Stable projection of every immutable Library field whose mutation must
 * invalidate an observed driver probe. Runtime status, health, probeStatus and
 * filesystem paths are deliberately excluded because they change independently
 * or are revalidated from their content-addressed counterparts.
 */
export function stationDriverProbeAuthorityHash(record: DesktopStationRecord): string {
  const promotion = record.promotion ? {
    schemaVersion: record.promotion.schemaVersion,
    stationId: record.promotion.stationId,
    stationRevisionId: record.promotion.stationRevisionId,
    manifestSha256: record.promotion.manifestSha256,
    runtimeFingerprintHash: record.promotion.runtimeFingerprintHash,
    qcodesValidatedHash: record.promotion.qcodesValidatedHash,
    providerResolved: record.promotion.providerResolved,
    userDriverCodeExecuted: record.promotion.userDriverCodeExecuted,
    ...(record.promotion.schemaVersion === "qdevbot.station-promotion/2" ? {
      executionTrustStatus: record.promotion.executionTrustStatus,
      executionAuthorizationId: record.promotion.executionAuthorizationId,
      executionAuthoritySha256: record.promotion.executionAuthoritySha256,
    } : {}),
  } : undefined;
  return hashText(JSON.stringify({
    schemaVersion: "qdevbot.station-driver-probe-authority/2",
    stationId: record.stationId,
    stationType: record.stationType,
    profileHash: record.profileHash,
    stationRevisionId: record.stationRevisionId,
    stationRevisionManifestSha256: record.stationRevisionManifestSha256,
    runtimeFingerprintHash: record.runtimeFingerprintHash,
    controlDescriptorHash: record.controlDescriptorHash,
    safetyProvider: record.safetyProvider,
    drivers: (record.drivers ?? []).map(({ probeStatus: _probeStatus, ...driver }) => driver),
    ...((record.packageDrivers?.length ?? 0) > 0 ? {
      packageDrivers: record.packageDrivers!.map(({ probeStatus: _probeStatus, ...driver }) => driver),
    } : {}),
    driverSources: (record.driverSources ?? []).map(({ relativePath, sha256 }) => ({ relativePath, sha256 })),
    promotion,
  }));
}

function hashFile(path: string): string {
  const status = lstatSync(path);
  if (!status.isFile() || status.isSymbolicLink() || status.nlink !== 1 || status.size > 16 * 1024 * 1024) {
    throw new Error("Station registry artifact is unsafe or invalid.");
  }
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}



function descriptorIdentity(descriptor: DesktopStationControlDescriptorV1) {
  return {
    providerId: descriptor.safetyProvider.providerId,
    providerRevision: descriptor.safetyProvider.providerRevision,
  };
}

function safeDriverRelativePath(relativePath: string): string {
  if (!/^[a-zA-Z0-9_.-]+$/.test(relativePath) || relativePath === "." || relativePath === "..") {
    throw new Error(`Unsafe Station driver source path: ${relativePath}`);
  }
  return relativePath;
}

function exactObjectKeys(value: object, required: string[], optional: string[] = []): boolean {
  const keys = Object.keys(value);
  return required.every((key) => keys.includes(key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}

function assertDriverProbeEvidence(evidence: DesktopStationDriverProbeEvidence): void {
  const required = [
    "schemaVersion", "probeId", "stationId", "stationRevisionId", "manifestSha256", "runtimeFingerprintHash",
    "stationAuthoritySha256",
    "status", "drivers", "startedAt", "completedAt", "userDriverCodeExecuted", "trustedImportCompletion", "instrumentInstantiated",
    "connectivityChecked", "networkAccessAllowed", "deviceAccessAllowed", "subprocessAllowed",
  ];
  if (
    !evidence || typeof evidence !== "object" || !exactObjectKeys(evidence, required, ["sandbox", "failureCode"]) ||
    !["qdevbot.station-driver-probe/2", "qdevbot.station-driver-probe/3"].includes(evidence.schemaVersion) ||
    !UUID_PATTERN.test(evidence.probeId) ||
    !STATION_ID_PATTERN.test(evidence.stationId) || !SHA256_PATTERN.test(evidence.stationRevisionId) ||
    !SHA256_PATTERN.test(evidence.manifestSha256) || !SHA256_PATTERN.test(evidence.runtimeFingerprintHash) ||
    !SHA256_PATTERN.test(evidence.stationAuthoritySha256) ||
    !["observed", "failed"].includes(evidence.status) || !Array.isArray(evidence.drivers) || evidence.drivers.length === 0 ||
    !Number.isFinite(Date.parse(evidence.startedAt)) || !Number.isFinite(Date.parse(evidence.completedAt)) ||
    Date.parse(evidence.completedAt) < Date.parse(evidence.startedAt) ||
    typeof evidence.userDriverCodeExecuted !== "boolean" || evidence.trustedImportCompletion !== false ||
    evidence.instrumentInstantiated !== false ||
    evidence.connectivityChecked !== false || evidence.networkAccessAllowed !== false ||
    evidence.deviceAccessAllowed !== false || evidence.subprocessAllowed !== false ||
    (evidence.failureCode !== undefined && !DRIVER_PROBE_FAILURE_CODES.has(evidence.failureCode))
  ) throw new Error("Station driver probe evidence is invalid or contains a forbidden claim.");
  const packageResults = evidence.drivers.filter((result) => result.artifactKind === "installed-package");
  if (
    (evidence.schemaVersion === "qdevbot.station-driver-probe/2" && packageResults.length > 0) ||
    (evidence.schemaVersion === "qdevbot.station-driver-probe/3" && packageResults.length === 0)
  ) throw new Error("Station driver probe evidence version does not match its driver artifacts.");
  if (evidence.sandbox) {
    const sandbox = evidence.sandbox;
    const providerIdentityValid = sandbox.providerId === "qdevbot.macos-seatbelt"
      ? sandbox.policyRevision === "qdevbot.macos-seatbelt/1" &&
        sandbox.sandboxExecutablePath === "/usr/bin/sandbox-exec"
      : sandbox.providerId === "qdevbot.windows-appcontainer-job" &&
        sandbox.policyRevision === "qdevbot.windows-appcontainer-job/4" &&
        /(?:^|[\\/])qdevbot-windows-sandbox-host\.exe$/i.test(sandbox.sandboxExecutablePath);
    if (
      !exactObjectKeys(sandbox, [
        "schemaVersion", "providerId", "policyRevision", "sandboxExecutablePath", "sandboxExecutableSha256",
        "profileSha256", "workerSha256", "runtimeFingerprintHash", "selfTestHash", "verifiedAt",
      ]) || sandbox.schemaVersion !== "qdevbot.driver-probe-sandbox-attestation/1" || !providerIdentityValid ||
      sandbox.runtimeFingerprintHash !== evidence.runtimeFingerprintHash ||
      ![sandbox.sandboxExecutableSha256, sandbox.profileSha256, sandbox.workerSha256, sandbox.runtimeFingerprintHash, sandbox.selfTestHash]
        .every((value) => SHA256_PATTERN.test(value)) ||
      !Number.isFinite(Date.parse(sandbox.verifiedAt)) || Date.parse(sandbox.verifiedAt) > Date.parse(evidence.completedAt)
    ) throw new Error("Station driver probe sandbox evidence is invalid.");
  }
  for (const result of evidence.drivers) {
    const commonInvalid = !result || typeof result !== "object" ||
      !SHA256_PATTERN.test(result.driverRevisionId) ||
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}(?:\.[A-Za-z_][A-Za-z0-9_]{0,127}){0,15}$/.test(result.moduleName) ||
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(result.className) ||
      !["verified", "failed"].includes(result.staticInspection) ||
      !["not-run", "clean-exit", "nonzero-exit", "timeout", "protocol-violation"].includes(result.sandboxObservation) ||
      !["observed", "failed"].includes(result.status) || !Number.isSafeInteger(result.durationMs) || result.durationMs < 0 ||
      typeof result.userDriverCodeExecuted !== "boolean" || result.trustedImportCompletion !== false ||
      (result.failureCode !== undefined && !DRIVER_RESULT_FAILURE_CODES.has(result.failureCode)) ||
      (result.status === "observed" && (
        result.staticInspection !== "verified" || result.sandboxObservation !== "clean-exit" ||
        result.failureCode !== undefined || result.userDriverCodeExecuted !== true
      )) ||
      (result.status === "failed" && result.failureCode === undefined) ||
      (result.staticInspection === "failed" && result.sandboxObservation !== "not-run");
    if (commonInvalid) throw new Error("Station driver probe result is invalid.");
    if (result.artifactKind === "installed-package") {
      if (
        !exactObjectKeys(result, [
          "artifactKind", "driverRevisionId", "authoritySha256", "moduleSourceSha256", "runtimeFingerprintHash",
          "distribution", "version", "moduleName", "className", "staticInspection", "sandboxObservation", "status",
          "durationMs", "userDriverCodeExecuted", "trustedImportCompletion",
        ], ["failureCode"]) ||
        ![result.authoritySha256, result.moduleSourceSha256, result.runtimeFingerprintHash]
          .every((value) => SHA256_PATTERN.test(value)) ||
        result.runtimeFingerprintHash !== evidence.runtimeFingerprintHash ||
        !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(result.distribution) ||
        !result.version || result.version.length > 256 || /[\u0000-\u001f\u007f]/.test(result.version)
      ) throw new Error("Station package driver probe result is invalid.");
    } else if (
      !exactObjectKeys(result, [
        "driverRevisionId", "sourceSha256", "moduleName", "className", "staticInspection", "sandboxObservation",
        "status", "durationMs", "userDriverCodeExecuted", "trustedImportCompletion",
      ], ["artifactKind", "failureCode"]) ||
      (result.artifactKind !== undefined && result.artifactKind !== "source") ||
      !SHA256_PATTERN.test(result.sourceSha256)
    ) throw new Error("Station source driver probe result is invalid.");
  }
  const anyExecuted = evidence.drivers.some((driver) => driver.userDriverCodeExecuted);
  if (
    evidence.userDriverCodeExecuted !== anyExecuted ||
    (evidence.status === "observed" && (!evidence.sandbox || evidence.failureCode !== undefined || evidence.drivers.some((driver) => driver.status !== "observed"))) ||
    (evidence.status === "failed" && evidence.failureCode === undefined)
  ) throw new Error("Station driver probe evidence status is inconsistent.");
}

function isExactBundledSimulator(input: PersistValidatedStationInput): boolean {
  return input.stationType === "simulated"
    && input.stationYaml === SIMULATED_STATION_PROFILE_YAML
    && input.controlDescriptor?.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
    && input.controlDescriptor.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION
    && JSON.stringify(input.controlDescriptor) === JSON.stringify(simulatedStationControlDescriptor())
    && input.driverSources?.length === 1
    && input.driverSources[0].relativePath === SIMULATED_STATION_DRIVER_FILENAME
    && input.driverSources[0].source === SIMULATED_STATION_DRIVER_SOURCE
    && input.endpoint?.url === "managed://instrmcp"
    && input.endpoint.transport === "stdio"
    && input.endpoint.local === true
    && Object.keys(input.endpoint).every((key) => ["url", "transport", "local"].includes(key));
}

export class DesktopStationRegistry {
  private driverProbeReceiptVerifier: DesktopStationDriverProbeReceiptVerifier | null = null;
  private driverProbeRuntimeVerifier: DesktopStationDriverProbeRuntimeVerifier | null = null;
  private driverExecutionAuthorizationReceiptVerifier: DesktopStationDriverExecutionAuthorizationReceiptVerifier | null = null;
  private driverExecutionAuthorizationRuntimeVerifier: DesktopStationDriverExecutionAuthorizationRuntimeVerifier | null = null;

  constructor(readonly registryPath: string, private readonly options: DesktopStationRegistryOptions = {}) {
    this.driverProbeReceiptVerifier = options.driverProbeReceiptVerifier ?? null;
    this.driverProbeRuntimeVerifier = options.driverProbeRuntimeVerifier ?? null;
    this.driverExecutionAuthorizationReceiptVerifier = options.driverExecutionAuthorizationReceiptVerifier ?? null;
    this.driverExecutionAuthorizationRuntimeVerifier = options.driverExecutionAuthorizationRuntimeVerifier ?? null;
    mkdirSync(registryPath, { recursive: true, mode: 0o700 });
    applyPrivateMode(registryPath, 0o700);
    this.recoverDeadTemporaryProfiles();
    this.recoverIncompleteProfiles();
  }

  /** Bind the in-process host authority exactly once before accepting probe evidence. */
  configureDriverProbeReceiptVerifier(verifier: DesktopStationDriverProbeReceiptVerifier): void {
    if (typeof verifier !== "function") throw new Error("Station driver probe receipt verifier is invalid.");
    if (this.driverProbeReceiptVerifier && this.driverProbeReceiptVerifier !== verifier) {
      throw new Error("Station driver probe receipt verifier is already configured.");
    }
    this.driverProbeReceiptVerifier = verifier;
  }

  hasDriverProbeReceiptVerifier(): boolean {
    return this.driverProbeReceiptVerifier !== null;
  }

  configureDriverProbeRuntimeVerifier(verifier: DesktopStationDriverProbeRuntimeVerifier): void {
    if (typeof verifier !== "function") throw new Error("Station driver probe runtime verifier is invalid.");
    if (this.driverProbeRuntimeVerifier && this.driverProbeRuntimeVerifier !== verifier) {
      throw new Error("Station driver probe runtime verifier is already configured.");
    }
    this.driverProbeRuntimeVerifier = verifier;
  }

  hasDriverProbeRuntimeVerifier(): boolean {
    return this.driverProbeRuntimeVerifier !== null;
  }

  configureDriverExecutionAuthorizationReceiptVerifier(verifier: DesktopStationDriverExecutionAuthorizationReceiptVerifier): void {
    if (typeof verifier !== "function") throw new Error("Station driver execution authorization verifier is invalid.");
    if (this.driverExecutionAuthorizationReceiptVerifier && this.driverExecutionAuthorizationReceiptVerifier !== verifier) {
      throw new Error("Station driver execution authorization verifier is already configured.");
    }
    this.driverExecutionAuthorizationReceiptVerifier = verifier;
  }

  hasDriverExecutionAuthorizationReceiptVerifier(): boolean {
    return this.driverExecutionAuthorizationReceiptVerifier !== null;
  }

  configureDriverExecutionAuthorizationRuntimeVerifier(verifier: DesktopStationDriverExecutionAuthorizationRuntimeVerifier): void {
    if (typeof verifier !== "function") throw new Error("Station driver execution authorization runtime verifier is invalid.");
    if (this.driverExecutionAuthorizationRuntimeVerifier && this.driverExecutionAuthorizationRuntimeVerifier !== verifier) {
      throw new Error("Station driver execution authorization runtime verifier is already configured.");
    }
    this.driverExecutionAuthorizationRuntimeVerifier = verifier;
  }

  hasDriverExecutionAuthorizationRuntimeVerifier(): boolean {
    return this.driverExecutionAuthorizationRuntimeVerifier !== null;
  }

  revalidateDriverProbeEvidence(): string[] {
    const unreadableStationIds: string[] = [];
    for (const entry of readdirSync(this.registryPath, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith(".") && existsSync(join(this.registryPath, entry.name, "station.json"))) {
        try {
          this.get(entry.name);
        } catch {
          unreadableStationIds.push(entry.name);
        }
      }
    }
    return unreadableStationIds;
  }

  /** Persist content that the Station draft service has already validated. */
  persistValidatedProfile(input: PersistValidatedStationInput): DesktopStationRecord {
    if (input.origin === "import") {
      const profileHash = hashText(input.stationYaml);
      const controlDescriptorHash = input.controlDescriptor
        ? hashText(`${JSON.stringify(input.controlDescriptor, null, 2)}\n`)
        : undefined;
      const existing = this.list().find((record) =>
        record.origin === "import" &&
        record.name === input.name &&
        record.profileHash === profileHash &&
        record.controlDescriptorHash === controlDescriptorHash &&
        !record.archivedAt &&
        !record.deletedAt
      );
      if (existing) return existing;
    }
    return this.persistProfileAtId(input, randomUUID());
  }

  persistPromotedRevision(input: PersistPromotedStationInput, beforeCommitPoint: () => void = () => {}): DesktopStationRecord {
    if (input.controlReadiness === "invalid" || (input.controlReadiness === "ready" && !this.hasExactExecutionAuthorization(input))) {
      throw new Error("Promoted Station revision metadata is invalid.");
    }
    if (
      !SHA256_PATTERN.test(input.stationRevisionId) ||
      !SHA256_PATTERN.test(input.stationRevisionManifestSha256) ||
      !SHA256_PATTERN.test(input.runtimeFingerprintHash) ||
      input.promotion.stationRevisionId !== input.stationRevisionId ||
      input.promotion.stationId !== `qdst_${input.stationRevisionId}` ||
      input.promotion.manifestSha256 !== input.stationRevisionManifestSha256 ||
      input.promotion.runtimeFingerprintHash !== input.runtimeFingerprintHash ||
      input.promotion.controlReadiness !== input.controlReadiness ||
      (input.controlReadiness === "ready" && (
        input.promotion.schemaVersion !== "qdevbot.station-promotion/2" ||
        input.promotion.executionTrustStatus !== "authorized" ||
        input.promotion.executionAuthorizationId !== input.driverExecutionAuthorization?.authorizationId ||
        input.promotion.executionAuthoritySha256 !== input.driverExecutionAuthorization?.authoritySha256
      ))
    ) throw new Error("Promoted Station revision metadata is invalid.");
    const stationId = `qdst_${input.stationRevisionId}`;
    if (existsSync(join(this.registryPath, stationId))) {
      const existing = this.get(stationId);
      if (
        input.driverExecutionAuthorization && input.driverExecutionAuthorizationReceipt &&
        (existing.executionTrustStatus !== "authorized" || !existing.driverExecutionAuthorizationReceipt)
      ) {
        return this.upgradePromotedExecutionAuthorization(input, stationId, existing);
      }
      return this.requireMatchingPromotedRecord(input, stationId);
    }
    try {
      return this.persistProfileAtId(input, stationId, {
        stationRevisionId: input.stationRevisionId,
        stationRevisionManifestSha256: input.stationRevisionManifestSha256,
        runtimeFingerprintHash: input.runtimeFingerprintHash,
        drivers: structuredClone(input.drivers),
        packageDrivers: input.packageDrivers ? structuredClone(input.packageDrivers) : undefined,
        promotion: structuredClone(input.promotion),
        driverExecutionAuthorization: input.driverExecutionAuthorization ? structuredClone(input.driverExecutionAuthorization) : undefined,
        driverExecutionAuthorizationReceipt: input.driverExecutionAuthorizationReceipt
          ? structuredClone(input.driverExecutionAuthorizationReceipt) : undefined,
      }, () => {
        beforeCommitPoint();
        this.options.faultInjector?.("before-promoted-station-publish");
      }, () => this.options.faultInjector?.("after-promoted-station-publish"));
    } catch (error) {
      if (
        ["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") &&
        existsSync(join(this.registryPath, stationId))
      ) return this.requireMatchingPromotedRecord(input, stationId);
      throw error;
    }
  }

  persistDriverProbeEvidence(input: PersistStationDriverProbeInput): DesktopStationRecord {
    const record = this.get(input.stationId);
    assertDriverProbeEvidence(input.evidence);
    if (!this.driverProbeReceiptVerifier?.(input.evidence, input.receipt)) {
      throw new Error("Station driver probe receipt is unavailable or invalid.");
    }
    const probeRuntimeMatchesAuthority = input.evidence.runtimeFingerprintHash === input.runtimeFingerprintHash ||
      input.evidence.status === "failed" ||
      this.driverProbeRuntimeVerifier?.({ ...record, driverProbe: input.evidence }) === true;
    if (
      !input.stationId.startsWith("qdst_") ||
      record.stationId !== input.stationId ||
      record.stationRevisionId !== input.stationRevisionId ||
      record.stationRevisionManifestSha256 !== input.stationRevisionManifestSha256 ||
      record.runtimeFingerprintHash !== input.runtimeFingerprintHash ||
      input.evidence.stationId !== input.stationId ||
      input.evidence.stationRevisionId !== input.stationRevisionId ||
      input.evidence.manifestSha256 !== input.stationRevisionManifestSha256 ||
      !probeRuntimeMatchesAuthority ||
      input.evidence.stationAuthoritySha256 !== stationDriverProbeAuthorityHash(record)
    ) throw new Error("Station driver probe evidence does not match the immutable Library authority.");
    const evidence = structuredClone(input.evidence);
    const results = new Map(evidence.drivers.map((driver) => [driver.driverRevisionId, driver]));
    if (
      results.size !== evidence.drivers.length ||
      (record.drivers ?? []).length + (record.packageDrivers ?? []).length !== evidence.drivers.length
    ) {
      throw new Error("Station driver probe evidence does not cover the exact Library driver set.");
    }
    const drivers = (record.drivers ?? []).map((driver) => {
      const result = results.get(driver.driverRevisionId);
      if (
        !result || result.artifactKind === "installed-package" || result.sourceSha256 !== driver.sourceSha256 ||
        result.moduleName !== driver.moduleName ||
        result.className !== driver.className
      ) throw new Error("Station driver probe result does not match the immutable driver binding.");
      let probeStatus: DesktopStationLibraryDriver["probeStatus"] = result.status === "observed" ? "observed" : "failed";
      if (evidence.failureCode === "runtime-mismatch" || evidence.failureCode === "revision-mismatch") probeStatus = "stale";
      return { ...driver, probeStatus };
    });
    const packageDrivers = (record.packageDrivers ?? []).map((driver) => {
      const result = results.get(driver.driverRevisionId);
      if (
        !result || result.artifactKind !== "installed-package" || result.authoritySha256 !== driver.authoritySha256 ||
        result.runtimeFingerprintHash !== evidence.runtimeFingerprintHash || result.distribution !== driver.distribution ||
        result.version !== driver.version || result.moduleName !== driver.moduleName || result.className !== driver.className
      ) throw new Error("Station package driver probe result does not match the immutable driver binding.");
      let probeStatus: DesktopStationLibraryPackageDriver["probeStatus"] = result.status === "observed" ? "observed" : "failed";
      if (evidence.failureCode === "runtime-mismatch" || evidence.failureCode === "revision-mismatch") probeStatus = "stale";
      return { ...driver, probeStatus };
    });
    if (
      evidence.status === "observed" &&
      [...drivers, ...packageDrivers].some((driver) => driver.probeStatus !== "observed")
    ) {
      throw new Error("Observed Station driver probe evidence is incomplete.");
    }
    // Arbitrary Python can terminate its interpreter before the verifier returns.
    // A clean sandbox exit is therefore an observation, never execution trust.
    const stationPath = join(this.registryPath, input.stationId);
    const controlReadiness = evidence.status === "observed" && record.controlReadiness === "ready" &&
      this.executionAuthorizationArtifactsMatch(record, stationPath)
      ? "ready" : record.controlReadiness === "ready" ? "driver-unverified" : record.controlReadiness;
    const promotion = record.promotion?.schemaVersion === "qdevbot.station-promotion/2" &&
      record.promotion.controlReadiness === "ready" && controlReadiness === "driver-unverified"
      ? { ...record.promotion, controlReadiness } as const
      : record.promotion;
    let next: DesktopStationRecord = {
      ...record,
      drivers,
      packageDrivers,
      controlReadiness,
      promotion,
      driverProbe: evidence,
      driverProbeReceipt: structuredClone(input.receipt),
    };
    if (
      evidence.status === "observed" &&
      record.executionTrustStatus === "authorized" &&
      record.promotion?.schemaVersion === "qdevbot.station-promotion/2" &&
      record.promotion.providerResolved === true
    ) {
      const ready: DesktopStationRecord = {
        ...next,
        controlReadiness: "ready",
        promotion: { ...record.promotion, controlReadiness: "ready" },
      };
      if (!this.executionAuthorizationArtifactsMatch(ready, stationPath)) {
        throw new Error("Observed Station driver probe does not match the exact execution authorization authority.");
      }
      next = ready;
    }
    this.options.faultInjector?.("before-driver-probe-evidence-publish");
    if (evidence.status === "observed" && !this.observedProbeArtifactsMatch(next, stationPath)) {
      throw new Error("Station driver probe artifacts changed before evidence publication.");
    }
    this.writeRecordAtomic(stationPath, next);
    if (evidence.status === "observed" && !this.observedProbeArtifactsMatch(next, stationPath)) {
      const stale = this.staleDriverProbe(next);
      this.writeRecordAtomic(stationPath, stale);
      return stale;
    }
    return next;
  }

  private hasExactExecutionAuthorization(input: PersistPromotedStationInput): boolean {
    const authorization = input.driverExecutionAuthorization;
    const receipt = input.driverExecutionAuthorizationReceipt;
    if (!authorization || !receipt || !this.driverExecutionAuthorizationReceiptVerifier?.(authorization, receipt)) return false;
    const authority = authorization.authority;
    const trustedDrivers = new Map(authority.drivers.map((driver) => [driver.driverRevisionId, driver]));
    const trustedPackageDrivers = new Map((authority.packageDrivers ?? []).map((driver) => [driver.driverRevisionId, driver]));
    const inputDrivers = input.drivers ?? [];
    const inputPackageDrivers = input.packageDrivers ?? [];
    const sources = new Map((input.driverSources ?? []).map((source) => [source.relativePath, source]));
    return authorization.confirmed === true && authorization.authorizer === "local-user" &&
      authorization.schemaVersion === (inputPackageDrivers.length > 0
        ? "qdevbot.driver-execution-authorization/2" : "qdevbot.driver-execution-authorization/1") &&
      authorization.scope === "exact-station-revision" && authorization.userDriverCodeExecuted === false &&
      authorization.trustedImportCompletionClaimed === false &&
      authority.schemaVersion === (inputPackageDrivers.length > 0
        ? "qdevbot.driver-execution-trust-authority/2" : "qdevbot.driver-execution-trust-authority/1") &&
      authority.policyRevision === (inputPackageDrivers.length > 0
        ? "qdevbot.driver-execution-trust/2" : "qdevbot.driver-execution-trust/1") &&
      authority.stationRevisionId === input.stationRevisionId &&
      authority.manifestSha256 === input.stationRevisionManifestSha256 &&
      authority.runtimeFingerprintHash === input.runtimeFingerprintHash &&
      authority.qcodesValidatedHash === input.promotion.qcodesValidatedHash &&
      authority.stationYamlSha256 === hashText(input.stationYaml) &&
      authority.controlDescriptorSha256 === (input.controlDescriptor ? hashText(canonicalJson(input.controlDescriptor)) : null) &&
      input.promotion.providerResolved === true && input.controlDescriptor !== undefined &&
      trustedDrivers.size === authority.drivers.length && trustedDrivers.size === inputDrivers.length &&
      trustedPackageDrivers.size === (authority.packageDrivers?.length ?? 0) &&
      trustedPackageDrivers.size === inputPackageDrivers.length &&
      inputDrivers.every((driver) => {
        const trusted = trustedDrivers.get(driver.driverRevisionId);
        const source = sources.get(`${driver.moduleName}.py`);
        return Boolean(trusted && source) && trusted!.sourceSha256 === driver.sourceSha256 &&
          trusted!.capabilityRevisionId === driver.capabilityRevisionId && trusted!.moduleName === driver.moduleName &&
          trusted!.className === driver.className && JSON.stringify(trusted!.dependencies) === JSON.stringify(driver.dependencies) &&
          hashText(source!.source) === driver.sourceSha256;
      }) &&
      inputPackageDrivers.every((driver) => {
        const trusted = trustedPackageDrivers.get(driver.driverRevisionId);
        return Boolean(trusted) &&
          trusted!.artifactKind === "installed-package" &&
          trusted!.authoritySha256 === driver.authoritySha256 &&
          trusted!.reviewedDigest === driver.reviewedDigest &&
          trusted!.capabilityRevisionId === driver.capabilityRevisionId &&
          trusted!.moduleName === driver.moduleName &&
          trusted!.className === driver.className &&
          JSON.stringify(trusted!.dependencies) === JSON.stringify(driver.dependencies) &&
          trusted!.runtimeFingerprintHash === driver.runtimeFingerprintHash &&
          trusted!.driverManifestSha256 === driver.driverManifestSha256 &&
          trusted!.attachmentReviewSha256 === driver.attachmentReviewSha256 &&
          trusted!.reviewEvidenceSha256 === driver.reviewEvidenceSha256 &&
          trusted!.capabilitiesSha256 === driver.capabilitiesSha256 &&
          JSON.stringify(trusted!.capabilities) === JSON.stringify(driver.capabilities);
      });
  }

  private persistProfileAtId(
    input: PersistValidatedStationInput,
    stationId: string,
    metadata: Pick<DesktopStationRecord,
      "stationRevisionId" | "stationRevisionManifestSha256" | "runtimeFingerprintHash" | "drivers" | "packageDrivers" | "promotion" |
      "driverExecutionAuthorization" | "driverExecutionAuthorizationReceipt" | "executionTrustStatus"> = {},
    beforeCommitPoint: () => void = () => {},
    afterCommitPoint: () => void = () => {},
  ): DesktopStationRecord {
    if (
      input.controlReadiness === "ready" && !isExactBundledSimulator(input) &&
      !("stationRevisionId" in input && this.hasExactExecutionAuthorization(input as PersistPromotedStationInput))
    ) {
      throw new Error("Only an exact bundled Station safety provider and reviewed driver may be persisted as control-ready.");
    }
    const temporaryPath = join(this.registryPath, `.${stationId}.${process.pid}.${randomUUID()}.tmp`);
    const stationPath = join(this.registryPath, stationId);
    const transactionId = randomUUID();
    const transactionPath = join(
      this.registryPath,
      `.${stationId}.${process.pid}.${transactionId}${PUBLICATION_TRANSACTION_SUFFIX}`,
    );
    let transactionCreated = false;
    let finalDirectoryCreated = false;
    let recordPublished = false;
    mkdirSync(temporaryPath, { recursive: false, mode: 0o700 });
    applyPrivateMode(temporaryPath, 0o700);
    try {
      const profilePath = join(temporaryPath, "station.yaml");
      writeFileSync(profilePath, input.stationYaml, { encoding: "utf8", mode: 0o600 });
      applyPrivateMode(profilePath, 0o600);
      fsyncFile(profilePath);
      let controlDescriptorPath: string | undefined;
      let controlDescriptorHash: string | undefined;
      let safetyProvider: DesktopStationRecord["safetyProvider"];
      if (input.controlDescriptor) {
        const descriptorText = `${JSON.stringify(input.controlDescriptor, null, 2)}\n`;
        controlDescriptorPath = join(temporaryPath, "station.control.json");
        writeFileSync(controlDescriptorPath, descriptorText, { encoding: "utf8", mode: 0o600 });
        applyPrivateMode(controlDescriptorPath, 0o600);
        fsyncFile(controlDescriptorPath);
        controlDescriptorHash = hashText(descriptorText);
        safetyProvider = descriptorIdentity(input.controlDescriptor);
      }
      const driverSources = (input.driverSources ?? []).map((driver) => {
        const relativePath = safeDriverRelativePath(driver.relativePath);
        const path = join(temporaryPath, "drivers", relativePath);
        mkdirSync(join(temporaryPath, "drivers"), { recursive: true, mode: 0o700 });
        applyPrivateMode(join(temporaryPath, "drivers"), 0o700);
        writeFileSync(path, driver.source, { encoding: "utf8", mode: 0o600 });
        applyPrivateMode(path, 0o600);
        fsyncFile(path);
        return {
          relativePath,
          path: join(stationPath, "drivers", relativePath),
          sha256: hashText(driver.source),
        };
      });
      const record: DesktopStationRecord = {
        stationId,
        name: input.name,
        profilePath: join(stationPath, "station.yaml"),
        profileHash: hashFile(profilePath),
        stationType: input.stationType,
        origin: input.origin ?? (stationId.startsWith("qdst_") ? "promotion" : undefined),
        controlReadiness: input.controlReadiness,
        controlDescriptorPath: controlDescriptorPath ? join(stationPath, "station.control.json") : undefined,
        controlDescriptorHash,
        safetyProvider,
        driverSources,
        ...(input.importedDriverCandidates?.length
          ? { importedDriverCandidates: structuredClone(input.importedDriverCandidates) }
          : {}),
        importedAt: new Date().toISOString(),
        health: "unknown",
        safetyLock: false,
        endpoint: input.endpoint ? structuredClone(input.endpoint) : undefined,
        executionTrustStatus: isExactBundledSimulator(input) ? "bundled-pinned" :
          ("driverExecutionAuthorization" in input && input.driverExecutionAuthorization ? "authorized" : undefined),
        ...metadata,
      };
      this.writeRecord(temporaryPath, record);
      if (driverSources.length > 0) fsyncDirectory(join(temporaryPath, "drivers"));
      fsyncDirectory(temporaryPath);
      beforeCommitPoint();

      writeFileSync(transactionPath, `${JSON.stringify({ pid: process.pid, stationId, transactionId })}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      applyPrivateMode(transactionPath, 0o600);
      transactionCreated = true;
      fsyncFile(transactionPath);
      fsyncDirectory(this.registryPath);
      if (stationId.startsWith("qdst_")) this.options.faultInjector?.("after-promoted-station-claim");

      // mkdir is the portable no-replace reservation on macOS. A plain rename
      // would silently replace an empty directory or dangling symlink.
      mkdirSync(stationPath, { recursive: false, mode: 0o700 });
      applyPrivateMode(stationPath, 0o700);
      finalDirectoryCreated = true;
      fsyncDirectory(stationPath);
      fsyncDirectory(this.registryPath);
      if (stationId.startsWith("qdst_")) this.options.faultInjector?.("after-promoted-station-reserve");

      for (const entry of readdirSync(temporaryPath)) {
        if (entry === "station.json") continue;
        renameReplaceSync(join(temporaryPath, entry), join(stationPath, entry));
      }
      fsyncDirectory(stationPath);
      renameReplaceSync(join(temporaryPath, "station.json"), join(stationPath, "station.json"));
      recordPublished = true;
      rmSync(temporaryPath, { recursive: true, force: false });
      fsyncDirectory(stationPath);
      rmSync(transactionPath, { force: false });
      fsyncDirectory(this.registryPath);
      afterCommitPoint();
      return record;
    } catch (error) {
      rmSync(temporaryPath, { recursive: true, force: true });
      if (transactionCreated && !recordPublished) {
        this.removeOwnedIncompletePublication(stationPath, transactionPath, stationId, transactionId, finalDirectoryCreated);
      }
      throw error;
    }
  }

  private requireMatchingPromotedRecord(input: PersistPromotedStationInput, stationId: string): DesktopStationRecord {
    const record = this.get(stationId);
    const stationPath = join(this.registryPath, stationId);
    const expectedProfilePath = join(stationPath, "station.yaml");
    const expectedDescriptorText = input.controlDescriptor ? `${JSON.stringify(input.controlDescriptor, null, 2)}\n` : undefined;
    const expectedDescriptorPath = expectedDescriptorText ? join(stationPath, "station.control.json") : undefined;
    const expectedDrivers = input.driverSources?.map((driver) => ({
      relativePath: safeDriverRelativePath(driver.relativePath),
      sha256: hashText(driver.source),
    })).sort((left, right) => left.relativePath.localeCompare(right.relativePath)) ?? [];
    const actualDrivers = (record.driverSources ?? []).map((driver) => ({
      relativePath: safeDriverRelativePath(driver.relativePath),
      sha256: driver.sha256,
    })).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    const expectedBindings = (input.drivers ?? []).map(({ probeStatus: _probeStatus, ...driver }) => driver)
      .sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    const actualBindings = (record.drivers ?? []).map(({ probeStatus: _probeStatus, ...driver }) => driver)
      .sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    const expectedPackageBindings = (input.packageDrivers ?? []).map(({ probeStatus: _probeStatus, ...driver }) => driver)
      .sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    const actualPackageBindings = (record.packageDrivers ?? []).map(({ probeStatus: _probeStatus, ...driver }) => driver)
      .sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    if (
      record.stationRevisionId !== input.stationRevisionId ||
      record.stationRevisionManifestSha256 !== input.stationRevisionManifestSha256 ||
      record.runtimeFingerprintHash !== input.runtimeFingerprintHash ||
      record.profileHash !== hashText(input.stationYaml) ||
      record.profilePath !== expectedProfilePath ||
      hashFile(record.profilePath) !== record.profileHash ||
      record.name !== input.name || record.stationType !== input.stationType ||
      record.controlReadiness !== input.controlReadiness ||
      !record.promotion || record.promotion.schemaVersion !== input.promotion.schemaVersion ||
      record.promotion.stationId !== input.promotion.stationId ||
      record.promotion.stationRevisionId !== input.promotion.stationRevisionId ||
      record.promotion.manifestSha256 !== input.promotion.manifestSha256 ||
      record.promotion.runtimeFingerprintHash !== input.promotion.runtimeFingerprintHash ||
      record.promotion.qcodesValidatedHash !== input.promotion.qcodesValidatedHash ||
      record.promotion.controlReadiness !== input.promotion.controlReadiness ||
      record.promotion.providerResolved !== input.promotion.providerResolved ||
      record.promotion.userDriverCodeExecuted !== false ||
      (input.promotion.schemaVersion === "qdevbot.station-promotion/2" && (
        record.promotion.schemaVersion !== "qdevbot.station-promotion/2" ||
        record.promotion.executionTrustStatus !== input.promotion.executionTrustStatus ||
        record.promotion.executionAuthorizationId !== input.promotion.executionAuthorizationId ||
        record.promotion.executionAuthoritySha256 !== input.promotion.executionAuthoritySha256
      )) ||
      !Number.isFinite(Date.parse(record.promotion.promotedAt)) ||
      record.controlDescriptorPath !== expectedDescriptorPath ||
      record.controlDescriptorHash !== (expectedDescriptorText ? hashText(expectedDescriptorText) : undefined) ||
      (expectedDescriptorPath !== undefined && hashFile(expectedDescriptorPath) !== record.controlDescriptorHash) ||
      JSON.stringify(record.safetyProvider) !== JSON.stringify(input.controlDescriptor ? descriptorIdentity(input.controlDescriptor) : undefined) ||
      JSON.stringify(actualBindings) !== JSON.stringify(expectedBindings) ||
      JSON.stringify(actualPackageBindings) !== JSON.stringify(expectedPackageBindings) ||
      JSON.stringify(actualDrivers) !== JSON.stringify(expectedDrivers)
    ) throw new Error("Existing promoted Station does not match the committed revision authority.");
    if (input.driverExecutionAuthorization || input.driverExecutionAuthorizationReceipt) {
      if (
        JSON.stringify(record.driverExecutionAuthorization) !== JSON.stringify(input.driverExecutionAuthorization) ||
        JSON.stringify(record.driverExecutionAuthorizationReceipt) !== JSON.stringify(input.driverExecutionAuthorizationReceipt) ||
        record.executionTrustStatus !== "authorized" || !this.hasExactExecutionAuthorization(input)
      ) throw new Error("Existing promoted Station execution authorization does not match the committed revision authority.");
    }
    for (const driver of record.driverSources ?? []) {
      if (driver.path !== join(stationPath, "drivers", driver.relativePath) || hashFile(driver.path) !== driver.sha256) {
        throw new Error("Existing promoted Station driver source is corrupt.");
      }
    }
    return record;
  }

  private upgradePromotedExecutionAuthorization(
    input: PersistPromotedStationInput,
    stationId: string,
    existing: DesktopStationRecord,
  ): DesktopStationRecord {
    if (!this.hasExactExecutionAuthorization(input) || !existing.promotion) {
      throw new Error("Promoted Station execution authorization is unavailable or invalid.");
    }
    this.requireMatchingPromotedRecord({
      ...input,
      controlReadiness: existing.controlReadiness,
      promotion: existing.promotion,
      // A stale record deliberately drops its old receipt. Match only the
      // immutable committed content here; the fresh authorization supplied in
      // `input` is verified above and installed atomically below.
      driverExecutionAuthorization: undefined,
      driverExecutionAuthorizationReceipt: undefined,
    }, stationId);
    const next: DesktopStationRecord = {
      ...existing,
      controlReadiness: input.controlReadiness,
      promotion: structuredClone(input.promotion),
      executionTrustStatus: "authorized",
      driverExecutionAuthorization: structuredClone(input.driverExecutionAuthorization!),
      driverExecutionAuthorizationReceipt: structuredClone(input.driverExecutionAuthorizationReceipt!),
    };
    const stationPath = join(this.registryPath, stationId);
    if (!this.executionAuthorizationArtifactsMatch(next, stationPath)) {
      throw new Error("Promoted Station execution authorization does not match its immutable Library artifacts.");
    }
    this.writeRecordAtomic(stationPath, next);
    return this.get(stationId);
  }

  addEndpoint(name: string, endpoint: DesktopMcpEndpoint): DesktopStationRecord {
    const stationName = name.trim();
    if (!stationName || stationName.length > 200) throw new Error("Remote Station name must contain 1 to 200 characters.");
    if (!endpoint.url) throw new Error("Station endpoint URL is required.");
    const parsed = new URL(endpoint.url);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || endpoint.headers && Object.keys(endpoint.headers).length > 0) {
      throw new Error("Remote Station credentials must be stored as a private credential reference, not in endpoint or Station metadata.");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || !["http", "sse"].includes(endpoint.transport) || endpoint.local) {
      throw new Error("A remote Station requires a user-managed HTTP(S) MCP endpoint.");
    }
    if (endpoint.credentialRef && !/^station-cred-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(endpoint.credentialRef)) {
      throw new Error("Remote Station credential reference is invalid.");
    }
    return this.persistValidatedProfile({
      name: stationName,
      stationType: "remote",
      origin: "remote-endpoint",
      stationYaml: "# User-managed remote endpoint; Station metadata is obtained during an explicit health check.\ninstruments: {}\n",
      controlReadiness: "missing-safety",
      endpoint: {
        url: parsed.toString(),
        transport: endpoint.transport,
        local: false,
        credentialRef: endpoint.credentialRef,
      },
    });
  }

  createSimulated(
    descriptor: DesktopStationControlDescriptorV1,
    controlReadiness: DesktopStationSummary["controlReadiness"],
    name = "QDevBot Simulated Station",
  ): DesktopStationRecord {
    return this.persistValidatedProfile({
      name,
      stationType: "simulated",
      origin: "simulated",
      stationYaml: SIMULATED_STATION_PROFILE_YAML,
      controlReadiness,
      controlDescriptor: descriptor,
      driverSources: [{
        relativePath: SIMULATED_STATION_DRIVER_FILENAME,
        source: SIMULATED_STATION_DRIVER_SOURCE,
      }],
      endpoint: { url: "managed://instrmcp", transport: "stdio", local: true },
    });
  }

  list(): DesktopStationRecord[] {
    return readdirSync(this.registryPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && existsSync(join(this.registryPath, entry.name, "station.json")))
      .map((entry) => this.get(entry.name))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  updateHealth(stationId: string, health: DesktopStationRecord["health"], safetyLock: boolean): DesktopStationRecord {
    const record = this.get(stationId);
    record.health = health;
    record.safetyLock = safetyLock;
    this.writeRecord(join(this.registryPath, stationId), record);
    return record;
  }

  manage(stationId: string, action: DesktopLibraryAction): DesktopStationRecord {
    if (!["pin", "unpin", "archive", "delete", "restore"].includes(action)) {
      throw new Error("Unsupported Station management action.");
    }
    const record = this.get(stationId);
    const timestamp = new Date().toISOString();
    if (action === "pin") record.pinned = true;
    else if (action === "unpin") delete record.pinned;
    else if (action === "archive") {
      record.archivedAt = timestamp;
      delete record.deletedAt;
    } else if (action === "delete") {
      record.deletedAt = timestamp;
      delete record.archivedAt;
      delete record.pinned;
    } else {
      delete record.archivedAt;
      delete record.deletedAt;
    }
    this.writeRecord(join(this.registryPath, stationId), record);
    return record;
  }

  get(stationId: string): DesktopStationRecord {
    if (!STATION_ID_PATTERN.test(stationId)) throw new Error("Station ID is invalid.");
    const stationPath = join(this.registryPath, stationId);
    const path = join(stationPath, "station.json");
    if (!existsSync(path)) throw new Error(`Unknown Station Profile: ${stationId}`);
    const directoryStatus = lstatSync(stationPath);
    const recordStatus = lstatSync(path);
    if (
      !directoryStatus.isDirectory() || directoryStatus.isSymbolicLink() ||
      !recordStatus.isFile() || recordStatus.isSymbolicLink() || recordStatus.size > 1024 * 1024
    ) throw new Error(`Station registry record is unsafe: ${stationId}`);
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DesktopStationRecord>;
    if (
      !raw.stationId || raw.stationId !== stationId || !raw.name || !raw.profilePath || !raw.profileHash ||
      (raw.origin !== undefined && !STATION_ORIGINS.has(raw.origin)) ||
      (raw.pinned !== undefined && typeof raw.pinned !== "boolean") ||
      (raw.archivedAt !== undefined && typeof raw.archivedAt !== "string") ||
      (raw.deletedAt !== undefined && typeof raw.deletedAt !== "string")
    ) {
      throw new Error(`Station registry record is invalid: ${stationId}`);
    }
    const record: DesktopStationRecord = {
      ...raw,
      stationId: raw.stationId,
      name: raw.name,
      profilePath: raw.profilePath,
      profileHash: raw.profileHash,
      stationType: raw.stationType ?? (raw.endpoint ? "remote" : "local"),
      health: raw.health ?? "unknown",
      safetyLock: raw.safetyLock ?? false,
      controlReadiness: raw.controlReadiness ?? "invalid",
      driverSources: raw.driverSources ?? [],
      importedAt: raw.importedAt ?? new Date(0).toISOString(),
    };
    if (record.executionTrustStatus === "authorized" || record.driverExecutionAuthorization) {
      if (!this.executionAuthorizationArtifactsMatch(record, stationPath)) {
        const stale: DesktopStationRecord = {
          ...record,
          controlReadiness: record.controlReadiness === "ready" ? "driver-unverified" : record.controlReadiness,
          executionTrustStatus: "stale",
          driverExecutionAuthorizationReceipt: undefined,
        };
        this.writeRecordAtomic(stationPath, stale);
        return stale;
      }
      record.executionTrustStatus = "authorized";
    }
    if (record.driverProbe?.status === "observed") {
      const receiptMatches = Boolean(record.driverProbeReceipt &&
        this.driverProbeReceiptVerifier?.(record.driverProbe, record.driverProbeReceipt));
      const runtimeMatches = Boolean(this.driverProbeRuntimeVerifier?.(structuredClone(record)));
      const artifactsMatch = this.observedProbeArtifactsMatch(record, stationPath);
      if (!receiptMatches || !runtimeMatches || !artifactsMatch) {
        const stale = this.staleDriverProbe(record, runtimeMatches ? "revision-mismatch" : "runtime-mismatch");
        this.writeRecordAtomic(stationPath, stale);
        return stale;
      }
    }
    try {
      if (record.driverProbe) assertDriverProbeEvidence(record.driverProbe);
    } catch {
      const stale: DesktopStationRecord = {
        ...record,
        controlReadiness: record.controlReadiness === "ready" ? "driver-unverified" : record.controlReadiness,
        drivers: (record.drivers ?? []).map((driver) => ({ ...driver, probeStatus: "stale" as const })),
        packageDrivers: (record.packageDrivers ?? []).map((driver) => ({ ...driver, probeStatus: "stale" as const })),
        driverProbe: undefined,
        driverProbeReceipt: undefined,
      };
      this.writeRecordAtomic(stationPath, stale);
      return stale;
    }
    if (record.stationType === "local" && record.controlReadiness === "ready" && (
      record.executionTrustStatus !== "authorized" || record.driverProbe?.status !== "observed" ||
      record.drivers?.some((driver) => driver.probeStatus !== "observed") ||
      record.packageDrivers?.some((driver) => driver.probeStatus !== "observed")
    )) {
      const downgraded = record.driverProbe?.status === "observed"
        ? this.staleDriverProbe(record)
        : {
            ...record,
            controlReadiness: "driver-unverified" as const,
            ...(record.promotion?.schemaVersion === "qdevbot.station-promotion/2"
              ? { promotion: { ...record.promotion, controlReadiness: "driver-unverified" as const } }
              : {}),
          };
      this.writeRecordAtomic(stationPath, downgraded);
      return downgraded;
    }
    return record;
  }

  snapshot(
    projectPath: string,
    stationId: string,
    runtime: {
      interpreter: string;
      dependencies: string[];
      endpoint: DesktopMcpEndpoint;
    },
  ): DesktopStationSnapshot {
    const station = this.get(stationId);
    if (station.controlReadiness !== "ready") {
      throw new Error(`Station is not control-ready: ${station.controlReadiness}.`);
    }
    if (!station.controlDescriptorPath || !station.controlDescriptorHash || !station.safetyProvider) {
      throw new Error("Control-ready Station metadata is incomplete.");
    }
    const descriptor = JSON.parse(readFileSync(station.controlDescriptorPath, "utf8")) as unknown;
    const bundledPinned = station.stationType === "simulated"
      && station.executionTrustStatus === "bundled-pinned"
      && station.profileHash === hashText(SIMULATED_STATION_PROFILE_YAML)
      && station.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
      && station.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION
      && JSON.stringify(descriptor) === JSON.stringify(simulatedStationControlDescriptor())
      && station.driverSources?.length === 1
      && station.driverSources[0]?.relativePath === SIMULATED_STATION_DRIVER_FILENAME
      && station.driverSources[0]?.sha256 === hashText(SIMULATED_STATION_DRIVER_SOURCE);
    const exactAuthorized = station.stationType === "local"
      && station.executionTrustStatus === "authorized"
      && station.stationId.startsWith("qdst_")
      && station.driverProbe?.status === "observed"
      && station.drivers?.every((driver) => driver.probeStatus === "observed")
      && (station.packageDrivers ?? []).every((driver) => driver.probeStatus === "observed")
      && this.observedProbeArtifactsMatch(station, join(this.registryPath, station.stationId))
      && this.executionAuthorizationArtifactsMatch(station, join(this.registryPath, station.stationId));
    if (!bundledPinned && !exactAuthorized) {
      throw new Error("No exact audited Desktop safety provider is registered for this control-ready Station.");
    }
    if (hashFile(station.profilePath) !== station.profileHash) {
      throw new Error("Station Profile changed after validation; validate it again before creating a snapshot.");
    }
    if (!existsSync(station.controlDescriptorPath) || hashFile(station.controlDescriptorPath) !== station.controlDescriptorHash) {
      throw new Error("Station control descriptor changed after validation; validate it again before creating a snapshot.");
    }
    for (const driver of station.driverSources ?? []) {
      safeDriverRelativePath(driver.relativePath);
      if (!existsSync(driver.path) || hashFile(driver.path) !== driver.sha256) {
        throw new Error(`Station driver source changed after validation: ${driver.relativePath}.`);
      }
    }
    const snapshotId = randomUUID();
    const snapshotPath = join(projectPath, ".qdevbot", "station-snapshots", snapshotId);
    mkdirSync(snapshotPath, { recursive: true, mode: 0o700 });
    applyPrivateMode(snapshotPath, 0o700);
    const profilePath = join(snapshotPath, "station.yaml");
    const controlDescriptorPath = join(snapshotPath, "station.control.json");
    const manifestPath = join(snapshotPath, "snapshot.json");
    copyFileSync(station.profilePath, profilePath);
    copyFileSync(station.controlDescriptorPath, controlDescriptorPath);
    applyPrivateMode(profilePath, 0o600);
    applyPrivateMode(controlDescriptorPath, 0o600);
    const driverSources = (station.driverSources ?? []).map((driver) => {
      const relativePath = safeDriverRelativePath(driver.relativePath);
      const path = join(snapshotPath, "drivers", relativePath);
      mkdirSync(join(snapshotPath, "drivers"), { recursive: true, mode: 0o700 });
      applyPrivateMode(join(snapshotPath, "drivers"), 0o700);
      copyFileSync(driver.path, path);
      applyPrivateMode(path, 0o600);
      return { relativePath, path, sha256: driver.sha256 };
    });
    const endpoint = { url: runtime.endpoint.url, transport: runtime.endpoint.transport, local: runtime.endpoint.local };
    const snapshot: DesktopStationSnapshot = {
      snapshotId,
      stationId,
      profilePath,
      manifestPath,
      profileHash: station.profileHash,
      controlDescriptorPath,
      controlDescriptorHash: station.controlDescriptorHash,
      safetyProvider: structuredClone(station.safetyProvider),
      driverSources,
      packageDrivers: station.packageDrivers ? structuredClone(station.packageDrivers) : undefined,
      interpreter: runtime.interpreter,
      dependencies: [...runtime.dependencies].sort(),
      endpoint,
      createdAt: new Date().toISOString(),
      executionTrustStatus: bundledPinned ? "bundled-pinned" : "authorized",
      stationRevisionId: station.stationRevisionId,
      stationRevisionManifestSha256: station.stationRevisionManifestSha256,
      runtimeFingerprintHash: station.runtimeFingerprintHash,
      driverExecutionAuthorization: station.driverExecutionAuthorization
        ? structuredClone(station.driverExecutionAuthorization) : undefined,
      driverExecutionAuthorizationReceipt: station.driverExecutionAuthorizationReceipt
        ? structuredClone(station.driverExecutionAuthorizationReceipt) : undefined,
    };
    writeFileSync(manifestPath, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    applyPrivateMode(manifestPath, 0o600);
    return snapshot;
  }

  private writeRecord(stationPath: string, record: DesktopStationRecord): void {
    mkdirSync(stationPath, { recursive: true, mode: 0o700 });
    applyPrivateMode(stationPath, 0o700);
    const path = join(stationPath, "station.json");
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    applyPrivateMode(path, 0o600);
    fsyncFile(path);
    fsyncDirectory(stationPath);
  }

  private writeRecordAtomic(stationPath: string, record: DesktopStationRecord): void {
    const target = join(stationPath, "station.json");
    const temporary = join(stationPath, `.station.json.${process.pid}.${randomUUID()}.tmp`);
    try {
      writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      applyPrivateMode(temporary, 0o600);
      fsyncFile(temporary);
      renameReplaceSync(temporary, target);
      applyPrivateMode(target, 0o600);
      fsyncDirectory(stationPath);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
  }

  private observedProbeArtifactsMatch(record: DesktopStationRecord, stationPath: string): boolean {
    try {
      if (
        record.profilePath !== join(stationPath, "station.yaml") || hashFile(record.profilePath) !== record.profileHash ||
        !record.driverProbe || record.driverProbe.stationId !== record.stationId ||
        record.driverProbe.stationRevisionId !== record.stationRevisionId ||
        record.driverProbe.manifestSha256 !== record.stationRevisionManifestSha256 ||
        record.driverProbe.stationAuthoritySha256 !== stationDriverProbeAuthorityHash(record) ||
        (record.controlDescriptorPath !== undefined && (
          record.controlDescriptorPath !== join(stationPath, "station.control.json") ||
          !record.controlDescriptorHash || hashFile(record.controlDescriptorPath) !== record.controlDescriptorHash
        )) ||
        (record.driverSources ?? []).length !== (record.drivers ?? []).length
      ) return false;
      const sources = new Map((record.driverSources ?? []).map((source) => [source.relativePath, source]));
      const sourceArtifactsMatch = (record.drivers ?? []).every((driver) => {
        const relativePath = `${driver.moduleName}.py`;
        const source = sources.get(relativePath);
        return Boolean(source) && source!.path === join(stationPath, "drivers", relativePath) &&
          source!.sha256 === driver.sourceSha256 && hashFile(source!.path) === driver.sourceSha256;
      });
      if (!sourceArtifactsMatch) return false;
      if (!this.driverProbeRuntimeVerifier?.(structuredClone(record))) return false;
      const packageResults = new Map((record.driverProbe?.drivers ?? [])
        .filter((result) => result.artifactKind === "installed-package")
        .map((result) => [result.driverRevisionId, result]));
      if (packageResults.size !== (record.packageDrivers ?? []).length) return false;
      return (record.packageDrivers ?? []).every((driver) => {
        const result = packageResults.get(driver.driverRevisionId);
        return Boolean(result) && result!.authoritySha256 === driver.authoritySha256 &&
          result!.runtimeFingerprintHash === record.driverProbe!.runtimeFingerprintHash && result!.distribution === driver.distribution &&
          result!.version === driver.version && result!.moduleName === driver.moduleName && result!.className === driver.className;
      });
    } catch {
      return false;
    }
  }

  private executionAuthorizationArtifactsMatch(record: DesktopStationRecord, stationPath: string): boolean {
    try {
      const authorization = record.driverExecutionAuthorization;
      const receipt = record.driverExecutionAuthorizationReceipt;
      if (
        !authorization || !receipt ||
        record.executionTrustStatus !== "authorized" ||
        authorization.schemaVersion !== ((record.packageDrivers?.length ?? 0) > 0
          ? "qdevbot.driver-execution-authorization/2" : "qdevbot.driver-execution-authorization/1") ||
        authorization.confirmed !== true || authorization.authorizer !== "local-user" ||
        authorization.scope !== "exact-station-revision" || authorization.userDriverCodeExecuted !== false ||
        authorization.trustedImportCompletionClaimed !== false ||
        authorization.authoritySha256 !== hashText(canonicalJson(authorization.authority)) ||
        authorization.authority.schemaVersion !== ((record.packageDrivers?.length ?? 0) > 0
          ? "qdevbot.driver-execution-trust-authority/2" : "qdevbot.driver-execution-trust-authority/1") ||
        authorization.authority.policyRevision !== ((record.packageDrivers?.length ?? 0) > 0
          ? "qdevbot.driver-execution-trust/2" : "qdevbot.driver-execution-trust/1") ||
        !this.driverExecutionAuthorizationReceiptVerifier?.(authorization, receipt) ||
        !this.driverExecutionAuthorizationRuntimeVerifier?.(structuredClone(record)) ||
        !record.promotion || record.promotion.schemaVersion !== "qdevbot.station-promotion/2" ||
        record.promotion.controlReadiness !== record.controlReadiness || record.promotion.providerResolved !== true ||
        record.promotion.executionTrustStatus !== "authorized" ||
        record.promotion.executionAuthorizationId !== authorization.authorizationId ||
        record.promotion.executionAuthoritySha256 !== authorization.authoritySha256 ||
        record.promotion.qcodesValidatedHash !== authorization.authority.qcodesValidatedHash ||
        record.stationRevisionId !== authorization.authority.stationRevisionId ||
        record.stationRevisionManifestSha256 !== authorization.authority.manifestSha256 ||
        record.runtimeFingerprintHash !== authorization.authority.runtimeFingerprintHash ||
        record.profilePath !== join(stationPath, "station.yaml") || hashFile(record.profilePath) !== record.profileHash ||
        record.profileHash !== authorization.authority.stationYamlSha256 ||
        (record.controlDescriptorPath !== undefined && (
          record.controlDescriptorPath !== join(stationPath, "station.control.json") ||
          !record.controlDescriptorHash || hashFile(record.controlDescriptorPath) !== record.controlDescriptorHash
        )) ||
        authorization.authority.controlDescriptorSha256 !== (record.controlDescriptorPath
          ? hashText(canonicalJson(JSON.parse(readFileSync(record.controlDescriptorPath, "utf8")))) : null) ||
        !record.controlDescriptorPath || !record.safetyProvider ||
        JSON.stringify(record.safetyProvider) !== JSON.stringify(
          descriptorIdentity(JSON.parse(readFileSync(record.controlDescriptorPath, "utf8")) as DesktopStationControlDescriptorV1),
        )
      ) return false;
      const trusted = new Map(authorization.authority.drivers.map((driver) => [driver.driverRevisionId, driver]));
      const trustedPackageDrivers = new Map((authorization.authority.packageDrivers ?? []).map((driver) => [
        driver.driverRevisionId,
        driver,
      ]));
      const sources = new Map((record.driverSources ?? []).map((source) => [source.relativePath, source]));
      return trusted.size === authorization.authority.drivers.length && trusted.size === (record.drivers ?? []).length &&
        trustedPackageDrivers.size === (authorization.authority.packageDrivers?.length ?? 0) &&
        trustedPackageDrivers.size === (record.packageDrivers ?? []).length &&
        (record.drivers ?? []).every((driver) => {
          const entry = trusted.get(driver.driverRevisionId);
          const relativePath = `${driver.moduleName}.py`;
          const source = sources.get(relativePath);
          return Boolean(entry && source) && entry!.sourceSha256 === driver.sourceSha256 &&
            entry!.capabilityRevisionId === driver.capabilityRevisionId && entry!.moduleName === driver.moduleName &&
            entry!.className === driver.className && JSON.stringify(entry!.dependencies) === JSON.stringify(driver.dependencies) &&
            source!.path === join(stationPath, "drivers", relativePath) && source!.sha256 === driver.sourceSha256 &&
            hashFile(source!.path) === driver.sourceSha256;
        }) &&
        (record.packageDrivers ?? []).every((driver) => {
          const entry = trustedPackageDrivers.get(driver.driverRevisionId);
          return Boolean(entry) &&
            entry!.artifactKind === "installed-package" &&
            entry!.authoritySha256 === driver.authoritySha256 &&
            entry!.reviewedDigest === driver.reviewedDigest &&
            entry!.capabilityRevisionId === driver.capabilityRevisionId &&
            entry!.moduleName === driver.moduleName &&
            entry!.className === driver.className &&
            JSON.stringify(entry!.dependencies) === JSON.stringify(driver.dependencies) &&
            entry!.runtimeFingerprintHash === driver.runtimeFingerprintHash &&
            entry!.driverManifestSha256 === driver.driverManifestSha256 &&
            entry!.attachmentReviewSha256 === driver.attachmentReviewSha256 &&
            entry!.reviewEvidenceSha256 === driver.reviewEvidenceSha256 &&
            entry!.capabilitiesSha256 === driver.capabilitiesSha256 &&
            JSON.stringify(entry!.capabilities) === JSON.stringify(driver.capabilities);
        });
    } catch {
      return false;
    }
  }

  private staleDriverProbe(
    record: DesktopStationRecord,
    failureCode: "runtime-mismatch" | "revision-mismatch" = "revision-mismatch",
  ): DesktopStationRecord {
    const previous = record.driverProbe;
    const controlReadiness = record.controlReadiness === "ready" ? "driver-unverified" : record.controlReadiness;
    const promotion = record.promotion?.schemaVersion === "qdevbot.station-promotion/2" && controlReadiness === "driver-unverified"
      ? { ...record.promotion, controlReadiness } as const
      : record.promotion;
    if (!previous) return { ...record, controlReadiness, promotion };
    return {
      ...record,
      controlReadiness,
      promotion,
      drivers: (record.drivers ?? []).map((driver) => ({ ...driver, probeStatus: "stale" as const })),
      packageDrivers: (record.packageDrivers ?? []).map((driver) => ({ ...driver, probeStatus: "stale" as const })),
      driverProbe: {
        ...previous,
        status: "failed",
        failureCode,
        drivers: previous.drivers.map((driver) => ({
          ...driver,
          status: "failed" as const,
          failureCode: "driver-integrity-failed" as const,
        })),
      },
      driverProbeReceipt: undefined,
    };
  }

  private recoverDeadTemporaryProfiles(): void {
    let removed = false;
    for (const name of readdirSync(this.registryPath)) {
      const match = /^\.(?:qdst_[a-f0-9]{64}|[0-9a-f-]{36})\.(\d+)\.[0-9a-f-]{36}\.tmp$/.exec(name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid < 1) continue;
      try {
        process.kill(pid, 0);
        continue;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM") continue;
        if (code !== "ESRCH") throw error;
      }
      const path = join(this.registryPath, name);
      const status = lstatSync(path);
      if (
        !status.isDirectory() || status.isSymbolicLink() || (process.platform !== "win32" && (status.mode & 0o077) !== 0) ||
        (typeof process.getuid === "function" && status.uid !== process.getuid())
      ) throw new Error("Station registry contains an unsafe abandoned transaction.");
      rmSync(path, { recursive: true, force: false });
      removed = true;
    }
    if (removed) fsyncDirectory(this.registryPath);
  }

  private recoverIncompleteProfiles(): void {
    let changed = false;
    for (const entry of readdirSync(this.registryPath, { withFileTypes: true })) {
      const match = /^\.((?:qdst_[a-f0-9]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))\.(\d+)\.([0-9a-f-]{36})\.publish$/.exec(entry.name);
      if (!match) continue;
      const stationId = match[1]!;
      const pid = Number(match[2]);
      const transactionId = match[3]!;
      const transactionPath = join(this.registryPath, entry.name);
      const transaction = this.readPublicationTransaction(transactionPath, stationId, pid, transactionId);
      if (this.processIsAlive(transaction.pid)) continue;
      const stationPath = join(this.registryPath, stationId);
      try {
        lstatSync(stationPath);
        this.assertPrivatePublicationDirectory(stationPath);
        if (existsSync(join(stationPath, "station.json"))) fsyncDirectory(stationPath);
        else rmSync(stationPath, { recursive: true, force: false });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      rmSync(transactionPath, { force: false });
      changed = true;
    }
    if (changed) fsyncDirectory(this.registryPath);
  }

  private removeOwnedIncompletePublication(
    stationPath: string,
    transactionPath: string,
    stationId: string,
    transactionId: string,
    finalDirectoryCreated: boolean,
  ): void {
    const transaction = this.readPublicationTransaction(transactionPath, stationId, process.pid, transactionId);
    if (transaction.pid !== process.pid || transaction.transactionId !== transactionId) {
      throw new Error("Station promotion transaction ownership changed before cleanup.");
    }
    if (finalDirectoryCreated) {
      this.assertPrivatePublicationDirectory(stationPath);
      rmSync(stationPath, { recursive: true, force: false });
    }
    rmSync(transactionPath, { force: false });
    fsyncDirectory(this.registryPath);
  }

  private readPublicationTransaction(
    path: string,
    stationId: string,
    expectedPid: number,
    expectedTransactionId: string,
  ): { pid: number; stationId: string; transactionId: string } {
    const status = lstatSync(path);
    if (
      !status.isFile() || status.isSymbolicLink() || status.nlink !== 1 || status.size > 4096 ||
      (process.platform !== "win32" && (status.mode & 0o077) !== 0) ||
      (typeof process.getuid === "function" && status.uid !== process.getuid())
    ) {
      throw new Error("Station registry contains an unsafe promotion transaction.");
    }
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (
      !Number.isSafeInteger(raw.pid) || (raw.pid as number) < 1 ||
      raw.pid !== expectedPid ||
      raw.stationId !== stationId ||
      raw.transactionId !== expectedTransactionId ||
      typeof raw.transactionId !== "string" || !/^[0-9a-f-]{36}$/.test(raw.transactionId)
    ) throw new Error("Station registry contains an invalid promotion transaction.");
    return raw as unknown as { pid: number; stationId: string; transactionId: string };
  }

  private assertPrivatePublicationDirectory(path: string): void {
    const status = lstatSync(path);
    if (
      !status.isDirectory() || status.isSymbolicLink() || (process.platform !== "win32" && (status.mode & 0o077) !== 0) ||
      (typeof process.getuid === "function" && status.uid !== process.getuid())
    ) throw new Error("Station registry contains an unsafe incomplete promotion.");
  }

  private processIsAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM") return true;
      if (code === "ESRCH") return false;
      throw error;
    }
  }
}
