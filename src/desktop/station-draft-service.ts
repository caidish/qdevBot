import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type {
  DesktopStationAssistantCatalog,
  DesktopStationAssistantSource,
  DesktopStationControlDescriptorV1,
  DesktopStationDraftIssue,
  DesktopStationDraftValidation,
} from "./contract.js";
import {
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
} from "./simulated-station-provider.js";
import {
  DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
  DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
} from "./declarative-station-safety.js";
import {
  BUNDLED_INSTRMCP_REF,
  BUNDLED_INSTRMCP_REVISION,
  BUNDLED_INSTRMCP_STATION_PATH,
  BUNDLED_INSTRMCP_STATION_SHA256,
  BUNDLED_INSTRMCP_STATION_YAML,
} from "./instrmcp-station-reference.js";
import {
  defaultDesktopPython,
  isolatedPythonEnvironmentBootstrap,
  resolveSelectedPythonLayout,
} from "./runtime-environment-service.js";
import { buildStationImportTemplate } from "./station-yaml-builder-service.js";
import { applyPrivateMode, isolatedExecutablePath, openNoFollowSync, platformSystemEnvironment } from "./platform-filesystem.js";
import { WindowsPinnedDirectory, type WindowsFileHandle } from "./windows-handle-filesystem.js";
import { macosPythonLibraryNames } from "./macos-python-libraries.js";

const execFileAsync = promisify(execFile);
const AUDITED_QCODES_VERSION = "0.56.0";
const AUDITED_QCODES_SCHEMA_SHA256 = "0fc50cbed417a036c0759ec5c698b80257a18aec6a4aa3bebbc60e0505296364";
const MAX_PINNED_PYTHON_BYTES = 256 * 1024 * 1024;
// A cold isolated QCoDeS import is materially slower on Windows under parallel test and desktop load.
// Windows hosted runners can spend tens of seconds importing QCoDeS from a
// freshly provisioned Python tree while antivirus filters the package scan.
const QCODES_SCHEMA_VALIDATION_TIMEOUT_MS = process.platform === "win32" ? 90_000 : 15_000;
const AUDITED_QCODES_EXAMPLE_DRIVER_TYPES = new Set([
  "qcodes.instrument_drivers.mock_instruments.MockDAC",
  "qcodes.instrument_drivers.mock_instruments.MockParabola",
]);

interface PythonValidationResult {
  instruments: Array<{ name: string; driverType: string }>;
  errors: Array<{ path: string; message: string; code?: string }>;
  qcodesVersion: string;
  qcodesSchemaPath: string;
  qcodesSchemaHash: string;
  pythonExecutableRealPath: string;
  pythonExecutableSha256: string;
  stationConfig?: unknown;
}

export interface DesktopStationValidationRuntimeEvidence {
  pythonPath: string;
  executableRealPath: string;
  executableSha256: string;
}

interface StationReference {
  sourceKind: DesktopStationAssistantSource["sourceKind"];
  repositoryPath: string;
  repositoryRef: string;
  revision: string;
  stationExamplePath: string;
  stationExampleHash: string;
  fallbackReason?: string;
  yaml: string;
}

export interface DesktopStationReferencePolicy {
  repositoryRef: string;
  revision: string;
  stationExamplePath: string;
  stationExampleHash: string;
  bundledYaml: string;
}

const DEFAULT_STATION_REFERENCE_POLICY: DesktopStationReferencePolicy = {
  repositoryRef: BUNDLED_INSTRMCP_REF,
  revision: BUNDLED_INSTRMCP_REVISION,
  stationExamplePath: BUNDLED_INSTRMCP_STATION_PATH,
  stationExampleHash: BUNDLED_INSTRMCP_STATION_SHA256,
  bundledYaml: BUNDLED_INSTRMCP_STATION_YAML,
};

type ProviderResolver = (providerId: string, providerRevision: string) => boolean;
type PathResolver = string | (() => string);

function resolvePath(value: PathResolver): string {
  return typeof value === "function" ? value() : value;
}

function hasBundledProvider(providerId: string, providerRevision: string): boolean {
  return (providerId === SIMULATED_STATION_PROVIDER_ID
    && providerRevision === SIMULATED_STATION_PROVIDER_REVISION)
    || (providerId === DECLARATIVE_STATION_SAFETY_PROVIDER_ID
      && providerRevision === DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function unexpectedKeys(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  const allowedSet = new Set(allowed);
  return Object.keys(value).filter((key) => !allowedSet.has(key));
}

const CONTROL_DESCRIPTOR_MAX_BYTES = 256 * 1024;
const CONTROL_REFERENCE_MAX_ITEMS = 256;
const CONTROL_TEXT_SECRET_PATTERN = /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:authorization|bearer|cookie|credential|passcode|password|passwd|secret|token|api[\s_-]*key|access[\s_-]*(?:key|token)|auth[\s_-]*token|private[\s_-]*key|session(?:[\s_-]*(?:key|token))?|ssh(?:[\s_-]*key)?)\b|\b(?:sk|pk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}|\bAKIA[A-Z0-9]{16}\b|[a-z][a-z0-9+.-]*:\/\/[^\s\/@:]+:[^\s\/@]+@)/i;

