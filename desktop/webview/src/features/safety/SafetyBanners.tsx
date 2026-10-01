import { useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

/**
 * Safety-state-unknown lock: names the failed instruments and their last
 * known readings, blocks hardware writes, and stays prominent until the user
 * explicitly reconciles (safety.resolve with verified recovery).
 */
export function SafetyLockBanner() {
  const store = useDesktopStore();
  const { safety, project, runtime, selection, stations, tutorial } = useDesktopState();
  const [confirming, setConfirming] = useState(false);
  const [recoveryStationId, setRecoveryStationId] = useState("");
  const [confirmRecoverySafety, setConfirmRecoverySafety] = useState(false);
  const [recoverySafetyEvidence, setRecoverySafetyEvidence] = useState("");
  if (!safety?.safetyLock) return null;
  const failure = safety.lastFailure;
  const legacyCandidates = project?.experiments.filter((candidate) => (
    Boolean(candidate.stationSnapshotId)
    && candidate.sessions.some((session) => ["failed", "interrupted", "stopped"].includes(session.status))
  )) ?? [];
  const selectedExperiment = project?.experiments.find((candidate) => candidate.experimentId === selection.experimentId);
  const experimentId = runtime?.controlExperimentId
    ?? safety.lastFailure?.experimentId
    ?? (selectedExperiment?.stationSnapshotId ? selectedExperiment.experimentId : null)
    ?? (legacyCandidates.length === 1 ? legacyCandidates[0]!.experimentId : null);
  const experiment = project?.experiments.find((candidate) => candidate.experimentId === experimentId);
  // Recovery order after a successful check (mirrors the store): a corrected
  // Station never resumes the old Experiment, an unfinished Tutorial is resumed
  // by hand from its own button, anything else resumes automatically.
  const tutorialRequiresExplicitResume = tutorial?.experimentId === experimentId
    && tutorial.phase !== "completed"
    && tutorial.phase !== "failed";
  const recoveryBranch = recoveryStationId ? "corrected-station" : tutorialRequiresExplicitResume ? "tutorial" : "resume";
  const frozenStation = stations.find((candidate) => candidate.stationId === experiment?.stationId);
  const recoveryStations = frozenStation
    ? stations.filter((candidate) => (
      candidate.stationId !== frozenStation.stationId
      && candidate.controlReadiness === "ready"
      && !candidate.archivedAt
      && !candidate.deletedAt
      && candidate.profileHash === frozenStation.profileHash
    ))
    : [];

  return (
    <div className="qdb-safety-banner" role="alert" data-testid="safety-lock-banner">
      <div className="qdb-safety-title">⬤ Safety state unknown — hardware writes blocked</div>
      {failure && (
        <div className="qdb-safety-detail">
          <span>{failure.summary}</span>
          {failure.failedInstruments.length > 0 && (
            <span data-testid="safety-failed-instruments">
              Failed: {failure.failedInstruments.join(", ")} · last readings{" "}
              <code>{JSON.stringify(failure.lastReadings)}</code>
            </span>
          )}
          <span className="qdb-safety-note">
            Reads and logs remain available. Verify the Station safe state below before continuing this Session.
          </span>
        </div>
      )}
      {confirming ? (
        <div>
          <p className="qdb-safety-note" data-testid="safety-reconcile-explanation" data-recovery-branch={recoveryBranch}>
            {recoveryBranch === "corrected-station" ? (
              <>QDevBot will ask the selected corrected Station revision&apos;s reviewed safety provider for fresh readbacks.
              A successful check ends the failed control run and unlocks the Station. The failed Experiment keeps its
              immutable history and is not resumed; create a new Experiment with the corrected Station to continue.
              Interrupted measurements and hardware actions are never replayed.</>
            ) : recoveryBranch === "tutorial" ? (
              <>QDevBot will ask this Station&apos;s reviewed safety provider for fresh readbacks. A successful check ends
              the failed control run and unlocks the Station. Then use Resume Tutorial Session so its evidence lineage
              is preserved. Interrupted measurements and hardware actions are never replayed.</>
            ) : (
              <>QDevBot will ask this Station&apos;s reviewed safety provider for fresh readbacks. A successful check ends
              the failed control run, then starts a fresh control kernel with the same conversation and Notebook.
              The new Session may run the Station&apos;s declared read-only identity/status queries; it cannot change
              settings, reset devices, or scan the network. Interrupted measurements and hardware actions are never replayed.</>
            )}
          </p>
          {recoveryStations.length > 0 && (
            <label className="qdb-field">
              Recovery safety authority
              <select
                value={recoveryStationId}
                onChange={(event) => {
                  setRecoveryStationId(event.target.value);
                  setConfirmRecoverySafety(false);
                  setRecoverySafetyEvidence("");
                }}
                data-testid="safety-recovery-station"
              >
                <option value="">Frozen Station from this Experiment</option>
                {recoveryStations.map((station) => (
                  <option key={station.stationId} value={station.stationId}>
                    Corrected revision: {station.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          {recoveryStationId && (
            <div className="qdb-field" data-testid="safety-recovery-acceptance">
              <label>
                <input
                  type="checkbox"
                  checked={confirmRecoverySafety}
                  onChange={(event) => setConfirmRecoverySafety(event.target.checked)}
                  data-testid="safety-recovery-acceptance-confirm"
                />{" "}
                I reviewed this corrected revision&apos;s safe values and accept it for this Project recovery.
              </label>
              <label>
                Safety acceptance record
                <input
                  value={recoverySafetyEvidence}
                  onChange={(event) => setRecoverySafetyEvidence(event.target.value)}
                  placeholder="Operator, virtual/lab check, date"
                  maxLength={500}
                  data-testid="safety-recovery-acceptance-evidence"
                />
              </label>
              <span className="qdb-safety-note">
                QDevBot stores only a hash of this record and binds the authorization to this Project, snapshot,
                provider revision, Driver authority, and safe-value plan.
              </span>
            </div>
          )}
          {recoveryStations.length === 0 && frozenStation?.stationType !== "simulated" && (
            <p className="qdb-safety-note" data-testid="safety-recovery-station-needed">
              If the frozen safety plan itself is invalid or retired, finish a corrected revision of this Station in
              the Station Library, authorize its exact Driver, and run the isolated Driver check. It will then appear
              here as a Recovery safety authority; the old Experiment is never rewritten.
            </p>
          )}
          <div className="qdb-panel-actions">
            <button
              className="qdb-button qdb-button--danger"
              onClick={async () => {
                setConfirming(false);
                await store.resolveSafety(
                  recoveryStationId || undefined,
                  recoveryStationId ? recoverySafetyEvidence : undefined,
                );
              }}
              disabled={Boolean(recoveryStationId) && (
                !confirmRecoverySafety || recoverySafetyEvidence.trim().length === 0
              )}
              data-testid="safety-reconcile-confirm"
            >
              {recoveryBranch === "resume" ? "Verify safe state and recover Session" : "Verify safe state"}
            </button>
            <button className="qdb-button" onClick={() => setConfirming(false)} data-testid="safety-reconcile-cancel">
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button className="qdb-button" onClick={() => setConfirming(true)} data-testid="safety-reconcile">
          Verify Station safe state…
        </button>
      )}
    </div>
  );
}

/**
 * S12: after a safety lock resolved with a corrected Station, the old
 * Experiment is retired from control and the work continues in a new
 * Experiment. The primary action opens the New Experiment flow with the
 * corrected Station preselected; nothing is created until the researcher
 * confirms there.
 */
export function CorrectedStationRecoveryBanner() {
  const store = useDesktopStore();
  const { correctedStationRecovery, safety, project, stations } = useDesktopState();
  if (!correctedStationRecovery || safety?.safetyLock || !project) return null;
  const old = project.experiments.find((candidate) => candidate.experimentId === correctedStationRecovery.experimentId);
  const station = stations.find((candidate) => candidate.stationId === correctedStationRecovery.recoveryStationId);
  return (
    <div className="qdb-recovery-banner" role="status" data-testid="corrected-station-banner">
      <span>
        Station safe. <b>{old?.name ?? "The failed Experiment"}</b> keeps its history, Notebook, and data but no longer
        controls instruments. Continue in a new Experiment with the corrected Station
        {station ? <> <b>{station.name}</b></> : null}.
      </span>
      <button
        className="qdb-button qdb-button--primary"
        onClick={() => store.openCorrectedStationExperiment(correctedStationRecovery.experimentId)}
        data-testid="corrected-station-new-experiment"
      >
        Start a new Experiment with the corrected Station…
      </button>
      <button className="qdb-button" onClick={store.dismissCorrectedStationRecovery} data-testid="corrected-station-dismiss">
        Not now
      </button>
    </div>
  );
}

/** Component-specific runtime failure banner with a recover action. */
export function RecoveryBanner() {
  const store = useDesktopStore();
  const { recoveryNotice, safety, runtime } = useDesktopState();
  if (!recoveryNotice) return null;
  const safetyLocked = Boolean(safety?.safetyLock || runtime?.safetyLock);
  return (
    <div className="qdb-recovery-banner" role="alert" data-testid="recovery-banner">
      <span>
        <b>{recoveryNotice.component}</b> failed: {recoveryNotice.summary}
      </span>
      {recoveryNotice.error && (
        <span className="qdb-safety-note" data-testid="recovery-error">
          Recovery did not finish: {recoveryNotice.error}
        </span>
      )}
      {recoveryNotice.recoverable && safetyLocked && (
        <span className="qdb-safety-note" data-testid="recovery-blocked-by-safety">
          Runtime recovery is paused while hardware state is unknown. Use “Verify Station safe state…” above.
        </span>
      )}
      {recoveryNotice.recoverable && !safetyLocked && (
        <>
          {recoveryNotice.recovering && (
            <span className="qdb-safety-note" role="status" data-testid="recovery-progress">
              Starting a fresh control kernel, reconnecting InstrMCP, checking the Station, and reattaching this Agent
              Session. This can take about a minute; no measurement or hardware action is replayed.
            </span>
          )}
          <button
            className="qdb-button"
            onClick={() => store.recoverRuntime()}
            disabled={recoveryNotice.recovering}
            data-testid="recovery-retry"
          >
            {recoveryNotice.recovering ? "Recovering…" : recoveryNotice.error ? "Try recovery again" : "Recover (fresh Station check)"}
          </button>
        </>
      )}
    </div>
  );
}
