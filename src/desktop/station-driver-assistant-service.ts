import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type {
  DesktopStationAssistantDraft,
  DesktopStationAssistantAuditEntry,
  DesktopStationDriverEvidence,
  DesktopStationDriverReview,
  DesktopStationDriverRevision,
  DesktopStationDriverRevisionWithSource,
  DesktopStationDriverSourceOrigin,
  DesktopStationDriverStaticScan,
  DesktopStationDriverStaticScanV1,
  DesktopStationDriverStaticScanV2,
} from "./contract.js";

const execFileAsync = promisify(execFile);
const MAX_DRIVER_SOURCE_BYTES = 512 * 1024;
const MAX_DRIVER_MANIFEST_BYTES = 256 * 1024;
const MAX_AUDIT_BYTES = 16 * 1024 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const DRIVER_REVIEW_POLICY_REVISION = "qdevbot.driver-review/1" as const;
export const LEGACY_DRIVER_STATIC_SCAN_POLICY_REVISION = "qdevbot.driver-static-scan/1" as const;
export const DRIVER_STATIC_SCAN_POLICY_REVISION = "qdevbot.driver-static-scan/2" as const;

interface StaticScanResult {
  error?: string;
  classNames: string[];
  imports: string[];
  constructorState: "declared" | "inherited-unknown";
  keywordConstructorArguments: string[];
  requiredKeywordConstructorArguments: string[];
  positionalOnlyConstructorArguments: string[];
  requiredPositionalOnlyArguments: string[];
  variadicPositional: boolean;
  variadicKeyword: boolean;
  parameterHints: string[];
  publicMethods: string[];
}

const STATIC_SCAN_RESULT_FIELDS = [
  "error",
  "classNames",
  "imports",
  "constructorState",
  "keywordConstructorArguments",
  "requiredKeywordConstructorArguments",
  "positionalOnlyConstructorArguments",
  "requiredPositionalOnlyArguments",
  "variadicPositional",
  "variadicKeyword",
  "parameterHints",
  "publicMethods",
] as const;

interface DraftTransaction {
  version: 1;
  draftId: string;
  previousRevision: number | null;
  nextRevision: number;
  nextDraftDigest: string;
  auditEntry: DesktopStationAssistantAuditEntry;
}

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
  return JSON.stringify(value);
}

function exactKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) throw new Error(`${label} contains unknown fields: ${unexpected.join(", ")}.`);
}

function parseStaticScanResult(stdout: string): StaticScanResult {
  let value: unknown;
  try {
    value = JSON.parse(stdout.trim());
  } catch {
    throw new Error("Driver source scan returned an invalid result.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Driver source scan returned an invalid result.");
  }
  const record = value as Record<string, unknown>;
  exactKeys(record, STATIC_SCAN_RESULT_FIELDS, "Driver source scan result");
  const listFields = [
    "classNames",
    "imports",
    "keywordConstructorArguments",
    "requiredKeywordConstructorArguments",
    "positionalOnlyConstructorArguments",
    "requiredPositionalOnlyArguments",
    "parameterHints",
    "publicMethods",
  ] as const;
  for (const field of listFields) {
    const entries = record[field];
    if (!Array.isArray(entries) || entries.length > 8_192 || entries.some((entry) => typeof entry !== "string" || entry.length > 4_096)) {
      throw new Error("Driver source scan returned an invalid result.");
    }
  }
  if (typeof record.variadicPositional !== "boolean" || typeof record.variadicKeyword !== "boolean") {
    throw new Error("Driver source scan returned an invalid result.");
  }
  if (record.constructorState !== "declared" && record.constructorState !== "inherited-unknown") {
    throw new Error("Driver source scan returned an invalid result.");
  }
  if (record.error !== undefined && (typeof record.error !== "string" || record.error.length < 1 || record.error.length > 1_024)) {
    throw new Error("Driver source scan returned an invalid result.");
  }
  const result = record as unknown as StaticScanResult;
  if (
    result.requiredKeywordConstructorArguments.some((argument) => !result.keywordConstructorArguments.includes(argument)) ||
    result.requiredPositionalOnlyArguments.some((argument) => !result.positionalOnlyConstructorArguments.includes(argument))
  ) {
    throw new Error("Driver source scan returned inconsistent constructor evidence.");
  }
  if (result.constructorState === "inherited-unknown" && (
    result.keywordConstructorArguments.length > 0 || result.requiredKeywordConstructorArguments.length > 0 ||
    result.positionalOnlyConstructorArguments.length > 0 || result.requiredPositionalOnlyArguments.length > 0 ||
    result.variadicPositional || result.variadicKeyword
  )) throw new Error("Driver source scan returned inconsistent inherited-constructor evidence.");
  return result;
}

function boundedText(value: unknown, label: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new Error(`${label} must contain 1 to ${max} printable characters.`);
  }
  return value.trim();
}

function optionalText(value: unknown, label: string, max = 500): string | undefined {
  return value === undefined ? undefined : boundedText(value, label, max);
}

function rejectsCredentialMaterial(value: string): boolean {
  return /bearer\s+\S|(?:token|api[_-]?key|password|secret)\s*[:=]\s*\S|:\/\/[^/@\s]+:[^/@\s]+@/i.test(value);
}

