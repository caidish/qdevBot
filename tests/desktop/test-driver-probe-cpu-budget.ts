/**
 * S06 with real CPU-bound candidates through the production driver probe
 * runners (DesktopWindowsDriverProbeSandbox / DesktopMacOSDriverProbeSandbox):
 * the CPU limit, not only the wall clock, ends a spinning candidate, and the
 * researcher sees the same outcome as a wall-clock kill, "probe timed out"
 * (driver-probe-timeout). The macOS cases run on a Mac only.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { DesktopRuntimeFingerprint } from "../../src/desktop/contract.js";
import {
  DesktopDriverProbeSandboxError,
  DesktopMacOSDriverProbeSandbox,
  DesktopWindowsDriverProbeSandbox,
  type DesktopDriverProbeInput,
} from "../../src/desktop/macos-driver-probe-sandbox.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import { suiteEnvironment } from "./suite-python.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function runtimeFingerprint(): Omit<DesktopRuntimeFingerprint, "createdAt"> {
  const service = new DesktopRuntimeEnvironmentService({ configDirectory: tempRoot("qdevbot-probe-cpu-runtime-") });
  const selected = suiteEnvironment();
  service.select(selected.kind, selected.path);
  const { createdAt: _createdAt, ...runtime } = service.fingerprint(["qcodes==0.56.0"]);
  return runtime;
}

function driverInput(
  runtime: Omit<DesktopRuntimeFingerprint, "createdAt">,
  moduleName: string,
  source: string,
): DesktopDriverProbeInput {
  const sourceSha256 = createHash("sha256").update(source).digest("hex");
  return {
    runtimeFingerprint: runtime,
    driver: {
      driverRevisionId: createHash("sha256").update(`driver\0${sourceSha256}`).digest("hex"),
      sourceSha256,
      moduleName,
      className: "ProbeInstrument",
      source,
    },
  };
}

/** Pure user-mode spin at import: only a CPU or wall-clock limit can end it. */
const SPINNING_DRIVER = "class ProbeInstrument:\n    pass\nwhile True:\n    pass\n";

/**
 * A real QCoDeS driver whose import keeps the CPU busy until the process has
 * used 10 s of user CPU in total (interpreter start and the qcodes import
 * included): more than the old budgets (Windows 8 s, macOS 5 s), less than the
 * 15 s budget, well inside the 20 s default wall clock.
 */
const HEAVY_IMPORT_CPU_SECONDS = 10;
const HEAVY_IMPORT_DRIVER = [
  "import os",
  "from qcodes.instrument import Instrument",
  "class ProbeInstrument(Instrument):",
  "    pass",
  "_spin = 0",
  `while os.times().user < ${HEAVY_IMPORT_CPU_SECONDS}.0:`,
  "    for _ in range(100000):",
  "        _spin += 1",
  "",
].join("\n");

async function expectHeavyImportCompletes(
  provider: DesktopMacOSDriverProbeSandbox,
  runtime: Omit<DesktopRuntimeFingerprint, "createdAt">,
): Promise<void> {
  // Production defaults: 15 s CPU, 20 s wall clock.
  expect(provider.limits).toEqual({ cpuSeconds: 15, timeoutMs: 20_000 });
  await provider.selfTest(runtime);
  const result = await provider.probeDriver(driverInput(runtime, "probe_cpu_heavy_import", HEAVY_IMPORT_DRIVER));
  console.info(`[probe cpu budget] ${process.platform} heavy import durationMs=${result.durationMs}`);
  expect(result).toMatchObject({
    status: "observed",
    staticInspection: "verified",
    sandboxObservation: "clean-exit",
    userDriverCodeExecuted: true,
  });
  // It really used about 10 s of CPU (wall time is at least CPU time).
  expect(result.durationMs).toBeGreaterThanOrEqual((HEAVY_IMPORT_CPU_SECONDS - 0.5) * 1000);
}

function cpuLimitTimeout(error: unknown): boolean {
  expect(error).toBeInstanceOf(DesktopDriverProbeSandboxError);
  const sandboxError = error as DesktopDriverProbeSandboxError;
  console.info(`[probe cpu budget] code=${sandboxError.code} diagnostic=${sandboxError.diagnostic} phase=${sandboxError.phase}`);
  expect(sandboxError.code).toBe("driver-probe-timeout");
  expect(sandboxError.diagnostic).toBe("cpu-limit");
  expect(sandboxError.phase).toBe("candidate-execution");
  return true;
}

describe.skipIf(process.platform !== "win32")("Windows driver probe: CPU-bound candidates", () => {
  it("ends a spinning candidate by the 15 s CPU limit and reports it as a probe timeout", async () => {
    const runtime = runtimeFingerprint();
    // Wall clock raised to the host maximum so only the CPU limit can fire
    // (the Job object checks its time limit periodically, so the kill lands
    // between 15 s and about 22 s of CPU).
    const provider = new DesktopWindowsDriverProbeSandbox({
      storagePath: tempRoot("qdevbot-probe-cpu-win-"),
      limits: { timeoutMs: 30_000 },
    });
    await provider.selfTest(runtime);
    const started = Date.now();
    await expect(provider.probeDriver(driverInput(runtime, "probe_cpu_spin", SPINNING_DRIVER)))
      .rejects.toSatisfy(cpuLimitTimeout);
    const elapsedMs = Date.now() - started;
    console.info(`[probe cpu budget] windows spin elapsed=${(elapsedMs / 1000).toFixed(1)}s`);
    // 8 s (the old Windows budget) plus the Job's check latency stays below
    // 15 s; the 15 s budget cannot end the candidate earlier than this.
    expect(elapsedMs).toBeGreaterThanOrEqual(15_000);
    expect(elapsedMs).toBeLessThan(30_000);
  }, 240_000);

  it("lets a driver whose import uses about 10 s of CPU complete under the default limits", async () => {
    const runtime = runtimeFingerprint();
    await expectHeavyImportCompletes(
      new DesktopWindowsDriverProbeSandbox({ storagePath: tempRoot("qdevbot-probe-cpu-win-heavy-") }),
      runtime,
    );
  }, 240_000);
});

describe.skipIf(process.platform !== "darwin")("macOS driver probe: CPU-bound candidates", () => {
  it("ends a spinning candidate by the 15 s RLIMIT_CPU (SIGXCPU) and reports it as a probe timeout", async () => {
    const runtime = runtimeFingerprint();
    const provider = new DesktopMacOSDriverProbeSandbox({
      storagePath: tempRoot("qdevbot-probe-cpu-mac-"),
      limits: { timeoutMs: 40_000 },
    });
    await provider.selfTest(runtime);
    const started = Date.now();
    await expect(provider.probeDriver(driverInput(runtime, "probe_cpu_spin", SPINNING_DRIVER)))
      .rejects.toSatisfy(cpuLimitTimeout);
    const elapsedMs = Date.now() - started;
    console.info(`[probe cpu budget] macos spin elapsed=${(elapsedMs / 1000).toFixed(1)}s`);
    expect(elapsedMs).toBeGreaterThanOrEqual(14_000);
    expect(elapsedMs).toBeLessThan(40_000);
  }, 240_000);

  it("lets a driver whose import uses about 10 s of CPU complete under the default limits", async () => {
    const runtime = runtimeFingerprint();
    await expectHeavyImportCompletes(
      new DesktopMacOSDriverProbeSandbox({ storagePath: tempRoot("qdevbot-probe-cpu-mac-heavy-") }),
      runtime,
    );
  }, 240_000);
});
