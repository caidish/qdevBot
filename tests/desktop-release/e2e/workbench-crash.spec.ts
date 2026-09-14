import { discoverPrimaryWorkbenchFrame, PRIMARY_ROOT_SELECTOR } from "../support/frame-discovery.js";
import {
  crashPackagedWebviewRenderer,
  clickNativeWorkbenchRetry,
  findPackagedExtensionHost,
  killPackagedExtensionHost,
  readNativeWorkbenchRecoveryState,
  readIsolatedOperationLedger,
} from "../support/native-faults.js";
import { openAdditionalWindowsApplicationWindow, test, expect } from "../support/native-app.js";
import { NATIVE_SAFETY_SELECTORS } from "../support/primary-workbench.js";
import { ensureActiveTutorialControl } from "../support/tutorial-journey.js";

async function waitForReplacementExtensionHost(previousPid: number, nativeApp: Parameters<typeof findPackagedExtensionHost>[0]) {
  const deadline = Date.now() + 60_000;
  let lastError: unknown;
  do {
    try {
      const current = findPackagedExtensionHost(nativeApp);
      if (current.pid !== previousPid) return current;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  throw new Error(`Extension host was not replaced after crash: ${lastError instanceof Error ? lastError.message : "same PID remained"}`);
}

async function recoverCrashedWebviewWithFreshAutomationTarget(
  nativeApp: Parameters<typeof crashPackagedWebviewRenderer>[0],
  page: Parameters<typeof discoverPrimaryWorkbenchFrame>[0],
  releaseHome: string,
  expectedSessionId: string,
) {
  const deadline = Date.now() + 90_000;
  let recovery = await readNativeWorkbenchRecoveryState(nativeApp);
  while (recovery.state !== "live" || recovery.frameCount !== 1) {
    if (recovery.retryVisible) await clickNativeWorkbenchRetry(nativeApp);
    if (Date.now() >= deadline) throw new Error(`QDevBot WebView recovery did not reach one live frame: ${JSON.stringify(recovery)}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    recovery = await readNativeWorkbenchRecoveryState(nativeApp);
  }
  if (process.platform === "win32") {
    const staleWebContentsId = await nativeApp.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
      if (windows.length !== 1) throw new Error(`Expected one recovered QDevBot window before replacement; found ${windows.length}`);
      return windows[0].webContents.id;
    });
    const replacementPage = await openAdditionalWindowsApplicationWindow(nativeApp, releaseHome);
    const replacementFrame = await discoverPrimaryWorkbenchFrame(replacementPage, { timeoutMs: 90_000 });
    await expect(replacementFrame.getByTestId("session-id")).toHaveText(expectedSessionId);
    await expect(replacementPage.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeEnabled();
    await expect(replacementPage.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeEnabled();
    await nativeApp.evaluate(({ BrowserWindow }, staleId) => {
      const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
      const stale = windows.find((candidate) => candidate.webContents.id === staleId);
      if (windows.length !== 2 || !stale) {
        throw new Error(`Expected the stale and replacement QDevBot windows before retirement; found ${windows.length}`);
      }
      stale.destroy();
    }, staleWebContentsId);
    await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed()).length), { timeout: 15_000 }).toBe(1);
    return replacementFrame;
  }
  await nativeApp.evaluate(({ BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
    if (windows.length !== 1) throw new Error(`Expected one QDevBot outer BrowserWindow to reload; found ${windows.length}`);
    windows[0].webContents.reload();
  });
  await page.waitForLoadState("domcontentloaded", { timeout: 90_000 });
  return discoverPrimaryWorkbenchFrame(page, { timeoutMs: 90_000 });
}

test.describe.serial("WB-PKG-CRASH-01 real component crash recovery", () => {
  test("extension-host crash shows recovery, reattaches, and never replays work", async ({
    nativeApp,
    appWindow,
    qdevbotWebview,
    releaseHome,
  }) => {
    const { sessionId } = await ensureActiveTutorialControl(qdevbotWebview);
    const before = findPackagedExtensionHost(nativeApp);
    const ledgerBefore = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
    expect(killPackagedExtensionHost(nativeApp)).toBe(before.pid);

    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeEnabled();
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeEnabled();
    const recoveryNotice = qdevbotWebview.getByTestId("toast-error").filter({
      hasText: "The QDevBot extension host stopped. Recovering without replay.",
    });
    await expect(recoveryNotice).toBeVisible({ timeout: 30_000 });
    const replacement = await waitForReplacementExtensionHost(before.pid, nativeApp);
    expect(replacement.pid).not.toBe(before.pid);
    await expect(appWindow.locator(PRIMARY_ROOT_SELECTOR))
      .toHaveAttribute("data-qdevbot-bridge-state", "attached", { timeout: 90_000 });
    await expect(qdevbotWebview.getByTestId("session-id")).toHaveText(sessionId);
    await recoveryNotice.getByRole("button", { name: "Dismiss notification" }).click();
    await expect(qdevbotWebview.getByTestId("toast-error")).toHaveCount(0);
    expect(readIsolatedOperationLedger(releaseHome, { allowAbsent: true })).toEqual(ledgerBefore);
  });

  // A real OOPIF process death permanently poisons Playwright's Page target,
  // even after the product has recovered. Keep this destructive renderer case
  // last so the extension-host boundary is exercised through a live target.
  test("WB-PKG-CRASH-01 webview renderer crash preserves native safety, rotates the frame, and reattaches without replay", async ({
    nativeApp,
    appWindow,
    qdevbotWebview,
    releaseHome,
  }) => {
    const { sessionId } = await ensureActiveTutorialControl(qdevbotWebview);
    const ledgerBefore = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
    const messageTextsBefore = await qdevbotWebview.locator('[data-testid^="msg-"]').allTextContents();
    const harnessPanelsBefore = await qdevbotWebview.getByTestId("harness-panel").count();
    const crashedRendererPid = await crashPackagedWebviewRenderer(nativeApp, appWindow);
    expect(crashedRendererPid).toBeGreaterThan(0);

    await expect.poll(() => readNativeWorkbenchRecoveryState(nativeApp), { timeout: 30_000 }).toEqual({
      state: "fatal",
      frameCount: 1,
      stopEnabled: true,
      emergencyStopEnabled: true,
      retryVisible: true,
      focusedLabel: "Retry",
    });
    const replacement = await recoverCrashedWebviewWithFreshAutomationTarget(nativeApp, appWindow, releaseHome, sessionId);
    expect(replacement).not.toBe(qdevbotWebview);
    await expect(replacement.getByTestId("session-id")).toHaveText(sessionId);
    await expect(replacement.getByTestId("harness-panel")).toHaveCount(harnessPanelsBefore);
    const replacementMessages = replacement.locator('[data-testid^="msg-"]');
    await expect(replacementMessages).toHaveCount(messageTextsBefore.length + 1);
    const messagesAfter = await replacementMessages.allTextContents();
    const recoveryOnly = [...messagesAfter];
    for (const previous of messageTextsBefore) {
      const index = recoveryOnly.indexOf(previous);
      expect(index, `Original transcript item disappeared after renderer recovery: ${previous}`).toBeGreaterThanOrEqual(0);
      recoveryOnly.splice(index, 1);
    }
    expect(recoveryOnly).toHaveLength(1);
    expect(recoveryOnly[0]).toContain("QDevBot Desktop resumed this persistent Session");
    expect(recoveryOnly[0]).toContain("Do not replay an interrupted notebook cell, tool call, or hardware action");
    expect(readIsolatedOperationLedger(releaseHome, { allowAbsent: true })).toEqual(ledgerBefore);
  });
});
