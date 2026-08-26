import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import type { ElectronApplication, Frame, Page } from "@playwright/test";
import { discoverPrimaryWorkbenchFrame, PRIMARY_FRAME_SELECTOR, PRIMARY_MOUNT_SELECTOR, PRIMARY_ROOT_SELECTOR } from "../support/frame-discovery.js";
import { startHeldProviderEndpoint } from "../support/held-provider-endpoint.js";
import { findPackagedExtensionHost, killPackagedExtensionHost } from "../support/native-faults.js";
import { launchPackagedApplication, packagedAppRoot, rejectDevelopmentWindow, terminateIsolatedSupervisor, test, expect } from "../support/native-app.js";
import { windowsProcessPerformanceTable } from "../support/windows-shell.js";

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

type ProcessSample = { pid: number; ppid: number; cpu: number; rssKiB: number; command: string };

function processTreeSample(rootPid: number): { cpu: number; rssBytes: number; processes: ProcessSample[] } {
  const rows = process.platform === "win32"
    ? windowsProcessPerformanceTable().map((row) => ({
      pid: row.pid,
      ppid: row.ppid,
      cpu: row.cpu,
      rssKiB: row.workingSetBytes / 1024,
      command: row.command,
    }))
    : execFileSync("/bin/ps", ["-axo", "pid=,ppid=,%cpu=,rss=,command="], { encoding: "utf8" }).split("\n").flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(.+)$/);
      return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), cpu: Number(match[3]), rssKiB: Number(match[4]), command: match[5] }] : [];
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
    processes: owned.sort((left, right) => right.rssKiB - left.rssKiB),
  };
}

function processTreePhysicalFootprint(sample: ReturnType<typeof processTreeSample>): number {
  if (process.platform === "win32") return sample.rssBytes;
  const output = execFileSync("/usr/bin/footprint", [
    ...sample.processes.flatMap((process) => ["--pid", String(process.pid)]),
    "--noCategories",
    "--format",
    "bytes",
  ], { encoding: "utf8" });
  const footprints = [...output.matchAll(/phys_footprint:\s+(\d+) B/g)].map((match) => Number(match[1]));
  if (footprints.length !== sample.processes.length || footprints.some((bytes) => !Number.isFinite(bytes))) {
    throw new Error(`macOS footprint omitted a live package process: ${output.slice(0, 2_000)}`);
  }
  return footprints.reduce((sum, bytes) => sum + bytes, 0);
}

async function topologySnapshot(page: Page): Promise<Record<string, unknown>> {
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
  const frameElement = await page.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_FRAME_SELECTOR).elementHandle();
  const internalWebview = await frameElement?.contentFrame();
  return {
    ...dom,
    internalWebviewUrl: internalWebview?.url() ?? null,
  };
}

async function discoverVisibleWelcomeFrame(page: Page, timeoutMs = 30_000): Promise<Frame> {
  const deadline = Date.now() + timeoutMs;
  let diagnostic = "no active WebApp frame";
  do {
    try {
      const candidate = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 1_000, pollIntervalMs: 50 });
      const welcomeCount = await candidate.getByTestId("action-open").count();
      diagnostic = `${candidate.url()} action-open=${welcomeCount}`;
      if (welcomeCount === 1 && await candidate.getByTestId("action-open").isVisible()) return candidate;
    } catch (error) {
      diagnostic = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  } while (Date.now() < deadline);
  throw new Error(`Reloaded WebApp did not restore its visible Welcome surface: ${diagnostic}`);
}

async function reloadWebAppThroughProductShortcut(page: Page): Promise<void> {
  await page.keyboard.press(process.platform === "win32" ? "Control+R" : "Meta+R");
}

type PerfBridgeRecord = { receivedAt: number; message: unknown };

async function attachIndependentBridgeObserver(frame: Frame): Promise<void> {
  await frame.evaluate(() => {
    const scope = globalThis as typeof globalThis & {
      __qdevbotPerfBridgeRecords?: PerfBridgeRecord[];
      __qdevbotPerfBridgeObserverInstalled?: boolean;
    };
    if (scope.__qdevbotPerfBridgeObserverInstalled) return;
    scope.__qdevbotPerfBridgeObserverInstalled = true;
    scope.__qdevbotPerfBridgeRecords = [];
    addEventListener("message", (event) => {
      scope.__qdevbotPerfBridgeRecords!.push({ receivedAt: Date.now(), message: event.data });
    }, { capture: true });
  });
}

