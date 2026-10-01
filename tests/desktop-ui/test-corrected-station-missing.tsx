// @vitest-environment jsdom
/**
 * S12 recovery flow when the corrected Station has left the Station Library
 * (removed, or deleted/archived): the store refuses to open the "create and
 * start" flow with a toast, and an already open dialog shows the reason and
 * disables submit. It never falls back to another Station behind the locked
 * selector.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopRequest, DesktopResponse, DesktopStationSummary } from "../../src/desktop/contract";
import { App } from "../../desktop/webview/src/app/App";
import {
  CORRECTED_STATION_UNAVAILABLE_REASON,
  DesktopStore,
  StoreProvider,
} from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { fixtureStations } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

afterEach(() => cleanup());

const corrected: DesktopStationSummary = {
  ...fixtureStations()[0]!,
  stationId: "station-sim-corrected",
  name: "Corrected SQUID Lab",
  snapshotId: undefined,
  runtimeFingerprintHash: "f".repeat(64),
  controlDescriptorHash: "sha256:corrected-safety-plan",
};

/** Mock whose Station Library can lose a Station entirely (record removed). */
class LibraryTransport extends MockTransport {
  readonly removed = new Set<string>();
  override async request(request: DesktopRequest): Promise<DesktopResponse> {
    const response = await super.request(request);
    if (request.method === "station.list" && response.ok) {
      const payload = response.payload as { stations: DesktopStationSummary[] };
      return {
        ...response,
        payload: { stations: payload.stations.filter((station) => !this.removed.has(station.stationId)) },
      } as DesktopResponse;
    }
    return response;
  }
}

async function recoveredWithCorrectedStation() {
  const transport = new LibraryTransport({ latency: 0, stations: [...fixtureStations(), corrected] });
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
  fireEvent.click(screen.getByTestId("safety-reconcile"));
  fireEvent.change(screen.getByTestId("safety-recovery-station"), { target: { value: corrected.stationId } });
  fireEvent.click(screen.getByTestId("safety-recovery-acceptance-confirm"));
  fireEvent.change(screen.getByTestId("safety-recovery-acceptance-evidence"), {
    target: { value: "Virtual safe-value acceptance, 2026-10-01" },
  });
  fireEvent.click(screen.getByTestId("safety-reconcile-confirm"));
  await screen.findByTestId("corrected-station-banner");
  const requestSpy = vi.spyOn(transport, "request");
  return { store, transport, failed, requestSpy };
}

function methods(spy: ReturnType<typeof vi.spyOn>): string[] {
  return spy.mock.calls.map(([request]) => (request as { method: string }).method);
}

describe("S12 recovery flow with the corrected Station gone from the Station Library", () => {
  it.each([
    ["removed from the library", async (store: DesktopStore, transport: LibraryTransport) => {
      transport.removed.add(corrected.stationId);
      await store.loadStations();
    }],
    ["deleted in the library", async (store: DesktopStore) => {
      await store.manageStation(corrected, "delete");
    }],
  ] as const)("shows a toast instead of opening the flow when the Station was %s", async (_label, loseStation) => {
    const { store, transport, failed, requestSpy } = await recoveredWithCorrectedStation();
    await act(async () => {
      await loseStation(store, transport);
    });

    fireEvent.click(screen.getByTestId("corrected-station-new-experiment"));
    const toast = await screen.findByText("Corrected Station unavailable");
    expect(toast.closest("[data-testid^='toast-']")?.textContent).toContain(CORRECTED_STATION_UNAVAILABLE_REASON);
    expect(screen.queryByTestId("experiment-create")).toBeNull();
    expect(store.getState().newExperimentRequest).toBeNull();

    // The Experiment bar's entry point refuses the same way.
    fireEvent.click(screen.getByTestId("exp-start-corrected"));
    expect(screen.queryByTestId("experiment-create")).toBeNull();
    expect(methods(requestSpy)).not.toContain("experiment.create");
    expect(methods(requestSpy)).not.toContain("experiment.start");
    expect(store.getState().selection.experimentId).toBe(failed.experimentId);
  });

  it("shows the reason and disables submit when the Station disappears while the dialog is open", async () => {
    const { store, transport, requestSpy } = await recoveredWithCorrectedStation();
    fireEvent.click(screen.getByTestId("corrected-station-new-experiment"));
    const dialog = await screen.findByTestId("experiment-create");
    const station = within(dialog).getByTestId("exp-create-station") as HTMLSelectElement;
    expect(station.value).toBe(corrected.stationId);
    expect(within(dialog).queryByTestId("exp-create-corrected-missing")).toBeNull();

    await act(async () => {
      transport.removed.add(corrected.stationId);
      await store.loadStations();
    });

    expect(within(dialog).getByTestId("exp-create-corrected-missing").textContent)
      .toBe(CORRECTED_STATION_UNAVAILABLE_REASON);
    const submit = within(dialog).getByTestId("exp-create-submit") as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    // The locked selector does not show any other Station instead.
    const ready = fixtureStations().filter((candidate) => candidate.controlReadiness === "ready");
    expect(ready.length).toBeGreaterThan(0);
    for (const candidate of ready) expect(station.value).not.toBe(candidate.stationId);
    fireEvent.submit(dialog);
    await waitFor(() => expect(screen.getByTestId("experiment-create")).toBeTruthy());
    expect(methods(requestSpy)).not.toContain("experiment.create");
    expect(methods(requestSpy)).not.toContain("experiment.start");
  });

  it("opens the dialog without the corrected Station only to show the reason, never another Station", async () => {
    const { store, transport, requestSpy } = await recoveredWithCorrectedStation();
    // The request was made while the Station existed; it vanished before the dialog mounted.
    transport.removed.add(corrected.stationId);
    await act(async () => {
      await store.loadStations();
    });
    act(() => {
      (store as unknown as { set(partial: object): void }).set({
        newExperimentRequest: { stationId: corrected.stationId, startControl: true },
      });
    });
    const dialog = await screen.findByTestId("experiment-create");
    expect((within(dialog).getByTestId("exp-create-station") as HTMLSelectElement).value).toBe("");
    expect(within(dialog).getByTestId("exp-create-corrected-missing").textContent)
      .toBe(CORRECTED_STATION_UNAVAILABLE_REASON);
    expect((within(dialog).getByTestId("exp-create-submit") as HTMLButtonElement).disabled).toBe(true);
    expect(methods(requestSpy)).not.toContain("experiment.create");
  });
});
