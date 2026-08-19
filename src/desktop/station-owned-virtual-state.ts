import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import {
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { DesktopStationSafetyReadback, DesktopStationSafetyStep } from "./station-safety-provider-registry.js";
import { renameReplaceSync } from "./platform-filesystem.js";

export type DesktopVirtualStateValue = string | number | boolean | null;

export interface DesktopStationOwnedVirtualParameter {
  instrument: string;
  parameter: string;
  initialValue: DesktopVirtualStateValue;
  safeValue: DesktopVirtualStateValue;
  allowedValues: DesktopVirtualStateValue[];
}

export interface DesktopStationOwnedVirtualStateBridge {
  schemaVersion: "qdevbot.station-owned-virtual-state/1";
  parameters: DesktopStationOwnedVirtualParameter[];
}

export interface DesktopStationSafetyProviderHost {
  readonly virtualState: {
    checkHealth(
      snapshotId: string,
      bridge: DesktopStationOwnedVirtualStateBridge,
    ): Promise<{ healthy: boolean; readbacks: DesktopStationSafetyReadback[] }>;
    applySafety(
      snapshotId: string,
      bridge: DesktopStationOwnedVirtualStateBridge,
      kind: "abort" | "finalize",
      operationId: string,
    ): Promise<{ operationId: string; steps: DesktopStationSafetyStep[] }>;
    readFinal(
      snapshotId: string,
      bridge: DesktopStationOwnedVirtualStateBridge,
      operationId: string,
    ): Promise<{
      operationId: string;
      safe: boolean;
      ruleId: string;
      readbacks: DesktopStationSafetyReadback[];
    }>;
  };
}

interface PersistedVirtualOperation {
  operationId: string;
  kind: "abort" | "finalize";
  completedAt: string;
  executionCount: 1;
  finalReadbacks: Record<string, DesktopVirtualStateValue>;
}

interface PersistedVirtualState {
  schemaVersion: 1;
  bridgeSha256: string;
  parameters: Record<string, DesktopVirtualStateValue>;
  operations: Record<string, PersistedVirtualOperation>;
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

function isValue(value: unknown): value is DesktopVirtualStateValue {
  return value === null
    || typeof value === "string"
    || typeof value === "boolean"
    || (typeof value === "number" && Number.isFinite(value));
}

function sameValue(left: DesktopVirtualStateValue, right: DesktopVirtualStateValue): boolean {
  return Object.is(left, right);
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
  if (encoded === undefined) throw new Error("Virtual Station state contains an unsupported value.");
  return encoded;
}

export function normalizeStationOwnedVirtualStateBridge(
  value: unknown,
): DesktopStationOwnedVirtualStateBridge {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Station-owned virtual-state bridge is malformed.");
  }
  const bridge = value as Partial<DesktopStationOwnedVirtualStateBridge>;
  if (
    Object.keys(bridge).sort().join(",") !== "parameters,schemaVersion"
    || bridge.schemaVersion !== "qdevbot.station-owned-virtual-state/1"
    || !Array.isArray(bridge.parameters)
    || bridge.parameters.length === 0
    || bridge.parameters.length > 100
  ) throw new Error("Station-owned virtual-state bridge is malformed.");
  const names = new Set<string>();
  const parameters = bridge.parameters.map((raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Station-owned virtual parameter is malformed.");
    }
    const parameter = raw as Partial<DesktopStationOwnedVirtualParameter>;
    if (
      Object.keys(parameter).sort().join(",") !== "allowedValues,initialValue,instrument,parameter,safeValue"
      || typeof parameter.instrument !== "string"
      || !SAFE_ID.test(parameter.instrument)
      || typeof parameter.parameter !== "string"
      || !SAFE_ID.test(parameter.parameter)
      || !isValue(parameter.initialValue)
      || !isValue(parameter.safeValue)
      || !Array.isArray(parameter.allowedValues)
      || parameter.allowedValues.length === 0
      || parameter.allowedValues.length > 100
      || !parameter.allowedValues.every(isValue)
      || !parameter.allowedValues.some((candidate) => sameValue(candidate, parameter.initialValue!))
      || !parameter.allowedValues.some((candidate) => sameValue(candidate, parameter.safeValue!))
    ) throw new Error("Station-owned virtual parameter is malformed.");
    const name = `${parameter.instrument}.${parameter.parameter}`;
    if (names.has(name)) throw new Error("Station-owned virtual parameter is duplicated.");
    names.add(name);
    return {
      instrument: parameter.instrument,
      parameter: parameter.parameter,
      initialValue: parameter.initialValue,
      safeValue: parameter.safeValue,
      allowedValues: structuredClone(parameter.allowedValues),
    };
  });
  return Object.freeze({
    schemaVersion: "qdevbot.station-owned-virtual-state/1",
    parameters: Object.freeze(parameters.map((parameter) => Object.freeze(parameter))) as unknown as DesktopStationOwnedVirtualParameter[],
  });
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  const descriptor = openSync(temporary, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  renameReplaceSync(temporary, path);
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 16_384) throw new Error("Request body exceeds 16 KiB.");
    chunks.push(bytes);
  }
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("JSON body must be an object.");
  return parsed as Record<string, unknown>;
}

