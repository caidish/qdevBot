import { afterEach, describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopStationDriverAssistantService } from "../../src/desktop/station-driver-assistant-service.js";
import { pythonForEnvironment } from "../../src/desktop/runtime-environment-service.js";
import { suitePython } from "./suite-python.js";
import { expectPrivateMode, expectSymlinkPlantingRefused, makePrivateModeAccessibleToOthers, restorePrivateMode, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];
const pythonPath = suitePython();

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-driver-assistant-"));
  roots.push(root);
  const service = new DesktopStationDriverAssistantService(join(root, "stations"), () => pythonPath);
  const saveDraft = service.saveDraft.bind(service);
  service.saveDraft = ((input) => {
    if (process.platform === "win32" && input.name === "Automatically recovered" && input.draftId) {
      restorePrivateMode(join(root, "stations", ".locks", `${input.draftId}.lock`), 0o600);
    }
    return saveDraft(input);
  }) as typeof service.saveDraft;
  return { root, service };
}

const source = [
  "from qcodes.instrument import Instrument",
  "",
  "class ReviewedDriver(Instrument):",
  "    def __init__(self, name, address=None, **kwargs):",
  "        super().__init__(name, **kwargs)",
  "        self.add_parameter('voltage')",
  "",
  "    def identify(self):",
  "        return 'not called by static scan'",
  "",
].join("\n");

const evidence = {
  manufacturer: "Example Instruments",
  model: "QD-100",
  firmware: "1.2.3",
  transport: "visa" as const,
  protocol: "SCPI",
  manualReference: "https://docs.example.invalid/qd-100",
  resource: {
    kind: "visa" as const,
    resourceId: "visa-example",
    address: "USB0::0x1234::0x5678::SERIAL::INSTR",
    discoveryId: "discovery-example",
    identityOperationId: "identity-example",
    sanitizedIdentity: "EXAMPLE,QD-100,SERIAL,1.2.3",
  },
  sdk: {
    distribution: "example-sdk",
    module: "example_sdk",
    version: "4.5.0",
    documentReferences: ["https://docs.example.invalid/sdk"],
  },
};

function driverMaterial(
  moduleName: string,
  className: string,
  signature = "self, name, address=None, **kwargs",
  parameterName = "voltage",
) {
  return {
    sourceOrigin: "imported" as const,
    sourceFileName: `${moduleName}.py`,
    source: [
      `class ${className}:`,
      `    def __init__(${signature}):`,
      `        self.add_parameter(${JSON.stringify(parameterName)})`,
      "",
      "    def identify(self):",
      "        return 'static only'",
      "",
    ].join("\n"),
    moduleName,
    className,
    dependencies: [] as string[],
    evidence,
  };
}

