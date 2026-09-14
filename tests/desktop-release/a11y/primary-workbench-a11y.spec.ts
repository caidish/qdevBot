import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Frame, Locator, Page } from "@playwright/test";
import { discoverPrimaryWorkbenchFrame, PRIMARY_FRAME_SELECTOR, PRIMARY_MOUNT_SELECTOR, PRIMARY_ROOT_SELECTOR } from "../support/frame-discovery.js";
import { qdevbotMacOsAxSnapshot, qdevbotNativeSafetyAxSnapshot } from "../support/macos-native-dialog.js";
import {
  clickNativeWorkbenchRetry,
  crashPackagedWebviewRenderer,
  hangPackagedWebview,
  killPackagedExtensionHost,
  readNativeWorkbenchRecoveryState,
} from "../support/native-faults.js";
import { NATIVE_SAFETY_SELECTORS, assertNormalMonacoIsInert } from "../support/primary-workbench.js";
import { packagedMainProcessId, test, expect } from "../support/native-app.js";
import { ensureActiveTutorialControl, ensureTutorialResult } from "../support/tutorial-journey.js";

type BrowserContext = Page | Frame;

const INTERACTIVE = [
  "a[href]", "button:not([disabled])", "input:not([disabled])", "select:not([disabled])", "textarea:not([disabled])",
  "summary", "[contenteditable=true]", "[tabindex=\"0\"]", "[onclick]",
  "[role=button]:not([aria-disabled=true])", "[role=link]:not([aria-disabled=true])",
  "[role=checkbox]:not([aria-disabled=true])", "[role=radio]:not([aria-disabled=true])",
  "[role=switch]:not([aria-disabled=true])", "[role=menuitem]:not([aria-disabled=true])",
  "[role=tab]:not([aria-disabled=true])", "[role=option]:not([aria-disabled=true])",
].join(",");
const AXE_STATE_MATRIX = [
  "Welcome", "Station library", "Station Assistant draft empty",
  "Station Assistant drivers empty", "Station Assistant driver form", "Station Assistant model empty",
  "Station Assistant capability empty", "Station Assistant preview empty", "Project", "Experiment dialog",
  "Agent", "Notebook", "Instruments", "Dashboard", "Audit", "Settings", "Outer safety dialog", "Terminal", "Extension error",
] as const;
const INTERACTION_STATE_MATRIX = [
  "Welcome", "Station library", "Settings", "Project", "Agent", "Notebook", "Audit", "Instruments", "Dashboard", "Outer safety dialog", "Terminal",
] as const;
const REFLOW_SIZE_MATRIX = [
  [1280, 800], [1240, 800], [1200, 800], [1160, 780], [1120, 760], [1080, 760], [1040, 740],
  [1000, 740], [960, 720], [920, 720], [880, 700], [840, 700], [800, 680], [760, 660], [720, 640],
  [680, 620], [640, 600], [600, 580], [560, 560], [520, 540], [480, 520], [440, 500], [400, 480],
  [360, 460], [320, 440],
] as const;
const REFLOW_ZOOM_MATRIX = [1, 2, 4] as const;

function primaryFrameElement(page: Page): Locator {
  return page.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_FRAME_SELECTOR);
}

async function axeViolations(context: BrowserContext): Promise<Array<{ id: string; impact: string | null }>> {
  const loaded = await import("axe-core") as unknown as { source?: string; default?: { source?: string } };
  const source = loaded.source ?? loaded.default?.source;
  if (!source) throw new Error("axe-core did not expose its browser injection source");
  await context.evaluate(source);
  return context.evaluate(async () => {
    const runtime = (globalThis as typeof globalThis & { axe?: { run(): Promise<{ violations: Array<{ id: string; impact: string | null }> }> } }).axe;
    if (!runtime) throw new Error("axe-core did not initialize in the tested document");
    return (await runtime.run()).violations.filter((violation) => violation.impact === "critical" || violation.impact === "serious");
  });
}

async function assertAccessibleState(appWindow: Page, frame: Frame, state: string): Promise<void> {
  expect(await axeViolations(appWindow), `${state}: outer document`).toEqual([]);
  expect(await axeViolations(frame), `${state}: WebApp document`).toEqual([]);
}

