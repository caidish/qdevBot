import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { platformSystemEnvironment as bundleEnvironment } from "../../desktop/runtime/runtime-bundle.mjs";
import { platformSystemEnvironment as buildEnvironment } from "../../desktop/runtime/build-managed-runtime.mjs";

describe("runtime packaging child environment", () => {
  it.each([
    ["bundle verification", bundleEnvironment],
    ["build lock verification", buildEnvironment],
  ] as const)("preserves ProgramData for the %s Python on Windows only", (_label, childEnvironment) => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-bundle-environment-"));
    try {
      vi.stubEnv("ProgramData", root);
      vi.stubEnv("UNRELATED_TOKEN", "not-inherited");
      const environment = childEnvironment(root);
      if (process.platform === "win32") {
        expect(environment.ProgramData).toBe(root);
        expect(environment).not.toHaveProperty("UNRELATED_TOKEN");
        vi.stubEnv("ProgramData", undefined);
        expect(childEnvironment(root)).not.toHaveProperty("ProgramData");
      } else {
        expect(environment).toEqual({});
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
