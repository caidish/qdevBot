import { discoverPrimaryWorkbenchFrame } from "../support/frame-discovery.js";
import {
  readIsolatedSupervisorProcess,
  rejectDevelopmentWindow,
  reopenWindowThroughLaunchServices,
  test,
  expect,
  waitForZeroWindows,
} from "../support/native-app.js";
import { finishTutorialRecovery, inspectTutorialOutputs, runTutorialToResult } from "../support/tutorial-journey.js";
import { NATIVE_SAFETY_SELECTORS } from "../support/primary-workbench.js";

test.describe.serial("packaged simulated-Station journey", () => {
  test("Skip has zero Project side effects and remains reversible", async ({ qdevbotWebview }) => {
    await qdevbotWebview.getByTestId("action-tutorial").click();
    await qdevbotWebview.getByTestId("tutorial-skip").click();
    await expect(qdevbotWebview.getByTestId("active-project-card")).toHaveCount(0);
    await expect(qdevbotWebview.getByTestId("tutorial-show-again")).toBeVisible();
    await qdevbotWebview.getByTestId("tutorial-show-again").click();
    await expect(qdevbotWebview.getByTestId("action-tutorial")).toBeVisible();
  });

  test("runs plan, real Jupyter consent, simulated measurement, data, dashboard, recovery, and Stop", async ({ appWindow, qdevbotWebview, releaseModel }, testInfo) => {
    expect(releaseModel?.kind).toBe("deterministic");
    let measurementId: string;
    try {
      ({ measurementId } = await runTutorialToResult(qdevbotWebview, 30_000));
    } catch (error) {
      await testInfo.attach("deterministic-model-attempt.json", {
        body: Buffer.from(`${JSON.stringify(releaseModel!.observation, null, 2)}\n`),
        contentType: "application/json",
      });
      throw error;
    }
    await inspectTutorialOutputs(qdevbotWebview, measurementId);
    await finishTutorialRecovery(qdevbotWebview, appWindow);
    await expect(qdevbotWebview.getByTestId("tutorial-keep")).toBeVisible();
    await qdevbotWebview.getByTestId("tutorial-keep").click();
    await expect(qdevbotWebview.getByTestId("active-project-card")).toBeVisible();
  });

  test("the main-owned safety UI binds Stop and Emergency Stop to the real owner", async ({ appWindow, qdevbotWebview }) => {
    await qdevbotWebview.getByTestId("return-active-project").click();
    await qdevbotWebview.getByTestId("exp-start-control").click();
    const switchDialog = qdevbotWebview.getByTestId("switch-control-confirm");
    if (await switchDialog.count()) await qdevbotWebview.getByTestId("switch-control-yes").click();
    await expect(qdevbotWebview.getByTestId("safety-strip")).toBeVisible({ timeout: 180_000 });
    await expect(qdevbotWebview.getByTestId("exp-stop")).toHaveCount(0);
    await expect(qdevbotWebview.getByTestId("exp-estop")).toHaveCount(0);
    await appWindow.locator(NATIVE_SAFETY_SELECTORS.stop).click();
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stopDialog)).toBeVisible();
    await appWindow.getByRole("button", { name: "Cancel", exact: true }).click();
    await appWindow.locator(NATIVE_SAFETY_SELECTORS.estop).click();
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.estopDialog)).toContainText(/bypasses the Agent and the notebook/i);
    await appWindow.getByRole("button", { name: /Emergency Stop now/i }).click();
    await expect(qdevbotWebview.getByTestId("safety-strip")).toHaveCount(0, { timeout: 120_000 });
    const safetyLock = qdevbotWebview.getByTestId("safety-lock-banner");
    await expect(safetyLock).toBeVisible();
    await expect(safetyLock).toContainText(/Safety state unknown|write operations are blocked/i);
    await qdevbotWebview.getByTestId("safety-reconcile").click();
    await qdevbotWebview.getByTestId("safety-reconcile-confirm").click();
    await expect(safetyLock).toHaveCount(0);
  });

  test("reattaches the same live Session after Cmd+W and LaunchServices reopen in the same app process", async ({
    nativeApp,
    appWindow,
    qdevbotWebview,
    releaseHome,
  }, testInfo) => {
    await qdevbotWebview.getByTestId("exp-start-control").click();
    const switchDialog = qdevbotWebview.getByTestId("switch-control-confirm");
    if (await switchDialog.count()) await qdevbotWebview.getByTestId("switch-control-yes").click();
    await expect(qdevbotWebview.getByTestId("safety-strip")).toBeVisible({ timeout: 180_000 });

    const sessionId = (await qdevbotWebview.getByTestId("session-id").innerText()).trim();
    const safetyOwner = (await appWindow.locator(NATIVE_SAFETY_SELECTORS.owner).innerText()).trim();
    expect(sessionId).not.toBe("");
    expect(safetyOwner).not.toBe("");

    const beforeClose = readIsolatedSupervisorProcess(releaseHome);
    expect(beforeClose, "active control must be owned by the isolated persistent supervisor").not.toBeNull();
    const applicationPid = nativeApp.process().pid;
    await appWindow.keyboard.press("Meta+W");
    await waitForZeroWindows(nativeApp);
    const whileClosed = readIsolatedSupervisorProcess(releaseHome);
    expect(whileClosed?.pid, "closing the window must leave its supervisor alive").toBe(beforeClose?.pid);

    const relaunchedWindow = await reopenWindowThroughLaunchServices(nativeApp);
    try {
      rejectDevelopmentWindow(relaunchedWindow);
      relaunchedWindow.on("domcontentloaded", () => rejectDevelopmentWindow(relaunchedWindow));
      const reattachedWebview = await discoverPrimaryWorkbenchFrame(relaunchedWindow, { timeoutMs: 90_000 });

      const activeProjectCard = reattachedWebview.getByTestId("active-project-card");
      const safetyStrip = reattachedWebview.getByTestId("safety-strip");
      await Promise.race([
        activeProjectCard.waitFor({ state: "visible", timeout: 180_000 }),
        safetyStrip.waitFor({ state: "visible", timeout: 180_000 }),
      ]);
      if (await activeProjectCard.isVisible().catch(() => false)) {
        await reattachedWebview.getByTestId("return-active-project").click();
      }
      await expect(reattachedWebview.getByTestId("safety-strip")).toBeVisible({ timeout: 180_000 });
      await expect(reattachedWebview.getByTestId("session-id")).toHaveText(sessionId);
      await expect(relaunchedWindow.locator(NATIVE_SAFETY_SELECTORS.owner)).toHaveText(safetyOwner);
      expect(readIsolatedSupervisorProcess(releaseHome)?.pid).toBe(beforeClose?.pid);
      expect(nativeApp.process().pid).toBe(applicationPid);

      await relaunchedWindow.locator(NATIVE_SAFETY_SELECTORS.stop).click();
      await expect(relaunchedWindow.locator(NATIVE_SAFETY_SELECTORS.stopDialog)).toBeVisible();
      await relaunchedWindow.getByRole("button", { name: /Stop and run safety finalization/i }).click();
      await expect(reattachedWebview.getByTestId("safety-strip")).toHaveCount(0, { timeout: 120_000 });

      await testInfo.attach("packaged-background-survival.json", {
        body: Buffer.from(JSON.stringify({
          sessionId,
          safetyOwner,
          supervisorPid: beforeClose?.pid,
          survivedAppClose: true,
          reattached: true,
          sameApplicationPid: true,
          finalAction: "Stop and run safety finalization",
        }, null, 2)),
        contentType: "application/json",
      });
    } finally {
      // Keep one packaged window available for the remaining serial native
      // boundary specs. The worker fixture owns final application teardown.
      expect(nativeApp.windows()).toContain(relaunchedWindow);
    }
  });
});
