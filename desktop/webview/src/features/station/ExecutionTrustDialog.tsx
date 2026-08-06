import { useEffect, useRef, useState } from "react";
import type { DesktopStationSummary } from "../../../../../src/desktop/contract";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";
import { useModalFocusTrap } from "../../accessibility/useModalFocusTrap";

function HashRow({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <div className="qdb-inst-reading">
      <span className="qdb-inst-key">{label}</span>
      <code className="qdb-hash" data-testid={testId}>
        {value}
      </code>
    </div>
  );
}

/**
 * Driver execution-trust review and explicit authorization for one promoted
 * Station revision. Renders the FULL driver sources and the complete
 * authority hash chain verbatim from station.revision.executionTrust.review.
 * Honesty chain: a static review attests source+digest only; a probe
 * "observed" result is an unauthenticated observation; driver execution
 * requires THIS explicit authorization per Station revision plus a resolved
 * safety provider. Nothing here claims control-readiness by itself.
 */
export function ExecutionTrustDialog({
  station,
  onClose,
}: {
  station: DesktopStationSummary;
  onClose: () => void;
}) {
  const store = useDesktopStore();
  const { executionTrust } = useDesktopState();
  const [checked, setChecked] = useState(false);
  const confirmRef = useRef<HTMLButtonElement | null>(null);

  const stationRevisionId = station.stationRevisionId ?? "";
  useEffect(() => {
    if (stationRevisionId) void store.loadExecutionTrustReview(stationRevisionId);
  }, [store, stationRevisionId]);

  const current = executionTrust.stationRevisionId === stationRevisionId ? executionTrust : null;
  const review = current?.review ?? null;
  const authorization = current?.authorization ?? null;
  const error = current?.error ?? null;
  const busy = current?.busy ?? false;

  useEffect(() => {
    if (review && !authorization) confirmRef.current?.focus();
  }, [review, authorization]);

  const providerResolved = station.promotion?.providerResolved === true;
  const modal = useModalFocusTrap<HTMLDivElement>(onClose);

  return (
    <div className="qdb-dialog-backdrop" role="presentation">
      <div
        ref={modal.dialogRef}
        onKeyDown={modal.onKeyDown}
        className="qdb-dialog qdb-dialog--wide"
        role="dialog"
        aria-modal="true"
        aria-label={`Driver execution trust for ${station.name}`}
        data-testid="execution-trust-dialog"
      >
        <h3>Driver execution trust — {station.name}</h3>
        <p className="qdb-panel-note" data-testid="execution-trust-honesty">
          A probe 'observed' result is an unauthenticated observation only — it does not authorize driver execution.
          Confirming authorizes the exact Station revision above to load these drivers. The Station becomes
          control-ready only after its safety provider resolves and its current driver probe succeeds.
        </p>
        {!providerResolved && (
          <p className="qdb-panel-note" data-testid="execution-trust-provider-note">
            The safety provider is unresolved — this Station cannot become control-ready. An authorization alone never
            makes it ready.
          </p>
        )}

        {error && (
          <div className="qdb-agent-error" role="alert" data-testid="execution-trust-error">
            <span>{error}</span>
            <button
              className="qdb-button"
              onClick={() => void store.loadExecutionTrustReview(stationRevisionId)}
              data-testid="execution-trust-reload"
            >
              Reload review
            </button>
          </div>
        )}

        {!review && !error && (
          <p className="qdb-home-hint" data-testid="execution-trust-loading">
            {busy ? "Loading execution trust review…" : "Preparing review…"}
          </p>
        )}

        {review && !authorization && (
          <>
            <p className="qdb-panel-note" data-testid="execution-trust-expires">
              Confirmation token expires at {review.expiresAt} — after that the review must be reloaded; an expired
              token can never authorize execution.
            </p>

            <h4 className="qdb-panel-title">Authority hash chain</h4>
            <div data-testid="execution-trust-authority">
              <HashRow label="stationRevisionId" value={review.authority.stationRevisionId} testId="trust-authority-stationRevisionId" />
              <HashRow label="manifestSha256" value={review.authority.manifestSha256} testId="trust-authority-manifestSha256" />
              <HashRow label="runtimeFingerprintHash" value={review.authority.runtimeFingerprintHash} testId="trust-authority-runtimeFingerprintHash" />
              <HashRow label="qcodesValidatedHash" value={review.authority.qcodesValidatedHash} testId="trust-authority-qcodesValidatedHash" />
              <HashRow label="stationYamlSha256" value={review.authority.stationYamlSha256} testId="trust-authority-stationYamlSha256" />
              <HashRow
                label="controlDescriptorSha256"
                value={review.authority.controlDescriptorSha256 ?? "none"}
                testId="trust-authority-controlDescriptorSha256"
              />
              <HashRow label="authoritySha256" value={review.authoritySha256} testId="trust-authority-authoritySha256" />
            </div>

            <h4 className="qdb-panel-title">Drivers (full source, read-only)</h4>
            {review.drivers.map((driver) => {
              const authorityDriver = review.authority.drivers.find(
                (candidate) => candidate.driverRevisionId === driver.driverRevisionId,
              );
              return (
                <div key={driver.driverRevisionId} className="qdb-review" data-testid={`trust-driver-${driver.driverRevisionId.slice(0, 12)}`}>
                  <h5 className="qdb-panel-title">
                    {review.authority.drivers.find((candidate) => candidate.driverRevisionId === driver.driverRevisionId)?.moduleName}.
                    {review.authority.drivers.find((candidate) => candidate.driverRevisionId === driver.driverRevisionId)?.className}
                  </h5>
                  <pre
                    className="qdb-review-source"
                    tabIndex={0}
                    aria-label={`Driver source ${driver.driverRevisionId.slice(0, 12)}`}
                    data-testid={`trust-driver-source-${driver.driverRevisionId.slice(0, 12)}`}
                  >
                    {driver.source}
                  </pre>
                  {authorityDriver && (
                    <div className="qdb-review-hashes" data-testid={`trust-driver-hashes-${driver.driverRevisionId.slice(0, 12)}`}>
                      <HashRow label="reviewId" value={authorityDriver.reviewId} testId={`trust-review-id-${driver.driverRevisionId.slice(0, 12)}`} />
                      <HashRow label="reviewedDigest" value={authorityDriver.reviewedDigest} testId={`trust-reviewed-digest-${driver.driverRevisionId.slice(0, 12)}`} />
                      <HashRow label="driverManifestSha256" value={authorityDriver.driverManifestSha256} testId={`trust-driver-manifest-${driver.driverRevisionId.slice(0, 12)}`} />
                      <HashRow label="reviewEvidenceSha256" value={authorityDriver.reviewEvidenceSha256} testId={`trust-review-evidence-${driver.driverRevisionId.slice(0, 12)}`} />
                    </div>
                  )}
                </div>
              );
            })}

            <label className="qdb-dialog-check">
              <input
                type="checkbox"
                checked={checked}
                onChange={(event) => setChecked(event.target.checked)}
                data-testid="execution-trust-check"
              />
              I reviewed the full driver sources above and authorize driver execution for exactly this Station
              revision.
            </label>
            <div className="qdb-panel-actions">
              <button
                ref={confirmRef}
                className="qdb-button qdb-button--primary"
                disabled={!checked || busy}
                onClick={() => void store.confirmExecutionTrust(stationRevisionId)}
                data-testid="execution-trust-confirm"
              >
                {busy ? "Authorizing…" : "Authorize driver execution for this exact revision"}
              </button>
              <button className="qdb-button" onClick={onClose} data-testid="execution-trust-cancel">
                Cancel
              </button>
            </div>
          </>
        )}

        {authorization && (
          <div className="qdb-receipt" data-testid="execution-trust-authorization">
            <h4 className="qdb-panel-title">Driver execution authorized</h4>
            <HashRow label="authorizationId" value={authorization.authorizationId} testId="trust-authorization-id" />
            <HashRow label="confirmedAt" value={authorization.confirmedAt} testId="trust-authorization-confirmed-at" />
            <HashRow label="scope" value={authorization.scope} testId="trust-authorization-scope" />
            <div className="qdb-inst-reading">
              <span className="qdb-inst-key">userDriverCodeExecuted</span>
              <span data-testid="trust-authorization-no-exec">{String(authorization.userDriverCodeExecuted)}</span>
              <span className="qdb-inst-key qdb-inst-key--gap">trustedImportCompletionClaimed</span>
              <span data-testid="trust-authorization-no-import-claim">
                {String(authorization.trustedImportCompletionClaimed)}
              </span>
            </div>
            <p className="qdb-panel-note" data-testid="execution-trust-next-step">
              Authorization recorded. This Station remains blocked until its resolved safety provider and current
              driver probe also satisfy the exact revision authority.
            </p>
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--primary" onClick={onClose} data-testid="execution-trust-close">
                Close
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
