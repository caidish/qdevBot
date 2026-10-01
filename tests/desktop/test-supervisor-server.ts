import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { createConnection } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Duplex, Writable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
  type DesktopRequest,
  type DesktopResponse,
} from "../../src/desktop/contract.js";
import { startDesktopSupervisorServer } from "../../src/desktop/supervisor-server.js";
import { DesktopConfigService } from "../../src/desktop/config-service.js";
import type { DesktopRuntimeDriver } from "../../src/desktop/lifecycle-supervisor.js";
import { expectPrivateMode } from "./posix-support.js";

const roots: string[] = [];

function request(requestId: string): DesktopRequest {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId,
    sessionId: null,
    method: "project.recent.list",
    payload: {},
  };
}

function projectRequest(
  requestId: string,
  method: "project.create" | "project.recent.list",
  payload: Record<string, unknown>,
): DesktopRequest {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId,
    sessionId: null,
    method,
    payload,
  } as DesktopRequest;
}

async function connect(path: string, pipeKeyPath?: string): Promise<Duplex> {
  if (process.platform === "win32") {
    if (!pipeKeyPath) throw new Error("Windows supervisor test requires the private pipe key.");
    const child = spawn(resolve("dist/desktop/qdevbot-windows-sandbox-host.exe"), [
      "--proxy-pipe",
      "--pipe-name", path,
      "--key-path", pipeKeyPath,
      "--connect-timeout-ms", "5000",
    ], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      let buffered = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        buffered += chunk;
        const newline = buffered.indexOf("\n");
        if (newline < 0) return;
        try {
          const evidence = JSON.parse(buffered.slice(0, newline)) as { serverPid?: unknown; privateAcl?: unknown };
          if (evidence.serverPid !== process.pid || evidence.privateAcl !== true) {
            throw new Error("Windows named-pipe proxy attestation did not match the test supervisor.");
          }
          resolvePromise();
        } catch (error) {
          rejectPromise(error);
        }
      });
      child.once("error", rejectPromise);
      child.once("exit", (code) => rejectPromise(new Error(`Windows named-pipe proxy exited before attestation (${code}).`)));
    });
    const connection = new Duplex({
      read() {
        child.stdout.resume();
      },
      write(chunk, encoding, callback) {
        child.stdin.write(chunk, encoding, callback);
      },
      final(callback) {
        child.stdin.end(callback);
      },
      destroy(error, callback) {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const finish = (terminalError: Error | null) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          callback(terminalError);
        };
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        if (child.exitCode !== null || child.signalCode !== null) {
          queueMicrotask(() => finish(error));
          return;
        }
        child.once("exit", () => finish(error));
        child.kill();
        timer = setTimeout(() => {
          child.kill("SIGKILL");
          finish(error ?? new Error("Windows named-pipe proxy did not exit after disconnect."));
        }, 5_000);
      },
    });
    child.stdout.on("data", (chunk: Buffer) => {
      if (!connection.push(chunk)) child.stdout.pause();
    });
    child.stdout.once("end", () => connection.push(null));
    child.stdout.once("error", (error) => connection.destroy(error));
    child.stdin.once("error", (error) => connection.destroy(error));
    child.once("error", (error) => connection.destroy(error));
    child.once("exit", (code) => {
      if (!connection.destroyed && code !== 0) {
        connection.destroy(new Error(`Windows named-pipe proxy exited with code ${String(code)}.`));
      }
    });
    return connection;
  }
  return await new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function exchange(socket: Duplex, envelope: unknown): Promise<DesktopResponse | DesktopEvent> {
  const lines = createInterface({ input: socket, crlfDelay: Infinity, terminal: false });
  const result = new Promise<DesktopResponse | DesktopEvent>((resolve) => {
    lines.once("line", (line) => resolve(JSON.parse(line) as DesktopResponse | DesktopEvent));
  });
  socket.write(`${typeof envelope === "string" ? envelope : JSON.stringify(envelope)}\n`);
  const message = await result;
  lines.close();
  return message;
}

