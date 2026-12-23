/**
 * Webview state store. Wires DesktopClient events into immutable state and
 * exposes actions that call contract methods. Components read state through
 * hooks and invoke actions — they never see envelopes, transports, or mocks.
 */

import { createContext, useContext, useSyncExternalStore } from "react";
import {
  createPrefsStore,
  sanitizeLayoutPrefs,
  type PrefsStore,
} from "./persistence";
import type {
  DesktopExperimentSummary,
  DesktopHarnessState,
  DesktopLibraryAction,
  DesktopMcpEndpoint,
  DesktopObservabilitySnapshot,
  DesktopProjectSummary,
  DesktopRawLogSource,
  DesktopResponsePayloads,
  DesktopRetiredControlExperiment,
  DesktopRuntimeStatus,
  DesktopSafetyState,
  DesktopSessionSummary,
  DesktopStationAssistantAuditEntry,
  DesktopStationAssistantDraft,
  DesktopStationAssistantProfileCandidate,
  DesktopStationControlDescriptorV1,
  DesktopStationDetail,
  DesktopStationDriverAttachment,
  DesktopStationDriverEvidence,
  DesktopStationDriverRevisionWithSource,
  DesktopStationDriverSourceOrigin,
  DesktopStationHealth,
  DesktopStationProfilePreview,
  DesktopStationPromotionEvidence,
  DesktopStationRevision,
  DesktopStationSummary,
  DesktopTutorialJourneyState,
} from "../../../../src/desktop/contract";
import type { DesktopStructuredStationV1 } from "../../../../src/desktop/station-yaml-builder-service";
import { DesktopClient, DesktopRequestError } from "../transport/client";
import { sha256HexUtf8 } from "./sha256";

export const LIVE_MEASUREMENT_LIMIT = 256;
const LIVE_SERIES_CHANNEL_LIMIT = 512;
const LIVE_SERIES_POINT_LIMIT = 10_000;

/** S12: why an Experiment retired by a corrected-Station recovery offers no control start or control resume. */
export const RETIRED_CONTROL_REASON =
  "This Experiment's safety lock was resolved with a corrected Station, so it no longer controls instruments. Start a new Experiment with the corrected Station; its history, Notebook, data, and analysis stay available.";

/** The persisted corrected-Station recovery outcome of an Experiment, if any. */
export function controlRetirement(
  safety: DesktopSafetyState | null,
  experimentId: string | null | undefined,
): DesktopRetiredControlExperiment | null {
  if (!experimentId) return null;
  return safety?.retiredControlExperiments?.find((entry) => entry.experimentId === experimentId) ?? null;
}

/** S12: shown when the corrected Station of a recovery is no longer usable for a new Experiment. */
export const CORRECTED_STATION_UNAVAILABLE_REASON =
  "The corrected Station chosen in the safety recovery is no longer available in the Station Library (removed, deleted, or archived). Restore it in the Station Library to continue with it, or create a new Experiment and choose a Station yourself.";

/** The corrected recovery Station if it is still in the Station Library and usable for a new Experiment. */
export function availableCorrectedStation(
  stations: DesktopStationSummary[],
  stationId: string | null | undefined,
): DesktopStationSummary | null {
  const station = stationId ? stations.find((candidate) => candidate.stationId === stationId) : undefined;
  return station && !station.archivedAt && !station.deletedAt ? station : null;
}

/** Safety events carry no retirement list; keep the last authoritative one. */
function retainedControlRetirements(
  safety: DesktopSafetyState | null,
): Pick<DesktopSafetyState, "retiredControlExperiments"> {
  return safety?.retiredControlExperiments?.length
    ? { retiredControlExperiments: safety.retiredControlExperiments }
    : {};
}

export type Screen = "welcome" | "settings" | "workspace";
export type WelcomeSection = "open" | "new" | "tutorial" | "stations" | null;
export type DeepLinkTarget = {
  projectId?: string | null;
  experimentId?: string | null;
  sessionId?: string | null;
  safeState?: "invalid-link";
};
export type StreamItem =
  | { kind: "user"; id: number; sourceId?: string; text: string }
  | { kind: "assistant"; id: number; sourceId?: string; text: string }
  | { kind: "thinking"; id: number; sourceId?: string; text: string }
  | { kind: "status"; id: number; sourceId?: string; text: string }
  | {
      kind: "tool";
      id: number;
      sourceId?: string;
      toolCallId: string;
      name: string;
      input: unknown;
      partialResult?: unknown;
      output?: unknown;
      isError?: boolean;
      status: "running" | "done";
    };

export interface SessionViewState {
  stream: StreamItem[];
  turnActive: boolean;
  harness: DesktopHarnessState | null;
  agentError: string | null;
  agentUnavailable: boolean;
  approval: DesktopHarnessState["approval"];
  approvalFromEvent: boolean;
  /** Monotonic local mutation counter used to preserve live events during hydration. */
  generation: number;
  /** Generation of the most recent explicit /clear, if any. */
  clearedGeneration: number;
  hydrated: boolean;
  hydrating: boolean;
  hydrateError: string | null;
}

export interface Toast {
  id: number;
  severity: "info" | "success" | "warning" | "error";
  title: string;
  body: string;
}

export type DesktopThinkingLevel = DesktopResponsePayloads["config.get"]["thinkingLevel"];

export interface SettingsState {
  loading: boolean;
  saving: boolean;
  error: string | null;
  providers: Array<{ provider: string; baseUrl?: string; hasCredential: boolean }>;
  defaultModel?: string;
  thinkingLevel: DesktopThinkingLevel;
  environment?: DesktopResponsePayloads["config.get"]["environment"];
  models: DesktopResponsePayloads["model.list"]["models"];
  modelFilter?: string;
}

export interface SafetyProviderPackagesState {
  loading: boolean;
  reviewing: boolean;
  installing: boolean;
  error: string | null;
  packages: DesktopResponsePayloads["station.safetyProvider.package.list"]["packages"];
  review: DesktopResponsePayloads["station.safetyProvider.package.review"]["review"] | null;
}

export type RecentProject = DesktopResponsePayloads["project.recent.list"]["projects"][number];

// ---------- observability (instruments + measurements) ----------

export interface InstrumentReadingState {
  /** Last instrument.readings event timestamp. */
  checkedAt: string | null;
  /** Latest values per instrument, merged with station.health metadata. */
  byId: Record<
    string,
    {
      name?: string;
      health?: "healthy" | "degraded" | "failed" | "unknown";
      values: Record<string, string | number | boolean | null>;
      limits?: Record<string, string | number | boolean | null>;
      driver?: { type: string; version?: string; revision?: string };
      logs?: Array<{ occurredAt: string; level: "info" | "warning" | "error"; message: string }>;
      error?: string;
    }
  >;
}

function classifyLiveInstrumentReading(
  instrument: InstrumentReadingState["byId"][string],
  values: Record<string, string | number | boolean | null>,
): InstrumentReadingState["byId"][string] {
  for (const [parameter, value] of Object.entries(values)) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const min = instrument.limits?.[`${parameter}.min`] ?? instrument.limits?.[`${parameter}_min`];
    const max = instrument.limits?.[`${parameter}.max`] ?? instrument.limits?.[`${parameter}_max`];
    if (typeof min === "number" && value < min || typeof max === "number" && value > max) {
      const range = `${typeof min === "number" ? min : "−∞"}…${typeof max === "number" ? max : "+∞"}`;
      return {
        ...instrument,
        health: "degraded",
        error: `Live value outside declared bounds: ${parameter}=${value} (expected ${range}).`,
      };
    }
  }
  if (instrument.error?.startsWith("Live value outside declared bounds:")) {
    const { error: _discarded, ...restored } = instrument;
    return { ...restored, health: "healthy" };
  }
  return instrument;
}

export interface MeasurementState {
  [measurementId: string]: {
    progress?: {
      completed: number;
      total: number;
      unit?: string;
      status: "queued" | "running" | "completed" | "failed" | "aborted";
      updatedAt: string;
    };
    series: Record<string, Array<{ x: number; y: number }>>;
    /** Channels for which only the latest retained points are available. */
    truncatedSeries?: string[];
    /** True when older channel identities were evicted by the backend retention window. */
    seriesRetentionTruncated?: boolean;
    map?: {
      xChannel: string;
      yChannel: string;
      valueChannel: string;
      width: number;
      height: number;
      values: number[];
    };
  };
}

function retainLiveMeasurement(
  bucket: MeasurementState,
  measurementId: string,
  measurement: MeasurementState[string],
): { measurements: MeasurementState; measurementsTruncated: boolean } {
  const measurements = { ...bucket, [measurementId]: measurement };
  if (bucket[measurementId] !== undefined || Object.keys(measurements).length <= LIVE_MEASUREMENT_LIMIT) {
    return { measurements, measurementsTruncated: false };
  }
  const oldestMeasurementId = Object.keys(measurements)[0];
  if (oldestMeasurementId) delete measurements[oldestMeasurementId];
  return { measurements, measurementsTruncated: true };
}

// ---------- floating windows ----------

export type FloatingWindowId = "instrument" | "dashboard";

