// @vitest-environment jsdom
/**
 * TUT tests (UI-only mock): the guided Tutorial journey end to end. Every
 * step is authority-driven (tutorial.updated / desktop.state.get) — the guide
 * never advances locally and consent stays inside JupyterLab. Payloads are
 * asserted exactly via transport.request spies, never just component presence.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../../desktop/webview/src/app/App";
import { DesktopStore, StoreProvider } from "../../desktop/webview/src/state/desktop-store";
import { createMemoryPrefsStore } from "../../desktop/webview/src/state/persistence";
import { DesktopClient } from "../../desktop/webview/src/transport/client";
import { fixtureStations } from "../../desktop/webview/src/transport/fixtures";
import { MockTransport } from "../../desktop/webview/src/transport/mock";
import type { DesktopRequest, DesktopResponse } from "../../src/desktop/contract";

afterEach(() => cleanup());

async function renderApp(
  transport = new MockTransport({ latency: 0 }),
  prefs = createMemoryPrefsStore(),
) {
  const client = new DesktopClient(transport);
  const store = new DesktopStore(client, { prefs });
  render(
    <StoreProvider value={store}>
      <App />
    </StoreProvider>,
  );
  await screen.findByTestId("agent-pane");
  return { store, transport, client };
}

/** Close the auto-restored fixture Project so the Welcome tutorial row is enabled. */
async function closeProjectViaUi(store: DesktopStore) {
  fireEvent.click(screen.getByTestId("nav-home"));
  fireEvent.click(await screen.findByTestId("close-active-project"));
  if (store.getState().runtime?.controlExperimentId) {
    fireEvent.click(await screen.findByTestId("close-stop-close"));
  }
  await screen.findByTestId("recent-projects");
}

async function renderWelcome(transport = new MockTransport({ latency: 0 })) {
  const app = await renderApp(transport);
  await closeProjectViaUi(app.store);
  return app;
}

async function createTutorial() {
  fireEvent.click(screen.getByTestId("action-tutorial"));
  await screen.findByTestId("run-tutorial");
  fireEvent.click(screen.getByTestId("run-tutorial-button"));
  await screen.findByTestId("agent-pane");
  return screen.findByTestId("tutorial-guide");
}

async function startTutorialControl() {
  fireEvent.click(screen.getByTestId("tutorial-start-control"));
  await waitFor(() => {
    expect(screen.getByTestId("tutorial-phase").textContent).toContain("Control is ready");
  }, { timeout: 4000 });
}

async function sendPromptAndAwait(phase: string) {
  fireEvent.click(screen.getByTestId("tutorial-send-prompt"));
  await waitFor(() => {
    expect(screen.getByTestId("tutorial-phase").textContent).toContain(phase);
  }, { timeout: 4000 });
}

class DropTutorialEventsTransport extends MockTransport {
  override async request(request: DesktopRequest): Promise<DesktopResponse> {
    const response = await super.request(request);
    if (request.method === "experiment.start") {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return response;
  }

  override onEvent(listener: Parameters<MockTransport["onEvent"]>[0]): () => void {
    return super.onEvent((event) => {
      if (event.eventType !== "tutorial.updated") listener(event);
    });
  }
}

class HeldSettingsTransport extends MockTransport {
  releaseSettings!: () => void;
  private readonly settingsGate = new Promise<void>((resolve) => {
    this.releaseSettings = resolve;
  });

  override async request(request: DesktopRequest): Promise<DesktopResponse> {
    if (request.method === "config.get" || request.method === "model.list") {
      await this.settingsGate;
    }
    return super.request(request);
  }
}

class FreshInstallTutorialTransport extends MockTransport {
  private tutorialCreated = false;

