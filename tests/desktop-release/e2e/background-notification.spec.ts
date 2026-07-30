import { discoverNestedJupyterLabFrame, discoverPrimaryWorkbenchFrame } from "../support/frame-discovery.js";
import {
  activateQdevbotNotification,
  clearQdevbotNotifications,
  readQdevbotNotificationCards,
  waitForQdevbotNotificationCards,
  type QdevbotNotificationCard,
} from "../support/macos-notification-center.js";
import {
  findIsolatedProjectRoot,
  killManagedJupyterServer,
  readIsolatedOperationLedger,
  terminalSafetyOperationsSince,
} from "../support/native-faults.js";
import { readIsolatedSupervisorProcess, rejectDevelopmentWindow, test, expect, waitForZeroWindows } from "../support/native-app.js";
import { NATIVE_SAFETY_SELECTORS } from "../support/primary-workbench.js";
import { ensureActiveTutorialControl } from "../support/tutorial-journey.js";

const FAMILY = {
  approval: /approval|action required|permission|allow/i,
  completion: /measurement completed|measurement complete/i,
  failure: /runtime failed|measurement failed|failure|recovery required/i,
  safety: /safety|emergency stop|stopped safely/i,
} as const;

function assertRedactedLabels(labels: string[], sessionId: string, projectRoot: string): void {
  for (const label of labels) {
    expect(label.length).toBeLessThanOrEqual(512);
    expect(label).not.toContain(sessionId);
    expect(label).not.toContain(projectRoot);
    expect(label).not.toMatch(/(?:Bearer\s+|api[-_ ]?key|authorization|token=|credential)/i);
  }
}

function exactFamilyCard(cards: QdevbotNotificationCard[], family: keyof typeof FAMILY): QdevbotNotificationCard {
  expect(cards, `${family} must be the only independently visible QDevBot notification card`).toHaveLength(1);
  expect(new Set(cards.map((card) => card.identity)).size).toBe(cards.length);
  const matches = cards.filter((card) => FAMILY[family].test(card.label));
  expect(matches, `${family} must produce exactly one independently visible notification card`).toHaveLength(1);
  for (const [other, pattern] of Object.entries(FAMILY)) {
    if (other !== family) expect(cards.filter((card) => pattern.test(card.label)), `${family} must not leak into ${other}`).toEqual([]);
  }
  return matches[0]!;
}

async function activateIntoOneWindow(nativeApp: Parameters<typeof waitForZeroWindows>[0], card: QdevbotNotificationCard) {
  const reopened = nativeApp.waitForEvent("window", { timeout: 30_000 });
  activateQdevbotNotification(card);
  const window = await reopened;
  rejectDevelopmentWindow(window);
  expect(nativeApp.windows()).toHaveLength(1);
  return { window, webview: await discoverPrimaryWorkbenchFrame(window, { timeoutMs: 90_000 }) };
}

