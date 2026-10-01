import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  canonicalStationSafetyAuthorizationHash,
  canonicalStationSafetyAuthorityHash,
  isDesktopStationSafetyProviderAuthority,
  type DesktopStationSafetyAuthorization,
  type DesktopStationSafetyAuthorizationEvidence,
  type DesktopStationSafetyAuthorizationReceipt,
  type DesktopStationSafetyProviderAuthority,
} from "./station-safety-provider-registry.js";
import { applyPrivateMode, hasCurrentUserOwnership, isGroupOrWorldAccessible, openNoFollowSync } from "./platform-filesystem.js";

const SHA256 = /^[a-f0-9]{64}$/;
const KEY_FILE = ".station-safety-host-key";
const RECEIPT_SCHEMA = "qdevbot.station-safety-authorization-receipt/1" as const;
const MAX_AUTHORIZATION_BYTES = 128 * 1024;

export interface IssueDesktopStationSafetyAuthorizationInput {
  authority: DesktopStationSafetyProviderAuthority;
  manualEvidenceSha256: string;
  confirmed: true;
  confirmedAt?: string;
}

interface StoredAuthorizationEnvelope extends DesktopStationSafetyAuthorizationEvidence {}

export interface DesktopStationSafetyProviderAuthorizationStorage {
  configDirectory: string;
  projectPath: string;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Station safety authorization contains an unsupported value.");
  return encoded;
}

function exactKeys(value: object, expected: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const keys = [...expected].sort();
  return actual.length === keys.length && actual.every((key, index) => key === keys[index]);
}

function ensurePrivateDirectory(path: string, initializeExistingEmpty = false): void {
  let created = false;
  if (!existsSync(path)) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    created = true;
  }
  if (created) {
    applyPrivateMode(path, 0o700);
  } else if (process.platform === "win32" && initializeExistingEmpty) {
    const candidate = lstatSync(path);
    if (candidate.isDirectory() && !candidate.isSymbolicLink() && readdirSync(path).length === 0) {
      applyPrivateMode(path, 0o700);
    }
  }
  const info = lstatSync(path);
  if (
    info.isSymbolicLink()
    || !info.isDirectory()
    || !hasCurrentUserOwnership(info, path)
    || isGroupOrWorldAccessible(info, path)
    || (process.platform !== "win32" && (info.mode & 0o777) !== 0o700)
  ) {
    throw new Error("Station safety authorization storage must be a current-user 0700 private directory, not a symbolic link.");
  }
}

function requirePrivateFile(path: string, label: string): void {
  const info = lstatSync(path);
  if (info.isSymbolicLink()) throw new Error(`${label} cannot be a symbolic link.`);
  if (!info.isFile() || info.nlink !== 1 || !hasCurrentUserOwnership(info, path)) {
    throw new Error(`${label} must be a current-user private regular file with one link.`);
  }
  if (isGroupOrWorldAccessible(info, path) || (process.platform !== "win32" && (info.mode & 0o777) !== 0o600)) {
    throw new Error(`${label} must have exact 0600 permissions.`);
  }
}

function readPrivateFile(path: string, label: string): string {
  requirePrivateFile(path, label);
  const descriptor = openNoFollowSync(path, constants.O_RDONLY);
  try {
    const opened = fstatSync(descriptor);
    const current = lstatSync(path);
    if (
      !opened.isFile()
      || opened.nlink !== 1
      || !hasCurrentUserOwnership(opened, path)
      || isGroupOrWorldAccessible(opened, path)
      || (process.platform !== "win32" && (opened.mode & 0o777) !== 0o600)
      || current.isSymbolicLink()
      || !current.isFile()
      || current.nlink !== 1
      || !hasCurrentUserOwnership(current, path)
      || isGroupOrWorldAccessible(current, path)
      || (process.platform !== "win32" && (current.mode & 0o777) !== 0o600)
      || current.dev !== opened.dev
      || current.ino !== opened.ino
    ) throw new Error(`${label} changed while it was being opened.`);
    if (opened.size > MAX_AUTHORIZATION_BYTES) throw new Error(`${label} exceeds the read limit.`);
    const raw = readFileSync(descriptor, "utf8");
    const finished = fstatSync(descriptor);
    const after = lstatSync(path);
    if (
      !finished.isFile()
      || finished.nlink !== 1
      || !hasCurrentUserOwnership(finished, path)
      || isGroupOrWorldAccessible(finished, path)
      || (process.platform !== "win32" && (finished.mode & 0o777) !== 0o600)
      || after.isSymbolicLink()
      || !after.isFile()
      || after.nlink !== 1
      || !hasCurrentUserOwnership(after, path)
      || isGroupOrWorldAccessible(after, path)
      || (process.platform !== "win32" && (after.mode & 0o777) !== 0o600)
      || opened.dev !== finished.dev
      || opened.ino !== finished.ino
      || opened.dev !== after.dev
      || opened.ino !== after.ino
      || opened.size !== finished.size
      || opened.mtimeMs !== finished.mtimeMs
      || finished.size !== after.size
    ) {
      throw new Error(`${label} changed while it was being read.`);
    }
    return raw;
  } finally {
    closeSync(descriptor);
  }
}