async function exchangeResponse(socket: Duplex, envelope: unknown, requestId: string): Promise<DesktopResponse> {
  const lines = createInterface({ input: socket, crlfDelay: Infinity, terminal: false });
  const result = new Promise<DesktopResponse>((resolve) => {
    lines.on("line", (line) => {
      const message = JSON.parse(line) as DesktopResponse | DesktopEvent;
      if ("requestId" in message && message.requestId === requestId) resolve(message);
    });
  });
  socket.write(`${JSON.stringify(envelope)}\n`);
  const message = await result;
  lines.close();
  return message;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Desktop supervisor socket server", () => {
  it("shuts down the idle supervisor only after returning a successful response", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-quit-"));
    roots.push(runtimeDirectory);
    let shutdownChecks = 0;
    let disposals = 0;
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => ({
        async handle(value) {
          return {
            schemaVersion: DESKTOP_SCHEMA_VERSION,
            requestId: value.requestId,
            sessionId: value.sessionId,
            ok: true,
            payload: { projects: [] },
          } as unknown as DesktopResponse;
        },
        async shutdownIfIdle() {
          shutdownChecks += 1;
        },
        async dispose() {
          disposals += 1;
        },
      }),
    });

    const socket = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
    expect(await exchangeResponse(socket, {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "shutdown",
      sessionId: null,
      method: "desktop.supervisor.shutdown",
      payload: {},
    }, "shutdown")).toMatchObject({ ok: true, payload: { shutdown: true } });
    await supervisor.closed;

    expect(shutdownChecks).toBe(1);
    expect(disposals).toBe(1);
    expect(existsSync(supervisor.socketPath)).toBe(false);
    expect(existsSync(supervisor.pidPath)).toBe(false);
    if (process.platform === "win32") {
      expect(supervisor.pipeKeyPath).toBeTruthy();
      expect(existsSync(supervisor.pipeKeyPath!)).toBe(false);
    }
    socket.destroy();
  });

  it("disconnects the peer that requested shutdown only after disposal and endpoint cleanup have finished", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-quit-ack-"));
    roots.push(runtimeDirectory);
    let releaseDisposal!: () => void;
    const disposalGate = new Promise<void>((resolvePromise) => { releaseDisposal = resolvePromise; });
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      buildId: "b".repeat(64),
      createAdapter: () => ({
        async handle(value) {
          return {
            schemaVersion: DESKTOP_SCHEMA_VERSION,
            requestId: value.requestId,
            sessionId: value.sessionId,
            ok: true,
            payload: { projects: [] },
          } as unknown as DesktopResponse;
        },
        async shutdownIfIdle() {},
        async dispose() {
          await disposalGate;
        },
      }),
    });

    const socket = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
    // What the peer can see at the moment the supervisor drops its connection
    // (end of input, or close through the Windows proxy): the supervisor's
    // endpoint files must already be gone by then.
    const filesAtClose = new Promise<{ pid: boolean; build: boolean; key: boolean | null }>((resolvePromise) => {
      const snapshot = () => resolvePromise({
        pid: existsSync(supervisor.pidPath),
        build: existsSync(supervisor.buildPath),
        key: process.platform === "win32" ? existsSync(supervisor.pipeKeyPath!) : null,
      });
      socket.once("end", snapshot);
      socket.once("close", snapshot);
    });
    let peerClosed = false;
    void filesAtClose.then(() => { peerClosed = true; });
    expect(await exchangeResponse(socket, {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "shutdown",
      sessionId: null,
      method: "desktop.supervisor.shutdown",
      payload: {},
    }, "shutdown")).toMatchObject({ ok: true, payload: { shutdown: true } });
    // The readline helper pauses the stream when it closes; keep reading so
    // the end of input can be observed.
    socket.resume();

    // Disposal is still pending: the response is out, the files are still
    // there, and the peer is still attached.
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 100));
    expect(peerClosed).toBe(false);
    expect(existsSync(supervisor.pidPath)).toBe(true);
    expect(existsSync(supervisor.buildPath)).toBe(true);

    releaseDisposal();
    await supervisor.closed;
    expect(await filesAtClose).toEqual({
      pid: false,
      build: false,
      key: process.platform === "win32" ? false : null,
    });
    socket.destroy();
  });

  it("keeps the supervisor running when an active control owner blocks full quit", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-busy-"));
    roots.push(runtimeDirectory);
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => ({
        async handle(value) {
          return {
            schemaVersion: DESKTOP_SCHEMA_VERSION,
            requestId: value.requestId,
            sessionId: value.sessionId,
            ok: true,
            payload: { projects: [] },
          } as unknown as DesktopResponse;
        },
        async shutdownIfIdle() {
          throw new Error("An active control Experiment still owns the runtime.");
        },
      }),
    });
    try {
      const socket = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
      expect(await exchangeResponse(socket, {
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        requestId: "shutdown-busy",
        sessionId: null,
        method: "desktop.supervisor.shutdown",
        payload: {},
      }, "shutdown-busy")).toMatchObject({
        ok: false,
        error: { code: "SUPERVISOR_BUSY", recoverable: true },
      });
      expect(await exchange(socket, request("still-running"))).toMatchObject({
        requestId: "still-running",
        ok: true,
      });
      socket.destroy();
    } finally {
      await supervisor.close();
    }
  });

  it.skipIf(process.platform !== "win32")(
    "refuses an unauthenticated Windows pipe peer before any handler, including shutdown, and never broadcasts to it",
    async () => {
      const runtimeDirectory = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-unauth-"));
      roots.push(runtimeDirectory);
      let handled = 0;
      let shutdownChecks = 0;
      let emit!: (event: DesktopEvent) => void;
      const errors: string[] = [];
      const supervisor = await startDesktopSupervisorServer({
        runtimeDirectory,
        errorOutput: new Writable({
          write(chunk: Buffer, _encoding, callback) {
            errors.push(chunk.toString("utf8"));
            callback();
          },
        }),
        createAdapter: (sink) => {
          emit = sink;
          return {
            async handle(value) {
              handled += 1;
              return {
                schemaVersion: DESKTOP_SCHEMA_VERSION,
                requestId: value.requestId,
                sessionId: value.sessionId,
                ok: true,
                payload: { projects: [] },
              } as unknown as DesktopResponse;
            },
            async shutdownIfIdle() {
              shutdownChecks += 1;
            },
          };
        },
      });
      try {
        const authenticated = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
        const authenticatedLines = createInterface({ input: authenticated, crlfDelay: Infinity, terminal: false });
        const firstBroadcast = new Promise<DesktopEvent>((resolvePromise) => {
          authenticatedLines.once("line", (line) => resolvePromise(JSON.parse(line) as DesktopEvent));
        });

        // A raw peer that knows only the pipe name: no proxy, no key.
        const raw = createConnection(supervisor.socketPath);
        await new Promise<void>((resolvePromise, rejectPromise) => {
          raw.once("connect", () => resolvePromise());
          raw.once("error", rejectPromise);
        });
        const rawReceived: Buffer[] = [];
        raw.on("data", (chunk: Buffer) => rawReceived.push(chunk));
        const rawClosed = new Promise<void>((resolvePromise) => raw.once("close", () => resolvePromise()));
        raw.on("error", () => {});

        emit({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          eventId: "event-unauth-1",
          requestId: null,
          sessionId: null,
          projectId: null,
          experimentId: null,
          eventType: "agent.turn.started",
          occurredAt: new Date().toISOString(),
          payload: {},
        } as DesktopEvent);
        expect(await firstBroadcast).toMatchObject({ eventType: "agent.turn.started" });
        authenticatedLines.close();

        // Protocol bytes instead of key evidence: the peer is dropped without
        // any handler running and without a response line.
        raw.write(`${JSON.stringify({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: "unauth-shutdown",
          sessionId: null,
          method: "desktop.supervisor.shutdown",
          payload: {},
        })}\n`);
        await rawClosed;

        expect(Buffer.concat(rawReceived).length).toBe(0);
        expect(handled).toBe(0);
        expect(shutdownChecks).toBe(0);
        expect(errors.join("")).toMatch(/authentication identity is invalid/i);
        expect(existsSync(supervisor.pipeKeyPath!)).toBe(true);
        expect(await exchange(authenticated, request("still-serving"))).toMatchObject({ requestId: "still-serving", ok: true });
        expect(handled).toBe(1);
        authenticated.destroy();
      } finally {
        await supervisor.close();
      }
    },
  );

  it("settles every close() caller only after disposal and endpoint cleanup have finished", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-close-wait-"));
    roots.push(runtimeDirectory);
    let releaseDisposal!: () => void;
    const disposalGate = new Promise<void>((resolvePromise) => { releaseDisposal = resolvePromise; });
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => ({
        async handle(value) {
          return {
            schemaVersion: DESKTOP_SCHEMA_VERSION,
            requestId: value.requestId,
            sessionId: value.sessionId,
            ok: true,
            payload: { projects: [] },
          } as unknown as DesktopResponse;
        },
        async dispose() {
          await disposalGate;
        },
      }),
    });

    const settled: string[] = [];
    const first = supervisor.close().then(() => settled.push("first"));
    const second = supervisor.close().then(() => settled.push("second"));
    const closedSignal = supervisor.closed.then(() => settled.push("closed"));
    // Give both callers every chance to return early; none may while disposal is pending.
    await new Promise<void>((resolvePromise) => setImmediate(resolvePromise));
    await new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 50));
    expect(settled).toEqual([]);
    expect(existsSync(supervisor.pidPath)).toBe(true);
    if (process.platform === "win32") expect(existsSync(supervisor.pipeKeyPath!)).toBe(true);

    releaseDisposal();
    await Promise.all([first, second, closedSignal]);
    expect(settled.sort()).toEqual(["closed", "first", "second"]);
    expect(existsSync(supervisor.pidPath)).toBe(false);
    if (process.platform === "win32") expect(existsSync(supervisor.pipeKeyPath!)).toBe(false);
    else expect(existsSync(supervisor.socketPath)).toBe(false);
  });

  it("removes its endpoint files even when adapter disposal fails, and reports the failure to close() and closed", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-close-fail-"));
    roots.push(runtimeDirectory);
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      buildId: "a".repeat(64),
      createAdapter: () => ({
        async handle(value) {
          return {
            schemaVersion: DESKTOP_SCHEMA_VERSION,
            requestId: value.requestId,
            sessionId: value.sessionId,
            ok: true,
            payload: { projects: [] },
          } as unknown as DesktopResponse;
        },
        async dispose() {
          throw new Error("Project server refused to stop.");
        },
      }),
    });
    const closedOutcome = supervisor.closed.then(() => "resolved", (error: Error) => error.message);

    await expect(supervisor.close()).rejects.toThrow(/refused to stop/);
    expect(await closedOutcome).toBe("Project server refused to stop.");
    expect(existsSync(supervisor.pidPath)).toBe(false);
    expect(existsSync(supervisor.buildPath)).toBe(false);
    if (process.platform === "win32") expect(existsSync(supervisor.pipeKeyPath!)).toBe(false);
    else expect(existsSync(supervisor.socketPath)).toBe(false);
  });

  it.skipIf(process.platform !== "win32")(
    "refuses a Windows pipe peer that presents well-formed evidence without the private key",
    async () => {
      const runtimeDirectory = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-wrong-key-"));
      roots.push(runtimeDirectory);
      let handled = 0;
      const errors: string[] = [];
      const supervisor = await startDesktopSupervisorServer({
        runtimeDirectory,
        errorOutput: new Writable({
          write(chunk: Buffer, _encoding, callback) {
            errors.push(chunk.toString("utf8"));
            callback();
          },
        }),
        createAdapter: () => ({
          async handle(value) {
            handled += 1;
            return {
              schemaVersion: DESKTOP_SCHEMA_VERSION,
              requestId: value.requestId,
              sessionId: value.sessionId,
              ok: true,
              payload: { projects: [] },
            } as unknown as DesktopResponse;
          },
        }),
      });
      try {
        const raw = createConnection(supervisor.socketPath);
        await new Promise<void>((resolvePromise, rejectPromise) => {
          raw.once("connect", () => resolvePromise());
          raw.once("error", rejectPromise);
        });
        const rawReceived: Buffer[] = [];
        raw.on("data", (chunk: Buffer) => rawReceived.push(chunk));
        raw.on("error", () => {});
        const rawClosed = new Promise<void>((resolvePromise) => raw.once("close", () => resolvePromise()));
        // Correct schema, correct server PID, a key the peer guessed instead of read.
        const nonce = "7".repeat(64);
        const mac = createHmac("sha256", Buffer.alloc(32, 0x42))
          .update(`qdevbot.named-pipe-auth/1\n${process.pid}\n${nonce}`)
          .digest("hex");
        raw.write(`${JSON.stringify({ schemaVersion: "qdevbot.named-pipe-auth/1", serverPid: process.pid, nonce, mac })}\n`);
        await rawClosed;
        raw.write(`${JSON.stringify(request("after-refusal"))}\n`);

        expect(Buffer.concat(rawReceived).length).toBe(0);
        expect(handled).toBe(0);
        expect(errors.join("")).toMatch(/authentication failed/i);
        expect(existsSync(supervisor.pipeKeyPath!)).toBe(true);
      } finally {
        await supervisor.close();
      }
    },
  );

  it("keeps recent Projects inside an explicitly isolated config boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-isolated-"));
    roots.push(root);
    const runtimeDirectory = join(root, "runtime");
    const configDirectory = join(root, "config");
    const projectPath = join(root, "project");
    const canonicalProjectPath = join(realpathSync(root), "project");
    mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      configService: new DesktopConfigService(configDirectory),
      createRuntimeDriver: () => ({
        getRuntimeIdentity: () => ({
          interpreter: "test-runtime",
          dependencies: [],
          endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
        }),
        startProjectServer: async () => ({ url: "http://127.0.0.1:9999/lab" }),
        stopProjectServer: async () => {},
      }) as unknown as DesktopRuntimeDriver,
    });
    try {
      const socket = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
      const created = await exchangeResponse(socket, projectRequest("create", "project.create", {
        path: projectPath,
        name: "Isolated Project",
      }), "create");
      expect(created, created.ok ? undefined : created.error.message)
        .toMatchObject({ ok: true, payload: { project: { path: canonicalProjectPath } } });
      expect(await exchangeResponse(
        socket,
        projectRequest("recent", "project.recent.list", {}),
        "recent",
      )).toMatchObject({
        ok: true,
        payload: { projects: [{ name: "Isolated Project", path: canonicalProjectPath }] },
      });
      socket.destroy();

      const recentPath = join(configDirectory, "recent-projects.json");
      expect(existsSync(recentPath)).toBe(true);
      expect(JSON.parse(readFileSync(recentPath, "utf8"))).toMatchObject([
        { name: "Isolated Project", path: canonicalProjectPath },
      ]);
    } finally {
      await supervisor.close();
    }
  });

  it("keeps one adapter alive across client disconnect and reattach", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-"));
    roots.push(runtimeDirectory);
    let adapterCreations = 0;
    let requestCount = 0;
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => {
        adapterCreations += 1;
        return {
          async handle(value) {
            requestCount += 1;
            return {
              schemaVersion: DESKTOP_SCHEMA_VERSION,
              requestId: value.requestId,
              sessionId: value.sessionId,
              ok: true,
              payload: { projects: [{ projectId: "project-1", requestCount }] },
            } as unknown as DesktopResponse;
          },
        };
      },
    });
    try {
      const first = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
      expect(await exchange(first, request("first"))).toMatchObject({
        requestId: "first",
        payload: { projects: [{ requestCount: 1 }] },
      });
      await new Promise<void>((resolveClosed) => {
        first.once("close", resolveClosed);
        first.destroy();
      });

      const second = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
      expect(await exchange(second, request("second"))).toMatchObject({
        requestId: "second",
        payload: { projects: [{ requestCount: 2 }] },
      });
      second.destroy();
      expect(adapterCreations).toBe(1);
    } finally {
      await supervisor.close();
    }
  });

  it("uses a private runtime/socket boundary and refuses a second live owner", async () => {
    // /tmp keeps the Unix socket path inside its 103-byte limit, which the
    // system temporary directory would not on macOS. Windows addresses the
    // supervisor by named pipe, where the directory length does not matter and
    // /tmp does not exist.
    const root = mkdtempSync(process.platform === "win32" ? join(tmpdir(), "qds-") : "/tmp/qds-");
    roots.push(root);
    const runtimeDirectory = join(root, "runtime");
    mkdirSync(runtimeDirectory, { mode: 0o755 });
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => ({ handle: async (value) => ({
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        requestId: value.requestId,
        sessionId: null,
        ok: true,
        payload: { projects: [] },
      }) }),
    });
    try {
      expectPrivateMode(runtimeDirectory, 0o700);
      if (process.platform === "win32") {
        expect(supervisor.pipeKeyPath).toBeTruthy();
        expectPrivateMode(supervisor.pipeKeyPath!, 0o600);
        const socket = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
        expect((await exchange(socket, request("authenticated-client"))) as DesktopResponse).toMatchObject({ ok: true });
        socket.destroy();
      } else {
        expectPrivateMode(supervisor.socketPath, 0o600);
      }
      expectPrivateMode(supervisor.pidPath, 0o600);
      await expect(startDesktopSupervisorServer({
        runtimeDirectory,
        createAdapter: () => ({ handle: async () => { throw new Error("must not construct"); } }),
      })).rejects.toThrow(/already running/i);
    } finally {
      await supervisor.close();
    }
  });

  it("returns protocol errors without terminating the persistent supervisor", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-"));
    roots.push(runtimeDirectory);
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => ({ handle: async (value) => ({
        schemaVersion: DESKTOP_SCHEMA_VERSION,
        requestId: value.requestId,
        sessionId: null,
        ok: true,
        payload: { projects: [] },
      }) }),
    });
    try {
      const socket = await connect(supervisor.socketPath, supervisor.pipeKeyPath);
      expect(await exchange(socket, "{broken")).toMatchObject({
        requestId: "__invalid__",
        ok: false,
        error: { code: "INVALID_JSON" },
      });
      expect(await exchange(socket, request("still-alive"))).toMatchObject({ requestId: "still-alive", ok: true });
      socket.destroy();
    } finally {
      await supervisor.close();
    }
  });
});
