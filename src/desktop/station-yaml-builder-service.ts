import { createHash } from "node:crypto";
import { stringify } from "yaml";

const BUILDER_POLICY_REVISION = "qdevbot.station-yaml-builder/1" as const;
const YAML_POLICY_REVISION = "qdevbot.station-yaml/1+yaml@2.8.2" as const;
const MAX_INSTRUMENTS = 64;
const MAX_TEXT_LENGTH = 4_096;
const MAX_VALUE_DEPTH = 6;
const MAX_VALUE_NODES = 2_048;
const MAX_MODEL_NODES = 8_192;
const MAX_MODEL_TEXT_BYTES = 128 * 1024;
const MAX_STATION_YAML_BYTES = 256 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const MODULE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const PARAMETER_PATH_PATTERN = /^(?:\w+(?:\[\d+\])*)(?:\.\w+(?:\[\d+\])*)*$/;
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const CREDENTIAL_VALUE_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\b(?:gh[oprsu]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|AIza[A-Za-z0-9_-]{20,})\b/,
];
const CREDENTIAL_KEY_TERMS = [
  "accesskey",
  "apikey",
  "auth",
  "authentication",
  "authorization",
  "clientsecret",
  "cookie",
  "credential",
  "passwd",
  "password",
  "privatekey",
  "secret",
  "sessionkey",
  "token",
];
const FORBIDDEN_MAP_KEYS = new Set(["__proto__", "prototype", "constructor", "initial_value"]);
const DEFAULT_RESERVED_STATION_INSTRUMENT_NAMES = [
  "all_instruments",
  "config",
  "config_file",
  "config_files",
  "instrument",
  "metadata",
] as const;
const MODEL_FIELDS = new Set(["schemaVersion", "instruments"]);
const INSTRUMENT_FIELDS = new Set(["name", "driverRevisionId", "address", "port", "init", "parameters"]);
const INIT_ENTRY_FIELDS = new Set(["name", "value"]);
const PARAMETER_FIELDS = new Set([
  "path",
  "alias",
  "label",
  "unit",
  "limits",
  "interDelay",
  "postDelay",
  "offset",
  "scale",
  "step",
]);

export type DesktopStationValueV1 =
  | { kind: "null" }
  | { kind: "boolean"; value: boolean }
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "list"; items: DesktopStationValueV1[] }
  | { kind: "map"; entries: Array<{ key: string; value: DesktopStationValueV1 }> };

export interface DesktopStructuredStationV1 {
  schemaVersion: typeof BUILDER_POLICY_REVISION;
  instruments: Array<{
    name: string;
    driverRevisionId: string;
    address?: string;
    port?: number;
    init: Array<{ name: string; value: DesktopStationValueV1 }>;
    parameters: Array<{
      path: string;
      alias?: string;
      label?: string;
      unit?: string;
      limits?: [number, number];
      interDelay?: number;
      postDelay?: number;
      offset?: number;
      scale?: number;
      step?: number;
    }>;
  }>;
}

export interface DesktopStationImportTemplateV1 {
  schemaVersion: "qdevbot.station-import-template/1";
  instruments: Array<{
    name: string;
    driverType: string;
    address?: string;
    port?: number;
    init: Array<{ name: string; value: DesktopStationValueV1 }>;
    parameters: DesktopStructuredStationV1["instruments"][number]["parameters"];
  }>;
}

export interface DesktopStationImportTemplateIssue {
  severity: "error" | "warning";
  code: string;
  path: string;
  message: string;
}

export interface DesktopStationImportTemplateProjection {
  schemaVersion: "qdevbot.station-import-projection/1";
  template: DesktopStationImportTemplateV1 | null;
  issues: DesktopStationImportTemplateIssue[];
}

export interface DesktopStationYamlResolvedDriver {
  driverRevisionId: string;
  capabilityRevisionId: string;
  moduleName: string;
  moduleSourceSha256?: string;
  className: string;
  allowedInitKeys: string[];
  requiredInitKeys: string[];
  allowsAddress: boolean;
  requiresAddress: boolean;
  allowsPort: boolean;
  requiresPort: boolean;
  allowedParameterPaths: string[];
  reservedAliasNames: string[];
  capabilityEvidence: "reviewed-static" | "reviewed-runtime-observation" | "probed-runtime";
  runtimeVerified: boolean;
}

export interface DesktopStationYamlBuilderPreview {
  stationYaml: string;
  stationYamlSha256: string;
  normalizedModel: DesktopStructuredStationV1;
  normalizedModelSha256: string;
  builderPolicyRevision: typeof BUILDER_POLICY_REVISION;
  yamlPolicyRevision: typeof YAML_POLICY_REVISION;
  instruments: Array<{ name: string; driverRevisionId: string; driverType: string }>;
  driverBindings: DesktopStationYamlResolvedDriver[];
  userDriverCodeExecuted: false;
}

type DriverResolver = (driverRevisionId: string) => DesktopStationYamlResolvedDriver;

interface ValueCounter {
  nodes: number;
}

interface ModelBudget {
  nodes: number;
  textBytes: number;
  seen: WeakSet<object>;
}