async function installIndependentBridgeProbe(page: Page): Promise<Frame> {
  const frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 30_000 });
  await attachIndependentBridgeObserver(frame);
  return frame;
}

async function readBridgeRecords(frame: Frame): Promise<PerfBridgeRecord[]> {
  return await frame.evaluate(() => (
    (globalThis as typeof globalThis & { __qdevbotPerfBridgeRecords?: PerfBridgeRecord[] }).__qdevbotPerfBridgeRecords ?? []
  ));
}

function desktopResponses(records: PerfBridgeRecord[], startIndex = 0): Array<{ requestId: string; ok: unknown; errorCode: unknown }> {
  return records.slice(startIndex).flatMap((record) => {
    const value = record.message as { channel?: unknown; response?: { requestId?: unknown; ok?: unknown; error?: { code?: unknown } } } | undefined;
    return value?.channel === "desktop-response"
      && typeof value.response?.requestId === "string"
      ? [{ requestId: value.response.requestId, ok: value.response.ok, errorCode: value.response.error?.code }]
      : [];
  });
}

async function openSettingsAndObserveResponses(frame: Frame): Promise<void> {
  const startIndex = (await readBridgeRecords(frame)).length;
  await frame.getByTestId("open-settings").click();
  await expect(frame.getByTestId("settings-current")).toBeVisible();
  await expect.poll(async () => desktopResponses(await readBridgeRecords(frame), startIndex).length).toBeGreaterThanOrEqual(2);
  await frame.waitForTimeout(250);
  const responses = desktopResponses(await readBridgeRecords(frame), startIndex);
  expect(new Set(responses.map((response) => response.requestId)).size, "one user-visible Settings load cannot receive duplicate router responses")
    .toBe(responses.length);
}

async function configureHeldProviderThroughUi(frame: Frame, baseUrl: string): Promise<string> {
  await frame.getByTestId("open-settings").click();
  const form = frame.getByTestId("save-provider-form");
  await expect(form).toBeVisible();
  const provider = "qdb-openai-bridge-fixture";
  const modelReference = `${provider}/gpt-5.6-terra`;
  await form.getByTestId("settings-model-select").fill(modelReference);
  await form.getByLabel("Provider", { exact: true }).fill(provider);
  await form.getByLabel("Base URL", { exact: true }).fill(baseUrl);
  await form.getByLabel("API key").fill("qdb-fixture-credential-never-export");
  await form.getByTestId("settings-effort-select").selectOption("xhigh");
  await form.getByRole("button", { name: "Save provider", exact: true }).click();
  await expect(frame.getByTestId(`provider-${provider}`)).toBeVisible();
  return provider;
}

async function dispatchProviderVerificationBacklog(frame: Frame, provider: string, count: number): Promise<void> {
  const button = frame.getByTestId(`verify-${provider}`);
  await expect(button).toBeEnabled();
  await button.evaluate((element, dispatchCount) => {
    for (let index = 0; index < dispatchCount; index += 1) {
      element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: true }));
    }
  }, count);
}

function extensionHostPriorityFailure(record: PerfBridgeRecord): boolean {
  const value = record.message as {
    channel?: unknown;
    diagnostics?: { phase?: unknown; detail?: unknown };
  } | undefined;
  return value?.channel === "adapter-diagnostics"
    && value.diagnostics?.phase === "failed"
    && value.diagnostics.detail === "The QDevBot extension host stopped. Recovering without replay.";
}

