import { basename } from "node:path";
import { findIsolatedProjectRoot } from "../support/native-faults.js";
import { test, expect } from "../support/native-app.js";
import { NATIVE_SAFETY_SELECTORS, assertNormalMonacoIsInert } from "../support/primary-workbench.js";
import { ensureActiveTutorialControl } from "../support/tutorial-journey.js";

const TERMINAL = ".monaco-workbench .terminal-outer-container .xterm";
const TERMINAL_INPUT = `${TERMINAL} textarea.xterm-helper-textarea`;

async function runTerminalCommand(appWindow: Parameters<typeof assertNormalMonacoIsInert>[0], command: string, marker: string) {
  const input = appWindow.locator(TERMINAL_INPUT);
  await expect(input).toBeFocused();
  await input.pressSequentially(`${command}; printf '\\n${marker}\\n'`, { delay: 2 });
  await input.press("Enter");
  await expect(appWindow.locator(`${TERMINAL} .xterm-rows`)).toContainText(marker, { timeout: 30_000 });
}

test.describe.serial("WB-PKG-TERM-01 Advanced Terminal boundary", () => {
  test("WB-PKG-TERM-01 shows only the real integrated Terminal with outer Back and native safety", async ({ appWindow, qdevbotWebview, releaseHome }) => {
    await ensureActiveTutorialControl(qdevbotWebview);
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    const launcher = appWindow.locator("[data-qdevbot-advanced-terminal]");
    await expect(launcher).toHaveRole("button");
    await expect(launcher).toHaveAccessibleName(/Advanced Terminal/i);
    await launcher.click();

    await expect(appWindow.locator("#qdevbot-primary-workbench")).toHaveAttribute("data-qdevbot-state", "terminal");
    await expect(appWindow.locator("[data-qdevbot-terminal-back]")).toHaveRole("button");
    await expect(appWindow.locator("[data-qdevbot-terminal-back]")).toHaveAccessibleName(/Back/i);
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.chrome)).toBeVisible();
    await expect(appWindow.locator(TERMINAL)).toHaveCount(1);
    await expect(appWindow.locator(TERMINAL_INPUT)).toBeFocused();
    for (const selector of [
      ".monaco-workbench .editor",
      ".monaco-workbench .activitybar",
      ".monaco-workbench .sidebar",
      ".monaco-workbench .auxiliarybar",
      ".monaco-workbench .statusbar",
      ".monaco-workbench .quick-input-widget",
      ".monaco-workbench .panel .debug-console",
      ".monaco-workbench .panel .output-view",
    ]) await expect(appWindow.locator(selector)).toBeHidden();

    await runTerminalCommand(appWindow, "/bin/pwd", "QDB_PWD_COMPLETE");
    await expect(appWindow.locator(`${TERMINAL} .xterm-rows`)).toContainText(projectRoot);
    expect(projectRoot).not.toBe("/");
    expect(projectRoot).not.toBe(releaseHome);
    expect(projectRoot).not.toMatch(/\.qdevbot\/workspace(?:\/|$)/);
    await expect(appWindow.locator("[data-qdevbot-terminal-project-path]")).toHaveText(projectRoot);
    await expect(appWindow.locator("[data-qdevbot-terminal-title]")).toContainText(basename(projectRoot));
  });

  test("removes secrets from PTY environment and preserves the PTY across Back", async ({ appWindow }) => {
    const secretNames = "API_KEY|BASE_URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|CONDA_PREFIX|VIRTUAL_ENV|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|ELECTRON_RUN_AS_NODE|QDEVBOT_HOST_CAPABILITY";
    const environmentProbe = Buffer.from(
      `(/usr/bin/env | /usr/bin/cut -d= -f1 | /usr/bin/grep -E '${secretNames}') || /bin/echo QDB_ENV_CLEAN`,
    ).toString("base64");
    await runTerminalCommand(
      appWindow,
      `/bin/echo '${environmentProbe}' | /usr/bin/base64 -D | /bin/sh`,
      "QDB_ENV_COMPLETE",
    );
    const rows = appWindow.locator(`${TERMINAL} .xterm-rows`);
    await expect(rows).toContainText("QDB_ENV_CLEAN");
    await expect(rows).not.toContainText(new RegExp(secretNames));

    await runTerminalCommand(appWindow, "QDB_PTY_MARKER=qdevbot-pty-preserved", "QDB_MARKER_SET");
    await appWindow.locator("[data-qdevbot-terminal-back]").click();
    await expect(appWindow.locator("#qdevbot-primary-workbench")).toHaveAttribute("data-qdevbot-state", "live");
    await assertNormalMonacoIsInert(appWindow);
    await expect(appWindow.locator("[data-qdevbot-advanced-terminal]")).toBeFocused();

    await appWindow.locator("[data-qdevbot-advanced-terminal]").click();
    await runTerminalCommand(appWindow, "/usr/bin/printf '%s' \"$QDB_PTY_MARKER\"", "QDB_MARKER_READ");
    await expect(appWindow.locator(`${TERMINAL} .xterm-rows`)).toContainText("qdevbot-pty-preserved");
    await appWindow.locator("[data-qdevbot-terminal-back]").click();
  });
});
