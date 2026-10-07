import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import {
  DESKTOP_REQUEST_METHODS,
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
  type DesktopRequest,
  type DesktopResponse,
} from "./contract.js";
import { DesktopAdapter, type DesktopAdapterOptions } from "./adapter.js";

export interface DesktopRequestHandler {
  handle(request: DesktopRequest): Promise<DesktopResponse>;
  shutdownIfIdle?(): Promise<void>;
  dispose?(): Promise<void>;
}

export interface DesktopAdapterServerOptions extends Omit<DesktopAdapterOptions, "emitEvent"> {
  input?: Readable;
  output?: Writable;
  errorOutput?: Writable;
  createAdapter?: (emitEvent: (event: DesktopEvent) => void) => DesktopRequestHandler;
}

export interface DesktopProtocolConnectionOptions {
  input: Readable;
  output: Writable;
  errorOutput: Writable;
  handler: DesktopRequestHandler;
  additionalMethods?: ReadonlySet<string>;
  afterResponseWritten?: (request: DesktopRequest, response: DesktopResponse) => Promise<void> | void;
}

function protocolFailure(
  requestId: string,
  sessionId: string | null,
  code: string,
  message: string,
): DesktopResponse {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId,
    sessionId,
    ok: false,
    error: { code, message, recoverable: false },
  };
}

function requestIdentity(value: unknown): { requestId: string; sessionId: string | null } {
  if (!value || typeof value !== "object") return { requestId: "__invalid__", sessionId: null };
  const candidate = value as { requestId?: unknown; sessionId?: unknown };
  return {
    requestId: typeof candidate.requestId === "string" ? candidate.requestId : "__invalid__",
    sessionId: typeof candidate.sessionId === "string" || candidate.sessionId === null
      ? candidate.sessionId
      : null,
  };
}

function validateRequestEnvelope(value: unknown, additionalMethods: ReadonlySet<string>): string | null {
  if (!value || typeof value !== "object") return "Desktop request must be a JSON object.";
  const request = value as Record<string, unknown>;
  if (typeof request.requestId !== "string" || request.requestId.length === 0) {
    return "Desktop requestId must be a non-empty string.";
  }
  if (request.sessionId !== null && typeof request.sessionId !== "string") {
    return "Desktop sessionId must be a string or null.";
  }
  if (
    typeof request.method !== "string"
    || (!(request.method in DESKTOP_REQUEST_METHODS) && !additionalMethods.has(request.method))
  ) {
    return `Unknown Desktop method: ${String(request.method)}`;
  }
  if (!request.payload || typeof request.payload !== "object" || Array.isArray(request.payload)) {
    return "Desktop payload must be a JSON object.";
  }
  return null;
}

/**
 * Runs the versioned Desktop protocol over newline-delimited stdin/stdout.
 * stdout is protocol-only; diagnostics are written to stderr.
 */
export async function startDesktopAdapterServer(options: DesktopAdapterServerOptions = {}): Promise<void> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const errorOutput = options.errorOutput ?? process.stderr;
  const writeMessage = (message: DesktopResponse | DesktopEvent): void => {
    output.write(`${JSON.stringify(message)}\n`);
  };
  const adapter = options.createAdapter?.(writeMessage) ?? new DesktopAdapter({
    createAgentBridge: options.createAgentBridge,
    emitEvent: writeMessage,
    configService: options.configService,
    runtimeEnvironmentService: options.runtimeEnvironmentService,
    managedRuntimeService: options.managedRuntimeService,
    stationResourceService: options.stationResourceService,
    credentialStore: options.credentialStore,
    stationRegistry: options.stationRegistry,
    stationDraftService: options.stationDraftService,
    stationDriverAssistantService: options.stationDriverAssistantService,
    stationDriverCapabilityService: options.stationDriverCapabilityService,
    stationProfileRevisionService: options.stationProfileRevisionService,
    stationPromotionService: options.stationPromotionService,
    stationDriverProbeService: options.stationDriverProbeService,
    driverProbeSandbox: options.driverProbeSandbox,
    checkStation: options.checkStation,
    recentProjects: options.recentProjects,
    agentStateDirectory: options.agentStateDirectory,
    createRuntimeDriver: options.createRuntimeDriver,
    adapterVersion: options.adapterVersion,
    codeOssRevision: options.codeOssRevision,
  });
  try {
    await runDesktopProtocolConnection({ input, output, errorOutput, handler: adapter });
  } finally {
    await adapter.dispose?.();
  }
}

/** Serves one transport connection against an already-owned adapter instance. */
export async function runDesktopProtocolConnection(options: DesktopProtocolConnectionOptions): Promise<void> {
  const { input, output, errorOutput, handler } = options;
  const writeMessage = (message: DesktopResponse | DesktopEvent): Promise<void> => new Promise((resolve, reject) => {
    output.write(`${JSON.stringify(message)}\n`, (error) => error ? reject(error) : resolve());
  });
  const lines = createInterface({ input, crlfDelay: Infinity, terminal: false });
  const pending = new Set<Promise<void>>();

  for await (const line of lines) {
    if (line.trim().length === 0) continue;
    let decoded: unknown;
    try {
      decoded = JSON.parse(line);
    } catch (error) {
      await writeMessage(protocolFailure(
        "__invalid__",
        null,
        "INVALID_JSON",
        error instanceof Error ? error.message : "Invalid JSON.",
      ));
      continue;
    }

    const identity = requestIdentity(decoded);
    const validationError = validateRequestEnvelope(decoded, options.additionalMethods ?? new Set());
    if (validationError) {
      await writeMessage(protocolFailure(
        identity.requestId,
        identity.sessionId,
        "INVALID_REQUEST",
        validationError,
      ));
      continue;
    }

    const request = decoded as DesktopRequest;
    const operation = handler.handle(request)
      .then(async (response) => {
        await writeMessage(response);
        await options.afterResponseWritten?.(request, response);
      })
      .catch((error: unknown) => {
        errorOutput.write(`[qdevbot-desktop] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        return writeMessage(protocolFailure(
          identity.requestId,
          identity.sessionId,
          "INTERNAL_ERROR",
          "Desktop adapter failed unexpectedly.",
        ));
      })
      .finally(() => pending.delete(operation));
    pending.add(operation);
  }
  await Promise.all(pending);
}
