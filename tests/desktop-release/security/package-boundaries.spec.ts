import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { createGunzip } from "node:zlib";
import { scanBoundedCorpus, type CorpusPattern } from "../support/bounded-corpus-scan.js";
import { discoverPrimaryWorkbenchFrame, PRIMARY_FRAME_SELECTOR, PRIMARY_ROOT_SELECTOR } from "../support/frame-discovery.js";
import { readQdevbotNotificationLabels } from "../support/macos-notification-center.js";
import {
  clickNativeWorkbenchRetry,
  crashPackagedWebviewRenderer,
  killPackagedExtensionHost,
  readNativeWorkbenchRecoveryState,
} from "../support/native-faults.js";
import {
  packagedAppRoot,
  packagedMainProcessId,
  packagedResourcesPath,
  reopenWindowThroughLaunchServices,
  test,
  expect,
  waitForZeroWindows,
} from "../support/native-app.js";
import { windowsCurrentUserSid, windowsProcessSecurityInventory } from "../support/windows-shell.js";
import type { ElectronApplication, Frame, Page } from "@playwright/test";
// Plain ESM support is intentionally consumed by both the gate and this independent package oracle.
// @ts-expect-error package evidence support has no generated declaration
import { verifyPackageEvidence } from "../../desktop/release/package-evidence.mjs";

function pathSha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

interface ProcessBoundaryEvidence {
  pid: number;
  currentUser: boolean;
  packagedRootExecutable: boolean;
  forbiddenProductArgument: boolean;
  forbiddenEnvironmentVariable: boolean;
  developerRuntimePath: boolean;
  rawCapabilityLeak: boolean;
}

function processBoundaryEvidence(rootPid: number, appPath: string, rawCapabilityRepresentations: string[] = []): ProcessBoundaryEvidence[] {
  if (process.platform === "win32") {
    const currentSid = windowsCurrentUserSid();
    const expectedExecutable = realpathSync(process.env.QDEVBOT_EXPECTED_PACKAGE_EXECUTABLE!).toLowerCase();
    return windowsProcessSecurityInventory(rootPid).map((row) => {
      const productArguments = row.command
        .replace(/ (?:"--inspect=0"|--inspect=0)(?=\s|$)/g, "")
        .replace(/ (?:"--remote-debugging-port=0"|--remote-debugging-port=0)(?=\s|$)/g, "");
      return {
        pid: row.pid,
        currentUser: row.sid === currentSid,
        packagedRootExecutable: row.pid === rootPid && row.executable.toLowerCase() === expectedExecutable,
        forbiddenProductArgument: /--extensions-dir|--extensionDevelopmentPath|--inspect(?:-brk)?(?:=|\s|$)|--remote-debugging-port(?:=|\s|$)|\b(?:OPENAI_API_KEY|AUTHORIZATION|QDEVBOT_CAPABILITY|QDEVBOT_AUTHENTICODE_PFX(?:_PASSWORD)?|QDEVBOT_WINDOWS_SIGNING_PFX_BASE64)=/i.test(productArguments),
        forbiddenEnvironmentVariable: /(?:^|\0)(?:OPENAI_API_KEY|AUTHORIZATION|QDEVBOT_CAPABILITY|QDEVBOT_AUTHENTICODE_PFX(?:_PASSWORD)?|QDEVBOT_WINDOWS_SIGNING_PFX_BASE64|NODE_OPTIONS|PYTHONPATH|DYLD_INSERT_LIBRARIES)=/i.test(row.environment),
        developerRuntimePath: /[A-Z]:\\Users\\[^\\\s]+\\(?:anaconda|miniforge|instrMCP)(?:\\|\b)/i.test(row.environment),
        rawCapabilityLeak: rawCapabilityRepresentations.some((representation) => productArguments.includes(representation) || row.environment.includes(representation)),
      };
    });
  }
  const table = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,uid=,command="], { encoding: "utf8" }).split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\s\S]+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), uid: Number(match[3]), command: match[4] }] : [];
  });
  const descendants = new Set([rootPid]);
  for (;;) {
    const next = table.filter((row) => descendants.has(row.ppid) && !descendants.has(row.pid));
    if (next.length === 0) break;
    for (const row of next) descendants.add(row.pid);
  }
  return table.filter((row) => descendants.has(row.pid)).map((row) => {
    const environment = execFileSync("/bin/ps", ["eww", "-p", String(row.pid), "-o", "command="], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    const productArguments = row.command
      .replace(/ --inspect=0\b/g, "")
      .replace(/ --remote-debugging-port=0\b/g, "");
    return {
      pid: row.pid,
      currentUser: typeof process.getuid !== "function" || row.uid === process.getuid(),
      packagedRootExecutable: row.pid === rootPid && row.command.startsWith(`${appPath}/Contents/MacOS/`),
      forbiddenProductArgument: /--extensions-dir|--extensionDevelopmentPath|--inspect(?:-brk)?(?:=|\s|$)|--remote-debugging-port(?:=|\s|$)|\b(?:OPENAI_API_KEY|AUTHORIZATION|QDEVBOT_CAPABILITY|QDEVBOT_AUTHENTICODE_PFX(?:_PASSWORD)?|QDEVBOT_WINDOWS_SIGNING_PFX_BASE64)=/i.test(productArguments),
      forbiddenEnvironmentVariable: /\b(?:OPENAI_API_KEY|AUTHORIZATION|QDEVBOT_CAPABILITY|QDEVBOT_AUTHENTICODE_PFX(?:_PASSWORD)?|QDEVBOT_WINDOWS_SIGNING_PFX_BASE64|NODE_OPTIONS|PYTHONPATH|DYLD_INSERT_LIBRARIES)=/i.test(environment),
      developerRuntimePath: /\/Users\/[^/\s]+\/(?:anaconda|miniforge|instrMCP)(?:\/|\b)/i.test(environment),
      rawCapabilityLeak: rawCapabilityRepresentations.some((representation) => productArguments.includes(representation) || environment.includes(representation)),
    };
  });
}

