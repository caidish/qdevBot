import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  ftruncateSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { promisify, TextDecoder } from "node:util";
import koffi from "koffi";
import type {
  DesktopStationAssistantDraft,
  DesktopStationAssistantAuditEntry,
  DesktopStationAssistantImportSource,
  DesktopStationAssistantImportAuthority,
  DesktopStationAssistantImportAuthorityV1,
  DesktopStationAssistantImportPackageBindingV2,
  DesktopStationAssistantProfileCandidate,
  DesktopStationControlDescriptorV1,
  DesktopStationDriverAttachment,
  DesktopInstalledPackageDriverAttachment,
  DesktopInstalledPackageDriverAuthority,
  DesktopInstalledPackageDriverConfirmation,
  DesktopInstalledPackageDriverRevision,
  DesktopStationDriverEvidence,
  DesktopStationDriverReview,
  DesktopStationDriverRevision,
  DesktopStationDriverRevisionWithSource,
  DesktopStationDriverSourceOrigin,
  DesktopStationDriverStaticScan,
  DesktopStationDriverStaticScanV1,
  DesktopStationDriverStaticScanV2,
} from "./contract.js";
import { validateControlDescriptor } from "./station-draft-service.js";
import {
  DesktopStationYamlBuilderService,
  type DesktopStructuredStationV1,
  type DesktopStationYamlResolvedDriver,
} from "./station-yaml-builder-service.js";
import { applyPrivateMode, fsyncDirectory, hasCurrentUserOwnership, isGroupOrWorldAccessible, isolatedExecutablePath, O_NOFOLLOW, openCreateNoFollowSync, openNoFollowSync, platformSystemEnvironment, renameReplaceSync } from "./platform-filesystem.js";
import {
  sameWindowsFileIdentity,
  sameWindowsStableStatus,
  WindowsPinnedDirectory,
  type WindowsFileHandle,
  type WindowsHandleStatus,
} from "./windows-handle-filesystem.js";

const execFileAsync = promisify(execFile);
const MAX_DRIVER_SOURCE_BYTES = 512 * 1024;
const PYTHON_MODULE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const MAX_DRIVER_MANIFEST_BYTES = 256 * 1024;
const MAX_AUDIT_BYTES = 16 * 1024 * 1024;
const MAX_PROFILE_CANDIDATE_BYTES = 512 * 1024;
const POSIX_ENOENT = 2;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export const DRIVER_REVIEW_POLICY_REVISION = "qdevbot.driver-review/1" as const;
export const LEGACY_DRIVER_STATIC_SCAN_POLICY_REVISION = "qdevbot.driver-static-scan/1" as const;
export const DRIVER_STATIC_SCAN_POLICY_REVISION = "qdevbot.driver-static-scan/2" as const;

interface PosixAtApi {
  openAt: (directoryDescriptor: number, name: string, flags: number, mode: number) => number;
  linkAt: (sourceDirectoryDescriptor: number, sourceName: string, targetDirectoryDescriptor: number, targetName: string, flags: number) => number;
  renameAt: (sourceDirectoryDescriptor: number, sourceName: string, targetDirectoryDescriptor: number, targetName: string) => number;
  unlinkAt: (directoryDescriptor: number, name: string, flags: number) => number;
  flock: (descriptor: number, operation: number) => number;
}

let posixAtApi: PosixAtApi | null = null;

/** Node does not expose openat/renameat. Use the process C library so every
 * candidate child lookup stays relative to one already-open, verified
 * directory descriptor; pathname re-checks alone leave a symlink-swap race. */
function getPosixAtApi(): PosixAtApi {
  if (posixAtApi) return posixAtApi;
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new Error("Secure Station profile candidate storage is unavailable on this platform.");
  }
  const library = koffi.load(null);
  posixAtApi = {
    openAt: library.func("int openat(int, const char *, int, int)") as PosixAtApi["openAt"],
    linkAt: library.func("int linkat(int, const char *, int, const char *, int)") as PosixAtApi["linkAt"],
    renameAt: library.func("int renameat(int, const char *, int, const char *)") as PosixAtApi["renameAt"],
    unlinkAt: library.func("int unlinkat(int, const char *, int)") as PosixAtApi["unlinkAt"],
    flock: library.func("int flock(int, int)") as PosixAtApi["flock"],
  };
  return posixAtApi;
}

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

interface StoredStationDriverAttachmentV2 {
  attachmentId: string;
  driverRevisionId: string;
  reviewId?: string;
}

interface StoredInstalledPackageDriverAttachmentV1 {
  attachmentId: string;
  driverRevisionId: string;
  reviewId: string;
}

interface PackageDirectoryIdentity {
  dev: number;
  ino: number;
  windowsIdentity?: string;
}

interface StoredStationAssistantDraftV2 {
  schemaVersion: "qdevbot.station-assistant-draft/2";
  draftId: string;
  revision: number;
  name: string;
  importSource?: DesktopStationAssistantImportSource;
  driverAttachments: StoredStationDriverAttachmentV2[];
  installedPackageDriverAttachments?: StoredInstalledPackageDriverAttachmentV1[];
  createdAt: string;
  updatedAt: string;
}

interface StoredStationAssistantDraftV1 {
  draftId: string;
  revision: number;
  name: string;
  driverRevisionId?: string;
  driverReview?: DesktopStationDriverReview;
  createdAt: string;
  updatedAt: string;
}

type StoredStationAssistantDraft = StoredStationAssistantDraftV1 | StoredStationAssistantDraftV2;

export interface DesktopReviewedStaticDriverCapability {
  attachment: DesktopStationDriverAttachment;
  driver: DesktopStationDriverRevisionWithSource;
  review: DesktopStationDriverReview;
  binding: DesktopStationYamlResolvedDriver;
}

const STATIC_CAPABILITY_POLICY_REVISION = "qdevbot.driver-static-capability/1" as const;
const RESERVED_QCODES_ALIAS_NAMES = [
  "add_parameter",
  "close",
  "functions",
  "metadata",
  "name",
  "parameters",
  "root_instrument",
  "snapshot",
  "submodules",
] as const;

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
    descriptor = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW, 0o600);
    writeFileSync(descriptor, contents, "utf8");
    fsyncSync(descriptor);
    applyPrivateMode(temporary, 0o600);
    closeSync(descriptor);
    descriptor = null;
    renameReplaceSync(temporary, path);
    fsyncDirectory(dirname(path));
  } catch (error) {
    if (existsSync(temporary)) rmSync(temporary, { force: true });
    throw error;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function openAtOrNull(directoryDescriptor: number, name: string, flags: number, mode = 0): number | null {
  const descriptor = getPosixAtApi().openAt(directoryDescriptor, name, flags, mode);
  if (descriptor >= 0) return descriptor;
  const errno = koffi.errno();
  if (errno === POSIX_ENOENT) return null;
  throw new Error(`Installed package immutable storage child ${name} is unavailable or unsafe (errno ${errno}).`);
}

function sameFileIdentity(left: { dev: number; ino: number }, right: { dev: number; ino: number }): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function unlinkTemporaryAt(directoryDescriptor: number, name: string): void {
  if (getPosixAtApi().unlinkAt(directoryDescriptor, name, 0) !== 0 && koffi.errno() !== POSIX_ENOENT) {
    throw new Error("Installed package publication temporary could not be removed safely.");
  }
}

/** Publish relative to one pinned directory descriptor. A deterministic,
 * flock-guarded temporary makes pre-link crashes recoverable; linkat provides
 * the atomic no-replace transition, and every cleanup remains fd-relative. */
function writeImmutableNoReplaceAt(directoryDescriptor: number, name: string, contents: string): boolean {
  const api = getPosixAtApi();
  const temporaryName = `.${name}.publish`;
  let temporaryDescriptor: number | null = null;
  for (let attempt = 0; attempt < 3 && temporaryDescriptor === null; attempt += 1) {
    const created = api.openAt(
      directoryDescriptor,
      temporaryName,
      constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    if (created >= 0) {
      temporaryDescriptor = created;
      break;
    }
    if (koffi.errno() !== 17) throw new Error("Installed package immutable object could not be staged safely.");
    const staleDescriptor = openAtOrNull(directoryDescriptor, temporaryName, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (staleDescriptor === null) continue;
    try {
      if (api.flock(staleDescriptor, 2) !== 0) {
        throw new Error("Installed package immutable object recovery lock failed.");
      }
      const stale = fstatSync(staleDescriptor);
      const currentDescriptor = openAtOrNull(directoryDescriptor, temporaryName, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (currentDescriptor === null) continue;
      try {
        if (!sameFileIdentity(fstatSync(currentDescriptor), stale)) continue;
      } finally {
        closeSync(currentDescriptor);
      }
      if (
        !stale.isFile() || isGroupOrWorldAccessible(stale) ||
        (typeof process.getuid === "function" && stale.uid !== process.getuid())
      ) throw new Error("Installed package immutable object staging entry is unsafe.");
      const finalDescriptor = openAtOrNull(directoryDescriptor, name, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        if (stale.nlink === 2 && finalDescriptor !== null && sameFileIdentity(fstatSync(finalDescriptor), stale)) {
          unlinkTemporaryAt(directoryDescriptor, temporaryName);
          fsyncSync(directoryDescriptor);
          return false;
        }
      } finally {
        if (finalDescriptor !== null) closeSync(finalDescriptor);
      }
      if (stale.nlink !== 1) {
        throw new Error("Installed package immutable object staging entry has unsafe hard links.");
      }
      unlinkTemporaryAt(directoryDescriptor, temporaryName);
      fsyncSync(directoryDescriptor);
    } finally {
      closeSync(staleDescriptor);
    }
  }
  if (temporaryDescriptor === null) throw new Error("Installed package immutable object staging could not be recovered safely.");
  let temporaryIdentity: { dev: number; ino: number } | null = null;
  try {
    if (api.flock(temporaryDescriptor, 2) !== 0) {
      throw new Error("Installed package immutable object publication lock failed.");
    }
    const temporaryStatus = fstatSync(temporaryDescriptor);
    temporaryIdentity = { dev: temporaryStatus.dev, ino: temporaryStatus.ino };
    if (
      !temporaryStatus.isFile() || temporaryStatus.nlink !== 1 ||
      (typeof process.getuid === "function" && temporaryStatus.uid !== process.getuid())
    ) {
      throw new Error("Installed package immutable object staging file is unsafe.");
    }
    fchmodSync(temporaryDescriptor, 0o600);
    const namedDescriptor = openAtOrNull(directoryDescriptor, temporaryName, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (namedDescriptor === null) throw new Error("Installed package immutable object staging identity was replaced.");
    try {
      if (!sameFileIdentity(fstatSync(namedDescriptor), temporaryIdentity)) {
        throw new Error("Installed package immutable object staging identity was replaced.");
      }
    } finally {
      closeSync(namedDescriptor);
    }

    const existingDescriptor = openAtOrNull(directoryDescriptor, name, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (existingDescriptor !== null) {
      closeSync(existingDescriptor);
      unlinkTemporaryAt(directoryDescriptor, temporaryName);
      fsyncSync(directoryDescriptor);
      return false;
    }

    ftruncateSync(temporaryDescriptor, 0);
    writeFileSync(temporaryDescriptor, contents, "utf8");
    fsyncSync(temporaryDescriptor);
    const written = fstatSync(temporaryDescriptor);
    if (!sameFileIdentity(written, temporaryIdentity) || written.size !== Buffer.byteLength(contents)) {
      throw new Error("Installed package immutable object changed while it was staged.");
    }
    const sourceDescriptor = openAtOrNull(directoryDescriptor, temporaryName, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (sourceDescriptor === null) throw new Error("Installed package immutable object staging identity disappeared before publication.");
    try {
      if (!sameFileIdentity(fstatSync(sourceDescriptor), temporaryIdentity)) {
        throw new Error("Installed package immutable object staging identity changed before publication.");
      }
    } finally {
      closeSync(sourceDescriptor);
    }
    if (api.linkAt(directoryDescriptor, temporaryName, directoryDescriptor, name, 0) !== 0) {
      if (koffi.errno() !== 17) throw new Error("Installed package immutable object could not be published safely.");
      return false;
    }
    let publishedDescriptor: number | null;
    try {
      publishedDescriptor = openAtOrNull(directoryDescriptor, name, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if (api.unlinkAt(directoryDescriptor, name, 0) !== 0 && koffi.errno() !== POSIX_ENOENT) {
        throw new Error("Installed package immutable object could not be validated or removed safely.");
      }
      fsyncSync(directoryDescriptor);
      throw error;
    }
    if (publishedDescriptor === null) throw new Error("Installed package immutable object disappeared after publication.");
    let publishedMatches = false;
    try {
      const published = fstatSync(publishedDescriptor);
      publishedMatches = published.isFile() && sameFileIdentity(published, temporaryIdentity);
    } finally {
      closeSync(publishedDescriptor);
    }
    if (!publishedMatches) {
      if (api.unlinkAt(directoryDescriptor, name, 0) !== 0 && koffi.errno() !== POSIX_ENOENT) {
        throw new Error("Installed package immutable object mismatch could not be removed safely.");
      }
      fsyncSync(directoryDescriptor);
      throw new Error("Installed package immutable object identity changed during publication.");
    }
    fsyncSync(directoryDescriptor);
    return true;
  } finally {
    let cleanupFailure: unknown;
    try {
      if (temporaryIdentity) unlinkTemporaryAt(directoryDescriptor, temporaryName);
    } catch (error) {
      cleanupFailure = error;
    }
    try {
      fsyncSync(directoryDescriptor);
    } catch (error) {
      cleanupFailure ??= error;
    }
    try {
      if (temporaryDescriptor !== null) closeSync(temporaryDescriptor);
    } catch (error) {
      cleanupFailure ??= error;
    }
    if (cleanupFailure) throw cleanupFailure;
  }
}

/** Windows has no openat/linkat. Keep a random staging file pinned without
 * write/delete sharing, then publish it with an fd-relative no-replace rename. */
function writeImmutableNoReplaceWindows(
  directory: WindowsPinnedDirectory,
  directoryPath: string,
  name: string,
  contents: string,
): boolean {
  const existing = directory.openExistingFile(name, { shareWrite: false });
  if (existing !== null) {
    existing.close();
    return false;
  }

  const temporaryName = `.${name}.${randomUUID()}.publish`;
  const temporaryPath = join(directoryPath, temporaryName);
  const temporary = directory.createFile(temporaryName, { shareWrite: false });
  if (temporary === null) throw new Error("Installed package immutable object could not be staged safely.");
  let published = false;
  let publishedStatus: WindowsHandleStatus | undefined;
  try {
    temporary.lockExclusive();
    applyPrivateMode(temporaryPath, 0o600);
    temporary.replaceContents(contents);
    const staged = temporary.status();
    const named = lstatSync(temporaryPath);
    if (
      staged.numberOfLinks !== 1 || named.isSymbolicLink() || !named.isFile() ||
      isGroupOrWorldAccessible(named, temporaryPath) || !hasCurrentUserOwnership(named, temporaryPath)
    ) throw new Error("Installed package immutable object staging file is unsafe.");
    if (!temporary.rename(name, false)) return false;
    publishedStatus = temporary.status();
    published = true;
  } finally {
    if (!published) {
      try {
        temporary.removeOnClose();
      } catch {
        // Preserve the publication failure; the pinned directory remains fail-closed.
      }
    }
    temporary.close();
  }

  const finalPath = join(directoryPath, name);
  const final = directory.openExistingFile(name, { shareWrite: false });
  if (final === null || publishedStatus === undefined) {
    final?.close();
    throw new Error("Installed package immutable object disappeared after publication.");
  }
  try {
    const status = final.status();
    const named = lstatSync(finalPath);
    if (
      !sameWindowsFileIdentity(status, publishedStatus) || status.numberOfLinks !== 1 ||
      named.isSymbolicLink() || !named.isFile() || isGroupOrWorldAccessible(named, finalPath) ||
      !hasCurrentUserOwnership(named, finalPath)
    ) throw new Error("Installed package immutable object changed during publication.");
    if (!final.readBytes(Buffer.byteLength(contents)).equals(Buffer.from(contents, "utf8"))) {
      throw new Error("Installed package immutable object contents changed during publication.");
    }
  } finally {
    final.close();
  }
  return true;
}


function ensureSafeDirectory(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: false, mode: 0o700 });
  const status = lstatSync(path);
  if (!status.isDirectory() || status.isSymbolicLink()) throw new Error(`Station Assistant storage directory is unsafe: ${path}`);
  applyPrivateMode(path, 0o700);
}

function validateStoredDraftBase(value: Record<string, unknown>, expectedDraftId: string): void {
  if (
    value.draftId !== expectedDraftId ||
    !Number.isInteger(value.revision) || Number(value.revision) < 1 ||
    typeof value.name !== "string" || !value.name ||
    typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt)) ||
    typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt))
  ) throw new Error("Station Assistant draft is corrupt.");
}

function normalizeImportSource(value: DesktopStationAssistantImportSource): DesktopStationAssistantImportSource {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Imported Station source is invalid.");
  exactKeys(value as unknown as Record<string, unknown>, [
    "schemaVersion", "stationId", "stationProfileSha256", "importedAt", "controlReadiness", "instruments",
  ], "Imported Station source");
  if (
    value.schemaVersion !== "qdevbot.station-assistant-import/1" ||
    !/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|qdst_[a-f0-9]{64})$/.test(value.stationId) ||
    !/^[a-f0-9]{64}$/.test(value.stationProfileSha256) ||
    typeof value.importedAt !== "string" || !Number.isFinite(Date.parse(value.importedAt)) ||
    !["missing-safety", "invalid", "provider-unavailable", "driver-unverified", "ready"].includes(value.controlReadiness) ||
    !Array.isArray(value.instruments) || value.instruments.length < 1 || value.instruments.length > 64
  ) throw new Error("Imported Station source is invalid.");
  const names = new Set<string>();
  const instruments = value.instruments.map((instrument) => {
    if (!instrument || typeof instrument !== "object" || Array.isArray(instrument)) throw new Error("Imported Station instrument is invalid.");
    exactKeys(instrument as unknown as Record<string, unknown>, ["name", "driverType"], "Imported Station instrument");
    const name = boundedText(instrument.name, "Imported Station instrument name", 200);
    const driverType = boundedText(instrument.driverType, "Imported Station driver type", 500);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || !/^[A-Za-z_][A-Za-z0-9_.]*\.[A-Za-z_][A-Za-z0-9_]*$/.test(driverType) || names.has(name)) {
      throw new Error("Imported Station instrument identity is invalid.");
    }
    names.add(name);
    return { name, driverType };
  }).sort((left, right) => left.name.localeCompare(right.name));
  return { ...structuredClone(value), instruments };
}

