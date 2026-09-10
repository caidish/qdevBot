import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import type { Frame, Page, TestInfo } from "@playwright/test";
import { discoverPrimaryWorkbenchFrame } from "../support/frame-discovery.js";
import { findIsolatedProjectRoot } from "../support/native-faults.js";
import { closeQdevbotNativeWindow } from "../support/macos-native-dialog.js";
import {
  packagedMainProcessId,
  readIsolatedSupervisorProcess,
  rejectDevelopmentWindow,
  reopenWindowThroughLaunchServices,
  test,
  expect,
  waitForZeroWindows,
} from "../support/native-app.js";
import { finishTutorialRecovery, inspectTutorialOutputs, runTutorialToResult, startControlWithIdentityConsent } from "../support/tutorial-journey.js";
import { NATIVE_SAFETY_SELECTORS } from "../support/primary-workbench.js";

const FAILURE_EVIDENCE_LIMIT = 8 * 1024 * 1024;

function inside(root: string, candidate: string): boolean {
  const back = relative(root, candidate);
  return back === "" || (back !== ".." && !back.startsWith(`..${sep}`) && !back.startsWith(sep));
}

async function attachTutorialFailureEvidence(
  testInfo: TestInfo,
  releaseHome: string,
): Promise<void> {
  try {
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    const tutorialPath = join(projectRoot, ".qdevbot", "tutorial-journey.json");
    const journey = JSON.parse(readFileSync(tutorialPath, "utf8")) as {
      experimentId?: unknown;
      notebookPath?: unknown;
    };
    if (typeof journey.experimentId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(journey.experimentId)) {
      throw new Error("Tutorial failure evidence has no valid Experiment identity.");
    }
    const candidates = [
      ["project.json", join(projectRoot, ".qdevbot", "project.json")],
      ["tutorial-journey.json", tutorialPath],
      ["operation-ledger.jsonl", join(projectRoot, ".qdevbot", "operations.jsonl")],
      ["device-write-ledger.jsonl", join(projectRoot, ".qdevbot", "device-write-ledger.jsonl")],
      ["audit.jsonl", join(projectRoot, ".qdevbot", "audit", `${journey.experimentId}.jsonl`)],
      ["data-provenance.jsonl", join(projectRoot, ".qdevbot", "data-provenance", `${journey.experimentId}.jsonl`)],
      ...["agent", "instrmcp", "jupyter", "runtime", "safety-provider"].map((source) => [
        `raw-log-${source}.jsonl`,
        join(projectRoot, ".qdevbot", "raw-logs", journey.experimentId as string, `${source}.jsonl`),
      ]),
    ] as Array<[string, string]>;
    if (typeof journey.notebookPath === "string" && journey.notebookPath.length > 0) {
      candidates.push(["tutorial-notebook.ipynb", resolve(projectRoot, journey.notebookPath)]);
    }
    for (const [name, candidate] of candidates) {
      if (!existsSync(candidate)) continue;
      const info = lstatSync(candidate);
      if (info.isSymbolicLink() || !info.isFile() || info.size > FAILURE_EVIDENCE_LIMIT) continue;
      const path = realpathSync(candidate);
      if (!inside(projectRoot, path)) continue;
      await testInfo.attach(name, { path });
    }
  } catch (error) {
    await testInfo.attach("failure-evidence-capture-error.txt", {
      body: Buffer.from(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`),
      contentType: "text/plain",
    });
  }
}

async function finishAndKeepTutorialProject(qdevbotWebview: Frame, appWindow: Page): Promise<void> {
  await finishTutorialRecovery(qdevbotWebview, appWindow);
  await expect(qdevbotWebview.getByTestId("tutorial-keep")).toBeVisible();
  for (const testId of ["dashboard-window-close", "instrument-window-close"]) {
    const close = qdevbotWebview.getByTestId(testId);
    if (await close.isVisible().catch(() => false)) await close.click();
  }
  await qdevbotWebview.getByTestId("tutorial-keep").click();
  await expect(qdevbotWebview.getByTestId("active-project-card")).toBeVisible();
}

test.describe.serial("packaged simulated-Station journey", () => {
  test("Skip has zero Project side effects and remains reversible", async ({ qdevbotWebview }) => {
    await qdevbotWebview.getByTestId("action-tutorial").click();
    await qdevbotWebview.getByTestId("tutorial-skip").click();
    await expect(qdevbotWebview.getByTestId("active-project-card")).toHaveCount(0);
    await expect(qdevbotWebview.getByTestId("tutorial-show-again")).toBeVisible();
    await qdevbotWebview.getByTestId("tutorial-show-again").click();
    await expect(qdevbotWebview.getByTestId("action-tutorial")).toBeVisible();
  });

  test("WB-SIM-PKG-01 runs plan, real Jupyter consent, simulated measurement, data, dashboard, recovery, and Stop", async ({ appWindow, qdevbotWebview, releaseHome, releaseModel }, testInfo) => {
    expect(releaseModel?.kind).toBe("deterministic");
    let measurementId: string;
    try {
      ({ measurementId } = await runTutorialToResult(qdevbotWebview, 30_000));
    } catch (error) {
      await attachTutorialFailureEvidence(testInfo, releaseHome);
      await testInfo.attach("deterministic-model-attempt.json", {
        body: Buffer.from(`${JSON.stringify(releaseModel!.observation, null, 2)}\n`),
        contentType: "application/json",
      });
      throw error;
    }
    await inspectTutorialOutputs(qdevbotWebview, measurementId);
    await finishAndKeepTutorialProject(qdevbotWebview, appWindow);
  });

  test("the main-owned safety UI binds Stop and Emergency Stop to the real owner", async ({ appWindow, qdevbotWebview }) => {
    await runTutorialToResult(qdevbotWebview, 30_000);
    await finishAndKeepTutorialProject(qdevbotWebview, appWindow);
    await qdevbotWebview.getByTestId("return-active-project").click();
    await startControlWithIdentityConsent(qdevbotWebview);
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

  test("reattaches the same live Session after native close and shell reopen in the same app process", async ({
    nativeApp,
    appWindow,
    qdevbotWebview,
    releaseHome,
  }, testInfo) => {
    await runTutorialToResult(qdevbotWebview, 30_000);
    await finishAndKeepTutorialProject(qdevbotWebview, appWindow);
    await qdevbotWebview.getByTestId("return-active-project").click();
    await startControlWithIdentityConsent(qdevbotWebview);
    await expect(qdevbotWebview.getByTestId("safety-strip")).toBeVisible({ timeout: 180_000 });

    const sessionId = (await qdevbotWebview.getByTestId("session-id").innerText()).trim();
    const safetyOwner = (await appWindow.locator(NATIVE_SAFETY_SELECTORS.owner).innerText()).trim();
    expect(sessionId).not.toBe("");
    expect(safetyOwner).not.toBe("");

    const beforeClose = readIsolatedSupervisorProcess(releaseHome);
    expect(beforeClose, "active control must be owned by the isolated persistent supervisor").not.toBeNull();
    const applicationPid = await packagedMainProcessId(nativeApp);
    closeQdevbotNativeWindow(applicationPid);
    await waitForZeroWindows(nativeApp);
    const whileClosed = readIsolatedSupervisorProcess(releaseHome);
    expect(whileClosed?.pid, "closing the window must leave its supervisor alive").toBe(beforeClose?.pid);

    const relaunchedWindow = await reopenWindowThroughLaunchServices(nativeApp, releaseHome);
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
      expect(await packagedMainProcessId(nativeApp)).toBe(applicationPid);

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
