import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { renameReplaceSync } from "./platform-filesystem.js";

export type DesktopDeviceWriteChannel = "normal" | "privileged-safety";

export interface DesktopDeviceWriteLedgerRecord {
  recordId: string;
  occurredAt: string;
  kind:
    | "epoch-initialized"
    | "epoch-revoked"
    | "epoch-recovered"
    | "normal-writes-suspended"
    | "normal-writes-authorized"
    | "normal-write-accepted"
    | "normal-write-rejected"
    | "privileged-safety-write-accepted"
    | "privileged-safety-write-rejected";
  channel: DesktopDeviceWriteChannel;
  source: string;
  epoch: number;
  operationId?: string;
  detail?: string;
}

export interface DesktopDeviceWriteBrokerStatus {
  epoch: number;
  writesRevoked: boolean;
  normalWritesAuthorized: boolean;
  operationId?: string;
  ledgerPath: string;
  statePath: string;
  boundKernelId?: string;
  boundMcpEndpoint?: string;
}

export interface DesktopDeviceWriteLease {
  readonly epoch: number;
  readonly source: string;
  dispatch<T>(action: () => Promise<T>, source?: string): Promise<T>;
}

export interface DesktopPrivilegedSafetyWriteAuthority {
  readonly epoch: number;
  readonly operationId: string;
  dispatch<T>(action: () => Promise<T>, source?: string): Promise<T>;
}

export interface DesktopDeviceWriteRevocationAcknowledgement {
  status: DesktopDeviceWriteBrokerStatus;
  safetyWriteAuthority: DesktopPrivilegedSafetyWriteAuthority;
}

interface PersistedDeviceWriteState {
  schemaVersion: 1;
  epoch: number;
  writesRevoked: boolean;
  normalWritesAuthorized: boolean;
  operationId?: string;
  boundKernelId?: string;
  boundMcpEndpoint?: string;
}

interface DeviceWriteEpochLockOwner {
  schemaVersion: 1;
  token: string;
  ownerPid: number;
  operationId: string;
  acquiredAt: string;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function fsyncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const descriptor = openSync(path, constants.O_RDONLY);
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function normalWriteAuthorityFailure(
  leaseEpoch: number,
  current: PersistedDeviceWriteState,
): string {
  if (current.writesRevoked) {
    const owner = current.operationId
      ? ` by safety operation ${current.operationId}`
      : " by an unidentified safety operation";
    return `Normal device writes are revoked or fenced${owner} in epoch ${current.epoch}.`;
  }
  if (!current.normalWritesAuthorized) {
    return `Normal device writes are unauthorized because no fresh attested control frontend owns epoch ${current.epoch}.`;
  }
  return `Normal device-write lease is stale or fenced (lease epoch ${leaseEpoch}, current epoch ${current.epoch}).`;
}

/**
 * Project-scoped write epoch shared by Desktop, InstrMCP, and the managed
 * Python control kernel. Epoch rotation invalidates every previously issued
 * normal-write lease. The JSON state is intentionally small because the
 * Python setter guard re-opens it at the lowest QCoDeS write boundary.
 */
export class DesktopDeviceWriteBroker {
  readonly ledgerPath: string;
  readonly statePath: string;
  readonly lockPath: string;
  private readonly stateLockPath: string;

  constructor(options: { ledgerPath: string }) {
    this.ledgerPath = options.ledgerPath;
    this.statePath = `${options.ledgerPath}.state.json`;
    this.lockPath = `${options.ledgerPath}.epoch-lock`;
    this.stateLockPath = `${options.ledgerPath}.state-lock`;
    mkdirSync(dirname(this.ledgerPath), { recursive: true, mode: 0o700 });
    const initial: PersistedDeviceWriteState = {
      schemaVersion: 1,
      epoch: 1,
      writesRevoked: false,
      normalWritesAuthorized: false,
    };
    if (this.initializeState(initial)) {
      this.append({
        kind: "epoch-initialized",
        channel: "normal",
        source: "desktop-runtime",
        epoch: initial.epoch,
      });
    } else {
      this.readState();
    }
  }

  getStatus(): DesktopDeviceWriteBrokerStatus {
    const state = this.readState();
    return {
      epoch: state.epoch,
      writesRevoked: state.writesRevoked,
      normalWritesAuthorized: state.normalWritesAuthorized,
      ...(state.operationId ? { operationId: state.operationId } : {}),
      ledgerPath: this.ledgerPath,
      statePath: this.statePath,
      ...(state.boundKernelId ? { boundKernelId: state.boundKernelId } : {}),
      ...(state.boundMcpEndpoint ? { boundMcpEndpoint: state.boundMcpEndpoint } : {}),
    };
  }

