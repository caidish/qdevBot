import { randomBytes } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  DesktopStationSafetyProviderPackageReview,
  DesktopStationSafetyProviderPackageSummary,
} from "./contract.js";
import {
  inspectReviewedStationSafetyProviderPackage,
  inspectReviewedStationSafetyProviderPackageSource,
  type ReviewedStationSafetyProviderPackageSourceSnapshot,
} from "./station-safety-provider-package-loader.js";
import {
  applyPrivateMode,
  hasCurrentUserOwnership,
  isGroupOrWorldAccessible,
  renameReplaceSync,
} from "./platform-filesystem.js";

const PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,127}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const DEFAULT_REVIEW_TTL_MS = 15 * 60 * 1_000;

interface PendingReview {
  review: DesktopStationSafetyProviderPackageReview;
  expiresAtMs: number;
}

function packageRelativePath(providerId: string, providerRevision: string): string {
  return `station-safety/providers/${providerId}/${providerRevision}`;
}

function ensurePrivateDirectory(path: string): void {
  let created = false;
  if (!existsSync(path)) {
    mkdirSync(path, { mode: 0o700 });
    created = true;
  }
  if (created) applyPrivateMode(path, 0o700);
  const info = lstatSync(path);
  if (
    !info.isDirectory() || info.isSymbolicLink() || !hasCurrentUserOwnership(info, path)
    || isGroupOrWorldAccessible(info, path)
  ) {
    throw new Error("Station safety provider storage contains an unsafe non-directory or symbolic link.");
  }
  if (process.platform !== "win32" && (info.mode & 0o777) !== 0o700) {
    throw new Error("Station safety provider storage directories must have exact 0700 permissions.");
  }
}

interface OwnedDirectoryIdentity {
  dev: number;
  ino: number;
}

interface OwnedFileIdentity extends OwnedDirectoryIdentity {}

interface PrivateDirectorySnapshot extends OwnedDirectoryIdentity {
  path: string;
  realPath: string;
}

function ownedDirectoryIdentity(path: string): OwnedDirectoryIdentity {
  const info = lstatSync(path);
  if (
    !info.isDirectory() || info.isSymbolicLink() || !hasCurrentUserOwnership(info, path)
    || isGroupOrWorldAccessible(info, path)
    || (process.platform !== "win32" && (info.mode & 0o777) !== 0o700)
  ) {
    throw new Error("Station safety provider installation directory is unsafe.");
  }
  return { dev: info.dev, ino: info.ino };
}

function privateDirectorySnapshot(path: string): PrivateDirectorySnapshot {
  const identity = ownedDirectoryIdentity(path);
  const realPath = realpathSync(path);
  return { path, realPath, ...identity };
}

function assertPrivateDirectorySnapshot(snapshot: PrivateDirectorySnapshot, label: string): void {
  const current = lstatSync(snapshot.path);
  if (
    !current.isDirectory() || current.isSymbolicLink() || (process.platform !== "win32" && (current.mode & 0o777) !== 0o700)
    || !hasCurrentUserOwnership(current, snapshot.path) || isGroupOrWorldAccessible(current, snapshot.path)
    || current.dev !== snapshot.dev || current.ino !== snapshot.ino
    || realpathSync(snapshot.path) !== snapshot.realPath
  ) throw new Error(`${label} changed during Station safety provider package operation.`);
}

