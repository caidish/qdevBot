import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopCredentialStore } from "../../src/desktop/credential-store.js";
import { DesktopStationHealthService } from "../../src/desktop/station-health-service.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import {
  DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
  DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
} from "../../src/desktop/declarative-station-safety.js";
import {
  SimulatedStationProviderService,
  simulatedStationControlDescriptor,
} from "../../src/desktop/simulated-station-provider.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-station-health-"));
  roots.push(root);
  const credentialStore = new DesktopCredentialStore(join(root, "config"));
  const registry = new DesktopStationRegistry(join(root, "stations"));
  const projectPath = join(root, "project");
  return { root, credentialStore, registry, projectPath };
}

function readyLocalStation(registry: DesktopStationRegistry, root: string) {
  const station = registry.persistValidatedProfile({
    name: "Ready Local",
    stationType: "local",
    stationYaml: "instruments:\n  mock_dac1:\n    type: qcodes.instrument_drivers.mock_instruments.MockDAC\n",
    controlReadiness: "driver-unverified",
  });
  const providerRevision = "a".repeat(64);
  const descriptorPath = join(root, "station.control.json");
  const descriptor = {
    schemaVersion: "qdevbot.station-control/1" as const,
    health: {
      readbacks: [{ instrument: "mock_dac1", parameter: "ch01.voltage" }],
      identityQueries: [],
    },
    safetyProvider: {
      providerId: "qdevbot.test-local",
      providerRevision,
      abortSummary: "Return voltage to zero.",
      finalizationSummary: "Return voltage to zero.",
      finalReadbacks: [{ instrument: "mock_dac1", parameter: "ch01.voltage" }],
      preserveStateSupported: false,
    },
  };
  const bytes = `${JSON.stringify(descriptor)}\n`;
  writeFileSync(descriptorPath, bytes);
  return {
    ...station,
    stationRevisionId: "b".repeat(64),
    controlReadiness: "ready" as const,
    controlDescriptorPath: descriptorPath,
    controlDescriptorHash: createHash("sha256").update(bytes).digest("hex"),
    safetyProvider: { providerId: descriptor.safetyProvider.providerId, providerRevision },
  };
}

function readyDeclarativeStation(registry: DesktopStationRegistry, root: string) {
  const station = registry.persistValidatedProfile({
    name: "Ready Declarative Local",
    stationType: "local",
    stationYaml: "instruments:\n  mock_dac1:\n    type: qcodes.instrument_drivers.mock_instruments.MockDAC\n",
    controlReadiness: "driver-unverified",
  });
  const descriptorPath = join(root, "station.declarative.control.json");
  const descriptor = {
    schemaVersion: "qdevbot.station-control/1" as const,
    health: {
      readbacks: [{ instrument: "mock_dac1", parameter: "ch01.voltage" }],
      identityQueries: [],
    },
    safetyProvider: {
      providerId: DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
      providerRevision: DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
      abortSummary: "Return voltage to zero.",
      finalizationSummary: "Return voltage to zero.",
      finalReadbacks: [{ instrument: "mock_dac1", parameter: "ch01.voltage" }],
      preserveStateSupported: false,
      safetyPlan: {
        schemaVersion: "qdevbot.declarative-safety-plan/1" as const,
        actions: [{ instrument: "mock_dac1", parameter: "ch01.voltage", safeValue: 0 }],
      },
    },
  };
  const bytes = `${JSON.stringify(descriptor)}\n`;
  writeFileSync(descriptorPath, bytes);
  return {
    station: {
      ...station,
      stationRevisionId: "c".repeat(64),
      controlReadiness: "ready" as const,
      controlDescriptorPath: descriptorPath,
      controlDescriptorHash: createHash("sha256").update(bytes).digest("hex"),
      safetyProvider: {
        providerId: DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
        providerRevision: DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
      },
    },
    descriptor,
  };
}

