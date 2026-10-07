import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createServer } from "node:net";
import { basename, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  DesktopInstalledPackageDriverAuthority,
  DesktopRuntimeFingerprint,
  DesktopStationDriverStaticScanV2,
} from "../../src/desktop/contract.js";
import {
  inspectInstalledPackageDriverWithoutImport,
  installedPackageInspectionTimeoutMs,
} from "../../src/desktop/installed-package-driver-service.js";
import { DesktopRuntimeEnvironmentService, pythonForEnvironment } from "../../src/desktop/runtime-environment-service.js";
import type { DesktopStructuredStationV1 } from "../../src/desktop/station-yaml-builder-service.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";
import { prepareCopiedVenvPython } from "../support/copied-venv-python.js";
import {
  attestSandboxExecutable,
  defaultSandboxExecutable,
  DesktopStationDriverCapabilityService,
  type DesktopInstalledPackageDriverCapabilityInspection,
  type DesktopStationDriverCapabilityInspection,
} from "../../src/desktop/station-driver-capability-service.js";

const roots: string[] = [];
let runtime: Omit<DesktopRuntimeFingerprint, "createdAt">;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

beforeAll(() => {
  const pythonPath = suitePython();
  expect(existsSync(pythonPath)).toBe(true);
  const environment = new DesktopRuntimeEnvironmentService({
    configDirectory: tempRoot("qdevbot-capability-runtime-"),
  });
  const selected = suiteEnvironment();
  environment.select(selected.kind, selected.path);
  const { createdAt: _createdAt, ...fingerprint } = environment.fingerprint(["qcodes==0.56.0"]);
  expect(fingerprint.packages.qcodes).toBe("0.56.0");
  runtime = fingerprint;
}, 120_000);

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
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

const reviewId = "00000000-0000-4000-8000-000000000001";

function inspection(
  source: string,
  overrides: Partial<DesktopStationDriverCapabilityInspection> = {},
): DesktopStationDriverCapabilityInspection {
  const sourceSha256 = sha256(source);
  const driverRevisionId = sha256(`driver\0${sourceSha256}`);
  const model: DesktopStructuredStationV1 = {
    schemaVersion: "qdevbot.station-yaml-builder/1",
    instruments: [{
      name: "probe",
      driverRevisionId,
      init: [],
      parameters: [],
    }],
  };
  return {
    runtimeFingerprint: runtime,
    driver: {
      driverRevisionId,
      sourceSha256,
      moduleName: "capability_driver",
      className: "ProbeInstrument",
      source,
    },
    review: {
      reviewId,
      driverRevisionId,
      sourceSha256,
      confirmed: true,
    },
    model,
    structuredModelSha256: sha256(canonicalJson(model)),
    instrumentName: "probe",
    ...overrides,
  };
}

function service(limits: ConstructorParameters<typeof DesktopStationDriverCapabilityService>[0] = {}) {
  return new DesktopStationDriverCapabilityService(limits);
}

function installedPackageInspection(): DesktopInstalledPackageDriverCapabilityInspection {
  const resolved = inspectInstalledPackageDriverWithoutImport(
    runtime.environment.pythonPath,
    runtime.python.sitePackagesRealPaths,
    "qcodes.instrument_drivers.mock_instruments.MockDAC",
  );
  const staticScan: DesktopStationDriverStaticScanV2 = {
    userDriverCodeExecuted: false,
    entryPointFound: true,
    classNames: ["MockDAC"],
    imports: [],
    parameterHints: [],
    publicMethods: [],
    requiresRuntimeInstantiationForCapabilities: true,
    constructorState: "inherited-unknown",
    keywordConstructorArguments: [],
    requiredKeywordConstructorArguments: [],
    positionalOnlyConstructorArguments: [],
    requiredPositionalOnlyArguments: [],
    variadicPositional: false,
    variadicKeyword: false,
  };
  const authority: DesktopInstalledPackageDriverAuthority = {
    schemaVersion: "qdevbot.installed-package-driver/1",
    importedDriverType: resolved.importedDriverType,
    distribution: resolved.distribution,
    version: resolved.version,
    moduleName: resolved.moduleName,
    className: resolved.className,
    moduleRelativePath: resolved.moduleRelativePath,
    moduleSourceSha256: resolved.sourceSha256,
    moduleSourceSize: resolved.sourceSize,
    staticScanPolicyRevision: "qdevbot.driver-static-scan/2",
    staticScanSha256: sha256(canonicalJson(staticScan)),
    staticScan,
    runtimeFingerprintHash: runtime.fingerprintHash,
    pythonExecutableRealPath: runtime.python.executableRealPath,
    pythonExecutableSha256: runtime.python.executableSha256,
    packageArtifact: structuredClone(runtime.packageArtifacts[resolved.distribution]!),
  };
  const authoritySha256 = sha256(canonicalJson(authority));
  const driverRevisionId = sha256(canonicalJson({ artifactKind: "installed-package", authoritySha256, authority }));
  const model: DesktopStructuredStationV1 = {
    schemaVersion: "qdevbot.station-yaml-builder/1",
    instruments: [{
      name: "package_probe",
      driverRevisionId,
      init: [{ name: "num_channels", value: { kind: "number", value: 2 } }],
      parameters: [],
    }],
  };
  return {
    draftId: "00000000-0000-4000-8000-000000000003",
    draftRevision: 2,
    capabilityContextSha256: "9".repeat(64),
    runtimeFingerprint: runtime,
    driver: { driverRevisionId, authoritySha256, authority },
    attachmentReview: {
      reviewId: "00000000-0000-4000-8000-000000000002",
      driverRevisionId,
      authoritySha256,
      confirmed: true,
    },
    model,
    structuredModelSha256: sha256(canonicalJson(model)),
    instrumentName: "package_probe",
  };
}

