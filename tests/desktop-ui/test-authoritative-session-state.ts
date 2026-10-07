import { describe, expect, it, vi } from "vitest";
import type { DesktopRequest, DesktopResponse } from "../../src/desktop/contract";
import { DesktopStore } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import {
  fixtureHarnessState,
  fixtureProject,
  fixtureRuntime,
} from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function viewResponse(request: DesktopRequest, sessionId: string, text: string): DesktopResponse {
  return {
    schemaVersion: "1.0.0",
    requestId: request.requestId,
    sessionId,
    ok: true,
    payload: {
      sessionId,
      truncated: false,
      harness: fixtureHarnessState(),
      items: [
        {
          kind: "assistant",
          id: `${sessionId}-message-1`,
          text,
          timestamp: "2026-07-29T00:00:00.000Z",
        },
      ],
    },
  } as DesktopResponse;
}

function setup() {
  const project = fixtureProject();
  const experiment = project.experiments[0]!;
  const first = experiment.sessions.find((session) => session.sessionId === "desk-session-08")!;
  const second = experiment.sessions.find((session) => session.sessionId === "desk-session-07")!;
  const transport = new MockTransport({ latency: 0 });
  transport.setAuthoritativeState({
    project,
    runtime: fixtureRuntime(),
    selection: { experimentId: experiment.experimentId, sessionId: first.sessionId },
    harness: fixtureHarnessState(),
    safety: { safetyLock: false },
  });
  const original = transport.request.bind(transport);
  const pending = new Map<string, Array<ReturnType<typeof deferred<DesktopResponse>>>>();
  vi.spyOn(transport, "request").mockImplementation((request) => {
    if (request.method !== "session.view.get") return original(request);
    const sessionId = (request.payload as { sessionId: string }).sessionId;
    const queue = pending.get(sessionId) ?? [];
    const next = queue.shift();
    pending.set(sessionId, queue);
    return next?.promise ?? Promise.resolve(viewResponse(request, sessionId, `${sessionId} history`));
  });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  const enqueueView = (sessionId: string) => {
    const next = deferred<DesktopResponse>();
    pending.set(sessionId, [...(pending.get(sessionId) ?? []), next]);
    return next;
  };
  return { project, experiment, first, second, transport, client, store, enqueueView };
}

