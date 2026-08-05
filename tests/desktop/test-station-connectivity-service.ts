import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { DesktopStationVerifiedRevisionBundle } from "../../src/desktop/station-profile-revision-service.js";
import { DesktopStationConnectivityService } from "../../src/desktop/station-connectivity-service.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const stationRevisionId = sha256("station-revision");
const manifestSha256 = sha256("manifest");
const driverRevisionId = sha256("driver-revision");
const sourceSha256 = sha256("driver-source");
const runtimeFingerprintHash = sha256("runtime");
const resource = {
  kind: "visa" as const,
  resourceId: `visa-${sha256("USB0::1::INSTR").slice(0, 20)}`,
  address: "USB0::1::INSTR",
  discoveryId: "00000000-0000-4000-8000-000000000001",
};

function bundle(): DesktopStationVerifiedRevisionBundle {
  return {
    revision: { stationRevisionId },
    manifestSha256,
    runtimeFingerprint: { fingerprintHash: runtimeFingerprintHash },
    normalizedModel: {
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: [{ name: "meter", driverRevisionId, address: resource.address, init: [], parameters: [] }],
    },
    drivers: [{
      binding: {
        driverRevisionId,
        sourceSha256,
        moduleName: "reviewed_meter",
        className: "ReviewedMeter",
      },
      driverManifest: {
        driverRevisionId,
        sourceSha256,
        moduleName: "reviewed_meter",
        className: "ReviewedMeter",
        evidence: { manufacturer: "QDev", model: "Meter", transport: "visa", resource: { ...resource } },
      },
    }],
  } as unknown as DesktopStationVerifiedRevisionBundle;
}

function station() {
  return {
    stationId: `qdst_${stationRevisionId}`,
    stationRevisionId,
    stationRevisionManifestSha256: manifestSha256,
    runtimeFingerprintHash,
    executionTrustStatus: "authorized",
    promotion: { stationRevisionId, manifestSha256, runtimeFingerprintHash },
    driverExecutionAuthorization: {
      authority: {
        stationRevisionId,
        manifestSha256,
        runtimeFingerprintHash,
        drivers: [{ driverRevisionId, sourceSha256 }],
      },
    },
  } as const;
}

function setup() {
  let currentBundle = bundle();
  let currentStation = station();
  let gettable = true;
  const query = vi.fn(async () => ({
    operationId: "00000000-0000-4000-8000-000000000099",
    query: "*IDN?" as const,
    identity: "QDEV,METER,1,1.0",
  }));
  const driverQuery = vi.fn(async () => ({
    operationId: "00000000-0000-4000-8000-000000000098",
    value: "QDEV,TCP-METER,2,1.0",
  }));
  const service = new DesktopStationConnectivityService({
    revisionService: { getVerifiedCommittedRevisionBundle: () => structuredClone(currentBundle) },
    stationRegistry: { get: () => structuredClone(currentStation) as never },
    queryReviewedVisaIdentity: query,
    queryReviewedDriverParameter: driverQuery,
    sourceCapabilityStore: {
      findReviewedParameterCapability: () => ({
        inventory: { parameters: [{ path: "identity", gettable }] },
        review: { allowedParameterPaths: ["identity"] },
      }) as never,
    },
    now: () => new Date("2026-08-04T12:00:00.000Z"),
    randomTokenBytes: () => Buffer.alloc(32, 7),
  });
  return {
    service,
    query,
    driverQuery,
    setGettable: (value: boolean) => { gettable = value; },
    setBundle: (value: DesktopStationVerifiedRevisionBundle) => { currentBundle = value; },
    setStation: (value: ReturnType<typeof station>) => { currentStation = value; },
  };
}

const request = { stationId: `qdst_${stationRevisionId}`, stationRevisionId, driverRevisionId };

