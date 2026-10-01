import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DesktopRuntimeFingerprint,
  DesktopStationDriverExecutionAuthorization,
  DesktopStationDriverExecutionAuthorizationReceipt,
  DesktopStationDriverProbeEvidence,
  DesktopStationDriverProbeReceipt,
  DesktopStationControlDescriptorV1,
  DesktopStationDraftValidation,
} from "../../src/desktop/contract.js";
import {
  DesktopStationPromotionService,
  type DesktopStationPromotionServiceOptions,
} from "../../src/desktop/station-promotion-service.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import { DesktopStationDraftService } from "../../src/desktop/station-draft-service.js";
import { DesktopStationDriverAssistantService } from "../../src/desktop/station-driver-assistant-service.js";
import { DesktopStationDriverProbeService } from "../../src/desktop/station-driver-probe-service.js";
import {
  DesktopStationProfileRevisionService,
  type DesktopStationVerifiedRevisionBundle,
} from "../../src/desktop/station-profile-revision-service.js";
import { DesktopStationRegistry, stationDriverProbeAuthorityHash } from "../../src/desktop/station-registry.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";
import {
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
} from "../../src/desktop/simulated-station-provider.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function hash(value: string): string {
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

type FrozenRuntimeFingerprint = Omit<DesktopRuntimeFingerprint, "createdAt">;

