import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopAdapter } from "../../src/desktop/adapter.js";
import { DesktopConfigService } from "../../src/desktop/config-service.js";
import { DESKTOP_SCHEMA_VERSION, type DesktopRuntimeFingerprint, type DesktopStationControlDescriptorV1, type DesktopStationDraftValidation } from "../../src/desktop/contract.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import { DesktopStationSafetyProviderPackageService } from "../../src/desktop/station-safety-provider-package-service.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import type { DesktopStationVerifiedRevisionBundle } from "../../src/desktop/station-profile-revision-service.js";
import { suiteEnvironment } from "./suite-python.js";
import {
  expectPrivateMode,
  makePrivateModeAccessibleToOthers,
  restorePrivateMode,
} from "./posix-support.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(value: string | Buffer): string {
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

function request(method: "station.revision.promote", payload: { stationRevisionId: string }) {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: `provider-package-${method}`,
    sessionId: null,
    method,
    payload,
  } as const;
}

function packageRequest(method: string, payload: Record<string, unknown>) {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: `provider-package-${method}`,
    sessionId: null,
    method,
    payload,
  } as never;
}

function runtime(): DesktopRuntimeFingerprint {
  const identity = {
    schemaVersion: "qdevbot.runtime-fingerprint/1" as const,
    environment: { kind: "conda" as const, path: "/reviewed/runtime", pythonPath: "/reviewed/runtime/bin/python" },
    python: {
      executableRealPath: "/reviewed/runtime/bin/python",
      executableSha256: sha256("reviewed-python"),
      prefixRealPath: "/reviewed/runtime",
      basePrefixRealPath: "/reviewed/runtime",
      basePackagesIncluded: false,
      sitePackagesRealPaths: ["/reviewed/runtime/lib/python3.12/site-packages"],
      siteStartup: {
        policy: "hashed-not-executed-v1" as const,
        targetsAttested: false as const,
        sha256: sha256("reviewed-site-startup"),
        pthFileCount: 0,
        executablePthFileCount: 0,
      },
      version: "3.12.8",
      implementation: "CPython",
      platform: "macOS-15",
      machine: "arm64",
    },
    packages: { qcodes: "0.56.0", instrmcp: "0.1.0" },
    packageArtifacts: {},
    qcodesSchema: { path: "/reviewed/runtime/qcodes.schema.json", sha256: sha256("qcodes-schema") },
    dependencies: [{
      requirement: "reviewed-provider-sdk==1.0.0",
      distribution: "reviewed-provider-sdk",
      installedVersion: "1.0.0",
      markerApplies: true,
      satisfied: true,
    }],
  };
  return {
    ...identity,
    fingerprintHash: sha256(canonicalJson(identity)),
    createdAt: "2026-08-05T00:00:00.000Z",
  };
}