function currentOwnedDirectory(path: string, identity: OwnedDirectoryIdentity, label: string): boolean {
  let current: ReturnType<typeof lstatSync>;
  try {
    current = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (
    !current.isDirectory() || current.isSymbolicLink()
    || !hasCurrentUserOwnership(current, path) || isGroupOrWorldAccessible(current, path)
    || current.dev !== identity.dev || current.ino !== identity.ino
  ) throw new Error(`${label} changed ownership during cleanup and was preserved.`);
  return true;
}

function ownedPrivateFileIdentity(path: string, label: string): OwnedFileIdentity {
  const info = lstatSync(path);
  if (
    !info.isFile() || info.isSymbolicLink() || info.nlink !== 1
    || !hasCurrentUserOwnership(info, path) || isGroupOrWorldAccessible(info, path)
    || (process.platform !== "win32" && (info.mode & 0o777) !== 0o600)
  ) throw new Error(`${label} is not an exact private owned file.`);
  return { dev: info.dev, ino: info.ino };
}

function unlinkOwnedFile(input: {
  directoryPath: string;
  directoryIdentity: OwnedDirectoryIdentity;
  filePath: string;
  fileIdentity: OwnedFileIdentity;
  label: string;
}): void {
  if (!currentOwnedDirectory(input.directoryPath, input.directoryIdentity, input.label)) return;
  let current: ReturnType<typeof lstatSync>;
  try {
    current = lstatSync(input.filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (
    !current.isFile() || current.isSymbolicLink() || current.nlink !== 1
    || current.dev !== input.fileIdentity.dev || current.ino !== input.fileIdentity.ino
  ) throw new Error(`${input.label} changed ownership during cleanup and was preserved.`);
  unlinkSync(input.filePath);
}

function removeOwnedEmptyDirectory(path: string, identity: OwnedDirectoryIdentity, label: string): void {
  if (!currentOwnedDirectory(path, identity, label)) return;
  try {
    rmdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") return;
    throw error;
  }
}

function sameReviewedSource(
  review: DesktopStationSafetyProviderPackageReview,
  current: ReviewedStationSafetyProviderPackageSourceSnapshot,
): boolean {
  return current.packageRealPath === review.source.packageRealPath
    && current.providerId === review.providerId
    && current.providerRevision === review.providerRevision
    && current.implementationSha256 === review.implementationSha256
    && current.provenance === review.provenance
    && current.entrypoint === review.entrypoint
    && current.manifestSha256 === review.source.manifestSha256
    && current.entrypointSha256 === review.source.entrypointSha256;
}

export class DesktopStationSafetyProviderPackageService {
  private readonly configDirectory: string;
  private readonly reviewTtlMs: number;
  private readonly faultInjector?: (phase: "after-provider-publish") => void;
  private readonly pendingReviews = new Map<string, PendingReview>();

  constructor(options: {
    configDirectory: string;
    reviewTtlMs?: number;
    faultInjector?: (phase: "after-provider-publish") => void;
  }) {
    this.configDirectory = resolve(options.configDirectory);
    this.reviewTtlMs = options.reviewTtlMs ?? DEFAULT_REVIEW_TTL_MS;
    this.faultInjector = options.faultInjector;
    if (!Number.isSafeInteger(this.reviewTtlMs) || this.reviewTtlMs <= 0) {
      throw new Error("Station safety provider package review TTL must be a positive integer.");
    }
  }

  review(sourcePath: string): DesktopStationSafetyProviderPackageReview {
    if (typeof sourcePath !== "string" || sourcePath.length === 0 || !isAbsolute(sourcePath)) {
      throw new Error("Station safety provider package review sourcePath is invalid.");
    }
    const snapshot = inspectReviewedStationSafetyProviderPackageSource(sourcePath);
    const reviewToken = randomBytes(32).toString("hex");
    const expiresAtMs = Date.now() + this.reviewTtlMs;
    const relativePath = packageRelativePath(snapshot.providerId, snapshot.providerRevision);
    const review: DesktopStationSafetyProviderPackageReview = Object.freeze({
      schemaVersion: "qdevbot.station-safety-provider-package-review/1",
      providerId: snapshot.providerId,
      providerRevision: snapshot.providerRevision,
      implementationSha256: snapshot.implementationSha256,
      provenance: snapshot.provenance,
      entrypoint: snapshot.entrypoint,
      source: Object.freeze({
        packageRealPath: snapshot.packageRealPath,
        manifestSha256: snapshot.manifestSha256,
        entrypointSha256: snapshot.entrypointSha256,
      }),
      target: Object.freeze({
        providerId: snapshot.providerId,
        providerRevision: snapshot.providerRevision,
        implementationSha256: snapshot.implementationSha256,
        packageRelativePath: relativePath,
      }),
      reviewToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
    });
    this.pendingReviews.set(reviewToken, { review, expiresAtMs });
    return review;
  }

  install(reviewToken: string): DesktopStationSafetyProviderPackageSummary {
    const pending = this.pendingReviews.get(reviewToken);
    if (!pending) throw new Error("Station safety provider package review token is unknown, invalid, or already used.");
    this.pendingReviews.delete(reviewToken);
    if (Date.now() >= pending.expiresAtMs) {
      throw new Error("Station safety provider package review token has expired.");
    }

    const source = inspectReviewedStationSafetyProviderPackageSource(pending.review.source.packageRealPath);
    if (!sameReviewedSource(pending.review, source)) {
      throw new Error("Reviewed Station safety provider package changed after review; the review is stale.");
    }

    const storage = this.ensureStorageRoot(source.providerId);
    const providerRoot = storage.providerRoot.path;
    const providerRootSnapshot = storage.providerRoot;
    const assertProviderRoot = () => assertPrivateDirectorySnapshot(
      providerRootSnapshot,
      "Station safety provider storage directory",
    );
    const targetPath = join(providerRoot, source.providerRevision);
    const temporaryPath = join(providerRoot, `.install-${randomBytes(16).toString("hex")}`);
    let temporaryIdentity: OwnedDirectoryIdentity | null = null;
    let targetIdentity: OwnedDirectoryIdentity | null = null;
    let manifestIdentity: OwnedFileIdentity | null = null;
    let providerIdentity: OwnedFileIdentity | null = null;
    let targetClaimed = false;
    let providerPublished = false;
    let manifestPublished = false;
    let installed = false;
    try {
      assertProviderRoot();
      mkdirSync(temporaryPath, { mode: 0o700 });
      applyPrivateMode(temporaryPath, 0o700);
      temporaryIdentity = ownedDirectoryIdentity(temporaryPath);
      assertProviderRoot();
      writeFileSync(join(temporaryPath, "manifest.json"), source.manifestBytes, { flag: "wx", mode: 0o600 });
      applyPrivateMode(join(temporaryPath, "manifest.json"), 0o600);
      manifestIdentity = ownedPrivateFileIdentity(join(temporaryPath, "manifest.json"), "Staged provider manifest");
      assertProviderRoot();
      writeFileSync(join(temporaryPath, "provider.mjs"), source.entrypointBytes, { flag: "wx", mode: 0o600 });
      applyPrivateMode(join(temporaryPath, "provider.mjs"), 0o600);
      providerIdentity = ownedPrivateFileIdentity(join(temporaryPath, "provider.mjs"), "Staged provider entrypoint");
      assertProviderRoot();
      const staged = inspectReviewedStationSafetyProviderPackageSource(temporaryPath);
      if (
        staged.providerId !== source.providerId
        || staged.providerRevision !== source.providerRevision
        || staged.implementationSha256 !== source.implementationSha256
        || staged.manifestSha256 !== source.manifestSha256
        || staged.entrypointSha256 !== source.entrypointSha256
      ) throw new Error("Staged Station safety provider package failed exact validation.");
      // mkdir is the portable no-replace reservation on macOS. Publish the
      // manifest last so a concurrently observed partial directory can never
      // become active or resolvable.
      try {
        assertProviderRoot();
        mkdirSync(targetPath, { mode: 0o700 });
        targetClaimed = true;
        applyPrivateMode(targetPath, 0o700);
        targetIdentity = ownedDirectoryIdentity(targetPath);
        assertProviderRoot();
      } catch (error) {
        if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          throw new Error("Reviewed Station safety provider package target already exists and will not be overwritten.", { cause: error });
        }
        throw error;
      }
      assertProviderRoot();
      renameReplaceSync(join(temporaryPath, "provider.mjs"), join(targetPath, "provider.mjs"));
      providerPublished = true;
      assertProviderRoot();
      this.faultInjector?.("after-provider-publish");
      assertProviderRoot();
      renameReplaceSync(join(temporaryPath, "manifest.json"), join(targetPath, "manifest.json"));
      manifestPublished = true;
      assertProviderRoot();
      inspectReviewedStationSafetyProviderPackage({
        configDirectory: this.configDirectory,
        providerId: source.providerId,
        providerRevision: source.providerRevision,
        implementationSha256: source.implementationSha256,
      });
      assertProviderRoot();
      installed = true;
    } finally {
      let cleanupError: unknown;
      try {
        assertProviderRoot();
        if (temporaryIdentity) {
          if (!providerPublished && providerIdentity) unlinkOwnedFile({
            directoryPath: temporaryPath,
            directoryIdentity: temporaryIdentity,
            filePath: join(temporaryPath, "provider.mjs"),
            fileIdentity: providerIdentity,
            label: "Staged provider entrypoint",
          });
          if (!manifestPublished && manifestIdentity) unlinkOwnedFile({
            directoryPath: temporaryPath,
            directoryIdentity: temporaryIdentity,
            filePath: join(temporaryPath, "manifest.json"),
            fileIdentity: manifestIdentity,
            label: "Staged provider manifest",
          });
          removeOwnedEmptyDirectory(temporaryPath, temporaryIdentity, "Station safety provider staging directory");
        }
        assertProviderRoot();
      } catch (error) {
        cleanupError ??= error;
      }
      try {
        assertProviderRoot();
        if (targetClaimed && targetIdentity && !installed && !providerPublished && !manifestPublished) {
          removeOwnedEmptyDirectory(targetPath, targetIdentity, "Station safety provider target directory");
        }
        assertProviderRoot();
      } catch (error) {
        cleanupError ??= error;
      }
      if (cleanupError) throw cleanupError;
    }
    return this.describeInstalled(source.providerId, source.providerRevision);
  }

  list(): DesktopStationSafetyProviderPackageSummary[] {
    const providersRoot = join(this.configDirectory, "station-safety", "providers");
    let providersSnapshot: PrivateDirectorySnapshot;
    try {
      providersSnapshot = privateDirectorySnapshot(providersRoot);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    assertPrivateDirectorySnapshot(providersSnapshot, "Station safety provider catalog");
    const providerIds = readdirSync(providersRoot).sort();
    assertPrivateDirectorySnapshot(providersSnapshot, "Station safety provider catalog");
    const packages: DesktopStationSafetyProviderPackageSummary[] = [];
    for (const providerId of providerIds) {
      if (!PROVIDER_ID.test(providerId)) continue;
      assertPrivateDirectorySnapshot(providersSnapshot, "Station safety provider catalog");
      const providerPath = join(providersRoot, providerId);
      const providerSnapshot = privateDirectorySnapshot(providerPath);
      assertPrivateDirectorySnapshot(providerSnapshot, "Station safety provider catalog entry");
      const providerRevisions = readdirSync(providerPath).sort();
      assertPrivateDirectorySnapshot(providerSnapshot, "Station safety provider catalog entry");
      assertPrivateDirectorySnapshot(providersSnapshot, "Station safety provider catalog");
      for (const providerRevision of providerRevisions) {
        if (!SHA256.test(providerRevision)) continue;
        packages.push(this.describeInstalled(providerId, providerRevision));
        assertPrivateDirectorySnapshot(providerSnapshot, "Station safety provider catalog entry");
        assertPrivateDirectorySnapshot(providersSnapshot, "Station safety provider catalog");
      }
      assertPrivateDirectorySnapshot(providerSnapshot, "Station safety provider catalog entry");
      assertPrivateDirectorySnapshot(providersSnapshot, "Station safety provider catalog");
    }
    assertPrivateDirectorySnapshot(providersSnapshot, "Station safety provider catalog");
    return packages;
  }

  private ensureStorageRoot(providerId: string): {
    providerRoot: PrivateDirectorySnapshot;
  } {
    if (!PROVIDER_ID.test(providerId)) throw new Error("Station safety provider identity is invalid.");
    if (!existsSync(this.configDirectory)) mkdirSync(this.configDirectory, { recursive: true });
    const configRoot = realpathSync(this.configDirectory);
    const safetyRoot = join(configRoot, "station-safety");
    const providersRoot = join(safetyRoot, "providers");
    const providerRoot = join(providersRoot, providerId);
    ensurePrivateDirectory(safetyRoot);
    ensurePrivateDirectory(providersRoot);
    ensurePrivateDirectory(providerRoot);
    const canonicalProviderRoot = realpathSync(providerRoot);
    const contained = relative(configRoot, canonicalProviderRoot);
    if (contained === "" || contained === ".." || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
      throw new Error("Station safety provider package storage escapes trusted QDevBot config.");
    }
    return { providerRoot: privateDirectorySnapshot(providerRoot) };
  }

  private describeInstalled(providerId: string, providerRevision: string): DesktopStationSafetyProviderPackageSummary {
    const relativePath = packageRelativePath(providerId, providerRevision);
    try {
      const inspected = inspectReviewedStationSafetyProviderPackage({
        configDirectory: this.configDirectory,
        providerId,
        providerRevision,
        implementationSha256: providerRevision,
      });
      return {
        providerId,
        providerRevision,
        implementationSha256: inspected.implementationSha256,
        provenance: inspected.provenance,
        packageRelativePath: relativePath,
        valid: true,
        activeResolvable: true,
        issues: [],
      };
    } catch (error) {
      return {
        providerId,
        providerRevision,
        implementationSha256: providerRevision,
        provenance: "station-owned-reviewed-package",
        packageRelativePath: relativePath,
        valid: false,
        activeResolvable: false,
        issues: [error instanceof Error ? error.message : String(error)],
      };
    }
  }
}
