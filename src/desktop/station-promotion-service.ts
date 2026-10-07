import { createHash } from "node:crypto";
import type {
  DesktopRuntimeFingerprint,
  DesktopStationDriverExecutionAuthorization,
  DesktopStationLibraryDriver,
  DesktopStationLibraryPackageDriver,
  DesktopStationProfilePackageDriverBinding,
  DesktopStationPromotionEvidence,
  DesktopStationSummary,
} from "./contract.js";
import {
  frozenSourceAuthorizationRuntimeIsCompatible,
  installedPackageAuthorityMatchesRuntime,
  runtimeFingerprintEvidenceMatches,
  type DesktopRuntimeEnvironmentService,
} from "./runtime-environment-service.js";
import type { DesktopStationDraftService } from "./station-draft-service.js";
import type {
  DesktopStationProfileRevisionService,
  DesktopStationVerifiedRevisionBundle,
} from "./station-profile-revision-service.js";
import type { DesktopStationRecord, DesktopStationRegistry } from "./station-registry.js";

export const STATION_PROMOTION_POLICY = "qdevbot.station-promotion/1" as const;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

type RevisionAuthority = Pick<DesktopStationProfileRevisionService,
  "getVerifiedCommittedRevisionBundle" | "listVerifiedCommittedRevisions"> & Partial<Pick<DesktopStationProfileRevisionService,
    "findVerifiedDriverExecutionAuthorizationRecord">>;
type DraftValidator = Pick<DesktopStationDraftService, "validate" | "parseValidatedControlDescriptor">;
type RuntimeAuthority = Pick<DesktopRuntimeEnvironmentService, "fingerprint"> &
  Partial<Pick<DesktopRuntimeEnvironmentService, "isPackagedManagedRuntime">>;
type StationLibrary = Pick<DesktopStationRegistry, "persistPromotedRevision">;

export interface DesktopStationPromotionServiceOptions {
  revisionService: RevisionAuthority;
  stationDraftService: DraftValidator;
  runtimeEnvironmentService: RuntimeAuthority;
  stationRegistry: StationLibrary;
  providerResolver?: (providerId: string, providerRevision: string) => boolean;
  now?: () => Date;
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
  if (encoded === undefined) throw new Error("Station promotion authority contains an unsupported value.");
  return encoded;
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
  binding: DesktopStationProfilePackageDriverBinding,
  attachmentReviewSha256: string,
  capabilities: Array<{ inventory: unknown; review: unknown }>,
): string {
  return sha256(canonicalJson({
    policyRevision: "qdevbot.station-package-profile-review-evidence/1",
    driverRevisionId: binding.driverRevisionId,
    authoritySha256: binding.authoritySha256,
    reviewedDigest: binding.reviewedDigest,
    capabilityRevisionId: binding.capabilityRevisionId,
    attachmentReviewSha256,
    capabilities: capabilities.map(({ inventory, review }) => ({
      inventorySha256: sha256(canonicalJson(inventory)),
      reviewSha256: sha256(canonicalJson(review)),
    })),
  }));
}

function defaultProviderResolver(_providerId: string, _providerRevision: string): boolean {
  // The bundled simulator bypasses revision promotion through its exact pinned
  // registry path. Its provider tuple must never authorize an arbitrary
  // user-created Station that merely copies the tuple.
  return false;
}

function exactRequest(input: { stationRevisionId: string }): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Station promotion request is invalid.");
  if (Object.keys(input).some((key) => key !== "stationRevisionId")) throw new Error("Station promotion request contains unknown fields.");
  if (typeof input.stationRevisionId !== "string" || !SHA256_PATTERN.test(input.stationRevisionId)) {
    throw new Error("Station revision ID is invalid.");
  }
}

export class DesktopStationPromotionService {
  private readonly providerResolver: NonNullable<DesktopStationPromotionServiceOptions["providerResolver"]>;
  private readonly now: () => Date;

