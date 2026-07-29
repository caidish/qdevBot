import { defineConfig } from "@playwright/test";

const outputFile = process.env.QDEVBOT_NATIVE_REPORT_PATH;
if (!outputFile) throw new Error("QDEVBOT_NATIVE_REPORT_PATH is required by the native release harness");

export default defineConfig({
  testDir: ".",
  testMatch: [
    "ui/**/*.spec.ts",
    "e2e/**/*.spec.ts",
    "package/**/*.spec.ts",
    "paid/**/*.spec.ts",
    "security/**/*.spec.ts",
  ],
  testIgnore: ["support/**"],
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 180_000,
  expect: { timeout: 15_000 },
  reporter: [["json", { outputFile }]],
  use: {
    screenshot: "only-on-failure",
    trace: "on",
    video: "retain-on-failure",
  },
  outputDir: process.env.QDEVBOT_RELEASE_GATE_DIRECTORY
    ? `${process.env.QDEVBOT_RELEASE_GATE_DIRECTORY}/playwright-output`
    : "artifacts/desktop-release/playwright-output",
});
