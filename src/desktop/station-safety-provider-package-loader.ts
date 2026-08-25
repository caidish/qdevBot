import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DesktopStationSafetyProvider } from "./station-safety-provider-registry.js";
import {
  normalizeStationOwnedVirtualStateBridge,
  type DesktopStationSafetyProviderHost,
} from "./station-owned-virtual-state.js";
import {
  hasCurrentUserOwnership,
  isGroupOrWorldAccessible,
  openNoFollowSync,
} from "./platform-filesystem.js";

const SHA256 = /^[a-f0-9]{64}$/;
const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;

interface ReviewedProviderPackageManifest {
  schemaVersion: "qdevbot.station-safety-provider-package/1";
  providerId: string;
  providerRevision: string;
  implementationSha256: string;
  provenance: "station-owned-reviewed-package";
  entrypoint: "provider.mjs";
  reviewed: true;
}

export type ReviewedStationSafetyProviderPackageInspection = Readonly<Pick<
  ReviewedProviderPackageManifest,
  "providerId" | "providerRevision" | "implementationSha256" | "provenance"
>>;

interface ReviewedStationSafetyProviderPackageContents {
  manifest: ReviewedProviderPackageManifest;
  manifestBytes: Buffer;
  source: Buffer;
  packageRealPath: string;
}

export interface ReviewedStationSafetyProviderPackageSourceSnapshot
  extends ReviewedStationSafetyProviderPackageInspection {
  readonly entrypoint: "provider.mjs";
  readonly packageRealPath: string;
  readonly manifestSha256: string;
  readonly entrypointSha256: string;
  readonly manifestBytes: Buffer;
  readonly entrypointBytes: Buffer;
}

function readStablePrivateFile(path: string, label: string): Buffer {
  const before = lstatSync(path);
  if (
    !before.isFile() || before.isSymbolicLink() || before.nlink !== 1
    || !hasCurrentUserOwnership(before, path) || isGroupOrWorldAccessible(before, path)
  ) {
    throw new Error(`${label} must be a private regular non-linked file.`);
  }
  if (process.platform !== "win32" && (before.mode & 0o777) !== 0o600) throw new Error(`${label} must have exact 0600 permissions.`);
  const descriptor = openNoFollowSync(path, constants.O_RDONLY);
  try {
    const opened = fstatSync(descriptor);
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error(`${label} changed while opened.`);
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    const selectedAfter = lstatSync(path);
    if (
      after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size
      || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs
      || selectedAfter.dev !== opened.dev || selectedAfter.ino !== opened.ino
      || selectedAfter.nlink !== 1 || selectedAfter.isSymbolicLink()
      || !hasCurrentUserOwnership(selectedAfter, path) || isGroupOrWorldAccessible(selectedAfter, path)
      || (process.platform !== "win32" && (selectedAfter.mode & 0o777) !== 0o600)
    ) throw new Error(`${label} changed while read.`);
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function exactManifest(value: unknown): ReviewedProviderPackageManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Reviewed Station safety provider manifest is invalid.");
  }
  const manifest = value as Partial<ReviewedProviderPackageManifest>;
  const keys = Object.keys(manifest).sort();
  const expected = [
    "entrypoint",
    "implementationSha256",
    "provenance",
    "providerId",
    "providerRevision",
    "reviewed",
    "schemaVersion",
  ];
  if (
    keys.length !== expected.length
    || keys.some((key, index) => key !== expected[index])
    || manifest.schemaVersion !== "qdevbot.station-safety-provider-package/1"
    || typeof manifest.providerId !== "string"
    || !PROVIDER_ID.test(manifest.providerId)
    || typeof manifest.providerRevision !== "string"
    || !SHA256.test(manifest.providerRevision)
    || typeof manifest.implementationSha256 !== "string"
    || !SHA256.test(manifest.implementationSha256)
    || manifest.provenance !== "station-owned-reviewed-package"
    || manifest.entrypoint !== "provider.mjs"
    || manifest.reviewed !== true
  ) throw new Error("Reviewed Station safety provider manifest is invalid or contains unknown fields.");
  return manifest as ReviewedProviderPackageManifest;
}

