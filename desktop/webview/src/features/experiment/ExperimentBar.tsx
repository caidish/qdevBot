import { useEffect, useRef, useState } from "react";
import type {
  DesktopResponsePayloads,
  DesktopStationHealth,
  DesktopStationSummary,
} from "../../../../../src/desktop/contract";
import {
  availableCorrectedStation,
  controlRetirement,
  CORRECTED_STATION_UNAVAILABLE_REASON,
  RETIRED_CONTROL_REASON,
  useDesktopState,
  useDesktopStore,
} from "../../state/desktop-store";
import { useModalFocusTrap } from "../../accessibility/useModalFocusTrap";
import {
  partitionStationRevisions,
  stationRevisionTime,
  supersededStationImportIds,
} from "../station/station-revisions";

/**
 * Experiment lifecycle controls: create, and start control or analysis
 * Sessions (analysis requires an explicit second confirmation because only
 * one Experiment owns instrument control). Stop and Emergency Stop live in
 * the App-level safety strip, always bound to the control owner — never to
 * whatever happens to be selected here.
 */
export function ExperimentBar() {
  const store = useDesktopStore();
  const {
    project,
    selection,
    runtime,
    settings,
    stations,
    experimentStart,
    safety,
    newExperimentRequest,
  } = useDesktopState();
  const [creating, setCreating] = useState(false);
  const [confirmStartControl, setConfirmStartControl] = useState(false);
  const [confirmIdentityQueries, setConfirmIdentityQueries] = useState(false);
  const [confirmSafetyProvider, setConfirmSafetyProvider] = useState(false);
  const [manualSafetyEvidence, setManualSafetyEvidence] = useState("");
  const [confirmAnalysis, setConfirmAnalysis] = useState(false);
  const [suppressAnalysisWarning, setSuppressAnalysisWarning] = useState(false);
  const [suppressionScope, setSuppressionScope] = useState<"project" | "session">("project");
  const [switchPlan, setSwitchPlan] = useState<{
    ownerExperimentId: string;
    targetExperimentId: string;
    preview: DesktopResponsePayloads["experiment.stop.preview"];
  } | null>(null);
  const [switchLoading, setSwitchLoading] = useState(false);
  const [preserveState, setPreserveState] = useState(false);
  const startControlRef = useRef<HTMLButtonElement>(null);
  const previousControlOwnerRef = useRef(runtime?.controlExperimentId);

  useEffect(() => {
    const previousOwner = previousControlOwnerRef.current;
    const currentOwner = runtime?.controlExperimentId;
    previousControlOwnerRef.current = currentOwner;
    if (!previousOwner || currentOwner || store.hasNativeSafetyChrome()) return;

    const timer = window.setTimeout(() => {
      const active = document.activeElement;
      const focusIsUnclaimed = !active || active === document.body || active === document.documentElement;
      if (focusIsUnclaimed && !startControlRef.current?.disabled) {
        startControlRef.current?.focus({ preventScroll: true });
      }
    }, 100);
    return () => window.clearTimeout(timer);
  }, [runtime?.controlExperimentId]);

  const experiment = project?.experiments.find((candidate) => candidate.experimentId === selection.experimentId) ?? null;
  if (!project) return null;

  const selectedStation = experiment?.stationId
    ? stations.find((station) => station.stationId === experiment.stationId) ?? null
    : null;
  const retirement = controlRetirement(safety, experiment?.experimentId);
  const controlBlockedReason = retirement
    ? RETIRED_CONTROL_REASON
    : experiment && !experiment.stationSnapshotId
    ? !experiment.stationId
      ? "This Experiment has no Station."
      : !selectedStation
        ? "The selected Station is no longer available in the Station Library."
        : selectedStation.archivedAt || selectedStation.deletedAt
          ? "Restore the selected Station in the Station Library before starting control."
        : selectedStation.controlReadiness !== "ready"
          ? `${selectedStation.name} is ${selectedStation.controlReadiness}; complete its safety and execution-trust review before starting control.`
          : null
    : null;

  const controlRunning = runtime?.controlExperimentId != null;
  const latestControlSession = experiment?.sessions
    .filter((session) => session.kernelMode === "control")
    .at(-1);
  const retryControl = !controlRunning
    && (latestControlSession?.status === "failed" || latestControlSession?.status === "interrupted");
  const requiresSafetyAuthorization = selectedStation?.safetyProvider?.providerId !== undefined
    && selectedStation.safetyProvider.providerId !== "qdevbot.simulated-station";
  const controlSessionId = project.experiments
    .find((item) => item.experimentId === runtime?.controlExperimentId)
    ?.sessions.slice().reverse().find((session) => session.kernelMode === "control" && session.status === "running")?.sessionId;

  const startAnalysis = async () => {
    if (controlRunning && !store.isAnalysisWarningSuppressed(project.projectId, controlSessionId)) {
      setConfirmAnalysis(true);
      return;
    }
    if (experiment) await store.startExperiment(experiment, "analysis");
  };

  const startControl = async () => {
    if (!experiment) return;
    const owner = runtime?.controlExperimentId;
    if (!owner) {
      setConfirmIdentityQueries(false);
      setConfirmSafetyProvider(false);
      setManualSafetyEvidence("");
      setConfirmStartControl(true);
      return;
    }
    setSwitchLoading(true);
    const preview = await store.previewStop(owner);
    setSwitchLoading(false);
    if (preview) {
      setConfirmIdentityQueries(false);
      setSwitchPlan({
        ownerExperimentId: owner,
        targetExperimentId: experiment.experimentId,
        preview,
      });
    }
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
            <span className="qdb-expbar-meta" data-testid="experiment-model">
              {settings.defaultModel
                ? `${settings.defaultModel} · thinking ${settings.thinkingLevel}`
                : "model not configured"}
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
              ref={startControlRef}
              className="qdb-button"
              onClick={() => void startControl()}
              disabled={switchLoading || Boolean(controlBlockedReason) || Boolean(experimentStart)}
              title={controlBlockedReason ?? undefined}
              data-testid="exp-start-control"
            >
              {experimentStart?.kernelMode === "control"
                ? "Starting control…"
                : controlRunning
                ? (runtime?.controlExperimentId === experiment.experimentId ? "New control Session…" : "Switch control…")
                : retryControl ? "Retry control Session…" : "Start control Session"}
            </button>
            {controlBlockedReason && (
              <span className="qdb-expbar-meta qdb-expbar-warning" role="status" data-testid="exp-control-blocked">
                {controlBlockedReason}
              </span>
            )}
            {retirement && (
              <button
                className="qdb-button qdb-button--primary"
                onClick={() => store.openCorrectedStationExperiment(retirement.experimentId)}
                data-testid="exp-start-corrected"
              >
                Start a new Experiment with the corrected Station…
              </button>
            )}
            <button
              className="qdb-button"
              onClick={startAnalysis}
              disabled={Boolean(experimentStart)}
              aria-describedby="experiment-analysis-help"
              data-testid="exp-start-analysis"
            >
              {experimentStart?.kernelMode === "analysis" ? "Opening analysis Session…" : "New analysis Session"}
            </button>
            <span id="experiment-analysis-help" className="qdb-expbar-meta qdb-expbar-analysis-help">
              Optional: opens a separate notebook Session with no instrument access. It is not a required step after an experiment.
            </span>
          </>
        )}
      </div>

      {(creating || newExperimentRequest) && (
        <NewExperimentDialog
          key={newExperimentRequest ? `corrected:${newExperimentRequest.stationId}` : "new"}
          onClose={() => {
            setCreating(false);
            store.closeNewExperimentRequest();
          }}
          // A retired Experiment's frozen Station is not offered again: its
          // corrected Station is the default for the next Experiment.
          preferredStationId={newExperimentRequest?.stationId ?? retirement?.recoveryStationId ?? experiment?.stationId}
          startControl={newExperimentRequest?.startControl === true}
          suggestedName={newExperimentRequest?.suggestedName}
        />
      )}

      {confirmStartControl && experiment && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Start control Session" data-testid="control-start-confirm">
            <h3>Start control Session?</h3>
            <p>
              Desktop will start the frozen Station, attach the JupyterLab consent frontend, and run its required
              read-only health checks before the Agent receives instrument access.
            </p>
            <label className="qdb-dialog-check">
              <input
                type="checkbox"
                checked={confirmIdentityQueries}
                onChange={(event) => setConfirmIdentityQueries(event.target.checked)}
                data-testid="control-identity-consent"
              />
              Allow this Session to execute the Station&apos;s declared read-only identity/status queries.
            </label>
            <p className="qdb-panel-note">
              Off by default. Consent is bound to this exact Session and frozen Station. It permits no setting,
              reset, or network-scan commands.
            </p>
            {requiresSafetyAuthorization && (
              <>
                <label className="qdb-dialog-check">
                  <input
                    type="checkbox"
                    checked={confirmSafetyProvider}
                    onChange={(event) => setConfirmSafetyProvider(event.target.checked)}
                    data-testid="control-safety-confirm"
                  />
                  I confirm this Station&apos;s independent safety Provider has passed the applicable lab or virtual-Station acceptance check.
                </label>
                <label className="qdb-field">
                  <span>Safety acceptance record</span>
                  <input
                    value={manualSafetyEvidence}
                    onChange={(event) => setManualSafetyEvidence(event.target.value)}
                    placeholder="For example: LAB-2026-0811 or virtual zero-state check"
                    maxLength={500}
                    data-testid="control-safety-evidence"
                  />
                </label>
                <p className="qdb-panel-note">
                  Desktop stores only a SHA-256 fingerprint of this note and binds it to the exact frozen Station snapshot.
                </p>
              </>
            )}
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--primary" onClick={async () => {
                const consent = confirmIdentityQueries;
                const safetyConfirmed = confirmSafetyProvider;
                const safetyEvidence = manualSafetyEvidence;
                setConfirmStartControl(false);
                setConfirmIdentityQueries(false);
                setConfirmSafetyProvider(false);
                setManualSafetyEvidence("");
                await store.startExperiment(
                  experiment,
                  "control",
                  undefined,
                  false,
                  consent,
                  safetyConfirmed,
                  safetyEvidence,
                );
              }} disabled={requiresSafetyAuthorization && (
                !confirmSafetyProvider || manualSafetyEvidence.trim().length === 0
              )} data-testid="control-start-yes">Start control</button>
              <button className="qdb-button" onClick={() => {
                setConfirmStartControl(false);
                setConfirmIdentityQueries(false);
                setConfirmSafetyProvider(false);
                setManualSafetyEvidence("");
              }} data-testid="control-start-no">Cancel</button>
            </div>
          </div>
        </div>
      )}

      {confirmAnalysis && experiment && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Open data analysis Session" data-testid="analysis-confirm">
            <h3>Analyze saved data without instruments?</h3>
            <p>
              Experiment <code>{runtime?.controlExperimentId}</code> currently controls the instruments. This optional
              Session opens notebooks and saved data with <b>no Station, no QCoDeS instruments, and no InstrMCP</b> — it cannot touch hardware.
            </p>
            <label className="qdb-dialog-check">
              <input
                type="checkbox"
                checked={suppressAnalysisWarning}
                onChange={(event) => setSuppressAnalysisWarning(event.target.checked)}
                data-testid="analysis-suppress"
              />
              Suppress this warning for
              <select
                className="qdb-input"
                value={suppressionScope}
                onChange={(event) => setSuppressionScope(event.target.value as "project" | "session")}
                aria-label="Analysis warning suppression scope"
                data-testid="analysis-suppress-scope"
              >
                <option value="project">this Project</option>
                <option value="session" disabled={!controlSessionId}>this control Session</option>
              </select>
            </label>
            <div className="qdb-panel-actions">
              <button
                className="qdb-button qdb-button--primary"
                onClick={async () => {
                  setConfirmAnalysis(false);
                  if (suppressAnalysisWarning) {
                    store.suppressAnalysisWarning(suppressionScope, project.projectId, controlSessionId);
                  }
                  await store.startExperiment(experiment, "analysis", undefined, true);
                }}
                data-testid="analysis-confirm-yes"
              >
                Open without instruments
              </button>
              <button className="qdb-button" onClick={() => setConfirmAnalysis(false)} data-testid="analysis-confirm-no">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {switchPlan && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Switch control Experiment" data-testid="switch-control-confirm">
            <h3>{switchPlan.ownerExperimentId === switchPlan.targetExperimentId ? "Start a new control Session?" : "Switch instrument control?"}</h3>
            <p>{switchPlan.preview.safetyFinalizationSummary}</p>
            {switchPlan.preview.affectedTasks.length > 0 ? (
              <ul>
                {switchPlan.preview.affectedTasks.map((task) => <li key={task.id}>{task.label} · {task.status}</li>)}
              </ul>
            ) : <p>No background tasks reported.</p>}
            {switchPlan.preview.preserveDeclaredStateAllowed && (
              <label className="qdb-dialog-check">
                <input type="checkbox" checked={preserveState} onChange={(event) => setPreserveState(event.target.checked)} data-testid="switch-preserve-state" />
                Preserve the Station-declared state instead of its default finalization
              </label>
            )}
            <label className="qdb-dialog-check">
              <input
                type="checkbox"
                checked={confirmIdentityQueries}
                onChange={(event) => setConfirmIdentityQueries(event.target.checked)}
                data-testid="switch-identity-consent"
              />
              Allow the new control Session to execute its Station&apos;s declared read-only identity/status queries.
            </label>
            <p className="qdb-panel-note">
              Off by default; this never permits setting, reset, or network-scan commands.
            </p>
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--danger" onClick={async () => {
                const plan = switchPlan;
                const consent = confirmIdentityQueries;
                const target = store.getState().project?.experiments.find(
                  (candidate) => candidate.experimentId === plan.targetExperimentId,
                );
                setSwitchPlan(null);
                if (target && await store.stopExperiment(plan.ownerExperimentId, preserveState)) {
                  await store.startExperiment(target, "control", undefined, false, consent);
                }
                setPreserveState(false);
                setConfirmIdentityQueries(false);
              }} data-testid="switch-control-yes">Stop safely and {switchPlan.ownerExperimentId === switchPlan.targetExperimentId ? "start new Session" : "switch"}</button>
              <button className="qdb-button" onClick={() => {
                setSwitchPlan(null);
                setPreserveState(false);
                setConfirmIdentityQueries(false);
              }} data-testid="switch-control-no">Cancel</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function stationReadinessRank(station: DesktopStationSummary): number {
  return ["ready", "driver-unverified", "provider-unavailable", "missing-safety", "invalid"]
    .indexOf(station.controlReadiness);
}

