/**
 * Versioned contract shared by the qdevBot Desktop adapter and Desktop host.
 *
 * Desktop transports may use stdio, IPC, or an in-process test bridge. The
 * envelope stays identical so the UI never depends on a transport detail.
 */

import type {
  DesktopStationImportTemplateProjection,
  DesktopStructuredStationV1,
} from "./station-yaml-builder-service.js";
import type {
  DesktopInstalledPackageDriverCapabilityInventoryV1,
  DesktopInstalledPackageDriverObservedParameterReviewV1,
  DesktopInstalledPackageDriverReviewedCapability,
  DesktopStationDriverCapabilityInventoryV1,
  DesktopStationDriverObservedParameterReviewV1,
  DesktopStationDriverReviewedCapability,
} from "./station-driver-capability-service.js";

export const DESKTOP_SCHEMA_VERSION = "1.0.0" as const;
export const QDEVBOT_DESKTOP_ADAPTER_VERSION = "0.1.0" as const;
export const QDEVBOT_CODE_OSS_REVISION = "fabdb6a30b49f79a7aba0f2ad9df9b399473380f" as const;

export type DesktopKernelMode = "control" | "analysis";
export type DesktopAgentProfile = "measurement" | "coding";
export type DesktopRawLogSource = "agent" | "instrmcp" | "jupyter" | "runtime" | "safety-provider";
export interface DesktopRawLogDescriptor {
  source: DesktopRawLogSource;
  size: number;
  recordCount: number;
  updatedAt: string;
}
export interface DesktopRawLogRecord {
  recordId: string;
  occurredAt: string;
  source: DesktopRawLogSource;
  event: string;
  sessionId?: string;
  payload: unknown;
}
export interface DesktopInstrMcpParamFilter {
  enabled: boolean;
  drivers: Record<string, { hidden: string[] }>;
}

export interface DesktopInstrMcpConfiguration {
  available: boolean;
  connected: boolean;
  tools: Array<{ name: string; description: string; enabled: boolean; policyLocked: boolean }>;
  instruments: Array<{
    name: string;
    type?: string;
    /** Executable QCoDeS parameter paths, never display aliases. */
    parameters?: string[];
    parameterMetadata?: Record<string, { alias?: string; label?: string; unit?: string }>;
  }>;
  paramFilter: DesktopInstrMcpParamFilter;
}
export type DesktopSessionStatus =
  | "starting"
  | "running"
  | "completed"
  | "interrupted"
  | "failed"
  | "stopped";

export interface DesktopMcpEndpoint {
  url: string;
  transport: "http" | "sse" | "stdio";
  local: boolean;
  headers?: Record<string, string>;
  credentialRef?: string;
}

export interface DesktopStationSummary {
  stationId: string;
  name: string;
  snapshotId?: string;
  profilePath: string;
  profileHash: string;
  stationType: "local" | "remote" | "simulated";
  origin?: "import" | "legacy-create" | "promotion" | "simulated" | "remote-endpoint";
  health: "unknown" | "checking" | "healthy" | "degraded" | "failed";
  safetyLock: boolean;
  controlReadiness: "missing-safety" | "invalid" | "provider-unavailable" | "driver-unverified" | "ready";
  controlDescriptorHash?: string;
  safetyProvider?: { providerId: string; providerRevision: string };
  stationRevisionId?: string;
  stationRevisionManifestSha256?: string;
  runtimeFingerprintHash?: string;
  drivers?: DesktopStationLibraryDriver[];
  packageDrivers?: DesktopStationLibraryPackageDriver[];
  promotion?: DesktopStationPromotionEvidence;
  driverProbe?: DesktopStationDriverProbeEvidence;
  executionTrustStatus?: "missing" | "authorized" | "stale" | "bundled-pinned";
  driverExecutionAuthorization?: DesktopStationDriverExecutionAuthorization;
  pinned?: boolean;
  archivedAt?: string;
  deletedAt?: string;
}

export interface DesktopStationDetail {
  station: DesktopStationSummary;
  health: {
    registry: {
      authority: "registry-summary";
      status: DesktopStationSummary["health"];
      safetyLock: boolean;
      checkedAt: null;
      liveVerified: false;
    };
    live: {
      authority: "project-runtime-health";
      status: "project-context-required";
      projectIdRequired: true;
      health: null;
      reason: string;
    };
  };
}

export interface DesktopStationDriverCapabilityReviewSummary {
  inventoryId: string;
  capabilityReviewId: string;
  sourceReviewId: string;
  driverRevisionId: string;
  sourceSha256: string;
  runtimeFingerprintHash: string;
  structuredModelSha256: string;
  instrumentName: string;
  reviewedParameterPathsSha256: string;
  parameterCount: number;
  confirmedAt: string;
  observationStatus: "observed";
  trustedInventoryCompletion: false;
  complete: false;
  runtimeVerified: false;
}

export interface DesktopStationLibraryDriver {
  driverRevisionId: string;
  sourceSha256: string;
  capabilityRevisionId: string;
  moduleName: string;
  className: string;
  dependencies: string[];
  probeStatus: "not-run" | "observed" | "failed" | "stale";
}

export interface DesktopStationLibraryPackageDriver {
  artifactKind: "installed-package";
  driverRevisionId: string;
  authoritySha256: string;
  authority: DesktopInstalledPackageDriverAuthority;
  reviewedDigest: string;
  capabilityRevisionId: string;
  moduleName: string;
  className: string;
  dependencies: string[];
  runtimeFingerprintHash: string;
  distribution: string;
  version: string;
  driverManifestSha256: string;
  attachmentReviewSha256: string;
  reviewEvidenceSha256: string;
  capabilitiesSha256: string;
  capabilities: DesktopStationProfilePackageDriverBinding["capabilities"];
  probeStatus: "not-run" | "observed" | "failed" | "stale";
}

interface DesktopStationPromotionEvidenceBase {
  stationId: string;
  stationRevisionId: string;
  manifestSha256: string;
  runtimeFingerprintHash: string;
  qcodesValidatedHash: string;
  providerResolved: boolean;
  promotedAt: string;
  userDriverCodeExecuted: false;
}

export type DesktopStationPromotionEvidence = DesktopStationPromotionEvidenceBase & (
  | {
      schemaVersion: "qdevbot.station-promotion/1";
      controlReadiness: Exclude<DesktopStationSummary["controlReadiness"], "invalid" | "ready">;
    }
  | {
      schemaVersion: "qdevbot.station-promotion/2";
      controlReadiness: Exclude<DesktopStationSummary["controlReadiness"], "invalid">;
      executionTrustStatus: "authorized";
      executionAuthorizationId: string;
      executionAuthoritySha256: string;
    }
);

export interface DesktopStationDriverExecutionTrustAuthority {
  schemaVersion: "qdevbot.driver-execution-trust-authority/1" | "qdevbot.driver-execution-trust-authority/2";
  policyRevision: "qdevbot.driver-execution-trust/1" | "qdevbot.driver-execution-trust/2";
  stationRevisionId: string;
  manifestSha256: string;
  runtimeFingerprintHash: string;
  qcodesValidatedHash: string;
  stationYamlSha256: string;
  controlDescriptorSha256: string | null;
  drivers: Array<{
    attachmentId: string;
    reviewId: string;
    driverRevisionId: string;
    sourceSha256: string;
    reviewedDigest: string;
    capabilityRevisionId: string;
    driverManifestSha256: string;
    reviewEvidenceSha256: string;
    moduleName: string;
    className: string;
    dependencies: string[];
  }>;
  packageDrivers?: Array<DesktopStationProfilePackageDriverBinding & {
    driverManifestSha256: string;
    attachmentReviewSha256: string;
    reviewEvidenceSha256: string;
    capabilitiesSha256: string;
  }>;
}

export interface DesktopStationDriverExecutionTrustReview {
  confirmationToken: string;
  expiresAt: string;
  authority: DesktopStationDriverExecutionTrustAuthority;
  authoritySha256: string;
  runtimeFingerprint: Omit<DesktopRuntimeFingerprint, "createdAt">;
  drivers: Array<{
    attachmentId: string;
    driverRevisionId: string;
    sourceSha256: string;
    source: string;
  }>;
  packageDrivers?: Array<{
    attachmentId: string;
    driverRevisionId: string;
    authoritySha256: string;
    distribution: string;
    version: string;
    moduleName: string;
    className: string;
    moduleRelativePath: string;
    moduleSourceSha256: string;
    moduleSourceSize: number;
    source: string;
    staticScan: DesktopStationDriverStaticScanV2;
    capabilities: DesktopStationProfilePackageDriverBinding["capabilities"];
    reviewedCapabilities: Array<{
      instrumentName: string;
      allowedParameterPaths: string[];
    }>;
  }>;
}

export interface DesktopStationDriverExecutionAuthorization {
  schemaVersion: "qdevbot.driver-execution-authorization/1" | "qdevbot.driver-execution-authorization/2";
  authorizationId: string;
  authority: DesktopStationDriverExecutionTrustAuthority;
  authoritySha256: string;
  scope: "exact-station-revision";
  confirmed: true;
  authorizer: "local-user";
  confirmedAt: string;
  userDriverCodeExecuted: false;
  trustedImportCompletionClaimed: false;
}

/** Host-authenticated persistence envelope; never exposed through Station summaries. */
export interface DesktopStationDriverExecutionAuthorizationReceipt {
  schemaVersion: "qdevbot.driver-execution-authorization-receipt/1";
  authorizationId: string;
  stationRevisionId: string;
  manifestSha256: string;
  runtimeFingerprintHash: string;
  authoritySha256: string;
  authorizationSha256: string;
  issuedAt: string;
  recordMac: string;
}

interface DesktopStationConnectivityAuthorityBase {
  stationId: string;
  stationRevisionId: string;
  manifestSha256: string;
  runtimeFingerprintHash: string;
  driverRevisionId: string;
}

export type DesktopStationConnectivityAuthority = DesktopStationConnectivityAuthorityBase & (
  | { artifactKind: "source"; sourceSha256: string }
  | { artifactKind: "installed-package"; authoritySha256: string }
);

export interface DesktopStationVisaConnectivityReview {
  schemaVersion: "qdevbot.station-connectivity-review/1";
  confirmationToken: string;
  expiresAt: string;
  authority: DesktopStationConnectivityAuthority & { artifactKind: "source"; sourceSha256: string };
  operation: {
    instrumentNames: string[];
    resource: { kind: "visa"; resourceId: string; address: string; discoveryId?: string };
    query: "*IDN?";
    readOnly: true;
  };
  policy: {
    driverCodeExecuted: false;
    settingCommandAllowed: false;
    resetCommandAllowed: false;
    networkScanAllowed: false;
  };
}

