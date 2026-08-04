// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { FIXTURE_PROMOTED_STATION_REVISION_ID } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import type { DesktopRequest, DesktopResponse } from "../../src/desktop/contract";

const STATION_ID = `qdst_${FIXTURE_PROMOTED_STATION_REVISION_ID}`;

afterEach(() => cleanup());

class HeldConnectivityReviewTransport extends MockTransport {
  private releaseReview!: () => void;
  private readonly reviewGate = new Promise<void>((resolve) => { this.releaseReview = resolve; });
  private markReviewStarted!: () => void;
  readonly reviewStarted = new Promise<void>((resolve) => { this.markReviewStarted = resolve; });

  override async request(request: DesktopRequest): Promise<DesktopResponse> {
    if (request.method === "station.connectivity.review") {
      this.markReviewStarted();
      await this.reviewGate;
    }
    return super.request(request);
  }

  release(): void {
    this.releaseReview();
  }
}

async function renderAuthorizedStation(transport: MockTransport = new MockTransport({ latency: 0 })) {
  const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
  render(<StoreProvider value={store}><App /></StoreProvider>);
  await screen.findByTestId("agent-pane");
  fireEvent.click(screen.getByTestId("nav-home"));
  await screen.findByTestId("recent-projects");
  fireEvent.click(screen.getByTestId("action-stations"));
  const panel = await screen.findByTestId("welcome-stations");
  fireEvent.click(within(panel).getByTestId(`station-trust-review-${STATION_ID}`));
  const trust = await screen.findByTestId("execution-trust-dialog");
  await within(trust).findByTestId("trust-authority-stationRevisionId");
  fireEvent.click(within(trust).getByTestId("execution-trust-check"));
  fireEvent.click(within(trust).getByTestId("execution-trust-confirm"));
  await within(trust).findByTestId("execution-trust-authorization");
  fireEvent.click(within(trust).getByTestId("execution-trust-close"));
  await waitFor(() => expect(within(panel).getByTestId(`station-trust-${STATION_ID}`).textContent).toContain("authorized"));
  return { store, transport, panel };
}

describe("Station read-only connectivity", () => {
  it("CONNECT-UI-1 reviews exact query and policy before one explicit confirmation, then renders live identity evidence", async () => {
    const { store, transport, panel } = await renderAuthorizedStation();
    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(within(panel).getByTestId(`station-connectivity-review-${STATION_ID}-mock_dmm`));
    const dialog = await screen.findByTestId("connectivity-dialog");
    const review = await within(dialog).findByTestId("connectivity-review");
    const expectedReview = store.getState().connectivity.review!;

    expect(within(review).getByTestId("connectivity-query").textContent).toBe("*IDN?");
    expect(within(review).getByTestId("connectivity-station-revision").textContent).toBe(FIXTURE_PROMOTED_STATION_REVISION_ID);
    expect(within(review).getByTestId("connectivity-manifest").textContent).toBe(expectedReview.authority.manifestSha256);
    expect(within(review).getByTestId("connectivity-runtime").textContent).toBe(expectedReview.authority.runtimeFingerprintHash);
    expect(within(review).getByTestId("connectivity-driver-revision").textContent).toBe(expectedReview.authority.driverRevisionId);
    expect(within(review).getByTestId("connectivity-driver-source").textContent).toBe(expectedReview.authority.sourceSha256);
    expect(within(review).getByTestId("connectivity-resource-id").textContent).toBe(expectedReview.operation.resource.resourceId);
    expect(within(review).getByTestId("connectivity-policy").textContent).toContain("driver code: not executed");
    expect(within(review).getByTestId("connectivity-policy").textContent).toContain("settings: blocked");
    expect(within(review).getByTestId("connectivity-policy").textContent).toContain("reset: blocked");
    expect(within(review).getByTestId("connectivity-policy").textContent).toContain("network scan: blocked");
    expect(requestSpy.mock.calls.filter(([request]) => request.method === "station.connectivity.confirm")).toHaveLength(0);

    const confirm = within(dialog).getByTestId("connectivity-confirm") as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(within(dialog).getByTestId("connectivity-check"));
    expect(confirm.disabled).toBe(false);
    fireEvent.click(confirm);

    const evidence = await within(dialog).findByTestId("connectivity-evidence");
    expect(within(evidence).getByTestId("connectivity-identity").textContent).toContain("Reviewed VISA fixture");
    expect(evidence.textContent).toContain("Driver code executed: false");
    const confirmCalls = requestSpy.mock.calls.filter(([request]) => request.method === "station.connectivity.confirm");
    expect(confirmCalls).toHaveLength(1);
    expect(confirmCalls[0]![0].payload).toMatchObject({
      stationId: STATION_ID,
      stationRevisionId: FIXTURE_PROMOTED_STATION_REVISION_ID,
      driverRevisionId: store.getState().connectivity.review?.authority.driverRevisionId,
      confirmationToken: store.getState().connectivity.review?.confirmationToken,
      confirmed: true,
    });
  });

  it("CONNECT-UI-2 discards a late review after the user closes the dialog", async () => {
    const transport = new HeldConnectivityReviewTransport({ latency: 0 });
    const { store, panel } = await renderAuthorizedStation(transport);
    fireEvent.click(within(panel).getByTestId(`station-connectivity-review-${STATION_ID}-mock_dmm`));
    const dialog = await screen.findByTestId("connectivity-dialog");
    await transport.reviewStarted;

    fireEvent.click(within(dialog).getByTestId("connectivity-cancel"));
    expect(screen.queryByTestId("connectivity-dialog")).toBeNull();
    transport.release();

    await waitFor(() => expect(store.getState().connectivity).toEqual({
      busy: false,
      stationId: null,
      driverRevisionId: null,
      review: null,
      evidence: null,
      error: null,
    }));
    expect(screen.queryByTestId("connectivity-dialog")).toBeNull();
  });
});