function validateBoundedDescriptorText(
  value: unknown,
  path: string,
  label: string,
  maxLength: number,
  issues: DesktopStationDraftIssue[],
): value is string {
  if (typeof value !== "string" || !value.trim()) {
    issues.push({ severity: "error", code: "CONTROL_TEXT_REQUIRED", path, message: `${label} is required.` });
    return false;
  }
  if (value.length > maxLength || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) || value !== value.normalize("NFC")) {
    issues.push({ severity: "error", code: "CONTROL_TEXT_INVALID", path, message: `${label} must be bounded, printable NFC text.` });
    return false;
  }
  if (CONTROL_TEXT_SECRET_PATTERN.test(value)) {
    issues.push({ severity: "error", code: "CONTROL_CREDENTIAL_MATERIAL", path, message: `${label} must not contain credential material.` });
    return false;
  }
  return true;
}

function combinedHash(
  name: string,
  stationYaml: string,
  descriptor: DesktopStationControlDescriptorV1 | null,
): string {
  return createHash("sha256")
    .update(name.trim())
    .update("\0")
    .update(stationYaml)
    .update("\0")
    .update(descriptor ? JSON.stringify(descriptor) : "missing-safety")
    .digest("hex");
}

function copyPinnedExecutable(
  evidence: DesktopStationValidationRuntimeEvidence,
  destination: string,
): Buffer {
  let descriptor: number;
  try {
    descriptor = openNoFollowSync(evidence.executableRealPath, constants.O_RDONLY);
  } catch {
    throw new Error("Fingerprinted Python executable is unavailable or unsafe.");
  }
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size < 1 || before.size > MAX_PINNED_PYTHON_BYTES) {
      throw new Error("Fingerprinted Python executable is unavailable or unsafe.");
    }
    const bytes = Buffer.alloc(before.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    const after = fstatSync(descriptor);
    if (
      offset !== before.size || after.size !== before.size || after.dev !== before.dev || after.ino !== before.ino ||
      after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs ||
      createHash("sha256").update(bytes.subarray(0, offset)).digest("hex") !== evidence.executableSha256
    ) throw new Error("Fingerprinted Python executable changed before QCoDeS validation.");
    writeFileSync(destination, bytes.subarray(0, offset), { flag: "wx", mode: 0o700 });
    applyPrivateMode(destination, 0o700);
    return bytes.subarray(0, offset);
  } finally {
    closeSync(descriptor);
  }
}

function pinWindowsExecutable(evidence: DesktopStationValidationRuntimeEvidence): {
  directory: WindowsPinnedDirectory;
  file: WindowsFileHandle;
} {
  const directory = WindowsPinnedDirectory.open(dirname(evidence.executableRealPath));
  try {
    const file = directory.openExistingFile(basename(evidence.executableRealPath), { shareWrite: false });
    if (file === null) throw new Error("Fingerprinted Python executable is unavailable or unsafe.");
    try {
      const digest = createHash("sha256").update(file.readBytes(MAX_PINNED_PYTHON_BYTES)).digest("hex");
      if (digest !== evidence.executableSha256) {
        throw new Error("Fingerprinted Python executable changed before QCoDeS validation.");
      }
      return { directory, file };
    } catch (error) {
      file.close();
      throw error;
    }
  } catch (error) {
    directory.close();
    throw error;
  }
}

function validateReferences(
  value: unknown,
  path: string,
  instrumentNames: ReadonlySet<string>,
  issues: DesktopStationDraftIssue[],
  allowEmpty: boolean,
): value is Array<{ instrument: string; parameter: string }> {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    issues.push({
      severity: "error",
      code: "CONTROL_READBACKS_REQUIRED",
      path,
      message: allowEmpty ? `${path} must be an array.` : `${path} must be a non-empty array.`,
    });
    return false;
  }
  if (value.length > CONTROL_REFERENCE_MAX_ITEMS) {
    issues.push({ severity: "error", code: "CONTROL_REFERENCE_LIMIT", path, message: `${path} contains too many references.` });
    return false;
  }
  let valid = true;
  const seen = new Set<string>();
  value.forEach((entry, index) => {
    const entryPath = `${path}[${index}]`;
    if (!isRecord(entry)) {
      issues.push({ severity: "error", code: "CONTROL_READBACK_TYPE", path: entryPath, message: "Readback must be an object." });
      valid = false;
      return;
    }
    for (const key of unexpectedKeys(entry, ["instrument", "parameter"])) {
      void key;
      issues.push({ severity: "error", code: "CONTROL_UNKNOWN_FIELD", path: entryPath, message: "Unknown field is not allowed." });
      valid = false;
    }
    if (!validateBoundedDescriptorText(entry.instrument, `${entryPath}.instrument`, "Instrument", 200, issues)) {
      valid = false;
    } else if (!instrumentNames.has(entry.instrument)) {
      issues.push({ severity: "error", code: "CONTROL_UNKNOWN_INSTRUMENT", path: `${entryPath}.instrument`, message: "Referenced Station instrument is unknown." });
      valid = false;
    }
    if (!validateBoundedDescriptorText(entry.parameter, `${entryPath}.parameter`, "Parameter", 500, issues)) {
      valid = false;
    }
    if (typeof entry.instrument === "string" && typeof entry.parameter === "string") {
      const identity = `${entry.instrument}\0${entry.parameter}`;
      if (seen.has(identity)) {
        issues.push({ severity: "error", code: "CONTROL_DUPLICATE_READBACK", path: entryPath, message: "Duplicate instrument/parameter reference." });
        valid = false;
      }
      seen.add(identity);
    }
  });
  return valid;
}

