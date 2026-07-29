/**
 * Contract-typed fixtures for the UI-only mock transport and component tests.
 * Every literal is checked against the backend contract types at compile
 * time; the integration tests pin the same shapes against the real adapter.
 */

import type {
  DesktopAuditEntry,
  DesktopDashboardLayout,
  DesktopHarnessState,
  DesktopProjectSummary,
  DesktopRequestMethod,
  DesktopResponsePayloads,
  DesktopRuntimeStatus,
  DesktopStationHealth,
  DesktopStationSummary,
} from "../../../../src/desktop/contract";

type StationCatalog = DesktopResponsePayloads["station.assistant.catalog"]["catalog"];
type DesktopManagedRuntimeSummary = DesktopResponsePayloads["runtime.managed.status"]["runtime"];
type DesktopRuntimeEnvironmentSummary = DesktopResponsePayloads["runtime.environment.list"]["environments"][number];

export function fixtureManagedRuntime(state: DesktopManagedRuntimeSummary["state"]): DesktopManagedRuntimeSummary {
  return {
    state,
    managedPath: "/Users/scientist/.qdevbot/runtime/py311",
    runtimeId: state === "ready" ? "qdevbot-runtime-2026.07" : undefined,
    releasePath: "/Users/scientist/.qdevbot/runtime/releases/qdevbot-runtime-2026.07.tar.gz",
    manifestHash: state === "ready" ? "sha256:runtime-manifest-9f2c" : undefined,
    versions:
      state === "ready"
        ? { python: "3.11.9", qcodes: "0.56.0", instrmcp: "2.4.3", jupyterlab: "4.2.5" }
        : {},
    issues:
      state === "invalid"
        ? ["manifest hash mismatch", "python binary missing"]
        : state === "bundle-missing"
          ? ["runtime bundle not found at the release path"]
          : [],
  };
}

export const FIXTURE_PROJECT_PATH = "/Users/scientist/Projects/auto-tip";

export function fixtureProject(): DesktopProjectSummary {
  return {
    projectId: "proj-fixture-0001",
    name: "Auto Tip Measurement",
    path: FIXTURE_PROJECT_PATH,
    createdAt: "2026-07-20T09:00:00.000Z",
    updatedAt: "2026-07-28T09:00:00.000Z",
    experiments: [
      {
        experimentId: "squid-tip-vi-sweep-a1b2c3d4",
        name: "SQUID tip V-I sweep",
        mainNotebook: "experiments/squid-tip-vi-sweep-a1b2c3d4/experiment.ipynb",
        stationSnapshotId: "snap-station-01",
        createdAt: "2026-07-21T09:00:00.000Z",
        sessions: [
          {
            sessionId: "desk-session-08",
            experimentId: "squid-tip-vi-sweep-a1b2c3d4",
            status: "running",
            kernelMode: "control",
            model: "anthropic/claude-sonnet-4",
            qdevbotSessionRef: "qdb-agent-session-08",
            startedAt: "2026-07-28T08:30:00.000Z",
          },
          {
            sessionId: "desk-session-07",
            experimentId: "squid-tip-vi-sweep-a1b2c3d4",
            status: "completed",
            kernelMode: "control",
            model: "anthropic/claude-sonnet-4",
            qdevbotSessionRef: "qdb-agent-session-07",
            startedAt: "2026-07-27T09:10:00.000Z",
            endedAt: "2026-07-27T18:14:00.000Z",
          },
          {
            sessionId: "desk-session-06",
            experimentId: "squid-tip-vi-sweep-a1b2c3d4",
            status: "interrupted",
            kernelMode: "control",
            model: "anthropic/claude-sonnet-4",
            qdevbotSessionRef: "qdb-agent-session-06",
            startedAt: "2026-07-26T14:00:00.000Z",
            endedAt: "2026-07-26T15:02:00.000Z",
          },
        ],
      },
      {
        experimentId: "tip-conditioning-e5f6a7b8",
        name: "Tip conditioning",
        mainNotebook: "experiments/tip-conditioning-e5f6a7b8/experiment.ipynb",
        createdAt: "2026-07-22T10:00:00.000Z",
        sessions: [
          {
            sessionId: "desk-session-02",
            experimentId: "tip-conditioning-e5f6a7b8",
            status: "stopped",
            kernelMode: "analysis",
            model: "anthropic/claude-sonnet-4",
            startedAt: "2026-07-22T10:05:00.000Z",
            endedAt: "2026-07-22T11:20:00.000Z",
          },
        ],
      },
    ],
  };
}

