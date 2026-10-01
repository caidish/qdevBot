import { useEffect, useRef, useState } from "react";
import type {
  DesktopDeclarativeStationSafetyActionV1,
  DesktopStationControlDescriptorV1,
  DesktopStationProfilePreview,
  DesktopStationRevision,
} from "../../../../../src/desktop/contract";
import {
  DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
  DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
} from "../../../../../src/desktop/declarative-station-safety";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

/** Honest labels for the contract's executionEvidence flags (all false). */
const EVIDENCE_LABELS: Array<[keyof DesktopStationProfilePreview["executionEvidence"], string]> = [
  ["userDriverCodeExecuted", "no user driver code executed"],
  ["candidateSourceExecuted", "no candidate source executed"],
  ["driverImported", "no driver import performed"],
  ["instrumentInstantiated", "no instrument instantiated"],
  ["deviceCommandSent", "no device commands sent"],
  ["networkScanPerformed", "no network scan performed"],
  ["connectivityChecked", "no connectivity check performed"],
];

function ExecutionEvidenceBadges({ evidence }: { evidence: DesktopStationProfilePreview["executionEvidence"] }) {
  return (
    <ul className="qdb-badge-row" aria-label="Execution evidence">
      {EVIDENCE_LABELS.map(([key, label]) => (
        <li key={key} className="qdb-tag" data-testid={`evidence-${key}`}>
          {label}
        </li>
      ))}
    </ul>
  );
}

export function parseDeclarativeSafeValue(
  value: string,
  validatorKind?: string,
  allowedValues?: Array<string | number | boolean | null>,
): DesktopDeclarativeStationSafetyActionV1["safeValue"] {
  const trimmed = value.trim();
  if (allowedValues) {
    const selected = allowedValues.find((candidate) => JSON.stringify(candidate) === trimmed);
    if (selected !== undefined) return selected;
  }
  // QCoDeS Enum commonly contains text values that look numeric or boolean.
  // Preserve their scalar type instead of guessing from spelling.
  if (validatorKind === "Enum") return trimmed;
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed === "null") return null;
  const numeric = Number(trimmed);
  return trimmed !== "" && Number.isFinite(numeric) ? numeric : trimmed;
}

export function declarativeSafeValueIssue(
  value: string,
  validator?: { kind: string; min?: number; max?: number; allowedValues?: Array<string | number | boolean | null> },
): string | null {
  if (!value.trim()) return "Choose or enter a safe value.";
  const parsed = parseDeclarativeSafeValue(value, validator?.kind, validator?.allowedValues);
  if (validator?.allowedValues && !validator.allowedValues.some((candidate) => Object.is(candidate, parsed))) {
    return `Choose one of: ${validator.allowedValues.map(String).join(", ")}.`;
  }
  if (validator && (validator.min !== undefined || validator.max !== undefined)) {
    if (typeof parsed !== "number" || !Number.isFinite(parsed)) return "Enter a number inside the Driver range.";
    if (validator.min !== undefined && parsed < validator.min || validator.max !== undefined && parsed > validator.max) {
      return `Driver range: ${validator.min ?? "−∞"} to ${validator.max ?? "+∞"}.`;
    }
  }
  return null;
}

/**
 * Preview & commit step, then the receipt. Readiness and execution evidence
 * are rendered verbatim from the contract — a preview never claims runtime
 * verification, and a committed revision is not a usable Station until it is
 * promoted into the Library.
 */