describe("DesktopStationHealthService", () => {
  it("reads the exact simulator provider state without constructing a kernel or Agent", async () => {
    const { credentialStore, registry, projectPath } = setup();
    const station = registry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const service = new DesktopStationHealthService({ credentialStore });

    await expect(service.check(station, projectPath, false)).resolves.toMatchObject({
      endpointStatus: "reachable",
      failures: [],
      instruments: [{ id: "demo_gate", status: "healthy", readings: { dac1: 0 } }],
    });

    const provider = new SimulatedStationProviderService(
      join(projectPath, ".qdevbot", "runtime", "simulators", `${station.stationId}.json`),
    );
    const endpoint = await provider.start();
    await fetch(`${endpoint.url}/v1/parameter/demo_gate/dac1`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ value: 0.4 }),
    });
    await provider.stop();

    await expect(service.check(station, projectPath, false)).resolves.toMatchObject({
      endpointStatus: "reachable",
      failures: ["demo_gate is outside the reviewed safe state."],
      instruments: [{ id: "demo_gate", status: "degraded", readings: { dac1: 0.4 } }],
    });
  });

  it("performs a real read-only remote MCP probe with private credential resolution", async () => {
    const { credentialStore, registry, projectPath } = setup();
    const credentialRef = credentialStore.putStationEndpoint({ Authorization: "Bearer private" });
    const station = registry.addEndpoint("Remote Lab", {
      url: "https://lab.example/mcp",
      transport: "http",
      local: false,
      credentialRef,
    });
    const disconnect = vi.fn(async () => {});
    const factory = vi.fn(() => ({
      connect: vi.fn(async () => {}),
      disconnect,
      getToolNames: () => ["notebook_server_status", "qcodes_instrument_info"],
      callUnfiltered: vi.fn(async (name: string) => name === "notebook_server_status"
        ? { content: [{ type: "text", text: JSON.stringify({ status: "running", mode: "safe" }) }] }
        : { content: [{ type: "text", text: JSON.stringify({ instruments: [{ name: "magnet", type: "LabMagnet" }] }) }] }),
    }));
    const service = new DesktopStationHealthService({ credentialStore, adapterFactory: factory });

    const health = await service.check(station, projectPath, false);

    expect(factory).toHaveBeenCalledWith({
      url: "https://lab.example/mcp",
      headers: { authorization: "Bearer private" },
    });
    expect(health).toMatchObject({
      endpointStatus: "reachable",
      failures: [],
      instruments: [{ id: "magnet", name: "magnet", status: "healthy" }],
    });
    expect(disconnect).toHaveBeenCalledOnce();
    expect(JSON.stringify(health)).not.toContain("private");
  });

  it("keeps remote reachability distinct from a missing required read tool", async () => {
    const { credentialStore, registry, projectPath } = setup();
    const station = registry.addEndpoint("Incomplete Remote", {
      url: "https://lab.example/mcp",
      transport: "http",
      local: false,
    });
    const service = new DesktopStationHealthService({
      credentialStore,
      adapterFactory: () => ({
        connect: vi.fn(async () => {}),
        disconnect: vi.fn(async () => {}),
        getToolNames: () => ["notebook_server_status"],
        callUnfiltered: vi.fn(),
      }),
    });

    await expect(service.check(station, projectPath, false)).resolves.toMatchObject({
      endpointStatus: "reachable",
      failures: ["Remote InstrMCP required read-only tool is missing: qcodes_instrument_info."],
    });
  });

  it("does not construct or claim health for an unverified local Station", async () => {
    const { credentialStore, registry, projectPath } = setup();
    const station = registry.persistValidatedProfile({
      name: "Unverified Local",
      stationType: "local",
      stationYaml: "instruments:\n  meter:\n    type: example.Meter\n",
      controlReadiness: "driver-unverified",
    });
    const service = new DesktopStationHealthService({ credentialStore });

    await expect(service.check(station, projectPath, true)).resolves.toMatchObject({
      endpointStatus: "not-configured",
      instruments: [],
      failures: [expect.stringMatching(/driver-unverified.*driver probe.*safety provider/i)],
    });
  });

  it("uses the exact reviewed provider for a read-only ready local Station health check", async () => {
    const { root, credentialStore, registry, projectPath } = setup();
    const station = readyLocalStation(registry, root);
    const checkHealth = vi.fn(async () => ({
      healthy: true,
      readbacks: [{ instrument: "mock_dac1", parameter: "ch01.voltage", value: 0 }],
    }));
    const loader = vi.fn(async () => ({
      providerId: station.safetyProvider.providerId,
      providerRevision: station.safetyProvider.providerRevision,
      checkHealth,
      abort: vi.fn(),
      finalize: vi.fn(),
      readFinal: vi.fn(),
    }));
    const service = new DesktopStationHealthService({
      credentialStore,
      localProviderLoader: loader,
    });

    await expect(service.check(station, projectPath, true)).resolves.toMatchObject({
      endpointStatus: "reachable",
      failures: [],
      instruments: [{ id: "mock_dac1", status: "healthy", readings: { "ch01.voltage": 0 } }],
    });
    expect(loader).toHaveBeenCalledWith({
      providerId: station.safetyProvider.providerId,
      providerRevision: station.safetyProvider.providerRevision,
      implementationSha256: station.safetyProvider.providerRevision,
    });
    expect(checkHealth).toHaveBeenCalledWith(station.stationRevisionId, true);
  });

  it("uses the bundled declarative runner instead of looking for an external provider package", async () => {
    const { root, credentialStore, registry, projectPath } = setup();
    const { station, descriptor } = readyDeclarativeStation(registry, root);
    const externalLoader = vi.fn(async () => {
      throw new Error("external provider package must not be loaded");
    });
    const declarativeLoader = vi.fn(async () => ({
      providerId: DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
      providerRevision: DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
      checkHealth: vi.fn(async () => ({
        healthy: true,
        readbacks: [{ instrument: "mock_dac1", parameter: "ch01.voltage", value: 0 }],
      })),
      abort: vi.fn(),
      finalize: vi.fn(),
      readFinal: vi.fn(),
    }));
    const service = new DesktopStationHealthService({
      credentialStore,
      localProviderLoader: externalLoader,
      declarativeProviderLoader: declarativeLoader,
    });

    await expect(service.check(station, projectPath, false)).resolves.toMatchObject({
      endpointStatus: "reachable",
      failures: [],
      instruments: [{ id: "mock_dac1", status: "healthy", readings: { "ch01.voltage": 0 } }],
    });
    expect(declarativeLoader).toHaveBeenCalledWith({ station, descriptor });
    expect(externalLoader).not.toHaveBeenCalled();
  });

  it("rejects local provider readbacks outside the reviewed control descriptor", async () => {
    const { root, credentialStore, registry, projectPath } = setup();
    const station = readyLocalStation(registry, root);
    const service = new DesktopStationHealthService({
      credentialStore,
      localProviderLoader: async () => ({
        providerId: station.safetyProvider.providerId,
        providerRevision: station.safetyProvider.providerRevision,
        checkHealth: async () => ({
          healthy: true,
          readbacks: [{ instrument: "mock_dac1", parameter: "undeclared", value: 0 }],
        }),
        abort: vi.fn(),
        finalize: vi.fn(),
        readFinal: vi.fn(),
      }),
    });

    await expect(service.check(station, projectPath, false)).resolves.toMatchObject({
      endpointStatus: "unreachable",
      instruments: [],
      failures: [expect.stringMatching(/readbacks do not match the control descriptor/i)],
    });
  });
});
