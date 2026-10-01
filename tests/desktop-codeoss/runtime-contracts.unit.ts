import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createServer } from "node:net";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { importPreparedModule, preparedCompiledPath } from "./support/compiled-modules.js";
import { selectPreparedExtensionHosts } from "./support/prepared-process.js";
import { authenticateWindowsNamedPipeClient, writeWindowsNamedPipeKey, type WindowsNamedPipeKey } from "../../src/desktop/windows-named-pipe-security.js";

type BridgeHandle = {
  generation: number;
  request(envelope: unknown): Promise<unknown>;
  detach(): void;
};
type BridgeRouter = {
  attach(input: { windowId: string; deliver(event: unknown): void }): BridgeHandle;
  rotate(windowId: string, reason: "reload" | "webview-crash" | "extension-host-recovery"): void;
  publish(input: { windowId: string; type: string; payload: unknown }): void;
  flush(windowId: string): void;
};
type BridgeModule = {
  createQdevbotBridgeRouter(options: {
    randomBytes(size: number): Uint8Array;
    dispatch(input: unknown): Promise<unknown>;
    log(record: unknown): void;
  }): BridgeRouter;
};

async function bridgeModule(): Promise<BridgeModule> {
  return importPreparedModule("vs/workbench/contrib/qdevbot/common/qdevbotBridgeRouter.js");
}

function envelope(correlationId: string, payload: unknown = {}): Record<string, unknown> {
  return { correlationId, method: "session.status", payload };
}

function installWindowsPipeProxyFixture(stateRoot: string): void {
  if (process.platform !== "win32") return;
  const helperName = "qdevbot-windows-sandbox-host.exe";
  const helperSource = resolve("dist", "desktop", helperName);
  const helperTargetDirectory = join(stateRoot, "desktop");
  mkdirSync(helperTargetDirectory, { recursive: true, mode: 0o700 });
  copyFileSync(helperSource, join(helperTargetDirectory, helperName));
  copyFileSync(`${helperSource}.attestation.json`, join(helperTargetDirectory, `${helperName}.attestation.json`));
}

describe("prepared Code OSS process identity", () => {
  const environment = (entrypoint: string) => `SystemRoot=C:\\Windows\0VSCODE_ESM_ENTRYPOINT=${entrypoint}\0USERPROFILE=C:\\Users\\runner`;

  it("selects the root Windows extension host instead of descendants that inherited its environment", () => {
    const rows = [
      { pid: 10, ppid: 1, owner: "S-1-5-21-test", command: "QDevBot.exe" },
      { pid: 20, ppid: 10, owner: "S-1-5-21-test", command: "QDevBot.exe --type=renderer" },
      {
        pid: 30,
        ppid: 10,
        owner: "S-1-5-21-test",
        command: "QDevBot.exe --type=utility --utility-sub-type=node.mojom.NodeService",
        environment: environment("vs/platform/terminal/node/ptyHostMain"),
      },
      {
        pid: 42,
        ppid: 20,
        owner: "S-1-5-21-test",
        command: "QDevBot.exe --type=utility --utility-sub-type=node.mojom.NodeService",
        environment: environment("vs/workbench/api/node/extensionHostProcess"),
      },
      {
        pid: 50,
        ppid: 42,
        owner: "S-1-5-21-test",
        command: "node.exe extension-worker.js",
        environment: environment("vs/workbench/api/node/extensionHostProcess"),
      },
      {
        pid: 51,
        ppid: 50,
        owner: "S-1-5-21-test",
        command: "python.exe kernel.py",
        environment: environment("vs/workbench/api/node/extensionHostProcess"),
      },
      {
        pid: 43,
        ppid: 20,
        owner: "S-1-5-21-other",
        command: "QDevBot.exe --type=utility",
        environment: environment("vs/workbench/api/node/extensionHostProcess"),
      },
      {
        pid: 99,
        ppid: 1,
        owner: "S-1-5-21-test",
        command: "QDevBot.exe --type=utility",
        environment: environment("vs/workbench/api/node/extensionHostProcess"),
      },
    ];

    expect(selectPreparedExtensionHosts(rows, 10, "S-1-5-21-test", "win32").map((row) => row.pid)).toEqual([42]);
  });

  it("preserves independent Windows extension-host branches for the uniqueness check", () => {
    const rows = [
      { pid: 10, ppid: 1, owner: "S-1-5-21-test", command: "QDevBot.exe" },
      { pid: 20, ppid: 10, owner: "S-1-5-21-test", command: "QDevBot.exe --type=renderer" },
      {
        pid: 42,
        ppid: 20,
        owner: "S-1-5-21-test",
        command: "QDevBot.exe --type=utility",
        environment: environment("vs/workbench/api/node/extensionHostProcess"),
      },
      {
        pid: 44,
        ppid: 20,
        owner: "S-1-5-21-test",
        command: "QDevBot.exe --type=utility",
        environment: environment("vs/workbench/api/node/extensionHostProcess"),
      },
      {
        pid: 50,
        ppid: 42,
        owner: "S-1-5-21-test",
        command: "node.exe extension-worker.js",
        environment: environment("vs/workbench/api/node/extensionHostProcess"),
      },
    ];

    expect(selectPreparedExtensionHosts(rows, 10, "S-1-5-21-test", "win32").map((row) => row.pid)).toEqual([42, 44]);
  });
});

