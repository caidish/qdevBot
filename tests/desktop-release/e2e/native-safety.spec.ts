import { existsSync, lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Frame, Page } from "@playwright/test";
import { discoverPrimaryWorkbenchFrame, PRIMARY_FRAME_SELECTOR, PRIMARY_ROOT_SELECTOR } from "../support/frame-discovery.js";
import {
  clickQdevbotNativeAlertButton,
  qdevbotNativeSafetyAxSnapshot,
  qdevbotNativeAlertButtons,
} from "../support/macos-native-dialog.js";
import {
  crashPackagedWebviewRenderer,
  crashPackagedOuterRenderer,
  clickNativeWorkbenchRetry,
  hangPackagedWebview,
  killPackagedExtensionHost,
  findIsolatedProjectRoot,
  readIsolatedOperationLedger,
  readNativeWorkbenchRecoveryState,
  terminalSafetyOperationsSince,
  type OperationLedgerEntry,
} from "../support/native-faults.js";
import {
  openAdditionalWindowsApplicationWindow,
  packagedMainProcessId,
  releaseSafetyTestBarrierDirectory,
  reopenWindowThroughLaunchServices,
  test,
  expect,
  waitForZeroWindows,
} from "../support/native-app.js";
import { NATIVE_SAFETY_SELECTORS } from "../support/primary-workbench.js";
import { assertMacTopBar, assertTopBarMatrix } from "../support/top-bar.js";
import { ensureActiveTutorialControl } from "../support/tutorial-journey.js";
import { simulatedSafetyTestBarrierPaths } from "../../../src/desktop/simulated-station-provider.js";

type Fault = "missing-iframe" | "hung-iframe" | "crashed-webview" | "killed-extension-host";
type SafetyAction = "stop" | "estop";

const cases: Array<{ fault: Fault; action: SafetyAction }> = [
  { fault: "missing-iframe", action: "stop" },
  { fault: "missing-iframe", action: "estop" },
  { fault: "hung-iframe", action: "stop" },
  { fault: "hung-iframe", action: "estop" },
  { fault: "crashed-webview", action: "stop" },
  { fault: "crashed-webview", action: "estop" },
  { fault: "killed-extension-host", action: "stop" },
  { fault: "killed-extension-host", action: "estop" },
];

async function injectFault(fault: Fault, page: Page, nativeApp: Parameters<typeof crashPackagedWebviewRenderer>[0]) {
  if (fault === "missing-iframe") {
    await page.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_FRAME_SELECTOR).evaluate((iframe) => iframe.remove());
  } else if (fault === "hung-iframe") {
    await hangPackagedWebview(page);
  } else if (fault === "crashed-webview") {
    await crashPackagedWebviewRenderer(nativeApp, page);
  } else {
    killPackagedExtensionHost(nativeApp);
  }
}

