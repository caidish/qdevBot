import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/desktop/release/.qdevbot-release-verifier-*/fixture.test.ts"],
    exclude: [],
  },
});
