// @vitest-environment jsdom
/**
 * ATT/SES/HAR tests (UI-only mock): honest control-start attestation — the
 * mock mirrors the real lifecycle where control readiness is granted ONLY
 * after the JupyterLab consent frontend attests (fail-closed), the workspace
 * says so while it waits, experiment.analysis.ready yields an explicit
 * no-control note, and the HarnessPanel renders all 12 facets.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopRequest, DesktopResponse } from "../../src/desktop/contract";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { buildLabDocumentUrl } from "../../desktop/webview/src/transport/laburl";
import { fixtureHarnessState, fixtureProject, fixtureRuntime } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";

const CONTROL_EXPERIMENT_ID = "squid-tip-vi-sweep-a1b2c3d4";
const CONTROL_NOTEBOOK = "experiments/squid-tip-vi-sweep-a1b2c3d4/experiment.ipynb";
const LAB_URL = "http://127.0.0.1:8888/lab?token=test-token-123";
const CONTROL_WORKSPACE = `qdevbot-${CONTROL_EXPERIMENT_ID}`;
const controlKernelWorkspace = (kernelId: string) => `qdevbot-kernel-${kernelId}`;

class ResumeFrontendBeforeResponseTransport extends MockTransport {
  override async request(request: DesktopRequest): Promise<DesktopResponse> {
    const response = await super.request(request);
    if (request.method === "session.resume" && response.ok) {
      const session = (response.payload as { session: { sessionId: string } }).session;
      this.emitForSession("experiment.control.frontend.required", {
        experimentId: CONTROL_EXPERIMENT_ID,
        sessionId: session.sessionId,
        controlKernelId: "kernel-control-resumed",
        jupyterLabUrl: LAB_URL,
        notebookPath: CONTROL_NOTEBOOK,
      }, { experimentId: CONTROL_EXPERIMENT_ID, sessionId: session.sessionId });
    }
    return response;
  }
}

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

/** Let every boot-scripted event land so only the start sequence is in flight. */
async function drainBootEvents(latency: number) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, latency * 7));
  });
}

