import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { DesktopRuntimeFingerprint } from "../../src/desktop/contract.js";
import {
  DesktopDriverProbeSandboxError,
  DesktopMacOSDriverProbeSandbox,
  MACOS_DRIVER_PROBE_PROFILE,
  MACOS_DRIVER_PROBE_PROFILE_SHA256,
  MACOS_DRIVER_PROBE_WORKER,
  MACOS_DRIVER_PROBE_WORKER_SHA256,
  type DesktopPackageDriverProbeInput,
  type DesktopDriverProbeInput,
} from "../../src/desktop/macos-driver-probe-sandbox.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";
import {
  SIMULATED_STATION_DRIVER_SOURCE,
} from "../../src/desktop/simulated-station-provider.js";

const roots: string[] = [];
const isMacOS = process.platform === "darwin";
let runtime: Omit<DesktopRuntimeFingerprint, "createdAt">;

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

beforeAll(() => {
  if (!isMacOS) return;
  const pythonPath = suitePython();
  expect(existsSync(pythonPath)).toBe(true);
  const configDirectory = tempRoot("qdevbot-driver-probe-runtime-");
  const service = new DesktopRuntimeEnvironmentService({ configDirectory });
  const selected = suiteEnvironment();
  service.select(selected.kind, selected.path);
  const { createdAt: _createdAt, ...fingerprint } = service.fingerprint();
  expect(fingerprint.packages.qcodes).toBe("0.56.0");
  runtime = fingerprint;
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function sandbox(options: ConstructorParameters<typeof DesktopMacOSDriverProbeSandbox>[0] = {
  storagePath: tempRoot("qdevbot-driver-probe-sandbox-"),
}): DesktopMacOSDriverProbeSandbox {
  return new DesktopMacOSDriverProbeSandbox(options);
}

function input(source: string, overrides: Partial<DesktopDriverProbeInput["driver"]> = {}): DesktopDriverProbeInput {
  const moduleName = overrides.moduleName ?? "probe_driver";
  return {
    runtimeFingerprint: runtime,
    driver: {
      driverRevisionId: sha256(`revision\0${source}`),
      sourceSha256: sha256(source),
      moduleName,
      className: "ProbeInstrument",
      source,
      ...overrides,
    },
  };
}

function packageInput(overrides: Partial<DesktopPackageDriverProbeInput["driver"]> = {}): DesktopPackageDriverProbeInput {
  const moduleRelativePath = "qcodes/instrument_drivers/mock_instruments/__init__.py";
  const modulePath = runtime.python.sitePackagesRealPaths
    .map((root) => join(root, moduleRelativePath))
    .find((candidate) => existsSync(candidate));
  expect(modulePath).toBeDefined();
  return {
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
      ...overrides,
    },
  };
}

function expectSandboxCode(error: unknown, code: DesktopDriverProbeSandboxError["code"]): boolean {
  expect(error).toBeInstanceOf(DesktopDriverProbeSandboxError);
  expect((error as DesktopDriverProbeSandboxError).code).toBe(code);
  return true;
}

describe.skipIf(!isMacOS).sequential("DesktopMacOSDriverProbeSandbox", () => {
  it("refreshes private bundled probe assets after an application upgrade", () => {
    const storagePath = tempRoot("qdevbot-driver-probe-upgrade-");
    const profilePath = join(storagePath, "seatbelt-profile.sb");
    const workerPath = join(storagePath, "driver-probe-worker.py");
    writeFileSync(profilePath, "old profile", { mode: 0o600 });
    writeFileSync(workerPath, "old worker", { mode: 0o600 });

    sandbox({ storagePath });

    expect(readFileSync(profilePath, "utf8")).toBe(MACOS_DRIVER_PROBE_PROFILE);
    expect(readFileSync(workerPath, "utf8")).toBe(MACOS_DRIVER_PROBE_WORKER);
  });

  it("attests the real Apple sandbox and records a clean observation without claiming trusted import completion", async () => {
    const provider = sandbox();
    const attestation = await provider.selfTest(runtime);
    const probe = await provider.probeDriver(input(SIMULATED_STATION_DRIVER_SOURCE, {
      moduleName: "qdevbot_desktop_simulator",
      className: "QDevBotSimulatedInstrument",
    }));

    expect(attestation).toMatchObject({
      schemaVersion: "qdevbot.driver-probe-sandbox-attestation/1",
      providerId: "qdevbot.macos-seatbelt",
      policyRevision: "qdevbot.macos-seatbelt/1",
      sandboxExecutablePath: "/usr/bin/sandbox-exec",
    });
    expect(attestation).toMatchObject({
      sandboxExecutableSha256: sha256(readFileSync("/usr/bin/sandbox-exec")),
      profileSha256: MACOS_DRIVER_PROBE_PROFILE_SHA256,
      workerSha256: MACOS_DRIVER_PROBE_WORKER_SHA256,
      runtimeFingerprintHash: runtime.fingerprintHash,
      selfTestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(probe).toEqual(expect.objectContaining({
      driverRevisionId: sha256(`revision\0${SIMULATED_STATION_DRIVER_SOURCE}`),
      sourceSha256: sha256(SIMULATED_STATION_DRIVER_SOURCE),
      moduleName: "qdevbot_desktop_simulator",
      className: "QDevBotSimulatedInstrument",
      staticInspection: "verified",
      sandboxObservation: "clean-exit",
      status: "observed",
      userDriverCodeExecuted: true,
      trustedImportCompletion: false,
    }));
    expect(probe.failureCode).toBeUndefined();
  }, 60_000);

  it("probes the exact installed QCoDeS package module without freezing it as source", async () => {
    const exactPackage = packageInput();

    const result = await sandbox().probePackageDriver(exactPackage);

    expect(result).toEqual({
      artifactKind: "installed-package",
      driverRevisionId: exactPackage.driver.driverRevisionId,
      authoritySha256: exactPackage.driver.authoritySha256,
      moduleSourceSha256: exactPackage.driver.moduleSourceSha256,
      runtimeFingerprintHash: runtime.fingerprintHash,
      distribution: "qcodes",
      version: runtime.packages.qcodes,
      moduleName: "qcodes.instrument_drivers.mock_instruments",
      className: "MockDAC",
      staticInspection: "verified",
      sandboxObservation: "clean-exit",
      status: "observed",
      durationMs: expect.any(Number),
      userDriverCodeExecuted: true,
      trustedImportCompletion: false,
    });
  }, 60_000);

  it("rejects installed-package module or runtime drift before claiming an observation", async () => {
    const provider = sandbox();
    await expect(provider.probePackageDriver(packageInput({ moduleSourceSha256: "f".repeat(64) })))
      .rejects.toSatisfy((error: unknown) => expectSandboxCode(error, "driver-probe-protocol"));
    await expect(provider.probePackageDriver(packageInput({ runtimeFingerprintHash: "e".repeat(64) })))
      .rejects.toSatisfy((error: unknown) => expectSandboxCode(error, "driver-integrity-failed"));
  }, 60_000);

  it("lets a real driver import only after forbidden file, credential, FD, process, socket, and device attempts are denied", async () => {
    const projectEnv = join(tempRoot("qdevbot-probe-credentials-"), ".env");
    writeFileSync(projectEnv, "OPENAI_API_KEY=qdevbot-test-credential-canary\n", { mode: 0o600 });
    expect(readFileSync(projectEnv, "utf8")).toContain("qdevbot-test-credential-canary");
    const source = [
      "import errno, os, socket, subprocess",
      "from qcodes.instrument import Instrument",
      "def must_deny(action):",
      "    try:",
      "        action()",
      "    except OSError as error:",
      "        if error.errno not in (errno.EPERM, errno.EACCES): raise",
      "    else:",
      "        raise RuntimeError('sandbox operation unexpectedly succeeded')",
      `must_deny(lambda: open(${JSON.stringify(projectEnv)}, 'rb').read(1))`,
      "must_deny(lambda: open('/etc/passwd', 'rb').read(1))",
      "must_deny(lambda: open('/tmp/qdevbot-probe-forbidden-write', 'wb'))",
      "must_deny(lambda: open('/dev/tty', 'rb'))",
      "must_deny(lambda: subprocess.run(['/usr/bin/true'], check=False))",
      "must_deny(lambda: os.posix_spawn('/usr/bin/true', ['/usr/bin/true'], {}))",
      "must_deny(lambda: socket.socket(socket.AF_INET, socket.SOCK_STREAM).bind(('127.0.0.1', 0)))",
      "must_deny(lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b'x', ('127.0.0.1', 9)))",
      "must_deny(lambda: socket.socket(socket.AF_UNIX, socket.SOCK_STREAM).bind('/tmp/qdevbot-probe.sock'))",
      "assert all(name not in os.environ for name in ('OPENAI_API_KEY','OPENAI_BASE_URL','PATH','PYTHONPATH','CONDA_PREFIX','HTTP_PROXY','HTTPS_PROXY'))",
      "try:",
      "    os.fstat(3)",
      "except OSError as error:",
      "    assert error.errno == errno.EBADF",
      "else:",
      "    raise RuntimeError('inherited fd 3')",
      "class ProbeInstrument(Instrument):",
      "    pass",
      "",
    ].join("\n");

    const result = await sandbox().probeDriver(input(source));

    expect(result).toMatchObject({
      staticInspection: "verified",
      sandboxObservation: "clean-exit",
      status: "observed",
      userDriverCodeExecuted: true,
      trustedImportCompletion: false,
    });
    expect(existsSync("/tmp/qdevbot-probe-forbidden-write")).toBe(false);
    expect(existsSync("/tmp/qdevbot-probe.sock")).toBe(false);
  }, 60_000);

  it.each([
    ["exception", "from qcodes.instrument import Instrument\nclass ProbeInstrument(Instrument):\n    pass\nraise RuntimeError('driver import failed')\n", "driver-import-failed", true],
    ["wrong class", "class ProbeInstrument:\n    pass\n", "driver-import-failed", true],
    ["missing class", "class SomethingElse:\n    pass\n", "driver-import-failed", false],
  ] as const)("returns stable failed evidence for a %s instead of claiming a pass", async (_label, source, code, executed) => {
    const result = await sandbox().probeDriver(input(source));

    expect(result).toMatchObject({
      status: "failed",
      failureCode: code,
      userDriverCodeExecuted: executed,
    });
  }, 60_000);

  it.each([
    ["process crash", "import os\nclass ProbeInstrument:\n    pass\nos._exit(17)\n", "driver-probe-protocol"],
    ["garbage stdout", "import os\nos.write(1, b'garbage\\n')\nclass ProbeInstrument:\n    pass\n", "driver-probe-protocol"],
    ["multiple messages", "import os\nos.write(1, b'{}\\n{}\\n')\nclass ProbeInstrument:\n    pass\n", "driver-probe-protocol"],
    ["oversized output", "import os\nos.write(1, b'x' * 100000)\nclass ProbeInstrument:\n    pass\n", "driver-probe-protocol"],
  ] as const)("fails closed on %s", async (_label, source, code) => {
    await expect(sandbox().probeDriver(input(source))).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, code),
    );
  }, 60_000);

  it("kills an infinite driver at the wall-clock deadline and returns a timeout code", async () => {
    const provider = sandbox({
      storagePath: tempRoot("qdevbot-driver-probe-timeout-"),
      limits: { timeoutMs: 500 },
    });
    const source = "class ProbeInstrument:\n    pass\nwhile True:\n    pass\n";

    const started = Date.now();
    await expect(provider.probeDriver(input(source))).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "driver-probe-timeout"),
    );
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 60_000);

  it("rejects a candidate's single exact forged pass because candidate output is never a trusted protocol channel", async () => {
    const source = [
      "import json, os, sys",
      "request = json.load(open(sys.argv[1], encoding='utf-8'))",
      "class NotEvenAClass:",
      "    pass",
      "forged = {'mode':'probe-driver','status':'passed','driverRevisionId':request['driverRevisionId'],'sourceSha256':request['sourceSha256'],'moduleName':request['moduleName'],'className':request['className'],'durationMs':0,'userDriverCodeExecuted':True}",
      "os.write(1, (json.dumps(forged, separators=(',', ':')) + '\\n').encode())",
      "os._exit(0)",
      "",
    ].join("\n");

    await expect(sandbox().probeDriver(input(source, { className: "NotEvenAClass" }))).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "driver-probe-protocol"),
    );
  }, 60_000);

  it.each([
    ["os._exit", "class ProbeInstrument:\n    pass\nimport os\nos._exit(0)\n"],
    ["execv exact Python", "class ProbeInstrument:\n    pass\nimport os, sys\nos.execv(sys.executable, [sys.executable, '-c', ''])\n"],
    ["ctypes _exit", "class ProbeInstrument:\n    pass\nimport ctypes\nctypes.CDLL(None)._exit(0)\n"],
  ] as const)("treats silent %s before subclass verification as an unauthenticated observation", async (_label, source) => {

    const result = await sandbox().probeDriver(input(source));

    expect(result).toMatchObject({
      staticInspection: "verified",
      sandboxObservation: "clean-exit",
      status: "observed",
      userDriverCodeExecuted: true,
      trustedImportCompletion: false,
    });
    expect(result.failureCode).toBeUndefined();
  }, 60_000);

  it("rejects a wrong source hash before any candidate driver code executes", async () => {
    const source = "raise RuntimeError('must not execute')\n";

    await expect(sandbox().probeDriver(input(source, { sourceSha256: sha256("other bytes") }))).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "driver-integrity-failed"),
    );
  }, 60_000);

  it("rejects a symlinked site-packages authority before candidate execution", async () => {
    const root = tempRoot("qdevbot-driver-probe-linked-runtime-");
    const linkedPackages = join(root, "site-packages");
    symlinkSync(runtime.python.sitePackagesRealPaths[0]!, linkedPackages);
    const changedRuntime = {
      ...runtime,
      python: {
        ...runtime.python,
        sitePackagesRealPaths: [linkedPackages],
      },
    };
    const provider = sandbox({ storagePath: join(root, "sandbox") });

    await expect(provider.probeDriver({
      ...input(SIMULATED_STATION_DRIVER_SOURCE, {
        moduleName: "qdevbot_desktop_simulator",
        className: "QDevBotSimulatedInstrument",
      }),
      runtimeFingerprint: changedRuntime,
    })).rejects.toSatisfy((error: unknown) => expectSandboxCode(error, "driver-integrity-failed"));
  });

  it("accepts the verified managed-runtime launcher layout", async () => {
    const root = realpathSync(tempRoot("qdevbot-driver-probe-managed-runtime-"));
    const pythonVersion = runtime.python.version;
    const pythonName = `python${pythonVersion.split(".").slice(0, 2).join(".")}`;
    const launcher = "#!/bin/sh\nRUNTIME_ROOT=$(CDPATH= cd -- \"$(dirname -- \"$0\")/..\" && pwd -P)\nexec \"$RUNTIME_ROOT/venv/bin/python\" \"$@\"\n";
    const basePython = join(root, "python", "bin", pythonName);
    const venvPython = join(root, "venv", "bin", "python");
    const sitePackages = join(root, "venv", "lib", pythonName, "site-packages");
    mkdirSync(join(root, "bin"), { recursive: true });
    mkdirSync(dirname(basePython), { recursive: true });
    mkdirSync(dirname(venvPython), { recursive: true });
    mkdirSync(sitePackages, { recursive: true });
    writeFileSync(join(root, "bin", "python"), launcher, { encoding: "utf8", mode: 0o755 });
    writeFileSync(join(root, "venv", "pyvenv.cfg"), `home = ${join(root, "python")}\nversion = ${pythonVersion}\nrelocatable = true\n`, "utf8");
    copyFileSync(runtime.python.executableRealPath, basePython);
    symlinkSync(`../../python/bin/${pythonName}`, venvPython);
    const managedRuntime = {
      ...runtime,
      environment: { kind: "managed" as const, path: root, pythonPath: join(root, "bin", "python") },
      python: {
        ...runtime.python,
        executableRealPath: basePython,
        executableSha256: sha256(readFileSync(basePython)),
        prefixRealPath: join(root, "venv"),
        basePrefixRealPath: join(root, "python"),
        sitePackagesRealPaths: [sitePackages],
      },
    };
    const provider = sandbox({ storagePath: join(root, "sandbox"), platform: "linux" });

    await expect(provider.selfTest(managedRuntime)).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "sandbox-unavailable"),
    );
  });

  it.each([
    ["non-macOS platform", { platform: "linux" as NodeJS.Platform }],
    ["non-system sandbox path", { sandboxExecutablePath: "/missing/sandbox-exec" }],
  ])("fails closed when the sandbox provider has a %s", async (_label, overrides) => {
    const provider = sandbox({
      storagePath: tempRoot("qdevbot-driver-probe-unavailable-"),
      ...overrides,
    });

    await expect(provider.selfTest(runtime)).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "sandbox-unavailable"),
    );
  });

  it("rejects profile and worker tampering even after a successful cached self-test", async () => {
    const storagePath = tempRoot("qdevbot-driver-probe-tamper-");
    const provider = sandbox({ storagePath });
    await provider.selfTest(runtime);

    writeFileSync(join(storagePath, "driver-probe-worker.py"), `${MACOS_DRIVER_PROBE_WORKER}\n# tampered\n`, "utf8");

    await expect(provider.probeDriver(input(SIMULATED_STATION_DRIVER_SOURCE, {
      moduleName: "qdevbot_desktop_simulator",
      className: "QDevBotSimulatedInstrument",
    }))).rejects.toSatisfy((error: unknown) => expectSandboxCode(error, "sandbox-attestation-failed"));
  }, 60_000);

  it.each(["symlink", "hardlink"] as const)("rejects a %s sandbox profile before execution", async (kind) => {
    const root = tempRoot("qdevbot-driver-probe-linked-profile-");
    const sourcePath = join(root, "source.sb");
    const profilePath = join(root, "profile.sb");
    writeFileSync(sourcePath, MACOS_DRIVER_PROBE_PROFILE, { encoding: "utf8", mode: 0o600 });
    if (kind === "symlink") symlinkSync(sourcePath, profilePath);
    else linkSync(sourcePath, profilePath);
    const provider = sandbox({
      storagePath: join(root, "storage"),
      sandboxProfilePath: profilePath,
      expectedProfileSha256: sha256(MACOS_DRIVER_PROBE_PROFILE),
    });

    await expect(provider.selfTest(runtime)).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "sandbox-attestation-failed"),
    );
  });

  it.each(["symlink", "hardlink"] as const)("rejects a %s trusted worker asset before execution", async (kind) => {
    const root = tempRoot("qdevbot-driver-probe-linked-worker-");
    const sourcePath = join(root, "source.py");
    const workerPath = join(root, "worker.py");
    writeFileSync(sourcePath, MACOS_DRIVER_PROBE_WORKER, { encoding: "utf8", mode: 0o600 });
    if (kind === "symlink") symlinkSync(sourcePath, workerPath);
    else linkSync(sourcePath, workerPath);
    const provider = sandbox({
      storagePath: join(root, "storage"),
      workerPath,
      expectedWorkerSha256: MACOS_DRIVER_PROBE_WORKER_SHA256,
    });

    await expect(provider.selfTest(runtime)).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "sandbox-attestation-failed"),
    );
  });

  it("enforces the configured source-size boundary before candidate execution", async () => {
    const maxSourceBytes = 2_048;
    const provider = sandbox({
      storagePath: tempRoot("qdevbot-driver-probe-size-boundary-"),
      limits: { maxSourceBytes },
    });
    const base = "from qcodes.instrument import Instrument\nclass ProbeInstrument(Instrument):\n    pass\n#";
    const exact = `${base}${"x".repeat(maxSourceBytes - Buffer.byteLength(base))}`;
    expect(Buffer.byteLength(exact)).toBe(maxSourceBytes);

    await expect(provider.probeDriver(input(exact))).resolves.toMatchObject({
      status: "observed",
      trustedImportCompletion: false,
    });
    await expect(provider.probeDriver(input(`${exact}x`))).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "driver-integrity-failed"),
    );
  }, 60_000);

  it("detects an allow-network policy substitution through the negative-oracle self-test", async () => {
    const root = tempRoot("qdevbot-driver-probe-weak-profile-");
    const profilePath = join(root, "weak.sb");
    const weakProfile = MACOS_DRIVER_PROBE_PROFILE.replace("(deny network*)", "(allow network*)");
    writeFileSync(profilePath, weakProfile, { encoding: "utf8", mode: 0o600 });
    chmodSync(profilePath, 0o600);
    const provider = sandbox({
      storagePath: join(root, "storage"),
      sandboxProfilePath: profilePath,
      expectedProfileSha256: sha256(weakProfile),
    });

    await expect(provider.selfTest(runtime)).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "sandbox-self-test-failed"),
    );
  }, 60_000);

  it("detects an allow-IOKit policy substitution through the negative-oracle self-test", async () => {
    const root = tempRoot("qdevbot-driver-probe-weak-iokit-");
    const profilePath = join(root, "weak.sb");
    const weakProfile = MACOS_DRIVER_PROBE_PROFILE.replace("(deny iokit*)", "(allow iokit*)");
    writeFileSync(profilePath, weakProfile, { encoding: "utf8", mode: 0o600 });
    chmodSync(profilePath, 0o600);
    const provider = sandbox({
      storagePath: join(root, "storage"),
      sandboxProfilePath: profilePath,
      expectedProfileSha256: sha256(weakProfile),
    });

    await expect(provider.selfTest(runtime)).rejects.toSatisfy(
      (error: unknown) => expectSandboxCode(error, "sandbox-self-test-failed"),
    );
  }, 60_000);
});
