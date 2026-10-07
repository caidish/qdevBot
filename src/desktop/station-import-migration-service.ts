import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type {
  DesktopStationAssistantDraft,
  DesktopStationAssistantImportAuthority,
  DesktopStationAssistantImportAuthorityV1,
  DesktopStationAssistantImportAuthorityV2,
  DesktopStationAssistantImportBindingV1,
  DesktopStationAssistantImportBindingV2,
  DesktopStationAssistantImportMigration,
  DesktopStationAssistantImportMigrationV1,
  DesktopStationAssistantImportMigrationV2,
  DesktopStationAssistantProfileCandidate,
  DesktopStationControlDescriptorV1,
  DesktopStationDraftIssue,
} from "./contract.js";
import type { DesktopStationRegistry } from "./station-registry.js";
import type { DesktopStationDraftService } from "./station-draft-service.js";
import type { DesktopStationDriverAssistantService } from "./station-driver-assistant-service.js";
import type {
  DesktopInstalledPackageDriverCapabilityInspection,
  DesktopStationDriverCapabilityService,
} from "./station-driver-capability-service.js";
import { pinStationImportFile, type PinnedStationImportFile } from "./station-import-file.js";
import type { DesktopStructuredStationV1 } from "./station-yaml-builder-service.js";

const MIGRATION_POLICY_REVISION = "qdevbot.station-import-migration/1" as const;
const PACKAGE_MIGRATION_POLICY_REVISION = "qdevbot.station-import-migration/2" as const;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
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
  if (encoded === undefined) throw new Error("Imported Station migration contains an unsupported value.");
  return encoded;
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error(`${label} contains unknown fields.`);
}

