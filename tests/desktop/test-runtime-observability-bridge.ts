import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  normalizePublishedObservability,
  readPublishedObservability,
  RUNTIME_OBSERVABILITY_SCHEMA,
} from "../../src/desktop/runtime-observability-bridge.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function validEnvelope() {
  return {
    schemaVersion: RUNTIME_OBSERVABILITY_SCHEMA,
    binding: "snapshot-1:nonce-1",
    updatedAt: "2026-07-29T02:00:00.000Z",
    measurements: [{
      measurementId: "gate-map",
      completed: 4,
      total: 4,
      unit: "points",
      status: "completed",
      series: { current: [{ x: 0, y: 1 }, { x: 1, y: 2 }] },
      map: {
        xChannel: "gate_x",
        yChannel: "gate_y",
        valueChannel: "current",
        width: 2,
        height: 2,
        values: [1, 2, 3, 4],
      },
    }],
    outputs: [{
      outputId: "gate-map-csv-v1",
      measurementId: "gate-map",
      relativePath: "data/gate-map/scan.csv",
      sourceKind: "qdevbot",
      contentSha256: "a".repeat(64),
    }],
  };
}

describe("QDevBot-owned runtime observability bridge", () => {
  it("normalizes an exact bound series/map/output envelope", () => {
    expect(normalizePublishedObservability(validEnvelope(), "snapshot-1:nonce-1")).toMatchObject({
      measurements: [{
        measurementId: "gate-map",
        status: "completed",
        series: { current: [{ x: 0, y: 1 }, { x: 1, y: 2 }] },
        map: { width: 2, height: 2, values: [1, 2, 3, 4] },
      }],
      outputs: [{ outputId: "gate-map-csv-v1", measurementId: "gate-map", sourceKind: "qdevbot" }],
    });
  });

  it("rejects foreign bindings, invalid map geometry, non-finite data, and traversal outputs", () => {
    expect(() => normalizePublishedObservability(validEnvelope(), "snapshot-2:nonce-2")).toThrow(/active frozen Station binding/i);
    const badMap = validEnvelope();
    badMap.measurements[0]!.map.values.pop();
    expect(() => normalizePublishedObservability(badMap, "snapshot-1:nonce-1")).toThrow(/value count/i);
    const nonFinite = validEnvelope();
    nonFinite.measurements[0]!.series.current[0]!.y = Number.NaN;
    expect(() => normalizePublishedObservability(nonFinite, "snapshot-1:nonce-1")).toThrow(/must be finite/i);
    const traversal = validEnvelope();
    traversal.outputs[0]!.relativePath = "../outside.csv";
    expect(() => normalizePublishedObservability(traversal, "snapshot-1:nonce-1")).toThrow(/unsafe/i);
    const orphan = validEnvelope();
    orphan.outputs[0]!.measurementId = "missing-map";
    expect(() => normalizePublishedObservability(orphan, "snapshot-1:nonce-1")).toThrow(/unknown measurement/i);
    const oversizedMap = validEnvelope();
    oversizedMap.measurements[0]!.map.width = 129;
    oversizedMap.measurements[0]!.map.height = 128;
    oversizedMap.measurements[0]!.map.values = Array.from({ length: 129 * 128 }, () => 1);
    expect(() => normalizePublishedObservability(oversizedMap, "snapshot-1:nonce-1")).toThrow(/exceeds 16384 cells/i);
    const unknownField = validEnvelope() as ReturnType<typeof validEnvelope> & { extra?: boolean };
    unknownField.extra = true;
    expect(() => normalizePublishedObservability(unknownField, "snapshot-1:nonce-1")).toThrow(/unknown fields/i);
    const zeroTotal = validEnvelope();
    zeroTotal.measurements[0]!.completed = 0;
    zeroTotal.measurements[0]!.total = 0;
    expect(() => normalizePublishedObservability(zeroTotal, "snapshot-1:nonce-1")).toThrow(/progress is invalid/i);
    const invalidUnit = validEnvelope() as ReturnType<typeof validEnvelope> & { measurements: Array<{ unit: unknown }> };
    invalidUnit.measurements[0]!.unit = 5;
    expect(() => normalizePublishedObservability(invalidUnit, "snapshot-1:nonce-1")).toThrow(/unit is invalid/i);
    const invalidDigest = validEnvelope();
    invalidDigest.outputs[0]!.contentSha256 = "not-a-digest";
    expect(() => normalizePublishedObservability(invalidDigest, "snapshot-1:nonce-1")).toThrow(/SHA-256 is invalid/i);
  });

  it("reads only a regular non-symlink bounded file", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-observability-"));
    roots.push(root);
    const path = join(root, "observability.json");
    writeFileSync(path, JSON.stringify(validEnvelope()));
    expect(readPublishedObservability(path, "snapshot-1:nonce-1")?.measurements[0]?.map?.values).toEqual([1, 2, 3, 4]);
    const link = join(root, "link.json");
    if (symlinksAllowed(root)) {
      symlinkSync(path, link);
      expect(() => readPublishedObservability(link, "snapshot-1:nonce-1")).toThrow();
    } else {
      expectSymlinkPlantingRefused(path, link);
    }
  });
});