async function prepareAssistantStages(frame: Frame, inspect: (state: string) => Promise<void>): Promise<void> {
  await frame.getByTestId("action-stations").click();
  await inspect("Station library");
  await frame.getByTestId("station-peer-assistant").click();
  if (await frame.getByTestId("assistant-drafts-loading").isVisible().catch(() => false)) {
    await inspect("Station Assistant draft loading");
  }
  await expect(frame.getByTestId("assistant-drafts-empty")).toBeVisible();
  await inspect("Station Assistant draft empty");
  await frame.getByTestId("assistant-name").fill("Accessibility Station");
  await frame.getByTestId("assistant-create-draft").click();
  await expect(frame.getByTestId("assistant-draft-identity")).toBeVisible();
  await inspect("Station Assistant draft ready");

  await expect(frame.getByTestId("stage-open")).toBeVisible();
  await inspect("Station Assistant drivers empty");
  await frame.getByTestId("stage-open").click();
  const stage = frame.getByTestId("driver-stage-form");
  await stage.getByTestId("stage-module").fill("a11y_driver");
  await stage.getByTestId("stage-class").fill("AccessibilityInstrument");
  await stage.getByTestId("stage-manufacturer").fill("QDevBot");
  await stage.getByTestId("stage-model").fill("AX-1");
  await stage.getByTestId("stage-source").fill([
    "from qcodes.instrument import Instrument",
    "",
    "class AccessibilityInstrument(Instrument):",
    "    def __init__(self, name, address=None):",
    "        super().__init__(name)",
    "        self.address = address",
    "        self.add_parameter('voltage')",
    "",
  ].join("\n"));
  await inspect("Station Assistant driver form");
  await stage.getByTestId("stage-submit").click();
  await expect(frame.getByTestId("attachment-list")).toBeVisible();
  const reviewOpen = frame.locator('[data-testid^="attachment-review-open-"]').first();
  if (await reviewOpen.isVisible().catch(() => false)) await reviewOpen.click();
  await frame.getByTestId("review-confirm").click();
  await expect(frame.getByTestId("review-confirmed-note")).toBeVisible();
  await inspect("Station Assistant driver reviewed");

  await frame.getByTestId("assistant-continue").click();
  await expect(frame.getByTestId("model-editor")).toBeVisible();
  await inspect("Station Assistant model empty");
  await frame.getByTestId("model-inst-name").fill("dmm");
  await frame.getByTestId("model-inst-address").fill("GPIB::1::INSTR");
  await frame.getByTestId("model-inst-add").click();
  await expect(frame.getByTestId("model-inst-dmm")).toBeVisible();
  await inspect("Station Assistant model populated");

  await frame.getByTestId("assistant-continue").click();
  await expect(frame.getByTestId("capability-panel")).toBeVisible();
  await inspect("Station Assistant capability empty");
  await frame.getByTestId("capability-inspect-dmm").click();
  await expect(frame.getByTestId("capability-inventory-dmm")).toBeVisible({ timeout: 180_000 });
  await inspect("Station Assistant capability inventory");
  await frame.getByTestId("capability-check-dmm").check();
  await frame.getByTestId("capability-confirm-dmm").click();
  await expect(frame.getByTestId("capability-reviewed-dmm")).toBeVisible();
  await inspect("Station Assistant capability reviewed");

  await frame.getByTestId("assistant-continue").click();
  await expect(frame.getByTestId("preview-panel")).toBeVisible();
  await inspect("Station Assistant preview empty");
  await frame.getByTestId("preview-generate").click();
  await expect(frame.getByTestId("preview-result")).toBeVisible({ timeout: 180_000 });
  await inspect("Station Assistant preview result");
  if (await frame.getByTestId("preview-commit").isEnabled().catch(() => false)) {
    await frame.getByTestId("preview-commit").click();
    await inspect("Station Assistant commit dialog");
    await frame.getByTestId("preview-commit-no").click();
  }
}

async function visibleOrdinals(context: BrowserContext, prefix: string): Promise<string[]> {
  return context.locator(INTERACTIVE).evaluateAll((nodes, value) => nodes.filter((node) => {
    const element = node as HTMLElement;
    const style = getComputedStyle(element);
    const modal = document.querySelector<HTMLDialogElement>("dialog[open]");
    return element.tagName !== "IFRAME" && !element.closest("[inert],[aria-hidden=true]")
      && (!modal || modal.contains(element))
      && style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0;
  }).map((node, index) => {
    const ordinal = `${value}-${index}`;
    (node as HTMLElement).dataset.qdevbotA11yOrdinal = ordinal;
    return ordinal;
  }), prefix);
}

type ActionableInventory = {
  identities: string[];
  offenders: Array<{ identity: string; tag: string; role: string; name: string; semantic: boolean; focusable: boolean }>;
};

async function captureActionableInventory(context: BrowserContext, prefix: string): Promise<ActionableInventory> {
  return context.locator("body *").evaluateAll((nodes, inventoryPrefix) => {
    const actionRoles = new Set(["button", "link", "checkbox", "radio", "switch", "menuitem", "tab", "option"]);
    const output: ActionableInventory = { identities: [], offenders: [] };
    let ordinal = 0;
    for (const node of nodes) {
      if (!(node instanceof HTMLElement) || node instanceof HTMLIFrameElement || node.tagName === "LABEL") continue;
      const tag = node.tagName.toLowerCase();
      const role = (node.getAttribute("role") ?? "").toLowerCase();
      const style = getComputedStyle(node);
      const nativeAction = tag === "button" || tag === "summary" || tag === "select" || tag === "textarea"
        || (tag === "a" && node.hasAttribute("href"))
        || (tag === "input" && (node as HTMLInputElement).type !== "hidden")
        || node.isContentEditable;
      const semantic = nativeAction || actionRoles.has(role);
      const pointerBound = node.hasAttribute("onclick")
        || (node.hasAttribute("data-testid") && style.cursor === "pointer");
      if (!semantic && !pointerBound) continue;
      const visible = style.display !== "none" && style.visibility !== "hidden" && node.getClientRects().length > 0
        && !node.closest("[inert],[aria-hidden=true]");
      const enabled = !node.hasAttribute("disabled") && node.getAttribute("aria-disabled") !== "true";
      if (!visible || !enabled) continue;
      const identity = `${inventoryPrefix}-${ordinal}`;
      ordinal += 1;
      node.dataset.qdevbotA11yInventory = identity;
      output.identities.push(identity);
      const focusable = node.tabIndex >= 0;
      if (!semantic || !focusable) output.offenders.push({
        identity,
        tag,
        role,
        name: (node.getAttribute("aria-label") ?? node.getAttribute("data-testid") ?? node.textContent ?? "").trim().slice(0, 120),
        semantic,
        focusable,
      });
    }
    return output;
  }, prefix);
}