function providerSource(markerPath: string): string {
  return [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(markerPath)}, 'provider-source-executed\\n');`,
    "export default async function providerFactory(manifest) {",
    "  return {",
    "    providerId: manifest.providerId, providerRevision: manifest.providerRevision,",
    "    async checkHealth() { return { healthy: true, readbacks: [] }; },",
    "    async abort(operationId) { return { operationId, steps: [] }; },",
    "    async finalize(operationId) { return { operationId, steps: [] }; },",
    "    async readFinal(operationId) { return { operationId, readbacks: [] }; },",
    "  };",
    "}",
    "",
  ].join("\n");
}

function verifiedBundle(input: {
  providerId: string;
  providerRevision: string;
  runtimeFingerprint: DesktopRuntimeFingerprint;
}): DesktopStationVerifiedRevisionBundle {
  const stationRevisionId = sha256("provider-package-promotion-revision");
  const source = "class ReviewedMeter:\n    pass\n";
  const sourceSha256 = sha256(source);
  const descriptor: DesktopStationControlDescriptorV1 = {
    schemaVersion: "qdevbot.station-control/1",
    health: { readbacks: [{ instrument: "meter", parameter: "voltage" }], identityQueries: [] },
    safetyProvider: {
      providerId: input.providerId,
      providerRevision: input.providerRevision,
      abortSummary: "Abort the reviewed source.",
      finalizationSummary: "Return the reviewed source to its declared safe state.",
      finalReadbacks: [{ instrument: "meter", parameter: "voltage" }],
      preserveStateSupported: false,
    },
  };
  const stationYaml = [
    "instruments:",
    "  meter:",
    "    type: reviewed_meter.ReviewedMeter",
    "    address: USB0::0x1234::0x5678::INSTR",
    "",
  ].join("\n");
  const binding = {
    attachmentId: "00000000-0000-4000-8000-000000000001",
    reviewId: "00000000-0000-4000-8000-000000000002",
    driverRevisionId: sha256("reviewed-meter-driver"),
    sourceSha256,
    reviewedDigest: sha256("reviewed-meter-driver-review"),
    capabilityRevisionId: sha256("reviewed-meter-driver-capability"),
    moduleName: "reviewed_meter",
    className: "ReviewedMeter",
    dependencies: ["reviewed-provider-sdk==1.0.0"],
  };
  const driverManifest = {
    driverRevisionId: binding.driverRevisionId,
    sourceOrigin: "imported" as const,
    sourceFileName: "reviewed_meter.py",
    sourceSha256,
    sourceSize: Buffer.byteLength(source),
    moduleName: binding.moduleName,
    className: binding.className,
    dependencies: [...binding.dependencies],
    evidence: { manufacturer: "Reviewed Instruments", model: "ReviewedMeter", transport: "visa" as const },
    staticScan: {
      schemaVersion: "qdevbot.driver-static-scan/2" as const,
      policyRevision: "qdevbot.driver-static-scan/2" as const,
      syntaxValid: true,
      imports: [],
      classNames: [binding.className],
      constructorState: "declared" as const,
      keywordConstructorArguments: ["name", "address"],
      requiredKeywordConstructorArguments: ["name"],
      positionalOnlyConstructorArguments: [],
      requiredPositionalOnlyArguments: [],
      variadicPositional: false,
      variadicKeyword: false,
      parameterHints: ["voltage"],
      publicMethods: [],
      prohibitedFindings: [],
    },
    reviewedDigest: binding.reviewedDigest,
    reviewPolicyRevision: "qdevbot.driver-review/1" as const,
  };
  const normalizedModel = {
    schemaVersion: "qdevbot.station-yaml-builder/1" as const,
    instruments: [{
      name: "meter",
      driverRevisionId: binding.driverRevisionId,
      address: "USB0::0x1234::0x5678::INSTR",
      init: [],
      parameters: [{ path: "voltage", label: "Voltage", unit: "V" }],
    }],
  };
  const revision = {
    stationRevisionId,
    name: "Reviewed provider package Station",
    stationYamlSha256: sha256(stationYaml),
    normalizedModelSha256: sha256(JSON.stringify(normalizedModel)),
    controlDescriptorSha256: sha256(canonicalJson(descriptor)),
    runtimeFingerprintHash: input.runtimeFingerprint.fingerprintHash,
    qcodesVersion: input.runtimeFingerprint.packages.qcodes,
    qcodesSchemaSha256: input.runtimeFingerprint.qcodesSchema.sha256,
    driverBindings: [{
      driverRevisionId: binding.driverRevisionId,
      sourceSha256: binding.sourceSha256,
      reviewedDigest: binding.reviewedDigest,
      capabilityRevisionId: binding.capabilityRevisionId,
      moduleName: binding.moduleName,
      className: binding.className,
      dependencies: [...binding.dependencies],
    }],
    controlReadiness: "driver-unverified" as const,
    createdAt: "2026-08-05T00:00:00.000Z",
    executionEvidence: {
      userDriverCodeExecuted: false as const,
      candidateSourceExecuted: false as const,
      driverImported: false as const,
      instrumentInstantiated: false as const,
      deviceCommandSent: false as const,
      networkScanPerformed: false as const,
      connectivityChecked: false as const,
    },
  };
  return {
    revision,
    manifestSha256: sha256("provider-package-commit-manifest"),
    qcodesValidatedHash: sha256("provider-package-qcodes-validation"),
    stationYaml,
    normalizedModel,
    runtimeFingerprint: (() => {
      const { createdAt: _createdAt, ...immutable } = input.runtimeFingerprint;
      return immutable;
    })(),
    controlDescriptor: descriptor,
    drivers: [{
      binding,
      source,
      driverManifest,
      review: {
        schemaVersion: "qdevbot.driver-review/2" as const,
        reviewId: binding.reviewId,
        driverRevisionId: binding.driverRevisionId,
        sourceSha256: binding.sourceSha256,
        reviewedDigest: binding.reviewedDigest,
        policyRevision: "qdevbot.driver-review/1" as const,
        confirmed: true as const,
        reviewer: "local-user" as const,
        confirmedAt: "2026-08-05T00:00:00.000Z",
        draftId: "00000000-0000-4000-8000-000000000003",
        attachmentId: binding.attachmentId,
      },
    }],
  } as unknown as DesktopStationVerifiedRevisionBundle;
}

function writeProviderPackage(input: {
  configDirectory: string;
  providerId: string;
  providerRevision: string;
  source: string;
  mutate?: "absent" | "symlink" | "directory-permissions" | "manifest-permissions" | "entrypoint-permissions" | "manifest-tuple" | "manifest-hash" | "source-drift";
}): void {
  if (input.mutate === "absent") return;
  const path = join(input.configDirectory, "station-safety", "providers", input.providerId, input.providerRevision);
  for (const directory of [
    input.configDirectory,
    join(input.configDirectory, "station-safety"),
    join(input.configDirectory, "station-safety", "providers"),
    join(input.configDirectory, "station-safety", "providers", input.providerId),
    path,
  ]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    restorePrivateMode(directory, 0o700);
  }
  const implementationSha256 = sha256(input.source);
  const manifest = {
    schemaVersion: "qdevbot.station-safety-provider-package/1",
    providerId: input.mutate === "manifest-tuple" ? "wrong.provider" : input.providerId,
    providerRevision: input.providerRevision,
    implementationSha256: input.mutate === "manifest-hash" ? sha256("wrong-implementation") : implementationSha256,
    provenance: "station-owned-reviewed-package",
    entrypoint: "provider.mjs",
    reviewed: true,
  };
  writeFileSync(join(path, "manifest.json"), JSON.stringify(manifest));
  restorePrivateMode(join(path, "manifest.json"), 0o600);
  if (input.mutate === "manifest-permissions") {
    makePrivateModeAccessibleToOthers(join(path, "manifest.json"), 0o644);
  }
  writeFileSync(join(path, "provider.mjs"), input.mutate === "source-drift" ? `${input.source}\n// source drift\n` : input.source);
  restorePrivateMode(join(path, "provider.mjs"), 0o600);
  if (input.mutate === "entrypoint-permissions") {
    makePrivateModeAccessibleToOthers(join(path, "provider.mjs"), 0o644);
  }
  if (input.mutate === "directory-permissions") makePrivateModeAccessibleToOthers(path, 0o755);
  if (input.mutate === "symlink") {
    const target = `${path}-target`;
    mkdirSync(target, { recursive: true, mode: 0o700 });
    restorePrivateMode(target, 0o700);
    rmSync(path, { recursive: true, force: true });
    symlinkSync(target, path);
  }
}

