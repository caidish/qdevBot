import { createHash, randomBytes } from "node:crypto";
import type {
  DesktopStationConnectivityAuthority,
  DesktopStationConnectivityEvidence,
  DesktopStationConnectivityReview,
  DesktopStationDriverParameterConnectivityReview,
  DesktopStationVisaConnectivityReview,
} from "./contract.js";
import type { DesktopStationDriverCapabilityService } from "./station-driver-capability-service.js";
import type { DesktopStationProfileRevisionService, DesktopStationVerifiedRevisionBundle } from "./station-profile-revision-service.js";
import type { DesktopStationRecord, DesktopStationRegistry } from "./station-registry.js";

type RevisionStore = Pick<DesktopStationProfileRevisionService, "getVerifiedCommittedRevisionBundle">;
type StationLibrary = Pick<DesktopStationRegistry, "get">;
type SourceCapabilityStore = Pick<DesktopStationDriverCapabilityService, "findReviewedParameterCapability">;

export interface DesktopReviewedDriverParameterQuery {
  authority: DesktopStationConnectivityAuthority;
  instrumentName: string;
  parameterPath: string;
}

export interface DesktopStationConnectivityServiceOptions {
  revisionService: RevisionStore;
  stationRegistry: StationLibrary;
  queryReviewedVisaIdentity(input: {
    resource: DesktopStationVisaConnectivityReview["operation"]["resource"];
    stationId: string;
    stationRevisionId: string;
    driverRevisionId: string;
    sourceSha256: string;
    query: "*IDN?";
  }): Promise<{ operationId: string; query: "*IDN?"; identity: string }> | { operationId: string; query: "*IDN?"; identity: string };
  queryReviewedDriverParameter(input: DesktopReviewedDriverParameterQuery): Promise<{
    operationId: string;
    value: string;
  }> | { operationId: string; value: string };
  sourceCapabilityStore: SourceCapabilityStore;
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
type VisaConnectivityProjection = Pick<DesktopStationVisaConnectivityReview, "authority" | "operation" | "policy">;
type DriverConnectivityProjection = Pick<DesktopStationDriverParameterConnectivityReview, "authority" | "operation" | "policy">;
type ConnectivityProjection = VisaConnectivityProjection | DriverConnectivityProjection;
type ConnectivityArtifact =
  | { artifactKind: "source"; sourceSha256: string }
  | { artifactKind: "installed-package"; authoritySha256: string };

const SHA256 = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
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

function isVisaProjection(value: ConnectivityProjection): value is VisaConnectivityProjection {
  return "query" in value.operation;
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
 * Two-step, exact-revision read-only connectivity boundary. The supported live
 * operation is either the fixed VISA `*IDN?` query without driver execution,
 * or one exact QCoDeS
 * parameter named by the immutable Station control descriptor and a reviewed
 * gettable capability. Callers cannot provide commands, methods or parameter
 * names at this boundary.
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
    const expiresAt = new Date(now.valueOf() + TOKEN_TTL_MS).toISOString();
    const review: DesktopStationConnectivityReview = isVisaProjection(projection)
      ? {
          schemaVersion: "qdevbot.station-connectivity-review/1",
          confirmationToken,
          expiresAt,
          ...projection,
        }
      : {
          schemaVersion: "qdevbot.station-connectivity-review/2",
          confirmationToken,
          expiresAt,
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
      if ("query" in projection.operation) {
        if (projection.authority.artifactKind !== "source") {
          throw new Error("Fixed VISA connectivity authority must identify reviewed source bytes.");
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
        if (result.query !== "*IDN?" || !UUID.test(result.operationId) || !identity) {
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
      }
      const result = await this.options.queryReviewedDriverParameter({
        authority: projection.authority,
        instrumentName: projection.operation.parameter.instrument,
        parameterPath: projection.operation.parameter.path,
      });
      const value = sanitizeIdentity(result.value);
      if (!UUID.test(result.operationId) || !value) throw new Error("Station driver parameter connectivity provider returned invalid evidence.");
      return {
        schemaVersion: "qdevbot.station-connectivity-evidence/2",
        authority: projection.authority,
        operationId: result.operationId,
        checkedAt: this.timestamp().toISOString(),
        parameter: structuredClone(projection.operation.parameter),
        value,
        connectivity: "reachable",
        driverCodeExecuted: true,
        arbitraryDriverMethodCalled: false,
        settingCommandRequested: false,
        resetCommandRequested: false,
        networkScanRequested: false,
      };
    } finally {
      challenge.state = "used";
    }
  }

  private projection(input: ReviewRequest): ConnectivityProjection {
    const station = this.options.stationRegistry.get(input.stationId);
    const bundle = this.options.revisionService.getVerifiedCommittedRevisionBundle(input.stationRevisionId);
    const sourceDriver = bundle.drivers.find((candidate) => candidate.binding.driverRevisionId === input.driverRevisionId);
    const packageDriver = (bundle.packageDrivers ?? []).find((candidate) => candidate.binding.driverRevisionId === input.driverRevisionId);
    if ((!sourceDriver && !packageDriver) || (sourceDriver && packageDriver)) {
      throw new Error("The reviewed Station revision does not contain one unambiguous driver artifact.");
    }
    const artifact = sourceDriver
      ? { artifactKind: "source" as const, sourceSha256: sourceDriver.binding.sourceSha256 }
      : { artifactKind: "installed-package" as const, authoritySha256: packageDriver!.binding.authoritySha256 };
    this.assertStationAuthority(station, bundle, input, artifact);
    const driverInstrumentNames = new Set(bundle.normalizedModel.instruments
      .filter((instrument) => instrument.driverRevisionId === input.driverRevisionId)
      .map((instrument) => instrument.name));
    const hasDeclaredDriverIdentity = bundle.controlDescriptor?.health.identityQueries
      .some((reference) => driverInstrumentNames.has(reference.instrument)) ?? false;
    if (sourceDriver && !hasDeclaredDriverIdentity) {
      if (artifact.artifactKind !== "source") throw new Error("Station source driver artifact authority is inconsistent.");
      const visa = this.fixedVisaProjection(bundle, input, sourceDriver, artifact);
      if (visa) return visa;
    }
    return this.driverParameterProjection(station, bundle, input, sourceDriver, packageDriver, artifact);
  }

  private fixedVisaProjection(
    bundle: DesktopStationVerifiedRevisionBundle,
    input: ReviewRequest,
    driver: DesktopStationVerifiedRevisionBundle["drivers"][number],
    artifact: { artifactKind: "source"; sourceSha256: string },
  ): Pick<DesktopStationVisaConnectivityReview, "authority" | "operation" | "policy"> | null {
    const evidence = driver.driverManifest.evidence;
    const resource = evidence?.resource;
    if (evidence?.transport !== "visa" || resource?.kind !== "visa" || !resource.resourceId || !resource.address) {
      return null;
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
      ...artifact,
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

  private driverParameterProjection(
    station: DesktopStationRecord,
    bundle: DesktopStationVerifiedRevisionBundle,
    input: ReviewRequest,
    sourceDriver: DesktopStationVerifiedRevisionBundle["drivers"][number] | undefined,
    packageDriver: NonNullable<DesktopStationVerifiedRevisionBundle["packageDrivers"]>[number] | undefined,
    artifact: ConnectivityArtifact,
  ): Pick<DesktopStationDriverParameterConnectivityReview, "authority" | "operation" | "policy"> {
    if (
      station.driverProbe?.status !== "observed" ||
      !station.driverProbe.drivers.some((driver) => driver.driverRevisionId === input.driverRevisionId && driver.status === "observed")
    ) throw new Error("Run the exact Station driver probe successfully before a driver-specific live connectivity check.");
    const descriptor = bundle.controlDescriptor;
    if (!descriptor) throw new Error("This Station has no reviewed control descriptor for a driver-specific identity or status read.");
    const instruments = bundle.normalizedModel.instruments.filter((instrument) => instrument.driverRevisionId === input.driverRevisionId);
    const names = new Set(instruments.map((instrument) => instrument.name));
    const references = descriptor.health.identityQueries.filter((reference) => names.has(reference.instrument));
    if (references.length !== 1) {
      throw new Error("Driver-specific connectivity requires exactly one declared identity or status parameter for this driver.");
    }
    const reference = references[0]!;
    const instrument = instruments.find((candidate) => candidate.name === reference.instrument)!;
    const parameters = instrument.parameters.filter((parameter) => parameter.path === reference.parameter || parameter.alias === reference.parameter);
    if (parameters.length !== 1) throw new Error("The declared identity or status parameter is not an unambiguous reviewed Station parameter.");
    const parameterPath = parameters[0]!.path;
    let reviewedParameter: { gettable: boolean } | undefined;
    if (sourceDriver) {
      const reviewed = this.options.sourceCapabilityStore.findReviewedParameterCapability({
        driverRevisionId: sourceDriver.binding.driverRevisionId,
        sourceSha256: sourceDriver.binding.sourceSha256,
        reviewId: sourceDriver.binding.reviewId,
        runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
        structuredModelSha256: bundle.revision.normalizedModelSha256,
        instrumentName: instrument.name,
      });
      if (!reviewed || !reviewed.review.allowedParameterPaths.includes(parameterPath)) {
        throw new Error("The declared identity or status parameter has no current reviewed capability evidence.");
      }
      reviewedParameter = reviewed.inventory.parameters.find((parameter) => parameter.path === parameterPath);
    } else {
      const reviewed = packageDriver!.capabilities.find(({ inventory, review }) => (
        inventory.instrumentName === instrument.name && review.allowedParameterPaths.includes(parameterPath)
      ));
      reviewedParameter = reviewed?.inventory.parameters.find((parameter) => parameter.path === parameterPath);
    }
    if (!reviewedParameter?.gettable) {
      throw new Error("The declared identity or status parameter was not reviewed as readable; no device operation was sent.");
    }
    const authority: DesktopStationConnectivityAuthority = {
      stationId: input.stationId,
      stationRevisionId: input.stationRevisionId,
      manifestSha256: bundle.manifestSha256,
      runtimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      driverRevisionId: input.driverRevisionId,
      ...artifact,
    };
    return {
      authority,
      operation: {
        instrumentNames: [instrument.name],
        transport: sourceDriver?.driverManifest.evidence.transport ?? "installed-package",
        ...(instrument.address ? { address: instrument.address } : {}),
        ...(instrument.port ? { port: instrument.port } : {}),
        parameter: { instrument: instrument.name, path: parameterPath },
        readOnly: true,
      },
      policy: {
        driverCodeExecuted: true,
        arbitraryDriverMethodAllowed: false,
        settingCommandRequested: false,
        resetCommandRequested: false,
        networkScanRequested: false,
      },
    };
  }

  private assertStationAuthority(
    station: DesktopStationRecord,
    bundle: DesktopStationVerifiedRevisionBundle,
    input: ReviewRequest,
    artifact: ConnectivityArtifact,
  ): void {
    const authorizationDriver = artifact.artifactKind === "source"
      ? station.driverExecutionAuthorization?.authority.drivers.find((driver) => driver.driverRevisionId === input.driverRevisionId)
      : station.driverExecutionAuthorization?.authority.packageDrivers?.find((driver) => driver.driverRevisionId === input.driverRevisionId);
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
      !authorizationDriver || (artifact.artifactKind === "source"
        ? !("sourceSha256" in authorizationDriver) || authorizationDriver.sourceSha256 !== artifact.sourceSha256
        : !("authoritySha256" in authorizationDriver) || authorizationDriver.authoritySha256 !== artifact.authoritySha256)
    ) throw new Error("Station connectivity authority does not match the exact promoted and execution-authorized revision.");
  }

  private timestamp(): Date {
    const value = this.now();
    if (!Number.isFinite(value.valueOf())) throw new Error("Station connectivity clock is invalid.");
    return value;
  }
}