function bridgeLifecycle(record: PerfBridgeRecord): {
  cause: unknown;
  generation: number;
  retiredGeneration: number | null;
  rejectedPending: unknown[];
} | null {
  const value = record.message as {
    channel?: unknown;
    lifecycle?: {
      cause?: unknown;
      generation?: unknown;
      retired?: { generation?: unknown; rejectedPendingCorrelationSha256?: unknown };
    };
  } | undefined;
  if (value?.channel !== "qdevbot-bridge-lifecycle") return null;
  if (!Number.isSafeInteger(value.lifecycle?.generation) || (value.lifecycle?.generation as number) < 1) {
    throw new Error("Packaged performance probe observed a malformed bridge lifecycle generation");
  }
  const rejectedPending = value.lifecycle?.retired?.rejectedPendingCorrelationSha256;
  if (rejectedPending !== undefined && !Array.isArray(rejectedPending)) {
    throw new Error("Packaged performance probe observed malformed rejected-pending lifecycle evidence");
  }
  return {
    cause: value.lifecycle?.cause,
    generation: value.lifecycle!.generation as number,
    retiredGeneration: Number.isSafeInteger(value.lifecycle?.retired?.generation)
      ? value.lifecycle!.retired!.generation as number
      : null,
    rejectedPending: rejectedPending ?? [],
  };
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
    let frame = await installIndependentBridgeProbe(page);
    const provider = await configureHeldProviderThroughUi(frame, endpoint.baseUrl);
    for (let index = 0; index < 64; index += 1) barriers.push(endpoint.plan());
    const ordinaryStartIndex = (await readBridgeRecords(frame)).length;
    await dispatchProviderVerificationBacklog(frame, provider, barriers.length);
    const reached = await Promise.race([
      Promise.all(barriers.map((barrier) => barrier.reached)),
      frame.waitForTimeout(30_000).then(() => { throw new Error(`sample ${sample} did not dispatch the exact 64-request UI backlog`); }),
    ]);
    expect(reached).toHaveLength(64);
    expect(reached.every((request) => request.method === "GET" && request.url === "/v1/models")).toBe(true);
    expect(desktopResponses(await readBridgeRecords(frame), ordinaryStartIndex), "all 64 UI verification requests must still be pending at the provider barrier").toEqual([]);

    const previousExtensionPid = findPackagedExtensionHost(app).pid;
    const barrierIndex = (await readBridgeRecords(frame)).length;
    const startedAt = Date.now();
    expect(killPackagedExtensionHost(app)).toBe(previousExtensionPid);
    await expect.poll(async () => (await readBridgeRecords(frame)).slice(barrierIndex).filter((record) => (
      extensionHostPriorityFailure(record)
    )).length, { timeout: 30_000 }).toBe(1);
    const records = await readBridgeRecords(frame);
    const priorityIndex = records.findIndex((record, index) => (
      index >= barrierIndex && extensionHostPriorityFailure(record)
    ));
    const latency = records[priorityIndex]!.receivedAt - startedAt;
    await expect.poll(async () => desktopResponses(await readBridgeRecords(frame), barrierIndex).filter((response) => (
      response.errorCode === "STALE_BRIDGE_GENERATION"
    )).length, { timeout: 90_000 }).toBe(64);
    const terminalRecords = await readBridgeRecords(frame);
    const staleResponses = desktopResponses(terminalRecords, barrierIndex).filter((response) => response.errorCode === "STALE_BRIDGE_GENERATION");
    expect(new Set(staleResponses.map((response) => response.requestId)).size, "every one of the 64 real UI requests needs one distinct terminal stale-generation result").toBe(64);
    for (const requestId of new Set(staleResponses.map((response) => response.requestId))) {
      expect(staleResponses.filter((response) => response.requestId === requestId), `${requestId} must receive one terminal stale-generation result`).toHaveLength(1);
    }
    const firstTerminalIndex = terminalRecords.findIndex((record, index) => index >= barrierIndex && desktopResponses([record]).some((response) => (
      response.errorCode === "STALE_BRIDGE_GENERATION"
    )));
    expect(firstTerminalIndex, "a real priority failure must be delivered before ordinary pending RPC termination").toBeGreaterThan(priorityIndex);
    const recoveryLifecycles = terminalRecords.slice(barrierIndex).flatMap((record) => {
      const lifecycle = bridgeLifecycle(record);
      return lifecycle?.cause === "extension-host-recovery" ? [lifecycle] : [];
    });
    expect(recoveryLifecycles).toHaveLength(1);
    expect(recoveryLifecycles[0]!.generation).toBe(recoveryLifecycles[0]!.retiredGeneration! + 1);
    expect(recoveryLifecycles[0]!.rejectedPending).toHaveLength(64);
    expect([...recoveryLifecycles[0]!.rejectedPending].sort()).toEqual(
      staleResponses.map((response) => createHash("sha256").update(response.requestId).digest("hex")).sort(),
    );
    barriers.forEach((barrier) => barrier.release());
    await waitForReplacementExtensionHost(app, previousExtensionPid);
    await expect(page.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-bridge-state", "attached", { timeout: 90_000 });
    frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 90_000 });
    await attachIndependentBridgeObserver(frame);
    await expect(frame.getByTestId(`verify-${provider}`)).toBeEnabled({ timeout: 90_000 });
    const recoveryBarrier = endpoint.plan();
    barriers.push(recoveryBarrier);
    const recoveryStartIndex = (await readBridgeRecords(frame)).length;
    await frame.getByTestId(`verify-${provider}`).click();
    expect(await recoveryBarrier.reached).toEqual({ method: "GET", url: "/v1/models" });
    recoveryBarrier.release();
    await expect.poll(async () => desktopResponses(await readBridgeRecords(frame), recoveryStartIndex).length).toBe(1);
    await frame.waitForTimeout(250);
    expect(desktopResponses(await readBridgeRecords(frame), recoveryStartIndex), `priority sample ${sample} must recover exactly one fresh user-visible bridge response`).toHaveLength(1);
    return latency;
  } finally {
    barriers.forEach((barrier) => barrier.release());
    await cleanApp(app, home);
  }
}

