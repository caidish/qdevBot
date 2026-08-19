import { useEffect, useState } from "react";
import {
  useDesktopState,
  useDesktopStore,
  type StationInstalledPackageCapabilityInventory,
  type StationAssistantWizardStep,
} from "../../state/desktop-store";
import { CapabilityPanel } from "./CapabilityPanel";
import { DriverAttachmentPanel } from "./DriverAttachmentPanel";
import { StationModelEditor } from "./StationModelEditor";
import { StationPreviewPanel } from "./StationPreviewPanel";

const STEPS: Array<{ id: StationAssistantWizardStep; label: string }> = [
  { id: "draft", label: "Draft" },
  { id: "drivers", label: "Drivers" },
  { id: "model", label: "Station model" },
  { id: "capability", label: "Capability" },
  { id: "preview", label: "Preview & commit" },
  { id: "done", label: "Receipt" },
];

const IMPORT_STEPS: Array<{ id: StationAssistantWizardStep; label: string }> = [
  { id: "drivers", label: "Driver source" },
  { id: "capability", label: "Parameters" },
  { id: "preview", label: "Safety & create" },
  { id: "done", label: "Ready" },
];

const IMPORT_BINDING_LABELS = {
  missing: "driver needed",
  "review-required": "source review needed",
  "capability-review-required": "parameter review needed",
  ambiguous: "more than one driver matches",
  "unsupported-package-driver": "package layout unsupported",
  bound: "driver ready",
} as const;

function ImportHashRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="qdb-inst-reading">
      <span className="qdb-inst-key">{label}</span>
      <code className="qdb-hash">{value}</code>
    </div>
  );
}

function InstalledPackageReviewCard() {
  const store = useDesktopStore();
  const { assistant } = useDesktopState();
  const pending = assistant.wizard.installedPackageReview;
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => setConfirmed(false), [pending?.review.reviewToken]);
  if (!pending) return null;
  const { authority } = pending.review;
  return (
    <div className="qdb-review" data-testid="installed-package-review">
      <h4 className="qdb-panel-title">Review the installed QCoDeS driver</h4>
      <p className="qdb-panel-note">
        QDevBot located the exact local package without importing the driver. Check that the package, version, module,
        class, and source preview are the ones your Station is meant to use.
      </p>
      <div className="qdb-inst-reading">
        <span className="qdb-inst-key">Station driver type</span>
        <code>{authority.importedDriverType}</code>
      </div>
      <div className="qdb-inst-reading">
        <span className="qdb-inst-key">Installed distribution</span>
        <span data-testid="installed-package-distribution">{authority.distribution} {authority.version}</span>
      </div>
      <div className="qdb-inst-reading">
        <span className="qdb-inst-key">Module and class</span>
        <code>{authority.moduleName}.{authority.className}</code>
      </div>
      <div className="qdb-inst-reading">
        <span className="qdb-inst-key">Module file</span>
        <code className="qdb-code-wrap">{authority.moduleRelativePath}</code>
      </div>
      <pre
        className="qdb-review-source"
        tabIndex={0}
        data-testid="installed-package-source-preview"
        aria-label="Installed driver source preview"
      >
        {pending.review.sourcePreview}
      </pre>
      {pending.review.sourcePreviewTruncated && (
        <p className="qdb-panel-note qdb-error-text" data-testid="installed-package-preview-truncated">
          The preview is truncated. Use the hashes and local package file for the complete source review.
        </p>
      )}
      <details className="qdb-advanced">
        <summary>Exact package and runtime bindings</summary>
        <ImportHashRow label="moduleSourceSha256" value={authority.moduleSourceSha256} />
        <ImportHashRow label="staticScanSha256" value={authority.staticScanSha256} />
        <ImportHashRow label="runtimeFingerprintHash" value={authority.runtimeFingerprintHash} />
        <ImportHashRow label="pythonExecutableSha256" value={authority.pythonExecutableSha256} />
        <ImportHashRow label="METADATA sha256" value={authority.packageArtifact.metadataSha256} />
        <ImportHashRow label="RECORD sha256" value={authority.packageArtifact.recordSha256} />
        <ImportHashRow label="installed files sha256" value={authority.packageArtifact.installedFilesSha256} />
      </details>
      <ul className="qdb-badge-row">
        <li className="qdb-tag">userDriverCodeExecuted: false</li>
        <li className="qdb-tag">recordVerified: true</li>
        <li className="qdb-tag">expires {pending.review.expiresAt}</li>
      </ul>
      <label className="qdb-dialog-check">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          data-testid="installed-package-review-check"
        />
        I reviewed this exact installed package, module, class, and source preview.
      </label>
      <div className="qdb-panel-actions">
        <button
          type="button"
          className="qdb-button qdb-button--primary"
          disabled={!confirmed || assistant.wizard.installedPackageAttaching}
          onClick={() => void store.wizardAttachInstalledPackage()}
          data-testid="installed-package-attach"
        >
          {assistant.wizard.installedPackageAttaching ? "Attaching…" : "Use this installed driver"}
        </button>
      </div>
    </div>
  );
}