  constructor(private readonly options: DesktopStationPromotionServiceOptions) {
    this.providerResolver = options.providerResolver ?? defaultProviderResolver;
    this.now = options.now ?? (() => new Date());
  }

  async promote(input: { stationRevisionId: string }): Promise<{
    station: DesktopStationRecord;
    promotion: DesktopStationPromotionEvidence;
  }> {
    exactRequest(input);
    const bundle = structuredClone(
      this.options.revisionService.getVerifiedCommittedRevisionBundle(input.stationRevisionId),
    );
    this.assertBundleSelfConsistent(bundle, input.stationRevisionId);
    const dependencies = [...new Set([
      ...bundle.drivers.flatMap((driver) => driver.driverManifest.dependencies),
      ...(bundle.packageDrivers ?? []).flatMap((driver) => driver.binding.dependencies),
    ])].sort();
    const runtime = this.options.runtimeEnvironmentService.fingerprint(dependencies);
    this.assertRuntimeMatchesRevision(runtime, bundle);

    const descriptorJson = bundle.controlDescriptor ? JSON.stringify(bundle.controlDescriptor) : undefined;
    const validation = await this.options.stationDraftService.validate({
      name: bundle.revision.name,
      stationYaml: bundle.stationYaml,
      ...(descriptorJson ? { controlDescriptorJson: descriptorJson } : {}),
    }, {
      pythonPath: runtime.environment.pythonPath,
      executableRealPath: runtime.python.executableRealPath,
      executableSha256: runtime.python.executableSha256,
    });
    if (
      !validation.importable || validation.userDriverCodeExecuted !== false || validation.controlReady !== false ||
      !["missing-safety", "provider-unavailable", "driver-unverified"].includes(validation.controlReadiness) ||
      !validation.validatedHash ||
      validation.validatedHash !== bundle.qcodesValidatedHash ||
      validation.source.qcodesVersion !== runtime.packages.qcodes ||
      validation.source.qcodesSchemaPath !== runtime.qcodesSchema.path ||
      validation.source.qcodesSchemaHash !== runtime.qcodesSchema.sha256 ||
      validation.source.pythonExecutableRealPath !== runtime.python.executableRealPath ||
      validation.source.pythonExecutableSha256 !== runtime.python.executableSha256
    ) throw new Error("Committed Station revision failed authoritative static revalidation.");
    this.assertInstrumentInventory(validation.instruments, bundle);
    const descriptor = this.options.stationDraftService.parseValidatedControlDescriptor({
      name: bundle.revision.name,
      stationYaml: bundle.stationYaml,
      ...(descriptorJson ? { controlDescriptorJson: descriptorJson } : {}),
      validatedHash: validation.validatedHash,
      instrumentNames: validation.instruments.map((instrument) => instrument.name),
    }) ?? null;
    if (canonicalJson(descriptor) !== canonicalJson(bundle.controlDescriptor)) {
      throw new Error("Committed Station control descriptor changed during static revalidation.");
    }
    const runtimeAfterValidation = this.options.runtimeEnvironmentService.fingerprint(dependencies);
    this.assertRuntimeMatchesRevision(runtimeAfterValidation, bundle);

    const providerResolved = descriptor
      ? this.providerResolver(descriptor.safetyProvider.providerId, descriptor.safetyProvider.providerRevision)
      : false;
    const executionAuthorizationRecord = this.options.revisionService.findVerifiedDriverExecutionAuthorizationRecord?.(
      bundle.revision.stationRevisionId,
    ) ?? null;
    if (executionAuthorizationRecord) this.assertExecutionAuthorizationMatchesBundle(
      executionAuthorizationRecord.authorization,
      bundle,
    );
    const staticControlReadiness = !descriptor
      ? "missing-safety" as const
      : providerResolved ? "driver-unverified" as const : "provider-unavailable" as const;
    // Execution authorization permits the exact reviewed source to run, but
    // it is not runtime probe evidence. A custom Station remains
    // driver-unverified until the Library persists a current, authenticated
    // probe for this exact revision/runtime/driver set.
    const controlReadiness: DesktopStationSummary["controlReadiness"] = staticControlReadiness;
    if (validation.controlReadiness !== staticControlReadiness) {
      throw new Error("Static Station readiness does not match the exact safety provider authority.");
    }
    const stationId = `qdst_${bundle.revision.stationRevisionId}`;
    const promotedAt = this.now();
    if (!Number.isFinite(promotedAt.valueOf())) throw new Error("Station promotion clock is invalid.");
    const promotion: DesktopStationPromotionEvidence = executionAuthorizationRecord ? {
      schemaVersion: "qdevbot.station-promotion/2",
      stationId,
      stationRevisionId: bundle.revision.stationRevisionId,
      manifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      qcodesValidatedHash: validation.validatedHash,
      controlReadiness,
      providerResolved,
      promotedAt: promotedAt.toISOString(),
      userDriverCodeExecuted: false,
      executionTrustStatus: "authorized",
      executionAuthorizationId: executionAuthorizationRecord.authorization.authorizationId,
      executionAuthoritySha256: executionAuthorizationRecord.authorization.authoritySha256,
    } : {
      schemaVersion: STATION_PROMOTION_POLICY,
      stationId,
      stationRevisionId: bundle.revision.stationRevisionId,
      manifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      qcodesValidatedHash: validation.validatedHash,
      controlReadiness: staticControlReadiness,
      providerResolved,
      promotedAt: promotedAt.toISOString(),
      userDriverCodeExecuted: false,
    };
    const drivers = this.libraryDrivers(bundle);
    const packageDrivers = this.libraryPackageDrivers(bundle);
    const station = this.options.stationRegistry.persistPromotedRevision({
      name: bundle.revision.name,
      stationYaml: bundle.stationYaml,
      stationType: "local",
      controlReadiness,
      controlDescriptor: descriptor ?? undefined,
      driverSources: bundle.drivers.map((driver) => {
        if (
          driver.driverManifest.sourceFileName !== `${driver.binding.moduleName}.py` ||
          driver.driverManifest.sourceSha256 !== driver.binding.sourceSha256 ||
          sha256(driver.source) !== driver.binding.sourceSha256
        ) {
          throw new Error("Committed Station driver source path does not match its reviewed module identity.");
        }
        return { relativePath: driver.driverManifest.sourceFileName, source: driver.source };
      }),
      stationRevisionId: bundle.revision.stationRevisionId,
      stationRevisionManifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      drivers,
      packageDrivers,
      promotion,
      ...(executionAuthorizationRecord ? {
        driverExecutionAuthorization: executionAuthorizationRecord.authorization,
        driverExecutionAuthorizationReceipt: executionAuthorizationRecord.receipt,
      } : {}),
    }, () => {
      this.assertRuntimeMatchesRevision(this.options.runtimeEnvironmentService.fingerprint(dependencies), bundle);
    });
    if (!station.promotion) throw new Error("Promoted Station evidence is unavailable.");
    return { station, promotion: structuredClone(station.promotion) };
  }