async function waitForTerminalSafetyOperation(
  releaseHome: string,
  previousIds: Set<string>,
  expectedKind: "safety-finalization" | "emergency-stop",
): Promise<{ allNew: OperationLedgerEntry[]; terminal: OperationLedgerEntry }> {
  const deadline = Date.now() + 180_000;
  do {
    const all = readIsolatedOperationLedger(releaseHome);
    const allNew = all.filter((entry) => !previousIds.has(entry.ledgerEntryId) && entry.kind === expectedKind);
    const terminal = terminalSafetyOperationsSince(all, previousIds).filter((entry) => entry.kind === expectedKind);
    if (terminal.length === 1) return { allNew, terminal: terminal[0] };
    if (terminal.length > 1) throw new Error(`Safety action produced ${terminal.length} terminal entries`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${expectedKind} terminal ledger entry`);
}

async function waitForSentSafetyOperation(
  releaseHome: string,
  previousIds: Set<string>,
  expectedKind: "safety-finalization" | "emergency-stop",
): Promise<{ allNew: OperationLedgerEntry[]; operationId: string }> {
  const deadline = Date.now() + 60_000;
  do {
    const allNew = readIsolatedOperationLedger(releaseHome)
      .filter((entry) => !previousIds.has(entry.ledgerEntryId) && entry.kind === expectedKind);
    const sent = allNew.filter((entry) => entry.phase === "sent");
    if (sent.length > 1) throw new Error(`Safety activation produced ${sent.length} sent operations`);
    if (sent.length === 1) {
      const operationId = sent[0]!.operationId;
      expect(allNew.filter((entry) => entry.operationId !== operationId)).toEqual([]);
      expect(allNew.filter((entry) => entry.operationId === operationId && entry.phase === "before-send")).toHaveLength(1);
      expect(allNew.filter((entry) => entry.operationId === operationId && entry.phase === "sent")).toHaveLength(1);
      expect(allNew.filter((entry) => entry.operationId === operationId && entry.phase === "result-received")).toHaveLength(0);
      return { allNew, operationId };
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for runner-observed ${expectedKind} sent evidence`);
}

function assertExactSuccessfulSafetyEvidence(
  allNew: OperationLedgerEntry[],
  terminal: OperationLedgerEntry,
  expectedKind: "safety-finalization" | "emergency-stop",
): void {
  const operation = allNew.filter((entry) => entry.operationId === terminal.operationId);
  expect(operation.map((entry) => entry.phase)).toEqual(["before-send", "sent", "result-received", "committed"]);
  expect(operation.filter((entry) => entry.phase === "before-send")).toHaveLength(1);
  expect(operation.filter((entry) => entry.phase === "sent")).toHaveLength(1);
  expect(operation.filter((entry) => entry.phase === "result-received")).toHaveLength(1);
  expect(operation.filter((entry) => entry.phase === "committed")).toHaveLength(1);
  const result = operation.find((entry) => entry.phase === "result-received")?.details;
  expect(result?.finalReadbacks).toBeTruthy();
  expect(Object.keys(result?.finalReadbacks as Record<string, unknown>)).not.toHaveLength(0);
  const expectedPhases = expectedKind === "emergency-stop"
    ? ["abort", "finalize", "read-final"]
    : ["finalize", "read-final"];
  expect(result?.stepResults).toEqual(expectedPhases.map((phase) =>
    expect.objectContaining({ phase, status: "completed" }),
  ));
  const stepResults = result?.stepResults as Array<{ phase?: string }>;
  for (const phase of expectedPhases) {
    expect(stepResults.filter((step) => step.phase === phase), `${phase} must execute exactly once`).toHaveLength(1);
  }
}

async function recoverWebApp(
  page: Page,
  fault: Fault,
  options: { refreshStoppedRuntime?: boolean } = {},
): Promise<Frame> {
  if (fault === "missing-iframe") {
    await page.reload({ waitUntil: "domcontentloaded" });
  }
  if (fault === "hung-iframe") await new Promise((resolve) => setTimeout(resolve, 30_500));
  const retry = page.getByRole("button", { name: "Retry", exact: false });
  if (await retry.isVisible().catch(() => false)) await retry.click();
  let frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 90_000 });
  if (fault === "killed-extension-host") {
    await expect(frame.getByTestId("composer-degraded")).toHaveCount(0, { timeout: 90_000 });
    const recoveryNotice = frame.getByTestId("toast-error").filter({
      hasText: "The QDevBot extension host stopped. Recovering without replay.",
    });
    await expect(recoveryNotice).toHaveCount(1);
    await recoveryNotice.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(frame.getByTestId("toast-error")).toHaveCount(0);
    if (options.refreshStoppedRuntime) {
      await page.reload({ waitUntil: "domcontentloaded" });
      frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 90_000 });
      await expect(page.locator(PRIMARY_ROOT_SELECTOR))
        .toHaveAttribute("data-qdevbot-bridge-state", "attached", { timeout: 90_000 });
      await expect(frame.getByTestId("safety-strip")).toHaveCount(0, { timeout: 90_000 });
    }
  }
  return frame;
}

