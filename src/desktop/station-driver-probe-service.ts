import { createHash, randomUUID } from "node:crypto";
import type {
  DesktopRuntimeFingerprint,
  DesktopStationDriverProbeEvidence,
  DesktopStationDriverProbeFailureCode,
  DesktopStationDriverProbeResult,
} from "./contract.js";
import {
  DesktopDriverProbeSandboxError,
  type DesktopDriverProbeSandbox,
} from "./macos-driver-probe-sandbox.js";
import {
  frozenSourceAuthorizationRuntimeIsCompatible,
  installedPackageAuthorityMatchesRuntime,
  runtimeFingerprintEvidenceMatches,
  type DesktopRuntimeEnvironmentService,
} from "./runtime-environment-service.js";
import type {
  DesktopStationProfileRevisionService,
  DesktopStationVerifiedRevisionBundle,
} from "./station-profile-revision-service.js";
import type {
  DesktopStationDriverProbeReceiptVerifier,
  DesktopStationDriverProbeRuntimeVerifier,
  DesktopStationRecord,
  DesktopStationRegistry,
} from "./station-registry.js";
import { stationDriverProbeAuthorityHash } from "./station-registry.js";

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const STATION_ID_PATTERN = /^qdst_[a-f0-9]{64}$/;

type RevisionAuthority = Pick<DesktopStationProfileRevisionService,
  "getVerifiedCommittedRevisionBundle" | "issueDriverProbeReceipt" | "verifyDriverProbeReceipt">;
type RuntimeAuthority = Pick<DesktopRuntimeEnvironmentService, "fingerprint"> &
  Partial<Pick<DesktopRuntimeEnvironmentService, "isPackagedManagedRuntime">>;
type StationLibrary = Pick<DesktopStationRegistry,
  "get" | "persistDriverProbeEvidence" |
  "configureDriverProbeReceiptVerifier" | "configureDriverProbeRuntimeVerifier">;

export interface DesktopStationDriverProbeServiceOptions {
  revisionService: RevisionAuthority;
  runtimeEnvironmentService: RuntimeAuthority;
  stationRegistry: StationLibrary;
  sandbox: DesktopDriverProbeSandbox;
  receiptVerifier?: DesktopStationDriverProbeReceiptVerifier;
  runtimeVerifier?: DesktopStationDriverProbeRuntimeVerifier;
  now?: () => Date;
  createProbeId?: () => string;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Station driver probe authority contains an unsupported value.");
  return encoded;
}

function withoutTimestamp(fingerprint: DesktopRuntimeFingerprint): Omit<DesktopRuntimeFingerprint, "createdAt"> {
  const { createdAt: _createdAt, ...identity } = fingerprint;
  return identity;
}

function exactRequest(input: { stationId: string; stationRevisionId: string }): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Station driver probe request is invalid.");
  if (Object.keys(input).some((key) => !["stationId", "stationRevisionId"].includes(key))) {
    throw new Error("Station driver probe request contains unknown fields.");
  }
  if (!STATION_ID_PATTERN.test(input.stationId) || !SHA256_PATTERN.test(input.stationRevisionId)) {
    throw new Error("Station driver probe authority is invalid.");
  }
  if (input.stationId !== `qdst_${input.stationRevisionId}`) {
    throw new Error("Station driver probe Station and revision do not match.");
  }
}