interface PackagedBridgeLifecycle {
  generation: number;
  capabilityCommitmentSha256: string;
  state: "attached" | "rotated";
  cause: "initial" | "reload" | "webview-crash" | "extension-host-recovery";
  retired?: {
    generation: number;
    capabilityCommitmentSha256: string;
    rejectionCode: "STALE_BRIDGE_GENERATION";
    rejectedPendingCorrelationSha256: string[];
  };
}

async function installPackagedCapabilityRecorder(page: Page): Promise<{
  candidates: Array<{ bytes: Uint8Array; outer: boolean }>;
  duplicateCandidateHashes: string[];
  lifecycles: PackagedBridgeLifecycle[];
  listen(frame: Frame): Promise<void>;
  syncOuter(nativeApp: ElectronApplication): Promise<void>;
  syncLifecycles(nativeApp: ElectronApplication, frame: Frame): Promise<void>;
}> {
  const candidateBuffer = "__qdevbotPackageRandom32Buffer";
  const candidateMarker = "__qdevbotPackageRandom32Recorded";
  const lifecycleBuffer = "__qdevbotPackageLifecycleBuffer";
  const candidates: Array<{ bytes: Uint8Array; outer: boolean }> = [];
  const duplicateCandidateHashes: string[] = [];
  const lifecycles: PackagedBridgeLifecycle[] = [];
  const context = page.context();
  await context.addInitScript(({ bufferName, markerName }) => {
    const scope = globalThis as typeof globalThis & { [key: string]: unknown };
    if (Array.isArray(scope[bufferName])) return;
    const buffer: number[][] = [];
    Object.defineProperty(scope, bufferName, { configurable: true, value: buffer });
    const originalGetRandomValues = crypto.getRandomValues.bind(crypto);
    Object.defineProperty(crypto, "getRandomValues", {
      configurable: true,
      value<T extends ArrayBufferView>(array: T): T {
        const result = originalGetRandomValues(array);
        if (result instanceof Uint8Array && result.byteLength === 32 && !(markerName in result)) {
          Object.defineProperty(result, markerName, { value: true });
          buffer.push(Array.from(result));
        }
        return result;
      },
    });
  }, { bufferName: candidateBuffer, markerName: candidateMarker });
  return {
    candidates,
    duplicateCandidateHashes,
    lifecycles,
    async listen(frame: Frame): Promise<void> {
      await frame.evaluate((bufferName) => {
        const scope = globalThis as typeof globalThis & { [key: string]: unknown };
        const buffer: unknown[] = [];
        Object.defineProperty(scope, bufferName, { configurable: true, value: buffer });
        addEventListener("message", (event) => {
          const value = event.data as { channel?: unknown; lifecycle?: unknown } | undefined;
          if (value?.channel !== "qdevbot-bridge-lifecycle") return;
          buffer.push(value.lifecycle);
        }, { capture: true });
      }, lifecycleBuffer);
    },
    async syncOuter(nativeApp: ElectronApplication): Promise<void> {
      const drained = await nativeApp.evaluate(async ({ BrowserWindow }, bufferName) => {
        const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
        if (windows.length !== 1) throw new Error(`Expected one QDevBot outer BrowserWindow, found ${windows.length}`);
        return windows[0].webContents.mainFrame.executeJavaScript(`(() => {
          const buffer = globalThis[${JSON.stringify(bufferName)}];
          if (!Array.isArray(buffer)) throw new Error('Packaged capability buffer is unavailable in the outer Workbench');
          return buffer.splice(0, buffer.length);
        })()`);
      }, candidateBuffer) as number[][];
      const knownHashes = new Set(candidates.map(({ bytes }) => createHash("sha256").update(bytes).digest("hex")));
      for (const bytes of drained) {
        if (bytes.length !== 32 || bytes.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
          throw new Error("Packaged capability recorder observed a malformed candidate");
        }
        const candidate = Uint8Array.from(bytes);
        const hash = createHash("sha256").update(candidate).digest("hex");
        if (knownHashes.has(hash)) {
          duplicateCandidateHashes.push(hash);
          continue;
        }
        knownHashes.add(hash);
        candidates.push({ bytes: candidate, outer: true });
      }
    },
    async syncLifecycles(nativeApp: ElectronApplication, frame: Frame): Promise<void> {
      const exactUrl = frame.url();
      const drained = await nativeApp.evaluate(async ({ BrowserWindow }, input) => {
        const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
        if (windows.length !== 1) throw new Error(`Expected one QDevBot outer BrowserWindow, found ${windows.length}`);
        const matches = windows[0].webContents.mainFrame.framesInSubtree.filter((candidate) => candidate.url === input.exactUrl);
        if (matches.length !== 1) throw new Error(`Expected one lifecycle frame for ${input.exactUrl}, found ${matches.length}`);
        return matches[0].executeJavaScript(`(() => {
          const buffer = globalThis[${JSON.stringify(input.bufferName)}];
          if (!Array.isArray(buffer)) throw new Error('Packaged lifecycle buffer is unavailable in the WebApp frame');
          return buffer.splice(0, buffer.length);
        })()`);
      }, { exactUrl, bufferName: lifecycleBuffer }) as PackagedBridgeLifecycle[];
      lifecycles.push(...drained);
    },
  };
}

