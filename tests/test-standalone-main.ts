import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

describe("standalone qdevbot main boundary", () => {
  it("does not statically import Desktop servers and selects the standalone Agent surface", () => {
    const source = readFileSync(resolve(root, "src", "cli.ts"), "utf8");
    expect(source).not.toMatch(/^import .*\.\/desktop\//m);
    expect(source).toContain('import("./desktop/server.js")');
    expect(source).toContain('import("./desktop/supervisor-server.js")');
    expect(source.match(/surface: "standalone"/g)).toHaveLength(2);
  });

  it("uses the supported Pi successor namespace and Node-20-compatible line", () => {
    const manifest = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"));
    for (const packageName of ["pi-agent-core", "pi-ai", "pi-coding-agent", "pi-tui"]) {
      expect(manifest.dependencies[`@earendil-works/${packageName}`]).toBe("^0.74.2");
      expect(manifest.dependencies[`@mariozechner/${packageName}`]).toBeUndefined();
    }
  });
});
