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
    await screen.findByTestId("msg-thinking");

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

    await screen.findByTestId("send-button");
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
