import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import type { ElectronApplication, Frame, Page } from "@playwright/test";
import { discoverPrimaryWorkbenchFrame, PRIMARY_FRAME_SELECTOR, PRIMARY_MOUNT_SELECTOR, PRIMARY_ROOT_SELECTOR } from "../support/frame-discovery.js";
import { startHeldProviderEndpoint } from "../support/held-provider-endpoint.js";
import { findPackagedExtensionHost, killPackagedExtensionHost } from "../support/native-faults.js";
import { launchPackagedApplication, rejectDevelopmentWindow, terminateIsolatedSupervisor, test, expect } from "../support/native-app.js";

function percentile95(samples: number[]): number {
  if (samples.length === 0) throw new Error("p95 requires at least one sample");
  const ordered = [...samples].sort((left, right) => left - right);
  return ordered[Math.ceil(ordered.length * 0.95) - 1]!;
}

function checkedTemporaryHome(path: string): string {
  const real = realpathSync(path);
  const temporaryRoot = realpathSync(tmpdir());
  const back = relative(temporaryRoot, real);
  if (!basename(real).startsWith("qdevbot-release-home-perf-") || back === ".." || back.startsWith(`..${sep}`)) {
    throw new Error(`Refusing to clean uncontrolled performance HOME: ${path}`);
  }
  return real;
}

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "qdevbot-release-home-perf-"));
  mkdirSync(join(home, "tmp"), { mode: 0o700 });
  return home;
}

async function cleanApp(app: ElectronApplication, home: string): Promise<void> {
  await app.close().catch(() => undefined);
  await terminateIsolatedSupervisor(home);
  rmSync(checkedTemporaryHome(home), { recursive: true, force: true });
}

function directoryBytes(root: string): number {
  let bytes = 0;
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) throw new Error(`Packaged WebApp asset cannot be a symlink: ${path}`);
      if (info.isDirectory()) visit(path);
      else if (info.isFile()) bytes += info.size;
    }
  };
  visit(root);
  return bytes;
}

type ProcessSample = { pid: number; ppid: number; cpu: number; rssKiB: number };

function processTreeSample(rootPid: number): { cpu: number; rssBytes: number } {
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,%cpu=,rss="], { encoding: "utf8" }).split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), cpu: Number(match[3]), rssKiB: Number(match[4]) }] : [];
  }) satisfies ProcessSample[];
  const pids = new Set([rootPid]);
  for (;;) {
    const next = rows.filter((row) => pids.has(row.ppid) && !pids.has(row.pid));
    if (next.length === 0) break;
    for (const row of next) pids.add(row.pid);
  }
  const owned = rows.filter((row) => pids.has(row.pid));
  return {
    cpu: owned.reduce((sum, row) => sum + row.cpu, 0),
    rssBytes: owned.reduce((sum, row) => sum + row.rssKiB * 1024, 0),
  };
}

async function topologySnapshot(app: ElectronApplication, page: Page): Promise<Record<string, unknown>> {
  const dom = await page.locator(PRIMARY_ROOT_SELECTOR).evaluate((root) => {
    const mount = root.querySelector("[data-qdevbot-webview-mount]");
    const frame = mount?.querySelector("iframe.webview");
    if (!mount || !frame) throw new Error("Primary topology is incomplete");
    const rootBox = root.getBoundingClientRect();
    const mountBox = mount.getBoundingClientRect();
    const frameBox = frame.getBoundingClientRect();
    return {
      rootCount: document.querySelectorAll("body > #qdevbot-primary-workbench").length,
      mountCount: root.querySelectorAll(":scope > [data-qdevbot-webview-mount]").length,
      frameCount: root.querySelectorAll(":scope > [data-qdevbot-webview-mount] > iframe.webview").length,
      root: [rootBox.x, rootBox.y, rootBox.width, rootBox.height],
      mount: [mountBox.x, mountBox.y, mountBox.width, mountBox.height],
      frame: [frameBox.x, frameBox.y, frameBox.width, frameBox.height],
    };
  });
  const processes = await app.evaluate(({ webContents }) => webContents.getAllWebContents().map((contents: { id: number; getURL(): string }) => ({ id: contents.id, url: contents.getURL() })));
  const internalWebviews = processes.filter((entry: { id: number; url: string }) => {
    try { return new URL(entry.url).protocol === "vscode-webview:"; } catch { return false; }
  });
  return { ...dom, internalWebviewIds: internalWebviews.map((entry: { id: number; url: string }) => entry.id) };
}