describe("authoritative per-Session view projection", () => {
  it("keeps live events and Agent actions bound to the visibly selected Session after routing drift", async () => {
    const { experiment, first, second, transport, client, store } = setup();
    await store.bootstrap();
    await vi.waitFor(() => expect(store.getState().viewBySession[first.sessionId]?.hydrated).toBe(true));
    client.setSessionContext(second.sessionId);

    transport.emitForSession("agent.tool.started", {
      toolCallId: "visible-tool",
      name: "instrmcp",
      input: { tool: "qcodes_instrument_info" },
    }, { experimentId: experiment.experimentId, sessionId: first.sessionId });

    expect(store.getState().stream.find((item) => item.kind === "tool")).toMatchObject({
      toolCallId: "visible-tool",
      status: "running",
    });
    await store.sendPrompt("continue the visible experiment");
    const prompt = vi.mocked(transport.request).mock.calls
      .map(([request]) => request)
      .findLast((request) => request.method === "prompt");
    expect(prompt?.sessionId).toBe(first.sessionId);
  });

  it("rehydrates an active failed InstrMCP runtime into an explicit recovery action", async () => {
    const project = fixtureProject();
    const experiment = project.experiments[0]!;
    const session = experiment.sessions.find((candidate) => candidate.status === "running")!;
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({
      project,
      runtime: {
        ...fixtureRuntime(),
        instrMcp: "failed",
        controlExperimentId: experiment.experimentId,
        controlSessionId: session.sessionId,
      },
      selection: { experimentId: experiment.experimentId, sessionId: session.sessionId },
      harness: fixtureHarnessState(),
      safety: { safetyLock: false },
    });
    const requestSpy = vi.spyOn(transport, "request");
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });

    await store.bootstrap();

    expect(store.getState().recoveryNotice).toEqual({
      component: "InstrMCP",
      summary: "The restored control Session has a failed InstrMCP connection.",
      recoverable: true,
      experimentId: experiment.experimentId,
      sessionId: session.sessionId,
      recovering: false,
    });
    await store.recoverRuntime();
    expect(requestSpy.mock.calls.find(([request]) => request.method === "runtime.recover")?.[0].payload)
      .toMatchObject({ experimentId: experiment.experimentId, component: "InstrMCP" });
    expect(store.getState().recoveryNotice).toBeNull();
  });

  it("does not claim control when the saved default model has no configured provider", async () => {
    const project = fixtureProject();
    const experiment = project.experiments[0]!;
    const transport = new MockTransport({ latency: 0, models: [] });
    transport.setAuthoritativeState({
      project,
      runtime: {
        projectServer: "stopped",
        agent: "stopped",
        kernel: "stopped",
        instrMcp: "disconnected",
        safetyLock: false,
      },
      selection: { experimentId: experiment.experimentId, sessionId: null },
      harness: null,
      safety: null,
    });
    const original = transport.request.bind(transport);
    const requestSpy = vi.spyOn(transport, "request").mockImplementation((request) => {
      if (request.method === "config.get") {
        return Promise.resolve({
          schemaVersion: "1.0.0",
          requestId: request.requestId,
          sessionId: null,
          ok: true,
          payload: {
            configuredProviders: [],
            defaultModel: "anthropic/claude-sonnet-4-5",
            thinkingLevel: "medium",
            environment: { kind: "managed", path: "/tmp/qdevbot-runtime" },
          },
        } as DesktopResponse);
      }
      return original(request);
    });
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    await store.bootstrap();
    requestSpy.mockClear();

    expect(await store.startExperiment(experiment, "control")).toBe(false);
    expect(requestSpy.mock.calls.some(([request]) => request.method === "experiment.start")).toBe(false);
    expect(store.getState().screen).toBe("settings");
    expect(store.getState().runtime?.controlExperimentId).toBeUndefined();
    expect(store.getState().toasts.at(-1)).toMatchObject({
      severity: "warning",
      title: "Model setup required",
    });
  });

  it("queues cold deep links until restore, resolves exact entities, and fails closed to a branded safe state", async () => {
    const { project, experiment, first, second, transport, store } = setup();
    store.applyDeepLink({ projectId: project.projectId, experimentId: experiment.experimentId, sessionId: second.sessionId });
    await store.bootstrap();
    await vi.waitFor(() => expect(store.getState().selection.sessionId).toBe(second.sessionId));
    expect(store.getState().deepLinkSafeState).toBeNull();

    store.applyDeepLink({ safeState: "invalid-link" });
    expect(store.getState()).toMatchObject({ deepLinkSafeState: "invalid-link", screen: "welcome" });
    expect(store.getState().selection.sessionId).toBe(second.sessionId);

    const requestSpy = vi.spyOn(transport, "request");
    store.applyDeepLink({ projectId: project.projectId, experimentId: experiment.experimentId, sessionId: first.sessionId });
    expect(store.getState()).toMatchObject({ deepLinkSafeState: null, screen: "workspace" });
    expect(store.getState().selection.sessionId).toBe(first.sessionId);
    await vi.waitFor(() => {
      expect(requestSpy.mock.calls.some(([request]) =>
        request.method === "tutorial.status" &&
        (request.payload as { projectId: string }).projectId === project.projectId,
      )).toBe(true);
    });

    store.applyDeepLink({ projectId: project.projectId, experimentId: "missing-experiment", sessionId: "missing-session" });
    expect(store.getState()).toMatchObject({ deepLinkSafeState: "not-found", screen: "welcome" });
    expect(store.getState().selection.sessionId).toBe(first.sessionId);
  });

  it("keeps A/B hydration and live events isolated when responses arrive out of order", async () => {
    const { experiment, first, second, transport, client, store, enqueueView } = setup();
    const firstHydrate = enqueueView(first.sessionId);
    await store.bootstrap();
    expect(client.sessionId).toBe(first.sessionId);

    const secondHydrate = enqueueView(second.sessionId);
    store.selectSession(experiment, second);
    transport.emitForSession("agent.message.delta", { text: "B live" }, {
      experimentId: experiment.experimentId,
      sessionId: second.sessionId,
    });
    secondHydrate.resolve(viewResponse({ requestId: "b" } as DesktopRequest, second.sessionId, "B history"));
    await secondHydrate.promise;
    await vi.waitFor(() => expect(store.getState().stream.map((item) => item.kind === "tool" ? item.name : item.text).join(" ")).toContain("B live"));

    transport.emitForSession("agent.message.delta", { text: "A live" }, {
      experimentId: experiment.experimentId,
      sessionId: first.sessionId,
    });
    firstHydrate.resolve(viewResponse({ requestId: "a" } as DesktopRequest, first.sessionId, "A history"));
    await firstHydrate.promise;
    await vi.waitFor(() => expect(store.getState().viewBySession[first.sessionId]?.stream.map((item) => item.kind === "tool" ? item.name : item.text).join(" ")).toContain("A live"));
    expect(store.getState().selection.sessionId).toBe(second.sessionId);
    expect(store.getState().stream.map((item) => item.kind === "tool" ? item.name : item.text).join(" ")).not.toContain("A live");

    store.selectSession(experiment, first);
    await vi.waitFor(() => expect(store.getState().stream.map((item) => item.kind === "tool" ? item.name : item.text).join(" ")).toContain("A live"));
    expect(client.sessionId).toBe(first.sessionId);
  });

  it("preserves same-item deltas and lets /clear win over an older hydration", async () => {
    const { experiment, first, transport, store, enqueueView } = setup();
    await store.bootstrap();
    await vi.waitFor(() => expect(store.getState().viewBySession[first.sessionId]?.hydrated).toBe(true));

    const deltaHydrate = enqueueView(first.sessionId);
    const deltaPromise = store.hydrateSessionView(experiment, first);
    transport.emitForSession("agent.message.delta", { text: " plus live" }, {
      experimentId: experiment.experimentId,
      sessionId: first.sessionId,
    });
    deltaHydrate.resolve(viewResponse({ requestId: "delta" } as DesktopRequest, first.sessionId, `${first.sessionId} history`));
    await deltaPromise;
    expect(store.getState().stream.map((item) => item.kind === "tool" ? item.name : item.text).join(" ")).toContain("plus live");

    const clearHydrate = enqueueView(first.sessionId);
    const clearPromise = store.hydrateSessionView(experiment, first);
    transport.emitForSession("agent.view.clear", {}, {
      experimentId: experiment.experimentId,
      sessionId: first.sessionId,
    });
    clearHydrate.resolve(viewResponse({ requestId: "clear" } as DesktopRequest, first.sessionId, "must not return"));
    await clearPromise;
    expect(store.getState().stream).toEqual([]);
  });

  it("restores authoritative final text when the provider emits no visible text delta", async () => {
    const { experiment, first, transport, store } = setup();
    await store.bootstrap();
    await vi.waitFor(() => expect(store.getState().viewBySession[first.sessionId]?.hydrated).toBe(true));

    transport.emitForSession("agent.turn.started", {}, {
      experimentId: experiment.experimentId,
      sessionId: first.sessionId,
    });
    transport.emitForSession("agent.turn.completed", { finalText: "authoritative final answer" }, {
      experimentId: experiment.experimentId,
      sessionId: first.sessionId,
    });
    transport.emitForSession("agent.turn.completed", { finalText: "authoritative final answer" }, {
      experimentId: experiment.experimentId,
      sessionId: first.sessionId,
    });

    expect(store.getState().turnActive).toBe(false);
    expect(store.getState().stream.filter((item) => (
      item.kind === "assistant" && item.text === "authoritative final answer"
    ))).toHaveLength(1);
  });

  it("restores background tool/error/approval state, including pending before harness", async () => {
    const { experiment, first, second, transport, store } = setup();
    await store.bootstrap();
    await vi.waitFor(() => expect(store.getState().viewBySession[first.sessionId]?.hydrated).toBe(true));

    transport.emitForSession("approval.pending", {
      approvalId: "approval-b",
      summary: "Confirm B operation",
      sessionScopedAlwaysAllow: false,
    }, { experimentId: experiment.experimentId, sessionId: second.sessionId });
    transport.emitForSession("harness.state", fixtureHarnessState(), {
      experimentId: experiment.experimentId,
      sessionId: second.sessionId,
    });
    transport.emitForSession("agent.tool.started", {
      toolCallId: "tool-b",
      name: "analyze_data",
      input: { path: "b.csv" },
    }, { experimentId: experiment.experimentId, sessionId: second.sessionId });
    transport.emitForSession("agent.tool.updated", {
      toolCallId: "tool-b",
      partialResult: { rows: 10 },
    }, { experimentId: experiment.experimentId, sessionId: second.sessionId });
    transport.emitForSession("agent.tool.completed", {
      toolCallId: "tool-b",
      name: "analyze_data",
      output: { rows: 20 },
      isError: false,
    }, { experimentId: experiment.experimentId, sessionId: second.sessionId });
    transport.emitForSession("agent.error", { message: "B failed after tool", recoverable: true }, {
      experimentId: experiment.experimentId,
      sessionId: second.sessionId,
    });

    expect(store.getState().selection.sessionId).toBe(first.sessionId);
    expect(store.getState().agentError).not.toBe("B failed after tool");
    store.selectSession(experiment, second);
    await vi.waitFor(() => expect(store.getState().viewBySession[second.sessionId]?.hydrated).toBe(true));
    expect(store.getState().approval).toMatchObject({ pending: true, approvalId: "approval-b" });
    expect(store.getState().harness?.approval).toMatchObject({ pending: true, approvalId: "approval-b" });
    expect(store.getState().agentError).toBe("B failed after tool");
    expect(store.getState().stream.find((item) => item.kind === "tool")).toMatchObject({
      status: "done",
      partialResult: { rows: 10 },
      output: { rows: 20 },
    });
  });
});

