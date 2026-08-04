import { useState } from "react";
import type {
  DesktopStationValueV1,
  DesktopStructuredStationV1,
} from "../../../../../src/desktop/station-yaml-builder-service";
import { useDesktopState, useDesktopStore } from "../../state/desktop-store";

type InstrumentModel = DesktopStructuredStationV1["instruments"][number];

/** Converts parsed JSON into the discriminated Station value model. */
function jsonToStationValue(value: unknown): DesktopStationValueV1 {
  if (value === null) return { kind: "null" };
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (typeof value === "number" && Number.isFinite(value)) return { kind: "number", value };
  if (typeof value === "string") return { kind: "string", value };
  if (Array.isArray(value)) return { kind: "list", items: value.map(jsonToStationValue) };
  if (typeof value === "object") {
    return {
      kind: "map",
      entries: Object.entries(value as Record<string, unknown>).map(([key, child]) => ({
        key,
        value: jsonToStationValue(child),
      })),
    };
  }
  throw new Error("Unsupported value.");
}

function stationValueText(value: DesktopStationValueV1): string {
  switch (value.kind) {
    case "null":
      return "null";
    case "boolean":
    case "number":
    case "string":
      return JSON.stringify(value.value);
    case "list":
      return `[${value.items.map(stationValueText).join(", ")}]`;
    case "map":
      return `{${value.entries.map((entry) => `${entry.key}: ${stationValueText(entry.value)}`).join(", ")}}`;
  }
}

/**
 * Structured Station model editor (qdevbot.station-yaml-builder/1). Instruments
 * bind only to attachments with a confirmed review; the backend re-derives and
 * re-validates everything at preview time.
 */
