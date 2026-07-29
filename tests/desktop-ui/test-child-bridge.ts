/**
 * BRIDGE-* tests for the real stdio child transport: spawn/handshake/request
 * routing/crash diagnostics/precise reaping, plus EXT-* webview host routing.
 * The happy-path test spawns the REAL `dist/cli.js --mode desktop` child —
 * no in-process adapter import anywhere in this file.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopChildBridge, desktopRequestTimeout, type BridgeDiagnostics } from "../../desktop/extension/src/child-bridge";
import { AdapterHub, activateWithHandshake, buildSuccessMarker } from "../../desktop/extension/src/activation";
import { WebviewRouter } from "../../desktop/extension/src/webview-router";

const CLI = resolve(__dirname, "../../dist/cli.js");
const SCHEMA = "1.0.0";

describe("method-aware request deadlines", () => {
  it("keeps paid turns and runtime operations beyond the interactive deadline", () => {
    expect(desktopRequestTimeout({ method: "prompt" })).toBe(6 * 60 * 60_000);
    expect(desktopRequestTimeout({ method: "runtime.managed.install" })).toBe(30 * 60_000);
    expect(desktopRequestTimeout({ method: "experiment.stop" })).toBe(10 * 60_000);
    expect(desktopRequestTimeout({ method: "station.health" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "config.get" })).toBe(30_000);
  });
});

function collectDiagnostics(): { list: BridgeDiagnostics[]; sink: (d: BridgeDiagnostics) => void } {
  const list: BridgeDiagnostics[] = [];
  return { list, sink: (d) => list.push(d) };
}

function makeBridge(options: Partial<ConstructorParameters<typeof DesktopChildBridge>[0]> = {}) {
  const diagnostics = collectDiagnostics();
  const events: Record<string, unknown>[] = [];
  const bridge = new DesktopChildBridge({
    command: process.execPath,
    args: [CLI, "--mode", "desktop"],
    expectedSchemaVersion: SCHEMA,
    handshakeTimeoutMs: 4000,
    killGraceMs: 300,
    onEvent: (event) => events.push(event),
    onDiagnostics: diagnostics.sink,
    ...options,
  });
  return { bridge, diagnostics, events };
}

describe("BRIDGE: real stdio child (dist/cli.js --mode desktop)", () => {
  let bridge: DesktopChildBridge | null = null;

  afterEach(async () => {
    await bridge?.dispose();
    bridge = null;
  });

  it("BRIDGE-1 handshakes, routes requests by requestId, and reaps the child precisely", async () => {
    const ctx = makeBridge();
    bridge = ctx.bridge;
    await bridge.start();
    expect(bridge.isRunning).toBe(true);
    const pid = bridge.pid;
    expect(pid).toBeGreaterThan(0);

    // Harness slash completion works without an initialized session.
    const response = await bridge.request({
      schemaVersion: SCHEMA,
      requestId: "b1-complete",
      sessionId: null,
      method: "complete",
      payload: { text: "/go", cursor: 3 },
    });
    expect(response.ok).toBe(true);
    expect(response.requestId).toBe("b1-complete");
    const candidates = (response.payload as { candidates: Array<{ value: string }> }).candidates;
    expect(candidates.map((c) => c.value)).toContain("/goal");

    // project.recent.list is real (reads the user's recents file; shape only).
    const recents = await bridge.request({
      schemaVersion: SCHEMA,
      requestId: "b1-recents",
      sessionId: null,
      method: "project.recent.list",
      payload: {},
    });
    expect(recents.ok).toBe(true);
    expect(Array.isArray((recents.payload as { projects: unknown[] }).projects)).toBe(true);

    await bridge.dispose();
    expect(bridge.isRunning).toBe(false);
    // Precise reaping: the process is gone, not just detached.
    expect(() => process.kill(pid!, 0)).toThrow();
  });

  it("BRIDGE-2 fails the handshake with diagnostics when the child speaks garbage", async () => {
    const ctx = makeBridge({ args: ["-e", "console.log('not the desktop protocol'); setInterval(()=>{},100)"] });
    bridge = ctx.bridge;
    await expect(bridge.start()).rejects.toThrow();
    const phases = ctx.diagnostics.list.map((d) => d.phase);
    expect(phases).toContain("running"); // non-protocol output reported
    expect(phases).toContain("handshake");
  });

  it("BRIDGE-3 reports crash diagnostics with exit code and stderr tail", async () => {
    const ctx = makeBridge({
      args: ["-e", "console.error('boom on stderr'); process.exit(3)"],
      handshakeTimeoutMs: 1500,
    });
    bridge = ctx.bridge;
    await expect(bridge.start()).rejects.toThrow();
    const crash = ctx.diagnostics.list.find((d) => d.exitCode === 3);
    expect(crash).toBeTruthy();
    expect(crash!.stderrTail.join("\n")).toContain("boom on stderr");
  });

  it("BRIDGE-4 escalates SIGTERM → SIGKILL for a stubborn child and never leaves orphans", async () => {
    // Minimal protocol child that answers the handshake but ignores SIGTERM.
    const script = `
      const rl = require("readline").createInterface({ input: process.stdin });
      process.on("SIGTERM", () => {});
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        process.stdout.write(JSON.stringify({
          schemaVersion: "1.0.0", requestId: req.requestId, sessionId: null,
          ok: true, payload: { projects: [] },
        }) + "\\n");
      });
    `;
    const dir = mkdtempSync(join(tmpdir(), "qdb-bridge-"));
    const scriptPath = join(dir, "stubborn-child.cjs");
    writeFileSync(scriptPath, script);
    const ctx = makeBridge({ args: [scriptPath], killGraceMs: 200 });
    bridge = ctx.bridge;
    await bridge.start();
    const pid = bridge.pid!;
    await bridge.dispose();
    expect(() => process.kill(pid, 0)).toThrow();
    rmSync(dir, { recursive: true, force: true });
    bridge = null;
  });
});

describe("ACT: activation wiring", () => {
  it("ACT-1 fans bridge events and diagnostics out to every attached webview", async () => {
    const postedA: unknown[] = [];
    const postedB: unknown[] = [];
    const hostDiagnostics: unknown[] = [];
    const makeWebview = (posted: unknown[]) => ({
      postMessage: (message: unknown) => (posted.push(message), true),
      onDidReceiveMessage: () => {},
    });
    let sinks: { onEvent: (e: Record<string, unknown>) => void; onDiagnostics: (d: BridgeDiagnostics) => void } | null = null;
    const hub = new AdapterHub({
      spawnBridge: (injected) => {
        sinks = injected;
        return {} as DesktopChildBridge;
      },
      onHostDiagnostics: (d) => hostDiagnostics.push(d),
    });
    const routerA = new WebviewRouter({ bridge: hub.bridge, webview: makeWebview(postedA) });
    const routerB = new WebviewRouter({ bridge: hub.bridge, webview: makeWebview(postedB) });
    hub.attach(routerA);
    hub.attach(routerB);

    sinks!.onEvent({ eventType: "notification", payload: { severity: "info", title: "t", body: "b" } });
    expect(postedA[0]).toMatchObject({ channel: "desktop-event" });
    expect(postedB[0]).toMatchObject({ channel: "desktop-event" });

    sinks!.onDiagnostics({ phase: "running", exitCode: 1, exitSignal: null, stderrTail: ["boom"] });
    expect(postedA[1]).toMatchObject({ channel: "adapter-diagnostics" });
    expect(postedB[1]).toMatchObject({ channel: "adapter-diagnostics" });
    expect(hostDiagnostics).toHaveLength(1);
  });

  it("ACT-2 detached routers stop receiving; dispose clears all", async () => {
    const posted: unknown[] = [];
    let sinks: { onEvent: (e: Record<string, unknown>) => void; onDiagnostics: (d: BridgeDiagnostics) => void } | null = null;
    const hub = new AdapterHub({
      spawnBridge: (injected) => {
        sinks = injected;
        return { dispose: async () => {} } as unknown as DesktopChildBridge;
      },
    });
    const router = new WebviewRouter({
      bridge: hub.bridge,
      webview: { postMessage: (m: unknown) => (posted.push(m), true), onDidReceiveMessage: () => {} },
    });
    const detach = hub.attach(router);
    detach();
    sinks!.onEvent({ eventType: "notification", payload: { severity: "info", title: "t", body: "b" } });
    expect(posted).toHaveLength(0);
    await hub.dispose();
    expect(hub.routerCount).toBe(0);
  });
});

describe("BRIDGE hardening", () => {
  function liveBridge(options: Partial<ConstructorParameters<typeof DesktopChildBridge>[0]> = {}) {
    const diagnostics: BridgeDiagnostics[] = [];
    const bridge = new DesktopChildBridge({
      command: process.execPath,
      args: [CLI, "--mode", "desktop"],
      expectedSchemaVersion: SCHEMA,
      handshakeTimeoutMs: 4000,
      requestTimeoutMs: 200,
      killGraceMs: 300,
      onEvent: () => {},
      onDiagnostics: (d) => diagnostics.push(d),
      ...options,
    });
    return { bridge, diagnostics };
  }

  it("BRIDGE-5 rejects empty and duplicate requestIds before writing", async () => {
    const { bridge } = liveBridge();
    await bridge.start();
    await expect(bridge.request({ schemaVersion: SCHEMA, requestId: "", sessionId: null, method: "abort", payload: {} }))
      .rejects.toThrow("requestId");
    const first = bridge.request({ schemaVersion: SCHEMA, requestId: "dup", sessionId: null, method: "complete", payload: { text: "/", cursor: 1 } });
    await expect(bridge.request({ schemaVersion: SCHEMA, requestId: "dup", sessionId: null, method: "abort", payload: {} }))
      .rejects.toThrow("Duplicate in-flight requestId");
    await first; // first completes normally
    await bridge.dispose();
  });

  it("BRIDGE-6 times out a stalled request and reports diagnostics", async () => {
    // Child that answers handshake but never answers later requests.
    const dir = mkdtempSync(join(tmpdir(), "qdb-bridge-"));
    const scriptPath = join(dir, "silent-child.cjs");
    writeFileSync(scriptPath, `
      const rl = require("readline").createInterface({ input: process.stdin });
      let first = true;
      rl.on("line", (line) => {
        if (!first) return; // handshake answered once; everything else stalls
        first = false;
        const req = JSON.parse(line);
        process.stdout.write(JSON.stringify({ schemaVersion: "1.0.0", requestId: req.requestId, sessionId: null, ok: true, payload: { projects: [] } }) + "\\n");
      });
    `);
    const { bridge, diagnostics } = liveBridge({ args: [scriptPath], requestTimeoutMs: 150 });
    await bridge.start();
    await expect(
      bridge.request({ schemaVersion: SCHEMA, requestId: "stall-1", sessionId: null, method: "abort", payload: {} }),
    ).rejects.toThrow("timed out");
    expect(diagnostics.some((d) => d.detail?.includes("stall-1"))).toBe(true);
    await bridge.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  it("ACT-3 a marker written before the handshake cannot exist: failed start leaves no success marker", async () => {
    let marker: string | null = null;
    const result = await activateWithHandshake({
      start: async () => {
        throw new Error("handshake failed: schema mismatch");
      },
      getPid: () => 1234,
      schema: "1.0.0",
      adapter: "cli.js --mode desktop",
      writeMarker: (content) => {
        marker = content;
      },
    });
    expect(result).toBe(false);
    expect(marker).toBeNull();
  });

  it("ACT-4 the success marker requires handshake=ok and a non-empty adapter PID", async () => {
    let marker: string | null = null;
    const result = await activateWithHandshake({
      start: async () => {},
      getPid: () => 4242,
      schema: "1.0.0",
      adapter: "cli.js --mode desktop",
      writeMarker: (content) => {
        marker = content;
      },
    });
    expect(result).toBe(true);
    expect(marker).toContain("handshake=ok");
    expect(marker).toContain("pid=4242");
    expect(marker).toContain("schema=1.0.0");
    // A missing PID can never produce a success marker.
    expect(() => buildSuccessMarker({ pid: undefined, schema: "1.0.0", adapter: "x" })).toThrow("PID");
  });

  it("BRIDGE-8 a clean dispose never reports a running crash", async () => {
    const { bridge, diagnostics } = liveBridge();
    await bridge.start();
    await bridge.dispose();
    expect(diagnostics.some((d) => d.phase === "running")).toBe(false);
    expect(diagnostics.some((d) => d.phase === "shutdown")).toBe(true);
  });

  it("BRIDGE-7 dispose rejects pending requests instead of hanging them", async () => {
    const { bridge } = liveBridge();
    await bridge.start();
    // No await: leave it in flight, then dispose.
    const pending = bridge.request({
      schemaVersion: SCHEMA,
      requestId: "in-flight-1",
      sessionId: null,
      method: "initialize",
      payload: { projectPath: "/nonexistent-project-path-should-hang-or-error" },
    });
    const rejectedOnDispose = expect(pending).rejects.toThrow("closing");
    await bridge.dispose();
    await rejectedOnDispose;
  });
});

describe("EXT: webview host routing", () => {
  it("EXT-1 forwards requests, fans out events, and envelopes host failures", async () => {
    const posted: unknown[] = [];
    let messageHandler: ((message: unknown) => void) | null = null;
    const webview = {
      postMessage(message: unknown) {
        posted.push(message);
        return true;
      },
      onDidReceiveMessage(listener: (message: unknown) => void) {
        messageHandler = listener;
      },
    };
    const fakeBridge = {
      async request(request: Record<string, unknown>) {
        if ((request.method as string) === "explode") throw new Error("child gone");
        return { schemaVersion: SCHEMA, requestId: request.requestId, sessionId: null, ok: true, payload: { accepted: true } };
      },
    } as unknown as DesktopChildBridge;

    const router = new WebviewRouter({ bridge: fakeBridge, webview });
    router.onBridgeEvent({ eventType: "notification", payload: { severity: "info", title: "t", body: "b" } });
    expect(posted[0]).toMatchObject({ channel: "desktop-event" });

    messageHandler!({ channel: "desktop-request", request: { schemaVersion: SCHEMA, requestId: "r1", sessionId: null, method: "abort", payload: {} } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(posted[1]).toMatchObject({ channel: "desktop-response", response: { ok: true, requestId: "r1" } });

    messageHandler!({ channel: "desktop-request", request: { schemaVersion: SCHEMA, requestId: "r2", sessionId: null, method: "explode", payload: {} } });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(posted[2]).toMatchObject({
      channel: "desktop-response",
      response: { ok: false, requestId: "r2", error: { code: "HOST_TRANSPORT_FAILURE", recoverable: true } },
    });
  });

  it("EXT-2 routes native directory picking through the host", async () => {
    const posted: unknown[] = [];
    let messageHandler: ((message: unknown) => void) | null = null;
    const webview = {
      postMessage(message: unknown) {
        posted.push(message);
        return true;
      },
      onDidReceiveMessage(listener: (message: unknown) => void) {
        messageHandler = listener;
      },
    };
    const router = new WebviewRouter({
      bridge: {} as DesktopChildBridge,
      webview,
      pickDirectory: async () => "/Users/scientist/Projects/picked",
    });
    expect(router).toBeTruthy();
    messageHandler!({ channel: "pick-directory", title: "Choose", nonce: "pick-1" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(posted[0]).toEqual({ channel: "pick-result", nonce: "pick-1", path: "/Users/scientist/Projects/picked", kind: "directory" });
  });

  it("EXT-3 pick-file carries filters, never webview-supplied paths, and null on cancel", async () => {
    const posted: unknown[] = [];
    let messageHandler: ((message: unknown) => void) | null = null;
    const calls: Array<{ title: string; filters?: unknown }> = [];
    const webview = {
      postMessage(message: unknown) {
        posted.push(message);
        return true;
      },
      onDidReceiveMessage(listener: (message: unknown) => void) {
        messageHandler = listener;
      },
    };
    let answer: string | undefined = "/Users/scientist/stations/squid-lab/station.yaml";
    new WebviewRouter({
      bridge: {} as DesktopChildBridge,
      webview,
      pickFile: async (title, filters) => {
        calls.push({ title, filters });
        return answer;
      },
    });
    messageHandler!({
      channel: "pick-file",
      title: "Choose a station.yaml",
      filters: [{ name: "Station config", extensions: ["yaml"] }],
      nonce: "pick-f1",
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls[0]).toEqual({ title: "Choose a station.yaml", filters: [{ name: "Station config", extensions: ["yaml"] }] });
    expect(posted[0]).toEqual({
      channel: "pick-result",
      nonce: "pick-f1",
      path: "/Users/scientist/stations/squid-lab/station.yaml",
      kind: "file",
    });

    // Cancellation maps to null, never an exception or an invented path.
    answer = undefined;
    messageHandler!({ channel: "pick-file", title: "Choose", nonce: "pick-f2" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(posted[1]).toEqual({ channel: "pick-result", nonce: "pick-f2", path: null, kind: "file" });
  });
});