export function fixtureStations(): DesktopStationSummary[] {
  return [
    {
      stationId: "station-sim-01",
      name: "Simulated SQUID Lab",
      snapshotId: "snap-station-01",
      profilePath: "/Users/scientist/.qdevbot/stations/sim-squid/station.yaml",
      profileHash: "sha256:sim01",
      stationType: "simulated",
      health: "healthy",
      safetyLock: false,
      controlReadiness: "ready",
    },
    {
      stationId: "station-real-02",
      name: "SQUID Lab Station",
      profilePath: "/Users/scientist/.qdevbot/stations/squid-lab/station.yaml",
      profileHash: "sha256:real02",
      stationType: "local",
      health: "degraded",
      safetyLock: false,
      controlReadiness: "driver-unverified",
    },
  ];
}

export function fixtureStationHealth(): DesktopStationHealth {
  return {
    checkedAt: "2026-07-28T09:42:00.000Z",
    endpointStatus: "reachable",
    instruments: [
      {
        id: "vi-mapper",
        name: "VI Mapper",
        status: "healthy",
        readings: { field_T: 0, vti_K: 4.21 },
        limits: { "field_T.min": -1.5, "field_T.max": 1.5 },
        driver: { type: "instrmcp.drivers.VIMapper", version: "2.4.3", revision: "sha256:vi-mapper-driver" },
        logs: [{ occurredAt: "2026-07-28T09:42:00.000Z", level: "info", message: "Fresh Station health readbacks verified." }],
      },
      {
        id: "lockin",
        name: "OE1022D lock-in",
        status: "healthy",
        readings: { x_uV: 1.26 },
        driver: { type: "qcodes_contrib_drivers.drivers.OE.OE1022", version: "0.23.0" },
        logs: [{ occurredAt: "2026-07-28T09:42:00.000Z", level: "info", message: "Instrument connected." }],
      },
      {
        id: "nanonis",
        name: "Nanonis",
        status: "degraded",
        driver: { type: "nanonis_tramea.Nanonis" },
        logs: [{ occurredAt: "2026-07-28T09:42:00.000Z", level: "warning", message: "Heartbeat latency exceeded threshold." }],
        error: "heartbeat slow",
      },
    ],
    failures: [],
    safetyLock: false,
  };
}

export function fixtureRuntime(): DesktopRuntimeStatus {
  return {
    projectServer: "ready",
    agent: "ready",
    kernel: "ready",
    instrMcp: "connected",
    jupyterLabUrl: "http://127.0.0.1:8888/lab?token=test-token-123",
    controlExperimentId: "squid-tip-vi-sweep-a1b2c3d4",
    controlSessionId: "desk-session-08",
    safetyLock: false,
  };
}

export function fixtureHarnessState(): DesktopHarnessState {
  return {
    goal: null,
    queue: [],
    loop: { active: false, iteration: 0 },
    todos: [
      { content: "Confirm B = 0 T configuration", status: "completed" },
      { content: "Run 201-point V-I sweep", status: "in_progress" },
    ],
    subagents: [],
    backgroundTasks: [],
    model: { provider: "anthropic", modelId: "claude-sonnet-4", thinkingLevel: "medium" },
    context: { tokens: 41200, contextWindow: 200000, percent: 20.6 },
    memory: { categories: ["preferences", "knowledge"], updatedAt: "2026-07-28T08:00:00.000Z" },
    mcp: { connected: true, endpoint: "http://127.0.0.1:3000", toolNames: ["read_station", "run_measurement"] },
    plan: {
      steps: [
        { text: "Read field, VTI, probe temperature, lock-in status", status: "completed" },
        { text: "Confirm B = 0 T, then run the 201-point sweep", status: "in_progress" },
      ],
    },
    workspace: { path: "/Users/scientist/.qdevbot/workspace", indexedFiles: 12 },
    approval: { pending: false },
  };
}

export function fixtureConfig(): DesktopResponsePayloads["config.get"] {
  return {
    configuredProviders: [
      { provider: "anthropic", baseUrl: "https://api.anthropic.com", hasCredential: true },
    ],
    defaultModel: "anthropic/claude-sonnet-4",
    thinkingLevel: "medium",
    environment: {
      kind: "managed",
      path: "/Users/scientist/.qdevbot/runtime/py311",
      pythonPath: "/Users/scientist/.qdevbot/runtime/py311/bin/python",
      selected: true,
      status: "ready",
      versions: { python: "3.11.9", qcodes: "0.56.0", instrmcp: "2.4.3" },
      issues: [],
    },
  };
}

