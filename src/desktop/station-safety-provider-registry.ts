import { createHash } from "node:crypto";
import {
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  simulatedStationControlDescriptor,
} from "./simulated-station-provider.js";
import type { DesktopStationOwnedVirtualStateBridge } from "./station-owned-virtual-state.js";

const SHA256 = /^[a-f0-9]{64}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const CREDENTIAL_REF = /^station-cred-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface DesktopStationSafetyReadback {
  instrument: string;
  parameter: string;
  value?: unknown;
  observedAt?: string;
}

export interface DesktopStationSafetyStep {
  stepId: string;
  status: "completed" | "failed" | "timed-out";
  detail?: string;
}

export interface DesktopStationSafetyProvider {
  readonly providerId: string;
  readonly providerRevision: string;
  readonly virtualStateBridge?: DesktopStationOwnedVirtualStateBridge;
  checkHealth(snapshotId: string, allowIdentityQueries: boolean): Promise<{
    healthy: boolean;
    readbacks: DesktopStationSafetyReadback[];
    verificationEvidence?: unknown;
  }>;
  abort(operationId: string): Promise<{ operationId: string; steps: DesktopStationSafetyStep[] }>;
  finalize(operationId: string, preserveDeclaredState: boolean): Promise<{
    operationId: string;
    steps: DesktopStationSafetyStep[];
  }>;
  readFinal(operationId: string): Promise<{
    operationId: string;
    safe?: boolean;
    ruleId?: string;
    readbacks: DesktopStationSafetyReadback[];
  }>;
}

export interface DesktopStationSafetyProviderAuthority {
  schemaVersion: "qdevbot.station-safety-authority/1";
  stationId: string;
  stationRevisionId: string;
  snapshotId: string;
  manifestSha256: string;
  stationYamlSha256: string;
  controlDescriptorSha256: string;
  runtimeFingerprintHash: string;
  endpointIdentitySha256: string;
  credentialRef: string | null;
  providerId: string;
  providerRevision: string;
  providerImplementationSha256: string;
  driverSourceSha256s: string[];
  healthReadbacks: DesktopStationSafetyReadback[];
  identityQueries: DesktopStationSafetyReadback[];
  finalReadbacks: DesktopStationSafetyReadback[];
  preserveStateSupported: boolean;
}

export interface DesktopStationSafetyAuthorization {
  schemaVersion: "qdevbot.station-safety-authorization/1";
  authorizationId: string;
  authoritySha256: string;
  stationRevisionId: string;
  snapshotId: string;
  providerId: string;
  providerRevision: string;
  manualEvidenceSha256: string;
  authorizer: "local-user";
  confirmed: true;
  confirmedAt: string;
}

export interface DesktopStationSafetyAuthorizationReceipt {
  schemaVersion: "qdevbot.station-safety-authorization-receipt/1";
  authorizationSha256: string;
  authoritySha256: string;
  recordMac: string;
}

export interface DesktopStationSafetyAuthorizationEvidence {
  authorization: DesktopStationSafetyAuthorization;
  receipt: DesktopStationSafetyAuthorizationReceipt;
}

export type DesktopStationSafetyAuthorizationVerifier = (
  authority: DesktopStationSafetyProviderAuthority,
  authorization: DesktopStationSafetyAuthorization,
  receipt: DesktopStationSafetyAuthorizationReceipt,
) => boolean;

interface RegisteredProvider {
  provider: DesktopStationSafetyProvider;
  providerId: string;
  providerRevision: string;
  implementationSha256: string;
  provenance: "bundled-reviewed" | "station-owned-reviewed-package";
}

export interface RegisterDesktopStationSafetyProviderInput {
  provider: DesktopStationSafetyProvider;
  implementationSha256: string;
  provenance: "station-owned-reviewed-package";
}