export function StationPreviewPanel() {
  const store = useDesktopStore();
  const { assistant, safetyProviderPackages } = useDesktopState();
  const wizard = assistant.wizard;
  const [selectedProvider, setSelectedProvider] = useState("");
  const [healthReadback, setHealthReadback] = useState("");
  const [finalReadback, setFinalReadback] = useState("");
  const [safetyTargets, setSafetyTargets] = useState<Record<string, string>>({});
  const [descriptorError, setDescriptorError] = useState<string | null>(null);
  const [confirmingCommit, setConfirmingCommit] = useState(false);
  const commitConfirmRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (confirmingCommit) commitConfirmRef.current?.focus();
  }, [confirmingCommit]);

  useEffect(() => {
    void store.loadSafetyProviderPackages();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (wizard.revision) {
    return <RevisionReceipt />;
  }

  const confirmedPackageAttachments = new Set(
    wizard.importMigration?.schemaVersion === "qdevbot.station-import-migration/2"
      ? wizard.importMigration.bindings
          .filter((binding) => binding.artifactKind === "installed-package")
          .map((binding) => binding.attachmentId)
      : [],
  );
  const confirmedCount = wizard.attachments.filter((entry) => entry.attachment.reviewStatus === "confirmed").length
    + confirmedPackageAttachments.size;
  const canPreview = Boolean(wizard.draft) && confirmedCount > 0 && wizard.model.instruments.length > 0;
  const capabilityProgress = store.wizardCapabilityReviewProgress();
  const capabilityGateOpen = capabilityProgress.reviewed === capabilityProgress.total && capabilityProgress.total > 0;
  const preview = wizard.preview;
  const descriptorJson = wizard.controlDescriptorDraft;
  const importedSafetyIsSourceBound = Boolean(
    wizard.draft?.importSource && wizard.importMigration?.controlDescriptorSha256,
  );
  const usableProviders = safetyProviderPackages.packages.filter(
    (entry) => entry.valid && entry.activeResolvable,
  );
  const parameterCandidates = wizard.model.instruments.flatMap((instrument) => {
    const sourceCapability = wizard.capabilities[instrument.name];
    const packageCapability = wizard.installedPackageCapabilities[instrument.name];
    const restoredPackageBinding = wizard.importMigration?.schemaVersion === "qdevbot.station-import-migration/2"
      ? wizard.importMigration.bindings.find((binding) => (
          binding.artifactKind === "installed-package" &&
          binding.instrumentName === instrument.name &&
          Boolean(binding.capabilityInventoryId && binding.capabilityReviewId && binding.reviewedParameterPathsSha256)
        ))
      : undefined;
    const restoredModelPaths = restoredPackageBinding
      ? instrument.parameters.map((parameter) => parameter.path)
      : [];
    const reviewed = new Set(
      sourceCapability?.review?.allowedParameterPaths ??
      packageCapability?.review?.allowedParameterPaths ??
      restoredModelPaths,
    );
    const inventoryParameters = sourceCapability?.inventory?.parameters
      ?? packageCapability?.inventory?.parameters
      ?? [];
    const readable = new Set(
      sourceCapability?.inventory?.parameters
        ?.filter((parameter) => parameter.gettable)
        .map((parameter) => parameter.path) ??
      packageCapability?.inventory?.parameters
        ?.filter((parameter) => parameter.gettable)
        .map((parameter) => parameter.path) ??
      restoredModelPaths,
    );
    const writable = new Set(
      inventoryParameters.filter((parameter) => parameter.settable).map((parameter) => parameter.path),
    );
    const inventoryByPath = new Map(inventoryParameters.map((parameter) => [parameter.path, parameter]));
    return instrument.parameters
      .filter((parameter) => reviewed.has(parameter.path))
      .map((parameter) => ({
        instrument: instrument.name,
        parameter: parameter.path,
        readable: readable.has(parameter.path),
        writable: writable.has(parameter.path),
        validator: inventoryByPath.get(parameter.path)?.validator,
        unit: parameter.unit,
        value: JSON.stringify([instrument.name, parameter.path]),
      }));
  });
  const readbackCandidates = parameterCandidates.filter((candidate) => candidate.readable);
  const safetyCandidates = parameterCandidates.filter((candidate) => candidate.readable && candidate.writable);

  const applyBuiltInSafety = () => {
    const health = readbackCandidates.find((candidate) => candidate.value === healthReadback);
    const actions: DesktopDeclarativeStationSafetyActionV1[] = safetyCandidates.flatMap((candidate) => {
      const target = safetyTargets[candidate.value];
      return target === undefined || !target.trim()
        ? []
        : [{
            instrument: candidate.instrument,
            parameter: candidate.parameter,
            safeValue: parseDeclarativeSafeValue(
              target,
              candidate.validator?.kind,
              candidate.validator?.allowedValues,
            ),
          }];
    });
    if (!health || actions.length === 0) return;
    const descriptor: DesktopStationControlDescriptorV1 = {
      schemaVersion: "qdevbot.station-control/1",
      health: {
        readbacks: [{ instrument: health.instrument, parameter: health.parameter }],
        identityQueries: [],
      },
      safetyProvider: {
        providerId: DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
        providerRevision: DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
        abortSummary: `Move ${actions.length} reviewed parameter${actions.length === 1 ? "" : "s"} to configured safe values.`,
        finalizationSummary: "Apply the configured safe values and read every affected parameter back.",
        finalReadbacks: actions.map(({ instrument, parameter }) => ({ instrument, parameter })),
        preserveStateSupported: false,
        safetyPlan: {
          schemaVersion: "qdevbot.declarative-safety-plan/1",
          actions,
        },
      },
    };
    setDescriptorError(null);
    store.wizardSetControlDescriptorDraft(JSON.stringify(descriptor, null, 2));
  };

  const applySelectedProvider = () => {
    const provider = usableProviders.find(
      (entry) => `${entry.providerId}/${entry.providerRevision}` === selectedProvider,
    );
    const health = readbackCandidates.find((candidate) => candidate.value === healthReadback);
    const final = readbackCandidates.find((candidate) => candidate.value === finalReadback);
    if (!provider || !health || !final) return;
    const descriptor: DesktopStationControlDescriptorV1 = {
      schemaVersion: "qdevbot.station-control/1",
      health: {
        readbacks: [{ instrument: health.instrument, parameter: health.parameter }],
        identityQueries: [],
      },
      safetyProvider: {
        providerId: provider.providerId,
        providerRevision: provider.providerRevision,
        abortSummary: "Abort in-flight instrument operations.",
        finalizationSummary: "Finalize the Station and verify final readbacks.",
        finalReadbacks: [{ instrument: final.instrument, parameter: final.parameter }],
        preserveStateSupported: false,
      },
    };
    setDescriptorError(null);
    store.wizardSetControlDescriptorDraft(JSON.stringify(descriptor, null, 2));
  };

  const generate = () => {
    setDescriptorError(null);
    let descriptor: DesktopStationControlDescriptorV1 | undefined;
    if (descriptorJson.trim()) {
      try {
        descriptor = JSON.parse(descriptorJson) as DesktopStationControlDescriptorV1;
      } catch {
        setDescriptorError("Control descriptor is not valid JSON.");
        return;
      }
    }
    void store.wizardPreview(descriptor);
  };

  return (
    <div data-testid="preview-panel">
      <h4 className="qdb-panel-title">Preview & commit</h4>

      {!canPreview && (
        <p className="qdb-panel-note" data-testid="preview-gating">
          A preview requires at least one reviewed driver (Drivers step) and one model instrument (Station model step).
          Currently: {confirmedCount} reviewed driver(s), {wizard.model.instruments.length} instrument(s).
        </p>
      )}
      {canPreview && !capabilityGateOpen && (
        <p className="qdb-panel-note" data-testid="preview-capability-gate">
          {capabilityProgress.reviewed} of {capabilityProgress.total} instruments reviewed — inspect and confirm
          every instrument's capabilities (Capability step) before generating a preview.
        </p>
      )}

      <div className="qdb-panel-subform" data-testid="preview-built-in-safety">
        <h5 className="qdb-panel-title">What should happen when the experiment stops?</h5>
        <p className="qdb-panel-text">
          Choose the safe value for each output that QDevBot must restore on normal Stop or Emergency Stop. The
          built-in safety runner can only touch the reviewed parameters listed here; it does not generate device code.
        </p>
        {importedSafetyIsSourceBound && (
          <p className="qdb-panel-note" role="status" data-testid="preview-imported-safety-bound">
            This imported Station already includes a safety setup. It is preserved exactly; generate the preview to
            continue.
          </p>
        )}
        <label className="qdb-field">
          <span>Read this parameter to check that the Station is reachable</span>
          <select
            className="qdb-input"
            value={healthReadback}
            onChange={(event) => setHealthReadback(event.target.value)}
            disabled={importedSafetyIsSourceBound || readbackCandidates.length === 0}
            data-testid="preview-built-in-health"
          >
            <option value="">Choose a readable parameter…</option>
            {readbackCandidates.map((candidate) => (
              <option key={candidate.value} value={candidate.value}>
                {candidate.instrument}.{candidate.parameter}{candidate.unit ? ` (${candidate.unit})` : ""}
              </option>
            ))}
          </select>
        </label>
        {safetyCandidates.length === 0 ? (
          <p className="qdb-error-text" data-testid="preview-built-in-no-actions">
            No reviewed parameter is both readable and writable. Return to Parameters, or use an advanced custom
            Provider for hardware whose safe shutdown is not a simple parameter setting.
          </p>
        ) : (
          <ul className="qdb-station-list" data-testid="preview-safety-actions">
            {safetyCandidates.map((candidate) => {
              const selected = safetyTargets[candidate.value] !== undefined;
              const issue = selected
                ? declarativeSafeValueIssue(safetyTargets[candidate.value] ?? "", candidate.validator)
                : null;
              return (
                <li key={candidate.value} className="qdb-station-row">
                  <label className="qdb-dialog-check">
                    <input
                      type="checkbox"
                      checked={selected}
                      disabled={importedSafetyIsSourceBound}
                      onChange={(event) => setSafetyTargets((current) => {
                        const next = { ...current };
                        if (event.target.checked) next[candidate.value] = "";
                        else delete next[candidate.value];
                        return next;
                      })}
                      data-testid={`preview-safety-enable-${candidate.instrument}-${candidate.parameter}`}
                    />
                    Restore <code>{candidate.instrument}.{candidate.parameter}</code>
                  </label>
                  <label className="qdb-field qdb-field--grow">
                    <span>Safe value{candidate.unit ? ` (${candidate.unit})` : ""}</span>
                    {candidate.validator?.allowedValues ? (
                      <select
                        className="qdb-input"
                        value={safetyTargets[candidate.value] ?? ""}
                        disabled={importedSafetyIsSourceBound || !selected}
                        onChange={(event) => setSafetyTargets((current) => ({
                          ...current,
                          [candidate.value]: event.target.value,
                        }))}
                        aria-label={`Safe value for ${candidate.instrument}.${candidate.parameter}`}
                      >
                        <option value="">Choose a Driver value…</option>
                        {candidate.validator.allowedValues.map((value) => (
                          <option key={JSON.stringify(value)} value={JSON.stringify(value)}>{String(value)}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        className="qdb-input"
                        value={safetyTargets[candidate.value] ?? ""}
                        disabled={importedSafetyIsSourceBound || !selected}
                        onChange={(event) => setSafetyTargets((current) => ({
                          ...current,
                          [candidate.value]: event.target.value,
                        }))}
                        placeholder={candidate.validator?.min !== undefined || candidate.validator?.max !== undefined
                          ? `${candidate.validator.min ?? "−∞"} to ${candidate.validator.max ?? "+∞"}`
                          : "for example 0"}
                        aria-label={`Safe value for ${candidate.instrument}.${candidate.parameter}`}
                      />
                    )}
                    {issue && <span className="qdb-error-text">{issue}</span>}
                  </label>
                </li>
              );
            })}
          </ul>
        )}
        <div className="qdb-panel-actions">
          <button
            className="qdb-button qdb-button--primary"
            type="button"
            disabled={
              importedSafetyIsSourceBound || !healthReadback || Object.keys(safetyTargets).length === 0 ||
              safetyCandidates.some((candidate) => (
                safetyTargets[candidate.value] !== undefined &&
                declarativeSafeValueIssue(safetyTargets[candidate.value]!, candidate.validator) !== null
              ))
            }
            onClick={applyBuiltInSafety}
            data-testid="preview-built-in-use"
          >
            {importedSafetyIsSourceBound ? "Using imported safety setup" : "Use this safety setup"}
          </button>
        </div>
        <p className="qdb-panel-note" data-testid="preview-safe-value-types">
          QDevBot follows the parameter type reported by the Driver: Enum values stay text (so 0 stays &quot;0&quot;),
          Numbers become numbers, and true/false become booleans for non-Enum parameters. QDevBot reads every affected
          parameter back before it reports the Station safe.
        </p>
      </div>

      <details className="qdb-advanced" data-testid="preview-provider-picker">
        <summary>Advanced: use a custom Safety Provider package</summary>
        <div className="qdb-panel-subform">
          <h5 className="qdb-panel-title">Installed custom providers</h5>
          {safetyProviderPackages.loading ? (
            <p className="qdb-panel-note">Checking reviewed providers…</p>
          ) : usableProviders.length === 0 ? (
            <p className="qdb-panel-note" data-testid="preview-provider-empty">
              No valid reviewed safety provider is available. Install one in Settings, or leave the descriptor blank
              for an analysis-only Station.
            </p>
          ) : (
            <label className="qdb-field">
              <span>Reviewed provider</span>
              <select
                className="qdb-input"
                value={selectedProvider}
                onChange={(event) => {
                  setSelectedProvider(event.target.value);
                  const recommended = readbackCandidates[0]?.value ?? "";
                  setHealthReadback(recommended);
                  setFinalReadback(recommended);
                }}
                data-testid="preview-provider-select"
              >
                <option value="">Choose a provider…</option>
                {usableProviders.map((provider) => (
                  <option
                    key={`${provider.providerId}/${provider.providerRevision}`}
                    value={`${provider.providerId}/${provider.providerRevision}`}
                  >
                    {provider.providerId} · {provider.providerRevision.slice(0, 12)}…
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="qdb-settings-grid">
            <label className="qdb-field">
              <span>Health readback</span>
              <select
                className="qdb-input"
                value={healthReadback}
                onChange={(event) => setHealthReadback(event.target.value)}
                disabled={readbackCandidates.length === 0}
                data-testid="preview-health-readback"
              >
                <option value="">Choose a reviewed parameter…</option>
                {readbackCandidates.map((candidate) => (
                  <option key={candidate.value} value={candidate.value}>
                    {candidate.instrument}.{candidate.parameter}
                  </option>
                ))}
              </select>
            </label>
            <label className="qdb-field">
              <span>Final safety readback</span>
              <select
                className="qdb-input"
                value={finalReadback}
                onChange={(event) => setFinalReadback(event.target.value)}
                disabled={readbackCandidates.length === 0}
                data-testid="preview-final-readback"
              >
                <option value="">Choose a reviewed parameter…</option>
                {readbackCandidates.map((candidate) => (
                  <option key={candidate.value} value={candidate.value}>
                    {candidate.instrument}.{candidate.parameter}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {selectedProvider && readbackCandidates.length > 0 && (
            <p className="qdb-panel-note" data-testid="preview-readback-default-note">
              QDevBot selected the first reviewed readable parameter for both checks. Change it only when the
              reviewed provider contract names a different readback.
            </p>
          )}
          {readbackCandidates.length === 0 && (
            <p className="qdb-error-text" data-testid="preview-readback-empty">
              No reviewed parameter is available. Return to Capability and review at least one readable parameter.
            </p>
          )}
          <div className="qdb-panel-actions">
            <button
              className="qdb-button"
              type="button"
              disabled={!selectedProvider || !healthReadback || !finalReadback}
              onClick={applySelectedProvider}
              data-testid="preview-provider-use"
            >
              Use provider in descriptor
            </button>
            <button
              className="qdb-button"
              type="button"
              onClick={store.showSettings}
              data-testid="preview-provider-settings"
            >
              Manage providers…
            </button>
          </div>
          {safetyProviderPackages.error && (
            <p className="qdb-error-text" role="alert" data-testid="preview-provider-error">
              {safetyProviderPackages.error}
            </p>
          )}
        </div>
      </details>

      <details className="qdb-advanced" data-testid="preview-descriptor-details">
        <summary>Advanced: edit station.control.json</summary>
        <label className="qdb-field">
          <span>station.control.json content</span>
          <textarea
            className="qdb-input qdb-builder-yaml"
            rows={6}
            value={descriptorJson}
            onChange={(event) => {
              store.wizardSetControlDescriptorDraft(event.target.value);
            }}
            placeholder={'{\n  "schemaVersion": "qdevbot.station-control/1",\n  ...\n}'}
            aria-label="Control descriptor JSON"
            data-testid="preview-descriptor"
          />
        </label>
        {descriptorError && (
          <p className="qdb-error-text" role="alert" data-testid="preview-descriptor-error">
            {descriptorError}
          </p>
        )}
      </details>

      <div className="qdb-panel-actions">
        <button
          className="qdb-button qdb-button--primary"
          disabled={!canPreview || !capabilityGateOpen || wizard.previewLoading}
          onClick={generate}
          data-testid="preview-generate"
        >
          {wizard.previewLoading ? "Generating preview…" : preview ? "Regenerate preview" : "Generate preview"}
        </button>
      </div>

      {preview && (
        <div className="qdb-preview" data-testid="preview-result">
          <h5 className="qdb-panel-title">Generated station.yaml</h5>
          <pre className="qdb-review-source" tabIndex={0} data-testid="preview-yaml" aria-label="Generated station YAML">
            {preview.stationYaml}
          </pre>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">station.yaml SHA-256</span>
            <code className="qdb-hash" data-testid="preview-yaml-sha">{preview.stationYamlSha256}</code>
          </div>

          {preview.issues.length > 0 && (
            <ul className="qdb-builder-issues" data-testid="preview-issues">
              {preview.issues.map((issue, index) => (
                <li key={index} className={issue.severity === "error" ? "qdb-error-text" : "qdb-text-busy"} data-testid={`preview-issue-${index}`}>
                  [{issue.severity}] {issue.code} {issue.path}: {issue.message}
                </li>
              ))}
            </ul>
          )}

          <div className="qdb-badge-row" data-testid="preview-readiness">
            <span className={`qdb-tag ${preview.readiness.importable ? "qdb-tag--ok" : "qdb-tag--warn"}`} data-testid="readiness-importable">
              {preview.readiness.importable ? "importable" : "not importable"}
            </span>
            <span className="qdb-tag" data-testid="readiness-driver-verification">
              driver verification: {preview.readiness.driverVerification}
            </span>
            <span className="qdb-tag qdb-tag--warn" data-testid="readiness-runtime">
              {preview.readiness.runtimeDriverVerified ? "runtime-verified" : "Not runtime-verified"}
            </span>
            <span className="qdb-tag qdb-tag--warn" data-testid="readiness-control">
              {preview.readiness.controlReady ? "control-ready" : "Not control-ready"}
            </span>
            <span className="qdb-tag" data-testid="readiness-control-readiness">
              {preview.readiness.controlReadiness}
            </span>
          </div>

          <ExecutionEvidenceBadges evidence={preview.executionEvidence} />

          {preview.qcodesValidation && (
            <div className="qdb-inst-reading" data-testid="preview-qcodes">
              <span className="qdb-inst-key">QCoDeS validation</span>
              <code>{preview.qcodesValidation.version}</code>
              <span className="qdb-inst-key qdb-inst-key--gap">hash</span>
              <code>{preview.qcodesValidation.validatedHash.slice(0, 12)}</code>
            </div>
          )}

          {(preview.driverBindings.length > 0 || (preview.packageDriverBindings?.length ?? 0) > 0) && (
            <ul className="qdb-badge-row" data-testid="preview-driver-bindings">
              {preview.driverBindings.map((binding) => (
                <li key={binding.driverRevisionId} className="qdb-tag">
                  {binding.moduleName}.{binding.className} · reviewed source
                </li>
              ))}
              {(preview.packageDriverBindings ?? []).map((binding) => (
                <li
                  key={binding.driverRevisionId}
                  className="qdb-tag"
                  data-testid={`preview-package-binding-${binding.moduleName}`}
                >
                  {binding.moduleName}.{binding.className} · {binding.dependencies.join(", ")} · installed package
                </li>
              ))}
            </ul>
          )}

          {preview.validationToken && preview.tokenExpiresAt ? (
            <p className="qdb-panel-note" data-testid="preview-token-note">
              Validation token issued, expires at {preview.tokenExpiresAt}. The commit binds exactly this preview; any
              draft or model change requires a new preview.
            </p>
          ) : (
            <p className="qdb-panel-note" data-testid="preview-no-token">
              No validation token was issued — the preview is not importable, so there is nothing to commit.
            </p>
          )}

          {!confirmingCommit ? (
            <div className="qdb-panel-actions">
              <button
                className="qdb-button qdb-button--primary"
                disabled={!preview.validationToken || wizard.committing}
                onClick={() => setConfirmingCommit(true)}
                data-testid="preview-commit"
              >
                Commit immutable revision…
              </button>
            </div>
          ) : (
            <div className="qdb-confirm" role="alertdialog" aria-label="Confirm immutable revision commit">
              <p className="qdb-panel-text" data-testid="preview-commit-confirm">
                Commit immutable revision <code>{preview.proposedStationRevisionId?.slice(0, 16)}…</code>? Once
                committed, the revision cannot be changed — only re-created from a new preview.
              </p>
              <div className="qdb-panel-actions">
                <button
                  ref={commitConfirmRef}
                  className="qdb-button qdb-button--primary"
                  disabled={wizard.committing}
                  onClick={() => void store.wizardCommit()}
                  data-testid="preview-commit-yes"
                >
                  {wizard.committing ? "Committing…" : "Commit immutable revision"}
                </button>
                <button className="qdb-button" onClick={() => setConfirmingCommit(false)} data-testid="preview-commit-no">
                  Cancel
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function RevisionReceipt() {
  const store = useDesktopStore();
  const { assistant } = useDesktopState();
  const wizard = assistant.wizard;
  const revision = wizard.revision!;
  const promotion = wizard.promotion;

  return (
    <div data-testid="revision-receipt">
      <h4 className="qdb-panel-title">Immutable revision committed</h4>
      <div className="qdb-receipt" role="status">
        <ReceiptRow label="stationRevisionId" testId="revision-id" value={revision.stationRevisionId} />
        <ReceiptRow label="name" testId="revision-name" value={revision.name} />
        <ReceiptRow label="stationYamlSha256" testId="revision-yaml-sha" value={revision.stationYamlSha256} />
        <ReceiptRow label="normalizedModelSha256" testId="revision-model-sha" value={revision.normalizedModelSha256} />
        <ReceiptRow
          label="controlDescriptorSha256"
          testId="revision-descriptor-sha"
          value={revision.controlDescriptorSha256 ?? "none"}
        />
        <ReceiptRow label="runtimeFingerprintHash" testId="revision-runtime-hash" value={revision.runtimeFingerprintHash} />
        <ReceiptRow label="qcodesVersion" testId="revision-qcodes-version" value={revision.qcodesVersion} />
        <ReceiptRow label="createdAt" testId="revision-created" value={revision.createdAt} />
        <div className="qdb-inst-reading">
          <span className="qdb-inst-key">controlReadiness</span>
          <span className="qdb-tag qdb-tag--warn" data-testid="revision-readiness">{revision.controlReadiness}</span>
        </div>
      </div>

      <h5 className="qdb-panel-title">Driver bindings</h5>
      <ul className="qdb-station-list" data-testid="revision-bindings">
        {revision.driverBindings.map((binding) => (
          <li key={binding.driverRevisionId} className="qdb-station-row" data-testid={`revision-binding-${binding.moduleName}`}>
            <span className="qdb-station-name">{binding.moduleName}.{binding.className}</span>
            <code title="Driver revision ID">{binding.driverRevisionId.slice(0, 12)}</code>
            <code title="Capability revision ID">{binding.capabilityRevisionId.slice(0, 12)}</code>
          </li>
        ))}
        {(revision.schemaVersion === "qdevbot.station-revision/2" ? revision.packageDriverBindings : []).map((binding) => (
          <li
            key={binding.driverRevisionId}
            className="qdb-station-row"
            data-testid={`revision-package-binding-${binding.moduleName}`}
          >
            <span className="qdb-station-name">{binding.moduleName}.{binding.className}</span>
            <span className="qdb-tag">{binding.dependencies.join(", ")} · installed package</span>
            <code title="Driver revision ID">{binding.driverRevisionId.slice(0, 12)}</code>
            <code title="Capability revision ID">{binding.capabilityRevisionId.slice(0, 12)}</code>
          </li>
        ))}
      </ul>

      <ExecutionEvidenceBadges evidence={revision.executionEvidence} />

      <p className="qdb-panel-note" data-testid="revision-discovery-note">
        This revision is committed and immutable. It is rediscoverable through the adapter (station.revision.list /
        station.revision.get) after any restart — no browser state is required.
      </p>

      {!promotion ? (
        <div className="qdb-panel-actions">
          <button
            className="qdb-button qdb-button--primary"
            disabled={wizard.promoting}
            onClick={() => void store.wizardPromoteRevision(revision.stationRevisionId)}
            data-testid="revision-promote"
          >
            {wizard.promoting ? "Saving…" : "Save to Station Library"}
          </button>
          <p className="qdb-panel-note">
            A committed revision is not a usable Station yet — saving it to the Station Library revalidates it and
            registers it for Experiment selection.
          </p>
        </div>
      ) : (
        <div className="qdb-receipt" data-testid="promotion-evidence">
          <h5 className="qdb-panel-title">Saved to Station Library</h5>
          <ReceiptRow label="stationId" testId="promotion-station-id" value={promotion.evidence.stationId} />
          <ReceiptRow label="manifestSha256" testId="promotion-manifest-sha" value={promotion.evidence.manifestSha256} />
          <ReceiptRow label="runtimeFingerprintHash" testId="promotion-runtime-hash" value={promotion.evidence.runtimeFingerprintHash} />
          <ReceiptRow label="qcodesValidatedHash" testId="promotion-qcodes-hash" value={promotion.evidence.qcodesValidatedHash} />
          <ReceiptRow label="promotedAt" testId="promotion-promoted-at" value={promotion.evidence.promotedAt} />
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">controlReadiness</span>
            <span className="qdb-tag qdb-tag--warn" data-testid="promotion-control-readiness">{promotion.evidence.controlReadiness}</span>
            <span className="qdb-inst-key qdb-inst-key--gap">providerResolved</span>
            <span className="qdb-tag" data-testid="promotion-provider-resolved">{String(promotion.evidence.providerResolved)}</span>
          </div>
          <p className="qdb-panel-note" data-testid="promotion-no-exec">
            userDriverCodeExecuted: false — promotion revalidated the revision statically; no user driver code ran.
            Initial promotion readiness is never "ready"; runtime control requires a resolved safety provider, an
            explicit execution-trust authorization, and a current exact-revision driver probe. A probe is only an
            unauthenticated observation — it never authorizes execution or claims trusted import completion.
          </p>
          <h6 className="qdb-panel-title">Drivers</h6>
          <ul className="qdb-badge-row" data-testid="promotion-drivers">
            {(promotion.station.drivers ?? []).map((driver) => (
              <li
                key={driver.driverRevisionId}
                className={`qdb-tag${driver.probeStatus === "failed" ? " qdb-tag--danger" : driver.probeStatus === "observed" ? " qdb-tag--warn" : ""}`}
                data-testid={`promotion-driver-${driver.moduleName}`}
              >
                {driver.moduleName}.{driver.className} — probe: {driver.probeStatus}
              </li>
            ))}
            {(promotion.station.packageDrivers ?? []).map((driver) => (
              <li
                key={driver.driverRevisionId}
                className={`qdb-tag${driver.probeStatus === "failed" ? " qdb-tag--danger" : driver.probeStatus === "observed" ? " qdb-tag--warn" : ""}`}
                data-testid={`promotion-package-driver-${driver.moduleName}`}
              >
                {driver.moduleName}.{driver.className} · {driver.distribution} {driver.version} · installed package · probe: {driver.probeStatus}
              </li>
            ))}
          </ul>
          <p className="qdb-panel-note">
            probeStatus “not-run” means the driver was never probed in a runtime; do not treat this Station as
            control-ready.
          </p>
        </div>
      )}

      <h5 className="qdb-panel-title">Draft audit trail</h5>
      {wizard.audit.length === 0 ? (
        <p className="qdb-home-hint">No audit entries.</p>
      ) : (
        <ol className="qdb-audit-list" data-testid="revision-audit">
          {wizard.audit.map((entry, index) => (
            <li key={entry.eventId} className="qdb-audit-row" data-testid={`audit-entry-${index}`}>
              <span className="qdb-tag">{entry.action}</span>
              <span className="qdb-audit-time">{entry.occurredAt}</span>
              <span className="qdb-audit-details">
                {Object.entries(entry.details)
                  .map(([key, value]) => `${key}=${String(value).slice(0, 24)}`)
                  .join(" · ")}
              </span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

function ReceiptRow({ label, value, testId }: { label: string; value: string; testId: string }) {
  return (
    <div className="qdb-inst-reading">
      <span className="qdb-inst-key">{label}</span>
      <code className="qdb-hash" data-testid={testId}>{value}</code>
    </div>
  );
}