type PerfBridgeRecord = { receivedAt: number; direction: "inbound" | "outbound"; message: unknown };

async function installIndependentBridgeProbe(page: Page, frame: Frame): Promise<{ frame: Frame; records: PerfBridgeRecord[] }> {
  const bindingName = "__qdevbotPerfBridgeRecord";
  const records: PerfBridgeRecord[] = [];
  await page.exposeBinding(bindingName, (_source, value: { direction: "inbound" | "outbound"; message: unknown }) => {
    records.push({ receivedAt: performance.now(), ...value });
  });
  await page.addInitScript((recordName) => {
    const scope = globalThis as typeof globalThis & {
      acquireVsCodeApi?: () => { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): unknown };
      __qdevbotPerfApi?: { postMessage(message: unknown): void; getState(): unknown; setState(state: unknown): unknown };
      __qdevbotPerfResponses?: Array<{ id: string; receivedAt: number }>;
      [key: string]: unknown;
    };
    scope.__qdevbotPerfResponses = [];
    addEventListener("message", (event) => {
      const value = event.data as { response?: { requestId?: string } };
      const id = value?.response?.requestId;
      if (typeof id === "string" && id.startsWith("perf-probe-")) scope.__qdevbotPerfResponses!.push({ id, receivedAt: performance.now() });
      const binding = scope[recordName];
      if (typeof binding === "function") void (binding as (value: unknown) => Promise<unknown>)({ direction: "inbound", message: event.data });
    }, { capture: true });
    const acquire = scope.acquireVsCodeApi;
    if (!acquire) return;
    scope.acquireVsCodeApi = () => {
      const api = acquire();
      const wrapped = {
        postMessage(message: unknown): void {
          const binding = scope[recordName];
          if (typeof binding === "function") void (binding as (value: unknown) => Promise<unknown>)({ direction: "outbound", message });
          api.postMessage(message);
        },
        getState(): unknown { return api.getState(); },
        setState(state: unknown): unknown { return api.setState(state); },
      };
      scope.__qdevbotPerfApi = wrapped;
      return wrapped;
    };
  }, bindingName);
  await frame.evaluate(() => location.reload()).catch(() => undefined);
  return { frame: await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 90_000 }), records };
}

async function oneBridgeRoundTrip(frame: Frame): Promise<number> {
  const requestId = `perf-probe-${crypto.randomUUID()}`;
  await frame.evaluate((id) => {
    const scope = globalThis as typeof globalThis & { __qdevbotPerfApi?: { postMessage(message: unknown): void } };
    if (!scope.__qdevbotPerfApi) throw new Error("Independent bridge probe did not capture acquireVsCodeApi");
    scope.__qdevbotPerfApi.postMessage({
      channel: "desktop-request",
      request: { schemaVersion: "1.0.0", requestId: id, sessionId: null, method: "config.get", payload: {} },
    });
  }, requestId);
  await expect.poll(() => frame.evaluate((id) => (globalThis as typeof globalThis & { __qdevbotPerfResponses?: Array<{ id: string }> }).__qdevbotPerfResponses?.filter((value) => value.id === id).length ?? 0, requestId)).toBe(1);
  await frame.waitForTimeout(250);
  return frame.evaluate((id) => (globalThis as typeof globalThis & { __qdevbotPerfResponses?: Array<{ id: string }> }).__qdevbotPerfResponses?.filter((value) => value.id === id).length ?? 0, requestId);
}

function postDesktopRequests(frame: Frame, requests: Array<{
  schemaVersion: "1.0.0";
  requestId: string;
  sessionId: null;
  method: string;
  payload: Record<string, unknown>;
}>): Promise<void> {
  return frame.evaluate((values) => {
    const scope = globalThis as typeof globalThis & { __qdevbotPerfApi?: { postMessage(message: unknown): void } };
    if (!scope.__qdevbotPerfApi) throw new Error("Independent bridge probe did not capture acquireVsCodeApi");
    for (const request of values) scope.__qdevbotPerfApi.postMessage({ channel: "desktop-request", request });
  }, requests);
}

function responseFor(record: PerfBridgeRecord, requestId: string): { ok?: unknown; error?: { code?: unknown } } | null {
  const value = record.message as { channel?: unknown; response?: { requestId?: unknown; ok?: unknown; error?: { code?: unknown } } } | undefined;
  return record.direction === "inbound" && value?.channel === "desktop-response" && value.response?.requestId === requestId ? value.response : null;
}

