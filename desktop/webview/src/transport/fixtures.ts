/**
 * Contract-typed fixtures for the UI-only mock transport and component tests.
 * Every literal is checked against the backend contract types at compile
 * time; the integration tests pin the same shapes against the real adapter.
 */

import type {
  DesktopAuditEntry,
  DesktopDashboardLayout,
  DesktopExperimentSummary,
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
    runtimeId: state === "ready" || state === "update-available" ? "qdevbot-runtime-2026.07" : undefined,
    releasePath: "/Users/scientist/.qdevbot/runtime/releases/qdevbot-runtime-2026.07.tar.gz",
    manifestHash: state === "ready" || state === "update-available" ? "sha256:runtime-manifest-9f2c" : undefined,
    versions:
      state === "ready" || state === "update-available"
        ? { python: "3.11.9", qcodes: "0.56.0", instrmcp: "2.4.3", jupyterlab: "4.2.5" }
        : {},
    issues:
      state === "invalid"
        ? ["manifest hash mismatch", "python binary missing"]
        : state === "update-available"
          ? ["A newer packaged managed runtime is available."]
        : state === "bundle-missing"
          ? ["runtime bundle not found at the release path"]
          : [],
  };
}

export const FIXTURE_PROJECT_PATH = "/Users/scientist/Projects/auto-tip";

export const FIXTURE_TUTORIAL_PROJECT_PATH = "/Users/scientist/QDevBot Projects/QDevBot Tutorial";

/** Dedicated Tutorial sample Project: one control Experiment on the bundled simulator. */
export function fixtureTutorialProject(): { project: DesktopProjectSummary; experiment: DesktopExperimentSummary } {
  const experiment: DesktopExperimentSummary = {
    experimentId: "tutorial-gate-scan",
    name: "Simulated gate scan",
    mainNotebook: "experiment.ipynb",
    stationId: "station-sim-01",
    createdAt: "2026-07-29T08:00:00.000Z",
    sessions: [],
  };
  return {
    project: {
      projectId: "proj-tutorial-0001",
      name: "QDevBot Tutorial",
      path: FIXTURE_TUTORIAL_PROJECT_PATH,
      createdAt: "2026-07-29T08:00:00.000Z",
      updatedAt: "2026-07-29T08:00:00.000Z",
      experiments: [experiment],
    },
    experiment,
  };
}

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
        stationId: "station-sim-01",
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
        stationId: "station-sim-01",
        stationSnapshotId: "snap-station-02",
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
      executionTrustStatus: "bundled-pinned",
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
    fixturePromotedStation(),
    fixtureStaleTrustStation(),
    fixtureUnresolvedTrustStation(),
  ];
}

/** 64-hex fixture revision ID; the Library stationId is derived as qdst_<revision>. */
export const FIXTURE_PROMOTED_STATION_REVISION_ID =
  "a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4a1b2c3d4";

/**
 * Promoted Library Station whose safety provider resolved but whose drivers
 * were never runtime-probed: controlReadiness "driver-unverified", per-driver
 * probeStatus not-run/stale. It is the station.driver.probe target for UI
 * tests — the probe can never make it "ready".
 */
export function fixturePromotedStation(): DesktopStationSummary {
  const stationRevisionId = FIXTURE_PROMOTED_STATION_REVISION_ID;
  const stationId = `qdst_${stationRevisionId}`;
  const manifestSha256 = "sha256:promoted03-manifest";
  const runtimeFingerprintHash = "sha256:promoted03-runtime";
  return {
    stationId,
    name: "Promoted Probe Lab",
    profilePath: "/registry/promoted-probe-lab/station.yaml",
    profileHash: "sha256:promoted03",
    stationType: "local",
    health: "unknown",
    safetyLock: false,
    controlReadiness: "driver-unverified",
    stationRevisionId,
    stationRevisionManifestSha256: manifestSha256,
    runtimeFingerprintHash,
    executionTrustStatus: "missing",
    drivers: [
      {
        driverRevisionId: "b2c3d4e5b2c3d4e5b2c3d4e5b2c3d4e5b2c3d4e5b2c3d4e5b2c3d4e5b2c3d4e5",
        sourceSha256: "sha256:src-mock-dmm",
        capabilityRevisionId: "sha256:cap-mock-dmm",
        moduleName: "mock_dmm",
        className: "MockDmm",
        dependencies: [],
        probeStatus: "not-run",
      },
      {
        driverRevisionId: "c3d4e5f6c3d4e5f6c3d4e5f6c3d4e5f6c3d4e5f6c3d4e5f6c3d4e5f6c3d4e5f6",
        sourceSha256: "sha256:src-mock-lockin",
        capabilityRevisionId: "sha256:cap-mock-lockin",
        moduleName: "mock_lockin",
        className: "MockLockin",
        dependencies: [],
        probeStatus: "stale",
      },
    ],
    promotion: {
      schemaVersion: "qdevbot.station-promotion/1",
      stationId,
      stationRevisionId,
      manifestSha256,
      runtimeFingerprintHash,
      qcodesValidatedHash: "sha256:promoted03-qcodes",
      controlReadiness: "driver-unverified",
      providerResolved: true,
      promotedAt: "2026-07-28T08:00:00.000Z",
      userDriverCodeExecuted: false,
    },
  };
}