function preferredExperimentStations(stations: DesktopStationSummary[]): {
  current: DesktopStationSummary[];
  older: DesktopStationSummary[];
} {
  const supersededImports = supersededStationImportIds(stations);
  const { current, previous: older } = partitionStationRevisions(
    stations.filter((station) => !supersededImports.has(station.stationId)),
  );
  const byNameThenReadiness = (left: DesktopStationSummary, right: DesktopStationSummary) => (
    left.name.localeCompare(right.name)
    || stationReadinessRank(left) - stationReadinessRank(right)
    || stationRevisionTime(right) - stationRevisionTime(left)
  );
  return { current: current.sort(byNameThenReadiness), older: older.sort(byNameThenReadiness) };
}

function stationOptionLabel(station: DesktopStationSummary, older = false): string {
  const revision = station.stationRevisionId ? ` · revision ${station.stationRevisionId.slice(0, 8)}` : "";
  return `${station.name} (${station.stationType} · ${station.controlReadiness}${revision}${older ? " · older" : ""})`;
}

function newestReadyStation(stations: DesktopStationSummary[]): DesktopStationSummary | undefined {
  return stations
    .filter((station) => station.controlReadiness === "ready")
    .sort((left, right) => (
      stationRevisionTime(right) - stationRevisionTime(left)
      || left.name.localeCompare(right.name)
      || left.stationId.localeCompare(right.stationId)
    ))[0];
}

