import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { findIsolatedProjectRoot } from "../support/native-faults.js";
import { test, expect } from "../support/native-app.js";
import { NATIVE_SAFETY_SELECTORS, assertNormalMonacoIsInert } from "../support/primary-workbench.js";
import { LIVE_SAFETY_BACKGROUNDS } from "../support/top-bar.js";
import { ensureActiveTutorialControl, openTutorialProject } from "../support/tutorial-journey.js";

const TERMINAL = ".monaco-workbench .terminal-outer-container .xterm";
const TERMINAL_INPUT = `${TERMINAL} textarea.xterm-helper-textarea`;
const TERMINAL_SCREEN = `${TERMINAL} .xterm-screen`;

async function runTerminalCommand(appWindow: Parameters<typeof assertNormalMonacoIsInert>[0], command: string) {
  const input = appWindow.locator(TERMINAL_INPUT);
  await expect(input).toBeFocused();
  await input.pressSequentially(command, { delay: 2 });
  await input.press("Enter");
}

async function expectFile(path: string, expected: string) {
  await expect.poll(() => existsSync(path) ? readFileSync(path, "utf8") : null, {
    message: `real terminal command must write ${path}`,
    timeout: 30_000,
  }).toBe(expected);
}

function powerShellLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function windowsPowerShellCommand(script: string): string {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return `"%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoLogo -NoProfile -NonInteractive -EncodedCommand ${encoded}`;
}

