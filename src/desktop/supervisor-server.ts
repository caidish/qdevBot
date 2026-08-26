import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import type { Writable } from "node:stream";
import type { DesktopEvent } from "./contract.js";
import { DesktopAdapter, type DesktopAdapterOptions } from "./adapter.js";
import {
  runDesktopProtocolConnection,
  type DesktopRequestHandler,
} from "./server.js";
import { applyPrivateMode, fsyncDirectory, fsyncFile, renameReplaceSync } from "./platform-filesystem.js";
import {
  authenticateWindowsNamedPipeClient,
  writeWindowsNamedPipeKey,
  type WindowsNamedPipeKey,
} from "./windows-named-pipe-security.js";

export interface DesktopSupervisorServerOptions extends Omit<DesktopAdapterOptions, "emitEvent"> {
  runtimeDirectory?: string;
  buildId?: string;
  errorOutput?: Writable;
  createAdapter?: (emitEvent: (event: DesktopEvent) => void) => DesktopRequestHandler;
}

export interface DesktopSupervisorServer {
  socketPath: string;
  pidPath: string;
  buildPath: string;
  pipeKeyPath?: string;
  close(): Promise<void>;
}

export const DESKTOP_SUPERVISOR_BUILD_FILE = "qdevbot-desktop-build.json";

function validBuildId(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function assertPrivateOwner(path: string, kind: string): void {
  const info = statSync(path);
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw new Error(`Desktop supervisor ${kind} must be owned by the current user.`);
  }
}

export function desktopSupervisorEndpoint(
  runtimeDirectory: string,
  targetPlatform: NodeJS.Platform = process.platform,
): string {
  const digest = createHash("sha256").update(runtimeDirectory).digest("hex").slice(0, 24);
  if (targetPlatform === "win32") return `\\\\.\\pipe\\qdevbot-desktop-${digest}`;
  const candidate = join(runtimeDirectory, "qdevbot-desktop.sock");
  if (Buffer.byteLength(candidate, "utf8") <= 103) return candidate;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return join("/tmp", `qdevbot-${uid}-${digest}.sock`);
}

function writePidFile(runtimeDirectory: string, pidPath: string): void {
  if (existsSync(pidPath)) {
    if (lstatSync(pidPath).isSymbolicLink() || !lstatSync(pidPath).isFile()) {
      throw new Error("Desktop supervisor PID path must be a regular non-symbolic-link file.");
    }
    unlinkSync(pidPath);
  }
  const temporary = join(runtimeDirectory, `.qdevbot-desktop.${process.pid}.${randomUUID()}.pid.tmp`);
  writeFileSync(temporary, `${process.pid}\n`, { encoding: "utf8", mode: 0o600 });
  fsyncFile(temporary);
  renameReplaceSync(temporary, pidPath);
  applyPrivateMode(pidPath, 0o600);
  fsyncDirectory(runtimeDirectory);
}

