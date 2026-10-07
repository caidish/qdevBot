import type {
  DesktopInstalledPackageDriverAuthority,
  DesktopRuntimeFingerprint,
} from "./contract.js";
import type { DesktopManagedRuntimeService } from "./managed-runtime-service.js";
import type { DesktopRuntimeEnvironmentService } from "./runtime-environment-service.js";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Return an older managed Python only after re-attesting the complete frozen
 * runtime and every installed-package authority against its retained bytes. */
export function resolveFrozenPackageRuntime(input: {
  authorities: DesktopInstalledPackageDriverAuthority[];
  dependencies: string[];
  expectedRuntime: Omit<DesktopRuntimeFingerprint, "createdAt"> & { createdAt?: string };
  managedRuntimeService: Pick<DesktopManagedRuntimeService, "findRetainedPython">;
  runtimeEnvironmentService: Pick<
    DesktopRuntimeEnvironmentService,
    "fingerprintRetainedManagedRelease" | "fingerprintRecordedEnvironment"
  >;
}): { environmentPath: string; pythonPath: string } | null {
  if (input.authorities.length === 0) return null;
  const first = input.authorities[0]!;
  if (
    first.runtimeFingerprintHash !== input.expectedRuntime.fingerprintHash
    || input.authorities.some((authority) => (
      authority.runtimeFingerprintHash !== first.runtimeFingerprintHash
      || authority.pythonExecutableRealPath !== first.pythonExecutableRealPath
      || authority.pythonExecutableSha256 !== first.pythonExecutableSha256
    ))
  ) return null;
  try {
    const dependencies = [...new Set(input.dependencies)].sort();
    const retained = input.expectedRuntime.environment.kind === "managed"
      ? input.managedRuntimeService.findRetainedPython({
          executableRealPath: first.pythonExecutableRealPath,
          executableSha256: first.pythonExecutableSha256,
        })
      : null;
    if (input.expectedRuntime.environment.kind === "managed" && !retained) return null;
    const current = retained
      ? input.runtimeEnvironmentService.fingerprintRetainedManagedRelease(
          retained.releasePath,
          dependencies,
          input.expectedRuntime.environment,
        )
      : input.runtimeEnvironmentService.fingerprintRecordedEnvironment(
          input.expectedRuntime.environment,
          dependencies,
        );
    if (current.fingerprintHash !== input.expectedRuntime.fingerprintHash) return null;
    for (const authority of input.authorities) {
      const artifact = current.packageArtifacts[authority.distribution];
      if (
        !artifact
        || artifact.version !== authority.version
        || canonicalJson(artifact) !== canonicalJson(authority.packageArtifact)
      ) return null;
    }
    return {
      environmentPath: retained?.releasePath ?? input.expectedRuntime.environment.path,
      pythonPath: retained?.pythonPath ?? input.expectedRuntime.environment.pythonPath,
    };
  } catch {
    return null;
  }
}