function validatePackagedLifecycle(value: PackagedBridgeLifecycle): void {
  expect(Number.isSafeInteger(value.generation) && value.generation > 0, "packaged lifecycle generation must be a positive safe integer").toBe(true);
  expect(value.capabilityCommitmentSha256).toMatch(/^[a-f0-9]{64}$/);
  expect(["initial", "reload", "webview-crash", "extension-host-recovery"]).toContain(value.cause);
  if (value.cause === "initial") {
    expect(Object.keys(value).sort()).toEqual(["capabilityCommitmentSha256", "cause", "generation", "state"]);
    expect(value.state).toBe("attached");
    return;
  }
  expect(Object.keys(value).sort()).toEqual(["capabilityCommitmentSha256", "cause", "generation", "retired", "state"]);
  expect(value.state).toBe("rotated");
  expect(Object.keys(value.retired ?? {}).sort()).toEqual([
    "capabilityCommitmentSha256",
    "generation",
    "rejectedPendingCorrelationSha256",
    "rejectionCode",
  ]);
  expect(value.retired).toMatchObject({
    generation: value.generation - 1,
    capabilityCommitmentSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    rejectionCode: "STALE_BRIDGE_GENERATION",
    rejectedPendingCorrelationSha256: expect.any(Array),
  });
  expect(value.retired!.rejectedPendingCorrelationSha256.every((digest) => /^[a-f0-9]{64}$/.test(digest))).toBe(true);
}

