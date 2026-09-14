import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DesktopAdapter,
  type DesktopAgentBridge,
  type DesktopAgentBridgeEvent,
} from "../../src/desktop/adapter.js";
import {
  DESKTOP_SCHEMA_VERSION,
  type DesktopEvent,
  type DesktopHarnessState,
  type DesktopRequest,
  type DesktopRequestMethod,
  type DesktopTutorialJourneyState,
} from "../../src/desktop/contract.js";
import { DesktopConfigService } from "../../src/desktop/config-service.js";
import {
  type DesktopLiveObservabilitySnapshot,
  type DesktopRuntimeDriver,
} from "../../src/desktop/lifecycle-supervisor.js";
import { DesktopProjectStore } from "../../src/desktop/project-store.js";
import { DesktopRecentProjects } from "../../src/desktop/recent-projects.js";
import { DesktopStationRegistry } from "../../src/desktop/station-registry.js";
import type { InstrMCPAdapter } from "../../src/mcp/instrmcp-adapter.js";

const cleanupRoots: string[] = [];
const adapters = new Set<DesktopAdapter>();

afterEach(async () => {
  for (const adapter of adapters) await adapter.dispose().catch(() => {});
  adapters.clear();
  for (const root of cleanupRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function request<M extends DesktopRequestMethod>(
  method: M,
  payload: DesktopRequest<M>["payload"],
  sessionId: string | null = null,
): DesktopRequest<M> {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: `${method}-${randomUUID()}`,
    sessionId,
    method,
    payload,
  } as DesktopRequest<M>;
}

function responsePayload<T>(response: { ok: boolean; payload?: unknown; error?: { message: string } }): T {
  expect(response.ok, response.error?.message).toBe(true);
  if (!response.ok) throw new Error(response.error?.message ?? "Desktop request failed.");
  return response.payload as T;
}

function baseHarnessState(plan: DesktopHarnessState["plan"] = null): DesktopHarnessState {
  return {
    goal: null,
    queue: [],
    loop: { active: false, iteration: 0 },
    todos: [],
    subagents: [],
    backgroundTasks: [],
    model: { provider: "openai", modelId: "gpt-5.6-terra", thinkingLevel: "xhigh" },
    context: null,
    memory: { categories: [] },
    mcp: { connected: true, toolNames: [] },
    plan,
    workspace: { path: "/tmp/tutorial-fixture" },
    approval: { pending: false },
  };
}

class AuthorityBridge implements DesktopAgentBridge {
  readonly sessionRef: string;
  readonly prompt = vi.fn(async () => {});
  readonly abort = vi.fn(async () => {});
  readonly reconcileForStop = vi.fn(async () => ({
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
  private readonly listeners = new Set<(event: DesktopAgentBridgeEvent) => void>();
  private harness = baseHarnessState();

  constructor(sessionRef: string) {
    this.sessionRef = sessionRef;
  }

  subscribe(listener: (event: DesktopAgentBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getHarnessState(): DesktopHarnessState {
    return structuredClone(this.harness);
  }

  getInstrMcpConfiguration() {
    return { available: true, connected: true, tools: [], instruments: [], paramFilter: { enabled: true, drivers: {} } };
  }

  setInstrMcpToolEnabled() {
    return this.getInstrMcpConfiguration();
  }

  setInstrMcpParamFilter() {
    return this.getInstrMcpConfiguration();
  }

  publishHarness(plan: DesktopHarnessState["plan"]): void {
    this.harness = baseHarnessState(plan);
    this.publish({ eventType: "harness.state", payload: this.getHarnessState() });
  }

  publishTutorialChecklist(items: DesktopHarnessState["todos"]): void {
    this.harness = { ...baseHarnessState(), todos: structuredClone(items) };
    this.publish({
      eventType: "agent.tool.completed",
      payload: { toolCallId: "tutorial-plan", name: "todo_write", output: {}, isError: false },
    });
  }

  publishApprovalPending(approvalId: string): void {
    this.publish({
      eventType: "approval.pending",
      payload: { approvalId, summary: "Run the simulated gate scan", sessionScopedAlwaysAllow: true },
    });
  }

  publishApprovalResolved(
    approvalId: string,
    decision: "denied" | "allowed" | "always-allowed-session",
  ): void {
    this.publish({ eventType: "approval.resolved", payload: { approvalId, decision } });
  }

  publishTurnCompleted(): void {
    this.publish({ eventType: "agent.turn.completed", payload: {} });
  }

  private publish(event: DesktopAgentBridgeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

interface TutorialFixture {
  root: string;
  tutorialPath: string;
  stationRegistryPath: string;
  configPath: string;
  recentPath: string;
  observability: { snapshot: DesktopLiveObservabilitySnapshot };
  makeAdapter(): {
    adapter: DesktopAdapter;
    bridges: AuthorityBridge[];
    events: DesktopEvent[];
    drivers: DesktopRuntimeDriver[];
  };
}

function tutorialFixture(): TutorialFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-tutorial-adapter-")));
  cleanupRoots.push(root);
  const tutorialPath = join(root, "QDevBot Tutorial");
  const stationRegistryPath = join(root, "station-library");
  const configPath = join(root, "config");
  const recentPath = join(root, "recent-projects.json");
  const observability = {
    snapshot: {
      checkedAt: "2026-07-29T00:00:00.000Z",
      readings: [],
      measurements: [],
      outputs: [],
    } satisfies DesktopLiveObservabilitySnapshot,
  };
  let kernelSequence = 0;

  return {
    root,
    tutorialPath,
    stationRegistryPath,
    configPath,
    recentPath,
    observability,
    makeAdapter() {
      const bridges: AuthorityBridge[] = [];
      const events: DesktopEvent[] = [];
      const drivers: DesktopRuntimeDriver[] = [];
      const adapter = new DesktopAdapter({
        createAgentBridge: vi.fn(async () => {
          const bridge = new AuthorityBridge(join(root, `agent-${bridges.length}.jsonl`));
          bridges.push(bridge);
          return bridge;
        }),
        emitEvent: (event) => events.push(event),
        configService: new DesktopConfigService(configPath),
        stationRegistry: new DesktopStationRegistry(stationRegistryPath),
        recentProjects: new DesktopRecentProjects(recentPath),
        createRuntimeDriver: () => {
          const agentInstrMcpAdapter = { isConnected: () => true } as unknown as InstrMCPAdapter;
          const driver: DesktopRuntimeDriver = {
            getRuntimeIdentity: () => ({
              interpreter: "/managed/python",
              dependencies: ["instrmcp==2.4.3", "qcodes==0.56.0"],
              endpoint: { url: "http://127.0.0.1:8123/mcp", transport: "http", local: true },
            }),
            startProjectServer: vi.fn(async () => ({ url: "http://127.0.0.1:9999/lab" })),
            stopProjectServer: vi.fn(async () => {}),
            startKernel: vi.fn(async () => ({ kernelId: `kernel-${++kernelSequence}` })),
            stopKernel: vi.fn(async () => {}),
            bindInstrMcp: vi.fn(async () => ({
              url: "http://127.0.0.1:8123/mcp",
              transport: "http" as const,
              local: true,
            })),
            getAgentInstrMcpAdapter: vi.fn(() => agentInstrMcpAdapter),
            waitForControlFrontend: vi.fn(async () => {}),
            checkStation: vi.fn(async () => ({
              checkedAt: new Date().toISOString(),
              endpointStatus: "reachable" as const,
              instruments: [{ id: "demo_gate", name: "demo_gate", status: "healthy" as const, readings: { dac1: 0 } }],
              failures: [],
              safetyLock: false,
            })),
            requestGracefulStop: vi.fn(async () => ({ taskStatus: "stopped" })),
            runSafetyFinalization: vi.fn(async () => ({ finalReadbacks: { "demo_gate.dac1": 0 } })),
            requestEmergencyStop: vi.fn(async () => ({ finalReadbacks: { "demo_gate.dac1": 0 } })),
            verifySafetyState: vi.fn(async () => ({
              safe: true,
              failedInstruments: [],
              readbacks: { "demo_gate.dac1": 0 },
            })),
            flushNotebook: vi.fn(async (projectPath, experimentId) => ({
              notebookPath: DesktopProjectStore.open(projectPath).getProject().experiments.find(
                (experiment) => experiment.experimentId === experimentId,
              )!.mainNotebook,
              saved: true as const,
            })),
            readLiveObservability: vi.fn(async () => structuredClone(observability.snapshot)),
          };
          drivers.push(driver);
          return driver;
        },
      });
      adapters.add(adapter);
      return { adapter, bridges, events, drivers };
    },
  };
}

async function createTutorial(adapter: DesktopAdapter, path: string) {
  return responsePayload<{
    project: { projectId: string; experiments: unknown[] };
    experiment: { experimentId: string };
    station: { stationId: string };
    journey: DesktopTutorialJourneyState;
  }>(await adapter.handle(request("tutorial.create", { path })));
}

async function tutorialStatus(adapter: DesktopAdapter, projectId: string): Promise<DesktopTutorialJourneyState> {
  return responsePayload<{ journey: DesktopTutorialJourneyState }>(
    await adapter.handle(request("tutorial.status", { projectId })),
  ).journey;
}

async function waitForTutorialPhase(
  adapter: DesktopAdapter,
  projectId: string,
  phase: DesktopTutorialJourneyState["phase"],
): Promise<DesktopTutorialJourneyState> {
  let state!: DesktopTutorialJourneyState;
  await vi.waitFor(async () => {
    state = await tutorialStatus(adapter, projectId);
    expect(state.phase).toBe(phase);
  }, { timeout: 4_000, interval: 25 });
  return state;
}

describe("DesktopAdapter Tutorial authority integration", () => {
  it("makes tutorial.create idempotent and restores the exact journey after an Adapter restart", async () => {
    const fixture = tutorialFixture();
    const firstHost = fixture.makeAdapter();

    const first = await createTutorial(firstHost.adapter, fixture.tutorialPath);
    const repeated = await createTutorial(firstHost.adapter, fixture.tutorialPath);

    expect(repeated.project.projectId).toBe(first.project.projectId);
    expect(repeated.experiment.experimentId).toBe(first.experiment.experimentId);
    expect(repeated.station.stationId).toBe(first.station.stationId);
    expect(repeated.journey.tutorialId).toBe(first.journey.tutorialId);
    expect(DesktopProjectStore.open(fixture.tutorialPath).getProject().experiments).toHaveLength(1);
    expect(new DesktopStationRegistry(fixture.stationRegistryPath).list()).toHaveLength(1);

    await firstHost.adapter.dispose();
    adapters.delete(firstHost.adapter);
    const restartedHost = fixture.makeAdapter();
    responsePayload(await restartedHost.adapter.handle(request("project.open", { path: fixture.tutorialPath })));
    const restored = await tutorialStatus(restartedHost.adapter, first.project.projectId);

    expect(restored).toEqual(first.journey);
    expect(responsePayload<{ tutorial: DesktopTutorialJourneyState }>(
      await restartedHost.adapter.handle(request("desktop.state.get", {})),
    ).tutorial).toEqual(first.journey);
  });

  it("advances only from correlated lifecycle, non-empty plan, approval, scan, provenance, recovery and Stop events", async () => {
    const fixture = tutorialFixture();
    const { adapter, bridges, events, drivers } = fixture.makeAdapter();
    const created = await createTutorial(adapter, fixture.tutorialPath);
    const projectId = created.project.projectId;
    const experimentId = created.experiment.experimentId;
    const measurementId = created.journey.expectedMeasurementId;

    expect(created.journey.phase).toBe("created");
    const started = responsePayload<{ session: { sessionId: string } }>(await adapter.handle(request("experiment.start", {
      projectId,
      experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })));
    const sessionId = started.session.sessionId;
    expect((await tutorialStatus(adapter, projectId))).toMatchObject({ phase: "control-ready", sessionId });
    const controlBridge = bridges[0]!;
    let resolvePrompt!: () => void;
    controlBridge.prompt.mockImplementationOnce(() => new Promise<void>((resolve) => { resolvePrompt = resolve; }));
    const tutorialPrompt = responsePayload<{ accepted: true; runId: string; promptSha256: string }>(
      await adapter.handle(request("tutorial.prompt", {
        projectId,
        tutorialId: created.journey.tutorialId,
      }, sessionId)),
    );
    expect(tutorialPrompt).toMatchObject({
      accepted: true,
      runId: created.journey.runId,
      promptSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(controlBridge.prompt).toHaveBeenCalledWith(expect.stringContaining(created.journey.runId));
    expect(controlBridge.prompt).toHaveBeenCalledWith(expect.stringContaining(
      "Your first action must be a todo_write tool call",
    ));
    expect(controlBridge.prompt).toHaveBeenCalledWith(expect.stringContaining(
      "do not call any notebook or instrmcp tool until todo_write succeeds",
    ));
    expect(controlBridge.prompt).toHaveBeenCalledWith(expect.stringContaining(
      "This checklist is Tutorial evidence, not the CLI Plan artifact",
    ));
    const submittedPrompt = vi.mocked(controlBridge.prompt).mock.calls[0]?.[0] ?? "";
    expect(submittedPrompt).toContain("tool=notebook_add_cell");
    expect(submittedPrompt).toContain("args={cell_type:'code', position:'end', content:<the exact source below>}");
    expect(submittedPrompt).toContain(`# qdevbot-tutorial-run: ${created.journey.runId}`);
    expect(submittedPrompt).toContain(`measurement_id = ${JSON.stringify(created.journey.expectedMeasurementId)}`);
    expect(submittedPrompt).toContain(`relative_path = ${JSON.stringify(created.journey.expectedOutputPath)}`);
    expect(submittedPrompt).toContain("output.write_bytes((chr(10).join(rows) + chr(10)).encode('utf-8'))");
    expect(submittedPrompt).toContain("tool=notebook_execute_active_cell and args={}");
    expect(submittedPrompt).toContain("do not inspect tools, variables, files, schemas, instruments, or the notebook");
    expect(submittedPrompt).not.toContain("notebook_get_variables");
    const duplicatePrompt = await adapter.handle(request("tutorial.prompt", {
      projectId,
      tutorialId: created.journey.tutorialId,
    }, sessionId));
    expect(duplicatePrompt).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/already running/i) },
    });
    resolvePrompt();
    await vi.waitFor(() => expect(controlBridge.prompt).toHaveBeenCalledTimes(1));

    // Empty plans and an out-of-order approval are observations, not authority to skip a phase.
    controlBridge.publishHarness(null);
    controlBridge.publishHarness({ steps: [] });
    controlBridge.publishApprovalPending("approval-too-early");
    expect((await tutorialStatus(adapter, projectId)).phase).toBe("control-ready");

    // A concurrent Session, even in the same Experiment, cannot advance the control Tutorial.
    const analysis = responsePayload<{ session: { sessionId: string } }>(await adapter.handle(request("experiment.start", {
      projectId,
      experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmConcurrentAnalysis: true,
    }, sessionId)));
    const analysisBridge = bridges[1]!;
    analysisBridge.publishHarness({ steps: [{ text: "wrong Session plan", status: "pending" }] });
    analysisBridge.publishApprovalPending("wrong-session-approval");
    expect((await tutorialStatus(adapter, projectId)).phase).toBe("control-ready");

    const otherExperiment = responsePayload<{ experiment: { experimentId: string } }>(
      await adapter.handle(request("experiment.create", {
        projectId,
        name: "Unrelated analysis",
        stationId: created.station.stationId,
      }, analysis.session.sessionId)),
    );
    responsePayload(await adapter.handle(request("experiment.start", {
      projectId,
      experimentId: otherExperiment.experiment.experimentId,
      kernelMode: "analysis",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
      confirmConcurrentAnalysis: true,
    }, analysis.session.sessionId)));
    const otherExperimentBridge = bridges[2]!;
    otherExperimentBridge.publishHarness({ steps: [{ text: "wrong Experiment plan", status: "pending" }] });
    otherExperimentBridge.publishApprovalPending("wrong-experiment-approval");
    expect(await tutorialStatus(adapter, projectId)).toMatchObject({ phase: "control-ready", sessionId });

    controlBridge.publishTutorialChecklist([{ content: "Scan the simulated gate", status: "pending" }]);
    expect((await tutorialStatus(adapter, projectId)).phase).toBe("plan-observed");
    controlBridge.publishApprovalPending("agent-spoofed-approval");
    expect((await tutorialStatus(adapter, projectId)).phase).toBe("plan-observed");
    const pendingConsent = {
      eventId: "approval-1:pending",
      approvalId: "approval-1",
      actionId: "a".repeat(64),
      phase: "pending" as const,
      operation: "execute_cell",
      toolName: "notebook_execute_active_cell",
      detailsSha256: "b".repeat(64),
      occurredAt: new Date().toISOString(),
    };
    fixture.observability.snapshot = {
      checkedAt: new Date().toISOString(),
      readings: [],
      measurements: [],
      outputs: [],
      consentEvents: [pendingConsent],
    };
    expect(await waitForTutorialPhase(adapter, projectId, "approval-pending"))
      .toMatchObject({ approvalId: "approval-1" });
    controlBridge.publishApprovalResolved("another-approval", "allowed");
    controlBridge.publishApprovalResolved("approval-1", "denied");
    expect(await tutorialStatus(adapter, projectId)).toMatchObject({
      phase: "approval-pending",
      approvalId: "approval-1",
    });
    fixture.observability.snapshot = {
      checkedAt: new Date().toISOString(),
      readings: [],
      measurements: [],
      outputs: [],
      consentEvents: [pendingConsent, {
        eventId: "approval-1:resolved",
        approvalId: "approval-1",
        actionId: "a".repeat(64),
        phase: "resolved",
        decision: "denied",
        occurredAt: new Date().toISOString(),
      }],
    };
    const deniedStatus = await waitForTutorialPhase(adapter, projectId, "plan-observed");
    expect(deniedStatus.phase).toBe("plan-observed");
    expect(deniedStatus.approvalId).toBeUndefined();
    const retryPendingConsent = {
      eventId: "approval-2:pending",
      approvalId: "approval-2",
      actionId: "c".repeat(64),
      phase: "pending" as const,
      operation: "execute_cell",
      toolName: "notebook_execute_active_cell",
      detailsSha256: "d".repeat(64),
      occurredAt: new Date().toISOString(),
    };
    fixture.observability.snapshot = {
      checkedAt: new Date().toISOString(),
      readings: [],
      measurements: [],
      outputs: [],
      consentEvents: [pendingConsent, {
        eventId: "approval-1:resolved",
        approvalId: "approval-1",
        actionId: "a".repeat(64),
        phase: "resolved",
        decision: "denied",
        occurredAt: new Date().toISOString(),
      }, retryPendingConsent, {
        eventId: "approval-2:resolved",
        approvalId: "approval-2",
        actionId: "c".repeat(64),
        phase: "resolved",
        decision: "allowed",
        occurredAt: new Date().toISOString(),
      }],
    };
    expect((await waitForTutorialPhase(adapter, projectId, "approval-resolved")).phase)
      .toBe("approval-resolved");

    fixture.observability.snapshot = {
      checkedAt: new Date().toISOString(),
      readings: [{ instrumentId: "demo_gate", values: { dac1: 0.1 } }],
      measurements: [{ measurementId, completed: 1, total: 3, status: "running" }],
      outputs: [],
    };
    expect(await waitForTutorialPhase(adapter, projectId, "scan-running")).toMatchObject({
      sessionId,
      measurementId,
    });

    fixture.observability.snapshot = {
      checkedAt: new Date().toISOString(),
      readings: [{ instrumentId: "demo_gate", values: { dac1: 0.2 } }],
      measurements: [{ measurementId, completed: 3, total: 3, status: "completed" }],
      outputs: [],
    };
    await vi.waitFor(async () => {
      const state = await tutorialStatus(adapter, projectId);
      expect(state).toMatchObject({
        phase: "scan-running",
        measurementId,
        measurementCompleted: true,
      });
      expect(state.output).toBeUndefined();
    }, { timeout: 4_000, interval: 25 });

    const relativePath = created.journey.expectedOutputPath;
    const content = "gate,current\n0,1\n1,2\n";
    writeFileSync(join(fixture.tutorialPath, relativePath), content);
    const contentSha256 = createHash("sha256").update(content).digest("hex");
    controlBridge.publishTurnCompleted();
    fixture.observability.snapshot = {
      checkedAt: new Date().toISOString(),
      readings: [{ instrumentId: "demo_gate", values: { dac1: 0.2 } }],
      measurements: [{ measurementId, completed: 3, total: 3, status: "completed" }],
      outputs: [{
        outputId: "scan-output-1",
        measurementId,
        relativePath,
        sourceKind: "qdevbot",
        contentSha256,
      }],
    };
    await vi.waitFor(async () => {
      const state = await tutorialStatus(adapter, projectId);
      expect(state).toMatchObject({
        phase: "scan-running",
        measurementCompleted: true,
        output: { measurementId, contentSha256 },
      });
      expect(state.notebook).toBeUndefined();
      expect(drivers[0]!.flushNotebook).toHaveBeenCalledOnce();
    }, { timeout: 8_000, interval: 25 });
    fixture.observability.snapshot = {
      ...fixture.observability.snapshot,
      checkedAt: new Date().toISOString(),
      notebook: {
        relativePath: created.journey.notebookPath,
        contentSha256: "e".repeat(64),
        codeCellCount: 1,
        executedCodeCells: 1,
        outputCount: 1,
        errorOutputCount: 0,
        tutorialRunIds: [created.journey.runId],
      },
    };
    const result = await waitForTutorialPhase(adapter, projectId, "result-recorded");
    expect(result, JSON.stringify(result)).toMatchObject({
      measurementCompleted: true,
      output: {
        outputId: "scan-output-1",
        measurementId,
        relativePath,
        contentSha256,
        provenanceId: expect.any(String),
      },
    });

    // A failure from another Session is real, but not correlated to the Tutorial control Session.
    vi.mocked(drivers[0]!.stopKernel).mockRejectedValueOnce(new Error("analysis kernel fixture failure"));
    const wrongSessionFailure = await adapter.handle(request("session.stop", {
      projectId,
      experimentId,
      sessionId: analysis.session.sessionId,
      source: "user",
    }, analysis.session.sessionId));
    expect(wrongSessionFailure).toMatchObject({
      ok: false,
      error: { message: "analysis kernel fixture failure" },
    });
    expect(events.find((event) => (
      event.eventType === "runtime.failed" && event.sessionId === analysis.session.sessionId
    ))).toMatchObject({
      experimentId,
      sessionId: analysis.session.sessionId,
      payload: { component: "analysis-kernel-stop" },
    });
    expect((await tutorialStatus(adapter, projectId)).phase).toBe("result-recorded");

    responsePayload(await adapter.handle(request("tutorial.recovery.demonstrate", {
      projectId,
      tutorialId: created.journey.tutorialId,
    }, sessionId)));
    expect((await tutorialStatus(adapter, projectId)).phase).toBe("recovery-required");
    responsePayload(await adapter.handle(request("runtime.recover", {
      projectId,
      experimentId,
      component: "tutorial-simulator",
    }, sessionId)));
    expect((await tutorialStatus(adapter, projectId)).phase).toBe("recovered");

    responsePayload(await adapter.handle(request("experiment.stop", { projectId, experimentId }, sessionId)));
    expect((await tutorialStatus(adapter, projectId))).toMatchObject({
      phase: "completed",
      recoveryObserved: true,
      stopObserved: true,
    });
    expect(events.filter((event) => event.eventType === "tutorial.updated").map((event) => (
      (event.payload as { journey: DesktopTutorialJourneyState }).journey.phase
    ))).toEqual(expect.arrayContaining([
      "control-ready",
      "plan-observed",
      "approval-pending",
      "approval-resolved",
      "scan-running",
      "result-recorded",
      "recovery-required",
      "recovered",
      "completed",
    ]));
  });

  it("rejects deletion without exact confirmation, identity, or a stopped Session and preserves every other Project", async () => {
    const fixture = tutorialFixture();
    const otherPath = join(fixture.root, "Unrelated Project");
    const other = DesktopProjectStore.create(otherPath, "Unrelated Project");
    const marker = join(otherPath, "unrelated-data.txt");
    writeFileSync(marker, "must survive tutorial deletion\n");
    const { adapter } = fixture.makeAdapter();
    const created = await createTutorial(adapter, fixture.tutorialPath);
    const { projectId } = created.project;
    const { experimentId } = created.experiment;

    expect(await adapter.handle(request("tutorial.delete", {
      projectId,
      tutorialId: created.journey.tutorialId,
      confirmDelete: false,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/confirm/i) } });
    expect(await adapter.handle(request("tutorial.delete", {
      projectId,
      tutorialId: "different-tutorial",
      confirmDelete: true,
      confirmProjectPath: fixture.tutorialPath,
    }))).toMatchObject({ ok: false, error: { message: expect.stringMatching(/tutorial/i) } });
    expect(existsSync(fixture.tutorialPath)).toBe(true);

    const started = responsePayload<{ session: { sessionId: string } }>(await adapter.handle(request("experiment.start", {
      projectId,
      experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
      thinkingLevel: "xhigh",
    })));
    expect(await adapter.handle(request("tutorial.delete", {
      projectId,
      tutorialId: created.journey.tutorialId,
      confirmDelete: true,
      confirmProjectPath: fixture.tutorialPath,
    }, started.session.sessionId))).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/active|running|stop/i) },
    });
    expect(existsSync(fixture.tutorialPath)).toBe(true);

    responsePayload(await adapter.handle(request("experiment.stop", { projectId, experimentId }, started.session.sessionId)));
    const deleted = responsePayload<{ deleted: true; recoverable: true; recoveryPath: string }>(
      await adapter.handle(request("tutorial.delete", {
        projectId,
        tutorialId: created.journey.tutorialId,
        confirmDelete: true,
        confirmProjectPath: fixture.tutorialPath,
      })),
    );
    expect(deleted).toMatchObject({ deleted: true, recoverable: true, recoveryPath: expect.any(String) });
    expect(existsSync(fixture.tutorialPath)).toBe(false);
    expect(existsSync(deleted.recoveryPath)).toBe(true);
    expect(existsSync(marker)).toBe(true);
    expect(DesktopProjectStore.open(otherPath).getProject().projectId).toBe(other.getProject().projectId);
    expect(new DesktopStationRegistry(fixture.stationRegistryPath).get(created.station.stationId).stationId)
      .toBe(created.station.stationId);
  });

  it("creates no Tutorial Project, Station, Experiment, or journey when onboarding chooses the ordinary New Project path", async () => {
    const fixture = tutorialFixture();
    const ordinaryPath = join(fixture.root, "Ordinary Project");
    const { adapter } = fixture.makeAdapter();

    const created = responsePayload<{ project: { projectId: string; experiments: unknown[] } }>(
      await adapter.handle(request("project.create", { path: ordinaryPath, name: "Ordinary Project" })),
    );
    expect(created.project.experiments).toEqual([]);
    expect(existsSync(fixture.tutorialPath)).toBe(false);
    expect(new DesktopStationRegistry(fixture.stationRegistryPath).list()).toEqual([]);
    expect(responsePayload<{ tutorial: DesktopTutorialJourneyState | null }>(
      await adapter.handle(request("desktop.state.get", {})),
    ).tutorial).toBeNull();
    expect(existsSync(join(ordinaryPath, ".qdevbot", "tutorial-journey.json"))).toBe(false);
  });
});
