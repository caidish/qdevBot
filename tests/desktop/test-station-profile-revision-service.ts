import { createHash, createHmac, randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type {
  DesktopRuntimeFingerprint,
  DesktopStationControlDescriptorV1,
  DesktopStationDraftValidation,
} from "../../src/desktop/contract.js";
import { DesktopStationDriverAssistantService } from "../../src/desktop/station-driver-assistant-service.js";
import { DesktopStationProfileRevisionService } from "../../src/desktop/station-profile-revision-service.js";
import type { DesktopStationDriverParameterCapability } from "../../src/desktop/station-driver-capability-service.js";
import type { DesktopStructuredStationV1 } from "../../src/desktop/station-yaml-builder-service.js";
import {
  DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
  DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
} from "../../src/desktop/declarative-station-safety.js";
import { suitePython } from "./suite-python.js";
import { expectPrivateMode, expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];
const pythonPath = suitePython();

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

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

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function fingerprint(
  createdAt: string,
  dependencyInputs: string[] = [],
  suffix = "",
  kind: "managed" | "conda" = "conda",
): DesktopRuntimeFingerprint {
  const releaseRoot = kind === "managed"
    ? `/controlled/runtime/releases/runtime${suffix || "-initial"}`
    : "/controlled/runtime";
  const identity = {
    schemaVersion: "qdevbot.runtime-fingerprint/1" as const,
    environment: kind === "managed"
      ? { kind, path: "/controlled/runtime/managed", pythonPath: "/controlled/runtime/managed/bin/python" }
      : { kind, path: "/controlled/runtime", pythonPath: "/controlled/runtime/bin/python" },
    python: {
      executableRealPath: `${releaseRoot}/bin/python`,
      executableSha256: hash(`python${suffix}`),
      prefixRealPath: releaseRoot,
      basePrefixRealPath: releaseRoot,
      basePackagesIncluded: false,
      sitePackagesRealPaths: [`${releaseRoot}/lib/python3.12/site-packages`],
      siteStartup: {
        policy: "hashed-not-executed-v1" as const,
        targetsAttested: false as const,
        sha256: hash("startup"),
        pthFileCount: 0,
        executablePthFileCount: 0,
      },
      version: "3.12.8",
      implementation: "CPython",
      platform: "macOS-15",
      machine: "arm64",
    },
    packages: { qcodes: "0.56.0" },
    packageArtifacts: {},
    qcodesSchema: { path: `${releaseRoot}/qcodes/station.schema.json`, sha256: hash("qcodes-schema") },
    dependencies: dependencyInputs.map((requirement) => ({
      requirement,
      distribution: requirement.split(/[<>=!~]/, 1)[0]!.toLowerCase(),
      installedVersion: "1.0.0",
      markerApplies: true,
      satisfied: true,
    })),
  };
  return { ...identity, fingerprintHash: hash(canonicalJson(identity)), createdAt };
}

const evidence = {
  manufacturer: "Example Instruments",
  model: "REV-1",
  transport: "visa" as const,
  manualReference: "https://docs.example.invalid/rev-1",
};

interface FixtureHooks {
  afterValidate?: () => void;
  runtimeSuffix?: () => string;
  fault?: (stage:
    | "before-revision-reference-commit-check"
    | "after-revision-reference-link"
    | "after-revision-publish"
  ) => void;
  validatorReadiness?: DesktopStationDraftValidation["controlReadiness"];
  validationExecutableSuffix?: () => string;
  reviewedParameterCapability?: boolean;
  reviewedParameterValidator?: DesktopStationDriverParameterCapability["validator"];
  runtimeKind?: "managed" | "conda";
}

async function setup(hooks: FixtureHooks = {}) {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-station-revision-"));
  roots.push(root);
  const storagePath = join(root, "stations");
  const assistant = new DesktopStationDriverAssistantService(storagePath, () => pythonPath);
  let draft = assistant.saveDraft({ name: "Revision Station" });
  const source = [
    `open(${JSON.stringify(join(root, "candidate-executed.txt"))}, 'w').write('executed')`,
    "class RevisionDriver:",
    "    def __init__(self, name, address=None, timeout=1):",
    "        self.add_parameter('voltage')",
    "",
  ].join("\n");
  const staged = await assistant.stageDriverAttachment({
    draftId: draft.draftId,
    expectedRevision: draft.revision,
    target: { kind: "add" },
    sourceOrigin: "imported",
    sourceFileName: "revision_driver.py",
    source,
    moduleName: "revision_driver",
    className: "RevisionDriver",
    dependencies: ["example-sdk==1.0.0"],
    evidence,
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
  const model: DesktopStructuredStationV1 = {
    schemaVersion: "qdevbot.station-yaml-builder/1",
    instruments: [{
      name: "meter",
      driverRevisionId: staged.driver.driverRevisionId,
      address: "USB0::1::INSTR",
      init: [{ name: "timeout", value: { kind: "number", value: 2 } }],
      parameters: [{ path: "voltage", label: "Voltage", unit: "V" }],
    }],
  };
  assistant.saveProfileCandidate({
    draftId: draft.draftId,
    expectedDraftRevision: draft.revision,
    expectedCandidateRevision: null,
    model,
    controlDescriptor: null,
  });
  let now = new Date("2026-07-29T12:00:00.000Z");
  let tokenCounter = 0;
  const fingerprintCalls: string[][] = [];
  const validationPythonPaths: string[] = [];
  const runtime = {
    fingerprint(dependencies: string[] = []) {
      fingerprintCalls.push([...dependencies]);
      return fingerprint(now.toISOString(), dependencies, hooks.runtimeSuffix?.() ?? "", hooks.runtimeKind);
    },
    isPackagedManagedRuntime(value: DesktopRuntimeFingerprint) {
      return hooks.runtimeKind === "managed" && value.environment.kind === "managed";
    },
  };
  const validator = {
    async validate(
      input: { name: string; stationYaml: string; controlDescriptorJson?: string },
      pinnedRuntime?: string | { pythonPath: string; executableRealPath: string; executableSha256: string },
    ): Promise<DesktopStationDraftValidation> {
      validationPythonPaths.push(typeof pinnedRuntime === "string" ? pinnedRuntime : pinnedRuntime?.pythonPath ?? "");
      hooks.afterValidate?.();
      const fp = fingerprint(
        now.toISOString(), ["example-sdk==1.0.0"], hooks.runtimeSuffix?.() ?? "", hooks.runtimeKind,
      );
      const validatorFp = fingerprint(
        now.toISOString(),
        ["example-sdk==1.0.0"],
        hooks.validationExecutableSuffix?.() ?? hooks.runtimeSuffix?.() ?? "",
        hooks.runtimeKind,
      );
      return {
        importable: true,
        controlReady: false,
        controlReadiness: hooks.validatorReadiness ?? (input.controlDescriptorJson ? "driver-unverified" : "missing-safety"),
        validatedHash: hash(`${input.name}\0${input.stationYaml}\0${input.controlDescriptorJson ?? "missing"}`),
        stationName: input.name,
        instruments: [{ name: "meter", driverType: "revision_driver.RevisionDriver", driverImportStatus: "not-probed" }],
        issues: input.controlDescriptorJson ? [] : [{ severity: "warning", code: "CONTROL_DESCRIPTOR_MISSING", path: "$.controlDescriptor", message: "missing" }],
        userDriverCodeExecuted: false,
        source: {
          sourceKind: "bundled-fallback",
          repositoryPath: "bundled:instrMCP",
          repositoryRef: "origin/main",
          revision: "1".repeat(40),
          stationExamplePath: "examples/station.yaml",
          stationExampleHash: hash("example"),
          qcodesVersion: "0.56.0",
          qcodesSchemaPath: fp.qcodesSchema.path,
          qcodesSchemaHash: fp.qcodesSchema.sha256,
          pythonExecutableRealPath: validatorFp.python.executableRealPath,
          pythonExecutableSha256: validatorFp.python.executableSha256,
        },
      };
    },
    parseValidatedControlDescriptor(input: { controlDescriptorJson?: string }): DesktopStationControlDescriptorV1 | undefined {
      return input.controlDescriptorJson ? JSON.parse(input.controlDescriptorJson) as DesktopStationControlDescriptorV1 : undefined;
    },
  };
  const serviceOptions = {
    storagePath,
    driverAssistant: assistant,
    stationDraftService: validator,
    runtimeEnvironmentService: runtime,
    ...(hooks.reviewedParameterCapability ? {
      driverCapabilityService: {
        findReviewedParameterCapability: (input: { instrumentName: string }) => ({
          inventory: {
            instrumentName: input.instrumentName,
            inventoryId: hash(`inventory:${input.instrumentName}`),
            parameters: [{
              path: "voltage",
              gettable: true,
              settable: true,
              ...(hooks.reviewedParameterValidator ? { validator: hooks.reviewedParameterValidator } : {}),
            }],
          },
          review: {
            reviewId: "00000000-0000-4000-8000-000000000001",
            reviewedParameterPathsSha256: hash(canonicalJson(["voltage"])),
            allowedParameterPaths: ["voltage"],
          },
        }) as never,
        findReviewedInstalledPackageParameterCapability: () => null,
      },
    } : {}),
    now: () => new Date(now),
    randomTokenBytes: () => Buffer.alloc(32, ++tokenCounter),
    faultInjector: hooks.fault,
  };
  const service = new DesktopStationProfileRevisionService(serviceOptions);
  return {
    root,
    storagePath,
    assistant,
    service,
    createService() { return new DesktopStationProfileRevisionService(serviceOptions); },
    draft,
    staged,
    source,
    model,
    saveCandidate(
      candidateModel: DesktopStructuredStationV1 = model,
      controlDescriptor: DesktopStationControlDescriptorV1 | null = null,
      targetDraft = assistant.getDraft(draft.draftId),
    ) {
      const current = assistant.getProfileCandidate(targetDraft.draftId).candidate;
      return assistant.saveProfileCandidate({
        draftId: targetDraft.draftId,
        expectedDraftRevision: targetDraft.revision,
        expectedCandidateRevision: current?.candidateRevision ?? null,
        model: candidateModel,
        controlDescriptor,
      }).candidate;
    },
    fingerprintCalls,
    validationPythonPaths,
    setNow(value: string) { now = new Date(value); },
  };
}

function allFileContents(root: string): string[] {
  const values: string[] = [];
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      const status = lstatSync(child);
      if (status.isDirectory()) walk(child);
      else if (status.isFile()) values.push(readFileSync(child, "utf8"));
    }
  };
  walk(root);
  return values;
}

function committedRevisionIds(storagePath: string): string[] {
  return readdirSync(join(storagePath, ".station-revision-refs"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.replace(/\.json$/, ""))
    .sort();
}

function revisionRoot(storagePath: string, stationRevisionId: string): string {
  const reference = JSON.parse(readFileSync(join(storagePath, ".station-revision-refs", `${stationRevisionId}.json`), "utf8"));
  return join(storagePath, ".objects", "station-revision-bundles", reference.payload.bundleName);
}

function rewriteSignedToken(
  storagePath: string,
  validationToken: string,
  mutate: (payload: Record<string, unknown>) => void,
): void {
  const tokenHash = hash(`qdevbot.station-preview-token/1\0${validationToken}`);
  const tokenPath = join(storagePath, ".preview-tokens", `${tokenHash}.json`);
  const envelope = JSON.parse(readFileSync(tokenPath, "utf8")) as {
    payload: Record<string, unknown>;
    recordMac: string;
  };
  mutate(envelope.payload);
  const hostKey = Buffer.from(readFileSync(join(storagePath, ".station-revision-auth-key"), "utf8").trim(), "hex");
  envelope.recordMac = createHmac("sha256", hostKey)
    .update(`qdevbot.station-revision-auth/1\0qdevbot.station-preview-token/1\0${canonicalJson(envelope.payload)}`)
    .digest("hex");
  writeFileSync(tokenPath, `${JSON.stringify(envelope, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(tokenPath, 0o600);
}

describe("DesktopStationProfileRevisionService", () => {
  it("issues a private HMAC-bound preview and commits a self-contained immutable revision without executing driver code", async () => {
    const fixture = await setup();
    const preview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });

    expect(preview).toMatchObject({
      validationToken: expect.stringMatching(/^qdstp1_[A-Za-z0-9_-]{43}$/),
      tokenExpiresAt: "2026-07-29T12:15:00.000Z",
      proposedStationRevisionId: expect.stringMatching(/^[a-f0-9]{64}$/),
      draft: { draftId: fixture.draft.draftId, revision: fixture.draft.revision, name: "Revision Station" },
      readiness: { importable: true, driverVerification: "reviewed-static-only", runtimeDriverVerified: false, controlReady: false, controlReadiness: "missing-safety" },
      executionEvidence: { candidateSourceExecuted: false, driverImported: false, instrumentInstantiated: false, deviceCommandSent: false },
    });
    expect(preview.driverBindings[0]).toMatchObject({
      attachmentId: fixture.staged.attachment.attachmentId,
      dependencies: ["example-sdk==1.0.0"],
    });
    expect(fixture.fingerprintCalls).toEqual([
      ["example-sdk==1.0.0"],
      ["example-sdk==1.0.0"],
      ["example-sdk==1.0.0"],
    ]);
    expect(fixture.validationPythonPaths).toEqual(["/controlled/runtime/bin/python"]);
    expect(existsSync(join(fixture.root, "candidate-executed.txt"))).toBe(false);

    const rawToken = preview.validationToken!;
    expect(allFileContents(fixture.storagePath).some((contents) => contents.includes(rawToken))).toBe(false);
    const tokenFiles = readdirSync(join(fixture.storagePath, ".preview-tokens"));
    expect(tokenFiles).toHaveLength(1);
    const tokenPath = join(fixture.storagePath, ".preview-tokens", tokenFiles[0]!);
    expectPrivateMode(tokenPath, 0o600);
    expect(readFileSync(tokenPath, "utf8")).toContain("recordMac");

    const revision = await fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: rawToken,
    });
    expect(revision.stationRevisionId).toBe(preview.proposedStationRevisionId);
    expect(revision.controlReadiness).toBe("missing-safety");
    expect(JSON.stringify(revision)).not.toContain(rawToken);
    expect(fixture.service.getRevision(revision.stationRevisionId)).toEqual(revision);
    expect(fixture.service.getVerifiedCommittedRevisionBundle(revision.stationRevisionId)).toMatchObject({
      revision,
      stationYaml: preview.stationYaml,
      normalizedModel: preview.normalizedModel,
      drivers: [{ source: expect.stringContaining("class RevisionDriver") }],
    });
    const revisionPath = revisionRoot(fixture.storagePath, revision.stationRevisionId);
    expectPrivateMode(revisionPath, 0o700);
    expectPrivateMode(join(revisionPath, "station.yaml"), 0o600);
    expectPrivateMode(join(fixture.storagePath, ".station-revision-auth-key"), 0o600);
    expectPrivateMode(join(fixture.storagePath, ".station-revision-receipts", `${revision.stationRevisionId}.json`), 0o600);
    expect(allFileContents(revisionPath).some((contents) => contents.includes(rawToken))).toBe(false);
    expect(allFileContents(fixture.storagePath).some((contents) => contents.includes(rawToken))).toBe(false);
    expect(existsSync(join(fixture.root, "candidate-executed.txt"))).toBe(false);
  });

  it("produces unique bearer tokens for the same deterministic revision and safely deduplicates both commits", async () => {
    const fixture = await setup();
    const request = { draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision };
    const first = await fixture.service.preview(request);
    const second = await fixture.service.preview(request);
    expect(second.validationToken).not.toBe(first.validationToken);
    expect(second.proposedStationRevisionId).toBe(first.proposedStationRevisionId);

    const [firstRevision, secondRevision] = await Promise.all([
      fixture.service.commit({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision, validationToken: first.validationToken! }),
      fixture.service.commit({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision, validationToken: second.validationToken! }),
    ]);
    expect(secondRevision).toEqual(firstRevision);
    expect(committedRevisionIds(fixture.storagePath)).toEqual([firstRevision.stationRevisionId]);

    const sameToken = await fixture.service.preview(request);
    const sameRequest = { draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision, validationToken: sameToken.validationToken! };
    const [sameFirst, sameSecond] = await Promise.all([
      fixture.service.commit(sameRequest),
      fixture.service.commit(sameRequest),
    ]);
    expect(sameSecond).toEqual(sameFirst);
  });

  it("rejects token forgery, cross-draft use, expiry, payload injection, and HMAC-invalid record tampering", async () => {
    const fixture = await setup();
    const preview = await fixture.service.preview({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision });
    expect(fixture.service.listVerifiedCommittedRevisions()).toEqual([]);
    const commit = { draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision, validationToken: preview.validationToken! };
    await expect(fixture.service.commit({ ...commit, validationToken: `${preview.validationToken!.slice(0, -1)}A` })).rejects.toThrow(/unavailable or invalid/i);
    await expect(fixture.service.commit({ ...commit, draftId: randomUUID() })).rejects.toThrow(/unavailable or invalid/i);
    await expect(fixture.service.commit({ ...commit, stationYaml: "forged" } as never)).rejects.toThrow(/unknown fields/i);
    await expect(fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      stationYaml: "caller supplied",
    } as never)).rejects.toThrow(/unknown fields/i);

    const tokenName = readdirSync(join(fixture.storagePath, ".preview-tokens"))[0]!;
    const tokenPath = join(fixture.storagePath, ".preview-tokens", tokenName);
    const envelope = JSON.parse(readFileSync(tokenPath, "utf8"));
    envelope.payload.previewIdentity.name = "Tampered";
    envelope.recordMac = createHmac("sha256", Buffer.from(preview.validationToken!.slice("qdstp1_".length), "base64url"))
      .update(`qdevbot.station-preview-token/1\0${JSON.stringify(envelope.payload)}`)
      .digest("hex");
    writeFileSync(tokenPath, `${JSON.stringify(envelope)}\n`, "utf8");
    await expect(fixture.service.commit(commit)).rejects.toThrow(/unavailable or invalid/i);

    const expiring = await setup();
    const expiringPreview = await expiring.service.preview({ draftId: expiring.draft.draftId, expectedRevision: expiring.draft.revision });
    expiring.setNow("2026-07-29T12:15:00.000Z");
    await expect(expiring.service.commit({
      draftId: expiring.draft.draftId,
      expectedRevision: expiring.draft.revision,
      validationToken: expiringPreview.validationToken!,
    })).rejects.toThrow(/unavailable or invalid/i);
    expect(committedRevisionIds(expiring.storagePath)).toEqual([]);
  });

  it("rejects a draft change after preview and returns a committed receipt idempotently after later draft edits", async () => {
    const fixture = await setup();
    const preview = await fixture.service.preview({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision });
    fixture.assistant.saveDraft({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision, name: "Changed" });
    await expect(fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    })).rejects.toThrow(/changed/i);

    const clean = await setup();
    const cleanPreview = await clean.service.preview({ draftId: clean.draft.draftId, expectedRevision: clean.draft.revision });
    const committed = await clean.service.commit({
      draftId: clean.draft.draftId,
      expectedRevision: clean.draft.revision,
      validationToken: cleanPreview.validationToken!,
    });
    clean.assistant.saveDraft({ draftId: clean.draft.draftId, expectedRevision: clean.draft.revision, name: "Changed later" });
    expect(await clean.service.commit({
      draftId: clean.draft.draftId,
      expectedRevision: clean.draft.revision,
      validationToken: cleanPreview.validationToken!,
    })).toEqual(committed);
  });

  it("recovers a crash after revision reference publication and before the token record becomes committed", async () => {
    let fail = true;
    const fixture = await setup({ fault: (stage) => {
      if (fail && stage === "after-revision-publish") throw new Error("injected crash after revision publication");
    } });
    const preview = await fixture.service.preview({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision });
    const request = { draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision, validationToken: preview.validationToken! };
    await expect(fixture.service.commit(request)).rejects.toThrow(/injected crash/i);
    expect(committedRevisionIds(fixture.storagePath)).toEqual([preview.proposedStationRevisionId]);
    expect(fixture.service.listVerifiedCommittedRevisions()).toEqual([]);
    fail = false;
    fixture.setNow("2026-07-29T12:30:00.000Z");
    const recovered = await fixture.createService().commit(request);
    expect(recovered.stationRevisionId).toBe(preview.proposedStationRevisionId);
    expect(fixture.service.listVerifiedCommittedRevisions()).toEqual([recovered]);
    expect(existsSync(join(fixture.root, "candidate-executed.txt"))).toBe(false);
  });

  it("safely rebinds a committing loser token to a verified same-authority winner after a cross-process crash", async () => {
    const fixture = await setup();
    const winnerPreview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });
    const loserPreview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });
    const winner = await fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: winnerPreview.validationToken!,
    });

    rewriteSignedToken(fixture.storagePath, loserPreview.validationToken!, (payload) => {
      payload.state = "committing";
      payload.commitStartedAt = "2026-07-29T12:01:00.000Z";
      payload.committingManifestSha256 = "f".repeat(64);
    });

    const recovered = await fixture.createService().commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: loserPreview.validationToken!,
    });
    expect(recovered).toMatchObject({
      stationRevisionId: winner.stationRevisionId,
      draftId: fixture.draft.draftId,
      draftRevision: fixture.draft.revision,
    });
    expect(fixture.service.getVerifiedCommittedRevisionBundle(winner.stationRevisionId).revision.stationRevisionId)
      .toBe(winner.stationRevisionId);
  });

  it("never deletes a bundle after its reference link became visible even when post-link durability work fails", async () => {
    let fail = true;
    const fixture = await setup({ fault: (stage) => {
      if (fail && stage === "after-revision-reference-link") throw new Error("injected post-link I/O failure");
    } });
    const preview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });
    const request = {
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    };

    await expect(fixture.service.commit(request)).rejects.toThrow(/atomic commit point/i);
    expect(committedRevisionIds(fixture.storagePath)).toEqual([preview.proposedStationRevisionId]);
    expect(existsSync(revisionRoot(fixture.storagePath, preview.proposedStationRevisionId!))).toBe(true);

    fail = false;
    const recovered = await fixture.createService().commit(request);
    expect(recovered.stationRevisionId).toBe(preview.proposedStationRevisionId);
  });

  it("reclaims a private token lock owned by a dead process before retrying commit", async () => {
    const fixture = await setup();
    const preview = await fixture.service.preview({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision });
    const tokenFileName = readdirSync(join(fixture.storagePath, ".preview-tokens"))[0]!;
    const lockPath = join(fixture.storagePath, ".preview-token-locks", tokenFileName.replace(/\.json$/, ".lock"));
    const lockPublication = join(fixture.storagePath, ".preview-token-locks", `.${tokenFileName.replace(/\.json$/, ".lock")}.crashed.publish`);
    writeFileSync(lockPublication, `${JSON.stringify({
      pid: 2_147_483_647,
      ownerToken: randomUUID(),
      acquiredAt: "2026-07-29T11:59:00.000Z",
    })}\n`, { encoding: "utf8", mode: 0o600 });
    linkSync(lockPublication, lockPath);

    const revision = await fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    });

    expect(revision.stationRevisionId).toBe(preview.proposedStationRevisionId);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(lockPublication)).toBe(false);
  });

  it("closes preview and commit TOCTOU windows with the final draft authority lock", async () => {
    let fixture: Awaited<ReturnType<typeof setup>>;
    let mutate = false;
    let mutated = false;
    fixture = await setup({ afterValidate: () => {
      if (mutate && !mutated) {
        mutated = true;
        fixture.assistant.saveDraft({
          draftId: fixture.draft.draftId,
          expectedRevision: fixture.draft.revision,
          name: "Raced",
        });
      }
    } });
    mutate = true;
    await expect(fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    })).rejects.toThrow(/changed/i);
    expect(readdirSync(join(fixture.storagePath, ".preview-tokens"))).toEqual([]);

    let commitMutated = false;
    const raceHooks: FixtureHooks = {};
    const racing = await setup(raceHooks);
    const racingPreview = await racing.service.preview({ draftId: racing.draft.draftId, expectedRevision: racing.draft.revision });
    raceHooks.afterValidate = () => {
      if (!commitMutated) {
        commitMutated = true;
        racing.assistant.saveDraft({ draftId: racing.draft.draftId, expectedRevision: racing.draft.revision, name: "Commit raced" });
      }
    };
    await expect(racing.service.commit({
      draftId: racing.draft.draftId,
      expectedRevision: racing.draft.revision,
      validationToken: racingPreview.validationToken!,
    })).rejects.toThrow(/changed/i);
    expect(committedRevisionIds(racing.storagePath)).toEqual([]);
  });

  it("rejects runtime drift, unknown control parameters, and immutable revision tampering", async () => {
    let suffix = "";
    const fixture = await setup({ runtimeSuffix: () => suffix });
    const preview = await fixture.service.preview({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision });
    suffix = "-changed";
    await expect(fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    })).rejects.toThrow(/runtime environment changed/i);

    let validationSwapSuffix = "";
    let swapDuringValidation = false;
    const swapped = await setup({
      runtimeSuffix: () => validationSwapSuffix,
      afterValidate: () => {
        if (swapDuringValidation) validationSwapSuffix = "-replaced-during-validation";
      },
    });
    swapDuringValidation = true;
    await expect(swapped.service.preview({
      draftId: swapped.draft.draftId,
      expectedRevision: swapped.draft.revision,
    })).rejects.toThrow(/changed during QCoDeS validation/i);
    expect(readdirSync(join(swapped.storagePath, ".preview-tokens"))).toEqual([]);

    const transient = await setup({ validationExecutableSuffix: () => "-transient-only" });
    const transientPreview = await transient.service.preview({
      draftId: transient.draft.draftId,
      expectedRevision: transient.draft.revision,
    });
    expect(transientPreview.validationToken).toBeUndefined();
    expect(transientPreview.issues).toContainEqual(expect.objectContaining({ code: "RUNTIME_QCODES_EVIDENCE_MISMATCH" }));

    const descriptorFixture = await setup();
    const descriptor: DesktopStationControlDescriptorV1 = {
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [{ instrument: "meter", parameter: "hallucinated" }], identityQueries: [] },
      safetyProvider: {
        providerId: "provider",
        providerRevision: hash("provider"),
        abortSummary: "abort",
        finalizationSummary: "finish",
        finalReadbacks: [{ instrument: "meter", parameter: "voltage" }],
        preserveStateSupported: false,
      },
    };
    descriptorFixture.saveCandidate(descriptorFixture.model, descriptor);
    const rejected = await descriptorFixture.service.preview({
      draftId: descriptorFixture.draft.draftId,
      expectedRevision: descriptorFixture.draft.revision,
    });
    expect(rejected.validationToken).toBeUndefined();
    expect(rejected.issues).toContainEqual(expect.objectContaining({ code: "CONTROL_UNKNOWN_PARAMETER" }));

    descriptorFixture.saveCandidate({
      ...descriptorFixture.model,
      instruments: descriptorFixture.model.instruments.map((instrument) => ({ ...instrument, parameters: [] })),
    }, {
      ...descriptor,
      health: { readbacks: [{ instrument: "meter", parameter: "voltage" }], identityQueries: [] },
    });
    const staticHintOnly = await descriptorFixture.service.preview({
      draftId: descriptorFixture.draft.draftId,
      expectedRevision: descriptorFixture.draft.revision,
    });
    expect(staticHintOnly.validationToken).toBeUndefined();
    expect(staticHintOnly.issues).toContainEqual(expect.objectContaining({ code: "CONTROL_UNKNOWN_PARAMETER" }));

    const tamperFixture = await setup();
    const valid = await tamperFixture.service.preview({ draftId: tamperFixture.draft.draftId, expectedRevision: tamperFixture.draft.revision });
    const revision = await tamperFixture.service.commit({ draftId: tamperFixture.draft.draftId, expectedRevision: tamperFixture.draft.revision, validationToken: valid.validationToken! });
    const yamlPath = join(revisionRoot(tamperFixture.storagePath, revision.stationRevisionId), "station.yaml");
    writeFileSync(yamlPath, `${readFileSync(yamlPath, "utf8")}# tampered\n`, "utf8");
    chmodSync(yamlPath, 0o600);
    expect(() => tamperFixture.service.getRevision(revision.stationRevisionId)).toThrow(/YAML is corrupt/i);
  });

  it("rejects an identity query that has no reviewed readable parameter capability", async () => {
    const fixture = await setup();
    const descriptor: DesktopStationControlDescriptorV1 = {
      schemaVersion: "qdevbot.station-control/1",
      health: {
        readbacks: [{ instrument: "meter", parameter: "voltage" }],
        identityQueries: [{ instrument: "meter", parameter: "voltage" }],
      },
      safetyProvider: {
        providerId: "provider",
        providerRevision: hash("provider"),
        abortSummary: "abort",
        finalizationSummary: "finish",
        finalReadbacks: [{ instrument: "meter", parameter: "voltage" }],
        preserveStateSupported: false,
      },
    };
    fixture.saveCandidate(fixture.model, descriptor, fixture.draft);

    const preview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });

    expect(preview.issues).toContainEqual(expect.objectContaining({
      severity: "error",
      code: "CONTROL_PARAMETER_NOT_READABLE",
      path: "$.controlDescriptor.health.identityQueries[0].parameter",
    }));
    expect(preview.validationToken).toBeUndefined();
  });

  it("rejects declarative safety values outside the reviewed Driver validator", async () => {
    const cases: Array<{
      validator: NonNullable<DesktopStationDriverParameterCapability["validator"]>;
      safeValue: string | number;
      code: string;
    }> = [
      { validator: { kind: "Enum", allowedValues: ["tr_rkerr", "tr_shg"] }, safeValue: "0", code: "CONTROL_SAFETY_VALUE_NOT_ALLOWED" },
      { validator: { kind: "Numbers", min: 0.55, max: 1.65 }, safeValue: 0, code: "CONTROL_SAFETY_VALUE_OUT_OF_RANGE" },
    ];
    for (const entry of cases) {
      const fixture = await setup({
        reviewedParameterCapability: true,
        reviewedParameterValidator: entry.validator,
      });
      const descriptor: DesktopStationControlDescriptorV1 = {
        schemaVersion: "qdevbot.station-control/1",
        health: { readbacks: [{ instrument: "meter", parameter: "voltage" }], identityQueries: [] },
        safetyProvider: {
          providerId: DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
          providerRevision: DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
          abortSummary: "Return the reviewed parameter to its safe value.",
          finalizationSummary: "Set and verify the reviewed safe value.",
          finalReadbacks: [{ instrument: "meter", parameter: "voltage" }],
          preserveStateSupported: false,
          safetyPlan: {
            schemaVersion: "qdevbot.declarative-safety-plan/1",
            actions: [{ instrument: "meter", parameter: "voltage", safeValue: entry.safeValue }],
          },
        },
      };
      fixture.saveCandidate(fixture.model, descriptor, fixture.draft);

      const preview = await fixture.service.preview({
        draftId: fixture.draft.draftId,
        expectedRevision: fixture.draft.revision,
      });

      expect(preview.issues).toContainEqual(expect.objectContaining({
        severity: "error",
        code: entry.code,
        path: "$.controlDescriptor.safetyProvider.safetyPlan.actions[0].safeValue",
      }));
      expect(preview.validationToken).toBeUndefined();
    }
  });

  it("fails closed on token, revision-directory, and fixed-artifact symlinks", async () => {
    const tokenFixture = await setup();
    const tokenPreview = await tokenFixture.service.preview({ draftId: tokenFixture.draft.draftId, expectedRevision: tokenFixture.draft.revision });
    const tokenName = readdirSync(join(tokenFixture.storagePath, ".preview-tokens"))[0]!;
    const tokenPath = join(tokenFixture.storagePath, ".preview-tokens", tokenName);
    const outside = join(tokenFixture.root, "outside.json");
    writeFileSync(outside, "{}\n", "utf8");
    unlinkSync(tokenPath);
    if (!symlinksAllowed(join(tokenFixture.storagePath, ".preview-tokens"))) {
      expectSymlinkPlantingRefused(outside, tokenPath);
      return;
    }
    symlinkSync(outside, tokenPath);
    await expect(tokenFixture.service.commit({
      draftId: tokenFixture.draft.draftId,
      expectedRevision: tokenFixture.draft.revision,
      validationToken: tokenPreview.validationToken!,
    })).rejects.toThrow(/unavailable|unsafe|corrupt|symbolic link/i);

    const directoryFixture = await setup();
    const directoryPreview = await directoryFixture.service.preview({ draftId: directoryFixture.draft.draftId, expectedRevision: directoryFixture.draft.revision });
    const revisionPath = join(directoryFixture.storagePath, ".station-revision-refs", `${directoryPreview.proposedStationRevisionId!}.json`);
    symlinkSync(directoryFixture.root, revisionPath);
    await expect(directoryFixture.service.commit({
      draftId: directoryFixture.draft.draftId,
      expectedRevision: directoryFixture.draft.revision,
      validationToken: directoryPreview.validationToken!,
    })).rejects.toThrow(/unavailable|invalid|unsafe|corrupt/i);

    const noReplaceFixture = await setup();
    const noReplacePreview = await noReplaceFixture.service.preview({
      draftId: noReplaceFixture.draft.draftId,
      expectedRevision: noReplaceFixture.draft.revision,
    });
    const occupiedReference = join(noReplaceFixture.storagePath, ".station-revision-refs", `${noReplacePreview.proposedStationRevisionId!}.json`);
    writeFileSync(occupiedReference, "", { encoding: "utf8", mode: 0o600 });
    await expect(noReplaceFixture.service.commit({
      draftId: noReplaceFixture.draft.draftId,
      expectedRevision: noReplaceFixture.draft.revision,
      validationToken: noReplacePreview.validationToken!,
    })).rejects.toThrow(/unavailable or invalid/i);
    expect(readFileSync(occupiedReference, "utf8")).toBe("");

    const artifactFixture = await setup();
    const artifactPreview = await artifactFixture.service.preview({ draftId: artifactFixture.draft.draftId, expectedRevision: artifactFixture.draft.revision });
    const artifactRevision = await artifactFixture.service.commit({ draftId: artifactFixture.draft.draftId, expectedRevision: artifactFixture.draft.revision, validationToken: artifactPreview.validationToken! });
    const modelPath = join(revisionRoot(artifactFixture.storagePath, artifactRevision.stationRevisionId), "model.json");
    unlinkSync(modelPath);
    symlinkSync(outside, modelPath);
    expect(() => artifactFixture.service.getRevision(artifactRevision.stationRevisionId)).toThrow(/unavailable|unsafe|corrupt|symbolic link/i);
  });

  it("rejects tampering of runtime, driver source, and driver review artifacts", async () => {
    const fixture = await setup();
    const preview = await fixture.service.preview({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision });
    const revision = await fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    });
    const root = revisionRoot(fixture.storagePath, revision.stationRevisionId);
    const runtimePath = join(root, "runtime-fingerprint.json");
    const driverPath = join(root, "drivers", "revision_driver.py");
    const reviewPath = join(root, "driver-reviews", readdirSync(join(root, "driver-reviews"))[0]!);
    const cases = [
      {
        path: runtimePath,
        mutate(text: string) { const value = JSON.parse(text); value.python.version = "tampered"; return `${JSON.stringify(value)}\n`; },
      },
      { path: driverPath, mutate(text: string) { return `${text}# tampered\n`; } },
      {
        path: reviewPath,
        mutate(text: string) { const value = JSON.parse(text); value.reviewedDigest = "0".repeat(64); return `${JSON.stringify(value)}\n`; },
      },
    ];
    for (const candidate of cases) {
      const original = readFileSync(candidate.path, "utf8");
      writeFileSync(candidate.path, candidate.mutate(original), "utf8");
      chmodSync(candidate.path, 0o600);
      expect(() => fixture.service.getVerifiedCommittedRevisionBundle(revision.stationRevisionId)).toThrow(/corrupt|does not match/i);
      writeFileSync(candidate.path, original, "utf8");
      chmodSync(candidate.path, 0o600);
    }
    expect(fixture.service.getVerifiedCommittedRevisionBundle(revision.stationRevisionId).revision.stationRevisionId).toBe(revision.stationRevisionId);
  });

  it("rechecks expiry at the reference publication commit point and never trusts a validator ready claim", async () => {
    let fixture: Awaited<ReturnType<typeof setup>>;
    let advance = false;
    fixture = await setup({
      validatorReadiness: "ready",
      afterValidate: () => {
        if (advance) fixture.setNow("2026-07-29T12:15:00.000Z");
      },
    });
    const preview = await fixture.service.preview({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision });
    expect(preview.readiness).toMatchObject({ controlReady: false, controlReadiness: "driver-unverified" });
    advance = true;
    await expect(fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    })).rejects.toThrow(/unavailable or invalid/i);
    expect(committedRevisionIds(fixture.storagePath)).toEqual([]);
  });

  it("rechecks runtime and expiry after persisting commit intent and immediately before the reference link", async () => {
    let fixture: Awaited<ReturnType<typeof setup>>;
    fixture = await setup({ fault: (stage) => {
      if (stage === "before-revision-reference-commit-check") fixture.setNow("2026-07-29T12:15:00.000Z");
    } });
    const preview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });
    await expect(fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    })).rejects.toThrow(/unavailable or invalid/i);
    expect(committedRevisionIds(fixture.storagePath)).toEqual([]);

    let suffix = "";
    const runtime = await setup({
      runtimeSuffix: () => suffix,
      fault: (stage) => {
        if (stage === "before-revision-reference-commit-check") suffix = "-changed-at-commit-point";
      },
    });
    const runtimePreview = await runtime.service.preview({
      draftId: runtime.draft.draftId,
      expectedRevision: runtime.draft.revision,
    });
    await expect(runtime.service.commit({
      draftId: runtime.draft.draftId,
      expectedRevision: runtime.draft.revision,
      validationToken: runtimePreview.validationToken!,
    })).rejects.toThrow(/runtime environment changed/i);
    expect(committedRevisionIds(runtime.storagePath)).toEqual([]);
  });

  it("collects only stale unreferenced revision bundles after the maximum legal publication window", async () => {
    const fixture = await setup();
    const bundlesPath = join(fixture.storagePath, ".objects", "station-revision-bundles");
    const staleName = `${hash("stale-orphan")}.${randomUUID()}.bundle`;
    const freshName = `${hash("fresh-orphan")}.${randomUUID()}.bundle`;
    const stalePath = join(bundlesPath, staleName);
    const freshPath = join(bundlesPath, freshName);
    mkdirSync(stalePath, { mode: 0o700 });
    mkdirSync(freshPath, { mode: 0o700 });
    utimesSync(stalePath, new Date("2026-07-29T10:00:00.000Z"), new Date("2026-07-29T10:00:00.000Z"));
    utimesSync(freshPath, new Date("2026-07-29T12:00:00.000Z"), new Date("2026-07-29T12:00:00.000Z"));

    fixture.createService();

    expect(existsSync(stalePath)).toBe(false);
    expect(existsSync(freshPath)).toBe(true);
  });

  it("keeps functional revision identity independent of draft provenance and JSON property order", async () => {
    const fixture = await setup({ reviewedParameterCapability: true });
    const first = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });
    const nextDraft = fixture.assistant.saveDraft({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      name: fixture.draft.name,
    });
    fixture.saveCandidate(fixture.model, null, nextDraft);
    const second = await fixture.service.preview({
      draftId: nextDraft.draftId,
      expectedRevision: nextDraft.revision,
    });
    expect(second.proposedStationRevisionId).toBe(first.proposedStationRevisionId);

    let otherDraft = fixture.assistant.saveDraft({ name: fixture.draft.name });
    const otherStaged = await fixture.assistant.stageDriverAttachment({
      draftId: otherDraft.draftId,
      expectedRevision: otherDraft.revision,
      target: { kind: "add" },
      sourceOrigin: "imported",
      sourceFileName: "revision_driver.py",
      source: fixture.source,
      moduleName: "revision_driver",
      className: "RevisionDriver",
      dependencies: ["example-sdk==1.0.0"],
      evidence,
    });
    otherDraft = fixture.assistant.confirmDriverReview({
      draftId: otherDraft.draftId,
      expectedRevision: otherStaged.draft.revision,
      attachmentId: otherStaged.attachment.attachmentId,
      driverRevisionId: otherStaged.driver.driverRevisionId,
      sourceSha256: otherStaged.driver.sourceSha256,
      reviewedDigest: otherStaged.driver.reviewedDigest,
      policyRevision: otherStaged.driver.reviewPolicyRevision,
      confirmed: true,
    });
    fixture.saveCandidate(fixture.model, null, otherDraft);
    const other = await fixture.service.preview({
      draftId: otherDraft.draftId,
      expectedRevision: otherDraft.revision,
    });
    expect(other.proposedStationRevisionId).toBe(second.proposedStationRevisionId);

    const [sameDraftCommit, otherDraftCommit] = await Promise.all([
      fixture.service.commit({ draftId: nextDraft.draftId, expectedRevision: nextDraft.revision, validationToken: second.validationToken! }),
      fixture.service.commit({ draftId: otherDraft.draftId, expectedRevision: otherDraft.revision, validationToken: other.validationToken! }),
    ]);
    expect(sameDraftCommit).toMatchObject({ stationRevisionId: second.proposedStationRevisionId, draftId: nextDraft.draftId, draftRevision: nextDraft.revision });
    expect(otherDraftCommit).toMatchObject({ stationRevisionId: second.proposedStationRevisionId, draftId: otherDraft.draftId, draftRevision: otherDraft.revision });

    const descriptorA: DesktopStationControlDescriptorV1 = {
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [{ instrument: "meter", parameter: "voltage" }], identityQueries: [] },
      safetyProvider: {
        providerId: "provider",
        providerRevision: hash("provider"),
        abortSummary: "abort",
        finalizationSummary: "finish",
        finalReadbacks: [{ instrument: "meter", parameter: "voltage" }],
        preserveStateSupported: false,
      },
    };
    const descriptorB = {
      safetyProvider: { ...descriptorA.safetyProvider },
      health: { ...descriptorA.health },
      schemaVersion: descriptorA.schemaVersion,
    } as DesktopStationControlDescriptorV1;
    fixture.saveCandidate(fixture.model, descriptorA, nextDraft);
    const orderedA = await fixture.service.preview({
      draftId: nextDraft.draftId,
      expectedRevision: nextDraft.revision,
    });
    fixture.saveCandidate(fixture.model, descriptorB, nextDraft);
    const orderedB = await fixture.service.preview({
      draftId: nextDraft.draftId,
      expectedRevision: nextDraft.revision,
    });
    expect(orderedA.validationToken).toMatch(/^qdstp1_/);
    expect(orderedB.validationToken).toMatch(/^qdstp1_/);
    expect(orderedB.proposedStationRevisionId).toBe(orderedA.proposedStationRevisionId);
    await expect(fixture.service.commit({
      draftId: nextDraft.draftId,
      expectedRevision: nextDraft.revision,
      validationToken: orderedA.validationToken!,
    })).rejects.toThrow(/candidate changed|authority changed/i);
    await expect(fixture.service.commit({
      draftId: nextDraft.draftId,
      expectedRevision: nextDraft.revision,
      validationToken: orderedB.validationToken!,
    })).resolves.toMatchObject({ stationRevisionId: orderedB.proposedStationRevisionId });
  });

  it("requires an untampered host-signed receipt before a revision can be consumed as committed", async () => {
    const fixture = await setup();
    const preview = await fixture.service.preview({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision });
    const revision = await fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    });
    const manifestPath = join(revisionRoot(fixture.storagePath, revision.stationRevisionId), "manifest.json");
    const originalManifest = readFileSync(manifestPath, "utf8");
    const manifest = JSON.parse(originalManifest);
    manifest.provenance.draftRevision += 1;
    manifest.assessment.controlReadiness = "provider-unavailable";
    manifest.assessment.qcodesValidatedHash = "f".repeat(64);
    manifest.revision.draftRevision = manifest.provenance.draftRevision;
    manifest.revision.controlReadiness = manifest.assessment.controlReadiness;
    manifest.revision.createdAt = "2026-07-29T00:00:00.000Z";
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    chmodSync(manifestPath, 0o600);
    expect(() => fixture.service.getRevision(revision.stationRevisionId)).toThrow(/reference manifest hash is corrupt/i);
    expect(() => fixture.service.getVerifiedCommittedRevisionBundle(revision.stationRevisionId)).toThrow(/reference manifest hash is corrupt/i);

    writeFileSync(manifestPath, originalManifest, "utf8");
    chmodSync(manifestPath, 0o600);
    const receiptPath = join(fixture.storagePath, ".station-revision-receipts", `${revision.stationRevisionId}.json`);
    const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
    receipt.payload.committedAt = "2026-07-29T00:00:00.000Z";
    writeFileSync(receiptPath, `${JSON.stringify(receipt)}\n`, "utf8");
    chmodSync(receiptPath, 0o600);

    expect(fixture.service.getRevision(revision.stationRevisionId)).toEqual(revision);
    expect(() => fixture.service.getVerifiedCommittedRevisionBundle(revision.stationRevisionId)).toThrow(/receipt is unavailable or invalid/i);
  });

  it("preserves the host trust domain across service restart and refuses silent key replacement", async () => {
    const fixture = await setup();
    const preview = await fixture.service.preview({ draftId: fixture.draft.draftId, expectedRevision: fixture.draft.revision });
    const restarted = fixture.createService();
    const revision = await restarted.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    });
    expect(restarted.getVerifiedCommittedRevisionBundle(revision.stationRevisionId).revision).toMatchObject({ stationRevisionId: revision.stationRevisionId });

    unlinkSync(join(fixture.storagePath, ".station-revision-auth-key"));
    expect(() => fixture.createService()).toThrow(/authentication key is missing/i);
  });

  it("authorizes execution only after an exact post-commit HMAC challenge without executing driver code", async () => {
    const fixture = await setup();
    const preview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });
    const revision = await fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    });

    const review = fixture.service.reviewDriverExecutionTrust({ stationRevisionId: revision.stationRevisionId });
    expect(review).toMatchObject({
      confirmationToken: expect.stringMatching(/^qdxat1_[A-Za-z0-9_-]+$/),
      expiresAt: "2026-07-29T12:15:00.000Z",
      authority: {
        schemaVersion: "qdevbot.driver-execution-trust-authority/1",
        policyRevision: "qdevbot.driver-execution-trust/1",
        stationRevisionId: revision.stationRevisionId,
        runtimeFingerprintHash: revision.runtimeFingerprintHash,
        drivers: [{
          attachmentId: fixture.staged.attachment.attachmentId,
          driverRevisionId: fixture.staged.driver.driverRevisionId,
          sourceSha256: fixture.staged.driver.sourceSha256,
          reviewedDigest: fixture.staged.driver.reviewedDigest,
        }],
      },
      drivers: [{ source: fixture.source }],
    });
    expect(existsSync(join(fixture.root, "candidate-executed.txt"))).toBe(false);

    const authorization = fixture.service.confirmDriverExecutionTrust({
      stationRevisionId: revision.stationRevisionId,
      confirmationToken: review.confirmationToken,
      confirmed: true,
    });
    expect(authorization).toMatchObject({
      schemaVersion: "qdevbot.driver-execution-authorization/1",
      authority: review.authority,
      authoritySha256: review.authoritySha256,
      scope: "exact-station-revision",
      confirmed: true,
      authorizer: "local-user",
      userDriverCodeExecuted: false,
      trustedImportCompletionClaimed: false,
    });
    expect(existsSync(join(fixture.root, "candidate-executed.txt"))).toBe(false);
    expect(fixture.createService().getVerifiedDriverExecutionAuthorization(revision.stationRevisionId)).toEqual(authorization);
    const receiptPath = join(
      fixture.storagePath,
      ".station-driver-execution-trust-receipts",
      `${revision.stationRevisionId}.${review.authority.manifestSha256}.json`,
    );
    expectPrivateMode(receiptPath, 0o600);
    expect(readFileSync(receiptPath, "utf8")).toContain("recordMac");
  });

  it("keeps source Driver review usable after an attested managed Runtime update", async () => {
    let runtimeSuffix = "";
    const fixture = await setup({
      runtimeKind: "managed",
      runtimeSuffix: () => runtimeSuffix,
    });
    const preview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });
    const revision = await fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    });

    runtimeSuffix = "-app-update";
    const review = fixture.service.reviewDriverExecutionTrust({ stationRevisionId: revision.stationRevisionId });
    const authorization = fixture.service.confirmDriverExecutionTrust({
      stationRevisionId: revision.stationRevisionId,
      confirmationToken: review.confirmationToken,
      confirmed: true,
    });

    expect(authorization.authority.stationRevisionId).toBe(revision.stationRevisionId);
    expect(authorization.authority.runtimeFingerprintHash).toBe(revision.runtimeFingerprintHash);
    expect(existsSync(join(fixture.root, "candidate-executed.txt"))).toBe(false);
  });

  it("rejects forged, expired, cross-revision, runtime-drifted, and non-explicit execution confirmations", async () => {
    let runtimeSuffix = "";
    const fixture = await setup({ runtimeSuffix: () => runtimeSuffix });
    const preview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });
    const revision = await fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    });
    const review = fixture.service.reviewDriverExecutionTrust({ stationRevisionId: revision.stationRevisionId });

    expect(() => fixture.service.confirmDriverExecutionTrust({
      stationRevisionId: revision.stationRevisionId,
      confirmationToken: review.confirmationToken,
      confirmed: false,
    })).toThrow(/explicit execution authorization/i);
    expect(() => fixture.service.confirmDriverExecutionTrust({
      stationRevisionId: "f".repeat(64),
      confirmationToken: review.confirmationToken,
      confirmed: true,
    })).toThrow(/unavailable|invalid|revision/i);
    expect(() => fixture.service.confirmDriverExecutionTrust({
      stationRevisionId: revision.stationRevisionId,
      confirmationToken: `${review.confirmationToken.slice(0, -1)}A`,
      confirmed: true,
    })).toThrow(/unavailable or invalid/i);
    expect(() => fixture.service.confirmDriverExecutionTrust({
      stationRevisionId: revision.stationRevisionId,
      confirmationToken: review.confirmationToken,
      confirmed: true,
      sourceSha256: "0".repeat(64),
    } as never)).toThrow(/unknown fields/i);

    runtimeSuffix = "-changed";
    expect(() => fixture.service.confirmDriverExecutionTrust({
      stationRevisionId: revision.stationRevisionId,
      confirmationToken: review.confirmationToken,
      confirmed: true,
    })).toThrow(/runtime.*changed|fingerprint/i);

    runtimeSuffix = "";
    const expiring = fixture.service.reviewDriverExecutionTrust({ stationRevisionId: revision.stationRevisionId });
    fixture.setNow("2026-07-29T12:15:00.000Z");
    expect(() => fixture.service.confirmDriverExecutionTrust({
      stationRevisionId: revision.stationRevisionId,
      confirmationToken: expiring.confirmationToken,
      confirmed: true,
    })).toThrow(/unavailable or invalid/i);
  });

  it("fails closed on authorization receipt tampering and on runtime drift at the final confirmation commit point", async () => {
    const fixture = await setup();
    const preview = await fixture.service.preview({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
    });
    const revision = await fixture.service.commit({
      draftId: fixture.draft.draftId,
      expectedRevision: fixture.draft.revision,
      validationToken: preview.validationToken!,
    });
    const review = fixture.service.reviewDriverExecutionTrust({ stationRevisionId: revision.stationRevisionId });
    fixture.service.confirmDriverExecutionTrust({
      stationRevisionId: revision.stationRevisionId,
      confirmationToken: review.confirmationToken,
      confirmed: true,
    });
    const receiptPath = join(
      fixture.storagePath,
      ".station-driver-execution-trust-receipts",
      `${revision.stationRevisionId}.${review.authority.manifestSha256}.json`,
    );
    const envelope = JSON.parse(readFileSync(receiptPath, "utf8"));
    envelope.authorization.authority.drivers[0].sourceSha256 = "f".repeat(64);
    writeFileSync(receiptPath, `${JSON.stringify(envelope, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    expect(() => fixture.createService().getVerifiedDriverExecutionAuthorization(revision.stationRevisionId))
      .toThrow(/authorization receipt is unavailable or invalid/i);

    let finalGate = false;
    let trustFingerprintCalls = 0;
    const raced = await setup({ runtimeSuffix: () => {
      if (!finalGate) return "";
      trustFingerprintCalls += 1;
      return trustFingerprintCalls >= 2 ? "-changed-at-commit" : "";
    } });
    const racedPreview = await raced.service.preview({
      draftId: raced.draft.draftId,
      expectedRevision: raced.draft.revision,
    });
    const racedRevision = await raced.service.commit({
      draftId: raced.draft.draftId,
      expectedRevision: raced.draft.revision,
      validationToken: racedPreview.validationToken!,
    });
    const racedReview = raced.service.reviewDriverExecutionTrust({ stationRevisionId: racedRevision.stationRevisionId });
    finalGate = true;
    expect(() => raced.service.confirmDriverExecutionTrust({
      stationRevisionId: racedRevision.stationRevisionId,
      confirmationToken: racedReview.confirmationToken,
      confirmed: true,
    })).toThrow(/runtime fingerprint changed/i);
    expect(readdirSync(join(raced.storagePath, ".station-driver-execution-trust-receipts"))).toEqual([]);
  });
});
