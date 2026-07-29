import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  unlinkSync,
} from "node:fs";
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

export interface DesktopSupervisorServerOptions extends Omit<DesktopAdapterOptions, "emitEvent"> {
  runtimeDirectory?: string;
  errorOutput?: Writable;
  createAdapter?: (emitEvent: (event: DesktopEvent) => void) => DesktopRequestHandler;
}

export interface DesktopSupervisorServer {
  socketPath: string;
  close(): Promise<void>;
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
    server.listen(path, () => {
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
  chmodSync(runtimeDirectory, 0o700);
  const socketPath = join(runtimeDirectory, "qdevbot-desktop.sock");
  if (Buffer.byteLength(socketPath, "utf8") > 103) {
    throw new Error("Desktop supervisor runtime path is too long for a macOS Unix socket.");
  }
  if (existsSync(socketPath)) {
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
    checkStation: options.checkStation,
    recentProjects: options.recentProjects,
    createRuntimeDriver: options.createRuntimeDriver,
    adapterVersion: options.adapterVersion,
    codeOssRevision: options.codeOssRevision,
  });
  const server = createServer((socket) => {
    clients.add(socket);
    socket.on("close", () => clients.delete(socket));
    void runDesktopProtocolConnection({ input: socket, output: socket, errorOutput, handler: adapter })
      .catch((error: unknown) => {
        errorOutput.write(`[qdevbot-desktop-supervisor] ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
        socket.destroy();
      });
  });
  await listen(server, socketPath);
  chmodSync(socketPath, 0o600);

  let closed = false;
  return {
    socketPath,
    async close() {
      if (closed) return;
      closed = true;
      for (const client of clients) client.destroy();
      await closeServer(server);
      if (existsSync(socketPath) && lstatSync(socketPath).isSocket()) unlinkSync(socketPath);
    },
  };
}
