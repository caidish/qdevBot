import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopStationControlDescriptorV1 } from "../../src/desktop/contract.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import {
  SIMULATED_STATION_DRIVER_FILENAME,
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  simulatedStationControlDescriptor,
} from "../../src/desktop/simulated-station-provider.js";

const roots: string[] = [];
function tempRoot(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  roots.push(path);
  return path;
}

const descriptor: DesktopStationControlDescriptorV1 = {
  schemaVersion: "qdevbot.station-control/1",
  health: { readbacks: [{ instrument: "source", parameter: "voltage" }], identityQueries: [] },
  safetyProvider: {
    providerId: "test.reviewed-provider",
    providerRevision: "a".repeat(64),
    abortSummary: "Abort the test source",
    finalizationSummary: "Return the test source to its reviewed safe state",
    finalReadbacks: [{ instrument: "source", parameter: "voltage" }],
    preserveStateSupported: false,
  },
};

const stationYaml = [
  "instruments:",
  "  source:",
  "    type: qcodes.instrument_drivers.mock_instruments.DummyInstrument",
  "    init:",
  "      gates: [voltage]",
  "",
].join("\n");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("DesktopStationRegistry", () => {
  it("persists an importable Station without pretending it is control-ready", () => {
    const registry = new DesktopStationRegistry(tempRoot("qdevbot-stations-"));
    const station = registry.persistValidatedProfile({
      name: "Imported lab",
      stationYaml,
      stationType: "local",
      controlReadiness: "missing-safety",
    });

    expect(station.controlReadiness).toBe("missing-safety");
    expect(station.controlDescriptorHash).toBeUndefined();
    expect(() => registry.snapshot(tempRoot("qdevbot-project-"), station.stationId, {
      interpreter: "/managed/python",
      dependencies: [],
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    })).toThrow(/not control-ready: missing-safety/i);
  });

  it("reuses the same active imported source when a delayed UI retries the request", () => {
    const registry = new DesktopStationRegistry(tempRoot("qdevbot-stations-"));
    const input = {
      name: "Imported lab",
      stationYaml,
      stationType: "local" as const,
      origin: "import" as const,
      controlReadiness: "missing-safety" as const,
    };

    const first = registry.persistValidatedProfile(input);
    const retry = registry.persistValidatedProfile(input);

    expect(retry.stationId).toBe(first.stationId);
    expect(registry.list()).toHaveLength(1);
  });

  it("rejects an unregistered provider at the control-ready persistence boundary", () => {
    const registry = new DesktopStationRegistry(tempRoot("qdevbot-stations-"));
    expect(() => registry.persistValidatedProfile({
      name: "Reviewed Station",
      stationYaml,
      stationType: "local",
      controlReadiness: "ready",
      controlDescriptor: descriptor,
    })).toThrow(/exact bundled Station safety provider/i);
  });

  it("freezes the bundled simulator driver source and hash with a tutorial snapshot", () => {
    const registry = new DesktopStationRegistry(tempRoot("qdevbot-stations-"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
    expect(station.executionTrustStatus).toBe("bundled-pinned");
    const snapshot = registry.snapshot(tempRoot("qdevbot-project-"), station.stationId, {
      interpreter: "/managed/python",
      dependencies: ["qcodes==0.56.0"],
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    });

    expect(readFileSync(snapshot.profilePath, "utf8")).toContain("QDevBotSimulatedInstrument");
    expect(JSON.parse(readFileSync(snapshot.controlDescriptorPath, "utf8"))).toEqual(simulatedStationControlDescriptor());
    expect(snapshot.controlDescriptorHash).toBe(station.controlDescriptorHash);
    expect(snapshot.dependencies).toEqual(["qcodes==0.56.0"]);
    expect(snapshot.driverSources).toEqual([
      expect.objectContaining({
        relativePath: "qdevbot_desktop_simulator.py",
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    ]);
  });

  it("requires the bundled simulator managed endpoint as part of its fixed trust path", () => {
    const registry = new DesktopStationRegistry(tempRoot("qdevbot-stations-"));
    expect(() => registry.persistValidatedProfile({
      name: "Lookalike simulator",
      stationType: "simulated",
      stationYaml: SIMULATED_STATION_PROFILE_YAML,
      controlReadiness: "ready",
      controlDescriptor: simulatedStationControlDescriptor(),
      driverSources: [{
        relativePath: SIMULATED_STATION_DRIVER_FILENAME,
        source: SIMULATED_STATION_DRIVER_SOURCE,
      }],
      endpoint: { url: "https://example.invalid/mcp", transport: "http", local: false },
    })).toThrow(/exact bundled Station/i);
  });

  it("rejects endpoint credentials instead of persisting them in Station metadata", () => {
    const registry = new DesktopStationRegistry(tempRoot("qdevbot-stations-"));

    expect(() => registry.addEndpoint("Remote", {
      url: "https://station.example.test/mcp",
      transport: "http",
      local: false,
      headers: { Authorization: "Bearer do-not-persist" },
    })).toThrow(/credential reference/i);
    expect(() => registry.addEndpoint("Remote", {
      url: "https://station.example.test/mcp?token=do-not-persist",
      transport: "http",
      local: false,
    })).toThrow(/credential reference/i);
    expect(() => registry.addEndpoint("Remote", {
      url: "https://user:secret@station.example.test/mcp",
      transport: "http",
      local: false,
    })).toThrow(/credential reference/i);
    expect(() => registry.addEndpoint("Remote", {
      url: "file:///tmp/mcp.sock",
      transport: "stdio",
      local: true,
    })).toThrow(/remote Station/i);
    expect(registry.list()).toEqual([]);
  });

  it("persists only an opaque credential reference for a remote endpoint", () => {
    const root = tempRoot("qdevbot-stations-");
    const registry = new DesktopStationRegistry(root);
    const credentialRef = "station-cred-00000000-0000-4000-8000-000000000000";

    const station = registry.addEndpoint("  Shared remote  ", {
      url: "https://station.example.test/mcp",
      transport: "sse",
      local: false,
      credentialRef,
    });

    expect(station.name).toBe("Shared remote");
    expect(station.endpoint).toEqual({
      url: "https://station.example.test/mcp",
      transport: "sse",
      local: false,
      credentialRef,
    });
    const persisted = readFileSync(join(root, station.stationId, "station.json"), "utf8");
    expect(persisted).toContain(credentialRef);
    expect(persisted).not.toMatch(/authorization|bearer|secret/i);
  });

  it("reuses one reviewed revision while keeping Project snapshots independent", () => {
    const registry = new DesktopStationRegistry(tempRoot("qdevbot-stations-"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready", "Shared reviewed Station");
    const runtime = {
      interpreter: "/managed/python",
      dependencies: ["qcodes==0.56.0"],
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http" as const, local: true },
    };

    const projectA = registry.snapshot(tempRoot("qdevbot-project-a-"), station.stationId, runtime);
    const projectB = registry.snapshot(tempRoot("qdevbot-project-b-"), station.stationId, runtime);
    const frozenProfile = readFileSync(station.profilePath, "utf8");
    writeFileSync(station.profilePath, `${frozenProfile}# changed after snapshots\n`, "utf8");

    expect(projectA.snapshotId).not.toBe(projectB.snapshotId);
    expect(readFileSync(projectA.profilePath, "utf8")).toBe(frozenProfile);
    expect(readFileSync(projectB.profilePath, "utf8")).toBe(frozenProfile);
    expect(() => registry.snapshot(tempRoot("qdevbot-project-c-"), station.stationId, runtime)).toThrow(/changed after validation/i);
  });

  it("keeps archived and recently deleted Stations recoverable in the registry", () => {
    const registry = new DesktopStationRegistry(tempRoot("qdevbot-stations-manage-"));
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready", "Managed Station");

    expect(registry.manage(station.stationId, "pin").pinned).toBe(true);
    expect(registry.manage(station.stationId, "archive").archivedAt).toEqual(expect.any(String));
    expect(registry.manage(station.stationId, "delete").deletedAt).toEqual(expect.any(String));
    const restored = registry.manage(station.stationId, "restore");
    expect(restored.archivedAt).toBeUndefined();
    expect(restored.deletedAt).toBeUndefined();
    expect(registry.get(station.stationId).name).toBe("Managed Station");
  });
});