export function validateControlDescriptor(
  value: unknown,
  instrumentNames: ReadonlySet<string>,
): { descriptor?: DesktopStationControlDescriptorV1; issues: DesktopStationDraftIssue[] } {
  const issues: DesktopStationDraftIssue[] = [];
  if (!isRecord(value)) {
    return {
      issues: [{ severity: "error", code: "CONTROL_DESCRIPTOR_TYPE", path: "$.controlDescriptor", message: "Control descriptor must be a JSON object." }],
    };
  }
  for (const key of unexpectedKeys(value, ["schemaVersion", "health", "safetyProvider"])) {
    void key;
    issues.push({ severity: "error", code: "CONTROL_UNKNOWN_FIELD", path: "$.controlDescriptor", message: "Unknown field is not allowed." });
  }
  if (value.schemaVersion !== "qdevbot.station-control/1") {
    issues.push({ severity: "error", code: "CONTROL_SCHEMA_VERSION", path: "$.controlDescriptor.schemaVersion", message: "schemaVersion must be qdevbot.station-control/1." });
  }
  if (!isRecord(value.health)) {
    issues.push({ severity: "error", code: "CONTROL_HEALTH_TYPE", path: "$.controlDescriptor.health", message: "health must be an object." });
  } else {
    for (const key of unexpectedKeys(value.health, ["readbacks", "identityQueries"])) {
      void key;
      issues.push({ severity: "error", code: "CONTROL_UNKNOWN_FIELD", path: "$.controlDescriptor.health", message: "Unknown field is not allowed." });
    }
    validateReferences(value.health.readbacks, "$.controlDescriptor.health.readbacks", instrumentNames, issues, false);
    validateReferences(value.health.identityQueries, "$.controlDescriptor.health.identityQueries", instrumentNames, issues, true);
  }
  if (!isRecord(value.safetyProvider)) {
    issues.push({ severity: "error", code: "CONTROL_PROVIDER_TYPE", path: "$.controlDescriptor.safetyProvider", message: "safetyProvider must be an object." });
  } else {
    const provider = value.safetyProvider;
    for (const key of unexpectedKeys(provider, [
      "providerId",
      "providerRevision",
      "abortSummary",
      "finalizationSummary",
      "finalReadbacks",
      "preserveStateSupported",
      "safetyPlan",
    ])) {
      void key;
      issues.push({ severity: "error", code: "CONTROL_UNKNOWN_FIELD", path: "$.controlDescriptor.safetyProvider", message: "Unknown field is not allowed." });
    }
    validateBoundedDescriptorText(provider.providerId, "$.controlDescriptor.safetyProvider.providerId", "providerId", 200, issues);
    validateBoundedDescriptorText(provider.providerRevision, "$.controlDescriptor.safetyProvider.providerRevision", "providerRevision", 64, issues);
    validateBoundedDescriptorText(provider.abortSummary, "$.controlDescriptor.safetyProvider.abortSummary", "abortSummary", 2_000, issues);
    validateBoundedDescriptorText(provider.finalizationSummary, "$.controlDescriptor.safetyProvider.finalizationSummary", "finalizationSummary", 2_000, issues);
    if (typeof provider.providerRevision === "string" && !/^[a-f0-9]{64}$/i.test(provider.providerRevision)) {
      issues.push({ severity: "error", code: "CONTROL_PROVIDER_REVISION", path: "$.controlDescriptor.safetyProvider.providerRevision", message: "providerRevision must be a SHA-256 hash." });
    }
    if (typeof provider.preserveStateSupported !== "boolean") {
      issues.push({ severity: "error", code: "CONTROL_PRESERVE_STATE", path: "$.controlDescriptor.safetyProvider.preserveStateSupported", message: "preserveStateSupported must be boolean." });
    }
    validateReferences(provider.finalReadbacks, "$.controlDescriptor.safetyProvider.finalReadbacks", instrumentNames, issues, false);
    const usesDeclarativeProvider = provider.providerId === DECLARATIVE_STATION_SAFETY_PROVIDER_ID
      && provider.providerRevision === DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION;
    if (provider.safetyPlan !== undefined || usesDeclarativeProvider) {
      const planPath = "$.controlDescriptor.safetyProvider.safetyPlan";
      if (!usesDeclarativeProvider) {
        issues.push({
          severity: "error",
          code: "CONTROL_SAFETY_PLAN_PROVIDER",
          path: planPath,
          message: "safetyPlan is available only with QDevBot's built-in declarative safety provider.",
        });
      }
      if (!isRecord(provider.safetyPlan)) {
        issues.push({ severity: "error", code: "CONTROL_SAFETY_PLAN_TYPE", path: planPath, message: "safetyPlan must be an object." });
      } else {
        for (const key of unexpectedKeys(provider.safetyPlan, ["schemaVersion", "actions"])) {
          void key;
          issues.push({ severity: "error", code: "CONTROL_UNKNOWN_FIELD", path: planPath, message: "Unknown field is not allowed." });
        }
        if (provider.safetyPlan.schemaVersion !== "qdevbot.declarative-safety-plan/1") {
          issues.push({ severity: "error", code: "CONTROL_SAFETY_PLAN_VERSION", path: `${planPath}.schemaVersion`, message: "Unknown declarative safety plan version." });
        }
        const actions = provider.safetyPlan.actions;
        if (!Array.isArray(actions) || actions.length === 0 || actions.length > CONTROL_REFERENCE_MAX_ITEMS) {
          issues.push({ severity: "error", code: "CONTROL_SAFETY_ACTIONS_REQUIRED", path: `${planPath}.actions`, message: "Choose at least one bounded safety action." });
        } else {
          const seenActions = new Set<string>();
          const finalReferences = new Set(Array.isArray(provider.finalReadbacks)
            ? provider.finalReadbacks
                .filter(isRecord)
                .map((entry) => `${String(entry.instrument)}\0${String(entry.parameter)}`)
            : []);
          actions.forEach((rawAction, index) => {
            const actionPath = `${planPath}.actions[${index}]`;
            if (!isRecord(rawAction)) {
              issues.push({ severity: "error", code: "CONTROL_SAFETY_ACTION_TYPE", path: actionPath, message: "Safety action must be an object." });
              return;
            }
            for (const key of unexpectedKeys(rawAction, ["instrument", "parameter", "safeValue", "rampStep", "interDelaySeconds", "tolerance"])) {
              void key;
              issues.push({ severity: "error", code: "CONTROL_UNKNOWN_FIELD", path: actionPath, message: "Unknown field is not allowed." });
            }
            const instrumentOk = validateBoundedDescriptorText(rawAction.instrument, `${actionPath}.instrument`, "Instrument", 200, issues);
            const parameterOk = validateBoundedDescriptorText(rawAction.parameter, `${actionPath}.parameter`, "Parameter", 500, issues);
            if (instrumentOk && !instrumentNames.has(rawAction.instrument as string)) {
              issues.push({ severity: "error", code: "CONTROL_UNKNOWN_INSTRUMENT", path: `${actionPath}.instrument`, message: "Referenced Station instrument is unknown." });
            }
            const value = rawAction.safeValue;
            if (!(value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)))) {
              issues.push({ severity: "error", code: "CONTROL_SAFE_VALUE", path: `${actionPath}.safeValue`, message: "Safe value must be finite number, text, boolean, or null." });
            }
            for (const numericField of ["rampStep", "interDelaySeconds", "tolerance"] as const) {
              const numericValue = rawAction[numericField];
              if (numericValue !== undefined && (typeof numericValue !== "number" || !Number.isFinite(numericValue) || numericValue < 0)) {
                issues.push({ severity: "error", code: "CONTROL_SAFETY_NUMBER", path: `${actionPath}.${numericField}`, message: `${numericField} must be a non-negative finite number.` });
              }
            }
            if (rawAction.rampStep !== undefined && (typeof value !== "number" || rawAction.rampStep === 0)) {
              issues.push({ severity: "error", code: "CONTROL_SAFETY_RAMP", path: `${actionPath}.rampStep`, message: "Ramp step must be positive and is valid only for a numeric safe value." });
            }
            if (instrumentOk && parameterOk) {
              const identity = `${rawAction.instrument}\0${rawAction.parameter}`;
              if (seenActions.has(identity)) {
                issues.push({ severity: "error", code: "CONTROL_DUPLICATE_SAFETY_ACTION", path: actionPath, message: "Duplicate safety action." });
              }
              if (!finalReferences.has(identity)) {
                issues.push({ severity: "error", code: "CONTROL_SAFETY_READBACK_REQUIRED", path: actionPath, message: "Every safety action must have a matching final readback." });
              }
              seenActions.add(identity);
            }
          });
        }
      }
      if (provider.preserveStateSupported !== false) {
        issues.push({ severity: "error", code: "CONTROL_SAFETY_PRESERVE_UNSUPPORTED", path: "$.controlDescriptor.safetyProvider.preserveStateSupported", message: "The built-in declarative safety plan must run on Stop and cannot preserve active state." });
      }
    }
  }
  return issues.length === 0
    ? { descriptor: value as unknown as DesktopStationControlDescriptorV1, issues }
    : { issues };
}

