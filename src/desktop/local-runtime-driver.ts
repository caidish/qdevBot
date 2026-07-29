import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { InstrMCPAdapter, unwrapMCPResult } from "../mcp/instrmcp-adapter.js";
import type {
  DesktopMcpEndpoint,
  DesktopIdentityQueryConsentReceipt,
  DesktopIdentityQueryConsentScope,
  DesktopStationDriverExecutionAuthorization,
  DesktopStationDriverExecutionAuthorizationReceipt,
  DesktopStationControlDescriptorV1,
  DesktopStationHealth,
  DesktopProjectSummary,
} from "./contract.js";
import type {
  DesktopKernelSessionScope,
  DesktopLiveObservabilitySnapshot,
  DesktopRuntimeDriver,
} from "./lifecycle-supervisor.js";
import { DesktopProjectStore } from "./project-store.js";
import type { DesktopStationSnapshot } from "./station-registry.js";
import {
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  SIMULATED_STATION_DRIVER_FILENAME,
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  SimulatedStationProviderService,
  simulatedStationControlDescriptor,
} from "./simulated-station-provider.js";
import {
  readPublishedObservability,
  RUNTIME_MAP_MAX_CELLS,
  RUNTIME_OBSERVABILITY_MAX_BYTES,
  RUNTIME_OBSERVABILITY_SCHEMA,
} from "./runtime-observability-bridge.js";
import {
  readRuntimeConsentEvents,
  RUNTIME_CONSENT_MAX_BYTES,
  RUNTIME_CONSENT_SCHEMA,
} from "./runtime-consent-bridge.js";
import { DESKTOP_CORE_RUNTIME_DISTRIBUTIONS } from "./runtime-packages.js";

const LOCAL_MCP_PORT = 8123;
const START_TIMEOUT_MS = 45_000;
const CODE_OSS_WEBVIEW_FRAME_ANCESTOR = "https://*.vscode-cdn.net";
const CONTROL_STARTUP_STATUS_MAX_BYTES = 64 * 1024;
const FRESH_READBACK_TIMEOUT_MS = 3_000;
const FRESH_READBACK_RETRY_MS = 100;
const INSTRMCP_EXTENSION_MODULE = "instrmcp.servers.jupyter_qcodes.jupyter_mcp_extension";
const REQUIRED_CONTROL_TOOLS = [
  "notebook_server_status",
  "notebook_kernel_status",
  "notebook_read_variable",
  "notebook_read_active_cell",
  "notebook_execute_code",
  "qcodes_instrument_info",
  "qcodes_get_parameter_info",
  "qcodes_get_parameter_values",
  "measureit_get_status",
] as const;

export function matchesActiveCellFrontendSnapshot(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.cell_type === "string"
    && Number.isInteger(record.cell_index)
    && typeof record.cell_content === "string";
}

type ControlStartupPhase =
  | "database-load"
  | "station-load"
  | "extension-load"
  | "mode-configure"
  | "options-configure"
  | "mcp-start"
  | "complete";

interface ControlStartupStatus {
  schemaVersion: 1;
  state: "starting" | "failed" | "ready";
  phase: ControlStartupPhase;
  snapshotId: string;
  binding: string;
  error?: { type: string; message: string };
}

const CONTROL_STARTUP_PHASES = new Set<ControlStartupPhase>([
  "database-load",
  "station-load",
  "extension-load",
  "mode-configure",
  "options-configure",
  "mcp-start",
  "complete",
]);

export function validateControlStartupStatus(
  value: unknown,
  expectedSnapshotId: string,
  expectedBinding: string,
): ControlStartupStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Control runtime startup status is malformed.");
  }
  const record = value as Record<string, unknown>;
  if (
    record.schemaVersion !== 1
    || !["starting", "failed", "ready"].includes(String(record.state))
    || !CONTROL_STARTUP_PHASES.has(record.phase as ControlStartupPhase)
    || record.snapshotId !== expectedSnapshotId
    || record.binding !== expectedBinding
  ) {
    throw new Error("Control runtime startup status does not match the requested frozen Station binding.");
  }
  if (record.state === "ready" && record.phase !== "complete") {
    throw new Error("Control runtime reported readiness before completing every bootstrap phase.");
  }
  if (record.state === "failed") {
    const error = record.error;
    if (!error || typeof error !== "object" || Array.isArray(error)) {
      throw new Error("Control runtime failure status omitted its structured error.");
    }
    const errorRecord = error as Record<string, unknown>;
    if (typeof errorRecord.type !== "string" || typeof errorRecord.message !== "string") {
      throw new Error("Control runtime failure status contains an invalid structured error.");
    }
  }
  return record as unknown as ControlStartupStatus;
}

interface JupyterSessionResponse {
  id: string;
  kernel: { id: string; name: string };
}

interface LocalRuntimeDriverOptions {
  pythonPath?: string;
  runtimeRoot?: string;
  projectPath?: string;
  parentOrigin?: string;
  mcpPort?: number;
  startTimeoutMs?: number;
  stationSnapshotExecutionAuthorizationVerifier?: (
    authorization: DesktopStationDriverExecutionAuthorization,
    receipt: DesktopStationDriverExecutionAuthorizationReceipt,
    snapshot: DesktopStationSnapshot,
  ) => boolean;
}

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

async function reserveEphemeralPort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not reserve a loopback port for JupyterLab."));
        return;
      }
      const port = address.port;
      server.close((error) => error ? reject(error) : resolvePromise(port));
    });
  });
}

async function portIsAvailable(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", () => resolvePromise(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolvePromise(true)));
  });
}

function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolvePromise) => {
    const timeout = setTimeout(() => {
      child.off("exit", onExit);
      resolvePromise(false);
    }, timeoutMs);
    const onExit = () => {
      clearTimeout(timeout);
      resolvePromise(true);
    };
    child.once("exit", onExit);
  });
}

function projectHash(projectPath: string): string {
  return createHash("sha256").update(resolve(projectPath)).digest("hex").slice(0, 16);
}

function normalizeParentOrigin(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = new URL(value);
  if (
    !["http:", "https:"].includes(parsed.protocol)
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
    || parsed.pathname !== "/"
  ) {
    throw new Error("Jupyter parent origin must be an HTTP(S) origin without credentials, path, query, or fragment.");
  }
  return parsed.origin;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Frozen Station authority contains an unsupported value.");
  return encoded;
}

export interface FrozenStationExecutionPayload {
  stationYaml: string;
  drivers: Array<{
    moduleName: string;
    sourceSha256: string;
    source: string;
  }>;
}

function readPinnedRegularFile(path: string, expectedSha256: string, label: string): string {
  const namedBeforeOpen = lstatSync(path, { bigint: true });
  if (!namedBeforeOpen.isFile() || namedBeforeOpen.isSymbolicLink()) {
    throw new Error(`${label} is not the expected regular non-symbolic-link file.`);
  }
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    const namedBefore = lstatSync(path, { bigint: true });
    if (
      !opened.isFile()
      || namedBefore.isSymbolicLink()
      || opened.dev !== namedBefore.dev
      || opened.ino !== namedBefore.ino
    ) {
      throw new Error(`${label} is not the expected regular non-symbolic-link file.`);
    }
    const bytes = readFileSync(descriptor);
    const finished = fstatSync(descriptor, { bigint: true });
    const namedAfter = lstatSync(path, { bigint: true });
    if (
      !finished.isFile()
      || namedAfter.isSymbolicLink()
      || opened.dev !== finished.dev
      || opened.ino !== finished.ino
      || opened.size !== finished.size
      || opened.mtimeNs !== finished.mtimeNs
      || opened.ctimeNs !== finished.ctimeNs
      || finished.dev !== namedAfter.dev
      || finished.ino !== namedAfter.ino
    ) {
      throw new Error(`${label} changed while its authorized bytes were captured.`);
    }
    const actualSha256 = createHash("sha256").update(bytes).digest("hex");
    if (actualSha256 !== expectedSha256) {
      throw new Error(`${label} no longer matches the frozen Station authority.`);
    }
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) {
      throw new Error(`${label} is not valid UTF-8.`);
    }
    return text;
  } finally {
    closeSync(descriptor);
  }
}

/** Capture the exact Station bytes that the kernel is authorized to execute. */
export function captureFrozenStationExecutionPayload(
  snapshot: DesktopStationSnapshot,
): FrozenStationExecutionPayload {
  const stationYaml = readPinnedRegularFile(
    snapshot.profilePath,
    snapshot.profileHash,
    "Frozen Station YAML",
  );
  const authorizedModules = snapshot.executionTrustStatus === "authorized"
    ? new Map(snapshot.driverExecutionAuthorization?.authority.drivers.map((driver) => [driver.moduleName, driver.sourceSha256]) ?? [])
    : new Map([[SIMULATED_STATION_DRIVER_FILENAME.replace(/\.py$/, ""),
      createHash("sha256").update(SIMULATED_STATION_DRIVER_SOURCE).digest("hex")]]);
  const drivers = snapshot.driverSources.map((driver) => {
    const moduleName = driver.relativePath.replace(/\.py$/, "");
    const authorizedSha256 = authorizedModules.get(moduleName);
    if (
      !/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(moduleName)
      || driver.relativePath !== `${moduleName}.py`
      || authorizedSha256 !== driver.sha256
    ) {
      throw new Error(`Frozen Station driver ${driver.relativePath} is not bound to the exact execution authority.`);
    }
    return {
      moduleName,
      sourceSha256: driver.sha256,
      source: readPinnedRegularFile(driver.path, driver.sha256, `Frozen Station driver ${driver.relativePath}`),
    };
  });
  if (drivers.length !== authorizedModules.size) {
    throw new Error("Frozen Station driver set does not match the exact execution authority.");
  }
  return { stationYaml, drivers };
}

function parseSnapshotAuthority(
  projectPath: string,
  snapshotId: string,
  executionAuthorizationVerifier?: LocalRuntimeDriverOptions["stationSnapshotExecutionAuthorizationVerifier"],
): { snapshot: DesktopStationSnapshot; descriptor: DesktopStationControlDescriptorV1 } {
  const path = join(projectPath, ".qdevbot", "station-snapshots", snapshotId, "snapshot.json");
  if (!existsSync(path)) throw new Error(`Frozen Station snapshot is missing: ${snapshotId}`);
  const snapshot = JSON.parse(readFileSync(path, "utf8")) as DesktopStationSnapshot;
  const snapshotRoot = resolve(dirname(path));
  const isInsideSnapshot = (candidate: string) => {
    const absolute = resolve(candidate);
    return absolute === snapshotRoot || absolute.startsWith(`${snapshotRoot}/`);
  };
  if (
    snapshot.snapshotId !== snapshotId
    || resolve(snapshot.manifestPath) !== resolve(path)
    || !isInsideSnapshot(snapshot.profilePath)
    || !isInsideSnapshot(snapshot.controlDescriptorPath)
    || !Array.isArray(snapshot.driverSources)
    || snapshot.driverSources.some((driver) => !isInsideSnapshot(driver.path))
  ) {
    throw new Error(`Frozen Station snapshot is invalid: ${snapshotId}`);
  }
  const descriptorText = readPinnedRegularFile(
    snapshot.controlDescriptorPath,
    snapshot.controlDescriptorHash,
    "Frozen Station control descriptor",
  );
  const descriptor = JSON.parse(descriptorText) as DesktopStationControlDescriptorV1;
  const fileHash = (candidate: string) => createHash("sha256").update(readFileSync(candidate)).digest("hex");
  if (
    !existsSync(snapshot.profilePath)
    || fileHash(snapshot.profilePath) !== snapshot.profileHash
    || snapshot.driverSources.some((driver) => (
      !existsSync(driver.path)
      || fileHash(driver.path) !== driver.sha256
    ))
  ) {
    throw new Error(`Frozen Station snapshot is invalid: ${snapshotId}`);
  }
  if (snapshot.executionTrustStatus === "authorized") {
    const authorization = snapshot.driverExecutionAuthorization;
    const receipt = snapshot.driverExecutionAuthorizationReceipt;
    const trustedDrivers = new Map(authorization?.authority.drivers.map((driver) => [driver.driverRevisionId, driver]) ?? []);
    const snapshotSources = new Map(snapshot.driverSources.map((source) => [source.relativePath, source]));
    if (
      !authorization || !receipt || !executionAuthorizationVerifier?.(authorization, receipt, snapshot) ||
      snapshot.stationRevisionId !== authorization.authority.stationRevisionId ||
      snapshot.stationRevisionManifestSha256 !== authorization.authority.manifestSha256 ||
      snapshot.runtimeFingerprintHash !== authorization.authority.runtimeFingerprintHash ||
      snapshot.profileHash !== authorization.authority.stationYamlSha256 ||
      createHash("sha256").update(canonicalJson(descriptor)).digest("hex") !==
        authorization.authority.controlDescriptorSha256 ||
      trustedDrivers.size !== authorization.authority.drivers.length || trustedDrivers.size !== snapshot.driverSources.length ||
      [...trustedDrivers.values()].some((driver) => {
        const source = snapshotSources.get(`${driver.moduleName}.py`);
        return !source || source.sha256 !== driver.sourceSha256 || fileHash(source.path) !== driver.sourceSha256;
      })
    ) throw new Error(`Frozen Station execution authorization is invalid: ${snapshotId}`);
  } else if (snapshot.executionTrustStatus !== "bundled-pinned") {
    throw new Error(`Frozen Station execution trust is unavailable: ${snapshotId}`);
  }
  const expectedDriverHash = createHash("sha256").update(SIMULATED_STATION_DRIVER_SOURCE).digest("hex");
  if (
    snapshot.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
    && (
      snapshot.safetyProvider.providerRevision !== SIMULATED_STATION_PROVIDER_REVISION
      || readFileSync(snapshot.profilePath, "utf8") !== SIMULATED_STATION_PROFILE_YAML
      || JSON.stringify(descriptor) !== JSON.stringify(simulatedStationControlDescriptor())
      || snapshot.driverSources.length !== 1
      || snapshot.driverSources[0].relativePath !== SIMULATED_STATION_DRIVER_FILENAME
      || snapshot.driverSources[0].sha256 !== expectedDriverHash
    )
  ) {
    throw new Error(`Frozen simulated Station snapshot does not match the audited provider revision: ${snapshotId}`);
  }
  return { snapshot, descriptor };
}

