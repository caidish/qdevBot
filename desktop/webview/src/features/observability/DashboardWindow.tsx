import { useState, type FormEvent } from "react";
import { useDesktopState, useDesktopStore, type DashboardCard } from "../../state/desktop-store";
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
  const { dashboard, selection } = useDesktopState();
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<DashboardCard["kind"]>("progress");
  const [title, setTitle] = useState("");
  const [source, setSource] = useState("");
  const [templateName, setTemplateName] = useState("");

  const submitCard = (event: FormEvent) => {
    event.preventDefault();
    if (!title.trim() || !source.trim()) return;
    store.addDashboardCard(kind, title.trim(), source.trim());
    setTitle("");
    setSource("");
    setAdding(false);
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
            <button className="qdb-button" onClick={() => setAdding(!adding)} data-testid="dashboard-add-toggle">
              + Card
            </button>
          </div>

          <form className="qdb-dash-template" onSubmit={(event) => {
            event.preventDefault();
            if (templateName.trim()) void store.saveDashboardLayout(undefined, templateName.trim());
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

          {adding && (
            <form className="qdb-dash-add" onSubmit={submitCard} data-testid="dashboard-add-form">
              <select
                className="qdb-input"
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
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder="Card title"
                aria-label="Card title"
                data-testid="dashboard-add-title"
              />
              <input
                className="qdb-input"
                value={source}
                onChange={(event) => setSource(event.target.value)}
                placeholder={CARD_KINDS.find((option) => option.value === kind)?.hint}
                aria-label="Card source"
                data-testid="dashboard-add-source"
              />
              <button className="qdb-button qdb-button--primary" type="submit">
                Add
              </button>
            </form>
          )}

          {dashboard.loading ? (
            <p className="qdb-empty-hint">Loading layout…</p>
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
        </>
      )}
    </FloatingWindow>
  );
}
