import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { DesktopStationSafetyProvider } from "./station-safety-provider-registry.js";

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
  source: Buffer;
}

function readStablePrivateFile(path: string, label: string): Buffer {
  const before = lstatSync(path);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) {
    throw new Error(`${label} must be a private regular non-linked file.`);
  }
  if ((before.mode & 0o777) !== 0o600) throw new Error(`${label} must have exact 0600 permissions.`);
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(descriptor);
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw new Error(`${label} changed while opened.`);
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) throw new Error(`${label} changed while read.`);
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
  const packagePath = join(
    configRoot,
    "station-safety",
    "providers",
    input.providerId,
    input.providerRevision,
  );
  const canonicalPackagePath = realpathSync(packagePath);
  const contained = relative(configRoot, canonicalPackagePath);
  if (contained === "" || contained === ".." || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
    throw new Error("Reviewed Station safety provider package escapes trusted QDevBot config.");
  }
  const packageInfo = lstatSync(packagePath);
  if (!packageInfo.isDirectory() || packageInfo.isSymbolicLink() || (packageInfo.mode & 0o777) !== 0o700) {
    throw new Error("Reviewed Station safety provider package directory must have exact 0700 permissions.");
  }
  const manifestBytes = readStablePrivateFile(join(canonicalPackagePath, "manifest.json"), "Reviewed provider manifest");
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestBytes.toString("utf8"));
  } catch (error) {
    throw new Error("Reviewed Station safety provider manifest is invalid JSON.", { cause: error });
  }
  const manifest = exactManifest(parsed);
  if (
    manifest.providerId !== input.providerId
    || manifest.providerRevision !== input.providerRevision
    || manifest.implementationSha256 !== input.implementationSha256
  ) throw new Error("Reviewed Station safety provider manifest does not match its frozen authority.");
  const source = readStablePrivateFile(join(canonicalPackagePath, manifest.entrypoint), "Reviewed provider entrypoint");
  const sourceSha256 = createHash("sha256").update(source).digest("hex");
  if (sourceSha256 !== manifest.providerRevision || sourceSha256 !== manifest.implementationSha256) {
    throw new Error("Reviewed Station safety provider entrypoint no longer matches its exact reviewed hash.");
  }
  return { manifest, source };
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
  const provider = await (module.default as (value: Readonly<ReviewedProviderPackageManifest>) => unknown)(
    Object.freeze(structuredClone(manifest)),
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
  return {
    provider: provider as DesktopStationSafetyProvider,
    implementationSha256: manifest.implementationSha256,
    provenance: manifest.provenance,
  };
}
