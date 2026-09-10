import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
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
import { packagedExecutable, readIsolatedSupervisorProcess, rejectDevelopmentWindow, test, expect, waitForZeroWindows } from "../support/native-app.js";
import { NATIVE_SAFETY_SELECTORS } from "../support/primary-workbench.js";
import { ensureActiveTutorialControl } from "../support/tutorial-journey.js";
import { registerWindowsNotificationProtocolForTest, type WindowsProtocolRegistration } from "../support/windows-notification-center.js";

let windowsProtocolRegistration: WindowsProtocolRegistration | null = null;
test.beforeEach(async ({ releaseHome }) => {
  if (process.platform === "win32") {
    windowsProtocolRegistration = registerWindowsNotificationProtocolForTest(packagedExecutable(), join(releaseHome, "u"));
  }
});
test.afterEach(() => {
  windowsProtocolRegistration?.restore();
  windowsProtocolRegistration = null;
});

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

function exactFamilyCard(
  cards: QdevbotNotificationCard[],
  family: keyof typeof FAMILY,
  consumedFamilies: ReadonlySet<keyof typeof FAMILY>,
): QdevbotNotificationCard {
  expect(new Set(cards.map((card) => card.identity)).size).toBe(cards.length);
  const matches = cards.filter((card) => FAMILY[family].test(card.label));
  expect(matches, `${family} must produce exactly one independently visible notification card`).toHaveLength(1);
  for (const card of cards.filter((candidate) => candidate.identity !== matches[0]!.identity)) {
    const historicalFamilies = [...consumedFamilies].filter((consumed) => FAMILY[consumed].test(card.label));
    expect(historicalFamilies, `${family} may coexist only with an already-consumed native grouped-history family`).not.toEqual([]);
  }
  return matches[0]!;
}

async function activateIntoOneWindow(nativeApp: Parameters<typeof waitForZeroWindows>[0], existingWindow: Page, card: QdevbotNotificationCard) {
  const existing = existingWindow.isClosed() ? null : existingWindow;
  const reopened = existing ? null : nativeApp.waitForEvent("window", { timeout: 30_000 });
  activateQdevbotNotification(card);
  const window = existing ?? await reopened!;
  await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().filter((candidate) => candidate.isVisible()).length), { timeout: 30_000 }).toBe(1);
  rejectDevelopmentWindow(window);
  expect(nativeApp.windows()).toHaveLength(1);
  return { window, webview: await discoverPrimaryWorkbenchFrame(window, { timeoutMs: 90_000 }) };
}

