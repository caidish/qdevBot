import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopStationVerifiedRevisionBundle } from "../../src/desktop/station-profile-revision-service.js";
import { DesktopStationDriverConnectivityRunner } from "../../src/desktop/station-driver-connectivity-runner.js";

const roots: string[] = [];
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function write(path: string, content: string): void {
  writeFileSync(path, content, { encoding: "utf8", mode: 0o600 });
}

function fakeQcodes(root: string): string {
  const sitePackages = join(root, "site-packages");
  mkdirSync(join(sitePackages, "qcodes", "instrument"), { recursive: true });
  mkdirSync(join(sitePackages, "qcodes", "parameters"), { recursive: true });
  write(join(sitePackages, "qcodes", "__init__.py"), "__version__ = '0.56.0'\n");
  write(join(sitePackages, "qcodes", "instrument", "__init__.py"), [
    "class Instrument:",
    "    def __init__(self, name, **kwargs): self.name = name",
    "    def close(self): pass",
    "",
  ].join("\n"));
  write(join(sitePackages, "qcodes", "parameters", "__init__.py"), [
    "class ParameterBase:",
    "    gettable = False",
    "",
  ].join("\n"));
  return sitePackages;
}

function pythonExecutable(): string {
  const [lookup, name] = process.platform === "win32" ? ["where.exe", "python"] : ["/usr/bin/which", "python3"];
  return realpathSync(execFileSync(lookup, [name], { encoding: "utf8" }).split(/\r?\n/)[0]!.trim());
}

