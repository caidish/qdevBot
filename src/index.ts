/**
 * qdevBot - Quantum Device Measurement Bot
 *
 * Public API for embedding qdevBot as a library.
 */

export { createQdevBotSession, type CreateQdevBotSessionOptions, type QdevBotSession } from "./agent.js";
export {
  loadConfig, saveConfig, initializeUserDir, removeUserDir, isInitialized,
  getConfigDir,
  loadModelConfig, saveModelConfig,
  loadInstrMCPConfig, saveInstrMCPConfig,
  loadGenericMCPConfig, saveGenericMCPConfig,
  loadSettingConfig, saveSettingConfig,
  splitOldConfig, composeConfig, migrateConfigIfNeeded,
  type QdevBotConfig, type ModelConfig, type InstrMCPConfig, type GenericMCPConfig, type SettingConfig,
} from "./config.js";
export { loadWorkspaceContext, loadSkills, loadMemory, type ContextFile } from "./context.js";
export { buildQdevBotSystemPrompt, PromptMode, type PromptBuildContext } from "./prompts/index.js";
export { createBaseToolsOverride, createCustomTools } from "./tools/index.js";
export { InstrMCPAdapter } from "./mcp/instrmcp-adapter.js";
export { InstrMCPManager } from "./mcp/manager.js";
export { subscribeToSession, type QdevBotEventCallbacks, type SubscribeOptions } from "./events.js";
export { startRPCServer } from "./rpc.js";
export {
  DESKTOP_SCHEMA_VERSION,
  DESKTOP_REQUEST_METHODS,
  DESKTOP_ADAPTER_CAPABILITIES,
  isDesktopRequest,
  type DesktopRequest,
  type DesktopResponse,
  type DesktopEvent,
  type DesktopRequestMethod,
  type DesktopEventType,
  type DesktopProjectSummary,
  type DesktopExperimentSummary,
  type DesktopSessionSummary,
  type DesktopSessionViewItem,
  type DesktopRuntimeStatus,
  type DesktopStationHealth,
  type DesktopStationSummary,
  type DesktopStationDraftValidation,
  type DesktopStationControlDescriptorV1,
  type DesktopStationDriverExecutionTrustAuthority,
  type DesktopStationDriverExecutionTrustReview,
  type DesktopStationDriverExecutionAuthorization,
  type DesktopStationDriverExecutionAuthorizationReceipt,
  type DesktopStationAssistantCatalog,
  type DesktopHarnessState,
  type DesktopNotebookSummary,
  type DesktopDashboardLayout,
} from "./desktop/contract.js";
export {
  DesktopProjectStore,
  type CreateExperimentInput,
  type CreateSessionInput,
} from "./desktop/project-store.js";
export { DesktopAuditStore } from "./desktop/audit-store.js";
export {
  DesktopRawLogStore,
  DESKTOP_RAW_LOG_SOURCES,
  type DesktopRawLogSource,
  type DesktopRawLogRecord,
  type DesktopRawLogDescriptor,
  type DesktopRawLogPageOptions,
} from "./desktop/raw-log-store.js";
export { DesktopConfigService } from "./desktop/config-service.js";
export { DesktopProjectDataService } from "./desktop/project-data-service.js";
export { DesktopRecentProjects, type DesktopRecentProject } from "./desktop/recent-projects.js";
export {
  DesktopOperationLedger,
  DesktopFaultInjector,
  type DesktopOperationLedgerEntry,
  type DesktopOperationKind,
  type DesktopOperationPhase,
  type DesktopFaultWindow,
} from "./desktop/operation-ledger.js";
export {
  DesktopStationRegistry,
  stationDriverProbeAuthorityHash,
  type DesktopStationDriverProbeReceiptVerifier,
  type DesktopStationDriverProbeRuntimeVerifier,
  type DesktopStationDriverExecutionAuthorizationReceiptVerifier,
  type DesktopStationDriverExecutionAuthorizationRuntimeVerifier,
  type DesktopStationRegistryOptions,
  type DesktopStationRecord,
  type DesktopStationSnapshot,
  type PersistPromotedStationInput,
} from "./desktop/station-registry.js";
export { DesktopStationDraftService } from "./desktop/station-draft-service.js";
export {
  DesktopStationProfileRevisionService,
  STATION_REVISION_POLICY,
  STATIC_CAPABILITY_POLICY,
  type DesktopStationVerifiedRevisionBundle,
} from "./desktop/station-profile-revision-service.js";
export {
  DesktopStationPromotionService,
  STATION_PROMOTION_POLICY,
  type DesktopStationPromotionServiceOptions,
} from "./desktop/station-promotion-service.js";
export {
  DesktopStationSafetyProviderRegistry,
  canonicalStationSafetyAuthorityHash,
  canonicalStationSafetyAuthorizationHash,
  createBundledSimulatorSafetyAuthority,
  isDesktopStationSafetyProviderAuthority,
  type DesktopStationSafetyProvider,
  type DesktopStationSafetyProviderAuthority,
  type DesktopStationSafetyAuthorization,
  type DesktopStationSafetyAuthorizationReceipt,
  type DesktopStationSafetyAuthorizationEvidence,
  type DesktopStationSafetyAuthorizationVerifier,
} from "./desktop/station-safety-provider-registry.js";
export {
  DesktopStationSafetyProviderAuthorizationService,
  type IssueDesktopStationSafetyAuthorizationInput,
} from "./desktop/station-safety-provider-authorization-service.js";
export {
  DesktopStationDriverProbeService,
  type DesktopStationDriverProbeServiceOptions,
} from "./desktop/station-driver-probe-service.js";
export {
  createDesktopDriverProbeSandbox,
  DesktopMacOSDriverProbeSandbox,
  DesktopWindowsDriverProbeSandbox,
  DesktopDriverProbeSandboxError,
  MACOS_DRIVER_PROBE_POLICY,
  MACOS_DRIVER_PROBE_PROFILE,
  MACOS_DRIVER_PROBE_PROFILE_SHA256,
  MACOS_DRIVER_PROBE_WORKER,
  MACOS_DRIVER_PROBE_WORKER_SHA256,
  type DesktopDriverProbeInput,
  type DesktopDriverProbeSandbox,
  type DesktopMacOSDriverProbeSandboxOptions,
  type DesktopWindowsDriverProbeSandboxOptions,
} from "./desktop/macos-driver-probe-sandbox.js";
export {
  DesktopStationYamlBuilderService,
  type DesktopStationYamlBuilderPreview,
  type DesktopStationValueV1,
  type DesktopStructuredStationV1,
  type DesktopStationYamlResolvedDriver,
} from "./desktop/station-yaml-builder-service.js";
export {
  DesktopLifecycleSupervisor,
  type DesktopRuntimeDriver,
  type DesktopLifecycleEventSink,
  type StartExperimentInput,
} from "./desktop/lifecycle-supervisor.js";
export {
  LocalDesktopRuntimeDriver,
  type DesktopInstrMcpClient,
  type LocalDesktopRuntimeDriverOptions,
} from "./desktop/local-runtime-driver.js";
export {
  DesktopAdapter,
  type DesktopAdapterOptions,
  type DesktopAgentBridge,
  type DesktopAgentBridgeFactory,
  type DesktopAgentBridgeEvent,
} from "./desktop/adapter.js";
export {
  startDesktopAdapterServer,
  runDesktopProtocolConnection,
  type DesktopAdapterServerOptions,
  type DesktopProtocolConnectionOptions,
  type DesktopRequestHandler,
} from "./desktop/server.js";
export {
  startDesktopSupervisorServer,
  type DesktopSupervisorServer,
  type DesktopSupervisorServerOptions,
} from "./desktop/supervisor-server.js";
export {
  DesktopDataProvenanceService,
  type DesktopExternalDataInput,
  type DesktopExternalDataCopyInput,
  type DesktopProjectOutputInput,
} from "./desktop/data-provenance-service.js";
export {
  DesktopDiagnosticsService,
  type DesktopDiagnosticsServiceOptions,
  type DesktopDiagnosticsExportInput,
} from "./desktop/diagnostics-service.js";
export {
  DesktopHarnessCommandExecutor,
  type DesktopHarnessCommandCallbacks,
  type DesktopHarnessStopReconciliation,
} from "./desktop/harness-commands.js";
export { TraceEmitter, type TraceEvent } from "./telemetry/trace.js";
export type { ActiveSubagentRun } from "./subagent/runner.js";
