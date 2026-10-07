// @vitest-environment jsdom
/**
 * S12 UI (PM ruling 2026-10-01: "a corrected recovery Station was chosen ->
 * start a new Experiment with it"). After the check, the recovery banner's
 * primary action opens the New Experiment flow with the corrected Station
 * preselected; ONE researcher confirmation creates the Experiment and starts
 * its control Session. Nothing is created without that click.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopStationSummary } from "../../src/desktop/contract";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { fixtureStations } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

afterEach(() => cleanup());

function correctedStation(extra: Partial<DesktopStationSummary> = {}): DesktopStationSummary {
  return {
    ...fixtureStations()[0]!,
    stationId: "station-sim-corrected",
    name: "Corrected SQUID Lab",
    snapshotId: undefined,
    runtimeFingerprintHash: "f".repeat(64),
    controlDescriptorHash: "sha256:corrected-safety-plan",
    ...extra,
  };
}

async function lockedThenRecoveredWithCorrectedStation(corrected: DesktopStationSummary) {
  const transport = new MockTransport({ latency: 0, stations: [...fixtureStations(), corrected] });
  const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  const failed = store.getState().project!.experiments.find(
    (candidate) => candidate.experimentId === store.getState().selection.experimentId,
  )!;
  fireEvent.click(screen.getByTestId("exp-estop"));
  fireEvent.click(await screen.findByTestId("estop-confirm-yes"));
  await screen.findByTestId("safety-lock-banner");
  const requestSpy = vi.spyOn(transport, "request");
  fireEvent.click(screen.getByTestId("safety-reconcile"));
  fireEvent.change(screen.getByTestId("safety-recovery-station"), { target: { value: corrected.stationId } });
  fireEvent.click(screen.getByTestId("safety-recovery-acceptance-confirm"));
  fireEvent.change(screen.getByTestId("safety-recovery-acceptance-evidence"), {
    target: { value: "Virtual safe-value acceptance, 2026-10-01" },
  });
  fireEvent.click(screen.getByTestId("safety-reconcile-confirm"));
  await screen.findByText("Station safe; use the corrected Station");
  return { store, transport, failed, requestSpy };
}

function methods(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.map(([request]) => (request as { method: string }).method);
}

describe("S12 UI: the recovery banner starts a NEW Experiment with the corrected Station", () => {
  it("opens the New Experiment flow preselected with the corrected Station and one confirmation creates and starts it", async () => {
    const corrected = correctedStation();
    const { store, failed, requestSpy } = await lockedThenRecoveredWithCorrectedStation(corrected);

    const banner = await screen.findByTestId("corrected-station-banner");
    expect(banner.textContent).toContain(failed.name);
    expect(banner.textContent).toContain(corrected.name);
    // Nothing is created or started by the recovery itself.
    expect(methods(requestSpy)).not.toContain("experiment.create");
    expect(methods(requestSpy)).not.toContain("experiment.start");

    fireEvent.click(within(banner).getByTestId("corrected-station-new-experiment"));
    const dialog = await screen.findByTestId("experiment-create");
    const station = within(dialog).getByTestId("exp-create-station") as HTMLSelectElement;
    expect(station.value).toBe(corrected.stationId);
    expect(station.value).not.toBe(failed.stationId);
    expect(station.disabled).toBe(true);
    expect((within(dialog).getByTestId("exp-create-name") as HTMLInputElement).value)
      .toBe(`${failed.name} (corrected Station)`);
    const submit = within(dialog).getByTestId("exp-create-submit");
    expect(submit.textContent).toBe("Create and start control Session");
    // Opening the flow still created nothing.
    expect(methods(requestSpy)).not.toContain("experiment.create");

    fireEvent.click(submit);
    await waitFor(() => expect(methods(requestSpy)).toContain("experiment.start"));
    const calls = requestSpy.mock.calls.map(([request]) => request as { method: string; payload: Record<string, unknown> });
    const create = calls.find((request) => request.method === "experiment.create")!;
    expect(create.payload).toMatchObject({ stationId: corrected.stationId, name: `${failed.name} (corrected Station)` });
    const created = store.getState().project!.experiments.find(
      (candidate) => candidate.name === `${failed.name} (corrected Station)`,
    )!;
    expect(created.experimentId).not.toBe(failed.experimentId);
    const start = calls.find((request) => request.method === "experiment.start")!;
    expect(start.payload).toMatchObject({ experimentId: created.experimentId, kernelMode: "control" });
    expect(methods(requestSpy).indexOf("experiment.create")).toBeLessThan(methods(requestSpy).indexOf("experiment.start"));
    // The old Experiment is never resumed or restarted.
    expect(methods(requestSpy)).not.toContain("session.resume");
    expect(calls.filter((request) => request.method === "experiment.start")
      .every((request) => request.payload.experimentId !== failed.experimentId)).toBe(true);
    await waitFor(() => expect(screen.queryByTestId("experiment-create")).toBeNull());
    expect(screen.queryByTestId("corrected-station-banner")).toBeNull();
    expect(store.getState().selection.experimentId).toBe(created.experimentId);
  });

  it("carries the corrected Station's safety acceptance into the same single confirmation", async () => {
    const corrected = correctedStation({
      safetyProvider: { providerId: "qdevbot.lab-safety-provider", providerRevision: "e".repeat(64) },
    });
    const { requestSpy } = await lockedThenRecoveredWithCorrectedStation(corrected);
    fireEvent.click(await screen.findByTestId("corrected-station-new-experiment"));
    const dialog = await screen.findByTestId("experiment-create");
    const submit = within(dialog).getByTestId("exp-create-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(within(dialog).getByTestId("exp-create-safety-confirm"));
    fireEvent.change(within(dialog).getByTestId("exp-create-safety-evidence"), {
      target: { value: "LAB-2026-1001 corrected plan check" },
    });
    fireEvent.click(within(dialog).getByTestId("exp-create-identity-consent"));
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await waitFor(() => expect(methods(requestSpy)).toContain("experiment.start"));
    const start = requestSpy.mock.calls
      .map(([request]) => request as { method: string; payload: Record<string, unknown> })
      .find((request) => request.method === "experiment.start")!;
    expect(start.payload).toMatchObject({
      kernelMode: "control",
      confirmIdentityQueries: true,
      confirmSafetyProvider: true,
      manualSafetyEvidence: "LAB-2026-1001 corrected plan check",
    });
  });

  it("creates nothing on Cancel, and later offers the corrected Station instead of the old frozen one", async () => {
    const corrected = correctedStation();
    const { failed, requestSpy } = await lockedThenRecoveredWithCorrectedStation(corrected);

    fireEvent.click(await screen.findByTestId("corrected-station-new-experiment"));
    fireEvent.click(within(await screen.findByTestId("experiment-create")).getByTestId("exp-create-cancel"));
    expect(screen.queryByTestId("experiment-create")).toBeNull();
    fireEvent.click(screen.getByTestId("corrected-station-dismiss"));
    expect(screen.queryByTestId("corrected-station-banner")).toBeNull();
    expect(methods(requestSpy)).not.toContain("experiment.create");
    expect(methods(requestSpy)).not.toContain("experiment.start");

    // Plain New Experiment while the retired Experiment is selected: the
    // corrected Station is preselected, not the old frozen Station.
    fireEvent.click(screen.getByTestId("exp-new"));
    let dialog = await screen.findByTestId("experiment-create");
    expect((within(dialog).getByTestId("exp-create-station") as HTMLSelectElement).value).toBe(corrected.stationId);
    expect(within(dialog).getByTestId("exp-create-submit").textContent).toBe("Create");
    fireEvent.click(within(dialog).getByTestId("exp-create-cancel"));

    // The Experiment bar keeps offering the corrected flow after the banner is gone.
    fireEvent.click(screen.getByTestId("exp-start-corrected"));
    dialog = await screen.findByTestId("experiment-create");
    expect((within(dialog).getByTestId("exp-create-station") as HTMLSelectElement).value).toBe(corrected.stationId);
    expect(within(dialog).getByTestId("exp-create-submit").textContent).toBe("Create and start control Session");
    expect(failed.stationId).not.toBe(corrected.stationId);
  });
});