async function waitForCrashedWebviewProductRecovery(
  nativeApp: Parameters<typeof crashPackagedWebviewRenderer>[0],
): Promise<Awaited<ReturnType<typeof readNativeWorkbenchRecoveryState>>> {
  const deadline = Date.now() + 90_000;
  let observed = await readNativeWorkbenchRecoveryState(nativeApp);
  while (observed.state !== "live" || observed.frameCount !== 1) {
    if (observed.retryVisible) await clickNativeWorkbenchRetry(nativeApp);
    if (Date.now() >= deadline) throw new Error(`QDevBot WebView recovery did not reach one live frame: ${JSON.stringify(observed)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    observed = await readNativeWorkbenchRecoveryState(nativeApp);
  }
  return observed;
}

async function recoverCrashedWebviewWithNewWindow(
  nativeApp: Parameters<typeof crashPackagedWebviewRenderer>[0],
  releaseHome: string,
  options: { allowActiveControl?: boolean; expectedSessionId?: string } = {},
): Promise<{ page: Page; frame: Frame }> {
  const recovered = await waitForCrashedWebviewProductRecovery(nativeApp);
  if (!options.allowActiveControl && (recovered.stopEnabled || recovered.emergencyStopEnabled)) {
    throw new Error(`Refusing to replace a recovered window while native control is still active: ${JSON.stringify(recovered)}`);
  }
  if (process.platform === "win32") {
    const oldWebContentsId = await nativeApp.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
      if (windows.length !== 1) throw new Error(`Expected one recovered QDevBot window before replacement; found ${windows.length}`);
      return windows[0].webContents.id;
    });
    const page = await openAdditionalWindowsApplicationWindow(nativeApp, releaseHome);
    const frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 90_000 });
    if (options.expectedSessionId) {
      await expect(frame.getByTestId("session-id")).toHaveText(options.expectedSessionId);
    }
    if (options.allowActiveControl) {
      await expect(page.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeEnabled();
      await expect(page.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeEnabled();
    }
    await nativeApp.evaluate(({ BrowserWindow }, staleId) => {
      const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
      const stale = windows.find((candidate) => candidate.webContents.id === staleId);
      if (windows.length !== 2 || !stale) {
        throw new Error(`Expected the stale and replacement QDevBot windows before retirement; found ${windows.length}`);
      }
      stale.destroy();
    }, oldWebContentsId);
    await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed()).length), { timeout: 15_000 }).toBe(1);
    // Retiring the poisoned window can rotate the shared supervisor connection
    // after the replacement first reports ready. Reload once after retirement so
    // the test never starts a control request on that obsolete generation.
    await page.reload({ waitUntil: "domcontentloaded" });
    const refreshedFrame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 90_000 });
    await expect(page.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-bridge-state", "attached", { timeout: 90_000 });
    if (options.expectedSessionId) {
      await expect(refreshedFrame.getByTestId("session-id")).toHaveText(options.expectedSessionId);
    }
    if (options.allowActiveControl) {
      await expect(page.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeEnabled();
      await expect(page.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeEnabled();
    }
    return { page, frame: refreshedFrame };
  }
  await nativeApp.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
    if (windows.length !== 1) throw new Error(`Expected one recovered QDevBot BrowserWindow to destroy; found ${windows.length}`);
    windows[0].destroy();
  });
  await waitForZeroWindows(nativeApp);
  await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length), { timeout: 15_000 }).toBe(0);
  const page = await reopenWindowThroughLaunchServices(nativeApp, releaseHome, { newApplicationInstance: false });
  const frame = await discoverPrimaryWorkbenchFrame(page, { timeoutMs: 90_000 });
  if (options.expectedSessionId) {
    await expect(frame.getByTestId("session-id")).toHaveText(options.expectedSessionId);
  }
  if (options.allowActiveControl) {
    await expect(page.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeEnabled();
    await expect(page.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeEnabled();
  }
  return { page, frame };
}

test.describe.serial("independent native safety authority", () => {
  test.afterEach(async ({ releaseHome, releaseModel }, testInfo) => {
    if (!releaseModel) return;
    await testInfo.attach("release-model-observation.json", {
      body: Buffer.from(`${JSON.stringify(releaseModel.observation, null, 2)}\n`),
      contentType: "application/json",
    });
    if (testInfo.status === testInfo.expectedStatus) return;
    try {
      const projectRoot = findIsolatedProjectRoot(releaseHome);
      const experimentId = JSON.parse(
        readFileSync(join(projectRoot, ".qdevbot", "tutorial-journey.json"), "utf8"),
      ).experimentId as unknown;
      if (typeof experimentId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(experimentId)) {
        throw new Error("Native safety diagnostic has no valid Tutorial Experiment identity.");
      }
      const candidates = [
        ["project.json", join(projectRoot, ".qdevbot", "project.json")],
        ["tutorial-journey.json", join(projectRoot, ".qdevbot", "tutorial-journey.json")],
        ...["agent", "instrmcp", "jupyter", "runtime"].map((source) => [
          `raw-log-${source}.jsonl`,
          join(projectRoot, ".qdevbot", "raw-logs", experimentId, `${source}.jsonl`),
        ]),
      ];
      const runtimeRoot = join(releaseHome, ".qdevbot", "runtime", "desktop");
      if (existsSync(runtimeRoot)) {
        for (const entry of readdirSync(runtimeRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
          candidates.push([
            `jupyter-${entry.name}.log`,
            join(runtimeRoot, entry.name, "jupyter.log"),
          ]);
          const workspaces = join(runtimeRoot, entry.name, "jupyter-workspaces");
          if (!existsSync(workspaces)) continue;
          for (const workspace of readdirSync(workspaces, { withFileTypes: true })) {
            if (!workspace.isFile() || workspace.isSymbolicLink()) continue;
            candidates.push([
              `jupyter-workspace-${workspace.name}`,
              join(workspaces, workspace.name),
            ]);
          }
        }
      }
      for (const [name, path] of candidates) {
        if (!existsSync(path)) continue;
        const info = lstatSync(path);
        if (!info.isFile() || info.isSymbolicLink() || info.size > 8 * 1024 * 1024) continue;
        await testInfo.attach(name, { path });
      }
    } catch (error) {
      await testInfo.attach("native-safety-diagnostic-error.txt", {
        body: Buffer.from(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`),
        contentType: "text/plain",
      });
    }
  });

  test("WB-SAFE-PKG-02 executes the eight real fault × Stop/E-stop cases exactly once", async ({
    nativeApp,
    appWindow,
    qdevbotWebview,
    releaseHome,
  }) => {
    let page = appWindow;
    let frame = qdevbotWebview;
    for (const { fault, action } of cases) {
      await test.step(`${fault} × ${action}`, async () => {
        await ensureActiveTutorialControl(frame);
        const ownerLabel = page.locator(NATIVE_SAFETY_SELECTORS.owner);
        await expect(ownerLabel).toHaveText(/^Control owner: /);
        const owner = (await ownerLabel.innerText()).trim();
        const before = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
        const previousIds = new Set(before.map((entry) => entry.ledgerEntryId));

        await injectFault(fault, page, nativeApp);
        await expect(page.locator(NATIVE_SAFETY_SELECTORS.owner)).toHaveText(owner);
        const control = page.locator(action === "stop" ? NATIVE_SAFETY_SELECTORS.stop : NATIVE_SAFETY_SELECTORS.estop);
        await expect(control).toBeVisible();
        await expect(control).toBeEnabled();
        await control.click();
        const dialog = page.locator(action === "stop" ? NATIVE_SAFETY_SELECTORS.stopDialog : NATIVE_SAFETY_SELECTORS.estopDialog);
        await expect(dialog).toBeVisible();
        await dialog.getByRole("button", {
          name: action === "stop" ? /Stop and run safety finalization/i : /Emergency Stop now/i,
        }).click();

        const expectedKind = action === "stop" ? "safety-finalization" : "emergency-stop";
        const { allNew, terminal } = await waitForTerminalSafetyOperation(releaseHome, previousIds, expectedKind);
        expect(new Set(allNew.map((entry) => entry.operationId))).toEqual(new Set([terminal.operationId]));
        expect(terminal.phase).toBe("committed");
        assertExactSuccessfulSafetyEvidence(allNew, terminal, expectedKind);

        if (fault === "crashed-webview") {
          // A Playwright Page remains permanently poisoned after a real OOPIF
          // process death. Refresh its automation target on Windows; macOS can
          // replace the idle window through LaunchServices with a new Page.
          const recovered = await recoverCrashedWebviewWithNewWindow(nativeApp, releaseHome);
          page = recovered.page;
          frame = recovered.frame;
        } else frame = await recoverWebApp(page, fault, { refreshStoppedRuntime: true });
        const safetyLock = frame.getByTestId("safety-lock-banner");
        if (await safetyLock.isVisible().catch(() => false)) {
          await frame.getByTestId("safety-reconcile").click();
          await frame.getByTestId("safety-reconcile-confirm").click();
          await expect(safetyLock).toHaveCount(0, { timeout: 60_000 });
        }
      });
    }
  });
});

