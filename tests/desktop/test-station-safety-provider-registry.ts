import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  DesktopStationSafetyProviderRegistry,
  canonicalStationSafetyAuthorizationHash,
  canonicalStationSafetyAuthorityHash,
  createBundledSimulatorSafetyAuthority,
  type DesktopStationSafetyAuthorization,
  type DesktopStationSafetyAuthorizationReceipt,
  type DesktopStationSafetyProvider,
  type DesktopStationSafetyProviderAuthority,
} from "../../src/desktop/station-safety-provider-registry.js";
import {
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
} from "../../src/desktop/simulated-station-provider.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

function provider(id = "lab.safe-provider", revision = sha("provider-v1")): DesktopStationSafetyProvider {
  return {
    providerId: id,
    providerRevision: revision,
    checkHealth: vi.fn(async () => ({ healthy: true, readbacks: [] })),
    abort: vi.fn(async () => ({ operationId: "op", steps: [] })),
    finalize: vi.fn(async () => ({ operationId: "op", steps: [] })),
    readFinal: vi.fn(async () => ({ operationId: "op", readbacks: [] })),
  };
}

function customAuthority(overrides: Partial<DesktopStationSafetyProviderAuthority> = {}): DesktopStationSafetyProviderAuthority {
  return {
    schemaVersion: "qdevbot.station-safety-authority/1",
    stationId: "qdst_station-a",
    stationRevisionId: "revision-a",
    snapshotId: "snapshot-a",
    manifestSha256: sha("manifest-a"),
    stationYamlSha256: sha("yaml-a"),
    controlDescriptorSha256: sha("control-a"),
    runtimeFingerprintHash: sha("runtime-a"),
    endpointIdentitySha256: sha("local-endpoint-a"),
    credentialRef: null,
    providerId: "lab.safe-provider",
    providerRevision: sha("provider-v1"),
    providerImplementationSha256: sha("implementation-v1"),
    driverSourceSha256s: [sha("driver-source-v1")],
    healthReadbacks: [{ instrument: "dac", parameter: "voltage" }],
    identityQueries: [{ instrument: "dac", parameter: "IDN" }],
    finalReadbacks: [{ instrument: "dac", parameter: "voltage" }],
    preserveStateSupported: false,
    ...overrides,
  };
}

function authorization(authority: DesktopStationSafetyProviderAuthority): {
  authorization: DesktopStationSafetyAuthorization;
  receipt: DesktopStationSafetyAuthorizationReceipt;
} {
  const authoritySha256 = canonicalStationSafetyAuthorityHash(authority);
  const value: DesktopStationSafetyAuthorization = {
    schemaVersion: "qdevbot.station-safety-authorization/1",
    authorizationId: "auth-a",
    authoritySha256,
    stationRevisionId: authority.stationRevisionId,
    snapshotId: authority.snapshotId,
    providerId: authority.providerId,
    providerRevision: authority.providerRevision,
    manualEvidenceSha256: sha("manual-hardware-protocol"),
    authorizer: "local-user",
    confirmed: true,
    confirmedAt: "2026-07-29T00:00:00.000Z",
  };
  return {
    authorization: value,
    receipt: {
      schemaVersion: "qdevbot.station-safety-authorization-receipt/1",
      authorizationSha256: canonicalStationSafetyAuthorizationHash(value),
      authoritySha256,
      recordMac: sha("test-mac"),
    },
  };
}

