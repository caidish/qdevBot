import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { DesktopStationSummary } from "../../../../../src/desktop/contract";
import { useDesktopState, useDesktopStore, type WelcomeSection } from "../../state/desktop-store";
import { ExecutionTrustDialog } from "../station/ExecutionTrustDialog";
import { ConnectivityDialog } from "../station/ConnectivityDialog";
import { StationAssistant } from "../station/StationAssistant";
import {
  partitionStationRevisions,
  stationRevisionTime,
  supersededStationImportIds,
} from "../station/station-revisions";
import { StationBuilder } from "./StationBuilder";

function formatLastOpened(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString();
}

/** Execution-trust copy per status — four distinct, honest treatments. */
function executionTrustCopy(station: DesktopStationSummary): string {
  switch (station.executionTrustStatus) {
    case "authorized": {
      const authorization = station.driverExecutionAuthorization;
      return authorization
        ? `Authorized ${authorization.authorizationId.slice(0, 13)}… · authority ${authorization.authoritySha256.slice(0, 12)}… · scope exact-station-revision.`
        : "Authorized for the exact Station revision.";
    }
    case "stale":
      return "Authorization is stale — review the current revision again.";
    case "bundled-pinned":
      return "Bundled simulated Station — pinned, audited driver provenance (not a user authorization).";
    default:
      return "Drivers were never authorized for execution on this Station revision.";
  }
}

/**
 * Welcome / Home. Recent Projects is the primary fast path (keyboard
 * navigable list); Open/New/Tutorial/Station are progressive-disclosure
 * secondary flows. Existing-directory initialization explains what Desktop
 * will create and asks for explicit confirmation (PRD).
 */
