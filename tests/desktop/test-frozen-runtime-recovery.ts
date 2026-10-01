import { describe, expect, it, vi } from "vitest";
import type {
  DesktopInstalledPackageDriverAuthority,
  DesktopRuntimeFingerprint,
} from "../../src/desktop/contract.js";
import { resolveFrozenPackageRuntime } from "../../src/desktop/frozen-runtime-recovery.js";

const artifact = {
  version: "1.2.3",
  metadataSha256: "1".repeat(64),
  recordSha256: "2".repeat(64),
  installedFilesSha256: "3".repeat(64),
  recordVerified: true as const,
  editable: false,
};

function authority(): DesktopInstalledPackageDriverAuthority {
  return {
    schemaVersion: "qdevbot.installed-package-driver/1",
    importedDriverType: "vendor.driver.Device",
    distribution: "vendor-driver",
    version: artifact.version,
    moduleName: "vendor.driver",
    className: "Device",
    moduleRelativePath: "vendor/driver.py",
    moduleSourceSha256: "4".repeat(64),
    moduleSourceSize: 100,
    staticScanPolicyRevision: "qdevbot.driver-static-scan/2",
    staticScanSha256: "5".repeat(64),
    staticScan: { imports: [], findings: [], requiresManualReview: false },
    runtimeFingerprintHash: "a".repeat(64),
    pythonExecutableRealPath: "/runtime/releases/old/python/bin/python3.12",
    pythonExecutableSha256: "6".repeat(64),
    packageArtifact: artifact,
  };
}

function runtime(): DesktopRuntimeFingerprint {
  return {
    schemaVersion: "qdevbot.runtime-fingerprint/1",
    fingerprintHash: "a".repeat(64),
    environment: { kind: "managed", path: "/runtime/managed", pythonPath: "/runtime/managed/bin/python" },
    python: {
      executableRealPath: authority().pythonExecutableRealPath,
      executableSha256: authority().pythonExecutableSha256,
      prefixRealPath: "/runtime/releases/old/venv",
      basePrefixRealPath: "/runtime/releases/old/python",
      basePackagesIncluded: false,
      sitePackagesRealPaths: ["/runtime/releases/old/venv/lib/python3.12/site-packages"],
      siteStartup: { policy: "hashed-not-executed-v1", targetsAttested: false, sha256: "7".repeat(64), pthFileCount: 0, executablePthFileCount: 0 },
      version: "3.12.12",
      implementation: "CPython",
      platform: "Darwin",
      machine: "arm64",
    },
    packages: { "vendor-driver": artifact.version },
    packageArtifacts: { "vendor-driver": artifact },
    qcodesSchema: { path: "/runtime/releases/old/venv/qcodes/schema.json", sha256: "8".repeat(64) },
    dependencies: [],
    createdAt: "2026-08-01T00:00:00.000Z",
  };
}

describe("resolveFrozenPackageRuntime", () => {
  it("returns only a retained release that still exactly matches the frozen runtime and package", () => {
    const expectedRuntime = runtime();
    const findRetainedPython = vi.fn(() => ({ releasePath: "/runtime/releases/old", pythonPath: "/runtime/releases/old/bin/python" }));
    const fingerprintRetainedManagedRelease = vi.fn(() => structuredClone(expectedRuntime));
    const result = resolveFrozenPackageRuntime({
      authorities: [authority()],
      dependencies: ["vendor-driver==1.2.3"],
      expectedRuntime,
      managedRuntimeService: { findRetainedPython },
      runtimeEnvironmentService: { fingerprintRetainedManagedRelease, fingerprintRecordedEnvironment: vi.fn() },
    });
    expect(result).toEqual({ environmentPath: "/runtime/releases/old", pythonPath: "/runtime/releases/old/bin/python" });
    expect(fingerprintRetainedManagedRelease).toHaveBeenCalledWith(
      "/runtime/releases/old",
      ["vendor-driver==1.2.3"],
      expectedRuntime.environment,
    );

    const changed = structuredClone(expectedRuntime);
    changed.packageArtifacts["vendor-driver"]!.installedFilesSha256 = "9".repeat(64);
    expect(resolveFrozenPackageRuntime({
      authorities: [authority()],
      dependencies: ["vendor-driver==1.2.3"],
      expectedRuntime,
      managedRuntimeService: { findRetainedPython },
      runtimeEnvironmentService: { fingerprintRetainedManagedRelease: () => changed, fingerprintRecordedEnvironment: vi.fn() },
    })).toBeNull();
  });

  it("reuses an unchanged recorded Conda environment without consulting managed releases", () => {
    const expectedRuntime = runtime();
    expectedRuntime.environment = {
      kind: "conda",
      path: "/envs/old-driver",
      pythonPath: "/envs/old-driver/bin/python",
    };
    const findRetainedPython = vi.fn();
    const fingerprintRecordedEnvironment = vi.fn(() => structuredClone(expectedRuntime));

    expect(resolveFrozenPackageRuntime({
      authorities: [authority()],
      dependencies: ["vendor-driver==1.2.3"],
      expectedRuntime,
      managedRuntimeService: { findRetainedPython },
      runtimeEnvironmentService: {
        fingerprintRetainedManagedRelease: vi.fn(),
        fingerprintRecordedEnvironment,
      },
    })).toEqual({ environmentPath: "/envs/old-driver", pythonPath: "/envs/old-driver/bin/python" });
    expect(findRetainedPython).not.toHaveBeenCalled();
    expect(fingerprintRecordedEnvironment).toHaveBeenCalledWith(
      expectedRuntime.environment,
      ["vendor-driver==1.2.3"],
    );
  });
});