interface NormalizedInstrument {
  model: DesktopStructuredStationV1["instruments"][number];
  stationValue: Record<string, unknown>;
  binding: DesktopStationYamlResolvedDriver;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function codeUnitCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isCredentialKey(value: string): boolean {
  const compact = value.normalize("NFC").toLowerCase().replace(/[^a-z0-9]/g, "");
  return CREDENTIAL_KEY_TERMS.some((term) => compact.includes(term));
}

function pathHasForbiddenSegment(path: string): boolean {
  return path.split(".").some((segment) => FORBIDDEN_MAP_KEYS.has(segment.replace(/\[\d+\]/g, "")));
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.has(key)).sort(codeUnitCompare);
  if (unknown[0]) throw new Error(`${label} contains an unknown field.`);
}

function enforceModelBudget(
  value: unknown,
  depth = 0,
  budget: ModelBudget = { nodes: 0, textBytes: 0, seen: new WeakSet() },
): void {
  budget.nodes += 1;
  if (budget.nodes > MAX_MODEL_NODES) throw new Error("Station structured input exceeds the global node budget.");
  if (typeof value === "string") {
    budget.textBytes += Buffer.byteLength(value);
    if (budget.textBytes > MAX_MODEL_TEXT_BYTES) throw new Error("Station structured input exceeds the global text budget.");
    return;
  }
  if (!value || typeof value !== "object") return;
  if (depth > MAX_VALUE_DEPTH + 8) throw new Error("Station structured input exceeds the global nesting budget.");
  if (budget.seen.has(value)) throw new Error("Station structured input must not contain cyclic objects.");
  budget.seen.add(value);
  if (Array.isArray(value)) {
    for (const entry of value) enforceModelBudget(entry, depth + 1, budget);
  } else {
    for (const [key, entry] of Object.entries(value)) {
      enforceModelBudget(key, depth + 1, budget);
      enforceModelBudget(entry, depth + 1, budget);
    }
  }
  budget.seen.delete(value);
}

