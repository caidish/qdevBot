import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  fstatSync,
  lstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
  DesktopRuntimeFingerprint,
  DesktopInstalledPackageDriverConfirmation,
  DesktopInstalledPackageDriverRevision,
  DesktopStationAssistantDraft,
  DesktopStationAssistantProfileCandidate,
  DesktopStationControlDescriptorV1,
  DesktopStationDraftIssue,
  DesktopStationDraftValidation,
  DesktopStationDriverProbeEvidence,
  DesktopStationDriverProbeReceipt,
  DesktopStationDriverExecutionAuthorization,
  DesktopStationDriverExecutionAuthorizationReceipt,
  DesktopStationDriverExecutionTrustAuthority,
  DesktopStationDriverExecutionTrustReview,
  DesktopStationFunctionalDriverBinding,
  DesktopStationFunctionalPackageDriverBinding,
  DesktopStationProfileDriverBinding,
  DesktopStationProfilePackageDriverBinding,
  DesktopStationProfilePreview,
  DesktopStationRevision,
} from "./contract.js";
import type {
  DesktopReviewedStaticDriverCapability,
  DesktopStationDriverAssistantService,
} from "./station-driver-assistant-service.js";
import type { DesktopStationDraftService } from "./station-draft-service.js";
import {
  frozenSourceAuthorizationRuntimeIsCompatible,
  installedPackageAuthorityMatchesRuntime,
  runtimeFingerprintEvidenceMatches,
  type DesktopRuntimeEnvironmentService,
} from "./runtime-environment-service.js";
import type { DesktopStationDriverCapabilityService } from "./station-driver-capability-service.js";
import type {
  DesktopInstalledPackageDriverCapabilityInventoryV1,
  DesktopInstalledPackageDriverObservedParameterReviewV1,
  DesktopStationDriverParameterCapability,
} from "./station-driver-capability-service.js";
import {
  DesktopStationYamlBuilderService,
  type DesktopStructuredStationV1,
  type DesktopStationYamlBuilderPreview,
  type DesktopStationYamlResolvedDriver,
} from "./station-yaml-builder-service.js";
import { inspectInstalledPackageDriverWithoutImport } from "./installed-package-driver-service.js";
import { applyPrivateMode, fsyncDirectory, openNoFollowSync, renameReplaceSync } from "./platform-filesystem.js";

