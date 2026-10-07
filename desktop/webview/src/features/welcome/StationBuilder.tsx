import { useEffect, useState, type FormEvent } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

/** Low-risk resource discovery: enumerate, then confirm each *IDN? per resource. */
function ResourceDiscovery() {
  const store = useDesktopStore();
  const { discovery } = useDesktopState();
  const [confirmingResource, setConfirmingResource] = useState<string | null>(null);
  const result = discovery.result;

  return (
    <div className="qdb-discovery" data-testid="resource-discovery">
      <div className="qdb-panel-actions">
        <button
          className="qdb-button"
          onClick={() => store.discoverResources()}
          disabled={discovery.loading}
          data-testid="discover-resources"
        >
          {discovery.loading ? "Discovering…" : "Discover resources"}
        </button>
      </div>
      {result && (
        <>
          <p className="qdb-panel-note" data-testid="discovery-policy">
            Policy: no network scan, no device commands. Identity queries (*IDN?) require your per-resource
            confirmation.
          </p>
          {result.resources.length === 0 && <p className="qdb-home-hint">No resources enumerated.</p>}
          <ul className="qdb-station-list" data-testid="discovery-resources">
            {result.resources.map((resource) => {
              const identity = discovery.identities[resource.resourceId];
              return (
                <li key={resource.resourceId} className="qdb-station-row" data-testid={`resource-${resource.resourceId}`}>
                  <span className="qdb-tag">{resource.kind}</span>
                  <span className="qdb-station-name">{resource.displayName}</span>
                  <span className="qdb-station-path">{resource.address}</span>
                  {identity ? (
                    <span className="qdb-discovery-identity" data-testid={`identity-${resource.resourceId}`}>
                      {identity.identity} <code>({identity.operationId})</code>
                    </span>
                  ) : confirmingResource === resource.resourceId ? (
                    <span className="qdb-discovery-confirm">
                      Send <code>*IDN?</code> to this resource?
                      <button
                        className="qdb-button qdb-button--primary"
                        onClick={async () => {
                          setConfirmingResource(null);
                          await store.confirmIdentityQuery(resource.resourceId);
                        }}
                        data-testid={`identity-confirm-${resource.resourceId}`}
                      >
                        Send
                      </button>
                      <button className="qdb-button" onClick={() => setConfirmingResource(null)}>
                        Cancel
                      </button>
                    </span>
                  ) : (
                    <button
                      className="qdb-button"
                      disabled={!resource.identityQuerySupported || discovery.confirming !== null}
                      onClick={() => setConfirmingResource(resource.resourceId)}
                      data-testid={`identity-query-${resource.resourceId}`}
                    >
                      Query identity
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
          {result.unavailable.length > 0 && (
            <div className="qdb-discovery-unavailable" data-testid="discovery-unavailable">
              {result.unavailable.map((entry) => (
                <div key={entry.kind} className="qdb-station-row">
                  <span className="qdb-tag qdb-tag--warn">{entry.kind} unavailable</span>
                  <span className="qdb-station-path">{entry.reason}</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}

/**
 * Station Builder ("Create with Assistant"). Consumes ONLY the real contract:
 *  - station.assistant.catalog → source identity (repository revision, QCoDeS
 *    version, schema path+hash), canonical/safe starter examples,
 *    verifiedExampleDrivers, and the safety policy,
 *  - station.draft.validate → per-field issues, readiness, validatedHash,
 *  - station.create → persists only with a matching validatedHash (TOCTOU).
 * Drafts start from safeStarterYaml — the canonical example's initial_value
 * writes hardware at QCoDeS load time, so it is never pre-filled.
 */
export function StationBuilder() {
  const store = useDesktopStore();
  const { assistant } = useDesktopState();
  const [showCanonical, setShowCanonical] = useState(false);

  useEffect(() => {
    if (!assistant.catalog && !assistant.catalogLoading) void store.loadAssistantCatalog();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { catalog, draft, validation } = assistant;

  const submitValidate = (event: FormEvent) => {
    event.preventDefault();
    void store.validateAssistantDraft();
  };

  return (
    <section className="qdb-panel-subform qdb-builder" data-testid="station-builder">
      <h3 className="qdb-panel-title">Create with Assistant</h3>
      <ResourceDiscovery />

      {assistant.catalogLoading && <p className="qdb-home-hint">Loading assistant catalog…</p>}
      {catalog && (
        <div className="qdb-builder-source" data-testid="builder-source">
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Source</span>
            <code data-testid="builder-revision">
              {catalog.source.sourceKind === "pinned-git-ref"
                ? `${catalog.source.repositoryPath.split("/").pop()}:${catalog.source.repositoryRef}@${catalog.source.revision.slice(0, 7)}`
                : `Bundled audited snapshot@${catalog.source.revision.slice(0, 7)}`}
            </code>
            <span className="qdb-inst-key qdb-inst-key--gap">file SHA-256</span>
            <code data-testid="builder-source-hash">{catalog.source.stationExampleHash.slice(0, 12)}</code>
          </div>
          {catalog.source.fallbackReason && (
            <p className="qdb-panel-note" data-testid="builder-source-fallback">{catalog.source.fallbackReason}</p>
          )}
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">QCoDeS</span>
            <code>{catalog.source.qcodesVersion}</code>
            <span className="qdb-inst-key qdb-inst-key--gap">schema</span>
            <code data-testid="builder-schema">
              {catalog.source.qcodesSchemaPath.split("/").pop()} · {catalog.source.qcodesSchemaHash.slice(0, 12)}
            </code>
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Verified drivers</span>
            <span data-testid="builder-drivers">
              {catalog.verifiedExampleDrivers.map((driver) => `${driver.instrumentName} (${driver.type.split(".").pop()})`).join(", ")}
            </span>
          </div>
          <p className="qdb-panel-note" data-testid="builder-policy">{catalog.safetyPolicy.explanation}</p>
        </div>
      )}

      <form onSubmit={submitValidate} data-testid="builder-form">
        <label className="qdb-field">
          <span>Station name</span>
          <input
            className="qdb-input"
            value={draft.name}
            onChange={(event) => store.setAssistantDraft({ name: event.target.value })}
            placeholder="My lab Station"
            aria-label="Station name"
            data-testid="builder-name"
          />
        </label>
        <label className="qdb-field">
          <span>station.yaml (safe starter — no implicit initial_value writes)</span>
          <textarea
            className="qdb-input qdb-builder-yaml"
            rows={10}
            value={draft.stationYaml}
            onChange={(event) => store.setAssistantDraft({ stationYaml: event.target.value })}
            aria-label="Station YAML draft"
            data-testid="builder-yaml"
          />
        </label>
        <label className="qdb-field">
          <span>station.control.json (optional Desktop-owned safety descriptor)</span>
          <textarea
            className="qdb-input qdb-builder-yaml"
            rows={10}
            value={draft.controlDescriptorJson}
            onChange={(event) => store.setAssistantDraft({ controlDescriptorJson: event.target.value })}
            placeholder={'{\n  "schemaVersion": "qdevbot.station-control/1",\n  "health": { "readbacks": [], "identityQueries": [] },\n  "safetyProvider": { ... }\n}'}
            aria-label="Station control descriptor"
            data-testid="builder-control-descriptor"
          />
          <span className="qdb-panel-note" data-testid="builder-control-policy">
            This file is a separate QDevBot Desktop contract, not part of QCoDeS station.yaml or InstrMCP. Leave it
            blank for an analysis-only Station. Hardware control remains blocked unless the exact provider revision
            and driver have been independently reviewed and installed.
          </span>
        </label>
        {catalog && (
          <button
            type="button"
            className="qdb-button"
            onClick={() => setShowCanonical(!showCanonical)}
            data-testid="builder-show-canonical"
          >
            {showCanonical ? "Hide canonical example" : "View canonical example (read-only)"}
          </button>
        )}
        {showCanonical && catalog && (
          <pre className="qdb-builder-canonical" data-testid="builder-canonical">
            {catalog.canonicalExampleYaml}
          </pre>
        )}
        <div className="qdb-panel-actions">
          <button className="qdb-button" type="submit" disabled={assistant.validating} data-testid="builder-validate">
            {assistant.validating ? "Validating…" : "Validate draft"}
          </button>
          <button
            className="qdb-button qdb-button--primary"
            type="button"
            disabled={!validation?.importable || !validation.validatedHash || assistant.creating}
            onClick={() => store.createAssistantStation()}
            data-testid="builder-create"
          >
            {assistant.creating ? "Creating…" : "Create Station"}
          </button>
        </div>
      </form>

      {validation && (
        <div className="qdb-builder-validation" data-testid="builder-validation">
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Result</span>
            <span className={`qdb-tag ${validation.importable ? "qdb-tag--ok" : "qdb-tag--warn"}`} data-testid="builder-importable">
              {validation.importable ? "importable" : "not importable"}
            </span>
            <span
              className={`qdb-tag ${validation.controlReadiness === "ready" ? "qdb-tag--ok" : "qdb-tag--warn"}`}
              data-testid="builder-readiness"
            >
              {validation.controlReadiness}
            </span>
            {validation.validatedHash && (
              <code className="qdb-builder-hash" data-testid="builder-hash">
                hash {validation.validatedHash.slice(0, 12)}
              </code>
            )}
          </div>
          {validation.instruments.length > 0 && (
            <ul className="qdb-station-list" data-testid="builder-instruments">
              {validation.instruments.map((instrument) => (
                <li key={instrument.name} className="qdb-station-row">
                  <span className="qdb-station-name">{instrument.name}</span>
                  <span className="qdb-station-path">{instrument.driverType}</span>
                  <span className="qdb-tag">
                    {instrument.driverImportStatus === "not-probed" ? "not probed" : instrument.driverImportStatus}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {validation.issues.length > 0 && (
            <ul className="qdb-builder-issues" data-testid="builder-issues">
              {validation.issues.map((issue, index) => (
                <li key={index} className={issue.severity === "error" ? "qdb-error-text" : "qdb-text-busy"}>
                  [{issue.code}] {issue.path}: {issue.message}
                </li>
              ))}
            </ul>
          )}
          <p className="qdb-panel-note" data-testid="builder-noexec">
            Static validation only — no user driver code was executed
            {validation.userDriverCodeExecuted === false ? "" : " (unexpected)"}; hardware I/O never happens here.
          </p>
        </div>
      )}
    </section>
  );
}
