import { useEffect, useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";
import { buildLabDocumentUrl, buildLabFileUrl, labRootUrl } from "../../transport/laburl";
import { AuditDataPane } from "../audit/AuditDataPane";
import "./NotebookPane.css";

const CELL_STATUS_DOT: Record<string, string> = {
  completed: "ok",
  running: "busy",
  failed: "danger",
  interrupted: "busy",
  idle: "muted",
};

type ProjectFilePreview = {
  path: string;
  content: string;
  size: number;
  sha256: string;
};

type ExperimentFileWorkspace = {
  openFiles: ProjectFilePreview[];
  activePath: string | null;
};

const EMPTY_FILE_WORKSPACE: ExperimentFileWorkspace = { openFiles: [], activePath: null };

function fileName(path: string): string {
  return path.split("/").at(-1) ?? path;
}

/**
 * Right workspace: the selected Experiment's bound JupyterLab notebook,
 * an optional compact cell flow, and Project file tabs with real previews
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
  const [compactFlowByExperiment, setCompactFlowByExperiment] = useState<Record<string, boolean>>({});
  const [compactFlowPending, setCompactFlowPending] = useState(false);
  const [labPath, setLabPath] = useState<{ experimentId: string; path: string } | null>(null);
  const [fileWorkspaces, setFileWorkspaces] = useState<Record<string, ExperimentFileWorkspace>>({});

  const selectedExperiment = project?.experiments.find(
    (experiment) => experiment.experimentId === selection.experimentId,
  );
  const labUrl = runtime?.jupyterLabUrl ?? null;
  const rootSrc = labUrl ? labRootUrl(labUrl) : null;
  const activeLabPath = labPath?.experimentId === selection.experimentId ? labPath.path : null;
  const fileWorkspace = selection.experimentId
    ? (fileWorkspaces[selection.experimentId] ?? EMPTY_FILE_WORKSPACE)
    : EMPTY_FILE_WORKSPACE;
  const activePreview = fileWorkspace.openFiles.find((file) => file.path === fileWorkspace.activePath) ?? null;
  const compactFlow = selection.experimentId
    ? Boolean(compactFlowByExperiment[selection.experimentId])
    : false;
  const showCompactFlow = compactFlow && activeLabPath === null;
  const fileSrc = labUrl && activeLabPath ? buildLabFileUrl(labUrl, activeLabPath) : null;
  const previewSrc = labUrl && activePreview ? buildLabFileUrl(labUrl, activePreview.path) : null;
  // Consent-frontend auto-attach: while a control start awaits JupyterLab
  // attestation, the durable projection (or the live required/attested event)
  // pins the exact control notebook open so the consent UI is never hidden.
  // An iframe load here is never itself attestation or control readiness.
  const pendingAttach =
    controlFrontend &&
    (controlFrontend.phase === "required" ||
      controlFrontend.phase === "attested" ||
      controlFrontend.phase === "safety-only")
      ? {
          experimentId: controlFrontend.experimentId,
          jupyterLabUrl: controlFrontend.jupyterLabUrl,
          notebookPath: controlFrontend.notebookPath,
        }
      : null;
  const activeControlExperiment = project?.experiments.find(
    (experiment) => experiment.experimentId === runtime?.controlExperimentId,
  );
  // Keep the exact control notebook frontend alive for the whole control
  // Session. Hiding it preserves the comm/provider and any pending dialog;
  // unmounting it at control.ready would silently destroy consent authority.
  const activeControlAttach =
    runtime?.controlSessionId && activeControlExperiment && labUrl
      ? {
          experimentId: activeControlExperiment.experimentId,
          jupyterLabUrl: labUrl,
          notebookPath: activeControlExperiment.mainNotebook,
        }
      : null;
  // Tutorial consent mirror: while the guided approval pends, the exact
  // control notebook opens so the JupyterLab consent dialog stays visible.
  const tutorialAttach =
    tutorial &&
    tutorial.phase === "approval-pending" &&
    labUrl
      ? {
          experimentId: tutorial.experimentId,
          jupyterLabUrl: labUrl,
          notebookPath: tutorial.notebookPath,
        }
      : null;
  // The control frontend has a separate, stable DOM role. It remains mounted
  // when another Experiment is selected so switching notebooks cannot destroy
  // the active Jupyter comm/provider or a later write-consent dialog.
  const controlAttach = pendingAttach ?? tutorialAttach ?? activeControlAttach;
  const controlKernelIdentity =
    controlFrontend?.controlKernelId ??
    runtime?.controlFrontend?.controlKernelId ??
    null;
  const controlWorkspaceId =
    controlKernelIdentity && /^[A-Za-z0-9_-]{1,180}$/.test(controlKernelIdentity)
      ? `qdevbot-kernel-${controlKernelIdentity}`
      : controlAttach
        ? `qdevbot-${controlAttach.experimentId}`
        : null;
  const controlSrc = controlAttach
    ? buildLabDocumentUrl(
        controlAttach.jupyterLabUrl,
        controlAttach.notebookPath,
        controlWorkspaceId ?? undefined,
      )
    : null;
  // A recovered control Session keeps its Session identity and notebook path,
  // but owns a fresh Jupyter kernel. Keying the iframe to that authoritative
  // kernel identity forces JupyterLab to attach the document to the new
  // server-side Session instead of retaining the dead kernel connection.
  // The key remains stable across required → attested → ready, so ordinary
  // control readiness never destroys the consent frontend.
  const controlFrameKey =
    controlKernelIdentity ??
    runtime?.controlSessionId ??
    controlAttach?.experimentId;
  const selectedIsControl = Boolean(
    selectedExperiment && controlAttach?.experimentId === selectedExperiment.experimentId,
  );
  const selectedNotebookSrc =
    !selectedIsControl && selectedExperiment && labUrl
      ? (activeLabPath
          ? fileSrc
          : buildLabDocumentUrl(
              labUrl,
              selectedExperiment.mainNotebook,
              `qdevbot-${selectedExperiment.experimentId}`,
            ))
      : null;
  const consentVisible = Boolean(
    selectedIsControl && (pendingAttach !== null || tutorialAttach !== null),
  );
  const notebookVisible = tab === "notebook" && !showCompactFlow;
  const controlVisible = selectedIsControl && (notebookVisible || consentVisible);
  const selectedNotebookVisible = !selectedIsControl && notebookVisible;
  const showLab = controlVisible || selectedNotebookVisible;
  const labUrlInvalid =
    (labUrl !== null && rootSrc === null) || (controlAttach !== null && controlSrc === null);
  const boundPath = activeLabPath ?? selectedExperiment?.mainNotebook ?? null;

  useEffect(() => {
    setLabPath(null);
  }, [selection.experimentId]);

  useEffect(() => {
    const experimentId = selection.experimentId;
    if (!experimentId || tab !== "notebook" || !showCompactFlow) return;
    void store.loadNotebook(experimentId);
    const timer = window.setInterval(() => {
      if (!store.getState().notebookLoading) void store.loadNotebook(experimentId);
    }, 2_000);
    return () => window.clearInterval(timer);
  }, [selection.experimentId, showCompactFlow, store, tab]);

  const setCompactFlow = (value: boolean): void => {
    const experimentId = selection.experimentId;
    if (!experimentId) return;
    setCompactFlowByExperiment((current) => ({ ...current, [experimentId]: value }));
  };

  const openProjectFile = async (path: string): Promise<void> => {
    const experimentId = selection.experimentId;
    if (!experimentId) return;
    const file = await store.readProjectFile(path);
    if (!file) return;
    setFileWorkspaces((current) => {
      const workspace = current[experimentId] ?? EMPTY_FILE_WORKSPACE;
      const existingIndex = workspace.openFiles.findIndex((candidate) => candidate.path === file.path);
      const openFiles = [...workspace.openFiles];
      const preview = {
        path: file.path,
        content: file.content,
        size: file.size,
        sha256: file.sha256,
      };
      if (existingIndex === -1) openFiles.push(preview);
      else openFiles[existingIndex] = preview;
      return { ...current, [experimentId]: { openFiles, activePath: file.path } };
    });
  };

  const selectProjectFile = (path: string): void => {
    const experimentId = selection.experimentId;
    if (!experimentId) return;
    setFileWorkspaces((current) => {
      const workspace = current[experimentId];
      if (!workspace?.openFiles.some((file) => file.path === path)) return current;
      return { ...current, [experimentId]: { ...workspace, activePath: path } };
    });
  };

  const closeProjectFile = (path: string): void => {
    const experimentId = selection.experimentId;
    if (!experimentId) return;
    setFileWorkspaces((current) => {
      const workspace = current[experimentId];
      if (!workspace) return current;
      const closedIndex = workspace.openFiles.findIndex((file) => file.path === path);
      if (closedIndex === -1) return current;
      const openFiles = workspace.openFiles.filter((file) => file.path !== path);
      const activePath = workspace.activePath === path
        ? (openFiles[Math.min(closedIndex, openFiles.length - 1)]?.path ?? null)
        : workspace.activePath;
      const next = { ...current };
      if (openFiles.length === 0) delete next[experimentId];
      else next[experimentId] = { openFiles, activePath };
      return next;
    });
  };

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
            onClick={() => {
              setLabPath(null);
              store.setNotebookTab("notebook");
            }}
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
        {boundPath && (
          <span className="qdb-notebook-bound-path" data-testid="notebook-bound-path" title={boundPath}>
            {boundPath}
          </span>
        )}
        <div className="qdb-topbar-spacer" />
        {tab === "notebook" && (controlSrc || selectedNotebookSrc) && !consentVisible && (
          <button
            className="qdb-button"
            onClick={async () => {
              if (activeLabPath) {
                setLabPath(null);
                return;
              }
              if (showCompactFlow) {
                setCompactFlow(false);
                return;
              }
              const experimentId = selection.experimentId;
              if (!experimentId || compactFlowPending) return;
              setCompactFlowPending(true);
              try {
                if (await store.loadNotebook(experimentId, { flushFrontend: true })) {
                  setCompactFlow(true);
                }
              } finally {
                setCompactFlowPending(false);
              }
            }}
            data-testid="notebook-expand"
            aria-expanded={!showCompactFlow}
            disabled={compactFlowPending}
          >
            {activeLabPath
              ? "Back to Notebook"
              : compactFlowPending
                ? "Synchronizing…"
                : showCompactFlow
                  ? "Open Notebook ↗"
                  : "Compact Flow"}
          </button>
        )}
      </div>

      {labUrlInvalid && (
        <p className="qdb-error-text" role="alert" data-testid="laburl-invalid">
          The Project server reported a non-loopback or malformed JupyterLab URL; embedding is disabled.
        </p>
      )}

      {tab === "notebook" && showCompactFlow && !consentVisible && (
        <div className="qdb-cellflow" data-testid="cell-flow">
          <div className="qdb-cellflow-toolbar">
            <span className="qdb-tree-meta">
              Synchronized notebook · {notebookLoading && notebook ? "syncing…" : "auto-refreshing"}
            </span>
            <button
              className="qdb-button"
              onClick={() => selection.experimentId && void store.loadNotebook(
                selection.experimentId,
                { flushFrontend: true },
              )}
              data-testid="cell-flow-refresh"
            >
              Refresh
            </button>
          </div>
          {notebookLoading && <p className="qdb-empty-hint">Loading notebook…</p>}
          {!notebookLoading && !notebook && <p className="qdb-empty-hint">No notebook summary available.</p>}
          {!notebookLoading && notebook?.cells.length === 0 && (
            <p className="qdb-empty-hint">This notebook has no saved cells yet. Open it to add the first cell.</p>
          )}
          {notebook?.cells.map((cell, index) => (
            <button
              key={cell.cellId}
              className="qdb-cellcard"
              onClick={() => {
                setLabPath(null);
                setCompactFlow(false);
              }}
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
              <div className="qdb-cellcard-src">
                {cell.sourcePreview || <span className="qdb-tree-meta">Empty {cell.cellType} cell</span>}
              </div>
              {cell.outputSummary && <div className="qdb-cellcard-out">{cell.outputSummary}</div>}
            </button>
          ))}
        </div>
      )}

      {tab === "files" && !consentVisible && (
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
                await openProjectFile(entry.path);
              }}
              data-testid={`file-${entry.name}`}
            >
              <span className="qdb-tree-caret">{entry.type === "directory" ? "▸" : "◫"}</span>
              <span className="qdb-tree-name">{entry.name}</span>
              <span className="qdb-tree-meta">{entry.type}</span>
            </button>
          ))}
          {fileWorkspace.openFiles.length > 0 && (
            <div
              className="qdb-file-workspace-tabs"
              role="tablist"
              aria-label="Open Project files"
              data-testid="file-workspace-tabs"
            >
              {fileWorkspace.openFiles.map((file) => {
                const active = file.path === fileWorkspace.activePath;
                return (
                  <div
                    key={file.path}
                    className={`qdb-file-workspace-tab${active ? " qdb-file-workspace-tab--active" : ""}`}
                  >
                    <button
                      className="qdb-file-workspace-tab-select"
                      onClick={() => selectProjectFile(file.path)}
                      role="tab"
                      aria-selected={active}
                      title={file.path}
                      data-testid={`file-tab-${file.path}`}
                    >
                      {fileName(file.path)}
                    </button>
                    <button
                      className="qdb-file-workspace-tab-close"
                      onClick={() => closeProjectFile(file.path)}
                      aria-label={`Close ${file.path}`}
                      title={`Close ${file.path}`}
                      data-testid={`file-tab-close-${file.path}`}
                    >
                      ×
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {activePreview && (
            <div className="qdb-filepreview" data-testid="file-preview">
              <div className="qdb-filepreview-head">
                <b>{activePreview.path}</b>
                <span className="qdb-tree-meta">
                  {activePreview.size} B · <code>{activePreview.sha256.slice(0, 16)}</code>
                </span>
                {previewSrc && (
                  <button
                    className="qdb-button"
                    onClick={() => {
                      if (!selection.experimentId) return;
                      setLabPath({ experimentId: selection.experimentId, path: activePreview.path });
                      store.setNotebookTab("notebook");
                    }}
                    data-testid="file-open-lab"
                    disabled={selectedIsControl}
                    title={selectedIsControl ? "Stop the control Session before navigating its JupyterLab frontend." : undefined}
                  >
                    {selectedIsControl ? "Control notebook pinned" : "Open in JupyterLab ↗"}
                  </button>
                )}
              </div>
              <pre className="qdb-filepreview-content" data-testid="file-preview-content">
                {activePreview.content}
              </pre>
            </div>
          )}
        </div>
      )}

      {tab === "audit" && !consentVisible && <AuditDataPane />}

      {controlSrc && (
        <iframe
          key={controlFrameKey}
          className={`qdb-jupyter${controlVisible ? "" : " qdb-jupyter--keepalive"}`}
          src={controlSrc}
          title="Control Experiment JupyterLab"
          data-testid={selectedIsControl ? "jupyter-iframe" : "control-jupyter-keepalive"}
          aria-hidden={!controlVisible}
        />
      )}

      {selectedNotebookSrc && (
        <iframe
          className={`qdb-jupyter${selectedNotebookVisible ? "" : " qdb-jupyter--keepalive"}`}
          src={selectedNotebookSrc}
          title="Selected Experiment JupyterLab"
          data-testid="jupyter-iframe"
          aria-hidden={!selectedNotebookVisible}
        />
      )}
    </section>
  );
}