export interface CreateBundledSimulatorSafetyAuthorityInput {
  stationId: string;
  stationRevisionId: string;
  snapshotId: string;
  manifestSha256: string;
  runtimeFingerprintHash: string;
  endpointIdentitySha256: string;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Station safety authority contains an unsupported value.");
  return encoded;
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function canonicalStationSafetyAuthorityHash(authority: DesktopStationSafetyProviderAuthority): string {
  const {
    snapshotId: _snapshotId,
    manifestSha256: _manifestSha256,
    runtimeFingerprintHash: _runtimeFingerprintHash,
    endpointIdentitySha256: _endpointIdentitySha256,
    credentialRef: _credentialRef,
    ...durableAuthority
  } = authority;
  return hash(canonicalJson(durableAuthority));
}

export function canonicalStationSafetyAuthorizationHash(authorization: DesktopStationSafetyAuthorization): string {
  return hash(canonicalJson(authorization));
}

function exactKeys(value: object, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

function validSafeId(value: unknown): value is string {
  return typeof value === "string" && SAFE_ID.test(value);
}

function validReferences(value: unknown, allowEmpty: boolean): value is DesktopStationSafetyReadback[] {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0) || value.length > 1_000) return false;
  const names: string[] = [];
  for (const item of value) {
    if (
      !item
      || typeof item !== "object"
      || !exactKeys(item, ["instrument", "parameter"])
      || !validSafeId((item as DesktopStationSafetyReadback).instrument)
      || !validSafeId((item as DesktopStationSafetyReadback).parameter)
    ) return false;
    names.push(`${(item as DesktopStationSafetyReadback).instrument}.${(item as DesktopStationSafetyReadback).parameter}`);
  }
  return new Set(names).size === names.length && names.every((name, index) => index === 0 || names[index - 1]! < name);
}

function validAuthority(authority: DesktopStationSafetyProviderAuthority): boolean {
  if (!authority || typeof authority !== "object" || !exactKeys(authority, [
    "schemaVersion", "stationId", "stationRevisionId", "snapshotId", "manifestSha256",
    "stationYamlSha256", "controlDescriptorSha256", "runtimeFingerprintHash",
    "endpointIdentitySha256", "credentialRef", "providerId", "providerRevision",
    "providerImplementationSha256", "driverSourceSha256s", "healthReadbacks",
    "identityQueries", "finalReadbacks", "preserveStateSupported",
  ])) return false;
  return authority.schemaVersion === "qdevbot.station-safety-authority/1"
    && validSafeId(authority.stationId)
    && validSafeId(authority.stationRevisionId)
    && validSafeId(authority.snapshotId)
    && [
      authority.manifestSha256,
      authority.stationYamlSha256,
      authority.controlDescriptorSha256,
      authority.runtimeFingerprintHash,
      authority.endpointIdentitySha256,
      authority.providerRevision,
      authority.providerImplementationSha256,
    ].every((value) => typeof value === "string" && SHA256.test(value))
    && validSafeId(authority.providerId)
    && (authority.credentialRef === null || (
      typeof authority.credentialRef === "string" && CREDENTIAL_REF.test(authority.credentialRef)
    ))
    && Array.isArray(authority.driverSourceSha256s)
    && authority.driverSourceSha256s.length <= 1_000
    && authority.driverSourceSha256s.every((value) => SHA256.test(value))
    && new Set(authority.driverSourceSha256s).size === authority.driverSourceSha256s.length
    && authority.driverSourceSha256s.every((value, index) => index === 0 || authority.driverSourceSha256s[index - 1]! < value)
    && validReferences(authority.healthReadbacks, false)
    && validReferences(authority.identityQueries, true)
    && validReferences(authority.finalReadbacks, false)
    && typeof authority.preserveStateSupported === "boolean";
}

export function isDesktopStationSafetyProviderAuthority(
  value: unknown,
): value is DesktopStationSafetyProviderAuthority {
  return validAuthority(value as DesktopStationSafetyProviderAuthority);
}

