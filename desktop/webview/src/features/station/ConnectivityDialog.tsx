import { useEffect, useState } from "react";
import type { DesktopStationSummary } from "../../../../../src/desktop/contract";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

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
  const close = () => {
    store.clearConnectivity();
    onClose();
  };

  return (
    <div className="qdb-dialog-backdrop" role="presentation">
      <div className="qdb-dialog qdb-dialog--wide" role="dialog" aria-label={`Read-only connectivity for ${station.name}`} data-testid="connectivity-dialog">
        <h3>Read-only connectivity — {station.name}</h3>
        <p className="qdb-panel-note" data-testid="connectivity-honesty">
          This is a separate live device operation. QDevBot will not import the driver or send settings, reset, or
          network-scan commands. Only the exact reviewed VISA resource and the fixed <code>*IDN?</code> query are supported.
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
              <div className="qdb-inst-reading"><span className="qdb-inst-key">resource</span><code>{review.operation.resource.address}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">resource ID</span><code className="qdb-hash" data-testid="connectivity-resource-id">{review.operation.resource.resourceId}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">query</span><code data-testid="connectivity-query">{review.operation.query}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">Station revision</span><code className="qdb-hash" data-testid="connectivity-station-revision">{review.authority.stationRevisionId}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">manifest</span><code className="qdb-hash" data-testid="connectivity-manifest">{review.authority.manifestSha256}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">runtime</span><code className="qdb-hash" data-testid="connectivity-runtime">{review.authority.runtimeFingerprintHash}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">driver revision</span><code className="qdb-hash" data-testid="connectivity-driver-revision">{review.authority.driverRevisionId}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">driver source</span><code className="qdb-hash" data-testid="connectivity-driver-source">{review.authority.sourceSha256}</code></div>
              <div className="qdb-inst-reading"><span className="qdb-inst-key">expires</span><span>{review.expiresAt}</span></div>
              <ul className="qdb-badge-row" data-testid="connectivity-policy">
                <li className="qdb-tag qdb-tag--ok">read-only</li>
                <li className="qdb-tag">driver code: not executed</li>
                <li className="qdb-tag">settings: blocked</li>
                <li className="qdb-tag">reset: blocked</li>
                <li className="qdb-tag">network scan: blocked</li>
              </ul>
            </div>
            <label className="qdb-dialog-check">
              <input type="checkbox" checked={checked} onChange={(event) => setChecked(event.target.checked)} data-testid="connectivity-check" />
              Send exactly <code>*IDN?</code> once to this reviewed VISA resource.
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
            <div className="qdb-inst-reading"><span className="qdb-inst-key">identity</span><span data-testid="connectivity-identity">{evidence.identity}</span></div>
            <div className="qdb-inst-reading"><span className="qdb-inst-key">operationId</span><code>{evidence.operationId}</code></div>
            <div className="qdb-inst-reading"><span className="qdb-inst-key">checkedAt</span><span>{evidence.checkedAt}</span></div>
            <p className="qdb-panel-note">Driver code executed: false · settings/reset/network scan: false.</p>
            <button className="qdb-button qdb-button--primary" onClick={close}>Close</button>
          </div>
        )}
      </div>
    </div>
  );
}
