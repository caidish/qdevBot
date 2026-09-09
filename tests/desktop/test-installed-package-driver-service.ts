import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopRuntimeFingerprint } from "../../src/desktop/contract.js";
import {
  DesktopInstalledPackageDriverService,
  inspectInstalledPackageDriverWithoutImport,
  installedPackageInspectionTimeoutMs,
  type InstalledPackageDriverInspectionRunner,
} from "../../src/desktop/installed-package-driver-service.js";
import type { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import { DesktopStationDriverAssistantService } from "../../src/desktop/station-driver-assistant-service.js";
import { suitePython } from "./suite-python.js";

const roots: string[] = [];
const pythonPath = suitePython();

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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

function recordHash(value: string): string {
  return `sha256=${createHash("sha256").update(value).digest("base64url")}`;
}

async function waitForSwapperReady(swapper: ReturnType<typeof spawn>, label: string): Promise<void> {
  if (!swapper.stdout) throw new Error(`${label} has no stdout pipe`);
  await Promise.race([
    once(swapper.stdout, "data").then(([chunk]) => {
      if (!chunk.toString().includes("READY")) throw new Error(`${label} failed`);
    }),
    once(swapper, "exit").then(([code]) => {
      throw new Error(`${label} exited before READY with code ${String(code)}`);
    }),
  ]);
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
  return { root, assistant, draft, service };
}

function syntheticSitePackages(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  const sitePackages = join(root, "site-packages");
  mkdirSync(sitePackages, { recursive: true });
  // Match runtime fingerprints: Python, not Node, owns canonical package paths and expands Windows 8.3 aliases.
  const pythonCanonicalPath = execFileSync(pythonPath, [
    "-I", "-S", "-B", "-c",
    "import pathlib, sys; print(pathlib.Path(sys.argv[1]).resolve(strict=True))",
    sitePackages,
  ], { encoding: "utf8" }).trim();
  return {
    root,
    python: pythonPath,
    sitePackages: pythonCanonicalPath,
  };
}

describe("DesktopInstalledPackageDriverService", () => {
  it("keeps package inspection bounded while allowing Windows antivirus-filtered scans", () => {
    expect(installedPackageInspectionTimeoutMs("win32")).toBe(120_000);
    expect(installedPackageInspectionTimeoutMs("linux")).toBe(30_000);
    expect(installedPackageInspectionTimeoutMs("darwin")).toBe(30_000);
  });

  it("resolves a synthetic installed module without executing its top-level code", () => {
    const { root, python, sitePackages } = syntheticSitePackages("qdevbot-package-no-import-");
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

  it.skipIf(!process.env.QDEVBOT_TEST_PYTHON || !existsSync(pythonPath))("resolves the real installed QCoDeS MockDAC authority without importing it", () => {
    const probed = JSON.parse(execFileSync(pythonPath, ["-c", [
      "import importlib.metadata as metadata, json, pathlib, sysconfig",
      "paths = sorted({str(pathlib.Path(sysconfig.get_path(name)).resolve()) for name in ('purelib', 'platlib') if sysconfig.get_path(name) and pathlib.Path(sysconfig.get_path(name)).is_dir()})",
      "print(json.dumps({'qcodes': metadata.version('qcodes'), 'sitePackages': paths}, sort_keys=True))",
    ].join("\n")], { encoding: "utf8" })) as { qcodes: string; sitePackages: string[] };
    expect(probed.qcodes).toBe("0.56.0");
    expect(probed.sitePackages.length).toBeGreaterThan(0);

    const inspected = inspectInstalledPackageDriverWithoutImport(
      pythonPath,
      probed.sitePackages,
      importedDriverType,
    );

    expect(inspected).toMatchObject({
      distribution: "qcodes",
      version: "0.56.0",
      moduleName: "qcodes.instrument_drivers.mock_instruments",
      className: "MockDAC",
      moduleRelativePath: "qcodes/instrument_drivers/mock_instruments/__init__.py",
    });
    expect(inspected.source).toContain("class MockDAC");
  }, installedPackageInspectionTimeoutMs() + 60_000);

  it("rejects duplicate distribution ownership and caller-supplied symlink package roots", () => {
    const { root, python, sitePackages } = syntheticSitePackages("qdevbot-package-owner-");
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

  it("persists a distinct confirmed package attachment without writing executable source", async () => {
    const { root, assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const attached = await service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    });
    expect(attached).toMatchObject({
      draft: { revision: draft.revision + 1, driverAttachments: [], installedPackageDriverAttachments: [{}] },
      attachment: {
        artifactKind: "installed-package",
        reviewStatus: "confirmed",
        driver: {
          schemaVersion: "qdevbot.installed-package-driver-revision/1",
          authority: { importedDriverType, moduleSourceSha256: hash(source) },
        },
        driverReview: { confirmed: true, reviewer: "local-user" },
      },
    });
    const objectDirectory = join(root, "stations", ".objects", "installed-packages");
    const objectFiles = readdirSync(objectDirectory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile());
    expect(objectFiles).toHaveLength(1);
    expect(objectFiles.some((entry) => entry.name.endsWith(".py"))).toBe(false);

    const reopened = new DesktopStationDriverAssistantService(join(root, "stations"), () => pythonPath);
    expect(reopened.getDraft(draft.draftId)).toMatchObject({
      revision: draft.revision + 1,
      installedPackageDriverAttachments: [{
        driverRevisionId: attached.attachment.driverRevisionId,
        driverReview: { reviewId: attached.attachment.driverReview.reviewId },
      }],
    });
    expect(assistant.getDraft(draft.draftId).installedPackageDriverAttachments).toHaveLength(1);
  });

  it("replaces the same installed driver type after the selected runtime changes", async () => {
    let runtimeRevision = 0;
    const { assistant, draft, service } = setup({
      fingerprintRunner: (dependencies) => {
        const baseline = fingerprint();
        const current = {
          ...baseline,
          python: {
            ...baseline.python,
            executableSha256: `${runtimeRevision + 5}`.repeat(64),
          },
        };
        if (dependencies.length === 0) {
          return { ...current, fingerprintHash: `${runtimeRevision}`.repeat(64), dependencies: [] };
        }
        const packageArtifact = {
          ...current.packageArtifacts.qcodes!,
          metadataSha256: `${runtimeRevision + 1}`.repeat(64),
        };
        return {
          ...current,
          fingerprintHash: `${runtimeRevision + 4}`.repeat(64),
          packageArtifacts: { qcodes: packageArtifact },
          dependencies: [{
            ...current.dependencies[0]!,
            distributionRecordSha256: packageArtifact.recordSha256,
          }],
        };
      },
    });
    const firstReview = await service.review({ draftId: draft.draftId, importedDriverType });
    const first = await service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: firstReview.reviewToken,
      confirmed: true,
    });

    runtimeRevision = 1;
    const secondReview = await service.review({ draftId: draft.draftId, importedDriverType });
    const second = await service.attach({
      draftId: draft.draftId,
      expectedRevision: first.draft.revision,
      reviewToken: secondReview.reviewToken,
      confirmed: true,
    });

    expect(second.draft.revision).toBe(first.draft.revision + 1);
    expect(second.draft.installedPackageDriverAttachments).toHaveLength(1);
    expect(second.attachment.attachmentId).toBe(first.attachment.attachmentId);
    expect(second.attachment.driverRevisionId).not.toBe(first.attachment.driverRevisionId);
    expect(assistant.getDraft(draft.draftId).installedPackageDriverAttachments).toEqual([
      expect.objectContaining({
        attachmentId: first.attachment.attachmentId,
        driverRevisionId: second.attachment.driverRevisionId,
      }),
    ]);
  });

  it("rejects stale attach CAS without creating a package attachment", async () => {
    const { assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const changed = assistant.saveDraft({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      name: "Changed before package attach",
    });
    await expect(service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    })).rejects.toThrow(/stale|changed/i);
    expect(assistant.getDraft(draft.draftId)).toMatchObject({
      revision: changed.revision,
      installedPackageDriverAttachments: [],
    });
  });

  it("fails closed when a persisted package authority is tampered", async () => {
    const { root, assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const attached = await service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    });
    const path = join(
      root,
      "stations",
      ".objects",
      "installed-packages",
      `${attached.attachment.driverRevisionId}.json`,
    );
    const stored = JSON.parse(readFileSync(path, "utf8")) as { authority: { version: string } };
    stored.authority.version = "0.56.1-tampered";
    writeFileSync(path, `${JSON.stringify(stored, null, 2)}\n`);
    expect(() => assistant.getDraft(draft.draftId)).toThrow(/corrupt|inconsistent/i);
  });

  it("recovers a crash alias only after a fully published immutable object", async () => {
    const { root, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const attached = await service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    });
    const directory = join(root, "stations", ".objects", "installed-packages");
    const finalPath = join(directory, `${attached.attachment.driverRevisionId}.json`);
    const alias = join(directory, `.${attached.attachment.driverRevisionId}.json.publish`);
    linkSync(finalPath, alias);
    const reopened = new DesktopStationDriverAssistantService(join(root, "stations"), () => pythonPath);
    expect(reopened.getDraft(draft.draftId).installedPackageDriverAttachments).toHaveLength(1);
    expect(existsSync(alias)).toBe(false);
  });

  it("preflights oversized package evidence before publishing objects, reviews, or draft references", async () => {
    const imports = Array.from(
      { length: 8_192 },
      (_, index) => `import package_${index.toString().padStart(4, "0")}_${"x".repeat(32)}`,
    );
    const oversizedSource = [...imports, "class MockDAC:", "    pass", ""].join("\n");
    const oversizedInspection = {
      ...inspection(),
      source: oversizedSource,
      sourceSha256: hash(oversizedSource),
      sourceSize: Buffer.byteLength(oversizedSource),
    };
    const { root, assistant, draft, service } = setup({ runner: () => oversizedInspection });
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    await expect(service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    })).rejects.toThrow(/persistence budget/i);
    expect(assistant.getDraft(draft.draftId)).toMatchObject({
      revision: draft.revision,
      installedPackageDriverAttachments: [],
    });
    expect(readdirSync(join(root, "stations", ".objects", "installed-packages"))).toEqual([]);
    expect(readdirSync(join(root, "stations", ".objects", "installed-package-reviews"))).toEqual([]);
  });

  it("never mutates a preexisting publication-name hardlink", async () => {
    const { root, assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const authoritySha256 = hash(canonicalJson(review.authority));
    const driverRevisionId = hash(canonicalJson({
      artifactKind: "installed-package",
      authoritySha256,
      authority: review.authority,
    }));
    const external = join(root, "must-not-change.txt");
    writeFileSync(external, "preserve this external content", { mode: 0o600 });
    const modeBefore = statSync(external).mode & 0o777;
    const objectDirectory = join(root, "stations", ".objects", "installed-packages");
    linkSync(external, join(objectDirectory, `.${driverRevisionId}.json.publish`));

    const attachment = service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    });
    if (process.platform === "win32") {
      await expect(attachment).resolves.toMatchObject({ attachment: { driverRevisionId } });
      expect(existsSync(join(objectDirectory, `${driverRevisionId}.json`))).toBe(true);
    } else {
      await expect(attachment).rejects.toThrow(/unsafe|hard link/i);
    }
    expect(readFileSync(external, "utf8")).toBe("preserve this external content");
    expect(statSync(external).mode & 0o777).toBe(modeBefore);
    expect(assistant.getDraft(draft.draftId).installedPackageDriverAttachments)
      .toHaveLength(process.platform === "win32" ? 1 : 0);
    expect(readdirSync(join(root, "stations", ".objects", "installed-package-reviews")))
      .toHaveLength(process.platform === "win32" ? 1 : 0);
  });

  it("rejects a locked publication-name replacement without touching the replacement target", async () => {
    const { root, assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const authoritySha256 = hash(canonicalJson(review.authority));
    const driverRevisionId = hash(canonicalJson({
      artifactKind: "installed-package",
      authoritySha256,
      authority: review.authority,
    }));
    const objectDirectory = join(root, "stations", ".objects", "installed-packages");
    const temporary = join(objectDirectory, `.${driverRevisionId}.json.publish`);
    const displaced = `${temporary}.displaced`;
    const external = join(root, "replacement-target.txt");
    writeFileSync(temporary, "stale publication", { mode: 0o600 });
    writeFileSync(external, "replacement target must survive", { mode: 0o600 });
    if (process.platform === "win32") {
      renameSync(temporary, displaced);
      linkSync(external, temporary);
      await expect(service.attach({
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        reviewToken: review.reviewToken,
        confirmed: true,
      })).resolves.toMatchObject({ attachment: { driverRevisionId } });
      expect(readFileSync(external, "utf8")).toBe("replacement target must survive");
      expect(existsSync(join(objectDirectory, `${driverRevisionId}.json`))).toBe(true);
      return;
    }
    const swapper = spawn(pythonPath, ["-I", "-S", "-B", "-c", [
      "import fcntl, os, sys, time",
      "temporary, displaced, external = sys.argv[1:]",
      "descriptor = os.open(temporary, os.O_RDWR)",
      "fcntl.flock(descriptor, fcntl.LOCK_EX)",
      "print('READY', flush=True)",
      "time.sleep(0.2)",
      "os.rename(temporary, displaced)",
      "os.link(external, temporary)",
      "fcntl.flock(descriptor, fcntl.LOCK_UN)",
      "os.close(descriptor)",
    ].join("\n"), temporary, displaced, external], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const swapperExited = once(swapper, "exit");
    await waitForSwapperReady(swapper, "replacement barrier");

    await expect(service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    })).rejects.toThrow(/unsafe|hard link|staging/i);
    await swapperExited;
    expect(readFileSync(external, "utf8")).toBe("replacement target must survive");
    expect(assistant.getDraft(draft.draftId)).toMatchObject({
      revision: draft.revision,
      installedPackageDriverAttachments: [],
    });
    expect(existsSync(join(objectDirectory, `${driverRevisionId}.json`))).toBe(false);
    expect(readdirSync(join(root, "stations", ".objects", "installed-package-reviews"))).toEqual([]);
  });

  it("rejects a draft mutation between review consumption and the final attachment CAS", async () => {
    const { root, assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const consumeReview = service.consumeReview.bind(service);
    service.consumeReview = async (input) => {
      const consumed = await consumeReview(input);
      assistant.saveDraft({
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        name: "Changed after package review consumption",
      });
      return consumed;
    };

    await expect(service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    })).rejects.toThrow(/changed/i);
    expect(assistant.getDraft(draft.draftId)).toMatchObject({
      revision: draft.revision + 1,
      installedPackageDriverAttachments: [],
    });
    expect(readdirSync(join(root, "stations", ".objects", "installed-packages"))).toEqual([]);
    expect(readdirSync(join(root, "stations", ".objects", "installed-package-reviews"))).toEqual([]);
  });

  it("rejects a package object directory replacement before any durable attachment mutation", async () => {
    const { root, assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const objectDirectory = join(root, "stations", ".objects", "installed-packages");
    const movedDirectory = `${objectDirectory}-moved`;
    const foreignDirectory = `${objectDirectory}-foreign`;
    renameSync(objectDirectory, movedDirectory);
    mkdirSync(foreignDirectory, { mode: 0o700 });
    symlinkSync(foreignDirectory, objectDirectory, "dir");
    await expect(service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    })).rejects.toThrow(/directory changed/i);
    expect(assistant.getDraft(draft.draftId)).toMatchObject({
      revision: draft.revision,
      installedPackageDriverAttachments: [],
    });
    expect(readdirSync(foreignDirectory)).toEqual([]);
  });

  it("keeps publication and cleanup on the pinned object directory during a concurrent path swap", async () => {
    const { root, assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const authoritySha256 = hash(canonicalJson(review.authority));
    const driverRevisionId = hash(canonicalJson({
      artifactKind: "installed-package",
      authoritySha256,
      authority: review.authority,
    }));
    const objectDirectory = join(root, "stations", ".objects", "installed-packages");
    const movedDirectory = `${objectDirectory}-moved`;
    const foreignDirectory = `${objectDirectory}-foreign`;
    mkdirSync(foreignDirectory, { mode: 0o700 });
    const temporary = join(objectDirectory, `.${driverRevisionId}.json.publish`);
    if (process.platform !== "win32") writeFileSync(temporary, "", { mode: 0o600 });
    const script = process.platform === "win32" ? [
      "import os, sys, time",
      "original, moved = sys.argv[1:]",
      "print('READY', flush=True)",
      "deadline = time.time() + 5",
      "while True:",
      "    try:",
      "        os.rename(original, moved)",
      "        os.mkdir(original)",
      "        break",
      "    except PermissionError:",
      "        if time.time() >= deadline: raise",
      "        time.sleep(0.001)",
    ].join("\n") : [
      "import fcntl, os, sys, time",
      "temporary, original, moved, foreign = sys.argv[1:]",
      "descriptor = os.open(temporary, os.O_RDWR)",
      "fcntl.flock(descriptor, fcntl.LOCK_EX)",
      "print('READY', flush=True)",
      "time.sleep(0.2)",
      "os.rename(original, moved)",
      "os.symlink(foreign, original)",
      "fcntl.flock(descriptor, fcntl.LOCK_UN)",
      "os.close(descriptor)",
    ].join("\n");
    const scriptArguments = process.platform === "win32"
      ? [objectDirectory, movedDirectory]
      : [temporary, objectDirectory, movedDirectory, foreignDirectory];
    const swapper = spawn(pythonPath, ["-I", "-S", "-B", "-c", script, ...scriptArguments], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const swapperExited = once(swapper, "exit");
    await waitForSwapperReady(swapper, "swap barrier");

    await expect(service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    })).rejects.toThrow(/directory changed/i);
    await swapperExited;
    expect(assistant.getDraft(draft.draftId)).toMatchObject({
      revision: draft.revision,
      installedPackageDriverAttachments: [],
    });
    expect(readdirSync(process.platform === "win32" ? objectDirectory : foreignDirectory)).toEqual([]);
    expect(readdirSync(movedDirectory).some((name) => name.endsWith(".publish"))).toBe(false);
  });

  it("rejects a package review directory replacement before any review or draft mutation", async () => {
    const { root, assistant, draft, service } = setup();
    const review = await service.review({ draftId: draft.draftId, importedDriverType });
    const reviewDirectory = join(root, "stations", ".objects", "installed-package-reviews");
    const movedDirectory = `${reviewDirectory}-moved`;
    const foreignDirectory = `${reviewDirectory}-foreign`;
    renameSync(reviewDirectory, movedDirectory);
    mkdirSync(foreignDirectory, { mode: 0o700 });
    symlinkSync(foreignDirectory, reviewDirectory, "dir");
    await expect(service.attach({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: review.reviewToken,
      confirmed: true,
    })).rejects.toThrow(/directory changed/i);
    expect(assistant.getDraft(draft.draftId)).toMatchObject({
      revision: draft.revision,
      installedPackageDriverAttachments: [],
    });
    expect(readdirSync(foreignDirectory)).toEqual([]);
  });
});