function same(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function codeUnitCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

interface DerivedMigration {
  draft: DesktopStationAssistantDraft;
  migration: DesktopStationAssistantImportMigration;
  controlDescriptor: DesktopStationControlDescriptorV1 | null;
  qcodesVersion: string;
  qcodesSchemaSha256: string;
  pythonExecutableSha256: string;
  capabilityModel: DesktopStructuredStationV1 | null;
  capabilityContextSha256: string | null;
  sourceGuard: {
    assertUnchanged(): void;
    close(): void;
  };
}

export interface DesktopStationImportMigrationServiceOptions {
  stationRegistry: () => DesktopStationRegistry;
  stationDraftService: Pick<DesktopStationDraftService, "validate" | "parseValidatedControlDescriptor">;
  driverAssistant: Pick<DesktopStationDriverAssistantService,
    "getDraft" | "getProfileCandidate" | "listDriverAttachments" | "saveImportedProfileCandidate">;
  driverCapabilityService: Pick<DesktopStationDriverCapabilityService,
    "findReviewedInstalledPackageParameterCapability">;
}

/** Backend-owned migration of an imported, immutable Library Station into a
 * reviewed structured candidate. The public apply call only acknowledges the
 * exact projection; it never supplies YAML, a model, or a control descriptor. */
export class DesktopStationImportMigrationService {
  constructor(private readonly options: DesktopStationImportMigrationServiceOptions) {}

  async inspect(draftId: string): Promise<{
    draft: DesktopStationAssistantDraft;
    migration: DesktopStationAssistantImportMigration;
  }> {
    const derived = await this.derive(draftId);
    try {
      derived.sourceGuard.assertUnchanged();
      return { draft: derived.draft, migration: derived.migration };
    } finally {
      derived.sourceGuard.close();
    }
  }

  async withInstalledPackageCapabilityInspection<T>(input: {
    draftId: string;
    expectedDraftRevision: number;
    expectedMigrationSha256: string;
    instrumentName: string;
  }, operation: (
    inspection: Omit<DesktopInstalledPackageDriverCapabilityInspection, "runtimeFingerprint">,
  ) => Promise<T>): Promise<T> {
    const derived = await this.derive(input.draftId);
    try {
      if (
        derived.draft.revision !== input.expectedDraftRevision ||
        derived.migration.migrationSha256 !== input.expectedMigrationSha256 ||
        derived.migration.schemaVersion !== PACKAGE_MIGRATION_POLICY_REVISION
      ) throw new Error("Installed package capability migration changed; reload it before inspection.");
      if (!derived.capabilityModel) {
        throw new Error("Attach and review every required Station driver before inspecting installed package parameters.");
      }
      if (derived.migration.status !== "waiting-for-capabilities") {
        throw new Error("This Station is not awaiting an installed package parameter review.");
      }
      const bindings = derived.migration.bindings.filter((binding) => binding.instrumentName === input.instrumentName);
      const instruments = derived.migration.instruments.filter((instrument) => instrument.name === input.instrumentName);
      if (bindings.length !== 1 || instruments.length !== 1 || instruments[0]!.bindingStatus !== "capability-review-required") {
        throw new Error("Installed package capability instrument is not awaiting review.");
      }
      const binding = bindings[0]!;
      if (binding.artifactKind !== "installed-package") {
        throw new Error("Installed package capability binding kind changed before inspection.");
      }
      const attachments = derived.draft.installedPackageDriverAttachments.filter((attachment) => (
        attachment.attachmentId === binding.attachmentId && attachment.driverRevisionId === binding.driverRevisionId &&
        attachment.driverReview.reviewId === binding.reviewId && attachment.driver.authoritySha256 === binding.authoritySha256
      ));
      if (attachments.length !== 1) throw new Error("Installed package capability attachment changed before inspection.");
      const attachment = attachments[0]!;
      const result = await operation({
        draftId: derived.draft.draftId,
        draftRevision: derived.draft.revision,
        capabilityContextSha256: derived.capabilityContextSha256!,
        driver: {
          driverRevisionId: attachment.driverRevisionId,
          authoritySha256: attachment.driver.authoritySha256,
          authority: structuredClone(attachment.driver.authority),
        },
        attachmentReview: {
          reviewId: attachment.driverReview.reviewId,
          driverRevisionId: attachment.driverReview.driverRevisionId,
          authoritySha256: attachment.driverReview.authoritySha256,
          confirmed: true,
        },
        model: structuredClone(derived.capabilityModel),
        structuredModelSha256: sha256(canonicalJson(derived.capabilityModel)),
        instrumentName: input.instrumentName,
      });
      derived.sourceGuard.assertUnchanged();
      const current = await this.derive(input.draftId);
      try {
        if (
          current.draft.revision !== input.expectedDraftRevision ||
          current.migration.migrationSha256 !== input.expectedMigrationSha256
        ) throw new Error("Installed package capability migration changed during inspection.");
      } finally {
        current.sourceGuard.close();
      }
      return result;
    } finally {
      derived.sourceGuard.close();
    }
  }

  async apply(input: {
    draftId: string;
    expectedDraftRevision: number;
    expectedCandidateRevision: number | null;
    expectedMigrationSha256: string;
    controlDescriptor: DesktopStationControlDescriptorV1 | null;
    bindings: Array<{
      artifactKind?: "source" | "installed-package";
      instrumentName: string;
      importedDriverType: string;
      attachmentId: string;
      driverRevisionId: string;
      reviewId: string;
    }>;
  }): Promise<{
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate;
    migration: DesktopStationAssistantImportMigration;
  }> {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedDraftRevision", "expectedCandidateRevision", "expectedMigrationSha256", "bindings", "controlDescriptor",
    ], "Imported Station migration apply request");
    if (
      !UUID_PATTERN.test(input.draftId) ||
      !Number.isInteger(input.expectedDraftRevision) || input.expectedDraftRevision < 1 ||
      (input.expectedCandidateRevision !== null && (!Number.isInteger(input.expectedCandidateRevision) || input.expectedCandidateRevision < 1)) ||
      !SHA256_PATTERN.test(input.expectedMigrationSha256) || !Array.isArray(input.bindings) || input.bindings.length > 64 ||
      (input.controlDescriptor !== null && (
        !input.controlDescriptor || typeof input.controlDescriptor !== "object" || Array.isArray(input.controlDescriptor)
      ))
    ) throw new Error("Imported Station migration apply request is invalid.");
    for (const binding of input.bindings) {
      if (!binding || typeof binding !== "object" || Array.isArray(binding)) throw new Error("Imported Station migration binding is invalid.");
      exactKeys(binding as unknown as Record<string, unknown>, [
        "artifactKind", "instrumentName", "importedDriverType", "attachmentId", "driverRevisionId", "reviewId",
      ], "Imported Station migration binding");
      if (
        (binding.artifactKind !== undefined && binding.artifactKind !== "source" && binding.artifactKind !== "installed-package") ||
        typeof binding.instrumentName !== "string" || typeof binding.importedDriverType !== "string" ||
        !UUID_PATTERN.test(binding.attachmentId) || !SHA256_PATTERN.test(binding.driverRevisionId) ||
        !UUID_PATTERN.test(binding.reviewId)
      ) throw new Error("Imported Station migration binding is invalid.");
    }

    const derived = await this.derive(input.draftId);
    try {
      if (derived.draft.revision !== input.expectedDraftRevision) {
        throw new Error("Station draft changed; reload it before applying the import migration.");
      }
      if (derived.migration.migrationSha256 !== input.expectedMigrationSha256) {
        throw new Error("Imported Station migration changed; reload it before applying.");
      }
      if (derived.migration.status !== "ready" || !derived.migration.model) {
        throw new Error("Imported Station migration is unsupported or not ready.");
      }
      const expectedBindings = derived.migration.bindings.map((binding) => ({
        ...(derived.migration.schemaVersion === "qdevbot.station-import-migration/2"
          ? { artifactKind: (binding as DesktopStationAssistantImportBindingV2).artifactKind }
          : {}),
        instrumentName: binding.instrumentName,
        importedDriverType: binding.importedDriverType,
        attachmentId: binding.attachmentId,
        driverRevisionId: binding.driverRevisionId,
        reviewId: binding.reviewId,
      }));
      if (!same(input.bindings, expectedBindings)) {
        throw new Error("Imported Station migration bindings changed; reload them before applying.");
      }
      if (
        derived.controlDescriptor !== null && input.controlDescriptor !== null &&
        !same(input.controlDescriptor, derived.controlDescriptor)
      ) {
        throw new Error("An imported Station control descriptor cannot be replaced during migration.");
      }

      const authority: DesktopStationAssistantImportAuthority = derived.migration.schemaVersion === "qdevbot.station-import-migration/2" ? {
        schemaVersion: "qdevbot.station-import-authority/2",
        stationId: derived.migration.stationId,
        stationProfileSha256: derived.migration.stationProfileSha256,
        controlDescriptorSha256: derived.migration.controlDescriptorSha256,
        migrationPolicyRevision: PACKAGE_MIGRATION_POLICY_REVISION,
        migrationSha256: derived.migration.migrationSha256,
        qcodesVersion: derived.qcodesVersion,
        qcodesSchemaSha256: derived.qcodesSchemaSha256,
        pythonExecutableSha256: derived.pythonExecutableSha256,
        bindings: structuredClone(derived.migration.bindings),
      } satisfies DesktopStationAssistantImportAuthorityV2 : {
        schemaVersion: "qdevbot.station-import-authority/1",
        stationId: derived.migration.stationId,
        stationProfileSha256: derived.migration.stationProfileSha256,
        controlDescriptorSha256: derived.migration.controlDescriptorSha256,
        migrationPolicyRevision: MIGRATION_POLICY_REVISION,
        migrationSha256: derived.migration.migrationSha256,
        qcodesVersion: derived.qcodesVersion,
        qcodesSchemaSha256: derived.qcodesSchemaSha256,
        pythonExecutableSha256: derived.pythonExecutableSha256,
        bindings: structuredClone(derived.migration.bindings),
      } satisfies DesktopStationAssistantImportAuthorityV1;
      derived.sourceGuard.assertUnchanged();
      const saved = this.options.driverAssistant.saveImportedProfileCandidate({
        draftId: input.draftId,
        expectedDraftRevision: input.expectedDraftRevision,
        expectedCandidateRevision: input.expectedCandidateRevision,
        model: derived.migration.model,
        controlDescriptor: derived.controlDescriptor ?? input.controlDescriptor,
        importAuthority: authority,
        assertSourceCurrent: () => derived.sourceGuard.assertUnchanged(),
      });
      // saveImportedProfileCandidate performs the last guard assertion under
      // the draft/candidate lock. That assertion is the linearization point:
      // a concurrent source mutation after it is ordered after this candidate
      // publication and must invalidate the next preview, not turn a completed
      // publication into an error with a hidden durable side effect.
      return { ...saved, migration: derived.migration };
    } finally {
      derived.sourceGuard.close();
    }
  }

  async assertCurrentCandidate(draftId: string, expectedDraftRevision: number): Promise<void> {
    const state = this.options.driverAssistant.getProfileCandidate(draftId);
    if (!state.draft.importSource) return;
    if (state.draft.revision !== expectedDraftRevision || state.stale || !state.candidate) {
      throw new Error("Imported Station candidate is missing or stale.");
    }
    if (state.candidate.schemaVersion !== "qdevbot.station-assistant-candidate/2" || !state.candidate.importAuthority) {
      throw new Error("Imported Station candidate is missing its migration authority.");
    }
    const derived = await this.derive(draftId);
    try {
      this.assertCandidateMatchesDerived(state.candidate, expectedDraftRevision, derived);
      derived.sourceGuard.assertUnchanged();
    } finally {
      derived.sourceGuard.close();
    }
  }

  async withCurrentCandidateGuard<T>(
    draftId: string,
    expectedDraftRevision: number,
    operation: (assertSourceCurrent?: () => void) => Promise<T>,
  ): Promise<T> {
    const state = this.options.driverAssistant.getProfileCandidate(draftId);
    if (!state.draft.importSource) return operation();
    if (state.draft.revision !== expectedDraftRevision || state.stale || !state.candidate) {
      throw new Error("Imported Station candidate is missing or stale.");
    }
    if (state.candidate.schemaVersion !== "qdevbot.station-assistant-candidate/2" || !state.candidate.importAuthority) {
      throw new Error("Imported Station candidate is missing its migration authority.");
    }
    const derived = await this.derive(draftId);
    try {
      this.assertCandidateMatchesDerived(state.candidate, expectedDraftRevision, derived);
      derived.sourceGuard.assertUnchanged();
      const result = await operation(() => derived.sourceGuard.assertUnchanged());
      // The real profile service invokes the supplied assertion inside its
      // token/revision critical section. Do not post-fail after its durable
      // commit point; later source drift is rejected by the next operation.
      return result;
    } finally {
      derived.sourceGuard.close();
    }
  }

  private assertCandidateMatchesDerived(
    candidate: Extract<DesktopStationAssistantProfileCandidate, { schemaVersion: "qdevbot.station-assistant-candidate/2" }>,
    expectedDraftRevision: number,
    derived: DerivedMigration,
  ): void {
    if (derived.draft.revision !== expectedDraftRevision || derived.migration.status !== "ready" || !derived.migration.model) {
      throw new Error("Imported Station source or reviewed driver bindings are no longer ready.");
    }
    const authority: DesktopStationAssistantImportAuthority = derived.migration.schemaVersion === "qdevbot.station-import-migration/2" ? {
      schemaVersion: "qdevbot.station-import-authority/2",
      stationId: derived.migration.stationId,
      stationProfileSha256: derived.migration.stationProfileSha256,
      controlDescriptorSha256: derived.migration.controlDescriptorSha256,
      migrationPolicyRevision: PACKAGE_MIGRATION_POLICY_REVISION,
      migrationSha256: derived.migration.migrationSha256,
      qcodesVersion: derived.qcodesVersion,
      qcodesSchemaSha256: derived.qcodesSchemaSha256,
      pythonExecutableSha256: derived.pythonExecutableSha256,
      bindings: derived.migration.bindings,
    } satisfies DesktopStationAssistantImportAuthorityV2 : {
      schemaVersion: "qdevbot.station-import-authority/1",
      stationId: derived.migration.stationId,
      stationProfileSha256: derived.migration.stationProfileSha256,
      controlDescriptorSha256: derived.migration.controlDescriptorSha256,
      migrationPolicyRevision: MIGRATION_POLICY_REVISION,
      migrationSha256: derived.migration.migrationSha256,
      qcodesVersion: derived.qcodesVersion,
      qcodesSchemaSha256: derived.qcodesSchemaSha256,
      pythonExecutableSha256: derived.pythonExecutableSha256,
      bindings: derived.migration.bindings,
    } satisfies DesktopStationAssistantImportAuthorityV1;
    if (
      !same(candidate.importAuthority, authority) ||
      !same(candidate.model, derived.migration.model) ||
      (derived.controlDescriptor !== null && !same(candidate.controlDescriptor, derived.controlDescriptor))
    ) throw new Error("Imported Station candidate no longer matches its exact source migration authority.");
  }

  private async derive(draftId: string): Promise<DerivedMigration> {
    const draft = this.options.driverAssistant.getDraft(draftId);
    if (!draft.importSource) throw new Error("Only an imported Station draft has a migration projection.");
    const registry = this.options.stationRegistry();
    const station = registry.get(draft.importSource.stationId);
    if (station.stationType !== "local" || station.origin !== "import" || station.promotion) {
      throw new Error("Imported Station migration source is no longer an imported local Library Station.");
    }
    const stationRoot = join(registry.registryPath, station.stationId);
    const canonicalStationRoot = join(realpathSync(registry.registryPath), station.stationId);
    const expectedProfilePath = join(stationRoot, "station.yaml");
    const expectedDescriptorPath = join(stationRoot, "station.control.json");
    if (
      station.profilePath !== expectedProfilePath ||
      (station.controlDescriptorPath !== undefined && station.controlDescriptorPath !== expectedDescriptorPath) ||
      (station.controlDescriptorPath === undefined) !== (station.controlDescriptorHash === undefined)
    ) throw new Error("Imported Station Library paths are inconsistent.");
    if (
      station.profileHash !== draft.importSource.stationProfileSha256 ||
      station.importedAt !== draft.importSource.importedAt
    ) throw new Error("Imported Station source authority changed after the Assistant draft was opened.");

    let profilePin: PinnedStationImportFile | null = null;
    let descriptorPin: PinnedStationImportFile | null = null;
    try {
      profilePin = pinStationImportFile(
        station.profilePath,
        256 * 1024,
        "Imported Library Station Profile",
        canonicalStationRoot,
      );
      descriptorPin = station.controlDescriptorPath
        ? pinStationImportFile(
            station.controlDescriptorPath,
            256 * 1024,
            "Imported Library Station control descriptor",
            canonicalStationRoot,
          )
        : null;
    } catch (error) {
      profilePin?.close();
      descriptorPin?.close();
      throw error;
    }
    const sourceGuard = {
      assertUnchanged: (): void => {
        profilePin!.assertUnchanged();
        descriptorPin?.assertUnchanged();
      },
      close: (): void => {
        descriptorPin?.close();
        profilePin?.close();
      },
    };
    let sourceGuardHandedOff = false;
    try {
    const stationYaml = profilePin.text;
    if (sha256(stationYaml) !== station.profileHash) {
      sourceGuard.close();
      throw new Error("Imported Station Profile changed after Library validation.");
    }
    const controlDescriptorJson = descriptorPin?.text;
    if (controlDescriptorJson !== undefined && sha256(controlDescriptorJson) !== station.controlDescriptorHash) {
      sourceGuard.close();
      throw new Error("Imported Station control descriptor changed after Library validation.");
    }
    let validation;
    try {
      validation = await this.options.stationDraftService.validate({
      name: draft.name,
      stationYaml,
      controlDescriptorJson,
      });
      sourceGuard.assertUnchanged();
    } catch (error) {
      sourceGuard.close();
      throw error;
    }
    const validatedInventory = validation.instruments
      .map(({ name, driverType }) => ({ name, driverType }))
      .sort((left, right) => codeUnitCompare(left.name, right.name));
    const sourceInventory = [...draft.importSource.instruments]
      .sort((left, right) => codeUnitCompare(left.name, right.name));
    if (
      !validation.importable || !validation.validatedHash ||
      validation.controlReadiness !== station.controlReadiness ||
      draft.importSource.controlReadiness !== station.controlReadiness ||
      !same(validatedInventory, sourceInventory)
    ) {
      sourceGuard.close();
      throw new Error("Imported Station no longer matches its validated Library record.");
    }

    const controlDescriptor = this.options.stationDraftService.parseValidatedControlDescriptor({
      name: draft.name,
      stationYaml,
      controlDescriptorJson,
      validatedHash: validation.validatedHash,
      instrumentNames: validation.instruments.map((instrument) => instrument.name),
    }) ?? null;
    const projection = validation.assistantMigration ?? {
      schemaVersion: "qdevbot.station-import-projection/1" as const,
      template: null,
      issues: [{
        severity: "error" as const,
        code: "IMPORT_CONFIG_UNAVAILABLE",
        path: "$.stationYaml",
        message: "The selected QCoDeS parser did not produce a migration-safe Station mapping.",
      }],
    };
    const issues: DesktopStationDraftIssue[] = projection.issues.map((issue) => ({ ...issue }));
    const attachmentState = this.options.driverAssistant.listDriverAttachments(draftId);
    if (attachmentState.draft.revision !== draft.revision) {
      sourceGuard.close();
      throw new Error("Imported Station draft changed while its migration was being derived; reload it.");
    }
    const attachments = attachmentState.attachments;
    const instruments: DesktopStationAssistantImportMigration["instruments"] = [];
    const bindings: DesktopStationAssistantImportBindingV2[] = [];
    const importedTypes = new Set(sourceInventory.map(({ driverType }) => driverType));
    const usesPackageAuthority = draft.installedPackageDriverAttachments.some(({ driver }) => (
      importedTypes.has(driver.authority.importedDriverType)
    ));

    for (const sourceInstrument of sourceInventory) {
      const sourceMatches = attachments
        .filter(({ driver }) => `${driver.moduleName}.${driver.className}` === sourceInstrument.driverType)
        .map(({ attachment, driver }) => ({
          artifactKind: "source" as const,
          attachmentId: attachment.attachmentId,
          driverRevisionId: driver.driverRevisionId,
          reviewId: attachment.driverReview?.reviewId,
          reviewStatus: attachment.reviewStatus,
          sourceSha256: driver.sourceSha256,
          reviewedDigest: attachment.driverReview?.reviewedDigest,
        }));
      const packageMatches = draft.installedPackageDriverAttachments
        .filter(({ driver }) => driver.authority.importedDriverType === sourceInstrument.driverType)
        .map(({ attachmentId, driverRevisionId, driver, driverReview, reviewStatus }) => ({
          artifactKind: "installed-package" as const,
          attachmentId,
          driverRevisionId,
          reviewId: driverReview.reviewId,
          reviewStatus,
          authoritySha256: driver.authoritySha256,
          reviewedDigest: driverReview.reviewedDigest,
        }));
      const matches = [...sourceMatches, ...packageMatches]
        .sort((left, right) => codeUnitCompare(left.attachmentId, right.attachmentId));
      const confirmed = matches.filter((match) => match.reviewStatus === "confirmed" && match.reviewId);
      const bindingStatus = matches.length === 0
          ? "missing" as const
          : confirmed.length === 0
            ? "review-required" as const
            : confirmed.length > 1
              ? "ambiguous" as const
              : confirmed[0]!.artifactKind === "installed-package"
                ? "capability-review-required" as const
              : "bound" as const;
      instruments.push({
        name: sourceInstrument.name,
        driverType: sourceInstrument.driverType,
        bindingStatus,
        matches: matches.map((match) => ({
          ...(usesPackageAuthority || match.artifactKind === "installed-package" ? { artifactKind: match.artifactKind } : {}),
          attachmentId: match.attachmentId,
          driverRevisionId: match.driverRevisionId,
          ...(match.reviewId ? { reviewId: match.reviewId } : {}),
          reviewStatus: match.reviewStatus,
        })),
      });
      if (bindingStatus === "ambiguous") {
        issues.push({
          severity: "error",
          code: "IMPORT_DRIVER_BINDING_AMBIGUOUS",
          path: `$.stationYaml.instruments.${sourceInstrument.name}.type`,
          message: "More than one reviewed attachment claims this exact imported driver type.",
        });
      }
      if (bindingStatus === "capability-review-required") {
        issues.push({
          severity: "warning",
          code: "IMPORT_PACKAGE_CAPABILITY_REVIEW_REQUIRED",
          path: `$.stationYaml.instruments.${sourceInstrument.name}.type`,
          message: "The installed-package attachment is exact, but its constructor and parameter capabilities still require an authorized package-mode review.",
        });
      }
      if (bindingStatus === "bound" || bindingStatus === "capability-review-required") {
        const match = confirmed[0]!;
        bindings.push(match.artifactKind === "installed-package" ? {
          artifactKind: "installed-package",
          instrumentName: sourceInstrument.name,
          importedDriverType: sourceInstrument.driverType,
          attachmentId: match.attachmentId,
          driverRevisionId: match.driverRevisionId,
          authoritySha256: match.authoritySha256,
          reviewId: match.reviewId!,
          reviewedDigest: match.reviewedDigest!,
        } : {
          artifactKind: "source",
          instrumentName: sourceInstrument.name,
          importedDriverType: sourceInstrument.driverType,
          attachmentId: match.attachmentId,
          driverRevisionId: match.driverRevisionId,
          sourceSha256: match.sourceSha256,
          reviewId: match.reviewId!,
          reviewedDigest: match.reviewedDigest!,
        });
      }
    }

    const templateByName = new Map(projection.template?.instruments.map((instrument) => [instrument.name, instrument]) ?? []);
    const bindingByName = new Map(bindings.map((binding) => [binding.instrumentName, binding]));
    const initiallyProjectable = !issues.some((issue) => issue.severity === "error") &&
      instruments.every((instrument) => ["bound", "capability-review-required"].includes(instrument.bindingStatus));
    const capabilityModel: DesktopStructuredStationV1 | null = initiallyProjectable && projection.template
      ? {
          schemaVersion: "qdevbot.station-yaml-builder/1",
          instruments: sourceInventory.map(({ name }) => {
            const template = templateByName.get(name);
            const binding = bindingByName.get(name);
            if (!template || !binding) throw new Error("Imported Station migration projection lost an instrument.");
            return {
              name: template.name,
              driverRevisionId: binding.driverRevisionId,
              ...(template.address !== undefined ? { address: template.address } : {}),
              ...(template.port !== undefined ? { port: template.port } : {}),
              init: structuredClone(template.init),
              parameters: structuredClone(template.parameters),
            };
          }),
        }
      : null;
    const capabilityContextSha256 = capabilityModel ? sha256(canonicalJson({
      schemaVersion: "qdevbot.station-import-package-capability-context/1",
      draftId: draft.draftId,
      draftRevision: draft.revision,
      stationId: station.stationId,
      stationProfileSha256: station.profileHash,
      qcodesVersion: validation.source.qcodesVersion,
      qcodesSchemaSha256: validation.source.qcodesSchemaHash,
      pythonExecutableSha256: validation.source.pythonExecutableSha256,
      template: projection.template,
      bindings,
      model: capabilityModel,
    })) : null;
    if (capabilityModel) {
      const structuredModelSha256 = sha256(canonicalJson(capabilityModel));
      for (const instrument of instruments) {
        if (instrument.bindingStatus !== "capability-review-required") continue;
        const binding = bindingByName.get(instrument.name);
        if (!binding || binding.artifactKind !== "installed-package") {
          throw new Error("Imported Station package capability binding disappeared.");
        }
        const attachment = draft.installedPackageDriverAttachments.find((candidate) => (
          candidate.attachmentId === binding.attachmentId && candidate.driverRevisionId === binding.driverRevisionId &&
          candidate.driver.authoritySha256 === binding.authoritySha256 && candidate.driverReview.reviewId === binding.reviewId
        ));
        if (!attachment) throw new Error("Imported Station package capability attachment changed.");
        const reviewed = this.options.driverCapabilityService.findReviewedInstalledPackageParameterCapability({
          driverRevisionId: binding.driverRevisionId,
          authoritySha256: binding.authoritySha256,
          attachmentReviewId: binding.reviewId,
          draftId: draft.draftId,
          draftRevision: draft.revision,
          capabilityContextSha256: capabilityContextSha256!,
          runtimeFingerprintHash: attachment.driver.authority.runtimeFingerprintHash,
          structuredModelSha256,
          instrumentName: instrument.name,
        });
        if (!reviewed) continue;
        instrument.bindingStatus = "bound";
        binding.capabilityInventoryId = reviewed.inventory.inventoryId;
        binding.capabilityReviewId = reviewed.review.reviewId;
        binding.reviewedParameterPathsSha256 = reviewed.review.reviewedParameterPathsSha256;
        binding.structuredModelSha256 = structuredModelSha256;
        binding.capabilityContextSha256 = capabilityContextSha256!;
        const warningPath = `$.stationYaml.instruments.${instrument.name}.type`;
        const warningIndex = issues.findIndex((issue) => (
          issue.code === "IMPORT_PACKAGE_CAPABILITY_REVIEW_REQUIRED" && issue.path === warningPath
        ));
        if (warningIndex >= 0) issues.splice(warningIndex, 1);
      }
    }
    const allBound = instruments.every((instrument) => instrument.bindingStatus === "bound");
    const hardBlocked = issues.some((issue) => issue.severity === "error") ||
      instruments.some((instrument) => ["ambiguous", "unsupported-package-driver"].includes(instrument.bindingStatus));
    const awaitingCapabilities = instruments.some((instrument) => instrument.bindingStatus === "capability-review-required");
    const awaitingDrivers = instruments.some((instrument) => ["missing", "review-required"].includes(instrument.bindingStatus));
    const model: DesktopStructuredStationV1 | null = !hardBlocked && allBound ? capabilityModel : null;
    const status: DesktopStationAssistantImportMigration["status"] = hardBlocked
      ? "blocked"
      : awaitingDrivers
        ? "waiting-for-drivers"
      : awaitingCapabilities
        ? "waiting-for-capabilities"
      : allBound && model
        ? "ready"
        : "waiting-for-drivers";
    const controlDescriptorSha256 = station.controlDescriptorHash ?? null;
    const effectiveBindings = usesPackageAuthority
      ? bindings
      : bindings.map(({ artifactKind: _artifactKind, ...binding }) => binding as DesktopStationAssistantImportBindingV1);
    const migrationAuthority = {
      schemaVersion: usesPackageAuthority ? PACKAGE_MIGRATION_POLICY_REVISION : MIGRATION_POLICY_REVISION,
      draftId: draft.draftId,
      draftRevision: draft.revision,
      stationId: station.stationId,
      stationProfileSha256: station.profileHash,
      controlDescriptorSha256,
      qcodesVersion: validation.source.qcodesVersion,
      qcodesSchemaSha256: validation.source.qcodesSchemaHash,
      pythonExecutableSha256: validation.source.pythonExecutableSha256,
      template: projection.template,
      instruments,
      bindings: effectiveBindings,
      model,
      issues,
    };
    const migrationCommon = {
      draftId: draft.draftId,
      draftRevision: draft.revision,
      stationId: station.stationId,
      stationProfileSha256: station.profileHash,
      controlDescriptorSha256,
      migrationSha256: sha256(canonicalJson(migrationAuthority)),
      status,
      instruments,
      bindings: effectiveBindings,
      model,
      issues,
      userDriverCodeExecuted: false as const,
    };
    const migration: DesktopStationAssistantImportMigration = usesPackageAuthority ? {
      ...migrationCommon,
      schemaVersion: PACKAGE_MIGRATION_POLICY_REVISION,
      status: status as DesktopStationAssistantImportMigrationV2["status"],
      bindings: effectiveBindings as DesktopStationAssistantImportBindingV2[],
    } satisfies DesktopStationAssistantImportMigrationV2 : {
      ...migrationCommon,
      schemaVersion: MIGRATION_POLICY_REVISION,
      status: status as DesktopStationAssistantImportMigrationV1["status"],
      bindings: effectiveBindings as DesktopStationAssistantImportBindingV1[],
    } satisfies DesktopStationAssistantImportMigrationV1;
    sourceGuardHandedOff = true;
    return {
      draft,
      migration,
      controlDescriptor,
      qcodesVersion: validation.source.qcodesVersion,
      qcodesSchemaSha256: validation.source.qcodesSchemaHash,
      pythonExecutableSha256: validation.source.pythonExecutableSha256,
      capabilityModel,
      capabilityContextSha256,
      sourceGuard,
    };
    } finally {
      if (!sourceGuardHandedOff) sourceGuard.close();
    }
  }
}
