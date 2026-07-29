import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  DesktopMcpEndpoint,
  DesktopStationControlDescriptorV1,
  DesktopStationSummary,
} from "./contract.js";
import {
  SIMULATED_STATION_DRIVER_FILENAME,
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  simulatedStationControlDescriptor,
} from "./simulated-station-provider.js";

export interface DesktopFrozenDriverSource {
  relativePath: string;
  path: string;
  sha256: string;
}

export interface DesktopStationRecord extends DesktopStationSummary {
  controlDescriptorPath?: string;
  driverSources?: DesktopFrozenDriverSource[];
  importedAt: string;
  endpoint?: Omit<DesktopMcpEndpoint, "headers">;
}

export interface DesktopStationSnapshot {
  snapshotId: string;
  stationId: string;
  profilePath: string;
  manifestPath: string;
  profileHash: string;
  controlDescriptorPath: string;
  controlDescriptorHash: string;
  safetyProvider: { providerId: string; providerRevision: string };
  driverSources: DesktopFrozenDriverSource[];
  interpreter: string;
  dependencies: string[];
  endpoint: Omit<DesktopMcpEndpoint, "headers">;
  createdAt: string;
}

export interface PersistValidatedStationInput {
  name: string;
  stationYaml: string;
  stationType: DesktopStationSummary["stationType"];
  controlReadiness: DesktopStationSummary["controlReadiness"];
  controlDescriptor?: DesktopStationControlDescriptorV1;
  driverSources?: Array<{ relativePath: string; source: string }>;
  endpoint?: Omit<DesktopMcpEndpoint, "headers">;
}

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function descriptorIdentity(descriptor: DesktopStationControlDescriptorV1) {
  return {
    providerId: descriptor.safetyProvider.providerId,
    providerRevision: descriptor.safetyProvider.providerRevision,
  };
}

function safeDriverRelativePath(relativePath: string): string {
  if (!/^[a-zA-Z0-9_.-]+$/.test(relativePath) || relativePath === "." || relativePath === "..") {
    throw new Error(`Unsafe Station driver source path: ${relativePath}`);
  }
  return relativePath;
}

function isExactBundledSimulator(input: PersistValidatedStationInput): boolean {
  return input.stationType === "simulated"
    && input.stationYaml === SIMULATED_STATION_PROFILE_YAML
    && input.controlDescriptor?.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
    && input.controlDescriptor.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION
    && JSON.stringify(input.controlDescriptor) === JSON.stringify(simulatedStationControlDescriptor())
    && input.driverSources?.length === 1
    && input.driverSources[0].relativePath === SIMULATED_STATION_DRIVER_FILENAME
    && input.driverSources[0].source === SIMULATED_STATION_DRIVER_SOURCE;
}

export class DesktopStationRegistry {
  constructor(readonly registryPath: string) {
    mkdirSync(registryPath, { recursive: true, mode: 0o700 });
    chmodSync(registryPath, 0o700);
  }

