import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { platformSystemEnvironment as bundleEnvironment } from "../../desktop/runtime/runtime-bundle.mjs";

describe("runtime packaging child environment", () => {
  it("preserves ProgramData for the bundle verification Python on Windows only", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-bundle-environment-"));
    try {
      vi.stubEnv("ProgramData", root);
      vi.stubEnv("UNRELATED_TOKEN", "not-inherited");
      const environment = bundleEnvironment(root);
      if (process.platform === "win32") {
        expect(environment.ProgramData).toBe(root);
        expect(environment).not.toHaveProperty("UNRELATED_TOKEN");
        vi.stubEnv("ProgramData", undefined);
        expect(bundleEnvironment(root)).not.toHaveProperty("ProgramData");
      } else {
        expect(environment).toEqual({});
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
