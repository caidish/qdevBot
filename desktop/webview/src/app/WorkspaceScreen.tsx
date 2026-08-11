import { useEffect, useRef } from "react";
import { AgentPane } from "../features/agent/AgentPane";
import { ExperimentBar } from "../features/experiment/ExperimentBar";
import { NotebookPane } from "../features/notebook/NotebookPane";
import { SplitPane } from "../features/layout/SplitPane";
import { DashboardWindow } from "../features/observability/DashboardWindow";
import { InstrumentListWindow } from "../features/observability/InstrumentListWindow";
import { ProjectManager } from "../features/project-manager/ProjectManager";
import { ApprovalBanner } from "../features/status/ApprovalBanner";
import { TopBarRuntime } from "../features/status/RuntimeStrip";
import { TutorialGuide } from "../features/tutorial/TutorialGuide";
import { useDesktopState, useDesktopStore } from "../state/desktop-store";

const NARROW_BELOW = 900;

/** Narrow single-panel switcher: a segmented button group (not a fake tab
 * list) — every panel stays one press away. */
function NarrowSwitcher() {
  const store = useDesktopStore();
  const { narrowTab } = useDesktopState();
  const tabs = [
    { id: "agent" as const, label: "Agent" },
    { id: "notebook" as const, label: "Notebook & Data" },
    { id: "pm" as const, label: "Project" },
  ];
  return (
    <div className="qdb-narrow-tabs" role="group" aria-label="Workspace panels" data-testid="narrow-switcher">
      {tabs.map((tab) => (
        <button
          key={tab.id}
          aria-pressed={narrowTab === tab.id}
          className={`qdb-tab${narrowTab === tab.id ? " qdb-tab--active" : ""}`}
          onClick={() => store.setNarrowTab(tab.id)}
          data-testid={`narrow-tab-${tab.id}`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  );
}

/** Three-option close dialog for an active control (PRD consequences). */
function CloseProjectDialog() {
  const store = useDesktopStore();
  const { project, runtime } = useDesktopState();
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  const controlId = runtime?.controlExperimentId;
  const controlName = project?.experiments.find((e) => e.experimentId === controlId)?.name ?? controlId;
  return (
    <div className="qdb-dialog-backdrop" role="presentation">
      <div className="qdb-dialog" role="alertdialog" aria-label="Close Project with active control" data-testid="close-dialog">
        <h3>Close Project with an active control?</h3>
        <p>
          <b>{controlName}</b> currently owns the instruments. Closing now must either keep it running in the
          background or stop it with the safety-finalization sequence.
        </p>
        <div className="qdb-panel-actions">
          <button
            className="qdb-button qdb-button--danger"
            onClick={() => store.closeProjectConfirmed(true)}
            data-testid="close-stop-close"
          >
            Stop and Close
          </button>
          <button className="qdb-button" onClick={() => store.keepRunningAndGoHome()} data-testid="close-keep-running">
            Keep running, go Home
          </button>
          <button className="qdb-button" onClick={store.cancelCloseDialog} data-testid="close-cancel" ref={cancelRef}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  );
}
function ExitRequestBanner() {
  const store = useDesktopStore();
  const { exitRequested } = useDesktopState();
  const keepRunningRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (exitRequested) keepRunningRef.current?.focus();
  }, [exitRequested]);
  if (!exitRequested) return null;
  return (
    <div className="qdb-exit-banner" role="alertdialog" aria-label="Exit requested" data-testid="exit-request-banner">
      <span>
          The Agent approved <code>/exit</code>. Stopping the Experiment shuts down the control combination and runs the
          Station safety-finalization sequence.
      </span>
      <button className="qdb-button qdb-button--danger" onClick={() => store.confirmExitRequest()} data-testid="exit-confirm">
        Stop Experiment
      </button>
      <button className="qdb-button" onClick={store.dismissExitRequest} data-testid="exit-cancel" ref={keepRunningRef}>
        Keep running
      </button>
    </div>
  );
}

/**
 * Control-start honesty notice: the backend grants instrument control only
 * after the JupyterLab consent frontend attaches and attests (nonce-bound,
 * fail-closed). Until experiment.control.ready arrives, nothing in the UI may
 * claim control is active — this banner says exactly what is pending. A failed
 * attestation offers retry through the ordinary start action (no retry RPC).
 */
function ControlFrontendNotice() {
  const store = useDesktopStore();
  const { controlFrontend, experimentStart, selection, project } = useDesktopState();
  if (
    experimentStart?.kernelMode === "control"
    && experimentStart.experimentId === selection.experimentId
    && !controlFrontend
  ) {
    return (
      <div className="qdb-control-notice" role="status" data-testid="experiment-start-notice">
        Starting control: preparing the Station, Jupyter notebook, Agent, and InstrMCP. This can take about 30 seconds.
      </div>
    );
  }
  if (!controlFrontend || controlFrontend.experimentId !== selection.experimentId) return null;
  if (controlFrontend.phase === "failed") {
    const experiment = project?.experiments.find((candidate) => candidate.experimentId === controlFrontend.experimentId);
    return (
      <div className="qdb-control-notice qdb-control-notice--failed" role="alert" data-testid="control-frontend-failed">
        <span>Consent frontend attestation failed — instrument control was not granted.</span>
        {experiment && (
          <button
            className="qdb-button"
            onClick={() => void store.startExperiment(experiment, "control")}
            data-testid="control-frontend-retry"
          >
            Retry control start
          </button>
        )}
      </div>
    );
  }
  if (controlFrontend.phase === "safety-only") {
    return (
      <div className="qdb-control-notice qdb-control-notice--failed" role="alert" data-testid="control-frontend-safety-only">
        JupyterLab is available for emergency safety actions only. Normal instrument writes and the Agent remain blocked
        because the consent frontend could not be attested.
      </div>
    );
  }
  return (
    <div className="qdb-control-notice" role="status" data-testid="control-frontend-notice">
      {controlFrontend.phase === "attested"
        ? "Consent frontend attached — finalizing control…"
        : "Waiting for the JupyterLab consent frontend to attach — instrument control is not ready yet."}
    </div>
  );
}

/** Active-Project workspace: Agent-first split, notebook & data region on the right. */
export function WorkspaceScreen() {
  const store = useDesktopStore();
  const { project, windows, narrowMode, narrowTab, closeDialog } = useDesktopState();
  const workspaceRef = useRef<HTMLDivElement>(null);

  // Narrow single-panel mode below 900px, measured on the real container.
  useEffect(() => {
    const node = workspaceRef.current;
    if (!node) return;
    // jsdom / hidden panels report clientWidth 0 — that is "unknown", never
    // a real width: fall back to the window size, and keep the previous
    // mode when both are unknown.
    const measure = () => {
      const measured = node.clientWidth;
      const effective = measured > 0 ? measured : window.innerWidth;
      if (effective > 0) store.setNarrowMode(effective < NARROW_BELOW);
    };
    measure();
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [store]);

  return (
    <div className={`qdb-app${narrowMode ? " qdb-app--narrow" : ""}`} ref={workspaceRef}>
      <header className="qdb-topbar">
        <button className="qdb-icon-button" onClick={store.goHome} aria-label="Home" data-testid="nav-home">
          ⌂
        </button>
        <div className="qdb-brand">
          <span className="qdb-brand-mark">Q</span> QDevBot Desktop
        </div>
        <span className="qdb-crumb" data-testid="topbar-crumb">
          {project ? `${project.name} — ${project.path}` : ""}
        </span>
        <div className="qdb-topbar-spacer" />
        <TopBarRuntime />
        <button
          className={`qdb-icon-button${windows.instrument.open ? " qdb-icon-button--active" : ""}`}
          onClick={() => store.toggleWindow("instrument")}
          aria-label="Instrument List"
          aria-pressed={windows.instrument.open}
          data-testid="toggle-instrument-window"
        >
          ⌁
        </button>
        <button
          className={`qdb-icon-button${windows.dashboard.open ? " qdb-icon-button--active" : ""}`}
          onClick={() => store.toggleWindow("dashboard")}
          aria-label="Measurement Dashboard"
          aria-pressed={windows.dashboard.open}
          data-testid="toggle-dashboard-window"
        >
          ◫
        </button>
        <button className="qdb-icon-button" onClick={store.showSettings} aria-label="Settings" data-testid="topbar-settings">
          ⚙
        </button>
        <button
          className="qdb-button"
          onClick={() => store.requestCloseProject()}
          data-testid="nav-close-project"
        >
          Close Project
        </button>
      </header>
      <ExitRequestBanner />
      {closeDialog && <CloseProjectDialog />}
      <ApprovalBanner />
      <ControlFrontendNotice />
      {narrowMode ? (
        <div className="qdb-workspace qdb-workspace--narrow">
          <ExperimentBar />
          <NarrowSwitcher />
          <div className="qdb-narrow-panel" role="region" aria-live="polite">
            {narrowTab === "agent" && <TutorialGuide />}
            {narrowTab === "agent" && <AgentPane />}
            {narrowTab === "notebook" && <NotebookPane />}
            {narrowTab === "pm" && <ProjectManager />}
          </div>
        </div>
      ) : (
        <div className="qdb-workspace">
          <ProjectManager />
          <SplitPane
            left={
              <div className="qdb-agent-column">
                <ExperimentBar />
                <TutorialGuide />
                <AgentPane />
              </div>
            }
            right={<NotebookPane />}
          />
        </div>
      )}
      <InstrumentListWindow />
      <DashboardWindow />
    </div>
  );
}