export class DesktopStationDraftService {
  constructor(
    private readonly pythonPathResolver: PathResolver = defaultDesktopPython(),
    private readonly instrMcpRepositoryResolver: PathResolver = process.env.QDEVBOT_INSTRMCP_PATH
      ?? join(homedir(), "instrMCP"),
    private readonly hasProvider: ProviderResolver = hasBundledProvider,
    private readonly stationReferencePolicy: DesktopStationReferencePolicy = DEFAULT_STATION_REFERENCE_POLICY,
  ) {}

  async catalog(): Promise<DesktopStationAssistantCatalog> {
    const reference = await this.stationReference();
    const canonicalExampleYaml = reference.yaml;
    const safeStarterYaml = await this.sanitizeSafeStarter(canonicalExampleYaml);
    const checked = await this.validateQcodesYaml(safeStarterYaml);
    if (checked.errors.length > 0) {
      throw new Error("The instrMCP Station example is not valid under the selected QCoDeS schema.");
    }
    const verified = checked.qcodesVersion === AUDITED_QCODES_VERSION
      && checked.qcodesSchemaHash === AUDITED_QCODES_SCHEMA_SHA256
      ? AUDITED_QCODES_EXAMPLE_DRIVER_TYPES
      : new Set<string>();
    return {
      source: await this.sourceInfo(checked, reference),
      canonicalExampleYaml,
      safeStarterYaml,
      verifiedExampleDrivers: checked.instruments
        .filter((instrument) => verified.has(instrument.driverType))
        .map((instrument) => ({ instrumentName: instrument.name, type: instrument.driverType })),
      safetyPolicy: {
        implicitInitialValuesAllowed: false,
        implicitMonitoringAllowed: false,
        explanation: "The audited instrMCP example documents QCoDeS initial_value and monitor. Desktop removes both from the safe starter: initial_value calls Parameter.set during load_instrument, while monitor can start implicit background reads. Hardware actions and monitoring remain explicit and lifecycle-controlled.",
      },
    };
  }

