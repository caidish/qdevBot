import childProcess from "node:child_process";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeRuntimePython, removeAfterRuntimeUse, RUNTIME_PROBE_TIMEOUT_MS } from "../../desktop/runtime/runtime-bundle.mjs";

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

  it("reports the probe's own failure when its scratch home is still held, and retries the removal", () => {
    const root = runtimeRoot();
    const removals: Array<{ path: string; options: fs.RmOptions | undefined }> = [];
    const realRm = fs.rmSync;
    vi.spyOn(childProcess, "execFileSync").mockImplementation((() => { throw timedOut(); }) as typeof childProcess.execFileSync);
    vi.spyOn(fs, "rmSync").mockImplementation((path: fs.PathLike, options?: fs.RmOptions) => {
      if (String(path).includes("qdevbot-runtime-probe-") && !String(path).includes("-test-")) {
        removals.push({ path: String(path), options });
        // The interpreter behind the venv launcher still holds its log file.
        throw Object.assign(new Error(`EBUSY: resource busy or locked, unlink '${String(path)}\\.instrmcp\\logs\\mcp.log'`), { code: "EBUSY" });
      }
      return realRm(path, options);
    });
    syncBuiltinESMExports();

    expect(() => probeRuntimePython(join(root, "python.exe"), root)).toThrow(/ETIMEDOUT/);
    expect(removals).toHaveLength(1);
    expect(removals[0].options).toMatchObject({ recursive: true, force: true, maxRetries: expect.any(Number) });
    expect(removals[0].options!.maxRetries).toBeGreaterThan(0);
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    rmSync(removals[0].path, { recursive: true, force: true });
  });

  it("still reports a cleanup failure after work that succeeded", () => {
    const root = runtimeRoot();
    const held = join(root, "held");
    const realRm = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((path: fs.PathLike, options?: fs.RmOptions) => {
      if (String(path) === held) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      return realRm(path, options);
    });
    syncBuiltinESMExports();
    const warnings = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    expect(() => removeAfterRuntimeUse(held, true)).toThrow(/EPERM/);
    expect(warnings).not.toHaveBeenCalled();
    // After failed work the work's error is the one reported, but the tree
    // left behind is still named in a warning.
    expect(() => removeAfterRuntimeUse(held, false)).not.toThrow();
    expect(warnings).toHaveBeenCalledTimes(1);
    expect(warnings.mock.calls[0]![0]).toBe(`Could not remove the managed-runtime scratch tree ${held}: EPERM: operation not permitted`);
  });
});