describe("authoritative Experiment observability projection", () => {
  it("isolates identical measurement IDs by Experiment and accepts readings only from the control owner", async () => {
    const project = fixtureProject();
    const first = project.experiments[0]!;
    const second = project.experiments[1]!;
    const controlSession = first.sessions.find((session) => session.status === "running")!;
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({
      project,
      runtime: fixtureRuntime(),
      selection: { experimentId: first.experimentId, sessionId: controlSession.sessionId },
      harness: fixtureHarnessState(),
      safety: { safetyLock: false },
    });
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    await store.bootstrap();

    transport.emitForSession("measurement.progress", {
      measurementId: "shared-sweep",
      completed: 1,
      total: 10,
      status: "running",
    }, { experimentId: first.experimentId, sessionId: controlSession.sessionId });
    transport.emitForSession("instrument.readings", {
      checkedAt: "2026-07-29T01:00:00.000Z",
      readings: [{ instrumentId: "gate", values: { voltage: 1 } }],
    }, { experimentId: first.experimentId, sessionId: controlSession.sessionId });
    expect(store.getState().measurements["shared-sweep"]?.progress?.completed).toBe(1);
    expect(store.getState().instruments.byId.gate?.values.voltage).toBe(1);
    await store.stopExperiment(first.experimentId);
    expect(await store.startExperiment(second, "control", "openai/gpt-5.6-terra")).toBe(true);
    const startedSecond = store.getState().project!.experiments[1]!;
    const secondControl = startedSecond.sessions.at(-1)!;
    // Control readiness arrives via the consent-frontend attestation events,
    // never in the start response — wait for the new owner before emitting.
    await vi.waitFor(() => expect(store.getState().runtime?.controlSessionId).toBe(secondControl.sessionId));
    expect(store.getState().instruments.byId.gate).toBeUndefined();
    transport.emitForSession("measurement.progress", {
      measurementId: "shared-sweep",
      completed: 7,
      total: 10,
      status: "running",
    }, { experimentId: second.experimentId, sessionId: secondControl.sessionId });
    transport.emitForSession("instrument.readings", {
      checkedAt: "2026-07-29T01:00:01.000Z",
      readings: [{ instrumentId: "gate", values: { voltage: 2 } }],
    }, { experimentId: second.experimentId, sessionId: secondControl.sessionId });
    expect(store.getState().measurements["shared-sweep"]?.progress?.completed).toBe(7);
    expect(store.getState().instruments.byId.gate?.values.voltage).toBe(2);
    await store.stopExperiment(second.experimentId);
    expect(await store.startExperiment(startedSecond, "control", "openai/gpt-5.6-terra")).toBe(true);
    expect(store.getState().instruments.byId.gate).toBeUndefined();
    store.selectExperiment(first);
    expect(store.getState().measurements["shared-sweep"]?.progress?.completed).toBe(1);
  });

  it("ignores late Dashboard and Notebook responses after an Experiment switch", async () => {
    const { project, experiment: first, transport, store } = setup();
    const second = project.experiments[1]!;
    await store.bootstrap();
    await vi.waitFor(() => expect(store.getState().notebookLoading).toBe(false));

    const original = vi.mocked(transport.request).getMockImplementation()!;
    const pending = new Map<string, { request: DesktopRequest; response: ReturnType<typeof deferred<DesktopResponse>> }>();
    vi.mocked(transport.request).mockImplementation((request) => {
      if (request.method !== "dashboard.layout.get" && request.method !== "notebook.summary") {
        return original(request);
      }
      const experimentId = (request.payload as { experimentId: string }).experimentId;
      const response = deferred<DesktopResponse>();
      pending.set(`${request.method}:${experimentId}`, { request, response });
      return response.promise;
    });

    store.selectExperiment(first);
    store.selectExperiment(second);
    const dashboardB = pending.get(`dashboard.layout.get:${second.experimentId}`)!;
    const notebookB = pending.get(`notebook.summary:${second.experimentId}`)!;
    dashboardB.response.resolve({
      schemaVersion: "1.0.0",
      requestId: dashboardB.request.requestId,
      sessionId: null,
      ok: true,
      payload: {
        layout: {
          experimentId: second.experimentId,
          name: "B layout",
          cards: [],
          updatedAt: "2026-07-29T01:00:00.000Z",
        },
      },
    } as DesktopResponse);
    notebookB.response.resolve({
      schemaVersion: "1.0.0",
      requestId: notebookB.request.requestId,
      sessionId: null,
      ok: true,
      payload: {
        notebook: {
          path: `experiments/${second.experimentId}/experiment.ipynb`,
          modifiedAt: "2026-07-29T01:00:00.000Z",
          cells: [],
        },
      },
    } as DesktopResponse);
    await vi.waitFor(() => expect(store.getState().dashboard.name).toBe("B layout"));
    await vi.waitFor(() => expect(store.getState().notebook?.path).toContain(second.experimentId));

    const dashboardA = pending.get(`dashboard.layout.get:${first.experimentId}`)!;
    const notebookA = pending.get(`notebook.summary:${first.experimentId}`)!;
    dashboardA.response.resolve({
      schemaVersion: "1.0.0",
      requestId: dashboardA.request.requestId,
      sessionId: null,
      ok: true,
      payload: {
        layout: {
          experimentId: first.experimentId,
          name: "late A layout",
          cards: [],
          updatedAt: "2026-07-29T01:00:01.000Z",
        },
      },
    } as DesktopResponse);
    notebookA.response.resolve({
      schemaVersion: "1.0.0",
      requestId: notebookA.request.requestId,
      sessionId: null,
      ok: true,
      payload: {
        notebook: {
          path: `experiments/${first.experimentId}/late.ipynb`,
          modifiedAt: "2026-07-29T01:00:01.000Z",
          cells: [],
        },
      },
    } as DesktopResponse);
    await Promise.all([dashboardA.response.promise, notebookA.response.promise]);

    expect(store.getState().selection.experimentId).toBe(second.experimentId);
    expect(store.getState().dashboard.name).toBe("B layout");
    expect(store.getState().notebook?.path).toContain(second.experimentId);
  });

  it("does not repaint external data or provenance after the originating Experiment is left", async () => {
    const { project, experiment: first, transport, store } = setup();
    const second = project.experiments[1]!;
    await store.bootstrap();
    store.setExternalDataSource("/Volumes/instrument/run-a.csv");

    const original = vi.mocked(transport.request).getMockImplementation()!;
    const lateRead = deferred<DesktopResponse>();
    vi.mocked(transport.request).mockImplementation((request) => {
      if (request.method === "data.external.read") return lateRead.promise;
      return original(request);
    });
    const reading = store.readExternalData();
    store.selectExperiment(second);
    lateRead.resolve({
      schemaVersion: "1.0.0",
      requestId: "late-external-read",
      sessionId: null,
      ok: true,
      payload: {
        file: {
          path: "/Volumes/instrument/run-a.csv",
          content: "gate_V,current_nA\n0.0,1.2\n",
          encoding: "utf8",
          size: 29,
          modifiedAt: "2026-07-29T00:00:00.000Z",
        },
        provenance: {
          provenanceId: "late-a",
          experimentId: first.experimentId,
          operation: "read",
          sourceKind: "external",
          sourcePath: "/Volumes/instrument/run-a.csv",
          observedAt: "2026-07-29T00:00:00.000Z",
        },
      },
    } as DesktopResponse);

    expect(await reading).toBe(false);
    expect(store.getState().selection.experimentId).toBe(second.experimentId);
    expect(store.getState().externalData).toMatchObject({ sourcePath: "", preview: null, loading: false });
    expect(store.getState().provenance).toMatchObject({ experimentId: second.experimentId, entries: [] });
  });

  it("does not let an older provenance list erase a completed data mutation", async () => {
    const { experiment, transport, store } = setup();
    await store.bootstrap();
    const original = vi.mocked(transport.request).getMockImplementation()!;
    const oldList = deferred<DesktopResponse>();
    vi.mocked(transport.request).mockImplementation((request) => {
      if (request.method === "data.provenance.list") return oldList.promise;
      return original(request);
    });

    const listing = store.loadProvenance(experiment.experimentId);
    store.setExternalDataSource("/Volumes/instrument/run-a.csv");
    expect(await store.copyExternalData("data")).toBe(true);
    expect(store.getState().provenance.entries).toHaveLength(1);
    oldList.resolve({
      schemaVersion: "1.0.0",
      requestId: "old-provenance-list",
      sessionId: null,
      ok: true,
      payload: { entries: [] },
    } as DesktopResponse);
    await listing;
    expect(store.getState().provenance.entries).toHaveLength(1);
  });

  it("ignores a delayed stop event from the previous control Session after same-Experiment restart", async () => {
    const { experiment, first, transport, store } = setup();
    await store.bootstrap();
    expect(await store.stopExperiment(experiment.experimentId)).toBe(true);
    expect(await store.startExperiment(experiment, "control", "openai/gpt-5.6-terra")).toBe(true);
    const restarted = store.getState().project!.experiments[0]!.sessions.at(-1)!;
    // Control readiness arrives via the attestation events, not the response.
    await vi.waitFor(() => expect(store.getState().runtime?.controlSessionId).toBe(restarted.sessionId));
    const restartedSessionId = store.getState().runtime?.controlSessionId;
    expect(restartedSessionId).toBeTruthy();
    expect(restartedSessionId).not.toBe(first.sessionId);

    transport.emitForSession("experiment.stopped", {
      source: "user",
      taskStatus: "graceful-stop",
      safetyFinalization: "completed",
      finalReadbacks: { field_T: 0 },
    }, { experimentId: experiment.experimentId, sessionId: first.sessionId });

    expect(store.getState().runtime).toMatchObject({
      controlExperimentId: experiment.experimentId,
      controlSessionId: restartedSessionId,
      instrMcp: "connected",
    });
  });

  it("does not let an older runtime.status response overwrite a newer stop/start transition", async () => {
    const { project, experiment: first, transport, store } = setup();
    const second = project.experiments[1]!;
    await store.bootstrap();
    const original = vi.mocked(transport.request).getMockImplementation()!;
    const oldStatus = deferred<DesktopResponse>();
    vi.mocked(transport.request).mockImplementation((request) => {
      if (request.method === "runtime.status") return oldStatus.promise;
      return original(request);
    });

    const refreshing = store.refreshRuntime();
    expect(await store.stopExperiment(first.experimentId)).toBe(true);
    expect(await store.startExperiment(second, "control", "openai/gpt-5.6-terra")).toBe(true);
    const secondControl = store.getState().project!.experiments[1]!.sessions.at(-1)!;
    // Control readiness arrives via the attestation events, not the response.
    await vi.waitFor(() => expect(store.getState().runtime?.controlSessionId).toBe(secondControl.sessionId));
    const activeRuntime = store.getState().runtime!;
    oldStatus.resolve({
      schemaVersion: "1.0.0",
      requestId: "old-runtime-status",
      sessionId: null,
      ok: true,
      payload: {
        runtime: {
          ...activeRuntime,
          controlExperimentId: undefined,
          controlSessionId: undefined,
          instrMcp: "disconnected",
        },
      },
    } as DesktopResponse);
    await refreshing;
    expect(store.getState().runtime).toMatchObject({
      controlExperimentId: second.experimentId,
      controlSessionId: activeRuntime.controlSessionId,
      instrMcp: "connected",
    });
  });

  it("hydrates live readings and measurement progress on reattach and fences older deltas", async () => {
    const project = fixtureProject();
    const experiment = project.experiments[0]!;
    const session = experiment.sessions.find((candidate) => candidate.sessionId === "desk-session-08")!;
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({
      project,
      runtime: fixtureRuntime(),
      selection: { experimentId: experiment.experimentId, sessionId: session.sessionId },
      harness: fixtureHarnessState(),
      safety: { safetyLock: false },
      observability: {
        experimentId: experiment.experimentId,
        sessionId: session.sessionId,
        revision: 8,
        checkedAt: "2026-07-29T01:00:08.000Z",
        stationHealth: {
          checkedAt: "2026-07-29T01:00:00.000Z",
          endpointStatus: "reachable",
          instruments: [{
            id: "gate",
            name: "Gate source",
            status: "healthy",
            readings: { voltage: 0 },
            limits: { voltage_max: 5 },
          }],
          failures: [],
          safetyLock: false,
        },
        readings: [{ instrumentId: "gate", values: { voltage: 1.5 } }],
        measurementsTruncated: true,
        measurements: [{
          measurementId: "reattach-scan",
          progress: {
            completed: 8,
            total: 10,
            status: "running",
            updatedAt: "2026-07-29T01:00:08.000Z",
          },
          series: { current: [{ x: 8, y: 1.5 }] },
          truncatedSeries: ["current"],
          seriesRetentionTruncated: true,
        }],
      },
    });
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    await store.bootstrap();

    expect(store.getState().instruments.byId.gate).toMatchObject({
      name: "Gate source",
      health: "healthy",
      values: { voltage: 1.5 },
      limits: { voltage_max: 5 },
    });
    expect(store.getState().measurements["reattach-scan"]).toMatchObject({
      progress: { completed: 8 },
      series: { current: [{ x: 8, y: 1.5 }] },
      truncatedSeries: ["current"],
      seriesRetentionTruncated: true,
    });
    expect(store.getState().measurementRetention.measurementsTruncated).toBe(true);

    transport.emitForSession("measurement.series", {
      revision: 8,
      measurementId: "reattach-scan",
      channel: "current",
      points: [{ x: 8, y: 1.5 }],
      append: true,
    }, { experimentId: experiment.experimentId, sessionId: session.sessionId });
    expect(store.getState().measurements["reattach-scan"]?.series.current).toEqual([{ x: 8, y: 1.5 }]);

    transport.emitForSession("instrument.readings", {
      revision: 7,
      checkedAt: "2026-07-29T01:00:07.000Z",
      readings: [{ instrumentId: "gate", values: { voltage: -99 } }],
    }, { experimentId: experiment.experimentId, sessionId: session.sessionId });
    transport.emitForSession("measurement.progress", {
      measurementId: "reattach-scan",
      completed: 1,
      total: 10,
      status: "running",
    }, { experimentId: experiment.experimentId, sessionId: session.sessionId });
    expect(store.getState().instruments.byId.gate?.values.voltage).toBe(1.5);
    expect(store.getState().measurements["reattach-scan"]?.progress?.completed).toBe(8);

    transport.emitForSession("instrument.readings", {
      revision: 9,
      checkedAt: "2026-07-29T01:00:09.000Z",
      readings: [{ instrumentId: "gate", values: { voltage: 2 } }],
    }, { experimentId: experiment.experimentId, sessionId: session.sessionId });
    expect(store.getState().instruments.byId.gate?.values.voltage).toBe(2);
  });

  it("bounds live measurement, channel, and point retention without hiding truncation", async () => {
    const project = fixtureProject();
    const experiment = project.experiments[0]!;
    const session = experiment.sessions.find((candidate) => candidate.sessionId === "desk-session-08")!;
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({
      project,
      runtime: fixtureRuntime(),
      selection: { experimentId: experiment.experimentId, sessionId: session.sessionId },
      harness: fixtureHarnessState(),
      safety: { safetyLock: false },
    });
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    await store.bootstrap();

    for (let index = 0; index < 257; index += 1) {
      transport.emitForSession("measurement.progress", {
        measurementId: `run-${index}`,
        completed: index,
        total: 256,
        status: "running",
      }, { experimentId: experiment.experimentId, sessionId: session.sessionId });
    }
    expect(Object.keys(store.getState().measurements)).toHaveLength(256);
    expect(store.getState().measurements["run-0"]).toBeUndefined();
    expect(store.getState().measurementRetention.measurementsTruncated).toBe(true);

    for (let index = 0; index < 513; index += 1) {
      transport.emitForSession("measurement.series", {
        measurementId: "run-256",
        channel: `channel-${index}`,
        points: [{ x: index, y: index }],
        append: true,
      }, { experimentId: experiment.experimentId, sessionId: session.sessionId });
    }
    const retained = store.getState().measurements["run-256"]!;
    expect(Object.keys(retained.series)).toHaveLength(512);
    expect(retained.series["channel-0"]).toBeUndefined();
    expect(retained.seriesRetentionTruncated).toBe(true);

    transport.emitForSession("measurement.series", {
      measurementId: "run-256",
      channel: "channel-512",
      points: Array.from({ length: 10_001 }, (_, index) => ({ x: index, y: index })),
      append: false,
    }, { experimentId: experiment.experimentId, sessionId: session.sessionId });
    expect(store.getState().measurements["run-256"]?.series["channel-512"]).toHaveLength(10_000);
    expect(store.getState().measurements["run-256"]?.truncatedSeries).toContain("channel-512");
  });

  it("keeps local Dashboard edits made while a slow layout load is in flight", async () => {
    const { experiment, transport, store } = setup();
    await store.bootstrap();
    await vi.waitFor(() => expect(store.getState().dashboard.loading).toBe(false));
    const original = vi.mocked(transport.request).getMockImplementation()!;
    const load = deferred<DesktopResponse>();
    let dashboardRequest!: DesktopRequest;
    vi.mocked(transport.request).mockImplementation((request) => {
      if (request.method === "dashboard.layout.get") {
        dashboardRequest = request;
        return load.promise;
      }
      return original(request);
    });

    store.selectExperiment(experiment);
    store.renameDashboardLayout("Local unsaved view");
    store.addDashboardCard("progress", "Local progress", "measurement:local");
    load.resolve({
      schemaVersion: "1.0.0",
      requestId: dashboardRequest.requestId,
      sessionId: null,
      ok: true,
      payload: {
        layout: {
          experimentId: experiment.experimentId,
          name: "Server layout",
          cards: [],
          updatedAt: "2026-07-29T02:00:00.000Z",
        },
      },
    } as DesktopResponse);
    await vi.waitFor(() => expect(store.getState().dashboard.loading).toBe(false));

    expect(store.getState().dashboard.name).toBe("Local unsaved view");
    expect(store.getState().dashboard.cards).toHaveLength(1);
    expect(store.getState().dashboard.dirty).toBe(true);
  });

  it("buffers control measurement events that arrive after ready but before start responds", async () => {
    const { project, transport, store } = setup();
    const target = project.experiments[1]!;
    await store.bootstrap();
    await store.stopExperiment(project.experiments[0]!.experimentId);
    const original = vi.mocked(transport.request).getMockImplementation()!;
    const startResponse = deferred<DesktopResponse>();
    let startRequest!: DesktopRequest;
    vi.mocked(transport.request).mockImplementation((request) => {
      if (request.method === "experiment.start") {
        startRequest = request;
        return startResponse.promise;
      }
      return original(request);
    });

    const starting = store.startExperiment(target, "control", "openai/gpt-5.6-terra");
    await vi.waitFor(() => expect(startRequest).toBeDefined());
    expect(store.getState().experimentStart).toEqual({
      experimentId: target.experimentId,
      kernelMode: "control",
    });
    expect(await store.startExperiment(target, "control", "openai/gpt-5.6-terra")).toBe(false);
    expect(vi.mocked(transport.request).mock.calls.filter(([request]) => request.method === "experiment.start")).toHaveLength(1);
    const session = {
      sessionId: "pending-control-session",
      experimentId: target.experimentId,
      status: "running" as const,
      kernelMode: "control" as const,
      model: "openai/gpt-5.6-terra",
      startedAt: "2026-07-29T02:10:00.000Z",
    };
    transport.emitForSession("experiment.control.ready", {
      experimentId: target.experimentId,
      sessionId: session.sessionId,
      controlKernelId: "kernel-pending",
      instrMcpEndpoint: { url: "http://127.0.0.1:3000", transport: "http", local: true },
      stationSnapshotId: "snapshot-pending",
    }, { experimentId: target.experimentId, sessionId: session.sessionId });
    transport.emitForSession("measurement.progress", {
      measurementId: "early-sweep",
      completed: 3,
      total: 9,
      status: "running",
    }, { experimentId: target.experimentId, sessionId: session.sessionId });
    expect(store.getState().measurementsByExperiment[target.experimentId]?.["early-sweep"]?.progress?.completed).toBe(3);

    startResponse.resolve({
      schemaVersion: "1.0.0",
      requestId: startRequest.requestId,
      sessionId: session.sessionId,
      ok: true,
      payload: {
        session,
        runtime: { ...fixtureRuntime(), controlExperimentId: target.experimentId },
        experiment: { ...target, stationSnapshotId: "snapshot-pending", sessions: [...target.sessions, session] },
      },
    } as DesktopResponse);
    expect(await starting).toBe(true);
    expect(store.getState().experimentStart).toBeNull();
    expect(store.getState().measurements["early-sweep"]?.progress?.completed).toBe(3);
  });
});
