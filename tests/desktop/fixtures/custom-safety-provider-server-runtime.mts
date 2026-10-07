import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConnection, createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import type {
  CreateDesktopAgentBridgeOptions,
  DesktopAgentBridge,
  DesktopAgentBridgeEvent,
} from "../../../src/desktop/adapter.js";
import { DesktopConfigService } from "../../../src/desktop/config-service.js";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
  type DesktopHarnessState,
  type DesktopResponse,
  type DesktopStationControlDescriptorV1,
} from "../../../src/desktop/contract.js";
import { DesktopProjectStore } from "../../../src/desktop/project-store.js";
import { applyPrivateMode } from "../../../src/desktop/platform-filesystem.js";
import { DesktopRuntimeEnvironmentService } from "../../../src/desktop/runtime-environment-service.js";
import { captureFrozenStationExecutionPayload } from "../../../src/desktop/local-runtime-driver.js";
import { DesktopStationSafetyProviderAuthorizationService } from "../../../src/desktop/station-safety-provider-authorization-service.js";
import type { DesktopStationSafetyProviderAuthority } from "../../../src/desktop/station-safety-provider-registry.js";
import { DesktopStationRegistry, type DesktopStationSnapshot } from "../../../src/desktop/station-registry.js";
import { simulatedStationControlDescriptor } from "../../../src/desktop/simulated-station-provider.js";
import {
  desktopSupervisorEndpoint,
  startDesktopSupervisorServer,
  type DesktopSupervisorServer,
} from "../../../src/desktop/supervisor-server.js";
import { suiteEnvironment, suitePython } from "../suite-python.js";

const SELECTED_ENVIRONMENT = suiteEnvironment();
const ENVIRONMENT = SELECTED_ENVIRONMENT.path;
const PYTHON = suitePython();
const sha = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

interface ProviderLoadAudit {
  providerId: string;
  providerRevision: string;
  instanceId: string;
  loadedAt: string;
}

interface ProviderMethodAudit {
  providerId: string;
  providerRevision: string;
  instanceId: string;
  method: string;
  operationId: string | null;
  attemptId?: string;
  challenge?: string;
  healthy?: boolean;
  ruleId?: string;
  readbacks?: ProviderHealthControl["readbacks"];
  occurredAt: string;
}

interface ProviderHealthControl {
  attemptId: string;
  instanceId: string;
  challenge: string;
  ruleId: "reviewed-custom-health-magnitude-v1";
  healthy: boolean;
  readbacks: Array<{
    instrument: string;
    parameter: string;
    value: unknown;
    observedAt: string;
  }>;
}

interface ProviderHealthPending {
  attemptId: string;
  instanceId: string;
  challenge: string;
  ruleId: ProviderHealthControl["ruleId"];
  healthy: boolean;
  readbacks: ProviderHealthControl["readbacks"];
  pendingAt: string;
}

interface PromiseSettlementLatch {
  settled: boolean;
  outcome: "pending" | "fulfilled" | "rejected";
}

function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as T);
}

async function waitForJsonFile<T>(
  path: string,
  predicate: (value: T) => boolean,
  label: string,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) {
      try {
        const value = JSON.parse(readFileSync(path, "utf8")) as T;
        if (predicate(value)) return value;
      } catch {
        // The provider may be replacing the barrier marker; retry until the complete JSON is visible.
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`${label} did not become observable within ${timeoutMs}ms.`);
}

function installSettlementLatch<T>(promise: Promise<T>): PromiseSettlementLatch {
  const latch: PromiseSettlementLatch = { settled: false, outcome: "pending" };
  void promise.then(
    () => {
      latch.settled = true;
      latch.outcome = "fulfilled";
    },
    () => {
      latch.settled = true;
      latch.outcome = "rejected";
    },
  );
  return latch;
}

