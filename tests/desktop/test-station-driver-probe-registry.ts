import { createHash } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  DesktopRuntimeFingerprint,
  DesktopStationControlDescriptorV1,
  DesktopStationDriverProbeEvidence,
  DesktopStationLibraryDriver,
} from "../../src/desktop/contract.js";
import { createDesktopDriverProbeSandbox } from "../../src/desktop/macos-driver-probe-sandbox.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import { DesktopStationProfileRevisionService } from "../../src/desktop/station-profile-revision-service.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";
import {
  DesktopStationRegistry,
  stationDriverProbeAuthorityHash,
} from "../../src/desktop/station-registry.js";
import {
  SIMULATED_STATION_DRIVER_SOURCE,
} from "../../src/desktop/simulated-station-provider.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];
const receiptAuthorities = new Map<string, DesktopStationProfileRevisionService>();

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  receiptAuthorities.clear();
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

const stationRevisionId = sha256("probe-station-revision");
const manifestSha256 = sha256("probe-station-manifest");
let runtimeFingerprintHash = "";
let genuineObservedEvidence: DesktopStationDriverProbeEvidence;
const driverSource = SIMULATED_STATION_DRIVER_SOURCE;
const driver: DesktopStationLibraryDriver = {
  driverRevisionId: sha256("reviewed-driver-revision"),
  sourceSha256: sha256(driverSource),
  capabilityRevisionId: sha256("reviewed-driver-capabilities"),
  moduleName: "qdevbot_desktop_simulator",
  className: "QDevBotSimulatedInstrument",
  dependencies: ["qcodes==0.56.0"],
  probeStatus: "not-run",
};

beforeAll(async () => {
  const suiteRoot = mkdtempSync(join(tmpdir(), "qdevbot-driver-probe-registry-authority-"));
  try {
    const pythonPath = suitePython();
    expect(existsSync(pythonPath)).toBe(true);
    const runtimeService = new DesktopRuntimeEnvironmentService({ configDirectory: join(suiteRoot, "runtime") });
    const selected = suiteEnvironment();
    runtimeService.select(selected.kind, selected.path);
    const { createdAt: _createdAt, ...runtime } = runtimeService.fingerprint();
    runtimeFingerprintHash = runtime.fingerprintHash;
    const provider = createDesktopDriverProbeSandbox({ storagePath: join(suiteRoot, "sandbox") });
    const startedAt = new Date().toISOString();
    const sandbox = await provider.selfTest(runtime);
    const result = await provider.probeDriver({
      runtimeFingerprint: runtime as Omit<DesktopRuntimeFingerprint, "createdAt">,
      driver: {
        driverRevisionId: driver.driverRevisionId,
        sourceSha256: driver.sourceSha256,
        moduleName: driver.moduleName,
        className: driver.className,
        source: driverSource,
      },
    });
    expect(result.status).toBe("observed");
    genuineObservedEvidence = {
      schemaVersion: "qdevbot.station-driver-probe/2",
      probeId: "00000000-0000-4000-8000-000000000001",
      stationId: `qdst_${stationRevisionId}`,
      stationRevisionId,
      manifestSha256,
      runtimeFingerprintHash,
      stationAuthoritySha256: "0".repeat(64),
      sandbox,
      status: "observed",
      drivers: [result],
      startedAt,
      completedAt: new Date().toISOString(),
      userDriverCodeExecuted: true,
      trustedImportCompletion: false,
      instrumentInstantiated: false,
      connectivityChecked: false,
      networkAccessAllowed: false,
      deviceAccessAllowed: false,
      subprocessAllowed: false,
    };
  } finally {
    rmSync(suiteRoot, { recursive: true, force: true });
  }
}, process.platform === "win32" ? 180_000 : 60_000);
const descriptor: DesktopStationControlDescriptorV1 = {
  schemaVersion: "qdevbot.station-control/1",
  health: {
    readbacks: [{ instrument: "meter", parameter: "voltage" }],
    identityQueries: [],
  },
  safetyProvider: {
    providerId: "test.reviewed-provider",
    providerRevision: sha256("reviewed-provider"),
    abortSummary: "Abort the reviewed source",
    finalizationSummary: "Return and verify the source at its safe state",
    finalReadbacks: [{ instrument: "meter", parameter: "voltage" }],
    preserveStateSupported: false,
  },
};