/** Start control with attestation HELD at required, then reload a fresh window. */
async function bootHeldAttestationReload() {
  const transport = new MockTransport({ latency: 0 });
  transport.holdControlAttestation = true;
  const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
  const first = render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  const experiment = store.getState().project!.experiments[0]!;
  await store.stopExperiment(experiment.experimentId);
  expect(await store.startExperiment(experiment, "control", "openai/gpt-5.6-terra")).toBe(true);
  first.unmount();

  // Reload: a brand-new window (fresh store, fresh prefs) against the same daemon.
  const reloaded = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
  render(
    <StoreProvider value={reloaded}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  return { transport, store: reloaded };
}

describe("ATT: control attestation honesty", () => {
  it("ATT-1 before attestation the workspace waits honestly — no control-ready claim anywhere", async () => {
    const latency = 100;
    const { store, transport } = await renderWorkspace(latency);
    await drainBootEvents(latency);
    transport.holdControlAttestation = true;

    fireEvent.click(screen.getByTestId("exp-start-control"));
    const dialog = await screen.findByTestId("switch-control-confirm");
    fireEvent.click(within(dialog).getByTestId("switch-control-yes"));

    const starting = await screen.findByTestId("experiment-start-notice", undefined, { timeout: 3000 });
    expect(starting.textContent).toContain("preparing the Station, Jupyter notebook, Agent, and InstrMCP");

    // The consent-frontend notice appears while the start is in flight.
    const notice = await screen.findByTestId("control-frontend-notice", undefined, { timeout: 3000 });
    expect(notice.textContent).toContain("Waiting for the JupyterLab consent frontend to attach");
    expect(notice.textContent).toContain("instrument control is not ready yet");

    // Nothing may claim control-ready: InstrMCP is still connecting, and the
    // control-owner safety strip (the always-visible control claim) is gone.
    expect(screen.getByTestId("runtime-instrmcp").textContent).not.toContain("connected");
    expect(screen.getByTestId("runtime-instrmcp").textContent).toContain("connecting");
    expect(screen.queryByTestId("safety-strip")).toBeNull();
    expect(store.getState().runtime?.controlExperimentId).toBeUndefined();
  });

  it("ATT-2 the full required→attested→ready sequence softens, then clears the notice", async () => {
    const latency = 100;
    const { store, transport } = await renderWorkspace(latency);
    await drainBootEvents(latency);
    transport.holdControlAttestation = true;

    fireEvent.click(screen.getByTestId("exp-start-control"));
    const dialog = await screen.findByTestId("switch-control-confirm");
    fireEvent.click(within(dialog).getByTestId("switch-control-yes"));

    // required → attested softens the notice (still no control claim).
    const notice = await screen.findByTestId("control-frontend-notice", undefined, { timeout: 3000 });
    const consentFrontend = await screen.findByTestId("jupyter-iframe");
    expect(notice.textContent).toContain("Waiting for the JupyterLab consent frontend");
    transport.releaseControlAttestation();
    await waitFor(
      () => {
        expect(screen.getByTestId("control-frontend-notice").textContent).toContain(
          "Consent frontend attached — finalizing control…",
        );
      },
      { timeout: 3000 },
    );
    expect(screen.getByTestId("runtime-instrmcp").textContent).not.toContain("connected");

    // control.ready clears the notice and control ownership displays normally.
    await waitFor(
      () => {
        expect(screen.queryByTestId("control-frontend-notice")).toBeNull();
        expect(screen.getByTestId("runtime-instrmcp").textContent).toContain("connected");
      },
      { timeout: 3000 },
    );
    expect(screen.getByTestId("safety-strip-owner").textContent).toContain("Control: SQUID tip V-I sweep");
    const controlSessionId = store.getState().runtime?.controlSessionId;
    expect(controlSessionId).toBeTruthy();

    // Readiness never replaces the consent frontend. The selected Experiment's
    // exact notebook remains visible by default and alive for later approvals.
    const keptAliveFrontend = screen.getByTestId("jupyter-iframe");
    expect(keptAliveFrontend).toBe(consentFrontend);
    expect((keptAliveFrontend as HTMLIFrameElement).src).toBe(
      buildLabDocumentUrl(LAB_URL, CONTROL_NOTEBOOK, controlKernelWorkspace("kernel-control-1")),
    );
    expect(keptAliveFrontend.getAttribute("aria-hidden")).toBe("false");

    fireEvent.click(screen.getByTestId("toggle-instrument-window"));
    const instrumentWindow = await screen.findByTestId("instrument-window");
    expect(instrumentWindow.textContent).toContain(`Control squid-tip-vi-sweep-a1b2c3d4 · ${controlSessionId}`);
  });

  it("ATT-3 an attested event arriving before required does not lift the wait", async () => {
    const latency = 120;
    const { store, transport } = await renderWorkspace(latency);
    await drainBootEvents(latency);

    fireEvent.click(screen.getByTestId("exp-start-control"));
    const dialog = await screen.findByTestId("switch-control-confirm");
    fireEvent.click(within(dialog).getByTestId("switch-control-yes"));
    await waitFor(() => expect(store.getState().runtime?.instrMcp).toBe("connecting"));
    const pendingSessionId = store.getState().selection.sessionId!;

    // Out-of-order attestation for the pending Session: no required projection
    // exists yet, so it must be ignored — it never creates an attested state.
    act(() => {
      transport.emitForSession("experiment.control.frontend.attested", {
        experimentId: CONTROL_EXPERIMENT_ID,
        sessionId: pendingSessionId,
        controlKernelId: "kernel-control-1",
      }, { experimentId: CONTROL_EXPERIMENT_ID, sessionId: pendingSessionId });
    });

    const notice = await screen.findByTestId("control-frontend-notice", undefined, { timeout: 3000 });
    expect(notice.textContent).toContain("Waiting for the JupyterLab consent frontend");
    expect(notice.textContent).not.toContain("finalizing");

    // The properly ordered attested (after required) still advances normally.
    await waitFor(
      () => {
        expect(screen.getByTestId("control-frontend-notice").textContent).toContain("finalizing control…");
      },
      { timeout: 3000 },
    );
  });

  it("ATT-4 wrong-session attested/ready events are ignored — the wait persists", async () => {
    const latency = 120;
    const { store, transport } = await renderWorkspace(latency);
    await drainBootEvents(latency);

    fireEvent.click(screen.getByTestId("exp-start-control"));
    const dialog = await screen.findByTestId("switch-control-confirm");
    fireEvent.click(within(dialog).getByTestId("switch-control-yes"));
    await screen.findByTestId("control-frontend-notice", undefined, { timeout: 3000 });

    // Foreign session, stale previous session: neither advances nor clears.
    act(() => {
      transport.emitForSession("experiment.control.frontend.attested", {
        experimentId: CONTROL_EXPERIMENT_ID,
        sessionId: "desk-session-bogus",
        controlKernelId: "kernel-bogus",
      }, { experimentId: CONTROL_EXPERIMENT_ID, sessionId: "desk-session-bogus" });
      transport.emitForSession("experiment.control.ready", {
        experimentId: CONTROL_EXPERIMENT_ID,
        sessionId: "desk-session-08",
        controlKernelId: "kernel-old",
        instrMcpEndpoint: { url: "http://127.0.0.1:3000", transport: "http", local: true },
        stationSnapshotId: "snap-station-01",
      }, { experimentId: CONTROL_EXPERIMENT_ID, sessionId: "desk-session-08" });
      transport.emitForSession("experiment.control.ready", {
        experimentId: CONTROL_EXPERIMENT_ID,
        sessionId: "desk-session-bogus",
        controlKernelId: "kernel-bogus",
        instrMcpEndpoint: { url: "http://127.0.0.1:3000", transport: "http", local: true },
        stationSnapshotId: "snap-station-01",
      }, { experimentId: CONTROL_EXPERIMENT_ID, sessionId: "desk-session-bogus" });
    });

    expect(screen.getByTestId("control-frontend-notice").textContent).toContain("Waiting for the JupyterLab consent frontend");
    expect(screen.getByTestId("runtime-instrmcp").textContent).not.toContain("connected");
    expect(store.getState().runtime?.controlExperimentId).toBeUndefined();
    expect(screen.queryByTestId("safety-strip")).toBeNull();

    // The real sequence still completes for the pending Session.
    await waitFor(
      () => {
        expect(screen.queryByTestId("control-frontend-notice")).toBeNull();
        expect(screen.getByTestId("runtime-instrmcp").textContent).toContain("connected");
      },
      { timeout: 3000 },
    );
  });

  it("ATT-5 reload mid-attestation hydrates the projection and auto-expands the exact notebook", async () => {
    const { store } = await bootHeldAttestationReload();

    const notice = await screen.findByTestId("control-frontend-notice");
    expect(notice.textContent).toContain("Waiting for the JupyterLab consent frontend");
    expect(store.getState().controlFrontend?.phase).toBe("required");

    // The notebook auto-attached without any click, and nothing claims ready.
    const iframe = await screen.findByTestId("jupyter-iframe");
    expect((iframe as HTMLIFrameElement).src).toContain(
      `/doc/workspaces/${controlKernelWorkspace("kernel-control-1")}/tree/${CONTROL_NOTEBOOK}`,
    );
    expect(screen.getByTestId("runtime-instrmcp").textContent).not.toContain("connected");
    expect(screen.queryByTestId("safety-strip")).toBeNull();
  });

  it("ATT-6 the auto-attached iframe uses single-document mode with the token preserved", async () => {
    await bootHeldAttestationReload();

    const iframe = (await screen.findByTestId("jupyter-iframe")) as HTMLIFrameElement;
    const expected = buildLabDocumentUrl(
      LAB_URL,
      CONTROL_NOTEBOOK,
      controlKernelWorkspace("kernel-control-1"),
    );
    expect(expected).toContain("token=test-token-123");
    expect(iframe.src).toBe(expected);
    const parsed = new URL(iframe.src);
    expect(parsed.pathname).toBe(
      `/doc/workspaces/${controlKernelWorkspace("kernel-control-1")}/tree/${CONTROL_NOTEBOOK}`,
    );
    expect(parsed.searchParams.get("token")).toBe("test-token-123");
  });

  it("ATT-7 a failed attestation renders an actionable error and keeps only the ordinary bound notebook", async () => {
    const transport = new MockTransport({ latency: 0 });
    transport.setAuthoritativeState({
      project: fixtureProject(),
      runtime: {
        ...fixtureRuntime(),
        controlExperimentId: undefined,
        controlSessionId: undefined,
        instrMcp: "failed",
        controlFrontend: {
          phase: "failed",
          failure: "attestation-failed",
          experimentId: CONTROL_EXPERIMENT_ID,
          sessionId: "desk-session-08",
          controlKernelId: "kernel-control-1",
          jupyterLabUrl: LAB_URL,
          notebookPath: CONTROL_NOTEBOOK,
        },
      },
      selection: { experimentId: CONTROL_EXPERIMENT_ID, sessionId: "desk-session-08" },
      harness: fixtureHarnessState(),
      safety: { safetyLock: false },
    });
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    render(
      <StoreProvider value={store}>
        <App />
      </StoreProvider>,
    );
    await screen.findByTestId("agent-pane");

    const notice = await screen.findByTestId("control-frontend-failed");
    expect(notice.textContent).toContain("attestation failed");
    expect(notice.textContent).toContain("instrument control was not granted");
    expect(within(notice).getByTestId("control-frontend-retry")).toBeTruthy();
    const notebook = screen.getByTestId("jupyter-iframe") as HTMLIFrameElement;
    expect(notebook.src).toBe(buildLabDocumentUrl(LAB_URL, CONTROL_NOTEBOOK, CONTROL_WORKSPACE));
    expect(notebook.getAttribute("aria-hidden")).toBe("false");
    expect(screen.queryByTestId("control-jupyter-keepalive")).toBeNull();
    expect(screen.getByTestId("runtime-instrmcp").textContent).not.toContain("connected");
    expect(screen.queryByTestId("safety-strip")).toBeNull();
  });

  it("ATT-8 an iframe load event alone never clears the waiting notice", async () => {
    await bootHeldAttestationReload();

    const iframe = await screen.findByTestId("jupyter-iframe");
    fireEvent.load(iframe);

    expect(screen.getByTestId("control-frontend-notice").textContent).toContain("Waiting for the JupyterLab consent frontend");
    expect(screen.getByTestId("runtime-instrmcp").textContent).not.toContain("connected");
  });

  it("ATT-9 a fresh control kernel remounts the bound notebook exactly once for recovery", async () => {
    const { store, transport } = await renderWorkspace();
    const experiment = store.getState().project!.experiments.find(
      (candidate) => candidate.experimentId === CONTROL_EXPERIMENT_ID,
    )!;
    const session = experiment.sessions.find(
      (candidate) => candidate.sessionId === store.getState().runtime!.controlSessionId,
    )!;
    act(() => store.selectSession(experiment, session));
    await waitFor(() => expect(store.getState().selection.sessionId).toBe(session.sessionId));
    const before = (await screen.findByTestId("jupyter-iframe")) as HTMLIFrameElement;
    const sessionId = store.getState().runtime!.controlSessionId!;

    act(() => {
      transport.emitForSession("experiment.control.frontend.required", {
        experimentId: CONTROL_EXPERIMENT_ID,
        sessionId,
        controlKernelId: "kernel-control-recovered",
        jupyterLabUrl: LAB_URL,
        notebookPath: CONTROL_NOTEBOOK,
      }, { experimentId: CONTROL_EXPERIMENT_ID, sessionId });
    });

    const recovered = screen.getByTestId("jupyter-iframe") as HTMLIFrameElement;
    expect(recovered).not.toBe(before);
    expect(recovered.src).not.toBe(before.src);
    expect(recovered.src).toBe(
      buildLabDocumentUrl(
        LAB_URL,
        CONTROL_NOTEBOOK,
        controlKernelWorkspace("kernel-control-recovered"),
      ),
    );
    expect(store.getState().controlFrontend?.controlKernelId).toBe("kernel-control-recovered");

    act(() => {
      transport.emitForSession("experiment.control.frontend.required", {
        experimentId: CONTROL_EXPERIMENT_ID,
        sessionId,
        controlKernelId: "kernel-control-recovered",
        jupyterLabUrl: LAB_URL,
        notebookPath: CONTROL_NOTEBOOK,
      }, { experimentId: CONTROL_EXPERIMENT_ID, sessionId });
    });
    expect(screen.getByTestId("jupyter-iframe")).toBe(recovered);
  });

  it("ATT-10 control resume accepts required before the response and remounts for the new kernel", async () => {
    const transport = new ResumeFrontendBeforeResponseTransport({ latency: 0 });
    const store = new DesktopStore(new DesktopClient(transport), { prefs: createMemoryPrefsStore() });
    render(
      <StoreProvider value={store}>
        <App />
      </StoreProvider>,
    );
    await screen.findByTestId("agent-pane");
    const experiment = store.getState().project!.experiments.find(
      (candidate) => candidate.experimentId === CONTROL_EXPERIMENT_ID,
    )!;
    const sourceSessionId = store.getState().runtime!.controlSessionId!;
    expect(await store.stopExperiment(experiment.experimentId)).toBe(true);
    const stoppedExperiment = store.getState().project!.experiments.find(
      (candidate) => candidate.experimentId === CONTROL_EXPERIMENT_ID,
    )!;
    const stoppedSession = stoppedExperiment.sessions.find(
      (candidate) => candidate.sessionId === sourceSessionId,
    )!;

    const requestSpy = vi.spyOn(transport, "request");
    expect(await store.resumeSession(stoppedExperiment, stoppedSession, false, true)).toBe(true);
    const resumeRequest = requestSpy.mock.calls.find(([request]) => request.method === "session.resume")?.[0];
    expect(resumeRequest?.payload).toMatchObject({ confirmIdentityQueries: true });
    expect(store.getState().controlFrontend).toMatchObject({
      sessionId: store.getState().selection.sessionId,
      controlKernelId: "kernel-control-resumed",
      phase: "required",
    });
    expect((screen.getByTestId("jupyter-iframe") as HTMLIFrameElement).src).toBe(
      buildLabDocumentUrl(
        LAB_URL,
        CONTROL_NOTEBOOK,
        controlKernelWorkspace("kernel-control-resumed"),
      ),
    );
    expect(screen.getByTestId("control-frontend-notice").textContent).toContain(
      "Waiting for the JupyterLab consent frontend",
    );
  });
});

describe("SES: analysis session readiness", () => {
  it("SES-1 analysis start consumes experiment.analysis.ready with an explicit no-control note", async () => {
    const { store } = await renderWorkspace();
    const other = store.getState().project!.experiments.find((e) => e.experimentId === "tip-conditioning-e5f6a7b8")!;
    store.selectExperiment(other);
    await waitFor(() => {
      expect(screen.getByTestId("experiment-current").textContent).toContain("Tip conditioning");
    });

    fireEvent.click(screen.getByTestId("exp-start-analysis"));
    const dialog = await screen.findByTestId("analysis-confirm");
    fireEvent.click(within(dialog).getByTestId("analysis-confirm-yes"));

    const note = await screen.findByTestId("session-analysis-kernel");
    expect(note.textContent).toBe("Analysis kernel ready · no instrument control");
    expect(store.getState().analysisKernel?.sessionId).toBe(store.getState().selection.sessionId);

    // The running control Experiment is untouched — analysis never implies control.
    expect(screen.getByTestId("runtime-instrmcp").textContent).toContain("connected");
  });
});

describe("HAR: harness state presentation", () => {
  it("HAR-1 renders every harness facet with fixture values plus the summary line", async () => {
    await renderWorkspace();
    const panel = await screen.findByTestId("harness-panel");
    expect(panel.textContent).toContain("Session state · no goal · 1 open tasks");

    const facet = (id: string) => within(panel).getByTestId(`harness-${id}`);
    expect(facet("goal").textContent).toContain("none");
    expect(facet("queue").textContent).toContain("empty");
    expect(facet("loop").textContent).toContain("inactive");
    expect(facet("todos").textContent).toContain("Run 201-point V-I sweep");
    expect(facet("todos").textContent).toContain("Confirm B = 0 T configuration");
    expect(facet("subagents").textContent).toContain("none");
    expect(facet("background").textContent).toContain("none");
    expect(facet("model").textContent).toContain("anthropic/claude-sonnet-4 · thinking medium");
    expect(facet("mcp").textContent).toContain("connected");
    expect(facet("mcp").textContent).toContain("read_station");
    expect(facet("plan").textContent).toContain("Confirm B = 0 T, then run the 201-point sweep");
    expect(facet("plan").textContent).toContain("tip-vi · v2");
    expect(facet("context").textContent).toContain("41200/200000 tokens · 20.6%");
    expect(facet("memory").textContent).toContain("preferences, knowledge");
    expect(facet("workspace").textContent).toContain("/Users/scientist/.qdevbot/workspace");
    expect(facet("workspace").textContent).toContain("12 indexed files");
    expect(facet("approval").textContent).toContain("none pending");
  });
});