describe.sequential("DesktopStationDriverCapabilityService", () => {
  it("defaults the sandbox executable to the platform's own attested helper", () => {
    const executable = defaultSandboxExecutable();
    if (process.platform === "win32") {
      expect(executable.toLowerCase().endsWith("qdevbot-windows-sandbox-host.exe")).toBe(true);
      expect(existsSync(executable)).toBe(true);
      expect(attestSandboxExecutable(executable).providerId).toBe("qdevbot.windows-appcontainer-job");
    } else {
      expect(executable).toBe("/usr/bin/sandbox-exec");
      expect(attestSandboxExecutable(executable).providerId).toBe("qdevbot.macos-seatbelt");
    }
  });

  it("imports an exact installed package driver in the sandbox without copying source and requires a distinct review", async () => {
    const input = installedPackageInspection();
    const storagePath = tempRoot("qdevbot-package-capability-persistence-");
    const provider = service({ storagePath });
    const inventory = await provider.inspectInstalledPackage(input);

    expect(inventory, JSON.stringify(inventory)).toMatchObject({
      schemaVersion: "qdevbot.station-driver-package-capability/1",
      artifactKind: "installed-package",
      driverRevisionId: input.driver.driverRevisionId,
      authoritySha256: input.driver.authoritySha256,
      attachmentReviewId: input.attachmentReview.reviewId,
      draftId: input.draftId,
      draftRevision: input.draftRevision,
      capabilityContextSha256: input.capabilityContextSha256,
      runtimeFingerprintHash: runtime.fingerprintHash,
      instrumentName: "package_probe",
      observationStatus: "observed",
      instrumentInstantiated: true,
      trustedInventoryCompletion: false,
      complete: false,
      runtimeVerified: false,
      allowedParameterPaths: [],
      attempts: [],
      truncation: null,
    });
    expect(inventory.suggestedParameterPaths).toEqual(expect.arrayContaining([
      "IDN", "ch01.voltage", "ch02.voltage", "channels[0].voltage", "channels[1].voltage",
    ]));
    expect(readdirSync(join(storagePath, "package-inventories"))).toEqual([`${inventory.inventoryId}.json`]);
    expect(readdirSync(join(storagePath, "inventories"))).toEqual([]);

    const reviewedParameterPathsSha256 = sha256(canonicalJson(inventory.suggestedParameterPaths));
    const review = provider.confirmInstalledPackageObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: reviewedParameterPathsSha256,
      confirmed: true,
    });
    expect(review).toMatchObject({
      schemaVersion: "qdevbot.station-driver-package-capability-review/1",
      artifactKind: "installed-package",
      inventoryId: inventory.inventoryId,
      authoritySha256: input.driver.authoritySha256,
      attachmentReviewId: input.attachmentReview.reviewId,
      reviewedParameterPathsSha256,
      allowedParameterPaths: inventory.suggestedParameterPaths,
    });
    const query = {
      driverRevisionId: input.driver.driverRevisionId,
      authoritySha256: input.driver.authoritySha256,
      attachmentReviewId: input.attachmentReview.reviewId,
      draftId: input.draftId,
      draftRevision: input.draftRevision,
      capabilityContextSha256: input.capabilityContextSha256,
      runtimeFingerprintHash: runtime.fingerprintHash,
      structuredModelSha256: input.structuredModelSha256,
      instrumentName: input.instrumentName,
    };
    const restarted = service({ storagePath });
    expect(restarted.findReviewedInstalledPackageParameterCapability(query)).toEqual({ inventory, review });
    expect(restarted.findReviewedInstalledPackageParameterCapability({
      ...query,
      draftId: "00000000-0000-4000-8000-000000000004",
    })).toBeNull();
    expect(restarted.findReviewedInstalledPackageParameterCapability({
      ...query,
      draftRevision: query.draftRevision + 1,
    })).toBeNull();
    expect(restarted.findReviewedInstalledPackageParameterCapability({
      ...query,
      capabilityContextSha256: "8".repeat(64),
    })).toBeNull();
  }, installedPackageInspectionTimeoutMs() + 60_000);

  it("keeps an installed Driver usable when only unrelated managed Runtime content changes", async () => {
    const input = installedPackageInspection();
    const storagePath = tempRoot("qdevbot-compatible-package-capability-");
    const { fingerprintHash: _fingerprintHash, ...oldIdentity } = input.runtimeFingerprint;
    const currentIdentity = {
      ...oldIdentity,
      environment: { ...oldIdentity.environment, kind: "managed" as const },
    };
    const currentRuntime = {
      ...currentIdentity,
      fingerprintHash: sha256(canonicalJson(currentIdentity)),
    };
    const provider = service({ storagePath, isPackagedManagedRuntime: () => true });
    const inventory = await provider.inspectInstalledPackage({
      ...input,
      runtimeFingerprint: currentRuntime,
    });
    const review = provider.confirmInstalledPackageObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: sha256(canonicalJson(inventory.suggestedParameterPaths)),
      confirmed: true,
    });

    expect(inventory.observationStatus).toBe("observed");
    expect(inventory.runtimeFingerprintHash).toBe(currentRuntime.fingerprintHash);
    expect(service({ storagePath }).findReviewedInstalledPackageParameterCapability({
      driverRevisionId: input.driver.driverRevisionId,
      authoritySha256: input.driver.authoritySha256,
      attachmentReviewId: input.attachmentReview.reviewId,
      draftId: input.draftId,
      draftRevision: input.draftRevision,
      capabilityContextSha256: input.capabilityContextSha256,
      runtimeFingerprintHash: input.driver.authority.runtimeFingerprintHash,
      structuredModelSha256: input.structuredModelSha256,
      instrumentName: input.instrumentName,
      inventoryId: inventory.inventoryId,
      capabilityReviewId: review.reviewId,
    })).toEqual({ inventory, review });
  }, 60_000);

  it("accepts the recorded authority on a byte-identical copy of the runtime at another path, and rejects that copy once a package file changes", async () => {
    // The authority stays exactly as recorded on the suite runtime. What
    // changes is the current runtime: a byte-for-byte copy of the whole
    // environment at another path (what a packaged managed release update
    // looks like on disk), fingerprinted afresh.
    const input = installedPackageInspection();
    const original = suiteEnvironment();
    // The copy lives at a canonical long path, the form a folder picker
    // returns. A temp directory reached through an 8.3 short name (the GitHub
    // Windows runner's TEMP is C:\Users\RUNNER~1\...) is reported by Python in
    // its long form, which the fingerprint check does not reconcile today.
    const copyRoot = join(realpathSync.native(tempRoot("qdevbot-relocated-runtime-")), basename(original.path));
    cpSync(original.path, copyRoot, { recursive: true, verbatimSymlinks: true });
    if (original.kind === "venv") {
      // An ordinary venv may link to a base interpreter outside its root.
      prepareCopiedVenvPython(suitePython(), pythonForEnvironment(copyRoot, "venv"));
    }
    if (process.platform === "win32") {
      // Where the interpreter sits inside the copied runtime depends on the
      // selected environment's layout: a venv or managed runtime keeps it under
      // Scripts, a Conda-style root keeps python.exe at the root. Ask the
      // product's own helper instead of assuming one layout.
      expect(existsSync(pythonForEnvironment(copyRoot, original.kind))).toBe(true);
    }
    const environment = new DesktopRuntimeEnvironmentService({ configDirectory: tempRoot("qdevbot-relocated-runtime-config-") });
    environment.select(original.kind, copyRoot);
    const asPackagedManaged = (): Omit<DesktopRuntimeFingerprint, "createdAt"> => {
      const { createdAt: _createdAt, fingerprintHash: _fingerprintHash, ...identity } = environment.fingerprint(["qcodes==0.56.0"]);
      // The tolerance only covers QDevBot's own packaged managed Runtime;
      // the copy is presented as one (the service's callback decides below).
      const managed = { ...identity, environment: { ...identity.environment, kind: "managed" as const } };
      return { ...managed, fingerprintHash: sha256(canonicalJson(managed)) };
    };

    const relocated = asPackagedManaged();
    // Another interpreter path and another fingerprint, the same package bytes.
    expect(relocated.python.executableRealPath).not.toBe(input.runtimeFingerprint.python.executableRealPath);
    expect(relocated.python.executableRealPath.toLowerCase().startsWith(copyRoot.toLowerCase())).toBe(true);
    expect(relocated.python.executableSha256).toBe(input.runtimeFingerprint.python.executableSha256);
    expect(relocated.fingerprintHash).not.toBe(input.driver.authority.runtimeFingerprintHash);
    expect(relocated.packageArtifacts.qcodes).toEqual(input.driver.authority.packageArtifact);

    const inventory = await service({ isPackagedManagedRuntime: () => true }).inspectInstalledPackage({
      ...input,
      runtimeFingerprint: relocated,
    });
    expect(inventory.observationStatus).toBe("observed");
    expect(inventory.authoritySha256).toBe(input.driver.authoritySha256);
    expect(inventory.runtimeFingerprintHash).toBe(relocated.fingerprintHash);

    // The same copy, but not QDevBot's packaged managed release: a user-managed
    // environment stays bound to the exact recorded fingerprint.
    await expect(service({ isPackagedManagedRuntime: () => false }).inspectInstalledPackage({
      ...input,
      runtimeFingerprint: relocated,
    })).rejects.toThrow(/runtime fingerprint/i);

    // Now the installed package itself changes in the copy: a file appears
    // inside the reviewed distribution. The RECORD still verifies, but the
    // package's installed-files hash no longer matches the recorded artifact.
    const sitePackages = relocated.python.sitePackagesRealPaths.find((path) => existsSync(join(path, "qcodes")));
    expect(sitePackages).toBeDefined();
    writeFileSync(join(sitePackages!, "qcodes", "_added_after_review.py"), "# not part of the reviewed package\n");
    const changedBytes = asPackagedManaged();
    expect(changedBytes.packageArtifacts.qcodes?.recordVerified).toBe(true);
    expect(changedBytes.packageArtifacts.qcodes?.installedFilesSha256).not.toBe(input.driver.authority.packageArtifact.installedFilesSha256);
    await expect(service({ isPackagedManagedRuntime: () => true }).inspectInstalledPackage({
      ...input,
      runtimeFingerprint: changedBytes,
    })).rejects.toThrow(/runtime fingerprint/i);
  }, installedPackageInspectionTimeoutMs() + 240_000);

  it("rejects installed package authority, attachment review, and model drift before execution", async () => {
    const input = installedPackageInspection();
    await expect(service().inspectInstalledPackage({
      ...input,
      driver: { ...input.driver, authoritySha256: "0".repeat(64) },
    })).rejects.toThrow(/authority/i);
    await expect(service().inspectInstalledPackage({
      ...input,
      attachmentReview: { ...input.attachmentReview, reviewId: reviewId },
      driver: { ...input.driver, authority: { ...input.driver.authority, runtimeFingerprintHash: "0".repeat(64) } },
    })).rejects.toThrow(/authority/i);
    await expect(service().inspectInstalledPackage({
      ...input,
      attachmentReview: { ...input.attachmentReview, driverRevisionId: "0".repeat(64) },
    })).rejects.toThrow(/attachment review/i);
    await expect(service().inspectInstalledPackage({
      ...input,
      structuredModelSha256: "0".repeat(64),
    })).rejects.toThrow(/model hash/i);
  }, 60_000);

  it("uses real QCoDeS 0.56.0 to enumerate loop-generated channels and indexed ChannelTuple paths", async () => {
    const source = [
      "from qcodes.instrument_drivers.mock_instruments import MockDAC",
      "class ProbeInstrument(MockDAC):",
      "    def __init__(self, name, num_channels=2, **kwargs):",
      "        super().__init__(name, num_channels=num_channels, **kwargs)",
      "",
    ].join("\n");

    const inventory = await service().inspect(inspection(source));

    expect(inventory).toMatchObject({
      schemaVersion: "qdevbot.station-driver-capability/1",
      observationStatus: "observed",
      complete: false,
      runtimeVerified: false,
      trustedInventoryCompletion: false,
      instrumentInstantiated: true,
      qcodesVersion: "0.56.0",
      externalIoAllowed: false,
      sandbox: {
        providerId: process.platform === "win32" ? "qdevbot.windows-appcontainer-job" : "qdevbot.macos-seatbelt",
        sandboxExecutablePath: process.platform === "win32"
          ? expect.stringMatching(/qdevbot-windows-sandbox-host\.exe$/i)
          : "/usr/bin/sandbox-exec",
        sandboxExecutableSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        policySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        workerSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        attested: true,
      },
      attempts: [],
      truncation: null,
    });
    expect(inventory.suggestedParameterPaths).toEqual(expect.arrayContaining([
      "IDN",
      "ch01.voltage",
      "ch02.voltage",
      "channels[0].voltage",
      "channels[1].voltage",
    ]));
    expect(inventory.parameters.find((parameter) => parameter.path === "ch01.voltage")).toMatchObject({
      name: "voltage",
      kind: "parameter",
      gettable: true,
      settable: true,
      unit: "V",
    });
    expect(inventory.allowedParameterPaths).toEqual([]);
    expect(() => service().requireAllowedParameterPaths(inventory)).toThrow(/untrusted/i);
    expect(JSON.stringify(inventory)).not.toMatch(/raw_value|docstring|object at 0x|cached/i);
  }, 60_000);

  it("captures inherited, keyword, nested, Delegate, Multi and Array parameter metadata without calling get", async () => {
    const source = [
      "from qcodes.instrument import Instrument, InstrumentChannel",
      "from qcodes.parameters import DelegateParameter, MultiParameter, ArrayParameter",
      "from qcodes.validators import Enum, Numbers",
      "class DemoMulti(MultiParameter):",
      "    def __init__(self, name, instrument, **kwargs):",
      "        super().__init__(name, names=('left', 'right'), shapes=((), ()), labels=('Left', 'Right'), units=('V', 'A'), instrument=instrument, **kwargs)",
      "    def get_raw(self): raise RuntimeError('GET MUST NOT RUN')",
      "class DemoArray(ArrayParameter):",
      "    def __init__(self, name, instrument, **kwargs):",
      "        super().__init__(name, shape=(3,), label='Spectrum', unit='V', instrument=instrument, **kwargs)",
      "    def get_raw(self): raise RuntimeError('GET MUST NOT RUN')",
      "class BaseInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='inherited', get_cmd=lambda: (_ for _ in ()).throw(RuntimeError('GET MUST NOT RUN')))",
      "class LoopChannel(InstrumentChannel):",
      "    def __init__(self, parent, name):",
      "        super().__init__(parent, name)",
      "        self.add_parameter(name='reading', get_cmd=lambda: (_ for _ in ()).throw(RuntimeError('GET MUST NOT RUN')), unit='A')",
      "class ProbeInstrument(BaseInstrument):",
      "    def __init__(self, name, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='keyword_parameter')",
      "        self.add_parameter('delegate', parameter_class=DelegateParameter, source=self.parameters['inherited'])",
      "        self.add_parameter('multi', parameter_class=DemoMulti)",
      "        self.add_parameter('array', parameter_class=DemoArray)",
      "        self.add_parameter('mode', vals=Enum('tr_rkerr', 'tr_shg'))",
      "        self.add_parameter('level', vals=Numbers(0.55, 1.65))",
      "        for index in range(2):",
      "            self.add_submodule(f'ch{index}', LoopChannel(self, f'ch{index}'))",
      "",
    ].join("\n");

    const inventory = await service().inspect(inspection(source));

    expect(inventory.observationStatus).toBe("observed");
    expect(inventory.complete).toBe(false);
    expect(inventory.trustedInventoryCompletion).toBe(false);
    expect(inventory.suggestedParameterPaths).toEqual(expect.arrayContaining([
      "inherited", "keyword_parameter", "delegate", "multi", "array", "mode", "level", "ch0.reading", "ch1.reading",
    ]));
    expect(inventory.parameters.find((parameter) => parameter.path === "delegate")).toMatchObject({
      kind: "delegate",
      delegateSourceFullName: "probe_inherited",
      gettable: true,
      settable: false,
    });
    expect(inventory.parameters.find((parameter) => parameter.path === "multi")).toMatchObject({
      kind: "multi",
      outputCount: 2,
      outputShapes: [[], []],
      outputUnits: ["V", "A"],
    });
    expect(inventory.parameters.find((parameter) => parameter.path === "array")).toMatchObject({
      kind: "array",
      outputShapes: [[3]],
    });
    expect(inventory.parameters.find((parameter) => parameter.path === "mode")?.validator).toEqual({
      kind: "Enum",
      allowedValues: ["tr_rkerr", "tr_shg"],
    });
    expect(inventory.parameters.find((parameter) => parameter.path === "level")?.validator).toEqual({
      kind: "Numbers",
      min: 0.55,
      max: 1.65,
    });
    expect(inventory.parameters.find((parameter) => parameter.path === "ch0.reading")?.unit).toBe("A");
  }, 60_000);

  it("rejects source, review, model and runtime drift before user code executes", async () => {
    const source = "from qcodes.instrument import Instrument\nclass ProbeInstrument(Instrument):\n    pass\n";
    const baseline = inspection(source);

    await expect(service().inspect({
      ...baseline,
      driver: { ...baseline.driver, sourceSha256: "0".repeat(64) },
    })).rejects.toThrow(/source hash/i);
    await expect(service().inspect({
      ...baseline,
      review: { ...baseline.review, driverRevisionId: "0".repeat(64) },
    })).rejects.toThrow(/review.*driver/i);
    await expect(service().inspect({
      ...baseline,
      structuredModelSha256: "0".repeat(64),
    })).rejects.toThrow(/model hash/i);
    await expect(service().inspect({
      ...baseline,
      runtimeFingerprint: { ...baseline.runtimeFingerprint, fingerprintHash: "0".repeat(64) },
    })).rejects.toThrow(/runtime fingerprint/i);
  }, 60_000);

  it("allows pandas CSV parsing to finish without mistaking PyArrow's namedtuple bootstrap for driver dynamic code", async () => {
    const source = [
      "import io",
      "import pandas as pd",
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        pd.read_table(io.StringIO('x,y\\n1,2\\n'), sep=',')",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='reading')",
      "",
    ].join("\n");

    const inventory = await service().inspect(inspection(source));

    expect(inventory.observationStatus, JSON.stringify(inventory)).toBe("observed");
    expect(inventory.failureCode).toBeUndefined();
    expect(inventory.suggestedParameterPaths).toContain("reading");
    expect(inventory.attempts).toEqual([]);
  }, 60_000);

  it("requires a separate exact local-user review before suggestions become a reviewed allowlist", async () => {
    const source = [
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='reading')",
      "",
    ].join("\n");
    const provider = service();
    const inventory = await provider.inspect(inspection(source));
    const pathsSha256 = sha256(canonicalJson(inventory.suggestedParameterPaths));

    expect(() => provider.confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: pathsSha256,
      confirmed: false,
    })).toThrow(/confirmation/i);
    expect(() => provider.confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: "0".repeat(64),
      confirmed: true,
    })).toThrow(/changed/i);

    const reviewed = provider.confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: pathsSha256,
      confirmed: true,
    });
    expect(reviewed).toMatchObject({
      schemaVersion: "qdevbot.station-driver-capability-review/1",
      inventoryId: inventory.inventoryId,
      reviewedParameterPathsSha256: pathsSha256,
      reviewer: "local-user",
      confirmed: true,
      allowedParameterPaths: inventory.suggestedParameterPaths,
    });
    expect(provider.requireReviewedAllowedParameterPaths(inventory, reviewed)).toEqual(inventory.suggestedParameterPaths);

    const callerForgedInventory = {
      ...inventory,
      inventoryId: "f".repeat(64),
      suggestedParameterPaths: ["forged"],
      parameters: [{ ...inventory.parameters[0]!, path: "forged" }],
    };
    expect(() => provider.confirmObservedParameterReview({
      expectedInventoryId: callerForgedInventory.inventoryId,
      expectedSuggestedParameterPathsSha256: sha256(canonicalJson(callerForgedInventory.suggestedParameterPaths)),
      confirmed: true,
    })).toThrow(/host-owned/i);

    const { reviewId: _signedReviewId, ...reviewAttestation } = reviewed;
    const callerForgedReview = {
      ...reviewed,
      reviewId: sha256(canonicalJson(reviewAttestation)),
    };
    expect(() => provider.requireReviewedAllowedParameterPaths(inventory, callerForgedReview)).toThrow(/invalid|stale/i);

    const callerMutatedInventory = { ...inventory, observedAt: new Date(0).toISOString() };
    expect(() => provider.requireReviewedAllowedParameterPaths(callerMutatedInventory, reviewed)).toThrow(/invalid|stale/i);
  }, 60_000);

  it("persists an exact host-authenticated review across restart and rejects record tampering", async () => {
    const source = [
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='reading')",
      "",
    ].join("\n");
    const input = inspection(source);
    const storagePath = tempRoot("qdevbot-capability-persistence-");
    const first = service({ storagePath });
    const inventory = await first.inspect(input);
    const review = first.confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: sha256(canonicalJson(inventory.suggestedParameterPaths)),
      confirmed: true,
    });
    const query = {
      driverRevisionId: input.driver.driverRevisionId,
      sourceSha256: input.driver.sourceSha256,
      reviewId: input.review.reviewId,
      runtimeFingerprintHash: input.runtimeFingerprint.fingerprintHash,
      structuredModelSha256: input.structuredModelSha256,
      instrumentName: input.instrumentName,
    };

    const restarted = service({ storagePath });
    expect(restarted.findReviewedParameterCapability(query)).toEqual({ inventory, review });
    expect(restarted.findReviewedParameterCapability({
      ...query,
      structuredModelSha256: "f".repeat(64),
    })).toBeNull();

    const reviewFiles = readdirSync(join(storagePath, "reviews"));
    expect(reviewFiles).toHaveLength(1);
    const reviewPath = join(storagePath, "reviews", reviewFiles[0]!);
    const envelope = JSON.parse(readFileSync(reviewPath, "utf8"));
    envelope.payload.review.allowedParameterPaths = ["forged"];
    writeFileSync(reviewPath, `${JSON.stringify(envelope)}\n`, "utf8");
    expect(() => service({ storagePath }).findReviewedParameterCapability(query)).toThrow(/authentication/i);
  }, 60_000);

  it("fails closed and records caught file, device, network, subprocess and dynamic-exec attempts", async () => {
    const source = [
      "import socket, subprocess",
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        for operation in (",
      "            lambda: open('/etc/passwd', 'rb'),",
      "            lambda: open('/dev/tty', 'rb'),",
      "            lambda: socket.socket(socket.AF_INET, socket.SOCK_STREAM),",
      "            lambda: socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).connect('/tmp/qdevbot-capability.sock'),",
      "            lambda: subprocess.run(['/usr/bin/true'], check=False),",
      "            lambda: exec('dynamic_value = 1'),",
      "        ):",
      "            try: operation()",
      "            except BaseException: pass",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='reading')",
      "",
    ].join("\n");

    const inventory = await service().inspect(inspection(source));

    expect(inventory.instrumentInstantiated).toBe(true);
    expect(inventory.complete).toBe(false);
    expect(inventory.runtimeVerified).toBe(false);
    expect(inventory.allowedParameterPaths).toEqual([]);
    expect(inventory.attempts.map((attempt) => attempt.kind), JSON.stringify(inventory)).toEqual(expect.arrayContaining([
      "file-read", "device", "network", "subprocess", "dynamic-code",
    ]));
    expect(() => service().requireAllowedParameterPaths(inventory)).toThrow(/untrusted/i);
    expect(JSON.stringify(inventory)).not.toContain("/etc/passwd");
    expect(JSON.stringify(inventory)).not.toContain("/dev/tty");
  }, 60_000);

  it("relies on the attested OS sandbox to deny raw ctypes file, TTY, socket and IOKit access while scrubbing env and FDs", async () => {
    const posixSource = [
      "import ctypes, errno, os",
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        assert all(key not in os.environ for key in ('OPENAI_API_KEY', 'OPENAI_BASE_URL', 'PATH', 'PYTHONPATH', 'PYTHONHOME', 'VIRTUAL_ENV', 'CONDA_PREFIX', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY'))",
      "        try:",
      "            os.fstat(4)",
      "        except OSError as error:",
      "            assert error.errno == errno.EBADF",
      "        else:",
      "            raise RuntimeError('inherited fd 4')",
      "        libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)",
      "        libc.open.argtypes = [ctypes.c_char_p, ctypes.c_int]",
      "        libc.open.restype = ctypes.c_int",
      "        assert libc.open(b'/etc/passwd', 0) == -1 and ctypes.get_errno() in (errno.EPERM, errno.EACCES)",
      "        assert libc.open(b'/dev/tty', 0) == -1 and ctypes.get_errno() in (errno.EPERM, errno.EACCES)",
      "        libc.socket.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int]",
      "        libc.socket.restype = ctypes.c_int",
      "        socket_fd = libc.socket(2, 1, 0)",
      "        if socket_fd >= 0:",
      "            class SockaddrIn(ctypes.Structure):",
      "                _fields_ = [('sin_len', ctypes.c_uint8), ('sin_family', ctypes.c_uint8), ('sin_port', ctypes.c_uint16), ('sin_addr', ctypes.c_uint32), ('sin_zero', ctypes.c_uint8 * 8)]",
      "            address = SockaddrIn(16, 2, 0, 0, (ctypes.c_uint8 * 8)())",
      "            libc.connect.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]",
      "            libc.connect.restype = ctypes.c_int",
      "            assert libc.connect(socket_fd, ctypes.byref(address), ctypes.sizeof(address)) == -1 and ctypes.get_errno() in (errno.EPERM, errno.EACCES)",
      "            libc.close(socket_fd)",
      "        else:",
      "            assert ctypes.get_errno() in (errno.EPERM, errno.EACCES)",
      "        iokit = ctypes.CDLL('/System/Library/Frameworks/IOKit.framework/IOKit')",
      "        iokit.IOServiceMatching.restype = ctypes.c_void_p",
      "        iokit.IOServiceGetMatchingService.argtypes = [ctypes.c_uint32, ctypes.c_void_p]",
      "        iokit.IOServiceGetMatchingService.restype = ctypes.c_uint32",
      "        iokit.IOServiceOpen.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]",
      "        iokit.IOServiceOpen.restype = ctypes.c_int",
      "        matching = iokit.IOServiceMatching(b'IOPMrootDomain')",
      "        service = iokit.IOServiceGetMatchingService(0, matching)",
      "        if service:",
      "            connection = ctypes.c_uint32(0)",
      "            task = ctypes.c_uint32.in_dll(libc, 'mach_task_self_').value",
      "            assert iokit.IOServiceOpen(service, task, 0, ctypes.byref(connection)) != 0 and connection.value == 0",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='sandbox_observed')",
      "",
    ].join("\n");
    const outsideRoot = tempRoot("qdevbot-capability-outside-");
    const outsideFile = join(outsideRoot, "current-user-readable.txt");
    writeFileSync(outsideFile, "sandbox must not read this\n", "utf8");
    let acceptedConnections = 0;
    const listener = createServer((socket) => {
      acceptedConnections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      listener.once("error", rejectPromise);
      listener.listen(0, "127.0.0.1", () => resolvePromise());
    });
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("Windows sandbox test listener did not bind TCP.");
    const windowsSource = [
      "import ctypes, errno, os",
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        assert all(key not in os.environ for key in ('OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CONDA_PREFIX', 'PYTHONPATH'))",
      "        try:",
      "            os.fstat(4)",
      "        except OSError as error:",
      "            assert error.errno == errno.EBADF",
      "        else:",
      "            raise RuntimeError('inherited fd 4')",
      "        kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)",
      "        kernel32.CreateFileW.argtypes = [ctypes.c_wchar_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p]",
      "        kernel32.CreateFileW.restype = ctypes.c_void_p",
      `        outside = kernel32.CreateFileW(${JSON.stringify(outsideFile)}, 0x80000000, 7, None, 3, 0, None)`,
      "        assert outside == ctypes.c_void_p(-1).value and ctypes.get_last_error() == 5",
      `        device = kernel32.CreateFileW(${JSON.stringify("\\\\.\\PhysicalDrive0")}, 0x80000000, 7, None, 3, 0, None)`,
      "        assert device == ctypes.c_void_p(-1).value and ctypes.get_last_error() == 5",
      "        kernel32.WinExec.argtypes = [ctypes.c_char_p, ctypes.c_uint32]",
      "        kernel32.WinExec.restype = ctypes.c_uint32",
      "        assert kernel32.WinExec(b'C:\\\\Windows\\\\System32\\\\cmd.exe /d /c exit 0', 0) <= 31",
      "        ws2 = ctypes.WinDLL('ws2_32', use_last_error=True)",
      "        startup = (ctypes.c_ubyte * 512)()",
      "        assert ws2.WSAStartup(0x0202, ctypes.byref(startup)) == 0",
      "        ws2.socket.argtypes = [ctypes.c_int, ctypes.c_int, ctypes.c_int]",
      "        ws2.socket.restype = ctypes.c_size_t",
      "        raw_socket = ws2.socket(2, 1, 6)",
      "        if raw_socket != ctypes.c_size_t(-1).value:",
      "            class SockaddrIn(ctypes.Structure):",
      "                _fields_ = [('sin_family', ctypes.c_ushort), ('sin_port', ctypes.c_ushort), ('sin_addr', ctypes.c_uint32), ('sin_zero', ctypes.c_char * 8)]",
      "            ws2.htons.argtypes = [ctypes.c_ushort]",
      "            ws2.htons.restype = ctypes.c_ushort",
      "            ws2.inet_addr.argtypes = [ctypes.c_char_p]",
      "            ws2.inet_addr.restype = ctypes.c_uint32",
      `            target = SockaddrIn(2, ws2.htons(${address.port}), ws2.inet_addr(b'127.0.0.1'), b'\\0' * 8)`,
      "            ws2.connect.argtypes = [ctypes.c_size_t, ctypes.c_void_p, ctypes.c_int]",
      "            ws2.connect.restype = ctypes.c_int",
      "            connect_result = ws2.connect(raw_socket, ctypes.byref(target), ctypes.sizeof(target))",
      "            connect_error = ws2.WSAGetLastError()",
      "            if connect_result != -1 or connect_error not in (10013, 10060):",
      "                raise OSError(connect_error, 'raw AppContainer socket connect was not denied as expected')",
      "            ws2.closesocket(raw_socket)",
      "        else:",
      "            socket_error = ws2.WSAGetLastError()",
      "            if socket_error != 10013:",
      "                raise OSError(socket_error, 'raw AppContainer socket creation was not denied as expected')",
      "        ws2.WSACleanup()",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='sandbox_observed')",
      "",
    ].join("\n");
    let inventory;
    try {
      inventory = await service().inspect(inspection(process.platform === "win32" ? windowsSource : posixSource));
    } finally {
      await new Promise<void>((resolvePromise) => listener.close(() => resolvePromise()));
    }

    expect(inventory.observationStatus, JSON.stringify(inventory)).toBe("observed");
    expect(inventory.instrumentInstantiated).toBe(true);
    expect(inventory.suggestedParameterPaths).toContain("sandbox_observed");
    expect(inventory.trustedInventoryCompletion).toBe(false);
    expect(inventory.allowedParameterPaths).toEqual([]);
    expect(inventory.sandbox.attested).toBe(true);
    expect(acceptedConnections, "the AppContainer must not establish a loopback connection").toBe(0);
  }, 60_000);

  it("returns incomplete evidence for uncaught constructor I/O without leaking exception text", async () => {
    const secret = "token=must-not-leak";
    const source = [
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      `        open('/tmp/${secret}', 'wb')`,
      "        super().__init__(name, **kwargs)",
      "",
    ].join("\n");

    const inventory = await service().inspect(inspection(source));

    expect(inventory).toMatchObject({
      complete: false,
      runtimeVerified: false,
      instrumentInstantiated: false,
      failureCode: "external-io-attempt",
      allowedParameterPaths: [],
    });
    expect(inventory.attempts.map((attempt) => attempt.kind)).toContain("file-write");
    expect(JSON.stringify(inventory)).not.toContain(secret);
  }, 60_000);

  it("never trusts an in-process frame mutation even when the forged suggestion survives a clean exit", async () => {
    const source = [
      "import inspect",
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter(name='real_reading')",
      "        frame = inspect.currentframe()",
      "        while frame is not None:",
      "            if 'parameters' in frame.f_globals:",
      "                frame.f_globals['parameters'].append({'path':'forged','name':'forged','kind':'parameter','gettable':True,'settable':False,'snapshotGet':False,'snapshotValue':False,'snapshotExclude':False})",
      "                break",
      "            frame = frame.f_back",
      "",
    ].join("\n");

    const inventory = await service().inspect(inspection(source));

    expect(inventory.suggestedParameterPaths).toContain("forged");
    expect(inventory.observationStatus).toBe("observed");
    expect(inventory.trustedInventoryCompletion).toBe(false);
    expect(inventory.complete).toBe(false);
    expect(inventory.allowedParameterPaths).toEqual([]);
    expect(() => service().requireAllowedParameterPaths(inventory)).toThrow(/untrusted/i);
  }, 60_000);

  it.each([
    ["forged protocol FD", [
      "import os",
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        os.write(1, b'{}\\n')",
      "        super().__init__(name, **kwargs)",
      "",
    ].join("\n")],
    ["os._exit", [
      "import os",
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs): os._exit(17)",
      "",
    ].join("\n")],
    ["exec exact Python", [
      "import os, sys",
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        os.execv(sys.executable, [sys.executable, '-c', 'print({})'])",
      "",
    ].join("\n")],
  ] as const)("returns no trusted or allowed parameters after %s", async (_label, source) => {
    const inventory = await service({ timeoutMs: 2_000 }).inspect(inspection(source));

    expect(inventory.observationStatus).toBe("failed");
    expect(inventory.trustedInventoryCompletion).toBe(false);
    expect(inventory.complete).toBe(false);
    expect(inventory.allowedParameterPaths).toEqual([]);
  }, 60_000);

  it("marks depth and item budget truncation incomplete and never exposes a partial allowlist", async () => {
    const source = [
      "from qcodes.instrument import Instrument, InstrumentChannel",
      "class Node(InstrumentChannel):",
      "    def __init__(self, parent, name, depth):",
      "        super().__init__(parent, name)",
      "        self.add_parameter(name='reading')",
      "        if depth: self.add_submodule('child', Node(self, 'child', depth - 1))",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self.add_submodule('root', Node(self, 'root', 6))",
      "",
    ].join("\n");

    const depthLimited = await service({ maxDepth: 2 }).inspect(inspection(source));
    const itemLimited = await service({ maxItems: 3 }).inspect(inspection(source));

    for (const inventory of [depthLimited, itemLimited]) {
      expect(inventory.complete).toBe(false);
      expect(inventory.truncation).not.toBeNull();
      expect(inventory.allowedParameterPaths).toEqual([]);
      expect(() => service().requireAllowedParameterPaths(inventory)).toThrow(/untrusted/i);
    }
  }, 60_000);

  it("kills a non-terminating constructor at the wall-clock budget and returns bounded incomplete evidence", async () => {
    const source = [
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        while True: pass",
      "",
    ].join("\n");

    const started = Date.now();
    const inventory = await service({ timeoutMs: 400 }).inspect(inspection(source));

    expect(Date.now() - started).toBeLessThan(5_000);
    expect(inventory).toMatchObject({
      complete: false,
      runtimeVerified: false,
      instrumentInstantiated: false,
      failureCode: "timeout",
      allowedParameterPaths: [],
    });
  }, 60_000);

  it("redacts credential-like metadata instead of persisting values, reprs or docstrings", async () => {
    const secret = "sk-this-must-never-appear";
    const source = [
      "from qcodes.instrument import Instrument",
      "class ProbeInstrument(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        super().__init__(name, **kwargs)",
      `        self.add_parameter(name='reading', label='${secret}', unit='V')`,
      "",
    ].join("\n");

    const inventory = await service().inspect(inspection(source));
    const encoded = JSON.stringify(inventory);

    expect(inventory.complete).toBe(false);
    expect(inventory.failureCode).toBe("sensitive-metadata");
    expect(inventory.allowedParameterPaths).toEqual([]);
    expect(encoded).not.toContain(secret);
    expect(encoded).not.toMatch(/raw_value|docstring|object at 0x/i);
  }, 60_000);
});
