import { AgentPane } from "../features/agent/AgentPane";
import { ExperimentBar } from "../features/experiment/ExperimentBar";
import { NotebookPane } from "../features/notebook/NotebookPane";
import { DashboardWindow } from "../features/observability/DashboardWindow";
import { InstrumentListWindow } from "../features/observability/InstrumentListWindow";
import { ProjectManager } from "../features/project-manager/ProjectManager";
import { RecoveryBanner, SafetyLockBanner } from "../features/safety/SafetyBanners";
import { ApprovalBanner } from "../features/status/ApprovalBanner";
import { TopBarRuntime } from "../features/status/RuntimeStrip";
import { useDesktopState, useDesktopStore } from "../state/desktop-store";

/** Banner for the Agent-approved /exit guard: confirm runs the stop lifecycle. */
function ExitRequestBanner() {
  const store = useDesktopStore();
  const { exitRequested } = useDesktopState();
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
      <button className="qdb-button" onClick={store.dismissExitRequest} data-testid="exit-cancel">
        Keep running
      </button>
    </div>
  );
}

/** Active-Project workspace: Agent-first, notebook region arrives with the contract in a later slice. */
export function WorkspaceScreen() {
  const store = useDesktopStore();
  const { project, windows } = useDesktopState();

  return (
    <div className="qdb-app">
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
          onClick={() => store.closeProjectAndGoHome()}
          data-testid="nav-close-project"
        >
          Close Project
        </button>
      </header>
      <ExitRequestBanner />
      <SafetyLockBanner />
      <RecoveryBanner />
      <ApprovalBanner />
      <div className="qdb-workspace">
        <ProjectManager />
        <div className="qdb-agent-column">
          <ExperimentBar />
          <AgentPane />
        </div>
        <NotebookPane />
      </div>
      <InstrumentListWindow />
      <DashboardWindow />
    </div>
  );
}