export interface DesktopStationDriverParameterConnectivityReview {
  schemaVersion: "qdevbot.station-connectivity-review/2";
  confirmationToken: string;
  expiresAt: string;
  authority: DesktopStationConnectivityAuthority;
  operation: {
    instrumentNames: [string];
    transport: DesktopStationDriverTransport | "installed-package";
    address?: string;
    port?: number;
    parameter: { instrument: string; path: string };
    readOnly: true;
  };
  policy: {
    driverCodeExecuted: true;
    arbitraryDriverMethodAllowed: false;
    settingCommandRequested: false;
    resetCommandRequested: false;
    networkScanRequested: false;
  };
}

export type DesktopStationConnectivityReview =
  | DesktopStationVisaConnectivityReview
  | DesktopStationDriverParameterConnectivityReview;

export interface DesktopStationVisaConnectivityEvidence {
  schemaVersion: "qdevbot.station-connectivity-evidence/1";
  authority: DesktopStationConnectivityAuthority & { artifactKind: "source"; sourceSha256: string };
  operationId: string;
  checkedAt: string;
  query: "*IDN?";
  identity: string;
  connectivity: "reachable";
  driverCodeExecuted: false;
  deviceCommandSent: true;
  settingCommandSent: false;
  resetCommandSent: false;
  networkScanPerformed: false;
}

export interface DesktopStationDriverParameterConnectivityEvidence {
  schemaVersion: "qdevbot.station-connectivity-evidence/2";
  authority: DesktopStationConnectivityAuthority;
  operationId: string;
  checkedAt: string;
  parameter: { instrument: string; path: string };
  value: string;
  connectivity: "reachable";
  driverCodeExecuted: true;
  arbitraryDriverMethodCalled: false;
  settingCommandRequested: false;
  resetCommandRequested: false;
  networkScanRequested: false;
}

export type DesktopStationConnectivityEvidence =
  | DesktopStationVisaConnectivityEvidence
  | DesktopStationDriverParameterConnectivityEvidence;

export type DesktopStationDriverProbeFailureCode =
  | "sandbox-unavailable"
  | "sandbox-attestation-failed"
  | "sandbox-self-test-failed"
  | "runtime-mismatch"
  | "revision-mismatch"
  | "driver-integrity-failed"
  | "driver-import-failed"
  | "driver-probe-timeout"
  | "driver-probe-protocol";

export interface DesktopDriverProbeSandboxAttestation {
  schemaVersion: "qdevbot.driver-probe-sandbox-attestation/1";
  providerId: "qdevbot.macos-seatbelt" | "qdevbot.windows-appcontainer-job";
  policyRevision: string;
  sandboxExecutablePath: string;
  sandboxExecutableSha256: string;
  /** Seatbelt profile hash on macOS; AppContainer/Job policy hash on Windows. */
  profileSha256: string;
  workerSha256: string;
  runtimeFingerprintHash: string;
  selfTestHash: string;
  verifiedAt: string;
}

export interface DesktopStationSourceDriverProbeResult {
  artifactKind?: "source";
  driverRevisionId: string;
  sourceSha256: string;
  moduleName: string;
  className: string;
  /** Static source/hash/class inspection completed before candidate execution. */
  staticInspection: "verified" | "failed";
  /** Host-observable process outcome; a clean exit is not authenticated import completion. */
  sandboxObservation: "not-run" | "clean-exit" | "nonzero-exit" | "timeout" | "protocol-violation";
  status: "observed" | "failed";
  failureCode?: Exclude<DesktopStationDriverProbeFailureCode, "runtime-mismatch" | "revision-mismatch">;
  durationMs: number;
  userDriverCodeExecuted: boolean;
  trustedImportCompletion: false;
}

export interface DesktopStationPackageDriverProbeResult {
  artifactKind: "installed-package";
  driverRevisionId: string;
  authoritySha256: string;
  moduleSourceSha256: string;
  runtimeFingerprintHash: string;
  distribution: string;
  version: string;
  moduleName: string;
  className: string;
  staticInspection: "verified" | "failed";
  sandboxObservation: "not-run" | "clean-exit" | "nonzero-exit" | "timeout" | "protocol-violation";
  status: "observed" | "failed";
  failureCode?: Exclude<DesktopStationDriverProbeFailureCode, "runtime-mismatch" | "revision-mismatch">;
  durationMs: number;
  userDriverCodeExecuted: boolean;
  trustedImportCompletion: false;
}

export type DesktopStationDriverProbeResult =
  | DesktopStationSourceDriverProbeResult
  | DesktopStationPackageDriverProbeResult;

export interface DesktopStationDriverProbeEvidence {
  schemaVersion: "qdevbot.station-driver-probe/2" | "qdevbot.station-driver-probe/3";
  probeId: string;
  stationId: string;
  stationRevisionId: string;
  manifestSha256: string;
  runtimeFingerprintHash: string;
  /** Hash of the immutable Library authority projection authenticated with this evidence. */
  stationAuthoritySha256: string;
  sandbox?: DesktopDriverProbeSandboxAttestation;
  status: "observed" | "failed";
  failureCode?: DesktopStationDriverProbeFailureCode;
  drivers: DesktopStationDriverProbeResult[];
  startedAt: string;
  completedAt: string;
  userDriverCodeExecuted: boolean;
  trustedImportCompletion: false;
  instrumentInstantiated: false;
  connectivityChecked: false;
  networkAccessAllowed: false;
  deviceAccessAllowed: false;
  subprocessAllowed: false;
}

/**
 * Host-authenticated receipt for persisted probe evidence. This is an internal
 * Library trust record and is intentionally omitted from DesktopStationSummary.
 */
export interface DesktopStationDriverProbeReceipt {
  schemaVersion: "qdevbot.station-driver-probe-receipt/1";
  probeId: string;
  stationId: string;
  stationRevisionId: string;
  manifestSha256: string;
  runtimeFingerprintHash: string;
  evidenceSha256: string;
  issuedAt: string;
  recordMac: string;
}

export interface DesktopStationDraftIssue {
  severity: "error" | "warning";
  code: string;
  path: string;
  message: string;
}

export interface DesktopStationDraftValidation {
  importable: boolean;
  controlReady: boolean;
  controlReadiness: DesktopStationSummary["controlReadiness"];
  validatedHash?: string;
  stationName: string;
  instruments: Array<{ name: string; driverType: string; driverImportStatus: "not-probed" }>;
  issues: DesktopStationDraftIssue[];
  userDriverCodeExecuted: false;
  source: DesktopStationAssistantSource;
  assistantMigration?: DesktopStationImportTemplateProjection;
}

export interface DesktopStationControlDescriptorV1 {
  schemaVersion: "qdevbot.station-control/1";
  health: {
    readbacks: Array<{ instrument: string; parameter: string }>;
    identityQueries: Array<{ instrument: string; parameter: string }>;
  };
  safetyProvider: {
    providerId: string;
    providerRevision: string;
    abortSummary: string;
    finalizationSummary: string;
    finalReadbacks: Array<{ instrument: string; parameter: string }>;
    preserveStateSupported: boolean;
    /**
     * Optional plan executed by QDevBot's bundled constrained QCoDeS safety
     * provider. External provider packages must not use this field.
     */
    safetyPlan?: DesktopDeclarativeStationSafetyPlanV1;
  };
}

export type DesktopDeclarativeSafetyValue = string | number | boolean | null;

export interface DesktopDeclarativeStationSafetyActionV1 {
  instrument: string;
  parameter: string;
  safeValue: DesktopDeclarativeSafetyValue;
  /** QCoDeS step size used while moving a numeric parameter to safeValue. */
  rampStep?: number;
  /** Delay between QCoDeS ramp steps. */
  interDelaySeconds?: number;
  /** Allowed absolute readback error for numeric safe values. */
  tolerance?: number;
}

export interface DesktopDeclarativeStationSafetyPlanV1 {
  schemaVersion: "qdevbot.declarative-safety-plan/1";
  actions: DesktopDeclarativeStationSafetyActionV1[];
}

/** Backend-owned scope for one control Session's optional identity-query consent. */
export interface DesktopIdentityQueryConsentScope {
  projectId: string;
  experimentId: string;
  sessionId: string;
  stationSnapshotId: string;
}

export interface DesktopIdentityQueryConsentReceipt {
  authority: DesktopIdentityQueryConsentScope & {
    stationId: string;
    profileHash: string;
    controlDescriptorHash: string;
    stationRevisionId?: string;
    stationRevisionManifestSha256?: string;
    identityQueries: Array<{ instrument: string; parameter: string }>;
  };
  recordMac: string;
}

export interface DesktopStationAssistantSource {
  sourceKind: "pinned-git-ref" | "bundled-fallback";
  repositoryPath: string;
  repositoryRef: string;
  revision: string;
  /** Repository-relative Git object path, never a claim that working-tree bytes were read. */
  stationExamplePath: string;
  stationExampleHash: string;
  fallbackReason?: string;
  qcodesVersion: string;
  qcodesSchemaPath: string;
  qcodesSchemaHash: string;
  pythonExecutableRealPath: string;
  pythonExecutableSha256: string;
}

export interface DesktopStationAssistantCatalog {
  source: DesktopStationAssistantSource;
  canonicalExampleYaml: string;
  safeStarterYaml: string;
  /** Audited QCoDeS example type names only; this is not a driver probe or runtime-readiness claim. */
  verifiedExampleDrivers: Array<{ instrumentName: string; type: string }>;
  safetyPolicy: {
    implicitInitialValuesAllowed: false;
    implicitMonitoringAllowed: false;
    explanation: string;
  };
}

export type DesktopStationDriverSourceOrigin = "imported" | "generated" | "labview-wrapper";
export type DesktopStationDriverTransport = "visa" | "serial" | "usb" | "tcp" | "labview-wrapper" | "other";

export interface DesktopStationDriverEvidence {
  manufacturer: string;
  model: string;
  firmware?: string;
  transport: DesktopStationDriverTransport;
  protocol?: string;
  manualReference?: string;
  resource?: {
    kind: "visa" | "serial" | "usb" | "tcp";
    resourceId: string;
    address: string;
    discoveryId?: string;
    identityOperationId?: string;
    sanitizedIdentity?: string;
  };
  sdk?: {
    distribution: string;
    module: string;
    version?: string;
    documentReferences: string[];
  };
}

interface DesktopStationDriverStaticScanCommon {
  userDriverCodeExecuted: false;
  entryPointFound: boolean;
  classNames: string[];
  imports: string[];
  parameterHints: string[];
  publicMethods: string[];
  requiresRuntimeInstantiationForCapabilities: true;
}

export interface DesktopStationDriverStaticScanV1 extends DesktopStationDriverStaticScanCommon {
  constructorArguments: string[];
}

