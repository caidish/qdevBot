import { useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";
import { buildLabFileUrl, labRootUrl } from "../../transport/laburl";
import { AuditDataPane } from "../audit/AuditDataPane";

const CELL_STATUS_DOT: Record<string, string> = {
  completed: "ok",
  running: "busy",
  failed: "danger",
  interrupted: "busy",
  idle: "muted",
};

/**
 * Right workspace: compact notebook cell flow, embedded JupyterLab on
 * demand, and Project file tabs with real content previews
 * (project.files.read). JupyterLab file URLs are built from the runtime
 * labUrl shape — pathname replaced, token query preserved — and only
 * loopback http URLs are ever framed.
 */
export function NotebookPane() {
  const store = useDesktopStore();
  const {
    project,
    notebook,
    notebookLoading,
    files,
    filesLoading,
    runtime,
    selection,
    controlFrontend,
    tutorial,
    notebookTab: tab,
  } = useDesktopState();
  const [expanded, setExpanded] = useState(false);
  const [labPath, setLabPath] = useState<string | null>(null);
  const [preview, setPreview] = useState<{
    path: string;
    content: string;
    size: number;
    sha256: string;
  } | null>(null);

  const labUrl = runtime?.jupyterLabUrl ?? null;
  const rootSrc = labUrl ? labRootUrl(labUrl) : null;
  const fileSrc = labUrl && labPath ? buildLabFileUrl(labUrl, labPath) : null;
  const previewSrc = labUrl && preview ? buildLabFileUrl(labUrl, preview.path) : null;
  // Consent-frontend auto-attach: while a control start awaits JupyterLab
  // attestation, the durable projection (or the live required/attested event)
  // pins the exact control notebook open so the consent UI is never hidden.
  // An iframe load here is never itself attestation or control readiness.
  const pendingAttach =
    controlFrontend &&
    controlFrontend.experimentId === selection.experimentId &&
    (controlFrontend.phase === "required" ||
      controlFrontend.phase === "attested" ||
      controlFrontend.phase === "safety-only")
      ? { jupyterLabUrl: controlFrontend.jupyterLabUrl, notebookPath: controlFrontend.notebookPath }
      : null;
  const activeControlExperiment = project?.experiments.find(
    (experiment) => experiment.experimentId === runtime?.controlExperimentId,
  );
  // Keep the exact control notebook frontend alive for the whole control
  // Session. Hiding it preserves the comm/provider and any pending dialog;
  // unmounting it at control.ready would silently destroy consent authority.
  const activeControlAttach =
    runtime?.controlSessionId && activeControlExperiment && labUrl
      ? { jupyterLabUrl: labUrl, notebookPath: activeControlExperiment.mainNotebook }
      : null;
  // Tutorial consent mirror: while the guided approval pends, the exact
  // control notebook opens so the JupyterLab consent dialog stays visible.
  const tutorialAttach =
    tutorial &&
    tutorial.phase === "approval-pending" &&
    tutorial.experimentId === selection.experimentId &&
    labUrl
      ? { jupyterLabUrl: labUrl, notebookPath: tutorial.notebookPath }
      : null;
  const attach = pendingAttach ?? activeControlAttach ?? tutorialAttach;
  const attachSrc = attach ? buildLabFileUrl(attach.jupyterLabUrl, attach.notebookPath) : null;
  const consentVisible = pendingAttach !== null || tutorialAttach !== null;
  const showLab = expanded || consentVisible;
  const iframeSrc = attachSrc ?? (expanded ? (labPath ? fileSrc : rootSrc) : null);
  const labUrlInvalid = labUrl !== null && rootSrc === null;

  if (!selection.experimentId) {
    return (
      <div className="qdb-right-region" data-testid="right-region">
        Select an Experiment to inspect its notebook and files.
      </div>
    );
  }

  return (
    <section className={`qdb-notebook${showLab ? " qdb-notebook--expanded" : ""}`} data-testid="notebook-pane">
      <div className="qdb-notebook-head">
        <div className="qdb-notebook-tabs" role="tablist">
          <button
            className={`qdb-tab${tab === "notebook" ? " qdb-tab--active" : ""}`}
            onClick={() => store.setNotebookTab("notebook")}
            role="tab"
            aria-selected={tab === "notebook"}
            data-testid="tab-notebook"
          >
            Notebook
          </button>
          <button
            className={`qdb-tab${tab === "files" ? " qdb-tab--active" : ""}`}
            onClick={() => {
              store.setNotebookTab("files");
              void store.loadFiles();
            }}
            role="tab"
            aria-selected={tab === "files"}
            data-testid="tab-files"
          >
            Files
          </button>
          <button
            className={`qdb-tab${tab === "audit" ? " qdb-tab--active" : ""}`}
            onClick={() => store.setNotebookTab("audit")}
            role="tab"
            aria-selected={tab === "audit"}
            data-testid="tab-audit"
          >
            Audit &amp; Data
          </button>
        </div>
        <div className="qdb-topbar-spacer" />
        {rootSrc && !consentVisible && (
          <button
            className="qdb-button"
            onClick={() => {
              setLabPath(null);
              setExpanded(!expanded);
            }}
            data-testid="notebook-expand"
            aria-expanded={expanded}
          >
            {expanded
              ? "Compact cell flow ↙"
              : activeControlAttach
                ? "Show control notebook ↗"
                : "Expand JupyterLab ↗"}
          </button>
        )}
      </div>

      {labUrlInvalid && (
        <p className="qdb-error-text" role="alert" data-testid="laburl-invalid">
          The Project server reported a non-loopback or malformed JupyterLab URL; embedding is disabled.
        </p>
      )}

      {tab === "notebook" && !showLab && (
        <div className="qdb-cellflow" data-testid="cell-flow">
          {notebookLoading && <p className="qdb-empty-hint">Loading notebook…</p>}
          {!notebookLoading && !notebook && <p className="qdb-empty-hint">No notebook summary available.</p>}
          {notebook?.cells.map((cell, index) => (
            <button
              key={cell.cellId}
              className="qdb-cellcard"
              onClick={() => rootSrc && setExpanded(true)}
              data-testid={`cell-${cell.cellId}`}
            >
              <div className="qdb-cellcard-head">
                <span className={`qdb-dot qdb-dot--${CELL_STATUS_DOT[cell.status] ?? "muted"}`} />
                <span className="qdb-cellcard-name">
                  {index + 1} · {cell.cellType}
                </span>
                <span className="qdb-tree-meta">
                  {cell.executionCount !== null ? `[${cell.executionCount}] ` : ""}
                  {cell.status}
                </span>
              </div>
              <div className="qdb-cellcard-src">{cell.sourcePreview}</div>
              {cell.outputSummary && <div className="qdb-cellcard-out">{cell.outputSummary}</div>}
            </button>
          ))}
        </div>
      )}

      {tab === "files" && !showLab && (
        <div className="qdb-filelist" data-testid="file-list">
          {filesLoading && <p className="qdb-empty-hint">Loading files…</p>}
          {!filesLoading && files.length === 0 && <p className="qdb-empty-hint">No files at this level.</p>}
          {files.map((entry) => (
            <button
              key={entry.path}
              className="qdb-tree-item"
              onClick={async () => {
                if (entry.type === "directory") {
                  void store.loadFiles(entry.path);
                  return;
                }
                const file = await store.readProjectFile(entry.path);
                if (file) {
                  setPreview({ path: file.path, content: file.content, size: file.size, sha256: file.sha256 });
                }
              }}
              data-testid={`file-${entry.name}`}
            >
              <span className="qdb-tree-caret">{entry.type === "directory" ? "▸" : "◫"}</span>
              <span className="qdb-tree-name">{entry.name}</span>
              <span className="qdb-tree-meta">{entry.type}</span>
            </button>
          ))}
          {preview && (
            <div className="qdb-filepreview" data-testid="file-preview">
              <div className="qdb-filepreview-head">
                <b>{preview.path}</b>
                <span className="qdb-tree-meta">
                  {preview.size} B · <code>{preview.sha256.slice(0, 16)}</code>
                </span>
                {previewSrc && (
                  <button
                    className="qdb-button"
                    onClick={() => {
                      setLabPath(preview.path);
                      setExpanded(true);
                    }}
                    data-testid="file-open-lab"
                    disabled={activeControlAttach !== null}
                    title={activeControlAttach ? "Stop the control Session before navigating JupyterLab." : undefined}
                  >
                    {activeControlAttach ? "Control notebook pinned" : "Open in JupyterLab ↗"}
                  </button>
                )}
              </div>
              <pre className="qdb-filepreview-content" data-testid="file-preview-content">
                {preview.content}
              </pre>
            </div>
          )}
        </div>
      )}

      {tab === "audit" && !showLab && <AuditDataPane />}

      {iframeSrc && (
        <iframe
          className={`qdb-jupyter${showLab ? "" : " qdb-jupyter--keepalive"}`}
          src={iframeSrc}
          title="Embedded JupyterLab"
          data-testid="jupyter-iframe"
          aria-hidden={!showLab}
        />
      )}
    </section>
  );
}
