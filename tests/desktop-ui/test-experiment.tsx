// @vitest-environment jsdom
/**
 * S3 workspace tests from the PRD matrix: Experiment create/start/analysis
 * confirm/Stop preview/Emergency Stop, safety lock + reconcile, runtime
 * recovery, compact cell flow + JupyterLab expand + file tabs, resource
 * discovery with per-resource identity confirmation, and the native picker.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopResponse } from "../../src/desktop/contract";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import { fixtureStations } from "../../desktop/webview/src/transport/fixtures";

afterEach(() => cleanup());

async function renderWorkspace(stations = fixtureStations(), nativeSafetyChrome = false) {
  const transport = new MockTransport({ latency: 0, stations });
  if (nativeSafetyChrome) Object.assign(transport, { focusNativeStop: vi.fn() });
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

describe("EXP: Experiment lifecycle", () => {
  it("EXP-1 creates an Experiment with a Station selection and selects it", async () => {
    const { store } = await renderWorkspace();
    fireEvent.click(screen.getByTestId("exp-new"));
    const dialog = await screen.findByTestId("experiment-create");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const focusable = [...dialog.querySelectorAll<HTMLElement>("button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled])")];
    for (const control of focusable) {
      vi.spyOn(control, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    }
    focusable.at(-1)!.focus();
    fireEvent.keyDown(dialog, { key: "Tab" });
    expect(document.activeElement).toBe(focusable[0]);
    fireEvent.change(within(dialog).getByTestId("exp-create-name"), { target: { value: "Field sweep" } });
    fireEvent.change(within(dialog).getByTestId("exp-create-station"), { target: { value: "station-sim-01" } });
    fireEvent.click(within(dialog).getByTestId("exp-create-submit"));

    await screen.findByTestId("toast-success");
    expect(store.getState().selection.experimentId).toBe("field-sweep-mock01");
    expect(store.getState().project?.experiments.some((e) => e.name === "Field sweep")).toBe(true);
    await waitFor(() => {
      expect(store.getState().notebook?.path).toBe("experiments/field-sweep-mock01/experiment.ipynb");
    });
    expect(screen.getByTestId("experiment-current").textContent).toContain("Field sweep");
  });

  it("EXP-1c defaults to the Station used by the selected Experiment", async () => {
    const stations = fixtureStations().slice().reverse();
    const { store } = await renderWorkspace(stations);
    const selectedExperiment = store.getState().project?.experiments.find(
      (experiment) => experiment.experimentId === store.getState().selection.experimentId,
    );
    expect(selectedExperiment?.stationId).toBeTruthy();

    fireEvent.click(screen.getByTestId("exp-new"));
    const dialog = await screen.findByTestId("experiment-create");
    const select = within(dialog).getByTestId("exp-create-station") as HTMLSelectElement;
    expect(select.value).toBe(selectedExperiment?.stationId);
  });

  it("EXP-1a keeps the newest Station revision current even when an older revision is ready", async () => {
    const base = fixtureStations()[0]!;
    const stations = [
      {
        ...base,
        stationId: "alphabetically-first-unready",
        name: "AAA unready rack",
        profileHash: "sha256:aaa-unready",
        origin: "import" as const,
        controlReadiness: "driver-unverified" as const,
        stationRevisionId: undefined,
        promotion: undefined,
      },
      {
        ...base,
        stationId: "alphabetically-first-ready",
        name: "AAA simulated rack",
        profileHash: "sha256:aaa-simulated",
        origin: "simulated" as const,
        controlReadiness: "ready" as const,
        stationRevisionId: undefined,
        promotion: undefined,
      },
      {
        ...base,
        stationId: "source-station",
        name: "Shared lab rack",
        profileHash: "sha256:shared-lab-rack",
        origin: "import" as const,
        controlReadiness: "missing-safety" as const,
        stationRevisionId: undefined,
        promotion: undefined,
      },
      {
        ...base,
        stationId: "qdst_older",
        name: "Shared lab rack",
        profileHash: "sha256:shared-lab-rack",
        origin: "promotion" as const,
        stationRevisionId: "a".repeat(64),
        promotion: {
          schemaVersion: "qdevbot.station-promotion/2" as const,
          stationId: "qdst_older",
          stationRevisionId: "a".repeat(64),
          manifestSha256: "b".repeat(64),
          runtimeFingerprintHash: "c".repeat(64),
          qcodesValidatedHash: "d".repeat(64),
          providerResolved: true,
          promotedAt: "2026-08-10T00:00:00.000Z",
          userDriverCodeExecuted: false as const,
          controlReadiness: "ready" as const,
          executionTrustStatus: "authorized" as const,
          executionAuthorizationId: "older-authorization",
          executionAuthoritySha256: "e".repeat(64),
        },
      },
      {
        ...base,
        stationId: "qdst_newer",
        name: "Shared lab rack",
        profileHash: "sha256:shared-lab-rack",
        origin: "promotion" as const,
        controlReadiness: "driver-unverified" as const,
        stationRevisionId: "f".repeat(64),
        promotion: {
          schemaVersion: "qdevbot.station-promotion/1" as const,
          stationId: "qdst_newer",
          stationRevisionId: "f".repeat(64),
          manifestSha256: "1".repeat(64),
          runtimeFingerprintHash: "2".repeat(64),
          qcodesValidatedHash: "3".repeat(64),
          providerResolved: true,
          promotedAt: "2026-08-11T00:00:00.000Z",
          userDriverCodeExecuted: false as const,
          controlReadiness: "driver-unverified" as const,
        },
      },
    ];
    await renderWorkspace(stations);
    fireEvent.click(screen.getByTestId("exp-new"));
    const dialog = await screen.findByTestId("experiment-create");
    const select = within(dialog).getByTestId("exp-create-station") as HTMLSelectElement;
    expect(select.value).toBe("alphabetically-first-ready");
    expect([...select.querySelectorAll("optgroup")].map((group) => group.label)).toEqual([
      "Current Stations",
      "Older revisions",
    ]);
    const olderLabels = [...select.querySelectorAll('optgroup[label="Older revisions"] option')]
      .map((option) => option.textContent);
    const currentOptions = [...select.querySelectorAll('optgroup[label="Current Stations"] option')]
      .map((option) => ({ value: (option as HTMLOptionElement).value, label: option.textContent }));
    expect(currentOptions).toEqual(expect.arrayContaining([
      expect.objectContaining({ value: "qdst_newer", label: expect.stringContaining("driver-unverified") }),
    ]));
    expect(currentOptions.some((option) => option.value === "qdst_older")).toBe(false);
    expect(currentOptions.some((option) => option.value === "source-station")).toBe(false);
    expect(olderLabels).toEqual(expect.arrayContaining([
      expect.stringContaining("revision aaaaaaaa"),
    ]));
    expect(olderLabels.some((label) => label?.includes("missing-safety"))).toBe(false);
  });

  it("EXP-1b blocks control honestly when an unfrozen Station is not control-ready", async () => {
    const { store } = await renderWorkspace();
    expect(await store.addStationEndpoint({
      name: "Remote rack",
      endpoint: { url: "https://station.example.test/mcp", transport: "http", local: false },
    })).toBe(true);
    const station = store.getState().stations.find((candidate) => candidate.name === "Remote rack")!;

    expect(await store.createExperiment({ name: "Remote analysis", stationId: station.stationId })).toBe(true);

    const blocked = await screen.findByTestId("exp-control-blocked");
    expect(blocked.textContent).toContain("Remote rack is missing-safety");
    expect((screen.getByTestId("exp-start-control") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("exp-start-analysis") as HTMLButtonElement).disabled).toBe(false);
  });

  it("explains that data analysis is optional and has no instrument access", async () => {
    await renderWorkspace();

    expect(screen.getByTestId("exp-start-analysis").textContent).toBe("New analysis Session");
    expect(screen.getByText(/opens a separate notebook Session with no instrument access/i).textContent)
      .toContain("not a required step after an experiment");
  });

  it("STA-HEALTH-1 the create dialog runs a real station.health check and shows the honest gate", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("exp-new"));
    const dialog = await screen.findByTestId("experiment-create");
    fireEvent.click(within(dialog).getByTestId("exp-create-health"));

    const result = await within(dialog).findByTestId("exp-create-health-result");
    expect(within(result).getByTestId("exp-create-health-endpoint").textContent).toBe("responded");
    expect(within(result).getByTestId("exp-create-health-nanonis").textContent).toContain("needs attention");
    expect(within(result).getByTestId("exp-create-health-gate").textContent).toContain("not ready to start yet");
  });

  it("EXP-2 starts a control session and shows running state in the tree", async () => {
    const { store, transport } = await renderWorkspace();
    const requestSpy = vi.spyOn(transport, "request");
    expect(screen.getByTestId("exp-start-control").textContent).toBe("New control Session…");
    fireEvent.click(screen.getByTestId("exp-start-control"));
    const switchDialog = await screen.findByTestId("switch-control-confirm");
    expect(switchDialog.textContent).toContain("Start a new control Session?");
    expect(switchDialog.textContent).toContain("Ramp field to 0 T");
    fireEvent.click(within(switchDialog).getByTestId("switch-identity-consent"));
    fireEvent.click(within(switchDialog).getByTestId("switch-control-yes"));
    await waitFor(() => {
      const experiment = store.getState().project?.experiments.find((e) => e.experimentId === "squid-tip-vi-sweep-a1b2c3d4");
      expect(experiment?.sessions.at(-1)?.status).toBe("running");
    });
    const start = requestSpy.mock.calls.find(([request]) => request.method === "experiment.start")?.[0];
    expect(start?.payload).toMatchObject({ confirmIdentityQueries: true });
    expect(store.getState().selection.sessionId).toBeTruthy();
    expect(screen.getByTestId("exp-start-control").textContent).toBe("New control Session…");
    expect(store.getState().harness).not.toBeNull();
    expect(screen.getByTestId("agent-pane").textContent).not.toContain("Agent not initialized");
  });

  it("EXP-2c keeps declared identity/status queries denied until the user explicitly consents for this control Session", async () => {
    const { store, transport } = await renderWorkspace();
    const experimentId = store.getState().runtime!.controlExperimentId!;
    expect(await store.stopExperiment(experimentId)).toBe(true);
    await waitFor(() => expect(store.getState().runtime?.controlExperimentId).toBeUndefined());
    const requestSpy = vi.spyOn(transport, "request");
    requestSpy.mockClear();

    fireEvent.click(screen.getByTestId("exp-start-control"));
    const dialog = await screen.findByTestId("control-start-confirm");
    expect(dialog.textContent).toContain("declared read-only identity/status queries");
    expect(dialog.textContent).toContain("no setting, reset, or network-scan commands");
    expect(requestSpy.mock.calls.some(([request]) => request.method === "experiment.start")).toBe(false);

    fireEvent.click(within(dialog).getByTestId("control-identity-consent"));
    fireEvent.click(within(dialog).getByTestId("control-start-yes"));

    await waitFor(() => {
      const start = requestSpy.mock.calls.find(([request]) => request.method === "experiment.start")?.[0];
      expect(start?.payload).toMatchObject({
        experimentId,
        kernelMode: "control",
        confirmIdentityQueries: true,
      });
    });
  });

  it("returns focus to Start control after the active control Experiment stops", async () => {
    const { store } = await renderWorkspace();
    const experimentId = store.getState().runtime!.controlExperimentId!;
    document.body.tabIndex = -1;
    document.body.focus();

    expect(await store.stopExperiment(experimentId)).toBe(true);

    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("exp-start-control")));
    expect((screen.getByTestId("exp-start-control") as HTMLButtonElement).disabled).toBe(false);
  });

  it("leaves completion focus to the native safety chrome after control stops", async () => {
    const { store } = await renderWorkspace(fixtureStations(), true);
    const experimentId = store.getState().runtime!.controlExperimentId!;
    document.body.tabIndex = -1;
    document.body.focus();

    expect(await store.stopExperiment(experimentId)).toBe(true);

    await waitFor(() => expect(store.getState().runtime?.controlExperimentId).toBeUndefined());
    await new Promise((resolve) => window.setTimeout(resolve, 150));
    expect(document.activeElement).toBe(document.body);
  });

  it("requires a safety acceptance record before a non-bundled Station control start", async () => {
    const stations = fixtureStations().map((station) => station.stationId === "station-sim-01" ? {
      ...station,
      stationType: "local" as const,
      executionTrustStatus: "authorized" as const,
      safetyProvider: {
        providerId: "qdevbot.virtual-dual-mock-dac",
        providerRevision: "c".repeat(64),
      },
    } : station);
    const { store, transport } = await renderWorkspace(stations);
    const experimentId = store.getState().runtime!.controlExperimentId!;
    expect(await store.stopExperiment(experimentId)).toBe(true);
    await waitFor(() => expect(store.getState().runtime?.controlExperimentId).toBeUndefined());
    const requestSpy = vi.spyOn(transport, "request");
    requestSpy.mockClear();

    fireEvent.click(screen.getByTestId("exp-start-control"));
    const dialog = await screen.findByTestId("control-start-confirm");
    const start = within(dialog).getByTestId("control-start-yes") as HTMLButtonElement;
    expect(dialog.textContent).toContain("Safety acceptance record");
    expect(start.disabled).toBe(true);

    fireEvent.click(within(dialog).getByTestId("control-safety-confirm"));
    fireEvent.change(within(dialog).getByTestId("control-safety-evidence"), {
      target: { value: "Virtual MockDAC zero-state check, 2026-08-11" },
    });
    expect(start.disabled).toBe(false);
    fireEvent.click(start);

    await waitFor(() => {
      const request = requestSpy.mock.calls.find(([candidate]) => candidate.method === "experiment.start")?.[0];
      expect(request?.payload).toMatchObject({
        confirmSafetyProvider: true,
        manualSafetyEvidence: "Virtual MockDAC zero-state check, 2026-08-11",
      });
    });
  });

  it("EXP-2b cancels a stale switch confirmation without stopping the new owner", async () => {
    const { store, transport } = await renderWorkspace();
    const target = store.getState().project!.experiments[1]!;
    store.selectExperiment(target);
    await waitFor(() => expect(screen.getByTestId("experiment-current").textContent).toContain(target.name));
    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("exp-start-control"));
    const dialog = await screen.findByTestId("switch-control-confirm");

    transport.setAuthoritativeState({
      runtime: { ...store.getState().runtime!, controlExperimentId: target.experimentId },
    });
    await store.refreshRuntime();
    fireEvent.click(within(dialog).getByTestId("switch-control-yes"));

    await waitFor(() => expect(screen.getByTestId("toast-warning").textContent).toContain("stale confirmation"));
    const mutationMethods = requestSpy.mock.calls
      .map(([request]) => request.method)
      .filter((method) => method === "experiment.stop" || method === "experiment.start");
    expect(mutationMethods).toEqual([]);
  });

  it("EXP-3 analysis start warns when another Experiment controls instruments, with suppression", async () => {
    const { store } = await renderWorkspace();
    // Fixture runtime says the control Experiment is squid-tip; select the other one.
    const other = store.getState().project!.experiments.find((e) => e.experimentId === "tip-conditioning-e5f6a7b8")!;
    store.selectExperiment(other);
    await waitFor(() => {
      expect(screen.getByTestId("experiment-current").textContent).toContain("Tip conditioning");
    });
    fireEvent.click(screen.getByTestId("exp-start-analysis"));

    const dialog = await screen.findByTestId("analysis-confirm");
    expect(dialog.textContent).toContain("Analyze saved data without instruments?");
    expect(dialog.textContent).toContain("no Station, no QCoDeS instruments, and no InstrMCP");
    expect(within(dialog).getByTestId("analysis-confirm-yes").textContent).toContain("Open without instruments");
    fireEvent.click(within(dialog).getByTestId("analysis-suppress"));
    fireEvent.click(within(dialog).getByTestId("analysis-confirm-yes"));
    await waitFor(() => {
      expect(store.getState().project?.experiments.find((e) => e.experimentId === other.experimentId)?.sessions.at(-1)?.kernelMode).toBe("analysis");
    });
  });

  it("EXP-4 Stop preview lists affected tasks and preserve capability before stopping", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("exp-stop"));
    const dialog = await screen.findByTestId("stop-preview");
    expect(within(dialog).getByTestId("stop-preview-tasks").textContent).toContain("V-I sweep");
    expect(dialog.textContent).toContain("safety finalization");

    // Preserve-state path only because the preview allows it.
    fireEvent.click(within(dialog).getByTestId("stop-preserve"));
    await screen.findByTestId("toast-info");
  });

  it("EXP-5 Emergency Stop is always visible and enters safety lock with failed instruments", async () => {
    const { store } = await renderWorkspace();
    fireEvent.click(screen.getByTestId("exp-estop"));
    const dialog = await screen.findByTestId("estop-confirm");
    expect(dialog.textContent).toContain("bypasses the Agent and the notebook");
    fireEvent.click(within(dialog).getByTestId("estop-confirm-yes"));

    const banner = await screen.findByTestId("safety-lock-banner");
    expect(banner.textContent).toContain("nanonis");
    expect(store.getState().safety?.safetyLock).toBe(true);
  });
});

describe("SAFE/REC: safety reconcile and runtime recovery", () => {
  it("SAFE-1 reconcile requires an explicit verified-recovery confirmation", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("recovery-banner");
    const failedSessionId = store.getState().runtime!.controlSessionId!;

    fireEvent.click(screen.getByTestId("exp-estop"));
    fireEvent.click(await screen.findByTestId("estop-confirm-yes"));
    await screen.findByTestId("safety-lock-banner");
    const experiment = store.getState().project!.experiments[0]!;
    act(() => store.selectExperiment(experiment));
    expect(store.getState().selection.sessionId).toBeNull();
    expect(screen.getByTestId("recovery-blocked-by-safety").textContent).toContain(
      "Verify Station safe state",
    );
    expect(screen.queryByTestId("recovery-retry")).toBeNull();

    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("safety-reconcile"));
    expect(screen.getByTestId("safety-reconcile-explanation").textContent).toContain(
      "starts a fresh control kernel with the same conversation and Notebook",
    );
    fireEvent.click(await screen.findByTestId("safety-reconcile-confirm"));
    await screen.findByText("Station safe; Session recovered");
    expect(store.getState().safety?.safetyLock).toBe(false);
    expect(screen.queryByTestId("safety-lock-banner")).toBeNull();
    expect(store.getState().recoveryNotice).toBeNull();
    expect(screen.queryByTestId("recovery-banner")).toBeNull();
    expect(store.getState().selection.sessionId).toBe(failedSessionId);
    expect(requestSpy.mock.calls.map(([request]) => request.method)).toContain("session.resume");

    const stoppedSession = experiment.sessions[0]!;
    act(() => {
      transport.emitForSession("runtime.failed", {
        component: "InstrMCP",
        summary: "late failure from the ended control runtime",
        recoverable: true,
        affectedSessionId: stoppedSession.sessionId,
      }, { experimentId: experiment.experimentId, sessionId: stoppedSession.sessionId });
    });
    expect(store.getState().recoveryNotice).toBeNull();
    expect(screen.queryByTestId("recovery-banner")).toBeNull();
  });

  it("SAFE-1B lets a corrected compatible Station revision verify the lock without resuming the immutable failed Experiment", async () => {
    const base = fixtureStations()[0]!;
    const corrected = {
      ...base,
      stationId: "station-sim-corrected",
      name: "Corrected SQUID Lab",
      snapshotId: undefined,
      runtimeFingerprintHash: "f".repeat(64),
      controlDescriptorHash: "sha256:corrected-safety-plan",
    };
    const { store, transport } = await renderWorkspace([...fixtureStations(), corrected]);
    fireEvent.click(screen.getByTestId("exp-estop"));
    fireEvent.click(await screen.findByTestId("estop-confirm-yes"));
    await screen.findByTestId("safety-lock-banner");

    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("safety-reconcile"));
    expect(screen.getByTestId("safety-reconcile-explanation").dataset.recoveryBranch).toBe("resume");
    expect(screen.getByTestId("safety-reconcile-confirm").textContent).toBe("Verify safe state and recover Session");
    fireEvent.change(screen.getByTestId("safety-recovery-station"), {
      target: { value: corrected.stationId },
    });
    // The banner now describes the corrected-Station path, not a resume.
    const explanation = screen.getByTestId("safety-reconcile-explanation");
    expect(explanation.dataset.recoveryBranch).toBe("corrected-station");
    expect(explanation.textContent).toContain("is not resumed; create a new Experiment with the corrected Station");
    expect(explanation.textContent).not.toContain("starts a fresh control kernel");
    expect(screen.getByTestId("safety-reconcile-confirm").textContent).toBe("Verify safe state");
    fireEvent.click(screen.getByTestId("safety-recovery-acceptance-confirm"));
    fireEvent.change(screen.getByTestId("safety-recovery-acceptance-evidence"), {
      target: { value: "Virtual QDB safe-value acceptance, 2026-08-25" },
    });
    fireEvent.click(screen.getByTestId("safety-reconcile-confirm"));

    await screen.findByText("Station safe; use the corrected Station");
    const resolveRequest = requestSpy.mock.calls
      .map(([request]) => request)
      .find((request) => request.method === "safety.resolve");
    expect(resolveRequest?.payload).toMatchObject({
      recoveryStationId: corrected.stationId,
      confirmSafetyProvider: true,
      manualSafetyEvidence: "Virtual QDB safe-value acceptance, 2026-08-25",
    });
    const methods = requestSpy.mock.calls.map(([request]) => request.method);
    expect(methods).not.toContain("session.resume");
    expect(methods).not.toContain("experiment.start");
    expect(store.getState().safety?.safetyLock).toBe(false);
    expect(screen.queryByText("Station safe; Session recovered")).toBeNull();
  });

  it("REC-1 runtime failure shows a component banner and recover clears it", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));

    const banner = await screen.findByTestId("recovery-banner");
    expect(banner.textContent).toContain("instrMCP");
    const originalRequest = transport.request.bind(transport);
    let finishRecovery!: () => void;
    const recoveryGate = new Promise<void>((resolve) => { finishRecovery = resolve; });
    vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method === "runtime.recover") await recoveryGate;
      return originalRequest(request);
    });
    fireEvent.click(screen.getByTestId("recovery-retry"));
    expect((await screen.findByTestId("recovery-progress")).textContent).toContain(
      "no measurement or hardware action is replayed",
    );
    finishRecovery();
    await waitFor(() => {
      expect(store.getState().recoveryNotice).toBeNull();
    });
    await screen.findByText("Runtime recovered");
  });

  it("REC-1B reports a successful button request even when no recovery event arrives", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("recovery-banner");

    const originalRequest = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method === "runtime.recover") {
        const runtime = {
          ...store.getState().runtime!,
          projectServer: "ready",
          kernel: "ready",
          instrMcp: "connected",
          agent: "ready",
        } as const;
        transport.setAuthoritativeState({ runtime });
        return {
          schemaVersion: "1.0.0",
          requestId: request.requestId,
          sessionId: runtime.controlSessionId ?? null,
          ok: true,
          payload: { runtime, stationHealth: null },
        } as unknown as DesktopResponse;
      }
      return originalRequest(request);
    });

    fireEvent.click(screen.getByTestId("recovery-retry"));

    await screen.findByText("Runtime recovered");
    expect(store.getState().recoveryNotice).toBeNull();
    expect(store.getState().runtime?.instrMcp).toBe("connected");
  });

  it("REC-2 refreshes runtime authority before recovery and clears a stale recovery action", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("recovery-banner");
    const experiment = store.getState().project!.experiments[0]!;
    const failedSessionId = store.getState().runtime!.controlSessionId!;
    act(() => store.selectExperiment(experiment));
    expect(store.getState().selection.sessionId).toBeNull();

    const requestSpy = vi.spyOn(transport, "request");
    transport.setAuthoritativeState({ runtime: {
      ...store.getState().runtime!,
      agent: "stopped",
      instrMcp: "disconnected",
      controlExperimentId: undefined,
      controlSessionId: undefined,
    } });
    fireEvent.click(screen.getByTestId("recovery-retry"));

    await screen.findByText("Runtime recovered");
    expect(store.getState().recoveryNotice).toBeNull();
    expect(requestSpy.mock.calls.map(([request]) => request.method)).toContain("runtime.status");
    expect(requestSpy.mock.calls.map(([request]) => request.method)).not.toContain("runtime.recover");
    expect(requestSpy.mock.calls.map(([request]) => request.method)).toContain("session.resume");
    expect(store.getState().selection.sessionId).toBe(failedSessionId);
  });

  it("REC-2B resumes the preserved Session when control ends between status and recovery", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("recovery-banner");
    const failedSessionId = store.getState().runtime!.controlSessionId!;
    const originalRequest = transport.request.bind(transport);
    const requestSpy = vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method === "runtime.recover") {
        transport.setAuthoritativeState({ runtime: {
          ...store.getState().runtime!,
          agent: "stopped",
          instrMcp: "disconnected",
          controlExperimentId: undefined,
          controlSessionId: undefined,
        } });
        throw new Error(`Experiment ${store.getState().project!.experiments[0]!.experimentId} is not the active control Experiment.`);
      }
      return originalRequest(request);
    });

    fireEvent.click(screen.getByTestId("recovery-retry"));

    await screen.findByText("Runtime recovered");
    expect(store.getState().recoveryNotice).toBeNull();
    expect(requestSpy.mock.calls.map(([request]) => request.method).filter((method) => method === "runtime.status"))
      .toHaveLength(2);
    expect(requestSpy.mock.calls.map(([request]) => request.method)).toContain("session.resume");
    expect(store.getState().selection.sessionId).toBe(failedSessionId);
  });

  it("REC-2C reconciles every failed recovery request against authoritative ownership", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("recovery-banner");
    const failedSessionId = store.getState().runtime!.controlSessionId!;
    const originalRequest = transport.request.bind(transport);
    const requestSpy = vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method === "runtime.recover") {
        transport.setAuthoritativeState({ runtime: {
          ...store.getState().runtime!,
          agent: "stopped",
          instrMcp: "disconnected",
          controlExperimentId: undefined,
          controlSessionId: undefined,
        } });
        throw new Error("The control runtime ended while recovery was starting.");
      }
      return originalRequest(request);
    });

    fireEvent.click(screen.getByTestId("recovery-retry"));

    await screen.findByText("Runtime recovered");
    expect(store.getState().recoveryNotice).toBeNull();
    expect(requestSpy.mock.calls.map(([request]) => request.method).filter((method) => method === "runtime.status"))
      .toHaveLength(2);
    expect(requestSpy.mock.calls.map(([request]) => request.method)).toContain("session.resume");
    expect(store.getState().selection.sessionId).toBe(failedSessionId);
  });

  it("REC-2D does not report failure when authoritative status confirms recovery won the race", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("recovery-banner");
    const originalRequest = transport.request.bind(transport);
    const requestSpy = vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method === "runtime.recover") {
        const runtime = {
          ...store.getState().runtime!,
          projectServer: "ready",
          kernel: "ready",
          instrMcp: "connected",
          agent: "ready",
        } as const;
        transport.setAuthoritativeState({ runtime });
        act(() => {
          transport.emitForSession("runtime.recovered", {
            component: "live-observability",
            stationHealth: null,
          }, {
            experimentId: runtime.controlExperimentId!,
            sessionId: runtime.controlSessionId!,
          });
        });
        throw new Error("The recovery request connection closed after completion.");
      }
      return originalRequest(request);
    });

    fireEvent.click(screen.getByTestId("recovery-retry"));

    await waitFor(() => expect(store.getState().recoveryNotice).toBeNull());
    expect(requestSpy.mock.calls.map(([request]) => request.method).filter((method) => method === "runtime.status"))
      .toHaveLength(2);
    expect(screen.queryByText("Recovery failed")).toBeNull();
    expect(screen.queryByTestId("recovery-error")).toBeNull();
    expect(store.getState().runtime?.instrMcp).toBe("connected");
  });

  it("REC-2E exposes a real recovery action when the Desktop supervisor disconnects", async () => {
    const { store, transport } = await renderWorkspace();
    const runtimeBeforeDrop = store.getState().runtime!;
    const experiment = store.getState().project!.experiments.find(
      (candidate) => candidate.experimentId === runtimeBeforeDrop.controlExperimentId,
    )!;
    const session = experiment.sessions.find(
      (candidate) => candidate.sessionId === runtimeBeforeDrop.controlSessionId,
    )!;
    session.qdevbotSessionRef = "/missing-history/agent-session.jsonl";
    transport.setAuthoritativeState({ project: structuredClone(store.getState().project!) });

    act(() => {
      transport.emitConnectionIssue({
        code: "SUPERVISOR_DISCONNECTED",
        detail: "Desktop supervisor connection closed; in-flight requests were not replayed.",
      });
    });

    expect((await screen.findByTestId("recovery-banner")).textContent).toContain("Desktop backend");
    expect(screen.getByTestId("recovery-retry").textContent).toContain("Recover (fresh Station check)");
    expect(store.getState().runtime).toMatchObject({
      projectServer: "failed",
      agent: "failed",
      kernel: "failed",
      instrMcp: "failed",
    });

    transport.setAuthoritativeState({
      runtime: {
        ...runtimeBeforeDrop,
        agent: "stopped",
        kernel: "stopped",
        instrMcp: "disconnected",
        controlExperimentId: undefined,
        controlSessionId: undefined,
      },
    });
    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("recovery-retry"));

    await waitFor(() => {
      expect(requestSpy.mock.calls.map(([request]) => request.method)).toContain("experiment.start");
      expect(store.getState().recoveryNotice).toBeNull();
    });
    expect(screen.queryByText("Recovery failed")).toBeNull();
  });

  it("REC-3 keeps the preserved Session selected when its fresh runtime cannot start", async () => {
    const { store, transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("recovery-banner");
    const failedSessionId = store.getState().runtime!.controlSessionId!;

    transport.setAuthoritativeState({ runtime: {
      ...store.getState().runtime!,
      agent: "stopped",
      instrMcp: "disconnected",
      controlExperimentId: undefined,
      controlSessionId: undefined,
    } });
    const originalRequest = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method === "session.resume") throw new Error("Fresh control kernel did not become ready");
      return originalRequest(request);
    });
    fireEvent.click(screen.getByTestId("recovery-retry"));

    expect((await screen.findByTestId("recovery-error")).textContent).toContain(
      "The failed run ended, but its Session could not be restarted",
    );
    expect(store.getState().selection.sessionId).toBe(failedSessionId);
    expect(screen.getByTestId("session-continue-cta").textContent).toContain("Continue Session");
  });

  it("REC-4 ignores a late runtime failure from an Experiment that no longer owns control", async () => {
    const { store, transport } = await renderWorkspace();
    const runtime = store.getState().runtime!;

    act(() => {
      transport.emitForSession("runtime.failed", {
        component: "InstrMCP",
        summary: "late failure from the previous run",
        recoverable: true,
      }, { experimentId: "previous-experiment", sessionId: "previous-session" });
    });

    expect(runtime.controlExperimentId).toBeTruthy();
    expect(store.getState().recoveryNotice).toBeNull();
    expect(screen.queryByTestId("recovery-banner")).toBeNull();
  });

  it("REC-5 keeps a recovery failure visible and makes retry state explicit", async () => {
    const { transport } = await renderWorkspace();
    fireEvent.change(screen.getByTestId("composer-input"), { target: { value: "fail-runtime" } });
    fireEvent.click(screen.getByTestId("send-button"));
    await screen.findByTestId("recovery-banner");

    const originalRequest = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method === "runtime.recover") throw new Error("Station did not answer the fresh health check");
      return originalRequest(request);
    });
    fireEvent.click(screen.getByTestId("recovery-retry"));

    expect((await screen.findByTestId("recovery-error")).textContent).toContain(
      "Recovery did not finish: Station did not answer the fresh health check",
    );
    expect(screen.getByTestId("recovery-retry").textContent).toContain("Try recovery again");
  });
});

describe("NB: bound notebook, synchronized compact flow, and file tabs", () => {
  it("NB-1 opens the exact notebook by default and flushes its Jupyter frontend before Compact Flow", async () => {
    const { transport } = await renderWorkspace();
    const iframe = (await screen.findByTestId("jupyter-iframe")) as HTMLIFrameElement;
    expect(iframe.getAttribute("aria-hidden")).toBe("false");
    expect(iframe.src).toBe(
      "http://127.0.0.1:8888/doc/workspaces/qdevbot-squid-tip-vi-sweep-a1b2c3d4/tree/experiments/squid-tip-vi-sweep-a1b2c3d4/experiment.ipynb?token=test-token-123",
    );
    expect(screen.getByTestId("notebook-bound-path").textContent).toBe(
      "experiments/squid-tip-vi-sweep-a1b2c3d4/experiment.ipynb",
    );
    expect(screen.queryByTestId("file-list")).toBeNull();
    expect(screen.queryByTestId("cell-flow")).toBeNull();

    const requestSpy = vi.spyOn(transport, "request");
    requestSpy.mockClear();
    fireEvent.click(screen.getByTestId("notebook-expand"));
    const flow = await screen.findByTestId("cell-flow");
    await waitFor(() => {
      const notebookMethods = requestSpy.mock.calls
        .map(([request]) => request.method)
        .filter((method) => method === "notebook.flush" || method === "notebook.summary");
      expect(notebookMethods.slice(0, 2)).toEqual(["notebook.flush", "notebook.summary"]);
    });
    expect(screen.getByTestId("jupyter-iframe")).toBe(iframe);
    expect(iframe.getAttribute("aria-hidden")).toBe("true");
    expect(within(flow).getByTestId("cell-c1").textContent).toContain("mcp_start");
    expect(within(flow).getByTestId("cell-c2").textContent).toContain("201 points");
    expect(within(flow).getByTestId("cell-c3").textContent).toContain("markdown");
  });

  it("NB-1b keeps a foreground notebook flush authoritative over a concurrent background refresh", async () => {
    const { store, transport } = await renderWorkspace();
    const experimentId = store.getState().selection.experimentId!;
    const originalRequest = transport.request.bind(transport);
    let markFlushStarted!: () => void;
    const flushStarted = new Promise<void>((resolve) => { markFlushStarted = resolve; });
    let releaseFlush!: () => void;
    const flushGate = new Promise<void>((resolve) => { releaseFlush = resolve; });
    const requestSpy = vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method === "notebook.flush") {
        markFlushStarted();
        await flushGate;
      }
      return originalRequest(request);
    });

    fireEvent.click(screen.getByTestId("notebook-expand"));
    await flushStarted;
    const backgroundLoad = store.loadNotebook(experimentId);
    releaseFlush();
    await backgroundLoad;

    await screen.findByTestId("cell-flow");
    const notebookMethods = requestSpy.mock.calls
      .map(([request]) => request.method)
      .filter((method) => method === "notebook.flush" || method === "notebook.summary");
    expect(notebookMethods[0]).toBe("notebook.flush");
    expect(notebookMethods.filter((method) => method === "notebook.flush")).toHaveLength(1);
  });

  it("NB-1c enters Compact Flow after a successful flush when a newer same-Experiment summary owns state", async () => {
    const { store, transport } = await renderWorkspace();
    const experimentId = store.getState().selection.experimentId!;
    const originalRequest = transport.request.bind(transport);
    let markForegroundSummaryStarted!: () => void;
    const foregroundSummaryStarted = new Promise<void>((resolve) => { markForegroundSummaryStarted = resolve; });
    let releaseForegroundSummary!: () => void;
    const foregroundSummaryGate = new Promise<void>((resolve) => { releaseForegroundSummary = resolve; });
    let heldForegroundSummary = false;
    vi.spyOn(transport, "request").mockImplementation(async (request) => {
      if (request.method === "notebook.summary" && !heldForegroundSummary) {
        heldForegroundSummary = true;
        markForegroundSummaryStarted();
        await foregroundSummaryGate;
      }
      return originalRequest(request);
    });

    fireEvent.click(screen.getByTestId("notebook-expand"));
    await foregroundSummaryStarted;
    const laterRefresh = (store as unknown as {
      performNotebookLoad(id: string, flushFrontend: boolean): Promise<boolean>;
    }).performNotebookLoad(experimentId, false);
    await laterRefresh;
    releaseForegroundSummary();

    await screen.findByTestId("cell-flow");
  });

  it("NB-2 switching Experiments opens the new bound notebook without destroying the control frontend", async () => {
    const { store } = await renderWorkspace();
    const controlFrontend = await screen.findByTestId("jupyter-iframe");
    const other = store.getState().project!.experiments.find(
      (experiment) => experiment.experimentId === "tip-conditioning-e5f6a7b8",
    )!;

    store.selectExperiment(other);
    await waitFor(() => {
      expect(screen.getByTestId("notebook-bound-path").textContent).toBe(other.mainNotebook);
    });
    const selectedFrontend = screen.getByTestId("jupyter-iframe") as HTMLIFrameElement;
    expect(selectedFrontend.src).toBe(
      "http://127.0.0.1:8888/doc/workspaces/qdevbot-tip-conditioning-e5f6a7b8/tree/experiments/tip-conditioning-e5f6a7b8/experiment.ipynb?token=test-token-123",
    );
    expect(selectedFrontend.getAttribute("aria-hidden")).toBe("false");
    const keptAliveControl = screen.getByTestId("control-jupyter-keepalive");
    expect(keptAliveControl).toBe(controlFrontend);
    expect(keptAliveControl.getAttribute("aria-hidden")).toBe("true");

    store.selectExperiment(store.getState().project!.experiments[0]!);
    await waitFor(() => expect(screen.getByTestId("jupyter-iframe")).toBe(controlFrontend));
    expect(controlFrontend.getAttribute("aria-hidden")).toBe("false");
  });

  it("NB-2b refreshes Compact Flow only for notebook evidence from the selected Experiment", async () => {
    const { store, transport } = await renderWorkspace();
    const requestSpy = vi.spyOn(transport, "request");
    requestSpy.mockClear();
    const experimentId = store.getState().selection.experimentId!;

    transport.emitForSession("notebook.evidence", {
      relativePath: store.getState().project!.experiments[0]!.mainNotebook,
      contentSha256: "a".repeat(64),
      codeCellCount: 3,
      executedCodeCells: 2,
      outputCount: 1,
      errorOutputCount: 0,
      tutorialRunIds: [],
    }, { experimentId, sessionId: "desk-session-08" });
    await waitFor(() => {
      expect(requestSpy.mock.calls.some(([request]) =>
        request.method === "notebook.summary" && request.payload.experimentId === experimentId,
      )).toBe(true);
    });

    requestSpy.mockClear();
    transport.emitForSession("notebook.evidence", {
      relativePath: "experiments/other/experiment.ipynb",
      contentSha256: "b".repeat(64),
      codeCellCount: 1,
      executedCodeCells: 1,
      outputCount: 1,
      errorOutputCount: 0,
      tutorialRunIds: [],
    }, { experimentId: "other-experiment", sessionId: "desk-session-other" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requestSpy.mock.calls.some(([request]) => request.method === "notebook.summary")).toBe(false);
  });

  it("NB-3 file tabs read real content previews via project.files.read and open in JupyterLab with the token preserved", async () => {
    const { store } = await renderWorkspace();
    await store.stopExperiment("squid-tip-vi-sweep-a1b2c3d4");
    fireEvent.click(screen.getByTestId("tab-files"));
    const list = await screen.findByTestId("file-list");
    fireEvent.click(within(list).getByTestId("file-readme.md"));

    // Preview comes from project.files.read — real content, size, sha256.
    const preview = await screen.findByTestId("file-preview");
    expect(within(preview).getByTestId("file-preview-content").textContent).toContain("Auto Tip Measurement");
    expect(preview.textContent).toContain("sha256:");

    // Opening embeds JupyterLab with the token query intact, not appended.
    fireEvent.click(within(preview).getByTestId("file-open-lab"));
    const iframe = await screen.findByTestId("jupyter-iframe");
    expect((iframe as HTMLIFrameElement).src).toBe(
      "http://127.0.0.1:8888/lab/tree/readme.md?token=test-token-123",
    );
  });

  it("NB-4 keeps multiple Project files open as switchable and closeable tabs", async () => {
    const { store } = await renderWorkspace();
    fireEvent.click(screen.getByTestId("tab-files"));
    const root = await screen.findByTestId("file-list");
    fireEvent.click(within(root).getByTestId("file-readme.md"));
    await screen.findByTestId("file-tab-readme.md");

    await store.loadFiles("artifacts/");
    const artifacts = await screen.findByTestId("file-analysis-notes.md");
    fireEvent.click(artifacts);

    const analysisPath = "artifacts/squid-tip-vi-sweep-a1b2c3d4/analysis-notes.md";
    expect((await screen.findByTestId(`file-tab-${analysisPath}`)).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("file-tab-readme.md").getAttribute("aria-selected")).toBe("false");
    expect(screen.getByTestId("file-preview").textContent).toContain(analysisPath);

    fireEvent.click(screen.getByTestId("file-tab-readme.md"));
    expect(screen.getByTestId("file-tab-readme.md").getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("file-preview").textContent).toContain("readme.md");

    fireEvent.click(screen.getByTestId("file-tab-close-readme.md"));
    expect(screen.queryByTestId("file-tab-readme.md")).toBeNull();
    expect(screen.getByTestId(`file-tab-${analysisPath}`).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("file-preview").textContent).toContain(analysisPath);
  });

  it("NB-5 preserves Compact Flow while visiting Project files", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("notebook-expand"));
    await screen.findByTestId("cell-flow");

    fireEvent.click(screen.getByTestId("tab-files"));
    fireEvent.click(within(await screen.findByTestId("file-list")).getByTestId("file-readme.md"));
    await screen.findByTestId("file-preview");
    fireEvent.click(screen.getByTestId("tab-notebook"));

    expect(await screen.findByTestId("cell-flow")).toBeTruthy();
    expect(screen.getByTestId("jupyter-iframe").getAttribute("aria-hidden")).toBe("true");
  });

  it("NB-6 isolates open Project file tabs per Experiment and restores each workspace", async () => {
    const { store } = await renderWorkspace();
    const firstExperiment = store.getState().project!.experiments[0]!;
    const otherExperiment = store.getState().project!.experiments[1]!;

    fireEvent.click(screen.getByTestId("notebook-expand"));
    await screen.findByTestId("cell-flow");
    fireEvent.click(screen.getByTestId("tab-files"));
    fireEvent.click(within(await screen.findByTestId("file-list")).getByTestId("file-readme.md"));
    await screen.findByTestId("file-tab-readme.md");

    store.selectExperiment(otherExperiment);
    await waitFor(() => expect(screen.getByTestId("notebook-bound-path").textContent).toBe(otherExperiment.mainNotebook));
    expect(screen.queryByTestId("cell-flow")).toBeNull();
    expect(screen.getByTestId("jupyter-iframe").getAttribute("aria-hidden")).toBe("false");
    fireEvent.click(screen.getByTestId("tab-files"));
    await screen.findByTestId("file-list");
    expect(screen.queryByTestId("file-workspace-tabs")).toBeNull();

    fireEvent.click(screen.getByTestId("file-readme.md"));
    await screen.findByTestId("file-tab-readme.md");
    fireEvent.click(screen.getByTestId("file-tab-close-readme.md"));
    expect(screen.queryByTestId("file-workspace-tabs")).toBeNull();

    store.selectExperiment(firstExperiment);
    await waitFor(() => expect(screen.getByTestId("notebook-bound-path").textContent).toBe(firstExperiment.mainNotebook));
    expect(await screen.findByTestId("cell-flow")).toBeTruthy();
    fireEvent.click(screen.getByTestId("tab-files"));
    expect((await screen.findByTestId("file-tab-readme.md")).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("file-preview").textContent).toContain("readme.md");
  });
});

describe("DISC: resource discovery with per-resource identity confirmation", () => {
  it("DISC-1 discovery lists resources, policy, and unavailable kinds", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("nav-home"));
    fireEvent.click(await screen.findByTestId("action-stations"));
    fireEvent.click(within(await screen.findByTestId("welcome-stations")).getByText("Advanced: raw Station YAML"));
    fireEvent.click(await screen.findByTestId("discover-resources"));

    const list = await screen.findByTestId("discovery-resources");
    expect(list.textContent).toContain("USB0::0x1AB1::0x0615");
    expect(screen.getByTestId("discovery-policy").textContent).toContain("no network scan");
    expect(screen.getByTestId("discovery-unavailable").textContent).toContain("serial");
  });

  it("DISC-2 identity query requires an explicit per-resource confirmation", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("nav-home"));
    fireEvent.click(await screen.findByTestId("action-stations"));
    fireEvent.click(within(await screen.findByTestId("welcome-stations")).getByText("Advanced: raw Station YAML"));
    fireEvent.click(await screen.findByTestId("discover-resources"));
    await screen.findByTestId("discovery-resources");

    fireEvent.click(screen.getByTestId("identity-query-visa-192250643fd49346f07d"));
    fireEvent.click(await screen.findByTestId("identity-confirm-visa-192250643fd49346f07d"));
    const identity = await screen.findByTestId("identity-visa-192250643fd49346f07d");
    expect(identity.textContent).toContain("Simulated Instruments");
    expect(identity.textContent).toContain("op-");
  });
});

describe("PICKER: native directory selection", () => {
  it("PICKER-1 Browse fills the path through the host picker", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByTestId("nav-home"));
    fireEvent.click(await screen.findByTestId("close-active-project"));
    fireEvent.click(await screen.findByTestId("close-stop-close"));
    fireEvent.click(await screen.findByTestId("action-open"));
    fireEvent.click(await screen.findByTestId("open-browse"));
    const input = (await screen.findByLabelText("Project directory")) as HTMLInputElement;
    expect(input.value).toBe("/Users/scientist/Projects/picked-from-picker");
  });
});