export interface DesktopStationDriverStaticScanV2 extends DesktopStationDriverStaticScanCommon {
  constructorState: "declared" | "inherited-unknown";
  keywordConstructorArguments: string[];
  requiredKeywordConstructorArguments: string[];
  positionalOnlyConstructorArguments: string[];
  requiredPositionalOnlyArguments: string[];
  variadicPositional: boolean;
  variadicKeyword: boolean;
}

export type DesktopStationDriverStaticScan = DesktopStationDriverStaticScanV1 | DesktopStationDriverStaticScanV2;

interface DesktopStationDriverRevisionBase {
  driverRevisionId: string;
  sourceOrigin: DesktopStationDriverSourceOrigin;
  sourceFileName: string;
  sourceSha256: string;
  sourceSize: number;
  moduleName: string;
  className: string;
  dependencies: string[];
  evidence: DesktopStationDriverEvidence;
  reviewedDigest: string;
  reviewPolicyRevision: "qdevbot.driver-review/1";
  createdAt: string;
}

export type DesktopStationDriverRevision = DesktopStationDriverRevisionBase & (
  | {
      staticScanPolicyRevision: "qdevbot.driver-static-scan/1";
      staticScan: DesktopStationDriverStaticScanV1;
    }
  | {
      staticScanPolicyRevision: "qdevbot.driver-static-scan/2";
      staticScanSha256: string;
      staticScan: DesktopStationDriverStaticScanV2;
    }
);

export interface DesktopInstalledPackageDriverAuthority {
  schemaVersion: "qdevbot.installed-package-driver/1";
  importedDriverType: string;
  distribution: string;
  version: string;
  moduleName: string;
  className: string;
  moduleRelativePath: string;
  moduleSourceSha256: string;
  moduleSourceSize: number;
  staticScanPolicyRevision: "qdevbot.driver-static-scan/2";
  staticScanSha256: string;
  staticScan: DesktopStationDriverStaticScanV2;
  runtimeFingerprintHash: string;
  pythonExecutableRealPath: string;
  pythonExecutableSha256: string;
  packageArtifact: DesktopRuntimeFingerprint["packageArtifacts"][string];
}

export interface DesktopInstalledPackageDriverReview {
  schemaVersion: "qdevbot.installed-package-driver-review/1";
  draftId: string;
  draftRevision: number;
  authority: DesktopInstalledPackageDriverAuthority;
  sourcePreview: string;
  sourcePreviewTruncated: boolean;
  userDriverCodeExecuted: false;
  reviewToken: string;
  expiresAt: string;
}

export interface DesktopInstalledPackageDriverRevision {
  schemaVersion: "qdevbot.installed-package-driver-revision/1";
  driverRevisionId: string;
  authoritySha256: string;
  authority: DesktopInstalledPackageDriverAuthority;
  reviewedDigest: string;
  reviewPolicyRevision: "qdevbot.installed-package-driver-review/1";
  createdAt: string;
}

export interface DesktopInstalledPackageDriverConfirmation {
  schemaVersion: "qdevbot.installed-package-driver-confirmation/1";
  reviewId: string;
  draftId: string;
  attachmentId: string;
  driverRevisionId: string;
  authoritySha256: string;
  reviewedDigest: string;
  confirmed: true;
  reviewer: "local-user";
  confirmedAt: string;
}

export interface DesktopInstalledPackageDriverAttachment {
  artifactKind: "installed-package";
  attachmentId: string;
  driverRevisionId: string;
  driver: DesktopInstalledPackageDriverRevision;
  driverReview: DesktopInstalledPackageDriverConfirmation;
  reviewStatus: "confirmed";
}

interface DesktopStationDriverReviewBase {
  reviewId: string;
  driverRevisionId: string;
  sourceSha256: string;
  reviewedDigest: string;
  policyRevision: "qdevbot.driver-review/1";
  confirmed: true;
  reviewer: "local-user";
  confirmedAt: string;
}

export type DesktopStationDriverReview = DesktopStationDriverReviewBase & (
  | { schemaVersion?: undefined }
  | {
      schemaVersion: "qdevbot.driver-review/2";
      draftId: string;
      attachmentId: string;
    }
);

export interface DesktopStationDriverAttachment {
  attachmentId: string;
  driverRevisionId: string;
  driverReview?: DesktopStationDriverReview;
  reviewStatus: "missing" | "legacy-reconfirmation-required" | "confirmed";
}

export interface DesktopStationProfileDriverBinding {
  attachmentId: string;
  driverRevisionId: string;
  reviewId: string;
  sourceSha256: string;
  reviewedDigest: string;
  capabilityRevisionId: string;
  moduleName: string;
  className: string;
  dependencies: string[];
}

export interface DesktopStationProfilePackageDriverBinding {
  artifactKind: "installed-package";
  attachmentId: string;
  driverRevisionId: string;
  reviewId: string;
  authoritySha256: string;
  reviewedDigest: string;
  capabilities: Array<{
    instrumentName: string;
    inventoryId: string;
    reviewId: string;
    reviewedParameterPathsSha256: string;
    capabilityContextSha256: string;
    structuredModelSha256: string;
  }>;
  capabilityRevisionId: string;
  moduleName: string;
  className: string;
  dependencies: string[];
  runtimeFingerprintHash: string;
}

export type DesktopStationFunctionalPackageDriverBinding = Omit<
  DesktopStationProfilePackageDriverBinding,
  "attachmentId" | "reviewId"
>;

export type DesktopStationFunctionalDriverBinding = Omit<
  DesktopStationProfileDriverBinding,
  "attachmentId" | "reviewId"
>;

export interface DesktopStationProfilePreview {
  validationToken?: string;
  tokenExpiresAt?: string;
  proposedStationRevisionId?: string;
  draft: { draftId: string; revision: number; name: string };
  stationYaml: string;
  stationYamlSha256: string;
  normalizedModel: DesktopStructuredStationV1;
  normalizedModelSha256: string;
  runtimeFingerprint?: DesktopRuntimeFingerprint;
  driverBindings: DesktopStationProfileDriverBinding[];
  packageDriverBindings?: DesktopStationProfilePackageDriverBinding[];
  qcodesValidation?: {
    validatedHash: string;
    version: string;
    schemaPath: string;
    schemaSha256: string;
  };
  policies: {
    revisionPolicy: "qdevbot.station-revision/1" | "qdevbot.station-revision/2";
    builderPolicy: string;
    yamlPolicy: string;
    staticCapabilityPolicy: "qdevbot.driver-static-capability/1";
  };
  readiness: {
    importable: boolean;
    driverVerification: "reviewed-static-only" | "reviewed-runtime-observation";
    runtimeDriverVerified: false;
    controlReady: false;
    controlReadiness: Exclude<DesktopStationSummary["controlReadiness"], "ready">;
  };
  issues: DesktopStationDraftIssue[];
  executionEvidence: {
    userDriverCodeExecuted: false;
    candidateSourceExecuted: false;
    driverImported: false;
    instrumentInstantiated: false;
    deviceCommandSent: false;
    networkScanPerformed: false;
    connectivityChecked: false;
  };
}

interface DesktopStationRevisionBase {
  stationRevisionId: string;
  draftId: string;
  draftRevision: number;
  name: string;
  stationYamlSha256: string;
  normalizedModelSha256: string;
  controlDescriptorSha256: string | null;
  builderPolicyRevision: string;
  yamlPolicyRevision: string;
  runtimeFingerprintHash: string;
  qcodesVersion: string;
  qcodesSchemaSha256: string;
  controlReadiness: Exclude<DesktopStationSummary["controlReadiness"], "ready">;
  createdAt: string;
  executionEvidence: DesktopStationProfilePreview["executionEvidence"];
}

export interface DesktopStationRevisionV1 extends DesktopStationRevisionBase {
  schemaVersion: "qdevbot.station-revision/1";
  driverBindings: DesktopStationFunctionalDriverBinding[];
}

export interface DesktopStationRevisionV2 extends DesktopStationRevisionBase {
  schemaVersion: "qdevbot.station-revision/2";
  driverBindings: DesktopStationFunctionalDriverBinding[];
  packageDriverBindings: DesktopStationFunctionalPackageDriverBinding[];
}

export type DesktopStationRevision = DesktopStationRevisionV1 | DesktopStationRevisionV2;

export interface DesktopStationAssistantDraft {
  schemaVersion: "qdevbot.station-assistant-draft/2";
  draftId: string;
  revision: number;
  name: string;
  /** Immutable origin for a draft opened from an imported Library Station.
   * The source path and YAML bytes are deliberately excluded: the Station
   * registry's content hash remains the authority. */
  importSource?: DesktopStationAssistantImportSource;
  driverAttachments: DesktopStationDriverAttachment[];
  installedPackageDriverAttachments: DesktopInstalledPackageDriverAttachment[];
  /** Compatibility view for the legacy singular RPCs; present only for exactly one attachment. */
  driverRevisionId?: string;
  /** Compatibility view for the legacy singular RPCs; present only for exactly one reviewed attachment. */
  driverReview?: DesktopStationDriverReview;
  createdAt: string;
  updatedAt: string;
}

export interface DesktopStationAssistantImportSource {
  schemaVersion: "qdevbot.station-assistant-import/1";
  stationId: string;
  stationProfileSha256: string;
  importedAt: string;
  controlReadiness: DesktopStationSummary["controlReadiness"];
  instruments: Array<{ name: string; driverType: string }>;
}

export interface DesktopStationAssistantImportBindingV1 {
  instrumentName: string;
  importedDriverType: string;
  attachmentId: string;
  driverRevisionId: string;
  sourceSha256: string;
  reviewId: string;
  reviewedDigest: string;
}

export interface DesktopStationAssistantImportSourceBindingV2 extends DesktopStationAssistantImportBindingV1 {
  artifactKind: "source";
}

export interface DesktopStationAssistantImportPackageBindingV2 {
  artifactKind: "installed-package";
  instrumentName: string;
  importedDriverType: string;
  attachmentId: string;
  driverRevisionId: string;
  authoritySha256: string;
  reviewId: string;
  reviewedDigest: string;
  capabilityInventoryId?: string;
  capabilityReviewId?: string;
  reviewedParameterPathsSha256?: string;
  structuredModelSha256?: string;
  capabilityContextSha256?: string;
}

export type DesktopStationAssistantImportBindingV2 =
  | DesktopStationAssistantImportSourceBindingV2
  | DesktopStationAssistantImportPackageBindingV2;

export type DesktopStationAssistantImportApplyBinding =
  | Pick<DesktopStationAssistantImportBindingV1,
    "instrumentName" | "importedDriverType" | "attachmentId" | "driverRevisionId" | "reviewId">
  | Pick<DesktopStationAssistantImportBindingV2,
    "artifactKind" | "instrumentName" | "importedDriverType" | "attachmentId" | "driverRevisionId" | "reviewId">;

