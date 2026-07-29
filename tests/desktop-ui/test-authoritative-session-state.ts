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