class DesktopStationOwnedVirtualStateService {
  private readonly token = randomBytes(32).toString("hex");
  private readonly bridge: DesktopStationOwnedVirtualStateBridge;
  private readonly bridgeSha256: string;
  private readonly parameterByName: Map<string, DesktopStationOwnedVirtualParameter>;
  private state: PersistedVirtualState;
  private server: Server | null = null;
  private baseUrl: string | null = null;

  constructor(
    readonly statePath: string,
    bridge: DesktopStationOwnedVirtualStateBridge,
    private readonly normalWritesAuthorized: () => boolean,
  ) {
    this.bridge = normalizeStationOwnedVirtualStateBridge(bridge);
    this.bridgeSha256 = createHash("sha256").update(canonicalJson(this.bridge)).digest("hex");
    this.parameterByName = new Map(this.bridge.parameters.map((parameter) => [
      `${parameter.instrument}.${parameter.parameter}`,
      parameter,
    ]));
    this.state = existsSync(statePath)
      ? JSON.parse(readFileSync(statePath, "utf8")) as PersistedVirtualState
      : {
          schemaVersion: 1,
          bridgeSha256: this.bridgeSha256,
          parameters: Object.fromEntries(this.bridge.parameters.map((parameter) => [
            `${parameter.instrument}.${parameter.parameter}`,
            parameter.initialValue,
          ])),
          operations: {},
        };
    this.assertState();
    if (!existsSync(statePath)) this.persist();
  }