  async sanitizeImportedProfile(stationYaml: string): Promise<string> {
    return this.sanitizeSafeStarter(stationYaml);
  }

  async validate(input: {
    name: string;
    stationYaml: string;
    controlDescriptorJson?: string;
  }, runtimeOverride?: string | DesktopStationValidationRuntimeEvidence): Promise<DesktopStationDraftValidation> {
    const stationName = input.name.trim();
    const issues: DesktopStationDraftIssue[] = [];
    if (!stationName) issues.push({ severity: "error", code: "STATION_NAME", path: "$.name", message: "Station name is required." });
    if (!input.stationYaml.trim()) issues.push({ severity: "error", code: "STATION_YAML_EMPTY", path: "$.stationYaml", message: "Station YAML is required." });

    let checked: PythonValidationResult | undefined;
    if (input.stationYaml.trim()) {
      checked = await this.validateQcodesYaml(input.stationYaml, runtimeOverride);
      issues.push(...checked.errors.map((error) => ({
        severity: "error" as const,
        code: error.code ?? "QCODES_SCHEMA",
        path: error.path,
        message: error.message,
      })));
      if (checked.instruments.length === 0 && checked.errors.length === 0) {
        issues.push({ severity: "error", code: "NO_INSTRUMENTS", path: "$.stationYaml.instruments", message: "Station must declare at least one instrument." });
      }
    }

    let descriptor: DesktopStationControlDescriptorV1 | undefined;
    const instrumentNames = new Set(checked?.instruments.map((item) => item.name) ?? []);
    if (input.controlDescriptorJson?.trim()) {
      if (Buffer.byteLength(input.controlDescriptorJson, "utf8") > CONTROL_DESCRIPTOR_MAX_BYTES) {
        issues.push({ severity: "error", code: "CONTROL_DESCRIPTOR_LIMIT", path: "$.controlDescriptor", message: "Control descriptor exceeds the size limit." });
      } else {
        try {
          const descriptorResult = validateControlDescriptor(JSON.parse(input.controlDescriptorJson), instrumentNames);
          descriptor = descriptorResult.descriptor;
          issues.push(...descriptorResult.issues);
        } catch {
          issues.push({ severity: "error", code: "CONTROL_DESCRIPTOR_JSON", path: "$.controlDescriptor", message: "Control descriptor is not valid JSON." });
        }
      }
    } else {
      issues.push({
        severity: "warning",
        code: "CONTROL_DESCRIPTOR_MISSING",
        path: "$.controlDescriptor",
        message: "Station can be imported, but it cannot control hardware until an audited safety provider is configured.",
      });
    }

    const importable = issues.every((issue) => issue.severity !== "error");
    const providerAvailable = descriptor
      ? this.hasProvider(descriptor.safetyProvider.providerId, descriptor.safetyProvider.providerRevision)
      : false;
    const controlReadiness: DesktopStationDraftValidation["controlReadiness"] = !importable
      ? "invalid"
      : !descriptor
        ? "missing-safety"
        : !providerAvailable
          ? "provider-unavailable"
          : "driver-unverified";
    return {
      importable,
      controlReady: false,
      controlReadiness,
      validatedHash: importable ? combinedHash(stationName, input.stationYaml, descriptor ?? null) : undefined,
      stationName,
      instruments: (checked?.instruments ?? []).map((instrument) => ({
        name: instrument.name,
        driverType: instrument.driverType,
        driverImportStatus: "not-probed" as const,
      })),
      issues,
      userDriverCodeExecuted: false,
      source: await this.sourceInfo(checked),
      assistantMigration: checked?.stationConfig === undefined
        ? {
            schemaVersion: "qdevbot.station-import-projection/1",
            template: null,
            issues: [{
              severity: "error",
              code: "IMPORT_CONFIG_UNAVAILABLE",
              path: "$.stationYaml",
              message: "The selected QCoDeS parser did not produce a migration-safe Station mapping.",
            }],
          }
        : buildStationImportTemplate(checked.stationConfig),
    };
  }

