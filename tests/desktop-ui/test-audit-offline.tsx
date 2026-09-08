// @vitest-environment jsdom
/**
 * AUD/OFF tests: audit timeline with redacted details, data/artifact
 * browsing, and the offline/degraded UX (Agent/provider failure never blanks
 * local browsing; no fake recovery).
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopResponse } from "../../src/desktop/contract";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import { redactDetails, redactValue } from "../../desktop/webview/src/state/redact";

afterEach(() => cleanup());

async function renderWorkspace() {
  const transport = new MockTransport({ latency: 0 });
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  return { store, transport, client };
}

describe("AUD: audit timeline and data browsing", () => {
  it("AUD-1 lists real audit entries with category, time, and summary", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("tab-audit"));
    const list = await screen.findByTestId("audit-list");
    expect(list.textContent).toContain("Station health check passed");
    expect(list.textContent).toContain("Consent");
    expect(list.textContent).toContain("Recovery");
  });

  it("AUD-2 details are collapsible and redacted (never raw secrets)", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("tab-audit"));
    const row = await screen.findByTestId("audit-audit-04");
    fireEvent.click(within(row).getByRole("button"));
    const details = await screen.findByTestId("audit-details-audit-04");
    expect(details.textContent).toContain("allowed");
    expect(details.textContent).toContain("•••");
    expect(details.textContent).not.toContain("Bearer");
    expect(details.textContent).not.toContain("redacted-fixture");
  });

  it("AUD-3 paginates through the audit cursor without duplicates", async () => {
    const { client } = await renderWorkspace();
    const projectId = "proj-fixture-0001";
    const experimentId = "squid-tip-vi-sweep-a1b2c3d4";
    const first = await client.call("audit.list", { projectId, experimentId, limit: 3 });
    expect(first.entries).toHaveLength(3);
    expect(first.next).toBeTruthy();
    const second = await client.call("audit.list", { projectId, experimentId, after: first.next, limit: 3 });
    expect(second.entries[0]!.auditId).toBe("audit-04");
    const ids = new Set([...first.entries, ...second.entries].map((entry) => entry.auditId));
    expect(ids.size).toBe(first.entries.length + second.entries.length);
  });

  it("AUD-4 data and artifacts browse real files with safe previews and Jupyter links", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("tab-audit"));
    const files = await screen.findByTestId("data-files");
    await waitFor(() => {
      expect(files.textContent).toContain("vi-sweep-run17.csv");
      expect(files.textContent).toContain("sweep-figure.png");
    });

    fireEvent.click(within(files).getByTestId("data-preview-vi-sweep-run17.csv"));
    const preview = await screen.findByTestId("data-preview");
    expect(preview.textContent).toContain("bias_mV");

    // Binary files fail closed instead of faking a text preview.
    fireEvent.click(within(files).getByTestId("data-preview-field-map.png"));
    await waitFor(() => {
      expect(within(screen.getByTestId("data-preview")).getByText(/binary or unreadable/i)).toBeTruthy();
    });
  });

  it("AUD-5 redaction masks sensitive keys and truncates long values", () => {
    expect(redactValue("apiKey", "sk-secret")).toBe("•••");
    expect(redactValue("Authorization", "Bearer x")).toBe("•••");
    expect(redactValue("message", "provider returned token sk-abc123")).toBe("•••");
    expect(redactValue("url", "https://user:password@example.test/path")).toBe("•••");
    expect(redactValue("notes", "a".repeat(500))).toHaveLength(241);
    const redacted = redactDetails({ token: "abc", nested: { password: "pw", keep: 1 }, list: ["ok"] });
    expect(redacted).toEqual({ token: "•••", nested: { password: "•••", keep: 1 }, list: ["ok"] });
  });

  it("AUD-6 discovers, reads, copies, and records data with visible provenance", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("tab-audit"));
    await screen.findByTestId("external-data-controls");
    fireEvent.change(screen.getByTestId("external-data-path"), { target: { value: "/Volumes/instrument/run-42.csv" } });
    fireEvent.click(screen.getByTestId("external-discover"));
    await waitFor(() => expect(screen.getByTestId("provenance-list").textContent).toContain("discover"));
    fireEvent.click(screen.getByTestId("external-read"));
    expect((await screen.findByTestId("external-preview")).textContent).toContain("gate_V");
    fireEvent.click(screen.getByTestId("external-copy-data"));
    await waitFor(() => expect(screen.getByTestId("provenance-list").textContent).toContain("external.csv"));

    fireEvent.change(screen.getByTestId("output-path"), { target: { value: "data/squid-tip-vi-sweep-a1b2c3d4/run-42.db" } });
    fireEvent.click(screen.getByTestId("output-record"));
    await waitFor(() => expect(screen.getByTestId("provenance-list").textContent).toContain("run-42.db"));
  });

  it("AUD-6b uses native file pickers and keeps recorded outputs inside the current Project", async () => {
    const { store, transport } = await renderWorkspace();
    const picks = [
      "/Volumes/instrument/run-43.csv",
      "/Users/scientist/Projects/auto-tip/data/squid-tip-vi-sweep-a1b2c3d4/run-43.db",
      "/tmp/outside-project.db",
    ];
    Object.assign(transport, { pickDirectory: async () => null, pickFile: async () => picks.shift() ?? null });
    fireEvent.click(screen.getByTestId("tab-audit"));
    await screen.findByTestId("external-data-controls");

    fireEvent.click(screen.getByTestId("external-data-browse"));
    await waitFor(() => expect((screen.getByTestId("external-data-path") as HTMLInputElement).value).toBe("/Volumes/instrument/run-43.csv"));

    fireEvent.click(screen.getByTestId("record-output-browse"));
    await waitFor(() => expect((screen.getByTestId("output-path") as HTMLInputElement).value).toBe(
      "data/squid-tip-vi-sweep-a1b2c3d4/run-43.db",
    ));

    fireEvent.click(screen.getByTestId("record-output-browse"));
    expect((await screen.findByTestId("output-picker-error")).textContent).toContain("inside the current Project");
    expect((screen.getByTestId("output-path") as HTMLInputElement).value).toBe(
      "data/squid-tip-vi-sweep-a1b2c3d4/run-43.db",
    );

    Object.assign(store.getState().project!, { path: "C:\\Users\\Release\\Projects\\auto-tip" });
    picks.push("c:\\users\\release\\Projects\\auto-tip\\data\\run-44.db");
    fireEvent.click(screen.getByTestId("record-output-browse"));
    await waitFor(() => expect((screen.getByTestId("output-path") as HTMLInputElement).value).toBe("data\\run-44.db"));
  });

  it("AUD-7 browses redacted per-component raw logs for the selected Experiment", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("tab-audit"));

    const sources = await screen.findByTestId("raw-log-sources");
    expect(sources.textContent).toContain("agent");
    expect(sources.textContent).toContain("jupyter");
    expect(sources.textContent).toContain("runtime");

    fireEvent.click(within(sources).getByTestId("raw-log-source-agent"));
    const records = await screen.findByTestId("raw-log-records");
    await waitFor(() => expect(records.textContent).toContain("agent.turn.started"));
    expect(records.textContent).toContain("agent.turn.completed");
    expect(records.textContent).toContain("•••");
    expect(records.textContent).not.toContain("Bearer");
    expect(records.textContent).not.toContain("redacted-fixture");
  });
});

describe("OFF: offline / degraded UX", () => {
  it("OFF-1 recoverable Agent failure names the turn problem without claiming the Agent is unavailable", async () => {
    const { store } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "trigger-error" } });
    fireEvent.click(screen.getByTestId("send-button"));

    await screen.findByTestId("agent-error");
    expect(screen.getByTestId("agent-error").textContent).toContain("Simulated agent failure");
    expect(screen.queryByTestId("session-unavailable")).toBeNull();
    expect(screen.queryByTestId("composer-degraded")).toBeNull();
    expect(store.getState().agentUnavailable).toBe(false);

    // Local reads unaffected.
    fireEvent.click(screen.getByTestId("tab-audit"));
    expect(await screen.findByTestId("audit-list")).toBeTruthy();
    fireEvent.click(screen.getByTestId("tab-files"));
    expect(await screen.findByTestId("file-readme.md")).toBeTruthy();
  });

  it("OFF-2 runtime failure names the component and local navigation survives", async () => {
    await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));

    const banner = await screen.findByTestId("recovery-banner");
    expect(banner.textContent).toContain("instrMCP");
    fireEvent.click(screen.getByTestId("tab-audit"));
    expect(await screen.findByTestId("audit-list")).toBeTruthy();
  });

  it("OFF-3 a new real turn clears the previous recoverable turn error without changing Agent availability", async () => {
    const { store } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "trigger-error" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("agent-error");

    expect(store.getState().agentUnavailable).toBe(false);

    // A real prompt turn starts → the stale turn error clears.
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "check the field" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await waitFor(() => {
      expect(store.getState().agentError).toBeNull();
      expect(store.getState().agentUnavailable).toBe(false);
    });
  });

  it("OFF-4 closing and reopening a Project does not carry a previous turn error into the reattached Agent", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "trigger-error" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("agent-error");

    const experiment = store.getState().project!.experiments[0]!;
    const session = experiment.sessions.find(
      (candidate) => candidate.sessionId === store.getState().runtime?.controlSessionId,
    )!;
    transport.emitForSession("safety.locked", {
      operationId: "op-close-safety-lock",
      failedInstruments: ["nanonis"],
      lastReadings: { field_T: 0.0004 },
      summary: "Safety state unknown — finalization readbacks failed.",
    }, { experimentId: experiment.experimentId, sessionId: session.sessionId });
    expect(await screen.findByTestId("safety-lock-banner")).toBeTruthy();

    await store.closeProjectConfirmed(true);
    expect(store.getState()).toMatchObject({
      project: null,
      safety: null,
      agentError: null,
      agentUnavailable: false,
      turnActive: false,
    });
    expect(screen.queryByTestId("safety-lock-banner")).toBeNull();

    await store.openProject("/Users/scientist/Projects/auto-tip");
    expect(store.getState()).toMatchObject({
      agentError: null,
      agentUnavailable: false,
      turnActive: false,
    });
  });

  it("OFF-5 a stopped persistent Session keeps its history and offers an explicit continue action", async () => {
    const { store } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const stopped = experiment.sessions.find((session) => session.status === "completed")!;

    store.selectSession(experiment, stopped);
    await screen.findByTestId("session-continue-cta");
    expect(screen.getByTestId("session-continue-cta").textContent).toContain(
      "conversation and Notebook are preserved",
    );
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).disabled).toBe(true);

    fireEvent.click(screen.getByTestId("session-resume"));
    expect((await screen.findByTestId("resume-control-confirm")).textContent).toContain(
      "Continue this Session with instrument control",
    );
  });

  it("OFF-5b explains unavailable conversation history without falsely reporting current data loss", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const stopped = experiment.sessions.find((session) => session.status === "completed")!;
    const original = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation((request) => {
      if (request.method !== "session.view.get" || request.payload.sessionId !== stopped.sessionId) {
        return original(request);
      }
      return Promise.resolve({
        schemaVersion: "1.0.0",
        requestId: request.requestId,
        sessionId: stopped.sessionId,
        ok: false,
        error: {
          code: "DESKTOP_OPERATION_FAILED",
          message: "The persistent Agent history file is unavailable.",
          recoverable: true,
        },
      } as DesktopResponse);
    });

    store.selectSession(experiment, stopped);

    const notice = await screen.findByTestId("session-history-unavailable");
    expect(notice.textContent).toContain("expected when no prompt was sent");
    expect(notice.textContent).toContain("Notebook, files, data, and audit remain available");
    expect(screen.getByTestId("session-model").textContent).toBe("Historical Session");
    expect(screen.queryByTestId("session-resume")).toBeNull();
    expect(screen.queryByTestId("session-resume-cta")).toBeNull();
    expect(screen.queryByTestId("session-view-unavailable")).toBeNull();
    expect(store.getState().toasts.some((toast) => toast.title === "Session view unavailable")).toBe(false);
  });

  it("OFF-6 a persisted running Session with no live runtime can be continued after app restart", async () => {
    const { store, transport } = await renderWorkspace();
    const currentRuntime = store.getState().runtime!;
    transport.setAuthoritativeState({
      runtime: {
        ...currentRuntime,
        agent: "stopped",
        kernel: "stopped",
        instrMcp: "disconnected",
        controlExperimentId: undefined,
        controlSessionId: undefined,
        controlFrontend: undefined,
      },
    });
    await store.refreshRuntime();
    const experiment = store.getState().project!.experiments[0]!;
    const staleRunning = experiment.sessions.find((session) => session.status === "running")!;
    store.selectSession(experiment, staleRunning);

    const continueCta = await screen.findByTestId("session-continue-cta");
    expect(continueCta.textContent).toContain("app restarted or lost this Session's process");
    fireEvent.click(screen.getByTestId("session-resume"));
    expect(await screen.findByTestId("resume-control-confirm")).toBeTruthy();
  });
});