  async start(): Promise<{ url: string; token: string }> {
    if (this.server && this.baseUrl) return { url: this.baseUrl, token: this.token };
    const server = createServer(async (request, response) => {
      response.setHeader("Content-Type", "application/json");
      response.setHeader("Cache-Control", "no-store");
      try {
        if (request.headers.authorization !== `Bearer ${this.token}`) {
          response.statusCode = 401;
          response.end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        const parts = new URL(request.url ?? "/", "http://127.0.0.1").pathname.split("/").filter(Boolean);
        if (parts.length !== 4 || parts[0] !== "v1" || parts[1] !== "parameter") {
          response.statusCode = 404;
          response.end(JSON.stringify({ error: "Not found" }));
          return;
        }
        const name = `${decodeURIComponent(parts[2]!)}.${decodeURIComponent(parts[3]!)}`;
        const parameter = this.parameterByName.get(name);
        if (!parameter) {
          response.statusCode = 404;
          response.end(JSON.stringify({ error: "Virtual parameter is not declared" }));
          return;
        }
        if (request.method === "GET") {
          response.end(JSON.stringify({ value: this.state.parameters[name] }));
          return;
        }
        if (request.method === "POST") {
          if (!this.normalWritesAuthorized()) {
            response.statusCode = 423;
            response.end(JSON.stringify({ error: "Normal device writes are fenced" }));
            return;
          }
          const body = await readJsonBody(request);
          if (!isValue(body.value) || !parameter.allowedValues.some((candidate) => sameValue(candidate, body.value as DesktopVirtualStateValue))) {
            response.statusCode = 422;
            response.end(JSON.stringify({ error: "Virtual parameter value is outside its reviewed domain" }));
            return;
          }
          this.state.parameters[name] = body.value;
          this.persist();
          response.end(JSON.stringify({ value: body.value }));
          return;
        }
        response.statusCode = 405;
        response.end(JSON.stringify({ error: "Method not allowed" }));
      } catch (error) {
        response.statusCode = 400;
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolvePromise);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Could not bind the Station-owned virtual-state bridge.");
    this.server = server;
    this.baseUrl = `http://127.0.0.1:${address.port}`;
    return { url: this.baseUrl, token: this.token };
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.baseUrl = null;
    if (!server) return;
    await new Promise<void>((resolvePromise, reject) => server.close((error) => error ? reject(error) : resolvePromise()));
  }

  checkHealth(): { healthy: boolean; readbacks: DesktopStationSafetyReadback[] } {
    const readbacks = this.readbacks();
    return {
      healthy: this.bridge.parameters.every((parameter) => sameValue(
        this.state.parameters[`${parameter.instrument}.${parameter.parameter}`]!,
        parameter.safeValue,
      )),
      readbacks,
    };
  }

  applySafety(kind: "abort" | "finalize", operationId: string): { operationId: string; steps: DesktopStationSafetyStep[] } {
    if (!operationId) throw new Error("Virtual safety operation ID is required.");
    const key = `${kind}:${operationId}`;
    const existing = this.state.operations[key];
    if (!existing) {
      for (const parameter of this.bridge.parameters) {
        this.state.parameters[`${parameter.instrument}.${parameter.parameter}`] = parameter.safeValue;
      }
      this.state.operations[key] = {
        operationId,
        kind,
        completedAt: new Date().toISOString(),
        executionCount: 1,
        finalReadbacks: structuredClone(this.state.parameters),
      };
      this.persist();
    }
    return {
      operationId,
      steps: [{
        stepId: `station-owned-virtual-${kind}`,
        status: "completed",
        detail: existing ? "Previously completed result returned." : "Reviewed virtual parameters were restored to their safe values.",
      }],
    };
  }

  readFinal(operationId: string): {
    operationId: string;
    safe: boolean;
    ruleId: string;
    readbacks: DesktopStationSafetyReadback[];
  } {
    if (!Object.values(this.state.operations).some((operation) => operation.operationId === operationId)) {
      throw new Error(`No virtual safety operation is recorded for operationId ${operationId}.`);
    }
    const health = this.checkHealth();
    return {
      operationId,
      safe: health.healthy,
      ruleId: `station-owned-virtual-safe-${this.bridgeSha256.slice(0, 16)}`,
      readbacks: health.readbacks,
    };
  }

  private readbacks(): DesktopStationSafetyReadback[] {
    const observedAt = new Date().toISOString();
    return this.bridge.parameters.map((parameter) => ({
      instrument: parameter.instrument,
      parameter: parameter.parameter,
      value: this.state.parameters[`${parameter.instrument}.${parameter.parameter}`],
      observedAt,
    }));
  }

  private assertState(): void {
    if (
      this.state.schemaVersion !== 1
      || this.state.bridgeSha256 !== this.bridgeSha256
      || !this.state.parameters
      || typeof this.state.parameters !== "object"
      || Array.isArray(this.state.parameters)
      || !this.state.operations
      || typeof this.state.operations !== "object"
      || Array.isArray(this.state.operations)
      || Object.keys(this.state.parameters).sort().join(",") !== [...this.parameterByName.keys()].sort().join(",")
    ) throw new Error("Persisted Station-owned virtual state is invalid.");
    for (const [name, parameter] of this.parameterByName) {
      const value = this.state.parameters[name];
      if (!isValue(value) || !parameter.allowedValues.some((candidate) => sameValue(candidate, value))) {
        throw new Error("Persisted Station-owned virtual state is invalid.");
      }
    }
  }

  private persist(): void {
    writeJsonAtomic(this.statePath, this.state);
  }
}

export class DesktopStationOwnedVirtualStateHost {
  private readonly services = new Map<string, DesktopStationOwnedVirtualStateService>();

  readonly providerHost: DesktopStationSafetyProviderHost = Object.freeze({
    virtualState: Object.freeze({
      checkHealth: async (snapshotId: string, bridge: DesktopStationOwnedVirtualStateBridge) => (
        this.requireService(snapshotId, bridge).checkHealth()
      ),
      applySafety: async (
        snapshotId: string,
        bridge: DesktopStationOwnedVirtualStateBridge,
        kind: "abort" | "finalize",
        operationId: string,
      ) => this.requireService(snapshotId, bridge).applySafety(kind, operationId),
      readFinal: async (
        snapshotId: string,
        bridge: DesktopStationOwnedVirtualStateBridge,
        operationId: string,
      ) => this.requireService(snapshotId, bridge).readFinal(operationId),
    }),
  });

  constructor(
    private readonly stateRoot: string,
    private readonly normalWritesAuthorized: () => boolean = () => false,
  ) {}

  async startBridge(
    snapshotId: string,
    bridge: DesktopStationOwnedVirtualStateBridge,
  ): Promise<{ url: string; token: string }> {
    return this.requireService(snapshotId, bridge).start();
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.services.values()].map((service) => service.stop()));
    this.services.clear();
  }

  private requireService(
    snapshotId: string,
    bridge: DesktopStationOwnedVirtualStateBridge,
  ): DesktopStationOwnedVirtualStateService {
    if (!SAFE_ID.test(snapshotId)) throw new Error("Virtual Station snapshot identity is invalid.");
    const normalized = normalizeStationOwnedVirtualStateBridge(bridge);
    const key = `${snapshotId}:${createHash("sha256").update(canonicalJson(normalized)).digest("hex")}`;
    const existing = this.services.get(key);
    if (existing) return existing;
    if ([...this.services.keys()].some((candidate) => candidate.startsWith(`${snapshotId}:`))) {
      throw new Error("Virtual Station bridge authority changed for an existing snapshot.");
    }
    const service = new DesktopStationOwnedVirtualStateService(
      join(this.stateRoot, `${snapshotId}.json`),
      normalized,
      this.normalWritesAuthorized,
    );
    this.services.set(key, service);
    return service;
  }
}
