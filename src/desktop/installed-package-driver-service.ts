import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type {
  DesktopInstalledPackageDriverAuthority,
  DesktopInstalledPackageDriverReview,
  DesktopRuntimeFingerprint,
} from "./contract.js";
import type { DesktopRuntimeEnvironmentService } from "./runtime-environment-service.js";
import type { DesktopStationDriverAssistantService } from "./station-driver-assistant-service.js";
import { isolatedExecutablePath, platformSystemEnvironment } from "./platform-filesystem.js";

const DRIVER_TYPE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){2,63}$/;
const DISTRIBUTION_PATTERN = /^[a-z0-9][a-z0-9.-]{0,127}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const MAX_SOURCE_BYTES = 512 * 1024;
const MAX_PREVIEW_BYTES = 24 * 1024;
const DEFAULT_REVIEW_TTL_MS = 15 * 60 * 1_000;

export function installedPackageInspectionTimeoutMs(platform: NodeJS.Platform = process.platform): number {
  return platform === "win32" ? 120_000 : 30_000;
}

export interface InstalledPackageInspection {
  importedDriverType: string;
  distribution: string;
  version: string;
  moduleName: string;
  className: string;
  moduleRelativePath: string;
  source: string;
  sourceSha256: string;
  sourceSize: number;
}

export type InstalledPackageDriverInspectionRunner = (
  pythonPath: string,
  sitePackagesRealPaths: string[],
  importedDriverType: string,
) => InstalledPackageInspection;

interface PendingReview {
  review: DesktopInstalledPackageDriverReview;
  source: string;
  expiresAtMs: number;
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

function canonicalDistribution(value: string): string {
  return value.toLowerCase().replace(/[-_.]+/g, "-");
}

function inspectionFailureDiagnostic(error: unknown): string | null {
  if (process.env.NODE_ENV !== "test" || !error || typeof error !== "object") return null;
  const details = error as { stderr?: unknown; stdout?: unknown; message?: unknown };
  const text = [details.stderr, details.stdout, details.message]
    .map((value) => Buffer.isBuffer(value) ? value.toString("utf8") : typeof value === "string" ? value : "")
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
  return text ? text.slice(0, 800) : null;
}

function exactKeys(value: Record<string, unknown>, expected: string[], label: string): void {
  const actual = Object.keys(value).sort();
  const canonical = [...expected].sort();
  if (actual.length !== canonical.length || actual.some((key, index) => key !== canonical[index])) {
    throw new Error(`${label} is invalid or contains unknown fields.`);
  }
}

function normalizeInspection(value: InstalledPackageInspection, expectedType: string): InstalledPackageInspection {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Installed package driver inspection returned an invalid result.");
  }
  exactKeys(value as unknown as Record<string, unknown>, [
    "importedDriverType", "distribution", "version", "moduleName", "className", "moduleRelativePath",
    "source", "sourceSha256", "sourceSize",
  ], "Installed package driver inspection result");
  const parts = expectedType.split(".");
  const className = parts.pop()!;
  const moduleName = parts.join(".");
  const distribution = canonicalDistribution(value.distribution);
  if (
    value.importedDriverType !== expectedType || value.moduleName !== moduleName || value.className !== className ||
    !DISTRIBUTION_PATTERN.test(distribution) || value.distribution !== distribution ||
    typeof value.version !== "string" || value.version.length < 1 || value.version.length > 256 ||
    /[\u0000-\u001f\u007f]/.test(value.version) ||
    typeof value.moduleRelativePath !== "string" || value.moduleRelativePath.length < 1 ||
    value.moduleRelativePath.length > 1_024 || value.moduleRelativePath.startsWith("/") ||
    value.moduleRelativePath.split("/").some((part) => !part || part === "." || part === "..") ||
    typeof value.source !== "string" || value.source.includes("\0") ||
    Buffer.byteLength(value.source) < 1 || Buffer.byteLength(value.source) > MAX_SOURCE_BYTES ||
    !SHA256_PATTERN.test(value.sourceSha256) || value.sourceSha256 !== sha256(value.source) ||
    !Number.isInteger(value.sourceSize) || value.sourceSize !== Buffer.byteLength(value.source)
  ) throw new Error("Installed package driver inspection returned inconsistent authority evidence.");
  return { ...value, distribution };
}