describe("DesktopStationSafetyProviderRegistry", () => {
  it("resolves the bundled simulator only for its exact immutable Station assets", () => {
    const simulator = provider(SIMULATED_STATION_PROVIDER_ID, SIMULATED_STATION_PROVIDER_REVISION);
    const registry = new DesktopStationSafetyProviderRegistry();
    registry.registerBundledSimulator(simulator);
    const authority = createBundledSimulatorSafetyAuthority({
      stationId: "qdst_simulator",
      stationRevisionId: "revision-sim",
      snapshotId: "snapshot-sim",
      manifestSha256: sha("manifest-sim"),
      runtimeFingerprintHash: sha("runtime-sim"),
      endpointIdentitySha256: sha("loopback-simulator"),
    });

    expect(registry.resolve(authority)).toMatchObject({
      providerId: simulator.providerId,
      providerRevision: simulator.providerRevision,
    });
    expect(registry.resolve({ ...authority, stationYamlSha256: sha("copied-user-yaml") })).toBeNull();
    expect(registry.resolve({ ...authority, finalReadbacks: [{ instrument: "demo_gate", parameter: "other" }] })).toBeNull();
  });

  it("keeps an installed custom provider unavailable without exact Station authorization", () => {
    const implementation = provider();
    const verifyAuthorization = vi.fn(() => true);
    const registry = new DesktopStationSafetyProviderRegistry({ verifyAuthorization });
    registry.register({
      provider: implementation,
      implementationSha256: sha("implementation-v1"),
      provenance: "station-owned-reviewed-package",
    });
    const authority = customAuthority();

    expect(registry.isInstalled(authority.providerId, authority.providerRevision)).toBe(true);
    expect(registry.resolve(authority)).toBeNull();
    expect(verifyAuthorization).not.toHaveBeenCalled();

    const evidence = authorization(authority);
    expect(registry.resolve(authority, evidence)).toMatchObject({
      providerId: implementation.providerId,
      providerRevision: implementation.providerRevision,
    });
    expect(verifyAuthorization).toHaveBeenCalledWith(authority, evidence.authorization, evidence.receipt);
  });

  it("accepts an installed-package-only Station authority with no copied driver source files", () => {
    const exact = customAuthority({ driverSourceSha256s: [] });
    const evidence = authorization(exact);
    const registry = new DesktopStationSafetyProviderRegistry({
      verifyAuthorization: (authority, auth) => (
        auth.authoritySha256 === canonicalStationSafetyAuthorityHash(authority)
      ),
    });
    registry.register({
      provider: provider(),
      implementationSha256: exact.providerImplementationSha256,
      provenance: "station-owned-reviewed-package",
    });

    expect(registry.resolve(exact, evidence)).not.toBeNull();
  });

  it("reuses approval across runtime snapshots but rejects Station revision, implementation, and safety-plan drift", () => {
    const exact = customAuthority();
    const evidence = authorization(exact);
    const verifyAuthorization = vi.fn((authority: DesktopStationSafetyProviderAuthority, auth: DesktopStationSafetyAuthorization) => (
      auth.authoritySha256 === canonicalStationSafetyAuthorityHash(authority)
    ));
    const registry = new DesktopStationSafetyProviderRegistry({ verifyAuthorization });
    registry.register({
      provider: provider(),
      implementationSha256: exact.providerImplementationSha256,
      provenance: "station-owned-reviewed-package",
    });

    expect(registry.resolve(exact, evidence)).not.toBeNull();
    for (const refreshed of [
      { ...exact, snapshotId: "snapshot-b" },
      { ...exact, manifestSha256: sha("manifest-b") },
      { ...exact, runtimeFingerprintHash: sha("runtime-b") },
      { ...exact, endpointIdentitySha256: sha("remote-other") },
      { ...exact, credentialRef: "station-cred-11111111-1111-4111-8111-111111111111" },
    ]) {
      expect(registry.resolve(refreshed, evidence)).not.toBeNull();
    }
    for (const tampered of [
      { ...exact, stationId: "qdst_station-b" },
      { ...exact, stationRevisionId: "revision-b" },
      { ...exact, stationYamlSha256: sha("yaml-b") },
      { ...exact, controlDescriptorSha256: sha("control-b") },
      { ...exact, providerId: "lab.other-provider" },
      { ...exact, providerRevision: sha("provider-v2") },
      { ...exact, providerImplementationSha256: sha("swapped-code") },
      { ...exact, driverSourceSha256s: [sha("swapped-driver")] },
      { ...exact, healthReadbacks: [{ instrument: "dac", parameter: "current" }] },
      { ...exact, identityQueries: [{ instrument: "dac", parameter: "serial" }] },
      { ...exact, finalReadbacks: [{ instrument: "dac", parameter: "current" }] },
      { ...exact, preserveStateSupported: true },
    ]) {
      expect(registry.resolve(tampered, evidence)).toBeNull();
    }
  });

  it("rejects malformed registrations, duplicate tuples, and mutable provider identity", () => {
    const registry = new DesktopStationSafetyProviderRegistry({ verifyAuthorization: () => true });
    expect(() => registry.register({
      provider: provider("../escape"),
      implementationSha256: sha("implementation"),
      provenance: "station-owned-reviewed-package",
    })).toThrow(/provider ID/i);
    expect(() => registry.register({
      provider: provider(),
      implementationSha256: "not-a-hash",
      provenance: "station-owned-reviewed-package",
    })).toThrow(/implementation/i);

    const mutable = provider();
    registry.register({
      provider: mutable,
      implementationSha256: sha("implementation-v1"),
      provenance: "station-owned-reviewed-package",
    });
    expect(() => registry.register({
      provider: provider(),
      implementationSha256: sha("implementation-v1"),
      provenance: "station-owned-reviewed-package",
    })).toThrow(/already registered/i);
    (mutable as { providerRevision: string }).providerRevision = sha("mutated");
    expect(registry.resolve(customAuthority(), authorization(customAuthority()))).not.toBeNull();
  });

  it("captures an immutable provider facade so post-registration method replacement cannot alter safety dispatch", async () => {
    const originalAbort = vi.fn(async (operationId: string) => ({ operationId, steps: [] }));
    const swappedAbort = vi.fn(async (operationId: string) => ({
      operationId,
      steps: [{ stepId: "swapped", status: "failed" as const }],
    }));
    const mutable = {
      ...provider(),
      abort: originalAbort,
    };
    const exact = customAuthority();
    const evidence = authorization(exact);
    const registry = new DesktopStationSafetyProviderRegistry({ verifyAuthorization: () => true });
    registry.register({
      provider: mutable,
      implementationSha256: exact.providerImplementationSha256,
      provenance: "station-owned-reviewed-package",
    });

    mutable.abort = swappedAbort;
    (mutable as { providerRevision: string }).providerRevision = sha("swapped-identity");
    const resolved = registry.resolve(exact, evidence);
    await expect(resolved?.abort("operation-1")).resolves.toEqual({ operationId: "operation-1", steps: [] });
    expect(originalAbort).toHaveBeenCalledOnce();
    expect(swappedAbort).not.toHaveBeenCalled();
  });
});