test("WB-PKG-NOTIFY-01 clears baseline then delivers approval/completion/failure/safety exactly once and activates each deep link", async ({
  nativeApp,
  appWindow,
  qdevbotWebview,
  releaseHome,
}, testInfo) => {
  await clearQdevbotNotifications();
  expect(readQdevbotNotificationCards()).toEqual([]);
  const applicationPid = nativeApp.process().pid;
  const supervisorPid = readIsolatedSupervisorProcess(releaseHome)?.pid;
  let window = appWindow;
  let webview = qdevbotWebview;
  const consumedNotificationFamilies = new Set<keyof typeof FAMILY>();

  await test.step("approval family", async () => {
    const { sessionId } = await ensureActiveTutorialControl(webview);
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    await webview.getByTestId("tutorial-send-prompt").click();
    await nativeApp.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed() && candidate.isVisible());
      if (windows.length !== 1) throw new Error(`Expected one visible QDevBot window to close; found ${windows.length}`);
      windows[0].close();
    });
    await waitForZeroWindows(nativeApp);
    const cards = await waitForQdevbotNotificationCards((current) => current.some((card) => FAMILY.approval.test(card.label)), 60_000);
    const labels = cards.map((card) => card.label);
    assertRedactedLabels(labels, sessionId, projectRoot);
    const card = exactFamilyCard(cards, "approval", consumedNotificationFamilies);
    const activated = await activateIntoOneWindow(nativeApp, window, card);
    consumedNotificationFamilies.add("approval");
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
    const ledgerBefore = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
    const jupyter = await discoverNestedJupyterLabFrame(webview, { timeoutMs: 120_000 });
    await jupyter.getByRole("button", { name: "Allow", exact: true }).click();
    await nativeApp.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
      if (windows.length !== 1) throw new Error(`Expected one native QDevBot window to close; found ${windows.length}`);
      windows[0].close();
    });
    await waitForZeroWindows(nativeApp);
    const cards = await waitForQdevbotNotificationCards((current) => current.some((card) => FAMILY.completion.test(card.label)), 180_000);
    const labels = cards.map((card) => card.label);
    assertRedactedLabels(labels, sessionId, projectRoot);
    const card = exactFamilyCard(cards, "completion", consumedNotificationFamilies);
    const activated = await activateIntoOneWindow(nativeApp, window, card);
    consumedNotificationFamilies.add("completion");
    window = activated.window; webview = activated.webview;
    try {
      await expect(webview.getByTestId("tutorial-phase")).toContainText(/scan result is recorded with provenance/i, { timeout: 180_000 });
    } catch (error) {
      await testInfo.attach("completion-tutorial-journey.json", {
        body: Buffer.from(readFileSync(join(projectRoot, ".qdevbot", "tutorial-journey.json"))),
        contentType: "application/json",
      });
      throw error;
    }
    await expect(webview.getByTestId("session-id")).toHaveText(sessionId);
    const after = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
    for (const entry of ledgerBefore) expect(after.filter((candidate) => candidate.ledgerEntryId === entry.ledgerEntryId)).toHaveLength(1);
  });

  await clearQdevbotNotifications();
  expect(readQdevbotNotificationCards()).toEqual([]);
  await test.step("failure family", async () => {
    const { sessionId } = await ensureActiveTutorialControl(webview);
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    const ledgerBefore = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
    await nativeApp.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
      if (windows.length !== 1) throw new Error(`Expected one native QDevBot window to close; found ${windows.length}`);
      windows[0].close();
    });
    await waitForZeroWindows(nativeApp);
    expect(killManagedJupyterServer(releaseHome).pid).toBeGreaterThan(1);
    const cards = await waitForQdevbotNotificationCards((current) => current.some((card) => FAMILY.failure.test(card.label)), 60_000);
    const labels = cards.map((card) => card.label);
    assertRedactedLabels(labels, sessionId, projectRoot);
    const card = exactFamilyCard(cards, "failure", consumedNotificationFamilies);
    const activated = await activateIntoOneWindow(nativeApp, window, card);
    consumedNotificationFamilies.add("failure");
    window = activated.window; webview = activated.webview;
    await expect(webview.getByTestId("session-id")).toHaveText(sessionId);
    await expect(webview.getByTestId("recovery-banner")).toBeVisible({ timeout: 60_000 });
    await webview.getByTestId("recovery-retry").click();
    await expect(webview.getByTestId("recovery-banner")).toHaveCount(0, { timeout: 180_000 });
    const after = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
    for (const entry of ledgerBefore) expect(after.filter((candidate) => candidate.ledgerEntryId === entry.ledgerEntryId)).toHaveLength(1);
  });

  await clearQdevbotNotifications();
  expect(readQdevbotNotificationCards()).toEqual([]);
  await test.step("safety family", async () => {
    const { sessionId } = await ensureActiveTutorialControl(webview);
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    const before = readIsolatedOperationLedger(releaseHome, { allowAbsent: true });
    const previousIds = new Set(before.map((entry) => entry.ledgerEntryId));
    await window.locator(NATIVE_SAFETY_SELECTORS.estop).click();
    await window.locator(NATIVE_SAFETY_SELECTORS.estopDialog).getByRole("button", { name: /Emergency Stop now/i }).click();
    await expect(window.locator(NATIVE_SAFETY_SELECTORS.state)).toHaveAttribute("data-qdevbot-safety-state", "estopping");
    await nativeApp.evaluate(({ BrowserWindow }) => {
      const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
      if (windows.length !== 1) throw new Error(`Expected one native QDevBot window to close; found ${windows.length}`);
      windows[0].close();
    });
    await waitForZeroWindows(nativeApp);
    const cards = await waitForQdevbotNotificationCards((current) => current.some((card) => FAMILY.safety.test(card.label)), 60_000);
    const labels = cards.map((card) => card.label);
    assertRedactedLabels(labels, sessionId, projectRoot);
    await expect.poll(() => terminalSafetyOperationsSince(readIsolatedOperationLedger(releaseHome), previousIds).filter((entry) => entry.kind === "emergency-stop").length, { timeout: 120_000 }).toBe(1);
    const card = exactFamilyCard(cards, "safety", consumedNotificationFamilies);
    const activated = await activateIntoOneWindow(nativeApp, window, card);
    consumedNotificationFamilies.add("safety");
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