function sourceContainsCredentialLiteral(value: string): boolean {
  return /bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:token|api[_-]?key|password|secret)\s*[:=]\s*["'`][^"'`\r\n]+["'`]|:\/\/[^/@\s]+:[^/@\s]+@/i.test(value);
}

function credentialSafeText(value: unknown, label: string, max = 500): string {
  const normalized = boundedText(value, label, max);
  if (rejectsCredentialMaterial(normalized)) throw new Error(`${label} must not contain credentials.`);
  return normalized;
}

function optionalCredentialSafeText(value: unknown, label: string, max = 500): string | undefined {
  return value === undefined ? undefined : credentialSafeText(value, label, max);
}

function safeReference(value: unknown, label: string): string | undefined {
  const reference = optionalText(value, label, 1_000);
  if (!reference) return undefined;
  if (rejectsCredentialMaterial(reference)) {
    throw new Error(`${label} must not contain credentials.`);
  }
  return reference;
}

function normalizeEvidence(value: DesktopStationDriverEvidence): DesktopStationDriverEvidence {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Driver device evidence is required.");
  exactKeys(value as unknown as Record<string, unknown>, [
    "manufacturer", "model", "firmware", "transport", "protocol", "manualReference", "resource", "sdk",
  ], "Driver device evidence");
  if (!(["visa", "serial", "usb", "tcp", "labview-wrapper", "other"] as unknown[]).includes(value.transport)) {
    throw new Error("Driver transport is invalid.");
  }
  let sdk: DesktopStationDriverEvidence["sdk"];
  if (value.sdk !== undefined) {
    if (!value.sdk || typeof value.sdk !== "object" || Array.isArray(value.sdk)) throw new Error("Driver SDK evidence is invalid.");
    exactKeys(value.sdk as unknown as Record<string, unknown>, ["distribution", "module", "version", "documentReferences"], "Driver SDK evidence");
    if (!Array.isArray(value.sdk.documentReferences) || value.sdk.documentReferences.length > 20) {
      throw new Error("Driver SDK document references must contain at most 20 items.");
    }
    const version = optionalCredentialSafeText(value.sdk.version, "Driver SDK version");
    sdk = {
      distribution: credentialSafeText(value.sdk.distribution, "Driver SDK distribution"),
      module: credentialSafeText(value.sdk.module, "Driver SDK module"),
      ...(version ? { version } : {}),
      documentReferences: value.sdk.documentReferences.map((reference, index) => {
        const normalized = safeReference(reference, `Driver SDK document reference ${index + 1}`);
        if (!normalized) throw new Error(`Driver SDK document reference ${index + 1} is required.`);
        return normalized;
      }),
    };
  }
  let resource: DesktopStationDriverEvidence["resource"];
  if (value.resource !== undefined) {
    if (!value.resource || typeof value.resource !== "object" || Array.isArray(value.resource)) {
      throw new Error("Driver resource evidence is invalid.");
    }
    exactKeys(value.resource as unknown as Record<string, unknown>, [
      "kind", "resourceId", "address", "discoveryId", "identityOperationId", "sanitizedIdentity",
    ], "Driver resource evidence");
    if (!(["visa", "serial", "usb", "tcp"] as unknown[]).includes(value.resource.kind)) {
      throw new Error("Driver resource kind is invalid.");
    }
    const discoveryId = optionalCredentialSafeText(value.resource.discoveryId, "Resource discovery ID");
    const identityOperationId = optionalCredentialSafeText(value.resource.identityOperationId, "Identity operation ID");
    const sanitizedIdentity = optionalCredentialSafeText(value.resource.sanitizedIdentity, "Sanitized device identity", 1_024);
    resource = {
      kind: value.resource.kind,
      resourceId: credentialSafeText(value.resource.resourceId, "Resource ID"),
      address: credentialSafeText(value.resource.address, "Resource address", 1_000),
      ...(discoveryId ? { discoveryId } : {}),
      ...(identityOperationId ? { identityOperationId } : {}),
      ...(sanitizedIdentity ? { sanitizedIdentity } : {}),
    };
    if (["visa", "serial", "usb", "tcp"].includes(value.transport) && value.transport !== resource.kind) {
      throw new Error("Driver transport and bound resource kind do not match.");
    }
  }
  const firmware = optionalCredentialSafeText(value.firmware, "Device firmware");
  const protocol = optionalCredentialSafeText(value.protocol, "Device protocol");
  const manualReference = safeReference(value.manualReference, "Device manual reference");
  return {
    manufacturer: credentialSafeText(value.manufacturer, "Device manufacturer"),
    model: credentialSafeText(value.model, "Device model"),
    transport: value.transport,
    ...(firmware ? { firmware } : {}),
    ...(protocol ? { protocol } : {}),
    ...(manualReference ? { manualReference } : {}),
    ...(resource ? { resource } : {}),
    ...(sdk ? { sdk } : {}),
  };
}

function normalizeDependencies(values: string[]): string[] {
  if (!Array.isArray(values) || values.length > 64) throw new Error("Driver dependencies must contain at most 64 items.");
  const normalized = values.map((value, index) => {
    const dependency = boundedText(value, `Driver dependency ${index + 1}`);
    if (!/^[A-Za-z0-9_.\-[\],<>=!~ ]+$/.test(dependency)) {
      throw new Error(`Driver dependency ${index + 1} must be a package requirement without a URL or credential.`);
    }
    return dependency;
  });
  return [...new Set(normalized)].sort();
}

function writeAtomic(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const parent = lstatSync(dirname(path));
  if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error("Station Assistant storage parent is unsafe.");
  const temporary = `${path}.${randomUUID()}.tmp`;
  let descriptor: number | null = null;
  try {
    descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    writeFileSync(descriptor, contents, "utf8");
    fsyncSync(descriptor);
    chmodSync(temporary, 0o600);
    closeSync(descriptor);
    descriptor = null;
    renameSync(temporary, path);
    fsyncDirectory(dirname(path));
  } catch (error) {
    if (existsSync(temporary)) rmSync(temporary, { force: true });
    throw error;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function fsyncDirectory(path: string): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY);
    fsyncSync(descriptor);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function ensureSafeDirectory(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: false, mode: 0o700 });
  const status = lstatSync(path);
  if (!status.isDirectory() || status.isSymbolicLink()) throw new Error(`Station Assistant storage directory is unsafe: ${path}`);
  chmodSync(path, 0o700);
}

function parseDraft(path: string, expectedDraftId: string): DesktopStationAssistantDraft {
  const value = JSON.parse(readFileSync(path, "utf8")) as Partial<DesktopStationAssistantDraft>;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Station Assistant draft is corrupt.");
  exactKeys(value as Record<string, unknown>, [
    "draftId", "revision", "name", "driverRevisionId", "driverReview", "createdAt", "updatedAt",
  ], "Station Assistant draft");
  if (
    value.draftId !== expectedDraftId ||
    !Number.isInteger(value.revision) || Number(value.revision) < 1 ||
    typeof value.name !== "string" || !value.name ||
    typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt)) ||
    typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt))
  ) throw new Error("Station Assistant draft is corrupt.");
  if (value.driverRevisionId !== undefined && !/^[a-f0-9]{64}$/.test(value.driverRevisionId)) {
    throw new Error("Station Assistant draft driver reference is corrupt.");
  }
  if (value.driverReview !== undefined) {
    const review = value.driverReview;
    if (review && typeof review === "object" && !Array.isArray(review)) {
      exactKeys(review as unknown as Record<string, unknown>, [
        "reviewId", "driverRevisionId", "sourceSha256", "reviewedDigest", "policyRevision", "confirmed", "reviewer", "confirmedAt",
      ], "Station driver review");
    }
    if (
      !review || typeof review !== "object" ||
      !UUID_PATTERN.test(review.reviewId) ||
      review.driverRevisionId !== value.driverRevisionId ||
      !/^[a-f0-9]{64}$/.test(review.sourceSha256) ||
      !/^[a-f0-9]{64}$/.test(review.reviewedDigest) ||
      review.policyRevision !== DRIVER_REVIEW_POLICY_REVISION || review.confirmed !== true || review.reviewer !== "local-user" ||
      !Number.isFinite(Date.parse(review.confirmedAt))
    ) throw new Error("Station Assistant draft review reference is corrupt.");
  }
  return value as DesktopStationAssistantDraft;
}

export class DesktopStationDriverAssistantService {
  private readonly draftsPath: string;
  private readonly objectsPath: string;
  private readonly reviewsPath: string;
  private readonly auditPath: string;
  private readonly locksPath: string;
  private readonly transactionsPath: string;

  constructor(
    readonly storagePath: string,
    private readonly pythonPath: () => string,
  ) {
    this.draftsPath = join(storagePath, ".drafts");
    this.objectsPath = join(storagePath, ".objects", "drivers");
    this.reviewsPath = join(storagePath, ".objects", "reviews");
    this.auditPath = join(storagePath, ".audit");
    this.locksPath = join(storagePath, ".locks");
    this.transactionsPath = join(storagePath, ".transactions");
    const parent = dirname(storagePath);
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
    ensureSafeDirectory(storagePath);
    ensureSafeDirectory(this.draftsPath);
    ensureSafeDirectory(join(storagePath, ".objects"));
    ensureSafeDirectory(this.objectsPath);
    ensureSafeDirectory(this.reviewsPath);
    ensureSafeDirectory(this.auditPath);
    ensureSafeDirectory(this.locksPath);
    ensureSafeDirectory(this.transactionsPath);
  }

  saveDraft(input: { draftId?: string; expectedRevision?: number; name: string }): DesktopStationAssistantDraft {
    const name = boundedText(input.name, "Station draft name");
    if (!input.draftId) {
      if (input.expectedRevision !== undefined) throw new Error("A new Station draft cannot declare an existing revision.");
      const now = new Date().toISOString();
      const draft: DesktopStationAssistantDraft = {
        draftId: randomUUID(), revision: 1, name, createdAt: now, updatedAt: now,
      };
      this.commitDraft(null, draft, "draft.created", { draftRevision: draft.revision });
      return structuredClone(draft);
    }
    const release = this.acquireDraftLock(input.draftId);
    try {
      const current = this.requireDraft(input.draftId);
      if (input.expectedRevision !== current.revision) throw new Error("Station draft changed; reload it before saving.");
      const updated = { ...current, name, revision: current.revision + 1, updatedAt: new Date().toISOString() };
      this.commitDraft(current, updated, "draft.saved", { draftRevision: updated.revision });
      return structuredClone(updated);
    } finally {
      release();
    }
  }

  getDraft(draftId: string): DesktopStationAssistantDraft {
    const release = this.acquireDraftLock(draftId);
    try {
      return structuredClone(this.requireDraft(draftId));
    } finally {
      release();
    }
  }

  getDriver(draftId: string): DesktopStationDriverRevisionWithSource | null {
    const release = this.acquireDraftLock(draftId);
    try {
      const draft = this.requireDraft(draftId);
      return draft.driverRevisionId ? structuredClone(this.readDriver(draft.driverRevisionId)) : null;
    } finally {
      release();
    }
  }

  getDraftWithDriver(draftId: string): {
    draft: DesktopStationAssistantDraft;
    driver: DesktopStationDriverRevisionWithSource | null;
  } {
    const release = this.acquireDraftLock(draftId);
    try {
      const draft = this.requireDraft(draftId);
      const driver = draft.driverRevisionId ? this.readDriver(draft.driverRevisionId) : null;
      return { draft: structuredClone(draft), driver: driver ? structuredClone(driver) : null };
    } finally {
      release();
    }
  }

  listAudit(draftId: string): DesktopStationAssistantAuditEntry[] {
    const release = this.acquireDraftLock(draftId);
    try {
      this.requireDraft(draftId);
      return this.readAudit(draftId);
    } finally {
      release();
    }
  }

  async stageDriver(input: {
    draftId: string;
    expectedRevision: number;
    sourceOrigin: DesktopStationDriverSourceOrigin;
    sourceFileName: string;
    source: string;
    moduleName: string;
    className: string;
    dependencies: string[];
    evidence: DesktopStationDriverEvidence;
  }): Promise<{ draft: DesktopStationAssistantDraft; driver: DesktopStationDriverRevisionWithSource }> {
    const release = this.acquireDraftLock(input.draftId);
    try {
      const initialDraft = this.requireDraft(input.draftId);
      if (input.expectedRevision !== initialDraft.revision) throw new Error("Station draft changed; reload it before staging a driver.");
      if (!(["imported", "generated", "labview-wrapper"] as unknown[]).includes(input.sourceOrigin)) {
        throw new Error("Driver source origin is invalid.");
      }
      if (input.sourceOrigin === "labview-wrapper" && input.evidence.transport !== "labview-wrapper") {
        throw new Error("A LabVIEW wrapper driver requires labview-wrapper transport evidence.");
      }
      const moduleName = boundedText(input.moduleName, "Driver module name");
      const className = boundedText(input.className, "Driver class name");
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(moduleName) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(className)) {
        throw new Error("Driver module and class must be Python identifiers.");
      }
      const sourceFileName = boundedText(input.sourceFileName, "Driver source filename");
      if (sourceFileName !== `${moduleName}.py`) throw new Error("Single-file driver source filename must match its module name.");
      if (typeof input.source !== "string" || input.source.includes("\0") || Buffer.byteLength(input.source) < 1 || Buffer.byteLength(input.source) > MAX_DRIVER_SOURCE_BYTES) {
        throw new Error("Driver source must be UTF-8 text from 1 byte to 512 KiB.");
      }
      if (sourceContainsCredentialLiteral(input.source)) {
        throw new Error("Driver review source must not contain credential literals; use an external credential reference at runtime.");
      }
      const evidence = normalizeEvidence(input.evidence);
      const dependencies = normalizeDependencies(input.dependencies);
      const staticScan = await this.scanSource(input.source, sourceFileName, className);
      if (!staticScan.entryPointFound) throw new Error(`Driver source does not define exactly one reviewed class ${className}.`);
      const sourceSha256 = sha256(input.source);
      const staticScanSha256 = sha256(canonicalJson(staticScan));
      const identity = {
        sourceOrigin: input.sourceOrigin,
        sourceFileName,
        sourceSha256,
        moduleName,
        className,
        dependencies,
        evidence,
        staticScanPolicyRevision: DRIVER_STATIC_SCAN_POLICY_REVISION,
        staticScanSha256,
      };
      const driverRevisionId = sha256(canonicalJson(identity));
      const reviewedDigest = sha256(canonicalJson({
        driverRevisionId,
        sourceSha256,
        dependencies,
        evidence,
        staticScan,
        reviewPolicyRevision: DRIVER_REVIEW_POLICY_REVISION,
      }));
      const createdAt = new Date().toISOString();
      const driver: DesktopStationDriverRevisionWithSource = {
        driverRevisionId,
        ...identity,
        sourceSize: Buffer.byteLength(input.source),
        staticScan,
        staticScanSha256,
        reviewedDigest,
        reviewPolicyRevision: DRIVER_REVIEW_POLICY_REVISION,
        createdAt,
        source: input.source,
        requiresRestageForCapabilities: false,
      };
      const persistedDriver = this.persistDriver(driver);

      const current = this.requireDraft(input.draftId);
      if (current.revision !== input.expectedRevision) throw new Error("Station draft changed while the driver was scanned; reload it.");
      if (current.driverRevisionId === driverRevisionId) {
        this.appendAudit(current.draftId, "driver.stage.reused", {
          draftRevision: current.revision,
          driverRevisionId,
          sourceSha256,
          userDriverCodeExecuted: false,
        });
        return { draft: structuredClone(current), driver: structuredClone(persistedDriver) };
      }
      const updated: DesktopStationAssistantDraft = {
        ...current,
        driverRevisionId,
        driverReview: undefined,
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      this.commitDraft(current, updated, "driver.staged", {
        draftRevision: updated.revision,
        driverRevisionId,
        sourceSha256,
        userDriverCodeExecuted: false,
      });
      return { draft: structuredClone(updated), driver: structuredClone(persistedDriver) };
    } finally {
      release();
    }
  }

  confirmDriverReview(input: {
    draftId: string;
    expectedRevision: number;
    driverRevisionId: string;
    sourceSha256: string;
    reviewedDigest: string;
    policyRevision: typeof DRIVER_REVIEW_POLICY_REVISION;
    confirmed: boolean;
  }): DesktopStationAssistantDraft {
    if (input.confirmed !== true) throw new Error("Explicit source review confirmation is required.");
    const release = this.acquireDraftLock(input.draftId);
    try {
      const draft = this.requireDraft(input.draftId);
      if (draft.revision !== input.expectedRevision) throw new Error("Station draft changed; reload it before confirming review.");
      if (draft.driverRevisionId !== input.driverRevisionId) throw new Error("The reviewed driver is no longer attached to this Station draft.");
      const driver = this.readDriver(input.driverRevisionId);
      if (driver.requiresRestageForCapabilities) {
        throw new Error("This legacy driver must be explicitly re-staged under the current static-scan policy before review.");
      }
      if (driver.sourceSha256 !== input.sourceSha256) throw new Error("Driver source changed after review; review the current hash again.");
      if (driver.reviewedDigest !== input.reviewedDigest || input.policyRevision !== DRIVER_REVIEW_POLICY_REVISION) {
        throw new Error("Driver review digest or review policy changed; review the current evidence and source again.");
      }
      const review: DesktopStationDriverReview = {
        reviewId: randomUUID(),
        driverRevisionId: driver.driverRevisionId,
        sourceSha256: driver.sourceSha256,
        reviewedDigest: driver.reviewedDigest,
        policyRevision: DRIVER_REVIEW_POLICY_REVISION,
        confirmed: true,
        reviewer: "local-user",
        confirmedAt: new Date().toISOString(),
      };
      writeAtomic(this.reviewPath(review.reviewId), `${JSON.stringify(review, null, 2)}\n`);
      const updated = {
        ...draft,
        driverReview: review,
        revision: draft.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      this.commitDraft(draft, updated, "driver.review.confirmed", {
        draftRevision: updated.revision,
        driverRevisionId: review.driverRevisionId,
        sourceSha256: review.sourceSha256,
        reviewedDigest: review.reviewedDigest,
        reviewId: review.reviewId,
      });
      return structuredClone(updated);
    } finally {
      release();
    }
  }

  private draftPath(draftId: string): string {
    if (!UUID_PATTERN.test(draftId)) {
      throw new Error("Station draft ID is invalid.");
    }
    return join(this.draftsPath, draftId, "draft.json");
  }

  private requireDraft(draftId: string): DesktopStationAssistantDraft {
    const path = this.draftPath(draftId);
    this.recoverDraftTransaction(draftId);
    if (!existsSync(path)) throw new Error(`Unknown Station Assistant draft: ${draftId}`);
    const status = lstatSync(path);
    if (!status.isFile() || status.isSymbolicLink() || status.size > 128 * 1024) {
      throw new Error("Station Assistant draft storage is unsafe.");
    }
    const draft = parseDraft(path, draftId);
    const driver = draft.driverRevisionId ? this.readDriver(draft.driverRevisionId) : undefined;
    if (draft.driverReview) {
      const storedReview = this.readReview(draft.driverReview.reviewId);
      if (canonicalJson(storedReview) !== canonicalJson(draft.driverReview)) {
        throw new Error("Station driver review reference does not match its immutable review object.");
      }
      if (
        !driver || storedReview.driverRevisionId !== driver.driverRevisionId ||
        storedReview.sourceSha256 !== driver.sourceSha256 || storedReview.reviewedDigest !== driver.reviewedDigest ||
        storedReview.policyRevision !== driver.reviewPolicyRevision
      ) throw new Error("Station driver review no longer matches the staged driver.");
    }
    return draft;
  }

  private reviewPath(reviewId: string): string {
    if (!UUID_PATTERN.test(reviewId)) throw new Error("Station driver review ID is invalid.");
    return join(this.reviewsPath, `${reviewId}.json`);
  }

  private readReview(reviewId: string): DesktopStationDriverReview {
    const path = this.reviewPath(reviewId);
    if (!existsSync(path)) throw new Error(`Unknown immutable Station driver review: ${reviewId}`);
    const status = lstatSync(path);
    if (!status.isFile() || status.isSymbolicLink() || status.size > 64 * 1024) {
      throw new Error("Station driver review object is unsafe or corrupt.");
    }
    const review = JSON.parse(readFileSync(path, "utf8")) as DesktopStationDriverReview;
    if (!review || typeof review !== "object" || Array.isArray(review)) throw new Error("Station driver review object is corrupt.");
    exactKeys(review as unknown as Record<string, unknown>, [
      "reviewId", "driverRevisionId", "sourceSha256", "reviewedDigest", "policyRevision", "confirmed", "reviewer", "confirmedAt",
    ], "Station driver review object");
    if (
      review.reviewId !== reviewId || !/^[a-f0-9]{64}$/.test(review.driverRevisionId) ||
      !/^[a-f0-9]{64}$/.test(review.sourceSha256) || !/^[a-f0-9]{64}$/.test(review.reviewedDigest) ||
      review.policyRevision !== DRIVER_REVIEW_POLICY_REVISION || review.confirmed !== true || review.reviewer !== "local-user" ||
      typeof review.confirmedAt !== "string" || !Number.isFinite(Date.parse(review.confirmedAt))
    ) throw new Error("Station driver review object is corrupt.");
    return review;
  }

  private acquireDraftLock(draftId: string): () => void {
    if (!UUID_PATTERN.test(draftId)) throw new Error("Station draft ID is invalid.");
    const lockPath = join(this.locksPath, `${draftId}.lock`);
    const token = randomUUID();
    const contents = `${JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() })}\n`;
    let descriptor: number | null = null;
    try {
      descriptor = openSync(
        lockPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      writeFileSync(descriptor, contents, "utf8");
      fsyncSync(descriptor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error("Station Assistant draft is being modified or requires lock recovery.");
      }
      if (existsSync(lockPath)) {
        const status = lstatSync(lockPath);
        if (status.isFile() && !status.isSymbolicLink()) unlinkSync(lockPath);
      }
      throw error;
    } finally {
      if (descriptor !== null) closeSync(descriptor);
    }
    fsyncDirectory(this.locksPath);
    return () => {
      if (!existsSync(lockPath)) return;
      const status = lstatSync(lockPath);
      if (!status.isFile() || status.isSymbolicLink()) throw new Error("Station Assistant draft lock changed unexpectedly.");
      let owner: { token?: unknown };
      try {
        owner = JSON.parse(readFileSync(lockPath, "utf8")) as { token?: unknown };
      } catch {
        throw new Error("Station Assistant draft lock changed unexpectedly.");
      }
      if (owner.token !== token) throw new Error("Station Assistant draft lock ownership changed unexpectedly.");
      unlinkSync(lockPath);
      fsyncDirectory(this.locksPath);
    };
  }

  private appendAudit(
    draftId: string,
    action: DesktopStationAssistantAuditEntry["action"],
    details: DesktopStationAssistantAuditEntry["details"],
  ): void {
    this.appendAuditEntry(this.createAuditEntry(draftId, action, details));
  }

  private createAuditEntry(
    draftId: string,
    action: DesktopStationAssistantAuditEntry["action"],
    details: DesktopStationAssistantAuditEntry["details"],
  ): DesktopStationAssistantAuditEntry {
    if (!UUID_PATTERN.test(draftId)) throw new Error("Station draft ID is invalid.");
    if (!["draft.created", "draft.saved", "driver.staged", "driver.stage.reused", "driver.review.confirmed"].includes(action)) {
      throw new Error("Station Assistant audit action is invalid.");
    }
    if (Object.values(details).some((value) => (
      !["string", "number", "boolean"].includes(typeof value) || (typeof value === "number" && !Number.isFinite(value))
    ))) {
      throw new Error("Station Assistant audit details must be primitive values.");
    }
    return {
      eventId: randomUUID(),
      draftId,
      action,
      occurredAt: new Date().toISOString(),
      details,
    };
  }

  private readAudit(draftId: string): DesktopStationAssistantAuditEntry[] {
    const path = join(this.auditPath, `${draftId}.jsonl`);
    if (!existsSync(path)) return [];
    const status = lstatSync(path);
    if (!status.isFile() || status.isSymbolicLink() || status.size > MAX_AUDIT_BYTES) {
      throw new Error("Station Assistant audit ledger is unsafe or too large.");
    }
    const contents = readFileSync(path, "utf8");
    if (contents && !contents.endsWith("\n")) throw new Error("Station Assistant audit ledger is corrupt.");
    return contents.split("\n").filter(Boolean).map((line) => this.parseAuditLine(draftId, line));
  }

  private parseAuditLine(draftId: string, line: string): DesktopStationAssistantAuditEntry {
    let entry: DesktopStationAssistantAuditEntry;
    try {
      entry = JSON.parse(line) as DesktopStationAssistantAuditEntry;
    } catch {
      throw new Error("Station Assistant audit ledger is corrupt.");
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Station Assistant audit ledger is corrupt.");
    exactKeys(entry as unknown as Record<string, unknown>, ["eventId", "draftId", "action", "occurredAt", "details"], "Station Assistant audit entry");
    if (
      !UUID_PATTERN.test(entry.eventId) || entry.draftId !== draftId ||
      typeof entry.occurredAt !== "string" || !Number.isFinite(Date.parse(entry.occurredAt)) ||
      !["draft.created", "draft.saved", "driver.staged", "driver.stage.reused", "driver.review.confirmed"].includes(entry.action) ||
      !entry.details || typeof entry.details !== "object" || Array.isArray(entry.details) ||
      Object.values(entry.details).some((value) => (
        !["string", "number", "boolean"].includes(typeof value) || (typeof value === "number" && !Number.isFinite(value))
      ))
    ) throw new Error("Station Assistant audit ledger is corrupt.");
    return entry;
  }

  private repairPartialAuditTail(draftId: string): void {
    const path = join(this.auditPath, `${draftId}.jsonl`);
    if (!existsSync(path)) return;
    const status = lstatSync(path);
    if (!status.isFile() || status.isSymbolicLink() || status.size > MAX_AUDIT_BYTES) {
      throw new Error("Station Assistant audit ledger is unsafe or too large.");
    }
    const contents = readFileSync(path, "utf8");
    if (!contents || contents.endsWith("\n")) return;
    const lastNewline = contents.lastIndexOf("\n");
    const prefix = contents.slice(0, lastNewline + 1);
    for (const line of prefix.split("\n").filter(Boolean)) this.parseAuditLine(draftId, line);
    const fragment = contents.slice(lastNewline + 1);
    let repaired = prefix;
    try {
      this.parseAuditLine(draftId, fragment);
      repaired = `${contents}\n`;
    } catch {
      // Only an unterminated final fragment is truncated. Complete newline-delimited corruption remains fail-closed.
    }
    writeAtomic(path, repaired);
  }

  private appendAuditEntry(entry: DesktopStationAssistantAuditEntry): void {
    const path = join(this.auditPath, `${entry.draftId}.jsonl`);
    if (existsSync(path)) {
      const status = lstatSync(path);
      if (!status.isFile() || status.isSymbolicLink() || status.size > MAX_AUDIT_BYTES) {
        throw new Error("Station Assistant audit ledger is unsafe or too large.");
      }
      this.repairPartialAuditTail(entry.draftId);
      if (this.readAudit(entry.draftId).some((existing) => existing.eventId === entry.eventId)) return;
    }
    const line = `${JSON.stringify(entry)}\n`;
    const currentSize = existsSync(path) ? lstatSync(path).size : 0;
    if (currentSize + Buffer.byteLength(line) > MAX_AUDIT_BYTES) throw new Error("Station Assistant audit ledger is too large.");
    const descriptor = openSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(descriptor, line, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    chmodSync(path, 0o600);
    fsyncDirectory(this.auditPath);
  }

  private commitDraft(
    previous: DesktopStationAssistantDraft | null,
    next: DesktopStationAssistantDraft,
    action: DesktopStationAssistantAuditEntry["action"],
    details: DesktopStationAssistantAuditEntry["details"],
  ): void {
    const transaction: DraftTransaction = {
      version: 1,
      draftId: next.draftId,
      previousRevision: previous?.revision ?? null,
      nextRevision: next.revision,
      nextDraftDigest: sha256(canonicalJson(next)),
      auditEntry: this.createAuditEntry(next.draftId, action, details),
    };
    const transactionPath = join(this.transactionsPath, `${next.draftId}.json`);
    writeAtomic(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`);
    try {
      writeAtomic(this.draftPath(next.draftId), `${JSON.stringify(next, null, 2)}\n`);
    } catch (error) {
      const draftPath = this.draftPath(next.draftId);
      let reachedCommitPoint = false;
      if (existsSync(draftPath)) {
        try {
          const current = parseDraft(draftPath, next.draftId);
          reachedCommitPoint = current.revision === next.revision && sha256(canonicalJson(current)) === transaction.nextDraftDigest;
          if (!reachedCommitPoint && current.revision !== previous?.revision) {
            throw new Error("Station Assistant draft changed unexpectedly at the transaction commit point.");
          }
        } catch (readError) {
          throw new Error(`Station Assistant cannot determine draft commit state: ${(readError as Error).message}`);
        }
      }
      if (!reachedCommitPoint) {
        unlinkSync(transactionPath);
        fsyncDirectory(this.transactionsPath);
        throw error;
      }
      try {
        this.appendAuditEntry(transaction.auditEntry);
      } catch {
        // The journal remains authoritative until a later locked recovery can append the audit entry.
      }
      return;
    }
    try {
      this.appendAuditEntry(transaction.auditEntry);
      unlinkSync(transactionPath);
      fsyncDirectory(this.transactionsPath);
    } catch {
      // The draft rename is the commit point. A durable transaction keeps the audit event pending for recovery.
    }
  }

  private recoverDraftTransaction(draftId: string): void {
    const transactionPath = join(this.transactionsPath, `${draftId}.json`);
    if (!existsSync(transactionPath)) return;
    const status = lstatSync(transactionPath);
    if (!status.isFile() || status.isSymbolicLink() || status.size > 128 * 1024) {
      throw new Error("Station Assistant draft transaction is unsafe or corrupt.");
    }
    const transaction = JSON.parse(readFileSync(transactionPath, "utf8")) as DraftTransaction;
    if (!transaction || typeof transaction !== "object" || Array.isArray(transaction)) {
      throw new Error("Station Assistant draft transaction is corrupt.");
    }
    exactKeys(transaction as unknown as Record<string, unknown>, [
      "version", "draftId", "previousRevision", "nextRevision", "nextDraftDigest", "auditEntry",
    ], "Station Assistant draft transaction");
    if (
      transaction.version !== 1 || transaction.draftId !== draftId ||
      !(transaction.previousRevision === null || (Number.isInteger(transaction.previousRevision) && transaction.previousRevision > 0)) ||
      !Number.isInteger(transaction.nextRevision) || transaction.nextRevision < 1 ||
      transaction.nextRevision !== (transaction.previousRevision ?? 0) + 1 ||
      !/^[a-f0-9]{64}$/.test(transaction.nextDraftDigest)
    ) throw new Error("Station Assistant draft transaction is corrupt.");
    const entry = transaction.auditEntry;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error("Station Assistant draft transaction audit entry is corrupt.");
    }
    exactKeys(entry as unknown as Record<string, unknown>, ["eventId", "draftId", "action", "occurredAt", "details"], "Station Assistant transaction audit entry");
    if (!entry.details || typeof entry.details !== "object" || Array.isArray(entry.details)) {
      throw new Error("Station Assistant draft transaction audit entry is corrupt.");
    }
    const validatedEntry = this.createAuditEntry(draftId, entry.action, entry.details);
    if (
      !entry || entry.draftId !== draftId || !UUID_PATTERN.test(entry.eventId) ||
      typeof entry.occurredAt !== "string" || !Number.isFinite(Date.parse(entry.occurredAt)) ||
      validatedEntry.action !== entry.action
    ) throw new Error("Station Assistant draft transaction audit entry is corrupt.");
    const draftPath = this.draftPath(draftId);
    if (!existsSync(draftPath)) {
      if (transaction.previousRevision !== null) throw new Error("Station Assistant committed draft disappeared during audit recovery.");
      unlinkSync(transactionPath);
      fsyncDirectory(this.transactionsPath);
      return;
    }
    const draftStatus = lstatSync(draftPath);
    if (!draftStatus.isFile() || draftStatus.isSymbolicLink() || draftStatus.size > 128 * 1024) {
      throw new Error("Station Assistant draft storage is unsafe during transaction recovery.");
    }
    const draft = parseDraft(draftPath, draftId);
    if (draft.revision === transaction.previousRevision) {
      unlinkSync(transactionPath);
      fsyncDirectory(this.transactionsPath);
      return;
    }
    if (draft.revision !== transaction.nextRevision || sha256(canonicalJson(draft)) !== transaction.nextDraftDigest) {
      throw new Error("Station Assistant draft transaction does not match durable state.");
    }
    this.appendAuditEntry(entry);
    unlinkSync(transactionPath);
    fsyncDirectory(this.transactionsPath);
  }

  private persistDriver(driver: DesktopStationDriverRevisionWithSource): DesktopStationDriverRevisionWithSource {
    const finalPath = join(this.objectsPath, driver.driverRevisionId);
    if (existsSync(finalPath)) {
      const existing = this.readDriver(driver.driverRevisionId);
      this.assertSameDriverObject(existing, driver);
      return existing;
    }
    const temporaryPath = join(this.objectsPath, `.${driver.driverRevisionId}.${randomUUID()}.tmp`);
    mkdirSync(temporaryPath, { recursive: false, mode: 0o700 });
    try {
      writeAtomic(join(temporaryPath, driver.sourceFileName), driver.source);
      const { source: _source, requiresRestageForCapabilities: _requiresRestage, ...manifest } = driver;
      const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
      if (Buffer.byteLength(manifestText) > MAX_DRIVER_MANIFEST_BYTES) {
        throw new Error("Station driver manifest exceeds the bounded persistence size.");
      }
      writeAtomic(join(temporaryPath, "manifest.json"), manifestText);
      renameSync(temporaryPath, finalPath);
      fsyncDirectory(this.objectsPath);
      return driver;
    } catch (error) {
      rmSync(temporaryPath, { recursive: true, force: true });
      if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        const existing = this.readDriver(driver.driverRevisionId);
        this.assertSameDriverObject(existing, driver);
        return existing;
      }
      throw error;
    }
  }

  private assertSameDriverObject(
    existing: DesktopStationDriverRevisionWithSource,
    candidate: DesktopStationDriverRevisionWithSource,
  ): void {
    const { createdAt: _existingCreatedAt, ...existingContent } = existing;
    const { createdAt: _candidateCreatedAt, ...candidateContent } = candidate;
    if (canonicalJson(existingContent) !== canonicalJson(candidateContent)) {
      throw new Error("Station driver object hash collision or review-material mismatch detected.");
    }
  }

  private readDriver(driverRevisionId: string): DesktopStationDriverRevisionWithSource {
    if (!/^[a-f0-9]{64}$/.test(driverRevisionId)) throw new Error("Station driver revision ID is invalid.");
    const objectPath = join(this.objectsPath, driverRevisionId);
    const manifestPath = join(objectPath, "manifest.json");
    if (!existsSync(manifestPath)) throw new Error(`Unknown Station driver revision: ${driverRevisionId}`);
    const objectStatus = lstatSync(objectPath);
    const manifestStatus = lstatSync(manifestPath);
    if (
      !objectStatus.isDirectory() || objectStatus.isSymbolicLink() || !manifestStatus.isFile() || manifestStatus.isSymbolicLink() ||
      manifestStatus.size > 256 * 1024
    ) {
      throw new Error("Station driver object storage is unsafe.");
    }
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new Error("Station driver manifest is corrupt.");
    const legacyScan = manifest.staticScanPolicyRevision === undefined && manifest.staticScanSha256 === undefined;
    exactKeys(manifest, [
      "driverRevisionId", "sourceOrigin", "sourceFileName", "sourceSha256", "sourceSize", "moduleName", "className",
      "dependencies", "evidence", ...(legacyScan ? [] : ["staticScanPolicyRevision", "staticScanSha256"]),
      "staticScan", "reviewedDigest", "reviewPolicyRevision", "createdAt",
    ], "Station driver manifest");
    if (
      manifest.driverRevisionId !== driverRevisionId ||
      !(["imported", "generated", "labview-wrapper"] as unknown[]).includes(manifest.sourceOrigin) ||
      typeof manifest.sourceFileName !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*\.py$/.test(manifest.sourceFileName) ||
      manifest.sourceFileName !== `${manifest.moduleName}.py` ||
      typeof manifest.moduleName !== "string" || typeof manifest.className !== "string" ||
      !/^[A-Za-z_][A-Za-z0-9_]*$/.test(manifest.moduleName) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(manifest.className) ||
      typeof manifest.sourceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.sourceSha256) ||
      !Number.isInteger(manifest.sourceSize) || Number(manifest.sourceSize) < 1 ||
      (!legacyScan && (
        manifest.staticScanPolicyRevision !== DRIVER_STATIC_SCAN_POLICY_REVISION ||
        typeof manifest.staticScanSha256 !== "string" || !/^[a-f0-9]{64}$/.test(manifest.staticScanSha256)
      )) ||
      typeof manifest.createdAt !== "string" || !Number.isFinite(Date.parse(manifest.createdAt))
    ) {
      throw new Error("Station driver manifest is corrupt.");
    }
    const dependencies = normalizeDependencies(manifest.dependencies as string[]);
    if (canonicalJson(dependencies) !== canonicalJson(manifest.dependencies)) throw new Error("Station driver dependencies are not canonical.");
    const evidence = normalizeEvidence(manifest.evidence as DesktopStationDriverEvidence);
    if (canonicalJson(evidence) !== canonicalJson(manifest.evidence)) throw new Error("Station driver evidence is not canonical.");
    const scan = manifest.staticScan;
    if (!scan || typeof scan !== "object" || Array.isArray(scan)) throw new Error("Station driver static scan is corrupt.");
    const scanRecord = scan as Record<string, unknown>;
    exactKeys(scanRecord, legacyScan ? [
      "userDriverCodeExecuted", "entryPointFound", "classNames", "imports", "constructorArguments", "parameterHints", "publicMethods",
      "requiresRuntimeInstantiationForCapabilities",
    ] : [
      "userDriverCodeExecuted", "entryPointFound", "classNames", "imports", "constructorState", "keywordConstructorArguments",
      "requiredKeywordConstructorArguments", "positionalOnlyConstructorArguments", "requiredPositionalOnlyArguments",
      "variadicPositional", "variadicKeyword", "parameterHints", "publicMethods", "requiresRuntimeInstantiationForCapabilities",
    ], "Station driver static scan");
    const commonLists = [scanRecord.classNames, scanRecord.imports, scanRecord.parameterHints, scanRecord.publicMethods];
    if (
      scanRecord.userDriverCodeExecuted !== false || scanRecord.entryPointFound !== true ||
      scanRecord.requiresRuntimeInstantiationForCapabilities !== true ||
      commonLists.some((values) => !Array.isArray(values) || values.some((value) => typeof value !== "string" || value.length > 4_096)) ||
      commonLists.some((values) => new Set(values as string[]).size !== (values as string[]).length) ||
      commonLists.some((values) => canonicalJson([...(values as string[])].sort()) !== canonicalJson(values))
    ) throw new Error("Station driver static scan is corrupt.");
    if (legacyScan) {
      const legacy = scanRecord as unknown as DesktopStationDriverStaticScanV1;
      if (!Array.isArray(legacy.constructorArguments) || legacy.constructorArguments.some((value) => typeof value !== "string" || value.length > 4_096)) {
        throw new Error("Station driver static scan is corrupt.");
      }
    } else {
      const current = scanRecord as unknown as DesktopStationDriverStaticScanV2;
      const constructorLists = [
        current.keywordConstructorArguments,
        current.requiredKeywordConstructorArguments,
        current.positionalOnlyConstructorArguments,
        current.requiredPositionalOnlyArguments,
      ];
      if (
        !["declared", "inherited-unknown"].includes(current.constructorState) ||
        typeof current.variadicPositional !== "boolean" || typeof current.variadicKeyword !== "boolean" ||
        constructorLists.some((values) => !Array.isArray(values) || values.some((value) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value))) ||
        constructorLists.some((values) => new Set(values).size !== values.length) ||
        current.requiredKeywordConstructorArguments.some((argument) => !current.keywordConstructorArguments.includes(argument)) ||
        current.requiredPositionalOnlyArguments.some((argument) => !current.positionalOnlyConstructorArguments.includes(argument)) ||
        (current.constructorState === "inherited-unknown" && (
          constructorLists.some((values) => values.length > 0) || current.variadicPositional || current.variadicKeyword
        )) ||
        manifest.staticScanSha256 !== sha256(canonicalJson(current))
      ) throw new Error("Station driver static scan is corrupt.");
    }
    const sourcePath = join(objectPath, manifest.sourceFileName as string);
    if (!existsSync(sourcePath)) throw new Error("Station driver source storage is corrupt.");
    const sourceStatus = lstatSync(sourcePath);
    if (!sourceStatus.isFile() || sourceStatus.isSymbolicLink() || sourceStatus.size > MAX_DRIVER_SOURCE_BYTES) {
      throw new Error("Station driver source storage is unsafe.");
    }
    if (sourceStatus.size !== manifest.sourceSize) throw new Error("Station driver source changed after staging.");
    const source = readFileSync(sourcePath, "utf8");
    if (sha256(source) !== manifest.sourceSha256 || Buffer.byteLength(source) !== manifest.sourceSize) {
      throw new Error("Station driver source changed after staging.");
    }
    const baseIdentity = {
      sourceOrigin: manifest.sourceOrigin,
      sourceFileName: manifest.sourceFileName,
      sourceSha256: manifest.sourceSha256,
      moduleName: manifest.moduleName,
      className: manifest.className,
      dependencies: manifest.dependencies,
      evidence: manifest.evidence,
    };
    const identity = legacyScan ? baseIdentity : {
      ...baseIdentity,
      staticScanPolicyRevision: manifest.staticScanPolicyRevision,
      staticScanSha256: manifest.staticScanSha256,
    };
    if (sha256(canonicalJson(identity)) !== driverRevisionId) throw new Error("Station driver manifest identity is corrupt.");
    const reviewedDigest = sha256(canonicalJson({
      driverRevisionId,
      sourceSha256: manifest.sourceSha256,
      dependencies: manifest.dependencies,
      evidence: manifest.evidence,
      staticScan: manifest.staticScan,
      reviewPolicyRevision: manifest.reviewPolicyRevision,
    }));
    if (manifest.reviewPolicyRevision !== DRIVER_REVIEW_POLICY_REVISION || manifest.reviewedDigest !== reviewedDigest) {
      throw new Error("Station driver review material is corrupt.");
    }
    if (legacyScan) {
      return {
        ...(manifest as unknown as Omit<DesktopStationDriverRevisionWithSource, "staticScanPolicyRevision" | "source" | "requiresRestageForCapabilities">),
        staticScanPolicyRevision: LEGACY_DRIVER_STATIC_SCAN_POLICY_REVISION,
        source,
        requiresRestageForCapabilities: true,
      } as DesktopStationDriverRevisionWithSource;
    }
    return {
      ...(manifest as unknown as DesktopStationDriverRevision),
      source,
      requiresRestageForCapabilities: false,
    } as DesktopStationDriverRevisionWithSource;
  }

  private async scanSource(source: string, sourceFileName: string, className: string): Promise<DesktopStationDriverStaticScanV2> {
    const root = join(this.storagePath, `.scan-${randomUUID()}`);
    mkdirSync(root, { recursive: false, mode: 0o700 });
    const sourcePath = join(root, sourceFileName);
    writeFileSync(sourcePath, source, { encoding: "utf8", mode: 0o600 });
    const script = [
      "import ast, json, pathlib, sys",
      "source = pathlib.Path(sys.argv[1]).read_text(encoding='utf-8')",
      "result = {'classNames': [], 'imports': [], 'constructorState': 'inherited-unknown', 'keywordConstructorArguments': [], 'requiredKeywordConstructorArguments': [], 'positionalOnlyConstructorArguments': [], 'requiredPositionalOnlyArguments': [], 'variadicPositional': False, 'variadicKeyword': False, 'parameterHints': [], 'publicMethods': []}",
      "try:",
      "    tree = ast.parse(source, filename=sys.argv[1])",
      "    for node in ast.walk(tree):",
      "        if isinstance(node, ast.Import): result['imports'].extend(alias.name for alias in node.names)",
      "        elif isinstance(node, ast.ImportFrom): result['imports'].append(node.module or '')",
      "    classes = [node for node in tree.body if isinstance(node, ast.ClassDef)]",
      "    result['classNames'] = [node.name for node in classes]",
      "    selected = [node for node in classes if node.name == sys.argv[2]]",
      "    if len(selected) != 1:",
      "        result['error'] = f'Expected exactly one top-level class {sys.argv[2]}, found {len(selected)}'",
      "    else:",
      "        constructors = [child for child in selected[0].body if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)) and child.name == '__init__']",
      "        if len(constructors) > 1: result['error'] = 'Driver class declares __init__ more than once'",
      "        for child in selected[0].body:",
      "            if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):",
      "                if child.name == '__init__':",
      "                    result['constructorState'] = 'declared'",
      "                    positional = [('positional-only', arg) for arg in child.args.posonlyargs] + [('keyword', arg) for arg in child.args.args]",
      "                    if not positional: result['error'] = 'Driver __init__ must declare an instance receiver'",
      "                    required_positional_count = len(positional) - len(child.args.defaults)",
      "                    required_positional = positional[:required_positional_count]",
      "                    remaining = positional[1:]",
      "                    required_remaining = required_positional[1:] if required_positional else []",
      "                    result['positionalOnlyConstructorArguments'] = [arg.arg for kind, arg in remaining if kind == 'positional-only']",
      "                    result['requiredPositionalOnlyArguments'] = [arg.arg for kind, arg in required_remaining if kind == 'positional-only']",
      "                    result['keywordConstructorArguments'] = [arg.arg for kind, arg in remaining if kind == 'keyword'] + [arg.arg for arg in child.args.kwonlyargs]",
      "                    result['requiredKeywordConstructorArguments'] = [arg.arg for kind, arg in required_remaining if kind == 'keyword'] + [arg.arg for arg, default in zip(child.args.kwonlyargs, child.args.kw_defaults) if default is None]",
      "                    result['variadicPositional'] = child.args.vararg is not None",
      "                    result['variadicKeyword'] = child.args.kwarg is not None",
      "                elif not child.name.startswith('_'): result['publicMethods'].append(child.name)",
      "                for node in ast.walk(child):",
      "                    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr == 'add_parameter' and node.args:",
      "                        first = node.args[0]",
      "                        if isinstance(first, ast.Constant) and isinstance(first.value, str): result['parameterHints'].append(first.value)",
      "except SyntaxError as exc:",
      "    result['error'] = f'SyntaxError line {exc.lineno}: {exc.msg}'",
      "print(json.dumps(result, sort_keys=True))",
    ].join("\n");
    try {
      const pythonPath = this.pythonPath();
      const { stdout } = await execFileAsync(pythonPath, ["-I", "-S", "-B", "-c", script, sourcePath, className], {
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        cwd: root,
        env: { HOME: root, PATH: `${dirname(pythonPath)}:/usr/bin:/bin`, PYTHONNOUSERSITE: "1" },
      });
      const result = parseStaticScanResult(stdout);
      if (result.error) throw new Error(`Driver source scan failed: ${result.error}`);
      return {
        userDriverCodeExecuted: false,
        entryPointFound: result.classNames.filter((candidate) => candidate === className).length === 1,
        classNames: [...new Set(result.classNames)].sort(),
        imports: [...new Set(result.imports.filter(Boolean))].sort(),
        constructorState: result.constructorState,
        keywordConstructorArguments: [...new Set(result.keywordConstructorArguments)],
        requiredKeywordConstructorArguments: [...new Set(result.requiredKeywordConstructorArguments)],
        positionalOnlyConstructorArguments: [...new Set(result.positionalOnlyConstructorArguments)],
        requiredPositionalOnlyArguments: [...new Set(result.requiredPositionalOnlyArguments)],
        variadicPositional: result.variadicPositional,
        variadicKeyword: result.variadicKeyword,
        parameterHints: [...new Set(result.parameterHints)].sort(),
        publicMethods: [...new Set(result.publicMethods)].sort(),
        requiresRuntimeInstantiationForCapabilities: true,
      };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