export interface FloatingWindowState {
  open: boolean;
  minimized: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

// ---------- dashboard layout ----------

export type DashboardCard = DesktopResponsePayloads["dashboard.layout.get"]["layout"] extends infer L
  ? L extends { cards: Array<infer C> }
    ? C
    : never
  : never;

export interface DashboardState {
  experimentId: string | null;
  name: string;
  cards: DashboardCard[];
  templateName?: string;
  updatedAt: string | null;
  dirty: boolean;
  loading: boolean;
  saving: boolean;
}

// ---------- station assistant ----------

export type StationCatalog = DesktopResponsePayloads["station.assistant.catalog"]["catalog"];
export type StationDraftValidation = DesktopResponsePayloads["station.draft.validate"]["validation"];
export type StationImportMigration = DesktopResponsePayloads["station.assistant.import.migration.get"]["migration"];

export type StationAssistantWizardStep = "draft" | "drivers" | "model" | "capability" | "preview" | "done";

export interface StationAssistantWizardAttachment {
  attachment: DesktopStationDriverAttachment;
  driver: DesktopStationDriverRevisionWithSource;
}

export type StationCapabilityInventory =
  DesktopResponsePayloads["station.assistant.driver.capability.inspect"]["inventory"];
export type StationCapabilityReview =
  DesktopResponsePayloads["station.assistant.driver.capability.review.confirm"]["review"];
export type StationReviewedCapability =
  DesktopResponsePayloads["station.assistant.driver.capability.get"]["capability"];
export type StationCapabilityReviewSummary =
  DesktopResponsePayloads["station.assistant.driver.capability.list"]["capabilities"][number];
export type StationInstalledPackageDriverReview =
  DesktopResponsePayloads["station.assistant.driver.package.review"]["review"];
export type StationInstalledPackageCapabilityInventory =
  DesktopResponsePayloads["station.assistant.driver.package.capability.inspect"]["inventory"];
export type StationInstalledPackageCapabilityReview =
  DesktopResponsePayloads["station.assistant.driver.package.capability.review.confirm"]["review"];

/** Per-instrument capability inspect/review state. Cleared on any draft or
 * model change — the backend would reject stale hashes anyway, so the UI
 * fails closed locally and requires a fresh inspection. */
export interface StationCapabilityState {
  inventory: StationCapabilityInventory | null;
  review: StationCapabilityReview | null;
  inspecting: boolean;
  confirming: boolean;
  error: string | null;
}

export interface StationInstalledPackageCapabilityState {
  inventory: StationInstalledPackageCapabilityInventory | null;
  review: StationInstalledPackageCapabilityReview | null;
  inspecting: boolean;
  confirming: boolean;
  error: string | null;
}

type ReviewedInstalledPackageCapability =
  DesktopResponsePayloads["station.assistant.import.migration.get"]["reviewedPackageCapabilities"][number];

function restoredInstalledPackageCapabilities(
  capabilities: ReviewedInstalledPackageCapability[],
): Record<string, StationInstalledPackageCapabilityState> {
  return Object.fromEntries(capabilities.map(({ inventory, review }) => [
    inventory.instrumentName,
    { inventory, review, inspecting: false, confirming: false, error: null },
  ]));
}

export interface StationAssistantWizardState {
  step: StationAssistantWizardStep;
  draft: DesktopStationAssistantDraft | null;
  /** Persisted resumable draft (prefs); survives wizardReset. */
  lastDraftId: string | null;
  /** Adapter-authoritative durable drafts. prefs lastDraftId is only a fallback hint. */
  drafts: DesktopStationAssistantDraft[];
  draftsLoading: boolean;
  draftsError: string | null;
  loading: boolean;
  saving: boolean;
  mutating: boolean;
  attachments: StationAssistantWizardAttachment[];
  model: DesktopStructuredStationV1;
  /** True only when model came from the current adapter-owned candidate. */
  modelCandidateRestored: boolean;
  profileCandidate: DesktopStationAssistantProfileCandidate | null;
  /** Backend-rederived projection for an imported Library Station. */
  importMigration: StationImportMigration | null;
  importMigrationLoading: boolean;
  importMigrationApplying: boolean;
  /** One exact, short-lived no-import package review at a time. */
  installedPackageReview: {
    importedDriverType: string;
    review: StationInstalledPackageDriverReview;
  } | null;
  installedPackageReviewingType: string | null;
  installedPackageAttaching: boolean;
  installedPackageError: string | null;
  /** Package-mode capability observations happen before import migration can be applied. */
  installedPackageCapabilities: Record<string, StationInstalledPackageCapabilityState>;
  candidateStale: boolean;
  candidateSaving: boolean;
  /** Capability inspect/review state per model instrument name. */
  capabilities: Record<string, StationCapabilityState>;
  /** Exact durable-review recovery for the current draft revision + structured model + runtime. */
  capabilityRecovery: {
    loading: boolean;
    attempted: boolean;
    recovered: number;
    error: string | null;
  };
  preview: DesktopStationProfilePreview | null;
  /** UI-owned candidate persisted across wizard step/screen navigation; backend preview remains authoritative. */
  controlDescriptorDraft: string;
  previewLoading: boolean;
  committing: boolean;
  revision: DesktopStationRevision | null;
  audit: DesktopStationAssistantAuditEntry[];
  /** Committed immutable revisions, adapter-scoped (station.revision.list). */
  revisions: DesktopStationRevision[];
  revisionsLoading: boolean;
  promoting: boolean;
  /** Result of station.revision.promote for the committed revision. */
  promotion: { station: DesktopStationSummary; evidence: DesktopStationPromotionEvidence } | null;
  error: string | null;
}

export interface StationAssistantWizardStageInput {
  target?: { kind: "add" } | { kind: "replace"; attachmentId: string; expectedDriverRevisionId: string };
  sourceOrigin: DesktopStationDriverSourceOrigin;
  sourceFileName: string;
  source: string;
  moduleName: string;
  className: string;
  dependencies: string[];
  evidence: DesktopStationDriverEvidence;
}

export function emptyStationAssistantWizard(lastDraftId: string | null = null): StationAssistantWizardState {
  return {
    step: "draft",
    draft: null,
    lastDraftId,
    drafts: [],
    draftsLoading: false,
    draftsError: null,
    loading: false,
    saving: false,
    mutating: false,
    attachments: [],
    model: { schemaVersion: "qdevbot.station-yaml-builder/1", instruments: [] },
    modelCandidateRestored: false,
    profileCandidate: null,
    importMigration: null,
    importMigrationLoading: false,
    importMigrationApplying: false,
    installedPackageReview: null,
    installedPackageReviewingType: null,
    installedPackageAttaching: false,
    installedPackageError: null,
    installedPackageCapabilities: {},
    candidateStale: false,
    candidateSaving: false,
    capabilities: {},
    capabilityRecovery: { loading: false, attempted: false, recovered: 0, error: null },
    preview: null,
    controlDescriptorDraft: "",
    previewLoading: false,
    committing: false,
    revision: null,
    audit: [],
    revisions: [],
    revisionsLoading: false,
    promoting: false,
    promotion: null,
    error: null,
  };
}

export interface StationAssistantState {
  catalog: StationCatalog | null;
  catalogLoading: boolean;
  draft: { name: string; stationYaml: string; controlDescriptorJson: string };
  validation: StationDraftValidation | null;
  validating: boolean;
  creating: boolean;
  wizard: StationAssistantWizardState;
}

export interface DesktopState {
  screen: Screen;
  history: Screen[];
  welcomeSection: WelcomeSection;
  deepLinkSafeState: "invalid-link" | "not-found" | null;
  bootstrapped: boolean;
  restoreNotice: string | null;
  busy: boolean;
  project: DesktopProjectSummary | null;
  runtime: DesktopRuntimeStatus | null;
  selection: { experimentId: string | null; sessionId: string | null };
  expandedExperiments: string[];
  sidebarCollapsed: boolean;
  agentSessionId: string | null;
  stream: StreamItem[];
  turnActive: boolean;
  abortInFlight: boolean;
  agentError: string | null;
  harness: DesktopHarnessState | null;
  approval: DesktopHarnessState["approval"];
  toasts: Toast[];
  settings: SettingsState;
  safetyProviderPackages: SafetyProviderPackagesState;
  instrMcpConfig: {
    loading: boolean;
    error: string | null;
    config: DesktopResponsePayloads["instrmcp.config.get"]["config"] | null;
  };
  diagnostics: {
    loading: boolean;
    exporting: boolean;
    error: string | null;
    summary: DesktopResponsePayloads["diagnostics.summary"]["diagnostics"] | null;
    lastExport: DesktopResponsePayloads["diagnostics.export"] | null;
  };
  settingsSection: "instrmcp" | "diagnostics" | null;
  analysisWarningSuppression: { projectIds: string[]; sessionIds: string[] };
  recents: RecentProject[];
  recentsLoading: boolean;
  tutorialBusy: boolean;
  /** Authoritative Tutorial journey for the open Project (tutorial.updated + hydration). */
  tutorial: DesktopTutorialJourneyState | null;
  /** Busy/error for guide-panel actions (prompt, demonstrate, delete). */
  tutorialAction: { busy: boolean; error: string | null };
  /** Post-delete receipt shown on Home (recoverable trash path, verbatim). */
  tutorialDeleted: { recoveryPath: string } | null;
  /** Prefs-only Welcome-row dismissal; zero transport involvement. */
  tutorialSkipped: boolean;
  /** Right-region tab, store-owned so deep links (Tutorial guide) can drive it. */
  notebookTab: "notebook" | "files" | "audit";
  stations: DesktopStationSummary[];
  stationsLoading: boolean;
  /** Project-free Library detail. Its registry summary is never a live health result. */
  stationDetail: {
    stationId: string | null;
    loading: boolean;
    detail: DesktopStationDetail | null;
    error: string | null;
  };
  /** In-flight station.driver.probe, keyed by Station; evidence lands on the refreshed Station. */
  driverProbe: { busy: boolean; stationId: string | null; error: string | null };
  /** Driver execution-trust review/confirm flow (station.revision.executionTrust.*). */
  executionTrust: {
    busy: boolean;
    stationRevisionId: string | null;
    review: DesktopResponsePayloads["station.revision.executionTrust.review"]["review"] | null;
    authorization: DesktopResponsePayloads["station.revision.executionTrust.confirm"]["authorization"] | null;
    error: string | null;
  };
  /** Exact Station/driver read-only connectivity review and confirmation. */
  connectivity: {
    busy: boolean;
    stationId: string | null;
    driverRevisionId: string | null;
    review: DesktopResponsePayloads["station.connectivity.review"]["review"] | null;
    evidence: DesktopResponsePayloads["station.connectivity.confirm"]["evidence"] | null;
    error: string | null;
  };
  instruments: InstrumentReadingState;
  instrumentsByExperiment: Record<string, InstrumentReadingState>;
  measurements: MeasurementState;
  measurementsByExperiment: Record<string, MeasurementState>;
  measurementRetention: { measurementsTruncated: boolean };
  measurementRetentionByExperiment: Record<string, { measurementsTruncated: boolean }>;
  windows: Record<FloatingWindowId, FloatingWindowState>;
  dashboard: DashboardState;
  dashboardTemplates: DesktopResponsePayloads["dashboard.template.list"]["templates"];
  dashboardTemplatesLoading: boolean;
  exitRequested: { source: "slash-command"; experimentId: string | null; sessionId: string | null } | null;
  assistant: StationAssistantState;
  safety: DesktopSafetyState | null;
  /**
   * S12: the corrected-Station recovery just verified in this window. Its
   * banner offers to start a new Experiment with the corrected Station until
   * the researcher does so or dismisses it.
   */
  correctedStationRecovery: { experimentId: string; recoveryStationId: string } | null;
  /**
   * Request to open the New Experiment dialog with a preselected Station. With
   * startControl, one confirmation creates the Experiment and starts control.
   */
  newExperimentRequest: { stationId: string; startControl: boolean; suggestedName?: string } | null;
  recoveryNotice: {
    component: string;
    summary: string;
    recoverable: boolean;
    experimentId: string;
    sessionId?: string;
    recovering: boolean;
    error?: string;
  } | null;
  /**
   * Consent-frontend handshake state of an in-flight control start. Fed by
   * experiment.control.frontend.* events (authoritative while this window
   * drives the start) and hydrated from the durable runtime projection on
   * reload/reattach — the projection lets a reloaded window reopen the exact
   * control notebook, but is NEVER itself proof of control readiness.
   */
  controlFrontend: {
    experimentId: string;
    sessionId: string;
    controlKernelId: string;
    jupyterLabUrl: string;
    notebookPath: string;
    phase: "required" | "attested" | "safety-only" | "failed";
    failure?: "attestation-failed";
  } | null;
  /** Local request state shown immediately, before backend lifecycle events arrive. */
  experimentStart: { experimentId: string; kernelMode: "control" | "analysis" } | null;
  /** Latest analysis-kernel readiness (experiment.analysis.ready); cleared when that Session stops. */
  analysisKernel: { experimentId: string; sessionId: string; analysisKernelId: string } | null;
  notebook: DesktopResponsePayloads["notebook.summary"]["notebook"] | null;
  notebookLoading: boolean;
  /** On-demand project-context Station health check (station.health RPC). */
  stationHealth: {
    stationId: string | null;
    loading: boolean;
    health: DesktopStationHealth | null;
    error: string | null;
  };
  files: DesktopResponsePayloads["project.files.list"]["entries"];
  filesLoading: boolean;
  discovery: {
    result: DesktopResponsePayloads["station.resource.discover"]["discovery"] | null;
    loading: boolean;
    identities: Record<string, { identity: string; operationId: string }>;
    confirming: string | null;
  };
  runtimeSetup: {
    managed: DesktopResponsePayloads["runtime.managed.status"]["runtime"] | null;
    loading: boolean;
    installing: boolean;
    progress: { phase: string; completed: number; total: number; summary: string } | null;
    environments: DesktopResponsePayloads["runtime.environment.list"]["environments"];
    error: string | null;
  };
  audit: {
    experimentId: string | null;
    entries: DesktopResponsePayloads["audit.list"]["entries"];
    loading: boolean;
    error: string | null;
    next?: string;
  };
  rawLogs: {
    experimentId: string | null;
    logs: DesktopResponsePayloads["rawLog.list"]["logs"];
    selectedSource: DesktopRawLogSource | null;
    records: DesktopResponsePayloads["rawLog.read"]["records"];
    loading: boolean;
    error: string | null;
    next?: string;
  };
  provenance: {
    experimentId: string | null;
    entries: DesktopResponsePayloads["data.provenance.list"]["entries"];
    loading: boolean;
    error: string | null;
  };
  externalData: {
    loading: boolean;
    sourcePath: string;
    sourceType: "file" | "directory" | null;
    preview: DesktopResponsePayloads["data.external.read"]["file"] | null;
    error: string | null;
  };
  agentUnavailable: boolean;
  splitRatio: number;
  rightCollapsed: boolean;
  narrowMode: boolean;
  narrowTab: "agent" | "notebook" | "pm";
  bootError: string | null;
  stopInFlight: boolean;
  closeDialog: boolean;
  /** True when the current context has no live view bucket (not a history). */
  sessionViewUnavailable: boolean;
  /** Per-session agent views, keyed by Desktop sessionId (or __project__). */
  viewBySession: Record<string, SessionViewState>;
}

const initialSettings: SettingsState = {
  loading: false,
  saving: false,
  error: null,
  providers: [],
  thinkingLevel: "medium",
  models: [],
};

const initialSafetyProviderPackages: SafetyProviderPackagesState = {
  loading: false,
  reviewing: false,
  installing: false,
  error: null,
  packages: [],
  review: null,
};

const initialState: DesktopState = {
  screen: "welcome",
  history: [],
  welcomeSection: null,
  deepLinkSafeState: null,
  bootstrapped: false,
  restoreNotice: null,
  busy: false,
  project: null,
  runtime: null,
  selection: { experimentId: null, sessionId: null },
  expandedExperiments: [],
  sidebarCollapsed: false,
  agentSessionId: null,
  stream: [],
  turnActive: false,
  abortInFlight: false,
  agentError: null,
  harness: null,
  approval: { pending: false },
  toasts: [],
  settings: initialSettings,
  safetyProviderPackages: initialSafetyProviderPackages,
  instrMcpConfig: { loading: false, error: null, config: null },
  diagnostics: { loading: false, exporting: false, error: null, summary: null, lastExport: null },
  settingsSection: null,
  analysisWarningSuppression: { projectIds: [], sessionIds: [] },
  recents: [],
  recentsLoading: false,
  tutorialBusy: false,
  tutorial: null,
  tutorialAction: { busy: false, error: null },
  tutorialDeleted: null,
  tutorialSkipped: false,
  notebookTab: "notebook",
  stations: [],
  stationsLoading: false,
  stationDetail: { stationId: null, loading: false, detail: null, error: null },
  driverProbe: { busy: false, stationId: null, error: null },
  executionTrust: { busy: false, stationRevisionId: null, review: null, authorization: null, error: null },
  connectivity: { busy: false, stationId: null, driverRevisionId: null, review: null, evidence: null, error: null },
  instruments: { checkedAt: null, byId: {} },
  instrumentsByExperiment: {},
  measurements: {},
  measurementsByExperiment: {},
  measurementRetention: { measurementsTruncated: false },
  measurementRetentionByExperiment: {},
  windows: {
    instrument: { open: false, minimized: false, x: 80, y: 90, width: 380, height: 420 },
    dashboard: { open: false, minimized: false, x: 72, y: 80, width: 880, height: 640 },
  },
  dashboard: {
    experimentId: null,
    name: "Default layout",
    cards: [],
    updatedAt: null,
    dirty: false,
    loading: false,
    saving: false,
  },
  dashboardTemplates: [],
  dashboardTemplatesLoading: false,
  assistant: {
    catalog: null,
    catalogLoading: false,
    draft: { name: "", stationYaml: "", controlDescriptorJson: "" },
    validation: null,
    validating: false,
    creating: false,
    wizard: emptyStationAssistantWizard(),
  },
  exitRequested: null,
  safety: null,
  correctedStationRecovery: null,
  newExperimentRequest: null,
  recoveryNotice: null,
  controlFrontend: null,
  experimentStart: null,
  analysisKernel: null,
  notebook: null,
  notebookLoading: false,
  stationHealth: { stationId: null, loading: false, health: null, error: null },
  files: [],
  filesLoading: false,
  discovery: { result: null, loading: false, identities: {}, confirming: null },
  runtimeSetup: {
    managed: null,
    loading: false,
    installing: false,
    progress: null,
    environments: [],
    error: null,
  },
  audit: { experimentId: null, entries: [], loading: false, error: null },
  rawLogs: { experimentId: null, logs: [], selectedSource: null, records: [], loading: false, error: null },
  provenance: { experimentId: null, entries: [], loading: false, error: null },
  externalData: { loading: false, sourcePath: "", sourceType: null, preview: null, error: null },
  agentUnavailable: false,
  splitRatio: 0.62,
  rightCollapsed: false,
  narrowMode: false,
  narrowTab: "agent",
  bootError: null,
  stopInFlight: false,
  closeDialog: false,
  sessionViewUnavailable: false,
  viewBySession: {},
};

let streamSeq = 0;
let toastSeq = 0;

function emptySessionView(): SessionViewState {
  return {
    stream: [],
    turnActive: false,
    harness: null,
    agentError: null,
    agentUnavailable: false,
    approval: { pending: false },
    approvalFromEvent: false,
    generation: 0,
    clearedGeneration: -1,
    hydrated: false,
    hydrating: false,
    hydrateError: null,
  };
}

function restoredRuntimeRecoveryNotice(runtime: DesktopRuntimeStatus): DesktopState["recoveryNotice"] {
  if (!runtime.controlExperimentId) return null;
  const owner = {
    experimentId: runtime.controlExperimentId,
    ...(runtime.controlSessionId ? { sessionId: runtime.controlSessionId } : {}),
    recovering: false,
  };
  if (runtime.projectServer === "failed") {
    return {
      ...owner,
      component: "JupyterLab",
      summary: "The restored control Session has a failed JupyterLab server.",
      recoverable: true,
    };
  }
  if (runtime.kernel === "failed") {
    return {
      ...owner,
      component: "control kernel",
      summary: "The restored control Session has a failed control kernel.",
      recoverable: true,
    };
  }
  if (runtime.instrMcp === "failed") {
    return {
      ...owner,
      component: "InstrMCP",
      summary: "The restored control Session has a failed InstrMCP connection.",
      recoverable: true,
    };
  }
  if (runtime.agent === "failed") {
    return {
      ...owner,
      component: "Agent",
      summary: "The restored control Session has a failed Agent runtime.",
      recoverable: true,
    };
  }
  return null;
}

function clampWindowToViewport(
  window: { open: boolean; minimized: boolean; x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
): typeof window {
  const width = Math.min(window.width, Math.max(280, viewport.width));
  const height = Math.min(window.height, Math.max(200, viewport.height));
  const x = Math.min(window.x, Math.max(0, viewport.width - width));
  const y = Math.min(Math.max(40, window.y), Math.max(40, viewport.height - 60));
  if (width === window.width && height === window.height && x === window.x && y === window.y) return window;
  return { ...window, width, height, x, y };
}

export class DesktopStore {
  private state: DesktopState = initialState;
  private readonly listeners = new Set<() => void>();
  private auditLoadSequence = 0;
  private rawLogLoadSequence = 0;
  private dashboardLoadSequence = 0;
  private dashboardSaveSequence = 0;
  private dashboardTemplateLoadSequence = 0;
  private dashboardTemplateApplySequence = 0;
  private stationDetailSequence = 0;
  private connectivitySequence = 0;
  private resourceDiscoverySequence = 0;
  private wizardDraftListSequence = 0;
  private wizardCapabilityRecoverySequence = 0;
  private wizardPreviewSequence = 0;
  private wizardCandidateSequence = 0;
  private wizardCapabilityRecoveryPromise: Promise<boolean> | null = null;
  private dashboardEditGeneration = 0;
  private notebookLoadSequence = 0;
  private notebookFrontendFlush: { experimentId: string; promise: Promise<boolean> } | null = null;
  private provenanceLoadSequence = 0;
  private externalDataSequence = 0;
  private runtimeStatusSequence = 0;
  private settingsLoadPromise: Promise<void> | null = null;
  private safetyProviderPackagesLoadPromise: Promise<void> | null = null;
  private safetyProviderReviewSequence = 0;
  private readonly observabilityRevisionBySession = new Map<string, number>();
  private hydrateRequestSequence = 0;
  private pendingControlExperimentId: string | null = null;
  private pendingControlSessionId: string | null = null;
  private pendingAnalysisExperimentId: string | null = null;
  private pendingDeepLink: DeepLinkTarget | null = null;
  private bootstrapSettled = false;
  private readonly latestHydrateBySession = new Map<string, number>();
  private readonly prefs: PrefsStore;

  constructor(readonly client: DesktopClient, options: { prefs?: PrefsStore } = {}) {
    this.prefs = options.prefs ?? createPrefsStore();
    // Sanitize at the consumption point, against the CURRENT viewport: a
    // window saved on a bigger screen must reopen with its title bar and an
    // operable area inside this one.
    const viewport =
      typeof window !== "undefined"
        ? { width: window.innerWidth, height: window.innerHeight }
        : undefined;
    const saved = sanitizeLayoutPrefs(this.prefs.load(), viewport);
    this.state = {
      ...this.state,
      splitRatio: saved.splitRatio ?? this.state.splitRatio,
      rightCollapsed: saved.rightCollapsed ?? false,
      sidebarCollapsed: saved.sidebarCollapsed ?? false,
      tutorialSkipped: saved.tutorialSkipped ?? false,
      analysisWarningSuppression:
        saved.analysisWarningSuppression ?? this.state.analysisWarningSuppression,
      assistant: saved.assistantLastDraftId
        ? {
            ...this.state.assistant,
            wizard: { ...this.state.assistant.wizard, lastDraftId: saved.assistantLastDraftId },
          }
        : this.state.assistant,
      windows: saved.windows
        ? {
            instrument: { ...this.state.windows.instrument, ...saved.windows.instrument },
            dashboard: { ...this.state.windows.dashboard, ...saved.windows.dashboard },
          }
        : this.state.windows,
    };
    const deepLinker = (client.transportWithPicker as unknown as {
      onDeepLink?: (listener: (target: DeepLinkTarget) => void) => void;
    } | null)?.onDeepLink;
    deepLinker?.((target) => this.applyDeepLink(target));
    const nativeNavigation = (client.transportWithPicker as unknown as {
      onNavigation?: (listener: (target: "home" | "stations" | "settings") => void) => void;
    } | null)?.onNavigation;
    nativeNavigation?.((target) => {
      if (target === "settings") this.showSettings();
      else if (target === "stations") this.showStations();
      else this.goHome();
    });

    client.on("agent.turn.started", (payload, event) => {
      if (!this.forCurrent(event, "agent.turn.started", payload)) return;
      this.set({ turnActive: true, agentError: null, agentUnavailable: false });
      this.syncCurrentBucket();
    });
    client.on("agent.turn.completed", (payload, event) => {
      if (!this.forCurrent(event, "agent.turn.completed", payload)) return;
      this.set({
        turnActive: false,
        stream: this.reconcileCompletedAssistantText(this.state.stream, payload.finalText),
      });
      this.syncCurrentBucket();
    });
    client.on("agent.message.delta", (payload, event) => {
      if (!this.forCurrent(event, "agent.message.delta", payload)) return;
      this.appendStreamText("assistant", payload.text);
    });
    client.on("agent.thinking.delta", (payload, event) => {
      if (!this.forCurrent(event, "agent.thinking.delta", payload)) return;
      this.appendStreamText("thinking", payload.text);
    });
    client.on("agent.tool.started", (payload, event) => {
      if (!this.forCurrent(event, "agent.tool.started", payload)) return;
      this.set({
        stream: [
          ...this.state.stream,
          {
            kind: "tool",
            id: (streamSeq += 1),
            toolCallId: payload.toolCallId,
            name: payload.name,
            input: payload.input,
            status: "running",
          },
        ],
      });
      this.syncCurrentBucket();
    });
    client.on("agent.tool.updated", (payload, event) => {
      if (!this.forCurrent(event, "agent.tool.updated", payload)) return;
      this.patchTool(payload.toolCallId, { partialResult: payload.partialResult });
    });
    client.on("agent.tool.completed", (payload, event) => {
      if (!this.forCurrent(event, "agent.tool.completed", payload)) return;
      this.patchTool(payload.toolCallId, {
        output: payload.output,
        isError: payload.isError,
        status: "done",
      });
      const experimentId = this.state.selection.experimentId;
      if (experimentId && (!event.experimentId || event.experimentId === experimentId)) {
        void this.loadNotebook(experimentId);
      }
    });
    client.on("agent.error", (payload, event) => {
      if (!this.forCurrent(event, "agent.error", payload)) return;
      this.set({
        agentError: payload.message,
        turnActive: false,
        agentUnavailable: !payload.recoverable,
      });
      this.syncCurrentBucket();
    });
    client.on("harness.state", (payload, event) => {
      if (!this.forCurrent(event, "harness.state", payload)) return;
      const bucket = this.state.viewBySession[this.contextKey()];
      const approval = bucket?.approvalFromEvent ? bucket.approval : payload.approval;
      this.set({
        harness: { ...payload, approval },
        approval,
        agentUnavailable: false,
      });
      this.syncCurrentBucket();
    });
    client.on("project.updated", (payload, event) => {
      if (
        !this.state.project ||
        event.projectId !== this.state.project.projectId ||
        payload.project.projectId !== this.state.project.projectId
      ) return;
      this.set({ project: payload.project });
    });
    client.on("tutorial.updated", (payload, event) => {
      const journey = payload.journey;
      if (event.projectId !== journey.projectId) return;
      this.applyTutorialJourney(journey);
    });
    client.on("notebook.evidence", (_payload, event) => {
      const project = this.state.project;
      const experimentId = this.state.selection.experimentId;
      if (
        !project ||
        !experimentId ||
        event.projectId !== project.projectId ||
        event.experimentId !== experimentId
      ) return;
      void this.loadNotebook(experimentId);
    });
    client.on("experiment.control.frontend.required", (payload, event) => {
      if (!this.forControlLifecycleEvent(payload.experimentId, payload.sessionId, event)) return;
      this.set({
        controlFrontend: {
          experimentId: payload.experimentId,
          sessionId: payload.sessionId,
          controlKernelId: payload.controlKernelId,
          jupyterLabUrl: payload.jupyterLabUrl,
          notebookPath: payload.notebookPath,
          phase: "required",
        },
      });
    });
    client.on("experiment.control.frontend.attested", (payload, event) => {
      if (!this.forControlLifecycleEvent(payload.experimentId, payload.sessionId, event)) return;
      // Attestation only ADVANCES a pending required projection for the exact
      // Session — it never creates one (order-safe) and never lifts a failed
      // or foreign one. An iframe load is never attestation; only this event
      // moves required → attested.
      const current = this.state.controlFrontend;
      if (
        !current ||
        current.experimentId !== payload.experimentId ||
        current.sessionId !== payload.sessionId ||
        current.phase !== "required"
      ) {
        return;
      }
      this.set({ controlFrontend: { ...current, phase: "attested" } });
    });
    client.on("experiment.control.frontend.safety-only", (payload, event) => {
      if (!this.forControlLifecycleEvent(payload.experimentId, payload.sessionId, event)) return;
      const current = this.state.controlFrontend;
      if (
        !current ||
        current.experimentId !== payload.experimentId ||
        current.sessionId !== payload.sessionId ||
        current.controlKernelId !== payload.controlKernelId ||
        current.phase !== "required"
      ) {
        return;
      }
      this.set({ controlFrontend: { ...current, phase: "safety-only" } });
    });
    client.on("experiment.control.ready", (payload, event) => {
      if (!this.forControlLifecycleEvent(payload.experimentId, payload.sessionId, event)) return;
      if (this.pendingControlExperimentId === payload.experimentId) {
        this.pendingControlSessionId = payload.sessionId;
      }
      const attestedControlFrontend =
        this.state.controlFrontend?.experimentId === payload.experimentId &&
        this.state.controlFrontend.sessionId === payload.sessionId &&
        this.state.controlFrontend.controlKernelId === payload.controlKernelId &&
        this.state.controlFrontend.phase === "attested"
          ? this.state.controlFrontend
          : null;
      // The backend grants control readiness only after the consent frontend
      // attested (fail-closed). A real start response already carries this
      // final runtime; the event keeps transports honest where readiness can
      // only be granted after the response.
      this.set({
        ...(this.state.controlFrontend?.experimentId === payload.experimentId &&
        this.state.controlFrontend.sessionId === payload.sessionId
          ? { controlFrontend: null }
          : {}),
        ...(this.state.runtime
          ? {
              runtime: {
                ...this.state.runtime,
                instrMcp: "connected" as const,
                kernel: "ready" as const,
                agent: "ready" as const,
                controlExperimentId: payload.experimentId,
                controlSessionId: payload.sessionId,
                ...(attestedControlFrontend
                  ? { controlFrontend: { ...attestedControlFrontend, phase: "attested" as const } }
                  : {}),
              },
            }
          : {}),
      });
    });
    client.on("experiment.control.safety-only.ready", (payload, event) => {
      if (!this.forControlLifecycleEvent(payload.experimentId, payload.sessionId, event)) return;
      if (this.pendingControlExperimentId === payload.experimentId) {
        this.pendingControlSessionId = payload.sessionId;
      }
      this.set({
        ...(this.state.runtime
          ? {
              runtime: {
                ...this.state.runtime,
                instrMcp: "connected" as const,
                kernel: "ready" as const,
                agent: "stopped" as const,
                controlExperimentId: payload.experimentId,
                controlSessionId: payload.sessionId,
              },
            }
          : {}),
      });
    });
    client.on("experiment.analysis.ready", (payload, event) => {
      if (!this.state.project || event.projectId !== this.state.project.projectId) return;
      if (event.experimentId !== payload.experimentId || event.sessionId !== payload.sessionId) return;
      if (this.pendingAnalysisExperimentId !== payload.experimentId) {
        // Outside an in-flight start, accept only the exact running analysis
        // Session the start just selected (fences stale events after restart).
        const session = this.state.project.experiments
          .find((candidate) => candidate.experimentId === payload.experimentId)
          ?.sessions.find((candidate) => candidate.sessionId === payload.sessionId);
        if (
          session?.kernelMode !== "analysis" ||
          session.status !== "running" ||
          this.state.selection.sessionId !== payload.sessionId
        ) {
          return;
        }
      }
      this.set({
        analysisKernel: {
          experimentId: payload.experimentId,
          sessionId: payload.sessionId,
          analysisKernelId: payload.analysisKernelId,
        },
      });
    });
    client.on("notification", (payload) => {
      this.pushToast(payload.severity, payload.title, payload.body);
    });
    client.onConnectionIssue((issue) => {
      if (issue.code !== "SUPERVISOR_DISCONNECTED") return;
      const project = this.state.project;
      const runtime = this.state.runtime;
      const experimentId = runtime?.controlExperimentId;
      if (!project || !runtime || !experimentId) return;
      this.set({
        runtime: {
          ...runtime,
          projectServer: "failed",
          agent: "failed",
          kernel: "failed",
          instrMcp: "failed",
        },
        recoveryNotice: {
          component: "Desktop backend",
          summary: "The experiment supervisor disconnected. Reconnect it and verify fresh Station state before continuing.",
          recoverable: true,
          experimentId,
          ...(runtime.controlSessionId ? { sessionId: runtime.controlSessionId } : {}),
          recovering: false,
        },
      });
    });
    client.on("runtime.failed", (payload, event) => {
      const project = this.state.project;
      if (!project || event.projectId !== project.projectId || !event.experimentId) return;
      const ownerSessionId = payload.affectedSessionId
        ?? this.state.runtime?.controlSessionId
        ?? event.sessionId;
      if (!ownerSessionId || !this.isControlOwnerEvent({
        projectId: event.projectId,
        experimentId: event.experimentId,
        sessionId: ownerSessionId,
      })) return;
      const isTutorialRecoveryDemonstration =
        payload.component === "tutorial-simulated-control-kernel" && payload.recoverable;
      this.set({
        recoveryNotice: {
          component: payload.component,
          summary: payload.summary,
          recoverable: payload.recoverable,
          experimentId: event.experimentId,
          ...(ownerSessionId ? { sessionId: ownerSessionId } : {}),
          recovering: false,
        },
        ...(payload.component === "live-observability" && this.state.runtime
          ? { runtime: { ...this.state.runtime, instrMcp: "failed" as const } }
          : {}),
      });
      this.pushToast(
        isTutorialRecoveryDemonstration ? "warning" : "error",
        isTutorialRecoveryDemonstration ? "Recovery demonstration" : "Runtime failure",
        payload.summary,
      );
    });
    client.on("runtime.recovered", (payload, event) => {
      const project = this.state.project;
      const notice = this.state.recoveryNotice;
      if (!project || event.projectId !== project.projectId || !event.experimentId) return;
      const ownsNotice = notice?.experimentId === event.experimentId;
      const ownsControl = this.state.runtime?.controlExperimentId === event.experimentId;
      if (!ownsNotice && !ownsControl) return;
      this.set({
        ...(ownsNotice ? { recoveryNotice: null } : {}),
        ...(payload.component === "live-observability" && this.state.runtime
          ? { runtime: { ...this.state.runtime, instrMcp: "connected" as const } }
          : {}),
      });
      if (ownsNotice) this.pushToast("success", "Runtime recovered", `${payload.component} is back.`);
    });
    client.on("safety.locked", (payload, event) => {
      this.set({
        safety: {
          ...retainedControlRetirements(this.state.safety),
          safetyLock: true,
          lastFailure: {
            occurredAt: event.occurredAt,
            summary: payload.summary,
            operationId: payload.operationId,
            failedInstruments: payload.failedInstruments,
            lastReadings: payload.lastReadings,
          },
        },
        ...(this.state.runtime
          ? { runtime: { ...this.state.runtime, safetyLock: true } }
          : {}),
      });
    });
    client.on("safety.resolved", () => {
      this.set({
        safety: { ...retainedControlRetirements(this.state.safety), safetyLock: false },
        recoveryNotice: null,
        controlFrontend: null,
        ...(this.state.runtime
          ? {
              runtime: {
                ...this.state.runtime,
                safetyLock: false,
                agent: "stopped" as const,
                instrMcp: "disconnected" as const,
                controlExperimentId: undefined,
                controlSessionId: undefined,
                controlFrontend: undefined,
              },
            }
          : {}),
      });
    });
    client.on("experiment.stopped", (_payload, event) => {
      if (!event.experimentId || !event.sessionId) return;
      const stoppedSession = this.state.project?.experiments
        .find((experiment) => experiment.experimentId === event.experimentId)
        ?.sessions.find((session) => session.sessionId === event.sessionId);
      this.applySessionStatus(event.experimentId, {
        sessionId: event.sessionId,
        status: "stopped",
        endedAt: event.occurredAt,
      });
      if (
        stoppedSession?.kernelMode === "control" &&
        this.state.runtime?.controlExperimentId === event.experimentId &&
        (this.state.runtime.controlSessionId
          ? this.state.runtime.controlSessionId === event.sessionId
          : !this.state.project?.experiments
              .find((experiment) => experiment.experimentId === event.experimentId)
              ?.sessions.some(
                (session) =>
                  session.sessionId !== event.sessionId &&
                  session.kernelMode === "control" &&
                  session.status === "running",
              ))
      ) {
        this.set({
          runtime: {
            ...this.state.runtime,
            controlExperimentId: undefined,
            controlSessionId: undefined,
            instrMcp: "disconnected",
          },
        });
      }
    });
    client.on("agent.view.clear", (payload, event) => {
      if (!this.forCurrent(event, "agent.view.clear", payload)) return;
      this.set({ stream: [], agentError: null });
      this.syncCurrentBucket(true);
    });
    client.on("experiment.exit.requested", (payload, event) => {
      this.set({
        exitRequested: {
          source: payload.source,
          experimentId: event.experimentId,
          sessionId: event.sessionId,
        },
      });
    });
    client.on("approval.pending", (payload, event) => {
      if (!this.forCurrent(event, "approval.pending", payload)) return;
      const harness = this.state.harness;
      const approval: DesktopHarnessState["approval"] = {
        pending: true,
        approvalId: payload.approvalId,
        summary: payload.summary,
        sessionScopedAlwaysAllow: payload.sessionScopedAlwaysAllow,
      };
      this.set({
        approval,
        ...(harness ? { harness: { ...harness, approval } } : {}),
      });
      this.syncCurrentBucket(false, true);
    });
    client.on("approval.resolved", (payload, event) => {
      if (!this.forCurrent(event, "approval.resolved", payload)) return;
      const harness = this.state.harness;
      const approval: DesktopHarnessState["approval"] = {
        pending: false,
        sessionScopedAlwaysAllow: payload.decision === "always-allowed-session",
      };
      this.set({
        approval,
        ...(harness ? { harness: { ...harness, approval } } : {}),
      });
      this.syncCurrentBucket(false, true);
    });
    client.on("audit.appended", (payload, event) => {
      if (!event.experimentId || event.experimentId !== this.state.audit.experimentId) return;
      if (this.state.audit.entries.some((entry) => entry.auditId === payload.entry.auditId)) return;
      this.set({ audit: { ...this.state.audit, entries: [...this.state.audit.entries, payload.entry] } });
    });
    client.on("data.output.created", (_payload, event) => {
      if (event.experimentId && event.experimentId === this.state.selection.experimentId) {
        void this.loadProvenance(event.experimentId);
      }
    });
    client.on("instrument.readings", (payload, event) => {
      if (!this.isControlOwnerEvent(event)) return;
      if (!this.acceptObservabilityRevision(event.sessionId, payload.revision)) return;
      const bucket = this.state.instrumentsByExperiment[event.experimentId] ?? { checkedAt: null, byId: {} };
      const byId = { ...bucket.byId };
      for (const reading of payload.readings) {
        const existing = byId[reading.instrumentId] ?? { values: {} };
        const values = { ...existing.values, ...reading.values };
        byId[reading.instrumentId] = classifyLiveInstrumentReading({ ...existing, values }, values);
      }
      const instruments = { checkedAt: event.occurredAt, byId };
      this.set({
        instruments,
        instrumentsByExperiment: { ...this.state.instrumentsByExperiment, [event.experimentId]: instruments },
      });
    });
    client.on("station.health", (payload, event) => {
      if (!this.isControlOwnerEvent(event)) return;
      if (!this.acceptObservabilityRevision(event.sessionId, payload.revision)) return;
      const bucket = this.state.instrumentsByExperiment[event.experimentId] ?? { checkedAt: null, byId: {} };
      const byId = { ...bucket.byId };
      for (const instrument of payload.instruments) {
        const existing = byId[instrument.id] ?? { values: {} };
        byId[instrument.id] = {
          ...existing,
          name: instrument.name,
          health: instrument.status,
          values: { ...existing.values, ...(instrument.readings ?? {}) },
          limits: instrument.limits ?? existing.limits,
          driver: instrument.driver ?? existing.driver,
          logs: instrument.logs ?? existing.logs,
          error: instrument.error,
        };
      }
      const runtime = this.state.runtime;
      const instruments = { checkedAt: payload.checkedAt, byId };
      this.set({
        instruments,
        instrumentsByExperiment: { ...this.state.instrumentsByExperiment, [event.experimentId]: instruments },
        ...(runtime ? { runtime: { ...runtime, safetyLock: payload.safetyLock } } : {}),
      });
    });
    client.on("measurement.progress", (payload, event) => {
      if (!this.isControlOwnerEvent(event)) return;
      if (!this.acceptObservabilityRevision(event.sessionId, payload.revision)) return;
      const bucket = this.state.measurementsByExperiment[event.experimentId] ?? {};
      const current = bucket[payload.measurementId] ?? { series: {} };
      const retained = retainLiveMeasurement(bucket, payload.measurementId, {
        ...current,
        progress: {
          completed: payload.completed,
          total: payload.total,
          unit: payload.unit,
          status: payload.status,
          updatedAt: event.occurredAt,
        },
      });
      const retention = {
        measurementsTruncated:
          retained.measurementsTruncated ||
          this.state.measurementRetentionByExperiment[event.experimentId]?.measurementsTruncated === true,
      };
      this.set({
        measurementsByExperiment: { ...this.state.measurementsByExperiment, [event.experimentId]: retained.measurements },
        measurementRetentionByExperiment: { ...this.state.measurementRetentionByExperiment, [event.experimentId]: retention },
        ...(this.state.selection.experimentId === event.experimentId
          ? { measurements: retained.measurements, measurementRetention: retention }
          : {}),
      });
    });
    client.on("measurement.series", (payload, event) => {
      if (!this.isControlOwnerEvent(event)) return;
      if (!this.acceptObservabilityRevision(event.sessionId, payload.revision)) return;
      const bucket = this.state.measurementsByExperiment[event.experimentId] ?? {};
      const current = bucket[payload.measurementId] ?? { series: {} };
      const previous = payload.append ? (current.series[payload.channel] ?? []) : [];
      const combined = [...previous, ...payload.points];
      const wasTruncated = combined.length > LIVE_SERIES_POINT_LIMIT;
      const series = { ...current.series, [payload.channel]: combined.slice(-LIVE_SERIES_POINT_LIMIT) };
      let seriesRetentionTruncated = current.seriesRetentionTruncated === true;
      let truncatedSeries = current.truncatedSeries ?? [];
      if (current.series[payload.channel] === undefined && Object.keys(series).length > LIVE_SERIES_CHANNEL_LIMIT) {
        const oldestChannel = Object.keys(series)[0];
        if (oldestChannel) {
          delete series[oldestChannel];
          truncatedSeries = truncatedSeries.filter((channel) => channel !== oldestChannel);
        }
        seriesRetentionTruncated = true;
      }
      if (wasTruncated) truncatedSeries = [...new Set([...truncatedSeries, payload.channel])];
      const retained = retainLiveMeasurement(bucket, payload.measurementId, {
        ...current,
        series,
        ...(truncatedSeries.length > 0 ? { truncatedSeries } : {}),
        ...(seriesRetentionTruncated ? { seriesRetentionTruncated: true } : {}),
      });
      const retention = {
        measurementsTruncated:
          retained.measurementsTruncated ||
          this.state.measurementRetentionByExperiment[event.experimentId]?.measurementsTruncated === true,
      };
      this.set({
        measurementsByExperiment: { ...this.state.measurementsByExperiment, [event.experimentId]: retained.measurements },
        measurementRetentionByExperiment: { ...this.state.measurementRetentionByExperiment, [event.experimentId]: retention },
        ...(this.state.selection.experimentId === event.experimentId
          ? { measurements: retained.measurements, measurementRetention: retention }
          : {}),
      });
    });
    client.on("measurement.map", (payload, event) => {
      if (!this.isControlOwnerEvent(event)) return;
      if (!this.acceptObservabilityRevision(event.sessionId, payload.revision)) return;
      const bucket = this.state.measurementsByExperiment[event.experimentId] ?? {};
      const current = bucket[payload.measurementId] ?? { series: {} };
      const retained = retainLiveMeasurement(bucket, payload.measurementId, {
        ...current,
        map: {
          xChannel: payload.xChannel,
          yChannel: payload.yChannel,
          valueChannel: payload.valueChannel,
          width: payload.width,
          height: payload.height,
          values: payload.values,
        },
      });
      const retention = {
        measurementsTruncated:
          retained.measurementsTruncated ||
          this.state.measurementRetentionByExperiment[event.experimentId]?.measurementsTruncated === true,
      };
      this.set({
        measurementsByExperiment: { ...this.state.measurementsByExperiment, [event.experimentId]: retained.measurements },
        measurementRetentionByExperiment: { ...this.state.measurementRetentionByExperiment, [event.experimentId]: retention },
        ...(this.state.selection.experimentId === event.experimentId
          ? { measurements: retained.measurements, measurementRetention: retention }
          : {}),
      });
    });
    client.on("runtime.setup.progress", (payload) => {
      this.set({
        runtimeSetup: {
          ...this.state.runtimeSetup,
          progress:
            payload.phase === "complete"
              ? null
              : { phase: payload.phase, completed: payload.completed, total: payload.total, summary: payload.summary },
        },
      });
    });
    client.on("desktop.settings.requested", (payload) => {
      this.set({ settingsSection: payload.section });
      if (this.state.screen !== "settings") this.pushHistory("settings");
      void this.loadSettings();
    });
  }

  /**
   * Session isolation guard. Event key = its sessionId or "__project__" for
   * the standalone Project Agent; context key = the visible user selection.
   * Only equal keys repaint the visible view — everything else merges into
   * its own bucket. The request client is rebound from this selection before
   * every Agent action, so a late lifecycle callback cannot leave display and
   * request routing pointed at different Sessions.
   */
  private eventKey(sessionId: string | null): string {
    return sessionId ?? "__project__";
  }

  private contextKey(): string {
    return this.eventKey(this.state.selection.sessionId);
  }

  private acceptObservabilityRevision(sessionId: string, revision?: number): boolean {
    const current = this.observabilityRevisionBySession.get(sessionId);
    // Unversioned events remain usable for the dev mock and older tests, but
    // can never overwrite a hydrated authoritative snapshot.
    if (revision === undefined) return current === undefined;
    if (!Number.isInteger(revision) || revision < 1 || current !== undefined && revision <= current) return false;
    this.observabilityRevisionBySession.set(sessionId, revision);
    return true;
  }

  private hydrateObservability(snapshot: DesktopObservabilitySnapshot): void {
    if (
      this.state.runtime?.controlExperimentId !== snapshot.experimentId ||
      this.state.runtime.controlSessionId !== snapshot.sessionId
    ) return;
    const currentRevision = this.observabilityRevisionBySession.get(snapshot.sessionId);
    if (currentRevision !== undefined && snapshot.revision < currentRevision) return;
    this.observabilityRevisionBySession.set(snapshot.sessionId, snapshot.revision);

    const byId: InstrumentReadingState["byId"] = {};
    for (const instrument of snapshot.stationHealth?.instruments ?? []) {
      byId[instrument.id] = {
        name: instrument.name,
        health: instrument.status,
        values: { ...(instrument.readings ?? {}) },
        limits: instrument.limits,
        driver: instrument.driver,
        logs: instrument.logs,
        error: instrument.error,
      };
    }
    for (const reading of snapshot.readings) {
      const existing = byId[reading.instrumentId] ?? { values: {} };
      const values = { ...existing.values, ...reading.values };
      byId[reading.instrumentId] = {
        ...classifyLiveInstrumentReading({ ...existing, values }, values),
      };
    }
    const instruments: InstrumentReadingState = { checkedAt: snapshot.checkedAt, byId };
    const measurements: MeasurementState = Object.fromEntries(snapshot.measurements.map((measurement) => [
      measurement.measurementId,
      {
        progress: measurement.progress ? { ...measurement.progress } : undefined,
        series: Object.fromEntries(Object.entries(measurement.series).map(([channel, points]) => [
          channel,
          points.map((point) => ({ ...point })),
        ])),
        truncatedSeries: measurement.truncatedSeries ? [...measurement.truncatedSeries] : undefined,
        seriesRetentionTruncated: measurement.seriesRetentionTruncated,
        map: measurement.map ? { ...measurement.map, values: [...measurement.map.values] } : undefined,
      },
    ]));
    const measurementRetention = { measurementsTruncated: snapshot.measurementsTruncated === true };
    this.set({
      instruments,
      instrumentsByExperiment: {
        ...this.state.instrumentsByExperiment,
        [snapshot.experimentId]: instruments,
      },
      measurementsByExperiment: {
        ...this.state.measurementsByExperiment,
        [snapshot.experimentId]: measurements,
      },
      measurementRetentionByExperiment: {
        ...this.state.measurementRetentionByExperiment,
        [snapshot.experimentId]: measurementRetention,
      },
      ...(this.state.selection.experimentId === snapshot.experimentId ? { measurements, measurementRetention } : {}),
    });
  }

  private isControlOwnerEvent(event: {
    projectId: string | null;
    experimentId: string | null;
    sessionId: string | null;
  }): event is { projectId: string; experimentId: string; sessionId: string } {
    const project = this.state.project;
    if (!project || event.projectId !== project.projectId || !event.experimentId || !event.sessionId) return false;
    if (event.experimentId === this.pendingControlExperimentId) {
      if (!this.pendingControlSessionId) this.pendingControlSessionId = event.sessionId;
      return event.sessionId === this.pendingControlSessionId;
    }
    if (event.experimentId !== this.state.runtime?.controlExperimentId) return false;
    if (this.state.runtime.controlSessionId && event.sessionId !== this.state.runtime.controlSessionId) return false;
    const session = project.experiments
      .find((candidate) => candidate.experimentId === event.experimentId)
      ?.sessions.find((candidate) => candidate.sessionId === event.sessionId);
    return session?.kernelMode === "control" && session.status === "running";
  }

  /**
   * Fence for control-lifecycle events (consent-frontend attestation and
   * control.ready). The real adapter emits them mid-request — before the start
   * response installs the Session — so the pending-start fence accepts them; a
   * transport that grants readiness after the response is fenced to the exact
   * running control Session that start just selected.
   */
  private forControlLifecycleEvent(
    experimentId: string,
    sessionId: string,
    event: { projectId: string | null; experimentId: string | null; sessionId: string | null },
  ): boolean {
    const project = this.state.project;
    if (!project || event.projectId !== project.projectId) return false;
    if (event.experimentId !== experimentId || event.sessionId !== sessionId) return false;
    if (this.pendingControlExperimentId === experimentId) return true;
    const session = project.experiments
      .find((candidate) => candidate.experimentId === experimentId)
      ?.sessions.find((candidate) => candidate.sessionId === sessionId);
    return session?.kernelMode === "control" && session.status === "running" && this.state.selection.sessionId === sessionId;
  }

  /**
   * Merge the durable consent-frontend projection (runtime.status /
   * desktop.state.get) into the pending-start state. The projection is the
   * RELOAD source for an in-flight attestation — it lets a reloaded window
   * reopen the exact control notebook, but it is never itself proof of
   * control readiness, so it is ignored while the runtime reports a control
   * owner. Live events stay authoritative while this window drives the start:
   * a projection only fills a gap or advances to a later phase.
   */
  private hydrateControlFrontend(runtime: DesktopRuntimeStatus): void {
    const projection = runtime.controlFrontend;
    if (!projection || runtime.controlExperimentId) {
      if (!this.pendingControlExperimentId && this.state.controlFrontend) {
        this.set({ controlFrontend: null });
      }
      return;
    }
    const rank = { required: 0, attested: 1, "safety-only": 2, failed: 3 } as const;
    const current = this.state.controlFrontend;
    if (
      current &&
      current.sessionId === projection.sessionId &&
      rank[current.phase] > rank[projection.phase]
    ) {
      return;
    }
    this.set({
      controlFrontend: {
        experimentId: projection.experimentId,
        sessionId: projection.sessionId,
        controlKernelId: projection.controlKernelId,
        jupyterLabUrl: projection.jupyterLabUrl,
        notebookPath: projection.notebookPath,
        phase: projection.phase,
        ...(projection.failure ? { failure: projection.failure } : {}),
      },
    });
  }

  private forCurrent(event: { sessionId: string | null }, eventType: string, payload: unknown): boolean {
    const key = this.eventKey(event.sessionId);
    if (key !== this.contextKey()) {
      this.mergeBucket(key, eventType, payload);
      return false;
    }
    return true;
  }

  /** Merge an event into a background session bucket (no visible repaint). */
  private mergeBucket(sessionId: string, eventType: string, payload: unknown): void {
    const bucket = this.state.viewBySession[sessionId] ?? emptySessionView();
    const next: SessionViewState = {
      ...bucket,
      stream: [...bucket.stream],
      generation: bucket.generation + 1,
    };
    const body = payload as Record<string, unknown>;
    if (eventType === "agent.turn.started") {
      next.turnActive = true;
      next.agentUnavailable = false;
      next.agentError = null;
    } else if (eventType === "agent.turn.completed") {
      next.turnActive = false;
      next.stream = this.reconcileCompletedAssistantText(next.stream, String(body.finalText ?? ""));
    }
    else if (eventType === "harness.state") {
      const harness = payload as DesktopHarnessState;
      if (!next.approvalFromEvent) next.approval = harness.approval;
      next.harness = {
        ...harness,
        approval: next.approvalFromEvent ? next.approval : harness.approval,
      };
      next.agentUnavailable = false;
    }
    else if (eventType === "agent.error") {
      next.agentError = String(body.message ?? "");
      next.agentUnavailable = body.recoverable !== true;
      next.turnActive = false;
    } else if (eventType === "agent.view.clear") {
      next.stream = [];
      next.agentError = null;
      next.clearedGeneration = next.generation;
    } else if (eventType === "approval.pending") {
      next.approval = {
        pending: true,
        approvalId: String(body.approvalId),
        summary: String(body.summary),
        sessionScopedAlwaysAllow: Boolean(body.sessionScopedAlwaysAllow),
      };
      next.approvalFromEvent = true;
      if (next.harness) {
        next.harness = {
          ...next.harness,
          approval: next.approval,
        };
      }
    } else if (eventType === "approval.resolved") {
      next.approval = {
        pending: false,
        sessionScopedAlwaysAllow: body.decision === "always-allowed-session",
      };
      next.approvalFromEvent = true;
      if (next.harness) {
        next.harness = {
          ...next.harness,
          approval: next.approval,
        };
      }
    } else if (eventType === "agent.tool.started") {
      next.stream.push({
        kind: "tool",
        id: (streamSeq += 1),
        toolCallId: String(body.toolCallId),
        name: String(body.name),
        input: body.input,
        status: "running",
      } as never);
    } else if (eventType === "agent.tool.updated" || eventType === "agent.tool.completed") {
      next.stream = next.stream.map((item) =>
        item.kind === "tool" && item.toolCallId === body.toolCallId
          ? { ...item, ...(eventType === "agent.tool.updated" ? { partialResult: body.partialResult } : { output: body.output, isError: body.isError as boolean, status: "done" as const }) }
          : item,
      );
    } else if (eventType === "agent.message.delta" || eventType === "agent.thinking.delta") {
      const kind = eventType === "agent.message.delta" ? "assistant" : "thinking";
      const last = next.stream[next.stream.length - 1];
      if (last && last.kind === kind) next.stream[next.stream.length - 1] = { ...last, text: last.text + String(body.text ?? "") };
      else next.stream.push({ kind, id: (streamSeq += 1), text: String(body.text ?? "") } as never);
    }
    this.set({ viewBySession: { ...this.state.viewBySession, [sessionId]: next } });
  }

  /** Mirror the visible view into the bucket of the current context key —
   * buckets and the visible view never diverge for the live context. */
  private syncCurrentBucket(cleared = false, approvalFromEvent = false): void {
    const key = this.contextKey();
    const bucket = this.state.viewBySession[key] ?? emptySessionView();
    const generation = bucket.generation + 1;
    this.set({
      viewBySession: {
        ...this.state.viewBySession,
        [key]: {
          ...bucket,
          stream: this.state.stream,
          turnActive: this.state.turnActive,
          harness: this.state.harness,
          agentError: this.state.agentError,
          agentUnavailable: this.state.agentUnavailable,
          approval: this.state.approval,
          approvalFromEvent: approvalFromEvent || bucket.approvalFromEvent,
          generation,
          ...(cleared ? { clearedGeneration: generation } : {}),
        },
      },
    });
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): DesktopState => this.state;

  private set(patch: Partial<DesktopState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  private applySessionStatus(
    experimentId: string,
    patch: Pick<DesktopSessionSummary, "sessionId"> & Partial<DesktopSessionSummary>,
  ): void {
    const project = this.state.project;
    if (!project) return;
    // Every stop path flows through here: a terminal status also retires the
    // attestation/analysis readiness held by that exact Session.
    const terminal = patch.status !== undefined && patch.status !== "running";
    this.set({
      project: {
        ...project,
        experiments: project.experiments.map((experiment) =>
          experiment.experimentId !== experimentId
            ? experiment
            : {
                ...experiment,
                sessions: experiment.sessions.map((session) =>
                  session.sessionId === patch.sessionId ? { ...session, ...patch } : session,
                ),
              },
        ),
      },
      ...(terminal &&
      this.state.controlFrontend?.experimentId === experimentId &&
      this.state.controlFrontend.sessionId === patch.sessionId
        ? { controlFrontend: null }
        : {}),
      ...(terminal && this.state.analysisKernel?.sessionId === patch.sessionId ? { analysisKernel: null } : {}),
    });
  }

  private appendStreamText(kind: "assistant" | "thinking", text: string): void {
    const stream = [...this.state.stream];
    const last = stream[stream.length - 1];
    if (last && last.kind === kind) {
      stream[stream.length - 1] = { ...last, text: last.text + text };
    } else {
      stream.push({ kind, id: (streamSeq += 1), text });
    }
    this.set({ stream });
    this.syncCurrentBucket();
  }

  private reconcileCompletedAssistantText(stream: StreamItem[], finalText?: string): StreamItem[] {
    if (!finalText) return stream;
    const next = [...stream];
    const last = next[next.length - 1];
    if (last?.kind === "assistant") {
      if (last.text === finalText || last.text.includes(finalText)) return stream;
      if (finalText.includes(last.text)) {
        next[next.length - 1] = { ...last, text: finalText };
        return next;
      }
    }
    next.push({ kind: "assistant", id: (streamSeq += 1), text: finalText });
    return next;
  }

  private patchTool(
    toolCallId: string,
    patch: Partial<Extract<StreamItem, { kind: "tool" }>>,
  ): void {
    this.set({
      stream: this.state.stream.map((item) =>
        item.kind === "tool" && item.toolCallId === toolCallId ? { ...item, ...patch } : item,
      ),
    });
    this.syncCurrentBucket();
  }

  private pushToast(severity: Toast["severity"], title: string, body: string): void {
    const id = (toastSeq += 1);
    this.set({ toasts: [...this.state.toasts, { id, severity, title, body }] });
    setTimeout(() => this.dismissToast(id), 8000);
  }

  private allowRecoveredAction(action: string): boolean {
    if (!this.state.bootError) return true;
    this.pushToast(
      "warning",
      "Recover Desktop state first",
      `${action} is disabled until the authoritative daemon state has been recovered.`,
    );
    return false;
  }

  dismissToast = (id: number): void => {
    this.set({ toasts: this.state.toasts.filter((toast) => toast.id !== id) });
  };

  dismissAgentError = (): void => {
    this.set({ agentError: null });
  };

  // ---------- navigation ----------

  private pushHistory(screen: Screen): void {
    this.set({ history: [...this.state.history, this.state.screen], screen });
  }

  /**
   * App boot: reopen the last available Project (PRD launch restore).
   * Falls back to Welcome with an explicit recovery notice when the last
   * Project's path is unavailable.
   */
  /**
   * App boot: FIRST ask the daemon for authoritative state. Only when
   * desktop.state.get succeeds AND reports project: null do we fall back to
   * recents — a daemon/protocol failure must never masquerade as "no active
   * Project" and clobber an active control.
   */
  bootstrap = async (): Promise<void> => {
    if (this.state.bootstrapped) return;
    let authoritative;
    try {
      authoritative = await this.client.call("desktop.state.get", {});
    } catch (error) {
      this.set({ bootError: describeError(error) });
      this.pushToast("error", "State recovery failed", describeError(error));
      return; // fail closed — stop here, keep known safe state
    }
    this.set({ bootstrapped: true, bootError: null });

    if (authoritative.project) {
      const { project, runtime, selection, harness, safety, observability } = authoritative;
      // Authoritative reattach sets the session routing context.
      this.client.setSessionContext(selection.sessionId);
      const contextKey = this.eventKey(selection.sessionId);
      const existingView = this.state.viewBySession[contextKey] ?? emptySessionView();
      const reattachedView: SessionViewState = {
        ...existingView,
        harness,
        turnActive: harness?.execution.agentTurnRunning ?? existingView.turnActive,
        agentError: harness ? null : existingView.agentError,
        agentUnavailable: harness ? false : existingView.agentUnavailable,
        hydrated: selection.sessionId === null,
      };
      this.set({
        project,
        runtime,
        recoveryNotice: restoredRuntimeRecoveryNotice(runtime),
        harness,
        turnActive: reattachedView.turnActive,
        agentError: reattachedView.agentError,
        agentUnavailable: reattachedView.agentUnavailable,
        safety: safety ?? { safetyLock: false },
        ...(this.state.project?.projectId === project.projectId
          ? {}
          : { correctedStationRecovery: null, newExperimentRequest: null }),
        selection: { experimentId: selection.experimentId, sessionId: selection.sessionId },
        agentSessionId: selection.sessionId,
        tutorial: authoritative.tutorial ?? null,
        viewBySession: {
          ...this.state.viewBySession,
          [contextKey]: reattachedView,
        },
        screen: "workspace",
        expandedExperiments: project.experiments.map((experiment) => experiment.experimentId),
      });
      if (observability) this.hydrateObservability(observability);
      this.hydrateControlFrontend(runtime);
      void this.loadWelcome();
      if (selection.experimentId) {
        void this.loadDashboardLayout(selection.experimentId);
        void this.loadNotebook(selection.experimentId);
        void this.loadFiles();
        if (selection.sessionId) {
          const experiment = project.experiments.find((candidate) => candidate.experimentId === selection.experimentId);
          const session = experiment?.sessions.find((candidate) => candidate.sessionId === selection.sessionId);
          if (experiment && session) void this.hydrateSessionView(experiment, session);
        }
      }
      this.bootstrapSettled = true;
      this.consumePendingDeepLink();
      return;
    }

    // Explicit "no active Project" from a healthy daemon → recents fallback.
    this.set({ recentsLoading: true, stationsLoading: true });
    let recents: RecentProject[] = [];
    try {
      const { projects } = await this.client.call("project.recent.list", {});
      recents = projects;
      this.set({ recents: projects, recentsLoading: false });
    } catch (error) {
      this.set({ recentsLoading: false, restoreNotice: "Recent Projects are unavailable; open a Project manually." });
      this.pushToast("error", "Launch restore failed", describeError(error));
      this.bootstrapSettled = true;
      this.consumePendingDeepLink();
      return;
    }
    void this.loadStations();
    const requestedProjectId = this.pendingDeepLink?.projectId;
    const last = recents.find((entry) => entry.available && !entry.archivedAt && !entry.deletedAt && entry.projectId === requestedProjectId)
      ?? recents.find((entry) => entry.available && !entry.archivedAt && !entry.deletedAt);
    if (!last) {
      this.bootstrapSettled = true;
      this.consumePendingDeepLink();
      return; // nothing to restore — stay on Welcome
    }
    try {
      await this.openProject(last.path);
    } catch {
      this.set({
        restoreNotice: `Could not reopen “${last.name}” (${last.path}). It may have moved — pick another Project below.`,
      });
    }
    this.bootstrapSettled = true;
    this.consumePendingDeepLink();
  };

  /** Retry after an authoritative-state recovery failure. */
  retryBootstrap = async (): Promise<void> => {
    this.bootstrapSettled = false;
    this.set({ bootstrapped: false, bootError: null });
    await this.bootstrap();
  };

  goHome = (): void => {
    this.set({ screen: "welcome", history: [], welcomeSection: null, restoreNotice: null });
    void this.loadWelcome();
  };

  showStations = (): void => {
    this.set({ screen: "welcome", history: [], welcomeSection: "stations", restoreNotice: null });
    void this.loadWelcome();
  };

  setWelcomeSection = (section: WelcomeSection): void => {
    this.set({ welcomeSection: section });
  };

  returnToWorkspace = (): void => {
    if (!this.state.project) return;
    this.set({ screen: "workspace", history: [] });
  };

  goBack = (): void => {
    const history = [...this.state.history];
    const previous = history.pop();
    if (previous) this.set({ screen: previous, history });
  };

  /** Ask to close the Project. With an active control the UI must first show
   * the three-option consequence dialog; without one, close directly. */
  requestCloseProject = async (): Promise<void> => {
    if (this.state.runtime?.controlExperimentId) {
      this.set({ closeDialog: true });
      return;
    }
    await this.closeProjectConfirmed(false);
  };

  /** The dialog's resolution. cancel/keep-running never reach this; only an
   * explicit Stop-and-Close does — exactly one project.close call. */
  closeProjectConfirmed = async (confirmStop: boolean): Promise<void> => {
    const project = this.state.project;
    this.set({ closeDialog: false });
    if (!project) {
      this.goHome();
      return;
    }
    try {
      await this.client.call("project.close", { projectId: project.projectId, ...(confirmStop ? { confirmStop: true } : {}) });
    } catch (error) {
      this.pushToast("error", "Close Project refused", describeError(error));
      return; // keep Project/runtime/selection/screen exactly as they are
    }
    this.client.setSessionContext(null);
    this.set({
      project: null,
      runtime: null,
      selection: { experimentId: null, sessionId: null },
      stream: [],
      turnActive: false,
      agentError: null,
      agentUnavailable: false,
      harness: null,
      safety: null,
      correctedStationRecovery: null,
      newExperimentRequest: null,
      approval: { pending: false },
      recoveryNotice: null,
      sessionViewUnavailable: false,
      controlFrontend: null,
      analysisKernel: null,
      tutorial: null,
      measurements: {},
      measurementsByExperiment: {},
      measurementRetention: { measurementsTruncated: false },
      measurementRetentionByExperiment: {},
      instruments: { checkedAt: null, byId: {} },
      instrumentsByExperiment: {},
      viewBySession: {},
      screen: "welcome",
      history: [],
      welcomeSection: null,
    });
    void this.loadWelcome();
  };

  cancelCloseDialog = (): void => {
    this.set({ closeDialog: false });
  };

  /** Keep running: zero requests. Navigate Home while the Project and its
   * control ownership (and the global safety strip) stay fully alive. */
  keepRunningAndGoHome = (): void => {
    this.set({ closeDialog: false, screen: "welcome", history: [], welcomeSection: null });
    void this.loadWelcome();
  };

  showSettings = (): void => {
    this.set({ settingsSection: null });
    this.pushHistory("settings");
    void this.loadSettings();
  };

  showDiagnostics = (): void => {
    this.set({ settingsSection: "diagnostics" });
    this.pushHistory("settings");
    void this.loadSettings();
  };

  showWelcome = (): void => {
    this.goBack();
  };

  toggleSidebar = (): void => {
    this.set({ sidebarCollapsed: !this.state.sidebarCollapsed });
    this.persistPrefs();
  };

  // ---------- layout persistence ----------

  private persistPrefs(): void {
    this.prefs.save({
      splitRatio: this.state.splitRatio,
      rightCollapsed: this.state.rightCollapsed,
      sidebarCollapsed: this.state.sidebarCollapsed,
      windows: this.state.windows,
      analysisWarningSuppression: this.state.analysisWarningSuppression,
    });
  }

  isAnalysisWarningSuppressed(projectId: string, controlSessionId?: string): boolean {
    return (
      this.state.analysisWarningSuppression.projectIds.includes(projectId) ||
      Boolean(controlSessionId && this.state.analysisWarningSuppression.sessionIds.includes(controlSessionId))
    );
  }

  suppressAnalysisWarning(scope: "project" | "session", projectId: string, controlSessionId?: string): void {
    if (scope === "session" && !controlSessionId) return;
    const current = this.state.analysisWarningSuppression;
    this.set({
      analysisWarningSuppression:
        scope === "project"
          ? { ...current, projectIds: [...new Set([...current.projectIds, projectId])] }
          : { ...current, sessionIds: [...new Set([...current.sessionIds, controlSessionId!])] },
    });
    this.persistPrefs();
  }

  setSplitRatio = (ratio: number): void => {
    this.set({ splitRatio: ratio });
    this.persistPrefs();
  };

  /** Re-clamp windows into a new viewport (resize / zoom / display
   * change). Every window is clamped — including closed ones, which must
   * never reopen off-screen. Called by the App's resize effect; the store
   * itself owns no listeners, so nothing leaks across instances. */
  reclampWindows = (viewport: { width: number; height: number }): void => {
    const windows = { ...this.state.windows };
    let changed = false;
    for (const id of Object.keys(windows) as FloatingWindowId[]) {
      const clamped = clampWindowToViewport(windows[id], viewport);
      if (clamped !== windows[id]) {
        windows[id] = clamped;
        changed = true;
      }
    }
    if (changed) {
      this.set({ windows });
      this.persistPrefs();
    }
  };

  toggleRightCollapsed = (): void => {
    this.set({ rightCollapsed: !this.state.rightCollapsed });
    this.persistPrefs();
  };

  /** Single-panel mode for narrow windows (≤ ~900px): one pane at a time,
   * with an explicit switcher so nothing is ever unreachable. */
  setNarrowMode = (narrow: boolean): void => {
    if (this.state.narrowMode !== narrow) this.set({ narrowMode: narrow });
  };

  setNarrowTab = (tab: "agent" | "notebook" | "pm"): void => {
    this.set({ narrowTab: tab });
  };

  // ---------- floating windows ----------

  toggleWindow = (id: FloatingWindowId): void => {
    const window = this.state.windows[id];
    const opening = !window.open;
    const geometry =
      opening && typeof globalThis.window !== "undefined"
        ? clampWindowToViewport(window, {
            width: globalThis.window.innerWidth,
            height: globalThis.window.innerHeight,
          })
        : window;
    this.set({
      windows: { ...this.state.windows, [id]: { ...geometry, open: opening, minimized: false } },
    });
    this.persistPrefs();
  };

  closeWindow = (id: FloatingWindowId): void => {
    const window = this.state.windows[id];
    this.set({ windows: { ...this.state.windows, [id]: { ...window, open: false } } });
    this.persistPrefs();
  };

  minimizeWindow = (id: FloatingWindowId): void => {
    const window = this.state.windows[id];
    this.set({ windows: { ...this.state.windows, [id]: { ...window, minimized: !window.minimized } } });
    this.persistPrefs();
  };

  moveWindow = (id: FloatingWindowId, x: number, y: number): void => {
    const window = this.state.windows[id];
    this.set({ windows: { ...this.state.windows, [id]: { ...window, x, y } } });
    this.persistPrefs();
  };

  resizeWindow = (id: FloatingWindowId, width: number, height: number): void => {
    const window = this.state.windows[id];
    this.set({
      windows: { ...this.state.windows, [id]: { ...window, width: Math.max(280, width), height: Math.max(200, height) } },
    });
    this.persistPrefs();
  };

  // ---------- dashboard layout (Experiment-scoped) ----------

  syncDashboardReadbacks = (experimentId: string, cards: DashboardCard[]): void => {
    const project = this.state.project;
    if (!project || this.state.runtime?.controlExperimentId !== experimentId) return;
    const seen = new Set<string>();
    const readbacks = cards.flatMap((card) => {
      if (card.kind !== "reading" || !card.source.startsWith("instrument:")) return [];
      const [instrument, parameter] = card.source.slice("instrument:".length).split("#");
      if (!instrument || !parameter) return [];
      const key = `${instrument}\0${parameter}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ instrument, parameter }];
    });
    void this.client.call("dashboard.readbacks.set", {
      projectId: project.projectId,
      experimentId,
      readbacks,
    }).catch((error) => {
      this.pushToast("error", "Live Dashboard reading unavailable", describeError(error));
    });
  };

  loadDashboardLayout = async (experimentId: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const projectId = project.projectId;
    const sequence = (this.dashboardLoadSequence += 1);
    const editGeneration = this.dashboardEditGeneration;
    void this.loadDashboardTemplates();
    this.set({
      dashboard: {
        experimentId,
        name: "Default layout",
        cards: [],
        updatedAt: null,
        dirty: false,
        loading: true,
        saving: false,
      },
    });
    try {
      const { layout } = await this.client.call("dashboard.layout.get", {
        projectId,
        experimentId,
      });
      if (
        sequence !== this.dashboardLoadSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return;
      if (editGeneration !== this.dashboardEditGeneration) {
        this.set({ dashboard: { ...this.state.dashboard, loading: false } });
        return;
      }
      this.set({
        dashboard: {
          experimentId,
          name: layout?.name ?? "Default layout",
          cards: layout?.cards ?? [],
          templateName: layout?.templateName,
          updatedAt: layout?.updatedAt ?? null,
          dirty: false,
          loading: false,
          saving: false,
        },
      });
      this.syncDashboardReadbacks(experimentId, layout?.cards ?? []);
    } catch (error) {
      if (
        sequence !== this.dashboardLoadSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return;
      this.set({ dashboard: { ...this.state.dashboard, experimentId, loading: false } });
      this.pushToast("error", "Dashboard layout unavailable", describeError(error));
    }
  };

  loadDashboardTemplates = async (): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const projectId = project.projectId;
    const sequence = (this.dashboardTemplateLoadSequence += 1);
    this.set({ dashboardTemplatesLoading: true });
    try {
      const { templates } = await this.client.call("dashboard.template.list", { projectId });
      if (sequence !== this.dashboardTemplateLoadSequence || this.state.project?.projectId !== projectId) return;
      this.set({ dashboardTemplates: templates, dashboardTemplatesLoading: false });
    } catch (error) {
      if (sequence !== this.dashboardTemplateLoadSequence || this.state.project?.projectId !== projectId) return;
      this.set({ dashboardTemplatesLoading: false });
      this.pushToast("error", "Dashboard templates unavailable", describeError(error));
    }
  };

  applyDashboardTemplate = async (templateId: string): Promise<boolean> => {
    const project = this.state.project;
    const experimentId = this.state.dashboard.experimentId;
    if (!project || !experimentId || !templateId) return false;
    const projectId = project.projectId;
    const sequence = (this.dashboardTemplateApplySequence += 1);
    const editGeneration = this.dashboardEditGeneration;
    try {
      const { layout } = await this.client.call("dashboard.template.apply", {
        projectId,
        experimentId,
        templateId,
      });
      if (
        sequence !== this.dashboardTemplateApplySequence ||
        editGeneration !== this.dashboardEditGeneration ||
        this.state.project?.projectId !== projectId ||
        this.state.dashboard.experimentId !== experimentId
      ) return false;
      this.dashboardEditGeneration += 1;
      this.set({
        dashboard: {
          experimentId,
          name: layout.name,
          cards: layout.cards,
          templateName: layout.templateName,
          updatedAt: layout.updatedAt,
          dirty: false,
          loading: false,
          saving: false,
        },
      });
      this.syncDashboardReadbacks(experimentId, layout.cards);
      this.pushToast("success", "Dashboard template applied", layout.templateName ?? layout.name);
      return true;
    } catch (error) {
      if (sequence !== this.dashboardTemplateApplySequence) return false;
      this.pushToast("error", "Applying template failed", describeError(error));
      return false;
    }
  };

  saveDashboardTemplate = async (
    name: string,
    confirmOverwrite = false,
  ): Promise<"saved" | "overwrite-required" | "failed"> => {
    const project = this.state.project;
    const dashboard = this.state.dashboard;
    if (!project || !dashboard.experimentId || !name.trim()) return "failed";
    const projectId = project.projectId;
    try {
      const result = await this.client.call("dashboard.template.save", {
        projectId,
        name: name.trim(),
        cards: dashboard.cards,
        ...(confirmOverwrite ? { confirmOverwrite: true } : {}),
      });
      if (result.overwriteRequired) return "overwrite-required";
      if (!result.template) return "failed";
      if (this.state.project?.projectId === projectId) {
        this.set({
          dashboardTemplates: [
            result.template,
            ...this.state.dashboardTemplates.filter((template) => template.templateId !== result.template!.templateId),
          ],
        });
      }
      this.pushToast("success", confirmOverwrite ? "Dashboard template replaced" : "Dashboard template saved", result.template.name);
      return "saved";
    } catch (error) {
      this.pushToast("error", "Saving template failed", describeError(error));
      return "failed";
    }
  };

  saveDashboardLayout = async (name?: string): Promise<void> => {
    const project = this.state.project;
    const dashboard = this.state.dashboard;
    if (!project || !dashboard.experimentId) return;
    const projectId = project.projectId;
    const experimentId = dashboard.experimentId;
    const sequence = (this.dashboardSaveSequence += 1);
    const editGeneration = this.dashboardEditGeneration;
    this.set({ dashboard: { ...dashboard, saving: true } });
    try {
      const { layout } = await this.client.call("dashboard.layout.save", {
        projectId,
        experimentId,
        layout: {
          experimentId: dashboard.experimentId,
          name: name ?? dashboard.name,
          cards: dashboard.cards,
          templateName: dashboard.templateName,
          updatedAt: new Date().toISOString(),
        },
      });
      if (
        sequence !== this.dashboardSaveSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.dashboard.experimentId !== experimentId
      ) return;
      if (editGeneration !== this.dashboardEditGeneration) {
        this.set({
          dashboard: {
            ...this.state.dashboard,
            updatedAt: layout.updatedAt,
            dirty: true,
            saving: false,
          },
        });
        return;
      }
      this.set({
        dashboard: {
          ...dashboard,
          name: layout.name,
          cards: layout.cards,
          templateName: layout.templateName,
          updatedAt: layout.updatedAt,
          dirty: false,
          saving: false,
          loading: false,
        },
      });
      this.pushToast("success", "Dashboard layout saved", layout.name);
    } catch (error) {
      if (
        sequence !== this.dashboardSaveSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.dashboard.experimentId !== experimentId
      ) return;
      this.set({ dashboard: { ...this.state.dashboard, saving: false } });
      this.pushToast("error", "Saving layout failed", describeError(error));
    }
  };

  renameDashboardLayout = (name: string): void => {
    this.dashboardEditGeneration += 1;
    this.set({ dashboard: { ...this.state.dashboard, name, dirty: true } });
  };

  addDashboardCard = (kind: DashboardCard["kind"], title: string, source: string): void => {
    this.dashboardEditGeneration += 1;
    const dashboard = this.state.dashboard;
    const card: DashboardCard = {
      cardId: `card-${Date.now().toString(36)}-${dashboard.cards.length}`,
      kind,
      title,
      source,
      position: { x: 0, y: dashboard.cards.length, width: 1, height: 1 },
    };
    const cards = [...dashboard.cards, card];
    this.set({ dashboard: { ...dashboard, cards, dirty: true } });
    if (dashboard.experimentId) this.syncDashboardReadbacks(dashboard.experimentId, cards);
  };

  removeDashboardCard = (cardId: string): void => {
    this.dashboardEditGeneration += 1;
    const dashboard = this.state.dashboard;
    const cards = dashboard.cards.filter((card) => card.cardId !== cardId);
    this.set({ dashboard: { ...dashboard, cards, dirty: true } });
    if (dashboard.experimentId) this.syncDashboardReadbacks(dashboard.experimentId, cards);
  };

  // ---------- deep link (native notification click) ----------

  /** Select the Project/Experiment/Session a native or LaunchServices URL pointed at. */
  applyDeepLink = (target: DeepLinkTarget): void => {
    if (target.safeState === "invalid-link") {
      this.pendingDeepLink = null;
      this.showDeepLinkSafeState("invalid-link");
      return;
    }
    if (!this.bootstrapSettled) {
      this.pendingDeepLink = target;
      return;
    }
    const project = this.state.project;
    if (!project || (target.projectId && target.projectId !== project.projectId)) {
      this.showDeepLinkSafeState("not-found");
      return;
    }
    if (!target.experimentId) {
      if (target.sessionId) this.showDeepLinkSafeState("not-found");
      else this.set({ deepLinkSafeState: null, screen: "workspace" });
      return;
    }
    const experiment = project.experiments.find((candidate) => candidate.experimentId === target.experimentId);
    if (!experiment) {
      this.showDeepLinkSafeState("not-found");
      return;
    }
    const session = target.sessionId
      ? experiment.sessions.find((candidate) => candidate.sessionId === target.sessionId)
      : undefined;
    if (target.sessionId && !session) {
      this.showDeepLinkSafeState("not-found");
      return;
    }
    if (session) this.selectSession(experiment, session);
    else this.selectExperiment(experiment);
    this.set({ deepLinkSafeState: null, screen: "workspace" });
    // The renderer can be hidden while a background turn advances the durable
    // Tutorial journey. A notification click must therefore re-read authority
    // instead of relying on tutorial.updated having reached the webview.
    void this.refreshTutorial();
  };

  dismissDeepLinkSafeState = (): void => {
    this.set({ deepLinkSafeState: null, screen: this.state.project ? "workspace" : "welcome" });
  };

  private consumePendingDeepLink(): void {
    const target = this.pendingDeepLink;
    if (!target) return;
    this.pendingDeepLink = null;
    this.applyDeepLink(target);
  }

  private showDeepLinkSafeState(reason: "invalid-link" | "not-found"): void {
    this.set({ deepLinkSafeState: reason, screen: "welcome", history: [], welcomeSection: null });
  }

  // ---------- experiment lifecycle ----------

  createExperiment = async (input: { name: string; mainNotebook?: string; stationId?: string }): Promise<boolean> => (
    (await this.createExperimentRecord(input)) !== null
  );

  /**
   * S12 recovery: one researcher confirmation creates the new Experiment for
   * the corrected Station and starts its control Session. Nothing is created
   * without that confirmation.
   */
  createAndStartControlExperiment = async (
    input: { name: string; mainNotebook?: string; stationId: string },
    control: { confirmIdentityQueries: boolean; confirmSafetyProvider: boolean; manualSafetyEvidence: string },
  ): Promise<boolean> => {
    const experiment = await this.createExperimentRecord(input);
    if (!experiment) return false;
    this.set({ correctedStationRecovery: null, newExperimentRequest: null });
    await this.startExperiment(
      experiment,
      "control",
      undefined,
      false,
      control.confirmIdentityQueries,
      control.confirmSafetyProvider,
      control.manualSafetyEvidence,
    );
    return true;
  };

  /** Open the New Experiment flow with the corrected Station of a retired Experiment preselected. */
  openCorrectedStationExperiment = (experimentId: string): void => {
    const retirement = controlRetirement(this.state.safety, experimentId);
    if (!retirement || !this.state.project) return;
    if (!availableCorrectedStation(this.state.stations, retirement.recoveryStationId)) {
      this.pushToast("warning", "Corrected Station unavailable", CORRECTED_STATION_UNAVAILABLE_REASON);
      return;
    }
    const old = this.state.project.experiments.find((candidate) => candidate.experimentId === experimentId);
    this.set({
      screen: "workspace",
      newExperimentRequest: {
        stationId: retirement.recoveryStationId,
        startControl: true,
        ...(old ? { suggestedName: `${old.name} (corrected Station)` } : {}),
      },
    });
  };

  closeNewExperimentRequest = (): void => {
    if (this.state.newExperimentRequest) this.set({ newExperimentRequest: null });
  };

  dismissCorrectedStationRecovery = (): void => {
    this.set({ correctedStationRecovery: null });
  };

  private createExperimentRecord = async (
    input: { name: string; mainNotebook?: string; stationId?: string },
  ): Promise<DesktopExperimentSummary | null> => {
    const project = this.state.project;
    if (!project) return null;
    if (!input.stationId) {
      this.pushToast("warning", "Station required", "Choose a Station before creating the Experiment.");
      return null;
    }
    try {
      const { experiment } = await this.client.call("experiment.create", {
        projectId: project.projectId,
        name: input.name,
        mainNotebook: input.mainNotebook,
        stationId: input.stationId,
      });
      const updated = {
        ...project,
        experiments: [...project.experiments, experiment],
      };
      this.client.setSessionContext(null);
      this.set({
        ...this.viewFor(null),
        project: updated,
        selection: { experimentId: experiment.experimentId, sessionId: null },
        notebookTab: "notebook",
      });
      void this.loadDashboardLayout(experiment.experimentId);
      void this.loadNotebook(experiment.experimentId);
      this.pushToast("success", "Experiment created", experiment.name);
      return experiment;
    } catch (error) {
      this.pushToast("error", "Create Experiment failed", describeError(error));
      return null;
    }
  };

  startExperiment = async (
    experiment: DesktopExperimentSummary,
    kernelMode: "control" | "analysis",
    model?: string,
    confirmConcurrentAnalysis = false,
    confirmIdentityQueries = false,
    confirmSafetyProvider = false,
    manualSafetyEvidence = "",
    throwOnError = false,
  ): Promise<boolean> => {
    const project = this.state.project;
    if (!project) {
      if (throwOnError) throw new Error("The Project is no longer open.");
      return false;
    }
    if (this.state.experimentStart) {
      if (throwOnError) throw new Error("Another Experiment start is already in progress.");
      return false;
    }
    if (kernelMode === "control" && controlRetirement(this.state.safety, experiment.experimentId)) {
      this.pushToast("warning", "Start a new Experiment for control", RETIRED_CONTROL_REASON);
      if (throwOnError) throw new Error(RETIRED_CONTROL_REASON);
      return false;
    }
    if (kernelMode === "control" && this.state.runtime?.controlExperimentId) {
      this.pushToast(
        "warning",
        "Control already active",
        "Use Switch control to review affected tasks, stop safely, and then start the selected Experiment.",
      );
      if (throwOnError) throw new Error("Another Experiment still owns instrument control.");
      return false;
    }
    if (!model) await this.loadSettings();
    const effectiveModel = model ?? this.state.settings.defaultModel;
    if (!effectiveModel) {
      this.pushToast("warning", "Model configuration required", "Choose a default model in Settings before starting.");
      this.showSettings();
      if (throwOnError) throw new Error("No default model is configured for the recovered Session.");
      return false;
    }
    if (!model) {
      const separator = effectiveModel.indexOf("/");
      const provider = separator > 0 ? effectiveModel.slice(0, separator) : "";
      const modelId = separator > 0 ? effectiveModel.slice(separator + 1) : "";
      const providerReady = this.state.settings.providers.some(
        (candidate) => candidate.provider === provider && candidate.hasCredential,
      );
      const modelReady = this.state.settings.models.some(
        (candidate) => candidate.provider === provider && candidate.modelId === modelId,
      );
      if (this.state.settings.error || !providerReady || !modelReady) {
        this.pushToast(
          "warning",
          "Model setup required",
          "Set up and verify the selected model in Settings before starting instrument control.",
        );
        this.showSettings();
        if (throwOnError) throw new Error("The selected model credential is not ready for the recovered Session.");
        return false;
      }
    }
    if (kernelMode === "control") {
      this.pendingControlExperimentId = experiment.experimentId;
      this.pendingControlSessionId = null;
      const instrumentsByExperiment = {
        ...this.state.instrumentsByExperiment,
        [experiment.experimentId]: { checkedAt: null, byId: {} },
      };
      this.set({
        instruments: { checkedAt: null, byId: {} },
        instrumentsByExperiment,
      });
    } else {
      this.pendingAnalysisExperimentId = experiment.experimentId;
    }
    this.set({ experimentStart: { experimentId: experiment.experimentId, kernelMode } });
    try {
      const { session, runtime, experiment: authoritativeExperiment, harness } = await this.client.call("experiment.start", {
        projectId: project.projectId,
        experimentId: experiment.experimentId,
        kernelMode,
        model: effectiveModel,
        thinkingLevel: this.state.settings.thinkingLevel,
        ...(confirmConcurrentAnalysis ? { confirmConcurrentAnalysis: true } : {}),
        ...(confirmIdentityQueries ? { confirmIdentityQueries: true } : {}),
        ...(confirmSafetyProvider ? {
          confirmSafetyProvider: true,
          manualSafetyEvidence: manualSafetyEvidence.trim(),
        } : {}),
      });
      const currentProject = this.state.project;
      if (!currentProject || currentProject.projectId !== project.projectId) return false;
      const updated = {
        ...currentProject,
        experiments: currentProject.experiments.map((candidate) =>
          candidate.experimentId === experiment.experimentId
            ? authoritativeExperiment
            : candidate,
        ),
      };
      this.runtimeStatusSequence += 1;
      this.set({
        project: updated,
        runtime,
        selection: { experimentId: experiment.experimentId, sessionId: session.sessionId },
        notebookTab: "notebook",
        agentSessionId: session.sessionId,
        measurements: this.state.measurementsByExperiment[experiment.experimentId] ?? {},
        measurementRetention: this.state.measurementRetentionByExperiment[experiment.experimentId] ?? { measurementsTruncated: false },
        ...(kernelMode === "control"
          ? { instruments: this.state.instrumentsByExperiment[experiment.experimentId] ?? { checkedAt: null, byId: {} } }
          : {}),
      });
      this.client.setSessionContext(session.sessionId);
      const key = session.sessionId;
      const bucket = this.state.viewBySession[key] ?? emptySessionView();
      const attachedBucket: SessionViewState = {
        ...bucket,
        harness: bucket.harness ?? harness,
        agentError: null,
        agentUnavailable: false,
      };
      this.set({
        viewBySession: {
          ...this.state.viewBySession,
          [key]: { ...attachedBucket, hydrated: true, hydrating: false, hydrateError: null },
        },
        stream: attachedBucket.stream,
        harness: attachedBucket.harness,
        turnActive: attachedBucket.turnActive,
        agentError: null,
        agentUnavailable: false,
        sessionViewUnavailable: false,
      });
      if (this.state.tutorial?.experimentId === experiment.experimentId) {
        // The backend can emit tutorial.updated before the long-running start
        // response reaches this webview. Re-read the durable journey after the
        // Session context commits so a lost/early event cannot leave the guide
        // showing "created" beside an already-active control Session.
        await this.refreshTutorial();
      }
      void this.loadDashboardLayout(experiment.experimentId);
      return true;
    } catch (error) {
      this.pushToast("error", `Start ${kernelMode} failed`, describeError(error));
      // experiment.start is a multi-process transaction. Its backend rollback
      // may finish before this webview has seen the newly-created Session, so
      // an experiment.stopped event alone cannot safely clear a stale control
      // projection. Re-read the authoritative runtime after every failed start.
      try {
        await this.refreshRuntime();
      } catch (refreshError) {
        this.pushToast("error", "Runtime state resync failed", describeError(refreshError));
      }
      // A failed start never reaches control.ready, and the backend marks the
      // Session failed WITHOUT an experiment.stopped event — do not leave a
      // stale "waiting for attestation" notice behind.
      if (kernelMode === "control" && this.state.controlFrontend?.experimentId === experiment.experimentId) {
        this.set({ controlFrontend: null });
      }
      if (throwOnError) throw error;
      return false;
    } finally {
      const experimentStart = this.getState().experimentStart;
      if (
        experimentStart?.experimentId === experiment.experimentId
        && experimentStart.kernelMode === kernelMode
      ) {
        this.set({ experimentStart: null });
      }
      if (kernelMode === "control" && this.pendingControlExperimentId === experiment.experimentId) {
        this.pendingControlExperimentId = null;
        this.pendingControlSessionId = null;
      }
      if (kernelMode === "analysis" && this.pendingAnalysisExperimentId === experiment.experimentId) {
        this.pendingAnalysisExperimentId = null;
      }
    }
  };

  previewStop = async (experimentId: string) => {
    const project = this.state.project;
    if (!project || this.state.runtime?.controlExperimentId !== experimentId) {
      this.pushToast("warning", "Control owner changed", "Refresh the stop preview for the current control Experiment.");
      return null;
    }
    try {
      const preview = await this.client.call("experiment.stop.preview", { projectId: project.projectId, experimentId });
      if (this.state.runtime?.controlExperimentId !== experimentId) {
        this.pushToast("warning", "Control owner changed", "The preview is stale; no stop request was sent.");
        return null;
      }
      return preview;
    } catch (error) {
      this.pushToast("error", "Stop preview failed", describeError(error));
      return null;
    }
  };

  stopExperiment = async (experimentId: string, preserveDeclaredState?: boolean): Promise<boolean> => {
    const project = this.state.project;
    if (!project || this.state.stopInFlight) return false;
    if (this.state.runtime?.controlExperimentId !== experimentId) {
      this.pushToast("warning", "Control owner changed", "The stale confirmation was cancelled; no stop request was sent.");
      return false;
    }
    this.set({ stopInFlight: true });
    try {
      const { session, runtime, finalReadbacks } = await this.client.call("experiment.stop", {
        projectId: project.projectId,
        experimentId,
        ...(preserveDeclaredState !== undefined ? { preserveDeclaredState } : {}),
      });
      this.applySessionStatus(experimentId, session);
      this.runtimeStatusSequence += 1;
      this.set({ runtime });
      this.pushToast("info", "Experiment stopped", `Final readbacks: ${JSON.stringify(finalReadbacks)}`);
      return true;
    } catch (error) {
      this.pushToast("error", "Stop failed", describeError(error));
      return false;
    } finally {
      this.set({ stopInFlight: false });
    }
  };

  emergencyStop = async (experimentId: string, reason?: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    if (this.state.runtime?.controlExperimentId !== experimentId) {
      this.pushToast("warning", "Control owner changed", "The stale Emergency Stop confirmation was cancelled.");
      return;
    }
    try {
      const result = await this.client.call("experiment.emergencyStop", {
        projectId: project.projectId,
        experimentId,
        ...(reason ? { reason } : {}),
      });
      this.applySessionStatus(experimentId, result.session);
      this.runtimeStatusSequence += 1;
      this.set({ runtime: result.runtime });
      this.pushToast(
        result.safetyLock ? "error" : "warning",
        "Emergency Stop executed",
        result.safetyLock
          ? "Safety state unknown — hardware writes blocked until reconciliation."
          : `Final readbacks: ${JSON.stringify(result.finalReadbacks)}`,
      );
      await this.loadSafety();
    } catch (error) {
      this.pushToast("error", "Emergency Stop failed", describeError(error));
    }
  };

  // ---------- safety ----------

  loadSafety = async (): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    try {
      const { safety } = await this.client.call("safety.status", { projectId: project.projectId });
      this.set({ safety });
    } catch (error) {
      this.pushToast("error", "Safety status unavailable", describeError(error));
    }
  };

  resolveSafety = async (recoveryStationId?: string, manualSafetyEvidence?: string): Promise<void> => {
    const project = this.state.project;
    const selectedExperiment = project?.experiments.find(
      (candidate) => candidate.experimentId === this.state.selection.experimentId,
    );
    const legacyCandidates = project?.experiments.filter((candidate) => (
      Boolean(candidate.stationSnapshotId)
      && candidate.sessions.some((session) => ["failed", "interrupted", "stopped"].includes(session.status))
    )) ?? [];
    const experimentId = this.state.runtime?.controlExperimentId
      ?? this.state.safety?.lastFailure?.experimentId
      ?? this.state.recoveryNotice?.experimentId
      ?? (selectedExperiment?.stationSnapshotId ? selectedExperiment.experimentId : null)
      ?? (legacyCandidates.length === 1 ? legacyCandidates[0]!.experimentId : null);
    if (!project || !experimentId) {
      this.pushToast("warning", "Nothing to reconcile", "No active control Experiment owns the instruments.");
      return;
    }
    const failedSessionId = this.state.recoveryNotice?.experimentId === experimentId
      ? this.state.recoveryNotice.sessionId
      : this.state.runtime?.controlExperimentId === experimentId
        ? this.state.runtime.controlSessionId
        : undefined;
    const tutorialRequiresExplicitResume = this.state.tutorial?.experimentId === experimentId
      && this.state.tutorial.phase !== "completed"
      && this.state.tutorial.phase !== "failed";
    try {
      const { safety, runtime, verificationReadbacks } = await this.client.call("safety.resolve", {
        projectId: project.projectId,
        experimentId,
        confirmVerifiedRecovery: true,
        ...(recoveryStationId ? { recoveryStationId } : {}),
        ...(recoveryStationId && manualSafetyEvidence ? {
          confirmSafetyProvider: true,
          manualSafetyEvidence: manualSafetyEvidence.trim(),
        } : {}),
      });
      this.runtimeStatusSequence += 1;
      this.set({ safety, runtime, recoveryNotice: restoredRuntimeRecoveryNotice(runtime), controlFrontend: null });
      // Recovery order: a corrected Station never resumes the old Experiment,
      // a Tutorial is resumed by hand from its own button, everything else
      // resumes automatically.
      if (recoveryStationId) {
        // The old Experiment is now retired from control (backend-enforced);
        // the banner offers the new Experiment with the corrected Station.
        this.set({ correctedStationRecovery: { experimentId, recoveryStationId } });
        this.pushToast(
          "success",
          "Station safe; use the corrected Station",
          `Fresh readbacks from the corrected Station revision verified every declared safe target. The failed Experiment keeps its immutable history and is not resumed; use “Start a new Experiment with the corrected Station” to continue. ${JSON.stringify(verificationReadbacks)}`,
        );
        return;
      }
      if (tutorialRequiresExplicitResume) {
        this.pushToast(
          "success",
          "Station safe; Tutorial ready to resume",
          `Fresh readbacks verified. Use Resume Tutorial Session to preserve its evidence lineage. ${JSON.stringify(verificationReadbacks)}`,
        );
        return;
      }
      const resumed = await this.resumeRecoverySession(experimentId, failedSessionId);
      this.pushToast(
        resumed ? "success" : "warning",
        resumed ? "Station safe; Session recovered" : "Station safe; failed run ended",
        resumed
          ? `Fresh readbacks verified and a new control runtime is attached to the same Agent context and Notebook. ${JSON.stringify(verificationReadbacks)}`
          : `Fresh readbacks verified. Select the failed Session and use Continue Session to keep its context. ${JSON.stringify(verificationReadbacks)}`,
      );
    } catch (error) {
      this.pushToast("error", "Reconcile failed", describeError(error));
    }
  };

  // ---------- runtime recovery ----------

  focusNativeStop = (): boolean => this.client.focusNativeStop();

  hasNativeSafetyChrome = (): boolean => this.client.hasNativeSafetyChrome;

  recoverRuntime = async (): Promise<void> => {
    const project = this.state.project;
    const notice = this.state.recoveryNotice;
    if (!project) return;
    if (!notice) {
      this.pushToast(
        "info",
        "Recovery already resolved",
        "The failed runtime is no longer active. Current Project state is shown below.",
      );
      return;
    }
    if (notice.recovering || !notice.recoverable) return;
    if (this.state.safety?.safetyLock || this.state.runtime?.safetyLock) {
      this.pushToast(
        "warning",
        "Verify Station safe state first",
        "Recovery cannot start while hardware state is unknown. Use the safety check above; a successful check ends the failed run without replay.",
      );
      return;
    }
    this.set({ recoveryNotice: { ...notice, recovering: true, error: undefined } });
    let runtimeBeforeRecovery: DesktopRuntimeStatus | null = null;
    try {
      const { runtime: currentRuntime } = await this.client.call("runtime.status", {
        projectId: project.projectId,
      });
      runtimeBeforeRecovery = currentRuntime;
      this.runtimeStatusSequence += 1;
      this.set({ runtime: currentRuntime });
      const experimentId = currentRuntime.controlExperimentId;
      if (!experimentId || experimentId !== notice.experimentId) {
        if (!experimentId) {
          await this.resumeEndedRecovery(notice);
          return;
        }
        this.set({ recoveryNotice: null });
        this.pushToast(
          "info",
          "The previous run has ended",
          "Instrument control has moved to another Experiment. The old recovery action was removed.",
        );
        return;
      }
      const { runtime } = await this.client.call("runtime.recover", {
        projectId: project.projectId,
        experimentId,
        component: notice.component,
      });
      const recoveryEventAlreadyReported = this.state.recoveryNotice?.experimentId !== notice.experimentId;
      this.set({ runtime, recoveryNotice: null });
      if (!recoveryEventAlreadyReported) {
        this.pushToast(
          "success",
          "Runtime recovered",
          "The Station check passed and the control Session is ready. No measurement or hardware action was replayed.",
        );
      }
    } catch (error) {
      let message = describeError(error);
      try {
        const { runtime } = await this.client.call("runtime.status", { projectId: project.projectId });
        this.runtimeStatusSequence += 1;
        this.set({ runtime });
        if (!runtime.controlExperimentId) {
          await this.resumeEndedRecovery(notice);
          return;
        }
        if (runtime.controlExperimentId !== notice.experimentId) {
          this.set({ recoveryNotice: null });
          this.pushToast(
            "info",
            "The previous run has ended",
            "Instrument control has moved to another Experiment. The old recovery action was removed.",
          );
          return;
        }
        if (!restoredRuntimeRecoveryNotice(runtime)) {
          const recoveryEventAlreadyReported = this.state.recoveryNotice?.experimentId !== notice.experimentId;
          const runtimeBecameReady = runtimeBeforeRecovery !== null
            && restoredRuntimeRecoveryNotice(runtimeBeforeRecovery) !== null;
          if (recoveryEventAlreadyReported || runtimeBecameReady) {
            this.set({ recoveryNotice: null });
            if (!recoveryEventAlreadyReported) {
              this.pushToast(
                "success",
                "Runtime recovered",
                "Current runtime status confirms the Station, control kernel, InstrMCP, and Agent are ready. No measurement or hardware action was replayed.",
              );
            }
            return;
          }
        }
      } catch (statusError) {
        const statusMessage = describeError(statusError);
        message = statusMessage === message
          ? message
          : `${message} Current runtime status could not be confirmed: ${statusMessage}`;
      }
      const current = this.state.recoveryNotice;
      if (current && current.experimentId === notice.experimentId) {
        this.set({ recoveryNotice: { ...current, recovering: false, error: message } });
      }
      this.pushToast("error", "Recovery failed", message);
    } finally {
      const current = this.state.recoveryNotice;
      if (current?.recovering && current.experimentId === notice.experimentId) {
        this.set({ recoveryNotice: { ...current, recovering: false } });
      }
    }
  };

  private async resumeEndedRecovery(notice: NonNullable<DesktopState["recoveryNotice"]>): Promise<void> {
    const resumed = await this.resumeRecoverySession(notice.experimentId, notice.sessionId);
    if (!resumed) {
      throw new Error(
        "The failed run ended, but its Session could not be restarted. The preserved Session is selected below; use Continue Session to retry.",
      );
    }
    this.set({ recoveryNotice: null });
    this.pushToast(
      "success",
      "Runtime recovered",
      "A fresh control kernel, InstrMCP connection, and Agent are attached to the same conversation and Notebook.",
    );
  }

  private findRecoverySession(
    experimentId: string,
    sessionId?: string,
  ): { experiment: DesktopExperimentSummary; session: DesktopSessionSummary } | null {
    const experiment = this.state.project?.experiments.find(
      (candidate) => candidate.experimentId === experimentId,
    );
    if (!experiment) return null;
    const session = (sessionId
      ? experiment.sessions.find((candidate) => candidate.sessionId === sessionId)
      : undefined)
      ?? [...experiment.sessions].reverse().find(
        (candidate) => candidate.kernelMode === "control" && Boolean(candidate.qdevbotSessionRef),
      );
    return session?.qdevbotSessionRef ? { experiment, session } : null;
  }

  private async resumeRecoverySession(experimentId: string, sessionId?: string): Promise<boolean> {
    const target = this.findRecoverySession(experimentId, sessionId);
    if (target) {
      await this.hydrateSessionView(target.experiment, target.session);
      const historyError = this.state.viewBySession[target.session.sessionId]?.hydrateError;
      if (!historyError || !isMissingPersistentSessionHistoryMessage(historyError)) {
        this.selectSession(target.experiment, target.session);
        return await this.resumeSession(target.experiment, target.session, false, true, false);
      }
    }
    const experiment = this.state.project?.experiments.find(
      (candidate) => candidate.experimentId === experimentId,
    );
    if (!experiment) return false;
    return await this.startExperiment(experiment, "control", undefined, false, true, false, "", true);
  }

  // ---------- audit & data ----------

  loadAudit = async (experimentId: string, options: { append?: boolean } = {}): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const sequence = (this.auditLoadSequence += 1);
    const append = options.append === true && this.state.audit.experimentId === experimentId;
    const after = append ? this.state.audit.next : undefined;
    this.set({
      audit: append
        ? { ...this.state.audit, loading: true, error: null }
        : { experimentId, entries: [], loading: true, error: null },
    });
    try {
      const { entries, next } = await this.client.call("audit.list", {
        projectId: project.projectId,
        experimentId,
        ...(after ? { after } : {}),
        limit: 50,
      });
      if (sequence !== this.auditLoadSequence || this.state.audit.experimentId !== experimentId) return;
      const combined = append ? [...this.state.audit.entries, ...entries] : [...entries, ...this.state.audit.entries];
      const seen = new Set<string>();
      this.set({
        audit: {
          experimentId,
          entries: combined.filter((entry) => !seen.has(entry.auditId) && Boolean(seen.add(entry.auditId))),
          loading: false,
          error: null,
          next,
        },
      });
    } catch (error) {
      if (sequence !== this.auditLoadSequence || this.state.audit.experimentId !== experimentId) return;
      this.set({ audit: { ...this.state.audit, loading: false, error: describeError(error) } });
    }
  };

  loadRawLogs = async (experimentId: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const projectId = project.projectId;
    const sequence = (this.rawLogLoadSequence += 1);
    this.set({
      rawLogs: { experimentId, logs: [], selectedSource: null, records: [], loading: true, error: null },
    });
    try {
      const { logs } = await this.client.call("rawLog.list", { projectId, experimentId });
      if (
        sequence !== this.rawLogLoadSequence
        || this.state.project?.projectId !== projectId
        || this.state.selection.experimentId !== experimentId
      ) return;
      this.set({ rawLogs: { experimentId, logs, selectedSource: null, records: [], loading: false, error: null } });
    } catch (error) {
      if (
        sequence !== this.rawLogLoadSequence
        || this.state.project?.projectId !== projectId
        || this.state.selection.experimentId !== experimentId
      ) return;
      this.set({ rawLogs: { experimentId, logs: [], selectedSource: null, records: [], loading: false, error: describeError(error) } });
    }
  };

  loadRawLog = async (experimentId: string, source: DesktopRawLogSource, options: { append?: boolean } = {}): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const projectId = project.projectId;
    const append = options.append === true
      && this.state.rawLogs.experimentId === experimentId
      && this.state.rawLogs.selectedSource === source;
    const after = append ? this.state.rawLogs.next : undefined;
    const sequence = (this.rawLogLoadSequence += 1);
    this.set({
      rawLogs: append
        ? { ...this.state.rawLogs, loading: true, error: null }
        : { ...this.state.rawLogs, experimentId, selectedSource: source, records: [], loading: true, error: null, next: undefined },
    });
    try {
      const { records, next } = await this.client.call("rawLog.read", {
        projectId,
        experimentId,
        source,
        ...(after ? { after } : {}),
        limit: 100,
      });
      if (
        sequence !== this.rawLogLoadSequence
        || this.state.project?.projectId !== projectId
        || this.state.selection.experimentId !== experimentId
        || this.state.rawLogs.selectedSource !== source
      ) return;
      const combined = append ? [...this.state.rawLogs.records, ...records] : records;
      const seen = new Set<string>();
      this.set({
        rawLogs: {
          ...this.state.rawLogs,
          records: combined.filter((record) => !seen.has(record.recordId) && Boolean(seen.add(record.recordId))),
          loading: false,
          error: null,
          next,
        },
      });
    } catch (error) {
      if (
        sequence !== this.rawLogLoadSequence
        || this.state.project?.projectId !== projectId
        || this.state.selection.experimentId !== experimentId
        || this.state.rawLogs.selectedSource !== source
      ) return;
      this.set({ rawLogs: { ...this.state.rawLogs, loading: false, error: describeError(error) } });
    }
  };

  loadProvenance = async (experimentId: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const projectId = project.projectId;
    const sequence = (this.provenanceLoadSequence += 1);
    this.set({ provenance: { experimentId, entries: [], loading: true, error: null } });
    try {
      const { entries } = await this.client.call("data.provenance.list", { projectId, experimentId });
      if (
        sequence !== this.provenanceLoadSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return;
      this.set({ provenance: { experimentId, entries, loading: false, error: null } });
    } catch (error) {
      if (
        sequence !== this.provenanceLoadSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return;
      this.set({ provenance: { experimentId, entries: [], loading: false, error: describeError(error) } });
    }
  };

  setExternalDataSource = (sourcePath: string): void => {
    this.set({ externalData: { ...this.state.externalData, sourcePath, error: null } });
  };

  discoverExternalData = async (): Promise<boolean> => {
    const project = this.state.project;
    const experimentId = this.state.selection.experimentId;
    const sourcePath = this.state.externalData.sourcePath.trim();
    if (!project || !experimentId || !sourcePath) return false;
    const projectId = project.projectId;
    const sessionId = this.state.selection.sessionId;
    const sequence = (this.externalDataSequence += 1);
    this.provenanceLoadSequence += 1;
    this.set({ externalData: { ...this.state.externalData, loading: true, error: null, preview: null } });
    try {
      const { provenance, sourceType } = await this.client.call("data.external.discover", {
        projectId,
        experimentId,
        ...(sessionId ? { sessionId } : {}),
        sourcePath,
      });
      if (
        sequence !== this.externalDataSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      this.set({
        externalData: { ...this.state.externalData, loading: false, sourceType, error: null },
        provenance: {
          experimentId,
          entries: [...this.state.provenance.entries, provenance],
          loading: false,
          error: null,
        },
      });
      return true;
    } catch (error) {
      if (
        sequence !== this.externalDataSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      this.set({ externalData: { ...this.state.externalData, loading: false, error: describeError(error) } });
      return false;
    }
  };

  readExternalData = async (): Promise<boolean> => {
    const project = this.state.project;
    const experimentId = this.state.selection.experimentId;
    const sourcePath = this.state.externalData.sourcePath.trim();
    if (!project || !experimentId || !sourcePath) return false;
    const projectId = project.projectId;
    const sessionId = this.state.selection.sessionId;
    const sequence = (this.externalDataSequence += 1);
    this.provenanceLoadSequence += 1;
    this.set({ externalData: { ...this.state.externalData, loading: true, error: null } });
    try {
      const { file, provenance } = await this.client.call("data.external.read", {
        projectId,
        experimentId,
        ...(sessionId ? { sessionId } : {}),
        sourcePath,
      });
      if (
        sequence !== this.externalDataSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      this.set({
        externalData: { ...this.state.externalData, loading: false, preview: file, sourceType: "file", error: null },
        provenance: {
          experimentId,
          entries: [...this.state.provenance.entries, provenance],
          loading: false,
          error: null,
        },
      });
      return true;
    } catch (error) {
      if (
        sequence !== this.externalDataSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      this.set({ externalData: { ...this.state.externalData, loading: false, error: describeError(error) } });
      return false;
    }
  };

  copyExternalData = async (destinationKind: "data" | "artifacts"): Promise<boolean> => {
    const project = this.state.project;
    const experimentId = this.state.selection.experimentId;
    const sourcePath = this.state.externalData.sourcePath.trim();
    if (!project || !experimentId || !sourcePath) return false;
    const projectId = project.projectId;
    const sessionId = this.state.selection.sessionId;
    const sequence = (this.externalDataSequence += 1);
    this.provenanceLoadSequence += 1;
    this.set({ externalData: { ...this.state.externalData, loading: true, error: null } });
    try {
      const { provenance } = await this.client.call("data.external.copy", {
        projectId,
        experimentId,
        ...(sessionId ? { sessionId } : {}),
        sourcePath,
        destinationKind,
      });
      if (
        sequence !== this.externalDataSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      this.set({
        externalData: { ...this.state.externalData, loading: false, error: null },
        provenance: {
          experimentId,
          entries: [...this.state.provenance.entries, provenance],
          loading: false,
          error: null,
        },
      });
      this.pushToast("success", "External data copied", provenance.destinationPath ?? sourcePath);
      return true;
    } catch (error) {
      if (
        sequence !== this.externalDataSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      this.set({ externalData: { ...this.state.externalData, loading: false, error: describeError(error) } });
      return false;
    }
  };

  recordProjectOutput = async (
    sourceKind: "measureit" | "qdevbot" | "instrmcp",
    relativePath: string,
  ): Promise<boolean> => {
    const project = this.state.project;
    const experimentId = this.state.selection.experimentId;
    if (!project || !experimentId || !relativePath.trim()) return false;
    const projectId = project.projectId;
    const sessionId = this.state.selection.sessionId;
    this.provenanceLoadSequence += 1;
    try {
      const { provenance } = await this.client.call("data.output.record", {
        projectId,
        experimentId,
        ...(sessionId ? { sessionId } : {}),
        sourceKind,
        relativePath: relativePath.trim(),
      });
      if (
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      this.set({
        provenance: {
          experimentId,
          entries: [...this.state.provenance.entries, provenance],
          loading: false,
          error: null,
        },
      });
      return true;
    } catch (error) {
      if (
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      this.pushToast("error", "Recording output failed", describeError(error));
      return false;
    }
  };

  // ---------- notebook & files ----------

  loadNotebook = async (
    experimentId: string,
    options: { flushFrontend?: boolean } = {},
  ): Promise<boolean> => {
    const pendingFlush = this.notebookFrontendFlush;
    if (pendingFlush) {
      const flushed = await pendingFlush.promise;
      if (pendingFlush.experimentId === experimentId) return flushed;
      if (this.state.selection.experimentId !== experimentId) return false;
    }
    if (options.flushFrontend) {
      const promise = this.performNotebookLoad(experimentId, true);
      this.notebookFrontendFlush = { experimentId, promise };
      try {
        return await promise;
      } finally {
        if (this.notebookFrontendFlush?.promise === promise) this.notebookFrontendFlush = null;
      }
    }
    return this.performNotebookLoad(experimentId, false);
  };

  private async performNotebookLoad(experimentId: string, flushFrontend: boolean): Promise<boolean> {
    const project = this.state.project;
    if (!project) return false;
    const projectId = project.projectId;
    const expectedPath = project.experiments.find((experiment) => experiment.experimentId === experimentId)?.mainNotebook;
    const keepCurrent = expectedPath !== undefined && this.state.notebook?.path === expectedPath;
    const sequence = (this.notebookLoadSequence += 1);
    this.set({ notebookLoading: true, ...(keepCurrent ? {} : { notebook: null }) });
    try {
      if (flushFrontend) {
        await this.client.call("notebook.flush", { projectId, experimentId });
      }
      const { notebook } = await this.client.call("notebook.summary", {
        projectId,
        experimentId,
      });
      if (
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      // A newer same-Experiment refresh owns the visible summary, but it does
      // not invalidate a frontend flush that already completed successfully.
      if (sequence === this.notebookLoadSequence) {
        this.set({ notebook, notebookLoading: false });
      }
      return true;
    } catch (error) {
      if (
        sequence !== this.notebookLoadSequence ||
        this.state.project?.projectId !== projectId ||
        this.state.selection.experimentId !== experimentId
      ) return false;
      this.set({ notebookLoading: false, ...(keepCurrent ? {} : { notebook: null }) });
      this.pushToast(
        "error",
        flushFrontend ? "Notebook synchronization failed" : "Notebook summary unavailable",
        describeError(error),
      );
      return false;
    }
  }

  loadFiles = async (relativePath?: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    this.set({ filesLoading: true });
    try {
      const { entries } = await this.client.call("project.files.list", {
        projectId: project.projectId,
        ...(relativePath ? { relativePath } : {}),
      });
      this.set({ files: entries, filesLoading: false });
    } catch (error) {
      this.set({ filesLoading: false });
      this.pushToast("error", "File list unavailable", describeError(error));
    }
  };

  /** List one Project directory without replacing the Files tab's shared state. */
  listProjectDirectory = async (
    relativePath: string,
  ): Promise<DesktopResponsePayloads["project.files.list"]["entries"]> => {
    const project = this.state.project;
    if (!project) return [];
    const { entries } = await this.client.call("project.files.list", {
      projectId: project.projectId,
      relativePath,
    });
    return entries;
  };

  /** Read a Project file for preview (contract project.files.read). */
  readProjectFile = async (
    relativePath: string,
  ): Promise<DesktopResponsePayloads["project.files.read"]["file"] | null> => {
    const project = this.state.project;
    if (!project) return null;
    try {
      const { file } = await this.client.call("project.files.read", {
        projectId: project.projectId,
        relativePath,
      });
      return file;
    } catch (error) {
      this.pushToast("error", "Cannot read file", describeError(error));
      return null;
    }
  };

  // ---------- runtime setup (managed runtime + environments) ----------

  loadRuntimeSetup = async (): Promise<void> => {
    this.set({ runtimeSetup: { ...this.state.runtimeSetup, loading: true, error: null } });
    try {
      const [{ runtime }, { environments }] = await Promise.all([
        this.client.call("runtime.managed.status", {}),
        this.client.call("runtime.environment.list", {}),
      ]);
      this.set({ runtimeSetup: { ...this.state.runtimeSetup, managed: runtime, environments, loading: false } });
    } catch (error) {
      this.set({ runtimeSetup: { ...this.state.runtimeSetup, loading: false, error: describeError(error) } });
    }
  };

  /** Install (or repair) the managed runtime. Repair always carries the
   * explicit confirmation; the backend refuses without it. */
  installManagedRuntime = async (options: { repair: boolean; confirmRepair?: boolean }): Promise<boolean> => {
    const previousState = this.state.runtimeSetup.managed?.state;
    this.set({ runtimeSetup: { ...this.state.runtimeSetup, installing: true, error: null } });
    try {
      const { runtime, environment } = await this.client.call("runtime.managed.install", {
        ...(options.repair ? { repair: true } : {}),
        ...(options.confirmRepair ? { confirmRepair: true } : {}),
      });
      this.set({
        runtimeSetup: {
          ...this.state.runtimeSetup,
          managed: runtime,
          installing: false,
          environments: this.state.runtimeSetup.environments.map((env) =>
            env.kind === "managed" ? environment : { ...env, selected: false },
          ),
        },
      });
      const title = options.repair
        ? "Runtime repaired"
        : previousState === "update-available" ? "Runtime updated" : "Runtime installed";
      this.pushToast("success", title, runtime.runtimeId ?? runtime.managedPath);
      return true;
    } catch (error) {
      this.set({ runtimeSetup: { ...this.state.runtimeSetup, installing: false, error: describeError(error) } });
      return false;
    }
  };

  selectEnvironment = async (kind: "managed" | "conda" | "venv", path: string): Promise<boolean> => {
    try {
      const { environment } = await this.client.call("runtime.environment.select", { kind, path });
      this.set({
        runtimeSetup: {
          ...this.state.runtimeSetup,
          environments: this.state.runtimeSetup.environments.map((env) => ({
            ...env,
            selected: env.kind === environment.kind && env.path === environment.path,
          })),
          error: null,
        },
      });
      this.pushToast("success", "Environment selected", environment.path);
      return true;
    } catch (error) {
      // The refusal reason (e.g. active Project runtime) is shown, not hidden.
      this.set({ runtimeSetup: { ...this.state.runtimeSetup, error: describeError(error) } });
      return false;
    }
  };

  probeEnvironment = async (kind: "conda" | "venv", path: string): Promise<boolean> => {
    try {
      const { environment } = await this.client.call("runtime.environment.probe", { kind, path });
      const environments = this.state.runtimeSetup.environments.filter((candidate) => (
        candidate.kind !== environment.kind || candidate.path !== environment.path
      ));
      this.set({
        runtimeSetup: {
          ...this.state.runtimeSetup,
          environments: [...environments, environment],
          error: environment.status === "ready" ? null : environment.issues.join(" "),
        },
      });
      return environment.status === "ready";
    } catch (error) {
      this.set({ runtimeSetup: { ...this.state.runtimeSetup, error: describeError(error) } });
      return false;
    }
  };

  /** Prepare the default isolated runtime on a clean profile. An advanced
   * user's explicit ready Conda/venv selection remains authoritative. */
  private async ensureRuntimeReady(): Promise<void> {
    const [{ runtime }, { environments }] = await Promise.all([
      this.client.call("runtime.managed.status", {}),
      this.client.call("runtime.environment.list", {}),
    ]);
    this.set({ runtimeSetup: { ...this.state.runtimeSetup, managed: runtime, environments, loading: false, error: null } });

    const selected = environments.find((environment) => environment.selected);
    if (selected && selected.kind !== "managed") {
      if (selected.status !== "ready") {
        throw new Error(`The selected Desktop runtime is not ready: ${selected.issues.join(" ")}`);
      }
      return;
    }

    if (runtime.state === "not-installed" || runtime.state === "update-available") {
      if (await this.installManagedRuntime({ repair: false })) return;
      throw new Error(this.state.runtimeSetup.error ?? "The managed Desktop runtime could not be installed.");
    }
    if (runtime.state === "ready" && selected) {
      if (selected.status !== "ready") {
        throw new Error(`The selected Desktop runtime is not ready: ${selected.issues.join(" ")}`);
      }
      return;
    }
    if (runtime.state === "ready") {
      if (await this.selectEnvironment("managed", runtime.managedPath)) return;
      throw new Error(this.state.runtimeSetup.error ?? "The managed Desktop runtime could not be selected.");
    }
    const detail = runtime.issues.join(" ") || "The packaged runtime is unavailable.";
    throw new Error(`${detail} Open Settings → Runtime setup for repair details.`);
  }

  discoverResources = async (explicitTcp?: { host: string; port: number }): Promise<void> => {
    const sequence = ++this.resourceDiscoverySequence;
    this.set({ discovery: { result: null, loading: true, identities: {}, confirming: null } });
    try {
      const { discovery } = await this.client.call("station.resource.discover", explicitTcp ? { explicitTcp } : {});
      if (sequence !== this.resourceDiscoverySequence) return;
      this.set({ discovery: { result: discovery, loading: false, identities: {}, confirming: null } });
    } catch (error) {
      if (sequence !== this.resourceDiscoverySequence) return;
      this.set({ discovery: { result: null, loading: false, identities: {}, confirming: null } });
      this.pushToast("error", "Resource discovery failed", describeError(error));
    }
  };

  /** Per-resource, individually confirmed fixed *IDN? query. */
  confirmIdentityQuery = async (resourceId: string): Promise<void> => {
    const discovery = this.state.discovery.result;
    if (!discovery) return;
    const sequence = this.resourceDiscoverySequence;
    this.set({ discovery: { ...this.state.discovery, confirming: resourceId } });
    try {
      const result = await this.client.call("station.resource.identityQuery", {
        discoveryId: discovery.discoveryId,
        resourceId,
        confirmed: true,
      });
      if (
        sequence !== this.resourceDiscoverySequence ||
        this.state.discovery.result?.discoveryId !== discovery.discoveryId
      ) return;
      this.set({
        discovery: {
          ...this.state.discovery,
          confirming: null,
          identities: {
            ...this.state.discovery.identities,
            [resourceId]: { identity: result.identity, operationId: result.operationId },
          },
        },
      });
    } catch (error) {
      if (
        sequence !== this.resourceDiscoverySequence ||
        this.state.discovery.result?.discoveryId !== discovery.discoveryId
      ) return;
      this.set({ discovery: { ...this.state.discovery, confirming: null } });
      this.pushToast("error", "Identity query failed", describeError(error));
    }
  };

  dismissExitRequest = (): void => {
    // Cancel: zero requests — the Session keeps running.
    this.set({ exitRequested: null });
  };

  stopAnalysisSession = async (
    experiment: DesktopExperimentSummary,
    session: DesktopSessionSummary,
  ): Promise<boolean> => {
    const project = this.state.project;
    const currentExperiment = project?.experiments.find(
      (candidate) => candidate.experimentId === experiment.experimentId,
    );
    const currentSession = currentExperiment?.sessions.find(
      (candidate) => candidate.sessionId === session.sessionId,
    );
    if (!project || !currentExperiment || currentSession?.kernelMode !== "analysis" || currentSession.status !== "running") {
      this.pushToast(
        "warning",
        "Analysis already stopped",
        "This analysis Session is no longer running; no stop request was sent.",
      );
      return false;
    }

    this.selectSession(currentExperiment, currentSession);
    try {
      const result = await this.client.call("session.stop", {
        projectId: project.projectId,
        experimentId: currentExperiment.experimentId,
        sessionId: currentSession.sessionId,
        source: "user",
      });
      this.applySessionStatus(currentExperiment.experimentId, result.session);
      this.set({ runtime: result.runtime });
      this.pushToast("info", "Analysis Session stopped", "The analysis kernel was shut down.");
      return true;
    } catch (error) {
      this.pushToast("error", "Stop analysis failed", describeError(error));
      return false;
    }
  };

  /** The Agent approved /exit. Exactly one stop request, routed by the
   * Session's kernelMode: control → experiment.stop (full control-combo
   * teardown); analysis → session.stop source=exit (precise kernel stop). */
  confirmExitRequest = async (): Promise<void> => {
    const project = this.state.project;
    const request = this.state.exitRequested;
    if (!project || !request?.experimentId) return;
    const experiment = project.experiments.find((candidate) => candidate.experimentId === request.experimentId);
    const session = experiment?.sessions.find((candidate) => candidate.sessionId === request.sessionId);
    const isActiveAnalysis = session?.kernelMode === "analysis" && session.status === "running";
    const isControlOwner =
      session?.kernelMode === "control" &&
      session.status === "running" &&
      this.state.runtime?.controlExperimentId === request.experimentId;
    if (!session || (!isActiveAnalysis && !isControlOwner)) {
      this.pushToast(
        "warning",
        "Exit target changed",
        "The Session is missing, stale, or no longer owns control. Refresh or cancel; no stop request was sent.",
      );
      return;
    }
    try {
      if (isActiveAnalysis) {
        const result = await this.client.call("session.stop", {
          projectId: project.projectId,
          experimentId: request.experimentId,
          sessionId: session.sessionId,
          source: "exit",
        });
        this.applySessionStatus(request.experimentId, result.session);
        this.set({ runtime: result.runtime });
        this.pushToast("info", "Analysis Session stopped", "The analysis kernel was shut down by /exit.");
      } else {
        const result = await this.client.call("experiment.stop", {
          projectId: project.projectId,
          experimentId: request.experimentId,
        });
        this.applySessionStatus(request.experimentId, result.session);
        if (this.state.runtime?.controlExperimentId === request.experimentId) {
          this.set({ runtime: { ...this.state.runtime, controlExperimentId: undefined, instrMcp: "disconnected" } });
        }
        void this.refreshRuntime();
        this.pushToast("info", "Experiment stopped", "The control combination was shut down by /exit.");
      }
      this.set({ exitRequested: null });
    } catch (error) {
      this.pushToast("error", "Stop failed", describeError(error));
    }
  };

  // ---------- project lifecycle ----------

  private async enterWorkspace(project: DesktopProjectSummary): Promise<void> {
    this.set({
      project,
      busy: true,
      turnActive: false,
      agentError: null,
      agentUnavailable: false,
      approval: { pending: false },
      recoveryNotice: null,
      sessionViewUnavailable: false,
    });
    this.client.setSessionContext(null);
    try {
      const result = await this.client.call("initialize", { projectPath: project.path });
      // Some transports deliver harness.state after the initialize response.
      // Confirm the binding before displaying an interactive Project composer.
      if (!this.state.viewBySession["__project__"]?.harness) {
        // If this read fails, keep the workspace available. Only a confirmed
        // binding or a subsequent harness.state event enables the composer.
        const active = await this.client.call("desktop.state.get", {}).catch(() => null);
        if (active?.project?.projectId === project.projectId && !active.selection.sessionId &&
            active.harness && !this.state.viewBySession["__project__"]?.harness) {
          this.mergeBucket("__project__", "harness.state", active.harness);
        }
      }
      const firstExperiment = result.project.experiments[0];
      this.set({
        project: result.project,
        runtime: result.runtime,
        screen: "workspace",
        history: ["welcome"],
        expandedExperiments: result.project.experiments.map((e) => e.experimentId),
        selection: {
          experimentId: firstExperiment?.experimentId ?? null,
          sessionId: null,
        },
        notebookTab: "notebook",
        agentSessionId: null,
      });
      this.hydrateControlFrontend(result.runtime);
      this.set(this.viewFor(null));
      void this.loadSettings();
      if (firstExperiment) {
        void this.loadDashboardLayout(firstExperiment.experimentId);
        void this.loadNotebook(firstExperiment.experimentId);
      }
      void this.loadFiles();
      void this.loadSafety();
      void this.refreshTutorial();
    } catch (error) {
      this.set({ agentError: describeError(error) });
      throw error;
    } finally {
      this.set({ busy: false });
    }
  }

  openProject = async (path: string, options: { initializeIfNeeded?: boolean } = {}): Promise<void> => {
    if (!this.allowRecoveredAction("Opening a Project")) return;
    if (this.state.project) throw new Error("Close the active Project before opening another one.");
    this.set({ busy: true });
    try {
      await this.ensureRuntimeReady();
      const { project } = await this.client.call("project.open", {
        path,
        ...(options.initializeIfNeeded ? { initializeIfNeeded: true } : {}),
      });
      await this.enterWorkspace(project);
    } finally {
      this.set({ busy: false });
    }
  };

  createProject = async (path: string, name: string): Promise<void> => {
    if (!this.allowRecoveredAction("Creating a Project")) return;
    if (this.state.project) throw new Error("Close the active Project before creating another one.");
    this.set({ busy: true });
    try {
      await this.ensureRuntimeReady();
      const { project } = await this.client.call("project.create", { path, name });
      await this.enterWorkspace(project);
    } finally {
      this.set({ busy: false });
    }
  };

  // ---------- welcome: recents, tutorial, stations ----------

  /** Load everything the Welcome screen shows: recent Projects and Stations. */
  loadWelcome = async (): Promise<void> => {
    await Promise.all([this.loadRecents(), this.loadStations(), this.wizardListDrafts()]);
  };

  loadRecents = async (): Promise<void> => {
    this.set({ recentsLoading: true });
    try {
      const { projects } = await this.client.call("project.recent.list", {});
      this.set({ recents: projects, recentsLoading: false });
    } catch (error) {
      this.set({ recentsLoading: false });
      this.pushToast("error", "Recent Projects unavailable", describeError(error));
    }
  };

  manageRecentProject = async (entry: RecentProject, action: DesktopLibraryAction): Promise<void> => {
    try {
      await this.client.call("project.recent.manage", {
        projectId: entry.projectId,
        path: entry.path,
        action,
      });
      await this.loadRecents();
    } catch (error) {
      this.pushToast("error", "Project management failed", describeError(error));
    }
  };

  loadStations = async (): Promise<void> => {
    this.set({ stationsLoading: true });
    try {
      const { stations } = await this.client.call("station.list", {});
      this.set({ stations, stationsLoading: false });
    } catch (error) {
      this.set({ stationsLoading: false });
      this.pushToast("error", "Station list unavailable", describeError(error));
    }
  };

  manageStation = async (station: DesktopStationSummary, action: DesktopLibraryAction): Promise<void> => {
    try {
      await this.client.call("station.manage", { stationId: station.stationId, action });
      await this.loadStations();
    } catch (error) {
      this.pushToast("error", "Station management failed", describeError(error));
    }
  };

  /**
   * Load Project-free Station Library detail. The response deliberately keeps
   * the registry summary separate from fresh Project-runtime health; the UI
   * must never turn the former into an online/healthy claim.
   */
  loadStationDetail = async (stationId: string): Promise<boolean> => {
    const requestStationId = stationId.trim();
    if (!requestStationId) return false;
    const sequence = ++this.stationDetailSequence;
    this.set({ stationDetail: { stationId: requestStationId, loading: true, detail: null, error: null } });
    try {
      const detail = await this.client.call("station.detail.get", { stationId: requestStationId });
      if (sequence !== this.stationDetailSequence) return false;
      if (
        detail.station.stationId !== requestStationId ||
        detail.health.registry.authority !== "registry-summary" ||
        detail.health.registry.liveVerified !== false ||
        detail.health.registry.checkedAt !== null ||
        detail.health.live.authority !== "project-runtime-health" ||
        detail.health.live.status !== "project-context-required" ||
        detail.health.live.projectIdRequired !== true ||
        detail.health.live.health !== null
      ) {
        throw new Error("Station detail authority was inconsistent; no health claim was accepted.");
      }
      this.set({ stationDetail: { stationId: requestStationId, loading: false, detail, error: null } });
      return true;
    } catch (error) {
      if (sequence !== this.stationDetailSequence) return false;
      const message = describeError(error);
      this.set({ stationDetail: { stationId: requestStationId, loading: false, detail: null, error: message } });
      return false;
    }
  };

  closeStationDetail = (): void => {
    this.stationDetailSequence += 1;
    this.set({ stationDetail: { stationId: null, loading: false, detail: null, error: null } });
  };

  /**
   * On-demand project-context Station health check (station.health RPC).
   * Read-only: identity queries are never issued from this path.
   */
  checkStationHealth = async (stationId: string): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    this.set({ stationHealth: { stationId, loading: true, health: null, error: null } });
    try {
      const { health } = await this.client.call("station.health", {
        projectId: project.projectId,
        stationId,
        allowIdentityQueries: false,
      });
      this.set({ stationHealth: { stationId, loading: false, health, error: null } });
    } catch (error) {
      this.set({ stationHealth: { stationId, loading: false, health: null, error: describeError(error) } });
      this.pushToast("error", "Station health check failed", describeError(error));
    }
  };

  /**
   * Sandboxed driver probe for a promoted Station (station.driver.probe). An
   * "observed" result is an observation only — static inspection verified and
   * the sandbox exited cleanly; import completion is never authenticated. It
   * can complete readiness only alongside exact authorization and a resolved
   * provider for the same immutable Station revision.
   * Evidence lands on the refreshed Station list, never in a local copy.
   */
  probeStationDrivers = async (stationId: string): Promise<boolean> => {
    const station = this.state.stations.find((candidate) => candidate.stationId === stationId);
    if (!station?.promotion || !station.stationRevisionId) {
      this.pushToast("warning", "Driver probe unavailable", "Only a promoted Station revision can be probed.");
      return false;
    }
    if (this.state.driverProbe.busy) return false;
    this.set({ driverProbe: { busy: true, stationId, error: null } });
    try {
      await this.client.call("station.driver.probe", { stationId, stationRevisionId: station.stationRevisionId });
      await this.loadStations();
      this.set({ driverProbe: { busy: false, stationId, error: null } });
      return true;
    } catch (error) {
      this.set({ driverProbe: { busy: false, stationId, error: describeError(error) } });
      this.pushToast("error", "Driver probe failed", describeError(error));
      return false;
    }
  };

  /**
   * Load the driver execution-trust review for a committed Station revision.
   * The review carries the full driver sources and the complete authority
   * hash chain plus a short-lived confirmation token — confirming is always
   * a separate, explicit user action.
   */
  loadExecutionTrustReview = async (stationRevisionId: string): Promise<boolean> => {
    if (this.state.executionTrust.busy) return false;
    this.set({
      executionTrust: { busy: true, stationRevisionId, review: null, authorization: null, error: null },
    });
    try {
      const { review } = await this.client.call("station.revision.executionTrust.review", { stationRevisionId });
      this.set({ executionTrust: { busy: false, stationRevisionId, review, authorization: null, error: null } });
      return true;
    } catch (error) {
      this.set({
        executionTrust: { busy: false, stationRevisionId, review: null, authorization: null, error: describeError(error) },
      });
      this.pushToast("error", "Execution trust review failed", describeError(error));
      return false;
    }
  };

  openStationRevisionSetup = async (stationRevisionId: string): Promise<boolean> => {
    if (!stationRevisionId) return false;
    try {
      const { revision } = await this.client.call("station.revision.get", { stationRevisionId });
      const loaded = await this.wizardLoadDraft(revision.draftId);
      if (loaded) {
        this.pushToast(
          "info",
          "Station setup opened",
          "Review the current Driver, run its isolated check, and commit a new Station revision. The old revision was kept unchanged.",
        );
      }
      return loaded;
    } catch (error) {
      this.pushToast("error", "Station setup could not be opened", describeError(error));
      return false;
    }
  };

  /**
   * Confirm the exact-revision driver execution authorization with the
   * review's confirmation token, then re-promote so promotion v2 authorization
   * evidence and the refreshed, still driver-unverified Library entry land
   * from the adapter. Expired/stale tokens surface verbatim; the dialog offers
   * a review reload.
   */
  confirmExecutionTrust = async (stationRevisionId: string): Promise<boolean> => {
    const current = this.state.executionTrust;
    if (current.busy) return false;
    if (!current.review || current.stationRevisionId !== stationRevisionId) {
      this.pushToast("warning", "Review required", "Load the execution trust review for this Station revision first.");
      return false;
    }
    this.set({ executionTrust: { ...current, busy: true, error: null } });
    try {
      const { authorization } = await this.client.call("station.revision.executionTrust.confirm", {
        stationRevisionId,
        confirmationToken: current.review.confirmationToken,
        confirmed: true,
      });
      await this.client.call("station.revision.promote", { stationRevisionId });
      await this.loadStations();
      this.set({ executionTrust: { ...this.state.executionTrust, busy: false, authorization } });
      this.pushToast(
        "success",
        "Driver execution authorized",
        `Scope: exact Station revision (${authorization.authorizationId.slice(0, 13)}…).`,
      );
      return true;
    } catch (error) {
      this.set({ executionTrust: { ...this.state.executionTrust, busy: false, error: describeError(error) } });
      this.pushToast("error", "Execution authorization failed", describeError(error));
      return false;
    }
  };

  loadConnectivityReview = async (station: DesktopStationSummary, driverRevisionId: string): Promise<boolean> => {
    if (this.state.connectivity.busy || !station.stationRevisionId) return false;
    const sequence = ++this.connectivitySequence;
    this.set({
      connectivity: { busy: true, stationId: station.stationId, driverRevisionId, review: null, evidence: null, error: null },
    });
    try {
      const { review } = await this.client.call("station.connectivity.review", {
        stationId: station.stationId,
        stationRevisionId: station.stationRevisionId,
        driverRevisionId,
      });
      if (sequence !== this.connectivitySequence) return false;
      this.set({ connectivity: { busy: false, stationId: station.stationId, driverRevisionId, review, evidence: null, error: null } });
      return true;
    } catch (error) {
      if (sequence !== this.connectivitySequence) return false;
      this.set({
        connectivity: { busy: false, stationId: station.stationId, driverRevisionId, review: null, evidence: null, error: describeError(error) },
      });
      return false;
    }
  };

  confirmConnectivity = async (): Promise<boolean> => {
    const current = this.state.connectivity;
    const review = current.review;
    if (current.busy || !review || !current.stationId || !current.driverRevisionId) return false;
    const sequence = ++this.connectivitySequence;
    this.set({ connectivity: { ...current, busy: true, error: null } });
    try {
      const { evidence } = await this.client.call("station.connectivity.confirm", {
        stationId: review.authority.stationId,
        stationRevisionId: review.authority.stationRevisionId,
        driverRevisionId: review.authority.driverRevisionId,
        confirmationToken: review.confirmationToken,
        confirmed: true,
      });
      if (sequence !== this.connectivitySequence) return false;
      this.set({ connectivity: { ...this.state.connectivity, busy: false, evidence } });
      this.pushToast(
        "success",
        "Read-only connectivity confirmed",
        evidence.schemaVersion === "qdevbot.station-connectivity-evidence/1" ? evidence.identity : evidence.value,
      );
      return true;
    } catch (error) {
      if (sequence !== this.connectivitySequence) return false;
      this.set({ connectivity: { ...this.state.connectivity, busy: false, review: null, evidence: null, error: describeError(error) } });
      this.pushToast("error", "Connectivity check failed", describeError(error));
      return false;
    }
  };

  clearConnectivity = (): void => {
    this.connectivitySequence += 1;
    this.set({ connectivity: { busy: false, stationId: null, driverRevisionId: null, review: null, evidence: null, error: null } });
  };

  /** Reopen a recent Project. Unavailable paths are refused before any call. */
  openRecentProject = async (entry: RecentProject): Promise<void> => {
    if (!entry.available) {
      this.pushToast("warning", "Project unavailable", `${entry.path} is missing or not an initialized Project.`);
      return;
    }
    await this.openProject(entry.path);
  };

  /** Create or reopen the dedicated Tutorial sample Project (tutorial.create). */
  tutorialCreate = async (): Promise<boolean> => {
    if (!this.allowRecoveredAction("Starting the tutorial")) return false;
    if (this.state.project) {
      this.pushToast("warning", "Active Project", "Close the active Project before starting the tutorial.");
      return false;
    }
    this.set({ tutorialBusy: true, tutorialAction: { busy: false, error: null } });
    try {
      await this.ensureRuntimeReady();
      const { project, journey } = await this.client.call("tutorial.create", {});
      this.set({ tutorial: journey, tutorialDeleted: null });
      await this.loadStations();
      await this.enterWorkspace(project);
      this.pushToast("success", "Tutorial ready", "Sample Project created or reopened with its simulated Station.");
      return true;
    } catch (error) {
      const message = describeError(error);
      this.set({ tutorialAction: { busy: false, error: message } });
      this.pushToast("error", "Tutorial failed", message);
      return false;
    } finally {
      this.set({ tutorialBusy: false });
    }
  };

  /** Refresh the journey after opening a Project; a missing journey is normal. */
  refreshTutorial = async (): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const projectId = project.projectId;
    try {
      const { journey } = await this.client.call("tutorial.status", { projectId });
      if (this.state.project?.projectId !== projectId) return;
      this.applyTutorialJourney(journey);
    } catch (error) {
      const message = describeError(error);
      if (/no Tutorial journey/i.test(message)) {
        if (this.state.tutorial) this.set({ tutorial: null });
      } else {
        this.pushToast("error", "Tutorial status failed", message);
      }
    }
  };

  /** Apply one authoritative journey without allowing delayed deliveries to regress it. */
  private applyTutorialJourney(journey: DesktopTutorialJourneyState): void {
    const project = this.state.project;
    if (!project || journey.projectId !== project.projectId) return;
    if (journey.sessionId && journey.sessionLineage.at(-1) !== journey.sessionId) return;
    const current = this.state.tutorial;
    if (current?.runId === journey.runId) {
      if (journey.sessionLineage.length < current.sessionLineage.length) return;
      if (!current.sessionLineage.every((sessionId, index) => journey.sessionLineage[index] === sessionId)) return;
      if (
        journey.sessionLineage.length === current.sessionLineage.length &&
        journey.updatedAt < current.updatedAt
      ) return;
    }
    this.set({ tutorial: journey });
  }

  /** Prefs-only Welcome-row dismissal: zero transport, zero files. */
  tutorialDismiss = (): void => {
    this.set({ tutorialSkipped: true });
    this.prefs.save({ tutorialSkipped: true });
  };

  tutorialShowAgain = (): void => {
    this.set({ tutorialSkipped: false });
    this.prefs.save({ tutorialSkipped: false });
  };

  /**
   * Send the guided Agent prompt (tutorial.prompt). Allowed only while the
   * authoritative runtime shows the journey's own control Session connected —
   * never from local optimism.
   */
  tutorialSendPrompt = async (): Promise<boolean> => {
    const project = this.state.project;
    const journey = this.state.tutorial;
    if (!project || !journey) return false;
    const runtime = this.state.runtime;
    const controlReady = Boolean(
      journey.sessionId &&
        runtime?.controlExperimentId === journey.experimentId &&
        runtime.controlSessionId === journey.sessionId &&
        runtime.instrMcp === "connected",
    );
    if (!controlReady) {
      this.pushToast(
        "warning",
        "Control not ready",
        "The Tutorial control Session is not connected yet — start or resume it before sending the guided prompt.",
      );
      return false;
    }
    this.set({ tutorialAction: { busy: true, error: null } });
    try {
      await this.client.call("tutorial.prompt", { projectId: project.projectId, tutorialId: journey.tutorialId });
      this.set({ tutorialAction: { busy: false, error: null } });
      return true;
    } catch (error) {
      const message = describeError(error);
      this.set({ tutorialAction: { busy: false, error: message } });
      this.pushToast("error", "Guided prompt failed", message);
      return false;
    }
  };

  /** Inject the recoverable control failure (tutorial.recovery.demonstrate). */
  tutorialDemonstrateRecovery = async (): Promise<boolean> => {
    const project = this.state.project;
    const journey = this.state.tutorial;
    if (!project || !journey) return false;
    this.set({ tutorialAction: { busy: true, error: null } });
    try {
      const { runtime } = await this.client.call("tutorial.recovery.demonstrate", {
        projectId: project.projectId,
        tutorialId: journey.tutorialId,
      });
      this.runtimeStatusSequence += 1;
      this.set({ runtime, tutorialAction: { busy: false, error: null } });
      return true;
    } catch (error) {
      const message = describeError(error);
      this.set({ tutorialAction: { busy: false, error: message } });
      this.pushToast("error", "Recovery demonstration failed", message);
      return false;
    }
  };

  /**
   * Delete the sample Project (tutorial.delete). The typed path is compared
   * byte-exact locally first — a mismatch sends NO request at all.
   */
  tutorialDelete = async (confirmProjectPath: string): Promise<boolean> => {
    const project = this.state.project;
    const journey = this.state.tutorial;
    if (!project || !journey) return false;
    if (confirmProjectPath !== project.path) {
      this.set({ tutorialAction: { busy: false, error: "The typed Project directory does not match exactly." } });
      return false;
    }
    this.set({ tutorialAction: { busy: true, error: null } });
    try {
      const result = await this.client.call("tutorial.delete", {
        projectId: project.projectId,
        tutorialId: journey.tutorialId,
        confirmDelete: true,
        confirmProjectPath,
      });
      this.client.setSessionContext(null);
      this.set({
        project: null,
        runtime: null,
        tutorial: null,
        tutorialDeleted: { recoveryPath: result.recoveryPath },
        tutorialAction: { busy: false, error: null },
        selection: { experimentId: null, sessionId: null },
        stream: [],
        harness: null,
        measurements: {},
        measurementsByExperiment: {},
        instruments: { checkedAt: null, byId: {} },
        instrumentsByExperiment: {},
        viewBySession: {},
        screen: "welcome",
        history: [],
        welcomeSection: null,
      });
      void this.loadWelcome();
      return true;
    } catch (error) {
      const message = describeError(error);
      this.set({ tutorialAction: { busy: false, error: message } });
      this.pushToast("error", "Delete Tutorial failed", message);
      return false;
    }
  };

  setNotebookTab = (tab: "notebook" | "files" | "audit"): void => {
    this.set({ notebookTab: tab });
  };

  /** Import an existing station.yaml, then open its adapter-owned resumable
   * Assistant draft. The Library record remains a retryable source if opening
   * the Assistant is temporarily unavailable. */
  importStation = async (input: { sourcePath: string; name?: string }): Promise<{ imported: boolean; assistantOpened: boolean }> => {
    if (!this.allowRecoveredAction("Importing a Station")) return { imported: false, assistantOpened: false };
    try {
      // Import validation uses the selected Python/QCoDeS schema. A fresh
      // Desktop profile must prepare the bundled runtime before this first
      // Station action, just as Project creation and driver staging do.
      await this.ensureRuntimeReady();
      const { station } = await this.client.call("station.import", {
        sourcePath: input.sourcePath,
        name: input.name,
      });
      this.set({ stations: [...this.state.stations, station] });
      this.pushToast("success", "Station imported", station.name);
      const assistantOpened = await this.continueImportedStationSetup(station.stationId);
      return { imported: true, assistantOpened };
    } catch (error) {
      this.pushToast("error", "Station import failed", describeError(error));
      return { imported: false, assistantOpened: false };
    }
  };

  continueImportedStationSetup = async (stationId: string): Promise<boolean> => {
    if (!this.allowRecoveredAction("Opening an imported Station in the Assistant")) return false;
    try {
      const { draft } = await this.client.call("station.assistant.import.open", { stationId });
      const loaded = await this.wizardLoadDraft(draft.draftId);
      if (loaded) {
        this.pushToast("info", "Station setup resumed", "Review the imported drivers and complete the safety configuration before control.");
      }
      return loaded;
    } catch (error) {
      this.pushToast("error", "Station setup could not open", `${describeError(error)} The imported Library Station is preserved; use Continue setup to retry.`);
      return false;
    }
  };

  /** Native directory picker when the host supports it (VS Code transport);
   * null when cancelled or unsupported (typed-path fallback stays primary). */
  pickDirectory = async (title: string): Promise<string | null> => {
    const transport = this.client.transportWithPicker;
    if (!transport) return null;
    return transport.pickDirectory(title);
  };

  /** Native single-file picker when the host supports it (Station import). */
  pickFile = async (title: string, filters?: Array<{ name: string; extensions: string[] }>): Promise<string | null> => {
    const transport = this.client.transportWithPicker;
    if (!transport?.pickFile) return null;
    return transport.pickFile(title, filters);
  };

  // ---------- station assistant (Builder) ----------

  loadAssistantCatalog = async (): Promise<void> => {
    this.set({ assistant: { ...this.state.assistant, catalogLoading: true } });
    try {
      const { catalog } = await this.client.call("station.assistant.catalog", {});
      this.set({
        assistant: {
          ...this.state.assistant,
          catalog,
          catalogLoading: false,
          // Pre-fill the draft from the catalog's SAFE starter — never the
          // canonical example, whose initial_value writes hardware at load.
          draft: {
            ...this.state.assistant.draft,
            stationYaml: this.state.assistant.draft.stationYaml || catalog.safeStarterYaml,
          },
        },
      });
    } catch (error) {
      this.set({ assistant: { ...this.state.assistant, catalogLoading: false } });
      this.pushToast("error", "Assistant catalog unavailable", describeError(error));
    }
  };

  setAssistantDraft = (patch: Partial<StationAssistantState["draft"]>): void => {
    this.set({
      assistant: {
        ...this.state.assistant,
        draft: { ...this.state.assistant.draft, ...patch },
        validation: null, // edits invalidate the previous validation (TOCTOU)
      },
    });
  };

  validateAssistantDraft = async (): Promise<StationDraftValidation | null> => {
    if (!this.allowRecoveredAction("Validating a Station")) return null;
    const { draft } = this.state.assistant;
    if (!draft.name.trim()) {
      this.pushToast("warning", "Station name required", "Name the Station before validating.");
      return null;
    }
    this.set({ assistant: { ...this.state.assistant, validating: true } });
    try {
      const { validation } = await this.client.call("station.draft.validate", {
        name: draft.name.trim(),
        stationYaml: draft.stationYaml,
        ...(draft.controlDescriptorJson.trim() ? { controlDescriptorJson: draft.controlDescriptorJson } : {}),
      });
      this.set({ assistant: { ...this.state.assistant, validation, validating: false } });
      return validation;
    } catch (error) {
      this.set({ assistant: { ...this.state.assistant, validating: false } });
      this.pushToast("error", "Validation failed", describeError(error));
      return null;
    }
  };

  createAssistantStation = async (): Promise<boolean> => {
    if (!this.allowRecoveredAction("Creating a Station")) return false;
    const { draft, validation } = this.state.assistant;
    if (!validation?.importable || !validation.validatedHash) return false;
    this.set({ assistant: { ...this.state.assistant, creating: true } });
    try {
      const { station } = await this.client.call("station.create", {
        name: draft.name.trim(),
        stationYaml: draft.stationYaml,
        ...(draft.controlDescriptorJson.trim() ? { controlDescriptorJson: draft.controlDescriptorJson } : {}),
        validatedHash: validation.validatedHash,
      });
      this.set({
        stations: [...this.state.stations, station],
        assistant: {
          ...this.state.assistant,
          creating: false,
          validation: null,
          draft: { name: "", stationYaml: this.state.assistant.catalog?.safeStarterYaml ?? "", controlDescriptorJson: "" },
        },
      });
      this.pushToast("success", "Station created", `${station.name} (${station.controlReadiness})`);
      return true;
    } catch (error) {
      this.set({ assistant: { ...this.state.assistant, creating: false } });
      this.pushToast("error", "Create failed", describeError(error));
      return false;
    }
  };

  // ---------- station assistant wizard (multi-driver draft → review → preview → commit) ----------

  private setWizard(patch: Partial<StationAssistantWizardState>): void {
    this.set({ assistant: { ...this.state.assistant, wizard: { ...this.state.assistant.wizard, ...patch } } });
  }

  private clearWizardModelCandidate(draftId: string): void {
    const candidates = { ...(this.prefs.load().assistantModelsByDraft ?? {}) };
    if (!(draftId in candidates)) return;
    delete candidates[draftId];
    this.prefs.save({ assistantModelsByDraft: candidates });
  }

  /** Adapter-authoritative durable draft discovery. Local prefs are only a
   * convenience hint when this request is unavailable; they never define the
   * discovered set. Late list responses are fenced by sequence. */
  wizardListDrafts = async (): Promise<boolean> => {
    const sequence = ++this.wizardDraftListSequence;
    this.setWizard({ draftsLoading: true, draftsError: null });
    try {
      const { drafts } = await this.client.call("station.assistant.draft.list", {});
      if (sequence !== this.wizardDraftListSequence) return false;
      const seen = new Set<string>();
      for (const draft of drafts) {
        if (
          draft.schemaVersion !== "qdevbot.station-assistant-draft/2" ||
          typeof draft.draftId !== "string" ||
          !draft.draftId ||
          !Number.isInteger(draft.revision) ||
          draft.revision < 1 ||
          seen.has(draft.draftId)
        ) throw new Error("Station Assistant draft list was malformed; no discovered drafts were accepted.");
        seen.add(draft.draftId);
      }
      const ordered = [...drafts].sort(
        (left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.draftId.localeCompare(right.draftId),
      );
      this.setWizard({ drafts: ordered, draftsLoading: false, draftsError: null });
      return true;
    } catch (error) {
      if (sequence !== this.wizardDraftListSequence) return false;
      this.setWizard({ drafts: [], draftsLoading: false, draftsError: describeError(error) });
      return false;
    }
  };

  private wizardFail(title: string, error: unknown): void {
    const message = describeError(error);
    this.setWizard({
      loading: false,
      saving: false,
      mutating: false,
      previewLoading: false,
      committing: false,
      revisionsLoading: false,
      promoting: false,
      error: message,
    });
    this.pushToast("error", title, message);
  }

  /** Backend CAS refusal (expectedRevision / stale preview token): reload the
   * authoritative draft, then tell the user their state was refreshed. */
  private async recoverWizardCasConflict(error: unknown): Promise<boolean> {
    if (!(error instanceof DesktopRequestError)) return false;
    if (!/draft changed|candidate changed|candidate is stale|create a new preview|expectedRevision|unavailable or invalid/i.test(error.message)) return false;
    const message = describeError(error);
    this.setWizard({
      loading: false,
      saving: false,
      mutating: false,
      previewLoading: false,
      committing: false,
      promoting: false,
      error: message,
    });
    try {
      await this.wizardRefresh();
    } catch {
      // The refresh surfaces its own error state; the conflict toast still stands.
    }
    this.pushToast("warning", "Draft changed — reloaded latest", message);
    return true;
  }

  /** Candidate CAS is independent from the draft graph. When another writer
   * wins on the same graph revision, advance only the backend CAS pointer and
   * keep the user's unsaved model/descriptor edits intact. */
  private async recoverWizardCandidateCasConflict(
    error: unknown,
    draftId: string,
    expectedDraftRevision: number,
  ): Promise<boolean> {
    if (!(error instanceof DesktopRequestError) || !/profile candidate changed/i.test(error.message)) return false;
    const message = describeError(error);
    try {
      const latest = await this.client.call("station.assistant.candidate.get", { draftId });
      const current = this.state.assistant.wizard;
      if (current.draft?.draftId !== draftId) return true;
      if (latest.draft.revision !== expectedDraftRevision || current.draft.revision !== expectedDraftRevision) {
        await this.wizardRefresh();
        this.pushToast("warning", "Draft changed — reloaded latest", message);
        return true;
      }
      this.setWizard({
        profileCandidate: latest.candidate,
        candidateStale: true,
        candidateSaving: false,
        modelCandidateRestored: false,
        error: message,
      });
      this.pushToast(
        "warning",
        "Profile changed — latest edits kept",
        "Another save won the profile revision. Your current edits were kept; save them again.",
      );
      return true;
    } catch (refreshError) {
      this.setWizard({ candidateSaving: false, error: describeError(refreshError) });
      this.pushToast("error", "Profile save recovery failed", describeError(refreshError));
      return true;
    }
  }

  /** Staging/detaching/reviewing invalidates any issued preview token. */
  private invalidateWizardPreview(): void {
    this.wizardPreviewSequence += 1;
    const wizard = this.state.assistant.wizard;
    if (!wizard.preview && !wizard.previewLoading) return;
    this.setWizard({ preview: null, previewLoading: false });
    if (wizard.preview) {
      this.pushToast("info", "Preview invalidated", "The draft changed after the preview was generated; generate a fresh preview before committing.");
    }
  }

  private invalidateWizardCapabilityRecovery(): void {
    this.wizardCapabilityRecoverySequence += 1;
    this.wizardCapabilityRecoveryPromise = null;
  }

  private async refreshWizardAttachments(): Promise<void> {
    const draft = this.state.assistant.wizard.draft;
    if (!draft) return;
    const [{ draft: freshDraft, attachments }, candidateState] = await Promise.all([
      this.client.call("station.assistant.driver.attachment.list", { draftId: draft.draftId }),
      this.client.call("station.assistant.candidate.get", { draftId: draft.draftId }),
    ]);
    if (candidateState.draft.revision !== freshDraft.revision) {
      throw new Error("Station draft changed while its attachments were refreshed.");
    }
    // Every attachment mutation bumps the draft revision — capability hashes
    // would mismatch server-side, so review state fails closed to unknown.
    this.invalidateWizardCapabilityRecovery();
    this.clearWizardModelCandidate(draft.draftId);
    const importMigrationState = freshDraft.importSource
      ? await this.client.call("station.assistant.import.migration.get", { draftId: freshDraft.draftId })
      : null;
    const importMigration = importMigrationState?.migration ?? null;
    this.setWizard({
      draft: freshDraft,
      attachments,
      capabilities: {},
      capabilityRecovery: { loading: false, attempted: false, recovered: 0, error: null },
      model: !candidateState.stale && candidateState.candidate
        ? structuredClone(candidateState.candidate.model)
        : { schemaVersion: "qdevbot.station-yaml-builder/1", instruments: [] },
      profileCandidate: candidateState.candidate,
      importMigration,
      importMigrationLoading: false,
      importMigrationApplying: false,
      installedPackageReview: null,
      installedPackageReviewingType: null,
      installedPackageAttaching: false,
      installedPackageError: null,
      installedPackageCapabilities: restoredInstalledPackageCapabilities(
        importMigrationState?.reviewedPackageCapabilities ?? [],
      ),
      candidateStale: candidateState.stale,
      candidateSaving: false,
      modelCandidateRestored: Boolean(candidateState.candidate && !candidateState.stale),
      controlDescriptorDraft: !candidateState.stale && candidateState.candidate?.controlDescriptor
        ? JSON.stringify(candidateState.candidate.controlDescriptor, null, 2)
        : "",
    });
  }

  /** Create the draft (or rename the open one), then move to the Drivers step. */
  wizardStart = async (name: string): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const trimmed = name.trim();
    if (!trimmed) {
      this.pushToast("warning", "Station name required", "Name the Station draft before continuing.");
      return false;
    }
    this.setWizard({ saving: true, error: null });
    try {
      const { draft } = wizard.draft
        ? await this.client.call("station.assistant.draft.save", {
            draftId: wizard.draft.draftId,
            expectedRevision: wizard.draft.revision,
            name: trimmed,
          })
        : await this.client.call("station.assistant.draft.save", { name: trimmed });
      this.invalidateWizardCapabilityRecovery();
      if (wizard.draft) this.clearWizardModelCandidate(wizard.draft.draftId);
      this.prefs.save({ assistantLastDraftId: draft.draftId });
      this.setWizard({
        draft,
        lastDraftId: draft.draftId,
        saving: false,
        step: "drivers",
        capabilities: {},
        capabilityRecovery: { loading: false, attempted: false, recovered: 0, error: null },
        model: { schemaVersion: "qdevbot.station-yaml-builder/1", instruments: [] },
        modelCandidateRestored: false,
        profileCandidate: null,
        importMigration: null,
        importMigrationLoading: false,
        importMigrationApplying: false,
        installedPackageReview: null,
        installedPackageReviewingType: null,
        installedPackageAttaching: false,
        installedPackageError: null,
        installedPackageCapabilities: {},
        candidateStale: false,
        candidateSaving: false,
        controlDescriptorDraft: "",
      });
      await Promise.all([this.wizardRefresh(), this.wizardLoadAudit()]);
      void this.wizardListDrafts();
      return true;
    } catch (error) {
      this.wizardFail("Draft save failed", error);
      return false;
    }
  };

  /** Resume an existing draft by ID (persisted lastDraftId or manual entry). */
  wizardLoadDraft = async (draftId: string): Promise<boolean> => {
    const trimmed = draftId.trim();
    if (!trimmed) return false;
    this.setWizard({ loading: true, error: null });
    try {
      const [candidateState, attachmentState, { entries }] = await Promise.all([
        this.client.call("station.assistant.candidate.get", { draftId: trimmed }),
        this.client.call("station.assistant.driver.attachment.list", { draftId: trimmed }),
        this.client.call("station.assistant.audit.list", { draftId: trimmed }),
      ]);
      const { draft, candidate, stale } = candidateState;
      if (attachmentState.draft.revision !== draft.revision) {
        throw new Error("Station draft changed while it was being loaded.");
      }
      const attachments = attachmentState.attachments;
      const modelCandidate = candidate && !stale ? candidate.model : null;
      const importMigrationState = draft.importSource
        ? await this.client.call("station.assistant.import.migration.get", { draftId: draft.draftId })
        : null;
      const importMigration = importMigrationState?.migration ?? null;
      this.invalidateWizardCapabilityRecovery();
      this.clearWizardModelCandidate(draft.draftId);
      this.prefs.save({ assistantLastDraftId: draft.draftId });
      this.setWizard({
        draft,
        attachments,
        audit: entries,
        lastDraftId: draft.draftId,
        loading: false,
        step: "drivers",
        preview: null,
        controlDescriptorDraft: candidate && !stale && candidate.controlDescriptor
          ? JSON.stringify(candidate.controlDescriptor, null, 2)
          : "",
        revision: null,
        capabilities: {},
        capabilityRecovery: { loading: false, attempted: false, recovered: 0, error: null },
        model: modelCandidate ?? { schemaVersion: "qdevbot.station-yaml-builder/1", instruments: [] },
        modelCandidateRestored: Boolean(modelCandidate),
        profileCandidate: candidate,
        importMigration,
        importMigrationLoading: false,
        importMigrationApplying: false,
        installedPackageReview: null,
        installedPackageReviewingType: null,
        installedPackageAttaching: false,
        installedPackageError: null,
        installedPackageCapabilities: restoredInstalledPackageCapabilities(
          importMigrationState?.reviewedPackageCapabilities ?? [],
        ),
        candidateStale: stale,
        candidateSaving: false,
      });
      return true;
    } catch (error) {
      this.wizardFail("Draft load failed", error);
      return false;
    }
  };

  wizardRefresh = async (): Promise<void> => {
    const draft = this.state.assistant.wizard.draft;
    if (!draft) return;
    this.setWizard({ loading: true, error: null });
    try {
      const [candidateState, attachmentState] = await Promise.all([
        this.client.call("station.assistant.candidate.get", { draftId: draft.draftId }),
        this.client.call("station.assistant.driver.attachment.list", { draftId: draft.draftId }),
      ]);
      const { draft: freshDraft, candidate, stale } = candidateState;
      if (attachmentState.draft.revision !== freshDraft.revision) {
        throw new Error("Station draft changed while it was being reloaded.");
      }
      const attachments = attachmentState.attachments;
      const importMigrationState = freshDraft.importSource
        ? await this.client.call("station.assistant.import.migration.get", { draftId: freshDraft.draftId })
        : null;
      const importMigration = importMigrationState?.migration ?? null;
      const changed = freshDraft.revision !== draft.revision;
      const candidateChanged = candidate?.candidateSha256 !== this.state.assistant.wizard.profileCandidate?.candidateSha256;
      if (changed || candidateChanged) {
        this.invalidateWizardCapabilityRecovery();
        this.clearWizardModelCandidate(draft.draftId);
      }
      this.setWizard({
        draft: freshDraft,
        attachments,
        importMigration,
        importMigrationLoading: false,
        importMigrationApplying: false,
        loading: false,
        ...((changed || candidateChanged)
          ? {
              capabilities: {},
              capabilityRecovery: {
                loading: false,
                attempted: true,
                recovered: 0,
                error: "The draft revision changed. Exact capability reviews must be recovered again or re-inspected.",
              },
              model: candidate && !stale
                ? structuredClone(candidate.model)
                : { schemaVersion: "qdevbot.station-yaml-builder/1", instruments: [] },
              modelCandidateRestored: Boolean(candidate && !stale),
              profileCandidate: candidate,
              candidateStale: stale,
              candidateSaving: false,
              controlDescriptorDraft: candidate && !stale && candidate.controlDescriptor
                ? JSON.stringify(candidate.controlDescriptor, null, 2)
                : "",
              installedPackageReview: null,
              installedPackageReviewingType: null,
              installedPackageAttaching: false,
              installedPackageError: null,
              installedPackageCapabilities: restoredInstalledPackageCapabilities(
                importMigrationState?.reviewedPackageCapabilities ?? [],
              ),
            }
          : {}),
      });
    } catch (error) {
      this.wizardFail("Draft reload failed", error);
    }
  };

  wizardLoadAudit = async (): Promise<void> => {
    const draft = this.state.assistant.wizard.draft;
    if (!draft) return;
    try {
      const { entries } = await this.client.call("station.assistant.audit.list", { draftId: draft.draftId });
      this.setWizard({ audit: entries });
    } catch (error) {
      this.wizardFail("Audit load failed", error);
    }
  };

  wizardRefreshImportMigration = async (): Promise<boolean> => {
    const draft = this.state.assistant.wizard.draft;
    if (!draft?.importSource) return false;
    this.setWizard({ importMigrationLoading: true, error: null });
    try {
      const { draft: freshDraft, migration, reviewedPackageCapabilities } = await this.client.call("station.assistant.import.migration.get", {
        draftId: draft.draftId,
      });
      if (this.state.assistant.wizard.draft?.draftId !== draft.draftId) return false;
      this.setWizard({
        draft: freshDraft,
        importMigration: migration,
        installedPackageCapabilities: {
          ...this.state.assistant.wizard.installedPackageCapabilities,
          ...restoredInstalledPackageCapabilities(reviewedPackageCapabilities),
        },
        importMigrationLoading: false,
        error: null,
      });
      return true;
    } catch (error) {
      if (this.state.assistant.wizard.draft?.draftId !== draft.draftId) return false;
      this.setWizard({ importMigrationLoading: false, error: describeError(error) });
      return false;
    }
  };

  /** Resolve and display the exact locally installed distribution authority
   * without importing the candidate module. The returned token remains
   * private state and is used only by the matching confirmation action. */
  wizardReviewInstalledPackage = async (importedDriverType: string): Promise<boolean> => {
    const draft = this.state.assistant.wizard.draft;
    const driverType = importedDriverType.trim();
    if (!draft?.importSource || !driverType || this.state.assistant.wizard.installedPackageReviewingType) return false;
    this.setWizard({
      installedPackageReview: null,
      installedPackageReviewingType: driverType,
      installedPackageAttaching: false,
      installedPackageError: null,
    });
    try {
      await this.ensureRuntimeReady();
      const { review } = await this.client.call("station.assistant.driver.package.review", {
        draftId: draft.draftId,
        importedDriverType: driverType,
      });
      const current = this.state.assistant.wizard;
      if (current.draft?.draftId !== draft.draftId || current.draft.revision !== draft.revision) return false;
      if (
        review.draftId !== draft.draftId || review.draftRevision !== draft.revision ||
        review.authority.importedDriverType !== driverType || review.userDriverCodeExecuted !== false
      ) throw new Error("Installed package review did not match the current imported driver and draft revision.");
      this.setWizard({
        installedPackageReview: { importedDriverType: driverType, review },
        installedPackageReviewingType: null,
        installedPackageError: null,
      });
      return true;
    } catch (error) {
      if (this.state.assistant.wizard.draft?.draftId !== draft.draftId) return false;
      const message = describeError(error);
      this.setWizard({
        installedPackageReview: null,
        installedPackageReviewingType: null,
        installedPackageAttaching: false,
        installedPackageError: message,
      });
      this.pushToast("error", "Installed driver package could not be reviewed", message);
      return false;
    }
  };

  /** Consume the exact one-time package review token and refresh the backend-
   * derived migration. The package source is never copied into the Station. */
  wizardAttachInstalledPackage = async (): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    const pending = wizard.installedPackageReview;
    if (!draft?.importSource || !pending || wizard.installedPackageAttaching) return false;
    if (pending.review.draftId !== draft.draftId || pending.review.draftRevision !== draft.revision) {
      this.setWizard({
        installedPackageReview: null,
        installedPackageError: "The Station draft changed. Review the installed package again.",
      });
      return false;
    }
    this.setWizard({ installedPackageAttaching: true, installedPackageError: null });
    try {
      const { draft: attachedDraft, attachment } = await this.client.call("station.assistant.driver.package.attach", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        reviewToken: pending.review.reviewToken,
        confirmed: true,
      });
      if (this.state.assistant.wizard.draft?.draftId !== draft.draftId) return false;
      if (
        attachedDraft.draftId !== draft.draftId || attachedDraft.revision !== draft.revision + 1 ||
        attachment.driver.authority.importedDriverType !== pending.importedDriverType
      ) throw new Error("Attached package authority did not match the reviewed imported driver.");
      this.invalidateWizardCapabilityRecovery();
      this.clearWizardModelCandidate(draft.draftId);
      this.invalidateWizardPreview();
      this.setWizard({
        draft: attachedDraft,
        profileCandidate: null,
        model: { schemaVersion: "qdevbot.station-yaml-builder/1", instruments: [] },
        modelCandidateRestored: false,
        candidateStale: false,
        capabilities: {},
        capabilityRecovery: { loading: false, attempted: false, recovered: 0, error: null },
        installedPackageReview: null,
        installedPackageReviewingType: null,
        installedPackageAttaching: false,
        installedPackageError: null,
        installedPackageCapabilities: {},
      });
      await Promise.all([this.wizardRefreshImportMigration(), this.wizardLoadAudit()]);
      this.pushToast("success", "Installed driver package attached", pending.importedDriverType);
      return true;
    } catch (error) {
      if (await this.recoverWizardCasConflict(error)) return false;
      if (this.state.assistant.wizard.draft?.draftId !== draft.draftId) return false;
      const message = describeError(error);
      this.setWizard({
        installedPackageReview: null,
        installedPackageAttaching: false,
        installedPackageError: `${message} Review the installed package again before attaching it.`,
      });
      this.pushToast("error", "Installed driver package could not be attached", message);
      return false;
    }
  };

  /** Run the exact package-backed instrument in the backend's package-mode
   * macOS sandbox. This may execute candidate package code, but it grants no
   * hardware access, runtime trust, or execution authorization. */
  wizardInspectInstalledPackageCapability = async (instrumentName: string): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    const migration = wizard.importMigration;
    const entry = wizard.installedPackageCapabilities[instrumentName];
    if (!draft?.importSource || !migration || entry?.inspecting) return false;
    const instrument = migration.instruments.find((candidate) => candidate.name === instrumentName);
    if (instrument?.bindingStatus !== "capability-review-required") return false;
    this.setWizard({
      installedPackageCapabilities: {
        ...wizard.installedPackageCapabilities,
        [instrumentName]: { inventory: null, review: null, inspecting: true, confirming: false, error: null },
      },
      installedPackageError: null,
    });
    try {
      const { inventory } = await this.client.call("station.assistant.driver.package.capability.inspect", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        expectedMigrationSha256: migration.migrationSha256,
        instrumentName,
      });
      const current = this.state.assistant.wizard;
      if (
        current.draft?.draftId !== draft.draftId || current.draft.revision !== draft.revision ||
        current.importMigration?.migrationSha256 !== migration.migrationSha256
      ) return false;
      if (
        inventory.artifactKind !== "installed-package" || inventory.draftId !== draft.draftId ||
        inventory.draftRevision !== draft.revision || inventory.instrumentName !== instrumentName
      ) throw new Error("Installed package capability observation did not match the current instrument and draft.");
      this.setWizard({
        installedPackageCapabilities: {
          ...current.installedPackageCapabilities,
          [instrumentName]: { inventory, review: null, inspecting: false, confirming: false, error: null },
        },
      });
      return true;
    } catch (error) {
      if (await this.recoverWizardCasConflict(error)) return false;
      if (this.state.assistant.wizard.draft?.draftId !== draft.draftId) return false;
      const message = describeError(error);
      this.setWizard({
        installedPackageCapabilities: {
          ...this.state.assistant.wizard.installedPackageCapabilities,
          [instrumentName]: { inventory: null, review: null, inspecting: false, confirming: false, error: message },
        },
      });
      this.pushToast("error", "Installed driver parameters could not be inspected", message);
      return false;
    }
  };

  wizardInspectInstalledPackageCapabilities = async (instrumentNames: string[]): Promise<boolean> => {
    for (const instrumentName of [...new Set(instrumentNames)]) {
      if (this.state.assistant.wizard.installedPackageCapabilities[instrumentName]?.inventory) continue;
      if (!await this.wizardInspectInstalledPackageCapability(instrumentName)) return false;
    }
    return true;
  };

  wizardConfirmInstalledPackageCapability = async (instrumentName: string): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const entry = wizard.installedPackageCapabilities[instrumentName];
    const inventory = entry?.inventory;
    if (!inventory || entry.confirming) return false;
    if (
      inventory.observationStatus !== "observed" || inventory.truncation !== null || inventory.attempts.length > 0 ||
      inventory.attemptsTruncated || inventory.failureCode !== undefined
    ) {
      const message = "Only a clean, explicitly untrusted package observation can be reviewed. Inspect the instrument again.";
      this.setWizard({
        installedPackageCapabilities: {
          ...wizard.installedPackageCapabilities,
          [instrumentName]: { ...entry, error: message },
        },
      });
      return false;
    }
    this.setWizard({
      installedPackageCapabilities: {
        ...wizard.installedPackageCapabilities,
        [instrumentName]: { ...entry, confirming: true, error: null },
      },
    });
    try {
      const { review } = await this.client.call("station.assistant.driver.package.capability.review.confirm", {
        expectedInventoryId: inventory.inventoryId,
        expectedSuggestedParameterPathsSha256: sha256HexUtf8(
          JSON.stringify([...inventory.suggestedParameterPaths].sort()),
        ),
        confirmed: true,
      });
      const current = this.state.assistant.wizard;
      if (current.installedPackageCapabilities[instrumentName]?.inventory?.inventoryId !== inventory.inventoryId) return false;
      if (review.artifactKind !== "installed-package" || review.inventoryId !== inventory.inventoryId) {
        throw new Error("Installed package capability review did not match the displayed observation.");
      }
      this.setWizard({
        installedPackageCapabilities: {
          ...current.installedPackageCapabilities,
          [instrumentName]: { inventory, review, inspecting: false, confirming: false, error: null },
        },
      });
      if (!await this.wizardRefreshImportMigration()) return false;
      if (this.state.assistant.wizard.importMigration?.status === "ready") {
        const applied = await this.wizardApplyImportMigration();
        if (!applied) return false;
        this.setWizard({ step: "preview" });
      }
      this.pushToast("success", "Installed driver parameters reviewed", instrumentName);
      return true;
    } catch (error) {
      if (this.state.assistant.wizard.draft?.draftId !== inventory.draftId) return false;
      const message = describeError(error);
      this.setWizard({
        installedPackageCapabilities: {
          ...this.state.assistant.wizard.installedPackageCapabilities,
          [instrumentName]: { inventory: null, review: null, inspecting: false, confirming: false, error: message },
        },
      });
      this.pushToast("error", "Installed driver parameter review was refused", message);
      return false;
    }
  };

  wizardConfirmInstalledPackageCapabilities = async (instrumentNames: string[]): Promise<boolean> => {
    for (const instrumentName of [...new Set(instrumentNames)]) {
      if (this.state.assistant.wizard.installedPackageCapabilities[instrumentName]?.review) continue;
      if (!await this.wizardConfirmInstalledPackageCapability(instrumentName)) return false;
    }
    return true;
  };

  wizardApplyImportMigration = async (
    controlDescriptor: DesktopStationControlDescriptorV1 | null = null,
  ): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    const migration = wizard.importMigration;
    if (!draft?.importSource || !migration || migration.status !== "ready" || !migration.model || wizard.importMigrationApplying) {
      return false;
    }
    this.setWizard({ importMigrationApplying: true, error: null });
    try {
      const result = await this.client.call("station.assistant.import.migration.apply", {
        draftId: draft.draftId,
        expectedDraftRevision: draft.revision,
        expectedCandidateRevision: wizard.profileCandidate?.candidateRevision ?? null,
        expectedMigrationSha256: migration.migrationSha256,
        controlDescriptor,
        bindings: migration.bindings.map((binding) => ({
          ...(migration.schemaVersion === "qdevbot.station-import-migration/2"
            ? { artifactKind: (binding as { artifactKind: "source" | "installed-package" }).artifactKind }
            : {}),
          instrumentName: binding.instrumentName,
          importedDriverType: binding.importedDriverType,
          attachmentId: binding.attachmentId,
          driverRevisionId: binding.driverRevisionId,
          reviewId: binding.reviewId,
        })),
      });
      if (this.state.assistant.wizard.draft?.draftId !== draft.draftId) return false;
      this.setWizard({
        draft: result.draft,
        model: structuredClone(result.candidate.model),
        modelCandidateRestored: true,
        profileCandidate: result.candidate,
        candidateStale: false,
        candidateSaving: false,
        importMigration: result.migration,
        importMigrationApplying: false,
        controlDescriptorDraft: result.candidate.controlDescriptor
          ? JSON.stringify(result.candidate.controlDescriptor, null, 2)
          : "",
      });
      this.pushToast("success", "Imported profile prepared", "The exact Library profile and reviewed driver bindings are now locked into the candidate.");
      return true;
    } catch (error) {
      if (this.state.assistant.wizard.draft?.draftId !== draft.draftId) return false;
      this.setWizard({ importMigrationApplying: false });
      if (await this.recoverWizardCasConflict(error)) return false;
      this.wizardFail("Imported profile could not be prepared", error);
      return false;
    }
  };

  wizardStage = async (input: StationAssistantWizardStageInput): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    if (!draft || wizard.mutating) return false;
    this.setWizard({ mutating: true, error: null });
    try {
      // Driver staging records an exact runtime fingerprint. A clean Desktop
      // profile has no selected environment until the bundled managed runtime
      // is installed, so prepare it here just as Project and Tutorial creation
      // do. Laboratory users should not need to discover Settings first.
      await this.ensureRuntimeReady();
      await this.client.call("station.assistant.driver.attachment.stage", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        target: input.target ?? { kind: "add" },
        sourceOrigin: input.sourceOrigin,
        sourceFileName: input.sourceFileName,
        source: input.source,
        moduleName: input.moduleName,
        className: input.className,
        dependencies: input.dependencies,
        evidence: input.evidence,
      });
      await this.refreshWizardAttachments();
      this.setWizard({ mutating: false });
      this.invalidateWizardPreview();
      void this.wizardLoadAudit();
      return true;
    } catch (error) {
      if (await this.recoverWizardCasConflict(error)) return false;
      this.wizardFail("Driver staging failed", error);
      return false;
    }
  };

  wizardDetach = async (attachmentId: string): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    const entry = wizard.attachments.find((candidate) => candidate.attachment.attachmentId === attachmentId);
    if (!draft || !entry || wizard.mutating) return false;
    this.setWizard({ mutating: true, error: null });
    try {
      await this.client.call("station.assistant.driver.attachment.detach", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        attachmentId,
        expectedDriverRevisionId: entry.attachment.driverRevisionId,
      });
      await this.refreshWizardAttachments();
      this.setWizard({ mutating: false });
      this.invalidateWizardPreview();
      void this.wizardLoadAudit();
      return true;
    } catch (error) {
      if (await this.recoverWizardCasConflict(error)) return false;
      this.wizardFail("Driver detach failed", error);
      return false;
    }
  };

  /** Attachment-owned review confirmation with the exact hashes held in state —
   * the component must display the same digest before offering this action. */
  wizardConfirmReview = async (attachmentId: string): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    const entry = wizard.attachments.find((candidate) => candidate.attachment.attachmentId === attachmentId);
    if (!draft || !entry || wizard.mutating) return false;
    this.setWizard({ mutating: true, error: null });
    try {
      await this.client.call("station.assistant.driver.review.confirm", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        attachmentId,
        driverRevisionId: entry.driver.driverRevisionId,
        sourceSha256: entry.driver.sourceSha256,
        reviewedDigest: entry.driver.reviewedDigest,
        policyRevision: "qdevbot.driver-review/1",
        confirmed: true,
      });
      await this.refreshWizardAttachments();
      this.setWizard({ mutating: false });
      this.invalidateWizardPreview();
      void this.wizardLoadAudit();
      return true;
    } catch (error) {
      if (await this.recoverWizardCasConflict(error)) return false;
      this.wizardFail("Review confirmation failed", error);
      return false;
    }
  };

  /** Count of model instruments with a confirmed capability review (UI gate
   * for Preview): every model instrument needs an exact review for the
   * current draft revision + model before a preview may be generated. */
  wizardCapabilityReviewProgress = (): { reviewed: number; total: number } => {
    const wizard = this.state.assistant.wizard;
    const total = wizard.model.instruments.length;
    const reviewed = wizard.model.instruments.filter((instrument) => {
      if (wizard.capabilities[instrument.name]?.review) return true;
      if (wizard.importMigration?.schemaVersion !== "qdevbot.station-import-migration/2") return false;
      return wizard.importMigration.bindings.some((binding) => (
        binding.artifactKind === "installed-package" && binding.instrumentName === instrument.name &&
        Boolean(binding.capabilityInventoryId && binding.capabilityReviewId && binding.reviewedParameterPathsSha256)
      ));
    }).length;
    return { reviewed, total };
  };

  /**
   * Recover exact, durable capability reviews for the current draft revision,
   * structured model, source review, and runtime. The list result is only an
   * index: every entry is fetched and cross-checked before it can satisfy the
   * UI gate. Empty/stale/malformed results clear all capability state and ask
   * for re-inspection; partial exact recovery keeps only the proven entries.
   */
  wizardRestoreCapabilityReviews = (): Promise<boolean> => {
    if (this.wizardCapabilityRecoveryPromise) return this.wizardCapabilityRecoveryPromise;
    const operation = this.performWizardCapabilityRecovery();
    this.wizardCapabilityRecoveryPromise = operation;
    void operation.finally(() => {
      if (this.wizardCapabilityRecoveryPromise === operation) this.wizardCapabilityRecoveryPromise = null;
    });
    return operation;
  };

  private async performWizardCapabilityRecovery(): Promise<boolean> {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    if (!draft || wizard.model.instruments.length === 0) return false;
    const model = structuredClone(wizard.model);
    const modelSha256 = sha256HexUtf8(canonicalJson(model));
    const packageInstrumentNames = new Set(
      wizard.importMigration?.schemaVersion === "qdevbot.station-import-migration/2"
        ? wizard.importMigration.bindings
            .filter((binding) => binding.artifactKind === "installed-package" && Boolean(binding.capabilityReviewId))
            .map((binding) => binding.instrumentName)
        : [],
    );
    const sourceInstruments = model.instruments.filter((instrument) => !packageInstrumentNames.has(instrument.name));
    const sequence = ++this.wizardCapabilityRecoverySequence;
    this.setWizard({
      capabilities: {},
      capabilityRecovery: { loading: true, attempted: true, recovered: 0, error: null },
    });
    const query = { draftId: draft.draftId, expectedRevision: draft.revision, model };
    try {
      const { capabilities: summaries } = await this.client.call(
        "station.assistant.driver.capability.list",
        query,
      );
      if (sequence !== this.wizardCapabilityRecoverySequence) return false;
      const byInstrument = new Map<string, StationCapabilityReviewSummary>();
      for (const summary of summaries) {
        if (
          byInstrument.has(summary.instrumentName) ||
          !sourceInstruments.some((instrument) => instrument.name === summary.instrumentName) ||
          summary.observationStatus !== "observed" ||
          summary.trustedInventoryCompletion !== false ||
          summary.complete !== false ||
          summary.runtimeVerified !== false
        ) throw new Error("Recovered capability index was inconsistent; re-inspect every instrument.");
        byInstrument.set(summary.instrumentName, summary);
      }

      const recovered = await Promise.all(
        summaries.map(async (summary) => {
          const { capability } = await this.client.call("station.assistant.driver.capability.get", {
            ...query,
            inventoryId: summary.inventoryId,
          });
          return { summary, capability };
        }),
      );
      if (sequence !== this.wizardCapabilityRecoverySequence) return false;
      const current = this.state.assistant.wizard;
      if (
        current.draft?.draftId !== draft.draftId ||
        current.draft.revision !== draft.revision ||
        sha256HexUtf8(canonicalJson(current.model)) !== modelSha256
      ) return false;

      const next: Record<string, StationCapabilityState> = {};
      for (const { summary, capability } of recovered) {
        const instrument = model.instruments.find((candidate) => candidate.name === summary.instrumentName);
        const attachment = current.attachments.find(
          (candidate) => candidate.driver.driverRevisionId === instrument?.driverRevisionId,
        );
        if (!instrument || !attachment || !this.isRecoveredCapabilityExact(summary, capability, modelSha256, attachment)) {
          throw new Error("Recovered capability detail did not match the current model or Driver source; re-inspect every instrument.");
        }
        next[instrument.name] = {
          inventory: capability.inventory,
          review: capability.review,
          inspecting: false,
          confirming: false,
          error: null,
        };
      }

      const missing = sourceInstruments.filter((instrument) => !next[instrument.name]).map((instrument) => instrument.name);
      const error = summaries.length === 0
        ? "No saved capability review matches this draft revision, model, and Driver source. Inspect each instrument once."
        : missing.length > 0
          ? `Recovered ${summaries.length} exact review${summaries.length === 1 ? "" : "s"}; re-inspect: ${missing.join(", ")}.`
          : null;
      this.setWizard({
        capabilities: next,
        capabilityRecovery: { loading: false, attempted: true, recovered: summaries.length, error },
      });
      return summaries.length > 0;
    } catch (error) {
      if (sequence !== this.wizardCapabilityRecoverySequence) return false;
      this.setWizard({
        capabilities: {},
        capabilityRecovery: {
          loading: false,
          attempted: true,
          recovered: 0,
          error: `${describeError(error)} No persisted capability review was accepted; re-inspect every instrument.`,
        },
      });
      return false;
    }
  }

  private isRecoveredCapabilityExact(
    summary: StationCapabilityReviewSummary,
    capability: StationReviewedCapability,
    modelSha256: string,
    attachment: StationAssistantWizardAttachment,
  ): boolean {
    const { inventory, review } = capability;
    return (
      summary.inventoryId === inventory.inventoryId &&
      summary.capabilityReviewId === review.reviewId &&
      summary.sourceReviewId === inventory.reviewId &&
      summary.driverRevisionId === inventory.driverRevisionId &&
      summary.sourceSha256 === inventory.sourceSha256 &&
      summary.runtimeFingerprintHash === inventory.runtimeFingerprintHash &&
      summary.structuredModelSha256 === inventory.structuredModelSha256 &&
      summary.instrumentName === inventory.instrumentName &&
      summary.reviewedParameterPathsSha256 === review.reviewedParameterPathsSha256 &&
      summary.parameterCount === review.allowedParameterPaths.length &&
      inventory.structuredModelSha256 === modelSha256 &&
      inventory.driverRevisionId === attachment.driver.driverRevisionId &&
      inventory.sourceSha256 === attachment.driver.sourceSha256 &&
      inventory.reviewId === attachment.attachment.driverReview?.reviewId &&
      inventory.observationStatus === "observed" &&
      inventory.trustedInventoryCompletion === false &&
      inventory.complete === false &&
      inventory.runtimeVerified === false &&
      inventory.allowedParameterPaths.length === 0 &&
      review.inventoryId === inventory.inventoryId &&
      review.driverRevisionId === inventory.driverRevisionId &&
      review.sourceSha256 === inventory.sourceSha256 &&
      review.runtimeFingerprintHash === inventory.runtimeFingerprintHash &&
      review.structuredModelSha256 === inventory.structuredModelSha256 &&
      review.confirmed === true
    );
  }

  /**
   * Sandboxed capability observation for one model instrument
   * (station.assistant.driver.capability.inspect). The inventory is an
   * UNTRUSTED observation only — never a verified or complete capability set.
   */
  wizardInspectCapability = async (instrumentName: string): Promise<boolean> => {
    if (this.wizardCapabilityRecoveryPromise) await this.wizardCapabilityRecoveryPromise;
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    if (!draft) return false;
    if (wizard.capabilities[instrumentName]?.inspecting) return false;
    const capabilitySequence = this.wizardCapabilityRecoverySequence;
    const modelSha256 = sha256HexUtf8(canonicalJson(wizard.model));
    this.setWizard({
      capabilities: {
        ...wizard.capabilities,
        [instrumentName]: { inventory: null, review: null, inspecting: true, confirming: false, error: null },
      },
    });
    try {
      const { inventory } = await this.client.call("station.assistant.driver.capability.inspect", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        model: wizard.model,
        instrumentName,
      });
      const current = this.state.assistant.wizard;
      if (
        capabilitySequence !== this.wizardCapabilityRecoverySequence ||
        current.draft?.draftId !== draft.draftId ||
        current.draft.revision !== draft.revision ||
        sha256HexUtf8(canonicalJson(current.model)) !== modelSha256
      ) return false;
      this.setWizard({
        capabilities: {
          ...this.state.assistant.wizard.capabilities,
          [instrumentName]: { inventory, review: null, inspecting: false, confirming: false, error: null },
        },
        capabilityRecovery: {
          loading: false,
          attempted: true,
          recovered: Object.values(this.state.assistant.wizard.capabilities).filter((candidate) => candidate.review).length,
          error: null,
        },
      });
      return true;
    } catch (error) {
      if (capabilitySequence !== this.wizardCapabilityRecoverySequence) return false;
      if (await this.recoverWizardCasConflict(error)) return false;
      const message = describeError(error);
      this.setWizard({
        capabilities: {
          ...this.state.assistant.wizard.capabilities,
          [instrumentName]: { inventory: null, review: null, inspecting: false, confirming: false, error: message },
        },
        capabilityRecovery: {
          loading: false,
          attempted: true,
          recovered: Object.values(this.state.assistant.wizard.capabilities).filter((candidate) => candidate.review).length,
          error: null,
        },
      });
      this.pushToast("error", "Capability inspection failed", message);
      return false;
    }
  };

  /**
   * Explicit human review of an untrusted observation
   * (station.assistant.driver.capability.review.confirm). Sends the exact
   * payload: inventory id + sha256 of the canonical-JSON sorted suggested
   * parameter list + confirmed. A refusal invalidates the inventory — a fresh
   * inspection is required.
   */
  wizardConfirmCapabilityReview = async (instrumentName: string): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const entry = wizard.capabilities[instrumentName];
    if (!entry?.inventory || entry.confirming) return false;
    const inventory = entry.inventory;
    const capabilitySequence = this.wizardCapabilityRecoverySequence;
    // Fail closed locally exactly like the backend: only a clean observation
    // may be reviewed.
    if (
      inventory.observationStatus !== "observed" ||
      inventory.truncation !== null ||
      inventory.attempts.length > 0 ||
      inventory.attemptsTruncated ||
      inventory.failureCode !== undefined
    ) {
      const message = "Only a clean but explicitly untrusted observation can be reviewed — re-inspect this instrument.";
      this.setWizard({
        capabilities: { ...wizard.capabilities, [instrumentName]: { ...entry, error: message } },
      });
      return false;
    }
    this.setWizard({
      capabilities: { ...wizard.capabilities, [instrumentName]: { ...entry, confirming: true, error: null } },
    });
    try {
      const { review } = await this.client.call("station.assistant.driver.capability.review.confirm", {
        expectedInventoryId: inventory.inventoryId,
        expectedSuggestedParameterPathsSha256: sha256HexUtf8(
          JSON.stringify([...inventory.suggestedParameterPaths].sort()),
        ),
        confirmed: true,
      });
      const current = this.state.assistant.wizard.capabilities[instrumentName];
      if (
        capabilitySequence !== this.wizardCapabilityRecoverySequence ||
        current?.inventory?.inventoryId !== inventory.inventoryId
      ) return false;
      this.setWizard({
        capabilities: {
          ...this.state.assistant.wizard.capabilities,
          [instrumentName]: { inventory, review, inspecting: false, confirming: false, error: null },
        },
        capabilityRecovery: {
          loading: false,
          attempted: true,
          recovered: Object.values({
            ...this.state.assistant.wizard.capabilities,
            [instrumentName]: { inventory, review, inspecting: false, confirming: false, error: null },
          }).filter((candidate) => candidate.review).length,
          error: null,
        },
      });
      const progress = this.wizardCapabilityReviewProgress();
      if (
        this.state.assistant.wizard.draft?.importSource &&
        progress.total > 0 &&
        progress.reviewed === progress.total
      ) {
        this.setWizard({ step: "preview" });
      }
      return true;
    } catch (error) {
      if (capabilitySequence !== this.wizardCapabilityRecoverySequence) return false;
      if (await this.recoverWizardCasConflict(error)) return false;
      const message = describeError(error);
      this.setWizard({
        capabilities: {
          ...this.state.assistant.wizard.capabilities,
          [instrumentName]: { inventory: null, review: null, inspecting: false, confirming: false, error: message },
        },
      });
      this.pushToast("error", "Capability review refused", message);
      return false;
    }
  };

  /** Local-only model edit. Any edit invalidates an issued preview token, so
   * the preview is dropped and the user is told to re-preview. Model changes
   * also invalidate every capability review (model hash binds the review). */
  wizardSetModel = (model: DesktopStructuredStationV1): void => {
    if (this.state.assistant.wizard.draft?.importSource) {
      this.pushToast("warning", "Imported profile is source-bound", "Edit the Library source and reopen migration instead of changing the derived model.");
      return;
    }
    const hadPreview = Boolean(this.state.assistant.wizard.preview);
    this.wizardPreviewSequence += 1;
    this.wizardCandidateSequence += 1;
    this.invalidateWizardCapabilityRecovery();
    this.setWizard({
      model,
      modelCandidateRestored: false,
      candidateStale: true,
      preview: null,
      previewLoading: false,
      capabilities: {},
      capabilityRecovery: { loading: false, attempted: false, recovered: 0, error: null },
    });
    if (hadPreview) {
      this.pushToast("info", "Preview cleared", "The Station model changed after the preview was generated; generate a fresh preview before committing.");
    }
  };

  wizardSetControlDescriptorDraft = (controlDescriptorDraft: string): void => {
    if (
      this.state.assistant.wizard.draft?.importSource &&
      this.state.assistant.wizard.importMigration?.controlDescriptorSha256 !== null
    ) {
      this.pushToast("warning", "Imported safety configuration is source-bound", "The migrated descriptor must remain byte-bound to the imported Library Station.");
      return;
    }
    const hadPreview = Boolean(this.state.assistant.wizard.preview);
    this.wizardPreviewSequence += 1;
    this.wizardCandidateSequence += 1;
    this.setWizard({ controlDescriptorDraft, preview: null, previewLoading: false, candidateStale: true });
    if (hadPreview) {
      this.pushToast(
        "info",
        "Preview cleared",
        "The control descriptor changed after preview; generate a fresh preview before committing.",
      );
    }
  };

  wizardSaveCandidate = async (
    explicitControlDescriptor?: DesktopStationControlDescriptorV1 | null,
  ): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    if (!draft || wizard.candidateSaving) return false;
    let controlDescriptor: DesktopStationControlDescriptorV1 | null;
    if (explicitControlDescriptor !== undefined) {
      controlDescriptor = explicitControlDescriptor;
    } else if (!wizard.controlDescriptorDraft.trim()) {
      controlDescriptor = null;
    } else {
      try {
        controlDescriptor = JSON.parse(wizard.controlDescriptorDraft) as DesktopStationControlDescriptorV1;
      } catch {
        this.pushToast("warning", "Control descriptor needs attention", "Fix the control descriptor JSON before saving the Station profile.");
        return false;
      }
    }
    if (draft.importSource) {
      if (
        wizard.profileCandidate?.schemaVersion === "qdevbot.station-assistant-candidate/2" &&
        wizard.profileCandidate.importAuthority?.migrationSha256 === wizard.importMigration?.migrationSha256 &&
        !wizard.candidateStale &&
        canonicalJson(wizard.profileCandidate.controlDescriptor) === canonicalJson(controlDescriptor)
      ) return true;
      return this.wizardApplyImportMigration(controlDescriptor);
    }
    const sequence = ++this.wizardCandidateSequence;
    this.setWizard({ candidateSaving: true, error: null });
    try {
      const result = await this.client.call("station.assistant.candidate.save", {
        draftId: draft.draftId,
        expectedDraftRevision: draft.revision,
        expectedCandidateRevision: wizard.profileCandidate?.candidateRevision ?? null,
        model: wizard.model,
        controlDescriptor,
      });
      const current = this.state.assistant.wizard;
      if (sequence !== this.wizardCandidateSequence) {
        if (current.draft?.draftId === draft.draftId) {
          this.setWizard(current.draft.revision === result.draft.revision
            ? {
                profileCandidate: result.candidate,
                candidateStale: true,
                candidateSaving: false,
                modelCandidateRestored: false,
              }
            : { candidateSaving: false });
        }
        return false;
      }
      if (current.draft?.draftId !== draft.draftId) return false;
      this.setWizard({
        draft: result.draft,
        model: structuredClone(result.candidate.model),
        controlDescriptorDraft: result.candidate.controlDescriptor
          ? JSON.stringify(result.candidate.controlDescriptor, null, 2)
          : "",
        profileCandidate: result.candidate,
        candidateStale: false,
        candidateSaving: false,
        modelCandidateRestored: true,
      });
      return true;
    } catch (error) {
      const current = this.state.assistant.wizard;
      if (current.draft?.draftId !== draft.draftId) return false;
      if (await this.recoverWizardCandidateCasConflict(error, draft.draftId, draft.revision)) return false;
      if (sequence !== this.wizardCandidateSequence) {
        const message = describeError(error);
        this.setWizard({ candidateSaving: false, error: message });
        this.pushToast("error", "Profile save failed — latest edits kept", message);
        return false;
      }
      this.setWizard({ candidateSaving: false });
      if (await this.recoverWizardCasConflict(error)) return false;
      this.wizardFail("Profile save failed", error);
      return false;
    }
  };

  wizardPreview = async (controlDescriptor?: DesktopStationControlDescriptorV1): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    if (!draft || wizard.previewLoading) return false;
    // Product gate: a preview is only generated once EVERY model instrument
    // has an explicit capability review for the current draft + model.
    const progress = this.wizardCapabilityReviewProgress();
    if (progress.reviewed < progress.total) {
      this.pushToast(
        "warning",
        "Capability review required",
        `${progress.reviewed} of ${progress.total} instruments reviewed — inspect and confirm every instrument's capabilities before previewing.`,
      );
      return false;
    }
    const sequence = (this.wizardPreviewSequence += 1);
    this.setWizard({ previewLoading: true, error: null });
    try {
      if (!await this.wizardSaveCandidate(controlDescriptor ?? null)) {
        if (sequence === this.wizardPreviewSequence) this.setWizard({ previewLoading: false });
        return false;
      }
      const { preview } = await this.client.call("station.assistant.profile.preview", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
      });
      if (sequence !== this.wizardPreviewSequence) return false;
      this.setWizard({ preview, previewLoading: false, step: "preview" });
      return true;
    } catch (error) {
      if (sequence !== this.wizardPreviewSequence) return false;
      if (await this.recoverWizardCasConflict(error)) return false;
      this.wizardFail("Preview failed", error);
      return false;
    }
  };

  wizardCommit = async (): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    const draft = wizard.draft;
    const token = wizard.preview?.validationToken;
    if (!draft || !token || wizard.committing) return false;
    this.setWizard({ committing: true, error: null });
    try {
      const { revision } = await this.client.call("station.assistant.revision.commit", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        validationToken: token,
      });
      this.setWizard({ revision, committing: false, step: "done", promotion: null });
      this.pushToast("success", "Immutable Station revision committed", revision.stationRevisionId.slice(0, 12));
      void this.wizardLoadAudit();
      void this.wizardLoadRevisions();
      return true;
    } catch (error) {
      if (await this.recoverWizardCasConflict(error)) return false;
      this.wizardFail("Commit failed", error);
      return false;
    }
  };

