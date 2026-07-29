import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "../support/native-app.js";
import { finishTutorialRecovery, runTutorialToResult } from "../support/tutorial-journey.js";

function fileContains(path: string, secret: Buffer): boolean {
  const descriptor = openSync(path, "r");
  const chunk = Buffer.allocUnsafe(64 * 1024);
  let carry = Buffer.alloc(0);
  try {
    for (;;) {
      const count = readSync(descriptor, chunk, 0, chunk.length, null);
      if (count === 0) return false;
      const value = Buffer.concat([carry, chunk.subarray(0, count)]);
      if (value.includes(secret)) return true;
      carry = value.subarray(Math.max(0, value.length - Math.max(0, secret.length - 1)));
    }
  } finally {
    closeSync(descriptor);
  }
}

function secretLocations(root: string, secret: string): { matches: string[]; qdevbotSymlinks: string[] } {
  const output: string[] = [];
  const qdevbotSymlinks: string[] = [];
  const secretBytes = Buffer.from(secret);
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const path = join(directory, name);
      const item = lstatSync(path);
      if (item.isSymbolicLink()) {
        const relativePath = path.slice(root.length + 1);
        if (relativePath === ".qdevbot" || relativePath.startsWith(".qdevbot/")) qdevbotSymlinks.push(relativePath);
        continue;
      }
      if (item.isDirectory()) visit(path);
      else if (item.isFile()) {
        try { if (fileContains(path, secretBytes)) output.push(path.slice(root.length + 1)); } catch { /* non-readable file */ }
      }
    }
  };
  visit(root);
  return { matches: output.sort(), qdevbotSymlinks: qdevbotSymlinks.sort() };
}

test("the packaged journey sends exactly gpt-5.6-terra with xhigh and contains its credential", async ({ qdevbotWebview, releaseHome, releaseModel }, testInfo) => {
  expect(process.env.QDEVBOT_NATIVE_TRACE_POLICY).toBe("off");
  expect(releaseModel?.kind).toBe("paid");
  expect(releaseModel?.model).toBe("gpt-5.6-terra");
  expect(releaseModel?.effort).toBe("xhigh");
  await qdevbotWebview.getByTestId("open-settings").click();
  await expect(qdevbotWebview.getByTestId("settings-current")).toContainText("openai/gpt-5.6-terra");
  await expect(qdevbotWebview.getByTestId("settings-current")).toContainText("xhigh");
  await qdevbotWebview.getByTestId("settings-back").click();

  await runTutorialToResult(qdevbotWebview);
  await finishTutorialRecovery(qdevbotWebview);

  const observation = releaseModel!.observation;
  expect(observation.requestCount).toBeGreaterThan(0);
  expect(new Set(observation.requestModels)).toEqual(new Set(["gpt-5.6-terra"]));
  expect(new Set(observation.requestEfforts)).toEqual(new Set(["xhigh"]));
  expect(observation.statuses.every((status) => status >= 200 && status < 300)).toBe(true);
  const mismatchedResponseModels = observation.responseModels.filter((model) => model !== "gpt-5.6-terra");
  expect(mismatchedResponseModels).toEqual([]);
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
      fallbackOrRequestVariationObserved: false,
      packagedTutorialCompleted: true,
    }, null, 2)}\n`),
    contentType: "application/json",
  });

  const secret = process.env.OPENAI_API_KEY!;
  expect(secret).toBeTruthy();
  const configDirectory = join(releaseHome, ".qdevbot", "config");
  const modelConfigPath = join(configDirectory, "model.json");
  const configDirectoryStatus = lstatSync(configDirectory);
  const modelConfigStatus = lstatSync(modelConfigPath);
  expect(configDirectoryStatus.isDirectory()).toBe(true);
  expect(configDirectoryStatus.isSymbolicLink()).toBe(false);
  expect(configDirectoryStatus.mode & 0o777).toBe(0o700);
  expect(modelConfigStatus.isFile()).toBe(true);
  expect(modelConfigStatus.isSymbolicLink()).toBe(false);
  expect(modelConfigStatus.mode & 0o777).toBe(0o600);
  const locations = secretLocations(releaseHome, secret);
  expect(locations.qdevbotSymlinks).toEqual([]);
  expect(locations.matches).toEqual([join(".qdevbot", "config", "model.json")]);
});
