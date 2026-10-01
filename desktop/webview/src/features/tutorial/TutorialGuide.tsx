import { useEffect, useRef, useState } from "react";
import {
  controlRetirement,
  RETIRED_CONTROL_REASON,
  useDesktopState,
  useDesktopStore,
} from "../../state/desktop-store";

function DetailRow({ label, value, testId }: { label: string; value?: string; testId: string }) {
  if (!value) return null;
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
 * Tutorial journey guide. EVERY step renders from the authoritative journey
 * (tutorial.updated / desktop.state.get hydration) — the panel never advances
 * phases locally and never offers consent controls: the embedded JupyterLab
 * consent dialog is the only approval authority.
 */
export function TutorialGuide() {
  const store = useDesktopStore();
  const { tutorial, project, selection, runtime, tutorialAction, measurements, windows, viewBySession, safety } = useDesktopState();
  if (
    !tutorial ||
    !project ||
    project.projectId !== tutorial.projectId ||
    selection.experimentId !== tutorial.experimentId
  ) return null;

  const experiment = project.experiments.find((candidate) => candidate.experimentId === tutorial.experimentId);
  const journeySession = tutorial.sessionId
    ? experiment?.sessions.find((candidate) => candidate.sessionId === tutorial.sessionId)
    : undefined;
  const controlReady = Boolean(
    tutorial.sessionId &&
      runtime?.controlExperimentId === tutorial.experimentId &&
      runtime.controlSessionId === tutorial.sessionId &&
      runtime.instrMcp === "connected",
  );
  const sessionStopped = Boolean(
    tutorial.sessionId &&
      journeySession &&
      journeySession.status !== "running" &&
      tutorial.phase !== "completed" &&
      tutorial.phase !== "failed",
  );
  // S12 applies to the Tutorial too: after a corrected-Station recovery its old
  // control Session is never resumed or recovered.
  const controlRetired = Boolean(controlRetirement(safety, tutorial.experimentId));
  const progress = tutorial.measurementId ? measurements[tutorial.measurementId]?.progress : undefined;
  const tutorialTurnActive = tutorial.sessionId
    ? viewBySession[tutorial.sessionId]?.turnActive === true
    : false;

  return (
    <section className="qdb-panel qdb-tutorial" aria-label="Tutorial guide" data-testid="tutorial-guide">
      <h3 className="qdb-panel-title">Tutorial — {tutorial.phase}</h3>
      <p className="qdb-panel-text" data-testid="tutorial-phase">
        <PhaseCopy
          phase={tutorial.phase}
          controlReady={controlReady}
          progress={progress ? `${progress.completed}/${progress.total} ${progress.unit ?? ""}`.trim() : null}
          failure={tutorial.failure}
        />
      </p>

      {tutorialAction.error && (
        <p className="qdb-error-text" role="alert" data-testid="tutorial-error">
          {tutorialAction.error}
        </p>
      )}
      {controlRetired && (
        <p className="qdb-panel-note" role="status" data-testid="tutorial-control-retired">
          The Tutorial Session cannot be resumed. {RETIRED_CONTROL_REASON}
        </p>
      )}

      <div className="qdb-panel-actions">
        {tutorial.phase === "created" && experiment && (
          <button
            className="qdb-button qdb-button--primary"
            onClick={() => void store.startExperiment(experiment, "control")}
            data-testid="tutorial-start-control"
          >
            Start control Session
          </button>
        )}
        {tutorial.phase === "control-ready" && (
          <button
            className="qdb-button qdb-button--primary"
            onClick={() => void store.tutorialSendPrompt()}
            disabled={!controlReady || tutorialAction.busy}
            title={controlReady ? undefined : "The Tutorial control Session is not connected yet"}
            data-testid="tutorial-send-prompt"
          >
            {tutorialAction.busy ? "Sending…" : "Send the guided prompt"}
          </button>
        )}
        {tutorial.phase === "plan-observed" && controlReady && !tutorialTurnActive && (
          <button
            className="qdb-button qdb-button--primary"
            onClick={() => void store.tutorialSendPrompt()}
            disabled={tutorialAction.busy}
            data-testid="tutorial-continue-prompt"
          >
            {tutorialAction.busy ? "Continuing…" : "Continue guided run"}
          </button>
        )}
        {sessionStopped && !controlRetired && experiment && journeySession && (
          <button
            className="qdb-button qdb-button--primary"
            onClick={() => void store.resumeSession(experiment, journeySession)}
            data-testid="tutorial-resume"
          >
            Resume Tutorial Session
          </button>
        )}
        {tutorial.phase === "result-recorded" && (
          <>
            <button
              className="qdb-button"
              onClick={() => {
                if (!windows.dashboard.open) store.toggleWindow("dashboard");
              }}
              data-testid="tutorial-open-dashboard"
            >
              Open Dashboard
            </button>
            <button className="qdb-button" onClick={() => store.setNotebookTab("audit")} data-testid="tutorial-open-audit">
              Open Data &amp; Audit
            </button>
            <button
              className="qdb-button"
              onClick={() => store.setNotebookTab("notebook")}
              data-testid="tutorial-open-notebook"
            >
              Open Notebook
            </button>
            <button
              className="qdb-button qdb-button--primary"
              onClick={() => void store.tutorialDemonstrateRecovery()}
              disabled={tutorialAction.busy}
              data-testid="tutorial-demonstrate"
            >
              {tutorialAction.busy ? "Demonstrating…" : "Demonstrate recovery"}
            </button>
          </>
        )}
        {tutorial.phase === "recovery-required" && !controlRetired && (
          <button
            className="qdb-button qdb-button--primary"
            onClick={() => void store.recoverRuntime()}
            data-testid="tutorial-recover"
          >
            Recover runtime
          </button>
        )}
        {tutorial.phase === "recovered" && (
          <button
            className="qdb-button qdb-button--primary"
            onClick={() => {
              if (!store.focusNativeStop()) void store.stopExperiment(tutorial.experimentId);
            }}
            data-testid="tutorial-stop"
          >
            Stop Experiment
          </button>
        )}
        {(tutorial.phase === "completed" || tutorial.phase === "failed") && (
          <>
            <button className="qdb-button qdb-button--primary" onClick={store.goHome} data-testid="tutorial-keep">
              Keep sample
            </button>
            <TutorialDeleteButton />
          </>
        )}
        {(tutorial.phase === "result-recorded" || tutorial.phase === "recovery-required" || tutorial.phase === "recovered") && (
          <TutorialDeleteButton />
        )}
      </div>

      <details className="qdb-advanced" data-testid="tutorial-details">
        <summary>Run evidence and identities</summary>
        <DetailRow label="tutorialId" value={tutorial.tutorialId} testId="tutorial-detail-tutorialId" />
        <DetailRow label="runId" value={tutorial.runId} testId="tutorial-detail-runId" />
        <DetailRow label="sessionId" value={tutorial.sessionId} testId="tutorial-detail-sessionId" />
        <DetailRow label="sessionLineage" value={tutorial.sessionLineage.join(" → ") || undefined} testId="tutorial-detail-lineage" />
        <DetailRow label="promptSha256" value={tutorial.promptSha256} testId="tutorial-detail-promptSha256" />
        <DetailRow label="planSha256" value={tutorial.planSha256} testId="tutorial-detail-planSha256" />
        <DetailRow label="approvalId" value={tutorial.approvalId} testId="tutorial-detail-approvalId" />
        <DetailRow label="approvalActionId" value={tutorial.approvalActionId} testId="tutorial-detail-approvalActionId" />
        <DetailRow label="approvalOperation" value={tutorial.approvalOperation} testId="tutorial-detail-approvalOperation" />
        <DetailRow label="approvalToolName" value={tutorial.approvalToolName} testId="tutorial-detail-approvalToolName" />
        <DetailRow label="approvalDetailsSha256" value={tutorial.approvalDetailsSha256} testId="tutorial-detail-approvalDetailsSha256" />
        <DetailRow label="expectedMeasurementId" value={tutorial.expectedMeasurementId} testId="tutorial-detail-measurementId" />
        <DetailRow label="expectedOutputPath" value={tutorial.expectedOutputPath} testId="tutorial-detail-outputPath" />
        {tutorial.output && (
          <>
            <DetailRow label="output.relativePath" value={tutorial.output.relativePath} testId="tutorial-detail-output-relative" />
            <DetailRow label="output.contentSha256" value={tutorial.output.contentSha256} testId="tutorial-detail-output-sha256" />
            <DetailRow label="output.provenanceId" value={tutorial.output.provenanceId} testId="tutorial-detail-output-provenance" />
          </>
        )}
        {tutorial.notebook && (
          <>
            <DetailRow label="notebook.relativePath" value={tutorial.notebook.relativePath} testId="tutorial-detail-notebook-relative" />
            <DetailRow label="notebook.contentSha256" value={tutorial.notebook.contentSha256} testId="tutorial-detail-notebook-sha256" />
            <div className="qdb-inst-reading">
              <span className="qdb-inst-key">notebook cells/outputs</span>
              <span data-testid="tutorial-detail-notebook-counts">
                {tutorial.notebook.executedCodeCells} executed · {tutorial.notebook.outputCount} outputs
              </span>
            </div>
          </>
        )}
      </details>
    </section>
  );
}

function PhaseCopy({
  phase,
  controlReady,
  progress,
  failure,
}: {
  phase: string;
  controlReady: boolean;
  progress: string | null;
  failure?: "measurement-failed" | "measurement-aborted";
}) {
  switch (phase) {
    case "created":
      return <>The sample Project is ready. Start a control Session on the simulated Station — nothing touches hardware.</>;
    case "control-ready":
      return controlReady
        ? <>Control is ready on the simulated Station. Send the guided Agent prompt to see the plan.</>
        : <>Control Session recorded. Waiting for the authoritative control connection…</>;
    case "plan-observed":
      return (
        <>
          The Agent published a plan. In the embedded JupyterLab, add the guided cell (notebook_add_cell) and execute
          it (notebook_execute_active_cell) — the JupyterLab consent dialog is the only approval authority.
        </>
      );
    case "approval-pending":
      return (
        <>
          Consent is pending for the guided cell added with notebook_add_cell and executed via
          notebook_execute_active_cell. Review it in the embedded JupyterLab consent dialog — Desktop only mirrors
          the pending approval here.
        </>
      );
    case "approval-resolved":
      return <>Consent granted in JupyterLab — the simulated scan is starting.</>;
    case "scan-running":
      return <>The simulated scan is running{progress ? ` — ${progress}` : ""}. Progress mirrors live from the measurement stream.</>;
    case "result-recorded":
      return <>The scan result is recorded with provenance: CSV output plus the executed notebook evidence.</>;
    case "recovery-required":
      return <>A recoverable control failure was injected for demonstration. Recover the runtime to continue.</>;
    case "recovered":
      return <>Runtime recovered with fresh Station evidence. Stop the Experiment to finish the Tutorial.</>;
    case "completed":
      return <>Tutorial complete — plan, consent, scan, provenance, and recovery all recorded. Keep or delete the sample.</>;
    case "failed":
      return <>The guided scan {failure === "measurement-aborted" ? "was aborted" : "failed"}. Keep or delete the sample Project.</>;
    default:
      return null;
  }
}

/** Delete flow: byte-exact typed path, focus-managed, verbatim errors. */
function TutorialDeleteButton() {
  const store = useDesktopStore();
  const { project, tutorialAction } = useDesktopState();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  if (!project) return null;
  const exact = typed === project.path;

  return (
    <>
      <button className="qdb-button qdb-button--danger" onClick={() => setOpen(true)} data-testid="tutorial-delete-open">
        Delete sample…
      </button>
      {open && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Delete the Tutorial sample" data-testid="tutorial-delete-dialog">
            <h3>Delete the Tutorial sample?</h3>
            <p>
              The Project is moved to the recoverable trash — nothing is erased permanently. Type the exact Project
              directory to confirm:
            </p>
            <p>
              <code data-testid="tutorial-delete-path">{project.path}</code>
            </p>
            <label className="qdb-field">
              <span>Project directory</span>
              <input
                ref={inputRef}
                className="qdb-input"
                value={typed}
                onChange={(event) => setTyped(event.target.value)}
                aria-label="Type the Project directory exactly"
                data-testid="tutorial-delete-input"
              />
            </label>
            {tutorialAction.error && (
              <p className="qdb-error-text" role="alert" data-testid="tutorial-delete-error">
                {tutorialAction.error}
              </p>
            )}
            <div className="qdb-panel-actions">
              <button
                className="qdb-button qdb-button--danger"
                disabled={!exact || tutorialAction.busy}
                onClick={async () => {
                  if (await store.tutorialDelete(typed)) setOpen(false);
                }}
                data-testid="tutorial-delete-confirm"
              >
                {tutorialAction.busy ? "Deleting…" : "Delete the sample Project"}
              </button>
              <button className="qdb-button" onClick={() => setOpen(false)} data-testid="tutorial-delete-cancel">
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