test("WB-PKG-PERF-01 independently meets every cold-start/layout/asset/DOM/CPU/physical-footprint/reload and single-attachment budget", async () => {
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
    let frame = await installIndependentBridgeProbe(page);
    const applicationPid = app.process().pid;
    if (!applicationPid) throw new Error("Packaged QDevBot application PID is unavailable");
    const appPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!));
    const webAppAssets = join(packagedAppRoot(appPath), "extensions", "qdevbot-desktop", "webview-ui");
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
      const snapshot = await topologySnapshot(page);
      expect(snapshot).toMatchObject({ rootCount: 1, mountCount: 1, frameCount: 1 });
      expect(snapshot.mount).toEqual(snapshot.frame);
      expect(snapshot.internalWebviewUrl, JSON.stringify(snapshot)).toMatch(/^vscode-webview:/);
    }
    expect(percentile95(resizeSamples)).toBeLessThanOrEqual(100);

    await new Promise((resolvePromise) => setTimeout(resolvePromise, 5_000));
    const idle: ReturnType<typeof processTreeSample>[] = [];
    for (let index = 0; index < 10; index += 1) {
      idle.push(processTreeSample(applicationPid));
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
    }
    expect(percentile95(idle.map((sample) => sample.cpu))).toBeLessThanOrEqual(10);
    const baselineSample = idle.at(-1)!;
    const baselineFootprint = processTreePhysicalFootprint(baselineSample);
    expect(baselineFootprint, JSON.stringify(baselineSample.processes, null, 2)).toBeLessThanOrEqual(1024 * 1024 * 1024);

    const extensionHostPid = findPackagedExtensionHost(app).pid;
    for (let index = 0; index < 20; index += 1) {
      await reloadWebAppThroughProductShortcut(page);
      frame = await discoverVisibleWelcomeFrame(page, 90_000);
      await attachIndependentBridgeObserver(frame);
      const snapshot = await topologySnapshot(page);
      expect(snapshot).toMatchObject({ rootCount: 1, mountCount: 1, frameCount: 1 });
      expect(snapshot.mount).toEqual(snapshot.frame);
      expect(snapshot.internalWebviewUrl, JSON.stringify(snapshot)).toMatch(/^vscode-webview:/);
      const replacementExtensionHostPid = findPackagedExtensionHost(app).pid;
      expect(replacementExtensionHostPid).toBe(extensionHostPid);
      await openSettingsAndObserveResponses(frame);
      await frame.getByTestId("settings-back").click();
      await expect(frame.getByTestId("action-open")).toBeVisible();
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
    expect(processTreePhysicalFootprint(processTreeSample(applicationPid))).toBeLessThanOrEqual(baselineFootprint * 1.15);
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