describe("prepared Code OSS executable bridge contracts", () => {
  it("keeps a canceled extension dispatch pending for recovery rotation", async () => {
    vi.useFakeTimers();
    try {
      let rejectDispatch!: (error: Error) => void;
      const logs: unknown[] = [];
      const module = await bridgeModule();
      const router = module.createQdevbotBridgeRouter({
        randomBytes: () => new Uint8Array(32),
        dispatch: () => new Promise((_resolve, reject) => { rejectDispatch = reject; }),
        log: (record) => logs.push(record),
      });
      const handle = router.attach({ windowId: "window-a", deliver: () => {} });
      const pending = handle.request(envelope("pending-canceled-dispatch"));
      rejectDispatch(Object.assign(new Error("Canceled"), { name: "Canceled" }));
      await Promise.resolve();

      router.rotate("window-a", "extension-host-recovery");

      await expect(pending).rejects.toMatchObject({ code: "STALE_BRIDGE_GENERATION" });
      expect(logs.at(-1)).toMatchObject({
        lifecycle: {
          cause: "extension-host-recovery",
          retired: { rejectedPendingCorrelationSha256: ["beff06de85e8fd2dbf4c653f62c95268146bbe7206af4653852defb4f6dcfc22"] },
        },
      });
      await vi.runAllTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a canceled extension dispatch when no recovery rotation arrives", async () => {
    vi.useFakeTimers();
    try {
      let rejectDispatch!: (error: Error) => void;
      const module = await bridgeModule();
      const router = module.createQdevbotBridgeRouter({
        randomBytes: () => new Uint8Array(32),
        dispatch: () => new Promise((_resolve, reject) => { rejectDispatch = reject; }),
        log: () => {},
      });
      const handle = router.attach({ windowId: "window-a", deliver: () => {} });
      const canceled = Object.assign(new Error("Canceled"), { name: "Canceled" });
      const pending = handle.request(envelope("bounded-canceled-dispatch"));
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });
      rejectDispatch(canceled);
      await Promise.resolve();

      await vi.advanceTimersByTimeAsync(4_999);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).rejects.toBe(canceled);
    } finally {
      vi.useRealTimers();
    }
  });

  it("WB-BRIDGE-01 rotates a 256-bit host-only capability on reload, crash, and extension recovery", async () => {
    const generatedCapabilities = [0x11, 0x42, 0x73, 0xa4].map((value) => new Uint8Array(32).fill(value));
    let capabilityIndex = 0;
    const randomBytes = vi.fn((size: number) => {
      expect(size).toBe(32);
      const value = generatedCapabilities[capabilityIndex];
      if (!value) throw new Error(`unexpected capability generation ${capabilityIndex + 1}`);
      capabilityIndex += 1;
      return value;
    });
    const dispatched: unknown[] = [];
    const module = await bridgeModule();
    const router = module.createQdevbotBridgeRouter({
      randomBytes,
      dispatch: async (request: unknown) => {
        dispatched.push(request);
        if (String((request as { correlationId?: unknown }).correlationId).startsWith("pending-")) return await new Promise(() => {});
        return { ok: true };
      },
      log: () => {},
    });
    let old = router.attach({ windowId: "window-a", deliver: () => {} });
    expect(randomBytes).toHaveBeenCalledTimes(1);
    await expect(old.request(envelope("before"))).resolves.toEqual({ ok: true });
    for (const cause of ["reload", "webview-crash", "extension-host-recovery"] as const) {
      const pending = old.request(envelope(`pending-${cause}`));
      router.rotate("window-a", cause);
      await expect(pending).rejects.toMatchObject({ code: "STALE_BRIDGE_GENERATION" });
      await expect(old.request(envelope(`stale-${cause}`))).rejects.toMatchObject({ code: "STALE_BRIDGE_GENERATION" });
      const fresh = router.attach({ windowId: "window-a", deliver: () => {} });
      expect(fresh.generation).toBeGreaterThan(old.generation);
      old = fresh;
    }
    await expect(old.request(envelope("after"))).resolves.toEqual({ ok: true });
    expect(dispatched.at(-1)).toMatchObject({ correlationId: "after" });
    expect(randomBytes).toHaveBeenCalledTimes(4);
    expect(capabilityIndex).toBe(4);
    const exposed = JSON.stringify({ old, dispatched });
    for (const capability of generatedCapabilities) {
      expect(exposed).not.toContain(Buffer.from(capability).toString("hex"));
      expect(exposed).not.toContain(Buffer.from(capability).toString("base64"));
    }
  });

  it("WB-BRIDGE-02 executes size, ID, JSON-shape, duplicate, and 64-in-flight guards", async () => {
    const module = await bridgeModule();
    const pending: Array<() => void> = [];
    const router = module.createQdevbotBridgeRouter({
      randomBytes: () => new Uint8Array(32),
      dispatch: () => new Promise((resolve) => pending.push(() => resolve({ ok: true }))),
      log: () => {},
    });
    const handle = router.attach({ windowId: "window-a", deliver: () => {} });
    let deep: Record<string, unknown> = {};
    for (let index = 0; index < 1_000; index += 1) deep = { child: deep };
    for (const invalid of [
      envelope(""),
      envelope("x".repeat(129)),
      envelope("non-ascii-λ"),
      envelope("oversize", "x".repeat(1_048_577)),
      envelope("depth", deep),
      envelope("node-count", Array.from({ length: 100_000 }, (_, index) => index)),
      envelope("prototype", Object.assign(Object.create({ polluted: true }), { safe: true })),
    ]) await expect(handle.request(invalid)).rejects.toMatchObject({ code: "INVALID_BRIDGE_ENVELOPE" });
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    await expect(handle.request(envelope("cycle", cyclic))).rejects.toMatchObject({ code: "INVALID_BRIDGE_ENVELOPE" });
    const inflight = Array.from({ length: 64 }, (_, index) => handle.request(envelope(`request-${index}`)));
    await expect(handle.request(envelope("request-65"))).rejects.toMatchObject({ code: "BRIDGE_IN_FLIGHT_LIMIT" });
    await expect(handle.request(envelope("request-0"))).rejects.toMatchObject({ code: "DUPLICATE_CORRELATION_ID" });
    pending.splice(0).forEach((resolve) => resolve());
    await Promise.all(inflight);

    const oversizedEvents: unknown[] = [];
    const oversized = module.createQdevbotBridgeRouter({
      randomBytes: () => new Uint8Array(32),
      dispatch: async () => ({ value: "x".repeat(8 * 1024 * 1024 + 1) }),
      log: () => {},
    });
    const oversizedHandle = oversized.attach({ windowId: "window-size", deliver: (event) => oversizedEvents.push(event) });
    await expect(oversizedHandle.request(envelope("oversized-response"))).rejects.toBeDefined();
    try {
      oversized.publish({ windowId: "window-size", type: "completion", payload: { value: "x".repeat(8 * 1024 * 1024 + 1) } });
    } catch {
      // A synchronous size rejection and a fail-closed drop are both valid.
    }
    oversized.flush("window-size");
    expect(oversizedEvents).toEqual([]);
  });

  it("WB-BRIDGE-03 prioritizes critical events over bounded observation batches", async () => {
    const module = await bridgeModule();
    const eventsA: unknown[] = [];
    const router = module.createQdevbotBridgeRouter({ randomBytes: () => crypto.getRandomValues(new Uint8Array(32)), dispatch: async () => ({}), log: () => {} });
    router.attach({ windowId: "window-a", deliver: (event) => eventsA.push(event) });
    for (let index = 0; index < 1_000; index += 1) router.publish({ windowId: "window-a", type: "observation", payload: { index } });
    router.publish({ windowId: "window-a", type: "runtime.failed", payload: { code: "lost" } });
    router.publish({ windowId: "window-a", type: "approval", payload: { approvalId: "a" } });
    router.publish({ windowId: "window-a", type: "safety", payload: { state: "degraded" } });
    router.flush("window-a");
    expect(eventsA.slice(0, 3).map((event) => (event as { type: string }).type)).toEqual(["runtime.failed", "approval", "safety"]);
    expect(eventsA.length).toBeLessThan(1_004);

    const latency: number[] = [];
    for (let sample = 0; sample < 100; sample += 1) {
      const delivered: unknown[] = [];
      const candidate = module.createQdevbotBridgeRouter({ randomBytes: () => new Uint8Array(32), dispatch: async () => ({}), log: () => {} });
      candidate.attach({ windowId: `latency-${sample}`, deliver: (event) => delivered.push(event) });
      for (let index = 0; index < 1_000; index += 1) candidate.publish({ windowId: `latency-${sample}`, type: "observation", payload: { index } });
      const started = performance.now();
      candidate.publish({ windowId: `latency-${sample}`, type: "runtime.failed", payload: { sample } });
      candidate.flush(`latency-${sample}`);
      latency.push(performance.now() - started);
      expect((delivered[0] as { type: string }).type).toBe("runtime.failed");
    }
    const sorted = [...latency].sort((left, right) => left - right);
    expect(sorted[Math.ceil(sorted.length * 0.95) - 1]).toBeLessThanOrEqual(250);
    expect(sorted.at(-1)).toBeLessThanOrEqual(500);
  });

  it("WB-BRIDGE-04 isolates tokens, requests, responses, events, and deep links by window and generation", async () => {
    const module = await bridgeModule();
    const dispatch = vi.fn(async (request: Record<string, unknown>) => ({
      windowId: request.windowId,
      correlationId: request.correlationId,
      method: request.method,
    }));
    const eventsA: unknown[] = [];
    const eventsB: unknown[] = [];
    const router = module.createQdevbotBridgeRouter({ randomBytes: () => crypto.getRandomValues(new Uint8Array(32)), dispatch, log: () => {} });
    const handleA = router.attach({ windowId: "window-a", deliver: (event) => eventsA.push(event) });
    const handleB = router.attach({ windowId: "window-b", deliver: (event) => eventsB.push(event) });
    const [responseA, responseB] = await Promise.all([
      handleA.request({ correlationId: "same-id", method: "session.status", payload: { projectId: "a" } }),
      handleB.request({ correlationId: "same-id", method: "runtime.status", payload: { projectId: "b" } }),
    ]);
    expect(responseA).toEqual({ windowId: "window-a", correlationId: "same-id", method: "session.status" });
    expect(responseB).toEqual({ windowId: "window-b", correlationId: "same-id", method: "runtime.status" });
    expect(dispatch).toHaveBeenNthCalledWith(1, expect.objectContaining({ windowId: "window-a", correlationId: "same-id", method: "session.status" }));
    expect(dispatch).toHaveBeenNthCalledWith(2, expect.objectContaining({ windowId: "window-b", correlationId: "same-id", method: "runtime.status" }));
    router.publish({ windowId: "window-a", type: "deep-link", payload: { projectId: "a" } });
    router.publish({ windowId: "window-b", type: "completion", payload: { projectId: "b" } });
    router.flush("window-a");
    router.flush("window-b");
    expect(eventsA).toEqual([{ windowId: "window-a", type: "deep-link", payload: { projectId: "a" } }]);
    expect(eventsB).toEqual([{ windowId: "window-b", type: "completion", payload: { projectId: "b" } }]);
    router.rotate("window-a", "reload");
    await expect(handleA.request(envelope("stale-window-a"))).rejects.toMatchObject({ code: "STALE_BRIDGE_GENERATION" });
    await expect(handleB.request(envelope("window-b-still-live"))).resolves.toBeDefined();
    expect(JSON.stringify({ handleA, handleB, responseA, responseB, eventsA, eventsB })).not.toMatch(/capability|token/i);
  });

  it("keeps the compiled router capability out of its direct handle, event, result, and log interface", async () => {
    const logs: unknown[] = [];
    const events: unknown[] = [];
    const capabilityBytes = new Uint8Array(32).fill(0xab);
    const module = await bridgeModule();
    const router = module.createQdevbotBridgeRouter({
      randomBytes: () => capabilityBytes,
      dispatch: async () => ({
        status: "ok",
        diagnostic: { phase: "running", detail: "redacted" },
        audit: { action: "config.get", outcome: "ok" },
        artifact: { path: "diagnostics/export.json.gz", sha256: "a".repeat(64) },
        url: "qdevbot-desktop://open?projectId=p1",
      }),
      log: (record) => logs.push(record),
    });
    const handle = router.attach({ windowId: "window-a", deliver: (event) => events.push(event) });
    const result = await handle.request(envelope("secret-scan"));
    for (const [type, payload] of [
      ["completion", { message: "done" }],
      ["diagnostic", { phase: "running" }],
      ["crash", { component: "webview", recovered: true }],
      ["notification", { family: "completion", notificationId: "n1" }],
      ["deep-link", { url: "qdevbot-desktop://open?projectId=p1" }],
      ["audit", { action: "config.get", outcome: "ok" }],
      ["artifact", { path: "diagnostics/export.json.gz", sha256: "a".repeat(64) }],
    ] as const) router.publish({ windowId: "window-a", type, payload });
    router.flush("window-a");
    const corpus = JSON.stringify({
      handle,
      result,
      events,
      logs,
    });
    expect(corpus).not.toContain(Buffer.from(capabilityBytes).toString("hex"));
    expect(corpus).not.toContain(Buffer.from(capabilityBytes).toString("base64"));
  });

  it("WB-SAFE-SRC-02 keeps Emergency Stop host-owned while permitting normal Stop and analysis Stop", async () => {
    const module = await bridgeModule();
    const dispatch = vi.fn(async () => ({ ok: true }));
    const handle = module.createQdevbotBridgeRouter({ randomBytes: () => new Uint8Array(32), dispatch, log: () => {} })
      .attach({ windowId: "window-a", deliver: () => {} });
    await expect(handle.request({ correlationId: "preview", method: "experiment.stop.preview", payload: {} })).resolves.toEqual({ ok: true });
    await expect(handle.request({ correlationId: "stop", method: "experiment.stop", payload: {} })).resolves.toEqual({ ok: true });
    await expect(handle.request({ correlationId: "estop", method: "experiment.emergencyStop", payload: {} })).rejects.toMatchObject({ code: "HOST_SAFETY_AUTHORITY" });
    await expect(handle.request({ correlationId: "analysis-stop", method: "session.stop", payload: {} })).resolves.toEqual({ ok: true });
    expect(dispatch).toHaveBeenCalledTimes(3);
  });
});