function NewExperimentDialog({
  onClose,
  preferredStationId,
  startControl = false,
  suggestedName,
}: {
  onClose: () => void;
  preferredStationId?: string;
  /** S12 recovery: create the Experiment and start its control Session in one confirmation. */
  startControl?: boolean;
  suggestedName?: string;
}) {
  const store = useDesktopStore();
  const { stations, stationHealth } = useDesktopState();
  const stationChoices = preferredExperimentStations(stations);
  const preferredStation = stations.find((station) => station.stationId === preferredStationId);
  const defaultReadyStation = newestReadyStation(stationChoices.current);
  // In the recovery flow the Station is the corrected one or nothing: never a
  // silent fallback to another Station behind the locked selector.
  const correctedStation = startControl ? availableCorrectedStation(stations, preferredStationId) : null;
  const correctedStationMissing = startControl && !correctedStation;
  const [name, setName] = useState(suggestedName ?? "");
  const [notebook, setNotebook] = useState("experiment.ipynb");
  const [stationId, setStationId] = useState(
    startControl
      ? correctedStation?.stationId ?? ""
      : preferredStation?.stationId ?? defaultReadyStation?.stationId ?? "",
  );
  const [confirmIdentityQueries, setConfirmIdentityQueries] = useState(false);
  const [confirmSafetyProvider, setConfirmSafetyProvider] = useState(false);
  const [manualSafetyEvidence, setManualSafetyEvidence] = useState("");
  const [error, setError] = useState<string | null>(null);
  const modal = useModalFocusTrap<HTMLFormElement>(onClose);
  const chosenStation = stations.find((station) => station.stationId === stationId);
  const requiresSafetyAuthorization = startControl
    && chosenStation?.safetyProvider?.providerId !== undefined
    && chosenStation.safetyProvider.providerId !== "qdevbot.simulated-station";

  return (
    <div className="qdb-dialog-backdrop" role="presentation">
      <form
        ref={modal.dialogRef}
        className="qdb-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="New Experiment"
        data-testid="experiment-create"
        onKeyDown={modal.onKeyDown}
        onSubmit={async (event) => {
          event.preventDefault();
          if (correctedStationMissing) return;
          if (!name.trim() || !stationId) {
            setError(!name.trim() ? "Name the Experiment." : "Choose a Station.");
            return;
          }
          if (startControl) {
            const started = await store.createAndStartControlExperiment({
              name: name.trim(),
              mainNotebook: notebook.trim() || undefined,
              stationId,
            }, { confirmIdentityQueries, confirmSafetyProvider, manualSafetyEvidence });
            if (started) onClose();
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
        <h3>{startControl ? "New Experiment with the corrected Station" : "New Experiment"}</h3>
        {startControl && (
          <p className="qdb-panel-note" data-testid="exp-create-corrected-note">
            The failed Experiment keeps its history and is not resumed. This new Experiment uses the corrected Station
            chosen in the safety recovery and starts its control Session when you confirm.
          </p>
        )}
        {correctedStationMissing && (
          <p className="qdb-error-text" role="alert" data-testid="exp-create-corrected-missing">
            {CORRECTED_STATION_UNAVAILABLE_REASON}
          </p>
        )}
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
            disabled={startControl}
            data-testid="exp-create-station"
          >
            <option value="" disabled>Choose a Station</option>
            <optgroup label="Current Stations">
              {stationChoices.current.map((station) => (
                <option key={station.stationId} value={station.stationId}>
                  {stationOptionLabel(station)}
                </option>
              ))}
            </optgroup>
            {stationChoices.older.length > 0 && (
              <optgroup label="Older revisions">
                {stationChoices.older.map((station) => (
                  <option key={station.stationId} value={station.stationId}>
                    {stationOptionLabel(station, true)}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </label>
        <div className="qdb-panel-actions">
          <button
            className="qdb-button"
            type="button"
            onClick={() => void store.checkStationHealth(stationId)}
            disabled={!stationId || (stationHealth.loading && stationHealth.stationId === stationId)}
            data-testid="exp-create-health"
          >
            {stationHealth.loading && stationHealth.stationId === stationId ? "Checking…" : "Check Station health"}
          </button>
        </div>
        {stationHealth.stationId === stationId && stationHealth.error && (
          <p className="qdb-error-text" role="alert" data-testid="exp-create-health-error">
            {stationHealth.error}
          </p>
        )}
        {stationHealth.stationId === stationId && stationHealth.health && (
          <StationHealthResult health={stationHealth.health} />
        )}
        <p className="qdb-panel-note">
          The Station configuration, driver revision, and environment are frozen at the first control session. An
          active Experiment never applies Station edits in place — a changed configuration means a new Experiment.
        </p>
        {startControl && (
          <>
            <label className="qdb-dialog-check">
              <input
                type="checkbox"
                checked={confirmIdentityQueries}
                onChange={(event) => setConfirmIdentityQueries(event.target.checked)}
                data-testid="exp-create-identity-consent"
              />
              Allow the control Session to execute the Station&apos;s declared read-only identity/status queries.
            </label>
            {requiresSafetyAuthorization && (
              <>
                <label className="qdb-dialog-check">
                  <input
                    type="checkbox"
                    checked={confirmSafetyProvider}
                    onChange={(event) => setConfirmSafetyProvider(event.target.checked)}
                    data-testid="exp-create-safety-confirm"
                  />
                  I confirm this Station&apos;s independent safety Provider has passed the applicable lab or virtual-Station acceptance check.
                </label>
                <label className="qdb-field">
                  <span>Safety acceptance record</span>
                  <input
                    className="qdb-input"
                    value={manualSafetyEvidence}
                    onChange={(event) => setManualSafetyEvidence(event.target.value)}
                    maxLength={500}
                    data-testid="exp-create-safety-evidence"
                  />
                </label>
              </>
            )}
          </>
        )}
        {error && <p className="qdb-error-text" role="alert">{error}</p>}
        <div className="qdb-panel-actions">
          <button
            className="qdb-button qdb-button--primary"
            type="submit"
            disabled={!stationId || correctedStationMissing || (requiresSafetyAuthorization && (
              !confirmSafetyProvider || manualSafetyEvidence.trim().length === 0
            ))}
            data-testid="exp-create-submit"
          >
            {startControl ? "Create and start control Session" : "Create"}
          </button>
          <button className="qdb-button" type="button" onClick={onClose} data-testid="exp-create-cancel">
            Cancel
          </button>
        </div>
      </form>
    </div>
  );
}


/**
 * Read-only Station health result for the create dialog (station.health RPC).
 * The gate copy mirrors the backend control-start rule exactly: unreachable
 * endpoint, safety lock, any non-healthy instrument, or any failure blocks a
 * control Session.
 */
function StationHealthResult({ health }: { health: DesktopStationHealth }) {
  const unhealthy = health.instruments.filter((instrument) => instrument.status !== "healthy");
  const blocked =
    health.endpointStatus !== "reachable" || health.safetyLock || unhealthy.length > 0 || health.failures.length > 0;
  return (
    <div className="qdb-review" data-testid="exp-create-health-result">
      <div className="qdb-inst-reading">
        <span className="qdb-inst-key">InstrMCP</span>
        <span data-testid="exp-create-health-endpoint">
          {health.endpointStatus === "reachable" ? "responded" : "did not respond"}
        </span>
        <span className="qdb-inst-key qdb-inst-key--gap">Writes</span>
        <span>{health.safetyLock ? "blocked until Station state is verified" : "not safety-locked"}</span>
      </div>
      {health.instruments.map((instrument) => (
        <div key={instrument.id} className="qdb-inst-reading" data-testid={`exp-create-health-${instrument.id}`}>
          <span
            className={`qdb-dot qdb-dot--${instrument.status === "healthy" ? "ok" : instrument.status === "degraded" ? "busy" : "danger"}`}
          />
          <span>{instrument.name}</span>
          <span className="qdb-inst-key">
            {instrument.status === "healthy" ? "ready" : instrument.status === "degraded" ? "needs attention" : "unavailable"}
          </span>
        </div>
      ))}
      {health.failures.length > 0 && <p className="qdb-error-text">{health.failures.join("; ")}</p>}
      <p className="qdb-panel-note" data-testid="exp-create-health-gate">
        {blocked
          ? "This Station is not ready to start yet. Resolve the item above, then check again."
          : "This Station is ready. You can create the Experiment and start control."}
      </p>
    </div>
  );
}
