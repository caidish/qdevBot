// @vitest-environment jsdom
/**
 * PROBE tests (UI-only mock): station.driver.probe against a promoted Library
 * Station. The v2 honesty contract is absolute: an "observed" probe means ONLY
 * static inspection verified + sandbox clean-exit — import completion is never
 * authenticated, so the UI must never render the probe itself as
 * passed/verified or green. A probe without exact execution authorization
 * cannot change the Station's controlReadiness.
 *
 * Query discipline: the probe refresh (station.list reload) unmounts the
 * station list behind a "Loading Stations…" swap, so every assertion re-queries
 * from the persistent welcome-stations panel — never a pre-probe row element.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { FIXTURE_PROMOTED_STATION_REVISION_ID } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

const STATION_ID = `qdst_${FIXTURE_PROMOTED_STATION_REVISION_ID}`;

afterEach(() => cleanup());

async function renderStations(transport = new MockTransport({ latency: 0 })) {
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  fireEvent.click(screen.getByTestId("nav-home"));
  await screen.findByTestId("recent-projects");
  fireEvent.click(screen.getByTestId("action-stations"));
  const panel = await screen.findByTestId("welcome-stations");
  return { store, transport, panel };
}

describe("PROBE: Station driver probe honesty", () => {
  it("PROBE-1 an observed probe without execution authorization renders a warning badge and never green/passed/ready", async () => {
    const { panel } = await renderStations();
    fireEvent.click(within(panel).getByTestId(`station-probe-run-${STATION_ID}`));
    await waitFor(() => {
      expect(within(panel).getByTestId(`station-driver-${STATION_ID}-mock_dmm`).textContent).toBe(
        "mock_dmm probe:observed",
      );
    });

    // Status and per-driver evidence render verbatim.
    const subrow = within(panel).getByTestId(`station-probe-${STATION_ID}`);
    expect(within(subrow).getByTestId(`station-probe-status-${STATION_ID}`).textContent).toBe("driver probe: observed");
    expect(within(subrow).getByTestId(`station-probe-driver-${STATION_ID}-mock_dmm`).textContent).toBe(
      "mock_dmm static:verified sandbox:clean-exit",
    );

    // The observed badge is the warning tone — never the ok/green one.
    const badge = within(panel).getByTestId(`station-driver-${STATION_ID}-mock_dmm`);
    expect(badge.className).toContain("qdb-tag--warn");
    expect(badge.className).not.toContain("qdb-tag--ok");
    expect(subrow.querySelector(".qdb-tag--ok")).toBeNull();

    // The mandated caveat is visible, and no ready/passed vocabulary exists.
    expect(within(subrow).getByTestId(`station-probe-note-${STATION_ID}`).textContent).toContain(
      "Import completion cannot be authenticated",
    );
    const row = within(panel).getByTestId(`station-${STATION_ID}`);
    expect(row.textContent).not.toContain("passed");
    expect(within(row).getByTestId(`station-readiness-${STATION_ID}`).textContent).not.toBe("ready");
  });

  it("PROBE-2 trustedImportCompletion: false renders verbatim", async () => {
    const { panel } = await renderStations();
    fireEvent.click(within(panel).getByTestId(`station-probe-run-${STATION_ID}`));
    const trust = await within(panel).findByTestId(`station-probe-trust-${STATION_ID}`);
    expect(trust.textContent).toBe("trustedImportCompletion: false");
  });

  it("PROBE-3 a failed probe renders danger with the failure code, and drivers show failed", async () => {
    const transport = new MockTransport({ latency: 0 });
    transport.nextDriverProbeOutcome = "failed";
    const { panel } = await renderStations(transport);

    fireEvent.click(within(panel).getByTestId(`station-probe-run-${STATION_ID}`));
    await waitFor(() => {
      expect(within(panel).getByTestId(`station-driver-${STATION_ID}-mock_dmm`).textContent).toBe("mock_dmm probe:failed");
    });

    const badge = within(panel).getByTestId(`station-driver-${STATION_ID}-mock_dmm`);
    expect(badge.className).toContain("qdb-tag--danger");
    const subrow = within(panel).getByTestId(`station-probe-${STATION_ID}`);
    const status = within(subrow).getByTestId(`station-probe-status-${STATION_ID}`);
    expect(status.textContent).toBe("driver probe: failed");
    expect(status.className).toContain("qdb-tag--danger");
    expect(within(subrow).getByTestId(`station-probe-driver-${STATION_ID}-mock_dmm`).textContent).toBe(
      "mock_dmm static:failed sandbox:not-run",
    );
    const note = within(subrow).getByTestId(`station-probe-note-${STATION_ID}`);
    expect(note.textContent).toContain("Driver probe failed (driver-import-failed)");
    expect(note.textContent).toContain("driver-unverified");
  });

  it("PROBE-4 an observed probe without execution authorization does not change controlReadiness", async () => {
    const { store, panel } = await renderStations();
    const row = await within(panel).findByTestId(`station-${STATION_ID}`);
    expect(within(row).getByTestId(`station-readiness-${STATION_ID}`).textContent).toBe("driver-unverified");

    fireEvent.click(within(row).getByTestId(`station-probe-run-${STATION_ID}`));
    await waitFor(() => {
      expect(within(panel).getByTestId(`station-driver-${STATION_ID}-mock_dmm`).textContent).toBe(
        "mock_dmm probe:observed",
      );
    });

    const refreshed = within(panel).getByTestId(`station-${STATION_ID}`);
    expect(within(refreshed).getByTestId(`station-readiness-${STATION_ID}`).textContent).toBe("driver-unverified");
    expect(store.getState().stations.find((station) => station.stationId === STATION_ID)?.controlReadiness).toBe(
      "driver-unverified",
    );
  });

  it("PROBE-5 not-run and stale driver badges render neutral, with no ready claim", async () => {
    const { panel } = await renderStations();
    const row = await within(panel).findByTestId(`station-${STATION_ID}`);

    const notRun = within(row).getByTestId(`station-driver-${STATION_ID}-mock_dmm`);
    expect(notRun.textContent).toBe("mock_dmm probe:not-run");
    expect(notRun.className).toBe("qdb-tag");
    const stale = within(row).getByTestId(`station-driver-${STATION_ID}-mock_lockin`);
    expect(stale.textContent).toBe("mock_lockin probe:stale");
    expect(stale.className).toBe("qdb-tag");

    // No probe evidence yet: no subrow, no ready/observed claims.
    expect(within(row).queryByTestId(`station-probe-${STATION_ID}`)).toBeNull();
    expect(within(row).getByTestId(`station-readiness-${STATION_ID}`).textContent).not.toBe("ready");
  });

  it("PROBE-6 a probe recorded before execution authorization becomes stale and must be rerun", async () => {
    const { store, panel } = await renderStations();
    fireEvent.click(within(panel).getByTestId(`station-probe-run-${STATION_ID}`));
    await waitFor(() => {
      expect(store.getState().stations.find((station) => station.stationId === STATION_ID)?.driverProbe?.status).toBe(
        "observed",
      );
    });

    fireEvent.click(within(panel).getByTestId(`station-trust-review-${STATION_ID}`));
    const dialog = await screen.findByTestId("execution-trust-dialog");
    await within(dialog).findByTestId("trust-authority-stationRevisionId");
    fireEvent.click(within(dialog).getByTestId("execution-trust-check"));
    fireEvent.click(within(dialog).getByTestId("execution-trust-confirm"));
    await within(dialog).findByTestId("execution-trust-authorization");
    fireEvent.click(within(dialog).getByTestId("execution-trust-close"));

    await waitFor(() => {
      const station = store.getState().stations.find((candidate) => candidate.stationId === STATION_ID);
      expect(station?.executionTrustStatus).toBe("authorized");
      expect(station?.driverProbe).toMatchObject({ status: "failed", failureCode: "revision-mismatch" });
      expect(station?.drivers?.every((driver) => driver.probeStatus === "stale")).toBe(true);
      expect(station?.controlReadiness).toBe("driver-unverified");
    });

    fireEvent.click(within(panel).getByTestId(`station-probe-run-${STATION_ID}`));
    await waitFor(() => {
      const station = store.getState().stations.find((candidate) => candidate.stationId === STATION_ID);
      expect(station?.driverProbe?.status).toBe("observed");
      expect(station?.controlReadiness).toBe("ready");
    });
  });
});