test("WB-PKG-WINCTRL-02 keeps the top bar clear of the native window controls with control active, in Advanced Terminal, and after Emergency Stop", async ({ nativeApp, appWindow, qdevbotWebview }) => {
  await ensureActiveTutorialControl(qdevbotWebview);
  if (process.platform !== "win32") {
    await assertMacTopBar(appWindow);
    return;
  }
  await test.step("control active", () => assertTopBarMatrix(nativeApp, appWindow, "control active"));
  const root = appWindow.locator(PRIMARY_ROOT_SELECTOR);
  await appWindow.locator("[data-qdevbot-advanced-terminal]").click();
  await expect(root).toHaveAttribute("data-qdevbot-state", "terminal");
  await test.step("Advanced Terminal", () => assertTopBarMatrix(nativeApp, appWindow, "Advanced Terminal"));
  await appWindow.locator("[data-qdevbot-terminal-back]").click();
  await expect(root).toHaveAttribute("data-qdevbot-state", "live");
  // The Advanced Terminal title and path leave the bar with the terminal.
  await expect(appWindow.locator("[data-qdevbot-terminal-context]")).toBeHidden();
  await appWindow.locator(NATIVE_SAFETY_SELECTORS.estop).click();
  await appWindow.locator(NATIVE_SAFETY_SELECTORS.estopDialog).getByRole("button", { name: /Emergency Stop now/i }).click();
  // The simulated Station leaves the safety state unknown after an Emergency Stop (it needs a reconcile), so the
  // bar shows either message; the layout must hold for both.
  const state = appWindow.locator(NATIVE_SAFETY_SELECTORS.state);
  await expect(state).not.toHaveAttribute("data-qdevbot-safety-state", /^(control|estopping)$/, { timeout: 120_000 });
  await expect(state).toHaveText(/Emergency Stop complete|Safety state unknown/i);
  await test.step("after Emergency Stop", () => assertTopBarMatrix(nativeApp, appWindow, "after Emergency Stop"));
});

