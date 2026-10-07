import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync } from "node:fs";
import { openNoFollowSync } from "./platform-filesystem.js";

export const RUNTIME_OBSERVABILITY_SCHEMA = "qdevbot.observability/1" as const;
export const RUNTIME_OBSERVABILITY_MAX_BYTES = 8 * 1024 * 1024;
export const RUNTIME_MAP_MAX_CELLS = 16_384;

export interface PublishedObservability {
  updatedAt: string;
  measurements: Array<{
    measurementId: string;
    completed: number;
    total: number;
    unit?: string;
    status: "queued" | "running" | "completed" | "failed" | "aborted";
    series: Record<string, Array<{ x: number; y: number }>>;
    map?: {
      xChannel: string;
      yChannel: string;
      valueChannel: string;
      width: number;
      height: number;
      values: number[];
    };
  }>;
  outputs: Array<{
    outputId: string;
    measurementId: string;
    relativePath: string;
    sourceKind: "measureit" | "qdevbot" | "instrmcp";
    contentSha256: string;
  }>;
}

function boundedText(value: unknown, label: string, max = 200): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw new Error(`${label} is invalid.`);
  return value;
}

function finiteNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be finite.`);
  return value;
}

function exactKeys(record: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(record).filter((key) => !allowed.includes(key));
  if (unexpected.length > 0) throw new Error(`${label} contains unknown fields: ${unexpected.join(", ")}.`);
}

export function normalizePublishedObservability(value: unknown, expectedBinding: string): PublishedObservability {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Runtime observability envelope is malformed.");
  const record = value as Record<string, unknown>;
  exactKeys(record, ["schemaVersion", "binding", "updatedAt", "measurements", "outputs"], "Runtime observability envelope");
  if (record.schemaVersion !== RUNTIME_OBSERVABILITY_SCHEMA || record.binding !== expectedBinding) {
    throw new Error("Runtime observability envelope does not match the active frozen Station binding.");
  }
  const updatedAt = boundedText(record.updatedAt, "Runtime observability timestamp", 64);
  if (!Number.isFinite(Date.parse(updatedAt))) throw new Error("Runtime observability timestamp is invalid.");
  if (!Array.isArray(record.measurements) || record.measurements.length > 256) {
    throw new Error("Runtime observability measurement collection is invalid.");
  }
  if (!Array.isArray(record.outputs) || record.outputs.length > 256) {
    throw new Error("Runtime observability output collection is invalid.");
  }

  const measurementIds = new Set<string>();
  const measurements = record.measurements.map((rawMeasurement, measurementIndex) => {
    if (!rawMeasurement || typeof rawMeasurement !== "object" || Array.isArray(rawMeasurement)) {
      throw new Error(`Runtime observability measurement ${measurementIndex + 1} is malformed.`);
    }
    const measurement = rawMeasurement as Record<string, unknown>;
    exactKeys(measurement, ["measurementId", "completed", "total", "unit", "status", "series", "map"], `Runtime measurement ${measurementIndex + 1}`);
    const measurementId = boundedText(measurement.measurementId, "Runtime measurement ID");
    if (measurementIds.has(measurementId)) throw new Error(`Runtime measurement ID is duplicated: ${measurementId}.`);
    measurementIds.add(measurementId);
    const completed = finiteNumber(measurement.completed, `${measurementId} completed count`);
    const total = finiteNumber(measurement.total, `${measurementId} total count`);
    if (completed < 0 || total <= 0 || completed > total) throw new Error(`${measurementId} progress is invalid.`);
    if (!["queued", "running", "completed", "failed", "aborted"].includes(String(measurement.status))) {
      throw new Error(`${measurementId} status is invalid.`);
    }
    const rawSeries = measurement.series ?? {};
    if (!rawSeries || typeof rawSeries !== "object" || Array.isArray(rawSeries) || Object.keys(rawSeries).length > 512) {
      throw new Error(`${measurementId} series collection is invalid.`);
    }
    const series = Object.fromEntries(Object.entries(rawSeries as Record<string, unknown>).map(([channel, rawPoints]) => {
      boundedText(channel, `${measurementId} channel`);
      if (!Array.isArray(rawPoints) || rawPoints.length > 10_000) throw new Error(`${measurementId}.${channel} point collection is invalid.`);
      return [channel, rawPoints.map((rawPoint, pointIndex) => {
        if (!rawPoint || typeof rawPoint !== "object" || Array.isArray(rawPoint)) {
          throw new Error(`${measurementId}.${channel} point ${pointIndex + 1} is malformed.`);
        }
        const point = rawPoint as Record<string, unknown>;
        exactKeys(point, ["x", "y"], `${measurementId}.${channel} point ${pointIndex + 1}`);
        return {
          x: finiteNumber(point.x, `${measurementId}.${channel} x`),
          y: finiteNumber(point.y, `${measurementId}.${channel} y`),
        };
      })];
    }));
    let map: PublishedObservability["measurements"][number]["map"];
    if (measurement.map !== undefined) {
      if (!measurement.map || typeof measurement.map !== "object" || Array.isArray(measurement.map)) {
        throw new Error(`${measurementId} map is malformed.`);
      }
      const rawMap = measurement.map as Record<string, unknown>;
      exactKeys(rawMap, ["xChannel", "yChannel", "valueChannel", "width", "height", "values"], `${measurementId} map`);
      const width = finiteNumber(rawMap.width, `${measurementId} map width`);
      const height = finiteNumber(rawMap.height, `${measurementId} map height`);
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 512 || height > 512) {
        throw new Error(`${measurementId} map dimensions are invalid.`);
      }
      if (!Array.isArray(rawMap.values) || rawMap.values.length !== width * height) {
        throw new Error(`${measurementId} map value count does not match its dimensions.`);
      }
      if (width * height > RUNTIME_MAP_MAX_CELLS) throw new Error(`${measurementId} map exceeds ${RUNTIME_MAP_MAX_CELLS} cells.`);
      map = {
        xChannel: boundedText(rawMap.xChannel, `${measurementId} map x channel`),
        yChannel: boundedText(rawMap.yChannel, `${measurementId} map y channel`),
        valueChannel: boundedText(rawMap.valueChannel, `${measurementId} map value channel`),
        width,
        height,
        values: rawMap.values.map((item, index) => finiteNumber(item, `${measurementId} map value ${index + 1}`)),
      };
    }
    return {
      measurementId,
      completed,
      total,
      ...(measurement.unit === undefined
        ? {}
        : { unit: boundedText(measurement.unit, `${measurementId} unit`, 40) }),
      status: measurement.status as PublishedObservability["measurements"][number]["status"],
      series,
      ...(map ? { map } : {}),
    };
  });

  const outputIds = new Set<string>();
  const outputs = record.outputs.map((rawOutput, outputIndex) => {
    if (!rawOutput || typeof rawOutput !== "object" || Array.isArray(rawOutput)) {
      throw new Error(`Runtime output ${outputIndex + 1} is malformed.`);
    }
    const output = rawOutput as Record<string, unknown>;
    exactKeys(output, ["outputId", "measurementId", "relativePath", "sourceKind", "contentSha256"], `Runtime output ${outputIndex + 1}`);
    const outputId = boundedText(output.outputId, "Runtime output ID");
    if (outputIds.has(outputId)) throw new Error(`Runtime output ID is duplicated: ${outputId}.`);
    outputIds.add(outputId);
    const relativePath = boundedText(output.relativePath, `${outputId} output path`, 1000);
    if (relativePath.startsWith("/") || relativePath.split("/").includes("..")) throw new Error(`${outputId} output path is unsafe.`);
    if (!["measureit", "qdevbot", "instrmcp"].includes(String(output.sourceKind))) {
      throw new Error(`${outputId} output source is invalid.`);
    }
    const measurementId = boundedText(output.measurementId, `${outputId} measurement ID`);
    if (!measurementIds.has(measurementId)) throw new Error(`${outputId} references an unknown measurement: ${measurementId}.`);
    const contentSha256 = boundedText(output.contentSha256, `${outputId} content SHA-256`, 64);
    if (!/^[a-f0-9]{64}$/.test(contentSha256)) throw new Error(`${outputId} content SHA-256 is invalid.`);
    return {
      outputId,
      measurementId,
      relativePath,
      sourceKind: output.sourceKind as PublishedObservability["outputs"][number]["sourceKind"],
      contentSha256,
    };
  });
  return { updatedAt, measurements, outputs };
}

export function readPublishedObservability(path: string, expectedBinding: string): PublishedObservability | null {
  if (!existsSync(path)) return null;
  const descriptor = openNoFollowSync(path, constants.O_RDONLY);
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size < 2 || before.size > RUNTIME_OBSERVABILITY_MAX_BYTES) {
      throw new Error("Runtime observability file is not a bounded regular file.");
    }
    const raw = readFileSync(descriptor, "utf8");
    const after = fstatSync(descriptor);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error("Runtime observability file changed while it was read.");
    }
    return normalizePublishedObservability(JSON.parse(raw) as unknown, expectedBinding);
  } finally {
    closeSync(descriptor);
  }
}
