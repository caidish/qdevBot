import { useEffect, useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";
import { FloatingWindow } from "./FloatingWindow";

const STALE_AFTER_MS = 30_000;

function healthDot(health?: string): string {
  return health === "healthy" ? "ok" : health === "degraded" ? "busy" : health === "failed" ? "danger" : "muted";
}

function effectiveHealth(
  health: "healthy" | "degraded" | "failed" | "unknown" | undefined,
  stale: boolean,
  connected: boolean,
): "healthy" | "degraded" | "failed" | "unknown" {
  if (!connected) return "failed";
  if (stale && health !== "failed") return "degraded";
  return health ?? "unknown";
}

function formatValue(value: string | number | boolean | null): string {
  if (value === null) return "—";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toPrecision(4);
  return String(value);
}

function parameterLimits(
  limits: Record<string, string | number | boolean | null> | undefined,
  parameter: string,
): Array<[string, string | number | boolean | null]> {
  if (!limits) return [];
  const keys = new Set([parameter, `${parameter}.min`, `${parameter}.max`, `${parameter}_min`, `${parameter}_max`]);
  return Object.entries(limits).filter(([key]) => keys.has(key));
}

function unmatchedLimits(
  limits: Record<string, string | number | boolean | null> | undefined,
  parameters: string[],
): Array<[string, string | number | boolean | null]> {
  if (!limits) return [];
  const matched = new Set(parameters.flatMap((parameter) => parameterLimits(limits, parameter).map(([key]) => key)));
  return Object.entries(limits).filter(([key]) => !matched.has(key));
}

/**
 * Instrument List floating window — strictly read-only. Shows connection and
 * health state, key live readings with limits, and the last-update time with
 * a stale marker. It offers no parameter writes (PRD).
 */
export function InstrumentListWindow() {
  const store = useDesktopStore();
  const { instruments, measurementsByExperiment, project, runtime, stationHealth } = useDesktopState();
  const [clock, setClock] = useState(() => Date.now());
  const entries = Object.entries(instruments.byId);
  const checkedAt = instruments.checkedAt ? new Date(instruments.checkedAt) : null;
  const controlStationId = project?.experiments.find(
    (experiment) => experiment.experimentId === runtime?.controlExperimentId,
  )?.stationId;
  useEffect(() => {
    setClock(Date.now());
    if (!checkedAt) return;
    const remaining = Math.max(0, STALE_AFTER_MS - (Date.now() - checkedAt.getTime()) + 1);
    const timer = setTimeout(() => setClock(Date.now()), remaining);
    return () => clearTimeout(timer);
  }, [instruments.checkedAt]);
  const stale = runtime?.instrMcp !== "connected" || (checkedAt ? clock - checkedAt.getTime() > STALE_AFTER_MS : true);
  const controlMeasurements = runtime?.controlExperimentId
    ? measurementsByExperiment[runtime.controlExperimentId] ?? {}
    : {};

  return (
    <FloatingWindow
      id="instrument"
      title="Instrument List"
      subtitle={runtime?.instrMcp === "connected"
        ? `Control ${runtime.controlExperimentId ?? "unassigned"} · ${runtime.controlSessionId ?? "no Session"}`
        : "InstrMCP not connected"}
      testId="instrument-window"
    >
      <div className="qdb-inst-meta" data-testid="instrument-meta">
        <span>
          Source: <code>instrument.readings / station.health</code>
        </span>
        <span className={stale ? "qdb-inst-stale" : ""} data-testid="instrument-updated">
          {checkedAt ? `Updated ${checkedAt.toLocaleTimeString()}${stale ? " · stale" : ""}` : "No readings yet"}
        </span>
        {controlStationId && (
          <button
            className="qdb-button qdb-button--compact"
            type="button"
            onClick={() => void store.checkStationHealth(controlStationId)}
            disabled={stationHealth.loading && stationHealth.stationId === controlStationId}
            data-testid="instrument-refresh"
          >
            {stationHealth.loading && stationHealth.stationId === controlStationId ? "Refreshing…" : "Refresh connection"}
          </button>
        )}
      </div>
      {entries.length === 0 && (
        <p className="qdb-empty-hint">No instruments reported yet. Readings appear once the Station health check and live streams arrive.</p>
      )}
      {Object.entries(controlMeasurements).some(([, measurement]) => measurement.progress?.status === "running") && (
        <div className="qdb-inst-tasks" data-testid="instrument-current-tasks">
          <span className="qdb-inst-key">Current Station tasks</span>
          {Object.entries(controlMeasurements)
            .filter(([, measurement]) => measurement.progress?.status === "running")
            .map(([measurementId, measurement]) => (
              <span key={measurementId}>{measurementId} · {measurement.progress!.completed}/{measurement.progress!.total}</span>
            ))}
        </div>
      )}
      {entries.map(([id, instrument]) => (
        <div key={id} className="qdb-inst-row" data-testid={`instrument-${id}`}>
          <div className="qdb-inst-head">
            <span className={`qdb-dot qdb-dot--${healthDot(effectiveHealth(instrument.health, stale, runtime?.instrMcp === "connected"))}`} />
            <b>{instrument.name ?? id}</b>
            <span className="qdb-inst-id">{id}</span>
            <span className={`qdb-inst-health qdb-text-${healthDot(effectiveHealth(instrument.health, stale, runtime?.instrMcp === "connected"))}`} data-testid={`instrument-health-${id}`}>
              {effectiveHealth(instrument.health, stale, runtime?.instrMcp === "connected")}{stale ? " · stale" : ""}
            </span>
          </div>
          {instrument.error && <div className="qdb-error-text">{instrument.error}</div>}
          {instrument.driver && (
            <div className="qdb-inst-driver" data-testid={`instrument-driver-${id}`}>
              Driver <code>{instrument.driver.type}</code>
              {instrument.driver.version ? ` · ${instrument.driver.version}` : ""}
              {instrument.driver.revision ? <> · <code>{instrument.driver.revision.slice(0, 12)}</code></> : null}
            </div>
          )}
          <div className="qdb-inst-readings">
            {Object.entries(instrument.values).map(([key, value]) => (
              <div key={key} className="qdb-inst-reading" data-testid={`reading-${id}-${key}`}>
                <span className="qdb-inst-key">{key}</span>
                <span className="qdb-inst-value">{formatValue(value)}</span>
                {parameterLimits(instrument.limits, key).map(([limitName, limit]) => (
                  <span key={limitName} className="qdb-inst-limit">{limitName.replace(key, "").replace(/^[._]/, "") || "limit"} {formatValue(limit)}</span>
                ))}
              </div>
            ))}
            {Object.keys(instrument.values).length === 0 && <span className="qdb-empty-hint">No live values</span>}
            {unmatchedLimits(instrument.limits, Object.keys(instrument.values)).map(([key, value]) => (
              <div key={key} className="qdb-inst-reading qdb-inst-reading--limit-only">
                <span className="qdb-inst-key">limit {key}</span>
                <span className="qdb-inst-limit">{formatValue(value)}</span>
              </div>
            ))}
          </div>
          {instrument.logs && instrument.logs.length > 0 && (
            <details className="qdb-inst-logs" data-testid={`instrument-logs-${id}`}>
              <summary>Logs ({instrument.logs.length})</summary>
              {instrument.logs.slice(-10).map((entry, index) => (
                <div key={`${entry.occurredAt}-${index}`} className={`qdb-inst-log qdb-inst-log--${entry.level}`}>
                  <time>{new Date(entry.occurredAt).toLocaleTimeString()}</time> {entry.message}
                </div>
              ))}
            </details>
          )}
        </div>
      ))}
    </FloatingWindow>
  );
}