type PolicyResult<T> = { ok: true; value: T } | { ok: false; code: string };

describe("prepared Code OSS executable URL, path, restore, and lifecycle policies", () => {
  it("WB-DEEP-01 accepts exact entity links and rejects the malicious corpus", async () => {
    const { parseQdevbotDeepLink } = await importPreparedModule<{ parseQdevbotDeepLink(url: string): PolicyResult<Record<string, unknown>> }>(
      "vs/workbench/contrib/qdevbot/common/qdevbotDeepLink.js",
    );
    expect(parseQdevbotDeepLink("qdevbot-desktop://open?projectId=p%2D1&experimentId=e1&sessionId=s1")).toEqual({
      ok: true,
      value: { route: "open", projectId: "p-1", experimentId: "e1", sessionId: "s1" },
    });
    for (const input of [
      "https://example.invalid/open?projectId=p1",
      "qdevbot-desktop://open/../../etc/passwd",
      "qdevbot-desktop://user:password@open?projectId=p1",
      "qdevbot-desktop://open?projectId=a&projectId=b",
      "qdevbot-desktop://open?projectId=%252Ftmp",
      "qdevbot-desktop://open?projectId=x#fragment",
      "qdevbot-desktop://open?command=workbench.action.terminal.new",
      `qdevbot-desktop://open?projectId=${"a".repeat(4_097)}`,
    ]) expect(parseQdevbotDeepLink(input)).toMatchObject({ ok: false });
  });

  it("WB-PICK-01 canonicalizes every path kind and rejects cancellation, roots, HOME, state, and symlink escapes", async () => {
    const { validateQdevbotSelectedPath } = await importPreparedModule<{
      validateQdevbotSelectedPath(input: Record<string, unknown>): PolicyResult<string>;
    }>("vs/workbench/contrib/qdevbot/common/qdevbotPathPolicy.js");
    const base = { home: "/Users/tester", productState: "/Users/tester/.qdevbot", legacyWorkspace: "/Users/tester/.qdevbot/workspace" };
    for (const kind of ["open-project", "new-project", "station", "driver", "runtime", "diagnostics-export", "output", "import"]) {
      expect(validateQdevbotSelectedPath({ ...base, kind, selected: `/Users/tester/work/${kind}`, canonical: `/Users/tester/work/${kind}` })).toEqual({ ok: true, value: `/Users/tester/work/${kind}` });
    }
    for (const candidate of [
      { selected: null, canonical: null },
      { selected: "/", canonical: "/" },
      { selected: "/Users/tester", canonical: "/Users/tester" },
      { selected: "/Users/tester/.qdevbot", canonical: "/Users/tester/.qdevbot" },
      { selected: "/Users/tester/.qdevbot/workspace", canonical: "/Users/tester/.qdevbot/workspace" },
      { selected: "/Users/tester/work/link", canonical: "/private/etc" },
    ]) expect(validateQdevbotSelectedPath({ ...base, kind: "open-project", ...candidate })).toMatchObject({ ok: false });

    const windowsBase = { home: "C:\\Users\\tester", productState: "C:\\Users\\tester\\.qdevbot", legacyWorkspace: "C:\\Users\\tester\\.qdevbot\\workspace" };
    expect(validateQdevbotSelectedPath({ ...windowsBase, kind: "open-project", selected: "C:\\Users\\tester\\work\\p1", canonical: "C:\\Users\\tester\\work\\p1" })).toMatchObject({ ok: true });
    expect(validateQdevbotSelectedPath({ ...windowsBase, kind: "open-project", selected: "C:\\", canonical: "C:\\" })).toMatchObject({ ok: false });
    expect(validateQdevbotSelectedPath({ ...windowsBase, kind: "open-project", selected: "\\\\server\\share", canonical: "\\\\server\\share" })).toMatchObject({ ok: false });
  });

  it("WB-RESTORE-01 consumes legacy/stock state without an editor or placeholder", async () => {
    const { sanitizeQdevbotRestore } = await importPreparedModule<{
      sanitizeQdevbotRestore(input: Record<string, unknown>): Record<string, unknown>;
    }>("vs/workbench/contrib/qdevbot/common/qdevbotRestorePolicy.js");
    const result = sanitizeQdevbotRestore({
      editors: [{ typeId: "qdevbot.workspace", resource: "qdevbot://workspace" }, { typeId: "workbench.editors.textResourceEditorInput", resource: "file:///tmp/secret" }],
      panels: ["workbench.panel.terminal"],
      views: ["workbench.view.explorer"],
      qdevbot: { projectId: "p1", experimentId: "e1", sessionId: "s1" },
    });
    expect(result).toEqual({ qdevbot: { projectId: "p1", experimentId: "e1", sessionId: "s1" }, editors: [], panels: [], views: [] });
    expect(JSON.stringify(result)).not.toMatch(/qdevbot\.workspace|file:\/\/|placeholder|unknown editor/i);
  });

  it("WB-LIFE-01 closes/reopens/recovers without replaying uncertain work", async () => {
    const { reduceQdevbotLifecycle } = await importPreparedModule<{
      reduceQdevbotLifecycle(state: Record<string, unknown>, event: Record<string, unknown>): { state: Record<string, unknown>; effects: string[] };
    }>("vs/workbench/contrib/qdevbot/common/qdevbotLifecycleState.js");
    let current: Record<string, unknown> = { windows: 1, sessionId: "s1", ownerRevision: 9, uncertainOperationIds: ["op-1"], bridgeGeneration: 1 };
    for (const event of [{ type: "window.closed" }, { type: "application.reopen" }, { type: "webview.crashed" }, { type: "extensionHost.recovered" }]) {
      const transition = reduceQdevbotLifecycle(current, event);
      expect(transition.effects).not.toContain("replay-operation");
      current = transition.state;
    }
    expect(current).toMatchObject({ windows: 1, sessionId: "s1", ownerRevision: 9 });
    expect(current.bridgeGeneration).toBe(3);
    expect(current.uncertainOperationIds).toEqual(["op-1"]);
  });
});