async function packagedCapabilityForLifecycle(
  candidates: Array<{ bytes: Uint8Array; outer: boolean }>,
  lifecycle: PackagedBridgeLifecycle,
): Promise<Uint8Array> {
  validatePackagedLifecycle(lifecycle);
  await expect.poll(() => candidates.filter(({ bytes, outer }) => (
    outer && createHash("sha256").update(bytes).digest("hex") === lifecycle.capabilityCommitmentSha256
  )).length).toBe(1);
  return candidates.find(({ bytes, outer }) => (
    outer && createHash("sha256").update(bytes).digest("hex") === lifecycle.capabilityCommitmentSha256
  ))!.bytes;
}

function capabilityRepresentations(capabilities: Uint8Array[]): string[] {
  return capabilities.flatMap((capability) => [
    Buffer.from(capability).toString("hex"),
    Buffer.from(capability).toString("base64"),
    Buffer.from(capability).toString("base64url"),
    JSON.stringify(Array.from(capability)),
  ]);
}

function expectNoCapabilityRepresentation(text: string, representations: string[]): void {
  const compact = text.replace(/\s+/g, "");
  for (const representation of representations) {
    expect(
      text.includes(representation) || (representation.startsWith("[") && compact.includes(representation)),
      "a raw packaged bridge capability representation leaked",
    ).toBe(false);
  }
}

async function browserSecurityCorpus(appWindow: Page, qdevbotWebview: Frame): Promise<string> {
  return JSON.stringify(await Promise.all([appWindow.mainFrame(), qdevbotWebview].map((context) => context.evaluate(() => ({
    url: location.href,
    dom: document.documentElement.outerHTML,
    localStorage: Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)])),
    sessionStorage: Object.fromEntries(Object.keys(sessionStorage).map((key) => [key, sessionStorage.getItem(key)])),
  })))));
}

async function scanRuntimeArchiveStream(path: string, patterns: readonly CorpusPattern[]): Promise<string[]> {
  const matches = new Set<string>();
  const stream = createReadStream(path).pipe(createGunzip());
  let carry = Buffer.alloc(0);
  let expandedBytes = 0;
  for await (const value of stream) {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    expandedBytes += chunk.length;
    if (expandedBytes > 1024 * 1024 * 1024) {
      stream.destroy();
      throw new Error("Managed runtime archive exceeds the 1 GiB streaming scan boundary");
    }
    const bytes = Buffer.concat([carry, chunk]);
    let text: string | null = null;
    for (const pattern of patterns) {
      const found = Buffer.isBuffer(pattern.value)
        ? bytes.includes(pattern.value)
        : typeof pattern.value === "string"
          ? bytes.includes(Buffer.from(pattern.value))
          : new RegExp(pattern.value.source, pattern.value.flags.replace(/[gy]/g, "")).test(text ??= bytes.toString("utf8"));
      if (found) matches.add(pattern.id);
    }
    carry = bytes.subarray(Math.max(0, bytes.length - 64 * 1024));
  }
  return [...matches].sort();
}