function parseSnapshot(
  projectPath: string,
  snapshotId: string,
  executionAuthorizationVerifier?: LocalRuntimeDriverOptions["stationSnapshotExecutionAuthorizationVerifier"],
): DesktopStationSnapshot {
  return parseSnapshotAuthority(projectPath, snapshotId, executionAuthorizationVerifier).snapshot;
}

function observableValue(value: unknown): string | number | boolean | null | undefined {
  if (value === null || ["string", "boolean"].includes(typeof value)) return value as string | boolean | null;
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function normalizeLiveReadbacks(value: unknown): DesktopLiveObservabilitySnapshot["readings"] {
  const entries = Array.isArray(value) ? value : [value];
  const grouped = new Map<string, Record<string, string | number | boolean | null>>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.error === "string") continue;
    const query = record.query && typeof record.query === "object" && !Array.isArray(record.query)
      ? record.query as Record<string, unknown> : {};
    const instrument = typeof record.instrument === "string" ? record.instrument : query.instrument;
    const parameter = typeof record.parameter === "string" ? record.parameter : query.parameter;
    if (typeof instrument !== "string" || typeof parameter !== "string") continue;
    const normalized = observableValue(record.value);
    if (normalized === undefined) continue;
    const values = grouped.get(instrument) ?? {};
    values[parameter] = normalized;
    grouped.set(instrument, values);
  }
  return [...grouped.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([instrumentId, values]) => ({ instrumentId, values }));
}

type NumericParameterBounds = { min?: number; max?: number };

/** Accept only explicit finite bounds returned by QCoDeS' active parameter validator. */
export function normalizeQcodesParameterBounds(value: unknown): NumericParameterBounds | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const vals = (value as { vals?: unknown }).vals;
  if (!vals || typeof vals !== "object" || Array.isArray(vals)) return null;
  const record = vals as Record<string, unknown>;
  const min = typeof record.min_value === "number" && Number.isFinite(record.min_value) ? record.min_value : undefined;
  const max = typeof record.max_value === "number" && Number.isFinite(record.max_value) ? record.max_value : undefined;
  return min === undefined && max === undefined ? null : { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
}

export function classifyReadingsAgainstBounds(
  readings: Record<string, string | number | boolean | null> | undefined,
  limits: Record<string, string | number | boolean | null>,
): { status: "healthy" | "degraded"; error?: string } {
  for (const [parameter, value] of Object.entries(readings ?? {})) {
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const min = limits[`${parameter}.min`];
    const max = limits[`${parameter}.max`];
    if (typeof min === "number" && value < min || typeof max === "number" && value > max) {
      const range = `${typeof min === "number" ? min : "−∞"}…${typeof max === "number" ? max : "+∞"}`;
      return { status: "degraded", error: `Live value outside declared bounds: ${parameter}=${value} (expected ${range}).` };
    }
  }
  return { status: "healthy" };
}

export function declaredStationHealthQueries(
  descriptor: DesktopStationControlDescriptorV1,
): Array<{ instrument: string; parameter: string; fresh: true }> {
  return descriptor.health.readbacks.map((query) => ({ ...query, fresh: true as const }));
}

function identityQueryConsentAuthority(
  scope: DesktopIdentityQueryConsentScope,
  snapshot: DesktopStationSnapshot,
  descriptor: DesktopStationControlDescriptorV1,
): DesktopIdentityQueryConsentReceipt["authority"] {
  const scopeValues = [scope.projectId, scope.experimentId, scope.sessionId, scope.stationSnapshotId];
  if (scopeValues.some((value) => typeof value !== "string" || value.length === 0)) {
    throw new Error("Identity query consent scope is invalid.");
  }
  if (
    typeof snapshot.stationId !== "string"
    || typeof snapshot.profileHash !== "string"
    || typeof snapshot.controlDescriptorHash !== "string"
    || !Array.isArray(descriptor.health?.identityQueries)
    || descriptor.health.identityQueries.some((query) => (
      !query || typeof query.instrument !== "string" || !query.instrument
      || typeof query.parameter !== "string" || !query.parameter
    ))
    || (snapshot.stationRevisionId !== undefined && typeof snapshot.stationRevisionId !== "string")
    || (
      snapshot.stationRevisionManifestSha256 !== undefined
      && typeof snapshot.stationRevisionManifestSha256 !== "string"
    )
  ) {
    throw new Error("Frozen Station identity-query authority is invalid.");
  }
  return {
    ...structuredClone(scope),
    stationId: snapshot.stationId,
    profileHash: snapshot.profileHash,
    controlDescriptorHash: snapshot.controlDescriptorHash,
    ...(snapshot.stationRevisionId === undefined
      ? {}
      : { stationRevisionId: snapshot.stationRevisionId }),
    ...(snapshot.stationRevisionManifestSha256 === undefined
      ? {}
      : { stationRevisionManifestSha256: snapshot.stationRevisionManifestSha256 }),
    identityQueries: structuredClone(descriptor.health.identityQueries),
  };
}

function hasExactKeys(
  value: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const allowed = new Set([...required, ...optional]);
  return required.every((key) => Object.prototype.hasOwnProperty.call(value, key))
    && Object.keys(value).every((key) => allowed.has(key));
}

export function validateFreshReadbacks(
  value: unknown,
  expectedQueries: Array<{ instrument: string; parameter: string }>,
): string[] {
  const entries = Array.isArray(value) ? value : [value];
  const failures: string[] = [];
  const keyFor = (instrument: string, parameter: string) => `${instrument}\0${parameter}`;
  const expected = new Map(expectedQueries.map((query) => [keyFor(query.instrument, query.parameter), query]));
  const counts = new Map<string, number>();
  if (expected.size !== expectedQueries.length) failures.push("Station health descriptor contains duplicate readback queries.");
  entries.forEach((entry, index) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      failures.push(`Readback ${index + 1} returned a malformed response.`);
      return;
    }
    const record = entry as Record<string, unknown>;
    const query = record.query && typeof record.query === "object" && !Array.isArray(record.query)
      ? record.query as Record<string, unknown> : {};
    const instrument = query.instrument ?? record.instrument;
    const parameter = query.parameter ?? record.parameter;
    if (typeof instrument !== "string" || !instrument || typeof parameter !== "string" || !parameter) {
      failures.push(`Readback ${index + 1} omitted its instrument/parameter identity.`);
      return;
    }
    const key = keyFor(instrument, parameter);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    if (!expected.has(key)) failures.push(`${instrument}.${parameter}: response was not declared by the frozen Station health descriptor.`);
    if (typeof record.error === "string") {
      failures.push(`${instrument}.${parameter}: ${record.error}`);
      return;
    }
    if (record.source !== "live" || record.stale !== false) {
      failures.push(`${instrument}.${parameter}: health requires a fresh live read; cached or stale data was returned.`);
    }
    if (observableValue(record.value) === undefined) {
      failures.push(`${instrument}.${parameter}: live readback omitted a supported primitive value.`);
    }
  });
  for (const [key, query] of expected) {
    const count = counts.get(key) ?? 0;
    if (count === 0) failures.push(`${query.instrument}.${query.parameter}: declared live readback is missing.`);
    else if (count > 1) failures.push(`${query.instrument}.${query.parameter}: declared live readback was returned ${count} times.`);
  }
  return failures;
}

export function validateControlToolNames(toolNames: readonly string[]): string[] {
  const names = new Set(toolNames);
  const failures = REQUIRED_CONTROL_TOOLS
    .filter((name) => !names.has(name))
    .map((name) => `InstrMCP required tool is missing: ${name}.`);
  if (toolNames.some((name) => name.startsWith("dynamic_"))) {
    failures.push("InstrMCP dynamic tools are forbidden in a QDevBot control runtime.");
  }
  return failures;
}

