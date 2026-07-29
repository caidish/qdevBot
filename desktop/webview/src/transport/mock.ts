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
  DesktopManagedRuntimeSummary,
  DesktopObservabilitySnapshot,
  DesktopDashboardTemplate,
  DesktopProjectSummary,
  DesktopRequest,
  DesktopResponse,
  DesktopResponsePayloads,
  DesktopRuntimeEnvironmentSummary,
  DesktopRuntimeStatus,
  DesktopSafetyState,
  DesktopStationAssistantCatalog,
} from "../../../../src/desktop/contract";
import {
  ADAPTER_CAPABILITIES,
  FIXTURE_SLASH_CANDIDATES,
  fixtureAuditLog,
  fixtureConfig,
  fixtureHarnessState,
  fixtureManagedRuntime,
  fixtureModels,
  fixtureProject,
  fixtureRecentProjects,
  fixtureRuntime,
  fixtureStationCatalog,
  fixtureStationHealth,
  fixtureStations,
} from "./fixtures";
import { DESKTOP_SCHEMA_VERSION, type DesktopTransport } from "./types";

export interface MockTransportOptions {
  /** Milliseconds between scripted events. Use 0 in tests, ~250 for humans. */
  latency?: number;
  stationCatalog?: DesktopStationAssistantCatalog;
}

let eventSeq = 0;