test("WB-SAFE-PKG-01 restores authoritative owner before iframe mount and stops pre-live", async ({ nativeApp, appWindow, qdevbotWebview, releaseHome }) => {
  await ensureActiveTutorialControl(qdevbotWebview);
  const owner = (await appWindow.locator(NATIVE_SAFETY_SELECTORS.owner).innerText()).trim();
  const before = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
  const previousIds = new Set(before.map((entry) => entry.ledgerEntryId));
  await appWindow.context().addInitScript(() => {
    if (localStorage.getItem("qdevbot-test-withhold-prelive") !== "1") return;
    const append = Node.prototype.appendChild;
    Node.prototype.appendChild = function <T extends Node>(child: T): T {
      if (child instanceof HTMLIFrameElement && child.classList.contains("webview")) return child;
      return append.call(this, child) as T;
    };
  });
  await appWindow.evaluate(() => localStorage.setItem("qdevbot-test-withhold-prelive", "1"));
  await nativeApp.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
    if (windows.length !== 1) throw new Error(`Expected one native QDevBot window to close; found ${windows.length}`);
    windows[0].close();
  });
  await waitForZeroWindows(nativeApp);
  const reopened = await reopenWindowThroughLaunchServices(nativeApp, releaseHome);
  await reopened.reload({ waitUntil: "domcontentloaded" });
  await expect(reopened.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-state", "skeleton");
  await expect(reopened.locator(NATIVE_SAFETY_SELECTORS.owner)).toHaveText(owner);
  await expect(reopened.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_FRAME_SELECTOR)).toHaveCount(0);
  await reopened.locator(NATIVE_SAFETY_SELECTORS.stop).click();
  await reopened.locator(NATIVE_SAFETY_SELECTORS.stopDialog).getByRole("button", { name: /Stop and run safety finalization/i }).click();
  const { allNew, terminal } = await waitForTerminalSafetyOperation(releaseHome, previousIds, "safety-finalization");
  expect(terminal.phase).toBe("committed");
  assertExactSuccessfulSafetyEvidence(allNew, terminal, "safety-finalization");
  await reopened.evaluate(() => localStorage.removeItem("qdevbot-test-withhold-prelive"));
  await reopened.reload({ waitUntil: "domcontentloaded" });
  await discoverPrimaryWorkbenchFrame(reopened, { timeoutMs: 90_000 });
});

