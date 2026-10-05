import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  connectWindowsSupervisorWithRetries,
  DesktopSupervisorBridge,
} from "../../desktop/extension/src/supervisor-bridge";
import { DESKTOP_SCHEMA_VERSION, type DesktopResponse } from "../../src/desktop/contract";
import { startDesktopSupervisorServer, type DesktopSupervisorServer } from "../../src/desktop/supervisor-server";
import { expectPrivateMode } from "../desktop/posix-support.js";

const roots: string[] = [];
const supervisors: DesktopSupervisorServer[] = [];
const daemonPids: number[] = [];
const CLI = resolve(__dirname, "../../dist/cli.js");

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  return false;
}

async function stopDaemon(pid: number): Promise<void> {
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  if (await waitForExit(pid, 2_500)) return;
  process.kill(pid, "SIGKILL");
}

afterEach(async () => {
  for (const pid of daemonPids.splice(0)) await stopDaemon(pid);
  for (const supervisor of supervisors.splice(0)) await supervisor.close();
  for (const root of roots.splice(0)) {
    // A daemon a bridge spawned before an assertion failed is known only
    // through the PID attestation it wrote into its runtime directory (the
    // root itself in these tests). Stop it before the root is removed.
    const pidPath = join(root, "qdevbot-desktop.pid");
    if (existsSync(pidPath)) {
      const pid = Number(readFileSync(pidPath, "utf8").trim());
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) await stopDaemon(pid);
    }
    rmSync(root, { recursive: true, force: true });
  }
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
  it("retries a late Windows supervisor endpoint within one bounded startup budget", async () => {
    let elapsedMs = 0;
    const attempts: number[] = [];
    const connected = await connectWindowsSupervisorWithRetries({
      timeoutMs: 25_000,
      now: () => elapsedMs,
      wait: async (timeoutMs) => { elapsedMs += timeoutMs; },
      connect: async (timeoutMs) => {
        attempts.push(timeoutMs);
        elapsedMs += timeoutMs;
        return attempts.length === 2;
      },
    });

    expect(connected).toBe(true);
    expect(attempts).toEqual([10_000, 10_000]);
    expect(elapsedMs).toBeLessThanOrEqual(25_000);
  });

  it("fails closed instead of retrying invalid Windows pipe attestation", async () => {
    let attempts = 0;
    await expect(connectWindowsSupervisorWithRetries({
      timeoutMs: 60_000,
      connect: async () => {
        attempts += 1;
        throw new Error("Desktop supervisor named-pipe kernel boundary is not attested.");
      },
    })).rejects.toThrow(/kernel boundary is not attested/i);
    expect(attempts).toBe(1);
  });

  it("stops Windows supervisor retries at the declared deadline", async () => {
    let elapsedMs = 0;
    const attempts: number[] = [];
    const connected = await connectWindowsSupervisorWithRetries({
      timeoutMs: 25_000,
      now: () => elapsedMs,
      wait: async (timeoutMs) => { elapsedMs += timeoutMs; },
      connect: async (timeoutMs) => {
        attempts.push(timeoutMs);
        elapsedMs += timeoutMs;
        return false;
      },
    });

    expect(connected).toBe(false);
    expect(attempts).toEqual([10_000, 10_000, 4_900]);
    expect(elapsedMs).toBe(25_000);
  });

  it("waits for the production owner without launching a second supervisor", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-external-owner-"));
    roots.push(runtimeDirectory);
    const bridge = new DesktopSupervisorBridge({
      command: "/must/not/spawn/from/production-extension",
      args: [],
      runtimeDirectory,
      expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
      spawnSupervisorIfMissing: false,
      startupTimeoutMs: 10_000,
      onEvent: () => {},
      onDiagnostics: () => {},
    });
    const bridgeResult = bridge.start().then(() => null, (error: Error) => error);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 100));
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => ({
        handle: async (request) => ({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: request.requestId,
          sessionId: null,
          ok: true,
          payload: { projects: [] },
        }) as unknown as DesktopResponse,
      }),
    });
    supervisors.push(supervisor);

    expect(await bridgeResult).toBeNull();
    expect(bridge.pid).toBe(process.pid);
    await bridge.dispose();
  });

  it("reconnects after a supervisor loss and restores only the last opened Project", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-reconnect-"));
    roots.push(runtimeDirectory);
    const projectPath = join(runtimeDirectory, "project");
    const project = {
      projectId: "project-reconnect",
      name: "Reconnect Project",
      path: projectPath,
      experiments: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    let firstProjectOpen = false;
    const first = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => ({
        handle: async (request) => ({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: request.requestId,
          sessionId: null,
          ok: true,
          payload: request.method === "project.open"
            ? (firstProjectOpen = true, { project })
            : request.method === "desktop.state.get"
              ? { project: firstProjectOpen ? project : null, runtime: {} }
              : { projects: [] },
        }) as unknown as DesktopResponse,
      }),
    });
    supervisors.push(first);
    const bridge = makeBridge(runtimeDirectory);
    await bridge.start();
    await bridge.request({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "open-before-loss",
      sessionId: null,
      method: "project.open",
      payload: { path: projectPath },
    });

    await first.close();
    supervisors.splice(supervisors.indexOf(first), 1);
    await vi.waitFor(() => expect(bridge.isRunning).toBe(false));

    let restoredProject = false;
    const secondMethods: string[] = [];
    const second = await startDesktopSupervisorServer({
      runtimeDirectory,
      createAdapter: () => ({
        handle: async (request) => {
          secondMethods.push(request.method);
          if (request.method === "desktop.state.get") {
            return {
              schemaVersion: DESKTOP_SCHEMA_VERSION,
              requestId: request.requestId,
              sessionId: null,
              ok: true,
              payload: { project: restoredProject ? project : null, runtime: {} },
            } as unknown as DesktopResponse;
          }
          if (request.method === "project.open") restoredProject = true;
          return {
            schemaVersion: DESKTOP_SCHEMA_VERSION,
            requestId: request.requestId,
            sessionId: null,
            ok: true,
            payload: request.method === "project.open"
              ? { project }
              : request.method === "runtime.status"
                ? { runtime: { serverStatus: "ready" } }
                : { projects: [] },
          } as unknown as DesktopResponse;
        },
      }),
    });
    supervisors.push(second);

    const response = await bridge.request({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "request-after-loss",
      sessionId: null,
      method: "runtime.status",
      payload: { projectId: project.projectId },
    });
    expect(response.ok).toBe(true);
    expect(restoredProject).toBe(true);
    expect(secondMethods.indexOf("project.open")).toBeLessThan(secondMethods.indexOf("runtime.status"));
    await bridge.dispose();
  });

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
    expectPrivateMode(supervisor.pidPath, 0o600);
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

  it("never accepts a regular file as the supervisor endpoint", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-client-"));
    roots.push(runtimeDirectory);
    writeFileSync(join(runtimeDirectory, "qdevbot-desktop.sock"), "not a socket", { mode: 0o600 });
    const bridge = makeBridge(runtimeDirectory);

    if (process.platform === "win32") {
      const supervisor = await startDesktopSupervisorServer({
        runtimeDirectory,
        createAdapter: () => ({
          handle: async (request) => ({
            schemaVersion: DESKTOP_SCHEMA_VERSION,
            requestId: request.requestId,
            sessionId: null,
            ok: true,
            payload: { projects: [] },
          }) as DesktopResponse,
        }),
      });
      supervisors.push(supervisor);

      expect(bridge.socketPath.startsWith("\\\\.\\pipe\\qdevbot-desktop-")).toBe(true);
      expect(bridge.socketPath).not.toBe(join(runtimeDirectory, "qdevbot-desktop.sock"));
      await bridge.start();
      expect(bridge.isRunning).toBe(true);
      await bridge.dispose();
      return;
    }

    writeFileSync(bridge.socketPath, "not a socket", { mode: 0o600 });
    try {
      await expect(bridge.start()).rejects.toThrow(/must be a Unix socket/i);
    } finally {
      rmSync(bridge.socketPath, { force: true });
    }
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

  it("shuts the real CLI daemon down over the authenticated bridge and sees it exit only after its endpoint files are gone", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-client-quit-"));
    roots.push(runtimeDirectory);
    const bridge = new DesktopSupervisorBridge({
      command: process.execPath,
      args: [CLI, "--mode", "desktop-supervisor"],
      runtimeDirectory,
      environment: { HOME: runtimeDirectory },
      expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
      onEvent: () => {},
      onDiagnostics: () => {},
    });
    await bridge.start();
    const pid = bridge.pid!;
    daemonPids.push(pid);
    expect(existsSync(bridge.pidPath)).toBe(true);
    if (process.platform === "win32") expect(existsSync(bridge.pipeKeyPath)).toBe(true);

    // The same request patch 0014 sends from Electron main on Quit.
    expect(await bridge.request({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "quit",
      sessionId: null,
      method: "desktop.supervisor.shutdown",
      payload: {},
    }, 30_000)).toMatchObject({ ok: true, payload: { shutdown: true } });

    const exited = await waitForExit(pid, 15_000);
    daemonPids.splice(daemonPids.indexOf(pid), 1);
    expect(exited).toBe(true);
    // The daemon awaited `closed` before exiting, so nothing it wrote is left behind.
    expect(existsSync(bridge.pidPath)).toBe(false);
    if (process.platform === "win32") expect(existsSync(bridge.pipeKeyPath)).toBe(false);
    else expect(existsSync(bridge.socketPath)).toBe(false);
    await bridge.dispose();
  });

  it("replaces an idle supervisor from an older installed application build by closing it gracefully", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-build-upgrade-"));
    roots.push(runtimeDirectory);
    const oldBuildId = "1".repeat(64);
    const newBuildId = "2".repeat(64);
    const environment = { HOME: runtimeDirectory };

    // The old supervisor is spawned here, not by a bridge, so its exit can be
    // observed: a graceful close returns from the CLI's main() with code 0,
    // a signal on Windows ends it with code 1 and no cleanup. stderr stays a
    // pipe: with stderr discarded, koffi's exit-time stdout sync failure on
    // Windows turns a clean exit into an abort code (pre-existing, unrelated).
    const oldDaemon = spawn(process.execPath, [CLI, "--mode", "desktop-supervisor"], {
      stdio: ["ignore", "ignore", "pipe"],
      env: {
        ...process.env,
        ...environment,
        QDEVBOT_DESKTOP_RUNTIME_DIRECTORY: runtimeDirectory,
        QDEVBOT_DESKTOP_BUILD_ID: oldBuildId,
      },
    });
    const oldPid = oldDaemon.pid!;
    daemonPids.push(oldPid);
    oldDaemon.stderr!.resume();
    const oldExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise) => {
      oldDaemon.once("exit", (code, signal) => resolvePromise({ code, signal }));
    });
    const oldBridge = new DesktopSupervisorBridge({
      command: "/must/not/spawn/while/old/daemon/is/live",
      args: [],
      runtimeDirectory,
      expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
      expectedBuildId: oldBuildId,
      spawnSupervisorIfMissing: false,
      onEvent: () => {},
      onDiagnostics: () => {},
    });
    await oldBridge.start();
    expect(oldBridge.pid).toBe(oldPid);
    await oldBridge.dispose();

    const upgradedBridge = new DesktopSupervisorBridge({
      command: process.execPath,
      args: [CLI, "--mode", "desktop-supervisor"],
      runtimeDirectory,
      environment,
      expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
      expectedBuildId: newBuildId,
      onEvent: () => {},
      onDiagnostics: () => {},
    });
    await upgradedBridge.start();
    const upgradedPid = upgradedBridge.pid!;
    daemonPids.push(upgradedPid);

    expect(upgradedPid).not.toBe(oldPid);
    expect(() => process.kill(oldPid, 0)).toThrow();
    daemonPids.splice(daemonPids.indexOf(oldPid), 1);
    // The old supervisor closed itself: it ran its own cleanup and exited
    // normally, instead of being terminated by a signal.
    expect(await oldExit).toEqual({ code: 0, signal: null });
    expect(JSON.parse(readFileSync(upgradedBridge.buildPath, "utf8"))).toEqual({
      schemaVersion: 1,
      buildId: newBuildId,
      pid: upgradedPid,
    });
    expect(Number(readFileSync(upgradedBridge.pidPath, "utf8").trim())).toBe(upgradedPid);
    if (process.platform === "win32") {
      expect(readFileSync(upgradedBridge.pipeKeyPath, "utf8").split("\n")[1]).toBe(String(upgradedPid));
    }
    await upgradedBridge.dispose();
  });

  // An older supervisor refuses the shutdown request in one of two ways: its
  // protocol layer never admits the method name (INVALID_REQUEST), or it
  // admits the name and its adapter answers METHOD_NOT_FOUND. Both mean the
  // same thing, "predates the shutdown request", and get the same treatment.
  it.each([
    ["protocol", "INVALID_REQUEST"],
    ["handler", "METHOD_NOT_FOUND"],
  ] as const)("replaces an older supervisor that predates the shutdown request (%s refusal, %s) by signalling it and clearing the files it owned", async (refusal, code) => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-build-upgrade-legacy-"));
    roots.push(runtimeDirectory);
    const oldBuildId = "5".repeat(64);
    const newBuildId = "6".repeat(64);
    const methodsLogPath = join(runtimeDirectory, "legacy-methods.log");
    writeFileSync(methodsLogPath, "");

    const legacy = spawn(process.execPath, [
      join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"),
      join(process.cwd(), "tests", "desktop-ui", "fixtures", "legacy-supervisor.mts"),
      JSON.stringify({ runtimeDirectory, buildId: oldBuildId, methodsLogPath, refusal }),
    ], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"], env: process.env });
    const legacyPid = legacy.pid!;
    daemonPids.push(legacyPid);
    const legacyExit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolvePromise) => {
      legacy.once("exit", (code, signal) => resolvePromise({ code, signal }));
    });
    let legacyStderr = "";
    legacy.stderr!.setEncoding("utf8");
    legacy.stderr!.on("data", (chunk: string) => { legacyStderr += chunk; });
    await new Promise<void>((resolvePromise, rejectPromise) => {
      let buffered = "";
      legacy.stdout!.setEncoding("utf8");
      legacy.stdout!.on("data", (chunk: string) => {
        buffered += chunk;
        if (buffered.includes("\n")) resolvePromise();
      });
      legacy.once("exit", (code) => rejectPromise(new Error(`legacy supervisor exited early (${code}): ${legacyStderr}`)));
    });
    expect(existsSync(join(runtimeDirectory, "qdevbot-desktop.pid"))).toBe(true);

    const upgradedBridge = new DesktopSupervisorBridge({
      command: process.execPath,
      args: [CLI, "--mode", "desktop-supervisor"],
      runtimeDirectory,
      environment: { HOME: runtimeDirectory },
      expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
      expectedBuildId: newBuildId,
      onEvent: () => {},
      onDiagnostics: () => {},
    });
    await upgradedBridge.start();
    const upgradedPid = upgradedBridge.pid!;
    daemonPids.push(upgradedPid);

    // The bridge asked first; only the refusal, in the form this old
    // supervisor gives it, led to the signal.
    const wire = readFileSync(methodsLogPath, "utf8").split("\n").filter(Boolean);
    expect(wire).toContain("desktop.supervisor.shutdown");
    expect(wire.filter((line) => line.startsWith("response:"))).toEqual([`response:${code}`]);
    const exit = await legacyExit;
    daemonPids.splice(daemonPids.indexOf(legacyPid), 1);
    expect(exit.code === 0 && exit.signal === null).toBe(false);
    expect(() => process.kill(legacyPid, 0)).toThrow();
    expect(upgradedPid).not.toBe(legacyPid);
    // Every endpoint file now names the new supervisor; nothing of the legacy
    // one was left for it to trip over.
    expect(JSON.parse(readFileSync(upgradedBridge.buildPath, "utf8"))).toEqual({
      schemaVersion: 1,
      buildId: newBuildId,
      pid: upgradedPid,
    });
    expect(Number(readFileSync(upgradedBridge.pidPath, "utf8").trim())).toBe(upgradedPid);
    if (process.platform === "win32") {
      expect(readFileSync(upgradedBridge.pipeKeyPath, "utf8").split("\n")[1]).toBe(String(upgradedPid));
    }
    await upgradedBridge.dispose();
  });

  it("keeps an older supervisor alive while it still owns an active control Experiment", async () => {
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "qds-active-build-"));
    roots.push(runtimeDirectory);
    const oldBuildId = "3".repeat(64);
    const newBuildId = "4".repeat(64);
    const diagnostics: string[] = [];
    const supervisor = await startDesktopSupervisorServer({
      runtimeDirectory,
      buildId: oldBuildId,
      createAdapter: () => ({
        handle: async (request) => ({
          schemaVersion: DESKTOP_SCHEMA_VERSION,
          requestId: request.requestId,
          sessionId: null,
          ok: true,
          payload: request.method === "desktop.state.get"
            ? { project: null, runtime: { controlExperimentId: "active-experiment" } }
            : { projects: [] },
        }) as unknown as DesktopResponse,
      }),
    });
    supervisors.push(supervisor);

    const bridge = new DesktopSupervisorBridge({
      command: "/must/not/spawn/while/control-is-active",
      args: [],
      runtimeDirectory,
      expectedSchemaVersion: DESKTOP_SCHEMA_VERSION,
      expectedBuildId: newBuildId,
      onEvent: () => {},
      onDiagnostics: (entry) => diagnostics.push(entry.detail ?? ""),
    });
    await bridge.start();

    expect(bridge.pid).toBe(process.pid);
    expect(() => process.kill(process.pid, 0)).not.toThrow();
    expect(diagnostics.some((detail) => detail.includes("active Experiment"))).toBe(true);
    await bridge.dispose();
  });
});