  override async request(request: DesktopRequest): Promise<DesktopResponse> {
    if (request.method === "station.list" && !this.tutorialCreated) {
      return {
        requestId: request.requestId,
        ok: true,
        result: { stations: [] },
      } as DesktopResponse;
    }
    const response = await super.request(request);
    if (request.method === "tutorial.create" && response.ok) this.tutorialCreated = true;
    return response;
  }
}

describe("TUT: Tutorial journey", () => {
  it("TUT-1 Skip is prefs-only — zero requests, no project, and re-show works", async () => {
    const { store, transport } = await renderWelcome();
    fireEvent.click(screen.getByTestId("action-tutorial"));
    await screen.findByTestId("run-tutorial");

    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("tutorial-skip"));

    expect(requestSpy.mock.calls).toEqual([]);
    expect(store.getState().project).toBeNull();
    expect(screen.queryByTestId("action-tutorial")).toBeNull();
    fireEvent.click(await screen.findByTestId("tutorial-show-again"));
    await screen.findByTestId("action-tutorial");
  });

  it("TUT-2 create opens the workspace with the guide at created; a second create reopens the SAME journey", async () => {
    const { store } = await renderWelcome();
    const guide = await createTutorial();
    expect(within(guide).getByTestId("tutorial-phase").textContent).toContain("sample Project is ready");
    const first = store.getState().tutorial!;
    expect(first.phase).toBe("created");

    // Close (no Session yet → no dialog) and create again: same journey, no duplicate.
    await closeProjectViaUi(store);
    const before = store.getState().recents.filter((entry) => entry.name === "QDevBot Tutorial").length;
    await createTutorial();
    const second = store.getState().tutorial!;
    expect(second.tutorialId).toBe(first.tutorialId);
    expect(second.runId).toBe(first.runId);
    expect(store.getState().recents.filter((entry) => entry.name === "QDevBot Tutorial").length).toBe(before);
  });

  it("TUT-2a refreshes the Station Library after creating the bundled simulator on a fresh install", async () => {
    const { store } = await renderWelcome(new FreshInstallTutorialTransport({ latency: 0 }));
    await createTutorial();

    const journey = store.getState().tutorial!;
    expect(store.getState().stations.map((station) => station.stationId)).toContain(journey.stationId);
    expect(screen.getByTestId("exp-start-control").hasAttribute("disabled")).toBe(false);
  });

  it("TUT-2b hides the guide when another Experiment in the Tutorial Project is selected", async () => {
    const { store } = await renderWelcome();
    await createTutorial();
    const journey = store.getState().tutorial!;
    const tutorialExperiment = store.getState().project!.experiments.find(
      (experiment) => experiment.experimentId === journey.experimentId,
    )!;

    await act(async () => {
      await store.createExperiment({
        name: "Independent simulation",
        stationId: tutorialExperiment.stationId,
      });
    });

    expect(store.getState().selection.experimentId).not.toBe(journey.experimentId);
    expect(screen.queryByTestId("tutorial-guide")).toBeNull();
    expect(screen.getByTestId("agent-pane")).toBeTruthy();

    act(() => store.selectExperiment(tutorialExperiment));
    expect(await screen.findByTestId("tutorial-guide")).toBeTruthy();
  });

  it("TUT-2a starting control waits for the in-flight model settings instead of navigating away", async () => {
    const transport = new HeldSettingsTransport({ latency: 0 });
    const { store } = await renderWelcome(transport);
    await createTutorial();
    expect(store.getState().settings.loading).toBe(true);

    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("tutorial-start-control"));
    await act(async () => Promise.resolve());

    expect(store.getState().screen).toBe("workspace");
    expect(screen.getByTestId("tutorial-guide")).toBeTruthy();
    expect(requestSpy.mock.calls.some(([request]) => request.method === "experiment.start")).toBe(false);

    transport.releaseSettings();
    await waitFor(() => {
      expect(screen.getByTestId("tutorial-phase").textContent).toContain("Control is ready");
    });
    expect(requestSpy.mock.calls.filter(([request]) => request.method === "experiment.start")).toHaveLength(1);
  });