describe("DesktopStationDriverConnectivityRunner", () => {
  it("CONNECT-RUN-1 imports the exact reviewed source after a managed Runtime update and invokes the declared getter once", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-connectivity-runner-test-")));
    roots.push(root);
    const sitePackages = fakeQcodes(root);

    const source = [
      "from pathlib import Path",
      "from qcodes.instrument import Instrument",
      "from qcodes.parameters import ParameterBase",
      "class Identity(ParameterBase):",
      "    gettable = True",
      "    def __init__(self, record_path): self.record_path = record_path",
      "    def get(self):",
      "        with Path(self.record_path).open('a', encoding='utf-8', newline='') as stream: stream.write('get\\n')",
      "        return 'QDEV,TCP-METER,SN-7,1.0'",
      "class ReviewedTcpMeter(Instrument):",
      "    def __init__(self, name, record_path, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self.record_path = record_path",
      "        self.identity = Identity(record_path)",
      "    def close(self):",
      "        with Path(self.record_path).open('a', encoding='utf-8', newline='') as stream: stream.write('close\\n')",
      "        super().close()",
      "",
    ].join("\n");
    const driverRevisionId = sha256("driver");
    const sourceSha256 = sha256(source);
    const stationRevisionId = sha256("station");
    const manifestSha256 = sha256("manifest");
    const runtimeFingerprintHash = sha256("runtime");
    const recordPath = join(root, "getter-calls.txt");
    const pythonPath = pythonExecutable();
    const runtimeIdentity = {
      fingerprintHash: runtimeFingerprintHash,
      environment: { kind: "managed", path: root, pythonPath },
      python: { executableRealPath: pythonPath, sitePackagesRealPaths: [sitePackages] },
    };
    const currentRuntimeIdentity = {
      ...runtimeIdentity,
      fingerprintHash: sha256("current-managed-runtime"),
    };
    const bundle = {
      revision: { stationRevisionId, normalizedModelSha256: sha256("model") },
      manifestSha256,
      runtimeFingerprint: runtimeIdentity,
      normalizedModel: {
        schemaVersion: "qdevbot.station-yaml-builder/1",
        instruments: [{
          name: "meter",
          driverRevisionId,
          init: [{ name: "record_path", value: { kind: "string", value: recordPath } }],
          parameters: [{ path: "identity" }],
        }],
      },
      controlDescriptor: {
        schemaVersion: "qdevbot.station-control/1",
        health: { readbacks: [], identityQueries: [{ instrument: "meter", parameter: "identity" }] },
        safetyProvider: {
          providerId: "provider",
          providerRevision: sha256("provider"),
          abortSummary: "abort",
          finalizationSummary: "finalize",
          finalReadbacks: [],
          preserveStateSupported: false,
        },
      },
      drivers: [{
        binding: { driverRevisionId, sourceSha256, moduleName: "reviewed_tcp_meter", className: "ReviewedTcpMeter" },
        driverManifest: { dependencies: [], evidence: { transport: "tcp" } },
        source,
      }],
    } as unknown as DesktopStationVerifiedRevisionBundle;
    const revisionService = { getVerifiedCommittedRevisionBundle: vi.fn(() => structuredClone(bundle)) };
    const runner = new DesktopStationDriverConnectivityRunner({
      revisionService,
      runtimeEnvironmentService: {
        fingerprint: () => ({ ...structuredClone(currentRuntimeIdentity), createdAt: "2026-08-06T00:00:00.000Z" }),
        isPackagedManagedRuntime: () => true,
      } as never,
      ledgerPath: join(root, "operations.jsonl"),
      createOperationId: () => "00000000-0000-4000-8000-000000000077",
    });
    const authority = {
      stationId: `qdst_${stationRevisionId}`,
      stationRevisionId,
      manifestSha256,
      runtimeFingerprintHash,
      driverRevisionId,
      artifactKind: "source" as const,
      sourceSha256,
    };

    const result = await runner.query({ authority, instrumentName: "meter", parameterPath: "identity" });

    expect(result).toEqual({
      operationId: "00000000-0000-4000-8000-000000000077",
      value: "QDEV,TCP-METER,SN-7,1.0",
    });
    expect(readFileSync(recordPath, "utf8")).toBe("get\nclose\n");
    expect(revisionService.getVerifiedCommittedRevisionBundle).toHaveBeenCalledTimes(2);
    const ledger = readFileSync(join(root, "operations.jsonl"), "utf8");
    expect(ledger).toContain('"phase":"before-send"');
    expect(ledger).toContain('"phase":"committed"');
    expect(ledger).toContain('"settingCommandRequested":false');
  });

  it("CONNECT-RUN-2 executes an exact reviewed installed-package module through the same single-parameter boundary", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-package-connectivity-runner-test-")));
    roots.push(root);
    const sitePackages = fakeQcodes(root);
    const packageRoot = join(sitePackages, "reviewed_package");
    mkdirSync(packageRoot, { recursive: true });
    write(join(packageRoot, "__init__.py"), "\n");
    const source = [
      "from qcodes.instrument import Instrument",
      "from qcodes.parameters import ParameterBase",
      "class Status(ParameterBase):",
      "    gettable = True",
      "    def get(self): return 'LABVIEW-WRAPPER-READY'",
      "class ReviewedWrapper(Instrument):",
      "    def __init__(self, name, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self.status = Status()",
      "",
    ].join("\n");
    const moduleRelativePath = "reviewed_package/driver.py";
    const modulePath = join(sitePackages, moduleRelativePath);
    write(modulePath, source);
    const driverRevisionId = sha256("package-driver");
    const authoritySha256 = sha256("package-authority");
    const stationRevisionId = sha256("package-station");
    const manifestSha256 = sha256("package-manifest");
    const runtimeFingerprintHash = sha256("package-runtime");
    const pythonPath = pythonExecutable();
    const runtimeIdentity = {
      fingerprintHash: runtimeFingerprintHash,
      python: { executableRealPath: pythonPath, sitePackagesRealPaths: [sitePackages] },
    };
    const bundle = {
      revision: { stationRevisionId, normalizedModelSha256: sha256("package-model") },
      manifestSha256,
      runtimeFingerprint: runtimeIdentity,
      normalizedModel: {
        schemaVersion: "qdevbot.station-yaml-builder/1",
        instruments: [{ name: "wrapper", driverRevisionId, init: [], parameters: [{ path: "status" }] }],
      },
      controlDescriptor: {
        schemaVersion: "qdevbot.station-control/1",
        health: { readbacks: [], identityQueries: [{ instrument: "wrapper", parameter: "status" }] },
        safetyProvider: {
          providerId: "provider",
          providerRevision: sha256("provider"),
          abortSummary: "abort",
          finalizationSummary: "finalize",
          finalReadbacks: [],
          preserveStateSupported: false,
        },
      },
      drivers: [],
      packageDrivers: [{
        binding: { driverRevisionId, authoritySha256, dependencies: [] },
        driverManifest: {
          authority: {
            moduleName: "reviewed_package.driver",
            className: "ReviewedWrapper",
            moduleRelativePath,
            moduleSourceSha256: sha256(source),
            moduleSourceSize: Buffer.byteLength(source),
          },
        },
      }],
    } as unknown as DesktopStationVerifiedRevisionBundle;
    const runner = new DesktopStationDriverConnectivityRunner({
      revisionService: { getVerifiedCommittedRevisionBundle: () => structuredClone(bundle) },
      runtimeEnvironmentService: {
        fingerprint: () => ({ ...structuredClone(runtimeIdentity), createdAt: "2026-08-06T00:00:00.000Z" }),
      } as never,
      ledgerPath: join(root, "operations.jsonl"),
      createOperationId: () => "00000000-0000-4000-8000-000000000076",
    });

    await expect(runner.query({
      authority: {
        stationId: `qdst_${stationRevisionId}`,
        stationRevisionId,
        manifestSha256,
        runtimeFingerprintHash,
        driverRevisionId,
        artifactKind: "installed-package",
        authoritySha256,
      },
      instrumentName: "wrapper",
      parameterPath: "status",
    })).resolves.toEqual({
      operationId: "00000000-0000-4000-8000-000000000076",
      value: "LABVIEW-WRAPPER-READY",
    });
  });

  it("CONNECT-RUN-3 rejects a caller-supplied method-like path before loading a revision or driver", async () => {
    const revisionService = { getVerifiedCommittedRevisionBundle: vi.fn() };
    const runner = new DesktopStationDriverConnectivityRunner({
      revisionService: revisionService as never,
      runtimeEnvironmentService: { fingerprint: vi.fn() } as never,
    });
    const hash = sha256("same");
    await expect(runner.query({
      authority: {
        stationId: `qdst_${hash}`,
        stationRevisionId: hash,
        manifestSha256: hash,
        runtimeFingerprintHash: hash,
        driverRevisionId: hash,
        artifactKind: "source",
        sourceSha256: hash,
      },
      instrumentName: "meter",
      parameterPath: "identity.__call__()",
    })).rejects.toThrow(/target is invalid/i);
    expect(revisionService.getVerifiedCommittedRevisionBundle).not.toHaveBeenCalled();
  });
});
