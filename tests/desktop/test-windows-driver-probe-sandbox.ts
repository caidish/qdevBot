import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DesktopRuntimeFingerprint } from "../../src/desktop/contract.js";
import {
  DesktopWindowsDriverProbeSandbox,
  MACOS_DRIVER_PROBE_WORKER_SHA256,
} from "../../src/desktop/macos-driver-probe-sandbox.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import {
  defaultSandboxExecutable,
  WINDOWS_SANDBOX_POLICY,
} from "../../src/desktop/station-driver-capability-service.js";
import { SIMULATED_STATION_DRIVER_SOURCE } from "../../src/desktop/simulated-station-provider.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";

const roots: string[] = [];
let runtime: Omit<DesktopRuntimeFingerprint, "createdAt">;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

beforeAll(() => {
  expect(existsSync(suitePython())).toBe(true);
  expect(existsSync(defaultSandboxExecutable())).toBe(true);
  const service = new DesktopRuntimeEnvironmentService({
    configDirectory: tempRoot("qdevbot-windows-driver-probe-runtime-"),
  });
  const selected = suiteEnvironment();
  service.select(selected.kind, selected.path);
  const { createdAt: _createdAt, ...fingerprint } = service.fingerprint(["qcodes==0.56.0"]);
  expect(fingerprint.packages.qcodes).toBe("0.56.0");
  runtime = fingerprint;
}, 180_000);

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function sandbox(): DesktopWindowsDriverProbeSandbox {
  return new DesktopWindowsDriverProbeSandbox({
    storagePath: tempRoot("qdevbot-windows-driver-probe-sandbox-"),
  });
}

describe.skipIf(process.platform !== "win32")("DesktopWindowsDriverProbeSandbox", () => {
  it("attests AppContainer containment and observes the exact reviewed source import", async () => {
    const provider = sandbox();
    const attestation = await provider.selfTest(runtime);
    const sourceSha256 = sha256(SIMULATED_STATION_DRIVER_SOURCE);
    const result = await provider.probeDriver({
      runtimeFingerprint: runtime,
      driver: {
        driverRevisionId: sha256(`driver-revision\0${sourceSha256}`),
        sourceSha256,
        moduleName: "qdevbot_desktop_simulator",
        className: "QDevBotSimulatedInstrument",
        source: SIMULATED_STATION_DRIVER_SOURCE,
      },
    });

    expect(attestation).toMatchObject({
      schemaVersion: "qdevbot.driver-probe-sandbox-attestation/1",
      providerId: "qdevbot.windows-appcontainer-job",
      policyRevision: "qdevbot.windows-appcontainer-job/4",
      sandboxExecutablePath: defaultSandboxExecutable(),
      sandboxExecutableSha256: sha256(readFileSync(defaultSandboxExecutable())),
      profileSha256: sha256(WINDOWS_SANDBOX_POLICY),
      workerSha256: MACOS_DRIVER_PROBE_WORKER_SHA256,
      runtimeFingerprintHash: runtime.fingerprintHash,
      selfTestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(result).toMatchObject({
      sourceSha256,
      staticInspection: "verified",
      sandboxObservation: "clean-exit",
      status: "observed",
      userDriverCodeExecuted: true,
      trustedImportCompletion: false,
    });
  }, 240_000);

  it("observes the exact installed QCoDeS module through the same AppContainer host", async () => {
    const moduleRelativePath = "qcodes/instrument_drivers/mock_instruments/__init__.py";
    const modulePath = runtime.python.sitePackagesRealPaths
      .map((root) => join(root, ...moduleRelativePath.split("/")))
      .find(existsSync);
    expect(modulePath).toBeDefined();

    const result = await sandbox().probePackageDriver({
      runtimeFingerprint: runtime,
      driver: {
        driverRevisionId: sha256("installed-package-driver-revision"),
        authoritySha256: sha256("installed-package-authority"),
        distribution: "qcodes",
        version: runtime.packages.qcodes!,
        moduleName: "qcodes.instrument_drivers.mock_instruments",
        className: "MockDAC",
        moduleRelativePath,
        moduleSourceSha256: sha256(readFileSync(modulePath!)),
        runtimeFingerprintHash: runtime.fingerprintHash,
      },
    });

    expect(result).toMatchObject({
      artifactKind: "installed-package",
      staticInspection: "verified",
      sandboxObservation: "clean-exit",
      status: "observed",
      userDriverCodeExecuted: true,
      trustedImportCompletion: false,
    });
  }, 240_000);
});