  acquireNormalWriteLease(source: string): DesktopDeviceWriteLease {
    const state = this.readState();
    if (state.writesRevoked) {
      throw new Error(normalWriteAuthorityFailure(state.epoch, state));
    }
    const epoch = state.epoch;
    return {
      epoch,
      source,
      dispatch: async <T>(action: () => Promise<T>, sourceOverride?: string): Promise<T> => {
        const dispatchSource = sourceOverride ?? source;
        const before = this.readState();
        if (!before.normalWritesAuthorized || before.writesRevoked || before.epoch !== epoch) {
          this.appendNormalRejection(dispatchSource, epoch, before);
          throw new Error(normalWriteAuthorityFailure(epoch, before));
        }
        try {
          const result = await action();
          const after = this.readState();
          if (!after.normalWritesAuthorized || after.writesRevoked || after.epoch !== epoch) {
            throw new Error(normalWriteAuthorityFailure(epoch, after));
          }
          this.append({
            kind: "normal-write-accepted",
            channel: "normal",
            source: dispatchSource,
            epoch,
          });
          return result;
        } catch (error) {
          const current = this.readState();
          if (current.writesRevoked || current.epoch !== epoch) {
            this.appendNormalRejection(dispatchSource, epoch, current, error);
          }
          throw error;
        }
      },
    };
  }

  async revokeNormalWrites(operationId: string): Promise<DesktopDeviceWriteRevocationAcknowledgement> {
    if (!operationId) throw new Error("Safety operation identity is required to revoke normal writes.");
    return this.withStateLock(async () => {
      const current = this.readState();
      const sameOperation = current.writesRevoked && current.operationId === operationId;
      const next: PersistedDeviceWriteState = sameOperation
        ? { ...current, normalWritesAuthorized: false }
        : {
            ...current,
            epoch: current.epoch + 1,
            writesRevoked: true,
            normalWritesAuthorized: false,
            operationId,
          };
      if (!sameOperation || current.normalWritesAuthorized) {
        this.writeState(next);
        if (!sameOperation) {
          this.append({
            kind: "epoch-revoked",
            channel: "normal",
            source: "safety-operation",
            epoch: next.epoch,
            operationId,
          });
        }
      }
      return {
        status: this.getStatus(),
        safetyWriteAuthority: this.createPrivilegedAuthority(next.epoch, operationId),
      };
    }, operationId, true);
  }

  async setNormalWritesAuthorized(
    authorized: false,
  ): Promise<DesktopDeviceWriteBrokerStatus>;
  async setNormalWritesAuthorized(
    authorized: true,
    authority: { expectedEpoch: number; expectedKernelId: string },
  ): Promise<DesktopDeviceWriteBrokerStatus>;
  async setNormalWritesAuthorized(
    authorized: boolean,
    authority?: { expectedEpoch: number; expectedKernelId: string },
  ): Promise<DesktopDeviceWriteBrokerStatus> {
    return this.withStateLock(async () => {
      const current = this.readState();
      if (authorized) {
        if (
          !authority
          || !Number.isSafeInteger(authority.expectedEpoch)
          || authority.expectedEpoch !== current.epoch
          || typeof authority.expectedKernelId !== "string"
          || authority.expectedKernelId.length === 0
          || !current.boundKernelId
          || authority.expectedKernelId !== current.boundKernelId
          || current.writesRevoked
        ) {
          throw new Error("Normal device-write authorization requires a fresh attested frontend bound to the exact current epoch and control kernel.");
        }
      }
      if (current.normalWritesAuthorized === authorized) return this.getStatus();
      const next: PersistedDeviceWriteState = { ...current, normalWritesAuthorized: authorized };
      this.writeState(next);
      this.append({
        kind: authorized ? "normal-writes-authorized" : "normal-writes-suspended",
        channel: "normal",
        source: authorized ? "attested-control-frontend" : "control-frontend-gate",
        epoch: next.epoch,
        ...(next.operationId ? { operationId: next.operationId } : {}),
      });
      return this.getStatus();
    }, `frontend-authorization:${authorized ? "allow" : "suspend"}`, true);
  }

  async recoverNormalWrites(operationId: string): Promise<DesktopDeviceWriteBrokerStatus> {
    if (!operationId) throw new Error("Verified safety operation identity is required to recover normal writes.");
    return this.withStateLock(async () => {
      const current = this.readState();
      if (!current.writesRevoked) return this.getStatus();
      if (current.operationId !== operationId) {
        throw new Error(`Device-write recovery operation ${operationId} does not own revoked epoch ${current.epoch}.`);
      }
      const next: PersistedDeviceWriteState = {
        ...current,
        epoch: current.epoch + 1,
        writesRevoked: false,
        normalWritesAuthorized: false,
      };
      delete next.operationId;
      this.writeState(next);
      this.append({
        kind: "epoch-recovered",
        channel: "normal",
        source: "verified-safety-recovery",
        epoch: next.epoch,
        operationId,
      });
      return this.getStatus();
    }, operationId, true);
  }