export interface DesktopStationAssistantImportAuthorityV1 {
  schemaVersion: "qdevbot.station-import-authority/1";
  stationId: string;
  stationProfileSha256: string;
  controlDescriptorSha256: string | null;
  migrationPolicyRevision: "qdevbot.station-import-migration/1";
  migrationSha256: string;
  qcodesVersion: string;
  qcodesSchemaSha256: string;
  pythonExecutableSha256: string;
  bindings: DesktopStationAssistantImportBindingV1[];
}

export interface DesktopStationAssistantImportAuthorityV2 {
  schemaVersion: "qdevbot.station-import-authority/2";
  stationId: string;
  stationProfileSha256: string;
  controlDescriptorSha256: string | null;
  migrationPolicyRevision: "qdevbot.station-import-migration/2";
  migrationSha256: string;
  qcodesVersion: string;
  qcodesSchemaSha256: string;
  pythonExecutableSha256: string;
  bindings: DesktopStationAssistantImportBindingV2[];
}

export type DesktopStationAssistantImportAuthority =
  | DesktopStationAssistantImportAuthorityV1
  | DesktopStationAssistantImportAuthorityV2;

export interface DesktopStationAssistantProfileCandidateV1 {
  schemaVersion: "qdevbot.station-assistant-candidate/1";
  draftId: string;
  draftRevision: number;
  candidateRevision: number;
  model: DesktopStructuredStationV1;
  controlDescriptor: DesktopStationControlDescriptorV1 | null;
  candidateSha256: string;
  updatedAt: string;
}

export interface DesktopStationAssistantProfileCandidateV2 {
  schemaVersion: "qdevbot.station-assistant-candidate/2";
  draftId: string;
  draftRevision: number;
  candidateRevision: number;
  model: DesktopStructuredStationV1;
  controlDescriptor: DesktopStationControlDescriptorV1 | null;
  importAuthority: DesktopStationAssistantImportAuthority | null;
  candidateSha256: string;
  updatedAt: string;
}

export type DesktopStationAssistantProfileCandidate =
  | DesktopStationAssistantProfileCandidateV1
  | DesktopStationAssistantProfileCandidateV2;

export interface DesktopStationAssistantImportMigrationInstrument {
  name: string;
  driverType: string;
  bindingStatus: "missing" | "review-required" | "capability-review-required" | "ambiguous" | "unsupported-package-driver" | "bound";
  matches: Array<{
    artifactKind?: "source" | "installed-package";
    attachmentId: string;
    driverRevisionId: string;
    reviewId?: string;
    reviewStatus: DesktopStationDriverAttachment["reviewStatus"];
  }>;
}

export interface DesktopStationAssistantImportMigrationV1 {
  schemaVersion: "qdevbot.station-import-migration/1";
  draftId: string;
  draftRevision: number;
  stationId: string;
  stationProfileSha256: string;
  controlDescriptorSha256: string | null;
  migrationSha256: string;
  status: "blocked" | "waiting-for-drivers" | "ready";
  instruments: DesktopStationAssistantImportMigrationInstrument[];
  bindings: DesktopStationAssistantImportBindingV1[];
  model: DesktopStructuredStationV1 | null;
  issues: DesktopStationDraftIssue[];
  userDriverCodeExecuted: false;
}

export interface DesktopStationAssistantImportMigrationV2 {
  schemaVersion: "qdevbot.station-import-migration/2";
  draftId: string;
  draftRevision: number;
  stationId: string;
  stationProfileSha256: string;
  controlDescriptorSha256: string | null;
  migrationSha256: string;
  status: "blocked" | "waiting-for-drivers" | "waiting-for-capabilities" | "ready";
  instruments: DesktopStationAssistantImportMigrationInstrument[];
  bindings: DesktopStationAssistantImportBindingV2[];
  model: DesktopStructuredStationV1 | null;
  issues: DesktopStationDraftIssue[];
  userDriverCodeExecuted: false;
}

export type DesktopStationAssistantImportMigration =
  | DesktopStationAssistantImportMigrationV1
  | DesktopStationAssistantImportMigrationV2;

export interface DesktopStationAssistantAuditEntry {
  eventId: string;
  draftId: string;
  action: "draft.created" | "draft.saved" | "driver.staged" | "driver.stage.reused" | "driver.detached" | "driver.review.confirmed";
  occurredAt: string;
  details: Record<string, string | number | boolean>;
}

export type DesktopStationDriverRevisionWithSource = DesktopStationDriverRevision & {
  source: string;
  requiresRestageForCapabilities: boolean;
};

export interface DesktopStationResource {
  resourceId: string;
  kind: "visa" | "serial" | "usb" | "tcp";
  displayName: string;
  address: string;
  source: string;
  identityQuerySupported: boolean;
}

export interface DesktopStationResourceDiscovery {
  discoveryId: string;
  discoveredAt: string;
  resources: DesktopStationResource[];
  unavailable: Array<{ kind: "visa" | "serial" | "usb"; reason: string }>;
  policy: {
    networkScanPerformed: false;
    deviceCommandSent: false;
    identityQueryRequiresConfirmation: true;
  };
}

export interface DesktopSessionSummary {
  sessionId: string;
  experimentId: string;
  status: DesktopSessionStatus;
  kernelMode: DesktopKernelMode;
  model: string;
  profile?: DesktopAgentProfile;
  qdevbotSessionRef?: string;
  startedAt: string;
  endedAt?: string;
  pinned?: boolean;
  archivedAt?: string;
  deletedAt?: string;
}

export type DesktopSessionViewItem =
  | { kind: "user"; id: string; text: string; timestamp: string }
  | { kind: "assistant"; id: string; text: string; timestamp: string }
  | { kind: "thinking"; id: string; text: string; timestamp: string }
  | {
      kind: "tool";
      id: string;
      toolCallId: string;
      name: string;
      input: unknown;
      output?: unknown;
      isError?: boolean;
      status: "running" | "done";
      timestamp: string;
    };

export interface DesktopExperimentSummary {
  experimentId: string;
  name: string;
  mainNotebook: string;
  stationSnapshotId?: string;
  stationId?: string;
  sessions: DesktopSessionSummary[];
  createdAt: string;
  pinned?: boolean;
  archivedAt?: string;
  deletedAt?: string;
}

export type DesktopLibraryAction = "pin" | "unpin" | "archive" | "delete" | "restore";

export interface DesktopProjectSummary {
  projectId: string;
  name: string;
  path: string;
  experiments: DesktopExperimentSummary[];
  createdAt: string;
  updatedAt: string;
}

export type DesktopTutorialPhase =
  | "created"
  | "control-ready"
  | "plan-observed"
  | "approval-pending"
  | "approval-resolved"
  | "scan-running"
  | "result-recorded"
  | "recovery-required"
  | "recovered"
  | "completed"
  | "failed";

/** Durable, authority-derived progress for the public simulated Tutorial. */
export interface DesktopTutorialJourneyState {
  schemaVersion: "qdevbot.tutorial-journey/1";
  tutorialId: string;
  runId: string;
  projectId: string;
  experimentId: string;
  stationId: string;
  notebookPath: string;
  expectedMeasurementId: string;
  expectedOutputPath: string;
  phase: DesktopTutorialPhase;
  createdAt: string;
  updatedAt: string;
  sessionId?: string;
  /** Ordered Desktop run segments that have owned this Tutorial journey. */
  sessionLineage: string[];
  promptSha256?: string;
  promptIssuedAt?: string;
  planSha256?: string;
  approvalId?: string;
  approvalActionId?: string;
  approvalOperation?: string;
  approvalToolName?: string;
  approvalDetailsSha256?: string;
  measurementId?: string;
  measurementCompleted?: boolean;
  output?: {
    outputId: string;
    measurementId: string;
    relativePath: string;
    contentSha256: string;
    provenanceId: string;
  };
  notebook?: {
    relativePath: string;
    contentSha256: string;
    executedCodeCells: number;
    outputCount: number;
    errorOutputCount: number;
  };
  recoveryObserved?: boolean;
  stopObserved?: boolean;
  failure?: "measurement-failed" | "measurement-aborted";
}

export interface DesktopStationHealth {
  /** Adapter-assigned monotonic observability revision when emitted live. */
  revision?: number;
  checkedAt: string;
  endpointStatus: "reachable" | "unreachable" | "not-configured";
  instruments: Array<{
    id: string;
    name: string;
    status: "healthy" | "degraded" | "failed" | "unknown";
    readings?: Record<string, string | number | boolean | null>;
    limits?: Record<string, string | number | boolean | null>;
    driver?: { type: string; version?: string; revision?: string };
    logs?: Array<{ occurredAt: string; level: "info" | "warning" | "error"; message: string }>;
    error?: string;
  }>;
  failures: string[];
  safetyLock: boolean;
}

export interface DesktopRuntimeStatus {
  projectServer: "stopped" | "starting" | "ready" | "failed";
  agent: "stopped" | "starting" | "ready" | "busy" | "failed";
  kernel: "stopped" | "starting" | "ready" | "busy" | "failed";
  instrMcp: "disconnected" | "connecting" | "connected" | "failed";
  jupyterLabUrl?: string;
  controlExperimentId?: string;
  /** Exact running control Session; fences delayed same-Experiment events after restart. */
  controlSessionId?: string;
  /**
   * Durable projection of the consent frontend handshake. This remains in
   * runtime.status/state.get so a reloaded Desktop window can reopen the
   * exact control notebook while experiment.start is still awaiting
   * JupyterLab attestation. It is never itself proof that control is ready.
   */
  controlFrontend?: {
    phase: "required" | "attested" | "safety-only" | "failed";
    experimentId: string;
    sessionId: string;
    controlKernelId: string;
    jupyterLabUrl: string;
    notebookPath: string;
    failure?: "attestation-failed";
  };
  safetyLock: boolean;
}

export interface DesktopSafetyState {
  safetyLock: boolean;
  pendingOperation?: {
    operationId: string;
    kind: "safety-finalization" | "emergency-stop";
    experimentId?: string;
    stationSnapshotId: string;
    startedAt: string;
  };
  lastFailure?: {
    occurredAt: string;
    summary: string;
    /** Persisted owner; older Project files may not contain it. */
    experimentId?: string;
    operationId?: string;
    kind?: "safety-finalization" | "emergency-stop";
    failedInstruments: string[];
    lastReadings: Record<string, unknown>;
    safetyRuleId?: string;
    finalReadbackEvidence?: Array<{
      instrument: string;
      parameter: string;
      value?: unknown;
      observedAt?: string;
    }>;
    stepResults?: Array<{
      phase: "graceful-stop" | "abort" | "finalize" | "read-final" | "cleanup";
      stepId: string;
      status: "completed" | "failed" | "timed-out";
      detail: string;
    }>;
    verification?: {
      status: "completed" | "failed" | "timed-out";
      timeoutMs: number;
      detail: string;
    };
    verificationEvidence?: unknown;
  };
  /**
   * Experiments whose safety lock was resolved with a corrected recovery
   * Station. Their old frozen Station is retired from instrument control: the
   * backend refuses every control start or control resume for them, while
   * history, Notebook, data, and analysis Sessions stay available.
   */
  retiredControlExperiments?: DesktopRetiredControlExperiment[];
}

