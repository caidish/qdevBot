import { createHash, randomBytes } from "node:crypto";
import type {
  DesktopStationConnectivityAuthority,
  DesktopStationConnectivityEvidence,
  DesktopStationConnectivityReview,
} from "./contract.js";
import type { DesktopStationProfileRevisionService, DesktopStationVerifiedRevisionBundle } from "./station-profile-revision-service.js";
import type { DesktopStationRecord, DesktopStationRegistry } from "./station-registry.js";

type RevisionStore = Pick<DesktopStationProfileRevisionService, "getVerifiedCommittedRevisionBundle">;
type StationLibrary = Pick<DesktopStationRegistry, "get">;

export interface DesktopStationConnectivityServiceOptions {
  revisionService: RevisionStore;
  stationRegistry: StationLibrary;
  queryReviewedVisaIdentity(input: {
    resource: DesktopStationConnectivityReview["operation"]["resource"];
    stationId: string;
    stationRevisionId: string;
    driverRevisionId: string;
    sourceSha256: string;
    query: "*IDN?";
  }): Promise<{ operationId: string; query: "*IDN?"; identity: string }> | { operationId: string; query: "*IDN?"; identity: string };
  now?: () => Date;
  randomTokenBytes?: () => Buffer;
}

type ReviewRequest = { stationId: string; stationRevisionId: string; driverRevisionId: string };
type ConfirmationRequest = ReviewRequest & { confirmationToken: string; confirmed: boolean };
type Challenge = {
  expiresAtMs: number;
  request: ReviewRequest;
  reviewProjection: string;
  state: "active" | "in-progress" | "used";
};

const SHA256 = /^[a-f0-9]{64}$/;
const TOKEN_TTL_MS = 10 * 60 * 1_000;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function reviewedVisaResourceId(address: string): string {
  return `visa-${createHash("sha256").update(address).digest("hex").slice(0, 20)}`;
}

function sanitizeIdentity(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, 1024);
}

function exactRequest(input: ReviewRequest): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Station connectivity request is invalid.");
  if (Object.keys(input).some((key) => !["stationId", "stationRevisionId", "driverRevisionId"].includes(key))) {
    throw new Error("Station connectivity request contains unknown fields.");
  }
  if (input.stationId !== `qdst_${input.stationRevisionId}` || !SHA256.test(input.stationRevisionId) || !SHA256.test(input.driverRevisionId)) {
    throw new Error("Station connectivity request does not identify an exact promoted revision and driver.");
  }
}

/**
 * Two-step, exact-revision read-only connectivity boundary. It deliberately
 * does not import or instantiate candidate drivers: the only supported live
 * operation is the fixed VISA `*IDN?` query against the resource captured in
 * reviewed driver evidence. Other transports remain implementation-required.
 */
export class DesktopStationConnectivityService {
  private readonly now: () => Date;
  private readonly randomTokenBytes: () => Buffer;
  private readonly challenges = new Map<string, Challenge>();

  constructor(private readonly options: DesktopStationConnectivityServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.randomTokenBytes = options.randomTokenBytes ?? (() => randomBytes(32));
  }

  review(input: ReviewRequest): DesktopStationConnectivityReview {
    exactRequest(input);
    const projection = this.projection(input);
    const now = this.timestamp();
    const entropy = this.randomTokenBytes();
    if (!Buffer.isBuffer(entropy) || entropy.length !== 32) throw new Error("Station connectivity token entropy is invalid.");
    const confirmationToken = `qdsct1_${entropy.toString("base64url")}`;
    if (this.challenges.has(confirmationToken)) throw new Error("Station connectivity token collision detected.");
    const review: DesktopStationConnectivityReview = {
      schemaVersion: "qdevbot.station-connectivity-review/1",
      confirmationToken,
      expiresAt: new Date(now.valueOf() + TOKEN_TTL_MS).toISOString(),
      ...projection,
    };
    this.challenges.set(confirmationToken, {
      expiresAtMs: Date.parse(review.expiresAt),
      request: structuredClone(input),
      reviewProjection: canonicalJson(projection),
      state: "active",
    });
    return review;
  }