export function StationModelEditor() {
  const store = useDesktopStore();
  const { assistant } = useDesktopState();
  const wizard = assistant.wizard;
  const model = wizard.model;
  const confirmed = wizard.attachments.filter((entry) => entry.attachment.reviewStatus === "confirmed");

  const [name, setName] = useState("");
  const [driverRevisionId, setDriverRevisionId] = useState("");
  const [address, setAddress] = useState("");
  const [port, setPort] = useState("");
  const [formError, setFormError] = useState<string | null>(null);

  const selectedDriver = driverRevisionId || confirmed[0]?.driver.driverRevisionId || "";

  if (wizard.draft?.importSource) {
    return (
      <div data-testid="model-editor">
        <h4 className="qdb-panel-title">Source-bound Station model</h4>
        <p className="qdb-panel-note" data-testid="model-import-locked">
          This model was derived from the exact imported Library profile and its reviewed driver attachments. It is
          read-only here; changing it would break the recorded migration authority.
        </p>
        <ul className="qdb-station-list" data-testid="model-instruments">
          {model.instruments.map((instrument) => (
            <li key={instrument.name} className="qdb-station-row">
              <span className="qdb-station-name"><code>{instrument.name}</code></span>
              <code>{instrument.driverRevisionId.slice(0, 12)}</code>
              <span className="qdb-tag">{instrument.parameters.length} parameters</span>
              <span className="qdb-station-health">{instrument.address ?? "no address"}</span>
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const addInstrument = () => {
    setFormError(null);
    const trimmed = name.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(trimmed)) {
      setFormError("Instrument name must be a Python identifier.");
      return;
    }
    if (model.instruments.some((instrument) => instrument.name === trimmed)) {
      setFormError(`Instrument ${trimmed} already exists.`);
      return;
    }
    if (!selectedDriver) {
      setFormError("Select a reviewed driver revision for this instrument.");
      return;
    }
    let parsedPort: number | undefined;
    if (port.trim()) {
      parsedPort = Number(port.trim());
      if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65_535) {
        setFormError("Port must be an integer from 1 to 65535.");
        return;
      }
    }
    const instrument: InstrumentModel = {
      name: trimmed,
      driverRevisionId: selectedDriver,
      ...(address.trim() ? { address: address.trim() } : {}),
      ...(parsedPort !== undefined ? { port: parsedPort } : {}),
      init: [],
      parameters: [],
    };
    store.wizardSetModel({ ...model, instruments: [...model.instruments, instrument] });
    setName("");
    setAddress("");
    setPort("");
  };

  const updateInstrument = (instrumentName: string, updater: (instrument: InstrumentModel) => InstrumentModel) => {
    store.wizardSetModel({
      ...model,
      instruments: model.instruments.map((instrument) => (instrument.name === instrumentName ? updater(instrument) : instrument)),
    });
  };

  return (
    <div data-testid="model-editor">
      <h4 className="qdb-panel-title">Station model</h4>
      {confirmed.length === 0 && (
        <p className="qdb-panel-note" data-testid="model-no-drivers">
          No reviewed drivers yet — confirm a driver review on the Drivers step before adding instruments.
        </p>
      )}

      {model.instruments.length === 0 ? (
        <p className="qdb-home-hint" data-testid="model-empty">
          No instruments in the model yet. Add at least one to generate a preview.
        </p>
      ) : (
        <ul className="qdb-station-list" data-testid="model-instruments">
          {model.instruments.map((instrument) => (
            <InstrumentCard
              key={instrument.name}
              instrument={instrument}
              wizard={wizard}
              onChange={(updater) => updateInstrument(instrument.name, updater)}
              onRemove={() =>
                store.wizardSetModel({ ...model, instruments: model.instruments.filter((candidate) => candidate.name !== instrument.name) })
              }
            />
          ))}
        </ul>
      )}

      {confirmed.length > 0 && (
        <form
          className="qdb-stage"
          onSubmit={(event) => {
            event.preventDefault();
            addInstrument();
          }}
          data-testid="model-add-form"
        >
          <h5 className="qdb-panel-title">Add instrument</h5>
          <div className="qdb-form-row">
            <label className="qdb-field">
              <span>Name</span>
              <input className="qdb-input" value={name} onChange={(event) => setName(event.target.value)} placeholder="dmm" aria-label="Instrument name" data-testid="model-inst-name" />
            </label>
            <label className="qdb-field qdb-field--grow">
              <span>Driver (reviewed)</span>
              <select className="qdb-input" value={selectedDriver} onChange={(event) => setDriverRevisionId(event.target.value)} data-testid="model-inst-driver" aria-label="Instrument driver revision">
                {confirmed.map((entry) => (
                  <option key={entry.driver.driverRevisionId} value={entry.driver.driverRevisionId}>
                    {entry.driver.moduleName}.{entry.driver.className} · {entry.driver.driverRevisionId.slice(0, 8)}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="qdb-form-row">
            <label className="qdb-field qdb-field--grow">
              <span>Address (optional)</span>
              <input className="qdb-input" value={address} onChange={(event) => setAddress(event.target.value)} placeholder="USB0::0x1AB1::0x0615::INSTR" aria-label="Instrument address" data-testid="model-inst-address" />
            </label>
            <label className="qdb-field">
              <span>Port (optional)</span>
              <input className="qdb-input" value={port} onChange={(event) => setPort(event.target.value)} placeholder="5025" aria-label="Instrument port" data-testid="model-inst-port" />
            </label>
            <button className="qdb-button qdb-button--primary" type="submit" data-testid="model-inst-add">
              Add instrument
            </button>
          </div>
          {formError && (
            <p className="qdb-error-text" role="alert" data-testid="model-form-error">
              {formError}
            </p>
          )}
        </form>
      )}
    </div>
  );
}

function InstrumentCard({
  instrument,
  wizard,
  onChange,
  onRemove,
}: {
  instrument: InstrumentModel;
  wizard: ReturnType<typeof useDesktopState>["assistant"]["wizard"];
  onChange: (updater: (instrument: InstrumentModel) => InstrumentModel) => void;
  onRemove: () => void;
}) {
  const driverEntry = wizard.attachments.find((entry) => entry.driver.driverRevisionId === instrument.driverRevisionId);
  const hints = driverEntry?.driver.staticScan.parameterHints ?? [];

  const [initName, setInitName] = useState("");
  const [initKind, setInitKind] = useState<"string" | "number" | "boolean" | "null" | "json">("string");
  const [initValue, setInitValue] = useState("");
  const [initError, setInitError] = useState<string | null>(null);

  const [paramPath, setParamPath] = useState("");
  const [paramAlias, setParamAlias] = useState("");
  const [paramLabel, setParamLabel] = useState("");
  const [paramUnit, setParamUnit] = useState("");
  const [limitsMin, setLimitsMin] = useState("");
  const [limitsMax, setLimitsMax] = useState("");
  const [paramStep, setParamStep] = useState("");
  const [paramScale, setParamScale] = useState("");
  const [paramOffset, setParamOffset] = useState("");
  const [paramInterDelay, setParamInterDelay] = useState("");
  const [paramPostDelay, setParamPostDelay] = useState("");
  const [paramError, setParamError] = useState<string | null>(null);

  const addInit = () => {
    setInitError(null);
    const trimmed = initName.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) {
      setInitError("Init key must be a Python identifier.");
      return;
    }
    if (["name", "address", "port"].includes(trimmed)) {
      setInitError("Station owns name, address, and port — they cannot be init keys.");
      return;
    }
    if (instrument.init.some((entry) => entry.name === trimmed)) {
      setInitError(`Init key ${trimmed} already exists.`);
      return;
    }
    let value: DesktopStationValueV1;
    try {
      if (initKind === "string") value = { kind: "string", value: initValue };
      else if (initKind === "number") {
        const parsed = Number(initValue);
        if (!Number.isFinite(parsed)) throw new Error("not a number");
        value = { kind: "number", value: parsed };
      } else if (initKind === "boolean") value = { kind: "boolean", value: initValue === "true" };
      else if (initKind === "null") value = { kind: "null" };
      else value = jsonToStationValue(JSON.parse(initValue));
    } catch {
      setInitError(initKind === "json" ? "Value is not valid JSON." : "Value is not a finite number.");
      return;
    }
    onChange((current) => ({ ...current, init: [...current.init, { name: trimmed, value }] }));
    setInitName("");
    setInitValue("");
  };

  const addParameter = () => {
    setParamError(null);
    const trimmed = paramPath.trim();
    if (!/^(?:\w+(?:\[\d+\])*)(?:\.\w+(?:\[\d+\])*)*$/.test(trimmed)) {
      setParamError("Parameter path is invalid.");
      return;
    }
    if (instrument.parameters.some((parameter) => parameter.path === trimmed)) {
      setParamError(`Parameter ${trimmed} already exists.`);
      return;
    }
    let limits: [number, number] | undefined;
    if (limitsMin.trim() || limitsMax.trim()) {
      const lower = Number(limitsMin);
      const upper = Number(limitsMax);
      if (!Number.isFinite(lower) || !Number.isFinite(upper) || lower >= upper) {
        setParamError("Limits must be two numbers with min < max.");
        return;
      }
      limits = [lower, upper];
    }
    const numericField = (raw: string, label: string): number | undefined => {
      if (!raw.trim()) return undefined;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) throw new Error(`${label} must be a number.`);
      return parsed;
    };
    try {
      const parameter: InstrumentModel["parameters"][number] = {
        path: trimmed,
        ...(paramAlias.trim() ? { alias: paramAlias.trim() } : {}),
        ...(paramLabel.trim() ? { label: paramLabel.trim() } : {}),
        ...(paramUnit.trim() ? { unit: paramUnit.trim() } : {}),
        ...(limits ? { limits } : {}),
        ...(numericField(paramInterDelay, "interDelay") !== undefined ? { interDelay: numericField(paramInterDelay, "interDelay") } : {}),
        ...(numericField(paramPostDelay, "postDelay") !== undefined ? { postDelay: numericField(paramPostDelay, "postDelay") } : {}),
        ...(numericField(paramOffset, "offset") !== undefined ? { offset: numericField(paramOffset, "offset") } : {}),
        ...(numericField(paramScale, "scale") !== undefined ? { scale: numericField(paramScale, "scale") } : {}),
        ...(numericField(paramStep, "step") !== undefined ? { step: numericField(paramStep, "step") } : {}),
      };
      onChange((current) => ({ ...current, parameters: [...current.parameters, parameter] }));
    } catch (cause) {
      setParamError(cause instanceof Error ? cause.message : String(cause));
      return;
    }
    setParamPath("");
    setParamAlias("");
    setParamLabel("");
    setParamUnit("");
    setLimitsMin("");
    setLimitsMax("");
    setParamStep("");
    setParamScale("");
    setParamOffset("");
    setParamInterDelay("");
    setParamPostDelay("");
  };

  const name = instrument.name;

  return (
    <li className="qdb-model-inst" data-testid={`model-inst-${name}`}>
      <div className="qdb-station-row">
        <span className="qdb-station-name">{name}</span>
        <span className="qdb-station-path">
          {driverEntry ? `${driverEntry.driver.moduleName}.${driverEntry.driver.className}` : instrument.driverRevisionId.slice(0, 12)}
        </span>
        {instrument.address !== undefined && <code>{instrument.address}</code>}
        {instrument.port !== undefined && <code>:{instrument.port}</code>}
        <button className="qdb-button" onClick={onRemove} data-testid={`model-inst-remove-${name}`}>
          Remove
        </button>
      </div>

      <div className="qdb-model-section">
        <h6 className="qdb-panel-title">Init arguments</h6>
        {instrument.init.length > 0 && (
          <ul className="qdb-model-entries" data-testid={`model-init-list-${name}`}>
            {instrument.init.map((entry) => (
              <li key={entry.name} data-testid={`model-init-entry-${name}-${entry.name}`}>
                <code>{entry.name}</code> = <code>{stationValueText(entry.value)}</code>
              </li>
            ))}
          </ul>
        )}
        <div className="qdb-form-row">
          <input className="qdb-input" value={initName} onChange={(event) => setInitName(event.target.value)} placeholder="timeout" aria-label={`Init key for ${name}`} data-testid={`model-init-name-${name}`} />
          <select className="qdb-input" value={initKind} onChange={(event) => setInitKind(event.target.value as typeof initKind)} aria-label={`Init value kind for ${name}`} data-testid={`model-init-kind-${name}`}>
            <option value="string">string</option>
            <option value="number">number</option>
            <option value="boolean">boolean</option>
            <option value="null">null</option>
            <option value="json">list/map (JSON)</option>
          </select>
          {initKind === "boolean" ? (
            <select className="qdb-input" value={initValue} onChange={(event) => setInitValue(event.target.value)} aria-label={`Init value for ${name}`} data-testid={`model-init-value-${name}`}>
              <option value="true">true</option>
              <option value="false">false</option>
            </select>
          ) : initKind === "null" ? null : initKind === "json" ? (
            <input className="qdb-input" value={initValue} onChange={(event) => setInitValue(event.target.value)} placeholder='[1, 2] or {"a": 1}' aria-label={`Init value for ${name}`} data-testid={`model-init-value-${name}`} />
          ) : (
            <input className="qdb-input" value={initValue} onChange={(event) => setInitValue(event.target.value)} placeholder={initKind === "number" ? "2" : "value"} aria-label={`Init value for ${name}`} data-testid={`model-init-value-${name}`} />
          )}
          <button className="qdb-button" onClick={addInit} data-testid={`model-init-add-${name}`}>
            Add init
          </button>
        </div>
        {initError && <p className="qdb-error-text" role="alert">{initError}</p>}
      </div>

      <div className="qdb-model-section">
        <h6 className="qdb-panel-title">Parameters</h6>
        {hints.length > 0 && (
          <p className="qdb-panel-note" data-testid={`model-param-hints-${name}`}>
            Static scan hints: {hints.join(", ")}
          </p>
        )}
        {instrument.parameters.length > 0 && (
          <ul className="qdb-model-entries" data-testid={`model-param-list-${name}`}>
            {instrument.parameters.map((parameter) => (
              <li key={parameter.path} data-testid={`model-param-entry-${name}-${parameter.path}`}>
                <code>{parameter.path}</code>
                {parameter.alias ? ` (alias ${parameter.alias})` : ""}
                {parameter.label ? ` — ${parameter.label}` : ""}
                {parameter.unit ? ` [${parameter.unit}]` : ""}
                {parameter.limits ? ` limits ${parameter.limits[0]}…${parameter.limits[1]}` : ""}
              </li>
            ))}
          </ul>
        )}
        <div className="qdb-form-row">
          <input className="qdb-input" value={paramPath} onChange={(event) => setParamPath(event.target.value)} placeholder="voltage" aria-label={`Parameter path for ${name}`} data-testid={`model-param-path-${name}`} />
          <input className="qdb-input" value={paramAlias} onChange={(event) => setParamAlias(event.target.value)} placeholder="alias (optional)" aria-label={`Parameter alias for ${name}`} data-testid={`model-param-alias-${name}`} />
          <input className="qdb-input" value={paramLabel} onChange={(event) => setParamLabel(event.target.value)} placeholder="label (optional)" aria-label={`Parameter label for ${name}`} data-testid={`model-param-label-${name}`} />
          <input className="qdb-input" value={paramUnit} onChange={(event) => setParamUnit(event.target.value)} placeholder="unit (optional)" aria-label={`Parameter unit for ${name}`} data-testid={`model-param-unit-${name}`} />
        </div>
        <div className="qdb-form-row">
          <input className="qdb-input" value={limitsMin} onChange={(event) => setLimitsMin(event.target.value)} placeholder="limit min" aria-label={`Parameter limit min for ${name}`} data-testid={`model-param-limits-min-${name}`} />
          <input className="qdb-input" value={limitsMax} onChange={(event) => setLimitsMax(event.target.value)} placeholder="limit max" aria-label={`Parameter limit max for ${name}`} data-testid={`model-param-limits-max-${name}`} />
          <input className="qdb-input" value={paramStep} onChange={(event) => setParamStep(event.target.value)} placeholder="step" aria-label={`Parameter step for ${name}`} data-testid={`model-param-step-${name}`} />
          <input className="qdb-input" value={paramScale} onChange={(event) => setParamScale(event.target.value)} placeholder="scale" aria-label={`Parameter scale for ${name}`} data-testid={`model-param-scale-${name}`} />
          <input className="qdb-input" value={paramOffset} onChange={(event) => setParamOffset(event.target.value)} placeholder="offset" aria-label={`Parameter offset for ${name}`} data-testid={`model-param-offset-${name}`} />
          <input className="qdb-input" value={paramInterDelay} onChange={(event) => setParamInterDelay(event.target.value)} placeholder="inter delay" aria-label={`Parameter inter delay for ${name}`} data-testid={`model-param-inter-${name}`} />
          <input className="qdb-input" value={paramPostDelay} onChange={(event) => setParamPostDelay(event.target.value)} placeholder="post delay" aria-label={`Parameter post delay for ${name}`} data-testid={`model-param-post-${name}`} />
          <button className="qdb-button" onClick={addParameter} data-testid={`model-param-add-${name}`}>
            Add parameter
          </button>
        </div>
        {paramError && <p className="qdb-error-text" role="alert">{paramError}</p>}
      </div>
    </li>
  );
}
