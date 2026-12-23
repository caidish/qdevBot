// @vitest-environment jsdom
/**
 * Workspace interaction tests: Project → Experiment → Session navigation,
 * agent streaming, slash completion, abort, runtime strip, notifications.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { fixtureHarnessState, fixtureProject } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

afterEach(() => cleanup());

async function renderWorkspace(latency = 0) {
  const transport = new MockTransport({ latency });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  // Launch restore reopens the last available Project automatically.
  await screen.findByTestId("agent-pane");
  return { store, transport, client };
}

describe("Workspace", () => {
  it("does not submit a Project prompt without an Agent and lets the user connect once", async () => {
    const project = fixtureProject();
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({ project, harness: null });
    const requests = vi.spyOn(transport, "request");
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    render(<StoreProvider value={store}><App /></StoreProvider>);
    await screen.findByTestId("agent-pane");
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    expect(input.disabled).toBe(true);
    expect(await store.sendPrompt("help")).toBe(false);
    expect(screen.queryAllByTestId("msg-user")).toHaveLength(0);
    const connect = screen.getByTestId("start-project-agent");
    fireEvent.click(connect);
    fireEvent.click(connect);
    await waitFor(() => expect(input.disabled).toBe(false));
    const methods = requests.mock.calls.map(([req]) => req.method);
    expect(methods.filter((name) => name === "initialize")).toHaveLength(1);
    expect(methods).not.toContain("experiment.start");
    expect(methods).not.toContain("prompt");
  });

  it("rechecks control and reuses a late Project Agent without initializing again", async () => {
    const project = fixtureProject();
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({ project, harness: null });
    const requests = vi.spyOn(transport, "request");
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    await store.bootstrap();
    transport.setAuthoritativeState({ safety: { safetyLock: true } });
    await store.startProjectAgent();
    expect(store.getState().harness).toBeNull();
    transport.setAuthoritativeState({ safety: { safetyLock: false }, harness: fixtureHarnessState() });
    await store.startProjectAgent();
    expect(store.getState().harness).toBeTruthy();
    expect(requests.mock.calls.map(([req]) => req.method)).not.toContain("initialize");
  });

  it("keeps the selected Session when a Project Agent check finishes late", async () => {
    const project = fixtureProject();
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({ project, harness: null });
    const requests = vi.spyOn(transport, "request");
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    await store.bootstrap();
    const connecting = store.startProjectAgent();
    const experiment = project.experiments[0]!;
    const session = experiment.sessions[0]!;
    store.selectSession(experiment, session);
    await connecting;
    expect(store.getState().selection.sessionId).toBe(session.sessionId);
    expect(requests.mock.calls.map(([req]) => req.method)).not.toContain("initialize");
  });

  it("restores the Project conversation when leaving a historical Session", async () => {
    const { store } = await renderWorkspace();
    await waitFor(() => expect(store.getState().harness).toBeTruthy());
    const experiment = store.getState().project!.experiments[0]!;
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "project message" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await waitFor(() => expect(store.getState().turnActive).toBe(false));
    expect(store.getState().stream.length).toBeGreaterThan(0);
    fireEvent.click(screen.getByTestId("session-desk-session-07"));
    await waitFor(() => expect(store.getState().viewBySession["desk-session-07"]?.hydrating).toBe(false));
    store.selectExperiment(experiment);
    const state = store.getState();
    expect(state.selection.sessionId).toBeNull();
    expect(state.sessionViewUnavailable).toBe(false);
    expect(state.harness).toEqual(state.viewBySession["__project__"]?.harness);
    expect(state.stream).toEqual(state.viewBySession["__project__"]?.stream ?? []);
  });

  it("renders the Project → Experiment → Session tree with status and selection", async () => {
    await renderWorkspace();
    expect(screen.getByTestId("project-name").textContent).toBe("Auto Tip Measurement");

    const running = screen.getByTestId("session-desk-session-08");
    expect(running.textContent).toContain("running");
    expect(screen.getByTestId("session-desk-session-07").textContent).toContain("completed");
    expect(screen.getByTestId("session-desk-session-06").textContent).toContain("interrupted");

    fireEvent.click(screen.getByTestId("session-desk-session-07"));
    expect(screen.getByTestId("session-desk-session-07").className).toContain("qdb-tree-item--selected");

    fireEvent.click(screen.getByTestId("pm-toggle"));
    expect(screen.getByTestId("project-manager").className).toContain("qdb-pm--collapsed");
  });

  it("pins, archives, and restores a completed Session from the Project tree", async () => {
    await renderWorkspace();
    let session = screen.getByTestId("session-desk-session-07");
    let row = session.parentElement!;
    fireEvent.click(within(row).getByLabelText("Manage Session desk-session-07"));
    fireEvent.click(within(row).getByRole("button", { name: "Pin" }));
    await waitFor(() => expect(screen.getByTestId("session-desk-session-07").textContent).toContain("★"));

    session = screen.getByTestId("session-desk-session-07");
    row = session.parentElement!;
    fireEvent.click(within(row).getByLabelText("Manage Session desk-session-07"));
    fireEvent.click(within(row).getByRole("button", { name: "Archive" }));
    await waitFor(() => expect(screen.queryByTestId("session-desk-session-07")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: /show archived and deleted \(1\)/i }));
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    await screen.findByTestId("session-desk-session-07");
  });

  it("stops a running analysis Session from its menu without stopping control", async () => {
    const project = fixtureProject();
    const experiment = project.experiments[1]!;
    experiment.sessions[0] = {
      ...experiment.sessions[0]!,
      status: "running",
      endedAt: undefined,
    };
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({
      project,
      selection: { experimentId: experiment.experimentId, sessionId: experiment.sessions[0]!.sessionId },
    });
    const requestSpy = vi.spyOn(transport, "request");
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    render(<StoreProvider value={store}><App /></StoreProvider>);
    await screen.findByTestId("agent-pane");

    const session = screen.getByTestId("session-desk-session-02");
    const row = session.parentElement!;
    fireEvent.click(within(row).getByLabelText("Manage Session desk-session-02"));
    fireEvent.click(within(row).getByRole("button", { name: "Stop analysis" }));

    await waitFor(() => expect(screen.getByTestId("session-desk-session-02").textContent).toContain("stopped"));
    expect(requestSpy.mock.calls.map(([request]) => request.method)).toContain("session.stop");
    expect(requestSpy.mock.calls.map(([request]) => request.method)).not.toContain("experiment.stop");
    expect(store.getState().selection.sessionId).toBe("desk-session-02");
    expect(screen.queryByTestId("stop-analysis-desk-session-02")).toBeNull();
  });

  it("shows recent, pinned, and selected Sessions first without flooding the Project tree", async () => {
    const project = fixtureProject();
    const experiment = project.experiments[0]!;
    experiment.sessions = Array.from({ length: 9 }, (_, index) => ({
      ...experiment.sessions[1]!,
      sessionId: `history-${index}`,
      status: "stopped" as const,
      startedAt: `2026-07-${String(index + 1).padStart(2, "0")}T09:00:00.000Z`,
      ...(index === 0 ? { pinned: true } : {}),
    }));
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({
      project,
      runtime: {
        projectServer: "ready",
        agent: "ready",
        kernel: "stopped",
        instrMcp: "disconnected",
        safetyLock: false,
      },
      selection: { experimentId: experiment.experimentId, sessionId: "history-1" },
      harness: null,
      safety: { safetyLock: false },
    });
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    render(<StoreProvider value={store}><App /></StoreProvider>);
    await screen.findByTestId("agent-pane");

    expect(screen.getByTestId("session-history-0").textContent).toContain("★");
    expect(screen.getByTestId("session-history-1")).toBeTruthy();
    for (const index of [4, 5, 6, 7, 8]) expect(screen.getByTestId(`session-history-${index}`)).toBeTruthy();
    expect(screen.queryByTestId("session-history-2")).toBeNull();
    expect(screen.queryByTestId("session-history-3")).toBeNull();

    const older = screen.getByTestId(`older-sessions-${experiment.experimentId}`);
    expect(older.textContent).toContain("Show 2 older Sessions");
    fireEvent.click(older);
    expect(screen.getByTestId("session-history-2")).toBeTruthy();
    expect(screen.getByTestId("session-history-3")).toBeTruthy();
  });

  it("shows runtime components in the topbar strip and surfaces notifications", async () => {
    await renderWorkspace();
    expect(screen.getByTestId("runtime-server").textContent).toContain("ready");
    expect(screen.getByTestId("runtime-agent").textContent).toContain("ready");
    expect(screen.getByTestId("runtime-instrmcp").textContent).toContain("connected");
    await screen.findByTestId("toast-success");
  });

  it("streams a full agent turn: user message, thinking, deltas, tool call, turn end", async () => {
    await renderWorkspace();
    const input = screen.getByTestId("composer-input");
    fireEvent.change(input, { target: { value: "Run one V-I sweep at B = 0 T" } });
    fireEvent.click(screen.getByTestId("send-button"));

    expect(screen.getByTestId("msg-user").textContent).toContain("V-I sweep");
    expect((await screen.findByTestId("msg-thinking")).textContent).toContain("Thinking");

    // Assistant text streams in chunks and accumulates (a turn can produce
    // multiple assistant blocks around tool calls — assert on the first).
    await waitFor(() => {
      expect(screen.getAllByTestId("msg-assistant")[0]!.textContent).toContain("Understood");
    });

    // Tool call appears and completes; details are expandable.
    await waitFor(() => {
      expect(screen.getByTestId("tool-read_station").textContent).toContain("done");
    });
    fireEvent.click(within(screen.getByTestId("tool-read_station")).getByRole("button"));
    expect(screen.getByTestId("tool-output-read_station").textContent).toContain("field_T");

    // Turn end restores the composer.
    await screen.findByTestId("send-button");
  });

  it("sends slash commands verbatim and completes them via the contract", async () => {
    const { store } = await renderWorkspace();
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;

    fireEvent.change(input, { target: { value: "/go", selectionStart: 3 } });
    const menu = await screen.findByTestId("completion-menu");
    expect(menu.textContent).toContain("/goal");

    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("/goal ");

    // Sent text is never parsed locally — it goes out as-is.
    fireEvent.change(input, { target: { value: "/goal check station drift" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => {
      expect(store.getState().stream.some((item) => item.kind === "user" && item.text === "/goal check station drift")).toBe(true);
    });
  });

  it("restores Send when a local harness command completes without Agent turn events", async () => {
    const { store, transport } = await renderWorkspace();
    const original = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation((request) => request.method === "prompt"
      ? Promise.resolve({
          schemaVersion: request.schemaVersion,
          requestId: request.requestId,
          sessionId: request.sessionId,
          ok: true,
          payload: { accepted: true },
        })
      : original(request));

    const input = screen.getByTestId("composer-input");
    fireEvent.change(input, { target: { value: "/goal queue add verify wiring" } });
    fireEvent.click(screen.getByTestId("send-button"));

    await screen.findByTestId("send-button");
    expect(store.getState().turnActive).toBe(false);
  });

  it("aborts an in-flight turn through the abort request", async () => {
    await renderWorkspace(40);
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "long scan" } });
    fireEvent.click(screen.getByTestId("send-button"));

    const stop = await screen.findByTestId("abort-button");
    fireEvent.click(stop);

    expect(screen.getByTestId("abort-button").textContent).toBe("Stopping…");
    expect((screen.getByTestId("abort-button") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("composer-status").textContent).toContain("Stopping QDevBot");

    await screen.findByTestId("send-button");
    expect(screen.getByTestId("turn-stopped").textContent).toContain("Stopped by user");
    // The stream stopped early: the full scripted reply never completed.
    const assistant = screen.queryByTestId("msg-assistant");
    expect(assistant?.textContent ?? "").not.toContain("Ready for the next step");
  });

  it("maps Escape to the harness abort when completion choices are not open", async () => {
    const { transport } = await renderWorkspace(40);
    const requests = vi.spyOn(transport, "request");
    const input = screen.getByTestId("composer-input");
    fireEvent.change(input, { target: { value: "long scan" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("abort-button");

    fireEvent.keyDown(input, { key: "Escape" });

    await waitFor(() => {
      expect(requests.mock.calls.some(([request]) => request.method === "abort")).toBe(true);
    });
    await screen.findByTestId("send-button");
  });

  it("keeps the composer available and steers the same live Agent turn", async () => {
    const { transport } = await renderWorkspace(40);
    const requests = vi.spyOn(transport, "request");
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "start a deliberately long scan" } });
    fireEvent.click(screen.getByTestId("send-button"));

    await screen.findByTestId("steer-button");
    expect(input.disabled).toBe(false);
    expect(screen.getByTestId("abort-button")).toBeTruthy();
    fireEvent.change(input, { target: { value: "keep the gate below 20 mV" } });
    fireEvent.click(screen.getByTestId("steer-button"));

    await waitFor(() => {
      const prompts = requests.mock.calls
        .map(([request]) => request)
        .filter((request) => request.method === "prompt");
      expect(prompts).toHaveLength(2);
      expect(prompts[1]?.payload).toEqual({ text: "keep the gate below 20 mV" });
    });
    expect(screen.getAllByTestId("msg-user").some((message) => message.textContent?.includes("keep the gate below 20 mV"))).toBe(true);
  });

  it("shows agent errors in a dismissible banner", async () => {
    await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "trigger-error" } });
    fireEvent.click(screen.getByTestId("send-button"));

    const banner = await screen.findByTestId("agent-error");
    expect(banner.textContent).toContain("Simulated agent failure");
    fireEvent.click(screen.getByLabelText("Dismiss error"));
    expect(screen.queryByTestId("agent-error")).toBeNull();
  });
});