describe("prepared Code OSS native safety authority", () => {
  it("WB-SAFE-UNIT-01 binds sender/owner/revision/expiry and deduplicates operation IDs", async () => {
    const { QdevbotSafetyAuthority } = await importPreparedModule<{
      QdevbotSafetyAuthority: new (input: Record<string, unknown>) => {
        previewStop(input: Record<string, unknown>): Promise<PolicyResult<{ token: string }>>;
        executeStop(input: Record<string, unknown>): Promise<PolicyResult<Record<string, unknown>>>;
        executeEmergencyStop(input: Record<string, unknown>): Promise<PolicyResult<Record<string, unknown>>>;
      };
    }>("vs/code/electron-main/qdevbotSafetyMain.js");
    let now = 1_000;
    const dispatch = vi.fn(async () => ({ terminal: true }));
    const authority = new QdevbotSafetyAuthority({
      now: () => now,
      attestSender: (senderId: number) => senderId === 7,
      currentOwner: () => ({ ownerId: "owner-1", revision: 11 }),
      dispatch,
    });
    await expect(authority.previewStop({ senderId: 8, ownerId: "owner-1", revision: 11 })).resolves.toMatchObject({ ok: false });
    const preview = await authority.previewStop({ senderId: 7, ownerId: "owner-1", revision: 11 });
    expect(preview.ok).toBe(true);
    if (!preview.ok) throw new Error("valid preview was rejected");
    await expect(authority.executeStop({ senderId: 7, ownerId: "owner-2", revision: 11, previewToken: preview.value.token, operationId: "op-stale-owner" })).resolves.toMatchObject({ ok: false });
    await expect(authority.executeStop({ senderId: 7, ownerId: "owner-1", revision: 10, previewToken: preview.value.token, operationId: "op-stale-revision" })).resolves.toMatchObject({ ok: false });
    now = 1_000_000;
    await expect(authority.executeStop({ senderId: 7, ownerId: "owner-1", revision: 11, previewToken: preview.value.token, operationId: "op-expired" })).resolves.toMatchObject({ ok: false });
    expect(dispatch).not.toHaveBeenCalled();

    now = 2_000;
    const validPreview = await authority.previewStop({ senderId: 7, ownerId: "owner-1", revision: 11 });
    if (!validPreview.ok) throw new Error("valid preview was rejected");
    const operation = { senderId: 7, ownerId: "owner-1", revision: 11, previewToken: validPreview.value.token, operationId: "op-once" };
    const [first, retry] = await Promise.all([authority.executeStop(operation), authority.executeStop(operation)]);
    expect(first).toEqual(retry);
    expect(dispatch).toHaveBeenCalledTimes(1);
    await expect(authority.executeEmergencyStop({ senderId: 8, ownerId: "owner-1", revision: 11, operationId: "estop-bad-sender" })).resolves.toMatchObject({ ok: false });
    await expect(authority.executeEmergencyStop({ senderId: 7, ownerId: "owner-1", revision: 10, operationId: "estop-stale-owner" })).resolves.toMatchObject({ ok: false });
    await authority.executeEmergencyStop({ senderId: 7, ownerId: "owner-1", revision: 11, operationId: "estop-once" });
    await authority.executeEmergencyStop({ senderId: 7, ownerId: "owner-1", revision: 11, operationId: "estop-once" });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("WB-SAFE-UNIT-02 exchanges real supervisor envelopes and never replays a disconnected request", async () => {
    const stateRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-main-client-")));
    const runtimeDirectory = join(stateRoot, "runtime", "desktop-supervisor");
    mkdirSync(runtimeDirectory, { recursive: true, mode: 0o700 });
    chmodSync(runtimeDirectory, 0o700);
    const pipeKey: WindowsNamedPipeKey | undefined = process.platform === "win32"
      ? writeWindowsNamedPipeKey(runtimeDirectory)
      : undefined;
    const received: Array<Record<string, unknown>> = [];
    let disconnectRequestId = "";
    const server = createServer((socket) => {
      let buffer = "";
      socket.on("error", () => {});
      const consume = (chunk: Buffer): void => {
        buffer += chunk.toString("utf8");
        for (;;) {
          const newline = buffer.indexOf("\n");
          if (newline < 0) break;
          const request = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
          buffer = buffer.slice(newline + 1);
          received.push(request);
          if (request.method === "disconnect.once") {
            disconnectRequestId = String(request.requestId);
            socket.destroy();
          } else {
            socket.write(`${JSON.stringify({ schemaVersion: "1.0.0", requestId: request.requestId, ok: true, payload: { method: request.method } })}\n`);
          }
        }
      };
      void (async () => {
        if (pipeKey) await authenticateWindowsNamedPipeClient(socket, pipeKey.value);
        socket.on("data", consume);
      })().catch(() => socket.destroy());
    });
    const previousHome = process.env.QDEVBOT_HOME;
    process.env.QDEVBOT_HOME = stateRoot;
    const extensionRoot = join(stateRoot, "qdevbot-desktop");
    const adapterRoot = join(extensionRoot, "adapter");
    mkdirSync(adapterRoot, { recursive: true, mode: 0o700 });
    const supervisorEntrypoint = join(adapterRoot, "supervisor.js");
    writeFileSync(supervisorEntrypoint, "// test fixture: the server is supplied in-process\n", { mode: 0o600 });
    writeFileSync(
      join(extensionRoot, "INSTALL-MANIFEST.json"),
      `${JSON.stringify({ payloadSha256: "0".repeat(64) })}\n`,
      { mode: 0o600 },
    );
    installWindowsPipeProxyFixture(adapterRoot);
    let client: { socketPath: string; request(method: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>; dispose(): void } | undefined;
    try {
      const { QdevbotMainSupervisorClient } = await importPreparedModule<{
        QdevbotMainSupervisorClient: new (supervisorEntrypoint: string) => {
          socketPath: string;
          request(method: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
          dispose(): void;
        };
      }>("vs/code/electron-main/qdevbotMainSupervisorClient.js");
      client = new QdevbotMainSupervisorClient(supervisorEntrypoint);
      server.listen(client.socketPath);
      await once(server, "listening");
      writeFileSync(join(runtimeDirectory, "qdevbot-desktop.pid"), `${process.pid}\n`, { mode: 0o600 });
      if (process.platform !== "win32") chmodSync(client.socketPath, 0o600);
      await expect(client.request("desktop.state.get", {})).resolves.toMatchObject({ ok: true, payload: { method: "desktop.state.get" } });
      await expect(client.request("disconnect.once", { operationId: "op-1" }, 2_000)).rejects.toThrow(/not replayed/i);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(received.filter((request) => request.requestId === disconnectRequestId)).toHaveLength(1);
      expect(received[0]).toMatchObject({ schemaVersion: "1.0.0", sessionId: null, method: "desktop.state.get", payload: {} });
      client.dispose();
    } finally {
      client?.dispose();
      if (previousHome === undefined) delete process.env.QDEVBOT_HOME;
      else process.env.QDEVBOT_HOME = previousHome;
      if (server.listening) {
        await new Promise<void>((resolvePromise, rejectPromise) => server.close((error) => (
          error ? rejectPromise(error) : resolvePromise()
        )));
      }
      if (client && process.platform !== "win32") rmSync(client.socketPath, { force: true });
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});

describe("prepared Code OSS notification, Jupyter, and Terminal boundaries", () => {
  it("WB-NOTIFY-01 maps and deduplicates redacted supervisor events without a WebApp dependency", async () => {
    const { QdevbotBackgroundNotifications } = await importPreparedModule<{
      QdevbotBackgroundNotifications: new (input: Record<string, unknown>) => {
        handleSupervisorEvent(event: Record<string, unknown>): void;
        activate(notificationId: string): Promise<void>;
      };
    }>("vs/code/electron-main/qdevbotBackgroundNotifications.js");
    const shown: Array<Record<string, unknown>> = [];
    const links: string[] = [];
    let visible = false;
    const notifications = new QdevbotBackgroundNotifications({
      show: (notification: Record<string, unknown>) => shown.push(notification),
      openDeepLink: async (link: string) => {
        await Promise.resolve();
        links.push(link);
      },
      hasVisibleWindow: () => visible,
    });
    const events = [
      { eventId: "event-approval", eventType: "approval.pending", payload: { approvalId: "a1", summary: "Bearer secret-token" } },
      { eventId: "event-completed", eventType: "measurement.progress", payload: { measurementId: "m1", status: "completed", completed: 10, total: 10 } },
      { eventId: "event-failed", eventType: "measurement.progress", payload: { measurementId: "m2", status: "failed", completed: 3, total: 10 } },
      { eventId: "event-runtime-failed", eventType: "runtime.failed", payload: { component: "kernel", detail: "api_key=secret-token" } },
      { eventId: "event-runtime-recovered", eventType: "runtime.recovered", payload: { component: "kernel" } },
      { eventId: "event-safety", eventType: "safety.locked", payload: { operationId: "op1", failedInstruments: ["dac", "lockin"], summary: "token: secret-token" } },
    ].map((event) => ({ ...event, projectId: "p1", experimentId: "e1", sessionId: "s1", title: "Bearer secret-token", body: "authorization=secret-token" }));
    for (const event of events) {
      notifications.handleSupervisorEvent(event);
      notifications.handleSupervisorEvent(event);
    }
    expect(shown).toHaveLength(6);
    expect(JSON.stringify(shown)).not.toMatch(/secret-token|Bearer/i);
    expect(shown.every((item) => String(item.title).length <= 128 && String(item.body).length <= 512)).toBe(true);
    expect(shown.map((item) => item.title)).toEqual([
      "QDevBot: approval needed",
      "QDevBot: measurement completed",
      "QDevBot: measurement failed",
      "QDevBot: runtime failed",
      "QDevBot: runtime recovered",
      "QDevBot: safety lock — state unknown",
    ]);
    visible = true;
    notifications.handleSupervisorEvent({ eventId: "event-hidden", eventType: "approval.pending", payload: { approvalId: "a2" }, projectId: "p1" });
    expect(shown).toHaveLength(6);
    await Promise.all(shown.map((item) => notifications.activate(String(item.id))));
    expect(links).toHaveLength(6);
    expect(links.every((link) => link.startsWith("qdevbot-desktop://"))).toBe(true);
  });

  it("WB-JUPYTER-01 accepts only the attested active loopback process and exact token digest", async () => {
    const { validateQdevbotJupyterFrame } = await importPreparedModule<{
      validateQdevbotJupyterFrame(input: Record<string, unknown>): PolicyResult<string>;
    }>("vs/workbench/contrib/qdevbot/common/qdevbotJupyterPolicy.js");
    const valid = {
      projectId: "p1", sessionId: "s1", activeProjectId: "p1", activeSessionId: "s1",
      url: "http://127.0.0.1:43123/lab/tree/run.ipynb?token=secret", pid: 444, attestedPid: 444,
      attestedOrigin: "http://127.0.0.1:43123", tokenDigest: "digest", attestedTokenDigest: "digest",
    };
    expect(validateQdevbotJupyterFrame(valid)).toEqual({ ok: true, value: valid.url });
    for (const change of [
      { activeProjectId: "p2" }, { activeSessionId: "s2" }, { attestedPid: 445 },
      { attestedOrigin: "http://127.0.0.1:43124" }, { attestedTokenDigest: "other" },
      { url: "http://localhost:43123/lab?token=secret" }, { url: "http://0.0.0.0:43123/lab?token=secret" },
      { url: "http://127.0.0.1:43123/../api?token=secret" },
    ]) expect(validateQdevbotJupyterFrame({ ...valid, ...change })).toMatchObject({ ok: false });
  });

  it("WB-TERM-01 permits only an active canonical Project cwd and strips secrets/loaders", async () => {
    const { createQdevbotTerminalLaunch } = await importPreparedModule<{
      createQdevbotTerminalLaunch(input: Record<string, unknown>): PolicyResult<{ cwd: string; env: Record<string, string> }>;
    }>("vs/workbench/contrib/qdevbot/common/qdevbotTerminalPolicy.js");
    const environment = { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", LANG: "en_US.UTF-8", OPENAI_API_KEY: "secret", TOKEN: "secret", QDEVBOT_CAPABILITY: "secret", NODE_OPTIONS: "--require bad", PYTHONPATH: "/tmp/bad" };
    const validInput = { projectPath: "/Users/tester/work/p1", activeProjectPath: "/Users/tester/work/p1", canonicalProjectPath: "/Users/tester/work/p1", home: "/Users/tester", productState: "/Users/tester/.qdevbot", environment };
    const valid = createQdevbotTerminalLaunch(validInput);
    expect(valid).toEqual({ ok: true, value: { cwd: "/Users/tester/work/p1", env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", LANG: "en_US.UTF-8" } } });
    for (const path of ["/", "/Users/tester", "/Users/tester/.qdevbot", "/Users/tester/.qdevbot/workspace", "/private/etc"]) {
      expect(createQdevbotTerminalLaunch({ ...validInput, projectPath: "/Users/tester/work/link", canonicalProjectPath: path })).toMatchObject({ ok: false });
    }
    expect(createQdevbotTerminalLaunch({ ...validInput, activeProjectPath: "/Users/tester/work/p2" })).toEqual({ ok: false, code: "INVALID_TERMINAL_CWD" });
    expect(createQdevbotTerminalLaunch({ ...validInput, environment: { PATH: "/usr/bin:/bin" } })).toEqual({ ok: false, code: "INVALID_TERMINAL_ENVIRONMENT" });

    const windowsEnvironment = { Path: "C:\\Windows\\System32", SYSTEMROOT: "C:\\Windows", COMSPEC: "C:\\Windows\\System32\\cmd.exe", UserProfile: "C:\\Users\\tester", OPENAI_API_KEY: "secret" };
    const windowsInput = { projectPath: "C:\\Users\\tester\\work\\p1", activeProjectPath: "C:\\Users\\tester\\work\\p1", canonicalProjectPath: "C:\\Users\\tester\\work\\p1", home: "C:\\Users\\tester", productState: "C:\\Users\\tester\\.qdevbot", environment: windowsEnvironment };
    expect(createQdevbotTerminalLaunch(windowsInput)).toEqual({ ok: true, value: { cwd: windowsInput.projectPath, env: { PATH: windowsEnvironment.Path, SystemRoot: windowsEnvironment.SYSTEMROOT, ComSpec: windowsEnvironment.COMSPEC, USERPROFILE: windowsEnvironment.UserProfile } } });
    expect(createQdevbotTerminalLaunch({ ...windowsInput, environment: { Path: windowsEnvironment.Path } })).toEqual({ ok: false, code: "INVALID_TERMINAL_ENVIRONMENT" });

    const { launchQdevbotAdvancedTerminal } = await importPreparedModule<{
      launchQdevbotAdvancedTerminal(
        input: Omit<typeof validInput, "projectPath">,
        terminalService: { createTerminal(options: unknown): Promise<{ instanceId: number }>; setActiveInstance(instance: unknown): void },
        focus: () => Promise<void>,
      ): Promise<void>;
    }>("vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotWorkbenchServices.js");
    const instance = { instanceId: 73 };
    const createTerminal = vi.fn(async () => instance);
    const setActiveInstance = vi.fn();
    const focus = vi.fn(async () => undefined);
    await launchQdevbotAdvancedTerminal({
      activeProjectPath: validInput.activeProjectPath,
      canonicalProjectPath: validInput.canonicalProjectPath,
      home: validInput.home,
      productState: validInput.productState,
      environment,
    }, { createTerminal, setActiveInstance }, focus);
    expect(createTerminal).toHaveBeenCalledTimes(1);
    expect(createTerminal).toHaveBeenCalledWith({
      config: {
        name: "p1 Project Terminal",
        cwd: "/Users/tester/work/p1",
        env: { PATH: "/usr/bin:/bin", SHELL: "/bin/zsh", LANG: "en_US.UTF-8" },
        executable: "/bin/zsh",
        name: "p1 Project Terminal",
        strictEnv: true,
        useShellEnvironment: false,
        ignoreConfigurationCwd: true,
        isExtensionOwnedTerminal: true,
      },
    });
    expect(setActiveInstance).toHaveBeenCalledWith(instance);
    expect(focus).toHaveBeenCalledTimes(1);

    createTerminal.mockClear();
    setActiveInstance.mockClear();
    focus.mockClear();
    await launchQdevbotAdvancedTerminal({
      activeProjectPath: windowsInput.activeProjectPath,
      canonicalProjectPath: windowsInput.canonicalProjectPath,
      home: windowsInput.home,
      productState: windowsInput.productState,
      environment: windowsEnvironment,
    }, { createTerminal, setActiveInstance }, focus);
    expect(createTerminal).toHaveBeenCalledWith({
      config: {
        name: "p1 Project Terminal",
        cwd: windowsInput.projectPath,
        env: {
          PATH: windowsEnvironment.Path,
          SystemRoot: windowsEnvironment.SYSTEMROOT,
          ComSpec: windowsEnvironment.COMSPEC,
          USERPROFILE: windowsEnvironment.UserProfile,
        },
        executable: windowsEnvironment.COMSPEC,
        strictEnv: true,
        useShellEnvironment: false,
        ignoreConfigurationCwd: true,
        isExtensionOwnedTerminal: true,
      },
    });
    expect(setActiveInstance).toHaveBeenCalledWith(instance);
    expect(focus).toHaveBeenCalledTimes(1);

    createTerminal.mockClear();
    await expect(launchQdevbotAdvancedTerminal({
      activeProjectPath: "/Users/tester/work/p2",
      canonicalProjectPath: validInput.canonicalProjectPath,
      home: validInput.home,
      productState: validInput.productState,
      environment,
    }, { createTerminal, setActiveInstance }, focus)).rejects.toThrow("INVALID_TERMINAL_CWD");
    expect(createTerminal).toHaveBeenCalledTimes(0);

    const sourcePath = (modulePath: string) => preparedCompiledPath(modulePath)
      .replace(`${sep}out-build${sep}`, `${sep}src${sep}`)
      .replace(/\.js$/, ".ts");
    const hostSourcePath = sourcePath("vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotWorkbenchHost.js");
    const servicesSourcePath = sourcePath("vs/workbench/contrib/qdevbot/electron-sandbox/qdevbotWorkbenchServices.js");
    const preparedRoot = servicesSourcePath.slice(0, servicesSourcePath.indexOf(`${sep}src${sep}`));
    const hostSource = readFileSync(hostSourcePath, "utf8");
    const servicesSource = readFileSync(servicesSourcePath, "utf8");
    const mainSource = readFileSync(join(preparedRoot, "src/vs/code/electron-main/app.ts"), "utf8");
    expect(hostSource).toContain("services.launchAdvancedTerminal(project.path)");
    expect(hostSource).not.toContain("workbench.action.terminal.newWithCwd");
    expect(servicesSource).toContain("strictEnv: true");
    expect(servicesSource).toContain("environment: sandboxApi.process.env");
    expect(servicesSource).toContain("ipcRenderer.invoke('vscode:qdevbotCanonicalProjectPath', activeProjectPath)");
    expect(servicesSource).not.toContain("canonicalProjectPath: activeProjectPath,");
    expect(mainSource).toContain("validatedIpcMain.handle('vscode:qdevbotCanonicalProjectPath'");
    expect(mainSource).toContain("qdevbotSupervisorClient!.request('desktop.state.get', {})");
    expect(mainSource).toContain("activeProjectPath !== projectPath");
    expect(mainSource).toContain("isAbsolute(projectPath)");
    expect(mainSource).not.toContain("projectPath.startsWith('/')");
    expect(mainSource).toContain("const canonical = realpathSync(projectPath)");
    expect(mainSource).toContain("canonical !== projectPath");
  });
});
