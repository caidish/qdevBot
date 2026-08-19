import { useEffect, useRef, useState } from "react";
import type { DesktopStationAssistantImportMigration } from "../../../../../src/desktop/contract";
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
  { id: "draft", label: "Name" },
  { id: "drivers", label: "Driver or device" },
  { id: "model", label: "Instruments" },
  { id: "capability", label: "Parameters" },
  { id: "preview", label: "Safety & create" },
  { id: "done", label: "Ready" },
];

const IMPORT_STEPS: Array<{ id: StationAssistantWizardStep; label: string }> = [
  { id: "drivers", label: "Driver source" },
  { id: "model", label: "Instruments" },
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

function packageCapabilityReviewGroup(
  migration: DesktopStationAssistantImportMigration | null,
  instrumentName: string,
): string[] {
  if (migration?.schemaVersion !== "qdevbot.station-import-migration/2") return [instrumentName];
  const source = migration.bindings.find((binding) => binding.instrumentName === instrumentName);
  if (!source || source.artifactKind !== "installed-package") return [instrumentName];
  const pending = new Set(migration.instruments
    .filter((instrument) => instrument.bindingStatus === "capability-review-required")
    .map((instrument) => instrument.name));
  return migration.bindings
    .filter((binding) => (
      binding.artifactKind === "installed-package" && pending.has(binding.instrumentName) &&
      binding.driverRevisionId === source.driverRevisionId && binding.authoritySha256 === source.authoritySha256 &&
      binding.reviewId === source.reviewId
    ))
    .map((binding) => binding.instrumentName)
    .sort();
}

function packageParameterShape(inventory: StationInstalledPackageCapabilityInventory): string {
  return JSON.stringify({
    parameters: inventory.parameters,
    submodules: inventory.submodules,
    suggestedParameterPaths: inventory.suggestedParameterPaths,
  });
}

function InstalledPackageParameterTable({
  inventory,
  testId,
}: {
  inventory: StationInstalledPackageCapabilityInventory;
  testId: string;
}) {
  return (
    <table className="qdb-cap-table" data-testid={testId}>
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
  );
}

function InstalledPackageCapabilityCard({ instrumentNames }: { instrumentNames: string[] }) {
  const store = useDesktopStore();
  const { assistant } = useDesktopState();
  const entries = instrumentNames.map((name) => assistant.wizard.installedPackageCapabilities[name]);
  const [confirmed, setConfirmed] = useState(false);
  const inventories = entries.map((entry) => entry?.inventory ?? null);
  const inventoryIds = inventories.map((inventory) => inventory?.inventoryId ?? "pending").join(":");
  const allObserved = inventories.every((inventory): inventory is StationInstalledPackageCapabilityInventory => Boolean(inventory));
  const inspecting = entries.some((entry) => entry?.inspecting);
  const confirming = entries.some((entry) => entry?.confirming);
  const errors = entries.flatMap((entry, index) => entry?.error ? [`${instrumentNames[index]}: ${entry.error}`] : []);

  useEffect(() => setConfirmed(false), [inventoryIds]);
  if (!allObserved) {
    return (
      <div className="qdb-panel-actions">
        <button
          type="button"
          className="qdb-button"
          disabled={inspecting}
          onClick={() => void store.wizardInspectInstalledPackageCapabilities(instrumentNames)}
          data-testid={`installed-package-capability-inspect-${instrumentNames[0]}`}
        >
          {inspecting
            ? "Inspecting in restricted mode…"
            : instrumentNames.length > 1
              ? `Inspect ${instrumentNames.length} matching Driver instances`
              : errors.length > 0 ? "Inspect parameters again" : "Inspect driver parameters"}
        </button>
        {errors.length > 0 && <span className="qdb-error-text" role="alert">{errors.join("; ")}</span>}
      </div>
    );
  }

  const clean = inventories.every(isCleanPackageObservation);
  const identicalParameters = new Set(inventories.map(packageParameterShape)).size === 1;
  const names = instrumentNames.join(", ");
  // Report what the backend observed, never a fixed claim: a failed observation
  // returns instrumentInstantiated false, and asserting that candidate code ran
  // would describe something that never happened. Across a group of instruments
  // use `some`, because the warning must fire if any driver was instantiated.
  const anyInstantiated = inventories.some((entry) => entry.instrumentInstantiated);
  return (
    <div className="qdb-review" data-testid={`installed-package-capability-${instrumentNames[0]}`}>
      <h4 className="qdb-panel-title">Review parameters for {names}</h4>
      <ul className="qdb-badge-row" data-testid={`installed-package-capability-honesty-${instrumentNames[0]}`}>
        <li className="qdb-tag qdb-tag--warn">{`candidatePackageCodeExecuted: ${anyInstantiated}`}</li>
        <li className="qdb-tag qdb-tag--warn">{`externalIoAllowed: ${inventories[0].externalIoAllowed}`}</li>
        <li className="qdb-tag qdb-tag--warn">{`runtimeVerified: ${inventories[0].runtimeVerified}`}</li>
        <li className="qdb-tag qdb-tag--warn">{`trustedInventoryCompletion: ${inventories[0].trustedInventoryCompletion}`}</li>
      </ul>
      <p className="qdb-panel-note">
        {anyInstantiated ? OBSERVED_PACKAGE_NOTE : UNOBSERVED_PACKAGE_NOTE}
      </p>
      <details className="qdb-advanced">
        <summary>Exact observations for each instrument</summary>
        {inventories.map((inventory, index) => (
          <div key={inventory.inventoryId} className="qdb-inst-reading">
            <span className="qdb-inst-key">{instrumentNames[index]}</span>
            <code className="qdb-hash">{inventory.inventoryId}</code>
          </div>
        ))}
        <ImportHashRow label="driverRevisionId" value={inventories[0].driverRevisionId} />
        <ImportHashRow label="authoritySha256" value={inventories[0].authoritySha256} />
        <ImportHashRow label="capabilityContextSha256" value={inventories[0].capabilityContextSha256} />
        <ImportHashRow label="structuredModelSha256" value={inventories[0].structuredModelSha256} />
      </details>
      {inventories.some((inventory) => inventory.failureCode) && (
        <p className="qdb-error-text" role="alert">
          Observation failed: {inventories.flatMap((inventory, index) => inventory.failureCode ? [`${instrumentNames[index]} (${inventory.failureCode})`] : []).join("; ")}
        </p>
      )}
      {inventories.some((inventory) => inventory.attempts.length > 0) && (
        <p className="qdb-error-text" role="alert">
          External I/O attempts were blocked: {inventories.flatMap((inventory, index) => inventory.attempts.map((attempt) => `${instrumentNames[index]} ${attempt.kind} (${attempt.operation})`)).join("; ")}
        </p>
      )}
      {inventories.some((inventory) => inventory.truncation) && (
        <p className="qdb-error-text" role="alert">Parameter output was truncated. Review is blocked.</p>
      )}
      {inventories.some((inventory) => inventory.issues.length > 0) && (
        <p className="qdb-panel-note">Issues: {inventories.flatMap((inventory, index) => inventory.issues.map((issue) => `${instrumentNames[index]}: ${issue}`)).join("; ")}</p>
      )}
      {identicalParameters ? (
        <>
          {instrumentNames.length > 1 && <p className="qdb-panel-note">All {instrumentNames.length} restricted observations returned the same parameter list.</p>}
          <InstalledPackageParameterTable inventory={inventories[0]} testId={`installed-package-parameters-${instrumentNames[0]}`} />
        </>
      ) : inventories.map((inventory, index) => (
        <div key={inventory.inventoryId}>
          <h5 className="qdb-panel-title">{instrumentNames[index]}</h5>
          <InstalledPackageParameterTable inventory={inventory} testId={`installed-package-parameters-${instrumentNames[index]}`} />
        </div>
      ))}
      <div className="qdb-inst-reading">
        <span className="qdb-inst-key">Suggested parameter paths</span>
        <span>{identicalParameters ? inventories[0].suggestedParameterPaths.join(", ") || "none" : "See each instrument list above."}</span>
      </div>
      <label className="qdb-dialog-check">
        <input
          type="checkbox"
          checked={confirmed}
          onChange={(event) => setConfirmed(event.target.checked)}
          data-testid={`installed-package-capability-check-${instrumentNames[0]}`}
        />
        I reviewed the exact parameter {instrumentNames.length > 1 ? "lists" : "list"} above for {names}.
      </label>
      <div className="qdb-panel-actions">
        <button
          type="button"
          className="qdb-button qdb-button--primary"
          disabled={!confirmed || !clean || confirming}
          onClick={() => void store.wizardConfirmInstalledPackageCapabilities(instrumentNames)}
          data-testid={`installed-package-capability-confirm-${instrumentNames[0]}`}
        >
          {confirming ? "Confirming…" : instrumentNames.length > 1 ? `Confirm ${instrumentNames.length} parameter reviews` : "Confirm parameter review"}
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
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [name, setName] = useState(wizard.draft?.name ?? "");
  const [resumeId, setResumeId] = useState("");
  const [showAllDrafts, setShowAllDrafts] = useState(false);

  useEffect(() => {
    void Promise.all([store.wizardListDrafts(), store.wizardLoadRevisions()]);
    const heading = headingRef.current;
    heading?.scrollIntoView?.({ block: "start" });
    heading?.focus({ preventScroll: true });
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
  const imported = Boolean(wizard.draft?.importSource);
  const installedPackageRuntimeAuthorityChanged = /installed package runtime authority changed/i.test(wizard.error ?? "");
  const canContinue =
    (wizard.step === "draft" && Boolean(wizard.draft)) ||
    (wizard.step === "drivers" && (wizard.draft?.importSource ? importedMigrationReady : wizard.attachments.length > 0)) ||
    (wizard.step === "model" && wizard.model.instruments.length > 0) ||
    (wizard.step === "capability" && capabilityProgress.reviewed === capabilityProgress.total && capabilityProgress.total > 0);

  return (
    <section className="qdb-panel-subform qdb-assistant" data-testid="station-assistant" aria-label="Station setup assistant">
      <div className="qdb-assistant-head">
        <div>
          <h3
            className="qdb-panel-title"
            ref={headingRef}
            tabIndex={-1}
            data-testid="station-assistant-heading"
          >
            {imported ? `Finish setting up ${wizard.draft?.name ?? "the imported Station"}` : "Set up a Station from lab hardware"}
          </h3>
          <p className="qdb-panel-note">
            {imported
              ? "The instruments are already listed. Match each one to its Driver, confirm the usable parameters, then choose what safe state QDevBot must restore when the experiment stops."
              : "Import a Driver you already have, or first find a connected VISA, serial, or USB device and then choose its Driver. QDevBot does not scan Python environments or search the network."}
          </p>
        </div>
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
        <details className="qdb-advanced" data-testid="assistant-draft-identity">
          <summary>Technical draft details</summary>
          <p className="qdb-panel-note">
            Draft “{wizard.draft.name}” · id <code>{wizard.draft.draftId}</code> · revision {wizard.draft.revision}
          </p>
        </details>
      )}
      {wizard.draft?.importSource && (
        <section className="qdb-import-source" data-testid="assistant-import-source" aria-label="Imported Station source">
          <strong>Found {wizard.draft.importSource.instruments.length} instrument{wizard.draft.importSource.instruments.length === 1 ? "" : "s"}</strong>
          <p className="qdb-panel-note">This Station cannot control hardware until you finish the Driver, parameter, and safety steps.</p>
          <details className="qdb-advanced">
            <summary>Imported file identity</summary>
            <p className="qdb-panel-note">
              Library Station <code>{wizard.draft.importSource.stationId}</code> · profile hash{" "}
              <code>{wizard.draft.importSource.stationProfileSha256}</code>. The imported file stays read-only.
            </p>
          </details>
          <ul className="qdb-compact-list">
            {(wizard.importMigration?.instruments ?? wizard.draft.importSource.instruments).map((instrument) => {
              const status = wizard.importMigration?.instruments.find((candidate) => candidate.name === instrument.name)?.bindingStatus;
              const packageReviewNames = packageCapabilityReviewGroup(wizard.importMigration, instrument.name);
              const allDriversAttached = wizard.importMigration?.instruments.every((candidate) =>
                ["bound", "capability-review-required"].includes(candidate.bindingStatus),
              ) ?? false;
              const packageBinding = wizard.importMigration?.schemaVersion === "qdevbot.station-import-migration/2"
                ? wizard.importMigration.bindings.find((binding) => (
                    binding.artifactKind === "installed-package" && binding.instrumentName === instrument.name
                  ))
                : undefined;
              const firstInstrumentForPackageType = wizard.importMigration?.instruments.find((candidate) => (
                candidate.driverType === instrument.driverType
              ))?.name === instrument.name;
              const installedPackageCapabilityRuntimeMismatch = /installed package authority does not match the selected runtime fingerprint/i.test(
                wizard.installedPackageCapabilities[instrument.name]?.error ?? "",
              );
              const needsInstalledPackageRuntimeReview = Boolean(
                packageBinding && firstInstrumentForPackageType && (
                  (status === "bound" && installedPackageRuntimeAuthorityChanged) ||
                  (status === "capability-review-required" && installedPackageCapabilityRuntimeMismatch)
                ),
              );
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
                  {needsInstalledPackageRuntimeReview && (
                    <div className="qdb-panel-actions">
                      <button
                        type="button"
                        className="qdb-button"
                        onClick={() => void store.wizardReviewInstalledPackage(instrument.driverType)}
                        disabled={Boolean(wizard.installedPackageReviewingType || wizard.installedPackageAttaching)}
                        data-testid={`installed-package-runtime-update-${instrument.name}`}
                      >
                        {wizard.installedPackageReviewingType === instrument.driverType
                          ? "Checking current package…"
                          : "Review package for current runtime"}
                      </button>
                      <span className="qdb-panel-note">The previous package review belongs to another runtime and cannot be reused.</span>
                    </div>
                  )}
                  {status === "capability-review-required" && allDriversAttached && packageReviewNames[0] === instrument.name && (
                    <InstalledPackageCapabilityCard instrumentNames={packageReviewNames} />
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
                Driver matching: <strong>{wizard.importMigration.status === "ready" ? "ready to continue" : "needs attention"}</strong>{" "}
                <span className="qdb-tag">{wizard.importMigration.status}</span>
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
              <details className="qdb-advanced">
                <summary>Technical migration identity</summary>
                <code>{wizard.importMigration.migrationSha256}</code>
              </details>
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
          <form
            className="qdb-form-row"
            data-testid="assistant-create-form"
            onSubmit={(event) => {
              event.preventDefault();
              void store.wizardStart(name);
            }}
          >
            <label className="qdb-field qdb-field--grow">
              <span>{wizard.draft ? "Station name" : "Name this Station"}</span>
              <input
                className="qdb-input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="For example: Dilution fridge gate rack"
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
              {wizard.saving ? "Saving…" : wizard.draft ? "Rename Station" : "Start setup"}
            </button>
          </form>
          <p className="qdb-panel-note">
            You can leave at any time. QDevBot saves this setup so you can continue later.
          </p>
          <section className="qdb-assistant-drafts" aria-labelledby="assistant-drafts-heading">
            <div className="qdb-assistant-section-head">
              <div>
                <h4 className="qdb-panel-title" id="assistant-drafts-heading">Continue an unfinished setup</h4>
                <p className="qdb-panel-note">Your most recently changed Station setups.</p>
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
                {(showAllDrafts ? wizard.drafts : wizard.drafts.slice(0, 3)).map((draft) => {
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
            {wizard.drafts.length > 3 && (
              <button
                type="button"
                className="qdb-button"
                onClick={() => setShowAllDrafts((shown) => !shown)}
                data-testid="assistant-drafts-toggle"
              >
                {showAllDrafts ? "Show only recent setups" : `Show all ${wizard.drafts.length} setups`}
              </button>
            )}
            {wizard.lastDraftId && !wizard.drafts.some((draft) => draft.draftId === wizard.lastDraftId) && (
              <p className="qdb-panel-note" data-testid="assistant-local-draft-hint">
                Local fallback hint: <code>{wizard.lastDraftId}</code>. It was not returned by durable discovery; load it only if you expect this adapter to know it.
              </p>
            )}
          </section>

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