  private assertExecutionAuthorizationMatchesBundle(
    authorization: DesktopStationDriverExecutionAuthorization,
    bundle: DesktopStationVerifiedRevisionBundle,
  ): void {
    const authority = authorization.authority;
    const drivers = new Map(authority.drivers.map((driver) => [driver.driverRevisionId, driver]));
    const packageDrivers = new Map((authority.packageDrivers ?? []).map((driver) => [driver.driverRevisionId, driver]));
    const expectsPackageAuthority = (bundle.packageDrivers?.length ?? 0) > 0;
    if (
      authorization.schemaVersion !== (expectsPackageAuthority
        ? "qdevbot.driver-execution-authorization/2" : "qdevbot.driver-execution-authorization/1") ||
      authorization.confirmed !== true || authorization.authorizer !== "local-user" ||
      authorization.scope !== "exact-station-revision" || authorization.userDriverCodeExecuted !== false ||
      authorization.trustedImportCompletionClaimed !== false ||
      sha256(canonicalJson(authority)) !== authorization.authoritySha256 ||
      authority.schemaVersion !== (expectsPackageAuthority
        ? "qdevbot.driver-execution-trust-authority/2" : "qdevbot.driver-execution-trust-authority/1") ||
      authority.policyRevision !== (expectsPackageAuthority
        ? "qdevbot.driver-execution-trust/2" : "qdevbot.driver-execution-trust/1") ||
      authority.stationRevisionId !== bundle.revision.stationRevisionId ||
      authority.manifestSha256 !== bundle.manifestSha256 ||
      authority.runtimeFingerprintHash !== bundle.runtimeFingerprint.fingerprintHash ||
      authority.qcodesValidatedHash !== bundle.qcodesValidatedHash ||
      authority.stationYamlSha256 !== bundle.revision.stationYamlSha256 ||
      authority.controlDescriptorSha256 !== bundle.revision.controlDescriptorSha256 ||
      drivers.size !== bundle.drivers.length ||
      bundle.drivers.some((driver) => {
        const trusted = drivers.get(driver.binding.driverRevisionId);
        return !trusted || trusted.attachmentId !== driver.binding.attachmentId ||
          trusted.reviewId !== driver.binding.reviewId || trusted.sourceSha256 !== driver.binding.sourceSha256 ||
          trusted.reviewedDigest !== driver.binding.reviewedDigest ||
          trusted.capabilityRevisionId !== driver.binding.capabilityRevisionId ||
          trusted.driverManifestSha256 !== sha256(canonicalJson(driver.driverManifest)) ||
          trusted.reviewEvidenceSha256 !== sha256(canonicalJson({
            policyRevision: driver.review.policyRevision,
            driverRevisionId: driver.review.driverRevisionId,
            sourceSha256: driver.review.sourceSha256,
            reviewedDigest: driver.review.reviewedDigest,
            confirmed: driver.review.confirmed,
            reviewer: driver.review.reviewer,
          })) ||
          trusted.moduleName !== driver.binding.moduleName || trusted.className !== driver.binding.className ||
          canonicalJson(trusted.dependencies) !== canonicalJson(driver.binding.dependencies) ||
          sha256(driver.source) !== trusted.sourceSha256;
      }) ||
      (expectsPackageAuthority
        ? packageDrivers.size !== (bundle.packageDrivers?.length ?? 0) ||
          (bundle.packageDrivers ?? []).some((driver) => {
            const trusted = packageDrivers.get(driver.binding.driverRevisionId);
            const attachmentReviewSha256 = sha256(canonicalJson(driver.review));
            return !trusted ||
              trusted.artifactKind !== "installed-package" ||
              trusted.attachmentId !== driver.binding.attachmentId ||
              trusted.reviewId !== driver.binding.reviewId ||
              trusted.authoritySha256 !== driver.binding.authoritySha256 ||
              trusted.reviewedDigest !== driver.binding.reviewedDigest ||
              trusted.capabilityRevisionId !== driver.binding.capabilityRevisionId ||
              trusted.moduleName !== driver.binding.moduleName ||
              trusted.className !== driver.binding.className ||
              canonicalJson(trusted.dependencies) !== canonicalJson(driver.binding.dependencies) ||
              trusted.runtimeFingerprintHash !== driver.binding.runtimeFingerprintHash ||
              canonicalJson(trusted.capabilities) !== canonicalJson(driver.binding.capabilities) ||
              trusted.driverManifestSha256 !== sha256(canonicalJson(driver.driverManifest)) ||
              trusted.attachmentReviewSha256 !== attachmentReviewSha256 ||
              trusted.reviewEvidenceSha256 !== packageReviewEvidenceSha256(driver.binding, attachmentReviewSha256, driver.capabilities) ||
              trusted.capabilitiesSha256 !== packageCapabilitiesSha256(driver.capabilities);
          })
        : authority.packageDrivers !== undefined)
    ) throw new Error("Driver execution authorization does not match the exact committed Station revision.");
  }

