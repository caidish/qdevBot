import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopStationDriverAssistantService } from "../../src/desktop/station-driver-assistant-service.js";

const roots: string[] = [];
const pythonPath = join(homedir(), "anaconda3", "envs", "instrMCPdev", "bin", "python");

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
  return { root, service: new DesktopStationDriverAssistantService(join(root, "stations"), () => pythonPath) };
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

describe("DesktopStationDriverAssistantService", () => {
  it("creates a private durable draft and rejects stale optimistic revisions", () => {
    const { root, service } = setup();
    const created = service.saveDraft({ name: "  Cryostat Station  " });

    expect(created).toMatchObject({ name: "Cryostat Station", revision: 1 });
    expect(statSync(join(root, "stations")).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, "stations", ".drafts", created.draftId, "draft.json")).mode & 0o777).toBe(0o600);
    expect(service.saveDraft({ draftId: created.draftId, expectedRevision: 1, name: "Renamed" }).revision).toBe(2);
    expect(() => service.saveDraft({ draftId: created.draftId, expectedRevision: 1, name: "Stale" })).toThrow(/changed/i);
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
    expect(statSync(objectPath).mode & 0o777).toBe(0o700);
    expect(statSync(join(objectPath, "reviewed_driver.py")).mode & 0o777).toBe(0o600);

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
    const pythonLibrary = readdirSync(join(environmentRoot, "lib")).find((entry) => entry.startsWith("python"));
    expect(pythonLibrary).toBeTruthy();
    const sitePackages = join(environmentRoot, "lib", pythonLibrary!, "site-packages");
    mkdirSync(sitePackages, { recursive: true });
    const sideEffectPath = join(root, "environment-startup-hook-executed.txt");
    writeFileSync(
      join(sitePackages, "hostile-startup.pth"),
      `import pathlib; pathlib.Path(${JSON.stringify(sideEffectPath)}).write_text('executed')\n`,
      "utf8",
    );
    const service = new DesktopStationDriverAssistantService(join(root, "isolated-stations"), () => join(environmentRoot, "bin", "python"));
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
    const attachedDraft = { ...draft, revision: 2, driverRevisionId, updatedAt: new Date().toISOString() };
    writeFileSync(draftPath, `${JSON.stringify(attachedDraft, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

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
      const staged = await service.stageDriver({
        draftId: draft.draftId, expectedRevision: draft.revision,
        sourceOrigin: "imported", sourceFileName: "reviewed_driver.py", source,
        moduleName: "reviewed_driver", className: "ReviewedDriver", dependencies: [], evidence,
      });
      const path = join(root, "stations", ".drafts", draft.draftId, "draft.json");
      const forged = {
        ...staged.draft,
        driverReview: {
          reviewId: "00000000-0000-4000-8000-000000000000",
          driverRevisionId: staged.driver.driverRevisionId,
          sourceSha256: staged.driver.sourceSha256,
          reviewedDigest: staged.driver.reviewedDigest,
          policyRevision: staged.driver.reviewPolicyRevision,
          confirmed: true,
          reviewer: "local-user",
          confirmedAt: new Date().toISOString(),
        },
      };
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
      expect(() => service.getDraft(draft.draftId)).toThrow(/does not match/i);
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

  it("fails closed on every existing cross-process draft lock without unsafe stale reclamation", () => {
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
    expect(service.getDraft(draft.draftId).revision).toBe(1);
    expect(service.saveDraft({ draftId: draft.draftId, expectedRevision: 1, name: "Manually recovered" })).toMatchObject({ revision: 2 });
    expect(existsSync(lockPath)).toBe(false);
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
    expect(statSync(join(root, "stations", ".audit", `${draft.draftId}.jsonl`)).mode & 0o777).toBe(0o600);
  });
});
