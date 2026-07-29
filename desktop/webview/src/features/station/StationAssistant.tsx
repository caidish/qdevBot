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
    void store.wizardLoadRevisions();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (wizard.draft) setName(wizard.draft.name);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wizard.draft?.draftId]);

  const stepIndex = STEPS.findIndex((step) => step.id === wizard.step);
  const capabilityProgress = store.wizardCapabilityReviewProgress();
  const canContinue =
    (wizard.step === "draft" && Boolean(wizard.draft)) ||
    (wizard.step === "drivers" && wizard.attachments.length > 0) ||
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

      {wizard.error && (
        <p className="qdb-error-text" role="alert" data-testid="assistant-error">
          {wizard.error}
        </p>
      )}

      {wizard.step === "draft" && (
        <div data-testid="assistant-draft-step">
          <form
            className="qdb-form-row"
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

          {wizard.lastDraftId && wizard.draft?.draftId !== wizard.lastDraftId && (
            <div className="qdb-form-row" data-testid="assistant-resume-row">
              <span className="qdb-panel-text">
                Resume draft <code data-testid="assistant-last-draft-id">{wizard.lastDraftId}</code>?
              </span>
              <button
                className="qdb-button"
                onClick={() => void store.wizardLoadDraft(wizard.lastDraftId!)}
                disabled={wizard.loading}
                data-testid="assistant-resume"
              >
                {wizard.loading ? "Loading…" : "Resume draft"}
              </button>
            </div>
          )}
          <form
            className="qdb-form-row"
            onSubmit={(event) => {
              event.preventDefault();
              void store.wizardLoadDraft(resumeId);
            }}
          >
            <label className="qdb-field qdb-field--grow">
              <span>Resume by draft ID</span>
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
            disabled={!canContinue}
            onClick={() => store.wizardGoToStep(STEPS[stepIndex + 1]!.id)}
            data-testid="assistant-continue"
          >
            Continue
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
