import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.ts", "tests/**/*.tsx"],
    // *.py: python tests. tests/e2e/support: shared E2E harness (not a test file).
    exclude: [
      "tests/**/*.py",
      "tests/e2e/support/**",
      "tests/desktop-codeoss/**/*.spec.ts",
      "tests/desktop-codeoss/playwright.config.ts",
      "tests/desktop-codeoss/support/**",
      "tests/desktop-release/**",
      "tests/desktop/release/.qdevbot-release-*/**",
    ],
    // Real-API E2E (tests/e2e/*.e2e.ts) make live model calls; give them headroom.
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