// Single-line so textContent matches what is rendered; a template literal with
// newlines would keep them in textContent even though HTML collapses them.
const OBSERVED_PACKAGE_NOTE = "QDevBot instantiated this package driver in the restricted observation environment"
  + " with external I/O blocked. Review the observed parameter paths yourself. A clean exit does not prove hardware"
  + " safety or grant permission to run the driver during an experiment.";
const UNOBSERVED_PACKAGE_NOTE = "The restricted observation environment did not run this driver, so nothing below was"
  + " observed from it. Treat the absence of findings as absence of evidence, not as a safe result.";

function isCleanPackageObservation(inventory: StationInstalledPackageCapabilityInventory): boolean {
  return (
    inventory.observationStatus === "observed" && inventory.truncation === null && inventory.attempts.length === 0 &&
    !inventory.attemptsTruncated && inventory.failureCode === undefined
  );
}

function InstalledPackageCapabilityCard({ instrumentName }: { instrumentName: string }) {
  const store = useDesktopStore();
  const { assistant } = useDesktopState();
  const entry = assistant.wizard.installedPackageCapabilities[instrumentName];
  const [confirmed, setConfirmed] = useState(false);
  const inventory = entry?.inventory ?? null;

  useEffect(() => setConfirmed(false), [inventory?.inventoryId]);
  if (!inventory) {
    return (
      <div className="qdb-panel-actions">
        <button
          type="button"
          className="qdb-button"
          disabled={entry?.inspecting}
          onClick={() => void store.wizardInspectInstalledPackageCapability(instrumentName)}
          data-testid={`installed-package-capability-inspect-${instrumentName}`}
        >
          {entry?.inspecting ? "Inspecting in restricted mode…" : entry?.error ? "Inspect parameters again" : "Inspect driver parameters"}
        </button>
        {entry?.error && <span className="qdb-error-text" role="alert">{entry.error}</span>}
      </div>
    );
  }

  const clean = isCleanPackageObservation(inventory);
  return (
    <div className="qdb-review" data-testid={`installed-package-capability-${instrumentName}`}>
      <h4 className="qdb-panel-title">Review parameters for {instrumentName}</h4>
      {/* Report what the backend observed, never a fixed claim. When the
          restricted environment is unavailable the inventory comes back with
          instrumentInstantiated false and a failureCode, and asserting that
          candidate code ran would describe an observation that never happened.
          That is guaranteed on any platform without the sandbox. */}
      <ul className="qdb-badge-row" data-testid={`installed-package-capability-honesty-${instrumentName}`}>
        <li className="qdb-tag qdb-tag--warn">{`candidatePackageCodeExecuted: ${inventory.instrumentInstantiated}`}</li>
        <li className="qdb-tag qdb-tag--warn">{`externalIoAllowed: ${inventory.externalIoAllowed}`}</li>
        <li className="qdb-tag qdb-tag--warn">{`runtimeVerified: ${inventory.runtimeVerified}`}</li>
        <li className="qdb-tag qdb-tag--warn">{`trustedInventoryCompletion: ${inventory.trustedInventoryCompletion}`}</li>
      </ul>
      <p className="qdb-panel-note">
        {inventory.instrumentInstantiated ? OBSERVED_PACKAGE_NOTE : UNOBSERVED_PACKAGE_NOTE}
      </p>
      <details className="qdb-advanced">
        <summary>Exact observation bindings</summary>
        <ImportHashRow label="inventoryId" value={inventory.inventoryId} />
        <ImportHashRow label="driverRevisionId" value={inventory.driverRevisionId} />
        <ImportHashRow label="authoritySha256" value={inventory.authoritySha256} />
        <ImportHashRow label="capabilityContextSha256" value={inventory.capabilityContextSha256} />
        <ImportHashRow label="structuredModelSha256" value={inventory.structuredModelSha256} />
      </details>
      {inventory.failureCode && (
        <p className="qdb-error-text" role="alert">Observation failed: {inventory.failureCode}</p>
      )}
      {inventory.attempts.length > 0 && (
        <p className="qdb-error-text" role="alert">
          External I/O attempts were blocked: {inventory.attempts.map((attempt) => `${attempt.kind} (${attempt.operation})`).join("; ")}
        </p>
      )}
      {inventory.truncation && (
        <p className="qdb-error-text" role="alert">Parameter output was truncated ({inventory.truncation}). Review is blocked.</p>
      )}
      {inventory.issues.length > 0 && <p className="qdb-panel-note">Issues: {inventory.issues.join("; ")}</p>}
      <table className="qdb-cap-table" data-testid={`installed-package-parameters-${instrumentName}`}>
        <thead>
          <tr><th>path</th><th>kind</th><th>label</th><th>unit</th><th>get</th><th>set</th><th>validator</th></tr>
        </thead>
        <tbody>
          {inventory.parameters.map((parameter) => (
            <tr key={parameter.path}>
              <td><code>{parameter.path}</code></td>
              <td>{parameter.kind}</td>
              <td>{parameter.label ?? "—"}</td>
              <td>{parameter.unit ?? "—"}</td>
              <td>{String(parameter.gettable)}</td>
              <td>{String(parameter.settable)}</td>
              <td>{parameter.validator ? `${parameter.validator.kind}${parameter.validator.min !== undefined ? ` ${parameter.validator.min}` : ""}${parameter.validator.max !== undefined ? `…${parameter.validator.max}` : ""}` : "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="qdb-inst-reading">
        <span className="qdb-inst-key">Suggested parameter paths</span>
        <span>{inventory.suggestedParameterPaths.join(", ") || "none"}</span>
      </div>
      <label className="qdb-dialog-check">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          data-testid={`installed-package-capability-check-${instrumentName}`}
        />
        I reviewed the exact parameter list above.
      </label>
      <div className="qdb-panel-actions">
        <button
          type="button"
          className="qdb-button qdb-button--primary"
          disabled={!confirmed || !clean || entry?.confirming}
          onClick={() => void store.wizardConfirmInstalledPackageCapability(instrumentName)}
          data-testid={`installed-package-capability-confirm-${instrumentName}`}
        >
          {entry?.confirming ? "Confirming…" : "Confirm parameter review"}
        </button>
        {!clean && <span className="qdb-panel-note">Fix the failed or incomplete observation, then inspect again.</span>}
      </div>
    </div>
  );
}

/**
 * Station Driver Assistant wizard. Multi-driver attachments → per-attachment
 * review → structured model → preview (validation token) → immutable revision
 * commit → optional promotion into the Station Library. All transport calls
 * live in the store; this shell only gates step transitions.
 */
export function StationAssistant({ onExit }: { onExit?: () => void }) {
  const store = useDesktopStore();
  const { assistant } = useDesktopState();
  const wizard = assistant.wizard;
  const [name, setName] = useState(wizard.draft?.name ?? "");
  const [resumeId, setResumeId] = useState("");

  useEffect(() => {
    void Promise.all([store.wizardListDrafts(), store.wizardLoadRevisions()]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (wizard.draft) setName(wizard.draft.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wizard.draft?.draftId]);

  const steps = wizard.draft?.importSource ? IMPORT_STEPS : STEPS;
  const stepIndex = steps.findIndex((step) => step.id === wizard.step);
  const capabilityProgress = store.wizardCapabilityReviewProgress();
  const importedMigrationReady = wizard.importMigration?.status === "ready" && Boolean(wizard.importMigration.model);
  const canContinue =
    (wizard.step === "draft" && Boolean(wizard.draft)) ||
    (wizard.step === "drivers" && (wizard.draft?.importSource ? importedMigrationReady : wizard.attachments.length > 0)) ||
    (wizard.step === "model" && wizard.model.instruments.length > 0) ||
    (wizard.step === "capability" && capabilityProgress.reviewed === capabilityProgress.total && capabilityProgress.total > 0);

  return (
    <section className="qdb-panel-subform qdb-assistant" data-testid="station-assistant" aria-label="Station Driver Assistant">
      <div className="qdb-assistant-head">
        <h3 className="qdb-panel-title">Station Driver Assistant</h3>
        {onExit && (
          <button className="qdb-button" onClick={onExit} data-testid="assistant-exit">
            Back to Stations
          </button>
        )}
      </div>

      <nav aria-label="Station Assistant steps">
        <ol className="qdb-steps">
          {steps.map((step, index) => (
            <li key={step.id}>
              <button
                type="button"
                className={`qdb-step${index === stepIndex ? " qdb-step--current" : ""}`}
                aria-current={index === stepIndex ? "step" : undefined}
                aria-label={`Step ${index + 1}: ${step.label}`}
                disabled={index >= stepIndex}
                onClick={() => store.wizardGoToStep(step.id)}
                data-testid={`assistant-step-${step.id}`}
              >
                {index + 1}. {step.label}
              </button>
            </li>
          ))}
        </ol>
      </nav>

      {wizard.draft && (
        <p className="qdb-panel-note" data-testid="assistant-draft-identity">
          Draft “{wizard.draft.name}” · id <code>{wizard.draft.draftId}</code> · revision {wizard.draft.revision}
        </p>
      )}
      {wizard.draft?.importSource && (
        <section className="qdb-import-source" data-testid="assistant-import-source" aria-label="Imported Station source">
          <strong>Imported Station inventory</strong>
          <p className="qdb-panel-note">
            This draft is bound to Library Station <code>{wizard.draft.importSource.stationId}</code> at profile hash{" "}
            <code>{wizard.draft.importSource.stationProfileSha256}</code>. The original Station remains read-only and
            cannot control hardware while setup is incomplete.
          </p>
          <ul className="qdb-compact-list">
            {(wizard.importMigration?.instruments ?? wizard.draft.importSource.instruments).map((instrument) => {
              const status = wizard.importMigration?.instruments.find((candidate) => candidate.name === instrument.name)?.bindingStatus;
              const allDriversAttached = wizard.importMigration?.instruments.every((candidate) =>
                ["bound", "capability-review-required"].includes(candidate.bindingStatus),
              ) ?? false;
              return (
                <li key={instrument.name} data-testid={`imported-instrument-${instrument.name}`}>
                  <code>{instrument.name}</code> · expected driver <code>{instrument.driverType}</code>
                  {status && (
                    <> · <span className="qdb-tag" title={status} data-testid={`imported-binding-status-${instrument.name}`}>
                      {IMPORT_BINDING_LABELS[status]}
                    </span></>
                  )}
                  {status === "missing" && (
                    <div className="qdb-panel-actions">
                      <button
                        type="button"
                        className="qdb-button"
                        onClick={() => void store.wizardReviewInstalledPackage(instrument.driverType)}
                        disabled={Boolean(wizard.installedPackageReviewingType || wizard.installedPackageAttaching)}
                        data-testid={`installed-package-review-open-${instrument.name}`}
                      >
                        {wizard.installedPackageReviewingType === instrument.driverType
                          ? "Checking installed package…"
                          : "Use locally installed package"}
                      </button>
                      <span className="qdb-panel-note">If this is your own driver file, import its source in the Drivers section below.</span>
                    </div>
                  )}
                  {status === "capability-review-required" && allDriversAttached && (
                    <InstalledPackageCapabilityCard instrumentName={instrument.name} />
                  )}
                  {status === "capability-review-required" && !allDriversAttached && (
                    <p className="qdb-panel-note">Attach the remaining Station drivers before reviewing parameters.</p>
                  )}
                </li>
              );
            })}
          </ul>
          <InstalledPackageReviewCard />
          {wizard.installedPackageError && (
            <p className="qdb-error-text" role="alert" data-testid="installed-package-error">
              {wizard.installedPackageError}
            </p>
          )}
          {wizard.importMigrationLoading ? (
            <p className="qdb-panel-note" role="status">Revalidating the imported profile and driver bindings…</p>
          ) : wizard.importMigration ? (
            <>
              <p className="qdb-panel-note" data-testid="assistant-import-migration-status">
                Migration status: <strong>{wizard.importMigration.status}</strong> · authority <code>{wizard.importMigration.migrationSha256.slice(0, 12)}</code>
              </p>
              {wizard.importMigration.issues.length > 0 && (
                <ul className="qdb-compact-list" data-testid="assistant-import-migration-issues">
                  {wizard.importMigration.issues.map((issue) => (
                    <li key={`${issue.code}:${issue.path}`} className={issue.severity === "error" ? "qdb-error-text" : undefined}>
                      <code>{issue.code}</code> · {issue.message}
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : null}
          <button
            type="button"
            className="qdb-button"
            onClick={() => void store.wizardRefreshImportMigration()}
            disabled={wizard.importMigrationLoading || wizard.importMigrationApplying}
            data-testid="assistant-import-migration-refresh"
          >
            {wizard.importMigrationLoading ? "Checking…" : "Recheck imported profile"}
          </button>
          <p className="qdb-panel-note">
            For a driver installed by QCoDeS, review the exact local package above. For a lab-owned driver, import its
            exact source below. Both paths still require a parameter review and a new immutable Station revision;
            importing alone never proves control readiness.
          </p>
        </section>
      )}
      {wizard.modelCandidateRestored && (
        <p className="qdb-panel-note" role="status" data-testid="assistant-model-candidate-restored">
          Restored the adapter-owned Station profile for this exact draft revision. Capability reviews count only
          after the adapter revalidates the exact model, runtime, driver source, and source review.
        </p>
      )}
      {wizard.candidateStale && wizard.draft && !wizard.preview && (
        <p className="qdb-panel-note" role="status" data-testid="assistant-candidate-stale">
          The Station profile has unsaved edits or belongs to an older driver-graph revision. Save it before
          capability review; the previous profile cannot be previewed or committed.
        </p>
      )}

      {wizard.error && (
        <p className="qdb-error-text" role="alert" data-testid="assistant-error">
          {wizard.error}
        </p>
      )}

      {wizard.step === "draft" && (
        <div data-testid="assistant-draft-step">
          {wizard.draft && (
            <div className="qdb-panel-actions">
              <button className="qdb-button" type="button" onClick={() => store.wizardReset()} data-testid="assistant-reset">
                Start a new draft
              </button>
              <span className="qdb-panel-note">The current draft stays in the list and can be resumed later.</span>
            </div>
          )}
          <section className="qdb-assistant-drafts" aria-labelledby="assistant-drafts-heading">
            <div className="qdb-assistant-section-head">
              <div>
                <h4 className="qdb-panel-title" id="assistant-drafts-heading">Durable drafts</h4>
                <p className="qdb-panel-note">Discovered from this adapter — browser preferences are not the source of truth.</p>
              </div>
              <button
                type="button"
                className="qdb-button"
                onClick={() => void store.wizardListDrafts()}
                disabled={wizard.draftsLoading}
                data-testid="assistant-drafts-refresh"
              >
                {wizard.draftsLoading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
            {wizard.draftsError ? (
              <div className="qdb-agent-error" role="alert" data-testid="assistant-drafts-error">
                <span>{wizard.draftsError}</span>
                <button className="qdb-button" onClick={() => void store.wizardListDrafts()}>Reconnect & retry</button>
              </div>
            ) : wizard.draftsLoading && wizard.drafts.length === 0 ? (
              <p className="qdb-home-hint" role="status" data-testid="assistant-drafts-loading">Discovering durable drafts…</p>
            ) : wizard.drafts.length === 0 ? (
              <p className="qdb-home-hint" data-testid="assistant-drafts-empty">No durable drafts on this adapter. Create one below.</p>
            ) : (
              <ul className="qdb-draft-list" data-testid="assistant-drafts-list">
                {wizard.drafts.map((draft) => {
                  const active = wizard.draft?.draftId === draft.draftId;
                  return (
                    <li key={draft.draftId}>
                      <button
                        type="button"
                        className={`qdb-draft-card${active ? " qdb-draft-card--active" : ""}`}
                        aria-current={active ? "true" : undefined}
                        onClick={() => void store.wizardLoadDraft(draft.draftId)}
                        disabled={wizard.loading || active}
                        data-testid={`assistant-draft-${draft.draftId}`}
                      >
                        <span className="qdb-draft-card-main">
                          <strong>{draft.name}</strong>
                          <code>{draft.draftId}</code>
                        </span>
                        <span className="qdb-draft-card-meta">
                          revision {draft.revision} · {draft.driverAttachments.length} driver{draft.driverAttachments.length === 1 ? "" : "s"} · updated {draft.updatedAt.slice(0, 16).replace("T", " ")}
                        </span>
                        <span className="qdb-tag">{active ? "open" : "Resume"}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {wizard.lastDraftId && !wizard.drafts.some((draft) => draft.draftId === wizard.lastDraftId) && (
              <p className="qdb-panel-note" data-testid="assistant-local-draft-hint">
                Local fallback hint: <code>{wizard.lastDraftId}</code>. It was not returned by durable discovery; load it only if you expect this adapter to know it.
              </p>
            )}
          </section>

          <form
            className="qdb-form-row"
            data-testid="assistant-create-form"
            onSubmit={(event) => {
              event.preventDefault();
              void store.wizardStart(name);
            }}
          >
            <label className="qdb-field qdb-field--grow">
              <span>Station name</span>
              <input
                className="qdb-input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="My lab Station"
                aria-label="Station draft name"
                data-testid="assistant-name"
              />
            </label>
            <button
              className="qdb-button qdb-button--primary"
              type="submit"
              disabled={wizard.saving || !name.trim()}
              data-testid="assistant-create-draft"
            >
              {wizard.saving ? "Saving…" : wizard.draft ? "Rename draft" : "Create draft"}
            </button>
          </form>
          <p className="qdb-panel-note">
            Drafts persist on the adapter. Every mutation carries the draft revision; if the draft changed elsewhere,
            the Assistant reloads the latest instead of overwriting it.
          </p>

          <details className="qdb-advanced">
            <summary>Advanced: resume by exact draft ID</summary>
            <form
              className="qdb-form-row"
              data-testid="assistant-resume-form"
              onSubmit={(event) => {
                event.preventDefault();
                void store.wizardLoadDraft(resumeId);
              }}
            >
              <label className="qdb-field qdb-field--grow">
                <span>Draft ID</span>
                <input
                  className="qdb-input"
                  value={resumeId}
                  onChange={(event) => setResumeId(event.target.value)}
                  placeholder="e.g. 3f8a…-…"
                  aria-label="Draft ID to resume"
                  data-testid="assistant-resume-input"
                />
              </label>
              <button className="qdb-button" type="submit" disabled={wizard.loading || !resumeId.trim()} data-testid="assistant-resume-manual">
                Load draft
              </button>
            </form>
          </details>

          <div className="qdb-assistant-revisions" data-testid="revision-list">
            <h4 className="qdb-panel-title">Committed revisions on this adapter</h4>
            {wizard.revisionsLoading ? (
              <p className="qdb-home-hint">Loading revisions…</p>
            ) : wizard.revisions.length === 0 ? (
              <p className="qdb-home-hint" data-testid="revision-list-empty">
                No committed revisions yet. Finish the wizard to commit one.
              </p>
            ) : (
              <>
              <ul className="qdb-station-list">
                {wizard.revisions.map((revision) => (
                  <li key={revision.stationRevisionId} className="qdb-station-row" data-testid={`revision-${revision.stationRevisionId.slice(0, 12)}`}>
                    <span className="qdb-station-name">{revision.name}</span>
                    <code title="Station revision ID">{revision.stationRevisionId.slice(0, 12)}</code>
                    <span className="qdb-tag">{revision.controlReadiness}</span>
                    <span className="qdb-station-health">{revision.createdAt.slice(0, 10)}</span>
                  </li>
                ))}
              </ul>
              <p className="qdb-panel-note">
                Committed revisions are recorded by the adapter and rediscovered after restart — no browser state is
                required to find them again.
              </p>
              </>
            )}
          </div>
        </div>
      )}

      {wizard.step === "drivers" && <DriverAttachmentPanel />}
      {wizard.step === "model" && <StationModelEditor />}
      {wizard.step === "capability" && <CapabilityPanel />}
      {(wizard.step === "preview" || wizard.step === "done") && <StationPreviewPanel />}

      <div className="qdb-panel-actions">
        {stepIndex > 0 && wizard.step !== "done" && (
          <button
            className="qdb-button"
            onClick={() => store.wizardGoToStep(steps[stepIndex - 1]!.id)}
            data-testid="assistant-back"
          >
            Back
          </button>
        )}
        {wizard.step !== "preview" && wizard.step !== "done" && (
          <button
            className="qdb-button qdb-button--primary"
            disabled={!canContinue || wizard.candidateSaving || wizard.importMigrationApplying}
            onClick={() => {
              const next = steps[stepIndex + 1]!.id;
              if (wizard.step === "model") {
                void store.wizardSaveCandidate().then((saved) => {
                  if (saved) store.wizardGoToStep(next);
                });
                return;
              }
              if (wizard.step === "drivers" && wizard.draft?.importSource) {
                void store.wizardApplyImportMigration().then((applied) => {
                  if (applied) store.wizardGoToStep(next);
                });
                return;
              }
              store.wizardGoToStep(next);
            }}
            data-testid="assistant-continue"
          >
            {wizard.step === "drivers" && wizard.draft?.importSource
              ? wizard.importMigrationApplying ? "Preparing imported profile…" : "Prepare imported profile"
              : wizard.step === "model" && wizard.candidateSaving ? "Saving profile…" : "Continue"}
          </button>
        )}
        {wizard.step === "done" && (
          <button className="qdb-button" onClick={() => store.wizardReset()} data-testid="assistant-reset">
            Start a new draft
          </button>
        )}
      </div>
    </section>
  );
}