async function bounded<T>(promise: Promise<T>, label: string, timeoutMs = 60_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs}ms.`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

class ProductCompositionBridge implements DesktopAgentBridge {
  readonly sessionRef = join(tmpdir(), "qdevbot-product-composition-session.jsonl");
  private readonly listeners = new Set<(event: DesktopAgentBridgeEvent) => void>();
  private readonly harness: DesktopHarnessState;

  constructor(options: CreateDesktopAgentBridgeOptions) {
    this.harness = {
      goal: null,
      queue: [],
      loop: { active: false, iteration: 0 },
      todos: [],
      subagents: [],
      backgroundTasks: [],
      execution: { agentTurnRunning: false, modeRunning: false },
      model: { provider: "openai", modelId: options.model ?? "gpt-5.6-terra", thinkingLevel: options.thinkingLevel ?? "xhigh" },
      context: null,
      memory: { categories: [] },
      mcp: { connected: Boolean(options.instrMcpConfig), toolNames: [] },
      plan: null,
      workspace: { path: options.cwd },
      approval: { pending: false },
    };
  }

  async prompt(): Promise<void> {}
  async abort(): Promise<void> {}
  async dispose(): Promise<void> {}
  async continueAfterResume(): Promise<void> {}
  async reconcileForStop() {
    return {
      sessionAbortRequested: true as const,
      sessionAbortError: null,
      agentTurnRemaining: false,
      modeAbortRequested: false,
      modeRemaining: false,
      background: { requestedIds: [], remainingIds: [] },
      subagents: { requestedIds: [], remainingIds: [] },
    };
  }
  subscribe(listener: (event: DesktopAgentBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  getHarnessState(): DesktopHarnessState { return structuredClone(this.harness); }
  getInstrMcpConfiguration() {
    return { available: true, connected: this.harness.mcp.connected, tools: [], instruments: [], paramFilter: { enabled: true, drivers: {} } };
  }
  setInstrMcpToolEnabled() { return this.getInstrMcpConfiguration(); }
  setInstrMcpParamFilter() { return this.getInstrMcpConfiguration(); }
}

const WINDOWS_PIPE_AUTH_SCHEMA = "qdevbot.named-pipe-auth/1";
const WINDOWS_PIPE_KEY_SCHEMA = "qdevbot.named-pipe-key/1";

async function authenticateWindowsPipe(socket: Socket, pipeKeyPath: string): Promise<void> {
  const keyLines = readFileSync(pipeKeyPath, "utf8").trimEnd().split("\n");
  const serverPid = Number(keyLines[1]);
  const keyHex = keyLines[2] ?? "";
  if (
    keyLines.length !== 3
    || keyLines[0] !== WINDOWS_PIPE_KEY_SCHEMA
    || !Number.isInteger(serverPid)
    || serverPid <= 0
    || !/^[a-f0-9]{64}$/.test(keyHex)
  ) throw new Error("Windows supervisor pipe key evidence is invalid.");

  const nonce = randomBytes(32).toString("hex");
  const mac = createHmac("sha256", Buffer.from(keyHex, "hex"))
    .update(`${WINDOWS_PIPE_AUTH_SCHEMA}\n${serverPid}\n${nonce}`)
    .digest("hex");
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let buffered = Buffer.alloc(0);
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const fail = (error: Error): void => {
      cleanup();
      rejectPromise(error);
    };
    const onError = (error: Error): void => fail(error);
    const onClose = (): void => fail(new Error("Windows supervisor pipe closed before authentication acknowledgement."));
    const onData = (chunk: Buffer): void => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length > 4096) {
        fail(new Error("Windows supervisor pipe authentication acknowledgement is oversized."));
        return;
      }
      const newline = buffered.indexOf(0x0a);
      if (newline < 0) return;
      let acknowledgement: { schemaVersion?: unknown; acceptedNonce?: unknown };
      try {
        acknowledgement = JSON.parse(buffered.subarray(0, newline).toString("utf8")) as typeof acknowledgement;
      } catch {
        fail(new Error("Windows supervisor pipe returned malformed authentication acknowledgement."));
        return;
      }
      if (acknowledgement.schemaVersion !== WINDOWS_PIPE_AUTH_SCHEMA || acknowledgement.acceptedNonce !== nonce) {
        fail(new Error("Windows supervisor pipe authentication acknowledgement did not match the request."));
        return;
      }
      socket.pause();
      const remainder = buffered.subarray(newline + 1);
      if (remainder.length > 0) socket.unshift(remainder);
      cleanup();
      resolvePromise();
    };
    const timer = setTimeout(() => fail(new Error("Windows supervisor pipe authentication timed out.")), 5_000);
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.write(`${JSON.stringify({ schemaVersion: WINDOWS_PIPE_AUTH_SCHEMA, serverPid, nonce, mac })}\n`);
  });
}

function connectTransport(path: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(path);
    const onConnect = (): void => {
      socket.off("error", onError);
      resolve(socket);
    };
    const onError = (error: Error): void => {
      socket.off("connect", onConnect);
      reject(error);
    };
    socket.once("connect", onConnect);
    socket.once("error", onError);
  });
}

async function connect(path: string, pipeKeyPath?: string): Promise<Socket> {
  const socket = await connectTransport(path);
  try {
    if (process.platform === "win32") {
      if (!pipeKeyPath) throw new Error("Windows supervisor client requires the private pipe key.");
      await authenticateWindowsPipe(socket, pipeKeyPath);
    }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

interface PendingResponse {
  resolve(response: DesktopResponse): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

const DESKTOP_EVENT_KEYS = [
  "schemaVersion",
  "eventId",
  "requestId",
  "sessionId",
  "projectId",
  "experimentId",
  "eventType",
  "occurredAt",
  "payload",
] as const;
const DESKTOP_SUCCESS_RESPONSE_KEYS = ["schemaVersion", "requestId", "sessionId", "ok", "payload"] as const;
const DESKTOP_FAILURE_RESPONSE_KEYS = ["schemaVersion", "requestId", "sessionId", "ok", "error"] as const;
const DESKTOP_ERROR_KEYS = ["code", "message", "recoverable"] as const;
const DESKTOP_ERROR_WITH_DETAILS_KEYS = [...DESKTOP_ERROR_KEYS, "details"] as const;
const KNOWN_DESKTOP_EVENT_TYPES = new Set([
  "agent.message.delta",
  "agent.thinking.delta",
  "agent.tool.started",
  "agent.tool.updated",
  "agent.tool.completed",
  "agent.turn.started",
  "agent.turn.completed",
  "agent.error",
  "agent.view.clear",
  "experiment.exit.requested",
  "desktop.settings.requested",
  "harness.state",
  "approval.pending",
  "approval.resolved",
  "project.updated",
  "tutorial.updated",
  "project.server.ready",
  "experiment.control.frontend.required",
  "experiment.control.frontend.attested",
  "experiment.control.frontend.safety-only",
  "experiment.control.ready",
  "experiment.control.safety-only.ready",
  "experiment.analysis.ready",
  "station.health",
  "runtime.failed",
  "runtime.recovered",
  "runtime.setup.progress",
  "safety.locked",
  "safety.resolved",
  "experiment.stopped",
  "audit.appended",
  "measurement.progress",
  "measurement.series",
  "measurement.map",
  "data.output.created",
  "notebook.evidence",
  "instrument.readings",
  "notification",
]);
const NOTIFICATION_PAYLOAD_KEYS = ["severity", "title", "body"] as const;
const NOTIFICATION_SEVERITIES = new Set(["info", "success", "warning", "error"]);
const EVENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function hasExactKeys(value: object, expectedKeys: readonly string[]): boolean {
  const keys = Object.keys(value).sort();
  const expected = [...expectedKeys].sort();
  return keys.length === expected.length && keys.every((key, index) => key === expected[index]);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isBoundedEventId(value: unknown): value is string {
  return typeof value === "string" && EVENT_ID_PATTERN.test(value);
}

function isNullableBoundedEventId(value: unknown): value is string | null {
  return value === null || isBoundedEventId(value);
}

function isExactIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}

function isExactNotificationPayload(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value) || !hasExactKeys(value, NOTIFICATION_PAYLOAD_KEYS)) return false;
  const notification = value as { severity?: unknown; title?: unknown; body?: unknown };
  return (
    typeof notification.severity === "string"
    && NOTIFICATION_SEVERITIES.has(notification.severity)
    && typeof notification.title === "string"
    && notification.title.length > 0
    && notification.title.length <= 200
    && typeof notification.body === "string"
    && notification.body.length > 0
    && notification.body.length <= 2_000
  );
}

function isExactDesktopEvent(value: unknown): value is DesktopEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Partial<DesktopEvent>;
  return (
    hasExactKeys(value, DESKTOP_EVENT_KEYS)
    && event.schemaVersion === DESKTOP_SCHEMA_VERSION
    && isBoundedEventId(event.eventId)
    && isNullableBoundedEventId(event.requestId)
    && isNullableBoundedEventId(event.sessionId)
    && isNullableBoundedEventId(event.projectId)
    && isNullableBoundedEventId(event.experimentId)
    && typeof event.eventType === "string"
    && KNOWN_DESKTOP_EVENT_TYPES.has(event.eventType)
    && isExactIsoTimestamp(event.occurredAt)
    && Boolean(event.payload)
    && typeof event.payload === "object"
    && !Array.isArray(event.payload)
    && (event.eventType !== "notification" || isExactNotificationPayload(event.payload))
  );
}

function isExactDesktopResponse(value: unknown): value is DesktopResponse {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const response = value as Partial<DesktopResponse>;
  if (
    response.schemaVersion !== DESKTOP_SCHEMA_VERSION
    || typeof response.requestId !== "string"
    || !isNullableString(response.sessionId)
    || typeof response.ok !== "boolean"
  ) return false;
  if (response.ok) return hasExactKeys(value, DESKTOP_SUCCESS_RESPONSE_KEYS);
  if (!hasExactKeys(value, DESKTOP_FAILURE_RESPONSE_KEYS)) return false;
  const error = response.error;
  return Boolean(
    error
    && typeof error === "object"
    && !Array.isArray(error)
    && (hasExactKeys(error, DESKTOP_ERROR_KEYS) || hasExactKeys(error, DESKTOP_ERROR_WITH_DETAILS_KEYS))
    && typeof error.code === "string"
    && typeof error.message === "string"
    && typeof error.recoverable === "boolean"
  );
}

class SocketResponseMultiplexer {
  private readonly lines;
  private readonly pending = new Map<string, PendingResponse>();
  private failure: Error | null = null;
  private closed = false;

  constructor(private readonly socket: Socket) {
    this.lines = createInterface({ input: socket, crlfDelay: Infinity, terminal: false });
    this.lines.on("line", this.handleLine);
    this.socket.once("error", this.handleSocketError);
    this.socket.once("close", this.handleSocketClose);
  }

  exchange(requestId: string, method: string, payload: unknown, timeoutMs = 90_000): Promise<DesktopResponse> {
    if (this.failure) return Promise.reject(this.failure);
    if (this.closed || this.socket.destroyed) return Promise.reject(new Error(`${method} cannot use a closed response multiplexer.`));
    if (this.pending.has(requestId)) {
      const error = new Error(`Duplicate pending response requestId: ${requestId}`);
      this.fail(error);
      return Promise.reject(error);
    }

    return new Promise<DesktopResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(requestId)) return;
        reject(new Error(`${method} response timed out.`));
      }, timeoutMs);
      this.pending.set(requestId, { resolve, reject, timer });
      try {
        this.socket.write(`${JSON.stringify({ schemaVersion: DESKTOP_SCHEMA_VERSION, requestId, sessionId: null, method, payload })}\n`);
      } catch (error) {
        const pending = this.pending.get(requestId);
        if (!pending) return;
        this.pending.delete(requestId);
        clearTimeout(pending.timer);
        pending.reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(reason = new Error("Response multiplexer closed during socket teardown.")): void {
    if (this.closed) return;
    this.closed = true;
    this.failure ??= reason;
    this.rejectAll(this.failure);
    this.lines.off("line", this.handleLine);
    this.lines.close();
    this.socket.off("error", this.handleSocketError);
    this.socket.off("close", this.handleSocketClose);
  }

  private readonly handleLine = (line: string): void => {
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      this.fail(new Error("Supervisor emitted malformed JSON on the response socket."));
      return;
    }
    if (value && typeof value === "object" && ("eventId" in value || "eventType" in value)) {
      if (!isExactDesktopEvent(value)) {
        this.fail(new Error("Supervisor emitted a malformed DesktopEvent envelope."));
      }
      return;
    }
    if (!isExactDesktopResponse(value)) {
      this.fail(new Error("Supervisor emitted a malformed discriminated DesktopResponse envelope."));
      return;
    }
    const response = value;
    const pending = this.pending.get(response.requestId);
    if (!pending) {
      this.fail(new Error(`Supervisor emitted a duplicate or unknown response requestId: ${response.requestId}`));
      return;
    }
    this.pending.delete(response.requestId);
    clearTimeout(pending.timer);
    pending.resolve(response as DesktopResponse);
  };

  private readonly handleSocketError = (error: Error): void => {
    this.fail(error);
  };

  private readonly handleSocketClose = (): void => {
    this.close(new Error("Supervisor response socket closed with requests pending."));
  };

  private fail(error: Error): void {
    this.failure ??= error;
    this.rejectAll(this.failure);
    if (!this.socket.destroyed) this.socket.destroy();
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

const responseMultiplexers = new WeakMap<Socket, SocketResponseMultiplexer>();

function responseMultiplexer(socket: Socket): SocketResponseMultiplexer {
  const current = responseMultiplexers.get(socket);
  if (current) return current;
  const created = new SocketResponseMultiplexer(socket);
  responseMultiplexers.set(socket, created);
  return created;
}

function exchange(socket: Socket, requestId: string, method: string, payload: unknown): Promise<DesktopResponse> {
  return responseMultiplexer(socket).exchange(requestId, method, payload);
}

function teardownSocket(socket: Socket): void {
  responseMultiplexers.get(socket)?.close();
  responseMultiplexers.delete(socket);
  socket.destroy();
}

async function proveConcurrentResponseMultiplexing(): Promise<void> {
  const proofRoot = realpathSync(mkdtempSync(join(tmpdir(), "qrm-")));
  const socketPath = desktopSupervisorEndpoint(proofRoot);
  let acceptedSocket: Socket | null = null;
  let releaseFirstResponse: (() => void) | null = null;
  const observedRequests: Array<{ requestId: string; method: string }> = [];
  const server = createServer((peer) => {
    acceptedSocket = peer;
    const lines = createInterface({ input: peer, crlfDelay: Infinity, terminal: false });
    lines.on("line", (line) => {
      const request = JSON.parse(line) as { requestId: string; method: string };
      observedRequests.push({ requestId: request.requestId, method: request.method });
      const respond = (payload: unknown): void => {
        peer.write(`${JSON.stringify({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: request.requestId,
          sessionId: null,
          ok: true,
          payload,
        })}\n`);
      };
      if (request.requestId === "multiplexer-proof-first") {
        releaseFirstResponse = () => respond({ ordinal: 1 });
      } else if (request.requestId === "multiplexer-proof-state") {
        const event: DesktopEvent<"notification"> = {
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          eventId: "multiplexer-proof-event",
          requestId: "multiplexer-proof-first",
          sessionId: null,
          projectId: null,
          experimentId: null,
          eventType: "notification",
          occurredAt: "2026-07-30T00:00:00.000Z",
          payload: { severity: "info", title: "proof", body: "interleaved before the first response" },
        };
        peer.write(`${JSON.stringify(event)}\n`);
        respond({ ordinal: 2 });
      } else if (request.requestId === "multiplexer-proof-status") {
        respond({ ordinal: 3 });
      } else if (request.requestId === "multiplexer-proof-failure") {
        peer.write(`${JSON.stringify({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: request.requestId,
          sessionId: null,
          ok: false,
          error: {
            code: "PROOF_REJECTED",
            message: "independent proof rejection",
            recoverable: true,
            details: { ordinal: 4 },
          },
        })}\n`);
      } else {
        peer.destroy(new Error(`Unexpected multiplexer proof request: ${request.requestId}`));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  const client = await connectTransport(socketPath);
  try {
    const first = exchange(client, "multiplexer-proof-first", "proof.pending", {});
    const firstLatch = installSettlementLatch(first);
    const state = exchange(client, "multiplexer-proof-state", "proof.state", {});
    const status = exchange(client, "multiplexer-proof-status", "proof.status", {});
    const failure = exchange(client, "multiplexer-proof-failure", "proof.failure", {});
    const [stateResponse, statusResponse, failureResponse] = await Promise.all([state, status, failure]);
    assert.deepEqual(stateResponse, {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "multiplexer-proof-state",
      sessionId: null,
      ok: true,
      payload: { ordinal: 2 },
    });
    assert.deepEqual(statusResponse, {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "multiplexer-proof-status",
      sessionId: null,
      ok: true,
      payload: { ordinal: 3 },
    });
    assert.deepEqual(failureResponse, {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "multiplexer-proof-failure",
      sessionId: null,
      ok: false,
      error: {
        code: "PROOF_REJECTED",
        message: "independent proof rejection",
        recoverable: true,
        details: { ordinal: 4 },
      },
    });
    assert.deepEqual(firstLatch, { settled: false, outcome: "pending" });
    assert.deepEqual(observedRequests, [
      { requestId: "multiplexer-proof-first", method: "proof.pending" },
      { requestId: "multiplexer-proof-state", method: "proof.state" },
      { requestId: "multiplexer-proof-status", method: "proof.status" },
      { requestId: "multiplexer-proof-failure", method: "proof.failure" },
    ]);
    assert.ok(releaseFirstResponse, "the independent proof server must hold the first response behind its explicit barrier");
    releaseFirstResponse();
    assert.deepEqual(await first, {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "multiplexer-proof-first",
      sessionId: null,
      ok: true,
      payload: { ordinal: 1 },
    });
    assert.deepEqual(firstLatch, { settled: true, outcome: "fulfilled" });
  } finally {
    teardownSocket(client);
    acceptedSocket?.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(proofRoot, { recursive: true, force: true });
  }
}

async function proveFailClosedResponseMultiplexing(
  caseName: string,
  frames: (requestIds: readonly [string, string]) => readonly unknown[],
  expectedOutcomes: readonly ["fulfilled" | "rejected", "fulfilled" | "rejected"] = ["rejected", "rejected"],
): Promise<void> {
  const proofRoot = realpathSync(mkdtempSync(join(tmpdir(), "qrm-")));
  const socketPath = desktopSupervisorEndpoint(proofRoot);
  let acceptedSocket: Socket | null = null;
  const server = createServer((peer) => {
    acceptedSocket = peer;
    const requestIds: string[] = [];
    const lines = createInterface({ input: peer, crlfDelay: Infinity, terminal: false });
    lines.on("line", (line) => {
      const request = JSON.parse(line) as { requestId: string };
      requestIds.push(request.requestId);
      if (requestIds.length !== 2) return;
      for (const frame of frames(requestIds as unknown as readonly [string, string])) {
        peer.write(`${JSON.stringify(frame)}\n`);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, resolve);
  });
  const client = await connectTransport(socketPath);
  const socketClosed = new Promise<void>((resolve) => client.once("close", () => resolve()));
  try {
    const firstRequestId = `multiplexer-${caseName}-first`;
    const secondRequestId = `multiplexer-${caseName}-second`;
    const outcomes = await Promise.allSettled([
      exchange(client, firstRequestId, "proof.first", {}),
      exchange(client, secondRequestId, "proof.second", {}),
    ]);
    assert.deepEqual(outcomes.map((outcome) => outcome.status), expectedOutcomes, `${caseName} must settle every pending exchange exactly`);
    for (const [index, expected] of expectedOutcomes.entries()) {
      if (expected === "rejected") {
        assert.match(String((outcomes[index] as PromiseRejectedResult).reason), /duplicate|unknown|malformed/i);
      }
    }
    await socketClosed;
    assert.equal(client.destroyed, true, `${caseName} must destroy the failed response socket`);
  } finally {
    teardownSocket(client);
    acceptedSocket?.destroy();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    rmSync(proofRoot, { recursive: true, force: true });
  }
}

async function proveFailClosedResponseMatrix(): Promise<void> {
  const exactSuccess = (requestId: string) => ({
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId,
    sessionId: null,
    ok: true,
    payload: { accepted: true },
  });
  const exactNotificationEvent = (): DesktopEvent<"notification"> => ({
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    eventId: "multiplexer-negative-event",
    requestId: null,
    sessionId: null,
    projectId: null,
    experimentId: null,
    eventType: "notification",
    occurredAt: "2026-07-30T00:00:00.000Z",
    payload: { severity: "warning", title: "negative proof", body: "must be rejected when malformed" },
  });
  await proveFailClosedResponseMultiplexing("unknown", () => [exactSuccess("multiplexer-unknown-never-requested")]);
  await proveFailClosedResponseMultiplexing("duplicate", ([firstRequestId]) => [
    exactSuccess(firstRequestId),
    exactSuccess(firstRequestId),
  ], ["fulfilled", "rejected"]);
  const malformedCases: Array<{ name: string; frame(requestId: string): unknown }> = [
    {
      name: "success-extra-key",
      frame: (requestId) => ({ ...exactSuccess(requestId), unexpected: true }),
    },
    {
      name: "success-with-error",
      frame: (requestId) => ({ ...exactSuccess(requestId), error: { code: "NOPE", message: "nope", recoverable: false } }),
    },
    {
      name: "failure-with-payload",
      frame: (requestId) => ({
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        requestId,
        sessionId: null,
        ok: false,
        payload: {},
        error: { code: "NOPE", message: "nope", recoverable: false },
      }),
    },
    {
      name: "failure-malformed-error",
      frame: (requestId) => ({
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        requestId,
        sessionId: null,
        ok: false,
        error: { code: "NOPE", message: "nope" },
      }),
    },
    {
      name: "failure-extra-error-key",
      frame: (requestId) => ({
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        requestId,
        sessionId: null,
        ok: false,
        error: { code: "NOPE", message: "nope", recoverable: false, unexpected: true },
      }),
    },
  ];
  for (const malformed of malformedCases) {
    await proveFailClosedResponseMultiplexing(malformed.name, ([firstRequestId]) => [malformed.frame(firstRequestId)]);
  }
  const malformedEventCases: Array<{ name: string; frame(): unknown }> = [
    {
      name: "event-unknown-type",
      frame: () => ({ ...exactNotificationEvent(), eventType: "notification.future" }),
    },
    {
      name: "event-bad-timestamp",
      frame: () => ({ ...exactNotificationEvent(), occurredAt: "2026-07-30 00:00:00" }),
    },
    {
      name: "event-wrong-notification-payload",
      frame: () => ({ ...exactNotificationEvent(), payload: { severity: "notice", title: "negative proof", body: "bad severity" } }),
    },
    {
      name: "event-extra-notification-payload",
      frame: () => ({ ...exactNotificationEvent(), payload: { ...exactNotificationEvent().payload, unexpected: true } }),
    },
    {
      name: "event-empty-id",
      frame: () => ({ ...exactNotificationEvent(), eventId: "" }),
    },
    {
      name: "event-invalid-request-id",
      frame: () => ({ ...exactNotificationEvent(), requestId: "contains whitespace" }),
    },
    {
      name: "event-oversized-session-id",
      frame: () => ({ ...exactNotificationEvent(), sessionId: "s".repeat(129) }),
    },
  ];
  for (const malformed of malformedEventCases) {
    await proveFailClosedResponseMultiplexing(malformed.name, () => [malformed.frame()]);
  }
}

function installReviewedProviderPackage(
  configDirectory: string,
  providerId: string,
): {
  providerRevision: string;
  implementationSha256: string;
  loadAuditPath: string;
  operationAuditPath: string;
  healthControlPath: string;
  healthPendingPath: string;
  healthReleasePath: string;
} {
  const loadAuditPath = join(configDirectory, "station-safety", "provider-loads.jsonl");
  const operationAuditPath = join(configDirectory, "station-safety", "provider-operations.jsonl");
  const healthControlPath = join(configDirectory, "station-safety", "provider-health-control.json");
  const healthPendingPath = join(configDirectory, "station-safety", "provider-health-pending.json");
  const healthReleasePath = join(configDirectory, "station-safety", "provider-health-release.json");
  const source = [
    "import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { randomUUID } from 'node:crypto';",
    "export default function createReviewedProvider(manifest) {",
    "  const instanceId = randomUUID();",
    `  appendFileSync(${JSON.stringify(loadAuditPath)}, JSON.stringify({ providerId: manifest.providerId, providerRevision: manifest.providerRevision, instanceId, loadedAt: new Date().toISOString() }) + '\\n');`,
    `  const audit = (method, operationId = null, evidence) => appendFileSync(${JSON.stringify(operationAuditPath)}, JSON.stringify({ providerId: manifest.providerId, providerRevision: manifest.providerRevision, instanceId, method, operationId, ...(evidence ?? {}), occurredAt: new Date().toISOString() }) + '\\n');`,
    "  const delay = () => new Promise((resolve) => setTimeout(resolve, 10));",
    "  return {",
    "    providerId: manifest.providerId,",
    "    providerRevision: manifest.providerRevision,",
    "    async checkHealth() {",
    `      if (!existsSync(${JSON.stringify(healthControlPath)})) { audit('check-health'); return { healthy: true, readbacks: [{ instrument: 'demo_gate', parameter: 'dac1', value: 0 }] }; }`,
    `      const control = JSON.parse(readFileSync(${JSON.stringify(healthControlPath)}, 'utf8'));`,
    "      if (control.instanceId !== instanceId) throw new Error('Health barrier targeted the wrong provider instance.');",
    "      if (!/^[0-9a-f-]{36}$/i.test(control.attemptId) || !/^[0-9a-f]{64}$/i.test(control.challenge)) throw new Error('Health barrier evidence is invalid.');",
    "      if (control.ruleId !== 'reviewed-custom-health-magnitude-v1') throw new Error('Health barrier rule is invalid.');",
    "      const magnitude = Math.abs(Number(control.readbacks?.[0]?.value));",
    "      if (!Number.isFinite(magnitude) || (magnitude <= 0.001) !== control.healthy) throw new Error('Health barrier value contradicts its reviewed rule.');",
    "      const verificationEvidence = { attemptId: control.attemptId, challenge: control.challenge, ruleId: control.ruleId, providerId: manifest.providerId, providerRevision: manifest.providerRevision, providerInstanceId: instanceId, healthy: control.healthy, readbacks: control.readbacks };",
    "      audit('check-health', null, { attemptId: control.attemptId, challenge: control.challenge, ruleId: control.ruleId, healthy: control.healthy, readbacks: control.readbacks });",
    `      writeFileSync(${JSON.stringify(healthPendingPath)}, JSON.stringify({ attemptId: control.attemptId, instanceId, challenge: control.challenge, ruleId: control.ruleId, healthy: control.healthy, readbacks: control.readbacks, pendingAt: new Date().toISOString() }));`,
    "      while (true) {",
    `        if (existsSync(${JSON.stringify(healthReleasePath)})) {`,
    `          const release = JSON.parse(readFileSync(${JSON.stringify(healthReleasePath)}, 'utf8'));`,
    "          if (release.attemptId === control.attemptId && release.instanceId === instanceId && release.challenge === control.challenge) break;",
    "        }",
    "        await delay();",
    "      }",
    "      return { healthy: control.healthy, readbacks: control.readbacks, verificationEvidence };",
    "    },",
    "    async abort(operationId) { audit('abort', operationId); return { operationId, steps: [{ stepId: 'abort-gate', status: 'completed', detail: 'reviewed abort dispatched' }] }; },",
    "    async finalize(operationId) { audit('finalize', operationId); return { operationId, steps: [{ stepId: 'zero-gate', status: 'completed', detail: 'reviewed zero finalization dispatched' }] }; },",
    "    async readFinal(operationId) { audit('read-final', operationId); const observedAt = new Date().toISOString(); return { operationId, safe: true, ruleId: 'reviewed-custom-provider-v1', readbacks: [{ instrument: 'demo_gate', parameter: 'dac1', value: 0, observedAt }, { instrument: 'demo_gate', parameter: 'dac2', value: 0, observedAt }] }; }",
    "  };",
    "}",
    "",
  ].join("\n");
  const providerRevision = sha(source);
  const packagePath = join(configDirectory, "station-safety", "providers", providerId, providerRevision);
  mkdirSync(packagePath, { recursive: true, mode: 0o700 });
  for (const path of [
    configDirectory,
    join(configDirectory, "station-safety"),
    join(configDirectory, "station-safety", "providers"),
    join(configDirectory, "station-safety", "providers", providerId),
    packagePath,
  ]) applyPrivateMode(path, 0o700);
  const entrypointPath = join(packagePath, "provider.mjs");
  const manifestPath = join(packagePath, "manifest.json");
  writeFileSync(entrypointPath, source, { mode: 0o600 });
  writeFileSync(manifestPath, `${JSON.stringify({
    schemaVersion: "qdevbot.station-safety-provider-package/1",
    providerId,
    providerRevision,
    implementationSha256: providerRevision,
    provenance: "station-owned-reviewed-package",
    entrypoint: "provider.mjs",
    reviewed: true,
  }, null, 2)}\n`, { mode: 0o600 });
  applyPrivateMode(entrypointPath, 0o600);
  applyPrivateMode(manifestPath, 0o600);
  return {
    providerRevision,
    implementationSha256: providerRevision,
    loadAuditPath,
    operationAuditPath,
    healthControlPath,
    healthPendingPath,
    healthReleasePath,
  };
}

async function run(): Promise<void> {
  await proveConcurrentResponseMultiplexing();
  await proveFailClosedResponseMatrix();
  const root = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-custom-provider-server-")));
  const projectPath = join(root, "project");
  const configDirectory = join(root, "trusted-config");
  const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-"));
  applyPrivateMode(runtimeDirectory, 0o700);
  const providerId = "lab.reviewed-server-provider";
  let supervisor: DesktopSupervisorServer | null = null;
  let socket: Socket | null = null;
  try {
    const providerPackage = installReviewedProviderPackage(configDirectory, providerId);
    const configService = new DesktopConfigService(configDirectory);
    const runtimeEnvironmentService = new DesktopRuntimeEnvironmentService({ configDirectory });
    const selected = runtimeEnvironmentService.select(SELECTED_ENVIRONMENT.kind, ENVIRONMENT);
    assert.equal(selected.status, "ready");
    assert.equal(selected.pythonPath, PYTHON);

    const store = DesktopProjectStore.create(projectPath, "Reviewed provider server composition");
    const stationRegistry = new DesktopStationRegistry(join(configDirectory, "station-library"));
    const station = stationRegistry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const snapshot = stationRegistry.snapshot(projectPath, station.stationId, {
      interpreter: PYTHON,
      dependencies: ["instrmcp", "qcodes", "measureit", "jupyterlab"],
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    });
    const descriptor = JSON.parse(readFileSync(snapshot.controlDescriptorPath, "utf8")) as DesktopStationControlDescriptorV1;
    descriptor.safetyProvider = {
      providerId,
      providerRevision: providerPackage.providerRevision,
      abortSummary: "Abort the reviewed custom gate provider",
      finalizationSummary: "Drive the reviewed custom gate provider to zero",
      finalReadbacks: [
        { instrument: "demo_gate", parameter: "dac1" },
        { instrument: "demo_gate", parameter: "dac2" },
      ],
      preserveStateSupported: false,
    };
    const descriptorText = `${JSON.stringify(descriptor, null, 2)}\n`;
    writeFileSync(snapshot.controlDescriptorPath, descriptorText, { mode: 0o600 });
    snapshot.controlDescriptorHash = sha(descriptorText);
    snapshot.safetyProvider = { providerId, providerRevision: providerPackage.providerRevision };
    snapshot.stationRevisionId = "reviewed-server-station-revision-v1";
    snapshot.runtimeFingerprintHash = sha("reviewed-server-runtime-fingerprint");
    writeFileSync(snapshot.manifestPath, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    const persistedSnapshot = JSON.parse(readFileSync(snapshot.manifestPath, "utf8")) as DesktopStationSnapshot;
    assert.equal(persistedSnapshot.snapshotId, snapshot.snapshotId);
    assert.equal(persistedSnapshot.manifestPath, snapshot.manifestPath);
    assert.equal(sha(readFileSync(persistedSnapshot.profilePath)), persistedSnapshot.profileHash);
    assert.equal(sha(readFileSync(persistedSnapshot.controlDescriptorPath)), persistedSnapshot.controlDescriptorHash);
    assert.deepEqual(captureFrozenStationExecutionPayload(persistedSnapshot).drivers.map((driver) => driver.sourceSha256),
      persistedSnapshot.driverSources.map((driver) => driver.sha256));

    const authority: DesktopStationSafetyProviderAuthority = {
      schemaVersion: "qdevbot.station-safety-authority/1",
      stationId: snapshot.stationId,
      stationRevisionId: snapshot.stationRevisionId,
      snapshotId: snapshot.snapshotId,
      manifestSha256: sha(readFileSync(snapshot.manifestPath)),
      stationYamlSha256: snapshot.profileHash,
      controlDescriptorSha256: snapshot.controlDescriptorHash,
      runtimeFingerprintHash: snapshot.runtimeFingerprintHash,
      endpointIdentitySha256: sha(JSON.stringify(snapshot.endpoint)),
      credentialRef: null,
      providerId,
      providerRevision: providerPackage.providerRevision,
      providerImplementationSha256: providerPackage.implementationSha256,
      driverSourceSha256s: snapshot.driverSources.map((source) => source.sha256).sort(),
      healthReadbacks: descriptor.health.readbacks,
      identityQueries: descriptor.health.identityQueries,
      finalReadbacks: descriptor.safetyProvider.finalReadbacks,
      preserveStateSupported: false,
    };
    const trustedAuthorization = new DesktopStationSafetyProviderAuthorizationService(
      join(configDirectory, "station-safety"),
    );
    const issued = trustedAuthorization.issue({
      authority,
      manualEvidenceSha256: sha("reviewed physical custom-provider protocol"),
      confirmed: true,
      confirmedAt: "2026-07-30T00:00:00.000Z",
    });
    assert.equal(trustedAuthorization.verify(authority, issued.authorization, issued.receipt), true);
    assert.equal(existsSync(join(projectPath, ".qdevbot", "station-safety-authorizations", ".station-safety-host-key")), false);

    const experiment = store.createExperiment({
      name: "Reviewed provider E-stop",
      stationId: station.stationId,
      stationSnapshotId: snapshot.snapshotId,
    });
    supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      configService,
      runtimeEnvironmentService,
      stationRegistry,
      createAgentBridge: async (options) => new ProductCompositionBridge(options),
    });
    socket = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
    const initialized = await exchange(socket, "initialize-reviewed-provider", "initialize", { projectPath });
    assert.equal(initialized.ok, true, JSON.stringify(initialized));
    const projectId = store.getProject().projectId;
    const started = await exchange(socket, "start-reviewed-provider", "experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    assert.equal(started.ok, true, JSON.stringify(started));
    const stopped = await exchange(socket, "estop-reviewed-provider", "experiment.emergencyStop", {
      projectId,
      experimentId: experiment.experimentId,
      reason: "packaged custom-provider product-composition proof",
    });
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    const firstStopPayload = stopped.payload as {
      operationId: string;
      finalReadbacks: Record<string, unknown>;
      finalReadbackEvidence: Array<{ instrument: string; parameter: string; value: unknown }>;
      stepResults: Array<{ phase: string; stepId: string; status: string; detail: string }>;
    };
    const firstOperationId = firstStopPayload.operationId;
    assert.match(firstOperationId, /^[0-9a-f-]{36}$/i);
    assert.deepEqual(firstStopPayload.finalReadbacks, { "demo_gate.dac1": 0, "demo_gate.dac2": 0 });
    assert.deepEqual(Object.keys(firstStopPayload.finalReadbacks), ["demo_gate.dac1", "demo_gate.dac2"]);
    assert.deepEqual(firstStopPayload.finalReadbackEvidence.map(({ instrument, parameter, value }) => ({ instrument, parameter, value })), [
      { instrument: "demo_gate", parameter: "dac1", value: 0 },
      { instrument: "demo_gate", parameter: "dac2", value: 0 },
    ]);
    assert.deepEqual(firstStopPayload.stepResults, [
      { phase: "abort", stepId: "abort-gate", status: "completed", detail: "reviewed abort dispatched" },
      { phase: "finalize", stepId: "zero-gate", status: "completed", detail: "reviewed zero finalization dispatched" },
      { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 2 final readbacks." },
    ]);
    const loadsBeforeRestart = readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath);
    assert.equal(loadsBeforeRestart.length, 1, "first server must instantiate the external reviewed package exactly once");
    const firstInstanceId = loadsBeforeRestart[0]!.instanceId;
    assert.match(firstInstanceId, /^[0-9a-f-]{36}$/i);
    assert.deepEqual(loadsBeforeRestart[0], {
      providerId,
      providerRevision: providerPackage.providerRevision,
      instanceId: firstInstanceId,
      loadedAt: loadsBeforeRestart[0]!.loadedAt,
    });
    const callsBeforeRestart = readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath);
    assert.deepEqual(callsBeforeRestart.map(({ instanceId, method, operationId }) => ({ instanceId, method, operationId })), [
      { instanceId: firstInstanceId, method: "check-health", operationId: null },
      { instanceId: firstInstanceId, method: "abort", operationId: firstOperationId },
      { instanceId: firstInstanceId, method: "finalize", operationId: firstOperationId },
      { instanceId: firstInstanceId, method: "read-final", operationId: firstOperationId },
    ]);

    teardownSocket(socket);
    socket = null;
    await supervisor.close();
    supervisor = null;

    const restarted = await startDesktopSupervisorServer({
      runtimeDirectory,
      configService: new DesktopConfigService(configDirectory),
      runtimeEnvironmentService: new DesktopRuntimeEnvironmentService({ configDirectory }),
      stationRegistry: new DesktopStationRegistry(join(configDirectory, "station-library")),
      createAgentBridge: async (options) => new ProductCompositionBridge(options),
    });
    supervisor = restarted;
    socket = await connect(restarted.socketPath, restarted.pipeKeyPath);
    const reopened = await exchange(socket, "reopen-reviewed-provider", "project.open", { path: projectPath });
    assert.equal(reopened.ok, true, JSON.stringify(reopened));
    const lockedAfterRestart = await exchange(socket, "state-locked-after-reviewed-provider-restart", "desktop.state.get", {});
    assert.equal(lockedAfterRestart.ok, true, JSON.stringify(lockedAfterRestart));
    const lockedPayload = lockedAfterRestart.payload as {
      runtime: { safetyLock: boolean };
      safety: {
        safetyLock: boolean;
        lastFailure?: {
          operationId?: string;
          kind?: string;
          lastReadings?: Record<string, unknown>;
          safetyRuleId?: string;
          finalReadbackEvidence?: unknown;
          stepResults?: unknown;
        };
      };
    };
    assert.equal(lockedPayload.runtime.safetyLock, true);
    assert.equal(lockedPayload.safety.safetyLock, true);
    assert.equal(lockedPayload.safety.lastFailure?.operationId, firstOperationId);
    assert.equal(lockedPayload.safety.lastFailure?.kind, "emergency-stop");
    assert.deepEqual(lockedPayload.safety.lastFailure?.lastReadings, firstStopPayload.finalReadbacks);
    assert.equal(lockedPayload.safety.lastFailure?.safetyRuleId, "reviewed-custom-provider-v1");
    assert.deepEqual(lockedPayload.safety.lastFailure?.finalReadbackEvidence, firstStopPayload.finalReadbackEvidence);
    assert.deepEqual(lockedPayload.safety.lastFailure?.stepResults, firstStopPayload.stepResults);
    assert.deepEqual(
      readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath),
      loadsBeforeRestart,
      "project reopen alone must not instantiate a throwaway provider",
    );
    assert.deepEqual(
      readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath),
      callsBeforeRestart,
      "project reopen alone must not invoke a stale or throwaway provider",
    );
    const restartedHealth = await exchange(socket, "health-restarted-reviewed-provider", "station.health", {
      projectId,
      stationId: station.stationId,
      allowIdentityQueries: false,
    });
    assert.equal(restartedHealth.ok, true, JSON.stringify(restartedHealth));
    assert.deepEqual((restartedHealth.payload as {
      safetyProvider: unknown;
    }).safetyProvider, {
      providerId,
      providerRevision: providerPackage.providerRevision,
      authorization: "verified",
      packageIntegrity: "verified",
    });
    const providerLoadsBeforeLockedStart = readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath);
    assert.equal(providerLoadsBeforeLockedStart.length, loadsBeforeRestart.length + 1);
    const restartedLoadDelta = providerLoadsBeforeLockedStart.slice(loadsBeforeRestart.length);
    assert.equal(restartedLoadDelta.length, 1);
    const restartedInstanceId = restartedLoadDelta[0]!.instanceId;
    assert.match(restartedInstanceId, /^[0-9a-f-]{36}$/i);
    assert.notEqual(restartedInstanceId, firstInstanceId);
    assert.deepEqual(restartedLoadDelta[0], {
      providerId,
      providerRevision: providerPackage.providerRevision,
      instanceId: restartedInstanceId,
      loadedAt: restartedLoadDelta[0]!.loadedAt,
    });
    const providerCallsBeforeLockedStart = readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath);
    assert.deepEqual(providerCallsBeforeLockedStart.slice(callsBeforeRestart.length).map(
      ({ providerId: callProviderId, providerRevision, instanceId, method, operationId }) => ({
        providerId: callProviderId,
        providerRevision,
        instanceId,
        method,
        operationId,
      }),
    ), [{
      providerId,
      providerRevision: providerPackage.providerRevision,
      instanceId: restartedInstanceId,
      method: "check-health",
      operationId: null,
    }], "restart station.health must use the one exact restarted provider instance");
    const lockedStart = await exchange(socket, "start-locked-restarted-reviewed-provider", "experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    assert.equal(lockedStart.ok, false, "restart must not clear a successful E-stop write fence");
    assert.match(lockedStart.error?.message ?? "", /safety.*lock|hardware writes.*blocked|explicit.*recover/i);
    assert.deepEqual(
      readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath),
      providerCallsBeforeLockedStart,
      "a locked experiment.start must not invoke any external provider method",
    );
    assert.deepEqual(
      readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath),
      providerLoadsBeforeLockedStart,
      "a locked experiment.start must not load or instantiate provider code",
    );

    const auditBeforeRecoveryResponse = await exchange(socket, "audit-before-recovery-reviewed-provider", "audit.list", {
      projectId,
      experimentId: experiment.experimentId,
      limit: 1_000,
    });
    assert.equal(auditBeforeRecoveryResponse.ok, true, JSON.stringify(auditBeforeRecoveryResponse));
    const auditBeforeRecovery = (auditBeforeRecoveryResponse.payload as {
      entries: Array<{ auditId: string; operationId?: string; category: string; summary: string; details?: Record<string, unknown> }>;
    }).entries;
    const auditIdsBeforeRecovery = new Set(auditBeforeRecovery.map((entry) => entry.auditId));
    const auditPath = join(projectPath, ".qdevbot", "audit", `${experiment.experimentId}.jsonl`);
    const operationLedgerPath = join(projectPath, ".qdevbot", "operations.jsonl");
    const auditBytesBeforeRecovery = readFileSync(auditPath);
    const operationLedgerBytesBeforeRecovery = readFileSync(operationLedgerPath);
    const operationLedgerBeforeRecovery = readJsonLines<{
      operationId: string;
      kind: string;
      phase: string;
      details?: Record<string, unknown>;
    }>(operationLedgerPath);
    const assertNoDurableRecoveryDelta = (label: string): void => {
      const currentAudit = readFileSync(auditPath);
      const currentLedger = readFileSync(operationLedgerPath);
      assert.equal(currentAudit.length, auditBytesBeforeRecovery.length, `${label}: audit byte length changed`);
      assert.deepEqual(currentAudit, auditBytesBeforeRecovery, `${label}: audit bytes changed`);
      assert.equal(currentLedger.length, operationLedgerBytesBeforeRecovery.length, `${label}: ledger byte length changed`);
      assert.deepEqual(currentLedger, operationLedgerBytesBeforeRecovery, `${label}: ledger bytes changed`);
      assert.deepEqual(
        readJsonLines(auditPath),
        auditBeforeRecovery,
        `${label}: audit record length or prefix changed`,
      );
      assert.deepEqual(
        readJsonLines(operationLedgerPath),
        operationLedgerBeforeRecovery,
        `${label}: operation-ledger record length or prefix changed`,
      );
    };
    const unsafeRandomWord = randomBytes(4).readUInt32BE(0);
    const safeRandomWord = randomBytes(4).readUInt32BE(0);
    const unsafeValue = Number((0.5 + (unsafeRandomWord / 0xffff_ffff) * 0.4).toFixed(12));
    const safeValue = Number((0.0001 + (safeRandomWord / 0xffff_ffff) * 0.0008).toFixed(12));
    assert.ok(unsafeValue > 0.5 && unsafeValue <= 0.9);
    assert.ok(safeValue >= 0.0001 && safeValue <= 0.0009);
    const unsafeReadbacks: ProviderHealthControl["readbacks"] = [{
      instrument: "demo_gate",
      parameter: "dac1",
      value: unsafeValue,
      observedAt: new Date().toISOString(),
    }];
    const safeReadbacks: ProviderHealthControl["readbacks"] = [{
      instrument: "demo_gate",
      parameter: "dac1",
      value: safeValue,
      observedAt: new Date().toISOString(),
    }];
    const unsafeVerificationReadbacks = { "demo_gate.dac1": unsafeValue };
    const safeVerificationReadbacks = { "demo_gate.dac1": safeValue };
    const unsafeAttempt: ProviderHealthControl = {
      attemptId: randomUUID(),
      instanceId: restartedInstanceId,
      challenge: randomBytes(32).toString("hex"),
      ruleId: "reviewed-custom-health-magnitude-v1",
      healthy: false,
      readbacks: unsafeReadbacks,
    };
    const unsafeProviderEvidence = {
      attemptId: unsafeAttempt.attemptId,
      challenge: unsafeAttempt.challenge,
      ruleId: unsafeAttempt.ruleId,
      providerId,
      providerRevision: providerPackage.providerRevision,
      providerInstanceId: restartedInstanceId,
      healthy: false,
      readbacks: unsafeReadbacks,
    };
    rmSync(providerPackage.healthPendingPath, { force: true });
    rmSync(providerPackage.healthReleasePath, { force: true });
    writeFileSync(providerPackage.healthControlPath, JSON.stringify(unsafeAttempt), { mode: 0o600 });
    const unsafeRecoveryPromise = exchange(socket, "recover-unsafe-restarted-reviewed-provider", "safety.resolve", {
      projectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: true,
    });
    const unsafeSettlementLatch = installSettlementLatch(unsafeRecoveryPromise);
    let providerCallsWhileUnsafePending: ProviderMethodAudit[] = [];
    try {
      const unsafePending = await waitForJsonFile<ProviderHealthPending>(
        providerPackage.healthPendingPath,
        (value) => value.attemptId === unsafeAttempt.attemptId,
        "unsafe recovery provider barrier",
      );
      assert.match(unsafePending.pendingAt, /^20[0-9]{2}-[0-9]{2}-[0-9]{2}T/);
      assert.deepEqual(unsafePending, {
        attemptId: unsafeAttempt.attemptId,
        instanceId: restartedInstanceId,
        challenge: unsafeAttempt.challenge,
        ruleId: unsafeAttempt.ruleId,
        healthy: false,
        readbacks: unsafeReadbacks,
        pendingAt: unsafePending.pendingAt,
      });
      providerCallsWhileUnsafePending = readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath);
      assert.equal(providerCallsWhileUnsafePending.length, providerCallsBeforeLockedStart.length + 1);
      assert.deepEqual(providerCallsWhileUnsafePending.slice(providerCallsBeforeLockedStart.length).map(({
        providerId: loadedProviderId,
        providerRevision,
        instanceId,
        method,
        operationId,
        attemptId,
        challenge,
        healthy,
        ruleId,
        readbacks,
      }) => ({
        providerId: loadedProviderId,
        providerRevision,
        instanceId,
        method,
        operationId,
        attemptId,
        challenge,
        healthy,
        ruleId,
        readbacks,
      })), [{
        providerId,
        providerRevision: providerPackage.providerRevision,
        instanceId: restartedInstanceId,
        method: "check-health",
        operationId: null,
        attemptId: unsafeAttempt.attemptId,
        challenge: unsafeAttempt.challenge,
        healthy: false,
        ruleId: unsafeAttempt.ruleId,
        readbacks: unsafeReadbacks,
      }], "the pending unsafe attempt must be the sole recovery call on the restarted instance");
      assert.deepEqual(readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath), providerLoadsBeforeLockedStart);
      const stateWhileUnsafePending = await exchange(socket, "state-during-unsafe-recovery", "desktop.state.get", {});
      assert.equal(stateWhileUnsafePending.ok, true, JSON.stringify(stateWhileUnsafePending));
      assert.equal((stateWhileUnsafePending.payload as { runtime: { safetyLock: boolean } }).runtime.safetyLock, true);
      assert.deepEqual((stateWhileUnsafePending.payload as { safety: unknown }).safety, lockedPayload.safety);
      const safetyWhileUnsafePending = await exchange(socket, "safety-during-unsafe-recovery", "safety.status", {
        projectId,
      });
      assert.equal(safetyWhileUnsafePending.ok, true, JSON.stringify(safetyWhileUnsafePending));
      assert.deepEqual(safetyWhileUnsafePending.payload, { safety: lockedPayload.safety });
      assertNoDurableRecoveryDelta("while unsafe provider verification is pending");
      assert.deepEqual(unsafeSettlementLatch, {
        settled: false,
        outcome: "pending",
      }, "the unsafe resolve response must remain unsettled after later public state/status responses and before release");
    } finally {
      writeFileSync(providerPackage.healthReleasePath, JSON.stringify({
        attemptId: unsafeAttempt.attemptId,
        instanceId: restartedInstanceId,
        challenge: unsafeAttempt.challenge,
      }), { mode: 0o600 });
    }
    const unsafeRecovery = await unsafeRecoveryPromise;
    assert.deepEqual(unsafeSettlementLatch, { settled: true, outcome: "fulfilled" });
    assert.equal(unsafeRecovery.ok, false, JSON.stringify(unsafeRecovery));
    assert.equal(unsafeRecovery.error?.code, "DESKTOP_OPERATION_FAILED");
    assert.match(unsafeRecovery.error?.message ?? "", /station remains unsafe.*demo_gate/i);
    assert.equal(unsafeRecovery.error?.recoverable, true);
    assert.deepEqual(unsafeRecovery.error?.details, {
      safety: { safetyLock: true },
      verificationReadbacks: unsafeVerificationReadbacks,
      verificationEvidence: unsafeProviderEvidence,
    }, "the unsafe public response must echo the runtime-random provider challenge and readback evidence");
    assert.deepEqual(
      readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath),
      providerCallsWhileUnsafePending,
      "an unsafe provider result must not trigger any follow-up provider call",
    );
    assert.deepEqual(readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath), providerLoadsBeforeLockedStart);
    assertNoDurableRecoveryDelta("after unsafe provider verification rejects recovery");
    const stateAfterUnsafeRecovery = await exchange(socket, "state-after-unsafe-recovery", "desktop.state.get", {});
    assert.equal(stateAfterUnsafeRecovery.ok, true, JSON.stringify(stateAfterUnsafeRecovery));
    const unsafeStatePayload = stateAfterUnsafeRecovery.payload as {
      runtime: { safetyLock: boolean };
      safety: {
        safetyLock: boolean;
        lastFailure?: {
          occurredAt?: string;
          summary?: string;
          operationId?: string;
          kind?: string;
          failedInstruments?: string[];
          lastReadings?: Record<string, unknown>;
          safetyRuleId?: string;
          finalReadbackEvidence?: unknown;
          stepResults?: unknown;
          verificationEvidence?: unknown;
        };
      };
    };
    assert.equal(unsafeStatePayload.runtime.safetyLock, true);
    assert.equal(unsafeStatePayload.safety.safetyLock, true);
    assert.match(unsafeStatePayload.safety.lastFailure?.occurredAt ?? "", /^2026-|^20[0-9]{2}-/);
    assert.match(unsafeStatePayload.safety.lastFailure?.summary ?? "", /did not match.*safe state/i);
    assert.deepEqual({
      operationId: unsafeStatePayload.safety.lastFailure?.operationId,
      kind: unsafeStatePayload.safety.lastFailure?.kind,
      failedInstruments: unsafeStatePayload.safety.lastFailure?.failedInstruments,
      lastReadings: unsafeStatePayload.safety.lastFailure?.lastReadings,
      safetyRuleId: unsafeStatePayload.safety.lastFailure?.safetyRuleId,
      finalReadbackEvidence: unsafeStatePayload.safety.lastFailure?.finalReadbackEvidence,
      stepResults: unsafeStatePayload.safety.lastFailure?.stepResults,
      verificationEvidence: unsafeStatePayload.safety.lastFailure?.verificationEvidence,
    }, {
      operationId: firstOperationId,
      kind: "emergency-stop",
      failedInstruments: ["demo_gate"],
      lastReadings: unsafeVerificationReadbacks,
      safetyRuleId: "reviewed-custom-provider-v1",
      finalReadbackEvidence: firstStopPayload.finalReadbackEvidence,
      stepResults: firstStopPayload.stepResults,
      verificationEvidence: unsafeProviderEvidence,
    }, "unsafe dynamic provider evidence must be public without losing the original E-stop binding");
    const safetyAfterUnsafeRecovery = await exchange(socket, "safety-after-unsafe-recovery", "safety.status", {
      projectId,
    });
    assert.equal(safetyAfterUnsafeRecovery.ok, true, JSON.stringify(safetyAfterUnsafeRecovery));
    assert.deepEqual(safetyAfterUnsafeRecovery.payload, { safety: unsafeStatePayload.safety });
    assertNoDurableRecoveryDelta("after reading unsafe recovery state");

    const safeAttempt: ProviderHealthControl = {
      attemptId: randomUUID(),
      instanceId: restartedInstanceId,
      challenge: randomBytes(32).toString("hex"),
      ruleId: "reviewed-custom-health-magnitude-v1",
      healthy: true,
      readbacks: safeReadbacks,
    };
    assert.notEqual(safeAttempt.attemptId, unsafeAttempt.attemptId);
    assert.notEqual(safeAttempt.challenge, unsafeAttempt.challenge);
    const safeProviderEvidence = {
      attemptId: safeAttempt.attemptId,
      challenge: safeAttempt.challenge,
      ruleId: safeAttempt.ruleId,
      providerId,
      providerRevision: providerPackage.providerRevision,
      providerInstanceId: restartedInstanceId,
      healthy: true,
      readbacks: safeReadbacks,
    };
    rmSync(providerPackage.healthPendingPath, { force: true });
    rmSync(providerPackage.healthReleasePath, { force: true });
    writeFileSync(providerPackage.healthControlPath, JSON.stringify(safeAttempt), { mode: 0o600 });
    const safeRecoveryPromise = exchange(socket, "recover-safe-restarted-reviewed-provider", "safety.resolve", {
      projectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: true,
    });
    const safeSettlementLatch = installSettlementLatch(safeRecoveryPromise);
    let providerCallsWhileSafePending: ProviderMethodAudit[] = [];
    try {
      const safePending = await waitForJsonFile<ProviderHealthPending>(
        providerPackage.healthPendingPath,
        (value) => value.attemptId === safeAttempt.attemptId,
        "safe recovery provider barrier",
      );
      assert.match(safePending.pendingAt, /^20[0-9]{2}-[0-9]{2}-[0-9]{2}T/);
      assert.deepEqual(safePending, {
        attemptId: safeAttempt.attemptId,
        instanceId: restartedInstanceId,
        challenge: safeAttempt.challenge,
        ruleId: safeAttempt.ruleId,
        healthy: true,
        readbacks: safeReadbacks,
        pendingAt: safePending.pendingAt,
      });
      providerCallsWhileSafePending = readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath);
      assert.equal(providerCallsWhileSafePending.length, providerCallsBeforeLockedStart.length + 2);
      assert.deepEqual(providerCallsWhileSafePending.slice(providerCallsBeforeLockedStart.length).map(({
        providerId: loadedProviderId,
        providerRevision,
        instanceId,
        method,
        operationId,
        attemptId,
        challenge,
        healthy,
        ruleId,
        readbacks,
      }) => ({
        providerId: loadedProviderId,
        providerRevision,
        instanceId,
        method,
        operationId,
        attemptId,
        challenge,
        healthy,
        ruleId,
        readbacks,
      })), [
        {
          providerId,
          providerRevision: providerPackage.providerRevision,
          instanceId: restartedInstanceId,
          method: "check-health",
          operationId: null,
          attemptId: unsafeAttempt.attemptId,
          challenge: unsafeAttempt.challenge,
          healthy: false,
          ruleId: unsafeAttempt.ruleId,
          readbacks: unsafeReadbacks,
        },
        {
          providerId,
          providerRevision: providerPackage.providerRevision,
          instanceId: restartedInstanceId,
          method: "check-health",
          operationId: null,
          attemptId: safeAttempt.attemptId,
          challenge: safeAttempt.challenge,
          healthy: true,
          ruleId: safeAttempt.ruleId,
          readbacks: safeReadbacks,
        },
      ], "unsafe then safe recovery calls must be exact and ordered on the one restarted instance");
      assert.deepEqual(readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath), providerLoadsBeforeLockedStart);
      const stateWhileSafePending = await exchange(socket, "state-during-safe-recovery", "desktop.state.get", {});
      assert.equal(stateWhileSafePending.ok, true, JSON.stringify(stateWhileSafePending));
      assert.equal((stateWhileSafePending.payload as { runtime: { safetyLock: boolean } }).runtime.safetyLock, true);
      assert.deepEqual((stateWhileSafePending.payload as { safety: unknown }).safety, unsafeStatePayload.safety);
      const safetyWhileSafePending = await exchange(socket, "safety-during-safe-recovery", "safety.status", {
        projectId,
      });
      assert.equal(safetyWhileSafePending.ok, true, JSON.stringify(safetyWhileSafePending));
      assert.deepEqual(safetyWhileSafePending.payload, { safety: unsafeStatePayload.safety });
      assertNoDurableRecoveryDelta("while safe provider verification is pending");
      assert.deepEqual(safeSettlementLatch, {
        settled: false,
        outcome: "pending",
      }, "the safe resolve response must remain unsettled after later public state/status responses and before release");
    } finally {
      writeFileSync(providerPackage.healthReleasePath, JSON.stringify({
        attemptId: safeAttempt.attemptId,
        instanceId: restartedInstanceId,
        challenge: safeAttempt.challenge,
      }), { mode: 0o600 });
    }
    const recovered = await safeRecoveryPromise;
    assert.deepEqual(safeSettlementLatch, { settled: true, outcome: "fulfilled" });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    const { runtime: recoveredRuntime, ...recoveredEvidence } = recovered.payload as Record<string, unknown>;
    assert.deepEqual(recoveredEvidence, {
      safety: { safetyLock: false },
      verificationReadbacks: safeVerificationReadbacks,
      verificationEvidence: safeProviderEvidence,
    });
    assert.deepEqual(recoveredRuntime, { ...lockedPayload.runtime, safetyLock: false });
    const recoveredRuntimeValue = recoveredRuntime as { jupyterLabUrl?: unknown };
    assert.match(String(recoveredRuntimeValue.jupyterLabUrl), /^http:\/\/localhost:\d+\/lab\?token=/);
    assert.deepEqual(recoveredRuntime, {
      projectServer: "ready",
      agent: "stopped",
      kernel: "stopped",
      instrMcp: "disconnected",
      safetyLock: false,
      jupyterLabUrl: recoveredRuntimeValue.jupyterLabUrl,
    });
    const providerCallsAfterRecovery = readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath);
    assert.deepEqual(providerCallsAfterRecovery, providerCallsWhileSafePending);
    assert.deepEqual(
      readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath),
      providerLoadsBeforeLockedStart,
      "both public recovery attempts must reuse the one restarted provider instance without an extra load",
    );
    rmSync(providerPackage.healthControlPath, { force: true });
    rmSync(providerPackage.healthPendingPath, { force: true });
    rmSync(providerPackage.healthReleasePath, { force: true });
    const recoveredState = await exchange(socket, "state-recovered-reviewed-provider", "desktop.state.get", {});
    assert.equal(recoveredState.ok, true, JSON.stringify(recoveredState));
    assert.equal((recoveredState.payload as { runtime: { safetyLock: boolean } }).runtime.safetyLock, false);
    assert.deepEqual((recoveredState.payload as { safety: unknown }).safety, { safetyLock: false });
    const recoveryAudit = await exchange(socket, "audit-recovered-reviewed-provider", "audit.list", {
      projectId,
      experimentId: experiment.experimentId,
      limit: 1_000,
    });
    assert.equal(recoveryAudit.ok, true, JSON.stringify(recoveryAudit));
    const recoveryAuditAfter = (recoveryAudit.payload as {
      entries: Array<{
        auditId: string;
        operationId?: string;
        category: string;
        summary: string;
        details?: Record<string, unknown>;
      }>;
    }).entries;
    const exactRecoveryEvidence = {
      operationId: firstOperationId,
      operationKind: "emergency-stop",
      recoverySemantics: "explicit-provider-verification",
      safetyRuleId: "reviewed-custom-provider-v1",
      provider: {
        providerId,
        providerRevision: providerPackage.providerRevision,
      },
      verificationReadbacks: safeVerificationReadbacks,
      verificationEvidence: safeProviderEvidence,
      finalReadbackEvidence: firstStopPayload.finalReadbackEvidence,
      stepResults: firstStopPayload.stepResults,
    };
    const appendedRecoveryAudits = recoveryAuditAfter.filter((entry) => !auditIdsBeforeRecovery.has(entry.auditId));
    assert.equal(
      recoveryAuditAfter.length,
      auditBeforeRecovery.length + 1,
      "safety.resolve must preserve the snapshotted audit and append exactly one record",
    );
    assert.deepEqual(
      recoveryAuditAfter.filter((entry) => auditIdsBeforeRecovery.has(entry.auditId)),
      auditBeforeRecovery,
      "safety.resolve must not rewrite or remove any pre-recovery audit evidence",
    );
    const auditBytesAfterRecovery = readFileSync(auditPath);
    assert.ok(auditBytesAfterRecovery.length > auditBytesBeforeRecovery.length);
    assert.deepEqual(
      auditBytesAfterRecovery.subarray(0, auditBytesBeforeRecovery.length),
      auditBytesBeforeRecovery,
      "successful provider verification must append after the exact pre-recovery audit byte prefix",
    );
    assert.equal(
      appendedRecoveryAudits.length,
      1,
      "safety.resolve must append exactly one new public recovery audit, never duplicate lifecycle/request records",
    );
    assert.deepEqual({
      operationId: appendedRecoveryAudits[0]!.operationId,
      category: appendedRecoveryAudits[0]!.category,
      summary: appendedRecoveryAudits[0]!.summary,
      details: appendedRecoveryAudits[0]!.details,
    }, {
      operationId: firstOperationId,
      category: "safety",
      summary: "Safety-state-unknown lock resolved after provider verification",
      details: exactRecoveryEvidence,
    }, "the sole recovery audit must bind the original E-stop operation at top level and in exact evidence details");
    const operationLedgerAfterRecovery = readJsonLines<{
      operationId: string;
      kind: string;
      phase: string;
      details?: Record<string, unknown>;
    }>(join(projectPath, ".qdevbot", "operations.jsonl"));
    assert.equal(
      operationLedgerAfterRecovery.length,
      operationLedgerBeforeRecovery.length + 1,
      "safety.resolve must append exactly one operation-ledger record",
    );
    assert.deepEqual(
      operationLedgerAfterRecovery.slice(0, operationLedgerBeforeRecovery.length),
      operationLedgerBeforeRecovery,
      "safety.resolve must preserve the entire pre-recovery operation ledger prefix",
    );
    const operationLedgerBytesAfterRecovery = readFileSync(operationLedgerPath);
    assert.ok(operationLedgerBytesAfterRecovery.length > operationLedgerBytesBeforeRecovery.length);
    assert.deepEqual(
      operationLedgerBytesAfterRecovery.subarray(0, operationLedgerBytesBeforeRecovery.length),
      operationLedgerBytesBeforeRecovery,
      "successful provider verification must append after the exact pre-recovery ledger byte prefix",
    );
    const appendedRecoveryOperations = operationLedgerAfterRecovery.slice(operationLedgerBeforeRecovery.length);
    assert.deepEqual(appendedRecoveryOperations.map(({ operationId, kind, phase, details }) => ({
      operationId,
      kind,
      phase,
      details,
    })), [{
      operationId: firstOperationId,
      kind: "emergency-stop",
      phase: "reconciled",
      details: exactRecoveryEvidence,
    }], "only a newly appended reconciled record with exact original E-stop evidence can satisfy recovery");
    assert.deepEqual({
      verificationInstanceId: providerCallsAfterRecovery.at(-1)?.instanceId,
      verificationAttemptId: providerCallsAfterRecovery.at(-1)?.attemptId,
      auditOperationId: appendedRecoveryAudits[0]?.operationId,
      auditDetailsOperationId: appendedRecoveryAudits[0]?.details?.operationId,
      ledgerOperationId: appendedRecoveryOperations[0]?.operationId,
      ledgerDetailsOperationId: appendedRecoveryOperations[0]?.details?.operationId,
    }, {
      verificationInstanceId: restartedInstanceId,
      verificationAttemptId: safeAttempt.attemptId,
      auditOperationId: firstOperationId,
      auditDetailsOperationId: firstOperationId,
      ledgerOperationId: firstOperationId,
      ledgerDetailsOperationId: firstOperationId,
    }, "one cross-proof must bind the restarted verification instance to the original E-stop in both durable records");

    const restartedStart = await exchange(socket, "start-restarted-reviewed-provider", "experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    });
    assert.equal(restartedStart.ok, true, JSON.stringify(restartedStart));
    const restartedSessionId = (restartedStart.payload as { session: { sessionId: string } }).session.sessionId;
    assert.notEqual(restartedSessionId, (started.payload as { session: { sessionId: string } }).session.sessionId);
    const providerCallsAfterRestartedStart = readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath);
    assert.deepEqual(providerCallsAfterRestartedStart.slice(providerCallsAfterRecovery.length).map(({
      providerId: loadedProviderId,
      providerRevision,
      instanceId,
      method,
      operationId,
    }) => ({ providerId: loadedProviderId, providerRevision, instanceId, method, operationId })), [{
      providerId,
      providerRevision: providerPackage.providerRevision,
      instanceId: restartedInstanceId,
      method: "check-health",
      operationId: null,
    }], "the first post-recovery start must run exactly one health check on the same restarted instance");
    assert.deepEqual(
      readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath),
      providerLoadsBeforeLockedStart,
      "the first post-recovery start must not instantiate another provider",
    );
    const restartedPreview = await exchange(socket, "preview-restarted-reviewed-provider", "experiment.stop.preview", {
      projectId,
      experimentId: experiment.experimentId,
    });
    assert.equal(restartedPreview.ok, true, JSON.stringify(restartedPreview));
    assert.deepEqual((restartedPreview.payload as { safetyProvider: unknown }).safetyProvider, {
      providerId,
      providerRevision: providerPackage.providerRevision,
      authorization: "verified",
      packageIntegrity: "verified",
    });
    assert.equal((restartedPreview.payload as { preserveDeclaredStateAllowed: unknown }).preserveDeclaredStateAllowed, false);
    assert.deepEqual((restartedPreview.payload as { finalReadbacks: unknown }).finalReadbacks, [
      { instrument: "demo_gate", parameter: "dac1" },
      { instrument: "demo_gate", parameter: "dac2" },
    ]);
    assert.deepEqual(
      readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath),
      providerCallsAfterRestartedStart,
      "stop preview must not invoke the provider",
    );
    assert.deepEqual(
      readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath),
      providerLoadsBeforeLockedStart,
      "stop preview must not instantiate another provider",
    );
    const restartedStopped = await exchange(socket, "estop-restarted-reviewed-provider", "experiment.emergencyStop", {
      projectId,
      experimentId: experiment.experimentId,
      reason: "restarted packaged custom-provider re-resolution proof",
    });
    assert.equal(restartedStopped.ok, true, JSON.stringify(restartedStopped));
    const restartedStopPayload = restartedStopped.payload as {
      operationId: string;
      finalReadbacks: Record<string, unknown>;
      finalReadbackEvidence: Array<{ instrument: string; parameter: string; value: unknown }>;
      stepResults: Array<{ phase: string; stepId: string; status: string; detail: string }>;
    };
    const secondOperationId = restartedStopPayload.operationId;
    assert.match(secondOperationId, /^[0-9a-f-]{36}$/i);
    assert.notEqual(secondOperationId, firstOperationId);
    assert.deepEqual(restartedStopPayload.finalReadbacks, { "demo_gate.dac1": 0, "demo_gate.dac2": 0 });
    assert.deepEqual(Object.keys(restartedStopPayload.finalReadbacks), ["demo_gate.dac1", "demo_gate.dac2"]);
    assert.deepEqual(restartedStopPayload.finalReadbackEvidence.map(({ instrument, parameter, value }) => ({ instrument, parameter, value })), [
      { instrument: "demo_gate", parameter: "dac1", value: 0 },
      { instrument: "demo_gate", parameter: "dac2", value: 0 },
    ]);
    assert.deepEqual(restartedStopPayload.stepResults, [
      { phase: "abort", stepId: "abort-gate", status: "completed", detail: "reviewed abort dispatched" },
      { phase: "finalize", stepId: "zero-gate", status: "completed", detail: "reviewed zero finalization dispatched" },
      { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 2 final readbacks." },
    ]);
    const providerCallsAfterSecondStop = readJsonLines<ProviderMethodAudit>(providerPackage.operationAuditPath);
    assert.deepEqual(providerCallsAfterSecondStop.slice(providerCallsAfterRestartedStart.length).map(({
      providerId: loadedProviderId,
      providerRevision,
      instanceId,
      method,
      operationId,
    }) => ({ providerId: loadedProviderId, providerRevision, instanceId, method, operationId })), [
      {
        providerId,
        providerRevision: providerPackage.providerRevision,
        instanceId: restartedInstanceId,
        method: "abort",
        operationId: secondOperationId,
      },
      {
        providerId,
        providerRevision: providerPackage.providerRevision,
        instanceId: restartedInstanceId,
        method: "finalize",
        operationId: secondOperationId,
      },
      {
        providerId,
        providerRevision: providerPackage.providerRevision,
        instanceId: restartedInstanceId,
        method: "read-final",
        operationId: secondOperationId,
      },
    ], "the second E-stop must use the same restarted instance exactly once per provider phase");
    assert.deepEqual(
      readJsonLines<ProviderLoadAudit>(providerPackage.loadAuditPath),
      providerLoadsBeforeLockedStart,
      "recovery, restarted start, preview, and second E-stop must not create any extra provider instances",
    );
  } finally {
    if (socket) teardownSocket(socket);
    await bounded(supervisor?.close() ?? Promise.resolve(), "custom-provider supervisor cleanup", 30_000).catch(() => undefined);
    rmSync(runtimeDirectory, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

await bounded(run(), "custom-provider server product-composition oracle", 120_000);
