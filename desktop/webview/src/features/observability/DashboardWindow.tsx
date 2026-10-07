import { useEffect, useState, type FormEvent } from "react";
import {
  LIVE_MEASUREMENT_LIMIT,
  useDesktopState,
  useDesktopStore,
  type DashboardCard,
  type MeasurementState,
} from "../../state/desktop-store";
import { DashboardCardView } from "./DashboardCard";
import { FloatingWindow } from "./FloatingWindow";

const CARD_KINDS: Array<{ value: DashboardCard["kind"]; label: string }> = [
  { value: "progress", label: "Measurement progress" },
  { value: "time-series", label: "Time trace" },
  { value: "map-2d", label: "2D map" },
  { value: "status", label: "Status" },
  { value: "reading", label: "Instrument reading" },
];

function formatParameterOption(
  path: string,
  metadata?: { alias?: string; label?: string; unit?: string },
): string {
  const names = [...new Set([metadata?.label, metadata?.alias].filter((value): value is string => Boolean(value)))];
  return [names.join(" · "), path, metadata?.unit ? `[${metadata.unit}]` : ""].filter(Boolean).join(" · ");
}

function automaticLiveCards(measurements: MeasurementState): DashboardCard[] {
  const latest = Object.entries(measurements)
    .filter(([, measurement]) => measurement.progress || measurement.map || Object.keys(measurement.series).length > 0)
    .at(-1);
  if (!latest) return [];
  const [measurementId, measurement] = latest;
  const cards: DashboardCard[] = [];
  if (measurement.progress) {
    cards.push({
      cardId: "automatic-progress",
      kind: "progress",
      title: "Measurement progress",
      source: `measurement:${measurementId}`,
      position: { x: 0, y: cards.length, width: 1, height: 1 },
    });
  }
  for (const [index, channel] of Object.keys(measurement.series).slice(0, 2).entries()) {
    cards.push({
      cardId: `automatic-series-${index}`,
      kind: "time-series",
      title: channel,
      source: `measurement:${measurementId}#${channel}`,
      position: { x: 0, y: cards.length, width: 1, height: 1 },
    });
  }
  if (measurement.map) {
    cards.push({
      cardId: "automatic-map",
      kind: "map-2d",
      title: `${measurement.map.xChannel} × ${measurement.map.yChannel} → ${measurement.map.valueChannel}`,
      source: `measurement:${measurementId}`,
      position: { x: 0, y: cards.length, width: 1, height: 1 },
    });
  }
  return cards;
}

/**
 * Real-time Measurement Dashboard floating window. Cards render live from
 * measurement.* / instrument.readings events. The layout belongs to the
 * Experiment: loaded via dashboard.layout.get on selection, saved (named or
 * as a reusable template) via dashboard.layout.save. The Agent never mutates
 * a saved layout silently — all changes are explicit user actions.
 */
