import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { DesktopAdapter } from "../../src/desktop/adapter.js";
import { DesktopConfigService } from "../../src/desktop/config-service.js";
import { DESKTOP_SCHEMA_VERSION, type DesktopRuntimeFingerprint } from "../../src/desktop/contract.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import type { DesktopStructuredStationV1 } from "../../src/desktop/station-yaml-builder-service.js";
import type { DesktopEnvironmentKind } from "../../src/desktop/runtime-environment-service.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];
let selectedEnvironment: { kind: DesktopEnvironmentKind; path: string };
let requestCounter = 0;

beforeAll(() => {
  const pythonPath = suitePython();
  expect(existsSync(pythonPath)).toBe(true);
  selectedEnvironment = suiteEnvironment();
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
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

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

class DriftableRuntimeEnvironmentService extends DesktopRuntimeEnvironmentService {
  private drifted = false;

  setDrifted(value: boolean): void {
    this.drifted = value;
  }

  override fingerprint(dependencies: string[] = []): DesktopRuntimeFingerprint {
    const current = super.fingerprint(dependencies);
    if (!this.drifted) return current;
    const { createdAt, fingerprintHash: _fingerprintHash, ...base } = current;
    const identity = {
      ...base,
      python: {
        ...base.python,
        siteStartup: { ...base.python.siteStartup, sha256: sha256("runtime-startup-drift") },
      },
    };
    return { ...identity, fingerprintHash: sha256(canonicalJson(identity)), createdAt };
  }
}

interface AdapterFixture {
  adapter: DesktopAdapter;
  configDirectory: string;
  runtime: DriftableRuntimeEnvironmentService;
}

function createAdapter(configDirectory = join(temporaryRoot("qdevbot-capability-adapter-"), "config")): AdapterFixture {
  const configService = new DesktopConfigService(configDirectory);
  const runtime = new DriftableRuntimeEnvironmentService({ configDirectory });
  runtime.select(selectedEnvironment.kind, selectedEnvironment.path);
  return {
    configDirectory,
    runtime,
    adapter: new DesktopAdapter({
      configService,
      runtimeEnvironmentService: runtime,
      createAgentBridge: async () => { throw new Error("Agent bridge is outside this Station Assistant test."); },
    }),
  };
}

async function rpc(adapter: DesktopAdapter, method: string, payload: unknown): Promise<any> {
  requestCounter += 1;
  return await adapter.handle({
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: `capability-wiring-${requestCounter}`,
    sessionId: null,
    method,
    payload,
  } as never);
}

const driverSource = [
  "from qcodes.instrument import Instrument",
  "class DynamicCapabilityDriver(Instrument):",
  "    def __init__(self, name, **kwargs):",
  "        super().__init__(name, **kwargs)",
  "        for parameter_name in ('voltage', 'current'):",
  "            self.add_parameter(parameter_name)",
  "",
].join("\n");

async function stageAndReview(adapter: DesktopAdapter) {
  const saved = await rpc(adapter, "station.assistant.draft.save", { name: "Observed capability Station" });
  expect(saved.ok, JSON.stringify(saved)).toBe(true);
  const draft = saved.payload.draft;
  const staged = await rpc(adapter, "station.assistant.driver.stage", {
    draftId: draft.draftId,
    expectedRevision: draft.revision,
    sourceOrigin: "imported",
    sourceFileName: "dynamic_capability_driver.py",
    source: driverSource,
    moduleName: "dynamic_capability_driver",
    className: "DynamicCapabilityDriver",
    dependencies: [],
    evidence: { manufacturer: "Example", model: "OBS-2", transport: "other" },
  });
  expect(staged.ok).toBe(true);
  const confirmed = await rpc(adapter, "station.assistant.driver.review.confirm", {
    draftId: draft.draftId,
    expectedRevision: staged.payload.draft.revision,
    attachmentId: staged.payload.draft.driverAttachments[0].attachmentId,
    driverRevisionId: staged.payload.driver.driverRevisionId,
    sourceSha256: staged.payload.driver.sourceSha256,
    reviewedDigest: staged.payload.driver.reviewedDigest,
    policyRevision: staged.payload.driver.reviewPolicyRevision,
    confirmed: true,
  });
  expect(confirmed.ok).toBe(true);
  return {
    draft: confirmed.payload.draft,
    attachmentId: staged.payload.draft.driverAttachments[0].attachmentId as string,
    driver: staged.payload.driver,
  };
}

function modelFor(driverRevisionId: string): DesktopStructuredStationV1 {
  return {
    schemaVersion: "qdevbot.station-yaml-builder/1",
    instruments: ["meter_a", "meter_b"].map((name) => ({
      name,
      driverRevisionId,
      init: [],
      parameters: [{ path: "voltage", unit: "V" }],
    })),
  };
}

async function saveCandidate(
  adapter: DesktopAdapter,
  draft: { draftId: string; revision: number },
  model: DesktopStructuredStationV1,
): Promise<void> {
  const current = await rpc(adapter, "station.assistant.candidate.get", { draftId: draft.draftId });
  expect(current.ok).toBe(true);
  const saved = await rpc(adapter, "station.assistant.candidate.save", {
    draftId: draft.draftId,
    expectedDraftRevision: draft.revision,
    expectedCandidateRevision: current.payload.candidate?.candidateRevision ?? null,
    model,
    controlDescriptor: null,
  });
  expect(saved.ok, JSON.stringify(saved)).toBe(true);
}

async function inspectInstrument(
  adapter: DesktopAdapter,
  draft: { draftId: string; revision: number },
  model: DesktopStructuredStationV1,
  instrumentName: string,
) {
  const response = await rpc(adapter, "station.assistant.driver.capability.inspect", {
    draftId: draft.draftId,
    expectedRevision: draft.revision,
    model,
    instrumentName,
  });
  expect(response).toMatchObject({
    ok: true,
    payload: {
      inventory: {
        instrumentName,
        observationStatus: "observed",
        trustedInventoryCompletion: false,
        complete: false,
        runtimeVerified: false,
        allowedParameterPaths: [],
        suggestedParameterPaths: expect.arrayContaining(["voltage", "current"]),
      },
    },
  });
  return response.payload.inventory;
}

async function confirmInventory(adapter: DesktopAdapter, inventory: any) {
  const pathsHash = sha256(canonicalJson(inventory.suggestedParameterPaths));
  expect(await rpc(adapter, "station.assistant.driver.capability.review.confirm", {
    expectedInventoryId: inventory.inventoryId,
    expectedSuggestedParameterPathsSha256: "0".repeat(64),
    confirmed: true,
  })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/changed|digest|parameter/i) } });
  expect(await rpc(adapter, "station.assistant.driver.capability.review.confirm", {
    expectedInventoryId: inventory.inventoryId,
    expectedSuggestedParameterPathsSha256: pathsHash,
    confirmed: false,
  })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/confirmation/i) } });
  const response = await rpc(adapter, "station.assistant.driver.capability.review.confirm", {
    expectedInventoryId: inventory.inventoryId,
    expectedSuggestedParameterPathsSha256: pathsHash,
    confirmed: true,
  });
  expect(response).toMatchObject({
    ok: true,
    payload: {
      review: {
        inventoryId: inventory.inventoryId,
        reviewer: "local-user",
        confirmed: true,
        allowedParameterPaths: inventory.suggestedParameterPaths,
      },
    },
  });
  return response.payload.review;
}