function outgoingRequestId(record: PerfBridgeRecord): string | null {
  const value = record.message as { channel?: unknown; request?: { requestId?: unknown } } | undefined;
  return record.direction === "outbound" && value?.channel === "desktop-request" && typeof value.request?.requestId === "string"
    ? value.request.requestId
    : null;
}

function isExtensionHostPriorityFailure(record: PerfBridgeRecord, killedPid: number, retiredGeneration: number): boolean {
  const value = record.message as {
    channel?: unknown;
    event?: {
      schemaVersion?: unknown;
      eventId?: unknown;
      requestId?: unknown;
      eventType?: unknown;
      occurredAt?: unknown;
      payload?: { component?: unknown; summary?: unknown; recoverable?: unknown };
    };
    hostFailure?: { component?: unknown; cause?: unknown; processId?: unknown; retiredGeneration?: unknown };
  } | undefined;
  return record.direction === "inbound"
    && value?.channel === "desktop-event"
    && value.event?.schemaVersion === "1.0.0"
    && typeof value.event.eventId === "string"
    && value.event.eventId.length > 0
    && value.event.requestId === null
    && value.event.eventType === "runtime.failed"
    && typeof value.event.occurredAt === "string"
    && Number.isFinite(Date.parse(value.event.occurredAt))
    && value.event.payload?.component === "extension-host"
    && typeof value.event.payload.summary === "string"
    && /(?:exit|crash|terminated|killed)/i.test(value.event.payload.summary)
    && value.event.payload.recoverable === true
    && value.hostFailure?.component === "extension-host"
    && value.hostFailure.cause === "process-exit"
    && value.hostFailure.processId === killedPid
    && value.hostFailure.retiredGeneration === retiredGeneration;
}

function bridgeLifecycle(record: PerfBridgeRecord): { cause: unknown; generation: number } | null {
  const value = record.message as { channel?: unknown; lifecycle?: { cause?: unknown; generation?: unknown } } | undefined;
  if (record.direction !== "inbound" || value?.channel !== "qdevbot-bridge-lifecycle") return null;
  if (!Number.isSafeInteger(value.lifecycle?.generation) || (value.lifecycle?.generation as number) < 1) {
    throw new Error("Packaged performance probe observed a malformed bridge lifecycle generation");
  }
  return { cause: value.lifecycle?.cause, generation: value.lifecycle!.generation as number };
}

async function waitForReplacementExtensionHost(app: ElectronApplication, previousPid: number): Promise<void> {
  await expect.poll(() => {
    try { return findPackagedExtensionHost(app).pid; }
    catch { return previousPid; }
  }, { timeout: 90_000 }).not.toBe(previousPid);
}

