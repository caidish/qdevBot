import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  DesktopMacOSDriverProbeSandbox,
  DesktopWindowsDriverProbeSandbox,
  DRIVER_PROBE_CPU_SECONDS,
  DRIVER_PROBE_WALL_CLOCK_MS,
  MACOS_DRIVER_PROBE_WORKER,
} from "../../src/desktop/macos-driver-probe-sandbox.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import { suiteEnvironment } from "./suite-python.js";

const roots: string[] = [];
const NATIVE_HOST_SOURCE = resolve("desktop/native/windows-sandbox-host.cs");
const NATIVE_HOST = resolve("dist/desktop/qdevbot-windows-sandbox-host.exe");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

describe("driver probe limits (S06: 15 s CPU, 20 s wall clock on both platforms)", () => {
  it("declares 15 s CPU and 20 s wall clock", () => {
    expect(DRIVER_PROBE_CPU_SECONDS).toBe(15);
    expect(DRIVER_PROBE_WALL_CLOCK_MS).toBe(20_000);
  });

  it("applies the CPU budget in the macOS worker and keeps the guard for a missing resource module", () => {
    expect(MACOS_DRIVER_PROBE_WORKER).toContain("resource.setrlimit(resource.RLIMIT_CPU, (15, 15))");
    expect(MACOS_DRIVER_PROBE_WORKER).toContain("try:\n    import resource\nexcept ImportError:\n    resource = None");
    expect(MACOS_DRIVER_PROBE_WORKER).toContain("def apply_limits():\n    if resource is not None:\n");
  });

  it("gives both platform runners the same default wall clock", () => {
    const darwin = new DesktopMacOSDriverProbeSandbox({ storagePath: tempRoot("qdevbot-probe-limits-darwin-"), platform: "darwin" });
    expect(darwin.limits).toEqual({ cpuSeconds: 15, timeoutMs: 20_000 });
    const windows = new DesktopWindowsDriverProbeSandbox({ storagePath: tempRoot("qdevbot-probe-limits-win32-") });
    expect(windows.limits).toEqual({ cpuSeconds: 15, timeoutMs: 20_000 });
  });

  it("gives the Windows native host the same CPU budget in its Job object, for driver probe runs only", () => {
    const source = readFileSync(NATIVE_HOST_SOURCE, "utf8");
    expect(source).toContain("private const long DriverProbeCpuSeconds = 15;");
    expect(source).toContain("private const long CapabilityInspectionCpuSeconds = 8;");
    expect(source).toContain("limits.BasicLimitInformation.PerProcessUserTimeLimit = options.CpuSeconds * 10000000L;");
    expect(source).not.toMatch(/PerProcessUserTimeLimit = (?!options\.CpuSeconds)/);
    // Behaviour on the real host: tests/desktop/test-windows-sandbox-host-cpu-budget.ts.
  });

  it.skipIf(process.platform !== "win32")("ships a native host built from the 15 s source", () => {
    const attestation = JSON.parse(readFileSync(`${NATIVE_HOST}.attestation.json`, "utf8")) as Record<string, unknown>;
    expect(attestation).toMatchObject({
      schemaVersion: 1,
      providerId: "qdevbot.windows-appcontainer-job",
      policyRevision: "qdevbot.windows-appcontainer-job/4",
      sourceSha256: createHash("sha256").update(readFileSync(NATIVE_HOST_SOURCE)).digest("hex"),
      executableSha256: createHash("sha256").update(readFileSync(NATIVE_HOST)).digest("hex"),
    });
  });

  it.skipIf(process.platform !== "win32")("ends an infinite driver at the default 20 s wall clock on Windows", async () => {
    const service = new DesktopRuntimeEnvironmentService({ configDirectory: tempRoot("qdevbot-probe-limits-runtime-") });
    const selected = suiteEnvironment();
    service.select(selected.kind, selected.path);
    const { createdAt: _createdAt, ...runtime } = service.fingerprint(["qcodes==0.56.0"]);
    const provider = new DesktopWindowsDriverProbeSandbox({ storagePath: tempRoot("qdevbot-probe-limits-sandbox-") });
    await provider.selfTest(runtime);
    // Idle, not CPU-bound: only the wall clock can end this candidate, so the
    // outcome does not race the Job object's CPU budget.
    const source = "import time\nclass ProbeInstrument:\n    pass\nwhile True:\n    time.sleep(1)\n";
    const sourceSha256 = createHash("sha256").update(source).digest("hex");

    const started = Date.now();
    await expect(provider.probeDriver({
      runtimeFingerprint: runtime,
      driver: {
        driverRevisionId: createHash("sha256").update(`driver\0${sourceSha256}`).digest("hex"),
        sourceSha256,
        moduleName: "probe_limits_driver",
        className: "ProbeInstrument",
        source,
      },
    })).rejects.toSatisfy((error: unknown) => (error as { code?: unknown }).code === "driver-probe-timeout");
    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeGreaterThanOrEqual(DRIVER_PROBE_WALL_CLOCK_MS - 500);
    expect(elapsedMs).toBeLessThan(DRIVER_PROBE_WALL_CLOCK_MS + 15_000);
  }, 240_000);
});