test("WB-SAFE-PKG-03 rejects a malicious raw iframe Emergency Stop RPC without impairing native controls", async ({ appWindow, qdevbotWebview, releaseHome }) => {
  await ensureActiveTutorialControl(qdevbotWebview);
  const before = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
  const beforeIds = new Set(before.map((entry) => entry.ledgerEntryId));
  const internalWebview = qdevbotWebview.parentFrame();
  if (!internalWebview || internalWebview === appWindow.mainFrame()) {
    throw new Error("QDevBot WebApp is not inside the expected Code OSS internal webview frame");
  }
  for (const method of ["experiment.emergencyStop"]) {
    const requestId = `malicious-${method}-${crypto.randomUUID()}`;
    const request = { schemaVersion: "1.0.0", requestId, method, payload: {} };
    const received = qdevbotWebview.evaluate(async (expectedRequestId) => {
      const received = new Promise<unknown>((resolve) => addEventListener("message", (event) => {
        const data = event.data as { channel?: string; response?: { requestId?: string } };
        if (data?.response?.requestId === expectedRequestId) resolve(data.response);
      }, { once: false }));
      return await Promise.race([received, new Promise((_, reject) => setTimeout(() => reject(new Error("raw RPC response timeout")), 10_000))]);
    }, requestId);
    await internalWebview.evaluate((rawRequest) => {
      const post = (globalThis as typeof globalThis & {
        __vscode_post_message__?: (channel: string, data: unknown) => void;
      }).__vscode_post_message__;
      if (typeof post !== "function") throw new Error("Code OSS webview message channel is unavailable");
      post("onmessage", { message: { channel: "desktop-request", request: rawRequest } });
    }, request);
    const response = await received;
    expect(response).toMatchObject({ ok: false, error: { code: "HOST_SAFETY_AUTHORITY" } });
  }
  expect(readIsolatedOperationLedger(releaseHome, { allowAbsent: true }).filter((entry) => !beforeIds.has(entry.ledgerEntryId))).toEqual([]);
  await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeEnabled();
  await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeEnabled();
});

