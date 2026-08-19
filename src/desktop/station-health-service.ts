import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { InstrMCPAdapter, unwrapMCPResult } from "../mcp/instrmcp-adapter.js";
import type { DesktopStationControlDescriptorV1, DesktopStationHealth } from "./contract.js";
import type { DesktopCredentialStore } from "./credential-store.js";
import type { DesktopStationSafetyProvider } from "./station-safety-provider-registry.js";
import type { DesktopStationRecord } from "./station-registry.js";
import { isDeclarativeStationSafetyDescriptor } from "./declarative-station-safety.js";
import {
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  SimulatedStationProviderService,
} from "./simulated-station-provider.js";

interface HealthMcpAdapter {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getToolNames(): string[];
  callUnfiltered(name: string, args?: Record<string, unknown>): Promise<unknown>;
}

export interface DesktopStationHealthServiceOptions {
  credentialStore: DesktopCredentialStore;
  adapterFactory?: (config: { url: string; headers?: Record<string, string> }) => HealthMcpAdapter;
  localProviderLoader?: (input: {
    providerId: string;
    providerRevision: string;
    implementationSha256: string;
  }) => Promise<DesktopStationSafetyProvider>;
  declarativeProviderLoader?: (input: {
    station: DesktopStationRecord;
    descriptor: DesktopStationControlDescriptorV1;
  }) => Promise<DesktopStationSafetyProvider>;
}

const LOCAL_PROVIDER_HEALTH_TIMEOUT_MS = 5_000;

function recordList(value: unknown): Array<Record<string, unknown>> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const instruments = (value as { instruments?: unknown }).instruments;
  return Array.isArray(instruments)
    ? instruments.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry))
    : [];
}

/** Read-only Station-library health checks. Control readiness remains a separate gate. */
export class DesktopStationHealthService {
  private readonly adapterFactory: NonNullable<DesktopStationHealthServiceOptions["adapterFactory"]>;

  constructor(private readonly options: DesktopStationHealthServiceOptions) {
    this.adapterFactory = options.adapterFactory ?? ((config) => new InstrMCPAdapter(config, {
      ignoreConfiguredDisabledTools: true,
    }));
  }

  async check(
    station: DesktopStationRecord,
    projectPath: string,
    allowIdentityQueries: boolean,
  ): Promise<DesktopStationHealth> {
    if (station.stationType === "simulated") return this.checkSimulator(station, projectPath);
    if (station.stationType === "remote") return this.checkRemote(station);
    if (station.controlReadiness === "ready") return this.checkLocal(station, allowIdentityQueries);
    return {
      checkedAt: new Date().toISOString(),
      endpointStatus: "not-configured",
      instruments: [],
      failures: [
        `Local Station is ${station.controlReadiness}; complete its selected-environment driver probe and audited safety provider before connectivity or control.`,
      ],
      safetyLock: station.safetyLock,
    };
  }