export const STATION_REVISION_POLICY = "qdevbot.station-revision/1" as const;
export const PACKAGE_STATION_REVISION_POLICY = "qdevbot.station-revision/2" as const;
export const STATIC_CAPABILITY_POLICY = "qdevbot.driver-static-capability/1" as const;
const TOKEN_SCHEMA = "qdevbot.station-preview-token/1" as const;
const TOKEN_PREFIX = "qdstp1_";
const TOKEN_TTL_MS = 15 * 60 * 1_000;
const TOKEN_RECORD_MAX_BYTES = 2 * 1024 * 1024;
const REVISION_MANIFEST_MAX_BYTES = 4 * 1024 * 1024;
const HOST_KEY_SCHEMA = "qdevbot.station-revision-auth/1" as const;
const RECEIPT_SCHEMA = "qdevbot.station-revision-receipt/1" as const;
const DRIVER_PROBE_RECEIPT_SCHEMA = "qdevbot.station-driver-probe-receipt/1" as const;
const EXECUTION_TRUST_AUTHORITY_SCHEMA = "qdevbot.driver-execution-trust-authority/1" as const;
const EXECUTION_TRUST_POLICY = "qdevbot.driver-execution-trust/1" as const;
const EXECUTION_AUTHORIZATION_SCHEMA = "qdevbot.driver-execution-authorization/1" as const;
const PACKAGE_EXECUTION_TRUST_AUTHORITY_SCHEMA = "qdevbot.driver-execution-trust-authority/2" as const;
const PACKAGE_EXECUTION_TRUST_POLICY = "qdevbot.driver-execution-trust/2" as const;
const PACKAGE_EXECUTION_AUTHORIZATION_SCHEMA = "qdevbot.driver-execution-authorization/2" as const;
const EXECUTION_AUTHORIZATION_RECEIPT_SCHEMA = "qdevbot.driver-execution-authorization-receipt/1" as const;
const EXECUTION_TRUST_CHALLENGE_SCHEMA = "qdevbot.driver-execution-trust-challenge/1" as const;
const EXECUTION_TRUST_TOKEN_PREFIX = "qdxat1_";
const EXECUTION_TRUST_TTL_MS = 15 * 60 * 1_000;
const REVISION_REF_SCHEMA = "qdevbot.station-revision-ref/1" as const;
const TOKEN_LOCK_ATTEMPTS = 4_800;
const TOKEN_LOCK_WAIT_MS = 25;
const ORPHAN_BUNDLE_GRACE_MS = TOKEN_TTL_MS + (TOKEN_LOCK_ATTEMPTS * TOKEN_LOCK_WAIT_MS) + 60_000;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const BUNDLE_NAME_PATTERN = /^([a-f0-9]{64})\.([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.bundle$/;

type DriverAssistant = Pick<DesktopStationDriverAssistantService,
  "getProfileCandidate" | "resolveReviewedStaticCapabilities" | "withProfileCandidateLock">;
type DraftValidator = Pick<DesktopStationDraftService, "validate" | "parseValidatedControlDescriptor">;
type RuntimeEnvironment = Pick<DesktopRuntimeEnvironmentService, "fingerprint"> &
  Partial<Pick<DesktopRuntimeEnvironmentService, "isPackagedManagedRuntime">>;

interface RevisionDriverArtifact {
  binding: DesktopStationProfileDriverBinding;
  functionalBinding: DesktopStationFunctionalDriverBinding;
  driverManifest: Omit<DesktopReviewedStaticDriverCapability["driver"], "source" | "createdAt" | "requiresRestageForCapabilities">;
  driverManifestSha256: string;
  review: DesktopReviewedStaticDriverCapability["review"];
  reviewSha256: string;
  reviewEvidenceSha256: string;
  source: string;
}

interface RevisionPackageDriverArtifact {
  binding: DesktopStationProfilePackageDriverBinding;
  functionalBinding: DesktopStationFunctionalPackageDriverBinding;
  driverManifest: DesktopInstalledPackageDriverRevision;
  driverManifestSha256: string;
  review: DesktopInstalledPackageDriverConfirmation;
  reviewSha256: string;
  capabilities: Array<{
    inventory: DesktopInstalledPackageDriverCapabilityInventoryV1;
    inventorySha256: string;
    review: DesktopInstalledPackageDriverObservedParameterReviewV1;
    reviewSha256: string;
  }>;
  reviewEvidenceSha256: string;
}

interface ReviewedPackageCapability {
  attachment: DesktopStationAssistantDraft["installedPackageDriverAttachments"][number];
  binding: DesktopStationYamlResolvedDriver;
  importBinding: import("./contract.js").DesktopStationAssistantImportPackageBindingV2;
  inventory: DesktopInstalledPackageDriverCapabilityInventoryV1;
  capabilityReview: DesktopInstalledPackageDriverObservedParameterReviewV1;
}

interface StationRevisionIdentity {
  schemaVersion: typeof STATION_REVISION_POLICY | typeof PACKAGE_STATION_REVISION_POLICY;
  name: string;
  stationYamlSha256: string;
  normalizedModel: DesktopStructuredStationV1;
  normalizedModelSha256: string;
  controlDescriptor: DesktopStationControlDescriptorV1 | null;
  controlDescriptorSha256: string | null;
  builderPolicyRevision: string;
  yamlPolicyRevision: string;
  staticCapabilityPolicy: typeof STATIC_CAPABILITY_POLICY;
  runtimeFingerprint: Omit<DesktopRuntimeFingerprint, "createdAt">;
  qcodesValidation: {
    version: string;
    schemaPath: string;
    schemaSha256: string;
  };
  drivers: Array<{
    binding: DesktopStationFunctionalDriverBinding;
    driverManifestSha256: string;
    reviewEvidenceSha256: string;
  }>;
  packageDrivers?: Array<{
    binding: DesktopStationFunctionalPackageDriverBinding;
    driverManifestSha256: string;
    reviewEvidenceSha256: string;
    capabilitiesSha256: string;
  }>;
  executionEvidence: DesktopStationProfilePreview["executionEvidence"];
}

interface StationRevisionProvenance {
  draftId: string;
  draftRevision: number;
}

interface StationRevisionAssessment {
  controlReadiness: DesktopStationRevision["controlReadiness"];
  qcodesValidatedHash: string;
}

interface StoredPreviewTokenPayload {
  schemaVersion: typeof TOKEN_SCHEMA;
  tokenHash: string;
  state: "active" | "committing" | "committed";
  issuedAt: string;
  expiresAt: string;
  draftId: string;
  expectedRevision: number;
  previewDraftSnapshotSha256: string;
  previewIdentity: StationRevisionIdentity;
  previewAssessment: StationRevisionAssessment;
  proposedStationRevisionId: string;
  commitStartedAt?: string;
  committingManifestSha256?: string;
  committedStationRevisionId?: string;
}

interface StoredTokenEnvelope {
  payload: StoredPreviewTokenPayload;
  recordMac: string;
}

interface StoredExecutionTrustChallenge {
  schemaVersion: typeof EXECUTION_TRUST_CHALLENGE_SCHEMA;
  tokenHash: string;
  issuedAt: string;
  expiresAt: string;
  stationRevisionId: string;
  manifestSha256: string;
  runtimeFingerprintHash: string;
  authoritySha256: string;
}

interface StoredExecutionTrustChallengeEnvelope {
  payload: StoredExecutionTrustChallenge;
  recordMac: string;
}

interface StoredExecutionAuthorizationEnvelope {
  authorization: DesktopStationDriverExecutionAuthorization;
  receipt: DesktopStationDriverExecutionAuthorizationReceipt;
}

interface StoredRevisionManifest {
  schemaVersion: typeof STATION_REVISION_POLICY | typeof PACKAGE_STATION_REVISION_POLICY;
  identity: StationRevisionIdentity;
  provenance: StationRevisionProvenance;
  assessment: StationRevisionAssessment;
  revision: DesktopStationRevision;
  drivers: Array<{
    binding: DesktopStationProfileDriverBinding;
    driverManifest: RevisionDriverArtifact["driverManifest"];
    driverManifestSha256: string;
    review: RevisionDriverArtifact["review"];
    reviewSha256: string;
  }>;
  packageDrivers?: Array<{
    binding: DesktopStationProfilePackageDriverBinding;
    driverManifest: DesktopInstalledPackageDriverRevision;
    driverManifestSha256: string;
    review: DesktopInstalledPackageDriverConfirmation;
    reviewSha256: string;
    capabilities: RevisionPackageDriverArtifact["capabilities"];
  }>;
}

interface StoredCommitReceipt {
  payload: {
    schemaVersion: typeof RECEIPT_SCHEMA;
    stationRevisionId: string;
    manifestSha256: string;
    committedAt: string;
  };
  recordMac: string;
}

interface StoredRevisionReference {
  payload: {
    schemaVersion: typeof REVISION_REF_SCHEMA;
    stationRevisionId: string;
    bundleName: string;
    manifestSha256: string;
  };
  recordMac: string;
}

interface AuthoritativeBuild {
  draft: DesktopStationAssistantDraft;
  candidate: DesktopStationAssistantProfileCandidate;
  draftSnapshotSha256: string;
  builder: DesktopStationYamlBuilderPreview;
  capabilities: DesktopReviewedStaticDriverCapability[];
  packageCapabilities: ReviewedPackageCapability[];
  driverArtifacts: RevisionDriverArtifact[];
  packageDriverArtifacts: RevisionPackageDriverArtifact[];
  runtimeFingerprint: DesktopRuntimeFingerprint;
  validation: DesktopStationDraftValidation;
  controlDescriptor: DesktopStationControlDescriptorV1 | null;
  preview: DesktopStationProfilePreview;
  identity?: StationRevisionIdentity;
  proposedStationRevisionId?: string;
}

export interface DesktopStationProfileRevisionServiceOptions {
  storagePath: string;
  driverAssistant: DriverAssistant;
  stationDraftService: DraftValidator;
  runtimeEnvironmentService: RuntimeEnvironment;
  driverCapabilityService?: Pick<DesktopStationDriverCapabilityService,
    "findReviewedParameterCapability" | "findReviewedInstalledPackageParameterCapability">;
  /** Re-derives imported Library authority before this service treats a
   * candidate as preview/commit input. Non-imported drafts are a no-op. */
  assertImportedCandidateAuthority?: (draftId: string, expectedDraftRevision: number) => Promise<void>;
  now?: () => Date;
  randomTokenBytes?: () => Buffer;
  faultInjector?: (stage:
    | "before-revision-reference-commit-check"
    | "after-revision-reference-link"
    | "after-revision-publish"
  ) => void;
}

export interface DesktopStationVerifiedRevisionBundle {
  revision: DesktopStationRevision;
  manifestSha256: string;
  stationYaml: string;
  normalizedModel: DesktopStructuredStationV1;
  runtimeFingerprint: Omit<DesktopRuntimeFingerprint, "createdAt">;
  controlDescriptor: DesktopStationControlDescriptorV1 | null;
  qcodesValidatedHash: string;
  drivers: Array<{
    binding: DesktopStationProfileDriverBinding;
    source: string;
    driverManifest: RevisionDriverArtifact["driverManifest"];
    review: RevisionDriverArtifact["review"];
  }>;
  packageDrivers?: Array<{
    binding: DesktopStationProfilePackageDriverBinding;
    driverManifest: DesktopInstalledPackageDriverRevision;
    review: DesktopInstalledPackageDriverConfirmation;
    capabilities: Array<{
      inventory: DesktopInstalledPackageDriverCapabilityInventoryV1;
      review: DesktopInstalledPackageDriverObservedParameterReviewV1;
    }>;
  }>;
}

interface VerifiedRevisionBundleInternal extends DesktopStationVerifiedRevisionBundle {
  identity: StationRevisionIdentity;
  assessment: StationRevisionAssessment;
}

class PublishedRevisionReferenceError extends Error {
  readonly referencePublished = true;

  constructor(cause: unknown) {
    super("Station revision reference publication failed after the atomic commit point.", { cause });
    this.name = "PublishedRevisionReferenceError";
  }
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
  if (encoded === undefined) throw new Error("Station revision identity contains an unsupported value.");
  return encoded;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedSet = new Set(allowed);
  const unknown = Object.keys(value).filter((key) => !allowedSet.has(key));
  if (unknown.length > 0) throw new Error(`${label} contains unknown fields.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function ensurePrivateDirectory(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: false, mode: 0o700 });
  const status = lstatSync(path);
  if (!status.isDirectory() || status.isSymbolicLink()) throw new Error("Station revision storage directory is unsafe.");
  applyPrivateMode(path, 0o700);
}

function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function safeUnlink(path: string): boolean {
  try {
    unlinkSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}


function writePrivateFile(path: string, contents: string | Buffer): void {
  const descriptor = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeFileSync(descriptor, contents);
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  applyPrivateMode(path, 0o600);
}

function writePrivateAtomic(path: string, contents: string): void {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writePrivateFile(temporary, contents);
  try {
    renameReplaceSync(temporary, path);
    applyPrivateMode(path, 0o600);
    fsyncDirectory(dirname(path));
  } catch (error) {
    if (existsSync(temporary)) unlinkSync(temporary);
    throw error;
  }
}

function writePrivateNoReplaceAtomic(path: string, contents: string | Buffer): void {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.publish`);
  writePrivateFile(temporary, contents);
  try {
    linkSync(temporary, path);
    fsyncDirectory(dirname(path));
  } finally {
    safeUnlink(temporary);
    fsyncDirectory(dirname(path));
  }
}

function recoverPublicationAliases(path: string): void {
  if (!pathEntryExists(path)) return;
  const status = lstatSync(path);
  if (!status.isFile() || status.isSymbolicLink() || status.nlink <= 1) return;
  const prefix = `.${basename(path)}.`;
  for (const name of readdirSync(dirname(path))) {
    if (!name.startsWith(prefix) || !name.endsWith(".publish")) continue;
    const candidate = join(dirname(path), name);
    let candidateStatus;
    try {
      candidateStatus = lstatSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (candidateStatus.isFile() && !candidateStatus.isSymbolicLink() && candidateStatus.dev === status.dev && candidateStatus.ino === status.ino) {
      safeUnlink(candidate);
    }
  }
  fsyncDirectory(dirname(path));
}

function readPrivateFile(path: string, maxBytes: number, label: string): string {
  let descriptor: number;
  try {
    descriptor = openNoFollowSync(path, constants.O_RDONLY);
  } catch (error) {
    if (["ENOENT", "ELOOP"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      throw new Error(`${label} is unavailable or invalid.`);
    }
    throw error;
  }
  try {
    const status = fstatSync(descriptor);
    if (
      !status.isFile() || status.nlink !== 1 || status.size > maxBytes ||
      (process.platform !== "win32" && (status.mode & 0o077) !== 0) || (typeof process.getuid === "function" && status.uid !== process.getuid())
    ) throw new Error(`${label} is unsafe or corrupt.`);
    const buffer = Buffer.alloc(status.size + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(descriptor, buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (count === 0) break;
      bytesRead += count;
    }
    const after = fstatSync(descriptor);
    if (
      bytesRead !== status.size || after.size !== status.size || after.dev !== status.dev || after.ino !== status.ino ||
      after.nlink !== status.nlink || after.mode !== status.mode || after.uid !== status.uid ||
      after.mtimeMs !== status.mtimeMs || after.ctimeMs !== status.ctimeMs
    ) throw new Error(`${label} changed while it was being read.`);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}

function draftSnapshotSha256(
  draft: DesktopStationAssistantDraft,
  candidate: DesktopStationAssistantProfileCandidate,
): string {
  return sha256(canonicalJson({
    draftId: draft.draftId,
    revision: draft.revision,
    name: draft.name,
    importSource: draft.importSource ?? null,
    driverAttachments: draft.driverAttachments.map((attachment) => ({
      attachmentId: attachment.attachmentId,
      driverRevisionId: attachment.driverRevisionId,
      reviewStatus: attachment.reviewStatus,
      reviewId: attachment.driverReview?.reviewId ?? null,
      reviewedDigest: attachment.driverReview?.reviewedDigest ?? null,
    })),
    candidate: {
      schemaVersion: candidate.schemaVersion,
      draftId: candidate.draftId,
      draftRevision: candidate.draftRevision,
      candidateRevision: candidate.candidateRevision,
      model: candidate.model,
      controlDescriptor: candidate.controlDescriptor,
      importAuthority: candidate.schemaVersion === "qdevbot.station-assistant-candidate/2"
        ? candidate.importAuthority
        : null,
      candidateSha256: candidate.candidateSha256,
    },
  }));
}

function referencedDriverRevisionIds(model: DesktopStructuredStationV1): string[] {
  if (!isRecord(model)) throw new Error("Station structured model must be an object.");
  exactKeys(model, ["schemaVersion", "instruments"], "Station structured model");
  if (model.schemaVersion !== "qdevbot.station-yaml-builder/1" || !Array.isArray(model.instruments) || model.instruments.length < 1 || model.instruments.length > 64) {
    throw new Error("Station structured model has an invalid schema or instrument count.");
  }
  const revisionIds = new Set<string>();
  for (const instrument of model.instruments) {
    if (!isRecord(instrument)) throw new Error("Station structured instrument must be an object.");
    exactKeys(instrument, ["name", "driverRevisionId", "address", "port", "init", "parameters"], "Station structured instrument");
    if (typeof instrument.driverRevisionId !== "string" || !SHA256_PATTERN.test(instrument.driverRevisionId)) {
      throw new Error("Station structured instrument driver revision is invalid.");
    }
    revisionIds.add(instrument.driverRevisionId);
  }
  return [...revisionIds].sort();
}

function withoutRuntimeTimestamp(fingerprint: DesktopRuntimeFingerprint): Omit<DesktopRuntimeFingerprint, "createdAt"> {
  const { createdAt: _createdAt, fingerprintHash, ...baseIdentity } = fingerprint;
  if (sha256(canonicalJson(baseIdentity)) !== fingerprintHash) {
    throw new Error("Runtime fingerprint identity is inconsistent.");
  }
  return { ...baseIdentity, fingerprintHash };
}

function executionEvidence(): DesktopStationProfilePreview["executionEvidence"] {
  return {
    userDriverCodeExecuted: false,
    candidateSourceExecuted: false,
    driverImported: false,
    instrumentInstantiated: false,
    deviceCommandSent: false,
    networkScanPerformed: false,
    connectivityChecked: false,
  };
}

function parameterReferenceIssues(
  descriptor: DesktopStationControlDescriptorV1 | null,
  model: DesktopStructuredStationV1,
  bindings: ReadonlyMap<string, { binding: DesktopStationYamlResolvedDriver }>,
  readableParametersByInstrument: ReadonlyMap<string, ReadonlySet<string>>,
  settableParametersByInstrument: ReadonlyMap<string, ReadonlySet<string>>,
  validatorsByInstrument: ReadonlyMap<string, ReadonlyMap<string, DesktopStationDriverParameterCapability["validator"]>>,
): DesktopStationDraftIssue[] {
  if (!descriptor) return [];
  const allowed = new Map<string, Set<string>>();
  for (const instrument of model.instruments) {
    const binding = bindings.get(instrument.driverRevisionId);
    if (!binding) throw new Error("Station capability binding disappeared during control validation.");
    allowed.set(instrument.name, new Set(
      instrument.parameters.flatMap((parameter) => parameter.alias ? [parameter.path, parameter.alias] : [parameter.path]),
    ));
  }
  const issues: DesktopStationDraftIssue[] = [];
  const groups = [
    ["$.controlDescriptor.health.readbacks", descriptor.health.readbacks],
    ["$.controlDescriptor.health.identityQueries", descriptor.health.identityQueries],
    ["$.controlDescriptor.safetyProvider.finalReadbacks", descriptor.safetyProvider.finalReadbacks],
  ] as const;
  for (const [path, references] of groups) {
    references.forEach((reference, index) => {
      const instrument = model.instruments.find((candidate) => candidate.name === reference.instrument);
      const parameter = instrument?.parameters.find((candidate) => (
        candidate.path === reference.parameter || candidate.alias === reference.parameter
      ));
      if (!allowed.get(reference.instrument)?.has(reference.parameter) || !parameter) {
        issues.push({
          severity: "error",
          code: "CONTROL_UNKNOWN_PARAMETER",
          path: `${path}[${index}].parameter`,
          message: "Control descriptor parameter is not present in the reviewed driver capability.",
        });
      } else if (!readableParametersByInstrument.get(reference.instrument)?.has(parameter.path)) {
        issues.push({
          severity: "error",
          code: "CONTROL_PARAMETER_NOT_READABLE",
          path: `${path}[${index}].parameter`,
          message: "Control descriptor readback or identity parameter was not reviewed as readable.",
        });
      }
    });
  }
  for (const [index, action] of (descriptor.safetyProvider.safetyPlan?.actions ?? []).entries()) {
    const instrument = model.instruments.find((candidate) => candidate.name === action.instrument);
    const parameter = instrument?.parameters.find((candidate) => (
      candidate.path === action.parameter || candidate.alias === action.parameter
    ));
    if (!parameter || !allowed.get(action.instrument)?.has(action.parameter)) {
      issues.push({
        severity: "error",
        code: "CONTROL_UNKNOWN_PARAMETER",
        path: `$.controlDescriptor.safetyProvider.safetyPlan.actions[${index}].parameter`,
        message: "Safety action parameter is not present in the reviewed driver capability.",
      });
    } else if (
      !readableParametersByInstrument.get(action.instrument)?.has(parameter.path)
      || !settableParametersByInstrument.get(action.instrument)?.has(parameter.path)
    ) {
      issues.push({
        severity: "error",
        code: "CONTROL_SAFETY_PARAMETER_CAPABILITY",
        path: `$.controlDescriptor.safetyProvider.safetyPlan.actions[${index}].parameter`,
        message: "Built-in safety actions require a parameter reviewed as both readable and writable.",
      });
    } else {
      const validator = validatorsByInstrument.get(action.instrument)?.get(parameter.path);
      const valuePath = `$.controlDescriptor.safetyProvider.safetyPlan.actions[${index}].safeValue`;
      if (validator?.allowedValues && !validator.allowedValues.some((value) => Object.is(value, action.safeValue))) {
        issues.push({
          severity: "error",
          code: "CONTROL_SAFETY_VALUE_NOT_ALLOWED",
          path: valuePath,
          message: `Safe value must be one of the Driver values: ${validator.allowedValues.map(String).join(", ")}.`,
        });
      } else if (validator && (validator.min !== undefined || validator.max !== undefined) && (
        typeof action.safeValue !== "number" ||
        validator.min !== undefined && action.safeValue < validator.min ||
        validator.max !== undefined && action.safeValue > validator.max
      )) {
        issues.push({
          severity: "error",
          code: "CONTROL_SAFETY_VALUE_OUT_OF_RANGE",
          path: valuePath,
          message: `Safe value must be inside the Driver range ${validator.min ?? "−∞"} to ${validator.max ?? "+∞"}.`,
        });
      }
    }
  }
  return issues;
}

function instrumentEvidenceIssues(
  validation: DesktopStationDraftValidation,
  builder: DesktopStationYamlBuilderPreview,
): DesktopStationDraftIssue[] {
  const actual = validation.instruments.map(({ name, driverType }) => ({ name, driverType }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  const expected = builder.instruments.map(({ name, driverType }) => ({ name, driverType }))
    .sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
  return canonicalJson(actual) === canonicalJson(expected) ? [] : [{
    severity: "error",
    code: "QCODES_INSTRUMENT_MISMATCH",
    path: "$.stationYaml.instruments",
    message: "QCoDeS validation did not return the exact generated instrument names and driver types.",
  }];
}

function publicDriverBinding(capability: DesktopReviewedStaticDriverCapability): DesktopStationProfileDriverBinding {
  if (capability.review.schemaVersion !== "qdevbot.driver-review/2") {
    throw new Error("Station revision requires an attachment-owned driver review.");
  }
  return {
    attachmentId: capability.attachment.attachmentId,
    driverRevisionId: capability.driver.driverRevisionId,
    reviewId: capability.review.reviewId,
    sourceSha256: capability.driver.sourceSha256,
    reviewedDigest: capability.review.reviewedDigest,
    capabilityRevisionId: capability.binding.capabilityRevisionId,
    moduleName: capability.driver.moduleName,
    className: capability.driver.className,
    dependencies: [...capability.driver.dependencies],
  };
}

function functionalDriverBinding(binding: DesktopStationProfileDriverBinding): DesktopStationFunctionalDriverBinding {
  const { attachmentId: _attachmentId, reviewId: _reviewId, ...functional } = binding;
  return functional;
}

function functionalPackageDriverBinding(
  binding: DesktopStationProfilePackageDriverBinding,
): DesktopStationFunctionalPackageDriverBinding {
  const { attachmentId: _attachmentId, reviewId: _reviewId, ...functional } = binding;
  return functional;
}

function packageCapabilitiesSha256(capabilities: RevisionPackageDriverArtifact["capabilities"]): string {
  return sha256(canonicalJson(capabilities.map(({ inventorySha256, reviewSha256 }) => ({
    inventorySha256,
    reviewSha256,
  }))));
}

function packageReviewEvidenceSha256(
  binding: DesktopStationProfilePackageDriverBinding,
  attachmentReviewSha256: string,
  capabilities: RevisionPackageDriverArtifact["capabilities"],
): string {
  return sha256(canonicalJson({
    policyRevision: "qdevbot.station-package-profile-review-evidence/1",
    driverRevisionId: binding.driverRevisionId,
    authoritySha256: binding.authoritySha256,
    reviewedDigest: binding.reviewedDigest,
    capabilityRevisionId: binding.capabilityRevisionId,
    attachmentReviewSha256,
    capabilities: capabilities.map(({ inventorySha256, reviewSha256 }) => ({ inventorySha256, reviewSha256 })),
  }));
}

function deterministicReviewEvidence(review: RevisionDriverArtifact["review"]): Record<string, unknown> {
  return {
    policyRevision: review.policyRevision,
    driverRevisionId: review.driverRevisionId,
    sourceSha256: review.sourceSha256,
    reviewedDigest: review.reviewedDigest,
    confirmed: review.confirmed,
    reviewer: review.reviewer,
  };
}

function revisionFromIdentity(
  identity: StationRevisionIdentity,
  provenance: StationRevisionProvenance,
  assessment: StationRevisionAssessment,
  stationRevisionId: string,
  createdAt: string,
): DesktopStationRevision {
  const common = {
    stationRevisionId,
    draftId: provenance.draftId,
    draftRevision: provenance.draftRevision,
    name: identity.name,
    stationYamlSha256: identity.stationYamlSha256,
    normalizedModelSha256: identity.normalizedModelSha256,
    controlDescriptorSha256: identity.controlDescriptorSha256,
    builderPolicyRevision: identity.builderPolicyRevision,
    yamlPolicyRevision: identity.yamlPolicyRevision,
    runtimeFingerprintHash: identity.runtimeFingerprint.fingerprintHash,
    qcodesVersion: identity.qcodesValidation.version,
    qcodesSchemaSha256: identity.qcodesValidation.schemaSha256,
    driverBindings: structuredClone(identity.drivers.map((driver) => driver.binding)),
    controlReadiness: assessment.controlReadiness,
    createdAt,
    executionEvidence: structuredClone(identity.executionEvidence),
  };
  return identity.schemaVersion === PACKAGE_STATION_REVISION_POLICY ? {
    ...common,
    schemaVersion: PACKAGE_STATION_REVISION_POLICY,
    driverBindings: structuredClone(identity.drivers.map((driver) => driver.binding)),
    packageDriverBindings: structuredClone((identity.packageDrivers ?? []).map((driver) => driver.binding)),
  } : {
    ...common,
    schemaVersion: STATION_REVISION_POLICY,
    driverBindings: structuredClone(identity.drivers.map((driver) => driver.binding)),
  };
}

export class DesktopStationProfileRevisionService {
  private readonly tokensPath: string;
  private readonly tokenLocksPath: string;
  private readonly revisionsPath: string;
  private readonly revisionRefsPath: string;
  private readonly receiptsPath: string;
  private readonly executionTrustChallengesPath: string;
  private readonly executionTrustReceiptsPath: string;
  private readonly hostKey: Buffer;
  private readonly now: () => Date;
  private readonly randomTokenBytes: () => Buffer;

  constructor(private readonly options: DesktopStationProfileRevisionServiceOptions) {
    this.tokensPath = join(options.storagePath, ".preview-tokens");
    this.tokenLocksPath = join(options.storagePath, ".preview-token-locks");
    this.revisionsPath = join(options.storagePath, ".objects", "station-revision-bundles");
    this.revisionRefsPath = join(options.storagePath, ".station-revision-refs");
    this.receiptsPath = join(options.storagePath, ".station-revision-receipts");
    this.executionTrustChallengesPath = join(options.storagePath, ".station-driver-execution-trust-challenges");
    this.executionTrustReceiptsPath = join(options.storagePath, ".station-driver-execution-trust-receipts");
    this.now = options.now ?? (() => new Date());
    this.randomTokenBytes = options.randomTokenBytes ?? (() => randomBytes(32));
    ensurePrivateDirectory(options.storagePath);
    ensurePrivateDirectory(join(options.storagePath, ".objects"));
    ensurePrivateDirectory(this.tokensPath);
    ensurePrivateDirectory(this.tokenLocksPath);
    ensurePrivateDirectory(this.revisionsPath);
    ensurePrivateDirectory(this.revisionRefsPath);
    ensurePrivateDirectory(this.receiptsPath);
    ensurePrivateDirectory(this.executionTrustChallengesPath);
    ensurePrivateDirectory(this.executionTrustReceiptsPath);
    this.hostKey = this.loadOrCreateHostKey();
    this.collectStaleOrphanedRevisionBundles();
  }

  async preview(input: {
    draftId: string;
    expectedRevision: number;
    expectedRuntimeFingerprintHash?: string;
  }, internalGuard?: { assertSourceCurrent: () => void }): Promise<DesktopStationProfilePreview> {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedRevision", "expectedRuntimeFingerprintHash",
    ], "Station profile preview request");
    if (
      !UUID_PATTERN.test(input.draftId) || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1 ||
      (input.expectedRuntimeFingerprintHash !== undefined && !SHA256_PATTERN.test(input.expectedRuntimeFingerprintHash))
    ) throw new Error("Station profile preview identity is invalid.");
    internalGuard?.assertSourceCurrent();
    const built = await this.buildAuthoritative(input);
    if (!built.identity || !built.proposedStationRevisionId) return built.preview;

    const rawToken = this.randomTokenBytes();
    if (!Buffer.isBuffer(rawToken) || rawToken.length !== 32) throw new Error("Station preview token generator returned invalid entropy.");
    const validationToken = `${TOKEN_PREFIX}${rawToken.toString("base64url")}`;
    const tokenHash = this.tokenHash(validationToken);
    const now = this.now();
    if (!Number.isFinite(now.valueOf())) throw new Error("Station preview clock is invalid.");
    const expiresAt = new Date(now.valueOf() + TOKEN_TTL_MS);
    const payload: StoredPreviewTokenPayload = {
      schemaVersion: TOKEN_SCHEMA,
      tokenHash,
      state: "active",
      issuedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      draftId: input.draftId,
      expectedRevision: input.expectedRevision,
      previewDraftSnapshotSha256: built.draftSnapshotSha256,
      previewIdentity: built.identity,
      previewAssessment: {
        controlReadiness: built.preview.readiness.controlReadiness,
        qcodesValidatedHash: built.validation.validatedHash!,
      },
      proposedStationRevisionId: built.proposedStationRevisionId,
    };
    this.options.driverAssistant.withProfileCandidateLock(
      input.draftId,
      input.expectedRevision,
      built.candidate.candidateSha256,
      ({ draft, candidate }) => {
      if (draftSnapshotSha256(draft, candidate) !== built.draftSnapshotSha256) {
        throw new Error("Station draft changed before the preview token could be issued.");
      }
      internalGuard?.assertSourceCurrent();
      // This assertion is the imported-source linearization point. Token
      // publication below is synchronous while the candidate lock is held.
      this.assertRuntimeStillCurrent(built);
      this.writeTokenRecord(validationToken, payload, false);
    });
    return {
      ...built.preview,
      validationToken,
      tokenExpiresAt: expiresAt.toISOString(),
      proposedStationRevisionId: built.proposedStationRevisionId,
    };
  }

  async commit(input: {
    draftId: string;
    expectedRevision: number;
    validationToken: string;
  }, internalGuard?: { assertSourceCurrent: () => void }): Promise<DesktopStationRevision> {
    exactKeys(input as unknown as Record<string, unknown>, ["draftId", "expectedRevision", "validationToken"], "Station revision commit request");
    if (!UUID_PATTERN.test(input.draftId) || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new Error("Station revision commit identity is invalid.");
    }
    this.decodeToken(input.validationToken);
    const release = await this.acquireTokenLock(input.validationToken);
    try {
      internalGuard?.assertSourceCurrent();
      const payload = this.readTokenRecord(input.validationToken);
      if (payload.draftId !== input.draftId || payload.expectedRevision !== input.expectedRevision) {
        throw new Error("Station validation token is unavailable or invalid for this draft.");
      }
      if (payload.state === "committed") {
        if (payload.committedStationRevisionId !== payload.proposedStationRevisionId) {
          throw new Error("Station validation token is unavailable or invalid for this draft.");
        }
        const bundle = this.readRevisionBundle(payload.committedStationRevisionId);
        if (bundle.manifestSha256 !== payload.committingManifestSha256) throw new Error("Committed Station revision manifest changed after publication.");
        this.ensureCommitReceipt(bundle.revision.stationRevisionId, payload.commitStartedAt!, bundle.manifestSha256);
        return this.revisionForCommit(bundle.revision, payload);
      }
      if (payload.state === "committing" && this.hasRevision(payload.proposedStationRevisionId)) {
        const bundle = this.readRevisionBundle(payload.proposedStationRevisionId);
        let recoveredPayload = payload;
        if (bundle.manifestSha256 !== payload.committingManifestSha256) {
          this.assertRevisionMatchesPreviewAuthority(bundle, payload);
          recoveredPayload = { ...payload, committingManifestSha256: bundle.manifestSha256 };
          this.writeTokenRecord(input.validationToken, recoveredPayload, true);
        }
        this.ensureCommitReceipt(bundle.revision.stationRevisionId, recoveredPayload.commitStartedAt!, bundle.manifestSha256);
        this.writeTokenRecord(input.validationToken, {
          ...recoveredPayload,
          state: "committed",
          committedStationRevisionId: bundle.revision.stationRevisionId,
        }, true);
        return this.revisionForCommit(bundle.revision, recoveredPayload);
      }
      if (this.now().valueOf() >= Date.parse(payload.expiresAt)) {
        throw new Error("Station validation token is unavailable or invalid for this draft.");
      }
      const built = await this.buildAuthoritative({
        draftId: input.draftId,
        expectedRevision: input.expectedRevision,
        expectedRuntimeFingerprintHash: payload.previewIdentity.runtimeFingerprint.fingerprintHash,
      });
      if (!built.identity || !built.proposedStationRevisionId || built.proposedStationRevisionId !== payload.proposedStationRevisionId) {
        throw new Error("Station authority changed after preview; create a new preview.");
      }
      if (built.draftSnapshotSha256 !== payload.previewDraftSnapshotSha256) {
        throw new Error("Station draft attachment or review authority changed after preview; create a new preview.");
      }
      if (canonicalJson(built.identity) !== canonicalJson(payload.previewIdentity)) {
        throw new Error("Station authority changed after preview; create a new preview.");
      }
      if (
        built.preview.readiness.controlReadiness !== payload.previewAssessment.controlReadiness ||
        built.validation.validatedHash !== payload.previewAssessment.qcodesValidatedHash
      ) throw new Error("Station validation assessment changed after preview; create a new preview.");
      if (this.now().valueOf() >= Date.parse(payload.expiresAt)) {
        throw new Error("Station validation token is unavailable or invalid for this draft.");
      }
      let revision!: DesktopStationRevision;
      this.options.driverAssistant.withProfileCandidateLock(
        input.draftId,
        input.expectedRevision,
        built.candidate.candidateSha256,
        ({ draft, candidate }) => {
        if (draftSnapshotSha256(draft, candidate) !== built.draftSnapshotSha256) {
          throw new Error("Station draft changed before the immutable revision commit point.");
        }
        internalGuard?.assertSourceCurrent();
        // This is the imported-source linearization point for immutable
        // revision publication; persistRevision and token publication below
        // are synchronous under both the candidate and token locks.
        this.assertRuntimeStillCurrent(built);
        let committing: StoredPreviewTokenPayload = payload.state === "committing" ? payload : {
          ...payload,
          state: "committing",
          commitStartedAt: this.now().toISOString(),
        };
        const persisted = this.persistRevision(built, Date.parse(payload.expiresAt), (manifestSha256) => {
          if (committing.committingManifestSha256 === manifestSha256) return;
          committing = { ...committing, committingManifestSha256: manifestSha256 };
          this.writeTokenRecord(input.validationToken, committing, true);
        });
        revision = persisted.revision;
        if (committing.committingManifestSha256 !== persisted.manifestSha256) {
          committing = { ...committing, committingManifestSha256: persisted.manifestSha256 };
          this.writeTokenRecord(input.validationToken, committing, true);
        }
        this.options.faultInjector?.("after-revision-publish");
        this.ensureCommitReceipt(revision.stationRevisionId, committing.commitStartedAt!, persisted.manifestSha256);
        const committed: StoredPreviewTokenPayload = {
          ...committing,
          state: "committed",
          committedStationRevisionId: revision.stationRevisionId,
        };
        this.writeTokenRecord(input.validationToken, committed, true);
      });
      return this.revisionForCommit(revision, payload);
    } finally {
      release();
    }
  }

  getRevision(stationRevisionId: string): DesktopStationRevision {
    return this.readRevisionBundle(stationRevisionId).revision;
  }

  private readRevisionBundle(stationRevisionId: string): VerifiedRevisionBundleInternal {
    if (!SHA256_PATTERN.test(stationRevisionId)) throw new Error("Station revision ID is invalid.");
    const reference = this.readRevisionReference(stationRevisionId);
    const root = join(this.revisionsPath, reference.bundleName);
    if (!existsSync(root)) throw new Error("Immutable Station revision is unavailable or invalid.");
    const rootStatus = lstatSync(root);
    if (
      !rootStatus.isDirectory() || rootStatus.isSymbolicLink() || (process.platform !== "win32" && (rootStatus.mode & 0o077) !== 0) ||
      (typeof process.getuid === "function" && rootStatus.uid !== process.getuid())
    ) {
      throw new Error("Immutable Station revision is unsafe or corrupt.");
    }
    const expectedRootEntries = [
      "driver-manifests", "driver-reviews", "drivers", "manifest.json", "model.json", "runtime-fingerprint.json", "station.yaml",
    ];
    const manifestText = readPrivateFile(join(root, "manifest.json"), REVISION_MANIFEST_MAX_BYTES, "Station revision manifest");
    if (sha256(manifestText) !== reference.manifestSha256) throw new Error("Station revision reference manifest hash is corrupt.");
    const manifest = JSON.parse(manifestText) as StoredRevisionManifest;
    if (!isRecord(manifest)) throw new Error("Station revision manifest is corrupt.");
    const packageRevision = manifest.schemaVersion === PACKAGE_STATION_REVISION_POLICY;
    exactKeys(manifest, [
      "schemaVersion", "identity", "provenance", "assessment", "revision", "drivers",
      ...(packageRevision ? ["packageDrivers"] : []),
    ], "Station revision manifest");
    if (!isRecord(manifest.provenance) || !isRecord(manifest.assessment)) throw new Error("Station revision manifest is corrupt.");
    exactKeys(manifest.provenance, ["draftId", "draftRevision"], "Station revision provenance");
    exactKeys(manifest.assessment, ["controlReadiness", "qcodesValidatedHash"], "Station revision assessment");
    if (
      ![STATION_REVISION_POLICY, PACKAGE_STATION_REVISION_POLICY].includes(manifest.schemaVersion) ||
      manifest.identity.schemaVersion !== manifest.schemaVersion ||
      sha256(canonicalJson(manifest.identity)) !== stationRevisionId
    ) {
      throw new Error("Station revision manifest identity is corrupt.");
    }
    if (packageRevision) {
      expectedRootEntries.push("package-driver-manifests", "package-driver-reviews", "package-capabilities");
    }
    const { fingerprintHash, ...runtimeIdentity } = manifest.identity.runtimeFingerprint;
    if (
      sha256(canonicalJson(runtimeIdentity)) !== fingerprintHash ||
      manifest.identity.qcodesValidation.version !== manifest.identity.runtimeFingerprint.packages.qcodes ||
      manifest.identity.qcodesValidation.schemaPath !== manifest.identity.runtimeFingerprint.qcodesSchema.path ||
      manifest.identity.qcodesValidation.schemaSha256 !== manifest.identity.runtimeFingerprint.qcodesSchema.sha256 ||
      !UUID_PATTERN.test(manifest.provenance.draftId) ||
      !Number.isInteger(manifest.provenance.draftRevision) || manifest.provenance.draftRevision < 1 ||
      !["missing-safety", "invalid", "provider-unavailable", "driver-unverified"].includes(manifest.assessment.controlReadiness) ||
      !SHA256_PATTERN.test(manifest.assessment.qcodesValidatedHash) ||
      !Number.isFinite(Date.parse(manifest.revision.createdAt))
    ) throw new Error("Station revision runtime evidence is corrupt.");
    if (manifest.identity.controlDescriptor) expectedRootEntries.push("station.control.json");
    if (canonicalJson(readdirSync(root).sort()) !== canonicalJson(expectedRootEntries.sort())) {
      throw new Error("Station revision contains an unexpected or missing artifact.");
    }
    const derivedRevision = revisionFromIdentity(
      manifest.identity,
      manifest.provenance,
      manifest.assessment,
      stationRevisionId,
      manifest.revision.createdAt,
    );
    if (canonicalJson(derivedRevision) !== canonicalJson(manifest.revision)) throw new Error("Station revision summary is corrupt.");
    const stationYaml = readPrivateFile(join(root, "station.yaml"), 256 * 1024, "Station revision YAML");
    if (sha256(stationYaml) !== manifest.identity.stationYamlSha256) throw new Error("Station revision YAML is corrupt.");
    const model = JSON.parse(readPrivateFile(join(root, "model.json"), 512 * 1024, "Station revision model"));
    if (
      sha256(JSON.stringify(model)) !== manifest.identity.normalizedModelSha256 ||
      canonicalJson(model) !== canonicalJson(manifest.identity.normalizedModel)
    ) throw new Error("Station revision model is corrupt.");
    const storedRuntime = JSON.parse(readPrivateFile(join(root, "runtime-fingerprint.json"), 2 * 1024 * 1024, "Station revision runtime fingerprint"));
    if (canonicalJson(storedRuntime) !== canonicalJson(manifest.identity.runtimeFingerprint)) {
      throw new Error("Station revision runtime fingerprint is corrupt.");
    }
    let controlDescriptor: DesktopStationControlDescriptorV1 | null = null;
    if (manifest.identity.controlDescriptor) {
      const descriptor = JSON.parse(readPrivateFile(join(root, "station.control.json"), 512 * 1024, "Station revision control descriptor"));
      if (
        sha256(canonicalJson(descriptor)) !== manifest.identity.controlDescriptorSha256 ||
        canonicalJson(descriptor) !== canonicalJson(manifest.identity.controlDescriptor)
      ) throw new Error("Station revision control descriptor is corrupt.");
      controlDescriptor = descriptor as DesktopStationControlDescriptorV1;
    }
    const drivers = this.verifyRevisionDrivers(root, manifest);
    const packageDrivers = this.verifyRevisionPackageDrivers(root, manifest);
    return {
      revision: structuredClone(manifest.revision),
      manifestSha256: sha256(manifestText),
      identity: structuredClone(manifest.identity),
      assessment: structuredClone(manifest.assessment),
      stationYaml,
      normalizedModel: structuredClone(model as DesktopStructuredStationV1),
      runtimeFingerprint: structuredClone(storedRuntime as Omit<DesktopRuntimeFingerprint, "createdAt">),
      controlDescriptor: controlDescriptor ? structuredClone(controlDescriptor) : null,
      qcodesValidatedHash: manifest.assessment.qcodesValidatedHash,
      drivers,
      ...(packageDrivers.length > 0 ? { packageDrivers } : {}),
    };
  }

  getVerifiedCommittedRevisionBundle(stationRevisionId: string): DesktopStationVerifiedRevisionBundle {
    const bundle = this.readRevisionBundle(stationRevisionId);
    this.readCommitReceipt(stationRevisionId, bundle.manifestSha256);
    const { identity: _identity, assessment: _assessment, ...verified } = bundle;
    return verified;
  }

  listVerifiedCommittedRevisions(): DesktopStationRevision[] {
    return readdirSync(this.revisionRefsPath)
      .flatMap((name) => {
        const match = /^([a-f0-9]{64})\.json$/.exec(name);
        if (!match || !pathEntryExists(this.receiptPath(match[1]!))) return [];
        return [this.getVerifiedCommittedRevisionBundle(match[1]!).revision];
      })
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.stationRevisionId.localeCompare(right.stationRevisionId));
  }

  reviewDriverExecutionTrust(input: { stationRevisionId: string }): DesktopStationDriverExecutionTrustReview {
    exactKeys(input as unknown as Record<string, unknown>, ["stationRevisionId"], "Driver execution trust review request");
    if (!SHA256_PATTERN.test(input.stationRevisionId)) throw new Error("Station revision ID is invalid.");
    const bundle = this.getVerifiedCommittedRevisionBundle(input.stationRevisionId);
    const authority = this.executionTrustAuthority(bundle);
    this.assertExecutionTrustRuntimeCurrent(bundle);
    const packageSources = new Map((bundle.packageDrivers ?? []).map((driver) => {
      const expected = driver.driverManifest.authority;
      const inspected = inspectInstalledPackageDriverWithoutImport(
        bundle.runtimeFingerprint.python.executableRealPath,
        bundle.runtimeFingerprint.python.sitePackagesRealPaths,
        expected.importedDriverType,
      );
      if (
        inspected.distribution !== expected.distribution || inspected.version !== expected.version ||
        inspected.moduleName !== expected.moduleName || inspected.className !== expected.className ||
        inspected.moduleRelativePath !== expected.moduleRelativePath ||
        inspected.sourceSha256 !== expected.moduleSourceSha256 || inspected.sourceSize !== expected.moduleSourceSize
      ) throw new Error("Installed package driver source changed after Station revision commit.");
      return [driver.binding.driverRevisionId, inspected.source] as const;
    }));
    const now = this.now();
    if (!Number.isFinite(now.valueOf())) throw new Error("Driver execution trust clock is invalid.");
    const expiresAt = new Date(now.valueOf() + EXECUTION_TRUST_TTL_MS);
    const random = this.randomTokenBytes();
    if (!Buffer.isBuffer(random) || random.length !== 32) throw new Error("Driver execution trust token generator returned invalid entropy.");
    const confirmationToken = `${EXECUTION_TRUST_TOKEN_PREFIX}${random.toString("base64url")}`;
    const authoritySha256 = sha256(canonicalJson(authority));
    const payload: StoredExecutionTrustChallenge = {
      schemaVersion: EXECUTION_TRUST_CHALLENGE_SCHEMA,
      tokenHash: this.executionTrustTokenHash(confirmationToken),
      issuedAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      stationRevisionId: input.stationRevisionId,
      manifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      authoritySha256,
    };
    const envelope: StoredExecutionTrustChallengeEnvelope = {
      payload,
      recordMac: this.hostMac(EXECUTION_TRUST_CHALLENGE_SCHEMA, payload),
    };
    const path = this.executionTrustChallengePath(confirmationToken);
    try {
      writePrivateNoReplaceAtomic(path, `${JSON.stringify(envelope, null, 2)}\n`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Driver execution trust token collision detected.");
      throw error;
    }
    return {
      confirmationToken,
      expiresAt: expiresAt.toISOString(),
      authority,
      authoritySha256,
      runtimeFingerprint: structuredClone(bundle.runtimeFingerprint),
      drivers: bundle.drivers.map((driver) => ({
        attachmentId: driver.binding.attachmentId,
        driverRevisionId: driver.binding.driverRevisionId,
        sourceSha256: driver.binding.sourceSha256,
        source: driver.source,
      })),
      ...((bundle.packageDrivers?.length ?? 0) > 0 ? {
        packageDrivers: bundle.packageDrivers!.map((driver) => ({
          attachmentId: driver.binding.attachmentId,
          driverRevisionId: driver.binding.driverRevisionId,
          authoritySha256: driver.binding.authoritySha256,
          distribution: driver.driverManifest.authority.distribution,
          version: driver.driverManifest.authority.version,
          moduleName: driver.binding.moduleName,
          className: driver.binding.className,
          moduleRelativePath: driver.driverManifest.authority.moduleRelativePath,
          moduleSourceSha256: driver.driverManifest.authority.moduleSourceSha256,
          moduleSourceSize: driver.driverManifest.authority.moduleSourceSize,
          source: packageSources.get(driver.binding.driverRevisionId)!,
          staticScan: structuredClone(driver.driverManifest.authority.staticScan),
          capabilities: structuredClone(driver.binding.capabilities),
          reviewedCapabilities: driver.capabilities.map(({ inventory, review: capabilityReview }) => ({
            instrumentName: inventory.instrumentName,
            allowedParameterPaths: [...capabilityReview.allowedParameterPaths],
          })),
        })),
      } : {}),
    };
  }

  confirmDriverExecutionTrust(input: {
    stationRevisionId: string;
    confirmationToken: string;
    confirmed: boolean;
  }): DesktopStationDriverExecutionAuthorization {
    exactKeys(input as unknown as Record<string, unknown>, [
      "stationRevisionId", "confirmationToken", "confirmed",
    ], "Driver execution trust confirmation request");
    if (input.confirmed !== true) throw new Error("Explicit execution authorization is required.");
    if (!SHA256_PATTERN.test(input.stationRevisionId)) throw new Error("Station revision ID is invalid.");
    const challenge = this.readExecutionTrustChallenge(input.confirmationToken);
    if (challenge.stationRevisionId !== input.stationRevisionId || this.now().valueOf() >= Date.parse(challenge.expiresAt)) {
      throw new Error("Driver execution trust confirmation token is unavailable or invalid.");
    }
    const bundle = this.getVerifiedCommittedRevisionBundle(input.stationRevisionId);
    const authority = this.executionTrustAuthority(bundle);
    const authoritySha256 = sha256(canonicalJson(authority));
    if (
      challenge.manifestSha256 !== bundle.manifestSha256 ||
      challenge.runtimeFingerprintHash !== bundle.runtimeFingerprint.fingerprintHash ||
      challenge.authoritySha256 !== authoritySha256
    ) throw new Error("Driver execution trust confirmation token is unavailable or invalid.");
    this.assertExecutionTrustRuntimeCurrent(bundle);
    const existing = this.tryGetVerifiedDriverExecutionAuthorization(input.stationRevisionId, bundle);
    if (existing) return existing;
    const confirmedAt = this.now();
    if (!Number.isFinite(confirmedAt.valueOf()) || confirmedAt.valueOf() >= Date.parse(challenge.expiresAt)) {
      throw new Error("Driver execution trust confirmation token is unavailable or invalid.");
    }
    const authorization: DesktopStationDriverExecutionAuthorization = {
      schemaVersion: authority.schemaVersion === PACKAGE_EXECUTION_TRUST_AUTHORITY_SCHEMA
        ? PACKAGE_EXECUTION_AUTHORIZATION_SCHEMA : EXECUTION_AUTHORIZATION_SCHEMA,
      authorizationId: randomUUID(),
      authority,
      authoritySha256,
      scope: "exact-station-revision",
      confirmed: true,
      authorizer: "local-user",
      confirmedAt: confirmedAt.toISOString(),
      userDriverCodeExecuted: false,
      trustedImportCompletionClaimed: false,
    };
    const authorizationSha256 = sha256(canonicalJson(authorization));
    const receiptPayload: Omit<DesktopStationDriverExecutionAuthorizationReceipt, "recordMac"> = {
      schemaVersion: EXECUTION_AUTHORIZATION_RECEIPT_SCHEMA,
      authorizationId: authorization.authorizationId,
      stationRevisionId: authority.stationRevisionId,
      manifestSha256: authority.manifestSha256,
      runtimeFingerprintHash: authority.runtimeFingerprintHash,
      authoritySha256,
      authorizationSha256,
      issuedAt: confirmedAt.toISOString(),
    };
    const receipt: DesktopStationDriverExecutionAuthorizationReceipt = {
      ...receiptPayload,
      recordMac: this.hostMac(EXECUTION_AUTHORIZATION_RECEIPT_SCHEMA, receiptPayload),
    };
    const envelope: StoredExecutionAuthorizationEnvelope = { authorization, receipt };
    this.assertExecutionTrustRuntimeCurrent(bundle);
    const path = this.executionTrustReceiptPath(input.stationRevisionId, bundle.manifestSha256);
    try {
      writePrivateNoReplaceAtomic(path, `${JSON.stringify(envelope, null, 2)}\n`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const winner = this.tryGetVerifiedDriverExecutionAuthorization(input.stationRevisionId, bundle);
      if (winner) return winner;
      throw new Error("Driver execution authorization receipt is unavailable or invalid.");
    }
    return this.getVerifiedDriverExecutionAuthorization(input.stationRevisionId);
  }

  getVerifiedDriverExecutionAuthorization(stationRevisionId: string): DesktopStationDriverExecutionAuthorization {
    if (!SHA256_PATTERN.test(stationRevisionId)) throw new Error("Station revision ID is invalid.");
    const bundle = this.getVerifiedCommittedRevisionBundle(stationRevisionId);
    this.assertExecutionTrustRuntimeCurrent(bundle);
    const authorization = this.tryGetVerifiedDriverExecutionAuthorization(stationRevisionId, bundle);
    if (!authorization) throw new Error("Driver execution authorization receipt is unavailable or invalid.");
    return authorization;
  }

  issueDriverProbeReceipt(evidence: DesktopStationDriverProbeEvidence): DesktopStationDriverProbeReceipt {
    const issuedAt = this.now();
    if (!Number.isFinite(issuedAt.valueOf()) || issuedAt.valueOf() < Date.parse(evidence.completedAt)) {
      throw new Error("Station driver probe receipt clock is invalid.");
    }
    const payload: Omit<DesktopStationDriverProbeReceipt, "recordMac"> = {
      schemaVersion: DRIVER_PROBE_RECEIPT_SCHEMA,
      probeId: evidence.probeId,
      stationId: evidence.stationId,
      stationRevisionId: evidence.stationRevisionId,
      manifestSha256: evidence.manifestSha256,
      runtimeFingerprintHash: evidence.runtimeFingerprintHash,
      evidenceSha256: this.driverProbeEvidenceHash(evidence),
      issuedAt: issuedAt.toISOString(),
    };
    return {
      ...payload,
      recordMac: this.hostMac(DRIVER_PROBE_RECEIPT_SCHEMA, payload),
    };
  }

  verifyDriverProbeReceipt(
    evidence: DesktopStationDriverProbeEvidence,
    receipt: DesktopStationDriverProbeReceipt,
  ): boolean {
    try {
      if (!isRecord(receipt)) return false;
      exactKeys(receipt, [
        "schemaVersion", "probeId", "stationId", "stationRevisionId", "manifestSha256",
        "runtimeFingerprintHash", "evidenceSha256", "issuedAt", "recordMac",
      ], "Station driver probe receipt");
      if (
        receipt.schemaVersion !== DRIVER_PROBE_RECEIPT_SCHEMA || receipt.probeId !== evidence.probeId ||
        receipt.stationId !== evidence.stationId || receipt.stationRevisionId !== evidence.stationRevisionId ||
        receipt.manifestSha256 !== evidence.manifestSha256 ||
        receipt.runtimeFingerprintHash !== evidence.runtimeFingerprintHash ||
        receipt.evidenceSha256 !== this.driverProbeEvidenceHash(evidence) ||
        !SHA256_PATTERN.test(receipt.evidenceSha256) || !SHA256_PATTERN.test(receipt.recordMac) ||
        !Number.isFinite(Date.parse(receipt.issuedAt)) || Date.parse(receipt.issuedAt) < Date.parse(evidence.completedAt)
      ) return false;
      const { recordMac: _recordMac, ...payload } = receipt;
      const expected = this.hostMac(DRIVER_PROBE_RECEIPT_SCHEMA, payload);
      return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(receipt.recordMac, "hex"));
    } catch {
      return false;
    }
  }

  getVerifiedDriverExecutionAuthorizationRecord(stationRevisionId: string): StoredExecutionAuthorizationEnvelope {
    if (!SHA256_PATTERN.test(stationRevisionId)) throw new Error("Station revision ID is invalid.");
    const bundle = this.getVerifiedCommittedRevisionBundle(stationRevisionId);
    this.assertExecutionTrustRuntimeCurrent(bundle);
    return this.readVerifiedExecutionAuthorizationEnvelope(stationRevisionId, bundle);
  }

  findVerifiedDriverExecutionAuthorizationRecord(stationRevisionId: string): StoredExecutionAuthorizationEnvelope | null {
    if (!SHA256_PATTERN.test(stationRevisionId)) throw new Error("Station revision ID is invalid.");
    const bundle = this.getVerifiedCommittedRevisionBundle(stationRevisionId);
    this.assertExecutionTrustRuntimeCurrent(bundle);
    const path = this.executionTrustReceiptPath(stationRevisionId, bundle.manifestSha256);
    return pathEntryExists(path) ? this.readVerifiedExecutionAuthorizationEnvelope(stationRevisionId, bundle) : null;
  }

  verifyDriverExecutionAuthorizationReceipt(
    authorization: DesktopStationDriverExecutionAuthorization,
    receipt: DesktopStationDriverExecutionAuthorizationReceipt,
  ): boolean {
    try {
      if (!isRecord(authorization) || !isRecord(receipt)) return false;
      const receiptPayload = { ...receipt } as Record<string, unknown>;
      delete receiptPayload.recordMac;
      if (
        ![EXECUTION_AUTHORIZATION_SCHEMA, PACKAGE_EXECUTION_AUTHORIZATION_SCHEMA].includes(authorization.schemaVersion) ||
        !UUID_PATTERN.test(authorization.authorizationId) ||
        authorization.confirmed !== true || authorization.authorizer !== "local-user" ||
        authorization.scope !== "exact-station-revision" || authorization.userDriverCodeExecuted !== false ||
        authorization.trustedImportCompletionClaimed !== false ||
        !(
          (authorization.schemaVersion === EXECUTION_AUTHORIZATION_SCHEMA &&
            authorization.authority.schemaVersion === EXECUTION_TRUST_AUTHORITY_SCHEMA &&
            authorization.authority.policyRevision === EXECUTION_TRUST_POLICY &&
            authorization.authority.packageDrivers === undefined) ||
          (authorization.schemaVersion === PACKAGE_EXECUTION_AUTHORIZATION_SCHEMA &&
            authorization.authority.schemaVersion === PACKAGE_EXECUTION_TRUST_AUTHORITY_SCHEMA &&
            authorization.authority.policyRevision === PACKAGE_EXECUTION_TRUST_POLICY &&
            Array.isArray(authorization.authority.packageDrivers) && authorization.authority.packageDrivers.length > 0)
        ) ||
        !Number.isFinite(Date.parse(authorization.confirmedAt)) ||
        sha256(canonicalJson(authorization.authority)) !== authorization.authoritySha256 ||
        receipt.schemaVersion !== EXECUTION_AUTHORIZATION_RECEIPT_SCHEMA ||
        receipt.authorizationId !== authorization.authorizationId ||
        receipt.stationRevisionId !== authorization.authority.stationRevisionId ||
        receipt.manifestSha256 !== authorization.authority.manifestSha256 ||
        receipt.runtimeFingerprintHash !== authorization.authority.runtimeFingerprintHash ||
        receipt.authoritySha256 !== authorization.authoritySha256 ||
        receipt.authorizationSha256 !== sha256(canonicalJson(authorization)) ||
        receipt.issuedAt !== authorization.confirmedAt || !Number.isFinite(Date.parse(receipt.issuedAt)) ||
        !SHA256_PATTERN.test(receipt.recordMac)
      ) return false;
      const expected = this.hostMac(EXECUTION_AUTHORIZATION_RECEIPT_SCHEMA, receiptPayload);
      return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(receipt.recordMac, "hex"));
    } catch {
      return false;
    }
  }

  private driverProbeEvidenceHash(evidence: DesktopStationDriverProbeEvidence): string {
    const normalized = JSON.parse(JSON.stringify(evidence)) as DesktopStationDriverProbeEvidence;
    return sha256(canonicalJson(normalized));
  }

  private assertRevisionMatchesPreviewAuthority(
    bundle: VerifiedRevisionBundleInternal,
    payload: StoredPreviewTokenPayload,
  ): void {
    this.assertRevisionMatchesAuthority(bundle, payload.previewIdentity, payload.previewAssessment);
  }

  private assertRevisionMatchesBuildAuthority(
    bundle: VerifiedRevisionBundleInternal,
    built: AuthoritativeBuild,
  ): void {
    if (!built.identity || !built.validation.validatedHash) {
      throw new Error("Station revision authority is incomplete.");
    }
    this.assertRevisionMatchesAuthority(bundle, built.identity, {
      controlReadiness: built.preview.readiness.controlReadiness,
      qcodesValidatedHash: built.validation.validatedHash,
    });
  }

  private assertRevisionMatchesAuthority(
    bundle: VerifiedRevisionBundleInternal,
    identity: StationRevisionIdentity,
    assessment: StationRevisionAssessment,
  ): void {
    if (
      bundle.revision.stationRevisionId !== sha256(canonicalJson(identity)) ||
      canonicalJson(bundle.identity) !== canonicalJson(identity) ||
      canonicalJson(bundle.assessment) !== canonicalJson(assessment)
    ) throw new Error("Station revision manifest does not match the committing authority record.");
  }

  private revisionForCommit(revision: DesktopStationRevision, payload: StoredPreviewTokenPayload): DesktopStationRevision {
    return {
      ...revision,
      draftId: payload.draftId,
      draftRevision: payload.expectedRevision,
      controlReadiness: payload.previewAssessment.controlReadiness,
    };
  }

  private async buildAuthoritative(input: {
    draftId: string;
    expectedRevision: number;
    expectedRuntimeFingerprintHash?: string;
  }): Promise<AuthoritativeBuild> {
    const profileState = this.options.driverAssistant.getProfileCandidate(input.draftId);
    const draft = profileState.draft;
    if (draft.revision !== input.expectedRevision) throw new Error("Station draft changed; reload it before previewing.");
    if (!profileState.candidate) throw new Error("Save the Station profile candidate before previewing.");
    if (profileState.stale || profileState.candidate.draftRevision !== draft.revision) {
      throw new Error("Station profile candidate is stale; review and save it again before previewing.");
    }
    const candidate = profileState.candidate;
    await this.options.assertImportedCandidateAuthority?.(input.draftId, input.expectedRevision);
    const snapshotHash = draftSnapshotSha256(draft, candidate);
    const revisionIds = referencedDriverRevisionIds(candidate.model);
    const packageImportBindings = candidate.schemaVersion === "qdevbot.station-assistant-candidate/2" &&
      candidate.importAuthority?.schemaVersion === "qdevbot.station-import-authority/2"
      ? candidate.importAuthority.bindings.filter((binding) => binding.artifactKind === "installed-package")
      : [];
    const packageRevisionIds = new Set(packageImportBindings.map((binding) => binding.driverRevisionId));
    const sourceRevisionIds = revisionIds.filter((driverRevisionId) => !packageRevisionIds.has(driverRevisionId));
    const staticCapabilities = sourceRevisionIds.length > 0
      ? this.options.driverAssistant.resolveReviewedStaticCapabilities({
          draftId: input.draftId,
          expectedRevision: input.expectedRevision,
          driverRevisionIds: sourceRevisionIds,
        })
      : [];
    if (packageRevisionIds.size > 0 && !this.options.driverCapabilityService) {
      throw new Error("Installed package capability authority is unavailable for Station preview.");
    }
    const packageCapabilityEntries = packageImportBindings.map((binding) => {
      if (
        !binding.capabilityInventoryId || !binding.capabilityReviewId ||
        !binding.reviewedParameterPathsSha256 || !binding.structuredModelSha256 || !binding.capabilityContextSha256
      ) throw new Error("Installed package capability binding is incomplete for Station preview.");
      const attachment = draft.installedPackageDriverAttachments.find((candidateAttachment) => (
        candidateAttachment.attachmentId === binding.attachmentId &&
        candidateAttachment.driverRevisionId === binding.driverRevisionId &&
        candidateAttachment.driver.authoritySha256 === binding.authoritySha256 &&
        candidateAttachment.driverReview.reviewId === binding.reviewId
      ));
      if (!attachment) throw new Error("Installed package attachment changed before Station preview.");
      const reviewed = this.options.driverCapabilityService!.findReviewedInstalledPackageParameterCapability({
        driverRevisionId: binding.driverRevisionId,
        authoritySha256: binding.authoritySha256,
        attachmentReviewId: binding.reviewId,
        draftId: draft.draftId,
        draftRevision: draft.revision,
        capabilityContextSha256: binding.capabilityContextSha256,
        runtimeFingerprintHash: attachment.driver.authority.runtimeFingerprintHash,
        structuredModelSha256: binding.structuredModelSha256,
        instrumentName: binding.instrumentName,
        inventoryId: binding.capabilityInventoryId,
        capabilityReviewId: binding.capabilityReviewId,
      });
      if (
        !reviewed || reviewed.inventory.inventoryId !== binding.capabilityInventoryId ||
        reviewed.review.reviewId !== binding.capabilityReviewId ||
        reviewed.review.reviewedParameterPathsSha256 !== binding.reviewedParameterPathsSha256 ||
        binding.structuredModelSha256 !== sha256(canonicalJson(candidate.model))
      ) throw new Error("Installed package capability review is missing, stale, or does not match the candidate.");
      const instrument = candidate.model.instruments.find((candidateInstrument) => (
        candidateInstrument.name === binding.instrumentName && candidateInstrument.driverRevisionId === binding.driverRevisionId
      ));
      if (!instrument) throw new Error("Installed package capability instrument disappeared from the candidate.");
      return { binding, attachment, reviewed, instrument };
    });
    const expectedPackageInstruments = candidate.model.instruments
      .filter((instrument) => packageRevisionIds.has(instrument.driverRevisionId))
      .map(({ name, driverRevisionId }) => ({ instrumentName: name, driverRevisionId }))
      .sort((left, right) => left.instrumentName.localeCompare(right.instrumentName));
    const reviewedPackageInstruments = packageCapabilityEntries
      .map(({ binding }) => ({ instrumentName: binding.instrumentName, driverRevisionId: binding.driverRevisionId }))
      .sort((left, right) => left.instrumentName.localeCompare(right.instrumentName));
    if (canonicalJson(expectedPackageInstruments) !== canonicalJson(reviewedPackageInstruments)) {
      throw new Error("Installed package capability reviews do not cover the exact candidate instruments.");
    }
    const packageBindingsByRevision = new Map<string, DesktopStationYamlResolvedDriver>();
    for (const entry of packageCapabilityEntries) {
      const existing = packageBindingsByRevision.get(entry.binding.driverRevisionId);
      const reviewIds = packageCapabilityEntries
        .filter((candidateEntry) => candidateEntry.binding.driverRevisionId === entry.binding.driverRevisionId)
        .map((candidateEntry) => candidateEntry.reviewed.review.reviewId)
        .sort();
      const instrumentModels = packageCapabilityEntries
        .filter((candidateEntry) => candidateEntry.binding.driverRevisionId === entry.binding.driverRevisionId)
        .map((candidateEntry) => candidateEntry.instrument);
      packageBindingsByRevision.set(entry.binding.driverRevisionId, {
        driverRevisionId: entry.binding.driverRevisionId,
        capabilityRevisionId: sha256(canonicalJson({
          policyRevision: "qdevbot.station-package-profile-capability/1",
          driverRevisionId: entry.binding.driverRevisionId,
          reviewIds,
          structuredModelSha256: entry.binding.structuredModelSha256,
        })),
        moduleName: entry.attachment.driver.authority.moduleName,
        moduleSourceSha256: entry.attachment.driver.authority.moduleSourceSha256,
        className: entry.attachment.driver.authority.className,
        allowedInitKeys: [...new Set(instrumentModels.flatMap((instrument) => instrument.init.map(({ name }) => name)))].sort(),
        requiredInitKeys: existing?.requiredInitKeys ?? instrumentModels[0]!.init.map(({ name }) => name)
          .filter((name) => instrumentModels.every((instrument) => instrument.init.some((entry) => entry.name === name))).sort(),
        allowsAddress: instrumentModels.some((instrument) => instrument.address !== undefined),
        requiresAddress: instrumentModels.every((instrument) => instrument.address !== undefined),
        allowsPort: instrumentModels.some((instrument) => instrument.port !== undefined),
        requiresPort: instrumentModels.every((instrument) => instrument.port !== undefined),
        allowedParameterPaths: packageCapabilityEntries
          .filter((candidateEntry) => candidateEntry.binding.driverRevisionId === entry.binding.driverRevisionId)
          .slice(1)
          .reduce(
            (intersection, candidateEntry) => intersection.filter((path) => (
              candidateEntry.reviewed.review.allowedParameterPaths.includes(path)
            )),
            [...packageCapabilityEntries.find((candidateEntry) => (
              candidateEntry.binding.driverRevisionId === entry.binding.driverRevisionId
            ))!.reviewed.review.allowedParameterPaths],
          ).sort(),
        reservedAliasNames: [],
        capabilityEvidence: "reviewed-runtime-observation",
        runtimeVerified: false,
      });
    }
    const packageCapabilities: ReviewedPackageCapability[] = packageCapabilityEntries.map((entry) => ({
      attachment: entry.attachment,
      binding: packageBindingsByRevision.get(entry.binding.driverRevisionId)!,
      importBinding: entry.binding,
      inventory: entry.reviewed.inventory,
      capabilityReview: entry.reviewed.review,
    }));
    const packageRequirements = [...new Set(packageCapabilities.map(({ attachment }) => (
      `${attachment.driver.authority.distribution}==${attachment.driver.authority.version}`
    )))];
    for (const { attachment } of packageCapabilities) {
      const authority = attachment.driver.authority;
      const current = this.options.runtimeEnvironmentService.fingerprint([`${authority.distribution}==${authority.version}`]);
      if (!installedPackageAuthorityMatchesRuntime({
        authority,
        currentRuntime: current,
        currentRuntimeIsPackagedManaged:
          this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(current) === true,
      })) throw new Error("Installed package runtime authority changed before Station preview.");
    }
    const dependencies = [...new Set([
      ...staticCapabilities.flatMap((capability) => capability.driver.dependencies),
      ...packageRequirements,
    ])].sort();
    const fingerprintBeforeValidation = this.options.runtimeEnvironmentService.fingerprint(dependencies);
    withoutRuntimeTimestamp(fingerprintBeforeValidation);
    if (input.expectedRuntimeFingerprintHash && input.expectedRuntimeFingerprintHash !== fingerprintBeforeValidation.fingerprintHash) {
      throw new Error("Selected runtime environment changed after the expected fingerprint was recorded.");
    }
    const structuredModelSha256 = sha256(canonicalJson(candidate.model));
    const readableParametersByInstrument = new Map<string, Set<string>>();
    const settableParametersByInstrument = new Map<string, Set<string>>();
    const validatorsByInstrument = new Map<string, Map<string, DesktopStationDriverParameterCapability["validator"]>>();
    const capabilities = staticCapabilities.map((capability) => {
      const instrumentModels = candidate.model.instruments.filter((instrument) => (
        instrument.driverRevisionId === capability.driver.driverRevisionId
      ));
      const reviewed = this.options.driverCapabilityService && instrumentModels.length > 0
        ? instrumentModels.map((instrument) => this.options.driverCapabilityService!.findReviewedParameterCapability({
            driverRevisionId: capability.driver.driverRevisionId,
            sourceSha256: capability.driver.sourceSha256,
            reviewId: capability.review.reviewId,
            runtimeFingerprintHash: fingerprintBeforeValidation.fingerprintHash,
            structuredModelSha256,
            instrumentName: instrument.name,
          }))
        : [];
      if (reviewed.length !== instrumentModels.length || reviewed.some((entry) => entry === null)) return capability;
      const exactReviews = reviewed.filter((entry): entry is NonNullable<typeof entry> => entry !== null);
      for (const { inventory, review } of exactReviews) {
        readableParametersByInstrument.set(inventory.instrumentName, new Set(
          inventory.parameters
            .filter((parameter) => parameter.gettable && review.allowedParameterPaths.includes(parameter.path))
            .map((parameter) => parameter.path),
        ));
        settableParametersByInstrument.set(inventory.instrumentName, new Set(
          inventory.parameters
            .filter((parameter) => parameter.settable && review.allowedParameterPaths.includes(parameter.path))
            .map((parameter) => parameter.path),
        ));
        validatorsByInstrument.set(inventory.instrumentName, new Map(
          inventory.parameters
            .filter((parameter) => review.allowedParameterPaths.includes(parameter.path))
            .map((parameter) => [parameter.path, parameter.validator]),
        ));
      }
      const allowedParameterPaths = exactReviews.slice(1).reduce(
        (intersection, entry) => intersection.filter((path) => entry.review.allowedParameterPaths.includes(path)),
        [...exactReviews[0]!.review.allowedParameterPaths],
      ).sort();
      const capabilityRevisionId = sha256(canonicalJson({
        policyRevision: "qdevbot.station-driver-capability-review-binding/1",
        staticCapabilityRevisionId: capability.binding.capabilityRevisionId,
        driverRevisionId: capability.driver.driverRevisionId,
        runtimeFingerprintHash: fingerprintBeforeValidation.fingerprintHash,
        structuredModelSha256,
        observations: exactReviews.map(({ inventory, review }) => ({
          instrumentName: inventory.instrumentName,
          inventoryId: inventory.inventoryId,
          reviewId: review.reviewId,
          reviewedParameterPathsSha256: review.reviewedParameterPathsSha256,
        })).sort((left, right) => left.instrumentName.localeCompare(right.instrumentName)),
        allowedParameterPaths,
      }));
      return {
        ...capability,
        binding: {
          ...capability.binding,
          capabilityRevisionId,
          allowedParameterPaths,
          capabilityEvidence: "reviewed-runtime-observation" as const,
          runtimeVerified: false,
        },
      };
    });
    const capabilityMap = new Map<string, { binding: DesktopStationYamlResolvedDriver }>(
      capabilities.map((capability) => [capability.driver.driverRevisionId, capability]),
    );
    for (const capability of packageCapabilities) {
      capabilityMap.set(capability.binding.driverRevisionId, { binding: capability.binding });
      readableParametersByInstrument.set(capability.inventory.instrumentName, new Set(
        capability.inventory.parameters
          .filter((parameter) => parameter.gettable && capability.capabilityReview.allowedParameterPaths.includes(parameter.path))
          .map((parameter) => parameter.path),
      ));
      settableParametersByInstrument.set(capability.inventory.instrumentName, new Set(
        capability.inventory.parameters
          .filter((parameter) => parameter.settable && capability.capabilityReview.allowedParameterPaths.includes(parameter.path))
          .map((parameter) => parameter.path),
      ));
      validatorsByInstrument.set(capability.inventory.instrumentName, new Map(
        capability.inventory.parameters
          .filter((parameter) => capability.capabilityReview.allowedParameterPaths.includes(parameter.path))
          .map((parameter) => [parameter.path, parameter.validator]),
      ));
    }
    const builder = new DesktopStationYamlBuilderService((driverRevisionId) => {
      const capability = capabilityMap.get(driverRevisionId);
      if (!capability) throw new Error("Station model references an unresolved reviewed driver capability.");
      return capability.binding;
    }).preview(candidate.model);
    const validation = await this.options.stationDraftService.validate({
      name: draft.name,
      stationYaml: builder.stationYaml,
      ...(candidate.controlDescriptor ? { controlDescriptorJson: JSON.stringify(candidate.controlDescriptor) } : {}),
    }, {
      pythonPath: fingerprintBeforeValidation.environment.pythonPath,
      executableRealPath: fingerprintBeforeValidation.python.executableRealPath,
      executableSha256: fingerprintBeforeValidation.python.executableSha256,
    });
    const runtimeFingerprint = this.options.runtimeEnvironmentService.fingerprint(dependencies);
    if (
      runtimeFingerprint.fingerprintHash !== fingerprintBeforeValidation.fingerprintHash ||
      canonicalJson(withoutRuntimeTimestamp(runtimeFingerprint)) !== canonicalJson(withoutRuntimeTimestamp(fingerprintBeforeValidation))
    ) throw new Error("Selected runtime environment changed during QCoDeS validation.");
    const issues = [...validation.issues, ...instrumentEvidenceIssues(validation, builder)];
    if (
      validation.source.qcodesVersion !== runtimeFingerprint.packages.qcodes ||
      validation.source.qcodesSchemaPath !== runtimeFingerprint.qcodesSchema.path ||
      validation.source.qcodesSchemaHash !== runtimeFingerprint.qcodesSchema.sha256 ||
      validation.source.pythonExecutableRealPath !== runtimeFingerprint.python.executableRealPath ||
      validation.source.pythonExecutableSha256 !== runtimeFingerprint.python.executableSha256
    ) {
      issues.push({
        severity: "error",
        code: "RUNTIME_QCODES_EVIDENCE_MISMATCH",
        path: "$.runtime",
        message: "QCoDeS validation evidence does not match the fingerprinted Python runtime.",
      });
    }
    let controlDescriptor: DesktopStationControlDescriptorV1 | null = null;
    if (validation.importable && validation.validatedHash) {
      controlDescriptor = this.options.stationDraftService.parseValidatedControlDescriptor({
        name: draft.name,
        stationYaml: builder.stationYaml,
        ...(candidate.controlDescriptor ? { controlDescriptorJson: JSON.stringify(candidate.controlDescriptor) } : {}),
        validatedHash: validation.validatedHash,
        instrumentNames: validation.instruments.map((instrument) => instrument.name),
      }) ?? null;
      issues.push(...parameterReferenceIssues(
        controlDescriptor,
        builder.normalizedModel,
        capabilityMap,
        readableParametersByInstrument,
        settableParametersByInstrument,
        validatorsByInstrument,
      ));
    }
    const controlReadiness: DesktopStationRevision["controlReadiness"] = validation.controlReadiness === "ready"
      ? "driver-unverified"
      : validation.controlReadiness;
    const importable = validation.importable && controlReadiness !== "invalid" && issues.every((issue) => issue.severity !== "error");
    const bindings = capabilities.map(publicDriverBinding)
      .sort((left, right) => left.driverRevisionId < right.driverRevisionId ? -1 : left.driverRevisionId > right.driverRevisionId ? 1 : 0);
    const packageDriverArtifacts: RevisionPackageDriverArtifact[] = [...packageBindingsByRevision.entries()].map(([
      driverRevisionId, resolvedBinding,
    ]) => {
      const entries = packageCapabilities.filter((capability) => capability.binding.driverRevisionId === driverRevisionId)
        .sort((left, right) => left.inventory.instrumentName.localeCompare(right.inventory.instrumentName));
      const attachment = entries[0]!.attachment;
      const capabilityEvidence = entries.map(({ inventory, capabilityReview }) => ({
        inventory: structuredClone(inventory),
        inventorySha256: sha256(canonicalJson(inventory)),
        review: structuredClone(capabilityReview),
        reviewSha256: sha256(canonicalJson(capabilityReview)),
      }));
      const binding: DesktopStationProfilePackageDriverBinding = {
        artifactKind: "installed-package",
        attachmentId: attachment.attachmentId,
        driverRevisionId,
        reviewId: attachment.driverReview.reviewId,
        authoritySha256: attachment.driver.authoritySha256,
        reviewedDigest: attachment.driverReview.reviewedDigest,
        capabilities: entries.map(({ importBinding, inventory, capabilityReview }) => ({
          instrumentName: inventory.instrumentName,
          inventoryId: inventory.inventoryId,
          reviewId: capabilityReview.reviewId,
          reviewedParameterPathsSha256: capabilityReview.reviewedParameterPathsSha256,
          capabilityContextSha256: importBinding.capabilityContextSha256!,
          structuredModelSha256: importBinding.structuredModelSha256!,
        })),
        capabilityRevisionId: resolvedBinding.capabilityRevisionId,
        moduleName: attachment.driver.authority.moduleName,
        className: attachment.driver.authority.className,
        dependencies: [`${attachment.driver.authority.distribution}==${attachment.driver.authority.version}`],
        runtimeFingerprintHash: attachment.driver.authority.runtimeFingerprintHash,
      };
      const functionalBinding = functionalPackageDriverBinding(binding);
      const driverManifest = structuredClone(attachment.driver);
      const review = structuredClone(attachment.driverReview);
      return {
        binding,
        functionalBinding,
        driverManifest,
        driverManifestSha256: sha256(canonicalJson(driverManifest)),
        review,
        reviewSha256: sha256(canonicalJson(review)),
        capabilities: capabilityEvidence,
        reviewEvidenceSha256: packageReviewEvidenceSha256(binding, sha256(canonicalJson(review)), capabilityEvidence),
      };
    }).sort((left, right) => left.binding.driverRevisionId.localeCompare(right.binding.driverRevisionId));
    const driverArtifacts = capabilities.map((capability) => {
      const { source, createdAt: _createdAt, requiresRestageForCapabilities: _requiresRestage, ...driverManifest } = capability.driver;
      const binding = publicDriverBinding(capability);
      const functionalBinding = functionalDriverBinding(binding);
      return {
        binding,
        functionalBinding,
        driverManifest,
        driverManifestSha256: sha256(canonicalJson(driverManifest)),
        review: structuredClone(capability.review),
        reviewSha256: sha256(canonicalJson(capability.review)),
        reviewEvidenceSha256: sha256(canonicalJson(deterministicReviewEvidence(capability.review))),
        source,
      } satisfies RevisionDriverArtifact;
    }).sort((left, right) => left.binding.driverRevisionId < right.binding.driverRevisionId ? -1 : 1);
    const qcodesValidation = validation.validatedHash ? {
      validatedHash: validation.validatedHash,
      version: validation.source.qcodesVersion,
      schemaPath: validation.source.qcodesSchemaPath,
      schemaSha256: validation.source.qcodesSchemaHash,
    } : undefined;
    const policies = {
      revisionPolicy: packageDriverArtifacts.length > 0 ? PACKAGE_STATION_REVISION_POLICY : STATION_REVISION_POLICY,
      builderPolicy: builder.builderPolicyRevision,
      yamlPolicy: builder.yamlPolicyRevision,
      staticCapabilityPolicy: STATIC_CAPABILITY_POLICY,
    } as const;
    const preview: DesktopStationProfilePreview = {
      draft: { draftId: draft.draftId, revision: draft.revision, name: draft.name },
      stationYaml: builder.stationYaml,
      stationYamlSha256: builder.stationYamlSha256,
      normalizedModel: structuredClone(builder.normalizedModel),
      normalizedModelSha256: builder.normalizedModelSha256,
      runtimeFingerprint: structuredClone(runtimeFingerprint),
      driverBindings: structuredClone(bindings),
      ...(packageDriverArtifacts.length > 0
        ? { packageDriverBindings: structuredClone(packageDriverArtifacts.map((artifact) => artifact.binding)) }
        : {}),
      ...(qcodesValidation ? { qcodesValidation } : {}),
      policies,
      readiness: {
        importable,
        driverVerification: capabilities.every((capability) => capability.binding.capabilityEvidence === "reviewed-runtime-observation")
          ? "reviewed-runtime-observation" : "reviewed-static-only",
        runtimeDriverVerified: false,
        controlReady: false,
        controlReadiness,
      },
      issues,
      executionEvidence: executionEvidence(),
    };
    if (!importable || !qcodesValidation) {
      return {
        draft, candidate, draftSnapshotSha256: snapshotHash, builder, capabilities, packageCapabilities,
        driverArtifacts, packageDriverArtifacts, runtimeFingerprint, validation, controlDescriptor, preview,
      };
    }
    const runtimeIdentity = withoutRuntimeTimestamp(runtimeFingerprint);
    const identity: StationRevisionIdentity = {
      schemaVersion: packageDriverArtifacts.length > 0 ? PACKAGE_STATION_REVISION_POLICY : STATION_REVISION_POLICY,
      name: draft.name,
      stationYamlSha256: builder.stationYamlSha256,
      normalizedModel: structuredClone(builder.normalizedModel),
      normalizedModelSha256: builder.normalizedModelSha256,
      controlDescriptor: controlDescriptor ? structuredClone(controlDescriptor) : null,
      controlDescriptorSha256: controlDescriptor ? sha256(canonicalJson(controlDescriptor)) : null,
      builderPolicyRevision: builder.builderPolicyRevision,
      yamlPolicyRevision: builder.yamlPolicyRevision,
      staticCapabilityPolicy: STATIC_CAPABILITY_POLICY,
      runtimeFingerprint: runtimeIdentity,
      qcodesValidation: {
        version: qcodesValidation.version,
        schemaPath: qcodesValidation.schemaPath,
        schemaSha256: qcodesValidation.schemaSha256,
      },
      drivers: driverArtifacts.map((artifact) => ({
        binding: structuredClone(artifact.functionalBinding),
        driverManifestSha256: artifact.driverManifestSha256,
        reviewEvidenceSha256: artifact.reviewEvidenceSha256,
      })),
      ...(packageDriverArtifacts.length > 0 ? {
        packageDrivers: packageDriverArtifacts.map((artifact) => ({
          binding: structuredClone(artifact.functionalBinding),
          driverManifestSha256: artifact.driverManifestSha256,
          reviewEvidenceSha256: artifact.reviewEvidenceSha256,
          capabilitiesSha256: packageCapabilitiesSha256(artifact.capabilities),
        })),
      } : {}),
      executionEvidence: executionEvidence(),
    };
    const proposedStationRevisionId = sha256(canonicalJson(identity));
    return {
      draft,
      candidate,
      draftSnapshotSha256: snapshotHash,
      builder,
      capabilities,
      packageCapabilities,
      driverArtifacts,
      packageDriverArtifacts,
      runtimeFingerprint,
      validation,
      controlDescriptor,
      preview,
      identity,
      proposedStationRevisionId,
    };
  }

  private assertRuntimeStillCurrent(built: AuthoritativeBuild): void {
    for (const artifact of built.packageDriverArtifacts) {
      const authority = artifact.driverManifest.authority;
      const packageRuntime = this.options.runtimeEnvironmentService.fingerprint([
        `${authority.distribution}==${authority.version}`,
      ]);
      if (!installedPackageAuthorityMatchesRuntime({
        authority,
        currentRuntime: packageRuntime,
        currentRuntimeIsPackagedManaged:
          this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(packageRuntime) === true,
      })) throw new Error("Installed package runtime authority changed before the Station authority commit point.");
    }
    const dependencies = [...new Set([
      ...built.capabilities.flatMap((capability) => capability.driver.dependencies),
      ...built.packageDriverArtifacts.flatMap((artifact) => artifact.binding.dependencies),
    ])].sort();
    const current = this.options.runtimeEnvironmentService.fingerprint(dependencies);
    if (
      current.fingerprintHash !== built.runtimeFingerprint.fingerprintHash ||
      canonicalJson(withoutRuntimeTimestamp(current)) !== canonicalJson(withoutRuntimeTimestamp(built.runtimeFingerprint))
    ) throw new Error("Selected runtime environment changed before the Station authority commit point.");
  }

  private persistRevision(
    built: AuthoritativeBuild,
    mustCommitBefore: number,
    onBeforePublish: (manifestSha256: string) => void,
  ): { revision: DesktopStationRevision; manifestSha256: string } {
    if (!built.identity || !built.proposedStationRevisionId) throw new Error("Station revision is not importable.");
    const stationRevisionId = built.proposedStationRevisionId;
    if (this.now().valueOf() >= mustCommitBefore) {
      throw new Error("Station validation token is unavailable or invalid for this draft.");
    }
    if (this.hasRevision(stationRevisionId)) {
      const existing = this.readRevisionBundle(stationRevisionId);
      this.assertRevisionMatchesBuildAuthority(existing, built);
      onBeforePublish(existing.manifestSha256);
      return { revision: existing.revision, manifestSha256: existing.manifestSha256 };
    }
    const bundleName = `${stationRevisionId}.${randomUUID()}.bundle`;
    const bundlePath = join(this.revisionsPath, bundleName);
    mkdirSync(bundlePath, { recursive: false, mode: 0o700 });
    applyPrivateMode(bundlePath, 0o700);
    let published = false;
    try {
      const artifactDirectories = [
        "drivers", "driver-manifests", "driver-reviews",
        ...(built.packageDriverArtifacts.length > 0
          ? ["package-driver-manifests", "package-driver-reviews", "package-capabilities"]
          : []),
      ];
      for (const directory of artifactDirectories) ensurePrivateDirectory(join(bundlePath, directory));
      const createdAt = this.now().toISOString();
      const provenance: StationRevisionProvenance = {
        draftId: built.draft.draftId,
        draftRevision: built.draft.revision,
      };
      const assessment: StationRevisionAssessment = {
        controlReadiness: built.preview.readiness.controlReadiness,
        qcodesValidatedHash: built.validation.validatedHash!,
      };
      const revision = revisionFromIdentity(built.identity, provenance, assessment, stationRevisionId, createdAt);
      const manifest: StoredRevisionManifest = {
        schemaVersion: built.identity.schemaVersion,
        identity: built.identity,
        provenance,
        assessment,
        revision,
        drivers: built.driverArtifacts.map((artifact) => ({
          binding: artifact.binding,
          driverManifest: artifact.driverManifest,
          driverManifestSha256: artifact.driverManifestSha256,
          review: artifact.review,
          reviewSha256: artifact.reviewSha256,
        })),
        ...(built.packageDriverArtifacts.length > 0 ? {
          packageDrivers: built.packageDriverArtifacts.map((artifact) => ({
            binding: artifact.binding,
            driverManifest: artifact.driverManifest,
            driverManifestSha256: artifact.driverManifestSha256,
            review: artifact.review,
            reviewSha256: artifact.reviewSha256,
            capabilities: artifact.capabilities,
          })),
        } : {}),
      };
      const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
      const manifestSha256 = sha256(manifestText);
      if (Buffer.byteLength(manifestText) > REVISION_MANIFEST_MAX_BYTES) throw new Error("Station revision manifest exceeds the persistence budget.");
      writePrivateFile(join(bundlePath, "manifest.json"), manifestText);
      writePrivateFile(join(bundlePath, "station.yaml"), built.builder.stationYaml);
      writePrivateFile(join(bundlePath, "model.json"), `${JSON.stringify(built.builder.normalizedModel, null, 2)}\n`);
      writePrivateFile(join(bundlePath, "runtime-fingerprint.json"), `${JSON.stringify(built.identity.runtimeFingerprint, null, 2)}\n`);
      if (built.controlDescriptor) writePrivateFile(join(bundlePath, "station.control.json"), `${JSON.stringify(built.controlDescriptor, null, 2)}\n`);
      for (const artifact of built.driverArtifacts) {
        writePrivateFile(join(bundlePath, "drivers", `${artifact.binding.moduleName}.py`), artifact.source);
        writePrivateFile(join(bundlePath, "driver-manifests", `${artifact.binding.driverRevisionId}.json`), `${JSON.stringify(artifact.driverManifest, null, 2)}\n`);
        writePrivateFile(join(bundlePath, "driver-reviews", `${artifact.binding.reviewId}.json`), `${JSON.stringify(artifact.review, null, 2)}\n`);
      }
      for (const artifact of built.packageDriverArtifacts) {
        writePrivateFile(
          join(bundlePath, "package-driver-manifests", `${artifact.binding.driverRevisionId}.json`),
          `${JSON.stringify(artifact.driverManifest, null, 2)}\n`,
        );
        writePrivateFile(
          join(bundlePath, "package-driver-reviews", `${artifact.binding.reviewId}.json`),
          `${JSON.stringify(artifact.review, null, 2)}\n`,
        );
        for (const capability of artifact.capabilities) {
          writePrivateFile(
            join(bundlePath, "package-capabilities", `${capability.inventory.inventoryId}.inventory.json`),
            `${JSON.stringify(capability.inventory, null, 2)}\n`,
          );
          writePrivateFile(
            join(bundlePath, "package-capabilities", `${capability.review.reviewId}.review.json`),
            `${JSON.stringify(capability.review, null, 2)}\n`,
          );
        }
      }
      for (const directory of artifactDirectories) fsyncDirectory(join(bundlePath, directory));
      fsyncDirectory(bundlePath);
      fsyncDirectory(this.revisionsPath);
      onBeforePublish(manifestSha256);
      try {
        published = this.publishRevisionReference(stationRevisionId, bundleName, manifestSha256, () => {
          this.assertRuntimeStillCurrent(built);
          if (this.now().valueOf() >= mustCommitBefore) {
            throw new Error("Station validation token is unavailable or invalid for this draft.");
          }
        });
      } catch (error) {
        if (error instanceof PublishedRevisionReferenceError) published = true;
        throw error;
      }
      if (!published) {
        rmSync(bundlePath, { recursive: true, force: true });
        const existing = this.readRevisionBundle(stationRevisionId);
        this.assertRevisionMatchesBuildAuthority(existing, built);
        return { revision: existing.revision, manifestSha256: existing.manifestSha256 };
      }
      return { revision, manifestSha256 };
    } catch (error) {
      if (!published && existsSync(bundlePath)) rmSync(bundlePath, { recursive: true, force: true });
      throw error;
    }
  }

  private verifyRevisionDrivers(root: string, manifest: StoredRevisionManifest): DesktopStationVerifiedRevisionBundle["drivers"] {
    if (!Array.isArray(manifest.drivers) || manifest.drivers.length !== manifest.identity.drivers.length) {
      throw new Error("Station revision driver evidence is corrupt.");
    }
    const expectedSources: string[] = [];
    const expectedManifests: string[] = [];
    const expectedReviews: string[] = [];
    const verified: DesktopStationVerifiedRevisionBundle["drivers"] = [];
    for (const stored of manifest.drivers) {
      const identity = manifest.identity.drivers.find((candidate) => candidate.binding.driverRevisionId === stored.binding.driverRevisionId);
      if (!identity || canonicalJson(identity.binding) !== canonicalJson(functionalDriverBinding(stored.binding))) {
        throw new Error("Station revision driver binding is corrupt.");
      }
      if (
        sha256(canonicalJson(stored.driverManifest)) !== stored.driverManifestSha256 ||
        stored.driverManifestSha256 !== identity.driverManifestSha256 ||
        sha256(canonicalJson(stored.review)) !== stored.reviewSha256 ||
        sha256(canonicalJson(deterministicReviewEvidence(stored.review))) !== identity.reviewEvidenceSha256
      ) throw new Error("Station revision driver evidence is corrupt.");
      if (
        stored.driverManifest.driverRevisionId !== stored.binding.driverRevisionId ||
        stored.driverManifest.sourceSha256 !== stored.binding.sourceSha256 ||
        stored.driverManifest.reviewedDigest !== stored.binding.reviewedDigest ||
        stored.driverManifest.moduleName !== stored.binding.moduleName || stored.driverManifest.className !== stored.binding.className ||
        canonicalJson(stored.driverManifest.dependencies) !== canonicalJson(stored.binding.dependencies) ||
        stored.review.reviewId !== stored.binding.reviewId || stored.review.driverRevisionId !== stored.binding.driverRevisionId ||
        stored.review.sourceSha256 !== stored.binding.sourceSha256 || stored.review.reviewedDigest !== stored.binding.reviewedDigest
      ) throw new Error("Station revision driver binding does not match its immutable evidence.");
      const sourceName = `${stored.binding.moduleName}.py`;
      const manifestName = `${stored.binding.driverRevisionId}.json`;
      const reviewName = `${stored.binding.reviewId}.json`;
      expectedSources.push(sourceName);
      expectedManifests.push(manifestName);
      expectedReviews.push(reviewName);
      const source = readPrivateFile(join(root, "drivers", sourceName), 512 * 1024, "Station revision driver source");
      if (sha256(source) !== stored.binding.sourceSha256) throw new Error("Station revision driver source is corrupt.");
      const storedManifest = JSON.parse(readPrivateFile(join(root, "driver-manifests", manifestName), 512 * 1024, "Station revision driver manifest"));
      const storedReview = JSON.parse(readPrivateFile(join(root, "driver-reviews", reviewName), 128 * 1024, "Station revision driver review"));
      if (canonicalJson(storedManifest) !== canonicalJson(stored.driverManifest) || canonicalJson(storedReview) !== canonicalJson(stored.review)) {
        throw new Error("Station revision driver artifact is corrupt.");
      }
      verified.push({
        binding: structuredClone(stored.binding),
        source,
        driverManifest: structuredClone(stored.driverManifest),
        review: structuredClone(stored.review),
      });
    }
    for (const [directory, expected] of [
      ["drivers", expectedSources], ["driver-manifests", expectedManifests], ["driver-reviews", expectedReviews],
    ] as const) {
      const path = join(root, directory);
      const status = lstatSync(path);
      if (!status.isDirectory() || status.isSymbolicLink() || (process.platform !== "win32" && (status.mode & 0o077) !== 0)) {
        throw new Error("Station revision driver directory is unsafe.");
      }
      if (canonicalJson(readdirSync(path).sort()) !== canonicalJson([...expected].sort())) {
        throw new Error("Station revision driver artifact set is corrupt.");
      }
    }
    return verified;
  }

  private verifyRevisionPackageDrivers(
    root: string,
    manifest: StoredRevisionManifest,
  ): NonNullable<DesktopStationVerifiedRevisionBundle["packageDrivers"]> {
    if (manifest.schemaVersion === STATION_REVISION_POLICY) {
      if (manifest.packageDrivers !== undefined || manifest.identity.packageDrivers !== undefined) {
        throw new Error("Legacy Station revision contains package driver evidence.");
      }
      return [];
    }
    if (
      !Array.isArray(manifest.packageDrivers) || manifest.packageDrivers.length === 0 ||
      !Array.isArray(manifest.identity.packageDrivers) ||
      manifest.packageDrivers.length !== manifest.identity.packageDrivers.length
    ) throw new Error("Station revision package driver evidence is corrupt.");

    const expectedManifests: string[] = [];
    const expectedReviews: string[] = [];
    const expectedCapabilities: string[] = [];
    const seenDrivers = new Set<string>();
    const verified: NonNullable<DesktopStationVerifiedRevisionBundle["packageDrivers"]> = [];
    for (const stored of manifest.packageDrivers) {
      const { binding, driverManifest, review, capabilities } = stored;
      if (
        binding.artifactKind !== "installed-package" || !SHA256_PATTERN.test(binding.driverRevisionId) ||
        !UUID_PATTERN.test(binding.attachmentId) || !UUID_PATTERN.test(binding.reviewId) ||
        !SHA256_PATTERN.test(binding.authoritySha256) || !SHA256_PATTERN.test(binding.reviewedDigest) ||
        !SHA256_PATTERN.test(binding.capabilityRevisionId) || !SHA256_PATTERN.test(binding.runtimeFingerprintHash) ||
        seenDrivers.has(binding.driverRevisionId) || !Array.isArray(capabilities) || capabilities.length === 0
      ) throw new Error("Station revision package driver binding is corrupt.");
      seenDrivers.add(binding.driverRevisionId);
      const identity = manifest.identity.packageDrivers.find((candidate) => (
        candidate.binding.driverRevisionId === binding.driverRevisionId
      ));
      if (
        !identity || canonicalJson(identity.binding) !== canonicalJson(functionalPackageDriverBinding(binding)) ||
        sha256(canonicalJson(driverManifest)) !== stored.driverManifestSha256 ||
        stored.driverManifestSha256 !== identity.driverManifestSha256 ||
        sha256(canonicalJson(review)) !== stored.reviewSha256 ||
        packageCapabilitiesSha256(capabilities) !== identity.capabilitiesSha256 ||
        packageReviewEvidenceSha256(binding, stored.reviewSha256, capabilities) !== identity.reviewEvidenceSha256
      ) throw new Error("Station revision package driver evidence is corrupt.");

      const authority = driverManifest.authority;
      const authoritySha256 = sha256(canonicalJson(authority));
      const driverRevisionId = sha256(canonicalJson({ artifactKind: "installed-package", authoritySha256, authority }));
      const reviewedDigest = sha256(canonicalJson({
        driverRevisionId,
        authoritySha256,
        authority,
        reviewPolicyRevision: "qdevbot.installed-package-driver-review/1",
      }));
      if (
        driverManifest.schemaVersion !== "qdevbot.installed-package-driver-revision/1" ||
        driverManifest.driverRevisionId !== binding.driverRevisionId || driverRevisionId !== binding.driverRevisionId ||
        driverManifest.authoritySha256 !== binding.authoritySha256 || authoritySha256 !== binding.authoritySha256 ||
        driverManifest.reviewedDigest !== binding.reviewedDigest || reviewedDigest !== binding.reviewedDigest ||
        driverManifest.reviewPolicyRevision !== "qdevbot.installed-package-driver-review/1" ||
        !Number.isFinite(Date.parse(driverManifest.createdAt)) ||
        authority.moduleName !== binding.moduleName || authority.className !== binding.className ||
        authority.runtimeFingerprintHash !== binding.runtimeFingerprintHash ||
        canonicalJson(binding.dependencies) !== canonicalJson([`${authority.distribution}==${authority.version}`])
      ) throw new Error("Station revision package manifest does not match its immutable binding.");
      if (
        review.schemaVersion !== "qdevbot.installed-package-driver-confirmation/1" ||
        review.reviewId !== binding.reviewId || review.draftId !== manifest.provenance.draftId ||
        review.attachmentId !== binding.attachmentId || review.driverRevisionId !== binding.driverRevisionId ||
        review.authoritySha256 !== binding.authoritySha256 || review.reviewedDigest !== binding.reviewedDigest ||
        review.confirmed !== true || review.reviewer !== "local-user" || !Number.isFinite(Date.parse(review.confirmedAt))
      ) throw new Error("Station revision package review does not match its immutable binding.");

      const publicCapabilities = capabilities.map((capability) => {
        const { inventory, review: capabilityReview } = capability;
        if (
          sha256(canonicalJson(inventory)) !== capability.inventorySha256 ||
          sha256(canonicalJson(capabilityReview)) !== capability.reviewSha256
        ) throw new Error("Station revision package capability digest is corrupt.");
        const publicCapability = binding.capabilities.find((candidate) => candidate.instrumentName === inventory.instrumentName);
        if (
          !publicCapability ||
          inventory.schemaVersion !== "qdevbot.station-driver-package-capability/1" ||
          inventory.artifactKind !== "installed-package" || inventory.inventoryId !== publicCapability.inventoryId ||
          inventory.driverRevisionId !== binding.driverRevisionId || inventory.authoritySha256 !== binding.authoritySha256 ||
          inventory.attachmentReviewId !== binding.reviewId || inventory.draftId !== manifest.provenance.draftId ||
          inventory.draftRevision !== manifest.provenance.draftRevision ||
          inventory.capabilityContextSha256 !== publicCapability.capabilityContextSha256 ||
          !SHA256_PATTERN.test(inventory.runtimeFingerprintHash) ||
          inventory.qcodesVersion !== manifest.identity.qcodesValidation.version ||
          inventory.structuredModelSha256 !== publicCapability.structuredModelSha256 ||
          inventory.observationStatus !== "observed" || inventory.trustedInventoryCompletion !== false ||
          inventory.complete !== false || inventory.runtimeVerified !== false || inventory.instrumentInstantiated !== true ||
          inventory.snapshotUpdateFalse !== true || inventory.externalIoAllowed !== false ||
          inventory.truncation !== null || inventory.attempts.length !== 0 || inventory.attemptsTruncated ||
          inventory.failureCode !== undefined || inventory.allowedParameterPaths.length !== 0 ||
          canonicalJson(inventory.suggestedParameterPaths) !== canonicalJson(inventory.parameters.map(({ path }) => path).sort())
        ) throw new Error("Station revision package capability inventory is corrupt.");
        if (
          capabilityReview.schemaVersion !== "qdevbot.station-driver-package-capability-review/1" ||
          capabilityReview.artifactKind !== "installed-package" || capabilityReview.reviewId !== publicCapability.reviewId ||
          capabilityReview.inventoryId !== inventory.inventoryId || capabilityReview.driverRevisionId !== binding.driverRevisionId ||
          capabilityReview.authoritySha256 !== binding.authoritySha256 || capabilityReview.attachmentReviewId !== binding.reviewId ||
          capabilityReview.draftId !== manifest.provenance.draftId ||
          capabilityReview.draftRevision !== manifest.provenance.draftRevision ||
          capabilityReview.capabilityContextSha256 !== publicCapability.capabilityContextSha256 ||
          capabilityReview.runtimeFingerprintHash !== inventory.runtimeFingerprintHash ||
          capabilityReview.structuredModelSha256 !== publicCapability.structuredModelSha256 ||
          capabilityReview.reviewedParameterPathsSha256 !== publicCapability.reviewedParameterPathsSha256 ||
          capabilityReview.reviewedParameterPathsSha256 !== sha256(canonicalJson(capabilityReview.allowedParameterPaths)) ||
          canonicalJson(capabilityReview.allowedParameterPaths) !== canonicalJson(inventory.suggestedParameterPaths) ||
          capabilityReview.reviewer !== "local-user" || capabilityReview.confirmed !== true ||
          !Number.isFinite(Date.parse(capabilityReview.confirmedAt))
        ) throw new Error("Station revision package capability review is corrupt.");
        expectedCapabilities.push(
          `${inventory.inventoryId}.inventory.json`, `${capabilityReview.reviewId}.review.json`,
        );
        return { inventory: structuredClone(inventory), review: structuredClone(capabilityReview) };
      });
      const orderedInstrumentNames = binding.capabilities.map(({ instrumentName }) => instrumentName);
      if (
        new Set(orderedInstrumentNames).size !== orderedInstrumentNames.length ||
        canonicalJson(orderedInstrumentNames) !== canonicalJson([...orderedInstrumentNames].sort()) ||
        canonicalJson(orderedInstrumentNames) !== canonicalJson(capabilities.map(({ inventory }) => inventory.instrumentName)) ||
        binding.capabilityRevisionId !== sha256(canonicalJson({
          policyRevision: "qdevbot.station-package-profile-capability/1",
          driverRevisionId: binding.driverRevisionId,
          reviewIds: binding.capabilities.map(({ reviewId }) => reviewId).sort(),
          structuredModelSha256: binding.capabilities[0]!.structuredModelSha256,
        })) ||
        binding.capabilities.some(({ structuredModelSha256 }) => structuredModelSha256 !== binding.capabilities[0]!.structuredModelSha256)
      ) throw new Error("Station revision package capability binding is corrupt.");

      const manifestName = `${binding.driverRevisionId}.json`;
      const reviewName = `${binding.reviewId}.json`;
      expectedManifests.push(manifestName);
      expectedReviews.push(reviewName);
      const persistedManifest = JSON.parse(readPrivateFile(
        join(root, "package-driver-manifests", manifestName), 512 * 1024, "Station revision package manifest",
      ));
      const persistedReview = JSON.parse(readPrivateFile(
        join(root, "package-driver-reviews", reviewName), 128 * 1024, "Station revision package review",
      ));
      if (
        canonicalJson(persistedManifest) !== canonicalJson(driverManifest) ||
        canonicalJson(persistedReview) !== canonicalJson(review)
      ) throw new Error("Station revision package driver artifact is corrupt.");
      for (const capability of capabilities) {
        const inventoryName = `${capability.inventory.inventoryId}.inventory.json`;
        const reviewName = `${capability.review.reviewId}.review.json`;
        const persistedInventory = JSON.parse(readPrivateFile(
          join(root, "package-capabilities", inventoryName), 2 * 1024 * 1024, "Station revision package capability inventory",
        ));
        const persistedCapabilityReview = JSON.parse(readPrivateFile(
          join(root, "package-capabilities", reviewName), 256 * 1024, "Station revision package capability review",
        ));
        if (
          canonicalJson(persistedInventory) !== canonicalJson(capability.inventory) ||
          canonicalJson(persistedCapabilityReview) !== canonicalJson(capability.review)
        ) throw new Error("Station revision package capability artifact is corrupt.");
      }
      verified.push({ binding: structuredClone(binding), driverManifest: structuredClone(driverManifest), review: structuredClone(review), capabilities: publicCapabilities });
    }
    for (const [directory, expected] of [
      ["package-driver-manifests", expectedManifests],
      ["package-driver-reviews", expectedReviews],
      ["package-capabilities", expectedCapabilities],
    ] as const) {
      const path = join(root, directory);
      const status = lstatSync(path);
      if (!status.isDirectory() || status.isSymbolicLink() || (process.platform !== "win32" && (status.mode & 0o077) !== 0)) {
        throw new Error("Station revision package driver directory is unsafe.");
      }
      if (canonicalJson(readdirSync(path).sort()) !== canonicalJson([...expected].sort())) {
        throw new Error("Station revision package driver artifact set is corrupt.");
      }
    }
    return verified;
  }

  private loadOrCreateHostKey(): Buffer {
    const path = join(this.options.storagePath, ".station-revision-auth-key");
    if (!pathEntryExists(path)) {
      if (
        readdirSync(this.tokensPath).some((name) => name.endsWith(".json")) ||
        readdirSync(this.revisionRefsPath).some((name) => name.endsWith(".json")) ||
        readdirSync(this.receiptsPath).some((name) => name.endsWith(".json"))
      ) throw new Error("Station revision host authentication key is missing for existing trust records.");
      try {
        writePrivateNoReplaceAtomic(path, `${randomBytes(32).toString("hex")}\n`);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    recoverPublicationAliases(path);
    const encoded = readPrivateFile(path, 65, "Station revision host authentication key").trim();
    if (!SHA256_PATTERN.test(encoded)) throw new Error("Station revision host authentication key is corrupt.");
    return Buffer.from(encoded, "hex");
  }

  private hostMac(domain: string, payload: unknown): string {
    return createHmac("sha256", this.hostKey)
      .update(`${HOST_KEY_SCHEMA}\0${domain}\0${canonicalJson(payload)}`)
      .digest("hex");
  }

  private revisionReferencePath(stationRevisionId: string): string {
    if (!SHA256_PATTERN.test(stationRevisionId)) throw new Error("Station revision ID is invalid.");
    return join(this.revisionRefsPath, `${stationRevisionId}.json`);
  }

  private hasRevision(stationRevisionId: string): boolean {
    return pathEntryExists(this.revisionReferencePath(stationRevisionId));
  }

  private publishRevisionReference(
    stationRevisionId: string,
    bundleName: string,
    manifestSha256: string,
    beforeCommitPoint: () => void,
  ): boolean {
    const payload: StoredRevisionReference["payload"] = {
      schemaVersion: REVISION_REF_SCHEMA,
      stationRevisionId,
      bundleName,
      manifestSha256,
    };
    const reference: StoredRevisionReference = { payload, recordMac: this.hostMac(REVISION_REF_SCHEMA, payload) };
    const path = this.revisionReferencePath(stationRevisionId);
    const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.publish`);
    let linked = false;
    let failure: unknown;
    try {
      writePrivateFile(temporary, `${JSON.stringify(reference, null, 2)}\n`);
      this.options.faultInjector?.("before-revision-reference-commit-check");
      beforeCommitPoint();
      linkSync(temporary, path);
      linked = true;
      this.options.faultInjector?.("after-revision-reference-link");
      fsyncDirectory(dirname(path));
    } catch (error) {
      failure = error;
    }
    try {
      safeUnlink(temporary);
      fsyncDirectory(dirname(path));
    } catch (error) {
      failure ??= error;
    }
    if (!failure) return true;
    if (!linked && (failure as NodeJS.ErrnoException).code === "EEXIST") return false;
    if (linked) throw new PublishedRevisionReferenceError(failure);
    throw failure;
  }

  private readRevisionReference(stationRevisionId: string): StoredRevisionReference["payload"] {
    const path = this.revisionReferencePath(stationRevisionId);
    recoverPublicationAliases(path);
    let reference: StoredRevisionReference;
    try {
      reference = JSON.parse(readPrivateFile(path, 4_096, "Station revision reference")) as StoredRevisionReference;
    } catch {
      throw new Error("Immutable Station revision is unavailable or invalid.");
    }
    if (!isRecord(reference)) throw new Error("Immutable Station revision is unavailable or invalid.");
    exactKeys(reference, ["payload", "recordMac"], "Station revision reference");
    if (!isRecord(reference.payload) || typeof reference.recordMac !== "string" || !SHA256_PATTERN.test(reference.recordMac)) {
      throw new Error("Immutable Station revision is unavailable or invalid.");
    }
    exactKeys(reference.payload, ["schemaVersion", "stationRevisionId", "bundleName", "manifestSha256"], "Station revision reference payload");
    if (
      reference.payload.schemaVersion !== REVISION_REF_SCHEMA || reference.payload.stationRevisionId !== stationRevisionId ||
      !SHA256_PATTERN.test(reference.payload.manifestSha256) ||
      typeof reference.payload.bundleName !== "string" ||
      !new RegExp(`^${stationRevisionId}\\.[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\.bundle$`)
        .test(reference.payload.bundleName)
    ) throw new Error("Immutable Station revision is unavailable or invalid.");
    const expected = this.hostMac(REVISION_REF_SCHEMA, reference.payload);
    if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(reference.recordMac, "hex"))) {
      throw new Error("Immutable Station revision is unavailable or invalid.");
    }
    return reference.payload;
  }

  private collectStaleOrphanedRevisionBundles(): void {
    const now = this.now().valueOf();
    if (!Number.isFinite(now)) throw new Error("Station revision clock is invalid.");
    const referenced = new Set<string>();
    for (const name of readdirSync(this.revisionRefsPath)) {
      const match = /^([a-f0-9]{64})\.json$/.exec(name);
      if (!match) continue;
      referenced.add(this.readRevisionReference(match[1]!).bundleName);
    }
    let removed = false;
    for (const name of readdirSync(this.revisionsPath)) {
      if (!BUNDLE_NAME_PATTERN.test(name) || referenced.has(name)) continue;
      const path = join(this.revisionsPath, name);
      const status = lstatSync(path);
      if (
        !status.isDirectory() || status.isSymbolicLink() || (process.platform !== "win32" && (status.mode & 0o077) !== 0) ||
        (typeof process.getuid === "function" && status.uid !== process.getuid()) ||
        now - status.mtimeMs < ORPHAN_BUNDLE_GRACE_MS
      ) continue;
      rmSync(path, { recursive: true, force: false });
      removed = true;
    }
    if (removed) fsyncDirectory(this.revisionsPath);
  }

  private executionTrustAuthority(bundle: DesktopStationVerifiedRevisionBundle): DesktopStationDriverExecutionTrustAuthority {
    const packageDrivers = (bundle.packageDrivers ?? []).map((driver) => {
      const capabilities = driver.capabilities.map(({ inventory, review }) => ({
        inventory,
        inventorySha256: sha256(canonicalJson(inventory)),
        review,
        reviewSha256: sha256(canonicalJson(review)),
      }));
      const attachmentReviewSha256 = sha256(canonicalJson(driver.review));
      return {
        ...structuredClone(driver.binding),
        driverManifestSha256: sha256(canonicalJson(driver.driverManifest)),
        attachmentReviewSha256,
        reviewEvidenceSha256: packageReviewEvidenceSha256(driver.binding, attachmentReviewSha256, capabilities),
        capabilitiesSha256: packageCapabilitiesSha256(capabilities),
      };
    }).sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId));
    return {
      schemaVersion: packageDrivers.length > 0
        ? PACKAGE_EXECUTION_TRUST_AUTHORITY_SCHEMA : EXECUTION_TRUST_AUTHORITY_SCHEMA,
      policyRevision: packageDrivers.length > 0 ? PACKAGE_EXECUTION_TRUST_POLICY : EXECUTION_TRUST_POLICY,
      stationRevisionId: bundle.revision.stationRevisionId,
      manifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      qcodesValidatedHash: bundle.qcodesValidatedHash,
      stationYamlSha256: bundle.revision.stationYamlSha256,
      controlDescriptorSha256: bundle.revision.controlDescriptorSha256,
      drivers: bundle.drivers.map((driver) => ({
        attachmentId: driver.binding.attachmentId,
        reviewId: driver.binding.reviewId,
        driverRevisionId: driver.binding.driverRevisionId,
        sourceSha256: driver.binding.sourceSha256,
        reviewedDigest: driver.binding.reviewedDigest,
        capabilityRevisionId: driver.binding.capabilityRevisionId,
        driverManifestSha256: sha256(canonicalJson(driver.driverManifest)),
        reviewEvidenceSha256: sha256(canonicalJson(deterministicReviewEvidence(driver.review))),
        moduleName: driver.binding.moduleName,
        className: driver.binding.className,
        dependencies: [...driver.binding.dependencies],
      })).sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId)),
      ...(packageDrivers.length > 0 ? { packageDrivers } : {}),
    };
  }

  private assertExecutionTrustRuntimeCurrent(bundle: DesktopStationVerifiedRevisionBundle): void {
    for (const driver of bundle.packageDrivers ?? []) {
      const authority = driver.driverManifest.authority;
      const packageRuntime = this.options.runtimeEnvironmentService.fingerprint([
        `${authority.distribution}==${authority.version}`,
      ]);
      if (!installedPackageAuthorityMatchesRuntime({
        authority,
        currentRuntime: packageRuntime,
        currentRuntimeIsPackagedManaged:
          this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(packageRuntime) === true,
      })) throw new Error(
        "Installed Driver package changed after this Station revision was committed. Open Station setup, review the current package, run its isolated Driver check, and commit a new Station revision.",
      );
    }
    const dependencies = [...new Set([
      ...bundle.drivers.flatMap((driver) => driver.binding.dependencies),
      ...(bundle.packageDrivers ?? []).flatMap((driver) => driver.binding.dependencies),
    ])].sort();
    const current = this.options.runtimeEnvironmentService.fingerprint(dependencies);
    const sourceOnlyRuntimeCompatible = frozenSourceAuthorizationRuntimeIsCompatible({
      authorizedRuntimeKind: bundle.runtimeFingerprint.environment.kind,
      authorizedRuntimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      currentRuntimeFingerprintHash: current.fingerprintHash,
      selectedRuntimeKind: current.environment.kind,
      selectedRuntimeIsPackagedManaged:
        this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(current) === true,
      snapshotRuntimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      sourceOnlyAuthorization: (bundle.packageDrivers?.length ?? 0) === 0,
    });
    const packageRuntimeCompatible = (bundle.packageDrivers?.length ?? 0) > 0 &&
      (bundle.packageDrivers ?? []).every((driver) => installedPackageAuthorityMatchesRuntime({
        authority: driver.driverManifest.authority,
        currentRuntime: current,
        currentRuntimeIsPackagedManaged:
          this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(current) === true,
      }));
    if (
      !runtimeFingerprintEvidenceMatches(current, bundle.runtimeFingerprint) &&
      !sourceOnlyRuntimeCompatible &&
      !packageRuntimeCompatible
    ) throw new Error(
      "Driver execution trust runtime fingerprint changed. Open Station setup, recheck the Driver in the current Runtime, and commit a new Station revision before authorizing it.",
    );
  }

  private decodeExecutionTrustToken(token: string): Buffer {
    if (typeof token !== "string" || !new RegExp(`^${EXECUTION_TRUST_TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`).test(token)) {
      throw new Error("Driver execution trust confirmation token is unavailable or invalid.");
    }
    const encoded = token.slice(EXECUTION_TRUST_TOKEN_PREFIX.length);
    const raw = Buffer.from(encoded, "base64url");
    if (raw.length !== 32 || raw.toString("base64url") !== encoded) {
      throw new Error("Driver execution trust confirmation token is unavailable or invalid.");
    }
    return raw;
  }

  private executionTrustTokenHash(token: string): string {
    this.decodeExecutionTrustToken(token);
    return sha256(`${EXECUTION_TRUST_CHALLENGE_SCHEMA}\0${token}`);
  }

  private executionTrustChallengePath(token: string): string {
    return join(this.executionTrustChallengesPath, `${this.executionTrustTokenHash(token)}.json`);
  }

  private readExecutionTrustChallenge(token: string): StoredExecutionTrustChallenge {
    const path = this.executionTrustChallengePath(token);
    let envelope: StoredExecutionTrustChallengeEnvelope;
    try {
      envelope = JSON.parse(readPrivateFile(path, 16_384, "Driver execution trust challenge")) as StoredExecutionTrustChallengeEnvelope;
    } catch {
      throw new Error("Driver execution trust confirmation token is unavailable or invalid.");
    }
    if (!isRecord(envelope) || !isRecord(envelope.payload)) {
      throw new Error("Driver execution trust confirmation token is unavailable or invalid.");
    }
    exactKeys(envelope, ["payload", "recordMac"], "Driver execution trust challenge");
    exactKeys(envelope.payload, [
      "schemaVersion", "tokenHash", "issuedAt", "expiresAt", "stationRevisionId",
      "manifestSha256", "runtimeFingerprintHash", "authoritySha256",
    ], "Driver execution trust challenge payload");
    const payload = envelope.payload as unknown as StoredExecutionTrustChallenge;
    if (
      payload.schemaVersion !== EXECUTION_TRUST_CHALLENGE_SCHEMA ||
      payload.tokenHash !== this.executionTrustTokenHash(token) ||
      !Number.isFinite(Date.parse(payload.issuedAt)) || !Number.isFinite(Date.parse(payload.expiresAt)) ||
      Date.parse(payload.expiresAt) - Date.parse(payload.issuedAt) !== EXECUTION_TRUST_TTL_MS ||
      !SHA256_PATTERN.test(payload.stationRevisionId) || !SHA256_PATTERN.test(payload.manifestSha256) ||
      !SHA256_PATTERN.test(payload.runtimeFingerprintHash) || !SHA256_PATTERN.test(payload.authoritySha256) ||
      typeof envelope.recordMac !== "string" || !SHA256_PATTERN.test(envelope.recordMac)
    ) throw new Error("Driver execution trust confirmation token is unavailable or invalid.");
    const expected = this.hostMac(EXECUTION_TRUST_CHALLENGE_SCHEMA, payload);
    if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(envelope.recordMac, "hex"))) {
      throw new Error("Driver execution trust confirmation token is unavailable or invalid.");
    }
    return payload;
  }

  private executionTrustReceiptPath(stationRevisionId: string, manifestSha256: string): string {
    if (!SHA256_PATTERN.test(stationRevisionId) || !SHA256_PATTERN.test(manifestSha256)) {
      throw new Error("Driver execution authorization identity is invalid.");
    }
    return join(this.executionTrustReceiptsPath, `${stationRevisionId}.${manifestSha256}.json`);
  }

  private tryGetVerifiedDriverExecutionAuthorization(
    stationRevisionId: string,
    bundle: DesktopStationVerifiedRevisionBundle,
  ): DesktopStationDriverExecutionAuthorization | null {
    const path = this.executionTrustReceiptPath(stationRevisionId, bundle.manifestSha256);
    if (!pathEntryExists(path)) return null;
    return this.readVerifiedExecutionAuthorizationEnvelope(stationRevisionId, bundle).authorization;
  }

  private readVerifiedExecutionAuthorizationEnvelope(
    stationRevisionId: string,
    bundle: DesktopStationVerifiedRevisionBundle,
  ): StoredExecutionAuthorizationEnvelope {
    const path = this.executionTrustReceiptPath(stationRevisionId, bundle.manifestSha256);
    recoverPublicationAliases(path);
    let envelope: StoredExecutionAuthorizationEnvelope;
    try {
      envelope = JSON.parse(readPrivateFile(path, 2 * 1024 * 1024, "Driver execution authorization receipt")) as StoredExecutionAuthorizationEnvelope;
    } catch {
      throw new Error("Driver execution authorization receipt is unavailable or invalid.");
    }
    if (!isRecord(envelope) || !isRecord(envelope.authorization) || !isRecord(envelope.receipt)) {
      throw new Error("Driver execution authorization receipt is unavailable or invalid.");
    }
    exactKeys(envelope, ["authorization", "receipt"], "Driver execution authorization receipt envelope");
    const authorization = envelope.authorization as unknown as DesktopStationDriverExecutionAuthorization;
    const receipt = envelope.receipt as unknown as DesktopStationDriverExecutionAuthorizationReceipt;
    const expectedAuthority = this.executionTrustAuthority(bundle);
    if (
      canonicalJson(authorization.authority) !== canonicalJson(expectedAuthority) ||
      authorization.authoritySha256 !== sha256(canonicalJson(expectedAuthority)) ||
      !this.verifyDriverExecutionAuthorizationReceipt(authorization, receipt)
    ) throw new Error("Driver execution authorization receipt is unavailable or invalid.");
    return { authorization: structuredClone(authorization), receipt: structuredClone(receipt) };
  }

  private receiptPath(stationRevisionId: string): string {
    if (!SHA256_PATTERN.test(stationRevisionId)) throw new Error("Station revision ID is invalid.");
    return join(this.receiptsPath, `${stationRevisionId}.json`);
  }

  private ensureCommitReceipt(stationRevisionId: string, committedAt: string, expectedManifestSha256: string): void {
    if (this.readRevisionBundle(stationRevisionId).manifestSha256 !== expectedManifestSha256) {
      throw new Error("Station revision manifest does not match the committing authority record.");
    }
    if (pathEntryExists(this.receiptPath(stationRevisionId))) {
      this.readCommitReceipt(stationRevisionId, expectedManifestSha256);
      return;
    }
    const payload: StoredCommitReceipt["payload"] = {
      schemaVersion: RECEIPT_SCHEMA,
      stationRevisionId,
      manifestSha256: expectedManifestSha256,
      committedAt,
    };
    const receipt: StoredCommitReceipt = { payload, recordMac: this.hostMac(RECEIPT_SCHEMA, payload) };
    try {
      writePrivateNoReplaceAtomic(this.receiptPath(stationRevisionId), `${JSON.stringify(receipt, null, 2)}\n`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      this.readCommitReceipt(stationRevisionId, expectedManifestSha256);
    }
  }

  private readCommitReceipt(stationRevisionId: string, expectedManifestSha256: string): StoredCommitReceipt["payload"] {
    recoverPublicationAliases(this.receiptPath(stationRevisionId));
    let receipt: StoredCommitReceipt;
    try {
      receipt = JSON.parse(readPrivateFile(this.receiptPath(stationRevisionId), 4_096, "Station revision commit receipt")) as StoredCommitReceipt;
    } catch {
      throw new Error("Station revision commit receipt is unavailable or invalid.");
    }
    if (!isRecord(receipt)) throw new Error("Station revision commit receipt is unavailable or invalid.");
    exactKeys(receipt, ["payload", "recordMac"], "Station revision commit receipt");
    if (!isRecord(receipt.payload) || typeof receipt.recordMac !== "string" || !SHA256_PATTERN.test(receipt.recordMac)) {
      throw new Error("Station revision commit receipt is unavailable or invalid.");
    }
    exactKeys(receipt.payload, ["schemaVersion", "stationRevisionId", "manifestSha256", "committedAt"], "Station revision commit receipt payload");
    if (
      receipt.payload.schemaVersion !== RECEIPT_SCHEMA || receipt.payload.stationRevisionId !== stationRevisionId ||
      !SHA256_PATTERN.test(receipt.payload.manifestSha256) || !Number.isFinite(Date.parse(receipt.payload.committedAt)) ||
      receipt.payload.manifestSha256 !== expectedManifestSha256
    ) throw new Error("Station revision commit receipt is unavailable or invalid.");
    const expected = this.hostMac(RECEIPT_SCHEMA, receipt.payload);
    if (!timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(receipt.recordMac, "hex"))) {
      throw new Error("Station revision commit receipt is unavailable or invalid.");
    }
    return receipt.payload;
  }

  private tokenHash(token: string): string {
    this.decodeToken(token);
    return sha256(`${TOKEN_SCHEMA}\0${token}`);
  }

  private decodeToken(token: string): Buffer {
    if (typeof token !== "string" || !new RegExp(`^${TOKEN_PREFIX}[A-Za-z0-9_-]{43}$`).test(token)) {
      throw new Error("Station validation token is unavailable or invalid for this draft.");
    }
    const encoded = token.slice(TOKEN_PREFIX.length);
    const raw = Buffer.from(encoded, "base64url");
    if (raw.length !== 32 || raw.toString("base64url") !== encoded) {
      throw new Error("Station validation token is unavailable or invalid for this draft.");
    }
    return raw;
  }

  private tokenPath(token: string): string {
    return join(this.tokensPath, `${this.tokenHash(token)}.json`);
  }

  private tokenMac(payload: StoredPreviewTokenPayload): string {
    return this.hostMac(TOKEN_SCHEMA, payload);
  }

  private writeTokenRecord(token: string, payload: StoredPreviewTokenPayload, replace: boolean): void {
    const tokenHash = this.tokenHash(token);
    if (payload.tokenHash !== tokenHash) throw new Error("Station validation token record identity is invalid.");
    const envelope: StoredTokenEnvelope = { payload, recordMac: this.tokenMac(payload) };
    const text = `${JSON.stringify(envelope, null, 2)}\n`;
    if (Buffer.byteLength(text) > TOKEN_RECORD_MAX_BYTES) throw new Error("Station validation token record exceeds the persistence budget.");
    const path = this.tokenPath(token);
    if (!replace) {
      if (pathEntryExists(path)) throw new Error("Station validation token collision detected.");
      try {
        writePrivateNoReplaceAtomic(path, text);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Station validation token collision detected.");
        throw error;
      }
      return;
    }
    readPrivateFile(path, TOKEN_RECORD_MAX_BYTES, "Station validation token");
    writePrivateAtomic(path, text);
  }

  private readTokenRecord(token: string): StoredPreviewTokenPayload {
    const text = readPrivateFile(this.tokenPath(token), TOKEN_RECORD_MAX_BYTES, "Station validation token");
    let envelope: StoredTokenEnvelope;
    try {
      envelope = JSON.parse(text) as StoredTokenEnvelope;
    } catch {
      throw new Error("Station validation token is unavailable or invalid for this draft.");
    }
    if (!isRecord(envelope)) throw new Error("Station validation token is unavailable or invalid for this draft.");
    exactKeys(envelope, ["payload", "recordMac"], "Station validation token envelope");
    if (!isRecord(envelope.payload) || typeof envelope.recordMac !== "string" || !SHA256_PATTERN.test(envelope.recordMac)) {
      throw new Error("Station validation token is unavailable or invalid for this draft.");
    }
    const expectedMac = this.tokenMac(envelope.payload);
    if (!timingSafeEqual(Buffer.from(expectedMac, "hex"), Buffer.from(envelope.recordMac, "hex"))) {
      throw new Error("Station validation token is unavailable or invalid for this draft.");
    }
    const payload = envelope.payload;
    exactKeys(payload, [
      "schemaVersion", "tokenHash", "state", "issuedAt", "expiresAt", "draftId", "expectedRevision", "previewIdentity",
      "previewDraftSnapshotSha256", "previewAssessment", "proposedStationRevisionId", "commitStartedAt", "committingManifestSha256",
      "committedStationRevisionId",
    ], "Station validation token record");
    if (!isRecord(payload.previewAssessment)) throw new Error("Station validation token is unavailable or invalid for this draft.");
    exactKeys(payload.previewAssessment, ["controlReadiness", "qcodesValidatedHash"], "Station validation token assessment");
    const issuedAt = Date.parse(payload.issuedAt);
    const expiresAt = Date.parse(payload.expiresAt);
    const commitStartedAt = payload.commitStartedAt === undefined ? undefined : Date.parse(payload.commitStartedAt);
    if (
      payload.schemaVersion !== TOKEN_SCHEMA || payload.tokenHash !== this.tokenHash(token) ||
      !["active", "committing", "committed"].includes(payload.state) || !UUID_PATTERN.test(payload.draftId) ||
      !Number.isInteger(payload.expectedRevision) || payload.expectedRevision < 1 ||
      !Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt - issuedAt !== TOKEN_TTL_MS ||
      issuedAt > this.now().valueOf() ||
      !SHA256_PATTERN.test(payload.previewDraftSnapshotSha256) ||
      !SHA256_PATTERN.test(payload.proposedStationRevisionId) ||
      sha256(canonicalJson(payload.previewIdentity)) !== payload.proposedStationRevisionId ||
      !["missing-safety", "invalid", "provider-unavailable", "driver-unverified"].includes(payload.previewAssessment.controlReadiness) ||
      !SHA256_PATTERN.test(payload.previewAssessment.qcodesValidatedHash) ||
      (payload.state === "active" && (
        payload.commitStartedAt !== undefined || payload.committingManifestSha256 !== undefined || payload.committedStationRevisionId !== undefined
      )) ||
      (payload.state !== "active" && (
        typeof payload.commitStartedAt !== "string" || !Number.isFinite(commitStartedAt) || commitStartedAt! < issuedAt || commitStartedAt! >= expiresAt ||
        typeof payload.committingManifestSha256 !== "string" || !SHA256_PATTERN.test(payload.committingManifestSha256)
      )) ||
      (payload.state !== "committed" && payload.committedStationRevisionId !== undefined) ||
      (payload.state === "committed" && payload.committedStationRevisionId !== payload.proposedStationRevisionId)
    ) throw new Error("Station validation token is unavailable or invalid for this draft.");
    return payload;
  }

  private async acquireTokenLock(token: string): Promise<() => void> {
    const tokenHash = this.tokenHash(token);
    const path = join(this.tokenLocksPath, `${tokenHash}.lock`);
    for (let attempt = 0; attempt < TOKEN_LOCK_ATTEMPTS; attempt += 1) {
      const ownerToken = randomUUID();
      try {
        writePrivateNoReplaceAtomic(path, `${JSON.stringify({ pid: process.pid, ownerToken, acquiredAt: this.now().toISOString() })}\n`);
        return () => {
          recoverPublicationAliases(path);
          const owner = JSON.parse(readPrivateFile(path, 4_096, "Station validation token lock")) as { ownerToken?: unknown };
          if (owner.ownerToken !== ownerToken) throw new Error("Station validation token lock changed unexpectedly.");
          unlinkSync(path);
          fsyncDirectory(this.tokenLocksPath);
        };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        recoverPublicationAliases(path);
        if (this.reclaimDeadTokenLock(path)) continue;
        await new Promise<void>((resolve) => setTimeout(resolve, TOKEN_LOCK_WAIT_MS));
      }
    }
    throw new Error("Station validation token is being committed or requires lock recovery.");
  }

  private reclaimDeadTokenLock(path: string): boolean {
    let first: string;
    try {
      first = readPrivateFile(path, 4_096, "Station validation token lock");
    } catch (error) {
      if (!pathEntryExists(path)) return true;
      throw error;
    }
    let owner: Record<string, unknown>;
    try {
      owner = JSON.parse(first) as Record<string, unknown>;
    } catch {
      throw new Error("Station validation token lock is unsafe or corrupt.");
    }
    if (!isRecord(owner)) throw new Error("Station validation token lock is unsafe or corrupt.");
    exactKeys(owner, ["pid", "ownerToken", "acquiredAt"], "Station validation token lock");
    if (
      !Number.isInteger(owner.pid) || Number(owner.pid) < 1 ||
      typeof owner.ownerToken !== "string" || !UUID_PATTERN.test(owner.ownerToken) ||
      typeof owner.acquiredAt !== "string" || !Number.isFinite(Date.parse(owner.acquiredAt))
    ) throw new Error("Station validation token lock is unsafe or corrupt.");
    try {
      process.kill(Number(owner.pid), 0);
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM") return false;
      if (code !== "ESRCH") throw error;
    }
    let second: string;
    try {
      second = readPrivateFile(path, 4_096, "Station validation token lock");
    } catch (error) {
      if (!pathEntryExists(path)) return true;
      throw error;
    }
    if (second !== first) return false;
    try {
      unlinkSync(path);
      fsyncDirectory(this.tokenLocksPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      throw error;
    }
  }
}