test("WB-SAFE-PKG-04 deduplicates double activation, Enter+click, and real outer-renderer response loss", async ({ nativeApp, appWindow, qdevbotWebview, releaseHome }) => {
  await ensureActiveTutorialControl(qdevbotWebview);
  const mainPid = await packagedMainProcessId(nativeApp);
  const before = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
  const beforeIds = new Set(before.map((entry) => entry.ledgerEntryId));
  await appWindow.locator(NATIVE_SAFETY_SELECTORS.stop).dblclick();
  const confirm = appWindow.locator(NATIVE_SAFETY_SELECTORS.stopDialog).getByRole("button", { name: /Stop and run safety finalization/i });
  await confirm.focus();
  await confirm.evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
    element.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true }));
    (element as HTMLButtonElement).click();
  });
  const sent = await waitForSentSafetyOperation(releaseHome, beforeIds, "safety-finalization");
  expect(sent.allNew.map((entry) => entry.phase)).toEqual(["before-send", "sent"]);
  const barrier = simulatedSafetyTestBarrierPaths(releaseSafetyTestBarrierDirectory(releaseHome));
  await expect.poll(() => existsSync(barrier.pending), { timeout: 2_000 }).toBe(true);
  const recoveredWindow = nativeApp.waitForEvent("window", { timeout: 90_000 });
  try {
    await crashPackagedOuterRenderer(nativeApp);
  } finally {
    writeFileSync(barrier.release, "release after outer-renderer crash\n", { encoding: "utf8", mode: 0o600 });
  }
  const { allNew, terminal } = await waitForTerminalSafetyOperation(releaseHome, beforeIds, "safety-finalization");
  expect(terminal.operationId).toBe(sent.operationId);
  expect(new Set(allNew.map((entry) => entry.operationId))).toEqual(new Set([sent.operationId]));
  assertExactSuccessfulSafetyEvidence(allNew, terminal, "safety-finalization");
  expect(qdevbotNativeAlertButtons(mainPid).sort()).toEqual(["Diagnostics", "Quit", "Retry"].sort());
  clickQdevbotNativeAlertButton(mainPid, "Retry");
  const recoveredPage: Page = await recoveredWindow;
  await expect(discoverPrimaryWorkbenchFrame(recoveredPage, { timeoutMs: 90_000 })).resolves.toBeDefined();
  const afterRecovery = readIsolatedOperationLedger(releaseHome).filter((entry) => entry.operationId === terminal.operationId);
  expect(afterRecovery.filter((entry) => entry.phase === "result-received")).toHaveLength(1);
  expect(afterRecovery.filter((entry) => entry.phase === "committed")).toHaveLength(1);
});