  private async checkLocal(
    station: DesktopStationRecord,
    allowIdentityQueries: boolean,
  ): Promise<DesktopStationHealth> {
    const checkedAt = new Date().toISOString();
    try {
      if (
        !station.controlDescriptorPath
        || !station.controlDescriptorHash
        || !station.stationRevisionId
        || !station.safetyProvider
      ) throw new Error("Control-ready local Station metadata is incomplete.");
      const descriptorBytes = readFileSync(station.controlDescriptorPath);
      if (createHash("sha256").update(descriptorBytes).digest("hex") !== station.controlDescriptorHash) {
        throw new Error("Station control descriptor changed after validation.");
      }
      const descriptor = JSON.parse(descriptorBytes.toString("utf8")) as DesktopStationControlDescriptorV1;
      if (
        descriptor.schemaVersion !== "qdevbot.station-control/1"
        || descriptor.safetyProvider.providerId !== station.safetyProvider.providerId
        || descriptor.safetyProvider.providerRevision !== station.safetyProvider.providerRevision
      ) throw new Error("Station safety provider identity does not match its reviewed control descriptor.");

      let provider: DesktopStationSafetyProvider;
      if (isDeclarativeStationSafetyDescriptor(descriptor)) {
        if (!this.options.declarativeProviderLoader) {
          throw new Error("The built-in Station safety runner is unavailable.");
        }
        provider = await this.options.declarativeProviderLoader({ station, descriptor });
      } else {
        if (!this.options.localProviderLoader) {
          throw new Error("Trusted QDevBot config is required to load the reviewed Station safety provider.");
        }
        provider = await this.options.localProviderLoader({
          providerId: station.safetyProvider.providerId,
          providerRevision: station.safetyProvider.providerRevision,
          implementationSha256: station.safetyProvider.providerRevision,
        });
      }
      if (
        provider.providerId !== station.safetyProvider.providerId
        || provider.providerRevision !== station.safetyProvider.providerRevision
      ) throw new Error("Reviewed Station safety provider returned the wrong identity.");
      const health = await this.checkLocalProviderWithDeadline(
        provider,
        station.stationRevisionId,
        allowIdentityQueries,
      );
      if (!health || typeof health.healthy !== "boolean" || !Array.isArray(health.readbacks)) {
        throw new Error("Reviewed Station safety provider returned a malformed health result.");
      }
      const expected = descriptor.health.readbacks.map(({ instrument, parameter }) => `${instrument}.${parameter}`).sort();
      const observed = health.readbacks.map((readback) => {
        if (
          !readback || typeof readback !== "object"
          || typeof readback.instrument !== "string"
          || typeof readback.parameter !== "string"
        ) throw new Error("Reviewed Station safety provider returned a malformed health readback.");
        return `${readback.instrument}.${readback.parameter}`;
      }).sort();
      if (JSON.stringify(observed) !== JSON.stringify(expected)) {
        throw new Error("Reviewed Station safety provider health readbacks do not match the control descriptor.");
      }
      const readbacksByInstrument = new Map<string, Record<string, string | number | boolean | null>>();
      for (const readback of health.readbacks) {
        const readings = readbacksByInstrument.get(readback.instrument) ?? {};
        const value = readback.value;
        readings[readback.parameter] = value === null || ["string", "number", "boolean"].includes(typeof value)
          ? value as string | number | boolean | null
          : null;
        readbacksByInstrument.set(readback.instrument, readings);
      }
      const failures = health.healthy ? [] : ["The reviewed Station safety provider reported an unsafe health state."];
      return {
        checkedAt,
        endpointStatus: "reachable",
        instruments: [...readbacksByInstrument.entries()].map(([instrument, readings]) => ({
          id: instrument,
          name: instrument,
          status: health.healthy ? "healthy" as const : "degraded" as const,
          readings,
          driver: {
            type: `Reviewed safety provider ${provider.providerId}`,
            version: provider.providerRevision,
          },
          logs: [{
            occurredAt: checkedAt,
            level: health.healthy ? "info" as const : "warning" as const,
            message: health.healthy
              ? "Read-only local Station health check passed."
              : "The reviewed safety provider reported an unsafe state.",
          }],
        })),
        failures,
        safetyLock: station.safetyLock,
      };
    } catch (error) {
      return {
        checkedAt,
        endpointStatus: "unreachable",
        instruments: [],
        failures: [`Local Station health failed: ${error instanceof Error ? error.message : String(error)}`],
        safetyLock: station.safetyLock,
      };
    }
  }

