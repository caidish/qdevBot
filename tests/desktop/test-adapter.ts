import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  DesktopAdapter,
  frozenSourceAuthorizationRuntimeIsCompatible,
  QdevBotDesktopAgentBridge,
  type CreateDesktopAgentBridgeOptions,
  type DesktopAgentBridge,
  type DesktopAgentBridgeEvent,
  type DesktopAdapterOptions,
} from "../../src/desktop/adapter.js";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
  type DesktopHarnessState,
  type DesktopIdentityQueryConsentScope,
  type DesktopRequest,
  type DesktopStationControlDescriptorV1,
  type DesktopStationHealth,
} from "../../src/desktop/contract.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopConfigService } from "../../src/desktop/config-service.js";
import { DesktopStationRegistry, type DesktopStationSnapshot } from "../../src/desktop/station-registry.js";
import { DesktopRecentProjects } from "../../src/desktop/recent-projects.js";
import type { DesktopLiveObservabilitySnapshot, DesktopRuntimeDriver } from "../../src/desktop/lifecycle-supervisor.js";
import { LocalDesktopRuntimeDriver, normalizeMeasureItStatus } from "../../src/desktop/local-runtime-driver.js";
import {
  SIMULATED_STATION_PROVIDER_ID,
  simulatedStationControlDescriptor,
} from "../../src/desktop/simulated-station-provider.js";
import { DesktopRuntimeEnvironmentService } from "../../src/desktop/runtime-environment-service.js";
import { DesktopManagedRuntimeService, type DesktopManagedRuntimeManifest } from "../../src/desktop/managed-runtime-service.js";
import { DesktopStationResourceService } from "../../src/desktop/station-resource-service.js";
import { DesktopCredentialStore } from "../../src/desktop/credential-store.js";
import { DesktopStationProfileRevisionService } from "../../src/desktop/station-profile-revision-service.js";
import { DesktopStationPromotionService } from "../../src/desktop/station-promotion-service.js";
import { DesktopStationDriverProbeService } from "../../src/desktop/station-driver-probe-service.js";
import { DesktopStationConnectivityService } from "../../src/desktop/station-connectivity-service.js";
import { DesktopStationDriverAssistantService } from "../../src/desktop/station-driver-assistant-service.js";
import { DesktopAuditStore } from "../../src/desktop/audit-store.js";
import * as productConfig from "../../src/config.js";
import { DesktopInstalledPackageDriverService } from "../../src/desktop/installed-package-driver-service.js";
import { DesktopStationDraftService } from "../../src/desktop/station-draft-service.js";
import { testIdentityQueryConsentReceipt } from "./identity-consent-test-support.mjs";
import { GoalStore } from "../../src/goal/store.js";
import { TodoStore } from "../../src/planning/store.js";
import type { InstrMCPAdapter } from "../../src/mcp/instrmcp-adapter.js";
import { expectPrivateMode, expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";
import { pythonForEnvironment } from "../../src/desktop/runtime-environment-service.js";
import { desktopRuntimeDistributions } from "../../src/desktop/runtime-packages.js";
import { suiteEnvironment, suitePython } from "./suite-python.js";

const roots: string[] = [];

const TEST_RUNTIME_PACKAGE_VERSIONS: Record<string, string> = {
  ipykernel: "6.30.0",
  instrmcp: "2.3.5",
  jupyterlab: "4.5.6",
  qcodes: "0.56.0",
  qmeasure: "1.2.7",
  pywin32: "311",
};

function testRuntimePackages(): Record<string, string> {
  return Object.fromEntries(desktopRuntimeDistributions().map((name) => {
    const version = TEST_RUNTIME_PACKAGE_VERSIONS[name];
    if (!version) throw new Error(`Test runtime package version is missing: ${name}.`);
    return [name, version];
  }));
}

interface FrontendAttestedDeviceWriteBroker {
  setNormalWritesAuthorized(
    authorized: false,
  ): Promise<ReturnType<LocalDesktopRuntimeDriver["getDeviceWriteBrokerStatus"]>>;
  setNormalWritesAuthorized(
    authorized: true,
    authority: { expectedEpoch: number; expectedKernelId: string },
  ): Promise<ReturnType<LocalDesktopRuntimeDriver["getDeviceWriteBrokerStatus"]>>;
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("keeps frozen source-driver authorization valid across an attested managed Runtime upgrade", () => {
  const base = {
    authorizedRuntimeKind: "managed",
    authorizedRuntimeFingerprintHash: "a".repeat(64),
    currentRuntimeFingerprintHash: "b".repeat(64),
    snapshotRuntimeFingerprintHash: "a".repeat(64),
    selectedRuntimeIsPackagedManaged: true,
    sourceOnlyAuthorization: true,
  } as const;

  expect(frozenSourceAuthorizationRuntimeIsCompatible({
    ...base,
    selectedRuntimeKind: "managed",
  })).toBe(true);
  expect(frozenSourceAuthorizationRuntimeIsCompatible({
    ...base,
    selectedRuntimeKind: "conda",
  })).toBe(false);
  expect(frozenSourceAuthorizationRuntimeIsCompatible({
    ...base,
    selectedRuntimeKind: "venv",
  })).toBe(false);
  expect(frozenSourceAuthorizationRuntimeIsCompatible({
    ...base,
    authorizedRuntimeKind: "conda",
    selectedRuntimeKind: "managed",
  })).toBe(false);
  expect(frozenSourceAuthorizationRuntimeIsCompatible({
    ...base,
    selectedRuntimeKind: "managed",
    selectedRuntimeIsPackagedManaged: false,
  })).toBe(false);
  expect(frozenSourceAuthorizationRuntimeIsCompatible({
    ...base,
    selectedRuntimeKind: "managed",
    sourceOnlyAuthorization: false,
  })).toBe(false);
  expect(frozenSourceAuthorizationRuntimeIsCompatible({
    ...base,
    selectedRuntimeKind: "managed",
    snapshotRuntimeFingerprintHash: "c".repeat(64),
  })).toBe(false);
  expect(frozenSourceAuthorizationRuntimeIsCompatible({
    ...base,
    selectedRuntimeKind: "conda",
    currentRuntimeFingerprintHash: base.authorizedRuntimeFingerprintHash,
  })).toBe(true);
});

it("records resume context without starting an unsolicited Agent turn", async () => {
  const sendCustomMessage = vi.fn(async () => {});
  const bridge = new QdevBotDesktopAgentBridge({
    sessionManager: { getSessionFile: () => "/tmp/resumed.jsonl" },
    session: {
      subscribe: () => () => {},
      sendCustomMessage,
    },
    todoManager: { subscribe: () => () => {} },
  } as any);

  await bridge.continueAfterResume({ status: "healthy" } as DesktopStationHealth);

  expect(sendCustomMessage).toHaveBeenCalledOnce();
  expect(sendCustomMessage).toHaveBeenCalledWith(expect.objectContaining({
    customType: "qdevbot-desktop-resume",
    display: false,
    content: expect.stringContaining("Continue from the current Station state"),
  }), { triggerTurn: false });
});

class FakeBridge implements DesktopAgentBridge {
  constructor(private readonly bridgeId = 0, readonly sessionRef = "/tmp/fake-session.jsonl") {}

  readonly prompt = vi.fn(async (text: string) => {
    this.publish({ eventType: "agent.message.delta", payload: { text } });
    this.publish({ eventType: "agent.turn.completed", payload: {} });
  });
  readonly abort = vi.fn(async () => {});
  readonly reconcileForStop = vi.fn(async (_timeoutMs: number) => ({
    sessionAbortRequested: true as const,
    sessionAbortError: null,
    agentTurnRemaining: false,
    modeAbortRequested: false,
    modeRemaining: false,
    background: { requestedIds: [], remainingIds: [] },
    subagents: { requestedIds: [], remainingIds: [] },
  }));
  readonly dispose = vi.fn(async () => {});
  readonly continueAfterResume = vi.fn(async () => {});
  private instrMcpConfig = {
    available: true,
    connected: true,
    tools: [
      { name: "qcodes_get_parameter", description: "Read a parameter", enabled: true, policyLocked: false },
      { name: "measureit_kill_sweep", description: "Kill sweep", enabled: false, policyLocked: true },
    ],
    instruments: [{ name: "demo_gate", type: "MockDAC", parameters: ["dac1"] }],
    paramFilter: { enabled: true, drivers: {} as Record<string, { hidden: string[] }> },
  };
  private listeners = new Set<(event: DesktopAgentBridgeEvent) => void>();

  readonly harnessState: DesktopHarnessState = {
    goal: null,
    queue: [],
    loop: { active: false, iteration: 0 },
    todos: [],
    subagents: [],
    backgroundTasks: [],
    execution: { agentTurnRunning: false, modeRunning: false },
    model: { provider: "openai", modelId: "gpt-5.6-terra", thinkingLevel: "xhigh" },
    context: null,
    memory: { categories: [] },
    mcp: { connected: true, toolNames: [] },
    plan: null,
    workspace: { path: "" },
    approval: { pending: false },
  };

  subscribe(listener: (event: DesktopAgentBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getHarnessState() {
    const state = structuredClone(this.harnessState);
    state.workspace.path = `/tmp/project-${this.bridgeId}`;
    return state;
  }

  getInstrMcpConfiguration() {
    return structuredClone(this.instrMcpConfig);
  }

  setInstrMcpToolEnabled(toolName: string, enabled: boolean) {
    const tool = this.instrMcpConfig.tools.find((candidate) => candidate.name === toolName);
    if (!tool) throw new Error(`Unknown InstrMCP tool: ${toolName}.`);
    tool.enabled = enabled;
    return this.getInstrMcpConfiguration();
  }

  setInstrMcpParamFilter(paramFilter: { enabled: boolean; drivers: Record<string, { hidden: string[] }> }) {
    this.instrMcpConfig.paramFilter = structuredClone(paramFilter);
    return this.getInstrMcpConfiguration();
  }

  requestExit(): void {
    this.publish({ eventType: "experiment.exit.requested", payload: { source: "slash-command" } });
  }

  private publish(event: DesktopAgentBridgeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function request<M extends DesktopRequest["method"]>(
  method: M,
  payload: Extract<DesktopRequest, { method: M }> extends never ? any : any,
  sessionId: string | null = null,
): DesktopRequest<M> {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: `request-${method}`,
    sessionId,
    method,
    payload,
  } as DesktopRequest<M>;
}

function typedRequest<M extends DesktopRequest["method"]>(
  method: M,
  payload: DesktopRequest<M>["payload"],
  sessionId: string | null = null,
): DesktopRequest<M> {
  return request(method, payload, sessionId);
}

function expectStartKernelBoundToScope(
  call: unknown[],
  scope: {
    projectId: string;
    experimentId: string;
    sessionId: string;
    stationSnapshotId: string | undefined;
  },
): void {
  expect(call[4]).toEqual(scope);
}

function containsObjectKey(value: unknown, key: string): boolean {
  if (!value || typeof value !== "object") return false;
  if (Object.prototype.hasOwnProperty.call(value, key)) return true;
  return Object.values(value).some((child) => containsObjectKey(child, key));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function containsIdentityConsentReceiptShape(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (
    Object.prototype.hasOwnProperty.call(record, "identityQueryConsentReceipt")
    || Object.prototype.hasOwnProperty.call(record, "recordMac")
    || Object.prototype.hasOwnProperty.call(record, "receiptId")
  ) return true;
  if (
    typeof record.projectId === "string"
    && typeof record.experimentId === "string"
    && typeof record.sessionId === "string"
    && typeof record.stationSnapshotId === "string"
    && typeof record.controlDescriptorHash === "string"
    && Array.isArray(record.identityQueries)
  ) return true;
  return Object.values(record).some((child) => containsIdentityConsentReceiptShape(child));
}

function setup(options: {
  runtimeEnvironmentService?: DesktopRuntimeEnvironmentService;
  managedRuntimeService?: DesktopManagedRuntimeService;
  stationResourceService?: DesktopStationResourceService;
  credentialStore?: DesktopCredentialStore;
  stationProfileRevisionService?: DesktopStationProfileRevisionService;
  stationPromotionService?: DesktopStationPromotionService;
  stationDriverProbeService?: DesktopStationDriverProbeService;
  stationConnectivityService?: DesktopStationConnectivityService;
  stationDriverAssistantService?: DesktopStationDriverAssistantService;
  installedPackageDriverService?: DesktopInstalledPackageDriverService;
  frozenControlDescriptor?: DesktopStationControlDescriptorV1;
  frozenStationProfile?: string;
  liveObservability?: DesktopLiveObservabilitySnapshot;
  eventObserver?: (event: DesktopEvent) => void;
  agentStateDirectory?: string;
  bridgeSessionRef?: string | ((bridgeIndex: number, agentOptions: CreateDesktopAgentBridgeOptions) => string);
} = {}) {
  const projectPath = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-adapter-")));
  roots.push(projectPath);
  const trustedConfigDirectory = `${projectPath}-trusted-config`;
  const agentStateDirectory = options.agentStateDirectory ?? join(projectPath, "agent-state");
  roots.push(trustedConfigDirectory);
  const projectStore = DesktopProjectStore.create(projectPath, "Adapter Project");
  const fakeSessionRef = join(projectPath, "fake-session.jsonl");
  writeFileSync(fakeSessionRef, `${JSON.stringify({
    type: "session",
    version: 3,
    id: `pi-session-${basename(projectPath)}`,
    timestamp: "2026-07-29T00:00:00.000Z",
    cwd: projectPath,
  })}\n`);
  mkdirSync(join(agentStateDirectory, "workspace"), { recursive: true });
  const stationRegistry = new DesktopStationRegistry(join(projectPath, "test-stations"));
  const customFrozenProvider = options.frozenControlDescriptor
    && options.frozenControlDescriptor.safetyProvider.providerId !== SIMULATED_STATION_PROVIDER_ID;
  const station = stationRegistry.createSimulated(
    customFrozenProvider ? options.frozenControlDescriptor! : simulatedStationControlDescriptor(),
    customFrozenProvider ? "missing-safety" : "ready",
  );
  let stationSnapshotId: string | undefined;
  if (options.frozenControlDescriptor) {
    stationSnapshotId = "qdsnap_preserve_capable";
    const snapshotRoot = join(projectPath, ".qdevbot", "station-snapshots", stationSnapshotId);
    const profilePath = join(snapshotRoot, "station.yaml");
    const driverPath = join(snapshotRoot, "lab_driver.py");
    const controlDescriptorPath = join(snapshotRoot, "station.control.json");
    const manifestPath = join(snapshotRoot, "snapshot.json");
    const profile = options.frozenStationProfile ?? "instruments: {}\n";
    const descriptorText = JSON.stringify(options.frozenControlDescriptor);
    mkdirSync(snapshotRoot, { recursive: true });
    writeFileSync(profilePath, profile);
    const driverSource = "class LabDriver:\n    pass\n";
    writeFileSync(driverPath, driverSource);
    writeFileSync(controlDescriptorPath, descriptorText);
    const snapshot: DesktopStationSnapshot = {
      snapshotId: stationSnapshotId,
      stationId: station.stationId,
      profilePath,
      manifestPath,
      profileHash: createHash("sha256").update(profile).digest("hex"),
      controlDescriptorPath,
      controlDescriptorHash: createHash("sha256").update(descriptorText).digest("hex"),
      safetyProvider: structuredClone(options.frozenControlDescriptor.safetyProvider),
      stationRevisionId: "qdsrev_adapter_test",
      stationRevisionManifestSha256: createHash("sha256").update("adapter-revision-manifest").digest("hex"),
      runtimeFingerprintHash: createHash("sha256").update("adapter-runtime").digest("hex"),
      driverSources: [{
        relativePath: "lab_driver.py",
        path: driverPath,
        sha256: createHash("sha256").update(driverSource).digest("hex"),
      }],
      interpreter: "/managed/python",
      dependencies: ["instrmcp==2.4.4", "qcodes==0.56.0"],
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
      createdAt: "2026-07-30T00:00:00.000Z",
      executionTrustStatus: "bundled-pinned",
    };
    writeFileSync(manifestPath, JSON.stringify(snapshot));
  }
  const experiment = projectStore.createExperiment({
    name: "Adapter Experiment",
    stationId: station.stationId,
    stationSnapshotId,
  });
  projectStore.createSession({
    experimentId: experiment.experimentId,
    kernelMode: "analysis",
    model: "gpt-5.6-terra",
    profile: "coding",
    qdevbotSessionRef: fakeSessionRef,
  });
  const bridges: FakeBridge[] = [];
  const bridgeOptions: CreateDesktopAgentBridgeOptions[] = [];
  const events: any[] = [];
  const createAgentBridge = vi.fn(async (agentOptions: CreateDesktopAgentBridgeOptions) => {
    bridgeOptions.push(agentOptions);
    const sessionRef = typeof options.bridgeSessionRef === "function"
      ? options.bridgeSessionRef(bridges.length, agentOptions)
      : options.bridgeSessionRef ?? fakeSessionRef;
    const bridge = new FakeBridge(bridges.length, sessionRef);
    bridges.push(bridge);
    return bridge;
  });
  let kernelCount = 0;
  let identityReceiptCount = 0;
  const issueIdentityQueryConsentReceipt = vi.fn((scope: DesktopIdentityQueryConsentScope) => {
    identityReceiptCount += 1;
    return testIdentityQueryConsentReceipt(scope, identityReceiptCount);
  });
  const backendStationHealth: DesktopStationHealth = {
    checkedAt: "2026-07-29T00:00:00.000Z",
    endpointStatus: "reachable",
    instruments: [{ id: "demo_gate", name: "demo_gate", status: "healthy", readings: { dac1: 0 } }],
    failures: [],
    safetyLock: false,
  };
  const sharedInstrMcpAdapter = {
    isConnected: () => true,
  } as unknown as InstrMCPAdapter;
  const runtimeDriver: DesktopRuntimeDriver = {
    getRuntimeIdentity: () => ({
      interpreter: "/managed/python",
      dependencies: ["instrmcp==2.4.4", "qcodes==0.56.0"],
      endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    }),
    startProjectServer: vi.fn(async () => ({ url: "http://127.0.0.1:9999/lab" })),
    stopProjectServer: vi.fn(async () => {}),
    startKernel: vi.fn(async () => ({ kernelId: `kernel-${++kernelCount}` })),
    flushNotebook: vi.fn(async (_projectPath, experimentId) => ({
      notebookPath: projectStore.getProject().experiments.find((candidate) => candidate.experimentId === experimentId)!.mainNotebook,
      saved: true as const,
    })),
    stopKernel: vi.fn(async () => {}),
    bindInstrMcp: vi.fn(async () => ({ url: "http://127.0.0.1:8123/mcp", transport: "http", local: true })),
    getAgentInstrMcpAdapter: vi.fn(() => sharedInstrMcpAdapter),
    waitForControlFrontend: vi.fn(async () => {}),
    issueIdentityQueryConsentReceipt,
    checkStation: vi.fn(async () => backendStationHealth),
    requestGracefulStop: vi.fn(async () => ({ taskStatus: "stopped" })),
    runSafetyFinalization: vi.fn(async () => ({ finalReadbacks: { "demo_gate.dac1": 0 } })),
    requestEmergencyStop: vi.fn(async () => ({ finalReadbacks: { "demo_gate.dac1": 0 } })),
    verifySafetyState: vi.fn(async () => ({
      safe: true,
      failedInstruments: [],
      readbacks: { "demo_gate.dac1": 0 },
    })),
    authorizeStationSafetyProvider: vi.fn(async (_stationSnapshotId, confirmation) => {
      if (!confirmation) {
        throw new Error("Confirm the Station safety acceptance check before starting control.");
      }
      return {
        authorizationId: "qdsafety_adapter_test",
        authoritySha256: createHash("sha256").update("adapter-safety-authority").digest("hex"),
        manualEvidenceSha256: confirmation.manualEvidenceSha256,
        providerId: options.frozenControlDescriptor?.safetyProvider.providerId ?? "qdevbot.test-provider",
        providerRevision: options.frozenControlDescriptor?.safetyProvider.providerRevision
          ?? createHash("sha256").update("adapter-test-provider").digest("hex"),
        issued: true,
      };
    }),
    ...(options.liveObservability ? {
      readLiveObservability: vi.fn(async () => structuredClone(options.liveObservability!)),
    } : {}),
  };
  const runtimeDriverContexts: unknown[] = [];
  const createRuntimeDriver = vi.fn((...args: unknown[]) => {
    runtimeDriverContexts.push(args[1]);
    return runtimeDriver;
  });
  const adapter = new DesktopAdapter({
    createAgentBridge,
    emitEvent: (event) => {
      events.push(event);
      options.eventObserver?.(event);
    },
    configService: new DesktopConfigService(trustedConfigDirectory),
    runtimeEnvironmentService: options.runtimeEnvironmentService,
    managedRuntimeService: options.managedRuntimeService,
    stationResourceService: options.stationResourceService,
    credentialStore: options.credentialStore,
    stationProfileRevisionService: options.stationProfileRevisionService,
    stationPromotionService: options.stationPromotionService,
    stationDriverProbeService: options.stationDriverProbeService,
    stationConnectivityService: options.stationConnectivityService,
    stationDriverAssistantService: options.stationDriverAssistantService,
    installedPackageDriverService: options.installedPackageDriverService,
    stationRegistry,
    recentProjects: new DesktopRecentProjects(join(projectPath, "recent-projects.json")),
    agentStateDirectory,
    createRuntimeDriver: createRuntimeDriver as unknown as NonNullable<DesktopAdapterOptions["createRuntimeDriver"]>,
  });
  return {
    adapter,
    agentStateDirectory,
    backendStationHealth,
    bridgeOptions,
    bridges,
    createAgentBridge,
    createRuntimeDriver,
    events,
    experiment,
    fakeSessionRef,
    issueIdentityQueryConsentReceipt,
    projectPath,
    runtimeDriver,
    runtimeDriverContexts,
    sharedInstrMcpAdapter,
    station,
    stationRegistry,
    trustedConfigDirectory,
  };
}

describe("DesktopAdapter", () => {
  it("keeps the Project available when the selected Agent provider reports a missing credential", async () => {
    const { adapter, createAgentBridge, events, projectPath } = setup();
    createAgentBridge.mockRejectedValueOnce(new Error("Provider missing requires environment variable TEST_PROVIDER_KEY."));
    const response = await adapter.handle(request("initialize", { projectPath }));
    expect(response.ok).toBe(true);
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "notification",
      payload: expect.objectContaining({ title: "Agent unavailable" }),
    }));
  });

  it("requires and hashes manual safety acceptance for a non-bundled Station before control starts", async () => {
    const descriptor = simulatedStationControlDescriptor();
    descriptor.safetyProvider = {
      ...descriptor.safetyProvider,
      providerId: "qdevbot.virtual-test-provider",
      providerRevision: createHash("sha256").update("virtual-test-provider").digest("hex"),
    };
    const {
      adapter,
      events,
      experiment,
      projectPath,
      runtimeDriver,
    } = setup({ frozenControlDescriptor: descriptor });
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const base = {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control" as const,
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh" as const,
    };

    const refused = await adapter.handle(typedRequest("experiment.start", base));
    expect(refused).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/confirm.*safety acceptance/i) },
    });
    expect(runtimeDriver.startKernel).not.toHaveBeenCalled();

    const manualEvidence = "Virtual MockDAC zero-state check, 2026-08-11";
    const started = await adapter.handle(typedRequest("experiment.start", {
      ...base,
      confirmSafetyProvider: true,
      manualSafetyEvidence: manualEvidence,
    }));
    expect(started.ok).toBe(true);
    expect(runtimeDriver.authorizeStationSafetyProvider).toHaveBeenLastCalledWith(
      experiment.stationSnapshotId,
      {
        confirmed: true,
        manualEvidenceSha256: createHash("sha256").update(manualEvidence).digest("hex"),
      },
    );
    const audit = events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Station safety acceptance authorized"
    ));
    expect(audit).toMatchObject({
      payload: { entry: { details: { plainEvidenceStored: false } } },
    });
    expect(JSON.stringify(audit)).not.toContain(manualEvidence);
  });

  it("passes the executed identity-consent public/internal contract typecheck", () => {
    // Run TypeScript's own entry point under node rather than the `.bin` shim:
    // that shim is an extensionless shell script on Windows, where the runnable
    // form is `tsc.cmd`, and a `.cmd` has not been spawnable without
    // `shell: true` since CVE-2024-27980.
    expect(() => execFileSync(
      process.execPath,
      [
        join(process.cwd(), "node_modules", "typescript", "bin", "tsc"),
        "--project",
        "tests/desktop/tsconfig.identity-consent.json",
        "--pretty",
        "false",
      ],
      { cwd: process.cwd(), encoding: "utf8", stdio: "pipe" },
    )).not.toThrow();
  });

  it("exposes Stop execution state and bounded reconciliation on the production bridge contract", () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-stop-contract-"));
    roots.push(root);
    const sourcePath = join(root, "stop-contract.ts");
    const contractPath = join(process.cwd(), "src", "desktop", "contract.js");
    const adapterPath = join(process.cwd(), "src", "desktop", "adapter.js");
    const localDriverPath = join(process.cwd(), "src", "desktop", "local-runtime-driver.js");
    const brokerPath = join(process.cwd(), "src", "desktop", "device-write-broker.js");
    const instrMcpAdapterPath = join(process.cwd(), "src", "mcp", "instrmcp-adapter.js");
    const safetyRegistryPath = join(process.cwd(), "src", "desktop", "station-safety-provider-registry.js");
    writeFileSync(sourcePath, [
      `import type { DesktopHarnessState } from ${JSON.stringify(contractPath)};`,
      `import type { DesktopAgentBridge } from ${JSON.stringify(adapterPath)};`,
      `import { LocalDesktopRuntimeDriver } from ${JSON.stringify(localDriverPath)};`,
      `import { DesktopDeviceWriteBroker, type DesktopDeviceWriteLease, type DesktopPrivilegedSafetyWriteAuthority } from ${JSON.stringify(brokerPath)};`,
      `import { InstrMCPAdapter } from ${JSON.stringify(instrMcpAdapterPath)};`,
      `import { DesktopStationSafetyProviderRegistry } from ${JSON.stringify(safetyRegistryPath)};`,
      "declare const state: DesktopHarnessState;",
      "declare const bridge: DesktopAgentBridge;",
      "const turn: boolean = state.execution.agentTurnRunning;",
      "const mode: boolean = state.execution.modeRunning;",
      "const result = bridge.reconcileForStop(1000);",
      "const instrMcpClient = { callUnfiltered: async (_toolName: string, _input: Record<string, unknown>): Promise<unknown> => ({}) };",
      "const mcpDriver = new LocalDesktopRuntimeDriver({ instrMcpClient });",
      "const safetyDriver = new LocalDesktopRuntimeDriver({ stationSafetyProviderRegistry: new DesktopStationSafetyProviderRegistry() });",
      "const broker = new DesktopDeviceWriteBroker({ ledgerPath: '/tmp/device-write-ledger.jsonl' });",
      "const lease: DesktopDeviceWriteLease = broker.acquireNormalWriteLease('instrmcp');",
      "const leasedDispatch: Promise<void> = lease.dispatch(async () => undefined);",
      "const revoke = broker.revokeNormalWrites('operation-contract');",
      "const authority: Promise<DesktopPrivilegedSafetyWriteAuthority> = revoke.then((ack) => ack.safetyWriteAuthority);",
      "const fencedMcp = new InstrMCPAdapter({ url: 'http://127.0.0.1:8123/mcp' }, { deviceWriteBroker: broker, normalWriteLease: lease });",
      "const composedDriver = new LocalDesktopRuntimeDriver({ deviceWriteBroker: broker });",
      "const composedBroker: DesktopDeviceWriteBroker = composedDriver.getDeviceWriteBroker();",
      "const composedBrokerStatus = composedDriver.getDeviceWriteBrokerStatus();",
      "const preview = composedDriver.previewSafetyFinalization('snapshot-contract', { preserveDeclaredState: false });",
      "void turn; void mode; void result; void mcpDriver; void safetyDriver; void leasedDispatch; void authority; void fencedMcp; void composedBroker; void composedBrokerStatus; void preview;",
      "",
    ].join("\n"));

    try {
      execFileSync(
        process.execPath,
        [
          join(process.cwd(), "node_modules", "typescript", "bin", "tsc"),
          "--noEmit", "--strict", "--target", "ES2022", "--module", "NodeNext",
          "--moduleResolution", "NodeNext", "--jsx", "react-jsx", "--skipLibCheck", sourcePath,
        ],
        { cwd: process.cwd(), encoding: "utf8", stdio: "pipe" },
      );
    } catch (error) {
      const compile = error as { stdout?: string; stderr?: string };
      const output = `${compile.stdout ?? ""}\n${compile.stderr ?? ""}`;
      expect(output).toMatch(/device-write-broker|DesktopDeviceWriteBroker|previewSafetyFinalization|execution|reconcileForStop/i);
      throw new Error(output.trim());
    }
  });

  it("initializes a persistent bridge and returns versioned capabilities", async () => {
    const { adapter, createAgentBridge, projectPath, runtimeDriver } = setup();
    const response = await adapter.handle(request("initialize", {
      projectPath,
      modelOverride: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      profile: "coding",
    }));

    expect(response.ok).toBe(true);
    expect(response.schemaVersion).toBe(DESKTOP_SCHEMA_VERSION);
    expect((response.payload as any).capabilities).toContain("session.resume");
    expect((response.payload as any).capabilities).toContain("session.view.get");
    expect((response.payload as any).capabilities).toContain("desktop.state.get");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.review.confirm");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.attachment.stage");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.attachment.detach");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.attachment.list");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.package.review");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.package.attach");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.capability.inspect");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.capability.review.confirm");
    expect((response.payload as any).capabilities).toContain("station.assistant.draft.list");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.capability.list");
    expect((response.payload as any).capabilities).toContain("station.assistant.driver.capability.get");
    expect((response.payload as any).capabilities).toContain("station.assistant.candidate.get");
    expect((response.payload as any).capabilities).toContain("station.assistant.candidate.save");
    expect((response.payload as any).capabilities).toContain("station.detail.get");
    expect((response.payload as any).capabilities).toContain("station.assistant.profile.preview");
    expect((response.payload as any).capabilities).toContain("station.assistant.revision.commit");
    expect((response.payload as any).capabilities).toContain("station.revision.executionTrust.review");
    expect((response.payload as any).capabilities).toContain("station.revision.executionTrust.confirm");
    expect(createAgentBridge).toHaveBeenCalledWith(expect.objectContaining({
      cwd: projectPath,
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      profile: "coding",
      instrumentAccess: "disabled",
    }));
    expect(runtimeDriver.startProjectServer).toHaveBeenCalledWith(projectPath);
    expect(await adapter.handle(request("desktop.state.get", {}))).toMatchObject({
      ok: true,
      payload: {
        project: { path: projectPath },
        selection: { experimentId: null, sessionId: null },
        harness: { model: { modelId: "gpt-5.6-terra", thinkingLevel: "xhigh" } },
      },
    });
  });

  it("returns project-free Station detail without claiming a current live health check", async () => {
    const { adapter, station } = setup();
    expect(await adapter.handle(request("station.detail.get", { stationId: station.stationId }))).toMatchObject({
      ok: true,
      payload: {
        station: {
          stationId: station.stationId,
          health: "unknown",
          controlReadiness: "ready",
        },
        health: {
          registry: {
            authority: "registry-summary",
            status: "unknown",
            checkedAt: null,
            liveVerified: false,
          },
          live: {
            authority: "project-runtime-health",
            status: "project-context-required",
            projectIdRequired: true,
            health: null,
          },
        },
      },
    });
    expect(await adapter.handle(request("station.detail.get", {
      stationId: station.stationId,
      projectId: "forged",
    } as never))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown fields|invalid/i) } });
  });

  it("lists durable Station Assistant drafts without caller-supplied discovery state", async () => {
    const { adapter } = setup();
    const created = await adapter.handle(request("station.assistant.draft.save", { name: "Recoverable draft" }));
    expect(created).toMatchObject({ ok: true, payload: { draft: { name: "Recoverable draft" } } });
    const draftId = (created.payload as any).draft.draftId;
    expect(await adapter.handle(request("station.assistant.draft.list", {}))).toMatchObject({
      ok: true,
      payload: { drafts: [{ draftId, name: "Recoverable draft" }] },
    });
    expect(await adapter.handle(request("station.assistant.draft.list", { draftId } as never)))
      .toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown fields/i) } });
  });

  it("hydrates a real planner delegate result without accepting global or impossible parent-plan artifacts", async () => {
    const { adapter, agentStateDirectory, experiment, projectPath } = setup();
    const project = DesktopProjectStore.open(projectPath);
    const sourceSession = project.getProject().experiments[0]!.sessions[0]!;
    const sessionRef = join(projectPath, "agent-history.jsonl");
    const records = [
      { type: "session", version: 3, id: "pi-session", timestamp: "2026-07-29T00:00:00.000Z", cwd: projectPath },
      { type: "model_change", id: "entry-model", parentId: null, timestamp: "2026-07-29T00:00:00.100Z", provider: "openai", modelId: "gpt-5.6-terra" },
      { type: "thinking_level_change", id: "entry-thinking", parentId: "entry-model", timestamp: "2026-07-29T00:00:00.200Z", thinkingLevel: "xhigh" },
      { type: "message", id: "entry-user", parentId: "entry-thinking", timestamp: "2026-07-29T00:00:01.000Z", message: { role: "user", content: "measure gate", timestamp: Date.parse("2026-07-29T00:00:01.000Z") } },
      { type: "message", id: "entry-assistant", parentId: "entry-user", timestamp: "2026-07-29T00:00:02.000Z", message: { role: "assistant", content: [
        { type: "thinking", thinking: "checking constraints" },
        { type: "text", text: "Reading the gate." },
        { type: "toolCall", id: "call-1", name: "qcodes_get_parameter", arguments: { instrument: "gate", parameter: "voltage" } },
      ], timestamp: Date.parse("2026-07-29T00:00:02.000Z"), stopReason: "toolUse", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, provider: "openai", model: "gpt-5.6-terra", api: "openai-completions" } },
      { type: "message", id: "entry-tool", parentId: "entry-assistant", timestamp: "2026-07-29T00:00:03.000Z", message: { role: "toolResult", toolCallId: "call-1", toolName: "qcodes_get_parameter", content: [{ type: "text", text: "0.125 V" }], isError: false, timestamp: Date.parse("2026-07-29T00:00:03.000Z") } },
      { type: "message", id: "entry-plan", parentId: "entry-tool", timestamp: "2026-07-29T00:00:04.000Z", message: { role: "assistant", content: [
        { type: "toolCall", id: "call-plan", name: "delegate", arguments: { tasks: [{ role: "planner", task: "Plan the gate map" }] } },
      ], timestamp: Date.parse("2026-07-29T00:00:04.000Z"), stopReason: "toolUse", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, provider: "openai", model: "gpt-5.6-terra", api: "openai-completions" } },
      { type: "message", id: "entry-plan-result", parentId: "entry-plan", timestamp: "2026-07-29T00:00:05.000Z", message: { role: "toolResult", toolCallId: "call-plan", toolName: "delegate", content: [{ type: "text", text: JSON.stringify([{ role: "planner", status: "completed", findings: ["Gate-map plan created."], dataPaths: [join(agentStateDirectory, "workspace", "plans", "2026-07-29-gate-map-v3.md")], usage: "1.0k tokens, 2 turns" }]) }], isError: false, timestamp: Date.parse("2026-07-29T00:00:05.000Z") } },
      { type: "message", id: "entry-impossible-parent-plan", parentId: "entry-plan-result", timestamp: "2026-07-29T00:00:06.000Z", message: { role: "assistant", content: [
        { type: "toolCall", id: "call-impossible-plan", name: "plan", arguments: { plan_name: "other session", version: "v1" } },
      ], timestamp: Date.parse("2026-07-29T00:00:06.000Z"), stopReason: "toolUse", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, provider: "openai", model: "gpt-5.6-terra", api: "openai-completions" } },
      { type: "message", id: "entry-impossible-parent-plan-result", parentId: "entry-impossible-parent-plan", timestamp: "2026-07-29T00:00:07.000Z", message: { role: "toolResult", toolCallId: "call-impossible-plan", toolName: "plan", content: [{ type: "text", text: JSON.stringify({ filepath: join(agentStateDirectory, "workspace", "plans", "2026-07-30-other-session-v1.md") }) }], isError: false, timestamp: Date.parse("2026-07-29T00:00:07.000Z") } },
    ];
    const goalStore = new GoalStore("pi-session", { goalsDir: join(agentStateDirectory, "goals") });
    goalStore.create({
      objective: "finish the gate map",
      completionCriterion: "trace is fitted",
      budgetLimits: { turnBudget: 8, tokenBudget: 50_000 },
    });
    goalStore.incrementTurn();
    goalStore.recordTokenUsage(1200);
    goalStore.setRecap("Gate is stable.");
    goalStore.enqueue("analyze the next cooldown");
    new TodoStore("pi-session", { todosDir: join(agentStateDirectory, "todos") }).save([
      { content: "Fit the trace", status: "in_progress" },
    ]);
    const plansPath = join(agentStateDirectory, "workspace", "plans");
    mkdirSync(plansPath, { recursive: true });
    const historicalPlanPath = join(plansPath, "2026-07-29-gate-map-v3.md");
    writeFileSync(historicalPlanPath, "- [x] Read gate\n- [>] Fit trace\n");
    const unrelatedNewerPlanPath = join(plansPath, "2026-07-30-other-session-v1.md");
    writeFileSync(unrelatedNewerPlanPath, "- [ ] Must not leak into this Session\n");
    utimesSync(historicalPlanPath, new Date("2026-07-29T00:00:00.000Z"), new Date("2026-07-29T00:00:00.000Z"));
    utimesSync(unrelatedNewerPlanPath, new Date("2026-07-30T00:00:00.000Z"), new Date("2026-07-30T00:00:00.000Z"));
    writeFileSync(sessionRef, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
    project.updateSession(sourceSession.sessionId, { qdevbotSessionRef: sessionRef });
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;

    const response = await adapter.handle(request("session.view.get", {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: sourceSession.sessionId,
    }, sourceSession.sessionId));

    expect(response).toMatchObject({
      ok: true,
      sessionId: sourceSession.sessionId,
      payload: {
        sessionId: sourceSession.sessionId,
        truncated: false,
        items: [
          { kind: "user", text: "measure gate" },
          { kind: "thinking", text: "checking constraints" },
          { kind: "assistant", text: "Reading the gate." },
          { kind: "tool", toolCallId: "call-1", name: "qcodes_get_parameter", status: "done", isError: false },
          { kind: "tool", toolCallId: "call-plan", name: "delegate", status: "done", isError: false },
          { kind: "tool", toolCallId: "call-impossible-plan", name: "plan", status: "done", isError: false },
        ],
        harness: {
          goal: {
            objective: "finish the gate map",
            completionCriterion: "trace is fitted",
            turnsUsed: 1,
            tokensUsed: 1200,
            budgetLimits: { turnBudget: 8, tokenBudget: 50_000 },
            lastRecap: "Gate is stable.",
          },
          queue: [{ objective: "analyze the next cooldown", position: 1 }],
          todos: [{ content: "Fit the trace", status: "in_progress" }],
          model: { provider: "openai", modelId: "gpt-5.6-terra", thinkingLevel: "xhigh" },
          plan: { name: "gate-map", version: "v3", steps: [
            { text: "Read gate", status: "completed" },
            { text: "Fit trace", status: "in_progress" },
          ] },
        },
      },
    });
    expect(await adapter.handle(request("session.view.get", {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: sourceSession.sessionId,
    }, "different-session"))).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("does not match") },
    });
  });

  it("starts the Project-scoped JupyterLab when a Project is opened", async () => {
    const { adapter, events, projectPath, runtimeDriver } = setup();

    const response = await adapter.handle(request("project.open", { path: projectPath }));

    expect(response).toMatchObject({ ok: true, payload: { project: { path: projectPath } } });
    expect(runtimeDriver.startProjectServer).toHaveBeenCalledOnce();
    expect(events.find((event) => event.eventType === "project.server.ready")).toMatchObject({
      payload: { jupyterLabUrl: "http://127.0.0.1:9999/lab", processState: "ready" },
    });
  });

  it("does not report an ordinary Desktop request failure as an Agent failure", async () => {
    const { adapter, events, projectPath } = setup();
    const opened = await adapter.handle(request("project.open", { path: projectPath }));
    const projectId = (opened.payload as { project: { projectId: string } }).project.projectId;
    events.length = 0;

    expect(await adapter.handle(request("tutorial.status", { projectId }))).toMatchObject({
      ok: false,
      error: { message: "This Project has no Tutorial journey." },
    });
    expect(events.some((event) => event.eventType === "agent.error")).toBe(false);
  });

  it("rejects initialize re-entry without disturbing an active control Experiment", async () => {
    const { adapter, createAgentBridge, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    expect(started).toMatchObject({
      ok: true,
      payload: {
        harness: {
          model: { provider: "openai", modelId: "gpt-5.6-terra", thinkingLevel: "xhigh" },
          workspace: { path: "/tmp/project-1" },
        },
      },
    });
    const activeSessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;

    const reinitialized = await adapter.handle(request("initialize", { projectPath }));

    expect(reinitialized).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("desktop.state.get") },
    });
    expect(createAgentBridge).toHaveBeenCalledTimes(2);
    expect(runtimeDriver.stopKernel).not.toHaveBeenCalled();
    expect(await adapter.handle(request("desktop.state.get", {}))).toMatchObject({
      sessionId: activeSessionId,
      payload: {
        runtime: { controlExperimentId: experiment.experimentId, instrMcp: "connected" },
        selection: { experimentId: experiment.experimentId, sessionId: activeSessionId },
        harness: { workspace: { path: "/tmp/project-1" } },
      },
    });
  });

  it("publishes the authoritative failed Session when Agent creation fails after kernel start", async () => {
    const { adapter, createAgentBridge, events, experiment, projectPath } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    createAgentBridge.mockRejectedValueOnce(new Error("agent process unavailable"));

    const response = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));

    expect(response).toMatchObject({ ok: false, error: { message: "agent process unavailable" } });
    const update = events.filter((event) => event.eventType === "project.updated").at(-1);
    expect(update).toMatchObject({
      experimentId: experiment.experimentId,
      sessionId: expect.any(String),
      payload: {
        project: {
          experiments: expect.arrayContaining([
            expect.objectContaining({
              experimentId: experiment.experimentId,
              sessions: expect.arrayContaining([
                expect.objectContaining({ kernelMode: "analysis", status: "stopped" }),
              ]),
            }),
          ]),
        },
      },
    });
  });

  it("does not publish control ready and returns to an idle retryable runtime when Agent attachment fails", async () => {
    const { adapter, createAgentBridge, events, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    createAgentBridge.mockRejectedValueOnce(new Error("agent attachment failed"));

    const response = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));

    expect(response).toMatchObject({ ok: false, error: { message: "agent attachment failed" } });
    expect(events.some((event) => event.eventType === "experiment.control.ready")).toBe(false);
    expect(runtimeDriver.stopKernel).toHaveBeenCalledOnce();
    const runtimeResponse = await adapter.handle(request("runtime.status", { projectId }));
    expect(runtimeResponse).toMatchObject({
      ok: true,
      payload: {
        runtime: {
          kernel: "stopped",
          instrMcp: "disconnected",
        },
      },
    });
    const runtime = (runtimeResponse.payload as { runtime: Record<string, unknown> }).runtime;
    expect(runtime).not.toHaveProperty("controlExperimentId");
    expect(runtime).not.toHaveProperty("controlSessionId");
    const update = events.filter((event) => event.eventType === "project.updated").at(-1);
    expect(update).toMatchObject({
      payload: {
        project: {
          experiments: expect.arrayContaining([
            expect.objectContaining({
              experimentId: experiment.experimentId,
              sessions: expect.arrayContaining([
                expect.objectContaining({ kernelMode: "control", status: "stopped" }),
              ]),
            }),
          ]),
        },
      },
    });
  });

  it("retains an authoritative observability snapshot for window reattachment", async () => {
    const { adapter, events, experiment, projectPath, runtimeDriver } = setup();
    const outputDirectory = join(projectPath, "data", experiment.experimentId);
    mkdirSync(outputDirectory, { recursive: true });
    let outputContent = "gate_x,gate_y,current\n0,0,1\n1,0,2\n0,1,3\n1,1,4\n";
    writeFileSync(join(outputDirectory, "scan.csv"), outputContent);
    runtimeDriver.readLiveObservability = vi.fn(async () => ({
      checkedAt: "2026-07-29T00:00:01.000Z",
      readings: [{ instrumentId: "demo_gate", values: { dac1: 0.25 } }],
      measurements: [{
        measurementId: "scan-1",
        completed: 4,
        total: 4,
        status: "completed" as const,
        series: { current: [{ x: 0, y: 1 }, { x: 1, y: 2 }] },
        map: {
          xChannel: "gate_x",
          yChannel: "gate_y",
          valueChannel: "current",
          width: 2,
          height: 2,
          values: [1, 2, 3, 4],
        },
      }],
      outputs: [{
        outputId: "scan-1-csv-v1",
        measurementId: "scan-1",
        relativePath: `data/${experiment.experimentId}/scan.csv`,
        sourceKind: "qdevbot" as const,
        contentSha256: createHash("sha256").update(outputContent).digest("hex"),
      }],
    }));
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));

    await vi.waitFor(async () => {
      const state = await adapter.handle(request("desktop.state.get", {}));
      expect(state).toMatchObject({
        ok: true,
        payload: {
          observability: {
            experimentId: experiment.experimentId,
            sessionId: expect.any(String),
            revision: expect.any(Number),
            stationHealth: {
              instruments: [expect.objectContaining({ id: "demo_gate", status: "healthy" })],
            },
            readings: [{ instrumentId: "demo_gate", values: { dac1: 0.25 } }],
            measurements: [expect.objectContaining({
              measurementId: "scan-1",
              progress: expect.objectContaining({ completed: 4, total: 4, status: "completed" }),
              series: expect.objectContaining({
                current: [{ x: 0, y: 1 }, { x: 1, y: 2 }],
                "demo_gate.dac1": expect.any(Array),
              }),
              map: expect.objectContaining({ width: 2, height: 2, values: [1, 2, 3, 4] }),
            })],
          },
        },
      });
    });
    const provenance = await adapter.handle(request("data.provenance.list", {
      projectId,
      experimentId: experiment.experimentId,
    }));
    expect(provenance).toMatchObject({
      ok: true,
      payload: {
        entries: [expect.objectContaining({
          operation: "output",
          sourceKind: "qdevbot",
          outputId: "scan-1-csv-v1",
          measurementId: "scan-1",
          sourcePath: `data/${experiment.experimentId}/scan.csv`,
          sessionId: expect.any(String),
          sha256: expect.any(String),
        })],
      },
    });
    outputContent = "gate_x,gate_y,current\n0,0,9\n";
    writeFileSync(join(outputDirectory, "scan.csv"), outputContent);
    await vi.waitFor(async () => {
      const afterMutation = await adapter.handle(request("data.provenance.list", {
        projectId,
        experimentId: experiment.experimentId,
      }));
      expect((afterMutation.payload as { entries: unknown[] }).entries).toHaveLength(2);
    }, { timeout: 10_000, interval: 50 });
    expect(events.find((event) => (
      event.eventType === "runtime.failed" &&
      (event.payload as { component?: string }).component === "live-observability"
    ))).toBeUndefined();
    await adapter.handle(request("experiment.stop", { projectId, experimentId: experiment.experimentId }));
    await adapter.handle(request("project.close", { projectId, confirmStop: false }));
  });

  it("forwards raw prompts and correlates streamed events", async () => {
    const { adapter, bridges, events, projectPath } = setup();
    await adapter.handle(request("initialize", { projectPath }));
    const text = "/goal 测量\n保持原文";

    const response = await adapter.handle(request("prompt", { text }));

    expect(response.ok).toBe(true);
    expect(bridges[0].prompt).toHaveBeenCalledWith(text);
    expect(events.find((event) => event.eventType === "agent.message.delta")).toMatchObject({
      requestId: "request-prompt",
      payload: { text },
    });
  });

  it("routes prompts and late events by immutable Session binding", async () => {
    const { adapter, bridges, events, experiment, projectPath } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const first = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const firstSessionId = (first.payload as { session: { sessionId: string } }).session.sessionId;
    const second = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const secondSessionId = (second.payload as { session: { sessionId: string } }).session.sessionId;

    const response = await adapter.handle(request("prompt", { text: "continue first analysis" }, firstSessionId));

    expect(response.sessionId).toBe(firstSessionId);
    expect(bridges[0].prompt).not.toHaveBeenCalled();
    expect(bridges[1].prompt).toHaveBeenCalledWith("continue first analysis");
    expect(bridges[2].prompt).not.toHaveBeenCalled();
    expect(events.find((event) => (
      event.eventType === "agent.message.delta" && event.payload.text === "continue first analysis"
    ))).toMatchObject({
      experimentId: experiment.experimentId,
      sessionId: firstSessionId,
      requestId: "request-prompt",
    });
    expect(firstSessionId).not.toBe(secondSessionId);
  });

  it("routes aborts and asynchronous prompt failures to the requested Session binding", async () => {
    const { adapter, bridges, events, experiment, projectPath } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const first = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const firstSessionId = (first.payload as { session: { sessionId: string } }).session.sessionId;
    const second = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const secondSessionId = (second.payload as { session: { sessionId: string } }).session.sessionId;

    await adapter.handle(request("abort", {}, firstSessionId));
    bridges[1].prompt.mockRejectedValueOnce(new Error("first analysis failed"));
    const failed = await adapter.handle(request("prompt", { text: "fail in first" }, firstSessionId));

    expect(bridges[1].abort).toHaveBeenCalledOnce();
    expect(bridges[2].abort).not.toHaveBeenCalled();
    expect(failed).toMatchObject({ ok: true, sessionId: firstSessionId, payload: { accepted: true } });
    await vi.waitFor(() => expect(events.some((event) => (
      event.eventType === "agent.error" && event.payload.message === "first analysis failed"
    ))).toBe(true));
    expect(events.find((event) => (
      event.eventType === "agent.error" && event.payload.message === "first analysis failed"
    ))).toMatchObject({
      experimentId: experiment.experimentId,
      sessionId: firstSessionId,
      requestId: "request-prompt",
    });
    expect(firstSessionId).not.toBe(secondSessionId);
  });

  it("acknowledges a long Agent prompt without holding the Desktop request open", async () => {
    const { adapter, bridges, projectPath } = setup();
    await adapter.handle(request("initialize", { projectPath }));
    let releasePrompt!: () => void;
    bridges[0].prompt.mockImplementationOnce(() => new Promise<void>((resolve) => { releasePrompt = resolve; }));

    const response = await adapter.handle(request("prompt", { text: "measure a slow sweep" }));

    expect(response).toMatchObject({ ok: true, payload: { accepted: true } });
    expect(bridges[0].prompt).toHaveBeenCalledOnce();
    releasePrompt();
  });

  it("previews every active Stop surface, including the Agent turn, modes, detached work, and MeasureIt queue", async () => {
    const liveObservability: DesktopLiveObservabilitySnapshot = {
      checkedAt: "2026-07-30T00:00:00.000Z",
      readings: [],
      measurements: normalizeMeasureItStatus({
        sweeps: {
          "sweep-running": { state: "running", progress: 0.2 },
          "sweep-pending": { state: "pending", progress: 0 },
          "sweep-paused": { state: "paused", progress: 0.4 },
        },
      }),
      outputs: [],
      consentEvents: [],
    };
    let markMeasurementsEmitted!: () => void;
    const measurementsEmitted = new Promise<void>((resolve) => { markMeasurementsEmitted = resolve; });
    let measurementEventCount = 0;
    const { adapter, bridges, events, experiment, projectPath, runtimeDriver } = setup({
      liveObservability,
      eventObserver: (event) => {
        if (event.eventType !== "measurement.progress") return;
        measurementEventCount += 1;
        if (measurementEventCount === 3) markMeasurementsEmitted();
      },
    });
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    expect(started.ok).toBe(true);
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;
    Object.assign(bridges[1].harnessState, {
      goal: { id: "goal-1", objective: "finish the map", status: "running", turnsUsed: 2 },
      loop: { active: true, iteration: 3, maxIterations: 10 },
      execution: { agentTurnRunning: true, modeRunning: true },
      backgroundTasks: [{ id: "bg-1", toolName: "bash", status: "running", startedAt: 1 }],
      subagents: [{ id: "sub-1", role: "worker", task: "fit data", status: "running" }],
    });
    await measurementsEmitted;
    expect(events.filter((event) => event.eventType === "measurement.progress")).toHaveLength(3);

    const preview = await adapter.handle(request("experiment.stop.preview", {
      projectId,
      experimentId: experiment.experimentId,
    }, sessionId));
    const affected = (preview.payload as { affectedTasks: Array<{ label: string; status: string }> }).affectedTasks;

    expect.soft(preview.ok).toBe(true);
    expect.soft(affected).toHaveLength(8);
    expect.soft(affected).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: expect.stringMatching(/agent turn/i), status: "running" }),
      expect.objectContaining({ label: expect.stringMatching(/finish the map/i), status: "running" }),
      expect.objectContaining({ label: expect.stringMatching(/loop/i), status: "running" }),
      expect.objectContaining({ label: "bash", status: "running" }),
      expect.objectContaining({ label: "fit data", status: "running" }),
      expect.objectContaining({ label: "sweep-running", status: "running" }),
      expect.objectContaining({ label: "sweep-pending", status: "queued" }),
      expect.objectContaining({ label: "sweep-paused", status: "running" }),
    ]));
    expect.soft(preview.payload).toMatchObject({ preserveDeclaredStateAllowed: false });

    const refusedPreserve = await adapter.handle(request("experiment.stop", {
      projectId,
      experimentId: experiment.experimentId,
      preserveDeclaredState: true,
    }, sessionId));
    expect.soft(refusedPreserve).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/preserve.*(?:unsupported|not supported|not declared)/i) },
    });
    expect(runtimeDriver.runSafetyFinalization).not.toHaveBeenCalled();
  });

  it("audits a Jupyter consent request that expired unanswered as its own decision", async () => {
    const actionId = "a".repeat(64);
    const liveObservability: DesktopLiveObservabilitySnapshot = {
      checkedAt: "2026-10-02T00:00:00.000Z",
      readings: [],
      measurements: [],
      outputs: [],
      consentEvents: [
        {
          eventId: "approval-expired:pending",
          approvalId: "approval-expired",
          actionId,
          phase: "pending",
          operation: "execute_code",
          toolName: "notebook_execute_code",
          detailsSha256: "b".repeat(64),
          occurredAt: "2026-10-02T00:00:00.000Z",
        },
        {
          eventId: "approval-expired:resolved",
          approvalId: "approval-expired",
          actionId,
          phase: "resolved",
          decision: "expired",
          occurredAt: "2026-10-02T00:05:00.000Z",
        },
      ],
    };
    const { adapter, events, experiment, projectPath } = setup({ liveObservability });
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    expect(started.ok).toBe(true);

    await vi.waitFor(() => expect(events.some((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Jupyter consent decision recorded"
    ))).toBe(true));
    const decision = events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Jupyter consent decision recorded"
    ));
    expect(decision).toMatchObject({
      experimentId: experiment.experimentId,
      payload: { entry: { category: "consent", details: { approvalId: "approval-expired", decision: "expired" } } },
    });
    expect(events.find((event) => event.eventType === "approval.resolved")).toMatchObject({
      payload: { approvalId: "approval-expired", decision: "expired" },
    });
  });

  it("rejects preserve authority forged by mutating the bundled simulator descriptor", async () => {
    const descriptor = simulatedStationControlDescriptor();
    descriptor.safetyProvider.preserveStateSupported = true;
    const { adapter, experiment, projectPath, runtimeDriver } = setup({
      frozenControlDescriptor: descriptor,
    });
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;

    const preview = await adapter.handle(request("experiment.stop.preview", {
      projectId,
      experimentId: experiment.experimentId,
    }, sessionId));
    const stopped = await adapter.handle(request("experiment.stop", {
      projectId,
      experimentId: experiment.experimentId,
      preserveDeclaredState: true,
    }, sessionId));

    expect(preview).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/frozen|authority|provider|simulat|pinned/i) },
    });
    expect(stopped).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/frozen|authority|provider|simulat|pinned/i) },
    });
    expect(runtimeDriver.runSafetyFinalization).not.toHaveBeenCalled();
  });

  it("does not perform a second unbounded Agent abort after successful Stop reconciliation", async () => {
    const { adapter, bridges, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;
    vi.useFakeTimers();
    try {
      bridges[1].abort.mockImplementationOnce(async () => new Promise<void>(() => {}));
      const pending = adapter.handle(request("experiment.stop", {
        projectId,
        experimentId: experiment.experimentId,
      }, sessionId));
      const deadline = new Promise<"deadline">((resolve) => setTimeout(() => resolve("deadline"), 1_000));
      const outcome = Promise.race([pending, deadline]);

      await vi.advanceTimersByTimeAsync(1_000);

      await expect(outcome).resolves.toMatchObject({
        ok: true,
        sessionId,
        payload: { session: { status: "stopped" } },
      });
      expect(bridges[1].reconcileForStop).toHaveBeenCalledWith(30_000);
      expect(bridges[1].abort).not.toHaveBeenCalled();
      expect(runtimeDriver.requestGracefulStop).toHaveBeenCalledOnce();
      expect(runtimeDriver.runSafetyFinalization).toHaveBeenCalledOnce();
      expect(runtimeDriver.stopKernel).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops only the control Agent while a concurrent analysis remains usable", async () => {
    const { adapter, bridges, events, experiment, projectPath } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const control = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const controlSessionId = (control.payload as { session: { sessionId: string } }).session.sessionId;
    const analysis = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmConcurrentAnalysis: true,
    }, controlSessionId));
    const analysisSessionId = (analysis.payload as { session: { sessionId: string } }).session.sessionId;
    const concurrentState = await adapter.handle(request("desktop.state.get", {}, analysisSessionId));

    const stopped = await adapter.handle(request("experiment.stop", {
      projectId,
      experimentId: experiment.experimentId,
    }, analysisSessionId));
    const prompted = await adapter.handle(request("prompt", { text: "keep analysing" }, analysisSessionId));
    const state = await adapter.handle(request("desktop.state.get", {}, analysisSessionId));

    expect(stopped.ok).toBe(true);
    expect(stopped.sessionId).toBe(controlSessionId);
    expect(bridges[1].reconcileForStop).toHaveBeenCalledWith(30_000);
    expect(bridges[1].abort).not.toHaveBeenCalled();
    expect(bridges[1].dispose).toHaveBeenCalledOnce();
    expect(bridges[2].abort).not.toHaveBeenCalled();
    expect(bridges[2].dispose).not.toHaveBeenCalled();
    expect(concurrentState).toMatchObject({
      payload: {
        runtime: { controlExperimentId: experiment.experimentId, instrMcp: "connected" },
      },
    });
    expect(prompted).toMatchObject({ ok: true, sessionId: analysisSessionId });
    expect(bridges[2].prompt).toHaveBeenCalledWith("keep analysing");
    expect(state).toMatchObject({
      payload: { runtime: { agent: "ready", kernel: "ready", instrMcp: "disconnected" } },
    });
    expect(events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Experiment stopped"
    ))).toMatchObject({
      experimentId: experiment.experimentId,
      sessionId: controlSessionId,
      payload: { entry: { sessionId: controlSessionId } },
    });
  });

  it("recovers and audits the control Agent even when the request comes from selected analysis", async () => {
    const { adapter, bridges, events, experiment, projectPath } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const control = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const controlSessionId = (control.payload as { session: { sessionId: string } }).session.sessionId;
    const analysis = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmConcurrentAnalysis: true,
    }, controlSessionId));
    const analysisSessionId = (analysis.payload as { session: { sessionId: string } }).session.sessionId;

    const recovered = await adapter.handle(request("runtime.recover", {
      projectId,
      experimentId: experiment.experimentId,
      component: "agent",
    }, analysisSessionId));

    expect(recovered).toMatchObject({
      ok: true,
      sessionId: controlSessionId,
      payload: { runtime: { controlExperimentId: experiment.experimentId, instrMcp: "connected" } },
    });
    expect(bridges[1].abort).toHaveBeenCalledOnce();
    expect(bridges[1].dispose).toHaveBeenCalledOnce();
    expect(bridges[2].abort).not.toHaveBeenCalled();
    expect(bridges[2].dispose).not.toHaveBeenCalled();
    expect(events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Runtime recovered without replay"
    ))).toMatchObject({
      experimentId: experiment.experimentId,
      sessionId: controlSessionId,
      payload: { entry: { sessionId: controlSessionId } },
    });
  });

  it("repairs a live-observability disconnect in place without replacing the Agent or kernel", async () => {
    const { adapter, bridges, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;
    const activeBridge = bridges.at(-1)!;
    const bridgeCount = bridges.length;

    const recovered = await adapter.handle(request("runtime.recover", {
      projectId,
      experimentId: experiment.experimentId,
      component: "live-observability",
    }, sessionId));

    expect(recovered).toMatchObject({
      ok: true,
      sessionId,
      payload: { runtime: { kernel: "ready", instrMcp: "connected", controlSessionId: sessionId } },
    });
    expect(bridges).toHaveLength(bridgeCount);
    expect(activeBridge.abort).not.toHaveBeenCalled();
    expect(activeBridge.dispose).not.toHaveBeenCalled();
    expect(runtimeDriver.startKernel).toHaveBeenCalledOnce();
    expect(runtimeDriver.stopKernel).not.toHaveBeenCalled();
  });

  it("keeps soft-managed Projects, Experiments, Sessions, and Stations recoverable and blocks active removal", async () => {
    const { adapter, experiment, projectPath, station } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const project = (initialized.payload as { project: { projectId: string; experiments: Array<{ sessions: Array<{ sessionId: string }> }> } }).project;

    const pinnedStation = await adapter.handle(typedRequest("station.manage", {
      stationId: station.stationId,
      action: "pin",
    }));
    expect(pinnedStation).toMatchObject({ ok: true, payload: { station: { pinned: true } } });

    const archivedStation = await adapter.handle(typedRequest("station.manage", {
      stationId: station.stationId,
      action: "archive",
    }));
    expect(archivedStation).toMatchObject({ ok: true, payload: { station: { archivedAt: expect.any(String) } } });
    const createWithArchivedStation = await adapter.handle(typedRequest("experiment.create", {
      projectId: project.projectId,
      name: "Must restore Station",
      stationId: station.stationId,
    }));
    expect(createWithArchivedStation).toMatchObject({ ok: false, error: { message: expect.stringMatching(/restore this Station/i) } });
    await adapter.handle(typedRequest("station.manage", { stationId: station.stationId, action: "restore" }));

    const archivedExperiment = await adapter.handle(typedRequest("experiment.manage", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      action: "archive",
    }));
    expect(archivedExperiment).toMatchObject({ ok: true, payload: { experiment: { archivedAt: expect.any(String) } } });
    const startArchivedExperiment = await adapter.handle(typedRequest("experiment.start", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    expect(startArchivedExperiment).toMatchObject({ ok: false, error: { message: expect.stringMatching(/restore this Experiment/i) } });
    await adapter.handle(typedRequest("experiment.manage", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      action: "restore",
    }));

    const started = await adapter.handle(typedRequest("experiment.start", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;
    const activeSessionRemoval = await adapter.handle(typedRequest("session.manage", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      sessionId,
      action: "delete",
    }, sessionId));
    expect(activeSessionRemoval).toMatchObject({ ok: false, error: { message: expect.stringMatching(/stop the Session/i) } });
    const activeExperimentRemoval = await adapter.handle(typedRequest("experiment.manage", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      action: "archive",
    }, sessionId));
    expect(activeExperimentRemoval).toMatchObject({ ok: false, error: { message: expect.stringMatching(/stop the Experiment/i) } });
    const activeStationRemoval = await adapter.handle(typedRequest("station.manage", {
      stationId: station.stationId,
      action: "delete",
    }, sessionId));
    expect(activeStationRemoval).toMatchObject({ ok: false, error: { message: expect.stringMatching(/stop the active Experiment/i) } });
    const activeProjectRemoval = await adapter.handle(typedRequest("project.recent.manage", {
      projectId: project.projectId,
      path: projectPath,
      action: "archive",
    }, sessionId));
    expect(activeProjectRemoval).toMatchObject({ ok: false, error: { message: expect.stringMatching(/close the active Project/i) } });
  });

  it("treats slash exit as a confirmation request and stops exactly once after confirmation", async () => {
    const { adapter, bridges, events, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;

    bridges[1].requestExit();

    expect(events.find((event) => event.eventType === "experiment.exit.requested")).toMatchObject({
      experimentId: experiment.experimentId,
      sessionId,
      payload: { source: "slash-command" },
    });
    expect(runtimeDriver.requestGracefulStop).not.toHaveBeenCalled();
    expect(runtimeDriver.runSafetyFinalization).not.toHaveBeenCalled();
    expect(bridges[1].dispose).not.toHaveBeenCalled();

    const confirmed = await adapter.handle(request("experiment.stop", {
      projectId,
      experimentId: experiment.experimentId,
    }, sessionId));

    expect(confirmed.ok).toBe(true);
    expect(runtimeDriver.requestGracefulStop).toHaveBeenCalledOnce();
    expect(runtimeDriver.runSafetyFinalization).toHaveBeenCalledOnce();
    expect(bridges[1].dispose).toHaveBeenCalledOnce();
  });

  it("stops the exact analysis Session confirmed after slash exit", async () => {
    const { adapter, bridges, events, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;

    bridges[1].requestExit();
    expect(events.find((event) => event.eventType === "experiment.exit.requested")).toMatchObject({
      experimentId: experiment.experimentId,
      sessionId,
    });
    expect(runtimeDriver.stopKernel).not.toHaveBeenCalled();

    const confirmed = await adapter.handle(request("session.stop", {
      projectId,
      experimentId: experiment.experimentId,
      sessionId,
      source: "exit",
    }, sessionId));

    expect(confirmed).toMatchObject({
      ok: true,
      sessionId,
      payload: { session: { sessionId, status: "stopped" }, runtime: { kernel: "stopped" } },
    });
    expect(runtimeDriver.stopKernel).toHaveBeenCalledWith("kernel-1");
    expect(runtimeDriver.runSafetyFinalization).not.toHaveBeenCalled();
    expect(bridges[1].abort).toHaveBeenCalledOnce();
    expect(bridges[1].dispose).toHaveBeenCalledOnce();
  });

  it("disposes a failed analysis binding and rejects a mismatched stop context", async () => {
    const { adapter, bridges, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const first = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const firstSessionId = (first.payload as { session: { sessionId: string } }).session.sessionId;
    const second = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const secondSessionId = (second.payload as { session: { sessionId: string } }).session.sessionId;

    const mismatched = await adapter.handle(request("session.stop", {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: firstSessionId,
    }, secondSessionId));
    expect(mismatched).toMatchObject({ ok: false, sessionId: secondSessionId });
    expect(runtimeDriver.stopKernel).not.toHaveBeenCalled();

    vi.mocked(runtimeDriver.stopKernel).mockRejectedValueOnce(new Error("analysis kernel stuck"));
    const failed = await adapter.handle(request("session.stop", {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: firstSessionId,
    }, firstSessionId));

    expect(failed).toMatchObject({ ok: false, sessionId: firstSessionId });
    expect(bridges[1].abort).toHaveBeenCalledOnce();
    expect(bridges[1].dispose).toHaveBeenCalledOnce();
    expect(await adapter.handle(request("prompt", { text: "must not run" }, firstSessionId))).toMatchObject({
      ok: false,
      error: { message: expect.stringContaining("not active") },
    });
    expect(await adapter.handle(request("prompt", { text: "second remains" }, secondSessionId))).toMatchObject({
      ok: true,
      sessionId: secondSessionId,
    });
  });

  it("keeps audit request correlation isolated across concurrent protocol calls", async () => {
    const { adapter, bridges, events, experiment, projectPath } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath, experimentId: experiment.experimentId }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    let releasePrompt!: () => void;
    bridges[0]!.prompt.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => { releasePrompt = resolve; });
    });

    const prompt = adapter.handle(request("prompt", { text: "hold this turn" }));
    await vi.waitFor(() => expect(bridges[0]!.prompt).toHaveBeenCalledOnce());
    await adapter.handle(request("dashboard.layout.save", {
      projectId,
      experimentId: experiment.experimentId,
      layout: { experimentId: experiment.experimentId, name: "Concurrent", cards: [], updatedAt: "old" },
    }));
    releasePrompt();
    await prompt;

    const audits = events.filter((event) => event.eventType === "audit.appended");
    expect(audits.find((event) => event.payload.entry.summary === "Dashboard layout saved")?.requestId)
      .toBe("request-dashboard.layout.save");
    expect(audits.find((event) => event.payload.entry.summary === "Agent input submitted")?.requestId)
      .toBe("request-prompt");
  });

  it("uses the harness command registry for cursor-aware completion", async () => {
    const { adapter, projectPath } = setup();
    await adapter.handle(request("initialize", { projectPath }));

    const response = await adapter.handle(request("complete", { text: "/go trailing", cursor: 3 }));
    expect((response.payload as any).candidates).toContainEqual(expect.objectContaining({ value: "/goal" }));
  });

  it("resumes an analysis reference through a valid public request and binds the new persisted Session internally", async () => {
    const {
      adapter,
      agentStateDirectory,
      bridges,
      createAgentBridge,
      events,
      experiment,
      fakeSessionRef,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
      trustedConfigDirectory,
    } = setup();
    new DesktopConfigService(trustedConfigDirectory).saveProvider({
      provider: "openai",
      baseUrl: "https://api.openai.test/v1",
      apiKey: "current-credential",
      defaultModel: "openai/gpt-5.6-sol",
      thinkingLevel: "high",
    });
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const initializedProject = (initialized.payload as {
      project: {
        projectId: string;
        experiments: Array<{ sessions: Array<{ sessionId: string; qdevbotSessionRef?: string }> }>;
      };
    }).project;
    const sourceSessionId = initializedProject.experiments[0].sessions
      .find((session) => session.qdevbotSessionRef === fakeSessionRef)!.sessionId;
    const agentSessionId = `pi-session-${basename(projectPath)}`;
    const goalStore = new GoalStore(agentSessionId, { goalsDir: join(agentStateDirectory, "goals") });
    goalStore.create({ objective: "freeze the first run segment" });

    const response = await adapter.handle(typedRequest("session.resume", {
      sessionRef: fakeSessionRef,
      sourceSessionId,
      projectPath,
      experimentId: experiment.experimentId,
      confirmIdentityQueries: true,
    }));

    expect(response.ok).toBe(true);
    const resumedSession = (response.payload as { session: { sessionId: string; kernelMode: string } }).session;
    expect(resumedSession).toMatchObject({ kernelMode: "analysis" });
    expect(resumedSession.sessionId).not.toBe(sourceSessionId);
    writeFileSync(fakeSessionRef, `${JSON.stringify({
      type: "message",
      id: "resumed-entry-user",
      parentId: null,
      timestamp: "2026-07-29T00:01:00.000Z",
      message: { role: "user", content: "only the resumed segment", timestamp: Date.parse("2026-07-29T00:01:00.000Z") },
    })}\n`, { flag: "a" });
    goalStore.incrementTurn();
    const archivedView = await adapter.handle(request("session.view.get", {
      projectId: initializedProject.projectId,
      experimentId: experiment.experimentId,
      sessionId: sourceSessionId,
    }, sourceSessionId));
    const resumedView = await adapter.handle(request("session.view.get", {
      projectId: initializedProject.projectId,
      experimentId: experiment.experimentId,
      sessionId: resumedSession.sessionId,
    }, resumedSession.sessionId));
    expect(archivedView).toMatchObject({
      ok: true,
      payload: {
        items: [],
        harness: { goal: { objective: "freeze the first run segment", status: "paused", turnsUsed: 0 } },
      },
    });
    expect(resumedView).toMatchObject({
      ok: true,
      payload: {
        items: [{ kind: "user", text: "only the resumed segment" }],
        harness: { goal: { objective: "freeze the first run segment", status: "active", turnsUsed: 1 } },
      },
    });
    expect(createAgentBridge).toHaveBeenLastCalledWith(expect.objectContaining({
      resumeSession: fakeSessionRef,
      profile: "coding",
      model: "openai/gpt-5.6-sol",
      thinkingLevel: "high",
      instrumentAccess: "disabled",
    }));
    expect(resumedSession).toMatchObject({ model: "openai/gpt-5.6-sol" });
    const analysisStartCall = vi.mocked(runtimeDriver.startKernel).mock.calls.at(-1) as unknown[];
    expect(analysisStartCall.slice(0, 4)).toEqual([
      projectPath,
      experiment.experimentId,
      "analysis",
      undefined,
    ]);
    expectStartKernelBoundToScope(analysisStartCall, {
      projectId: initializedProject.projectId,
      experimentId: experiment.experimentId,
      sessionId: resumedSession.sessionId,
      stationSnapshotId: undefined,
    });
    expect(runtimeDriver.bindInstrMcp).not.toHaveBeenCalled();
    expect(runtimeDriver.checkStation).not.toHaveBeenCalled();
    expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
    expect(bridges[1].continueAfterResume).toHaveBeenCalledOnce();
    expect(bridges[1].continueAfterResume).toHaveBeenCalledWith(undefined);
    expect(events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Persistent Agent Session resumed as a new run segment"
    ))).toMatchObject({
      sessionId: resumedSession.sessionId,
      payload: {
        entry: {
          details: {
            sourceSessionId,
            sourceModel: "gpt-5.6-terra",
            resumedModel: "openai/gpt-5.6-sol",
            modelUpdatedToCurrentConfig: true,
            callerHealthIgnored: false,
            callerReceiptIgnored: false,
          },
        },
      },
    });

    await adapter.handle(request("session.stop", {
      projectId: initializedProject.projectId,
      experimentId: experiment.experimentId,
      sessionId: resumedSession.sessionId,
    }, resumedSession.sessionId));
    writeFileSync(fakeSessionRef, `${JSON.stringify({
      type: "message",
      id: "later-resumed-entry-user",
      parentId: "resumed-entry-user",
      timestamp: "2026-07-29T00:02:00.000Z",
      message: { role: "user", content: "a later continued segment", timestamp: Date.parse("2026-07-29T00:02:00.000Z") },
    })}\n`, { flag: "a" });

    const resumedAgain = await adapter.handle(typedRequest("session.resume", {
      sessionRef: fakeSessionRef,
      sourceSessionId,
      projectPath,
      experimentId: experiment.experimentId,
    }));

    expect(resumedAgain).toMatchObject({
      ok: true,
      payload: { session: { kernelMode: "analysis", sessionId: expect.any(String) } },
    });
    expect((resumedAgain.payload as { session: { sessionId: string } }).session.sessionId)
      .not.toBe(resumedSession.sessionId);
  });

  it("securely ignores caller health and consent fields on analysis resume and audits the omission", async () => {
    const {
      adapter,
      bridges,
      events,
      experiment,
      fakeSessionRef,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const initializedProject = (initialized.payload as {
      project: {
        projectId: string;
        experiments: Array<{ sessions: Array<{ sessionId: string; qdevbotSessionRef?: string }> }>;
      };
    }).project;
    const sourceSessionId = initializedProject.experiments[0].sessions
      .find((session) => session.qdevbotSessionRef === fakeSessionRef)!.sessionId;
    const forgedStationHealth: DesktopStationHealth = {
      checkedAt: new Date().toISOString(),
      endpointStatus: "reachable",
      instruments: [{ id: "forged", name: "forged", status: "healthy", readings: { voltage: 99 } }],
      failures: [],
      safetyLock: false,
    };

    const response = await adapter.handle(request("session.resume", {
      sessionRef: fakeSessionRef,
      sourceSessionId,
      projectPath,
      experimentId: experiment.experimentId,
      stationHealth: forgedStationHealth,
      identityQueryConsentReceipt: { receiptId: "frontend-forged", recordMac: "0".repeat(64) },
    } as never));

    expect(response).toMatchObject({
      ok: true,
      payload: { session: { kernelMode: "analysis", sessionId: expect.any(String) } },
    });
    const resumedSessionId = (response.payload as { session: { sessionId: string } }).session.sessionId;
    expect(resumedSessionId).not.toBe(sourceSessionId);
    const startCall = vi.mocked(runtimeDriver.startKernel).mock.calls.at(-1) as unknown[];
    expectStartKernelBoundToScope(startCall, {
      projectId: initializedProject.projectId,
      experimentId: experiment.experimentId,
      sessionId: resumedSessionId,
      stationSnapshotId: undefined,
    });
    expect(runtimeDriver.bindInstrMcp).not.toHaveBeenCalled();
    expect(runtimeDriver.checkStation).not.toHaveBeenCalled();
    expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
    expect(bridges.at(-1)?.continueAfterResume).toHaveBeenCalledWith(undefined);
    expect(bridges.at(-1)?.continueAfterResume).not.toHaveBeenCalledWith(forgedStationHealth);
    expect(containsIdentityConsentReceiptShape(response.payload)).toBe(false);
    const audit = events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Persistent Agent Session resumed as a new run segment"
    ));
    expect(audit).toMatchObject({
      sessionId: resumedSessionId,
      payload: {
        entry: {
          details: {
            sourceSessionId,
            callerHealthIgnored: true,
            callerReceiptIgnored: true,
          },
        },
      },
    });
    expect(JSON.stringify(audit)).not.toContain(forgedStationHealth.checkedAt);
    expect(JSON.stringify(audit)).not.toContain("frontend-forged");
    expect(JSON.stringify(audit)).not.toContain("0".repeat(64));
  });

  it("resumes control only after a fresh kernel, frontend attestation, and Station check", async () => {
    const {
      adapter,
      backendStationHealth,
      bridges,
      createAgentBridge,
      events,
      experiment,
      fakeSessionRef,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const first = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    }));
    const firstPayload = first.payload as {
      experiment: { stationSnapshotId: string };
      session: { sessionId: string };
    };
    const sourceSessionId = firstPayload.session.sessionId;
    await adapter.handle(request("experiment.stop", { projectId, experimentId: experiment.experimentId }, sourceSessionId));
    const response = await adapter.handle(typedRequest("session.resume", {
      sessionRef: fakeSessionRef,
      sourceSessionId,
      projectPath,
      experimentId: experiment.experimentId,
      confirmIdentityQueries: true,
    }));

    expect(response.ok).toBe(true);
    const resumedSessionId = (response.payload as { session: { sessionId: string } }).session.sessionId;
    expect(resumedSessionId).not.toBe(sourceSessionId);
    const resumedKernelCall = vi.mocked(runtimeDriver.startKernel).mock.calls.at(-1) as unknown[];
    expect(resumedKernelCall.slice(0, 4)).toEqual([
      projectPath,
      experiment.experimentId,
      "control",
      expect.any(String),
    ]);
    expectStartKernelBoundToScope(resumedKernelCall, {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: resumedSessionId,
      stationSnapshotId: firstPayload.experiment.stationSnapshotId,
    });
    expect(runtimeDriver.waitForControlFrontend).toHaveBeenCalledTimes(2);
    expect(runtimeDriver.checkStation).toHaveBeenCalledTimes(2);
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledTimes(2);
    const issuedReceipts = issueIdentityQueryConsentReceipt.mock.results.map((result) => result.value);
    expect(issuedReceipts[1]).not.toBe(issuedReceipts[0]);
    expect(issueIdentityQueryConsentReceipt.mock.calls.map((call) => call[0].sessionId)).toEqual([
      sourceSessionId,
      resumedSessionId,
    ]);
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls.map((call) => call[1]))
      .toEqual(issuedReceipts);
    expect(createAgentBridge).toHaveBeenLastCalledWith(expect.objectContaining({
      resumeSession: fakeSessionRef,
      instrumentAccess: "required",
      instrMcpConfig: { url: "http://127.0.0.1:8123/mcp" },
    }));
    expect(bridges[2].continueAfterResume).toHaveBeenCalledWith(expect.objectContaining({
      checkedAt: "2026-07-29T00:00:00.000Z",
      instruments: [expect.objectContaining({ id: "demo_gate" })],
    }));
    await adapter.handle(request("experiment.stop", {
      projectId,
      experimentId: experiment.experimentId,
    }, resumedSessionId));
    const receiptOnlyResumePayload = {
      sessionRef: fakeSessionRef,
      sourceSessionId: resumedSessionId,
      projectPath,
      experimentId: experiment.experimentId,
      confirmIdentityQueries: true,
      identityQueryConsentReceipt: undefined,
    };
    expect(Object.prototype.hasOwnProperty.call(
      receiptOnlyResumePayload,
      "identityQueryConsentReceipt",
    )).toBe(true);

    const receiptOnlyResume = await adapter.handle(request(
      "session.resume",
      receiptOnlyResumePayload as never,
    ));
    expect(receiptOnlyResume.ok).toBe(true);
    const receiptOnlySessionId = (
      receiptOnlyResume.payload as { session: { sessionId: string } }
    ).session.sessionId;
    const receiptOnlyScope = {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: receiptOnlySessionId,
      stationSnapshotId: firstPayload.experiment.stationSnapshotId,
    };
    const backendReceipt = issueIdentityQueryConsentReceipt.mock.results.at(-1)?.value;
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledTimes(3);
    expect(issueIdentityQueryConsentReceipt).toHaveBeenLastCalledWith(receiptOnlyScope);
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls.at(-1)).toEqual([
      receiptOnlyScope,
      backendReceipt,
    ]);
    expectStartKernelBoundToScope(
      vi.mocked(runtimeDriver.startKernel).mock.calls.at(-1) as unknown[],
      receiptOnlyScope,
    );
    expect(bridges.at(-1)?.continueAfterResume).toHaveBeenCalledWith(backendStationHealth);
    expect(containsIdentityConsentReceiptShape(receiptOnlyResume.payload)).toBe(false);
    const receiptOnlyAudit = events.find((event) => (
      event.eventType === "audit.appended"
      && event.sessionId === receiptOnlySessionId
      && event.payload.entry.summary === "Persistent Agent Session resumed as a new run segment"
    ));
    expect(receiptOnlyAudit).toMatchObject({
      payload: {
        entry: {
          details: {
            callerHealthIgnored: false,
            callerReceiptIgnored: true,
            stationHealth: backendStationHealth,
          },
        },
      },
    });
    expect(containsIdentityConsentReceiptShape(receiptOnlyAudit)).toBe(false);
    expect(events.find((event) => (
      event.eventType === "audit.appended"
      && event.sessionId === resumedSessionId
      && event.payload.entry.summary === "Persistent Agent Session resumed as a new run segment"
    ))).toMatchObject({
      payload: { entry: { details: { callerReceiptIgnored: false } } },
    });
  });

  it("resumes a control Session whose Agent file was not materialized before Stop", async () => {
    const unmaterializedName = "2026-07-29T00-00-00-000Z_unmaterialized-agent.jsonl";
    const sessionsDirectory = mkdtempSync(join(tmpdir(), "qdevbot-zero-turn-sessions-"));
    roots.push(sessionsDirectory);
    vi.spyOn(productConfig, "getSessionsDir").mockReturnValue(sessionsDirectory);
    const {
      adapter,
      createAgentBridge,
      experiment,
      projectPath,
      runtimeDriver,
      events,
    } = setup({
      bridgeSessionRef: (_bridgeIndex, agentOptions) =>
        agentOptions.resumeSession ?? join(sessionsDirectory, unmaterializedName),
    });
    const sessionRef = join(sessionsDirectory, unmaterializedName);
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const first = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    }));
    expect(first.ok).toBe(true);
    const sourceSessionId = (first.payload as { session: { sessionId: string; qdevbotSessionRef?: string } })
      .session.sessionId;
    expect((first.payload as { session: { qdevbotSessionRef?: string } }).session.qdevbotSessionRef)
      .toBe(sessionRef);
    expect(existsSync(sessionRef)).toBe(false);

    await adapter.handle(request("experiment.stop", { projectId, experimentId: experiment.experimentId }, sourceSessionId));
    const response = await adapter.handle(typedRequest("session.resume", {
      sessionRef,
      sourceSessionId,
      projectPath,
      experimentId: experiment.experimentId,
      confirmIdentityQueries: true,
    }));

    expect(response.ok).toBe(true);
    const resumedSessionId = (response.payload as { session: { sessionId: string } }).session.sessionId;
    expect(resumedSessionId).not.toBe(sourceSessionId);
    expect(createAgentBridge).toHaveBeenLastCalledWith(expect.objectContaining({
      resumeSession: sessionRef,
      instrumentAccess: "required",
    }));
    expect(runtimeDriver.checkStation).toHaveBeenCalledTimes(2);
    const archivedView = await adapter.handle(request("session.view.get", {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: sourceSessionId,
    }, sourceSessionId));
    expect(archivedView).toMatchObject({
      ok: true,
      payload: { items: [], harness: { execution: { agentTurnRunning: false, modeRunning: false } } },
    });
    expect(events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Missing zero-turn Agent history repaired before resume"
    ))).toBeDefined();
  });

  it("rejects a missing Agent history file after recorded Agent activity", async () => {
    const { adapter, experiment, fakeSessionRef, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const first = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    }));
    const sourceSessionId = (first.payload as { session: { sessionId: string } }).session.sessionId;
    await adapter.handle(request("experiment.stop", { projectId, experimentId: experiment.experimentId }, sourceSessionId));
    rmSync(fakeSessionRef, { force: true });
    new DesktopAuditStore(projectPath, experiment.experimentId).append({
      category: "agent",
      summary: "Agent activity recorded before history loss",
      sessionId: sourceSessionId,
    });

    const response = await adapter.handle(typedRequest("session.resume", {
      sessionRef: fakeSessionRef,
      sourceSessionId,
      projectPath,
      experimentId: experiment.experimentId,
      confirmIdentityQueries: true,
    }));

    expect(response).toMatchObject({ ok: false, error: { message: expect.stringMatching(/conversation history.*missing.*new conversation/i) } });
    expect(existsSync(fakeSessionRef)).toBe(false);
    expect(runtimeDriver.checkStation).toHaveBeenCalledTimes(1);
  });

  it("does not carry identity consent into a new control Session resumed without renewed confirmation", async () => {
    const {
      adapter,
      experiment,
      fakeSessionRef,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const first = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    expect(first.ok).toBe(true);
    const firstPayload = first.payload as {
      experiment: { stationSnapshotId: string };
      session: { sessionId: string };
    };
    const firstSessionId = firstPayload.session.sessionId;
    await adapter.handle(request("experiment.stop", {
      projectId,
      experimentId: experiment.experimentId,
    }, firstSessionId));
    vi.mocked(runtimeDriver.startKernel).mockClear();
    vi.mocked(runtimeDriver.checkStation).mockClear();

    const resumed = await adapter.handle(typedRequest("session.resume", {
      sessionRef: fakeSessionRef,
      sourceSessionId: firstSessionId,
      projectPath,
      experimentId: experiment.experimentId,
    }));

    expect(resumed.ok).toBe(true);
    const resumedSessionId = (resumed.payload as { session: { sessionId: string } }).session.sessionId;
    expect(resumedSessionId).not.toBe(firstSessionId);
    expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
    const resumedKernelCall = vi.mocked(runtimeDriver.startKernel).mock.calls.at(-1) as unknown[];
    expect(resumedKernelCall.slice(0, 4)).toEqual([
      projectPath,
      experiment.experimentId,
      "control",
      firstPayload.experiment.stationSnapshotId,
    ]);
    expectStartKernelBoundToScope(resumedKernelCall, {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: resumedSessionId,
      stationSnapshotId: firstPayload.experiment.stationSnapshotId,
    });
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls).toEqual([[
      {
        projectId,
        experimentId: experiment.experimentId,
        sessionId: resumedSessionId,
        stationSnapshotId: firstPayload.experiment.stationSnapshotId,
      },
      undefined,
    ]]);
  });

  it("never issues consent when resume confirmation is absent, false, or a non-boolean value", async () => {
    const { adapter, experiment, fakeSessionRef, issueIdentityQueryConsentReceipt, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const source = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sourcePayload = source.payload as {
      experiment: { stationSnapshotId: string };
      session: { sessionId: string };
    };
    const sourceSessionId = sourcePayload.session.sessionId;
    await adapter.handle(request("experiment.stop", { projectId, experimentId: experiment.experimentId }, sourceSessionId));
    const candidates: unknown[] = [undefined, false, "true", 1, { confirmed: true }];

    for (const candidate of candidates) {
      const base = {
        sessionRef: fakeSessionRef,
        sourceSessionId,
        projectPath,
        experimentId: experiment.experimentId,
      };
      const resumed = candidate === undefined
        ? await adapter.handle(typedRequest("session.resume", base))
        : candidate === false
          ? await adapter.handle(typedRequest("session.resume", { ...base, confirmIdentityQueries: false }))
          : await adapter.handle(request("session.resume", { ...base, confirmIdentityQueries: candidate } as never));
      expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
      expect(vi.mocked(runtimeDriver.checkStation).mock.calls.every((call) => call[1] === undefined)).toBe(true);
      if (!resumed.ok) continue;
      const resumedSessionId = (resumed.payload as { session: { sessionId: string } }).session.sessionId;
      await adapter.handle(request("experiment.stop", {
        projectId,
        experimentId: experiment.experimentId,
      }, resumedSessionId));
    }
  });

  it("returns an explicit unsupported-version error", async () => {
    const { adapter, projectPath } = setup();
    const invalid = request("initialize", { projectPath }) as any;
    invalid.schemaVersion = "0.9.0";
    const response = await adapter.handle(invalid);

    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("UNSUPPORTED_SCHEMA_VERSION");
  });

  it("rejects a caller-supplied InstrMCP endpoint before the Station health gate", async () => {
    const { adapter, createAgentBridge, projectPath } = setup();
    const response = await adapter.handle(request("initialize", {
      projectPath,
      mcpEndpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
    }));

    expect(response).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/cannot enable instrument access before a Station health gate/i) },
    });
    expect(createAgentBridge).not.toHaveBeenCalled();
  });

  it("wires BYOK Settings through the portable config without returning the key", async () => {
    const { adapter } = setup();
    const saved = await adapter.handle(request("config.saveProvider", {
      provider: "openai",
      baseUrl: "https://provider.example/v1",
      apiKey: "adapter-secret",
      defaultModel: "gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const config = await adapter.handle(request("config.get", {}));
    const models = await adapter.handle(request("model.list", { provider: "openai" }));

    expect(saved).toMatchObject({
      ok: true,
      payload: { defaultModel: "openai/gpt-5.6-terra", thinkingLevel: "xhigh" },
    });
    expect(config).toMatchObject({
      ok: true,
      payload: { configuredProviders: [{ provider: "openai", hasCredential: true }] },
    });
    expect(JSON.stringify(config)).not.toContain("adapter-secret");
    expect(models).toMatchObject({ ok: true, payload: { models: [{ modelId: "gpt-5.6-terra" }] } });
  });

  it("exposes live InstrMCP configuration and applies only validated, policy-safe visibility changes", async () => {
    const { adapter, bridges, experiment, projectPath } = setup();
    await adapter.handle(request("initialize", { projectPath, experimentId: experiment.experimentId }));

    expect(await adapter.handle(request("instrmcp.config.get", {}))).toMatchObject({
      ok: true,
      payload: {
        config: {
          available: true,
          connected: true,
          tools: [
            { name: "qcodes_get_parameter", enabled: true, policyLocked: false },
            { name: "measureit_kill_sweep", enabled: false, policyLocked: true },
          ],
          instruments: [{ name: "demo_gate", type: "MockDAC" }],
        },
      },
    });

    const disabled = await adapter.handle(request("instrmcp.tool.setEnabled", {
      toolName: "qcodes_get_parameter",
      enabled: false,
    }));
    expect(disabled.ok).toBe(true);
    expect((disabled.payload as { config: { tools: Array<{ name: string; enabled: boolean }> } }).config.tools)
      .toContainEqual(expect.objectContaining({ name: "qcodes_get_parameter", enabled: false }));
    expect(bridges[0].getInstrMcpConfiguration().tools[0].enabled).toBe(false);

    expect(await adapter.handle(request("instrmcp.paramFilter.save", {
      paramFilter: {
        enabled: true,
        drivers: { MockDAC: { hidden: ["ch*.voltage", "ch*.voltage"] } },
      },
    }))).toMatchObject({
      ok: true,
      payload: { config: { paramFilter: { drivers: { MockDAC: { hidden: ["ch*.voltage"] } } } } },
    });

    expect(await adapter.handle(request("instrmcp.tool.setEnabled", {
      toolName: "measureit_kill_sweep",
      enabled: true,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/safety policy/i) } });
    expect(await adapter.handle(request("instrmcp.tool.setEnabled", {
      toolName: "invented_tool",
      enabled: false,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown instrmcp tool/i) } });
    expect(await adapter.handle(request("instrmcp.paramFilter.save", {
      paramFilter: { enabled: true, drivers: { MockDAC: { hidden: ["../../secret"] } } },
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/pattern is invalid/i) } });
  });

  it("merges every parameter declared by the frozen Station into the live Dashboard inventory", async () => {
    const frozenStationProfile = [
      "instruments:",
      "  qdb_xnedofzgi:",
      "    type: lab.QdbDevice",
      "    parameters:",
      "      barrier_compensation: {}",
      "      barrier_voltage_V: {alias: b8, label: Barrier voltage, unit: V}",
      "      extra_barrier_angle_rad: {unit: rad}",
      "      readout_expectation: {}",
      "",
    ].join("\n");
    const { adapter, experiment, projectPath } = setup({
      frozenControlDescriptor: simulatedStationControlDescriptor(),
      frozenStationProfile,
    });
    await adapter.handle(request("initialize", { projectPath, experimentId: experiment.experimentId }));

    expect(await adapter.handle(request("instrmcp.config.get", {}))).toMatchObject({
      ok: true,
      payload: {
        config: {
          instruments: [
            {
              name: "qdb_xnedofzgi",
              type: "lab.QdbDevice",
              parameters: [
                "barrier_compensation",
                "barrier_voltage_V",
                "extra_barrier_angle_rad",
                "readout_expectation",
              ],
              parameterMetadata: {
                barrier_voltage_V: { alias: "b8", label: "Barrier voltage", unit: "V" },
              },
            },
            { name: "demo_gate", type: "MockDAC", parameters: ["dac1"] },
          ],
        },
      },
    });
  });

  it("stores remote Station credentials privately and returns only non-secret Station metadata", async () => {
    const privateConfig = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-station-credentials-")));
    roots.push(privateConfig);
    const credentialStore = new DesktopCredentialStore(privateConfig);
    const { adapter, projectPath, stationRegistry } = setup({ credentialStore });
    const response = await adapter.handle(request("station.endpoint.add", {
      name: "Remote Station",
      endpoint: {
        url: "https://station.example/mcp",
        transport: "http",
        local: false,
        headers: { Authorization: "Bearer station-secret" },
      },
    }));

    expect(response).toMatchObject({ ok: true, payload: { station: { name: "Remote Station", stationType: "remote" } } });
    const record = stationRegistry.list().find((candidate) => candidate.name === "Remote Station");
    expect(record?.endpoint).toMatchObject({
      url: "https://station.example/mcp",
      transport: "http",
      local: false,
      credentialRef: expect.stringMatching(/^station-cred-/),
    });
    expect(credentialStore.resolveStationEndpoint(record!.endpoint!.credentialRef!)).toEqual({
      authorization: "Bearer station-secret",
    });
    expectPrivateMode(credentialStore.path, 0o600);
    const publicArtifacts = [
      JSON.stringify(response),
      readFileSync(join(projectPath, "test-stations", record!.stationId, "station.json"), "utf8"),
      readFileSync(join(projectPath, ".qdevbot", "project.json"), "utf8"),
    ].join("\n");
    expect(publicArtifacts).not.toContain("station-secret");
    expect(publicArtifacts).not.toContain("Authorization");
  });

  it("rejects authenticated non-TLS remote Station endpoints without persisting credentials", async () => {
    const privateConfig = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-station-credentials-")));
    roots.push(privateConfig);
    const credentialStore = new DesktopCredentialStore(privateConfig);
    const { adapter } = setup({ credentialStore });

    const response = await adapter.handle(request("station.endpoint.add", {
      name: "Unsafe Remote",
      endpoint: {
        url: "http://station.example/mcp",
        transport: "http",
        local: false,
        headers: { Authorization: "Bearer never-write-this" },
      },
    }));

    expect(response).toMatchObject({ ok: false, error: { code: "DESKTOP_OPERATION_FAILED" } });
    expect(JSON.stringify(response)).not.toContain("never-write-this");
    expect(credentialStore.hasStationEndpoint("station-cred-00000000-0000-4000-8000-000000000000")).toBe(false);
  });

  it("flushes the exact open Jupyter frontend before serving Project notebook summaries", async () => {
    const { adapter, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const files = await adapter.handle(request("project.files.list", { projectId }));
    const projectFile = await adapter.handle(request("project.files.read", {
      projectId,
      relativePath: experiment.mainNotebook,
    }));
    const flushed = await adapter.handle(request("notebook.flush", {
      projectId,
      experimentId: experiment.experimentId,
    }));
    const notebook = await adapter.handle(request("notebook.summary", {
      projectId,
      experimentId: experiment.experimentId,
    }));
    const layout = {
      experimentId: experiment.experimentId,
      name: "Live",
      cards: [],
      updatedAt: "old",
    };
    await adapter.handle(request("dashboard.layout.save", { projectId, experimentId: experiment.experimentId, layout }));
    const restored = await adapter.handle(request("dashboard.layout.get", { projectId, experimentId: experiment.experimentId }));

    expect(files.ok).toBe(true);
    expect((files.payload as { entries: Array<{ name: string }> }).entries.map((entry) => entry.name)).toContain("experiments");
    expect(projectFile).toMatchObject({
      ok: true,
      payload: { file: { path: experiment.mainNotebook, encoding: "utf8", sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } },
    });
    expect(runtimeDriver.flushNotebook).toHaveBeenCalledWith(projectPath, experiment.experimentId);
    expect(flushed).toMatchObject({
      ok: true,
      payload: { notebookPath: experiment.mainNotebook, saved: true },
    });
    expect(notebook).toMatchObject({ ok: true, payload: { notebook: { path: experiment.mainNotebook } } });
    expect(restored).toMatchObject({ ok: true, payload: { layout: { name: "Live" } } });
  });

  it("wires external data provenance and local-only diagnostics through the real contract", async () => {
    const externalRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-adapter-external-")));
    roots.push(externalRoot);
    const sourcePath = join(externalRoot, "trace.csv");
    writeFileSync(sourcePath, "gate,current\n0.1,2e-9\n", "utf8");

    const runtimeRoot = join(externalRoot, "runtime");
    // The layout has to be the one the service will look in: `bin/python` is
    // the POSIX spelling, and a managed environment on Windows keeps its
    // interpreter at `venv\Scripts\python.exe`.
    const runtimePython = pythonForEnvironment(runtimeRoot, "managed");
    mkdirSync(dirname(runtimePython), { recursive: true });
    writeFileSync(runtimePython, "", "utf8");
    const runtimeEnvironmentService = new DesktopRuntimeEnvironmentService({
      configDirectory: join(externalRoot, "config"),
      managedEnvironmentPath: runtimeRoot,
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: () => ({
        pythonVersion: "3.13.5",
        packages: testRuntimePackages(),
      }),
    });
    const { adapter, experiment, projectPath } = setup({ runtimeEnvironmentService });
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;

    const discovered = await adapter.handle(request("data.external.discover", {
      projectId,
      experimentId: experiment.experimentId,
      sourcePath,
    }));
    const read = await adapter.handle(request("data.external.read", {
      projectId,
      experimentId: experiment.experimentId,
      sourcePath,
    }));
    const copied = await adapter.handle(request("data.external.copy", {
      projectId,
      experimentId: experiment.experimentId,
      sourcePath,
      destinationKind: "data",
    }));
    const provenance = await adapter.handle(request("data.provenance.list", {
      projectId,
      experimentId: experiment.experimentId,
    }));

    expect(discovered).toMatchObject({ ok: true, payload: { sourceType: "file" } });
    expect(read).toMatchObject({ ok: true, payload: { file: { content: expect.stringContaining("gate,current") } } });
    expect(copied).toMatchObject({
      ok: true,
      payload: { provenance: { destinationPath: `data/${experiment.experimentId}/trace.csv` } },
    });
    expect((provenance.payload as { entries: Array<{ operation: string }> }).entries.map((entry) => entry.operation))
      .toEqual(["discover", "read", "copy"]);

    const summary = await adapter.handle(request("diagnostics.summary", { projectId }));
    const destinationPath = join(externalRoot, "diagnostics.json.gz");
    const exported = await adapter.handle(request("diagnostics.export", { projectId, destinationPath }));
    expect(summary, JSON.stringify(summary, null, 2)).toMatchObject({
      ok: true,
      payload: {
        diagnostics: {
          privacy: { telemetryEnabled: false, supportBackendConfigured: false, exportIsLocalOnly: true },
          codeOss: { revision: "fabdb6a30b49f79a7aba0f2ad9df9b399473380f" },
          runtime: { status: "ready", versions: { qcodes: "0.56.0" } },
        },
      },
    });
    expect(exported).toMatchObject({ ok: true, payload: { path: destinationPath, uploaded: false } });
    expectPrivateMode(destinationPath, 0o600);
  });

  it("freezes Station identity, binds runtime before health, and wires the Agent to the real endpoint", async () => {
    const {
      adapter,
      createAgentBridge,
      events,
      experiment,
      fakeSessionRef,
      projectPath,
      runtimeDriver,
      sharedInstrMcpAdapter,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    let attachedBridge: FakeBridge | null = null;
    createAgentBridge.mockImplementationOnce(async (options) => {
      expect(events.some((event) => event.eventType === "experiment.control.ready")).toBe(false);
      expect(options.instrMcpAdapter).toBe(sharedInstrMcpAdapter);
      attachedBridge = new FakeBridge(99, fakeSessionRef);
      return attachedBridge;
    });

    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      profile: "coding",
    }));

    expect(started).toMatchObject({
      ok: true,
      payload: {
        session: { kernelMode: "control", status: "running", profile: "coding", qdevbotSessionRef: fakeSessionRef },
        runtime: { projectServer: "ready", kernel: "ready", instrMcp: "connected" },
        experiment: {
          stationSnapshotId: expect.any(String),
          sessions: expect.arrayContaining([
            expect.objectContaining({ qdevbotSessionRef: fakeSessionRef }),
          ]),
        },
      },
    });
    const startedPayload = started.payload as {
      experiment: { stationSnapshotId: string; sessions: Array<{ sessionId: string }> };
      session: { sessionId: string };
    };
    const controlStartCall = vi.mocked(runtimeDriver.startKernel).mock.calls.at(-1) as unknown[];
    expect(controlStartCall.slice(0, 4)).toEqual([
      projectPath,
      experiment.experimentId,
      "control",
      expect.any(String),
    ]);
    expectStartKernelBoundToScope(controlStartCall, {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: startedPayload.session.sessionId,
      stationSnapshotId: startedPayload.experiment.stationSnapshotId,
    });
    expect(runtimeDriver.bindInstrMcp).toHaveBeenCalledBefore(vi.mocked(runtimeDriver.checkStation));
    expect(createAgentBridge).toHaveBeenLastCalledWith(expect.objectContaining({
      instrMcpConfig: { url: "http://127.0.0.1:8123/mcp" },
      instrMcpAdapter: sharedInstrMcpAdapter,
      profile: "coding",
      instrumentAccess: "required",
    }));
    expect(attachedBridge!.continueAfterResume).not.toHaveBeenCalled();
    const ready = events.find((event) => event.eventType === "experiment.control.ready")!;
    const reopened = DesktopProjectStore.open(projectPath).getProject().experiments[0]!;
    expect(startedPayload.experiment.stationSnapshotId).toBe(
      (ready.payload as { stationSnapshotId: string }).stationSnapshotId,
    );
    expect(reopened.stationSnapshotId).toBe(startedPayload.experiment.stationSnapshotId);
    expect(startedPayload.experiment.sessions.map((session) => session.sessionId)).toContain(
      startedPayload.session.sessionId,
    );
  });

  it("threads a typed literal-true confirmation into control startup and passes only the internal receipt", async () => {
    const {
      adapter,
      events,
      experiment,
      fakeSessionRef,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;

    const started = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;
    const internalReceipt = issueIdentityQueryConsentReceipt.mock.results[0]?.value;

    expect(started.ok).toBe(true);
    expect(containsObjectKey(started.payload, "identityQueryConsentReceipt")).toBe(false);
    expect(containsObjectKey(started.payload, "recordMac")).toBe(false);
    expect(containsObjectKey(started.payload, "receiptId")).toBe(false);
    expect(containsIdentityConsentReceiptShape(started.payload)).toBe(false);
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledWith(expect.objectContaining({
      projectId,
      experimentId: experiment.experimentId,
      sessionId,
      stationSnapshotId: expect.any(String),
    }));
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls[0][1]).toBe(internalReceipt);
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls[0][0])
      .toEqual(issueIdentityQueryConsentReceipt.mock.calls[0][0]);
    expect(events.find((event) => (
      event.eventType === "audit.appended"
      && event.sessionId === sessionId
      && event.payload.entry.summary === "Experiment Session started"
    ))).toMatchObject({
      payload: { entry: { details: { callerReceiptIgnored: false } } },
    });
  });

  it("securely ignores caller receipt and health fields on confirmed start while auditing backend authority", async () => {
    const {
      adapter,
      backendStationHealth,
      bridges,
      events,
      experiment,
      fakeSessionRef,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const forgedHealth: DesktopStationHealth = {
      ...backendStationHealth,
      checkedAt: "2000-01-01T00:00:00.000Z",
      instruments: [{ id: "forged", name: "forged", status: "healthy" }],
    };

    const response = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
      identityQueryConsentReceipt: { authority: { sessionId: "forged" }, recordMac: "0".repeat(64) },
      stationHealth: forgedHealth,
    } as never));

    expect(response).toMatchObject({
      ok: true,
      payload: {
        experiment: { stationSnapshotId: expect.any(String) },
        session: { sessionId: expect.any(String) },
      },
    });
    const payload = response.payload as {
      experiment: { stationSnapshotId: string };
      session: { sessionId: string };
    };
    const internalReceipt = issueIdentityQueryConsentReceipt.mock.results[0]?.value;
    const scope = {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: payload.session.sessionId,
      stationSnapshotId: payload.experiment.stationSnapshotId,
    };
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledOnce();
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledWith(scope);
    expect(internalReceipt).toBeDefined();
    expect(internalReceipt?.recordMac).not.toBe("0".repeat(64));
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls).toEqual([[scope, internalReceipt]]);
    expectStartKernelBoundToScope(
      vi.mocked(runtimeDriver.startKernel).mock.calls[0] as unknown[],
      scope,
    );
    expect(bridges.at(-1)?.continueAfterResume).not.toHaveBeenCalled();
    expect(containsObjectKey(response.payload, "identityQueryConsentReceipt")).toBe(false);
    expect(containsObjectKey(response.payload, "recordMac")).toBe(false);
    expect(containsObjectKey(response.payload, "receiptId")).toBe(false);
    expect(containsIdentityConsentReceiptShape(response.payload)).toBe(false);
    const audit = events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Experiment Session started"
    ));
    expect(audit).toMatchObject({
      sessionId: payload.session.sessionId,
      payload: {
        entry: {
          details: {
            callerHealthIgnored: true,
            callerReceiptIgnored: true,
            stationHealth: backendStationHealth,
          },
        },
      },
    });
    expect(JSON.stringify(audit)).not.toContain(forgedHealth.checkedAt);
    expect(JSON.stringify(audit)).not.toContain("0".repeat(64));
    expect(JSON.stringify(audit)).not.toContain('"sessionId":"forged"');
  });

  it("audits caller-health omission independently when only a caller receipt accompanies confirmed start", async () => {
    const {
      adapter,
      backendStationHealth,
      events,
      experiment,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const forgedReceipt = {
      authority: { sessionId: "forged", identityQueries: [{ instrument: "forged", parameter: "identity" }] },
      recordMac: "0".repeat(64),
    };

    const response = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
      identityQueryConsentReceipt: forgedReceipt,
    } as never));

    expect(response).toMatchObject({
      ok: true,
      payload: {
        experiment: { stationSnapshotId: expect.any(String) },
        session: { sessionId: expect.any(String) },
      },
    });
    const payload = response.payload as {
      experiment: { stationSnapshotId: string };
      session: { sessionId: string };
    };
    const scope = {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: payload.session.sessionId,
      stationSnapshotId: payload.experiment.stationSnapshotId,
    };
    const internalReceipt = issueIdentityQueryConsentReceipt.mock.results[0]?.value;
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledOnce();
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledWith(scope);
    expect(internalReceipt).toBeDefined();
    expect(internalReceipt).not.toEqual(forgedReceipt);
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls).toEqual([[scope, internalReceipt]]);
    expectStartKernelBoundToScope(
      vi.mocked(runtimeDriver.startKernel).mock.calls[0] as unknown[],
      scope,
    );
    expect(containsIdentityConsentReceiptShape(response.payload)).toBe(false);
    const audit = events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Experiment Session started"
    ));
    expect(audit).toMatchObject({
      sessionId: payload.session.sessionId,
      payload: {
        entry: {
          details: {
            callerHealthIgnored: false,
            callerReceiptIgnored: true,
            stationHealth: backendStationHealth,
          },
        },
      },
    });
    expect(JSON.stringify(audit)).not.toContain("0".repeat(64));
    expect(JSON.stringify(audit)).not.toContain('"sessionId":"forged"');
  });

  it("securely ignores caller receipt and health fields on confirmed resume while auditing backend authority", async () => {
    const {
      adapter,
      backendStationHealth,
      bridges,
      events,
      experiment,
      fakeSessionRef,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const source = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sourcePayload = source.payload as {
      experiment: { stationSnapshotId: string };
      session: { sessionId: string };
    };
    const sourceSessionId = sourcePayload.session.sessionId;
    await adapter.handle(request("experiment.stop", {
      projectId,
      experimentId: experiment.experimentId,
    }, sourceSessionId));
    vi.mocked(runtimeDriver.startKernel).mockClear();
    vi.mocked(runtimeDriver.bindInstrMcp).mockClear();
    vi.mocked(runtimeDriver.checkStation).mockClear();
    const forgedHealth: DesktopStationHealth = {
      ...backendStationHealth,
      checkedAt: "2000-01-01T00:00:00.000Z",
      instruments: [{ id: "forged", name: "forged", status: "healthy" }],
    };

    const response = await adapter.handle(request("session.resume", {
      sessionRef: fakeSessionRef,
      sourceSessionId,
      projectPath,
      experimentId: experiment.experimentId,
      confirmIdentityQueries: true,
      identityQueryConsentReceipt: { authority: { sessionId: "forged" }, recordMac: "0".repeat(64) },
      stationHealth: forgedHealth,
    } as never));

    expect(response).toMatchObject({
      ok: true,
      payload: { session: { sessionId: expect.any(String) } },
    });
    const resumedSessionId = (response.payload as { session: { sessionId: string } }).session.sessionId;
    expect(resumedSessionId).not.toBe(sourceSessionId);
    const stationSnapshotId = sourcePayload.experiment.stationSnapshotId;
    const scope = {
      projectId,
      experimentId: experiment.experimentId,
      sessionId: resumedSessionId,
      stationSnapshotId,
    };
    const internalReceipt = issueIdentityQueryConsentReceipt.mock.results[0]?.value;
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledOnce();
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledWith(scope);
    expect(internalReceipt).toBeDefined();
    expect(internalReceipt?.recordMac).not.toBe("0".repeat(64));
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls).toEqual([[scope, internalReceipt]]);
    expectStartKernelBoundToScope(
      vi.mocked(runtimeDriver.startKernel).mock.calls[0] as unknown[],
      scope,
    );
    expect(bridges.at(-1)?.continueAfterResume).toHaveBeenCalledWith(backendStationHealth);
    expect(bridges.at(-1)?.continueAfterResume).not.toHaveBeenCalledWith(forgedHealth);
    expect(containsObjectKey(response.payload, "identityQueryConsentReceipt")).toBe(false);
    expect(containsObjectKey(response.payload, "recordMac")).toBe(false);
    expect(containsObjectKey(response.payload, "receiptId")).toBe(false);
    expect(containsIdentityConsentReceiptShape(response.payload)).toBe(false);
    const audit = events.find((event) => (
      event.eventType === "audit.appended"
      && event.payload.entry.summary === "Persistent Agent Session resumed as a new run segment"
    ));
    expect(audit).toMatchObject({
      sessionId: resumedSessionId,
      payload: {
        entry: {
          details: {
            sourceSessionId,
            resumedSessionId,
            callerHealthIgnored: true,
            callerReceiptIgnored: true,
            stationHealth: backendStationHealth,
          },
        },
      },
    });
    expect(JSON.stringify(audit)).not.toContain(forgedHealth.checkedAt);
    expect(JSON.stringify(audit)).not.toContain("0".repeat(64));
    expect(JSON.stringify(audit)).not.toContain('"sessionId":"forged"');
  });

  it("never issues consent for absent, false, string, number, or object confirmation values", async () => {
    const candidates: unknown[] = [undefined, false, "true", 1, { confirmed: true }];

    for (const candidate of candidates) {
      const { adapter, experiment, issueIdentityQueryConsentReceipt, projectPath, runtimeDriver } = setup();
      const initialized = await adapter.handle(request("initialize", { projectPath }));
      const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
      const base = {
        projectId,
        experimentId: experiment.experimentId,
        kernelMode: "control" as const,
        model: "openai/gpt-5.6-terra",
        thinkingLevel: "xhigh" as const,
      };
      const response = candidate === undefined
        ? await adapter.handle(typedRequest("experiment.start", base))
        : candidate === false
          ? await adapter.handle(typedRequest("experiment.start", { ...base, confirmIdentityQueries: false }))
          : await adapter.handle(request("experiment.start", { ...base, confirmIdentityQueries: candidate } as never));

      expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
      expect(vi.mocked(runtimeDriver.checkStation).mock.calls.every((call) => call[1] === undefined)).toBe(true);
    }
  });

  it("securely ignores caller receipt and health fields on unconfirmed or false-confirmed control start", async () => {
    const cases = [
      { confirmation: false, callerReceipt: undefined },
      {
        confirmation: undefined,
        callerReceipt: { receiptId: "frontend-forged", recordMac: "0".repeat(64) },
      },
    ] as const;

    for (const { confirmation, callerReceipt } of cases) {
      const {
        adapter,
        backendStationHealth,
        bridges,
        events,
        experiment,
        issueIdentityQueryConsentReceipt,
        projectPath,
        runtimeDriver,
      } = setup();
      const initialized = await adapter.handle(request("initialize", { projectPath }));
      const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
      const forgedHealth: DesktopStationHealth = {
        checkedAt: "2000-01-01T00:00:00.000Z",
        endpointStatus: "reachable",
        instruments: [{ id: "forged", name: "forged", status: "healthy" }],
        failures: [],
        safetyLock: false,
      };
      const rawPayload = {
        projectId,
        experimentId: experiment.experimentId,
        kernelMode: "control",
        model: "openai/gpt-5.6-terra",
        thinkingLevel: "xhigh",
        ...(confirmation === undefined ? {} : { confirmIdentityQueries: confirmation }),
        identityQueryConsentReceipt: callerReceipt,
        stationHealth: forgedHealth,
      };
      expect(Object.prototype.hasOwnProperty.call(rawPayload, "identityQueryConsentReceipt")).toBe(true);
      const response = await adapter.handle(request("experiment.start", rawPayload as never));

      expect(response).toMatchObject({
        ok: true,
        payload: {
          experiment: { stationSnapshotId: expect.any(String) },
          session: { sessionId: expect.any(String) },
        },
      });
      const payload = response.payload as {
        experiment: { stationSnapshotId: string };
        session: { sessionId: string };
      };
      const scope = {
        projectId,
        experimentId: experiment.experimentId,
        sessionId: payload.session.sessionId,
        stationSnapshotId: payload.experiment.stationSnapshotId,
      };
      expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
      expect(vi.mocked(runtimeDriver.checkStation).mock.calls).toEqual([[scope, undefined]]);
      expectStartKernelBoundToScope(
        vi.mocked(runtimeDriver.startKernel).mock.calls[0] as unknown[],
        scope,
      );
      expect(bridges.at(-1)?.continueAfterResume).not.toHaveBeenCalled();
      expect(containsObjectKey(response.payload, "identityQueryConsentReceipt")).toBe(false);
      expect(containsObjectKey(response.payload, "recordMac")).toBe(false);
      expect(containsObjectKey(response.payload, "receiptId")).toBe(false);
      expect(containsIdentityConsentReceiptShape(response.payload)).toBe(false);
      const audit = events.find((event) => (
        event.eventType === "audit.appended"
        && event.payload.entry.summary === "Experiment Session started"
      ));
      expect(audit).toMatchObject({
        sessionId: payload.session.sessionId,
        payload: {
          entry: {
            details: {
              callerHealthIgnored: true,
              callerReceiptIgnored: true,
              stationHealth: backendStationHealth,
            },
          },
        },
      });
      expect(JSON.stringify(audit)).not.toContain(forgedHealth.checkedAt);
      expect(JSON.stringify(audit)).not.toContain("frontend-forged");
      expect(JSON.stringify(audit)).not.toContain("0".repeat(64));
    }
  });

  it("does not turn a confirmed Station-library health request into control-Session consent", async () => {
    const {
      adapter,
      experiment,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
      station,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;

    const libraryHealth = await adapter.handle(typedRequest("station.health", {
      projectId,
      stationId: station.stationId,
      allowIdentityQueries: true,
    }));
    const started = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));

    expect(libraryHealth.ok).toBe(true);
    expect(started.ok).toBe(true);
    expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls[0][1]).toBeUndefined();
  });

  it("does not require Project safety acceptance for a Station-library health preview", async () => {
    const descriptor = simulatedStationControlDescriptor();
    const {
      adapter,
      projectPath,
      runtimeDriver,
      station,
    } = setup({ frozenControlDescriptor: descriptor });
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    vi.mocked(runtimeDriver.verifySafetyState).mockRejectedValueOnce(
      new Error("No exact reviewed authorization exists for this Station's built-in safety plan."),
    );

    const response = await adapter.handle(typedRequest("station.health", {
      projectId,
      stationId: station.stationId,
      allowIdentityQueries: false,
    }));

    expect(response).toMatchObject({
      ok: true,
      payload: {
        health: {
          endpointStatus: "reachable",
          failures: [],
        },
      },
    });
    expect(runtimeDriver.verifySafetyState).not.toHaveBeenCalled();
  });

  it("refreshes local connectivity through the exact active control Session and reuses identity consent only when requested", async () => {
    const {
      adapter,
      experiment,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
      station,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    }));
    expect(started.ok).toBe(true);
    const internalReceipt = issueIdentityQueryConsentReceipt.mock.results[0]?.value;
    const scope = vi.mocked(runtimeDriver.checkStation).mock.calls[0]?.[0];
    vi.mocked(runtimeDriver.checkStation).mockClear();

    expect((await adapter.handle(typedRequest("station.health", {
      projectId,
      stationId: station.stationId,
      allowIdentityQueries: false,
    }))).ok).toBe(true);
    expect((await adapter.handle(typedRequest("station.health", {
      projectId,
      stationId: station.stationId,
      allowIdentityQueries: true,
    }))).ok).toBe(true);
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls).toEqual([
      [scope, undefined],
      [scope, internalReceipt],
    ]);
  });

  it("routes Stop and runtime recovery through the lifecycle without replay", async () => {
    const {
      adapter,
      bridges,
      events,
      experiment,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmIdentityQueries: true,
    }));
    const internalReceipt = issueIdentityQueryConsentReceipt.mock.results[0]?.value;

    const recovered = await adapter.handle(request("runtime.recover", {
      projectId,
      experimentId: experiment.experimentId,
      component: "instrmcp",
      identityQueryConsentReceipt: { receiptId: "frontend-forged", recordMac: "0".repeat(64) },
    } as never));
    expect(issueIdentityQueryConsentReceipt).toHaveBeenCalledOnce();
    if (recovered.ok) {
      expect(recovered).toMatchObject({ payload: { runtime: { instrMcp: "connected" } } });
      expect(events.some((event) => event.eventType === "runtime.recovered")).toBe(true);
      expect(bridges[1].abort).toHaveBeenCalledOnce();
      expect(bridges[1].dispose).toHaveBeenCalledOnce();
      expect(bridges.at(-1)?.continueAfterResume).toHaveBeenCalledOnce();
      expect(vi.mocked(runtimeDriver.checkStation).mock.calls.map((call) => call[1])).toEqual([
        internalReceipt,
        internalReceipt,
      ]);
    } else {
      expect(events.some((event) => event.eventType === "runtime.recovered")).toBe(false);
      expect(vi.mocked(runtimeDriver.checkStation).mock.calls.map((call) => call[1])).toEqual([internalReceipt]);
    }

    const stopped = await adapter.handle(request("experiment.stop", {
      projectId,
      experimentId: experiment.experimentId,
    }));
    expect(stopped).toMatchObject({
      ok: true,
      payload: { finalReadbacks: { "demo_gate.dac1": 0 } },
    });
    expect(runtimeDriver.requestGracefulStop).toHaveBeenCalledOnce();
    expect(runtimeDriver.runSafetyFinalization).toHaveBeenCalledOnce();
  });

  it("exposes a persistent safety lock and resolves it only after explicit provider verification", async () => {
    const { adapter, events, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    vi.mocked(runtimeDriver.runSafetyFinalization).mockRejectedValueOnce(new Error("simulated abort failure"));
    vi.mocked(runtimeDriver.verifySafetyState)
      .mockResolvedValueOnce({
        safe: false,
        failedInstruments: ["demo_gate"],
        readbacks: { "demo_gate.dac1": 0.2 },
      })
      .mockResolvedValueOnce({
        safe: true,
        failedInstruments: [],
        readbacks: { "demo_gate.dac1": 0 },
      });
    await adapter.handle(request("experiment.stop", { projectId, experimentId: experiment.experimentId }));

    const status = await adapter.handle(request("safety.status", { projectId }));
    expect(status).toMatchObject({
      ok: true,
      payload: {
        safety: {
          safetyLock: true,
          lastFailure: {
            failedInstruments: ["demo_gate"],
            lastReadings: { "demo_gate.dac1": 0.2 },
          },
        },
      },
    });
    await expect(adapter.handle(request("safety.resolve", {
      projectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: false,
    }))).resolves.toMatchObject({ ok: false });

    const sameStationRecovery = await adapter.handle(request("safety.resolve", {
      projectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: true,
      recoveryStationId: experiment.stationId,
    }));
    expect(sameStationRecovery).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/newer compatible Station revision/i) },
    });

    const resolved = await adapter.handle(request("safety.resolve", {
      projectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: true,
    }));
    expect(resolved).toMatchObject({
      ok: true,
      payload: {
        safety: { safetyLock: false },
        verificationReadbacks: { "demo_gate.dac1": 0 },
      },
    });
    expect(events.some((event) => event.eventType === "safety.locked")).toBe(true);
    expect(events.some((event) => event.eventType === "safety.resolved")).toBe(true);
  });

  it("rejects a late old-control frontend attestation in a revoked epoch and keeps idempotent revoke unauthorized", async () => {
    const projectPath = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-late-revoked-attestation-")));
    roots.push(projectPath);
    const driver = new LocalDesktopRuntimeDriver({ projectPath });
    const broker = driver.getDeviceWriteBroker();
    const attestedBroker = broker as unknown as FrontendAttestedDeviceWriteBroker;
    const oldKernelId = "late-old-control-kernel";
    await broker.bindRuntime({ kernelId: oldKernelId, mcpEndpoint: "http://127.0.0.1:8123/mcp" });
    const initial = broker.getStatus();
    await attestedBroker.setNormalWritesAuthorized(true, {
      expectedEpoch: initial.epoch,
      expectedKernelId: oldKernelId,
    });
    const firstRevocation = await broker.revokeNormalWrites("late-attestation-estop");
    const lateOutcome = await attestedBroker.setNormalWritesAuthorized(true, {
      expectedEpoch: initial.epoch,
      expectedKernelId: oldKernelId,
    }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    const idempotentRevocation = await broker.revokeNormalWrites("late-attestation-estop");

    expect(firstRevocation.status).toMatchObject({
      writesRevoked: true,
      normalWritesAuthorized: false,
      operationId: "late-attestation-estop",
    });
    expect(lateOutcome).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/revok|epoch|kernel|attest|authoriz/i),
    });
    expect(idempotentRevocation.status).toMatchObject({
      writesRevoked: true,
      normalWritesAuthorized: false,
      epoch: firstRevocation.status.epoch,
      operationId: "late-attestation-estop",
    });
    expect(broker.getStatus()).toMatchObject({
      writesRevoked: true,
      normalWritesAuthorized: false,
      epoch: firstRevocation.status.epoch,
    });
  });

  it("rejects an old frontend attestation after recovery rotation and authorizes only the fresh bound kernel in that epoch", async () => {
    const projectPath = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-stale-recovery-attestation-")));
    roots.push(projectPath);
    const driver = new LocalDesktopRuntimeDriver({ projectPath });
    const broker = driver.getDeviceWriteBroker();
    const attestedBroker = broker as unknown as FrontendAttestedDeviceWriteBroker;
    const oldKernelId = "pre-recovery-control-kernel";
    const freshKernelId = "fresh-recovered-control-kernel";
    await broker.bindRuntime({ kernelId: oldKernelId, mcpEndpoint: "http://127.0.0.1:8123/mcp" });
    const initial = broker.getStatus();
    await attestedBroker.setNormalWritesAuthorized(true, {
      expectedEpoch: initial.epoch,
      expectedKernelId: oldKernelId,
    });
    await broker.revokeNormalWrites("recovery-attestation-estop");
    const recovered = await broker.recoverNormalWrites("recovery-attestation-estop");
    const staleOutcome = await attestedBroker.setNormalWritesAuthorized(true, {
      expectedEpoch: initial.epoch,
      expectedKernelId: oldKernelId,
    }).then(
      () => ({ status: "fulfilled" as const }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    const afterStaleAttempt = broker.getStatus();
    await broker.bindRuntime({ kernelId: freshKernelId, mcpEndpoint: "http://127.0.0.1:8123/mcp" });
    const beforeFreshAttestation = broker.getStatus();
    const freshOutcome = await attestedBroker.setNormalWritesAuthorized(true, {
      expectedEpoch: beforeFreshAttestation.epoch,
      expectedKernelId: freshKernelId,
    }).then(
      (status) => ({ status: "fulfilled" as const, value: status }),
      (error: unknown) => ({ status: "rejected" as const, error: error instanceof Error ? error.message : String(error) }),
    );
    await broker.bindRuntime({ kernelId: "next-control-generation", mcpEndpoint: "http://127.0.0.1:8123/mcp" });
    const afterKernelSwitch = broker.getStatus();
    await broker.bindRuntime({});
    const afterKernelClear = broker.getStatus();

    expect(recovered).toMatchObject({
      writesRevoked: false,
      normalWritesAuthorized: false,
      epoch: expect.any(Number),
    });
    expect(recovered.epoch).toBeGreaterThan(initial.epoch);
    expect(staleOutcome).toMatchObject({
      status: "rejected",
      error: expect.stringMatching(/stale|epoch|kernel|attest|authoriz/i),
    });
    expect(afterStaleAttempt).toMatchObject({
      writesRevoked: false,
      normalWritesAuthorized: false,
      epoch: recovered.epoch,
    });
    expect(beforeFreshAttestation).toMatchObject({
      writesRevoked: false,
      normalWritesAuthorized: false,
      epoch: recovered.epoch,
      boundKernelId: freshKernelId,
    });
    expect(freshOutcome).toMatchObject({
      status: "fulfilled",
      value: {
        writesRevoked: false,
        normalWritesAuthorized: true,
        epoch: recovered.epoch,
        boundKernelId: freshKernelId,
      },
    });
    expect(afterKernelSwitch).toMatchObject({
      writesRevoked: false,
      normalWritesAuthorized: false,
      epoch: recovered.epoch,
      boundKernelId: "next-control-generation",
    });
    expect(afterKernelClear).toMatchObject({
      writesRevoked: false,
      normalWritesAuthorized: false,
      epoch: recovered.epoch,
    });
    expect(afterKernelClear.boundKernelId).toBeUndefined();
  });

  it("keeps the real device-write epoch revoked through denied, unsafe, and failed public recovery, then rotates it only after verified safety", async () => {
    const projectPath = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-adapter-broker-recovery-")));
    roots.push(projectPath);
    const trustedConfigDirectory = `${projectPath}-trusted-config`;
    roots.push(trustedConfigDirectory);
    const store = DesktopProjectStore.create(projectPath, "Broker recovery authority");
    const stationRegistry = new DesktopStationRegistry(join(projectPath, "stations"));
    const station = stationRegistry.createSimulated(simulatedStationControlDescriptor(), "ready");
    const experiment = store.createExperiment({ name: "Recovery", stationId: station.stationId });
    const driver = new LocalDesktopRuntimeDriver({ projectPath });
    const broker = driver.getDeviceWriteBroker();
    const attestedBroker = broker as unknown as FrontendAttestedDeviceWriteBroker;
    const oldLease = broker.acquireNormalWriteLease("pre-estop-writer");
    let modeledKernelSequence = 0;
    const attestedFrontends: Array<{ kernelId: string; stationSnapshotId: string }> = [];
    vi.spyOn(driver, "startProjectServer").mockResolvedValue({ url: "http://127.0.0.1:9999/lab" });
    vi.spyOn(driver, "stopProjectServer").mockResolvedValue();
    vi.spyOn(driver, "startKernel").mockImplementation(async () => ({ kernelId: `broker-recovery-kernel-${++modeledKernelSequence}` }));
    vi.spyOn(driver, "stopKernel").mockResolvedValue();
    vi.spyOn(driver, "bindInstrMcp").mockResolvedValue({ url: "http://127.0.0.1:8123/mcp", transport: "http", local: true });
    vi.spyOn(driver, "getAgentInstrMcpAdapter").mockReturnValue({
      isConnected: () => true,
    } as unknown as InstrMCPAdapter);
    vi.spyOn(driver, "waitForControlFrontend").mockImplementation(async (kernelId, stationSnapshotId) => {
      attestedFrontends.push({ kernelId, stationSnapshotId });
      await broker.bindRuntime({ kernelId, mcpEndpoint: "http://127.0.0.1:8123/mcp" });
      await attestedBroker.setNormalWritesAuthorized(true, {
        expectedEpoch: broker.getStatus().epoch,
        expectedKernelId: kernelId,
      });
      return "attested";
    });
    vi.spyOn(driver, "checkStation").mockResolvedValue({
      checkedAt: "2026-07-30T00:00:00.000Z",
      endpointStatus: "reachable",
      instruments: [{ id: "demo_gate", name: "demo_gate", status: "healthy", readings: { dac1: 0.5 } }],
      failures: [],
      safetyLock: false,
    });
    vi.spyOn(driver, "requestEmergencyStop").mockImplementation(async (_snapshotId, options) => {
      await broker.revokeNormalWrites(options.operationId);
      return {
        operationId: options.operationId,
        safe: true,
        safetyRuleId: "simulated-safe-v1",
        finalReadbacks: { "demo_gate.dac1": 0 },
        finalReadbackEvidence: [{
          instrument: "demo_gate",
          parameter: "dac1",
          value: 0,
          observedAt: new Date().toISOString(),
        }],
        stepResults: [
          { phase: "abort", stepId: "abort-simulator", status: "completed", detail: "simulator aborted" },
          { phase: "finalize", stepId: "zero-simulator", status: "completed", detail: "simulator zeroed" },
          { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
        ],
      };
    });
    const bridges: FakeBridge[] = [];
    const adapter = new DesktopAdapter({
      createAgentBridge: async () => {
        const bridge = new FakeBridge(bridges.length);
        bridges.push(bridge);
        return bridge;
      },
      configService: new DesktopConfigService(trustedConfigDirectory),
      stationRegistry,
      recentProjects: new DesktopRecentProjects(join(projectPath, "recent-projects.json")),
      createRuntimeDriver: () => driver,
    });
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    if (!started.ok) throw new Error(started.error.message);
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;
    const frozenStationSnapshotId = store.getProject().experiments
      .find((candidate) => candidate.experimentId === experiment.experimentId)!.stationSnapshotId!;
    expect(attestedFrontends).toEqual([{
      kernelId: "broker-recovery-kernel-1",
      stationSnapshotId: frozenStationSnapshotId,
    }]);
    expect(driver.getDeviceWriteBrokerStatus()).toMatchObject({ writesRevoked: false, normalWritesAuthorized: true });
    let normalWriteValue = 0;
    await expect(oldLease.dispatch(async () => { normalWriteValue = 0.5; })).resolves.toBeUndefined();
    expect(normalWriteValue).toBe(0.5);
    bridges.at(-1)!.abort.mockRejectedValueOnce(new Error("cleanup remains unproven"));
    expect(await adapter.handle(request("experiment.emergencyStop", {
      projectId,
      experimentId: experiment.experimentId,
      reason: "create a real revoked broker epoch",
    }, sessionId))).toMatchObject({ ok: false });
    const revoked = driver.getDeviceWriteBrokerStatus();
    expect(revoked).toMatchObject({
      writesRevoked: true,
      normalWritesAuthorized: false,
      operationId: expect.any(String),
    });
    await expect(oldLease.dispatch(async () => undefined)).rejects.toThrow(/epoch|revok|fenc/i);

    expect(await adapter.handle(request("safety.resolve", {
      projectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: false,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/explicit.*confirm/i) } });
    expect(driver.getDeviceWriteBrokerStatus()).toEqual(revoked);
    await expect(oldLease.dispatch(async () => undefined)).rejects.toThrow(/epoch|revok|fenc/i);

    const verificationCases = [
      {
        name: "unsafe verification",
        settle: (release: (value: { safe: boolean; failedInstruments: string[]; readbacks: Record<string, unknown> }) => void) => (
          release({ safe: false, failedInstruments: ["demo_gate"], readbacks: { "demo_gate.dac1": 0.2 } })
        ),
      },
      {
        name: "failed verification",
        settle: (_release: (value: { safe: boolean; failedInstruments: string[]; readbacks: Record<string, unknown> }) => void, reject: (error: Error) => void) => (
          reject(new Error("independent safety verification unavailable"))
        ),
      },
    ];
    for (const verificationCase of verificationCases) {
      let markVerificationStarted!: () => void;
      let releaseVerification!: (value: { safe: boolean; failedInstruments: string[]; readbacks: Record<string, unknown> }) => void;
      let rejectVerification!: (error: Error) => void;
      const verificationStarted = new Promise<void>((resolve) => { markVerificationStarted = resolve; });
      const verificationMaySettle = new Promise<{ safe: boolean; failedInstruments: string[]; readbacks: Record<string, unknown> }>((resolve, reject) => {
        releaseVerification = resolve;
        rejectVerification = reject;
      });
      vi.spyOn(driver, "verifySafetyState").mockImplementationOnce(async () => {
        markVerificationStarted();
        return await verificationMaySettle;
      });
      const pendingResolution = adapter.handle(request("safety.resolve", {
        projectId,
        experimentId: experiment.experimentId,
        confirmVerifiedRecovery: true,
      }));
      await verificationStarted;
      expect(driver.getDeviceWriteBrokerStatus(), `${verificationCase.name} must not unfence before verification settles`).toEqual(revoked);
      expect(() => broker.acquireNormalWriteLease(`during-${verificationCase.name}`)).toThrow(/revok|fenc/i);
      await expect(oldLease.dispatch(async () => undefined)).rejects.toThrow(/epoch|revok|fenc/i);
      verificationCase.settle(releaseVerification, rejectVerification);
      expect(await pendingResolution).toMatchObject({ ok: false });
      expect(driver.getDeviceWriteBrokerStatus()).toEqual(revoked);
      await expect(oldLease.dispatch(async () => undefined)).rejects.toThrow(/epoch|revok|fenc/i);
    }

    let markSafeVerificationStarted!: () => void;
    let releaseSafeVerification!: () => void;
    const safeVerificationStarted = new Promise<void>((resolve) => { markSafeVerificationStarted = resolve; });
    const safeVerificationMaySettle = new Promise<void>((resolve) => { releaseSafeVerification = resolve; });
    vi.spyOn(driver, "verifySafetyState").mockImplementationOnce(async () => {
      markSafeVerificationStarted();
      await safeVerificationMaySettle;
      return { safe: true, failedInstruments: [], readbacks: { "demo_gate.dac1": 0 } };
    });
    const authorizedResolution = adapter.handle(request("safety.resolve", {
      projectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: true,
    }));
    await safeVerificationStarted;
    expect(driver.getDeviceWriteBrokerStatus()).toEqual(revoked);
    expect(() => broker.acquireNormalWriteLease("before-safe-verification-returns")).toThrow(/revok|fenc/i);
    releaseSafeVerification();
    expect(await authorizedResolution).toMatchObject({
      ok: true,
      payload: { safety: { safetyLock: false }, verificationReadbacks: { "demo_gate.dac1": 0 } },
    });
    const recovered = driver.getDeviceWriteBrokerStatus();
    expect(recovered.writesRevoked).toBe(false);
    expect(recovered.normalWritesAuthorized).toBe(false);
    expect(recovered.epoch).toBeGreaterThan(revoked.epoch);
    await expect(oldLease.dispatch(async () => undefined)).rejects.toThrow(/epoch|stale|revok|fenc/i);
    const recoveredButUnauthorizedLease = broker.acquireNormalWriteLease("post-recovery-pre-attestation-writer");
    await expect(recoveredButUnauthorizedLease.dispatch(async () => { normalWriteValue = 0.75; }))
      .rejects.toThrow(/stale|fenc|authoriz/i);
    expect(normalWriteValue).toBe(0.5);

    const restartedControl = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const restartedSessionId = (restartedControl.payload as { session: { sessionId: string } }).session.sessionId;
    expect(restartedControl).toMatchObject({
      ok: true,
      payload: {
        runtime: {
          controlFrontend: {
            phase: "attested",
            experimentId: experiment.experimentId,
            sessionId: restartedSessionId,
            controlKernelId: "broker-recovery-kernel-2",
          },
        },
      },
    });
    expect(attestedFrontends).toEqual([
      { kernelId: "broker-recovery-kernel-1", stationSnapshotId: frozenStationSnapshotId },
      { kernelId: "broker-recovery-kernel-2", stationSnapshotId: frozenStationSnapshotId },
    ]);
    expect(driver.getDeviceWriteBrokerStatus()).toMatchObject({ writesRevoked: false, normalWritesAuthorized: true });
    await expect(oldLease.dispatch(async () => undefined)).rejects.toThrow(/epoch|stale|revok|fenc/i);
    const freshAttestedLease = broker.acquireNormalWriteLease("post-fresh-attestation-writer");
    await expect(freshAttestedLease.dispatch(async () => { normalWriteValue = 0.25; })).resolves.toBeUndefined();
    expect(normalWriteValue).toBe(0.25);
    const ledger = readFileSync(recovered.ledgerPath, "utf8").trim().split("\n")
      .filter(Boolean).map((line) => JSON.parse(line) as { kind: string; epoch: number; operationId?: string });
    expect(ledger).toContainEqual(expect.objectContaining({
      kind: "epoch-recovered",
      epoch: recovered.epoch,
      operationId: revoked.operationId,
    }));
  });

  it("disposes the Agent when Emergency Stop fails after fencing control", async () => {
    const { adapter, bridges, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    vi.mocked(runtimeDriver.requestEmergencyStop).mockRejectedValueOnce(new Error("provider failed"));

    const stopped = await adapter.handle(request("experiment.emergencyStop", {
      projectId,
      experimentId: experiment.experimentId,
      reason: "test failure path",
    }));

    expect(stopped).toMatchObject({ ok: false, error: { message: "provider failed" } });
    expect(bridges.at(-1)?.abort).toHaveBeenCalledOnce();
    expect(bridges.at(-1)?.dispose).toHaveBeenCalledOnce();
    expect(await adapter.handle(request("desktop.state.get", {}))).toMatchObject({
      payload: { runtime: { safetyLock: true, kernel: "stopped", instrMcp: "disconnected" } },
    });
  });

  it.each([
    {
      condition: "session abort fails",
      reconciliation: { sessionAbortError: "abort transport failed" },
    },
    {
      condition: "an Agent turn remains",
      reconciliation: { agentTurnRemaining: true },
    },
    {
      condition: "goal or loop mode remains",
      reconciliation: { modeRemaining: true },
    },
    {
      condition: "background work remains",
      reconciliation: { background: { requestedIds: ["bg-1"], remainingIds: ["bg-1"] } },
    },
    {
      condition: "a subagent remains",
      reconciliation: { subagents: { requestedIds: ["sub-1"], remainingIds: ["sub-1"] } },
    },
  ])("turns ordinary Stop reconciliation failure into a durable write-fenced safety failure when $condition", async ({ reconciliation }) => {
    const { adapter, bridges, experiment, projectPath, runtimeDriver } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;
    bridges.at(-1)!.reconcileForStop.mockResolvedValueOnce({
      sessionAbortRequested: true,
      sessionAbortError: null,
      agentTurnRemaining: false,
      modeAbortRequested: true,
      modeRemaining: false,
      background: { requestedIds: [], remainingIds: [] },
      subagents: { requestedIds: [], remainingIds: [] },
      ...reconciliation,
    });

    const stopped = await adapter.handle(request("experiment.stop", {
      projectId,
      experimentId: experiment.experimentId,
    }, sessionId));

    expect(bridges.at(-1)!.reconcileForStop).toHaveBeenCalledExactlyOnceWith(30_000);
    expect(stopped).toMatchObject({
      ok: false,
      sessionId,
      error: { message: expect.stringMatching(/(?:reconciliation|abort|turn|mode|background|subagent)/i) },
    });
    expect(runtimeDriver.runSafetyFinalization).toHaveBeenCalledWith(
      expect.any(String),
      { operationId: expect.any(String), preserveDeclaredState: false },
    );
    expect(runtimeDriver.stopKernel).toHaveBeenCalledOnce();
    const state = await adapter.handle(request("desktop.state.get", {}, sessionId));
    expect(state).toMatchObject({
      ok: true,
      payload: {
        runtime: { safetyLock: true },
        safety: {
          safetyLock: true,
          lastFailure: {
            operationId: expect.any(String),
            kind: "safety-finalization",
            summary: expect.stringMatching(/reconciliation/i),
          },
        },
      },
    });
    const promptCalls = bridges.at(-1)!.prompt.mock.calls.length;
    await expect(adapter.handle(request("prompt", { text: "continue hardware work" }, sessionId)))
      .resolves.toMatchObject({ ok: false });
    expect(bridges.at(-1)!.prompt).toHaveBeenCalledTimes(promptCalls);
  });

  it("completes Emergency Stop within a deterministic bound when Agent and kernel cleanup never settle", async () => {
    const { adapter, bridges, experiment, projectPath, runtimeDriver, stationRegistry } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-07-30T00:00:00.000Z"));
      const never = new Promise<never>(() => {});
      let markAgentCleanupStarted!: () => void;
      let markKernelCleanupStarted!: () => void;
      const agentCleanupStarted = new Promise<void>((resolve) => { markAgentCleanupStarted = resolve; });
      const kernelCleanupStarted = new Promise<void>((resolve) => { markKernelCleanupStarted = resolve; });
      bridges[1].abort.mockImplementationOnce(async () => {
        markAgentCleanupStarted();
        return never;
      });
      vi.mocked(runtimeDriver.stopKernel).mockImplementationOnce(async () => {
        markKernelCleanupStarted();
        return never;
      });
      let providerDispatchState: {
        safetyLock: boolean;
        pendingOperation?: { operationId: string; kind: string };
        operationId: string;
        beforeSendOperationId?: string;
        agentAbortRequested: boolean;
        kernelStopRequested: boolean;
      } | undefined;
      let markProviderStarted!: () => void;
      let releaseProvider!: () => void;
      const providerStarted = new Promise<void>((resolve) => { markProviderStarted = resolve; });
      const providerMayReturn = new Promise<void>((resolve) => { releaseProvider = resolve; });
      vi.mocked(runtimeDriver.requestEmergencyStop).mockImplementationOnce(async (_snapshotId, options) => {
        const persistedSafety = JSON.parse(readFileSync(
          join(projectPath, ".qdevbot", "safety-state.json"),
          "utf8",
        )) as { safetyLock: boolean; pendingOperation?: { operationId: string; kind: string } };
        const beforeSend = readFileSync(join(projectPath, ".qdevbot", "operations.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { operationId: string; phase: string })
          .find((entry) => entry.phase === "before-send");
        providerDispatchState = {
          safetyLock: persistedSafety.safetyLock,
          pendingOperation: persistedSafety.pendingOperation,
          operationId: options.operationId,
          beforeSendOperationId: beforeSend?.operationId,
          agentAbortRequested: bridges[1].abort.mock.calls.length > 0,
          kernelStopRequested: vi.mocked(runtimeDriver.stopKernel).mock.calls.length > 0,
        };
        markProviderStarted();
        expect(bridges[1].abort, "Agent cleanup must start only after provider dispatch returns").not.toHaveBeenCalled();
        expect(runtimeDriver.stopKernel, "kernel cleanup must start only after provider dispatch returns").not.toHaveBeenCalled();
        await providerMayReturn;
        return { finalReadbacks: { "demo_gate.dac1": 0 } };
      });

      const pending = adapter.handle(request("experiment.emergencyStop", {
        projectId,
        experimentId: experiment.experimentId,
        reason: "hung runtime proof",
      }));
      const providerDispatchDeadline = new Promise<"deadline">((resolve) => {
        setTimeout(() => resolve("deadline"), 1_000);
      });
      const providerDispatch = Promise.race([
        providerStarted.then(() => "started" as const),
        providerDispatchDeadline,
      ]);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(providerDispatch).resolves.toBe("started");
      expect(runtimeDriver.requestEmergencyStop).toHaveBeenCalledOnce();
      expect(providerDispatchState).toMatchObject({
        safetyLock: true,
        pendingOperation: { operationId: expect.any(String), kind: "emergency-stop" },
        beforeSendOperationId: expect.any(String),
        agentAbortRequested: false,
        kernelStopRequested: false,
      });
      expect(providerDispatchState?.pendingOperation?.operationId).toBe(providerDispatchState?.operationId);
      expect(providerDispatchState?.beforeSendOperationId).toBe(providerDispatchState?.operationId);

      releaseProvider();
      const cleanupStartDeadline = new Promise<"deadline">((resolve) => setTimeout(() => resolve("deadline"), 1_000));
      const cleanupStart = Promise.race([
        Promise.all([agentCleanupStarted, kernelCleanupStarted]).then(() => "started" as const),
        cleanupStartDeadline,
      ]);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(cleanupStart).resolves.toBe("started");
      const cleanupStartedAt = Date.now();

      await vi.advanceTimersByTimeAsync(30_000);
      await expect(pending).resolves.toMatchObject({
        ok: false,
        sessionId,
        error: {
          message: expect.stringMatching(/cleanup.*(?:timeout|timed out|termination.*not.*proven)/i),
        },
      });
      expect(Date.now() - cleanupStartedAt).toBeGreaterThan(0);
      expect(Date.now() - cleanupStartedAt).toBeLessThanOrEqual(30_000);
      const state = await adapter.handle(request("desktop.state.get", {}, sessionId));
      expect(state).toMatchObject({
        ok: true,
        payload: {
          runtime: {
            safetyLock: true,
            agent: "failed",
            kernel: "failed",
            instrMcp: "failed",
            controlExperimentId: experiment.experimentId,
            controlSessionId: sessionId,
          },
          safety: {
            safetyLock: true,
            lastFailure: {
              operationId: providerDispatchState!.operationId,
              kind: "emergency-stop",
              summary: expect.stringMatching(/cleanup.*(?:timeout|timed out|termination.*not.*proven)/i),
              stepResults: expect.arrayContaining([
                expect.objectContaining({
                  phase: "cleanup",
                  stepId: "control-agent-cleanup",
                  status: "timed-out",
                }),
                expect.objectContaining({
                  phase: "cleanup",
                  stepId: "control-kernel-stop",
                  status: "timed-out",
                }),
              ]),
            },
          },
        },
      });
      expect(bridges[1].abort).toHaveBeenCalledOnce();
      expect(runtimeDriver.stopKernel).toHaveBeenCalledOnce();
      const kernelStartsWhileLocked = vi.mocked(runtimeDriver.startKernel).mock.calls.length;
      const promptCallsWhileLocked = bridges[1].prompt.mock.calls.length;
      expect(await adapter.handle(request("prompt", { text: "new device write while cleanup is unproven" }, sessionId)))
        .toMatchObject({ ok: false, error: { message: expect.stringMatching(/safety.*lock|cleanup|termination.*not.*proven/i) } });
      expect(bridges[1].prompt).toHaveBeenCalledTimes(promptCallsWhileLocked);
      expect(await adapter.handle(request("experiment.start", {
        projectId,
        experimentId: experiment.experimentId,
        kernelMode: "control",
        model: "openai/gpt-5.6-terra",
        thinkingLevel: "xhigh",
      }))).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/safety.*lock|cleanup|termination.*not.*proven/i) },
      });
      expect(runtimeDriver.startKernel).toHaveBeenCalledTimes(kernelStartsWhileLocked);

      const operationId = providerDispatchState!.operationId;
      const auditPath = join(projectPath, ".qdevbot", "audit", `${experiment.experimentId}.jsonl`);
      const persistedAudit = readFileSync(auditPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as {
          category: string;
          summary: string;
          sessionId?: string;
          operationId?: string;
          details?: Record<string, unknown>;
        });
      const cleanupAudit = persistedAudit.filter((entry) => (
        entry.category === "recovery"
        && entry.summary === "Runtime component failed"
        && ["control-agent-cleanup", "control-kernel-stop"].includes(String(entry.details?.component))
      ));
      expect(cleanupAudit).toHaveLength(2);
      expect(cleanupAudit).toEqual(expect.arrayContaining([
        expect.objectContaining({
          sessionId,
          operationId,
          details: expect.objectContaining({
            component: "control-agent-cleanup",
            operationId,
            timeoutMs: expect.any(Number),
            detail: expect.stringMatching(/timeout|timed out|deadline/i),
            summary: expect.stringMatching(/timeout|timed out|deadline/i),
          }),
        }),
        expect.objectContaining({
          sessionId,
          operationId,
          details: expect.objectContaining({
            component: "control-kernel-stop",
            operationId,
            timeoutMs: expect.any(Number),
            detail: expect.stringMatching(/timeout|timed out|deadline/i),
            summary: expect.stringMatching(/timeout|timed out|deadline/i),
          }),
        }),
      ]));

      const reopenedStore = DesktopProjectStore.open(projectPath);
      const reopenedSession = reopenedStore.getProject().experiments
        .find((candidate) => candidate.experimentId === experiment.experimentId)
        ?.sessions.find((candidate) => candidate.sessionId === sessionId);
      expect(reopenedSession).toMatchObject({
          status: "failed",
        });
      expect(reopenedSession?.endedAt).toBeUndefined();
      const reopenedBridges: FakeBridge[] = [];
      const reopenedAdapter = new DesktopAdapter({
        createAgentBridge: async () => {
          const bridge = new FakeBridge(99 + reopenedBridges.length);
          reopenedBridges.push(bridge);
          return bridge;
        },
        configService: new DesktopConfigService(join(projectPath, "reopened-config")),
        stationRegistry,
        recentProjects: new DesktopRecentProjects(join(projectPath, "reopened-recent-projects.json")),
        createRuntimeDriver: () => runtimeDriver,
      });
      const reopened = await reopenedAdapter.handle(request("initialize", { projectPath }));
      expect(reopened).toMatchObject({
        ok: true,
        payload: {
          runtime: { safetyLock: true, kernel: "failed", instrMcp: "failed" },
          safety: { safetyLock: true, lastFailure: { operationId } },
        },
      });
      const reopenedProjectId = (reopened.payload as { project: { projectId: string } }).project.projectId;
      const reopenedAudit = await reopenedAdapter.handle(request("audit.list", {
        projectId: reopenedProjectId,
        experimentId: experiment.experimentId,
        limit: 1_000,
      }));
      expect(reopenedAudit).toMatchObject({
        ok: true,
        payload: { entries: expect.arrayContaining(cleanupAudit) },
      });
      expect(await reopenedAdapter.handle(request("experiment.start", {
        projectId: reopenedProjectId,
        experimentId: experiment.experimentId,
        kernelMode: "control",
        model: "openai/gpt-5.6-terra",
        thinkingLevel: "xhigh",
      }))).toMatchObject({
        ok: false,
        error: { message: expect.stringMatching(/safety.*lock|cleanup|termination.*not.*proven/i) },
      });
      expect(runtimeDriver.startKernel).toHaveBeenCalledTimes(kernelStartsWhileLocked);
      expect(await reopenedAdapter.handle(request("safety.resolve", {
        projectId: reopenedProjectId,
        experimentId: experiment.experimentId,
        confirmVerifiedRecovery: false,
      }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/explicit.*confirm/i) } });
      expect(runtimeDriver.verifySafetyState).not.toHaveBeenCalled();
      expect(await reopenedAdapter.handle(request("safety.resolve", {
        projectId: reopenedProjectId,
        experimentId: experiment.experimentId,
        confirmVerifiedRecovery: true,
      }))).toMatchObject({
        ok: true,
        payload: { safety: { safetyLock: false }, verificationReadbacks: { "demo_gate.dac1": 0 } },
      });
      expect(runtimeDriver.verifySafetyState).toHaveBeenCalledOnce();
      const recoveredStart = await reopenedAdapter.handle(request("experiment.start", {
        projectId: reopenedProjectId,
        experimentId: experiment.experimentId,
        kernelMode: "control",
        model: "openai/gpt-5.6-terra",
        thinkingLevel: "xhigh",
      }));
      expect(recoveredStart).toMatchObject({ ok: true, payload: { runtime: { safetyLock: false } } });
      expect(runtimeDriver.startKernel).toHaveBeenCalledTimes(kernelStartsWhileLocked + 1);
      const recoveredSessionId = (recoveredStart.payload as { session: { sessionId: string } }).session.sessionId;
      expect(await reopenedAdapter.handle(request("prompt", { text: "authorized recovery write" }, recoveredSessionId)))
        .toMatchObject({ ok: true, payload: { accepted: true } });
      expect(reopenedBridges.at(-1)?.prompt).toHaveBeenCalledWith("authorized recovery write");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { condition: "Agent cleanup rejects", agentError: "Agent disposal failed", kernelError: null },
    { condition: "kernel cleanup rejects", agentError: null, kernelError: "kernel shutdown failed" },
    { condition: "both cleanup actions reject", agentError: "Agent disposal failed", kernelError: "kernel shutdown failed" },
  ])("keeps provider-success E-stop locked and component/session truth intact when $condition", async ({ agentError, kernelError }) => {
    const {
      adapter,
      bridges,
      createAgentBridge,
      createRuntimeDriver,
      experiment,
      projectPath,
      runtimeDriver,
      stationRegistry,
      trustedConfigDirectory,
    } = setup();
    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const started = await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    const sessionId = (started.payload as { session: { sessionId: string } }).session.sessionId;
    if (agentError) bridges.at(-1)!.abort.mockRejectedValueOnce(new Error(agentError));
    if (kernelError) vi.mocked(runtimeDriver.stopKernel).mockRejectedValueOnce(new Error(kernelError));
    vi.mocked(runtimeDriver.requestEmergencyStop).mockImplementationOnce(async (_snapshotId, options) => ({
      operationId: options.operationId,
      safe: true,
      safetyRuleId: "simulated-safe-v1",
      finalReadbacks: { "demo_gate.dac1": 0 },
      finalReadbackEvidence: [{
        instrument: "demo_gate",
        parameter: "dac1",
        value: 0,
        observedAt: new Date().toISOString(),
      }],
      stepResults: [
        { phase: "abort", stepId: "abort-simulator", status: "completed", detail: "simulator aborted" },
        { phase: "finalize", stepId: "zero-simulator", status: "completed", detail: "simulator zeroed" },
        { phase: "read-final", stepId: "read-final", status: "completed", detail: "Captured 1 final readback." },
      ],
    }));

    const response = await adapter.handle(request("experiment.emergencyStop", {
      projectId,
      experimentId: experiment.experimentId,
      reason: `cleanup rejection proof: ${agentError ?? ""} ${kernelError ?? ""}`,
    }, sessionId));

    expect(response).toMatchObject({
      ok: false,
      sessionId,
      error: { message: expect.stringMatching(/cleanup|Agent disposal failed|kernel shutdown failed/i) },
    });
    const state = await adapter.handle(request("desktop.state.get", {}, sessionId));
    const expectedCleanup = [
      {
        phase: "cleanup",
        stepId: "control-agent-cleanup",
        status: agentError ? "failed" : "completed",
        detail: agentError ?? "Control Agent cleanup completed.",
      },
      {
        phase: "cleanup",
        stepId: "control-kernel-stop",
        status: kernelError ? "failed" : "completed",
        detail: kernelError ?? "Control kernel cleanup completed.",
      },
    ];
    expect(state).toMatchObject({
      ok: true,
      payload: {
        runtime: {
          safetyLock: true,
          agent: agentError ? "failed" : "stopped",
          kernel: kernelError ? "failed" : "stopped",
          instrMcp: kernelError ? "failed" : "disconnected",
        },
        safety: {
          safetyLock: true,
          lastFailure: {
            operationId: expect.any(String),
            kind: "emergency-stop",
            stepResults: [
              expect.objectContaining({ phase: "abort", status: "completed" }),
              expect.objectContaining({ phase: "finalize", status: "completed" }),
              expect.objectContaining({ phase: "read-final", status: "completed" }),
              ...expectedCleanup,
            ],
            finalReadbackEvidence: [expect.objectContaining({
              instrument: "demo_gate", parameter: "dac1", value: 0,
            })],
            safetyRuleId: "simulated-safe-v1",
          },
        },
      },
    });
    const operationId = (state.payload as { safety: { lastFailure: { operationId: string } } })
      .safety.lastFailure.operationId;
    const persistedSession = DesktopProjectStore.open(projectPath).getProject().experiments
      .find((candidate) => candidate.experimentId === experiment.experimentId)!.sessions
      .find((candidate) => candidate.sessionId === sessionId);
    expect(persistedSession).toMatchObject({ status: "failed" });
    expect(persistedSession?.endedAt).toBeUndefined();
    const ledger = readFileSync(join(projectPath, ".qdevbot", "operations.jsonl"), "utf8")
      .trim().split("\n").map((line) => JSON.parse(line) as {
        operationId: string; phase: string; details?: Record<string, unknown>;
      }).filter((entry) => entry.operationId === operationId);
    expect(ledger.at(-1)).toMatchObject({
      operationId,
      phase: "failed",
      details: {
        stepResults: [
          expect.objectContaining({ phase: "abort", status: "completed" }),
          expect.objectContaining({ phase: "finalize", status: "completed" }),
          expect.objectContaining({ phase: "read-final", status: "completed" }),
          ...expectedCleanup,
        ],
      },
    });
    const kernelStartsAtLock = vi.mocked(runtimeDriver.startKernel).mock.calls.length;
    const lockedPromptCalls = bridges.at(-1)!.prompt.mock.calls.length;
    expect(await adapter.handle(request("prompt", { text: "new write after rejected cleanup" }, sessionId)))
      .toMatchObject({ ok: false, error: { message: expect.stringMatching(/safety.*lock|cleanup|termination.*not.*proven/i) } });
    expect(bridges.at(-1)!.prompt).toHaveBeenCalledTimes(lockedPromptCalls);
    expect(await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/safety.*lock|cleanup|termination.*not.*proven/i) },
    });
    expect(runtimeDriver.startKernel).toHaveBeenCalledTimes(kernelStartsAtLock);

    const restartedAdapter = new DesktopAdapter({
      createAgentBridge,
      configService: new DesktopConfigService(trustedConfigDirectory),
      stationRegistry,
      recentProjects: new DesktopRecentProjects(join(
        projectPath,
        `restarted-rejection-${agentError ? "agent" : "no-agent"}-${kernelError ? "kernel" : "no-kernel"}.json`,
      )),
      createRuntimeDriver: createRuntimeDriver as unknown as NonNullable<DesktopAdapterOptions["createRuntimeDriver"]>,
    });
    const restartedInitialize = await restartedAdapter.handle(request("initialize", { projectPath }));
    expect(restartedInitialize).toMatchObject({
      ok: true,
      payload: { runtime: { safetyLock: true }, safety: { safetyLock: true, lastFailure: { operationId } } },
    });
    const restartedProjectId = (restartedInitialize.payload as { project: { projectId: string } }).project.projectId;
    expect(await restartedAdapter.handle(request("experiment.start", {
      projectId: restartedProjectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/safety.*lock|cleanup|termination.*not.*proven/i) },
    });
    expect(runtimeDriver.startKernel).toHaveBeenCalledTimes(kernelStartsAtLock);
    expect(await restartedAdapter.handle(request("safety.resolve", {
      projectId: restartedProjectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: false,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/explicit.*confirm/i) } });
    expect(await restartedAdapter.handle(request("safety.resolve", {
      projectId: restartedProjectId,
      experimentId: experiment.experimentId,
      confirmVerifiedRecovery: true,
    }))).toMatchObject({
      ok: true,
      payload: { safety: { safetyLock: false }, verificationReadbacks: { "demo_gate.dac1": 0 } },
    });
    const recoveredStart = await restartedAdapter.handle(request("experiment.start", {
      projectId: restartedProjectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    expect(recoveredStart).toMatchObject({ ok: true, payload: { runtime: { safetyLock: false } } });
    expect(runtimeDriver.startKernel).toHaveBeenCalledTimes(kernelStartsAtLock + 1);
    const recoveredSessionId = (recoveredStart.payload as { session: { sessionId: string } }).session.sessionId;
    expect(await restartedAdapter.handle(request("prompt", { text: "write after verified recovery" }, recoveredSessionId)))
      .toMatchObject({ ok: true, payload: { accepted: true } });
  });

  it("routes real runtime discovery and blocks environment changes while the Project runtime is active", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-adapter-runtime-"));
    roots.push(root);
    const conda = join(root, "conda-env");
    // A Conda environment keeps `python.exe` at its root on Windows, not under
    // `bin`, and the service resolves it the same way it does in production.
    const condaPython = pythonForEnvironment(conda, "conda");
    mkdirSync(dirname(condaPython), { recursive: true });
    mkdirSync(join(conda, "qcodes", "dist", "schemas"), { recursive: true });
    writeFileSync(condaPython, "#!/bin/sh\n", "utf8");
    writeFileSync(join(conda, "qcodes", "dist", "schemas", "station-template.schema.json"), "{}\n", "utf8");
    chmodSync(condaPython, 0o700);
    const environmentService = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: join(root, "managed"),
      processEnvironment: {},
      condaEnvironmentRunner: () => [conda],
      probeRunner: () => ({
        pythonVersion: "3.13.5",
        packages: testRuntimePackages(),
      }),
      fingerprintRunner: (_pythonPath, dependencies) => ({
        python: {
          executableRealPath: realpathSync(condaPython),
          executableSha256: createHash("sha256").update(readFileSync(condaPython)).digest("hex"),
          prefixRealPath: realpathSync(conda), basePrefixRealPath: realpathSync(conda), basePackagesIncluded: false,
          sitePackagesRealPaths: [],
          siteStartup: {
            policy: "hashed-not-executed-v1", targetsAttested: false,
            sha256: createHash("sha256").update("[]").digest("hex"),
            pthFileCount: 0, executablePthFileCount: 0,
          },
          version: "3.13.5",
          implementation: "CPython", platform: "Darwin", machine: "arm64",
        },
        packages: testRuntimePackages(),
        packageArtifacts: Object.fromEntries(Object.entries(testRuntimePackages()).map(([name, version]) => [name, {
          version,
          metadataSha256: "3".repeat(64),
          recordSha256: "4".repeat(64),
          installedFilesSha256: "5".repeat(64),
          recordVerified: true as const,
          editable: false,
        }])),
        qcodesSchema: {
          path: realpathSync(join(conda, "qcodes", "dist", "schemas", "station-template.schema.json")),
          sha256: createHash("sha256").update(readFileSync(join(conda, "qcodes", "dist", "schemas", "station-template.schema.json"))).digest("hex"),
        },
        dependencies: dependencies.map((requirement) => ({
          requirement, distribution: "qcodes", installedVersion: "0.56.0", distributionRecordSha256: "4".repeat(64), markerApplies: true, satisfied: true,
        })),
      }),
      dependencyNormalizer: (_pythonPath, dependencies) => dependencies.map((requirement, inputIndex) => ({
        inputIndex,
        requirement,
        distribution: "qcodes",
        installedVersion: "0.56.0",
        markerApplies: true,
        satisfied: true,
      })),
    });
    const { adapter, events, experiment, projectPath, stationRegistry } = setup({ runtimeEnvironmentService: environmentService });
    const revalidate = vi.spyOn(stationRegistry, "revalidateDriverProbeEvidence")
      .mockReturnValue([`qdst_${"9".repeat(64)}`]);

    const listed = await adapter.handle(request("runtime.environment.list", {}));
    expect(listed, JSON.stringify(listed, null, 2)).toMatchObject({
      ok: true,
      payload: { environments: expect.arrayContaining([expect.objectContaining({ path: conda, status: "ready" })]) },
    });
    expect(await adapter.handle(request("runtime.environment.select", { kind: "conda", path: conda })))
      .toMatchObject({ ok: true, payload: { environment: { selected: true, status: "ready" } } });
    expect(revalidate).toHaveBeenCalledOnce();
    expect(events).toContainEqual(expect.objectContaining({
      eventType: "notification",
      payload: expect.objectContaining({
        severity: "warning",
        title: "Some Station records need repair",
      }),
    }));
    expect(await adapter.handle(request("runtime.environment.fingerprint", { dependencies: ["qcodes==0.56.0"] })))
      .toMatchObject({
        ok: true,
        payload: {
          fingerprint: {
            fingerprintHash: expect.stringMatching(/^[a-f0-9]{64}$/),
            python: { executableSha256: createHash("sha256").update(readFileSync(condaPython)).digest("hex") },
            dependencies: [{ requirement: "qcodes==0.56.0", satisfied: true }],
          },
        },
      });

    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    expect(await adapter.handle(request("runtime.environment.select", { kind: "conda", path: conda })))
      .toMatchObject({ ok: false, error: { message: expect.stringMatching(/close the active Project runtime/i) } });
  });

  it("wires verified managed-runtime setup, progress, selection, and active-runtime blocking", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-adapter-managed-runtime-"));
    roots.push(root);
    const source = join(root, "source");
    const bundle = join(root, "bundle");
    const managedPath = join(root, "state", "managed");
    // The manifest describes where the interpreter sits inside the archive, so
    // the fixture has to lay it out the way the platform's managed runtime
    // does: `bin/python` on POSIX, `venv/Scripts/python.exe` on Windows.
    const pythonRelativePath = relative(source, pythonForEnvironment(source, "managed")).split(sep).join("/");
    const pythonPath = join(source, ...pythonRelativePath.split("/"));
    mkdirSync(dirname(pythonPath), { recursive: true });
    mkdirSync(bundle);
    writeFileSync(pythonPath, "#!/bin/sh\nexit 0\n", "utf8");
    chmodSync(pythonPath, 0o755);
    const archivePath = join(bundle, "runtime.tar.gz");
    execFileSync("tar", ["-czf", archivePath, "-C", source, "."]);
    const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    const versions = {
      python: "3.13.5",
      ...testRuntimePackages(),
    };
    const manifest: DesktopManagedRuntimeManifest = {
      schemaVersion: 1,
      runtimeId: "qdevbot-python-3.13.5",
      platform: platform(),
      arch: arch(),
      archive: "runtime.tar.gz",
      archiveSha256: digest(archivePath),
      pythonRelativePath,
      versions,
      files: { [pythonRelativePath]: { sha256: digest(pythonPath) } },
    };
    const manifestPath = join(bundle, "manifest.json");
    writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, "utf8");
    const probe = () => ({
      pythonVersion: versions.python,
      packages: testRuntimePackages(),
    });
    const environmentService = new DesktopRuntimeEnvironmentService({
      configDirectory: join(root, "config"),
      managedEnvironmentPath: managedPath,
      processEnvironment: {},
      condaEnvironmentRunner: () => [],
      probeRunner: probe,
    });
    const managedService = new DesktopManagedRuntimeService({ managedPath, manifestPath, probeRunner: probe });
    const { adapter, events, experiment, projectPath } = setup({
      runtimeEnvironmentService: environmentService,
      managedRuntimeService: managedService,
    });

    const initialStatus = await adapter.handle(request("runtime.managed.status", {}));
    expect(initialStatus, JSON.stringify(initialStatus, null, 2))
      .toMatchObject({ ok: true, payload: { runtime: { state: "not-installed" } } });
    expect((initialStatus as { payload?: { runtime?: unknown } }).payload?.runtime).not.toBeInstanceOf(Promise);
    const installed = await adapter.handle(request("runtime.managed.install", {}));
    expect(installed, JSON.stringify(installed, null, 2)).toMatchObject({
      ok: true,
      payload: {
        runtime: { state: "ready", versions },
        environment: { kind: "managed", selected: true, status: "ready" },
      },
    });
    expect(events.filter((event) => event.eventType === "runtime.setup.progress")).toEqual([
      expect.objectContaining({ requestId: "request-runtime.managed.install", payload: expect.objectContaining({ phase: "verify", completed: 1, total: 5 }) }),
      expect.objectContaining({ requestId: "request-runtime.managed.install", payload: expect.objectContaining({ phase: "extract", completed: 2, total: 5 }) }),
      expect.objectContaining({ requestId: "request-runtime.managed.install", payload: expect.objectContaining({ phase: "probe", completed: 3, total: 5 }) }),
      expect.objectContaining({ requestId: "request-runtime.managed.install", payload: expect.objectContaining({ phase: "activate", completed: 4, total: 5 }) }),
      expect.objectContaining({ requestId: "request-runtime.managed.install", payload: expect.objectContaining({ phase: "complete", completed: 5, total: 5 }) }),
    ]);

    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    expect(await adapter.handle(request("runtime.managed.install", { repair: true, confirmRepair: true })))
      .toMatchObject({ ok: false, error: { message: expect.stringMatching(/close the active Project runtime/i) } });
  });

  it("routes a durable Station driver draft through AST-only staging and explicit hash-bound review", async () => {
    const { adapter } = setup();
    const saved = await adapter.handle(request("station.assistant.draft.save", { name: "Driver review Station" }));
    const draft = (saved.payload as any).draft;
    const driverSource = [
      "from qcodes.instrument import Instrument",
      "class DeviceDriver(Instrument):",
      "    def __init__(self, name, address=None, **kwargs):",
      "        super().__init__(name, **kwargs)",
      "        self.add_parameter('signal')",
      "",
    ].join("\n");
    const stagedResponse = await adapter.handle(request("station.assistant.driver.stage", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      sourceOrigin: "imported",
      sourceFileName: "device_driver.py",
      source: driverSource,
      moduleName: "device_driver",
      className: "DeviceDriver",
      dependencies: ["qcodes==0.56.0"],
      evidence: {
        manufacturer: "Example Instruments",
        model: "D-1",
        transport: "visa",
        protocol: "SCPI",
        manualReference: "https://docs.example.invalid/d-1",
        resource: {
          kind: "visa",
          resourceId: "visa-example",
          address: "USB0::0x1234::0x5678::SERIAL::INSTR",
          discoveryId: "discovery-example",
          identityOperationId: "identity-example",
          sanitizedIdentity: "EXAMPLE,D-1,SERIAL,1.0",
        },
      },
    }));
    const staged = stagedResponse.payload as any;

    expect(staged).toMatchObject({
      draft: { revision: 2 },
      driver: {
        driverRevisionId: expect.stringMatching(/^[a-f0-9]{64}$/),
        sourceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        reviewedDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        reviewPolicyRevision: "qdevbot.driver-review/1",
        staticScan: { userDriverCodeExecuted: false, parameterHints: ["signal"] },
      },
    });
    expect(await adapter.handle(request("station.assistant.driver.get", { draftId: draft.draftId }))).toMatchObject({
      ok: true,
      payload: { driver: { source: driverSource } },
    });
    expect(await adapter.handle(request("station.assistant.driver.review.confirm", {
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: "yes",
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/confirmation/i) } });
    expect(await adapter.handle(request("station.assistant.driver.review.confirm", {
      draftId: draft.draftId,
      expectedRevision: staged.draft.revision,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: true,
    }))).toMatchObject({
      ok: true,
      payload: {
        draft: {
          revision: 3,
          driverReview: {
            confirmed: true,
            reviewer: "local-user",
            policyRevision: "qdevbot.driver-review/1",
          },
        },
      },
    });
    expect(await adapter.handle(request("station.assistant.driver.stage", {
      draftId: draft.draftId,
      expectedRevision: 3,
      sourceOrigin: "imported",
      sourceFileName: "device_driver.py",
      source: driverSource,
      moduleName: "device_driver",
      className: "DeviceDriver",
      dependencies: ["qcodes==0.56.0"],
      evidence: {
        manufacturer: "Example Instruments",
        model: "D-1",
        transport: "tcp",
        resource: {
          kind: "tcp",
          resourceId: "tcp-example",
          address: "tcp://user:secret@example.invalid:5025",
        },
      },
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/credentials/i) } });
    expect(await adapter.handle(request("station.assistant.audit.list", { draftId: draft.draftId }))).toMatchObject({
      ok: true,
      payload: {
        entries: [
          { action: "draft.created" },
          { action: "driver.staged" },
          { action: "driver.review.confirmed" },
        ],
      },
    });
  });

  it("routes exact multi-driver attachment add, list, and detach payloads", async () => {
    const { adapter } = setup();
    const saved = await adapter.handle(request("station.assistant.draft.save", { name: "Attachment RPC Station" }));
    const draft = (saved.payload as any).draft;
    const evidence = { manufacturer: "Example", model: "D-2", transport: "other" as const };
    const stage = async (expectedRevision: number, moduleName: string, className: string) => adapter.handle(request(
      "station.assistant.driver.attachment.stage",
      {
        draftId: draft.draftId,
        expectedRevision,
        target: { kind: "add" },
        sourceOrigin: "imported",
        sourceFileName: `${moduleName}.py`,
        source: `class ${className}:\n    def __init__(self, name):\n        pass\n`,
        moduleName,
        className,
        dependencies: [],
        evidence,
      },
    ));
    const first = (await stage(draft.revision, "first_driver", "FirstDriver")).payload as any;
    const second = (await stage(first.draft.revision, "second_driver", "SecondDriver")).payload as any;
    expect(second).toMatchObject({
      draft: { revision: 3, driverAttachments: [{}, {}] },
      attachment: { attachmentId: expect.any(String), reviewStatus: "missing" },
      driver: { moduleName: "second_driver" },
    });
    expect(await adapter.handle(request("station.assistant.driver.attachment.list", { draftId: draft.draftId }))).toMatchObject({
      ok: true,
      payload: { draft: { revision: 3 }, attachments: [{ driver: { moduleName: "first_driver" } }, { driver: { moduleName: "second_driver" } }] },
    });
    expect(await adapter.handle(request("station.assistant.driver.attachment.list", { draftId: draft.draftId, mutate: true } as never))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/unknown fields/i) },
    });
    expect(await adapter.handle(request("station.assistant.driver.attachment.stage", {
      draftId: draft.draftId,
      expectedRevision: second.draft.revision,
      target: { kind: "add", attachmentId: first.attachment.attachmentId },
      sourceOrigin: "imported",
      sourceFileName: "third_driver.py",
      source: "class ThirdDriver:\n    def __init__(self, name):\n        pass\n",
      moduleName: "third_driver",
      className: "ThirdDriver",
      dependencies: [],
      evidence,
    } as never))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown fields/i) } });
    expect(await adapter.handle(request("station.assistant.driver.attachment.detach", {
      draftId: draft.draftId,
      expectedRevision: second.draft.revision,
      attachmentId: second.attachment.attachmentId,
      expectedDriverRevisionId: second.driver.driverRevisionId,
    }))).toMatchObject({
      ok: true,
      payload: { draft: { revision: 4, driverAttachments: [{ attachmentId: first.attachment.attachmentId }] } },
    });
    expect(await adapter.handle(request("station.assistant.driver.get", { draftId: draft.draftId }))).toMatchObject({
      ok: true,
      payload: { driver: { driverRevisionId: first.driver.driverRevisionId } },
    });
  });

  it("routes installed-package review as a no-execution backend authority", async () => {
    const review = {
      schemaVersion: "qdevbot.installed-package-driver-review/1" as const,
      draftId: "11111111-1111-4111-8111-111111111111",
      draftRevision: 3,
      authority: {
        schemaVersion: "qdevbot.installed-package-driver/1" as const,
        importedDriverType: "qcodes.instrument_drivers.mock_instruments.MockDAC",
        distribution: "qcodes",
        version: "0.56.0",
        moduleName: "qcodes.instrument_drivers.mock_instruments",
        className: "MockDAC",
        moduleRelativePath: "qcodes/instrument_drivers/mock_instruments/__init__.py",
        moduleSourceSha256: "1".repeat(64),
        moduleSourceSize: 43_116,
        staticScanPolicyRevision: "qdevbot.driver-static-scan/2" as const,
        staticScanSha256: "8".repeat(64),
        staticScan: {
          userDriverCodeExecuted: false as const,
          entryPointFound: true,
          classNames: ["MockDAC"],
          imports: ["qcodes.instrument"],
          constructorState: "declared" as const,
          keywordConstructorArguments: ["name", "num_channels"],
          requiredKeywordConstructorArguments: [],
          positionalOnlyConstructorArguments: [],
          requiredPositionalOnlyArguments: [],
          variadicPositional: false,
          variadicKeyword: true,
          parameterHints: [],
          publicMethods: [],
          requiresRuntimeInstantiationForCapabilities: true as const,
        },
        runtimeFingerprintHash: "2".repeat(64),
        pythonExecutableRealPath: "/runtime/bin/python3.13",
        pythonExecutableSha256: "3".repeat(64),
        packageArtifact: {
          version: "0.56.0",
          metadataSha256: "4".repeat(64),
          recordSha256: "5".repeat(64),
          installedFilesSha256: "6".repeat(64),
          recordVerified: true as const,
          editable: false,
        },
      },
      sourcePreview: "class MockDAC: ...",
      sourcePreviewTruncated: true,
      userDriverCodeExecuted: false as const,
      reviewToken: "7".repeat(64),
      expiresAt: "2026-08-05T00:15:00.000Z",
    };
    const attachment = {
      artifactKind: "installed-package" as const,
      attachmentId: "22222222-2222-4222-8222-222222222222",
      driverRevisionId: "9".repeat(64),
      driver: {
        schemaVersion: "qdevbot.installed-package-driver-revision/1" as const,
        driverRevisionId: "9".repeat(64),
        authoritySha256: "a".repeat(64),
        authority: review.authority,
        reviewedDigest: "b".repeat(64),
        reviewPolicyRevision: "qdevbot.installed-package-driver-review/1" as const,
        createdAt: "2026-08-05T00:00:00.000Z",
      },
      driverReview: {
        schemaVersion: "qdevbot.installed-package-driver-confirmation/1" as const,
        reviewId: "33333333-3333-4333-8333-333333333333",
        draftId: review.draftId,
        attachmentId: "22222222-2222-4222-8222-222222222222",
        driverRevisionId: "9".repeat(64),
        authoritySha256: "a".repeat(64),
        reviewedDigest: "b".repeat(64),
        confirmed: true as const,
        reviewer: "local-user" as const,
        confirmedAt: "2026-08-05T00:00:00.000Z",
      },
      reviewStatus: "confirmed" as const,
    };
    const attachedDraft = {
      schemaVersion: "qdevbot.station-assistant-draft/2" as const,
      draftId: review.draftId,
      revision: review.draftRevision + 1,
      name: "Imported",
      driverAttachments: [],
      installedPackageDriverAttachments: [attachment],
      createdAt: "2026-08-05T00:00:00.000Z",
      updatedAt: "2026-08-05T00:00:01.000Z",
    };
    const packageService = {
      review: vi.fn(() => review),
      attach: vi.fn(() => ({ draft: attachedDraft, attachment })),
    } as unknown as DesktopInstalledPackageDriverService;
    const { adapter } = setup({ installedPackageDriverService: packageService });
    expect(await adapter.handle(request("station.assistant.driver.package.review", {
      draftId: review.draftId,
      importedDriverType: review.authority.importedDriverType,
    }))).toMatchObject({
      ok: true,
      payload: {
        review: {
          authority: {
            importedDriverType: review.authority.importedDriverType,
            distribution: "qcodes",
            moduleSourceSha256: "1".repeat(64),
          },
          userDriverCodeExecuted: false,
        },
      },
    });
    expect(packageService.review).toHaveBeenCalledWith({
      draftId: review.draftId,
      importedDriverType: review.authority.importedDriverType,
    });
    expect(await adapter.handle(request("station.assistant.driver.package.attach", {
      draftId: review.draftId,
      expectedRevision: review.draftRevision,
      reviewToken: review.reviewToken,
      confirmed: true,
    }))).toMatchObject({
      ok: true,
      payload: {
        draft: { revision: review.draftRevision + 1, installedPackageDriverAttachments: [{ artifactKind: "installed-package" }] },
        attachment: { driverRevisionId: attachment.driverRevisionId, reviewStatus: "confirmed" },
      },
    });
  });

  it("routes Station preview and token-only revision commit without exposing token material in the commit response", async () => {
    const validationToken = `qdstp1_${Buffer.alloc(32, 7).toString("base64url")}`;
    const draftId = "11111111-1111-4111-8111-111111111111";
    const stationRevisionId = "a".repeat(64);
    const model = { schemaVersion: "qdevbot.station-yaml-builder/1", instruments: [] } as never;
    const preview = vi.fn(async () => ({
      validationToken,
      tokenExpiresAt: "2026-07-29T12:15:00.000Z",
      proposedStationRevisionId: stationRevisionId,
      draft: { draftId, revision: 3, name: "Reviewed Station" },
      stationYaml: "instruments: {}\n",
      stationYamlSha256: "b".repeat(64),
      normalizedModel: model,
      normalizedModelSha256: "c".repeat(64),
      driverBindings: [],
      policies: {
        revisionPolicy: "qdevbot.station-revision/1",
        builderPolicy: "qdevbot.station-yaml-builder/1",
        yamlPolicy: "qdevbot.station-yaml/1+yaml@2.8.2",
        staticCapabilityPolicy: "qdevbot.driver-static-capability/1",
      },
      readiness: {
        importable: true,
        driverVerification: "reviewed-static-only",
        runtimeDriverVerified: false,
        controlReady: false,
        controlReadiness: "driver-unverified",
      },
      issues: [],
      executionEvidence: {
        userDriverCodeExecuted: false,
        candidateSourceExecuted: false,
        driverImported: false,
        instrumentInstantiated: false,
        deviceCommandSent: false,
        networkScanPerformed: false,
        connectivityChecked: false,
      },
    }));
    const revision = {
      schemaVersion: "qdevbot.station-revision/1" as const,
      stationRevisionId,
      draftId,
      draftRevision: 3,
      name: "Reviewed Station",
      stationYamlSha256: "b".repeat(64),
      normalizedModelSha256: "c".repeat(64),
      controlDescriptorSha256: null,
      builderPolicyRevision: "qdevbot.station-yaml-builder/1",
      yamlPolicyRevision: "qdevbot.station-yaml/1+yaml@2.8.2",
      runtimeFingerprintHash: "d".repeat(64),
      qcodesVersion: "0.56.0",
      qcodesSchemaSha256: "e".repeat(64),
      driverBindings: [],
      controlReadiness: "driver-unverified" as const,
      createdAt: "2026-07-29T12:01:00.000Z",
      executionEvidence: {
        userDriverCodeExecuted: false as const,
        candidateSourceExecuted: false as const,
        driverImported: false as const,
        instrumentInstantiated: false as const,
        deviceCommandSent: false as const,
        networkScanPerformed: false as const,
        connectivityChecked: false as const,
      },
    };
    const commit = vi.fn(async () => revision);
    const stationProfileRevisionService = { preview, commit } as unknown as DesktopStationProfileRevisionService;
    const stationDriverAssistantService = {
      getProfileCandidate: () => ({
        draft: { draftId, revision: 3, name: "Reviewed Station" },
        candidate: null,
        stale: false,
      }),
    } as unknown as DesktopStationDriverAssistantService;
    const { adapter, events, stationRegistry } = setup({ stationProfileRevisionService, stationDriverAssistantService });
    const stationCount = stationRegistry.list().length;

    expect(await adapter.handle({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "request-station.assistant.profile.preview",
      sessionId: null,
      method: "station.assistant.profile.preview",
      payload: { draftId, expectedRevision: 3, expectedRuntimeFingerprintHash: "d".repeat(64) },
    } as DesktopRequest)).toMatchObject({ ok: true, payload: { preview: { validationToken, proposedStationRevisionId: stationRevisionId } } });
    const committed = await adapter.handle(request("station.assistant.revision.commit", {
      draftId,
      expectedRevision: 3,
      validationToken,
    }));
    expect(committed).toMatchObject({ ok: true, payload: { revision: { stationRevisionId } } });
    expect(JSON.stringify(committed)).not.toContain(validationToken);
    expect(preview).toHaveBeenCalledWith({ draftId, expectedRevision: 3, expectedRuntimeFingerprintHash: "d".repeat(64) });
    expect(commit).toHaveBeenCalledWith({ draftId, expectedRevision: 3, validationToken });
    expect(stationRegistry.list()).toHaveLength(stationCount);
    expect(JSON.stringify(events.filter((event) => event.eventType === "audit.appended"))).not.toContain(validationToken);
  });

  it("routes exact profile-candidate CAS requests and rejects caller-forged public fields before service mutation", async () => {
    const draftId = "11111111-1111-4111-8111-111111111111";
    const model = {
      schemaVersion: "qdevbot.station-yaml-builder/1" as const,
      instruments: [{
        name: "meter",
        driverRevisionId: "a".repeat(64),
        init: [],
        parameters: [{ path: "voltage" }],
      }],
    };
    const candidate = {
      schemaVersion: "qdevbot.station-assistant-candidate/1" as const,
      draftId,
      draftRevision: 3,
      candidateRevision: 2,
      model,
      controlDescriptor: null,
      candidateSha256: "b".repeat(64),
      updatedAt: "2026-08-05T00:01:00.000Z",
    };
    const draft = {
      schemaVersion: "qdevbot.station-assistant-draft/2" as const,
      draftId,
      revision: 3,
      name: "Candidate Station",
      driverAttachments: [],
      createdAt: "2026-08-05T00:00:00.000Z",
      updatedAt: "2026-08-05T00:00:00.000Z",
    };
    const getProfileCandidate = vi.fn(() => ({ draft, candidate, stale: false }));
    const saveProfileCandidate = vi.fn(() => ({ draft, candidate }));
    const stationDriverAssistantService = {
      getProfileCandidate,
      saveProfileCandidate,
    } as unknown as DesktopStationDriverAssistantService;
    const { adapter } = setup({ stationDriverAssistantService });
    const rawRequest = (method: string, payload: unknown): DesktopRequest => ({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: `request-${method}`,
      sessionId: null,
      method,
      payload,
    } as DesktopRequest);

    expect(await adapter.handle(rawRequest("station.assistant.candidate.get", { draftId }))).toMatchObject({
      ok: true,
      payload: { draft, candidate, stale: false },
    });
    expect(getProfileCandidate).toHaveBeenCalledWith(draftId);

    const savePayload = {
      draftId,
      expectedDraftRevision: 3,
      expectedCandidateRevision: 1,
      model,
      controlDescriptor: null,
    };
    expect(await adapter.handle(rawRequest("station.assistant.candidate.save", savePayload))).toMatchObject({
      ok: true,
      payload: { draft, candidate },
    });
    expect(saveProfileCandidate).toHaveBeenCalledWith(savePayload);

    saveProfileCandidate.mockClear();
    expect(await adapter.handle(rawRequest("station.assistant.candidate.save", {
      ...savePayload,
      forged: true,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown|invalid/i) } });
    expect(saveProfileCandidate).not.toHaveBeenCalled();
    getProfileCandidate.mockClear();
    expect(await adapter.handle(rawRequest("station.assistant.candidate.get", { draftId, mutate: true }))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/unknown|invalid/i) },
    });
    expect(getProfileCandidate).not.toHaveBeenCalled();
  });

  it("rejects caller-supplied profile bytes at preview instead of permitting them to bypass the durable candidate", async () => {
    const preview = vi.fn(async () => {
      throw new Error("must not reach preview");
    });
    const { adapter } = setup({
      stationProfileRevisionService: { preview, commit: vi.fn() } as unknown as DesktopStationProfileRevisionService,
    });
    const response = await adapter.handle({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: "request-forged-preview",
      sessionId: null,
      method: "station.assistant.profile.preview",
      payload: {
        draftId: "11111111-1111-4111-8111-111111111111",
        expectedRevision: 3,
        model: { schemaVersion: "qdevbot.station-yaml-builder/1", instruments: [] },
      },
    } as DesktopRequest);
    expect(response).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown|invalid|caller/i) } });
    expect(preview).not.toHaveBeenCalled();
  });

  it("migrates an imported source-backed Station only through explicit hash-bound public authority", async () => {
    const { adapter, projectPath, stationRegistry, trustedConfigDirectory } = setup();
    const rawRequest = (method: string, payload: unknown): DesktopRequest => ({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: `request-${method}-${Math.random()}`,
      sessionId: null,
      method,
      payload,
    } as DesktopRequest);
    const stationYaml = [
      "instruments:",
      "  source:",
      "    type: simple_driver.ImportedDriver",
      "    address: \"TCPIP::192.0.2.30::INSTR\"",
      "    port: 5025",
      "    init:",
      "      gain: 2",
      "    parameters:",
      "      voltage:",
      "        label: \"Gate voltage\"",
      "        unit: \"V\"",
      "        limits: [-1, 1]",
      "        step: 0.001",
      "",
    ].join("\n");
    const descriptor = {
      schemaVersion: "qdevbot.station-control/1" as const,
      health: { readbacks: [{ instrument: "source", parameter: "voltage" }], identityQueries: [] },
      safetyProvider: {
        providerId: "reviewed-provider",
        providerRevision: "1".repeat(64),
        abortSummary: "Abort pending operations.",
        finalizationSummary: "Verify final voltage.",
        finalReadbacks: [{ instrument: "source", parameter: "voltage" }],
        preserveStateSupported: false,
      },
    };
    const sourcePath = join(projectPath, "migration-source.yaml");
    writeFileSync(sourcePath, stationYaml, "utf8");
    writeFileSync(join(projectPath, "migration-source.control.json"), `${JSON.stringify(descriptor)}\n`, "utf8");
    const importedResponse = await adapter.handle(request("station.import", { sourcePath, name: "Migration source" }));
    expect(importedResponse, JSON.stringify(importedResponse)).toMatchObject({ ok: true, payload: { station: { origin: "import" } } });
    const importedStation = (importedResponse.payload as any).station;
    const openedResponse = await adapter.handle(request("station.assistant.import.open", { stationId: importedStation.stationId }));
    const opened = (openedResponse.payload as any).draft;
    const libraryRecord = stationRegistry.get(importedStation.stationId);
    const persistedStationYaml = readFileSync(libraryRecord.profilePath, "utf8");

    const afterStageMigration = await adapter.handle(rawRequest("station.assistant.import.migration.get", { draftId: opened.draftId }));
    expect(afterStageMigration, JSON.stringify(afterStageMigration)).toMatchObject({
      ok: true,
      payload: {
        migration: {
          draftId: opened.draftId,
          draftRevision: opened.revision,
          status: "waiting-for-drivers",
          stationProfileSha256: importedStation.profileHash,
          instruments: [{ name: "source", driverType: "simple_driver.ImportedDriver", bindingStatus: "missing" }],
        },
      },
    });

    const stationRoot = dirname(libraryRecord.profilePath);
    const stationRootBackup = `${stationRoot}.swap-backup`;
    const escapedStationRoot = join(projectPath, "escaped-station-root");
    mkdirSync(escapedStationRoot);
    writeFileSync(join(escapedStationRoot, "station.yaml"), stationYaml, "utf8");
    writeFileSync(join(escapedStationRoot, "station.control.json"), `${JSON.stringify(descriptor)}\n`, "utf8");
    if (!symlinksAllowed(dirname(stationRoot), "dir")) {
      expectSymlinkPlantingRefused(escapedStationRoot, `${stationRoot}.symlink-refusal`, "dir");
    } else {
      const originalRegistryGet = stationRegistry.get.bind(stationRegistry);
      let stationDirectoryMoved = false;
      let stationDirectorySwapped = false;
      const registryGetSpy = vi.spyOn(stationRegistry, "get").mockImplementation((stationId) => {
        const record = originalRegistryGet(stationId);
        if (stationId === importedStation.stationId && !stationDirectorySwapped) {
          renameSync(stationRoot, stationRootBackup);
          stationDirectoryMoved = true;
          try {
            symlinkSync(escapedStationRoot, stationRoot, "dir");
            stationDirectorySwapped = true;
          } catch (error) {
            renameSync(stationRootBackup, stationRoot);
            stationDirectoryMoved = false;
            throw error;
          }
        }
        return record;
      });
      try {
        expect(await adapter.handle(rawRequest("station.assistant.import.migration.get", { draftId: opened.draftId }))).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/escape|canonical|unsafe|parent/i) },
        });
      } finally {
        registryGetSpy.mockRestore();
        if (stationDirectorySwapped) rmSync(stationRoot, { recursive: true, force: true });
        if (stationDirectoryMoved) renameSync(stationRootBackup, stationRoot);
      }
    }

    const driverSource = [
      "from qcodes.instrument import Instrument",
      "from qcodes.parameters import ManualParameter",
      "",
      "class ImportedDriver(Instrument):",
      "    def __init__(self, name, address=None, port=None, gain=1, **kwargs):",
      "        super().__init__(name)",
      "        self.add_parameter('voltage', parameter_class=ManualParameter, initial_value=0.0)",
      "",
    ].join("\n");
    const stagedResponse = await adapter.handle(request("station.assistant.driver.attachment.stage", {
      draftId: opened.draftId,
      expectedRevision: opened.revision,
      target: { kind: "add" },
      sourceOrigin: "imported",
      sourceFileName: "simple_driver.py",
      source: driverSource,
      moduleName: "simple_driver",
      className: "ImportedDriver",
      dependencies: [],
      evidence: { manufacturer: "Example", model: "Migrated", transport: "other" },
    }));
    expect(stagedResponse).toMatchObject({ ok: true, payload: { draft: { revision: opened.revision + 1 } } });
    const staged = stagedResponse.payload as any;
    const afterDriverStageMigration = await adapter.handle(rawRequest("station.assistant.import.migration.get", { draftId: opened.draftId }));
    expect(afterDriverStageMigration, JSON.stringify(afterDriverStageMigration)).toMatchObject({
      ok: true,
      payload: { migration: { status: "waiting-for-drivers", instruments: [{ name: "source", bindingStatus: "review-required" }] } },
    });
    const reviewedResponse = await adapter.handle(request("station.assistant.driver.review.confirm", {
      draftId: opened.draftId,
      expectedRevision: staged.draft.revision,
      attachmentId: staged.attachment.attachmentId,
      driverRevisionId: staged.driver.driverRevisionId,
      sourceSha256: staged.driver.sourceSha256,
      reviewedDigest: staged.driver.reviewedDigest,
      policyRevision: staged.driver.reviewPolicyRevision,
      confirmed: true,
    }));
    const reviewed = (reviewedResponse.payload as any).draft;
    const readyResponse = await adapter.handle(rawRequest("station.assistant.import.migration.get", { draftId: opened.draftId }));
    expect(readyResponse).toMatchObject({
      ok: true,
      payload: {
        draft: { revision: reviewed.revision },
        migration: {
          status: "ready",
          migrationSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
          model: {
            schemaVersion: "qdevbot.station-yaml-builder/1",
            instruments: [{
              name: "source",
              driverRevisionId: staged.driver.driverRevisionId,
              address: "TCPIP::192.0.2.30::INSTR",
              port: 5025,
              init: [{ name: "gain", value: { kind: "number", value: 2 } }],
              parameters: [{ path: "voltage", label: "Gate voltage", unit: "V", limits: [-1, 1], step: 0.001 }],
            }],
          },
          bindings: [{
            instrumentName: "source",
            importedDriverType: "simple_driver.ImportedDriver",
            attachmentId: staged.attachment.attachmentId,
            driverRevisionId: staged.driver.driverRevisionId,
            sourceSha256: staged.driver.sourceSha256,
            reviewId: expect.any(String),
          }],
        },
      },
    });
    const migration = (readyResponse.payload as any).migration;
    const applyPayload = {
      draftId: opened.draftId,
      expectedDraftRevision: reviewed.revision,
      expectedCandidateRevision: null,
      expectedMigrationSha256: migration.migrationSha256,
      controlDescriptor: null,
      bindings: migration.bindings.map(({ instrumentName, importedDriverType, attachmentId, driverRevisionId, reviewId }: any) => ({
        instrumentName, importedDriverType, attachmentId, driverRevisionId, reviewId,
      })),
    };

    expect(await adapter.handle(rawRequest("station.assistant.import.migration.apply", {
      ...applyPayload,
      model: migration.model,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown|invalid|model/i) } });
    expect(await adapter.handle(request("station.assistant.candidate.get", { draftId: opened.draftId }))).toMatchObject({
      ok: true,
      payload: { candidate: null },
    });

    writeFileSync(libraryRecord.profilePath, `${persistedStationYaml}# drift\n`, "utf8");
    expect(await adapter.handle(rawRequest("station.assistant.import.migration.apply", applyPayload))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/profile|source|hash|changed/i) },
    });
    expect(await adapter.handle(request("station.assistant.candidate.get", { draftId: opened.draftId }))).toMatchObject({
      ok: true,
      payload: { candidate: null },
    });
    writeFileSync(libraryRecord.profilePath, persistedStationYaml, "utf8");

    const renamedResponse = await adapter.handle(request("station.assistant.draft.save", {
      draftId: opened.draftId,
      expectedRevision: reviewed.revision,
      name: "Migration source renamed",
    }));
    const renamed = (renamedResponse.payload as any).draft;
    expect(await adapter.handle(rawRequest("station.assistant.import.migration.apply", applyPayload))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/draft changed|reload|Profile changed/i) },
    });
    const refreshed = await adapter.handle(rawRequest("station.assistant.import.migration.get", { draftId: opened.draftId }));
    const refreshedMigration = (refreshed.payload as any).migration;
    const refreshedApplyPayload = {
      draftId: opened.draftId,
      expectedDraftRevision: renamed.revision,
      expectedCandidateRevision: null,
      expectedMigrationSha256: refreshedMigration.migrationSha256,
      controlDescriptor: null,
      bindings: refreshedMigration.bindings.map(({ instrumentName, importedDriverType, attachmentId, driverRevisionId, reviewId }: any) => ({
        instrumentName, importedDriverType, attachmentId, driverRevisionId, reviewId,
      })),
    };

    const originalValidate = DesktopStationDraftService.prototype.validate;
    let releaseApplyValidation!: () => void;
    let markApplyValidationEntered!: () => void;
    const applyValidationRelease = new Promise<void>((resolve) => { releaseApplyValidation = resolve; });
    const applyValidationEntered = new Promise<void>((resolve) => { markApplyValidationEntered = resolve; });
    const validateSpy = vi.spyOn(DesktopStationDraftService.prototype, "validate").mockImplementation(async function(input, runtimeOverride) {
      const result = await originalValidate.call(this, input, runtimeOverride);
      markApplyValidationEntered();
      await applyValidationRelease;
      return result;
    });
    const racedApplyPromise = adapter.handle(rawRequest("station.assistant.import.migration.apply", refreshedApplyPayload));
    await applyValidationEntered;
    writeFileSync(libraryRecord.profilePath, `${persistedStationYaml}# drift-during-apply\n`, "utf8");
    releaseApplyValidation();
    expect(await racedApplyPromise).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/profile|source|changed|pinned/i) },
    });
    validateSpy.mockRestore();
    expect(await adapter.handle(request("station.assistant.candidate.get", { draftId: opened.draftId }))).toMatchObject({
      ok: true,
      payload: { candidate: null },
    });
    writeFileSync(libraryRecord.profilePath, persistedStationYaml, "utf8");

    expect(await adapter.handle(rawRequest("station.assistant.import.migration.apply", {
      ...refreshedApplyPayload,
      controlDescriptor: {
        ...descriptor,
        safetyProvider: { ...descriptor.safetyProvider, providerId: "substituted.provider" },
      },
    }))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/cannot be replaced/i) },
    });

    const appliedResponse = await adapter.handle(rawRequest("station.assistant.import.migration.apply", refreshedApplyPayload));
    expect(appliedResponse).toMatchObject({
      ok: true,
      payload: {
        candidate: {
          schemaVersion: "qdevbot.station-assistant-candidate/2",
          model: refreshedMigration.model,
          controlDescriptor: descriptor,
          importAuthority: {
            stationId: importedStation.stationId,
            stationProfileSha256: importedStation.profileHash,
            controlDescriptorSha256: importedStation.controlDescriptorHash,
            migrationPolicyRevision: expect.any(String),
            migrationSha256: refreshedMigration.migrationSha256,
            bindings: refreshedMigration.bindings.map((binding: any) => expect.objectContaining(binding)),
          },
        },
      },
    });

    const appliedCandidate = (appliedResponse.payload as any).candidate;
    const renamedModel = structuredClone(appliedCandidate.model);
    renamedModel.instruments[0].name = "substitute";
    expect(await adapter.handle(request("station.assistant.candidate.save", {
      draftId: opened.draftId,
      expectedDraftRevision: renamed.revision,
      expectedCandidateRevision: appliedCandidate.candidateRevision,
      model: renamedModel,
      controlDescriptor: descriptor,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/import|inventory|source|name/i) } });
    const omittedModel = structuredClone(appliedCandidate.model);
    omittedModel.instruments = [];
    expect(await adapter.handle(request("station.assistant.candidate.save", {
      draftId: opened.draftId,
      expectedDraftRevision: renamed.revision,
      expectedCandidateRevision: appliedCandidate.candidateRevision,
      model: omittedModel,
      controlDescriptor: descriptor,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/import|inventory|instrument/i) } });
    const substituteModel = structuredClone(appliedCandidate.model);
    substituteModel.instruments[0].driverRevisionId = "e".repeat(64);
    expect(await adapter.handle(request("station.assistant.candidate.save", {
      draftId: opened.draftId,
      expectedDraftRevision: renamed.revision,
      expectedCandidateRevision: appliedCandidate.candidateRevision,
      model: substituteModel,
      controlDescriptor: descriptor,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/import|inventory|source|driver/i) } });
    expect(await adapter.handle(request("station.assistant.candidate.get", { draftId: opened.draftId }))).toMatchObject({
      ok: true,
      payload: { candidate: { candidateSha256: appliedCandidate.candidateSha256, importAuthority: appliedCandidate.importAuthority } },
    });

    const capabilityResponse = await adapter.handle(request("station.assistant.driver.capability.inspect", {
      draftId: opened.draftId,
      expectedRevision: renamed.revision,
      model: appliedCandidate.model,
      instrumentName: "source",
    }));
    expect(capabilityResponse).toMatchObject({
      ok: true,
      payload: { inventory: { observationStatus: "observed", suggestedParameterPaths: ["IDN", "voltage"] } },
    });
    const capabilityInventory = (capabilityResponse.payload as any).inventory;
    expect(await adapter.handle(request("station.assistant.driver.capability.review.confirm", {
      expectedInventoryId: capabilityInventory.inventoryId,
      expectedSuggestedParameterPathsSha256: createHash("sha256")
        .update(JSON.stringify(capabilityInventory.suggestedParameterPaths))
        .digest("hex"),
      confirmed: true,
    }))).toMatchObject({ ok: true, payload: { review: { allowedParameterPaths: ["IDN", "voltage"] } } });

    const tokenDirectory = join(trustedConfigDirectory, "stations", ".preview-tokens");
    const originalPreview = DesktopStationProfileRevisionService.prototype.preview;
    let releasePreview!: () => void;
    let markPreviewEntered!: () => void;
    const previewRelease = new Promise<void>((resolve) => { releasePreview = resolve; });
    const previewEntered = new Promise<void>((resolve) => { markPreviewEntered = resolve; });
    const previewSpy = vi.spyOn(DesktopStationProfileRevisionService.prototype, "preview").mockImplementation(async function(input, internalGuard) {
      markPreviewEntered();
      await previewRelease;
      return originalPreview.call(this, input, internalGuard);
    });
    const racedPreviewPromise = adapter.handle(request("station.assistant.profile.preview", {
      draftId: opened.draftId,
      expectedRevision: renamed.revision,
    }));
    await previewEntered;
    writeFileSync(libraryRecord.profilePath, `${persistedStationYaml}# drift-during-preview\n`, "utf8");
    releasePreview();
    expect(await racedPreviewPromise).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/profile|source|changed|pinned/i) },
    });
    previewSpy.mockRestore();
    expect(readdirSync(tokenDirectory)).toHaveLength(0);
    writeFileSync(libraryRecord.profilePath, persistedStationYaml, "utf8");

    const authoritativePreview = await adapter.handle(request("station.assistant.profile.preview", {
      draftId: opened.draftId,
      expectedRevision: renamed.revision,
    }));
    expect(authoritativePreview).toMatchObject({
      ok: true,
      payload: { preview: { validationToken: expect.stringMatching(/^qdstp1_/), proposedStationRevisionId: expect.stringMatching(/^[a-f0-9]{64}$/) } },
    });
    const validationToken = (authoritativePreview.payload as any).preview.validationToken as string;

    const tokenFilesBeforeCommitRace = readdirSync(tokenDirectory);
    const tokenBytesBeforeCommitRace = tokenFilesBeforeCommitRace.map((name) => readFileSync(join(tokenDirectory, name), "utf8"));
    const revisionRefsPath = join(trustedConfigDirectory, "stations", ".station-revision-refs");
    const revisionRefsBeforeCommitRace = readdirSync(revisionRefsPath);
    const originalCommit = DesktopStationProfileRevisionService.prototype.commit;
    let releaseCommit!: () => void;
    let markCommitEntered!: () => void;
    const commitRelease = new Promise<void>((resolve) => { releaseCommit = resolve; });
    const commitEntered = new Promise<void>((resolve) => { markCommitEntered = resolve; });
    const commitSpy = vi.spyOn(DesktopStationProfileRevisionService.prototype, "commit").mockImplementation(async function(input, internalGuard) {
      markCommitEntered();
      await commitRelease;
      return originalCommit.call(this, input, internalGuard);
    });
    const racedCommitPromise = adapter.handle(request("station.assistant.revision.commit", {
      draftId: opened.draftId,
      expectedRevision: renamed.revision,
      validationToken,
    }));
    await commitEntered;
    writeFileSync(libraryRecord.profilePath, `${persistedStationYaml}# drift-during-commit\n`, "utf8");
    releaseCommit();
    expect(await racedCommitPromise).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/profile|source|changed|pinned/i) },
    });
    commitSpy.mockRestore();
    expect(readdirSync(tokenDirectory)).toEqual(tokenFilesBeforeCommitRace);
    expect(tokenFilesBeforeCommitRace.map((name) => readFileSync(join(tokenDirectory, name), "utf8"))).toEqual(tokenBytesBeforeCommitRace);
    expect(readdirSync(revisionRefsPath)).toEqual(revisionRefsBeforeCommitRace);
    writeFileSync(libraryRecord.profilePath, persistedStationYaml, "utf8");

    expect(await adapter.handle(request("station.assistant.revision.commit", {
      draftId: opened.draftId,
      expectedRevision: renamed.revision,
      validationToken,
    }))).toMatchObject({
      ok: true,
      payload: { revision: { stationRevisionId: (authoritativePreview.payload as any).preview.proposedStationRevisionId } },
    });

    writeFileSync(libraryRecord.profilePath, `${persistedStationYaml}# post-apply drift\n`, "utf8");
    expect(await adapter.handle(request("station.assistant.profile.preview", {
      draftId: opened.draftId,
      expectedRevision: renamed.revision,
    }))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/import|profile|source|hash|changed/i) },
    });
    expect(await adapter.handle(request("station.assistant.revision.commit", {
      draftId: opened.draftId,
      expectedRevision: renamed.revision,
      validationToken,
    }))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/import|profile|source|hash|changed/i) },
    });
    expect(await adapter.handle(request("station.assistant.candidate.get", { draftId: opened.draftId }))).toMatchObject({
      ok: true,
      payload: { candidate: { candidateSha256: appliedCandidate.candidateSha256 } },
    });
  }, 300_000);

  it("keeps package imports reviewable while removing automatic monitor actions", async () => {
    const { adapter, projectPath } = setup();
    const rawRequest = (method: string, payload: unknown): DesktopRequest => ({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: `request-${method}`,
      sessionId: null,
      method,
      payload,
    } as DesktopRequest);
    for (const [name, type, parameterLines, bindingStatus, expectedStatus, expectedCode] of [
      ["package", "qcodes.instrument_drivers.mock_instruments.MockDAC", [], "missing", "waiting-for-drivers", null],
      ["monitor", "simple_driver.ImportedDriver", ["    parameters:", "      voltage:", "        monitor: false"], "missing", "waiting-for-drivers", null],
    ] as const) {
      const sourcePath = join(projectPath, `${name}-unsupported.yaml`);
      writeFileSync(sourcePath, [
        "instruments:",
        "  device:",
        `    type: ${type}`,
        ...parameterLines,
        "",
      ].join("\n"), "utf8");
      const imported = await adapter.handle(request("station.import", { sourcePath, name: `Unsupported ${name}` }));
      const station = (imported.payload as any).station;
      if (name === "monitor") expect(readFileSync(station.profilePath, "utf8")).not.toContain("monitor:");
      const opened = await adapter.handle(request("station.assistant.import.open", { stationId: station.stationId }));
      const draft = (opened.payload as any).draft;
      const migration = await adapter.handle(rawRequest("station.assistant.import.migration.get", { draftId: draft.draftId }));
      expect(migration).toMatchObject({
        ok: true,
        payload: { migration: {
          status: expectedStatus,
          instruments: [{ name: "device", bindingStatus }],
          ...(expectedCode ? { issues: [expect.objectContaining({ code: expectedCode })] } : { issues: [] }),
        } },
      });
      expect(await adapter.handle(rawRequest("station.assistant.import.migration.apply", {
        draftId: draft.draftId,
        expectedDraftRevision: draft.revision,
        expectedCandidateRevision: null,
        expectedMigrationSha256: (migration.payload as any).migration.migrationSha256,
        controlDescriptor: null,
        bindings: [],
      }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unsupported|migration/i) } });
      expect(await adapter.handle(request("station.assistant.candidate.get", { draftId: draft.draftId }))).toMatchObject({
        ok: true,
        payload: { candidate: null },
      });
    }
  });

  it("binds an exact installed-package attachment into migration v2 without pretending it is source-backed", async () => {
    const assistantRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-package-migration-")));
    roots.push(assistantRoot);
    const assistant = new DesktopStationDriverAssistantService(join(assistantRoot, "stations"), () => "/usr/bin/python3");
    const { adapter, projectPath } = setup({ stationDriverAssistantService: assistant });
    const sourcePath = join(projectPath, "package-migration.yaml");
    const importedDriverType = "qcodes.instrument_drivers.mock_instruments.MockDAC";
    writeFileSync(sourcePath, [
      "instruments:",
      "  dac:",
      `    type: ${importedDriverType}`,
      "    init:",
      "      num_channels: 2",
      "",
    ].join("\n"), "utf8");
    const imported = await adapter.handle(request("station.import", { sourcePath, name: "Package migration" }));
    const station = (imported.payload as any).station;
    const opened = await adapter.handle(request("station.assistant.import.open", { stationId: station.stationId }));
    const draft = (opened.payload as any).draft;
    const staticScan = {
      userDriverCodeExecuted: false as const,
      entryPointFound: true,
      classNames: ["MockDAC"],
      imports: ["qcodes.instrument"],
      constructorState: "inherited-unknown" as const,
      keywordConstructorArguments: [],
      requiredKeywordConstructorArguments: [],
      positionalOnlyConstructorArguments: [],
      requiredPositionalOnlyArguments: [],
      variadicPositional: false,
      variadicKeyword: false,
      parameterHints: [],
      publicMethods: [],
      requiresRuntimeInstantiationForCapabilities: true as const,
    };
    const authority = {
      schemaVersion: "qdevbot.installed-package-driver/1" as const,
      importedDriverType,
      distribution: "qcodes",
      version: "0.56.0",
      moduleName: "qcodes.instrument_drivers.mock_instruments",
      className: "MockDAC",
      moduleRelativePath: "qcodes/instrument_drivers/mock_instruments/__init__.py",
      moduleSourceSha256: "1".repeat(64),
      moduleSourceSize: 43_116,
      staticScanPolicyRevision: "qdevbot.driver-static-scan/2" as const,
      staticScanSha256: createHash("sha256").update(canonicalJson(staticScan)).digest("hex"),
      staticScan,
      runtimeFingerprintHash: "2".repeat(64),
      pythonExecutableRealPath: "/runtime/bin/python3.13",
      pythonExecutableSha256: "3".repeat(64),
      packageArtifact: {
        version: "0.56.0",
        metadataSha256: "4".repeat(64),
        recordSha256: "5".repeat(64),
        installedFilesSha256: "6".repeat(64),
        recordVerified: true as const,
        editable: false,
      },
    };
    const attached = assistant.attachInstalledPackageDriver({
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      authority,
      confirmed: true,
    });
    const migrationResponse = await adapter.handle(request("station.assistant.import.migration.get", {
      draftId: draft.draftId,
    }));
    expect(migrationResponse).toMatchObject({
      ok: true,
      payload: {
        migration: {
          schemaVersion: "qdevbot.station-import-migration/2",
          status: "waiting-for-capabilities",
          model: null,
          instruments: [{
            name: "dac",
            driverType: importedDriverType,
            bindingStatus: "capability-review-required",
            matches: [{
              artifactKind: "installed-package",
              attachmentId: attached.attachment.attachmentId,
              driverRevisionId: attached.attachment.driverRevisionId,
              reviewStatus: "confirmed",
            }],
          }],
          bindings: [{
            artifactKind: "installed-package",
            instrumentName: "dac",
            importedDriverType,
            attachmentId: attached.attachment.attachmentId,
            driverRevisionId: attached.attachment.driverRevisionId,
            authoritySha256: attached.attachment.driver.authoritySha256,
            reviewId: attached.attachment.driverReview.reviewId,
            reviewedDigest: attached.attachment.driverReview.reviewedDigest,
          }],
          issues: [expect.objectContaining({
            severity: "warning",
            code: "IMPORT_PACKAGE_CAPABILITY_REVIEW_REQUIRED",
          })],
          userDriverCodeExecuted: false,
        },
      },
    });
    const migration = (migrationResponse.payload as any).migration;
    expect(await adapter.handle(request("station.assistant.import.migration.apply", {
      draftId: draft.draftId,
      expectedDraftRevision: attached.draft.revision,
      expectedCandidateRevision: null,
      expectedMigrationSha256: migration.migrationSha256,
      controlDescriptor: null,
      bindings: migration.bindings.map((binding: any) => ({
        artifactKind: binding.artifactKind,
        instrumentName: binding.instrumentName,
        importedDriverType: binding.importedDriverType,
        attachmentId: binding.attachmentId,
        driverRevisionId: binding.driverRevisionId,
        reviewId: binding.reviewId,
      })),
    }))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/not ready|unsupported|capabilit/i) },
    });
    expect(await adapter.handle(request("station.assistant.candidate.get", { draftId: draft.draftId }))).toMatchObject({
      ok: true,
      payload: { candidate: null },
    });
    expect(() => assistant.saveImportedProfileCandidate({
      draftId: draft.draftId,
      expectedDraftRevision: attached.draft.revision,
      expectedCandidateRevision: null,
      model: {
        schemaVersion: "qdevbot.station-yaml-builder/1",
        instruments: [{
          name: "dac",
          driverRevisionId: attached.attachment.driverRevisionId,
          init: [{ name: "num_channels", value: { kind: "number", value: 2 } }],
          parameters: [],
        }],
      },
      controlDescriptor: null,
      importAuthority: {
        schemaVersion: "qdevbot.station-import-authority/2",
        stationId: station.stationId,
        stationProfileSha256: station.profileHash,
        controlDescriptorSha256: null,
        migrationPolicyRevision: "qdevbot.station-import-migration/2",
        migrationSha256: migration.migrationSha256,
        qcodesVersion: "0.56.0",
        qcodesSchemaSha256: "7".repeat(64),
        pythonExecutableSha256: "8".repeat(64),
        bindings: migration.bindings,
      },
      assertSourceCurrent: () => {},
    })).toThrow(/capability review/i);
    expect(assistant.getProfileCandidate(draft.draftId).candidate).toBeNull();
  });

  it("derives, sandboxes, reviews, and applies a real installed-package migration without accepting caller model or paths", async () => {
    const pythonPath = suitePython();
    const runtimeConfig = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-package-capability-runtime-")));
    const assistantRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-package-capability-assistant-")));
    roots.push(runtimeConfig, assistantRoot);
    const runtimeEnvironmentService = new DesktopRuntimeEnvironmentService({ configDirectory: runtimeConfig });
    const selected = suiteEnvironment();
    runtimeEnvironmentService.select(selected.kind, selected.path);
    const assistant = new DesktopStationDriverAssistantService(join(assistantRoot, "stations"), () => pythonPath);
    const { adapter, projectPath, trustedConfigDirectory } = setup({ runtimeEnvironmentService, stationDriverAssistantService: assistant });
    const sourcePath = join(projectPath, "real-package-capability.yaml");
    const importedDriverType = "qcodes.instrument_drivers.mock_instruments.MockDAC";
    writeFileSync(sourcePath, [
      "instruments:",
      "  dac:",
      `    type: ${importedDriverType}`,
      "    init:",
      "      num_channels: 2",
      "    parameters:",
      "      ch01.voltage:",
      "        label: Gate voltage",
      "        unit: V",
      "",
    ].join("\n"), "utf8");
    const imported = await adapter.handle(request("station.import", { sourcePath, name: "Real package capability" }));
    const station = (imported.payload as any).station;
    const opened = await adapter.handle(request("station.assistant.import.open", { stationId: station.stationId }));
    let draft = (opened.payload as any).draft;
    const packageReview = await adapter.handle(request("station.assistant.driver.package.review", {
      draftId: draft.draftId,
      importedDriverType,
    }));
    expect(packageReview).toMatchObject({ ok: true, payload: { review: { userDriverCodeExecuted: false } } });
    const attached = await adapter.handle(request("station.assistant.driver.package.attach", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      reviewToken: (packageReview.payload as any).review.reviewToken,
      confirmed: true,
    }));
    expect(attached).toMatchObject({ ok: true });
    draft = (attached.payload as any).draft;
    const waitingResponse = await adapter.handle(request("station.assistant.import.migration.get", { draftId: draft.draftId }));
    const waiting = (waitingResponse.payload as any).migration;
    expect(waiting).toMatchObject({
      schemaVersion: "qdevbot.station-import-migration/2",
      status: "waiting-for-capabilities",
      model: null,
      instruments: [{ name: "dac", bindingStatus: "capability-review-required" }],
    });

    const inspected = await adapter.handle(request("station.assistant.driver.package.capability.inspect", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      expectedMigrationSha256: waiting.migrationSha256,
      instrumentName: "dac",
    }));
    expect(inspected).toMatchObject({
      ok: true,
      payload: { inventory: {
        schemaVersion: "qdevbot.station-driver-package-capability/1",
        artifactKind: "installed-package",
        instrumentName: "dac",
        observationStatus: "observed",
        instrumentInstantiated: true,
        allowedParameterPaths: [],
      } },
    });
    let inventory = (inspected.payload as any).inventory;
    expect(inventory.suggestedParameterPaths).toEqual(expect.arrayContaining(["ch01.voltage", "ch02.voltage"]));
    expect(await adapter.handle({
      ...request("station.assistant.driver.package.capability.inspect", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        expectedMigrationSha256: waiting.migrationSha256,
        instrumentName: "dac",
      }),
      payload: {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        expectedMigrationSha256: waiting.migrationSha256,
        instrumentName: "dac",
        model: { instruments: [] },
      },
    } as DesktopRequest)).toMatchObject({ ok: false, error: { message: expect.stringMatching(/unknown|invalid/i) } });
    const renamed = await adapter.handle(request("station.assistant.draft.save", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      name: "Real package capability renamed",
    }));
    expect(renamed).toMatchObject({ ok: true });
    draft = (renamed.payload as any).draft;
    const staleReviewed = await adapter.handle(request("station.assistant.driver.package.capability.review.confirm", {
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: createHash("sha256").update(canonicalJson(inventory.suggestedParameterPaths)).digest("hex"),
      confirmed: true,
    }));
    expect(staleReviewed).toMatchObject({ ok: true, payload: { review: { artifactKind: "installed-package" } } });
    const staleMigrationResponse = await adapter.handle(request("station.assistant.import.migration.get", { draftId: draft.draftId }));
    const staleMigration = (staleMigrationResponse.payload as any).migration;
    expect(staleMigration).toMatchObject({ status: "waiting-for-capabilities" });
    const freshInspected = await adapter.handle(request("station.assistant.driver.package.capability.inspect", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      expectedMigrationSha256: staleMigration.migrationSha256,
      instrumentName: "dac",
    }));
    expect(freshInspected).toMatchObject({ ok: true, payload: { inventory: { observationStatus: "observed" } } });
    inventory = (freshInspected.payload as any).inventory;
    const reviewed = await adapter.handle(request("station.assistant.driver.package.capability.review.confirm", {
      expectedInventoryId: inventory.inventoryId,
      expectedSuggestedParameterPathsSha256: createHash("sha256").update(canonicalJson(inventory.suggestedParameterPaths)).digest("hex"),
      confirmed: true,
    }));
    expect(reviewed).toMatchObject({ ok: true, payload: { review: { artifactKind: "installed-package" } } });

    const readyResponse = await adapter.handle(request("station.assistant.import.migration.get", { draftId: draft.draftId }));
    const ready = (readyResponse.payload as any).migration;
    expect(ready).toMatchObject({
      schemaVersion: "qdevbot.station-import-migration/2",
      status: "ready",
      instruments: [{ name: "dac", bindingStatus: "bound" }],
      bindings: [{
        artifactKind: "installed-package",
        capabilityInventoryId: inventory.inventoryId,
        capabilityReviewId: (reviewed.payload as any).review.reviewId,
        reviewedParameterPathsSha256: (reviewed.payload as any).review.reviewedParameterPathsSha256,
        structuredModelSha256: inventory.structuredModelSha256,
      }],
      model: { instruments: [{
        name: "dac",
        init: [{ name: "num_channels", value: { kind: "number", value: 2 } }],
      }] },
      issues: [],
    });
    const addedDescriptor = {
      schemaVersion: "qdevbot.station-control/1" as const,
      health: { readbacks: [{ instrument: "dac", parameter: "ch01.voltage" }], identityQueries: [] },
      safetyProvider: {
        providerId: "reviewed.mock-dac-safety",
        providerRevision: "a".repeat(64),
        abortSummary: "Abort the virtual DAC sweep.",
        finalizationSummary: "Return and verify the virtual DAC at zero.",
        finalReadbacks: [{ instrument: "dac", parameter: "ch01.voltage" }],
        preserveStateSupported: false,
      },
    };
    const applied = await adapter.handle(request("station.assistant.import.migration.apply", {
      draftId: draft.draftId,
      expectedDraftRevision: draft.revision,
      expectedCandidateRevision: null,
      expectedMigrationSha256: ready.migrationSha256,
      controlDescriptor: addedDescriptor,
      bindings: ready.bindings.map((binding: any) => ({
        artifactKind: binding.artifactKind,
        instrumentName: binding.instrumentName,
        importedDriverType: binding.importedDriverType,
        attachmentId: binding.attachmentId,
        driverRevisionId: binding.driverRevisionId,
        reviewId: binding.reviewId,
      })),
    }));
    if (!applied.ok) throw new Error(applied.error.message);
    expect(applied).toMatchObject({
      ok: true,
      payload: { candidate: { model: ready.model, controlDescriptor: addedDescriptor } },
    });
    const previewed = await adapter.handle(request("station.assistant.profile.preview", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
    }));
    expect(previewed).toMatchObject({
      ok: true,
      payload: { preview: {
        validationToken: expect.stringMatching(/^qdstp1_/),
        proposedStationRevisionId: expect.stringMatching(/^[a-f0-9]{64}$/),
        packageDriverBindings: [{
          artifactKind: "installed-package",
          driverRevisionId: ready.bindings[0].driverRevisionId,
          authoritySha256: ready.bindings[0].authoritySha256,
          capabilities: [{
            inventoryId: inventory.inventoryId,
            reviewId: (reviewed.payload as any).review.reviewId,
          }],
        }],
        readiness: { importable: true, driverVerification: "reviewed-runtime-observation" },
      } },
    });
    const preview = (previewed.payload as any).preview;
    const committed = await adapter.handle(request("station.assistant.revision.commit", {
      draftId: draft.draftId,
      expectedRevision: draft.revision,
      validationToken: preview.validationToken,
    }));
    if (!committed.ok) throw new Error(committed.error.message);
    expect(committed).toMatchObject({
      ok: true,
      payload: { revision: {
        schemaVersion: "qdevbot.station-revision/2",
        stationRevisionId: preview.proposedStationRevisionId,
        packageDriverBindings: [{
          artifactKind: "installed-package",
          authoritySha256: ready.bindings[0].authoritySha256,
          capabilities: [{ reviewId: (reviewed.payload as any).review.reviewId }],
        }],
      } },
    });
    expect(await adapter.handle(request("station.revision.get", {
      stationRevisionId: preview.proposedStationRevisionId,
    }))).toMatchObject({
      ok: true,
      payload: { revision: {
        schemaVersion: "qdevbot.station-revision/2",
        stationRevisionId: preview.proposedStationRevisionId,
      } },
    });
    expect(await adapter.handle(request("station.revision.promote", {
      stationRevisionId: preview.proposedStationRevisionId,
    }))).toMatchObject({
      ok: true,
      payload: { station: { packageDrivers: [{
        artifactKind: "installed-package",
        distribution: "qcodes",
        version: expect.any(String),
        driverRevisionId: ready.bindings[0].driverRevisionId,
      }] } },
    });
    const executionReviewed = await adapter.handle(request("station.revision.executionTrust.review", {
      stationRevisionId: preview.proposedStationRevisionId,
    }));
    expect(executionReviewed).toMatchObject({
      ok: true,
      payload: { review: {
        authority: {
          schemaVersion: "qdevbot.driver-execution-trust-authority/2",
          packageDrivers: [{
            driverRevisionId: ready.bindings[0].driverRevisionId,
            authoritySha256: ready.bindings[0].authoritySha256,
            capabilities: [{ reviewId: (reviewed.payload as any).review.reviewId }],
          }],
        },
        packageDrivers: [{
          driverRevisionId: ready.bindings[0].driverRevisionId,
          distribution: "qcodes",
          className: "MockDAC",
        }],
      } },
    });
    const executionReview = (executionReviewed.payload as any).review;
    expect(await adapter.handle(request("station.revision.executionTrust.confirm", {
      stationRevisionId: preview.proposedStationRevisionId,
      confirmationToken: executionReview.confirmationToken,
      confirmed: true,
    }))).toMatchObject({
      ok: true,
      payload: { authorization: {
        schemaVersion: "qdevbot.driver-execution-authorization/2",
        authoritySha256: executionReview.authoritySha256,
        authority: { schemaVersion: "qdevbot.driver-execution-trust-authority/2" },
        userDriverCodeExecuted: false,
      } },
    });
    const bundleRoot = join(trustedConfigDirectory, "stations", ".objects", "station-revision-bundles");
    const bundleName = readdirSync(bundleRoot).find((name) => name.startsWith(`${preview.proposedStationRevisionId}.`));
    expect(bundleName).toBeDefined();
    expect(readdirSync(join(bundleRoot, bundleName!, "drivers"))).toEqual([]);
    expect(readdirSync(join(bundleRoot, bundleName!, "package-driver-manifests"))).toEqual([
      `${ready.bindings[0].driverRevisionId}.json`,
    ]);
    writeFileSync(
      join(bundleRoot, bundleName!, "package-capabilities", `${inventory.inventoryId}.inventory.json`),
      "{}\n",
    );
    expect(await adapter.handle(request("station.revision.get", {
      stationRevisionId: preview.proposedStationRevisionId,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/capability|corrupt/i) } });
  }, 600_000);

  it("prevents a second attached revision from making an imported driver type ambiguous", async () => {
    const { adapter, projectPath } = setup();
    const rawRequest = (method: string, payload: unknown): DesktopRequest => ({
      schemaVersion: DESKTOP_SCHEMA_VERSION,
      requestId: `request-${method}`,
      sessionId: null,
      method,
      payload,
    } as DesktopRequest);
    const sourcePath = join(projectPath, "ambiguous-migration.yaml");
    writeFileSync(sourcePath, [
      "instruments:",
      "  device:",
      "    type: simple_driver.AmbiguousDriver",
      "",
    ].join("\n"), "utf8");
    const imported = await adapter.handle(request("station.import", { sourcePath, name: "Ambiguous migration" }));
    expect(imported.ok, JSON.stringify(imported)).toBe(true);
    const station = (imported.payload as any).station;
    const opened = await adapter.handle(request("station.assistant.import.open", { stationId: station.stationId }));
    let draft = (opened.payload as any).draft;

    for (const marker of ["first", "second"]) {
      const stagedResponse = await adapter.handle(request("station.assistant.driver.attachment.stage", {
        draftId: draft.draftId,
        expectedRevision: draft.revision,
        target: { kind: "add" },
        sourceOrigin: "imported",
        sourceFileName: "simple_driver.py",
        source: [
          "class AmbiguousDriver:",
          "    def __init__(self, name, **kwargs):",
          `        self.marker = ${JSON.stringify(marker)}`,
          "",
        ].join("\n"),
        moduleName: "simple_driver",
        className: "AmbiguousDriver",
        dependencies: [],
        evidence: { manufacturer: "Example", model: marker, transport: "other" },
      }));
      if (marker === "second") {
        expect(stagedResponse).toMatchObject({
          ok: false,
          error: { message: expect.stringMatching(/module|collision|already|same/i) },
        });
        break;
      }
      expect(stagedResponse).toMatchObject({ ok: true });
      const staged = stagedResponse.payload as any;
      const reviewed = await adapter.handle(request("station.assistant.driver.review.confirm", {
        draftId: draft.draftId,
        expectedRevision: staged.draft.revision,
        attachmentId: staged.attachment.attachmentId,
        driverRevisionId: staged.driver.driverRevisionId,
        sourceSha256: staged.driver.sourceSha256,
        reviewedDigest: staged.driver.reviewedDigest,
        policyRevision: staged.driver.reviewPolicyRevision,
        confirmed: true,
      }));
      expect(reviewed).toMatchObject({ ok: true });
      draft = (reviewed.payload as any).draft;
    }

    expect(await adapter.handle(rawRequest("station.assistant.import.migration.get", { draftId: draft.draftId }))).toMatchObject({
      ok: true,
      payload: {
        migration: {
          status: "ready",
          instruments: [{
            name: "device",
            driverType: "simple_driver.AmbiguousDriver",
            bindingStatus: "bound",
            matches: [{ driverRevisionId: expect.any(String) }],
          }],
        },
      },
    });
    expect(await adapter.handle(request("station.assistant.candidate.get", { draftId: draft.draftId }))).toMatchObject({
      ok: true,
      payload: { candidate: null },
    });
  });

  it("routes receipt-verified revision discovery and promotion into the real Station Library contract", async () => {
    const stationRevisionId = "a".repeat(64);
    const manifestSha256 = "b".repeat(64);
    const runtimeFingerprintHash = "c".repeat(64);
    const revision = {
      schemaVersion: "qdevbot.station-revision/1" as const,
      stationRevisionId,
      draftId: "11111111-1111-4111-8111-111111111111",
      draftRevision: 3,
      name: "Promoted Station",
      stationYamlSha256: "d".repeat(64),
      normalizedModelSha256: "e".repeat(64),
      controlDescriptorSha256: null,
      builderPolicyRevision: "qdevbot.station-yaml-builder/1",
      yamlPolicyRevision: "qdevbot.station-yaml/1+yaml@2.8.2",
      runtimeFingerprintHash,
      qcodesVersion: "0.56.0",
      qcodesSchemaSha256: "f".repeat(64),
      driverBindings: [],
      controlReadiness: "missing-safety" as const,
      createdAt: "2026-07-29T12:01:00.000Z",
      executionEvidence: {
        userDriverCodeExecuted: false as const,
        candidateSourceExecuted: false as const,
        driverImported: false as const,
        instrumentInstantiated: false as const,
        deviceCommandSent: false as const,
        networkScanPerformed: false as const,
        connectivityChecked: false as const,
      },
    };
    const listVerifiedCommittedRevisions = vi.fn(() => [revision]);
    const getVerifiedCommittedRevisionBundle = vi.fn(() => ({ revision }));
    const stationProfileRevisionService = {
      listVerifiedCommittedRevisions,
      getVerifiedCommittedRevisionBundle,
    } as unknown as DesktopStationProfileRevisionService;
    const promotion = {
      schemaVersion: "qdevbot.station-promotion/1" as const,
      stationId: `qdst_${stationRevisionId}`,
      stationRevisionId,
      manifestSha256,
      runtimeFingerprintHash,
      qcodesValidatedHash: "1".repeat(64),
      controlReadiness: "missing-safety" as const,
      providerResolved: false,
      promotedAt: "2026-07-29T12:02:00.000Z",
      userDriverCodeExecuted: false as const,
    };
    const station = {
      stationId: promotion.stationId,
      name: revision.name,
      profilePath: "/private/stations/promoted/station.yaml",
      profileHash: revision.stationYamlSha256,
      stationType: "local" as const,
      health: "unknown" as const,
      safetyLock: false,
      controlReadiness: "missing-safety" as const,
      stationRevisionId,
      stationRevisionManifestSha256: manifestSha256,
      runtimeFingerprintHash,
      drivers: [],
      promotion,
      importedAt: promotion.promotedAt,
    };
    const promote = vi.fn(async () => ({ station, promotion }));
    const stationPromotionService = { promote } as unknown as DesktopStationPromotionService;
    const { adapter } = setup({ stationProfileRevisionService, stationPromotionService });

    expect(await adapter.handle(request("station.revision.list", {}))).toMatchObject({
      ok: true,
      payload: { revisions: [{ stationRevisionId }] },
    });
    expect(await adapter.handle(request("station.revision.get", { stationRevisionId }))).toMatchObject({
      ok: true,
      payload: { revision: { stationRevisionId } },
    });
    expect(await adapter.handle(request("station.revision.promote", { stationRevisionId }))).toMatchObject({
      ok: true,
      payload: {
        station: { stationId: promotion.stationId, stationRevisionId, stationRevisionManifestSha256: manifestSha256 },
        promotion: { stationRevisionId, userDriverCodeExecuted: false },
      },
    });
    expect(listVerifiedCommittedRevisions).toHaveBeenCalledOnce();
    expect(getVerifiedCommittedRevisionBundle).toHaveBeenCalledWith(stationRevisionId);
    expect(promote).toHaveBeenCalledWith({ stationRevisionId });
  });

  it("routes exact revision execution-trust review and confirmation without converting it into probe evidence", async () => {
    const stationRevisionId = "a".repeat(64);
    const review = {
      confirmationToken: `qdxat1_${Buffer.alloc(32, 7).toString("base64url")}`,
      expiresAt: "2026-07-29T12:15:00.000Z",
      authority: {
        stationRevisionId,
        manifestSha256: "b".repeat(64),
        runtimeFingerprintHash: "c".repeat(64),
        drivers: [],
      },
      authoritySha256: "d".repeat(64),
      drivers: [],
    };
    const authorization = {
      schemaVersion: "qdevbot.driver-execution-authorization/1",
      authorizationId: "11111111-1111-4111-8111-111111111111",
      authority: review.authority,
      authoritySha256: review.authoritySha256,
      scope: "exact-station-revision",
      confirmed: true,
      authorizer: "local-user",
      confirmedAt: "2026-07-29T12:01:00.000Z",
      userDriverCodeExecuted: false,
      trustedImportCompletionClaimed: false,
    };
    const reviewDriverExecutionTrust = vi.fn(() => review);
    const confirmDriverExecutionTrust = vi.fn(() => authorization);
    const stationProfileRevisionService = {
      reviewDriverExecutionTrust,
      confirmDriverExecutionTrust,
    } as unknown as DesktopStationProfileRevisionService;
    const { adapter } = setup({ stationProfileRevisionService });

    expect(await adapter.handle(request("station.revision.executionTrust.review", { stationRevisionId }))).toMatchObject({
      ok: true,
      payload: { review: { authority: { stationRevisionId } } },
    });
    expect(await adapter.handle(request("station.revision.executionTrust.confirm", {
      stationRevisionId,
      confirmationToken: review.confirmationToken,
      confirmed: true,
    }))).toMatchObject({
      ok: true,
      payload: { authorization: { trustedImportCompletionClaimed: false, userDriverCodeExecuted: false } },
    });
    expect(reviewDriverExecutionTrust).toHaveBeenCalledWith({ stationRevisionId });
    expect(confirmDriverExecutionTrust).toHaveBeenCalledWith({
      stationRevisionId,
      confirmationToken: review.confirmationToken,
      confirmed: true,
    });
  });

  it("routes exact driver-probe RPC payloads and audits only redacted evidence", async () => {
    const stationRevisionId = "a".repeat(64);
    const stationId = `qdst_${stationRevisionId}`;
    const manifestSha256 = "b".repeat(64);
    const runtimeFingerprintHash = "c".repeat(64);
    const driverRevisionId = "d".repeat(64);
    const sourceSha256 = "e".repeat(64);
    const probeEvidence = {
      schemaVersion: "qdevbot.station-driver-probe/2" as const,
      probeId: "11111111-1111-4111-8111-111111111111",
      stationId,
      stationRevisionId,
      manifestSha256,
      runtimeFingerprintHash,
      stationAuthoritySha256: "9".repeat(64),
      status: "failed" as const,
      failureCode: "driver-import-failed" as const,
      drivers: [{
        driverRevisionId,
        sourceSha256,
        moduleName: "reviewed_driver",
        className: "ReviewedInstrument",
        staticInspection: "verified" as const,
        sandboxObservation: "nonzero-exit" as const,
        status: "failed" as const,
        failureCode: "driver-import-failed" as const,
        durationMs: 12,
        userDriverCodeExecuted: true,
        trustedImportCompletion: false as const,
      }],
      startedAt: "2026-07-29T12:00:00.000Z",
      completedAt: "2026-07-29T12:00:01.000Z",
      userDriverCodeExecuted: true,
      trustedImportCompletion: false as const,
      instrumentInstantiated: false as const,
      connectivityChecked: false as const,
      networkAccessAllowed: false as const,
      deviceAccessAllowed: false as const,
      subprocessAllowed: false as const,
    };
    const station = {
      stationId,
      name: "Probe Station",
      profilePath: "/private/stations/probe/station.yaml",
      profileHash: "f".repeat(64),
      stationType: "local" as const,
      health: "unknown" as const,
      safetyLock: false,
      controlReadiness: "driver-unverified" as const,
      stationRevisionId,
      stationRevisionManifestSha256: manifestSha256,
      runtimeFingerprintHash,
      drivers: [],
      driverProbe: probeEvidence,
      importedAt: probeEvidence.completedAt,
    };
    const probe = vi.fn(async () => ({ station, probe: probeEvidence }));
    const stationDriverProbeService = { probe } as unknown as DesktopStationDriverProbeService;
    const { adapter, events, experiment, projectPath } = setup({ stationDriverProbeService });
    await adapter.handle(request("initialize", { projectPath, experimentId: experiment.experimentId }));

    expect(await adapter.handle(request("station.driver.probe", { stationId, stationRevisionId }))).toMatchObject({
      ok: true,
      payload: {
        station: { stationId, controlReadiness: "driver-unverified" },
        probe: { probeId: probeEvidence.probeId, status: "failed", connectivityChecked: false },
      },
    });
    expect(probe).toHaveBeenCalledWith({ stationId, stationRevisionId });

    const audit = events.find((event) => event.eventType === "audit.appended" && event.payload.entry.summary === "Station driver probe failed closed");
    expect(audit).toMatchObject({
      requestId: "request-station.driver.probe",
      payload: { entry: { details: {
        probeId: probeEvidence.probeId,
        stationId,
        stationRevisionId,
        manifestSha256,
        runtimeFingerprintHash,
        status: "failed",
        failureCode: "driver-import-failed",
        driverRevisionIds: [driverRevisionId],
        driverSourceSha256: [sourceSha256],
        userDriverCodeExecuted: true,
        trustedImportCompletion: false,
        connectivityChecked: false,
      } } },
    });
    expect(JSON.stringify(audit)).not.toMatch(/driver source|traceback|stderr|stdout|api[_-]?key/i);

    expect(await adapter.handle(request("station.driver.probe", {
      stationId,
      stationRevisionId,
      rawOutput: "must-not-be-accepted",
    } as never))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/invalid|unknown/i) } });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("CONNECT-ADAPTER-1 routes exact-revision Station connectivity review and confirmation through the public adapter", async () => {
    const stationRevisionId = "a".repeat(64);
    const driverRevisionId = "b".repeat(64);
    const sourceSha256 = "c".repeat(64);
    const stationId = `qdst_${stationRevisionId}`;
    const review = {
      schemaVersion: "qdevbot.station-connectivity-review/1" as const,
      confirmationToken: `qdsct1_${"A".repeat(43)}`,
      expiresAt: "2026-08-04T12:10:00.000Z",
      authority: {
        stationId,
        stationRevisionId,
        manifestSha256: "d".repeat(64),
        runtimeFingerprintHash: "e".repeat(64),
        driverRevisionId,
        artifactKind: "source" as const,
        sourceSha256,
      },
      operation: {
        instrumentNames: ["meter"],
        resource: { kind: "visa" as const, resourceId: "visa-reviewed", address: "USB0::1::INSTR" },
        query: "*IDN?" as const,
        readOnly: true as const,
      },
      policy: { driverCodeExecuted: false as const, settingCommandAllowed: false as const, resetCommandAllowed: false as const, networkScanAllowed: false as const },
    };
    const evidence = {
      schemaVersion: "qdevbot.station-connectivity-evidence/1" as const,
      authority: review.authority,
      operationId: "00000000-0000-4000-8000-000000000099",
      checkedAt: "2026-08-04T12:00:01.000Z",
      query: "*IDN?" as const,
      identity: "QDEV,METER,1,1.0",
      connectivity: "reachable" as const,
      driverCodeExecuted: false as const,
      deviceCommandSent: true as const,
      settingCommandSent: false as const,
      resetCommandSent: false as const,
      networkScanPerformed: false as const,
    };
    const connectivityReview = vi.fn(() => review);
    const connectivityConfirm = vi.fn(async () => evidence);
    const stationConnectivityService = {
      review: connectivityReview,
      confirm: connectivityConfirm,
    } as unknown as DesktopStationConnectivityService;
    const { adapter } = setup({ stationConnectivityService });

    const target = { stationId, stationRevisionId, driverRevisionId };
    expect(await adapter.handle(request("station.connectivity.review", target))).toMatchObject({
      ok: true,
      payload: { review: { authority: target, operation: { query: "*IDN?", readOnly: true } } },
    });
    const confirmation = { ...target, confirmationToken: review.confirmationToken, confirmed: true };
    expect(await adapter.handle(request("station.connectivity.confirm", confirmation))).toMatchObject({
      ok: true,
      payload: { evidence: { operationId: evidence.operationId, identity: evidence.identity, networkScanPerformed: false } },
    });
    expect(connectivityReview).toHaveBeenCalledOnce();
    expect(connectivityReview).toHaveBeenCalledWith(target);
    expect(connectivityConfirm).toHaveBeenCalledOnce();
    expect(connectivityConfirm).toHaveBeenCalledWith(confirmation);
  });

  it("CONNECT-ADAPTER-2 returns installed-package driver-parameter evidence without assuming VISA or source bytes", async () => {
    const stationRevisionId = "1".repeat(64);
    const driverRevisionId = "2".repeat(64);
    const stationId = `qdst_${stationRevisionId}`;
    const authority = {
      stationId,
      stationRevisionId,
      manifestSha256: "3".repeat(64),
      runtimeFingerprintHash: "4".repeat(64),
      driverRevisionId,
      artifactKind: "installed-package" as const,
      authoritySha256: "5".repeat(64),
    };
    const review = {
      schemaVersion: "qdevbot.station-connectivity-review/2" as const,
      confirmationToken: `qdsct1_${"B".repeat(43)}`,
      expiresAt: "2026-08-06T12:10:00.000Z",
      authority,
      operation: {
        instrumentNames: ["wrapper"] as [string],
        transport: "installed-package" as const,
        address: "127.0.0.1",
        port: 9000,
        parameter: { instrument: "wrapper", path: "status" },
        readOnly: true as const,
      },
      policy: {
        driverCodeExecuted: true as const,
        arbitraryDriverMethodAllowed: false as const,
        settingCommandRequested: false as const,
        resetCommandRequested: false as const,
        networkScanRequested: false as const,
      },
    };
    const evidence = {
      schemaVersion: "qdevbot.station-connectivity-evidence/2" as const,
      authority,
      operationId: "00000000-0000-4000-8000-000000000097",
      checkedAt: "2026-08-06T12:00:01.000Z",
      parameter: { instrument: "wrapper", path: "status" },
      value: "LABVIEW-WRAPPER-READY",
      connectivity: "reachable" as const,
      driverCodeExecuted: true as const,
      arbitraryDriverMethodCalled: false as const,
      settingCommandRequested: false as const,
      resetCommandRequested: false as const,
      networkScanRequested: false as const,
    };
    const stationConnectivityService = {
      review: vi.fn(() => review),
      confirm: vi.fn(async () => evidence),
    } as unknown as DesktopStationConnectivityService;
    const { adapter } = setup({ stationConnectivityService });
    const target = { stationId, stationRevisionId, driverRevisionId };

    expect(await adapter.handle(request("station.connectivity.review", target))).toMatchObject({
      ok: true,
      payload: { review: { operation: { parameter: { instrument: "wrapper", path: "status" } } } },
    });
    expect(await adapter.handle(request("station.connectivity.confirm", {
      ...target,
      confirmationToken: review.confirmationToken,
      confirmed: true,
    }))).toMatchObject({
      ok: true,
      payload: { evidence: { value: "LABVIEW-WRAPPER-READY", driverCodeExecuted: true } },
    });
  });

  it("routes Station resource discovery and a separately confirmed fixed identity query", async () => {
    const root = mkdtempSync(join(tmpdir(), "qdevbot-adapter-resource-"));
    roots.push(root);
    const identityQuery = vi.fn(() => "QDEV,INSTRUMENT,SERIAL,1.0\n");
    const stationResourceService = new DesktopStationResourceService({
      pythonPath: () => "/not/invoked/python",
      ledgerPath: join(root, "resource-operations.jsonl"),
      visaDiscovery: () => ({
        resources: [{
          kind: "visa",
          address: "USB0::0x1234::0x5678::SERIAL::INSTR",
          displayName: "Test instrument",
          source: "test VISA enumeration",
          identityQuerySupported: true,
        }],
      }),
      serialDiscovery: () => ({ resources: [] }),
      usbDiscovery: () => ({ resources: [] }),
      identityQuery,
    });
    const {
      adapter,
      experiment,
      issueIdentityQueryConsentReceipt,
      projectPath,
      runtimeDriver,
    } = setup({ stationResourceService });

    const discovered = await adapter.handle(request("station.resource.discover", {}));
    expect(discovered).toMatchObject({
      ok: true,
      payload: {
        discovery: {
          policy: { networkScanPerformed: false, deviceCommandSent: false },
          resources: [expect.objectContaining({ kind: "visa", identityQuerySupported: true })],
        },
      },
    });
    const discovery = (discovered.payload as any).discovery;
    const resource = discovery.resources[0];

    expect(await adapter.handle(request("station.resource.identityQuery", {
      discoveryId: discovery.discoveryId,
      resourceId: resource.resourceId,
      confirmed: false,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/confirmation/i) } });
    expect(identityQuery).not.toHaveBeenCalled();

    expect(await adapter.handle(request("station.resource.identityQuery", {
      discoveryId: discovery.discoveryId,
      resourceId: resource.resourceId,
      confirmed: true,
    }))).toMatchObject({
      ok: true,
      payload: { identity: "QDEV,INSTRUMENT,SERIAL,1.0", query: "*IDN?" },
    });
    expect(identityQuery).toHaveBeenCalledOnce();

    const initialized = await adapter.handle(request("initialize", { projectPath }));
    const projectId = (initialized.payload as { project: { projectId: string } }).project.projectId;
    const control = await adapter.handle(typedRequest("experiment.start", {
      projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    }));
    expect(control.ok).toBe(true);
    expect(issueIdentityQueryConsentReceipt).not.toHaveBeenCalled();
    expect(vi.mocked(runtimeDriver.checkStation).mock.calls[0][1]).toBeUndefined();
  });
});
