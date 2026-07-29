import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: [
      "tests/desktop-release/contract/**/*.spec.ts",
      "tests/desktop-release/integration/**/*.spec.ts",
    ],
    exclude: [
      "tests/desktop-release/support/**",
      "tests/desktop-release/ui/**",
      "tests/desktop-release/e2e/**",
      "tests/desktop-release/package/**",
      "tests/desktop-release/paid/**",
      "tests/desktop-release/security/**",
    ],
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
