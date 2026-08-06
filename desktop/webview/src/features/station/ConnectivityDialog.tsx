import { useEffect, useState } from "react";
import type { DesktopStationSummary } from "../../../../../src/desktop/contract";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";
import { useModalFocusTrap } from "../../accessibility/useModalFocusTrap";

export function ConnectivityDialog({
  station,
  driverRevisionId,
  onClose,
}: {
  station: DesktopStationSummary;
  driverRevisionId: string;
  onClose: () => void;
}) {
  const store = useDesktopStore();
  const { connectivity } = useDesktopState();
  const [checked, setChecked] = useState(false);

  useEffect(() => {
    void store.loadConnectivityReview(station, driverRevisionId);
    return () => store.clearConnectivity();
  }, [store, station.stationId, station.stationRevisionId, driverRevisionId]);

  const review = connectivity.stationId === station.stationId && connectivity.driverRevisionId === driverRevisionId
    ? connectivity.review : null;
  const evidence = connectivity.stationId === station.stationId && connectivity.driverRevisionId === driverRevisionId
    ? connectivity.evidence : null;
  const visaReview = review?.schemaVersion === "qdevbot.station-connectivity-review/1" ? review : null;
  const parameterReview = review?.schemaVersion === "qdevbot.station-connectivity-review/2" ? review : null;
  const close = () => {
    store.clearConnectivity();
    onClose();
  };
  const modal = useModalFocusTrap<HTMLDivElement>(close);

  return (
    <div className="qdb-dialog-backdrop" role="presentation">
      <div ref={modal.dialogRef} onKeyDown={modal.onKeyDown} className="qdb-dialog qdb-dialog--wide" role="dialog" aria-modal="true" aria-label={`Read-only connectivity for ${station.name}`} data-testid="connectivity-dialog">
        <h3>Read-only connectivity — {station.name}</h3>
        <p className="qdb-panel-note" data-testid="connectivity-honesty">
          This is a separate live device operation. Review the exact instrument and read before continuing. QDevBot
          does not request settings, reset, or network-scan operations from this dialog.
        </p>

        {connectivity.error && (
          <div className="qdb-agent-error" role="alert" data-testid="connectivity-error">
            <span>{connectivity.error}</span>
            <button className="qdb-button" onClick={() => void store.loadConnectivityReview(station, driverRevisionId)} data-testid="connectivity-reload">
              Review again
            </button>
          </div>
        )}

        {!review && !connectivity.error && <p className="qdb-home-hint">Reviewing exact Station and driver authority…</p>}

        {!review && (
          <div className="qdb-panel-actions">
            <button className="qdb-button" onClick={close} data-testid="connectivity-cancel">Cancel</button>
          </div>
        )}

        {review && !evidence && (
          <>
            <div className="qdb-review" data-testid="connectivity-review">
              <div className="qdb-inst-reading"><span className="qdb-inst-key">instruments</span><span>{review.operation.instrumentNames.join(", ")}</span></div>
              {visaReview && <>
                <div className="qdb-inst-reading"><span className="qdb-inst-key">resource</span><code>{visaReview.operation.resource.address}</code></div>
                <div className="qdb-inst-reading"><span className="qdb-inst-key">resource ID</span><code className="qdb-hash" data-testid="connectivity-resource-id">{visaReview.operation.resource.resourceId}</code></div>
                <div className="qdb-inst-reading"><span className="qdb-inst-key">query</span><code data-testid="connectivity-query">{visaReview.operation.query}</code></div>
              </>}
              {parameterReview && <>
                <div className="qdb-inst-reading"><span className="qdb-inst-key">transport</span><span>{parameterReview.operation.transport}</span></div>
                {parameterReview.operation.address && <div className="qdb-inst-reading"><span className="qdb-inst-key">address</span><code>{parameterReview.operation.address}{parameterReview.operation.port ? `:${parameterReview.operation.port}` : ""}</code></div>}
                <div className="qdb-inst-reading"><span className="qdb-inst-key">read parameter</span><code data-testid="connectivity-query">{parameterReview.operation.parameter.instrument}.{parameterReview.operation.parameter.path}</code></div>
              </>}
              <div className="qdb-inst-reading"><span className="qdb-inst-key">Station revision</span><code className="qdb-hash" data-testid="connectivity-station-revision">{review.authority.stationRevisionId}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">manifest</span><code className="qdb-hash" data-testid="connectivity-manifest">{review.authority.manifestSha256}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">runtime</span><code className="qdb-hash" data-testid="connectivity-runtime">{review.authority.runtimeFingerprintHash}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">driver revision</span><code className="qdb-hash" data-testid="connectivity-driver-revision">{review.authority.driverRevisionId}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">driver artifact</span><code className="qdb-hash" data-testid="connectivity-driver-source">{review.authority.artifactKind === "source" ? review.authority.sourceSha256 : review.authority.authoritySha256}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">expires</span><span>{review.expiresAt}</span></div>
              <ul className="qdb-badge-row" data-testid="connectivity-policy">
                <li className="qdb-tag qdb-tag--ok">read-only</li>
                <li className="qdb-tag">driver code: {review.policy.driverCodeExecuted ? "constructor, reviewed getter, and close run" : "not executed"}</li>
                <li className="qdb-tag">settings: not requested</li>
                <li className="qdb-tag">reset: not requested</li>
                <li className="qdb-tag">network scan: not requested</li>
              </ul>
            </div>
            <label className="qdb-dialog-check">
              <input type="checkbox" checked={checked} onChange={(event) => setChecked(event.target.checked)} data-testid="connectivity-check" />
              {visaReview
                ? <>Send exactly <code>*IDN?</code> once to this reviewed VISA resource.</>
                : <>Run this exact reviewed driver parameter getter once. The driver constructor, getter, and close/cleanup code will execute.</>}
            </label>
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--primary" disabled={!checked || connectivity.busy} onClick={() => void store.confirmConnectivity()} data-testid="connectivity-confirm">
                {connectivity.busy ? "Checking…" : "Run read-only connectivity check"}
              </button>
              <button className="qdb-button" onClick={close}>Cancel</button>
            </div>
          </>
        )}

        {evidence && (
          <div className="qdb-receipt" data-testid="connectivity-evidence">
            <h4 className="qdb-panel-title">Device reachable</h4>
            <div className="qdb-inst-reading"><span className="qdb-inst-key">{evidence.schemaVersion === "qdevbot.station-connectivity-evidence/1" ? "identity" : "value"}</span><span data-testid="connectivity-identity">{evidence.schemaVersion === "qdevbot.station-connectivity-evidence/1" ? evidence.identity : evidence.value}</span></div>
            <div className="qdb-inst-reading"><span className="qdb-inst-key">operationId</span><code>{evidence.operationId}</code></div>
            <div className="qdb-inst-reading"><span className="qdb-inst-key">checkedAt</span><span>{evidence.checkedAt}</span></div>
            <p className="qdb-panel-note">Driver code executed: {String(evidence.driverCodeExecuted)} · QDevBot requested no setting, reset, or network-scan operation.</p>
            <button className="qdb-button qdb-button--primary" onClick={close}>Close</button>
          </div>
        )}
      </div>
    </div>
  );
}
