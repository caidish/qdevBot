// @vitest-environment jsdom
/**
 * Observability tests (INST / DASH / EXIT) from the PRD gap matrix:
 * Instrument List live readings, floating window geometry, Dashboard five
 * card kinds with real event updates, Experiment-isolated layouts with named
 * templates, and the /exit guard banner.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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

async function addCard(kind: string, title: string, source: string) {
  fireEvent.click(screen.getByTestId("dashboard-add-toggle"));
  fireEvent.change(screen.getByTestId("dashboard-add-kind"), { target: { value: kind } });
  fireEvent.change(screen.getByTestId("dashboard-add-title"), { target: { value: title } });
  if (kind === "status") {
    fireEvent.change(screen.getByTestId("dashboard-source-status"), { target: { value: source } });
  } else if (source.startsWith("measurement:")) {
    if (kind === "map-2d") {
      fireEvent.change(screen.getByTestId("dashboard-map-source-mode"), { target: { value: "measurement" } });
    }
    const [measurementId, channel] = source.slice("measurement:".length).split("#");
    fireEvent.change(screen.getByTestId("dashboard-source-measurement"), { target: { value: measurementId } });
    if (channel) {
      fireEvent.change(screen.getByTestId("dashboard-source-channel"), { target: { value: channel } });
    }
  } else if (source.startsWith("instrument:")) {
    const [instrumentId, parameter] = source.slice("instrument:".length).split("#");
    fireEvent.change(screen.getByTestId("dashboard-source-instrument"), { target: { value: instrumentId } });
    if (parameter) {
      fireEvent.change(screen.getByTestId("dashboard-source-parameter"), { target: { value: parameter } });
    }
  } else {
    fireEvent.change(screen.getByTestId("dashboard-source-status"), { target: { value: source } });
  }
  fireEvent.click(screen.getByText("Add"));
}

describe("INST: Instrument List", () => {
  it("INST-1 shows live readings with health, values, timestamps — strictly read-only", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.click(screen.getByTestId("toggle-instrument-window"));
    const window = await screen.findByTestId("instrument-window");

    // station.health provided names/health; instrument.readings ticked values.
    await within(window).findByTestId("instrument-vi-mapper");
    await waitFor(() => expect(within(window).getByTestId("instrument-health-vi-mapper").textContent).toContain("healthy"));
    await waitFor(() => {
      expect(within(window).getByTestId("reading-vi-mapper-field_T").textContent).toContain("T");
    });
    expect(within(window).getByTestId("instrument-updated").textContent).toContain("Updated");
    expect(within(window).getByTestId("instrument-driver-vi-mapper").textContent).toContain("VIMapper");
    expect(within(window).getByTestId("reading-vi-mapper-field_T").textContent).toContain("max 1.500");
    expect(within(window).getByTestId("instrument-logs-vi-mapper").textContent).toContain("Logs (1)");

    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find((session) => session.sessionId === store.getState().runtime?.controlSessionId)!;
    act(() => {
      transport.emitForSession("instrument.readings", {
        checkedAt: new Date().toISOString(),
        readings: [{ instrumentId: "vi-mapper", values: { field_T: 2 } }],
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });
    expect(within(window).getByTestId("instrument-health-vi-mapper").textContent).toContain("degraded");
    expect(window.textContent).toContain("Live value outside declared bounds: field_T=2");

    // Read-only: no input or write control exists anywhere in the window.
    expect(within(window).queryByRole("textbox")).toBeNull();
    expect(within(window).queryByRole("spinbutton")).toBeNull();
  });

  it("INST-1b keeps task ownership on the background control Experiment and becomes stale on timeout", async () => {
    const { store, transport } = await renderWorkspace();
    const project = store.getState().project!;
    const control = project.experiments[0]!;
    const controlSession = control.sessions.find((session) => session.sessionId === store.getState().runtime?.controlSessionId)!;
    transport.emitForSession("measurement.progress", {
      measurementId: "background-scan",
      completed: 3,
      total: 10,
      status: "running",
    }, { experimentId: control.experimentId, sessionId: controlSession.sessionId });
    store.selectExperiment(project.experiments[1]!);
    fireEvent.click(screen.getByTestId("toggle-instrument-window"));
    const window = await screen.findByTestId("instrument-window");
    expect(within(window).getByTestId("instrument-current-tasks").textContent).toContain("background-scan · 3/10");

    vi.useFakeTimers();
    try {
      const now = new Date(Date.now()).toISOString();
      await act(async () => {
        transport.emitForSession("instrument.readings", {
          checkedAt: now,
          readings: [{ instrumentId: "vi-mapper", values: { field_T: 0.2 } }],
        }, { experimentId: control.experimentId, sessionId: controlSession.sessionId });
      });
      expect(within(window).getByTestId("instrument-health-vi-mapper").textContent).toContain("healthy");
      await act(async () => { vi.advanceTimersByTime(30_001); });
      expect(within(window).getByTestId("instrument-health-vi-mapper").textContent).toContain("degraded · stale");
    } finally {
      vi.useRealTimers();
    }
  });

  it("INST-1c refreshes the active control Station through the read-only health path", async () => {
    const { transport } = await renderWorkspace(10);
    const request = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("toggle-instrument-window"));
    const window = await screen.findByTestId("instrument-window");

    fireEvent.click(within(window).getByTestId("instrument-refresh"));
    expect(within(window).getByTestId("instrument-refresh").textContent).toBe("Refreshing…");
    await waitFor(() => expect(within(window).getByTestId("instrument-refresh").textContent).toBe("Refresh connection"));

    const healthRequest = request.mock.calls.map(([value]) => value).find((value) => value.method === "station.health");
    expect(healthRequest?.payload).toMatchObject({ allowIdentityQueries: false });
  });

  it("INST-2 Project Manager shows a readings summary and opens the window", async () => {
    await renderWorkspace();
    const pm = screen.getByTestId("pm-instruments");
    await within(pm).findByTestId("pm-instrument-vi-mapper");
    expect(pm.textContent).toContain("field_T");
    fireEvent.click(within(pm).getByTestId("pm-open-instruments"));
    await screen.findByTestId("instrument-window");
  });

  it("INST-2b projects a live observability disconnect without discarding last-known readings", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find((session) => session.sessionId === store.getState().runtime?.controlSessionId)!;
    fireEvent.click(screen.getByTestId("toggle-instrument-window"));
    const window = await screen.findByTestId("instrument-window");
    await within(window).findByTestId("reading-vi-mapper-field_T");
    const lastKnown = within(window).getByTestId("reading-vi-mapper-field_T").textContent;

    act(() => {
      transport.emitForSession("station.health", {
        checkedAt: new Date().toISOString(),
        endpointStatus: "unreachable",
        instruments: [{
          id: "vi-mapper",
          name: "VI mapper",
          status: "failed",
          error: "Live observability disconnected: connection refused",
        }],
        failures: ["Live observability disconnected: connection refused"],
        safetyLock: false,
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
      transport.emitForSession("runtime.failed", {
        component: "live-observability",
        summary: "connection refused",
        recoverable: true,
        affectedSessionId: controlSession.sessionId,
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });

    expect(within(window).getByText("InstrMCP not connected")).toBeTruthy();
    expect(within(window).getByTestId("instrument-health-vi-mapper").textContent).toContain("failed");
    expect(within(window).getByTestId("reading-vi-mapper-field_T").textContent).toBe(lastKnown);
  });

  it("INST-3 floats, drags, resizes, and minimizes via store geometry", async () => {
    const { store } = await renderWorkspace();
    fireEvent.click(screen.getByTestId("toggle-instrument-window"));
    const window = await screen.findByTestId("instrument-window");

    store.moveWindow("instrument", 222, 111);
    await waitFor(() => {
      expect((window as HTMLElement).style.left).toBe("222px");
      expect((window as HTMLElement).style.top).toBe("111px");
    });

    store.resizeWindow("instrument", 500, 360);
    await waitFor(() => {
      expect((window as HTMLElement).style.width).toBe("500px");
      expect((window as HTMLElement).style.height).toBe("360px");
    });

    fireEvent.click(screen.getByTestId("instrument-window-minimize"));
    await waitFor(() => {
      expect(window.className).toContain("qdb-float--minimized");
    });
    expect(within(window).queryByTestId("instrument-meta")).toBeNull();

    fireEvent.click(screen.getByTestId("instrument-window-close"));
    await waitFor(() => {
      expect(screen.queryByTestId("instrument-window")).toBeNull();
    });
  });
});

describe("DASH: Measurement Dashboard", () => {
  it("DASH-1 starts with an Experiment-scoped empty layout and offers all five card kinds", async () => {
    const { store } = await renderWorkspace();
    await store.loadInstrMcpConfig();
    const launcher = screen.getByTestId("toggle-dashboard-window");
    launcher.focus();
    fireEvent.click(launcher);
    const window = await screen.findByTestId("dashboard-window");
    await within(window).findByTestId("dashboard-empty");

    fireEvent.click(within(window).getByTestId("dashboard-add-toggle"));
    const kindSelect = within(window).getByTestId("dashboard-add-kind") as HTMLSelectElement;
    expect([...kindSelect.options].map((option) => option.value)).toEqual([
      "progress",
      "time-series",
      "map-2d",
      "status",
      "reading",
    ]);
    fireEvent.change(kindSelect, { target: { value: "reading" } });
    await waitFor(() => expect(within(window).getByTestId("dashboard-source-instrument")).toBeTruthy());
    const instrumentSelect = within(window).getByTestId("dashboard-source-instrument") as HTMLSelectElement;
    const parameterSelect = within(window).getByTestId("dashboard-source-parameter") as HTMLSelectElement;
    expect([...instrumentSelect.options].map((option) => option.value)).toContain("vi-mapper");
    expect([...parameterSelect.options].map((option) => option.value)).toContain("field_T");
    await waitFor(() => expect(
      [...parameterSelect.options].find((option) => option.value === "field_T")?.textContent,
    ).toBe("Magnetic field · field · field_T · [T]"));
    expect(within(window).queryByRole("textbox", { name: "Card source" })).toBeNull();

    fireEvent.change(kindSelect, { target: { value: "map-2d" } });
    const x = await within(window).findByTestId("dashboard-map-x") as HTMLSelectElement;
    const y = within(window).getByTestId("dashboard-map-y") as HTMLSelectElement;
    const value = within(window).getByTestId("dashboard-map-value") as HTMLSelectElement;
    expect([...x.options].map((option) => option.value)).toContain("vi-mapper#field_T");
    await waitFor(() => expect(
      [...x.options].find((option) => option.value === "vi-mapper#field_T")?.textContent,
    ).toContain("Magnetic field · field · field_T · [T]"));
    expect(x.value).not.toBe(y.value);
    expect(value.value).not.toBe(x.value);
    expect(value.value).not.toBe(y.value);
    expect([...y.options].map((option) => option.value)).not.toContain(x.value);
    expect([...value.options].map((option) => option.value)).not.toContain(x.value);
    expect([...value.options].map((option) => option.value)).not.toContain(y.value);
    expect(within(window).queryByTestId("dashboard-source-measurement")).toBeNull();
    fireEvent.click(within(window).getByTestId("dashboard-window-close"));
    expect(document.activeElement).toBe(launcher);
  });

  it("DASH-1b shows a published measurement automatically until the user creates a layout", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.kernelMode === "control" && session.status === "running",
    )!;
    store.selectSession(experiment, controlSession);
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");

    act(() => {
      transport.emitForSession("measurement.progress", {
        measurementId: "automatic-sweep",
        completed: 9,
        total: 9,
        unit: "points",
        status: "completed",
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
      transport.emitForSession("measurement.series", {
        measurementId: "automatic-sweep",
        channel: "readback_V",
        points: [{ x: -0.2, y: -0.2 }, { x: 0, y: 0 }, { x: 0.2, y: 0.2 }],
        append: false,
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
      transport.emitForSession("measurement.map", {
        measurementId: "automatic-sweep",
        xChannel: "gate_x",
        yChannel: "gate_y",
        valueChannel: "readback_V",
        width: 2,
        height: 2,
        values: [-0.2, 0, 0.1, 0.2],
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });

    const grid = await screen.findByTestId("dashboard-grid");
    expect(grid.textContent).toContain("Measurement progress");
    expect(grid.textContent).toContain("readback_V");
    expect(grid.textContent).toContain("gate_x × gate_y → readback_V");
    expect(store.getState().dashboard.cards).toEqual([]);
    expect(screen.queryByRole("button", { name: /Remove card/ })).toBeNull();
  });

  it("DASH-2 renders all five card kinds from real measurement/readings events", async () => {
    const { store } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.kernelMode === "control" && session.status === "running",
    )!;
    store.selectSession(experiment, controlSession);
    await waitFor(() => expect(store.getState().viewBySession[controlSession.sessionId]?.hydrated).toBe(true));
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");

    // Drive the live stream through the Agent (mock emits the same event
    // families the adapter does), then choose from the discovered sources.
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "run a V-I sweep" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await waitFor(() => expect(store.getState().measurements["vi-sweep"]?.map).toBeTruthy());

    await addCard("progress", "Sweep progress", "measurement:vi-sweep");
    await addCard("time-series", "Lock-in X", "measurement:vi-sweep#lockin_x");
    await addCard("map-2d", "Bias × field", "measurement:vi-sweep");
    await addCard("status", "Run status", "measurement:vi-sweep");
    await addCard("reading", "Field", "instrument:vi-mapper");

    const cards = await screen.findByTestId("dashboard-grid");
    const firstCard = cards.querySelector("[data-testid^='card-card-']");
    expect(firstCard).toBeTruthy();

    // progress card reaches completed 201/201
    await waitFor(() => {
      expect(screen.getByText("201/201 points")).toBeTruthy();
    });
    // time-series card draws an svg path
    await waitFor(() => {
      expect(document.querySelector("svg path")?.getAttribute("d")).toContain("L");
    });
    // map card renders the 8×8 grid
    await waitFor(() => {
      expect(document.querySelectorAll(".qdb-heatmap-cell").length).toBe(64);
    });
    // status card shows measurement completed + safety clear
    await waitFor(() => {
      expect(screen.getByText("measurement completed")).toBeTruthy();
    });
    // reading card shows live field values
    await waitFor(() => {
      const grid = screen.getByTestId("dashboard-grid");
      expect(grid.textContent).toContain("field_T");
    });
  });

  it("DASH-2b labels a bounded live series as truncated", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.kernelMode === "control" && session.status === "running",
    )!;
    store.selectSession(experiment, controlSession);
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");

    act(() => {
      transport.emitForSession("measurement.series", {
        measurementId: "bounded",
        channel: "current",
        points: Array.from({ length: 10_001 }, (_, index) => ({ x: index, y: index / 10 })),
        append: false,
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });

    await addCard("time-series", "Bounded trace", "measurement:bounded#current");

    const warning = await screen.findByText(/Showing latest 10,000 points/);
    expect(warning.textContent).toContain("earlier points truncated");
  });

  it("DASH-2-reading requests and renders the exact selected live Station parameter", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.sessionId === store.getState().runtime?.controlSessionId,
    )!;
    const request = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");

    await addCard("reading", "Field", "instrument:vi-mapper#field_T");
    await waitFor(() => expect(request.mock.calls.some(([value]) => (
      value.method === "dashboard.readbacks.set"
      && JSON.stringify(value.payload).includes('"instrument":"vi-mapper"')
      && JSON.stringify(value.payload).includes('"parameter":"field_T"')
    ))).toBe(true));

    act(() => {
      transport.emitForSession("instrument.readings", {
        checkedAt: new Date().toISOString(),
        readings: [{ instrumentId: "vi-mapper", values: { "snapshot.field_T": 0.125 } }],
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });
    const card = screen.getByText("Field").closest("article")!;
    await waitFor(() => expect(card.textContent).toContain("0.1250"));
    expect(card.textContent).toContain("field_T");
    expect(card.textContent).not.toContain("No live value");

    const emptySubscriptionCalls = () => request.mock.calls.filter(([value]) => (
      value.method === "dashboard.readbacks.set"
      && (value.payload as { readbacks?: unknown[] }).readbacks?.length === 0
    )).length;
    const beforeRemoval = emptySubscriptionCalls();
    fireEvent.click(screen.getByRole("button", { name: "Remove card Field" }));
    await waitFor(() => expect(emptySubscriptionCalls()).toBeGreaterThan(beforeRemoval));
  });

  it("DASH-2-reading resubscribes existing Reading cards when the Dashboard opens", async () => {
    const { store, transport, client } = await renderWorkspace();
    const project = store.getState().project!;
    const experiment = project.experiments[0]!;
    await client.call("dashboard.layout.save", {
      projectId: project.projectId,
      experimentId: experiment.experimentId,
      layout: {
        experimentId: experiment.experimentId,
        name: "Existing readings",
        cards: [{ cardId: "existing-reading", kind: "reading", title: "Field", source: "instrument:vi-mapper#field_T" }],
        updatedAt: null,
      },
    });
    await store.loadDashboardLayout(experiment.experimentId);
    const request = vi.spyOn(transport, "request");

    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByText("Field");

    await waitFor(() => expect(request.mock.calls.some(([value]) => (
      value.method === "dashboard.readbacks.set"
      && JSON.stringify(value.payload).includes('"instrument":"vi-mapper"')
      && JSON.stringify(value.payload).includes('"parameter":"field_T"')
    ))).toBe(true));
  });

  it("DASH-2c safely samples a large valid 2D map instead of freezing the webview", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.kernelMode === "control" && session.status === "running",
    )!;
    store.selectSession(experiment, controlSession);
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");

    act(() => {
      transport.emitForSession("measurement.map", {
        measurementId: "large-map",
        xChannel: "x",
        yChannel: "y",
        valueChannel: "signal",
        width: 128,
        height: 128,
        values: Array.from({ length: 128 * 128 }, (_, index) => index),
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });

    await addCard("map-2d", "Large map", "measurement:large-map");

    await screen.findByText(/display sampled/);
    expect(document.querySelectorAll(".qdb-heatmap-cell")).toHaveLength(4_096);
  });

  it("DASH-2d binds a Station-parameter map card to matching live data", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.kernelMode === "control" && session.status === "running",
    )!;
    store.selectSession(experiment, controlSession);
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");

    fireEvent.click(screen.getByTestId("dashboard-add-toggle"));
    fireEvent.change(screen.getByTestId("dashboard-add-kind"), { target: { value: "map-2d" } });
    fireEvent.change(screen.getByTestId("dashboard-map-x"), { target: { value: "vi-mapper#field_T" } });
    fireEvent.change(screen.getByTestId("dashboard-map-y"), { target: { value: "vi-mapper#vti_K" } });
    fireEvent.change(screen.getByTestId("dashboard-map-value"), { target: { value: "lockin#x_uV" } });
    fireEvent.click(screen.getByText("Add"));

    expect(store.getState().dashboard.cards.at(-1)?.source).toBe(
      "mapping:vi-mapper%23field_T|vi-mapper%23vti_K|lockin%23x_uV",
    );
    expect(await screen.findByText("No 2D data has arrived yet")).toBeTruthy();

    act(() => {
      transport.emitForSession("measurement.map", {
        measurementId: "station-selected-map",
        xChannel: "field_T",
        yChannel: "vti_K",
        valueChannel: "x_uV",
        width: 2,
        height: 2,
        values: [0, 1, 2, 3],
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });

    await screen.findByRole("img", { name: /2D map field_T.*vti_K/ });
  });

  it("DASH-3 saves, restores, and isolates layouts per Experiment via dashboard.layout.*", async () => {
    const { store } = await renderWorkspace();
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");

    await addCard("reading", "Field", "instrument:vi-mapper");
    fireEvent.change(screen.getByTestId("dashboard-name"), { target: { value: "Sweep view" } });
    fireEvent.click(screen.getByTestId("dashboard-save"));
    await waitFor(() => {
      expect(store.getState().dashboard.dirty).toBe(false);
    });
    expect(store.getState().dashboard.name).toBe("Sweep view");

    // Restore on re-selection of the same Experiment.
    await store.loadDashboardLayout("squid-tip-vi-sweep-a1b2c3d4");
    expect(store.getState().dashboard.cards).toHaveLength(1);
    expect(store.getState().dashboard.name).toBe("Sweep view");

    // Isolation: another Experiment has its own (empty) layout.
    const otherExperiment = store.getState().project!.experiments.find(
      (experiment) => experiment.experimentId === "tip-conditioning-e5f6a7b8",
    )!;
    store.selectExperiment(otherExperiment);
    await waitFor(() => expect(store.getState().dashboard.loading).toBe(false));
    expect(store.getState().dashboard.cards).toHaveLength(0);
    expect(store.getState().dashboard.name).toBe("Default layout");
  });

  it("DASH-4 saves a named template for reuse across Experiments", async () => {
    const { store, client, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.sessionId === store.getState().runtime?.controlSessionId,
    )!;
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");

    act(() => {
      transport.emitForSession("measurement.progress", {
        measurementId: "vi-sweep",
        completed: 0,
        total: 201,
        status: "queued",
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });
    await addCard("progress", "Sweep", "measurement:vi-sweep");
    fireEvent.click(screen.getByTestId("dashboard-save"));
    await waitFor(() => expect(store.getState().dashboard.dirty).toBe(false));
    const projectId = store.getState().project!.projectId;
    const firstExperimentId = store.getState().selection.experimentId!;
    const layoutA = (await client.call("dashboard.layout.get", { projectId, experimentId: firstExperimentId })).layout!;
    fireEvent.change(screen.getByTestId("dashboard-template-name"), { target: { value: "standard-sweep" } });
    fireEvent.click(screen.getByTestId("dashboard-save-template"));
    await waitFor(() => {
      expect(store.getState().dashboardTemplates[0]?.name).toBe("standard-sweep");
    });

    const otherExperiment = store.getState().project!.experiments.find(
      (experiment) => experiment.experimentId === "tip-conditioning-e5f6a7b8",
    )!;
    store.selectExperiment(otherExperiment);
    await waitFor(() => expect(store.getState().dashboard.loading).toBe(false));
    fireEvent.change(screen.getByTestId("dashboard-template-select"), { target: { value: "standard-sweep" } });
    fireEvent.click(screen.getByTestId("dashboard-apply-template"));
    await waitFor(() => expect(store.getState().dashboard.cards).toHaveLength(1));
    expect(store.getState().dashboard.templateName).toBe("standard-sweep");

    const before = (await client.call("dashboard.template.list", { projectId })).templates[0]!;
    await addCard("status", "Station", "station:current");
    fireEvent.click(screen.getByTestId("dashboard-save"));
    await waitFor(() => expect(store.getState().dashboard.dirty).toBe(false));
    const after = (await client.call("dashboard.template.list", { projectId })).templates[0]!;
    expect(after.cards).toEqual(before.cards);
    await store.loadDashboardLayout(otherExperiment.experimentId);
    expect(store.getState().dashboard.cards).toHaveLength(2);
    expect((await client.call("dashboard.layout.get", { projectId, experimentId: firstExperimentId })).layout).toEqual(layoutA);

    fireEvent.change(screen.getByTestId("dashboard-template-name"), { target: { value: "standard-sweep" } });
    fireEvent.click(screen.getByTestId("dashboard-save-template"));
    const overwrite = await screen.findByTestId("dashboard-template-overwrite-confirm");
    fireEvent.click(within(overwrite).getByTestId("dashboard-template-overwrite-yes"));
    await waitFor(async () => {
      const replaced = (await client.call("dashboard.template.list", { projectId })).templates[0]!;
      expect(replaced.cards).toHaveLength(2);
    });
  });
});

describe("EXIT: /exit guard", () => {
  it("EXIT-1 consumes experiment.exit.requested and agent.view.clear; confirm stops, cancel keeps running", async () => {
    const { store } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find((session) => session.kernelMode === "control" && session.status === "running")!;
    store.selectSession(experiment, controlSession);
    await waitFor(() => expect(store.getState().viewBySession[controlSession.sessionId]?.hydrated).toBe(true));
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "/exit" } });
    fireEvent.click(screen.getByTestId("send-button"));

    const banner = await screen.findByTestId("exit-request-banner");
    expect(banner.textContent).toContain("safety-finalization");

    // view.clear emptied the transcript.
    await waitFor(() => {
      expect(store.getState().stream).toHaveLength(0);
    });

    fireEvent.click(screen.getByTestId("exit-cancel"));
    expect(screen.queryByTestId("exit-request-banner")).toBeNull();

    // Again — this time confirm, which runs experiment.stop.
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "/exit" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("exit-request-banner");
    fireEvent.click(screen.getByTestId("exit-confirm"));
    await screen.findByTestId("toast-info");
    expect(screen.queryByTestId("exit-request-banner")).toBeNull();
  });
});

/**
 * Slice D verification gaps against the existing INST/DASH coverage: safety
 * lock projection, measurement/series retention disclosures, the control-owner
 * line, and degraded/stale vocabulary. INST-1/1b/2b and DASH-2b already cover
 * live bounds classification, task-ownership survival, disconnect projection,
 * and per-channel point truncation — those facets are not re-tested here.
 */