  parseValidatedControlDescriptor(input: {
    name: string;
    stationYaml: string;
    controlDescriptorJson?: string;
    validatedHash: string;
    instrumentNames: string[];
  }): DesktopStationControlDescriptorV1 | undefined {
    let descriptor: DesktopStationControlDescriptorV1 | undefined;
    if (input.controlDescriptorJson?.trim()) {
      const result = validateControlDescriptor(JSON.parse(input.controlDescriptorJson), new Set(input.instrumentNames));
      if (!result.descriptor || result.issues.length > 0) throw new Error("Station control descriptor is not valid.");
      descriptor = result.descriptor;
    }
    const actualHash = combinedHash(input.name.trim(), input.stationYaml, descriptor ?? null);
    if (actualHash !== input.validatedHash) throw new Error("Station draft changed after validation; validate the current preview again.");
    return descriptor;
  }

  private async validateQcodesYaml(stationYaml: string, runtimeOverride?: string | DesktopStationValidationRuntimeEvidence): Promise<PythonValidationResult> {
    const pythonPath = typeof runtimeOverride === "string"
      ? runtimeOverride
      : runtimeOverride?.pythonPath ?? resolvePath(this.pythonPathResolver);
    if (!isAbsolute(pythonPath)) throw new Error("Station validation Python path must be absolute.");
    if (typeof runtimeOverride === "object" && (
      !isAbsolute(runtimeOverride.executableRealPath) || !/^[a-f0-9]{64}$/.test(runtimeOverride.executableSha256)
    )) throw new Error("Station validation Python evidence is invalid.");
    const layout = resolveSelectedPythonLayout(pythonPath);
    const environmentRoot = layout.prefixRealPath;
    const root = mkdtempSync(join(tmpdir(), "qdevbot-station-schema-"));
    applyPrivateMode(root, 0o700);
    const stationPath = join(root, "station.yaml");
    const workerPythonPath = join(root, "bin", "fingerprinted-python");
    const isolatedHome = join(root, "home");
    mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
    writeFileSync(stationPath, stationYaml, { encoding: "utf8", mode: 0o600 });
    applyPrivateMode(isolatedHome, 0o700);
    applyPrivateMode(stationPath, 0o600);
    const copyExecutable = typeof runtimeOverride === "object" && !layout.managedRelocatable && process.platform !== "win32";
    const pinExecutable = typeof runtimeOverride === "object" && !layout.managedRelocatable && process.platform === "win32";
    const executablePath = copyExecutable ? workerPythonPath : layout.invocationPath;
    const script = [
      ...isolatedPythonEnvironmentBootstrap(2, layout.managedRelocatable),
      "import hashlib, json, pathlib, sys, warnings",
      "runtime_executable = str(pathlib.Path(sys.executable).resolve())",
      "with open(runtime_executable, 'rb') as executable_file: runtime_executable_hash = hashlib.sha256(executable_file.read()).hexdigest()",
      "if sys.argv[4] and runtime_executable_hash != sys.argv[4]: raise RuntimeError('Python executable content changed before QCoDeS validation.')",
      "import qcodes",
      "from qcodes import Station",
      "from qcodes.station import SCHEMA_TEMPLATE_PATH, ValidationWarning",
      "with open(SCHEMA_TEMPLATE_PATH, 'rb') as schema_file:",
      "    schema_hash = hashlib.sha256(schema_file.read()).hexdigest()",
      "out = {'instruments': [], 'errors': [], 'qcodesVersion': qcodes.__version__, 'qcodesSchemaPath': str(SCHEMA_TEMPLATE_PATH), 'qcodesSchemaHash': schema_hash, 'pythonExecutableRealPath': sys.argv[3] or runtime_executable, 'pythonExecutableSha256': runtime_executable_hash}",
      "def walk(value, path='$.stationYaml'):",
      "    if isinstance(value, dict):",
      "        for key, child in value.items():",
      "            child_path = f'{path}.{key}'",
      "            if key == 'initial_value':",
      "                out['errors'].append({'path': child_path, 'code': 'IMPLICIT_STARTUP_WRITE', 'message': 'initial_value calls Parameter.set during QCoDeS load_instrument and is forbidden in Desktop control profiles.'})",
      "            walk(child, child_path)",
      "    elif isinstance(value, list):",
      "        for index, child in enumerate(value): walk(child, f'{path}[{index}]')",
      "try:",
      "    with warnings.catch_warnings():",
      "        warnings.simplefilter('error', ValidationWarning)",
      "        station = Station(config_file=sys.argv[1], default=False)",
      "    walk(station.config)",
      "    out['stationConfig'] = station.config",
      "    for name, spec in station.config.get('instruments', {}).items():",
      "        out['instruments'].append({'name': str(name), 'driverType': str(spec.get('type', ''))})",
      "except Exception as exc:",
      "    out['errors'].append({'path': '$.stationYaml', 'code': 'QCODES_SCHEMA', 'message': f'{type(exc).__name__}: {exc}'})",
      "print(json.dumps(out))",
    ].join("\n");
    let windowsExecutable: ReturnType<typeof pinWindowsExecutable> | null = null;
    try {
      if (copyExecutable && typeof runtimeOverride === "object") {
        mkdirSync(dirname(workerPythonPath), { mode: 0o700 });
        const executableBytes = copyPinnedExecutable(runtimeOverride, workerPythonPath);
        // A whole-lib link changes static Conda's prefix to this temporary root.
        // Shared Python needs only its loaded dylib, with no stdlib landmark here.
        const libraries = process.platform === "darwin" ? macosPythonLibraryNames(executableBytes) : [];
        if (libraries.length > 0) {
          mkdirSync(join(root, "lib"), { mode: 0o700 });
          const libraryPath = join(dirname(dirname(runtimeOverride.executableRealPath)), "lib");
          for (const name of libraries) symlinkSync(realpathSync(join(libraryPath, name)), join(root, "lib", name));
        }
      }
      if (pinExecutable && typeof runtimeOverride === "object") windowsExecutable = pinWindowsExecutable(runtimeOverride);
      const { stdout } = await execFileAsync(executablePath, [
        "-I", "-S", "-B", "-c", script, stationPath, environmentRoot,
        typeof runtimeOverride === "object" ? runtimeOverride.executableRealPath : "",
        typeof runtimeOverride === "object" ? runtimeOverride.executableSha256 : "",
      ], {
        windowsHide: true,
        timeout: QCODES_SCHEMA_VALIDATION_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        cwd: root,
        env: {
          ...platformSystemEnvironment(isolatedHome),
          HOME: isolatedHome,
          PATH: isolatedExecutablePath(layout.invocationPath),
          PYTHONNOUSERSITE: "1",
        },
      });
      if (windowsExecutable && typeof runtimeOverride === "object") {
        const digest = createHash("sha256")
          .update(windowsExecutable.file.readBytes(MAX_PINNED_PYTHON_BYTES))
          .digest("hex");
        if (digest !== runtimeOverride.executableSha256) {
          throw new Error("Fingerprinted Python executable changed during QCoDeS validation.");
        }
      }
      return JSON.parse(stdout.trim()) as PythonValidationResult;
    } catch (error) {
      return {
        instruments: [],
        qcodesVersion: "unavailable",
        qcodesSchemaPath: "unavailable",
        qcodesSchemaHash: "unavailable",
        pythonExecutableRealPath: "unavailable",
        pythonExecutableSha256: "unavailable",
        errors: [{ path: "$.stationYaml", code: "QCODES_SCHEMA_PROCESS", message: `Static QCoDeS validation failed: ${error instanceof Error ? error.message : String(error)}` }],
      };
    } finally {
      try {
        windowsExecutable?.file.close();
      } finally {
        try {
          windowsExecutable?.directory.close();
        } finally {
          rmSync(root, { recursive: true, force: true });
        }
      }
    }
  }