  /** Persist content that the Station draft service has already validated. */
  persistValidatedProfile(input: PersistValidatedStationInput): DesktopStationRecord {
    if (input.controlReadiness === "ready" && !isExactBundledSimulator(input)) {
      throw new Error("Only an exact bundled Station safety provider and reviewed driver may be persisted as control-ready.");
    }
    const stationId = randomUUID();
    const temporaryPath = join(this.registryPath, `.${stationId}.tmp`);
    const stationPath = join(this.registryPath, stationId);
    mkdirSync(temporaryPath, { recursive: false, mode: 0o700 });
    try {
      const profilePath = join(temporaryPath, "station.yaml");
      writeFileSync(profilePath, input.stationYaml, { encoding: "utf8", mode: 0o600 });
      let controlDescriptorPath: string | undefined;
      let controlDescriptorHash: string | undefined;
      let safetyProvider: DesktopStationRecord["safetyProvider"];
      if (input.controlDescriptor) {
        const descriptorText = `${JSON.stringify(input.controlDescriptor, null, 2)}\n`;
        controlDescriptorPath = join(temporaryPath, "station.control.json");
        writeFileSync(controlDescriptorPath, descriptorText, { encoding: "utf8", mode: 0o600 });
        controlDescriptorHash = hashText(descriptorText);
        safetyProvider = descriptorIdentity(input.controlDescriptor);
      }
      const driverSources = (input.driverSources ?? []).map((driver) => {
        const relativePath = safeDriverRelativePath(driver.relativePath);
        const path = join(temporaryPath, "drivers", relativePath);
        mkdirSync(join(temporaryPath, "drivers"), { recursive: true, mode: 0o700 });
        writeFileSync(path, driver.source, { encoding: "utf8", mode: 0o600 });
        return {
          relativePath,
          path: join(stationPath, "drivers", relativePath),
          sha256: hashText(driver.source),
        };
      });
      const record: DesktopStationRecord = {
        stationId,
        name: input.name,
        profilePath: join(stationPath, "station.yaml"),
        profileHash: hashFile(profilePath),
        stationType: input.stationType,
        controlReadiness: input.controlReadiness,
        controlDescriptorPath: controlDescriptorPath ? join(stationPath, "station.control.json") : undefined,
        controlDescriptorHash,
        safetyProvider,
        driverSources,
        importedAt: new Date().toISOString(),
        health: "unknown",
        safetyLock: false,
        endpoint: input.endpoint ? structuredClone(input.endpoint) : undefined,
      };
      this.writeRecord(temporaryPath, record);
      renameSync(temporaryPath, stationPath);
      return record;
    } catch (error) {
      rmSync(temporaryPath, { recursive: true, force: true });
      throw error;
    }
  }

  addEndpoint(name: string, endpoint: DesktopMcpEndpoint): DesktopStationRecord {
    const stationName = name.trim();
    if (!stationName || stationName.length > 200) throw new Error("Remote Station name must contain 1 to 200 characters.");
    if (!endpoint.url) throw new Error("Station endpoint URL is required.");
    const parsed = new URL(endpoint.url);
    if (parsed.username || parsed.password || parsed.search || parsed.hash || endpoint.headers && Object.keys(endpoint.headers).length > 0) {
      throw new Error("Remote Station credentials must be stored as a private credential reference, not in endpoint or Station metadata.");
    }
    if (!["http:", "https:"].includes(parsed.protocol) || !["http", "sse"].includes(endpoint.transport) || endpoint.local) {
      throw new Error("A remote Station requires a user-managed HTTP(S) MCP endpoint.");
    }
    if (endpoint.credentialRef && !/^station-cred-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(endpoint.credentialRef)) {
      throw new Error("Remote Station credential reference is invalid.");
    }
    return this.persistValidatedProfile({
      name: stationName,
      stationType: "remote",
      stationYaml: "# User-managed remote endpoint; Station metadata is obtained during an explicit health check.\ninstruments: {}\n",
      controlReadiness: "missing-safety",
      endpoint: {
        url: parsed.toString(),
        transport: endpoint.transport,
        local: false,
        credentialRef: endpoint.credentialRef,
      },
    });
  }

  createSimulated(
    descriptor: DesktopStationControlDescriptorV1,
    controlReadiness: DesktopStationSummary["controlReadiness"],
    name = "QDevBot Simulated Station",
  ): DesktopStationRecord {
    return this.persistValidatedProfile({
      name,
      stationType: "simulated",
      stationYaml: SIMULATED_STATION_PROFILE_YAML,
      controlReadiness,
      controlDescriptor: descriptor,
      driverSources: [{
        relativePath: SIMULATED_STATION_DRIVER_FILENAME,
        source: SIMULATED_STATION_DRIVER_SOURCE,
      }],
      endpoint: { url: "managed://instrmcp", transport: "stdio", local: true },
    });
  }

