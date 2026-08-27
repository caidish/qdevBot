import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { findIsolatedProjectRoot } from "../support/native-faults.js";
import { test, expect } from "../support/native-app.js";
import { NATIVE_SAFETY_SELECTORS, assertNormalMonacoIsInert } from "../support/primary-workbench.js";
import { ensureActiveTutorialControl } from "../support/tutorial-journey.js";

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
