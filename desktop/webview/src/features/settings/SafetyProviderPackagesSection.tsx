import { useEffect, useRef, useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

function shortHash(value: string): string {
  return `${value.slice(0, 12)}…`;
}

export function SafetyProviderPackagesSection() {
  const store = useDesktopStore();
  const { safetyProviderPackages } = useDesktopState();
  const [sourcePath, setSourcePath] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [picking, setPicking] = useState(false);
  const [clock, setClock] = useState(() => Date.now());
  const pickerSequence = useRef(0);

  useEffect(() => {
    void store.loadSafetyProviderPackages();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const review = safetyProviderPackages.review;
  const reviewExpiresAt = review ? Date.parse(review.expiresAt) : Number.POSITIVE_INFINITY;
  const reviewExpired = reviewExpiresAt <= clock;

  useEffect(() => {
    if (!review || reviewExpired) return;
    const timer = window.setTimeout(
      () => setClock(Date.now()),
      Math.max(0, reviewExpiresAt - Date.now()) + 1,
    );
    return () => window.clearTimeout(timer);
  }, [review, reviewExpired, reviewExpiresAt]);

  return (
    <section className="qdb-settings-section" data-testid="settings-safety-providers">
      <h2>Reviewed safety providers</h2>
      <p className="qdb-settings-hint">
        Install a locally reviewed Station safety provider. Review reads and hashes the package without executing its
        source; control remains blocked if the installed package later changes.
      </p>
      <div className="qdb-settings-actions">
        <button
          className="qdb-button"
          type="button"
          disabled={safetyProviderPackages.loading || safetyProviderPackages.reviewing || safetyProviderPackages.installing}
          onClick={() => void store.loadSafetyProviderPackages(true)}
          data-testid="safety-provider-refresh"
        >
          {safetyProviderPackages.loading ? "Refreshing…" : "Refresh status"}
        </button>
      </div>

      {safetyProviderPackages.loading ? (
        <p className="qdb-settings-hint">Checking installed packages…</p>
      ) : safetyProviderPackages.packages.length === 0 ? (
        <p className="qdb-settings-hint" data-testid="safety-provider-empty">No reviewed safety provider installed.</p>
      ) : (
        <ul className="qdb-provider-list" data-testid="safety-provider-list">
          {safetyProviderPackages.packages.map((entry) => {
            const active = entry.valid && entry.activeResolvable;
            return (
              <li
                className="qdb-provider-row qdb-provider-row--wrap"
                key={`${entry.providerId}/${entry.providerRevision}`}
                data-testid={`safety-provider-${entry.providerId}-${entry.providerRevision}`}
              >
                <span className={`qdb-dot qdb-dot--${active ? "ok" : entry.valid ? "busy" : "danger"}`} />
                <span className="qdb-provider-name">{entry.providerId}</span>
                <code title={entry.providerRevision}>{shortHash(entry.providerRevision)}</code>
                <span className={`qdb-tag ${active ? "qdb-tag--ok" : entry.valid ? "qdb-tag--warn" : "qdb-tag--danger"}`}>
                  {active ? "available" : entry.valid ? "valid · inactive" : "invalid"}
                </span>
                <span className="qdb-provider-url" title={entry.packageRelativePath}>{entry.packageRelativePath}</span>
                {entry.issues.map((issue) => (
                  <span className="qdb-error-text qdb-provider-issue" key={issue}>{issue}</span>
                ))}
              </li>
            );
          })}
        </ul>
      )}

      <div className="qdb-panel-subform" data-testid="safety-provider-review-form">
        <label className="qdb-field">
          <span>Provider package directory</span>
          <input
            className="qdb-input"
            value={sourcePath}
            disabled={picking || safetyProviderPackages.reviewing || safetyProviderPackages.installing}
            onChange={(event) => {
              pickerSequence.current += 1;
              setSourcePath(event.target.value);
              setConfirmed(false);
              store.clearSafetyProviderPackageReview();
            }}
            placeholder="/Users/you/reviewed-provider"
            data-testid="safety-provider-source-path"
          />
        </label>
        <div className="qdb-settings-actions">
          <button
            className="qdb-button"
            type="button"
            disabled={picking || safetyProviderPackages.reviewing || safetyProviderPackages.installing}
            onClick={async () => {
              const sequence = (pickerSequence.current += 1);
              setPicking(true);
              const directory = await store.pickDirectory("Choose a reviewed safety provider package");
              if (sequence !== pickerSequence.current) return;
              setPicking(false);
              if (!directory) return;
              setSourcePath(directory);
              setConfirmed(false);
              store.clearSafetyProviderPackageReview();
            }}
            data-testid="safety-provider-browse"
          >
            {picking ? "Choosing…" : "Browse…"}
          </button>
          <button
            className="qdb-button qdb-button--primary"
            type="button"
            disabled={picking || !sourcePath.trim() || safetyProviderPackages.reviewing || safetyProviderPackages.installing}
            onClick={async () => {
              setConfirmed(false);
              await store.reviewSafetyProviderPackage(sourcePath);
            }}
            data-testid="safety-provider-review"
          >
            {safetyProviderPackages.reviewing ? "Reviewing…" : "Review package"}
          </button>
        </div>
      </div>

      {safetyProviderPackages.error && (
        <p className="qdb-error-text" role="alert" data-testid="safety-provider-error">
          {safetyProviderPackages.error}
        </p>
      )}

      {review && (
        <div className="qdb-panel-subform qdb-safety-provider-review" data-testid="safety-provider-review-result">
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Provider</span>
            <strong>{review.providerId}</strong>
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Provenance</span>
            <code>{review.provenance}</code>
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Entrypoint</span>
            <code>{review.entrypoint}</code>
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Revision</span>
            <code className="qdb-code-wrap">{review.providerRevision}</code>
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Implementation hash</span>
            <code className="qdb-code-wrap">{review.implementationSha256}</code>
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Manifest hash</span>
            <code className="qdb-code-wrap">{review.source.manifestSha256}</code>
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Entrypoint hash</span>
            <code className="qdb-code-wrap">{review.source.entrypointSha256}</code>
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Canonical source</span>
            <code className="qdb-code-wrap">{review.source.packageRealPath}</code>
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Install target</span>
            <code className="qdb-code-wrap">{review.target.packageRelativePath}</code>
          </div>
          <p className={reviewExpired ? "qdb-error-text" : "qdb-settings-hint"}>
            {reviewExpired ? "This review expired. Review the package again before installing." : `Review expires ${new Date(review.expiresAt).toLocaleString()}.`}
          </p>
          <label className="qdb-field qdb-check-row">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
              data-testid="safety-provider-confirm"
            />
            <span>I checked this exact provider identity and hash. Install it without overwriting existing packages.</span>
          </label>
          <button
            className="qdb-button qdb-button--primary"
            type="button"
            disabled={!confirmed || reviewExpired || safetyProviderPackages.installing}
            onClick={() => void store.installSafetyProviderPackage()}
            data-testid="safety-provider-install"
          >
            {safetyProviderPackages.installing ? "Installing…" : "Install reviewed provider"}
          </button>
        </div>
      )}
      {safetyProviderPackages.installing && (
        <p className="qdb-settings-hint" data-testid="safety-provider-installing">Installing the exact reviewed package…</p>
      )}
    </section>
  );
}
