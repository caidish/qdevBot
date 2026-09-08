import { useEffect, useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";
import { redactDetails } from "../../state/redact";
import { buildLabFileUrl } from "../../transport/laburl";

const CATEGORY_LABEL: Record<string, string> = {
  agent: "Agent",
  station: "Station",
  consent: "Consent",
  tool: "Tool",
  lifecycle: "Lifecycle",
  data: "Data",
  safety: "Safety",
  recovery: "Recovery",
};

function formatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleTimeString();
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function projectRelativePickedPath(projectPath: string, pickedPath: string): string | null {
  const root = projectPath.replace(/[\\/]+$/, "");
  const comparableRoot = root.replace(/\\/g, "/");
  const comparablePicked = pickedPath.replace(/\\/g, "/");
  const windowsPath = /^[A-Za-z]:\//.test(comparableRoot) || comparableRoot.startsWith("//");
  const prefix = `${comparableRoot}/`;
  const inside = windowsPath
    ? comparablePicked.toLowerCase().startsWith(prefix.toLowerCase())
    : comparablePicked.startsWith(prefix);
  return inside ? pickedPath.slice(root.length).replace(/^[\\/]+/, "") : null;
}

/**
 * Audit & Data tab. The audit timeline calls the real audit.list for the
 * selected Experiment (loading/empty/error/pagination via `next`), renders
 * category/time/summary with collapsible REDACTED details. Data & artifacts
 * browse real Project files with safe previews and open-in-JupyterLab links
 * built through the loopback URL builder. Both stay usable when the Agent,
 * provider, or network is down — they are local reads.
 */
export function AuditDataPane() {
  const store = useDesktopStore();
  const { audit, rawLogs, project, selection, runtime, provenance, externalData } = useDesktopState();
  const [openDetails, setOpenDetails] = useState<Set<string>>(new Set());
  const [dataFiles, setDataFiles] = useState<Array<{ name: string; path: string }>>([]);
  const [preview, setPreview] = useState<{ path: string; content: string; note?: string } | null>(null);
  const [outputKind, setOutputKind] = useState<"measureit" | "qdevbot" | "instrmcp">("measureit");
  const [outputPath, setOutputPath] = useState("");
  const [outputPickerError, setOutputPickerError] = useState<string | null>(null);

  useEffect(() => {
    const experimentId = selection.experimentId;
    let current = true;
    setDataFiles([]);
    setPreview(null);
    setOpenDetails(new Set());
    if (!experimentId) return () => { current = false; };
    void store.loadAudit(experimentId);
    void store.loadRawLogs(experimentId);
    void store.loadProvenance(experimentId);
    void (async () => {
      const files: Array<{ name: string; path: string }> = [];
      for (const root of ["data/", "artifacts/"]) {
        try {
          const entries = await store.listProjectDirectory(`${root}${experimentId}`);
          files.push(
            ...entries
              .filter((entry) => entry.type === "file")
              .map((entry) => ({ name: entry.name, path: entry.path })),
          );
        } catch {
          // A missing data or artifacts directory is an empty local category,
          // not a reason to hide the other category.
        }
      }
      if (current) setDataFiles(files);
    })().catch(() => {
      if (current) setDataFiles([]);
    });
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.projectId, selection.experimentId]);

  const toggleDetails = (auditId: string) => {
    setOpenDetails((previous) => {
      const next = new Set(previous);
      if (next.has(auditId)) next.delete(auditId);
      else next.add(auditId);
      return next;
    });
  };

  const previewFile = async (path: string) => {
    const file = await store.readProjectFile(path);
    if (file) setPreview({ path: file.path, content: file.content });
    else setPreview({ path, content: "", note: "Preview unavailable (binary or unreadable) — open in JupyterLab." });
  };

  const labUrl = runtime?.jupyterLabUrl ?? null;

  return (
    <div className="qdb-audit" data-testid="audit-pane">
      <h3 className="qdb-settings-subhead">Audit timeline</h3>
      {audit.loading && audit.entries.length === 0 && <p className="qdb-empty-hint">Loading audit…</p>}
      {audit.error && (
        <p className="qdb-error-text" role="alert" data-testid="audit-error">
          {audit.error}
        </p>
      )}
      {!audit.loading && !audit.error && audit.entries.length === 0 && (
        <p className="qdb-empty-hint" data-testid="audit-empty">
          No audit entries for this Experiment yet.
        </p>
      )}
      <ul className="qdb-audit-list" data-testid="audit-list">
        {audit.entries.map((entry) => {
          const open = openDetails.has(entry.auditId);
          const details = redactDetails(entry.details);
          const safeSummary = redactDetails({ summary: entry.summary })?.summary;
          return (
            <li key={entry.auditId} className="qdb-audit-row" data-testid={`audit-${entry.auditId}`}>
              <button className="qdb-audit-main" onClick={() => toggleDetails(entry.auditId)} aria-expanded={open}>
                <span className="qdb-tag">{CATEGORY_LABEL[entry.category] ?? entry.category}</span>
                <span className="qdb-audit-time">{formatTime(entry.occurredAt)}</span>
                <span className="qdb-audit-summary">{String(safeSummary ?? "")}</span>
                {details && <span className="qdb-tree-caret">{open ? "▾" : "▸"}</span>}
              </button>
              {open && details && (
                <pre className="qdb-audit-details" data-testid={`audit-details-${entry.auditId}`}>
                  {JSON.stringify(details, null, 2)}
                </pre>
              )}
            </li>
          );
        })}
      </ul>
      {audit.next && (
        <button
          className="qdb-button"
          onClick={() => selection.experimentId && store.loadAudit(selection.experimentId, { append: true })}
          disabled={audit.loading}
          data-testid="audit-more"
        >
          {audit.loading ? "Loading…" : "Load more"}
        </button>
      )}

      <h3 className="qdb-settings-subhead">Raw component logs</h3>
      <p className="qdb-panel-note">
        Local, redacted component evidence for this Experiment. Streams are bounded on disk and included in diagnostics exports.
      </p>
      {rawLogs.loading && rawLogs.logs.length === 0 && <p className="qdb-empty-hint">Loading raw logs…</p>}
      {rawLogs.error && (
        <p className="qdb-error-text" role="alert" data-testid="raw-log-error">
          {rawLogs.error}
        </p>
      )}
      {!rawLogs.loading && !rawLogs.error && rawLogs.logs.length === 0 && (
        <p className="qdb-empty-hint" data-testid="raw-log-empty">
          No component logs for this Experiment yet.
        </p>
      )}
      <ul className="qdb-audit-list" data-testid="raw-log-sources">
        {rawLogs.logs.map((log) => (
          <li key={log.source} className="qdb-audit-row">
            <button
              className="qdb-audit-main"
              aria-pressed={rawLogs.selectedSource === log.source}
              onClick={() => selection.experimentId && void store.loadRawLog(selection.experimentId, log.source)}
              data-testid={`raw-log-source-${log.source}`}
            >
              <span className="qdb-tag">{log.source}</span>
              <span className="qdb-audit-summary">{log.recordCount} records</span>
              <span className="qdb-tree-meta">{formatBytes(log.size)}</span>
              <span className="qdb-tree-meta">updated {formatTime(log.updatedAt)}</span>
            </button>
          </li>
        ))}
      </ul>
      {rawLogs.selectedSource && (
        <div className="qdb-filepreview" data-testid="raw-log-viewer">
          <div className="qdb-filepreview-head">
            <b>{rawLogs.selectedSource}</b>
            <span>{rawLogs.records.length} loaded</span>
          </div>
          {rawLogs.loading && rawLogs.records.length === 0 && <p className="qdb-empty-hint">Loading stream…</p>}
          {!rawLogs.loading && !rawLogs.error && rawLogs.records.length === 0 && (
            <p className="qdb-empty-hint">This stream is empty.</p>
          )}
          <ul className="qdb-audit-list" data-testid="raw-log-records">
            {rawLogs.records.map((record) => (
              <li key={record.recordId} className="qdb-audit-row">
                <div className="qdb-audit-main">
                  <span className="qdb-audit-time">{formatTime(record.occurredAt)}</span>
                  <span className="qdb-audit-summary">{record.event}</span>
                  {record.sessionId && <span className="qdb-tree-meta">Session {record.sessionId}</span>}
                </div>
                <pre className="qdb-audit-details">
                  {JSON.stringify(redactDetails({ payload: record.payload })?.payload, null, 2)}
                </pre>
              </li>
            ))}
          </ul>
          {rawLogs.next && (
            <button
              className="qdb-button"
              disabled={rawLogs.loading}
              onClick={() => selection.experimentId
                && rawLogs.selectedSource
                && void store.loadRawLog(selection.experimentId, rawLogs.selectedSource, { append: true })}
              data-testid="raw-log-more"
            >
              {rawLogs.loading ? "Loading…" : "Load more"}
            </button>
          )}
        </div>
      )}

      <h3 className="qdb-settings-subhead">Data &amp; artifacts</h3>
      {dataFiles.length === 0 && <p className="qdb-empty-hint">No data or artifact files yet.</p>}
      <ul className="qdb-audit-list" data-testid="data-files">
        {dataFiles.map((file) => (
          <li key={file.path} className="qdb-audit-row">
            <div className="qdb-audit-main">
              <span className="qdb-tree-caret">◫</span>
              <span className="qdb-audit-summary">{file.path}</span>
              <button className="qdb-button" onClick={() => previewFile(file.path)} data-testid={`data-preview-${file.name}`}>
                Preview
              </button>
              {labUrl && buildLabFileUrl(labUrl, file.path) && (
                <button
                  className="qdb-button"
                  onClick={() => {
                    const url = buildLabFileUrl(labUrl, file.path);
                    if (url) window.open(url, "_blank", "noopener");
                  }}
                  data-testid={`data-open-${file.name}`}
                >
                  Open in JupyterLab ↗
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      {preview && (
        <div className="qdb-filepreview" data-testid="data-preview">
          <div className="qdb-filepreview-head">
            <b>{preview.path}</b>
          </div>
          {preview.note ? (
            <p className="qdb-panel-note">{preview.note}</p>
          ) : (
            <pre className="qdb-filepreview-content">{preview.content}</pre>
          )}
        </div>
      )}

      <h3 className="qdb-settings-subhead">External data</h3>
      <p className="qdb-panel-note">
        Discover or read data in its original location, or copy it into this Experiment. Every operation records its
        source path, timestamp, and destination provenance.
      </p>
      <div className="qdb-panel-subform" data-testid="external-data-controls">
        <div className="qdb-form-row">
          <label className="qdb-field qdb-field--grow">
            <span>External file or directory</span>
            <input
              className="qdb-input"
              value={externalData.sourcePath}
              onChange={(event) => store.setExternalDataSource(event.target.value)}
              placeholder="/Volumes/instrument-output/run-42.csv"
              data-testid="external-data-path"
            />
          </label>
          <button className="qdb-button" type="button" onClick={async () => {
            const path = await store.pickFile("Choose external measurement data");
            if (path) store.setExternalDataSource(path);
          }} data-testid="external-data-browse">Browse…</button>
        </div>
        <div className="qdb-panel-actions">
          <button className="qdb-button" disabled={externalData.loading || !externalData.sourcePath.trim()} onClick={() => void store.discoverExternalData()} data-testid="external-discover">Discover</button>
          <button className="qdb-button" disabled={externalData.loading || !externalData.sourcePath.trim()} onClick={() => void store.readExternalData()} data-testid="external-read">Read in place</button>
          <button className="qdb-button" disabled={externalData.loading || !externalData.sourcePath.trim()} onClick={() => void store.copyExternalData("data")} data-testid="external-copy-data">Copy to data/</button>
          <button className="qdb-button" disabled={externalData.loading || !externalData.sourcePath.trim()} onClick={() => void store.copyExternalData("artifacts")} data-testid="external-copy-artifacts">Copy to artifacts/</button>
        </div>
        {externalData.sourceType && <span className="qdb-tag">{externalData.sourceType}</span>}
        {externalData.error && <p className="qdb-error-text" role="alert">{externalData.error}</p>}
        {externalData.preview && (
          <div className="qdb-filepreview" data-testid="external-preview">
            <div className="qdb-filepreview-head"><b>{externalData.preview.path}</b><span>{externalData.preview.size} B</span></div>
            <pre className="qdb-filepreview-content">{externalData.preview.content}</pre>
          </div>
        )}
      </div>

      <h3 className="qdb-settings-subhead">Record a Project-owned output</h3>
      <form className="qdb-panel-subform" onSubmit={async (event) => {
        event.preventDefault();
        if (await store.recordProjectOutput(outputKind, outputPath)) setOutputPath("");
      }} data-testid="record-output-form">
        <div className="qdb-form-row">
          <select className="qdb-input" value={outputKind} onChange={(event) => setOutputKind(event.target.value as typeof outputKind)} aria-label="Output kind" data-testid="output-kind">
            <option value="measureit">MeasureIt</option>
            <option value="qdevbot">QDevBot</option>
            <option value="instrmcp">InstrMCP</option>
          </select>
          <input className="qdb-input qdb-field--grow" value={outputPath} onChange={(event) => setOutputPath(event.target.value)} placeholder="data/<experiment>/run-42.db" data-testid="output-path" />
          <button
            className="qdb-button"
            type="button"
            data-testid="record-output-browse"
            onClick={async () => {
              const picked = await store.pickFile("Choose a Project-owned output");
              if (!picked || !project) return;
              const relativePath = projectRelativePickedPath(project.path, picked);
              if (!relativePath) {
                setOutputPickerError("Choose a file inside the current Project.");
                return;
              }
              setOutputPickerError(null);
              setOutputPath(relativePath);
            }}
          >
            Browse…
          </button>
          <button className="qdb-button" type="submit" disabled={!outputPath.trim()} data-testid="output-record">Record output</button>
        </div>
        {outputPickerError && <p className="qdb-error-text" role="alert" data-testid="output-picker-error">{outputPickerError}</p>}
      </form>

      <h3 className="qdb-settings-subhead">Provenance</h3>
      {provenance.loading && <p className="qdb-empty-hint">Loading provenance…</p>}
      {provenance.error && <p className="qdb-error-text" role="alert">{provenance.error}</p>}
      {!provenance.loading && provenance.entries.length === 0 && <p className="qdb-empty-hint">No provenance entries yet.</p>}
      <ul className="qdb-audit-list" data-testid="provenance-list">
        {provenance.entries.map((entry) => (
          <li className="qdb-audit-row" key={entry.provenanceId} data-testid={`provenance-${entry.provenanceId}`}>
            <div className="qdb-audit-main">
              <span className="qdb-tag">{entry.operation}</span>
              <span className="qdb-audit-summary">{entry.sourcePath}</span>
              {entry.measurementId && <span className="qdb-tree-meta">measurement {entry.measurementId}</span>}
              {entry.destinationPath && <span className="qdb-tree-meta">→ {entry.destinationPath}</span>}
              {entry.sha256 && <code>{entry.sha256.slice(0, 16)}</code>}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