  /** Adapter-scoped committed revisions (station.revision.list) — the
   * discovery path that survives restart; prefs only hold the draftId. */
  wizardLoadRevisions = async (): Promise<void> => {
    this.setWizard({ revisionsLoading: true });
    try {
      const { revisions } = await this.client.call("station.revision.list", {});
      this.setWizard({ revisions, revisionsLoading: false });
    } catch (error) {
      this.wizardFail("Revision list failed", error);
    }
  };

  /** Promote a committed revision into the Station Library. The revision is
   * NOT a usable Station until this succeeds; the Library list refreshes from
   * the adapter afterwards. */
  wizardPromoteRevision = async (stationRevisionId: string): Promise<boolean> => {
    const wizard = this.state.assistant.wizard;
    if (wizard.promoting) return false;
    this.setWizard({ promoting: true, error: null });
    try {
      const { station, promotion } = await this.client.call("station.revision.promote", { stationRevisionId });
      this.setWizard({ promoting: false, promotion: { station, evidence: promotion } });
      this.pushToast("success", "Station saved to Library", `${station.name} (${promotion.controlReadiness})`);
      await Promise.all([this.loadStations(), this.wizardLoadRevisions()]);
      return true;
    } catch (error) {
      if (await this.recoverWizardCasConflict(error)) return false;
      this.wizardFail("Promotion failed", error);
      return false;
    }
  };

