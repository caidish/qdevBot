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
import type {
  DesktopRequest,
  DesktopResponse,
  DesktopStationDriverExecutionTrustReview,
  DesktopStationSummary,
} from "../../src/desktop/contract";

const RESOLVED_ID = `qdst_${FIXTURE_PROMOTED_STATION_REVISION_ID}`;
const STALE_ID = `qdst_${FIXTURE_STALE_TRUST_REVISION_ID}`;
const UNRESOLVED_ID = `qdst_${FIXTURE_UNRESOLVED_TRUST_REVISION_ID}`;
const DMM_PREFIX = "b2c3d4e5b2c3";
const PACKAGE_REVISION_ID = "e1".repeat(32);
const PACKAGE_DRIVER_ID = "f2".repeat(32);

function packageStation(): DesktopStationSummary {
  return {
    stationId: `qdst_${PACKAGE_REVISION_ID}`,
    name: "Installed package Station",
    profilePath: "/lab/station.yaml",
    profileHash: "3".repeat(64),
    stationType: "local",
    health: "unknown",
    safetyLock: false,
    controlReadiness: "driver-unverified",
    stationRevisionId: PACKAGE_REVISION_ID,
    stationRevisionManifestSha256: "4".repeat(64),
    runtimeFingerprintHash: "5".repeat(64),
    executionTrustStatus: "missing",
    promotion: {
      schemaVersion: "qdevbot.station-promotion/1",
      stationId: `qdst_${PACKAGE_REVISION_ID}`,
      stationRevisionId: PACKAGE_REVISION_ID,
      manifestSha256: "4".repeat(64),
      runtimeFingerprintHash: "5".repeat(64),
      qcodesValidatedHash: "6".repeat(64),
      controlReadiness: "driver-unverified",
      providerResolved: true,
      promotedAt: "2026-08-15T00:00:00.000Z",
      userDriverCodeExecuted: false,
    },
  };
}

function installedPackageReview(): DesktopStationDriverExecutionTrustReview {
  return {
    confirmationToken: `qdxat1_${"a".repeat(43)}`,
    expiresAt: "2026-08-15T00:15:00.000Z",
    authority: {
      schemaVersion: "qdevbot.driver-execution-trust-authority/2",
      policyRevision: "qdevbot.driver-execution-trust/2",
      stationRevisionId: PACKAGE_REVISION_ID,
      manifestSha256: "4".repeat(64),
      runtimeFingerprintHash: "5".repeat(64),
      qcodesValidatedHash: "6".repeat(64),
      stationYamlSha256: "3".repeat(64),
      controlDescriptorSha256: "7".repeat(64),
      drivers: [],
      packageDrivers: [],
    },
    authoritySha256: "8".repeat(64),
    runtimeFingerprint: {} as DesktopStationDriverExecutionTrustReview["runtimeFingerprint"],
    drivers: [],
    packageDrivers: [{
      attachmentId: "11111111-1111-4111-8111-111111111111",
      driverRevisionId: PACKAGE_DRIVER_ID,
      authoritySha256: "9".repeat(64),
      distribution: "qcodes",
      version: "0.56.0",
      moduleName: "qcodes.instrument_drivers.mock_instruments",
      className: "MockDAC",
      moduleRelativePath: "qcodes/instrument_drivers/mock_instruments/__init__.py",
      moduleSourceSha256: "a".repeat(64),
      moduleSourceSize: 74,
      source: "class MockDAC:\n    def __init__(self, name, **kwargs):\n        pass\n",
      staticScan: {
        userDriverCodeExecuted: false,
        entryPointFound: true,
        classNames: ["MockDAC"],
        imports: ["qcodes.instrument"],
        parameterHints: [],
        publicMethods: [],
        requiresRuntimeInstantiationForCapabilities: true,
        constructorState: "declared",
        keywordConstructorArguments: ["name"],
        requiredKeywordConstructorArguments: ["name"],
        positionalOnlyConstructorArguments: [],
        requiredPositionalOnlyArguments: [],
        variadicPositional: false,
        variadicKeyword: true,
      },
      capabilities: [],
      reviewedCapabilities: [
        { instrumentName: "gate_left", allowedParameterPaths: ["ch01.voltage", "ch02.voltage"] },
        { instrumentName: "gate_right", allowedParameterPaths: ["ch01.voltage"] },
      ],
    }],
  };
}

