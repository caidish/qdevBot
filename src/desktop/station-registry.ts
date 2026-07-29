import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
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
  DesktopStationLibraryDriver,
  DesktopStationPromotionEvidence,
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

export interface PersistPromotedStationInput extends PersistValidatedStationInput {
  stationRevisionId: string;
  stationRevisionManifestSha256: string;
  runtimeFingerprintHash: string;
  drivers: DesktopStationLibraryDriver[];
  promotion: DesktopStationPromotionEvidence;
}

export interface DesktopStationRegistryOptions {
  faultInjector?: (stage:
    | "before-promoted-station-publish"
    | "after-promoted-station-claim"
    | "after-promoted-station-reserve"
    | "after-promoted-station-publish") => void;
}

const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const STATION_ID_PATTERN = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|qdst_[a-f0-9]{64})$/;
const PUBLICATION_TRANSACTION_SUFFIX = ".publish";

function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function hashFile(path: string): string {
  const status = lstatSync(path);
  if (!status.isFile() || status.isSymbolicLink() || status.size > 16 * 1024 * 1024) {
    throw new Error("Station registry artifact is unsafe or invalid.");
  }
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function fsyncDirectory(path: string): void {
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function fsyncFile(path: string): void {
  const descriptor = openSync(path, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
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
  constructor(readonly registryPath: string, private readonly options: DesktopStationRegistryOptions = {}) {
    mkdirSync(registryPath, { recursive: true, mode: 0o700 });
    chmodSync(registryPath, 0o700);
    this.recoverDeadTemporaryProfiles();
    this.recoverIncompleteProfiles();
  }

  /** Persist content that the Station draft service has already validated. */
  persistValidatedProfile(input: PersistValidatedStationInput): DesktopStationRecord {
    return this.persistProfileAtId(input, randomUUID());
  }

  persistPromotedRevision(input: PersistPromotedStationInput, beforeCommitPoint: () => void = () => {}): DesktopStationRecord {
    if (input.controlReadiness === "invalid" || input.controlReadiness === "ready") {
      throw new Error("Promoted Station revision metadata is invalid.");
    }
    if (
      !SHA256_PATTERN.test(input.stationRevisionId) ||
      !SHA256_PATTERN.test(input.stationRevisionManifestSha256) ||
      !SHA256_PATTERN.test(input.runtimeFingerprintHash) ||
      input.promotion.stationRevisionId !== input.stationRevisionId ||
      input.promotion.stationId !== `qdst_${input.stationRevisionId}` ||
      input.promotion.manifestSha256 !== input.stationRevisionManifestSha256 ||
      input.promotion.runtimeFingerprintHash !== input.runtimeFingerprintHash ||
      input.promotion.controlReadiness !== input.controlReadiness
    ) throw new Error("Promoted Station revision metadata is invalid.");
    const stationId = `qdst_${input.stationRevisionId}`;
    if (existsSync(join(this.registryPath, stationId))) return this.requireMatchingPromotedRecord(input, stationId);
    try {
      return this.persistProfileAtId(input, stationId, {
        stationRevisionId: input.stationRevisionId,
        stationRevisionManifestSha256: input.stationRevisionManifestSha256,
        runtimeFingerprintHash: input.runtimeFingerprintHash,
        drivers: structuredClone(input.drivers),
        promotion: structuredClone(input.promotion),
      }, () => {
        beforeCommitPoint();
        this.options.faultInjector?.("before-promoted-station-publish");
      }, () => this.options.faultInjector?.("after-promoted-station-publish"));
    } catch (error) {
      if (
        ["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "") &&
        existsSync(join(this.registryPath, stationId))
      ) return this.requireMatchingPromotedRecord(input, stationId);
      throw error;
    }
  }

  private persistProfileAtId(
    input: PersistValidatedStationInput,
    stationId: string,
    metadata: Pick<DesktopStationRecord,
      "stationRevisionId" | "stationRevisionManifestSha256" | "runtimeFingerprintHash" | "drivers" | "promotion"> = {},
    beforeCommitPoint: () => void = () => {},
    afterCommitPoint: () => void = () => {},
  ): DesktopStationRecord {
    if (input.controlReadiness === "ready" && !isExactBundledSimulator(input)) {
      throw new Error("Only an exact bundled Station safety provider and reviewed driver may be persisted as control-ready.");
    }
    const temporaryPath = join(this.registryPath, `.${stationId}.${process.pid}.${randomUUID()}.tmp`);
    const stationPath = join(this.registryPath, stationId);
    const transactionId = randomUUID();
    const transactionPath = join(
      this.registryPath,
      `.${stationId}.${process.pid}.${transactionId}${PUBLICATION_TRANSACTION_SUFFIX}`,
    );
    let transactionCreated = false;
    let finalDirectoryCreated = false;
    let recordPublished = false;
    mkdirSync(temporaryPath, { recursive: false, mode: 0o700 });
    try {
      const profilePath = join(temporaryPath, "station.yaml");
      writeFileSync(profilePath, input.stationYaml, { encoding: "utf8", mode: 0o600 });
      fsyncFile(profilePath);
      let controlDescriptorPath: string | undefined;
      let controlDescriptorHash: string | undefined;
      let safetyProvider: DesktopStationRecord["safetyProvider"];
      if (input.controlDescriptor) {
        const descriptorText = `${JSON.stringify(input.controlDescriptor, null, 2)}\n`;
        controlDescriptorPath = join(temporaryPath, "station.control.json");
        writeFileSync(controlDescriptorPath, descriptorText, { encoding: "utf8", mode: 0o600 });
        fsyncFile(controlDescriptorPath);
        controlDescriptorHash = hashText(descriptorText);
        safetyProvider = descriptorIdentity(input.controlDescriptor);
      }
      const driverSources = (input.driverSources ?? []).map((driver) => {
        const relativePath = safeDriverRelativePath(driver.relativePath);
        const path = join(temporaryPath, "drivers", relativePath);
        mkdirSync(join(temporaryPath, "drivers"), { recursive: true, mode: 0o700 });
        writeFileSync(path, driver.source, { encoding: "utf8", mode: 0o600 });
        fsyncFile(path);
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
        ...metadata,
      };
      this.writeRecord(temporaryPath, record);
      if (driverSources.length > 0) fsyncDirectory(join(temporaryPath, "drivers"));
      fsyncDirectory(temporaryPath);
      beforeCommitPoint();

      writeFileSync(transactionPath, `${JSON.stringify({ pid: process.pid, stationId, transactionId })}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      transactionCreated = true;
      fsyncFile(transactionPath);
      fsyncDirectory(this.registryPath);
      if (stationId.startsWith("qdst_")) this.options.faultInjector?.("after-promoted-station-claim");

      // mkdir is the portable no-replace reservation on macOS. A plain rename
      // would silently replace an empty directory or dangling symlink.
      mkdirSync(stationPath, { recursive: false, mode: 0o700 });
      finalDirectoryCreated = true;
      fsyncDirectory(stationPath);
      fsyncDirectory(this.registryPath);
      if (stationId.startsWith("qdst_")) this.options.faultInjector?.("after-promoted-station-reserve");

      for (const entry of readdirSync(temporaryPath)) {
        if (entry === "station.json") continue;
        renameSync(join(temporaryPath, entry), join(stationPath, entry));
      }
      fsyncDirectory(stationPath);
      renameSync(join(temporaryPath, "station.json"), join(stationPath, "station.json"));
      recordPublished = true;
      rmSync(temporaryPath, { recursive: true, force: false });
      fsyncDirectory(stationPath);
      rmSync(transactionPath, { force: false });
      fsyncDirectory(this.registryPath);
      afterCommitPoint();
      return record;
    } catch (error) {
      rmSync(temporaryPath, { recursive: true, force: true });
      if (transactionCreated && !recordPublished) {
        this.removeOwnedIncompletePublication(stationPath, transactionPath, stationId, transactionId, finalDirectoryCreated);
      }
      throw error;
    }
  }

  private requireMatchingPromotedRecord(input: PersistPromotedStationInput, stationId: string): DesktopStationRecord {
    const record = this.get(stationId);
    const stationPath = join(this.registryPath, stationId);
    const expectedProfilePath = join(stationPath, "station.yaml");
    const expectedDescriptorText = input.controlDescriptor ? `${JSON.stringify(input.controlDescriptor, null, 2)}\n` : undefined;
    const expectedDescriptorPath = expectedDescriptorText ? join(stationPath, "station.control.json") : undefined;
    const expectedDrivers = input.driverSources?.map((driver) => ({
      relativePath: safeDriverRelativePath(driver.relativePath),
      sha256: hashText(driver.source),
    })).sort((left, right) => left.relativePath.localeCompare(right.relativePath)) ?? [];
    const actualDrivers = (record.driverSources ?? []).map((driver) => ({
      relativePath: safeDriverRelativePath(driver.relativePath),
      sha256: driver.sha256,
    })).sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    if (
      record.stationRevisionId !== input.stationRevisionId ||
      record.stationRevisionManifestSha256 !== input.stationRevisionManifestSha256 ||
      record.runtimeFingerprintHash !== input.runtimeFingerprintHash ||
      record.profileHash !== hashText(input.stationYaml) ||
      record.profilePath !== expectedProfilePath ||
      hashFile(record.profilePath) !== record.profileHash ||
      record.name !== input.name || record.stationType !== input.stationType ||
      record.controlReadiness !== input.controlReadiness ||
      JSON.stringify(record.drivers) !== JSON.stringify(input.drivers) ||
      !record.promotion || record.promotion.schemaVersion !== input.promotion.schemaVersion ||
      record.promotion.stationId !== input.promotion.stationId ||
      record.promotion.stationRevisionId !== input.promotion.stationRevisionId ||
      record.promotion.manifestSha256 !== input.promotion.manifestSha256 ||
      record.promotion.runtimeFingerprintHash !== input.promotion.runtimeFingerprintHash ||
      record.promotion.qcodesValidatedHash !== input.promotion.qcodesValidatedHash ||
      record.promotion.controlReadiness !== input.promotion.controlReadiness ||
      record.promotion.providerResolved !== input.promotion.providerResolved ||
      record.promotion.userDriverCodeExecuted !== false ||
      !Number.isFinite(Date.parse(record.promotion.promotedAt)) ||
      record.controlDescriptorPath !== expectedDescriptorPath ||
      record.controlDescriptorHash !== (expectedDescriptorText ? hashText(expectedDescriptorText) : undefined) ||
      (expectedDescriptorPath !== undefined && hashFile(expectedDescriptorPath) !== record.controlDescriptorHash) ||
      JSON.stringify(record.safetyProvider) !== JSON.stringify(input.controlDescriptor ? descriptorIdentity(input.controlDescriptor) : undefined) ||
      JSON.stringify(actualDrivers) !== JSON.stringify(expectedDrivers)
    ) throw new Error("Existing promoted Station does not match the committed revision authority.");
    for (const driver of record.driverSources ?? []) {
      if (driver.path !== join(stationPath, "drivers", driver.relativePath) || hashFile(driver.path) !== driver.sha256) {
        throw new Error("Existing promoted Station driver source is corrupt.");
      }
    }
    return record;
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
    if (!STATION_ID_PATTERN.test(stationId)) throw new Error("Station ID is invalid.");
    const stationPath = join(this.registryPath, stationId);
    const path = join(stationPath, "station.json");
    if (!existsSync(path)) throw new Error(`Unknown Station Profile: ${stationId}`);
    const directoryStatus = lstatSync(stationPath);
    const recordStatus = lstatSync(path);
    if (
      !directoryStatus.isDirectory() || directoryStatus.isSymbolicLink() ||
      !recordStatus.isFile() || recordStatus.isSymbolicLink() || recordStatus.size > 1024 * 1024
    ) throw new Error(`Station registry record is unsafe: ${stationId}`);
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<DesktopStationRecord>;
    if (!raw.stationId || raw.stationId !== stationId || !raw.name || !raw.profilePath || !raw.profileHash) {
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
    fsyncFile(path);
    fsyncDirectory(stationPath);
  }

  private recoverDeadTemporaryProfiles(): void {
    let removed = false;
    for (const name of readdirSync(this.registryPath)) {
      const match = /^\.(?:qdst_[a-f0-9]{64}|[0-9a-f-]{36})\.(\d+)\.[0-9a-f-]{36}\.tmp$/.exec(name);
      if (!match) continue;
      const pid = Number(match[1]);
      if (!Number.isSafeInteger(pid) || pid < 1) continue;
      try {
        process.kill(pid, 0);
        continue;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM") continue;
        if (code !== "ESRCH") throw error;
      }
      const path = join(this.registryPath, name);
      const status = lstatSync(path);
      if (
        !status.isDirectory() || status.isSymbolicLink() || (status.mode & 0o077) !== 0 ||
        (typeof process.getuid === "function" && status.uid !== process.getuid())
      ) throw new Error("Station registry contains an unsafe abandoned transaction.");
      rmSync(path, { recursive: true, force: false });
      removed = true;
    }
    if (removed) fsyncDirectory(this.registryPath);
  }

  private recoverIncompleteProfiles(): void {
    let changed = false;
    for (const entry of readdirSync(this.registryPath, { withFileTypes: true })) {
      const match = /^\.((?:qdst_[a-f0-9]{64}|[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}))\.(\d+)\.([0-9a-f-]{36})\.publish$/.exec(entry.name);
      if (!match) continue;
      const stationId = match[1]!;
      const pid = Number(match[2]);
      const transactionId = match[3]!;
      const transactionPath = join(this.registryPath, entry.name);
      const transaction = this.readPublicationTransaction(transactionPath, stationId, pid, transactionId);
      if (this.processIsAlive(transaction.pid)) continue;
      const stationPath = join(this.registryPath, stationId);
      try {
        lstatSync(stationPath);
        this.assertPrivatePublicationDirectory(stationPath);
        if (existsSync(join(stationPath, "station.json"))) fsyncDirectory(stationPath);
        else rmSync(stationPath, { recursive: true, force: false });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      rmSync(transactionPath, { force: false });
      changed = true;
    }
    if (changed) fsyncDirectory(this.registryPath);
  }

  private removeOwnedIncompletePublication(
    stationPath: string,
    transactionPath: string,
    stationId: string,
    transactionId: string,
    finalDirectoryCreated: boolean,
  ): void {
    const transaction = this.readPublicationTransaction(transactionPath, stationId, process.pid, transactionId);
    if (transaction.pid !== process.pid || transaction.transactionId !== transactionId) {
      throw new Error("Station promotion transaction ownership changed before cleanup.");
    }
    if (finalDirectoryCreated) {
      this.assertPrivatePublicationDirectory(stationPath);
      rmSync(stationPath, { recursive: true, force: false });
    }
    rmSync(transactionPath, { force: false });
    fsyncDirectory(this.registryPath);
  }

  private readPublicationTransaction(
    path: string,
    stationId: string,
    expectedPid: number,
    expectedTransactionId: string,
  ): { pid: number; stationId: string; transactionId: string } {
    const status = lstatSync(path);
    if (
      !status.isFile() || status.isSymbolicLink() || status.nlink !== 1 || status.size > 4096 ||
      (status.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" && status.uid !== process.getuid())
    ) {
      throw new Error("Station registry contains an unsafe promotion transaction.");
    }
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (
      !Number.isSafeInteger(raw.pid) || (raw.pid as number) < 1 ||
      raw.pid !== expectedPid ||
      raw.stationId !== stationId ||
      raw.transactionId !== expectedTransactionId ||
      typeof raw.transactionId !== "string" || !/^[0-9a-f-]{36}$/.test(raw.transactionId)
    ) throw new Error("Station registry contains an invalid promotion transaction.");
    return raw as unknown as { pid: number; stationId: string; transactionId: string };
  }

  private assertPrivatePublicationDirectory(path: string): void {
    const status = lstatSync(path);
    if (
      !status.isDirectory() || status.isSymbolicLink() || (status.mode & 0o077) !== 0 ||
      (typeof process.getuid === "function" && status.uid !== process.getuid())
    ) throw new Error("Station registry contains an unsafe incomplete promotion.");
  }

  private processIsAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPERM") return true;
      if (code === "ESRCH") return false;
      throw error;
    }
  }
}