test.describe.serial("WB-PKG-TERM-01 Advanced Terminal boundary", () => {
  test("WB-PKG-TERM-FEEDBACK-01 answers every Advanced Terminal click in the bar, without and with a Project", async ({ appWindow, qdevbotWebview }) => {
    await expect(qdevbotWebview.getByRole("heading", { name: "QDevBot Desktop", exact: true })).toHaveCount(1);
    const status = appWindow.locator(NATIVE_SAFETY_SELECTORS.state);
    const launcher = appWindow.locator("[data-qdevbot-advanced-terminal]");
    await expect(status).toHaveText("idle");
    await expect(launcher).toBeEnabled();
    // No Project: a visible message in the status (a polite live region, so it is announced), then the
    // safety state again; the button stays usable.
    await launcher.click();
    await expect(status).toHaveText("Open a Project first");
    await expect(status).toBeVisible();
    await expect(status).toHaveAttribute("role", "status");
    await expect(status).toHaveAttribute("aria-live", "polite");
    await expect(launcher).toBeEnabled();
    await expect(status).toHaveText("idle", { timeout: 15_000 });
    await expect(status).not.toHaveAttribute("data-qdevbot-notice");

    // A Project open and no control (the Tutorial's sample Project, control not started): the same click opens
    // the terminal and leaves no "Opening..." text behind.
    await openTutorialProject(qdevbotWebview);
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.stop)).toBeDisabled();
    await launcher.click();
    await expect(appWindow.locator("#qdevbot-primary-workbench")).toHaveAttribute("data-qdevbot-state", "terminal");
    await expect(appWindow.locator(TERMINAL_SCREEN)).toBeVisible();
    await expect(appWindow.locator(TERMINAL_INPUT)).toBeFocused();
    await expect(status).toHaveText("idle");
    await expect(status).not.toHaveAttribute("data-qdevbot-notice");
    await expect(appWindow.locator("#qdevbot-primary-workbench")).not.toHaveAttribute("data-qdevbot-terminal-error");
  });

  test("WB-PKG-SAFETY-UI-02 enables both safety actions after Tutorial control and opens their confirmations", async ({ appWindow, qdevbotWebview }) => {
    await expect(qdevbotWebview.getByRole("heading", { name: "QDevBot Desktop", exact: true })).toHaveCount(1);
    const styleOf = (selector: string) => appWindow.locator(selector).evaluate((node) => {
      const computed = getComputedStyle(node);
      return { background: computed.backgroundColor, color: computed.color, cursor: computed.cursor };
    });
    await expect(appWindow.locator(NATIVE_SAFETY_SELECTORS.estop)).toBeDisabled();
    const inactive = { stop: await styleOf(NATIVE_SAFETY_SELECTORS.stop), estop: await styleOf(NATIVE_SAFETY_SELECTORS.estop) };
    await ensureActiveTutorialControl(qdevbotWebview);
    for (const [key, selector, dialogSelector, name] of [
      ["stop", NATIVE_SAFETY_SELECTORS.stop, NATIVE_SAFETY_SELECTORS.stopDialog, "Stop Experiment"],
      ["estop", NATIVE_SAFETY_SELECTORS.estop, NATIVE_SAFETY_SELECTORS.estopDialog, "Emergency Stop"],
    ] as const) {
      const button = appWindow.locator(selector);
      await expect(button).toBeEnabled();
      await expect(button).toHaveAccessibleName(name);
      await expect(button).not.toHaveAttribute("title");
      const live = await styleOf(selector);
      expect(live.background, `${name} shows its live colour`).toBe(LIVE_SAFETY_BACKGROUNDS[name]);
      expect(live, `${name} looks different once it can act`).not.toEqual(inactive[key]);
      expect(inactive[key].cursor).toBe("not-allowed");
      expect(live.cursor).not.toBe("not-allowed");
      const box = await button.boundingBox();
      expect(box).not.toBeNull();
      await appWindow.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
      await expect(appWindow.locator(dialogSelector)).toBeVisible();
      await appWindow.locator(dialogSelector).getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(appWindow.locator(dialogSelector)).toBeHidden();
      await expect(button).toBeEnabled();
    }
  });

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
    await expect(appWindow.locator(TERMINAL_SCREEN)).toBeVisible();
    await expect(appWindow.locator(`${TERMINAL_SCREEN} canvas`).first()).toBeVisible();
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

    const pwdProof = join(projectRoot, ".qdevbot", "terminal-pwd.txt");
    await runTerminalCommand(appWindow, process.platform === "win32"
      ? windowsPowerShellCommand(`[IO.File]::WriteAllText(${powerShellLiteral(pwdProof)}, (Get-Location).Path + [Environment]::NewLine)`)
      : `/bin/pwd > ${JSON.stringify(pwdProof)}`);
    await expectFile(pwdProof, `${projectRoot}${process.platform === "win32" ? "\r\n" : "\n"}`);
    expect(projectRoot).not.toBe("/");
    expect(projectRoot).not.toBe(releaseHome);
    expect(projectRoot).not.toMatch(/\.qdevbot\/workspace(?:\/|$)/);
    await expect(appWindow.locator("[data-qdevbot-terminal-project-path]")).toHaveText(projectRoot);
    await expect(appWindow.locator("[data-qdevbot-terminal-title]")).toContainText(basename(projectRoot));
  });

  test("WB-PKG-TERM-SAFETY-01 keeps the Stop and Emergency Stop confirmations clickable by mouse in Advanced Terminal mode", async ({ appWindow, qdevbotWebview }) => {
    await ensureActiveTutorialControl(qdevbotWebview);
    await appWindow.locator("[data-qdevbot-advanced-terminal]").click();
    await expect(appWindow.locator("#qdevbot-primary-workbench")).toHaveAttribute("data-qdevbot-state", "terminal");
    for (const [control, dialogSelector, confirmName] of [
      [NATIVE_SAFETY_SELECTORS.stop, NATIVE_SAFETY_SELECTORS.stopDialog, /Stop and run safety finalization/i],
      [NATIVE_SAFETY_SELECTORS.estop, NATIVE_SAFETY_SELECTORS.estopDialog, /Emergency Stop now/i],
    ] as const) {
      await appWindow.locator(control).click();
      const dialog = appWindow.locator(dialogSelector);
      await expect(dialog).toBeVisible();
      // The terminal mode passes the mouse through the primary root; the dialog must take it back, and must
      // not be part of the bar's window-drag region either.
      await expect.poll(() => dialog.evaluate((node) => getComputedStyle(node).getPropertyValue("-webkit-app-region"))).toBe("no-drag");
      for (const button of [dialog.getByRole("button", { name: confirmName }), dialog.getByRole("button", { name: "Cancel", exact: true })]) {
        const hitsItself = await button.evaluate((node) => {
          const rect = node.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return hit !== null && (hit === node || node.contains(hit));
        });
        expect(hitsItself, `${await button.innerText()}: elementFromPoint at its centre`).toBe(true);
      }
      const cancel = await dialog.getByRole("button", { name: "Cancel", exact: true }).boundingBox();
      expect(cancel).not.toBeNull();
      await appWindow.mouse.click(cancel!.x + cancel!.width / 2, cancel!.y + cancel!.height / 2);
      await expect(dialog).toBeHidden();
    }
    await appWindow.locator("[data-qdevbot-terminal-back]").click();
    await expect(appWindow.locator("#qdevbot-primary-workbench")).toHaveAttribute("data-qdevbot-state", "live");
  });

  test("removes secrets from PTY environment and preserves the PTY across Back", async ({ appWindow, qdevbotWebview, releaseHome }) => {
    await ensureActiveTutorialControl(qdevbotWebview);
    const projectRoot = findIsolatedProjectRoot(releaseHome);
    await appWindow.locator("[data-qdevbot-advanced-terminal]").click();
    await expect(appWindow.locator("#qdevbot-primary-workbench")).toHaveAttribute("data-qdevbot-state", "terminal");
    const environmentProof = join(projectRoot, ".qdevbot", "terminal-environment.txt");
    const secretNames = "API_KEY|BASE_URL|TOKEN|SECRET|AUTHORIZATION|CREDENTIAL|PASSWORD|PASSPHRASE|PRIVATE_KEY|PFX|NODE_OPTIONS|NODE_PATH|PYTHONPATH|PYTHONHOME|CONDA_PREFIX|VIRTUAL_ENV|DYLD_INSERT_LIBRARIES|DYLD_LIBRARY_PATH|ELECTRON_RUN_AS_NODE|QDEVBOT_HOST_CAPABILITY";
    if (process.platform === "win32") {
      await runTerminalCommand(appWindow, windowsPowerShellCommand(`$matches = @([Environment]::GetEnvironmentVariables().Keys | Where-Object { $_ -match ${powerShellLiteral(secretNames)} }); [IO.File]::WriteAllText(${powerShellLiteral(environmentProof)}, ($matches -join [Environment]::NewLine))`));
    } else {
      const environmentProbe = Buffer.from(
        `/usr/bin/env | /usr/bin/cut -d= -f1 | /usr/bin/grep -E '${secretNames}' > ${JSON.stringify(environmentProof)} || true`,
      ).toString("base64");
      await runTerminalCommand(appWindow, `/bin/echo '${environmentProbe}' | /usr/bin/base64 -D | /bin/sh`);
    }
    await expectFile(environmentProof, "");

    const markerSetProof = join(projectRoot, ".qdevbot", "terminal-marker-set.txt");
    await runTerminalCommand(appWindow, process.platform === "win32"
      ? `set "QDB_PTY_MARKER=qdevbot-pty-preserved" && ${windowsPowerShellCommand(`[IO.File]::WriteAllText(${powerShellLiteral(markerSetProof)}, '')`)}`
      : `QDB_PTY_MARKER=qdevbot-pty-preserved; : > ${JSON.stringify(markerSetProof)}`);
    await expectFile(markerSetProof, "");
    await appWindow.locator("[data-qdevbot-terminal-back]").click();
    await expect(appWindow.locator("#qdevbot-primary-workbench")).toHaveAttribute("data-qdevbot-state", "live");
    await assertNormalMonacoIsInert(appWindow);
    await expect(appWindow.locator("[data-qdevbot-advanced-terminal]")).toBeFocused();

    await appWindow.locator("[data-qdevbot-advanced-terminal]").click();
    const markerReadProof = join(projectRoot, ".qdevbot", "terminal-marker-read.txt");
    await runTerminalCommand(appWindow, process.platform === "win32"
      ? windowsPowerShellCommand(`[IO.File]::WriteAllText(${powerShellLiteral(markerReadProof)}, $env:QDB_PTY_MARKER)`)
      : `/usr/bin/printf '%s' \"$QDB_PTY_MARKER\" > ${JSON.stringify(markerReadProof)}`);
    await expectFile(markerReadProof, "qdevbot-pty-preserved");
    await appWindow.locator("[data-qdevbot-terminal-back]").click();
  });
});
