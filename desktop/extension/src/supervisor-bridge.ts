/**
 * Persistent Desktop supervisor transport.
 *
 * The extension connects to a private local endpoint owned by a qdevBot daemon
 * (a Unix socket on macOS or a named pipe on Windows). Closing a Code OSS
 * window only closes this connection; the daemon continues to
 * own the Agent, kernels, JupyterLab and instrument lifecycle. Requests that
 * become ambiguous after a disconnect are rejected and are never replayed.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { createConnection, type Socket } from "node:net";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import { desktopRequestTimeout, type BridgeDiagnostics, type DesktopTransportBridge } from "./child-bridge";
import { Duplex } from "node:stream";

interface PendingRequest {
  resolve: (response: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface DesktopSupervisorBridgeOptions {
  command: string;
  args: string[];
  expectedSchemaVersion: string;
  expectedBuildId?: string;
  runtimeDirectory?: string;
  environment?: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  spawnSupervisorIfMissing?: boolean;
  windowsPipeAttestationExecutable?: string;
  onEvent: (message: Record<string, unknown>) => void;
  onDiagnostics: (diagnostics: BridgeDiagnostics) => void;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

const DEFAULT_SUPERVISOR_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_WINDOWS_SUPERVISOR_STARTUP_TIMEOUT_MS = 60_000;
const DESKTOP_SUPERVISOR_SHUTDOWN_METHOD = "desktop.supervisor.shutdown";
const WINDOWS_SUPERVISOR_CONNECT_ATTEMPT_MS = 10_000;
const WINDOWS_SUPERVISOR_RETRY_DELAY_MS = 50;
const WINDOWS_PIPE_ATTESTATION_TIMEOUT = "Desktop supervisor named-pipe proxy timed out before attestation.";

export async function connectWindowsSupervisorWithRetries(options: {
  timeoutMs: number;
  connect: (timeoutMs: number) => Promise<boolean>;
  now?: () => number;
  wait?: (timeoutMs: number) => Promise<void>;
}): Promise<boolean> {
  const now = options.now ?? Date.now;
  const wait = options.wait ?? delay;
  const deadline = now() + options.timeoutMs;
  while (now() < deadline) {
    const attemptTimeoutMs = Math.min(WINDOWS_SUPERVISOR_CONNECT_ATTEMPT_MS, deadline - now());
    try {
      if (await options.connect(attemptTimeoutMs)) return true;
    } catch (error) {
      if (!(error instanceof Error) || error.message !== WINDOWS_PIPE_ATTESTATION_TIMEOUT) throw error;
    }
    const remainingMs = deadline - now();
    if (remainingMs <= 0) return false;
    await wait(Math.min(WINDOWS_SUPERVISOR_RETRY_DELAY_MS, remainingMs));
  }
  return false;
}

function currentUserOwns(path: string): boolean {
  return typeof process.getuid !== "function" || statSync(path).uid === process.getuid();
}

function canonicalFutureDirectory(path: string): string {
  let existing = resolve(path);
  const missing: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) throw new Error("Desktop supervisor runtime directory has no existing ancestor.");
    missing.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...missing);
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

export class DesktopSupervisorBridge implements DesktopTransportBridge {
  readonly runtimeDirectory: string;
  readonly socketPath: string;
  readonly pidPath: string;
  readonly buildPath: string;
  readonly pipeKeyPath: string;
  private socket: Duplex | null = null;
  private lines: ReadlineInterface | null = null;
  private supervisorPid: number | undefined;
  private windowsPipeProxy: ChildProcessWithoutNullStreams | null = null;
  private windowsPipeServerPid: number | undefined;
  private readonly pending = new Map<string, PendingRequest>();
  private reconnectPromise: Promise<void> | null = null;
  private projectAttachment: { path: string } | null = null;
  private disposed = false;

  constructor(private readonly options: DesktopSupervisorBridgeOptions) {
    const productHome = process.env.QDEVBOT_HOME?.trim()
      ? resolve(process.env.QDEVBOT_HOME)
      : join(homedir(), ".qdevbot");
    const directory = options.runtimeDirectory
      ?? join(productHome, "runtime", "desktop-supervisor");
    if (!isAbsolute(directory)) throw new Error("Desktop supervisor runtime directory must be absolute.");
    this.runtimeDirectory = canonicalFutureDirectory(directory);
    this.socketPath = desktopSupervisorEndpoint(this.runtimeDirectory);
    this.pidPath = join(this.runtimeDirectory, "qdevbot-desktop.pid");
    this.buildPath = join(this.runtimeDirectory, "qdevbot-desktop-build.json");
    this.pipeKeyPath = join(this.runtimeDirectory, "qdevbot-desktop-pipe.key");
    if (options.expectedBuildId !== undefined && !/^[a-f0-9]{64}$/.test(options.expectedBuildId)) {
      throw new Error("Expected Desktop supervisor build identity is invalid.");
    }
  }

  get pid(): number | undefined {
    return this.supervisorPid;
  }

  get isRunning(): boolean {
    return this.socket !== null && !this.socket.destroyed;
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error("Desktop supervisor bridge is already disposed.");
    if (this.socket) throw new Error("Desktop supervisor bridge is already started.");
    this.prepareRuntimeDirectory();

    let spawnedPid: number | undefined;
    let connected = await this.tryConnect();
    if (!connected) {
      if (this.options.spawnSupervisorIfMissing !== false) spawnedPid = await this.spawnSupervisor();
      connected = await this.waitForSupervisor();
    }
    if (!connected) throw new Error("Desktop supervisor did not create a reachable private endpoint.");

    this.supervisorPid = await this.waitForPidAttestation(spawnedPid);
    await this.attestWindowsPipe(this.supervisorPid);
    this.attachProtocolHandlers();
    try {
      await this.handshake();
      await this.ensureExpectedBuild();
    } catch (error) {
      this.report("handshake", error instanceof Error ? error.message : String(error));
      await this.dispose();
      throw error;
    }
  }

  request(request: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>> {
    return this.requestConnected(request, timeoutMs);
  }

  private async requestConnected(
    request: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const requestId = typeof request.requestId === "string" ? request.requestId : "";
    if (!requestId) throw new Error("Desktop request requires a non-empty requestId.");
    if (this.pending.has(requestId)) {
      throw new Error(`Duplicate in-flight requestId: ${requestId}`);
    }
    if (this.disposed) throw new Error("Desktop supervisor bridge is already disposed.");
    if (!this.socket || this.socket.destroyed) {
      await this.reconnect();
    }
    const response = await this.sendRequest(request, timeoutMs);
    this.rememberProjectAttachment(request, response);
    return response;
  }

  private sendRequest(
    request: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<Record<string, unknown>> {
    const requestId = typeof request.requestId === "string" ? request.requestId : "";
    if (!requestId) return Promise.reject(new Error("Desktop request requires a non-empty requestId."));
    if (this.pending.has(requestId)) {
      return Promise.reject(new Error(`Duplicate in-flight requestId: ${requestId}`));
    }
    if (!this.socket || this.socket.destroyed || this.disposed) {
      return Promise.reject(new Error("Desktop supervisor socket is not connected."));
    }
    const effectiveTimeout = timeoutMs ?? desktopRequestTimeout(request);
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        this.report("running", `request ${requestId} timed out after ${effectiveTimeout} ms`);
        rejectPromise(new Error(`Desktop request ${requestId} timed out after ${effectiveTimeout} ms.`));
      }, effectiveTimeout);
      this.pending.set(requestId, { resolve: resolvePromise, reject: rejectPromise, timer });
      this.socket!.write(`${JSON.stringify(request)}\n`, (error) => {
        if (error) this.failPending(requestId, error);
      });
    });
  }

  private reconnect(): Promise<void> {
    this.reconnectPromise ??= this.reconnectAfterDrop().finally(() => {
      this.reconnectPromise = null;
    });
    return this.reconnectPromise;
  }

  private async reconnectAfterDrop(): Promise<void> {
    if (this.disposed) throw new Error("Desktop supervisor bridge is already disposed.");
    if (this.socket && !this.socket.destroyed) return;
    this.prepareRuntimeDirectory();

    let spawnedPid: number | undefined;
    let connected = await this.tryConnect();
    if (!connected) {
      if (this.options.spawnSupervisorIfMissing !== false) spawnedPid = await this.spawnSupervisor();
      connected = await this.waitForSupervisor();
    }
    if (!connected) throw new Error("Desktop supervisor did not create a reachable private socket.");

    this.supervisorPid = await this.waitForPidAttestation(spawnedPid);
    await this.attestWindowsPipe(this.supervisorPid);
    this.attachProtocolHandlers();
    await this.handshake();
    await this.ensureExpectedBuild();
    await this.restoreProjectAttachment();
    this.report("running", "reconnected to the Desktop supervisor", "SUPERVISOR_RECONNECTED");
  }

  private async restoreProjectAttachment(): Promise<void> {
    if (!this.projectAttachment) return;
    const state = await this.sendRequest({
      schemaVersion: this.options.expectedSchemaVersion,
      requestId: "__reattach_state__",
      sessionId: null,
      method: "desktop.state.get",
      payload: {},
    }, this.options.handshakeTimeoutMs ?? 5_000);
    const activeProject = (state.payload as { project?: { projectId?: unknown } | null } | undefined)?.project;
    if (typeof activeProject?.projectId === "string") return;
    await this.sendRequest({
      schemaVersion: this.options.expectedSchemaVersion,
      requestId: "__reattach_project__",
      sessionId: null,
      method: "project.open",
      payload: { path: this.projectAttachment.path },
    }, 30_000);
  }

  private rememberProjectAttachment(
    request: Record<string, unknown>,
    response: Record<string, unknown>,
  ): void {
    if (response.ok !== true) return;
    if (request.method === "project.close") {
      this.projectAttachment = null;
      return;
    }
    const project = (response.payload as { project?: { path?: unknown } | null } | undefined)?.project;
    if (typeof project?.path === "string" && isAbsolute(project.path)) {
      this.projectAttachment = { path: project.path };
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const closing = new Error("Desktop supervisor bridge is closing; the request was not replayed.");
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(closing);
    }
    this.pending.clear();
    this.lines?.close();
    this.lines = null;
    const socket = this.socket;
    const windowsPipeProxy = this.windowsPipeProxy;
    this.socket = null;
    if (socket && !socket.destroyed) {
      await new Promise<void>((resolvePromise) => {
        const timer = setTimeout(() => {
          socket.destroy();
          resolvePromise();
        }, 500);
        socket.once("close", () => {
          clearTimeout(timer);
          resolvePromise();
        });
        socket.end();
      });
    }
    if (windowsPipeProxy?.exitCode === null && windowsPipeProxy.signalCode === null) windowsPipeProxy.kill();
    this.windowsPipeProxy = null;
    this.windowsPipeServerPid = undefined;
    this.report("shutdown", "client detached; persistent supervisor left running");
  }

  private prepareRuntimeDirectory(): void {
    if (!existsSync(this.runtimeDirectory)) {
      mkdirSync(this.runtimeDirectory, { recursive: true, mode: 0o700 });
    }
    if (lstatSync(this.runtimeDirectory).isSymbolicLink() || !lstatSync(this.runtimeDirectory).isDirectory()) {
      throw new Error("Desktop supervisor runtime directory must be a non-symbolic-link directory.");
    }
    if (!currentUserOwns(this.runtimeDirectory)) {
      throw new Error("Desktop supervisor runtime directory must be owned by the current user.");
    }
    if (process.platform !== "win32") {
      chmodSync(this.runtimeDirectory, 0o700);
    }
  }

  private validateSocketBoundary(): void {
    if (process.platform === "win32") return;
    const socket = lstatSync(this.socketPath);
    if (!socket.isSocket() || socket.isSymbolicLink()) {
      throw new Error("Desktop supervisor endpoint must be a Unix socket, never a symlink or regular file.");
    }
    if (!currentUserOwns(this.socketPath) || (socket.mode & 0o077) !== 0) {
      throw new Error("Desktop supervisor socket must be private and owned by the current user.");
    }
  }

  private windowsPipeHelper(): string {
    const executable = this.options.windowsPipeAttestationExecutable
      ?? join(dirname(this.options.args[0] ?? resolve("dist", "cli.js")), "desktop", "qdevbot-windows-sandbox-host.exe");
    const attestationPath = `${executable}.attestation.json`;
    const executableInfo = lstatSync(executable);
    const attestationInfo = lstatSync(attestationPath);
    if (
      executableInfo.isSymbolicLink() || !executableInfo.isFile()
      || attestationInfo.isSymbolicLink() || !attestationInfo.isFile() || attestationInfo.size > 4096
    ) throw new Error("Desktop supervisor named-pipe proxy is missing or unsafe.");
    const attestation = JSON.parse(readFileSync(attestationPath, "utf8")) as {
      executableSha256?: unknown;
      providerId?: unknown;
    };
    const executableSha256 = createHash("sha256").update(readFileSync(executable)).digest("hex");
    if (
      attestation.providerId !== "qdevbot.windows-appcontainer-job"
      || attestation.executableSha256 !== executableSha256
    ) throw new Error("Desktop supervisor named-pipe proxy identity is invalid.");
    return executable;
  }

  private connectWindowsPipe(timeoutMs: number): Promise<boolean> {
    const executable = this.windowsPipeHelper();
    const child = spawn(executable, [
      "--proxy-pipe",
      "--pipe-name", this.socketPath,
      "--key-path", this.pipeKeyPath,
      "--connect-timeout-ms", String(timeoutMs),
    ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    // Windows hosted runners can spend several seconds just launching and
    // attesting the signed helper under Defender load; keep the pipe-connect
    // budget strict, but do not kill the proxy before it can report evidence.
    const attestationTimeoutMs = Math.max(timeoutMs + 3_000, 30_000);
    return new Promise<boolean>((resolvePromise, rejectPromise) => {
      let diagnostic = "";
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        rejectPromise(new Error("Desktop supervisor named-pipe proxy timed out before attestation."));
      }, attestationTimeoutMs);
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill();
        rejectPromise(error);
      };
      const onError = (error: Error): void => fail(error);
      const onExit = (code: number | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code === 2) resolvePromise(false);
        else rejectPromise(new Error(`Desktop supervisor named-pipe proxy failed before attestation${diagnostic ? `: ${diagnostic.trim().slice(0, 500)}` : "."}`));
      };
      child.once("error", onError);
      child.once("exit", onExit);
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (settled) {
          this.report("running", chunk.trim().slice(0, 500));
          return;
        }
        diagnostic += chunk;
        if (diagnostic.length > 4096) {
          fail(new Error("Desktop supervisor named-pipe proxy returned oversized attestation evidence."));
          return;
        }
        const newline = diagnostic.indexOf("\n");
        if (newline < 0) return;
        let result: { serverPid?: unknown; privateAcl?: unknown };
        try {
          result = JSON.parse(diagnostic.slice(0, newline).trim()) as typeof result;
        } catch {
          fail(new Error("Desktop supervisor named-pipe proxy returned invalid attestation evidence."));
          return;
        }
        if (!Number.isSafeInteger(result.serverPid) || Number(result.serverPid) < 1 || result.privateAcl !== true) {
          fail(new Error("Desktop supervisor named-pipe kernel boundary is not attested."));
          return;
        }
        settled = true;
        clearTimeout(timer);
        child.removeListener("error", onError);
        child.removeListener("exit", onExit);
        const transport = Duplex.from({ readable: child.stdout, writable: child.stdin });
        this.windowsPipeProxy = child;
        this.windowsPipeServerPid = Number(result.serverPid);
        this.socket = transport;
        child.once("exit", (code) => {
          if (this.windowsPipeProxy === child) this.windowsPipeProxy = null;
          if (!transport.destroyed) {
            transport.destroy(code === 0 || code === null
              ? undefined
              : new Error(`Desktop supervisor named-pipe proxy exited with code ${code}.`));
          }
        });
        resolvePromise(true);
      });
    });
  }

  private async tryConnect(connectTimeoutMs = 250): Promise<boolean> {
    if (process.platform === "win32") return this.connectWindowsPipe(connectTimeoutMs);
    if (!existsSync(this.socketPath)) return false;
    this.validateSocketBoundary();
    try {
      this.socket = await new Promise<Socket>((resolvePromise, rejectPromise) => {
        const socket = createConnection(this.socketPath);
        socket.once("connect", () => resolvePromise(socket));
        socket.once("error", rejectPromise);
      });
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ECONNREFUSED" || code === "ENOENT") return false;
      throw error;
    }
  }

  private async spawnSupervisor(): Promise<number> {
    const child = spawn(this.options.command, this.options.args, {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        ...this.options.environment,
        // Code OSS extension hosts run inside Electron. Re-spawning their
        // process.execPath must explicitly select Electron's Node entrypoint;
        // otherwise the helper starts as an app process and never executes
        // the bundled supervisor CLI.
        ELECTRON_RUN_AS_NODE: "1",
        QDEVBOT_DESKTOP_RUNTIME_DIRECTORY: this.runtimeDirectory,
        ...(this.options.expectedBuildId
          ? { QDEVBOT_DESKTOP_BUILD_ID: this.options.expectedBuildId }
          : {}),
      },
    });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error("Timed out while spawning the Desktop supervisor.")), 2_000);
      child.once("spawn", () => {
        clearTimeout(timer);
        resolvePromise();
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        rejectPromise(error);
      });
    });
    if (child.pid === undefined) throw new Error("Desktop supervisor spawned without a process identity.");
    this.supervisorPid = child.pid;
    child.unref();
    return child.pid;
  }

  private async waitForSupervisor(): Promise<boolean> {
    if (process.platform === "win32") {
      return connectWindowsSupervisorWithRetries({
        timeoutMs: this.startupTimeoutMs(),
        connect: (timeoutMs) => this.tryConnect(timeoutMs),
      });
    }
    const deadline = Date.now() + this.startupTimeoutMs();
    while (Date.now() < deadline) {
      try {
        if (await this.tryConnect()) return true;
      } catch (error) {
        const stillInitializing = error instanceof Error
          && error.message === "Desktop supervisor socket must be private and owned by the current user.";
        if (!stillInitializing) throw error;
      }
      await delay(50);
    }
    return false;
  }

  private readAndValidatePid(): number {
    if (!existsSync(this.pidPath)) throw new Error("Desktop supervisor PID attestation is missing.");
    const info = lstatSync(this.pidPath);
    if (
      info.isSymbolicLink() || !info.isFile() || info.size > 32 || !currentUserOwns(this.pidPath) ||
      (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    ) {
      throw new Error("Desktop supervisor PID attestation is not a private regular file owned by the current user.");
    }
    const pid = Number.parseInt(readFileSync(this.pidPath, "utf8").trim(), 10);
    if (!Number.isInteger(pid) || pid < 1) throw new Error("Desktop supervisor PID attestation is invalid.");
    try {
      process.kill(pid, 0);
    } catch {
      throw new Error("Desktop supervisor PID attestation does not identify a live process.");
    }
    return pid;
  }

  private async waitForPidAttestation(expectedPid?: number): Promise<number> {
    const deadline = Date.now() + this.startupTimeoutMs();
    let transientError: Error | undefined;
    while (Date.now() < deadline) {
      try {
        const pid = this.readAndValidatePid();
        if (expectedPid === undefined || pid === expectedPid) return pid;
        transientError = new Error("Desktop supervisor PID attestation does not identify the process just spawned.");
      } catch (error) {
        const candidate = error instanceof Error ? error : new Error(String(error));
        const retryable = (error as NodeJS.ErrnoException)?.code === "ENOENT"
          || candidate.message === "Desktop supervisor PID attestation is missing."
          || candidate.message === "Desktop supervisor PID attestation does not identify a live process.";
        if (!retryable) throw error;
        transientError = candidate;
      }
      await delay(20);
    }
    throw transientError ?? new Error("Desktop supervisor PID attestation is missing.");
  }

  private startupTimeoutMs(): number {
    return this.options.startupTimeoutMs
      ?? (process.platform === "win32"
        ? DEFAULT_WINDOWS_SUPERVISOR_STARTUP_TIMEOUT_MS
        : DEFAULT_SUPERVISOR_STARTUP_TIMEOUT_MS);
  }

  private async attestWindowsPipe(expectedServerPid: number): Promise<void> {
    if (process.platform !== "win32") return;
    if (!this.socket || this.socket.destroyed || this.windowsPipeServerPid !== expectedServerPid) {
      throw new Error("Desktop supervisor named-pipe proxy is not bound to the attested supervisor PID.");
    }
  }

  private async handshake(): Promise<void> {
    const response = await this.request({
      schemaVersion: this.options.expectedSchemaVersion,
      requestId: "__handshake__",
      sessionId: null,
      method: "project.recent.list",
      payload: {},
    }, this.options.handshakeTimeoutMs ?? 5_000);
    if (response.schemaVersion !== this.options.expectedSchemaVersion) {
      throw new Error(
        `schema mismatch: host expects ${this.options.expectedSchemaVersion}, supervisor answered ${String(response.schemaVersion)}`,
      );
    }
  }

  private attachProtocolHandlers(): void {
    const socket = this.socket!;
    this.lines = createInterface({ input: socket, crlfDelay: Infinity, terminal: false });
    this.lines.on("line", (line) => this.dispatch(line));
    socket.on("error", (error) => this.report("running", error.message));
    socket.on("close", () => this.onSocketClosed(socket));
  }

  private readBuildIdentity(): { buildId: string; pid: number } | null {
    if (!existsSync(this.buildPath)) return null;
    const info = lstatSync(this.buildPath);
    if (
      info.isSymbolicLink() || !info.isFile() || info.size > 1024 || !currentUserOwns(this.buildPath) ||
      (process.platform !== "win32" && (info.mode & 0o077) !== 0)
    ) {
      throw new Error("Desktop supervisor build identity is not a private regular file owned by the current user.");
    }
    const record = JSON.parse(readFileSync(this.buildPath, "utf8")) as {
      schemaVersion?: unknown;
      buildId?: unknown;
      pid?: unknown;
    };
    if (
      record.schemaVersion !== 1
      || typeof record.buildId !== "string"
      || !/^[a-f0-9]{64}$/.test(record.buildId)
      || !Number.isSafeInteger(record.pid)
      || Number(record.pid) < 1
    ) {
      throw new Error("Desktop supervisor build identity is invalid.");
    }
    return { buildId: record.buildId, pid: Number(record.pid) };
  }

  private async ensureExpectedBuild(): Promise<void> {
    const expected = this.options.expectedBuildId;
    if (!expected) return;
    const current = this.readBuildIdentity();
    if (current?.buildId === expected && current.pid === this.supervisorPid) return;

    const state = await this.request({
      schemaVersion: this.options.expectedSchemaVersion,
      requestId: "__build_state__",
      sessionId: null,
      method: "desktop.state.get",
      payload: {},
    }, this.options.handshakeTimeoutMs ?? 5_000);
    const payload = state.payload as {
      project?: { projectId?: unknown } | null;
      runtime?: { controlExperimentId?: unknown };
    } | undefined;
    if (typeof payload?.runtime?.controlExperimentId === "string") {
      this.report("running", "A newer QDevBot backend is installed; the active Experiment remains on its original supervised backend until it is stopped and the app is reopened.");
      return;
    }

    if (typeof payload?.project?.projectId === "string") {
      const closed = await this.request({
        schemaVersion: this.options.expectedSchemaVersion,
        requestId: "__build_project_close__",
        sessionId: null,
        method: "project.close",
        payload: { projectId: payload.project.projectId },
      }, 30_000);
      if (closed.ok !== true) throw new Error("The old Desktop supervisor could not close its idle Project before upgrade.");
    }
    await this.restartSupervisorForBuild(expected);
  }

  private async restartSupervisorForBuild(expectedBuildId: string): Promise<void> {
    const stalePid = this.readAndValidatePid();
    // Ask the idle supervisor to close itself over the authenticated
    // connection, then wait until it has exited and removed its endpoint
    // files. An older supervisor that does not know the shutdown method is
    // the only case that still gets a signal; on Windows that is a hard kill,
    // so the files it provably owned are removed here instead.
    const shutdown = await this.sendRequest({
      schemaVersion: this.options.expectedSchemaVersion,
      requestId: "__build_shutdown__",
      sessionId: null,
      method: DESKTOP_SUPERVISOR_SHUTDOWN_METHOD,
      payload: {},
    }, 30_000).catch((error: Error) => ({ ok: false, error: { code: "TRANSPORT", message: error.message } }));
    const socket = this.socket;
    this.lines?.close();
    this.lines = null;
    this.socket = null;
    if (socket && !socket.destroyed) socket.destroy();
    const refusal = shutdown.ok === true ? null : (shutdown.error as { code?: unknown; message?: unknown } | undefined);
    // A supervisor that predates the shutdown request answers "Unknown
    // Desktop method" either from its protocol layer, which never admits the
    // name (INVALID_REQUEST), or from its adapter once the protocol layer
    // let the name through (METHOD_NOT_FOUND). Any other refusal is the
    // supervisor declining, and it stays.
    const predatesShutdown = refusal?.code === "INVALID_REQUEST" || refusal?.code === "METHOD_NOT_FOUND";
    if (refusal && !predatesShutdown) {
      throw new Error(`The old Desktop supervisor refused to close for the application upgrade: ${String(refusal.message ?? refusal.code)}`);
    }
    if (refusal) process.kill(stalePid, "SIGTERM");

    // The same budget Electron main's Quit gives the supervisor to finish
    // closing (patch 0014, 30 s): the supervisor disposes the same Project
    // server and removes the same files whichever side asked.
    if (!await this.waitForSupervisorExit(stalePid, 30_000)) {
      throw new Error("The old Desktop supervisor did not stop for the application upgrade.");
    }
    if (refusal) this.removeEndpointFilesOwnedBy(stalePid);
    const residue = this.supervisorEndpointResidue();
    if (residue.length > 0) {
      throw new Error(`The old Desktop supervisor stopped but left ${residue.join(", ")} behind.`);
    }

    const spawnedPid = this.options.spawnSupervisorIfMissing !== false
      ? await this.spawnSupervisor()
      : undefined;
    const connected = await this.waitForSupervisor();
    if (!connected) throw new Error("The updated Desktop supervisor did not create a reachable private endpoint.");
    this.supervisorPid = await this.waitForPidAttestation(spawnedPid);
    await this.attestWindowsPipe(this.supervisorPid);
    this.attachProtocolHandlers();
    await this.handshake();
    const current = this.readBuildIdentity();
    if (current?.buildId !== expectedBuildId || current.pid !== this.supervisorPid) {
      throw new Error("The restarted Desktop supervisor does not match the installed application build.");
    }
    this.report("running", "updated the idle Desktop supervisor to the installed application build");
  }

  private async waitForSupervisorExit(pid: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        process.kill(pid, 0);
      } catch {
        return true;
      }
      await delay(50);
    }
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  }

  /** The endpoint files a supervisor writes into the runtime directory and
   * removes when it closes itself. Anything listed here after an exit is a
   * stale attestation the next launch would trip over. */
  private supervisorEndpointResidue(): string[] {
    const left: string[] = [];
    if (existsSync(this.pidPath)) left.push("PID attestation");
    if (existsSync(this.buildPath)) left.push("build identity");
    if (process.platform === "win32") {
      if (existsSync(this.pipeKeyPath)) left.push("pipe key");
    } else if (existsSync(this.socketPath)) {
      left.push("socket");
    }
    return left;
  }

  /** Remove the endpoint files that record `pid` as their writer. Files that
   * name another process are left alone: they belong to a supervisor this
   * bridge did not stop. Used only after a signal-terminated (pre-shutdown-RPC)
   * supervisor, which never runs its own cleanup. */
  private removeEndpointFilesOwnedBy(pid: number): void {
    const regularFile = (path: string): boolean => existsSync(path) && !lstatSync(path).isSymbolicLink() && lstatSync(path).isFile();
    if (regularFile(this.pidPath) && Number.parseInt(readFileSync(this.pidPath, "utf8").trim(), 10) === pid) unlinkSync(this.pidPath);
    if (regularFile(this.buildPath)) {
      try {
        const record = JSON.parse(readFileSync(this.buildPath, "utf8")) as { pid?: unknown };
        if (record.pid === pid) unlinkSync(this.buildPath);
      } catch {
        // An unreadable build identity is not evidence of ownership; leave it.
      }
    }
    if (process.platform === "win32") {
      if (regularFile(this.pipeKeyPath) && readFileSync(this.pipeKeyPath, "utf8").split("\n", 3)[1] === String(pid)) unlinkSync(this.pipeKeyPath);
    } else if (existsSync(this.socketPath) && lstatSync(this.socketPath).isSocket()) {
      // A Unix socket carries no writer identity; the PID file that named this
      // supervisor was the proof, and the listener is gone with the process.
      unlinkSync(this.socketPath);
    }
  }

  private dispatch(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      this.report("running", `non-protocol output on supervisor socket: ${trimmed.slice(0, 200)}`);
      return;
    }
    if (typeof message.eventType === "string") {
      this.options.onEvent(message);
      return;
    }
    if (typeof message.ok === "boolean" && typeof message.requestId === "string") {
      const pending = this.pending.get(message.requestId);
      if (pending) {
        this.pending.delete(message.requestId);
        clearTimeout(pending.timer);
        pending.resolve(message);
      }
      return;
    }
    this.report("running", `unrecognized supervisor protocol message: ${trimmed.slice(0, 200)}`);
  }

  private failPending(requestId: string, error: Error): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    pending.reject(error);
    this.report("running", `socket write failed for ${requestId}: ${error.message}`);
  }

  private onSocketClosed(socket: Duplex): void {
    if (this.socket !== socket) return;
    const wasDisposed = this.disposed;
    this.socket = null;
    const windowsPipeProxy = this.windowsPipeProxy;
    this.windowsPipeProxy = null;
    this.windowsPipeServerPid = undefined;
    if (windowsPipeProxy?.exitCode === null && windowsPipeProxy.signalCode === null) windowsPipeProxy.kill();
    this.lines?.close();
    this.lines = null;
    if (!wasDisposed) {
      const ambiguous = new Error("Desktop supervisor connection closed; in-flight requests were not replayed.");
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(ambiguous);
      }
      this.pending.clear();
      this.report("running", ambiguous.message, "SUPERVISOR_DISCONNECTED");
    }
  }

  private report(
    phase: BridgeDiagnostics["phase"],
    detail?: string,
    code?: BridgeDiagnostics["code"],
  ): void {
    this.options.onDiagnostics({
      phase,
      ...(code ? { code } : {}),
      exitCode: null,
      exitSignal: null,
      stderrTail: [],
      detail,
    });
  }
}