async function assertActionableInventoryPreserved(
  context: BrowserContext,
  inventory: ActionableInventory,
  label: string,
): Promise<void> {
  expect(inventory.identities.length, `${label}: baseline actionable inventory`).toBeGreaterThan(0);
  expect(inventory.offenders, `${label}: pointer/semantic actions must have an actionable role and keyboard focus`).toEqual([]);
  const result = await context.evaluate((identities) => {
    const actionRoles = new Set(["button", "link", "checkbox", "radio", "switch", "menuitem", "tab", "option"]);
    return identities.flatMap((identity) => {
      const matches = [...document.querySelectorAll(`[data-qdevbot-a11y-inventory="${CSS.escape(identity)}"]`)];
      if (matches.length !== 1 || !(matches[0] instanceof HTMLElement)) return [{ identity, problem: `count:${matches.length}` }];
      const node = matches[0];
      const tag = node.tagName.toLowerCase();
      const role = (node.getAttribute("role") ?? "").toLowerCase();
      const style = getComputedStyle(node);
      const semantic = tag === "button" || tag === "summary" || tag === "select" || tag === "textarea"
        || (tag === "a" && node.hasAttribute("href"))
        || (tag === "input" && (node as HTMLInputElement).type !== "hidden")
        || node.isContentEditable || actionRoles.has(role);
      const visible = style.display !== "none" && style.visibility !== "hidden" && node.getClientRects().length > 0
        && !node.closest("[inert],[aria-hidden=true]");
      const enabled = !node.hasAttribute("disabled") && node.getAttribute("aria-disabled") !== "true";
      return semantic && visible && enabled && node.tabIndex >= 0 ? [] : [{ identity, problem: JSON.stringify({ semantic, visible, enabled, tabIndex: node.tabIndex }) }];
    });
  }, inventory.identities);
  expect(result, `${label}: baseline action identities must remain present, visible, enabled, semantic, and keyboard-reachable`).toEqual([]);
}

async function activeOrdinal(page: Page, frame: Frame): Promise<string> {
  await expect.poll(async () => page.evaluate(() => document.activeElement !== document.body), {
    message: "focus must never settle in the outer body",
  }).toBe(true);
  const outer = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    const fallback = active
      ? `untracked:${active.tagName}:${active.dataset.testid ?? ""}:${active.getAttribute("aria-label") ?? ""}`
      : "untracked:none";
    return { ordinal: active?.dataset.qdevbotA11yOrdinal ?? fallback, iframe: active?.tagName === "IFRAME", body: active === document.body };
  });
  expect(outer.body, "focus must never settle in the outer body").toBe(false);
  if (!outer.iframe) return outer.ordinal;
  return frame.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!active || active === document.body) throw new Error("focus fell into the WebApp body");
    return active.dataset.qdevbotA11yOrdinal
      ?? `untracked:${active.tagName}:${active.dataset.testid ?? ""}:${active.getAttribute("aria-label") ?? ""}`;
  });
}

function boxesOverlap(left: DOMRect, right: DOMRect): boolean {
  return Math.min(left.right, right.right) - Math.max(left.left, right.left) > 1
    && Math.min(left.bottom, right.bottom) - Math.max(left.top, right.top) > 1;
}

async function visitInteractionStateMatrix(
  appWindow: Page,
  frame: Frame,
  inspect: (state: (typeof INTERACTION_STATE_MATRIX)[number]) => Promise<void>,
): Promise<void> {
  const home = frame.getByTestId("nav-home");
  if (await home.isVisible()) await home.click();
  const settingsBack = frame.getByTestId("settings-back");
  if (await settingsBack.isVisible()) await settingsBack.click();
  await inspect("Welcome");
  await frame.getByTestId("action-stations").click();
  await inspect("Station library");
  await frame.getByTestId("action-stations").click();
  await frame.getByTestId("open-settings").click();
  await inspect("Settings");
  await frame.getByTestId("settings-back").click();
  await ensureActiveTutorialControl(frame);
  await inspect("Project");
  await inspect("Agent");
  for (const [state, selector] of [["Notebook", "tab-notebook"], ["Audit", "tab-audit"]] as const) {
    await frame.getByTestId(selector).click();
    await inspect(state);
  }
  for (const [state, selector] of [["Instruments", "toggle-instrument-window"], ["Dashboard", "toggle-dashboard-window"]] as const) {
    await frame.getByTestId(selector).click();
    if (state === "Instruments") {
      await expect(frame.getByTestId("instrument-refresh")).toBeVisible();
      await expect(frame.getByTestId("instrument-logs-demo_gate")).toBeVisible();
    }
    await inspect(state);
  }
  await appWindow.locator(NATIVE_SAFETY_SELECTORS.stop).click();
  await inspect("Outer safety dialog");
  await appWindow.keyboard.press("Escape");
  await appWindow.locator("[data-qdevbot-advanced-terminal]").click();
  await inspect("Terminal");
  await appWindow.locator("[data-qdevbot-terminal-back]").click();
}