test.describe.serial("packaged security and bridge non-disclosure", () => {
test("WB-PKG-SEC-01 cryptographically attests the package, process, frame, and product-oracle-hook boundary", async ({
  nativeApp,
  appWindow,
  qdevbotWebview,
}) => {
  const appPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!));
  const mainProcessId = await packagedMainProcessId(nativeApp);
  const manifestPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_PACKAGE_MANIFEST!));
  const appRoot = packagedAppRoot(appPath);
  const extensionRoot = join(appRoot, "extensions", "qdevbot-desktop");
  const packageEvidence = verifyPackageEvidence({ appPath, manifestPath, repoRoot: process.cwd() });
  expect(packageEvidence.executable).toBe(realpathSync(process.env.QDEVBOT_EXPECTED_PACKAGE_EXECUTABLE!));
  expect(packageEvidence.appSha256).toMatch(/^[a-f0-9]{64}$/);

  const product = JSON.parse(readFileSync(join(appRoot, "product.json"), "utf8"));
  expect(product.extensionsGallery).toBeNull();
  expect(readdirSync(join(appRoot, "extensions")).sort()).toEqual(["qdevbot-desktop", "theme-defaults", "theme-seti"]);
  expect(/localhost|127\.0\.0\.1|vite/i.test(appWindow.url())).toBe(false);
  expect(/^vscode-webview:/.test(qdevbotWebview.url())).toBe(true);
  await expect(appWindow.locator(PRIMARY_ROOT_SELECTOR)).toHaveCount(1);
  await expect(appWindow.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_FRAME_SELECTOR)).toHaveCount(1);
  await expect(appWindow.locator(".monaco-workbench [data-qdevbot-primary-workbench], .monaco-workbench [data-qdevbot-webview-mount]")).toHaveCount(0);
  await expect(qdevbotWebview.getByText(/third-party extension marketplace/i)).toHaveCount(0);

  const forbiddenHookPatterns: CorpusPattern[] = [
    "qdevbot._smoke",
    "QDEVBOT_SMOKE_REPORT",
    "QDEVBOT_SMOKE_NONCE",
    "smoke-report-request",
    "product-authored-pass",
    "data-qdevbot-bridge-replayed",
    "QDEVBOT_TEST_HOOK",
    "__QDEVBOT_TEST__",
  ].map((value) => ({ id: value, value }));
  const preparedHostModules = [
    join(appRoot, "out", "vs", "workbench", "workbench.desktop.main.js"),
    join(appRoot, "out", "main.js"),
  ];
  for (const modulePath of preparedHostModules) expect(existsSync(modulePath), `missing prepared packaged module ${modulePath}`).toBe(true);
  const forbiddenHookFindings = [extensionRoot, ...preparedHostModules].flatMap((root) => (
    scanBoundedCorpus(root, forbiddenHookPatterns).matches.map((match) => ({
      module: relative(appRoot, match.physicalPath),
      pathSha256: pathSha256(match.virtualPath),
      hook: match.pattern,
    }))
  ));
  expect(forbiddenHookFindings, `forbidden packaged test hooks: ${JSON.stringify(forbiddenHookFindings, null, 2)}`).toEqual([]);

  const rows = processBoundaryEvidence(mainProcessId, appPath);
  expect(rows.length).toBeGreaterThan(1);
  expect(rows.filter((row) => !row.currentUser).map(({ pid }) => pid)).toEqual([]);
  expect(rows.filter((row) => row.packagedRootExecutable).map(({ pid }) => pid)).toEqual([mainProcessId]);
  expect(rows.filter((row) => row.forbiddenProductArgument || row.forbiddenEnvironmentVariable || row.developerRuntimePath)).toEqual([]);
});

