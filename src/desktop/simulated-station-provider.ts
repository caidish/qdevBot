import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { DesktopStationControlDescriptorV1 } from "./contract.js";
import type { DesktopStationSafetyProvider } from "./station-safety-provider-registry.js";

export const SIMULATED_STATION_PROVIDER_ID = "qdevbot.simulated-station";
export const SIMULATED_STATION_DRIVER_FILENAME = "qdevbot_desktop_simulator.py";
export const SIMULATED_STATION_PROFILE_YAML = [
  "# General-purpose public tutorial Station",
  "instruments:",
  "  demo_gate:",
  "    type: qdevbot_desktop_simulator.QDevBotSimulatedInstrument",
  "    parameters:",
  "      dac1:",
  "        label: Demo gate voltage",
  "        unit: V",
  "        limits: [-1.0, 1.0]",
  "        monitor: true",
  "",
].join("\n");

export const SIMULATED_STATION_DRIVER_SOURCE = `"""QDevBot Desktop's loopback-only QCoDeS tutorial driver."""
import json
import os
import urllib.request

from qcodes.instrument import Instrument
from qcodes.validators import Numbers


def _request(method, path, payload=None):
    base_url = os.environ["QDEVBOT_SIMULATOR_URL"]
    token = os.environ["QDEVBOT_SIMULATOR_TOKEN"]
    data = None if payload is None else json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        base_url + path,
        data=data,
        method=method,
        headers={
            "Authorization": "Bearer " + token,
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        return json.loads(response.read().decode("utf-8"))


class QDevBotSimulatedInstrument(Instrument):
    def __init__(self, name, **kwargs):
        super().__init__(name, **kwargs)
        self.add_parameter(
            "dac1",
            label="Demo gate voltage",
            unit="V",
            vals=Numbers(-1.0, 1.0),
            get_cmd=lambda: _request("GET", "/v1/parameter/demo_gate/dac1")["value"],
            set_cmd=lambda value: _request(
                "POST",
                "/v1/parameter/demo_gate/dac1",
                {"value": float(value)},
            ),
        )
`;
import { renameReplaceSync } from "./platform-filesystem.js";

const PROVIDER_PROTOCOL_SOURCE = JSON.stringify({
  schemaVersion: "qdevbot.simulated-station-provider/1",
  parameter: "demo_gate.dac1",
  bounds: [-1, 1],
  abort: "set-zero-and-read-back",
  finalize: "set-zero-and-read-back",
  preserveStateSupported: false,
  operationIdempotency: "persisted-result-by-kind-and-operation-id",
});
const SIMULATED_PROVIDER_HTTP_TIMEOUT_MS = 5_000;
const SIMULATED_PROVIDER_TEST_BARRIER_TIMEOUT_MS = 4_000;
const SIMULATED_PROVIDER_TEST_BARRIER_ENV = "QDEVBOT_RELEASE_TEST_SIMULATED_SAFETY_BARRIER";

export function simulatedSafetyTestBarrierPaths(directory: string): { pending: string; release: string } {
  return {
    pending: resolve(directory, "provider-pending.json"),
    release: resolve(directory, "provider-release"),
  };
}

function configuredSafetyTestBarrierDirectory(): string | null {
  const requested = process.env[SIMULATED_PROVIDER_TEST_BARRIER_ENV];
  if (!requested) return null;
  const qdevbotHome = process.env.QDEVBOT_HOME;
  if (!qdevbotHome || !isAbsolute(requested) || !isAbsolute(qdevbotHome)) {
    throw new Error("The simulated safety test barrier requires absolute release-test paths.");
  }
  const home = realpathSync(resolve(qdevbotHome));
  const directory = realpathSync(resolve(requested));
  const back = relative(home, directory);
  if (back === "" || back === ".." || back.startsWith(`..${sep}`) || isAbsolute(back)) {
    throw new Error("The simulated safety test barrier must stay inside QDEVBOT_HOME.");
  }
  const info = lstatSync(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("The simulated safety test barrier must be a real directory.");
  }
  return directory;
}

export const SIMULATED_STATION_PROVIDER_REVISION = createHash("sha256")
  .update(PROVIDER_PROTOCOL_SOURCE)
  .update("\0")
  .update(SIMULATED_STATION_DRIVER_SOURCE)
  .digest("hex");

export function simulatedStationControlDescriptor(): DesktopStationControlDescriptorV1 {
  return {
    schemaVersion: "qdevbot.station-control/1",
    health: {
      readbacks: [{ instrument: "demo_gate", parameter: "dac1" }],
      identityQueries: [],
    },
    safetyProvider: {
      providerId: SIMULATED_STATION_PROVIDER_ID,
      providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
      abortSummary: "Return the simulated gate to zero",
      finalizationSummary: "Return and verify the simulated gate at zero",
      finalReadbacks: [{ instrument: "demo_gate", parameter: "dac1" }],
      preserveStateSupported: false,
    },
  };
}

