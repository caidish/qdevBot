import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

describe("packaged reviewed custom safety-provider server composition", () => {
  it("loads trusted external package/auth through the real supervisor factory across start, E-stop, and restart", () => {
    const fixture = join(process.cwd(), "tests", "desktop", "fixtures", "custom-safety-provider-server-runtime.mts");
    try {
      execFileSync(
        process.execPath,
        [join(process.cwd(), "node_modules", "vite-node", "vite-node.mjs"), fixture],
        { cwd: process.cwd(), encoding: "utf8", stdio: "pipe", timeout: 135_000, maxBuffer: 4 * 1024 * 1024 },
      );
    } catch (error) {
      const failure = error as { message?: unknown; stdout?: unknown; stderr?: unknown };
      throw new Error([
        "custom-safety-provider-server-runtime fixture failed",
        `message: ${String(failure.message ?? error)}`,
        `stdout: ${String(failure.stdout ?? "").slice(-12_000)}`,
        `stderr: ${String(failure.stderr ?? "").slice(-12_000)}`,
      ].join("\n"), { cause: error });
    }
  }, 140_000);
});
