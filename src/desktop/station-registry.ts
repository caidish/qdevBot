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

export interface DesktopStationRecord extends DesktopStationSummary {
  controlDescriptorPath?: string;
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

export class DesktopStationRegistry {
  constructor(readonly registryPath: string) {
    mkdirSync(registryPath, { recursive: true, mode: 0o700 });
    chmodSync(registryPath, 0o700);
  }

  /** Persist content that the Station draft service has already validated. */
  persistValidatedProfile(input: PersistValidatedStationInput): DesktopStationRecord {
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
    if (!endpoint.url) throw new Error("Station endpoint URL is required.");
    const parsed = new URL(endpoint.url);
    if (parsed.username || parsed.password || parsed.search || endpoint.headers && Object.keys(endpoint.headers).length > 0) {
      throw new Error("Remote Station credentials must be stored as a private credential reference, not in endpoint or Station metadata.");
    }
    return this.persistValidatedProfile({
      name,
      stationType: "remote",
      stationYaml: "# User-managed remote endpoint; Station metadata is obtained during an explicit health check.\ninstruments: {}\n",
      controlReadiness: "missing-safety",
      endpoint: { url: endpoint.url, transport: endpoint.transport, local: endpoint.local },
    });
  }

  createSimulated(
    descriptor: DesktopStationControlDescriptorV1,
    controlReadiness: DesktopStationSummary["controlReadiness"],
    name = "QDevBot Simulated Station",
  ): DesktopStationRecord {
    const profile = [
      "# General-purpose public tutorial Station",
      "instruments:",
      "  demo_gate:",
      "    type: qcodes.instrument_drivers.mock_instruments.DummyInstrument",
      "    init:",
      "      gates: [dac1]",
      "    parameters:",
      "      dac1:",
      "        label: Demo gate voltage",
      "        unit: V",
      "        limits: [-1.0, 1.0]",
      "        monitor: true",
      "",
    ].join("\n");
    return this.persistValidatedProfile({
      name,
      stationType: "simulated",
      stationYaml: profile,
      controlReadiness,
      controlDescriptor: descriptor,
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
    if (hashFile(station.profilePath) !== station.profileHash) {
      throw new Error("Station Profile changed after validation; validate it again before creating a snapshot.");
    }
    if (!existsSync(station.controlDescriptorPath) || hashFile(station.controlDescriptorPath) !== station.controlDescriptorHash) {
      throw new Error("Station control descriptor changed after validation; validate it again before creating a snapshot.");
    }
    const snapshotId = randomUUID();
    const snapshotPath = join(projectPath, ".qdevbot", "station-snapshots", snapshotId);
    mkdirSync(snapshotPath, { recursive: true, mode: 0o700 });
    const profilePath = join(snapshotPath, "station.yaml");
    const controlDescriptorPath = join(snapshotPath, "station.control.json");
    const manifestPath = join(snapshotPath, "snapshot.json");
    copyFileSync(station.profilePath, profilePath);
    copyFileSync(station.controlDescriptorPath, controlDescriptorPath);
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