function validAuthorizationEvidence(
  authority: DesktopStationSafetyProviderAuthority,
  evidence: DesktopStationSafetyAuthorizationEvidence,
): boolean {
  const authorization = evidence.authorization;
  const receipt = evidence.receipt;
  if (!authorization || typeof authorization !== "object" || !exactKeys(authorization, [
    "schemaVersion", "authorizationId", "authoritySha256", "stationRevisionId", "snapshotId",
    "providerId", "providerRevision", "manualEvidenceSha256", "authorizer", "confirmed", "confirmedAt",
  ])) return false;
  if (!receipt || typeof receipt !== "object" || !exactKeys(receipt, [
    "schemaVersion", "authorizationSha256", "authoritySha256", "recordMac",
  ])) return false;
  return authorization.schemaVersion === "qdevbot.station-safety-authorization/1"
    && validSafeId(authorization.authorizationId)
    && authorization.stationRevisionId === authority.stationRevisionId
    && authorization.providerId === authority.providerId
    && authorization.providerRevision === authority.providerRevision
    && SHA256.test(authorization.manualEvidenceSha256)
    && authorization.authorizer === "local-user"
    && authorization.confirmed === true
    && Number.isFinite(Date.parse(authorization.confirmedAt))
    && receipt.schemaVersion === "qdevbot.station-safety-authorization-receipt/1"
    && receipt.authorizationSha256 === canonicalStationSafetyAuthorizationHash(authorization)
    && receipt.authoritySha256 === authorization.authoritySha256
    && SHA256.test(receipt.recordMac);
}

const SIMULATOR_YAML_SHA256 = hash(SIMULATED_STATION_PROFILE_YAML);
const SIMULATOR_DESCRIPTOR_SHA256 = hash(canonicalJson(simulatedStationControlDescriptor()));
const SIMULATOR_DRIVER_SHA256 = hash(SIMULATED_STATION_DRIVER_SOURCE);

export function createBundledSimulatorSafetyAuthority(
  input: CreateBundledSimulatorSafetyAuthorityInput,
): DesktopStationSafetyProviderAuthority {
  return {
    schemaVersion: "qdevbot.station-safety-authority/1",
    stationId: input.stationId,
    stationRevisionId: input.stationRevisionId,
    snapshotId: input.snapshotId,
    manifestSha256: input.manifestSha256,
    stationYamlSha256: SIMULATOR_YAML_SHA256,
    controlDescriptorSha256: SIMULATOR_DESCRIPTOR_SHA256,
    runtimeFingerprintHash: input.runtimeFingerprintHash,
    endpointIdentitySha256: input.endpointIdentitySha256,
    credentialRef: null,
    providerId: SIMULATED_STATION_PROVIDER_ID,
    providerRevision: SIMULATED_STATION_PROVIDER_REVISION,
    providerImplementationSha256: SIMULATED_STATION_PROVIDER_REVISION,
    driverSourceSha256s: [SIMULATOR_DRIVER_SHA256],
    healthReadbacks: [{ instrument: "demo_gate", parameter: "dac1" }],
    identityQueries: [],
    finalReadbacks: [{ instrument: "demo_gate", parameter: "dac1" }],
    preserveStateSupported: false,
  };
}

function isExactBundledSimulatorAuthority(authority: DesktopStationSafetyProviderAuthority): boolean {
  return authority.providerId === SIMULATED_STATION_PROVIDER_ID
    && authority.providerRevision === SIMULATED_STATION_PROVIDER_REVISION
    && authority.providerImplementationSha256 === SIMULATED_STATION_PROVIDER_REVISION
    && authority.stationYamlSha256 === SIMULATOR_YAML_SHA256
    && authority.controlDescriptorSha256 === SIMULATOR_DESCRIPTOR_SHA256
    && canonicalJson(authority.driverSourceSha256s) === canonicalJson([SIMULATOR_DRIVER_SHA256])
    && canonicalJson(authority.healthReadbacks) === canonicalJson([{ instrument: "demo_gate", parameter: "dac1" }])
    && canonicalJson(authority.identityQueries) === canonicalJson([])
    && canonicalJson(authority.finalReadbacks) === canonicalJson([{ instrument: "demo_gate", parameter: "dac1" }])
    && authority.preserveStateSupported === false
    && authority.credentialRef === null;
}