describe("DesktopStationDriverAssistantService", () => {
  it("creates a private durable draft and rejects stale optimistic revisions", () => {
    const { root, service } = setup();
    const created = service.saveDraft({ name: "  Cryostat Station  " });

    expect(created).toMatchObject({ name: "Cryostat Station", revision: 1 });
    expectPrivateMode(join(root, "stations"), 0o700);
    expectPrivateMode(join(root, "stations", ".drafts", created.draftId, "draft.json"), 0o600);
    expect(service.saveDraft({ draftId: created.draftId, expectedRevision: 1, name: "Renamed" }).revision).toBe(2);
    expect(() => service.saveDraft({ draftId: created.draftId, expectedRevision: 1, name: "Stale" })).toThrow(/changed/i);
  });

  it("rediscovers every durable draft deterministically and fails closed on unsafe inventory entries", () => {
    const { root, service } = setup();
    const first = service.saveDraft({ name: "First Station" });
    const second = service.saveDraft({ name: "Second Station" });
    const updated = service.saveDraft({
      draftId: first.draftId,
      expectedRevision: first.revision,
      name: "First Station Renamed",
    });

    const listed = service.listDrafts();
    expect(listed).toHaveLength(2);
    expect(new Set(listed.map((draft) => draft.draftId))).toEqual(new Set([first.draftId, second.draftId]));
    expect(listed.find((draft) => draft.draftId === first.draftId)).toEqual(updated);
    expect(new DesktopStationDriverAssistantService(join(root, "stations"), () => pythonPath).listDrafts()).toEqual(listed);

    const unsafeId = randomUUID();
    const drafts = join(root, "stations", ".drafts");
    if (!symlinksAllowed(drafts)) {
      expectSymlinkPlantingRefused(join(drafts, first.draftId), join(drafts, unsafeId));
      return;
    }
    symlinkSync(join(drafts, first.draftId), join(drafts, unsafeId));
    expect(() => service.listDrafts()).toThrow(/unsafe/i);
  });

  it("opens one durable resumable draft for an immutable imported Library Station", () => {
    const { root, service } = setup();
    const source = {
      schemaVersion: "qdevbot.station-assistant-import/1" as const,
      stationId: randomUUID(),
      stationProfileSha256: "a".repeat(64),
      importedAt: "2026-08-05T00:00:00.000Z",
      controlReadiness: "missing-safety" as const,
      instruments: [
        { name: "source_meter", driverType: "lab_drivers.SourceMeter" },
        { name: "magnet", driverType: "lab_drivers.Magnet" },
      ],
    };

    const opened = service.openImportedDraft({ name: "Imported lab", source });
    const reopened = service.openImportedDraft({ name: "Ignored retry name", source });
    expect(reopened).toEqual(opened);
    expect(opened).toMatchObject({
      revision: 1,
      name: "Imported lab",
      importSource: {
        stationId: source.stationId,
        stationProfileSha256: source.stationProfileSha256,
        instruments: [
          { name: "magnet", driverType: "lab_drivers.Magnet" },
          { name: "source_meter", driverType: "lab_drivers.SourceMeter" },
        ],
      },
    });
    expect(new DesktopStationDriverAssistantService(join(root, "stations"), () => pythonPath).getDraft(opened.draftId)).toEqual(opened);
    expect(service.listAudit(opened.draftId)).toEqual([
      expect.objectContaining({
        action: "draft.created",
        details: expect.objectContaining({ importedStationId: source.stationId, stationProfileSha256: source.stationProfileSha256 }),
      }),
    ]);

    expect(() => service.openImportedDraft({
      name: "Wrong source",
      source: { ...source, stationProfileSha256: "b".repeat(64) },
    })).not.toThrow();
    expect(service.listDrafts()).toHaveLength(2);
  });

  it("persists one adapter-owned profile candidate with independent CAS and restart-safe exact authority", async () => {
    const { root, service } = setup();
    const created = service.saveDraft({ name: "Durable candidate" });
    const staged = await service.stageDriverAttachment({
      draftId: created.draftId,
      expectedRevision: created.revision,
      target: { kind: "add" },
      ...driverMaterial("candidate_driver", "CandidateDriver"),
    });
    const reviewed = service.confirmDriverReview({
      draftId: created.draftId,
      expectedRevision: staged.draft.revision,
      attachmentId: staged.attachment.attachmentId,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: true,
    });
    const model = {
      schemaVersion: "qdevbot.station-yaml-builder/1" as const,
      instruments: [{
        name: "meter",
        driverRevisionId: staged.driver.driverRevisionId,
        address: "USB0::1::INSTR",
        init: [],
        parameters: [{ path: "voltage", label: "Voltage", unit: "V" }],
      }],
    };
    const controlDescriptor = {
      schemaVersion: "qdevbot.station-control/1" as const,
      health: { readbacks: [{ instrument: "meter", parameter: "voltage" }], identityQueries: [] },
      safetyProvider: {
        providerId: "reviewed-provider",
        providerRevision: "1".repeat(64),
        abortSummary: "Abort pending operations.",
        finalizationSummary: "Verify final voltage.",
        finalReadbacks: [{ instrument: "meter", parameter: "voltage" }],
        preserveStateSupported: false,
      },
    };
    const candidateService = service as unknown as {
      getProfileCandidate(draftId: string): { draft: unknown; candidate: any | null; stale: boolean };
      saveProfileCandidate(input: {
        draftId: string;
        expectedDraftRevision: number;
        expectedCandidateRevision: number | null;
        model: typeof model;
        controlDescriptor: typeof controlDescriptor | null;
      }): { draft: unknown; candidate: any };
    };

    expect(candidateService.getProfileCandidate(created.draftId)).toMatchObject({
      draft: { draftId: created.draftId, revision: reviewed.revision },
      candidate: null,
      stale: false,
    });
    const savedResult = candidateService.saveProfileCandidate({
      draftId: created.draftId,
      expectedDraftRevision: reviewed.revision,
      expectedCandidateRevision: null,
      model,
      controlDescriptor,
    });
    const saved = savedResult.candidate;
    expect(savedResult.draft).toMatchObject({ draftId: created.draftId, revision: reviewed.revision });
    expect(saved).toMatchObject({
      schemaVersion: "qdevbot.station-assistant-candidate/2",
      draftId: created.draftId,
      draftRevision: reviewed.revision,
      candidateRevision: 1,
      model,
      controlDescriptor,
      importAuthority: null,
    });
    expect(saved.candidateSha256).toMatch(/^[a-f0-9]{64}$/);

    const candidatePath = join(root, "stations", ".candidates", `${created.draftId}.json`);
    expectPrivateMode(candidatePath, 0o600);
    const restarted = new DesktopStationDriverAssistantService(join(root, "stations"), () => pythonPath) as unknown as {
      getProfileCandidate(draftId: string): { draft: unknown; candidate: unknown; stale: boolean };
    };
    expect(restarted.getProfileCandidate(created.draftId)).toEqual({ draft: reviewed, candidate: saved, stale: false });

    const changedModel = structuredClone(model);
    changedModel.instruments[0]!.address = "USB0::2::INSTR";
    const winner = candidateService.saveProfileCandidate({
      draftId: created.draftId,
      expectedDraftRevision: reviewed.revision,
      expectedCandidateRevision: saved.candidateRevision,
      model: changedModel,
      controlDescriptor,
    }).candidate;
    expect(winner.candidateRevision).toBe(2);
    const committedBytes = readFileSync(candidatePath, "utf8");
    expect(() => candidateService.saveProfileCandidate({
      draftId: created.draftId,
      expectedDraftRevision: reviewed.revision,
      expectedCandidateRevision: saved.candidateRevision,
      model,
      controlDescriptor,
    })).toThrow(/candidate changed|reload/i);
    expect(readFileSync(candidatePath, "utf8")).toBe(committedBytes);
    expect(service.getDraft(created.draftId).revision).toBe(reviewed.revision);

    const outside = join(root, "outside-candidate.json");
    writeFileSync(outside, "outside-sentinel\n", "utf8");
    rmSync(candidatePath);
    if (!symlinksAllowed(join(root, "stations", ".candidates"))) {
      expectSymlinkPlantingRefused(outside, candidatePath);
    } else {
      symlinkSync(outside, candidatePath);
      expect(() => candidateService.getProfileCandidate(created.draftId)).toThrow(/unavailable|unsafe/i);
      expect(() => candidateService.saveProfileCandidate({
        draftId: created.draftId,
        expectedDraftRevision: reviewed.revision,
        expectedCandidateRevision: winner.candidateRevision,
        model,
        controlDescriptor,
      })).toThrow(/unavailable|unsafe/i);
      expect(readFileSync(outside, "utf8")).toBe("outside-sentinel\n");
      expect(service.getDraft(created.draftId).revision).toBe(reviewed.revision);
      rmSync(candidatePath);
    }

    writeFileSync(candidatePath, committedBytes, { mode: 0o600 });
    makePrivateModeAccessibleToOthers(candidatePath, 0o644);
    expect(() => candidateService.getProfileCandidate(created.draftId)).toThrow(/unsafe|corrupt/i);

    rmSync(candidatePath);
    const hardlinkSource = join(root, "candidate-hardlink-source.json");
    writeFileSync(hardlinkSource, committedBytes, { mode: 0o600 });
    linkSync(hardlinkSource, candidatePath);
    expect(() => candidateService.getProfileCandidate(created.draftId)).toThrow(/unsafe|corrupt/i);

    rmSync(candidatePath);
    writeFileSync(candidatePath, Buffer.alloc(512 * 1024 + 1, 0x20), { mode: 0o600 });
    expect(() => candidateService.getProfileCandidate(created.draftId)).toThrow(/unsafe|corrupt/i);

    rmSync(candidatePath);
    writeFileSync(candidatePath, Buffer.from([0xc3, 0x28]), { mode: 0o600 });
    expect(() => candidateService.getProfileCandidate(created.draftId)).toThrow(/corrupt/i);

    rmSync(candidatePath);
    const corruptHash = JSON.parse(committedBytes) as { candidateSha256: string };
    corruptHash.candidateSha256 = "0".repeat(64);
    writeFileSync(candidatePath, `${JSON.stringify(corruptHash)}\n`, { mode: 0o600 });
    expect(() => candidateService.getProfileCandidate(created.draftId)).toThrow(/corrupt/i);

    rmSync(candidatePath);
    writeFileSync(candidatePath, committedBytes, { mode: 0o600 });
    const candidatesPath = join(root, "stations", ".candidates");
    const heldCandidatesPath = join(root, "held-candidates");
    const outsideCandidatesPath = join(root, "outside-candidates");
    mkdirSync(outsideCandidatesPath, { mode: 0o700 });
    writeFileSync(join(outsideCandidatesPath, "sentinel"), "outside-directory\n", { mode: 0o600 });
    renameSync(candidatesPath, heldCandidatesPath);
    if (!symlinksAllowed(root)) {
      expectSymlinkPlantingRefused(outsideCandidatesPath, candidatesPath);
      return;
    }
    symlinkSync(outsideCandidatesPath, candidatesPath);
    expect(() => candidateService.getProfileCandidate(created.draftId)).toThrow(/directory.*unsafe|directory.*unavailable/i);
    expect(() => candidateService.saveProfileCandidate({
      draftId: created.draftId,
      expectedDraftRevision: reviewed.revision,
      expectedCandidateRevision: winner.candidateRevision,
      model,
      controlDescriptor,
    })).toThrow(/directory.*unsafe|directory.*unavailable/i);
    expect(readdirSync(outsideCandidatesPath)).toEqual(["sentinel"]);
    expect(readFileSync(join(outsideCandidatesPath, "sentinel"), "utf8")).toBe("outside-directory\n");
  });

  it("keeps a profile candidate bound to its exact graph revision and rejects graph-drift writes without mutation", async () => {
    const { root, service } = setup();
    const created = service.saveDraft({ name: "Candidate graph CAS" });
    const staged = await service.stageDriverAttachment({
      draftId: created.draftId,
      expectedRevision: created.revision,
      target: { kind: "add" },
      ...driverMaterial("graph_candidate", "GraphCandidate"),
    });
    const reviewed = service.confirmDriverReview({
      draftId: created.draftId,
      expectedRevision: staged.draft.revision,
      attachmentId: staged.attachment.attachmentId,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: true,
    });
    const model = {
      schemaVersion: "qdevbot.station-yaml-builder/1" as const,
      instruments: [{
        name: "meter",
        driverRevisionId: staged.driver.driverRevisionId,
        init: [],
        parameters: [{ path: "voltage" }],
      }],
    };
    const candidateService = service as unknown as {
      getProfileCandidate(draftId: string): { draft: unknown; candidate: any | null; stale: boolean };
      saveProfileCandidate(input: {
        draftId: string;
        expectedDraftRevision: number;
        expectedCandidateRevision: number | null;
        model: typeof model;
        controlDescriptor: null;
      }): { draft: unknown; candidate: any };
    };
    const candidate = candidateService.saveProfileCandidate({
      draftId: created.draftId,
      expectedDraftRevision: reviewed.revision,
      expectedCandidateRevision: null,
      model,
      controlDescriptor: null,
    }).candidate;
    const candidatePath = join(root, "stations", ".candidates", `${created.draftId}.json`);
    const before = readFileSync(candidatePath, "utf8");
    const renamed = service.saveDraft({
      draftId: created.draftId,
      expectedRevision: reviewed.revision,
      name: "Candidate graph changed",
    });

    expect(candidateService.getProfileCandidate(created.draftId)).toMatchObject({
      draft: { revision: renamed.revision },
      candidate: { candidateRevision: candidate.candidateRevision, draftRevision: reviewed.revision },
      stale: true,
    });
    expect(() => candidateService.saveProfileCandidate({
      draftId: created.draftId,
      expectedDraftRevision: reviewed.revision,
      expectedCandidateRevision: candidate.candidateRevision,
      model,
      controlDescriptor: null,
    })).toThrow(/draft changed|reload/i);
    expect(readFileSync(candidatePath, "utf8")).toBe(before);
    expect(service.getDraft(created.draftId)).toEqual(renamed);
  });

  it("stages a content-addressed driver with device/SDK evidence using AST only", async () => {
    const { root, service } = setup();
    const draft = service.saveDraft({ name: "Reviewed Station" });
    const sideEffectPath = join(root, "must-not-exist.txt");
    const sourceWithSideEffect = [
      `open(${JSON.stringify(sideEffectPath)}, 'w').write('executed')`,
      "def nested_import():",
      "    import json",
      "class UnrelatedDriver:",
      "    def __init__(self):",
      "        self.add_parameter('must_not_leak')",
      source,
    ].join("\n");

    const staged = await service.stageDriver({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      sourceOrigin: "imported",
      sourceFileName: "reviewed_driver.py",
      source: sourceWithSideEffect,
      moduleName: "reviewed_driver",
      className: "ReviewedDriver",
      dependencies: ["qcodes==0.56.0", "pyvisa>=1.14"],
      evidence,
    });

    expect(existsSync(sideEffectPath)).toBe(false);
    expect(staged.draft).toMatchObject({ revision: 2, driverRevisionId: staged.driver.driverRevisionId });
    expect(staged.driver).toMatchObject({
      driverRevisionId: expect.stringMatching(/^[a-f0-9]{64}$/),
      sourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      evidence,
      staticScan: {
        userDriverCodeExecuted: false,
        entryPointFound: true,
        imports: ["json", "qcodes.instrument"],
        constructorState: "declared",
        keywordConstructorArguments: ["name", "address"],
        requiredKeywordConstructorArguments: ["name"],
        positionalOnlyConstructorArguments: [],
        requiredPositionalOnlyArguments: [],
        variadicPositional: false,
        variadicKeyword: true,
        parameterHints: ["voltage"],
        publicMethods: ["identify"],
        requiresRuntimeInstantiationForCapabilities: true,
      },
    });
    expect(service.getDriver(draft.draftId)?.source).toBe(sourceWithSideEffect);
    const objectPath = join(root, "stations", ".objects", "drivers", staged.driver.driverRevisionId);
    expectPrivateMode(objectPath, 0o700);
    expectPrivateMode(join(objectPath, "reviewed_driver.py"), 0o600);

    const repeated = await service.stageDriver({
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      sourceOrigin: "imported",
      sourceFileName: "reviewed_driver.py",
      source: sourceWithSideEffect,
      moduleName: "reviewed_driver",
      className: "ReviewedDriver",
      dependencies: ["pyvisa>=1.14", "qcodes==0.56.0"],
      evidence,
    });
    expect(repeated.draft.revision).toBe(staged.draft.revision);
    expect(repeated.driver.createdAt).toBe(staged.driver.createdAt);
  });

  it("isolates the AST worker from executable environment startup hooks and records exact constructor semantics", async () => {
    const { root } = setup();
    const environmentRoot = join(root, "scan-environment");
    execFileSync(pythonPath, ["-m", "venv", environmentRoot], { stdio: "ignore" });
    // Ask the environment where its own packages go. Reading `lib/pythonX.Y/`
    // is the POSIX spelling of a directory Windows keeps at `Lib\site-packages`,
    // so the scan below was planting its hook where nothing would import it.
    const environmentPython = pythonForEnvironment(environmentRoot, "venv");
    const sitePackages = execFileSync(
      environmentPython,
      ["-c", "import sysconfig; print(sysconfig.get_paths()['purelib'])"],
      { encoding: "utf8" },
    ).trim();
    mkdirSync(sitePackages, { recursive: true });
    const sideEffectPath = join(root, "environment-startup-hook-executed.txt");
    writeFileSync(
      join(sitePackages, "hostile-startup.pth"),
      `import pathlib; pathlib.Path(${JSON.stringify(sideEffectPath)}).write_text('executed')\n`,
      "utf8",
    );
    const service = new DesktopStationDriverAssistantService(join(root, "isolated-stations"), () => environmentPython);
    const draft = service.saveDraft({ name: "Isolated scan" });
    const constructorSource = [
      "class ReviewedDriver:",
      "    def __init__(instrument, serial, /, name, address, port=5025, *channels, timeout, terminator='\\n', **kwargs):",
      "        instrument.add_parameter('voltage')",
      "",
    ].join("\n");

    const staged = await service.stageDriver({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      sourceOrigin: "imported",
      sourceFileName: "reviewed_driver.py",
      source: constructorSource,
      moduleName: "reviewed_driver",
      className: "ReviewedDriver",
      dependencies: [],
      evidence,
    });

    expect(existsSync(sideEffectPath)).toBe(false);
    expect(staged.driver.staticScan).toMatchObject({
      constructorState: "declared",
      keywordConstructorArguments: ["name", "address", "port", "timeout", "terminator"],
      requiredKeywordConstructorArguments: ["name", "address", "timeout"],
      positionalOnlyConstructorArguments: ["serial"],
      requiredPositionalOnlyArguments: ["serial"],
      variadicPositional: true,
      variadicKeyword: true,
      userDriverCodeExecuted: false,
    });
  });

  it("distinguishes inherited constructor evidence from an explicit zero-argument constructor", async () => {
    const { service } = setup();
    const stage = async (name: string, driverSource: string) => {
      const draft = service.saveDraft({ name });
      return (await service.stageDriver({
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        sourceOrigin: "imported",
        sourceFileName: "reviewed_driver.py",
        source: driverSource,
        moduleName: "reviewed_driver",
        className: "ReviewedDriver",
        dependencies: [],
        evidence,
      })).driver.staticScan;
    };

    await expect(stage("Inherited constructor", "class ReviewedDriver:\n    pass\n")).resolves.toMatchObject({
      constructorState: "inherited-unknown",
      keywordConstructorArguments: [],
      requiredKeywordConstructorArguments: [],
      positionalOnlyConstructorArguments: [],
      requiredPositionalOnlyArguments: [],
      variadicPositional: false,
      variadicKeyword: false,
    });
    await expect(stage("Explicit constructor", "class ReviewedDriver:\n    def __init__(receiver):\n        pass\n")).resolves.toMatchObject({
      constructorState: "declared",
      keywordConstructorArguments: [],
      requiredKeywordConstructorArguments: [],
      positionalOnlyConstructorArguments: [],
      requiredPositionalOnlyArguments: [],
    });
    await expect(stage(
      "Duplicate constructor",
      "class ReviewedDriver:\n    def __init__(receiver):\n        pass\n    def __init__(instrument):\n        pass\n",
    )).rejects.toThrow(/declares __init__ more than once/i);
  });

  it("rejects an oversized manifest before attachment and leaves the draft readable", async () => {
    const { root, service } = setup();
    const draft = service.saveDraft({ name: "Bounded manifest" });
    const oversizedSource = [
      "class ReviewedDriver:",
      "    def __init__(self, name):",
      ...Array.from({ length: 2_600 }, (_, index) => `        self.add_parameter(${JSON.stringify(`p${index}_${"x".repeat(104)}`)})`),
      "",
    ].join("\n");
    expect(Buffer.byteLength(oversizedSource)).toBeLessThan(512 * 1024);

    await expect(service.stageDriver({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      sourceOrigin: "imported",
      sourceFileName: "reviewed_driver.py",
      source: oversizedSource,
      moduleName: "reviewed_driver",
      className: "ReviewedDriver",
      dependencies: [],
      evidence,
    })).rejects.toThrow(/manifest exceeds/i);

    expect(service.getDraft(draft.draftId)).toEqual(draft);
    expect(service.getDriver(draft.draftId)).toBeNull();
    expect(readdirSync(join(root, "stations", ".objects", "drivers"))).toEqual([]);
    expect(service.listAudit(draft.draftId).map((entry) => entry.action)).toEqual(["draft.created"]);
  });

  it("loads legacy scan-v1 evidence read-only and requires explicit re-staging", async () => {
    const { root, service } = setup();
    const draft = service.saveDraft({ name: "Legacy driver" });
    const sourceSha256 = createHash("sha256").update(source).digest("hex");
    const legacyScan = {
      userDriverCodeExecuted: false as const,
      entryPointFound: true,
      classNames: ["ReviewedDriver"],
      imports: ["qcodes.instrument"],
      constructorArguments: ["name", "address", "**kwargs"],
      parameterHints: ["voltage"],
      publicMethods: ["identify"],
      requiresRuntimeInstantiationForCapabilities: true as const,
    };
    const identity = {
      sourceOrigin: "imported",
      sourceFileName: "reviewed_driver.py",
      sourceSha256,
      moduleName: "reviewed_driver",
      className: "ReviewedDriver",
      dependencies: [],
      evidence,
    };
    const driverRevisionId = createHash("sha256").update(canonicalJson(identity)).digest("hex");
    const reviewPolicyRevision = "qdevbot.driver-review/1";
    const reviewedDigest = createHash("sha256").update(canonicalJson({
      driverRevisionId,
      sourceSha256,
      dependencies: [],
      evidence,
      staticScan: legacyScan,
      reviewPolicyRevision,
    })).digest("hex");
    const manifest = {
      driverRevisionId,
      ...identity,
      sourceSize: Buffer.byteLength(source),
      staticScan: legacyScan,
      reviewedDigest,
      reviewPolicyRevision,
      createdAt: new Date().toISOString(),
    };
    const objectPath = join(root, "stations", ".objects", "drivers", driverRevisionId);
    mkdirSync(objectPath, { recursive: true, mode: 0o700 });
    writeFileSync(join(objectPath, "reviewed_driver.py"), source, { encoding: "utf8", mode: 0o600 });
    const manifestPath = join(objectPath, "manifest.json");
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    const draftPath = join(root, "stations", ".drafts", draft.draftId, "draft.json");
    const attachedDraft = {
      draftId: draft.draftId,
      revision: 2,
      name: draft.name,
      driverRevisionId,
      createdAt: draft.createdAt,
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(draftPath, `${JSON.stringify(attachedDraft, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

    const legacyWire = readFileSync(draftPath, "utf8");
    const firstView = service.getDraft(draft.draftId);
    const secondView = service.getDraft(draft.draftId);
    expect(firstView).toMatchObject({
      schemaVersion: "qdevbot.station-assistant-draft/2",
      revision: 2,
      driverRevisionId,
      driverAttachments: [{ driverRevisionId, reviewStatus: "missing" }],
    });
    expect(secondView.driverAttachments[0]!.attachmentId).toBe(firstView.driverAttachments[0]!.attachmentId);
    expect(readFileSync(draftPath, "utf8")).toBe(legacyWire);
    const loaded = service.getDriver(draft.draftId)!;
    expect(loaded).toMatchObject({
      driverRevisionId,
      staticScanPolicyRevision: "qdevbot.driver-static-scan/1",
      requiresRestageForCapabilities: true,
    });
    expect(JSON.parse(readFileSync(manifestPath, "utf8"))).not.toHaveProperty("staticScanPolicyRevision");
    expect(() => service.confirmDriverReview({
      draftId: draft.draftId,
      expectedRevision: 2,
      driverRevisionId,
      sourceSha256,
      reviewedDigest,
      policyRevision: reviewPolicyRevision,
      confirmed: true,
    })).toThrow(/must be explicitly re-staged/i);

    const restaged = await service.stageDriver({
      draftId: draft.draftId,
      expectedRevision: 2,
      sourceOrigin: "imported",
      sourceFileName: "reviewed_driver.py",
      source,
      moduleName: "reviewed_driver",
      className: "ReviewedDriver",
      dependencies: [],
      evidence,
    });
    expect(restaged.driver.driverRevisionId).not.toBe(driverRevisionId);
    expect(restaged.driver).toMatchObject({
      staticScanPolicyRevision: "qdevbot.driver-static-scan/2",
      staticScanSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      requiresRestageForCapabilities: false,
    });
    expect(restaged.draft).toMatchObject({ revision: 3, driverRevisionId: restaged.driver.driverRevisionId });
    const migratedWire = JSON.parse(readFileSync(draftPath, "utf8"));
    expect(migratedWire).toMatchObject({
      schemaVersion: "qdevbot.station-assistant-draft/2",
      revision: 3,
      driverAttachments: [{ attachmentId: firstView.driverAttachments[0]!.attachmentId }],
    });
    expect(migratedWire).not.toHaveProperty("driverRevisionId");
  });

  it("requires an exact hash and explicit confirmation before recording source review", async () => {
    const { service } = setup();
    const draft = service.saveDraft({ name: "Review gate" });
    const staged = await service.stageDriver({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      sourceOrigin: "generated",
      sourceFileName: "reviewed_driver.py",
      source,
      moduleName: "reviewed_driver",
      className: "ReviewedDriver",
      dependencies: ["qcodes==0.56.0"],
      evidence,
    });

    expect(() => service.confirmDriverReview({
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: false,
    })).toThrow(/confirmation/i);
    for (const confirmed of [1, "yes"]) {
      expect(() => service.confirmDriverReview({
        draftId: draft.draftId,
        expectedRevision: staged.draft.revision,
        driverRevisionId: staged.driver.driverRevisionId,
        sourceSha256: staged.driver.sourceSha256,
        reviewedDigest: staged.driver.reviewedDigest,
        policyRevision: staged.driver.reviewPolicyRevision,
        confirmed: confirmed as unknown as boolean,
      })).toThrow(/confirmation/i);
    }
    expect(service.getDraft(draft.draftId).revision).toBe(staged.draft.revision);
    expect(service.getDraft(draft.draftId).driverReview).toBeUndefined();
    expect(() => service.confirmDriverReview({
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: "0".repeat(64),
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: true,
    })).toThrow(/changed after review/i);

    const reviewed = service.confirmDriverReview({
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: true,
    });
    expect(reviewed.driverReview).toMatchObject({
      reviewId: expect.any(String),
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmedAt: expect.any(String),
    });
  });

  it("invalidates review when a different immutable driver revision is staged", async () => {
    const { service } = setup();
    let draft = service.saveDraft({ name: "Revision invalidation" });
    const first = await service.stageDriver({
      draftId: draft.draftId, expectedRevision: draft.revision,
      sourceOrigin: "imported", sourceFileName: "reviewed_driver.py", source,
      moduleName: "reviewed_driver", className: "ReviewedDriver", dependencies: [], evidence,
    });
    draft = service.confirmDriverReview({
      draftId: draft.draftId, expectedRevision: first.draft.revision,
      driverRevisionId: first.driver.driverRevisionId, sourceSha256: first.driver.sourceSha256,
      reviewedDigest: first.driver.reviewedDigest, policyRevision: first.driver.reviewPolicyRevision, confirmed: true,
    });
    const second = await service.stageDriver({
      draftId: draft.draftId, expectedRevision: draft.revision,
      sourceOrigin: "imported", sourceFileName: "reviewed_driver.py", source: `${source}\n# revision 2\n`,
      moduleName: "reviewed_driver", className: "ReviewedDriver", dependencies: [], evidence,
    });

    expect(second.driver.driverRevisionId).not.toBe(first.driver.driverRevisionId);
    expect(second.draft.driverReview).toBeUndefined();
  });

  it("adds, reviews, replaces, lists, and detaches multiple driver attachments without cross-driver drift", async () => {
    const { service } = setup();
    let draft = service.saveDraft({ name: "Multi-driver Station" });
    const first = await service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: { kind: "add" },
      ...driverMaterial("source_driver", "SourceDriver"),
    });
    expect(first.draft).toMatchObject({
      revision: 2,
      driverRevisionId: first.driver.driverRevisionId,
      driverAttachments: [{
        attachmentId: first.attachment.attachmentId,
        driverRevisionId: first.driver.driverRevisionId,
        reviewStatus: "missing",
      }],
    });
    draft = service.confirmDriverReview({
      draftId: draft.draftId,
      expectedRevision: first.draft.revision,
      attachmentId: first.attachment.attachmentId,
      driverRevisionId: first.driver.driverRevisionId,
      sourceSha256: first.driver.sourceSha256,
      reviewedDigest: first.driver.reviewedDigest,
      policyRevision: first.driver.reviewPolicyRevision,
      confirmed: true,
    });
    const firstReviewId = draft.driverAttachments[0]!.driverReview!.reviewId;
    expect(draft.driverAttachments[0]).toMatchObject({
      attachmentId: first.attachment.attachmentId,
      reviewStatus: "confirmed",
      driverReview: {
        schemaVersion: "qdevbot.driver-review/2",
        draftId: draft.draftId,
        attachmentId: first.attachment.attachmentId,
      },
    });

    const second = await service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: { kind: "add" },
      ...driverMaterial("meter_driver", "MeterDriver", "self, name, port=5025", "reading"),
    });
    expect(second.draft.driverAttachments).toHaveLength(2);
    expect(second.draft.driverRevisionId).toBeUndefined();
    expect(second.draft.driverReview).toBeUndefined();
    expect(second.draft.driverAttachments[0]!.driverReview!.reviewId).toBe(firstReviewId);
    expect(() => service.getDriver(draft.draftId)).toThrow(/multiple drivers/i);
    expect(() => service.confirmDriverReview({
      draftId: draft.draftId,
      expectedRevision: second.draft.revision,
      driverRevisionId: second.driver.driverRevisionId,
      sourceSha256: second.driver.sourceSha256,
      reviewedDigest: second.driver.reviewedDigest,
      policyRevision: second.driver.reviewPolicyRevision,
      confirmed: true,
    })).toThrow(/explicit attachmentId/i);
    draft = service.confirmDriverReview({
      draftId: draft.draftId,
      expectedRevision: second.draft.revision,
      attachmentId: second.attachment.attachmentId,
      driverRevisionId: second.driver.driverRevisionId,
      sourceSha256: second.driver.sourceSha256,
      reviewedDigest: second.driver.reviewedDigest,
      policyRevision: second.driver.reviewPolicyRevision,
      confirmed: true,
    });

    const listed = service.listDriverAttachments(draft.draftId);
    expect(listed.attachments.map((entry) => [entry.attachment.attachmentId, entry.driver.driverRevisionId])).toEqual(
      draft.driverAttachments.map((attachment) => [attachment.attachmentId, attachment.driverRevisionId]),
    );
    listed.attachments[0]!.attachment.driverRevisionId = "f".repeat(64);
    expect(service.getDraft(draft.draftId).driverAttachments[0]!.driverRevisionId).toBe(first.driver.driverRevisionId);

    const replacement = await service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: {
        kind: "replace",
        attachmentId: second.attachment.attachmentId,
        expectedDriverRevisionId: second.driver.driverRevisionId,
      },
      ...driverMaterial("meter_driver", "MeterDriver", "self, name, port=5025, timeout=1", "reading"),
    });
    expect(replacement.attachment).toMatchObject({
      attachmentId: second.attachment.attachmentId,
      reviewStatus: "missing",
    });
    expect(replacement.attachment.driverRevisionId).not.toBe(second.driver.driverRevisionId);
    expect(replacement.draft.driverAttachments[0]!.driverReview!.reviewId).toBe(firstReviewId);

    expect(() => service.detachDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: replacement.draft.revision - 1,
      attachmentId: replacement.attachment.attachmentId,
      expectedDriverRevisionId: replacement.driver.driverRevisionId,
    })).toThrow(/changed/i);
    const detached = service.detachDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: replacement.draft.revision,
      attachmentId: replacement.attachment.attachmentId,
      expectedDriverRevisionId: replacement.driver.driverRevisionId,
    });
    expect(detached.driverAttachments).toHaveLength(1);
    expect(detached).toMatchObject({
      driverRevisionId: first.driver.driverRevisionId,
      driverReview: { reviewId: firstReviewId },
    });
    expect(service.listAudit(draft.draftId).map((entry) => entry.action)).toEqual([
      "draft.created",
      "driver.staged",
      "driver.review.confirmed",
      "driver.staged",
      "driver.review.confirmed",
      "driver.staged",
      "driver.detached",
    ]);
  });

  it("deduplicates explicit add and rejects replace duplication or module collisions without draft mutation", async () => {
    const { service } = setup();
    const draft = service.saveDraft({ name: "Attachment identity" });
    const first = await service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: { kind: "add" },
      ...driverMaterial("first_driver", "FirstDriver"),
    });
    const duplicate = await service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: first.draft.revision,
      target: { kind: "add" },
      ...driverMaterial("first_driver", "FirstDriver"),
    });
    expect(duplicate.draft.revision).toBe(first.draft.revision);
    expect(duplicate.attachment.attachmentId).toBe(first.attachment.attachmentId);

    await expect(service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: duplicate.draft.revision,
      target: { kind: "add" },
      ...driverMaterial("first_driver", "FirstDriver", "self, name, timeout=1"),
    })).rejects.toThrow(/same Python module name/i);
    expect(service.getDraft(draft.draftId).revision).toBe(first.draft.revision);

    const second = await service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: first.draft.revision,
      target: { kind: "add" },
      ...driverMaterial("second_driver", "SecondDriver"),
    });
    await expect(service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: second.draft.revision,
      target: {
        kind: "replace",
        attachmentId: second.attachment.attachmentId,
        expectedDriverRevisionId: second.driver.driverRevisionId,
      },
      ...driverMaterial("first_driver", "FirstDriver"),
    })).rejects.toThrow(/already attached/i);
    expect(service.getDraft(draft.draftId).driverAttachments).toHaveLength(2);
  });

  it("enforces the durable attachment capacity without blocking immutable reuse", async () => {
    const { service } = setup();
    let draft = service.saveDraft({ name: "Attachment capacity" });
    let first: Awaited<ReturnType<typeof service.stageDriverAttachment>> | undefined;
    for (let index = 0; index < 64; index += 1) {
      const staged = await service.stageDriverAttachment({
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        target: { kind: "add" },
        ...driverMaterial(`capacity_driver_${index}`, `CapacityDriver${index}`),
      });
      first ??= staged;
      draft = staged.draft;
    }
    expect(draft.driverAttachments).toHaveLength(64);

    const reused = await service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: { kind: "add" },
      ...driverMaterial("capacity_driver_0", "CapacityDriver0"),
    });
    expect(reused.draft.revision).toBe(draft.revision);
    expect(reused.attachment.attachmentId).toBe(first!.attachment.attachmentId);

    await expect(service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: { kind: "add" },
      ...driverMaterial("capacity_driver_64", "CapacityDriver64"),
    })).rejects.toThrow(/at most 64 driver attachments/i);
    expect(service.getDraft(draft.draftId).driverAttachments).toHaveLength(64);
  });

  it("binds review evidence to one draft attachment and rejects cross-draft transplantation", async () => {
    const { root, service } = setup();
    const firstDraft = service.saveDraft({ name: "Review owner one" });
    const secondDraft = service.saveDraft({ name: "Review owner two" });
    const material = driverMaterial("shared_driver", "SharedDriver");
    const first = await service.stageDriverAttachment({
      draftId: firstDraft.draftId, expectedRevision: firstDraft.revision, target: { kind: "add" }, ...material,
    });
    const second = await service.stageDriverAttachment({
      draftId: secondDraft.draftId, expectedRevision: secondDraft.revision, target: { kind: "add" }, ...material,
    });
    const reviewed = service.confirmDriverReview({
      draftId: firstDraft.draftId,
      expectedRevision: first.draft.revision,
      attachmentId: first.attachment.attachmentId,
      driverRevisionId: first.driver.driverRevisionId,
      sourceSha256: first.driver.sourceSha256,
      reviewedDigest: first.driver.reviewedDigest,
      policyRevision: first.driver.reviewPolicyRevision,
      confirmed: true,
    });
    const secondDraftPath = join(root, "stations", ".drafts", secondDraft.draftId, "draft.json");
    const forged = JSON.parse(readFileSync(secondDraftPath, "utf8"));
    forged.driverAttachments[0].reviewId = reviewed.driverAttachments[0]!.driverReview!.reviewId;
    writeFileSync(secondDraftPath, `${JSON.stringify(forged, null, 2)}\n`, "utf8");

    expect(() => service.getDraft(secondDraft.draftId)).toThrow(/no longer matches its attachment/i);
    expect(second.driver.driverRevisionId).toBe(first.driver.driverRevisionId);
  });

  it("resolves only attachment-bound reviewed-static capabilities with exact constructor semantics", async () => {
    const { service } = setup();
    let draft = service.saveDraft({ name: "Capability Station" });
    const staged = await service.stageDriverAttachment({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      target: { kind: "add" },
      ...driverMaterial(
        "capability_driver",
        "CapabilityDriver",
        "self, channel=0, /, name=None, address=None, port=5025, timeout=1, *, mode, label='source', **kwargs",
        "voltage",
      ),
    });
    expect(() => service.resolveReviewedStaticCapabilities({
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      driverRevisionIds: [staged.driver.driverRevisionId],
    })).toThrow(/review is required/i);
    draft = service.confirmDriverReview({
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      attachmentId: staged.attachment.attachmentId,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: true,
    });

    const first = service.resolveReviewedStaticCapabilities({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      driverRevisionIds: [staged.driver.driverRevisionId],
    });
    const second = service.resolveReviewedStaticCapabilities({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      driverRevisionIds: [staged.driver.driverRevisionId],
    });
    expect(first[0]).toMatchObject({
      attachment: { attachmentId: staged.attachment.attachmentId, reviewStatus: "confirmed" },
      review: {
        schemaVersion: "qdevbot.driver-review/2",
        draftId: draft.draftId,
        attachmentId: staged.attachment.attachmentId,
      },
      binding: {
        driverRevisionId: staged.driver.driverRevisionId,
        capabilityRevisionId: expect.stringMatching(/^[a-f0-9]{64}$/),
        moduleName: "capability_driver",
        className: "CapabilityDriver",
        allowedInitKeys: ["label", "mode", "timeout"],
        requiredInitKeys: ["mode"],
        allowsAddress: true,
        requiresAddress: false,
        allowsPort: true,
        requiresPort: false,
        allowedParameterPaths: ["voltage"],
        capabilityEvidence: "reviewed-static",
        runtimeVerified: false,
      },
    });
    expect(second[0]!.binding).toEqual(first[0]!.binding);
    expect(first[0]!.binding.allowedInitKeys).not.toContain("kwargs");

    const rejected = async (name: string, material: ReturnType<typeof driverMaterial>, pattern: RegExp) => {
      let candidateDraft = service.saveDraft({ name });
      const candidate = await service.stageDriverAttachment({
        draftId: candidateDraft.draftId,
        expectedRevision: candidateDraft.revision,
        target: { kind: "add" },
        ...material,
      });
      candidateDraft = service.confirmDriverReview({
        draftId: candidateDraft.draftId,
        expectedRevision: candidate.draft.revision,
        attachmentId: candidate.attachment.attachmentId,
        driverRevisionId: candidate.driver.driverRevisionId,
        sourceSha256: candidate.driver.sourceSha256,
        reviewedDigest: candidate.driver.reviewedDigest,
        policyRevision: candidate.driver.reviewPolicyRevision,
        confirmed: true,
      });
      expect(() => service.resolveReviewedStaticCapabilities({
        draftId: candidateDraft.draftId,
        expectedRevision: candidateDraft.revision,
        driverRevisionIds: [candidate.driver.driverRevisionId],
      })).toThrow(pattern);
    };
    await rejected("Inherited", {
      ...driverMaterial("inherited_driver", "InheritedDriver"),
      source: "class InheritedDriver:\n    pass\n",
    }, /inherited/i);
    await rejected("Required positional", driverMaterial(
      "positional_driver", "PositionalDriver", "self, serial, /, name", "reading",
    ), /required positional-only/i);
    await rejected("Missing name", driverMaterial(
      "kwargs_driver", "KwargsDriver", "self, **kwargs", "reading",
    ), /explicitly accept.*name/i);
  });

  it("binds revision identity to origin, entry point, dependencies, and normalized evidence", async () => {
    const { service } = setup();
    const twoClassSource = `${source}\nclass AlternateDriver(ReviewedDriver):\n    pass\n`;
    const stage = async (overrides: Partial<Parameters<typeof service.stageDriver>[0]> = {}) => {
      const draft = service.saveDraft({ name: `Identity ${Math.random()}` });
      return (await service.stageDriver({
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        sourceOrigin: "imported",
        sourceFileName: "reviewed_driver.py",
        source: twoClassSource,
        moduleName: "reviewed_driver",
        className: "ReviewedDriver",
        dependencies: ["qcodes==0.56.0", "pyvisa>=1.14"],
        evidence,
        ...overrides,
      })).driver.driverRevisionId;
    };
    const baseline = await stage();

    expect(await stage({ dependencies: ["pyvisa>=1.14", "qcodes==0.56.0"] })).toBe(baseline);
    expect(await stage({ source: `${twoClassSource}\n# source revision\n` })).not.toBe(baseline);
    expect(await stage({ sourceOrigin: "generated" })).not.toBe(baseline);
    expect(await stage({ className: "AlternateDriver" })).not.toBe(baseline);
    expect(await stage({ dependencies: ["qcodes==0.56.0"] })).not.toBe(baseline);
    expect(await stage({ evidence: { ...evidence, model: "QD-101" } })).not.toBe(baseline);
  });

  it("rejects syntax errors, missing entry points, credential-like evidence, and corrupt objects", async () => {
    const { root, service } = setup();
    let draft = service.saveDraft({ name: "Fail closed" });
    const base = {
      draftId: draft.draftId, expectedRevision: draft.revision,
      sourceOrigin: "labview-wrapper" as const, sourceFileName: "reviewed_driver.py",
      moduleName: "reviewed_driver", className: "ReviewedDriver", dependencies: [] as string[],
      evidence: { ...evidence, transport: "labview-wrapper" as const, resource: undefined },
    };
    await expect(service.stageDriver({ ...base, source: "class ReviewedDriver(:\n" })).rejects.toThrow(/SyntaxError/i);
    await expect(service.stageDriver({ ...base, source: "class DifferentDriver:\n    pass\n" })).rejects.toThrow(/exactly one/i);
    await expect(service.stageDriver({ ...base, source: `${source}\nclass ReviewedDriver:\n    pass\n` })).rejects.toThrow(/exactly one/i);
    await expect(service.stageDriver({
      ...base,
      source,
      evidence: { ...evidence, transport: "labview-wrapper", resource: undefined, manualReference: "https://user:secret@example.invalid/manual" },
    })).rejects.toThrow(/credentials/i);
    await expect(service.stageDriver({
      ...base,
      source,
      sourceOrigin: "imported",
      evidence: { ...evidence, resource: { ...evidence.resource, address: "tcp://user:secret@example.invalid:5025" } },
    })).rejects.toThrow(/credentials/i);
    await expect(service.stageDriver({
      ...base,
      source: `${source}\nAPI_KEY = "sk-do-not-persist"\n`,
    })).rejects.toThrow(/credential literals/i);

    const staged = await service.stageDriver({ ...base, source });
    draft = staged.draft;
    const objectSource = join(root, "stations", ".objects", "drivers", staged.driver.driverRevisionId, "reviewed_driver.py");
    writeFileSync(objectSource, `${readFileSync(objectSource, "utf8")}# corrupt\n`, "utf8");
    expect(() => service.getDriver(draft.draftId)).toThrow(/changed after staging/i);
  });

  it("rejects forged draft IDs, review references, review objects, and manifests", async () => {
    {
      const { root, service } = setup();
      const draft = service.saveDraft({ name: "Draft ID tamper" });
      const path = join(root, "stations", ".drafts", draft.draftId, "draft.json");
      writeFileSync(path, `${JSON.stringify({ ...draft, draftId: "00000000-0000-4000-8000-000000000000" })}\n`, "utf8");
      expect(() => service.getDraft(draft.draftId)).toThrow(/corrupt/i);
    }
    {
      const { root, service } = setup();
      const draft = service.saveDraft({ name: "Forged review" });
      await service.stageDriver({
        draftId: draft.draftId, expectedRevision: draft.revision,
        sourceOrigin: "imported", sourceFileName: "reviewed_driver.py", source,
        moduleName: "reviewed_driver", className: "ReviewedDriver", dependencies: [], evidence,
      });
      const path = join(root, "stations", ".drafts", draft.draftId, "draft.json");
      const forged = JSON.parse(readFileSync(path, "utf8"));
      forged.driverAttachments[0].reviewId = "00000000-0000-4000-8000-000000000000";
      writeFileSync(path, `${JSON.stringify(forged)}\n`, "utf8");
      expect(() => service.getDraft(draft.draftId)).toThrow(/immutable.*review/i);
    }
    {
      const { root, service } = setup();
      const draft = service.saveDraft({ name: "Review object tamper" });
      const staged = await service.stageDriver({
        draftId: draft.draftId, expectedRevision: draft.revision,
        sourceOrigin: "imported", sourceFileName: "reviewed_driver.py", source,
        moduleName: "reviewed_driver", className: "ReviewedDriver", dependencies: [], evidence,
      });
      const reviewed = service.confirmDriverReview({
        draftId: draft.draftId, expectedRevision: staged.draft.revision,
        driverRevisionId: staged.driver.driverRevisionId, sourceSha256: staged.driver.sourceSha256,
        reviewedDigest: staged.driver.reviewedDigest, policyRevision: staged.driver.reviewPolicyRevision, confirmed: true,
      });
      const reviewPath = join(root, "stations", ".objects", "reviews", `${reviewed.driverReview!.reviewId}.json`);
      writeFileSync(reviewPath, `${JSON.stringify({ ...reviewed.driverReview, reviewedDigest: "0".repeat(64) })}\n`, "utf8");
      expect(() => service.getDraft(draft.draftId)).toThrow(/no longer matches/i);
    }
    {
      const { root, service } = setup();
      const draft = service.saveDraft({ name: "Manifest tamper" });
      const staged = await service.stageDriver({
        draftId: draft.draftId, expectedRevision: draft.revision,
        sourceOrigin: "imported", sourceFileName: "reviewed_driver.py", source,
        moduleName: "reviewed_driver", className: "ReviewedDriver", dependencies: [], evidence,
      });
      const manifestPath = join(root, "stations", ".objects", "drivers", staged.driver.driverRevisionId, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.staticScan.parameterHints = ["forged"];
      manifest.staticScanSha256 = createHash("sha256").update(canonicalJson(manifest.staticScan)).digest("hex");
      manifest.reviewedDigest = createHash("sha256").update(canonicalJson({
        driverRevisionId: manifest.driverRevisionId,
        sourceSha256: manifest.sourceSha256,
        dependencies: manifest.dependencies,
        evidence: manifest.evidence,
        staticScan: manifest.staticScan,
        reviewPolicyRevision: manifest.reviewPolicyRevision,
      })).digest("hex");
      writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
      expect(() => service.getDriver(draft.draftId)).toThrow(/identity is corrupt/i);
    }
  });

  it("rejects mixed or duplicate fields in the persisted v2 attachment graph", async () => {
    {
      const { root, service } = setup();
      const draft = service.saveDraft({ name: "Unknown attachment field" });
      await service.stageDriver({
        draftId: draft.draftId, expectedRevision: draft.revision, ...driverMaterial("unknown_field_driver", "UnknownFieldDriver"),
      });
      const path = join(root, "stations", ".drafts", draft.draftId, "draft.json");
      const raw = JSON.parse(readFileSync(path, "utf8"));
      raw.driverAttachments[0].driverReview = { forged: true };
      writeFileSync(path, `${JSON.stringify(raw)}\n`, "utf8");
      expect(() => service.getDraft(draft.draftId)).toThrow(/attachment contains unknown fields/i);
    }
    {
      const { root, service } = setup();
      const draft = service.saveDraft({ name: "Duplicate attachment" });
      await service.stageDriver({
        draftId: draft.draftId, expectedRevision: draft.revision, ...driverMaterial("duplicate_driver", "DuplicateDriver"),
      });
      const path = join(root, "stations", ".drafts", draft.draftId, "draft.json");
      const raw = JSON.parse(readFileSync(path, "utf8"));
      raw.driverAttachments.push({ ...raw.driverAttachments[0], attachmentId: "66666666-6666-4666-8666-666666666666" });
      writeFileSync(path, `${JSON.stringify(raw)}\n`, "utf8");
      expect(() => service.getDraft(draft.draftId)).toThrow(/attachment is corrupt/i);
    }
    {
      const { root, service } = setup();
      const draft = service.saveDraft({ name: "Too many attachments" });
      const path = join(root, "stations", ".drafts", draft.draftId, "draft.json");
      const raw = JSON.parse(readFileSync(path, "utf8"));
      raw.driverAttachments = Array.from({ length: 65 }, (_, index) => ({
        attachmentId: randomUUID(),
        driverRevisionId: index.toString(16).padStart(64, "0"),
      }));
      writeFileSync(path, `${JSON.stringify(raw)}\n`, "utf8");
      expect(() => service.getDraft(draft.draftId)).toThrow(/attachments are corrupt/i);
    }
  });

  it("blocks live or malformed draft locks but safely reclaims a dead process lock", () => {
    const { root, service } = setup();
    const draft = service.saveDraft({ name: "Locked draft" });
    const lockPath = join(root, "stations", ".locks", `${draft.draftId}.lock`);
    writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, token: "other", acquiredAt: new Date().toISOString() })}\n`, "utf8");
    expect(() => service.saveDraft({ draftId: draft.draftId, expectedRevision: 1, name: "Contended" })).toThrow(/being modified/i);
    rmSync(lockPath);
    expect(service.getDraft(draft.draftId).revision).toBe(1);
    writeFileSync(lockPath, "", "utf8");
    expect(() => service.saveDraft({ draftId: draft.draftId, expectedRevision: 1, name: "Initializing lock" })).toThrow(/lock recovery/i);
    rmSync(lockPath);
    writeFileSync(lockPath, `${JSON.stringify({ pid: 2_147_483_647, token: "stale", acquiredAt: new Date(0).toISOString() })}\n`, "utf8");
    expect(() => service.saveDraft({ draftId: draft.draftId, expectedRevision: 1, name: "Still blocked" })).toThrow(/lock recovery/i);
    rmSync(lockPath);
    writeFileSync(lockPath, `${JSON.stringify({
      pid: 2_147_483_647,
      token: "77777777-7777-4777-8777-777777777777",
      acquiredAt: new Date(0).toISOString(),
    })}\n`, { encoding: "utf8", mode: 0o600 });
    expect(service.saveDraft({ draftId: draft.draftId, expectedRevision: 1, name: "Automatically recovered" }))
      .toMatchObject({ revision: 2 });
    expect(existsSync(lockPath)).toBe(false);
  });

  it("does not reclaim a dead lock with a non-private ACL", () => {
    const { root, service } = setup();
    const draft = service.saveDraft({ name: "Untrusted lock" });
    const lockPath = join(root, "stations", ".locks", `${draft.draftId}.lock`);
    writeFileSync(lockPath, `${JSON.stringify({ pid: 2_147_483_647, token: "88888888-8888-4888-8888-888888888888", acquiredAt: new Date(0).toISOString() })}\n`, { encoding: "utf8", mode: 0o600 });
    makePrivateModeAccessibleToOthers(lockPath, 0o644);
    expect(() => service.saveDraft({ draftId: draft.draftId, expectedRevision: 1, name: "Must remain blocked" })).toThrow(/lock recovery/i);
  });

  it("deduplicates the same content-addressed driver staged concurrently by different drafts", async () => {
    const { service } = setup();
    const first = service.saveDraft({ name: "Concurrent one" });
    const second = service.saveDraft({ name: "Concurrent two" });
    const input = {
      sourceOrigin: "imported" as const,
      sourceFileName: "reviewed_driver.py",
      source,
      moduleName: "reviewed_driver",
      className: "ReviewedDriver",
      dependencies: ["qcodes==0.56.0"],
      evidence,
    };
    const [firstResult, secondResult] = await Promise.all([
      service.stageDriver({ ...input, draftId: first.draftId, expectedRevision: first.revision }),
      service.stageDriver({ ...input, draftId: second.draftId, expectedRevision: second.revision }),
    ]);
    expect(secondResult.driver.driverRevisionId).toBe(firstResult.driver.driverRevisionId);
    expect(secondResult.driver.createdAt).toBe(firstResult.driver.createdAt);
    expect(service.getDriver(first.draftId)).toEqual(service.getDriver(second.draftId));
  });

  it("serializes concurrent attachment mutations so only one expected revision can commit", async () => {
    const { service } = setup();
    const draft = service.saveDraft({ name: "Concurrent attachment CAS" });
    const results = await Promise.allSettled([
      service.stageDriverAttachment({
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        target: { kind: "add" },
        ...driverMaterial("concurrent_one", "ConcurrentOne"),
      }),
      service.stageDriverAttachment({
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        target: { kind: "add" },
        ...driverMaterial("concurrent_two", "ConcurrentTwo"),
      }),
    ]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(service.getDraft(draft.draftId)).toMatchObject({ revision: 2, driverAttachments: [{}] });
    expect(service.listAudit(draft.draftId).map((entry) => entry.action)).toEqual(["draft.created", "driver.staged"]);
  });

  it("returns a committed revision and recovers its pending audit after an append failure", () => {
    const { root, service } = setup();
    const draft = service.saveDraft({ name: "Audit recovery" });
    const auditPath = join(root, "stations", ".audit", `${draft.draftId}.jsonl`);
    const transactionPath = join(root, "stations", ".transactions", `${draft.draftId}.json`);
    chmodSync(auditPath, 0o400);

    const committed = service.saveDraft({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      name: "Audit recovery committed",
    });
    expect(committed.revision).toBe(2);
    expect(existsSync(transactionPath)).toBe(true);

    chmodSync(auditPath, 0o600);
    expect(service.getDraft(draft.draftId)).toMatchObject({ revision: 2, name: "Audit recovery committed" });
    expect(existsSync(transactionPath)).toBe(false);
    expect(service.listAudit(draft.draftId).map((entry) => entry.action)).toEqual(["draft.created", "draft.saved"]);
  });

  it("recovers every durable draft/audit transaction state deterministically", () => {
    const buildTransaction = (
      draftId: string,
      previousRevision: number,
      next: ReturnType<DesktopStationDriverAssistantService["getDraft"]>,
      eventId: string,
    ) => ({
      version: 1,
      draftId,
      previousRevision,
      nextRevision: next.revision,
      nextDraftDigest: createHash("sha256").update(canonicalJson(next)).digest("hex"),
      auditEntry: {
        eventId,
        draftId,
        action: "draft.saved",
        occurredAt: new Date().toISOString(),
        details: { draftRevision: next.revision },
      },
    });

    {
      const { root, service } = setup();
      const previous = service.saveDraft({ name: "Committed pending audit" });
      const next = { ...previous, revision: 2, name: "Committed", updatedAt: new Date().toISOString() };
      const eventId = "11111111-1111-4111-8111-111111111111";
      const transaction = buildTransaction(previous.draftId, previous.revision, next, eventId);
      const draftPath = join(root, "stations", ".drafts", previous.draftId, "draft.json");
      const transactionPath = join(root, "stations", ".transactions", `${previous.draftId}.json`);
      writeFileSync(draftPath, `${JSON.stringify(next)}\n`, "utf8");
      writeFileSync(transactionPath, `${JSON.stringify(transaction)}\n`, "utf8");

      expect(service.getDraft(previous.draftId)).toMatchObject({ revision: 2, name: "Committed" });
      expect(service.listAudit(previous.draftId).filter((entry) => entry.eventId === eventId)).toHaveLength(1);
      expect(existsSync(transactionPath)).toBe(false);

      writeFileSync(transactionPath, `${JSON.stringify(transaction)}\n`, "utf8");
      expect(service.getDraft(previous.draftId).revision).toBe(2);
      expect(service.listAudit(previous.draftId).filter((entry) => entry.eventId === eventId)).toHaveLength(1);
      expect(existsSync(transactionPath)).toBe(false);
    }
    {
      const { root, service } = setup();
      const previous = service.saveDraft({ name: "Aborted before commit" });
      const next = { ...previous, revision: 2, name: "Never committed", updatedAt: new Date().toISOString() };
      const transactionPath = join(root, "stations", ".transactions", `${previous.draftId}.json`);
      writeFileSync(transactionPath, `${JSON.stringify(buildTransaction(
        previous.draftId, previous.revision, next, "22222222-2222-4222-8222-222222222222",
      ))}\n`, "utf8");

      expect(service.getDraft(previous.draftId)).toMatchObject({ revision: 1, name: "Aborted before commit" });
      expect(service.listAudit(previous.draftId).map((entry) => entry.action)).toEqual(["draft.created"]);
      expect(existsSync(transactionPath)).toBe(false);
    }
    {
      const { root, service } = setup();
      const previous = service.saveDraft({ name: "Mismatched commit" });
      const expectedNext = { ...previous, revision: 2, name: "Expected", updatedAt: new Date().toISOString() };
      const actualNext = { ...expectedNext, name: "Unexpected" };
      writeFileSync(join(root, "stations", ".drafts", previous.draftId, "draft.json"), `${JSON.stringify(actualNext)}\n`, "utf8");
      const transactionPath = join(root, "stations", ".transactions", `${previous.draftId}.json`);
      writeFileSync(transactionPath, `${JSON.stringify(buildTransaction(
        previous.draftId, previous.revision, expectedNext, "33333333-3333-4333-8333-333333333333",
      ))}\n`, "utf8");

      expect(() => service.getDraft(previous.draftId)).toThrow(/does not match durable state/i);
      expect(existsSync(transactionPath)).toBe(true);
    }
    {
      const { root, service } = setup();
      const previous = service.saveDraft({ name: "Partial append recovery" });
      const next = { ...previous, revision: 2, name: "Committed with partial audit", updatedAt: new Date().toISOString() };
      const eventId = "44444444-4444-4444-8444-444444444444";
      writeFileSync(join(root, "stations", ".drafts", previous.draftId, "draft.json"), `${JSON.stringify(next)}\n`, "utf8");
      const transactionPath = join(root, "stations", ".transactions", `${previous.draftId}.json`);
      writeFileSync(transactionPath, `${JSON.stringify(buildTransaction(previous.draftId, previous.revision, next, eventId))}\n`, "utf8");
      const auditPath = join(root, "stations", ".audit", `${previous.draftId}.jsonl`);
      writeFileSync(auditPath, `${readFileSync(auditPath, "utf8")}{\"eventId\":\"${eventId}`, "utf8");

      expect(service.getDraft(previous.draftId).revision).toBe(2);
      expect(service.listAudit(previous.draftId).filter((entry) => entry.eventId === eventId)).toHaveLength(1);
      expect(existsSync(transactionPath)).toBe(false);
      expect(readFileSync(auditPath, "utf8").endsWith("\n")).toBe(true);
    }
    {
      const { root, service } = setup();
      const draft = service.saveDraft({ name: "Partial audit tail" });
      const auditPath = join(root, "stations", ".audit", `${draft.draftId}.jsonl`);
      writeFileSync(auditPath, `${readFileSync(auditPath, "utf8")}{\"partial\":`, "utf8");
      expect(() => service.listAudit(draft.draftId)).toThrow(/audit ledger is corrupt/i);
    }
  });

  it("recovers a pending legacy-v1 transaction against its original wire digest before normalization", () => {
    const { root, service } = setup();
    const initial = service.saveDraft({ name: "Legacy transaction" });
    const legacyNext = {
      draftId: initial.draftId,
      revision: 2,
      name: "Legacy transaction committed",
      createdAt: initial.createdAt,
      updatedAt: new Date().toISOString(),
    };
    const eventId = "55555555-5555-4555-8555-555555555555";
    const transaction = {
      version: 1,
      draftId: initial.draftId,
      previousRevision: 1,
      nextRevision: 2,
      nextDraftDigest: createHash("sha256").update(canonicalJson(legacyNext)).digest("hex"),
      auditEntry: {
        eventId,
        draftId: initial.draftId,
        action: "draft.saved",
        occurredAt: new Date().toISOString(),
        details: { draftRevision: 2 },
      },
    };
    const draftPath = join(root, "stations", ".drafts", initial.draftId, "draft.json");
    const transactionPath = join(root, "stations", ".transactions", `${initial.draftId}.json`);
    writeFileSync(draftPath, `${JSON.stringify(legacyNext, null, 2)}\n`, "utf8");
    writeFileSync(transactionPath, `${JSON.stringify(transaction, null, 2)}\n`, "utf8");

    expect(service.getDraft(initial.draftId)).toMatchObject({
      schemaVersion: "qdevbot.station-assistant-draft/2",
      revision: 2,
      name: "Legacy transaction committed",
      driverAttachments: [],
    });
    expect(existsSync(transactionPath)).toBe(false);
    expect(service.listAudit(initial.draftId).filter((entry) => entry.eventId === eventId)).toHaveLength(1);
    expect(JSON.parse(readFileSync(draftPath, "utf8"))).not.toHaveProperty("schemaVersion");
  });

  it("persists a source-free Station-owned audit ledger outside any Project", async () => {
    const { root, service } = setup();
    let draft = service.saveDraft({ name: "Audited Station" });
    const staged = await service.stageDriver({
      draftId: draft.draftId, expectedRevision: draft.revision,
      sourceOrigin: "imported", sourceFileName: "reviewed_driver.py", source,
      moduleName: "reviewed_driver", className: "ReviewedDriver", dependencies: [], evidence,
    });
    draft = service.confirmDriverReview({
      draftId: draft.draftId, expectedRevision: staged.draft.revision,
      driverRevisionId: staged.driver.driverRevisionId, sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest, policyRevision: staged.driver.reviewPolicyRevision, confirmed: true,
    });
    service.saveDraft({ draftId: draft.draftId, expectedRevision: draft.revision, name: "Audited Station renamed" });
    const entries = service.listAudit(draft.draftId);
    expect(entries.map((entry) => entry.action)).toEqual([
      "draft.created", "driver.staged", "driver.review.confirmed", "draft.saved",
    ]);
    const ledger = readFileSync(join(root, "stations", ".audit", `${draft.draftId}.jsonl`), "utf8");
    expect(ledger).not.toContain(source);
    expect(ledger).not.toContain(evidence.manufacturer);
    expect(ledger).not.toMatch(/credential|password|secret/i);
    expectPrivateMode(join(root, "stations", ".audit", `${draft.draftId}.jsonl`), 0o600);
  });
});