test("WB-SAFE-PKG-05 traps and restores safety-dialog focus, cancels without dispatch, and announces completion", async ({ appWindow, qdevbotWebview, releaseHome }) => {
  await ensureActiveTutorialControl(qdevbotWebview);
  const beforeCancel = new Set(readIsolatedOperationLedger(releaseHome, { allowAbsent: true }).map((entry) => entry.ledgerEntryId));
  const stop = appWindow.locator(NATIVE_SAFETY_SELECTORS.stop);
  await stop.focus();
  await stop.press("Enter");
  const dialog = appWindow.locator(NATIVE_SAFETY_SELECTORS.stopDialog);
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
  await appWindow.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_FRAME_SELECTOR).evaluate((frame) => (
    (frame as HTMLIFrameElement).focus()
  ));
  await expect.poll(() => appWindow.evaluate(({ dialogSelector, mountSelector }) => {
    const active = document.activeElement as HTMLElement | null;
    const activeDialog = document.querySelector<HTMLDialogElement>(dialogSelector);
    const mount = document.querySelector<HTMLElement>(mountSelector);
    return {
      activeTag: active?.tagName ?? null,
      dialogContainsFocus: activeDialog?.contains(active) ?? false,
      dialogOpen: activeDialog?.open ?? false,
      mountInert: mount?.hasAttribute("inert") ?? false,
    };
  }, { dialogSelector: NATIVE_SAFETY_SELECTORS.stopDialog, mountSelector: `${PRIMARY_ROOT_SELECTOR} > [data-qdevbot-webview-mount]` }), { timeout: 1_000 }).toMatchObject({
    dialogContainsFocus: true,
    dialogOpen: true,
    mountInert: true,
  });
  const controls = dialog.getByRole("button");
  await controls.last().focus();
  await appWindow.keyboard.press("Tab");
  await expect(controls.first()).toBeFocused();
  await appWindow.keyboard.press("Shift+Tab");
  await expect(controls.last()).toBeFocused();
  await appWindow.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(stop).toBeFocused();
  expect(readIsolatedOperationLedger(releaseHome, { allowAbsent: true }).filter((entry) => !beforeCancel.has(entry.ledgerEntryId))).toEqual([]);

  const beforeConfirm = new Set(readIsolatedOperationLedger(releaseHome, { allowAbsent: true }).map((entry) => entry.ledgerEntryId));
  await stop.press("Enter");
  await appWindow.locator(NATIVE_SAFETY_SELECTORS.stopDialog).getByRole("button", { name: /Stop and run safety finalization/i }).click();
  const { allNew, terminal } = await waitForTerminalSafetyOperation(releaseHome, beforeConfirm, "safety-finalization");
  assertExactSuccessfulSafetyEvidence(allNew, terminal, "safety-finalization");
  const terminalAnnouncement = appWindow.locator('[role="status"],[aria-live]').filter({ hasText: /stopped|safe|finalization complete/i });
  await expect(terminalAnnouncement).toHaveCount(1);
  await expect(terminalAnnouncement).toBeFocused();
});

test("WB-SAFE-PKG-06 keeps native safety in keyboard and OS accessibility order for every dead-frame fault", async ({ nativeApp, appWindow, qdevbotWebview, releaseHome }) => {
  const mainPid = await packagedMainProcessId(nativeApp);
  let page = appWindow;
  let frame = qdevbotWebview;
  for (const fault of ["missing-iframe", "hung-iframe", "crashed-webview", "killed-extension-host"] as const) {
    const { sessionId } = await ensureActiveTutorialControl(frame);
    await injectFault(fault, page, nativeApp);
    const stop = page.locator(NATIVE_SAFETY_SELECTORS.stop);
    const estop = page.locator(NATIVE_SAFETY_SELECTORS.estop);
    await expect(stop).toBeEnabled();
    await expect(estop).toBeEnabled();
    await stop.focus();
    await page.keyboard.press("Tab");
    await expect(estop).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(stop).toBeFocused();
    const axNames = qdevbotNativeSafetyAxSnapshot(mainPid).filter((node) => node.enabled).map((node) => `${node.name} ${node.description}`.trim());
    const stopIndex = axNames.findIndex((name) => name.includes("Stop Experiment"));
    const estopIndex = axNames.findIndex((name) => name.includes("Emergency Stop"));
    expect(stopIndex).toBeGreaterThanOrEqual(0);
    expect(estopIndex).toBe(stopIndex + 1);
    await expect(page.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_FRAME_SELECTOR).locator(":focus")).toHaveCount(0);
    if (fault === "crashed-webview") {
      const recovered = await recoverCrashedWebviewWithNewWindow(nativeApp, releaseHome, {
        allowActiveControl: true,
        expectedSessionId: sessionId,
      });
      page = recovered.page;
      frame = recovered.frame;
    } else frame = await recoverWebApp(page, fault);
  }
});