/** Persisted outcome of a corrected-Station safety recovery for one Experiment. */
export interface DesktopRetiredControlExperiment {
  experimentId: string;
  reason: "corrected-station-recovery";
  recoveryStationId: string;
  recoveryStationSnapshotId: string;
  retiredAt: string;
}

export interface DesktopRuntimeEnvironmentSummary {
  kind: "managed" | "conda" | "venv";
  path: string;
  pythonPath: string;
  selected: boolean;
  status: "ready" | "missing" | "incompatible";
  versions: Record<string, string>;
  issues: string[];
}

export interface DesktopRuntimeDependencyFingerprint {
  requirement: string;
  distribution: string;
  installedVersion?: string;
  distributionRecordSha256?: string;
  markerApplies: boolean;
  satisfied: boolean;
}

/**
 * Exact identity for the isolated `-I -S -B` Station-driver validation process.
 * It is not proof of the ordinary Jupyter/kernel startup import closure.
 */
export interface DesktopRuntimeFingerprint {
  schemaVersion: "qdevbot.runtime-fingerprint/1";
  fingerprintHash: string;
  environment: {
    kind: DesktopRuntimeEnvironmentSummary["kind"];
    path: string;
    pythonPath: string;
  };
  python: {
    executableRealPath: string;
    executableSha256: string;
    prefixRealPath: string;
    basePrefixRealPath: string;
    environmentMarkerSha256?: string;
    basePackagesIncluded: boolean;
    sitePackagesRealPaths: string[];
    siteStartup: {
      policy: "hashed-not-executed-v1";
      targetsAttested: false;
      sha256: string;
      pthFileCount: number;
      executablePthFileCount: number;
    };
    version: string;
    implementation: string;
    platform: string;
    machine: string;
  };
  packages: Record<string, string>;
  packageArtifacts: Record<string, {
    version: string;
    metadataSha256: string;
    recordSha256: string;
    installedFilesSha256: string;
    recordVerified: true;
    editable: boolean;
    editableSourcePolicy?: "runtime-tree-v1";
    editableSourceSha256?: string;
  }>;
  qcodesSchema: { path: string; sha256: string };
  dependencies: DesktopRuntimeDependencyFingerprint[];
  createdAt: string;
}

export interface DesktopManagedRuntimeSummary {
  state: "bundle-missing" | "not-installed" | "update-available" | "ready" | "invalid";
  managedPath: string;
  runtimeId?: string;
  releasePath?: string;
  manifestHash?: string;
  versions: Record<string, string>;
  issues: string[];
}

export interface DesktopHarnessState {
  goal: {
    id: string;
    objective: string;
    completionCriterion?: string;
    status: string;
    turnsUsed: number;
    tokensUsed: number;
    wallClockMs: number;
    budgetLimits: { turnBudget?: number; tokenBudget?: number; wallClockBudgetMs?: number };
    terminalReason?: string;
    lastRecap?: string;
  } | null;
  queue: Array<{ id: string; objective: string; position: number }>;
  loop: { active: boolean; iteration: number; maxIterations?: number };
  todos: Array<{ content: string; status: string }>;
  subagents: Array<{ id: string; role: string; task: string; status: string }>;
  backgroundTasks: Array<{ id: string; toolName: string; status: string; startedAt: number }>;
  execution: { agentTurnRunning: boolean; modeRunning: boolean };
  model: { provider: string; modelId: string; thinkingLevel: string };
  context: { tokens: number; contextWindow: number; percent: number } | null;
  memory: { categories: string[]; updatedAt?: string };
  mcp: { connected: boolean; endpoint?: string; toolNames: string[] };
  plan: {
    path: string;
    name: string;
    version: string;
    steps: Array<{ text: string; status: string }>;
  } | null;
  workspace: { path: string; indexedFiles?: number };
  approval: {
    pending: boolean;
    approvalId?: string;
    summary?: string;
    sessionScopedAlwaysAllow?: boolean;
  };
}

export interface DesktopNotebookSummary {
  path: string;
  cells: Array<{
    cellId: string;
    cellType: "code" | "markdown" | "raw";
    sourcePreview: string;
    executionCount: number | null;
    status: "idle" | "running" | "completed" | "failed" | "interrupted";
    outputSummary?: string;
  }>;
  modifiedAt: string;
}

export interface DesktopDashboardLayout {
  experimentId: string;
  name: string;
  cards: Array<{
    cardId: string;
    kind: "progress" | "time-series" | "map-2d" | "status" | "reading";
    title: string;
    source: string;
    position: { x: number; y: number; width: number; height: number };
  }>;
  templateName?: string;
  updatedAt: string;
}

export interface DesktopDashboardTemplate {
  templateId: string;
  name: string;
  cards: DesktopDashboardLayout["cards"];
  updatedAt: string;
}

/** Latest authoritative live state retained by the adapter while the Code OSS window is detached. */
export interface DesktopObservabilitySnapshot {
  experimentId: string;
  sessionId: string;
  revision: number;
  checkedAt: string;
  stationHealth: DesktopStationHealth | null;
  readings: Array<{
    instrumentId: string;
    values: Record<string, string | number | boolean | null>;
  }>;
  /** Older measurement identities were evicted from the 256-measurement adapter window. */
  measurementsTruncated?: boolean;
  measurements: Array<{
    measurementId: string;
    progress?: {
      completed: number;
      total: number;
      unit?: string;
      status: "queued" | "running" | "completed" | "failed" | "aborted";
      updatedAt: string;
    };
    series: Record<string, Array<{ x: number; y: number }>>;
    /** Channels whose older points were evicted from the 10k-point adapter ring buffer. */
    truncatedSeries?: string[];
    /** Older channels were evicted from the 512-channel adapter window. */
    seriesRetentionTruncated?: boolean;
    map?: {
      xChannel: string;
      yChannel: string;
      valueChannel: string;
      width: number;
      height: number;
      values: number[];
    };
  }>;
  notebook?: {
    relativePath: string;
    contentSha256: string;
    codeCellCount: number;
    executedCodeCells: number;
    outputCount: number;
    errorOutputCount: number;
    tutorialRunIds: string[];
  };
}

export interface DesktopInitializePayload {
  projectPath: string;
  experimentId?: string;
  sessionId?: string;
  modelOverride?: string;
  thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  profile?: DesktopAgentProfile;
  mcpEndpoint?: DesktopMcpEndpoint;
  stationHealth?: DesktopStationHealth;
}

export interface DesktopStationSafetyProviderPackageReview {
  schemaVersion: "qdevbot.station-safety-provider-package-review/1";
  providerId: string;
  providerRevision: string;
  implementationSha256: string;
  provenance: "station-owned-reviewed-package";
  entrypoint: "provider.mjs";
  source: {
    packageRealPath: string;
    manifestSha256: string;
    entrypointSha256: string;
  };
  target: {
    providerId: string;
    providerRevision: string;
    implementationSha256: string;
    packageRelativePath: string;
  };
  reviewToken: string;
  expiresAt: string;
}

export interface DesktopStationSafetyProviderPackageSummary {
  providerId: string;
  providerRevision: string;
  implementationSha256: string;
  provenance: "station-owned-reviewed-package";
  packageRelativePath: string;
  valid: boolean;
  activeResolvable: boolean;
  issues: string[];
}