function readReviewedStationSafetyProviderPackageAtPath(packagePath: string): ReviewedStationSafetyProviderPackageContents {
  const selectedPath = resolve(packagePath);
  const packageBefore = lstatSync(selectedPath);
  if (
    !packageBefore.isDirectory()
    || packageBefore.isSymbolicLink()
    || !hasCurrentUserOwnership(packageBefore, selectedPath)
    || isGroupOrWorldAccessible(packageBefore, selectedPath)
    || (process.platform !== "win32" && (packageBefore.mode & 0o777) !== 0o700)
  ) {
    throw new Error("Reviewed Station safety provider package must be a non-symbolic private directory with exact 0700 permissions.");
  }
  const packageRealPath = realpathSync(selectedPath);
  const entries = readdirSync(packageRealPath).sort();
  if (entries.length !== 2 || entries[0] !== "manifest.json" || entries[1] !== "provider.mjs") {
    throw new Error("Reviewed Station safety provider package contains unknown files or is incomplete.");
  }
  const manifestBytes = readStablePrivateFile(join(packageRealPath, "manifest.json"), "Reviewed provider manifest");
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBytes.toString("utf8"));
  } catch (error) {
    throw new Error("Reviewed Station safety provider manifest is invalid JSON.", { cause: error });
  }
  const manifest = exactManifest(parsed);
  const source = readStablePrivateFile(join(packageRealPath, manifest.entrypoint), "Reviewed provider entrypoint");
  const sourceSha256 = createHash("sha256").update(source).digest("hex");
  if (sourceSha256 !== manifest.providerRevision || sourceSha256 !== manifest.implementationSha256) {
    throw new Error("Reviewed Station safety provider entrypoint no longer matches its exact reviewed hash.");
  }
  const packageAfter = lstatSync(selectedPath);
  if (
    !packageAfter.isDirectory() || packageAfter.isSymbolicLink()
    || !hasCurrentUserOwnership(packageAfter, selectedPath)
    || isGroupOrWorldAccessible(packageAfter, selectedPath)
    || (process.platform !== "win32" && (packageAfter.mode & 0o777) !== 0o700)
    || packageAfter.dev !== packageBefore.dev
    || packageAfter.ino !== packageBefore.ino
    || packageAfter.mtimeMs !== packageBefore.mtimeMs
    || packageAfter.ctimeMs !== packageBefore.ctimeMs
    || realpathSync(selectedPath) !== packageRealPath
  ) throw new Error("Reviewed Station safety provider package changed while read.");
  return { manifest, manifestBytes, source, packageRealPath };
}

/** Reads and validates a user-selected package without importing its source. */
export function inspectReviewedStationSafetyProviderPackageSource(
  packagePath: string,
): ReviewedStationSafetyProviderPackageSourceSnapshot {
  const { manifest, manifestBytes, source, packageRealPath } = readReviewedStationSafetyProviderPackageAtPath(packagePath);
  return Object.freeze({
    providerId: manifest.providerId,
    providerRevision: manifest.providerRevision,
    implementationSha256: manifest.implementationSha256,
    provenance: manifest.provenance,
    entrypoint: manifest.entrypoint,
    packageRealPath,
    manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"),
    entrypointSha256: createHash("sha256").update(source).digest("hex"),
    manifestBytes: Buffer.from(manifestBytes),
    entrypointBytes: Buffer.from(source),
  });
}

function readReviewedStationSafetyProviderPackage(input: {
  configDirectory: string;
  providerId: string;
  providerRevision: string;
  implementationSha256: string;
}): ReviewedStationSafetyProviderPackageContents {
  if (!PROVIDER_ID.test(input.providerId) || !SHA256.test(input.providerRevision) || !SHA256.test(input.implementationSha256)) {
    throw new Error("Reviewed Station safety provider package identity is invalid.");
  }
  const configRoot = realpathSync(resolve(input.configDirectory));
  const packageParents = [
    join(configRoot, "station-safety"),
    join(configRoot, "station-safety", "providers"),
    join(configRoot, "station-safety", "providers", input.providerId),
  ];
  for (const parentPath of packageParents) {
    const parentInfo = lstatSync(parentPath);
    if (
      !parentInfo.isDirectory() || parentInfo.isSymbolicLink()
      || !hasCurrentUserOwnership(parentInfo, parentPath) || isGroupOrWorldAccessible(parentInfo, parentPath)
      || (process.platform !== "win32" && (parentInfo.mode & 0o777) !== 0o700)
    ) {
      throw new Error("Reviewed Station safety provider package hierarchy must use private non-symbolic directories with exact 0700 permissions.");
    }
  }
  const packagePath = join(
    configRoot,
    "station-safety",
    "providers",
    input.providerId,
    input.providerRevision,
  );
  const selectedPackageInfo = lstatSync(packagePath);
  if (!selectedPackageInfo.isDirectory() || selectedPackageInfo.isSymbolicLink()) {
    throw new Error("Reviewed Station safety provider package directory must not be symbolic or linked.");
  }
  const canonicalPackagePath = realpathSync(packagePath);
  const contained = relative(configRoot, canonicalPackagePath);
  if (contained === "" || contained === ".." || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
    throw new Error("Reviewed Station safety provider package escapes trusted QDevBot config.");
  }
  const contents = readReviewedStationSafetyProviderPackageAtPath(canonicalPackagePath);
  const { manifest, source } = contents;
  if (
    manifest.providerId !== input.providerId
    || manifest.providerRevision !== input.providerRevision
    || manifest.implementationSha256 !== input.implementationSha256
  ) throw new Error("Reviewed Station safety provider manifest does not match its frozen authority.");
  const selectedPackageAfter = lstatSync(packagePath);
  if (
    !selectedPackageAfter.isDirectory() || selectedPackageAfter.isSymbolicLink()
    || !hasCurrentUserOwnership(selectedPackageAfter, packagePath)
    || isGroupOrWorldAccessible(selectedPackageAfter, packagePath)
    || (process.platform !== "win32" && (selectedPackageAfter.mode & 0o777) !== 0o700)
    || selectedPackageAfter.dev !== selectedPackageInfo.dev
    || selectedPackageAfter.ino !== selectedPackageInfo.ino
    || selectedPackageAfter.mtimeMs !== selectedPackageInfo.mtimeMs
    || selectedPackageAfter.ctimeMs !== selectedPackageInfo.ctimeMs
    || realpathSync(packagePath) !== canonicalPackagePath
  ) throw new Error("Reviewed Station safety provider package path changed while read.");
  return contents;
}