  private async sanitizeSafeStarter(stationYaml: string): Promise<string> {
    const pythonPath = resolvePath(this.pythonPathResolver);
    const layout = resolveSelectedPythonLayout(pythonPath);
    const environmentRoot = layout.prefixRealPath;
    const root = mkdtempSync(join(tmpdir(), "qdevbot-station-sanitize-"));
    applyPrivateMode(root, 0o700);
    const sourcePath = join(root, "station.yaml");
    const isolatedHome = join(root, "home");
    mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
    writeFileSync(sourcePath, stationYaml, { encoding: "utf8", mode: 0o600 });
    applyPrivateMode(isolatedHome, 0o700);
    applyPrivateMode(sourcePath, 0o600);
    const script = [
      ...isolatedPythonEnvironmentBootstrap(2, layout.managedRelocatable),
      "import io, sys",
      "from ruamel.yaml import YAML",
      "yaml = YAML()",
      "with open(sys.argv[1], encoding='utf-8') as source: value = yaml.load(source)",
      "def scrub(node):",
      "    if isinstance(node, dict):",
      "        node.pop('initial_value', None)",
      "        node.pop('monitor', None)",
      "        for child in node.values(): scrub(child)",
      "    elif isinstance(node, list):",
      "        for child in node: scrub(child)",
      "scrub(value)",
      "output = io.StringIO()",
      "yaml.dump(value, output)",
      "print(output.getvalue(), end='')",
    ].join("\n");
    try {
      const { stdout } = await execFileAsync(layout.invocationPath, ["-I", "-S", "-B", "-c", script, sourcePath, environmentRoot], {
        windowsHide: true,
        timeout: 5_000,
        maxBuffer: 1024 * 1024,
        cwd: root,
        env: { ...platformSystemEnvironment(isolatedHome), HOME: isolatedHome, PATH: isolatedExecutablePath(layout.invocationPath), PYTHONNOUSERSITE: "1" },
      });
      return stdout;
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  private async stationReference(): Promise<StationReference> {
    const instrMcpRepository = resolvePath(this.instrMcpRepositoryResolver);
    const policy = this.stationReferencePolicy;
    const bundledHash = createHash("sha256").update(policy.bundledYaml).digest("hex");
    if (bundledHash !== policy.stationExampleHash) {
      throw new Error("The bundled instrMCP Station snapshot does not match its audited content hash.");
    }
    if (existsSync(instrMcpRepository)) {
      try {
        const resolvedRef = await execFileAsync("git", [
          "-C", instrMcpRepository, "rev-parse", "--verify", `${policy.repositoryRef}^{commit}`,
        ], { windowsHide: true, timeout: 5_000, maxBuffer: 64 * 1024 });
        const revision = resolvedRef.stdout.trim();
        if (revision !== policy.revision) {
          throw new Error(`${policy.repositoryRef} is not the audited instrMCP revision.`);
        }
        const shown = await execFileAsync("git", [
          "-C", instrMcpRepository, "show", `${revision}:${policy.stationExamplePath}`,
        ], { windowsHide: true, timeout: 5_000, maxBuffer: 1024 * 1024 });
        const yaml = shown.stdout;
        const stationExampleHash = createHash("sha256").update(yaml).digest("hex");
        if (stationExampleHash !== policy.stationExampleHash) {
          throw new Error("The synced instrMCP Station example does not match its audited content hash.");
        }
        return {
          sourceKind: "pinned-git-ref",
          repositoryPath: instrMcpRepository,
          repositoryRef: policy.repositoryRef,
          revision,
          stationExamplePath: policy.stationExamplePath,
          stationExampleHash,
          yaml,
        };
      } catch {}
    }
    return {
      sourceKind: "bundled-fallback",
      repositoryPath: "bundled:instrMCP",
      repositoryRef: policy.repositoryRef,
      revision: policy.revision,
      stationExamplePath: policy.stationExamplePath,
      stationExampleHash: policy.stationExampleHash,
      fallbackReason: "The pinned local Git object was unavailable or failed audited revision/hash verification.",
      yaml: policy.bundledYaml,
    };
  }

  private async sourceInfo(
    qcodesEvidence?: PythonValidationResult,
    providedReference?: StationReference,
  ): Promise<DesktopStationAssistantSource> {
    const reference = providedReference ?? await this.stationReference();
    if (!qcodesEvidence || qcodesEvidence.qcodesVersion === "unavailable") {
      let root: string | undefined;
      try {
        const pythonPath = resolvePath(this.pythonPathResolver);
        const layout = resolveSelectedPythonLayout(pythonPath);
        const environmentRoot = layout.prefixRealPath;
        root = mkdtempSync(join(tmpdir(), "qdevbot-station-source-info-"));
        applyPrivateMode(root, 0o700);
        const isolatedHome = join(root, "home");
        mkdirSync(isolatedHome, { recursive: true, mode: 0o700 });
        applyPrivateMode(isolatedHome, 0o700);
        const result = await execFileAsync(layout.invocationPath, ["-I", "-S", "-B", "-c", [
          ...isolatedPythonEnvironmentBootstrap(1, layout.managedRelocatable),
          "import hashlib, json, pathlib, qcodes, sys",
          "from qcodes.station import SCHEMA_TEMPLATE_PATH",
          "with open(SCHEMA_TEMPLATE_PATH, 'rb') as f: digest = hashlib.sha256(f.read()).hexdigest()",
          "executable = str(pathlib.Path(sys.executable).resolve())",
          "with open(executable, 'rb') as f: executable_digest = hashlib.sha256(f.read()).hexdigest()",
          "print(json.dumps({'qcodesVersion': qcodes.__version__, 'qcodesSchemaPath': str(SCHEMA_TEMPLATE_PATH), 'qcodesSchemaHash': digest, 'pythonExecutableRealPath': executable, 'pythonExecutableSha256': executable_digest}))",
        ].join("\n"), environmentRoot], {
          windowsHide: true,
          timeout: 5_000,
          maxBuffer: 64 * 1024,
          cwd: root,
          env: {
            ...platformSystemEnvironment(isolatedHome),
            HOME: isolatedHome,
            PATH: isolatedExecutablePath(layout.invocationPath),
            PYTHONNOUSERSITE: "1",
          },
        });
        qcodesEvidence = { instruments: [], errors: [], ...JSON.parse(result.stdout.trim()) as Omit<PythonValidationResult, "instruments" | "errors"> };
      } catch {
        qcodesEvidence = {
          instruments: [], errors: [], qcodesVersion: "unavailable", qcodesSchemaPath: "unavailable", qcodesSchemaHash: "unavailable",
          pythonExecutableRealPath: "unavailable", pythonExecutableSha256: "unavailable",
        };
      } finally {
        if (root) rmSync(root, { recursive: true, force: true });
      }
    }
    return {
      sourceKind: reference.sourceKind,
      repositoryPath: reference.repositoryPath,
      repositoryRef: reference.repositoryRef,
      revision: reference.revision,
      stationExamplePath: reference.stationExamplePath,
      stationExampleHash: reference.stationExampleHash,
      ...(reference.fallbackReason ? { fallbackReason: reference.fallbackReason } : {}),
      qcodesVersion: qcodesEvidence.qcodesVersion,
      qcodesSchemaPath: qcodesEvidence.qcodesSchemaPath,
      qcodesSchemaHash: qcodesEvidence.qcodesSchemaHash,
      pythonExecutableRealPath: qcodesEvidence.pythonExecutableRealPath,
      pythonExecutableSha256: qcodesEvidence.pythonExecutableSha256,
    };
  }
}
