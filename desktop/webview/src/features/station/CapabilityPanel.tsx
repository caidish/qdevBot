import { useState } from "react";
import {
  useDesktopState,
  useDesktopStore,
  type StationCapabilityInventory,
} from "../../state/desktop-store";

function HashRow({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="qdb-inst-reading">
      <span className="qdb-inst-key">{label}</span>
      <code className="qdb-hash" data-testid={testId}>
        {value}
      </code>
    </div>
  );
}

/** True only for an observation the backend would allow a review of. */
function isCleanObservation(inventory: StationCapabilityInventory): boolean {
  return (
    inventory.observationStatus === "observed" &&
    inventory.truncation === null &&
    inventory.attempts.length === 0 &&
    !inventory.attemptsTruncated &&
    inventory.failureCode === undefined
  );
}

function InstrumentCapability({ instrumentName }: { instrumentName: string }) {
  const store = useDesktopStore();
  const { assistant } = useDesktopState();
  const wizard = assistant.wizard;
  const packageBinding = wizard.importMigration?.schemaVersion === "qdevbot.station-import-migration/2"
    ? wizard.importMigration.bindings.find((binding) => (
        binding.artifactKind === "installed-package" && binding.instrumentName === instrumentName &&
        Boolean(binding.capabilityInventoryId && binding.capabilityReviewId)
      ))
    : undefined;
  const packageEntry = wizard.installedPackageCapabilities[instrumentName];
  const entry = assistant.wizard.capabilities[instrumentName];
  const [checked, setChecked] = useState(false);
  const inventory = entry?.inventory ?? null;
  const review = entry?.review ?? null;

  if (packageBinding?.artifactKind === "installed-package" && packageBinding.capabilityInventoryId && packageBinding.capabilityReviewId) {
    return (
      <div className="qdb-review" data-testid={`capability-package-reviewed-${instrumentName}`}>
        <h5 className="qdb-panel-title">{instrumentName} — installed package parameters reviewed</h5>
        <ul className="qdb-badge-row" data-testid={`capability-package-honesty-${instrumentName}`}>
          <li className="qdb-tag qdb-tag--warn">runtimeVerified: false</li>
          <li className="qdb-tag qdb-tag--warn">complete: false</li>
          <li className="qdb-tag qdb-tag--warn">trustedInventoryCompletion: false</li>
        </ul>
        <p className="qdb-panel-note">
          This exact parameter review was completed during import. It records what the local package exposed in the
          restricted observation; it does not authorize hardware access or prove the driver safe.
        </p>
        <HashRow label="inventoryId" value={packageBinding.capabilityInventoryId} />
        <HashRow label="reviewId" value={packageBinding.capabilityReviewId} />
        <HashRow label="authoritySha256" value={packageBinding.authoritySha256} />
        {packageEntry?.review && (
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">allowedParameterPaths</span>
            <span>{packageEntry.review.allowedParameterPaths.join(", ") || "none"}</span>
          </div>
        )}
      </div>
    );
  }

  if (review && inventory) {
    return (
      <div className="qdb-review" data-testid={`capability-reviewed-${instrumentName}`}>
        <h5 className="qdb-panel-title">{instrumentName} — capability review recorded</h5>
        <ul className="qdb-badge-row" data-testid={`capability-reviewed-honesty-${instrumentName}`}>
          <li className="qdb-tag qdb-tag--warn">observationStatus: {inventory.observationStatus}</li>
          <li className="qdb-tag qdb-tag--warn">runtimeVerified: {String(inventory.runtimeVerified)}</li>
          <li className="qdb-tag qdb-tag--warn">complete: {String(inventory.complete)}</li>
          <li className="qdb-tag qdb-tag--warn">trustedInventoryCompletion: {String(inventory.trustedInventoryCompletion)}</li>
        </ul>
        <p className="qdb-panel-note">
          This is an exact persisted human review of an untrusted observation. It is not runtime verification,
          authenticated inventory completion, or driver execution authorization.
        </p>
        <HashRow label="reviewId" value={review.reviewId} testId={`capability-review-id-${instrumentName}`} />
        <HashRow
          label="reviewedParameterPathsSha256"
          value={review.reviewedParameterPathsSha256}
          testId={`capability-reviewed-sha-${instrumentName}`}
        />
        <HashRow label="confirmedAt" value={review.confirmedAt} testId={`capability-confirmed-at-${instrumentName}`} />
        <div className="qdb-inst-reading">
          <span className="qdb-inst-key">allowedParameterPaths</span>
          <span data-testid={`capability-allowed-${instrumentName}`}>
            {review.allowedParameterPaths.join(", ") || "none"}
          </span>
        </div>
      </div>
    );
  }

  if (!inventory) {
    return (
      <div className="qdb-panel-actions">
        {entry?.error && (
          <p className="qdb-error-text" role="alert" data-testid={`capability-error-${instrumentName}`}>
            {entry.error}
          </p>
        )}
        <button
          className="qdb-button"
          onClick={() => void store.wizardInspectCapability(instrumentName)}
          disabled={entry?.inspecting}
          data-testid={`capability-inspect-${instrumentName}`}
        >
          {entry?.inspecting ? "Inspecting…" : entry?.error ? "Re-inspect capabilities" : "Inspect capabilities"}
        </button>
      </div>
    );
  }

  const clean = isCleanObservation(inventory);
  return (
    <div className="qdb-review" data-testid={`capability-inventory-${instrumentName}`}>
      <h5 className="qdb-panel-title">
        {instrumentName} — observed parameter inventory ({inventory.observationStatus})
      </h5>
      <ul className="qdb-badge-row" data-testid={`capability-honesty-${instrumentName}`}>
        <li className="qdb-tag qdb-tag--warn">runtimeVerified: false</li>
        <li className="qdb-tag qdb-tag--warn">complete: false</li>
        <li className="qdb-tag qdb-tag--warn">trustedInventoryCompletion: false</li>
      </ul>
      <p className="qdb-panel-note" data-testid={`capability-honesty-note-${instrumentName}`}>
        A clean sandbox exit is not an authenticated inventory completion — trustedInventoryCompletion: false. This
        observation is untrusted input for your explicit review only; it is not a verified, safe, or ready capability
        set and it never authorizes driver execution.
      </p>
      <div className="qdb-inst-reading">
        <span className="qdb-inst-key">sandbox</span>
        <span data-testid={`capability-sandbox-${instrumentName}`}>
          {inventory.sandbox.providerId} · attested: {String(inventory.sandbox.attested)}
        </span>
      </div>
      <details className="qdb-advanced" data-testid={`capability-hashes-${instrumentName}`}>
        <summary>Hash bindings</summary>
        <HashRow label="inventoryId" value={inventory.inventoryId} testId={`capability-inventory-id-${instrumentName}`} />
        <HashRow label="driverRevisionId" value={inventory.driverRevisionId} />
        <HashRow label="sourceSha256" value={inventory.sourceSha256} />
        <HashRow label="reviewId" value={inventory.reviewId} />
        <HashRow label="runtimeFingerprintHash" value={inventory.runtimeFingerprintHash} />
        <HashRow label="structuredModelSha256" value={inventory.structuredModelSha256} />
        <HashRow label="structuredInstrumentSha256" value={inventory.structuredInstrumentSha256} />
      </details>

      {inventory.observationStatus === "failed" && (
        <div className="qdb-agent-error" role="alert" data-testid={`capability-failed-${instrumentName}`}>
          <span>
            Observation failed{inventory.failureCode ? ` (${inventory.failureCode})` : ""}
            {inventory.issues.length > 0 ? ` — ${inventory.issues.join("; ")}` : ""}. No review is possible; fix the
            driver and re-inspect.
          </span>
        </div>
      )}
      {inventory.attempts.length > 0 && (
        <div className="qdb-agent-error" role="alert" data-testid={`capability-attempts-${instrumentName}`}>
          <span>
            External IO attempts observed — review is blocked:
            {inventory.attempts.map((attempt) => ` ${attempt.kind} (${attempt.operation})`).join("; ")}
          </span>
        </div>
      )}
      {inventory.truncation && (
        <p className="qdb-error-text" data-testid={`capability-truncation-${instrumentName}`}>
          Inventory truncated ({inventory.truncation}) — review is blocked.
        </p>
      )}
      {inventory.issues.length > 0 && inventory.observationStatus !== "failed" && (
        <p className="qdb-panel-note" data-testid={`capability-issues-${instrumentName}`}>
          Issues: {inventory.issues.join("; ")}
        </p>
      )}

      <table className="qdb-cap-table" data-testid={`capability-parameters-${instrumentName}`}>
        <thead>
          <tr>
            <th>path</th>
            <th>kind</th>
            <th>label</th>
            <th>unit</th>
            <th>get</th>
            <th>set</th>
            <th>validator</th>
          </tr>
        </thead>
        <tbody>
          {inventory.parameters.map((parameter) => (
            <tr key={parameter.path} data-testid={`capability-param-${instrumentName}-${parameter.path}`}>
              <td>
                <code>{parameter.path}</code>
              </td>
              <td>{parameter.kind}</td>
              <td>{parameter.label ?? "—"}</td>
              <td>{parameter.unit ?? "—"}</td>
              <td>{String(parameter.gettable)}</td>
              <td>{String(parameter.settable)}</td>
              <td>
                {parameter.validator
                  ? `${parameter.validator.kind}${parameter.validator.min !== undefined ? ` ${parameter.validator.min}` : ""}${parameter.validator.max !== undefined ? `…${parameter.validator.max}` : ""}`
                  : "—"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {inventory.submodules.length > 0 && (
        <div className="qdb-inst-reading">
          <span className="qdb-inst-key">submodules</span>
          <span>{inventory.submodules.map((submodule) => `${submodule.path} (${submodule.kind})`).join(", ")}</span>
        </div>
      )}
      <div className="qdb-inst-reading">
        <span className="qdb-inst-key">suggestedParameterPaths</span>
        <span data-testid={`capability-suggested-${instrumentName}`}>
          {inventory.suggestedParameterPaths.join(", ") || "none"}
        </span>
      </div>

      {inventory.observationStatus !== "failed" && (
        <>
          <label className="qdb-dialog-check">
            <input
              type="checkbox"
              checked={checked}
              onChange={(event) => setChecked(event.target.checked)}
              data-testid={`capability-check-${instrumentName}`}
            />
            I reviewed the exact parameter list above.
          </label>
          <div className="qdb-panel-actions">
            <button
              className="qdb-button qdb-button--primary"
              disabled={!checked || !clean || entry?.confirming}
              onClick={() => void store.wizardConfirmCapabilityReview(instrumentName)}
              data-testid={`capability-confirm-${instrumentName}`}
            >
              {entry?.confirming ? "Confirming…" : "Confirm capability review"}
            </button>
            {!clean && (
              <span className="qdb-panel-note" data-testid={`capability-unclean-${instrumentName}`}>
                Only a clean observation can be reviewed.
              </span>
            )}
          </div>
        </>
      )}
      {entry?.error && (
        <p className="qdb-error-text" role="alert" data-testid={`capability-error-${instrumentName}`}>
          {entry.error}
        </p>
      )}
    </div>
  );
}

/**
 * Capability step: sandboxed per-instrument observation → explicit human
 * review of the exact suggested parameter list. Preview stays gated until
 * every model instrument has a confirmed review. A review here is a static
 * trust input for the preview binding — never a runtime verification, never
 * an execution authorization.
 */
export function CapabilityPanel() {
  const store = useDesktopStore();
  const { assistant } = useDesktopState();
  const wizard = assistant.wizard;
  const progress = store.wizardCapabilityReviewProgress();
  const packageReviewedNames = new Set(
    wizard.importMigration?.schemaVersion === "qdevbot.station-import-migration/2"
      ? wizard.importMigration.bindings
          .filter((binding) => binding.artifactKind === "installed-package" && Boolean(binding.capabilityReviewId))
          .map((binding) => binding.instrumentName)
      : [],
  );
  const anyEntry = wizard.model.instruments.some(
    (instrument) => wizard.capabilities[instrument.name] || packageReviewedNames.has(instrument.name),
  );

  return (
    <div data-testid="capability-panel">
      <h4 className="qdb-panel-title">Capability review</h4>
      <p className="qdb-panel-note" data-testid="capability-progress">
        {progress.reviewed} of {progress.total} instruments reviewed — the preview unlocks when every instrument has
        an explicit capability review.
      </p>
      {wizard.capabilityRecovery.loading && (
        <p className="qdb-home-hint" role="status" data-testid="capability-recovery-loading">
          Recovering exact durable reviews for this draft revision, model, driver source, and runtime…
        </p>
      )}
      {!wizard.capabilityRecovery.loading && wizard.capabilityRecovery.recovered > 0 && (
        <p className="qdb-panel-note" role="status" data-testid="capability-recovery-success">
          Recovered {wizard.capabilityRecovery.recovered} exact durable review{wizard.capabilityRecovery.recovered === 1 ? "" : "s"}; honesty flags remain unchanged.
        </p>
      )}
      {!wizard.capabilityRecovery.loading && wizard.capabilityRecovery.error && (
        <div className="qdb-agent-error" role="alert" data-testid="capability-recovery-error">
          <span>{wizard.capabilityRecovery.error}</span>
          <button className="qdb-button" onClick={() => void store.wizardRestoreCapabilityReviews()}>
            Reconnect & recover exact reviews
          </button>
        </div>
      )}
      {!anyEntry && !wizard.capabilityRecovery.loading && !wizard.capabilityRecovery.attempted && (
        <p className="qdb-panel-note" data-testid="capability-unknown">
          Capability review state is not loaded for this model yet.
        </p>
      )}
      <ul className="qdb-station-list" data-testid="capability-instruments">
        {wizard.model.instruments.map((instrument) => {
          const reviewed = Boolean(wizard.capabilities[instrument.name]?.review) || packageReviewedNames.has(instrument.name);
          return (
            <li key={instrument.name} className="qdb-attachment" data-testid={`capability-instrument-${instrument.name}`}>
              <div className="qdb-station-row">
                <span className={`qdb-dot qdb-dot--${reviewed ? "ok" : "muted"}`} />
                <span className="qdb-station-name">{instrument.name}</span>
                <span className="qdb-tag" data-testid={`capability-status-${instrument.name}`}>
                  {reviewed ? "reviewed" : "review required"}
                </span>
              </div>
              <InstrumentCapability instrumentName={instrument.name} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
