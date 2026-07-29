import { describe, expect, it } from "vitest";
import { LocalDesktopRuntimeDriver, normalizeLiveReadbacks, normalizeMeasureItStatus } from "../../src/desktop/local-runtime-driver.js";

describe("Local Desktop runtime observability normalization", () => {
  it("rejects parent-origin values that could broaden the Jupyter frame policy", () => {
    expect(() => new LocalDesktopRuntimeDriver({ parentOrigin: "https://desktop.example/path" })).toThrow(/without credentials, path, query, or fragment/i);
    expect(() => new LocalDesktopRuntimeDriver({ parentOrigin: "https://desktop.example'; frame-src *" })).toThrow();
    expect(() => new LocalDesktopRuntimeDriver({ parentOrigin: "https://desktop.example" })).not.toThrow();
  });

  it("groups only finite primitive fresh readbacks using the real InstrMCP query envelope", () => {
    expect(normalizeLiveReadbacks([
      { query: { instrument: "gate", parameter: "voltage" }, value: 0.2, source: "instrument", stale: false },
      { query: { instrument: "gate", parameter: "enabled" }, value: true, source: "instrument", stale: false },
      { query: { instrument: "gate", parameter: "bad" }, value: Number.NaN },
      { query: { instrument: "source", parameter: "current" }, error: "offline" },
    ])).toEqual([{ instrumentId: "gate", values: { enabled: true, voltage: 0.2 } }]);
  });

  it("normalizes actual MeasureIt detailed status states and progress without inventing point counts", () => {
    expect(normalizeMeasureItStatus({
      active: true,
      sweeps: {
        sweep_b: { variable_name: "sweep_b", state: "ramping", progress: 0.125 },
        sweep_a: { variable_name: "sweep_a", state: "completed", progress: 100 },
        sweep_c: { variable_name: "sweep_c", state: "error", progress: 70 },
      },
    })).toEqual([
      { measurementId: "sweep_a", completed: 100, total: 100, unit: "%", status: "completed" },
      { measurementId: "sweep_b", completed: 13, total: 100, unit: "%", status: "running" },
      { measurementId: "sweep_c", completed: 70, total: 100, unit: "%", status: "failed" },
    ]);
  });

  it("fails closed to an empty stream for malformed status shapes", () => {
    expect(normalizeMeasureItStatus(null)).toEqual([]);
    expect(normalizeMeasureItStatus({ sweeps: [] })).toEqual([]);
    expect(normalizeLiveReadbacks({ error: "kernel unavailable" })).toEqual([]);
  });
});
