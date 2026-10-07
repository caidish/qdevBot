import { defineConfig } from "@playwright/test";

const outputFile = process.env.QDEVBOT_NATIVE_REPORT_PATH;
if (!outputFile) throw new Error("QDEVBOT_NATIVE_REPORT_PATH is required by the native release harness");
const tracePolicy = process.env.QDEVBOT_NATIVE_TRACE_POLICY;
if (tracePolicy !== "off" && tracePolicy !== "retain-on-failure") {
  throw new Error("QDEVBOT_NATIVE_TRACE_POLICY must be off or retain-on-failure");
}
const paid = process.env.QDEVBOT_RELEASE_SUITE === "native-paid";
if (paid && tracePolicy !== "off") throw new Error("Paid credential provisioning must run with Playwright tracing disabled");

export default defineConfig({
  testDir: ".",
  testMatch: [
    "a11y/**/*.spec.ts",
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
  timeout: 600_000,
  expect: { timeout: 30_000 },
  reporter: [["json", { outputFile }]],
  use: {
    screenshot: paid ? "off" : "only-on-failure",
    trace: tracePolicy,
    video: paid ? "off" : "retain-on-failure",
  },
  outputDir: process.env.QDEVBOT_RELEASE_ARTIFACT_DIRECTORY
    ? `${process.env.QDEVBOT_RELEASE_ARTIFACT_DIRECTORY}/playwright-output/${process.env.QDEVBOT_RELEASE_SUITE ?? "unknown"}`
    : "artifacts/desktop-release/playwright-output",
});
