import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { scanBoundedCorpus, type CorpusPattern } from "../support/bounded-corpus-scan.js";
import { discoverPrimaryWorkbenchFrame, PRIMARY_FRAME_SELECTOR, PRIMARY_ROOT_SELECTOR } from "../support/frame-discovery.js";
import { readQdevbotNotificationLabels } from "../support/macos-notification-center.js";
import {
  clickNativeWorkbenchRetry,
  crashPackagedWebviewRenderer,
  killPackagedExtensionHost,
  readNativeWorkbenchRecoveryState,
} from "../support/native-faults.js";
import { test, expect } from "../support/native-app.js";
import { ensureActiveTutorialControl } from "../support/tutorial-journey.js";
import type { Frame, Page } from "@playwright/test";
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
      forbiddenProductArgument: /--extensions-dir|--extensionDevelopmentPath|--inspect(?:-brk)?(?:=|\s|$)|--remote-debugging-port(?:=|\s|$)|\b(?:OPENAI_API_KEY|AUTHORIZATION|QDEVBOT_CAPABILITY)=/i.test(productArguments),
      forbiddenEnvironmentVariable: /\b(?:OPENAI_API_KEY|AUTHORIZATION|QDEVBOT_CAPABILITY|NODE_OPTIONS|PYTHONPATH|DYLD_INSERT_LIBRARIES)=/i.test(environment),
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
  lifecycles: PackagedBridgeLifecycle[];
  listen(frame: Frame): Promise<void>;
}> {
  const candidateBinding = "__qdevbotPackageRandom32";
  const lifecycleBinding = "__qdevbotPackageLifecycle";
  const candidates: Array<{ bytes: Uint8Array; outer: boolean }> = [];
  const lifecycles: PackagedBridgeLifecycle[] = [];
  const context = page.context();
  await context.exposeBinding(candidateBinding, ({ frame }, bytes: number[]) => {
    candidates.push({ bytes: Uint8Array.from(bytes), outer: frame === page.mainFrame() });
  });
  await context.exposeBinding(lifecycleBinding, (_source, lifecycle: PackagedBridgeLifecycle) => {
    lifecycles.push(lifecycle);
  });
  await context.addInitScript((randomName) => {
    const scope = globalThis as typeof globalThis & { [key: string]: unknown };
    const originalGetRandomValues = crypto.getRandomValues.bind(crypto);
    Object.defineProperty(crypto, "getRandomValues", {
      configurable: true,
      value<T extends ArrayBufferView | null>(array: T): T {
        const result = originalGetRandomValues(array);
        if (result instanceof Uint8Array && result.byteLength === 32) {
          const binding = scope[randomName];
          if (typeof binding === "function") void (binding as (value: number[]) => Promise<unknown>)(Array.from(result));
        }
        return result;
      },
    });
  }, candidateBinding);
  return {
    candidates,
    lifecycles,
    async listen(frame: Frame): Promise<void> {
      await frame.evaluate((recordName) => {
        const scope = globalThis as typeof globalThis & { [key: string]: unknown };
        if (typeof scope[recordName] !== "function") throw new Error("Packaged lifecycle binding is unavailable in the live WebApp frame");
        addEventListener("message", (event) => {
          const value = event.data as { channel?: unknown; lifecycle?: unknown } | undefined;
          if (value?.channel !== "qdevbot-bridge-lifecycle") return;
          void (scope[recordName] as (value: unknown) => Promise<unknown>)(value.lifecycle);
        }, { capture: true });
      }, lifecycleBinding);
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

test.describe.serial("packaged security and bridge non-disclosure", () => {
test("WB-PKG-SEC-01 cryptographically attests the package, process, frame, and product-oracle-hook boundary", async ({
  nativeApp,
  appWindow,
  qdevbotWebview,
}) => {
  const appPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!));
  const manifestPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_PACKAGE_MANIFEST!));
  const appRoot = join(appPath, "Contents", "Resources", "app");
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

  const rows = processBoundaryEvidence(nativeApp.process().pid!, appPath);
  expect(rows.length).toBeGreaterThan(1);
  expect(rows.filter((row) => !row.currentUser).map(({ pid }) => pid)).toEqual([]);
  expect(rows.filter((row) => row.packagedRootExecutable).map(({ pid }) => pid)).toEqual([nativeApp.process().pid]);
  expect(rows.filter((row) => row.forbiddenProductArgument || row.forbiddenEnvironmentVariable || row.developerRuntimePath)).toEqual([]);
});

test("WB-BRIDGE-05 proves the live packaged capability stays absent from frames, state, diagnostics, crashes, notifications, processes, audit, and artifacts", async ({
  nativeApp,
  appWindow,
  qdevbotWebview,
  releaseHome,
}) => {
  const appPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!));
  const appRoot = join(appPath, "Contents", "Resources", "app");
  const runtimeRoot = join(appPath, "Contents", "Resources", "qdevbot-runtime");
  const artifactRoot = realpathSync(resolve(process.env.QDEVBOT_RELEASE_ARTIFACT_DIRECTORY!));

  const bridgeEvidence = await installPackagedCapabilityRecorder(appWindow);
  await appWindow.reload({ waitUntil: "domcontentloaded" });
  qdevbotWebview = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
  await bridgeEvidence.listen(qdevbotWebview);
  expect(killPackagedExtensionHost(nativeApp)).toBeGreaterThan(1);
  await expect.poll(() => bridgeEvidence.lifecycles.length, { timeout: 90_000 }).toBe(1);
  const baselineLifecycle = bridgeEvidence.lifecycles[0];
  expect(baselineLifecycle.cause).toBe("extension-host-recovery");
  const capabilities = [await packagedCapabilityForLifecycle(bridgeEvidence.candidates, baselineLifecycle)];
  const historicalBrowserCorpora: string[] = [];
  const historicalProcessLeakPids = new Set<number>();
  const snapshotGeneration = async (): Promise<void> => {
    historicalBrowserCorpora.push(await browserSecurityCorpus(appWindow, qdevbotWebview));
    for (const row of processBoundaryEvidence(nativeApp.process().pid!, appPath, capabilityRepresentations(capabilities))) {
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
  await expect.poll(() => bridgeEvidence.candidates.filter(({ outer }) => outer).length, { timeout: 90_000 }).toBe(outerCandidateCount + 1);
  capabilities.push(bridgeEvidence.candidates.filter(({ outer }) => outer)[outerCandidateCount].bytes);
  outerCandidateCount += 1;
  qdevbotWebview = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
  await bridgeEvidence.listen(qdevbotWebview);
  await snapshotGeneration();

  await crashPackagedWebviewRenderer(nativeApp, appWindow);
  await expect.poll(async () => (await readNativeWorkbenchRecoveryState(nativeApp)).retryVisible, { timeout: 30_000 }).toBe(true);
  await clickNativeWorkbenchRetry(nativeApp);
  qdevbotWebview = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
  await expect(qdevbotWebview.getByTestId("boot-fatal")).toHaveCount(0);
  await expect.poll(() => bridgeEvidence.candidates.filter(({ outer }) => outer).length, { timeout: 90_000 }).toBe(outerCandidateCount + 1);
  capabilities.push(bridgeEvidence.candidates.filter(({ outer }) => outer)[outerCandidateCount].bytes);
  outerCandidateCount += 1;
  await bridgeEvidence.listen(qdevbotWebview);
  await snapshotGeneration();

  expect(killPackagedExtensionHost(nativeApp)).toBeGreaterThan(1);
  await expect.poll(() => bridgeEvidence.lifecycles.filter((lifecycle) => (
    lifecycle.cause === "extension-host-recovery" && lifecycle.generation === baselineLifecycle.generation + 3
  )).length, { timeout: 90_000 }).toBe(1);
  const extensionLifecycle = bridgeEvidence.lifecycles.find((lifecycle) => (
    lifecycle.cause === "extension-host-recovery" && lifecycle.generation === baselineLifecycle.generation + 3
  ))!;
  expect(extensionLifecycle.retired).toMatchObject({
    generation: baselineLifecycle.generation + 2,
    capabilityCommitmentSha256: createHash("sha256").update(capabilities.at(-1)!).digest("hex"),
  });
  capabilities.push(await packagedCapabilityForLifecycle(bridgeEvidence.candidates, extensionLifecycle));
  expect(new Set(capabilities.map((capability) => createHash("sha256").update(capability).digest("hex"))).size).toBe(4);

  await expect(appWindow.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-bridge-state", "attached", { timeout: 90_000 });
  qdevbotWebview = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
  await snapshotGeneration();
  await ensureActiveTutorialControl(qdevbotWebview);
  await qdevbotWebview.getByTestId("open-settings").click();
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

  const rows = processBoundaryEvidence(nativeApp.process().pid!, appPath, rawCapabilityRepresentations);
  expect(rows.length).toBeGreaterThan(1);
  expect(rows.filter((row) => !row.currentUser).map(({ pid }) => pid)).toEqual([]);
  expect(rows.filter((row) => row.packagedRootExecutable).map(({ pid }) => pid)).toEqual([nativeApp.process().pid]);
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
  const findings: Array<{ root: string; pathSha256: string; patterns: string[] }> = [];
  for (const [label, root] of [["release-home", releaseHome], ["artifacts", artifactRoot], ["codeoss-out", join(appRoot, "out")], ["runtime", runtimeRoot]] as const) {
    const inventory = scanBoundedCorpus(root, runtimePatterns);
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
  expect(findings, `capability/credential/developer-path findings: ${JSON.stringify(findings, null, 2)}`).toEqual([]);
});
});