export interface DesktopRequestPayloads {
  initialize: DesktopInitializePayload;
  prompt: { text: string };
  complete: { text: string; cursor: number };
  abort: Record<string, never>;
  dispose: Record<string, never>;
  "desktop.state.get": Record<string, never>;
  "session.view.get": { projectId: string; experimentId: string; sessionId: string };
  "session.resume": {
    sessionRef: string;
    sourceSessionId: string;
    projectPath: string;
    experimentId: string;
    profile?: DesktopAgentProfile;
    confirmConcurrentAnalysis?: boolean;
    confirmIdentityQueries?: boolean;
  };
  "session.stop": {
    projectId: string;
    experimentId: string;
    sessionId: string;
    source?: "user" | "exit";
  };
  "project.create": { path: string; name: string };
  "project.open": { path: string; initializeIfNeeded?: boolean };
  "project.close": { projectId: string; confirmStop?: boolean };
  "project.recent.list": Record<string, never>;
  "project.recent.manage": { projectId: string; path: string; action: DesktopLibraryAction };
  "tutorial.create": { path?: string };
  "tutorial.status": { projectId: string };
  "tutorial.prompt": { projectId: string; tutorialId: string };
  "tutorial.recovery.demonstrate": { projectId: string; tutorialId: string };
  "tutorial.delete": {
    projectId: string;
    tutorialId: string;
    confirmDelete: boolean;
    /** Must exactly equal the canonical Project path displayed in the confirmation UI. */
    confirmProjectPath: string;
  };
  "experiment.create": {
    projectId: string;
    name: string;
    mainNotebook?: string;
    stationId?: string;
  };
  "experiment.manage": { projectId: string; experimentId: string; action: DesktopLibraryAction };
  "session.manage": { projectId: string; experimentId: string; sessionId: string; action: DesktopLibraryAction };
  "experiment.start": {
    projectId: string;
    experimentId: string;
    kernelMode: DesktopKernelMode;
    model: string;
    thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
    profile?: DesktopAgentProfile;
    confirmConcurrentAnalysis?: boolean;
    confirmIdentityQueries?: boolean;
    confirmSafetyProvider?: boolean;
    manualSafetyEvidence?: string;
  };
  "experiment.stop": { projectId: string; experimentId: string; preserveDeclaredState?: boolean };
  "experiment.stop.preview": { projectId: string; experimentId: string };
  "experiment.emergencyStop": { projectId: string; experimentId: string; reason?: string };
  "runtime.status": { projectId: string };
  "runtime.recover": { projectId: string; experimentId: string; component: string };
  "safety.status": { projectId: string };
  "safety.resolve": {
    projectId: string;
    experimentId: string;
    confirmVerifiedRecovery: boolean;
    /** Optional newer, control-ready revision of the same physical Station used only for recovery verification. */
    recoveryStationId?: string;
    /** Required when the recovery snapshot has no existing Project-scoped safety acceptance. */
    confirmSafetyProvider?: boolean;
    manualSafetyEvidence?: string;
  };
  "runtime.environment.list": Record<string, never>;
  "runtime.environment.probe": { kind: "managed" | "conda" | "venv"; path: string };
  "runtime.environment.select": { kind: "managed" | "conda" | "venv"; path: string };
  "runtime.environment.fingerprint": { dependencies?: string[] };
  "runtime.managed.status": Record<string, never>;
  "runtime.managed.install": { repair?: boolean; confirmRepair?: boolean };
  "station.import": { projectId?: string; sourcePath: string; name?: string };
  "station.manage": { stationId: string; action: DesktopLibraryAction };
  "station.list": { projectId?: string };
  "station.endpoint.add": { name: string; endpoint: DesktopMcpEndpoint };
  "station.assistant.catalog": Record<string, never>;
  "station.assistant.draft.save": { draftId?: string; expectedRevision?: number; name: string };
  "station.assistant.import.open": { stationId: string };
  "station.assistant.import.migration.get": { draftId: string };
  "station.assistant.import.migration.apply": {
    draftId: string;
    expectedDraftRevision: number;
    expectedCandidateRevision: number | null;
    expectedMigrationSha256: string;
    bindings: DesktopStationAssistantImportApplyBinding[];
    controlDescriptor: DesktopStationControlDescriptorV1 | null;
  };
  "station.assistant.candidate.get": { draftId: string };
  "station.assistant.candidate.save": {
    draftId: string;
    expectedDraftRevision: number;
    expectedCandidateRevision: number | null;
    model: DesktopStructuredStationV1;
    controlDescriptor: DesktopStationControlDescriptorV1 | null;
  };
  "station.assistant.draft.list": Record<string, never>;
  "station.assistant.draft.get": { draftId: string };
  "station.assistant.audit.list": { draftId: string };
  "station.assistant.driver.stage": {
    draftId: string;
    expectedRevision: number;
    sourceOrigin: DesktopStationDriverSourceOrigin;
    sourceFileName: string;
    source: string;
    moduleName: string;
    className: string;
    dependencies: string[];
    evidence: DesktopStationDriverEvidence;
  };
  "station.assistant.driver.get": { draftId: string };
  "station.assistant.driver.attachment.stage": {
    draftId: string;
    expectedRevision: number;
    target:
      | { kind: "add" }
      | { kind: "replace"; attachmentId: string; expectedDriverRevisionId: string };
    sourceOrigin: DesktopStationDriverSourceOrigin;
    sourceFileName: string;
    source: string;
    moduleName: string;
    className: string;
    dependencies: string[];
    evidence: DesktopStationDriverEvidence;
  };
  "station.assistant.driver.attachment.detach": {
    draftId: string;
    expectedRevision: number;
    attachmentId: string;
    expectedDriverRevisionId: string;
  };
  "station.assistant.driver.attachment.list": { draftId: string };
  "station.assistant.driver.package.review": { draftId: string; importedDriverType: string };
  "station.assistant.driver.package.attach": {
    draftId: string;
    expectedRevision: number;
    reviewToken: string;
    confirmed: true;
  };
  "station.assistant.driver.package.capability.inspect": {
    draftId: string;
    expectedRevision: number;
    expectedMigrationSha256: string;
    instrumentName: string;
  };
  "station.assistant.driver.package.capability.review.confirm": {
    expectedInventoryId: string;
    expectedSuggestedParameterPathsSha256: string;
    confirmed: boolean;
  };
  "station.assistant.driver.capability.inspect": {
    draftId: string;
    expectedRevision: number;
    model: DesktopStructuredStationV1;
    instrumentName: string;
  };
  "station.assistant.driver.capability.review.confirm": {
    expectedInventoryId: string;
    expectedSuggestedParameterPathsSha256: string;
    confirmed: boolean;
  };
  "station.assistant.driver.capability.list": {
    draftId: string;
    expectedRevision: number;
    model: DesktopStructuredStationV1;
  };
  "station.assistant.driver.capability.get": {
    draftId: string;
    expectedRevision: number;
    model: DesktopStructuredStationV1;
    inventoryId: string;
  };
  "station.assistant.profile.preview": {
    draftId: string;
    expectedRevision: number;
    expectedRuntimeFingerprintHash?: string;
  };
  "station.assistant.revision.commit": {
    draftId: string;
    expectedRevision: number;
    validationToken: string;
  };
  "station.revision.list": Record<string, never>;
  "station.revision.get": { stationRevisionId: string };
  "station.revision.promote": { stationRevisionId: string };
  "station.safetyProvider.package.review": { sourcePath: string };
  "station.safetyProvider.package.install": { reviewToken: string; confirmed: true };
  "station.safetyProvider.package.list": Record<string, never>;
  "station.revision.executionTrust.review": { stationRevisionId: string };
  "station.revision.executionTrust.confirm": {
    stationRevisionId: string;
    confirmationToken: string;
    confirmed: boolean;
  };
  "station.driver.probe": { stationId: string; stationRevisionId: string };
  "station.connectivity.review": { stationId: string; stationRevisionId: string; driverRevisionId: string };
  "station.connectivity.confirm": {
    stationId: string;
    stationRevisionId: string;
    driverRevisionId: string;
    confirmationToken: string;
    confirmed: boolean;
  };
  "station.assistant.driver.review.confirm": {
    draftId: string;
    expectedRevision: number;
    attachmentId?: string;
    driverRevisionId: string;
    sourceSha256: string;
    reviewedDigest: string;
    policyRevision: "qdevbot.driver-review/1";
    confirmed: boolean;
  };
  "station.resource.discover": { explicitTcp?: { host: string; port: number } };
  "station.resource.identityQuery": { discoveryId: string; resourceId: string; confirmed: boolean };
  "station.draft.validate": { name: string; stationYaml: string; controlDescriptorJson?: string };
  "station.create": {
    name: string;
    stationYaml: string;
    controlDescriptorJson?: string;
    validatedHash: string;
  };
  "station.detail.get": { stationId: string };
  "station.health": { projectId: string; stationId: string; allowIdentityQueries: boolean };
  "notebook.flush": { projectId: string; experimentId: string };
  "notebook.summary": { projectId: string; experimentId: string };
  "project.files.list": { projectId: string; relativePath?: string };
  "project.files.read": { projectId: string; relativePath: string };
  "dashboard.layout.get": { projectId: string; experimentId: string };
  "dashboard.layout.save": { projectId: string; experimentId: string; layout: DesktopDashboardLayout };
  "dashboard.readbacks.set": {
    projectId: string;
    experimentId: string;
    readbacks: Array<{ instrument: string; parameter: string }>;
  };
  "dashboard.template.list": { projectId: string };
  "dashboard.template.save": {
    projectId: string;
    name: string;
    cards: DesktopDashboardLayout["cards"];
    confirmOverwrite?: boolean;
  };
  "dashboard.template.apply": { projectId: string; experimentId: string; templateId: string };
  "config.get": Record<string, never>;
  "config.saveProvider": {
    provider: string;
    baseUrl?: string;
    apiKey: string;
    defaultModel: string;
    thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  };
  "config.verifyProvider": { provider: string };
  "config.removeProvider": { provider: string; confirm: boolean };
  "instrmcp.config.get": Record<string, never>;
  "instrmcp.tool.setEnabled": { toolName: string; enabled: boolean };
  "instrmcp.paramFilter.save": { paramFilter: DesktopInstrMcpParamFilter };
  "model.list": { provider?: string };
  "audit.list": {
    projectId: string;
    experimentId: string;
    after?: string;
    limit?: number;
    categories?: DesktopAuditEntry["category"][];
    sessionId?: string;
    query?: string;
  };
  "rawLog.list": { projectId: string; experimentId: string };
  "rawLog.read": {
    projectId: string;
    experimentId: string;
    source: DesktopRawLogSource;
    after?: string;
    limit?: number;
  };
  "data.external.discover": {
    projectId: string;
    experimentId: string;
    sessionId?: string;
    sourcePath: string;
  };
  "data.external.read": {
    projectId: string;
    experimentId: string;
    sessionId?: string;
    sourcePath: string;
  };
  "data.external.copy": {
    projectId: string;
    experimentId: string;
    sessionId?: string;
    sourcePath: string;
    destinationKind: "data" | "artifacts";
    destinationName?: string;
  };
  "data.output.record": {
    projectId: string;
    experimentId: string;
    sessionId?: string;
    sourceKind: "measureit" | "qdevbot" | "instrmcp";
    relativePath: string;
  };
  "data.provenance.list": { projectId: string; experimentId: string };
  "diagnostics.summary": { projectId: string };
  "diagnostics.export": {
    projectId: string;
    destinationPath: string;
    confirmOverwrite?: boolean;
  };
}

