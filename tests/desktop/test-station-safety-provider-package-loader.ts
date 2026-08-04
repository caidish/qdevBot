import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopAdapter } from "../../src/desktop/adapter.js";
import { DesktopConfigService } from "../../src/desktop/config-service.js";
import { DESKTOP_SCHEMA_VERSION, type DesktopRuntimeFingerprint, type DesktopStationControlDescriptorV1, type DesktopStationDraftValidation } from "../../src/desktop/contract.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import type { DesktopStationVerifiedRevisionBundle } from "../../src/desktop/station-profile-revision-service.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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

function request(method: "station.revision.promote", payload: { stationRevisionId: string }) {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: `provider-package-${method}`,
    sessionId: null,
    method,
    payload,
  } as const;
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
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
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
  chmodSync(join(path, "manifest.json"), input.mutate === "manifest-permissions" ? 0o644 : 0o600);
  writeFileSync(join(path, "provider.mjs"), input.mutate === "source-drift" ? `${input.source}\n// source drift\n` : input.source);
  chmodSync(join(path, "provider.mjs"), input.mutate === "entrypoint-permissions" ? 0o644 : 0o600);
  if (input.mutate === "directory-permissions") chmodSync(path, 0o755);
  if (input.mutate === "symlink") {
    const target = `${path}-target`;
    mkdirSync(target, { recursive: true, mode: 0o700 });
    chmodSync(target, 0o700);
    rmSync(path, { recursive: true, force: true });
    symlinkSync(target, path);
  }
}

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
