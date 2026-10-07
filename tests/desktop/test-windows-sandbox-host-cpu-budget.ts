/**
 * S06 on the real Windows sandbox host: the Job object's user-time budget is
 * selected per run mode. A driver probe run (--cpu-budget driver-probe) gets
 * 15 s of CPU; any other run, i.e. capability inspection, keeps 8 s (the same
 * bound as the macOS capability worker). The candidate first reads the limit of
 * its own Job (QueryInformationJobObject on the calling process's Job), then is
 * a pure user-mode spin loop that reports its own user CPU time
 * (os.times().user, read rarely so kernel time stays negligible); the host's
 * wall clock is set far beyond both budgets so only the CPU limit can end it.
 *
 * Windows enforces the limit at a periodic check, so the CPU used at the kill
 * lies anywhere from the budget to several seconds above it (observed 0.4 to
 * 6.9 s). The 8-versus-15 discrimination therefore rests on deterministic
 * facts only: the limit the Job actually carries, a kill never earlier than
 * that limit, and the driver probe run surviving well past 8 s. The upper
 * bound on the CPU at the kill is a generous sanity bound, not the
 * discriminator.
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
/**
 * Upper bound for the Job's periodic time-limit check, with margin over the
 * largest latency observed on this machine (6.9 s). Only a sanity bound.
 */
const JOB_LIMIT_CHECK_LATENCY_BOUND_SECONDS = 10;
const SPIN = [
  "import ctypes, os, sys",
  "from ctypes import wintypes",
  "class BasicLimits(ctypes.Structure):",
  "    _fields_ = [('PerProcessUserTimeLimit', ctypes.c_int64), ('PerJobUserTimeLimit', ctypes.c_int64),",
  "                ('LimitFlags', wintypes.DWORD), ('MinimumWorkingSetSize', ctypes.c_size_t),",
  "                ('MaximumWorkingSetSize', ctypes.c_size_t), ('ActiveProcessLimit', wintypes.DWORD),",
  "                ('Affinity', ctypes.c_size_t), ('PriorityClass', wintypes.DWORD), ('SchedulingClass', wintypes.DWORD)]",
  "limits = BasicLimits()",
  "kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)",
  "# JobObjectBasicLimitInformation = 2; a NULL handle means the Job of this process.",
  "if kernel32.QueryInformationJobObject(None, 2, ctypes.byref(limits), ctypes.sizeof(limits), None):",
  "    sys.stdout.write('job-limit %d %d\\n' % (limits.PerProcessUserTimeLimit, limits.LimitFlags))",
  "else:",
  "    sys.stdout.write('job-limit-error %d\\n' % ctypes.get_last_error())",
  "sys.stdout.flush()",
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
  const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  const jobLimit = /^job-limit (\d+) (\d+)$/.exec(lines[0] ?? "");
  // PerProcessUserTimeLimit is in 100 ns units; only meaningful with JOB_OBJECT_LIMIT_PROCESS_TIME (0x2).
  const jobLimitSeconds = jobLimit && (Number(jobLimit[2]) & 0x2) !== 0 ? Number(jobLimit[1]) / 10_000_000 : null;
  const reports = lines.slice(1).map(Number);
  const lastUserCpuSeconds = reports.at(-1) ?? 0;
  // Recorded for the review report (Job limit, measured CPU at the kill, exit status).
  console.info(`[host cpu budget] mode=${cpuBudget ?? "default"} status=${result.status} ` +
    `jobLimitLine=${lines[0] ?? ""} jobLimit=${jobLimitSeconds}s ` +
    `lastUserCpu=${lastUserCpuSeconds.toFixed(3)}s wall=${((Date.now() - started) / 1000).toFixed(1)}s`);
  return { result, jobLimitSeconds, lastUserCpuSeconds, wallMs: Date.now() - started };
}

describe.skipIf(process.platform !== "win32")("Windows sandbox host CPU budget per run mode", () => {
  it("ends a spinning driver probe candidate by the 15 s CPU limit, not the wall clock", () => {
    const { result, jobLimitSeconds, lastUserCpuSeconds, wallMs } = spinUnderHost("driver-probe");
    expect({ error: result.error?.message, signal: result.signal, stderr: result.stderr }).toEqual({
      error: undefined,
      signal: null,
      stderr: "",
    });
    // The Job this candidate runs in carries the 15 s limit.
    expect(jobLimitSeconds).toBe(15);
    // Job time-limit kill, not the host's wall-clock exit 124.
    expect(result.status).toBe(STATUS_QUOTA_EXCEEDED);
    // A Job never ends a process before its limit. Reports come every 0.25 s
    // of CPU, so the candidate survived well past 8 s: at least 15 s.
    expect(lastUserCpuSeconds).toBeGreaterThanOrEqual(14.75);
    expect(lastUserCpuSeconds).toBeLessThanOrEqual(15 + JOB_LIMIT_CHECK_LATENCY_BOUND_SECONDS);
    expect(wallMs).toBeLessThan(31_000);
  }, 240_000);

  it("keeps the 8 s CPU limit for capability inspection (default and explicit mode)", () => {
    for (const mode of [null, "capability-inspection"] as const) {
      const { result, jobLimitSeconds, lastUserCpuSeconds } = spinUnderHost(mode);
      // The Job this candidate runs in carries the 8 s limit, not 15 s.
      expect(jobLimitSeconds).toBe(8);
      // Ended by that limit (not the 30 s wall clock), never before it.
      expect(result.status).toBe(STATUS_QUOTA_EXCEEDED);
      expect(lastUserCpuSeconds).toBeGreaterThanOrEqual(7.75);
      expect(lastUserCpuSeconds).toBeLessThanOrEqual(8 + JOB_LIMIT_CHECK_LATENCY_BOUND_SECONDS);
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
