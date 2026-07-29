import { useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

/**
 * Experiment lifecycle controls. Stop Experiment always goes through the
 * contract preview (affected tasks, preserve-state capability, finalization
 * summary) before the graceful stop; Emergency Stop is always visible and
 * bypasses every other flow. Analysis starts require an explicit second
 * confirmation because only one Experiment owns instrument control.
 */
export function ExperimentBar() {
  const store = useDesktopStore();
  const { project, selection, runtime, stations, turnActive } = useDesktopState();
  const [creating, setCreating] = useState(false);
  const [confirmAnalysis, setConfirmAnalysis] = useState(false);
  const [stopPreview, setStopPreview] = useState<Awaited<ReturnType<typeof store.previewStop>> | null>(null);
  const [confirmEStop, setConfirmEStop] = useState(false);
  const [suppressAnalysisWarning, setSuppressAnalysisWarning] = useState(false);

  const experiment = project?.experiments.find((candidate) => candidate.experimentId === selection.experimentId) ?? null;
  if (!project) return null;

  const controlRunning = runtime?.controlExperimentId != null;
  const controlElsewhere = controlRunning && runtime?.controlExperimentId !== experiment?.experimentId;

  const startAnalysis = async () => {
    if (controlElsewhere && !suppressAnalysisWarning) {
      setConfirmAnalysis(true);
      return;
    }
    if (experiment) await store.startExperiment(experiment, "analysis");
  };

  return (
    <div className="qdb-expbar" data-testid="experiment-bar">
      <div className="qdb-expbar-current" data-testid="experiment-current">
        {experiment ? (
          <>
            <b>{experiment.name}</b>
            <span className="qdb-expbar-meta">
              {experiment.stationSnapshotId ? `station snapshot ${experiment.stationSnapshotId}` : "no Station snapshot"}
            </span>
          </>
        ) : (
          <span className="qdb-expbar-meta">No Experiment selected</span>
        )}
      </div>
      <div className="qdb-expbar-actions">
        <button className="qdb-button" onClick={() => setCreating(true)} data-testid="exp-new">
          New Experiment
        </button>
        {experiment && (
          <>
            <button
              className="qdb-button"
              onClick={() => store.startExperiment(experiment, "control")}
              data-testid="exp-start-control"
            >
              Start control
            </button>
            <button className="qdb-button" onClick={startAnalysis} data-testid="exp-start-analysis">
              Start analysis
            </button>
            <button
              className="qdb-button"
              onClick={async () => setStopPreview(await store.previewStop(experiment.experimentId))}
              disabled={turnActive}
              data-testid="exp-stop"
            >
              Stop Experiment…
            </button>
            <button
              className="qdb-button qdb-button--estop"
              onClick={() => setConfirmEStop(true)}
              data-testid="exp-estop"
            >
              ⬤ Emergency Stop
            </button>
          </>
        )}
      </div>

      {creating && <NewExperimentDialog onClose={() => setCreating(false)} />}

      {confirmAnalysis && experiment && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Start analysis kernel" data-testid="analysis-confirm">
            <h3>Start an analysis kernel?</h3>
            <p>
              Experiment <code>{runtime?.controlExperimentId}</code> currently controls the instruments. An analysis
              kernel loads <b>no Station, no QCoDeS instruments, and no InstrMCP</b> — it cannot touch hardware.
            </p>
            <label className="qdb-dialog-check">
              <input
                type="checkbox"
                checked={suppressAnalysisWarning}
                onChange={(event) => setSuppressAnalysisWarning(event.target.checked)}
                data-testid="analysis-suppress"
              />
              Don't warn again for this Project
            </label>
            <div className="qdb-panel-actions">
              <button
                className="qdb-button qdb-button--primary"
                onClick={async () => {
                  setConfirmAnalysis(false);
                  await store.startExperiment(experiment, "analysis");
                }}
                data-testid="analysis-confirm-yes"
              >
                Start analysis kernel
              </button>
              <button className="qdb-button" onClick={() => setConfirmAnalysis(false)} data-testid="analysis-confirm-no">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {stopPreview && experiment && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Stop Experiment preview" data-testid="stop-preview">
            <h3>Stop “{experiment.name}”?</h3>
            <p>{stopPreview.safetyFinalizationSummary}</p>
            <h4>Affected tasks</h4>
            <ul className="qdb-dialog-list" data-testid="stop-preview-tasks">
              {stopPreview.affectedTasks.map((task) => (
                <li key={task.id}>
                  <span>{task.label}</span> <span className="qdb-tag">{task.status}</span>
                </li>
              ))}
            </ul>
            <div className="qdb-panel-actions">
              <button
                className="qdb-button qdb-button--danger"
                onClick={async () => {
                  setStopPreview(null);
                  await store.stopExperiment(experiment.experimentId, false);
                }}
                data-testid="stop-confirm"
              >
                Stop and run safety finalization
              </button>
              {stopPreview.preserveDeclaredStateAllowed && (
                <button
                  className="qdb-button"
                  onClick={async () => {
                    setStopPreview(null);
                    await store.stopExperiment(experiment.experimentId, true);
                  }}
                  data-testid="stop-preserve"
                >
                  Stop but preserve declared state
                </button>
              )}
              <button className="qdb-button" onClick={() => setStopPreview(null)} data-testid="stop-cancel">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmEStop && experiment && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog qdb-dialog--estop" role="alertdialog" aria-label="Emergency Stop" data-testid="estop-confirm">
            <h3>⬤ Emergency Stop</h3>
            <p>
              This bypasses the Agent and the notebook and directly requests the Station abort plus
              safety-finalization. Use it when anything looks wrong.
            </p>
            <div className="qdb-panel-actions">
              <button
                className="qdb-button qdb-button--estop"
                onClick={async () => {
                  setConfirmEStop(false);
                  await store.emergencyStop(experiment.experimentId, "user-confirmed");
                }}
                data-testid="estop-confirm-yes"
              >
                Emergency Stop now
              </button>
              <button className="qdb-button" onClick={() => setConfirmEStop(false)} data-testid="estop-confirm-no">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function NewExperimentDialog({ onClose }: { onClose: () => void }) {
  const store = useDesktopStore();
  const { stations } = useDesktopState();
  const [name, setName] = useState("");
  const [notebook, setNotebook] = useState("experiment.ipynb");
  const [stationId, setStationId] = useState("");
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="qdb-dialog-backdrop" role="presentation">
      <form
        className="qdb-dialog"
        role="dialog"
        aria-label="New Experiment"
        data-testid="experiment-create"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!name.trim()) {
            setError("Name the Experiment.");
            return;
          }
          const created = await store.createExperiment({
            name: name.trim(),
            mainNotebook: notebook.trim() || undefined,
            stationId: stationId || undefined,
          });
          if (created) onClose();
        }}
      >
        <h3>New Experiment</h3>
        <label className="qdb-field">
          <span>Name</span>
          <input
            className="qdb-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="SQUID tip V-I sweep"
            aria-label="Experiment name"
            autoFocus
            data-testid="exp-create-name"
          />
        </label>
        <label className="qdb-field">
          <span>Main notebook</span>
          <input
            className="qdb-input"
            value={notebook}
            onChange={(event) => setNotebook(event.target.value)}
            aria-label="Main notebook"
            data-testid="exp-create-notebook"
          />
        </label>
        <label className="qdb-field">
          <span>Station</span>
          <select
            className="qdb-input"
            value={stationId}
            onChange={(event) => setStationId(event.target.value)}
            aria-label="Station"
            data-testid="exp-create-station"
          >
            <option value="">Choose later</option>
            {stations.map((station) => (
              <option key={station.stationId} value={station.stationId}>
                {station.name} ({station.stationType} · {station.controlReadiness})
              </option>
            ))}
          </select>
        </label>
        <p className="qdb-panel-note">
          The Station configuration, driver revision, and environment are frozen at the first control session. An
          active Experiment never applies Station edits in place — a changed configuration means a new Experiment.
        </p>
        {error && <p className="qdb-error-text" role="alert">{error}</p>}
        <div className="qdb-panel-actions">
          <button className="qdb-button qdb-button--primary" type="submit" data-testid="exp-create-submit">
            Create
          </button>
          <button className="qdb-button" type="button" onClick={onClose} data-testid="exp-create-cancel">
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}