function normalizeInstalledPackageAuthority(value: DesktopInstalledPackageDriverAuthority): DesktopInstalledPackageDriverAuthority {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Installed package driver authority is invalid.");
  exactKeys(value as unknown as Record<string, unknown>, [
    "schemaVersion", "importedDriverType", "distribution", "version", "moduleName", "className",
    "moduleRelativePath", "moduleSourceSha256", "moduleSourceSize", "staticScanPolicyRevision",
    "staticScanSha256", "staticScan", "runtimeFingerprintHash", "pythonExecutableRealPath",
    "pythonExecutableSha256", "packageArtifact",
  ], "Installed package driver authority");
  const importedDriverType = boundedText(value.importedDriverType, "Installed package driver type", 500);
  const parts = importedDriverType.split(".");
  const className = parts.pop();
  const moduleName = parts.join(".");
  const expectedPaths = new Set([`${moduleName.replaceAll(".", "/")}.py`, `${moduleName.replaceAll(".", "/")}/__init__.py`]);
  const scan = value.staticScan;
  const artifact = value.packageArtifact;
  if (
    value.schemaVersion !== "qdevbot.installed-package-driver/1" || parts.length < 2 ||
    value.moduleName !== moduleName || value.className !== className ||
    !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)+$/.test(moduleName) ||
    !className || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(className) ||
    !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(value.distribution) ||
    typeof value.version !== "string" || !value.version || value.version.length > 256 ||
    !expectedPaths.has(value.moduleRelativePath) || !/^[a-f0-9]{64}$/.test(value.moduleSourceSha256) ||
    !Number.isInteger(value.moduleSourceSize) || value.moduleSourceSize < 1 || value.moduleSourceSize > MAX_DRIVER_SOURCE_BYTES ||
    value.staticScanPolicyRevision !== DRIVER_STATIC_SCAN_POLICY_REVISION ||
    !/^[a-f0-9]{64}$/.test(value.staticScanSha256) || !scan || typeof scan !== "object" || Array.isArray(scan) ||
    scan.userDriverCodeExecuted !== false || scan.entryPointFound !== true ||
    !Array.isArray(scan.classNames) || scan.classNames.filter((candidate) => candidate === className).length !== 1 ||
    value.staticScanSha256 !== sha256(canonicalJson(scan)) ||
    !/^[a-f0-9]{64}$/.test(value.runtimeFingerprintHash) || !isAbsolute(value.pythonExecutableRealPath) ||
    !/^[a-f0-9]{64}$/.test(value.pythonExecutableSha256) ||
    !artifact || typeof artifact !== "object" || Array.isArray(artifact) || artifact.version !== value.version ||
    !/^[a-f0-9]{64}$/.test(artifact.metadataSha256) || !/^[a-f0-9]{64}$/.test(artifact.recordSha256) ||
    !/^[a-f0-9]{64}$/.test(artifact.installedFilesSha256) || artifact.recordVerified !== true || artifact.editable !== false
  ) throw new Error("Installed package driver authority is invalid or inconsistent.");
  return structuredClone(value);
}

function profileCandidateDriverRevisionIds(model: DesktopStructuredStationV1): string[] {
  if (!model || typeof model !== "object" || Array.isArray(model)) {
    throw new Error("Station profile candidate model must be an object.");
  }
  exactKeys(model as unknown as Record<string, unknown>, ["schemaVersion", "instruments"], "Station profile candidate model");
  if (
    model.schemaVersion !== "qdevbot.station-yaml-builder/1" ||
    !Array.isArray(model.instruments) || model.instruments.length < 1 || model.instruments.length > 64
  ) throw new Error("Station profile candidate model has an invalid schema or instrument count.");
  const revisionIds = new Set<string>();
  for (const instrument of model.instruments) {
    if (!instrument || typeof instrument !== "object" || Array.isArray(instrument)) {
      throw new Error("Station profile candidate instrument is invalid.");
    }
    if (typeof instrument.driverRevisionId !== "string" || !/^[a-f0-9]{64}$/.test(instrument.driverRevisionId)) {
      throw new Error("Station profile candidate driver revision is invalid.");
    }
    revisionIds.add(instrument.driverRevisionId);
  }
  return [...revisionIds].sort();
}

function parseDraft(path: string, expectedDraftId: string): StoredStationAssistantDraft {
  const value = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Station Assistant draft is corrupt.");
  if (value.schemaVersion === "qdevbot.station-assistant-draft/2") {
    exactKeys(value, ["schemaVersion", "draftId", "revision", "name", "importSource", "driverAttachments", "installedPackageDriverAttachments", "createdAt", "updatedAt"], "Station Assistant draft");
    validateStoredDraftBase(value, expectedDraftId);
    if (value.importSource !== undefined) normalizeImportSource(value.importSource as DesktopStationAssistantImportSource);
    if (!Array.isArray(value.driverAttachments) || value.driverAttachments.length > 64) {
      throw new Error("Station Assistant draft attachments are corrupt.");
    }
    const attachmentIds = new Set<string>();
    const driverRevisionIds = new Set<string>();
    for (const attachment of value.driverAttachments) {
      if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
        throw new Error("Station Assistant draft attachment is corrupt.");
      }
      const record = attachment as Record<string, unknown>;
      exactKeys(record, ["attachmentId", "driverRevisionId", "reviewId"], "Station Assistant draft attachment");
      if (
        typeof record.attachmentId !== "string" || !UUID_PATTERN.test(record.attachmentId) ||
        typeof record.driverRevisionId !== "string" || !/^[a-f0-9]{64}$/.test(record.driverRevisionId) ||
        (record.reviewId !== undefined && (typeof record.reviewId !== "string" || !UUID_PATTERN.test(record.reviewId))) ||
        attachmentIds.has(record.attachmentId) || driverRevisionIds.has(record.driverRevisionId)
      ) throw new Error("Station Assistant draft attachment is corrupt.");
      attachmentIds.add(record.attachmentId);
      driverRevisionIds.add(record.driverRevisionId);
    }
    if (value.installedPackageDriverAttachments !== undefined) {
      if (!Array.isArray(value.installedPackageDriverAttachments) || value.installedPackageDriverAttachments.length > 64 ||
        value.driverAttachments.length + value.installedPackageDriverAttachments.length > 64) {
        throw new Error("Station Assistant installed package attachments are corrupt.");
      }
      for (const attachment of value.installedPackageDriverAttachments) {
        if (!attachment || typeof attachment !== "object" || Array.isArray(attachment)) {
          throw new Error("Station Assistant installed package attachment is corrupt.");
        }
        const record = attachment as Record<string, unknown>;
        exactKeys(record, ["attachmentId", "driverRevisionId", "reviewId"], "Station Assistant installed package attachment");
        if (
          typeof record.attachmentId !== "string" || !UUID_PATTERN.test(record.attachmentId) ||
          typeof record.driverRevisionId !== "string" || !/^[a-f0-9]{64}$/.test(record.driverRevisionId) ||
          typeof record.reviewId !== "string" || !UUID_PATTERN.test(record.reviewId) ||
          attachmentIds.has(record.attachmentId) || driverRevisionIds.has(record.driverRevisionId)
        ) throw new Error("Station Assistant installed package attachment is corrupt.");
        attachmentIds.add(record.attachmentId);
        driverRevisionIds.add(record.driverRevisionId);
      }
    }
    return value as unknown as StoredStationAssistantDraftV2;
  }
  exactKeys(value, [
    "draftId", "revision", "name", "driverRevisionId", "driverReview", "createdAt", "updatedAt",
  ], "Station Assistant draft");
  validateStoredDraftBase(value, expectedDraftId);
  if (value.driverRevisionId !== undefined && (typeof value.driverRevisionId !== "string" || !/^[a-f0-9]{64}$/.test(value.driverRevisionId))) {
    throw new Error("Station Assistant draft driver reference is corrupt.");
  }
  if (value.driverReview !== undefined) {
    const review = value.driverReview as DesktopStationDriverReview;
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
  return value as unknown as StoredStationAssistantDraftV1;
}