function runtimeIdentity(suffix = "", dependencies = ["alpha-sdk==1.0.0", "beta-sdk==2.0.0", "shared-sdk==3.0.0"]): FrozenRuntimeFingerprint {
  const identity = {
    schemaVersion: "qdevbot.runtime-fingerprint/1" as const,
    environment: {
      kind: "conda" as const,
      path: "/controlled/runtime",
      pythonPath: "/controlled/runtime/bin/python",
    },
    python: {
      executableRealPath: "/controlled/runtime/bin/python",
      executableSha256: hash(`python${suffix}`),
      prefixRealPath: "/controlled/runtime",
      basePrefixRealPath: "/controlled/runtime",
      basePackagesIncluded: false,
      sitePackagesRealPaths: ["/controlled/runtime/lib/python3.12/site-packages"],
      siteStartup: {
        policy: "hashed-not-executed-v1" as const,
        targetsAttested: false as const,
        sha256: hash("site-startup"),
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
    qcodesSchema: {
      path: "/controlled/runtime/qcodes/station.schema.json",
      sha256: hash("qcodes-schema"),
    },
    dependencies: dependencies.map((requirement) => ({
      requirement,
      distribution: requirement.split(/[<>=!~]/, 1)[0]!.toLowerCase(),
      installedVersion: requirement.match(/[0-9]+(?:\.[0-9]+)*/)?.[0] ?? "1.0.0",
      markerApplies: true,
      satisfied: true,
    })),
  };
  return { ...identity, fingerprintHash: hash(canonicalJson(identity)) };
}

function managedRuntimeIdentity(
  release: string,
  dependencies = ["alpha-sdk==1.0.0", "beta-sdk==2.0.0", "shared-sdk==3.0.0"],
): FrozenRuntimeFingerprint {
  const root = `/controlled/runtime/releases/${release}`;
  const base = runtimeIdentity(release, dependencies);
  const identity = {
    ...base,
    environment: {
      kind: "managed" as const,
      path: "/controlled/runtime/managed",
      pythonPath: "/controlled/runtime/managed/bin/python",
    },
    python: {
      ...base.python,
      executableRealPath: `${root}/bin/python`,
      prefixRealPath: root,
      basePrefixRealPath: root,
      sitePackagesRealPaths: [`${root}/lib/python3.12/site-packages`],
    },
    qcodesSchema: { ...base.qcodesSchema, path: `${root}/qcodes/station.schema.json` },
  };
  const { fingerprintHash: _fingerprintHash, ...unsigned } = identity;
  return { ...unsigned, fingerprintHash: hash(canonicalJson(unsigned)) };
}

const descriptor: DesktopStationControlDescriptorV1 = {
  schemaVersion: "qdevbot.station-control/1",
  health: {
    readbacks: [{ instrument: "meter", parameter: "voltage" }],
    identityQueries: [],
  },
  safetyProvider: {
    providerId: "test.reviewed-provider",
    providerRevision: hash("reviewed-provider"),
    abortSummary: "Abort the reviewed source",
    finalizationSummary: "Return and verify the source at its safe state",
    finalReadbacks: [{ instrument: "meter", parameter: "voltage" }],
    preserveStateSupported: false,
  },
};

const stationYaml = [
  "instruments:",
  "  meter:",
  "    type: alpha_driver.AlphaDriver",
  "    address: USB0::1::INSTR",
  "    init:",
  "      timeout: 2",
  "  source:",
  "    type: beta_driver.BetaDriver",
  "    address: TCPIP0::192.0.2.1::INSTR",
  "",
].join("\n");

function bundle(options: {
  readiness?: "missing-safety" | "invalid" | "provider-unavailable" | "driver-unverified";
  controlDescriptor?: DesktopStationControlDescriptorV1 | null;
  runtime?: FrozenRuntimeFingerprint;
  driverExecutionMarkerPath?: string;
} = {}): DesktopStationVerifiedRevisionBundle {
  const controlDescriptor = options.controlDescriptor === undefined
    ? options.readiness === "missing-safety" ? null : descriptor
    : options.controlDescriptor;
  const runtime = options.runtime ?? runtimeIdentity();
  const stationRevisionId = hash("committed-station-revision");
  const qcodesValidatedHash = hash(`Reviewed laboratory Station\0${stationYaml}\0${controlDescriptor ? JSON.stringify(controlDescriptor) : "missing"}`);
  const executionEvidence = {
    userDriverCodeExecuted: false as const,
    candidateSourceExecuted: false as const,
    driverImported: false as const,
    instrumentInstantiated: false as const,
    deviceCommandSent: false as const,
    networkScanPerformed: false as const,
    connectivityChecked: false as const,
  };
  const makeDriver = (input: {
    attachmentId: string;
    driverRevisionId: string;
    reviewId: string;
    moduleName: string;
    className: string;
    source: string;
    dependencies: string[];
  }) => {
    const sourceSha256 = hash(input.source);
    const reviewedDigest = hash(`${input.source}\0reviewed`);
    return {
      binding: {
        attachmentId: input.attachmentId,
        driverRevisionId: input.driverRevisionId,
        reviewId: input.reviewId,
        sourceSha256,
        reviewedDigest,
        capabilityRevisionId: hash(`${input.driverRevisionId}\0capability`),
        moduleName: input.moduleName,
        className: input.className,
        dependencies: input.dependencies,
      },
      source: input.source,
      driverManifest: {
        driverRevisionId: input.driverRevisionId,
        sourceOrigin: "imported" as const,
        sourceFileName: `${input.moduleName}.py`,
        sourceSha256,
        sourceSize: Buffer.byteLength(input.source),
        moduleName: input.moduleName,
        className: input.className,
        dependencies: input.dependencies,
        evidence: {
          manufacturer: "Example Instruments",
          model: input.className,
          transport: "visa" as const,
          manualReference: "https://docs.example.invalid/device",
        },
        staticScan: {
          schemaVersion: "qdevbot.driver-static-scan/2" as const,
          policyRevision: "qdevbot.driver-static-scan/2" as const,
          syntaxValid: true,
          imports: [],
          classNames: [input.className],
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
        reviewedDigest,
        reviewPolicyRevision: "qdevbot.driver-review/1" as const,
      },
      review: {
        schemaVersion: "qdevbot.driver-review/2" as const,
        reviewId: input.reviewId,
        driverRevisionId: input.driverRevisionId,
        sourceSha256,
        reviewedDigest,
        policyRevision: "qdevbot.driver-review/1" as const,
        confirmed: true as const,
        reviewer: "local-user" as const,
        confirmedAt: "2026-07-29T12:00:00.000Z",
        draftId: "00000000-0000-4000-8000-000000000001",
        attachmentId: input.attachmentId,
      },
    };
  };
  const drivers = [
    makeDriver({
      attachmentId: "00000000-0000-4000-8000-000000000011",
      driverRevisionId: hash("alpha-driver"),
      reviewId: "00000000-0000-4000-8000-000000000021",
      moduleName: "alpha_driver",
      className: "AlphaDriver",
      source: [
        "from pathlib import Path",
        `Path(${JSON.stringify(options.driverExecutionMarkerPath ?? "/tmp/qdevbot-promotion-driver-must-not-execute")}).write_text('executed')`,
        "class AlphaDriver: pass",
        "",
      ].join("\n"),
      dependencies: ["alpha-sdk==1.0.0", "shared-sdk==3.0.0"],
    }),
    makeDriver({
      attachmentId: "00000000-0000-4000-8000-000000000012",
      driverRevisionId: hash("beta-driver"),
      reviewId: "00000000-0000-4000-8000-000000000022",
      moduleName: "beta_driver",
      className: "BetaDriver",
      source: "class BetaDriver: pass\n",
      dependencies: ["beta-sdk==2.0.0", "shared-sdk==3.0.0"],
    }),
  ];
  const normalizedModel = {
    schemaVersion: "qdevbot.station-yaml-builder/1" as const,
    instruments: [
      {
        name: "meter",
        driverRevisionId: drivers[0]!.binding.driverRevisionId,
        address: "USB0::1::INSTR",
        init: [{ name: "timeout", value: { kind: "number" as const, value: 2 } }],
        parameters: [{ path: "voltage", label: "Voltage", unit: "V" }],
      },
      {
        name: "source",
        driverRevisionId: drivers[1]!.binding.driverRevisionId,
        address: "TCPIP0::192.0.2.1::INSTR",
        init: [],
        parameters: [],
      },
    ],
  };
  return {
    revision: {
      schemaVersion: "qdevbot.station-revision/1",
      stationRevisionId,
      draftId: "00000000-0000-4000-8000-000000000001",
      draftRevision: 4,
      name: "Reviewed laboratory Station",
      stationYamlSha256: hash(stationYaml),
      normalizedModelSha256: hash(JSON.stringify(normalizedModel)),
      controlDescriptorSha256: controlDescriptor ? hash(canonicalJson(controlDescriptor)) : null,
      builderPolicyRevision: "qdevbot.station-yaml-builder/1",
      yamlPolicyRevision: "qdevbot.station-yaml/1",
      runtimeFingerprintHash: runtime.fingerprintHash,
      qcodesVersion: runtime.packages.qcodes!,
      qcodesSchemaSha256: runtime.qcodesSchema.sha256,
      driverBindings: drivers.map(({ binding: { attachmentId: _attachmentId, reviewId: _reviewId, ...binding } }) => binding),
      controlReadiness: options.readiness ?? (controlDescriptor ? "driver-unverified" : "missing-safety"),
      createdAt: "2026-07-29T12:00:00.000Z",
      executionEvidence,
    },
    manifestSha256: hash("signed-commit-manifest"),
    qcodesValidatedHash,
    stationYaml,
    normalizedModel,
    runtimeFingerprint: runtime,
    controlDescriptor,
    drivers,
  } as DesktopStationVerifiedRevisionBundle;
}

function packageBundle(options: {
  readiness?: "missing-safety" | "invalid" | "provider-unavailable" | "driver-unverified";
  controlDescriptor?: DesktopStationControlDescriptorV1 | null;
  runtime?: FrozenRuntimeFingerprint;
} = {}): DesktopStationVerifiedRevisionBundle {
  const source = bundle({
    ...options,
    runtime: options.runtime ?? runtimeIdentity("", ["alpha-sdk==1.0.0", "beta-sdk==2.0.0"]),
  });
  const packageDriverSpecs = [
    {
      attachmentId: "00000000-0000-4000-8000-000000000031",
      reviewId: "00000000-0000-4000-8000-000000000041",
      driverRevisionId: hash("alpha-package-driver"),
      moduleName: "alpha_driver",
      className: "AlphaDriver",
      distribution: "alpha-sdk",
      version: "1.0.0",
      instrumentName: "meter",
    },
    {
      attachmentId: "00000000-0000-4000-8000-000000000032",
      reviewId: "00000000-0000-4000-8000-000000000042",
      driverRevisionId: hash("beta-package-driver"),
      moduleName: "beta_driver",
      className: "BetaDriver",
      distribution: "beta-sdk",
      version: "2.0.0",
      instrumentName: "source",
    },
  ];
  const normalizedModel = {
    ...source.normalizedModel,
    instruments: source.normalizedModel.instruments.map((instrument, index) => ({
      ...instrument,
      driverRevisionId: packageDriverSpecs[index]!.driverRevisionId,
    })),
  };
  const packageStructuredModelSha256 = hash(JSON.stringify(normalizedModel));
  const makePackageDriver = (input: {
    attachmentId: string;
    reviewId: string;
    driverRevisionId: string;
    moduleName: string;
    className: string;
    distribution: string;
    version: string;
    instrumentName: string;
  }) => {
    const authority = {
      schemaVersion: "qdevbot.installed-package-driver/1" as const,
      importedDriverType: `${input.moduleName}.${input.className}`,
      distribution: input.distribution,
      version: input.version,
      moduleName: input.moduleName,
      className: input.className,
      moduleRelativePath: `${input.moduleName.replaceAll(".", "/")}.py`,
      moduleSourceSha256: hash(`${input.distribution}\0module-source`),
      moduleSourceSize: 4096,
      staticScanPolicyRevision: "qdevbot.driver-static-scan/2" as const,
      staticScanSha256: hash(`${input.distribution}\0static-scan`),
      staticScan: {
        schemaVersion: "qdevbot.driver-static-scan/2" as const,
        policyRevision: "qdevbot.driver-static-scan/2" as const,
        syntaxValid: true,
        imports: [],
        classNames: [input.className],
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
      runtimeFingerprintHash: source.runtimeFingerprint.fingerprintHash,
      pythonExecutableRealPath: source.runtimeFingerprint.python.executableRealPath,
      pythonExecutableSha256: source.runtimeFingerprint.python.executableSha256,
      packageArtifact: {
        distribution: input.distribution,
        version: input.version,
        locationRealPath: `/controlled/runtime/lib/python3.12/site-packages/${input.distribution}`,
        directUrlSha256: null,
        installer: "pip",
        metadataSha256: hash(`${input.distribution}\0metadata`),
      },
    };
    const authoritySha256 = hash(canonicalJson(authority));
    const reviewedDigest = hash(`${authoritySha256}\0reviewed`);
    const inventory = {
      schemaVersion: "qdevbot.station-driver-package-capability/1" as const,
      artifactKind: "installed-package" as const,
      inventoryId: randomUUID(),
      driverRevisionId: input.driverRevisionId,
      authoritySha256,
      attachmentReviewId: input.reviewId,
      draftId: source.revision.draftId,
      draftRevision: source.revision.draftRevision,
      capabilityContextSha256: hash(`${input.instrumentName}\0capability-context`),
      runtimeFingerprintHash: source.runtimeFingerprint.fingerprintHash,
      qcodesVersion: source.runtimeFingerprint.packages.qcodes!,
      structuredModelSha256: packageStructuredModelSha256,
      structuredInstrumentSha256: hash(`${input.instrumentName}\0instrument`),
      instrumentName: input.instrumentName,
      sandbox: {
        schemaVersion: "qdevbot.driver-capability-sandbox-attestation/1" as const,
        providerId: "qdevbot.macos-seatbelt",
        policyRevision: "qdevbot.macos-seatbelt/1",
        sandboxExecutablePath: "/usr/bin/sandbox-exec",
        sandboxExecutableSha256: hash("sandbox-executable"),
        profileSha256: hash("sandbox-profile"),
        workerSha256: hash("sandbox-worker"),
        runtimeFingerprintHash: source.runtimeFingerprint.fingerprintHash,
        selfTestHash: hash("sandbox-self-test"),
        verifiedAt: "2026-07-29T12:00:00.000Z",
      },
      policySha256: hash("package-capability-policy"),
      workerSha256: hash("package-capability-worker"),
      observedAt: "2026-07-29T12:00:00.000Z",
      observationStatus: "observed" as const,
      trustedInventoryCompletion: false as const,
      complete: false as const,
      runtimeVerified: false as const,
      instrumentInstantiated: true,
      snapshotUpdateFalse: true,
      externalIoAllowed: false as const,
      parameters: [{ path: "voltage", kind: "parameter" as const, label: "Voltage", unit: "V", gettable: true, settable: false }],
      submodules: [],
      attempts: [],
      attemptsTruncated: false,
      issues: [],
      truncation: null,
      suggestedParameterPaths: ["voltage"],
      allowedParameterPaths: [],
    };
    const review = {
      schemaVersion: "qdevbot.station-driver-package-capability-review/1" as const,
      artifactKind: "installed-package" as const,
      reviewId: randomUUID(),
      inventoryId: inventory.inventoryId,
      driverRevisionId: input.driverRevisionId,
      authoritySha256,
      attachmentReviewId: input.reviewId,
      draftId: source.revision.draftId,
      draftRevision: source.revision.draftRevision,
      capabilityContextSha256: inventory.capabilityContextSha256,
      runtimeFingerprintHash: source.runtimeFingerprint.fingerprintHash,
      structuredModelSha256: packageStructuredModelSha256,
      reviewedParameterPathsSha256: hash(canonicalJson(["voltage"])),
      reviewer: "local-user" as const,
      confirmed: true as const,
      confirmedAt: "2026-07-29T12:00:00.000Z",
      allowedParameterPaths: ["voltage"],
    };
    const binding = {
      artifactKind: "installed-package" as const,
      attachmentId: input.attachmentId,
      driverRevisionId: input.driverRevisionId,
      reviewId: input.reviewId,
      authoritySha256,
      reviewedDigest,
      capabilities: [{
        instrumentName: input.instrumentName,
        inventoryId: inventory.inventoryId,
        reviewId: review.reviewId,
        reviewedParameterPathsSha256: review.reviewedParameterPathsSha256,
        capabilityContextSha256: inventory.capabilityContextSha256,
        structuredModelSha256: packageStructuredModelSha256,
      }],
      capabilityRevisionId: hash(canonicalJson({
        policyRevision: "qdevbot.station-package-profile-capability/1",
        driverRevisionId: input.driverRevisionId,
        reviewIds: [review.reviewId],
        structuredModelSha256: packageStructuredModelSha256,
      })),
      moduleName: input.moduleName,
      className: input.className,
      dependencies: [`${input.distribution}==${input.version}`],
      runtimeFingerprintHash: source.runtimeFingerprint.fingerprintHash,
    };
    return {
      binding,
      driverManifest: {
        schemaVersion: "qdevbot.installed-package-driver-revision/1" as const,
        driverRevisionId: input.driverRevisionId,
        authoritySha256,
        authority,
        reviewedDigest,
        reviewPolicyRevision: "qdevbot.installed-package-driver-review/1" as const,
        createdAt: "2026-07-29T12:00:00.000Z",
      },
      review: {
        schemaVersion: "qdevbot.installed-package-driver-confirmation/1" as const,
        reviewId: input.reviewId,
        draftId: source.revision.draftId,
        attachmentId: input.attachmentId,
        driverRevisionId: input.driverRevisionId,
        authoritySha256,
        reviewedDigest,
        confirmed: true as const,
        reviewer: "local-user" as const,
        confirmedAt: "2026-07-29T12:00:00.000Z",
      },
      capabilities: [{ inventory, review }],
    };
  };
  const packageDrivers = packageDriverSpecs.map(makePackageDriver);
  const packageDriverBindings = packageDrivers.map(({ binding }) => {
    const { attachmentId: _attachmentId, reviewId: _reviewId, ...functional } = binding;
    return functional;
  });
  return {
    ...source,
    drivers: [],
    packageDrivers,
    normalizedModel,
    revision: {
      ...source.revision,
      schemaVersion: "qdevbot.station-revision/2",
      normalizedModelSha256: packageStructuredModelSha256,
      driverBindings: [],
      packageDriverBindings,
    },
  };
}

function packageCapabilitiesHash(driver: NonNullable<DesktopStationVerifiedRevisionBundle["packageDrivers"]>[number]): string {
  return hash(canonicalJson(driver.capabilities.map(({ inventory, review }) => ({
    inventorySha256: hash(canonicalJson(inventory)),
    reviewSha256: hash(canonicalJson(review)),
  }))));
}

function compatibleManagedPackageRuntime(
  stationBundle: DesktopStationVerifiedRevisionBundle,
  release: string,
  dependencies: string[],
): FrozenRuntimeFingerprint {
  const base = managedRuntimeIdentity(release, dependencies);
  const authorities = (stationBundle.packageDrivers ?? []).map((driver) => driver.driverManifest.authority);
  const { fingerprintHash: _fingerprintHash, ...unsignedBase } = base;
  const identity = {
    ...unsignedBase,
    python: { ...unsignedBase.python, executableSha256: authorities[0]!.pythonExecutableSha256 },
    packages: {
      ...unsignedBase.packages,
      ...Object.fromEntries(authorities.map((authority) => [authority.distribution, authority.version])),
    },
    packageArtifacts: {
      ...unsignedBase.packageArtifacts,
      ...Object.fromEntries(authorities.map((authority) => [authority.distribution, structuredClone(authority.packageArtifact)])),
    },
  };
  return { ...identity, fingerprintHash: hash(canonicalJson(identity)) };
}

function packageReviewEvidenceHash(driver: NonNullable<DesktopStationVerifiedRevisionBundle["packageDrivers"]>[number]): string {
  const attachmentReviewSha256 = hash(canonicalJson(driver.review));
  return hash(canonicalJson({
    policyRevision: "qdevbot.station-package-profile-review-evidence/1",
    driverRevisionId: driver.binding.driverRevisionId,
    authoritySha256: driver.binding.authoritySha256,
    reviewedDigest: driver.binding.reviewedDigest,
    capabilityRevisionId: driver.binding.capabilityRevisionId,
    attachmentReviewSha256,
    capabilities: driver.capabilities.map(({ inventory, review }) => ({
      inventorySha256: hash(canonicalJson(inventory)),
      reviewSha256: hash(canonicalJson(review)),
    })),
  }));
}

interface FixtureOptions {
  bundle?: DesktopStationVerifiedRevisionBundle;
  readiness?: DesktopStationDraftValidation["controlReadiness"];
  importable?: boolean;
  runtimeSuffix?: () => string;
  validationSource?: Partial<DesktopStationDraftValidation["source"]>;
  userDriverCodeExecuted?: boolean;
  verifiedBundleError?: Error;
  providerAvailable?: boolean;
  root?: string;
  executionAuthorizationRecord?: {
    authorization: DesktopStationDriverExecutionAuthorization;
    receipt: DesktopStationDriverExecutionAuthorizationReceipt;
  };
  currentRuntime?: (dependencies: string[]) => FrozenRuntimeFingerprint;
  packagedManagedRuntime?: boolean;
}

function setup(options: FixtureOptions = {}) {
  const root = options.root ?? tempRoot("qdevbot-station-promotion-");
  const sourceBundle = options.bundle ?? bundle({
    readiness: options.readiness as never,
    driverExecutionMarkerPath: join(root, "promotion-driver-executed.txt"),
  });
  const registry = new DesktopStationRegistry(join(root, "library"), {
    driverExecutionAuthorizationReceiptVerifier: (_authorization, receipt) => receipt.recordMac === "a".repeat(64),
    driverExecutionAuthorizationRuntimeVerifier: (station) => station.runtimeFingerprintHash === sourceBundle.runtimeFingerprint.fingerprintHash,
  } as never);
  const validationCalls: Array<{
    input: { name: string; stationYaml: string; controlDescriptorJson?: string };
    runtime: unknown;
  }> = [];
  const fingerprintCalls: string[][] = [];
  const providerCalls: Array<[string, string]> = [];
  let verifiedBundleCalls = 0;
  const revisionService = {
    getVerifiedCommittedRevisionBundle(stationRevisionId: string) {
      verifiedBundleCalls += 1;
      if (options.verifiedBundleError) throw options.verifiedBundleError;
      if (stationRevisionId !== sourceBundle.revision.stationRevisionId) throw new Error("Unknown committed Station revision.");
      return sourceBundle;
    },
    listVerifiedCommittedRevisions() {
      return [structuredClone(sourceBundle.revision)];
    },
    findVerifiedDriverExecutionAuthorizationRecord() {
      return options.executionAuthorizationRecord ? structuredClone(options.executionAuthorizationRecord) : null;
    },
  };
  const runtimeEnvironmentService = {
    fingerprint(dependencies: string[] = []): DesktopRuntimeFingerprint {
      fingerprintCalls.push([...dependencies]);
      return {
        ...(options.currentRuntime?.(dependencies) ?? runtimeIdentity(options.runtimeSuffix?.() ?? "", dependencies)),
        createdAt: "2026-07-29T12:05:00.000Z",
      };
    },
    isPackagedManagedRuntime(runtime: DesktopRuntimeFingerprint): boolean {
      return options.packagedManagedRuntime === true && runtime.environment.kind === "managed";
    },
  };
  const stationDraftService = {
    async validate(
      input: { name: string; stationYaml: string; controlDescriptorJson?: string },
      pinnedRuntime?: unknown,
    ): Promise<DesktopStationDraftValidation> {
      validationCalls.push({ input: structuredClone(input), runtime: structuredClone(pinnedRuntime) });
      const readiness = options.readiness ?? sourceBundle.revision.controlReadiness;
      const source = options.currentRuntime?.([
        "alpha-sdk==1.0.0", "beta-sdk==2.0.0", "shared-sdk==3.0.0",
      ]) ?? sourceBundle.runtimeFingerprint;
      return {
        importable: options.importable ?? readiness !== "invalid",
        controlReady: false,
        controlReadiness: readiness,
        validatedHash: options.importable === false || readiness === "invalid" ? undefined : sourceBundle.qcodesValidatedHash,
        stationName: input.name,
        instruments: [
          { name: "meter", driverType: "alpha_driver.AlphaDriver", driverImportStatus: "not-probed" },
          { name: "source", driverType: "beta_driver.BetaDriver", driverImportStatus: "not-probed" },
        ],
        issues: readiness === "invalid"
          ? [{ severity: "error", code: "QCODES_SCHEMA", path: "$", message: "schema rejected" }]
          : [],
        userDriverCodeExecuted: (options.userDriverCodeExecuted ?? false) as false,
        source: {
          sourceKind: "bundled-fallback",
          repositoryPath: "bundled:instrMCP",
          repositoryRef: "origin/main",
          revision: "1".repeat(40),
          stationExamplePath: "examples/station.yaml",
          stationExampleHash: hash("station-example"),
          qcodesVersion: source.packages.qcodes!,
          qcodesSchemaPath: source.qcodesSchema.path,
          qcodesSchemaHash: source.qcodesSchema.sha256,
          pythonExecutableRealPath: source.python.executableRealPath,
          pythonExecutableSha256: source.python.executableSha256,
          ...options.validationSource,
        },
      };
    },
    parseValidatedControlDescriptor(input: {
      controlDescriptorJson?: string;
      validatedHash: string;
    }): DesktopStationControlDescriptorV1 | undefined {
      if (!input.controlDescriptorJson) return undefined;
      if (!input.validatedHash) throw new Error("Station static revalidation evidence is incomplete.");
      return JSON.parse(input.controlDescriptorJson) as DesktopStationControlDescriptorV1;
    },
  };
  const serviceOptions: DesktopStationPromotionServiceOptions = {
    revisionService,
    stationDraftService,
    runtimeEnvironmentService,
    stationRegistry: registry,
    providerResolver(providerId, providerRevision) {
      providerCalls.push([providerId, providerRevision]);
      return options.providerAvailable ?? true;
    },
  };
  return {
    root,
    sourceBundle,
    registry,
    service: new DesktopStationPromotionService(serviceOptions),
    createService(overrides: Partial<DesktopStationPromotionServiceOptions> = {}) {
      return new DesktopStationPromotionService({ ...serviceOptions, ...overrides });
    },
    revisionService,
    runtimeEnvironmentService,
    stationDraftService,
    serviceOptions,
    validationCalls,
    fingerprintCalls,
    providerCalls,
    get verifiedBundleCalls() { return verifiedBundleCalls; },
  };
}

describe("DesktopStationPromotionService", () => {
  it("promotes source and installed-package revisions after unrelated attested managed Runtime updates", async () => {
    const sourceBundle = bundle({ runtime: managedRuntimeIdentity("runtime-old") });
    const fixture = setup({
      bundle: sourceBundle,
      currentRuntime: (dependencies) => managedRuntimeIdentity("runtime-current", dependencies),
      packagedManagedRuntime: true,
    });

    await expect(fixture.service.promote({ stationRevisionId: sourceBundle.revision.stationRevisionId }))
      .resolves.toMatchObject({ station: { stationRevisionId: sourceBundle.revision.stationRevisionId } });
    expect(fixture.validationCalls[0]?.runtime).toMatchObject({
      pythonPath: "/controlled/runtime/managed/bin/python",
      executableRealPath: "/controlled/runtime/releases/runtime-current/bin/python",
    });

    const installedPackageBundle = packageBundle({ runtime: managedRuntimeIdentity("runtime-old") });
    const packageFixture = setup({
      bundle: installedPackageBundle,
      currentRuntime: (dependencies) => compatibleManagedPackageRuntime(
        installedPackageBundle,
        "runtime-current",
        dependencies,
      ),
      packagedManagedRuntime: true,
    });
    await expect(packageFixture.service.promote({
      stationRevisionId: installedPackageBundle.revision.stationRevisionId,
    })).resolves.toMatchObject({ station: { stationRevisionId: installedPackageBundle.revision.stationRevisionId } });

    const changedPackageFixture = setup({
      bundle: installedPackageBundle,
      currentRuntime: (dependencies) => {
        const compatible = compatibleManagedPackageRuntime(installedPackageBundle, "runtime-current", dependencies);
        const target = installedPackageBundle.packageDrivers![0]!.driverManifest.authority.distribution;
        const { fingerprintHash: _fingerprintHash, ...identity } = {
          ...compatible,
          packageArtifacts: {
            ...compatible.packageArtifacts,
            [target]: {
              ...compatible.packageArtifacts[target]!,
              metadataSha256: hash("changed-target-package"),
            },
          },
        };
        return { ...identity, fingerprintHash: hash(canonicalJson(identity)) };
      },
      packagedManagedRuntime: true,
    });
    await expect(changedPackageFixture.service.promote({
      stationRevisionId: installedPackageBundle.revision.stationRevisionId,
    })).rejects.toThrow(/does not match.*Open Station setup/i);
  });

  it("keeps a resolved and execution-authorized revision driver-unverified until an exact driver probe is persisted", async () => {
    const sourceBundle = bundle({ readiness: "driver-unverified", controlDescriptor: descriptor });
    const authority = {
      schemaVersion: "qdevbot.driver-execution-trust-authority/1" as const,
      policyRevision: "qdevbot.driver-execution-trust/1" as const,
      stationRevisionId: sourceBundle.revision.stationRevisionId,
      manifestSha256: sourceBundle.manifestSha256,
      runtimeFingerprintHash: sourceBundle.runtimeFingerprint.fingerprintHash,
      qcodesValidatedHash: sourceBundle.qcodesValidatedHash,
      stationYamlSha256: sourceBundle.revision.stationYamlSha256,
      controlDescriptorSha256: sourceBundle.revision.controlDescriptorSha256,
      drivers: sourceBundle.drivers.map((driver) => ({
        attachmentId: driver.binding.attachmentId,
        reviewId: driver.binding.reviewId,
        driverRevisionId: driver.binding.driverRevisionId,
        sourceSha256: driver.binding.sourceSha256,
        reviewedDigest: driver.binding.reviewedDigest,
        capabilityRevisionId: driver.binding.capabilityRevisionId,
        driverManifestSha256: hash(canonicalJson(driver.driverManifest)),
        reviewEvidenceSha256: hash(canonicalJson({
          policyRevision: driver.review.policyRevision,
          driverRevisionId: driver.review.driverRevisionId,
          sourceSha256: driver.review.sourceSha256,
          reviewedDigest: driver.review.reviewedDigest,
          confirmed: driver.review.confirmed,
          reviewer: driver.review.reviewer,
        })),
        moduleName: driver.binding.moduleName,
        className: driver.binding.className,
        dependencies: [...driver.binding.dependencies],
      })),
    };
    const authorization: DesktopStationDriverExecutionAuthorization = {
      schemaVersion: "qdevbot.driver-execution-authorization/1",
      authorizationId: "11111111-1111-4111-8111-111111111111",
      authority,
      authoritySha256: hash(canonicalJson(authority)),
      scope: "exact-station-revision",
      confirmed: true,
      authorizer: "local-user",
      confirmedAt: "2026-07-29T12:01:00.000Z",
      userDriverCodeExecuted: false,
      trustedImportCompletionClaimed: false,
    };
    const receipt: DesktopStationDriverExecutionAuthorizationReceipt = {
      schemaVersion: "qdevbot.driver-execution-authorization-receipt/1",
      authorizationId: authorization.authorizationId,
      stationRevisionId: authority.stationRevisionId,
      manifestSha256: authority.manifestSha256,
      runtimeFingerprintHash: authority.runtimeFingerprintHash,
      authoritySha256: authorization.authoritySha256,
      authorizationSha256: hash(canonicalJson(authorization)),
      issuedAt: authorization.confirmedAt,
      recordMac: "a".repeat(64),
    };
    const fixture = setup({
      bundle: sourceBundle,
      readiness: "driver-unverified",
      providerAvailable: true,
      executionAuthorizationRecord: { authorization, receipt },
    });

    const { station, promotion } = await fixture.service.promote({ stationRevisionId: sourceBundle.revision.stationRevisionId });

    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.executionTrustStatus).toBe("authorized");
    expect(station.driverExecutionAuthorization?.authorizationId).toBe(authorization.authorizationId);
    expect(promotion.controlReadiness).toBe("driver-unverified");
    expect(promotion.userDriverCodeExecuted).toBe(false);
    expect(station.drivers?.every((driver) => driver.probeStatus === "not-run")).toBe(true);
    expect(() => fixture.registry.snapshot(join(fixture.root, "project"), station.stationId, {
      interpreter: sourceBundle.runtimeFingerprint.python.executableRealPath,
      dependencies: sourceBundle.runtimeFingerprint.dependencies.map((dependency) => dependency.requirement),
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    })).toThrow(/driver-unverified/i);

    const probe: DesktopStationDriverProbeEvidence = {
      schemaVersion: "qdevbot.station-driver-probe/2",
      probeId: "22222222-2222-4222-8222-222222222222",
      stationId: station.stationId,
      stationRevisionId: sourceBundle.revision.stationRevisionId,
      manifestSha256: sourceBundle.manifestSha256,
      runtimeFingerprintHash: sourceBundle.runtimeFingerprint.fingerprintHash,
      stationAuthoritySha256: stationDriverProbeAuthorityHash(station),
      sandbox: {
        schemaVersion: "qdevbot.driver-probe-sandbox-attestation/1",
        providerId: "qdevbot.macos-seatbelt",
        policyRevision: "qdevbot.macos-seatbelt/1",
        sandboxExecutablePath: "/usr/bin/sandbox-exec",
        sandboxExecutableSha256: hash("sandbox-executable"),
        profileSha256: hash("sandbox-profile"),
        workerSha256: hash("sandbox-worker"),
        runtimeFingerprintHash: sourceBundle.runtimeFingerprint.fingerprintHash,
        selfTestHash: hash("sandbox-self-test"),
        verifiedAt: "2026-07-29T12:02:00.000Z",
      },
      status: "observed",
      drivers: sourceBundle.drivers.map((driver) => ({
        driverRevisionId: driver.binding.driverRevisionId,
        sourceSha256: driver.binding.sourceSha256,
        moduleName: driver.binding.moduleName,
        className: driver.binding.className,
        staticInspection: "verified",
        sandboxObservation: "clean-exit",
        status: "observed",
        durationMs: 12,
        userDriverCodeExecuted: true,
        trustedImportCompletion: false,
      })),
      startedAt: "2026-07-29T12:02:00.000Z",
      completedAt: "2026-07-29T12:02:01.000Z",
      userDriverCodeExecuted: true,
      trustedImportCompletion: false,
      instrumentInstantiated: false,
      connectivityChecked: false,
      networkAccessAllowed: false,
      deviceAccessAllowed: false,
      subprocessAllowed: false,
    };
    const probeReceipt: DesktopStationDriverProbeReceipt = {
      schemaVersion: "qdevbot.station-driver-probe-receipt/1",
      probeId: probe.probeId,
      stationId: probe.stationId,
      stationRevisionId: probe.stationRevisionId,
      manifestSha256: probe.manifestSha256,
      runtimeFingerprintHash: probe.runtimeFingerprintHash,
      evidenceSha256: hash(canonicalJson(probe)),
      issuedAt: "2026-07-29T12:02:02.000Z",
      recordMac: "b".repeat(64),
    };
    fixture.registry.configureDriverProbeReceiptVerifier((candidate, candidateReceipt) => (
      candidateReceipt.probeId === candidate.probeId &&
      candidateReceipt.stationId === candidate.stationId &&
      candidateReceipt.stationRevisionId === candidate.stationRevisionId &&
      candidateReceipt.evidenceSha256 === hash(canonicalJson(candidate)) &&
      candidateReceipt.recordMac === probeReceipt.recordMac
    ));
    fixture.registry.configureDriverProbeRuntimeVerifier((candidate) => (
      candidate.runtimeFingerprintHash === sourceBundle.runtimeFingerprint.fingerprintHash
    ));
    const probed = fixture.registry.persistDriverProbeEvidence({
      stationId: station.stationId,
      stationRevisionId: sourceBundle.revision.stationRevisionId,
      stationRevisionManifestSha256: sourceBundle.manifestSha256,
      runtimeFingerprintHash: sourceBundle.runtimeFingerprint.fingerprintHash,
      evidence: probe,
      receipt: probeReceipt,
    });
    expect(probed).toMatchObject({
      controlReadiness: "ready",
      executionTrustStatus: "authorized",
      driverProbe: { status: "observed" },
    });
    expect(fixture.registry.snapshot(join(fixture.root, "project"), station.stationId, {
      interpreter: sourceBundle.runtimeFingerprint.python.executableRealPath,
      dependencies: sourceBundle.runtimeFingerprint.dependencies.map((dependency) => dependency.requirement),
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    })).toMatchObject({ executionTrustStatus: "authorized" });

    const failedProbe: DesktopStationDriverProbeEvidence = {
      ...structuredClone(probe),
      probeId: "33333333-3333-4333-8333-333333333333",
      status: "failed",
      failureCode: "driver-import-failed",
      drivers: probe.drivers.map((driver) => ({
        ...driver,
        staticInspection: "failed" as const,
        sandboxObservation: "not-run" as const,
        status: "failed" as const,
        failureCode: "driver-import-failed" as const,
        durationMs: 0,
        userDriverCodeExecuted: false,
      })),
      userDriverCodeExecuted: false,
    };
    const failedProbeReceipt: DesktopStationDriverProbeReceipt = {
      ...probeReceipt,
      probeId: failedProbe.probeId,
      evidenceSha256: hash(canonicalJson(failedProbe)),
      issuedAt: "2026-07-29T12:03:02.000Z",
    };
    expect(fixture.registry.persistDriverProbeEvidence({
      stationId: station.stationId,
      stationRevisionId: sourceBundle.revision.stationRevisionId,
      stationRevisionManifestSha256: sourceBundle.manifestSha256,
      runtimeFingerprintHash: sourceBundle.runtimeFingerprint.fingerprintHash,
      evidence: failedProbe,
      receipt: failedProbeReceipt,
    })).toMatchObject({
      controlReadiness: "driver-unverified",
      promotion: { controlReadiness: "driver-unverified" },
      driverProbe: { status: "failed", failureCode: "driver-import-failed" },
    });
    expect(() => fixture.registry.snapshot(join(fixture.root, "project"), station.stationId, {
      interpreter: sourceBundle.runtimeFingerprint.python.executableRealPath,
      dependencies: sourceBundle.runtimeFingerprint.dependencies.map((dependency) => dependency.requirement),
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    })).toThrow(/driver-unverified/i);
    expect(fixture.registry.persistDriverProbeEvidence({
      stationId: station.stationId,
      stationRevisionId: sourceBundle.revision.stationRevisionId,
      stationRevisionManifestSha256: sourceBundle.manifestSha256,
      runtimeFingerprintHash: sourceBundle.runtimeFingerprint.fingerprintHash,
      evidence: probe,
      receipt: probeReceipt,
    })).toMatchObject({ controlReadiness: "ready", driverProbe: { status: "observed" } });

    const stationRecordPath = join(fixture.root, "library", station.stationId, "station.json");
    const tamperedRecord = JSON.parse(readFileSync(stationRecordPath, "utf8"));
    tamperedRecord.driverExecutionAuthorizationReceipt.recordMac = "f".repeat(64);
    writeFileSync(stationRecordPath, `${JSON.stringify(tamperedRecord, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    expect(fixture.registry.get(station.stationId)).toMatchObject({
      controlReadiness: "driver-unverified",
      executionTrustStatus: "stale",
    });
    const reauthorized = await fixture.service.promote({ stationRevisionId: sourceBundle.revision.stationRevisionId });
    expect(reauthorized.station).toMatchObject({
      controlReadiness: "driver-unverified",
      executionTrustStatus: "authorized",
      driverExecutionAuthorization: { authorizationId: authorization.authorizationId },
    });
    const reauthorizedRecordPath = join(fixture.root, "library", station.stationId, "station.json");
    const promotionTampered = JSON.parse(readFileSync(reauthorizedRecordPath, "utf8"));
    promotionTampered.promotion.providerResolved = false;
    writeFileSync(reauthorizedRecordPath, `${JSON.stringify(promotionTampered, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    expect(fixture.registry.get(station.stationId)).toMatchObject({
      controlReadiness: "driver-unverified",
      executionTrustStatus: "stale",
    });

    const upgradeRegistry = new DesktopStationRegistry(join(fixture.root, "upgrade-library"), {
      driverExecutionAuthorizationReceiptVerifier: (_candidate, candidateReceipt) => candidateReceipt.recordMac === receipt.recordMac,
      driverExecutionAuthorizationRuntimeVerifier: (candidate) => candidate.runtimeFingerprintHash === sourceBundle.runtimeFingerprint.fingerprintHash,
    });
    let currentAuthorization: { authorization: DesktopStationDriverExecutionAuthorization; receipt: DesktopStationDriverExecutionAuthorizationReceipt } | null = null;
    const upgradeService = new DesktopStationPromotionService({
      ...fixture.serviceOptions,
      stationRegistry: upgradeRegistry,
      revisionService: {
        ...fixture.revisionService,
        findVerifiedDriverExecutionAuthorizationRecord: () => currentAuthorization,
      },
    });
    const firstPromotion = await upgradeService.promote({ stationRevisionId: sourceBundle.revision.stationRevisionId });
    expect(firstPromotion.station.controlReadiness).toBe("driver-unverified");
    currentAuthorization = { authorization, receipt };
    const upgraded = await upgradeService.promote({ stationRevisionId: sourceBundle.revision.stationRevisionId });
    expect(upgraded.station.controlReadiness).toBe("driver-unverified");
    expect(upgradeRegistry.list()).toHaveLength(1);
  });

  it("promotes an execution-authorized installed-package revision without freezing package source as Library driver files", async () => {
    const sourceBundle = packageBundle({ readiness: "driver-unverified", controlDescriptor: descriptor });
    const packageAuthorityDrivers = sourceBundle.packageDrivers!.map((driver) => ({
      ...structuredClone(driver.binding),
      driverManifestSha256: hash(canonicalJson(driver.driverManifest)),
      attachmentReviewSha256: hash(canonicalJson(driver.review)),
      reviewEvidenceSha256: packageReviewEvidenceHash(driver),
      capabilitiesSha256: packageCapabilitiesHash(driver),
    }));
    const authority = {
      schemaVersion: "qdevbot.driver-execution-trust-authority/2" as const,
      policyRevision: "qdevbot.driver-execution-trust/2" as const,
      stationRevisionId: sourceBundle.revision.stationRevisionId,
      manifestSha256: sourceBundle.manifestSha256,
      runtimeFingerprintHash: sourceBundle.runtimeFingerprint.fingerprintHash,
      qcodesValidatedHash: sourceBundle.qcodesValidatedHash,
      stationYamlSha256: sourceBundle.revision.stationYamlSha256,
      controlDescriptorSha256: sourceBundle.revision.controlDescriptorSha256,
      drivers: [],
      packageDrivers: packageAuthorityDrivers,
    };
    const authorization: DesktopStationDriverExecutionAuthorization = {
      schemaVersion: "qdevbot.driver-execution-authorization/2",
      authorizationId: "44444444-4444-4444-8444-444444444444",
      authority,
      authoritySha256: hash(canonicalJson(authority)),
      scope: "exact-station-revision",
      confirmed: true,
      authorizer: "local-user",
      confirmedAt: "2026-07-29T12:01:00.000Z",
      userDriverCodeExecuted: false,
      trustedImportCompletionClaimed: false,
    };
    const receipt: DesktopStationDriverExecutionAuthorizationReceipt = {
      schemaVersion: "qdevbot.driver-execution-authorization-receipt/1",
      authorizationId: authorization.authorizationId,
      stationRevisionId: authority.stationRevisionId,
      manifestSha256: authority.manifestSha256,
      runtimeFingerprintHash: authority.runtimeFingerprintHash,
      authoritySha256: authorization.authoritySha256,
      authorizationSha256: hash(canonicalJson(authorization)),
      issuedAt: authorization.confirmedAt,
      recordMac: "a".repeat(64),
    };
    const fixture = setup({
      bundle: sourceBundle,
      readiness: "driver-unverified",
      providerAvailable: true,
      executionAuthorizationRecord: { authorization, receipt },
    });

    const { station } = await fixture.service.promote({ stationRevisionId: sourceBundle.revision.stationRevisionId });

    expect(station).toMatchObject({
      controlReadiness: "driver-unverified",
      executionTrustStatus: "authorized",
      drivers: [],
      driverSources: [],
    });
    for (const driver of sourceBundle.packageDrivers!) {
      expect(station.packageDrivers).toContainEqual(expect.objectContaining({
        artifactKind: "installed-package",
        driverRevisionId: driver.binding.driverRevisionId,
        authoritySha256: driver.binding.authoritySha256,
        moduleName: driver.binding.moduleName,
        className: driver.binding.className,
        probeStatus: "not-run",
      }));
    }
    expect(existsSync(join(fixture.root, "library", station.stationId, "drivers"))).toBe(false);
    expect(fixture.registry.get(station.stationId)).toMatchObject({
      executionTrustStatus: "authorized",
      packageDrivers: station.packageDrivers,
    });
    expect(await fixture.service.promote({ stationRevisionId: sourceBundle.revision.stationRevisionId }))
      .toMatchObject({ station: { stationId: station.stationId, executionTrustStatus: "authorized" } });

    const receiptAuthority = new DesktopStationProfileRevisionService({
      storagePath: join(fixture.root, "package-probe-receipts"),
      driverAssistant: {} as never,
      stationDraftService: {} as never,
      runtimeEnvironmentService: {} as never,
    });
    const probeService = new DesktopStationDriverProbeService({
      revisionService: {
        getVerifiedCommittedRevisionBundle: fixture.revisionService.getVerifiedCommittedRevisionBundle,
        issueDriverProbeReceipt: receiptAuthority.issueDriverProbeReceipt.bind(receiptAuthority),
        verifyDriverProbeReceipt: receiptAuthority.verifyDriverProbeReceipt.bind(receiptAuthority),
      },
      runtimeEnvironmentService: fixture.runtimeEnvironmentService,
      stationRegistry: fixture.registry,
      sandbox: {
        async selfTest(runtime) {
          return {
            schemaVersion: "qdevbot.driver-probe-sandbox-attestation/1",
            providerId: "qdevbot.macos-seatbelt",
            policyRevision: "qdevbot.macos-seatbelt/1",
            sandboxExecutablePath: "/usr/bin/sandbox-exec",
            sandboxExecutableSha256: hash("package-sandbox-executable"),
            profileSha256: hash("package-sandbox-profile"),
            workerSha256: hash("package-sandbox-worker"),
            runtimeFingerprintHash: runtime.fingerprintHash,
            selfTestHash: hash("package-sandbox-self-test"),
            verifiedAt: "2026-07-29T12:02:00.000Z",
          };
        },
        async probeDriver() { throw new Error("Package-only revision must not probe a frozen source."); },
        async probePackageDriver({ driver }) {
          return {
            artifactKind: "installed-package",
            driverRevisionId: driver.driverRevisionId,
            authoritySha256: driver.authoritySha256,
            moduleSourceSha256: driver.moduleSourceSha256,
            runtimeFingerprintHash: driver.runtimeFingerprintHash,
            distribution: driver.distribution,
            version: driver.version,
            moduleName: driver.moduleName,
            className: driver.className,
            staticInspection: "verified",
            sandboxObservation: "clean-exit",
            status: "observed",
            durationMs: 8,
            userDriverCodeExecuted: true,
            trustedImportCompletion: false,
          };
        },
      },
      now: (() => {
        const times = [new Date("2026-07-29T12:02:00.000Z"), new Date("2026-07-29T12:02:01.000Z")];
        return () => times.shift() ?? new Date("2026-07-29T12:02:01.000Z");
      })(),
      createProbeId: () => "55555555-5555-4555-8555-555555555555",
    });
    const { station: probed, probe } = await probeService.probe({
      stationId: station.stationId,
      stationRevisionId: sourceBundle.revision.stationRevisionId,
    });
    expect(probe.schemaVersion).toBe("qdevbot.station-driver-probe/3");
    expect(probe.drivers).toHaveLength(sourceBundle.packageDrivers!.length);
    expect(probed.controlReadiness).toBe("ready");
    expect(probed.packageDrivers).toHaveLength(sourceBundle.packageDrivers!.length);
    for (const driver of sourceBundle.packageDrivers!) {
      expect(probed.packageDrivers).toContainEqual(expect.objectContaining({
        driverRevisionId: driver.binding.driverRevisionId,
        probeStatus: "observed",
      }));
    }
    const snapshot = fixture.registry.snapshot(join(fixture.root, "package-project"), station.stationId, {
      interpreter: sourceBundle.runtimeFingerprint.python.executableRealPath,
      dependencies: sourceBundle.runtimeFingerprint.dependencies.map((dependency) => dependency.requirement),
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    });
    expect(snapshot.driverSources).toEqual([]);
    expect(snapshot.packageDrivers).toEqual(probed.packageDrivers);

    const stationRecordPath = join(fixture.root, "library", station.stationId, "station.json");
    const tamperedRecord = JSON.parse(readFileSync(stationRecordPath, "utf8"));
    tamperedRecord.packageDrivers[0].capabilitiesSha256 = "f".repeat(64);
    writeFileSync(stationRecordPath, `${JSON.stringify(tamperedRecord, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    expect(fixture.registry.get(station.stationId)).toMatchObject({
      controlReadiness: "driver-unverified",
      executionTrustStatus: "stale",
    });

    const downgradedAuthority = { ...authority, schemaVersion: "qdevbot.driver-execution-trust-authority/1" as const, policyRevision: "qdevbot.driver-execution-trust/1" as const };
    const downgradedAuthorization: DesktopStationDriverExecutionAuthorization = {
      ...authorization,
      schemaVersion: "qdevbot.driver-execution-authorization/1",
      authority: downgradedAuthority,
      authoritySha256: hash(canonicalJson(downgradedAuthority)),
    };
    const downgradedFixture = setup({
      bundle: sourceBundle,
      readiness: "driver-unverified",
      providerAvailable: true,
      root: tempRoot("qdevbot-station-promotion-package-downgrade-"),
      executionAuthorizationRecord: { authorization: downgradedAuthorization, receipt: { ...receipt, authoritySha256: downgradedAuthorization.authoritySha256 } },
    });
    await expect(downgradedFixture.service.promote({ stationRevisionId: sourceBundle.revision.stationRevisionId }))
      .rejects.toThrow(/execution authorization does not match/i);
  });

  it("wires a real committed receipt through real QCoDeS static revalidation into the Library without importing the driver", async () => {
    const root = tempRoot("qdevbot-station-promotion-real-");
    const pythonPath = suitePython();
    expect(existsSync(pythonPath)).toBe(true);
    const runtimeEnvironmentService = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "runtime-config"),
    });
    const selected = suiteEnvironment();
    runtimeEnvironmentService.select(selected.kind, selected.path);
    const stationDraftService = new DesktopStationDraftService(
      pythonPath,
      join(root, "missing-instrmcp-repository"),
    );
    const revisionStoragePath = join(root, "revision-authority");
    const assistant = new DesktopStationDriverAssistantService(revisionStoragePath, () => pythonPath);
    let draft = assistant.saveDraft({ name: "Real promotion chain" });
    const markerPath = join(root, "real-driver-executed.txt");
    const source = [
      "from pathlib import Path",
      `Path(${JSON.stringify(markerPath)}).write_text('executed')`,
      "class PromotionChainDriver:",
      "    def __init__(self, name, address=None, timeout=1):",
      "        self.name = name",
      "",
    ].join("\n");
    const staged = await assistant.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: { kind: "add" },
      sourceOrigin: "imported",
      sourceFileName: "promotion_chain_driver.py",
      source,
      moduleName: "promotion_chain_driver",
      className: "PromotionChainDriver",
      dependencies: [],
      evidence: {
        manufacturer: "QDevBot integration test",
        model: "PROMOTION-CHAIN",
        transport: "visa",
        manualReference: "https://docs.example.invalid/promotion-chain",
      },
    });
    draft = assistant.confirmDriverReview({
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      attachmentId: staged.attachment.attachmentId,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: true,
    });
    const revisionService = new DesktopStationProfileRevisionService({
      storagePath: revisionStoragePath,
      driverAssistant: assistant,
      stationDraftService,
      runtimeEnvironmentService,
    });
    const model = {
      schemaVersion: "qdevbot.station-yaml-builder/1" as const,
      instruments: [{
        name: "meter",
        driverRevisionId: staged.driver.driverRevisionId,
        address: "USB0::1::INSTR",
        init: [{ name: "timeout", value: { kind: "number" as const, value: 2 } }],
        parameters: [],
      }],
    };
    assistant.saveProfileCandidate({
      draftId: draft.draftId,
      expectedDraftRevision: draft.revision,
      expectedCandidateRevision: null,
      model,
      controlDescriptor: null,
    });
    const preview = await revisionService.preview({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
    });
    expect(preview.validationToken).toMatch(/^qdstp1_/);
    expect(existsSync(markerPath)).toBe(false);
    const revision = await revisionService.commit({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      validationToken: preview.validationToken!,
    });
    const registry = new DesktopStationRegistry(join(root, "library"));
    const promotionService = new DesktopStationPromotionService({
      revisionService,
      stationDraftService,
      runtimeEnvironmentService,
      stationRegistry: registry,
    });

    const { station, promotion } = await promotionService.promote({
      stationRevisionId: revision.stationRevisionId,
    });

    expect(station).toMatchObject({
      stationRevisionId: revision.stationRevisionId,
      controlReadiness: "missing-safety",
      stationRevisionManifestSha256: promotion.manifestSha256,
      runtimeFingerprintHash: revision.runtimeFingerprintHash,
    });
    expect(readFileSync(station.profilePath, "utf8")).toBe(preview.stationYaml);
    expect(readFileSync(station.driverSources![0]!.path, "utf8")).toBe(source);
    expect(registry.list()).toHaveLength(1);
    expect(existsSync(markerPath)).toBe(false);
  // Windows re-attests every installed runtime artifact at each drift gate; the
  // platform-only pywin32 evidence can push this real chain beyond two minutes.
  }, process.platform === "win32" ? 300_000 : 60_000);

  it("promotes one receipt-verified missing-safety revision into the Library with exact lineage and mapped driver sources", async () => {
    const root = tempRoot("qdevbot-station-promotion-");
    const fixture = setup({
      root,
      bundle: bundle({
        readiness: "missing-safety",
        controlDescriptor: null,
        driverExecutionMarkerPath: join(root, "promotion-driver-executed.txt"),
      }),
    });

    const { station, promotion } = await fixture.service.promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
    });

    expect(station).toMatchObject({
      name: "Reviewed laboratory Station",
      stationType: "local",
      controlReadiness: "missing-safety",
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
      stationRevisionManifestSha256: fixture.sourceBundle.manifestSha256,
      runtimeFingerprintHash: fixture.sourceBundle.runtimeFingerprint.fingerprintHash,
      health: "unknown",
      safetyLock: false,
    });
    expect(promotion).toMatchObject({
      schemaVersion: "qdevbot.station-promotion/1",
      stationId: station.stationId,
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
      manifestSha256: fixture.sourceBundle.manifestSha256,
      qcodesValidatedHash: fixture.sourceBundle.qcodesValidatedHash,
      userDriverCodeExecuted: false,
    });
    expect(readFileSync(station.profilePath, "utf8")).toBe(stationYaml);
    expect(station.driverSources).toEqual([
      expect.objectContaining({ relativePath: "alpha_driver.py", sha256: hash(fixture.sourceBundle.drivers[0]!.source) }),
      expect.objectContaining({ relativePath: "beta_driver.py", sha256: hash(fixture.sourceBundle.drivers[1]!.source) }),
    ]);
    expect(readFileSync(station.driverSources![0]!.path, "utf8")).toBe(fixture.sourceBundle.drivers[0]!.source);
    expect(readFileSync(station.driverSources![1]!.path, "utf8")).toBe(fixture.sourceBundle.drivers[1]!.source);
    expect(existsSync(join(fixture.root, "promotion-driver-executed.txt"))).toBe(false);
    expect(fixture.verifiedBundleCalls).toBe(1);
    expect(fixture.fingerprintCalls.length).toBeGreaterThanOrEqual(3);
    expect(fixture.fingerprintCalls).toEqual(fixture.fingerprintCalls.map(() => [
      "alpha-sdk==1.0.0", "beta-sdk==2.0.0", "shared-sdk==3.0.0",
    ]));
    expect(fixture.validationCalls).toEqual([{
      input: {
        name: "Reviewed laboratory Station",
        stationYaml,
      },
      runtime: {
        pythonPath: "/controlled/runtime/bin/python",
        executableRealPath: "/controlled/runtime/bin/python",
        executableSha256: fixture.sourceBundle.runtimeFingerprint.python.executableSha256,
      },
    }]);
  });

  it.each([
    ["provider-unavailable", descriptor],
    ["driver-unverified", descriptor],
  ] as const)("persists an importable %s Station without claiming control readiness", async (readiness, controlDescriptor) => {
    const fixture = setup({
      bundle: bundle({ readiness, controlDescriptor }),
      readiness,
      providerAvailable: readiness === "driver-unverified",
    });

    const { station } = await fixture.service.promote({ stationRevisionId: fixture.sourceBundle.revision.stationRevisionId });

    expect(station.controlReadiness).toBe(readiness);
    expect(station.controlReadiness).not.toBe("ready");
    expect(JSON.parse(readFileSync(station.controlDescriptorPath!, "utf8"))).toEqual(descriptor);
    expect(fixture.providerCalls).toEqual([[
      descriptor.safetyProvider.providerId,
      descriptor.safetyProvider.providerRevision,
    ]]);
    expect(fixture.registry.list()).toHaveLength(1);
  });

  it.each([
    [SIMULATED_STATION_PROVIDER_ID, SIMULATED_STATION_PROVIDER_REVISION, "provider-unavailable"],
    [SIMULATED_STATION_PROVIDER_ID, hash("wrong-provider-revision"), "provider-unavailable"],
    ["unknown.provider", SIMULATED_STATION_PROVIDER_REVISION, "provider-unavailable"],
  ] as const)("the default resolver never lends the bundled provider tuple to a promoted user Station %s@%s", async (providerId, providerRevision, readiness) => {
    const controlDescriptor = {
      ...descriptor,
      safetyProvider: { ...descriptor.safetyProvider, providerId, providerRevision },
    };
    const fixture = setup({
      bundle: bundle({ readiness, controlDescriptor }),
      readiness,
    });
    const { station, promotion } = await fixture.createService({ providerResolver: undefined }).promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
    });

    expect(station.controlReadiness).toBe(readiness);
    expect(promotion.providerResolved).toBe(readiness === "driver-unverified");
  });

  it("rejects an invalid current QCoDeS/schema result instead of partially publishing a Library entry", async () => {
    const fixture = setup({ readiness: "invalid", importable: false });

    await expect(fixture.service.promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/static revalidation|invalid|schema/i);

    expect(fixture.registry.list()).toEqual([]);
  });

  it("fails closed when static readiness contradicts descriptor/provider evidence", async () => {
    const contradictions = [
      setup({
        bundle: bundle({ readiness: "missing-safety", controlDescriptor: descriptor }),
        readiness: "missing-safety",
        providerAvailable: false,
      }),
      setup({ readiness: "provider-unavailable", providerAvailable: true }),
      setup({ readiness: "driver-unverified", providerAvailable: false }),
    ];
    for (const fixture of contradictions) {
      await expect(fixture.service.promote({
        stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
      })).rejects.toThrow(/readiness|revalidation|provider|descriptor/i);
      expect(fixture.registry.list()).toEqual([]);
    }
  });

  it("rejects runtime drift both before static validation and at the final Library publication gate", async () => {
    let suffix = "drifted-before-validation";
    const before = setup({ runtimeSuffix: () => suffix });
    await expect(before.service.promote({
      stationRevisionId: before.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/runtime|environment|changed|fingerprint/i);
    expect(before.validationCalls).toEqual([]);
    expect(before.registry.list()).toEqual([]);

    suffix = "";
    const race = setup({ runtimeSuffix: () => suffix });
    let call = 0;
    const raceRuntime = {
      fingerprint(dependencies: string[]) {
        call += 1;
        if (call === 2) suffix = "drifted-at-publication";
        return { ...runtimeIdentity(suffix, dependencies), createdAt: "2026-07-29T12:05:00.000Z" };
      },
    };
    const racedService = new DesktopStationPromotionService({
      ...race.serviceOptions,
      runtimeEnvironmentService: raceRuntime,
    });
    await expect(racedService.promote({
      stationRevisionId: race.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/runtime|environment|changed|fingerprint/i);
    expect(race.registry.list()).toEqual([]);
    expect(readdirSync(join(race.root, "library"))).toEqual([]);
  });

  it.each([
    ["QCoDeS version", { qcodesVersion: "0.57.0" }],
    ["QCoDeS schema", { qcodesSchemaHash: hash("different-schema") }],
    ["validation interpreter", { pythonExecutableSha256: hash("different-python") }],
  ] as const)("rejects a %s mismatch reported by schema-only revalidation", async (_label, validationSource) => {
    const fixture = setup({ validationSource });

    await expect(fixture.service.promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/QCoDeS|schema|runtime|executable|validation/i);

    expect(fixture.registry.list()).toEqual([]);
  });

  it("locally rejects inconsistent bundle summaries and driver mappings even if an upstream object is supplied", async () => {
    const mutations: Array<(value: DesktopStationVerifiedRevisionBundle) => void> = [
      (value) => { value.stationYaml = `${value.stationYaml}# substituted\n`; },
      (value) => { value.normalizedModel.instruments[0]!.name = "substituted"; },
      (value) => {
        value.controlDescriptor = {
          ...descriptor,
          safetyProvider: { ...descriptor.safetyProvider, providerRevision: hash("substituted-provider") },
        };
      },
      (value) => { value.drivers[0]!.source = "class SubstitutedDriver: pass\n"; },
      (value) => { value.drivers[0]!.driverManifest.sourceFileName = "different_module.py"; },
      (value) => { value.drivers[0]!.driverManifest.dependencies = ["substituted-sdk==9.9.9"]; },
    ];
    for (const mutate of mutations) {
      const supplied = bundle();
      mutate(supplied);
      const fixture = setup({ bundle: supplied });
      await expect(fixture.service.promote({
        stationRevisionId: supplied.revision.stationRevisionId,
      })).rejects.toThrow(/bundle|content|descriptor|driver|mapping|summary|authority|revision/i);
      expect(fixture.registry.list()).toEqual([]);
    }
  });

  it("rejects validated-content, instrument-inventory, and parsed-descriptor drift", async () => {
    const mutations: Array<(value: DesktopStationDraftValidation) => DesktopStationDraftValidation> = [
      (value) => ({ ...value, validatedHash: hash("different-validated-content") }),
      (value) => ({
        ...value,
        instruments: value.instruments.map((instrument) => instrument.name === "meter"
          ? { ...instrument, driverType: "wrong_driver.WrongDriver" }
          : instrument),
      }),
    ];
    for (const mutate of mutations) {
      const fixture = setup();
      const stationDraftService = {
        ...fixture.stationDraftService,
        async validate(...args: Parameters<typeof fixture.stationDraftService.validate>) {
          return mutate(await fixture.stationDraftService.validate(...args));
        },
      };
      await expect(fixture.createService({ stationDraftService }).promote({
        stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
      })).rejects.toThrow(/revalidation|inventory|changed/i);
      expect(fixture.registry.list()).toEqual([]);
    }

    const descriptorFixture = setup({ providerAvailable: true });
    const stationDraftService = {
      ...descriptorFixture.stationDraftService,
      parseValidatedControlDescriptor() {
        return {
          ...descriptor,
          safetyProvider: { ...descriptor.safetyProvider, providerRevision: hash("substituted-provider") },
        };
      },
    };
    await expect(descriptorFixture.createService({ stationDraftService }).promote({
      stationRevisionId: descriptorFixture.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/control descriptor changed/i);
    expect(descriptorFixture.registry.list()).toEqual([]);
  });

  it("rejects a validator that reports user driver execution or falsely elevates a revision to ready", async () => {
    const executed = setup({ userDriverCodeExecuted: true });
    await expect(executed.service.promote({
      stationRevisionId: executed.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/static revalidation|user driver|executed|schema-only/i);
    expect(executed.registry.list()).toEqual([]);

    const elevated = setup({ readiness: "ready" });
    await expect(elevated.service.promote({
      stationRevisionId: elevated.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/driver probe|ready|static/i);
    expect(elevated.registry.list()).toEqual([]);
  });

  it.each([
    new Error("Station revision commit receipt is unavailable or invalid."),
    new Error("Station revision driver source is corrupt."),
    new Error("Station revision reference manifest hash is corrupt."),
  ])("requires the verified commit receipt and rejects revision tampering before any Library write", async (verifiedBundleError) => {
    const fixture = setup({ verifiedBundleError });

    await expect(fixture.service.promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(verifiedBundleError.message);

    expect(fixture.verifiedBundleCalls).toBe(1);
    expect(fixture.validationCalls).toEqual([]);
    expect(fixture.registry.list()).toEqual([]);
  });

  it("deduplicates concurrent and repeated promotion of the same immutable revision", async () => {
    const fixture = setup();
    const request = { stationRevisionId: fixture.sourceBundle.revision.stationRevisionId };

    const [first, second, third] = await Promise.all([
      fixture.service.promote(request),
      fixture.service.promote(request),
      fixture.createService().promote(request),
    ]);
    const repeated = await fixture.createService().promote(request);

    expect(new Set([first.station.stationId, second.station.stationId, third.station.stationId, repeated.station.stationId]))
      .toEqual(new Set([first.station.stationId]));
    expect(fixture.registry.list()).toHaveLength(1);
    expect(fixture.registry.list()[0]).toMatchObject({
      stationId: first.station.stationId,
      stationRevisionId: request.stationRevisionId,
      stationRevisionManifestSha256: fixture.sourceBundle.manifestSha256,
    });
  });

  it("resolves a competing writer at the deterministic rename commit point without duplicate or temporary entries", async () => {
    const fixture = setup();
    const registryPath = join(fixture.root, "library");
    const losingRegistry = new DesktopStationRegistry(registryPath);
    const winningRegistry = new DesktopStationRegistry(registryPath);
    let competingWrites = 0;
    const interleavedRegistry = {
      persistPromotedRevision(
        input: Parameters<DesktopStationRegistry["persistPromotedRevision"]>[0],
        beforeCommitPoint?: Parameters<DesktopStationRegistry["persistPromotedRevision"]>[1],
      ) {
        return losingRegistry.persistPromotedRevision(input, () => {
          beforeCommitPoint?.();
          competingWrites += 1;
          winningRegistry.persistPromotedRevision(input);
        });
      },
    };

    const { station } = await fixture.createService({ stationRegistry: interleavedRegistry }).promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
    });

    expect(competingWrites).toBe(1);
    expect(winningRegistry.list()).toEqual([expect.objectContaining({ stationId: station.stationId })]);
    expect(readdirSync(registryPath).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it("cleans pre-publish faults and recovers idempotently after a durable Library publish fault", async () => {
    const before = setup();
    const beforeRegistry = new DesktopStationRegistry(join(before.root, "library"), {
      faultInjector(stage) {
        if (stage === "before-promoted-station-publish") throw new Error("injected fault before Library publish");
      },
    });
    await expect(before.createService({ stationRegistry: beforeRegistry }).promote({
      stationRevisionId: before.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/before Library publish/i);
    expect(beforeRegistry.list()).toEqual([]);
    expect(readdirSync(join(before.root, "library"))).toEqual([]);

    const after = setup();
    const request = { stationRevisionId: after.sourceBundle.revision.stationRevisionId };
    const afterRegistry = new DesktopStationRegistry(join(after.root, "library"), {
      faultInjector(stage) {
        if (stage === "after-promoted-station-publish") throw new Error("injected crash after Library publish");
      },
    });
    await expect(after.createService({ stationRegistry: afterRegistry }).promote(request)).rejects.toThrow(/after Library publish/i);
    const persisted = afterRegistry.list();
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ stationRevisionId: request.stationRevisionId });

    const restartedRegistry = new DesktopStationRegistry(join(after.root, "library"));
    const recovered = await after.createService({ stationRegistry: restartedRegistry }).promote(request);
    expect(recovered.station.stationId).toBe(persisted[0]!.stationId);
    expect(restartedRegistry.list()).toHaveLength(1);
    expect(readdirSync(join(after.root, "library")).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it("never overwrites an occupied deterministic Station path", async () => {
    const fixture = setup();
    const stationId = `qdst_${fixture.sourceBundle.revision.stationRevisionId}`;
    const occupied = join(fixture.root, "library", stationId);
    mkdirSync(occupied, { mode: 0o700 });
    writeFileSync(join(occupied, "owner.txt"), "unrelated owner\n", "utf8");

    await expect(fixture.service.promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/unknown|existing|invalid|authority/i);

    expect(readFileSync(join(occupied, "owner.txt"), "utf8")).toBe("unrelated owner\n");
    expect(readdirSync(occupied)).toEqual(["owner.txt"]);
  });

  it.each(["empty directory", "dangling symlink"])("never replaces an occupied deterministic Station path containing an %s", async (kind) => {
    const fixture = setup();
    const stationId = `qdst_${fixture.sourceBundle.revision.stationRevisionId}`;
    const occupied = join(fixture.root, "library", stationId);
    if (kind === "empty directory") {
      mkdirSync(occupied, { mode: 0o700 });
    } else if (symlinksAllowed(dirname(occupied))) {
      symlinkSync(join(fixture.root, "missing-owner"), occupied);
    } else {
      expectSymlinkPlantingRefused(join(fixture.root, "missing-owner"), occupied);
      return;
    }

    await expect(fixture.service.promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow();

    const status = lstatSync(occupied);
    expect(kind === "empty directory" ? status.isDirectory() : status.isSymbolicLink()).toBe(true);
    if (status.isDirectory()) expect(readdirSync(occupied)).toEqual([]);
    else expect(readlinkSync(occupied)).toBe(join(fixture.root, "missing-owner"));
  });

  it("removes a private dead-process transaction on restart but fails closed on an unsafe abandoned transaction", () => {
    const cleanRoot = tempRoot("qdevbot-station-registry-recovery-");
    const cleanRegistryPath = join(cleanRoot, "library");
    mkdirSync(cleanRegistryPath, { mode: 0o700 });
    const deadName = `.qdst_${"a".repeat(64)}.99999999.${randomUUID()}.tmp`;
    mkdirSync(join(cleanRegistryPath, deadName), { mode: 0o700 });
    writeFileSync(join(cleanRegistryPath, deadName, "partial"), "partial\n", "utf8");

    new DesktopStationRegistry(cleanRegistryPath);
    expect(readdirSync(cleanRegistryPath)).toEqual([]);

    const unsafeRoot = tempRoot("qdevbot-station-registry-unsafe-recovery-");
    const unsafeRegistryPath = join(unsafeRoot, "library");
    mkdirSync(unsafeRegistryPath, { mode: 0o700 });
    const outside = join(unsafeRoot, "outside");
    mkdirSync(outside, { mode: 0o700 });
    if (!symlinksAllowed(unsafeRegistryPath)) {
      expectSymlinkPlantingRefused(outside, join(unsafeRegistryPath, deadName));
      return;
    }
    symlinkSync(outside, join(unsafeRegistryPath, deadName));

    expect(() => new DesktopStationRegistry(unsafeRegistryPath)).toThrow(/unsafe abandoned transaction/i);
    expect(existsSync(outside)).toBe(true);
  });

  it("recovers a dead no-replace publication reservation but never follows an unsafe transaction marker", () => {
    const cleanRoot = tempRoot("qdevbot-station-publication-recovery-");
    const cleanRegistryPath = join(cleanRoot, "library");
    const stationId = `qdst_${"b".repeat(64)}`;
    const incompletePath = join(cleanRegistryPath, stationId);
    mkdirSync(incompletePath, { recursive: true, mode: 0o700 });
    const transactionId = randomUUID();
    const transactionPath = join(cleanRegistryPath, `.${stationId}.99999999.${transactionId}.publish`);
    writeFileSync(transactionPath, `${JSON.stringify({
      pid: 99999999,
      stationId,
      transactionId,
    })}\n`, { encoding: "utf8", mode: 0o600 });
    writeFileSync(join(incompletePath, "station.yaml"), "instruments: {}\n", { encoding: "utf8", mode: 0o600 });

    const claimOnlyStationId = `qdst_${"c".repeat(64)}`;
    const claimOnlyTransactionId = randomUUID();
    const claimOnlyPath = join(cleanRegistryPath, `.${claimOnlyStationId}.99999999.${claimOnlyTransactionId}.publish`);
    writeFileSync(claimOnlyPath, `${JSON.stringify({
      pid: 99999999,
      stationId: claimOnlyStationId,
      transactionId: claimOnlyTransactionId,
    })}\n`, { encoding: "utf8", mode: 0o600 });

    new DesktopStationRegistry(cleanRegistryPath);
    expect(existsSync(incompletePath)).toBe(false);
    expect(existsSync(transactionPath)).toBe(false);
    expect(existsSync(claimOnlyPath)).toBe(false);

    const unsafeRoot = tempRoot("qdevbot-station-publication-unsafe-");
    const unsafeRegistryPath = join(unsafeRoot, "library");
    const outside = join(unsafeRoot, "outside-marker.json");
    mkdirSync(unsafeRegistryPath, { recursive: true, mode: 0o700 });
    writeFileSync(outside, `${JSON.stringify({ pid: 99999999, stationId, transactionId: randomUUID() })}\n`, "utf8");
    const reservation = join(unsafeRegistryPath, `.${stationId}.99999999.${randomUUID()}.publish`);
    if (!symlinksAllowed(unsafeRegistryPath)) {
      expectSymlinkPlantingRefused(outside, reservation);
      return;
    }
    symlinkSync(outside, reservation);

    expect(() => new DesktopStationRegistry(unsafeRegistryPath)).toThrow(/unsafe promotion transaction/i);
    expect(existsSync(outside)).toBe(true);
  });

  it("does not accept a tampered existing Library entry as an idempotent promotion result", async () => {
    const fixture = setup();
    const request = { stationRevisionId: fixture.sourceBundle.revision.stationRevisionId };
    const { station } = await fixture.service.promote(request);
    writeFileSync(station.profilePath, `${stationYaml}# tampered after promotion\n`, "utf8");

    await expect(fixture.createService().promote(request)).rejects.toThrow(/authority|changed|tamper|hash|invalid|match/i);

    expect(fixture.registry.list()).toHaveLength(1);
  });

  it("rejects descriptor, driver, metadata, and symlink substitution in an existing promoted Library entry", async () => {
    const substitutionLinkable = symlinksAllowed(tmpdir());
    const mutations: Array<(fixture: ReturnType<typeof setup>, stationId: string) => void> = [
      (fixture, stationId) => {
        const path = join(fixture.root, "library", stationId, "station.control.json");
        const value = JSON.parse(readFileSync(path, "utf8"));
        value.safetyProvider.abortSummary = "tampered descriptor";
        writeFileSync(path, `${JSON.stringify(value)}\n`, "utf8");
      },
      (fixture, stationId) => {
        const path = join(fixture.root, "library", stationId, "drivers", "alpha_driver.py");
        writeFileSync(path, "class TamperedDriver: pass\n", "utf8");
      },
      (fixture, stationId) => {
        const path = join(fixture.root, "library", stationId, "station.json");
        const value = JSON.parse(readFileSync(path, "utf8"));
        value.promotion.manifestSha256 = hash("tampered manifest");
        writeFileSync(path, `${JSON.stringify(value)}\n`, "utf8");
      },
      (fixture, stationId) => {
        const path = join(fixture.root, "library", stationId, "station.json");
        const value = JSON.parse(readFileSync(path, "utf8"));
        value.drivers[0].capabilityRevisionId = hash("tampered capability revision");
        writeFileSync(path, `${JSON.stringify(value)}\n`, "utf8");
      },
      // The two substitution mutators below plant a link. Where the host
      // grants no symlink privilege they cannot be staged at all, so they are
      // left out and the refusal is asserted once instead — the tampering the
      // other mutators cover is unaffected either way.
      ...(substitutionLinkable ? [
        (fixture: ReturnType<typeof setup>, stationId: string) => {
          const path = join(fixture.root, "library", stationId, "station.yaml");
          const outside = join(fixture.root, "outside-station.yaml");
          writeFileSync(outside, stationYaml, "utf8");
          unlinkSync(path);
          symlinkSync(outside, path);
        },
        (fixture: ReturnType<typeof setup>, stationId: string) => {
          const path = join(fixture.root, "library", stationId, "drivers", "alpha_driver.py");
          const outside = join(fixture.root, "outside-driver.py");
          writeFileSync(outside, fixture.sourceBundle.drivers[0]!.source, "utf8");
          unlinkSync(path);
          symlinkSync(outside, path);
        },
      ] : []),
    ];
    if (!substitutionLinkable) {
      const probeRoot = tempRoot("qdevbot-station-promotion-substitution-");
      expectSymlinkPlantingRefused(join(probeRoot, "outside"), join(probeRoot, "planted"));
    }
    for (const mutate of mutations) {
      const fixture = setup({ providerAvailable: true });
      const request = { stationRevisionId: fixture.sourceBundle.revision.stationRevisionId };
      const { station } = await fixture.service.promote(request);
      mutate(fixture, station.stationId);
      await expect(fixture.createService().promote(request)).rejects.toThrow(/authority|changed|corrupt|hash|invalid|match|safe/i);
      expect(fixture.registry.list()).toHaveLength(1);
    }
  });

  it("rejects malformed promotion requests and an invalid promotion clock without persistence", async () => {
    const fixture = setup();
    await expect(fixture.service.promote({ stationRevisionId: "not-a-revision" })).rejects.toThrow(/revision ID/i);
    await expect(fixture.service.promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
      stationYaml: "caller injection",
    } as never)).rejects.toThrow(/unknown fields/i);
    await expect(fixture.createService({ now: () => new Date(Number.NaN) }).promote({
      stationRevisionId: fixture.sourceBundle.revision.stationRevisionId,
    })).rejects.toThrow(/clock/i);
    expect(fixture.registry.list()).toEqual([]);
  });

  it("uses one isolated verified-bundle snapshot so validation-time mutation cannot poison persisted content", async () => {
    const sourceBundle = bundle();
    const fixture = setup({ bundle: sourceBundle });
    const originalYaml = sourceBundle.stationYaml;
    const originalSource = sourceBundle.drivers[0]!.source;
    const mutatingService = new DesktopStationPromotionService({
      ...fixture.serviceOptions,
      revisionService: {
        getVerifiedCommittedRevisionBundle: () => sourceBundle,
        listVerifiedCommittedRevisions: () => [structuredClone(sourceBundle.revision)],
      },
      runtimeEnvironmentService: {
        fingerprint(dependencies: string[]) {
          return { ...runtimeIdentity("", dependencies), createdAt: "2026-07-29T12:05:00.000Z" };
        },
      },
      stationDraftService: {
        async validate(input) {
          sourceBundle.stationYaml = "instruments: {}\n";
          sourceBundle.drivers[0]!.source = "raise RuntimeError('poisoned')\n";
          return {
            importable: true,
            controlReady: false,
            controlReadiness: "driver-unverified",
            validatedHash: sourceBundle.qcodesValidatedHash,
            stationName: input.name,
            instruments: [
              { name: "meter", driverType: "alpha_driver.AlphaDriver", driverImportStatus: "not-probed" },
              { name: "source", driverType: "beta_driver.BetaDriver", driverImportStatus: "not-probed" },
            ],
            issues: [],
            userDriverCodeExecuted: false,
            source: {
              sourceKind: "bundled-fallback",
              repositoryPath: "bundled:instrMCP",
              repositoryRef: "origin/main",
              revision: "1".repeat(40),
              stationExamplePath: "examples/station.yaml",
              stationExampleHash: hash("example"),
              qcodesVersion: "0.56.0",
              qcodesSchemaPath: sourceBundle.runtimeFingerprint.qcodesSchema.path,
              qcodesSchemaHash: sourceBundle.runtimeFingerprint.qcodesSchema.sha256,
              pythonExecutableRealPath: sourceBundle.runtimeFingerprint.python.executableRealPath,
              pythonExecutableSha256: sourceBundle.runtimeFingerprint.python.executableSha256,
            },
          };
        },
        parseValidatedControlDescriptor: () => descriptor,
      },
    });

    const { station } = await mutatingService.promote({ stationRevisionId: sourceBundle.revision.stationRevisionId });

    expect(readFileSync(station.profilePath, "utf8")).toBe(originalYaml);
    expect(readFileSync(station.driverSources![0]!.path, "utf8")).toBe(originalSource);
    expect(fixture.registry.list()).toHaveLength(1);
  });
});