/** 64-hex revision ID for the stale-trust fixture Station. */
export const FIXTURE_STALE_TRUST_REVISION_ID =
  "d4e5f6a7d4e5f6a7d4e5f6a7d4e5f6a7d4e5f6a7d4e5f6a7d4e5f6a7d4e5f6a7";

/**
 * Promoted Library Station whose driver execution authorization no longer
 * matches the current revision authority: executionTrustStatus "stale".
 * The only honest remedy is a fresh execution-trust review of the revision.
 */
export function fixtureStaleTrustStation(): DesktopStationSummary {
  const stationRevisionId = FIXTURE_STALE_TRUST_REVISION_ID;
  const stationId = `qdst_${stationRevisionId}`;
  return {
    stationId,
    name: "Stale Trust Lab",
    profilePath: "/registry/stale-trust-lab/station.yaml",
    profileHash: "sha256:stale04",
    stationType: "local",
    health: "unknown",
    safetyLock: false,
    controlReadiness: "driver-unverified",
    stationRevisionId,
    stationRevisionManifestSha256: "sha256:stale04-manifest",
    runtimeFingerprintHash: "sha256:stale04-runtime",
    executionTrustStatus: "stale",
    drivers: [
      {
        driverRevisionId: "f6a7b8c9f6a7b8c9f6a7b8c9f6a7b8c9f6a7b8c9f6a7b8c9f6a7b8c9f6a7b8c9",
        sourceSha256: "sha256:src-stale-dmm",
        capabilityRevisionId: "sha256:cap-stale-dmm",
        moduleName: "mock_dmm",
        className: "MockDmm",
        dependencies: [],
        probeStatus: "stale",
      },
    ],
    promotion: {
      schemaVersion: "qdevbot.station-promotion/1",
      stationId,
      stationRevisionId,
      manifestSha256: "sha256:stale04-manifest",
      runtimeFingerprintHash: "sha256:stale04-runtime",
      qcodesValidatedHash: "sha256:stale04-qcodes",
      controlReadiness: "driver-unverified",
      providerResolved: true,
      promotedAt: "2026-07-27T08:00:00.000Z",
      userDriverCodeExecuted: false,
    },
  };
}

/** 64-hex revision ID for the provider-unresolved trust fixture Station. */
export const FIXTURE_UNRESOLVED_TRUST_REVISION_ID =
  "e5f6a7b8e5f6a7b8e5f6a7b8e5f6a7b8e5f6a7b8e5f6a7b8e5f6a7b8e5f6a7b8";

/**
 * Promoted Library Station whose safety provider never resolved
 * (controlReadiness "provider-unavailable"): an execution-trust authorization
 * can land on it, but it must NEVER render control-ready.
 */