async function packagedPriorityLatency(
  endpoint: Awaited<ReturnType<typeof startHeldProviderEndpoint>>,
  sample: number,
): Promise<number> {
  const home = makeHome();
  const app = await launchPackagedApplication(home);
  const barriers: Array<ReturnType<typeof endpoint.plan>> = [];
  try {
    const page = await app.firstWindow();
    rejectDevelopmentWindow(page);
    let frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 30_000 });
    const probe = await installIndependentBridgeProbe(page, frame);
    frame = probe.frame;
    const { records } = probe;
    await expect.poll(() => records.filter((record) => bridgeLifecycle(record) !== null).length).toBe(1);
    const baselineGeneration = bridgeLifecycle(records.find((record) => bridgeLifecycle(record) !== null)!)!.generation;

    const configureId = `perf-probe-configure-${sample}-${crypto.randomUUID()}`;
    await postDesktopRequests(frame, [{
      schemaVersion: "1.0.0",
      requestId: configureId,
      sessionId: null,
      method: "config.saveProvider",
      payload: {
        provider: "qdb-openai-bridge-fixture",
        baseUrl: endpoint.baseUrl,
        apiKey: "qdb-fixture-credential-never-export",
        defaultModel: "qdb-bridge-model",
        thinkingLevel: "xhigh",
      },
    }]);
    await expect.poll(() => records.filter((record) => responseFor(record, configureId)?.ok === true).length).toBe(1);

    const prefix = `perf-probe-priority-${sample}-${crypto.randomUUID()}`;
    const pendingIds = Array.from({ length: 64 }, (_, index) => `${prefix}-pending-${index}`);
    for (let index = 0; index < pendingIds.length; index += 1) barriers.push(endpoint.plan());
    await postDesktopRequests(frame, pendingIds.map((requestId) => ({
      schemaVersion: "1.0.0" as const,
      requestId,
      sessionId: null,
      method: "config.verifyProvider",
      payload: { provider: "qdb-openai-bridge-fixture" },
    })));
    expect(await barriers[0]!.reached, `sample ${sample} must latch a request from the exact 64-request ordinary backlog at the real provider boundary`)
      .toEqual({ method: "GET", url: "/v1/models" });
    await expect.poll(() => new Set(records.map(outgoingRequestId).filter((requestId): requestId is string => (
      requestId !== null && pendingIds.includes(requestId)
    ))).size).toBe(pendingIds.length);
    expect(records.filter((record) => pendingIds.some((requestId) => responseFor(record, requestId) !== null)), "all 64 ordinary requests must still be pending at the kill barrier").toEqual([]);

    const previousExtensionPid = findPackagedExtensionHost(app).pid;
    const barrierIndex = records.length;
    const startedAt = performance.now();
    expect(killPackagedExtensionHost(app)).toBe(previousExtensionPid);
    await expect.poll(() => records.slice(barrierIndex).filter((record) => (
      isExtensionHostPriorityFailure(record, previousExtensionPid, baselineGeneration)
    )).length, { timeout: 30_000 }).toBe(1);
    const priorityIndex = records.findIndex((record, index) => (
      index >= barrierIndex && isExtensionHostPriorityFailure(record, previousExtensionPid, baselineGeneration)
    ));
    const latency = records[priorityIndex]!.receivedAt - startedAt;
    await expect.poll(() => new Set(records.slice(barrierIndex).flatMap((record) => pendingIds.filter((requestId) => (
      responseFor(record, requestId)?.error?.code === "STALE_BRIDGE_GENERATION"
    )))).size, { timeout: 90_000 }).toBe(pendingIds.length);
    for (const requestId of pendingIds) {
      expect(records.slice(barrierIndex).filter((record) => responseFor(record, requestId)?.error?.code === "STALE_BRIDGE_GENERATION"), `${requestId} must receive one terminal stale-generation result`).toHaveLength(1);
    }
    const firstTerminalIndex = records.findIndex((record, index) => index >= barrierIndex && pendingIds.some((requestId) => (
      responseFor(record, requestId)?.error?.code === "STALE_BRIDGE_GENERATION"
    )));
    expect(firstTerminalIndex, "a real priority failure must be delivered before ordinary pending RPC termination").toBeGreaterThan(priorityIndex);
    await expect.poll(() => records.slice(barrierIndex).filter((record) => {
      const lifecycle = bridgeLifecycle(record);
      return lifecycle?.cause === "extension-host-recovery" && lifecycle.generation === baselineGeneration + 1;
    }).length, { timeout: 90_000 }).toBe(1);
    barriers.forEach((barrier) => barrier.release());
    await waitForReplacementExtensionHost(app, previousExtensionPid);
    await expect(page.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-bridge-state", "attached", { timeout: 90_000 });
    frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 90_000 });
    expect(await oneBridgeRoundTrip(frame), `priority sample ${sample} must recover one fresh bridge response`).toBe(1);
    return latency;
  } finally {
    barriers.forEach((barrier) => barrier.release());
    await cleanApp(app, home);
  }
}