  list(): DesktopStationRecord[] {
    return readdirSync(this.registryPath, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && existsSync(join(this.registryPath, entry.name, "station.json")))
      .map((entry) => this.get(entry.name))
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  updateHealth(stationId: string, health: DesktopStationRecord["health"], safetyLock: boolean): DesktopStationRecord {
    const record = this.get(stationId);
    record.health = health;
    record.safetyLock = safetyLock;
    this.writeRecord(join(this.registryPath, stationId), record);
    return record;
  }

  get(stationId: string): DesktopStationRecord {
    const path = join(this.registryPath, stationId, "station.json");
    if (!existsSync(path)) throw new Error(`Unknown Station Profile: ${stationId}`);
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DesktopStationRecord>;
    if (!raw.stationId || !raw.name || !raw.profilePath || !raw.profileHash) {
      throw new Error(`Station registry record is invalid: ${stationId}`);
    }
    return {
      ...raw,
      stationId: raw.stationId,
      name: raw.name,
      profilePath: raw.profilePath,
      profileHash: raw.profileHash,
      stationType: raw.stationType ?? (raw.endpoint ? "remote" : "local"),
      health: raw.health ?? "unknown",
      safetyLock: raw.safetyLock ?? false,
      controlReadiness: raw.controlReadiness ?? "invalid",
      driverSources: raw.driverSources ?? [],
      importedAt: raw.importedAt ?? new Date(0).toISOString(),
    };
  }

  snapshot(
    projectPath: string,
    stationId: string,
    runtime: {
      interpreter: string;
      dependencies: string[];
      endpoint: DesktopMcpEndpoint;
    },
  ): DesktopStationSnapshot {
    const station = this.get(stationId);
    if (station.controlReadiness !== "ready") {
      throw new Error(`Station is not control-ready: ${station.controlReadiness}.`);
    }
    if (!station.controlDescriptorPath || !station.controlDescriptorHash || !station.safetyProvider) {
      throw new Error("Control-ready Station metadata is incomplete.");
    }
    if (
      station.stationType !== "simulated"
      || station.profileHash !== hashText(SIMULATED_STATION_PROFILE_YAML)
      || station.safetyProvider.providerId !== SIMULATED_STATION_PROVIDER_ID
      || station.safetyProvider.providerRevision !== SIMULATED_STATION_PROVIDER_REVISION
    ) {
      throw new Error("No exact audited Desktop safety provider is registered for this control-ready Station.");
    }
    if (hashFile(station.profilePath) !== station.profileHash) {
      throw new Error("Station Profile changed after validation; validate it again before creating a snapshot.");
    }
    if (!existsSync(station.controlDescriptorPath) || hashFile(station.controlDescriptorPath) !== station.controlDescriptorHash) {
      throw new Error("Station control descriptor changed after validation; validate it again before creating a snapshot.");
    }
    for (const driver of station.driverSources ?? []) {
      safeDriverRelativePath(driver.relativePath);
      if (!existsSync(driver.path) || hashFile(driver.path) !== driver.sha256) {
        throw new Error(`Station driver source changed after validation: ${driver.relativePath}.`);
      }
    }
    const snapshotId = randomUUID();
    const snapshotPath = join(projectPath, ".qdevbot", "station-snapshots", snapshotId);
    mkdirSync(snapshotPath, { recursive: true, mode: 0o700 });
    const profilePath = join(snapshotPath, "station.yaml");
    const controlDescriptorPath = join(snapshotPath, "station.control.json");
    const manifestPath = join(snapshotPath, "snapshot.json");
    copyFileSync(station.profilePath, profilePath);
    copyFileSync(station.controlDescriptorPath, controlDescriptorPath);
    const driverSources = (station.driverSources ?? []).map((driver) => {
      const relativePath = safeDriverRelativePath(driver.relativePath);
      const path = join(snapshotPath, "drivers", relativePath);
      mkdirSync(join(snapshotPath, "drivers"), { recursive: true, mode: 0o700 });
      copyFileSync(driver.path, path);
      return { relativePath, path, sha256: driver.sha256 };
    });
    const endpoint = { url: runtime.endpoint.url, transport: runtime.endpoint.transport, local: runtime.endpoint.local };
    const snapshot: DesktopStationSnapshot = {
      snapshotId,
      stationId,
      profilePath,
      manifestPath,
      profileHash: station.profileHash,
      controlDescriptorPath,
      controlDescriptorHash: station.controlDescriptorHash,
      safetyProvider: structuredClone(station.safetyProvider),
      driverSources,
      interpreter: runtime.interpreter,
      dependencies: [...runtime.dependencies].sort(),
      endpoint,
      createdAt: new Date().toISOString(),
    };
    writeFileSync(manifestPath, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    return snapshot;
  }

  private writeRecord(stationPath: string, record: DesktopStationRecord): void {
    mkdirSync(stationPath, { recursive: true, mode: 0o700 });
    const path = join(stationPath, "station.json");
    writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(path, 0o600);
  }
}