function sameArtifact(
  left: DesktopRuntimeFingerprint["packageArtifacts"][string],
  right: DesktopRuntimeFingerprint["packageArtifacts"][string],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function sameFingerprint(left: DesktopRuntimeFingerprint, right: DesktopRuntimeFingerprint): boolean {
  const { createdAt: _leftCreatedAt, ...leftIdentity } = left;
  const { createdAt: _rightCreatedAt, ...rightIdentity } = right;
  return canonicalJson(leftIdentity) === canonicalJson(rightIdentity);
}

function sameRuntimeLayout(left: DesktopRuntimeFingerprint, right: DesktopRuntimeFingerprint): boolean {
  return left.environment.pythonPath === right.environment.pythonPath &&
    left.python.executableRealPath === right.python.executableRealPath &&
    left.python.executableSha256 === right.python.executableSha256 &&
    canonicalJson(left.python.sitePackagesRealPaths) === canonicalJson(right.python.sitePackagesRealPaths);
}

export function inspectInstalledPackageDriverWithoutImport(
  pythonPath: string,
  sitePackagesRealPaths: string[],
  importedDriverType: string,
): InstalledPackageInspection {
  const script = [
    "import base64, hashlib, importlib.metadata as metadata, json, os, pathlib, re, stat, sys",
    "driver_type = sys.argv[1]",
    "package_path_inputs = json.loads(sys.argv[2])",
    "if not isinstance(package_path_inputs, list) or not package_path_inputs: raise ValueError('environment site-packages is unavailable')",
    "environment_package_paths = []",
    "for package_path_input in package_path_inputs:",
    "    if not isinstance(package_path_input, str) or not os.path.isabs(package_path_input): raise ValueError('invalid site-packages path')",
    "    package_path = pathlib.Path(package_path_input)",
    "    if package_path.resolve(strict=True) != package_path or package_path.is_symlink() or not package_path.is_dir(): raise ValueError('unsafe site-packages path')",
    "    environment_package_paths.append(package_path)",
    "for package_path in (str(path) for path in environment_package_paths):",
    "    if package_path and package_path not in sys.path: sys.path.append(package_path)",
    "if re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*(?:\\.[A-Za-z_][A-Za-z0-9_]*){2,63}', driver_type) is None: raise ValueError('invalid driver type')",
    "parts = driver_type.split('.')",
    "class_name = parts[-1]",
    "module_name = '.'.join(parts[:-1])",
    "module_path = '/'.join(parts[:-1])",
    "candidate_names = {module_path + '.py', module_path + '/__init__.py'}",
    "owners = []",
    "for package_path in environment_package_paths:",
    "    for distribution in metadata.distributions(path=[str(package_path)]):",
    "        matches = [item for item in (distribution.files or []) if item.as_posix() in candidate_names]",
    "        if len(matches) == 1:",
    "            owners.append((package_path, distribution, matches[0]))",
    "        elif len(matches) > 1:",
    "            raise ValueError('ambiguous module layout')",
    "if len(owners) != 1: raise ValueError('module must have one owning distribution')",
    "package_root, distribution, relative_item = owners[0]",
    "distribution_name = re.sub(r'[-_.]+', '-', distribution.metadata['Name'].lower())",
    "if re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,127}', distribution_name) is None: raise ValueError('invalid distribution name')",
    "source_path = pathlib.Path(distribution.locate_file(relative_item))",
    "resolved_path = source_path.resolve(strict=True)",
    "if not source_path.is_absolute() or source_path != resolved_path or source_path.is_symlink(): raise ValueError('module RECORD path contains a symbolic link')",
    "raw_metadata_path = pathlib.Path(getattr(distribution, '_path'))",
    "metadata_path = raw_metadata_path.resolve(strict=True)",
    "if raw_metadata_path != metadata_path or raw_metadata_path.is_symlink(): raise ValueError('unsafe distribution metadata path')",
    "if not metadata_path.is_relative_to(package_root): raise ValueError('distribution metadata escapes selected runtime')",
    "root = pathlib.Path(distribution.locate_file('')).resolve(strict=True)",
    "if root != package_root: raise ValueError('distribution base escapes selected runtime')",
    "try: relative_resolved = resolved_path.relative_to(root)",
    "except ValueError: raise ValueError('module escapes distribution root')",
    "for guarded_path in (metadata_path, resolved_path):",
    "    cursor = package_root",
    "    for component in guarded_path.relative_to(package_root).parts:",
    "        cursor = cursor / component",
    "        if cursor.is_symlink(): raise ValueError('package path contains symlink')",
    "cursor = root",
    "for component in relative_resolved.parts:",
    "    cursor = cursor / component",
    "    if cursor.is_symlink(): raise ValueError('module path contains symlink')",
    "flags = os.O_RDONLY | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NOFOLLOW', 0)",
    "descriptor = os.open(resolved_path, flags)",
    "try:",
    "    before = os.fstat(descriptor)",
    `    if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size < 1 or before.st_size > ${MAX_SOURCE_BYTES}: raise ValueError('unsafe module source')`,
    "    chunks = []",
    "    remaining = before.st_size + 1",
    "    while remaining > 0:",
    "        chunk = os.read(descriptor, min(remaining, 65536))",
    "        if not chunk: break",
    "        chunks.append(chunk); remaining -= len(chunk)",
    "    raw = b''.join(chunks)",
    "    after = os.fstat(descriptor)",
    "finally:",
    "    os.close(descriptor)",
    "if len(raw) != before.st_size or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns): raise ValueError('module changed during inspection')",
    "record_hash = getattr(relative_item, 'hash', None)",
    "record_size = getattr(relative_item, 'size', None)",
    "if record_hash is None or record_hash.mode != 'sha256' or record_size != len(raw): raise ValueError('module RECORD evidence is incomplete')",
    "try: expected_digest = base64.urlsafe_b64decode(record_hash.value + '=' * (-len(record_hash.value) % 4))",
    "except Exception: raise ValueError('module RECORD hash is invalid')",
    "if len(expected_digest) != 32 or hashlib.sha256(raw).digest() != expected_digest: raise ValueError('module source does not match RECORD')",
    "source = raw.decode('utf-8')",
    "import ast",
    "tree = ast.parse(source, filename=relative_item.as_posix())",
    "classes = [node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == class_name]",
    "if len(classes) != 1: raise ValueError('class is not defined exactly once in module')",
    "print(json.dumps({'importedDriverType': driver_type, 'distribution': distribution_name, 'version': distribution.version, 'moduleName': module_name, 'className': class_name, 'moduleRelativePath': relative_item.as_posix(), 'source': source, 'sourceSha256': hashlib.sha256(raw).hexdigest(), 'sourceSize': len(raw)}, sort_keys=True))",
  ].join("\n");
  let output: string;
  try {
    output = execFileSync(pythonPath, [
      "-I", "-S", "-B", "-c", script, importedDriverType, JSON.stringify(sitePackagesRealPaths),
    ], {
      windowsHide: true,
      encoding: "utf8",
      timeout: installedPackageInspectionTimeoutMs(),
      maxBuffer: 2 * 1024 * 1024,
      env: { ...platformSystemEnvironment(), PATH: isolatedExecutablePath(pythonPath), PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    const diagnostic = inspectionFailureDiagnostic(error);
    throw new Error(
      diagnostic
        ? `Installed package driver could not be resolved without importing package code: ${diagnostic}`
        : "Installed package driver could not be resolved without importing package code.",
    );
  }
  try {
    return JSON.parse(output) as InstalledPackageInspection;
  } catch {
    throw new Error("Installed package driver inspection returned invalid JSON.");
  }
}

export class DesktopInstalledPackageDriverService {
  private readonly reviewTtlMs: number;
  private readonly inspectionRunner: InstalledPackageDriverInspectionRunner;
  private readonly pendingReviews = new Map<string, PendingReview>();

  constructor(private readonly options: {
    driverAssistant: DesktopStationDriverAssistantService;
    runtimeEnvironmentService: DesktopRuntimeEnvironmentService;
    reviewTtlMs?: number;
    inspectionRunner?: InstalledPackageDriverInspectionRunner;
  }) {
    this.reviewTtlMs = options.reviewTtlMs ?? DEFAULT_REVIEW_TTL_MS;
    this.inspectionRunner = options.inspectionRunner ?? inspectInstalledPackageDriverWithoutImport;
    if (!Number.isSafeInteger(this.reviewTtlMs) || this.reviewTtlMs <= 0) {
      throw new Error("Installed package driver review TTL must be a positive integer.");
    }
  }

  async review(input: { draftId: string; importedDriverType: string }): Promise<DesktopInstalledPackageDriverReview> {
    exactKeys(input as unknown as Record<string, unknown>, ["draftId", "importedDriverType"], "Installed package driver review request");
    if (typeof input.importedDriverType !== "string" || !DRIVER_TYPE_PATTERN.test(input.importedDriverType)) {
      throw new Error("Installed package driver review requires an exact multi-segment Python type.");
    }
    const draft = this.options.driverAssistant.getDraft(input.draftId);
    if (!draft.importSource || !draft.importSource.instruments.some(({ driverType }) => driverType === input.importedDriverType)) {
      throw new Error("Installed package driver type is not present in this imported Station draft.");
    }
    const layoutFingerprint = this.options.runtimeEnvironmentService.fingerprint([]);
    const discovered = normalizeInspection(
      this.inspectionRunner(
        layoutFingerprint.environment.pythonPath,
        layoutFingerprint.python.sitePackagesRealPaths,
        input.importedDriverType,
      ),
      input.importedDriverType,
    );
    const requirement = `${discovered.distribution}==${discovered.version}`;
    const fingerprintBefore = this.options.runtimeEnvironmentService.fingerprint([requirement]);
    if (!sameRuntimeLayout(layoutFingerprint, fingerprintBefore)) {
      throw new Error("Selected runtime changed while the installed package driver was being resolved.");
    }
    const inspected = normalizeInspection(
      this.inspectionRunner(
        fingerprintBefore.environment.pythonPath,
        fingerprintBefore.python.sitePackagesRealPaths,
        input.importedDriverType,
      ),
      input.importedDriverType,
    );
    if (canonicalJson(discovered) !== canonicalJson(inspected)) {
      throw new Error("Installed package driver changed while its owning distribution was being resolved.");
    }
    const staticScan = await this.options.driverAssistant.inspectStaticSourceWithoutExecution({
      source: inspected.source,
      className: inspected.className,
      pythonPath: fingerprintBefore.environment.pythonPath,
    });
    const staticScanSha256 = sha256(canonicalJson(staticScan));
    const fingerprint = this.options.runtimeEnvironmentService.fingerprint([requirement]);
    if (!sameFingerprint(fingerprintBefore, fingerprint)) {
      throw new Error("Installed package driver runtime changed during static review.");
    }
    const artifact = fingerprint.packageArtifacts[inspected.distribution];
    const dependency = fingerprint.dependencies.find(({ distribution }) => distribution === inspected.distribution);
    if (
      !artifact || artifact.version !== inspected.version || artifact.editable || artifact.recordVerified !== true ||
      !dependency || dependency.markerApplies !== true || dependency.satisfied !== true ||
      dependency.installedVersion !== inspected.version ||
      dependency.distributionRecordSha256 !== artifact.recordSha256
    ) throw new Error("Installed package driver distribution is not an immutable, RECORD-verified runtime dependency.");
    const authority: DesktopInstalledPackageDriverAuthority = {
      schemaVersion: "qdevbot.installed-package-driver/1",
      importedDriverType: inspected.importedDriverType,
      distribution: inspected.distribution,
      version: inspected.version,
      moduleName: inspected.moduleName,
      className: inspected.className,
      moduleRelativePath: inspected.moduleRelativePath,
      moduleSourceSha256: inspected.sourceSha256,
      moduleSourceSize: inspected.sourceSize,
      staticScanPolicyRevision: "qdevbot.driver-static-scan/2",
      staticScanSha256,
      staticScan,
      runtimeFingerprintHash: fingerprint.fingerprintHash,
      pythonExecutableRealPath: fingerprint.python.executableRealPath,
      pythonExecutableSha256: fingerprint.python.executableSha256,
      packageArtifact: structuredClone(artifact),
    };
    const reviewToken = randomBytes(32).toString("hex");
    const expiresAtMs = Date.now() + this.reviewTtlMs;
    const preview = Buffer.from(inspected.source, "utf8").subarray(0, MAX_PREVIEW_BYTES).toString("utf8");
    const review: DesktopInstalledPackageDriverReview = {
      schemaVersion: "qdevbot.installed-package-driver-review/1",
      draftId: draft.draftId,
      draftRevision: draft.revision,
      authority,
      sourcePreview: preview,
      sourcePreviewTruncated: Buffer.byteLength(inspected.source) > MAX_PREVIEW_BYTES,
      userDriverCodeExecuted: false,
      reviewToken,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
    this.pendingReviews.set(reviewToken, { review: structuredClone(review), source: inspected.source, expiresAtMs });
    return structuredClone(review);
  }

  /** Reserved for the package-backed attachment transaction. The token is
   * one-shot per attempt: it is invalidated before any asynchronous recheck,
   * preventing concurrent or replayed attachment transactions. */
  async consumeReview(input: {
    draftId: string;
    expectedRevision: number;
    reviewToken: string;
  }): Promise<{ review: DesktopInstalledPackageDriverReview; source: string }> {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedRevision", "reviewToken",
    ], "Installed package driver review consumption request");
    if (
      typeof input.draftId !== "string" || !Number.isInteger(input.expectedRevision) || input.expectedRevision < 1 ||
      typeof input.reviewToken !== "string" || !/^[a-f0-9]{64}$/.test(input.reviewToken)
    ) throw new Error("Installed package driver review consumption request is invalid.");
    const pending = this.pendingReviews.get(input.reviewToken);
    if (!pending || pending.review.draftId !== input.draftId || pending.review.draftRevision !== input.expectedRevision) {
      throw new Error("Installed package driver review token is unknown, stale, or belongs to another draft.");
    }
    if (Date.now() >= pending.expiresAtMs) {
      this.pendingReviews.delete(input.reviewToken);
      throw new Error("Installed package driver review token has expired.");
    }
    this.pendingReviews.delete(input.reviewToken);
    const draft = this.options.driverAssistant.getDraft(input.draftId);
    if (draft.revision !== input.expectedRevision) throw new Error("Station draft changed after installed package review.");
    const requirement = `${pending.review.authority.distribution}==${pending.review.authority.version}`;
    const fingerprintBefore = this.options.runtimeEnvironmentService.fingerprint([requirement]);
    const inspected = normalizeInspection(
      this.inspectionRunner(
        fingerprintBefore.environment.pythonPath,
        fingerprintBefore.python.sitePackagesRealPaths,
        pending.review.authority.importedDriverType,
      ),
      pending.review.authority.importedDriverType,
    );
    const staticScan = await this.options.driverAssistant.inspectStaticSourceWithoutExecution({
      source: inspected.source,
      className: inspected.className,
      pythonPath: fingerprintBefore.environment.pythonPath,
    });
    const staticScanSha256 = sha256(canonicalJson(staticScan));
    const fingerprint = this.options.runtimeEnvironmentService.fingerprint([requirement]);
    if (!sameFingerprint(fingerprintBefore, fingerprint)) {
      throw new Error("Installed package driver runtime changed during review confirmation.");
    }
    const artifact = fingerprint.packageArtifacts[inspected.distribution];
    const currentAuthority: DesktopInstalledPackageDriverAuthority = {
      schemaVersion: "qdevbot.installed-package-driver/1",
      importedDriverType: inspected.importedDriverType,
      distribution: inspected.distribution,
      version: inspected.version,
      moduleName: inspected.moduleName,
      className: inspected.className,
      moduleRelativePath: inspected.moduleRelativePath,
      moduleSourceSha256: inspected.sourceSha256,
      moduleSourceSize: inspected.sourceSize,
      staticScanPolicyRevision: "qdevbot.driver-static-scan/2",
      staticScanSha256,
      staticScan,
      runtimeFingerprintHash: fingerprint.fingerprintHash,
      pythonExecutableRealPath: fingerprint.python.executableRealPath,
      pythonExecutableSha256: fingerprint.python.executableSha256,
      packageArtifact: structuredClone(artifact!),
    };
    if (!artifact || !sameArtifact(artifact, pending.review.authority.packageArtifact) ||
      JSON.stringify(currentAuthority) !== JSON.stringify(pending.review.authority)) {
      throw new Error("Installed package driver or selected runtime changed after review.");
    }
    const finalDraft = this.options.driverAssistant.getDraft(input.draftId);
    if (
      finalDraft.revision !== input.expectedRevision || !finalDraft.importSource ||
      !finalDraft.importSource.instruments.some(({ driverType }) => driverType === pending.review.authority.importedDriverType)
    ) throw new Error("Station draft changed during installed package driver review confirmation.");
    return { review: structuredClone(pending.review), source: inspected.source };
  }

  async attach(input: {
    draftId: string;
    expectedRevision: number;
    reviewToken: string;
    confirmed: true;
  }) {
    exactKeys(input as unknown as Record<string, unknown>, [
      "draftId", "expectedRevision", "reviewToken", "confirmed",
    ], "Installed package driver attach request");
    if (input.confirmed !== true) throw new Error("Installed package driver attachment requires explicit confirmation.");
    const consumed = await this.consumeReview({
      draftId: input.draftId,
      expectedRevision: input.expectedRevision,
      reviewToken: input.reviewToken,
    });
    return this.options.driverAssistant.attachInstalledPackageDriver({
      draftId: input.draftId,
      expectedRevision: input.expectedRevision,
      authority: consumed.review.authority,
      confirmed: true,
    });
  }
}