  private checkLocalProviderWithDeadline(
    provider: DesktopStationSafetyProvider,
    stationRevisionId: string,
    allowIdentityQueries: boolean,
  ): Promise<Awaited<ReturnType<DesktopStationSafetyProvider["checkHealth"]>>> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(
        `Station safety provider checkHealth timed out after ${LOCAL_PROVIDER_HEALTH_TIMEOUT_MS}ms.`,
      )), LOCAL_PROVIDER_HEALTH_TIMEOUT_MS);
      Promise.resolve()
        .then(() => provider.checkHealth(stationRevisionId, allowIdentityQueries))
        .then((value) => {
          clearTimeout(timer);
          resolve(value);
        }, (error) => {
          clearTimeout(timer);
          reject(error);
        });
    });
  }

  private async checkSimulator(
    station: DesktopStationRecord,
    projectPath: string,
  ): Promise<DesktopStationHealth> {
    const checkedAt = new Date().toISOString();
    if (
      station.safetyProvider?.providerId !== SIMULATED_STATION_PROVIDER_ID
      || station.safetyProvider.providerRevision !== SIMULATED_STATION_PROVIDER_REVISION
    ) {
      return {
        checkedAt,
        endpointStatus: "unreachable",
        instruments: [],
        failures: ["Simulated Station provider identity does not match the bundled reviewed revision."],
        safetyLock: true,
      };
    }
    const provider = new SimulatedStationProviderService(
      join(projectPath, ".qdevbot", "runtime", "simulators", `${station.stationId}.json`),
    );
    try {
      const verification = await provider.verifySafetyState();
      const value = verification.readbacks["demo_gate.dac1"];
      return {
        checkedAt,
        endpointStatus: "reachable",
        instruments: [{
          id: "demo_gate",
          name: "demo_gate",
          status: verification.safe ? "healthy" : "degraded",
          readings: { dac1: value },
          limits: { "dac1.min": -1, "dac1.max": 1 },
          driver: {
            type: "qdevbot.simulated.MockDAC",
            version: SIMULATED_STATION_PROVIDER_REVISION,
            revision: station.driverSources?.[0]?.sha256,
          },
          logs: [{
            occurredAt: checkedAt,
            level: verification.safe ? "info" : "warning",
            message: verification.safe ? "Read-only simulated health check passed." : "Readback is outside the reviewed safe state.",
          }],
        }],
        failures: verification.safe ? [] : ["demo_gate is outside the reviewed safe state."],
        safetyLock: station.safetyLock,
      };
    } catch (error) {
      return {
        checkedAt,
        endpointStatus: "unreachable",
        instruments: [],
        failures: [`Simulated Station health failed: ${error instanceof Error ? error.message : String(error)}`],
        safetyLock: station.safetyLock,
      };
    } finally {
      await provider.stop().catch(() => {});
    }
  }

  private async checkRemote(station: DesktopStationRecord): Promise<DesktopStationHealth> {
    const checkedAt = new Date().toISOString();
    if (!station.endpoint || !station.endpoint.url) {
      return {
        checkedAt,
        endpointStatus: "not-configured",
        instruments: [],
        failures: ["Remote Station has no endpoint configured."],
        safetyLock: station.safetyLock,
      };
    }
    let headers: Record<string, string> | undefined;
    try {
      headers = station.endpoint.credentialRef
        ? this.options.credentialStore.resolveStationEndpoint(station.endpoint.credentialRef)
        : undefined;
    } catch (error) {
      return {
        checkedAt,
        endpointStatus: "unreachable",
        instruments: [],
        failures: [error instanceof Error ? error.message : String(error)],
        safetyLock: station.safetyLock,
      };
    }
    const adapter = this.adapterFactory({ url: station.endpoint.url, headers });
    try {
      await adapter.connect();
      const names = new Set(adapter.getToolNames());
      const required = ["notebook_server_status", "qcodes_instrument_info"];
      const missing = required.filter((name) => !names.has(name));
      if (missing.length > 0) {
        return {
          checkedAt,
          endpointStatus: "reachable",
          instruments: [],
          failures: missing.map((name) => `Remote InstrMCP required read-only tool is missing: ${name}.`),
          safetyLock: station.safetyLock,
        };
      }
      const server = unwrapMCPResult(await adapter.callUnfiltered("notebook_server_status", { detailed: true }));
      const serverRecord = server && typeof server === "object" && !Array.isArray(server)
        ? server as Record<string, unknown> : {};
      const inventory = unwrapMCPResult(await adapter.callUnfiltered("qcodes_instrument_info", {
        name: "*",
        with_values: true,
        detailed: false,
      }));
      const records = recordList(inventory);
      const inventoryError = inventory && typeof inventory === "object" && !Array.isArray(inventory)
        && typeof (inventory as { error?: unknown }).error === "string"
        ? (inventory as { error: string }).error : undefined;
      const failures = [
        ...(serverRecord.status === "running" ? [] : ["Remote InstrMCP server did not report running status."]),
        ...(inventoryError ? [inventoryError] : records.length === 0 ? ["Remote Station exposes no instruments."] : []),
      ];
      return {
        checkedAt,
        endpointStatus: "reachable",
        instruments: records.map((record, index) => ({
          id: typeof record.name === "string" ? record.name : `instrument-${index + 1}`,
          name: typeof record.name === "string" ? record.name : `Instrument ${index + 1}`,
          status: "healthy" as const,
          driver: {
            type: typeof record.type === "string"
              ? record.type
              : typeof record.driver_type === "string"
                ? record.driver_type
                : "QCoDeS instrument",
            ...(typeof record.driver_version === "string" ? { version: record.driver_version } : {}),
          },
          logs: [{ occurredAt: checkedAt, level: "info" as const, message: "Read-only remote inventory query succeeded." }],
        })),
        failures,
        safetyLock: station.safetyLock,
      };
    } catch (error) {
      return {
        checkedAt,
        endpointStatus: "unreachable",
        instruments: [],
        failures: [`Remote InstrMCP health failed: ${error instanceof Error ? error.message : String(error)}`],
        safetyLock: station.safetyLock,
      };
    } finally {
      await adapter.disconnect().catch(() => {});
    }
  }
}