function writeReviewSourcePackage(input: {
  root: string;
  providerId: string;
  providerRevision: string;
  source: string;
  manifest?: Partial<{
    providerId: string;
    providerRevision: string;
    implementationSha256: string;
    provenance: string;
  }>;
}): string {
  const sourcePath = join(input.root, "selected-provider-package");
  mkdirSync(sourcePath, { recursive: true, mode: 0o700 });
  restorePrivateMode(sourcePath, 0o700);
  const manifest = {
    schemaVersion: "qdevbot.station-safety-provider-package/1",
    providerId: input.providerId,
    providerRevision: input.providerRevision,
    implementationSha256: sha256(input.source),
    provenance: "station-owned-reviewed-package",
    entrypoint: "provider.mjs",
    reviewed: true,
    ...input.manifest,
  };
  writeFileSync(join(sourcePath, "manifest.json"), JSON.stringify(manifest));
  restorePrivateMode(join(sourcePath, "manifest.json"), 0o600);
  writeFileSync(join(sourcePath, "provider.mjs"), input.source);
  restorePrivateMode(join(sourcePath, "provider.mjs"), 0o600);
  return sourcePath;
}

async function reviewProviderPackage(adapter: DesktopAdapter, sourcePath: string) {
  return adapter.handle(packageRequest("station.safetyProvider.package.review", { sourcePath }));
}

function providerControlDescriptor(providerId: string, providerRevision: string): DesktopStationControlDescriptorV1 {
  return {
    schemaVersion: "qdevbot.station-control/1",
    health: { readbacks: [{ instrument: "source", parameter: "voltage" }], identityQueries: [] },
    safetyProvider: {
      providerId,
      providerRevision,
      abortSummary: "Abort the reviewed source.",
      finalizationSummary: "Return the reviewed source to its declared safe state.",
      finalReadbacks: [{ instrument: "source", parameter: "voltage" }],
      preserveStateSupported: false,
    },
  };
}

const productionValidationStationYaml = [
  "instruments:",
  "  source:",
  "    type: qcodes.instrument_drivers.mock_instruments.DummyInstrument",
  "    init:",
  "      gates: [voltage]",
  "",
].join("\n");

function createProductionAdapter(input: {
  configDirectory: string;
  bundle: DesktopStationVerifiedRevisionBundle;
  runtimeFingerprint: DesktopRuntimeFingerprint;
  staticReadiness: DesktopStationDraftValidation["controlReadiness"];
}) {
  const registryRoot = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-library-"));
  roots.push(registryRoot);
  const registry = new DesktopStationRegistry(join(registryRoot, "library"));
  const stationDraftService = {
    async validate(
      value: { name: string; stationYaml: string; controlDescriptorJson?: string },
      _runtime: unknown,
    ): Promise<DesktopStationDraftValidation> {
      return {
        importable: true,
        controlReady: false,
        controlReadiness: input.staticReadiness,
        validatedHash: input.bundle.qcodesValidatedHash,
        stationName: value.name,
        instruments: [{ name: "meter", driverType: "reviewed_meter.ReviewedMeter", driverImportStatus: "not-probed" }],
        issues: [],
        userDriverCodeExecuted: false,
        source: {
          sourceKind: "bundled-fallback",
          repositoryPath: "bundled:instrMCP",
          repositoryRef: "origin/main",
          revision: "1".repeat(40),
          stationExamplePath: "examples/station.yaml",
          stationExampleHash: sha256("station-example"),
          qcodesVersion: input.runtimeFingerprint.packages.qcodes!,
          qcodesSchemaPath: input.runtimeFingerprint.qcodesSchema.path,
          qcodesSchemaHash: input.runtimeFingerprint.qcodesSchema.sha256,
          pythonExecutableRealPath: input.runtimeFingerprint.python.executableRealPath,
          pythonExecutableSha256: input.runtimeFingerprint.python.executableSha256,
        },
      };
    },
    parseValidatedControlDescriptor(value: { controlDescriptorJson?: string; validatedHash: string }) {
      if (!value.controlDescriptorJson || !value.validatedHash) throw new Error("Expected frozen control descriptor.");
      return JSON.parse(value.controlDescriptorJson) as DesktopStationControlDescriptorV1;
    },
  };
  const revisionService = {
    getVerifiedCommittedRevisionBundle(stationRevisionId: string) {
      if (stationRevisionId !== input.bundle.revision.stationRevisionId) throw new Error("Unknown Station revision.");
      return structuredClone(input.bundle);
    },
    listVerifiedCommittedRevisions() { return [structuredClone(input.bundle.revision)]; },
    findVerifiedDriverExecutionAuthorizationRecord() { return null; },
  };
  const runtimeEnvironmentService = {
    fingerprint() { return structuredClone(input.runtimeFingerprint); },
  };
  return new DesktopAdapter({
    configService: new DesktopConfigService(input.configDirectory),
    stationRegistry: registry,
    stationDraftService: stationDraftService as never,
    stationProfileRevisionService: revisionService as never,
    runtimeEnvironmentService: runtimeEnvironmentService as never,
  });
}

