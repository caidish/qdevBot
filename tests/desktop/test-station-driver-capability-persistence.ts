import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DesktopRuntimeFingerprint } from "../../src/desktop/contract.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import {
  DesktopStationDriverCapabilityService,
  type DesktopStationDriverCapabilityInspection,
  type DesktopStationDriverReviewedCapabilityQuery,
} from "../../src/desktop/station-driver-capability-service.js";
import type { DesktopStructuredStationV1 } from "../../src/desktop/station-yaml-builder-service.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";
import { expectPrivateMode, expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

const roots: string[] = [];
let runtime: Omit<DesktopRuntimeFingerprint, "createdAt">;

beforeAll(() => {
  const pythonPath = suitePython();
  expect(existsSync(pythonPath)).toBe(true);
  const environment = new DesktopRuntimeEnvironmentService({
    configDirectory: temporaryRoot("qdevbot-capability-persistence-runtime-"),
  });
  const selected = suiteEnvironment();
  environment.select(selected.kind, selected.path);
  const { createdAt: _createdAt, ...fingerprint } = environment.fingerprint();
  runtime = fingerprint;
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

function capabilityInspection(): DesktopStationDriverCapabilityInspection {
  const source = [
    "from qcodes.instrument import Instrument",
    "class PersistedCapabilityDriver(Instrument):",
    "    def __init__(self, name, **kwargs):",
    "        super().__init__(name, **kwargs)",
    "        for parameter_name in ('voltage', 'current'):",
    "            self.add_parameter(parameter_name)",
    "",
  ].join("\n");
  const sourceSha256 = sha256(source);
  const driverRevisionId = sha256(`driver\0${sourceSha256}`);
  const model: DesktopStructuredStationV1 = {
    schemaVersion: "qdevbot.station-yaml-builder/1",
    instruments: [{
      name: "meter",
      driverRevisionId,
      init: [],
      parameters: [{ path: "voltage", unit: "V" }],
    }],
  };
  return {
    runtimeFingerprint: runtime,
    driver: {
      driverRevisionId,
      sourceSha256,
      moduleName: "persisted_capability_driver",
      className: "PersistedCapabilityDriver",
      source,
    },
    review: {
      reviewId: "11111111-1111-4111-8111-111111111111",
      driverRevisionId,
      sourceSha256,
      confirmed: true,
    },
    model,
    structuredModelSha256: sha256(canonicalJson(model)),
    instrumentName: "meter",
  };
}

function reviewQuery(
  input: DesktopStationDriverCapabilityInspection,
): DesktopStationDriverReviewedCapabilityQuery {
  return {
    driverRevisionId: input.driver.driverRevisionId,
    sourceSha256: input.driver.sourceSha256,
    reviewId: input.review.reviewId,
    runtimeFingerprintHash: input.runtimeFingerprint.fingerprintHash,
    structuredModelSha256: input.structuredModelSha256,
    instrumentName: input.instrumentName,
  };
}

describe.sequential("persistent reviewed Station driver capability observations", () => {
  it("survives a service restart while remaining an explicitly untrusted, exact human-reviewed observation", async () => {
    const storagePath = temporaryRoot("qdevbot-capability-persistence-");
    const input = capabilityInspection();
    const provider = new DesktopStationDriverCapabilityService({ storagePath });
    const inventory = await provider.inspect(input);
    const reviewedParameterPathsSha256 = sha256(canonicalJson(inventory.suggestedParameterPaths));
    expect(() => provider.confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: "0".repeat(64),
      confirmed: true,
    })).toThrow(/changed/i);
    const review = provider.confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: reviewedParameterPathsSha256,
      confirmed: true,
    });

    expect(inventory).toMatchObject({
      observationStatus: "observed",
      trustedInventoryCompletion: false,
      complete: false,
      runtimeVerified: false,
      allowedParameterPaths: [],
    });
    expect(review).toMatchObject({
      reviewer: "local-user",
      confirmed: true,
      allowedParameterPaths: expect.arrayContaining(["voltage", "current"]),
    });
    expectPrivateMode(join(storagePath, ".authority.key"), 0o600);
    expectPrivateMode(join(storagePath, "inventories"), 0o700);
    expectPrivateMode(join(storagePath, "reviews"), 0o700);

    const restarted = new DesktopStationDriverCapabilityService({ storagePath });
    const restored = restarted.findReviewedParameterCapability(reviewQuery(input));
    expect(restored).toEqual({ inventory, review });
    expect(restarted.listReviewedParameterCapabilities()).toEqual([{ inventory, review }]);
    expect(restarted.requireReviewedAllowedParameterPaths(restored!.inventory, restored!.review))
      .toEqual(review.allowedParameterPaths);
    expect(JSON.stringify(restored)).toContain('"trustedInventoryCompletion":false');
    expect(JSON.stringify(restored)).not.toMatch(/trustedImportCompletion\s*"?:\s*true|runtimeVerified\s*"?:\s*true/);
  }, 60_000);

  it("does not reuse an exact review after driver, source, source-review, runtime, model, or instrument drift", async () => {
    const storagePath = temporaryRoot("qdevbot-capability-drift-");
    const input = capabilityInspection();
    const provider = new DesktopStationDriverCapabilityService({ storagePath });
    const inventory = await provider.inspect(input);
    provider.confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: sha256(canonicalJson(inventory.suggestedParameterPaths)),
      confirmed: true,
    });
    const restarted = new DesktopStationDriverCapabilityService({ storagePath });
    const exact = reviewQuery(input);

    for (const drifted of [
      { ...exact, driverRevisionId: "1".repeat(64) },
      { ...exact, sourceSha256: "2".repeat(64) },
      { ...exact, reviewId: "22222222-2222-4222-8222-222222222222" },
      { ...exact, runtimeFingerprintHash: "3".repeat(64) },
      { ...exact, structuredModelSha256: "4".repeat(64) },
      { ...exact, instrumentName: "other_meter" },
    ]) {
      expect(restarted.findReviewedParameterCapability(drifted)).toBeNull();
    }
    expect(restarted.findReviewedParameterCapability(exact)).not.toBeNull();
  }, 60_000);

  it("rejects forged objects plus authenticated-record tampering and symlink substitution", async () => {
    const storagePath = temporaryRoot("qdevbot-capability-tamper-");
    const input = capabilityInspection();
    const provider = new DesktopStationDriverCapabilityService({ storagePath });
    const inventory = await provider.inspect(input);
    const review = provider.confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: sha256(canonicalJson(inventory.suggestedParameterPaths)),
      confirmed: true,
    });
    const restarted = new DesktopStationDriverCapabilityService({ storagePath });
    const exact = restarted.findReviewedParameterCapability(reviewQuery(input))!;

    expect(() => restarted.requireReviewedAllowedParameterPaths(
      { ...exact.inventory, observedAt: new Date(0).toISOString() },
      exact.review,
    )).toThrow(/invalid|stale/i);
    expect(() => restarted.requireReviewedAllowedParameterPaths(exact.inventory, {
      ...exact.review,
      allowedParameterPaths: [...exact.review.allowedParameterPaths, "forged"],
    })).toThrow(/invalid|stale/i);
    expect(() => restarted.confirmObservedParameterReview({
      expectedInventoryId: "f".repeat(64),
      expectedSuggestedParameterPathsSha256: sha256(canonicalJson(["forged"])),
      confirmed: true,
    })).toThrow(/host-owned/i);

    const reviewPath = join(storagePath, "reviews", readdirSync(join(storagePath, "reviews"))[0]!);
    const originalReviewRecord = readFileSync(reviewPath, "utf8");
    const tamperedEnvelope = JSON.parse(originalReviewRecord) as { payload: { review: { allowedParameterPaths: string[] } } };
    tamperedEnvelope.payload.review.allowedParameterPaths.push("forged");
    writeFileSync(reviewPath, `${JSON.stringify(tamperedEnvelope)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(reviewPath, 0o600);
    expect(() => new DesktopStationDriverCapabilityService({ storagePath })
      .findReviewedParameterCapability(reviewQuery(input))).toThrow(/authentication|corrupt/i);
    expect(() => new DesktopStationDriverCapabilityService({ storagePath })
      .listReviewedParameterCapabilities()).toThrow(/authentication|corrupt/i);

    writeFileSync(reviewPath, originalReviewRecord, { encoding: "utf8", mode: 0o600 });
    const reviewTarget = join(storagePath, "review-target.json");
    renameSync(reviewPath, reviewTarget);
    if (!symlinksAllowed(storagePath)) {
      expectSymlinkPlantingRefused(reviewTarget, reviewPath);
    } else {
      symlinkSync(reviewTarget, reviewPath);
      expect(() => new DesktopStationDriverCapabilityService({ storagePath })
        .findReviewedParameterCapability(reviewQuery(input))).toThrow(/unsafe|corrupt/i);
      expect(() => new DesktopStationDriverCapabilityService({ storagePath })
        .listReviewedParameterCapabilities()).toThrow(/unsafe/i);
      unlinkSync(reviewPath);
    }
    renameSync(reviewTarget, reviewPath);
    const wrongReviewPath = join(storagePath, "reviews", `${"0".repeat(64)}.json`);
    renameSync(reviewPath, wrongReviewPath);
    expect(() => new DesktopStationDriverCapabilityService({ storagePath })
      .listReviewedParameterCapabilities()).toThrow(/lookup identity|corrupt/i);
    renameSync(wrongReviewPath, reviewPath);
    const inventoryPath = join(storagePath, "inventories", readdirSync(join(storagePath, "inventories"))[0]!);
    const originalInventoryRecord = readFileSync(inventoryPath, "utf8");
    const tamperedInventoryEnvelope = JSON.parse(originalInventoryRecord) as { payload: { instrumentName: string } };
    tamperedInventoryEnvelope.payload.instrumentName = "forged_meter";
    writeFileSync(inventoryPath, `${JSON.stringify(tamperedInventoryEnvelope)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(inventoryPath, 0o600);
    expect(() => new DesktopStationDriverCapabilityService({ storagePath }).confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: review.reviewedParameterPathsSha256,
      confirmed: true,
    })).toThrow(/authentication|corrupt/i);

    writeFileSync(inventoryPath, originalInventoryRecord, { encoding: "utf8", mode: 0o600 });
    const inventoryTarget = join(storagePath, "inventory-target.json");
    renameSync(inventoryPath, inventoryTarget);
    if (!symlinksAllowed(storagePath)) {
      expectSymlinkPlantingRefused(inventoryTarget, inventoryPath);
      return;
    }
    symlinkSync(inventoryTarget, inventoryPath);
    expect(() => new DesktopStationDriverCapabilityService({ storagePath }).confirmObservedParameterReview({
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: review.reviewedParameterPathsSha256,
      confirmed: true,
    })).toThrow(/unsafe|corrupt/i);
  }, 60_000);

  it("rejects a symlinked persistent authority root before creating or reading keys", () => {
    const root = temporaryRoot("qdevbot-capability-symlink-root-");
    const target = join(root, "target");
    const storagePath = join(root, "capability-store");
    mkdirSync(target, { mode: 0o700 });
    if (!symlinksAllowed(root)) {
      expectSymlinkPlantingRefused(target, storagePath);
      return;
    }
    symlinkSync(target, storagePath);

    expect(() => new DesktopStationDriverCapabilityService({ storagePath })).toThrow(/unsafe/i);
  });
});
