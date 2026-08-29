import { createConnection, type Socket } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it } from "vitest";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
  type DesktopRequest,
  type DesktopResponse,
} from "../../src/desktop/contract.js";
import { startDesktopSupervisorServer } from "../../src/desktop/supervisor-server.js";
import { DesktopConfigService } from "../../src/desktop/config-service.js";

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

async function connect(path: string): Promise<Socket> {
  return await new Promise((resolve, reject) => {
    const socket = createConnection(path);
    socket.once("connect", () => resolve(socket));
    socket.once("error", reject);
  });
}

async function exchange(socket: Socket, envelope: unknown): Promise<DesktopResponse | DesktopEvent> {
  const lines = createInterface({ input: socket, crlfDelay: Infinity, terminal: false });
  const result = new Promise<DesktopResponse | DesktopEvent>((resolve) => {
    lines.once("line", (line) => resolve(JSON.parse(line) as DesktopResponse | DesktopEvent));
  });
  socket.write(`${typeof envelope === "string" ? envelope : JSON.stringify(envelope)}\n`);
  const message = await result;
  lines.close();
  return message;
}

async function exchangeResponse(socket: Socket, envelope: unknown, requestId: string): Promise<DesktopResponse> {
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

    const socket = await connect(supervisor.socketPath);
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
      const socket = await connect(supervisor.socketPath);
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
    } finally {
      await supervisor.close();
    }
  });

  it("keeps recent Projects inside an explicitly isolated config boundary", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-supervisor-isolated-"));
    roots.push(root);
    const runtimeDirectory = join(root, "runtime");
    const configDirectory = join(root, "config");
    const projectPath = join(root, "project");
    const canonicalProjectPath = realpathSync(root) + "/project";
    mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      configService: new DesktopConfigService(configDirectory),
    });
    try {
      const socket = await connect(supervisor.socketPath);
      expect(await exchangeResponse(socket, projectRequest("create", "project.create", {
        path: projectPath,
        name: "Isolated Project",
      }), "create")).toMatchObject({ ok: true, payload: { project: { path: canonicalProjectPath } } });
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
      const first = await connect(supervisor.socketPath);
      expect(await exchange(first, request("first"))).toMatchObject({
        requestId: "first",
        payload: { projects: [{ requestCount: 1 }] },
      });
      first.destroy();
      await new Promise((resolve) => first.once("close", resolve));

      const second = await connect(supervisor.socketPath);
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
    const root = mkdtempSync("/tmp/qds-");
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
      expect(statSync(runtimeDirectory).mode & 0o777).toBe(0o700);
      expect(statSync(supervisor.socketPath).mode & 0o777).toBe(0o600);
      expect(statSync(supervisor.pidPath).mode & 0o777).toBe(0o600);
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
      const socket = await connect(supervisor.socketPath);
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