describe("reviewed Station safety provider package promotion", () => {
  it("resolves a fully audited package through the public Adapter promotion path without importing provider.mjs", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.provider";
    const providerRevision = sha256(source);
    writeProviderPackage({ configDirectory, providerId, providerRevision, source });
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const adapter = createProductionAdapter({
      configDirectory,
      bundle,
      runtimeFingerprint: fingerprint,
      staticReadiness: "driver-unverified",
    });

    const response = await adapter.handle(request("station.revision.promote", {
      stationRevisionId: bundle.revision.stationRevisionId,
    }));

    expect(response).toMatchObject({
      ok: true,
      payload: {
        station: { controlReadiness: "driver-unverified" },
        promotion: { providerResolved: true, controlReadiness: "driver-unverified" },
      },
    });
    if (response.ok) {
      expect(response.payload.station.executionTrustStatus).toBeUndefined();
      expect(response.payload.station.executionTrustStatus).not.toBe("authorized");
      expect(response.payload.station.executionTrustStatus).not.toBe("bundled-pinned");
    }
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    "absent",
    "symlink",
    "directory-permissions",
    "manifest-permissions",
    "entrypoint-permissions",
    "manifest-tuple",
    "manifest-hash",
    "source-drift",
  ] as const)("keeps a %s provider package unresolved without executing its source", async (mutate) => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-negative-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.provider";
    const providerRevision = sha256(source);
    writeProviderPackage({ configDirectory, providerId, providerRevision, source, mutate });
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const adapter = createProductionAdapter({
      configDirectory,
      bundle,
      runtimeFingerprint: fingerprint,
      staticReadiness: "provider-unavailable",
    });

    const response = await adapter.handle(request("station.revision.promote", {
      stationRevisionId: bundle.revision.stationRevisionId,
    }));

    expect(response).toMatchObject({
      ok: true,
      payload: {
        station: { controlReadiness: "provider-unavailable" },
        promotion: { providerResolved: false, controlReadiness: "provider-unavailable" },
      },
    });
    expect(existsSync(marker)).toBe(false);
  });
});

