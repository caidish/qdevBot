// @vitest-environment jsdom
/**
 * TRUST tests (UI-only mock): driver execution trust review/confirm against
 * promoted Library Stations. The honesty chain is absolute: static review
 * attests source+digest only; a probe "observed" is an unauthenticated
 * observation; driver execution requires the explicit exact-revision
 * authorization plus a resolved safety provider — and an authorization alone
 * NEVER renders control-ready.
 *
 * Query discipline: confirm re-promotes and reloads the Station list behind a
 * "Loading Stations…" swap, so every post-confirm assertion re-queries from
 * the persistent welcome-stations panel — never a pre-confirm row element.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import {
  FIXTURE_PROMOTED_STATION_REVISION_ID,
  FIXTURE_STALE_TRUST_REVISION_ID,
  FIXTURE_UNRESOLVED_TRUST_REVISION_ID,
} from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

const RESOLVED_ID = `qdst_${FIXTURE_PROMOTED_STATION_REVISION_ID}`;
const STALE_ID = `qdst_${FIXTURE_STALE_TRUST_REVISION_ID}`;
const UNRESOLVED_ID = `qdst_${FIXTURE_UNRESOLVED_TRUST_REVISION_ID}`;
const DMM_PREFIX = "b2c3d4e5b2c3";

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
  return { store, transport, client, panel };
}

async function openReview(panel: HTMLElement, stationId: string) {
  fireEvent.click(within(panel).getByTestId(`station-trust-review-${stationId}`));
  const dialog = await screen.findByTestId("execution-trust-dialog");
  expect(dialog.getAttribute("aria-modal")).toBe("true");
  await within(dialog).findByTestId("trust-authority-stationRevisionId");
  return dialog;
}

async function confirmReview(panel: HTMLElement, stationId: string) {
  const dialog = await openReview(panel, stationId);
  fireEvent.click(within(dialog).getByTestId("execution-trust-check"));
  fireEvent.click(within(dialog).getByTestId("execution-trust-confirm"));
  await within(dialog).findByTestId("execution-trust-authorization");
  return dialog;
}

describe("TRUST: driver execution trust", () => {
  it("TRUST-1 the four executionTrustStatus values render distinct copy", async () => {
    const { panel } = await renderStations();

    const missing = await within(panel).findByTestId(`station-trust-${RESOLVED_ID}`);
    expect(missing.textContent).toBe("execution trust: missing");
    expect(within(panel).getByTestId(`station-trust-note-${RESOLVED_ID}`).textContent).toBe(
      "Drivers were never authorized for execution on this Station revision.",
    );

    expect(within(panel).getByTestId(`station-trust-${STALE_ID}`).textContent).toBe("execution trust: stale");
    expect(within(panel).getByTestId(`station-trust-note-${STALE_ID}`).textContent).toBe(
      "Authorization is stale — review the current revision again.",
    );

    expect(within(panel).getByTestId("station-trust-station-sim-01").textContent).toBe(
      "execution trust: bundled-pinned",
    );
    expect(within(panel).getByTestId("station-trust-note-station-sim-01").textContent).toBe(
      "Bundled simulated Station — pinned, audited driver provenance (not a user authorization).",
    );

    const dialog = await confirmReview(panel, RESOLVED_ID);
    fireEvent.click(within(dialog).getByTestId("execution-trust-close"));
    await waitFor(() => {
      expect(within(panel).getByTestId(`station-trust-${RESOLVED_ID}`).textContent).toBe("execution trust: authorized");
    });
    const note = within(panel).getByTestId(`station-trust-note-${RESOLVED_ID}`).textContent ?? "";
    expect(note).toContain("Authorized ");
    expect(note).toContain("scope exact-station-revision");
  });

  it("TRUST-2 the review dialog shows full driver sources and every authority hash", async () => {
    const { panel } = await renderStations();
    const dialog = await openReview(panel, RESOLVED_ID);

    expect(within(dialog).getByTestId("trust-authority-stationRevisionId").textContent).toBe(
      FIXTURE_PROMOTED_STATION_REVISION_ID,
    );
    for (const field of [
      "manifestSha256",
      "runtimeFingerprintHash",
      "qcodesValidatedHash",
      "stationYamlSha256",
      "authoritySha256",
    ]) {
      expect(within(dialog).getByTestId(`trust-authority-${field}`).textContent?.length).toBeGreaterThan(0);
    }
    expect(within(dialog).getByTestId("trust-authority-controlDescriptorSha256").textContent).toBe("none");

    const source = within(dialog).getByTestId(`trust-driver-source-${DMM_PREFIX}`);
    expect(source.textContent).toContain("class MockDmm");
    expect(within(dialog).getByTestId(`trust-review-id-${DMM_PREFIX}`).textContent).toBe("review-mock_dmm");
    expect(within(dialog).getByTestId(`trust-reviewed-digest-${DMM_PREFIX}`).textContent?.length).toBeGreaterThan(0);
    expect(within(dialog).getByTestId(`trust-driver-manifest-${DMM_PREFIX}`).textContent?.length).toBeGreaterThan(0);
    expect(within(dialog).getByTestId(`trust-review-evidence-${DMM_PREFIX}`).textContent?.length).toBeGreaterThan(0);

    expect(within(dialog).getByTestId("execution-trust-expires").textContent).toContain(
      "Confirmation token expires at",
    );
  });

  it("TRUST-3 the dialog states all three readiness gates and never suggests a probe authorizes execution", async () => {
    const { panel } = await renderStations();
    const dialog = await openReview(panel, RESOLVED_ID);

    const honesty = within(dialog).getByTestId("execution-trust-honesty");
    expect(honesty.textContent).toContain("unauthenticated observation only");
    expect(honesty.textContent).toContain("it does not authorize driver execution");
    expect(honesty.textContent).toContain("Confirming authorizes the exact Station revision above to load these drivers.");
    expect(honesty.textContent).toContain("control-ready only after its safety provider resolves and its current driver probe succeeds");
    expect(dialog.textContent).not.toContain("probe authorizes");
  });

  it("TRUST-4 confirmation is explicit: disabled until the checkbox, and the RPC carries the exact token", async () => {
    const { store, transport, panel } = await renderStations();
    const dialog = await openReview(panel, RESOLVED_ID);

    const confirmButton = within(dialog).getByTestId("execution-trust-confirm") as HTMLButtonElement;
    expect(confirmButton.disabled).toBe(true);

    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(within(dialog).getByTestId("execution-trust-check"));
    expect(confirmButton.disabled).toBe(false);
    fireEvent.click(confirmButton);
    await within(dialog).findByTestId("execution-trust-authorization");

    const reviewToken = store.getState().executionTrust.review?.confirmationToken;
    expect(reviewToken).toBeTruthy();
    const confirmCall = requestSpy.mock.calls.find(
      ([request]) => request.method === "station.revision.executionTrust.confirm",
    );
    expect(confirmCall).toBeTruthy();
    const payload = confirmCall![0].payload as { stationRevisionId: string; confirmationToken: string; confirmed: boolean };
    expect(payload.stationRevisionId).toBe(FIXTURE_PROMOTED_STATION_REVISION_ID);
    expect(payload.confirmationToken).toBe(reviewToken);
    expect(payload.confirmed).toBe(true);
  });

  it("TRUST-5 authorization stays driver-unverified until the current probe succeeds; unresolved providers never become ready", async () => {
    const { store, panel } = await renderStations();

    // Provider-resolved Station: authorization summary lands verbatim, but
    // authorization is not probe evidence and therefore cannot make it ready.
    const resolvedDialog = await confirmReview(panel, RESOLVED_ID);
    expect(within(resolvedDialog).getByTestId("trust-authorization-id").textContent?.length).toBeGreaterThan(0);
    expect(within(resolvedDialog).getByTestId("trust-authorization-no-exec").textContent).toBe("false");
    expect(within(resolvedDialog).getByTestId("trust-authorization-no-import-claim").textContent).toBe("false");
    fireEvent.click(within(resolvedDialog).getByTestId("execution-trust-close"));

    await waitFor(() => {
      expect(within(panel).getByTestId(`station-readiness-${RESOLVED_ID}`).textContent).toBe("driver-unverified");
    });
    const authorizedStation = store.getState().stations.find((station) => station.stationId === RESOLVED_ID)!;
    expect(authorizedStation.promotion?.schemaVersion).toBe("qdevbot.station-promotion/2");
    expect(authorizedStation.promotion?.controlReadiness).toBe("driver-unverified");
    expect(authorizedStation.driverExecutionAuthorization?.scope).toBe("exact-station-revision");

    // The exact current probe supplies the remaining evidence. It does not
    // claim trusted import completion and does not replace user authorization.
    fireEvent.click(within(panel).getByTestId(`station-probe-run-${RESOLVED_ID}`));
    await waitFor(() => {
      expect(within(panel).getByTestId(`station-readiness-${RESOLVED_ID}`).textContent).toBe("ready");
    });
    const readyStation = store.getState().stations.find((station) => station.stationId === RESOLVED_ID)!;
    expect(readyStation.driverProbe?.status).toBe("observed");
    expect(readyStation.driverProbe?.trustedImportCompletion).toBe(false);
    expect(readyStation.promotion?.controlReadiness).toBe("ready");

    // Provider-unresolved Station: authorized, but NEVER control-ready.
    const unresolvedDialog = await confirmReview(panel, UNRESOLVED_ID);
    expect(within(unresolvedDialog).getByTestId("execution-trust-provider-note").textContent).toContain(
      "cannot become control-ready",
    );
    fireEvent.click(within(unresolvedDialog).getByTestId("execution-trust-close"));

    await waitFor(() => {
      expect(within(panel).getByTestId(`station-trust-${UNRESOLVED_ID}`).textContent).toBe("execution trust: authorized");
    });
    expect(within(panel).getByTestId(`station-readiness-${UNRESOLVED_ID}`).textContent).toBe("provider-unavailable");
    const unresolvedRow = within(panel).getByTestId(`station-${UNRESOLVED_ID}`);
    expect(unresolvedRow.textContent).not.toContain("control-ready");
    const unresolvedStation = store.getState().stations.find((station) => station.stationId === UNRESOLVED_ID)!;
    expect(unresolvedStation.promotion?.schemaVersion).toBe("qdevbot.station-promotion/1");
    expect(unresolvedStation.driverExecutionAuthorization?.scope).toBe("exact-station-revision");
  });

  it("TRUST-6 an expired token shows the verbatim error and the review-reload path", async () => {
    const transport = new MockTransport({ latency: 0 });
    transport.nextExecutionTrustTtlMs = -1000;
    const { panel } = await renderStations(transport);

    const dialog = await openReview(panel, RESOLVED_ID);
    fireEvent.click(within(dialog).getByTestId("execution-trust-check"));
    fireEvent.click(within(dialog).getByTestId("execution-trust-confirm"));

    const error = await within(dialog).findByTestId("execution-trust-error");
    expect(error.textContent).toContain("Driver execution trust confirmation token is unavailable or invalid.");

    transport.nextExecutionTrustTtlMs = 15 * 60 * 1000;
    fireEvent.click(within(dialog).getByTestId("execution-trust-reload"));
    await within(dialog).findByTestId("trust-authority-stationRevisionId");
    expect(within(dialog).getByTestId("execution-trust-expires").textContent).toContain(
      "Confirmation token expires at",
    );
  });
});
