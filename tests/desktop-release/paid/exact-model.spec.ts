import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Frame } from "@playwright/test";
import { scanBoundedCorpus } from "../support/bounded-corpus-scan.js";
import { readQdevbotNotificationLabels } from "../support/macos-notification-center.js";
import { test, expect } from "../support/native-app.js";
import { finishTutorialRecovery, runTutorialToResult } from "../support/tutorial-journey.js";
import { windowsProcessSecurityInventory } from "../support/windows-shell.js";
import { readWindowsPrivateAcl } from "../../../src/desktop/windows-private-acl.js";

function pathSha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function expectPrivatePath(path: string, mode: 0o600 | 0o700): void {
  if (process.platform === "win32") {
    expect(readWindowsPrivateAcl(path)).toMatchObject({
      ownedByCurrentUser: true,
      grantsCurrentUser: true,
      grantsOtherPrincipals: false,
      daclProtected: true,
    });
    return;
  }
  expect(lstatSync(path).mode & 0o777).toBe(mode);
}

async function openSettings(frame: Frame): Promise<void> {
  const welcomeButton = frame.getByTestId("open-settings");
  if (await welcomeButton.isVisible().catch(() => false)) await welcomeButton.click();
  else await frame.getByTestId("topbar-settings").click();
  await expect(frame.getByTestId("settings-current")).toBeVisible();
}

function packageProcessContainsSecret(rootPid: number, secret: string): boolean {
  if (process.platform === "win32") {
    return windowsProcessSecurityInventory(rootPid).some((row) => row.command.includes(secret) || row.environment.includes(secret));
  }
  const rows = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8" }).split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+([\s\S]+)$/);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }] : [];
  });
  const owned = new Set([rootPid]);
  for (;;) {
    const next = rows.filter((row) => owned.has(row.ppid) && !owned.has(row.pid));
    if (next.length === 0) break;
    for (const row of next) owned.add(row.pid);
  }
  return rows.filter((row) => owned.has(row.pid)).some((row) => {
    if (row.command.includes(secret)) return true;
    const environment = execFileSync("/bin/ps", ["eww", "-p", String(row.pid), "-o", "command="], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
    return environment.includes(secret);
  });
}