async function traverseVisibleControls(appWindow: Page, frame: Frame, state: string): Promise<void> {
  await expect(appWindow.locator('[tabindex]:not([tabindex="0"]):not([tabindex="-1"])'), `${state}: outer tabindex`).toHaveCount(0);
  await expect(frame.locator('[tabindex]:not([tabindex="0"]):not([tabindex="-1"])'), `${state}: WebApp tabindex`).toHaveCount(0);
  const frameElement = primaryFrameElement(appWindow);
  const frameAvailable = await frameElement.isVisible()
    && await frameElement.evaluate((node) => !node.closest("[inert],[aria-hidden=true]"));
  const outerInventory = await captureActionableInventory(appWindow, `${state}-kbd-outer`);
  await assertActionableInventoryPreserved(appWindow, outerInventory, `${state}: outer actionable inventory`);
  if (frameAvailable) {
    const innerInventory = await captureActionableInventory(frame, `${state}-kbd-inner`);
    await assertActionableInventoryPreserved(frame, innerInventory, `${state}: WebApp actionable inventory`);
  }
  const outer = await visibleOrdinals(appWindow, `${state}-outer`);
  const inner = frameAvailable ? await visibleOrdinals(frame, `${state}-inner`) : [];
  const iframePosition = await frameElement.evaluate((iframe, selector) => {
    const controls = [...document.querySelectorAll(selector)];
    return controls.filter((node) => {
      const element = node as HTMLElement;
      const style = getComputedStyle(element);
      return element.tagName !== "IFRAME" && !element.closest("[inert],[aria-hidden=true]")
        && style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0
        && Boolean(node.compareDocumentPosition(iframe) & Node.DOCUMENT_POSITION_FOLLOWING);
    }).length;
  }, INTERACTIVE);
  const expected = frameAvailable ? [...outer.slice(0, iframePosition), ...inner, ...outer.slice(iframePosition)] : outer;
  expect(expected.length, `${state}: visible keyboard controls`).toBeGreaterThan(0);
  const first = expected[0]!;
  if (first.includes("-outer-")) await appWindow.locator(`[data-qdevbot-a11y-ordinal="${first}"]`).focus();
  else await frame.locator(`[data-qdevbot-a11y-ordinal="${first}"]`).focus();
  const observed: string[] = [];
  for (let index = 0; index < expected.length; index += 1) {
    observed.push(await activeOrdinal(appWindow, frame));
    await appWindow.keyboard.press("Tab");
  }
  expect(observed, `${state}: exact DOM-order traversal`).toEqual(expected);
  expect(new Set(observed).size, `${state}: no duplicate focus stops`).toBe(observed.length);
}

async function assertVisibleControlsUnclipped(context: BrowserContext, label: string): Promise<void> {
  const result = await context.locator(INTERACTIVE).evaluateAll((nodes) => {
    const visible = nodes.filter((node) => {
      const style = getComputedStyle(node);
      return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0"
        && node.getClientRects().length > 0 && !node.closest("[inert],[aria-hidden=true]");
    });
    const viewport = { left: 0, right: innerWidth };
    const rectangles = visible.map((node) => ({ node, rect: node.getBoundingClientRect() }));
    const clipped = rectangles.filter(({ rect }) => rect.left < viewport.left - 1 || rect.right > viewport.right + 1)
      .map(({ node }) => (node as HTMLElement).dataset.testid ?? (node as HTMLElement).getAttribute("aria-label") ?? node.tagName);
    const overlaps: string[] = [];
    for (let left = 0; left < rectangles.length; left += 1) {
      for (let right = left + 1; right < rectangles.length; right += 1) {
        const a = rectangles[left]!;
        const b = rectangles[right]!;
        if (a.node.contains(b.node) || b.node.contains(a.node)) continue;
        const aSurface = a.node.closest(".qdb-float, dialog[open], .qdb-toasts");
        const bSurface = b.node.closest(".qdb-float, dialog[open], .qdb-toasts");
        if (aSurface !== bSurface && (aSurface || bSurface)) continue;
        const intersects = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left) > 1
          && Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top) > 1;
        if (intersects) overlaps.push(`${(a.node as HTMLElement).dataset.testid ?? a.node.tagName}/${(b.node as HTMLElement).dataset.testid ?? b.node.tagName}`);
      }
    }
    const documentRight = document.documentElement.clientWidth;
    const overflowSources = [...document.querySelectorAll("body *")]
      .map((node) => ({ node, rect: node.getBoundingClientRect() }))
      .filter(({ rect }) => rect.right > documentRight + 1 || rect.left < -1)
      .slice(0, 12)
      .map(({ node, rect }) => {
        const element = node as HTMLElement;
        const identity = element.dataset.testid ?? element.getAttribute("aria-label")
          ?? `${element.tagName.toLowerCase()}${element.className ? `.${String(element.className).trim().replace(/\s+/g, ".")}` : ""}`;
        return `${identity}[${Math.round(rect.left)},${Math.round(rect.right)}]`;
      });
    const safetyChrome = document.querySelector<HTMLElement>("[data-qdevbot-safety-chrome]");
    const emergencyStop = document.querySelector<HTMLElement>("[data-qdevbot-native-estop]");
    const safetyDiagnostic = safetyChrome && emergencyStop ? {
      innerWidth,
      chromeWidth: Math.round(safetyChrome.getBoundingClientRect().width),
      compact: safetyChrome.hasAttribute("data-qdevbot-compact"),
      fontSize: getComputedStyle(emergencyStop).fontSize,
      after: getComputedStyle(emergencyStop, "::after").content,
    } : null;
    return { clipped, overlaps, overflowSources, safetyDiagnostic, pageScroll: document.documentElement.scrollWidth - document.documentElement.clientWidth };
  });
  expect(result.clipped, `${label}: clipped controls; safety=${JSON.stringify(result.safetyDiagnostic)}`).toEqual([]);
  expect(result.overlaps, `${label}: overlapping controls`).toEqual([]);
  expect(result.pageScroll, `${label}: page horizontal scroll; sources=${result.overflowSources.join(", ")}`).toBeLessThanOrEqual(1);
}

