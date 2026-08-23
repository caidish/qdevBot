import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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
import { DesktopTutorialJourneyService } from "../../src/desktop/tutorial-journey-service.js";
import type { InstrMCPAdapter } from "../../src/mcp/instrmcp-adapter.js";
import { expectSymlinkPlantingRefused, symlinksAllowed } from "./posix-support.js";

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

function harness(plan: DesktopHarnessState["plan"] = null): DesktopHarnessState {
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
    workspace: { path: "/tmp/tutorial-resilience" },
    approval: { pending: false },
  };
}

class ResilienceBridge implements DesktopAgentBridge {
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
  private state = harness();

  constructor(
    readonly sessionRef: string | undefined,
    private readonly retainLateListeners = false,
  ) {}

  subscribe(listener: (event: DesktopAgentBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return this.retainLateListeners ? () => {} : () => this.listeners.delete(listener);
  }

  getHarnessState(): DesktopHarnessState {
    return structuredClone(this.state);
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

  publishPlan(text: string): void {
    this.state = harness({ steps: [{ text, status: "pending" }] });
    this.publish({ eventType: "harness.state", payload: this.getHarnessState() });
  }

  publishApprovalPending(approvalId: string): void {
    this.publish({
      eventType: "approval.pending",
      payload: { approvalId, summary: "Run simulated scan", sessionScopedAlwaysAllow: true },
    });
  }

  publishApprovalResolved(approvalId: string): void {
    this.publish({ eventType: "approval.resolved", payload: { approvalId, decision: "allowed" } });
  }

  private publish(event: DesktopAgentBridgeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

interface ResilienceFixture {
  root: string;
  tutorialPath: string;
  stationRegistryPath: string;
  observability: { snapshot: DesktopLiveObservabilitySnapshot };
  makeAdapter(options?: { retainLateListeners?: boolean }): {
    adapter: DesktopAdapter;
    bridges: ResilienceBridge[];
    events: DesktopEvent[];
    createAgentBridge: ReturnType<typeof vi.fn>;
  };
}

function resilienceFixture(): ResilienceFixture {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-tutorial-resilience-")));
  cleanupRoots.push(root);
  const tutorialPath = join(root, "QDevBot Tutorial");
  const stationRegistryPath = join(root, "station-library");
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
    observability,
    makeAdapter(options = {}) {
      const bridges: ResilienceBridge[] = [];
      const events: DesktopEvent[] = [];
      const sharedInstrMcpAdapter = { isConnected: () => true } as unknown as InstrMCPAdapter;
      const createAgentBridge = vi.fn(async (agentOptions?: { resumeSession?: string; cwd?: string }) => {
        const sessionRef = agentOptions?.resumeSession ? undefined : join(root, `agent-${bridges.length}.jsonl`);
        if (sessionRef) {
          writeFileSync(sessionRef, `${JSON.stringify({
            type: "session",
            version: 3,
            id: `pi-session-${bridges.length}`,
            timestamp: "2026-07-29T00:00:00.000Z",
            cwd: agentOptions?.cwd ?? tutorialPath,
          })}\n`);
        }
        const bridge = new ResilienceBridge(
          sessionRef,
          options.retainLateListeners ?? false,
        );
        bridges.push(bridge);
        return bridge;
      });
      const adapter = new DesktopAdapter({
        createAgentBridge,
        emitEvent: (event) => events.push(event),
        configService: new DesktopConfigService(join(root, "config")),
        stationRegistry: new DesktopStationRegistry(stationRegistryPath),
        recentProjects: new DesktopRecentProjects(join(root, "recent-projects.json")),
        createRuntimeDriver: () => ({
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
          getAgentInstrMcpAdapter: vi.fn(() => sharedInstrMcpAdapter),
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
          verifySafetyState: vi.fn(async () => ({ safe: true, failedInstruments: [], readbacks: { "demo_gate.dac1": 0 } })),
          readLiveObservability: vi.fn(async () => structuredClone(observability.snapshot)),
        } satisfies DesktopRuntimeDriver),
      });
      adapters.add(adapter);
      return { adapter, bridges, events, createAgentBridge };
    },
  };
}

async function createTutorial(adapter: DesktopAdapter, path: string) {
  return responsePayload<{
    project: { projectId: string };
    experiment: { experimentId: string };
    journey: DesktopTutorialJourneyState;
  }>(await adapter.handle(request("tutorial.create", { path })));
}

async function tutorialStatus(adapter: DesktopAdapter, projectId: string): Promise<DesktopTutorialJourneyState> {
  return responsePayload<{ journey: DesktopTutorialJourneyState }>(
    await adapter.handle(request("tutorial.status", { projectId })),
  ).journey;
}

async function waitForPhase(
  adapter: DesktopAdapter,
  projectId: string,
  phase: DesktopTutorialJourneyState["phase"],
): Promise<DesktopTutorialJourneyState> {
  let result!: DesktopTutorialJourneyState;
  await vi.waitFor(async () => {
    result = await tutorialStatus(adapter, projectId);
    expect(result.phase).toBe(phase);
  }, { timeout: 4_000, interval: 25 });
  return result;
}

function snapshotTree(root: string): string[] {
  const result: string[] = [];
  const visit = (relativePath: string): void => {
    const absolutePath = relativePath ? join(root, relativePath) : root;
    const stats = lstatSync(absolutePath);
    const mode = stats.mode & 0o777;
    if (stats.isSymbolicLink()) {
      result.push(`link:${relativePath}:${mode}:${readlinkSync(absolutePath)}`);
      return;
    }
    if (stats.isDirectory()) {
      result.push(`dir:${relativePath}:${mode}`);
      for (const name of readdirSync(absolutePath).sort()) visit(relativePath ? join(relativePath, name) : name);
      return;
    }
    result.push(`file:${relativePath}:${mode}:${createHash("sha256").update(readFileSync(absolutePath)).digest("hex")}`);
  };
  visit("");
  return result;
}

async function startTutorialControl(adapter: DesktopAdapter, created: Awaited<ReturnType<typeof createTutorial>>) {
  const started = responsePayload<{ session: { sessionId: string } }>(await adapter.handle(request("experiment.start", {
    projectId: created.project.projectId,
    experimentId: created.experiment.experimentId,
    kernelMode: "control",
    model: "openai/gpt-5.6-terra",
    thinkingLevel: "xhigh",
  })));
  responsePayload(await adapter.handle(request("tutorial.prompt", {
    projectId: created.project.projectId,
    tutorialId: created.journey.tutorialId,
  }, started.session.sessionId)));
  return started;
}

function advanceToRecordedResult(
  projectPath: string,
  created: Awaited<ReturnType<typeof createTutorial>>,
  sessionId: string,
): void {
  const service = new DesktopTutorialJourneyService(projectPath);
  const correlation = {
    projectId: created.project.projectId,
    experimentId: created.experiment.experimentId,
    sessionId,
  };
  service.observe({ ...correlation, type: "plan-observed", planSha256: "b".repeat(64) });
  service.observe({
    ...correlation,
    type: "approval-pending",
    approvalId: "approval-1",
    actionId: "c".repeat(64),
    operation: "execute_cell",
    toolName: "notebook_execute_active_cell",
    detailsSha256: "d".repeat(64),
  });
  service.observe({
    ...correlation,
    type: "approval-resolved",
    approvalId: "approval-1",
    actionId: "c".repeat(64),
    decision: "allowed",
  });
  service.observe({ ...correlation, type: "measurement", measurementId: created.journey.expectedMeasurementId, status: "running" });
  service.observe({ ...correlation, type: "measurement", measurementId: created.journey.expectedMeasurementId, status: "completed" });
  service.observe({
    ...correlation,
    type: "output-recorded",
    measurementId: created.journey.expectedMeasurementId,
    outputId: "output-1",
    relativePath: created.journey.expectedOutputPath,
    contentSha256: "a".repeat(64),
    provenanceId: "provenance-1",
  });
  service.observe({
    ...correlation,
    type: "notebook-recorded",
    relativePath: created.journey.notebookPath,
    contentSha256: "9".repeat(64),
    executedCodeCells: 1,
    outputCount: 1,
    errorOutputCount: 0,
    tutorialRunIds: [created.journey.runId],
  });
}

describe("DesktopAdapter Tutorial fail-closed resilience", () => {
  it("rejects a non-empty uninitialized Tutorial directory without changing the directory tree", async () => {
    const fixture = resilienceFixture();
    const { adapter } = fixture.makeAdapter();
    writeFileSync(join(fixture.root, "parent-sentinel.txt"), "parent must remain unchanged\n");
    mkdirSync(fixture.tutorialPath);
    writeFileSync(join(fixture.tutorialPath, "existing-data.txt"), "must not be adopted or changed\n");
    const before = snapshotTree(fixture.root);

    const response = await adapter.handle(request("tutorial.create", { path: fixture.tutorialPath }));

    expect(response).toMatchObject({ ok: false, error: { message: expect.stringMatching(/empty|dedicated|existing/i) } });
    expect(snapshotTree(fixture.root)).toEqual(before);
  });

  it("rejects a symlink Tutorial root without changing the link target or parent tree", async () => {
    const fixture = resilienceFixture();
    const { adapter } = fixture.makeAdapter();
    const target = join(fixture.root, "real-target");
    mkdirSync(target);
    writeFileSync(join(target, "sentinel.txt"), "target must remain unchanged\n");
    if (!symlinksAllowed(fixture.root)) {
      expectSymlinkPlantingRefused(target, fixture.tutorialPath);
      return;
    }
    symlinkSync(target, fixture.tutorialPath, "dir");
    const before = snapshotTree(fixture.root);

    const response = await adapter.handle(request("tutorial.create", { path: fixture.tutorialPath }));

    expect(response).toMatchObject({ ok: false, error: { message: expect.stringMatching(/symbolic|symlink|ordinary directory/i) } });
    expect(snapshotTree(fixture.root)).toEqual(before);
  });

  it.each([
    ["missing", undefined],
    ["non-exact alias", "alias"],
  ])("rejects %s Project-path deletion confirmation without moving the Tutorial", async (_label, confirmation) => {
    const fixture = resilienceFixture();
    const { adapter } = fixture.makeAdapter();
    const created = await createTutorial(adapter, fixture.tutorialPath);
    const confirmProjectPath = confirmation === "alias"
      ? `${dirname(fixture.tutorialPath)}/./${basename(fixture.tutorialPath)}`
      : undefined;

    const response = await adapter.handle(request("tutorial.delete", {
      projectId: created.project.projectId,
      tutorialId: created.journey.tutorialId,
      confirmDelete: true,
      ...(confirmProjectPath === undefined ? {} : { confirmProjectPath }),
    } as DesktopRequest<"tutorial.delete">["payload"]));

    expect(response).toMatchObject({ ok: false, error: { message: expect.stringMatching(/exact|directory|path|confirmation/i) } });
    expect(existsSync(fixture.tutorialPath)).toBe(true);
  });

  it.each(["starting", "running"] as const)(
    "rejects deletion when durable Project metadata contains a %s Session",
    async (status) => {
      const fixture = resilienceFixture();
      const firstHost = fixture.makeAdapter();
      const created = await createTutorial(firstHost.adapter, fixture.tutorialPath);
      await firstHost.adapter.dispose();
      adapters.delete(firstHost.adapter);
      const project = DesktopProjectStore.open(fixture.tutorialPath);
      const persisted = project.createSession({
        experimentId: created.experiment.experimentId,
        kernelMode: "control",
        model: "openai/gpt-5.6-terra",
      });
      if (status === "running") project.updateSession(persisted.sessionId, { status: "running" });
      const restartedHost = fixture.makeAdapter();
      responsePayload(await restartedHost.adapter.handle(request("project.open", { path: fixture.tutorialPath })));

      const response = await restartedHost.adapter.handle(request("tutorial.delete", {
        projectId: created.project.projectId,
        tutorialId: created.journey.tutorialId,
        confirmDelete: true,
        confirmProjectPath: fixture.tutorialPath,
      }));

      expect(response).toMatchObject({ ok: false, error: { message: expect.stringMatching(/persisted|active|running|stop|reconcile/i) } });
      expect(existsSync(fixture.tutorialPath)).toBe(true);
      expect(DesktopProjectStore.open(fixture.tutorialPath).getProject().experiments[0]!.sessions)
        .toContainEqual(expect.objectContaining({ sessionId: persisted.sessionId, status }));
    },
  );

  it("reconciles a stale persisted Tutorial Session before resume so a stopped replacement can be deleted", async () => {
    const fixture = resilienceFixture();
    const firstHost = fixture.makeAdapter();
    const created = await createTutorial(firstHost.adapter, fixture.tutorialPath);
    const started = await startTutorialControl(firstHost.adapter, created);
    const staleSessionId = started.session.sessionId;
    const staleSessionRef = firstHost.bridges[0]!.sessionRef;
    await firstHost.adapter.dispose();
    adapters.delete(firstHost.adapter);
    // Model an unclean supervisor exit: the durable Project still says this
    // exact Tutorial segment was running, but a fresh supervisor has no live
    // binding for it. The Station snapshot and Journey lineage are genuine
    // products of the first control start rather than test-invented state.
    const metadataPath = join(fixture.tutorialPath, ".qdevbot", "project.json");
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as {
      experiments: Array<{ sessions: Array<{ sessionId: string; status: string; endedAt?: string }> }>;
    };
    const staleMetadata = metadata.experiments[0]!.sessions.find((session) => session.sessionId === staleSessionId)!;
    staleMetadata.status = "running";
    delete staleMetadata.endedAt;
    writeFileSync(metadataPath, `${JSON.stringify(metadata, null, 2)}\n`, { mode: 0o600 });

    const restartedHost = fixture.makeAdapter();
    responsePayload(await restartedHost.adapter.handle(request("project.open", { path: fixture.tutorialPath })));
    const resumed = responsePayload<{ session: { sessionId: string } }>(await restartedHost.adapter.handle(request("session.resume", {
      sessionRef: staleSessionRef!,
      sourceSessionId: staleSessionId,
      projectPath: fixture.tutorialPath,
      experimentId: created.experiment.experimentId,
    })));

    let sessions = DesktopProjectStore.open(fixture.tutorialPath).getProject().experiments[0]!.sessions;
    expect(sessions).toContainEqual(expect.objectContaining({
      sessionId: staleSessionId,
      status: "interrupted",
      endedAt: expect.any(String),
    }));
    expect(sessions).toContainEqual(expect.objectContaining({
      sessionId: resumed.session.sessionId,
      status: "running",
    }));

    responsePayload(await restartedHost.adapter.handle(request("experiment.stop", {
      projectId: created.project.projectId,
      experimentId: created.experiment.experimentId,
    }, resumed.session.sessionId)));
    const removed = responsePayload<{ deleted: boolean; recoveryPath: string }>(await restartedHost.adapter.handle(request("tutorial.delete", {
      projectId: created.project.projectId,
      tutorialId: created.journey.tutorialId,
      confirmDelete: true,
      confirmProjectPath: fixture.tutorialPath,
    })));

    expect(removed.deleted).toBe(true);
    expect(existsSync(fixture.tutorialPath)).toBe(false);
    expect(existsSync(removed.recoveryPath)).toBe(true);
  });

  it("accepts approval progress only from the lifecycle consent journal, never Agent bridge events", async () => {
    const fixture = resilienceFixture();
    const { adapter, bridges, events } = fixture.makeAdapter();
    const created = await createTutorial(adapter, fixture.tutorialPath);
    await startTutorialControl(adapter, created);
    const bridge = bridges[0]!;
    bridge.publishPlan("Plan the simulated scan");
    const planned = await tutorialStatus(adapter, created.project.projectId);
    const warnings = events.filter((event) => event.eventType === "notification").map((event) => event.payload);
    expect(planned.phase, JSON.stringify(warnings)).toBe("plan-observed");

    bridge.publishApprovalPending("agent-approval");
    bridge.publishApprovalResolved("agent-approval");
    expect((await tutorialStatus(adapter, created.project.projectId)).phase).toBe("plan-observed");

    const pending = {
      eventId: "journal-approval:pending",
      approvalId: "journal-approval",
      actionId: "e".repeat(64),
      phase: "pending" as const,
      operation: "execute_cell",
      toolName: "notebook_execute_active_cell",
      detailsSha256: "f".repeat(64),
      occurredAt: new Date().toISOString(),
    };
    fixture.observability.snapshot = {
      checkedAt: new Date().toISOString(),
      readings: [],
      measurements: [],
      outputs: [],
      consentEvents: [pending],
    };
    expect(await waitForPhase(adapter, created.project.projectId, "approval-pending"))
      .toMatchObject({ approvalId: "journal-approval" });

    bridge.publishApprovalResolved("journal-approval");
    expect((await tutorialStatus(adapter, created.project.projectId)).phase).toBe("approval-pending");
    fixture.observability.snapshot = {
      ...fixture.observability.snapshot,
      checkedAt: new Date().toISOString(),
      consentEvents: [pending, {
        eventId: "journal-approval:resolved",
        approvalId: "journal-approval",
        actionId: "e".repeat(64),
        phase: "resolved",
        decision: "allowed",
        occurredAt: new Date().toISOString(),
      }],
    };
    expect((await waitForPhase(adapter, created.project.projectId, "approval-resolved")).phase)
      .toBe("approval-resolved");
  });

  it.each(["create", "continue"] as const)(
    "keeps Tutorial recovery-required when recovered Agent %s fails and advances only after a successful retry",
    async (failurePoint) => {
      const fixture = resilienceFixture();
      const { adapter, bridges, createAgentBridge } = fixture.makeAdapter();
      const created = await createTutorial(adapter, fixture.tutorialPath);
      const started = await startTutorialControl(adapter, created);
      advanceToRecordedResult(fixture.tutorialPath, created, started.session.sessionId);
      responsePayload(await adapter.handle(request("tutorial.recovery.demonstrate", {
        projectId: created.project.projectId,
        tutorialId: created.journey.tutorialId,
      }, started.session.sessionId)));
      expect((await tutorialStatus(adapter, created.project.projectId)).phase).toBe("recovery-required");

      if (failurePoint === "create") {
        createAgentBridge.mockRejectedValueOnce(new Error("recovered Agent creation failed"));
      } else {
        const failingBridge = new ResilienceBridge(join(fixture.root, "failing-resume.jsonl"));
        failingBridge.continueAfterResume.mockRejectedValueOnce(new Error("recovered Agent continuation failed"));
        bridges.push(failingBridge);
        createAgentBridge.mockResolvedValueOnce(failingBridge);
      }
      const failed = await adapter.handle(request("runtime.recover", {
        projectId: created.project.projectId,
        experimentId: created.experiment.experimentId,
        component: "tutorial-simulator",
      }, started.session.sessionId));
      expect(failed).toMatchObject({ ok: false, error: { message: expect.stringMatching(/Agent (creation|continuation) failed/i) } });
      expect((await tutorialStatus(adapter, created.project.projectId)).phase).toBe("recovery-required");

      responsePayload(await adapter.handle(request("runtime.recover", {
        projectId: created.project.projectId,
        experimentId: created.experiment.experimentId,
        component: "tutorial-simulator",
      }, started.session.sessionId)));
      expect((await tutorialStatus(adapter, created.project.projectId)).phase).toBe("recovered");
    },
  );

  it("moves an unfinished Tutorial to the successfully resumed segment and rejects late old-Session evidence", async () => {
    const fixture = resilienceFixture();
    const { adapter, bridges } = fixture.makeAdapter({ retainLateListeners: true });
    const created = await createTutorial(adapter, fixture.tutorialPath);
    const started = await startTutorialControl(adapter, created);
    const oldSessionId = started.session.sessionId;
    const oldBridge = bridges[0]!;
    responsePayload(await adapter.handle(request("experiment.stop", {
      projectId: created.project.projectId,
      experimentId: created.experiment.experimentId,
    }, oldSessionId)));

    const resumed = responsePayload<{ session: { sessionId: string } }>(await adapter.handle(request("session.resume", {
      sessionRef: oldBridge.sessionRef!,
      sourceSessionId: oldSessionId,
      projectPath: fixture.tutorialPath,
      experimentId: created.experiment.experimentId,
    })));
    const newSessionId = resumed.session.sessionId;
    expect(newSessionId).not.toBe(oldSessionId);
    expect(await tutorialStatus(adapter, created.project.projectId)).toMatchObject({
      phase: "control-ready",
      sessionId: newSessionId,
      sessionLineage: [oldSessionId, newSessionId],
    });

    oldBridge.publishPlan("late plan from disposed old segment");
    expect((await tutorialStatus(adapter, created.project.projectId)).phase).toBe("control-ready");
    bridges.at(-1)!.publishPlan("plan from resumed segment");
    expect(await tutorialStatus(adapter, created.project.projectId)).toMatchObject({
      phase: "plan-observed",
      sessionId: newSessionId,
      sessionLineage: [oldSessionId, newSessionId],
    });

    responsePayload(await adapter.handle(request("experiment.stop", {
      projectId: created.project.projectId,
      experimentId: created.experiment.experimentId,
    }, newSessionId)));
    const rejectedOldSegment = await adapter.handle(request("session.resume", {
      sessionRef: oldBridge.sessionRef!,
      sourceSessionId: oldSessionId,
      projectPath: fixture.tutorialPath,
      experimentId: created.experiment.experimentId,
    }));
    expect(rejectedOldSegment).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/current Tutorial Session/i) },
    });

    const resumedAgain = responsePayload<{ session: { sessionId: string } }>(await adapter.handle(request("session.resume", {
      sessionRef: oldBridge.sessionRef!,
      sourceSessionId: newSessionId,
      projectPath: fixture.tutorialPath,
      experimentId: created.experiment.experimentId,
    })));
    expect(await tutorialStatus(adapter, created.project.projectId)).toMatchObject({
      phase: "plan-observed",
      sessionId: resumedAgain.session.sessionId,
      sessionLineage: [oldSessionId, newSessionId, resumedAgain.session.sessionId],
    });
  });