test("WB-PKG-PERF-01 independently meets every cold-start/layout/asset/DOM/CPU/RSS/reload and single-attachment budget", async () => {
  const coldStarts: number[] = [];
  for (let index = 0; index < 5; index += 1) {
    const home = makeHome();
    const startedAt = performance.now();
    const app = await launchPackagedApplication(home);
    try {
      const window = await app.firstWindow();
      rejectDevelopmentWindow(window);
      const frame = await discoverPrimaryWorkbenchFrame(window, { timeoutMs: 10_000 });
      await expect(window.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-state", "live");
      await expect(frame.getByTestId("action-open")).toBeVisible();
      coldStarts.push(performance.now() - startedAt);
    } finally {
      await cleanApp(app, home);
    }
  }
  expect(percentile95(coldStarts)).toBeLessThanOrEqual(5_000);

  const home = makeHome();
  const app = await launchPackagedApplication(home);
  try {
    const page = await app.firstWindow();
    rejectDevelopmentWindow(page);
    let frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 30_000 });
    frame = (await installIndependentBridgeProbe(page, frame)).frame;
    const applicationPid = app.process().pid;
    if (!applicationPid) throw new Error("Packaged QDevBot application PID is unavailable");
    const appPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!));
    const webAppAssets = join(appPath, "Contents", "Resources", "app", "extensions", "qdevbot-desktop", "webview-ui");
    expect(directoryBytes(webAppAssets)).toBeLessThanOrEqual(2 * 1024 * 1024);
    expect(await frame.locator("*").count()).toBeLessThanOrEqual(15_000);

    const resizeSamples: number[] = [];
    for (const [width, height] of [[1100, 720], [1280, 800], [1440, 900], [1000, 700], [1280, 800]]) {
      const settled = page.evaluate(() => new Promise<number>((resolvePromise, reject) => {
        const root = document.querySelector("#qdevbot-primary-workbench");
        const mount = root?.querySelector("[data-qdevbot-webview-mount]");
        const frame = mount?.querySelector("iframe.webview");
        if (!root || !mount || !frame) throw new Error("Primary topology is incomplete during resize");
        const startedAt = performance.now();
        const deadline = startedAt + 2_000;
        const initialRoot = root.getBoundingClientRect();
        let observer: ResizeObserver;
        const check = () => requestAnimationFrame(() => {
          const mountBox = mount.getBoundingClientRect();
          const frameBox = frame.getBoundingClientRect();
          const rootBox = root.getBoundingClientRect();
          const changed = Math.abs(rootBox.width - initialRoot.width) > 0.5 || Math.abs(rootBox.height - initialRoot.height) > 0.5;
          if (changed && Math.abs(mountBox.x - frameBox.x) <= 0.5 && Math.abs(mountBox.y - frameBox.y) <= 0.5
            && Math.abs(mountBox.width - frameBox.width) <= 0.5 && Math.abs(mountBox.height - frameBox.height) <= 0.5) {
            observer.disconnect();
            resolvePromise(performance.now() - startedAt);
          } else if (performance.now() >= deadline) {
            observer.disconnect();
            reject(new Error("root/slot/frame geometry did not settle"));
          }
        });
        observer = new ResizeObserver(check);
        for (const element of [root, mount, frame]) observer.observe(element);
      }));
      await app.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentSize(size[0], size[1], false), [width, height]);
      resizeSamples.push(await settled);
      const snapshot = await topologySnapshot(app, page);
      expect(snapshot).toMatchObject({ rootCount: 1, mountCount: 1, frameCount: 1 });
      expect(snapshot.mount).toEqual(snapshot.frame);
      expect((snapshot.internalWebviewIds as number[])).toHaveLength(1);
    }
    expect(percentile95(resizeSamples)).toBeLessThanOrEqual(100);

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5_000));
    const idle: Array<{ cpu: number; rssBytes: number }> = [];
    for (let index = 0; index < 10; index += 1) {
      idle.push(processTreeSample(applicationPid));
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    }
    expect(percentile95(idle.map((sample) => sample.cpu))).toBeLessThanOrEqual(10);
    const baselineRss = percentile95(idle.map((sample) => sample.rssBytes));
    expect(baselineRss).toBeLessThanOrEqual(1024 * 1024 * 1024);

    const extensionHostPid = findPackagedExtensionHost(app).pid;
    for (let index = 0; index < 20; index += 1) {
      await frame.evaluate(() => location.reload()).catch(() => undefined);
      frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 30_000 });
      const snapshot = await topologySnapshot(app, page);
      expect(snapshot).toMatchObject({ rootCount: 1, mountCount: 1, frameCount: 1 });
      expect(snapshot.mount).toEqual(snapshot.frame);
      expect((snapshot.internalWebviewIds as number[])).toHaveLength(1);
      expect(findPackagedExtensionHost(app).pid).toBe(extensionHostPid);
      expect(await oneBridgeRoundTrip(frame), `reload ${index + 1} must have one bridge/router response`).toBe(1);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
    expect(processTreeSample(applicationPid).rssBytes).toBeLessThanOrEqual(baselineRss * 1.15);
  } finally {
    await cleanApp(app, home);
  }

  await test.step("packaged live runtime-failure delivery meets p95/max over twenty fresh exact-64 pending backlogs", async () => {
    const endpoint = await startHeldProviderEndpoint();
    try {
      const samples: number[] = [];
      for (let index = 0; index < 20; index += 1) samples.push(await packagedPriorityLatency(endpoint, index));
      expect(percentile95(samples)).toBeLessThanOrEqual(250);
      expect(Math.max(...samples)).toBeLessThanOrEqual(500);
    } finally {
      await endpoint.close();
    }
  });
});
