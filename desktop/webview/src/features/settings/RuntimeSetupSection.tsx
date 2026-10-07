import { useEffect, useState } from "react";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

const STATE_BADGE: Record<string, { label: string; className: string }> = {
  "bundle-missing": { label: "bundle missing", className: "qdb-tag--warn" },
  "not-installed": { label: "not installed", className: "qdb-tag--warn" },
  "update-available": { label: "update available", className: "qdb-tag--warn" },
  ready: { label: "ready", className: "qdb-tag--ok" },
  invalid: { label: "invalid", className: "qdb-tag--warn" },
};

/**
 * Runtime Setup (PRD managed-runtime loop): precise managed-runtime state
 * (bundle-missing / not-installed / update-available / ready / invalid) with versions, manifest
 * hash and managed path; live install progress; two-step explicit repair;
 * managed/Conda/venv discovery, probe and selection. While a Project runtime
 * is active, mutations are disabled and the backend's refusal reason is
 * shown. A missing or corrupt bundle gets remediation only — never a fake
 * success.
 */
export function RuntimeSetupSection() {
  const store = useDesktopStore();
  const { runtimeSetup, runtime } = useDesktopState();
  const [confirmingRepair, setConfirmingRepair] = useState(false);
  const [customKind, setCustomKind] = useState<"conda" | "venv">("venv");
  const [customPath, setCustomPath] = useState("");
  const { managed, environments, installing, progress, loading, error } = runtimeSetup;

  useEffect(() => {
    void store.loadRuntimeSetup();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const runtimeActive = runtime !== null && (runtime.projectServer !== "stopped" || !!runtime.controlExperimentId);
  const activeReason = "Close the active Project runtime before changing the Python environment.";

  return (
    <section className="qdb-settings-section" data-testid="settings-runtime-setup">
      <h2>Runtime setup</h2>
      {loading && <p className="qdb-settings-hint">Checking runtime…</p>}

      {managed && (
        <div className="qdb-managed" data-testid="managed-card">
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Managed runtime</span>
            <span className={`qdb-tag ${STATE_BADGE[managed.state]?.className ?? ""}`} data-testid="managed-state">
              {STATE_BADGE[managed.state]?.label ?? managed.state}
            </span>
            {managed.runtimeId && <code data-testid="managed-id">{managed.runtimeId}</code>}
          </div>
          <div className="qdb-inst-reading">
            <span className="qdb-inst-key">Managed path</span>
            <code data-testid="managed-path">{managed.managedPath}</code>
          </div>
          {managed.manifestHash && (
            <div className="qdb-inst-reading">
              <span className="qdb-inst-key">Manifest</span>
              <code data-testid="managed-manifest">{managed.manifestHash}</code>
            </div>
          )}
          {Object.keys(managed.versions).length > 0 && (
            <div className="qdb-inst-reading" data-testid="managed-versions">
              <span className="qdb-inst-key">Versions</span>
              <span>{Object.entries(managed.versions).map(([k, v]) => `${k} ${v}`).join(" · ")}</span>
            </div>
          )}
          {managed.issues.length > 0 && (
            <ul className="qdb-builder-issues" data-testid="managed-issues">
              {managed.issues.map((issue) => (
                <li key={issue} className="qdb-error-text">
                  {issue}
                </li>
              ))}
            </ul>
          )}

          {managed.state === "bundle-missing" && (
            <p className="qdb-panel-note" data-testid="bundle-remediation">
              The runtime bundle is missing or corrupt. Place a valid bundle at{" "}
              <code>{managed.releasePath}</code>, then re-check. Desktop never installs without a verified bundle.
            </p>
          )}

          <div className="qdb-panel-actions">
            {managed.state === "not-installed" && (
              <button
                className="qdb-button qdb-button--primary"
                disabled={installing || runtimeActive}
                title={runtimeActive ? activeReason : undefined}
                onClick={() => store.installManagedRuntime({ repair: false })}
                data-testid="managed-install"
              >
                {installing ? "Installing…" : "Install managed runtime"}
              </button>
            )}
            {managed.state === "update-available" && (
              <button
                className="qdb-button qdb-button--primary"
                disabled={installing || runtimeActive}
                title={runtimeActive ? activeReason : undefined}
                onClick={() => store.installManagedRuntime({ repair: false })}
                data-testid="managed-update"
              >
                {installing ? "Updating…" : "Update managed runtime"}
              </button>
            )}
            {(managed.state === "ready" || managed.state === "invalid") && (
              <>
                {confirmingRepair ? (
                  <>
                    <span className="qdb-text-danger qdb-repair-warning">
                      Repair replaces the existing installation at {managed.managedPath}.
                    </span>
                    <button
                      className="qdb-button qdb-button--danger"
                      disabled={installing}
                      onClick={async () => {
                        setConfirmingRepair(false);
                        await store.installManagedRuntime({ repair: true, confirmRepair: true });
                      }}
                      data-testid="managed-repair-confirm"
                    >
                      Confirm repair
                    </button>
                    <button className="qdb-button" onClick={() => setConfirmingRepair(false)} data-testid="managed-repair-cancel">
                      Cancel
                    </button>
                  </>
                ) : (
                  <button
                    className="qdb-button"
                    disabled={installing || runtimeActive}
                    title={runtimeActive ? activeReason : undefined}
                    onClick={() => setConfirmingRepair(true)}
                    data-testid="managed-repair"
                  >
                    Repair…
                  </button>
                )}
              </>
            )}
            {runtimeActive && (
              <span className="qdb-runtime-active-note" data-testid="runtime-active-note">
                {activeReason}
              </span>
            )}
          </div>

          {progress && (
            <div className="qdb-setup-progress" data-testid="setup-progress">
              <div className="qdb-progress-track" role="progressbar" aria-valuenow={progress.completed} aria-valuemin={0} aria-valuemax={progress.total}>
                <div className="qdb-progress-fill" style={{ width: `${(progress.completed / progress.total) * 100}%` }} />
              </div>
              <span className="qdb-card-unit" data-testid="setup-progress-label">
                {progress.phase} · {progress.completed}/{progress.total} · {progress.summary}
              </span>
            </div>
          )}
        </div>
      )}

      {error && (
        <p className="qdb-error-text" role="alert" data-testid="runtime-setup-error">
          {error}
        </p>
      )}

      <div className="qdb-panel-subform" data-testid="runtime-custom-environment">
        <label className="qdb-field">
          <span>Existing environment type</span>
          <select
            className="qdb-select"
            value={customKind}
            onChange={(event) => setCustomKind(event.target.value as "conda" | "venv")}
            aria-label="Existing environment type"
          >
            <option value="venv">Virtual environment</option>
            <option value="conda">Conda environment</option>
          </select>
        </label>
        <label className="qdb-field qdb-field--grow">
          <span>Existing environment path</span>
          <input
            className="qdb-input"
            value={customPath}
            onChange={(event) => setCustomPath(event.target.value)}
            placeholder="/Users/you/miniforge3/envs/instrMCP"
            aria-label="Existing environment path"
            data-testid="runtime-location-path"
          />
        </label>
        <button
          className="qdb-button"
          type="button"
          disabled={runtimeActive}
          title={runtimeActive ? activeReason : undefined}
          onClick={async () => {
            const picked = await store.pickDirectory("Choose an existing Conda or virtual environment");
            if (!picked) return;
            setCustomPath(picked);
            await store.probeEnvironment(customKind, picked);
          }}
          data-testid="runtime-location-browse"
        >
          Browse…
        </button>
        <button
          className="qdb-button"
          type="button"
          disabled={runtimeActive || !customPath.trim()}
          title={runtimeActive ? activeReason : undefined}
          onClick={() => store.probeEnvironment(customKind, customPath.trim())}
          data-testid="runtime-location-probe"
        >
          Probe
        </button>
      </div>

      {environments.length > 0 && (
        <>
          <h3 className="qdb-settings-subhead">Python environments</h3>
          <ul className="qdb-provider-list" data-testid="environment-list">
            {environments.map((env) => (
              <li key={`${env.kind}-${env.path}`} className="qdb-provider-row" data-testid={`env-${env.kind}`}>
                <span className={`qdb-dot qdb-dot--${env.status === "ready" ? "ok" : "busy"}`} />
                <span className="qdb-provider-name">{env.kind}</span>
                <span className="qdb-provider-url">{env.path}</span>
                <span className={`qdb-tag ${env.status === "ready" ? "qdb-tag--ok" : "qdb-tag--warn"}`}>{env.status}</span>
                {env.selected ? (
                  <span className="qdb-tag qdb-tag--ok" data-testid={`env-selected-${env.kind}`}>
                    selected
                  </span>
                ) : (
                  <button
                    className="qdb-button"
                    disabled={runtimeActive || env.status !== "ready"}
                    title={runtimeActive ? activeReason : env.status !== "ready" ? env.issues.join("; ") : undefined}
                    onClick={() => store.selectEnvironment(env.kind, env.path)}
                    data-testid={`env-select-${env.kind}`}
                  >
                    Select
                  </button>
                )}
              </li>
            ))}
          </ul>
          <p className="qdb-panel-note">
            A running Experiment never upgrades or switches its environment in place. Advanced: an existing Conda
            environment or venv can be probed and selected instead of the managed runtime.
          </p>
        </>
      )}
    </section>
  );
}