function interceptTrustReview(transport: MockTransport, review: DesktopStationDriverExecutionTrustReview) {
  const request = transport.request.bind(transport);
  vi.spyOn(transport, "request").mockImplementation((input: DesktopRequest): Promise<DesktopResponse> => {
    if (input.method !== "station.revision.executionTrust.review") return request(input);
    return Promise.resolve({
      schemaVersion: "1.0.0",
      requestId: input.requestId,
      sessionId: null,
      ok: true,
      payload: { review },
    } as DesktopResponse);
  });
}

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

  it("TRUST-2A moves focus into the review and returns it to the invoking action on cancel", async () => {
    const { panel } = await renderStations();
    const trigger = within(panel).getByTestId(`station-trust-review-${RESOLVED_ID}`);
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByTestId("execution-trust-dialog");
    const checkbox = await within(dialog).findByTestId("execution-trust-check");
    await waitFor(() => expect(document.activeElement).toBe(checkbox));

    fireEvent.click(within(dialog).getByTestId("execution-trust-cancel"));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("TRUST-2B shows installed-package identity, static result, instruments, parameters, and read-only source", async () => {
    const station = packageStation();
    const transport = new MockTransport({ latency: 0, stations: [station] });
    interceptTrustReview(transport, installedPackageReview());
    const { panel } = await renderStations(transport);
    const dialog = await openReview(panel, station.stationId);
    const prefix = PACKAGE_DRIVER_ID.slice(0, 12);

    expect(within(dialog).getByTestId(`trust-package-version-${prefix}`).textContent).toContain("qcodes 0.56.0");
    expect(within(dialog).getByTestId(`trust-package-scan-${prefix}`).textContent).toContain("MockDAC was found");
    expect(within(dialog).getByTestId(`trust-package-scan-${prefix}`).textContent).toContain("Driver code was not run");
    const capabilities = within(dialog).getByTestId(`trust-package-capabilities-${prefix}`);
    expect(capabilities.textContent).toContain("gate_left");
    expect(capabilities.textContent).toContain("ch01.voltage, ch02.voltage");
    expect(within(dialog).getByTestId(`trust-package-source-${prefix}`).textContent).toContain("class MockDAC");
    expect(within(dialog).getByTestId("execution-trust-check").parentElement?.textContent).toContain(
      "installed package, Driver source, instruments, and parameter paths",
    );
    expect(within(dialog).getByTestId("execution-trust-check").parentElement?.textContent).not.toContain(
      "full driver sources",
    );
  });

  it("TRUST-2C fails closed when the backend returns no reviewable Driver evidence", async () => {
    const station = packageStation();
    const transport = new MockTransport({ latency: 0, stations: [station] });
    const review = installedPackageReview();
    review.packageDrivers = [];
    interceptTrustReview(transport, review);
    const { panel } = await renderStations(transport);
    const dialog = await openReview(panel, station.stationId);

    expect(within(dialog).getByTestId("execution-trust-no-evidence").textContent).toContain(
      "No reviewable Driver evidence was returned",
    );
    expect(within(dialog).queryByTestId("execution-trust-check")).toBeNull();
    expect(within(dialog).queryByTestId("execution-trust-confirm")).toBeNull();
  });

  it("TRUST-2D fails closed instead of crashing when an older backend omits package review fields", async () => {
    const station = packageStation();
    const transport = new MockTransport({ latency: 0, stations: [station] });
    const review = installedPackageReview();
    delete (review.packageDrivers![0] as Partial<typeof review.packageDrivers[0]>).reviewedCapabilities;
    interceptTrustReview(transport, review);
    const { panel } = await renderStations(transport);
    const dialog = await openReview(panel, station.stationId);

    expect(within(dialog).getByTestId("execution-trust-incomplete-evidence").textContent).toContain(
      "older or incomplete Driver review",
    );
    expect(within(dialog).queryByTestId("execution-trust-check")).toBeNull();
    expect(within(dialog).queryByTestId("execution-trust-confirm")).toBeNull();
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

  it("TRUST-6A lets the user close the dialog when loading the review fails", async () => {
    const transport = new MockTransport({ latency: 0 });
    const request = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation((input: DesktopRequest): Promise<DesktopResponse> => {
      if (input.method !== "station.revision.executionTrust.review") return request(input);
      return Promise.resolve({
        schemaVersion: "1.0.0",
        requestId: input.requestId,
        sessionId: null,
        ok: false,
        error: {
          code: "DESKTOP_OPERATION_FAILED",
          message: "Driver execution trust runtime changed.",
          recoverable: true,
        },
      });
    });
    const { panel } = await renderStations(transport);

    fireEvent.click(within(panel).getByTestId(`station-trust-review-${RESOLVED_ID}`));
    const dialog = await screen.findByTestId("execution-trust-dialog");
    expect((await within(dialog).findByTestId("execution-trust-error")).textContent).toContain(
      "Driver execution trust runtime changed.",
    );
    expect(within(dialog).getByTestId("execution-trust-recovery-note").textContent).toContain(
      "previous Station revision is kept unchanged",
    );
    expect(within(dialog).getByTestId("execution-trust-open-setup").textContent).toBe("Open Station setup");

    fireEvent.click(within(dialog).getByTestId("execution-trust-error-close"));
    await waitFor(() => expect(screen.queryByTestId("execution-trust-dialog")).toBeNull());
  });
});
