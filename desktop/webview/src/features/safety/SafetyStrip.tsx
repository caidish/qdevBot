import { useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

/**
 * App-level control-owner mirror, visible on EVERY screen whenever an
 * Experiment owns instrument control (runtime.controlExperimentId). In the
 * Code OSS product the trusted native safety chrome is the sole Stop/E-stop
 * authority, so this strip shows ownership without duplicate action buttons.
 * Standalone development and component tests retain the local controls.
 */
export function SafetyStrip() {
  const store = useDesktopStore();
  const { project, runtime, stopInFlight } = useDesktopState();
  const [confirmEStopOwner, setConfirmEStopOwner] = useState<string | null>(null);
  const [stopPreview, setStopPreview] = useState<{
    controlExperimentId: string;
    preview: NonNullable<Awaited<ReturnType<typeof store.previewStop>>>;
  } | null>(null);
  const nativeSafetyChrome = store.hasNativeSafetyChrome();

  const controlId = runtime?.controlExperimentId ?? null;
  const controlExperiment = controlId
    ? project?.experiments.find((candidate) => candidate.experimentId === controlId)
    : null;
  if (!controlId) return null;

  return (
    <div className="qdb-safety-strip" role="region" aria-label="Instrument control safety" data-testid="safety-strip">
      <span className="qdb-dot qdb-dot--ok" />
      <span className="qdb-safety-strip-label" data-testid="safety-strip-owner">
        Control: {controlExperiment?.name ?? controlId}
      </span>
      {!nativeSafetyChrome && <button
        className="qdb-button"
        onClick={async () => {
          if (store.focusNativeStop()) return;
          const preview = await store.previewStop(controlId);
          if (preview) setStopPreview({ controlExperimentId: controlId, preview });
        }}
        disabled={stopInFlight}
        data-testid="exp-stop"
      >
        {stopInFlight ? "Stopping…" : "Stop Experiment…"}
      </button>}
      {!nativeSafetyChrome && <button
        className="qdb-button qdb-button--estop"
        onClick={() => setConfirmEStopOwner(controlId)}
        data-testid="exp-estop"
      >
        ⬤ Emergency Stop
      </button>}

      {!nativeSafetyChrome && stopPreview && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Stop Experiment preview" data-testid="stop-preview">
            <h3>Stop “{project?.experiments.find((item) => item.experimentId === stopPreview.controlExperimentId)?.name ?? stopPreview.controlExperimentId}”?</h3>
            <p>{stopPreview.preview.safetyFinalizationSummary}</p>
            <h4>Affected tasks</h4>
            <ul className="qdb-dialog-list" data-testid="stop-preview-tasks">
              {stopPreview.preview.affectedTasks.map((task) => (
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
                  await store.stopExperiment(stopPreview.controlExperimentId, false);
                }}
                data-testid="stop-confirm"
              >
                Stop and run safety finalization
              </button>
              {stopPreview.preview.preserveDeclaredStateAllowed && (
                <button
                  className="qdb-button"
                  onClick={async () => {
                    setStopPreview(null);
                    await store.stopExperiment(stopPreview.controlExperimentId, true);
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

      {!nativeSafetyChrome && confirmEStopOwner && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog qdb-dialog--estop" role="alertdialog" aria-label="Emergency Stop" data-testid="estop-confirm">
            <h3>⬤ Emergency Stop</h3>
            <p>
              This bypasses the Agent and the notebook and directly requests the abort plus safety-finalization of
              the Station used by <b>{project?.experiments.find((item) => item.experimentId === confirmEStopOwner)?.name ?? confirmEStopOwner}</b>.
            </p>
            <div className="qdb-panel-actions">
              <button
                className="qdb-button qdb-button--estop"
                onClick={async () => {
                  const owner = confirmEStopOwner;
                  setConfirmEStopOwner(null);
                  await store.emergencyStop(owner, "user-confirmed");
                }}
                data-testid="estop-confirm-yes"
              >
                Emergency Stop now
              </button>
              <button className="qdb-button" onClick={() => setConfirmEStopOwner(null)} data-testid="estop-confirm-no">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
