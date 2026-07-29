import { useDesktopState } from "../../state/desktop-store";
import { FloatingWindow } from "./FloatingWindow";

const STALE_AFTER_MS = 30_000;

function healthDot(health?: string): string {
  return health === "healthy" ? "ok" : health === "degraded" ? "busy" : health === "failed" ? "danger" : "muted";
}

function formatValue(value: string | number | boolean | null): string {
  if (value === null) return "—";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : value.toPrecision(4);
  return String(value);
}

/**
 * Instrument List floating window — strictly read-only. Shows connection and
 * health state, key live readings with limits, and the last-update time with
 * a stale marker. It offers no parameter writes (PRD).
 */
export function InstrumentListWindow() {
  const { instruments, runtime } = useDesktopState();
  const entries = Object.entries(instruments.byId);
  const checkedAt = instruments.checkedAt ? new Date(instruments.checkedAt) : null;
  const stale = checkedAt ? Date.now() - checkedAt.getTime() > STALE_AFTER_MS : true;

  return (
    <FloatingWindow
      id="instrument"
      title="Instrument List"
      subtitle={runtime?.instrMcp === "connected" ? "InstrMCP connected" : "InstrMCP not connected"}
      testId="instrument-window"
    >
      <div className="qdb-inst-meta" data-testid="instrument-meta">
        <span>
          Source: <code>instrument.readings / station.health</code>
        </span>
        <span className={stale ? "qdb-inst-stale" : ""} data-testid="instrument-updated">
          {checkedAt ? `Updated ${checkedAt.toLocaleTimeString()}${stale ? " · stale" : ""}` : "No readings yet"}
        </span>
      </div>
      {entries.length === 0 && (
        <p className="qdb-empty-hint">No instruments reported yet. Readings appear once the Station health check and live streams arrive.</p>
      )}
      {entries.map(([id, instrument]) => (
        <div key={id} className="qdb-inst-row" data-testid={`instrument-${id}`}>
          <div className="qdb-inst-head">
            <span className={`qdb-dot qdb-dot--${healthDot(instrument.health)}`} />
            <b>{instrument.name ?? id}</b>
            <span className="qdb-inst-id">{id}</span>
            <span className={`qdb-inst-health qdb-text-${healthDot(instrument.health)}`} data-testid={`instrument-health-${id}`}>
              {instrument.health ?? "unknown"}
            </span>
          </div>
          {instrument.error && <div className="qdb-error-text">{instrument.error}</div>}
          <div className="qdb-inst-readings">
            {Object.entries(instrument.values).map(([key, value]) => (
              <div key={key} className="qdb-inst-reading" data-testid={`reading-${id}-${key}`}>
                <span className="qdb-inst-key">{key}</span>
                <span className="qdb-inst-value">{formatValue(value)}</span>
                {instrument.limits?.[key] !== undefined && (
                  <span className="qdb-inst-limit">limit {formatValue(instrument.limits[key] ?? null)}</span>
                )}
              </div>
            ))}
            {Object.keys(instrument.values).length === 0 && <span className="qdb-empty-hint">No live values</span>}
          </div>
        </div>
      ))}
    </FloatingWindow>
  );
}
