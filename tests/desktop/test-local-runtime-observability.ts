import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  LocalDesktopRuntimeDriver,
  mergePublishedMeasurements,
  matchesFrontendAttestation,
  normalizeLiveReadbacks,
  normalizeMeasureItStatus,
  readNotebookEvidence,
  validateControlStartupStatus,
  validateControlToolNames,
  validateFreshReadbacks,
} from "../../src/desktop/local-runtime-driver.js";
import { instrMcpConsentPageState } from "../../src/mcp/consent-page-gate.js";

describe("Local Desktop runtime observability normalization", () => {
  it("reports error outputs as non-successful notebook evidence", () => {
    const projectPath = mkdtempSync(join(tmpdir(), "qdevbot-notebook-evidence-"));
    try {
      writeFileSync(join(projectPath, "experiment.ipynb"), JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [{
          cell_type: "code",
          execution_count: 1,
          metadata: {},
          source: "# qdevbot-tutorial-run: 11111111-1111-1111-1111-111111111111\nraise RuntimeError()",
          outputs: [{ output_type: "error", ename: "RuntimeError", evalue: "failed", traceback: [] }],
        }],
      }));
      expect(readNotebookEvidence(projectPath, "experiment.ipynb")).toMatchObject({
        executedCodeCells: 1,
        outputCount: 1,
        errorOutputCount: 1,
        tutorialRunIds: ["11111111-1111-1111-1111-111111111111"],
      });
    } finally {
      rmSync(projectPath, { recursive: true, force: true });
    }
  });

  it("rejects parent-origin values that could broaden the Jupyter frame policy", () => {
    expect(() => new LocalDesktopRuntimeDriver({ parentOrigin: "https://desktop.example/path" })).toThrow(/without credentials, path, query, or fragment/i);
    expect(() => new LocalDesktopRuntimeDriver({ parentOrigin: "https://desktop.example'; frame-src *" })).toThrow();
    expect(() => new LocalDesktopRuntimeDriver({ parentOrigin: "https://desktop.example" })).not.toThrow();
  });

  it("uses a stable managed identity while accepting automatic or explicit listener ports", () => {
    expect(new LocalDesktopRuntimeDriver().getRuntimeIdentity().endpoint).toEqual({
      url: "managed://instrmcp",
      transport: "stdio",
      local: true,
    });
    expect(() => new LocalDesktopRuntimeDriver({ mcpPort: 0 })).not.toThrow();
    expect(() => new LocalDesktopRuntimeDriver({ mcpPort: 43123 })).not.toThrow();
    expect(() => new LocalDesktopRuntimeDriver({ mcpPort: -1 })).toThrow(/port/i);
    expect(() => new LocalDesktopRuntimeDriver({ mcpPort: 65_536 })).toThrow(/port/i);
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

  it("keeps live MeasureIt progress authoritative while adding published series and maps", () => {
    expect(mergePublishedMeasurements([
      { measurementId: "scan", completed: 100, total: 100, unit: "%", status: "completed" },
    ], [{
      measurementId: "scan",
      completed: 2,
      total: 10,
      unit: "points",
      status: "running",
      series: { current: [{ x: 0, y: 1 }] },
      map: { xChannel: "x", yChannel: "y", valueChannel: "z", width: 1, height: 1, values: [1] },
    }])).toEqual([{
      measurementId: "scan",
      completed: 100,
      total: 100,
      unit: "%",
      status: "completed",
      series: { current: [{ x: 0, y: 1 }] },
      map: { xChannel: "x", yChannel: "y", valueChannel: "z", width: 1, height: 1, values: [1] },
    }]);
  });

  it("fails closed to an empty stream for malformed status shapes", () => {
    expect(normalizeMeasureItStatus(null)).toEqual([]);
    expect(normalizeMeasureItStatus({ sweeps: [] })).toEqual([]);
    expect(normalizeLiveReadbacks({ error: "kernel unavailable" })).toEqual([]);
  });

  it("requires every health readback to prove a non-stale live source", () => {
    const expected = [
      { instrument: "gate", parameter: "voltage" },
      { instrument: "meter", parameter: "current" },
    ];
    expect(validateFreshReadbacks([
      { query: { instrument: "gate", parameter: "voltage" }, value: 0.2, source: "live", stale: false },
      { query: { instrument: "meter", parameter: "current" }, value: null, source: "live", stale: false },
    ], expected)).toEqual([]);
    expect(validateFreshReadbacks([
      { query: { instrument: "gate", parameter: "voltage" }, value: 0.2, source: "cache", stale: true },
      { query: { instrument: "meter", parameter: "current" }, error: "offline" },
    ], expected)).toEqual([
      "gate.voltage: health requires a fresh live read; cached or stale data was returned.",
      "meter.current: offline",
    ]);
  });

  it("rejects missing, duplicate, misidentified, and valueless health readbacks", () => {
    const expected = [
      { instrument: "gate", parameter: "voltage" },
      { instrument: "meter", parameter: "current" },
    ];
    expect(validateFreshReadbacks([
      { query: { instrument: "gate", parameter: "voltage" }, value: 0.2, source: "live", stale: false },
    ], expected)).toContain("meter.current: declared live readback is missing.");
    expect(validateFreshReadbacks([
      { query: { instrument: "gate", parameter: "voltage" }, value: 0.2, source: "live", stale: false },
      { query: { instrument: "gate", parameter: "voltage" }, value: 0.3, source: "live", stale: false },
      { query: { instrument: "meter", parameter: "current" }, value: 1, source: "live", stale: false },
    ], expected)).toContain("gate.voltage: declared live readback was returned 2 times.");
    expect(validateFreshReadbacks([
      { query: { instrument: "other", parameter: "current" }, value: 1, source: "live", stale: false },
    ], expected)).toEqual(expect.arrayContaining([
      "other.current: response was not declared by the frozen Station health descriptor.",
      "gate.voltage: declared live readback is missing.",
      "meter.current: declared live readback is missing.",
    ]));
    expect(validateFreshReadbacks([
      { query: { instrument: "gate", parameter: "voltage" }, source: "live", stale: false },
      { query: { instrument: "meter", parameter: "current" }, value: 1, source: "live", stale: false },
    ], expected)).toContain("gate.voltage: live readback omitted a supported primitive value.");
  });

  it("requires the exact live MCP capability set and rejects dynamic tools", () => {
    const required = [
      "notebook_server_status",
      "notebook_kernel_status",
      "notebook_read_active_cell",
      "notebook_read_variable",
      "notebook_execute_code",
      "qcodes_instrument_info",
      "qcodes_get_parameter_info",
      "qcodes_get_parameter_values",
      "measureit_get_status",
    ];
    expect(validateControlToolNames(required)).toEqual([]);
    expect(validateControlToolNames([...required.filter((name) => name !== "measureit_get_status"), "dynamic_register_tool"]))
      .toEqual([
        "InstrMCP required tool is missing: measureit_get_status.",
        "InstrMCP dynamic tools are forbidden in a QDevBot control runtime.",
      ]);
  });

  it("accepts only startup evidence bound to the exact snapshot and completed phase", () => {
    expect(validateControlStartupStatus({
      schemaVersion: 1,
      state: "ready",
      phase: "complete",
      snapshotId: "snapshot-1",
      binding: "snapshot-1:nonce-1",
      mcpEndpoint: "http://127.0.0.1:43123/mcp",
    }, "snapshot-1", "snapshot-1:nonce-1")).toMatchObject({
      state: "ready",
      phase: "complete",
      mcpEndpoint: "http://127.0.0.1:43123/mcp",
    });

    expect(() => validateControlStartupStatus({
      schemaVersion: 1,
      state: "ready",
      phase: "mcp-start",
      snapshotId: "snapshot-1",
      binding: "snapshot-1:nonce-1",
      mcpEndpoint: "http://127.0.0.1:43123/mcp",
    }, "snapshot-1", "snapshot-1:nonce-1")).toThrow(/before completing every bootstrap phase/i);
    expect(() => validateControlStartupStatus({
      schemaVersion: 1,
      state: "ready",
      phase: "complete",
      snapshotId: "snapshot-1",
      binding: "snapshot-1:nonce-1",
    }, "snapshot-1", "snapshot-1:nonce-1")).toThrow(/endpoint/i);
    expect(() => validateControlStartupStatus({
      schemaVersion: 1,
      state: "ready",
      phase: "complete",
      snapshotId: "snapshot-1",
      binding: "snapshot-1:nonce-1",
      mcpEndpoint: "http://localhost:43123/mcp",
    }, "snapshot-1", "snapshot-1:nonce-1")).toThrow(/endpoint/i);
    expect(() => validateControlStartupStatus({
      schemaVersion: 1,
      state: "failed",
      phase: "station-load",
      snapshotId: "snapshot-2",
      binding: "snapshot-2:nonce-2",
      error: { type: "RuntimeError", message: "driver failed" },
    }, "snapshot-1", "snapshot-1:nonce-1")).toThrow(/does not match/i);
  });

  it("accepts InstrMCP's native toolbar attestation with the exact launch nonce and no Station snapshot id", () => {
    // The shape InstrMCP cdccd7c publishes (jupyter_mcp_extension.py
    // _publish_frontend_attestation_locked): no stationSnapshotId, plus package fields.
    const record = {
      type: "dict",
      repr_truncated: false,
      repr: "{'schemaVersion': 1, 'connected': True, 'target': 'mcp:toolbar_control', 'connectedAt': '2026-07-29T00:00:00Z', 'connectionCount': 1, 'nonce': 'nonce-123', 'package': {'name': 'instrmcp', 'version': '2.4.4', 'revision': 'cdccd7ca3dfdbda7ef75cc63225a571b7d8db21f'}}",
    };
    expect(matchesFrontendAttestation(record, "nonce-123")).toBe(true);
    expect(matchesFrontendAttestation(record, "nonce-other")).toBe(false);
    expect(matchesFrontendAttestation(
      { ...record, repr: record.repr.replace("'connected': True", "'connected': False").replace("'connectionCount': 1", "'connectionCount': 0") },
      "nonce-123",
    )).toBe(false);
    expect(matchesFrontendAttestation({ ...record, repr: record.repr.replace("'connected': True", "'connected': False") }, "nonce-123")).toBe(false);
    expect(matchesFrontendAttestation({ ...record, repr: record.repr.replace("'connectionCount': 1", "'connectionCount': 0") }, "nonce-123")).toBe(false);
    expect(matchesFrontendAttestation({ ...record, repr: record.repr.replace("'nonce': 'nonce-123'", "'nonce': None") }, "nonce-123")).toBe(false);
    expect(matchesFrontendAttestation({ ...record, repr_truncated: true }, "nonce-123")).toBe(false);
    expect(matchesFrontendAttestation({ ...record, repr: record.repr.slice(0, 80) }, "nonce-123")).toBe(false);
    expect(matchesFrontendAttestation({ ...record, type: "str" }, "nonce-123")).toBe(false);
  });

  it("reads the toolbar attestation with one parser in the Desktop gate and the gate for other clients: schemaVersion 10 is not 1", () => {
    const attestation = (schemaVersion: string, connected: "True" | "False") => ({
      type: "dict",
      repr_truncated: false,
      repr: `{'schemaVersion': ${schemaVersion}, 'connected': ${connected}, 'target': 'mcp:toolbar_control', 'connectedAt': '2026-10-03T00:00:00Z', 'connectionCount': ${connected === "True" ? 1 : 0}, 'nonce': 'nonce-123', 'package': {'name': 'instrmcp', 'version': '2.5.0'}}`,
    });
    // The current schema: the Desktop (with its nonce) and other clients agree.
    expect(matchesFrontendAttestation(attestation("1", "True"), "nonce-123")).toBe(true);
    expect(instrMcpConsentPageState(attestation("1", "True"))).toBe("attached");
    expect(instrMcpConsentPageState(attestation("1", "False"))).toBe("detached");
    // Any other schema version is not an attestation either gate understands.
    for (const other of ["10", "12", "1.5", "'1'", "2"]) {
      expect(matchesFrontendAttestation(attestation(other, "True"), "nonce-123")).toBe(false);
      expect(instrMcpConsentPageState(attestation(other, "True"))).toBe("unknown");
      expect(instrMcpConsentPageState(attestation(other, "False"))).toBe("unknown");
    }
  });
});