describe("public reviewed Station safety provider package management", () => {
  it("exposes package RPCs and the manifest-last install fault phase in typed public contracts", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-contract-"));
    roots.push(root);
    const sourcePath = join(root, "provider-package-contract.ts");
    const contractPath = join(process.cwd(), "src", "desktop", "contract.js");
    const servicePath = join(process.cwd(), "src", "desktop", "station-safety-provider-package-service.js");
    writeFileSync(sourcePath, [
      `import type { DesktopRequestPayloads, DesktopResponsePayloads } from ${JSON.stringify(contractPath)};`,
      `import { DesktopStationSafetyProviderPackageService } from ${JSON.stringify(servicePath)};`,
      `const review: DesktopRequestPayloads["station.safetyProvider.package.review"] = { sourcePath: "/selected/provider" };`,
      `const install: DesktopRequestPayloads["station.safetyProvider.package.install"] = { reviewToken: "exact-token", confirmed: true };`,
      `const list: DesktopRequestPayloads["station.safetyProvider.package.list"] = {};`,
      `declare const reviewed: DesktopResponsePayloads["station.safetyProvider.package.review"];`,
      `declare const installed: DesktopResponsePayloads["station.safetyProvider.package.install"];`,
      `declare const listed: DesktopResponsePayloads["station.safetyProvider.package.list"];`,
      `const service = new DesktopStationSafetyProviderPackageService({ configDirectory: "/tmp/qdevbot-provider-contract", faultInjector: (phase) => { const exact: "after-provider-publish" = phase; void exact; } });`,
      "void review; void install; void list; void reviewed; void installed; void listed; void service;",
      "",
    ].join("\n"));
    try {
      execFileSync(
        process.execPath,
        [
          join(process.cwd(), "node_modules", "typescript", "lib", "tsc.js"),
          "--noEmit", "--strict", "--target", "ES2022", "--module", "NodeNext",
          "--moduleResolution", "NodeNext", "--skipLibCheck", sourcePath,
        ],
        { cwd: process.cwd(), encoding: "utf8", stdio: "pipe" },
      );
    } catch (error) {
      const compile = error as { stdout?: string; stderr?: string };
      throw new Error(`${compile.stdout ?? ""}\n${compile.stderr ?? ""}`.trim());
    }
  });

  it("reviews, atomically installs, lists, and resolves an exact package without executing provider.mjs", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-public-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.public-provider";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const adapter = createProductionAdapter({
      configDirectory,
      bundle,
      runtimeFingerprint: fingerprint,
      staticReadiness: "driver-unverified",
    });

    const reviewed = await reviewProviderPackage(adapter, sourcePath);
    expect(reviewed).toMatchObject({
      ok: true,
      payload: {
        review: {
          schemaVersion: "qdevbot.station-safety-provider-package-review/1",
          providerId,
          providerRevision,
          implementationSha256: providerRevision,
          provenance: "station-owned-reviewed-package",
          entrypoint: "provider.mjs",
          source: {
            packageRealPath: realpathSync(sourcePath),
            manifestSha256: sha256(readFileSync(join(sourcePath, "manifest.json"))),
            entrypointSha256: providerRevision,
          },
          target: {
            providerId,
            providerRevision,
            implementationSha256: providerRevision,
            packageRelativePath: `station-safety/providers/${providerId}/${providerRevision}`,
          },
          reviewToken: expect.any(String),
          expiresAt: expect.any(String),
        },
      },
    });
    expect(existsSync(marker)).toBe(false);
    const review = (reviewed.payload as any).review;
    expect(Date.parse(review.expiresAt)).toBeGreaterThan(Date.now());

    const installed = await adapter.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken: review.reviewToken,
      confirmed: true,
    }));
    expect(installed).toMatchObject({
      ok: true,
      payload: {
        package: {
          providerId,
          providerRevision,
          implementationSha256: providerRevision,
          provenance: "station-owned-reviewed-package",
          packageRelativePath: `station-safety/providers/${providerId}/${providerRevision}`,
          valid: true,
          activeResolvable: true,
        },
      },
    });
    const targetPath = join(configDirectory, "station-safety", "providers", providerId, providerRevision);
    expect(lstatSync(targetPath).isSymbolicLink()).toBe(false);
    expectPrivateMode(targetPath, 0o700);
    expectPrivateMode(join(targetPath, "manifest.json"), 0o600);
    expectPrivateMode(join(targetPath, "provider.mjs"), 0o600);
    expect(readFileSync(join(targetPath, "manifest.json"))).toEqual(readFileSync(join(sourcePath, "manifest.json")));
    expect(readFileSync(join(targetPath, "provider.mjs"))).toEqual(readFileSync(join(sourcePath, "provider.mjs")));
    expect(readdirSync(join(configDirectory, "station-safety", "providers", providerId)))
      .toEqual([providerRevision]);
    expect(existsSync(marker)).toBe(false);

    expect(await adapter.handle(packageRequest("station.safetyProvider.package.list", {}))).toMatchObject({
      ok: true,
      payload: {
        packages: [{
          providerId,
          providerRevision,
          implementationSha256: providerRevision,
          provenance: "station-owned-reviewed-package",
          packageRelativePath: `station-safety/providers/${providerId}/${providerRevision}`,
          valid: true,
          activeResolvable: true,
          issues: [],
        }],
      },
    });
    expect(await adapter.handle(request("station.revision.promote", {
      stationRevisionId: bundle.revision.stationRevisionId,
    }))).toMatchObject({
      ok: true,
      payload: {
        station: { controlReadiness: "driver-unverified" },
        promotion: { providerResolved: true, controlReadiness: "driver-unverified" },
      },
    });
    expect(existsSync(marker)).toBe(false);

    expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken: review.reviewToken,
      confirmed: true,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/used|replay|expired|invalid/i) } });
    expect(readFileSync(join(targetPath, "provider.mjs"))).toEqual(Buffer.from(source));
  });

  it("rejects symlink-selected packages and entrypoints at the public review boundary without execution", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-public-symlink-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.symlink-provider";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const adapter = createProductionAdapter({ configDirectory, bundle, runtimeFingerprint: fingerprint, staticReadiness: "driver-unverified" });
    const linkedPackage = join(root, "selected-provider-link");
    symlinkSync(sourcePath, linkedPackage);

    expect(await reviewProviderPackage(adapter, linkedPackage)).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/symbolic|symlink|regular.*directory|unsafe/i) },
    });
    const linkedEntrypointTarget = join(root, "linked-provider.mjs");
    writeFileSync(linkedEntrypointTarget, source);
    restorePrivateMode(linkedEntrypointTarget, 0o600);
    rmSync(join(sourcePath, "provider.mjs"));
    symlinkSync(linkedEntrypointTarget, join(sourcePath, "provider.mjs"));
    expect(await reviewProviderPackage(adapter, sourcePath)).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/linked|symbolic|symlink|regular/i) },
    });
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(configDirectory, "station-safety", "providers", providerId, providerRevision))).toBe(false);
  });

  it("requires literal confirmation and exact request shapes without consuming a valid review token", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-public-shape-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const source = providerSource(join(root, "provider-source-executed.txt"));
    const providerId = "reviewed.shape-provider";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const adapter = createProductionAdapter({ configDirectory, bundle, runtimeFingerprint: fingerprint, staticReadiness: "driver-unverified" });

    expect(await adapter.handle(packageRequest("station.safetyProvider.package.review", {
      sourcePath,
      trusted: true,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown fields|invalid/i) } });
    const reviewed = await reviewProviderPackage(adapter, sourcePath);
    expect(reviewed.ok).toBe(true);
    const reviewToken = (reviewed.payload as any).review.reviewToken as string;
    expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken: `${reviewToken}x`,
      confirmed: true,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/token|unknown|invalid/i) } });
    for (const payload of [
      { reviewToken, confirmed: false },
      { reviewToken },
      { reviewToken, confirmed: "true" },
      { reviewToken, confirmed: true, providerId },
    ]) {
      expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", payload))).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/confirm|unknown fields|invalid/i) },
      });
    }
    expect(await adapter.handle(packageRequest("station.safetyProvider.package.list", { includeInvalid: false })))
      .toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown fields|invalid/i) } });

    expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken,
      confirmed: true,
    }))).toMatchObject({ ok: true, payload: { package: { providerId, valid: true } } });
  });

  it("rejects review-token replay by another Adapter without consuming the issuing Adapter token", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-public-cross-adapter-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const source = providerSource(join(root, "provider-source-executed.txt"));
    const providerId = "reviewed.adapter-bound-provider";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const issuer = createProductionAdapter({ configDirectory, bundle, runtimeFingerprint: fingerprint, staticReadiness: "driver-unverified" });
    const other = createProductionAdapter({ configDirectory, bundle, runtimeFingerprint: fingerprint, staticReadiness: "driver-unverified" });
    const reviewed = await reviewProviderPackage(issuer, sourcePath);
    expect(reviewed.ok).toBe(true);
    const reviewToken = (reviewed.payload as any).review.reviewToken as string;

    expect(await other.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken,
      confirmed: true,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown|invalid|replay/i) } });
    expect(existsSync(join(configDirectory, "station-safety", "providers", providerId, providerRevision))).toBe(false);
    expect(await issuer.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken,
      confirmed: true,
    }))).toMatchObject({ ok: true, payload: { package: { providerId, valid: true } } });
  });

  it("expires review tokens and leaves no partial target package", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-08-05T00:00:00.000Z"));
      const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-public-expiry-"));
      roots.push(root);
      const configDirectory = join(root, "config");
      mkdirSync(configDirectory, { recursive: true });
      const source = providerSource(join(root, "provider-source-executed.txt"));
      const providerId = "reviewed.expiring-provider";
      const providerRevision = sha256(source);
      const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
      const fingerprint = runtime();
      const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
      const adapter = createProductionAdapter({ configDirectory, bundle, runtimeFingerprint: fingerprint, staticReadiness: "driver-unverified" });
      const reviewed = await reviewProviderPackage(adapter, sourcePath);
      expect(reviewed.ok).toBe(true);
      const reviewToken = (reviewed.payload as any).review.reviewToken as string;
      vi.setSystemTime(new Date("2026-08-06T00:00:00.000Z"));

      expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", {
        reviewToken,
        confirmed: true,
      }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/expired|invalid/i) } });
      expect(existsSync(join(configDirectory, "station-safety", "providers", providerId, providerRevision))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["entrypoint source", "source"],
    ["manifest tuple", "tuple"],
    ["manifest implementation hash", "hash"],
  ] as const)("fails closed when the reviewed %s drifts before install", async (_label, mutation) => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-public-drift-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.drift-provider";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const adapter = createProductionAdapter({ configDirectory, bundle, runtimeFingerprint: fingerprint, staticReadiness: "driver-unverified" });
    const reviewed = await reviewProviderPackage(adapter, sourcePath);
    expect(reviewed.ok).toBe(true);
    const reviewToken = (reviewed.payload as any).review.reviewToken as string;
    if (mutation === "source") {
      writeFileSync(join(sourcePath, "provider.mjs"), `${source}\n// drifted after review\n`);
      restorePrivateMode(join(sourcePath, "provider.mjs"), 0o600);
    } else {
      const manifest = JSON.parse(readFileSync(join(sourcePath, "manifest.json"), "utf8"));
      if (mutation === "tuple") manifest.providerId = "reviewed.other-provider";
      else manifest.implementationSha256 = sha256("wrong implementation");
      writeFileSync(join(sourcePath, "manifest.json"), JSON.stringify(manifest));
      restorePrivateMode(join(sourcePath, "manifest.json"), 0o600);
    }

    expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken,
      confirmed: true,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/changed|drift|stale|hash|identity|invalid/i) } });
    const targetPath = join(configDirectory, "station-safety", "providers", providerId, providerRevision);
    expect(existsSync(targetPath)).toBe(false);
    const providerRoot = join(configDirectory, "station-safety", "providers", providerId);
    if (existsSync(providerRoot)) expect(readdirSync(providerRoot).filter((name) => name.startsWith(".install-"))).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it("revalidates installed packages for list and promotion instead of trusting stale catalog state", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-public-list-drift-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.list-provider";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const adapter = createProductionAdapter({ configDirectory, bundle, runtimeFingerprint: fingerprint, staticReadiness: "provider-unavailable" });
    const reviewed = await reviewProviderPackage(adapter, sourcePath);
    expect(reviewed.ok).toBe(true);
    const reviewToken = (reviewed.payload as any).review.reviewToken as string;
    expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken,
      confirmed: true,
    }))).toMatchObject({ ok: true });
    const targetPath = join(configDirectory, "station-safety", "providers", providerId, providerRevision);
    writeFileSync(join(targetPath, "provider.mjs"), `${source}\n// installed package drift\n`);
    restorePrivateMode(join(targetPath, "provider.mjs"), 0o600);

    expect(await adapter.handle(packageRequest("station.safetyProvider.package.list", {}))).toMatchObject({
      ok: true,
      payload: {
        packages: [{
          providerId,
          providerRevision,
          valid: false,
          activeResolvable: false,
          issues: [expect.stringMatching(/hash|changed|drift|invalid/i)],
        }],
      },
    });
    expect(await adapter.handle(request("station.revision.promote", {
      stationRevisionId: bundle.revision.stationRevisionId,
    }))).toMatchObject({
      ok: true,
      payload: {
        station: { controlReadiness: "provider-unavailable" },
        promotion: { providerResolved: false, controlReadiness: "provider-unavailable" },
      },
    });
    expect(existsSync(marker)).toBe(false);
  });

  it("feeds public package installation into the production default Station draft validator and revokes it after drift", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-production-validator-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.production-validator";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const selectedEnvironment = suiteEnvironment();
    const runtimeEnvironmentService = new DesktopRuntimeEnvironmentService({
      configDirectory,
      processEnvironment: {},
      condaEnvironmentRunner: () => [selectedEnvironment.path],
    });
    const adapter = new DesktopAdapter({
      configService: new DesktopConfigService(configDirectory),
      runtimeEnvironmentService,
    });
    expect(await adapter.handle(packageRequest("runtime.environment.select", {
      kind: selectedEnvironment.kind,
      path: selectedEnvironment.path,
    }))).toMatchObject({ ok: true, payload: { environment: { selected: true, status: "ready" } } });
    const reviewed = await reviewProviderPackage(adapter, sourcePath);
    expect(reviewed.ok).toBe(true);
    expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken: (reviewed.payload as any).review.reviewToken,
      confirmed: true,
    }))).toMatchObject({ ok: true, payload: { package: { activeResolvable: true } } });

    const validationPayload = {
      name: "Production provider validator",
      stationYaml: productionValidationStationYaml,
      controlDescriptorJson: JSON.stringify(providerControlDescriptor(providerId, providerRevision)),
    };
    expect(await adapter.handle(packageRequest("station.draft.validate", validationPayload))).toMatchObject({
      ok: true,
      payload: {
        validation: {
          importable: true,
          controlReady: false,
          controlReadiness: "driver-unverified",
          userDriverCodeExecuted: false,
        },
      },
    });
    expect(existsSync(marker)).toBe(false);

    const installedEntrypoint = join(
      configDirectory,
      "station-safety",
      "providers",
      providerId,
      providerRevision,
      "provider.mjs",
    );
    writeFileSync(installedEntrypoint, `${source}\n// drift after successful validation\n`);
    restorePrivateMode(installedEntrypoint, 0o600);
    expect(await adapter.handle(packageRequest("station.draft.validate", validationPayload))).toMatchObject({
      ok: true,
      payload: {
        validation: {
          importable: true,
          controlReady: false,
          controlReadiness: "provider-unavailable",
          userDriverCodeExecuted: false,
        },
      },
    });
    expect(existsSync(marker)).toBe(false);
  }, 30_000);

  it("never overwrites an existing exact target when a fresh public review token is installed", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-existing-target-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.existing-target";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const adapter = createProductionAdapter({ configDirectory, bundle, runtimeFingerprint: fingerprint, staticReadiness: "driver-unverified" });
    const firstReview = await reviewProviderPackage(adapter, sourcePath);
    const firstToken = (firstReview.payload as any).review.reviewToken as string;
    expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken: firstToken,
      confirmed: true,
    }))).toMatchObject({ ok: true });
    const targetPath = join(configDirectory, "station-safety", "providers", providerId, providerRevision);
    const targetSnapshot = () => ({
      entries: readdirSync(targetPath).sort(),
      directoryIdentity: (() => {
        const value = statSync(targetPath);
        return { dev: value.dev, ino: value.ino, nlink: value.nlink, mode: value.mode & 0o777, mtimeMs: value.mtimeMs, ctimeMs: value.ctimeMs };
      })(),
      manifest: readFileSync(join(targetPath, "manifest.json")),
      manifestIdentity: (() => {
        const value = statSync(join(targetPath, "manifest.json"));
        return { dev: value.dev, ino: value.ino, nlink: value.nlink, mode: value.mode & 0o777, size: value.size, mtimeMs: value.mtimeMs, ctimeMs: value.ctimeMs };
      })(),
      entrypoint: readFileSync(join(targetPath, "provider.mjs")),
      entrypointIdentity: (() => {
        const value = statSync(join(targetPath, "provider.mjs"));
        return { dev: value.dev, ino: value.ino, nlink: value.nlink, mode: value.mode & 0o777, size: value.size, mtimeMs: value.mtimeMs, ctimeMs: value.ctimeMs };
      })(),
    });
    const before = targetSnapshot();
    const freshReview = await reviewProviderPackage(adapter, sourcePath);
    const freshToken = (freshReview.payload as any).review.reviewToken as string;
    expect(freshToken).not.toBe(firstToken);

    expect(await adapter.handle(packageRequest("station.safetyProvider.package.install", {
      reviewToken: freshToken,
      confirmed: true,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/exists|overwrite|target/i) } });
    expect(targetSnapshot()).toEqual(before);
    const providerRoot = join(configDirectory, "station-safety", "providers", providerId);
    expect(readdirSync(providerRoot).filter((name) => name.startsWith(".install-") || name.endsWith(".temp"))).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it.each([
    ["package directory permissions", "directory-permissions"],
    ["manifest permissions", "manifest-permissions"],
    ["entrypoint permissions", "entrypoint-permissions"],
    ["manifest hardlink", "manifest-hardlink"],
    ["entrypoint hardlink", "entrypoint-hardlink"],
  ] as const)("rejects unsafe public review source %s without execution or installation", async (_label, mutation) => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-public-source-negative-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.source-negative";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    if (mutation === "directory-permissions") makePrivateModeAccessibleToOthers(sourcePath, 0o755);
    if (mutation === "manifest-permissions") makePrivateModeAccessibleToOthers(join(sourcePath, "manifest.json"), 0o644);
    if (mutation === "entrypoint-permissions") makePrivateModeAccessibleToOthers(join(sourcePath, "provider.mjs"), 0o644);
    if (mutation === "manifest-hardlink") linkSync(join(sourcePath, "manifest.json"), join(root, "manifest-hardlink.json"));
    if (mutation === "entrypoint-hardlink") linkSync(join(sourcePath, "provider.mjs"), join(root, "provider-hardlink.mjs"));
    const fingerprint = runtime();
    const bundle = verifiedBundle({ providerId, providerRevision, runtimeFingerprint: fingerprint });
    const adapter = createProductionAdapter({ configDirectory, bundle, runtimeFingerprint: fingerprint, staticReadiness: "driver-unverified" });

    expect(await reviewProviderPackage(adapter, sourcePath)).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/private|permission|0600|0700|linked|link/i) },
    });
    expect(existsSync(join(configDirectory, "station-safety", "providers", providerId, providerRevision))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps a manifest-last partial target fail-closed while cleaning only random staging after a provider-publish fault", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-publish-fault-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.publish-fault";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const observedPhases: string[] = [];
    const service = new DesktopStationSafetyProviderPackageService({
      configDirectory,
      faultInjector: (phase) => {
        observedPhases.push(phase);
        if (phase === "after-provider-publish") throw new Error("injected after provider publish");
      },
    });
    const review = service.review(sourcePath);

    expect(() => service.install(review.reviewToken)).toThrow(/injected after provider publish/i);
    expect(observedPhases).toContain("after-provider-publish");
    const providerRoot = join(configDirectory, "station-safety", "providers", providerId);
    const targetPath = join(providerRoot, providerRevision);
    expect(readdirSync(targetPath)).toEqual(["provider.mjs"]);
    expect(readFileSync(join(targetPath, "provider.mjs"))).toEqual(Buffer.from(source));
    expect(existsSync(join(targetPath, "manifest.json"))).toBe(false);
    expect(readdirSync(providerRoot).filter((name) => name.startsWith(".install-") || name.endsWith(".temp"))).toEqual([]);
    expect(service.list()).toEqual([expect.objectContaining({
      providerId,
      providerRevision,
      valid: false,
      activeResolvable: false,
      issues: [expect.any(String)],
    })]);
    expect(existsSync(marker)).toBe(false);
  });

  it("preserves foreign content injected into a claimed target while cleaning only its own manifest-last files", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-foreign-publish-fault-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.foreign-publish-fault";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const targetPath = join(configDirectory, "station-safety", "providers", providerId, providerRevision);
    const sentinelPath = join(targetPath, "foreign-sentinel.txt");
    const service = new DesktopStationSafetyProviderPackageService({
      configDirectory,
      faultInjector: (phase) => {
        if (phase !== "after-provider-publish") return;
        writeFileSync(sentinelPath, "foreign content must survive\n", { mode: 0o600 });
        restorePrivateMode(sentinelPath, 0o600);
        throw new Error("injected foreign sentinel after provider publish");
      },
    });
    const review = service.review(sourcePath);

    expect(() => service.install(review.reviewToken)).toThrow(/foreign sentinel/i);
    expect(existsSync(targetPath)).toBe(true);
    expect(readdirSync(targetPath).sort()).toEqual(["foreign-sentinel.txt", "provider.mjs"]);
    expect(readFileSync(sentinelPath, "utf8")).toBe("foreign content must survive\n");
    expect(readFileSync(join(targetPath, "provider.mjs"))).toEqual(Buffer.from(source));
    expect(existsSync(join(targetPath, "manifest.json"))).toBe(false);
    const providerRoot = join(configDirectory, "station-safety", "providers", providerId);
    expect(readdirSync(providerRoot).filter((name) => name.startsWith(".install-") || name.endsWith(".temp"))).toEqual([]);
    expect(service.list()).toEqual([expect.objectContaining({
      providerId,
      providerRevision,
      valid: false,
      activeResolvable: false,
      issues: [expect.any(String)],
    })]);
    expect(existsSync(marker)).toBe(false);
  });

  it("never unlinks a foreign same-name provider replacement after the target publish boundary", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-provider-package-same-name-replacement-"));
    roots.push(root);
    const configDirectory = join(root, "config");
    mkdirSync(configDirectory, { recursive: true });
    const marker = join(root, "provider-source-executed.txt");
    const source = providerSource(marker);
    const providerId = "reviewed.same-name-replacement";
    const providerRevision = sha256(source);
    const sourcePath = writeReviewSourcePackage({ root, providerId, providerRevision, source });
    const targetPath = join(configDirectory, "station-safety", "providers", providerId, providerRevision);
    const installedEntrypoint = join(targetPath, "provider.mjs");
    const foreignSource = "foreign same-name content must survive\n";
    const service = new DesktopStationSafetyProviderPackageService({
      configDirectory,
      faultInjector: (phase) => {
        if (phase !== "after-provider-publish") return;
        rmSync(installedEntrypoint);
        writeFileSync(installedEntrypoint, foreignSource, { mode: 0o600 });
        restorePrivateMode(installedEntrypoint, 0o600);
        throw new Error("injected same-name foreign replacement");
      },
    });
    const review = service.review(sourcePath);

    expect(() => service.install(review.reviewToken)).toThrow(/same-name foreign replacement|changed ownership.*preserved/i);
    expect(readdirSync(targetPath)).toEqual(["provider.mjs"]);
    expect(readFileSync(installedEntrypoint, "utf8")).toBe(foreignSource);
    expect(existsSync(join(targetPath, "manifest.json"))).toBe(false);
    const providerRoot = join(configDirectory, "station-safety", "providers", providerId);
    expect(readdirSync(providerRoot).filter((name) => name.startsWith(".install-") || name.endsWith(".temp"))).toEqual([]);
    expect(service.list()).toEqual([expect.objectContaining({
      providerId,
      providerRevision,
      valid: false,
      activeResolvable: false,
      issues: [expect.any(String)],
    })]);
    expect(existsSync(marker)).toBe(false);
  });
});
