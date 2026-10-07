/**
 * BRIDGE-* tests for the real stdio child transport: spawn/handshake/request
 * routing/crash diagnostics/precise reaping. Workbench-host routing has a
 * separate capability-isolated contract in test-workbench-command-router.ts.
 * The happy-path test spawns the REAL `dist/cli.js --mode desktop` child —
 * no in-process adapter import anywhere in this file.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopChildBridge, desktopRequestTimeout, type BridgeDiagnostics } from "../../desktop/extension/src/child-bridge";
import { activateWithHandshake, buildSuccessMarker } from "../../desktop/extension/src/activation";

const CLI = resolve(__dirname, "../../dist/cli.js");
const SCHEMA = "1.0.0";
const REAL_CLI_HANDSHAKE_TIMEOUT_MS = 15_000;

describe("method-aware request deadlines", () => {
  it("keeps paid turns and runtime operations beyond the interactive deadline", () => {
    expect(desktopRequestTimeout({ method: "prompt" })).toBe(6 * 60 * 60_000);
    expect(desktopRequestTimeout({ method: "runtime.managed.install" })).toBe(30 * 60_000);
    expect(desktopRequestTimeout({ method: "runtime.managed.status" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "runtime.environment.list" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "runtime.environment.probe" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "runtime.environment.select" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "runtime.environment.fingerprint" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "project.open" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "tutorial.create" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "experiment.start" })).toBe(10 * 60_000);
    expect(desktopRequestTimeout({ method: "session.resume" })).toBe(10 * 60_000);
    expect(desktopRequestTimeout({ method: "experiment.stop" })).toBe(10 * 60_000);
    expect(desktopRequestTimeout({ method: "station.health" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "station.assistant.import.migration.get" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "station.assistant.import.migration.apply" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "station.assistant.profile.preview" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "station.assistant.revision.commit" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "station.revision.promote" })).toBe(5 * 60_000);
    expect(desktopRequestTimeout({ method: "station.assistant.driver.capability.inspect" })).toBe(2 * 60_000);
    expect(desktopRequestTimeout({ method: "station.assistant.driver.package.capability.inspect" })).toBe(2 * 60_000);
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
    handshakeTimeoutMs: REAL_CLI_HANDSHAKE_TIMEOUT_MS,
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
    const ctx = makeBridge({
      args: ["-e", "console.log('not the desktop protocol'); setInterval(()=>{},100)"],
      handshakeTimeoutMs: 1_500,
    });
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

describe("BRIDGE hardening", () => {
  function liveBridge(options: Partial<ConstructorParameters<typeof DesktopChildBridge>[0]> = {}) {
    const diagnostics: BridgeDiagnostics[] = [];
    const bridge = new DesktopChildBridge({
      command: process.execPath,
      args: [CLI, "--mode", "desktop"],
      expectedSchemaVersion: SCHEMA,
      handshakeTimeoutMs: REAL_CLI_HANDSHAKE_TIMEOUT_MS,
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
