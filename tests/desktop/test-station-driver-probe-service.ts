import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  DesktopRuntimeFingerprint,
  DesktopStationControlDescriptorV1,
  DesktopStationLibraryDriver,
} from "../../src/desktop/contract.js";
import {
  createDesktopDriverProbeSandbox,
  DesktopDriverProbeSandboxError,
  type DesktopDriverProbeSandbox,
} from "../../src/desktop/macos-driver-probe-sandbox.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import {
  DesktopStationDriverProbeService,
} from "../../src/desktop/station-driver-probe-service.js";
import {
  DesktopStationProfileRevisionService,
  type DesktopStationVerifiedRevisionBundle,
} from "../../src/desktop/station-profile-revision-service.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";
import {
  SIMULATED_STATION_DRIVER_SOURCE,
} from "../../src/desktop/simulated-station-provider.js";

const roots: string[] = [];
let realRuntimeService: DesktopRuntimeEnvironmentService;
let realRuntime: Omit<DesktopRuntimeFingerprint, "createdAt">;
let realRuntimeConfigRoot: string;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

beforeAll(() => {
  const pythonPath = suitePython();
  expect(existsSync(pythonPath)).toBe(true);
  realRuntimeConfigRoot = mkdtempSync(join(tmpdir(), "qdevbot-probe-service-runtime-"));
  realRuntimeService = new DesktopRuntimeEnvironmentService({
    configDirectory: realRuntimeConfigRoot,
  });
  const selected = suiteEnvironment();
  realRuntimeService.select(selected.kind, selected.path);
  const { createdAt: _createdAt, ...runtime } = realRuntimeService.fingerprint();
  realRuntime = runtime;
}, process.platform === "win32" ? 180_000 : 60_000);

afterAll(() => rmSync(realRuntimeConfigRoot, { recursive: true, force: true }));

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const descriptor: DesktopStationControlDescriptorV1 = {
  schemaVersion: "qdevbot.station-control/1",
  health: {
    readbacks: [{ instrument: "demo_gate", parameter: "dac1" }],
    identityQueries: [],
  },
  safetyProvider: {
    providerId: "test.exact-audited-provider",
    providerRevision: sha256("exact-audited-provider"),
    abortSummary: "Abort the reviewed source",
    finalizationSummary: "Return and verify the source at its safe state",
    finalReadbacks: [{ instrument: "demo_gate", parameter: "dac1" }],
    preserveStateSupported: false,
  },
};

interface DriverFixture {
  source: string;
  moduleName: string;
  className: string;
  driverRevisionId: string;
  sourceSha256: string;
  capabilityRevisionId: string;
}

function driverFixture(
  source = SIMULATED_STATION_DRIVER_SOURCE,
  moduleName = "qdevbot_desktop_simulator",
  className = "QDevBotSimulatedInstrument",
): DriverFixture {
  return {
    source,
    moduleName,
    className,
    driverRevisionId: sha256(`driver-revision\0${moduleName}\0${className}\0${source}`),
    sourceSha256: sha256(source),
    capabilityRevisionId: sha256(`driver-capability\0${moduleName}\0${className}`),
  };
}

function verifiedBundle(
  drivers: DriverFixture[] = [driverFixture()],
  runtime: Omit<DesktopRuntimeFingerprint, "createdAt"> = realRuntime,
): DesktopStationVerifiedRevisionBundle {
  const stationRevisionId = sha256(`station-revision\0${drivers.map((driver) => driver.driverRevisionId).join("\0")}`);
  return {
    revision: { stationRevisionId },
    manifestSha256: sha256(`manifest\0${stationRevisionId}`),
    runtimeFingerprint: structuredClone(runtime),
    drivers: drivers.map((driver, index) => ({
      binding: {
        attachmentId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        driverRevisionId: driver.driverRevisionId,
        reviewId: `00000000-0000-4000-8000-${String(index + 101).padStart(12, "0")}`,
        sourceSha256: driver.sourceSha256,
        reviewedDigest: sha256(`reviewed\0${driver.sourceSha256}`),
        capabilityRevisionId: driver.capabilityRevisionId,
        moduleName: driver.moduleName,
        className: driver.className,
        dependencies: [],
      },
      source: driver.source,
      driverManifest: { dependencies: [] },
    })),
  } as unknown as DesktopStationVerifiedRevisionBundle;
}

