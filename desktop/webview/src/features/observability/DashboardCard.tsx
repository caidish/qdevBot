import { useDesktopState, type DashboardCard, type MeasurementState } from "../../state/desktop-store";

/** Parse a persisted card source. The picker owns these internal keys; users never type them. */
export function parseCardSource(source: string): {
  kind: "measurement" | "instrument" | "mapping" | "station";
  id?: string;
  channel?: string;
  x?: string;
  y?: string;
  value?: string;
} {
  if (source.startsWith("measurement:")) {
    const [id, channel] = source.slice("measurement:".length).split("#");
    return { kind: "measurement", id, channel };
  }
  if (source.startsWith("instrument:")) {
    const [id, channel] = source.slice("instrument:".length).split("#");
    return { kind: "instrument", id, channel };
  }
  if (source.startsWith("mapping:")) {
    const [x, y, value] = source.slice("mapping:".length).split("|").map((part) => decodeURIComponent(part));
    return { kind: "mapping", x, y, value };
  }
  return { kind: "station" };
}

function channelMatches(channel: string, parameterPath: string | undefined): boolean {
  if (!parameterPath) return false;
  const parameter = parameterPath.split("#").at(-1) ?? parameterPath;
  return channel === parameterPath || channel === parameter || channel.endsWith(`.${parameter}`);
}

function displayParameter(value: string | undefined): string {
  if (!value) return "parameter";
  const normalized = value.split("#").at(-1) ?? value;
  return normalized.split(".").at(-1) ?? normalized;
}

