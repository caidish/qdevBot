import { createConnection, type Socket } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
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

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("Desktop supervisor socket server", () => {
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