interface PersistedSimulatorOperation {
  operationId: string;
  kind: "abort" | "finalize";
  completedAt: string;
  executionCount: 1;
  finalReadbacks: Record<string, number>;
}

interface PersistedSimulatorState {
  schemaVersion: 1;
  parameters: { "demo_gate.dac1": number };
  operations: Record<string, PersistedSimulatorOperation>;
}

export interface SimulatedSafetyResult {
  operationId: string;
  finalReadbacks: Record<string, number>;
  idempotentReplay: boolean;
  executionCount: 1;
}

export interface SimulatedSafetyVerification {
  safe: boolean;
  failedInstruments: string[];
  readbacks: Record<string, number>;
}

function defaultState(): PersistedSimulatorState {
  return {
    schemaVersion: 1,
    parameters: { "demo_gate.dac1": 0 },
    operations: {},
  };
}

function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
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
  if (size === 0) return {};
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("JSON body must be an object.");
  return value as Record<string, unknown>;
}

/**
 * A loopback-only state and safety service owned by the Desktop adapter process.
 * It deliberately remains independent from the Agent, Jupyter, kernels, and InstrMCP.
 */
export class SimulatedStationProviderService {
  private readonly token = randomBytes(32).toString("hex");
  private server: Server | null = null;
  private baseUrl: string | null = null;
  private state: PersistedSimulatorState;
  private readonly testBarrierDirectory: string | null;

  constructor(
    readonly statePath: string,
    options: { /** @internal Release evidence may hold one simulated response. */ testBarrierDirectory?: string } = {},
  ) {
    this.testBarrierDirectory = options.testBarrierDirectory
      ? realpathSync(resolve(options.testBarrierDirectory))
      : configuredSafetyTestBarrierDirectory();
    this.state = existsSync(statePath)
      ? JSON.parse(readFileSync(statePath, "utf8")) as PersistedSimulatorState
      : defaultState();
    const value = this.state.parameters?.["demo_gate.dac1"];
    if (
      this.state.schemaVersion !== 1
      || typeof value !== "number"
      || !Number.isFinite(value)
      || value < -1
      || value > 1
      || !this.state.operations
      || typeof this.state.operations !== "object"
      || Array.isArray(this.state.operations)
    ) {
      throw new Error("Persisted simulated Station state is invalid.");
    }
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
        const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
        if (request.method === "GET" && path === "/v1/parameter/demo_gate/dac1") {
          response.end(JSON.stringify({ value: this.state.parameters["demo_gate.dac1"] }));
          return;
        }
        if (request.method === "POST" && path === "/v1/parameter/demo_gate/dac1") {
          const body = await readJsonBody(request);
          if (typeof body.value !== "number" || !Number.isFinite(body.value) || body.value < -1 || body.value > 1) {
            response.statusCode = 422;
            response.end(JSON.stringify({ error: "dac1 must be a finite number between -1 and 1." }));
            return;
          }
          this.state.parameters["demo_gate.dac1"] = body.value;
          this.persist();
          response.end(JSON.stringify({ value: body.value }));
          return;
        }
        if (request.method === "POST" && (path === "/v1/safety/abort" || path === "/v1/safety/finalize")) {
          const body = await readJsonBody(request);
          const kind = path.endsWith("abort") ? "abort" : "finalize";
          if (typeof body.operationId !== "string" || !body.operationId.trim()) {
            response.statusCode = 422;
            response.end(JSON.stringify({ error: "operationId is required." }));
            return;
          }
          if (kind === "finalize" && typeof body.preserveDeclaredState !== "boolean") {
            response.statusCode = 422;
            response.end(JSON.stringify({ error: "preserveDeclaredState must be boolean." }));
            return;
          }
          if (kind === "finalize" && body.preserveDeclaredState === true) {
            response.statusCode = 409;
            response.end(JSON.stringify({ error: "The simulated provider does not support preserveDeclaredState." }));
            return;
          }
          const result = this.executeSafety(kind, body.operationId);
          await this.waitAtTestBarrier(kind, body.operationId);
          response.end(JSON.stringify(result));
          return;
        }
        response.statusCode = 404;
        response.end(JSON.stringify({ error: "Not found" }));
      } catch (error) {
        response.statusCode = 400;
        response.end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
    });
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolvePromise());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Could not bind the simulated Station provider to loopback.");
    }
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

  async requestSafety(
    kind: "abort" | "finalize",
    operationId: string,
    preserveDeclaredState = false,
    timeoutMs = SIMULATED_PROVIDER_HTTP_TIMEOUT_MS,
  ): Promise<SimulatedSafetyResult> {
    const endpoint = await this.start();
    const response = await fetch(`${endpoint.url}/v1/safety/${kind}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${endpoint.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operationId, preserveDeclaredState }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json() as SimulatedSafetyResult | { error?: string };
    if (!response.ok) throw new Error("error" in body && body.error ? body.error : `Simulated safety provider failed with HTTP ${response.status}.`);
    return body as SimulatedSafetyResult;
  }

  async verifySafetyState(
    operationId?: string,
    timeoutMs = SIMULATED_PROVIDER_HTTP_TIMEOUT_MS,
  ): Promise<SimulatedSafetyVerification> {
    if (operationId !== undefined && !Object.values(this.state.operations).some((operation) => operation.operationId === operationId)) {
      throw new Error(`No simulated safety operation is recorded for operationId ${operationId}.`);
    }
    const endpoint = await this.start();
    const response = await fetch(`${endpoint.url}/v1/parameter/demo_gate/dac1`, {
      headers: { Authorization: `Bearer ${endpoint.token}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json() as { value?: unknown; error?: string };
    if (!response.ok || typeof body.value !== "number" || !Number.isFinite(body.value)) {
      throw new Error(body.error ?? `Simulated safety verification failed with HTTP ${response.status}.`);
    }
    return {
      safe: body.value === 0,
      failedInstruments: body.value === 0 ? [] : ["demo_gate"],
      readbacks: { "demo_gate.dac1": body.value },
    };
  }

  private executeSafety(kind: "abort" | "finalize", operationId: string): SimulatedSafetyResult {
    const key = `${kind}:${operationId}`;
    const existing = this.state.operations[key];
    if (existing) return { ...existing, idempotentReplay: true };
    this.state.parameters["demo_gate.dac1"] = 0;
    const operation: PersistedSimulatorOperation = {
      operationId,
      kind,
      completedAt: new Date().toISOString(),
      executionCount: 1,
      finalReadbacks: { "demo_gate.dac1": 0 },
    };
    this.state.operations[key] = operation;
    this.persist();
    return { ...operation, idempotentReplay: false };
  }

  private async waitAtTestBarrier(kind: "abort" | "finalize", operationId: string): Promise<void> {
    if (!this.testBarrierDirectory) return;
    const paths = simulatedSafetyTestBarrierPaths(this.testBarrierDirectory);
    writeJsonAtomic(paths.pending, { kind, operationId, reachedAt: new Date().toISOString() });
    const deadline = Date.now() + SIMULATED_PROVIDER_TEST_BARRIER_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (existsSync(paths.release)) {
        const info = lstatSync(paths.release);
        if (info.isSymbolicLink() || !info.isFile()) throw new Error("The simulated safety test barrier release is invalid.");
        return;
      }
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    throw new Error("The simulated safety test barrier was not released within 4000ms.");
  }

  private persist(): void {
    writeJsonAtomic(this.statePath, this.state);
  }
}