function Sparkline({ points, testId }: { points: Array<{ x: number; y: number }>; testId: string }) {
  if (points.length < 2) return <span className="qdb-empty-hint">Waiting for data…</span>;
  const width = 220;
  const height = 56;
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  const [minX, maxX] = [Math.min(...xs), Math.max(...xs)];
  const [minY, maxY] = [Math.min(...ys), Math.max(...ys)];
  const spanX = maxX - minX || 1;
  const spanY = maxY - minY || 1;
  const path = points
    .map((point, index) => {
      const x = ((point.x - minX) / spanX) * (width - 4) + 2;
      const y = height - 2 - ((point.y - minY) / spanY) * (height - 4);
      return `${index === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const latest = points[points.length - 1]!;
  return (
    <div data-testid={testId}>
      <svg className="qdb-sparkline" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="time series">
        <path d={path} fill="none" stroke="var(--qdb-accent)" strokeWidth="1.5" />
      </svg>
      <div className="qdb-card-value">
        {latest.y.toPrecision(4)} <span className="qdb-card-unit">latest · n={points.length}</span>
      </div>
    </div>
  );
}

function HeatMap({ map, testId }: { map: NonNullable<MeasurementState[string]["map"]>; testId: string }) {
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const value of map.values) {
    if (value < min) min = value;
    if (value > max) max = value;
  }
  const span = max - min || 1;
  const maxRenderedCells = 4_096;
  const stride = Math.max(1, Math.ceil(Math.sqrt(map.values.length / maxRenderedCells)));
  const rendered: Array<{ index: number; value: number }> = [];
  for (let row = 0; row < map.height; row += stride) {
    for (let column = 0; column < map.width; column += stride) {
      const index = row * map.width + column;
      rendered.push({ index, value: map.values[index]! });
    }
  }
  const renderedWidth = Math.ceil(map.width / stride);
  return (
    <div data-testid={testId}>
      <div
        className="qdb-heatmap"
        style={{ gridTemplateColumns: `repeat(${renderedWidth}, 1fr)` }}
        role="img"
        aria-label={`2D map ${map.xChannel} × ${map.yChannel}`}
      >
        {rendered.map(({ value, index }) => {
          const t = (value - min) / span;
          return (
            <span
              key={index}
              className="qdb-heatmap-cell"
              style={{ background: `color-mix(in srgb, var(--qdb-accent) ${Math.round(12 + t * 76)}%, var(--qdb-bg))` }}
              title={String(value)}
            />
          );
        })}
      </div>
      <div className="qdb-card-unit">
        {map.xChannel} × {map.yChannel} → {map.valueChannel}
        {stride > 1 ? ` · display sampled ${rendered.length.toLocaleString()} of ${map.values.length.toLocaleString()} cells` : ""}
      </div>
    </div>
  );
}

function ProgressBar({ progress, testId }: { progress: NonNullable<MeasurementState[string]["progress"]>; testId: string }) {
  const percent = progress.total > 0 ? Math.round((progress.completed / progress.total) * 100) : 0;
  return (
    <div data-testid={testId}>
      <div className="qdb-progress-track" role="progressbar" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
        <div className={`qdb-progress-fill qdb-progress-fill--${progress.status}`} style={{ width: `${percent}%` }} />
      </div>
      <div className="qdb-card-value">
        {percent}% <span className="qdb-card-unit">{progress.completed}/{progress.total} {progress.unit ?? ""}</span>
      </div>
      <div className={`qdb-card-status qdb-status--${progress.status}`}>{progress.status}</div>
    </div>
  );
}

/** Renders one dashboard card from live store state. */
export function DashboardCardView({ card }: { card: DashboardCard }) {
  const { dashboard, measurements, instruments, runtime } = useDesktopState();
  const source = parseCardSource(card.source);
  const ownsControl = Boolean(
    dashboard.experimentId && dashboard.experimentId === runtime?.controlExperimentId,
  );

  let body: React.ReactNode = <span className="qdb-empty-hint">No data for this source yet.</span>;
  let meta: string | null = null;

  if (card.kind === "progress" && source.kind === "measurement" && source.id) {
    const progress = measurements[source.id]?.progress;
    if (progress) {
      body = <ProgressBar progress={progress} testId={`card-body-${card.cardId}`} />;
      meta = `updated ${new Date(progress.updatedAt).toLocaleTimeString()}`;
    }
  } else if (card.kind === "time-series" && source.kind === "measurement" && source.id) {
    const measurement = measurements[source.id];
    const channel = source.channel ?? Object.keys(measurement?.series ?? {})[0];
    const points = channel ? measurement?.series[channel] : undefined;
    if (points && points.length > 0) {
      const channelTruncated = measurement?.truncatedSeries?.includes(channel) === true;
      body = (
        <>
          <Sparkline points={points} testId={`card-body-${card.cardId}`} />
          {(channelTruncated || measurement?.seriesRetentionTruncated) && (
            <div className="qdb-retention-warning" role="status" data-testid={`card-history-truncated-${card.cardId}`}>
              {channelTruncated
                ? `Showing latest ${points.length.toLocaleString()} points · earlier points truncated`
                : "Older channels are outside the live retention window"}
            </div>
          )}
        </>
      );
      meta = `channel ${channel} · measurement:${source.id}`;
    }
  } else if (card.kind === "map-2d" && source.kind === "measurement" && source.id) {
    const map = measurements[source.id]?.map;
    if (map) {
      body = <HeatMap map={map} testId={`card-body-${card.cardId}`} />;
      meta = `measurement:${source.id}`;
    }
  } else if (card.kind === "map-2d" && source.kind === "mapping") {
    const map = Object.values(measurements).find((measurement) => (
      measurement.map &&
      channelMatches(measurement.map.xChannel, source.x) &&
      channelMatches(measurement.map.yChannel, source.y) &&
      channelMatches(measurement.map.valueChannel, source.value)
    ))?.map;
    if (map) {
      body = <HeatMap map={map} testId={`card-body-${card.cardId}`} />;
      meta = `${map.width} × ${map.height}`;
    } else {
      body = (
        <div className="qdb-card-empty-state">
          <b>No 2D data has arrived yet</b>
          <span>
            Start a measurement that sweeps {displayParameter(source.x)} and {displayParameter(source.y)}, and records {displayParameter(source.value)}.
          </span>
        </div>
      );
    }
  } else if (card.kind === "reading" && source.kind === "instrument" && source.id) {
    const instrument = ownsControl ? instruments.byId[source.id] : undefined;
    if (instrument) {
      const values = source.channel
        ? Object.entries(instrument.values).filter(([key]) => channelMatches(key, source.channel))
        : Object.entries(instrument.values);
      body = values.length > 0 ? (
        <div data-testid={`card-body-${card.cardId}`}>
          {values.map(([key, value]) => (
            <div key={key} className="qdb-reading-hero">
              <span className="qdb-reading-parameter">{displayParameter(key)}</span>
              <span className="qdb-card-value">{typeof value === "number" ? value.toPrecision(4) : String(value ?? "—")}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="qdb-card-empty-state" data-testid={`card-reading-unavailable-${card.cardId}`}>
          <b>Waiting for {displayParameter(source.channel)}</b>
          <span>QDevBot requests this read automatically while the Dashboard is open. If it stays empty, check the Station connection.</span>
        </div>
      );
      meta = `${instrument.health ?? "unknown"} · ${instruments.checkedAt ? new Date(instruments.checkedAt).toLocaleTimeString() : "no timestamp"}`;
    } else if (!ownsControl) {
      body = <span className="qdb-empty-hint" data-testid={`card-no-control-${card.cardId}`}>No live control source for this Experiment.</span>;
    }
  } else if (card.kind === "status") {
    const measurement = source.kind === "measurement" && source.id ? measurements[source.id] : undefined;
    const instrument = source.kind === "instrument" && source.id && ownsControl
      ? instruments.byId[source.id]
      : undefined;
    body = (
      <div data-testid={`card-body-${card.cardId}`}>
        {measurement?.progress && (
          <div className={`qdb-card-status qdb-status--${measurement.progress.status}`}>
            measurement {measurement.progress.status}
          </div>
        )}
        {ownsControl ? (
          <>
            {instrument && (
              <div className="qdb-inst-reading">
                <span className="qdb-inst-key">{instrument.name ?? source.id}</span>
                <span className="qdb-card-value">{instrument.health ?? "unknown"}</span>
              </div>
            )}
            <div className="qdb-inst-reading">
              <span className="qdb-inst-key">InstrMCP</span>
              <span className="qdb-card-value">{runtime?.instrMcp ?? "unknown"}</span>
            </div>
            <div className="qdb-inst-reading">
              <span className="qdb-inst-key">Safety</span>
              <span className={`qdb-card-value ${runtime?.safetyLock ? "qdb-text-danger" : "qdb-text-ok"}`}>
                {runtime?.safetyLock ? "LOCKED" : "clear"}
              </span>
            </div>
          </>
        ) : (
          <span className="qdb-empty-hint" data-testid={`card-no-control-${card.cardId}`}>No live control source for this Experiment.</span>
        )}
      </div>
    );
    meta = ownsControl ? "live runtime" : "Experiment-local status";
  }

  return (
    <article className={`qdb-card qdb-card--${card.kind}`} data-testid={`card-${card.cardId}`}>
      <header className="qdb-card-head">
        <span className="qdb-card-kind">{card.kind}</span>
        <b>{card.title}</b>
      </header>
      <div className="qdb-card-body">{body}</div>
      {meta && <footer className="qdb-card-meta">{meta}</footer>}
    </article>
  );
}