  /** Step navigation (components gate which transitions are offered). */
  wizardGoToStep = (step: StationAssistantWizardStep): void => {
    this.setWizard({ step });
    if (step === "capability" && this.state.assistant.wizard.model.instruments.length > 0) {
      const packageInstrumentNames = new Set(
        this.state.assistant.wizard.importMigration?.schemaVersion === "qdevbot.station-import-migration/2"
          ? this.state.assistant.wizard.importMigration.bindings
              .filter((binding) => binding.artifactKind === "installed-package" && Boolean(binding.capabilityReviewId))
              .map((binding) => binding.instrumentName)
          : [],
      );
      if (this.state.assistant.wizard.model.instruments.some((instrument) => !packageInstrumentNames.has(instrument.name))) {
        void this.wizardRestoreCapabilityReviews();
      } else {
        this.setWizard({
          capabilityRecovery: {
            loading: false,
            attempted: true,
            recovered: packageInstrumentNames.size,
            error: null,
          },
        });
      }
    }
  };

  /** Back to the Draft step; the persisted lastDraftId survives for resume. */
  wizardReset = (): void => {
    this.invalidateWizardCapabilityRecovery();
    const current = this.state.assistant.wizard;
    const reset = emptyStationAssistantWizard(current.lastDraftId);
    this.set({
      assistant: {
        ...this.state.assistant,
        wizard: {
          ...reset,
          drafts: current.drafts,
          draftsLoading: current.draftsLoading,
          draftsError: current.draftsError,
          revisions: current.revisions,
        },
      },
    });
    void this.wizardListDrafts();
  };

