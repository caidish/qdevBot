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
  const { audit, selection, runtime } = useDesktopState();
  const [openDetails, setOpenDetails] = useState<Set<string>>(new Set());
  const [dataFiles, setDataFiles] = useState<Array<{ name: string; path: string }>>([]);
  const [preview, setPreview] = useState<{ path: string; content: string; note?: string } | null>(null);

  useEffect(() => {
    const experimentId = selection.experimentId;
    let current = true;
    setDataFiles([]);
    setPreview(null);
    setOpenDetails(new Set());
    if (!experimentId) return () => { current = false; };
    void store.loadAudit(experimentId);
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
  }, [selection.experimentId]);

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
    </div>
  );
}
