import { useState } from "react";
import type {
  DesktopExperimentSummary,
  DesktopSessionStatus,
} from "../../../../../src/desktop/contract";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

const SESSION_STATUS_DOT: Record<DesktopSessionStatus, string> = {
  running: "ok",
  starting: "busy",
  completed: "muted",
  interrupted: "busy",
  failed: "danger",
  stopped: "muted",
};

const RECENT_SESSION_LIMIT = 5;

function ExperimentNode({
  experiment,
  expanded,
  selectedExperimentId,
  selectedSessionId,
  onToggle,
  onSelectExperiment,
  onSelectSession,
}: {
  experiment: DesktopExperimentSummary;
  expanded: boolean;
  selectedExperimentId: string | null;
  selectedSessionId: string | null;
  onToggle: () => void;
  onSelectExperiment: () => void;
  onSelectSession: (sessionId: string) => void;
}) {
  const store = useDesktopStore();
  const visibleSessions = experiment.sessions
    .filter((session) => !session.archivedAt && !session.deletedAt)
    .sort((left, right) => (
      Number(Boolean(right.pinned)) - Number(Boolean(left.pinned))
      || Date.parse(right.startedAt) - Date.parse(left.startedAt)
    ));
  const hiddenSessions = experiment.sessions.filter((session) => session.archivedAt || session.deletedAt);
  const defaultSessionIds = new Set([
    ...visibleSessions.filter((session) => session.pinned).map((session) => session.sessionId),
    ...visibleSessions.filter((session) => !session.pinned).slice(0, RECENT_SESSION_LIMIT).map((session) => session.sessionId),
    ...(selectedSessionId ? [selectedSessionId] : []),
  ]);
  const olderSessions = visibleSessions.filter((session) => !defaultSessionIds.has(session.sessionId));
  const [showHidden, setShowHidden] = useState(false);
  const [showOlderSessions, setShowOlderSessions] = useState(false);
  const [stoppingSessionId, setStoppingSessionId] = useState<string | null>(null);
  const displayedSessions = showOlderSessions
    ? visibleSessions
    : visibleSessions.filter((session) => defaultSessionIds.has(session.sessionId));
  return (
    <div>
      <div className="qdb-tree-row">
        <button
          className={`qdb-tree-item${selectedExperimentId === experiment.experimentId && !selectedSessionId ? " qdb-tree-item--selected" : ""}`}
          onClick={() => {
            onSelectExperiment();
            onToggle();
          }}
          data-testid={`experiment-${experiment.experimentId}`}
        >
          <span className="qdb-tree-caret">{expanded ? "▾" : "▸"}</span>
          <span className="qdb-tree-name">{experiment.pinned ? "★ " : ""}{experiment.name}</span>
        </button>
        <details className="qdb-item-menu">
          <summary aria-label={`Manage ${experiment.name}`}>•••</summary>
          <button onClick={() => void store.manageExperiment(experiment, experiment.pinned ? "unpin" : "pin")}>{experiment.pinned ? "Unpin" : "Pin"}</button>
          <button onClick={() => void store.manageExperiment(experiment, "archive")}>Archive</button>
          <button onClick={() => void store.manageExperiment(experiment, "delete")}>Move to Recently Deleted</button>
        </details>
      </div>
      {expanded && (
        <div className="qdb-tree-children">
          <div className="qdb-tree-item qdb-tree-item--static" data-testid={`notebook-${experiment.experimentId}`}>
            <span className="qdb-tree-caret">▣</span>
            <span className="qdb-tree-name">Main notebook</span>
          </div>
          {visibleSessions.length === 0 && <div className="qdb-tree-empty">No Sessions yet</div>}
          {displayedSessions.map((session) => (
            <div className="qdb-tree-row" key={session.sessionId}>
              <button
                className={`qdb-tree-item${selectedSessionId === session.sessionId ? " qdb-tree-item--selected" : ""}`}
                onClick={() => onSelectSession(session.sessionId)}
                data-testid={`session-${session.sessionId}`}
              >
                <span className={`qdb-dot qdb-dot--${SESSION_STATUS_DOT[session.status]}`} />
                <span className="qdb-tree-name">{session.pinned ? "★ " : ""}Session · {session.kernelMode}</span>
                <span className="qdb-tree-meta">{session.status}</span>
              </button>
              <details className="qdb-item-menu">
                <summary aria-label={`Manage Session ${session.sessionId}`}>•••</summary>
                {session.kernelMode === "analysis" && session.status === "running" && (
                  <button
                    disabled={stoppingSessionId === session.sessionId}
                    onClick={async () => {
                      setStoppingSessionId(session.sessionId);
                      try {
                        await store.stopAnalysisSession(experiment, session);
                      } finally {
                        setStoppingSessionId(null);
                      }
                    }}
                    data-testid={`stop-analysis-${session.sessionId}`}
                  >
                    {stoppingSessionId === session.sessionId ? "Stopping…" : "Stop analysis"}
                  </button>
                )}
                <button onClick={() => void store.manageSession(experiment, session, session.pinned ? "unpin" : "pin")}>{session.pinned ? "Unpin" : "Pin"}</button>
                <button onClick={() => void store.manageSession(experiment, session, "archive")}>Archive</button>
                <button onClick={() => void store.manageSession(experiment, session, "delete")}>Move to Recently Deleted</button>
              </details>
            </div>
          ))}
          {olderSessions.length > 0 && (
            <button
              className="qdb-tree-empty qdb-tree-hidden-toggle"
              onClick={() => setShowOlderSessions((value) => !value)}
              data-testid={`older-sessions-${experiment.experimentId}`}
            >
              {showOlderSessions ? "Show only recent Sessions" : `Show ${olderSessions.length} older Sessions`}
            </button>
          )}
          {hiddenSessions.length > 0 && (
            <>
              <button className="qdb-tree-empty qdb-tree-hidden-toggle" onClick={() => setShowHidden((value) => !value)}>
                {showHidden ? "Hide archived and deleted" : `Show archived and deleted (${hiddenSessions.length})`}
              </button>
              {showHidden && hiddenSessions.map((session) => (
                <div className="qdb-tree-row qdb-tree-row--muted" key={session.sessionId}>
                  <span className="qdb-tree-item qdb-tree-item--static">
                    <span className="qdb-tree-name">Session · {session.kernelMode}</span>
                    <span className="qdb-tree-meta">{session.deletedAt ? "recently deleted" : "archived"}</span>
                  </span>
                  <button className="qdb-button qdb-button--compact" onClick={() => void store.manageSession(experiment, session, "restore")}>Restore</button>
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}

/** Live instrument summary + safety state at the foot of the Project Manager. */
function InstrumentEntry() {
  const store = useDesktopStore();
  const { instruments, runtime } = useDesktopState();
  const entries = Object.entries(instruments.byId);
  const firstValues = (id: string): string => {
    const values = instruments.byId[id]?.values ?? {};
    const [key, value] = Object.entries(values)[0] ?? [];
    if (!key) return "no readings";
    return `${key} ${typeof value === "number" ? value.toPrecision(3) : String(value)}`;
  };
  return (
    <div className="qdb-pm-instruments" data-testid="pm-instruments">
      <div className="qdb-pm-section">
        <span className="qdb-pm-label">Instruments</span>
      </div>
      {runtime?.safetyLock && (
        <div className="qdb-runtime-lock qdb-pm-lock" data-testid="pm-safety-lock">
          Safety lock — writes blocked
        </div>
      )}
      {entries.length === 0 ? (
        <div className="qdb-tree-empty">No readings yet</div>
      ) : (
        entries.slice(0, 4).map(([id, instrument]) => (
          <div key={id} className="qdb-tree-item qdb-tree-item--static" data-testid={`pm-instrument-${id}`}>
            <span className={`qdb-dot qdb-dot--${instrument.health === "healthy" ? "ok" : instrument.health === "degraded" ? "busy" : instrument.health === "failed" ? "danger" : "muted"}`} />
            <span className="qdb-tree-name">{instrument.name ?? id}</span>
            <span className="qdb-tree-meta">{firstValues(id)}</span>
          </div>
        ))
      )}
      <button className="qdb-tree-item" onClick={() => store.toggleWindow("instrument")} data-testid="pm-open-instruments">
        <span className="qdb-tree-caret">⌁</span>
        <span className="qdb-tree-name">Open Instrument List</span>
      </button>
      <button className="qdb-tree-item" onClick={store.showStations} data-testid="pm-manage-station-instruments">
        <span className="qdb-tree-caret">⚙</span>
        <span className="qdb-tree-name">Manage Station instruments</span>
      </button>
    </div>
  );
}

/** Collapsible Project → Experiment → Session navigator. */
export function ProjectManager() {
  const store = useDesktopStore();
  const { project, selection, expandedExperiments, sidebarCollapsed } = useDesktopState();
  const [showHidden, setShowHidden] = useState(false);

  if (!project) return null;

  return (
    <aside className={`qdb-pm${sidebarCollapsed ? " qdb-pm--collapsed" : ""}`} data-testid="project-manager">
      <button
        className="qdb-icon-button qdb-pm-toggle"
        onClick={store.toggleSidebar}
        aria-label="Toggle project manager"
        data-testid="pm-toggle"
      >
        ☰
      </button>
      <div className="qdb-pm-content">
        <div className="qdb-pm-project">
          <span className="qdb-pm-label">Project</span>
          <div className="qdb-pm-project-name" data-testid="project-name">
            {project.name}
          </div>
        </div>
        <div className="qdb-pm-section">
          <span className="qdb-pm-label">Experiments</span>
        </div>
        {project.experiments.filter((experiment) => !experiment.archivedAt && !experiment.deletedAt).length === 0 && <div className="qdb-tree-empty">No Experiments yet</div>}
        {project.experiments
          .filter((experiment) => !experiment.archivedAt && !experiment.deletedAt)
          .sort((left, right) => Number(Boolean(right.pinned)) - Number(Boolean(left.pinned)))
          .map((experiment) => (
          <ExperimentNode
            key={experiment.experimentId}
            experiment={experiment}
            expanded={expandedExperiments.includes(experiment.experimentId)}
            selectedExperimentId={selection.experimentId}
            selectedSessionId={selection.sessionId}
            onToggle={() => store.toggleExperiment(experiment.experimentId)}
            onSelectExperiment={() => store.selectExperiment(experiment)}
            onSelectSession={(sessionId) => {
              const session = experiment.sessions.find((candidate) => candidate.sessionId === sessionId);
              if (session) store.selectSession(experiment, session);
            }}
          />
        ))}
        {project.experiments.some((experiment) => experiment.archivedAt || experiment.deletedAt) && (
          <>
            <button className="qdb-tree-empty qdb-tree-hidden-toggle" onClick={() => setShowHidden((value) => !value)}>
              {showHidden ? "Hide archived and deleted" : "Show archived and deleted"}
            </button>
            {showHidden && project.experiments.filter((experiment) => experiment.archivedAt || experiment.deletedAt).map((experiment) => (
              <div className="qdb-tree-row qdb-tree-row--muted" key={experiment.experimentId}>
                <span className="qdb-tree-item qdb-tree-item--static">
                  <span className="qdb-tree-name">{experiment.name}</span>
                  <span className="qdb-tree-meta">{experiment.deletedAt ? "recently deleted" : "archived"}</span>
                </span>
                <button className="qdb-button qdb-button--compact" onClick={() => void store.manageExperiment(experiment, "restore")}>Restore</button>
              </div>
            ))}
          </>
        )}
        <InstrumentEntry />
      </div>
    </aside>
  );
}
