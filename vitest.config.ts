import { defineConfig } from "vitest/config";

const releaseSuite = Boolean(process.env.QDEVBOT_RELEASE_SUITE);

export default defineConfig({
  test: {
    setupFiles: ["tests/support/test-home.setup.ts"],
    globalSetup: ["tests/support/filesystem-guard.ts"],
    include: ["tests/**/*.ts", "tests/**/*.tsx"],
    // *.py: python tests. tests/e2e/support: shared E2E harness (not a test file).
    exclude: [
      "tests/**/*.py",
      "tests/e2e/support/**",
      "tests/support/**",
      "tests/desktop-codeoss/**/*.spec.ts",
      "tests/desktop-codeoss/playwright.config.ts",
      "tests/desktop-codeoss/support/**",
      "tests/desktop-release/**",
      "tests/desktop/release/.qdevbot-release-*/**",
      "tests/desktop/fake-interpreter.ts",
      "tests/desktop/fake-jupyter-runtime-support.ts",
      "tests/desktop/posix-support.ts",
      "tests/desktop/suite-python.ts",
      ...(!releaseSuite ? [
        "tests/desktop-codeoss/**/*.unit.ts",
        "tests/desktop-ui/test-adapter-package.ts",
      ] : []),
    ],
    // Desktop runtime suites launch real Jupyter children, so test files run
    // serially. (InstrMCP no longer binds a fixed port; the OS assigns it.)
    maxWorkers: 1,
    // Real-API E2E (tests/e2e/*.e2e.ts) make live model calls; give them headroom.
    testTimeout: 180_000,
    hookTimeout: 60_000,
  },
});