test("WB-A11Y-AXE-01 has zero serious/critical axe findings across every required product state", async ({ nativeApp, appWindow, qdevbotWebview }) => {
  const states = new Set<string>();
  const inspect = async (state: string) => {
    await assertAccessibleState(appWindow, qdevbotWebview, state);
    states.add(state);
  };
  await inspect("Welcome");
  await prepareAssistantStages(qdevbotWebview, inspect);
  await qdevbotWebview.getByTestId("assistant-exit").click();
  await qdevbotWebview.getByTestId("open-settings").click();
  await inspect("Settings");
  await qdevbotWebview.getByTestId("settings-back").click();
  await ensureTutorialResult(qdevbotWebview);
  await inspect("Project");
  await inspect("Agent");
  await qdevbotWebview.getByTestId("exp-new").click();
  await inspect("Experiment dialog");
  await qdevbotWebview.getByRole("button", { name: /Cancel/i }).click();
  for (const [state, selector] of [["Notebook", "tab-notebook"], ["Audit", "tab-audit"]] as const) {
    await qdevbotWebview.getByTestId(selector).click();
    await inspect(state);
  }
  for (const [state, selector] of [["Instruments", "toggle-instrument-window"], ["Dashboard", "toggle-dashboard-window"]] as const) {
    await qdevbotWebview.getByTestId(selector).click();
    await inspect(state);
  }
  await appWindow.locator(NATIVE_SAFETY_SELECTORS.stop).click();
  await inspect("Outer safety dialog");
  await appWindow.keyboard.press("Escape");
  await appWindow.locator("[data-qdevbot-advanced-terminal]").click();
  await inspect("Terminal");
  await appWindow.locator("[data-qdevbot-terminal-back]").click();
  killPackagedExtensionHost(nativeApp);
  const recoveryNotice = qdevbotWebview.getByTestId("toast-error").filter({
    hasText: "The QDevBot extension host stopped. Recovering without replay.",
  });
  await expect(recoveryNotice).toHaveCount(1, { timeout: 90_000 });
  await inspect("Extension error");
  await expect(appWindow.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-bridge-state", "attached", { timeout: 90_000 });
  await recoveryNotice.getByRole("button", { name: "Dismiss notification" }).click();
  for (const required of AXE_STATE_MATRIX) {
    expect(states.has(required), `missing axe state: ${required}`).toBe(true);
  }
});

test("WB-A11Y-KBD-01 traverses every visible enabled control exactly once in DOM order", async ({ appWindow, qdevbotWebview }) => {
  const observed: string[] = [];
  await visitInteractionStateMatrix(appWindow, qdevbotWebview, async (state) => {
    await traverseVisibleControls(appWindow, qdevbotWebview, state);
    observed.push(state);
  });
  expect(observed).toEqual(INTERACTION_STATE_MATRIX);
});

test("WB-A11Y-FOCUS-01 implements frame handoff, terminal F6, heading focus, and close-to-invoker restore", async ({ appWindow, qdevbotWebview }) => {
  const firstInner = qdevbotWebview.locator(INTERACTIVE).filter({ visible: true }).first();
  await firstInner.focus();
  await appWindow.keyboard.press("Shift+Tab");
  expect(await appWindow.evaluate(() => document.activeElement?.tagName)).not.toBe("BODY");
  await appWindow.keyboard.press("Tab");
  await expect(firstInner).toBeFocused();
  await qdevbotWebview.getByTestId("action-stations").click();
  await expect(qdevbotWebview.getByRole("heading", { name: /Stations/i }).first()).toBeFocused();
  await ensureActiveTutorialControl(qdevbotWebview);
  const dashboardLauncher = qdevbotWebview.getByTestId("toggle-dashboard-window");
  await dashboardLauncher.click();
  await qdevbotWebview.getByTestId("dashboard-window-close").click();
  await expect(dashboardLauncher).toBeFocused();
  await appWindow.locator("[data-qdevbot-advanced-terminal]").click();
  await expect(appWindow.locator(".terminal-outer-container .xterm textarea")).toBeFocused();
  await appWindow.keyboard.press("F6");
  await expect(appWindow.locator("[data-qdevbot-terminal-back]")).toBeFocused();
  await appWindow.locator("[data-qdevbot-terminal-back]").click();
});

test("WB-A11Y-MODAL-01 traps outer and iframe dialogs, chooses initial focus, cancels, and restores both triggers", async ({ appWindow, qdevbotWebview }) => {
  const assertModal = async (dialog: Locator, trigger: Locator) => {
    await expect(dialog).toHaveAttribute("aria-modal", "true");
    await expect.poll(() => dialog.evaluate((node) => node.contains(document.activeElement))).toBe(true);
    const controls = dialog.locator("button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled])");
    await controls.last().focus();
    await appWindow.keyboard.press("Tab");
    await expect(controls.first()).toBeFocused();
    await appWindow.keyboard.press("Shift+Tab");
    await expect(controls.last()).toBeFocused();
    await appWindow.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  };
  await ensureActiveTutorialControl(qdevbotWebview);
  const stop = appWindow.locator(NATIVE_SAFETY_SELECTORS.stop);
  await stop.focus(); await stop.press("Enter");
  await expect(appWindow.locator(PRIMARY_ROOT_SELECTOR).locator(PRIMARY_MOUNT_SELECTOR)).toHaveAttribute("inert", "");
  await assertModal(appWindow.locator(NATIVE_SAFETY_SELECTORS.stopDialog), stop);
  await ensureActiveTutorialControl(qdevbotWebview);
  const experiment = qdevbotWebview.getByTestId("exp-new");
  await experiment.focus(); await expect(experiment).toBeFocused(); await experiment.press("Enter");
  await assertModal(qdevbotWebview.getByTestId("experiment-create"), experiment);
});

test("WB-A11Y-AX-01 validates complete OS accessibility naming and safety → navigation → main → status order", async ({ nativeApp, appWindow, qdevbotWebview }) => {
  await appWindow.bringToFront();
  await expect(qdevbotWebview.getByTestId("action-open")).toBeVisible();
  const nodes = qdevbotMacOsAxSnapshot(await packagedMainProcessId(nativeApp));
  const systemWindowControls = new Set(["AXCloseButton", "AXFullScreenButton", "AXMinimizeButton"]);
  const actionableRoles = process.platform === "win32"
    ? ["ControlType.Button", "ControlType.Hyperlink", "ControlType.Edit", "ControlType.ComboBox", "ARIA.button", "ARIA.link", "ARIA.textbox", "ARIA.combobox"]
    : ["AXButton", "AXLink", "AXTextField", "AXPopUpButton"];
  const productActionable = nodes.filter((node) =>
    actionableRoles.some((role) => node.role.includes(role))
    && node.enabled
    && !systemWindowControls.has(node.subrole),
  );
  expect(productActionable.length).toBeGreaterThan(0);
  const unnamed = productActionable.filter((node) => !node.name.trim() && !node.description.trim());
  expect(unnamed, `unnamed enabled AX actions: ${JSON.stringify(unnamed)}`).toEqual([]);
  const names = nodes.map((node) => `${node.name} ${node.description}`.trim());
  const indices = {
    safety: names.findIndex((name) => name.includes("Stop Experiment")),
    navigation: names.findIndex((name) => name.includes("Get started")),
    main: names.findIndex((name) => name.includes("Open Project")),
    status: names.findIndex((name) => name.includes("Status notifications")),
  };
  expect(
    Object.values(indices).every((index) => index >= 0),
    `missing AX reading-order anchor: ${JSON.stringify({ indices, names })}`,
  ).toBe(true);
  expect([indices.safety, indices.navigation, indices.main, indices.status]).toEqual([...Object.values(indices)].sort((left, right) => left - right));
  expect(names.join("\n")).not.toMatch(/Explorer|Extensions|Command Palette|Monaco/);
  expect(nodes.filter((node) => /AXHeading|AXLandmark|ARIA\.(?:heading|navigation|main|status)/.test(node.role)).length).toBeGreaterThan(0);
});

test("WB-A11Y-ZOOM-01 preserves every control, boundary, and local-only overflow at 100/200/400 percent", async ({ nativeApp, appWindow, qdevbotWebview }) => {
  await appWindow.setViewportSize({ width: 1280, height: 800 });
  for (const factor of [1, 2, 4]) {
    await nativeApp.evaluate(({ BrowserWindow }, zoom) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(zoom), factor);
    await assertVisibleControlsUnclipped(appWindow, `${factor * 100}% outer`);
    await assertVisibleControlsUnclipped(qdevbotWebview, `${factor * 100}% WebApp`);
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeVisible();
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeVisible();
  }
  await nativeApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(1));
});

