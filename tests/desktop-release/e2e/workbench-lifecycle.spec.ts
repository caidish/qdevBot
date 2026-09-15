import type { ElectronApplication } from "@playwright/test";
import { discoverPrimaryWorkbenchFrame } from "../support/frame-discovery.js";
import { clickQdevbotNativeAlertButton, qdevbotNativeAlertButtons, requestQdevbotNativeQuit } from "../support/macos-native-dialog.js";
import { readIsolatedOperationLedger, terminalSafetyOperationsSince } from "../support/native-faults.js";
import {
  launchPackagedApplication,
  packagedMainProcessId,
  readIsolatedSupervisorProcess,
  rejectDevelopmentWindow,
  test,
  expect,
} from "../support/native-app.js";
import { NATIVE_SAFETY_SELECTORS } from "../support/primary-workbench.js";
import { ensureActiveTutorialControl } from "../support/tutorial-journey.js";

async function waitForApplicationExit(app: ElectronApplication, timeoutMs = 180_000): Promise<void> {
  if (app.process().exitCode !== null) return;
  await Promise.race([
    new Promise<void>((resolve) => app.process().once("exit", () => resolve())),
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Packaged QDevBot did not exit")), timeoutMs)),
  ]);
}

async function focusOnlyQdevbotWindow(application: ElectronApplication): Promise<void> {
  await application.evaluate(({ app, BrowserWindow }) => {
    const windows = BrowserWindow.getAllWindows().filter((window) => !window.isDestroyed() && window.isVisible());
    if (windows.length !== 1) throw new Error(`Expected one visible QDevBot window to focus; found ${windows.length}`);
    app.focus({ steal: true });
    windows[0].focus();
  });
  await expect.poll(() => application.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow() !== null)).toBe(true);
}

test("WB-PKG-LIFE-01 implements Cancel, Stop then Quit, and explicit Leave Running", async ({
  nativeApp,
  appWindow,
  qdevbotWebview,
  releaseHome,
}) => {
  const { sessionId } = await ensureActiveTutorialControl(qdevbotWebview);
  const mainPid = await packagedMainProcessId(nativeApp);
  const owner = (await appWindow.locator(NATIVE_SAFETY_SELECTORS.owner).innerText()).trim();
  expect(owner).not.toBe("");

  await focusOnlyQdevbotWindow(nativeApp);
  await requestQdevbotNativeQuit(nativeApp, mainPid);
  expect(qdevbotNativeAlertButtons(mainPid).sort()).toEqual(["Cancel", "Leave Running", "Stop then Quit"].sort());
  clickQdevbotNativeAlertButton(mainPid, "Cancel");
  await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().filter((window) => window.isVisible()).length)).toBe(1);
  await expect(qdevbotWebview.getByTestId("session-id")).toHaveText(sessionId);
  await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.owner)).toHaveText(owner);

  const beforeStop = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
  const beforeIds = new Set(beforeStop.map((entry) => entry.ledgerEntryId));
  await focusOnlyQdevbotWindow(nativeApp);
  await requestQdevbotNativeQuit(nativeApp, mainPid);
  expect(qdevbotNativeAlertButtons(mainPid).sort()).toEqual(["Cancel", "Leave Running", "Stop then Quit"].sort());
  clickQdevbotNativeAlertButton(mainPid, "Stop then Quit");
  await waitForApplicationExit(nativeApp);
  const stopTerminal = terminalSafetyOperationsSince(readIsolatedOperationLedger(releaseHome), beforeIds);
  expect(stopTerminal).toHaveLength(1);
  expect(stopTerminal[0]).toMatchObject({ kind: "safety-finalization", phase: "committed" });

  const leaveRunningApp = await launchPackagedApplication(releaseHome);
  const leaveRunningWindow = await leaveRunningApp.firstWindow();
  rejectDevelopmentWindow(leaveRunningWindow);
  const leaveRunningWebview = await discoverPrimaryWorkbenchFrame(leaveRunningWindow, { timeoutMs: 90_000 });
  const leaveRunningMainPid = await packagedMainProcessId(leaveRunningApp);
  const restarted = await ensureActiveTutorialControl(leaveRunningWebview);
  const supervisorBeforeLeave = readIsolatedSupervisorProcess(releaseHome);
  expect(supervisorBeforeLeave).not.toBeNull();
  const ledgerBeforeLeave = readIsolatedOperationLedger(releaseHome);

  await focusOnlyQdevbotWindow(leaveRunningApp);
  await requestQdevbotNativeQuit(leaveRunningApp, leaveRunningMainPid);
  expect(qdevbotNativeAlertButtons(leaveRunningMainPid).sort()).toEqual(["Cancel", "Leave Running", "Stop then Quit"].sort());
  clickQdevbotNativeAlertButton(leaveRunningMainPid, "Leave Running");
  await waitForApplicationExit(leaveRunningApp);

  const supervisorAfterLeave = readIsolatedSupervisorProcess(releaseHome);
  expect(supervisorAfterLeave?.pid).toBe(supervisorBeforeLeave?.pid);
  expect(readIsolatedOperationLedger(releaseHome)).toEqual(ledgerBeforeLeave);
  expect(restarted.sessionId).not.toBe("");
});
