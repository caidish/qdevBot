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
  const query = vi.fn(async () => ({
    operationId: "00000000-0000-4000-8000-000000000099",
    query: "*IDN?" as const,
    identity: "QDEV,METER,1,1.0",
  }));
  const service = new DesktopStationConnectivityService({
    revisionService: { getVerifiedCommittedRevisionBundle: () => structuredClone(currentBundle) },
    stationRegistry: { get: () => structuredClone(currentStation) as never },
    queryReviewedVisaIdentity: query,
    now: () => new Date("2026-08-04T12:00:00.000Z"),
    randomTokenBytes: () => Buffer.alloc(32, 7),
  });
  return {
    service,
    query,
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
    expect(() => unsupported.service.review(request)).toThrow(/reviewed VISA/i);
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