test("WB-PKG-NOTIFY-01 clears baseline then delivers approval/completion/failure/safety exactly once and activates each deep link", async ({
  nativeApp,
  appWindow,
  qdevbotWebview,
  releaseHome,
}) => {
  await clearQdevbotNotifications();
  expect(readQdevbotNotificationCards()).toEqual([]);
  const applicationPid = nativeApp.process().pid;
  const supervisorPid = readIsolatedSupervisorProcess(releaseHome)?.pid;
  let window = appWindow;
  let webview = qdevbotWebview;

  await test.step("approval family", async () => {
    const { sessionId } = await ensureActiveTutorialControl(webview);
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    await webview.getByTestId("tutorial-send-prompt").click();
    await window.keyboard.press("Meta+W");
    await waitForZeroWindows(nativeApp);
    const cards = await waitForQdevbotNotificationCards((current) => current.some((card) => FAMILY.approval.test(card.label)), 60_000);
    const labels = cards.map((card) => card.label);
    assertRedactedLabels(labels, sessionId, projectRoot);
    const activated = await activateIntoOneWindow(nativeApp, exactFamilyCard(cards, "approval"));
    window = activated.window; webview = activated.webview;
    expect(nativeApp.process().pid).toBe(applicationPid);
    expect(readIsolatedSupervisorProcess(releaseHome)?.pid).toBe(supervisorPid);
    await expect(webview.getByTestId("session-id")).toHaveText(sessionId);
    const jupyter = await discoverNestedJupyterLabFrame(webview, { timeoutMs: 120_000 });
    await expect(jupyter.getByRole("button", { name: "Allow", exact: true })).toHaveCount(1, { timeout: 120_000 });
  });

  await clearQdevbotNotifications();
  expect(readQdevbotNotificationCards()).toEqual([]);
  await test.step("completion family", async () => {
    const sessionId = (await webview.getByTestId("session-id").innerText()).trim();
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    const ledgerBefore = readIsolatedOperationLedger(releaseHome);
    const jupyter = await discoverNestedJupyterLabFrame(webview, { timeoutMs: 120_000 });
    await jupyter.getByRole("button", { name: "Allow", exact: true }).click();
    await window.keyboard.press("Meta+W");
    await waitForZeroWindows(nativeApp);
    const cards = await waitForQdevbotNotificationCards((current) => current.some((card) => FAMILY.completion.test(card.label)), 180_000);
    const labels = cards.map((card) => card.label);
    assertRedactedLabels(labels, sessionId, projectRoot);
    const activated = await activateIntoOneWindow(nativeApp, exactFamilyCard(cards, "completion"));
    window = activated.window; webview = activated.webview;
    await expect(webview.getByTestId("tutorial-phase")).toContainText(/scan result is recorded with provenance/i, { timeout: 180_000 });
    await expect(webview.getByTestId("session-id")).toHaveText(sessionId);
    const after = readIsolatedOperationLedger(releaseHome);
    for (const entry of ledgerBefore) expect(after.filter((candidate) => candidate.ledgerEntryId === entry.ledgerEntryId)).toHaveLength(1);
  });

  await clearQdevbotNotifications();
  expect(readQdevbotNotificationCards()).toEqual([]);
  await test.step("failure family", async () => {
    const { sessionId } = await ensureActiveTutorialControl(webview);
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    const ledgerBefore = readIsolatedOperationLedger(releaseHome);
    await window.keyboard.press("Meta+W");
    await waitForZeroWindows(nativeApp);
    expect(killManagedJupyterServer(releaseHome).pid).toBeGreaterThan(1);
    const cards = await waitForQdevbotNotificationCards((current) => current.some((card) => FAMILY.failure.test(card.label)), 60_000);
    const labels = cards.map((card) => card.label);
    assertRedactedLabels(labels, sessionId, projectRoot);
    const activated = await activateIntoOneWindow(nativeApp, exactFamilyCard(cards, "failure"));
    window = activated.window; webview = activated.webview;
    await expect(webview.getByTestId("session-id")).toHaveText(sessionId);
    await expect(webview.getByTestId("recovery-banner")).toBeVisible({ timeout: 60_000 });
    await webview.getByTestId("recovery-retry").click();
    await expect(webview.getByTestId("recovery-banner")).toHaveCount(0, { timeout: 180_000 });
    const after = readIsolatedOperationLedger(releaseHome);
    for (const entry of ledgerBefore) expect(after.filter((candidate) => candidate.ledgerEntryId === entry.ledgerEntryId)).toHaveLength(1);
  });

  await clearQdevbotNotifications();
  expect(readQdevbotNotificationCards()).toEqual([]);
  await test.step("safety family", async () => {
    const { sessionId } = await ensureActiveTutorialControl(webview);
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    const before = readIsolatedOperationLedger(releaseHome);
    const previousIds = new Set(before.map((entry) => entry.ledgerEntryId));
    await window.locator(NATIVE_SAFETY_SELECTORS.estop).click();
    await window.locator(NATIVE_SAFETY_SELECTORS.estopDialog).getByRole("button", { name: /Emergency Stop now/i }).evaluate((element) => {
      (element as HTMLButtonElement).click();
      window.close();
    });
    await waitForZeroWindows(nativeApp);
    const cards = await waitForQdevbotNotificationCards((current) => current.some((card) => FAMILY.safety.test(card.label)), 60_000);
    const labels = cards.map((card) => card.label);
    assertRedactedLabels(labels, sessionId, projectRoot);
    await expect.poll(() => terminalSafetyOperationsSince(readIsolatedOperationLedger(releaseHome), previousIds).filter((entry) => entry.kind === "emergency-stop").length, { timeout: 120_000 }).toBe(1);
    const activated = await activateIntoOneWindow(nativeApp, exactFamilyCard(cards, "safety"));
    window = activated.window; webview = activated.webview;
    const safetyLock = webview.getByTestId("safety-lock-banner");
    if (await safetyLock.isVisible().catch(() => false)) {
      await webview.getByTestId("safety-reconcile").click();
      await webview.getByTestId("safety-reconcile-confirm").click();
      await expect(safetyLock).toHaveCount(0, { timeout: 60_000 });
    }
  });

  expect(nativeApp.process().pid).toBe(applicationPid);
  expect(readIsolatedSupervisorProcess(releaseHome)?.pid).toBe(supervisorPid);
});