export interface DesktopResponsePayloads {
  initialize: { capabilities: string[]; project: DesktopProjectSummary; runtime: DesktopRuntimeStatus };
  prompt: { accepted: true };
  complete: { candidates: Array<{ value: string; description: string }> };
  abort: { aborted: boolean };
  dispose: { disposed: true };
  "desktop.state.get": {
    project: DesktopProjectSummary | null;
    runtime: DesktopRuntimeStatus;
    selection: { experimentId: string | null; sessionId: string | null };
    harness: DesktopHarnessState | null;
    safety: DesktopSafetyState | null;
    observability: DesktopObservabilitySnapshot | null;
    tutorial: DesktopTutorialJourneyState | null;
  };
  "session.view.get": {
    sessionId: string;
    items: DesktopSessionViewItem[];
    truncated: boolean;
    harness: DesktopHarnessState;
  };
  "session.resume": { session: DesktopSessionSummary; runtime: DesktopRuntimeStatus };
  "session.stop": { session: DesktopSessionSummary; runtime: DesktopRuntimeStatus };
  "project.create": { project: DesktopProjectSummary };
  "project.open": { project: DesktopProjectSummary };
  "project.close": { closed: true };
  "project.recent.list": {
    projects: Array<{
      projectId: string;
      name: string;
      path: string;
      lastOpenedAt: string;
      available: boolean;
      pinned?: boolean;
      archivedAt?: string;
      deletedAt?: string;
    }>;
  };
  "project.recent.manage": { project: DesktopResponsePayloads["project.recent.list"]["projects"][number] };
  "tutorial.create": {
    project: DesktopProjectSummary;
    experiment: DesktopExperimentSummary;
    station: DesktopStationSummary;
    journey: DesktopTutorialJourneyState;
  };
  "tutorial.status": { journey: DesktopTutorialJourneyState };
  "tutorial.prompt": { accepted: true; runId: string; promptSha256: string };
  "tutorial.recovery.demonstrate": { runtime: DesktopRuntimeStatus };
  "tutorial.delete": { deleted: true; recoverable: true; recoveryPath: string };
  "experiment.create": { experiment: DesktopExperimentSummary };
  "experiment.manage": { experiment: DesktopExperimentSummary };
  "session.manage": { session: DesktopSessionSummary };
  "experiment.start": {
    session: DesktopSessionSummary;
    runtime: DesktopRuntimeStatus;
    /** Authoritative Experiment after any first-control Station freeze. */
    experiment: DesktopExperimentSummary;
    /** Authoritative Agent state captured after attachment; avoids a startup event race. */
    harness: DesktopHarnessState | null;
  };
  "experiment.stop": {
    session: DesktopSessionSummary;
    runtime: DesktopRuntimeStatus;
    finalReadbacks: Record<string, unknown>;
  };
  "experiment.stop.preview": {
    affectedTasks: Array<{ id: string; label: string; status: string }>;
    preserveDeclaredStateAllowed: boolean;
    safetyFinalizationSummary: string;
  };
  "experiment.emergencyStop": {
    operationId: string;
    session: DesktopSessionSummary;
    runtime: DesktopRuntimeStatus;
    safetyLock: boolean;
    safetyRuleId?: string;
    finalReadbacks: Record<string, unknown>;
    finalReadbackEvidence?: Array<{
      instrument: string;
      parameter: string;
      value?: unknown;
      observedAt?: string;
    }>;
    stepResults?: Array<{
      phase: "abort" | "finalize" | "read-final";
      stepId: string;
      status: "completed" | "failed" | "timed-out";
      detail: string;
    }>;
  };
  "runtime.status": { runtime: DesktopRuntimeStatus };
  "runtime.recover": { runtime: DesktopRuntimeStatus; stationHealth: DesktopStationHealth };
  "safety.status": { safety: DesktopSafetyState };
  "safety.resolve": {
    safety: DesktopSafetyState;
    runtime: DesktopRuntimeStatus;
    verificationReadbacks: Record<string, unknown>;
    verificationEvidence?: unknown;
  };
  "runtime.environment.list": { environments: DesktopRuntimeEnvironmentSummary[] };
  "runtime.environment.probe": { environment: DesktopRuntimeEnvironmentSummary };
  "runtime.environment.select": { environment: DesktopRuntimeEnvironmentSummary };
  "runtime.environment.fingerprint": { fingerprint: DesktopRuntimeFingerprint };
  "runtime.managed.status": { runtime: DesktopManagedRuntimeSummary };
  "runtime.managed.install": {
    runtime: DesktopManagedRuntimeSummary;
    environment: DesktopRuntimeEnvironmentSummary;
  };
  "station.import": { station: DesktopStationSummary };
  "station.manage": { station: DesktopStationSummary };
  "station.list": { stations: DesktopStationSummary[] };
  "station.endpoint.add": { station: DesktopStationSummary };
  "station.assistant.catalog": { catalog: DesktopStationAssistantCatalog };
  "station.assistant.draft.save": { draft: DesktopStationAssistantDraft };
  "station.assistant.import.open": { draft: DesktopStationAssistantDraft };
  "station.assistant.import.migration.get": {
    draft: DesktopStationAssistantDraft;
    migration: DesktopStationAssistantImportMigration;
    reviewedPackageCapabilities: DesktopInstalledPackageDriverReviewedCapability[];
  };
  "station.assistant.import.migration.apply": {
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate;
    migration: DesktopStationAssistantImportMigration;
  };
  "station.assistant.candidate.get": {
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate | null;
    stale: boolean;
  };
  "station.assistant.candidate.save": {
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate;
  };
  "station.assistant.draft.list": { drafts: DesktopStationAssistantDraft[] };
  "station.assistant.draft.get": { draft: DesktopStationAssistantDraft };
  "station.assistant.audit.list": { entries: DesktopStationAssistantAuditEntry[] };
  "station.assistant.driver.stage": { draft: DesktopStationAssistantDraft; driver: DesktopStationDriverRevisionWithSource };
  "station.assistant.driver.get": { draft: DesktopStationAssistantDraft; driver: DesktopStationDriverRevisionWithSource | null };
  "station.assistant.driver.attachment.stage": {
    draft: DesktopStationAssistantDraft;
    attachment: DesktopStationDriverAttachment;
    driver: DesktopStationDriverRevisionWithSource;
  };
  "station.assistant.driver.attachment.detach": { draft: DesktopStationAssistantDraft };
  "station.assistant.driver.attachment.list": {
    draft: DesktopStationAssistantDraft;
    attachments: Array<{ attachment: DesktopStationDriverAttachment; driver: DesktopStationDriverRevisionWithSource }>;
  };
  "station.assistant.driver.package.review": { review: DesktopInstalledPackageDriverReview };
  "station.assistant.driver.package.attach": {
    draft: DesktopStationAssistantDraft;
    attachment: DesktopInstalledPackageDriverAttachment;
  };
  "station.assistant.driver.package.capability.inspect": {
    inventory: DesktopInstalledPackageDriverCapabilityInventoryV1;
  };
  "station.assistant.driver.package.capability.review.confirm": {
    review: DesktopInstalledPackageDriverObservedParameterReviewV1;
  };
  "station.assistant.driver.capability.inspect": { inventory: DesktopStationDriverCapabilityInventoryV1 };
  "station.assistant.driver.capability.review.confirm": { review: DesktopStationDriverObservedParameterReviewV1 };
  "station.assistant.driver.capability.list": { capabilities: DesktopStationDriverCapabilityReviewSummary[] };
  "station.assistant.driver.capability.get": { capability: DesktopStationDriverReviewedCapability };
  "station.assistant.profile.preview": { preview: DesktopStationProfilePreview };
  "station.assistant.revision.commit": { revision: DesktopStationRevision };
  "station.revision.list": { revisions: DesktopStationRevision[] };
  "station.revision.get": { revision: DesktopStationRevision };
  "station.revision.promote": { station: DesktopStationSummary; promotion: DesktopStationPromotionEvidence };
  "station.safetyProvider.package.review": { review: DesktopStationSafetyProviderPackageReview };
  "station.safetyProvider.package.install": { package: DesktopStationSafetyProviderPackageSummary };
  "station.safetyProvider.package.list": { packages: DesktopStationSafetyProviderPackageSummary[] };
  "station.revision.executionTrust.review": { review: DesktopStationDriverExecutionTrustReview };
  "station.revision.executionTrust.confirm": { authorization: DesktopStationDriverExecutionAuthorization };
  "station.driver.probe": { station: DesktopStationSummary; probe: DesktopStationDriverProbeEvidence };
  "station.connectivity.review": { review: DesktopStationConnectivityReview };
  "station.connectivity.confirm": { evidence: DesktopStationConnectivityEvidence };
  "station.assistant.driver.review.confirm": { draft: DesktopStationAssistantDraft };
  "station.resource.discover": { discovery: DesktopStationResourceDiscovery };
  "station.resource.identityQuery": {
    resource: DesktopStationResource;
    identity: string;
    query: "*IDN?";
    operationId: string;
  };
  "station.draft.validate": { validation: DesktopStationDraftValidation };
  "station.create": { station: DesktopStationSummary };
  "station.detail.get": DesktopStationDetail;
  "station.health": { station: DesktopStationSummary; health: DesktopStationHealth };
  "notebook.flush": { notebookPath: string; saved: true };
  "notebook.summary": { notebook: DesktopNotebookSummary };
  "project.files.list": {
    entries: Array<{ name: string; path: string; type: "file" | "directory"; modifiedAt: string }>;
  };
  "project.files.read": {
    file: { path: string; content: string; encoding: "utf8"; size: number; modifiedAt: string; sha256: string };
  };
  "dashboard.layout.get": { layout: DesktopDashboardLayout | null };
  "dashboard.layout.save": { layout: DesktopDashboardLayout };
  "dashboard.readbacks.set": { accepted: number; active: boolean };
  "dashboard.template.list": { templates: DesktopDashboardTemplate[] };
  "dashboard.template.save": { template: DesktopDashboardTemplate | null; overwriteRequired: boolean };
  "dashboard.template.apply": { layout: DesktopDashboardLayout };
  "config.get": {
    configuredProviders: Array<{
      provider: string;
      baseUrl?: string;
      hasCredential: boolean;
      credentialIssue?: "environment-missing" | "invalid";
    }>;
    defaultModel?: string;
    thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
    environment?: DesktopRuntimeEnvironmentSummary;
  };
  "config.saveProvider": {
    saved: true;
    provider: string;
    defaultModel: string;
    thinkingLevel: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
  };
  "config.verifyProvider": {
    provider: string;
    reachable: boolean;
    credentialAccepted: boolean;
    configuredModelAvailable: boolean;
    latencyMs: number;
    message: string;
  };
  "config.removeProvider": { removed: true; provider: string; defaultModel?: string };
  "instrmcp.config.get": { config: DesktopInstrMcpConfiguration };
  "instrmcp.tool.setEnabled": { config: DesktopInstrMcpConfiguration };
  "instrmcp.paramFilter.save": { config: DesktopInstrMcpConfiguration };
  "model.list": {
    models: Array<{ provider: string; modelId: string; name: string; reasoning: boolean }>;
  };
  "audit.list": { entries: DesktopAuditEntry[]; next?: string };
  "rawLog.list": { logs: DesktopRawLogDescriptor[] };
  "rawLog.read": { records: DesktopRawLogRecord[]; next?: string };
  "data.external.discover": {
    provenance: DesktopDataProvenanceEntry;
    sourceType: "file" | "directory";
  };
  "data.external.read": {
    file: { path: string; content: string; encoding: "utf8"; size: number; modifiedAt: string };
    provenance: DesktopDataProvenanceEntry;
  };
  "data.external.copy": { provenance: DesktopDataProvenanceEntry };
  "data.output.record": { provenance: DesktopDataProvenanceEntry };
  "data.provenance.list": { entries: DesktopDataProvenanceEntry[] };
  "diagnostics.summary": { diagnostics: DesktopDiagnosticsSummary };
  "diagnostics.export": {
    path: string;
    sha256: string;
    size: number;
    logCount: number;
    uploaded: false;
  };
}

export type DesktopRequestMethod = keyof DesktopRequestPayloads;

export interface DesktopRequest<M extends DesktopRequestMethod = DesktopRequestMethod> {
  schemaVersion: typeof DESKTOP_SCHEMA_VERSION;
  requestId: string;
  sessionId: string | null;
  method: M;
  payload: DesktopRequestPayloads[M];
}

export interface DesktopResponse<M extends DesktopRequestMethod = DesktopRequestMethod> {
  schemaVersion: typeof DESKTOP_SCHEMA_VERSION;
  requestId: string;
  sessionId: string | null;
  ok: boolean;
  payload?: DesktopResponsePayloads[M];
  error?: { code: string; message: string; recoverable: boolean; details?: unknown };
}

export interface DesktopAuditEntry {
  auditId: string;
  occurredAt: string;
  requestId?: string;
  sessionId?: string;
  operationId?: string;
  category:
    | "agent"
    | "station"
    | "consent"
    | "tool"
    | "lifecycle"
    | "data"
    | "safety"
    | "recovery";
  summary: string;
  details?: Record<string, unknown>;
}

