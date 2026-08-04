import { useEffect, useState } from "react";
import {
  useDesktopState,
  useDesktopStore,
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

  const stepIndex = STEPS.findIndex((step) => step.id === wizard.step);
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
          {STEPS.map((step, index) => (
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
            {(wizard.importMigration?.instruments ?? wizard.draft.importSource.instruments).map((instrument) => (
              <li key={instrument.name}>
                <code>{instrument.name}</code> · expected driver <code>{instrument.driverType}</code>
                {"bindingStatus" in instrument
                  ? <> · <span className="qdb-tag">{String(instrument.bindingStatus)}</span></>
                  : null}
              </li>
            ))}
          </ul>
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
            Import or generate the exact driver sources below, review their capabilities, then create a new immutable
            Station revision with an audited safety provider. Importing alone never proves control readiness.
          </p>
        </section>
      )}
      {wizard.modelCandidateRestored && (
        <p className="qdb-panel-note" role="status" data-testid="assistant-model-candidate-restored">
          Restored the adapter-owned Station profile for this exact draft revision. Capability reviews count only
          after the adapter revalidates the exact model, runtime, driver source, and source review.
        </p>
      )}
      {wizard.candidateStale && wizard.draft && (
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
            onClick={() => store.wizardGoToStep(STEPS[stepIndex - 1]!.id)}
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
              const next = STEPS[stepIndex + 1]!.id;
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
