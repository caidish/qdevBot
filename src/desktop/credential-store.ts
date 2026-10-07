import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { applyPrivateMode, renameReplaceSync } from "./platform-filesystem.js";

interface CredentialFile {
  schemaVersion: 1;
  stationEndpoints: Record<string, { headers: Record<string, string>; createdAt: string }>;
}

const EMPTY: CredentialFile = { schemaVersion: 1, stationEndpoints: {} };
const FORBIDDEN_HEADER = /^(?:connection|content-length|host|proxy-authorization|set-cookie|te|trailer|transfer-encoding|upgrade)$/i;
const CREDENTIAL_REF = /^station-cred-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function processIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function validatedHeaders(input: Record<string, string>): Record<string, string> {
  const entries = Object.entries(input);
  if (entries.length < 1 || entries.length > 32) throw new Error("Endpoint credentials require 1 to 32 headers.");
  const headers: Record<string, string> = {};
  for (const [rawName, rawValue] of entries) {
    const name = rawName.trim().toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]{1,100}$/.test(name) || FORBIDDEN_HEADER.test(name)) {
      throw new Error(`Endpoint credential header is not allowed: ${rawName}.`);
    }
    if (typeof rawValue !== "string" || !rawValue || rawValue.length > 8_192 || /[\r\n]/.test(rawValue)) {
      throw new Error(`Endpoint credential header value is invalid: ${rawName}.`);
    }
    headers[name] = rawValue;
  }
  if (Buffer.byteLength(JSON.stringify(headers), "utf8") > 16 * 1024) {
    throw new Error("Endpoint credential headers exceed 16 KiB.");
  }
  return headers;
}

/** Private local credential storage. Station records receive only opaque references. */
export class DesktopCredentialStore {
  readonly path: string;
  private readonly lockPath: string;

  constructor(configDirectory: string) {
    this.path = join(configDirectory, "station-credentials.json");
    this.lockPath = join(configDirectory, "station-credentials.lock");
  }

  putStationEndpoint(headers: Record<string, string>): string {
    const validated = validatedHeaders(headers);
    return this.mutate((file) => {
      const credentialRef = `station-cred-${randomUUID()}`;
      file.stationEndpoints[credentialRef] = {
        headers: validated,
        createdAt: new Date().toISOString(),
      };
      return credentialRef;
    });
  }

  hasStationEndpoint(credentialRef: string): boolean {
    return Boolean(this.load().stationEndpoints[credentialRef]);
  }

  resolveStationEndpoint(credentialRef: string): Record<string, string> {
    const stored = this.load().stationEndpoints[credentialRef];
    if (!stored) throw new Error("Station endpoint credential reference is unavailable.");
    return structuredClone(stored.headers);
  }

  removeStationEndpoint(credentialRef: string): void {
    if (!this.hasStationEndpoint(credentialRef)) return;
    this.mutate((file) => {
      delete file.stationEndpoints[credentialRef];
    });
  }

  private load(): CredentialFile {
    if (!existsSync(this.path)) return structuredClone(EMPTY);
    if (lstatSync(this.path).isSymbolicLink()) throw new Error("Station credential store cannot be a symbolic link.");
    applyPrivateMode(dirname(this.path), 0o700);
    applyPrivateMode(this.path, 0o600);
    const parsed = JSON.parse(readFileSync(this.path, "utf8")) as Partial<CredentialFile>;
    if (parsed.schemaVersion !== 1 || !parsed.stationEndpoints || typeof parsed.stationEndpoints !== "object") {
      throw new Error("Station credential store is invalid.");
    }
    for (const [credentialRef, value] of Object.entries(parsed.stationEndpoints)) {
      if (!CREDENTIAL_REF.test(credentialRef) || !value || typeof value !== "object") {
        throw new Error("Station credential store contains an invalid reference.");
      }
      const candidate = value as { headers?: Record<string, string>; createdAt?: unknown };
      validatedHeaders(candidate.headers ?? {});
      if (typeof candidate.createdAt !== "string" || !Number.isFinite(Date.parse(candidate.createdAt))) {
        throw new Error("Station credential store contains an invalid creation timestamp.");
      }
    }
    return parsed as CredentialFile;
  }

  private save(file: CredentialFile): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    applyPrivateMode(dirname(this.path), 0o700);
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    let descriptor: number | undefined;
    try {
      descriptor = openSync(temporary, "wx", 0o600);
      writeFileSync(descriptor, `${JSON.stringify(file, null, 2)}\n`, "utf8");
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = undefined;
      renameReplaceSync(temporary, this.path);
      applyPrivateMode(this.path, 0o600);
      if (process.platform !== "win32") {
        const directoryDescriptor = openSync(dirname(this.path), "r");
        try {
          fsyncSync(directoryDescriptor);
        } finally {
          closeSync(directoryDescriptor);
        }
      }
    } catch (error) {
      if (descriptor !== undefined) closeSync(descriptor);
      if (existsSync(temporary)) unlinkSync(temporary);
      throw error;
    }
  }

  private mutate<T>(operation: (file: CredentialFile) => T): T {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    applyPrivateMode(dirname(this.path), 0o700);
    const acquire = (): number => {
      try {
        return openSync(this.lockPath, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !this.recoverStaleLock()) throw error;
        return openSync(this.lockPath, "wx", 0o600);
      }
    };
    let lockDescriptor: number;
    try {
      lockDescriptor = acquire();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new Error("Station credentials are being changed by another Desktop process; retry after it finishes.");
      }
      throw error;
    }
    const lockInode = fstatSync(lockDescriptor).ino;
    try {
      writeFileSync(lockDescriptor, `${JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })}\n`, "utf8");
      fsyncSync(lockDescriptor);
      const file = this.load();
      const result = operation(file);
      this.save(file);
      return result;
    } finally {
      closeSync(lockDescriptor);
      if (existsSync(this.lockPath) && !lstatSync(this.lockPath).isSymbolicLink() && lstatSync(this.lockPath).ino === lockInode) {
        unlinkSync(this.lockPath);
      }
    }
  }

  private recoverStaleLock(): boolean {
    try {
      if (lstatSync(this.lockPath).isSymbolicLink()) return false;
      const record = JSON.parse(readFileSync(this.lockPath, "utf8")) as { pid?: unknown };
      if (typeof record.pid !== "number" || processIsAlive(record.pid)) return false;
      unlinkSync(this.lockPath);
      return true;
    } catch {
      if (!existsSync(this.lockPath)) return true;
      if (lstatSync(this.lockPath).isSymbolicLink()) return false;
      if (statSync(this.lockPath).mtimeMs >= Date.now() - 10 * 60 * 1000) return false;
      unlinkSync(this.lockPath);
      return true;
    }
  }
}