/**
 * Checks the exact reviewed package authority without importing or executing
 * its entrypoint. Runtime loading remains a separate, explicitly authorized
 * operation.
 */
export function inspectReviewedStationSafetyProviderPackage(input: {
  configDirectory: string;
  providerId: string;
  providerRevision: string;
  implementationSha256: string;
}): ReviewedStationSafetyProviderPackageInspection {
  const { manifest } = readReviewedStationSafetyProviderPackage(input);
  return Object.freeze({
    providerId: manifest.providerId,
    providerRevision: manifest.providerRevision,
    implementationSha256: manifest.implementationSha256,
    provenance: manifest.provenance,
  });
}

export function isReviewedStationSafetyProviderPackageAvailable(input: {
  configDirectory: string;
  providerId: string;
  providerRevision: string;
  implementationSha256: string;
}): boolean {
  try {
    inspectReviewedStationSafetyProviderPackage(input);
    return true;
  } catch {
    return false;
  }
}

export async function loadReviewedStationSafetyProviderPackage(input: {
  configDirectory: string;
  providerId: string;
  providerRevision: string;
  implementationSha256: string;
  host?: DesktopStationSafetyProviderHost;
}): Promise<{
  provider: DesktopStationSafetyProvider;
  implementationSha256: string;
  provenance: "station-owned-reviewed-package";
}> {
  const { manifest, source } = readReviewedStationSafetyProviderPackage(input);
  const module = await import(`data:text/javascript;base64,${source.toString("base64")}`) as {
    default?: unknown;
  };
  if (typeof module.default !== "function") {
    throw new Error("Reviewed Station safety provider package must export one default factory.");
  }
  const provider = await (module.default as (
    value: Readonly<ReviewedProviderPackageManifest>,
    host?: DesktopStationSafetyProviderHost,
  ) => unknown)(
    Object.freeze(structuredClone(manifest)),
    input.host,
  );
  if (
    !provider
    || typeof provider !== "object"
    || Array.isArray(provider)
    || (provider as { providerId?: unknown }).providerId !== manifest.providerId
    || (provider as { providerRevision?: unknown }).providerRevision !== manifest.providerRevision
    || typeof (provider as { checkHealth?: unknown }).checkHealth !== "function"
    || typeof (provider as { abort?: unknown }).abort !== "function"
    || typeof (provider as { finalize?: unknown }).finalize !== "function"
    || typeof (provider as { readFinal?: unknown }).readFinal !== "function"
  ) throw new Error("Reviewed Station safety provider factory returned an invalid provider contract.");
  const rawProvider = provider as DesktopStationSafetyProvider;
  const virtualStateBridge = rawProvider.virtualStateBridge === undefined
    ? undefined
    : normalizeStationOwnedVirtualStateBridge(rawProvider.virtualStateBridge);
  const normalizedProvider: DesktopStationSafetyProvider = virtualStateBridge === undefined
    ? rawProvider
    : Object.freeze({
        providerId: rawProvider.providerId,
        providerRevision: rawProvider.providerRevision,
        virtualStateBridge,
        checkHealth: rawProvider.checkHealth.bind(rawProvider),
        abort: rawProvider.abort.bind(rawProvider),
        finalize: rawProvider.finalize.bind(rawProvider),
        readFinal: rawProvider.readFinal.bind(rawProvider),
      });
  return {
    provider: normalizedProvider,
    implementationSha256: manifest.implementationSha256,
    provenance: manifest.provenance,
  };
}