  it("TUT-3 the prompt action is gated on authoritative control-ready and fires the exact payload", async () => {
    const { store, transport } = await renderWelcome();
    await createTutorial();

    // At created there is NO prompt action — and none can fire.
    const requestSpy = vi.spyOn(transport, "request");
    expect(screen.queryByTestId("tutorial-send-prompt")).toBeNull();

    await startTutorialControl();
    expect(requestSpy.mock.calls.some(([request]) => request.method === "tutorial.prompt")).toBe(false);

    fireEvent.click(screen.getByTestId("tutorial-send-prompt"));
    await waitFor(() => {
      expect(screen.getByTestId("tutorial-phase").textContent).toContain("published a plan");
    });
    const journey = store.getState().tutorial!;
    const promptCall = requestSpy.mock.calls.find(([request]) => request.method === "tutorial.prompt");
    expect(promptCall).toBeTruthy();
    expect(promptCall![0].payload).toEqual({ projectId: journey.projectId, tutorialId: journey.tutorialId });
    expect(journey.promptSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(journey.runId).toBeTruthy();
  });

  it("TUT-3a rehydrates control-ready when the live tutorial event arrives before the start response", async () => {
    const transport = new DropTutorialEventsTransport({ latency: 0 });
    const { store } = await renderWelcome(transport);
    await createTutorial();
    const requestSpy = vi.spyOn(transport, "request");

    fireEvent.click(screen.getByTestId("tutorial-start-control"));
    await waitFor(() => expect(store.getState().tutorial?.phase).toBe("control-ready"));

    expect(store.getState().tutorial?.phase).toBe("control-ready");
    const methods = requestSpy.mock.calls.map(([request]) => request.method);
    expect(methods.indexOf("tutorial.status")).toBeGreaterThan(methods.indexOf("experiment.start"));
  });

  it("TUT-3b lets an idle resumed plan continue instead of leaving the user stuck", async () => {
    const { store, transport } = await renderWelcome();
    await createTutorial();
    await startTutorialControl();
    const journey = store.getState().tutorial!;
    act(() => {
      transport.emitForSession("tutorial.updated", {
        journey: {
          ...journey,
          phase: "plan-observed",
          promptSha256: "a".repeat(64),
          promptIssuedAt: new Date().toISOString(),
          planSha256: "b".repeat(64),
          updatedAt: new Date(Date.parse(journey.updatedAt) + 1_000).toISOString(),
        },
      }, { experimentId: journey.experimentId, sessionId: journey.sessionId ?? null });
    });

    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(await screen.findByTestId("tutorial-continue-prompt"));
    await waitFor(() => {
      expect(requestSpy.mock.calls.some(([request]) => request.method === "tutorial.prompt")).toBe(true);
    });
  });

  it("TUT-4 every phase projects its copy and evidence, with hashes only inside details", async () => {
    await renderWelcome(new MockTransport({ latency: 80 }));
    await createTutorial();
    await startTutorialControl();
    fireEvent.click(screen.getByTestId("tutorial-send-prompt"));

    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("published a plan"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("Consent is pending"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("Consent granted"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("scan is running"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("result is recorded"));

    const details = screen.getByTestId("tutorial-details");
    for (const testId of ["tutorial-detail-promptSha256", "tutorial-detail-planSha256", "tutorial-detail-approvalActionId", "tutorial-detail-output-sha256"]) {
      expect(within(details).getByTestId(testId).textContent).toMatch(/^[a-f0-9]{64}$/);
    }
    // The phase summary never leaks a raw hash.
    expect(screen.getByTestId("tutorial-phase").textContent).not.toMatch(/[a-f0-9]{64}/);
  });

  it("TUT-5 approval-pending is mirror-only: no approve/allow control, consent stays in JupyterLab", async () => {
    await renderWelcome(new MockTransport({ latency: 80 }));
    await createTutorial();
    await startTutorialControl();
    const keptAliveFrontend = screen.getByTestId("jupyter-iframe");
    expect(keptAliveFrontend.getAttribute("aria-hidden")).toBe("false");
    await sendPromptAndAwait("Consent is pending");

    const guide = screen.getByTestId("tutorial-guide");
    expect(guide.textContent).toContain("notebook_add_cell");
    expect(guide.textContent).toContain("notebook_execute_active_cell");
    expect(guide.textContent).toContain("JupyterLab consent dialog");
    expect(within(guide).queryByRole("button", { name: /approve|allow|consent/i })).toBeNull();

    // The exact control notebook auto-opened for the consent dialog.
    const iframe = (await screen.findByTestId("jupyter-iframe")) as HTMLIFrameElement;
    expect(iframe).toBe(keptAliveFrontend);
    expect(iframe.getAttribute("aria-hidden")).toBe("false");
    expect(iframe.src).toMatch(/\/doc\/workspaces\/qdevbot-[A-Za-z0-9_-]+\/tree\/.*experiment\.ipynb/);
  });

  it("TUT-6 stale tutorial.updated is ignored and a reload restores the exact phase", async () => {
    const { store, transport } = await renderWelcome();
    await createTutorial();
    await startTutorialControl();
    await sendPromptAndAwait("result is recorded");

    const journey = store.getState().tutorial!;
    act(() => {
      // Other project: ignored.
      transport.emitForSession("tutorial.updated", {
        journey: { ...journey, projectId: "proj-other", phase: "created" },
      }, { experimentId: journey.experimentId, sessionId: journey.sessionId ?? null });
      // Session not in the lineage tail: ignored.
      transport.emitForSession("tutorial.updated", {
        journey: { ...journey, sessionId: "desk-session-stale", sessionLineage: ["desk-session-other"], phase: "created" },
      }, { experimentId: journey.experimentId, sessionId: "desk-session-stale" });
      // Same Project and lineage, but an older queued delivery: ignored.
      transport.emitForSession("tutorial.updated", {
        journey: {
          ...journey,
          phase: "control-ready",
          updatedAt: new Date(Date.parse(journey.updatedAt) - 1_000).toISOString(),
        },
      }, { experimentId: journey.experimentId, sessionId: journey.sessionId ?? null });
    });
    expect(store.getState().tutorial!.phase).toBe("result-recorded");
    expect(store.getState().tutorial!.sessionId).toBe(journey.sessionId);

    // Reload: fresh store and prefs, same transport — the phase hydrates verbatim.
    cleanup();
    const reloaded = await renderApp(transport);
    await waitFor(() => {
      expect(reloaded.store.getState().tutorial?.phase).toBe("result-recorded");
    });
    expect(screen.getByTestId("tutorial-phase").textContent).toContain("result is recorded");
  });

  it("TUT-7 result-recorded entries reach the real Dashboard, Data & Audit, and Notebook affordances", async () => {
    const { store } = await renderWelcome();
    await createTutorial();
    await startTutorialControl();
    await sendPromptAndAwait("result is recorded");

    fireEvent.click(screen.getByTestId("tutorial-open-dashboard"));
    await screen.findByTestId("dashboard-window");
    expect(store.getState().windows.dashboard.open).toBe(true);

    fireEvent.click(screen.getByTestId("tutorial-open-audit"));
    await screen.findByTestId("audit-pane");
    expect(store.getState().notebookTab).toBe("audit");

    fireEvent.click(screen.getByTestId("tutorial-open-notebook"));
    const iframe = await screen.findByTestId("jupyter-iframe");
    expect(iframe.getAttribute("aria-hidden")).toBe("false");
    expect((iframe as HTMLIFrameElement).src).toMatch(
      /\/doc\/workspaces\/qdevbot-[A-Za-z0-9_-]+\/tree\/.*experiment\.ipynb/,
    );
    expect(store.getState().notebookTab).toBe("notebook");
  });

  it("TUT-8 recovery runs in order: demonstrate → recover → stop → completed", async () => {
    const { store, transport } = await renderWelcome();
    await createTutorial();
    await startTutorialControl();
    await sendPromptAndAwait("result is recorded");

    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("tutorial-demonstrate"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("recoverable control failure"));
    expect((await screen.findByTestId("toast-warning")).textContent).toContain("Recovery demonstration");
    expect(screen.queryByTestId("toast-error")).toBeNull();
    const journey = store.getState().tutorial!;
    const demonstrateCall = requestSpy.mock.calls.find(([request]) => request.method === "tutorial.recovery.demonstrate");
    expect(demonstrateCall![0].payload).toEqual({ projectId: journey.projectId, tutorialId: journey.tutorialId });

    fireEvent.click(screen.getByTestId("tutorial-recover"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("Runtime recovered"));
    fireEvent.click(screen.getByTestId("tutorial-stop"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("Tutorial complete"));

    const order = requestSpy.mock.calls
      .map(([request]) => request.method)
      .filter((method) => ["tutorial.recovery.demonstrate", "runtime.recover", "experiment.stop"].includes(method));
    expect(order).toEqual(["tutorial.recovery.demonstrate", "runtime.recover", "experiment.stop"]);
  });

  it("TUT-8b safety reconciliation unlocks an unfinished Tutorial without creating a generic control segment", async () => {
    const { store, transport } = await renderWelcome();
    await createTutorial();
    await startTutorialControl();
    const journey = store.getState().tutorial!;
    const firstSessionId = journey.sessionId!;

    await store.emergencyStop(journey.experimentId, "Tutorial safety regression");
    await screen.findByTestId("safety-lock-banner");
    const requestSpy = vi.spyOn(transport, "request");
    requestSpy.mockClear();
    fireEvent.click(screen.getByTestId("safety-reconcile"));
    expect(screen.getByTestId("safety-reconcile-explanation").dataset.recoveryBranch).toBe("tutorial");
    expect(screen.getByTestId("safety-reconcile-explanation").textContent).toContain("Resume Tutorial Session");
    expect(screen.getByTestId("safety-reconcile-confirm").textContent).toBe("Verify safe state");
    fireEvent.click(screen.getByTestId("safety-reconcile-confirm"));

    await screen.findByText("Station safe; Tutorial ready to resume");
    expect(screen.queryByTestId("safety-lock-banner")).toBeNull();
    expect(requestSpy.mock.calls.map(([request]) => request.method)).not.toContain("experiment.start");
    expect(requestSpy.mock.calls.map(([request]) => request.method)).not.toContain("session.resume");

    fireEvent.click(await screen.findByTestId("tutorial-resume"));
    await waitFor(() => expect(store.getState().tutorial!.sessionLineage).toHaveLength(2));
    expect(store.getState().tutorial!.sessionLineage[0]).toBe(firstSessionId);
    expect(requestSpy.mock.calls.map(([request]) => request.method)).toContain("session.resume");
  });

  it("TUT-8c a corrected Station chosen for a Tutorial lock outranks the Tutorial resume prompt and never resumes", async () => {
    const tutorialStation = fixtureStations()[0]!;
    const corrected = {
      ...tutorialStation,
      stationId: "station-sim-corrected",
      name: "Corrected Tutorial Station",
      snapshotId: undefined,
      runtimeFingerprintHash: "f".repeat(64),
      controlDescriptorHash: "sha256:corrected-tutorial-plan",
    };
    const { store, transport } = await renderWelcome(new MockTransport({
      latency: 0,
      stations: [...fixtureStations(), corrected],
    }));
    await createTutorial();
    await startTutorialControl();
    const journey = store.getState().tutorial!;

    await store.emergencyStop(journey.experimentId, "Tutorial safety regression");
    await screen.findByTestId("safety-lock-banner");
    const requestSpy = vi.spyOn(transport, "request");
    requestSpy.mockClear();
    fireEvent.click(screen.getByTestId("safety-reconcile"));
    expect(screen.getByTestId("safety-reconcile-explanation").dataset.recoveryBranch).toBe("tutorial");
    fireEvent.change(screen.getByTestId("safety-recovery-station"), { target: { value: corrected.stationId } });
    const explanation = screen.getByTestId("safety-reconcile-explanation");
    expect(explanation.dataset.recoveryBranch).toBe("corrected-station");
    expect(explanation.textContent).not.toContain("Resume Tutorial Session");
    fireEvent.click(screen.getByTestId("safety-recovery-acceptance-confirm"));
    fireEvent.change(screen.getByTestId("safety-recovery-acceptance-evidence"), {
      target: { value: "Virtual tutorial safe-value acceptance, 2026-10-01" },
    });
    fireEvent.click(screen.getByTestId("safety-reconcile-confirm"));

    await screen.findByText("Station safe; use the corrected Station");
    expect(screen.queryByText("Station safe; Tutorial ready to resume")).toBeNull();
    expect(screen.queryByTestId("safety-lock-banner")).toBeNull();
    const methods = requestSpy.mock.calls.map(([request]) => request.method);
    expect(methods).toContain("safety.resolve");
    expect(methods).not.toContain("experiment.start");
    expect(methods).not.toContain("session.resume");
    expect(store.getState().safety?.safetyLock).toBe(false);
  });

  it("TUT-9 keep is RPC-free; delete needs the byte-exact path and honors the active-session block", async () => {
    const { store, transport } = await renderWelcome();
    await createTutorial();
    await startTutorialControl();
    await sendPromptAndAwait("result is recorded");

    // Active control Session blocks deletion — verbatim, from the backend.
    fireEvent.click(screen.getByTestId("tutorial-delete-open"));
    const dialog = await screen.findByTestId("tutorial-delete-dialog");
    fireEvent.change(within(dialog).getByTestId("tutorial-delete-input"), {
      target: { value: store.getState().project!.path },
    });
    fireEvent.click(within(dialog).getByTestId("tutorial-delete-confirm"));
    const blocked = await within(dialog).findByTestId("tutorial-delete-error");
    expect(blocked.textContent).toContain("Stop every active Tutorial Session before deleting the sample Project.");
    fireEvent.click(within(dialog).getByTestId("tutorial-delete-cancel"));

    // Finish the journey.
    fireEvent.click(screen.getByTestId("tutorial-demonstrate"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("recoverable control failure"));
    fireEvent.click(screen.getByTestId("tutorial-recover"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("Runtime recovered"));
    fireEvent.click(screen.getByTestId("tutorial-stop"));
    await waitFor(() => expect(screen.getByTestId("tutorial-phase").textContent).toContain("Tutorial complete"));

    // Keep sample: Home with zero state-changing requests; the sample remains open.
    const requestSpy = vi.spyOn(transport, "request");
    fireEvent.click(screen.getByTestId("tutorial-keep"));
    await screen.findByTestId("recent-projects");
    expect(
      requestSpy.mock.calls.filter(([request]) =>
        ["tutorial.delete", "project.close", "experiment.stop"].includes(request.method),
      ),
    ).toEqual([]);

    // Wrong path: the confirm stays disabled and nothing is sent.
    fireEvent.click(screen.getByTestId("return-active-project"));
    await screen.findByTestId("tutorial-guide");
    fireEvent.click(screen.getByTestId("tutorial-delete-open"));
    const dialogTwo = await screen.findByTestId("tutorial-delete-dialog");
    fireEvent.change(within(dialogTwo).getByTestId("tutorial-delete-input"), { target: { value: "/wrong/path" } });
    expect((within(dialogTwo).getByTestId("tutorial-delete-confirm") as HTMLButtonElement).disabled).toBe(true);
    expect(requestSpy.mock.calls.some(([request]) => request.method === "tutorial.delete")).toBe(false);

    // Exact path: exact payload, recoverable receipt verbatim.
    const journey = store.getState().tutorial!;
    const projectPath = store.getState().project!.path;
    fireEvent.change(within(dialogTwo).getByTestId("tutorial-delete-input"), { target: { value: projectPath } });
    fireEvent.click(within(dialogTwo).getByTestId("tutorial-delete-confirm"));
    const deleted = await screen.findByTestId("tutorial-deleted");
    expect(deleted.textContent).toContain("recoverable");
    expect(screen.getByTestId("tutorial-recovery-path").textContent).toContain(".qdevbot-trash");
    const deleteCall = requestSpy.mock.calls.find(([request]) => request.method === "tutorial.delete");
    expect(deleteCall![0].payload).toEqual({
      projectId: journey.projectId,
      tutorialId: journey.tutorialId,
      confirmDelete: true,
      confirmProjectPath: projectPath,
    });
  });

  it("TUT-10 resume transfers lineage; stale-segment events never advance the guide", async () => {
    const { store, transport } = await renderWelcome();
    await createTutorial();
    await startTutorialControl();
    const firstSessionId = store.getState().tutorial!.sessionId!;

    // Authoritative stop mid-journey → the guide offers the existing resume path.
    await store.stopExperiment(store.getState().tutorial!.experimentId);
    const resume = await screen.findByTestId("tutorial-resume");
    fireEvent.click(resume);
    await waitFor(() => {
      expect(store.getState().tutorial!.sessionLineage).toHaveLength(2);
    });
    const journey = store.getState().tutorial!;
    expect(journey.sessionLineage[0]).toBe(firstSessionId);
    expect(journey.sessionLineage.at(-1)).toBe(journey.sessionId);
    expect(journey.sessionId).not.toBe(firstSessionId);
    expect(screen.getByTestId("tutorial-detail-lineage").textContent).toContain("→");

    // A stale segment's event is fenced out.
    act(() => {
      transport.emitForSession("tutorial.updated", {
        journey: { ...journey, sessionId: firstSessionId, sessionLineage: [firstSessionId], phase: "created" },
      }, { experimentId: journey.experimentId, sessionId: firstSessionId });
    });
    expect(store.getState().tutorial!.sessionLineage).toHaveLength(2);
    expect(store.getState().tutorial!.phase).toBe("control-ready");
  });

  it("TUT-11 the non-empty-dir refusal and the lineage guard render verbatim errors", async () => {
    const transport = new MockTransport({ latency: 0 });
    transport.nextTutorialDirNonEmpty = true;
    const { store } = await renderWelcome(transport);
    fireEvent.click(screen.getByTestId("action-tutorial"));
    await screen.findByTestId("run-tutorial");
    fireEvent.click(screen.getByTestId("run-tutorial-button"));
    const error = await screen.findByTestId("tutorial-error");
    expect(error.textContent).toContain("The Tutorial requires a new or empty dedicated directory; existing files were not changed.");
    expect(store.getState().project).toBeNull();

    // Lineage guard: the restart path stops first, then the backend refuses a
    // second unrelated control segment for the Tutorial Experiment — verbatim.
    transport.nextTutorialDirNonEmpty = false;
    fireEvent.click(screen.getByTestId("run-tutorial-button"));
    await screen.findByTestId("tutorial-guide");
    await startTutorialControl();
    fireEvent.click(screen.getByTestId("exp-start-control"));
    const switchDialog = await screen.findByTestId("switch-control-confirm");
    fireEvent.click(within(switchDialog).getByTestId("switch-control-yes"));
    await waitFor(() => {
      const toasts = screen.getAllByTestId("toast-error");
      expect(toasts.at(-1)!.textContent).toContain(
        "Resume the current Tutorial Session; starting an unrelated control segment would break its evidence lineage.",
      );
    });
  });
});