function deterministicLegacyAttachmentId(draftId: string, driverRevisionId: string): string {
  const hex = sha256(`legacy-attachment:${draftId}:${driverRevisionId}`).slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = "8";
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function deterministicImportDraftId(stationId: string, stationProfileSha256: string): string {
  const hex = sha256(`station-import:${stationId}:${stationProfileSha256}`).slice(0, 32).split("");
  hex[12] = "5";
  hex[16] = "8";
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function normalizeStoredDraft(value: StoredStationAssistantDraft): StoredStationAssistantDraftV2 {
  if ("schemaVersion" in value) return {
    ...value,
    installedPackageDriverAttachments: value.installedPackageDriverAttachments ?? [],
  };
  const driverAttachments = value.driverRevisionId ? [{
    attachmentId: deterministicLegacyAttachmentId(value.draftId, value.driverRevisionId),
    driverRevisionId: value.driverRevisionId,
    ...(value.driverReview ? { reviewId: value.driverReview.reviewId } : {}),
  }] : [];
  return {
    schemaVersion: "qdevbot.station-assistant-draft/2",
    draftId: value.draftId,
    revision: value.revision,
    name: value.name,
    driverAttachments,
    installedPackageDriverAttachments: [],
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

export class DesktopStationDriverAssistantService {
  private readonly draftsPath: string;
  private readonly candidatesPath: string;
  private readonly candidatesDirectoryIdentity: { dev: number; ino: number; windowsIdentity?: string };
  private readonly objectsPath: string;
  private readonly reviewsPath: string;
  private readonly packageObjectsPath: string;
  private readonly packageReviewsPath: string;
  private readonly packageObjectsDirectoryIdentity: PackageDirectoryIdentity;
  private readonly packageReviewsDirectoryIdentity: PackageDirectoryIdentity;
  private readonly auditPath: string;
  private readonly locksPath: string;
  private readonly transactionsPath: string;
  private installedPackageCapabilityVerifier: ((input: {
    binding: DesktopStationAssistantImportPackageBindingV2;
    model: DesktopStructuredStationV1;
    runtimeFingerprintHash: string;
    draftId: string;
    draftRevision: number;
  }) => { capabilityRevisionId: string; allowedParameterPaths: string[] } | null) | null = null;

  constructor(
    readonly storagePath: string,
    private readonly pythonPath: () => string,
  ) {
    this.draftsPath = join(storagePath, ".drafts");
    this.candidatesPath = join(storagePath, ".candidates");
    this.objectsPath = join(storagePath, ".objects", "drivers");
    this.reviewsPath = join(storagePath, ".objects", "reviews");
    this.packageObjectsPath = join(storagePath, ".objects", "installed-packages");
    this.packageReviewsPath = join(storagePath, ".objects", "installed-package-reviews");
    this.auditPath = join(storagePath, ".audit");
    this.locksPath = join(storagePath, ".locks");
    this.transactionsPath = join(storagePath, ".transactions");
    const parent = dirname(storagePath);
    if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
    ensureSafeDirectory(storagePath);
    ensureSafeDirectory(this.draftsPath);
    ensureSafeDirectory(this.candidatesPath);
    const candidatesStatus = lstatSync(this.candidatesPath);
    let windowsIdentity: string | undefined;
    if (process.platform === "win32") {
      const directory = WindowsPinnedDirectory.open(this.candidatesPath);
      try {
        windowsIdentity = directory.status().identity;
      } finally {
        directory.close();
      }
    }
    this.candidatesDirectoryIdentity = { dev: candidatesStatus.dev, ino: candidatesStatus.ino, ...(windowsIdentity ? { windowsIdentity } : {}) };
    ensureSafeDirectory(join(storagePath, ".objects"));
    ensureSafeDirectory(this.objectsPath);
    ensureSafeDirectory(this.reviewsPath);
    ensureSafeDirectory(this.packageObjectsPath);
    ensureSafeDirectory(this.packageReviewsPath);
    const packageObjectsStatus = lstatSync(this.packageObjectsPath);
    const packageReviewsStatus = lstatSync(this.packageReviewsPath);
    let packageObjectsWindowsIdentity: string | undefined;
    let packageReviewsWindowsIdentity: string | undefined;
    if (process.platform === "win32") {
      const objects = WindowsPinnedDirectory.open(this.packageObjectsPath);
      try {
        packageObjectsWindowsIdentity = objects.status().identity;
      } finally {
        objects.close();
      }
      const reviews = WindowsPinnedDirectory.open(this.packageReviewsPath);
      try {
        packageReviewsWindowsIdentity = reviews.status().identity;
      } finally {
        reviews.close();
      }
    }
    this.packageObjectsDirectoryIdentity = {
      dev: packageObjectsStatus.dev,
      ino: packageObjectsStatus.ino,
      ...(packageObjectsWindowsIdentity ? { windowsIdentity: packageObjectsWindowsIdentity } : {}),
    };
    this.packageReviewsDirectoryIdentity = {
      dev: packageReviewsStatus.dev,
      ino: packageReviewsStatus.ino,
      ...(packageReviewsWindowsIdentity ? { windowsIdentity: packageReviewsWindowsIdentity } : {}),
    };
    ensureSafeDirectory(this.auditPath);
    ensureSafeDirectory(this.locksPath);
    ensureSafeDirectory(this.transactionsPath);
  }

  setInstalledPackageCapabilityVerifier(verifier: (input: {
    binding: DesktopStationAssistantImportPackageBindingV2;
    model: DesktopStructuredStationV1;
    runtimeFingerprintHash: string;
    draftId: string;
    draftRevision: number;
  }) => { capabilityRevisionId: string; allowedParameterPaths: string[] } | null): void {
    if (this.installedPackageCapabilityVerifier) {
      throw new Error("Installed package capability verifier is already configured.");
    }
    this.installedPackageCapabilityVerifier = verifier;
  }

  saveDraft(input: { draftId?: string; expectedRevision?: number; name: string }): DesktopStationAssistantDraft {
    const name = boundedText(input.name, "Station draft name");
    if (!input.draftId) {
      if (input.expectedRevision !== undefined) throw new Error("A new Station draft cannot declare an existing revision.");
      const now = new Date().toISOString();
      const draft: StoredStationAssistantDraftV2 = {
        schemaVersion: "qdevbot.station-assistant-draft/2",
        draftId: randomUUID(), revision: 1, name, driverAttachments: [], createdAt: now, updatedAt: now,
      };
      this.commitDraft(null, draft, "draft.created", { draftRevision: draft.revision });
      return this.presentDraft(draft);
    }
    const release = this.acquireDraftLock(input.draftId);
    try {
      const current = this.requireDraft(input.draftId);
      if (input.expectedRevision !== current.revision) throw new Error("Station draft changed; reload it before saving.");
      const updated = { ...current, name, revision: current.revision + 1, updatedAt: new Date().toISOString() };
      this.commitDraft(current, updated, "draft.saved", { draftRevision: updated.revision });
      return this.presentDraft(updated);
    } finally {
      release();
    }
  }

  openImportedDraft(input: { name: string; source: DesktopStationAssistantImportSource }): DesktopStationAssistantDraft {
    const name = boundedText(input.name, "Station draft name");
    const source = normalizeImportSource(input.source);
    const draftId = deterministicImportDraftId(source.stationId, source.stationProfileSha256);
    const release = this.acquireDraftLock(draftId);
    try {
      if (existsSync(this.draftPath(draftId))) {
        const current = this.requireDraft(draftId);
        if (!current.importSource || canonicalJson(current.importSource) !== canonicalJson(source)) {
          throw new Error("Imported Station draft no longer matches its immutable Library source.");
        }
        return this.presentDraft(current);
      }
      const now = new Date().toISOString();
      const draft: StoredStationAssistantDraftV2 = {
        schemaVersion: "qdevbot.station-assistant-draft/2",
        draftId,
        revision: 1,
        name,
        importSource: source,
        driverAttachments: [],
        createdAt: now,
        updatedAt: now,
      };
      this.commitDraft(null, draft, "draft.created", {
        draftRevision: draft.revision,
        importedStationId: source.stationId,
        stationProfileSha256: source.stationProfileSha256,
      });
      return this.presentDraft(draft);
    } finally {
      release();
    }
  }

  getDraft(draftId: string): DesktopStationAssistantDraft {
    const release = this.acquireDraftLock(draftId);
    try {
      return this.presentDraft(this.requireDraft(draftId));
    } finally {
      release();
    }
  }

  listDrafts(): DesktopStationAssistantDraft[] {
    const entries = readdirSync(this.draftsPath, { withFileTypes: true });
    if (entries.length > 4_096) throw new Error("Station Assistant draft inventory exceeds the supported limit.");
    const draftIds = entries.map((entry) => {
      if (!UUID_PATTERN.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) {
        throw new Error("Station Assistant draft inventory contains an unsafe entry.");
      }
      const path = join(this.draftsPath, entry.name);
      const status = lstatSync(path);
      if (!status.isDirectory() || status.isSymbolicLink()) {
        throw new Error("Station Assistant draft inventory contains an unsafe entry.");
      }
      return entry.name;
    }).sort();
    return draftIds
      .map((draftId) => this.getDraft(draftId))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.draftId.localeCompare(right.draftId));
  }

  withDraftRevisionLock<T>(
    draftId: string,
    expectedRevision: number,
    operation: (draft: DesktopStationAssistantDraft) => T,
  ): T {
    const release = this.acquireDraftLock(draftId);
    try {
      const draft = this.requireDraft(draftId);
      if (draft.revision !== expectedRevision) throw new Error("Station draft changed; reload it before continuing.");
      return operation(this.presentDraft(draft));
    } finally {
      release();
    }
  }

  getDriver(draftId: string): DesktopStationDriverRevisionWithSource | null {
    const release = this.acquireDraftLock(draftId);
    try {
      const draft = this.requireDraft(draftId);
      if (draft.driverAttachments.length > 1) {
        throw new Error("This Station draft has multiple drivers; use the attachment list RPC.");
      }
      return draft.driverAttachments[0]
        ? structuredClone(this.readDriver(draft.driverAttachments[0].driverRevisionId))
        : null;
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
      if (draft.driverAttachments.length > 1) {
        throw new Error("This Station draft has multiple drivers; use the attachment list RPC.");
      }
      const driver = draft.driverAttachments[0] ? this.readDriver(draft.driverAttachments[0].driverRevisionId) : null;
      return { draft: this.presentDraft(draft), driver: driver ? structuredClone(driver) : null };
    } finally {
      release();
    }
  }

  listDriverAttachments(draftId: string): {
    draft: DesktopStationAssistantDraft;
    attachments: Array<{ attachment: DesktopStationDriverAttachment; driver: DesktopStationDriverRevisionWithSource }>;
  } {
    const release = this.acquireDraftLock(draftId);
    try {
      const draft = this.requireDraft(draftId);
      const presented = this.presentDraft(draft);
      return {
        draft: presented,
        attachments: presented.driverAttachments.map((attachment) => ({
          attachment: structuredClone(attachment),
          driver: structuredClone(this.readDriver(attachment.driverRevisionId)),
        })),
      };
    } finally {
      release();
    }
  }

  attachInstalledPackageDriver(input: {
    draftId: string;
    expectedRevision: number;
    authority: DesktopInstalledPackageDriverAuthority;
    confirmed: true;
  }): { draft: DesktopStationAssistantDraft; attachment: DesktopInstalledPackageDriverAttachment } {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedRevision", "authority", "confirmed",
    ], "Installed package driver attachment request");
    if (input.confirmed !== true) throw new Error("Installed package driver attachment requires explicit confirmation.");
    const authority = normalizeInstalledPackageAuthority(input.authority);
    const release = this.acquireDraftLock(input.draftId);
    try {
      const draft = this.requireDraft(input.draftId);
      if (draft.revision !== input.expectedRevision) throw new Error("Station draft changed before installed package attachment.");
      if (!draft.importSource || !draft.importSource.instruments.some(({ driverType }) => driverType === authority.importedDriverType)) {
        throw new Error("Installed package driver type is no longer present in this imported Station draft.");
      }
      const authoritySha256 = sha256(canonicalJson(authority));
      const driverRevisionId = sha256(canonicalJson({ artifactKind: "installed-package", authoritySha256, authority }));
      const reviewedDigest = sha256(canonicalJson({
        driverRevisionId,
        authoritySha256,
        authority,
        reviewPolicyRevision: "qdevbot.installed-package-driver-review/1",
      }));
      const duplicate = (draft.installedPackageDriverAttachments ?? []).find((candidate) => candidate.driverRevisionId === driverRevisionId);
      if (duplicate) {
        const presented = this.presentDraft(draft);
        return {
          draft: presented,
          attachment: structuredClone(presented.installedPackageDriverAttachments.find(({ attachmentId }) => attachmentId === duplicate.attachmentId)!),
        };
      }
      const sameType = (draft.installedPackageDriverAttachments ?? []).find((candidate) => (
        this.readInstalledPackageDriver(candidate.driverRevisionId).authority.importedDriverType === authority.importedDriverType
      ));
      if (!sameType && draft.driverAttachments.length + (draft.installedPackageDriverAttachments?.length ?? 0) >= 64) {
        throw new Error("A Station draft supports at most 64 driver attachments.");
      }

      let driver: DesktopInstalledPackageDriverRevision;
      let driverNeedsPublication = false;
      const existingDriver = this.readInstalledPackageDriverIfPresent(driverRevisionId);
      if (existingDriver) {
        driver = existingDriver;
        if (canonicalJson(driver.authority) !== canonicalJson(authority)) throw new Error("Installed package driver revision hash collision detected.");
      } else {
        driver = {
          schemaVersion: "qdevbot.installed-package-driver-revision/1",
          driverRevisionId,
          authoritySha256,
          authority,
          reviewedDigest,
          reviewPolicyRevision: "qdevbot.installed-package-driver-review/1",
          createdAt: new Date().toISOString(),
        };
        driverNeedsPublication = true;
      }
      const attachmentId = sameType?.attachmentId ?? randomUUID();
      const reviewId = randomUUID();
      const review: DesktopInstalledPackageDriverConfirmation = {
        schemaVersion: "qdevbot.installed-package-driver-confirmation/1",
        reviewId,
        draftId: draft.draftId,
        attachmentId,
        driverRevisionId,
        authoritySha256,
        reviewedDigest,
        confirmed: true,
        reviewer: "local-user",
        confirmedAt: new Date().toISOString(),
      };
      const updated: StoredStationAssistantDraftV2 = {
        ...draft,
        installedPackageDriverAttachments: sameType
          ? (draft.installedPackageDriverAttachments ?? []).map((candidate) => (
              candidate.attachmentId === sameType.attachmentId
                ? { attachmentId, driverRevisionId, reviewId }
                : candidate
            ))
          : [...(draft.installedPackageDriverAttachments ?? []), { attachmentId, driverRevisionId, reviewId }],
        revision: draft.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      const driverText = `${JSON.stringify(driver, null, 2)}\n`;
      const reviewText = `${JSON.stringify(review, null, 2)}\n`;
      const draftText = `${JSON.stringify(updated, null, 2)}\n`;
      if (
        Buffer.byteLength(driverText) > 256 * 1024 || Buffer.byteLength(reviewText) > 64 * 1024 ||
        Buffer.byteLength(draftText) > 128 * 1024
      ) throw new Error("Installed package driver attachment exceeds its durable persistence budget.");
      if (driverNeedsPublication) {
        const created = this.writeImmutablePackageObject(
          this.packageObjectsPath,
          this.packageObjectsDirectoryIdentity,
          "Installed package driver object directory",
          this.installedPackageDriverName(driverRevisionId),
          driverText,
        );
        if (!created) {
          driver = this.readInstalledPackageDriver(driverRevisionId);
          if (canonicalJson(driver.authority) !== canonicalJson(authority)) throw new Error("Installed package driver revision hash collision detected.");
        }
      }
      driver = this.readInstalledPackageDriver(driverRevisionId);
      if (canonicalJson(driver.authority) !== canonicalJson(authority)) {
        throw new Error("Installed package driver revision changed before confirmation persistence.");
      }
      if (!this.writeImmutablePackageObject(
        this.packageReviewsPath,
        this.packageReviewsDirectoryIdentity,
        "Installed package driver review directory",
        this.installedPackageReviewName(reviewId),
        reviewText,
      )) throw new Error("Installed package driver review identity collision detected.");
      this.assertPackageDirectory(
        this.packageObjectsPath,
        this.packageObjectsDirectoryIdentity,
        "Installed package driver object directory",
      );
      this.assertPackageDirectory(
        this.packageReviewsPath,
        this.packageReviewsDirectoryIdentity,
        "Installed package driver review directory",
      );
      this.commitDraft(draft, updated, "driver.review.confirmed", {
        draftRevision: updated.revision,
        artifactKind: "installed-package",
        attachmentId,
        driverRevisionId,
        authoritySha256,
        reviewedDigest,
        reviewId,
        userDriverCodeExecuted: false,
      });
      const presented = this.presentDraft(updated);
      return {
        draft: presented,
        attachment: structuredClone(presented.installedPackageDriverAttachments.find((candidate) => candidate.attachmentId === attachmentId)!),
      };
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

  getProfileCandidate(draftId: string): {
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate | null;
    stale: boolean;
  } {
    const release = this.acquireDraftLock(draftId);
    try {
      const draft = this.presentDraft(this.requireDraft(draftId));
      const candidate = this.readProfileCandidate(draftId);
      return {
        draft,
        candidate: candidate ? structuredClone(candidate) : null,
        stale: candidate !== null && candidate.draftRevision !== draft.revision,
      };
    } finally {
      release();
    }
  }

  saveProfileCandidate(input: {
    draftId: string;
    expectedDraftRevision: number;
    expectedCandidateRevision: number | null;
    model: DesktopStructuredStationV1;
    controlDescriptor: DesktopStationControlDescriptorV1 | null;
  }): {
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate;
  } {
    if (this.getDraft(input.draftId).importSource) {
      throw new Error("Imported Station profiles must be created through the hash-bound import migration workflow.");
    }
    return this.saveProfileCandidateWithAuthority(input, null);
  }

  saveImportedProfileCandidate(input: {
    draftId: string;
    expectedDraftRevision: number;
    expectedCandidateRevision: number | null;
    model: DesktopStructuredStationV1;
    controlDescriptor: DesktopStationControlDescriptorV1 | null;
    importAuthority: DesktopStationAssistantImportAuthority;
    assertSourceCurrent: () => void;
  }): {
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate;
  } {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedDraftRevision", "expectedCandidateRevision", "model", "controlDescriptor", "importAuthority", "assertSourceCurrent",
    ], "Imported Station profile candidate save request");
    if (typeof input.assertSourceCurrent !== "function") throw new Error("Imported Station source guard is invalid.");
    const { importAuthority, assertSourceCurrent, ...candidateInput } = input;
    return this.saveProfileCandidateWithAuthority(candidateInput, importAuthority, assertSourceCurrent);
  }

  private saveProfileCandidateWithAuthority(input: {
    draftId: string;
    expectedDraftRevision: number;
    expectedCandidateRevision: number | null;
    model: DesktopStructuredStationV1;
    controlDescriptor: DesktopStationControlDescriptorV1 | null;
  }, importAuthority: DesktopStationAssistantImportAuthority | null, assertSourceCurrent?: () => void): {
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate;
  } {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedDraftRevision", "expectedCandidateRevision", "model", "controlDescriptor",
    ], "Station profile candidate save request");
    if (
      !UUID_PATTERN.test(input.draftId) ||
      !Number.isInteger(input.expectedDraftRevision) || input.expectedDraftRevision < 1 ||
      (input.expectedCandidateRevision !== null && (
        !Number.isInteger(input.expectedCandidateRevision) || input.expectedCandidateRevision < 1
      ))
    ) throw new Error("Station profile candidate identity is invalid.");
    const driverRevisionIds = profileCandidateDriverRevisionIds(input.model);
    const draftSnapshot = this.getDraft(input.draftId);
    if (draftSnapshot.revision !== input.expectedDraftRevision) {
      throw new Error("Station draft changed; reload it before saving the profile candidate.");
    }
    const packageBindings = importAuthority?.schemaVersion === "qdevbot.station-import-authority/2"
      ? importAuthority.bindings.filter((binding): binding is DesktopStationAssistantImportPackageBindingV2 => (
          binding.artifactKind === "installed-package"
        ))
      : [];
    const packageRevisionIds = new Set(packageBindings.map((binding) => binding.driverRevisionId));
    const sourceDriverRevisionIds = driverRevisionIds.filter((driverRevisionId) => !packageRevisionIds.has(driverRevisionId));
    const capabilities = sourceDriverRevisionIds.length > 0
      ? this.resolveReviewedStaticCapabilities({
          draftId: input.draftId,
          expectedRevision: input.expectedDraftRevision,
          driverRevisionIds: sourceDriverRevisionIds,
        })
      : [];
    const candidateParameterPaths = new Map<string, Set<string>>();
    for (const instrument of input.model.instruments) {
      const paths = candidateParameterPaths.get(instrument.driverRevisionId) ?? new Set<string>();
      for (const parameter of instrument.parameters ?? []) paths.add(parameter.path);
      candidateParameterPaths.set(instrument.driverRevisionId, paths);
    }
    const capabilityMap = new Map(capabilities.map((capability) => [
      capability.driver.driverRevisionId,
      {
        ...capability.binding,
        // A candidate is not execution or preview authority. Preserve bounded
        // model paths so runtime capability inspection can review dynamic
        // parameters; the authoritative preview later requires exact reviewed
        // capability evidence before accepting any such path.
        allowedParameterPaths: [...new Set([
          ...capability.binding.allowedParameterPaths,
          ...(candidateParameterPaths.get(capability.driver.driverRevisionId) ?? []),
        ])].sort(),
      },
    ]));
    const moduleRevisionIds = new Map(capabilities.map((capability) => [
      capability.binding.moduleName,
      { driverRevisionId: capability.driver.driverRevisionId, moduleSourceSha256: undefined as string | undefined },
    ]));
    const packageCapabilityReviewIds = new Map<string, Set<string>>();
    for (const binding of packageBindings) {
      const attachment = draftSnapshot.installedPackageDriverAttachments.find((candidate) => (
        candidate.attachmentId === binding.attachmentId && candidate.driverRevisionId === binding.driverRevisionId &&
        candidate.driver.authoritySha256 === binding.authoritySha256 && candidate.driverReview.reviewId === binding.reviewId
      ));
      const instrument = input.model.instruments.find((candidate) => candidate.name === binding.instrumentName);
      if (!attachment || !instrument || instrument.driverRevisionId !== binding.driverRevisionId) {
        throw new Error("Installed-package migration capability binding no longer matches the Draft model.");
      }
      const reviewed = this.installedPackageCapabilityVerifier?.({
        binding,
        model: input.model,
        runtimeFingerprintHash: attachment.driver.authority.runtimeFingerprintHash,
        draftId: draftSnapshot.draftId,
        draftRevision: draftSnapshot.revision,
      });
      if (!reviewed) {
        throw new Error("Installed-package migration cannot create a candidate until package capability review authority is attached.");
      }
      const previousModule = moduleRevisionIds.get(attachment.driver.authority.moduleName);
      if (
        previousModule && previousModule.driverRevisionId !== binding.driverRevisionId &&
        (!previousModule.moduleSourceSha256 || previousModule.moduleSourceSha256 !== attachment.driver.authority.moduleSourceSha256)
      ) {
        throw new Error("Station references different immutable drivers with the same Python module name.");
      }
      moduleRevisionIds.set(attachment.driver.authority.moduleName, {
        driverRevisionId: binding.driverRevisionId,
        moduleSourceSha256: attachment.driver.authority.moduleSourceSha256,
      });
      const reviewIds = packageCapabilityReviewIds.get(binding.driverRevisionId) ?? new Set<string>();
      reviewIds.add(reviewed.capabilityRevisionId);
      packageCapabilityReviewIds.set(binding.driverRevisionId, reviewIds);
      const existing = capabilityMap.get(binding.driverRevisionId);
      const allowedInitKeys = [...new Set([
        ...(existing?.allowedInitKeys ?? []),
        ...instrument.init.map((entry) => entry.name),
      ])].sort();
      const requiredInitKeys = existing
        ? existing.requiredInitKeys.filter((name) => instrument.init.some((entry) => entry.name === name))
        : instrument.init.map((entry) => entry.name).sort();
      capabilityMap.set(binding.driverRevisionId, {
        driverRevisionId: binding.driverRevisionId,
        capabilityRevisionId: sha256(canonicalJson({
          policyRevision: "qdevbot.station-driver-package-capability-set/1",
          reviewIds: [...reviewIds].sort(),
        })),
        moduleName: attachment.driver.authority.moduleName,
        moduleSourceSha256: attachment.driver.authority.moduleSourceSha256,
        className: attachment.driver.authority.className,
        allowedInitKeys,
        requiredInitKeys,
        allowsAddress: Boolean(existing?.allowsAddress || instrument.address !== undefined),
        requiresAddress: existing ? existing.requiresAddress && instrument.address !== undefined : instrument.address !== undefined,
        allowsPort: Boolean(existing?.allowsPort || instrument.port !== undefined),
        requiresPort: existing ? existing.requiresPort && instrument.port !== undefined : instrument.port !== undefined,
        allowedParameterPaths: [...new Set([
          ...(existing?.allowedParameterPaths ?? []),
          ...reviewed.allowedParameterPaths,
        ])].sort(),
        reservedAliasNames: [],
        capabilityEvidence: "reviewed-runtime-observation",
        runtimeVerified: false,
      });
    }
    const normalizedModel = new DesktopStationYamlBuilderService((driverRevisionId) => {
      const capability = capabilityMap.get(driverRevisionId);
      if (!capability) throw new Error("Station model references an unresolved reviewed driver capability.");
      return capability;
    }).preview(input.model).normalizedModel;
    let controlDescriptor: DesktopStationControlDescriptorV1 | null = null;
    if (input.controlDescriptor !== null) {
      const result = validateControlDescriptor(
        input.controlDescriptor,
        new Set(normalizedModel.instruments.map((instrument) => instrument.name)),
      );
      const firstError = result.issues.find((issue) => issue.severity === "error");
      if (!result.descriptor || firstError) {
        throw new Error(`Station control descriptor is invalid${firstError ? ` at ${firstError.path}: ${firstError.message}` : "."}`);
      }
      controlDescriptor = structuredClone(result.descriptor);
    }

    const release = this.acquireDraftLock(input.draftId);
    try {
      const storedDraft = this.requireDraft(input.draftId);
      if (storedDraft.revision !== input.expectedDraftRevision) {
        throw new Error("Station draft changed; reload it before saving the profile candidate.");
      }
      this.assertImportCandidateAuthority(storedDraft, normalizedModel, importAuthority);
      const current = this.readProfileCandidate(input.draftId);
      if ((current?.candidateRevision ?? null) !== input.expectedCandidateRevision) {
        throw new Error("Station profile candidate changed; reload it before saving.");
      }
      assertSourceCurrent?.();
      const candidateRevision = (current?.candidateRevision ?? 0) + 1;
      const authority = {
        schemaVersion: "qdevbot.station-assistant-candidate/2" as const,
        draftId: input.draftId,
        draftRevision: storedDraft.revision,
        candidateRevision,
        model: normalizedModel,
        controlDescriptor,
        importAuthority: importAuthority ? structuredClone(importAuthority) : null,
        updatedAt: new Date().toISOString(),
      };
      const candidate: DesktopStationAssistantProfileCandidate = {
        ...authority,
        candidateSha256: sha256(canonicalJson(authority)),
      };
      this.writeProfileCandidate(input.draftId, `${JSON.stringify(candidate, null, 2)}\n`);
      return { draft: this.presentDraft(storedDraft), candidate: structuredClone(candidate) };
    } finally {
      release();
    }
  }

  private assertImportCandidateAuthority(
    draft: StoredStationAssistantDraftV2,
    model: DesktopStructuredStationV1,
    authority: DesktopStationAssistantImportAuthority | null,
  ): void {
    if (!draft.importSource) {
      if (authority !== null) throw new Error("A non-imported Station draft cannot claim import authority.");
      return;
    }
    if (!authority || (
      authority.schemaVersion !== "qdevbot.station-import-authority/1" &&
      authority.schemaVersion !== "qdevbot.station-import-authority/2"
    )) {
      throw new Error("Imported Station profile candidate is missing its migration authority.");
    }
    const packageAuthority = authority.schemaVersion === "qdevbot.station-import-authority/2";
    exactKeys(authority as unknown as Record<string, unknown>, [
      "schemaVersion", "stationId", "stationProfileSha256", "controlDescriptorSha256", "migrationPolicyRevision",
      "migrationSha256", "qcodesVersion", "qcodesSchemaSha256", "pythonExecutableSha256", "bindings",
    ], "Imported Station migration authority");
    if (
      authority.stationId !== draft.importSource.stationId ||
      authority.stationProfileSha256 !== draft.importSource.stationProfileSha256 ||
      authority.migrationPolicyRevision !== (packageAuthority
        ? "qdevbot.station-import-migration/2"
        : "qdevbot.station-import-migration/1") ||
      !/^[a-f0-9]{64}$/.test(authority.migrationSha256) ||
      !/^[a-f0-9]{64}$/.test(authority.qcodesSchemaSha256) ||
      !/^[a-f0-9]{64}$/.test(authority.pythonExecutableSha256) ||
      (authority.controlDescriptorSha256 !== null && !/^[a-f0-9]{64}$/.test(authority.controlDescriptorSha256)) ||
      typeof authority.qcodesVersion !== "string" || !authority.qcodesVersion ||
      !Array.isArray(authority.bindings)
    ) throw new Error("Imported Station migration authority is invalid.");
    const expectedInventory = [...draft.importSource.instruments]
      .sort((left, right) => left.name.localeCompare(right.name));
    const bindings = [...authority.bindings].sort((left, right) => left.instrumentName.localeCompare(right.instrumentName));
    if (bindings.length !== expectedInventory.length || model.instruments.length !== expectedInventory.length) {
      throw new Error("Imported Station migration must preserve every source instrument.");
    }
    const modelByName = new Map(model.instruments.map((instrument) => [instrument.name, instrument]));
    for (let index = 0; index < expectedInventory.length; index += 1) {
      const expected = expectedInventory[index]!;
      const binding = bindings[index]!;
      const installedPackageBinding = "artifactKind" in binding && binding.artifactKind === "installed-package";
      exactKeys(binding as unknown as Record<string, unknown>, installedPackageBinding
        ? [
            "artifactKind", "instrumentName", "importedDriverType", "attachmentId", "driverRevisionId", "authoritySha256",
            "reviewId", "reviewedDigest", "capabilityInventoryId", "capabilityReviewId",
            "reviewedParameterPathsSha256", "structuredModelSha256", "capabilityContextSha256",
          ]
        : packageAuthority
          ? ["artifactKind", "instrumentName", "importedDriverType", "attachmentId", "driverRevisionId", "sourceSha256", "reviewId", "reviewedDigest"]
          : ["instrumentName", "importedDriverType", "attachmentId", "driverRevisionId", "sourceSha256", "reviewId", "reviewedDigest"],
      "Imported Station driver binding");
      if (
        binding.instrumentName !== expected.name || binding.importedDriverType !== expected.driverType ||
        !UUID_PATTERN.test(binding.attachmentId) || !/^[a-f0-9]{64}$/.test(binding.driverRevisionId) ||
        !UUID_PATTERN.test(binding.reviewId) ||
        !/^[a-f0-9]{64}$/.test(binding.reviewedDigest)
      ) throw new Error("Imported Station driver binding is invalid or incomplete.");
      if (installedPackageBinding) {
        if (
          !/^[a-f0-9]{64}$/.test(binding.authoritySha256) ||
          !/^[a-f0-9]{64}$/.test(binding.capabilityInventoryId ?? "") ||
          !/^[a-f0-9]{64}$/.test(binding.capabilityReviewId ?? "") ||
          !/^[a-f0-9]{64}$/.test(binding.reviewedParameterPathsSha256 ?? "") ||
          !/^[a-f0-9]{64}$/.test(binding.structuredModelSha256 ?? "") ||
          !/^[a-f0-9]{64}$/.test(binding.capabilityContextSha256 ?? "") ||
          binding.structuredModelSha256 !== sha256(canonicalJson(model))
        ) {
          throw new Error("Imported Station package binding is invalid or incomplete.");
        }
        const attachment = (draft.installedPackageDriverAttachments ?? []).find((candidate) => candidate.attachmentId === binding.attachmentId);
        const driver = attachment ? this.readInstalledPackageDriver(attachment.driverRevisionId) : null;
        const review = attachment ? this.readInstalledPackageReview(attachment.reviewId) : null;
        if (
          !attachment || !driver || !review || attachment.driverRevisionId !== binding.driverRevisionId ||
          attachment.reviewId !== binding.reviewId || driver.authoritySha256 !== binding.authoritySha256 ||
          review.reviewedDigest !== binding.reviewedDigest ||
          driver.authority.importedDriverType !== binding.importedDriverType ||
          modelByName.get(binding.instrumentName)?.driverRevisionId !== binding.driverRevisionId ||
          !this.installedPackageCapabilityVerifier?.({
            binding,
            model,
            runtimeFingerprintHash: driver.authority.runtimeFingerprintHash,
            draftId: draft.draftId,
            draftRevision: draft.revision,
          })
        ) throw new Error("Imported Station package binding no longer matches its exact reviewed attachment.");
        continue;
      }
      if (!("sourceSha256" in binding) || !/^[a-f0-9]{64}$/.test(binding.sourceSha256)) {
        throw new Error("Imported Station source binding is invalid or incomplete.");
      }
      if (packageAuthority && (!("artifactKind" in binding) || binding.artifactKind !== "source")) {
        throw new Error("Imported Station source binding is missing its explicit artifact kind.");
      }
      const attachment = draft.driverAttachments.find((candidate) => candidate.attachmentId === binding.attachmentId);
      const review = attachment?.reviewId ? this.readReview(attachment.reviewId) : null;
      const driver = attachment ? this.readDriver(attachment.driverRevisionId) : null;
      if (
        !attachment || !review || !driver || attachment.driverRevisionId !== binding.driverRevisionId ||
        attachment.reviewId !== binding.reviewId || review.reviewedDigest !== binding.reviewedDigest ||
        driver.sourceSha256 !== binding.sourceSha256 ||
        `${driver.moduleName}.${driver.className}` !== binding.importedDriverType ||
        modelByName.get(binding.instrumentName)?.driverRevisionId !== binding.driverRevisionId
      ) throw new Error("Imported Station driver binding no longer matches its exact reviewed attachment.");
    }
  }

  withProfileCandidateLock<T>(
    draftId: string,
    expectedDraftRevision: number,
    expectedCandidateSha256: string,
    operation: (authority: {
      draft: DesktopStationAssistantDraft;
      candidate: DesktopStationAssistantProfileCandidate;
    }) => T,
  ): T {
    const release = this.acquireDraftLock(draftId);
    try {
      const draft = this.presentDraft(this.requireDraft(draftId));
      if (draft.revision !== expectedDraftRevision) throw new Error("Station draft changed; reload it before continuing.");
      const candidate = this.readProfileCandidate(draftId);
      if (
        !candidate || candidate.draftRevision !== draft.revision ||
        candidate.candidateSha256 !== expectedCandidateSha256
      ) throw new Error("Station profile candidate changed; create a new preview.");
      return operation({ draft, candidate: structuredClone(candidate) });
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
    const current = this.getDraft(input.draftId);
    if (current.revision !== input.expectedRevision) throw new Error("Station draft changed; reload it before staging a driver.");
    if (current.driverAttachments.length > 1) {
      throw new Error("This Station draft has multiple drivers; use the attachment stage RPC with an explicit target.");
    }
    const result = await this.stageDriverAttachment({
      ...input,
      target: current.driverAttachments[0]
        ? {
            kind: "replace" as const,
            attachmentId: current.driverAttachments[0].attachmentId,
            expectedDriverRevisionId: current.driverAttachments[0].driverRevisionId,
          }
        : { kind: "add" as const },
    });
    return { draft: result.draft, driver: result.driver };
  }

  async stageDriverAttachment(input: {
    draftId: string;
    expectedRevision: number;
    target:
      | { kind: "add" }
      | { kind: "replace"; attachmentId: string; expectedDriverRevisionId: string };
    sourceOrigin: DesktopStationDriverSourceOrigin;
    sourceFileName: string;
    source: string;
    moduleName: string;
    className: string;
    dependencies: string[];
    evidence: DesktopStationDriverEvidence;
  }): Promise<{
    draft: DesktopStationAssistantDraft;
    attachment: DesktopStationDriverAttachment;
    driver: DesktopStationDriverRevisionWithSource;
  }> {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedRevision", "target", "sourceOrigin", "sourceFileName", "source", "moduleName", "className",
      "dependencies", "evidence",
    ], "Driver attachment stage request");
    const release = this.acquireDraftLock(input.draftId);
    try {
      const initialDraft = this.requireDraft(input.draftId);
      if (input.expectedRevision !== initialDraft.revision) throw new Error("Station draft changed; reload it before staging a driver.");
      if (!input.target || typeof input.target !== "object" || Array.isArray(input.target)) throw new Error("Driver attachment target is invalid.");
      const target = input.target;
      if (target.kind === "add") {
        exactKeys(target as unknown as Record<string, unknown>, ["kind"], "Driver attachment add target");
      } else if (target.kind === "replace") {
        exactKeys(target as unknown as Record<string, unknown>, ["kind", "attachmentId", "expectedDriverRevisionId"], "Driver attachment replace target");
        if (!UUID_PATTERN.test(target.attachmentId) || !/^[a-f0-9]{64}$/.test(target.expectedDriverRevisionId)) {
          throw new Error("Driver attachment replacement identity is invalid.");
        }
        const existing = initialDraft.driverAttachments.find((attachment) => attachment.attachmentId === target.attachmentId);
        if (!existing || existing.driverRevisionId !== target.expectedDriverRevisionId) {
          throw new Error("The targeted Station driver attachment changed; reload the draft.");
        }
      } else {
        throw new Error("Driver attachment target is invalid.");
      }
      if (!(["imported", "generated", "labview-wrapper"] as unknown[]).includes(input.sourceOrigin)) {
        throw new Error("Driver source origin is invalid.");
      }
      if (input.sourceOrigin === "labview-wrapper" && input.evidence.transport !== "labview-wrapper") {
        throw new Error("A LabVIEW wrapper driver requires labview-wrapper transport evidence.");
      }
      const moduleName = boundedText(input.moduleName, "Driver module name");
      const className = boundedText(input.className, "Driver class name");
      if (!PYTHON_MODULE_PATTERN.test(moduleName) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(className)) {
        throw new Error("Driver module must be a Python module path and class must be a Python identifier.");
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
      const replacedAttachmentId = target.kind === "replace" ? target.attachmentId : undefined;
      const duplicate = initialDraft.driverAttachments.find((attachment) => (
        attachment.driverRevisionId === driverRevisionId && attachment.attachmentId !== replacedAttachmentId
      ));
      if (duplicate && target.kind === "replace") {
        throw new Error("This immutable driver revision is already attached to the Station draft.");
      }
      const moduleCollision = initialDraft.driverAttachments.find((attachment) => {
        if (attachment.attachmentId === replacedAttachmentId) return false;
        return attachment.driverRevisionId !== driverRevisionId && this.readDriver(attachment.driverRevisionId).moduleName === moduleName;
      });
      if (moduleCollision) {
        throw new Error("A different immutable driver with the same Python module name is already attached to the Station draft.");
      }
      if (target.kind === "add" && !duplicate && initialDraft.driverAttachments.length >= 64) {
        throw new Error("A Station draft supports at most 64 driver attachments.");
      }
      const persistedDriver = this.persistDriver(driver);
      if (duplicate) {
        this.appendAudit(initialDraft.draftId, "driver.stage.reused", {
          draftRevision: initialDraft.revision,
          attachmentId: duplicate.attachmentId,
          driverRevisionId,
          sourceSha256,
          userDriverCodeExecuted: false,
        });
        const draft = this.presentDraft(initialDraft);
        return {
          draft,
          attachment: structuredClone(draft.driverAttachments.find((attachment) => attachment.attachmentId === duplicate.attachmentId)!),
          driver: structuredClone(persistedDriver),
        };
      }

      const current = this.requireDraft(input.draftId);
      if (current.revision !== input.expectedRevision) throw new Error("Station draft changed while the driver was scanned; reload it.");
      const currentTarget = target.kind === "replace"
        ? current.driverAttachments.find((attachment) => attachment.attachmentId === target.attachmentId)
        : undefined;
      if (target.kind === "replace" && (!currentTarget || currentTarget.driverRevisionId !== target.expectedDriverRevisionId)) {
        throw new Error("The targeted Station driver attachment changed while the driver was scanned; reload it.");
      }
      if (currentTarget?.driverRevisionId === driverRevisionId) {
        this.appendAudit(current.draftId, "driver.stage.reused", {
          draftRevision: current.revision,
          attachmentId: currentTarget.attachmentId,
          driverRevisionId,
          sourceSha256,
          userDriverCodeExecuted: false,
        });
        const draft = this.presentDraft(current);
        return {
          draft,
          attachment: structuredClone(draft.driverAttachments.find((attachment) => attachment.attachmentId === currentTarget.attachmentId)!),
          driver: structuredClone(persistedDriver),
        };
      }
      const attachmentId = currentTarget?.attachmentId ?? randomUUID();
      const nextAttachment: StoredStationDriverAttachmentV2 = { attachmentId, driverRevisionId };
      const driverAttachments = target.kind === "add"
        ? [...current.driverAttachments, nextAttachment]
        : current.driverAttachments.map((attachment) => attachment.attachmentId === attachmentId ? nextAttachment : attachment);
      const updated: StoredStationAssistantDraftV2 = {
        ...current,
        driverAttachments,
        revision: current.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      this.commitDraft(current, updated, "driver.staged", {
        draftRevision: updated.revision,
        attachmentId,
        driverRevisionId,
        sourceSha256,
        targetKind: target.kind,
        userDriverCodeExecuted: false,
      });
      const draft = this.presentDraft(updated);
      return {
        draft,
        attachment: structuredClone(draft.driverAttachments.find((attachment) => attachment.attachmentId === attachmentId)!),
        driver: structuredClone(persistedDriver),
      };
    } finally {
      release();
    }
  }

  detachDriverAttachment(input: {
    draftId: string;
    expectedRevision: number;
    attachmentId: string;
    expectedDriverRevisionId: string;
  }): DesktopStationAssistantDraft {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedRevision", "attachmentId", "expectedDriverRevisionId",
    ], "Driver attachment detach request");
    if (!UUID_PATTERN.test(input.attachmentId) || !/^[a-f0-9]{64}$/.test(input.expectedDriverRevisionId)) {
      throw new Error("Driver attachment identity is invalid.");
    }
    const release = this.acquireDraftLock(input.draftId);
    try {
      const draft = this.requireDraft(input.draftId);
      if (draft.revision !== input.expectedRevision) throw new Error("Station draft changed; reload it before detaching a driver.");
      const attachment = draft.driverAttachments.find((candidate) => candidate.attachmentId === input.attachmentId);
      if (!attachment || attachment.driverRevisionId !== input.expectedDriverRevisionId) {
        throw new Error("The targeted Station driver attachment changed; reload the draft.");
      }
      const updated: StoredStationAssistantDraftV2 = {
        ...draft,
        driverAttachments: draft.driverAttachments.filter((candidate) => candidate.attachmentId !== input.attachmentId),
        revision: draft.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      this.commitDraft(draft, updated, "driver.detached", {
        draftRevision: updated.revision,
        attachmentId: input.attachmentId,
        driverRevisionId: input.expectedDriverRevisionId,
      });
      return this.presentDraft(updated);
    } finally {
      release();
    }
  }

  confirmDriverReview(input: {
    draftId: string;
    expectedRevision: number;
    attachmentId?: string;
    driverRevisionId: string;
    sourceSha256: string;
    reviewedDigest: string;
    policyRevision: typeof DRIVER_REVIEW_POLICY_REVISION;
    confirmed: boolean;
  }): DesktopStationAssistantDraft {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedRevision", "attachmentId", "driverRevisionId", "sourceSha256", "reviewedDigest", "policyRevision", "confirmed",
    ], "Driver review confirmation request");
    if (input.confirmed !== true) throw new Error("Explicit source review confirmation is required.");
    const release = this.acquireDraftLock(input.draftId);
    try {
      const draft = this.requireDraft(input.draftId);
      if (draft.revision !== input.expectedRevision) throw new Error("Station draft changed; reload it before confirming review.");
      if (input.attachmentId !== undefined && !UUID_PATTERN.test(input.attachmentId)) throw new Error("Station driver attachment ID is invalid.");
      if (input.attachmentId === undefined && draft.driverAttachments.length !== 1) {
        throw new Error("An explicit attachmentId is required unless the Station draft has exactly one driver.");
      }
      const attachment = input.attachmentId
        ? draft.driverAttachments.find((candidate) => candidate.attachmentId === input.attachmentId)
        : draft.driverAttachments[0];
      if (!attachment || attachment.driverRevisionId !== input.driverRevisionId) {
        throw new Error("The reviewed driver is no longer attached to this Station draft.");
      }
      const driver = this.readDriver(input.driverRevisionId);
      if (driver.requiresRestageForCapabilities) {
        throw new Error("This legacy driver must be explicitly re-staged under the current static-scan policy before review.");
      }
      if (driver.sourceSha256 !== input.sourceSha256) throw new Error("Driver source changed after review; review the current hash again.");
      if (driver.reviewedDigest !== input.reviewedDigest || input.policyRevision !== DRIVER_REVIEW_POLICY_REVISION) {
        throw new Error("Driver review digest or review policy changed; review the current evidence and source again.");
      }
      const review: DesktopStationDriverReview = {
        schemaVersion: "qdevbot.driver-review/2",
        draftId: draft.draftId,
        attachmentId: attachment.attachmentId,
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
      const updated: StoredStationAssistantDraftV2 = {
        ...draft,
        driverAttachments: draft.driverAttachments.map((candidate) => candidate.attachmentId === attachment.attachmentId
          ? { ...candidate, reviewId: review.reviewId }
          : candidate),
        revision: draft.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      this.commitDraft(draft, updated, "driver.review.confirmed", {
        draftRevision: updated.revision,
        attachmentId: attachment.attachmentId,
        driverRevisionId: review.driverRevisionId,
        sourceSha256: review.sourceSha256,
        reviewedDigest: review.reviewedDigest,
        reviewId: review.reviewId,
      });
      return this.presentDraft(updated);
    } finally {
      release();
    }
  }

  resolveReviewedStaticCapabilities(input: {
    draftId: string;
    expectedRevision: number;
    driverRevisionIds: string[];
  }): DesktopReviewedStaticDriverCapability[] {
    exactKeys(input as unknown as Record<string, unknown>, ["draftId", "expectedRevision", "driverRevisionIds"], "Reviewed driver capability request");
    if (
      !Array.isArray(input.driverRevisionIds) || input.driverRevisionIds.length < 1 || input.driverRevisionIds.length > 64 ||
      input.driverRevisionIds.some((revisionId) => !/^[a-f0-9]{64}$/.test(revisionId)) ||
      new Set(input.driverRevisionIds).size !== input.driverRevisionIds.length
    ) throw new Error("Reviewed driver capability request is invalid.");
    const release = this.acquireDraftLock(input.draftId);
    try {
      const draft = this.requireDraft(input.draftId);
      if (draft.revision !== input.expectedRevision) throw new Error("Station draft changed; reload it before resolving driver capabilities.");
      const moduleBindings = new Map<string, string>();
      const presentedAttachments = this.presentDraft(draft).driverAttachments;
      return input.driverRevisionIds.map((driverRevisionId) => {
        const storedAttachment = draft.driverAttachments.find((attachment) => attachment.driverRevisionId === driverRevisionId);
        if (!storedAttachment) throw new Error("Station model references a driver revision that is not attached to the draft.");
        if (!storedAttachment.reviewId) throw new Error("Station driver source review is required before capability resolution.");
        const driver = this.readDriver(driverRevisionId);
        const review = this.readReview(storedAttachment.reviewId);
        if (review.schemaVersion !== "qdevbot.driver-review/2") {
          throw new Error("Legacy driver review must be explicitly reconfirmed for this attachment before capability resolution.");
        }
        if (driver.requiresRestageForCapabilities || driver.staticScanPolicyRevision !== DRIVER_STATIC_SCAN_POLICY_REVISION) {
          throw new Error("Legacy driver must be explicitly re-staged before capability resolution.");
        }
        const scan = driver.staticScan;
        if (scan.constructorState !== "declared") {
          throw new Error("Driver constructor is inherited and cannot be treated as a reviewed static capability.");
        }
        if (scan.requiredPositionalOnlyArguments.length > 0) {
          throw new Error("Driver has required positional-only constructor arguments that QCoDeS Station cannot supply.");
        }
        if (!scan.keywordConstructorArguments.includes("name")) {
          throw new Error("Driver must explicitly accept the QCoDeS Station instrument name as a keyword argument.");
        }
        if (scan.parameterHints.some((path) => !/^(?:\w+(?:\[\d+\])*)(?:\.\w+(?:\[\d+\])*)*$/.test(path))) {
          throw new Error("Driver static parameter evidence contains an unsupported parameter path.");
        }
        const previousModuleRevision = moduleBindings.get(driver.moduleName);
        if (previousModuleRevision && previousModuleRevision !== driverRevisionId) {
          throw new Error("Station references different immutable drivers with the same Python module name.");
        }
        moduleBindings.set(driver.moduleName, driverRevisionId);
        const excludedInitKeys = new Set(["name", "address", "port"]);
        const allowedInitKeys = scan.keywordConstructorArguments.filter((name) => !excludedInitKeys.has(name)).sort();
        const requiredInitKeys = scan.requiredKeywordConstructorArguments.filter((name) => !excludedInitKeys.has(name)).sort();
        const allowsAddress = scan.keywordConstructorArguments.includes("address");
        const requiresAddress = scan.requiredKeywordConstructorArguments.includes("address");
        const allowsPort = scan.keywordConstructorArguments.includes("port");
        const requiresPort = scan.requiredKeywordConstructorArguments.includes("port");
        const reservedAliasNames = [...new Set([...RESERVED_QCODES_ALIAS_NAMES, ...scan.publicMethods])].sort();
        const capabilityIdentity = {
          policyRevision: STATIC_CAPABILITY_POLICY_REVISION,
          driverRevisionId,
          staticScanPolicyRevision: driver.staticScanPolicyRevision,
          staticScanSha256: driver.staticScanSha256,
          reviewPolicyRevision: review.policyRevision,
          reviewedDigest: review.reviewedDigest,
          moduleName: driver.moduleName,
          className: driver.className,
          allowedInitKeys,
          requiredInitKeys,
          allowsAddress,
          requiresAddress,
          allowsPort,
          requiresPort,
          allowedParameterPaths: [...scan.parameterHints].sort(),
          reservedAliasNames,
        };
        const binding: DesktopStationYamlResolvedDriver = {
          driverRevisionId,
          capabilityRevisionId: sha256(canonicalJson(capabilityIdentity)),
          moduleName: driver.moduleName,
          className: driver.className,
          allowedInitKeys,
          requiredInitKeys,
          allowsAddress,
          requiresAddress,
          allowsPort,
          requiresPort,
          allowedParameterPaths: [...scan.parameterHints].sort(),
          reservedAliasNames,
          capabilityEvidence: "reviewed-static",
          runtimeVerified: false,
        };
        const attachment = presentedAttachments.find((candidate) => candidate.attachmentId === storedAttachment.attachmentId)!;
        return {
          attachment: structuredClone(attachment),
          driver: structuredClone(driver),
          review: structuredClone(review),
          binding,
        };
      });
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

  private withWindowsProfileCandidateDirectory<T>(
    draftId: string,
    operation: (directory: WindowsPinnedDirectory, name: string) => T,
  ): T {
    if (!UUID_PATTERN.test(draftId)) throw new Error("Station draft ID is invalid.");
    let directory: WindowsPinnedDirectory | null = null;
    try {
      directory = WindowsPinnedDirectory.open(this.candidatesPath);
      const status = directory.status();
      const named = lstatSync(this.candidatesPath);
      if (
        status.identity !== this.candidatesDirectoryIdentity.windowsIdentity || !named.isDirectory() || named.isSymbolicLink() ||
        isGroupOrWorldAccessible(named, this.candidatesPath) || !hasCurrentUserOwnership(named, this.candidatesPath)
      ) throw new Error("Station profile candidate directory is unavailable or unsafe.");
      return operation(directory, `${draftId}.json`);
    } catch (error) {
      if (error instanceof Error && /Station profile candidate/.test(error.message)) throw error;
      throw new Error("Station profile candidate directory is unavailable or unsafe.", { cause: error });
    } finally {
      directory?.close();
    }
  }

  private withProfileCandidateDirectory<T>(draftId: string, operation: (directoryDescriptor: number, name: string) => T): T {
    if (!UUID_PATTERN.test(draftId)) throw new Error("Station draft ID is invalid.");
    let directoryDescriptor: number | null = null;
    try {
      directoryDescriptor = openNoFollowSync(this.candidatesPath, constants.O_RDONLY | constants.O_DIRECTORY,);
      const status = fstatSync(directoryDescriptor);
      if (
        !status.isDirectory() || status.dev !== this.candidatesDirectoryIdentity.dev ||
        status.ino !== this.candidatesDirectoryIdentity.ino || isGroupOrWorldAccessible(status) ||
        (typeof process.getuid === "function" && status.uid !== process.getuid())
      ) throw new Error("Station profile candidate directory is unavailable or unsafe.");
      return operation(directoryDescriptor, `${draftId}.json`);
    } catch (error) {
      if (error instanceof Error && /Station profile candidate/.test(error.message)) throw error;
      throw new Error("Station profile candidate directory is unavailable or unsafe.");
    } finally {
      if (directoryDescriptor !== null) closeSync(directoryDescriptor);
    }
  }

  private openProfileCandidateAt(directoryDescriptor: number, name: string): number | null {
    const descriptor = getPosixAtApi().openAt(
      directoryDescriptor,
      name,
      constants.O_RDONLY | constants.O_NOFOLLOW,
      0,
    );
    if (descriptor >= 0) return descriptor;
    if (koffi.errno() === POSIX_ENOENT) return null;
    throw new Error("Station profile candidate is unavailable or unsafe.");
  }

  private parseProfileCandidate(draftId: string, bytes: Buffer): DesktopStationAssistantProfileCandidate {
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new Error("Station profile candidate is corrupt.");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Station profile candidate is corrupt.");
    const candidate = value as DesktopStationAssistantProfileCandidate;
    const isV2 = candidate.schemaVersion === "qdevbot.station-assistant-candidate/2";
    exactKeys(candidate as unknown as Record<string, unknown>, isV2
      ? ["schemaVersion", "draftId", "draftRevision", "candidateRevision", "model", "controlDescriptor", "importAuthority", "candidateSha256", "updatedAt"]
      : ["schemaVersion", "draftId", "draftRevision", "candidateRevision", "model", "controlDescriptor", "candidateSha256", "updatedAt"],
    "Station profile candidate");
    const authority = {
      schemaVersion: candidate.schemaVersion,
      draftId: candidate.draftId,
      draftRevision: candidate.draftRevision,
      candidateRevision: candidate.candidateRevision,
      model: candidate.model,
      controlDescriptor: candidate.controlDescriptor,
      ...(isV2 ? { importAuthority: candidate.importAuthority } : {}),
      updatedAt: candidate.updatedAt,
    };
    if (
      (candidate.schemaVersion !== "qdevbot.station-assistant-candidate/1" && !isV2) || candidate.draftId !== draftId ||
      !Number.isInteger(candidate.draftRevision) || candidate.draftRevision < 1 ||
      !Number.isInteger(candidate.candidateRevision) || candidate.candidateRevision < 1 ||
      !/^[a-f0-9]{64}$/.test(candidate.candidateSha256) ||
      typeof candidate.updatedAt !== "string" || !Number.isFinite(Date.parse(candidate.updatedAt)) ||
      candidate.candidateSha256 !== sha256(canonicalJson(authority))
    ) throw new Error("Station profile candidate is corrupt.");
    profileCandidateDriverRevisionIds(candidate.model);
    if (candidate.controlDescriptor !== null && (
      !candidate.controlDescriptor || typeof candidate.controlDescriptor !== "object" || Array.isArray(candidate.controlDescriptor)
    )) throw new Error("Station profile candidate is corrupt.");
    if (isV2 && candidate.importAuthority !== null && (
      !candidate.importAuthority || typeof candidate.importAuthority !== "object" || Array.isArray(candidate.importAuthority)
    )) throw new Error("Station profile candidate is corrupt.");
    return candidate;
  }

  private readWindowsProfileCandidate(draftId: string): DesktopStationAssistantProfileCandidate | null {
    return this.withWindowsProfileCandidateDirectory(draftId, (directory, name) => {
      const file = directory.openExistingFile(name);
      if (file === null) return null;
      try {
        const before = file.status();
        const path = join(this.candidatesPath, name);
        const named = lstatSync(path);
        if (
          before.numberOfLinks !== 1 || before.size < 1 || before.size > MAX_PROFILE_CANDIDATE_BYTES ||
          isGroupOrWorldAccessible(named, path) || !hasCurrentUserOwnership(named, path)
        ) throw new Error("Station profile candidate is unsafe or corrupt.");
        const bytes = file.readBytes(MAX_PROFILE_CANDIDATE_BYTES);
        file.assertUnchanged(before);
        const current = directory.openExistingFile(name);
        if (current === null) throw new Error("Station profile candidate changed while it was being read.");
        try {
          if (!sameWindowsFileIdentity(current.status(), before)) {
            throw new Error("Station profile candidate changed while it was being read.");
          }
        } finally {
          current.close();
        }
        return this.parseProfileCandidate(draftId, bytes);
      } finally {
        file.close();
      }
    });
  }

  private readProfileCandidate(draftId: string): DesktopStationAssistantProfileCandidate | null {
    if (process.platform === "win32") return this.readWindowsProfileCandidate(draftId);
    return this.withProfileCandidateDirectory(draftId, (directoryDescriptor, name) => {
      const descriptor = this.openProfileCandidateAt(directoryDescriptor, name);
      if (descriptor === null) return null;
      try {
        const before = fstatSync(descriptor);
        if (
          !before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > MAX_PROFILE_CANDIDATE_BYTES ||
          isGroupOrWorldAccessible(before) || !hasCurrentUserOwnership(before)
        ) throw new Error("Station profile candidate is unsafe or corrupt.");
        const buffer = Buffer.alloc(before.size + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const count = readSync(descriptor, buffer, offset, buffer.length - offset, offset);
          if (count === 0) break;
          offset += count;
        }
        const after = fstatSync(descriptor);
        if (
          offset !== before.size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino ||
          after.nlink !== before.nlink || after.mode !== before.mode || after.uid !== before.uid ||
          after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
        ) throw new Error("Station profile candidate changed while it was being read.");
        return this.parseProfileCandidate(draftId, buffer.subarray(0, offset));
      } finally {
        closeSync(descriptor);
      }
    });
  }

  private writeWindowsProfileCandidate(draftId: string, contents: string): void {
    this.withWindowsProfileCandidateDirectory(draftId, (directory, name) => {
      const path = join(this.candidatesPath, name);
      const existing = directory.openExistingFile(name);
      if (existing !== null) {
        try {
          const status = existing.status();
          const named = lstatSync(path);
          if (
            status.numberOfLinks !== 1 || isGroupOrWorldAccessible(named, path) ||
            !hasCurrentUserOwnership(named, path)
          ) throw new Error("Station profile candidate is unavailable or unsafe.");
        } finally {
          existing.close();
        }
      }

      const temporaryName = `.${draftId}.${randomUUID()}.tmp`;
      const temporaryPath = join(this.candidatesPath, temporaryName);
      let temporary: WindowsFileHandle | null = directory.createFile(temporaryName);
      if (temporary === null) throw new Error("Station profile candidate could not be stored safely.");
      let renamed = false;
      let publishedStatus: WindowsHandleStatus | undefined;
      try {
        temporary.lockExclusive();
        applyPrivateMode(temporaryPath, 0o600);
        temporary.replaceContents(contents);
        if (!temporary.rename(name, true)) throw new Error("Station profile candidate could not be stored safely.");

        publishedStatus = temporary.status();
        const named = lstatSync(path);
        if (
          publishedStatus.numberOfLinks !== 1 || isGroupOrWorldAccessible(named, path) ||
          !hasCurrentUserOwnership(named, path)
        ) throw new Error("Station profile candidate could not be validated after storage.");
        renamed = true;
      } finally {
        if (!renamed) {
          try {
            temporary.removeOnClose();
          } catch {
            // Preserve the original storage failure; the private directory is
            // left fail-closed if Windows refuses cleanup of the open handle.
          }
        }
        temporary.close();
        temporary = null;
      }

      const published = directory.openExistingFile(name);
      if (published === null || publishedStatus === undefined) {
        published?.close();
        throw new Error("Station profile candidate could not be validated after storage.");
      }
      try {
        const named = lstatSync(path);
        if (
          !sameWindowsFileIdentity(published.status(), publishedStatus) ||
          isGroupOrWorldAccessible(named, path) || !hasCurrentUserOwnership(named, path)
        ) throw new Error("Station profile candidate could not be validated after storage.");
      } finally {
        published.close();
      }
    });
  }

  private writeProfileCandidate(draftId: string, contents: string): void {
    const bytes = Buffer.byteLength(contents, "utf8");
    if (bytes < 1 || bytes > MAX_PROFILE_CANDIDATE_BYTES) {
      throw new Error("Station profile candidate is too large.");
    }
    if (process.platform === "win32") {
      this.writeWindowsProfileCandidate(draftId, contents);
      return;
    }
    this.withProfileCandidateDirectory(draftId, (directoryDescriptor, name) => {
      // Refuse an already-unsafe entry. renameat never follows a replacement
      // symlink, so a swap after this check is replaced rather than traversed.
      const existingDescriptor = this.openProfileCandidateAt(directoryDescriptor, name);
      if (existingDescriptor !== null) {
        try {
          const existing = fstatSync(existingDescriptor);
          if (
            !existing.isFile() || existing.nlink !== 1 || isGroupOrWorldAccessible(existing) ||
            (typeof process.getuid === "function" && existing.uid !== process.getuid())
          ) throw new Error("Station profile candidate is unavailable or unsafe.");
        } finally {
          closeSync(existingDescriptor);
        }
      }

      const api = getPosixAtApi();
      const temporaryName = `.${draftId}.${randomUUID()}.tmp`;
      let temporaryDescriptor: number | null = api.openAt(
        directoryDescriptor,
        temporaryName,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      if (temporaryDescriptor < 0) {
        temporaryDescriptor = null;
        throw new Error("Station profile candidate could not be stored safely.");
      }
      let renamed = false;
      try {
        fchmodSync(temporaryDescriptor, 0o600);
        writeFileSync(temporaryDescriptor, contents, "utf8");
        fsyncSync(temporaryDescriptor);
        closeSync(temporaryDescriptor);
        temporaryDescriptor = null;
        if (api.renameAt(directoryDescriptor, temporaryName, directoryDescriptor, name) !== 0) {
          throw new Error("Station profile candidate could not be stored safely.");
        }
        renamed = true;
        fsyncSync(directoryDescriptor);
      } finally {
        if (temporaryDescriptor !== null) closeSync(temporaryDescriptor);
        if (!renamed) api.unlinkAt(directoryDescriptor, temporaryName, 0);
      }
    });
  }

  private requireDraft(draftId: string): StoredStationAssistantDraftV2 {
    const path = this.draftPath(draftId);
    this.recoverDraftTransaction(draftId);
    if (!existsSync(path)) throw new Error(`Unknown Station Assistant draft: ${draftId}`);
    const status = lstatSync(path);
    if (!status.isFile() || status.isSymbolicLink() || status.size > 128 * 1024) {
      throw new Error("Station Assistant draft storage is unsafe.");
    }
    const rawDraft = parseDraft(path, draftId);
    if (!("schemaVersion" in rawDraft) && rawDraft.driverReview) {
      const storedLegacyReview = this.readReview(rawDraft.driverReview.reviewId);
      if (canonicalJson(storedLegacyReview) !== canonicalJson(rawDraft.driverReview)) {
        throw new Error("Station driver review reference does not match its immutable review object.");
      }
    }
    const draft = normalizeStoredDraft(rawDraft);
    for (const attachment of draft.driverAttachments) {
      const driver = this.readDriver(attachment.driverRevisionId);
      if (!attachment.reviewId) continue;
      const storedReview = this.readReview(attachment.reviewId);
      if (
        storedReview.driverRevisionId !== driver.driverRevisionId ||
        storedReview.sourceSha256 !== driver.sourceSha256 || storedReview.reviewedDigest !== driver.reviewedDigest ||
        storedReview.policyRevision !== driver.reviewPolicyRevision ||
        (storedReview.schemaVersion === "qdevbot.driver-review/2" && (
          storedReview.draftId !== draft.draftId || storedReview.attachmentId !== attachment.attachmentId
        ))
      ) throw new Error("Station driver review no longer matches its attachment and staged driver.");
    }
    for (const attachment of draft.installedPackageDriverAttachments ?? []) {
      const driver = this.readInstalledPackageDriver(attachment.driverRevisionId);
      const review = this.readInstalledPackageReview(attachment.reviewId);
      if (
        review.draftId !== draft.draftId || review.attachmentId !== attachment.attachmentId ||
        review.driverRevisionId !== driver.driverRevisionId || review.authoritySha256 !== driver.authoritySha256 ||
        review.reviewedDigest !== driver.reviewedDigest
      ) throw new Error("Installed package driver review no longer matches its attachment and immutable authority.");
    }
    return draft;
  }

  private presentDraft(draft: StoredStationAssistantDraftV2): DesktopStationAssistantDraft {
    const driverAttachments: DesktopStationDriverAttachment[] = draft.driverAttachments.map((attachment) => {
      const driverReview = attachment.reviewId ? this.readReview(attachment.reviewId) : undefined;
      return {
        attachmentId: attachment.attachmentId,
        driverRevisionId: attachment.driverRevisionId,
        ...(driverReview ? { driverReview: structuredClone(driverReview) } : {}),
        reviewStatus: !driverReview
          ? "missing"
          : driverReview.schemaVersion === "qdevbot.driver-review/2"
            ? "confirmed"
            : "legacy-reconfirmation-required",
      };
    });
    const singular = driverAttachments.length === 1 ? driverAttachments[0] : undefined;
    const installedPackageDriverAttachments: DesktopInstalledPackageDriverAttachment[] =
      (draft.installedPackageDriverAttachments ?? []).map((attachment) => ({
        artifactKind: "installed-package",
        attachmentId: attachment.attachmentId,
        driverRevisionId: attachment.driverRevisionId,
        driver: this.readInstalledPackageDriver(attachment.driverRevisionId),
        driverReview: this.readInstalledPackageReview(attachment.reviewId),
        reviewStatus: "confirmed",
      }));
    return {
      schemaVersion: draft.schemaVersion,
      draftId: draft.draftId,
      revision: draft.revision,
      name: draft.name,
      ...(draft.importSource ? { importSource: structuredClone(draft.importSource) } : {}),
      driverAttachments,
      installedPackageDriverAttachments,
      ...(singular ? { driverRevisionId: singular.driverRevisionId } : {}),
      ...(singular?.driverReview ? { driverReview: structuredClone(singular.driverReview) } : {}),
      createdAt: draft.createdAt,
      updatedAt: draft.updatedAt,
    };
  }

  private installedPackageDriverName(driverRevisionId: string): string {
    if (!/^[a-f0-9]{64}$/.test(driverRevisionId)) throw new Error("Installed package driver revision ID is invalid.");
    return `${driverRevisionId}.json`;
  }

  private withPackageDirectory<T>(
    path: string,
    identity: PackageDirectoryIdentity,
    label: string,
    operation: (directoryDescriptor: number) => T,
  ): T {
    let directoryDescriptor: number | null = null;
    try {
      directoryDescriptor = openNoFollowSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
    } catch {
      throw new Error(`${label} changed during installed package driver operation.`);
    }
    try {
      const status = fstatSync(directoryDescriptor);
      if (
        !status.isDirectory() || isGroupOrWorldAccessible(status) || status.dev !== identity.dev || status.ino !== identity.ino ||
        (typeof process.getuid === "function" && status.uid !== process.getuid())
      ) throw new Error(`${label} changed during installed package driver operation.`);
      return operation(directoryDescriptor);
    } finally {
      closeSync(directoryDescriptor);
    }
  }

  private withWindowsPackageDirectory<T>(
    path: string,
    identity: PackageDirectoryIdentity,
    label: string,
    operation: (directory: WindowsPinnedDirectory) => T,
  ): T {
    let directory: WindowsPinnedDirectory | null = null;
    try {
      directory = WindowsPinnedDirectory.open(path);
    } catch (error) {
      throw new Error(`${label} changed during installed package driver operation.`, { cause: error });
    }
    try {
      try {
        const status = directory.status();
        const named = lstatSync(path);
        if (
          !identity.windowsIdentity || status.identity !== identity.windowsIdentity || !status.directory || status.reparsePoint ||
          !named.isDirectory() || named.isSymbolicLink() || isGroupOrWorldAccessible(named, path) ||
          !hasCurrentUserOwnership(named, path)
        ) throw new Error("identity mismatch");
      } catch (error) {
        throw new Error(`${label} changed during installed package driver operation.`, { cause: error });
      }
      return operation(directory);
    } finally {
      directory?.close();
    }
  }

  private writeImmutablePackageObject(
    path: string,
    identity: PackageDirectoryIdentity,
    label: string,
    name: string,
    contents: string,
  ): boolean {
    if (process.platform === "win32") {
      return this.withWindowsPackageDirectory(path, identity, label, (directory) => (
        writeImmutableNoReplaceWindows(directory, path, name, contents)
      ));
    }
    return this.withPackageDirectory(path, identity, label, (directoryDescriptor) => (
      writeImmutableNoReplaceAt(directoryDescriptor, name, contents)
    ));
  }

  private assertPackageDirectory(path: string, identity: PackageDirectoryIdentity, label: string): void {
    if (process.platform === "win32") {
      this.withWindowsPackageDirectory(path, identity, label, () => undefined);
      return;
    }
    this.withPackageDirectory(path, identity, label, () => undefined);
  }

  private installedPackageReviewName(reviewId: string): string {
    if (!UUID_PATTERN.test(reviewId)) throw new Error("Installed package driver review ID is invalid.");
    return `${reviewId}.json`;
  }

  private readPackageJsonAt<T>(
    directoryDescriptor: number,
    name: string,
    maxBytes: number,
    label: string,
  ): T | null {
    const descriptor = openAtOrNull(directoryDescriptor, name, constants.O_RDONLY | constants.O_NOFOLLOW);
    if (descriptor === null) return null;
    try {
      let before = fstatSync(descriptor);
      if (before.nlink === 2) {
        const temporaryName = `.${name}.publish`;
        const temporaryDescriptor = openAtOrNull(directoryDescriptor, temporaryName, constants.O_RDONLY | constants.O_NOFOLLOW);
        if (temporaryDescriptor !== null) {
          try {
            const temporary = fstatSync(temporaryDescriptor);
            if (temporary.isFile() && sameFileIdentity(temporary, before)) {
              unlinkTemporaryAt(directoryDescriptor, temporaryName);
              fsyncSync(directoryDescriptor);
              before = fstatSync(descriptor);
            }
          } finally {
            closeSync(temporaryDescriptor);
          }
        }
      }
      if (
        !before.isFile() || before.nlink !== 1 || before.size < 1 || before.size > maxBytes ||
        isGroupOrWorldAccessible(before) || !hasCurrentUserOwnership(before)
      ) throw new Error(`${label} is unsafe or corrupt.`);
      const buffer = Buffer.alloc(before.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const count = readSync(descriptor, buffer, offset, buffer.length - offset, offset);
        if (count === 0) break;
        offset += count;
      }
      const after = fstatSync(descriptor);
      if (
        offset !== before.size || !sameFileIdentity(after, before) || after.size !== before.size ||
        after.nlink !== before.nlink || after.mode !== before.mode || after.uid !== before.uid ||
        after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs
      ) throw new Error(`${label} changed while it was being read.`);
      try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset))) as T;
      } catch {
        throw new Error(`${label} is corrupt.`);
      }
    } finally {
      closeSync(descriptor);
    }
  }

  private readWindowsPackageJson<T>(
    directory: WindowsPinnedDirectory,
    directoryPath: string,
    name: string,
    maxBytes: number,
    label: string,
  ): T | null {
    const probe = directory.openExistingFile(name, { shareWrite: true, shareDelete: true });
    if (probe === null) return null;
    let expected: WindowsHandleStatus;
    try {
      expected = probe.status();
      if (expected.numberOfLinks === 2) {
        const temporaryName = `.${name}.publish`;
        const temporary = directory.openExistingFile(temporaryName, {
          writable: true,
          shareWrite: false,
          shareDelete: true,
        });
        if (temporary !== null) {
          try {
            if (sameWindowsFileIdentity(temporary.status(), expected)) temporary.removeOnClose();
          } finally {
            temporary.close();
          }
          expected = probe.status();
        }
      }
    } finally {
      probe.close();
    }

    const descriptor = directory.openExistingFile(name, { shareWrite: false, shareDelete: true });
    if (descriptor === null) throw new Error(`${label} changed while it was being read.`);
    try {
      const before = descriptor.status();
      const path = join(directoryPath, name);
      const named = lstatSync(path);
      if (
        !sameWindowsStableStatus(before, expected) ||
        before.directory || before.reparsePoint || before.numberOfLinks !== 1 ||
        before.size < 1 || before.size > maxBytes || named.isSymbolicLink() || !named.isFile() ||
        isGroupOrWorldAccessible(named, path) || !hasCurrentUserOwnership(named, path)
      ) throw new Error(`${label} is unsafe or corrupt.`);
      const bytes = descriptor.readBytes(maxBytes);
      const current = directory.openExistingFile(name, { shareWrite: false, shareDelete: true });
      if (current === null) throw new Error(`${label} changed while it was being read.`);
      try {
        const currentNamed = lstatSync(path);
        if (
          !sameWindowsStableStatus(current.status(), before) || currentNamed.isSymbolicLink() || !currentNamed.isFile() ||
          isGroupOrWorldAccessible(currentNamed, path) || !hasCurrentUserOwnership(currentNamed, path)
        ) throw new Error(`${label} changed while it was being read.`);
      } finally {
        current.close();
      }
      try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as T;
      } catch {
        throw new Error(`${label} is corrupt.`);
      }
    } finally {
      descriptor.close();
    }
  }

  private readPackageJson<T>(
    path: string,
    identity: PackageDirectoryIdentity,
    name: string,
    maxBytes: number,
    label: string,
  ): T | null {
    if (process.platform === "win32") {
      return this.withWindowsPackageDirectory(path, identity, `${label} directory`, (directory) => (
        this.readWindowsPackageJson<T>(directory, path, name, maxBytes, label)
      ));
    }
    return this.withPackageDirectory(path, identity, `${label} directory`, (directoryDescriptor) => (
      this.readPackageJsonAt<T>(directoryDescriptor, name, maxBytes, label)
    ));
  }

  private readInstalledPackageDriverIfPresent(driverRevisionId: string): DesktopInstalledPackageDriverRevision | null {
    const name = this.installedPackageDriverName(driverRevisionId);
    return this.parseInstalledPackageDriver(
      driverRevisionId,
      this.readPackageJson<DesktopInstalledPackageDriverRevision>(
        this.packageObjectsPath,
        this.packageObjectsDirectoryIdentity,
        name,
        256 * 1024,
        "Installed package driver revision",
      ),
    );
  }

  private readInstalledPackageDriver(driverRevisionId: string): DesktopInstalledPackageDriverRevision {
    const driver = this.readInstalledPackageDriverIfPresent(driverRevisionId);
    if (!driver) throw new Error(`Unknown installed package driver revision: ${driverRevisionId}`);
    return driver;
  }

  private parseInstalledPackageDriver(
    driverRevisionId: string,
    driver: DesktopInstalledPackageDriverRevision | null,
  ): DesktopInstalledPackageDriverRevision | null {
    if (!driver) return null;
    if (!driver || typeof driver !== "object" || Array.isArray(driver)) throw new Error("Installed package driver revision is corrupt.");
    exactKeys(driver as unknown as Record<string, unknown>, [
      "schemaVersion", "driverRevisionId", "authoritySha256", "authority", "reviewedDigest", "reviewPolicyRevision", "createdAt",
    ], "Installed package driver revision");
    const authority = normalizeInstalledPackageAuthority(driver.authority);
    const authoritySha256 = sha256(canonicalJson(authority));
    const expectedRevisionId = sha256(canonicalJson({ artifactKind: "installed-package", authoritySha256, authority }));
    const expectedReviewedDigest = sha256(canonicalJson({
      driverRevisionId: expectedRevisionId,
      authoritySha256,
      authority,
      reviewPolicyRevision: "qdevbot.installed-package-driver-review/1",
    }));
    if (
      driver.schemaVersion !== "qdevbot.installed-package-driver-revision/1" || driver.driverRevisionId !== driverRevisionId ||
      driver.driverRevisionId !== expectedRevisionId || driver.authoritySha256 !== authoritySha256 ||
      driver.reviewedDigest !== expectedReviewedDigest || driver.reviewPolicyRevision !== "qdevbot.installed-package-driver-review/1" ||
      typeof driver.createdAt !== "string" || !Number.isFinite(Date.parse(driver.createdAt))
    ) throw new Error("Installed package driver revision is corrupt.");
    return structuredClone(driver);
  }

  private readInstalledPackageReview(reviewId: string): DesktopInstalledPackageDriverConfirmation {
    const review = this.readPackageJson<DesktopInstalledPackageDriverConfirmation>(
      this.packageReviewsPath,
      this.packageReviewsDirectoryIdentity,
      this.installedPackageReviewName(reviewId),
      64 * 1024,
      "Installed package driver review",
    );
    if (!review) throw new Error(`Unknown installed package driver review: ${reviewId}`);
    if (!review || typeof review !== "object" || Array.isArray(review)) throw new Error("Installed package driver review is corrupt.");
    exactKeys(review as unknown as Record<string, unknown>, [
      "schemaVersion", "reviewId", "draftId", "attachmentId", "driverRevisionId", "authoritySha256",
      "reviewedDigest", "confirmed", "reviewer", "confirmedAt",
    ], "Installed package driver review");
    if (
      review.schemaVersion !== "qdevbot.installed-package-driver-confirmation/1" || review.reviewId !== reviewId ||
      !UUID_PATTERN.test(review.draftId) || !UUID_PATTERN.test(review.attachmentId) ||
      !/^[a-f0-9]{64}$/.test(review.driverRevisionId) || !/^[a-f0-9]{64}$/.test(review.authoritySha256) ||
      !/^[a-f0-9]{64}$/.test(review.reviewedDigest) || review.confirmed !== true || review.reviewer !== "local-user" ||
      typeof review.confirmedAt !== "string" || !Number.isFinite(Date.parse(review.confirmedAt))
    ) throw new Error("Installed package driver review is corrupt.");
    return structuredClone(review);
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
    const currentReview = review.schemaVersion === "qdevbot.driver-review/2";
    exactKeys(review as unknown as Record<string, unknown>, [
      ...(currentReview ? ["schemaVersion", "draftId", "attachmentId"] : []),
      "reviewId", "driverRevisionId", "sourceSha256", "reviewedDigest", "policyRevision", "confirmed", "reviewer", "confirmedAt",
    ], "Station driver review object");
    if (
      review.reviewId !== reviewId || !/^[a-f0-9]{64}$/.test(review.driverRevisionId) ||
      !/^[a-f0-9]{64}$/.test(review.sourceSha256) || !/^[a-f0-9]{64}$/.test(review.reviewedDigest) ||
      review.policyRevision !== DRIVER_REVIEW_POLICY_REVISION || review.confirmed !== true || review.reviewer !== "local-user" ||
      (currentReview && (!UUID_PATTERN.test(review.draftId) || !UUID_PATTERN.test(review.attachmentId))) ||
      (!currentReview && review.schemaVersion !== undefined) ||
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
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
        0o600,
      );
      writeFileSync(descriptor, contents, "utf8");
      fsyncSync(descriptor);
      applyPrivateMode(lockPath, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        if (this.reclaimDeadDraftLock(lockPath)) {
          try {
            descriptor = openSync(
              lockPath,
              constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
              0o600,
            );
            writeFileSync(descriptor, contents, "utf8");
            fsyncSync(descriptor);
          } catch (retryError) {
            if (descriptor !== null && existsSync(lockPath)) {
              const opened = fstatSync(descriptor);
              const named = lstatSync(lockPath);
              if (!named.isSymbolicLink() && named.dev === opened.dev && named.ino === opened.ino) unlinkSync(lockPath);
            }
            throw retryError;
          }
        } else {
          throw new Error("Station Assistant draft is being modified or requires lock recovery.");
        }
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" && existsSync(lockPath)) {
        const status = lstatSync(lockPath);
        if (status.isFile() && !status.isSymbolicLink()) unlinkSync(lockPath);
      }
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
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

  private reclaimDeadDraftLock(lockPath: string): boolean {
    try {
      const before = lstatSync(lockPath);
      if (
        !before.isFile() || before.isSymbolicLink() || before.nlink !== 1 ||
        isGroupOrWorldAccessible(before, lockPath) ||
        !hasCurrentUserOwnership(before, lockPath)
      ) return false;
      const first = readFileSync(lockPath, "utf8");
      const owner = JSON.parse(first) as { pid?: unknown; token?: unknown; acquiredAt?: unknown };
      if (
        !Number.isInteger(owner.pid) || Number(owner.pid) < 1 ||
        typeof owner.token !== "string" || !UUID_PATTERN.test(owner.token) ||
        typeof owner.acquiredAt !== "string" || !Number.isFinite(Date.parse(owner.acquiredAt))
      ) return false;
      try {
        process.kill(Number(owner.pid), 0);
        return false;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM") return false;
        if (code !== "ESRCH") throw error;
      }
      const after = lstatSync(lockPath);
      if (
        after.isSymbolicLink() || !after.isFile() || after.dev !== before.dev || after.ino !== before.ino ||
        readFileSync(lockPath, "utf8") !== first
      ) return false;
      unlinkSync(lockPath);
      fsyncDirectory(this.locksPath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
      return false;
    }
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
    if (!["draft.created", "draft.saved", "driver.staged", "driver.stage.reused", "driver.detached", "driver.review.confirmed"].includes(action)) {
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
      !["draft.created", "draft.saved", "driver.staged", "driver.stage.reused", "driver.detached", "driver.review.confirmed"].includes(entry.action) ||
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
    const descriptor = openCreateNoFollowSync(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
      0o600,
    );
    try {
      writeFileSync(descriptor, line, "utf8");
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    applyPrivateMode(path, 0o600);
    fsyncDirectory(this.auditPath);
  }

  private commitDraft(
    previous: StoredStationAssistantDraftV2 | null,
    next: StoredStationAssistantDraftV2,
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
    applyPrivateMode(temporaryPath, 0o700);
    try {
      writeAtomic(join(temporaryPath, driver.sourceFileName), driver.source);
      const { source: _source, requiresRestageForCapabilities: _requiresRestage, ...manifest } = driver;
      const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
      if (Buffer.byteLength(manifestText) > MAX_DRIVER_MANIFEST_BYTES) {
        throw new Error("Station driver manifest exceeds the bounded persistence size.");
      }
      writeAtomic(join(temporaryPath, "manifest.json"), manifestText);
      renameReplaceSync(temporaryPath, finalPath);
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
      typeof manifest.sourceFileName !== "string" || !/^[A-Za-z_][A-Za-z0-9_.]*\.py$/.test(manifest.sourceFileName) ||
      manifest.sourceFileName !== `${manifest.moduleName}.py` ||
      typeof manifest.moduleName !== "string" || typeof manifest.className !== "string" ||
      !PYTHON_MODULE_PATTERN.test(manifest.moduleName) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(manifest.className) ||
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

  async inspectStaticSourceWithoutExecution(input: {
    source: string;
    className: string;
    pythonPath: string;
  }): Promise<DesktopStationDriverStaticScanV2> {
    exactKeys(input as unknown as Record<string, unknown>, ["source", "className", "pythonPath"], "Static driver source inspection request");
    if (
      typeof input.source !== "string" || input.source.includes("\0") || Buffer.byteLength(input.source) < 1 ||
      Buffer.byteLength(input.source) > MAX_DRIVER_SOURCE_BYTES || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(input.className)
    ) throw new Error("Static driver source inspection input is invalid.");
    if (typeof input.pythonPath !== "string" || input.pythonPath !== this.pythonPath()) {
      throw new Error("Selected Python runtime changed before static driver source inspection.");
    }
    return this.scanSource(input.source, "package_driver.py", input.className, input.pythonPath);
  }

  private async scanSource(
    source: string,
    sourceFileName: string,
    className: string,
    exactPythonPath?: string,
  ): Promise<DesktopStationDriverStaticScanV2> {
    const root = join(this.storagePath, `.scan-${randomUUID()}`);
    mkdirSync(root, { recursive: false, mode: 0o700 });
    applyPrivateMode(root, 0o700);
    const sourcePath = join(root, sourceFileName);
    writeFileSync(sourcePath, source, { encoding: "utf8", mode: 0o600 });
    applyPrivateMode(sourcePath, 0o600);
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
      const pythonPath = exactPythonPath ?? this.pythonPath();
      const { stdout } = await execFileAsync(pythonPath, ["-I", "-S", "-B", "-c", script, sourcePath, className], {
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 1024 * 1024,
        cwd: root,
        env: { ...platformSystemEnvironment(root), HOME: root, PATH: isolatedExecutablePath(pythonPath), PYTHONNOUSERSITE: "1" },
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