export function fixtureUnresolvedTrustStation(): DesktopStationSummary {
  const stationRevisionId = FIXTURE_UNRESOLVED_TRUST_REVISION_ID;
  const stationId = `qdst_${stationRevisionId}`;
  return {
    stationId,
    name: "Unresolved Provider Lab",
    profilePath: "/registry/unresolved-provider-lab/station.yaml",
    profileHash: "sha256:unresolved05",
    stationType: "local",
    health: "unknown",
    safetyLock: false,
    controlReadiness: "provider-unavailable",
    stationRevisionId,
    stationRevisionManifestSha256: "sha256:unresolved05-manifest",
    runtimeFingerprintHash: "sha256:unresolved05-runtime",
    executionTrustStatus: "missing",
    drivers: [
      {
        driverRevisionId: "a7b8c9d0a7b8c9d0a7b8c9d0a7b8c9d0a7b8c9d0a7b8c9d0a7b8c9d0a7b8c9d0",
        sourceSha256: "sha256:src-unresolved-dmm",
        capabilityRevisionId: "sha256:cap-unresolved-dmm",
        moduleName: "mock_dmm",
        className: "MockDmm",
        dependencies: [],
        probeStatus: "not-run",
      },
    ],
    promotion: {
      schemaVersion: "qdevbot.station-promotion/1",
      stationId,
      stationRevisionId,
      manifestSha256: "sha256:unresolved05-manifest",
      runtimeFingerprintHash: "sha256:unresolved05-runtime",
      qcodesValidatedHash: "sha256:unresolved05-qcodes",
      controlReadiness: "provider-unavailable",
      providerResolved: false,
      promotedAt: "2026-07-28T07:00:00.000Z",
      userDriverCodeExecuted: false,
    },
  };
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
    execution: { agentTurnRunning: false, modeRunning: false },
    model: { provider: "anthropic", modelId: "claude-sonnet-4", thinkingLevel: "medium" },
    context: { tokens: 41200, contextWindow: 200000, percent: 20.6 },
    memory: { categories: ["preferences", "knowledge"], updatedAt: "2026-07-28T08:00:00.000Z" },
    mcp: { connected: true, endpoint: "http://127.0.0.1:3000", toolNames: ["read_station", "run_measurement"] },
    plan: {
      path: "/Users/scientist/.qdevbot/workspace/plans/2026-07-28-tip-vi-v2.md",
      name: "tip-vi",
      version: "v2",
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
  "tutorial.status",
  "tutorial.prompt",
  "tutorial.recovery.demonstrate",
  "tutorial.delete",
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
  "station.detail.get",
  "station.endpoint.add",
  "station.assistant.catalog",
  "station.assistant.draft.save",
  "station.assistant.import.open",
  "station.assistant.import.migration.get",
  "station.assistant.import.migration.apply",
  "station.assistant.candidate.get",
  "station.assistant.candidate.save",
  "station.assistant.draft.list",
  "station.assistant.draft.get",
  "station.assistant.audit.list",
  "station.assistant.driver.attachment.stage",
  "station.assistant.driver.attachment.detach",
  "station.assistant.driver.attachment.list",
  "station.assistant.driver.capability.inspect",
  "station.assistant.driver.capability.review.confirm",
  "station.assistant.driver.capability.list",
  "station.assistant.driver.capability.get",
  "station.assistant.driver.review.confirm",
  "station.assistant.profile.preview",
  "station.assistant.revision.commit",
  "station.revision.list",
  "station.revision.get",
  "station.revision.promote",
  "station.safetyProvider.package.review",
  "station.safetyProvider.package.install",
  "station.safetyProvider.package.list",
  "station.driver.probe",
  "station.revision.executionTrust.review",
  "station.revision.executionTrust.confirm",
  "station.draft.validate",
  "station.create",
  "station.resource.discover",
  "station.resource.identityQuery",
  "station.health",
  "notebook.flush",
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
      pythonExecutableRealPath: "/Users/scientist/.qdevbot/runtime/py311/bin/python",
      pythonExecutableSha256: "4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a",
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
      implicitMonitoringAllowed: false,
      explanation:
        "Desktop removes initial_value and monitor from safe starter profiles. Writes and background monitoring must be explicit lifecycle-controlled actions.",
    },
  };
}

/**
 * Fixture driver sources for the Station Assistant wizard (UI tests + dev).
 * QCoDeS-style single-file classes: one top-level class, an explicit __init__
 * taking `name` plus optional keyword arguments, and add_parameter hints the
 * mock's static scan can extract without executing anything.
 */
export function fixtureDriverSourceDmm(): string {
  return [
    "from qcodes.instrument import Instrument",
    "",
    "",
    "class MockDmm(Instrument):",
    '    """Fixture digital multimeter driver (UI-only, never executed)."""',
    "",
    "    def __init__(self, name, address=None, timeout=5):",
    "        super().__init__(name)",
    "        self.address = address",
    "        self.timeout = timeout",
    "        self.add_parameter('voltage')",
    "        self.add_parameter('current')",
    "",
    "    def self_test(self):",
    "        return True",
    "",
  ].join("\n");
}

export function fixtureDriverSourceLockin(): string {
  return [
    "from qcodes.instrument import Instrument",
    "",
    "",
    "class MockLockin(Instrument):",
    '    """Fixture lock-in amplifier driver (UI-only, never executed)."""',
    "",
    "    def __init__(self, name, address=None, sensitivity=1.0):",
    "        super().__init__(name)",
    "        self.address = address",
    "        self.sensitivity = sensitivity",
    "        self.add_parameter('x')",
    "        self.add_parameter('y')",
    "",
    "    def arm(self):",
    '        return "armed"',
    "",
  ].join("\n");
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
