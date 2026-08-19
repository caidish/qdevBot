import { useEffect, useRef, useState } from "react";
import type {
  DesktopStationDriverEvidence,
  DesktopStationDriverSourceOrigin,
  DesktopStationDriverStaticScan,
  DesktopStationDriverTransport,
} from "../../../../../src/desktop/contract";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";
import { buildDriverStarter } from "./driver-starter";

const ORIGINS: DesktopStationDriverSourceOrigin[] = ["imported", "generated", "labview-wrapper"];
const TRANSPORTS: DesktopStationDriverTransport[] = ["visa", "serial", "usb", "tcp", "labview-wrapper", "other"];
const RESOURCE_KINDS = ["visa", "serial", "usb", "tcp"] as const;
type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** One-line constructor summary across static-scan policy revisions. */
function constructorSummary(scan: DesktopStationDriverStaticScan): string {
  if ("keywordConstructorArguments" in scan) {
    return scan.constructorState === "declared" ? scan.keywordConstructorArguments.join(", ") || "none" : "inherited";
  }
  return scan.constructorArguments.join(", ") || "none";
}

/**
 * Driver attachments: list with review status, per-attachment review view
 * (read-only source + static scan + the exact hashes being attested), and the
 * staging form (add or replace). Source input is paste or a local file read
 * through the browser File API — never a bundled example (the contract offers
 * no audited example source) and never a mock fixture.
 */
