import childProcess from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeRuntimePython, RUNTIME_PROBE_TIMEOUT_MS } from "../../desktop/runtime/runtime-bundle.mjs";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runtimeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "qdevbot-runtime-probe-test-"));
  roots.push(root);
  return root;
}

function timedOut(): Error {
  return Object.assign(new Error("spawnSync python.exe ETIMEDOUT"), { code: "ETIMEDOUT" });
}

describe("managed runtime probe", () => {
  it("gives a cold first import of a freshly built runtime far more than 30 seconds", () => {
    const root = runtimeRoot();
    const observed: Array<number | undefined> = [];
    vi.spyOn(childProcess, "execFileSync").mockImplementation(((_file: string, _args: string[], options: childProcess.ExecFileSyncOptions) => {
      observed.push(options.timeout);
      throw timedOut();
    }) as typeof childProcess.execFileSync);
    syncBuiltinESMExports();

    expect(() => probeRuntimePython(join(root, "python.exe"), root)).toThrow(/ETIMEDOUT/);
    expect(observed).toEqual([RUNTIME_PROBE_TIMEOUT_MS]);
    expect(RUNTIME_PROBE_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
  });
});