function setup(options: {
  providerResolved?: boolean;
  runtimeVerifier?: () => boolean;
  faultInjector?: NonNullable<ConstructorParameters<typeof DesktopStationRegistry>[1]>["faultInjector"];
} = {}) {
  const root = tempRoot("qdevbot-driver-probe-registry-");
  const receiptAuthority = new DesktopStationProfileRevisionService({
    storagePath: join(root, "receipt-authority"),
    driverAssistant: {} as never,
    stationDraftService: {} as never,
    runtimeEnvironmentService: {} as never,
  });
  const receiptVerifier = receiptAuthority.verifyDriverProbeReceipt.bind(receiptAuthority);
  const registryPath = join(root, "library");
  receiptAuthorities.set(registryPath, receiptAuthority);
  const registry = new DesktopStationRegistry(registryPath, {
    driverProbeReceiptVerifier: receiptVerifier,
    driverProbeRuntimeVerifier: options.runtimeVerifier ?? (() => true),
    faultInjector: options.faultInjector,
  });
  const stationId = `qdst_${stationRevisionId}`;
  const providerResolved = options.providerResolved ?? true;
  const controlReadiness = providerResolved ? "driver-unverified" as const : "provider-unavailable" as const;
  const station = registry.persistPromotedRevision({
    name: "Reviewed probe Station",
    stationYaml: [
      "instruments:",
      "  meter:",
      "    type: qdevbot_desktop_simulator.QDevBotSimulatedInstrument",
      "",
    ].join("\n"),
    stationType: "local",
    controlReadiness,
    controlDescriptor: descriptor,
    driverSources: [{ relativePath: "qdevbot_desktop_simulator.py", source: driverSource }],
    stationRevisionId,
    stationRevisionManifestSha256: manifestSha256,
    runtimeFingerprintHash,
    drivers: [structuredClone(driver)],
    promotion: {
      schemaVersion: "qdevbot.station-promotion/1",
      stationId,
      stationRevisionId,
      manifestSha256,
      runtimeFingerprintHash,
      qcodesValidatedHash: sha256("validated-station"),
      controlReadiness,
      providerResolved,
      promotedAt: "2026-07-29T12:00:00.000Z",
      userDriverCodeExecuted: false,
    },
  });
  genuineObservedEvidence.stationAuthoritySha256 = stationDriverProbeAuthorityHash(station);
  return { root, registry, station };
}

function observedEvidence(overrides: Partial<DesktopStationDriverProbeEvidence> = {}): DesktopStationDriverProbeEvidence {
  return { ...structuredClone(genuineObservedEvidence), ...overrides };
}

function persist(registry: DesktopStationRegistry, evidence: DesktopStationDriverProbeEvidence) {
  const receiptAuthority = receiptAuthorities.get(registry.registryPath);
  if (!receiptAuthority) throw new Error("Missing test probe receipt authority.");
  return registry.persistDriverProbeEvidence({
    stationId: evidence.stationId,
    stationRevisionId: evidence.stationRevisionId,
    stationRevisionManifestSha256: evidence.manifestSha256,
    runtimeFingerprintHash: evidence.runtimeFingerprintHash,
    evidence,
    receipt: receiptAuthority.issueDriverProbeReceipt(evidence),
  });
}

function reopenRegistry(path: string, runtimeMatches: () => boolean = () => true): DesktopStationRegistry {
  const receiptAuthority = receiptAuthorities.get(path);
  if (!receiptAuthority) throw new Error("Missing test probe receipt authority.");
  return new DesktopStationRegistry(path, {
    driverProbeReceiptVerifier: receiptAuthority.verifyDriverProbeReceipt.bind(receiptAuthority),
    driverProbeRuntimeVerifier: runtimeMatches,
  });
}