test("WB-BRIDGE-05 proves the live packaged capability stays absent from frames, state, diagnostics, crashes, notifications, processes, audit, and artifacts", async ({
  nativeApp,
  appWindow,
  qdevbotWebview,
  releaseHome,
}) => {
  const appPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!));
  const mainProcessId = await packagedMainProcessId(nativeApp);
  const appRoot = packagedAppRoot(appPath);
  const runtimeRoot = join(packagedResourcesPath(appPath), "qdevbot-runtime");
  const artifactRoot = realpathSync(resolve(process.env.QDEVBOT_RELEASE_ARTIFACT_DIRECTORY!));

  const bridgeEvidence = await installPackagedCapabilityRecorder(appWindow);
  await appWindow.reload({ waitUntil: "domcontentloaded" });
  qdevbotWebview = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
  await bridgeEvidence.listen(qdevbotWebview);
  expect(killPackagedExtensionHost(nativeApp)).toBeGreaterThan(1);
  await expect.poll(async () => {
    await bridgeEvidence.syncLifecycles(nativeApp, qdevbotWebview);
    return bridgeEvidence.lifecycles.length;
  }, { timeout: 90_000 }).toBe(1);
  await bridgeEvidence.syncOuter(nativeApp);
  const baselineLifecycle = bridgeEvidence.lifecycles[0];
  expect(baselineLifecycle.cause).toBe("extension-host-recovery");
  const capabilities = [await packagedCapabilityForLifecycle(bridgeEvidence.candidates, baselineLifecycle)];
  const historicalBrowserCorpora: string[] = [];
  const historicalProcessLeakPids = new Set<number>();
  const snapshotGeneration = async (): Promise<void> => {
    historicalBrowserCorpora.push(await browserSecurityCorpus(appWindow, qdevbotWebview));
    for (const row of processBoundaryEvidence(mainProcessId, appPath, capabilityRepresentations(capabilities))) {
      if (row.rawCapabilityLeak) historicalProcessLeakPids.add(row.pid);
    }
  };
  await snapshotGeneration();

  let outerCandidateCount = bridgeEvidence.candidates.filter(({ outer }) => outer).length;
  await appWindow.bringToFront();
  await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) => (
    BrowserWindow.getFocusedWindow()?.isFocused() === true
  )), { timeout: 30_000 }).toBe(true);
  await nativeApp.evaluate(({ BrowserWindow, Menu }) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById("qdevbot.reloadInterface");
    const window = BrowserWindow.getFocusedWindow();
    if (!item?.click || !window) throw new Error("Packaged Reload Interface menu command is unavailable");
    item.click(item, window, { triggeredByAccelerator: false } as never);
  });
  await expect.poll(async () => {
    await bridgeEvidence.syncOuter(nativeApp);
    return bridgeEvidence.candidates.filter(({ outer }) => outer).length;
  }, { timeout: 90_000 }).toBe(outerCandidateCount + 1);
  capabilities.push(bridgeEvidence.candidates.filter(({ outer }) => outer)[outerCandidateCount].bytes);
  outerCandidateCount += 1;
  await bridgeEvidence.syncLifecycles(nativeApp, qdevbotWebview);
  qdevbotWebview = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
  await bridgeEvidence.listen(qdevbotWebview);
  await snapshotGeneration();

  await crashPackagedWebviewRenderer(nativeApp, appWindow);
  await expect.poll(async () => (await readNativeWorkbenchRecoveryState(nativeApp)).retryVisible, { timeout: 30_000 }).toBe(true);
  await clickNativeWorkbenchRetry(nativeApp);
  qdevbotWebview = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
  await expect(qdevbotWebview.getByTestId("boot-fatal")).toHaveCount(0);
  await expect.poll(async () => {
    await bridgeEvidence.syncOuter(nativeApp);
    return bridgeEvidence.candidates.filter(({ outer }) => outer).length;
  }, { timeout: 90_000 }).toBe(outerCandidateCount + 1);
  capabilities.push(bridgeEvidence.candidates.filter(({ outer }) => outer)[outerCandidateCount].bytes);
  outerCandidateCount += 1;
  await bridgeEvidence.listen(qdevbotWebview);
  await snapshotGeneration();

  expect(killPackagedExtensionHost(nativeApp)).toBeGreaterThan(1);
  await expect.poll(async () => {
    await bridgeEvidence.syncLifecycles(nativeApp, qdevbotWebview);
    return bridgeEvidence.lifecycles.filter((lifecycle) => (
      lifecycle.cause === "extension-host-recovery" && lifecycle.generation === baselineLifecycle.generation + 3
    )).length;
  }, { timeout: 90_000 }).toBe(1);
  const extensionLifecycle = bridgeEvidence.lifecycles.find((lifecycle) => (
    lifecycle.cause === "extension-host-recovery" && lifecycle.generation === baselineLifecycle.generation + 3
  ))!;
  await bridgeEvidence.syncOuter(nativeApp);
  expect(extensionLifecycle.retired).toMatchObject({
    generation: baselineLifecycle.generation + 2,
    capabilityCommitmentSha256: createHash("sha256").update(capabilities.at(-1)!).digest("hex"),
  });
  capabilities.push(await packagedCapabilityForLifecycle(bridgeEvidence.candidates, extensionLifecycle));
  outerCandidateCount = bridgeEvidence.candidates.filter(({ outer }) => outer).length;
  expect(new Set(capabilities.map((capability) => createHash("sha256").update(capability).digest("hex"))).size).toBe(4);

  await expect.poll(() => nativeApp.evaluate(async ({ BrowserWindow }, selector) => {
    const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
    if (windows.length !== 1) throw new Error(`Expected one QDevBot outer BrowserWindow, found ${windows.length}`);
    return windows[0].webContents.mainFrame.executeJavaScript(`document.querySelector(${JSON.stringify(selector)})?.getAttribute('data-qdevbot-bridge-state') ?? null`);
  }, PRIMARY_ROOT_SELECTOR), { timeout: 90_000 }).toBe("attached");
  await nativeApp.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed());
    if (windows.length !== 1) throw new Error(`Expected one recovered QDevBot outer BrowserWindow to replace, found ${windows.length}`);
    windows[0].destroy();
  });
  await waitForZeroWindows(nativeApp);
  await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), { timeout: 15_000 }).toBe(0);
  appWindow = await reopenWindowThroughLaunchServices(nativeApp, releaseHome, { newApplicationInstance: false });
  qdevbotWebview = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
  await expect.poll(async () => {
    await bridgeEvidence.syncOuter(nativeApp);
    return bridgeEvidence.candidates.filter(({ outer }) => outer).length;
  }, { timeout: 90_000 }).toBeGreaterThan(outerCandidateCount);
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  await bridgeEvidence.syncOuter(nativeApp);
  const refreshedCapabilities = bridgeEvidence.candidates.filter(({ outer }) => outer).slice(outerCandidateCount).map(({ bytes }) => bytes);
  expect(refreshedCapabilities.length).toBeGreaterThanOrEqual(1);
  expect(refreshedCapabilities.length).toBeLessThanOrEqual(2);
  const refreshedHashes = new Set(refreshedCapabilities.map((capability) => createHash("sha256").update(capability).digest("hex")));
  expect(bridgeEvidence.duplicateCandidateHashes.length).toBeLessThanOrEqual(refreshedCapabilities.length);
  expect(bridgeEvidence.duplicateCandidateHashes.every((hash) => refreshedHashes.has(hash))).toBe(true);
  capabilities.push(...refreshedCapabilities);
  outerCandidateCount += refreshedCapabilities.length;
  expect(new Set(capabilities.map((capability) => createHash("sha256").update(capability).digest("hex"))).size).toBe(capabilities.length);
  await snapshotGeneration();
  if (await qdevbotWebview.getByTestId("settings-back").isVisible().catch(() => false)) {
    await qdevbotWebview.getByTestId("settings-back").click();
    await expect(qdevbotWebview.getByTestId("action-tutorial")).toBeVisible();
  }
  await qdevbotWebview.getByTestId("action-tutorial").click();
  await qdevbotWebview.getByTestId("run-tutorial-button").click();
  await expect(qdevbotWebview.getByTestId("tutorial-guide")).toBeVisible({ timeout: 180_000 });
  await expect(qdevbotWebview.getByTestId("tutorial-phase")).toContainText(/sample Project is ready/i);
  await qdevbotWebview.getByTestId("topbar-settings").click();
  const diagnosticsPath = join(releaseHome, "qdevbot-security-diagnostics.json.gz");
  await qdevbotWebview.getByTestId("diagnostics-export-path").fill(diagnosticsPath);
  await qdevbotWebview.getByTestId("diagnostics-export").click();
  await expect(qdevbotWebview.getByTestId("diagnostics-export-result")).toBeVisible({ timeout: 60_000 });
  expect(existsSync(diagnosticsPath)).toBe(true);
  expect(existsSync(join(releaseHome, "u")), "the unified release-HOME scan must include packaged userData and Crashpad state").toBe(true);
  await qdevbotWebview.getByTestId("settings-back").click();

  const rawCapabilityRepresentations = capabilityRepresentations(capabilities);

  historicalBrowserCorpora.push(await browserSecurityCorpus(appWindow, qdevbotWebview));
  const browserText = JSON.stringify({ historicalBrowserCorpora, lifecycles: bridgeEvidence.lifecycles });
  expectNoCapabilityRepresentation(browserText, rawCapabilityRepresentations);
  expect(/Bearer\s+[A-Za-z0-9._~-]{16,}|(?:api[_-]?key|authorization|credential|capability)\s*[=:]\s*["']?[A-Za-z0-9._~+\/-]{24,}/i.test(browserText)).toBe(false);
  expect(/\/Users\/[^/\s]+\/(?:anaconda|miniforge|instrMCP)(?:\/|\b)/i.test(browserText)).toBe(false);

  const rows = processBoundaryEvidence(mainProcessId, appPath, rawCapabilityRepresentations);
  expect(rows.length).toBeGreaterThan(1);
  expect(rows.filter((row) => !row.currentUser).map(({ pid }) => pid)).toEqual([]);
  expect(rows.filter((row) => row.packagedRootExecutable).map(({ pid }) => pid)).toEqual([mainProcessId]);
  expect(rows.filter((row) => row.forbiddenProductArgument || row.forbiddenEnvironmentVariable || row.developerRuntimePath)).toEqual([]);
  expect(rows.filter((row) => row.rawCapabilityLeak).map(({ pid }) => pid), "raw capability must be absent from every packaged process command and environment").toEqual([]);
  expect([...historicalProcessLeakPids], "raw capability must be absent from process snapshots taken while every generation was live").toEqual([]);

  const nativeLabels = readQdevbotNotificationLabels();
  expectNoCapabilityRepresentation(JSON.stringify(nativeLabels), rawCapabilityRepresentations);
  expect(/Bearer\s+|api[_-]?key|authorization|credential|capability/i.test(JSON.stringify(nativeLabels))).toBe(false);
  const runtimePatterns: CorpusPattern[] = [
    { id: "bearer-token", value: /Bearer\s+[A-Za-z0-9._~-]{16,}/i },
    { id: "credential-or-capability", value: /(?:api[_-]?key|authorization|credential|capability)\s*[=:]\s*["']?[A-Za-z0-9._~+\/-]{24,}/i },
    { id: "developer-runtime-path", value: /\/Users\/[^/\s]+\/(?:anaconda|miniforge|instrMCP)(?:\/|\b)/i },
    ...capabilities.flatMap((capability, index): CorpusPattern[] => [
      { id: `raw-capability-${index}`, value: Buffer.from(capability) },
      { id: `hex-capability-${index}`, value: Buffer.from(capability).toString("hex") },
      { id: `base64-capability-${index}`, value: Buffer.from(capability).toString("base64") },
      { id: `base64url-capability-${index}`, value: Buffer.from(capability).toString("base64url") },
      { id: `decimal-capability-${index}`, value: JSON.stringify(Array.from(capability)) },
      { id: `spaced-decimal-capability-${index}`, value: new RegExp(`\\[\\s*${Array.from(capability).join("\\s*,\\s*")}\\s*\\]`) },
    ]),
  ];
  const packageBoundaryPatterns = runtimePatterns.filter(({ id }) => id === "developer-runtime-path" || id.includes("capability-"));
  const findings: Array<{ root: string; pathSha256: string; patterns: string[] }> = [];
  const corpora: Array<readonly [string, string, readonly CorpusPattern[]]> = [
    ["release-home", releaseHome, packageBoundaryPatterns],
    ["project", join(releaseHome, "QDevBot Projects", "QDevBot Tutorial"), runtimePatterns],
    ["diagnostics", diagnosticsPath, runtimePatterns],
    ["artifacts", artifactRoot, runtimePatterns],
    ["codeoss-out", join(appRoot, "out"), packageBoundaryPatterns],
    ["runtime-manifest", join(runtimeRoot, "manifest.json"), packageBoundaryPatterns],
  ];
  for (const [label, root, patternsToScan] of corpora) {
    const inventory = scanBoundedCorpus(root, patternsToScan);
    if (label === "release-home") {
      expect(inventory.symlinks.filter(({ escaping, relativePath }) => (
        escaping && (relativePath.startsWith(`.qdevbot${sep}`) || relativePath === ".qdevbot")
      )).length).toBe(0);
      expect(inventory.decodedPaths.includes(`${relative(root, diagnosticsPath)}!gzip`)).toBe(true);
    }
    const byFile = new Map<string, Set<string>>();
    for (const match of inventory.matches) {
      const entry = byFile.get(match.virtualPath) ?? new Set<string>();
      entry.add(match.pattern);
      byFile.set(match.virtualPath, entry);
    }
    for (const [file, patterns] of byFile) findings.push({ root: label, pathSha256: pathSha256(file), patterns: [...patterns].sort() });
  }
  const runtimeArchiveMatches = await scanRuntimeArchiveStream(join(runtimeRoot, "runtime.tar.gz"), packageBoundaryPatterns);
  if (runtimeArchiveMatches.length > 0) {
    findings.push({ root: "runtime-archive", pathSha256: pathSha256("runtime.tar.gz!gzip"), patterns: runtimeArchiveMatches });
  }
  expect(findings, `capability/credential/developer-path findings: ${JSON.stringify(findings, null, 2)}`).toEqual([]);
});
});