  it("lets a completed Tutorial Project continue any preserved Session as an ordinary new segment", async () => {
    const fixture = resilienceFixture();
    const { adapter, bridges } = fixture.makeAdapter();
    const created = await createTutorial(adapter, fixture.tutorialPath);
    const started = await startTutorialControl(adapter, created);
    const sourceSessionId = started.session.sessionId;
    const sourceSessionRef = bridges[0]!.sessionRef!;
    advanceToRecordedResult(fixture.tutorialPath, created, sourceSessionId);

    responsePayload(await adapter.handle(request("tutorial.recovery.demonstrate", {
      projectId: created.project.projectId,
      tutorialId: created.journey.tutorialId,
    }, sourceSessionId)));
    responsePayload(await adapter.handle(request("runtime.recover", {
      projectId: created.project.projectId,
      experimentId: created.experiment.experimentId,
      component: "tutorial-simulator",
    }, sourceSessionId)));
    responsePayload(await adapter.handle(request("experiment.stop", {
      projectId: created.project.projectId,
      experimentId: created.experiment.experimentId,
    }, sourceSessionId)));
    expect((await tutorialStatus(adapter, created.project.projectId)).phase).toBe("completed");

    const resumed = responsePayload<{ session: { sessionId: string; status: string } }>(
      await adapter.handle(request("session.resume", {
        sessionRef: sourceSessionRef,
        sourceSessionId,
        projectPath: fixture.tutorialPath,
        experimentId: created.experiment.experimentId,
      })),
    );

    expect(resumed.session).toMatchObject({ status: "running" });
    expect(resumed.session.sessionId).not.toBe(sourceSessionId);
    expect((await tutorialStatus(adapter, created.project.projectId)).phase).toBe("completed");
  });
});