  private assertRuntimeMatchesRevision(
    runtime: DesktopRuntimeFingerprint,
    bundle: DesktopStationVerifiedRevisionBundle,
  ): void {
    const packageRuntimeCompatible = (bundle.packageDrivers?.length ?? 0) > 0 &&
      (bundle.packageDrivers ?? []).every((driver) => installedPackageAuthorityMatchesRuntime({
        authority: driver.driverManifest.authority,
        currentRuntime: runtime,
        currentRuntimeIsPackagedManaged:
          this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(runtime) === true,
      }));
    if (
      !runtimeFingerprintEvidenceMatches(runtime, bundle.runtimeFingerprint) &&
      !packageRuntimeCompatible &&
      !frozenSourceAuthorizationRuntimeIsCompatible({
        authorizedRuntimeKind: bundle.runtimeFingerprint.environment.kind,
        authorizedRuntimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
        currentRuntimeFingerprintHash: runtime.fingerprintHash,
        selectedRuntimeKind: runtime.environment.kind,
        selectedRuntimeIsPackagedManaged:
          this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(runtime) === true,
        snapshotRuntimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
        sourceOnlyAuthorization: (bundle.packageDrivers?.length ?? 0) === 0,
      })
    ) throw new Error(
      "Selected runtime environment does not match the committed Station revision. Open Station setup, recheck the current Driver, and commit a new Station revision.",
    );
  }

