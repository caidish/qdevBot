import { useEffect, useRef, useState } from "react";
import type {
  DesktopStationControlDescriptorV1,
  DesktopStationProfilePreview,
  DesktopStationRevision,
} from "../../../../../src/desktop/contract";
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
  const usableProviders = safetyProviderPackages.packages.filter(
    (entry) => entry.valid && entry.activeResolvable,
  );
  const readbackCandidates = wizard.model.instruments.flatMap((instrument) => {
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
    const readable = new Set(
      sourceCapability?.inventory?.parameters
        ?.filter((parameter) => parameter.gettable)
        .map((parameter) => parameter.path) ??
      packageCapability?.inventory?.parameters
        ?.filter((parameter) => parameter.gettable)
        .map((parameter) => parameter.path) ??
      restoredModelPaths,
    );
    return instrument.parameters
      .filter((parameter) => reviewed.has(parameter.path) && readable.has(parameter.path))
      .map((parameter) => ({
        instrument: instrument.name,
        parameter: parameter.path,
        value: JSON.stringify([instrument.name, parameter.path]),
      }));
  });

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

      <div className="qdb-panel-subform" data-testid="preview-provider-picker">
          <h5 className="qdb-panel-title">Start from an installed safety provider</h5>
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
