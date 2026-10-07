/**
 * UI-only mock transport. Exists for exactly two purposes: the Vite dev
 * server and pure component tests. It is never shipped in the extension
 * bundle and never imported by component code — components only see
 * DesktopClient. The integration tests run the same client against the real
 * DesktopAdapter instead (tests/desktop-ui/test-adapter-integration.ts).
 */

import type {
  DesktopDashboardLayout,
  DesktopEvent,
  DesktopEventPayloads,
  DesktopEventType,
  DesktopHarnessState,
  DesktopInstrMcpConfiguration,
  DesktopLibraryAction,
  DesktopManagedRuntimeSummary,
  DesktopObservabilitySnapshot,
  DesktopDashboardTemplate,
  DesktopProjectSummary,
  DesktopRequest,
  DesktopRequestPayloads,
  DesktopResponse,
  DesktopResponsePayloads,
  DesktopRuntimeEnvironmentSummary,
  DesktopRuntimeFingerprint,
  DesktopRuntimeStatus,
  DesktopSafetyState,
  DesktopStationAssistantAuditEntry,
  DesktopStationAssistantCatalog,
  DesktopStationAssistantDraft,
  DesktopStationAssistantImportSource,
  DesktopStationAssistantProfileCandidate,
  DesktopStationControlDescriptorV1,
  DesktopStationConnectivityEvidence,
  DesktopStationConnectivityReview,
  DesktopStationDriverAttachment,
  DesktopStationDriverEvidence,
  DesktopStationDriverExecutionAuthorization,
  DesktopStationDriverExecutionTrustAuthority,
  DesktopStationDriverExecutionTrustReview,
  DesktopStationDriverProbeEvidence,
  DesktopStationDriverReview,
  DesktopStationDriverRevisionWithSource,
  DesktopStationDriverSourceOrigin,
  DesktopStationDriverStaticScanV2,
  DesktopStationProfileDriverBinding,
  DesktopStationProfilePreview,
  DesktopStationPromotionEvidence,
  DesktopStationRevision,
  DesktopStationSummary,
  DesktopTutorialJourneyState,
} from "../../../../src/desktop/contract";
import type {
  DesktopStationValueV1,
  DesktopStructuredStationV1,
} from "../../../../src/desktop/station-yaml-builder-service";
import {
  ADAPTER_CAPABILITIES,
  FIXTURE_SLASH_CANDIDATES,
  fixtureAuditLog,
  fixtureConfig,
  fixtureDriverSourceDmm,
  fixtureDriverSourceLockin,
  fixtureHarnessState,
  fixtureManagedRuntime,
  fixtureModels,
  fixtureProject,
  fixtureRecentProjects,
  fixtureRuntime,
  fixtureStationCatalog,
  fixtureStationHealth,
  fixtureStations,
  fixtureTutorialProject,
} from "./fixtures";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopConnectionIssue,
  type DesktopTransport,
} from "./types";
import { sha256HexUtf8 } from "../state/sha256";

type CapabilityInventory = DesktopResponsePayloads["station.assistant.driver.capability.inspect"]["inventory"];
type CapabilityReview = DesktopResponsePayloads["station.assistant.driver.capability.review.confirm"]["review"];
type CapabilityReviewSummary = DesktopResponsePayloads["station.assistant.driver.capability.list"]["capabilities"][number];
type ReviewedCapability = DesktopResponsePayloads["station.assistant.driver.capability.get"]["capability"];

export interface MockTransportOptions {
  /** Milliseconds between scripted events. Use 0 in tests, ~250 for humans. */
  latency?: number;
  stationCatalog?: DesktopStationAssistantCatalog;
  models?: DesktopResponsePayloads["model.list"]["models"];
  safetyProviderPackages?: DesktopResponsePayloads["station.safetyProvider.package.list"]["packages"];
  stations?: DesktopStationSummary[];
}

/** Same text as the backend's RETIRED_CONTROL_EXPERIMENT_MESSAGE (lifecycle-supervisor.ts). */
const MOCK_RETIRED_CONTROL_MESSAGE =
  "This Experiment's safety lock was resolved with a corrected Station, so its old frozen Station no longer controls instruments. Start a new Experiment with the corrected Station. This Experiment's history, Notebook, data, and analysis Sessions remain available.";

// ---------- Station Assistant fixtures (drafts / drivers / reviews / previews) ----------

const MOCK_SCAN_POLICY = "qdevbot.driver-static-scan/2" as const;
const MOCK_REVIEW_POLICY = "qdevbot.driver-review/1" as const;
const MOCK_REVISION_POLICY = "qdevbot.station-revision/1" as const;
const MOCK_BUILDER_POLICY = "qdevbot.station-yaml-builder/1" as const;
const MOCK_YAML_POLICY = "qdevbot.station-yaml/1+yaml@2.8.2" as const;
const MOCK_STATIC_CAPABILITY_POLICY = "qdevbot.driver-static-capability/1" as const;
const MOCK_TOKEN_TTL_MS = 15 * 60 * 1_000;

/**
 * Deterministic fixture-grade 64-hex digest. NOT a cryptographic hash — it
 * only exists so mock identities look like the backend's SHA-256 strings.
 */
function fixtureHash(input: string): string {
  let seed = 0x811c9dc5;
  for (let index = 0; index < input.length; index += 1) {
    seed ^= input.charCodeAt(index);
    seed = Math.imul(seed, 0x01000193) >>> 0;
  }
  let state = seed || 0x9e3779b9;
  let output = "";
  while (output.length < 64) {
    state ^= (state << 13) >>> 0;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= (state << 5) >>> 0;
    state >>>= 0;
    output += state.toString(16).padStart(8, "0");
  }
  return output.slice(0, 64);
}

let mockUuidCounter = 0;

function mockUuid(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoApi?.randomUUID) return cryptoApi.randomUUID();
  mockUuidCounter += 1;
  const hex = fixtureHash(`mock-uuid-${mockUuidCounter}`).slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

interface MockAssistantStoredAttachment {
  attachmentId: string;
  driverRevisionId: string;
  reviewId?: string;
}

interface MockAssistantStoredDraft {
  draftId: string;
  revision: number;
  name: string;
  importSource?: DesktopStationAssistantImportSource;
  attachments: MockAssistantStoredAttachment[];
  createdAt: string;
  updatedAt: string;
}

interface MockAssistantPreviewToken {
  token: string;
  draftId: string;
  expectedRevision: number;
  expiresAt: string;
  state: "active" | "committed";
  draftSnapshotHash: string;
  proposedStationRevisionId: string;
  controlDescriptorSha256: string | null;
  preview: DesktopStationProfilePreview;
  committedRevision?: DesktopStationRevision;
}

/** Failure with a wire code, caught by the assistant handler wrapper. */
class MockAssistantError extends Error {
  constructor(
    message: string,
    readonly code: string = "ASSISTANT_ERROR",
    readonly recoverable: boolean = true,
  ) {
    super(message);
  }
}

/** Regex-based, execution-free stand-in for the backend's Python AST scan. */
function scanFixtureDriverSource(source: string, className: string): DesktopStationDriverStaticScanV2 & { entryPointFound: boolean } {
  const classNames = [...source.matchAll(/^class\s+([A-Za-z_][A-Za-z0-9_]*)/gm)].map((match) => match[1]!);
  const imports = [...source.matchAll(/^(?:from\s+([\w.]+)\s+import\s|import\s+([\w.]+))/gm)]
    .map((match) => (match[1] ?? match[2])!)
    .filter(Boolean);
  const parameterHints = [...source.matchAll(/add_parameter\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]/g)].map((match) => match[1]!);
  const classMatch = source.match(new RegExp(`^class\\s+${className}[^\\n]*\\n`, "m"));
  const classBody = classMatch
    ? source.slice(classMatch.index! + classMatch[0].length).split(/^class\s/m, 1)[0] ?? ""
    : "";
  const initMatch = classBody.match(/def\s+__init__\s*\(\s*self\s*((?:[^()]|\([^()]*\))*)\)\s*:/);
  const keywordConstructorArguments: string[] = [];
  const requiredKeywordConstructorArguments: string[] = [];
  let variadicPositional = false;
  let variadicKeyword = false;
  if (initMatch) {
    for (const rawArgument of (initMatch[1] ?? "").split(",")) {
      const argument = rawArgument.trim();
      if (!argument) continue;
      if (argument.startsWith("**")) {
        variadicKeyword = true;
        continue;
      }
      if (argument.startsWith("*")) {
        variadicPositional = true;
        continue;
      }
      const name = argument.split("=")[0]!.trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) continue;
      keywordConstructorArguments.push(name);
      if (!argument.includes("=")) requiredKeywordConstructorArguments.push(name);
    }
  }
  const publicMethods = [...classBodyMatchAll(classBody)]
    .filter((name) => !name.startsWith("_"));
  return {
    userDriverCodeExecuted: false,
    entryPointFound: classNames.filter((candidate) => candidate === className).length === 1,
    classNames: [...new Set(classNames)].sort(),
    imports: [...new Set(imports)].sort(),
    constructorState: initMatch ? "declared" : "inherited-unknown",
    keywordConstructorArguments: [...new Set(keywordConstructorArguments)],
    requiredKeywordConstructorArguments: [...new Set(requiredKeywordConstructorArguments)],
    positionalOnlyConstructorArguments: [],
    requiredPositionalOnlyArguments: [],
    variadicPositional,
    variadicKeyword,
    parameterHints: [...new Set(parameterHints)].sort(),
    publicMethods: [...new Set(publicMethods)].sort(),
    requiresRuntimeInstantiationForCapabilities: true,
  };
}

function classBodyMatchAll(classBody: string): string[] {
  return [...classBody.matchAll(/^ {4}def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)].map((match) => match[1]!);
}

function yamlScalar(value: DesktopStationValueV1): string {
  switch (value.kind) {
    case "null":
      return "null";
    case "boolean":
      return value.value ? "true" : "false";
    case "number":
      return String(value.value);
    case "string":
      return JSON.stringify(value.value);
    case "list":
      return `[${value.items.map(yamlScalar).join(", ")}]`;
    case "map":
      return `{${value.entries.map((entry) => `${entry.key}: ${yamlScalar(entry.value)}`).join(", ")}}`;
  }
}

/** Readable YAML rendering of the structured model (fixture-grade, not the backend emitter). */
function renderFixtureStationYaml(
  model: DesktopStructuredStationV1,
  driversByRevision: Map<string, DesktopStationDriverRevisionWithSource>,
): string {
  const lines: string[] = ["instruments:"];
  for (const instrument of model.instruments) {
    const driver = driversByRevision.get(instrument.driverRevisionId)!;
    lines.push(`  ${instrument.name}:`);
    lines.push(`    type: ${driver.moduleName}.${driver.className}`);
    if (instrument.address !== undefined) lines.push(`    address: ${JSON.stringify(instrument.address)}`);
    if (instrument.port !== undefined) lines.push(`    port: ${instrument.port}`);
    if (instrument.init.length > 0) {
      lines.push("    init:");
      for (const entry of instrument.init) lines.push(`      ${entry.name}: ${yamlScalar(entry.value)}`);
    }
    if (instrument.parameters.length > 0) {
      lines.push("    parameters:");
      for (const parameter of instrument.parameters) {
        lines.push(`      ${parameter.path}:`);
        if (parameter.alias !== undefined) lines.push(`        alias: ${JSON.stringify(parameter.alias)}`);
        if (parameter.label !== undefined) lines.push(`        label: ${JSON.stringify(parameter.label)}`);
        if (parameter.unit !== undefined) lines.push(`        unit: ${JSON.stringify(parameter.unit)}`);
        if (parameter.limits !== undefined) lines.push(`        limits: [${parameter.limits[0]}, ${parameter.limits[1]}]`);
        if (parameter.interDelay !== undefined) lines.push(`        inter_delay: ${parameter.interDelay}`);
        if (parameter.postDelay !== undefined) lines.push(`        post_delay: ${parameter.postDelay}`);
        if (parameter.offset !== undefined) lines.push(`        offset: ${parameter.offset}`);
        if (parameter.scale !== undefined) lines.push(`        scale: ${parameter.scale}`);
        if (parameter.step !== undefined) lines.push(`        step: ${parameter.step}`);
      }
    }
  }
  return `${lines.join("\n")}\n`;
}

let eventSeq = 0;

export class MockTransport implements DesktopTransport {
  private readonly latency: number;
  private readonly listeners = new Set<(event: DesktopEvent) => void>();
  private readonly connectionIssueListeners = new Set<(issue: DesktopConnectionIssue) => void>();
  private timers: ReturnType<typeof setTimeout>[] = [];
  private project: DesktopProjectSummary = fixtureProject();
  private config = fixtureConfig();
  private instrMcpConfig: DesktopInstrMcpConfiguration = {
    available: true,
    connected: true,
    tools: [
      { name: "get_parameter", description: "Read an instrument parameter", enabled: true, policyLocked: false },
      { name: "set_parameter", description: "Set an approved instrument parameter", enabled: true, policyLocked: true },
    ],
    instruments: [
      {
        name: "vi-mapper",
        type: "qcodes.instrument_drivers.mock.MockParabola",
        parameters: ["field_T", "vti_K"],
        parameterMetadata: {
          field_T: { alias: "field", label: "Magnetic field", unit: "T" },
        },
      },
      { name: "lockin", type: "qcodes.instrument_drivers.mock.MockLockin", parameters: ["x_uV"] },
    ],
    paramFilter: { enabled: true, drivers: {} },
  };
  private runtime = fixtureRuntime();
  private readonly stations: DesktopStationSummary[];
  private recents = fixtureRecentProjects();
  private layouts = new Map<string, DesktopDashboardLayout>();
  private templates = new Map<string, DesktopDashboardTemplate>();
  private readingsTick = 0;
  private lastValidatedHash: string | undefined;
  private safety: DesktopSafetyState = { safetyLock: false };
  private auditLog = fixtureAuditLog("squid-tip-vi-sweep-a1b2c3d4");
  private provenance: DesktopResponsePayloads["data.provenance.list"]["entries"] = [];
  /** Authoritative daemon state served by desktop.state.get. */
  private authoritative: {
    project: DesktopProjectSummary | null;
    runtime: DesktopRuntimeStatus;
    selection: { experimentId: string | null; sessionId: string | null };
    harness: DesktopHarnessState | null;
    safety: DesktopSafetyState | null;
    observability: DesktopObservabilitySnapshot | null;
    tutorial: DesktopTutorialJourneyState | null;
  } = {
    project: null,
    runtime: { projectServer: "stopped", agent: "stopped", kernel: "stopped", instrMcp: "disconnected", safetyLock: false },
    selection: { experimentId: null, sessionId: null },
    harness: null,
    safety: null,
    observability: null,
    tutorial: null,
  };
  /** The mock's in-memory Tutorial journey (mirrors the backend phase machine). */
  private tutorialJourney: DesktopTutorialJourneyState | null = null;
  /** Test hook: stage a non-empty Tutorial directory (create must refuse). */
  nextTutorialDirNonEmpty = false;
  private managed: DesktopManagedRuntimeSummary = fixtureManagedRuntime("ready");
  private environments: DesktopRuntimeEnvironmentSummary[] = [
    fixtureConfig().environment!,
    {
      kind: "conda",
      path: "/Users/scientist/miniforge3/envs/instrMCPdev",
      pythonPath: "/Users/scientist/miniforge3/envs/instrMCPdev/bin/python",
      selected: false,
      status: "ready",
      versions: { python: "3.11.9", qcodes: "0.56.0", instrmcp: "2.4.4" },
      issues: [],
    },
    {
      kind: "venv",
      path: "/Users/scientist/venvs/old-qcodes",
      pythonPath: "/Users/scientist/venvs/old-qcodes/bin/python",
      selected: false,
      status: "incompatible",
      versions: { python: "3.9.7", qcodes: "0.38.0" },
      issues: ["qcodes 0.38.0 is below the required 0.56.0"],
    },
  ];
  private projectActive = false;
  private sessionCounter = 0;
  private activeSessionId: string | null = null;
  private streaming = false;
  private readonly stationCatalog: DesktopStationAssistantCatalog;
  // Station Assistant: in-memory draft/driver/review/token store mirroring the
  // backend's CAS (expectedRevision) and preview-token semantics.
  private readonly assistantDrafts = new Map<string, MockAssistantStoredDraft>();
  private readonly assistantDrivers = new Map<string, DesktopStationDriverRevisionWithSource>();
  private readonly assistantReviews = new Map<string, DesktopStationDriverReview>();
  private readonly assistantAudit = new Map<string, DesktopStationAssistantAuditEntry[]>();
  private readonly assistantCandidates = new Map<string, DesktopStationAssistantProfileCandidate>();
  private readonly assistantTokens = new Map<string, MockAssistantPreviewToken>();
  /** Execution-trust challenges (token → pending confirmation) and recorded authorizations. */
  private readonly executionTrustChallenges = new Map<
    string,
    { stationRevisionId: string; expiresAt: string; authoritySha256: string }
  >();
  private readonly executionAuthorizations = new Map<string, DesktopStationDriverExecutionAuthorization>();
  private readonly modelCatalog: DesktopResponsePayloads["model.list"]["models"];
  private safetyProviderPackages: DesktopResponsePayloads["station.safetyProvider.package.list"]["packages"];
  private pendingSafetyProviderReview:
    DesktopResponsePayloads["station.safetyProvider.package.review"]["review"] | null = null;
  /** Capability inventories (by inventoryId) and confirmed reviews (by inventoryId and by preview lookup key). */
  private readonly capabilityInventories = new Map<string, CapabilityInventory>();
  private readonly capabilityReviews = new Map<string, CapabilityReview>();
  private readonly capabilityReviewByQuery = new Map<string, { inventory: CapabilityInventory; review: CapabilityReview }>();
  private assistantTokenCounter = 0;
  /** Committed immutable revisions, transport-scoped: two DesktopStore
   * instances sharing this transport both discover them (restart semantics). */
  private readonly assistantRevisions = new Map<string, DesktopStationRevision>();
  private readonly assistantRevisionMeta = new Map<string, { qcodesValidatedHash: string; manifestSha256: string }>();

  constructor(options: MockTransportOptions = {}) {
    this.latency = options.latency ?? 250;
    this.stationCatalog = structuredClone(options.stationCatalog ?? fixtureStationCatalog());
    this.modelCatalog = structuredClone(options.models ?? fixtureModels().models);
    this.safetyProviderPackages = structuredClone(options.safetyProviderPackages ?? []);
    this.stations = structuredClone(options.stations ?? fixtureStations());
  }

