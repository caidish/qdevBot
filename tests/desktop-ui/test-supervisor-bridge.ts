import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopSupervisorBridge } from "../../desktop/extension/src/supervisor-bridge";
import { DESKTOP_SCHEMA_VERSION, type DesktopResponse } from "../../src/desktop/contract";
import { startDesktopSupervisorServer, type DesktopSupervisorServer } from "../../src/desktop/supervisor-server";

const roots: string[] = [];
const supervisors: DesktopSupervisorServer[] = [];
const daemonPids: number[] = [];
const CLI = resolve(__dirname, "../../dist/cli.js");

async function stopDaemon(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  process.kill(pid, "SIGKILL");
}

afterEach(async () => {
  for (const pid of daemonPids.splice(0)) await stopDaemon(pid);
  for (const supervisor of supervisors.splice(0)) await supervisor.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeBridge(runtimeDirectory: string, events: Record<string, unknown>[] = []) {
  return new DesktopSupervisorBridge({
    command: "/command/must/not/be/spawned",
    args: [],
    runtimeDirectory,
    expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
    onEvent: (event) => events.push(event),
    onDiagnostics: () => {},
  });
}

describe("Desktop persistent supervisor bridge", () => {
  it("detaches one client and reattaches another without recreating supervisor state", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-client-"));
    roots.push(runtimeDirectory);
    let requestCount = 0;
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => ({
        handle: async (request) => ({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: request.requestId,
          sessionId: null,
          ok: true,
          payload: { projects: [], requestCount: ++requestCount },
        }) as unknown as DesktopResponse,
      }),
    });
    supervisors.push(supervisor);

    const first = makeBridge(runtimeDirectory);
    await first.start();
    const daemonPid = first.pid;
    expect(daemonPid).toBe(process.pid);
    expect(statSync(supervisor.pidPath).mode & 0o777).toBe(0o600);
    expect((await first.request({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "first-client",
      sessionId: null,
      method: "project.recent.list",
      payload: {},
    })).payload).toMatchObject({ requestCount: 2 });
    await first.dispose();

    const second = makeBridge(runtimeDirectory);
    await second.start();
    expect(second.pid).toBe(daemonPid);
    expect((await second.request({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "second-client",
      sessionId: null,
      method: "project.recent.list",
      payload: {},
    })).payload).toMatchObject({ requestCount: 4 });
    await second.dispose();
  });

  it("receives supervisor events and never terminates the owner when the window transport closes", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-client-"));
    roots.push(runtimeDirectory);
    let emit!: (event: any) => void;
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: (sink) => {
        emit = sink;
        return {
          handle: async (request) => ({
            schemaVersion: DESKTOP_SCHEMA_VERSION,
            requestId: request.requestId,
            sessionId: null,
            ok: true,
            payload: { projects: [] },
          }) as DesktopResponse,
        };
      },
    });
    supervisors.push(supervisor);
    const events: Record<string, unknown>[] = [];
    const bridge = makeBridge(runtimeDirectory, events);
    await bridge.start();

    emit({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      eventId: "event-1",
      requestId: null,
      sessionId: null,
      projectId: null,
      experimentId: null,
      eventType: "agent.turn.started",
      occurredAt: new Date().toISOString(),
      payload: {},
    });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    await bridge.dispose();

    expect(bridge.isRunning).toBe(false);
    expect(() => process.kill(bridge.pid!, 0)).not.toThrow();
    const reattached = makeBridge(runtimeDirectory);
    await reattached.start();
    expect(reattached.isRunning).toBe(true);
    await reattached.dispose();
  });

  it("rejects a non-socket endpoint instead of connecting to an attacker-controlled file", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-client-"));
    roots.push(runtimeDirectory);
    writeFileSync(join(runtimeDirectory, "qdevbot-desktop.sock"), "not a socket", { mode: 0o600 });
    const bridge = makeBridge(runtimeDirectory);
    await expect(bridge.start()).rejects.toThrow(/must be a Unix socket/i);
  });

  it("spawns the real CLI daemon once and leaves it alive for a new window to reattach", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-client-"));
    roots.push(runtimeDirectory);
    const environment = { HOME: runtimeDirectory };
    const first = new DesktopSupervisorBridge({
      command: process.execPath,
      args: [CLI, "--mode", "desktop-supervisor"],
      runtimeDirectory,
      environment,
      expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
      onEvent: () => {},
      onDiagnostics: () => {},
    });
    await first.start();
    const pid = first.pid!;
    daemonPids.push(pid);
    expect(pid).not.toBe(process.pid);
    await first.dispose();
    expect(() => process.kill(pid, 0)).not.toThrow();

    const second = new DesktopSupervisorBridge({
      command: "/must/not/spawn/while/daemon/is/live",
      args: [],
      runtimeDirectory,
      expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
      onEvent: () => {},
      onDiagnostics: () => {},
    });
    await second.start();
    expect(second.pid).toBe(pid);
    expect((await second.request({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "reattached-complete",
      sessionId: null,
      method: "complete",
      payload: { text: "/go", cursor: 3 },
    })).ok).toBe(true);
    await second.dispose();

    await stopDaemon(pid);
    daemonPids.splice(daemonPids.indexOf(pid), 1);
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
