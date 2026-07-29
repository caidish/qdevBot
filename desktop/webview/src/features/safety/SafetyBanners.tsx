import { useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

/**
 * Safety-state-unknown lock: names the failed instruments and their last
 * known readings, blocks hardware writes, and stays prominent until the user
 * explicitly reconciles (safety.resolve with verified recovery).
 */
export function SafetyLockBanner() {
  const store = useDesktopStore();
  const { safety } = useDesktopState();
  const [confirming, setConfirming] = useState(false);
  if (!safety?.safetyLock) return null;
  const failure = safety.lastFailure;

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
          <span className="qdb-safety-note">Reads, logs, and manual recovery remain available.</span>
        </div>
      )}
      {confirming ? (
        <div className="qdb-panel-actions">
          <button
            className="qdb-button qdb-button--danger"
            onClick={async () => {
              setConfirming(false);
              await store.resolveSafety();
            }}
            data-testid="safety-reconcile-confirm"
          >
            I verified the hardware state — reconcile
          </button>
          <button className="qdb-button" onClick={() => setConfirming(false)} data-testid="safety-reconcile-cancel">
            Cancel
          </button>
        </div>
      ) : (
        <button className="qdb-button" onClick={() => setConfirming(true)} data-testid="safety-reconcile">
          Reconcile…
        </button>
      )}
    </div>
  );
}

/** Component-specific runtime failure banner with a recover action. */
export function RecoveryBanner() {
  const store = useDesktopStore();
  const { recoveryNotice } = useDesktopState();
  if (!recoveryNotice) return null;
  return (
    <div className="qdb-recovery-banner" role="alert" data-testid="recovery-banner">
      <span>
        <b>{recoveryNotice.component}</b> failed: {recoveryNotice.summary}
      </span>
      {recoveryNotice.recoverable && (
        <button className="qdb-button" onClick={() => store.recoverRuntime()} data-testid="recovery-retry">
          Recover (fresh Station check)
        </button>
      )}
    </div>
  );
}