export function DriverAttachmentPanel() {
  const store = useDesktopStore();
  const { assistant, discovery } = useDesktopState();
  const wizard = assistant.wizard;
  const [stageOpen, setStageOpen] = useState(false);
  const [stageIntent, setStageIntent] = useState<"driver" | "device">("driver");
  const [reviewOpenId, setReviewOpenId] = useState<string | null>(null);
  const [detachConfirmId, setDetachConfirmId] = useState<string | null>(null);
  const reviewConfirmRef = useRef<HTMLButtonElement | null>(null);

  // Stage form fields.
  const [target, setTarget] = useState<string>("add");
  const [origin, setOrigin] = useState<DesktopStationDriverSourceOrigin>("imported");
  const [moduleName, setModuleName] = useState("");
  const [className, setClassName] = useState("");
  const [dependencies, setDependencies] = useState("");
  const [manufacturer, setManufacturer] = useState("");
  const [model, setModel] = useState("");
  const [transport, setTransport] = useState<DesktopStationDriverTransport>("visa");
  const [firmware, setFirmware] = useState("");
  const [protocol, setProtocol] = useState("");
  const [manualReference, setManualReference] = useState("");
  const [sdkDistribution, setSdkDistribution] = useState("");
  const [sdkModule, setSdkModule] = useState("");
  const [sdkVersion, setSdkVersion] = useState("");
  const [sdkDocRefs, setSdkDocRefs] = useState("");
  const [resourceKind, setResourceKind] = useState<"none" | ResourceKind>("none");
  const [resourceId, setResourceId] = useState("");
  const [resourceAddress, setResourceAddress] = useState("");
  const [resourceDiscoveryId, setResourceDiscoveryId] = useState("");
  const [resourceIdentityOperationId, setResourceIdentityOperationId] = useState("");
  const [resourceSanitizedIdentity, setResourceSanitizedIdentity] = useState("");
  const [identityReviewResourceId, setIdentityReviewResourceId] = useState<string | null>(null);
  const [source, setSource] = useState("");
  const [sourceFromFile, setSourceFromFile] = useState<{ name: string; bytes: number } | null>(null);
  const [sourceGenerated, setSourceGenerated] = useState(false);
  const [fileReadState, setFileReadState] = useState<
    { status: "reading"; name: string } | { status: "error"; message: string } | null
  >(null);

  useEffect(() => {
    if (reviewOpenId) reviewConfirmRef.current?.focus();
  }, [reviewOpenId]);

  const resetStageForm = () => {
    setTarget("add");
    setOrigin("imported");
    setModuleName("");
    setClassName("");
    setDependencies("");
    setManufacturer("");
    setModel("");
    setTransport("visa");
    setFirmware("");
    setProtocol("");
    setManualReference("");
    setSdkDistribution("");
    setSdkModule("");
    setSdkVersion("");
    setSdkDocRefs("");
    setResourceKind("none");
    setResourceId("");
    setResourceAddress("");
    setResourceDiscoveryId("");
    setResourceIdentityOperationId("");
    setResourceSanitizedIdentity("");
    setIdentityReviewResourceId(null);
    setSource("");
    setSourceFromFile(null);
    setSourceGenerated(false);
    setFileReadState(null);
    setStageIntent("driver");
  };

  /**
   * Load a driver source from a local file via the browser File API. Explicit
   * states only: reading, read error (verbatim), empty/whitespace rejected —
   * a failed read never touches the textarea.
   */
  const readSourceFile = async (file: File | undefined) => {
    if (!file) return;
    setFileReadState({ status: "reading", name: file.name });
    try {
      const text = await file.text();
      if (!text.trim()) {
        setFileReadState({
          status: "error",
          message: `File ${file.name} is empty or whitespace-only; nothing was loaded.`,
        });
        return;
      }
      setSource(text);
      setSourceFromFile({ name: file.name, bytes: file.size });
      setSourceGenerated(false);
      setFileReadState(null);
      if (!moduleName.trim()) setModuleName(file.name.replace(/\.py$/i, ""));
      if (!className.trim()) {
        const classes = [...text.matchAll(/^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm)].map((match) => match[1]!);
        if (classes.length === 1) setClassName(classes[0]!);
      }
    } catch (error) {
      setFileReadState({ status: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };

  const prefillFromDiscovery = (resourceIdSelected: string) => {
    const resource = discovery.result?.resources.find((candidate) => candidate.resourceId === resourceIdSelected);
    if (!resource || !discovery.result) return;
    setResourceKind(resource.kind);
    setTransport(resource.kind);
    setResourceId(resource.resourceId);
    setResourceAddress(resource.address);
    setResourceDiscoveryId(discovery.result.discoveryId);
    const identity = discovery.identities[resource.resourceId];
    setResourceIdentityOperationId(identity?.operationId ?? "");
    setResourceSanitizedIdentity(identity?.identity ?? "");
    setIdentityReviewResourceId(null);
  };

  const selectedDiscoveredResource = discovery.result?.resources.find((candidate) => (
    candidate.resourceId === resourceId && resourceDiscoveryId === discovery.result?.discoveryId
  ));
  const selectedIdentity = selectedDiscoveredResource
    ? discovery.identities[selectedDiscoveredResource.resourceId]
    : undefined;

  useEffect(() => {
    if (!selectedIdentity) return;
    setResourceIdentityOperationId(selectedIdentity.operationId);
    setResourceSanitizedIdentity(selectedIdentity.identity);
  }, [selectedIdentity]);

  const beginDiscovery = () => {
    setResourceDiscoveryId("");
    setResourceIdentityOperationId("");
    setResourceSanitizedIdentity("");
    setIdentityReviewResourceId(null);
    void store.discoverResources();
  };

  const submitStage = async () => {
    const evidence: DesktopStationDriverEvidence = {
      manufacturer: manufacturer.trim(),
      model: model.trim(),
      transport,
      ...(firmware.trim() ? { firmware: firmware.trim() } : {}),
      ...(protocol.trim() ? { protocol: protocol.trim() } : {}),
      ...(manualReference.trim() ? { manualReference: manualReference.trim() } : {}),
      ...(resourceKind !== "none"
        ? {
            resource: {
              kind: resourceKind,
              resourceId: resourceId.trim(),
              address: resourceAddress.trim(),
              ...(resourceDiscoveryId.trim() ? { discoveryId: resourceDiscoveryId.trim() } : {}),
              ...(resourceIdentityOperationId.trim() ? { identityOperationId: resourceIdentityOperationId.trim() } : {}),
              ...(resourceSanitizedIdentity.trim() ? { sanitizedIdentity: resourceSanitizedIdentity.trim() } : {}),
            },
          }
        : {}),
      ...(sdkDistribution.trim() && sdkModule.trim()
        ? {
            sdk: {
              distribution: sdkDistribution.trim(),
              module: sdkModule.trim(),
              ...(sdkVersion.trim() ? { version: sdkVersion.trim() } : {}),
              documentReferences: sdkDocRefs.split(",").map((reference) => reference.trim()).filter(Boolean),
            },
          }
        : {}),
    };
    const replaceEntry = target === "add" ? null : wizard.attachments.find((entry) => entry.attachment.attachmentId === target);
    const staged = await store.wizardStage({
      target: replaceEntry
        ? { kind: "replace", attachmentId: replaceEntry.attachment.attachmentId, expectedDriverRevisionId: replaceEntry.attachment.driverRevisionId }
        : { kind: "add" },
      sourceOrigin: origin,
      sourceFileName: `${moduleName.trim()}.py`,
      source,
      moduleName: moduleName.trim(),
      className: className.trim(),
      dependencies: dependencies.split(",").map((dependency) => dependency.trim()).filter(Boolean),
      evidence,
    });
    if (staged) {
      resetStageForm();
      setStageOpen(false);
    }
  };

  const stageReady =
    moduleName.trim() && className.trim() && manufacturer.trim() && model.trim() && source.trim() &&
    (resourceKind === "none" || (resourceId.trim() && resourceAddress.trim()));

  const generateStarter = () => {
    try {
      const starter = buildDriverStarter({
        className: className.trim(),
        manufacturer: manufacturer.trim(),
        model: model.trim(),
        transport,
        resourceAddress,
      });
      setOrigin("generated");
      setSource(starter.source);
      setDependencies(starter.dependencies.join(", "));
      setSourceFromFile(null);
      setSourceGenerated(true);
      setFileReadState(null);
    } catch (error) {
      setFileReadState({ status: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };

  return (
    <div data-testid="driver-panel">
      <h4 className="qdb-panel-title">Connect the Station to its Driver and device</h4>
      {wizard.loading ? (
        <p className="qdb-home-hint">Loading attachments…</p>
      ) : wizard.attachments.length === 0 ? (
        <p className="qdb-home-hint" data-testid="attachments-empty">
          No drivers staged yet. Stage at least one reviewed driver to build the Station model.
        </p>
      ) : (
        <ul className="qdb-station-list" data-testid="attachment-list">
          {wizard.attachments.map(({ attachment, driver }) => (
            <li key={attachment.attachmentId} className="qdb-attachment" data-testid={`attachment-${attachment.attachmentId}`}>
              <div className="qdb-station-row">
                <span className="qdb-station-name" data-testid={`attachment-module-${attachment.attachmentId}`}>
                  {driver.moduleName}.{driver.className}
                </span>
                <span className="qdb-tag" data-testid={`attachment-origin-${attachment.attachmentId}`}>{driver.sourceOrigin}</span>
                <span
                  className={`qdb-tag ${attachment.reviewStatus === "confirmed" ? "qdb-tag--ok" : "qdb-tag--warn"}`}
                  data-testid={`attachment-review-${attachment.attachmentId}`}
                >
                  {attachment.reviewStatus}
                </span>
                <code title="Driver revision ID" data-testid={`attachment-hash-${attachment.attachmentId}`}>
                  {driver.driverRevisionId.slice(0, 12)}
                </code>
                <button
                  className="qdb-button"
                  onClick={() => setReviewOpenId(reviewOpenId === attachment.attachmentId ? null : attachment.attachmentId)}
                  aria-expanded={reviewOpenId === attachment.attachmentId}
                  data-testid={`attachment-review-open-${attachment.attachmentId}`}
                >
                  Review
                </button>
                <button
                  className="qdb-button"
                  onClick={() => setDetachConfirmId(attachment.attachmentId)}
                  disabled={wizard.mutating}
                  data-testid={`attachment-detach-${attachment.attachmentId}`}
                >
                  Detach
                </button>
              </div>
              <p className="qdb-panel-note" data-testid={`attachment-scan-${attachment.attachmentId}`}>
                Static scan: constructor({constructorSummary(driver.staticScan)})
                {" · parameters: "}
                {driver.staticScan.parameterHints.length > 0 ? driver.staticScan.parameterHints.join(", ") : "none detected"}
                {" · never imported or instantiated"}
              </p>

              {detachConfirmId === attachment.attachmentId && (
                <div className="qdb-confirm" role="alertdialog" aria-label={`Detach ${driver.moduleName}.${driver.className}`}>
                  <p className="qdb-panel-text">
                    Detach {driver.moduleName}.{driver.className} from this draft? The immutable driver revision stays
                    recorded; only the attachment is removed.
                  </p>
                  <div className="qdb-panel-actions">
                    <button
                      className="qdb-button qdb-button--danger"
                      disabled={wizard.mutating}
                      onClick={async () => {
                        const detached = await store.wizardDetach(attachment.attachmentId);
                        if (detached) setDetachConfirmId(null);
                      }}
                      data-testid={`attachment-detach-confirm-${attachment.attachmentId}`}
                    >
                      {wizard.mutating ? "Detaching…" : "Detach driver"}
                    </button>
                    <button className="qdb-button" onClick={() => setDetachConfirmId(null)}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}

              {reviewOpenId === attachment.attachmentId && (
                <div className="qdb-review" data-testid={`review-${attachment.attachmentId}`}>
                  <h5 className="qdb-panel-title">Review driver source (read-only)</h5>
                  <pre className="qdb-review-source" tabIndex={0} data-testid="review-source" aria-label="Driver source">
                    {driver.source}
                  </pre>
                  <div className="qdb-review-scan" data-testid="review-scan">
                    <div className="qdb-inst-reading">
                      <span className="qdb-inst-key">entry point</span>
                      <span>{driver.staticScan.entryPointFound ? `${driver.className} found` : "not found"}</span>
                      <span className="qdb-inst-key qdb-inst-key--gap">classes</span>
                      <span>{driver.staticScan.classNames.join(", ") || "none"}</span>
                    </div>
                    <div className="qdb-inst-reading">
                      <span className="qdb-inst-key">constructor</span>
                      <span>
                        {"keywordConstructorArguments" in driver.staticScan ? driver.staticScan.constructorState : "declared (legacy scan)"}
                      </span>
                      {"keywordConstructorArguments" in driver.staticScan && (
                        <>
                          <span className="qdb-inst-key qdb-inst-key--gap">keyword args</span>
                          <span>{driver.staticScan.keywordConstructorArguments.join(", ") || "none"}</span>
                          <span className="qdb-inst-key qdb-inst-key--gap">required</span>
                          <span>{driver.staticScan.requiredKeywordConstructorArguments.join(", ") || "none"}</span>
                        </>
                      )}
                    </div>
                    <div className="qdb-inst-reading">
                      <span className="qdb-inst-key">parameters</span>
                      <span>{driver.staticScan.parameterHints.join(", ") || "none detected"}</span>
                      <span className="qdb-inst-key qdb-inst-key--gap">methods</span>
                      <span>{driver.staticScan.publicMethods.join(", ") || "none"}</span>
                    </div>
                    <p className="qdb-panel-note">
                      Static scan only — the driver was never imported, instantiated, or executed. Runtime capabilities
                      require a separate probe ({String(driver.staticScan.requiresRuntimeInstantiationForCapabilities === true ? "not yet run" : "done")}).
                    </p>
                  </div>
                  <div className="qdb-review-hashes">
                    <div className="qdb-inst-reading">
                      <span className="qdb-inst-key">sourceSha256</span>
                      <code className="qdb-hash" data-testid="review-source-sha">{driver.sourceSha256}</code>
                    </div>
                    <div className="qdb-inst-reading">
                      <span className="qdb-inst-key">reviewedDigest</span>
                      <code className="qdb-hash" data-testid="review-digest">{driver.reviewedDigest}</code>
                    </div>
                  </div>
                  {attachment.reviewStatus === "confirmed" ? (
                    <p className="qdb-panel-note" data-testid="review-confirmed-note">
                      Review confirmed for this exact source and digest — a static review only. Driver execution on a
                      Station additionally requires an explicit execution-trust authorization per Station revision
                      and a resolved safety provider.
                    </p>
                  ) : (
                    <div className="qdb-panel-actions">
                      <button
                        ref={reviewConfirmRef}
                        className="qdb-button qdb-button--primary"
                        disabled={wizard.mutating}
                        onClick={() => void store.wizardConfirmReview(attachment.attachmentId)}
                        data-testid="review-confirm"
                      >
                        {wizard.mutating
                          ? "Confirming…"
                          : wizard.draft?.importSource
                            ? "Confirm source and continue to parameters"
                            : "Confirm review of this source and digest"}
                      </button>
                    </div>
                  )}
                  <p className="qdb-panel-note">
                    Confirming attests that you reviewed the exact source above: SHA-256{" "}
                    <code>{driver.sourceSha256.slice(0, 16)}…</code> and review digest{" "}
                    <code>{driver.reviewedDigest.slice(0, 16)}…</code>. The confirmation binds these hashes; any later
                    source change requires a new review.
                  </p>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}

      {!stageOpen ? (
        <div className="qdb-panel-subform" data-testid="driver-start-choices">
          <p className="qdb-panel-text">Choose the starting point you actually have:</p>
          <div className="qdb-panel-actions">
            <button
              className="qdb-button qdb-button--primary"
              onClick={() => {
                setStageIntent("driver");
                setStageOpen(true);
              }}
              data-testid="stage-open"
            >
              Import a Driver file…
            </button>
            <button
              className="qdb-button"
              onClick={() => {
                setStageIntent("device");
                setStageOpen(true);
                beginDiscovery();
              }}
              data-testid="stage-open-device"
            >
              Find connected devices…
            </button>
          </div>
          <p className="qdb-panel-note">
            Device discovery reads only local VISA, serial, and USB listings. It does not open serial ports, scan the
            network, or send commands. A discovered device still needs a reviewed Driver.
          </p>
        </div>
      ) : (
        <form
          className="qdb-stage"
          onSubmit={(event) => {
            event.preventDefault();
            void submitStage();
          }}
          data-testid="driver-stage-form"
        >
          <h4 className="qdb-panel-title">
            {stageIntent === "device" ? "Choose a device, then add its Driver" : "Import and review a Driver"}
          </h4>
          {stageIntent === "device" && discovery.loading && (
            <p className="qdb-home-hint" role="status">Reading local VISA, serial, and USB resource lists…</p>
          )}
          {stageIntent === "device" && discovery.result?.resources.length === 0 && (
            <p className="qdb-panel-note" data-testid="stage-no-devices">
              No local device resource was found. You can rescan, enter an address manually, or continue by importing
              the Driver first.
            </p>
          )}
          <label className="qdb-field">
            <span>Driver file (.py)</span>
            <input
              className="qdb-input"
              type="file"
              accept=".py,text/x-python"
              onChange={(event) => {
                void readSourceFile(event.target.files?.[0]);
                event.target.value = "";
              }}
              aria-label="Driver source file"
              data-testid="stage-source-file"
            />
          </label>
          {wizard.attachments.length > 0 && (
            <label className="qdb-field">
              <span>Target</span>
              <select className="qdb-input" value={target} onChange={(event) => setTarget(event.target.value)} data-testid="stage-target">
                <option value="add">Add as a new attachment</option>
                {wizard.attachments.map((entry) => (
                  <option key={entry.attachment.attachmentId} value={entry.attachment.attachmentId}>
                    Replace {entry.driver.moduleName}.{entry.driver.className}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="qdb-form-row">
            <label className="qdb-field">
              <span>Driver module</span>
              <input className="qdb-input" value={moduleName} onChange={(event) => setModuleName(event.target.value)} placeholder="my_dmm" aria-label="Driver module name" data-testid="stage-module" />
            </label>
            <label className="qdb-field">
              <span>Driver class</span>
              <input className="qdb-input" value={className} onChange={(event) => setClassName(event.target.value)} placeholder="MyDmm" aria-label="Driver class name" data-testid="stage-class" />
            </label>
            <span className="qdb-field">
              <span>Source file</span>
              <code data-testid="stage-file-name">{moduleName.trim() || "module"}.py</code>
            </span>
          </div>
          <h5 className="qdb-panel-title">Which instrument is this?</h5>
          <div className="qdb-form-row">
            <label className="qdb-field">
              <span>Manufacturer</span>
              <input className="qdb-input" value={manufacturer} onChange={(event) => setManufacturer(event.target.value)} placeholder="Example Instruments" aria-label="Device manufacturer" data-testid="stage-manufacturer" />
            </label>
            <label className="qdb-field">
              <span>Model</span>
              <input className="qdb-input" value={model} onChange={(event) => setModel(event.target.value)} placeholder="DMM-1" aria-label="Device model" data-testid="stage-model" />
            </label>
            <label className="qdb-field">
              <span>Connection type</span>
              <select className="qdb-input" value={transport} onChange={(event) => setTransport(event.target.value as DesktopStationDriverTransport)} data-testid="stage-transport">
                {TRANSPORTS.map((candidate) => (
                  <option key={candidate} value={candidate}>{candidate}</option>
                ))}
              </select>
            </label>
          </div>
          <details className="qdb-advanced">
            <summary>Optional Driver and device details</summary>
            <div className="qdb-form-row">
              <label className="qdb-field">
                <span>Source origin</span>
                <select
                  className="qdb-input"
                  value={origin}
                  onChange={(event) => setOrigin(event.target.value as DesktopStationDriverSourceOrigin)}
                  data-testid="stage-origin"
                >
                  {ORIGINS.map((candidate) => (
                    <option key={candidate} value={candidate}>{candidate}</option>
                  ))}
                </select>
              </label>
              <label className="qdb-field qdb-field--grow">
                <span>Dependencies</span>
                <input className="qdb-input" value={dependencies} onChange={(event) => setDependencies(event.target.value)} placeholder="qcodes==0.56.0, pyvisa" aria-label="Driver dependencies" data-testid="stage-dependencies" />
              </label>
            </div>
          <div className="qdb-form-row">
            <label className="qdb-field">
              <span>Firmware (optional)</span>
              <input className="qdb-input" value={firmware} onChange={(event) => setFirmware(event.target.value)} aria-label="Device firmware" data-testid="stage-firmware" />
            </label>
            <label className="qdb-field">
              <span>Protocol (optional)</span>
              <input className="qdb-input" value={protocol} onChange={(event) => setProtocol(event.target.value)} placeholder="SCPI" aria-label="Device protocol" data-testid="stage-protocol" />
            </label>
            <label className="qdb-field">
              <span>Manual reference (optional)</span>
              <input className="qdb-input" value={manualReference} onChange={(event) => setManualReference(event.target.value)} placeholder="https://docs.example.invalid/dmm-1" aria-label="Device manual reference" data-testid="stage-manual" />
            </label>
          </div>
          </details>

          <h5 className="qdb-panel-title">SDK evidence (optional)</h5>
          <div className="qdb-form-row">
            <label className="qdb-field">
              <span>Distribution</span>
              <input className="qdb-input" value={sdkDistribution} onChange={(event) => setSdkDistribution(event.target.value)} aria-label="SDK distribution" data-testid="stage-sdk-distribution" />
            </label>
            <label className="qdb-field">
              <span>Module</span>
              <input className="qdb-input" value={sdkModule} onChange={(event) => setSdkModule(event.target.value)} aria-label="SDK module" data-testid="stage-sdk-module" />
            </label>
            <label className="qdb-field">
              <span>Version (optional)</span>
              <input className="qdb-input" value={sdkVersion} onChange={(event) => setSdkVersion(event.target.value)} aria-label="SDK version" data-testid="stage-sdk-version" />
            </label>
            <label className="qdb-field">
              <span>Document references (comma-separated)</span>
              <input className="qdb-input" value={sdkDocRefs} onChange={(event) => setSdkDocRefs(event.target.value)} aria-label="SDK document references" data-testid="stage-sdk-docrefs" />
            </label>
          </div>

          <h5 className="qdb-panel-title">Bound resource (optional)</h5>
          <div className="qdb-form-row">
            <label className="qdb-field">
              <span>Resource kind</span>
              <select className="qdb-input" value={resourceKind} onChange={(event) => setResourceKind(event.target.value as "none" | ResourceKind)} data-testid="stage-resource-kind">
                <option value="none">none</option>
                {RESOURCE_KINDS.map((candidate) => (
                  <option key={candidate} value={candidate}>{candidate}</option>
                ))}
              </select>
            </label>
            <label className="qdb-field">
              <span>Resource ID</span>
              <input className="qdb-input" value={resourceId} onChange={(event) => setResourceId(event.target.value)} aria-label="Resource ID" data-testid="stage-resource-id" />
            </label>
            <label className="qdb-field qdb-field--grow">
              <span>Resource address</span>
              <input className="qdb-input" value={resourceAddress} onChange={(event) => setResourceAddress(event.target.value)} placeholder="USB0::0x1AB1::0x0615::INSTR" aria-label="Resource address" data-testid="stage-resource-address" />
            </label>
          </div>
          <div className="qdb-form-row">
            <button
              type="button"
              className="qdb-button"
              onClick={beginDiscovery}
              disabled={discovery.loading}
              data-testid="stage-discover"
            >
              {discovery.loading ? "Discovering…" : "Discover resources"}
            </button>
            {discovery.result && discovery.result.resources.length > 0 && (
              <label className="qdb-field qdb-field--grow">
                <span>Prefill from discovery</span>
                <select
                  className="qdb-input"
                  value=""
                  onChange={(event) => {
                    if (event.target.value) prefillFromDiscovery(event.target.value);
                  }}
                  data-testid="stage-discovery-select"
                >
                  <option value="">Choose a discovered resource…</option>
                  {discovery.result.resources.map((resource) => (
                    <option key={resource.resourceId} value={resource.resourceId}>
                      {resource.kind} · {resource.displayName} · {resource.address}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          {discovery.result && (
            <>
              <p className="qdb-panel-note">
                Discovery policy: no network scan, no device commands. A fixed <code>*IDN?</code> is sent only after a
                separate confirmation for the selected supported VISA resource.
              </p>
              {selectedDiscoveredResource && (
                <div className="qdb-review" data-testid="stage-resource-review">
                  <div className="qdb-inst-reading"><span className="qdb-inst-key">selected</span><code>{selectedDiscoveredResource.address}</code></div>
                  {selectedIdentity ? (
                    <div className="qdb-discovery-identity" data-testid="stage-resource-identity">
                      {selectedIdentity.identity} <code>({selectedIdentity.operationId})</code>
                    </div>
                  ) : discovery.confirming === selectedDiscoveredResource.resourceId ? (
                    <p className="qdb-home-hint" data-testid="stage-identity-querying">Waiting for the single identity response…</p>
                  ) : identityReviewResourceId === selectedDiscoveredResource.resourceId ? (
                    <div className="qdb-discovery-confirm" data-testid="stage-identity-review">
                      Send exactly <code>*IDN?</code> once to <code>{selectedDiscoveredResource.address}</code>?
                      <button
                        type="button"
                        className="qdb-button qdb-button--primary"
                        onClick={async () => {
                          setIdentityReviewResourceId(null);
                          await store.confirmIdentityQuery(selectedDiscoveredResource.resourceId);
                        }}
                        data-testid="stage-identity-confirm"
                      >
                        Send once
                      </button>
                      <button type="button" className="qdb-button" onClick={() => setIdentityReviewResourceId(null)} data-testid="stage-identity-cancel">
                        Cancel
                      </button>
                    </div>
                  ) : selectedDiscoveredResource.identityQuerySupported ? (
                    <button
                      type="button"
                      className="qdb-button"
                      disabled={discovery.confirming !== null}
                      onClick={() => setIdentityReviewResourceId(selectedDiscoveredResource.resourceId)}
                      data-testid="stage-identity-query"
                    >
                      Review identity query…
                    </button>
                  ) : (
                    <p className="qdb-panel-note" data-testid="stage-identity-unsupported">
                      No generic identity command is claimed for this transport. Add only evidence from the reviewed device protocol.
                    </p>
                  )}
                </div>
              )}
            </>
          )}

          <div className="qdb-panel-actions">
            <button
              type="button"
              className="qdb-button"
              onClick={generateStarter}
              disabled={!className.trim() || !manufacturer.trim() || !model.trim()}
              data-testid="stage-generate-starter"
            >
              Generate reviewable starter
            </button>
          </div>
          <p className="qdb-panel-note" data-testid="stage-generate-policy">
            Generation is local and deterministic: it never invents vendor commands. VISA-family resources receive
            only a read-only <code>*IDN?</code> parameter; other transports require you to implement the documented
            read-only identity query before execution trust can be granted.
          </p>
          {fileReadState?.status === "reading" && (
            <p className="qdb-home-hint" role="status" data-testid="stage-source-reading">
              Reading {fileReadState.name}…
            </p>
          )}
          {fileReadState?.status === "error" && (
            <p className="qdb-error-text" role="alert" data-testid="stage-source-error">
              {fileReadState.message}
            </p>
          )}

          <details className="qdb-advanced">
            <summary>View or edit Driver source</summary>
            <label className="qdb-field">
              <span>Driver source</span>
              <textarea
                className="qdb-input qdb-builder-yaml"
                rows={10}
                value={source}
                onChange={(event) => {
                  setSource(event.target.value);
                  setSourceFromFile(null);
                  setSourceGenerated(false);
                }}
                aria-label="Driver source"
                data-testid="stage-source"
              />
            </label>
          </details>
          {source.trim() && (
            <p className="qdb-panel-note" data-testid="stage-source-attribution">
              {sourceFromFile
                ? `Source: file ${sourceFromFile.name} (${sourceFromFile.bytes} bytes)`
                : sourceGenerated
                  ? "Source: locally generated starter from entered evidence"
                  : "Source: pasted or edited"}
            </p>
          )}
          <div className="qdb-panel-actions">
            <button className="qdb-button qdb-button--primary" type="submit" disabled={wizard.mutating || !stageReady} data-testid="stage-submit">
              {wizard.mutating ? "Staging…" : "Stage driver"}
            </button>
            <button type="button" className="qdb-button" onClick={() => setStageOpen(false)}>
              Cancel
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