export function matchesFrontendAttestation(value: unknown, expectedNonce: string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.type !== "dict" || record.repr_truncated !== false || typeof record.repr !== "string") return false;
  const repr = record.repr;
  const escapedNonce = expectedNonce.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return /['\"]schemaVersion['\"]\s*:\s*1/.test(repr)
    && /['\"]connected['\"]\s*:\s*True/.test(repr)
    && /['\"]target['\"]\s*:\s*['\"]mcp:toolbar_control['\"]/.test(repr)
    && /['\"]connectionCount['\"]\s*:\s*[1-9]\d*/.test(repr)
    && new RegExp(`['\"]nonce['\"]\\s*:\\s*['\"]${escapedNonce}['\"]`).test(repr);
}

function measurementStatus(value: unknown): DesktopLiveObservabilitySnapshot["measurements"][number]["status"] {
  const state = typeof value === "string" ? value.toLowerCase() : "queued";
  if (["completed", "done", "idle"].includes(state)) return "completed";
  if (["error", "failed"].includes(state)) return "failed";
  if (["killed", "aborted", "cancelled", "canceled"].includes(state)) return "aborted";
  if (["running", "ramping", "paused"].includes(state)) return "running";
  return "queued";
}

export function normalizeMeasureItStatus(value: unknown): DesktopLiveObservabilitySnapshot["measurements"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  const sweeps = (value as { sweeps?: unknown }).sweeps;
  if (!sweeps || typeof sweeps !== "object" || Array.isArray(sweeps)) return [];
  return Object.entries(sweeps as Record<string, unknown>).slice(0, 256).flatMap(([variableName, raw]) => {
    if (!variableName.trim() || variableName.length > 200) return [];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const record = raw as Record<string, unknown>;
    const status = measurementStatus(record.state);
    const rawProgress = typeof record.progress === "number" && Number.isFinite(record.progress)
      ? record.progress : status === "completed" ? 1 : 0;
    const fraction = Math.min(1, Math.max(0, rawProgress > 1 ? rawProgress / 100 : rawProgress));
    return [{
      measurementId: variableName,
      completed: Math.round(fraction * 100),
      total: 100,
      unit: "%",
      status,
    }];
  }).sort((left, right) => left.measurementId.localeCompare(right.measurementId));
}

export function mergePublishedMeasurements(
  measureItMeasurements: DesktopLiveObservabilitySnapshot["measurements"],
  publishedMeasurements: DesktopLiveObservabilitySnapshot["measurements"],
): DesktopLiveObservabilitySnapshot["measurements"] {
  const measurementsById = new Map(measureItMeasurements.map((measurement) => [measurement.measurementId, measurement]));
  for (const measurement of publishedMeasurements) {
    const measureItProgress = measurementsById.get(measurement.measurementId);
    measurementsById.set(measurement.measurementId, {
      ...measurement,
      ...(measureItProgress ? {
        completed: measureItProgress.completed,
        total: measureItProgress.total,
        unit: measureItProgress.unit,
        status: measureItProgress.status,
      } : {}),
    });
  }
  return [...measurementsById.values()].slice(0, 256);
}

function experimentNotebook(projectPath: string, experimentId: string): string {
  const metadata = JSON.parse(readFileSync(join(projectPath, ".qdevbot", "project.json"), "utf8")) as {
    experiments?: Array<{ experimentId: string; mainNotebook: string }>;
  };
  const experiment = metadata.experiments?.find((item) => item.experimentId === experimentId);
  if (!experiment) throw new Error(`Unknown Desktop Experiment: ${experimentId}`);
  const absolute = resolve(projectPath, experiment.mainNotebook);
  if (!absolute.startsWith(`${resolve(projectPath)}/`) || !existsSync(absolute)) {
    throw new Error(`Experiment notebook is outside the Project or missing: ${experiment.mainNotebook}`);
  }
  return experiment.mainNotebook;
}

function readNotebookEvidence(projectPath: string, relativePath: string): NonNullable<DesktopLiveObservabilitySnapshot["notebook"]> | null {
  const projectRoot = resolve(projectPath);
  const absolutePath = resolve(projectRoot, relativePath);
  if (!absolutePath.startsWith(`${projectRoot}/`)) throw new Error("Experiment notebook escaped the Project boundary.");
  const descriptor = openSync(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(descriptor);
    if (!before.isFile() || before.size < 2 || before.size > 16 * 1024 * 1024) {
      throw new Error("Experiment notebook is not a bounded regular file.");
    }
    const raw = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
      throw new Error("Experiment notebook changed while evidence was read.");
    }
    const notebook = JSON.parse(raw.toString("utf8")) as { nbformat?: unknown; cells?: unknown };
    if (notebook.nbformat !== 4 || !Array.isArray(notebook.cells) || notebook.cells.length > 10_000) {
      throw new Error("Experiment notebook has invalid nbformat content.");
    }
    let codeCellCount = 0;
    let executedCodeCells = 0;
    let outputCount = 0;
    const tutorialRunIds = new Set<string>();
    const marker = /^# qdevbot-tutorial-run: ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/gm;
    for (const rawCell of notebook.cells) {
      if (!rawCell || typeof rawCell !== "object" || Array.isArray(rawCell)) {
        throw new Error("Experiment notebook contains a malformed cell.");
      }
      const cell = rawCell as { cell_type?: unknown; source?: unknown; execution_count?: unknown; outputs?: unknown };
      if (cell.cell_type !== "code") continue;
      codeCellCount += 1;
      const source = Array.isArray(cell.source)
        ? cell.source.every((line) => typeof line === "string") ? cell.source.join("") : ""
        : typeof cell.source === "string" ? cell.source : "";
      marker.lastIndex = 0;
      for (let match = marker.exec(source); match; match = marker.exec(source)) tutorialRunIds.add(match[1]!);
      if (Number.isInteger(cell.execution_count) && Number(cell.execution_count) > 0) executedCodeCells += 1;
      if (Array.isArray(cell.outputs)) outputCount += cell.outputs.length;
    }
    if (executedCodeCells < 1 || outputCount < 1) return null;
    return {
      relativePath,
      contentSha256: createHash("sha256").update(raw).digest("hex"),
      codeCellCount,
      executedCodeCells,
      outputCount,
      tutorialRunIds: [...tutorialRunIds].slice(0, 32),
    };
  } finally {
    closeSync(descriptor);
  }
}

function isolatedPythonModuleLauncher(moduleName: string, importPaths: readonly string[]): string {
  return [
    "import runpy, sys",
    `sys.path.extend(${JSON.stringify(importPaths)})`,
    `runpy.run_module(${JSON.stringify(moduleName)}, run_name='__main__', alter_sys=True)`,
  ].join("; ");
}

function writeKernelSpec(
  kernelsRoot: string,
  kernelName: string,
  pythonPath: string,
  mode: "control" | "analysis",
  kernelImportPaths: readonly string[],
  snapshot?: DesktopStationSnapshot,
  executionPayload?: FrozenStationExecutionPayload,
  bindingNonce?: string,
  startupStatusPath?: string,
  databasePath?: string,
  observabilityPath?: string,
  consentPath?: string,
  environment?: Record<string, string>,
): string | undefined {
  const directory = join(kernelsRoot, "kernels", kernelName);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const argv = [
    pythonPath,
    "-I",
    "-S",
    "-c",
    isolatedPythonModuleLauncher("ipykernel_launcher", kernelImportPaths),
    "-f",
    "{connection_file}",
  ];
  writeFileSync(join(directory, "kernel.json"), `${JSON.stringify({
    argv,
    display_name: mode === "control" ? "QDevBot Control (InstrMCP)" : "QDevBot Analysis",
    language: "python",
    metadata: { qdevbot: { mode, stationSnapshotId: snapshot?.snapshotId } },
    ...(environment ? { env: environment } : {}),
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  if (mode === "analysis") return undefined;
  if (!snapshot || !executionPayload || !bindingNonce || !startupStatusPath || !databasePath || !observabilityPath || !consentPath) {
    throw new Error("A control kernelspec requires captured Station execution bytes, a frozen snapshot, binding nonce, startup status path, Experiment database path, observability path, and consent path.");
  }
  const binding = `${snapshot.snapshotId}:${bindingNonce}`;
  const startup = [
    "# Generated by QDevBot Desktop for one frozen Station snapshot.",
    "from IPython import get_ipython",
    "import hashlib",
    "import importlib",
    "from datetime import datetime, timezone",
    "import json",
    "import math",
    "import os",
    "import secrets",
    "import stat",
    "import sys",
    "import types",
    `__qdb_status_path = ${JSON.stringify(startupStatusPath)}`,
    `__qdb_snapshot_id = ${JSON.stringify(snapshot.snapshotId)}`,
    `__qdb_binding = ${JSON.stringify(binding)}`,
    `__qdb_observability_path = ${JSON.stringify(observabilityPath)}`,
    `__qdb_consent_path = ${JSON.stringify(consentPath)}`,
    `__qdb_station_yaml = ${JSON.stringify(executionPayload.stationYaml)}`,
    `__qdb_driver_payloads = ${JSON.stringify(executionPayload.drivers)}`,
    `__qdb_project_path = os.path.realpath(${JSON.stringify(resolve(databasePath, "..", "..", ".."))})`,
    `__qdb_output_roots = tuple(os.path.realpath(path) for path in (${JSON.stringify(dirname(databasePath))}, ${JSON.stringify(join(resolve(databasePath, "..", "..", ".."), "artifacts", basename(dirname(databasePath))))}))`,
    "__qdb_station = None",
    "__qdb_consent_events = []",
    "__qdb_phase = 'database-load'",
    "def __qdb_write_status(state, phase, exc=None):",
    "    payload = {'schemaVersion': 1, 'state': state, 'phase': phase, 'snapshotId': __qdb_snapshot_id, 'binding': __qdb_binding}",
    "    if exc is not None:",
    "        payload['error'] = {'type': type(exc).__name__[:200], 'message': str(exc)[:4000]}",
    "    temporary = f'{__qdb_status_path}.{os.getpid()}.{secrets.token_hex(8)}.tmp'",
    "    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)",
    "    try:",
    "        with os.fdopen(descriptor, 'w', encoding='utf-8') as handle:",
    "            json.dump(payload, handle, sort_keys=True)",
    "            handle.write('\\n')",
    "            handle.flush()",
    "            os.fsync(handle.fileno())",
    "        os.replace(temporary, __qdb_status_path)",
    "    finally:",
    "        if os.path.exists(temporary):",
    "            os.unlink(temporary)",
    "def __qdb_exact(value, allowed, label):",
    "    if not isinstance(value, dict):",
    "        raise TypeError(f'{label} must be a dict')",
    "    unknown = set(value) - set(allowed)",
    "    if unknown:",
    "        raise ValueError(f'{label} contains unknown fields: {sorted(unknown)}')",
    "def __qdb_text(value, label, maximum=200):",
    "    if not isinstance(value, str) or not value.strip() or len(value) > maximum:",
    "        raise ValueError(f'{label} is invalid')",
    "def __qdb_number(value, label):",
    "    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):",
    "        raise ValueError(f'{label} must be finite')",
    "def __qdb_write_consent_event(event):",
    "    __qdb_consent_events.append(event)",
    "    while len(__qdb_consent_events) > 512:",
    "        oldest_approval_id = __qdb_consent_events[0]['approvalId']",
    "        __qdb_consent_events[:] = [item for item in __qdb_consent_events if item['approvalId'] != oldest_approval_id]",
    `    envelope = {'schemaVersion': ${JSON.stringify(RUNTIME_CONSENT_SCHEMA)}, 'binding': __qdb_binding, 'events': __qdb_consent_events}`,
    "    encoded = (json.dumps(envelope, separators=(',', ':'), sort_keys=True) + '\\n').encode('utf-8')",
    `    while len(encoded) > ${RUNTIME_CONSENT_MAX_BYTES} and __qdb_consent_events:`,
    "        oldest_approval_id = __qdb_consent_events[0]['approvalId']",
    "        __qdb_consent_events[:] = [item for item in __qdb_consent_events if item['approvalId'] != oldest_approval_id]",
    "        envelope['events'] = __qdb_consent_events",
    "        encoded = (json.dumps(envelope, separators=(',', ':'), sort_keys=True) + '\\n').encode('utf-8')",
    `    if len(encoded) > ${RUNTIME_CONSENT_MAX_BYTES}:`,
    "        raise ValueError('consent event payload exceeds 256 KiB after bounded retention')",
    "    temporary = f'{__qdb_consent_path}.{os.getpid()}.{secrets.token_hex(8)}.tmp'",
    "    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)",
    "    try:",
    "        with os.fdopen(descriptor, 'wb') as handle:",
    "            handle.write(encoded)",
    "            handle.flush()",
    "            os.fsync(handle.fileno())",
    "        os.replace(temporary, __qdb_consent_path)",
    "    finally:",
    "        if os.path.exists(temporary):",
    "            os.unlink(temporary)",
    "def __qdb_hash_output(relative_path, output_id):",
    "    requested = os.path.join(__qdb_project_path, *relative_path.split('/'))",
    "    canonical = os.path.realpath(requested)",
    "    if not any(canonical == root or canonical.startswith(root + os.sep) for root in __qdb_output_roots):",
    "        raise ValueError(f'{output_id} must belong to this Experiment data or artifact directory')",
    "    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)",
    "    descriptor = os.open(canonical, flags)",
    "    try:",
    "        opened = os.fstat(descriptor)",
    "        current = os.lstat(requested)",
    "        if not stat.S_ISREG(opened.st_mode) or stat.S_ISLNK(current.st_mode) or current.st_dev != opened.st_dev or current.st_ino != opened.st_ino:",
    "            raise ValueError(f'{output_id} must be an existing regular non-symbolic-link file')",
    "        digest = hashlib.sha256()",
    "        while True:",
    "            chunk = os.read(descriptor, 1024 * 1024)",
    "            if not chunk:",
    "                break",
    "            digest.update(chunk)",
    "        finished = os.fstat(descriptor)",
    "        if finished.st_size != opened.st_size or finished.st_mtime_ns != opened.st_mtime_ns:",
    "            raise ValueError(f'{output_id} changed while it was hashed')",
    "        return digest.hexdigest()",
    "    finally:",
    "        os.close(descriptor)",
    "def __qdb_validate_observability(payload):",
    "    __qdb_exact(payload, ('measurements', 'outputs'), 'observability payload')",
    "    measurements = payload.get('measurements', [])",
    "    outputs = payload.get('outputs', [])",
    "    if not isinstance(measurements, list) or len(measurements) > 256:",
    "        raise ValueError('observability measurements must be a list of at most 256 items')",
    "    if not isinstance(outputs, list) or len(outputs) > 256:",
    "        raise ValueError('observability outputs must be a list of at most 256 items')",
    "    measurement_ids = set()",
    "    for measurement in measurements:",
    "        __qdb_exact(measurement, ('measurementId', 'completed', 'total', 'unit', 'status', 'series', 'map'), 'measurement')",
    "        measurement_id = measurement.get('measurementId')",
    "        __qdb_text(measurement_id, 'measurementId')",
    "        if measurement_id in measurement_ids:",
    "            raise ValueError(f'duplicate measurementId: {measurement_id}')",
    "        measurement_ids.add(measurement_id)",
    "        __qdb_number(measurement.get('completed'), f'{measurement_id}.completed')",
    "        __qdb_number(measurement.get('total'), f'{measurement_id}.total')",
    "        if measurement['total'] <= 0 or measurement['completed'] < 0 or measurement['completed'] > measurement['total']:",
    "            raise ValueError(f'{measurement_id} progress is invalid')",
    "        if measurement.get('status') not in ('queued', 'running', 'completed', 'failed', 'aborted'):",
    "            raise ValueError(f'{measurement_id} status is invalid')",
    "        if 'unit' in measurement:",
    "            __qdb_text(measurement['unit'], f'{measurement_id}.unit', 40)",
    "        series = measurement.get('series', {})",
    "        if not isinstance(series, dict) or len(series) > 512:",
    "            raise ValueError(f'{measurement_id} series is invalid')",
    "        for channel, points in series.items():",
    "            __qdb_text(channel, f'{measurement_id} channel')",
    "            if not isinstance(points, list) or len(points) > 10000:",
    "                raise ValueError(f'{measurement_id}.{channel} points are invalid')",
    "            for point in points:",
    "                __qdb_exact(point, ('x', 'y'), f'{measurement_id}.{channel} point')",
    "                __qdb_number(point.get('x'), f'{measurement_id}.{channel}.x')",
    "                __qdb_number(point.get('y'), f'{measurement_id}.{channel}.y')",
    "        if 'map' in measurement:",
    "            map_value = measurement['map']",
    "            __qdb_exact(map_value, ('xChannel', 'yChannel', 'valueChannel', 'width', 'height', 'values'), f'{measurement_id} map')",
    "            for field in ('xChannel', 'yChannel', 'valueChannel'):",
    "                __qdb_text(map_value.get(field), f'{measurement_id} map {field}')",
    "            width, height, values = map_value.get('width'), map_value.get('height'), map_value.get('values')",
    `            if isinstance(width, bool) or not isinstance(width, int) or isinstance(height, bool) or not isinstance(height, int) or width < 1 or height < 1 or width > 512 or height > 512 or width * height > ${RUNTIME_MAP_MAX_CELLS}:`,
    "                raise ValueError(f'{measurement_id} map dimensions are invalid')",
    "            if not isinstance(values, list) or len(values) != width * height:",
    "                raise ValueError(f'{measurement_id} map value count is invalid')",
    "            for map_item in values:",
    "                __qdb_number(map_item, f'{measurement_id} map value')",
    "    output_ids = set()",
    "    normalized_outputs = []",
    "    for output in outputs:",
    "        __qdb_exact(output, ('outputId', 'measurementId', 'relativePath', 'sourceKind'), 'output')",
    "        output_id, measurement_id, relative_path = output.get('outputId'), output.get('measurementId'), output.get('relativePath')",
    "        __qdb_text(output_id, 'outputId')",
    "        __qdb_text(measurement_id, f'{output_id}.measurementId')",
    "        __qdb_text(relative_path, f'{output_id}.relativePath', 1000)",
    "        if output_id in output_ids or measurement_id not in measurement_ids:",
    "            raise ValueError(f'{output_id} identity or measurement reference is invalid')",
    "        output_ids.add(output_id)",
    "        if relative_path.startswith('/') or '..' in relative_path.split('/'):",
    "            raise ValueError(f'{output_id} path is unsafe')",
    "        if output.get('sourceKind') not in ('measureit', 'qdevbot', 'instrmcp'):",
    "            raise ValueError(f'{output_id} sourceKind is invalid')",
    "        normalized_outputs.append({**output, 'contentSha256': __qdb_hash_output(relative_path, output_id)})",
    "    return measurements, normalized_outputs",
    "def qdevbot_publish_observability(payload):",
    "    measurements, outputs = __qdb_validate_observability(payload)",
    `    envelope = {'schemaVersion': ${JSON.stringify(RUNTIME_OBSERVABILITY_SCHEMA)}, 'binding': __qdb_binding, 'updatedAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'), 'measurements': measurements, 'outputs': outputs}`,
    "    encoded = (json.dumps(envelope, allow_nan=False, separators=(',', ':'), sort_keys=True) + '\\n').encode('utf-8')",
    `    if len(encoded) > ${RUNTIME_OBSERVABILITY_MAX_BYTES}:`,
    "        raise ValueError('observability payload exceeds 8 MiB')",
    "    temporary = f'{__qdb_observability_path}.{os.getpid()}.{secrets.token_hex(8)}.tmp'",
    "    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)",
    "    try:",
    "        with os.fdopen(descriptor, 'wb') as handle:",
    "            handle.write(encoded)",
    "            handle.flush()",
    "            os.fsync(handle.fileno())",
    "        os.replace(temporary, __qdb_observability_path)",
    "    finally:",
    "        if os.path.exists(temporary):",
    "            os.unlink(temporary)",
    "    return {'updatedAt': envelope['updatedAt'], 'measurements': len(measurements), 'outputs': len(outputs)}",
    "__qdb_write_status('starting', __qdb_phase)",
    "try:",
    "    if os.environ.get('INSTRMCP_CONSENT_BYPASS') == '1':",
    "        raise RuntimeError('InstrMCP consent bypass is forbidden in QDevBot Desktop')",
    "    from qcodes import Station",
    "    from qcodes.dataset.sqlite.database import initialise_or_create_database_at",
    "    __qdb_ip = get_ipython()",
    "    if __qdb_ip is None:",
    "        raise RuntimeError('Control startup requires an IPython kernel')",
    `    __qdb_database_path = ${JSON.stringify(databasePath)}`,
    "    initialise_or_create_database_at(__qdb_database_path)",
    "    __qdb_ip.user_ns['qdevbot_database_path'] = __qdb_database_path",
    "    __qdb_ip.user_ns['qdevbot_publish_observability'] = qdevbot_publish_observability",
    "    __qdb_ip.user_ns['qdevbot_observability_schema'] = " + JSON.stringify(RUNTIME_OBSERVABILITY_SCHEMA),
    "    __qdb_phase = 'station-load'",
    "    __qdb_write_status('starting', __qdb_phase)",
    "    for __qdb_driver in __qdb_driver_payloads:",
    "        __qdb_source = __qdb_driver['source']",
    "        if hashlib.sha256(__qdb_source.encode('utf-8')).hexdigest() != __qdb_driver['sourceSha256']:",
    "            raise RuntimeError(f\"Captured driver bytes do not match authority: {__qdb_driver['moduleName']}\")",
    "        __qdb_module = types.ModuleType(__qdb_driver['moduleName'])",
    "        __qdb_module.__file__ = f\"<qdevbot-authorized:{__qdb_driver['moduleName']}:{__qdb_driver['sourceSha256']}>\"",
    "        __qdb_module.__package__ = ''",
    "        sys.modules[__qdb_driver['moduleName']] = __qdb_module",
    "        exec(compile(__qdb_source, __qdb_module.__file__, 'exec'), __qdb_module.__dict__, __qdb_module.__dict__)",
    "    if __qdb_driver_payloads:",
    "        del __qdb_driver, __qdb_source, __qdb_module",
    "    __qdb_station = Station()",
    "    __qdb_station.load_config(__qdb_station_yaml)",
    "    __qdb_station.load_all_instruments()",
    "    __qdb_ip.user_ns['station'] = __qdb_station",
    "    for __qdb_name, __qdb_instrument in __qdb_station.components.items():",
    "        __qdb_ip.user_ns[__qdb_name] = __qdb_instrument",
    "    if __qdb_station.components:",
    "        del __qdb_name, __qdb_instrument",
    "    __qdb_ip.user_ns['qdevbot_binding'] = __qdb_binding",
    "    __qdb_phase = 'extension-load'",
    "    __qdb_write_status('starting', __qdb_phase)",
    `    __qdb_ip.run_line_magic('load_ext', ${JSON.stringify(INSTRMCP_EXTENSION_MODULE)})`,
    `    __qdb_extension = importlib.import_module(${JSON.stringify(INSTRMCP_EXTENSION_MODULE)})`,
    "    __qdb_consent_module = importlib.import_module('instrmcp.servers.jupyter_qcodes.security.consent')",
    "    __qdb_consent_class = __qdb_consent_module.ConsentManager",
    "    __qdb_original_request_consent = __qdb_consent_class.request_consent",
    "    async def __qdb_request_consent(self, operation, tool_name, author, details):",
    "        approval_id = secrets.token_hex(16)",
    "        normalized_operation = str(operation)[:128]",
    "        normalized_tool_name = str(tool_name)[:200]",
    "        details_sha256 = hashlib.sha256(json.dumps(details, default=str, separators=(',', ':'), sort_keys=True).encode('utf-8')).hexdigest()",
    "        action_id = hashlib.sha256((normalized_operation + '\\0' + normalized_tool_name + '\\0' + details_sha256).encode('utf-8')).hexdigest()",
    "        occurred_at = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')",
    "        __qdb_write_consent_event({'eventId': approval_id + ':pending', 'approvalId': approval_id, 'actionId': action_id, 'phase': 'pending', 'operation': normalized_operation, 'toolName': normalized_tool_name, 'detailsSha256': details_sha256, 'occurredAt': occurred_at})",
    "        try:",
    "            result = await __qdb_original_request_consent(self, operation, tool_name, author, details)",
    "        except BaseException:",
    "            __qdb_write_consent_event({'eventId': approval_id + ':resolved', 'approvalId': approval_id, 'actionId': action_id, 'phase': 'resolved', 'decision': 'denied', 'occurredAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')})",
    "            raise",
    "        decision = 'always-allowed-session' if result.get('approved') and result.get('always_allow') else ('allowed' if result.get('approved') else 'denied')",
    "        __qdb_write_consent_event({'eventId': approval_id + ':resolved', 'approvalId': approval_id, 'actionId': action_id, 'phase': 'resolved', 'decision': decision, 'occurredAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')})",
    "        return result",
    "    __qdb_consent_class.request_consent = __qdb_request_consent",
    "    for __qdb_magic in ('mcp_unsafe', 'mcp_option', 'mcp_start'):",
    "        if __qdb_ip.find_line_magic(__qdb_magic) is None:",
    "            raise RuntimeError(f'InstrMCP extension did not register %{__qdb_magic}')",
    "    __qdb_phase = 'mode-configure'",
    "    __qdb_write_status('starting', __qdb_phase)",
    "    __qdb_extension._do_set_mode('unsafe', announce=False)",
    "    __qdb_phase = 'options-configure'",
    "    __qdb_write_status('starting', __qdb_phase)",
    "    __qdb_extension._do_set_option('dynamictool', False, announce=False)",
    "    __qdb_extension._do_set_option('measureit', True, announce=False)",
    "    __qdb_extension._do_set_option('database', True, announce=False)",
    "    __qdb_phase = 'mcp-start'",
    "    __qdb_write_status('starting', __qdb_phase)",
    "    __qdb_extension._do_start_server(announce=False)",
    "    __qdb_config = __qdb_extension._get_current_config()",
    "    if not __qdb_config.get('server_running') or __qdb_config.get('mode') != 'unsafe' or __qdb_config.get('dangerous'):",
    "        raise RuntimeError(f'InstrMCP reported an unsafe startup configuration: {__qdb_config!r}')",
    "    if 'measureit' not in __qdb_config.get('enabled_options', ()) or 'database' not in __qdb_config.get('enabled_options', ()):",
    "        raise RuntimeError(f'InstrMCP required options are missing: {__qdb_config!r}')",
    "    if 'dynamictool' in __qdb_config.get('enabled_options', ()):",
    "        raise RuntimeError('InstrMCP dynamictool option is forbidden')",
    "    __qdb_write_status('ready', 'complete')",
    "except BaseException as __qdb_exc:",
    "    try:",
    "        if __qdb_station is not None:",
    "            for __qdb_component in tuple(__qdb_station.components.values()):",
    "                try:",
    "                    __qdb_component.close()",
    "                except Exception:",
    "                    pass",
    "    finally:",
    "        __qdb_write_status('failed', __qdb_phase, __qdb_exc)",
    "    raise",
    "",
  ].join("\n");
  writeFileSync(join(directory, "qdevbot_startup.py"), startup, { encoding: "utf8", mode: 0o600 });
  return createHash("sha256").update(startup).digest("hex");
}

/** Real project-scoped JupyterLab, kernel, and InstrMCP runtime. */
export class LocalDesktopRuntimeDriver implements DesktopRuntimeDriver {
  private readonly identityQueryConsentSecret = randomBytes(32);
  private readonly pythonPath: string;
  private readonly runtimeRoot: string;
  private readonly parentOrigin?: string;
  private readonly mcpPort: number;
  private readonly startTimeoutMs: number;
  private readonly stationSnapshotExecutionAuthorizationVerifier?: LocalRuntimeDriverOptions["stationSnapshotExecutionAuthorizationVerifier"];
  private projectPath: string | null = null;
  private runtimePath: string | null = null;
  private child: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private token: string | null = null;
  private readonly sessions = new Map<string, string>();
  private mcp: InstrMCPAdapter | null = null;
  private controlBinding: {
    kernelId: string;
    snapshotId: string;
    identityQueryConsentScope: DesktopIdentityQueryConsentScope;
    nonce: string;
    frontendAttestationNonce: string;
    startupStatusPath: string;
    observabilityPath: string;
    consentPath: string;
    notebookPath: string;
    stationHealth?: DesktopStationHealth;
  } | null = null;
  private readonly simulatedProviders = new Map<string, SimulatedStationProviderService>();
  private runtimeDependencies: string[] | null = null;
  private readonly kernelImportPaths = new Map<string, string[]>();

  constructor(options: LocalRuntimeDriverOptions = {}) {
    this.pythonPath = options.pythonPath
      ?? process.env.QDEVBOT_DESKTOP_PYTHON
      ?? join(homedir(), "anaconda3", "envs", "instrMCPdev", "bin", "python");
    this.runtimeRoot = options.runtimeRoot ?? join(homedir(), ".qdevbot", "runtime", "desktop");
    this.parentOrigin = normalizeParentOrigin(options.parentOrigin);
    this.mcpPort = options.mcpPort ?? LOCAL_MCP_PORT;
    if (this.mcpPort !== LOCAL_MCP_PORT) {
      throw new Error(`This InstrMCP runtime is pinned to loopback port ${LOCAL_MCP_PORT}; configurable ports are not supported upstream.`);
    }
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
    this.stationSnapshotExecutionAuthorizationVerifier = options.stationSnapshotExecutionAuthorizationVerifier;
    this.projectPath = options.projectPath ? resolve(options.projectPath) : null;
  }

  getRuntimeIdentity() {
    return {
      interpreter: this.pythonPath,
      dependencies: this.getExactRuntimeDependencies(),
      endpoint: {
        url: `http://127.0.0.1:${this.mcpPort}/mcp`,
        transport: "http" as const,
        local: true,
      },
    };
  }

  private parseStationSnapshot(projectPath: string, snapshotId: string): DesktopStationSnapshot {
    return parseSnapshot(projectPath, snapshotId, this.stationSnapshotExecutionAuthorizationVerifier);
  }

  private parseStationSnapshotAuthority(
    projectPath: string,
    snapshotId: string,
  ): { snapshot: DesktopStationSnapshot; descriptor: DesktopStationControlDescriptorV1 } {
    return parseSnapshotAuthority(projectPath, snapshotId, this.stationSnapshotExecutionAuthorizationVerifier);
  }

  private requireAuthoritativeActiveIdentityScope(scope: DesktopIdentityQueryConsentScope): void {
    const boundScope = this.controlBinding?.identityQueryConsentScope;
    if (
      !boundScope
      || boundScope.projectId !== scope.projectId
      || boundScope.experimentId !== scope.experimentId
      || boundScope.sessionId !== scope.sessionId
      || boundScope.stationSnapshotId !== scope.stationSnapshotId
    ) {
      throw new Error("Identity query scope does not match the active control runtime binding.");
    }
    if (!this.projectPath) {
      throw new Error("Identity query Project metadata authority is missing because the runtime is not bound.");
    }
    let project: DesktopProjectSummary;
    try {
      project = DesktopProjectStore.open(this.projectPath).getProject();
    } catch (error) {
      throw new Error(
        `Identity query Project metadata authority is missing, invalid, or corrupt: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (project.projectId !== scope.projectId) {
      throw new Error("Identity query active scope does not match the authoritative Project identity.");
    }
    if (this.controlBinding?.snapshotId !== scope.stationSnapshotId) {
      throw new Error("Identity query active scope does not match the active control Station snapshot authority.");
    }

    const activeControls = project.experiments.flatMap((experiment) => experiment.sessions
      .filter((session) => (
        session.kernelMode === "control"
        && (session.status === "starting" || session.status === "running")
      ))
      .map((session) => ({ experiment, session })));
    if (activeControls.length > 1) {
      throw new Error("Identity query active control Session authority is ambiguous.");
    }
    if (activeControls.length === 0) {
      throw new Error("Identity query active control Session authority is missing or terminal.");
    }

    const scopedExperiment = project.experiments.find(
      (experiment) => experiment.experimentId === scope.experimentId,
    );
    const scopedSession = scopedExperiment?.sessions.find(
      (session) => session.sessionId === scope.sessionId,
    );
    if (scopedSession?.kernelMode === "analysis") {
      throw new Error("Identity consent analysis Session cannot be an active control Session authority.");
    }
    if (scopedSession && !["starting", "running"].includes(scopedSession.status)) {
      throw new Error("Identity query Session scope is terminal and no longer an active control authority.");
    }
    if (!scopedExperiment || scopedExperiment.stationSnapshotId !== scope.stationSnapshotId) {
      throw new Error("Identity query active Experiment scope does not match the control snapshot authority.");
    }
    const active = activeControls[0];
    if (
      active.experiment.experimentId !== scope.experimentId
      || active.experiment.stationSnapshotId !== scope.stationSnapshotId
      || active.session.sessionId !== scope.sessionId
    ) {
      throw new Error("Identity query scope does not match the unique active control Session authority.");
    }
  }

  issueIdentityQueryConsentReceipt(
    scope: DesktopIdentityQueryConsentScope,
  ): DesktopIdentityQueryConsentReceipt {
    this.requireAuthoritativeActiveIdentityScope(scope);
    const { snapshot, descriptor } = this.parseStationSnapshotAuthority(
      this.projectPath!,
      scope.stationSnapshotId,
    );
    const authority = identityQueryConsentAuthority(scope, snapshot, descriptor);
    return {
      authority,
      recordMac: createHmac("sha256", this.identityQueryConsentSecret)
        .update(canonicalJson(authority))
        .digest("hex"),
    };
  }

  private verifyIdentityQueryConsentReceipt(
    scope: DesktopIdentityQueryConsentScope,
    receipt: unknown,
    snapshot: DesktopStationSnapshot,
    descriptor: DesktopStationControlDescriptorV1,
  ): receipt is DesktopIdentityQueryConsentReceipt {
    if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) return false;
    const record = receipt as Record<string, unknown>;
    if (!hasExactKeys(record, ["authority", "recordMac"])) return false;
    if (!record.authority || typeof record.authority !== "object" || Array.isArray(record.authority)) return false;
    const authority = record.authority as Record<string, unknown>;
    if (!hasExactKeys(authority, [
      "projectId",
      "experimentId",
      "sessionId",
      "stationSnapshotId",
      "stationId",
      "profileHash",
      "controlDescriptorHash",
      "identityQueries",
    ], ["stationRevisionId", "stationRevisionManifestSha256"])) return false;
    if (typeof record.recordMac !== "string" || !/^[a-f0-9]{64}$/.test(record.recordMac)) return false;
    try {
      const expectedAuthority = identityQueryConsentAuthority(scope, snapshot, descriptor);
      if (canonicalJson(authority) !== canonicalJson(expectedAuthority)) return false;
      const expectedMac = createHmac("sha256", this.identityQueryConsentSecret)
        .update(canonicalJson(expectedAuthority))
        .digest();
      return timingSafeEqual(Buffer.from(record.recordMac, "hex"), expectedMac);
    } catch {
      return false;
    }
  }

  private getExactRuntimeDependencies(): string[] {
    if (this.runtimeDependencies) return [...this.runtimeDependencies];
    if (!existsSync(this.pythonPath)) throw new Error(`Managed Desktop Python is missing: ${this.pythonPath}`);
    const script = [
      "import importlib.metadata as metadata, json",
      `names = ${JSON.stringify([...DESKTOP_CORE_RUNTIME_DISTRIBUTIONS])}`,
      "print(json.dumps([f'{name}=={metadata.version(name)}' for name in names]))",
    ].join("\n");
    try {
      const output = execFileSync(this.pythonPath, ["-c", script], {
        encoding: "utf8",
        timeout: 5_000,
        env: {
          HOME: process.env.HOME,
          PATH: `${dirname(this.pythonPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
          PYTHONNOUSERSITE: "1",
        },
      });
      const dependencies = JSON.parse(output.trim()) as unknown;
      if (!Array.isArray(dependencies) || dependencies.some((item) => typeof item !== "string" || !/^[a-z0-9-]+==[^=]+$/i.test(item))) {
        throw new Error("managed runtime returned invalid dependency metadata");
      }
      this.runtimeDependencies = [...dependencies].sort();
      return [...this.runtimeDependencies];
    } catch (error) {
      throw new Error(`Could not freeze exact managed runtime versions: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private getKernelImportPaths(dependencies: readonly string[] = []): string[] {
    const distributionNames = [...new Set([
      ...DESKTOP_CORE_RUNTIME_DISTRIBUTIONS,
      ...dependencies.map((requirement) => requirement.match(/^[A-Za-z0-9][A-Za-z0-9._-]*/)?.[0] ?? ""),
    ].filter(Boolean).map((name) => name.toLowerCase()))].sort();
    const cacheKey = distributionNames.join("\0");
    const cached = this.kernelImportPaths.get(cacheKey);
    if (cached) return [...cached];
    if (!existsSync(this.pythonPath)) throw new Error(`Managed Desktop Python is missing: ${this.pythonPath}`);
    const script = [
      "import importlib.metadata as metadata, json, os, pathlib, sys, sysconfig, urllib.parse",
      "paths = sorted(set(filter(None, (sysconfig.get_path('purelib'), sysconfig.get_path('platlib')))))",
      "sys.path.extend(paths)",
      "external = []",
      "for name in json.loads(sys.argv[1]):",
      "    distribution = metadata.distribution(name)",
      "    direct_text = distribution.read_text('direct_url.json')",
      "    if not direct_text: continue",
      "    direct = json.loads(direct_text)",
      "    if not direct.get('dir_info', {}).get('editable'): continue",
      "    parsed = urllib.parse.urlparse(direct.get('url', ''))",
      "    if parsed.scheme != 'file' or parsed.netloc not in ('', 'localhost'): raise ValueError('unsupported editable distribution')",
      "    root = pathlib.Path(urllib.parse.unquote(parsed.path)).resolve(strict=True)",
      "    top_levels = [line.strip() for line in (distribution.read_text('top_level.txt') or '').splitlines() if line.strip()]",
      "    if not top_levels: raise ValueError('editable distribution has no top-level identity')",
      "    candidates = []",
      "    for top_level in top_levels:",
      "        parents = [parent for parent in (root, root / 'src') if (parent / top_level).exists() or (parent / (top_level + '.py')).exists()]",
      "        if len(parents) != 1: raise ValueError('editable distribution source root is missing or ambiguous')",
      "        candidates.append(parents[0].resolve(strict=True))",
      "    external.extend(str(candidate) for candidate in candidates)",
      "print(json.dumps({'prefix': os.path.realpath(sys.prefix), 'paths': [os.path.realpath(path) for path in paths], 'external': sorted(set(external))}))",
    ].join("\n");
    const output = execFileSync(this.pythonPath, ["-I", "-S", "-c", script, JSON.stringify(distributionNames)], {
      encoding: "utf8",
      timeout: 5_000,
      env: {
        HOME: process.env.HOME,
        PATH: `${dirname(this.pythonPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      },
    });
    const result = JSON.parse(output.trim()) as { prefix?: unknown; paths?: unknown; external?: unknown };
    if (
      typeof result.prefix !== "string" || !Array.isArray(result.paths) || result.paths.length < 1 ||
      result.paths.some((path) => typeof path !== "string") || !Array.isArray(result.external) ||
      result.external.some((path) => typeof path !== "string")
    ) throw new Error("Managed Desktop Python returned invalid isolated import roots.");
    const prefix = realpathSync(result.prefix);
    const paths = (result.paths as string[]).map((path) => realpathSync(path));
    if (paths.some((path) => path !== prefix && !path.startsWith(`${prefix}/`))) {
      throw new Error("Managed Desktop Python import roots escape the selected environment.");
    }
    const external = (result.external as string[]).map((path) => realpathSync(path));
    const importPaths = [...new Set([...paths, ...external])].sort();
    this.kernelImportPaths.set(cacheKey, importPaths);
    return [...importPaths];
  }

  async startProjectServer(projectPath: string): Promise<{ url: string }> {
    if (this.child && this.baseUrl && this.token) return { url: `${this.baseUrl}/lab?token=${this.token}` };
    if (!existsSync(this.pythonPath)) throw new Error(`Managed Desktop Python is missing: ${this.pythonPath}`);
    const requestedProjectPath = resolve(projectPath);
    if (this.projectPath && this.projectPath !== requestedProjectPath) {
      throw new Error("One Desktop runtime driver cannot cross Project boundaries.");
    }
    this.projectPath = requestedProjectPath;
    this.runtimePath = join(this.runtimeRoot, projectHash(this.projectPath));
    mkdirSync(this.runtimePath, { recursive: true, mode: 0o700 });
    chmodSync(this.runtimePath, 0o700);
    const kernelsRoot = join(this.runtimePath, "jupyter-path");
    const jupyterRuntime = join(this.runtimePath, "jupyter-runtime");
    mkdirSync(kernelsRoot, { recursive: true, mode: 0o700 });
    mkdirSync(jupyterRuntime, { recursive: true, mode: 0o700 });
    const kernelImportPaths = this.getKernelImportPaths();
    writeKernelSpec(kernelsRoot, "qdevbot-analysis", this.pythonPath, "analysis", kernelImportPaths);

    const port = await reserveEphemeralPort();
    const token = randomBytes(32).toString("hex");
    const configPath = join(this.runtimePath, "jupyter_server_config.py");
    const lines = [
      "c = get_config()  # noqa: F821",
      "c.ServerApp.open_browser = False",
      "c.ServerApp.ip = '127.0.0.1'",
      `c.ServerApp.port = ${port}`,
      "c.ServerApp.port_retries = 0",
      `c.ServerApp.root_dir = ${JSON.stringify(this.projectPath)}`,
      `c.IdentityProvider.token = ${JSON.stringify(token)}`,
    ];
    if (this.parentOrigin) lines.push(`c.ServerApp.allow_origin = ${JSON.stringify(this.parentOrigin)}`);
    const frameAncestors = ["'self'", CODE_OSS_WEBVIEW_FRAME_ANCESTOR, this.parentOrigin].filter(Boolean).join(" ");
    lines.push(`c.ServerApp.tornado_settings = {'headers': {'Content-Security-Policy': ${JSON.stringify(`frame-ancestors ${frameAncestors}`)}}}`);
    writeFileSync(configPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(configPath, 0o600);

    const logFd = openSync(join(this.runtimePath, "jupyter.log"), "a", 0o600);
    const childEnvironment: NodeJS.ProcessEnv = {
      HOME: process.env.HOME,
      USER: process.env.USER,
      LOGNAME: process.env.LOGNAME,
      SHELL: process.env.SHELL,
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG ?? "en_US.UTF-8",
      PATH: `${dirname(this.pythonPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
      PYTHONNOUSERSITE: "1",
      MPLBACKEND: "Agg",
      JUPYTER_PATH: kernelsRoot,
      JUPYTER_RUNTIME_DIR: jupyterRuntime,
    };
    for (const [name, value] of Object.entries(process.env)) {
      if (name.startsWith("LC_") && value) childEnvironment[name] = value;
    }
    const child = spawn(this.pythonPath, [
      "-I",
      "-S",
      "-c",
      isolatedPythonModuleLauncher("jupyter", kernelImportPaths),
      "lab",
      "--no-browser",
      `--config=${configPath}`,
    ], {
      cwd: this.projectPath,
      env: childEnvironment,
      stdio: ["ignore", logFd, logFd],
    });
    closeSync(logFd);
    this.child = child;
    this.baseUrl = `http://127.0.0.1:${port}`;
    this.token = token;
    child.once("exit", () => {
      if (this.child === child) {
        this.child = null;
        this.baseUrl = null;
        this.token = null;
      }
    });
    await this.waitForJupyter();
    return { url: `${this.baseUrl}/lab?token=${token}` };
  }

  async stopProjectServer(): Promise<void> {
    const child = this.child;
    if (child) {
      try { await this.jupyterFetch("/api/shutdown", { method: "POST" }); } catch {}
      if (!await waitForExit(child, 5_000)) child.kill("SIGTERM");
      if (!await waitForExit(child, 5_000)) child.kill("SIGKILL");
    }
    await this.mcp?.disconnect().catch(() => {});
    this.mcp = null;
    this.child = null;
    this.baseUrl = null;
    this.token = null;
    this.sessions.clear();
    this.controlBinding = null;
    await Promise.all([...this.simulatedProviders.values()].map((provider) => provider.stop()));
    this.simulatedProviders.clear();
  }

  async startKernel(
    projectPath: string,
    experimentId: string,
    mode: "control" | "analysis",
    stationSnapshotId?: string,
    sessionScope?: DesktopKernelSessionScope,
  ): Promise<{ kernelId: string }> {
    if (!this.runtimePath || !this.baseUrl || resolve(projectPath) !== this.projectPath) {
      throw new Error("The Project-scoped JupyterLab server is not ready.");
    }
    const notebookPath = experimentNotebook(projectPath, experimentId);
    let kernelName = "qdevbot-analysis";
    let controlProvider: SimulatedStationProviderService | null = null;
    let controlStartup: { path: string; sha256: string } | null = null;
    if (mode === "control") {
      if (!stationSnapshotId) throw new Error("A control kernel requires a frozen Station snapshot.");
      let identityQueryConsentScope: DesktopIdentityQueryConsentScope;
      if (sessionScope) {
        if (
          sessionScope.experimentId !== experimentId
          || sessionScope.stationSnapshotId !== stationSnapshotId
        ) {
          throw new Error("Identity query scope does not match the requested control runtime binding.");
        }
        identityQueryConsentScope = {
          projectId: sessionScope.projectId,
          experimentId: sessionScope.experimentId,
          sessionId: sessionScope.sessionId,
          stationSnapshotId,
        };
      } else {
        const project = DesktopProjectStore.open(projectPath).getProject();
        const activeControls = project.experiments.flatMap((candidate) => candidate.sessions
          .filter((session) => (
            session.kernelMode === "control"
            && (session.status === "starting" || session.status === "running")
          ))
          .map((session) => ({ candidate, session })));
        const active = activeControls.length === 1 ? activeControls[0] : undefined;
        if (
          !active
          || active.candidate.experimentId !== experimentId
          || active.candidate.stationSnapshotId !== stationSnapshotId
        ) {
          throw new Error("Identity query active control Session authority is missing or ambiguous for the runtime binding.");
        }
        identityQueryConsentScope = {
          projectId: project.projectId,
          experimentId,
          sessionId: active.session.sessionId,
          stationSnapshotId,
        };
      }
      if (!await portIsAvailable(this.mcpPort)) {
        throw new Error(`InstrMCP loopback port ${this.mcpPort} is already occupied; no foreign process was stopped.`);
      }
      const snapshot = this.parseStationSnapshot(projectPath, stationSnapshotId);
      controlProvider = await this.requireSimulatedProvider(snapshot);
      const providerEndpoint = await controlProvider.start();
      // Re-open and authenticate every executable input after the asynchronous
      // provider start. The kernel receives these captured bytes, never paths
      // that could be replaced after the authorization check.
      const executionPayload = captureFrozenStationExecutionPayload(snapshot);
      const bindingNonce = randomBytes(16).toString("hex");
      const frontendAttestationNonce = randomBytes(16).toString("hex");
      const startupStatusPath = join(
        this.runtimePath,
        `control-startup-${stationSnapshotId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}-${bindingNonce}.json`,
      );
      const observabilityPath = join(
        this.runtimePath,
        `control-observability-${stationSnapshotId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}-${bindingNonce}.json`,
      );
      const consentPath = join(
        this.runtimePath,
        `control-consent-${stationSnapshotId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}-${bindingNonce}.json`,
      );
      rmSync(startupStatusPath, { force: true });
      rmSync(observabilityPath, { force: true });
      rmSync(consentPath, { force: true });
      kernelName = `qdevbot-control-${stationSnapshotId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}`;
      const startupSha256 = writeKernelSpec(
        join(this.runtimePath, "jupyter-path"),
        kernelName,
        this.pythonPath,
        "control",
        this.getKernelImportPaths(snapshot.driverExecutionAuthorization?.authority.drivers.flatMap((driver) => driver.dependencies) ?? []),
        snapshot,
        executionPayload,
        bindingNonce,
        startupStatusPath,
        join(projectPath, "data", experimentId, "qcodes.db"),
        observabilityPath,
        consentPath,
        {
          QDEVBOT_SIMULATOR_URL: providerEndpoint.url,
          QDEVBOT_SIMULATOR_TOKEN: providerEndpoint.token,
          QDEVBOT_FRONTEND_ATTESTATION_NONCE: frontendAttestationNonce,
        },
      );
      if (!startupSha256) throw new Error("Control bootstrap source was not generated.");
      controlStartup = {
        path: join(this.runtimePath, "jupyter-path", "kernels", kernelName, "qdevbot_startup.py"),
        sha256: startupSha256,
      };
      this.controlBinding = {
        kernelId: "pending",
        snapshotId: stationSnapshotId,
        identityQueryConsentScope: structuredClone(identityQueryConsentScope),
        nonce: bindingNonce,
        frontendAttestationNonce,
        startupStatusPath,
        observabilityPath,
        consentPath,
        notebookPath,
      };
    }
    try {
      const path = notebookPath;
      const response = await this.jupyterFetch<JupyterSessionResponse>("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, name: basename(path), type: "notebook", kernel: { name: kernelName } }),
      });
      this.sessions.set(response.kernel.id, response.id);
      if (mode === "control" && this.controlBinding) {
        if (!controlStartup) throw new Error("Control bootstrap source is unavailable.");
        this.controlBinding.kernelId = response.kernel.id;
        await this.executeControlBootstrap(
          response.kernel.id,
          controlStartup.path,
          controlStartup.sha256,
        );
        await this.waitForControlStartup(response.kernel.id, this.controlBinding);
      }
      return { kernelId: response.kernel.id };
    } catch (error) {
      if (mode === "control") {
        const binding = this.controlBinding;
        if (binding && binding.kernelId !== "pending") await this.stopKernel(binding.kernelId).catch(() => {});
        this.controlBinding = null;
        if (controlProvider) await controlProvider.stop().catch(() => {});
        if (stationSnapshotId) this.simulatedProviders.delete(stationSnapshotId);
      }
      throw error;
    }
  }

  async stopKernel(kernelId: string): Promise<void> {
    const isControl = this.controlBinding?.kernelId === kernelId;
    if (isControl) {
      await this.mcp?.disconnect().catch(() => {});
      this.mcp = null;
    }
    const sessionId = this.sessions.get(kernelId);
    if (sessionId) {
      try {
        await this.jupyterFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
      } finally {
        this.sessions.delete(kernelId);
        if (isControl) this.controlBinding = null;
      }
      return;
    }
    try {
      await this.jupyterFetch(`/api/kernels/${encodeURIComponent(kernelId)}`, { method: "DELETE" });
    } finally {
      if (isControl) this.controlBinding = null;
    }
  }

  async bindInstrMcp(kernelId: string, stationSnapshotId: string): Promise<DesktopMcpEndpoint> {
    if (
      !this.controlBinding
      || this.controlBinding.kernelId !== kernelId
      || this.controlBinding.snapshotId !== stationSnapshotId
    ) {
      throw new Error("InstrMCP binding does not match the active control kernel and frozen Station snapshot.");
    }
    const endpoint: DesktopMcpEndpoint = {
      url: `http://127.0.0.1:${this.mcpPort}/mcp`, transport: "http", local: true,
    };
    const deadline = Date.now() + this.startTimeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      const adapter = new InstrMCPAdapter(
        { url: endpoint.url },
        { ignoreConfiguredDisabledTools: true },
      );
      try {
        // Before the nonce-bound JupyterLab consent frontend attests, only
        // establish the MCP transport and inspect tool metadata. Instrument
        // discovery performs a qcodes_instrument_info read and must remain
        // behind waitForControlFrontend().
        await adapter.connect({ discoverInstruments: false });
        const toolFailures = validateControlToolNames(adapter.getToolNames());
        if (toolFailures.length > 0) throw new Error(toolFailures.join(" "));
        await this.mcp?.disconnect().catch(() => {});
        this.mcp = adapter;
        return endpoint;
      } catch (error) {
        lastError = error;
        await adapter.disconnect().catch(() => {});
        await sleep(300);
      }
    }
    throw new Error(`InstrMCP did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  async waitForControlFrontend(kernelId: string, stationSnapshotId: string): Promise<void> {
    if (
      !this.controlBinding
      || this.controlBinding.kernelId !== kernelId
      || this.controlBinding.snapshotId !== stationSnapshotId
      || !this.mcp
    ) {
      throw new Error("Consent frontend attestation does not match the active control kernel and frozen Station snapshot.");
    }
    const deadline = Date.now() + this.startTimeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      try {
        const frontend = unwrapMCPResult(await this.mcp.callUnfiltered("notebook_read_variable", {
          name: "qdevbot_instrmcp_frontend",
          detailed: true,
        }));
        if (!matchesFrontendAttestation(frontend, this.controlBinding.frontendAttestationNonce)) {
          lastError = new Error("JupyterLab is running, but its InstrMCP consent toolbar has not attached to this control kernel.");
        } else {
          const activeCell = unwrapMCPResult(await this.mcp.callUnfiltered("notebook_read_active_cell", {
            fresh_ms: 2_000,
            detailed: true,
          }));
          if (matchesActiveCellFrontendSnapshot(activeCell)) return;
          lastError = new Error("JupyterLab attested, but its active-cell bridge has not attached to the control notebook.");
        }
      } catch (error) {
        lastError = error;
      }
      await sleep(250);
    }
    throw new Error(
      `InstrMCP consent frontend attestation timed out; hardware execution remains blocked: ${lastError instanceof Error ? lastError.message : String(lastError)}`,
    );
  }

  async checkStation(
    scope: DesktopIdentityQueryConsentScope,
    receipt?: DesktopIdentityQueryConsentReceipt,
  ): Promise<DesktopStationHealth> {
    const checkedAt = new Date().toISOString();
    const receiptWasSupplied = receipt !== undefined;
    let receiptIsValid = false;
    try {
      this.requireAuthoritativeActiveIdentityScope(scope);
      const { snapshot, descriptor } = this.parseStationSnapshotAuthority(
        this.projectPath!,
        scope.stationSnapshotId,
      );
      receiptIsValid = receiptWasSupplied
        && this.verifyIdentityQueryConsentReceipt(scope, receipt, snapshot, descriptor);
      if (!this.mcp) return {
        checkedAt, endpointStatus: "unreachable", instruments: [],
        failures: [
          "InstrMCP is not bound to the control kernel.",
          ...(receiptWasSupplied && !receiptIsValid
            ? ["Identity query consent receipt is invalid."]
            : []),
        ],
        safetyLock: false,
      };
      const activeMcp = this.mcp;
      const activeControlBinding = this.controlBinding;
      if (!activeControlBinding) {
        throw new Error("Identity query control runtime authority is not bound.");
      }
      const server = unwrapMCPResult(await this.mcp.callUnfiltered("notebook_server_status", { detailed: true }));
      const kernel = unwrapMCPResult(await this.mcp.callUnfiltered("notebook_kernel_status", { detailed: true }));
      const binding = unwrapMCPResult(await this.mcp.callUnfiltered("notebook_read_variable", {
        name: "qdevbot_binding",
        detailed: true,
      }));
      const frontend = unwrapMCPResult(await this.mcp.callUnfiltered("notebook_read_variable", {
        name: "qdevbot_instrmcp_frontend",
        detailed: true,
      }));
      const serverRecord = server && typeof server === "object" ? server as Record<string, unknown> : {};
      const kernelRecord = kernel && typeof kernel === "object" ? kernel as Record<string, unknown> : {};
      const bindingRecord = binding && typeof binding === "object" ? binding as Record<string, unknown> : {};
      const frontendRecord = frontend && typeof frontend === "object" ? frontend as Record<string, unknown> : {};
      const expectedBinding = this.controlBinding
        ? `${this.controlBinding.snapshotId}:${this.controlBinding.nonce}`
        : null;
      const readinessFailures: string[] = [];
      if (serverRecord.status !== "running" || serverRecord.mode !== "unsafe") {
        readinessFailures.push("InstrMCP server is not running in consent-enforcing unsafe mode.");
      }
      if (serverRecord.dangerous === true) {
        readinessFailures.push("InstrMCP dangerous mode is forbidden.");
      }
      if (Array.isArray(serverRecord.enabled_options) && serverRecord.enabled_options.includes("dynamictool")) {
        readinessFailures.push("InstrMCP dynamictool option is forbidden.");
      }
      readinessFailures.push(...validateControlToolNames(this.mcp.getToolNames()));
      if (!Array.isArray(serverRecord.enabled_options) || !serverRecord.enabled_options.includes("measureit")) {
        readinessFailures.push("InstrMCP MeasureIt option is not enabled.");
      }
      if (kernelRecord.state !== "idle") readinessFailures.push("Control kernel is not idle at the health gate.");
      if (!expectedBinding || typeof bindingRecord.repr !== "string" || !bindingRecord.repr.includes(expectedBinding)) {
        readinessFailures.push("Control kernel Station binding attestation does not match the frozen snapshot.");
      }
      if (
        !this.controlBinding
        || !matchesFrontendAttestation(frontendRecord, this.controlBinding.frontendAttestationNonce)
      ) {
        readinessFailures.push("InstrMCP consent frontend is not attested for the active control kernel.");
      }
      const result = unwrapMCPResult(await this.mcp.callUnfiltered("qcodes_instrument_info", {
        name: "*", with_values: false, detailed: false,
      }));
      const records = result && typeof result === "object" && Array.isArray((result as { instruments?: unknown }).instruments)
        ? (result as { instruments: Array<Record<string, unknown>> }).instruments : [];
      const error = result && typeof result === "object" && typeof (result as { error?: unknown }).error === "string"
        ? (result as { error: string }).error : undefined;
      const declaredReadbacks = descriptor.health.readbacks.map((readback) => ({ ...readback, fresh: true as const }));
      const limitsByInstrument = new Map<string, Record<string, string | number | boolean | null>>();
      for (const readback of descriptor.health.readbacks) {
        try {
          const info = unwrapMCPResult(await this.mcp.callUnfiltered("qcodes_get_parameter_info", {
            instrument: readback.instrument,
            parameter: readback.parameter,
            detailed: false,
          }));
          if (info && typeof info === "object" && !Array.isArray(info) && typeof (info as { error?: unknown }).error === "string") {
            readinessFailures.push(`${readback.instrument}.${readback.parameter}: validator metadata failed: ${(info as { error: string }).error}`);
            continue;
          }
          const bounds = normalizeQcodesParameterBounds(info);
          if (!bounds) continue;
          const limits = limitsByInstrument.get(readback.instrument) ?? {};
          if (bounds.min !== undefined) limits[`${readback.parameter}.min`] = bounds.min;
          if (bounds.max !== undefined) limits[`${readback.parameter}.max`] = bounds.max;
          limitsByInstrument.set(readback.instrument, limits);
        } catch (parameterError) {
          readinessFailures.push(
            `${readback.instrument}.${readback.parameter}: validator metadata failed: ${parameterError instanceof Error ? parameterError.message : String(parameterError)}`,
          );
        }
      }
      const { result: readbackResult, failures: readbackFailures } = await this.readFreshReadbacks(declaredReadbacks);
      const readbacks = Array.isArray(readbackResult)
        ? readbackResult as Array<Record<string, unknown>>
        : [readbackResult as Record<string, unknown>];
      const readingsByInstrument = new Map(normalizeLiveReadbacks(readbacks).map((entry) => [entry.instrumentId, entry.values]));
      const inventoryFailures = error ? [error] : records.length === 0 ? ["Station exposes no instruments."] : [];
      const identityFailures: string[] = [];
      if (
        receiptIsValid
        && readinessFailures.length === 0
        && readbackFailures.length === 0
        && inventoryFailures.length === 0
      ) {
        if (this.mcp !== activeMcp || this.controlBinding !== activeControlBinding) {
          throw new Error("Identity query control runtime authority changed during the Station health gate.");
        }
        this.requireAuthoritativeActiveIdentityScope(scope);
        const currentAuthority = this.parseStationSnapshotAuthority(
          this.projectPath!,
          scope.stationSnapshotId,
        );
        receiptIsValid = this.verifyIdentityQueryConsentReceipt(
          scope,
          receipt,
          currentAuthority.snapshot,
          currentAuthority.descriptor,
        );
        const identityQueries = currentAuthority.descriptor.health.identityQueries
          .map((query) => ({ ...query, fresh: true as const }));
        if (receiptIsValid && identityQueries.length > 0) {
          const identity = await this.readFreshReadbacks(identityQueries, {
            mcp: activeMcp,
            controlBinding: activeControlBinding,
          });
          identityFailures.push(...identity.failures);
          for (const reading of normalizeLiveReadbacks(identity.result)) {
            readingsByInstrument.set(reading.instrumentId, {
              ...(readingsByInstrument.get(reading.instrumentId) ?? {}),
              ...reading.values,
            });
          }
        }
      }
      const boundFailures: string[] = [];
      const stationHealth: DesktopStationHealth = {
        checkedAt,
        endpointStatus: "reachable",
        instruments: records.map((record, index) => {
          const instrumentId = typeof record.name === "string" ? record.name : `instrument-${index + 1}`;
          const readings = readingsByInstrument.get(instrumentId);
          const limits = limitsByInstrument.get(instrumentId) ?? {};
          const health = classifyReadingsAgainstBounds(readings, limits);
          if (health.error) boundFailures.push(`${instrumentId}: ${health.error}`);
          return {
            id: instrumentId,
            name: typeof record.name === "string" ? record.name : `Instrument ${index + 1}`,
            status: health.status,
            readings,
            ...(Object.keys(limits).length > 0 ? { limits } : {}),
            ...(health.error ? { error: health.error } : {}),
            driver: {
              type: typeof record.type === "string"
                ? record.type
                : typeof record.driver_type === "string"
                  ? record.driver_type
                  : "QCoDeS instrument",
              ...(typeof record.driver_version === "string" ? { version: record.driver_version } : {}),
              ...(snapshot.driverSources[0]?.sha256 ? { revision: snapshot.driverSources[0].sha256 } : {}),
            },
            logs: [{
              occurredAt: checkedAt,
              level: health.status === "healthy" ? "info" as const : "warning" as const,
              message: health.error ?? "Fresh Station health readbacks and active QCoDeS validators verified.",
            }],
          };
        }),
        failures: [
          ...readinessFailures,
          ...readbackFailures,
          ...identityFailures,
          ...boundFailures,
          ...inventoryFailures,
          ...(receiptWasSupplied && !receiptIsValid
            ? ["Identity query consent receipt is invalid."]
            : []),
        ],
        safetyLock: false,
      };
      if (this.controlBinding?.snapshotId === scope.stationSnapshotId) {
        this.controlBinding.stationHealth = structuredClone(stationHealth);
      }
      return stationHealth;
    } catch (error) {
      return {
        checkedAt, endpointStatus: "unreachable", instruments: [],
        failures: [
          error instanceof Error ? error.message : String(error),
          ...(receiptWasSupplied && !receiptIsValid
            ? ["Identity query consent receipt is invalid."]
            : []),
        ],
        safetyLock: false,
      };
    }
  }

  async readLiveObservability(stationSnapshotId: string): Promise<DesktopLiveObservabilitySnapshot> {
    if (!this.mcp) throw new Error("InstrMCP is not bound to the control kernel.");
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const { snapshot, descriptor } = this.parseStationSnapshotAuthority(this.projectPath, stationSnapshotId);
    const declaredQueries = declaredStationHealthQueries(descriptor);
    const { result: readbackResult, failures: freshnessFailures } = await this.readFreshReadbacks(declaredQueries);
    if (readbackResult && typeof readbackResult === "object" && !Array.isArray(readbackResult)
      && typeof (readbackResult as { error?: unknown }).error === "string") {
      throw new Error(`Live Station readback failed: ${(readbackResult as { error: string }).error}`);
    }
    const readbackEntries = Array.isArray(readbackResult) ? readbackResult : [readbackResult];
    if (readbackEntries.some((entry) => entry && typeof entry === "object" && typeof (entry as { error?: unknown }).error === "string")) {
      throw new Error("One or more declared live Station readbacks failed.");
    }
    if (freshnessFailures.length > 0) {
      throw new Error(`Live Station readback freshness check failed: ${freshnessFailures.join(" ")}`);
    }
    const readings = normalizeLiveReadbacks(readbackResult);
    if (declaredQueries.length > 0 && readings.length === 0) {
      throw new Error("Live Station readback returned no usable declared values.");
    }
    const checkedAt = new Date().toISOString();
    const cachedHealth = this.controlBinding?.snapshotId === stationSnapshotId
      ? this.controlBinding.stationHealth
      : undefined;
    let stationHealth: DesktopStationHealth | undefined;
    if (cachedHealth) {
      const readingsByInstrument = new Map(readings.map((entry) => [entry.instrumentId, entry.values]));
      const boundFailures: string[] = [];
      stationHealth = {
        ...cachedHealth,
        checkedAt,
        instruments: cachedHealth.instruments.map((instrument) => {
          const liveReadings = readingsByInstrument.get(instrument.id) ?? instrument.readings;
          const classified = classifyReadingsAgainstBounds(liveReadings, instrument.limits ?? {});
          if (classified.error) boundFailures.push(`${instrument.id}: ${classified.error}`);
          return {
            ...instrument,
            readings: liveReadings,
            status: classified.status,
            ...(classified.error ? { error: classified.error } : { error: undefined }),
            logs: [
              ...(instrument.logs ?? []).slice(-9),
              {
                occurredAt: checkedAt,
                level: classified.status === "healthy" ? "info" as const : "warning" as const,
                message: classified.error ?? "Fresh live readbacks remain within active QCoDeS validator bounds.",
              },
            ],
          };
        }),
        failures: [
          ...cachedHealth.failures.filter((failure) => !failure.includes("Live value outside declared bounds:")),
          ...boundFailures,
        ],
      };
      this.controlBinding!.stationHealth = structuredClone(stationHealth);
    }
    const measureItResult = unwrapMCPResult(await this.mcp.callUnfiltered("measureit_get_status", { detailed: true }));
    if (measureItResult && typeof measureItResult === "object" && !Array.isArray(measureItResult)
      && typeof (measureItResult as { error?: unknown }).error === "string") {
      throw new Error(`MeasureIt status failed: ${(measureItResult as { error: string }).error}`);
    }
    const binding = this.controlBinding?.snapshotId === stationSnapshotId ? this.controlBinding : null;
    const published = binding
      ? readPublishedObservability(binding.observabilityPath, `${binding.snapshotId}:${binding.nonce}`)
      : null;
    const consentEvents = binding
      ? readRuntimeConsentEvents(binding.consentPath, `${binding.snapshotId}:${binding.nonce}`)
      : [];
    const notebook = binding
      ? readNotebookEvidence(this.projectPath, binding.notebookPath)
      : undefined;
    return {
      checkedAt,
      readings,
      measurements: mergePublishedMeasurements(normalizeMeasureItStatus(measureItResult), published?.measurements ?? []),
      outputs: published?.outputs ?? [],
      consentEvents,
      ...(notebook ? { notebook } : {}),
      ...(stationHealth ? { stationHealth } : {}),
    };
  }

  async requestGracefulStop(_experimentId: string): Promise<{ taskStatus: string }> {
    return { taskStatus: "stop-requested" };
  }

  async runSafetyFinalization(
    stationSnapshotId: string,
    options: { preserveDeclaredState: boolean; operationId: string },
  ): Promise<{ finalReadbacks: Record<string, unknown> }> {
    const provider = await this.providerForSnapshotId(stationSnapshotId);
    const result = await provider.requestSafety("finalize", options.operationId, options.preserveDeclaredState);
    return { finalReadbacks: result.finalReadbacks };
  }

  async requestEmergencyStop(
    stationSnapshotId: string,
    options: { operationId: string; reason?: string },
  ): Promise<{ finalReadbacks: Record<string, unknown> }> {
    void options.reason;
    const provider = await this.providerForSnapshotId(stationSnapshotId);
    const result = await provider.requestSafety("abort", options.operationId);
    return { finalReadbacks: result.finalReadbacks };
  }

  async verifySafetyState(stationSnapshotId: string): Promise<{
    safe: boolean;
    failedInstruments: string[];
    readbacks: Record<string, unknown>;
  }> {
    const provider = await this.providerForSnapshotId(stationSnapshotId);
    return provider.verifySafetyState();
  }

  private async providerForSnapshotId(stationSnapshotId: string): Promise<SimulatedStationProviderService> {
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    return this.requireSimulatedProvider(this.parseStationSnapshot(this.projectPath, stationSnapshotId));
  }

  private async requireSimulatedProvider(snapshot: DesktopStationSnapshot): Promise<SimulatedStationProviderService> {
    if (
      snapshot.safetyProvider.providerId !== SIMULATED_STATION_PROVIDER_ID
      || snapshot.safetyProvider.providerRevision !== SIMULATED_STATION_PROVIDER_REVISION
    ) {
      throw new Error(
        `No audited Desktop safety provider is registered for ${snapshot.safetyProvider.providerId}@${snapshot.safetyProvider.providerRevision}.`,
      );
    }
    const existing = this.simulatedProviders.get(snapshot.snapshotId);
    if (existing) return existing;
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const statePath = join(this.projectPath, ".qdevbot", "runtime", "simulators", `${snapshot.stationId}.json`);
    const provider = new SimulatedStationProviderService(statePath);
    this.simulatedProviders.set(snapshot.snapshotId, provider);
    return provider;
  }

  private async readFreshReadbacks(
    queries: Array<{ instrument: string; parameter: string; fresh: true }>,
    identityAuthority?: {
      mcp: InstrMCPAdapter;
      controlBinding: NonNullable<LocalDesktopRuntimeDriver["controlBinding"]>;
    },
  ): Promise<{ result: unknown; failures: string[] }> {
    if (!this.mcp) throw new Error("InstrMCP is not bound to the control kernel.");
    const deadline = Date.now() + FRESH_READBACK_TIMEOUT_MS;
    let result: unknown;
    let failures: string[] = [];
    do {
      if (identityAuthority && (
        this.mcp !== identityAuthority.mcp
        || this.controlBinding !== identityAuthority.controlBinding
      )) {
        throw new Error("Identity query control runtime authority changed before a fresh readback attempt.");
      }
      const mcp = identityAuthority?.mcp ?? this.mcp;
      result = unwrapMCPResult(await mcp.callUnfiltered("qcodes_get_parameter_values", {
        queries: JSON.stringify(queries),
        detailed: true,
      }));
      failures = validateFreshReadbacks(result, queries);
      if (failures.length === 0) return { result, failures };
      const entries = Array.isArray(result) ? result : [result];
      const retryable = entries.length > 0 && entries.every((entry) => (
        entry
        && typeof entry === "object"
        && !Array.isArray(entry)
        && (entry as Record<string, unknown>).source === "cache"
        && (entry as Record<string, unknown>).stale === true
        && (entry as Record<string, unknown>).rate_limited === true
        && typeof (entry as Record<string, unknown>).error !== "string"
      ));
      if (!retryable || Date.now() + FRESH_READBACK_RETRY_MS >= deadline) break;
      await sleep(FRESH_READBACK_RETRY_MS);
    } while (Date.now() < deadline);
    return { result, failures };
  }

  private async waitForControlStartup(
    kernelId: string,
    binding: NonNullable<LocalDesktopRuntimeDriver["controlBinding"]>,
  ): Promise<void> {
    const expectedBinding = `${binding.snapshotId}:${binding.nonce}`;
    const deadline = Date.now() + this.startTimeoutMs;
    let lastPhase: ControlStartupPhase = "database-load";
    while (Date.now() < deadline) {
      if (existsSync(binding.startupStatusPath)) {
        let descriptor: number | null = null;
        try {
          descriptor = openSync(binding.startupStatusPath, constants.O_RDONLY | constants.O_NOFOLLOW);
          const stat = fstatSync(descriptor);
          if (!stat.isFile() || stat.size <= 0 || stat.size > CONTROL_STARTUP_STATUS_MAX_BYTES) {
            throw new Error("Control runtime startup status is not a bounded regular file.");
          }
          const status = validateControlStartupStatus(
            JSON.parse(readFileSync(descriptor, "utf8")) as unknown,
            binding.snapshotId,
            expectedBinding,
          );
          lastPhase = status.phase;
          if (status.state === "failed") {
            throw new Error(
              `Control runtime bootstrap failed during ${status.phase}: ${status.error!.type}: ${status.error!.message}`,
            );
          }
          if (status.state === "ready") return;
        } catch (error) {
          if (error instanceof SyntaxError) {
            throw new Error("Control runtime startup status contains invalid JSON.");
          }
          throw error;
        } finally {
          if (descriptor !== null) closeSync(descriptor);
        }
      }
      try {
        await this.jupyterFetch(`/api/kernels/${encodeURIComponent(kernelId)}`);
      } catch (error) {
        throw new Error(
          `Control kernel exited during ${lastPhase}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await sleep(100);
    }
    throw new Error(`Control runtime bootstrap timed out during ${lastPhase}.`);
  }

  private async executeControlBootstrap(kernelId: string, startupPath: string, startupSha256: string): Promise<void> {
    if (!this.runtimePath) throw new Error("Control runtime path is unavailable.");
    const connectionPath = join(this.runtimePath, "jupyter-runtime", `kernel-${kernelId}.json`);
    const timeoutSeconds = Math.max(15, Math.ceil(this.startTimeoutMs / 1_000));
    const startupSource = readPinnedRegularFile(
      startupPath,
      startupSha256,
      "Generated control bootstrap",
    );
    const runner = [
      "import pathlib, queue, sys, time",
      "from jupyter_client import BlockingKernelClient",
      "connection_path = pathlib.Path(sys.argv[1])",
      "startup_name = sys.argv[2]",
      "timeout = float(sys.argv[3])",
      "deadline = time.monotonic() + timeout",
      "while not connection_path.is_file() and time.monotonic() < deadline:",
      "    time.sleep(0.05)",
      "if not connection_path.is_file():",
      "    raise RuntimeError('control kernel connection file did not appear')",
      "source = sys.stdin.read()",
      "client = BlockingKernelClient(connection_file=str(connection_path))",
      "client.load_connection_file()",
      "client.start_channels()",
      "try:",
      "    client.wait_for_ready(timeout=max(1.0, deadline - time.monotonic()))",
      "    code = f\"exec(compile({source!r}, {startup_name!r}, 'exec'), globals(), globals())\"",
      "    message_id = client.execute(code, store_history=False, allow_stdin=False)",
      "    while time.monotonic() < deadline:",
      "        try:",
      "            reply = client.get_shell_msg(timeout=min(1.0, max(0.01, deadline - time.monotonic())))",
      "        except queue.Empty:",
      "            continue",
      "        if reply.get('parent_header', {}).get('msg_id') != message_id:",
      "            continue",
      "        content = reply.get('content', {})",
      "        if reply.get('header', {}).get('msg_type') != 'execute_reply' or content.get('status') != 'ok':",
      "            raise RuntimeError(f\"{content.get('ename', 'BootstrapError')}: {content.get('evalue', 'control bootstrap failed')}\")",
      "        break",
      "    else:",
      "        raise RuntimeError('control bootstrap did not return an execute reply')",
      "finally:",
      "    client.stop_channels()",
    ].join("\n");
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn(this.pythonPath, ["-c", runner, connectionPath, startupPath, String(timeoutSeconds)], {
        cwd: this.projectPath ?? undefined,
        env: {
          HOME: process.env.HOME,
          USER: process.env.USER,
          LOGNAME: process.env.LOGNAME,
          PATH: `${dirname(this.pythonPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
          PYTHONNOUSERSITE: "1",
        },
        stdio: ["pipe", "ignore", "pipe"],
      });
      let stderr = "";
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        const force = setTimeout(() => child.kill("SIGKILL"), 2_000);
        force.unref?.();
      }, this.startTimeoutMs + 5_000);
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-16_000);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(startupSource, "utf8");
      child.once("error", (error) => {
        clearTimeout(timer);
        rejectPromise(new Error(`Could not launch the control-kernel bootstrap client: ${error.message}`));
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (code === 0 && !timedOut) {
          resolvePromise();
          return;
        }
        const detail = stderr.trim() || `exit=${String(code)}, signal=${String(signal)}`;
        rejectPromise(new Error(`Control-kernel bootstrap client ${timedOut ? "timed out" : "failed"}: ${detail}`));
      });
    });
  }

  private async waitForJupyter(): Promise<void> {
    const deadline = Date.now() + this.startTimeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      if (this.child && (this.child.exitCode !== null || this.child.signalCode !== null)) {
        throw new Error(`JupyterLab exited before readiness (code=${this.child.exitCode}, signal=${this.child.signalCode}).`);
      }
      try {
        await this.jupyterFetch("/api/status");
        await this.jupyterFetch("/api/kernelspecs");
        return;
      } catch (error) {
        lastError = error;
        await sleep(200);
      }
    }
    await this.stopProjectServer();
    throw new Error(`JupyterLab did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  private async jupyterFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.baseUrl || !this.token) throw new Error("JupyterLab is not running.");
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { Authorization: `token ${this.token}`, ...(init.headers ?? {}) },
    });
    if (!response.ok) throw new Error(`Jupyter API ${init.method ?? "GET"} ${path} failed with HTTP ${response.status}.`);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
}
