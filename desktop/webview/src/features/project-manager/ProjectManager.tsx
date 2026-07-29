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
  return (
    <div>
      <button
        className={`qdb-tree-item${selectedExperimentId === experiment.experimentId && !selectedSessionId ? " qdb-tree-item--selected" : ""}`}
        onClick={() => {
          onSelectExperiment();
          onToggle();
        }}
        data-testid={`experiment-${experiment.experimentId}`}
      >
        <span className="qdb-tree-caret">{expanded ? "▾" : "▸"}</span>
        <span className="qdb-tree-name">{experiment.name}</span>
      </button>
      {expanded && (
        <div className="qdb-tree-children">
          <div className="qdb-tree-item qdb-tree-item--static" data-testid={`notebook-${experiment.experimentId}`}>
            <span className="qdb-tree-caret">▣</span>
            <span className="qdb-tree-name">Main notebook</span>
          </div>
          {experiment.sessions.length === 0 && <div className="qdb-tree-empty">No Sessions yet</div>}
          {experiment.sessions.map((session) => (
            <button
              key={session.sessionId}
              className={`qdb-tree-item${selectedSessionId === session.sessionId ? " qdb-tree-item--selected" : ""}`}
              onClick={() => onSelectSession(session.sessionId)}
              data-testid={`session-${session.sessionId}`}
            >
              <span className={`qdb-dot qdb-dot--${SESSION_STATUS_DOT[session.status]}`} />
              <span className="qdb-tree-name">
                Session · {session.kernelMode}
              </span>
              <span className="qdb-tree-meta">{session.status}</span>
            </button>
          ))}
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
    </div>
  );
}

/** Collapsible Project → Experiment → Session navigator. */
export function ProjectManager() {
  const store = useDesktopStore();
  const { project, selection, expandedExperiments, sidebarCollapsed } = useDesktopState();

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
        {project.experiments.length === 0 && <div className="qdb-tree-empty">No Experiments yet</div>}
        {project.experiments.map((experiment) => (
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
        <InstrumentEntry />
      </div>
    </aside>
  );
}