function setup(options: {
  bundle?: DesktopStationVerifiedRevisionBundle;
  providerResolved?: boolean;
  runtimeEnvironmentService?: Pick<DesktopRuntimeEnvironmentService, "fingerprint"> &
    Partial<Pick<DesktopRuntimeEnvironmentService, "isPackagedManagedRuntime">>;
  revisionService?: { getVerifiedCommittedRevisionBundle(stationRevisionId: string): DesktopStationVerifiedRevisionBundle };
  sandbox?: DesktopDriverProbeSandbox;
} = {}) {
  const root = tempRoot("qdevbot-probe-service-");
  const bundle = options.bundle ?? verifiedBundle();
  const stationRevisionId = bundle.revision.stationRevisionId;
  const stationId = `qdst_${stationRevisionId}`;
  const registry = new DesktopStationRegistry(join(root, "library"));
  const providerResolved = options.providerResolved ?? true;
  const controlReadiness = providerResolved ? "driver-unverified" as const : "provider-unavailable" as const;
  const libraryDrivers: DesktopStationLibraryDriver[] = bundle.drivers.map((item) => ({
    driverRevisionId: item.binding.driverRevisionId,
    sourceSha256: item.binding.sourceSha256,
    capabilityRevisionId: item.binding.capabilityRevisionId,
    moduleName: item.binding.moduleName,
    className: item.binding.className,
    dependencies: [...item.binding.dependencies],
    probeStatus: "not-run",
  }));
  registry.persistPromotedRevision({
    name: "Driver probe Station",
    stationYaml: [
      "instruments:",
      ...bundle.drivers.flatMap((item, index) => [
        `  instrument_${index}:`,
        `    type: ${item.binding.moduleName}.${item.binding.className}`,
      ]),
      "",
    ].join("\n"),
    stationType: "local",
    controlReadiness,
    controlDescriptor: descriptor,
    driverSources: bundle.drivers.map((item) => ({
      relativePath: `${item.binding.moduleName}.py`,
      source: item.source,
    })),
    stationRevisionId,
    stationRevisionManifestSha256: bundle.manifestSha256,
    runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
    drivers: libraryDrivers,
    promotion: {
      schemaVersion: "qdevbot.station-promotion/1",
      stationId,
      stationRevisionId,
      manifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      qcodesValidatedHash: sha256("probe-service-qcodes-validation"),
      controlReadiness,
      providerResolved,
      promotedAt: "2026-07-29T12:00:00.000Z",
      userDriverCodeExecuted: false,
    },
  });
  const revisionAuthority = new DesktopStationProfileRevisionService({
    storagePath: join(root, "revision-authority"),
    driverAssistant: {} as never,
    stationDraftService: {} as never,
    runtimeEnvironmentService: {} as never,
  });
  const revisionLookup = options.revisionService ?? {
    getVerifiedCommittedRevisionBundle(requested: string) {
      if (requested !== stationRevisionId) throw new Error("Unknown committed Station revision.");
      return structuredClone(bundle);
    },
  };
  const revisionService = {
    getVerifiedCommittedRevisionBundle: revisionLookup.getVerifiedCommittedRevisionBundle.bind(revisionLookup),
    issueDriverProbeReceipt: revisionAuthority.issueDriverProbeReceipt.bind(revisionAuthority),
    verifyDriverProbeReceipt: revisionAuthority.verifyDriverProbeReceipt.bind(revisionAuthority),
  };
  const runtimeEnvironmentService = options.runtimeEnvironmentService ?? realRuntimeService;
  const sandboxProvider = options.sandbox ?? createDesktopDriverProbeSandbox({
    storagePath: join(root, "sandbox"),
  });
  const service = new DesktopStationDriverProbeService({
    revisionService,
    runtimeEnvironmentService,
    stationRegistry: registry,
    sandbox: sandboxProvider,
    createProbeId: () => "00000000-0000-4000-8000-000000000001",
  });
  return { root, bundle, stationId, stationRevisionId, registry, revisionService, sandboxProvider, service };
}

