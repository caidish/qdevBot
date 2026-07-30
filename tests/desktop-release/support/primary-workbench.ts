import type { Frame, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import {
  PRIMARY_FRAME_SELECTOR,
  PRIMARY_MOUNT_SELECTOR,
  PRIMARY_ROOT_SELECTOR,
} from "./frame-discovery.js";

export const NATIVE_SAFETY_SELECTORS = {
  chrome: "[data-qdevbot-safety-chrome]",
  state: "[data-qdevbot-safety-state]",
  owner: "[data-qdevbot-control-owner]",
  stop: "[data-qdevbot-native-stop]",
  estop: "[data-qdevbot-native-estop]",
  stopDialog: "[data-qdevbot-native-stop-dialog]",
  estopDialog: "[data-qdevbot-native-estop-dialog]",
} as const;

export async function assertPrimaryWorkbenchTopology(page: Page, qdevbotFrame: Frame): Promise<void> {
  const root = page.locator(PRIMARY_ROOT_SELECTOR);
  await expect(root).toHaveCount(1);
  await expect(root).toHaveAttribute("data-qdevbot-state", /^(?:skeleton|live|fatal|terminal)$/);
  await expect(root.locator(PRIMARY_MOUNT_SELECTOR)).toHaveCount(1);
  const iframe = root.locator(PRIMARY_FRAME_SELECTOR);
  await expect(iframe).toHaveCount(1);
  const internalFrame = await (await iframe.elementHandle())?.contentFrame();
  expect(internalFrame).not.toBeNull();
  expect(qdevbotFrame.parentFrame()).toBe(internalFrame);
  await expect(page.locator(`.monaco-workbench ${PRIMARY_ROOT_SELECTOR}, .monaco-workbench [data-qdevbot-webview-mount]`)).toHaveCount(0);
  await expect(page.locator(".monaco-workbench .editor-instance [data-qdevbot-primary-workbench], .monaco-workbench .panel [data-qdevbot-primary-workbench]")).toHaveCount(0);
}

export async function assertNormalMonacoIsInert(page: Page): Promise<void> {
  const monaco = page.locator(".monaco-workbench");
  await expect(monaco).toHaveCount(1);
  await expect(monaco).toHaveAttribute("aria-hidden", "true");
  expect(await monaco.evaluate((node) => ({
    inert: (node as HTMLElement & { inert?: boolean }).inert === true,
    hidden: getComputedStyle(node).display === "none" || getComputedStyle(node).visibility === "hidden",
  }))).toEqual({ inert: true, hidden: true });
  await expect(page.locator(".monaco-workbench :focus")).toHaveCount(0);
}

export async function assertNoStockQdevbotSurface(page: Page): Promise<void> {
  await expect(page.locator([
    '.monaco-workbench .tabs-container [aria-label*="QDevBot"]',
    '.monaco-workbench .activitybar [aria-label*="QDevBot"]',
    '.monaco-workbench .panel [aria-label*="QDevBot"]',
    '.monaco-workbench .sidebar [aria-label*="QDevBot"]',
    '.monaco-workbench [id*="qdevbot.workspace"]',
  ].join(","))).toHaveCount(0);
}

export async function assertNativeSafetyChrome(page: Page): Promise<void> {
  const root = page.locator(PRIMARY_ROOT_SELECTOR);
  await expect(root.locator(NATIVE_SAFETY_SELECTORS.chrome)).toHaveCount(1);
  await expect(root.locator(NATIVE_SAFETY_SELECTORS.state)).toHaveAttribute(
    "data-qdevbot-safety-state",
    /^(?:checking|idle|control|stopping|estopping|degraded)$/,
  );
  await expect(root.locator(NATIVE_SAFETY_SELECTORS.stop)).toHaveCount(1);
  await expect(root.locator(NATIVE_SAFETY_SELECTORS.estop)).toHaveCount(1);
}
