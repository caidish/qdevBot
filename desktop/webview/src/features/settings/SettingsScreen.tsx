import { useEffect, useState, type FormEvent } from "react";
import { useDesktopState, useDesktopStore, type DesktopThinkingLevel } from "../../state/desktop-store";
import { RuntimeSetupSection } from "./RuntimeSetupSection";
import { DESKTOP_SCHEMA_VERSION } from "../../transport/types";

const EFFORT_LEVELS: DesktopThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh"];

/**
 * Settings information architecture (PRD gap matrix R07–R10):
 *  1. Providers (BYOK) — save/verify/edit; removal awaits a contract method.
 *  2. Runtime setup — managed runtime status/install/repair and environments (RuntimeSetupSection).
 *  3. InstrMCP & endpoints — read-only Station diagnostics.
 *  4. Diagnostics, privacy, updates — no-telemetry statement and versions.
 * Credentials are never echoed back after saving.
 */
export function SettingsScreen() {
  const store = useDesktopStore();
  const { settings, runtime, stations, settingsSection } = useDesktopState();
  const [provider, setProvider] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [effort, setEffort] = useState<DesktopThinkingLevel>(settings.thinkingLevel);
  const [formError, setFormError] = useState<string | null>(null);
  const [verifying, setVerifying] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  useEffect(() => {
    setEffort(settings.thinkingLevel);
  }, [settings.thinkingLevel]);

  useEffect(() => {
    void store.loadStations();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!settingsSection) return;
    const section = document.querySelector<HTMLElement>(`[data-settings-section="${settingsSection}"]`);
    section?.scrollIntoView({ block: "start" });
    section?.focus({ preventScroll: true });
  }, [settingsSection]);

  const selectModel = (reference: string) => {
    setDefaultModel(reference);
    const selected = settings.models.find((model) => `${model.provider}/${model.modelId}` === reference);
    if (selected) setProvider(selected.provider);
  };

  const editProvider = (name: string, existingBaseUrl?: string) => {
    setProvider(name);
    setBaseUrl(existingBaseUrl ?? "");
    setApiKey("");
    setFormError(null);
  };

  const verifyProvider = async (name: string) => {
    setVerifying(name);
    await store.verifyProvider(name);
    setVerifying(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!provider.trim() || !apiKey.trim() || !defaultModel.trim()) {
      setFormError("Provider, API key, and default model are required.");
      return;
    }
    setFormError(null);
    const saved = await store.saveProvider({
      provider: provider.trim(),
      baseUrl: baseUrl.trim() || undefined,
      apiKey: apiKey.trim(),
      defaultModel: defaultModel.trim(),
      thinkingLevel: effort,
    });
    if (saved) {
      setProvider("");
      setBaseUrl("");
      setApiKey("");
      setDefaultModel("");
    }
  };

  return (
    <div className="qdb-center-page">
      <div className="qdb-settings">
        <div className="qdb-settings-head">
          <button className="qdb-button" onClick={store.showWelcome} data-testid="settings-back">
            ← Back
          </button>
          <h1>Settings</h1>
        </div>

        {settings.error && (
          <p className="qdb-error-text" role="alert" data-testid="settings-error">
            {settings.error}
          </p>
        )}

        {/* 1 — Providers (BYOK) */}
        <section className="qdb-settings-section" data-testid="settings-providers">
          <h2>Model providers</h2>
          {settings.loading ? (
            <p className="qdb-settings-hint">Loading…</p>
          ) : settings.providers.length === 0 ? (
            <p className="qdb-settings-hint">No provider configured yet. Add one below to enable the Agent.</p>
          ) : (
            <ul className="qdb-provider-list">
              {settings.providers.map((entry) => (
                <li key={entry.provider} className="qdb-provider-row" data-testid={`provider-${entry.provider}`}>
                  <span className={`qdb-dot qdb-dot--${entry.hasCredential ? "ok" : "busy"}`} />
                  <span className="qdb-provider-name">{entry.provider}</span>
                  <span className="qdb-provider-url">{entry.baseUrl ?? "default endpoint"}</span>
                  <span className={`qdb-tag ${entry.hasCredential ? "qdb-tag--ok" : "qdb-tag--warn"}`}>
                    {entry.hasCredential ? "key stored" : "key missing"}
                  </span>
                  <button className="qdb-button" onClick={() => editProvider(entry.provider, entry.baseUrl)}>
                    Edit
                  </button>
                  <button
                    className="qdb-button"
                    onClick={() => verifyProvider(entry.provider)}
                    disabled={verifying !== null}
                    data-testid={`verify-${entry.provider}`}
                  >
                    {verifying === entry.provider ? "Verifying…" : "Verify"}
                  </button>
                  {confirmRemove === entry.provider ? (
                    <button
                      className="qdb-button qdb-button--danger"
                      onClick={async () => {
                        setConfirmRemove(null);
                        await store.removeProvider(entry.provider);
                      }}
                      data-testid={`remove-confirm-${entry.provider}`}
                    >
                      Confirm remove
                    </button>
                  ) : (
                    <button
                      className="qdb-button"
                      onClick={() => setConfirmRemove(entry.provider)}
                      data-testid={`remove-${entry.provider}`}
                    >
                      Remove
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="qdb-settings-hint qdb-settings-default-model" data-testid="settings-current">
            {settings.defaultModel ? (
              <>
                Default model: <code>{settings.defaultModel}</code> · effort: <code>{settings.thinkingLevel}</code>
              </>
            ) : (
              "No default model configured."
            )}
          </p>
        </section>

        <form className="qdb-settings-section" onSubmit={submit} data-testid="save-provider-form">
          <h2>Add or update a provider</h2>
          <p className="qdb-settings-hint">
            Keys are stored in ~/.qdevbot/config/ with current-user-only permissions, in the portable QDevBot config
            format. They never appear in Projects, notebooks, Station profiles, logs, or audit records.
          </p>
          <div className="qdb-settings-grid">
            <label className="qdb-field">
              <span>Provider</span>
              <input
                className="qdb-input"
                value={provider}
                onChange={(event) => setProvider(event.target.value)}
                placeholder="anthropic"
                aria-label="Provider"
              />
            </label>
            <label className="qdb-field">
              <span>Base URL (optional)</span>
              <input
                className="qdb-input"
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder="https://api.anthropic.com"
                aria-label="Base URL"
              />
            </label>
            <label className="qdb-field">
              <span>API key</span>
              <input
                className="qdb-input"
                type="password"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={provider ? "leave unchanged if blank is not allowed — re-enter to rotate" : "sk-…"}
                aria-label="API key"
              />
            </label>
            <label className="qdb-field">
              <span>Default model</span>
              <select
                className="qdb-input"
                value={defaultModel}
                onChange={(event) => selectModel(event.target.value)}
                aria-label="Default model"
                data-testid="settings-model-select"
              >
                <option value="">Select a model…</option>
                {settings.models.map((model) => (
                  <option key={`${model.provider}/${model.modelId}`} value={`${model.provider}/${model.modelId}`}>
                    {model.name} ({model.provider}/{model.modelId})
                  </option>
                ))}
              </select>
            </label>
            <label className="qdb-field">
              <span>Thinking effort</span>
              <select
                className="qdb-input"
                value={effort}
                onChange={(event) => setEffort(event.target.value as DesktopThinkingLevel)}
                aria-label="Thinking effort"
                data-testid="settings-effort-select"
              >
                {EFFORT_LEVELS.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {formError && (
            <p className="qdb-error-text" role="alert" data-testid="settings-form-error">
              {formError}
            </p>
          )}
          <div className="qdb-settings-actions">
            <button className="qdb-button qdb-button--primary" type="submit" disabled={settings.saving}>
              {settings.saving ? "Saving…" : "Save provider"}
            </button>
          </div>
        </form>

        {/* 2 — Runtime setup (managed runtime + environments) */}
        <RuntimeSetupSection />

        {/* 3 — InstrMCP & endpoints (read-only diagnostics) */}
        <section className="qdb-settings-section" data-testid="settings-instrmcp" data-settings-section="instrmcp" tabIndex={-1}>
          <h2>InstrMCP &amp; Stations</h2>
          {stations.length === 0 ? (
            <p className="qdb-settings-hint">No Station or endpoint registered.</p>
          ) : (
            <ul className="qdb-station-list">
              {stations.map((station) => (
                <li key={station.stationId} className="qdb-station-row" data-testid={`settings-station-${station.stationId}`}>
                  <span className={`qdb-dot qdb-dot--${station.health === "healthy" ? "ok" : station.health === "degraded" ? "busy" : station.health === "failed" ? "danger" : "muted"}`} />
                  <span className="qdb-station-name">{station.name}</span>
                  <span className="qdb-tag">{station.stationType}</span>
                  <span className={`qdb-tag ${station.controlReadiness === "ready" ? "qdb-tag--ok" : "qdb-tag--warn"}`}>
                    {station.controlReadiness}
                  </span>
                  <span className="qdb-station-health">{station.health}</span>
                </li>
              ))}
            </ul>
          )}
          <p className="qdb-panel-note">
            Read-only diagnostics. Remote endpoints are user-managed infrastructure; failed health or security checks
            surface here and in notifications. Credentials are never displayed.
          </p>
        </section>

        {/* 4 — Diagnostics, privacy, updates */}
        <section className="qdb-settings-section" data-testid="settings-diagnostics" data-settings-section="diagnostics" tabIndex={-1}>
          <h2>Diagnostics, privacy &amp; updates</h2>
          <div className="qdb-settings-env">
            <div className="qdb-inst-reading">
              <span className="qdb-inst-key">Telemetry</span>
              <span>None — QDevBot Desktop sends no telemetry and has no support backend.</span>
            </div>
            <div className="qdb-inst-reading">
              <span className="qdb-inst-key">Logs</span>
              <span>Raw logs stay local under the Project's .qdevbot/ directory; export arrives with the audit slice.</span>
            </div>
            <div className="qdb-inst-reading">
              <span className="qdb-inst-key">Updates</span>
              <span>Manual only — release notices never auto-install; running environments are never upgraded in place.</span>
            </div>
            <div className="qdb-inst-reading" data-testid="settings-schema-version">
              <span className="qdb-inst-key">Protocol</span>
              <code>desktop schema {DESKTOP_SCHEMA_VERSION}</code>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
