import { discoverPrimaryWorkbenchFrame } from "../support/frame-discovery.js";
import {
  crashPackagedWebviewRenderer,
  findPackagedExtensionHost,
  killPackagedExtensionHost,
  readIsolatedOperationLedger,
} from "../support/native-faults.js";
import { test, expect } from "../support/native-app.js";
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

test.describe.serial("WB-PKG-CRASH-01 real component crash recovery", () => {
  test("WB-PKG-CRASH-01 webview renderer crash preserves native safety, rotates the frame, and reattaches without replay", async ({
    nativeApp,
    appWindow,
    qdevbotWebview,
    releaseHome,
  }) => {
    const { sessionId } = await ensureActiveTutorialControl(qdevbotWebview);
    const ledgerBefore = readIsolatedOperationLedger(releaseHome);
    const transcriptItems = await qdevbotWebview.locator('[data-testid^="msg-"], [data-testid="harness-panel"]').count();
    const crashedContentsId = await crashPackagedWebviewRenderer(nativeApp);
    expect(crashedContentsId).toBeGreaterThan(0);

    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.chrome)).toBeVisible();
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeEnabled();
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeEnabled();
    await expect(appWindow.locator("#qdevbot-primary-workbench")).toHaveAttribute("data-qdevbot-state", /^(?:skeleton|fatal)$/);
    const retry = appWindow.getByRole("button", { name: "Retry", exact: false });
    if (await retry.isVisible().catch(() => false)) await retry.click();

    const replacement = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
    expect(replacement).not.toBe(qdevbotWebview);
    await expect(replacement.getByTestId("session-id")).toHaveText(sessionId);
    await expect(replacement.locator('[data-testid^="msg-"], [data-testid="harness-panel"]')).toHaveCount(transcriptItems);
    expect(readIsolatedOperationLedger(releaseHome)).toEqual(ledgerBefore);
  });

  test("extension-host crash visibly degrades non-safety UI, recovers, and never replays work", async ({
    nativeApp,
    appWindow,
    qdevbotWebview,
    releaseHome,
  }) => {
    const { sessionId } = await ensureActiveTutorialControl(qdevbotWebview);
    const before = findPackagedExtensionHost(nativeApp);
    const ledgerBefore = readIsolatedOperationLedger(releaseHome);
    expect(killPackagedExtensionHost(nativeApp)).toBe(before.pid);

    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeEnabled();
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeEnabled();
    await expect(qdevbotWebview.getByTestId("composer-degraded")).toBeVisible({ timeout: 30_000 });
    const replacement = await waitForReplacementExtensionHost(before.pid, nativeApp);
    expect(replacement.pid).not.toBe(before.pid);
    await expect(qdevbotWebview.getByTestId("composer-degraded")).toHaveCount(0, { timeout: 90_000 });
    await expect(qdevbotWebview.getByTestId("session-id")).toHaveText(sessionId);
    expect(readIsolatedOperationLedger(releaseHome)).toEqual(ledgerBefore);
  });
});