function writePrivateNoReplaceAtomic(path: string, content: string): void {
  const directory = dirname(path);
  const temporary = join(directory, `.${randomUUID()}.tmp`);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    applyPrivateMode(temporary, 0o600);
    writeFileSync(descriptor, content, "utf8");
    fsyncSync(descriptor);
    const written = fstatSync(descriptor);
    if (
      !written.isFile()
      || written.nlink !== 1
      || !hasCurrentUserOwnership(written, temporary)
      || isGroupOrWorldAccessible(written, temporary)
      || (process.platform !== "win32" && (written.mode & 0o777) !== 0o600)
      || written.size !== Buffer.byteLength(content, "utf8")
    ) throw new Error("Station safety authorization temporary record is not trusted.");
    closeSync(descriptor);
    descriptor = null;
    linkSync(temporary, path);
    unlinkSync(temporary);
    requirePrivateFile(path, "Station safety authorization record");
    if (process.platform !== "win32") {
      const directoryDescriptor = openSync(realpathSync(directory), constants.O_RDONLY);
      try {
        fsyncSync(directoryDescriptor);
      } finally {
        closeSync(directoryDescriptor);
      }
    }
  } catch (error) {
    if (descriptor !== null) closeSync(descriptor);
    if (existsSync(temporary)) unlinkSync(temporary);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error("Station safety authorization already exists for this exact authority.");
    }
    throw error;
  }
}

export class DesktopStationSafetyProviderAuthorizationService {
  readonly storagePath: string;
  private readonly keyPath: string;
  private readonly keyStoragePath: string;
  private readonly authorizationsPath: string;
  private readonly hostKey: Buffer;