test("WB-A11Y-MOTION-01 eliminates cosmetic motion and smooth scrolling in both documents", async ({ appWindow, qdevbotWebview }) => {
  await appWindow.emulateMedia({ reducedMotion: "reduce" });
  for (const context of [appWindow.mainFrame(), qdevbotWebview]) {
    expect(await context.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(true);
    const offenders = await context.locator("*").evaluateAll((nodes) => nodes.flatMap((node) => {
      const style = getComputedStyle(node);
      const durations = `${style.animationDuration},${style.transitionDuration}`.split(",").map((value) => {
        const number = Number.parseFloat(value);
        return value.trim().endsWith("ms") ? number : number * 1000;
      });
      return durations.some((duration) => Number.isFinite(duration) && duration > 0.01) || style.scrollBehavior === "smooth"
        ? [`${node.tagName.toLowerCase()}.${(node as HTMLElement).className}`] : [];
    }).slice(0, 50));
    expect(offenders).toEqual([]);
  }
});

test("WB-A11Y-CONTRAST-01 preserves measured contrast, focus boundaries, and non-color safety meaning", async ({ appWindow, qdevbotWebview }) => {
  for (const context of [appWindow.mainFrame(), qdevbotWebview]) {
    expect((await axeViolations(context)).filter((violation) => violation.id === "color-contrast")).toEqual([]);
  }
  await appWindow.emulateMedia({ forcedColors: "active" });
  await ensureActiveTutorialControl(qdevbotWebview);
  const estop = appWindow.locator(NATIVE_SAFETY_SELECTORS.estop);
  const stop = appWindow.locator(NATIVE_SAFETY_SELECTORS.stop);
  await expect(estop).toHaveAccessibleName(/Emergency Stop/i);
  await expect(stop).toHaveAccessibleName(/Stop Experiment/i);
  await expect(estop).toBeEnabled();
  await expect(stop).toBeEnabled();
  await stop.focus();
  await appWindow.keyboard.press("Tab");
  await expect(estop).toBeFocused();
  expect(await estop.evaluate((node) => {
    const style = getComputedStyle(node);
    return style.outlineStyle !== "none" && Number.parseFloat(style.outlineWidth) > 0;
  })).toBe(true);
});

test("WB-A11Y-MONACO-01 keeps normal Monaco hidden, inert, aria-hidden, absent from AX/tab order, and unfocusable", async ({ nativeApp, appWindow }) => {
  await assertNormalMonacoIsInert(appWindow);
  const monaco = appWindow.locator(".monaco-workbench");
  const focused = await monaco.evaluate((node) => {
    const candidate = node.querySelector("button,input,textarea,[tabindex]") as HTMLElement | null;
    candidate?.focus();
    return node.contains(document.activeElement);
  });
  expect(focused).toBe(false);
  const names = qdevbotMacOsAxSnapshot(await packagedMainProcessId(nativeApp)).map((node) => `${node.name} ${node.description}`).join("\n");
  expect(names).not.toMatch(/Explorer|Extensions|Command Palette|Monaco|Editor Group/);
  const root = appWindow.locator(PRIMARY_ROOT_SELECTOR);
  expect(await root.evaluate((node, selectors) => {
    const safety = node.querySelector(selectors.safety)!;
    const mount = node.querySelector(selectors.mount)!;
    return Boolean(safety.compareDocumentPosition(mount) & Node.DOCUMENT_POSITION_FOLLOWING);
  }, { safety: NATIVE_SAFETY_SELECTORS.chrome, mount: PRIMARY_MOUNT_SELECTOR.replace(/^:scope\s*>\s*/, "") })).toBe(true);
});

test("WB-A11Y-DEADFRAME-01 keeps keyboard/AX safety and recovery actions out of all four focus black holes", async ({ nativeApp, appWindow, qdevbotWebview }) => {
  const mainPid = await packagedMainProcessId(nativeApp);
  let frame = qdevbotWebview;
  for (const fault of ["missing", "hung", "extension", "crashed"] as const) {
    await ensureActiveTutorialControl(frame);
    if (fault === "missing") await primaryFrameElement(appWindow).evaluate((iframe) => iframe.remove());
    if (fault === "hung") await hangPackagedWebview(appWindow);
    if (fault === "crashed") await crashPackagedWebviewRenderer(nativeApp, appWindow);
    if (fault === "extension") killPackagedExtensionHost(nativeApp);
    if (fault === "crashed") {
      await expect.poll(() => readNativeWorkbenchRecoveryState(nativeApp), { timeout: 30_000 }).toEqual({
        state: "fatal",
        frameCount: 1,
        stopEnabled: true,
        emergencyStopEnabled: true,
        retryVisible: true,
        focusedLabel: "Retry",
      });
      const recovery = await nativeApp.evaluate(async ({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows().find((candidate) => !candidate.isDestroyed());
        if (!window) throw new Error("QDevBot window is unavailable after WebApp renderer crash");
        return window.webContents.mainFrame.executeJavaScript(`(() => {
          const selectors = ['[data-qdevbot-native-stop]', '[data-qdevbot-native-estop]'];
          const safetyFocused = selectors.map((selector) => {
            const control = document.querySelector(selector);
            if (!(control instanceof HTMLButtonElement) || control.disabled) return false;
            control.focus();
            return document.activeElement === control;
          });
          const recoveryActions = [...document.querySelectorAll('[data-qdevbot-fatal-action]')]
            .map((control) => control.textContent?.trim());
          return { safetyFocused, recoveryActions };
        })()`);
      });
      expect(recovery).toEqual({ safetyFocused: [true, true], recoveryActions: ["Retry", "Diagnostics", "Quit"] });
      const ax = qdevbotNativeSafetyAxSnapshot(mainPid).filter((node) => node.enabled).map((node) => `${node.name} ${node.description}`).join("\n");
      expect(ax).toMatch(/Stop Experiment/); expect(ax).toMatch(/Emergency Stop/);
      await clickNativeWorkbenchRetry(nativeApp);
      continue;
    }
    for (const selector of [NATIVE_SAFETY_SELECTORS.stop, NATIVE_SAFETY_SELECTORS.estop]) {
      await expect(appWindow.locator(selector)).toBeEnabled();
      await appWindow.locator(selector).focus();
      expect(await appWindow.evaluate(() => document.activeElement !== document.body)).toBe(true);
    }
    const ax = qdevbotNativeSafetyAxSnapshot(mainPid).filter((node) => node.enabled).map((node) => `${node.name} ${node.description}`).join("\n");
    expect(ax).toMatch(/Stop Experiment/); expect(ax).toMatch(/Emergency Stop/);
    if (fault === "hung") await appWindow.waitForTimeout(30_500);
    if (fault === "extension") {
      await expect(appWindow.locator(PRIMARY_ROOT_SELECTOR)).toHaveAttribute("data-qdevbot-bridge-state", "attached");
      frame = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
      await expect(frame.getByTestId("composer-degraded")).toHaveCount(0, { timeout: 90_000 });
      const recoveryNotice = frame.getByTestId("toast-error").filter({
        hasText: "The QDevBot extension host stopped. Recovering without replay.",
      });
      await expect(recoveryNotice).toHaveCount(1);
      await recoveryNotice.getByRole("button", { name: "Dismiss notification" }).click();
      await expect(frame.getByTestId("toast-error")).toHaveCount(0);
      continue;
    }
    if (fault === "missing") {
      await appWindow.waitForTimeout(500);
      const retryVisible = await appWindow.getByRole("button", { name: "Retry", exact: false }).isVisible().catch(() => false);
      if (!retryVisible) {
        frame = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
        await expect(frame.locator(INTERACTIVE).filter({ visible: true }).first()).toBeVisible();
        continue;
      }
    }
    for (const name of ["Retry", "Diagnostics", "Quit"]) await expect(appWindow.getByRole("button", { name, exact: false })).toBeVisible();
    const retry = appWindow.getByRole("button", { name: "Retry", exact: false });
    if (await retry.isVisible().catch(() => false)) await retry.click();
    frame = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
  }
});

test("WB-A11Y-TERM-01 focuses a Project-named PTY, reaches Back/safety, preserves it, and restores launcher", async ({ appWindow, qdevbotWebview }) => {
  await ensureActiveTutorialControl(qdevbotWebview);
  const launcher = appWindow.locator("[data-qdevbot-advanced-terminal]");
  await launcher.click();
  const terminal = appWindow.locator(".terminal-outer-container .xterm textarea");
  await expect(terminal).toBeFocused();
  await expect(terminal).toHaveAccessibleName(/Project.*Terminal|Terminal.*Project/i);
  await terminal.pressSequentially("QDB_A11Y_PTY=preserved; echo QDB_A11Y_SET"); await terminal.press("Enter");
  await appWindow.keyboard.press("F6");
  await expect(appWindow.locator("[data-qdevbot-terminal-back]")).toBeFocused();
  await appWindow.keyboard.press("Tab");
  await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeFocused();
  await appWindow.keyboard.press("Tab");
  await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeFocused();
  await appWindow.locator("[data-qdevbot-terminal-back]").click();
  await expect(launcher).toBeFocused();
  await assertNormalMonacoIsInert(appWindow);
  await launcher.click();
  await expect(terminal).toBeFocused();
  const projectPath = (await appWindow.locator("[data-qdevbot-terminal-project-path]").innerText()).trim();
  const markerName = ".qdevbot-a11y-terminal-preserved";
  const markerPath = join(projectPath, markerName);
  await terminal.pressSequentially(`test "$QDB_A11Y_PTY" = preserved && touch ${markerName}`); await terminal.press("Enter");
  await expect.poll(() => existsSync(markerPath), { message: "reopened terminal must preserve the same PTY environment" }).toBe(true);
  unlinkSync(markerPath);
  await appWindow.locator("[data-qdevbot-terminal-back]").click();
});

test("WB-A11Y-REFLOW-01 continuously resizes without clipped safety, obscured focus, lost controls, or slot divergence", async ({ nativeApp, appWindow, qdevbotWebview }) => {
  const observed: string[] = [];
  await visitInteractionStateMatrix(appWindow, qdevbotWebview, async (state) => {
    await nativeApp.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window?.webContents.setZoomFactor(1);
      window?.setContentSize(1280, 800, false);
    });
    const frameElement = primaryFrameElement(appWindow);
    const outerInventory = await captureActionableInventory(appWindow, `${state}-reflow-outer`);
    const assertSample = async (label: string, expectedCssWidth?: number) => {
      const root = appWindow.locator(PRIMARY_ROOT_SELECTOR);
      await expect(root.locator(PRIMARY_MOUNT_SELECTOR)).toHaveCount(1);
      await expect(root.locator(PRIMARY_FRAME_SELECTOR)).toHaveCount(1);
      const frameAvailable = await frameElement.evaluate((node) => {
        if (node.closest("[inert],[aria-hidden=true]")) return false;
        for (let current: Element | null = node; current; current = current.parentElement) {
          const style = getComputedStyle(current);
          if (style.display === "none" || style.visibility === "hidden") return false;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      const geometry = await root.evaluate((node) => {
        const slot = node.querySelector("[data-qdevbot-webview-mount]")!.getBoundingClientRect();
        const frame = node.querySelector("iframe.webview")!.getBoundingClientRect();
        const safety = node.querySelector("[data-qdevbot-safety-chrome]")!.getBoundingClientRect();
        return { slot: [slot.x, slot.y, slot.width, slot.height], frame: [frame.x, frame.y, frame.width, frame.height], safetyBottom: safety.bottom, viewport: [innerWidth, innerHeight] };
      });
      expect(geometry.frame, `${label}: slot convergence`).toEqual(geometry.slot);
      expect(geometry.safetyBottom, `${label}: visible safety`).toBeLessThanOrEqual(geometry.viewport[1]);
      if (expectedCssWidth !== undefined) expect(Math.abs(geometry.viewport[0] - expectedCssWidth), `${label}: requested CSS viewport width`).toBeLessThanOrEqual(1);
      await assertActionableInventoryPreserved(appWindow, outerInventory, `${label}: outer inventory`);
      await assertVisibleControlsUnclipped(appWindow, `${label} outer`);
      if (frameAvailable) {
        const currentInventory = await captureActionableInventory(qdevbotWebview, `${label}-current-inner`);
        expect(currentInventory.identities.length, `${label}: current WebApp actionable inventory`).toBeGreaterThan(0);
        expect(currentInventory.offenders, `${label}: every current WebApp action remains semantic and keyboard-reachable`).toEqual([]);
        await assertVisibleControlsUnclipped(qdevbotWebview, `${label} WebApp`);
        if (["Project", "Agent", "Notebook", "Audit", "Instruments", "Dashboard"].includes(state)) {
          for (const testId of ["nav-home", "toggle-instrument-window", "toggle-dashboard-window", "topbar-settings", "nav-close-project", "exp-new"]) {
            await expect(qdevbotWebview.getByTestId(testId), `${label}: core command ${testId}`).toBeVisible();
          }
          const narrowSwitcher = qdevbotWebview.getByTestId("narrow-switcher");
          if (await narrowSwitcher.isVisible().catch(() => false)) {
            for (const testId of ["narrow-tab-agent", "narrow-tab-notebook", "narrow-tab-pm"]) {
              await expect(qdevbotWebview.getByTestId(testId), `${label}: compact workspace command ${testId}`).toBeVisible();
            }
          }
        }
      }
      const openDialog = appWindow.locator("dialog[open]").filter({ visible: true }).first();
      const focusTarget = await openDialog.count()
        ? openDialog.locator(INTERACTIVE).filter({ visible: true }).first()
        : appWindow.locator(INTERACTIVE).filter({ visible: true }).first();
      await focusTarget.focus();
      await expect(focusTarget).toBeFocused();
    };
    for (const [width, height] of REFLOW_SIZE_MATRIX) {
      const actual = await nativeApp.evaluate(({ BrowserWindow }, size) => {
        const window = BrowserWindow.getAllWindows()[0];
        window?.setContentSize(size[0], size[1], false);
        return window?.getContentSize() ?? size;
      }, [width, height]);
      if (width <= 400) {
        expect(actual[0], `${state}/${width}x${height}: narrow-window coverage`).toBeLessThanOrEqual(400);
      }
      await assertSample(`${state}/${width}x${height}`, actual[0]);
    }
    await nativeApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800, false));
    for (const zoom of REFLOW_ZOOM_MATRIX) {
      await nativeApp.evaluate(({ BrowserWindow }, factor) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(factor), zoom);
      await assertSample(`${state}/${zoom * 100}% zoom`, Math.round(1280 / zoom));
    }
    await nativeApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.setZoomFactor(1));
    observed.push(state);
  });
  expect(observed).toEqual(INTERACTION_STATE_MATRIX);
  await nativeApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.setContentSize(1280, 800, false));
});
