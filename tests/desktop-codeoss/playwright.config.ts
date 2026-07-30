import { defineConfig } from "@playwright/test";

const outputFile = process.env.QDEVBOT_NATIVE_REPORT_PATH;
if (!outputFile) throw new Error("QDEVBOT_NATIVE_REPORT_PATH is required by the Code OSS fixture gate");
const trace = process.env.QDEVBOT_NATIVE_TRACE_POLICY;
if (trace !== "off" && trace !== "retain-on-failure") throw new Error("Code OSS fixture trace policy is invalid");

export default defineConfig({
  testDir: ".",
  testMatch: ["**/*.spec.ts"],
  testIgnore: ["support/**"],
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 300_000,
  expect: { timeout: 30_000 },
  reporter: [["json", { outputFile }]],
  use: {
    screenshot: "only-on-failure",
    trace,
    video: trace === "off" ? "off" : "retain-on-failure",
  },
  outputDir: process.env.QDEVBOT_RELEASE_ARTIFACT_DIRECTORY
    ? `${process.env.QDEVBOT_RELEASE_ARTIFACT_DIRECTORY}/playwright-output/codeoss-fixture`
    : "artifacts/desktop-release/playwright-output/codeoss-fixture",
});
