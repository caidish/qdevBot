import { useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

/**
 * Safety-state-unknown lock: names the failed instruments and their last
 * known readings, blocks hardware writes, and stays prominent until the user
 * explicitly reconciles (safety.resolve with verified recovery).
 */
export function SafetyLockBanner() {
  const store = useDesktopStore();
  const { safety, selection, tutorial } = useDesktopState();
  const [confirming, setConfirming] = useState(false);
  if (!safety?.safetyLock) return null;
  const failure = safety.lastFailure;
  const tutorialRequiresExplicitResume = tutorial?.experimentId === selection.experimentId
    && tutorial.phase !== "completed"
    && tutorial.phase !== "failed";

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
          <p className="qdb-safety-note" data-testid="safety-reconcile-explanation">
            {tutorialRequiresExplicitResume ? (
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
          <div className="qdb-panel-actions">
            <button
              className="qdb-button qdb-button--danger"
              onClick={async () => {
                setConfirming(false);
                await store.resolveSafety();
              }}
              data-testid="safety-reconcile-confirm"
            >
              {tutorialRequiresExplicitResume ? "Verify safe state" : "Verify safe state and recover Session"}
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