  /** Register a remote InstrMCP endpoint as a Station. */
  addStationEndpoint = async (input: { name: string; endpoint: DesktopMcpEndpoint }): Promise<boolean> => {    if (!this.allowRecoveredAction("Adding an InstrMCP endpoint")) return false;
    try {
      const { station } = await this.client.call("station.endpoint.add", input);
      this.set({ stations: [...this.state.stations, station] });
      this.pushToast("success", "Endpoint added", station.name);
      return true;
    } catch (error) {
      this.pushToast("error", "Adding endpoint failed", describeError(error));
      return false;
    }
  };

  refreshRuntime = async (): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const projectId = project.projectId;
    const sequence = (this.runtimeStatusSequence += 1);
    const { runtime } = await this.client.call("runtime.status", { projectId: project.projectId });
    if (sequence !== this.runtimeStatusSequence || this.state.project?.projectId !== projectId) return;
    this.set({ runtime });
    this.hydrateControlFrontend(runtime);
  };

  // ---------- Project → Experiment → Session selection ----------

  manageExperiment = async (experiment: DesktopExperimentSummary, action: DesktopLibraryAction): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    try {
      const { experiment: updated } = await this.client.call("experiment.manage", {
        projectId: project.projectId,
        experimentId: experiment.experimentId,
        action,
      });
      const nextProject = {
        ...project,
        experiments: project.experiments.map((candidate) => candidate.experimentId === updated.experimentId ? updated : candidate),
      };
      const hidden = Boolean(updated.archivedAt || updated.deletedAt);
      this.set({
        project: nextProject,
        ...(hidden && this.state.selection.experimentId === updated.experimentId
          ? { selection: { experimentId: null, sessionId: null }, agentSessionId: null }
          : {}),
      });
    } catch (error) {
      this.pushToast("error", "Experiment management failed", describeError(error));
    }
  };

  manageSession = async (
    experiment: DesktopExperimentSummary,
    session: DesktopSessionSummary,
    action: DesktopLibraryAction,
  ): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    try {
      const { session: updated } = await this.client.call("session.manage", {
        projectId: project.projectId,
        experimentId: experiment.experimentId,
        sessionId: session.sessionId,
        action,
      });
      const nextProject = {
        ...project,
        experiments: project.experiments.map((candidate) => candidate.experimentId === experiment.experimentId
          ? { ...candidate, sessions: candidate.sessions.map((item) => item.sessionId === updated.sessionId ? updated : item) }
          : candidate),
      };
      const hidden = Boolean(updated.archivedAt || updated.deletedAt);
      this.set({
        project: nextProject,
        ...(hidden && this.state.selection.sessionId === updated.sessionId
          ? { selection: { experimentId: experiment.experimentId, sessionId: null }, agentSessionId: null }
          : {}),
      });
    } catch (error) {
      this.pushToast("error", "Session management failed", describeError(error));
    }
  };

  toggleExperiment = (experimentId: string): void => {
    const expanded = this.state.expandedExperiments.includes(experimentId)
      ? this.state.expandedExperiments.filter((id) => id !== experimentId)
      : [...this.state.expandedExperiments, experimentId];
    this.set({ expandedExperiments: expanded });
  };

  selectExperiment = (experiment: DesktopExperimentSummary): void => {
    this.externalDataSequence += 1;
    this.provenanceLoadSequence += 1;
    this.client.setSessionContext(null);
    this.set({
      ...this.viewFor(null),
      selection: { experimentId: experiment.experimentId, sessionId: null },
      notebookTab: "notebook",
      agentSessionId: null,
      measurements: this.state.measurementsByExperiment[experiment.experimentId] ?? {},
      measurementRetention: this.state.measurementRetentionByExperiment[experiment.experimentId] ?? { measurementsTruncated: false },
      provenance: { experimentId: experiment.experimentId, entries: [], loading: false, error: null },
      externalData: { loading: false, sourcePath: "", sourceType: null, preview: null, error: null },
    });
    void this.loadDashboardLayout(experiment.experimentId);
    void this.loadNotebook(experiment.experimentId);
  };

  selectSession = (experiment: DesktopExperimentSummary, session: DesktopSessionSummary): void => {
    // User selection is a routing-context change; the Session's view is
    // hydrated from the backend (epoch-guarded against late responses).
    this.client.setSessionContext(session.sessionId);
    const experimentChanged = this.state.selection.experimentId !== experiment.experimentId;
    if (experimentChanged) {
      this.externalDataSequence += 1;
      this.provenanceLoadSequence += 1;
    }
    this.set({
      ...this.viewFor(session.sessionId),
      selection: { experimentId: experiment.experimentId, sessionId: session.sessionId },
      notebookTab: "notebook",
      agentSessionId: session.sessionId,
      measurements: this.state.measurementsByExperiment[experiment.experimentId] ?? {},
      measurementRetention: this.state.measurementRetentionByExperiment[experiment.experimentId] ?? { measurementsTruncated: false },
      ...(experimentChanged
        ? {
            provenance: { experimentId: experiment.experimentId, entries: [], loading: false, error: null },
            externalData: { loading: false, sourcePath: "", sourceType: null, preview: null, error: null },
          }
        : {}),
    });
    void this.hydrateSessionView(experiment, session);
    if (this.state.dashboard.experimentId !== experiment.experimentId) {
      void this.loadDashboardLayout(experiment.experimentId);
    }
    void this.loadNotebook(experiment.experimentId);
  };

  /** Select the standalone Project Agent view (no Session). */
  selectProjectAgent = (): void => {
    this.client.setSessionContext(null);
    this.set({ ...this.viewFor(null), selection: { experimentId: this.state.selection.experimentId, sessionId: null }, agentSessionId: null });
  };

  resumeSession = async (
    experiment: DesktopExperimentSummary,
    session: DesktopSessionSummary,
    confirmConcurrentAnalysis = false,
    confirmIdentityQueries = false,
    reportError = true,
  ): Promise<boolean> => {
    const project = this.state.project;
    const sessionAttached = session.kernelMode === "control"
      ? this.state.runtime?.controlSessionId === session.sessionId
      : this.state.analysisKernel?.sessionId === session.sessionId;
    if (!project || !session.qdevbotSessionRef || sessionAttached) return false;
    const resumesControl = session.kernelMode === "control";
    if (resumesControl && controlRetirement(this.state.safety, experiment.experimentId)) {
      if (reportError) this.pushToast("warning", "Start a new Experiment for control", RETIRED_CONTROL_REASON);
      return false;
    }
    if (resumesControl) {
      this.pendingControlExperimentId = experiment.experimentId;
      this.pendingControlSessionId = null;
      this.set({ controlFrontend: null });
    }
    try {
      const result = await this.client.call("session.resume", {
        sessionRef: session.qdevbotSessionRef,
        sourceSessionId: session.sessionId,
        projectPath: project.path,
        experimentId: experiment.experimentId,
        ...(session.profile ? { profile: session.profile } : {}),
        ...(confirmConcurrentAnalysis ? { confirmConcurrentAnalysis: true } : {}),
        ...(confirmIdentityQueries ? { confirmIdentityQueries: true } : {}),
      });
      const updatedProject: DesktopProjectSummary = {
        ...project,
        experiments: project.experiments.map((candidate) =>
          candidate.experimentId !== experiment.experimentId
            ? candidate
            : {
                ...candidate,
                sessions: candidate.sessions
                  .map((item) => item.sessionId === session.sessionId && ["starting", "running"].includes(item.status)
                    ? { ...item, status: "interrupted" as const, endedAt: result.session.startedAt }
                    : item)
                  .concat(candidate.sessions.some((item) => item.sessionId === result.session.sessionId)
                    ? []
                    : [result.session])
                  .map((item) => item.sessionId === result.session.sessionId ? result.session : item),
              },
        ),
      };
      this.client.setSessionContext(result.session.sessionId);
      const key = result.session.sessionId;
      const bucket = this.state.viewBySession[key] ?? emptySessionView();
      const attachedBucket: SessionViewState = {
        ...bucket,
        agentError: null,
        agentUnavailable: false,
      };
      this.set({
        project: updatedProject,
        runtime: result.runtime,
        selection: { experimentId: experiment.experimentId, sessionId: result.session.sessionId },
        notebookTab: "notebook",
        agentSessionId: result.session.sessionId,
        viewBySession: {
          ...this.state.viewBySession,
          [key]: { ...attachedBucket, hydrating: true, hydrateError: null },
        },
        stream: attachedBucket.stream,
        harness: attachedBucket.harness,
        turnActive: attachedBucket.turnActive,
        agentError: null,
        agentUnavailable: false,
        sessionViewUnavailable: false,
      });
      await this.hydrateSessionView(experiment, result.session);
      return true;
    } catch (error) {
      if (reportError) this.pushToast("error", "Resume Session failed", describeError(error));
      if (resumesControl && this.state.controlFrontend?.experimentId === experiment.experimentId) {
        this.set({ controlFrontend: null });
      }
      return false;
    } finally {
      if (resumesControl && this.pendingControlExperimentId === experiment.experimentId) {
        this.pendingControlExperimentId = null;
        this.pendingControlSessionId = null;
      }
    }
  };

  /** Switch the conversation and its routing context in the same state update. */
  private viewFor(sessionId: string | null): Partial<DesktopState> {
    const view = this.state.viewBySession[this.eventKey(sessionId)];
    return {
      stream: view?.stream ?? [],
      turnActive: view?.turnActive ?? false,
      harness: view?.harness ?? null,
      approval: view?.approval ?? { pending: false },
      agentError: view?.agentError ?? null,
      agentUnavailable: view?.agentUnavailable ?? false,
      sessionViewUnavailable:
        sessionId !== null && Boolean(view?.hydrateError || (view && !view.hydrating && !view.hydrated)),
    };
  }

  /**
   * Hydrate a Session's view from the backend. Each Session owns its request
   * token and mutation generation: a late A response may update only A, live
   * events that arrived while loading are preserved, and /clear wins over an
   * older hydration response.
   */
  hydrateSessionView = async (experiment: DesktopExperimentSummary, session: DesktopSessionSummary): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    const key = session.sessionId;
    const requestId = (this.hydrateRequestSequence += 1);
    this.latestHydrateBySession.set(key, requestId);
    const before = this.state.viewBySession[key] ?? emptySessionView();
    const baseGeneration = before.generation;
    const loading: SessionViewState = { ...before, hydrating: true, hydrateError: null };
    this.set({ viewBySession: { ...this.state.viewBySession, [key]: loading } });
    if (this.contextKey() === key) this.set({ sessionViewUnavailable: false });
    try {
      const view = await this.client.call("session.view.get", {
        projectId: project.projectId,
        experimentId: experiment.experimentId,
        sessionId: key,
      });
      if (this.latestHydrateBySession.get(key) !== requestId) return;
      const persisted: StreamItem[] = view.items.map((item) =>
        item.kind === "tool"
          ? {
              kind: "tool",
              id: (streamSeq += 1),
              sourceId: item.id,
              toolCallId: item.toolCallId,
              name: item.name,
              input: item.input,
              output: item.output,
              isError: item.isError,
              status: item.status,
            }
          : { kind: item.kind, id: (streamSeq += 1), sourceId: item.id, text: item.text },
      );
      const bucket = this.state.viewBySession[key] ?? emptySessionView();
      let stream = persisted;
      if (bucket.clearedGeneration > baseGeneration) {
        stream = bucket.stream;
      } else if (bucket.generation !== baseGeneration || bucket.stream.length > 0) {
        stream = [...persisted];
        for (const live of bucket.stream) {
          const sourceIndex = live.sourceId
            ? stream.findIndex((item) => item.sourceId === live.sourceId)
            : -1;
          if (sourceIndex >= 0) {
            // The same persisted item received a delta/update while the read
            // was in flight. Preserve the newer local projection in-place.
            stream[sourceIndex] = live;
            continue;
          }
          if (live.kind === "tool") {
            const toolIndex = stream.findIndex(
              (item) => item.kind === "tool" && item.toolCallId === live.toolCallId,
            );
            if (toolIndex >= 0) stream[toolIndex] = live;
            else stream.push(live);
            continue;
          }
          const sameText = stream.some(
            (item) => item.kind === live.kind && "text" in item && item.text === live.text,
          );
          if (sameText) continue;
          let compatibleIndex = -1;
          for (let index = stream.length - 1; index >= 0; index -= 1) {
            const item = stream[index];
            if (item.kind === live.kind && "text" in item && live.text.startsWith(item.text)) {
              compatibleIndex = index;
              break;
            }
          }
          if (compatibleIndex >= 0) stream[compatibleIndex] = live;
          else stream.push(live);
        }
      }
      const merged: SessionViewState = {
        ...bucket,
        stream,
        harness: bucket.harness ?? view.harness,
        approval: bucket.approval.pending ? bucket.approval : view.harness.approval,
        generation: bucket.generation + 1,
        hydrated: true,
        hydrating: false,
        hydrateError: null,
      };
      this.set({ viewBySession: { ...this.state.viewBySession, [key]: merged } });
      if (this.contextKey() === key) {
        this.set({
          stream,
          sessionViewUnavailable: false,
          turnActive: merged.turnActive,
          harness: merged.harness,
          approval: merged.approval,
          agentError: merged.agentError,
          agentUnavailable: merged.agentUnavailable,
        });
      }
    } catch (error) {
      if (this.latestHydrateBySession.get(key) !== requestId) return;
      const bucket = this.state.viewBySession[key] ?? emptySessionView();
      const message = describeError(error);
      const failed: SessionViewState = {
        ...bucket,
        hydrating: false,
        hydrateError: message,
      };
      this.set({ viewBySession: { ...this.state.viewBySession, [key]: failed } });
      if (this.contextKey() === key) {
        this.set({ sessionViewUnavailable: true });
        if (!isMissingPersistentSessionHistoryMessage(message)) {
          this.pushToast("warning", "Session view unavailable", message);
        }
      }
    }
  };

  // ---------- agent interaction ----------

  startProjectAgent = async (): Promise<void> => {
    const { project, selection, busy, harness } = this.state;
    if (!project || busy || selection.sessionId || harness || this.state.safety?.safetyLock ||
        this.state.runtime?.controlExperimentId || this.state.runtime?.safetyLock) return;
    const stillSelected = () => this.state.screen === "workspace" &&
      this.state.project?.projectId === project.projectId && !this.state.selection.sessionId;
    this.set({ busy: true });
    try {
      const current = await this.client.call("desktop.state.get", {});
      if (!stillSelected() || this.state.harness) return;
      if (current.project?.projectId !== project.projectId || current.selection.sessionId ||
          current.runtime.controlExperimentId || current.runtime.safetyLock || current.safety?.safetyLock) {
        this.pushToast("warning", "Project changed", "Check the active Project and Session before starting the Agent.");
        return;
      }
      if (current.harness) {
        this.set({ harness: current.harness, turnActive: current.harness.execution.agentTurnRunning,
          approval: current.harness.approval, agentError: null, agentUnavailable: false });
        this.syncCurrentBucket();
        return;
      }
      this.client.setSessionContext(null);
      this.set({ agentError: null });
      const result = await this.client.call("initialize", { projectPath: project.path });
      if (stillSelected()) this.set({ runtime: result.runtime });
    } catch (error) {
      if (stillSelected()) this.set({ agentError: describeError(error) });
    } finally {
      this.set({ busy: false });
    }
  };

  sendPrompt = async (text: string): Promise<boolean> => {
    const trimmed = text.trim();
    if (!trimmed || (!this.state.selection.sessionId && !this.state.harness)) return false;
    const selectedExperiment = this.state.project?.experiments.find(
      (experiment) => experiment.experimentId === this.state.selection.experimentId,
    );
    const selectedSession = selectedExperiment?.sessions.find(
      (session) => session.sessionId === this.state.selection.sessionId,
    );
    const view = this.state.viewBySession[this.contextKey()];
    if (
      this.state.selection.sessionId &&
      (selectedSession?.status !== "running" || this.state.sessionViewUnavailable || view?.hydrating)
    ) {
      this.pushToast("warning", "Resume required", "Resume this Session and wait for its history before sending a prompt.");
      return false;
    }
    const wasTurnActive = this.state.turnActive;
    this.client.setSessionContext(this.state.selection.sessionId);
    this.set({
      stream: [...this.state.stream, { kind: "user", id: (streamSeq += 1), text: trimmed }],
      turnActive: true,
      agentError: null,
    });
    this.syncCurrentBucket();
    try {
      await this.client.call("prompt", { text: trimmed });
      if (!wasTurnActive && trimmed.startsWith("/")) {
        this.set({ turnActive: false });
        this.syncCurrentBucket();
      }
      return true;
    } catch (error) {
      this.set({ agentError: describeError(error), turnActive: wasTurnActive });
      this.syncCurrentBucket();
      return false;
    }
  };

  abort = async (): Promise<void> => {
    if (this.state.abortInFlight) return;
    const sessionId = this.state.selection.sessionId;
    const key = this.eventKey(sessionId);
    const wasTurnActive = this.contextKey() === key
      ? this.state.turnActive
      : (this.state.viewBySession[key]?.turnActive ?? false);
    this.set({ abortInFlight: true });
    try {
      this.client.setSessionContext(sessionId);
      await this.client.call("abort", {});
      const bucket = this.state.viewBySession[key] ?? emptySessionView();
      const stopped = wasTurnActive
        ? { kind: "status" as const, id: (streamSeq += 1), text: "Stopped by user." }
        : null;
      this.set({
        ...(this.contextKey() === key
          ? {
              turnActive: false,
              ...(stopped ? { stream: [...this.state.stream, stopped] } : {}),
            }
          : {}),
        viewBySession: {
          ...this.state.viewBySession,
          [key]: {
            ...bucket,
            turnActive: false,
            ...(stopped ? { stream: [...bucket.stream, stopped] } : {}),
          },
        },
      });
    } catch (error) {
      this.set({ agentError: describeError(error) });
    } finally {
      this.set({ abortInFlight: false });
    }
  };

  requestCompletion = async (text: string, cursor: number): Promise<Array<{ value: string; description: string }>> => {
    try {
      const { candidates } = await this.client.call("complete", { text, cursor });
      return candidates;
    } catch {
      return [];
    }
  };

  // ---------- settings (BYOK) ----------

  loadSettings = async (): Promise<void> => {
    if (this.settingsLoadPromise) return this.settingsLoadPromise;
    this.set({ settings: { ...this.state.settings, loading: true, error: null } });
    const loading = Promise.all([
      this.client.call("config.get", {}),
      this.client.call("model.list", {}),
    ]).then(([config, models]) => {
      this.set({
        settings: {
          ...this.state.settings,
          loading: false,
          providers: config.configuredProviders,
          defaultModel: config.defaultModel,
          thinkingLevel: config.thinkingLevel,
          environment: config.environment,
          models: models.models,
        },
      });
    }).catch((error: unknown) => {
      this.set({ settings: { ...this.state.settings, loading: false, error: describeError(error) } });
    });
    this.settingsLoadPromise = loading;
    try {
      await loading;
    } finally {
      if (this.settingsLoadPromise === loading) this.settingsLoadPromise = null;
    }
  };

  saveProvider = async (input: {
    provider: string;
    baseUrl?: string;
    apiKey: string;
    defaultModel: string;
    thinkingLevel: DesktopThinkingLevel;
  }): Promise<boolean> => {
    this.set({ settings: { ...this.state.settings, saving: true, error: null } });
    try {
      const result = await this.client.call("config.saveProvider", input);
      await this.loadSettings();
      this.set({
        settings: {
          ...this.state.settings,
          defaultModel: result.defaultModel,
          thinkingLevel: result.thinkingLevel,
        },
      });
      this.pushToast(
        "success",
        "Provider saved",
        `${result.provider} → ${result.defaultModel} (effort: ${result.thinkingLevel}). Stored in ~/.qdevbot/config/.`,
      );
      return true;
    } catch (error) {
      this.set({
        settings: { ...this.state.settings, saving: false, error: describeError(error) },
      });
      return false;
    } finally {
      this.set({ settings: { ...this.state.settings, saving: false } });
    }
  };

  verifyProvider = async (provider: string): Promise<DesktopResponsePayloads["config.verifyProvider"] | null> => {
    try {
      const result = await this.client.call("config.verifyProvider", { provider });
      if (result.credentialAccepted && result.reachable) {
        this.pushToast("success", "Provider verified", `${provider}: ${result.message} (${result.latencyMs} ms)`);
      } else {
        this.pushToast("warning", "Verification issue", `${provider}: ${result.message}`);
      }
      return result;
    } catch (error) {
      this.pushToast("error", "Verification failed", describeError(error));
      return null;
    }
  };

  removeProvider = async (provider: string): Promise<boolean> => {
    try {
      await this.client.call("config.removeProvider", { provider, confirm: true });
      await this.loadSettings();
      this.pushToast("info", "Provider removed", `${provider} credentials deleted from ~/.qdevbot/config/.`);
      return true;
    } catch (error) {
      this.pushToast("error", "Removal failed", describeError(error));
      return false;
    }
  };

  filterModels = async (provider?: string): Promise<void> => {
    try {
      const { models } = await this.client.call("model.list", provider ? { provider } : {});
      this.set({ settings: { ...this.state.settings, models, modelFilter: provider } });
    } catch (error) {
      this.set({ settings: { ...this.state.settings, error: describeError(error) } });
    }
  };

  loadSafetyProviderPackages = async (force = false): Promise<void> => {
    if (this.safetyProviderPackagesLoadPromise) {
      await this.safetyProviderPackagesLoadPromise;
      if (!force) return;
    }
    this.set({
      safetyProviderPackages: { ...this.state.safetyProviderPackages, loading: true, error: null },
    });
    const loading = this.client.call("station.safetyProvider.package.list", {}).then(({ packages }) => {
      this.set({
        safetyProviderPackages: {
          ...this.state.safetyProviderPackages,
          loading: false,
          packages,
        },
      });
    }).catch((error: unknown) => {
      this.set({
        safetyProviderPackages: {
          ...this.state.safetyProviderPackages,
          loading: false,
          error: describeError(error),
        },
      });
    });
    this.safetyProviderPackagesLoadPromise = loading;
    try {
      await loading;
    } finally {
      if (this.safetyProviderPackagesLoadPromise === loading) this.safetyProviderPackagesLoadPromise = null;
    }
  };

  reviewSafetyProviderPackage = async (sourcePath: string): Promise<boolean> => {
    const path = sourcePath.trim();
    if (!path) return false;
    const sequence = (this.safetyProviderReviewSequence += 1);
    this.set({
      safetyProviderPackages: {
        ...this.state.safetyProviderPackages,
        reviewing: true,
        review: null,
        error: null,
      },
    });
    try {
      const { review } = await this.client.call("station.safetyProvider.package.review", { sourcePath: path });
      if (sequence !== this.safetyProviderReviewSequence) return false;
      this.set({
        safetyProviderPackages: {
          ...this.state.safetyProviderPackages,
          reviewing: false,
          review,
        },
      });
      return true;
    } catch (error) {
      if (sequence !== this.safetyProviderReviewSequence) return false;
      this.set({
        safetyProviderPackages: {
          ...this.state.safetyProviderPackages,
          reviewing: false,
          error: describeError(error),
        },
      });
      return false;
    }
  };

  installSafetyProviderPackage = async (): Promise<boolean> => {
    const review = this.state.safetyProviderPackages.review;
    if (!review) return false;
    this.safetyProviderReviewSequence += 1;
    if (Date.parse(review.expiresAt) <= Date.now()) {
      this.set({
        safetyProviderPackages: {
          ...this.state.safetyProviderPackages,
          review: null,
          error: "This safety provider review expired. Review the package again before installing.",
        },
      });
      return false;
    }
    this.set({
      safetyProviderPackages: {
        ...this.state.safetyProviderPackages,
        installing: true,
        review: null,
        error: null,
      },
    });
    try {
      const { package: installedPackage } = await this.client.call("station.safetyProvider.package.install", {
        reviewToken: review.reviewToken,
        confirmed: true,
      });
      this.set({
        safetyProviderPackages: {
          ...this.state.safetyProviderPackages,
          installing: false,
          review: null,
          packages: [
            installedPackage,
            ...this.state.safetyProviderPackages.packages.filter((entry) => (
              entry.providerId !== installedPackage.providerId
              || entry.providerRevision !== installedPackage.providerRevision
            )),
          ],
        },
      });
      await this.loadSafetyProviderPackages(true);
      this.pushToast("success", "Safety provider installed", `${review.providerId} · ${review.providerRevision.slice(0, 12)}…`);
      return true;
    } catch (error) {
      this.set({
        safetyProviderPackages: {
          ...this.state.safetyProviderPackages,
          installing: false,
          review: null,
          error: `${describeError(error)} Review the package again before retrying.`,
        },
      });
      return false;
    }
  };

  clearSafetyProviderPackageReview = (): void => {
    this.safetyProviderReviewSequence += 1;
    this.set({
      safetyProviderPackages: {
        ...this.state.safetyProviderPackages,
        reviewing: false,
        review: null,
        error: null,
      },
    });
  };

  loadInstrMcpConfig = async (): Promise<void> => {
    if (!this.state.project) return;
    this.set({ instrMcpConfig: { ...this.state.instrMcpConfig, loading: true, error: null } });
    try {
      const { config } = await this.client.call("instrmcp.config.get", {});
      this.set({ instrMcpConfig: { loading: false, error: null, config } });
    } catch (error) {
      this.set({ instrMcpConfig: { ...this.state.instrMcpConfig, loading: false, error: describeError(error) } });
    }
  };

  setInstrMcpToolEnabled = async (toolName: string, enabled: boolean): Promise<void> => {
    try {
      const { config } = await this.client.call("instrmcp.tool.setEnabled", { toolName, enabled });
      this.set({ instrMcpConfig: { loading: false, error: null, config } });
    } catch (error) {
      this.set({ instrMcpConfig: { ...this.state.instrMcpConfig, error: describeError(error) } });
    }
  };

  setInstrMcpParameterVisible = async (
    driverType: string,
    parameter: string,
    visible: boolean,
  ): Promise<void> => {
    const config = this.state.instrMcpConfig.config;
    if (!config) return;
    const current = config.paramFilter.drivers[driverType]?.hidden ?? [];
    const hidden = visible
      ? current.filter((candidate) => candidate !== parameter)
      : [...new Set([...current, parameter])];
    const paramFilter = {
      ...config.paramFilter,
      enabled: true,
      drivers: {
        ...config.paramFilter.drivers,
        [driverType]: { hidden },
      },
    };
    try {
      const { config: updated } = await this.client.call("instrmcp.paramFilter.save", { paramFilter });
      this.set({ instrMcpConfig: { loading: false, error: null, config: updated } });
    } catch (error) {
      this.set({ instrMcpConfig: { ...this.state.instrMcpConfig, error: describeError(error) } });
    }
  };

  loadDiagnostics = async (): Promise<void> => {
    const project = this.state.project;
    if (!project) return;
    this.set({ diagnostics: { ...this.state.diagnostics, loading: true, error: null } });
    try {
      const { diagnostics } = await this.client.call("diagnostics.summary", { projectId: project.projectId });
      if (this.state.project?.projectId !== project.projectId) return;
      this.set({ diagnostics: { ...this.state.diagnostics, loading: false, error: null, summary: diagnostics } });
    } catch (error) {
      this.set({ diagnostics: { ...this.state.diagnostics, loading: false, error: describeError(error) } });
    }
  };

  exportDiagnostics = async (destinationPath: string, confirmOverwrite = false): Promise<boolean> => {
    const project = this.state.project;
    if (!project) {
      this.set({ diagnostics: { ...this.state.diagnostics, error: "Open a Project before exporting diagnostics." } });
      return false;
    }
    if (!destinationPath.trim()) {
      this.set({ diagnostics: { ...this.state.diagnostics, error: "Choose a local diagnostics export path." } });
      return false;
    }
    this.set({ diagnostics: { ...this.state.diagnostics, exporting: true, error: null } });
    try {
      const result = await this.client.call("diagnostics.export", {
        projectId: project.projectId,
        destinationPath: destinationPath.trim(),
        ...(confirmOverwrite ? { confirmOverwrite: true } : {}),
      });
      this.set({ diagnostics: { ...this.state.diagnostics, exporting: false, error: null, lastExport: result } });
      this.pushToast("success", "Diagnostics exported locally", result.path);
      return true;
    } catch (error) {
      this.set({ diagnostics: { ...this.state.diagnostics, exporting: false, error: describeError(error) } });
      return false;
    }
  };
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

function describeError(error: unknown): string {
  if (error instanceof DesktopRequestError) {
    return error.recoverable ? error.message : `${error.message} (not recoverable)`;
  }
  return error instanceof Error ? error.message : String(error);
}

export function isMissingPersistentSessionHistoryMessage(message: string | null | undefined): boolean {
  return message === "The persistent Agent history file is unavailable."
    || message === "This Session has no persistent Agent history.";
}

// ---------- React bindings ----------

const StoreContext = createContext<DesktopStore | null>(null);

export const StoreProvider = StoreContext.Provider;

export function useDesktopStore(): DesktopStore {
  const store = useContext(StoreContext);
  if (!store) throw new Error("Desktop store is not provided.");
  return store;
}

export function useDesktopState(): DesktopState {
  const store = useDesktopStore();
  return useSyncExternalStore(store.subscribe, store.getState);
}