function failingSandbox(code: DesktopDriverProbeSandboxError["code"]) {
  return {
    selfTest: vi.fn(async () => { throw new DesktopDriverProbeSandboxError(code); }),
    probeDriver: vi.fn(async () => { throw new Error("probeDriver must not run after failed self-test"); }),
  } satisfies DesktopDriverProbeSandbox;
}

describe.sequential("DesktopStationDriverProbeService", () => {
  it("runs the exact promoted revision and persists an honest clean-exit observation without granting readiness", async () => {
    const fixture = setup();

    const { station, probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(probe).toMatchObject({
      schemaVersion: "qdevbot.station-driver-probe/2",
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
      manifestSha256: fixture.bundle.manifestSha256,
      runtimeFingerprintHash: fixture.bundle.runtimeFingerprint.fingerprintHash,
      status: "observed",
      userDriverCodeExecuted: true,
      trustedImportCompletion: false,
      instrumentInstantiated: false,
      connectivityChecked: false,
      networkAccessAllowed: false,
      deviceAccessAllowed: false,
      subprocessAllowed: false,
      drivers: [{
        driverRevisionId: fixture.bundle.drivers[0]!.binding.driverRevisionId,
        sourceSha256: fixture.bundle.drivers[0]!.binding.sourceSha256,
        moduleName: "qdevbot_desktop_simulator",
        className: "QDevBotSimulatedInstrument",
        staticInspection: "verified",
        sandboxObservation: "clean-exit",
        status: "observed",
        userDriverCodeExecuted: true,
        trustedImportCompletion: false,
      }],
    });
    expect(probe.sandbox).toMatchObject({
      providerId: process.platform === "win32" ? "qdevbot.windows-appcontainer-job" : "qdevbot.macos-seatbelt",
      selfTestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.health).toBe("unknown");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "observed" })]);
  }, 60_000);

  it("observes two exact reviewed drivers but leaves execution trust unresolved", async () => {
    const first = driverFixture();
    const second = driverFixture(
      SIMULATED_STATION_DRIVER_SOURCE,
      "qdevbot_desktop_simulator_secondary",
      "QDevBotSimulatedInstrument",
    );
    const fixture = setup({ bundle: verifiedBundle([first, second]) });

    const { station, probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(probe.status).toBe("observed");
    expect(probe.drivers).toHaveLength(2);
    expect(probe.drivers).toEqual([
      expect.objectContaining({ moduleName: first.moduleName, status: "observed", trustedImportCompletion: false }),
      expect.objectContaining({ moduleName: second.moduleName, status: "observed", trustedImportCompletion: false }),
    ]);
    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.drivers).toEqual([
      expect.objectContaining({ probeStatus: "observed" }),
      expect.objectContaining({ probeStatus: "observed" }),
    ]);
  }, 60_000);

  it("probes every exact driver but keeps the Station blocked when any real import fails", async () => {
    const invalid = driverFixture("class NotAnInstrument:\n    pass\n", "invalid_driver", "NotAnInstrument");
    const fixture = setup({ bundle: verifiedBundle([driverFixture(), invalid]) });

    const { station, probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(probe.status).toBe("failed");
    expect(probe.failureCode).toBe("driver-import-failed");
    expect(probe.drivers).toEqual([
      expect.objectContaining({ moduleName: "qdevbot_desktop_simulator", status: "observed", userDriverCodeExecuted: true }),
      expect.objectContaining({ moduleName: "invalid_driver", status: "failed", failureCode: "driver-import-failed", userDriverCodeExecuted: true }),
    ]);
    expect(probe.userDriverCodeExecuted).toBe(true);
    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.drivers).toEqual([
      expect.objectContaining({ probeStatus: "observed" }),
      expect.objectContaining({ probeStatus: "failed" }),
    ]);
  }, 60_000);

  it.each([
    "sandbox-unavailable",
    "sandbox-attestation-failed",
    "sandbox-self-test-failed",
  ] as const)("persists a stable %s failure without attempting user code", async (code) => {
    const sandboxProvider = failingSandbox(code);
    const fixture = setup({ sandbox: sandboxProvider });

    const { station, probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(probe).toMatchObject({
      status: "failed",
      failureCode: code,
      userDriverCodeExecuted: false,
      drivers: [{ status: "failed", failureCode: code, userDriverCodeExecuted: false }],
    });
    expect(probe.sandbox).toBeUndefined();
    expect(sandboxProvider.probeDriver).not.toHaveBeenCalled();
    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "failed" })]);
  });

  it("records a static-inspection protocol failure without claiming candidate execution", async () => {
    const root = tempRoot("qdevbot-probe-static-phase-");
    const realSandbox = createDesktopDriverProbeSandbox({ storagePath: join(root, "sandbox") });
    const sandboxProvider = {
      selfTest: (runtime: Omit<DesktopRuntimeFingerprint, "createdAt">) => realSandbox.selfTest(runtime),
      probeDriver: vi.fn(async () => {
        throw new DesktopDriverProbeSandboxError("driver-probe-protocol", "static-inspection");
      }),
    } satisfies DesktopDriverProbeSandbox;
    const fixture = setup({ sandbox: sandboxProvider });

    const { probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(probe).toMatchObject({ status: "failed", userDriverCodeExecuted: false });
    expect(probe.drivers).toEqual([expect.objectContaining({
      status: "failed",
      staticInspection: "failed",
      sandboxObservation: "not-run",
      userDriverCodeExecuted: false,
      trustedImportCompletion: false,
    })]);
  }, 60_000);

  it("rejects malformed, extra-field, and cross-lineage requests before touching the sandbox", async () => {
    const sandboxProvider = failingSandbox("sandbox-unavailable");
    const fixture = setup({ sandbox: sandboxProvider });
    const invalid = [
      null,
      {},
      { stationId: fixture.stationId, stationRevisionId: fixture.stationRevisionId, apiKey: "must-not-be-accepted" },
      { stationId: "../escape", stationRevisionId: fixture.stationRevisionId },
      { stationId: fixture.stationId, stationRevisionId: sha256("other-revision") },
    ];

    for (const payload of invalid) {
      await expect(fixture.service.probe(payload as never)).rejects.toThrow(/request|authority|match|field/i);
    }
    expect(sandboxProvider.selfTest).not.toHaveBeenCalled();
    expect(sandboxProvider.probeDriver).not.toHaveBeenCalled();
    expect(fixture.registry.get(fixture.stationId)).toMatchObject({
      controlReadiness: "driver-unverified",
      drivers: [expect.objectContaining({ probeStatus: "not-run" })],
    });
  });

  it("fails before sandbox execution when the selected runtime no longer matches the revision fingerprint", async () => {
    const sandboxProvider = failingSandbox("sandbox-unavailable");
    const driftedRuntime = {
      ...realRuntime,
      fingerprintHash: sha256("different-runtime"),
    };
    const fixture = setup({
      sandbox: sandboxProvider,
      runtimeEnvironmentService: {
        fingerprint: vi.fn(() => ({ ...driftedRuntime, createdAt: new Date().toISOString() })),
      },
    });

    const { station, probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(probe).toMatchObject({
      status: "failed",
      failureCode: "runtime-mismatch",
      userDriverCodeExecuted: false,
    });
    expect(probe.drivers).toEqual([expect.objectContaining({ status: "failed", userDriverCodeExecuted: false })]);
    expect(sandboxProvider.selfTest).not.toHaveBeenCalled();
    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
  });

  it("rechecks a source-only Station in the current attested managed Runtime after an update", async () => {
    const committedRuntime = {
      ...realRuntime,
      environment: { ...realRuntime.environment, kind: "managed" as const },
      fingerprintHash: sha256("managed-runtime-before-update"),
    };
    const currentRuntime = {
      ...committedRuntime,
      fingerprintHash: sha256("managed-runtime-after-update"),
    };
    const runtimeEnvironmentService = {
      fingerprint: vi.fn(() => ({ ...currentRuntime, createdAt: new Date().toISOString() })),
      isPackagedManagedRuntime: vi.fn(() => true),
    };
    const fixture = setup({
      bundle: verifiedBundle([driverFixture()], committedRuntime),
      runtimeEnvironmentService,
    });

    const { station, probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(probe).toMatchObject({
      status: "observed",
      runtimeFingerprintHash: currentRuntime.fingerprintHash,
      userDriverCodeExecuted: true,
    });
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "observed" })]);
    expect(fixture.registry.get(fixture.stationId).driverProbe).toMatchObject({
      status: "observed",
      runtimeFingerprintHash: currentRuntime.fingerprintHash,
    });
  }, 60_000);

  it("invalidates a real clean-exit observation when the selected runtime changes before evidence persistence", async () => {
    let fingerprintCalls = 0;
    const runtimeAuthority = {
      fingerprint: vi.fn((): DesktopRuntimeFingerprint => {
        fingerprintCalls += 1;
        const current = fingerprintCalls === 1
          ? realRuntime
          : { ...realRuntime, fingerprintHash: sha256("runtime-replaced-after-probe") };
        return { ...current, createdAt: new Date().toISOString() };
      }),
    };
    const fixture = setup({ runtimeEnvironmentService: runtimeAuthority });

    const { station, probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(runtimeAuthority.fingerprint).toHaveBeenCalledTimes(2);
    expect(probe).toMatchObject({
      status: "failed",
      failureCode: "runtime-mismatch",
      userDriverCodeExecuted: true,
      connectivityChecked: false,
    });
    expect(probe.drivers).toEqual([expect.objectContaining({ status: "observed", userDriverCodeExecuted: true })]);
    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
  }, 60_000);

  it("invalidates a real clean-exit observation when immutable revision authority changes during the probe", async () => {
    const original = verifiedBundle();
    const changed = structuredClone(original);
    changed.manifestSha256 = sha256("substituted-manifest-after-probe");
    let revisionCalls = 0;
    const revisionService = {
      getVerifiedCommittedRevisionBundle: vi.fn(() => {
        revisionCalls += 1;
        return structuredClone(revisionCalls === 1 ? original : changed);
      }),
    };
    const fixture = setup({ bundle: original, revisionService });

    const { station, probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(revisionService.getVerifiedCommittedRevisionBundle).toHaveBeenCalledTimes(2);
    expect(probe).toMatchObject({
      status: "failed",
      failureCode: "revision-mismatch",
      userDriverCodeExecuted: true,
      connectivityChecked: false,
    });
    expect(probe.drivers).toEqual([expect.objectContaining({ status: "observed", userDriverCodeExecuted: true })]);
    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
  }, 60_000);

  it("invalidates a clean-exit observation when revision source and binding hashes change during the probe", async () => {
    const original = verifiedBundle();
    const changed = structuredClone(original);
    const changedSource = `${changed.drivers[0]!.source}\n# substituted after probe\n`;
    changed.drivers[0]!.source = changedSource;
    changed.drivers[0]!.binding.sourceSha256 = sha256(changedSource);
    changed.drivers[0]!.binding.driverRevisionId = sha256(`changed-driver\0${changedSource}`);
    let revisionCalls = 0;
    const revisionService = {
      getVerifiedCommittedRevisionBundle: vi.fn(() => {
        revisionCalls += 1;
        return structuredClone(revisionCalls === 1 ? original : changed);
      }),
    };
    const fixture = setup({ bundle: original, revisionService });

    const { station, probe } = await fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    });

    expect(probe).toMatchObject({ status: "failed", failureCode: "revision-mismatch", userDriverCodeExecuted: true });
    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
  }, 60_000);

  it("refuses a promoted Library/revision hash mismatch without persisting partial evidence", async () => {
    const fixture = setup();
    const recordPath = join(fixture.registry.registryPath, fixture.stationId, "station.json");
    const record = fixture.registry.get(fixture.stationId);
    const wrong = { ...record, stationRevisionManifestSha256: sha256("different-library-manifest") };
    writeFileSync(recordPath, `${JSON.stringify(wrong, null, 2)}\n`, "utf8");

    await expect(fixture.service.probe({
      stationId: fixture.stationId,
      stationRevisionId: fixture.stationRevisionId,
    })).rejects.toThrow(/immutable Station Library authority/i);

    expect(fixture.registry.get(fixture.stationId).driverProbe).toBeUndefined();
  });
});