export function fixtureModels(): DesktopResponsePayloads["model.list"] {
  return {
    models: [
      { provider: "anthropic", modelId: "claude-sonnet-4", name: "Claude Sonnet 4", reasoning: true },
      { provider: "anthropic", modelId: "claude-opus-4-1", name: "Claude Opus 4.1", reasoning: true },
      { provider: "openai", modelId: "gpt-5", name: "GPT-5", reasoning: true },
      { provider: "openai", modelId: "gpt-5.6-terra", name: "GPT-5.6 Terra", reasoning: true },
    ],
  };
}

export function fixtureDashboardLayout(): DesktopDashboardLayout {
  return {
    experimentId: "squid-tip-vi-sweep-a1b2c3d4",
    name: "V-I sweep live view",
    cards: [
      {
        cardId: "card-progress",
        kind: "progress",
        title: "Sweep progress",
        source: "measurement:vi-sweep",
        position: { x: 0, y: 0, width: 1, height: 1 },
      },
    ],
    updatedAt: "2026-07-28T09:00:00.000Z",
  };
}

/**
 * Methods the MOCK actually handles — and therefore advertises. This is a
 * subset of the adapter's real capability set: the mock must never advertise
 * a method it cannot answer (the capability test probes every entry).
 */
export const ADAPTER_CAPABILITIES: DesktopRequestMethod[] = [
  "initialize",
  "prompt",
  "complete",
  "abort",
  "dispose",
  "session.resume",
  "project.create",
  "project.open",
  "project.close",
  "project.recent.list",
  "tutorial.create",
  "experiment.create",
  "experiment.start",
  "experiment.stop",
  "experiment.stop.preview",
  "experiment.emergencyStop",
  "runtime.status",
  "runtime.recover",
  "safety.status",
  "safety.resolve",
  "runtime.environment.list",
  "runtime.environment.probe",
  "runtime.environment.select",
  "runtime.managed.status",
  "runtime.managed.install",
  "station.import",
  "station.list",
  "station.endpoint.add",
  "station.assistant.catalog",
  "station.draft.validate",
  "station.create",
  "station.resource.discover",
  "station.resource.identityQuery",
  "station.health",
  "notebook.summary",
  "project.files.list",
  "project.files.read",
  "dashboard.layout.get",
  "dashboard.layout.save",
  "config.get",
  "config.saveProvider",
  "config.verifyProvider",
  "config.removeProvider",
  "instrmcp.config.get",
  "instrmcp.tool.setEnabled",
  "instrmcp.paramFilter.save",
  "model.list",
  "audit.list",
  "data.external.discover",
  "data.external.read",
  "data.external.copy",
  "data.output.record",
  "data.provenance.list",
  "diagnostics.summary",
  "diagnostics.export",
];

export type RecentProjectEntry =
  DesktopResponsePayloads["project.recent.list"]["projects"][number];

export function fixtureRecentProjects(): RecentProjectEntry[] {
  return [
    {
      projectId: "proj-fixture-0001",
      name: "Auto Tip Measurement",
      path: FIXTURE_PROJECT_PATH,
      lastOpenedAt: "2026-07-28T08:30:00.000Z",
      available: true,
    },
    {
      projectId: "proj-fixture-0002",
      name: "Field calibration",
      path: "/Users/scientist/Projects/field-calibration",
      lastOpenedAt: "2026-07-25T16:40:00.000Z",
      available: true,
    },
    {
      projectId: "proj-fixture-0003",
      name: "Old dilution run (moved)",
      path: "/Volumes/archive/Projects/dilution-2025",
      lastOpenedAt: "2026-05-11T11:00:00.000Z",
      available: false,
    },
  ];
}