function writeBuildFile(runtimeDirectory: string, buildPath: string, buildId: string): void {
  if (!validBuildId(buildId)) throw new Error("Desktop supervisor build identity is invalid.");
  if (existsSync(buildPath)) {
    if (lstatSync(buildPath).isSymbolicLink() || !lstatSync(buildPath).isFile()) {
      throw new Error("Desktop supervisor build identity path must be a regular non-symbolic-link file.");
    }
    unlinkSync(buildPath);
  }
  const temporary = join(runtimeDirectory, `.qdevbot-desktop.${process.pid}.${randomUUID()}.build.tmp`);
  writeFileSync(temporary, `${JSON.stringify({ schemaVersion: 1, buildId, pid: process.pid })}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fsyncFile(temporary);
  renameReplaceSync(temporary, buildPath);
  applyPrivateMode(buildPath, 0o600);
}

function isLiveSocket(path: string): Promise<boolean> {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection(path);
    const timer = setTimeout(() => {
      socket.destroy();
      rejectPromise(new Error("Timed out while checking the existing Desktop supervisor socket."));
    }, 1_000);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolvePromise(true);
    });
    socket.once("error", (error) => {
      clearTimeout(timer);
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ECONNREFUSED" || code === "ENOENT") resolvePromise(false);
      else rejectPromise(error);
    });
  });
}

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    const onError = (error: Error) => rejectPromise(error);
    server.once("error", onError);
    server.listen({ path, readableAll: false, writableAll: false }, () => {
      server.off("error", onError);
      resolvePromise();
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    server.close((error) => error ? rejectPromise(error) : resolvePromise());
  });
}

function removeWindowsPipeKey(key: WindowsNamedPipeKey | undefined): void {
  if (!key || !existsSync(key.path)) return;
  const info = lstatSync(key.path);
  if (info.isSymbolicLink() || !info.isFile()) return;
  const [, pid] = readFileSync(key.path, "utf8").split("\n", 3);
  if (pid === String(process.pid)) unlinkSync(key.path);
}

/**
 * Owns one DesktopAdapter independently of any webview connection. Clients may
 * detach and reconnect without closing the Project or control combination.
 */
export async function startDesktopSupervisorServer(
  options: DesktopSupervisorServerOptions = {},
): Promise<DesktopSupervisorServer> {
  const requestedDirectory = options.runtimeDirectory
    ?? join(homedir(), ".qdevbot", "runtime", "desktop-supervisor");
  if (!isAbsolute(requestedDirectory)) throw new Error("Desktop supervisor runtime directory must be absolute.");
  mkdirSync(requestedDirectory, { recursive: true, mode: 0o700 });
  if (lstatSync(requestedDirectory).isSymbolicLink() || !lstatSync(requestedDirectory).isDirectory()) {
    throw new Error("Desktop supervisor runtime directory must be a non-symbolic-link directory.");
  }
  const runtimeDirectory = realpathSync(resolve(requestedDirectory));
  applyPrivateMode(runtimeDirectory, 0o700);
  assertPrivateOwner(runtimeDirectory, "runtime directory");
  const socketPath = desktopSupervisorEndpoint(runtimeDirectory);
  const pidPath = join(runtimeDirectory, "qdevbot-desktop.pid");
  const buildPath = join(runtimeDirectory, DESKTOP_SUPERVISOR_BUILD_FILE);
  if (process.platform === "win32") {
    if (await isLiveSocket(socketPath)) throw new Error("A QDevBot Desktop supervisor is already running.");
  } else if (existsSync(socketPath)) {
    const info = lstatSync(socketPath);
    if (!info.isSocket()) throw new Error("Desktop supervisor path exists and is not a Unix socket.");
    if (await isLiveSocket(socketPath)) throw new Error("A QDevBot Desktop supervisor is already running.");
    unlinkSync(socketPath);
  }
  const clients = new Set<Socket>();
  const errorOutput = options.errorOutput ?? process.stderr;
  const broadcast = (event: DesktopEvent): void => {
    const message = `${JSON.stringify(event)}\n`;
    for (const client of clients) {
      if (!client.destroyed && client.writable) client.write(message);
    }
  };
  const adapter = options.createAdapter?.(broadcast) ?? new DesktopAdapter({
    createAgentBridge: options.createAgentBridge,
    emitEvent: broadcast,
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
    // Supplying the complete service/bridge set is an explicit embedded
    // safety composition. A partial override is not enough to enable it.
    // The normal CLI/Code OSS supervisor keeps the interactive frontend gate
    // mandatory. Even embedded compositions can fall back only for an exact
    // reviewed external safety provider, and the runtime keeps normal writes
    // fenced at the persisted lowest-level broker boundary.
    allowHeadlessSafetyProviderOnlyControl: options.allowHeadlessSafetyProviderOnlyControl
      ?? (
        options.createAgentBridge !== undefined
        && options.configService !== undefined
        && options.runtimeEnvironmentService !== undefined
        && options.stationRegistry !== undefined
      ),
    adapterVersion: options.adapterVersion,
    codeOssRevision: options.codeOssRevision,
  });
  const windowsPipeKey = process.platform === "win32"
    ? writeWindowsNamedPipeKey(runtimeDirectory)
    : undefined;
  const server = createServer((socket) => {
    void (async () => {
      if (windowsPipeKey) await authenticateWindowsNamedPipeClient(socket, windowsPipeKey.value);
      clients.add(socket);
      socket.on("close", () => clients.delete(socket));
      await runDesktopProtocolConnection({ input: socket, output: socket, errorOutput, handler: adapter });
    })().catch((error: unknown) => {
      errorOutput.write(`[qdevbot-desktop-supervisor] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      socket.destroy();
    });
  });
  try {
    await listen(server, socketPath);
  } catch (error) {
    removeWindowsPipeKey(windowsPipeKey);
    throw error;
  }
  if (process.platform !== "win32") {
    applyPrivateMode(socketPath, 0o600);
    assertPrivateOwner(socketPath, "socket");
  }
  try {
    writePidFile(runtimeDirectory, pidPath);
    if (options.buildId) writeBuildFile(runtimeDirectory, buildPath, options.buildId);
  } catch (error) {
    await closeServer(server);
    removeWindowsPipeKey(windowsPipeKey);
    if (process.platform !== "win32" && existsSync(socketPath) && lstatSync(socketPath).isSocket()) unlinkSync(socketPath);
    if (existsSync(pidPath) && !lstatSync(pidPath).isSymbolicLink() && lstatSync(pidPath).isFile()) unlinkSync(pidPath);
    if (existsSync(buildPath) && !lstatSync(buildPath).isSymbolicLink() && lstatSync(buildPath).isFile()) unlinkSync(buildPath);
    throw error;
  }

  let closed = false;
  return {
    socketPath,
    pidPath,
    buildPath,
    ...(windowsPipeKey ? { pipeKeyPath: windowsPipeKey.path } : {}),
    async close() {
      if (closed) return;
      closed = true;
      for (const client of clients) client.destroy();
      await closeServer(server);
      await adapter.dispose?.();
      removeWindowsPipeKey(windowsPipeKey);
      if (process.platform !== "win32" && existsSync(socketPath) && lstatSync(socketPath).isSocket()) unlinkSync(socketPath);
      if (existsSync(pidPath) && !lstatSync(pidPath).isSymbolicLink() && lstatSync(pidPath).isFile()) {
        const recordedPid = Number.parseInt(readFileSync(pidPath, "utf8").trim(), 10);
        if (recordedPid === process.pid) unlinkSync(pidPath);
      }
      if (existsSync(buildPath) && !lstatSync(buildPath).isSymbolicLink() && lstatSync(buildPath).isFile()) {
        const record = JSON.parse(readFileSync(buildPath, "utf8")) as { pid?: unknown };
        if (record.pid === process.pid) unlinkSync(buildPath);
      }
    },
  };
}
