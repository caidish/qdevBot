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

function hasCompletePackageEvidence(
  driver: NonNullable<import("../../../../../src/desktop/contract").DesktopStationDriverExecutionTrustReview["packageDrivers"]>[number],
): boolean {
  return typeof driver.moduleRelativePath === "string" && typeof driver.moduleSourceSha256 === "string" &&
    typeof driver.moduleSourceSize === "number" && typeof driver.source === "string" &&
    Boolean(driver.staticScan && typeof driver.staticScan.entryPointFound === "boolean") &&
    Array.isArray(driver.reviewedCapabilities);
}

/**
 * Driver execution-trust review and explicit authorization for one promoted
 * Station revision. Renders the review evidence that actually belongs to
 * each source-backed or installed-package driver before asking for consent.
 * Honesty chain: a static review attests source+digest only; a probe
 * "observed" result is an unauthenticated observation; driver execution
 * requires THIS explicit authorization per Station revision plus a resolved
 * safety provider. Nothing here claims control-readiness by itself.
 */
export function ExecutionTrustDialog({
  station,
  onClose,
  onOpenSetup,
}: {
  station: DesktopStationSummary;
  onClose: () => void;
  onOpenSetup: () => void;
}) {
  const store = useDesktopStore();
  const { executionTrust } = useDesktopState();
  const [checked, setChecked] = useState(false);
  const reviewCheckboxRef = useRef<HTMLInputElement | null>(null);

  const stationRevisionId = station.stationRevisionId ?? "";
  useEffect(() => {
    if (stationRevisionId) void store.loadExecutionTrustReview(stationRevisionId);
  }, [store, stationRevisionId]);

  const current = executionTrust.stationRevisionId === stationRevisionId ? executionTrust : null;
  const review = current?.review ?? null;
  const authorization = current?.authorization ?? null;
  const error = current?.error ?? null;
  const runtimeChanged = Boolean(error && /runtime.*changed|installed Driver package changed/i.test(error));
  const busy = current?.busy ?? false;
  const packageDrivers = review?.packageDrivers ?? [];
  const packageEvidenceComplete = packageDrivers.every(hasCompletePackageEvidence);
  const hasReviewableEvidence = Boolean(
    review && packageEvidenceComplete && (review.drivers.length > 0 || packageDrivers.length > 0),
  );

  useEffect(() => {
    if (review && !authorization && hasReviewableEvidence) reviewCheckboxRef.current?.focus();
  }, [review, authorization, hasReviewableEvidence]);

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
            {runtimeChanged && (
              <p className="qdb-panel-note" data-testid="execution-trust-recovery-note">
                The previous Station revision is kept unchanged. Recheck the current Driver in Station setup and
                commit a new revision; the old revision remains available for records and rollback.
              </p>
            )}
            <button
              className="qdb-button"
              onClick={() => void store.loadExecutionTrustReview(stationRevisionId)}
              data-testid="execution-trust-reload"
            >
              Reload review
            </button>
            {runtimeChanged && (
              <button className="qdb-button qdb-button--primary" onClick={onOpenSetup} data-testid="execution-trust-open-setup">
                Open Station setup
              </button>
            )}
            <button className="qdb-button" onClick={onClose} data-testid="execution-trust-error-close">
              Close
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

            {review.drivers.length > 0 && <h4 className="qdb-panel-title">Imported Driver source</h4>}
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
                    <details className="qdb-advanced" data-testid={`trust-driver-hashes-${driver.driverRevisionId.slice(0, 12)}`}>
                      <summary>Technical identity</summary>
                      <HashRow label="reviewId" value={authorityDriver.reviewId} testId={`trust-review-id-${driver.driverRevisionId.slice(0, 12)}`} />
                      <HashRow label="reviewedDigest" value={authorityDriver.reviewedDigest} testId={`trust-reviewed-digest-${driver.driverRevisionId.slice(0, 12)}`} />
                      <HashRow label="driverManifestSha256" value={authorityDriver.driverManifestSha256} testId={`trust-driver-manifest-${driver.driverRevisionId.slice(0, 12)}`} />
                      <HashRow label="reviewEvidenceSha256" value={authorityDriver.reviewEvidenceSha256} testId={`trust-review-evidence-${driver.driverRevisionId.slice(0, 12)}`} />
                    </details>
                  )}
                </div>
              );
            })}

            {packageDrivers.length > 0 && packageEvidenceComplete && (
              <>
                <h4 className="qdb-panel-title">Installed QCoDeS Driver packages</h4>
                <p className="qdb-panel-note" data-testid="trust-package-explanation">
                  QDevBot rechecked each current package file against the Station revision without importing the
                  Driver. Review what will be loaded and which instruments and parameters it may control.
                </p>
                {packageDrivers.map((driver) => (
                  <div
                    key={driver.driverRevisionId}
                    className="qdb-review"
                    data-testid={`trust-package-driver-${driver.driverRevisionId.slice(0, 12)}`}
                  >
                    <h5 className="qdb-panel-title">{driver.moduleName}.{driver.className}</h5>
                    <div className="qdb-inst-reading">
                      <span className="qdb-inst-key">Installed package</span>
                      <span data-testid={`trust-package-version-${driver.driverRevisionId.slice(0, 12)}`}>
                        {driver.distribution} {driver.version}
                      </span>
                    </div>
                    <div className="qdb-inst-reading">
                      <span className="qdb-inst-key">Module file</span>
                      <code className="qdb-code-wrap">{driver.moduleRelativePath}</code>
                    </div>
                    <p className="qdb-panel-note" data-testid={`trust-package-scan-${driver.driverRevisionId.slice(0, 12)}`}>
                      Static check: {driver.staticScan.entryPointFound ? `${driver.className} was found` : `${driver.className} was not found`}.
                      Driver code was not run. Runtime capabilities still require the separate isolated check.
                    </p>
                    <table className="qdb-cap-table" data-testid={`trust-package-capabilities-${driver.driverRevisionId.slice(0, 12)}`}>
                      <thead>
                        <tr><th>Instrument</th><th>Reviewed parameter paths</th></tr>
                      </thead>
                      <tbody>
                        {driver.reviewedCapabilities.map((capability) => (
                          <tr key={capability.instrumentName}>
                            <td>{capability.instrumentName}</td>
                            <td>{capability.allowedParameterPaths.join(", ") || "None"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    <details className="qdb-advanced">
                      <summary>Read-only Driver source ({driver.moduleSourceSize.toLocaleString()} bytes)</summary>
                      <pre
                        className="qdb-review-source"
                        tabIndex={0}
                        aria-label={`Installed Driver source ${driver.driverRevisionId.slice(0, 12)}`}
                        data-testid={`trust-package-source-${driver.driverRevisionId.slice(0, 12)}`}
                      >
                        {driver.source}
                      </pre>
                    </details>
                    <details className="qdb-advanced">
                      <summary>Technical identity</summary>
                      <HashRow label="driverRevisionId" value={driver.driverRevisionId} testId={`trust-package-revision-${driver.driverRevisionId.slice(0, 12)}`} />
                      <HashRow label="moduleSourceSha256" value={driver.moduleSourceSha256} testId={`trust-package-source-hash-${driver.driverRevisionId.slice(0, 12)}`} />
                      <HashRow label="authoritySha256" value={driver.authoritySha256} testId={`trust-package-authority-${driver.driverRevisionId.slice(0, 12)}`} />
                    </details>
                  </div>
                ))}
              </>
            )}

            {!packageEvidenceComplete && (
              <div className="qdb-agent-error" role="alert" data-testid="execution-trust-incomplete-evidence">
                <span>
                  This QDevBot backend returned an older or incomplete Driver review. Update or reload QDevBot, then
                  reopen this review. Driver authorization is blocked.
                </span>
              </div>
            )}

            <details className="qdb-advanced" data-testid="execution-trust-authority">
              <summary>Station revision technical identity</summary>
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
            </details>

            {hasReviewableEvidence ? (
              <>
                <label className="qdb-dialog-check">
                  <input
                    ref={reviewCheckboxRef}
                    type="checkbox"
                    checked={checked}
                    onChange={(event) => setChecked(event.target.checked)}
                    data-testid="execution-trust-check"
                  />
                  {review.drivers.length > 0 && packageDrivers.length > 0
                    ? "I reviewed the imported sources and installed package evidence above, and authorize exactly this Station revision."
                    : packageDrivers.length > 0
                      ? "I reviewed the installed package, Driver source, instruments, and parameter paths above, and authorize exactly this Station revision."
                      : "I reviewed the full Driver sources above and authorize exactly this Station revision."}
                </label>
                <div className="qdb-panel-actions">
                  <button
                    className="qdb-button qdb-button--primary"
                    disabled={!checked || busy}
                    onClick={() => void store.confirmExecutionTrust(stationRevisionId)}
                    data-testid="execution-trust-confirm"
                  >
                    {busy ? "Authorizing…" : "Authorize this exact Station revision"}
                  </button>
                  <button className="qdb-button" onClick={onClose} data-testid="execution-trust-cancel">
                    Cancel
                  </button>
                </div>
              </>
            ) : (
              <div className="qdb-agent-error" role="alert" data-testid="execution-trust-no-evidence">
                <span>No reviewable Driver evidence was returned. Return to Station setup and review the Driver before authorizing it.</span>
                <button className="qdb-button" onClick={onClose} data-testid="execution-trust-cancel">Close</button>
              </div>
            )}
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
