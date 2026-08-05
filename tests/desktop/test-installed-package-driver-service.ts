import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopRuntimeFingerprint } from "../../src/desktop/contract.js";
import {
  DesktopInstalledPackageDriverService,
  inspectInstalledPackageDriverWithoutImport,
  type InstalledPackageDriverInspectionRunner,
} from "../../src/desktop/installed-package-driver-service.js";
import type { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import { DesktopStationDriverAssistantService } from "../../src/desktop/station-driver-assistant-service.js";

const roots: string[] = [];
const pythonPath = join(homedir(), "anaconda3", "envs", "instrMCPdev", "bin", "python");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function recordHash(value: string): string {
  return `sha256=${createHash("sha256").update(value).digest("base64url")}`;
}

const importedDriverType = "qcodes.instrument_drivers.mock_instruments.MockDAC";
const source = [
  "class MockDAC:",
  "    def __init__(self, name='mdac', num_channels=10, **kwargs):",
  "        self.name = name",
  "",
].join("\n");

function inspection() {
  return {
    importedDriverType,
    distribution: "qcodes",
    version: "0.56.0",
    moduleName: "qcodes.instrument_drivers.mock_instruments",
    className: "MockDAC",
    moduleRelativePath: "qcodes/instrument_drivers/mock_instruments/__init__.py",
    source,
    sourceSha256: hash(source),
    sourceSize: Buffer.byteLength(source),
  };
}

function fingerprint(editable = false): DesktopRuntimeFingerprint {
  const artifact = {
    version: "0.56.0",
    metadataSha256: "1".repeat(64),
    recordSha256: "2".repeat(64),
    installedFilesSha256: "3".repeat(64),
    recordVerified: true as const,
    editable,
  };
  return {
    schemaVersion: "qdevbot.runtime-fingerprint/1",
    fingerprintHash: "4".repeat(64),
    environment: { kind: "conda", path: "/runtime", pythonPath },
    python: {
      executableRealPath: "/runtime/bin/python3.13",
      executableSha256: "5".repeat(64),
      prefixRealPath: "/runtime",
      basePrefixRealPath: "/runtime",
      basePackagesIncluded: false,
      sitePackagesRealPaths: ["/runtime/lib/python3.13/site-packages"],
      siteStartup: {
        policy: "hashed-not-executed-v1",
        targetsAttested: false,
        sha256: "6".repeat(64),
        pthFileCount: 0,
        executablePthFileCount: 0,
      },
      version: "3.13.5",
      implementation: "CPython",
      platform: "Darwin",
      machine: "arm64",
    },
    packages: { qcodes: "0.56.0" },
    packageArtifacts: { qcodes: artifact },
    qcodesSchema: { path: "/runtime/qcodes/schema.json", sha256: "7".repeat(64) },
    dependencies: [{
      requirement: "qcodes==0.56.0",
      distribution: "qcodes",
      installedVersion: "0.56.0",
      distributionRecordSha256: artifact.recordSha256,
      markerApplies: true,
      satisfied: true,
    }],
    createdAt: "2026-08-05T00:00:00.000Z",
  };
}

function setup(input: {
  runner?: InstalledPackageDriverInspectionRunner;
  editable?: boolean;
  fingerprintRunner?: (dependencies: string[]) => DesktopRuntimeFingerprint;
} = {}) {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-package-driver-"));
  roots.push(root);
  const assistant = new DesktopStationDriverAssistantService(join(root, "stations"), () => pythonPath);
  const draft = assistant.openImportedDraft({
    name: "Imported QCoDeS station",
    source: {
      schemaVersion: "qdevbot.station-assistant-import/1",
      stationId: `qdst_${"a".repeat(64)}`,
      stationProfileSha256: "b".repeat(64),
      importedAt: "2026-08-05T00:00:00.000Z",
      controlReadiness: "driver-unverified",
      instruments: [{ name: "dac", driverType: importedDriverType }],
    },
  });
  const runtime = {
    getSelectedPythonPath: () => pythonPath,
    fingerprint: input.fingerprintRunner ?? ((dependencies: string[]) => {
      if (dependencies.length === 0) {
        const layout = fingerprint(input.editable);
        return { ...layout, fingerprintHash: "0".repeat(64), dependencies: [] };
      }
      expect(dependencies).toEqual(["qcodes==0.56.0"]);
      return fingerprint(input.editable);
    }),
  } as unknown as DesktopRuntimeEnvironmentService;
  const service = new DesktopInstalledPackageDriverService({
    driverAssistant: assistant,
    runtimeEnvironmentService: runtime,
    inspectionRunner: input.runner ?? (() => inspection()),
  });
  return { assistant, draft, service };
}

function syntheticVenv(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  const environment = join(root, "venv");
  execFileSync(pythonPath, ["-m", "venv", "--without-pip", environment]);
  const version = execFileSync(join(environment, "bin", "python"), [
    "-I", "-S", "-B", "-c", "import sys; print(f'{sys.version_info.major}.{sys.version_info.minor}')",
  ], { encoding: "utf8" }).trim();
  return {
    root,
    environment,
    python: join(environment, "bin", "python"),
    sitePackages: join(environment, "lib", `python${version}`, "site-packages"),
  };
}

describe("DesktopInstalledPackageDriverService", () => {
  it("resolves a synthetic installed module without executing its top-level code", () => {
    const { root, python, sitePackages } = syntheticVenv("qdevbot-package-no-import-");
    const packageRoot = join(sitePackages, "qdevbot_no_import_fixture");
    const metadataRoot = join(sitePackages, "qdevbot_no_import_fixture-1.0.0.dist-info");
    const marker = join(root, "IMPORTED");
    const startupMarker = join(root, "STARTUP_EXECUTED");
    mkdirSync(packageRoot, { recursive: true });
    mkdirSync(metadataRoot, { recursive: true });
    const fixtureSource = [
      "from pathlib import Path",
      `Path(${JSON.stringify(marker)}).write_text('executed')`,
      "class SafeDriver:",
      "    pass",
      "",
    ].join("\n");
    writeFileSync(join(packageRoot, "__init__.py"), "# package\n");
    writeFileSync(join(packageRoot, "drivers.py"), fixtureSource);
    writeFileSync(join(sitePackages, "sitecustomize.py"), `from pathlib import Path\nPath(${JSON.stringify(startupMarker)}).write_text('sitecustomize')\n`);
    writeFileSync(join(sitePackages, "qdevbot_fixture.pth"), `import pathlib; pathlib.Path(${JSON.stringify(startupMarker)}).write_text('pth')\n`);
    writeFileSync(join(metadataRoot, "METADATA"), "Metadata-Version: 2.1\nName: qdevbot-no-import-fixture\nVersion: 1.0.0\n");
    writeFileSync(join(metadataRoot, "RECORD"), [
      `qdevbot_no_import_fixture/__init__.py,${recordHash("# package\n")},${Buffer.byteLength("# package\n")}`,
      `qdevbot_no_import_fixture/drivers.py,${recordHash(fixtureSource)},${Buffer.byteLength(fixtureSource)}`,
      "qdevbot_no_import_fixture-1.0.0.dist-info/METADATA,,",
      "qdevbot_no_import_fixture-1.0.0.dist-info/RECORD,,",
      "",
    ].join("\n"));

    const inspected = inspectInstalledPackageDriverWithoutImport(
      python,
      [realpathSync(sitePackages)],
      "qdevbot_no_import_fixture.drivers.SafeDriver",
    );
    expect(inspected).toMatchObject({
      distribution: "qdevbot-no-import-fixture",
      version: "1.0.0",
      className: "SafeDriver",
      sourceSha256: hash(fixtureSource),
    });
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(startupMarker)).toBe(false);
  });

  it("rejects duplicate distribution ownership and caller-supplied symlink package roots", () => {
    const { root, python, sitePackages } = syntheticVenv("qdevbot-package-owner-");
    const packageRoot = join(sitePackages, "qdevbot_owner_fixture");
    const fixtureSource = "class Driver:\n    pass\n";
    const metadataRoots: string[] = [];
    mkdirSync(packageRoot, { recursive: true });
    writeFileSync(join(packageRoot, "drivers.py"), fixtureSource);
    for (const [name, version] of [["owner-one", "1.0.0"], ["owner-two", "2.0.0"]] as const) {
      const normalized = name.replaceAll("-", "_");
      const metadataRoot = join(sitePackages, `${normalized}-${version}.dist-info`);
      metadataRoots.push(metadataRoot);
      mkdirSync(metadataRoot);
      writeFileSync(join(metadataRoot, "METADATA"), `Metadata-Version: 2.1\nName: ${name}\nVersion: ${version}\n`);
      writeFileSync(join(metadataRoot, "RECORD"), [
        `qdevbot_owner_fixture/drivers.py,${recordHash(fixtureSource)},${Buffer.byteLength(fixtureSource)}`,
        `${normalized}-${version}.dist-info/METADATA,,`,
        `${normalized}-${version}.dist-info/RECORD,,`,
        "",
      ].join("\n"));
    }
    expect(() => inspectInstalledPackageDriverWithoutImport(
      python,
      [realpathSync(sitePackages)],
      "qdevbot_owner_fixture.drivers.Driver",
    )).toThrow(/could not be resolved/i);

    for (const metadataRoot of metadataRoots) rmSync(metadataRoot, { recursive: true, force: true });
    const claimedPackage = join(sitePackages, "qdevbot_claimed_fixture");
    symlinkSync(packageRoot, claimedPackage, "dir");
    const linkedMetadata = join(sitePackages, "linked_owner-1.0.0.dist-info");
    mkdirSync(linkedMetadata);
    writeFileSync(join(linkedMetadata, "METADATA"), "Metadata-Version: 2.1\nName: linked-owner\nVersion: 1.0.0\n");
    writeFileSync(join(linkedMetadata, "RECORD"), [
      `qdevbot_claimed_fixture/drivers.py,${recordHash(fixtureSource)},${Buffer.byteLength(fixtureSource)}`,
      "linked_owner-1.0.0.dist-info/METADATA,,",
      "linked_owner-1.0.0.dist-info/RECORD,,",
      "",
    ].join("\n"));
    expect(() => inspectInstalledPackageDriverWithoutImport(
      python,
      [realpathSync(sitePackages)],
      "qdevbot_claimed_fixture.drivers.Driver",
    )).toThrow(/could not be resolved/i);

    const linkedSitePackages = join(root, "linked-site-packages");
    symlinkSync(sitePackages, linkedSitePackages, "dir");
    expect(() => inspectInstalledPackageDriverWithoutImport(
      python,
      [linkedSitePackages],
      "qdevbot_owner_fixture.drivers.Driver",
    )).toThrow(/could not be resolved/i);
  });

  it("creates an exact no-import package authority and revalidates it before one-shot consumption", async () => {
    let inspections = 0;
    const { draft, service } = setup({ runner: () => { inspections += 1; return inspection(); } });
    const review = await service.review({ draftId: draft.draftId, importedDriverType });

    expect(review).toMatchObject({
      draftId: draft.draftId,
      draftRevision: draft.revision,
      userDriverCodeExecuted: false,
      authority: {
        importedDriverType,
        distribution: "qcodes",
        version: "0.56.0",
        moduleSourceSha256: hash(source),
        staticScanPolicyRevision: "qdevbot.driver-static-scan/2",
        staticScan: {
          userDriverCodeExecuted: false,
          entryPointFound: true,
          keywordConstructorArguments: ["name", "num_channels"],
          variadicKeyword: true,
        },
        runtimeFingerprintHash: "4".repeat(64),
        packageArtifact: { recordVerified: true, editable: false },
      },
    });
    expect(inspections).toBe(2);
    await expect(service.consumeReview({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
    })).resolves.toMatchObject({ source, review: { reviewToken: review.reviewToken } });
    expect(inspections).toBe(3);
    await expect(service.consumeReview({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
    })).rejects.toThrow(/unknown|stale/i);
  });

  it("rejects types outside the imported draft before runtime inspection", async () => {
    let inspected = false;
    const { draft, service } = setup({ runner: () => { inspected = true; return inspection(); } });
    await expect(service.review({
      draftId: draft.draftId,
      importedDriverType: "qcodes.instrument_drivers.mock_instruments.MockParabola",
    })).rejects.toThrow(/not present/i);
    expect(inspected).toBe(false);
  });

  it("rejects editable distributions even when their current bytes are hashable", async () => {
    const { draft, service } = setup({ editable: true });
    await expect(service.review({ draftId: draft.draftId, importedDriverType })).rejects.toThrow(/immutable|RECORD/i);
  });

  it("invalidates the token without mutation when module bytes drift after review", async () => {
    let current = inspection();
    const { assistant, draft, service } = setup({ runner: () => current });
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const driftedSource = `${source}# changed\n`;
    current = { ...current, source: driftedSource, sourceSha256: hash(driftedSource), sourceSize: Buffer.byteLength(driftedSource) };

    await expect(service.consumeReview({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
    })).rejects.toThrow(/changed/i);
    await expect(service.consumeReview({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
    })).rejects.toThrow(/unknown|stale/i);
    expect(assistant.getDraft(draft.draftId).revision).toBe(draft.revision);
  });

  it("does not issue a review when inspection bytes change across the dependency fingerprint boundary", async () => {
    let calls = 0;
    const changed = `${source}# raced\n`;
    const { assistant, draft, service } = setup({
      runner: () => {
        calls += 1;
        return calls === 1 ? inspection() : {
          ...inspection(),
          source: changed,
          sourceSha256: hash(changed),
          sourceSize: Buffer.byteLength(changed),
        };
      },
    });
    await expect(service.review({ draftId: draft.draftId, importedDriverType })).rejects.toThrow(/changed/i);
    expect(assistant.getDraft(draft.draftId).revision).toBe(draft.revision);
  });

  it("does not issue a review when the package fingerprint changes during static scan", async () => {
    let fingerprints = 0;
    const { assistant, draft, service } = setup({
      fingerprintRunner: (dependencies) => {
        fingerprints += 1;
        const current = fingerprint();
        if (dependencies.length === 0) return { ...current, fingerprintHash: "0".repeat(64), dependencies: [] };
        if (fingerprints < 3) return current;
        return {
          ...current,
          fingerprintHash: "9".repeat(64),
          packageArtifacts: {
            qcodes: { ...current.packageArtifacts.qcodes!, installedFilesSha256: "8".repeat(64) },
          },
        };
      },
    });
    await expect(service.review({ draftId: draft.draftId, importedDriverType })).rejects.toThrow(/changed/i);
    expect(assistant.getDraft(draft.draftId).revision).toBe(draft.revision);
  });

  it("keeps a review bound to its exact draft and rejects unknown request fields", async () => {
    let inspections = 0;
    const { assistant, draft, service } = setup({ runner: () => { inspections += 1; return inspection(); } });
    await expect(service.review({
      draftId: draft.draftId,
      importedDriverType,
      callerAuthority: true,
    } as never)).rejects.toThrow(/unknown fields/i);
    expect(inspections).toBe(0);

    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const other = assistant.openImportedDraft({
      name: "Other imported station",
      source: {
        schemaVersion: "qdevbot.station-assistant-import/1",
        stationId: `qdst_${"c".repeat(64)}`,
        stationProfileSha256: "d".repeat(64),
        importedAt: "2026-08-05T00:00:00.000Z",
        controlReadiness: "driver-unverified",
        instruments: [{ name: "dac", driverType: importedDriverType }],
      },
    });
    await expect(service.consumeReview({
      draftId: other.draftId,
      expectedRevision: other.revision,
      reviewToken: review.reviewToken,
    })).rejects.toThrow(/another draft|stale/i);
    await expect(service.consumeReview({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
    })).resolves.toMatchObject({ review: { draftId: draft.draftId } });
  });

  it("rejects a draft revision change that lands while final static review is pending", async () => {
    const { assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const originalInspection = assistant.inspectStaticSourceWithoutExecution.bind(assistant);
    let releaseScan!: () => void;
    let announceScan!: () => void;
    const scanStarted = new Promise<void>((resolve) => { announceScan = resolve; });
    const scanBarrier = new Promise<void>((resolve) => { releaseScan = resolve; });
    assistant.inspectStaticSourceWithoutExecution = async (input) => {
      announceScan();
      await scanBarrier;
      return originalInspection(input);
    };

    const consuming = service.consumeReview({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
    });
    await scanStarted;
    const mutated = assistant.saveDraft({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      name: "Changed while package review was pending",
    });
    releaseScan();
    await expect(consuming).rejects.toThrow(/draft changed/i);
    expect(mutated.revision).toBe(draft.revision + 1);
  });
});