function normalizedText(value: unknown, label: string, allowEmpty = false): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string.`);
  const normalized = value.normalize("NFC");
  if ((!allowEmpty && normalized.length === 0) || normalized.length > MAX_TEXT_LENGTH) {
    throw new Error(`${label} must be ${allowEmpty ? "a" : "a non-empty"} bounded string.`);
  }
  if (CONTROL_CHARACTER_PATTERN.test(normalized)) throw new Error(`${label} must not contain control characters.`);
  return normalized;
}

function containsCredentialValue(value: string): boolean {
  if (CREDENTIAL_VALUE_PATTERNS.some((pattern) => pattern.test(value))) return true;
  for (const match of value.matchAll(/\b([A-Za-z][A-Za-z0-9_-]{1,64})\s*[:=]\s*\S+/g)) {
    if (isCredentialKey(match[1]!)) return true;
  }
  return false;
}

function isSensitiveMaterialName(value: string): boolean {
  return isCredentialKey(value) || containsCredentialValue(value);
}

function materialText(value: unknown, label: string, allowEmpty = false): string {
  const normalized = normalizedText(value, label, allowEmpty);
  if (containsCredentialValue(normalized)) {
    throw new Error(`${label} contains credential-like text; use a runtime credential reference.`);
  }
  return normalized;
}

function normalizedNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`${label} must be a finite number.`);
  return Object.is(value, -0) ? 0 : value;
}

function normalizedNameSet(value: unknown, label: string, pattern: RegExp): Set<string> {
  if (!Array.isArray(value) || value.length > MAX_VALUE_NODES) throw new Error(`${label} must be a bounded array.`);
  const result = new Set<string>();
  for (const entry of value) {
    const name = normalizedText(entry, label);
    if (!pattern.test(name)) throw new Error(`${label} contains an invalid name.`);
    if (result.has(name)) throw new Error(`${label} contains a duplicate name.`);
    result.add(name);
  }
  return result;
}

function normalizeDriverBinding(value: unknown, expectedRevisionId: string): DesktopStationYamlResolvedDriver {
  if (!isPlainRecord(value)) throw new Error(`Driver binding ${expectedRevisionId} is corrupt.`);
  const fields = new Set([
    "driverRevisionId",
    "capabilityRevisionId",
    "moduleName",
    "moduleSourceSha256",
    "className",
    "allowedInitKeys",
    "requiredInitKeys",
    "allowsAddress",
    "requiresAddress",
    "allowsPort",
    "requiresPort",
    "allowedParameterPaths",
    "reservedAliasNames",
    "capabilityEvidence",
    "runtimeVerified",
  ]);
  rejectUnknownFields(value, fields, "driver binding");
  if (value.driverRevisionId !== expectedRevisionId) throw new Error("Resolved driver binding does not match its immutable revision ID.");
  if (typeof value.capabilityRevisionId !== "string" || !SHA256_PATTERN.test(value.capabilityRevisionId)) {
    throw new Error("Resolved driver capability revision must be a SHA-256 hash.");
  }
  const moduleName = normalizedText(value.moduleName, "Driver module name");
  const className = normalizedText(value.className, "Driver class name");
  if (!MODULE_PATTERN.test(moduleName) || !IDENTIFIER_PATTERN.test(className) || isSensitiveMaterialName(moduleName) || isSensitiveMaterialName(className)) {
    throw new Error("Resolved driver module and class must be Python identifiers.");
  }
  if (
    value.capabilityEvidence !== "reviewed-static" &&
    value.capabilityEvidence !== "reviewed-runtime-observation" &&
    value.capabilityEvidence !== "probed-runtime"
  ) {
    throw new Error("Resolved driver capability evidence kind is invalid.");
  }
  if (typeof value.runtimeVerified !== "boolean") throw new Error("Resolved driver runtime verification flag is invalid.");
  if (value.moduleSourceSha256 !== undefined && (
    typeof value.moduleSourceSha256 !== "string" || !SHA256_PATTERN.test(value.moduleSourceSha256)
  )) throw new Error("Resolved driver module source hash is invalid.");
  if (["reviewed-static", "reviewed-runtime-observation"].includes(String(value.capabilityEvidence)) && value.runtimeVerified) {
    throw new Error("Reviewed static or observed driver capabilities cannot claim runtime verification.");
  }
  if (value.capabilityEvidence === "probed-runtime" && !value.runtimeVerified) {
    throw new Error("Probed-runtime driver capabilities require runtime verification evidence.");
  }
  const allowedInitKeys = [...normalizedNameSet(value.allowedInitKeys, "Allowed init keys", IDENTIFIER_PATTERN)].sort(codeUnitCompare);
  const requiredInitKeys = [...normalizedNameSet(value.requiredInitKeys, "Required init keys", IDENTIFIER_PATTERN)].sort(codeUnitCompare);
  if ([...allowedInitKeys, ...requiredInitKeys].some((key) => ["name", "address", "port"].includes(key))) {
    throw new Error("Resolved driver init capability must keep name, address, and port as Station-owned fields.");
  }
  if (requiredInitKeys.some((key) => !allowedInitKeys.includes(key))) {
    throw new Error("Resolved driver required init keys must be present in the allowed init keys.");
  }
  if (
    typeof value.allowsAddress !== "boolean" || typeof value.requiresAddress !== "boolean" ||
    typeof value.allowsPort !== "boolean" || typeof value.requiresPort !== "boolean" ||
    value.requiresAddress && !value.allowsAddress || value.requiresPort && !value.allowsPort
  ) throw new Error("Resolved driver address or port capability is invalid.");
  const allowedParameterPaths = [...normalizedNameSet(value.allowedParameterPaths, "Allowed parameter paths", PARAMETER_PATH_PATTERN)].sort(codeUnitCompare);
  const reservedAliasNames = [...normalizedNameSet(value.reservedAliasNames, "Reserved alias names", IDENTIFIER_PATTERN)].sort(codeUnitCompare);
  if (allowedInitKeys.some(isSensitiveMaterialName) || allowedParameterPaths.some(isSensitiveMaterialName) || reservedAliasNames.some(isSensitiveMaterialName)) {
    throw new Error("Resolved driver capability names must not contain credential fields.");
  }
  return {
    driverRevisionId: expectedRevisionId,
    capabilityRevisionId: value.capabilityRevisionId,
    moduleName,
    ...(value.moduleSourceSha256 !== undefined ? { moduleSourceSha256: value.moduleSourceSha256 } : {}),
    className,
    allowedInitKeys,
    requiredInitKeys,
    allowsAddress: value.allowsAddress,
    requiresAddress: value.requiresAddress,
    allowsPort: value.allowsPort,
    requiresPort: value.requiresPort,
    allowedParameterPaths,
    reservedAliasNames,
    capabilityEvidence: value.capabilityEvidence,
    runtimeVerified: value.runtimeVerified,
  };
}

function normalizeStationValue(
  value: unknown,
  path: string,
  depth: number,
  counter: ValueCounter,
): { model: DesktopStationValueV1; plain: unknown } {
  counter.nodes += 1;
  if (counter.nodes > MAX_VALUE_NODES) throw new Error("Station structured values exceed the bounded item count.");
  if (depth > MAX_VALUE_DEPTH) throw new Error("Station structured values exceed the bounded nesting depth.");
  if (!isPlainRecord(value)) throw new Error(`${path} must be a discriminated Station value object.`);
  if (typeof value.kind !== "string") throw new Error(`${path}.kind is required.`);

  switch (value.kind) {
    case "null":
      rejectUnknownFields(value, new Set(["kind"]), "Station value");
      return { model: { kind: "null" }, plain: null };
    case "boolean":
      rejectUnknownFields(value, new Set(["kind", "value"]), "Station value");
      if (typeof value.value !== "boolean") throw new Error(`${path}.value must be boolean.`);
      return { model: { kind: "boolean", value: value.value }, plain: value.value };
    case "number": {
      rejectUnknownFields(value, new Set(["kind", "value"]), "Station value");
      const number = normalizedNumber(value.value, `${path}.value`);
      return { model: { kind: "number", value: number }, plain: number };
    }
    case "string": {
      rejectUnknownFields(value, new Set(["kind", "value"]), "Station value");
      const text = materialText(value.value, `${path}.value`, true);
      return { model: { kind: "string", value: text }, plain: text };
    }
    case "list": {
      rejectUnknownFields(value, new Set(["kind", "items"]), "Station value");
      if (!Array.isArray(value.items) || value.items.length > MAX_VALUE_NODES) throw new Error(`${path}.items must be a bounded array.`);
      const normalized = value.items.map((entry, index) => normalizeStationValue(entry, `${path}.items[${index}]`, depth + 1, counter));
      return { model: { kind: "list", items: normalized.map((entry) => entry.model) }, plain: normalized.map((entry) => entry.plain) };
    }
    case "map": {
      rejectUnknownFields(value, new Set(["kind", "entries"]), "Station value");
      if (!Array.isArray(value.entries) || value.entries.length > MAX_VALUE_NODES) throw new Error(`${path}.entries must be a bounded array.`);
      const normalized: Array<{ key: string; model: DesktopStationValueV1; plain: unknown }> = [];
      const keys = new Set<string>();
      value.entries.forEach((entry, index) => {
        if (!isPlainRecord(entry)) throw new Error(`${path}.entries[${index}] must be an object.`);
        rejectUnknownFields(entry, new Set(["key", "value"]), "Station map entry");
        const key = normalizedText(entry.key, `${path}.entries[${index}].key`);
        if (FORBIDDEN_MAP_KEYS.has(key)) throw new Error(`${path} contains a forbidden map key.`);
        if (isSensitiveMaterialName(key)) throw new Error(`${path} contains a credential field.`);
        if (keys.has(key)) throw new Error(`${path} contains a duplicate map key.`);
        keys.add(key);
        const child = normalizeStationValue(entry.value, `${path}.entries[${index}].value`, depth + 1, counter);
        normalized.push({ key, model: child.model, plain: child.plain });
      });
      normalized.sort((left, right) => codeUnitCompare(left.key, right.key));
      return {
        model: { kind: "map", entries: normalized.map(({ key, model }) => ({ key, value: model })) },
        plain: Object.fromEntries(normalized.map(({ key, plain }) => [key, plain])),
      };
    }
    default:
      throw new Error(`${path}.kind is invalid.`);
  }
}

function normalizeParameter(
  value: unknown,
  instrumentName: string,
  binding: DesktopStationYamlResolvedDriver,
  usedPaths: Set<string>,
  usedAliases: Set<string>,
): { model: DesktopStructuredStationV1["instruments"][number]["parameters"][number]; stationValue: Record<string, unknown> } {
  if (!isPlainRecord(value)) throw new Error(`Instrument ${instrumentName} parameter entry must be an object.`);
  rejectUnknownFields(value, PARAMETER_FIELDS, "parameter");
  const path = normalizedText(value.path, `Instrument ${instrumentName} parameter path`);
  if (!PARAMETER_PATH_PATTERN.test(path) || pathHasForbiddenSegment(path) || isSensitiveMaterialName(path)) {
    throw new Error("Instrument parameter path is invalid.");
  }
  if (!binding.allowedParameterPaths.includes(path)) throw new Error("Parameter is not present in the bound capability for the instrument.");
  if (usedPaths.has(path)) throw new Error("Instrument has a duplicate parameter path.");
  usedPaths.add(path);

  const model: DesktopStructuredStationV1["instruments"][number]["parameters"][number] = { path };
  const stationValue: Record<string, unknown> = {};
  if (value.alias !== undefined) {
    const alias = normalizedText(value.alias, `Instrument ${instrumentName} parameter ${path} alias`);
    if (!IDENTIFIER_PATTERN.test(alias) || isSensitiveMaterialName(alias)) throw new Error("Parameter alias must be a non-sensitive identifier.");
    const capabilityNames = new Set(binding.allowedParameterPaths.flatMap((item) => [item, item.split(".").at(-1) ?? item]));
    if (capabilityNames.has(alias) || binding.reservedAliasNames.includes(alias) || usedAliases.has(alias)) {
      throw new Error("Parameter alias collides with a known parameter, method, component, or alias.");
    }
    usedAliases.add(alias);
    model.alias = alias;
    stationValue.alias = alias;
  }
  for (const [inputKey, outputKey] of [["label", "label"], ["unit", "unit"]] as const) {
    if (value[inputKey] === undefined) continue;
    const text = materialText(value[inputKey], `Instrument ${instrumentName} parameter ${path} ${inputKey}`, true);
    model[inputKey] = text;
    stationValue[outputKey] = text;
  }
  if (value.limits !== undefined) {
    if (!Array.isArray(value.limits) || value.limits.length !== 2) throw new Error(`Parameter ${path} limits must be a two-number array.`);
    const lower = normalizedNumber(value.limits[0], `Parameter ${path} limits[0]`);
    const upper = normalizedNumber(value.limits[1], `Parameter ${path} limits[1]`);
    if (lower >= upper) throw new Error(`Parameter ${path} limits must be ordered lower than upper.`);
    model.limits = [lower, upper];
  }
  for (const [inputKey, outputKey] of [
    ["interDelay", "inter_delay"],
    ["postDelay", "post_delay"],
    ["offset", "offset"],
    ["scale", "scale"],
    ["step", "step"],
  ] as const) {
    if (value[inputKey] === undefined) continue;
    const number = normalizedNumber(value[inputKey], `Parameter ${path} ${inputKey}`);
    if ((inputKey === "interDelay" || inputKey === "postDelay") && number < 0) throw new Error(`Parameter ${path} ${inputKey} must not be negative.`);
    if (inputKey === "step" && number <= 0) throw new Error(`Parameter ${path} step must be positive.`);
    if (inputKey === "scale" && number === 0) throw new Error(`Parameter ${path} scale must not be zero.`);
    model[inputKey] = number;
    stationValue[outputKey] = number;
  }
  if (model.limits) stationValue.limits = model.limits;
  return { model, stationValue };
}

function normalizeInstrument(
  value: unknown,
  resolveDriver: DriverResolver,
  counter: ValueCounter,
  reservedInstrumentNames: ReadonlySet<string>,
): NormalizedInstrument {
  if (!isPlainRecord(value)) throw new Error("Each Station instrument must be an object.");
  rejectUnknownFields(value, INSTRUMENT_FIELDS, "instrument");
  const name = normalizedText(value.name, "Instrument name");
  if (!IDENTIFIER_PATTERN.test(name) || FORBIDDEN_MAP_KEYS.has(name) || isSensitiveMaterialName(name)) {
    throw new Error("Instrument name must be a non-sensitive ASCII Python identifier up to 64 characters.");
  }
  if (reservedInstrumentNames.has(name)) throw new Error(`Instrument name ${name} collides with the QCoDeS Station API load_${name}.`);
  const driverRevisionId = normalizedText(value.driverRevisionId, `Instrument ${name} driver revision`).toLowerCase();
  if (!SHA256_PATTERN.test(driverRevisionId)) throw new Error(`Instrument ${name} driver revision must be a SHA-256 hash.`);
  const binding = normalizeDriverBinding(resolveDriver(driverRevisionId), driverRevisionId);
  const driverType = `${binding.moduleName}.${binding.className}`;
  const stationValue: Record<string, unknown> = { type: driverType };

  let address: string | undefined;
  if (value.address !== undefined) {
    if (!binding.allowsAddress) throw new Error(`Instrument ${name} driver does not explicitly support an address argument.`);
    address = materialText(value.address, `Instrument ${name} address`);
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s]*@/.test(address)) throw new Error(`Instrument ${name} address must not contain credentials.`);
    stationValue.address = address;
  }
  let port: number | undefined;
  if (value.port !== undefined) {
    if (!binding.allowsPort) throw new Error(`Instrument ${name} driver does not explicitly support a port argument.`);
    if (!Number.isInteger(value.port) || (value.port as number) < 1 || (value.port as number) > 65_535) {
      throw new Error(`Instrument ${name} port must be an integer from 1 to 65535.`);
    }
    port = value.port as number;
    stationValue.port = port;
  }

  if (!Array.isArray(value.init) || value.init.length > MAX_VALUE_NODES) throw new Error(`Instrument ${name} init must be a bounded array.`);
  const initEntries: Array<{ name: string; value: DesktopStationValueV1; plain: unknown }> = [];
  const initNames = new Set<string>();
  value.init.forEach((entry, index) => {
    if (!isPlainRecord(entry)) throw new Error(`Instrument ${name} init[${index}] must be an object.`);
    rejectUnknownFields(entry, INIT_ENTRY_FIELDS, "init entry");
    const initName = normalizedText(entry.name, `Instrument ${name} init[${index}].name`);
    if (!IDENTIFIER_PATTERN.test(initName)) throw new Error("Instrument init key must be a Python identifier.");
    if (["name", "address", "port"].includes(initName)) {
      throw new Error(`Instrument ${name} init.${initName} is forbidden; Station owns name, address, and port fields.`);
    }
    if (FORBIDDEN_MAP_KEYS.has(initName)) throw new Error("Instrument init key is forbidden.");
    if (isSensitiveMaterialName(initName)) throw new Error("Instrument init contains a credential field.");
    if (!binding.allowedInitKeys.includes(initName)) throw new Error("Instrument init key is not present in the bound capability.");
    if (initNames.has(initName)) throw new Error("Instrument has a duplicate init key.");
    initNames.add(initName);
    const normalized = normalizeStationValue(entry.value, `Instrument ${name} init.${initName}`, 0, counter);
    initEntries.push({ name: initName, value: normalized.model, plain: normalized.plain });
  });
  initEntries.sort((left, right) => codeUnitCompare(left.name, right.name));
  const missingRequiredInit = binding.requiredInitKeys.find((required) => !initNames.has(required));
  if (missingRequiredInit) throw new Error(`Instrument ${name} is missing a required init argument.`);
  if (binding.requiresAddress && address === undefined) throw new Error(`Instrument ${name} is missing its required address.`);
  if (binding.requiresPort && port === undefined) throw new Error(`Instrument ${name} is missing its required port.`);
  if (initEntries.length > 0) stationValue.init = Object.fromEntries(initEntries.map((entry) => [entry.name, entry.plain]));

  if (!Array.isArray(value.parameters) || value.parameters.length > MAX_VALUE_NODES) throw new Error(`Instrument ${name} parameters must be a bounded array.`);
  const usedPaths = new Set<string>();
  const usedAliases = new Set<string>();
  const parameters = value.parameters.map((entry) => normalizeParameter(entry, name, binding, usedPaths, usedAliases));
  parameters.sort((left, right) => codeUnitCompare(left.model.path, right.model.path));
  if (parameters.length > 0) stationValue.parameters = Object.fromEntries(parameters.map((entry) => [entry.model.path, entry.stationValue]));

  const model: DesktopStructuredStationV1["instruments"][number] = {
    name,
    driverRevisionId,
    ...(address !== undefined ? { address } : {}),
    ...(port !== undefined ? { port } : {}),
    init: initEntries.map(({ name: initName, value: initValue }) => ({ name: initName, value: initValue })),
    parameters: parameters.map((entry) => entry.model),
  };
  return { model, stationValue, binding };
}

function importValueFromPlain(
  value: unknown,
  path: string,
  depth: number,
  counter: ValueCounter,
): DesktopStationValueV1 {
  counter.nodes += 1;
  if (counter.nodes > MAX_VALUE_NODES) throw new Error("Imported Station values exceed the bounded item count.");
  if (depth > MAX_VALUE_DEPTH) throw new Error("Imported Station values exceed the bounded nesting depth.");
  if (value === null) return { kind: "null" };
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (typeof value === "number") return { kind: "number", value: normalizedNumber(value, path) };
  if (typeof value === "string") return { kind: "string", value: materialText(value, path, true) };
  if (Array.isArray(value)) {
    if (value.length > MAX_VALUE_NODES) throw new Error(`${path} is too large.`);
    return { kind: "list", items: value.map((entry, index) => importValueFromPlain(entry, `${path}[${index}]`, depth + 1, counter)) };
  }
  if (!isPlainRecord(value)) throw new Error(`${path} contains an unsupported YAML value.`);
  const entries: Array<{ key: string; value: DesktopStationValueV1 }> = [];
  for (const [rawKey, child] of Object.entries(value).sort(([left], [right]) => codeUnitCompare(left, right))) {
    const key = normalizedText(rawKey, `${path} key`);
    if (FORBIDDEN_MAP_KEYS.has(key) || isSensitiveMaterialName(key)) {
      throw new Error(`${path} contains a forbidden or credential-like key.`);
    }
    entries.push({ key, value: importValueFromPlain(child, `${path}.${key}`, depth + 1, counter) });
  }
  return { kind: "map", entries };
}

/** Convert the exact plain mapping emitted by the selected QCoDeS schema
 * parser into an unbound, non-executable Assistant template. Unsupported
 * QCoDeS load behaviors are explicit hard issues; nothing is silently lost. */
export function buildStationImportTemplate(value: unknown): DesktopStationImportTemplateProjection {
  const issues: DesktopStationImportTemplateIssue[] = [];
  const error = (code: string, path: string, message: string): void => {
    issues.push({ severity: "error", code, path, message });
  };
  try {
    enforceModelBudget(value);
  } catch (caught) {
    error(
      "IMPORT_CONFIG_LIMIT",
      "$.stationYaml",
      caught instanceof Error ? caught.message : "Imported Station configuration exceeds the supported limits.",
    );
    return { schemaVersion: "qdevbot.station-import-projection/1", template: null, issues };
  }
  if (!isPlainRecord(value) || !isPlainRecord(value.instruments)) {
    error("IMPORT_CONFIG_SHAPE", "$.stationYaml.instruments", "QCoDeS validation did not return an instrument mapping.");
    return { schemaVersion: "qdevbot.station-import-projection/1", template: null, issues };
  }
  const rootFields = Object.keys(value).filter((key) => key !== "instruments");
  for (const field of rootFields) error("IMPORT_ROOT_UNSUPPORTED", `$.stationYaml.${field}`, "This root field cannot be represented by the Station Assistant.");

  const counter: ValueCounter = { nodes: 0 };
  const instruments: DesktopStationImportTemplateV1["instruments"] = [];
  const reservedInstrumentNames = new Set<string>(DEFAULT_RESERVED_STATION_INSTRUMENT_NAMES);
  for (const [rawName, rawInstrument] of Object.entries(value.instruments).sort(([left], [right]) => codeUnitCompare(left, right))) {
    const path = `$.stationYaml.instruments.${rawName}`;
    try {
      const name = normalizedText(rawName, "Imported instrument name");
      if (!IDENTIFIER_PATTERN.test(name) || FORBIDDEN_MAP_KEYS.has(name) || reservedInstrumentNames.has(name) || isSensitiveMaterialName(name)) {
        throw new Error("Instrument name cannot be represented safely by the Station Assistant.");
      }
      if (!isPlainRecord(rawInstrument)) throw new Error("Instrument configuration must be a mapping.");
      const allowed = new Set(["type", "address", "port", "init", "parameters"]);
      for (const field of Object.keys(rawInstrument)) {
        if (allowed.has(field)) continue;
        const code = field === "initial_value" ? "IMPLICIT_STARTUP_WRITE"
          : field === "monitor" ? "IMPLICIT_MONITORING"
            : field === "enable_forced_reconnect" ? "FORCED_RECONNECT_UNSUPPORTED"
              : field === "add_parameters" ? "ADD_PARAMETERS_UNSUPPORTED"
                : field === "driver" ? "DEPRECATED_DRIVER_FIELD"
                  : "IMPORT_FIELD_UNSUPPORTED";
        error(code, `${path}.${field}`, `QCoDeS field ${field} cannot be migrated without changing load semantics.`);
      }
      const driverType = materialText(rawInstrument.type, `Imported instrument ${name} driver type`);
      if (!MODULE_PATTERN.test(driverType) || !driverType.includes(".")) throw new Error("Imported driver type must be a fully qualified Python class name.");
      const instrument: DesktopStationImportTemplateV1["instruments"][number] = {
        name,
        driverType,
        init: [],
        parameters: [],
      };
      if (rawInstrument.address !== undefined) {
        instrument.address = materialText(rawInstrument.address, `Imported instrument ${name} address`);
        if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/\s]*@/.test(instrument.address)) {
          throw new Error("Imported instrument address contains credentials.");
        }
      }
      if (rawInstrument.port !== undefined) {
        if (!Number.isInteger(rawInstrument.port) || Number(rawInstrument.port) < 1 || Number(rawInstrument.port) > 65_535) {
          throw new Error("Imported instrument port must be an integer from 1 to 65535.");
        }
        instrument.port = Number(rawInstrument.port);
      }
      if (rawInstrument.init !== undefined) {
        if (!isPlainRecord(rawInstrument.init)) throw new Error("Imported instrument init must be a mapping.");
        for (const [rawKey, initValue] of Object.entries(rawInstrument.init).sort(([left], [right]) => codeUnitCompare(left, right))) {
          const initName = normalizedText(rawKey, `Imported instrument ${name} init key`);
          // QCoDeS load_instrument removes an init.name equal to the Station
          // key before construction. Accept that conventional redundant form,
          // while keeping a mismatch as an explicit import error.
          if (initName === "name") {
            if (typeof initValue !== "string" || initValue !== name) {
              throw new Error("Imported init name must match the Station instrument name.");
            }
            continue;
          }
          if (isSensitiveMaterialName(initName)) {
            error("IMPORT_CREDENTIAL_MATERIAL", `${path}.init.${initName}`, "Credential-like init fields cannot be stored in a Station profile.");
            continue;
          }
          if (!IDENTIFIER_PATTERN.test(initName) || ["address", "port"].includes(initName) || FORBIDDEN_MAP_KEYS.has(initName)) {
            throw new Error(`Imported init key ${initName} cannot be represented safely.`);
          }
          instrument.init.push({ name: initName, value: importValueFromPlain(initValue, `${path}.init.${initName}`, 0, counter) });
        }
      }
      if (rawInstrument.parameters !== undefined) {
        if (!isPlainRecord(rawInstrument.parameters)) throw new Error("Imported instrument parameters must be a mapping.");
        for (const [parameterPath, rawParameter] of Object.entries(rawInstrument.parameters).sort(([left], [right]) => codeUnitCompare(left, right))) {
          const parameterLocation = `${path}.parameters.${parameterPath}`;
          if (!PARAMETER_PATH_PATTERN.test(parameterPath) || pathHasForbiddenSegment(parameterPath) || isSensitiveMaterialName(parameterPath)) {
            error("IMPORT_PARAMETER_PATH", parameterLocation, "Parameter path cannot be represented safely.");
            continue;
          }
          if (!isPlainRecord(rawParameter)) {
            error("IMPORT_PARAMETER_SHAPE", parameterLocation, "Parameter configuration must be a mapping.");
            continue;
          }
          const supported = new Set(["alias", "label", "unit", "limits", "inter_delay", "post_delay", "offset", "scale", "step"]);
          for (const field of Object.keys(rawParameter)) {
            if (supported.has(field)) continue;
            const code = field === "initial_value" ? "IMPLICIT_STARTUP_WRITE"
              : field === "monitor" ? "IMPLICIT_MONITORING"
                : "IMPORT_PARAMETER_FIELD_UNSUPPORTED";
            error(code, `${parameterLocation}.${field}`, `QCoDeS parameter field ${field} cannot be migrated without changing load semantics.`);
          }
          const parameter: DesktopStructuredStationV1["instruments"][number]["parameters"][number] = { path: parameterPath };
          if (rawParameter.alias !== undefined) {
            const alias = materialText(rawParameter.alias, `${parameterLocation}.alias`);
            if (!IDENTIFIER_PATTERN.test(alias) || isSensitiveMaterialName(alias)) throw new Error("Imported parameter alias is invalid.");
            parameter.alias = alias;
          }
          if (rawParameter.label !== undefined) parameter.label = materialText(rawParameter.label, `${parameterLocation}.label`, true);
          if (rawParameter.unit !== undefined) parameter.unit = materialText(rawParameter.unit, `${parameterLocation}.unit`, true);
          if (rawParameter.limits !== undefined) {
            if (
              !Array.isArray(rawParameter.limits) || rawParameter.limits.length !== 2 ||
              rawParameter.limits.some((limit) => typeof limit !== "number" || !Number.isFinite(limit))
            ) {
              error("IMPORT_LIMITS_UNSUPPORTED", `${parameterLocation}.limits`, "Only a two-number limits array can be migrated.");
            } else {
              const lower = normalizedNumber(rawParameter.limits[0], `${parameterLocation}.limits[0]`);
              const upper = normalizedNumber(rawParameter.limits[1], `${parameterLocation}.limits[1]`);
              if (lower >= upper) throw new Error("Imported parameter limits must be ordered.");
              parameter.limits = [lower, upper];
            }
          }
          for (const [source, target] of [
            ["inter_delay", "interDelay"], ["post_delay", "postDelay"], ["offset", "offset"],
            ["scale", "scale"], ["step", "step"],
          ] as const) {
            if (rawParameter[source] === undefined) continue;
            const number = normalizedNumber(rawParameter[source], `${parameterLocation}.${source}`);
            if ((source === "inter_delay" || source === "post_delay") && number < 0) throw new Error("Imported parameter delay cannot be negative.");
            if (source === "step" && number <= 0) throw new Error("Imported parameter step must be positive.");
            if (source === "scale" && number === 0) throw new Error("Imported parameter scale cannot be zero.");
            parameter[target] = number;
          }
          instrument.parameters.push(parameter);
        }
      }
      instruments.push(instrument);
    } catch (caught) {
      error("IMPORT_INSTRUMENT_UNSUPPORTED", path, caught instanceof Error ? caught.message : String(caught));
    }
  }
  if (instruments.length === 0) error("IMPORT_NO_INSTRUMENTS", "$.stationYaml.instruments", "No Station instrument can be migrated.");
  return {
    schemaVersion: "qdevbot.station-import-projection/1",
    template: issues.some((issue) => issue.severity === "error")
      ? null
      : { schemaVersion: "qdevbot.station-import-template/1", instruments },
    issues,
  };
}

export class DesktopStationYamlBuilderService {
  private readonly reservedInstrumentNames: ReadonlySet<string>;

  constructor(
    private readonly resolveDriver: DriverResolver,
    reservedInstrumentNames: readonly string[] = DEFAULT_RESERVED_STATION_INSTRUMENT_NAMES,
  ) {
    this.reservedInstrumentNames = new Set(reservedInstrumentNames.map((name) => normalizedText(name, "Reserved Station instrument name")));
  }

  preview(input: DesktopStructuredStationV1): DesktopStationYamlBuilderPreview {
    enforceModelBudget(input);
    if (!isPlainRecord(input)) throw new Error("Station builder input must be an object.");
    rejectUnknownFields(input, MODEL_FIELDS, "Station builder");
    if (input.schemaVersion !== BUILDER_POLICY_REVISION) throw new Error(`Station builder schemaVersion must be ${BUILDER_POLICY_REVISION}.`);
    if (!Array.isArray(input.instruments) || input.instruments.length < 1 || input.instruments.length > MAX_INSTRUMENTS) {
      throw new Error(`Station builder requires at least one instrument and supports at most ${MAX_INSTRUMENTS}.`);
    }
    const counter = { nodes: 0 };
    const bindingCache = new Map<string, DesktopStationYamlResolvedDriver>();
    const resolveOnce = (driverRevisionId: string): DesktopStationYamlResolvedDriver => {
      const cached = bindingCache.get(driverRevisionId);
      if (cached) return cached;
      const binding = normalizeDriverBinding(this.resolveDriver(driverRevisionId), driverRevisionId);
      bindingCache.set(driverRevisionId, binding);
      return binding;
    };
    const instruments = input.instruments
      .map((instrument) => normalizeInstrument(instrument, resolveOnce, counter, this.reservedInstrumentNames))
      .sort((left, right) => codeUnitCompare(left.model.name, right.model.name));
    for (let index = 1; index < instruments.length; index += 1) {
      if (instruments[index - 1]!.model.name === instruments[index]!.model.name) {
        throw new Error("Duplicate instrument name.");
      }
    }

    const normalizedModel: DesktopStructuredStationV1 = {
      schemaVersion: BUILDER_POLICY_REVISION,
      instruments: instruments.map((instrument) => instrument.model),
    };
    const stationValue = {
      instruments: Object.fromEntries(instruments.map((instrument) => [instrument.model.name, instrument.stationValue])),
    };
    const stationYaml = stringify(stationValue, {
      aliasDuplicateObjects: false,
      collectionStyle: "block",
      defaultKeyType: "PLAIN",
      defaultStringType: "QUOTE_DOUBLE",
      directives: false,
      doubleQuotedAsJSON: true,
      indent: 2,
      lineWidth: 0,
      minContentWidth: 0,
      schema: "core",
      sortMapEntries: false,
      version: "1.2",
    }).replace(/\r\n?/g, "\n").replace(/\n*$/, "\n");
    if (Buffer.byteLength(stationYaml) > MAX_STATION_YAML_BYTES) throw new Error("Generated Station YAML exceeds 256 KiB.");

    const driverBindings = [...bindingCache.values()]
      .sort((left, right) => codeUnitCompare(left.driverRevisionId, right.driverRevisionId));
    const moduleBindings = new Map<string, DesktopStationYamlResolvedDriver>();
    for (const binding of driverBindings) {
      const previous = moduleBindings.get(binding.moduleName);
      if (
        previous && previous.driverRevisionId !== binding.driverRevisionId &&
        (!previous.moduleSourceSha256 || previous.moduleSourceSha256 !== binding.moduleSourceSha256)
      ) {
        throw new Error("Station references different immutable drivers with the same Python module name.");
      }
      moduleBindings.set(binding.moduleName, binding);
    }
    return {
      stationYaml,
      stationYamlSha256: createHash("sha256").update(stationYaml).digest("hex"),
      normalizedModel,
      normalizedModelSha256: createHash("sha256").update(JSON.stringify(normalizedModel)).digest("hex"),
      builderPolicyRevision: BUILDER_POLICY_REVISION,
      yamlPolicyRevision: YAML_POLICY_REVISION,
      instruments: instruments.map((instrument) => ({
        name: instrument.model.name,
        driverRevisionId: instrument.model.driverRevisionId,
        driverType: `${instrument.binding.moduleName}.${instrument.binding.className}`,
      })),
      driverBindings,
      userDriverCodeExecuted: false,
    };
  }
}
