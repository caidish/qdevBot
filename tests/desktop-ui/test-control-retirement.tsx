// @vitest-environment jsdom
/**
 * S12 UI (PM ruling 2026-10-01): after a safety lock resolved with a corrected
 * Station, the old Experiment offers no control start and no control resume,
 * the UI says why, and read-only use (analysis) stays available. Tutorial
 * included. The mock transport mirrors the backend guard.
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import {
  DesktopStore,
  RETIRED_CONTROL_REASON,
  StoreProvider,
} from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { fixtureStations } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import { DESKTOP_SCHEMA_VERSION } from "../../desktop/webview/src/transport/types";
import type { DesktopRequest } from "../../src/desktop/contract";

afterEach(() => cleanup());

function correctedStation(name = "Corrected SQUID Lab") {
  const base = fixtureStations()[0]!;
  return {
    ...base,
    stationId: "station-sim-corrected",
    name,
    snapshotId: undefined,
    runtimeFingerprintHash: "f".repeat(64),
    controlDescriptorHash: "sha256:corrected-safety-plan",
  };
}

async function renderApp(transport: MockTransport) {
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  return { store, transport };
}

async function resolveWithCorrectedStation(stationId: string) {
  fireEvent.click(screen.getByTestId("safety-reconcile"));
  fireEvent.change(screen.getByTestId("safety-recovery-station"), { target: { value: stationId } });
  fireEvent.click(screen.getByTestId("safety-recovery-acceptance-confirm"));
  fireEvent.change(screen.getByTestId("safety-recovery-acceptance-evidence"), {
    target: { value: "Virtual safe-value acceptance, 2026-10-01" },
  });
  fireEvent.click(screen.getByTestId("safety-reconcile-confirm"));
  await screen.findByText("Station safe; use the corrected Station");
}

function rawRequest(method: string, payload: unknown): DesktopRequest {
  return {
    schemaVersion: DESKTOP_SCHEMA_VERSION,
    requestId: `raw-${method}`,
    sessionId: null,
    method,
    payload,
  } as unknown as DesktopRequest;
}

describe("S12 UI: an Experiment recovered with a corrected Station is closed to control", () => {
  it("disables control start and Continue Session with the reason, keeps analysis, and the backend mirror refuses", async () => {
    const corrected = correctedStation();
    const { store, transport } = await renderApp(new MockTransport({
      latency: 0,
      stations: [...fixtureStations(), corrected],
    }));
    fireEvent.click(screen.getByTestId("exp-estop"));
    fireEvent.click(await screen.findByTestId("estop-confirm-yes"));
    await screen.findByTestId("safety-lock-banner");
    const experiment = store.getState().project!.experiments.find(
      (candidate) => candidate.experimentId === store.getState().selection.experimentId,
    )!;
    const controlSession = experiment.sessions.find((session) => session.kernelMode === "control")!;

    await resolveWithCorrectedStation(corrected.stationId);
    expect(store.getState().safety?.retiredControlExperiments).toEqual([
      expect.objectContaining({
        experimentId: experiment.experimentId,
        reason: "corrected-station-recovery",
        recoveryStationId: corrected.stationId,
      }),
    ]);

    // Experiment bar: control start disabled, reason shown.
    const startControl = screen.getByTestId("exp-start-control") as HTMLButtonElement;
    expect(startControl.disabled).toBe(true);
    expect(screen.getByTestId("exp-control-blocked").textContent).toBe(RETIRED_CONTROL_REASON);

    // Agent pane: the old control Session is readable but has no Continue Session.
    act(() => store.selectSession(store.getState().project!.experiments.find(
      (candidate) => candidate.experimentId === experiment.experimentId,
    )!, controlSession));
    expect((await screen.findByTestId("session-control-retired")).textContent).toContain(RETIRED_CONTROL_REASON);
    expect(screen.queryByTestId("session-resume")).toBeNull();

    // Store actions refuse without contacting the backend.
    const requestSpy = vi.spyOn(transport, "request");
    await expect(store.resumeSession(experiment, controlSession)).resolves.toBe(false);
    await expect(store.startExperiment(experiment, "control")).resolves.toBe(false);
    expect(requestSpy.mock.calls.map(([request]) => request.method)).not.toContain("session.resume");
    expect(requestSpy.mock.calls.map(([request]) => request.method)).not.toContain("experiment.start");

    // The backend mirror refuses a forged request too.
    const forgedResume = await transport.request(rawRequest("session.resume", {
      sessionRef: controlSession.qdevbotSessionRef,
      sourceSessionId: controlSession.sessionId,
      projectPath: store.getState().project!.path,
      experimentId: experiment.experimentId,
    }));
    expect(forgedResume).toMatchObject({ ok: false, error: { code: "CONTROL_RETIRED" } });
    const forgedStart = await transport.request(rawRequest("experiment.start", {
      projectId: store.getState().project!.projectId,
      experimentId: experiment.experimentId,
      kernelMode: "control",
      model: "openai/gpt-5.6-terra",
    }));
    expect(forgedStart).toMatchObject({ ok: false, error: { code: "CONTROL_RETIRED" } });

    // Read-only use stays available: an analysis Session on the old Experiment.
    requestSpy.mockClear();
    fireEvent.click(screen.getByTestId("exp-start-analysis"));
    await waitFor(() => {
      const start = requestSpy.mock.calls.map(([request]) => request).find((request) => request.method === "experiment.start");
      expect(start?.payload).toMatchObject({ experimentId: experiment.experimentId, kernelMode: "analysis" });
    });

    // A later safety event does not drop the persisted retirement.
    act(() => {
      transport.emitForSession("safety.resolved", {
        experimentId: experiment.experimentId,
        verificationReadbacks: {},
      }, { experimentId: experiment.experimentId, sessionId: null });
    });
    expect(store.getState().safety?.retiredControlExperiments?.[0]?.experimentId).toBe(experiment.experimentId);
  });

  it("applies to the Tutorial: no Resume Tutorial Session after a corrected-Station recovery", async () => {
    const corrected = correctedStation("Corrected Tutorial Station");
    const transport = new MockTransport({ latency: 0, stations: [...fixtureStations(), corrected] });
    const { store } = await renderApp(transport);
    fireEvent.click(screen.getByTestId("nav-home"));
    fireEvent.click(await screen.findByTestId("close-active-project"));
    if (store.getState().runtime?.controlExperimentId) {
      fireEvent.click(await screen.findByTestId("close-stop-close"));
    }
    await screen.findByTestId("recent-projects");
    fireEvent.click(screen.getByTestId("action-tutorial"));
    await screen.findByTestId("run-tutorial");
    fireEvent.click(screen.getByTestId("run-tutorial-button"));
    await screen.findByTestId("tutorial-guide");
    fireEvent.click(screen.getByTestId("tutorial-start-control"));
    await waitFor(() => {
      expect(screen.getByTestId("tutorial-phase").textContent).toContain("Control is ready");
    }, { timeout: 4000 });
    const journey = store.getState().tutorial!;

    await store.emergencyStop(journey.experimentId, "Tutorial safety regression");
    await screen.findByTestId("safety-lock-banner");
    await resolveWithCorrectedStation(corrected.stationId);

    expect(screen.queryByTestId("tutorial-resume")).toBeNull();
    expect(screen.getByTestId("tutorial-control-retired").textContent).toContain(RETIRED_CONTROL_REASON);
    const tutorialSession = store.getState().project!.experiments
      .find((candidate) => candidate.experimentId === journey.experimentId)!
      .sessions.find((session) => session.sessionId === journey.sessionId)!;
    const requestSpy = vi.spyOn(transport, "request");
    await expect(store.resumeSession(
      store.getState().project!.experiments.find((candidate) => candidate.experimentId === journey.experimentId)!,
      tutorialSession,
    )).resolves.toBe(false);
    expect(requestSpy.mock.calls.map(([request]) => request.method)).not.toContain("session.resume");
  });
});