describe("DesktopStationConnectivityService", () => {
  it("CONNECT-1 reviews the exact immutable VISA resource without I/O, then consumes one confirmation for one fixed query", async () => {
    const { service, query } = setup();
    const review = service.review(request);

    expect(query).not.toHaveBeenCalled();
    expect(review).toMatchObject({
      authority: { ...request, manifestSha256, runtimeFingerprintHash, sourceSha256 },
      operation: { instrumentNames: ["meter"], resource, query: "*IDN?", readOnly: true },
      policy: {
        driverCodeExecuted: false,
        settingCommandAllowed: false,
        resetCommandAllowed: false,
        networkScanAllowed: false,
      },
    });

    await expect(service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: false }))
      .rejects.toThrow(/explicit confirmation/i);
    expect(query).not.toHaveBeenCalled();

    const evidence = await service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: true });
    expect(query).toHaveBeenCalledOnce();
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ resource, query: "*IDN?" }));
    expect(evidence).toMatchObject({
      authority: review.authority,
      operationId: "00000000-0000-4000-8000-000000000099",
      query: "*IDN?",
      identity: "QDEV,METER,1,1.0",
      connectivity: "reachable",
      driverCodeExecuted: false,
      deviceCommandSent: true,
      settingCommandSent: false,
      resetCommandSent: false,
      networkScanPerformed: false,
    });
    await expect(service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: true }))
      .rejects.toThrow(/used|expired/i);
    expect(query).toHaveBeenCalledOnce();
  });

  it("CONNECT-2 rejects unsupported resources and authority drift before any device I/O", async () => {
    const unsupported = setup();
    const unsupportedBundle = bundle();
    (unsupportedBundle.drivers[0]!.driverManifest as any).evidence.transport = "tcp";
    unsupported.setBundle(unsupportedBundle);
    expect(() => unsupported.service.review(request)).toThrow(/driver probe/i);
    expect(unsupported.query).not.toHaveBeenCalled();

    const drift = setup();
    const review = drift.service.review(request);
    const changed = bundle();
    changed.manifestSha256 = sha256("changed-manifest");
    drift.setBundle(changed);
    await expect(drift.service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: true }))
      .rejects.toThrow(/changed|authority/i);
    expect(drift.query).not.toHaveBeenCalled();
  });

  it("CONNECT-2b reviews one declared gettable driver parameter without I/O, then executes it once after confirmation", async () => {
    const { service, query, driverQuery, setBundle, setStation } = setup();
    const driverBundle = bundle();
    (driverBundle.drivers[0]!.driverManifest as any).evidence = {
      manufacturer: "QDev",
      model: "TCP Meter",
      transport: "tcp",
      resource: { kind: "tcp", resourceId: "tcp-reviewed", address: "127.0.0.1:9000" },
    };
    driverBundle.normalizedModel.instruments[0]!.address = "127.0.0.1";
    driverBundle.normalizedModel.instruments[0]!.port = 9000;
    driverBundle.normalizedModel.instruments[0]!.parameters = [{ path: "identity" }];
    driverBundle.controlDescriptor = {
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [{ instrument: "meter", parameter: "identity" }], identityQueries: [{ instrument: "meter", parameter: "identity" }] },
      safetyProvider: {
        providerId: "reviewed-provider",
        providerRevision: sha256("provider"),
        abortSummary: "abort",
        finalizationSummary: "finalize",
        finalReadbacks: [{ instrument: "meter", parameter: "identity" }],
        preserveStateSupported: false,
      },
    };
    (driverBundle.revision as any).normalizedModelSha256 = sha256("model");
    setBundle(driverBundle);
    const observedStation = structuredClone(station()) as any;
    observedStation.driverProbe = {
      status: "observed",
      drivers: [{ driverRevisionId, status: "observed" }],
    };
    setStation(observedStation);

    const review = service.review(request);
    expect(query).not.toHaveBeenCalled();
    expect(driverQuery).not.toHaveBeenCalled();
    expect(review).toMatchObject({
      schemaVersion: "qdevbot.station-connectivity-review/2",
      authority: { ...request, artifactKind: "source", sourceSha256, manifestSha256, runtimeFingerprintHash },
      operation: {
        instrumentNames: ["meter"],
        transport: "tcp",
        address: "127.0.0.1",
        port: 9000,
        parameter: { instrument: "meter", path: "identity" },
        readOnly: true,
      },
      policy: {
        driverCodeExecuted: true,
        arbitraryDriverMethodAllowed: false,
        settingCommandRequested: false,
        resetCommandRequested: false,
        networkScanRequested: false,
      },
    });

    await expect(service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: false }))
      .rejects.toThrow(/explicit confirmation/i);
    expect(driverQuery).not.toHaveBeenCalled();

    const evidence = await service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: true });
    expect(driverQuery).toHaveBeenCalledOnce();
    expect(driverQuery).toHaveBeenCalledWith({
      authority: review.authority,
      instrumentName: "meter",
      parameterPath: "identity",
    });
    expect(evidence).toMatchObject({
      schemaVersion: "qdevbot.station-connectivity-evidence/2",
      operationId: "00000000-0000-4000-8000-000000000098",
      parameter: { instrument: "meter", path: "identity" },
      value: "QDEV,TCP-METER,2,1.0",
      driverCodeExecuted: true,
      arbitraryDriverMethodCalled: false,
      settingCommandRequested: false,
      resetCommandRequested: false,
      networkScanRequested: false,
    });
    await expect(service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: true }))
      .rejects.toThrow(/used|expired/i);
    expect(driverQuery).toHaveBeenCalledOnce();
  });

  it("CONNECT-2c rejects a declared write-only parameter before driver execution", () => {
    const { service, driverQuery, setBundle, setStation, setGettable } = setup();
    const driverBundle = bundle();
    (driverBundle.drivers[0]!.driverManifest as any).evidence.transport = "serial";
    driverBundle.normalizedModel.instruments[0]!.parameters = [{ path: "identity" }];
    driverBundle.controlDescriptor = {
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [], identityQueries: [{ instrument: "meter", parameter: "identity" }] },
      safetyProvider: {
        providerId: "reviewed-provider",
        providerRevision: sha256("provider"),
        abortSummary: "abort",
        finalizationSummary: "finalize",
        finalReadbacks: [],
        preserveStateSupported: false,
      },
    } as never;
    (driverBundle.revision as any).normalizedModelSha256 = sha256("model");
    setBundle(driverBundle);
    const observedStation = structuredClone(station()) as any;
    observedStation.driverProbe = { status: "observed", drivers: [{ driverRevisionId, status: "observed" }] };
    setStation(observedStation);
    setGettable(false);

    expect(() => service.review(request)).toThrow(/not reviewed as readable/i);
    expect(driverQuery).not.toHaveBeenCalled();
  });

  it("CONNECT-2c2 prefers a declared vendor-specific readable parameter over generic VISA *IDN?", () => {
    const { service, query, driverQuery, setBundle, setStation } = setup();
    const vendorBundle = bundle();
    vendorBundle.normalizedModel.instruments[0]!.parameters = [{ path: "identity" }];
    vendorBundle.controlDescriptor = {
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [], identityQueries: [{ instrument: "meter", parameter: "identity" }] },
      safetyProvider: {
        providerId: "reviewed-provider",
        providerRevision: sha256("provider"),
        abortSummary: "abort",
        finalizationSummary: "finalize",
        finalReadbacks: [],
        preserveStateSupported: false,
      },
    } as never;
    (vendorBundle.revision as any).normalizedModelSha256 = sha256("model");
    setBundle(vendorBundle);
    const observedStation = structuredClone(station()) as any;
    observedStation.driverProbe = { status: "observed", drivers: [{ driverRevisionId, status: "observed" }] };
    setStation(observedStation);

    const review = service.review(request);

    expect(review.schemaVersion).toBe("qdevbot.station-connectivity-review/2");
    expect(review.operation).toMatchObject({ parameter: { instrument: "meter", path: "identity" } });
    expect(query).not.toHaveBeenCalled();
    expect(driverQuery).not.toHaveBeenCalled();
  });

  it("CONNECT-2d supports one reviewed readable identity parameter from an installed package driver", async () => {
    const { service, driverQuery, setBundle, setStation } = setup();
    const packageAuthoritySha256 = sha256("package-authority");
    const packageBundle = bundle() as any;
    packageBundle.drivers = [];
    packageBundle.normalizedModel.instruments[0].parameters = [{ path: "identity", alias: "serial_number" }];
    packageBundle.controlDescriptor = {
      schemaVersion: "qdevbot.station-control/1",
      health: { readbacks: [], identityQueries: [{ instrument: "meter", parameter: "serial_number" }] },
      safetyProvider: {
        providerId: "reviewed-provider",
        providerRevision: sha256("provider"),
        abortSummary: "abort",
        finalizationSummary: "finalize",
        finalReadbacks: [],
        preserveStateSupported: false,
      },
    };
    packageBundle.packageDrivers = [{
      binding: { driverRevisionId, authoritySha256: packageAuthoritySha256 },
      driverManifest: { authority: { distribution: "qdev-meter", version: "1.0" } },
      capabilities: [{
        inventory: { instrumentName: "meter", parameters: [{ path: "identity", gettable: true }] },
        review: { allowedParameterPaths: ["identity"] },
      }],
    }];
    setBundle(packageBundle);
    const packageStation = structuredClone(station()) as any;
    packageStation.driverExecutionAuthorization.authority.drivers = [];
    packageStation.driverExecutionAuthorization.authority.packageDrivers = [{ driverRevisionId, authoritySha256: packageAuthoritySha256 }];
    packageStation.driverProbe = { status: "observed", drivers: [{ driverRevisionId, status: "observed" }] };
    setStation(packageStation);

    const review = service.review(request);
    expect(review).toMatchObject({
      schemaVersion: "qdevbot.station-connectivity-review/2",
      authority: { artifactKind: "installed-package", authoritySha256: packageAuthoritySha256 },
      operation: {
        transport: "installed-package",
        parameter: { instrument: "meter", path: "identity" },
      },
    });
    await service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: true });
    expect(driverQuery).toHaveBeenCalledOnce();
  });

  it("CONNECT-3 rejects forged resource identity, ambiguous bindings, address drift, and source authorization drift before I/O", () => {
    const forged = setup();
    const forgedBundle = bundle();
    (forgedBundle.drivers[0]!.driverManifest as any).evidence.resource.resourceId = "visa-forged";
    forged.setBundle(forgedBundle);
    expect(() => forged.service.review(request)).toThrow(/resource identity/i);
    expect(forged.query).not.toHaveBeenCalled();

    const ambiguous = setup();
    const ambiguousBundle = bundle();
    ambiguousBundle.normalizedModel.instruments.push({
      ...ambiguousBundle.normalizedModel.instruments[0]!,
      name: "second-meter",
    });
    ambiguous.setBundle(ambiguousBundle);
    expect(() => ambiguous.service.review(request)).toThrow(/exactly one/i);
    expect(ambiguous.query).not.toHaveBeenCalled();

    const addressDrift = setup();
    const addressDriftBundle = bundle();
    addressDriftBundle.normalizedModel.instruments[0]!.address = "USB0::2::INSTR";
    addressDrift.setBundle(addressDriftBundle);
    expect(() => addressDrift.service.review(request)).toThrow(/address/i);
    expect(addressDrift.query).not.toHaveBeenCalled();

    const sourceDrift = setup();
    const sourceDriftStation = structuredClone(station());
    sourceDriftStation.driverExecutionAuthorization.authority.drivers[0]!.sourceSha256 = sha256("other-source");
    sourceDrift.setStation(sourceDriftStation);
    expect(() => sourceDrift.service.review(request)).toThrow(/authority/i);
    expect(sourceDrift.query).not.toHaveBeenCalled();
  });

  it("CONNECT-3b scopes a shared driver revision to the unique instrument whose address matches its reviewed resource", () => {
    const { service, query, setBundle } = setup();
    const sharedDriverBundle = bundle();
    sharedDriverBundle.normalizedModel.instruments.push({
      ...sharedDriverBundle.normalizedModel.instruments[0]!,
      name: "other-meter",
      address: "USB0::2::INSTR",
    });
    setBundle(sharedDriverBundle);

    const review = service.review(request);

    expect(review.operation.instrumentNames).toEqual(["meter"]);
    expect(review.operation.resource.address).toBe("USB0::1::INSTR");
    expect(query).not.toHaveBeenCalled();
  });

  it("CONNECT-4 sanitizes provider identity evidence again at the public service boundary", async () => {
    const { service, query } = setup();
    query.mockResolvedValueOnce({
      operationId: "00000000-0000-4000-8000-000000000099",
      query: "*IDN?" as const,
      identity: "QDEV,\u0000METER,1,1.0\n",
    });
    const review = service.review(request);

    const evidence = await service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: true });

    expect(evidence.identity).toBe("QDEV,METER,1,1.0");
  });

  it("CONNECT-5 locks a confirmation before awaiting the provider so concurrent submits cannot duplicate the query", async () => {
    const { service, query } = setup();
    let release!: () => void;
    query.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({
        operationId: "00000000-0000-4000-8000-000000000099",
        query: "*IDN?" as const,
        identity: "QDEV,METER,1,1.0",
      });
    }));
    const review = service.review(request);
    const first = service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: true });
    await expect(service.confirm({ ...request, confirmationToken: review.confirmationToken, confirmed: true }))
      .rejects.toThrow(/used|in progress/i);
    expect(query).toHaveBeenCalledOnce();
    release();
    await first;
  });
});