test("WB-PAID-PKG-01 sends exactly gpt-5.6-terra with xhigh and contains its credential", async ({ nativeApp, appWindow, qdevbotWebview, releaseHome, releaseModel }, testInfo) => {
  test.setTimeout(900_000);
  expect(process.env.QDEVBOT_NATIVE_TRACE_POLICY).toBe("off");
  expect(releaseModel?.kind).toBe("paid");
  expect(releaseModel?.model).toBe("gpt-5.6-terra");
  expect(releaseModel?.effort).toBe("xhigh");
  await openSettings(qdevbotWebview);
  await expect(qdevbotWebview.getByTestId("settings-current")).toContainText("openai/gpt-5.6-terra");
  await expect(qdevbotWebview.getByTestId("settings-current")).toContainText("xhigh");
  await qdevbotWebview.getByTestId("settings-back").click();

  try {
    await runTutorialToResult(qdevbotWebview, 360_000);
  } catch (error) {
    await testInfo.attach("paid-model-attempt.json", {
      body: Buffer.from(`${JSON.stringify({
        requestCount: releaseModel!.observation.requestCount,
        outboundModels: releaseModel!.observation.requestModels,
        outboundEfforts: releaseModel!.observation.requestEfforts,
        responseStatuses: releaseModel!.observation.statuses,
        responseModels: releaseModel!.observation.responseModels,
      }, null, 2)}\n`),
      contentType: "application/json",
    });
    throw error;
  }
  await finishTutorialRecovery(qdevbotWebview, appWindow);

  await openSettings(qdevbotWebview);
  const diagnosticsPath = join(releaseHome, "paid-diagnostics.json.gz");
  await qdevbotWebview.getByTestId("diagnostics-export-path").fill(diagnosticsPath);
  await qdevbotWebview.getByTestId("diagnostics-export").click();
  await expect.poll(async () => {
    const error = qdevbotWebview.locator('[data-testid="settings-diagnostics"] [role="alert"]');
    if (await error.isVisible().catch(() => false)) {
      throw new Error(`Diagnostics export failed: ${(await error.innerText()).trim()}`);
    }
    return qdevbotWebview.getByTestId("diagnostics-export-result").count();
  }, { timeout: 60_000, message: "Diagnostics export must complete without a surfaced product error" }).toBe(1);
  expect(existsSync(diagnosticsPath)).toBe(true);
  await qdevbotWebview.getByTestId("settings-back").click();

  const observation = releaseModel!.observation;
  expect(observation.requestCount).toBeGreaterThan(0);
  expect(new Set(observation.requestModels)).toEqual(new Set(["gpt-5.6-terra"]));
  expect(new Set(observation.requestEfforts)).toEqual(new Set(["xhigh"]));
  expect(observation.statuses.every((status) => status >= 200 && status < 300)).toBe(true);
  const mismatchedResponseModels = observation.responseModels.filter((model) => model !== "gpt-5.6-terra");
  expect(mismatchedResponseModels).toEqual([]);
  const fallbackOrRequestVariationObserved = observation.requestModels.some((model) => model !== "gpt-5.6-terra")
    || observation.requestEfforts.some((effort) => effort !== "xhigh")
    || observation.statuses.some((status) => status < 200 || status >= 300)
    || mismatchedResponseModels.length > 0;
  await testInfo.attach("paid-model-observation.json", {
    body: Buffer.from(`${JSON.stringify({
      requestCount: observation.requestCount,
      outboundModels: [...new Set(observation.requestModels)],
      outboundEfforts: [...new Set(observation.requestEfforts)],
      responseStatuses: observation.statuses,
      responseModelEvidence: observation.responseModels.length > 0
        ? [...new Set(observation.responseModels)]
        : "not-emitted-by-upstream",
      responseModelAuthority: observation.responseModels.length > 0
        ? "upstream-response-field"
        : "unavailable; exact identity is proven at the outbound proxy boundary only",
      fallbackOrRequestVariationObserved,
      packagedTutorialCompleted: true,
    }, null, 2)}\n`),
    contentType: "application/json",
  });

  const secret = process.env.OPENAI_API_KEY;
  if (!secret) throw new Error("OPENAI_API_KEY is required for the paid credential boundary");
  const configDirectory = join(releaseHome, ".qdevbot", "config");
  const modelConfigPath = join(configDirectory, "model.json");
  const configDirectoryStatus = lstatSync(configDirectory);
  const modelConfigStatus = lstatSync(modelConfigPath);
  expect(configDirectoryStatus.isDirectory()).toBe(true);
  expect(configDirectoryStatus.isSymbolicLink()).toBe(false);
  expectPrivatePath(configDirectory, 0o700);
  expect(modelConfigStatus.isFile()).toBe(true);
  expect(modelConfigStatus.isSymbolicLink()).toBe(false);
  expectPrivatePath(modelConfigPath, 0o600);
  const locations = scanBoundedCorpus(releaseHome, [{ id: "paid-api-key", value: secret }]);
  const runtimeRoot = realpathSync(join(releaseHome, ".qdevbot", "runtime", "releases"));
  const qdevbotSymlinks = locations.symlinks.filter(({ relativePath }) => (
    relativePath === ".qdevbot" || relativePath.startsWith(".qdevbot/")
  ));
  for (const symlink of qdevbotSymlinks) {
    const fromRuntimeRoot = relative(runtimeRoot, symlink.target);
    expect(symlink.escaping, `${symlink.relativePath} escapes the isolated release home`).toBe(false);
    expect(
      fromRuntimeRoot !== ".." && !fromRuntimeRoot.startsWith(`..${sep}`) && !isAbsolute(fromRuntimeRoot),
      `${symlink.relativePath} targets outside the managed runtime release root`,
    ).toBe(true);
    expect(existsSync(symlink.target), `${symlink.relativePath} is dangling`).toBe(true);
    const targetStatus = lstatSync(symlink.target);
    expect(
      targetStatus.isFile() || targetStatus.isDirectory(),
      `${symlink.relativePath} does not target a separately scanned runtime file or directory`,
    ).toBe(true);
  }
  const expectedConfigLocation = join(".qdevbot", "config", "model.json");
  const locationEvidence = locations.matches.map(({ pattern, virtualPath }) => ({
    pattern,
    allowedConfigLocation: virtualPath === expectedConfigLocation,
    pathSha256: pathSha256(virtualPath),
  }));
  expect(locationEvidence).toEqual([{
    pattern: "paid-api-key",
    allowedConfigLocation: true,
    pathSha256: pathSha256(expectedConfigLocation),
  }]);
  expect(locations.decodedPaths.includes(`${relative(releaseHome, diagnosticsPath)}!gzip`)).toBe(true);

  const browserCorpus = JSON.stringify(await Promise.all([appWindow.mainFrame(), qdevbotWebview].map((context) => context.evaluate(() => ({
    url: location.href,
    dom: document.documentElement.outerHTML,
    localStorage: Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)])),
    sessionStorage: Object.fromEntries(Object.keys(sessionStorage).map((key) => [key, sessionStorage.getItem(key)])),
  })))));
  expect(browserCorpus.includes(secret)).toBe(false);
  expect(JSON.stringify(readQdevbotNotificationLabels()).includes(secret)).toBe(false);
  const rootPid = nativeApp.process().pid;
  if (!rootPid || rootPid <= 1) throw new Error("Packaged application PID is unavailable for paid credential scanning");
  expect(packageProcessContainsSecret(rootPid, secret)).toBe(false);

  const appPath = realpathSync(resolve(process.env.QDEVBOT_DESKTOP_APP_PATH!));
  const artifactRoot = realpathSync(resolve(process.env.QDEVBOT_RELEASE_ARTIFACT_DIRECTORY!));
  for (const [label, root] of [["package", appPath], ["release-artifacts", artifactRoot]] as const) {
    const scan = scanBoundedCorpus(
      root,
      [{ id: "paid-api-key", value: secret }],
      label === "package" ? {
        maxEntries: 250_000,
        maxSingleExpandedEntryBytes: 900 * 1024 * 1024,
        maxExpandedBytes: 2 * 1024 * 1024 * 1024,
      } : {},
    );
    const redactedMatches = scan.matches.map(({ pattern, virtualPath }) => ({ pattern, pathSha256: pathSha256(virtualPath) }));
    expect(redactedMatches, `${label} contains the paid credential in ${redactedMatches.length} decoded/raw locations`).toEqual([]);
  }
  const configured = realpathSync(modelConfigPath);
  expect(relative(realpathSync(releaseHome), configured)).toBe(join(".qdevbot", "config", "model.json"));
});