  async bindRuntime(binding: { kernelId?: string; mcpEndpoint?: string }): Promise<void> {
    await this.withStateLock(async () => {
      const current = this.readState();
      const next: PersistedDeviceWriteState = { ...current };
      const kernelChanged = current.boundKernelId !== binding.kernelId;
      if (binding.kernelId === undefined) delete next.boundKernelId;
      else next.boundKernelId = binding.kernelId;
      if (binding.mcpEndpoint === undefined) delete next.boundMcpEndpoint;
      else next.boundMcpEndpoint = binding.mcpEndpoint;
      if (kernelChanged) next.normalWritesAuthorized = false;
      this.writeState(next);
    }, `runtime-binding:${binding.kernelId ?? "none"}`);
  }

  private createPrivilegedAuthority(
    epoch: number,
    operationId: string,
  ): DesktopPrivilegedSafetyWriteAuthority {
    return {
      epoch,
      operationId,
      dispatch: async <T>(action: () => Promise<T>, source = "station-safety-provider"): Promise<T> => {
        const state = this.readState();
        if (!state.writesRevoked || state.epoch !== epoch || state.operationId !== operationId) {
          this.append({
            kind: "privileged-safety-write-rejected",
            channel: "privileged-safety",
            source,
            epoch,
            operationId,
            detail: "Privileged safety authority no longer owns the revoked device-write epoch.",
          });
          throw new Error("Privileged safety write authority is stale or does not own the revoked epoch.");
        }
        try {
          const result = await action();
          this.append({
            kind: "privileged-safety-write-accepted",
            channel: "privileged-safety",
            source,
            epoch,
            operationId,
          });
          return result;
        } catch (error) {
          this.append({
            kind: "privileged-safety-write-rejected",
            channel: "privileged-safety",
            source,
            epoch,
            operationId,
            detail: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      },
    };
  }

  private appendNormalRejection(
    source: string,
    leaseEpoch: number,
    current: PersistedDeviceWriteState,
    error?: unknown,
  ): void {
    this.append({
      kind: "normal-write-rejected",
      channel: "normal",
      source,
      epoch: current.epoch,
      ...(current.operationId ? { operationId: current.operationId } : {}),
      detail: `${normalWriteAuthorityFailure(leaseEpoch, current)}${error === undefined
        ? ""
        : ` Underlying dispatch error: ${error instanceof Error ? error.message : String(error)}`}`,
    });
  }

  private append(record: Omit<DesktopDeviceWriteLedgerRecord, "recordId" | "occurredAt">): void {
    appendFileSync(this.ledgerPath, `${JSON.stringify({
      recordId: randomUUID(),
      occurredAt: new Date().toISOString(),
      ...record,
    } satisfies DesktopDeviceWriteLedgerRecord)}\n`, { encoding: "utf8", mode: 0o600 });
  }

  private readState(): PersistedDeviceWriteState {
    const value = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<PersistedDeviceWriteState>;
    if (
      value.schemaVersion !== 1
      || !Number.isSafeInteger(value.epoch)
      || Number(value.epoch) < 1
      || typeof value.writesRevoked !== "boolean"
      || typeof value.normalWritesAuthorized !== "boolean"
      || (value.operationId !== undefined && typeof value.operationId !== "string")
      || (value.boundKernelId !== undefined && typeof value.boundKernelId !== "string")
      || (value.boundMcpEndpoint !== undefined && typeof value.boundMcpEndpoint !== "string")
    ) {
      throw new Error("Device-write broker state is malformed; hardware writes remain unavailable.");
    }
    return value as PersistedDeviceWriteState;
  }

  private writeState(state: PersistedDeviceWriteState): void {
    const temporary = `${this.statePath}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state)}\n`, { encoding: "utf8", mode: 0o600 });
    const descriptor = openSync(temporary, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    renameReplaceSync(temporary, this.statePath);
    fsyncDirectory(dirname(this.statePath));
  }

  private initializeState(state: PersistedDeviceWriteState): boolean {
    const token = randomUUID();
    const candidate = `${this.statePath}.${process.pid}.${token}.candidate`;
    let descriptor: number | null = null;
    try {
      descriptor = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
      const encoded = Buffer.from(`${JSON.stringify(state)}\n`, "utf8");
      let offset = 0;
      while (offset < encoded.length) offset += writeSync(descriptor, encoded, offset);
      fsyncSync(descriptor);
      closeSync(descriptor);
      descriptor = null;
      try {
        linkSync(candidate, this.statePath);
        unlinkSync(candidate);
        fsyncDirectory(dirname(this.statePath));
        return true;
      } catch (error) {
        const code = error && typeof error === "object" ? (error as { code?: string }).code : undefined;
        if (code === "EEXIST") return false;
        throw error;
      }
    } finally {
      if (descriptor !== null) closeSync(descriptor);
      if (existsSync(candidate)) unlinkSync(candidate);
    }
  }

  private async withStateLock<T>(
    action: () => Promise<T>,
    operationId: string,
    allowDeadOwnerRecovery = false,
  ): Promise<T> {
    const deadline = Date.now() + 30_000;
    const owner: DeviceWriteEpochLockOwner = {
      schemaVersion: 1,
      token: randomUUID(),
      ownerPid: process.pid,
      operationId,
      acquiredAt: new Date().toISOString(),
    };
    while (true) {
      const candidate = `${this.stateLockPath}.${process.pid}.${owner.token}.candidate`;
      let descriptor: number | null = null;
      try {
        descriptor = openSync(candidate, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
        const encoded = Buffer.from(`${JSON.stringify(owner)}\n`, "utf8");
        let offset = 0;
        while (offset < encoded.length) offset += writeSync(descriptor, encoded, offset);
        fsyncSync(descriptor);
        closeSync(descriptor);
        descriptor = null;
        linkSync(candidate, this.stateLockPath);
        unlinkSync(candidate);
        fsyncDirectory(dirname(this.stateLockPath));
        break;
      } catch (error) {
        if (descriptor !== null) closeSync(descriptor);
        try {
          if (existsSync(candidate)) unlinkSync(candidate);
        } catch {
          // A failed candidate cleanup cannot authorize removing the shared lock.
        }
        const code = error && typeof error === "object" ? (error as { code?: string }).code : undefined;
        if (code !== "EEXIST") {
          throw new Error("Device-write epoch lock could not be acquired safely.", { cause: error });
        }
        const currentOwner = this.readEpochLockOwner(this.stateLockPath);
        if (
          allowDeadOwnerRecovery
          && currentOwner
          && !this.isProcessAlive(currentOwner.ownerPid)
          && this.readEpochLockOwner(this.stateLockPath)?.token === currentOwner.token
        ) {
          try {
            unlinkSync(this.stateLockPath);
            fsyncDirectory(dirname(this.stateLockPath));
            continue;
          } catch (unlinkError) {
            const unlinkCode = unlinkError && typeof unlinkError === "object"
              ? (unlinkError as { code?: string }).code
              : undefined;
            if (unlinkCode === "ENOENT") continue;
          }
        }
        if (Date.now() >= deadline) {
          throw new Error("Device-write epoch lock could not be acquired safely.", { cause: error });
        }
        await delay(10);
      }
    }
    try {
      return await action();
    } finally {
      const currentOwner = this.readEpochLockOwner(this.stateLockPath);
      if (!currentOwner || currentOwner.token !== owner.token) {
        throw new Error("Device-write epoch lock ownership changed before release.");
      }
      unlinkSync(this.stateLockPath);
      fsyncDirectory(dirname(this.stateLockPath));
    }
  }

  private readEpochLockOwner(path: string): DeviceWriteEpochLockOwner | null {
    if (!existsSync(path)) return null;
    const before = lstatSync(path);
    if (!before.isFile() || before.isSymbolicLink()) return null;
    const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    let text: string;
    try {
      const opened = fstatSync(descriptor);
      if (opened.dev !== before.dev || opened.ino !== before.ino) return null;
      text = readFileSync(descriptor, "utf8");
      const after = fstatSync(descriptor);
      if (after.size !== opened.size || after.mtimeMs !== opened.mtimeMs) return null;
    } finally {
      closeSync(descriptor);
    }
    try {
      const owner = JSON.parse(text) as Partial<DeviceWriteEpochLockOwner>;
      const keys = Object.keys(owner).sort();
      const expectedKeys = ["acquiredAt", "operationId", "ownerPid", "schemaVersion", "token"];
      if (
        keys.length !== expectedKeys.length
        || keys.some((key, index) => key !== expectedKeys[index])
        || owner.schemaVersion !== 1
        || typeof owner.token !== "string"
        || !/^[a-f0-9-]{36}$/.test(owner.token)
        || !Number.isSafeInteger(owner.ownerPid)
        || Number(owner.ownerPid) < 1
        || typeof owner.operationId !== "string"
        || owner.operationId.length === 0
        || typeof owner.acquiredAt !== "string"
        || !Number.isFinite(Date.parse(owner.acquiredAt))
      ) return null;
      return owner as DeviceWriteEpochLockOwner;
    } catch {
      return null;
    }
  }

  private isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      const code = error && typeof error === "object" ? (error as { code?: string }).code : undefined;
      return code !== "ESRCH";
    }
  }
}
