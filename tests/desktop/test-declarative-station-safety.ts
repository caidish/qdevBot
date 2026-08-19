import { describe, expect, it, vi } from "vitest";
import {
  DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
  DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
  DesktopDeclarativeStationSafetyProvider,
} from "../../src/desktop/declarative-station-safety.js";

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
});