function immutableProviderFacade(provider: DesktopStationSafetyProvider): DesktopStationSafetyProvider {
  const providerId = provider.providerId;
  const providerRevision = provider.providerRevision;
  const checkHealth = provider.checkHealth.bind(provider);
  const abort = provider.abort.bind(provider);
  const finalize = provider.finalize.bind(provider);
  const readFinal = provider.readFinal.bind(provider);
  const virtualStateBridge = provider.virtualStateBridge === undefined
    ? undefined
    : structuredClone(provider.virtualStateBridge);
  return Object.freeze({
    providerId,
    providerRevision,
    ...(virtualStateBridge === undefined ? {} : { virtualStateBridge }),
    checkHealth,
    abort,
    finalize,
    readFinal,
  });
}

export class DesktopStationSafetyProviderRegistry {
  private readonly providers = new Map<string, RegisteredProvider>();
  private readonly verifyAuthorization: DesktopStationSafetyAuthorizationVerifier;

  constructor(options: { verifyAuthorization?: DesktopStationSafetyAuthorizationVerifier } = {}) {
    this.verifyAuthorization = options.verifyAuthorization ?? (() => false);
  }

  registerBundledSimulator(provider: DesktopStationSafetyProvider): void {
    if (
      provider.providerId !== SIMULATED_STATION_PROVIDER_ID
      || provider.providerRevision !== SIMULATED_STATION_PROVIDER_REVISION
    ) throw new Error("Bundled simulator provider identity does not match the reviewed implementation.");
    this.add({
      provider,
      providerId: provider.providerId,
      providerRevision: provider.providerRevision,
      implementationSha256: SIMULATED_STATION_PROVIDER_REVISION,
      provenance: "bundled-reviewed",
    });
  }

  register(input: RegisterDesktopStationSafetyProviderInput): void {
    if (!validSafeId(input.provider.providerId)) throw new Error("Station safety provider ID is invalid.");
    if (!SHA256.test(input.provider.providerRevision)) throw new Error("Station safety provider revision must be a SHA-256 hash.");
    if (!SHA256.test(input.implementationSha256)) throw new Error("Station safety provider implementation must have a SHA-256 hash.");
    if (input.provenance !== "station-owned-reviewed-package") throw new Error("Station safety provider provenance is invalid.");
    this.add({
      provider: input.provider,
      providerId: input.provider.providerId,
      providerRevision: input.provider.providerRevision,
      implementationSha256: input.implementationSha256,
      provenance: input.provenance,
    });
  }

  isInstalled(providerId: string, providerRevision: string): boolean {
    return this.providers.has(this.key(providerId, providerRevision));
  }

  resolve(
    authority: DesktopStationSafetyProviderAuthority,
    evidence?: DesktopStationSafetyAuthorizationEvidence,
  ): DesktopStationSafetyProvider | null {
    if (!validAuthority(authority)) return null;
    const record = this.providers.get(this.key(authority.providerId, authority.providerRevision));
    if (!record) return null;
    if (
      record.provider.providerId !== record.providerId
      || record.provider.providerRevision !== record.providerRevision
      || record.implementationSha256 !== authority.providerImplementationSha256
    ) return null;
    if (record.provenance === "bundled-reviewed") {
      return isExactBundledSimulatorAuthority(authority) ? record.provider : null;
    }
    if (!evidence || !validAuthorizationEvidence(authority, evidence)) return null;
    try {
      return this.verifyAuthorization(authority, evidence.authorization, evidence.receipt)
        ? record.provider
        : null;
    } catch {
      return null;
    }
  }

  private add(record: RegisteredProvider): void {
    const key = this.key(record.providerId, record.providerRevision);
    if (this.providers.has(key)) throw new Error("Station safety provider tuple is already registered.");
    const provider = immutableProviderFacade(record.provider);
    if (provider.providerId !== record.providerId || provider.providerRevision !== record.providerRevision) {
      throw new Error("Station safety provider identity changed during registration.");
    }
    this.providers.set(key, Object.freeze({ ...record, provider }));
  }

  private key(providerId: string, providerRevision: string): string {
    return `${providerId}\0${providerRevision}`;
  }
}