export function DashboardWindow() {
  const store = useDesktopStore();
  const {
    dashboard,
    dashboardTemplates,
    dashboardTemplatesLoading,
    instrMcpConfig,
    instruments,
    measurements,
    measurementRetention,
    runtime,
    selection,
    windows,
  } = useDesktopState();
  const [adding, setAdding] = useState(false);
  const [kind, setKind] = useState<DashboardCard["kind"]>("progress");
  const [title, setTitle] = useState("");
  const [instrumentId, setInstrumentId] = useState("");
  const [parameter, setParameter] = useState("");
  const [measurementId, setMeasurementId] = useState("");
  const [channel, setChannel] = useState("");
  const [mapSourceMode, setMapSourceMode] = useState<"station" | "measurement">("station");
  const [mapX, setMapX] = useState("");
  const [mapY, setMapY] = useState("");
  const [mapValue, setMapValue] = useState("");
  const [statusSource, setStatusSource] = useState("station:current");
  const [templateName, setTemplateName] = useState("");
  const [selectedTemplateId, setSelectedTemplateId] = useState("");
  const [overwriteTemplateName, setOverwriteTemplateName] = useState<string | null>(null);
  const [cardError, setCardError] = useState<string | null>(null);
  useEffect(() => {
    if (windows.dashboard.open && selection.sessionId && runtime?.agent === "ready") {
      void store.loadInstrMcpConfig();
    }
  }, [runtime?.agent, selection.sessionId, store, windows.dashboard.open]);
  useEffect(() => {
    if (
      windows.dashboard.open
      && dashboard.experimentId
      && runtime?.controlExperimentId === dashboard.experimentId
    ) {
      store.syncDashboardReadbacks(dashboard.experimentId, dashboard.cards);
    }
  }, [dashboard.cards, dashboard.experimentId, runtime?.controlExperimentId, store, windows.dashboard.open]);

  const configuredInstruments = instrMcpConfig.config?.instruments ?? [];
  const instrumentOptions = [...new Set([
    ...configuredInstruments.map((instrument) => instrument.name),
    ...Object.keys(instruments.byId),
  ])].map((id) => {
    const configured = configuredInstruments.find((instrument) => instrument.name === id);
    const live = instruments.byId[id];
    return {
      id,
      label: live?.name && live.name !== id ? `${live.name} (${id})` : id,
      parameters: [...new Set([
        ...(configured?.parameters ?? []),
        ...Object.keys(live?.values ?? {}),
      ])],
      parameterMetadata: configured?.parameterMetadata ?? {},
    };
  });
  const selectedInstrument = instrumentOptions.find((instrument) => instrument.id === instrumentId)
    ?? instrumentOptions[0];
  const selectedParameter = selectedInstrument?.parameters.includes(parameter)
    ? parameter
    : selectedInstrument?.parameters[0] ?? "";
  const measurementEntries = Object.entries(measurements);
  const measurementCandidates = kind === "progress"
    ? measurementEntries.filter(([, measurement]) => measurement.progress)
    : kind === "time-series"
      ? measurementEntries.filter(([, measurement]) => Object.keys(measurement.series).length > 0)
      : kind === "map-2d"
        ? measurementEntries.filter(([, measurement]) => measurement.map)
        : measurementEntries;
  const selectedMeasurement = measurementCandidates.find(([id]) => id === measurementId)
    ?? measurementCandidates[0];
  const selectedMeasurementId = selectedMeasurement?.[0] ?? "";
  const selectedMeasurementState = selectedMeasurement?.[1];
  const seriesChannels = Object.keys(selectedMeasurementState?.series ?? {});
  const selectedChannel = seriesChannels.includes(channel) ? channel : seriesChannels[0] ?? "";
  const map = selectedMeasurementState?.map;
  const stationParameters = instrumentOptions.flatMap((instrument) => instrument.parameters
    .filter((candidate) => candidate !== "IDN")
    .map((candidate) => ({
      value: `${instrument.id}#${candidate}`,
      label: `${instrument.label} · ${formatParameterOption(candidate, instrument.parameterMetadata[candidate])}`,
    })));
  const selectedMapX = stationParameters.some((candidate) => candidate.value === mapX)
    ? mapX
    : stationParameters[0]?.value ?? "";
  const selectedMapY = stationParameters.some((candidate) => candidate.value === mapY && candidate.value !== selectedMapX)
    ? mapY
    : stationParameters.find((candidate) => candidate.value !== selectedMapX)?.value ?? "";
  const selectedMapValue = stationParameters.some((candidate) => (
    candidate.value === mapValue && candidate.value !== selectedMapX && candidate.value !== selectedMapY
  ))
    ? mapValue
    : stationParameters.find((candidate) => candidate.value !== selectedMapX && candidate.value !== selectedMapY)?.value ?? "";
  const mapYParameters = stationParameters.filter((candidate) => candidate.value !== selectedMapX);
  const mapValueParameters = stationParameters.filter((candidate) => (
    candidate.value !== selectedMapX && candidate.value !== selectedMapY
  ));
  const automaticCards = dashboard.cards.length === 0 ? automaticLiveCards(measurements) : [];
  const visibleCards = dashboard.cards.length > 0 ? dashboard.cards : automaticCards;

  let source = "";
  let defaultTitle = "";
  if (kind === "reading" && selectedInstrument && selectedParameter) {
    source = `instrument:${selectedInstrument.id}#${selectedParameter}`;
    defaultTitle = `${selectedInstrument.label} · ${formatParameterOption(
      selectedParameter,
      selectedInstrument.parameterMetadata[selectedParameter],
    )}`;
  } else if (kind === "progress" && selectedMeasurementId) {
    source = `measurement:${selectedMeasurementId}`;
    defaultTitle = `${selectedMeasurementId} progress`;
  } else if (kind === "time-series" && selectedMeasurementId && selectedChannel) {
    source = `measurement:${selectedMeasurementId}#${selectedChannel}`;
    defaultTitle = selectedChannel;
  } else if (kind === "map-2d" && mapSourceMode === "measurement" && selectedMeasurementId && map) {
    source = `measurement:${selectedMeasurementId}`;
    defaultTitle = `${map.xChannel} × ${map.yChannel} → ${map.valueChannel}`;
  } else if (kind === "map-2d" && mapSourceMode === "station" && selectedMapX && selectedMapY && selectedMapValue) {
    source = `mapping:${[selectedMapX, selectedMapY, selectedMapValue].map(encodeURIComponent).join("|")}`;
    defaultTitle = `${selectedMapX} × ${selectedMapY} → ${selectedMapValue}`;
  } else if (kind === "status") {
    source = statusSource;
    defaultTitle = statusSource === "station:current"
      ? "Station status"
      : statusSource.startsWith("instrument:")
        ? `${statusSource.slice("instrument:".length)} status`
        : `${statusSource.slice("measurement:".length)} status`;
  }

  const commitCard = () => {
    if (!source) {
      setCardError(
        kind === "map-2d"
          ? "Choose two Station sweep parameters and one measured value, or select an existing 2D measurement."
          : kind === "time-series"
            ? "No measured channel is available yet. Run or load a measurement first."
            : kind === "progress"
              ? "No measurement run is available yet. Start a measurement first."
              : "No instrument parameter is available from the current Station.",
      );
      return;
    }
    store.addDashboardCard(kind, title.trim() || defaultTitle, source);
    setCardError(null);
    setTitle("");
    setAdding(false);
  };
  const submitCard = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    commitCard();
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

          <details className="qdb-dash-layout-settings">
            <summary>Layout and templates</summary>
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
          </details>

          {adding && (
            <form className="qdb-dash-add" onSubmit={submitCard} data-testid="dashboard-add-form">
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
                    {option.label}
                  </option>
                ))}
              </select>
              <input
                className="qdb-input"
                value={title}
                onChange={(event) => setTitle(event.target.value)}
                placeholder={defaultTitle ? `Optional title · ${defaultTitle}` : "Optional card title"}
                aria-label="Card title"
                data-testid="dashboard-add-title"
              />
              <div className="qdb-dash-source-picker" data-testid="dashboard-add-source">
                {kind === "reading" && (
                  <>
                    <label>
                      Instrument
                      <select
                        className="qdb-input"
                        value={selectedInstrument?.id ?? ""}
                        onChange={(event) => {
                          setInstrumentId(event.target.value);
                          setParameter("");
                          setCardError(null);
                        }}
                        data-testid="dashboard-source-instrument"
                      >
                        {instrumentOptions.length === 0 && <option value="">No instruments available</option>}
                        {instrumentOptions.map((instrument) => (
                          <option key={instrument.id} value={instrument.id}>{instrument.label}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Parameter
                      <select
                        className="qdb-input"
                        value={selectedParameter}
                        onChange={(event) => {
                          setParameter(event.target.value);
                          setCardError(null);
                        }}
                        data-testid="dashboard-source-parameter"
                      >
                        {!selectedInstrument || selectedInstrument.parameters.length === 0
                          ? <option value="">No parameters available</option>
                          : selectedInstrument.parameters.map((candidate) => (
                            <option key={candidate} value={candidate}>
                              {formatParameterOption(candidate, selectedInstrument.parameterMetadata[candidate])}
                            </option>
                          ))}
                      </select>
                      <span className="qdb-panel-note">
                        While this card is present in the active control Experiment, QDevBot requests a fresh read of
                        this parameter on each Dashboard refresh. It never writes the parameter.
                      </span>
                    </label>
                  </>
                )}
                {kind === "map-2d" && (
                  <label>
                    Data source
                    <select
                      className="qdb-input"
                      value={mapSourceMode}
                      onChange={(event) => {
                        setMapSourceMode(event.target.value as "station" | "measurement");
                        setCardError(null);
                      }}
                      data-testid="dashboard-map-source-mode"
                    >
                      <option value="station">Current Station parameters</option>
                      <option value="measurement">Existing 2D measurement</option>
                    </select>
                  </label>
                )}
                {(kind === "progress" || kind === "time-series" || (kind === "map-2d" && mapSourceMode === "measurement")) && (
                  <label>
                    Measurement
                    <select
                      className="qdb-input"
                      value={selectedMeasurementId}
                      onChange={(event) => {
                        setMeasurementId(event.target.value);
                        setChannel("");
                        setCardError(null);
                      }}
                      data-testid="dashboard-source-measurement"
                    >
                      {measurementCandidates.length === 0 && (
                        <option value="">
                          {kind === "map-2d" ? "No 2D measurements available" : "No measurements available"}
                        </option>
                      )}
                      {measurementCandidates.map(([id, measurement]) => (
                        <option key={id} value={id}>
                          {kind === "map-2d" && measurement.map
                            ? `${id} · ${measurement.map.xChannel} × ${measurement.map.yChannel} → ${measurement.map.valueChannel}`
                            : id}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {kind === "map-2d" && mapSourceMode === "station" && (
                  <>
                    {([
                      ["X sweep", selectedMapX, setMapX, "dashboard-map-x", stationParameters],
                      ["Y sweep", selectedMapY, setMapY, "dashboard-map-y", mapYParameters],
                      ["Measured value", selectedMapValue, setMapValue, "dashboard-map-value", mapValueParameters],
                    ] as const).map(([label, value, setter, testId, options]) => (
                      <label key={testId}>
                        {label}
                        <select
                          className="qdb-input"
                          value={value}
                          onChange={(event) => {
                            setter(event.target.value);
                            setCardError(null);
                          }}
                          data-testid={testId}
                        >
                          {!value && (
                            <option value="">
                              {stationParameters.length === 0 ? "No Station parameters available" : "Choose a different parameter"}
                            </option>
                          )}
                          {options.map((candidate) => (
                            <option key={candidate.value} value={candidate.value}>{candidate.label}</option>
                          ))}
                        </select>
                      </label>
                    ))}
                    {stationParameters.length > 0 && stationParameters.length < 3 && (
                      <p className="qdb-panel-note qdb-text-warning" role="status" data-testid="dashboard-map-insufficient-parameters">
                        This Station exposes only {stationParameters.length} parameter{stationParameters.length === 1 ? "" : "s"}.
                        A Station-parameter map needs two different sweep parameters and one different measured value.
                        After a measurement creates 2D data, you can also choose Existing 2D measurement above.
                      </p>
                    )}
                  </>
                )}
                {kind === "time-series" && (
                  <label>
                    Measured quantity
                    <select
                      className="qdb-input"
                      value={selectedChannel}
                      onChange={(event) => {
                        setChannel(event.target.value);
                        setCardError(null);
                      }}
                      data-testid="dashboard-source-channel"
                    >
                      {seriesChannels.length === 0 && <option value="">No channels available</option>}
                      {seriesChannels.map((candidate) => (
                        <option key={candidate} value={candidate}>{candidate}</option>
                      ))}
                    </select>
                  </label>
                )}
                {kind === "map-2d" && mapSourceMode === "measurement" && map && (
                  <p className="qdb-panel-note" data-testid="dashboard-map-axes">
                    X: <b>{map.xChannel}</b> · Y: <b>{map.yChannel}</b> · Color: <b>{map.valueChannel}</b>
                  </p>
                )}
                {kind === "status" && (
                  <label>
                    Status to show
                    <select
                      className="qdb-input"
                      value={statusSource}
                      onChange={(event) => {
                        setStatusSource(event.target.value);
                        setCardError(null);
                      }}
                      data-testid="dashboard-source-status"
                    >
                      <option value="station:current">Current Station</option>
                      {instrumentOptions.map((instrument) => (
                        <option key={`instrument:${instrument.id}`} value={`instrument:${instrument.id}`}>
                          Instrument · {instrument.label}
                        </option>
                      ))}
                      {measurementEntries.map(([id]) => (
                        <option key={`measurement:${id}`} value={`measurement:${id}`}>Measurement · {id}</option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
              <button className="qdb-button qdb-button--primary" type="submit" disabled={!source}>
                Add
              </button>
              {cardError && <p className="qdb-error-text" role="alert" data-testid="dashboard-add-error">{cardError}</p>}
            </form>
          )}

          {dashboard.loading ? (
            <p className="qdb-empty-hint" data-testid="dashboard-loading">Loading layout…</p>
          ) : visibleCards.length === 0 ? (
            <p className="qdb-empty-hint" data-testid="dashboard-empty">
              No cards yet. Add a progress, time-series, 2D map, status, or reading card bound to a live source.
            </p>
          ) : (
            <div className="qdb-dash-grid" data-testid="dashboard-grid">
              {visibleCards.map((card) => (
                <div key={card.cardId} className={`qdb-dash-cell qdb-dash-cell--${card.kind}`}>
                  {dashboard.cards.length > 0 && (
                    <button
                      className="qdb-card-remove"
                      onClick={() => store.removeDashboardCard(card.cardId)}
                      aria-label={`Remove card ${card.title}`}
                      data-testid={`card-remove-${card.cardId}`}
                    >
                      ×
                    </button>
                  )}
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