  constructor(storage: string | DesktopStationSafetyProviderAuthorizationStorage) {
    if (typeof storage === "string") {
      this.storagePath = resolve(storage);
      this.keyStoragePath = this.storagePath;
    } else {
      const projectPath = resolve(storage.projectPath);
      const configDirectory = resolve(storage.configDirectory);
      const configRelativeToProject = relative(projectPath, configDirectory);
      if (
        configRelativeToProject === ""
        || (configRelativeToProject !== ".." && !configRelativeToProject.startsWith(`..${sep}`) && !isAbsolute(configRelativeToProject))
      ) {
        throw new Error("Trusted QDevBot config for the Station safety key must be outside the Project.");
      }
      this.keyStoragePath = join(configDirectory, "station-safety");
      this.storagePath = join(projectPath, ".qdevbot", "station-safety-authorizations");
    }
    ensurePrivateDirectory(this.keyStoragePath, true);
    ensurePrivateDirectory(this.storagePath, true);
    if (typeof storage !== "string") {
      const canonicalProjectPath = realpathSync(resolve(storage.projectPath));
      const canonicalKeyStoragePath = realpathSync(this.keyStoragePath);
      const canonicalRelative = relative(canonicalProjectPath, canonicalKeyStoragePath);
      if (
        canonicalRelative === ""
        || (canonicalRelative !== ".." && !canonicalRelative.startsWith(`..${sep}`) && !isAbsolute(canonicalRelative))
      ) {
        throw new Error("Trusted QDevBot config for the Station safety key must be outside the Project.");
      }
    }
    this.keyPath = join(this.keyStoragePath, KEY_FILE);
    this.authorizationsPath = join(this.storagePath, "authorizations");
    ensurePrivateDirectory(this.authorizationsPath, true);
    if (!existsSync(this.keyPath)) {
      const descriptor = openSync(
        this.keyPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      try {
        applyPrivateMode(this.keyPath, 0o600);
        writeFileSync(descriptor, `${randomBytes(32).toString("hex")}\n`, "utf8");
        fsyncSync(descriptor);
      } finally {
        closeSync(descriptor);
      }
    }
    const encoded = readPrivateFile(this.keyPath, "Station safety host key").trim();
    if (!SHA256.test(encoded)) throw new Error("Station safety host key is invalid.");
    this.hostKey = Buffer.from(encoded, "hex");
  }

  issue(input: IssueDesktopStationSafetyAuthorizationInput): DesktopStationSafetyAuthorizationEvidence {
    this.requireSafeStorage();
    if (input.confirmed !== true) throw new Error("Station safety authorization requires literal true confirmation.");
    if (!isDesktopStationSafetyProviderAuthority(input.authority)) throw new Error("Station safety authority is invalid.");
    if (!SHA256.test(input.manualEvidenceSha256)) throw new Error("Manual hardware protocol evidence must be a SHA-256 hash.");
    const confirmedAt = input.confirmedAt ?? new Date().toISOString();
    if (!Number.isFinite(Date.parse(confirmedAt))) throw new Error("Station safety authorization timestamp is invalid.");
    const authoritySha256 = canonicalStationSafetyAuthorityHash(input.authority);
    const authorization: DesktopStationSafetyAuthorization = {
      schemaVersion: "qdevbot.station-safety-authorization/1",
      authorizationId: randomUUID(),
      authoritySha256,
      stationRevisionId: input.authority.stationRevisionId,
      snapshotId: input.authority.snapshotId,
      providerId: input.authority.providerId,
      providerRevision: input.authority.providerRevision,
      manualEvidenceSha256: input.manualEvidenceSha256,
      authorizer: "local-user",
      confirmed: true,
      confirmedAt,
    };
    const receiptPayload: Omit<DesktopStationSafetyAuthorizationReceipt, "recordMac"> = {
      schemaVersion: RECEIPT_SCHEMA,
      authorizationSha256: canonicalStationSafetyAuthorizationHash(authorization),
      authoritySha256,
    };
    const receipt: DesktopStationSafetyAuthorizationReceipt = {
      ...receiptPayload,
      recordMac: this.mac(receiptPayload),
    };
    const envelope: StoredAuthorizationEnvelope = { authorization, receipt };
    writePrivateNoReplaceAtomic(
      this.authorizationPath(authoritySha256),
      `${JSON.stringify(envelope, null, 2)}\n`,
    );
    return structuredClone(envelope);
  }

  find(authority: DesktopStationSafetyProviderAuthority): DesktopStationSafetyAuthorizationEvidence | null {
    this.requireSafeStorage();
    if (!isDesktopStationSafetyProviderAuthority(authority)) throw new Error("Station safety authority is invalid.");
    const durablePath = this.authorizationPath(canonicalStationSafetyAuthorityHash(authority));
    const candidates = existsSync(durablePath)
      ? [durablePath]
      : readdirSync(this.authorizationsPath)
          .filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
          .map((name) => join(this.authorizationsPath, name));
    for (const path of candidates) {
      let envelope: StoredAuthorizationEnvelope;
      try {
        envelope = JSON.parse(readPrivateFile(path, "Station safety authorization record")) as StoredAuthorizationEnvelope;
      } catch (error) {
        if (error instanceof Error && /symbolic link|private regular file|permissions|changed|read limit/i.test(error.message)) throw error;
        throw new Error("Station safety authorization record is invalid.");
      }
      if (
        envelope
        && typeof envelope === "object"
        && exactKeys(envelope, ["authorization", "receipt"])
        && this.verify(authority, envelope.authorization, envelope.receipt)
      ) return structuredClone(envelope);
      if (path === durablePath) throw new Error("Station safety authorization record is invalid.");
    }
    return null;
  }

  verify(
    authority: DesktopStationSafetyProviderAuthority,
    authorization: DesktopStationSafetyAuthorization,
    receipt: DesktopStationSafetyAuthorizationReceipt,
  ): boolean {
    try {
      if (!isDesktopStationSafetyProviderAuthority(authority)) return false;
      if (!authorization || typeof authorization !== "object" || !exactKeys(authorization, [
        "schemaVersion", "authorizationId", "authoritySha256", "stationRevisionId", "snapshotId",
        "providerId", "providerRevision", "manualEvidenceSha256", "authorizer", "confirmed", "confirmedAt",
      ])) return false;
      if (!receipt || typeof receipt !== "object" || !exactKeys(receipt, [
        "schemaVersion", "authorizationSha256", "authoritySha256", "recordMac",
      ])) return false;
      if (
        authorization.schemaVersion !== "qdevbot.station-safety-authorization/1"
        || !authorization.authorizationId
        || authorization.stationRevisionId !== authority.stationRevisionId
        || authorization.providerId !== authority.providerId
        || authorization.providerRevision !== authority.providerRevision
        || !SHA256.test(authorization.manualEvidenceSha256)
        || authorization.authorizer !== "local-user"
        || authorization.confirmed !== true
        || !Number.isFinite(Date.parse(authorization.confirmedAt))
        || receipt.schemaVersion !== RECEIPT_SCHEMA
        || receipt.authorizationSha256 !== canonicalStationSafetyAuthorizationHash(authorization)
        || receipt.authoritySha256 !== authorization.authoritySha256
        || !SHA256.test(receipt.recordMac)
      ) return false;
      const payload = {
        schemaVersion: receipt.schemaVersion,
        authorizationSha256: receipt.authorizationSha256,
        authoritySha256: receipt.authoritySha256,
      };
      const expected = this.mac(payload);
      return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(receipt.recordMac, "hex"));
    } catch {
      return false;
    }
  }

  private authorizationPath(authoritySha256: string): string {
    if (!SHA256.test(authoritySha256)) throw new Error("Station safety authority hash is invalid.");
    return join(this.authorizationsPath, `${authoritySha256}.json`);
  }

  private mac(payload: object): string {
    return createHmac("sha256", this.hostKey)
      .update(RECEIPT_SCHEMA)
      .update("\0")
      .update(canonicalJson(payload))
      .digest("hex");
  }

  private requireSafeStorage(): void {
    ensurePrivateDirectory(this.keyStoragePath);
    ensurePrivateDirectory(resolve(this.storagePath));
    ensurePrivateDirectory(this.authorizationsPath);
    requirePrivateFile(this.keyPath, "Station safety host key");
  }
}