function dependencies(bundle: DesktopStationVerifiedRevisionBundle): string[] {
  return [...new Set([
    ...bundle.drivers.flatMap((driver) => driver.driverManifest.dependencies),
    ...(bundle.packageDrivers ?? []).flatMap((driver) => driver.binding.dependencies),
  ])].sort();
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function packageCapabilitiesSha256(capabilities: Array<{ inventory: unknown; review: unknown }>): string {
  return sha256(canonicalJson(capabilities.map(({ inventory, review }) => ({
    inventorySha256: sha256(canonicalJson(inventory)),
    reviewSha256: sha256(canonicalJson(review)),
  }))));
}

function packageReviewEvidenceSha256(
  driver: NonNullable<DesktopStationVerifiedRevisionBundle["packageDrivers"]>[number],
): string {
  const attachmentReviewSha256 = sha256(canonicalJson(driver.review));
  return sha256(canonicalJson({
    policyRevision: "qdevbot.station-package-profile-review-evidence/1",
    driverRevisionId: driver.binding.driverRevisionId,
    authoritySha256: driver.binding.authoritySha256,
    reviewedDigest: driver.binding.reviewedDigest,
    capabilityRevisionId: driver.binding.capabilityRevisionId,
    attachmentReviewSha256,
    capabilities: driver.capabilities.map(({ inventory, review }) => ({
      inventorySha256: sha256(canonicalJson(inventory)),
      reviewSha256: sha256(canonicalJson(review)),
    })),
  }));
}

function sandboxFailure(error: unknown): Exclude<DesktopStationDriverProbeFailureCode, "runtime-mismatch" | "revision-mismatch"> {
  return error instanceof DesktopDriverProbeSandboxError ? error.code : "driver-probe-protocol";
}

export class DesktopStationDriverProbeService {
  private readonly now: () => Date;
  private readonly createProbeId: () => string;
  private readonly receiptVerifier: Parameters<StationLibrary["configureDriverProbeReceiptVerifier"]>[0];
  private readonly runtimeVerifier: Parameters<StationLibrary["configureDriverProbeRuntimeVerifier"]>[0];

  constructor(private readonly options: DesktopStationDriverProbeServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.createProbeId = options.createProbeId ?? randomUUID;
    this.receiptVerifier = options.receiptVerifier ?? ((evidence, receipt) =>
      options.revisionService.verifyDriverProbeReceipt(evidence, receipt));
    this.runtimeVerifier = options.runtimeVerifier ?? ((station) => {
      try {
        const required = [...new Set([
          ...(station.drivers ?? []).flatMap((driver) => driver.dependencies),
          ...(station.packageDrivers ?? []).flatMap((driver) => driver.dependencies),
        ])].sort();
        const current = options.runtimeEnvironmentService.fingerprint(required);
        const observedRuntime = station.driverProbe?.runtimeFingerprintHash ?? station.runtimeFingerprintHash;
        const bundle = options.revisionService.getVerifiedCommittedRevisionBundle(station.stationRevisionId!);
        const packageRuntimeCompatible = (bundle.packageDrivers?.length ?? 0) > 0 &&
          (bundle.packageDrivers ?? []).every((driver) => installedPackageAuthorityMatchesRuntime({
            authority: driver.driverManifest.authority,
            currentRuntime: current,
            currentRuntimeIsPackagedManaged:
              options.runtimeEnvironmentService.isPackagedManagedRuntime?.(current) === true,
          }));
        return current.fingerprintHash === observedRuntime && (
          (station.packageDrivers?.length ?? 0) === 0 ||
          runtimeFingerprintEvidenceMatches(current, bundle.runtimeFingerprint) ||
          packageRuntimeCompatible
        );
      } catch {
        return false;
      }
    });
    options.stationRegistry.configureDriverProbeReceiptVerifier(this.receiptVerifier);
    options.stationRegistry.configureDriverProbeRuntimeVerifier(this.runtimeVerifier);
  }

  async probe(input: { stationId: string; stationRevisionId: string }): Promise<{
    station: DesktopStationRecord;
    probe: DesktopStationDriverProbeEvidence;
  }> {
    exactRequest(input);
    const startedAt = this.timestamp("start");
    const station = this.options.stationRegistry.get(input.stationId);
    const bundle = structuredClone(this.options.revisionService.getVerifiedCommittedRevisionBundle(input.stationRevisionId));
    this.assertStationAuthority(station, bundle, input);
    const stationAuthoritySha256 = stationDriverProbeAuthorityHash(station);
    const requiredDependencies = dependencies(bundle);
    const runtimeBefore = this.options.runtimeEnvironmentService.fingerprint(requiredDependencies);
    let evidence: DesktopStationDriverProbeEvidence;
    if (!this.runtimeMatches(runtimeBefore, bundle)) {
      evidence = this.failureEvidence(input, bundle, stationAuthoritySha256, startedAt, "runtime-mismatch", undefined, this.notExecutedResults(bundle, "driver-integrity-failed"));
    } else {
      evidence = await this.executeProbe(input, bundle, stationAuthoritySha256, runtimeBefore, startedAt);
    }
    const persisted = this.options.stationRegistry.persistDriverProbeEvidence({
      stationId: input.stationId,
      stationRevisionId: input.stationRevisionId,
      stationRevisionManifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      evidence,
      receipt: this.options.revisionService.issueDriverProbeReceipt(evidence),
    });
    return { station: persisted, probe: evidence };
  }

  private async executeProbe(
    input: { stationId: string; stationRevisionId: string },
    bundle: DesktopStationVerifiedRevisionBundle,
    stationAuthoritySha256: string,
    runtimeBefore: DesktopRuntimeFingerprint,
    startedAt: string,
  ): Promise<DesktopStationDriverProbeEvidence> {
    const runtimeIdentity = withoutTimestamp(runtimeBefore);
    let sandbox: DesktopStationDriverProbeEvidence["sandbox"];
    try {
      sandbox = await this.options.sandbox.selfTest(runtimeIdentity);
    } catch (error) {
      const code = sandboxFailure(error);
      return this.failureEvidence(input, bundle, stationAuthoritySha256, startedAt, code, undefined, this.notExecutedResults(bundle, code));
    }
    const results: DesktopStationDriverProbeResult[] = [];
    for (const driver of bundle.drivers) {
      try {
        results.push(await this.options.sandbox.probeDriver({
          runtimeFingerprint: runtimeIdentity,
          driver: {
            driverRevisionId: driver.binding.driverRevisionId,
            sourceSha256: driver.binding.sourceSha256,
            moduleName: driver.binding.moduleName,
            className: driver.binding.className,
            source: driver.source,
          },
        }));
      } catch (error) {
        const code = sandboxFailure(error);
        const executionStarted = error instanceof DesktopDriverProbeSandboxError && error.phase === "candidate-execution";
        results.push({
          driverRevisionId: driver.binding.driverRevisionId,
          sourceSha256: driver.binding.sourceSha256,
          moduleName: driver.binding.moduleName,
          className: driver.binding.className,
          staticInspection: executionStarted ? "verified" : "failed",
          sandboxObservation: !executionStarted ? "not-run"
            : code === "driver-probe-timeout" ? "timeout" : "protocol-violation",
          status: "failed",
          failureCode: code,
          durationMs: 0,
          userDriverCodeExecuted: executionStarted,
          trustedImportCompletion: false,
        });
      }
    }
    for (const driver of bundle.packageDrivers ?? []) {
      const authority = driver.driverManifest.authority;
      try {
        if (!this.options.sandbox.probePackageDriver) {
          throw new DesktopDriverProbeSandboxError("sandbox-unavailable");
        }
        results.push(await this.options.sandbox.probePackageDriver({
          runtimeFingerprint: runtimeIdentity,
          driver: {
            driverRevisionId: driver.binding.driverRevisionId,
            authoritySha256: driver.binding.authoritySha256,
            distribution: authority.distribution,
            version: authority.version,
            moduleName: driver.binding.moduleName,
            className: driver.binding.className,
            moduleRelativePath: authority.moduleRelativePath,
            moduleSourceSha256: authority.moduleSourceSha256,
            runtimeFingerprintHash: runtimeIdentity.fingerprintHash,
          },
        }));
      } catch (error) {
        const code = sandboxFailure(error);
        const executionStarted = error instanceof DesktopDriverProbeSandboxError && error.phase === "candidate-execution";
        results.push({
          artifactKind: "installed-package",
          driverRevisionId: driver.binding.driverRevisionId,
          authoritySha256: driver.binding.authoritySha256,
          moduleSourceSha256: authority.moduleSourceSha256,
          runtimeFingerprintHash: runtimeIdentity.fingerprintHash,
          distribution: authority.distribution,
          version: authority.version,
          moduleName: driver.binding.moduleName,
          className: driver.binding.className,
          staticInspection: executionStarted ? "verified" : "failed",
          sandboxObservation: !executionStarted ? "not-run"
            : code === "driver-probe-timeout" ? "timeout" : "protocol-violation",
          status: "failed",
          failureCode: code,
          durationMs: 0,
          userDriverCodeExecuted: executionStarted,
          trustedImportCompletion: false,
        });
      }
    }
    let failureCode: DesktopStationDriverProbeFailureCode | undefined = results
      .find((result) => result.status === "failed")?.failureCode;
    const bundleAfter = structuredClone(this.options.revisionService.getVerifiedCommittedRevisionBundle(input.stationRevisionId));
    if (canonicalJson(bundleAfter) !== canonicalJson(bundle)) failureCode = "revision-mismatch";
    const runtimeAfter = this.options.runtimeEnvironmentService.fingerprint(dependencies(bundle));
    if (!this.runtimeMatches(runtimeAfter, bundle)) {
      failureCode = "runtime-mismatch";
    }
    return this.evidence(input, bundle, stationAuthoritySha256, startedAt, sandbox, results, failureCode);
  }

  private evidence(
    input: { stationId: string; stationRevisionId: string },
    bundle: DesktopStationVerifiedRevisionBundle,
    stationAuthoritySha256: string,
    startedAt: string,
    sandbox: DesktopStationDriverProbeEvidence["sandbox"],
    drivers: DesktopStationDriverProbeResult[],
    failureCode?: DesktopStationDriverProbeFailureCode,
  ): DesktopStationDriverProbeEvidence {
    const completedAt = this.timestamp("completion");
    if (Date.parse(completedAt) < Date.parse(startedAt)) throw new Error("Station driver probe clock moved backwards.");
    const status = failureCode === undefined && drivers.every((driver) => driver.status === "observed") ? "observed" as const : "failed" as const;
    const resolvedFailure = status === "failed" ? failureCode ?? "driver-import-failed" : undefined;
    const probeId = this.createProbeId();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(probeId)) {
      throw new Error("Station driver probe ID is invalid.");
    }
    return {
      schemaVersion: (bundle.packageDrivers?.length ?? 0) > 0
        ? "qdevbot.station-driver-probe/3" : "qdevbot.station-driver-probe/2",
      probeId,
      stationId: input.stationId,
      stationRevisionId: input.stationRevisionId,
      manifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: sandbox
        ? sandbox.runtimeFingerprintHash
        : bundle.runtimeFingerprint.fingerprintHash,
      stationAuthoritySha256,
      ...(sandbox ? { sandbox: structuredClone(sandbox) } : {}),
      status,
      ...(resolvedFailure ? { failureCode: resolvedFailure } : {}),
      drivers: structuredClone(drivers),
      startedAt,
      completedAt,
      userDriverCodeExecuted: drivers.some((driver) => driver.userDriverCodeExecuted),
      trustedImportCompletion: false,
      instrumentInstantiated: false,
      connectivityChecked: false,
      networkAccessAllowed: false,
      deviceAccessAllowed: false,
      subprocessAllowed: false,
    };
  }

  private failureEvidence(
    input: { stationId: string; stationRevisionId: string },
    bundle: DesktopStationVerifiedRevisionBundle,
    stationAuthoritySha256: string,
    startedAt: string,
    failureCode: DesktopStationDriverProbeFailureCode,
    sandbox: DesktopStationDriverProbeEvidence["sandbox"],
    drivers: DesktopStationDriverProbeResult[],
  ): DesktopStationDriverProbeEvidence {
    return this.evidence(input, bundle, stationAuthoritySha256, startedAt, sandbox, drivers, failureCode);
  }

  private notExecutedResults(
    bundle: DesktopStationVerifiedRevisionBundle,
    failureCode: Exclude<DesktopStationDriverProbeFailureCode, "runtime-mismatch" | "revision-mismatch">,
  ): DesktopStationDriverProbeResult[] {
    return [
      ...bundle.drivers.map((driver) => ({
      driverRevisionId: driver.binding.driverRevisionId,
      sourceSha256: driver.binding.sourceSha256,
      moduleName: driver.binding.moduleName,
      className: driver.binding.className,
      staticInspection: "failed",
      sandboxObservation: "not-run",
      status: "failed",
      failureCode,
      durationMs: 0,
      userDriverCodeExecuted: false,
      trustedImportCompletion: false,
      } as const)),
      ...(bundle.packageDrivers ?? []).map((driver) => ({
        artifactKind: "installed-package" as const,
        driverRevisionId: driver.binding.driverRevisionId,
        authoritySha256: driver.binding.authoritySha256,
        moduleSourceSha256: driver.driverManifest.authority.moduleSourceSha256,
        runtimeFingerprintHash: driver.binding.runtimeFingerprintHash,
        distribution: driver.driverManifest.authority.distribution,
        version: driver.driverManifest.authority.version,
        moduleName: driver.binding.moduleName,
        className: driver.binding.className,
        staticInspection: "failed" as const,
        sandboxObservation: "not-run" as const,
        status: "failed" as const,
        failureCode,
        durationMs: 0,
        userDriverCodeExecuted: false,
        trustedImportCompletion: false as const,
      })),
    ];
  }

  private assertStationAuthority(
    station: DesktopStationRecord,
    bundle: DesktopStationVerifiedRevisionBundle,
    input: { stationId: string; stationRevisionId: string },
  ): void {
    const expectedDrivers = bundle.drivers.map((driver) => ({
      driverRevisionId: driver.binding.driverRevisionId,
      sourceSha256: driver.binding.sourceSha256,
      capabilityRevisionId: driver.binding.capabilityRevisionId,
      moduleName: driver.binding.moduleName,
      className: driver.binding.className,
      dependencies: driver.binding.dependencies,
    }));
    const actualDrivers = (station.drivers ?? []).map(({ probeStatus: _probeStatus, ...driver }) => driver);
    const expectedPackageDrivers = (bundle.packageDrivers ?? []).map((driver) => ({
      artifactKind: "installed-package" as const,
      driverRevisionId: driver.binding.driverRevisionId,
      authoritySha256: driver.binding.authoritySha256,
      authority: structuredClone(driver.driverManifest.authority),
      reviewedDigest: driver.binding.reviewedDigest,
      capabilityRevisionId: driver.binding.capabilityRevisionId,
      moduleName: driver.binding.moduleName,
      className: driver.binding.className,
      dependencies: driver.binding.dependencies,
      runtimeFingerprintHash: driver.binding.runtimeFingerprintHash,
      distribution: driver.driverManifest.authority.distribution,
      version: driver.driverManifest.authority.version,
      driverManifestSha256: sha256(canonicalJson(driver.driverManifest)),
      attachmentReviewSha256: sha256(canonicalJson(driver.review)),
      reviewEvidenceSha256: packageReviewEvidenceSha256(driver),
      capabilitiesSha256: packageCapabilitiesSha256(driver.capabilities),
      capabilities: driver.binding.capabilities,
    })).sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    const actualPackageDrivers = (station.packageDrivers ?? [])
      .map(({ probeStatus: _probeStatus, ...driver }) => driver)
      .sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    if (
      station.stationId !== input.stationId || station.stationRevisionId !== input.stationRevisionId ||
      station.stationRevisionManifestSha256 !== bundle.manifestSha256 ||
      station.runtimeFingerprintHash !== bundle.runtimeFingerprint.fingerprintHash ||
      station.promotion?.stationId !== input.stationId || station.promotion.stationRevisionId !== input.stationRevisionId ||
      station.promotion.manifestSha256 !== bundle.manifestSha256 ||
      station.promotion.runtimeFingerprintHash !== bundle.runtimeFingerprint.fingerprintHash ||
      canonicalJson(actualDrivers) !== canonicalJson(expectedDrivers) ||
      canonicalJson(actualPackageDrivers) !== canonicalJson(expectedPackageDrivers)
    ) throw new Error("Station driver probe does not match the immutable Station Library authority.");
  }

  private runtimeMatches(
    current: DesktopRuntimeFingerprint,
    bundle: DesktopStationVerifiedRevisionBundle,
  ): boolean {
    const expected = bundle.runtimeFingerprint;
    const packageRuntimeCompatible = (bundle.packageDrivers?.length ?? 0) > 0 &&
      (bundle.packageDrivers ?? []).every((driver) => installedPackageAuthorityMatchesRuntime({
        authority: driver.driverManifest.authority,
        currentRuntime: current,
        currentRuntimeIsPackagedManaged:
          this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(current) === true,
      }));
    return runtimeFingerprintEvidenceMatches(current, expected) ||
      packageRuntimeCompatible ||
      frozenSourceAuthorizationRuntimeIsCompatible({
        authorizedRuntimeKind: expected.environment.kind,
        authorizedRuntimeFingerprintHash: expected.fingerprintHash,
        currentRuntimeFingerprintHash: current.fingerprintHash,
        selectedRuntimeKind: current.environment.kind,
        selectedRuntimeIsPackagedManaged:
          this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(current) === true,
        snapshotRuntimeFingerprintHash: expected.fingerprintHash,
        sourceOnlyAuthorization: (bundle.packageDrivers?.length ?? 0) === 0,
      });
  }

  private timestamp(stage: string): string {
    const value = this.now();
    if (!Number.isFinite(value.valueOf())) throw new Error(`Station driver probe ${stage} clock is invalid.`);
    return value.toISOString();
  }
}