describe("D: observability verification gaps", () => {
  it("D-1 a safety lock shows LOCKED on the dashboard status card and lock state across the workspace", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.sessionId === store.getState().runtime?.controlSessionId,
    )!;

    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");
    await addCard("status", "Station status", "station:current");
    fireEvent.click(screen.getByTestId("toggle-instrument-window"));
    const instrumentWindow = await screen.findByTestId("instrument-window");
    await within(instrumentWindow).findByTestId("reading-vi-mapper-field_T");

    act(() => {
      transport.emitForSession("safety.locked", {
        operationId: "op-lock-1",
        failedInstruments: ["nanonis"],
        lastReadings: { field_T: 0.0004, vti_K: 4.21 },
        summary: "Safety state unknown — finalization readbacks failed.",
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });

    // Dashboard status card names the lock; the topbar and banner agree.
    const statusCard = store.getState().dashboard.cards.find((card) => card.kind === "status")!;
    const card = await screen.findByTestId(`card-${statusCard.cardId}`);
    expect(within(card).getByText("Safety")).toBeTruthy();
    expect(within(card).getByText("LOCKED")).toBeTruthy();
    expect(screen.getByTestId("runtime-safety-lock").textContent).toContain("Safety lock — hardware writes blocked");
    expect(screen.getByTestId("safety-lock-banner").textContent).toContain("nanonis");

    // Reads stay honestly available under the lock; control ownership remains.
    expect(within(instrumentWindow).getByTestId("reading-vi-mapper-field_T")).toBeTruthy();
    expect(screen.getByTestId("safety-strip-owner").textContent).toContain("Control: SQUID tip V-I sweep");
  });

  it("D-2 the measurement retention disclosure names the live retention bound", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.sessionId === store.getState().runtime?.controlSessionId,
    )!;
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");
    expect(screen.queryByTestId("dashboard-measurements-truncated")).toBeNull();

    act(() => {
      for (let index = 0; index < 257; index += 1) {
        transport.emitForSession("measurement.progress", {
          measurementId: `sweep-${index}`,
          completed: 1,
          total: 1,
          status: "completed",
        }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
      }
    });

    const disclosure = await screen.findByTestId("dashboard-measurements-truncated");
    expect(disclosure.textContent).toContain("256");
    expect(disclosure.textContent).toContain("saved data artifacts");
  });

  it("D-3 the Instrument List owner line names the control Experiment/Session and survives a historical view", async () => {
    const { store } = await renderWorkspace();
    fireEvent.click(screen.getByTestId("toggle-instrument-window"));
    const window = await screen.findByTestId("instrument-window");
    expect(window.textContent).toContain("Control squid-tip-vi-sweep-a1b2c3d4 · desk-session-08");

    // Viewing a different, historical Experiment must not move the owner line
    // (the running-task association is covered by INST-1b).
    store.selectExperiment(store.getState().project!.experiments[1]!);
    await waitFor(() => {
      expect(screen.getByTestId("experiment-current").textContent).toContain("Tip conditioning");
    });
    expect(window.textContent).toContain("Control squid-tip-vi-sweep-a1b2c3d4 · desk-session-08");
  });

  it("D-4 a degraded instrument shows its error text, and a disconnect renders stale copy", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.sessionId === store.getState().runtime?.controlSessionId,
    )!;
    fireEvent.click(screen.getByTestId("toggle-instrument-window"));
    const window = await screen.findByTestId("instrument-window");

    // The fixture Station health check reported nanonis degraded with an error.
    await within(window).findByTestId("instrument-nanonis");
    await waitFor(() => {
      expect(within(window).getByTestId("instrument-health-nanonis").textContent).toContain("degraded");
    });
    expect(window.textContent).toContain("heartbeat slow");

    // instrMCP ≠ connected ⇒ honest stale copy (last-known readings, no freshness claim).
    act(() => {
      transport.emitForSession("runtime.failed", {
        component: "live-observability",
        summary: "connection refused",
        recoverable: true,
        affectedSessionId: controlSession.sessionId,
      }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
    });
    expect(within(window).getByTestId("instrument-updated").textContent).toContain("stale");
  });

  it("D-5 a time-series card discloses channel-level retention eviction", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments[0]!;
    const controlSession = experiment.sessions.find(
      (session) => session.sessionId === store.getState().runtime?.controlSessionId,
    )!;
    fireEvent.click(screen.getByTestId("toggle-dashboard-window"));
    await screen.findByTestId("dashboard-empty");

    act(() => {
      for (let index = 0; index <= 512; index += 1) {
        transport.emitForSession("measurement.series", {
          measurementId: "multi",
          channel: `ch-${index}`,
          points: [{ x: 0, y: index }, { x: 1, y: index + 1 }],
          append: false,
        }, { experimentId: experiment.experimentId, sessionId: controlSession.sessionId });
      }
    });

    await addCard("time-series", "Channel sweep", "measurement:multi#ch-512");

    // The oldest channel fell outside the retention window — the card says so.
    await screen.findByText(/Older channels are outside the live retention window/);
  });
});
