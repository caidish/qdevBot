/**
 * The Windows sandbox policy text is what Desktop attests (its SHA-256 is the
 * driver probe profile hash and the capability sandbox policy hash), so it
 * must describe the host truthfully. Revision /4 states the per-mode Job CPU
 * budget; the numbers are read from the host source, not repeated here, and
 * the built host must report the same revision.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DRIVER_PROBE_CPU_SECONDS } from "../../src/desktop/macos-driver-probe-sandbox.js";
import {
  attestSandboxExecutable,
  CAPABILITY_WORKER,
  WINDOWS_SANDBOX_POLICY,
  WINDOWS_SANDBOX_POLICY_REVISION,
} from "../../src/desktop/station-driver-capability-service.js";

const HOST_SOURCE = resolve("desktop/native/windows-sandbox-host.cs");
const HOST = resolve("dist/desktop/qdevbot-windows-sandbox-host.exe");

function hostConstant(name: string): number {
  const match = new RegExp(`private const long ${name} = (\\d+);`).exec(readFileSync(HOST_SOURCE, "utf8"));
  expect(match, name).not.toBeNull();
  return Number(match![1]);
}

describe("Windows sandbox policy attestation", () => {
  it("is revision /4 and states the host's per-mode Job CPU budget", () => {
    expect(WINDOWS_SANDBOX_POLICY_REVISION).toBe("qdevbot.windows-appcontainer-job/4");
    const lines = WINDOWS_SANDBOX_POLICY.split("\n");
    expect(lines[0]).toBe(WINDOWS_SANDBOX_POLICY_REVISION);
    const cpuLines = lines.filter((line) => line.startsWith("job-process-cpu-seconds:"));
    expect(cpuLines).toEqual([
      `job-process-cpu-seconds:capability-inspection=${hostConstant("CapabilityInspectionCpuSeconds")},` +
        `driver-probe=${hostConstant("DriverProbeCpuSeconds")}`,
    ]);
    expect(cpuLines[0]).toBe("job-process-cpu-seconds:capability-inspection=8,driver-probe=15");
    // Same budgets as macOS: capability worker RLIMIT_CPU 8 s, driver probe 15 s.
    expect(CAPABILITY_WORKER).toContain("resource.setrlimit(resource.RLIMIT_CPU, (8, 8))");
    expect(hostConstant("DriverProbeCpuSeconds")).toBe(DRIVER_PROBE_CPU_SECONDS);
  });

  it("uses the same revision in the host self-test, its build script, and the release signing check", () => {
    const quoted = `\\"policyRevision\\":\\"${WINDOWS_SANDBOX_POLICY_REVISION}\\"`;
    expect(readFileSync(HOST_SOURCE, "utf8")).toContain(quoted);
    expect(readFileSync(resolve("desktop/native/build-windows-sandbox-host.mjs"), "utf8"))
      .toContain(`const POLICY_REVISION = "${WINDOWS_SANDBOX_POLICY_REVISION}";`);
    expect(readFileSync(resolve("desktop/shell/windows-authenticode.mjs"), "utf8"))
      .toContain(`const WINDOWS_SANDBOX_HOST_POLICY = "${WINDOWS_SANDBOX_POLICY_REVISION}";`);
  });

  it.skipIf(process.platform !== "win32")("attests the rebuilt host: build evidence and self-test report /4", () => {
    const evidence = JSON.parse(readFileSync(`${HOST}.attestation.json`, "utf8")) as Record<string, unknown>;
    expect(evidence).toMatchObject({
      policyRevision: WINDOWS_SANDBOX_POLICY_REVISION,
      sourceSha256: createHash("sha256").update(readFileSync(HOST_SOURCE)).digest("hex"),
      executableSha256: createHash("sha256").update(readFileSync(HOST)).digest("hex"),
    });
    const selfTest = spawnSync(HOST, ["--self-test"], { encoding: "utf8", timeout: 30_000, windowsHide: true });
    expect(selfTest.status).toBe(0);
    expect(JSON.parse(selfTest.stdout.trim())).toMatchObject({ policyRevision: WINDOWS_SANDBOX_POLICY_REVISION });
    expect(attestSandboxExecutable(HOST).policySha256)
      .toBe(createHash("sha256").update(WINDOWS_SANDBOX_POLICY).digest("hex"));
  });
});