describe("DesktopStationRegistry driver probe evidence", () => {
  it("rejects shape-valid probe evidence without a host-authenticated receipt", () => {
    const { registry } = setup();
    const evidence = observedEvidence();

    expect(() => registry.persistDriverProbeEvidence({
      stationId: evidence.stationId,
      stationRevisionId: evidence.stationRevisionId,
      stationRevisionManifestSha256: evidence.manifestSha256,
      runtimeFingerprintHash: evidence.runtimeFingerprintHash,
      evidence,
      receipt: {
        schemaVersion: "qdevbot.station-driver-probe-receipt/1",
        probeId: evidence.probeId,
        stationId: evidence.stationId,
        stationRevisionId: evidence.stationRevisionId,
        manifestSha256: evidence.manifestSha256,
        runtimeFingerprintHash: evidence.runtimeFingerprintHash,
        evidenceSha256: sha256(JSON.stringify(evidence)),
        issuedAt: new Date().toISOString(),
        recordMac: "a".repeat(64),
      },
    })).toThrow(/receipt.*invalid/i);
  });

  it("binds the authenticated receipt to every evidence byte", () => {
    const { registry } = setup();
    const evidence = observedEvidence();
    const receiptAuthority = receiptAuthorities.get(registry.registryPath)!;
    const receipt = receiptAuthority.issueDriverProbeReceipt(evidence);
    const changed = structuredClone(evidence);
    changed.drivers[0]!.durationMs += 1;

    expect(() => registry.persistDriverProbeEvidence({
      stationId: changed.stationId,
      stationRevisionId: changed.stationRevisionId,
      stationRevisionManifestSha256: changed.manifestSha256,
      runtimeFingerprintHash: changed.runtimeFingerprintHash,
      evidence: changed,
      receipt,
    })).toThrow(/receipt.*invalid/i);
  });

  it("persists an exact clean observation without granting control readiness", () => {
    const { registry } = setup();

    const station = persist(registry, observedEvidence());

    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.health).toBe("unknown");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "observed" })]);
    expect(station.driverProbe).toMatchObject({
      status: "observed",
      trustedImportCompletion: false,
      userDriverCodeExecuted: true,
      instrumentInstantiated: false,
      connectivityChecked: false,
      networkAccessAllowed: false,
      deviceAccessAllowed: false,
      subprocessAllowed: false,
    });
    expect(reopenRegistry(registry.registryPath).get(station.stationId)).toMatchObject({
      controlReadiness: "driver-unverified",
      driverProbe: { probeId: station.driverProbe!.probeId, connectivityChecked: false },
    });
  });

  it("accepts authenticated Windows AppContainer probe evidence", () => {
    const { registry } = setup();
    const evidence = observedEvidence();
    evidence.sandbox = {
      ...evidence.sandbox!,
      providerId: "qdevbot.windows-appcontainer-job",
      policyRevision: "qdevbot.windows-appcontainer-job/3",
      sandboxExecutablePath: "C:\\QDevBot\\qdevbot-windows-sandbox-host.exe",
      profileSha256: sha256("windows-appcontainer-job-policy"),
    };

    const station = persist(registry, evidence);

    expect(station.driverProbe?.sandbox).toMatchObject({
      providerId: "qdevbot.windows-appcontainer-job",
      policyRevision: "qdevbot.windows-appcontainer-job/3",
    });
  });

  it("does not turn a provider-unavailable Station into ready after a clean sandbox observation", () => {
    const { registry } = setup({ providerResolved: false });

    const station = persist(registry, observedEvidence());

    expect(station.controlReadiness).toBe("provider-unavailable");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "observed" })]);
    expect(station.health).toBe("unknown");
  });

  it.each([
    ["instrumentInstantiated", true],
    ["connectivityChecked", true],
    ["networkAccessAllowed", true],
    ["deviceAccessAllowed", true],
    ["subprocessAllowed", true],
  ] as const)("rejects observed evidence that forges %s", (field, value) => {
    const { registry, station } = setup();
    const forged = { ...observedEvidence(), [field]: value } as DesktopStationDriverProbeEvidence;

    expect(() => persist(registry, forged)).toThrow(/probe evidence|incomplete|forbidden|invalid/i);
    expect(registry.get(station.stationId)).toMatchObject({
      controlReadiness: "driver-unverified",
      drivers: [expect.objectContaining({ probeStatus: "not-run" })],
    });
  });

  it("rejects cross-revision, cross-runtime, cross-manifest, and cross-driver evidence without partial persistence", () => {
    const { registry, station } = setup();
    const invalidEvidence = [
      observedEvidence({ stationRevisionId: sha256("other-revision") }),
      observedEvidence({ manifestSha256: sha256("other-manifest") }),
      observedEvidence({ runtimeFingerprintHash: sha256("other-runtime") }),
      observedEvidence({ drivers: [{
        ...observedEvidence().drivers[0]!,
        sourceSha256: sha256("substituted-source"),
      }] }),
      observedEvidence({ drivers: [observedEvidence().drivers[0]!, observedEvidence().drivers[0]!] }),
    ];

    for (const evidence of invalidEvidence) {
      expect(() => persist(registry, evidence)).toThrow(/authority|exact|binding|cover|match|invalid/i);
    }
    expect(registry.get(station.stationId)).toMatchObject({
      controlReadiness: "driver-unverified",
      drivers: [expect.objectContaining({ probeStatus: "not-run" })],
    });
  });

  it("persists stable failed evidence, keeps control blocked, and never fabricates a clean observation", () => {
    const { registry } = setup();
    const failure = observedEvidence({
      sandbox: undefined,
      status: "failed",
      failureCode: "sandbox-self-test-failed",
      drivers: [{
        ...observedEvidence().drivers[0]!,
        status: "failed",
        failureCode: "sandbox-self-test-failed",
        userDriverCodeExecuted: false,
      }],
      userDriverCodeExecuted: false,
    });

    const station = persist(registry, failure);

    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "failed" })]);
    expect(station.driverProbe).toMatchObject({
      status: "failed",
      failureCode: "sandbox-self-test-failed",
      userDriverCodeExecuted: false,
    });
  });

  it("invalidates persisted observed evidence after immutable driver bytes drift on disk", () => {
    const { registry } = setup();
    const ready = persist(registry, observedEvidence());
    writeFileSync(ready.driverSources![0]!.path, "class SubstitutedDriver:\n    pass\n", "utf8");

    const reloaded = reopenRegistry(registry.registryPath).get(ready.stationId);

    expect(reloaded.controlReadiness).toBe("driver-unverified");
    expect(reloaded.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(reloaded.driverProbe).toMatchObject({ status: "failed", failureCode: "revision-mismatch" });
    expect(readFileSync(ready.driverSources![0]!.path, "utf8")).toContain("SubstitutedDriver");
  });

  it("invalidates an observation when the current selected runtime no longer matches after probe completion", () => {
    const { registry } = setup();
    const observed = persist(registry, observedEvidence());

    const reloaded = reopenRegistry(registry.registryPath, () => false).get(observed.stationId);

    expect(reloaded.controlReadiness).toBe("driver-unverified");
    expect(reloaded.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(reloaded.driverProbe).toMatchObject({ status: "failed", failureCode: "runtime-mismatch" });
    expect(reloaded.driverProbeReceipt).toBeUndefined();
  });

  it("revalidates every Station after a runtime change even when another record is unreadable", () => {
    let runtimeMatches = true;
    const { registry } = setup({ runtimeVerifier: () => runtimeMatches });
    const observed = persist(registry, observedEvidence());
    runtimeMatches = false;
    const unreadableStationId = `qdst_${sha256("unreadable-station")}`;
    const unreadablePath = join(registry.registryPath, unreadableStationId);
    mkdirSync(unreadablePath, { mode: 0o700 });
    writeFileSync(join(unreadablePath, "station.json"), "{}\n", { encoding: "utf8", mode: 0o600 });

    const unreadable = registry.revalidateDriverProbeEvidence();

    expect(unreadable).toEqual([unreadableStationId]);
    expect(registry.get(observed.stationId)).toMatchObject({
      controlReadiness: "driver-unverified",
      driverProbe: { status: "failed", failureCode: "runtime-mismatch" },
      drivers: [expect.objectContaining({ probeStatus: "stale" })],
    });
  });

  it("fails closed when a legacy v1 passed record is encountered after the v2 honesty upgrade", () => {
    const { registry } = setup();
    const observed = persist(registry, observedEvidence());
    const recordPath = join(registry.registryPath, observed.stationId, "station.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, any>;
    record.controlReadiness = "ready";
    record.driverProbe.schemaVersion = "qdevbot.station-driver-probe/1";
    record.driverProbe.status = "passed";
    delete record.driverProbe.stationAuthoritySha256;
    delete record.driverProbe.trustedImportCompletion;
    for (const result of record.driverProbe.drivers) {
      result.status = "passed";
      delete result.staticInspection;
      delete result.sandboxObservation;
      delete result.trustedImportCompletion;
    }
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");

    const reloaded = reopenRegistry(registry.registryPath).get(observed.stationId);

    expect(reloaded.controlReadiness).toBe("driver-unverified");
    expect(reloaded.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(reloaded.driverProbe).toBeUndefined();
    expect(reloaded.driverProbeReceipt).toBeUndefined();
  });

  it("rejects a mutable ready claim beside a valid signed v2 observation", () => {
    const { registry } = setup();
    const observed = persist(registry, observedEvidence());
    const recordPath = join(registry.registryPath, observed.stationId, "station.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, any>;
    record.controlReadiness = "ready";
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");

    const reloaded = reopenRegistry(registry.registryPath).get(observed.stationId);

    expect(reloaded.controlReadiness).toBe("driver-unverified");
    expect(reloaded.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(reloaded.driverProbe).toMatchObject({ status: "failed", failureCode: "revision-mismatch" });
    expect(reloaded.driverProbeReceipt).toBeUndefined();
  });

  it("invalidates a signed observation when mutable record metadata is changed to match substituted driver bytes", () => {
    const { registry } = setup();
    const ready = persist(registry, observedEvidence());
    const replacement = "class SubstitutedDriver:\n    pass\n";
    const replacementHash = sha256(replacement);
    const recordPath = join(registry.registryPath, ready.stationId, "station.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, any>;
    writeFileSync(ready.driverSources![0]!.path, replacement, "utf8");
    record.drivers[0].sourceSha256 = replacementHash;
    record.driverSources[0].sha256 = replacementHash;
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");

    const reloaded = reopenRegistry(registry.registryPath).get(ready.stationId);

    expect(reloaded.controlReadiness).toBe("driver-unverified");
    expect(reloaded.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(reloaded.driverProbe).toMatchObject({ status: "failed", failureCode: "revision-mismatch" });
    expect(reloaded.driverProbeReceipt).toBeUndefined();
  });

  it.each([
    ["driver revision", (record: Record<string, any>) => { record.drivers[0].driverRevisionId = sha256("substituted-revision"); }],
    ["capability revision", (record: Record<string, any>) => { record.drivers[0].capabilityRevisionId = sha256("substituted-capability"); }],
    ["dependency set", (record: Record<string, any>) => { record.drivers[0].dependencies = ["qcodes==0.55.0"]; }],
    ["promotion authority", (record: Record<string, any>) => { record.promotion.qcodesValidatedHash = sha256("substituted-validation"); }],
  ] as const)("invalidates a signed observation after %s metadata changes", (_label, mutate) => {
    const { registry } = setup();
    const ready = persist(registry, observedEvidence());
    const recordPath = join(registry.registryPath, ready.stationId, "station.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, any>;
    mutate(record);
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");

    const reloaded = reopenRegistry(registry.registryPath).get(ready.stationId);

    expect(reloaded.controlReadiness).toBe("driver-unverified");
    expect(reloaded.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(reloaded.driverProbeReceipt).toBeUndefined();
  });

  it("persists stale invalidation so restoring old bytes cannot resurrect an old observation", () => {
    const { registry } = setup();
    const ready = persist(registry, observedEvidence());
    const sourcePath = ready.driverSources![0]!.path;
    const original = readFileSync(sourcePath, "utf8");
    writeFileSync(sourcePath, "class SubstitutedDriver:\n    pass\n", "utf8");

    expect(reopenRegistry(registry.registryPath).get(ready.stationId)).toMatchObject({
      controlReadiness: "driver-unverified",
      driverProbe: { status: "failed", failureCode: "revision-mismatch" },
    });
    writeFileSync(sourcePath, original, "utf8");

    const afterRestore = reopenRegistry(registry.registryPath).get(ready.stationId);
    expect(afterRestore.controlReadiness).toBe("driver-unverified");
    expect(afterRestore.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(afterRestore.driverProbe).toMatchObject({ status: "failed", failureCode: "revision-mismatch" });
    expect(afterRestore.driverProbeReceipt).toBeUndefined();
  });

  it("revalidates promoted artifacts at the probe evidence publication boundary", () => {
    let sourcePath = "";
    const { registry, station } = setup({
      faultInjector(stage) {
        if (stage === "before-driver-probe-evidence-publish") {
          writeFileSync(sourcePath, "class ReplacedAtCommit:\n    pass\n", "utf8");
        }
      },
    });
    sourcePath = station.driverSources![0]!.path;

    expect(() => persist(registry, observedEvidence())).toThrow(/artifacts changed/i);
    const reloaded = reopenRegistry(registry.registryPath).get(station.stationId);
    expect(reloaded.controlReadiness).toBe("driver-unverified");
    expect(reloaded.driverProbe).toBeUndefined();
  });

  it.each(["symlink", "hardlink"] as const)("invalidates an observed probe after a %s substitutes the promoted driver", (kind) => {
    const { registry, root } = setup();
    const ready = persist(registry, observedEvidence());
    const replacement = join(root, "outside-driver.py");
    const driverPath = ready.driverSources![0]!.path;
    writeFileSync(replacement, driverSource, "utf8");
    unlinkSync(driverPath);
    if (kind === "symlink") {
      if (!symlinksAllowed(dirname(driverPath))) {
        expectSymlinkPlantingRefused(replacement, driverPath);
        return;
      }
      symlinkSync(replacement, driverPath);
    } else {
      linkSync(replacement, driverPath);
    }

    const reloaded = reopenRegistry(registry.registryPath).get(ready.stationId);

    expect(reloaded.controlReadiness).toBe("driver-unverified");
    expect(reloaded.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(reloaded.driverProbe).toMatchObject({ status: "failed", failureCode: "revision-mismatch" });
  });

  it("invalidates persisted observation evidence whose lineage is edited independently of the Station record", () => {
    const { registry } = setup();
    const ready = persist(registry, observedEvidence());
    const recordPath = join(registry.registryPath, ready.stationId, "station.json");
    const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, any>;
    record.driverProbe.runtimeFingerprintHash = sha256("tampered-evidence-runtime");
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");

    const reloaded = reopenRegistry(registry.registryPath).get(ready.stationId);

    expect(reloaded.controlReadiness).toBe("driver-unverified");
    expect(reloaded.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(reloaded.driverProbe).toMatchObject({ status: "failed", failureCode: "revision-mismatch" });
  });

  it("marks prior observed evidence stale when a later exact-authority check detects runtime drift", () => {
    const { registry } = setup();
    const ready = persist(registry, observedEvidence());
    const stale = observedEvidence({
      status: "failed",
      failureCode: "runtime-mismatch",
      drivers: [{
        ...observedEvidence().drivers[0]!,
        status: "failed",
        failureCode: "driver-integrity-failed",
        userDriverCodeExecuted: false,
      }],
      userDriverCodeExecuted: false,
    });

    const station = persist(registry, stale);

    expect(ready.controlReadiness).toBe("driver-unverified");
    expect(station.controlReadiness).toBe("driver-unverified");
    expect(station.drivers).toEqual([expect.objectContaining({ probeStatus: "stale" })]);
    expect(station.driverProbe).toMatchObject({ status: "failed", failureCode: "runtime-mismatch" });
  });
});