  async confirm(input: ConfirmationRequest): Promise<DesktopStationConnectivityEvidence> {
    const { confirmationToken, confirmed, ...request } = input;
    exactRequest(request);
    if (!confirmed) throw new Error("Explicit confirmation is required before the read-only connectivity query.");
    if (typeof confirmationToken !== "string" || !/^qdsct1_[A-Za-z0-9_-]{43}$/.test(confirmationToken)) {
      throw new Error("Station connectivity confirmation token is invalid.");
    }
    const challenge = this.challenges.get(confirmationToken);
    if (!challenge || challenge.state === "used") throw new Error("Station connectivity confirmation token was used or expired.");
    if (challenge.state === "in-progress") throw new Error("Station connectivity confirmation is already in progress.");
    if (this.timestamp().valueOf() > challenge.expiresAtMs) {
      challenge.state = "used";
      throw new Error("Station connectivity confirmation token was used or expired.");
    }
    if (canonicalJson(challenge.request) !== canonicalJson(request)) throw new Error("Station connectivity confirmation target changed.");
    challenge.state = "in-progress";
    try {
      const projection = this.projection(request);
      if (canonicalJson(projection) !== challenge.reviewProjection) {
        throw new Error("Station connectivity authority changed after review; review it again.");
      }
      const result = await this.options.queryReviewedVisaIdentity({
        resource: projection.operation.resource,
        stationId: request.stationId,
        stationRevisionId: request.stationRevisionId,
        driverRevisionId: request.driverRevisionId,
        sourceSha256: projection.authority.sourceSha256,
        query: "*IDN?",
      });
      const identity = sanitizeIdentity(result.identity);
      if (result.query !== "*IDN?" || !result.operationId || !identity) {
        throw new Error("Station connectivity provider returned invalid evidence.");
      }
      return {
        schemaVersion: "qdevbot.station-connectivity-evidence/1",
        authority: projection.authority,
        operationId: result.operationId,
        checkedAt: this.timestamp().toISOString(),
        query: "*IDN?",
        identity,
        connectivity: "reachable",
        driverCodeExecuted: false,
        deviceCommandSent: true,
        settingCommandSent: false,
        resetCommandSent: false,
        networkScanPerformed: false,
      };
    } finally {
      challenge.state = "used";
    }
  }

  private projection(input: ReviewRequest): Pick<DesktopStationConnectivityReview, "authority" | "operation" | "policy"> {
    const station = this.options.stationRegistry.get(input.stationId);
    const bundle = this.options.revisionService.getVerifiedCommittedRevisionBundle(input.stationRevisionId);
    const driver = bundle.drivers.find((candidate) => candidate.binding.driverRevisionId === input.driverRevisionId);
    if (!driver) throw new Error("The reviewed Station revision does not contain this driver.");
    this.assertStationAuthority(station, bundle, input, driver.binding.sourceSha256);
    const evidence = driver.driverManifest.evidence;
    const resource = evidence?.resource;
    if (evidence?.transport !== "visa" || resource?.kind !== "visa" || !resource.resourceId || !resource.address) {
      throw new Error("This driver has no reviewed VISA resource for the fixed read-only connectivity query.");
    }
    if (resource.resourceId !== reviewedVisaResourceId(resource.address)) {
      throw new Error("The reviewed VISA resource identity does not match its immutable address.");
    }
    const driverInstruments = bundle.normalizedModel.instruments
      .filter((instrument) => instrument.driverRevisionId === input.driverRevisionId);
    if (driverInstruments.length === 0) throw new Error("The reviewed driver is not bound to a Station instrument.");
    const matchingInstruments = driverInstruments.filter((instrument) => instrument.address === resource.address);
    if (matchingInstruments.length !== 1) {
      throw new Error("Read-only connectivity requires exactly one Station instrument address matching the reviewed driver resource.");
    }
    const instrument = matchingInstruments[0]!;
    const authority: DesktopStationConnectivityAuthority = {
      stationId: input.stationId,
      stationRevisionId: input.stationRevisionId,
      manifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      driverRevisionId: input.driverRevisionId,
      sourceSha256: driver.binding.sourceSha256,
    };
    return {
      authority,
      operation: {
        instrumentNames: [instrument.name],
        resource: {
          kind: "visa",
          resourceId: resource.resourceId,
          address: resource.address,
          ...(resource.discoveryId ? { discoveryId: resource.discoveryId } : {}),
        },
        query: "*IDN?",
        readOnly: true,
      },
      policy: {
        driverCodeExecuted: false,
        settingCommandAllowed: false,
        resetCommandAllowed: false,
        networkScanAllowed: false,
      },
    };
  }

  private assertStationAuthority(
    station: DesktopStationRecord,
    bundle: DesktopStationVerifiedRevisionBundle,
    input: ReviewRequest,
    sourceSha256: string,
  ): void {
    const authorizationDriver = station.driverExecutionAuthorization?.authority.drivers
      .find((driver) => driver.driverRevisionId === input.driverRevisionId);
    if (
      station.stationId !== input.stationId || station.stationRevisionId !== input.stationRevisionId ||
      station.stationRevisionManifestSha256 !== bundle.manifestSha256 ||
      station.runtimeFingerprintHash !== bundle.runtimeFingerprint.fingerprintHash ||
      station.promotion?.stationRevisionId !== input.stationRevisionId ||
      station.promotion.manifestSha256 !== bundle.manifestSha256 ||
      station.promotion.runtimeFingerprintHash !== bundle.runtimeFingerprint.fingerprintHash ||
      station.executionTrustStatus !== "authorized" ||
      station.driverExecutionAuthorization?.authority.stationRevisionId !== input.stationRevisionId ||
      station.driverExecutionAuthorization.authority.manifestSha256 !== bundle.manifestSha256 ||
      station.driverExecutionAuthorization.authority.runtimeFingerprintHash !== bundle.runtimeFingerprint.fingerprintHash ||
      !authorizationDriver || authorizationDriver.sourceSha256 !== sourceSha256
    ) throw new Error("Station connectivity authority does not match the exact promoted and execution-authorized revision.");
  }

  private timestamp(): Date {
    const value = this.now();
    if (!Number.isFinite(value.valueOf())) throw new Error("Station connectivity clock is invalid.");
    return value;
  }
}