/** Registry-facing adapter for the bundled independent simulator safety path. */
export class DesktopSimulatedStationSafetyProvider implements DesktopStationSafetyProvider {
  readonly providerId = SIMULATED_STATION_PROVIDER_ID;
  readonly providerRevision = SIMULATED_STATION_PROVIDER_REVISION;

  constructor(
    private readonly service: SimulatedStationProviderService,
    private readonly requestTimeoutMs = SIMULATED_PROVIDER_HTTP_TIMEOUT_MS,
  ) {}

  async checkHealth(_snapshotId: string, _allowIdentityQueries: boolean) {
    const result = await this.service.verifySafetyState(undefined, this.requestTimeoutMs);
    return {
      healthy: true,
      readbacks: [{
        instrument: "demo_gate",
        parameter: "dac1",
        value: result.readbacks["demo_gate.dac1"],
        observedAt: new Date().toISOString(),
      }],
    };
  }

  async abort(operationId: string) {
    const result = await this.service.requestSafety("abort", operationId, false, this.requestTimeoutMs);
    return {
      operationId,
      steps: [{
        stepId: "simulator-abort",
        status: "completed" as const,
        detail: result.idempotentReplay ? "Previously completed result returned." : "Simulated gate returned to zero.",
      }],
    };
  }

  async finalize(operationId: string, preserveDeclaredState: boolean) {
    const result = await this.service.requestSafety("finalize", operationId, preserveDeclaredState, this.requestTimeoutMs);
    return {
      operationId,
      steps: [{
        stepId: "simulator-finalize",
        status: "completed" as const,
        detail: result.idempotentReplay ? "Previously completed result returned." : "Simulated gate returned to zero.",
      }],
    };
  }

  async readFinal(operationId: string) {
    const result = await this.service.verifySafetyState(operationId, this.requestTimeoutMs);
    return {
      operationId,
      safe: true as const,
      ruleId: "simulated-safe-v1",
      readbacks: [{
        instrument: "demo_gate",
        parameter: "dac1",
        value: result.readbacks["demo_gate.dac1"],
        observedAt: new Date().toISOString(),
      }],
    };
  }
}
