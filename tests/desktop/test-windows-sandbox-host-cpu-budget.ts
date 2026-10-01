/**
 * S06 on the real Windows sandbox host: the Job object's user-time budget is
 * selected per run mode. A driver probe run (--cpu-budget driver-probe) gets
 * 15 s of CPU; any other run, i.e. capability inspection, keeps 8 s (the same
 * bound as the macOS capability worker). The candidate is a pure user-mode
 * spin loop that reports its own user CPU time (os.times().user, read rarely so
 * kernel time stays negligible); the host's wall clock is set far beyond both
 * budgets so only the CPU limit can end it.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveSelectedPythonLayout, windowsVenvBaseInterpreter } from "../../src/desktop/runtime-environment-service.js";
import { suitePython } from "./suite-python.js";

const roots: string[] = [];
const HOST = resolve("dist/desktop/qdevbot-windows-sandbox-host.exe");
/** NTSTATUS the Job object uses when it ends a process for its time limit. */
const STATUS_QUOTA_EXCEEDED = 0xC0000044;
const SPIN = [
  "import os, sys",
  "n = 0",
  "last = -1.0",
  "while True:",
  "    n += 1",
  "    if n % 1000000 == 0:",
  "        user = os.times().user",
  "        if user - last >= 0.25:",
  "            last = user",
  "            sys.stdout.write('%.3f\\n' % user)",
  "            sys.stdout.flush()",
].join("\n");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function spinUnderHost(cpuBudget: "driver-probe" | "capability-inspection" | null) {
  const runRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-host-cpu-")));
  roots.push(runRoot);
  const pythonPath = suitePython();
  const layout = resolveSelectedPythonLayout(pythonPath);
  const childPython = windowsVenvBaseInterpreter(pythonPath) ?? layout.executableRealPath;
  const baseRuntimeRoot = layout.managedBasePrefixRealPath ?? (
    childPython === layout.executableRealPath ? layout.prefixRealPath : dirname(childPython)
  );
  const preparation = spawnSync(HOST, [
    "--prepare-runtime",
    "--runtime-root", layout.prefixRealPath,
    "--base-runtime-root", baseRuntimeRoot,
    "--executable", childPython,
  ], { encoding: "utf8", timeout: 180_000, windowsHide: true });
  expect(preparation.status).toBe(0);
  const started = Date.now();
  const result = spawnSync(HOST, [
    "--run-root", runRoot,
    "--runtime-root", layout.prefixRealPath,
    "--base-runtime-root", baseRuntimeRoot,
    "--timeout-ms", "30000",
    ...(cpuBudget ? ["--cpu-budget", cpuBudget] : []),
    "--",
    childPython,
    "-I", "-S", "-B", "-c", SPIN,
  ], {
    cwd: runRoot,
    encoding: "utf8",
    // Host wall clock is 30 s + 1 s; spawnSync's own bound only guards the test.
    timeout: 60_000,
    windowsHide: true,
    env: {
      HOME: runRoot,
      USERPROFILE: runRoot,
      TEMP: runRoot,
      TMP: runRoot,
      TMPDIR: runRoot,
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONNOUSERSITE: "1",
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
      WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? process.env.SYSTEMROOT,
    },
  });
  const reports = result.stdout.trim().split(/\r?\n/).filter(Boolean).map(Number);
  const lastUserCpuSeconds = reports.at(-1) ?? 0;
  // Recorded for the review report (measured CPU at the kill, exit status).
  console.info(`[host cpu budget] mode=${cpuBudget ?? "default"} status=${result.status} ` +
    `lastUserCpu=${lastUserCpuSeconds.toFixed(3)}s wall=${((Date.now() - started) / 1000).toFixed(1)}s`);
  return { result, lastUserCpuSeconds, wallMs: Date.now() - started };
}

describe.skipIf(process.platform !== "win32")("Windows sandbox host CPU budget per run mode", () => {
  it("ends a spinning driver probe candidate by the 15 s CPU limit, not the wall clock", () => {
    const { result, lastUserCpuSeconds, wallMs } = spinUnderHost("driver-probe");
    expect({ error: result.error?.message, signal: result.signal, stderr: result.stderr }).toEqual({
      error: undefined,
      signal: null,
      stderr: "",
    });
    // Job time-limit kill, not the host's wall-clock exit 124.
    expect(result.status).toBe(STATUS_QUOTA_EXCEEDED);
    // Reports come every 0.25 s of CPU, so the last one is within 0.25 s of
    // the CPU used at the kill: at least the 15 s budget, which 8 s would not reach.
    expect(lastUserCpuSeconds).toBeGreaterThanOrEqual(14.75);
    expect(wallMs).toBeLessThan(31_000);
  }, 240_000);

  it("keeps the 8 s CPU limit for capability inspection (default and explicit mode)", () => {
    for (const mode of [null, "capability-inspection"] as const) {
      const { result, lastUserCpuSeconds } = spinUnderHost(mode);
      expect(result.status).toBe(STATUS_QUOTA_EXCEEDED);
      expect(lastUserCpuSeconds).toBeGreaterThanOrEqual(7.75);
      // Below the driver probe budget: the 15 s limit cannot have applied.
      expect(lastUserCpuSeconds).toBeLessThan(15);
    }
  }, 240_000);

  it("refuses an unknown CPU budget before starting the child", () => {
    const result = spawnSync(HOST, [
      "--run-root", tmpdir(),
      "--runtime-root", tmpdir(),
      "--base-runtime-root", tmpdir(),
      "--timeout-ms", "1000",
      "--cpu-budget", "unbounded",
      "--",
      process.execPath,
    ], { encoding: "utf8", timeout: 30_000, windowsHide: true });
    expect(result.status).toBe(125);
    expect(result.stderr).toContain("unknown sandbox host CPU budget");
  });
});