describe.sequential("Station capability observation adapter and profile wiring", () => {
  it("constructs inspection authority only from the host-owned reviewed draft, source, runtime, and exact model", async () => {
    const fixture = createAdapter();
    const staged = await stageAndReview(fixture.adapter);
    const model = modelFor(staged.driver.driverRevisionId);

    const validInspectPayload = {
      draftId: staged.draft.draftId,
      expectedRevision: staged.draft.revision,
      model,
      instrumentName: "meter_a",
    };
    for (const injectedAuthority of [
      { driver: { source: "forged", sourceSha256: "0".repeat(64) } },
      { review: { reviewId: "11111111-1111-4111-8111-111111111111" } },
      { runtimeFingerprint: { fingerprintHash: "0".repeat(64) } },
      { structuredModelSha256: "0".repeat(64) },
    ]) {
      expect(await rpc(fixture.adapter, "station.assistant.driver.capability.inspect", {
        ...validInspectPayload,
        ...injectedAuthority,
      })).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/unknown fields|invalid/i) },
      });
    }

    const inventory = await inspectInstrument(fixture.adapter, staged.draft, model, "meter_a");
    expect(inventory).toMatchObject({
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewId: staged.draft.driverReview.reviewId,
      structuredModelSha256: sha256(canonicalJson(model)),
      runtimeFingerprintHash: fixture.runtime.fingerprint([]).fingerprintHash,
    });
    expect(JSON.stringify(inventory)).not.toContain("forged");

    const unreviewed = await rpc(fixture.adapter, "station.assistant.draft.save", { name: "Unreviewed Station" });
    const unreviewedStage = await rpc(fixture.adapter, "station.assistant.driver.stage", {
      draftId: unreviewed.payload.draft.draftId,
      expectedRevision: unreviewed.payload.draft.revision,
      sourceOrigin: "imported",
      sourceFileName: "dynamic_capability_driver.py",
      source: driverSource,
      moduleName: "dynamic_capability_driver",
      className: "DynamicCapabilityDriver",
      dependencies: [],
      evidence: { manufacturer: "Example", model: "OBS-2", transport: "other" },
    });
    const unreviewedModel = modelFor(unreviewedStage.payload.driver.driverRevisionId);
    expect(await rpc(fixture.adapter, "station.assistant.driver.capability.inspect", {
      draftId: unreviewed.payload.draft.draftId,
      expectedRevision: unreviewedStage.payload.draft.revision,
      model: unreviewedModel,
      instrumentName: "meter_a",
    })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/review/i) } });
  }, 120_000);

  it("requires an exact persisted review for every relevant instrument before expanding dynamic parameter paths", async () => {
    const first = createAdapter();
    const staged = await stageAndReview(first.adapter);
    const model = modelFor(staged.driver.driverRevisionId);
    const firstInventory = await inspectInstrument(first.adapter, staged.draft, model, "meter_a");
    await confirmInventory(first.adapter, firstInventory);
    await saveCandidate(first.adapter, staged.draft, model);

    const afterFirstRestart = createAdapter(first.configDirectory);
    const missingOne = await rpc(afterFirstRestart.adapter, "station.assistant.profile.preview", {
      draftId: staged.draft.draftId,
      expectedRevision: staged.draft.revision,
    });
    expect(missingOne).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/capability|parameter|meter_b/i) },
    });

    const secondInventory = await inspectInstrument(afterFirstRestart.adapter, staged.draft, model, "meter_b");
    await confirmInventory(afterFirstRestart.adapter, secondInventory);
    const afterSecondRestart = createAdapter(first.configDirectory);
    const exactPreview = await rpc(afterSecondRestart.adapter, "station.assistant.profile.preview", {
      draftId: staged.draft.draftId,
      expectedRevision: staged.draft.revision,
    });
    expect(exactPreview).toMatchObject({
      ok: true,
      payload: {
        preview: {
          readiness: {
            driverVerification: "reviewed-runtime-observation",
            runtimeDriverVerified: false,
            controlReady: false,
          },
          executionEvidence: {
            candidateSourceExecuted: false,
            driverImported: false,
            instrumentInstantiated: false,
            connectivityChecked: false,
          },
        },
      },
    });
    expect(exactPreview.payload.preview.stationYaml).toContain("voltage:");
    const encodedPreview = JSON.stringify(exactPreview.payload.preview);
    expect(encodedPreview).not.toContain('"capabilityEvidence":"probed-runtime"');
    expect(encodedPreview).not.toContain('"trustedImportCompletion":true');
    expect(encodedPreview).not.toContain('"trustedInventoryCompletion":true');
    expect(encodedPreview).not.toContain('"runtimeVerified":true');
  }, 180_000);

  it("enumerates and retrieves only durable reviews matching the current draft, model, and runtime", async () => {
    const first = createAdapter();
    const staged = await stageAndReview(first.adapter);
    const model = modelFor(staged.driver.driverRevisionId);
    const inventory = await inspectInstrument(first.adapter, staged.draft, model, "meter_a");
    const review = await confirmInventory(first.adapter, inventory);

    const restarted = createAdapter(first.configDirectory);
    const query = {
      draftId: staged.draft.draftId,
      expectedRevision: staged.draft.revision,
      model,
    };
    expect(await rpc(restarted.adapter, "station.assistant.driver.capability.list", query)).toMatchObject({
      ok: true,
      payload: {
        capabilities: [{
          inventoryId: inventory.inventoryId,
          capabilityReviewId: review.reviewId,
          sourceReviewId: staged.draft.driverReview.reviewId,
          instrumentName: "meter_a",
          parameterCount: inventory.suggestedParameterPaths.length,
          observationStatus: "observed",
          trustedInventoryCompletion: false,
          complete: false,
          runtimeVerified: false,
        }],
      },
    });
    expect(await rpc(restarted.adapter, "station.assistant.driver.capability.get", {
      ...query,
      inventoryId: inventory.inventoryId,
    })).toMatchObject({
      ok: true,
      payload: { capability: { inventory, review } },
    });

    restarted.runtime.setDrifted(true);
    expect(await rpc(restarted.adapter, "station.assistant.driver.capability.list", query))
      .toMatchObject({ ok: true, payload: { capabilities: [] } });
    expect(await rpc(restarted.adapter, "station.assistant.driver.capability.get", {
      ...query,
      inventoryId: inventory.inventoryId,
    })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unavailable|stale/i) } });
  }, 120_000);

  it("fails closed on model, instrument, runtime, source-review, source-file, and forged-confirmation drift", async () => {
    const fixture = createAdapter();
    const staged = await stageAndReview(fixture.adapter);
    const model = modelFor(staged.driver.driverRevisionId);
    const inventories: any[] = [];
    for (const instrumentName of ["meter_a", "meter_b"]) {
      const inventory = await inspectInstrument(fixture.adapter, staged.draft, model, instrumentName);
      inventories.push(inventory);
      await confirmInventory(fixture.adapter, inventory);
    }

    const modelDrift: DesktopStructuredStationV1 = {
      ...model,
      instruments: model.instruments.map((instrument) => ({
        ...instrument,
        parameters: [{ path: "current", unit: "A" }],
      })),
    };
    await saveCandidate(fixture.adapter, staged.draft, modelDrift);
    expect(await rpc(fixture.adapter, "station.assistant.profile.preview", {
      draftId: staged.draft.draftId,
      expectedRevision: staged.draft.revision,
    })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/capability|parameter/i) } });

    const instrumentDrift: DesktopStructuredStationV1 = {
      ...model,
      instruments: model.instruments.map((instrument, index) => index === 0
        ? { ...instrument, name: "renamed_meter" }
        : instrument),
    };
    await saveCandidate(fixture.adapter, staged.draft, instrumentDrift);
    expect(await rpc(fixture.adapter, "station.assistant.profile.preview", {
      draftId: staged.draft.draftId,
      expectedRevision: staged.draft.revision,
    })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/capability|parameter/i) } });

    await saveCandidate(fixture.adapter, staged.draft, model);
    fixture.runtime.setDrifted(true);
    expect(await rpc(fixture.adapter, "station.assistant.profile.preview", {
      draftId: staged.draft.draftId,
      expectedRevision: staged.draft.revision,
    })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/capability|parameter|runtime/i) } });
    fixture.runtime.setDrifted(false);

    const validInventory = inventories[0]!;
    const validConfirmation = {
      expectedInventoryId: validInventory.inventoryId,
      expectedSuggestedParameterPathsSha256: sha256(canonicalJson(validInventory.suggestedParameterPaths)),
      confirmed: true,
    };
    for (const forgedObject of [
      { inventory: { ...validInventory, suggestedParameterPaths: ["forged"] } },
      { review: { inventoryId: validInventory.inventoryId, allowedParameterPaths: ["forged"] } },
    ]) {
      expect(await rpc(fixture.adapter, "station.assistant.driver.capability.review.confirm", {
        ...validConfirmation,
        ...forgedObject,
      })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown fields|host-owned|invalid/i) } });
    }

    const reconfirmed = await rpc(fixture.adapter, "station.assistant.driver.review.confirm", {
      draftId: staged.draft.draftId,
      expectedRevision: staged.draft.revision,
      attachmentId: staged.attachmentId,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: true,
    });
    expect(reconfirmed.ok).toBe(true);
    expect(reconfirmed.payload.draft.driverReview.reviewId).not.toBe(staged.draft.driverReview.reviewId);
    await saveCandidate(fixture.adapter, reconfirmed.payload.draft, model);
    expect(await rpc(fixture.adapter, "station.assistant.profile.preview", {
      draftId: staged.draft.draftId,
      expectedRevision: reconfirmed.payload.draft.revision,
    })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/capability|parameter/i) } });

    const sourcePath = join(
      fixture.configDirectory,
      "stations",
      ".objects",
      "drivers",
      staged.driver.driverRevisionId,
      staged.driver.sourceFileName,
    );
    const originalSource = readFileSync(sourcePath, "utf8");
    writeFileSync(sourcePath, `${originalSource}# ordinary-content-tamper\n`, { encoding: "utf8", mode: 0o600 });
    expect(await rpc(fixture.adapter, "station.assistant.driver.capability.inspect", {
      draftId: staged.draft.draftId,
      expectedRevision: reconfirmed.payload.draft.revision,
      model,
      instrumentName: "meter_a",
    })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/changed|source|corrupt/i) } });

    writeFileSync(sourcePath, originalSource, { encoding: "utf8", mode: 0o600 });
    const sourceTarget = `${sourcePath}.target`;
    renameSync(sourcePath, sourceTarget);
    if (!symlinksAllowed(dirname(sourcePath))) {
      expectSymlinkPlantingRefused(sourceTarget, sourcePath);
      return;
    }
    symlinkSync(sourceTarget, sourcePath);
    expect(await rpc(fixture.adapter, "station.assistant.driver.capability.inspect", {
      draftId: staged.draft.draftId,
      expectedRevision: reconfirmed.payload.draft.revision,
      model,
      instrumentName: "meter_a",
    })).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unsafe|source|corrupt/i) } });
  }, 180_000);
});