export interface DesktopDataProvenanceEntry {
  provenanceId: string;
  experimentId: string;
  sessionId?: string;
  operation: "discover" | "read" | "copy" | "output";
  sourceKind: "external" | "measureit" | "qdevbot" | "instrmcp";
  sourcePath: string;
  observedAt: string;
  sourceModifiedAt: string;
  sourceSize?: number;
  destinationPath?: string;
  copiedAt?: string;
  sha256?: string;
  outputId?: string;
  measurementId?: string;
}

export interface DesktopDiagnosticsSummary {
  privacy: {
    telemetryEnabled: false;
    supportBackendConfigured: false;
    automaticUpdatesEnabled: false;
    exportIsLocalOnly: true;
  };
  adapter: { version: string; schemaVersion: typeof DESKTOP_SCHEMA_VERSION };
  codeOss: { revision: string };
  runtime?: DesktopRuntimeEnvironmentSummary;
}

export interface DesktopEventPayloads {
  "agent.message.delta": { text: string };
  "agent.thinking.delta": { text: string };
  "agent.tool.started": { toolCallId: string; name: string; input: unknown };
  "agent.tool.updated": { toolCallId: string; name: string; partialResult: unknown };
  "agent.tool.completed": { toolCallId: string; name: string; output: unknown; isError: boolean };
  "agent.turn.started": Record<string, never>;
  "agent.turn.completed": { usage?: Record<string, number>; finalText?: string };
  "agent.error": { message: string; recoverable: boolean };
  "agent.view.clear": Record<string, never>;
  "experiment.exit.requested": { source: "slash-command" };
  "desktop.settings.requested": { section: "instrmcp" };
  "harness.state": DesktopHarnessState;
  "approval.pending": {
    approvalId: string;
    summary: string;
    sessionScopedAlwaysAllow: boolean;
    authority?: {
      source: "jupyter-runtime";
      actionId: string;
      operation: string;
      toolName: string;
      detailsSha256: string;
    };
  };
  "approval.resolved": {
    approvalId: string;
    decision: "denied" | "allowed" | "always-allowed-session" | "expired";
    authority?: { source: "jupyter-runtime"; actionId: string };
  };
  "project.updated": { project: DesktopProjectSummary };
  "tutorial.updated": { journey: DesktopTutorialJourneyState };
  "project.server.ready": { projectId: string; jupyterLabUrl: string; processState: string };
  "experiment.control.frontend.required": {
    experimentId: string;
    sessionId: string;
    controlKernelId: string;
    jupyterLabUrl: string;
    notebookPath: string;
  };
  "experiment.control.frontend.attested": {
    experimentId: string;
    sessionId: string;
    controlKernelId: string;
  };
  "experiment.control.frontend.safety-only": {
    experimentId: string;
    sessionId: string;
    controlKernelId: string;
    normalWritesAllowed: false;
  };
  "experiment.control.ready": {
    experimentId: string;
    sessionId: string;
    controlKernelId: string;
    instrMcpEndpoint: DesktopMcpEndpoint;
    stationSnapshotId: string;
  };
  "experiment.control.safety-only.ready": {
    experimentId: string;
    sessionId: string;
    controlKernelId: string;
    instrMcpEndpoint: DesktopMcpEndpoint;
    stationSnapshotId: string;
    normalWritesAllowed: false;
    agentAvailable: false;
  };
  "experiment.analysis.ready": {
    experimentId: string;
    sessionId: string;
    analysisKernelId: string;
    instrumentControl: false;
  };
  "station.health": DesktopStationHealth;
  "runtime.failed": {
    component: string;
    summary: string;
    recoverable: boolean;
    affectedSessionId?: string;
    operationId?: string;
    timeoutMs?: number;
    detail?: string;
  };
  "runtime.recovered": { component: string; stationHealth: DesktopStationHealth; sessionId?: string };
  "runtime.setup.progress": {
    phase: "verify" | "extract" | "probe" | "activate" | "complete";
    completed: number;
    total: number;
    summary: string;
  };
  "safety.locked": {
    operationId: string;
    failedInstruments: string[];
    lastReadings: Record<string, unknown>;
    summary: string;
  };
  "safety.resolved": { experimentId: string; verificationReadbacks: Record<string, unknown> };
  "experiment.stopped": {
    source: "user" | "switch" | "project-close" | "exit" | "emergency";
    taskStatus: string;
    safetyFinalization: "completed" | "failed" | "not-required";
    finalReadbacks: Record<string, unknown>;
  };
  "audit.appended": { entry: DesktopAuditEntry };
  "measurement.progress": {
    revision?: number;
    measurementId: string;
    completed: number;
    total: number;
    unit?: string;
    status: "queued" | "running" | "completed" | "failed" | "aborted";
  };
  "measurement.series": {
    revision?: number;
    measurementId: string;
    channel: string;
    points: Array<{ x: number; y: number }>;
    append: boolean;
  };
  "measurement.map": {
    revision?: number;
    measurementId: string;
    xChannel: string;
    yChannel: string;
    valueChannel: string;
    width: number;
    height: number;
    values: number[];
  };
  "data.output.created": {
    outputId: string;
    measurementId: string;
    relativePath: string;
    sourceKind: "measureit" | "qdevbot" | "instrmcp";
    contentSha256: string;
  };
  "notebook.evidence": {
    relativePath: string;
    contentSha256: string;
    codeCellCount: number;
    executedCodeCells: number;
    outputCount: number;
    errorOutputCount: number;
    tutorialRunIds: string[];
  };
  "instrument.readings": {
    revision?: number;
    checkedAt: string;
    readings: Array<{ instrumentId: string; values: Record<string, string | number | boolean | null> }>;
  };
  notification: { severity: "info" | "success" | "warning" | "error"; title: string; body: string };
}

export type DesktopEventType = keyof DesktopEventPayloads;

export interface DesktopEvent<E extends DesktopEventType = DesktopEventType> {
  schemaVersion: typeof DESKTOP_SCHEMA_VERSION;
  eventId: string;
  requestId: string | null;
  sessionId: string | null;
  projectId: string | null;
  experimentId: string | null;
  eventType: E;
  occurredAt: string;
  payload: DesktopEventPayloads[E];
}

export function isDesktopRequest(value: unknown): value is DesktopRequest {
  if (!value || typeof value !== "object") return false;
  const request = value as Partial<DesktopRequest>;
  return (
    request.schemaVersion === DESKTOP_SCHEMA_VERSION &&
    typeof request.requestId === "string" &&
    (request.sessionId === null || typeof request.sessionId === "string") &&
    typeof request.method === "string" &&
    request.method in DESKTOP_REQUEST_METHODS &&
    Boolean(request.payload) &&
    typeof request.payload === "object"
  );
}

export const DESKTOP_REQUEST_METHODS: Readonly<Record<DesktopRequestMethod, true>> = {
  initialize: true,
  prompt: true,
  complete: true,
  abort: true,
  dispose: true,
  "desktop.state.get": true,
  "session.view.get": true,
  "session.resume": true,
  "session.stop": true,
  "project.create": true,
  "project.open": true,
  "project.close": true,
  "project.recent.list": true,
  "project.recent.manage": true,
  "tutorial.create": true,
  "tutorial.status": true,
  "tutorial.prompt": true,
  "tutorial.recovery.demonstrate": true,
  "tutorial.delete": true,
  "experiment.create": true,
  "experiment.manage": true,
  "session.manage": true,
  "experiment.start": true,
  "experiment.stop": true,
  "experiment.stop.preview": true,
  "experiment.emergencyStop": true,
  "runtime.status": true,
  "runtime.recover": true,
  "safety.status": true,
  "safety.resolve": true,
  "runtime.environment.list": true,
  "runtime.environment.probe": true,
  "runtime.environment.select": true,
  "runtime.environment.fingerprint": true,
  "runtime.managed.status": true,
  "runtime.managed.install": true,
  "station.import": true,
  "station.list": true,
  "station.manage": true,
  "station.endpoint.add": true,
  "station.assistant.catalog": true,
  "station.assistant.draft.save": true,
  "station.assistant.import.open": true,
  "station.assistant.import.migration.get": true,
  "station.assistant.import.migration.apply": true,
  "station.assistant.candidate.get": true,
  "station.assistant.candidate.save": true,
  "station.assistant.draft.list": true,
  "station.assistant.draft.get": true,
  "station.assistant.audit.list": true,
  "station.assistant.driver.stage": true,
  "station.assistant.driver.get": true,
  "station.assistant.driver.attachment.stage": true,
  "station.assistant.driver.attachment.detach": true,
  "station.assistant.driver.attachment.list": true,
  "station.assistant.driver.package.review": true,
  "station.assistant.driver.package.attach": true,
  "station.assistant.driver.package.capability.inspect": true,
  "station.assistant.driver.package.capability.review.confirm": true,
  "station.assistant.driver.capability.inspect": true,
  "station.assistant.driver.capability.review.confirm": true,
  "station.assistant.driver.capability.list": true,
  "station.assistant.driver.capability.get": true,
  "station.assistant.profile.preview": true,
  "station.assistant.revision.commit": true,
  "station.revision.list": true,
  "station.revision.get": true,
  "station.revision.promote": true,
  "station.safetyProvider.package.review": true,
  "station.safetyProvider.package.install": true,
  "station.safetyProvider.package.list": true,
  "station.revision.executionTrust.review": true,
  "station.revision.executionTrust.confirm": true,
  "station.driver.probe": true,
  "station.connectivity.review": true,
  "station.connectivity.confirm": true,
  "station.assistant.driver.review.confirm": true,
  "station.resource.discover": true,
  "station.resource.identityQuery": true,
  "station.draft.validate": true,
  "station.create": true,
  "station.detail.get": true,
  "station.health": true,
  "notebook.flush": true,
  "notebook.summary": true,
  "project.files.list": true,
  "project.files.read": true,
  "dashboard.layout.get": true,
  "dashboard.layout.save": true,
  "dashboard.readbacks.set": true,
  "dashboard.template.list": true,
  "dashboard.template.save": true,
  "dashboard.template.apply": true,
  "config.get": true,
  "config.saveProvider": true,
  "config.verifyProvider": true,
  "config.removeProvider": true,
  "instrmcp.config.get": true,
  "instrmcp.tool.setEnabled": true,
  "instrmcp.paramFilter.save": true,
  "model.list": true,
  "audit.list": true,
  "rawLog.list": true,
  "rawLog.read": true,
  "data.external.discover": true,
  "data.external.read": true,
  "data.external.copy": true,
  "data.output.record": true,
  "data.provenance.list": true,
  "diagnostics.summary": true,
  "diagnostics.export": true,
};

/**
 * Methods that the current adapter actually handles. Keep this separate from
 * the schema registry so a planned request type is never advertised as a live
 * product capability.
 */
export const DESKTOP_ADAPTER_CAPABILITIES = Object.freeze(
  Object.keys(DESKTOP_REQUEST_METHODS),
);