  onEvent(listener: (event: DesktopEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onConnectionIssue(listener: (issue: DesktopConnectionIssue) => void): () => void {
    this.connectionIssueListeners.add(listener);
    return () => this.connectionIssueListeners.delete(listener);
  }

  /** Deterministic test/dev hook for the trusted extension-host connection state. */
  emitConnectionIssue(issue: DesktopConnectionIssue): void {
    for (const listener of this.connectionIssueListeners) listener(issue);
  }

  /** Test hook: stage the managed-runtime state (bundle-missing, …). */
  setManagedState(state: DesktopManagedRuntimeSummary["state"]): void {
    this.managed = fixtureManagedRuntime(state);
  }

  /** Test hook: model a clean profile before any explicit runtime choice. */
  clearEnvironmentSelection(): void {
    this.environments = this.environments.map((environment) => ({ ...environment, selected: false }));
  }

  /** Test hook: stage the authoritative daemon state for bootstrap tests. */
  setAuthoritativeState(patch: Partial<MockTransport["authoritative"]>): void {
    const next = { ...this.authoritative, ...patch };
    // Invariant: a null Project can never still own a control Experiment.
    if (next.project === null && next.runtime.controlExperimentId) {
      throw new Error("Invalid authoritative state: project is null but controlExperimentId is set.");
    }
    this.authoritative = next;
    if (patch.project) this.project = patch.project;
    if (patch.runtime) this.runtime = patch.runtime;
  }

  /** Deterministic test/dev hook for explicitly correlated background events. */
  emitForSession<E extends DesktopEventType>(
    eventType: E,
    payload: DesktopEventPayloads[E],
    context: { sessionId: string | null; experimentId: string | null },
  ): void {
    this.emit(eventType, payload, context);
  }

  /** Mirrors the backend's S12 guard (lifecycle assertControlNotRetired). */
  private controlRetired(experimentId: string): boolean {
    return Boolean(this.safety.retiredControlExperiments?.some((entry) => entry.experimentId === experimentId));
  }

  /** Mirrors the adapter's assertRuntimeInactive refusal semantics. */
  private refuseWhenActive(action: string): DesktopResponse | null {
    if (!this.projectActive) return null;
    return {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "mock",
      sessionId: this.activeSessionId,
      ok: false,
      error: {
        code: "RUNTIME_ACTIVE",
        message: `Close the active Project runtime before ${action}.`,
        recoverable: true,
      },
    };
  }

  private applyLibraryAction(
    item: { pinned?: boolean; archivedAt?: string; deletedAt?: string },
    action: DesktopLibraryAction,
  ): void {
    if (!["pin", "unpin", "archive", "delete", "restore"].includes(action)) {
      throw new Error("Unsupported Library management action.");
    }
    const timestamp = new Date().toISOString();
    if (action === "pin") item.pinned = true;
    else if (action === "unpin") delete item.pinned;
    else if (action === "archive") {
      item.archivedAt = timestamp;
      delete item.deletedAt;
    } else if (action === "delete") {
      item.deletedAt = timestamp;
      delete item.archivedAt;
      delete item.pinned;
    } else {
      delete item.archivedAt;
      delete item.deletedAt;
    }
  }

  close(): void {
    this.cancelTimers();
    this.listeners.clear();
    this.connectionIssueListeners.clear();
  }

  /** Dev/test stand-in for the host's native picker; returns a staged path. */
  nextPickedPath: string | null = "/Users/scientist/Projects/picked-from-picker";
  nextPickedFile = "/Users/scientist/stations/squid-lab/station.yaml";
  /** Test hook: station.driver.probe outcome ("observed" clean-exit, or "failed"). */
  nextDriverProbeOutcome: "observed" | "failed" = "observed";
  /** Test hook: hold a control start at frontend "required" (no attestation) so reload tests can hydrate the durable projection. */
  holdControlAttestation = false;
  private readonly scheduledControlAttestations = new Set<string>();

  /** Release a held control start only after a test has observed the required state. */
  releaseControlAttestation(): void {
    const frontend = this.runtime.controlFrontend;
    if (!frontend || frontend.phase !== "required") {
      throw new Error("No required control frontend attestation is waiting.");
    }
    this.holdControlAttestation = false;
    this.scheduleControlAttestation(frontend.experimentId, frontend.sessionId, frontend.controlKernelId);
  }
  /** Test hook: execution-trust confirmation token TTL in ms (negative → already expired). */
  nextExecutionTrustTtlMs = 15 * 60 * 1_000;
  /** Test hooks for the reviewed safety-provider confirmation boundary. */
  nextSafetyProviderReviewTtlMs = MOCK_TOKEN_TTL_MS;
  nextSafetyProviderInstallFailure: string | null = null;
  nextSafetyProviderListFailure: string | null = null;
  nextSafetyProviderReviewFailure: string | null = null;
  /** Test hook: capability observation variant — clean, failed, or IO-attempt contaminated. */
  nextCapabilityOutcome: "observed" | "failed" | "attempts" = "observed";
  /** Capability paths that are observed and reviewable but cannot be used as readbacks. */
  nextCapabilitySetOnlyPaths: string[] = [];
  /** Test hook: force the capability review confirm to fail with this verbatim message. */
  nextCapabilityConfirmFailure: string | null = null;
  /** Test hooks for honest reconnect/drift paths in the newly wired discovery RPCs. */
  nextDraftListFailure: string | null = null;
  nextCapabilityRecoveryFailure: string | null = null;
  capabilityRecoveryRuntimeDrifted = false;
  nextStationDetailFailure: string | null = null;

  pickDirectory(title: string): Promise<string | null> {
    void title;
    return Promise.resolve(this.nextPickedPath);
  }

  pickFile(title: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> {
    void title;
    void filters;
    return Promise.resolve(this.nextPickedFile);
  }

  async request(request: DesktopRequest): Promise<DesktopResponse> {
    if (request.schemaVersion !== DESKTOP_SCHEMA_VERSION) {
      return this.failure(request, "UNSUPPORTED_SCHEMA_VERSION", "Unsupported schema version.", false);
    }
    switch (request.method) {
      case "initialize": {
        const payload = request.payload as { projectPath: string };
        // initialize creates a standalone Project Agent. It is deliberately
        // not owned by any Experiment Session.
        this.activeSessionId = null;
        this.projectActive = true;
        this.authoritative = {
          project: structuredClone(this.project),
          runtime: this.runtime,
          selection: { experimentId: this.project.experiments[0]?.experimentId ?? null, sessionId: null },
          harness: fixtureHarnessState(),
          safety: this.safety,
          observability: null,
          tutorial: this.tutorialJourney?.projectId === this.project.projectId
            ? structuredClone(this.tutorialJourney)
            : null,
        };
        const controlExperimentId = this.runtime.controlExperimentId ?? null;
        const controlSessionId = controlExperimentId
          ? this.project.experiments
              .find((experiment) => experiment.experimentId === controlExperimentId)
              ?.sessions.find((session) => session.kernelMode === "control" && session.status === "running")
              ?.sessionId ?? null
          : null;
        const controlContext = { sessionId: controlSessionId, experimentId: controlExperimentId };
        this.schedule("harness.state", fixtureHarnessState());
        this.schedule("station.health", fixtureStationHealth(), undefined, controlContext);
        this.schedule("instrument.readings", this.nextReadings(), undefined, controlContext);
        this.schedule("instrument.readings", this.nextReadings(), undefined, controlContext);
        this.schedule("notification", {
          severity: "success",
          title: "Workspace ready",
          body: `Project server and agent are up for ${payload.projectPath}.`,
        });
        return this.success(request, {
          capabilities: ADAPTER_CAPABILITIES,
          project: structuredClone(this.project),
          runtime: this.runtime,
        });
      }
      case "project.open":
      case "project.create": {
        const payload = request.payload as { path: string; name?: string; initializeIfNeeded?: boolean };
        if (request.method === "project.open") {
          if (/missing/i.test(payload.path)) {
            return this.failure(request, "PROJECT_MISSING", `Project path does not exist: ${payload.path}`, true);
          }
          if (/uninitialized/i.test(payload.path) && !payload.initializeIfNeeded) {
            return this.failure(
              request,
              "PROJECT_NOT_INITIALIZED",
              "Directory is not an initialized QDevBot Desktop Project.",
              true,
            );
          }
          if (/uninitialized/i.test(payload.path) && payload.initializeIfNeeded) {
            this.project = {
              ...fixtureProject(),
              name: payload.path.split("/").pop() ?? "Project",
              path: payload.path,
              experiments: [],
            };
          } else {
            // Open the recents entry that owns this path — a transport must
            // return the addressed Project, not a global default.
            const recent = this.recents.find((entry) => entry.path === payload.path);
            if (recent && recent.projectId !== this.project.projectId) {
              this.project = { ...fixtureProject(), projectId: recent.projectId, name: recent.name, path: recent.path };
            }
          }
        }
        if (request.method === "project.create" && payload.name) {
          this.project = { ...fixtureProject(), name: payload.name, path: payload.path };
        }
        return this.success(request, { project: structuredClone(this.project) });
      }
      case "prompt": {
        const { text } = request.payload as { text: string };
        this.activeSessionId = request.sessionId;
        this.startPromptScript(text);
        return this.success(request, { accepted: true });
      }
      case "complete": {
        const { text, cursor } = request.payload as { text: string; cursor: number };
        const prefix = text.slice(0, Math.max(0, Math.min(cursor, text.length))).trimStart();
        const candidates = prefix.startsWith("/")
          ? FIXTURE_SLASH_CANDIDATES.filter((c) => c.value.startsWith(prefix))
          : [];
        return this.success(request, { candidates });
      }
      case "abort": {
        this.cancelTimers();
        this.streaming = false;
        this.schedule("agent.turn.completed", { usage: { totalTokens: 0 } });
        this.schedule("harness.state", fixtureHarnessState());
        return this.success(request, { aborted: true });
      }
      case "dispose":
        this.cancelTimers();
        return this.success(request, { disposed: true });
      case "session.resume": {
        const payload = request.payload as { sessionRef: string; sourceSessionId: string; experimentId: string };
        const experiment = this.project.experiments.find((e) => e.experimentId === payload.experimentId);
        const session = experiment?.sessions.find((s) => s.sessionId === payload.sourceSessionId);
        if (!session) {
          return this.failure(request, "SESSION_NOT_FOUND", "No exact source Desktop Session was found.", true);
        }
        if (session.qdevbotSessionRef !== payload.sessionRef) {
          return this.failure(request, "SESSION_REFERENCE_MISMATCH", "The source Session does not match that persistent reference.", false);
        }
        if (session.kernelMode === "control" && this.controlRetired(payload.experimentId)) {
          return this.failure(request, "CONTROL_RETIRED", MOCK_RETIRED_CONTROL_MESSAGE, true);
        }
        if (this.tutorialJourney && this.tutorialJourney.experimentId === payload.experimentId) {
          // Tutorial lineage transfer: only the CURRENT Tutorial Session can be
          // resumed, and the resumed segment joins the lineage (consent never
          // crosses the boundary — incomplete approval/scan phases regress).
          if (this.tutorialJourney.sessionId !== session.sessionId) {
            return this.failure(
              request,
              "TUTORIAL_LINEAGE",
              "Only the current Tutorial Session can be resumed as a new run segment.",
              true,
            );
          }
          session.status = "interrupted";
          session.endedAt = new Date().toISOString();
          const resumed = {
            sessionId: `desk-session-${(this.sessionCounter += 1)}`,
            experimentId: payload.experimentId,
            status: "running" as const,
            kernelMode: session.kernelMode,
            model: session.model,
            qdevbotSessionRef: session.qdevbotSessionRef,
            startedAt: new Date().toISOString(),
          };
          experiment!.sessions.push(resumed);
          this.activeSessionId = resumed.sessionId;
          if (session.kernelMode === "control") {
            this.runtime = {
              ...this.runtime,
              controlExperimentId: payload.experimentId,
              controlSessionId: resumed.sessionId,
              instrMcp: "connected",
              kernel: "ready",
              agent: "ready",
            };
            this.authoritative = { ...this.authoritative, runtime: this.runtime };
          }
          this.advanceTutorial((next) => {
            next.sessionId = resumed.sessionId;
            next.sessionLineage = [...next.sessionLineage, resumed.sessionId];
            if (
              next.phase === "approval-pending" ||
              next.phase === "approval-resolved" ||
              (next.phase === "scan-running" && next.measurementCompleted !== true)
            ) {
              next.phase = "plan-observed";
              next.approvalId = undefined;
              next.approvalActionId = undefined;
              next.approvalOperation = undefined;
              next.approvalToolName = undefined;
              next.approvalDetailsSha256 = undefined;
              next.measurementId = undefined;
              next.measurementCompleted = undefined;
            }
          });
          this.schedule("harness.state", fixtureHarnessState());
          return this.success(request, { session: { ...resumed }, runtime: this.runtime });
        }
        this.activeSessionId = session.sessionId;
        this.schedule("harness.state", fixtureHarnessState());
        return this.success(request, { session, runtime: this.runtime });
      }
      case "session.view.get": {
        const payload = request.payload as { experimentId: string; sessionId: string };
        const session = this.project.experiments
          .find((experiment) => experiment.experimentId === payload.experimentId)
          ?.sessions.find((candidate) => candidate.sessionId === payload.sessionId);
        if (!session) return this.failure(request, "UNKNOWN_SESSION", "Unknown Session for session.view.get.", true);
        if (session.qdevbotSessionRef?.includes("missing-history")) {
          return this.failure(
            request,
            "DESKTOP_OPERATION_FAILED",
            "The persistent Agent history file is unavailable.",
            true,
          );
        }
        return this.success(request, {
          sessionId: session.sessionId,
          items: [],
          truncated: false,
          harness: structuredClone(this.authoritative.harness ?? fixtureHarnessState()),
        });
      }
      case "project.recent.list":
        return this.success(request, { projects: this.recents });
      case "project.recent.manage": {
        const payload = request.payload as DesktopRequestPayloads["project.recent.manage"];
        const entry = this.recents.find((candidate) => candidate.projectId === payload.projectId && candidate.path === payload.path);
        if (!entry) return this.failure(request, "UNKNOWN_PROJECT", "Recent Project is no longer in the Library.", true);
        this.applyLibraryAction(entry, payload.action);
        return this.success(request, { project: structuredClone(entry) });
      }
      case "project.close": {
        const payload = request.payload as { projectId: string; confirmStop?: boolean };
        if (this.runtime.controlExperimentId && payload.confirmStop !== true) {
          return this.failure(
            request,
            "CONTROL_ACTIVE",
            "A control Experiment is running; confirm stopping it before closing the Project.",
            true,
          );
        }
        if (this.runtime.controlExperimentId) {
          const experiment = this.project.experiments.find((e) => e.experimentId === this.runtime.controlExperimentId);
          const session = experiment?.sessions.at(-1);
          if (session) session.status = "stopped";
          this.runtime = { ...this.runtime, controlExperimentId: undefined, controlSessionId: undefined, controlFrontend: undefined, kernel: "stopped", agent: "stopped" };
          this.schedule("experiment.stopped", {
            source: "project-close" as const,
            taskStatus: "graceful-stop",
            safetyFinalization: "completed" as const,
            finalReadbacks: { field_T: 0, vti_K: 4.21 },
          });
        }
        this.projectActive = false;
        // Close is atomic: no Project, no selection, everything stopped.
        this.authoritative = {
          project: null,
          runtime: { projectServer: "stopped", agent: "stopped", kernel: "stopped", instrMcp: "disconnected", safetyLock: false },
          selection: { experimentId: null, sessionId: null },
          harness: null,
          safety: { safetyLock: false },
          observability: null,
          tutorial: null,
        };
        return this.success(request, { closed: true });
      }
      case "session.stop": {
        const payload = request.payload as { projectId: string; experimentId: string; sessionId: string; source?: "user" | "exit" };
        const experiment = this.project.experiments.find((e) => e.experimentId === payload.experimentId);
        const session = experiment?.sessions.find((s) => s.sessionId === payload.sessionId);
        if (!experiment || !session) {
          return this.failure(request, "UNKNOWN_SESSION", "Unknown Session for session.stop.", true);
        }
        if (session.kernelMode !== "analysis" || session.status !== "running") {
          return this.failure(
            request,
            "NOT_ANALYSIS_ACTIVE",
            "session.stop only accepts an active analysis Session; control Sessions stop via experiment.stop.",
            true,
          );
        }
        session.status = "stopped";
        session.endedAt = new Date().toISOString();
        return this.success(request, { session: { ...session }, runtime: this.runtime });
      }
      case "session.manage": {
        const payload = request.payload as DesktopRequestPayloads["session.manage"];
        const session = this.project.experiments.find((candidate) => candidate.experimentId === payload.experimentId)
          ?.sessions.find((candidate) => candidate.sessionId === payload.sessionId);
        if (!session) return this.failure(request, "UNKNOWN_SESSION", "Unknown Session.", true);
        this.applyLibraryAction(session, payload.action);
        return this.success(request, { session: structuredClone(session) });
      }
      case "desktop.state.get":
        return this.success(request, structuredClone(this.authoritative));
      case "tutorial.create": {
        const payload = request.payload as { path?: string };
        const projectPath = payload.path ?? "/Users/scientist/QDevBot Projects/QDevBot Tutorial";
        if (this.project.path === projectPath && this.tutorialJourney) {
          // Idempotent reopen: the SAME journey and Project, never a duplicate.
          const experiment = this.project.experiments[0]!;
          const station = this.stations[0]!;
          return this.success(request, {
            project: structuredClone(this.project),
            experiment: structuredClone(experiment),
            station: structuredClone(station),
            journey: structuredClone(this.tutorialJourney),
          });
        }
        if (this.runtime.controlExperimentId && this.project.path !== projectPath) {
          return this.failure(
            request,
            "CONTROL_ACTIVE",
            "Close the active control Project before creating the Tutorial sample.",
            true,
          );
        }
        if (this.nextTutorialDirNonEmpty) {
          return this.failure(
            request,
            "DIR_NOT_EMPTY",
            "The Tutorial requires a new or empty dedicated directory; existing files were not changed.",
            true,
          );
        }
        const { project, experiment } = fixtureTutorialProject();
        const runId = mockUuid();
        // A fresh dedicated Project starts with an honest, idle runtime.
        this.runtime = {
          projectServer: "ready",
          agent: "stopped",
          kernel: "stopped",
          instrMcp: "disconnected",
          jupyterLabUrl: "http://127.0.0.1:8888/lab?token=test-token-123",
          safetyLock: false,
        };
        const journey: DesktopTutorialJourneyState = {
          schemaVersion: "qdevbot.tutorial-journey/1",
          tutorialId: mockUuid(),
          runId,
          projectId: project.projectId,
          experimentId: experiment.experimentId,
          stationId: "station-sim-01",
          notebookPath: experiment.mainNotebook,
          expectedMeasurementId: `tutorial-${runId}`,
          expectedOutputPath: `data/${experiment.experimentId}/tutorial-${runId}.csv`,
          phase: "created",
          sessionLineage: [],
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        this.project = project;
        this.tutorialJourney = journey;
        this.recents = [
          {
            projectId: project.projectId,
            name: project.name,
            path: project.path,
            lastOpenedAt: new Date().toISOString(),
            available: true,
          },
          ...this.recents.filter((entry) => entry.path !== project.path),
        ];
        const station = this.stations[0]!;
        this.schedule("tutorial.updated", { journey: structuredClone(journey) });
        return this.success(request, {
          project: structuredClone(project),
          experiment: structuredClone(experiment),
          station: structuredClone(station),
          journey: structuredClone(journey),
        });
      }
      case "tutorial.status": {
        const payload = request.payload as { projectId: string };
        if (!this.tutorialJourney || this.tutorialJourney.projectId !== payload.projectId) {
          return this.failure(request, "NO_TUTORIAL", "This Project has no Tutorial journey.", true);
        }
        return this.success(request, { journey: structuredClone(this.tutorialJourney) });
      }
      case "tutorial.prompt": {
        const payload = request.payload as { projectId: string; tutorialId: string };
        const journey = this.tutorialJourney;
        if (!journey || journey.projectId !== payload.projectId || journey.tutorialId !== payload.tutorialId) {
          return this.failure(request, "NO_TUTORIAL", "This Project has no Tutorial journey.", true);
        }
        const session = journey.sessionId
          ? this.project.experiments
              .find((experiment) => experiment.experimentId === journey.experimentId)
              ?.sessions.find((candidate) => candidate.sessionId === journey.sessionId)
          : undefined;
        if (
          !session ||
          session.kernelMode !== "control" ||
          session.status !== "running" ||
          this.runtime.controlSessionId !== session.sessionId
        ) {
          return this.failure(
            request,
            "NO_CONTROL_SESSION",
            "Start or resume the Tutorial control Session before sending its guided Agent prompt.",
            true,
          );
        }
        if (journey.phase !== "control-ready" && journey.phase !== "plan-observed") {
          return this.failure(
            request,
            "PHASE",
            `Tutorial phase ${journey.phase} cannot issue its guided Agent prompt.`,
            true,
          );
        }
        const promptSha256 = fixtureHash(`tutorial-prompt:${journey.runId}`);
        this.advanceTutorial((next) => {
          next.promptSha256 = promptSha256;
          next.promptIssuedAt = new Date().toISOString();
        });
        // The scripted authority chain: each observation advances the journey
        // in order — the UI never advances it locally.
        this.advanceTutorial((next) => {
          next.phase = "plan-observed";
          next.planSha256 = fixtureHash(`plan:${journey.runId}`);
        });
        this.advanceTutorial((next) => {
          next.phase = "approval-pending";
          next.approvalId = "approval-tutorial-1";
          next.approvalActionId = fixtureHash(`action:${journey.runId}`);
          next.approvalOperation = "execute_cell";
          next.approvalToolName = "notebook_execute_active_cell";
          next.approvalDetailsSha256 = fixtureHash(`details:${journey.runId}`);
        });
        this.advanceTutorial((next) => {
          next.phase = "approval-resolved";
        });
        this.advanceTutorial((next) => {
          next.phase = "scan-running";
          next.measurementId = journey.expectedMeasurementId;
        });
        this.schedule("measurement.progress", {
          measurementId: journey.expectedMeasurementId,
          completed: 25,
          total: 25,
          unit: "points",
          status: "completed",
        });
        this.advanceTutorial((next) => {
          next.measurementCompleted = true;
        });
        this.advanceTutorial((next) => {
          next.output = {
            outputId: `output-${journey.runId.slice(0, 8)}`,
            measurementId: journey.expectedMeasurementId,
            relativePath: journey.expectedOutputPath,
            contentSha256: fixtureHash(`output:${journey.runId}`),
            provenanceId: `provenance-${journey.runId.slice(0, 8)}`,
          };
        });
        this.advanceTutorial((next) => {
          next.notebook = {
            relativePath: journey.notebookPath,
            contentSha256: fixtureHash(`notebook:${journey.runId}`),
            executedCodeCells: 1,
            outputCount: 1,
            errorOutputCount: 0,
          };
          next.phase = "result-recorded";
        });
        return this.success(request, { accepted: true as const, runId: journey.runId, promptSha256 });
      }
      case "tutorial.recovery.demonstrate": {
        const payload = request.payload as { projectId: string; tutorialId: string };
        const journey = this.tutorialJourney;
        if (!journey || journey.projectId !== payload.projectId || journey.tutorialId !== payload.tutorialId) {
          return this.failure(request, "NO_TUTORIAL", "This Project has no Tutorial journey.", true);
        }
        if (journey.phase !== "result-recorded") {
          return this.failure(
            request,
            "PHASE",
            "Tutorial recovery can begin only after the simulated scan result has recorded provenance.",
            true,
          );
        }
        if (
          this.runtime.controlExperimentId !== journey.experimentId ||
          this.runtime.controlSessionId !== journey.sessionId
        ) {
          return this.failure(request, "NO_CONTROL_SESSION", "Tutorial recovery does not own the active control Session.", true);
        }
        this.runtime = { ...this.runtime, instrMcp: "failed" };
        this.authoritative = { ...this.authoritative, runtime: this.runtime };
        this.schedule("runtime.failed", {
          component: "tutorial-simulated-control-kernel",
          summary: "Simulated Tutorial control failure (recoverable).",
          recoverable: true,
        });
        this.advanceTutorial((next) => {
          next.phase = "recovery-required";
        });
        return this.success(request, { runtime: { ...this.runtime } });
      }
      case "tutorial.delete": {
        const payload = request.payload as {
          projectId: string;
          tutorialId: string;
          confirmDelete: boolean;
          confirmProjectPath: string;
        };
        if (payload.confirmDelete !== true) {
          return this.failure(
            request,
            "CONFIRM_REQUIRED",
            "Deleting the Tutorial sample requires explicit confirmation.",
            true,
          );
        }
        const journey = this.tutorialJourney;
        if (!journey || journey.projectId !== payload.projectId || journey.tutorialId !== payload.tutorialId) {
          return this.failure(request, "NO_TUTORIAL", "This Project has no Tutorial journey.", true);
        }
        if (this.runtime.controlExperimentId) {
          return this.failure(
            request,
            "SESSION_ACTIVE",
            "Stop every active Tutorial Session before deleting the sample Project.",
            true,
          );
        }
        if (payload.confirmProjectPath !== this.project.path) {
          return this.failure(
            request,
            "PATH_MISMATCH",
            "Tutorial deletion confirmation does not match the exact Project directory.",
            true,
          );
        }
        const activeSessions = this.project.experiments
          .flatMap((experiment) => experiment.sessions)
          .filter((session) => session.status === "running" || session.status === "starting");
        if (activeSessions.length > 0) {
          return this.failure(
            request,
            "SESSION_ACTIVE",
            "Reconcile or stop every persisted active Tutorial Session before deleting the sample Project.",
            true,
          );
        }
        const recoveryPath = `/Users/scientist/QDevBot Projects/.qdevbot-trash/QDevBot Tutorial-${journey.tutorialId.slice(0, 8)}-${Date.now()}`;
        this.tutorialJourney = null;
        this.projectActive = false;
        this.authoritative = {
          project: null,
          runtime: { projectServer: "stopped", agent: "stopped", kernel: "stopped", instrMcp: "disconnected", safetyLock: false },
          selection: { experimentId: null, sessionId: null },
          harness: null,
          safety: { safetyLock: false },
          observability: null,
          tutorial: null,
        };
        this.recents = this.recents.filter((entry) => entry.projectId !== journey.projectId);
        return this.success(request, { deleted: true as const, recoverable: true as const, recoveryPath });
      }
      case "station.endpoint.add": {
        const payload = request.payload as { name: string; endpoint: { url: string; transport: string; local: boolean } };
        if (!payload.name || !payload.endpoint?.url) {
          return this.failure(request, "INVALID_ENDPOINT", "Endpoint name and URL are required.", true);
        }
        const station = {
          stationId: `station-endpoint-${this.stations.length + 1}`,
          name: payload.name,
          profilePath: payload.endpoint.url,
          profileHash: "sha256:endpoint",
          stationType: "remote" as const,
          health: "unknown" as const,
          safetyLock: false,
          controlReadiness: "missing-safety" as const,
        };
        this.stations.push(station);
        return this.success(request, { station });
      }
      case "station.import": {
        const payload = request.payload as { projectId?: string; sourcePath: string; name?: string };
        if (!payload.sourcePath) {
          return this.failure(request, "INVALID_IMPORT", "A station.yaml source path is required.", true);
        }
        if (payload.projectId && this.project && payload.projectId !== this.project.projectId) {
          return this.failure(request, "UNKNOWN_PROJECT", "Import target Project is not known.", true);
        }
        const station = {
          stationId: mockUuid(),
          name: payload.name ?? payload.sourcePath.split("/").pop() ?? "Imported station",
          profilePath: payload.sourcePath,
          profileHash: fixtureHash(`imported:${payload.sourcePath}`),
          stationType: "local" as const,
          origin: "import" as const,
          health: "unknown" as const,
          safetyLock: false,
          controlReadiness: "missing-safety" as const,
        };
        this.stations.push(station);
        return this.success(request, { station });
      }
      case "station.assistant.catalog":
        return this.success(request, { catalog: structuredClone(this.stationCatalog) });
      case "station.assistant.draft.save":
        return this.assistantResponse(request, () =>
          ({ draft: this.assistantSaveDraft(request.payload as DesktopRequestPayloads["station.assistant.draft.save"]) }));
      case "station.assistant.import.open":
        return this.assistantResponse(request, () => {
          const payload = request.payload as DesktopRequestPayloads["station.assistant.import.open"];
          const station = this.stations.find((candidate) => candidate.stationId === payload.stationId);
          if (!station || station.stationType !== "local" || station.origin !== "import" || station.promotion) {
            throw new MockAssistantError("Only an imported local Library Station can open an import Assistant draft.", "INVALID_IMPORT_SOURCE");
          }
          const existing = [...this.assistantDrafts.values()].find((draft) => draft.importSource?.stationId === station.stationId);
          if (existing) return { draft: this.presentAssistantDraft(existing) };
          const now = new Date().toISOString();
          const stored: MockAssistantStoredDraft = {
            draftId: mockUuid(),
            revision: 1,
            name: station.name,
            importSource: {
              schemaVersion: "qdevbot.station-assistant-import/1",
              stationId: station.stationId,
              stationProfileSha256: station.profileHash,
              importedAt: now,
              controlReadiness: station.controlReadiness,
              instruments: [{ name: "imported_instrument", driverType: "lab_drivers.ImportedInstrument" }],
            },
            attachments: [],
            createdAt: now,
            updatedAt: now,
          };
          this.assistantDrafts.set(stored.draftId, stored);
          this.appendAssistantAudit(stored.draftId, "draft.created", {
            draftRevision: stored.revision,
            importedStationId: station.stationId,
          });
          return { draft: this.presentAssistantDraft(stored) };
        });
      case "station.assistant.import.migration.get":
        return this.assistantResponse(request, () =>
          this.assistantGetImportMigration(request.payload as DesktopRequestPayloads["station.assistant.import.migration.get"]));
      case "station.assistant.import.migration.apply":
        return this.assistantResponse(request, () =>
          this.assistantApplyImportMigration(request.payload as DesktopRequestPayloads["station.assistant.import.migration.apply"]));
      case "station.assistant.candidate.get":
        return this.assistantResponse(request, () =>
          this.assistantGetCandidate(request.payload as DesktopRequestPayloads["station.assistant.candidate.get"]));
      case "station.assistant.candidate.save":
        return this.assistantResponse(request, () =>
          this.assistantSaveCandidate(request.payload as DesktopRequestPayloads["station.assistant.candidate.save"]));
      case "station.assistant.draft.list":
        return this.assistantResponse(request, () => {
          if (Object.keys(request.payload as Record<string, unknown>).length > 0) {
            throw new MockAssistantError("Station Assistant draft list request contains unknown fields.", "INVALID_DRAFT_LIST");
          }
          if (this.nextDraftListFailure) {
            const message = this.nextDraftListFailure;
            this.nextDraftListFailure = null;
            throw new MockAssistantError(message, "DRAFT_LIST_UNAVAILABLE");
          }
          return {
            drafts: [...this.assistantDrafts.values()]
              .map((draft) => this.presentAssistantDraft(draft))
              .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.draftId.localeCompare(right.draftId)),
          };
        });
      case "station.assistant.draft.get":
        return this.assistantResponse(request, () => {
          const payload = request.payload as DesktopRequestPayloads["station.assistant.draft.get"];
          return { draft: this.presentAssistantDraft(this.requireAssistantDraft(payload.draftId)) };
        });
      case "station.assistant.audit.list":
        return this.assistantResponse(request, () => {
          const payload = request.payload as DesktopRequestPayloads["station.assistant.audit.list"];
          this.requireAssistantDraft(payload.draftId);
          return { entries: structuredClone(this.assistantAudit.get(payload.draftId) ?? []) };
        });
      case "station.assistant.driver.attachment.stage":
        return this.assistantResponse(request, () =>
          this.assistantStageAttachment(request.payload as DesktopRequestPayloads["station.assistant.driver.attachment.stage"]));
      case "station.assistant.driver.attachment.detach":
        return this.assistantResponse(request, () =>
          ({ draft: this.assistantDetachAttachment(request.payload as DesktopRequestPayloads["station.assistant.driver.attachment.detach"]) }));
      case "station.assistant.driver.attachment.list":
        return this.assistantResponse(request, () =>
          this.assistantListAttachments(request.payload as DesktopRequestPayloads["station.assistant.driver.attachment.list"]));
      case "station.assistant.driver.review.confirm":
        return this.assistantResponse(request, () =>
          ({ draft: this.assistantReviewConfirm(request.payload as DesktopRequestPayloads["station.assistant.driver.review.confirm"]) }));
      case "station.assistant.profile.preview":
        return this.assistantResponse(request, () =>
          ({ preview: this.assistantProfilePreview(request.payload as DesktopRequestPayloads["station.assistant.profile.preview"]) }));
      case "station.assistant.revision.commit":
        return this.assistantResponse(request, () =>
          ({ revision: this.assistantRevisionCommit(request.payload as DesktopRequestPayloads["station.assistant.revision.commit"]) }));
      case "station.revision.list":
        return this.assistantResponse(request, () => ({
          revisions: [...this.assistantRevisions.values()]
            .map((revision) => structuredClone(revision))
            .sort((left, right) =>
              right.createdAt.localeCompare(left.createdAt) || left.stationRevisionId.localeCompare(right.stationRevisionId)),
        }));
      case "station.revision.get":
        return this.assistantResponse(request, () => {
          const payload = request.payload as DesktopRequestPayloads["station.revision.get"];
          const revision = this.assistantRevisions.get(payload.stationRevisionId);
          if (!revision) {
            throw new MockAssistantError("Immutable Station revision is unavailable or invalid.", "UNKNOWN_REVISION");
          }
          return { revision: structuredClone(revision) };
        });
      case "station.revision.promote":
        return this.assistantResponse(request, () =>
          this.assistantRevisionPromote(request.payload as DesktopRequestPayloads["station.revision.promote"]));
      case "station.safetyProvider.package.list":
        if (this.nextSafetyProviderListFailure) {
          const message = this.nextSafetyProviderListFailure;
          this.nextSafetyProviderListFailure = null;
          return this.failure(request, "PROVIDER_LIST_FAILED", message, true);
        }
        return this.success(request, { packages: structuredClone(this.safetyProviderPackages) });
      case "station.safetyProvider.package.review": {
        const payload = request.payload as DesktopRequestPayloads["station.safetyProvider.package.review"];
        if (this.nextSafetyProviderReviewFailure) {
          const message = this.nextSafetyProviderReviewFailure;
          this.nextSafetyProviderReviewFailure = null;
          return this.failure(request, "PROVIDER_REVIEW_FAILED", message, true);
        }
        const providerRevision = fixtureHash(payload.sourcePath);
        this.pendingSafetyProviderReview = {
          schemaVersion: "qdevbot.station-safety-provider-package-review/1",
          providerId: "reviewed-local",
          providerRevision,
          implementationSha256: providerRevision,
          provenance: "station-owned-reviewed-package",
          entrypoint: "provider.mjs",
          source: {
            packageRealPath: payload.sourcePath,
            manifestSha256: fixtureHash(`${payload.sourcePath}:manifest`),
            entrypointSha256: providerRevision,
          },
          target: {
            providerId: "reviewed-local",
            providerRevision,
            implementationSha256: providerRevision,
            packageRelativePath: `station-safety/providers/reviewed-local/${providerRevision}`,
          },
          reviewToken: fixtureHash(`${payload.sourcePath}:review-token`),
          expiresAt: new Date(Date.now() + this.nextSafetyProviderReviewTtlMs).toISOString(),
        };
        return this.success(request, { review: structuredClone(this.pendingSafetyProviderReview) });
      }
      case "station.safetyProvider.package.install": {
        const payload = request.payload as DesktopRequestPayloads["station.safetyProvider.package.install"];
        const review = this.pendingSafetyProviderReview;
        if (!review || payload.confirmed !== true || payload.reviewToken !== review.reviewToken) {
          return this.failure(request, "INVALID_REVIEW", "Exact reviewed provider confirmation is required.", true);
        }
        this.pendingSafetyProviderReview = null;
        if (Date.parse(review.expiresAt) <= Date.now()) {
          return this.failure(request, "REVIEW_EXPIRED", "Reviewed safety provider confirmation expired.", true);
        }
        if (this.nextSafetyProviderInstallFailure) {
          const message = this.nextSafetyProviderInstallFailure;
          this.nextSafetyProviderInstallFailure = null;
          return this.failure(request, "PROVIDER_INSTALL_FAILED", message, true);
        }
        const installedPackage: DesktopResponsePayloads["station.safetyProvider.package.install"]["package"] = {
          providerId: review.providerId,
          providerRevision: review.providerRevision,
          implementationSha256: review.implementationSha256,
          provenance: review.provenance,
          packageRelativePath: review.target.packageRelativePath,
          valid: true,
          activeResolvable: true,
          issues: [],
        };
        this.safetyProviderPackages = [
          installedPackage,
          ...this.safetyProviderPackages.filter((entry) => (
            entry.providerId !== installedPackage.providerId
            || entry.providerRevision !== installedPackage.providerRevision
          )),
        ];
        return this.success(request, { package: structuredClone(installedPackage) });
      }
      case "station.driver.probe":
        return this.assistantResponse(request, () =>
          this.stationDriverProbe(request.payload as DesktopRequestPayloads["station.driver.probe"]));
      case "station.connectivity.review":
        return this.assistantResponse(request, () => ({
          review: this.stationConnectivityReview(
            request.payload as DesktopRequestPayloads["station.connectivity.review"],
          ),
        }));
      case "station.connectivity.confirm":
        return this.assistantResponse(request, () => ({
          evidence: this.stationConnectivityConfirm(
            request.payload as DesktopRequestPayloads["station.connectivity.confirm"],
          ),
        }));
      case "station.revision.executionTrust.review":
        return this.assistantResponse(request, () => ({
          review: this.executionTrustReview(
            request.payload as DesktopRequestPayloads["station.revision.executionTrust.review"],
          ),
        }));
      case "station.revision.executionTrust.confirm":
        return this.assistantResponse(request, () => ({
          authorization: this.executionTrustConfirm(
            request.payload as DesktopRequestPayloads["station.revision.executionTrust.confirm"],
          ),
        }));
      case "station.assistant.driver.capability.inspect":
        return this.assistantResponse(request, () => ({
          inventory: this.capabilityInspect(
            request.payload as DesktopRequestPayloads["station.assistant.driver.capability.inspect"],
          ),
        }));
      case "station.assistant.driver.capability.review.confirm":
        return this.assistantResponse(request, () => ({
          review: this.capabilityReviewConfirm(
            request.payload as DesktopRequestPayloads["station.assistant.driver.capability.review.confirm"],
          ),
        }));
      case "station.assistant.driver.capability.list":
        return this.assistantResponse(request, () => ({
          capabilities: this.capabilityList(
            request.payload as DesktopRequestPayloads["station.assistant.driver.capability.list"],
          ),
        }));
      case "station.assistant.driver.capability.get":
        return this.assistantResponse(request, () => ({
          capability: this.capabilityGet(
            request.payload as DesktopRequestPayloads["station.assistant.driver.capability.get"],
          ),
        }));
      case "station.draft.validate": {
        const payload = request.payload as { name: string; stationYaml: string; controlDescriptorJson?: string };
        const issues: Array<{ severity: "error" | "warning"; code: string; path: string; message: string }> = [];
        if (!payload.name?.trim()) {
          issues.push({ severity: "error", code: "NO_NAME", path: "$.name", message: "Station name is required." });
        }
        const instrumentMatches = [...payload.stationYaml.matchAll(/^ {2}([a-zA-Z_][\w]*):\s*\n(?: {4}.+\n)*? {4}type:\s*([\w.]+)/gm)];
        if (!/^instruments:/m.test(payload.stationYaml) || instrumentMatches.length === 0) {
          issues.push({
            severity: "error",
            code: "NO_INSTRUMENTS",
            path: "$.stationYaml.instruments",
            message: "Station must declare at least one instrument.",
          });
        }
        let descriptorOk = false;
        if (payload.controlDescriptorJson) {
          try {
            const descriptor = JSON.parse(payload.controlDescriptorJson);
            descriptorOk = descriptor?.schemaVersion === "qdevbot.station-control/1";
            if (!descriptorOk) {
              issues.push({
                severity: "error",
                code: "INVALID_DESCRIPTOR",
                path: "$.controlDescriptor.schemaVersion",
                message: "Unknown or missing control descriptor schemaVersion.",
              });
            }
          } catch {
            issues.push({
              severity: "error",
              code: "INVALID_DESCRIPTOR",
              path: "$.controlDescriptor",
              message: "Control descriptor is not valid JSON.",
            });
          }
        }
        const importable = issues.every((issue) => issue.severity !== "error");
        const controlReadiness = !importable ? "invalid" : descriptorOk ? "ready" : "missing-safety";
        this.lastValidatedHash = importable ? `mock-validated-${(this.sessionCounter += 1)}` : undefined;
        const catalog = fixtureStationCatalog();
        return this.success(request, {
          validation: {
            importable,
            controlReady: controlReadiness === "ready",
            controlReadiness,
            validatedHash: this.lastValidatedHash,
            stationName: payload.name,
            instruments: instrumentMatches.map((match) => ({
              name: match[1],
              driverType: match[2],
              driverImportStatus: "not-probed" as const,
            })),
            issues,
            userDriverCodeExecuted: false as const,
            source: catalog.source,
          },
        });
      }
      case "station.create": {
        const payload = request.payload as { name: string; validatedHash: string };
        if (!this.lastValidatedHash || payload.validatedHash !== this.lastValidatedHash) {
          return this.failure(
            request,
            "VALIDATION_STALE",
            "Station draft is invalid or changed after validation; validate the current preview again.",
            true,
          );
        }
        const station = {
          stationId: `station-created-${this.stations.length + 1}`,
          name: payload.name,
          profilePath: `/registry/${payload.name}/station.yaml`,
          profileHash: "sha256:created",
          stationType: "local" as const,
          health: "unknown" as const,
          safetyLock: false,
          controlReadiness: "missing-safety" as const,
        };
        this.stations.push(station);
        return this.success(request, { station });
      }
      case "runtime.status":
        return this.success(request, { runtime: this.runtime });
      case "config.get":
        return this.success(request, structuredClone(this.config));
      case "config.saveProvider": {
        const payload = request.payload as {
          provider: string;
          baseUrl?: string;
          apiKey: string;
          defaultModel: string;
          thinkingLevel?: DesktopResponsePayloads["config.get"]["thinkingLevel"];
        };
        const existing = this.config.configuredProviders.find((p) => p.provider === payload.provider);
        if (!payload.provider || (!payload.apiKey && !existing?.hasCredential) || !payload.defaultModel) {
          return this.failure(request, "INVALID_CONFIG", "provider, credential and defaultModel are required.", true);
        }
        if (existing) {
          existing.hasCredential = true;
          existing.baseUrl = payload.baseUrl ?? existing.baseUrl;
        } else {
          this.config.configuredProviders.push({
            provider: payload.provider,
            baseUrl: payload.baseUrl,
            hasCredential: true,
          });
        }
        const prefix = `${payload.provider}/`;
        const modelId = payload.defaultModel.startsWith(prefix)
          ? payload.defaultModel.slice(prefix.length)
          : payload.defaultModel;
        this.config.defaultModel = `${payload.provider}/${modelId}`;
        if (payload.thinkingLevel) this.config.thinkingLevel = payload.thinkingLevel;
        return this.success(request, {
          saved: true,
          provider: payload.provider,
          defaultModel: this.config.defaultModel,
          thinkingLevel: this.config.thinkingLevel,
        });
      }
      case "config.verifyProvider": {
        const payload = request.payload as { provider: string };
        const entry = this.config.configuredProviders.find((p) => p.provider === payload.provider);
        if (!entry) {
          return this.failure(request, "UNKNOWN_PROVIDER", `Provider is not configured: ${payload.provider}`, true);
        }
        return this.success(request, {
          provider: payload.provider,
          reachable: true,
          credentialAccepted: entry.hasCredential,
          configuredModelAvailable: true,
          latencyMs: 42,
          message: entry.hasCredential ? "Provider reachable; credential accepted." : "Provider reachable but credential missing.",
        });
      }
      case "config.removeProvider": {
        const payload = request.payload as { provider: string; confirm: boolean };
        if (!payload.confirm) {
          return this.failure(request, "CONFIRMATION_REQUIRED", "Removing a provider requires explicit confirmation.", true);
        }
        const index = this.config.configuredProviders.findIndex((p) => p.provider === payload.provider);
        if (index === -1) {
          return this.failure(request, "UNKNOWN_PROVIDER", `Provider is not configured: ${payload.provider}`, true);
        }
        this.config.configuredProviders.splice(index, 1);
        if (this.config.defaultModel?.startsWith(`${payload.provider}/`)) {
          this.config.defaultModel = undefined;
        }
        return this.success(request, { removed: true, provider: payload.provider, defaultModel: this.config.defaultModel });
      }
      case "instrmcp.config.get":
        return this.success(request, { config: structuredClone(this.instrMcpConfig) });
      case "instrmcp.tool.setEnabled": {
        const payload = request.payload as { toolName: string; enabled: boolean };
        const tool = this.instrMcpConfig.tools.find((candidate) => candidate.name === payload.toolName);
        if (!tool) return this.failure(request, "UNKNOWN_TOOL", `Unknown InstrMCP tool: ${payload.toolName}`, true);
        if (tool.policyLocked) return this.failure(request, "POLICY_LOCKED", `${payload.toolName} is policy locked.`, false);
        tool.enabled = payload.enabled;
        return this.success(request, { config: structuredClone(this.instrMcpConfig) });
      }
      case "instrmcp.paramFilter.save": {
        const payload = request.payload as { paramFilter: DesktopInstrMcpConfiguration["paramFilter"] };
        this.instrMcpConfig.paramFilter = structuredClone(payload.paramFilter);
        return this.success(request, { config: structuredClone(this.instrMcpConfig) });
      }
      case "model.list": {
        const payload = request.payload as { provider?: string };
        const models = this.modelCatalog.filter((m) => !payload.provider || m.provider === payload.provider);
        return this.success(request, { models });
      }
      case "station.list":
        // Return copies: a transport boundary behaves like serialization, so
        // later mock-side mutations must never leak into client-held state.
        return this.success(request, { stations: this.stations.map((station) => ({ ...station })) });
      case "station.manage": {
        const payload = request.payload as DesktopRequestPayloads["station.manage"];
        const station = this.stations.find((candidate) => candidate.stationId === payload.stationId);
        if (!station) return this.failure(request, "UNKNOWN_STATION", "Unknown Station.", true);
        this.applyLibraryAction(station, payload.action);
        return this.success(request, { station: structuredClone(station) });
      }
      case "station.detail.get":
        return this.assistantResponse(request, () => {
          const payload = request.payload as DesktopRequestPayloads["station.detail.get"];
          if (
            Object.keys(payload as Record<string, unknown>).some((key) => key !== "stationId") ||
            typeof payload.stationId !== "string"
          ) throw new MockAssistantError("Station detail request is invalid or contains unknown fields.", "INVALID_STATION_DETAIL");
          if (this.nextStationDetailFailure) {
            const message = this.nextStationDetailFailure;
            this.nextStationDetailFailure = null;
            throw new MockAssistantError(message, "STATION_DETAIL_UNAVAILABLE");
          }
          const station = this.stations.find((candidate) => candidate.stationId === payload.stationId);
          if (!station) throw new MockAssistantError(`Unknown Station: ${payload.stationId}`, "UNKNOWN_STATION");
          return {
            station: structuredClone(station),
            health: {
              registry: {
                authority: "registry-summary" as const,
                status: station.health,
                safetyLock: station.safetyLock,
                checkedAt: null,
                liveVerified: false as const,
              },
              live: {
                authority: "project-runtime-health" as const,
                status: "project-context-required" as const,
                projectIdRequired: true as const,
                health: null,
                reason: "A fresh Station health check requires Project-scoped runtime or simulator state and Project audit context. Open a Project and call station.health.",
              },
            },
          };
        });
      case "station.health":
        return this.success(request, { station: this.stations[0], health: fixtureStationHealth() });
      case "station.resource.discover": {
        return this.success(request, {
          discovery: {
            discoveryId: `discovery-${(this.sessionCounter += 1)}`,
            discoveredAt: new Date().toISOString(),
            resources: [
              {
                resourceId: "visa-192250643fd49346f07d",
                kind: "visa" as const,
                displayName: "USB0::0x1AB1::0x0615",
                address: "USB0::0x1AB1::0x0615::INSTR",
                source: "pyvisa",
                identityQuerySupported: true,
              },
              {
                resourceId: "tcp-d1ce54c487646edbd04a",
                kind: "tcp" as const,
                displayName: "User TCP endpoint",
                address: "192.168.1.20:3000",
                source: "explicit",
                identityQuerySupported: false,
              },
            ],
            unavailable: [{ kind: "serial" as const, reason: "no serial adapters enumerated" }],
            policy: {
              networkScanPerformed: false as const,
              deviceCommandSent: false as const,
              identityQueryRequiresConfirmation: true as const,
            },
          },
        });
      }
      case "station.resource.identityQuery": {
        const payload = request.payload as { discoveryId: string; resourceId: string; confirmed: boolean };
        if (!payload.confirmed) {
          return this.failure(request, "CONFIRMATION_REQUIRED", "Identity queries require explicit per-resource confirmation.", true);
        }
        if (payload.resourceId !== "visa-192250643fd49346f07d") {
          return this.failure(request, "UNSUPPORTED_RESOURCE", "This resource has no generic reviewed identity query.", true);
        }
        return this.success(request, {
          resource: {
            resourceId: payload.resourceId,
            kind: "visa" as const,
            displayName: "USB0::0x1AB1::0x0615",
            address: "USB0::0x1AB1::0x0615::INSTR",
            source: "pyvisa",
            identityQuerySupported: true,
          },
          identity: "Simulated Instruments, USB DAQ, SN-001, FW-1.0",
          query: "*IDN?" as const,
          operationId: `op-${(this.sessionCounter += 1)}`,
        });
      }
      case "notebook.flush": {
        const payload = request.payload as { experimentId: string };
        const experiment = this.project.experiments.find((candidate) => candidate.experimentId === payload.experimentId);
        if (!experiment) return this.failure(request, "UNKNOWN_EXPERIMENT", "Unknown Experiment.", true);
        return this.success(request, { notebookPath: experiment.mainNotebook, saved: true as const });
      }
      case "notebook.summary": {
        const payload = request.payload as { experimentId: string };
        const experiment = this.project.experiments.find((candidate) => candidate.experimentId === payload.experimentId);
        if (!experiment) return this.failure(request, "UNKNOWN_EXPERIMENT", "Unknown Experiment.", true);
        const isDemo = experiment.experimentId === "squid-tip-vi-sweep-a1b2c3d4";
        return this.success(request, {
          notebook: {
            path: experiment.mainNotebook,
            modifiedAt: new Date().toISOString(),
            cells: isDemo ? [
              { cellId: "c1", cellType: "code" as const, sourcePreview: "%mcp_start\nstation.load_config_file(\"station.yaml\")", executionCount: 1, status: "completed" as const, outputSummary: "InstrMCP connected; 3 instruments loaded" },
              { cellId: "c2", cellType: "code" as const, sourcePreview: "vi_mapper.h_start(0.0)\nvi_mapper.run()", executionCount: 2, status: "completed" as const, outputSummary: "Run 17 completed · 201 points" },
              { cellId: "c3", cellType: "markdown" as const, sourcePreview: "## I-V analysis\nUP / DOWN traces", executionCount: null, status: "idle" as const },
              { cellId: "c4", cellType: "code" as const, sourcePreview: "ax.plot(bias * 1e3, I_up)", executionCount: null, status: "idle" as const },
            ] : [
              { cellId: "qdevbot-start", cellType: "code" as const, sourcePreview: "", executionCount: null, status: "idle" as const },
            ],
          },
        });
      }
      case "project.files.list": {
        const payload = request.payload as { relativePath?: string };
        if (payload.relativePath?.startsWith("data/")) {
          return this.success(request, {
            entries: [
              { name: "vi-sweep-run17.csv", path: "data/squid-tip-vi-sweep-a1b2c3d4/vi-sweep-run17.csv", type: "file" as const, modifiedAt: "2026-07-27T18:10:00.000Z" },
              { name: "field-map.png", path: "data/squid-tip-vi-sweep-a1b2c3d4/field-map.png", type: "file" as const, modifiedAt: "2026-07-27T18:12:00.000Z" },
            ],
          });
        }
        if (payload.relativePath?.startsWith("artifacts/")) {
          return this.success(request, {
            entries: [
              { name: "sweep-figure.png", path: "artifacts/squid-tip-vi-sweep-a1b2c3d4/sweep-figure.png", type: "file" as const, modifiedAt: "2026-07-27T18:14:00.000Z" },
              { name: "analysis-notes.md", path: "artifacts/squid-tip-vi-sweep-a1b2c3d4/analysis-notes.md", type: "file" as const, modifiedAt: "2026-07-28T09:20:00.000Z" },
            ],
          });
        }
        return this.success(request, {
          entries: [
            { name: "experiments", path: "experiments", type: "directory" as const, modifiedAt: "2026-07-21T09:00:00.000Z" },
            { name: "data", path: "data", type: "directory" as const, modifiedAt: "2026-07-21T09:00:00.000Z" },
            { name: "artifacts", path: "artifacts", type: "directory" as const, modifiedAt: "2026-07-21T09:00:00.000Z" },
            { name: "readme.md", path: "readme.md", type: "file" as const, modifiedAt: "2026-07-22T09:00:00.000Z" },
          ],
        });
      }
      case "project.files.read": {
        const payload = request.payload as { relativePath: string };
        if (payload.relativePath.includes("..")) {
          return this.failure(request, "INVALID_PATH", "Paths outside the Project are not readable.", true);
        }
        if (payload.relativePath.endsWith(".png")) {
          return this.failure(request, "BINARY_FILE", "Binary file — open it in JupyterLab instead of previewing.", true);
        }
        if (payload.relativePath.endsWith(".csv")) {
          const content = "bias_mV,lockin_x_uV\n-10.0,0.42\n-9.9,0.44\n";
          return this.success(request, {
            file: { path: payload.relativePath, content, encoding: "utf8" as const, size: content.length, modifiedAt: "2026-07-27T18:10:00.000Z", sha256: "sha256:csv-fixture" },
          });
        }
        if (!payload.relativePath.endsWith(".md")) {
          return this.failure(request, "FILE_NOT_FOUND", `No such Project file: ${payload.relativePath}`, true);
        }
        const content = "# Auto Tip Measurement\n\nSQUID tip V-I sweep runs, notes, and analysis links.\n";
        return this.success(request, {
          file: {
            path: payload.relativePath,
            content,
            encoding: "utf8" as const,
            size: content.length,
            modifiedAt: "2026-07-22T09:00:00.000Z",
            sha256: "sha256:readme-fixture",
          },
        });
      }
      case "audit.list": {
        const payload = request.payload as { experimentId: string; after?: string; limit?: number };
        const all = this.auditLog.filter((entry) => entry.details?.experimentId === payload.experimentId || !entry.details?.experimentId);
        const start = payload.after ? all.findIndex((entry) => entry.auditId === payload.after) + 1 : 0;
        const limit = payload.limit ?? 50;
        const slice = all.slice(Math.max(0, start), Math.max(0, start) + limit);
        const next = Math.max(0, start) + limit < all.length ? slice.at(-1)?.auditId : undefined;
        return this.success(request, { entries: structuredClone(slice), next });
      }
      case "rawLog.list":
        return this.success(request, {
          logs: [
            { source: "agent", size: 864, recordCount: 3, updatedAt: "2026-07-29T10:04:00.000Z" },
            { source: "jupyter", size: 512, recordCount: 2, updatedAt: "2026-07-29T10:05:00.000Z" },
            { source: "runtime", size: 256, recordCount: 1, updatedAt: "2026-07-29T10:06:00.000Z" },
          ],
        });
      case "rawLog.read": {
        const payload = request.payload as { source: "agent" | "instrmcp" | "jupyter" | "runtime" | "safety-provider"; after?: string; limit?: number };
        const all = [
          {
            recordId: "00000000-0000-4000-8000-000000000001",
            occurredAt: "2026-07-29T10:03:00.000Z",
            source: payload.source,
            event: payload.source === "agent" ? "agent.turn.started" : `${payload.source}.started`,
            sessionId: "desk-session-08",
            payload: { phase: "started", apiKey: "[REDACTED]" },
          },
          {
            recordId: "00000000-0000-4000-8000-000000000002",
            occurredAt: "2026-07-29T10:04:00.000Z",
            source: payload.source,
            event: payload.source === "agent" ? "agent.turn.completed" : `${payload.source}.completed`,
            sessionId: "desk-session-08",
            payload: { phase: "completed" },
          },
        ];
        const start = payload.after ? all.findIndex((record) => record.recordId === payload.after) + 1 : 0;
        const limit = payload.limit ?? 50;
        const records = all.slice(Math.max(0, start), Math.max(0, start) + limit);
        const next = Math.max(0, start) + limit < all.length ? records.at(-1)?.recordId : undefined;
        return this.success(request, { records, next });
      }
      case "data.external.discover":
      case "data.external.read":
      case "data.external.copy": {
        const payload = request.payload as {
          experimentId: string;
          sessionId?: string;
          sourcePath: string;
          destinationKind?: "data" | "artifacts";
        };
        const operation = request.method === "data.external.discover"
          ? "discover" as const
          : request.method === "data.external.read"
            ? "read" as const
            : "copy" as const;
        const provenance = {
          provenanceId: `provenance-${this.provenance.length + 1}`,
          experimentId: payload.experimentId,
          sessionId: payload.sessionId,
          operation,
          sourceKind: "external" as const,
          sourcePath: payload.sourcePath,
          observedAt: new Date().toISOString(),
          sourceModifiedAt: "2026-07-29T00:00:00.000Z",
          sourceSize: 42,
          ...(operation === "copy"
            ? {
                destinationPath: `${payload.destinationKind ?? "data"}/${payload.experimentId}/external.csv`,
                copiedAt: new Date().toISOString(),
                sha256: "sha256:external-copy-fixture",
              }
            : {}),
        };
        this.provenance.push(provenance);
        if (operation === "discover") return this.success(request, { provenance, sourceType: "file" as const });
        if (operation === "read") {
          const content = "gate_V,current_nA\n0.0,1.2\n";
          return this.success(request, {
            file: {
              path: payload.sourcePath,
              content,
              encoding: "utf8" as const,
              size: content.length,
              modifiedAt: "2026-07-29T00:00:00.000Z",
            },
            provenance,
          });
        }
        return this.success(request, { provenance });
      }
      case "data.output.record": {
        const payload = request.payload as {
          experimentId: string;
          sessionId?: string;
          sourceKind: "measureit" | "qdevbot" | "instrmcp";
          relativePath: string;
        };
        const provenance = {
          provenanceId: `provenance-${this.provenance.length + 1}`,
          experimentId: payload.experimentId,
          sessionId: payload.sessionId,
          operation: "output" as const,
          sourceKind: payload.sourceKind,
          sourcePath: payload.relativePath,
          observedAt: new Date().toISOString(),
          sourceModifiedAt: new Date().toISOString(),
          sha256: "sha256:project-output-fixture",
        };
        this.provenance.push(provenance);
        return this.success(request, { provenance });
      }
      case "data.provenance.list": {
        const payload = request.payload as { experimentId: string };
        return this.success(request, {
          entries: structuredClone(this.provenance.filter((entry) => entry.experimentId === payload.experimentId)),
        });
      }
      case "diagnostics.summary":
        return this.success(request, {
          diagnostics: {
            privacy: {
              telemetryEnabled: false as const,
              supportBackendConfigured: false as const,
              automaticUpdatesEnabled: false as const,
              exportIsLocalOnly: true as const,
            },
            adapter: { version: "0.1.0", schemaVersion: DESKTOP_SCHEMA_VERSION },
            codeOss: { revision: "fabdb6a30b49f79a7aba0f2ad9df9b399473380f" },
            runtime: this.environments.find((environment) => environment.selected),
          },
        });
      case "diagnostics.export": {
        const payload = request.payload as { destinationPath: string };
        return this.success(request, {
          path: payload.destinationPath,
          sha256: "sha256:diagnostics-fixture",
          size: 2048,
          logCount: 3,
          uploaded: false as const,
        });
      }
      case "experiment.start": {
        const payload = request.payload as { experimentId: string; kernelMode: "control" | "analysis"; model: string; confirmConcurrentAnalysis?: boolean };
        const experiment = this.project.experiments.find((e) => e.experimentId === payload.experimentId);
        if (!experiment) return this.failure(request, "UNKNOWN_EXPERIMENT", "Unknown Experiment.", true);
        if (payload.kernelMode === "control" && this.controlRetired(payload.experimentId)) {
          return this.failure(request, "CONTROL_RETIRED", MOCK_RETIRED_CONTROL_MESSAGE, true);
        }
        // Tutorial lineage guard: a second unrelated control segment for the
        // Tutorial Experiment is refused — resume the current Session.
        if (
          payload.kernelMode === "control" &&
          this.tutorialJourney &&
          this.tutorialJourney.experimentId === payload.experimentId &&
          this.tutorialJourney.sessionId &&
          this.tutorialJourney.phase !== "completed" &&
          this.tutorialJourney.phase !== "failed"
        ) {
          return this.failure(
            request,
            "TUTORIAL_LINEAGE",
            "Resume the current Tutorial Session; starting an unrelated control segment would break its evidence lineage.",
            true,
          );
        }
        const session = {
          sessionId: `desk-session-${(this.sessionCounter += 1)}`,
          experimentId: payload.experimentId,
          status: "running" as const,
          kernelMode: payload.kernelMode,
          model: payload.model,
          qdevbotSessionRef: `qdb-agent-session-${this.sessionCounter}`,
          startedAt: new Date().toISOString(),
        };
        experiment.sessions.push(session);
        this.activeSessionId = session.sessionId;
        if (payload.kernelMode === "control") {
          // Mirror the real lifecycle (lifecycle-supervisor.startExperiment):
          // the start response reports the IN-FLIGHT runtime, and control
          // readiness is granted only after the JupyterLab consent frontend
          // attests (nonce-bound, fail-closed) — never in the response.
          const jupyterLabUrl = this.runtime.jupyterLabUrl ?? "http://127.0.0.1:8888/lab?token=test-token-123";
          this.runtime = {
            ...this.runtime,
            controlExperimentId: undefined,
            controlSessionId: undefined,
            instrMcp: "connecting",
            kernel: "starting",
            agent: "starting",
            // Durable projection (contract): a reloaded window can reopen the
            // exact control notebook while attestation pends — never proof
            // of control readiness by itself.
            controlFrontend: {
              phase: "required",
              experimentId: payload.experimentId,
              sessionId: session.sessionId,
              controlKernelId: "kernel-control-1",
              jupyterLabUrl,
              notebookPath: experiment.mainNotebook,
            },
          };
          experiment.stationSnapshotId = "snap-station-01";
          this.schedule("experiment.control.frontend.required", {
            experimentId: payload.experimentId,
            sessionId: session.sessionId,
            controlKernelId: "kernel-control-1",
            jupyterLabUrl,
            notebookPath: experiment.mainNotebook,
          });
          if (!this.holdControlAttestation) {
            this.scheduleControlAttestation(payload.experimentId, session.sessionId, "kernel-control-1");
          }
        } else {
          this.schedule("experiment.analysis.ready", {
            experimentId: payload.experimentId,
            sessionId: session.sessionId,
            analysisKernelId: "kernel-analysis-1",
            instrumentControl: false as const,
          });
        }
        this.authoritative = {
          ...this.authoritative,
          project: structuredClone(this.project),
          runtime: this.runtime,
          selection: { experimentId: payload.experimentId, sessionId: session.sessionId },
          harness: fixtureHarnessState(),
        };
        return this.success(request, {
          session,
          runtime: this.runtime,
          experiment: structuredClone(experiment),
          harness: fixtureHarnessState(),
        });
      }
      case "experiment.stop.preview": {
        return this.success(request, {
          affectedTasks: [
            { id: "task-sweep", label: "V-I sweep (vi_mapper.run)", status: "running" },
            { id: "task-bg-plot", label: "Background plot render", status: "queued" },
          ],
          preserveDeclaredStateAllowed: true,
          safetyFinalizationSummary: "Ramp field to 0 T, set outputs to safe state, verify readbacks.",
        });
      }
      case "experiment.emergencyStop": {
        const payload = request.payload as { experimentId: string };
        const experiment = this.project.experiments.find((e) => e.experimentId === payload.experimentId);
        const session = experiment?.sessions.slice().reverse().find(
          (candidate) => candidate.kernelMode === "control" && candidate.status === "running",
        );
        if (!experiment || !session) {
          return this.failure(request, "NO_SESSION", "No Session exists for this Experiment.", true);
        }
        this.safety = {
          ...(this.safety.retiredControlExperiments
            ? { retiredControlExperiments: this.safety.retiredControlExperiments }
            : {}),
          safetyLock: true,
          lastFailure: {
            occurredAt: new Date().toISOString(),
            summary: "Emergency stop executed; finalization reported a failed instrument.",
            kind: "emergency-stop" as const,
            failedInstruments: ["nanonis"],
            lastReadings: { field_T: 0.0004, vti_K: 4.21 },
          },
        };
        session.status = "stopped";
        session.endedAt = new Date().toISOString();
        this.runtime = {
          ...this.runtime,
          controlExperimentId: undefined,
          controlSessionId: undefined,
          controlFrontend: undefined,
          instrMcp: "disconnected",
          safetyLock: true,
        };
        this.authoritative = {
          ...this.authoritative,
          project: structuredClone(this.project),
          runtime: this.runtime,
          safety: this.safety,
        };
        this.schedule("experiment.stopped", {
          source: "emergency" as const,
          taskStatus: "aborted",
          safetyFinalization: "failed" as const,
          finalReadbacks: { field_T: 0.0004, vti_K: 4.21 },
        });
        this.schedule("notification", {
          severity: "error" as const,
          title: "Safety state unknown",
          body: "nanonis failed finalization. Hardware writes are blocked until reconciliation.",
        });
        return this.success(request, {
          session: { ...session },
          runtime: { ...this.runtime },
          safetyLock: true,
          finalReadbacks: { field_T: 0.0004, vti_K: 4.21 },
        });
      }
      case "safety.status":
        return this.success(request, { safety: this.safety });
      case "safety.resolve": {
        if (!this.safety.safetyLock) {
          return this.failure(request, "NO_LOCK", "No safety lock is active.", true);
        }
        const resolvePayload = request.payload as DesktopRequestPayloads["safety.resolve"];
        // Mirror the backend (S12): a corrected recovery Station retires the old
        // Experiment from instrument control, persisted with the safety state.
        const retired = (this.safety.retiredControlExperiments ?? [])
          .filter((entry) => entry.experimentId !== resolvePayload.experimentId);
        if (resolvePayload.recoveryStationId) {
          retired.push({
            experimentId: resolvePayload.experimentId,
            reason: "corrected-station-recovery",
            recoveryStationId: resolvePayload.recoveryStationId,
            recoveryStationSnapshotId: `snapshot-${resolvePayload.recoveryStationId}`,
            retiredAt: new Date().toISOString(),
          });
        }
        this.safety = retired.length > 0
          ? { safetyLock: false, retiredControlExperiments: retired }
          : { safetyLock: false };
        this.runtime = {
          ...this.runtime,
          controlExperimentId: undefined,
          controlSessionId: undefined,
          controlFrontend: undefined,
          agent: "stopped",
          kernel: "stopped",
          instrMcp: "disconnected",
          safetyLock: false,
        };
        this.authoritative = {
          ...this.authoritative,
          runtime: this.runtime,
          safety: this.safety,
        };
        this.schedule("notification", {
          severity: "success" as const,
          title: "Safety lock reconciled",
          body: "Recovery verified against current readbacks; writes re-enabled.",
        });
        return this.success(request, {
          safety: this.safety,
          runtime: this.runtime,
          verificationReadbacks: { field_T: 0, vti_K: 4.21 },
        });
      }
      case "runtime.recover": {
        const payload = request.payload as DesktopRequestPayloads["runtime.recover"];
        this.runtime = { ...this.runtime, instrMcp: "connected" };
        this.authoritative = { ...this.authoritative, runtime: this.runtime };
        if (this.tutorialJourney?.phase === "recovery-required") {
          this.advanceTutorial((next) => {
            next.recoveryObserved = true;
            next.phase = "recovered";
          });
        }
        this.schedule("runtime.recovered", {
          component: payload.component,
          stationHealth: fixtureStationHealth(),
        }, undefined, {
          experimentId: payload.experimentId,
          sessionId: this.runtime.controlSessionId ?? null,
        });
        return this.success(request, { runtime: this.runtime, stationHealth: fixtureStationHealth() });
      }
      case "runtime.environment.list":
        return this.success(request, { environments: this.environments.map((env) => ({ ...env })) });
      case "runtime.environment.probe": {
        const payload = request.payload as { kind: "managed" | "conda" | "venv"; path: string };
        return this.success(request, {
          environment: {
            kind: payload.kind,
            path: payload.path,
            pythonPath: `${payload.path}/bin/python`,
            selected: false,
            status: payload.path.includes("broken") ? "incompatible" as const : "ready" as const,
            versions: { python: "3.11.9", qcodes: "0.56.0" },
            issues: payload.path.includes("broken") ? ["qcodes import failed"] : [],
          },
        });
      }
      case "runtime.environment.select": {
        const refusal = this.refuseWhenActive("changing its Python environment");
        if (refusal) return refusal;
        const payload = request.payload as { kind: "managed" | "conda" | "venv"; path: string };
        const environment = this.environments.find((env) => env.kind === payload.kind && env.path === payload.path) ?? {
          kind: payload.kind,
          path: payload.path,
          pythonPath: `${payload.path}/bin/python`,
          selected: false,
          status: "ready" as const,
          versions: { python: "3.11.9" },
          issues: [],
        };
        this.environments = this.environments.map((env) => ({ ...env, selected: env === environment }));
        return this.success(request, { environment: { ...environment, selected: true } });
      }
      case "runtime.managed.status":
        return this.success(request, { runtime: structuredClone(this.managed) });
      case "runtime.managed.install": {
        const refusal = this.refuseWhenActive("installing or repairing the managed runtime");
        if (refusal) return refusal;
        const payload = request.payload as { repair?: boolean; confirmRepair?: boolean };
        if (this.managed.state === "bundle-missing") {
          return this.failure(
            request,
            "BUNDLE_MISSING",
            `Managed runtime bundle is missing or corrupt. Place a valid bundle at ${this.managed.releasePath} and retry — Desktop cannot install without it.`,
            false,
          );
        }
        if (payload.repair && !payload.confirmRepair) {
          return this.failure(
            request,
            "CONFIRMATION_REQUIRED",
            "Repairing the managed runtime replaces the existing installation and requires explicit confirmation.",
            true,
          );
        }
        if (!payload.repair && this.managed.state === "ready") {
          return this.failure(request, "ALREADY_INSTALLED", "The managed runtime is already installed.", true);
        }
        const phases: Array<"verify" | "extract" | "probe" | "activate" | "complete"> = [
          "verify",
          "extract",
          "probe",
          "activate",
          "complete",
        ];
        phases.forEach((phase, index) => {
          this.schedule("runtime.setup.progress", {
            phase,
            completed: index + 1,
            total: phases.length,
            summary: `${phase} managed runtime…`,
          });
        });
        this.managed = {
          ...this.managed,
          state: "ready",
          issues: [],
        };
        const environment = {
          kind: "managed" as const,
          path: this.managed.managedPath,
          pythonPath: `${this.managed.managedPath}/bin/python`,
          selected: true,
          status: "ready" as const,
          versions: { ...this.managed.versions },
          issues: [],
        };
        this.environments = this.environments.map((env) => ({ ...env, selected: env.kind === "managed" }));
        return this.success(request, { runtime: structuredClone(this.managed), environment });
      }
      case "experiment.create": {
        const payload = request.payload as { name: string; mainNotebook?: string; stationId?: string };
        if (payload.stationId && !this.stations.some((station) => station.stationId === payload.stationId)) {
          return this.failure(request, "UNKNOWN_STATION", `Unknown Station: ${payload.stationId}`, true);
        }
        const slug = payload.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
        const experiment = {
          experimentId: `${slug}-mock01`,
          name: payload.name,
          mainNotebook: `experiments/${slug}-mock01/${payload.mainNotebook ?? "experiment.ipynb"}`,
          stationId: payload.stationId,
          createdAt: new Date().toISOString(),
          sessions: [],
        };
        this.project.experiments.push(experiment);
        this.schedule("project.updated", { project: this.project });
        return this.success(request, { experiment });
      }
      case "experiment.manage": {
        const payload = request.payload as DesktopRequestPayloads["experiment.manage"];
        const experiment = this.project.experiments.find((candidate) => candidate.experimentId === payload.experimentId);
        if (!experiment) return this.failure(request, "UNKNOWN_EXPERIMENT", "Unknown Experiment.", true);
        this.applyLibraryAction(experiment, payload.action);
        return this.success(request, { experiment: structuredClone(experiment) });
      }
      case "dashboard.layout.get": {
        const payload = request.payload as { experimentId: string };
        const layout = this.layouts.get(payload.experimentId) ?? null;
        return this.success(request, { layout: layout ? structuredClone(layout) : null });
      }
      case "dashboard.layout.save": {
        const payload = request.payload as { experimentId: string; layout: DesktopDashboardLayout };
        if (payload.layout.experimentId !== payload.experimentId) {
          return this.failure(request, "LAYOUT_MISMATCH", "Layout does not belong to this Experiment.", true);
        }
        const layout = { ...payload.layout, updatedAt: new Date().toISOString() };
        this.layouts.set(payload.experimentId, structuredClone(layout));
        return this.success(request, { layout });
      }
      case "dashboard.readbacks.set": {
        const payload = request.payload as { experimentId: string; readbacks: unknown[] };
        return this.success(request, {
          accepted: payload.readbacks.length,
          active: payload.experimentId === this.runtime.controlExperimentId,
        });
      }
      case "dashboard.template.list":
        return this.success(request, { templates: [...this.templates.values()].map((template) => structuredClone(template)) });
      case "dashboard.template.save": {
        const payload = request.payload as {
          name: string;
          cards: DesktopDashboardLayout["cards"];
          confirmOverwrite?: boolean;
        };
        const templateId = payload.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "template";
        if (this.templates.has(templateId) && payload.confirmOverwrite !== true) {
          return this.success(request, { template: null, overwriteRequired: true });
        }
        const template: DesktopDashboardTemplate = {
          templateId,
          name: payload.name,
          cards: structuredClone(payload.cards),
          updatedAt: new Date().toISOString(),
        };
        this.templates.set(templateId, template);
        return this.success(request, { template: structuredClone(template), overwriteRequired: false });
      }
      case "dashboard.template.apply": {
        const payload = request.payload as { experimentId: string; templateId: string };
        const template = this.templates.get(payload.templateId);
        if (!template) return this.failure(request, "UNKNOWN_TEMPLATE", `Unknown Dashboard template: ${payload.templateId}`, true);
        const layout: DesktopDashboardLayout = {
          experimentId: payload.experimentId,
          name: template.name,
          cards: structuredClone(template.cards),
          templateName: template.name,
          updatedAt: new Date().toISOString(),
        };
        this.layouts.set(payload.experimentId, structuredClone(layout));
        return this.success(request, { layout });
      }
      case "experiment.stop": {
        const payload = request.payload as { experimentId: string };
        const experiment = this.project.experiments.find((e) => e.experimentId === payload.experimentId);
        const session = experiment?.sessions.slice().reverse().find(
          (candidate) => candidate.kernelMode === "control" && candidate.status === "running",
        );
        if (!experiment || !session) {
          return this.failure(request, "NO_SESSION", "No Session exists for this Experiment.", true);
        }
        session.status = "stopped";
        session.endedAt = new Date().toISOString();
        this.runtime = { ...this.runtime, controlExperimentId: undefined, controlSessionId: undefined, controlFrontend: undefined, instrMcp: "disconnected" };
        this.authoritative = { ...this.authoritative, project: structuredClone(this.project), runtime: this.runtime };
        if (
          this.tutorialJourney &&
          this.tutorialJourney.experimentId === payload.experimentId &&
          this.tutorialJourney.phase === "recovered"
        ) {
          this.advanceTutorial((next) => {
            next.stopObserved = true;
            next.phase = "completed";
          });
        }
        this.schedule("experiment.stopped", {
          source: "user",
          taskStatus: "graceful-stop",
          safetyFinalization: "completed",
          finalReadbacks: { field_T: 0, vti_K: 4.21 },
        });
        return this.success(request, {
          session: { ...session },
          runtime: { ...this.runtime },
          finalReadbacks: { field_T: 0, vti_K: 4.21 },
        });
      }
      default:
        return this.failure(
          request,
          "NOT_IMPLEMENTED",
          `Mock transport does not implement: ${request.method}`,
          true,
        );
    }
  }

  // ---------- Station Assistant (mock draft/driver/review/preview/commit) ----------

  /** Runs one assistant handler, mapping MockAssistantError to an error envelope. */
  private assistantResponse(request: DesktopRequest, body: () => unknown): DesktopResponse {
    try {
      return this.success(request, body());
    } catch (error) {
      if (error instanceof MockAssistantError) {
        return this.failure(request, error.code, error.message, error.recoverable);
      }
      throw error;
    }
  }

  private requireAssistantDraft(draftId: string): MockAssistantStoredDraft {
    const draft = this.assistantDrafts.get(draftId);
    if (!draft) throw new MockAssistantError(`Unknown Station Assistant draft: ${draftId}`, "UNKNOWN_DRAFT");
    return draft;
  }

  private presentAssistantDraft(stored: MockAssistantStoredDraft): DesktopStationAssistantDraft {
    const driverAttachments: DesktopStationDriverAttachment[] = stored.attachments.map((attachment) => {
      const review = attachment.reviewId ? this.assistantReviews.get(attachment.reviewId) : undefined;
      return {
        attachmentId: attachment.attachmentId,
        driverRevisionId: attachment.driverRevisionId,
        ...(review ? { driverReview: structuredClone(review) } : {}),
        reviewStatus: !review ? "missing" : review.schemaVersion === "qdevbot.driver-review/2" ? "confirmed" : "legacy-reconfirmation-required",
      };
    });
    const singular = driverAttachments.length === 1 ? driverAttachments[0] : undefined;
    return {
      schemaVersion: "qdevbot.station-assistant-draft/2",
      draftId: stored.draftId,
      revision: stored.revision,
      name: stored.name,
      ...(stored.importSource ? { importSource: structuredClone(stored.importSource) } : {}),
      driverAttachments,
      installedPackageDriverAttachments: [],
      ...(singular ? { driverRevisionId: singular.driverRevisionId } : {}),
      ...(singular?.driverReview ? { driverReview: structuredClone(singular.driverReview) } : {}),
      createdAt: stored.createdAt,
      updatedAt: stored.updatedAt,
    };
  }

  private appendAssistantAudit(
    draftId: string,
    action: DesktopStationAssistantAuditEntry["action"],
    details: DesktopStationAssistantAuditEntry["details"],
  ): void {
    const entries = this.assistantAudit.get(draftId) ?? [];
    entries.push({ eventId: mockUuid(), draftId, action, occurredAt: new Date().toISOString(), details });
    this.assistantAudit.set(draftId, entries);
  }

  /** Hash of everything a preview token binds: draft + attachments + reviews + profile candidate. */
  private assistantDraftSnapshotHash(draft: DesktopStationAssistantDraft): string {
    const candidate = this.assistantCandidates.get(draft.draftId) ?? null;
    return fixtureHash(canonicalJson({
      draftId: draft.draftId,
      revision: draft.revision,
      name: draft.name,
      driverAttachments: draft.driverAttachments.map((attachment) => ({
        attachmentId: attachment.attachmentId,
        driverRevisionId: attachment.driverRevisionId,
        reviewStatus: attachment.reviewStatus,
        reviewId: attachment.driverReview?.reviewId ?? null,
        reviewedDigest: attachment.driverReview?.reviewedDigest ?? null,
      })),
      candidate: candidate ? {
        schemaVersion: candidate.schemaVersion,
        draftId: candidate.draftId,
        draftRevision: candidate.draftRevision,
        candidateRevision: candidate.candidateRevision,
        model: candidate.model,
        controlDescriptor: candidate.controlDescriptor,
        importAuthority: candidate.schemaVersion === "qdevbot.station-assistant-candidate/2"
          ? candidate.importAuthority
          : null,
        candidateSha256: candidate.candidateSha256,
      } : null,
    }));
  }

  private assistantGetCandidate(payload: DesktopRequestPayloads["station.assistant.candidate.get"]): {
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate | null;
    stale: boolean;
  } {
    if (Object.keys(payload as Record<string, unknown>).length !== 1 || typeof payload.draftId !== "string") {
      throw new MockAssistantError("Station profile candidate get request is invalid or contains unknown fields.", "INVALID_CANDIDATE");
    }
    const draft = this.presentAssistantDraft(this.requireAssistantDraft(payload.draftId));
    const candidate = this.assistantCandidates.get(payload.draftId) ?? null;
    return {
      draft,
      candidate: candidate ? structuredClone(candidate) : null,
      stale: candidate !== null && candidate.draftRevision !== draft.revision,
    };
  }

  private assistantSaveCandidate(payload: DesktopRequestPayloads["station.assistant.candidate.save"]): {
    draft: DesktopStationAssistantDraft;
    candidate: DesktopStationAssistantProfileCandidate;
  } {
    if (
      Object.keys(payload as Record<string, unknown>).length !== 5 ||
      Object.keys(payload as Record<string, unknown>).some((key) => ![
        "draftId", "expectedDraftRevision", "expectedCandidateRevision", "model", "controlDescriptor",
      ].includes(key))
    ) throw new MockAssistantError("Station profile candidate save request is invalid or contains unknown fields.", "INVALID_CANDIDATE");
    const stored = this.requireAssistantDraft(payload.draftId);
    if (stored.importSource) {
      throw new MockAssistantError("Imported Station profiles must be created through the hash-bound import migration workflow.", "INVALID_CANDIDATE");
    }
    if (payload.expectedDraftRevision !== stored.revision) {
      throw new MockAssistantError("Station draft changed; reload it before saving the profile candidate.", "DRAFT_CHANGED");
    }
    const current = this.assistantCandidates.get(payload.draftId);
    if ((current?.candidateRevision ?? null) !== payload.expectedCandidateRevision) {
      throw new MockAssistantError("Station profile candidate changed; reload it before saving.", "CANDIDATE_CHANGED");
    }
    if (
      !payload.model || payload.model.schemaVersion !== "qdevbot.station-yaml-builder/1" ||
      !Array.isArray(payload.model.instruments) || payload.model.instruments.length < 1 || payload.model.instruments.length > 64
    ) throw new MockAssistantError("Station profile candidate model has an invalid schema or instrument count.", "INVALID_MODEL");
    if (payload.controlDescriptor !== null && payload.controlDescriptor.schemaVersion !== "qdevbot.station-control/1") {
      throw new MockAssistantError("Unknown or missing control descriptor schemaVersion.", "INVALID_MODEL");
    }
    const authority = {
      schemaVersion: "qdevbot.station-assistant-candidate/2" as const,
      draftId: stored.draftId,
      draftRevision: stored.revision,
      candidateRevision: (current?.candidateRevision ?? 0) + 1,
      model: structuredClone(payload.model),
      controlDescriptor: payload.controlDescriptor ? structuredClone(payload.controlDescriptor) : null,
      importAuthority: null,
      updatedAt: new Date().toISOString(),
    };
    const candidate: DesktopStationAssistantProfileCandidate = {
      ...authority,
      candidateSha256: fixtureHash(canonicalJson(authority)),
    };
    this.assistantCandidates.set(stored.draftId, candidate);
    return { draft: this.presentAssistantDraft(stored), candidate: structuredClone(candidate) };
  }

  private assistantGetImportMigration(payload: DesktopRequestPayloads["station.assistant.import.migration.get"]):
    DesktopResponsePayloads["station.assistant.import.migration.get"] {
    if (Object.keys(payload as Record<string, unknown>).length !== 1 || typeof payload.draftId !== "string") {
      throw new MockAssistantError("Imported Station migration get request is invalid or contains unknown fields.", "INVALID_MIGRATION");
    }
    const stored = this.requireAssistantDraft(payload.draftId);
    if (!stored.importSource) throw new MockAssistantError("Only an imported Station draft has a migration projection.", "INVALID_MIGRATION");
    const draft = this.presentAssistantDraft(stored);
    const instruments = stored.importSource.instruments.map((source) => {
      const matches = draft.driverAttachments
        .map((attachment) => ({ attachment, driver: this.assistantDrivers.get(attachment.driverRevisionId)! }))
        .filter(({ driver }) => `${driver.moduleName}.${driver.className}` === source.driverType);
      const confirmed = matches.filter(({ attachment }) => attachment.reviewStatus === "confirmed");
      return {
        name: source.name,
        driverType: source.driverType,
        bindingStatus: matches.length === 0
          ? "missing" as const
          : confirmed.length === 0
            ? "review-required" as const
            : confirmed.length > 1
              ? "ambiguous" as const
              : "bound" as const,
        matches: matches.map(({ attachment, driver }) => ({
          attachmentId: attachment.attachmentId,
          driverRevisionId: driver.driverRevisionId,
          ...(attachment.driverReview ? { reviewId: attachment.driverReview.reviewId } : {}),
          reviewStatus: attachment.reviewStatus,
        })),
      };
    });
    const bindings = instruments.flatMap((instrument) => {
      if (instrument.bindingStatus !== "bound") return [];
      const match = instrument.matches[0]!;
      const driver = this.assistantDrivers.get(match.driverRevisionId)!;
      const review = this.assistantReviews.get(match.reviewId!)!;
      return [{
        instrumentName: instrument.name,
        importedDriverType: instrument.driverType,
        attachmentId: match.attachmentId,
        driverRevisionId: match.driverRevisionId,
        sourceSha256: driver.sourceSha256,
        reviewId: review.reviewId,
        reviewedDigest: review.reviewedDigest,
      }];
    });
    const ready = instruments.length > 0 && instruments.every((instrument) => instrument.bindingStatus === "bound");
    const model: DesktopStructuredStationV1 | null = ready ? {
      schemaVersion: "qdevbot.station-yaml-builder/1",
      instruments: bindings.map((binding) => ({
        name: binding.instrumentName,
        driverRevisionId: binding.driverRevisionId,
        init: [],
        parameters: [],
      })),
    } : null;
    const projection = {
      draftId: draft.draftId,
      draftRevision: draft.revision,
      stationId: stored.importSource.stationId,
      stationProfileSha256: stored.importSource.stationProfileSha256,
      instruments,
      bindings,
      model,
    };
    return {
      draft,
      reviewedPackageCapabilities: [],
      migration: {
        schemaVersion: "qdevbot.station-import-migration/1",
        ...projection,
        controlDescriptorSha256: null,
        migrationSha256: fixtureHash(canonicalJson(projection)),
        status: ready ? "ready" : instruments.some((instrument) => instrument.bindingStatus === "ambiguous") ? "blocked" : "waiting-for-drivers",
        issues: [],
        userDriverCodeExecuted: false,
      },
    };
  }

  private assistantApplyImportMigration(payload: DesktopRequestPayloads["station.assistant.import.migration.apply"]):
    DesktopResponsePayloads["station.assistant.import.migration.apply"] {
    if (Object.keys(payload as Record<string, unknown>).some((key) => ![
      "draftId", "expectedDraftRevision", "expectedCandidateRevision", "expectedMigrationSha256", "bindings", "controlDescriptor",
    ].includes(key))) throw new MockAssistantError("Imported Station migration apply request contains unknown fields.", "INVALID_MIGRATION");
    const current = this.assistantGetImportMigration({ draftId: payload.draftId });
    const stored = this.requireAssistantDraft(payload.draftId);
    const existing = this.assistantCandidates.get(payload.draftId);
    if (
      stored.revision !== payload.expectedDraftRevision ||
      (existing?.candidateRevision ?? null) !== payload.expectedCandidateRevision ||
      current.migration.migrationSha256 !== payload.expectedMigrationSha256
    ) throw new MockAssistantError("Imported Station migration changed; reload it before applying.", "DRAFT_CHANGED");
    if (current.migration.status !== "ready" || !current.migration.model) {
      throw new MockAssistantError("Imported Station migration is unsupported or not ready.", "INVALID_MIGRATION");
    }
    if (current.migration.schemaVersion !== "qdevbot.station-import-migration/1") {
      throw new MockAssistantError("Installed-package migration requires real backend capability review.", "INVALID_MIGRATION");
    }
    const expectedBindings = current.migration.bindings.map(({ instrumentName, importedDriverType, attachmentId, driverRevisionId, reviewId }) => ({
      instrumentName, importedDriverType, attachmentId, driverRevisionId, reviewId,
    }));
    if (canonicalJson(payload.bindings) !== canonicalJson(expectedBindings)) {
      throw new MockAssistantError("Imported Station migration bindings changed; reload them before applying.", "DRAFT_CHANGED");
    }
    const authority = {
      schemaVersion: "qdevbot.station-assistant-candidate/2" as const,
      draftId: stored.draftId,
      draftRevision: stored.revision,
      candidateRevision: (existing?.candidateRevision ?? 0) + 1,
      model: structuredClone(current.migration.model),
      controlDescriptor: structuredClone(payload.controlDescriptor),
      importAuthority: {
        schemaVersion: "qdevbot.station-import-authority/1" as const,
        stationId: current.migration.stationId,
        stationProfileSha256: current.migration.stationProfileSha256,
        controlDescriptorSha256: null,
        migrationPolicyRevision: "qdevbot.station-import-migration/1" as const,
        migrationSha256: current.migration.migrationSha256,
        qcodesVersion: "0.56.0",
        qcodesSchemaSha256: fixtureHash("mock-qcodes-schema"),
        pythonExecutableSha256: fixtureHash("mock-python"),
        bindings: structuredClone(current.migration.bindings),
      },
      updatedAt: new Date().toISOString(),
    };
    const candidate: DesktopStationAssistantProfileCandidate = {
      ...authority,
      candidateSha256: fixtureHash(canonicalJson(authority)),
    };
    this.assistantCandidates.set(stored.draftId, candidate);
    return { draft: current.draft, candidate: structuredClone(candidate), migration: current.migration };
  }

  private assistantSaveDraft(payload: DesktopRequestPayloads["station.assistant.draft.save"]): DesktopStationAssistantDraft {
    const name = payload.name?.trim();
    if (!name) throw new MockAssistantError("Station draft name must contain 1 to 200 printable characters.", "INVALID_DRAFT");
    if (!payload.draftId) {
      if (payload.expectedRevision !== undefined) {
        throw new MockAssistantError("A new Station draft cannot declare an existing revision.", "INVALID_DRAFT");
      }
      const now = new Date().toISOString();
      const stored: MockAssistantStoredDraft = {
        draftId: mockUuid(),
        revision: 1,
        name,
        attachments: [],
        createdAt: now,
        updatedAt: now,
      };
      this.assistantDrafts.set(stored.draftId, stored);
      this.appendAssistantAudit(stored.draftId, "draft.created", { draftRevision: stored.revision });
      return this.presentAssistantDraft(stored);
    }
    const stored = this.requireAssistantDraft(payload.draftId);
    if (payload.expectedRevision !== stored.revision) {
      throw new MockAssistantError("Station draft changed; reload it before saving.", "DRAFT_CHANGED");
    }
    stored.name = name;
    stored.revision += 1;
    stored.updatedAt = new Date().toISOString();
    this.appendAssistantAudit(stored.draftId, "draft.saved", { draftRevision: stored.revision });
    return this.presentAssistantDraft(stored);
  }

  private assistantStageAttachment(payload: DesktopRequestPayloads["station.assistant.driver.attachment.stage"]): {
    draft: DesktopStationAssistantDraft;
    attachment: DesktopStationDriverAttachment;
    driver: DesktopStationDriverRevisionWithSource;
  } {
    const stored = this.requireAssistantDraft(payload.draftId);
    if (payload.expectedRevision !== stored.revision) {
      throw new MockAssistantError("Station draft changed; reload it before staging a driver.", "DRAFT_CHANGED");
    }
    const target = payload.target;
    if (!target || (target.kind !== "add" && target.kind !== "replace")) {
      throw new MockAssistantError("Driver attachment target is invalid.", "INVALID_STAGE");
    }
    let replaced: MockAssistantStoredAttachment | undefined;
    if (target.kind === "replace") {
      replaced = stored.attachments.find((attachment) => attachment.attachmentId === target.attachmentId);
      if (!replaced || replaced.driverRevisionId !== target.expectedDriverRevisionId) {
        throw new MockAssistantError("The targeted Station driver attachment changed; reload the draft.", "DRAFT_CHANGED");
      }
    }
    if (!(["imported", "generated", "labview-wrapper"] as unknown[]).includes(payload.sourceOrigin)) {
      throw new MockAssistantError("Driver source origin is invalid.", "INVALID_STAGE");
    }
    if (payload.sourceOrigin === "labview-wrapper" && payload.evidence?.transport !== "labview-wrapper") {
      throw new MockAssistantError("A LabVIEW wrapper driver requires labview-wrapper transport evidence.", "INVALID_STAGE");
    }
    const moduleName = payload.moduleName?.trim() ?? "";
    const className = payload.className?.trim() ?? "";
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(moduleName) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(className)) {
      throw new MockAssistantError("Driver module and class must be Python identifiers.", "INVALID_STAGE");
    }
    if (payload.sourceFileName !== `${moduleName}.py`) {
      throw new MockAssistantError("Single-file driver source filename must match its module name.", "INVALID_STAGE");
    }
    if (typeof payload.source !== "string" || payload.source.length < 1) {
      throw new MockAssistantError("Driver source must be UTF-8 text from 1 byte to 512 KiB.", "INVALID_STAGE");
    }
    if (/bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:token|api[_-]?key|password|secret)\s*[:=]\s*["'`][^"'`\r\n]+["'`]|:\/\/[^/@\s]+:[^/@\s]+@/i.test(payload.source)) {
      throw new MockAssistantError(
        "Driver review source must not contain credential literals; use an external credential reference at runtime.",
        "INVALID_STAGE",
      );
    }
    const evidence = this.normalizeAssistantEvidence(payload.evidence);
    const dependencies = [...new Set((payload.dependencies ?? []).map((dependency) => dependency.trim()).filter(Boolean))].sort();
    const staticScan = scanFixtureDriverSource(payload.source, className);
    if (!staticScan.entryPointFound) {
      throw new MockAssistantError(`Driver source does not define exactly one reviewed class ${className}.`, "INVALID_STAGE");
    }
    const sourceSha256 = fixtureHash(payload.source);
    const staticScanSha256 = fixtureHash(canonicalJson(staticScan));
    const identity = {
      sourceOrigin: payload.sourceOrigin as DesktopStationDriverSourceOrigin,
      sourceFileName: payload.sourceFileName,
      sourceSha256,
      moduleName,
      className,
      dependencies,
      evidence,
      staticScanPolicyRevision: MOCK_SCAN_POLICY,
      staticScanSha256,
    };
    const driverRevisionId = fixtureHash(canonicalJson(identity));
    const reviewedDigest = fixtureHash(canonicalJson({
      driverRevisionId,
      sourceSha256,
      dependencies,
      evidence,
      staticScan,
      reviewPolicyRevision: MOCK_REVIEW_POLICY,
    }));
    let driver = this.assistantDrivers.get(driverRevisionId);
    if (!driver) {
      driver = {
        driverRevisionId,
        ...identity,
        sourceSize: payload.source.length,
        staticScan,
        staticScanSha256,
        reviewedDigest,
        reviewPolicyRevision: MOCK_REVIEW_POLICY,
        createdAt: new Date().toISOString(),
        source: payload.source,
        requiresRestageForCapabilities: false,
      };
      this.assistantDrivers.set(driverRevisionId, driver);
    }
    const duplicate = stored.attachments.find(
      (attachment) => attachment.driverRevisionId === driverRevisionId && attachment.attachmentId !== replaced?.attachmentId,
    );
    if (duplicate && target.kind === "replace") {
      throw new MockAssistantError("This immutable driver revision is already attached to the Station draft.", "INVALID_STAGE");
    }
    const moduleCollision = stored.attachments.find((attachment) => {
      if (attachment.attachmentId === replaced?.attachmentId || attachment.driverRevisionId === driverRevisionId) return false;
      return this.assistantDrivers.get(attachment.driverRevisionId)?.moduleName === moduleName;
    });
    if (moduleCollision) {
      throw new MockAssistantError(
        "A different immutable driver with the same Python module name is already attached to the Station draft.",
        "INVALID_STAGE",
      );
    }
    if (duplicate) {
      this.appendAssistantAudit(stored.draftId, "driver.stage.reused", {
        draftRevision: stored.revision,
        attachmentId: duplicate.attachmentId,
        driverRevisionId,
        sourceSha256,
        userDriverCodeExecuted: false,
      });
      const presented = this.presentAssistantDraft(stored);
      return {
        draft: presented,
        attachment: structuredClone(presented.driverAttachments.find((a) => a.attachmentId === duplicate.attachmentId)!),
        driver: structuredClone(driver),
      };
    }
    const attachmentId = replaced?.attachmentId ?? mockUuid();
    if (target.kind === "replace") {
      replaced!.driverRevisionId = driverRevisionId;
      delete replaced!.reviewId;
    } else {
      stored.attachments.push({ attachmentId, driverRevisionId });
    }
    stored.revision += 1;
    stored.updatedAt = new Date().toISOString();
    this.appendAssistantAudit(stored.draftId, "driver.staged", {
      draftRevision: stored.revision,
      attachmentId,
      driverRevisionId,
      sourceSha256,
      targetKind: target.kind,
      userDriverCodeExecuted: false,
    });
    const presented = this.presentAssistantDraft(stored);
    return {
      draft: presented,
      attachment: structuredClone(presented.driverAttachments.find((a) => a.attachmentId === attachmentId)!),
      driver: structuredClone(driver),
    };
  }

  private normalizeAssistantEvidence(evidence: DesktopStationDriverEvidence): DesktopStationDriverEvidence {
    if (!evidence || typeof evidence !== "object") throw new MockAssistantError("Driver device evidence is required.", "INVALID_STAGE");
    if (!evidence.manufacturer?.trim() || !evidence.model?.trim()) {
      throw new MockAssistantError("Device manufacturer and model are required.", "INVALID_STAGE");
    }
    if (!(["visa", "serial", "usb", "tcp", "labview-wrapper", "other"] as unknown[]).includes(evidence.transport)) {
      throw new MockAssistantError("Driver transport is invalid.", "INVALID_STAGE");
    }
    const normalized: DesktopStationDriverEvidence = {
      manufacturer: evidence.manufacturer.trim(),
      model: evidence.model.trim(),
      transport: evidence.transport,
      ...(evidence.firmware?.trim() ? { firmware: evidence.firmware.trim() } : {}),
      ...(evidence.protocol?.trim() ? { protocol: evidence.protocol.trim() } : {}),
      ...(evidence.manualReference?.trim() ? { manualReference: evidence.manualReference.trim() } : {}),
    };
    if (evidence.resource !== undefined) {
      const resource = evidence.resource;
      if (!(["visa", "serial", "usb", "tcp"] as unknown[]).includes(resource.kind)) {
        throw new MockAssistantError("Driver resource kind is invalid.", "INVALID_STAGE");
      }
      if (!resource.resourceId?.trim() || !resource.address?.trim()) {
        throw new MockAssistantError("Resource ID and address are required.", "INVALID_STAGE");
      }
      if (["visa", "serial", "usb", "tcp"].includes(evidence.transport) && evidence.transport !== resource.kind) {
        throw new MockAssistantError("Driver transport and bound resource kind do not match.", "INVALID_STAGE");
      }
      normalized.resource = {
        kind: resource.kind,
        resourceId: resource.resourceId.trim(),
        address: resource.address.trim(),
        ...(resource.discoveryId?.trim() ? { discoveryId: resource.discoveryId.trim() } : {}),
        ...(resource.identityOperationId?.trim() ? { identityOperationId: resource.identityOperationId.trim() } : {}),
        ...(resource.sanitizedIdentity?.trim() ? { sanitizedIdentity: resource.sanitizedIdentity.trim() } : {}),
      };
    }
    if (evidence.sdk !== undefined) {
      if (!evidence.sdk.distribution?.trim() || !evidence.sdk.module?.trim()) {
        throw new MockAssistantError("Driver SDK distribution and module are required.", "INVALID_STAGE");
      }
      normalized.sdk = {
        distribution: evidence.sdk.distribution.trim(),
        module: evidence.sdk.module.trim(),
        ...(evidence.sdk.version?.trim() ? { version: evidence.sdk.version.trim() } : {}),
        documentReferences: (evidence.sdk.documentReferences ?? []).map((reference) => reference.trim()).filter(Boolean),
      };
    }
    return normalized;
  }

  private assistantDetachAttachment(payload: DesktopRequestPayloads["station.assistant.driver.attachment.detach"]): DesktopStationAssistantDraft {
    const stored = this.requireAssistantDraft(payload.draftId);
    if (payload.expectedRevision !== stored.revision) {
      throw new MockAssistantError("Station draft changed; reload it before detaching a driver.", "DRAFT_CHANGED");
    }
    const attachment = stored.attachments.find((candidate) => candidate.attachmentId === payload.attachmentId);
    if (!attachment || attachment.driverRevisionId !== payload.expectedDriverRevisionId) {
      throw new MockAssistantError("The targeted Station driver attachment changed; reload the draft.", "DRAFT_CHANGED");
    }
    stored.attachments = stored.attachments.filter((candidate) => candidate.attachmentId !== payload.attachmentId);
    stored.revision += 1;
    stored.updatedAt = new Date().toISOString();
    this.appendAssistantAudit(stored.draftId, "driver.detached", {
      draftRevision: stored.revision,
      attachmentId: payload.attachmentId,
      driverRevisionId: payload.expectedDriverRevisionId,
    });
    return this.presentAssistantDraft(stored);
  }

  private assistantListAttachments(payload: DesktopRequestPayloads["station.assistant.driver.attachment.list"]): {
    draft: DesktopStationAssistantDraft;
    attachments: Array<{ attachment: DesktopStationDriverAttachment; driver: DesktopStationDriverRevisionWithSource }>;
  } {
    const stored = this.requireAssistantDraft(payload.draftId);
    const presented = this.presentAssistantDraft(stored);
    return {
      draft: presented,
      attachments: presented.driverAttachments.map((attachment) => ({
        attachment: structuredClone(attachment),
        driver: structuredClone(this.assistantDrivers.get(attachment.driverRevisionId)!),
      })),
    };
  }

  private assistantReviewConfirm(payload: DesktopRequestPayloads["station.assistant.driver.review.confirm"]): DesktopStationAssistantDraft {
    if (payload.confirmed !== true) {
      throw new MockAssistantError("Explicit source review confirmation is required.", "INVALID_REVIEW");
    }
    const stored = this.requireAssistantDraft(payload.draftId);
    if (payload.expectedRevision !== stored.revision) {
      throw new MockAssistantError("Station draft changed; reload it before confirming review.", "DRAFT_CHANGED");
    }
    if (payload.attachmentId === undefined && stored.attachments.length !== 1) {
      throw new MockAssistantError("An explicit attachmentId is required unless the Station draft has exactly one driver.", "INVALID_REVIEW");
    }
    const attachment = payload.attachmentId
      ? stored.attachments.find((candidate) => candidate.attachmentId === payload.attachmentId)
      : stored.attachments[0];
    if (!attachment || attachment.driverRevisionId !== payload.driverRevisionId) {
      throw new MockAssistantError("The reviewed driver is no longer attached to this Station draft.", "INVALID_REVIEW");
    }
    const driver = this.assistantDrivers.get(payload.driverRevisionId);
    if (!driver) throw new MockAssistantError(`Unknown Station driver revision: ${payload.driverRevisionId}`, "INVALID_REVIEW");
    if (driver.sourceSha256 !== payload.sourceSha256) {
      throw new MockAssistantError("Driver source changed after review; review the current hash again.", "INVALID_REVIEW");
    }
    if (driver.reviewedDigest !== payload.reviewedDigest || payload.policyRevision !== MOCK_REVIEW_POLICY) {
      throw new MockAssistantError("Driver review digest or review policy changed; review the current evidence and source again.", "INVALID_REVIEW");
    }
    const review: DesktopStationDriverReview = {
      schemaVersion: "qdevbot.driver-review/2",
      draftId: stored.draftId,
      attachmentId: attachment.attachmentId,
      reviewId: mockUuid(),
      driverRevisionId: driver.driverRevisionId,
      sourceSha256: driver.sourceSha256,
      reviewedDigest: driver.reviewedDigest,
      policyRevision: MOCK_REVIEW_POLICY,
      confirmed: true,
      reviewer: "local-user",
      confirmedAt: new Date().toISOString(),
    };
    this.assistantReviews.set(review.reviewId, review);
    attachment.reviewId = review.reviewId;
    stored.revision += 1;
    stored.updatedAt = new Date().toISOString();
    this.appendAssistantAudit(stored.draftId, "driver.review.confirmed", {
      draftRevision: stored.revision,
      attachmentId: attachment.attachmentId,
      driverRevisionId: review.driverRevisionId,
      sourceSha256: review.sourceSha256,
      reviewedDigest: review.reviewedDigest,
      reviewId: review.reviewId,
    });
    return this.presentAssistantDraft(stored);
  }

  private assistantProfilePreview(payload: DesktopRequestPayloads["station.assistant.profile.preview"]): DesktopStationProfilePreview {
    if (
      Object.keys(payload as Record<string, unknown>).some((key) => ![
        "draftId", "expectedRevision", "expectedRuntimeFingerprintHash",
      ].includes(key))
    ) throw new MockAssistantError("Station profile preview request is invalid or contains unknown fields.", "INVALID_MODEL");
    const stored = this.requireAssistantDraft(payload.draftId);
    if (payload.expectedRevision !== stored.revision) {
      throw new MockAssistantError("Station draft changed; reload it before previewing.", "DRAFT_CHANGED");
    }
    const candidate = this.assistantCandidates.get(stored.draftId);
    if (!candidate) throw new MockAssistantError("Save the Station profile candidate before previewing.", "CANDIDATE_REQUIRED");
    if (candidate.draftRevision !== stored.revision) {
      throw new MockAssistantError("Station profile candidate is stale; review and save it again before previewing.", "CANDIDATE_CHANGED");
    }
    const model = candidate.model;
    if (!model || model.schemaVersion !== "qdevbot.station-yaml-builder/1" || !Array.isArray(model.instruments) ||
        model.instruments.length < 1 || model.instruments.length > 64) {
      throw new MockAssistantError("Station structured model has an invalid schema or instrument count.", "INVALID_MODEL");
    }
    const presented = this.presentAssistantDraft(stored);
    const capabilityByRevision = new Map<string, {
      attachment: DesktopStationDriverAttachment;
      driver: DesktopStationDriverRevisionWithSource;
      review: DesktopStationDriverReview;
      allowedInitKeys: string[];
      requiredInitKeys: string[];
      allowsAddress: boolean;
      requiresAddress: boolean;
      allowsPort: boolean;
      requiresPort: boolean;
      allowedParameterPaths: string[];
      capabilityRevisionId: string;
      capabilityEvidence: "reviewed-static" | "reviewed-runtime-observation";
    }>();
    const seenNames = new Set<string>();
    for (const instrument of model.instruments) {
      if (!instrument || typeof instrument.name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(instrument.name)) {
        throw new MockAssistantError("Instrument name must be a non-sensitive ASCII Python identifier up to 64 characters.", "INVALID_MODEL");
      }
      if (seenNames.has(instrument.name)) throw new MockAssistantError("Duplicate instrument name.", "INVALID_MODEL");
      seenNames.add(instrument.name);
      if (!/^[a-f0-9]{64}$/.test(instrument.driverRevisionId ?? "")) {
        throw new MockAssistantError(`Instrument ${instrument.name} driver revision must be a SHA-256 hash.`, "INVALID_MODEL");
      }
      let capability = capabilityByRevision.get(instrument.driverRevisionId);
      if (!capability) {
        const attachment = presented.driverAttachments.find((candidate) => candidate.driverRevisionId === instrument.driverRevisionId);
        if (!attachment) {
          throw new MockAssistantError("Station model references a driver revision that is not attached to the draft.", "INVALID_MODEL");
        }
        const review = attachment.driverReview;
        if (!review || review.schemaVersion !== "qdevbot.driver-review/2") {
          throw new MockAssistantError("Station revision requires an attachment-owned driver review.", "REVIEW_REQUIRED");
        }
        const driver = this.assistantDrivers.get(attachment.driverRevisionId)!;
        const scan = driver.staticScan;
        if (!("constructorState" in scan) || scan.constructorState !== "declared") {
          throw new MockAssistantError("Driver constructor is inherited and cannot be treated as a reviewed static capability.", "INVALID_MODEL");
        }
        if (!scan.keywordConstructorArguments.includes("name")) {
          throw new MockAssistantError("Driver must explicitly accept the QCoDeS Station instrument name as a keyword argument.", "INVALID_MODEL");
        }
        const excluded = new Set(["name", "address", "port"]);
        capability = {
          attachment,
          driver,
          review,
          allowedInitKeys: scan.keywordConstructorArguments.filter((key) => !excluded.has(key)).sort(),
          requiredInitKeys: scan.requiredKeywordConstructorArguments.filter((key) => !excluded.has(key)).sort(),
          allowsAddress: scan.keywordConstructorArguments.includes("address"),
          requiresAddress: scan.requiredKeywordConstructorArguments.includes("address"),
          allowsPort: scan.keywordConstructorArguments.includes("port"),
          requiresPort: scan.requiredKeywordConstructorArguments.includes("port"),
          allowedParameterPaths: [...scan.parameterHints].sort(),
          capabilityRevisionId: fixtureHash(`capability:${driver.driverRevisionId}`),
          capabilityEvidence: "reviewed-static" as "reviewed-static" | "reviewed-runtime-observation",
        };
        capabilityByRevision.set(instrument.driverRevisionId, capability);
      }
      const initNames = new Set<string>();
      for (const entry of instrument.init ?? []) {
        if (["name", "address", "port"].includes(entry.name)) {
          throw new MockAssistantError(`Instrument ${instrument.name} init.${entry.name} is forbidden; Station owns name, address, and port fields.`, "INVALID_MODEL");
        }
        if (!capability.allowedInitKeys.includes(entry.name)) {
          throw new MockAssistantError("Instrument init key is not present in the bound capability.", "INVALID_MODEL");
        }
        if (initNames.has(entry.name)) throw new MockAssistantError("Instrument has a duplicate init key.", "INVALID_MODEL");
        initNames.add(entry.name);
      }
      const missingInit = capability.requiredInitKeys.find((key) => !initNames.has(key));
      if (missingInit) throw new MockAssistantError(`Instrument ${instrument.name} is missing a required init argument.`, "INVALID_MODEL");
      if (instrument.address !== undefined && !capability.allowsAddress) {
        throw new MockAssistantError(`Instrument ${instrument.name} driver does not explicitly support an address argument.`, "INVALID_MODEL");
      }
      if (capability.requiresAddress && instrument.address === undefined) {
        throw new MockAssistantError(`Instrument ${instrument.name} is missing its required address.`, "INVALID_MODEL");
      }
      if (instrument.port !== undefined && !capability.allowsPort) {
        throw new MockAssistantError(`Instrument ${instrument.name} driver does not explicitly support a port argument.`, "INVALID_MODEL");
      }
      if (capability.requiresPort && instrument.port === undefined) {
        throw new MockAssistantError(`Instrument ${instrument.name} is missing its required port.`, "INVALID_MODEL");
      }
      for (const parameter of instrument.parameters ?? []) {
        if (!capability.allowedParameterPaths.includes(parameter.path)) {
          throw new MockAssistantError("Parameter is not present in the bound capability for the instrument.", "INVALID_MODEL");
        }
      }
    }
    // Capability-review upgrade: when EVERY instrument using a driver has an
    // exact confirmed review for this model, its binding upgrades to the
    // reviewed-runtime-observation capability (intersected allowlist).
    const structuredModelSha256 = sha256HexUtf8(canonicalJson(model));
    let allCapabilitiesReviewed = capabilityByRevision.size > 0;
    for (const capability of capabilityByRevision.values()) {
      const instrumentModels = model.instruments.filter(
        (instrument) => instrument.driverRevisionId === capability.driver.driverRevisionId,
      );
      const reviews = instrumentModels.map((instrument) =>
        this.capabilityReviewByQuery.get(
          `${capability.driver.driverRevisionId}:${instrument.name}:${structuredModelSha256}`,
        ),
      );
      if (reviews.length !== instrumentModels.length || reviews.some((entry) => entry === undefined)) {
        allCapabilitiesReviewed = false;
        continue;
      }
      const exactReviews = reviews.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
      const allowedParameterPaths = exactReviews.slice(1).reduce(
        (intersection, entry) => intersection.filter((path) => entry.review.allowedParameterPaths.includes(path)),
        [...exactReviews[0]!.review.allowedParameterPaths],
      ).sort();
      capability.allowedParameterPaths = allowedParameterPaths;
      capability.capabilityRevisionId = fixtureHash(
        `capability-review-binding:${capability.driver.driverRevisionId}:${structuredModelSha256}:${allowedParameterPaths.join(",")}`,
      );
      capability.capabilityEvidence = "reviewed-runtime-observation";
    }
    const controlDescriptor = candidate.controlDescriptor ?? undefined;
    if (controlDescriptor !== undefined && controlDescriptor?.schemaVersion !== "qdevbot.station-control/1") {
      throw new MockAssistantError("Unknown or missing control descriptor schemaVersion.", "INVALID_MODEL");
    }
    const issues: DesktopStationProfilePreview["issues"] = [];
    if (!controlDescriptor) {
      issues.push({
        severity: "warning",
        code: "CONTROL_DESCRIPTOR_MISSING",
        path: "$.controlDescriptor",
        message: "Station can be imported, but it cannot control hardware until an audited safety provider is configured.",
      });
    } else {
      const allowedParameters = new Map<string, Set<string>>();
      for (const instrument of model.instruments) {
        allowedParameters.set(instrument.name, new Set(
          (instrument.parameters ?? []).flatMap((parameter) => (parameter.alias ? [parameter.path, parameter.alias] : [parameter.path])),
        ));
      }
      const groups = [
        ["$.controlDescriptor.health.readbacks", controlDescriptor.health?.readbacks ?? []],
        ["$.controlDescriptor.health.identityQueries", controlDescriptor.health?.identityQueries ?? []],
        ["$.controlDescriptor.safetyProvider.finalReadbacks", controlDescriptor.safetyProvider?.finalReadbacks ?? []],
      ] as const;
      for (const [path, references] of groups) {
        references.forEach((reference, index) => {
          if (!allowedParameters.get(reference.instrument)?.has(reference.parameter)) {
            issues.push({
              severity: "error",
              code: "CONTROL_UNKNOWN_PARAMETER",
              path: `${path}[${index}].parameter`,
              message: "Control descriptor parameter is not present in the reviewed driver capability.",
            });
          }
        });
      }
    }
    const importable = issues.every((issue) => issue.severity !== "error");
    const controlReadiness: DesktopStationProfilePreview["readiness"]["controlReadiness"] = !importable
      ? "invalid"
      : controlDescriptor
        ? "driver-unverified"
        : "missing-safety";
    const driversByRevision = new Map([...capabilityByRevision.values()].map((capability) => [capability.driver.driverRevisionId, capability.driver]));
    const stationYaml = renderFixtureStationYaml(model, driversByRevision);
    const stationYamlSha256 = fixtureHash(stationYaml);
    const normalizedModelSha256 = fixtureHash(JSON.stringify(model));
    const now = new Date().toISOString();
    const allDependencies = [...new Set([...capabilityByRevision.values()].flatMap((capability) => capability.driver.dependencies))].sort();
    const runtimeFingerprint: NonNullable<DesktopStationProfilePreview["runtimeFingerprint"]> = {
      schemaVersion: "qdevbot.runtime-fingerprint/1",
      fingerprintHash: fixtureHash("mock-runtime-fingerprint"),
      environment: {
        kind: "managed",
        path: "/Users/scientist/.qdevbot/runtime/py311",
        pythonPath: "/Users/scientist/.qdevbot/runtime/py311/bin/python",
      },
      python: {
        executableRealPath: "/Users/scientist/.qdevbot/runtime/py311/bin/python",
        executableSha256: fixtureHash("python-executable"),
        prefixRealPath: "/Users/scientist/.qdevbot/runtime/py311",
        basePrefixRealPath: "/Users/scientist/.qdevbot/runtime/py311",
        basePackagesIncluded: false,
        sitePackagesRealPaths: ["/Users/scientist/.qdevbot/runtime/py311/lib/python3.11/site-packages"],
        siteStartup: {
          policy: "hashed-not-executed-v1",
          targetsAttested: false,
          sha256: fixtureHash("site-startup"),
          pthFileCount: 0,
          executablePthFileCount: 0,
        },
        version: "3.11.9",
        implementation: "CPython",
        platform: "macOS-15",
        machine: "arm64",
      },
      packages: { qcodes: "0.56.0" },
      packageArtifacts: {},
      qcodesSchema: {
        path: "env/lib/python3.11/site-packages/qcodes/station/schema.json",
        sha256: fixtureHash("qcodes-schema"),
      },
      dependencies: allDependencies.map((requirement) => ({
        requirement,
        distribution: requirement.split(/[<>=!~]/, 1)[0]!.toLowerCase(),
        installedVersion: "1.0.0",
        markerApplies: true,
        satisfied: true,
      })),
      createdAt: now,
    };
    const driverBindings: DesktopStationProfileDriverBinding[] = [...capabilityByRevision.values()]
      .map((capability) => ({
        attachmentId: capability.attachment.attachmentId,
        driverRevisionId: capability.driver.driverRevisionId,
        reviewId: capability.review.reviewId,
        sourceSha256: capability.driver.sourceSha256,
        reviewedDigest: capability.review.reviewedDigest,
        capabilityRevisionId: capability.capabilityRevisionId,
        moduleName: capability.driver.moduleName,
        className: capability.driver.className,
        dependencies: [...capability.driver.dependencies],
      }))
      .sort((left, right) => (left.driverRevisionId < right.driverRevisionId ? -1 : left.driverRevisionId > right.driverRevisionId ? 1 : 0));
    const qcodesValidation = importable
      ? {
          validatedHash: fixtureHash(`${stored.name}${stationYaml}${controlDescriptor ? canonicalJson(controlDescriptor) : "missing"}`),
          version: "0.56.0",
          schemaPath: "env/lib/python3.11/site-packages/qcodes/station/schema.json",
          schemaSha256: fixtureHash("qcodes-schema"),
        }
      : undefined;
    const preview: DesktopStationProfilePreview = {
      draft: { draftId: stored.draftId, revision: stored.revision, name: stored.name },
      stationYaml,
      stationYamlSha256,
      normalizedModel: structuredClone(model),
      normalizedModelSha256,
      runtimeFingerprint,
      driverBindings,
      ...(qcodesValidation ? { qcodesValidation } : {}),
      policies: {
        revisionPolicy: MOCK_REVISION_POLICY,
        builderPolicy: MOCK_BUILDER_POLICY,
        yamlPolicy: MOCK_YAML_POLICY,
        staticCapabilityPolicy: MOCK_STATIC_CAPABILITY_POLICY,
      },
      readiness: {
        importable,
        driverVerification: allCapabilitiesReviewed ? "reviewed-runtime-observation" : "reviewed-static-only",
        runtimeDriverVerified: false,
        controlReady: false,
        controlReadiness,
      },
      issues,
      executionEvidence: {
        userDriverCodeExecuted: false,
        candidateSourceExecuted: false,
        driverImported: false,
        instrumentInstantiated: false,
        deviceCommandSent: false,
        networkScanPerformed: false,
        connectivityChecked: false,
      },
    };
    if (!importable || !qcodesValidation) return preview;
    const proposedStationRevisionId = fixtureHash(canonicalJson({
      name: stored.name,
      stationYamlSha256,
      normalizedModelSha256,
      controlDescriptorSha256: controlDescriptor ? fixtureHash(canonicalJson(controlDescriptor)) : null,
      driverBindings,
      runtimeFingerprintHash: runtimeFingerprint.fingerprintHash,
    }));
    this.assistantTokenCounter += 1;
    const token = `qdstp1_${fixtureHash(`preview-token:${stored.draftId}:${this.assistantTokenCounter}`).slice(0, 43)}`;
    const record: MockAssistantPreviewToken = {
      token,
      draftId: stored.draftId,
      expectedRevision: stored.revision,
      expiresAt: new Date(Date.now() + MOCK_TOKEN_TTL_MS).toISOString(),
      state: "active",
      draftSnapshotHash: this.assistantDraftSnapshotHash(presented),
      proposedStationRevisionId,
      controlDescriptorSha256: controlDescriptor ? fixtureHash(canonicalJson(controlDescriptor)) : null,
      preview,
    };
    this.assistantTokens.set(token, record);
    return {
      ...preview,
      validationToken: token,
      tokenExpiresAt: record.expiresAt,
      proposedStationRevisionId,
    };
  }

  private assistantRevisionCommit(payload: DesktopRequestPayloads["station.assistant.revision.commit"]): DesktopStationRevision {
    const record = payload.validationToken ? this.assistantTokens.get(payload.validationToken) : undefined;
    if (!record || record.draftId !== payload.draftId || record.expectedRevision !== payload.expectedRevision) {
      throw new MockAssistantError("Station validation token is unavailable or invalid for this draft.", "TOKEN_INVALID");
    }
    if (record.state === "committed") return structuredClone(record.committedRevision!);
    if (Date.now() >= Date.parse(record.expiresAt)) {
      throw new MockAssistantError("Station validation token is unavailable or invalid for this draft.", "TOKEN_INVALID");
    }
    const stored = this.requireAssistantDraft(payload.draftId);
    const presented = this.presentAssistantDraft(stored);
    if (this.assistantDraftSnapshotHash(presented) !== record.draftSnapshotHash) {
      throw new MockAssistantError("Station draft attachment or review authority changed after preview; create a new preview.", "PREVIEW_STALE");
    }
    const preview = record.preview;
    const revision: DesktopStationRevision = {
      schemaVersion: MOCK_REVISION_POLICY,
      stationRevisionId: record.proposedStationRevisionId,
      draftId: record.draftId,
      draftRevision: record.expectedRevision,
      name: preview.draft.name,
      stationYamlSha256: preview.stationYamlSha256,
      normalizedModelSha256: preview.normalizedModelSha256,
      controlDescriptorSha256: record.controlDescriptorSha256,
      builderPolicyRevision: preview.policies.builderPolicy,
      yamlPolicyRevision: preview.policies.yamlPolicy,
      runtimeFingerprintHash: preview.runtimeFingerprint!.fingerprintHash,
      qcodesVersion: preview.qcodesValidation!.version,
      qcodesSchemaSha256: preview.qcodesValidation!.schemaSha256,
      driverBindings: preview.driverBindings.map((binding) => {
        const { attachmentId: _attachmentId, reviewId: _reviewId, ...functional } = binding;
        return functional;
      }),
      controlReadiness: preview.readiness.controlReadiness,
      createdAt: new Date().toISOString(),
      executionEvidence: structuredClone(preview.executionEvidence),
    };
    record.state = "committed";
    record.committedRevision = revision;
    this.assistantRevisions.set(revision.stationRevisionId, structuredClone(revision));
    this.assistantRevisionMeta.set(revision.stationRevisionId, {
      qcodesValidatedHash: preview.qcodesValidation!.validatedHash,
      manifestSha256: fixtureHash(`revision-manifest:${revision.stationRevisionId}`),
    });
    return structuredClone(revision);
  }

  /** Promotion: registers the committed revision as a Library Station.
   * Idempotent per revision (deterministic qdst_<revisionId> stationId). The
   * mock never resolves external safety providers and never probes drivers:
   * probeStatus stays "not-run" and readiness can never be "ready". */
  private assistantRevisionPromote(payload: DesktopRequestPayloads["station.revision.promote"]): {
    station: DesktopStationSummary;
    promotion: DesktopStationPromotionEvidence;
  } {
    if (!/^[a-f0-9]{64}$/.test(payload.stationRevisionId ?? "")) {
      throw new MockAssistantError("Station revision ID is invalid.", "INVALID_REVISION");
    }
    const authorization = this.executionAuthorizations.get(payload.stationRevisionId) ?? null;
    const promoted = this.stations.find(
      (station) => station.stationRevisionId === payload.stationRevisionId && station.promotion,
    );
    if (promoted) {
      // Re-promote: a recorded execution authorization upgrades the Library
      // entry (promotion v2 only when the provider resolved); otherwise the
      // promote is idempotent and returns the same entry.
      if (authorization) return this.upgradePromotedExecutionTrust(promoted, authorization);
      return { station: structuredClone(promoted), promotion: structuredClone(promoted.promotion!) };
    }
    const revision = this.assistantRevisions.get(payload.stationRevisionId);
    const meta = this.assistantRevisionMeta.get(payload.stationRevisionId);
    if (!revision || !meta) {
      throw new MockAssistantError("Immutable Station revision is unavailable or invalid.", "UNKNOWN_REVISION");
    }
    const stationId = `qdst_${revision.stationRevisionId}`;
    const providerResolved = false;
    const controlReadiness = revision.controlDescriptorSha256 !== null ? "provider-unavailable" : "missing-safety";
    const promotion: DesktopStationPromotionEvidence = {
      schemaVersion: "qdevbot.station-promotion/1",
      stationId,
      stationRevisionId: revision.stationRevisionId,
      manifestSha256: meta.manifestSha256,
      runtimeFingerprintHash: revision.runtimeFingerprintHash,
      qcodesValidatedHash: meta.qcodesValidatedHash,
      controlReadiness,
      providerResolved,
      promotedAt: new Date().toISOString(),
      userDriverCodeExecuted: false,
    };
    const station: DesktopStationSummary = {
      stationId,
      name: revision.name,
      profilePath: `/registry/${revision.name}/station.yaml`,
      profileHash: revision.stationYamlSha256,
      stationType: "local",
      health: "unknown",
      safetyLock: false,
      controlReadiness,
      stationRevisionId: revision.stationRevisionId,
      stationRevisionManifestSha256: meta.manifestSha256,
      runtimeFingerprintHash: revision.runtimeFingerprintHash,
      drivers: revision.driverBindings
        .map((binding) => ({
          driverRevisionId: binding.driverRevisionId,
          sourceSha256: binding.sourceSha256,
          capabilityRevisionId: binding.capabilityRevisionId,
          moduleName: binding.moduleName,
          className: binding.className,
          dependencies: [...binding.dependencies],
          probeStatus: "not-run" as const,
        }))
        .sort((left, right) => left.driverRevisionId.localeCompare(right.driverRevisionId)),
      promotion,
      // An authorization recorded before the first promote lands verbatim —
      // never as a readiness upgrade (provider resolution is still required).
      ...(authorization
        ? { executionTrustStatus: "authorized" as const, driverExecutionAuthorization: structuredClone(authorization) }
        : {}),
    };
    this.stations.push(station);
    return { station: structuredClone(station), promotion: structuredClone(promotion) };
  }

  /**
   * Sandboxed driver probe (station.driver.probe, evidence schema
   * qdevbot.station-driver-probe/2). Mirrors the real service/registry: only a
   * promoted Station revision can be probed; an "observed" result means ONLY
   * static inspection verified + sandbox clean-exit — trustedImportCompletion
   * stays false. It supplies the final readiness gate only when this exact
   * revision already has a resolved provider and explicit execution trust.
   * The failure variant (test hook nextDriverProbeOutcome) mirrors the
   * service's not-executed result shape. Driver revisions are replaced, never
   * mutated, so earlier station.list copies stay isolated.
   */
  private stationDriverProbe(payload: DesktopRequestPayloads["station.driver.probe"]): {
    station: DesktopStationSummary;
    probe: DesktopStationDriverProbeEvidence;
  } {
    const index = this.stations.findIndex((station) => station.stationId === payload.stationId);
    const station = index >= 0 ? this.stations[index]! : undefined;
    if (
      !station?.promotion ||
      !station.stationRevisionId ||
      station.stationRevisionId !== payload.stationRevisionId ||
      station.stationId !== `qdst_${payload.stationRevisionId}`
    ) {
      throw new MockAssistantError(
        "Station driver probe authority is invalid: only the promoted Station revision can be probed.",
        "UNKNOWN_STATION_REVISION",
      );
    }
    const observed = this.nextDriverProbeOutcome === "observed";
    const now = new Date().toISOString();
    const drivers = (station.drivers ?? []).map((driver) =>
      observed
        ? {
            driverRevisionId: driver.driverRevisionId,
            sourceSha256: driver.sourceSha256,
            moduleName: driver.moduleName,
            className: driver.className,
            staticInspection: "verified" as const,
            sandboxObservation: "clean-exit" as const,
            status: "observed" as const,
            durationMs: 42,
            userDriverCodeExecuted: true,
            trustedImportCompletion: false as const,
          }
        : {
            driverRevisionId: driver.driverRevisionId,
            sourceSha256: driver.sourceSha256,
            moduleName: driver.moduleName,
            className: driver.className,
            staticInspection: "failed" as const,
            sandboxObservation: "not-run" as const,
            status: "failed" as const,
            failureCode: "driver-import-failed" as const,
            durationMs: 0,
            userDriverCodeExecuted: false,
            trustedImportCompletion: false as const,
          });
    const evidence: DesktopStationDriverProbeEvidence = {
      schemaVersion: "qdevbot.station-driver-probe/2",
      probeId: mockUuid(),
      stationId: station.stationId,
      stationRevisionId: payload.stationRevisionId,
      manifestSha256: station.stationRevisionManifestSha256 ?? fixtureHash(`manifest:${payload.stationRevisionId}`),
      runtimeFingerprintHash: station.runtimeFingerprintHash ?? fixtureHash(`runtime:${payload.stationRevisionId}`),
      stationAuthoritySha256: fixtureHash(`authority:${station.stationId}`),
      sandbox: {
        schemaVersion: "qdevbot.driver-probe-sandbox-attestation/1",
        providerId: "qdevbot.macos-seatbelt",
        policyRevision: "seatbelt-profile/1",
        sandboxExecutablePath: "/usr/bin/sandbox-exec",
        sandboxExecutableSha256: fixtureHash("sandbox-exec"),
        profileSha256: fixtureHash("sandbox-profile"),
        workerSha256: fixtureHash("sandbox-worker"),
        runtimeFingerprintHash: station.runtimeFingerprintHash ?? fixtureHash(`runtime:${payload.stationRevisionId}`),
        selfTestHash: fixtureHash("sandbox-self-test"),
        verifiedAt: now,
      },
      status: observed ? "observed" : "failed",
      ...(observed ? {} : { failureCode: "driver-import-failed" as const }),
      drivers: structuredClone(drivers),
      startedAt: now,
      completedAt: now,
      userDriverCodeExecuted: observed,
      trustedImportCompletion: false,
      instrumentInstantiated: false,
      connectivityChecked: false,
      networkAccessAllowed: false,
      deviceAccessAllowed: false,
      subprocessAllowed: false,
    };
    const canBecomeReady = observed && station.executionTrustStatus === "authorized" &&
      station.driverExecutionAuthorization?.scope === "exact-station-revision" &&
      station.promotion.schemaVersion === "qdevbot.station-promotion/2" &&
      station.promotion.providerResolved === true &&
      station.promotion.executionAuthorizationId === station.driverExecutionAuthorization.authorizationId &&
      station.promotion.executionAuthoritySha256 === station.driverExecutionAuthorization.authoritySha256;
    const controlReadiness = canBecomeReady
      ? "ready" as const
      : station.controlReadiness === "ready" || station.controlReadiness === "invalid"
        ? "driver-unverified" as const
        : station.controlReadiness;
    const promotion = station.promotion.schemaVersion === "qdevbot.station-promotion/2" &&
      station.promotion.controlReadiness !== controlReadiness
      ? { ...station.promotion, controlReadiness }
      : station.promotion;
    const updated: DesktopStationSummary = {
      ...station,
      drivers: (station.drivers ?? []).map((driver, driverIndex) => ({
        ...driver,
        probeStatus: drivers[driverIndex]!.status === "observed" ? ("observed" as const) : ("failed" as const),
      })),
      controlReadiness,
      promotion,
      driverProbe: structuredClone(evidence),
    };
    this.stations[index] = updated;
    return { station: structuredClone(updated), probe: evidence };
  }

  private stationConnectivityReview(
    payload: DesktopRequestPayloads["station.connectivity.review"],
  ): DesktopStationConnectivityReview {
    const station = this.stations.find((candidate) => candidate.stationId === payload.stationId);
    const driver = station?.drivers?.find((candidate) => candidate.driverRevisionId === payload.driverRevisionId);
    if (!station?.promotion || station.stationRevisionId !== payload.stationRevisionId || !driver || station.executionTrustStatus !== "authorized") {
      throw new MockAssistantError("Station connectivity authority is unavailable.", "UNKNOWN_STATION_REVISION");
    }
    return {
      schemaVersion: "qdevbot.station-connectivity-review/1",
      confirmationToken: `qdsct1_${"A".repeat(43)}`,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      authority: {
        stationId: station.stationId,
        stationRevisionId: payload.stationRevisionId,
        manifestSha256: station.stationRevisionManifestSha256!,
        runtimeFingerprintHash: station.runtimeFingerprintHash!,
        driverRevisionId: driver.driverRevisionId,
        artifactKind: "source",
        sourceSha256: driver.sourceSha256,
      },
      operation: {
        instrumentNames: [driver.moduleName],
        resource: {
          kind: "visa",
          resourceId: "visa-2adaf32e8cad79655a71",
          address: "USB0::QDEVBOT::INSTR",
        },
        query: "*IDN?",
        readOnly: true,
      },
      policy: { driverCodeExecuted: false, settingCommandAllowed: false, resetCommandAllowed: false, networkScanAllowed: false },
    };
  }

  private stationConnectivityConfirm(
    payload: DesktopRequestPayloads["station.connectivity.confirm"],
  ): DesktopStationConnectivityEvidence {
    if (!payload.confirmed || !payload.confirmationToken.startsWith("qdsct1_")) {
      throw new MockAssistantError("Explicit connectivity confirmation is required.", "CONFIRMATION_REQUIRED");
    }
    const review = this.stationConnectivityReview(payload);
    if (review.schemaVersion !== "qdevbot.station-connectivity-review/1") {
      throw new MockAssistantError("Mock VISA connectivity review changed type.", "MOCK_PROTOCOL_ERROR");
    }
    return {
      schemaVersion: "qdevbot.station-connectivity-evidence/1",
      authority: review.authority,
      operationId: mockUuid(),
      checkedAt: new Date().toISOString(),
      query: "*IDN?",
      identity: "QDevBot,Reviewed VISA fixture,1,1.0",
      connectivity: "reachable",
      driverCodeExecuted: false,
      deviceCommandSent: true,
      settingCommandSent: false,
      resetCommandSent: false,
      networkScanPerformed: false,
    };
  }

  /** Fixture runtime fingerprint (identity fields only, no timestamp). */
  private mockRuntimeFingerprint(): Omit<DesktopRuntimeFingerprint, "createdAt"> {
    return {
      schemaVersion: "qdevbot.runtime-fingerprint/1",
      fingerprintHash: fixtureHash("mock-runtime-fingerprint"),
      environment: {
        kind: "managed",
        path: "/Users/scientist/.qdevbot/runtime/py311",
        pythonPath: "/Users/scientist/.qdevbot/runtime/py311/bin/python",
      },
      python: {
        executableRealPath: "/Users/scientist/.qdevbot/runtime/py311/bin/python",
        executableSha256: fixtureHash("python-executable"),
        prefixRealPath: "/Users/scientist/.qdevbot/runtime/py311",
        basePrefixRealPath: "/Users/scientist/.qdevbot/runtime/py311",
        basePackagesIncluded: false,
        sitePackagesRealPaths: ["/Users/scientist/.qdevbot/runtime/py311/lib/python3.11/site-packages"],
        siteStartup: {
          policy: "hashed-not-executed-v1",
          targetsAttested: false,
          sha256: fixtureHash("site-startup"),
          pthFileCount: 0,
          executablePthFileCount: 0,
        },
        version: "3.11.9",
        implementation: "CPython",
        platform: "macOS-15",
        machine: "arm64",
      },
      packages: { qcodes: "0.56.0" },
      packageArtifacts: {},
      qcodesSchema: {
        path: "env/lib/python3.11/site-packages/qcodes/station/schema.json",
        sha256: fixtureHash("qcodes-schema"),
      },
      dependencies: [],
    };
  }

  /**
   * Authority source for an execution-trust review: the exact hash chain of a
   * committed revision (assistant-committed or an already-promoted Library
   * Station) plus the full driver sources the user must review.
   */
  private executionTrustSource(stationRevisionId: string): {
    authority: DesktopStationDriverExecutionTrustAuthority;
    drivers: DesktopStationDriverExecutionTrustReview["drivers"];
  } | null {
    const revision = this.assistantRevisions.get(stationRevisionId);
    const meta = this.assistantRevisionMeta.get(stationRevisionId);
    if (revision && meta) {
      // Functional bindings strip the attachment/review linkage at commit —
      // recover it from the draft attachments that produced this revision.
      const linkFor = (driverRevisionId: string) => {
        for (const draft of this.assistantDrafts.values()) {
          const attachment = draft.attachments.find((candidate) => candidate.driverRevisionId === driverRevisionId);
          if (attachment) return attachment;
        }
        return null;
      };
      return {
        authority: {
          schemaVersion: "qdevbot.driver-execution-trust-authority/1",
          policyRevision: "qdevbot.driver-execution-trust/1",
          stationRevisionId,
          manifestSha256: meta.manifestSha256,
          runtimeFingerprintHash: revision.runtimeFingerprintHash,
          qcodesValidatedHash: meta.qcodesValidatedHash,
          stationYamlSha256: revision.stationYamlSha256,
          controlDescriptorSha256: revision.controlDescriptorSha256,
          drivers: revision.driverBindings.map((binding) => {
            const link = linkFor(binding.driverRevisionId);
            return {
              attachmentId: link?.attachmentId ?? `attachment-${binding.driverRevisionId.slice(0, 12)}`,
              reviewId: link?.reviewId ?? `review-${binding.driverRevisionId.slice(0, 12)}`,
              driverRevisionId: binding.driverRevisionId,
              sourceSha256: binding.sourceSha256,
              reviewedDigest: binding.reviewedDigest,
              capabilityRevisionId: binding.capabilityRevisionId,
              driverManifestSha256: fixtureHash(`driver-manifest:${binding.driverRevisionId}`),
              reviewEvidenceSha256: fixtureHash(`review-evidence:${link?.reviewId ?? binding.driverRevisionId}`),
              moduleName: binding.moduleName,
              className: binding.className,
              dependencies: [...binding.dependencies],
            };
          }),
        },
        drivers: revision.driverBindings.map((binding) => ({
          attachmentId: linkFor(binding.driverRevisionId)?.attachmentId ?? `attachment-${binding.driverRevisionId.slice(0, 12)}`,
          driverRevisionId: binding.driverRevisionId,
          sourceSha256: binding.sourceSha256,
          source: this.assistantDrivers.get(binding.driverRevisionId)?.source ?? "",
        })),
      };
    }
    const station = this.stations.find(
      (candidate) => candidate.stationRevisionId === stationRevisionId && candidate.promotion,
    );
    if (!station?.promotion) return null;
    return {
      authority: {
        schemaVersion: "qdevbot.driver-execution-trust-authority/1",
        policyRevision: "qdevbot.driver-execution-trust/1",
        stationRevisionId,
        manifestSha256: station.promotion.manifestSha256,
        runtimeFingerprintHash: station.promotion.runtimeFingerprintHash,
        qcodesValidatedHash: station.promotion.qcodesValidatedHash,
        stationYamlSha256: station.profileHash,
        controlDescriptorSha256: null,
        drivers: (station.drivers ?? []).map((driver) => ({
          attachmentId: `attachment-${driver.moduleName}`,
          reviewId: `review-${driver.moduleName}`,
          driverRevisionId: driver.driverRevisionId,
          sourceSha256: driver.sourceSha256,
          reviewedDigest: fixtureHash(`reviewed-digest:${driver.driverRevisionId}`),
          capabilityRevisionId: driver.capabilityRevisionId,
          driverManifestSha256: fixtureHash(`driver-manifest:${driver.driverRevisionId}`),
          reviewEvidenceSha256: fixtureHash(`review-evidence:${driver.driverRevisionId}`),
          moduleName: driver.moduleName,
          className: driver.className,
          dependencies: [...driver.dependencies],
        })),
      },
      drivers: (station.drivers ?? []).map((driver) => ({
        attachmentId: `attachment-${driver.moduleName}`,
        driverRevisionId: driver.driverRevisionId,
        sourceSha256: driver.sourceSha256,
        source: driver.moduleName === "mock_lockin" ? fixtureDriverSourceLockin() : fixtureDriverSourceDmm(),
      })),
    };
  }

  /**
   * Issue an execution-trust review (station.revision.executionTrust.review):
   * the authority hash chain + full driver sources + a short-lived
   * confirmation token bound to this exact revision.
   */
  private executionTrustReview(
    payload: DesktopRequestPayloads["station.revision.executionTrust.review"],
  ): DesktopStationDriverExecutionTrustReview {
    if (!/^[a-f0-9]{64}$/.test(payload.stationRevisionId ?? "")) {
      throw new MockAssistantError("Station revision ID is invalid.", "INVALID_REVISION");
    }
    const source = this.executionTrustSource(payload.stationRevisionId);
    if (!source) {
      throw new MockAssistantError("Immutable Station revision is unavailable or invalid.", "UNKNOWN_REVISION");
    }
    const authoritySha256 = fixtureHash(`execution-trust-authority:${canonicalJson(source.authority)}`);
    const confirmationToken = `qdxat1_${fixtureHash(`execution-trust-token:${(this.sessionCounter += 1)}`).slice(0, 43)}`;
    const expiresAt = new Date(Date.now() + this.nextExecutionTrustTtlMs).toISOString();
    this.executionTrustChallenges.set(confirmationToken, {
      stationRevisionId: payload.stationRevisionId,
      expiresAt,
      authoritySha256,
    });
    return {
      confirmationToken,
      expiresAt,
      authority: structuredClone(source.authority),
      authoritySha256,
      runtimeFingerprint: this.mockRuntimeFingerprint(),
      drivers: source.drivers,
    };
  }

  /**
   * Confirm an execution-trust authorization (station.revision.executionTrust.confirm).
   * Mirrors the backend: an explicit confirmation is mandatory, the token must
   * exist, match the exact revision, and be unexpired; confirmation is
   * idempotent per revision.
   */
  private executionTrustConfirm(
    payload: DesktopRequestPayloads["station.revision.executionTrust.confirm"],
  ): DesktopStationDriverExecutionAuthorization {
    if (payload.confirmed !== true) {
      throw new MockAssistantError("Explicit execution authorization is required.", "EXECUTION_TRUST_NOT_CONFIRMED");
    }
    const challenge = this.executionTrustChallenges.get(payload.confirmationToken);
    if (
      !challenge ||
      challenge.stationRevisionId !== payload.stationRevisionId ||
      Date.now() >= Date.parse(challenge.expiresAt)
    ) {
      throw new MockAssistantError(
        "Driver execution trust confirmation token is unavailable or invalid.",
        "EXECUTION_TRUST_TOKEN_INVALID",
      );
    }
    const existing = this.executionAuthorizations.get(payload.stationRevisionId);
    if (existing) return structuredClone(existing);
    const source = this.executionTrustSource(payload.stationRevisionId);
    if (!source) {
      throw new MockAssistantError("Immutable Station revision is unavailable or invalid.", "UNKNOWN_REVISION");
    }
    const authorization: DesktopStationDriverExecutionAuthorization = {
      schemaVersion: "qdevbot.driver-execution-authorization/1",
      authorizationId: mockUuid(),
      authority: structuredClone(source.authority),
      authoritySha256: challenge.authoritySha256,
      scope: "exact-station-revision",
      confirmed: true,
      authorizer: "local-user",
      confirmedAt: new Date().toISOString(),
      userDriverCodeExecuted: false,
      trustedImportCompletionClaimed: false,
    };
    this.executionAuthorizations.set(payload.stationRevisionId, authorization);
    return structuredClone(authorization);
  }

  /**
   * Re-promote with a recorded execution authorization. A resolved provider
   * yields promotion v2 evidence but remains driver-unverified until the exact
   * current driver probe succeeds; an unresolved provider remains blocked.
   */
  private upgradePromotedExecutionTrust(
    station: DesktopStationSummary,
    authorization: DesktopStationDriverExecutionAuthorization,
  ): { station: DesktopStationSummary; promotion: DesktopStationPromotionEvidence } {
    const index = this.stations.findIndex((candidate) => candidate.stationId === station.stationId);
    const current = station.promotion!;
    const providerResolved = current.providerResolved;
    const promotion: DesktopStationPromotionEvidence = providerResolved
      ? {
          schemaVersion: "qdevbot.station-promotion/2",
          stationId: station.stationId,
          stationRevisionId: station.stationRevisionId!,
          manifestSha256: current.manifestSha256,
          runtimeFingerprintHash: current.runtimeFingerprintHash,
          qcodesValidatedHash: current.qcodesValidatedHash,
          controlReadiness: "driver-unverified",
          providerResolved: true,
          promotedAt: new Date().toISOString(),
          userDriverCodeExecuted: false,
          executionTrustStatus: "authorized",
          executionAuthorizationId: authorization.authorizationId,
          executionAuthoritySha256: authorization.authoritySha256,
        }
      : current;
    const priorProbeBecameStale = providerResolved && station.driverProbe?.status === "observed";
    const driverProbe: DesktopStationDriverProbeEvidence | undefined = priorProbeBecameStale
      ? {
          ...station.driverProbe!,
          status: "failed",
          failureCode: "revision-mismatch",
          drivers: station.driverProbe!.drivers.map((driver) => ({
            ...driver,
            status: "failed" as const,
            failureCode: "driver-integrity-failed" as const,
          })),
        }
      : station.driverProbe;
    const updated: DesktopStationSummary = {
      ...station,
      controlReadiness: providerResolved ? "driver-unverified" : station.controlReadiness,
      promotion,
      drivers: priorProbeBecameStale
        ? station.drivers?.map((driver) => ({ ...driver, probeStatus: "stale" as const }))
        : station.drivers,
      driverProbe,
      executionTrustStatus: "authorized",
      driverExecutionAuthorization: structuredClone(authorization),
    };
    this.stations[index] = updated;
    return { station: structuredClone(updated), promotion: structuredClone(promotion) };
  }

  /**
   * Sandboxed capability observation (station.assistant.driver.capability.inspect).
   * Mirrors the backend: CAS-checked draft, the instrument's driver must be a
   * reviewed attachment, and the inventory is an UNTRUSTED observation —
   * literal runtimeVerified/complete/trustedInventoryCompletion false and an
   * always-empty allowedParameterPaths. The test hook stages a failed
   * observation and an IO-attempt-contaminated one.
   */
  private capabilityInspect(
    payload: DesktopRequestPayloads["station.assistant.driver.capability.inspect"],
  ): CapabilityInventory {
    const draft = this.assistantDrafts.get(payload.draftId);
    if (!draft || draft.revision !== payload.expectedRevision) {
      throw new MockAssistantError("Station draft changed; reload it before inspecting.", "DRAFT_CONFLICT");
    }
    const instrument = payload.model.instruments.find((candidate) => candidate.name === payload.instrumentName);
    if (!instrument) {
      throw new MockAssistantError("Station capability instrument selection is invalid.", "INVALID_MODEL");
    }
    const attachment = draft.attachments.find((candidate) => candidate.driverRevisionId === instrument.driverRevisionId);
    const review = attachment?.reviewId ? this.assistantReviews.get(attachment.reviewId) : undefined;
    if (!attachment || !review) {
      throw new MockAssistantError(
        "Station capability instrument does not use a reviewed attached driver.",
        "REVIEW_REQUIRED",
      );
    }
    const driver = this.assistantDrivers.get(instrument.driverRevisionId)!;
    const structuredModelSha256 = sha256HexUtf8(canonicalJson(payload.model));
    const hints = [...driver.staticScan.parameterHints].sort();
    const outcome = this.nextCapabilityOutcome;
    const failed = outcome === "failed";
    const contaminated = outcome === "attempts";
    const parameters: CapabilityInventory["parameters"] = failed
      ? []
      : hints.map((hint) => ({
          path: hint,
          name: hint,
          kind: "parameter" as const,
          label: hint.replace(/_/g, " "),
          gettable: !this.nextCapabilitySetOnlyPaths.includes(hint),
          settable: true,
          snapshotGet: true,
          snapshotValue: true,
          snapshotExclude: false,
          ...(hint === "voltage" ? { validator: { kind: "Numbers", min: -10, max: 10 } } : {}),
        }));
    const suggestedParameterPaths = failed ? [] : hints;
    const inventory: CapabilityInventory = {
      schemaVersion: "qdevbot.station-driver-capability/1",
      inventoryId: fixtureHash(`inventory:${driver.driverRevisionId}:${payload.instrumentName}:${structuredModelSha256}`),
      driverRevisionId: driver.driverRevisionId,
      sourceSha256: driver.sourceSha256,
      reviewId: review.reviewId,
      runtimeFingerprintHash: fixtureHash("mock-runtime-fingerprint"),
      qcodesVersion: "0.56.0",
      structuredModelSha256,
      structuredInstrumentSha256: fixtureHash(`instrument:${payload.instrumentName}:${structuredModelSha256}`),
      instrumentName: payload.instrumentName,
      sandbox: {
        providerId: "qdevbot.macos-seatbelt",
        sandboxExecutablePath: "/usr/bin/sandbox-exec",
        sandboxExecutableSha256: fixtureHash("sandbox-exec"),
        policySha256: fixtureHash("capability-sandbox-policy"),
        workerSha256: fixtureHash("capability-worker"),
        attested: true,
      },
      policySha256: fixtureHash("capability-sandbox-policy"),
      workerSha256: fixtureHash("capability-worker"),
      observedAt: new Date().toISOString(),
      observationStatus: failed ? "failed" : "observed",
      trustedInventoryCompletion: false,
      complete: false,
      runtimeVerified: false,
      instrumentInstantiated: !failed,
      snapshotUpdateFalse: true,
      externalIoAllowed: false,
      parameters,
      submodules: [],
      attempts: contaminated ? [{ kind: "network" as const, operation: "socket.connect 192.0.2.10:5025" }] : [],
      attemptsTruncated: false,
      issues: failed
        ? ["driver source import failed inside the sandbox"]
        : contaminated
          ? ["External IO attempt observed during capability inspection."]
          : [],
      truncation: null,
      ...(failed ? { failureCode: "source-import-failed" as const } : {}),
      suggestedParameterPaths,
      allowedParameterPaths: [],
    };
    this.capabilityInventories.set(inventory.inventoryId, structuredClone(inventory));
    return structuredClone(inventory);
  }

  /**
   * Explicit parameter capability review (station.assistant.driver.capability.review.confirm).
   * Fail-closed exactly like the backend: explicit confirmation, a current
   * host-owned clean inventory, and the exact suggested-list hash.
   */
  private capabilityReviewConfirm(
    payload: DesktopRequestPayloads["station.assistant.driver.capability.review.confirm"],
  ): CapabilityReview {
    if (payload.confirmed !== true) {
      throw new MockAssistantError(
        "Explicit parameter capability review confirmation is required.",
        "CAPABILITY_REVIEW_NOT_CONFIRMED",
      );
    }
    if (this.nextCapabilityConfirmFailure) {
      throw new MockAssistantError(this.nextCapabilityConfirmFailure, "CAPABILITY_REVIEW_REFUSED");
    }
    const inventory = this.capabilityInventories.get(payload.expectedInventoryId);
    if (!inventory) {
      throw new MockAssistantError(
        "Observed parameter inventory is not a current host-owned observation.",
        "CAPABILITY_INVENTORY_UNKNOWN",
      );
    }
    if (
      inventory.observationStatus !== "observed" ||
      inventory.truncation !== null ||
      inventory.attempts.length > 0 ||
      inventory.attemptsTruncated ||
      inventory.failureCode !== undefined ||
      inventory.allowedParameterPaths.length !== 0
    ) {
      throw new MockAssistantError(
        "Only a clean but explicitly untrusted observation can be reviewed.",
        "CAPABILITY_OBSERVATION_UNCLEAN",
      );
    }
    const reviewedParameterPathsSha256 = sha256HexUtf8(JSON.stringify([...inventory.suggestedParameterPaths].sort()));
    if (payload.expectedSuggestedParameterPathsSha256 !== reviewedParameterPathsSha256) {
      throw new MockAssistantError("Observed parameter list changed before review.", "CAPABILITY_REVIEW_REFUSED");
    }
    const existing = this.capabilityReviews.get(inventory.inventoryId);
    if (existing) return structuredClone(existing);
    const review: CapabilityReview = {
      schemaVersion: "qdevbot.station-driver-capability-review/1",
      reviewId: mockUuid(),
      inventoryId: inventory.inventoryId,
      driverRevisionId: inventory.driverRevisionId,
      sourceSha256: inventory.sourceSha256,
      runtimeFingerprintHash: inventory.runtimeFingerprintHash,
      structuredModelSha256: inventory.structuredModelSha256,
      reviewedParameterPathsSha256,
      reviewer: "local-user",
      confirmed: true,
      confirmedAt: new Date().toISOString(),
      allowedParameterPaths: [...inventory.suggestedParameterPaths],
    };
    this.capabilityReviews.set(inventory.inventoryId, review);
    this.capabilityReviewByQuery.set(
      `${inventory.driverRevisionId}:${inventory.instrumentName}:${inventory.structuredModelSha256}`,
      { inventory: structuredClone(inventory), review: structuredClone(review) },
    );
    return structuredClone(review);
  }

  /** Exact durable capability index for the current draft/model/runtime. */
  private capabilityList(
    payload: DesktopRequestPayloads["station.assistant.driver.capability.list"],
  ): CapabilityReviewSummary[] {
    if (Object.keys(payload as Record<string, unknown>).some((key) => !["draftId", "expectedRevision", "model"].includes(key))) {
      throw new MockAssistantError("Station driver capability list request contains unknown fields.", "INVALID_CAPABILITY_QUERY");
    }
    if (this.nextCapabilityRecoveryFailure) {
      const message = this.nextCapabilityRecoveryFailure;
      this.nextCapabilityRecoveryFailure = null;
      throw new MockAssistantError(message, "CAPABILITY_RECOVERY_UNAVAILABLE");
    }
    const draft = this.assistantDrafts.get(payload.draftId);
    if (!draft || draft.revision !== payload.expectedRevision) {
      throw new MockAssistantError("Station draft changed; reload it before recovering capabilities.", "DRAFT_CONFLICT");
    }
    if (
      !payload.model ||
      payload.model.schemaVersion !== "qdevbot.station-yaml-builder/1" ||
      !Array.isArray(payload.model.instruments) ||
      payload.model.instruments.length === 0
    ) throw new MockAssistantError("Station driver capability recovery model is invalid.", "INVALID_MODEL");
    if (this.capabilityRecoveryRuntimeDrifted) return [];
    const structuredModelSha256 = sha256HexUtf8(canonicalJson(payload.model));
    const runtimeFingerprintHash = fixtureHash("mock-runtime-fingerprint");
    const summaries: CapabilityReviewSummary[] = [];
    const seen = new Set<string>();
    for (const instrument of payload.model.instruments) {
      if (seen.has(instrument.name)) throw new MockAssistantError("Station capability model has duplicate instruments.", "INVALID_MODEL");
      seen.add(instrument.name);
      const attachment = draft.attachments.find((candidate) => candidate.driverRevisionId === instrument.driverRevisionId);
      const sourceReview = attachment?.reviewId ? this.assistantReviews.get(attachment.reviewId) : undefined;
      const driver = attachment ? this.assistantDrivers.get(attachment.driverRevisionId) : undefined;
      if (!attachment || !sourceReview || !driver) {
        throw new MockAssistantError("Station capability instrument does not use a reviewed attached driver.", "REVIEW_REQUIRED");
      }
      const exact = this.capabilityReviewByQuery.get(
        `${instrument.driverRevisionId}:${instrument.name}:${structuredModelSha256}`,
      );
      if (!exact) continue;
      const { inventory, review } = exact;
      if (
        inventory.driverRevisionId !== driver.driverRevisionId ||
        inventory.sourceSha256 !== driver.sourceSha256 ||
        inventory.reviewId !== sourceReview.reviewId ||
        inventory.runtimeFingerprintHash !== runtimeFingerprintHash ||
        inventory.structuredModelSha256 !== structuredModelSha256 ||
        inventory.observationStatus !== "observed" ||
        inventory.trustedInventoryCompletion !== false ||
        inventory.complete !== false ||
        inventory.runtimeVerified !== false ||
        review.inventoryId !== inventory.inventoryId
      ) continue;
      summaries.push({
        inventoryId: inventory.inventoryId,
        capabilityReviewId: review.reviewId,
        sourceReviewId: inventory.reviewId,
        driverRevisionId: inventory.driverRevisionId,
        sourceSha256: inventory.sourceSha256,
        runtimeFingerprintHash: inventory.runtimeFingerprintHash,
        structuredModelSha256: inventory.structuredModelSha256,
        instrumentName: inventory.instrumentName,
        reviewedParameterPathsSha256: review.reviewedParameterPathsSha256,
        parameterCount: review.allowedParameterPaths.length,
        confirmedAt: review.confirmedAt,
        observationStatus: "observed",
        trustedInventoryCompletion: false,
        complete: false,
        runtimeVerified: false,
      });
    }
    return summaries.sort((left, right) => left.instrumentName.localeCompare(right.instrumentName));
  }

  /** Fetch the exact reviewed inventory behind one index entry. */
  private capabilityGet(
    payload: DesktopRequestPayloads["station.assistant.driver.capability.get"],
  ): ReviewedCapability {
    if (
      Object.keys(payload as Record<string, unknown>).some(
        (key) => !["draftId", "expectedRevision", "model", "inventoryId"].includes(key),
      ) ||
      typeof payload.inventoryId !== "string" ||
      !/^[a-f0-9]{64}$/.test(payload.inventoryId)
    ) throw new MockAssistantError("Station driver capability get request is invalid or contains unknown fields.", "INVALID_CAPABILITY_QUERY");
    const summaries = this.capabilityList({
      draftId: payload.draftId,
      expectedRevision: payload.expectedRevision,
      model: payload.model,
    });
    if (!summaries.some((summary) => summary.inventoryId === payload.inventoryId)) {
      throw new MockAssistantError(
        "Reviewed Station capability is unavailable or stale for the current draft, model, and runtime.",
        "STALE_CAPABILITY",
      );
    }
    const inventory = this.capabilityInventories.get(payload.inventoryId);
    const review = this.capabilityReviews.get(payload.inventoryId);
    if (!inventory || !review) {
      throw new MockAssistantError("Reviewed Station capability is unavailable or stale.", "STALE_CAPABILITY");
    }
    return { inventory: structuredClone(inventory), review: structuredClone(review) };
  }

  /** Latest simulated instrument readings; values drift per tick. */
  private nextReadings(): DesktopEventPayloads["instrument.readings"] {
    this.readingsTick += 1;
    const t = this.readingsTick;
    return {
      checkedAt: new Date().toISOString(),
      readings: [
        { instrumentId: "vi-mapper", values: { field_T: +(Math.sin(t / 3) * 0.001).toFixed(4), vti_K: +(4.21 + Math.sin(t / 5) * 0.02).toFixed(2) } },
        { instrumentId: "lockin", values: { x_uV: +(1.26 + Math.sin(t / 2) * 0.07).toFixed(2) } },
      ],
    };
  }

  /** Consent → live measurement stream, mirroring the real event families. */
  private startMeasurementScript(): void {
    this.schedule("approval.pending", {
      approvalId: "approval-1",
      summary: "Run a 201-point V-I sweep on the simulated Station (InstrMCP consent in JupyterLab).",
      sessionScopedAlwaysAllow: false,
    });
    this.schedule("approval.resolved", { approvalId: "approval-1", decision: "allowed" });
    const total = 201;
    for (const completed of [0, 50, 125, 201]) {
      this.schedule("measurement.progress", {
        measurementId: "vi-sweep",
        completed,
        total,
        unit: "points",
        status: completed >= total ? "completed" : "running",
      });
    }
    const makePoints = (from: number, count: number) =>
      Array.from({ length: count }, (_, i) => {
        const x = from + i;
        return { x, y: +(1.26 * Math.sin(x / 20) + 0.05 * Math.sin(x / 3)).toFixed(4) };
      });
    this.schedule("measurement.series", { measurementId: "vi-sweep", channel: "lockin_x", points: makePoints(0, 50), append: false });
    this.schedule("measurement.series", { measurementId: "vi-sweep", channel: "lockin_x", points: makePoints(50, 75), append: true });
    this.schedule("measurement.series", { measurementId: "vi-sweep", channel: "lockin_x", points: makePoints(125, 76), append: true });
    this.schedule("instrument.readings", this.nextReadings());
    this.schedule("measurement.map", {
      measurementId: "vi-sweep",
      xChannel: "bias_mV",
      yChannel: "field_mT",
      valueChannel: "lockin_x_uV",
      width: 8,
      height: 8,
      values: Array.from({ length: 64 }, (_, i) => +(Math.sin(i / 8) * Math.cos(i % 8) * 1.4).toFixed(3)),
    });
    this.schedule("notification", {
      severity: "success",
      title: "Measurement completed",
      body: "vi-sweep finished 201/201 points on the simulated Station.",
    });
  }

  /** Scripted agent turn: thinking → message → tool → message → done. */
  private startPromptScript(text: string): void {
    if (this.streaming) this.cancelTimers();
    this.streaming = true;
    if (/^\s*\/exit\s*$/.test(text)) {
      this.schedule("agent.turn.started", {});
      this.schedule("agent.message.delta", { text: "No critical work remains. **YES EXIT**" });
      this.schedule("experiment.exit.requested", { source: "slash-command" });
      this.schedule("agent.turn.completed", {});
      this.schedule("agent.view.clear", {});
      return;
    }
    if (/trigger-error/.test(text)) {
      this.schedule("agent.turn.started", {});
      this.schedule("agent.error", { message: "Simulated agent failure for UI testing.", recoverable: true });
      this.schedule("agent.turn.completed", {});
      return;
    }
    if (/fail-runtime/.test(text)) {
      this.schedule("agent.turn.started", {});
      this.schedule("runtime.failed", {
        component: "instrMCP",
        summary: "connection to the InstrMCP endpoint was lost",
        recoverable: true,
        affectedSessionId: this.runtime.controlSessionId,
      }, undefined, {
        experimentId: this.runtime.controlExperimentId ?? null,
        sessionId: this.runtime.controlSessionId ?? null,
      });
      this.schedule("agent.turn.completed", {});
      return;
    }
    const reply = `Understood. I will work on: "${text}". Station state is healthy, so I am checking the current configuration before touching hardware.`;
    const chunks = reply.match(/.{1,24}/gs) ?? [reply];
    this.schedule("agent.turn.started", {});
    this.schedule("agent.thinking.delta", { text: "The user wants a measurement step. " });
    this.schedule("agent.thinking.delta", { text: "Check station health first, then confirm consent." });
    for (const chunk of chunks) {
      this.schedule("agent.message.delta", { text: chunk });
    }
    this.schedule("agent.tool.started", {
      toolCallId: "tool-1",
      name: "read_station",
      input: { parameters: ["field", "vti", "probe_T"] },
    });
    this.schedule("agent.tool.completed", {
      toolCallId: "tool-1",
      name: "read_station",
      output: { field_T: 0, vti_K: 4.21, probe_K: 4.18 },
      isError: false,
    });
    this.schedule("agent.message.delta", { text: "\nStation readback: field 0.000 T, VTI 4.21 K. Ready for the next step." });
    this.schedule("agent.turn.completed", { usage: { input: 1024, output: 256, totalTokens: 1280 } });
    this.schedule("harness.state", fixtureHarnessState(), () => {
      this.streaming = false;
    });
    if (/sweep|scan|measure/i.test(text)) {
      this.startMeasurementScript();
    }
  }

  private schedule<E extends DesktopEventType>(
    eventType: E,
    payload: DesktopEventPayloads[E],
    after?: () => void,
    explicitContext?: { sessionId: string | null; experimentId: string | null },
  ): void {
    const sessionId = explicitContext?.sessionId ?? this.activeSessionId;
    const experimentId = explicitContext
      ? explicitContext.experimentId
      : sessionId
        ? this.project.experiments.find((experiment) =>
            experiment.sessions.some((session) => session.sessionId === sessionId),
          )?.experimentId ?? null
        : null;
    const timer = setTimeout(() => {
      this.timers = this.timers.filter((candidate) => candidate !== timer);
      this.emit(eventType, payload, { sessionId, experimentId });
      after?.();
    }, this.latency * (this.timers.length + 1));
    this.timers.push(timer);
  }

  private scheduleControlAttestation(experimentId: string, sessionId: string, controlKernelId: string): void {
    if (this.scheduledControlAttestations.has(sessionId)) return;
    this.scheduledControlAttestations.add(sessionId);
    this.schedule("experiment.control.frontend.attested", {
      experimentId,
      sessionId,
      controlKernelId,
    }, () => {
      if (this.runtime.controlFrontend?.sessionId === sessionId) {
        this.runtime = {
          ...this.runtime,
          controlFrontend: { ...this.runtime.controlFrontend, phase: "attested" },
        };
        this.authoritative = { ...this.authoritative, runtime: this.runtime };
      }
    });
    this.schedule("experiment.control.ready", {
      experimentId,
      sessionId,
      controlKernelId,
      instrMcpEndpoint: { url: "http://127.0.0.1:3000", transport: "http" as const, local: true },
      stationSnapshotId: "snap-station-01",
    }, () => {
      this.runtime = {
        ...this.runtime,
        instrMcp: "connected",
        kernel: "ready",
        agent: "ready",
        controlExperimentId: experimentId,
        controlSessionId: sessionId,
        controlFrontend: this.runtime.controlFrontend
          ? { ...this.runtime.controlFrontend, phase: "attested" }
          : undefined,
      };
      this.authoritative = { ...this.authoritative, runtime: this.runtime };
      // The backend observes control readiness itself — the Tutorial journey
      // advances only from that authority observation.
      if (
        this.tutorialJourney &&
        this.tutorialJourney.experimentId === experimentId &&
        this.tutorialJourney.phase === "created"
      ) {
        this.advanceTutorial((next) => {
          next.phase = "control-ready";
          next.sessionId = sessionId;
          next.sessionLineage = [sessionId];
        });
      }
    });
    this.schedule("station.health", fixtureStationHealth());
  }

  /**
   * Advance the mock Tutorial journey by an authority observation and emit
   * tutorial.updated. The UI never advances the journey; every transition
   * here mirrors the backend phase machine.
   */
  private advanceTutorial(mutator: (journey: DesktopTutorialJourneyState) => void): void {
    if (!this.tutorialJourney) return;
    const next = structuredClone(this.tutorialJourney);
    mutator(next);
    next.updatedAt = new Date().toISOString();
    this.tutorialJourney = next;
    this.authoritative = { ...this.authoritative, tutorial: structuredClone(next) };
    this.schedule("tutorial.updated", { journey: structuredClone(next) });
  }

  private emit<E extends DesktopEventType>(    eventType: E,
    payload: DesktopEventPayloads[E],
    context: { sessionId: string | null; experimentId: string | null } = {
      sessionId: this.activeSessionId,
      experimentId: null,
    },
  ): void {
    eventSeq += 1;
    const event: DesktopEvent<E> = {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      eventId: `mock-event-${eventSeq}`,
      requestId: null,
      sessionId: context.sessionId,
      projectId: this.project.projectId,
      experimentId: context.experimentId,
      eventType,
      occurredAt: new Date().toISOString(),
      payload,
    };
    for (const listener of this.listeners) listener(event);
  }

  private cancelTimers(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  private success(request: DesktopRequest, payload: unknown): DesktopResponse {
    return {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: request.requestId,
      sessionId: this.activeSessionId,
      ok: true,
      payload: payload as DesktopResponse["payload"],
    };
  }

  private failure(request: DesktopRequest, code: string, message: string, recoverable: boolean): DesktopResponse {
    return {
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: request.requestId,
      sessionId: this.activeSessionId,
      ok: false,
      error: { code, message, recoverable },
    };
  }
}