export function fixtureStationCatalog(): StationCatalog {
  return {
    source: {
      sourceKind: "pinned-git-ref",
      repositoryPath: "/Users/andrewwayne/instrMCP",
      repositoryRef: "origin/main",
      revision: "7f5d8544dc107da995e0f99f78b19083dd005f49",
      stationExamplePath: "config/station.yaml",
      stationExampleHash: "e09aa4f05e73715f751422339459a56d47dd777a03f7163edc7af3460b34cee4",
      qcodesVersion: "0.56.0",
      qcodesSchemaPath: "env/lib/python3.11/site-packages/qcodes/station/schema.json",
      qcodesSchemaHash: "sha256:9f2c4a1b7e01",
    },
    canonicalExampleYaml: [
      "instruments:",
      "  mock_dac1:",
      "    type: qcodes.instrument_drivers.mock_instruments.MockDAC",
      "    init:",
      "      num_channels: 2",
      "    parameters:",
      "      ch01.voltage:",
      "        limits: [-10.0, 10.0]",
      "        initial_value: 0.1   # writes hardware at load",
      "",
    ].join("\n"),
    safeStarterYaml: [
      "instruments:",
      "  my_dac:",
      "    type: qcodes.instrument_drivers.mock_instruments.MockDAC",
      "    init:",
      "      num_channels: 2",
      "    parameters:",
      "      ch01.voltage:",
      "        limits: [-10.0, 10.0]",
      "        # no initial_value: nothing is written to hardware at load",
      "",
    ].join("\n"),
    verifiedExampleDrivers: [
      { instrumentName: "mock_dac1", type: "qcodes.instrument_drivers.mock_instruments.MockDAC" },
      { instrumentName: "mock_parabola", type: "qcodes.instrument_drivers.mock_instruments.MockParabola" },
    ],
    safetyPolicy: {
      implicitInitialValuesAllowed: false,
      explanation:
        "initial_value in a QCoDeS station.yaml writes to hardware at load_instrument time. Desktop never generates implicit initial values; setting an initial state is an explicit consented action.",
    },
  };
}

export function fixtureAuditLog(experimentId: string): DesktopAuditEntry[] {
  const at = (minute: number) => new Date(Date.UTC(2026, 6, 28, 9, minute)).toISOString();
  return [
    {
      auditId: "audit-01",
      occurredAt: at(1),
      category: "lifecycle",
      summary: "Control session started (kernel control-1)",
      details: { experimentId, kernelMode: "control" },
    },
    {
      auditId: "audit-02",
      occurredAt: at(3),
      category: "station",
      summary: "Station health check passed — 3 instruments, no failures",
      details: { experimentId, endpoint: "http://127.0.0.1:3000", instruments: 3 },
    },
    {
      auditId: "audit-03",
      occurredAt: at(5),
      category: "agent",
      summary: "Agent plan accepted: 201-point V-I sweep at B = 0 T",
      details: { experimentId, planSteps: 2 },
    },
    {
      auditId: "audit-04",
      occurredAt: at(6),
      category: "consent",
      summary: "Consent granted for run_measurement (this session only)",
      details: { experimentId, decision: "allowed", sessionScopedAlwaysAllow: false, authorization: "Bearer •••redacted-fixture•••" },
    },
    {
      auditId: "audit-05",
      occurredAt: at(12),
      category: "tool",
      summary: "read_station completed in 312 ms",
      details: { experimentId, durationMs: 312 },
    },
    {
      auditId: "audit-06",
      occurredAt: at(18),
      category: "data",
      summary: "Run 17 written to data/squid-tip-vi-sweep-a1b2c3d4/vi-sweep-run17.csv",
      details: { experimentId, path: "data/squid-tip-vi-sweep-a1b2c3d4/vi-sweep-run17.csv" },
    },
    {
      auditId: "audit-07",
      occurredAt: at(20),
      category: "safety",
      summary: "Safety-finalization sequence verified (dry run)",
      details: { experimentId, result: "completed" },
    },
    {
      auditId: "audit-08",
      occurredAt: at(24),
      category: "recovery",
      summary: "InstrMCP reconnect succeeded after transient timeout",
      details: { experimentId, component: "instrMCP" },
    },
  ];
}

export interface SlashCandidate {
  value: string;
  description: string;
}

/** Fixture completion candidates — UI mock only; the real adapter computes these from the harness. */
export const FIXTURE_SLASH_CANDIDATES: SlashCandidate[] = [
  { value: "/goal", description: "Goal mode: /goal <objective> | status | pause | resume | cancel" },
  { value: "/loop", description: "Autonomous loop: /loop [N] <prompt>" },
  { value: "/mcp", description: "instrMCP status and tools" },
  { value: "/model", description: "Show or change model and thinking level" },
  { value: "/memory", description: "Show workspace memory" },
  { value: "/context", description: "Show agent context" },
  { value: "/help", description: "Show available commands" },
];
