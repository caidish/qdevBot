import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import type {
  DesktopStationAssistantDraft,
  DesktopStationAssistantImportAuthorityV1,
  DesktopStationAssistantImportBindingV1,
  DesktopStationAssistantImportMigration,
  DesktopStationAssistantProfileCandidate,
  DesktopStationControlDescriptorV1,
  DesktopStationDraftIssue,
} from "./contract.js";
import type { DesktopStationRegistry } from "./station-registry.js";
import type { DesktopStationDraftService } from "./station-draft-service.js";
import type { DesktopStationDriverAssistantService } from "./station-driver-assistant-service.js";
import { pinStationImportFile, type PinnedStationImportFile } from "./station-import-file.js";
import type { DesktopStructuredStationV1 } from "./station-yaml-builder-service.js";

const MIGRATION_POLICY_REVISION = "qdevbot.station-import-migration/1" as const;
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

  async apply(input: {
    draftId: string;
    expectedDraftRevision: number;
    expectedCandidateRevision: number | null;
    expectedMigrationSha256: string;
    bindings: Array<{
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
      "draftId", "expectedDraftRevision", "expectedCandidateRevision", "expectedMigrationSha256", "bindings",
    ], "Imported Station migration apply request");
    if (
      !UUID_PATTERN.test(input.draftId) ||
      !Number.isInteger(input.expectedDraftRevision) || input.expectedDraftRevision < 1 ||
      (input.expectedCandidateRevision !== null && (!Number.isInteger(input.expectedCandidateRevision) || input.expectedCandidateRevision < 1)) ||
      !SHA256_PATTERN.test(input.expectedMigrationSha256) || !Array.isArray(input.bindings) || input.bindings.length > 64
    ) throw new Error("Imported Station migration apply request is invalid.");
    for (const binding of input.bindings) {
      if (!binding || typeof binding !== "object" || Array.isArray(binding)) throw new Error("Imported Station migration binding is invalid.");
      exactKeys(binding as unknown as Record<string, unknown>, [
        "instrumentName", "importedDriverType", "attachmentId", "driverRevisionId", "reviewId",
      ], "Imported Station migration binding");
      if (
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
        instrumentName: binding.instrumentName,
        importedDriverType: binding.importedDriverType,
        attachmentId: binding.attachmentId,
        driverRevisionId: binding.driverRevisionId,
        reviewId: binding.reviewId,
      }));
      if (!same(input.bindings, expectedBindings)) {
        throw new Error("Imported Station migration bindings changed; reload them before applying.");
      }

      const authority: DesktopStationAssistantImportAuthorityV1 = {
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
      };
      derived.sourceGuard.assertUnchanged();
      const saved = this.options.driverAssistant.saveImportedProfileCandidate({
        draftId: input.draftId,
        expectedDraftRevision: input.expectedDraftRevision,
        expectedCandidateRevision: input.expectedCandidateRevision,
        model: derived.migration.model,
        controlDescriptor: derived.controlDescriptor,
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
    const authority: DesktopStationAssistantImportAuthorityV1 = {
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
    };
    if (
      !same(candidate.importAuthority, authority) ||
      !same(candidate.model, derived.migration.model) ||
      !same(candidate.controlDescriptor, derived.controlDescriptor)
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
    const bindings: DesktopStationAssistantImportBindingV1[] = [];

    for (const sourceInstrument of sourceInventory) {
      const unsupportedPackage = sourceInstrument.driverType.split(".").length !== 2;
      const matches = unsupportedPackage ? [] : attachments
        .filter(({ driver }) => `${driver.moduleName}.${driver.className}` === sourceInstrument.driverType)
        .sort((left, right) => codeUnitCompare(left.attachment.attachmentId, right.attachment.attachmentId));
      const confirmed = matches.filter(({ attachment }) => attachment.reviewStatus === "confirmed" && attachment.driverReview);
      const bindingStatus = unsupportedPackage
        ? "unsupported-package-driver" as const
        : matches.length === 0
          ? "missing" as const
          : confirmed.length === 0
            ? "review-required" as const
            : confirmed.length > 1
              ? "ambiguous" as const
              : "bound" as const;
      instruments.push({
        name: sourceInstrument.name,
        driverType: sourceInstrument.driverType,
        bindingStatus,
        matches: matches.map(({ attachment, driver }) => ({
          attachmentId: attachment.attachmentId,
          driverRevisionId: driver.driverRevisionId,
          ...(attachment.driverReview ? { reviewId: attachment.driverReview.reviewId } : {}),
          reviewStatus: attachment.reviewStatus,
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
      if (bindingStatus === "unsupported-package-driver" && !issues.some((issue) => (
        issue.code === "IMPORT_UNSUPPORTED_PACKAGE_DRIVER" && issue.path.endsWith(`.${sourceInstrument.name}.type`)
      ))) {
        issues.push({
          severity: "error",
          code: "IMPORT_UNSUPPORTED_PACKAGE_DRIVER",
          path: `$.stationYaml.instruments.${sourceInstrument.name}.type`,
          message: "Installed-package drivers require a reviewed package attachment.",
        });
      }
      if (bindingStatus === "bound") {
        const match = confirmed[0]!;
        bindings.push({
          instrumentName: sourceInstrument.name,
          importedDriverType: sourceInstrument.driverType,
          attachmentId: match.attachment.attachmentId,
          driverRevisionId: match.driver.driverRevisionId,
          sourceSha256: match.driver.sourceSha256,
          reviewId: match.attachment.driverReview!.reviewId,
          reviewedDigest: match.attachment.driverReview!.reviewedDigest,
        });
      }
    }

    const allBound = instruments.every((instrument) => instrument.bindingStatus === "bound");
    const hardBlocked = issues.some((issue) => issue.severity === "error") ||
      instruments.some((instrument) => ["ambiguous", "unsupported-package-driver"].includes(instrument.bindingStatus));
    const templateByName = new Map(projection.template?.instruments.map((instrument) => [instrument.name, instrument]) ?? []);
    const bindingByName = new Map(bindings.map((binding) => [binding.instrumentName, binding]));
    const model: DesktopStructuredStationV1 | null = !hardBlocked && allBound && projection.template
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
    const status: DesktopStationAssistantImportMigration["status"] = hardBlocked
      ? "blocked"
      : allBound && model
        ? "ready"
        : "waiting-for-drivers";
    const controlDescriptorSha256 = station.controlDescriptorHash ?? null;
    const migrationAuthority = {
      schemaVersion: MIGRATION_POLICY_REVISION,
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
      bindings,
      model,
      issues,
    };
    const migration: DesktopStationAssistantImportMigration = {
      schemaVersion: MIGRATION_POLICY_REVISION,
      draftId: draft.draftId,
      draftRevision: draft.revision,
      stationId: station.stationId,
      stationProfileSha256: station.profileHash,
      controlDescriptorSha256,
      migrationSha256: sha256(canonicalJson(migrationAuthority)),
      status,
      instruments,
      bindings,
      model,
      issues,
      userDriverCodeExecuted: false,
    };
    sourceGuardHandedOff = true;
    return {
      draft,
      migration,
      controlDescriptor,
      qcodesVersion: validation.source.qcodesVersion,
      qcodesSchemaSha256: validation.source.qcodesSchemaHash,
      pythonExecutableSha256: validation.source.pythonExecutableSha256,
      sourceGuard,
    };
    } finally {
      if (!sourceGuardHandedOff) sourceGuard.close();
    }
  }
}
