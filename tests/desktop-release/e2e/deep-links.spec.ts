import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { discoverPrimaryWorkbenchFrame } from "../support/frame-discovery.js";
import { findIsolatedProjectRoot } from "../support/native-faults.js";
import { closeQdevbotNativeWindow } from "../support/macos-native-dialog.js";
import { packagedExecutable, packagedMainProcessId, rejectDevelopmentWindow, test, expect, waitForZeroWindows } from "../support/native-app.js";
import { ensureActiveTutorialControl } from "../support/tutorial-journey.js";
import { windowsShellExecuteApplication } from "../support/windows-shell.js";

const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

function registerApplication(): void {
  if (process.platform === "win32") return; // The release gate already verified the installed HKCU handler.
  execFileSync(LSREGISTER, ["-f", process.env.QDEVBOT_DESKTOP_APP_PATH!], { stdio: "pipe", timeout: 30_000 });
}

function openDeepLink(url: string, releaseHome: string): void {
  if (process.platform === "win32") {
    windowsShellExecuteApplication(packagedExecutable(), [
      `--user-data-dir=${join(releaseHome, "u")}`,
      "--disable-updates",
      "--open-url",
      "--",
      url,
    ]);
    return;
  }
  execFileSync("/usr/bin/open", [url], { stdio: "pipe", timeout: 30_000 });
}

function existingEntityLink(releaseHome: string): { url: string; sessionId: string } {
  const projectRoot = findIsolatedProjectRoot(releaseHome);
  const project = JSON.parse(readFileSync(join(projectRoot, ".qdevbot", "project.json"), "utf8")) as {
    projectId: string;
    experiments: Array<{ experimentId: string; sessions: Array<{ sessionId: string }> }>;
  };
  const experiment = project.experiments.at(-1);
  const session = experiment?.sessions.at(-1);
  if (!experiment || !session) throw new Error("Deep-link test requires an existing Project/Experiment/Session");
  const query = new URLSearchParams({
    projectId: project.projectId,
    experimentId: experiment.experimentId,
    sessionId: session.sessionId,
  });
  return { url: `qdevbot-desktop://open?${query.toString()}`, sessionId: session.sessionId };
}

test.describe.serial("WB-PKG-DEEP-01 installed native URL handling", () => {
  test("warm and duplicate OS delivery navigate one existing Session without duplicate windows or work", async ({
    nativeApp,
    qdevbotWebview,
    releaseHome,
  }) => {
    await ensureActiveTutorialControl(qdevbotWebview);
    const target = existingEntityLink(releaseHome);
    registerApplication();
    if (await qdevbotWebview.getByTestId("nav-home").isVisible().catch(() => false)) await qdevbotWebview.getByTestId("nav-home").click();

    openDeepLink(target.url, releaseHome);
    await expect(qdevbotWebview.getByTestId("session-id")).toHaveText(target.sessionId, { timeout: 60_000 });
    const transcriptCount = await qdevbotWebview.locator('[data-testid^="msg-"]').count();
    openDeepLink(target.url, releaseHome);
    openDeepLink(target.url, releaseHome);
    await expect(qdevbotWebview.getByTestId("session-id")).toHaveText(target.sessionId);
    await expect(qdevbotWebview.locator('[data-testid^="msg-"]')).toHaveCount(transcriptCount);
    expect(nativeApp.windows()).toHaveLength(1);
  });

  test("zero-window delivery reopens the same application process and selects once", async ({
    nativeApp,
    appWindow,
    qdevbotWebview,
    releaseHome,
  }) => {
    await ensureActiveTutorialControl(qdevbotWebview);
    const target = existingEntityLink(releaseHome);
    const pid = await packagedMainProcessId(nativeApp);
    closeQdevbotNativeWindow(pid);
    await waitForZeroWindows(nativeApp);
    expect(appWindow.isClosed()).toBe(false);
    openDeepLink(target.url, releaseHome);
    await expect.poll(() => nativeApp.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().filter((window) => window.isVisible()).length), { timeout: 30_000 }).toBe(1);
    rejectDevelopmentWindow(appWindow);
    const webview = await discoverPrimaryWorkbenchFrame(appWindow, { timeoutMs: 90_000 });
    await expect(webview.getByTestId("session-id")).toHaveText(target.sessionId, { timeout: 60_000 });
    expect(await packagedMainProcessId(nativeApp)).toBe(pid);
    expect(nativeApp.windows()).toHaveLength(1);
    expect(nativeApp.windows()[0]).toBe(appWindow);
  });

  test("malicious URL corpus opens only a branded safe state", async ({ nativeApp, qdevbotWebview, releaseHome }) => {
    await ensureActiveTutorialControl(qdevbotWebview);
    const corpus = [
      "qdevbot-desktop://open/../../etc/passwd",
      "qdevbot-desktop://user:password@open?projectId=x",
      "qdevbot-desktop://open?projectId=a&projectId=b",
      "qdevbot-desktop://open?projectId=%2Ftmp%2Fescape",
      "qdevbot-desktop://open?command=workbench.action.terminal.new",
      `qdevbot-desktop://open?projectId=${"a".repeat(4_097)}`,
      "qdevbot-desktop://open?projectId=missing#fragment",
    ];
    const mainUrl = qdevbotWebview.url();
    for (const url of corpus) {
      openDeepLink(url, releaseHome);
      await expect(qdevbotWebview.getByTestId("deep-link-safe-state")).toBeVisible({ timeout: 30_000 });
      expect(qdevbotWebview.url()).toBe(mainUrl);
      expect(nativeApp.windows()).toHaveLength(1);
      await expect(qdevbotWebview.getByTestId("session-id")).toHaveCount(0);
    }
    const target = existingEntityLink(releaseHome);
    openDeepLink(target.url, releaseHome);
    await expect(qdevbotWebview.getByTestId("session-id")).toHaveText(target.sessionId, { timeout: 60_000 });
  });
});