export class MockTransport implements DesktopTransport {
  private readonly latency: number;
  private readonly listeners = new Set<(event: DesktopEvent) => void>();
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
      { name: "vi-mapper", type: "qcodes.instrument_drivers.mock.MockParabola", parameters: ["field_T", "vti_K"] },
      { name: "lockin", type: "qcodes.instrument_drivers.mock.MockLockin", parameters: ["x_uV"] },
    ],
    paramFilter: { enabled: true, drivers: {} },
  };
  private runtime = fixtureRuntime();
  private readonly stations = fixtureStations();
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
  } = {
    project: null,
    runtime: { projectServer: "stopped", agent: "stopped", kernel: "stopped", instrMcp: "disconnected", safetyLock: false },
    selection: { experimentId: null, sessionId: null },
    harness: null,
    safety: null,
    observability: null,
  };
  private managed: DesktopManagedRuntimeSummary = fixtureManagedRuntime("ready");
  private environments: DesktopRuntimeEnvironmentSummary[] = [
    fixtureConfig().environment!,
    {
      kind: "conda",
      path: "/Users/scientist/miniforge3/envs/instrMCPdev",
      pythonPath: "/Users/scientist/miniforge3/envs/instrMCPdev/bin/python",
      selected: false,
      status: "ready",
      versions: { python: "3.11.9", qcodes: "0.56.0", instrmcp: "2.4.3" },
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

  constructor(options: MockTransportOptions = {}) {
    this.latency = options.latency ?? 250;
    this.stationCatalog = structuredClone(options.stationCatalog ?? fixtureStationCatalog());
  }

  onEvent(listener: (event: DesktopEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Test hook: stage the managed-runtime state (bundle-missing, …). */
  setManagedState(state: DesktopManagedRuntimeSummary["state"]): void {
    this.managed = fixtureManagedRuntime(state);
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

  close(): void {
    this.cancelTimers();
    this.listeners.clear();
  }

  /** Dev/test stand-in for the host's native picker; returns a staged path. */
  nextPickedPath = "/Users/scientist/Projects/picked-from-picker";
  nextPickedFile = "/Users/scientist/stations/squid-lab/station.yaml";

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
        const payload = request.payload as { sessionRef: string; experimentId: string };
        const experiment = this.project.experiments.find((e) => e.experimentId === payload.experimentId);
        const session = experiment?.sessions.find((s) => s.qdevbotSessionRef === payload.sessionRef);
        if (!session) {
          return this.failure(request, "SESSION_NOT_FOUND", "No session for that reference.", true);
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
        return this.success(request, { sessionId: session.sessionId, items: [], truncated: false });
      }
      case "project.recent.list":
        return this.success(request, { projects: this.recents });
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
          this.runtime = { ...this.runtime, controlExperimentId: undefined, controlSessionId: undefined, kernel: "stopped", agent: "stopped" };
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
      case "desktop.state.get":
        return this.success(request, structuredClone(this.authoritative));
      case "tutorial.create": {
        const payload = request.payload as { path?: string };
        const station = this.stations[0];
        const project: DesktopProjectSummary = {
          ...fixtureProject(),
          projectId: "proj-tutorial-0001",
          name: "QDevBot Tutorial (simulated)",
          path: payload.path ?? "/Users/scientist/Projects/qdevbot-tutorial",
        };
        const experiment = project.experiments[0];
        this.project = project;
        this.recents = [
          {
            projectId: project.projectId,
            name: project.name,
            path: project.path,
            lastOpenedAt: new Date().toISOString(),
            available: true,
          },
          ...this.recents,
        ];
        return this.success(request, { project, experiment, station });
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
          stationId: `station-import-${this.stations.length + 1}`,
          name: payload.name ?? payload.sourcePath.split("/").pop() ?? "Imported station",
          profilePath: payload.sourcePath,
          profileHash: "sha256:imported",
          stationType: "local" as const,
          health: "unknown" as const,
          safetyLock: false,
          controlReadiness: "missing-safety" as const,
        };
        this.stations.push(station);
        return this.success(request, { station });
      }
      case "station.assistant.catalog":
        return this.success(request, { catalog: structuredClone(this.stationCatalog) });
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
        if (!payload.provider || !payload.apiKey || !payload.defaultModel) {
          return this.failure(request, "INVALID_CONFIG", "provider, apiKey and defaultModel are required.", true);
        }
        const existing = this.config.configuredProviders.find((p) => p.provider === payload.provider);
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
        const models = fixtureModels().models.filter((m) => !payload.provider || m.provider === payload.provider);
        return this.success(request, { models });
      }
      case "station.list":
        // Return copies: a transport boundary behaves like serialization, so
        // later mock-side mutations must never leak into client-held state.
        return this.success(request, { stations: this.stations.map((station) => ({ ...station })) });
      case "station.health":
        return this.success(request, { station: this.stations[0], health: fixtureStationHealth() });
      case "station.resource.discover": {
        return this.success(request, {
          discovery: {
            discoveryId: `discovery-${(this.sessionCounter += 1)}`,
            discoveredAt: new Date().toISOString(),
            resources: [
              {
                resourceId: "visa-usb0-1",
                kind: "visa" as const,
                displayName: "USB0::0x1AB1::0x0615",
                address: "USB0::0x1AB1::0x0615::INSTR",
                source: "pyvisa",
                identityQuerySupported: true,
              },
              {
                resourceId: "tcp-user-1",
                kind: "tcp" as const,
                displayName: "User TCP endpoint",
                address: "192.168.1.20:3000",
                source: "explicit",
                identityQuerySupported: true,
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
      case "notebook.summary": {
        return this.success(request, {
          notebook: {
            path: "experiments/squid-tip-vi-sweep-a1b2c3d4/experiment.ipynb",
            modifiedAt: new Date().toISOString(),
            cells: [
              { cellId: "c1", cellType: "code" as const, sourcePreview: "%mcp_start\nstation.load_config_file(\"station.yaml\")", executionCount: 1, status: "completed" as const, outputSummary: "InstrMCP connected; 3 instruments loaded" },
              { cellId: "c2", cellType: "code" as const, sourcePreview: "vi_mapper.h_start(0.0)\nvi_mapper.run()", executionCount: 2, status: "completed" as const, outputSummary: "Run 17 completed · 201 points" },
              { cellId: "c3", cellType: "markdown" as const, sourcePreview: "## I-V analysis\nUP / DOWN traces", executionCount: null, status: "idle" as const },
              { cellId: "c4", cellType: "code" as const, sourcePreview: "ax.plot(bias * 1e3, I_up)", executionCount: null, status: "idle" as const },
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
        const session = {
          sessionId: `desk-session-${(this.sessionCounter += 1)}`,
          experimentId: payload.experimentId,
          status: "running" as const,
          kernelMode: payload.kernelMode,
          model: payload.model,
          startedAt: new Date().toISOString(),
        };
        experiment.sessions.push(session);
        this.activeSessionId = session.sessionId;
        if (payload.kernelMode === "control") {
          this.runtime = { ...this.runtime, controlExperimentId: payload.experimentId, controlSessionId: session.sessionId, instrMcp: "connected", kernel: "ready", agent: "ready" };
          experiment.stationSnapshotId = "snap-station-01";
          this.schedule("experiment.control.ready", {
            experimentId: payload.experimentId,
            sessionId: session.sessionId,
            controlKernelId: "kernel-control-1",
            instrMcpEndpoint: { url: "http://127.0.0.1:3000", transport: "http" as const, local: true },
            stationSnapshotId: "snap-station-01",
          });
          this.schedule("station.health", fixtureStationHealth());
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
        return this.success(request, { session, runtime: this.runtime, experiment: structuredClone(experiment) });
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
        this.safety = { safetyLock: false };
        this.schedule("notification", {
          severity: "success" as const,
          title: "Safety lock reconciled",
          body: "Recovery verified against current readbacks; writes re-enabled.",
        });
        return this.success(request, {
          safety: this.safety,
          verificationReadbacks: { field_T: 0, vti_K: 4.21 },
        });
      }
      case "runtime.recover": {
        const payload = request.payload as { component: string };
        this.schedule("runtime.recovered", {
          component: payload.component,
          stationHealth: fixtureStationHealth(),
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
          stationSnapshotId: payload.stationId ? `snap-${payload.stationId}` : undefined,
          createdAt: new Date().toISOString(),
          sessions: [],
        };
        this.project.experiments.push(experiment);
        this.schedule("project.updated", { project: this.project });
        return this.success(request, { experiment });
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
        this.runtime = { ...this.runtime, controlExperimentId: undefined, controlSessionId: undefined, instrMcp: "disconnected" };
        this.authoritative = { ...this.authoritative, project: structuredClone(this.project), runtime: this.runtime };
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
        affectedSessionId: this.activeSessionId ?? undefined,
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

  private emit<E extends DesktopEventType>(
    eventType: E,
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
