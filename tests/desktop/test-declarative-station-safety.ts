import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
  DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
  DesktopDeclarativeStationSafetyProvider,
} from "../../src/desktop/declarative-station-safety.js";
import { runDeclarativeStationSafety } from "../../src/desktop/declarative-station-safety-runner.js";
import type { DesktopStationControlDescriptorV1 } from "../../src/desktop/contract.js";

describe("DesktopDeclarativeStationSafetyProvider", () => {
  it("binds the bundled identity and executes one safety operation ID once", async () => {
    const execute = vi.fn(async (mode: "health" | "safety") => ({
      safe: true,
      ruleId: "safe-values-v1",
      steps: mode === "safety" ? [{ stepId: "gate.voltage", status: "completed" as const }] : [],
      readbacks: [{ instrument: "gate", parameter: "voltage", value: 0, observedAt: new Date().toISOString() }],
    }));
    const provider = new DesktopDeclarativeStationSafetyProvider("snapshot-a", execute);

    expect(provider.providerId).toBe(DECLARATIVE_STATION_SAFETY_PROVIDER_ID);
    expect(provider.providerRevision).toBe(DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION);
    expect(provider.providerRevision).toMatch(/^[a-f0-9]{64}$/);
    expect((await provider.checkHealth("snapshot-a", false)).healthy).toBe(true);
    expect((await provider.abort("operation-a")).steps).toHaveLength(1);
    expect((await provider.finalize("operation-a", false)).steps).toHaveLength(1);
    expect((await provider.readFinal("operation-a")).readbacks[0]?.value).toBe(0);
    expect(execute.mock.calls.map(([mode]) => mode)).toEqual(["health", "safety"]);
  });

  it("fails closed for snapshot drift, preserve-state, and read-before-finalize", async () => {
    const provider = new DesktopDeclarativeStationSafetyProvider("snapshot-a", async () => ({
      safe: true,
      ruleId: "safe-values-v1",
      steps: [],
      readbacks: [],
    }));
    await expect(provider.checkHealth("snapshot-b", false)).rejects.toThrow(/snapshot identity/i);
    await expect(provider.finalize("operation-a", true)).rejects.toThrow(/does not preserve/i);
    await expect(provider.readFinal("operation-a")).rejects.toThrow(/before safety actions/i);
  });

  it("preflights every action before writing and reconciles against every configured safe value", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-declarative-preflight-"));
    const marker = join(root, "first-write.txt");
    const source = [
      "from pathlib import Path",
      "from qcodes.instrument import Instrument",
      "from qcodes.validators import Numbers",
      "class SafetyProbe(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self._first = 0.0",
      "        self._second = 0.0",
      `        self.add_parameter('first', get_cmd=lambda: self._first, set_cmd=self._set_first, vals=Numbers(-1, 1))`,
      "        self.add_parameter('second', get_cmd=lambda: self._second, set_cmd=lambda value: setattr(self, '_second', value), vals=Numbers(-1, 1))",
      "    def _set_first(self, value):",
      `        Path(${JSON.stringify(marker)}).write_text(str(value))`,
      "        self._first = value",
      "",
    ].join("\n");
    const executionPayload = {
      stationYaml: "instruments:\n  probe:\n    type: safety_driver.SafetyProbe\n",
      stationAssetRoots: [],
      drivers: [{
        moduleName: "safety_driver",
        sourceSha256: createHash("sha256").update(source).digest("hex"),
        source,
      }],
      packages: [],
    };
    const descriptor = (secondSafeValue: number): DesktopStationControlDescriptorV1 => ({
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [{ instrument: "probe", parameter: "first" }], identityQueries: [] },
      safetyProvider: {
        providerId: DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
        providerRevision: DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
        abortSummary: "Return both values to their reviewed safe state.",
        finalizationSummary: "Set and verify both values.",
        finalReadbacks: [
          { instrument: "probe", parameter: "first" },
          { instrument: "probe", parameter: "second" },
        ],
        preserveStateSupported: false,
        safetyPlan: {
          schemaVersion: "qdevbot.declarative-safety-plan/1",
          actions: [
            { instrument: "probe", parameter: "first", safeValue: 0 },
            { instrument: "probe", parameter: "second", safeValue: secondSafeValue },
          ],
        },
      },
    });
    const pythonPath = join(homedir(), "anaconda3", "envs", "instrMCPdev", "bin", "python");
    try {
      const invalidStop = await runDeclarativeStationSafety({
        pythonPath,
        executionPayload,
        descriptor: descriptor(100),
        mode: "safety",
        operationId: "invalid-stop",
      });
      expect(invalidStop.safe).toBe(false);
      expect(invalidStop.steps).toContainEqual(expect.objectContaining({
        stepId: "safe-value:probe.second",
        status: "failed",
      }));
      expect(existsSync(marker)).toBe(false);

      const ordinaryHealth = await runDeclarativeStationSafety({
        pythonPath,
        executionPayload,
        descriptor: descriptor(100),
        mode: "health",
        operationId: "ordinary-health",
      });
      expect(ordinaryHealth.safe).toBe(true);
      expect(ordinaryHealth.readbacks.map((entry) => entry.parameter)).toEqual(["first"]);

      const invalidReconcile = await runDeclarativeStationSafety({
        pythonPath,
        executionPayload,
        descriptor: descriptor(100),
        mode: "verify",
        operationId: "invalid-reconcile",
      });
      expect(invalidReconcile.safe).toBe(false);
      expect(invalidReconcile.readbacks.map((entry) => entry.parameter)).toEqual(["first"]);
      expect(invalidReconcile.steps).toContainEqual(expect.objectContaining({
        stepId: "verify-safe-value:probe.second",
        status: "failed",
      }));

      const validReconcile = await runDeclarativeStationSafety({
        pythonPath,
        executionPayload,
        descriptor: descriptor(0),
        mode: "verify",
        operationId: "valid-reconcile",
      });
      expect(validReconcile.safe).toBe(true);
      expect(validReconcile.readbacks.map((entry) => entry.parameter)).toEqual(["first"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
});