export function WelcomeScreen() {
  const store = useDesktopStore();
  const { busy, recents, recentsLoading, restoreNotice, bootError, project, runtime, tutorialSkipped, welcomeSection: section } = useDesktopState();
  const setSection = store.setWelcomeSection;
  const [activeRecent, setActiveRecent] = useState(0);
  const [showPastProjects, setShowPastProjects] = useState(false);
  const [closingActiveProject, setClosingActiveProject] = useState(false);
  const activeRecentRef = useRef(0);
  const recentRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const visibleRecents = recents.filter((entry) => !entry.archivedAt && !entry.deletedAt);
  const pastRecents = recents.filter((entry) => entry.archivedAt || entry.deletedAt);

  useEffect(() => {
    if (section === null) recentRefs.current[activeRecent]?.focus();
  }, [activeRecent, section]);

  const moveRecent = (next: number) => {
    activeRecentRef.current = next;
    setActiveRecent(next);
  };

  const onRecentsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (visibleRecents.length === 0 || project || bootError) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveRecent(Math.min(activeRecentRef.current + 1, visibleRecents.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveRecent(Math.max(activeRecentRef.current - 1, 0));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const entry = visibleRecents[activeRecentRef.current];
      if (entry) void store.openRecentProject(entry);
    }
  };

  return (
    <div className="qdb-center-page">
      <div className="qdb-home">
        <header className="qdb-home-hero">
          <span className="qdb-brand-mark">Q</span>
          <div>
            <h1 className="qdb-home-title">QDevBot Desktop</h1>
            <p className="qdb-home-sub">Quantum-device experiments with the Agent, JupyterLab, and InstrMCP — one managed workspace.</p>
          </div>
        </header>

        {restoreNotice && (
          <p className="qdb-home-notice" role="status" data-testid="restore-notice">
            {restoreNotice}
          </p>
        )}

        {bootError && (
          <section className="qdb-panel" role="alert" data-testid="boot-error">
            <h3 className="qdb-panel-title">Could not recover Desktop state</h3>
            <p className="qdb-panel-text">
              The authoritative state service did not answer: <code>{bootError}</code> Nothing was opened or changed —
              an active control, if any, is untouched. Retry, or start the daemon and retry again.
            </p>
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--primary" onClick={() => store.retryBootstrap()} data-testid="boot-retry">
                Retry recovery
              </button>
              <button className="qdb-button" onClick={store.showDiagnostics} data-testid="boot-diagnostics">
                Open diagnostics
              </button>
            </div>
          </section>
        )}

        {!bootError && project && (
          <section className="qdb-panel" data-testid="active-project-card">
            <h2 className="qdb-panel-title">Active Project</h2>
            <p className="qdb-panel-text">
              <b>{project.name}</b> remains open at <code>{project.path}</code>.
              {runtime?.controlExperimentId
                ? " Instrument control is still running; another Project cannot be opened until this one is stopped and closed."
                : " Close it before opening or creating another Project."}
            </p>
            <div className="qdb-panel-actions">
              <button className="qdb-button qdb-button--primary" onClick={store.returnToWorkspace} data-testid="return-active-project">
                Return to Project
              </button>
              <button className="qdb-button" onClick={() => {
                if (runtime?.controlExperimentId) {
                  store.returnToWorkspace();
                  void store.requestCloseProject();
                  return;
                }
                setClosingActiveProject(true);
                void store.requestCloseProject().finally(() => setClosingActiveProject(false));
              }} disabled={closingActiveProject} data-testid="close-active-project">
                {runtime?.controlExperimentId
                  ? "Review stop & close…"
                  : closingActiveProject ? "Closing…" : "Close Project"}
              </button>
            </div>
          </section>
        )}

        {!bootError && <section className="qdb-home-recents" aria-label="Recent Projects">
          <h2 className="qdb-home-heading">Recent Projects</h2>
          {recentsLoading ? (
            <p className="qdb-home-hint">Loading recent Projects…</p>
          ) : visibleRecents.length === 0 && pastRecents.length === 0 ? (
            <p className="qdb-home-hint" data-testid="recents-empty">
              No recent Projects yet — open or create one below.
            </p>
          ) : (
            <div
              className="qdb-recents"
              role="listbox"
              aria-label="Recent Projects"
              aria-activedescendant={visibleRecents[activeRecent] ? `recent-${visibleRecents[activeRecent].projectId}` : undefined}
              onKeyDown={onRecentsKeyDown}
              data-testid="recent-projects"
            >
              {visibleRecents.map((entry, index) => (
                <div className="qdb-recent-row" key={entry.projectId}>
                  <button
                    id={`recent-${entry.projectId}`}
                    role="option"
                    aria-selected={index === activeRecent}
                    ref={(node) => {
                      recentRefs.current[index] = node;
                    }}
                    tabIndex={index === activeRecent ? 0 : -1}
                    className={`qdb-recent${index === activeRecent ? " qdb-recent--active" : ""}${entry.available ? "" : " qdb-recent--missing"}`}
                    onClick={() => {
                      moveRecent(index);
                      void store.openRecentProject(entry);
                    }}
                    disabled={busy || Boolean(project)}
                    data-testid={`recent-${entry.projectId}`}
                  >
                    <span className="qdb-recent-main">
                      <span className="qdb-recent-name">
                        {entry.pinned ? "★ " : ""}{entry.name}
                        {!entry.available && <span className="qdb-tag qdb-tag--warn">missing</span>}
                      </span>
                      <span className="qdb-recent-path">{entry.path}</span>
                    </span>
                    <span className="qdb-recent-time">{formatLastOpened(entry.lastOpenedAt)}</span>
                  </button>
                  <details className="qdb-item-menu qdb-recent-menu">
                    <summary aria-label={`Manage ${entry.name}`}>•••</summary>
                    <button onClick={() => void store.manageRecentProject(entry, entry.pinned ? "unpin" : "pin")}>{entry.pinned ? "Unpin" : "Pin"}</button>
                    <button onClick={() => void store.manageRecentProject(entry, "archive")}>Archive</button>
                    <button onClick={() => void store.manageRecentProject(entry, "delete")}>Move to Recently Deleted</button>
                  </details>
                </div>
              ))}
              {pastRecents.length > 0 && (
                <div className="qdb-past-projects">
                  <button className="qdb-button qdb-button--compact" onClick={() => setShowPastProjects((value) => !value)}>
                    {showPastProjects ? "Hide archived and deleted" : `Show archived and deleted (${pastRecents.length})`}
                  </button>
                  {showPastProjects && pastRecents.map((entry) => (
                    <div className="qdb-recent-row qdb-recent-row--past" key={entry.projectId}>
                      <span className="qdb-recent qdb-recent--missing">
                        <span className="qdb-recent-main">
                          <span className="qdb-recent-name">{entry.name}</span>
                          <span className="qdb-recent-path">{entry.path}</span>
                        </span>
                        <span className="qdb-recent-time">{entry.deletedAt ? "recently deleted" : "archived"}</span>
                      </span>
                      <button className="qdb-button qdb-button--compact" onClick={() => void store.manageRecentProject(entry, "restore")}>Restore</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>}

        {!bootError && <nav className="qdb-home-actions" aria-label="Get started">
          <ActionRow label="Open Project…" section="open" current={section} onToggle={setSection} testId="action-open" disabled={Boolean(project)} />
          <ActionRow label="New Project…" section="new" current={section} onToggle={setSection} testId="action-new" disabled={Boolean(project)} />
          {tutorialSkipped ? (
            <button className="qdb-action-row" onClick={store.tutorialShowAgain} data-testid="tutorial-show-again">
              <span>Tutorial hidden — show again</span>
            </button>
          ) : (
            <ActionRow label="Run Tutorial…" section="tutorial" current={section} onToggle={setSection} testId="action-tutorial" disabled={Boolean(project)} />
          )}
          <ActionRow label="Stations…" section="stations" current={section} onToggle={setSection} testId="action-stations" disabled={false} />
        </nav>}

        {section === "open" && <OpenProjectPanel onDone={() => setSection(null)} />}
        {section === "new" && <NewProjectPanel onDone={() => setSection(null)} />}
        {section === "tutorial" && <TutorialPanel onDone={() => setSection(null)} />}
        {section === "stations" && <StationsPanel />}
        <TutorialDeletedPanel />

        <footer className="qdb-home-foot">
          <span>Keys stay local in ~/.qdevbot/config/ · no telemetry</span>
          <button className="qdb-button" onClick={store.showSettings} data-testid="open-settings">
            Model provider settings
          </button>
        </footer>
      </div>
    </div>
  );
}

function ActionRow({
  label,
  section,
  current,
  onToggle,
  testId,
  disabled,
}: {
  label: string;
  section: Exclude<WelcomeSection, null>;
  current: WelcomeSection;
  onToggle: (section: WelcomeSection) => void;
  testId: string;
  disabled: boolean;
}) {
  return (
    <button
      className={`qdb-action-row${current === section ? " qdb-action-row--open" : ""}`}
      onClick={() => onToggle(current === section ? null : section)}
      aria-expanded={current === section}
      data-testid={testId}
      disabled={disabled}
    >
      <span>{label}</span>
      <span className="qdb-action-caret">{current === section ? "▾" : "▸"}</span>
    </button>
  );
}

function OpenProjectPanel({ onDone }: { onDone: () => void }) {
  const store = useDesktopStore();
  const { busy } = useDesktopState();
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [initCandidate, setInitCandidate] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!path.trim()) {
      setError("Enter the path of an existing QDevBot Desktop Project.");
      return;
    }
    setError(null);
    try {
      await store.openProject(path.trim());
      onDone();
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (/not an initialized/i.test(message)) {
        setInitCandidate(path.trim());
      } else {
        setError(message);
      }
    }
  };

  if (initCandidate) {
    return (
      <section className="qdb-panel" data-testid="init-confirm">
        <h3 className="qdb-panel-title">Initialize this directory as a Project?</h3>
        <p className="qdb-panel-text">
          <code>{initCandidate}</code> is not a QDevBot Desktop Project yet. Desktop will create visible directories
          (<code>experiments/</code>, <code>data/</code>, <code>artifacts/</code>) and a hidden <code>.qdevbot/</code>{" "}
          metadata directory. Existing contents are preserved.
        </p>
        <div className="qdb-panel-actions">
          <button
            className="qdb-button qdb-button--primary"
            disabled={busy}
            onClick={async () => {
              try {
                await store.openProject(initCandidate, { initializeIfNeeded: true });
                onDone();
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : String(cause));
                setInitCandidate(null);
              }
            }}
            data-testid="init-confirm-yes"
          >
            Initialize and open
          </button>
          <button className="qdb-button" onClick={() => setInitCandidate(null)} data-testid="init-confirm-no">
            Cancel
          </button>
        </div>
        {error && <p className="qdb-error-text" role="alert">{error}</p>}
      </section>
    );
  }

  return (
    <form className="qdb-panel" onSubmit={submit} data-testid="open-project-form">
      <div className="qdb-form-row">
        <label className="qdb-field qdb-field--grow">
          <span>Project directory</span>
          <input
            className="qdb-input"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="/Users/you/Projects/auto-tip"
            aria-label="Project directory"
            data-testid="open-project-path"
            autoFocus
          />
        </label>
        <button
          className="qdb-button"
          type="button"
          onClick={async () => {
            const picked = await store.pickDirectory("Choose a Project directory");
            if (picked) setPath(picked);
          }}
          data-testid="open-browse"
        >
          Browse…
        </button>
        <button className="qdb-button qdb-button--primary" type="submit" disabled={busy} data-testid="open-project-submit">
          Open
        </button>
      </div>
      {error && (
        <p className="qdb-error-text" role="alert" data-testid="welcome-error">
          {error}
        </p>
      )}
    </form>
  );
}

function NewProjectPanel({ onDone }: { onDone: () => void }) {
  const store = useDesktopStore();
  const { busy } = useDesktopState();
  const [path, setPath] = useState("");
  const [name, setName] = useState("");
  const [review, setReview] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reviewSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!path.trim() || !name.trim()) {
      setError("Enter both a directory and a name for the new Project.");
      return;
    }
    setError(null);
    setReview(true);
  };

  if (review) {
    return (
      <section className="qdb-panel" data-testid="new-project-review">
        <h3 className="qdb-panel-title">Create “{name}”?</h3>
        <p className="qdb-panel-text">
          At <code>{path.trim()}</code> Desktop creates <code>experiments/</code>, <code>data/</code>,{" "}
          <code>artifacts/</code>, and hidden <code>.qdevbot/</code> metadata.
        </p>
        <div className="qdb-panel-actions">
          <button
            className="qdb-button qdb-button--primary"
            disabled={busy}
            onClick={async () => {
              try {
                await store.createProject(path.trim(), name.trim());
                onDone();
              } catch (cause) {
                setError(cause instanceof Error ? cause.message : String(cause));
                setReview(false);
              }
            }}
            data-testid="new-project-confirm"
          >
            Create Project
          </button>
          <button className="qdb-button" onClick={() => setReview(false)} data-testid="new-project-back">
            Back
          </button>
        </div>
        {error && <p className="qdb-error-text" role="alert">{error}</p>}
      </section>
    );
  }

  return (
    <form className="qdb-panel" onSubmit={reviewSubmit} data-testid="new-project-form">
      <div className="qdb-form-row">
        <label className="qdb-field qdb-field--grow">
          <span>Directory</span>
          <input
            className="qdb-input"
            value={path}
            onChange={(event) => setPath(event.target.value)}
            placeholder="/Users/you/Projects/field-calibration"
            aria-label="New project directory"
            data-testid="new-project-path"
            autoFocus
          />
        </label>
        <button
          className="qdb-button"
          type="button"
          onClick={async () => {
            const picked = await store.pickDirectory("Choose a directory for the new Project");
            if (picked) setPath(picked);
          }}
          data-testid="new-project-browse"
        >
          Browse…
        </button>
        <label className="qdb-field qdb-field--grow">
          <span>Project name</span>
          <input
            className="qdb-input"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="Field calibration"
            aria-label="New project name"
          />
        </label>
        <button className="qdb-button qdb-button--primary" type="submit" disabled={busy}>
          Review
        </button>
      </div>
      {error && (
        <p className="qdb-error-text" role="alert" data-testid="welcome-error">
          {error}
        </p>
      )}
    </form>
  );
}

function TutorialPanel({ onDone }: { onDone: () => void }) {
  const store = useDesktopStore();
  const { tutorialBusy, tutorialAction, runtimeSetup } = useDesktopState();
  const busyLabel = runtimeSetup.installing
    ? runtimeSetup.progress?.summary ?? "Preparing verified runtime…"
    : "Opening Tutorial…";
  return (
    <section className="qdb-panel" data-testid="run-tutorial">
      <p className="qdb-panel-text">
        Creates or reopens the dedicated sample Project with a simulated Station, then guides you through a plan,
        the JupyterLab consent, a simulated scan, the recorded result, and session recovery. No hardware involved.
      </p>
      {tutorialAction.error && (
        <p className="qdb-error-text" role="alert" data-testid="tutorial-error">
          {tutorialAction.error}
        </p>
      )}
      <div className="qdb-panel-actions">
        <button
          className="qdb-button qdb-button--primary"
          onClick={async () => {
            if (await store.tutorialCreate()) onDone();
          }}
          disabled={tutorialBusy}
          data-testid="run-tutorial-button"
        >
          {tutorialBusy ? busyLabel : "Run Tutorial"}
        </button>
        <button className="qdb-button" onClick={store.tutorialDismiss} data-testid="tutorial-skip">
          Skip
        </button>
      </div>
    </section>
  );
}

/** Post-delete receipt on Home: recoverable trash path, verbatim. */
function TutorialDeletedPanel() {
  const store = useDesktopStore();
  const { tutorialBusy, tutorialDeleted } = useDesktopState();
  if (!tutorialDeleted) return null;
  return (
    <section className="qdb-panel" data-testid="tutorial-deleted">
      <p className="qdb-panel-text">
        Tutorial sample deleted — it remains recoverable at{" "}
        <code data-testid="tutorial-recovery-path">{tutorialDeleted.recoveryPath}</code>.
      </p>
      <div className="qdb-panel-actions">
        <button className="qdb-button" onClick={() => void store.tutorialCreate()} disabled={tutorialBusy} data-testid="tutorial-recreate">
          Recreate the Tutorial sample
        </button>
      </div>
    </section>
  );
}

function StationsPanel() {
  const store = useDesktopStore();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const { stations, stationsLoading, tutorialBusy, driverProbe, stationDetail } = useDesktopState();
  const [trustStationId, setTrustStationId] = useState<string | null>(null);
  const trustStation = trustStationId
    ? stations.find((station) => station.stationId === trustStationId) ?? null
    : null;
  const [connectivityTarget, setConnectivityTarget] = useState<{ stationId: string; driverRevisionId: string } | null>(null);
  const connectivityStation = connectivityTarget
    ? stations.find((station) => station.stationId === connectivityTarget.stationId) ?? null
    : null;
  const [peer, setPeer] = useState<"assistant" | "import" | "simulated" | null>(null);
  const [importPath, setImportPath] = useState("");
  const [importName, setImportName] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const importBusyRef = useRef(false);
  const [endpointName, setEndpointName] = useState("");
  const [endpointUrl, setEndpointUrl] = useState("");
  const [endpointTransport, setEndpointTransport] = useState<"http" | "sse" | "stdio">("http");
  const [endpointAuth, setEndpointAuth] = useState<"none" | "bearer" | "header">("none");
  const [endpointHeaderName, setEndpointHeaderName] = useState("X-API-Key");
  const [endpointSecret, setEndpointSecret] = useState("");
  const [stationQuery, setStationQuery] = useState("");
  const [showSupersededImports, setShowSupersededImports] = useState(false);
  const [showPreviousRevisions, setShowPreviousRevisions] = useState(false);
  const [showPastStations, setShowPastStations] = useState(false);
  const [advancedBuilderOpen, setAdvancedBuilderOpen] = useState(false);
  const [openingImportStationId, setOpeningImportStationId] = useState<string | null>(null);
  const supersededImportIds = supersededStationImportIds(stations);
  const supersededImportCount = supersededImportIds.size;
  const activeStations = stations.filter((station) => !station.archivedAt && !station.deletedAt);
  const revisionGroups = partitionStationRevisions(activeStations);
  const pinnedPrevious = revisionGroups.previous.filter((station) => station.pinned);
  const hiddenPrevious = revisionGroups.previous.filter((station) => !station.pinned);
  const query = stationQuery.trim().toLowerCase();
  const visibleStations = [
    ...revisionGroups.current,
    ...pinnedPrevious,
    ...(showPreviousRevisions || query ? hiddenPrevious : []),
  ]
    .filter((station) => showSupersededImports || !supersededImportIds.has(station.stationId))
    .filter((station) =>
      `${station.name} ${station.profilePath} ${station.profileHash} ${station.stationType} ${station.controlReadiness}`
        .toLowerCase()
        .includes(query),
    )
    .sort((left, right) => (
      Number(Boolean(right.pinned)) - Number(Boolean(left.pinned))
      || left.name.localeCompare(right.name)
      || stationRevisionTime(right) - stationRevisionTime(left)
    ));
  const pastStations = stations.filter((station) => station.archivedAt || station.deletedAt);

  useEffect(() => headingRef.current?.focus({ preventScroll: true }), []);

  return (
    <section className="qdb-panel" data-testid="welcome-stations">
      <h2 className="qdb-panel-title" ref={headingRef} tabIndex={-1}>Stations</h2>
      <label className="qdb-field qdb-station-search">
        <span>Find a Station</span>
        <input
          className="qdb-input"
          type="search"
          value={stationQuery}
          onChange={(event) => setStationQuery(event.target.value)}
          placeholder="Name, path, type, or readiness"
          data-testid="station-search"
        />
      </label>
      {supersededImportCount > 0 && (
        <button
          className="qdb-button"
          type="button"
          onClick={() => setShowSupersededImports((value) => !value)}
          data-testid="station-toggle-setup-sources"
        >
          {showSupersededImports
            ? "Hide completed setup sources"
            : `Show ${supersededImportCount} completed setup source${supersededImportCount === 1 ? "" : "s"}`}
        </button>
      )}
      {hiddenPrevious.length > 0 && (
        <button
          className="qdb-button"
          type="button"
          onClick={() => setShowPreviousRevisions((value) => !value)}
          data-testid="station-toggle-previous-revisions"
        >
          {showPreviousRevisions
            ? "Hide previous Station revisions"
            : `Show previous Station revisions (${hiddenPrevious.length})`}
        </button>
      )}
      {stationsLoading ? (
        <p className="qdb-home-hint">Loading Stations…</p>
      ) : stations.length === 0 ? (
        <p className="qdb-home-hint">No Station registered yet. Import one, or add a remote endpoint.</p>
      ) : (
        <>
        <ul className="qdb-station-list" aria-label="Registered Stations">
          {visibleStations.map((station) => (
            <li key={station.stationId} className="qdb-station-row-wrap" data-testid={`station-${station.stationId}`}>
              <span className="qdb-station-row">
                <span className="qdb-dot qdb-dot--muted" title="Registry summary only — not a live connection indicator" />
                <button
                  type="button"
                  className="qdb-station-name qdb-station-detail-trigger"
                  aria-expanded={stationDetail.stationId === station.stationId}
                  aria-controls={`station-detail-${station.stationId}`}
                  onClick={() => {
                    if (stationDetail.stationId === station.stationId) store.closeStationDetail();
                    else void store.loadStationDetail(station.stationId);
                  }}
                  data-testid={`station-detail-open-${station.stationId}`}
                >
                  {station.name}
                </button>
                <span className="qdb-station-path">{station.profilePath}</span>
                <span className="qdb-tag" data-testid={`station-type-${station.stationId}`}>{station.stationType}</span>
                <span
                  className={`qdb-tag ${station.controlReadiness === "ready" ? "qdb-tag--ok" : "qdb-tag--warn"}`}
                  title={station.controlReadiness === "ready" ? "Control-ready" : "Cannot start a control Session"}
                  data-testid={`station-readiness-${station.stationId}`}
                >
                  {station.controlReadiness}
                </span>
                {station.pinned && <span className="qdb-tag qdb-tag--ok">pinned</span>}
                {revisionGroups.previous.some((candidate) => candidate.stationId === station.stationId) && (
                  <span className="qdb-tag">previous revision</span>
                )}
                <details className="qdb-item-menu">
                  <summary aria-label={`Manage ${station.name}`}>•••</summary>
                  <button onClick={() => void store.manageStation(station, station.pinned ? "unpin" : "pin")}>{station.pinned ? "Unpin" : "Pin"}</button>
                  <button onClick={() => void store.manageStation(station, "archive")}>Archive</button>
                  <button onClick={() => void store.manageStation(station, "delete")}>Move to Recently Deleted</button>
                </details>
              </span>
              {station.stationType === "local" && station.origin === "import" && !station.promotion && (
                <span className="qdb-station-subrow" data-testid={`station-import-setup-${station.stationId}`}>
                  <span className="qdb-panel-note">
                    Imported source · control stays blocked until its drivers, capabilities, and safety provider are reviewed.
                  </span>
                  <button
                    className="qdb-button"
                    onClick={async () => {
                      setOpeningImportStationId(station.stationId);
                      try {
                        if (await store.continueImportedStationSetup(station.stationId)) setPeer("assistant");
                      } finally {
                        setOpeningImportStationId(null);
                      }
                    }}
                    disabled={openingImportStationId !== null}
                    data-testid={`station-import-continue-${station.stationId}`}
                  >
                    {openingImportStationId === station.stationId ? "Opening setup…" : "Continue setup…"}
                  </button>
                </span>
              )}
              {station.promotion && station.controlReadiness === "driver-unverified" && (
                <span className="qdb-station-subrow" data-testid={`station-next-step-${station.stationId}`}>
                  <span className="qdb-panel-note">
                    This revision cannot control instruments yet. Complete the exact driver checks below; no instrument command is sent by either review.
                  </span>
                  {station.executionTrustStatus !== "authorized" && (
                    <button
                      className="qdb-button"
                      onClick={() => setTrustStationId(station.stationId)}
                      data-testid={`station-trust-primary-${station.stationId}`}
                    >
                      Review and authorize this driver revision…
                    </button>
                  )}
                  <button
                    className="qdb-button"
                    onClick={() => void store.probeStationDrivers(station.stationId)}
                    disabled={driverProbe.busy}
                    data-testid={`station-probe-primary-${station.stationId}`}
                  >
                    {driverProbe.busy && driverProbe.stationId === station.stationId
                      ? "Checking driver…"
                      : station.driverProbe?.status === "observed"
                        ? "Re-run isolated driver check"
                        : "Run isolated driver check"}
                  </button>
                  {driverProbe.stationId === station.stationId && driverProbe.error && (
                    <span className="qdb-error-text" role="alert" data-testid={`station-probe-primary-error-${station.stationId}`}>
                      Driver check failed: {driverProbe.error}
                    </span>
                  )}
                </span>
              )}
              {station.promotion && ["missing-safety", "provider-unavailable"].includes(station.controlReadiness) && (
                <span className="qdb-station-subrow" data-testid={`station-next-step-${station.stationId}`}>
                  <span className="qdb-panel-note">
                    This revision has no available safety provider. Return to its imported setup source to select or install one.
                  </span>
                  <button
                    className="qdb-button"
                    onClick={() => {
                      setShowSupersededImports(true);
                      setStationQuery(station.profileHash);
                    }}
                    data-testid={`station-provider-source-${station.stationId}`}
                  >
                    Open setup source…
                  </button>
                </span>
              )}
              <details className="qdb-station-advanced" data-testid={`station-advanced-${station.stationId}`}>
                <summary>Technical details and maintenance</summary>
                <span className="qdb-station-subrow">
                <span className="qdb-station-health" data-testid={`station-registry-health-${station.stationId}`}>
                  registry: {station.health} · not live
                </span>
                <span
                  className={`qdb-tag ${station.safetyLock ? "qdb-tag--warn" : ""}`}
                  title={station.safetyLock ? "Safety state unknown — writes are blocked" : "No active safety lock"}
                  data-testid={`station-safety-${station.stationId}`}
                >
                  {station.safetyLock ? "safety locked" : "no safety lock"}
                </span>
                <code title="Station profile SHA-256" data-testid={`station-hash-${station.stationId}`}>
                  {station.profileHash.slice(0, 12)}
                </code>
                {station.safetyProvider && (
                  <code title="Audited safety provider revision">
                    {station.safetyProvider.providerId}@{station.safetyProvider.providerRevision.slice(0, 10)}
                  </code>
                )}
                </span>
              {station.promotion && (
                <span className="qdb-station-subrow" data-testid={`station-promoted-${station.stationId}`}>
                  <span className="qdb-tag">promoted revision</span>
                  <code title="Station revision ID">{station.promotion.stationRevisionId.slice(0, 12)}</code>
                  <span className="qdb-tag" title="Safety provider resolution at promotion">
                    providerResolved: {String(station.promotion.providerResolved)}
                  </span>
                  {(station.drivers ?? []).map((driver) => (
                    <span key={driver.driverRevisionId}>
                      <span
                        className={`qdb-tag${driver.probeStatus === "failed" ? " qdb-tag--danger" : driver.probeStatus === "observed" ? " qdb-tag--warn" : ""}`}
                        title={`Driver runtime probe status: ${driver.probeStatus}`}
                        data-testid={`station-driver-${station.stationId}-${driver.moduleName}`}
                      >
                        {driver.moduleName} probe:{driver.probeStatus}
                      </span>
                      {station.executionTrustStatus === "authorized" && (
                        <button
                          className="qdb-button"
                          onClick={() => setConnectivityTarget({ stationId: station.stationId, driverRevisionId: driver.driverRevisionId })}
                          data-testid={`station-connectivity-review-${station.stationId}-${driver.moduleName}`}
                        >
                          Read-only connectivity…
                        </button>
                      )}
                    </span>
                  ))}
                  {(station.packageDrivers ?? []).map((driver) => (
                    <span key={driver.driverRevisionId}>
                      <span
                        className={`qdb-tag${driver.probeStatus === "failed" ? " qdb-tag--danger" : driver.probeStatus === "observed" ? " qdb-tag--warn" : ""}`}
                        title={`Installed package ${driver.distribution} ${driver.version}; runtime probe status: ${driver.probeStatus}`}
                        data-testid={`station-package-driver-${station.stationId}-${driver.moduleName}`}
                      >
                        {driver.moduleName} · {driver.distribution} {driver.version} · package probe:{driver.probeStatus}
                      </span>
                      {station.executionTrustStatus === "authorized" && (
                        <button
                          className="qdb-button"
                          onClick={() => setConnectivityTarget({ stationId: station.stationId, driverRevisionId: driver.driverRevisionId })}
                          data-testid={`station-connectivity-review-${station.stationId}-${driver.moduleName}`}
                        >
                          Read-only connectivity…
                        </button>
                      )}
                    </span>
                  ))}
                  <button
                    className="qdb-button"
                    onClick={() => void store.probeStationDrivers(station.stationId)}
                    disabled={driverProbe.busy}
                    data-testid={`station-probe-run-${station.stationId}`}
                  >
                    {driverProbe.busy && driverProbe.stationId === station.stationId ? "Probing…" : "Run driver probe"}
                  </button>
                  {driverProbe.stationId === station.stationId && driverProbe.error && (
                    <span className="qdb-error-text" role="alert" data-testid={`station-probe-error-${station.stationId}`}>
                      {driverProbe.error}
                    </span>
                  )}
                </span>
              )}
              {station.driverProbe && (
                <span className="qdb-station-subrow" data-testid={`station-probe-${station.stationId}`}>
                  <span
                    className={`qdb-tag${station.driverProbe.status === "failed" ? " qdb-tag--danger" : " qdb-tag--warn"}`}
                    data-testid={`station-probe-status-${station.stationId}`}
                  >
                    driver probe: {station.driverProbe.status}
                  </span>
                  {station.driverProbe.drivers.map((driver) => (
                    <span
                      key={driver.driverRevisionId}
                      className="qdb-tag"
                      data-testid={`station-probe-driver-${station.stationId}-${driver.moduleName}`}
                    >
                      {driver.moduleName} static:{driver.staticInspection} sandbox:{driver.sandboxObservation}
                    </span>
                  ))}
                  <span className="qdb-tag" data-testid={`station-probe-trust-${station.stationId}`}>
                    trustedImportCompletion: {String(station.driverProbe.trustedImportCompletion)}
                  </span>
                  <span className="qdb-panel-note" data-testid={`station-probe-note-${station.stationId}`}>
                    {station.driverProbe.status === "observed"
                      ? `Static inspection verified and the sandbox exited cleanly — Import completion cannot be authenticated. With independent execution authorization and a resolved provider, the Station is ${station.controlReadiness}.`
                      : `Driver probe failed${station.driverProbe.failureCode ? ` (${station.driverProbe.failureCode})` : ""} — the Station remains ${station.controlReadiness}.`}
                  </span>
                </span>
              )}
              <span className="qdb-station-subrow" data-testid={`station-trust-row-${station.stationId}`}>
                <span
                  className={`qdb-tag${station.executionTrustStatus === "authorized" ? " qdb-tag--ok" : station.executionTrustStatus === "stale" ? " qdb-tag--warn" : ""}`}
                  data-testid={`station-trust-${station.stationId}`}
                >
                  execution trust: {station.executionTrustStatus ?? "missing"}
                </span>
                <span className="qdb-panel-note" data-testid={`station-trust-note-${station.stationId}`}>
                  {executionTrustCopy(station)}
                </span>
                {station.promotion && (
                  <button
                    className="qdb-button"
                    onClick={() => setTrustStationId(station.stationId)}
                    data-testid={`station-trust-review-${station.stationId}`}
                  >
                    Review driver execution trust…
                  </button>
                )}
              </span>
              </details>
              {stationDetail.stationId === station.stationId && <StationDetailPanel stationId={station.stationId} />}
            </li>
          ))}
        </ul>
        {pastStations.length > 0 && (
          <div className="qdb-panel-subform">
            <button className="qdb-button qdb-button--compact" onClick={() => setShowPastStations((value) => !value)}>
              {showPastStations ? "Hide archived and deleted Stations" : `Show archived and deleted Stations (${pastStations.length})`}
            </button>
            {showPastStations && (
              <ul className="qdb-station-list">
                {pastStations.map((station) => (
                  <li className="qdb-station-row" key={station.stationId}>
                    <span className="qdb-station-name">{station.name}</span>
                    <span className="qdb-tag">{station.deletedAt ? "recently deleted" : "archived"}</span>
                    <button className="qdb-button qdb-button--compact" onClick={() => void store.manageStation(station, "restore")}>Restore</button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        <p className="qdb-panel-note" data-testid="station-snapshot-note">
          Selecting a Station for an Experiment freezes an immutable snapshot of its profile — later Station edits
          never change a running Experiment.
        </p>
        </>
      )}

      <div className="qdb-peer-rows" role="group" aria-label="Create or add a Station">
        <button
          className={`qdb-action-row${peer === "import" ? " qdb-action-row--open" : ""}`}
          onClick={() => setPeer(peer === "import" ? null : "import")}
          aria-expanded={peer === "import"}
          data-testid="station-peer-import"
        >
          <span>1. Import an existing station.yaml…</span>
          <span className="qdb-action-caret">{peer === "import" ? "▾" : "▸"}</span>
        </button>
        <button
          className={`qdb-action-row${peer === "assistant" ? " qdb-action-row--open" : ""}`}
          onClick={() => setPeer(peer === "assistant" ? null : "assistant")}
          aria-expanded={peer === "assistant"}
          data-testid="station-peer-assistant"
        >
          <span>2. Set up from a Driver or connected device…</span>
          <span className="qdb-action-caret">{peer === "assistant" ? "▾" : "▸"}</span>
        </button>
        <button
          className={`qdb-action-row${peer === "simulated" ? " qdb-action-row--open" : ""}`}
          onClick={() => setPeer(peer === "simulated" ? null : "simulated")}
          aria-expanded={peer === "simulated"}
          data-testid="station-peer-simulated"
        >
          <span>Simulated Station…</span>
          <span className="qdb-action-caret">{peer === "simulated" ? "▾" : "▸"}</span>
        </button>
      </div>

      {peer === "assistant" && <StationAssistant onExit={() => setPeer(null)} />}

      {peer === "import" && (
      <form
        className="qdb-panel-subform"
        onSubmit={async (event) => {
          event.preventDefault();
          if (importBusyRef.current || !importPath.trim()) return;
          importBusyRef.current = true;
          setImportBusy(true);
          try {
            const result = await store.importStation({
              sourcePath: importPath.trim(),
              name: importName.trim() || undefined,
            });
            if (result.imported) {
              setImportPath("");
              setImportName("");
            }
            if (result.assistantOpened) setPeer("assistant");
          } finally {
            importBusyRef.current = false;
            setImportBusy(false);
          }
        }}
        data-testid="import-station-form"
      >
        <p className="qdb-panel-text">
          Choose your existing QCoDeS <code>station.yaml</code>. QDevBot will keep the imported file read-only,
          then walk you through Driver review, parameters, safety behavior, and a final connection check.
        </p>
        <div className="qdb-form-row">
          <label className="qdb-field qdb-field--grow">
            <span>Import station.yaml</span>
            <input
              className="qdb-input"
              value={importPath}
              onChange={(event) => setImportPath(event.target.value)}
              disabled={importBusy}
              placeholder="/Users/you/stations/squid-lab/station.yaml"
              aria-label="Station file path"
            />
          </label>
          <button
            className="qdb-button"
            type="button"
            disabled={importBusy}
            onClick={async () => {
              const picked = await store.pickFile("Choose a QCoDeS station.yaml", [
                { name: "QCoDeS Station YAML", extensions: ["yaml", "yml"] },
              ]);
              if (picked) setImportPath(picked);
            }}
            data-testid="import-browse"
          >
            Browse…
          </button>
          <label className="qdb-field qdb-field--grow">
            <span>Name (optional)</span>
            <input
              className="qdb-input"
              value={importName}
              onChange={(event) => setImportName(event.target.value)}
              disabled={importBusy}
              placeholder="SQUID Lab Station"
              aria-label="Import station name"
            />
          </label>
          <button className="qdb-button" type="submit" disabled={importBusy} data-testid="import-station-submit">
            {importBusy ? "Importing…" : "Import"}
          </button>
        </div>
      </form>
      )}

      {peer === "simulated" && (
        <div className="qdb-panel-subform" data-testid="station-simulated-panel">
          <p className="qdb-panel-text">
            The included simulator is a fully local simulated Station with a reviewed safety provider — the fastest
            way to try the Agent, approvals, sweeps, and recovery without any hardware. It is created together with
            the tutorial Project.
          </p>
          <div className="qdb-panel-actions">
            <button
              className="qdb-button qdb-button--primary"
              onClick={() => void store.tutorialCreate()}
              disabled={tutorialBusy}
              data-testid="station-simulated-start"
            >
              {tutorialBusy ? "Creating…" : "Start tutorial with simulated Station"}
            </button>
          </div>
        </div>
      )}

      <form
        className="qdb-panel-subform"
        onSubmit={async (event) => {
          event.preventDefault();
          if (!endpointName.trim() || !endpointUrl.trim()) return;
          const headers = endpointAuth === "none" || !endpointSecret
            ? undefined
            : endpointAuth === "bearer"
              ? { Authorization: `Bearer ${endpointSecret}` }
              : { [endpointHeaderName.trim() || "X-API-Key"]: endpointSecret };
          const added = await store.addStationEndpoint({
            name: endpointName.trim(),
            endpoint: { url: endpointUrl.trim(), transport: endpointTransport, local: false, headers },
          });
          if (added) {
            setEndpointName("");
            setEndpointUrl("");
            setEndpointSecret("");
          }
        }}
        data-testid="endpoint-form"
      >
        <div className="qdb-form-row">
          <label className="qdb-field qdb-field--grow">
            <span>Remote endpoint name</span>
            <input
              className="qdb-input"
              value={endpointName}
              onChange={(event) => setEndpointName(event.target.value)}
              placeholder="Bluefors rack PC"
              aria-label="Endpoint name"
            />
          </label>
          <label className="qdb-field qdb-field--grow">
            <span>Endpoint URL</span>
            <input
              className="qdb-input"
              value={endpointUrl}
              onChange={(event) => setEndpointUrl(event.target.value)}
              placeholder="http://192.168.1.20:3000"
              aria-label="Endpoint URL"
            />
          </label>
          <label className="qdb-field">
            <span>Transport</span>
            <select
              className="qdb-input"
              value={endpointTransport}
              onChange={(event) => setEndpointTransport(event.target.value as "http" | "sse" | "stdio")}
              data-testid="endpoint-transport"
            >
              <option value="http">HTTP</option>
              <option value="sse">SSE</option>
              <option value="stdio">stdio</option>
            </select>
          </label>
          <label className="qdb-field">
            <span>Authentication</span>
            <select
              className="qdb-input"
              value={endpointAuth}
              onChange={(event) => setEndpointAuth(event.target.value as "none" | "bearer" | "header")}
              data-testid="endpoint-auth"
            >
              <option value="none">None</option>
              <option value="bearer">Bearer token</option>
              <option value="header">Custom header</option>
            </select>
          </label>
          {endpointAuth === "header" && (
            <label className="qdb-field">
              <span>Header name</span>
              <input className="qdb-input" value={endpointHeaderName} onChange={(event) => setEndpointHeaderName(event.target.value)} data-testid="endpoint-header-name" />
            </label>
          )}
          {endpointAuth !== "none" && (
            <label className="qdb-field">
              <span>{endpointAuth === "bearer" ? "Bearer token" : "Header value"}</span>
              <input
                className="qdb-input"
                type="password"
                value={endpointSecret}
                onChange={(event) => setEndpointSecret(event.target.value)}
                autoComplete="off"
                data-testid="endpoint-secret"
              />
            </label>
          )}
          <button className="qdb-button" type="submit">
            Add endpoint
          </button>
        </div>
        <p className="qdb-panel-note">
          Authenticated remote endpoints require TLS. Secrets are moved to the private QDevBot credential store and
          are never written into Station metadata, Projects, logs, or audit entries.
        </p>
      </form>

      <details
        className="qdb-advanced"
        data-testid="advanced-builder"
        onToggle={(event) => setAdvancedBuilderOpen(event.currentTarget.open)}
      >
        <summary>Advanced: raw Station YAML</summary>
        {advancedBuilderOpen && <StationBuilder />}
      </details>

      {trustStation && (
        <ExecutionTrustDialog
          station={trustStation}
          onClose={() => setTrustStationId(null)}
          onOpenSetup={() => {
            void store.openStationRevisionSetup(trustStation.stationRevisionId ?? "").then((opened) => {
              if (!opened) return;
              setTrustStationId(null);
              setPeer("assistant");
            });
          }}
        />
      )}
      {connectivityStation && connectivityTarget && (
        <ConnectivityDialog
          station={connectivityStation}
          driverRevisionId={connectivityTarget.driverRevisionId}
          onClose={() => setConnectivityTarget(null)}
        />
      )}
    </section>
  );
}

function StationDetailPanel({ stationId }: { stationId: string }) {
  const store = useDesktopStore();
  const { stationDetail, project, stationHealth } = useDesktopState();
  if (stationDetail.stationId !== stationId) return null;
  return (
    <section
      id={`station-detail-${stationId}`}
      className="qdb-station-detail"
      aria-label="Station Library detail"
      data-testid={`station-detail-${stationId}`}
    >
      <div className="qdb-assistant-section-head">
        <div>
          <p className="qdb-eyebrow">Station Library detail</p>
          <h4 className="qdb-panel-title">{stationDetail.detail?.station.name ?? "Loading Station…"}</h4>
        </div>
        <button className="qdb-button" onClick={store.closeStationDetail} aria-label="Close Station detail">
          Close
        </button>
      </div>

      {stationDetail.loading ? (
        <p className="qdb-home-hint" role="status" data-testid="station-detail-loading">Loading authoritative Library detail…</p>
      ) : stationDetail.error ? (
        <div className="qdb-agent-error" role="alert" data-testid="station-detail-error">
          <span>{stationDetail.error}</span>
          <button className="qdb-button" onClick={() => void store.loadStationDetail(stationId)}>
            Reconnect & retry
          </button>
        </div>
      ) : stationDetail.detail ? (
        <div className="qdb-station-detail-grid">
          <article className="qdb-station-detail-card" data-testid="station-detail-registry">
            <span className="qdb-eyebrow">{stationDetail.detail.health.registry.authority}</span>
            <h5>Registry summary: {stationDetail.detail.health.registry.status}</h5>
            <ul className="qdb-badge-row">
              <li className="qdb-tag qdb-tag--warn">liveVerified: false</li>
              <li className="qdb-tag">checkedAt: none</li>
              <li className={`qdb-tag${stationDetail.detail.health.registry.safetyLock ? " qdb-tag--warn" : ""}`}>
                safetyLock: {String(stationDetail.detail.health.registry.safetyLock)}
              </li>
            </ul>
            <p className="qdb-panel-note">
              This saved registry status is useful metadata, not proof that instruments are connected, online, or healthy now.
            </p>
            <dl className="qdb-station-detail-data">
              <div><dt>Profile</dt><dd><code>{stationDetail.detail.station.profilePath}</code></dd></div>
              <div><dt>Profile hash</dt><dd><code>{stationDetail.detail.station.profileHash}</code></dd></div>
              <div><dt>Control readiness</dt><dd>{stationDetail.detail.station.controlReadiness}</dd></div>
            </dl>
          </article>
          <article className="qdb-station-detail-card qdb-station-detail-card--live" data-testid="station-detail-live">
            <span className="qdb-eyebrow">{stationDetail.detail.health.live.authority}</span>
            <h5>Live health: Project context required</h5>
            <p className="qdb-panel-text">{stationDetail.detail.health.live.reason}</p>
            {project ? (
              <div className="qdb-panel-actions">
                <button
                  className="qdb-button qdb-button--primary"
                  disabled={stationHealth.loading && stationHealth.stationId === stationId}
                  onClick={async () => {
                    await store.checkStationHealth(stationId);
                    store.returnToWorkspace();
                  }}
                  data-testid={`station-detail-check-${stationId}`}
                >
                  {stationHealth.loading && stationHealth.stationId === stationId
                    ? "Checking in Project…"
                    : `Check live health in ${project.name}`}
                </button>
              </div>
            ) : (
              <p className="qdb-panel-note" data-testid="station-detail-project-guide">
                Open or create a Project, then select this Station in New Experiment and run “Check Station health”.
              </p>
            )}
          </article>
        </div>
      ) : null}
    </section>
  );
}