  private assertBundleSelfConsistent(bundle: DesktopStationVerifiedRevisionBundle, stationRevisionId: string): void {
    const descriptorSha256 = bundle.controlDescriptor ? sha256(canonicalJson(bundle.controlDescriptor)) : null;
    const functionalBindings = bundle.drivers.map((driver) => {
      const { attachmentId: _attachmentId, reviewId: _reviewId, ...binding } = driver.binding;
      if (
        driver.driverManifest.driverRevisionId !== driver.binding.driverRevisionId ||
        driver.driverManifest.sourceFileName !== `${driver.binding.moduleName}.py` ||
        driver.driverManifest.sourceSha256 !== driver.binding.sourceSha256 ||
        driver.driverManifest.sourceSize !== Buffer.byteLength(driver.source) ||
        driver.driverManifest.moduleName !== driver.binding.moduleName ||
        driver.driverManifest.className !== driver.binding.className ||
        canonicalJson(driver.driverManifest.dependencies) !== canonicalJson(driver.binding.dependencies) ||
        driver.driverManifest.reviewedDigest !== driver.binding.reviewedDigest ||
        driver.review.reviewId !== driver.binding.reviewId ||
        driver.review.driverRevisionId !== driver.binding.driverRevisionId ||
        driver.review.sourceSha256 !== driver.binding.sourceSha256 ||
        driver.review.reviewedDigest !== driver.binding.reviewedDigest ||
        sha256(driver.source) !== driver.binding.sourceSha256
      ) throw new Error("Committed Station driver evidence does not match its immutable summary.");
      return binding;
    }).sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    const functionalPackageBindings = (bundle.packageDrivers ?? []).map((driver) => {
      const { attachmentId: _attachmentId, reviewId: _reviewId, ...binding } = driver.binding;
      const authority = driver.driverManifest.authority;
      if (
        driver.driverManifest.driverRevisionId !== driver.binding.driverRevisionId ||
        driver.driverManifest.authoritySha256 !== driver.binding.authoritySha256 ||
        driver.driverManifest.reviewedDigest !== driver.binding.reviewedDigest ||
        driver.driverManifest.reviewPolicyRevision !== "qdevbot.installed-package-driver-review/1" ||
        driver.review.driverRevisionId !== driver.binding.driverRevisionId ||
        driver.review.attachmentId !== driver.binding.attachmentId ||
        driver.review.reviewId !== driver.binding.reviewId ||
        driver.review.authoritySha256 !== driver.binding.authoritySha256 ||
        driver.review.reviewedDigest !== driver.binding.reviewedDigest ||
        authority.moduleName !== driver.binding.moduleName ||
        authority.className !== driver.binding.className ||
        authority.runtimeFingerprintHash !== driver.binding.runtimeFingerprintHash ||
        authority.distribution !== driver.binding.dependencies[0]?.split("==", 1)[0] ||
        `${authority.distribution}==${authority.version}` !== driver.binding.dependencies[0] ||
        driver.capabilities.length !== driver.binding.capabilities.length ||
        driver.binding.capabilities.some((capability) => {
          const evidence = driver.capabilities.find(({ inventory, review }) => (
            inventory.inventoryId === capability.inventoryId && review.reviewId === capability.reviewId
          ));
          return !evidence ||
            evidence.inventory.instrumentName !== capability.instrumentName ||
            evidence.inventory.capabilityContextSha256 !== capability.capabilityContextSha256 ||
            evidence.inventory.structuredModelSha256 !== capability.structuredModelSha256 ||
            evidence.review.reviewedParameterPathsSha256 !== capability.reviewedParameterPathsSha256 ||
            evidence.review.capabilityContextSha256 !== capability.capabilityContextSha256 ||
            evidence.review.structuredModelSha256 !== capability.structuredModelSha256;
        })
      ) throw new Error("Committed installed-package driver evidence does not match its immutable summary.");
      return binding;
    }).sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    const revisionBindings = [...bundle.revision.driverBindings]
      .sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    const revisionPackageBindings = bundle.revision.schemaVersion === "qdevbot.station-revision/2"
      ? [...bundle.revision.packageDriverBindings].sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId))
      : [];
    if (
      bundle.revision.stationRevisionId !== stationRevisionId ||
      !SHA256_PATTERN.test(bundle.manifestSha256) ||
      !SHA256_PATTERN.test(bundle.qcodesValidatedHash) ||
      sha256(bundle.stationYaml) !== bundle.revision.stationYamlSha256 ||
      sha256(JSON.stringify(bundle.normalizedModel)) !== bundle.revision.normalizedModelSha256 ||
      descriptorSha256 !== bundle.revision.controlDescriptorSha256 ||
      bundle.revision.runtimeFingerprintHash !== bundle.runtimeFingerprint.fingerprintHash ||
      bundle.revision.qcodesVersion !== bundle.runtimeFingerprint.packages.qcodes ||
      bundle.revision.qcodesSchemaSha256 !== bundle.runtimeFingerprint.qcodesSchema.sha256 ||
      canonicalJson(functionalBindings) !== canonicalJson(revisionBindings) ||
      canonicalJson(functionalPackageBindings) !== canonicalJson(revisionPackageBindings) ||
      ((bundle.packageDrivers?.length ?? 0) > 0 && bundle.revision.schemaVersion !== "qdevbot.station-revision/2") ||
      ((bundle.packageDrivers?.length ?? 0) === 0 && bundle.revision.schemaVersion === "qdevbot.station-revision/2")
    ) throw new Error("Committed Station revision content does not match its immutable summary.");
  }

  private assertInstrumentInventory(
    actual: Array<{ name: string; driverType: string }>,
    bundle: DesktopStationVerifiedRevisionBundle,
  ): void {
    const driverTypes = new Map(bundle.drivers.map((driver) => [
      driver.binding.driverRevisionId,
      `${driver.binding.moduleName}.${driver.binding.className}`,
    ]));
    for (const driver of bundle.packageDrivers ?? []) {
      driverTypes.set(driver.binding.driverRevisionId, `${driver.binding.moduleName}.${driver.binding.className}`);
    }
    const expected = bundle.normalizedModel.instruments.map((instrument) => {
      const driverType = driverTypes.get(instrument.driverRevisionId);
      if (!driverType) throw new Error("Committed Station model references an unavailable driver revision.");
      return { name: instrument.name, driverType };
    }).sort((left, right) => left.name.localeCompare(right.name));
    const normalizedActual = actual.map(({ name, driverType }) => ({ name, driverType }))
      .sort((left, right) => left.name.localeCompare(right.name));
    if (canonicalJson(normalizedActual) !== canonicalJson(expected)) {
      throw new Error("Committed Station instrument inventory changed during static revalidation.");
    }
  }

  private libraryDrivers(bundle: DesktopStationVerifiedRevisionBundle): DesktopStationLibraryDriver[] {
    return bundle.drivers.map((driver) => ({
      driverRevisionId: driver.binding.driverRevisionId,
      sourceSha256: driver.binding.sourceSha256,
      capabilityRevisionId: driver.binding.capabilityRevisionId,
      moduleName: driver.binding.moduleName,
      className: driver.binding.className,
      dependencies: [...driver.binding.dependencies],
      probeStatus: "not-run" as const,
    })).sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
  }

  private libraryPackageDrivers(bundle: DesktopStationVerifiedRevisionBundle): DesktopStationLibraryPackageDriver[] {
    return (bundle.packageDrivers ?? []).map((driver) => {
      const authority = driver.driverManifest.authority;
      const attachmentReviewSha256 = sha256(canonicalJson(driver.review));
      return {
        artifactKind: "installed-package" as const,
        driverRevisionId: driver.binding.driverRevisionId,
        authoritySha256: driver.binding.authoritySha256,
        authority: structuredClone(authority),
        reviewedDigest: driver.binding.reviewedDigest,
        capabilityRevisionId: driver.binding.capabilityRevisionId,
        moduleName: driver.binding.moduleName,
        className: driver.binding.className,
        dependencies: [...driver.binding.dependencies],
        runtimeFingerprintHash: driver.binding.runtimeFingerprintHash,
        distribution: authority.distribution,
        version: authority.version,
        driverManifestSha256: sha256(canonicalJson(driver.driverManifest)),
        attachmentReviewSha256,
        reviewEvidenceSha256: packageReviewEvidenceSha256(driver.binding, attachmentReviewSha256, driver.capabilities),
        capabilitiesSha256: packageCapabilitiesSha256(driver.capabilities),
        capabilities: structuredClone(driver.binding.capabilities),
        probeStatus: "not-run" as const,
      };
    }).sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
  }
}

export function promotedStationSummary(station: DesktopStationRecord): DesktopStationSummary {
  return {
    stationId: station.stationId,
    name: station.name,
    snapshotId: station.snapshotId,
    profilePath: station.profilePath,
    profileHash: station.profileHash,
    stationType: station.stationType,
    health: station.health,
    safetyLock: station.safetyLock,
    controlReadiness: station.controlReadiness,
    controlDescriptorHash: station.controlDescriptorHash,
    safetyProvider: station.safetyProvider ? structuredClone(station.safetyProvider) : undefined,
    stationRevisionId: station.stationRevisionId,
    stationRevisionManifestSha256: station.stationRevisionManifestSha256,
    runtimeFingerprintHash: station.runtimeFingerprintHash,
    drivers: station.drivers ? structuredClone(station.drivers) : undefined,
    packageDrivers: station.packageDrivers ? structuredClone(station.packageDrivers) : undefined,
    promotion: station.promotion ? structuredClone(station.promotion) : undefined,
    executionTrustStatus: station.executionTrustStatus,
    driverExecutionAuthorization: station.driverExecutionAuthorization
      ? structuredClone(station.driverExecutionAuthorization) : undefined,
  };
}
