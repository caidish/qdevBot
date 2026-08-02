import { useRef, useState, type FormEvent } from "react";
import { LIVE_MEASUREMENT_LIMIT, useDesktopState, useDesktopStore, type DashboardCard } from "../../state/desktop-store";
import { DashboardCardView } from "./DashboardCard";
import { FloatingWindow } from "./FloatingWindow";

const CARD_KINDS: Array<{ value: DashboardCard["kind"]; hint: string }> = [
  { value: "progress", hint: "measurement:<id>" },
  { value: "time-series", hint: "measurement:<id>#<channel>" },
  { value: "map-2d", hint: "measurement:<id>" },
  { value: "status", hint: "station:current" },
  { value: "reading", hint: "instrument:<id>" },
];

/**
 * Real-time Measurement Dashboard floating window. Cards render live from
 * measurement.* / instrument.readings events. The layout belongs to the
 * Experiment: loaded via dashboard.layout.get on selection, saved (named or
 * as a reusable template) via dashboard.layout.save. The Agent never mutates
 * a saved layout silently — all changes are explicit user actions.
 */
export function DashboardWindow() {
  const store = useDesktopStore();
  const { dashboard, dashboardTemplates, dashboardTemplatesLoading, measurementRetention, selection } = useDesktopState();
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<DashboardCard["kind"]>("progress");
  const [title, setTitle] = useState("");
  const [source, setSource] = useState("");
  const [templateName, setTemplateName] = useState("");
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [overwriteTemplateName, setOverwriteTemplateName] = useState<string | null>(null);
  const [cardError, setCardError] = useState<string | null>(null);
  const addFormRef = useRef<HTMLFormElement>(null);

  const commitCard = (element: HTMLFormElement | null) => {
    if (!element) return;
    const form = new FormData(element);
    const submittedKind = String(form.get("kind") ?? "") as DashboardCard["kind"];
    const submittedTitle = String(form.get("title") ?? "").trim();
    const submittedSource = String(form.get("source") ?? "").trim();
    if (!CARD_KINDS.some((candidate) => candidate.value === submittedKind) || !submittedTitle || !submittedSource) {
      setCardError("Choose a card kind, title, and live source.");
      return;
    }
    store.addDashboardCard(submittedKind, submittedTitle, submittedSource);
    setCardError(null);
    setTitle("");
    setSource("");
    setAdding(false);
  };
  const submitCard = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    commitCard(event.currentTarget);
  };

  return (
    <FloatingWindow
      id="dashboard"
      title="Measurement Dashboard"
      subtitle={dashboard.experimentId ? `Experiment layout · ${dashboard.name}${dashboard.dirty ? " (unsaved)" : ""}` : "No Experiment selected"}
      testId="dashboard-window"
    >
      {!dashboard.experimentId && (
        <p className="qdb-empty-hint" data-testid="dashboard-no-experiment">
          Select an Experiment in the Project Manager to view its dashboard layout.
        </p>
      )}
      {dashboard.experimentId && (
        <>
          <div className="qdb-dash-toolbar">
            <input
              className="qdb-input qdb-dash-name"
              value={dashboard.name}
              onChange={(event) => store.renameDashboardLayout(event.target.value)}
              aria-label="Layout name"
              data-testid="dashboard-name"
            />
            <button
              className="qdb-button"
              onClick={() => store.saveDashboardLayout()}
              disabled={dashboard.saving || !dashboard.dirty}
              data-testid="dashboard-save"
            >
              {dashboard.saving ? "Saving…" : "Save layout"}
            </button>
            <button
              className="qdb-button"
              onClick={() => setAdding(!adding)}
              disabled={dashboard.loading}
              title={dashboard.loading ? "Wait for this Experiment's layout to finish loading" : undefined}
              data-testid="dashboard-add-toggle"
            >
              + Card
            </button>
          </div>

          <form className="qdb-dash-template" data-testid="dashboard-template-form" onSubmit={async (event) => {
            event.preventDefault();
            if (!templateName.trim()) return;
            const result = await store.saveDashboardTemplate(templateName.trim());
            if (result === "overwrite-required") setOverwriteTemplateName(templateName.trim());
          }}>
            <input
              className="qdb-input"
              value={templateName}
              onChange={(event) => setTemplateName(event.target.value)}
              placeholder="Template name (reuse across Experiments)"
              aria-label="Template name"
              data-testid="dashboard-template-name"
            />
            <button className="qdb-button" type="submit" disabled={dashboard.saving || !templateName.trim()} data-testid="dashboard-save-template">
              Save as template
            </button>
            {dashboard.templateName && <span className="qdb-tag">template: {dashboard.templateName}</span>}
          </form>

          <div className="qdb-dash-template" data-testid="dashboard-template-library">
            <select
              className="qdb-input"
              value={selectedTemplateId}
              onChange={(event) => setSelectedTemplateId(event.target.value)}
              aria-label="Reusable dashboard template"
              data-testid="dashboard-template-select"
            >
              <option value="">{dashboardTemplatesLoading ? "Loading templates…" : "Choose a reusable template"}</option>
              {dashboardTemplates.map((template) => (
                <option key={template.templateId} value={template.templateId}>{template.name} · {template.cards.length} cards</option>
              ))}
            </select>
            <button
              className="qdb-button"
              disabled={!selectedTemplateId}
              onClick={() => void store.applyDashboardTemplate(selectedTemplateId)}
              data-testid="dashboard-apply-template"
            >
              Apply to this Experiment
            </button>
          </div>

          {adding && (
            <form ref={addFormRef} className="qdb-dash-add" onSubmit={submitCard} data-testid="dashboard-add-form">
              <select
                className="qdb-input"
                name="kind"
                value={kind}
                onChange={(event) => setKind(event.target.value as DashboardCard["kind"])}
                aria-label="Card kind"
                data-testid="dashboard-add-kind"
              >
                {CARD_KINDS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.value}
                  </option>
                ))}
              </select>
              <input
                className="qdb-input"
                name="title"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Card title"
                aria-label="Card title"
                data-testid="dashboard-add-title"
              />
              <input
                className="qdb-input"
                name="source"
                value={source}
                onChange={(event) => setSource(event.target.value)}
                placeholder={CARD_KINDS.find((option) => option.value === kind)?.hint}
                aria-label="Card source"
                data-testid="dashboard-add-source"
              />
              <button className="qdb-button qdb-button--primary" type="button" onClick={() => commitCard(addFormRef.current)}>
                Add
              </button>
              {cardError && <p className="qdb-error-text" role="alert" data-testid="dashboard-add-error">{cardError}</p>}
            </form>
          )}

          {dashboard.loading ? (
            <p className="qdb-empty-hint" data-testid="dashboard-loading">Loading layout…</p>
          ) : dashboard.cards.length === 0 ? (
            <p className="qdb-empty-hint" data-testid="dashboard-empty">
              No cards yet. Add a progress, time-series, 2D map, status, or reading card bound to a live source.
            </p>
          ) : (
            <div className="qdb-dash-grid" data-testid="dashboard-grid">
              {dashboard.cards.map((card) => (
                <div key={card.cardId} className="qdb-dash-cell">
                  <button
                    className="qdb-card-remove"
                    onClick={() => store.removeDashboardCard(card.cardId)}
                    aria-label={`Remove card ${card.title}`}
                    data-testid={`card-remove-${card.cardId}`}
                  >
                    ×
                  </button>
                  <DashboardCardView card={card} />
                </div>
              ))}
            </div>
          )}
          <div className="qdb-dash-foot">
            {selection.experimentId === dashboard.experimentId
              ? "Layout is isolated to this Experiment. Templates can be applied to others."
              : "Viewing the selected Experiment's layout."}
          </div>
          {measurementRetention.measurementsTruncated && (
            <div className="qdb-retention-warning" role="status" data-testid="dashboard-measurements-truncated">
              Older measurement runs are outside the live retention window — only the latest {LIVE_MEASUREMENT_LIMIT}{" "}
              runs are kept. Cards show retained runs only; use the saved data artifacts for complete history.
            </div>
          )}
        </>
      )}
      {overwriteTemplateName && (
        <div className="qdb-dialog-backdrop" role="presentation">
          <div className="qdb-dialog" role="alertdialog" aria-label="Replace Dashboard template" data-testid="dashboard-template-overwrite-confirm">
            <h3>Replace “{overwriteTemplateName}”?</h3>
            <p>This changes the reusable template. Existing Experiment layouts stay unchanged until the template is applied again.</p>
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--danger" onClick={async () => {
                const name = overwriteTemplateName;
                setOverwriteTemplateName(null);
                await store.saveDashboardTemplate(name, true);
              }} data-testid="dashboard-template-overwrite-yes">Replace template</button>
              <button className="qdb-button" onClick={() => setOverwriteTemplateName(null)} data-testid="dashboard-template-overwrite-no">Cancel</button>
            </div>
          </div>
        </div>
      )}
    </FloatingWindow>
  );
}
