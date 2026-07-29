import { discoverCodeOssWebviewPanelFrame } from "../support/frame-discovery.js";
import {
  launchPackagedApplication,
  readIsolatedSupervisorProcess,
  rejectDevelopmentWindow,
  test,
  expect,
} from "../support/native-app.js";
import { finishTutorialRecovery, inspectTutorialOutputs, runTutorialToResult } from "../support/tutorial-journey.js";

test.describe.serial("packaged simulated-Station journey", () => {
  test("Skip has zero Project side effects and remains reversible", async ({ qdevbotWebview }) => {
    await qdevbotWebview.getByTestId("action-tutorial").click();
    await qdevbotWebview.getByTestId("tutorial-skip").click();
    await expect(qdevbotWebview.getByTestId("active-project-card")).toHaveCount(0);
    await expect(qdevbotWebview.getByTestId("tutorial-show-again")).toBeVisible();
    await qdevbotWebview.getByTestId("tutorial-show-again").click();
    await expect(qdevbotWebview.getByTestId("action-tutorial")).toBeVisible();
  });

  test("runs plan, real Jupyter consent, simulated measurement, data, dashboard, recovery, and Stop", async ({ qdevbotWebview, releaseModel }) => {
    expect(releaseModel?.kind).toBe("deterministic");
    const { measurementId } = await runTutorialToResult(qdevbotWebview);
    await inspectTutorialOutputs(qdevbotWebview, measurementId);
    await finishTutorialRecovery(qdevbotWebview);
    await expect(qdevbotWebview.getByTestId("tutorial-keep")).toBeVisible();
    await qdevbotWebview.getByTestId("tutorial-keep").click();
    await expect(qdevbotWebview.getByTestId("active-project-card")).toBeVisible();
  });

  test("the active-control safety UI binds Stop and Emergency Stop to the real owner", async ({ qdevbotWebview }) => {
    await qdevbotWebview.getByTestId("return-active-project").click();
    await qdevbotWebview.getByTestId("exp-start-control").click();
    const switchDialog = qdevbotWebview.getByTestId("switch-control-confirm");
    if (await switchDialog.count()) await qdevbotWebview.getByTestId("switch-control-yes").click();
    await expect(qdevbotWebview.getByTestId("safety-strip")).toBeVisible({ timeout: 180_000 });
    await qdevbotWebview.getByTestId("exp-stop").click();
    await expect(qdevbotWebview.getByTestId("stop-preview")).toBeVisible();
    await qdevbotWebview.getByTestId("stop-cancel").click();
    await qdevbotWebview.getByTestId("exp-estop").click();
    await expect(qdevbotWebview.getByTestId("estop-confirm")).toContainText(/bypasses the Agent and the notebook/i);
    await qdevbotWebview.getByTestId("estop-confirm-yes").click();
    await expect(qdevbotWebview.getByTestId("safety-strip")).toHaveCount(0, { timeout: 120_000 });
    const safetyLock = qdevbotWebview.getByTestId("safety-lock-banner");
    await expect(safetyLock).toBeVisible();
    await expect(safetyLock).toContainText(/Safety state unknown|write operations are blocked/i);
    await qdevbotWebview.getByTestId("safety-reconcile").click();
    await qdevbotWebview.getByTestId("safety-reconcile-confirm").click();
    await expect(safetyLock).toHaveCount(0);
  });

  test("reattaches the same live Session and safety state after the packaged app closes", async ({
    nativeApp,
    qdevbotWebview,
    releaseHome,
  }, testInfo) => {
    await qdevbotWebview.getByTestId("exp-start-control").click();
    const switchDialog = qdevbotWebview.getByTestId("switch-control-confirm");
    if (await switchDialog.count()) await qdevbotWebview.getByTestId("switch-control-yes").click();
    await expect(qdevbotWebview.getByTestId("safety-strip")).toBeVisible({ timeout: 180_000 });

    const sessionId = (await qdevbotWebview.getByTestId("session-id").innerText()).trim();
    const safetyOwner = (await qdevbotWebview.getByTestId("safety-strip-owner").innerText()).trim();
    expect(sessionId).not.toBe("");
    expect(safetyOwner).not.toBe("");
    await qdevbotWebview.getByTestId("exp-stop").click();
    await expect(qdevbotWebview.getByTestId("stop-preview")).toBeVisible();
    const safetyPreview = (await qdevbotWebview.getByTestId("stop-preview").innerText()).trim();
    await qdevbotWebview.getByTestId("stop-cancel").click();

    const beforeClose = readIsolatedSupervisorProcess(releaseHome);
    expect(beforeClose, "active control must be owned by the isolated persistent supervisor").not.toBeNull();
    await nativeApp.close();
    const whileClosed = readIsolatedSupervisorProcess(releaseHome);
    expect(whileClosed?.pid, "closing the real app must leave its supervisor alive").toBe(beforeClose?.pid);

    const relaunched = await launchPackagedApplication(releaseHome);
    try {
      const relaunchedWindow = await relaunched.firstWindow();
      rejectDevelopmentWindow(relaunchedWindow);
      relaunchedWindow.on("domcontentloaded", () => rejectDevelopmentWindow(relaunchedWindow));
      const reattachedWebview = await discoverCodeOssWebviewPanelFrame(relaunchedWindow, { timeoutMs: 90_000 });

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
      await expect(reattachedWebview.getByTestId("safety-strip-owner")).toHaveText(safetyOwner);
      expect(readIsolatedSupervisorProcess(releaseHome)?.pid).toBe(beforeClose?.pid);

      await reattachedWebview.getByTestId("exp-stop").click();
      await expect(reattachedWebview.getByTestId("stop-preview")).toBeVisible();
      await expect(reattachedWebview.getByTestId("stop-preview")).toHaveText(safetyPreview);
      await reattachedWebview.getByTestId("stop-confirm").click();
      await expect(reattachedWebview.getByTestId("safety-strip")).toHaveCount(0, { timeout: 120_000 });

      await testInfo.attach("packaged-background-survival.json", {
        body: Buffer.from(JSON.stringify({
          sessionId,
          safetyOwner,
          supervisorPid: beforeClose?.pid,
          survivedAppClose: true,
          reattached: true,
          finalAction: "Stop and run safety finalization",
        }, null, 2)),
        contentType: "application/json",
      });
    } finally {
      await relaunched.close().catch(() => undefined);
    }
  });
});
