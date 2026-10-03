import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Writable } from "node:stream";
import { parse as parseYaml } from "yaml";
import {
  DESKTOP_AGENT_BLOCKED_INSTRMCP_TOOLS,
  InstrMCPAdapter,
  unwrapMCPResult,
} from "../mcp/instrmcp-adapter.js";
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
import { qdevbotHome } from "../qdevbot-home.js";
import type { DesktopStationSnapshot } from "./station-registry.js";
import {
  SIMULATED_STATION_PROVIDER_ID,
  SIMULATED_STATION_PROVIDER_REVISION,
  SIMULATED_STATION_DRIVER_FILENAME,
  SIMULATED_STATION_DRIVER_SOURCE,
  SIMULATED_STATION_PROFILE_YAML,
  SimulatedStationProviderService,
  simulatedStationControlDescriptor,
  DesktopSimulatedStationSafetyProvider,
} from "./simulated-station-provider.js";
import {
  canonicalStationSafetyAuthorityHash,
  createBundledSimulatorSafetyAuthority,
  DesktopStationSafetyProviderRegistry,
  type DesktopStationSafetyProvider,
  type DesktopStationSafetyProviderAuthority,
  type DesktopStationSafetyAuthorization,
  type DesktopStationSafetyAuthorizationReceipt,
  type DesktopStationSafetyReadback,
  type DesktopStationSafetyStep,
} from "./station-safety-provider-registry.js";
import { DesktopStationSafetyProviderAuthorizationService } from "./station-safety-provider-authorization-service.js";
import { loadReviewedStationSafetyProviderPackage } from "./station-safety-provider-package-loader.js";
import { DesktopStationOwnedVirtualStateHost } from "./station-owned-virtual-state.js";
import {
  DesktopDeviceWriteBroker,
  type DesktopDeviceWriteBrokerStatus,
  type DesktopPrivilegedSafetyWriteAuthority,
} from "./device-write-broker.js";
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
import { desktopRuntimeDistributions } from "./runtime-packages.js";
import {
  DECLARATIVE_STATION_SAFETY_PROVIDER_ID,
  DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION,
  DesktopDeclarativeStationSafetyProvider,
  isDeclarativeStationSafetyDescriptor,
  type DesktopDeclarativeSafetyExecutionResult,
} from "./declarative-station-safety.js";
import { runDeclarativeStationSafety } from "./declarative-station-safety-runner.js";
import {
  applyPrivateDescriptorMode,
  applyPrivateMode,
  hasCurrentUserOwnership,
  isolatedExecutablePath,
  isGroupOrWorldAccessible,
  openCreateNoFollowSync,
  openNoFollowSync,
  platformSystemEnvironment,
} from "./platform-filesystem.js";
import {
  defaultDesktopPython,
  isolatedPythonEnvironmentBootstrap,
  resolveSelectedPythonLayout,
  windowsVenvBaseInterpreter,
} from "./runtime-environment-service.js";

const START_TIMEOUT_MS = 90_000;
const EMBEDDED_JUPYTER_COOKIE_NAME = "qdevbot-login";
const CODE_OSS_WEBVIEW_FRAME_ANCESTORS = [
  "vscode-file://vscode-app",
  "vscode-webview:",
  "https://*.vscode-cdn.net",
] as const;
const CONTROL_STARTUP_STATUS_MAX_BYTES = 64 * 1024;
const NOTEBOOK_SAVE_STATUS_MAX_BYTES = 16 * 1024;
const FRESH_READBACK_TIMEOUT_MS = 3_000;
const FRESH_READBACK_RETRY_MS = 100;
const MEASUREIT_STOP_POLL_MS = 500;
const MEASUREIT_STOP_STATUS_CALL_LIMIT = 10;
/**
 * The longest any InstrMCP call waits for the researcher's consent decision.
 * The dialog can be hidden (another JupyterLab dialog over it) or its page
 * closed; past this bound the call is declined, audited as expired, and its
 * action never runs. Agent-picked default (PM ruling 2026-10-02, F1).
 */
export const CONSENT_DECISION_TIMEOUT_S = 300;
export const CONSENT_PAGE_DETACHED_REFUSAL =
  "JupyterLab consent page is not attached; reopen the control notebook. Hardware writes are suspended until it reattaches, and this call was not sent.";
const MEASUREIT_STOP_CALL_TIMEOUT_MS = 5_000;
const SAFETY_PROVIDER_PHASE_TIMEOUT_MS = 5_000;
const DECLARATIVE_SAFETY_PROVIDER_PHASE_TIMEOUT_MS = 30_000;
// Fixtures may deliberately hold the simulator while exercising real write-rejection paths.
const TEST_SAFETY_PROVIDER_PHASE_TIMEOUT_MAX_MS = 60_000;
const DESKTOP_RUNTIME_DISTRIBUTIONS = desktopRuntimeDistributions();
const SAFE_SNAPSHOT_ID = /^[a-z0-9][a-z0-9_-]{0,127}$/;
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

function embeddedJupyterLabUrl(baseUrl: string, token: string): string {
  const url = new URL("/lab", baseUrl);
  // Keep the server bound to the numeric loopback address, but expose the
  // browser endpoint as localhost. Chromium accepts Secure cookies on the
  // trustworthy localhost origin, while rejecting them on plain-http
  // 127.0.0.1; the cookie is required by cross-site kernel WebSockets.
  url.hostname = "localhost";
  url.searchParams.set("token", token);
  return url.toString();
}

export function matchesActiveCellFrontendSnapshot(
  value: unknown,
  expectedNotebookPath?: string,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return typeof record.cell_type === "string"
    && Number.isInteger(record.cell_index)
    && typeof record.cell_content === "string"
    && record.is_stale === false
    && (expectedNotebookPath === undefined || record.notebook_path === expectedNotebookPath);
}

function matchesChallengedActiveCellFrontendSnapshot(
  value: unknown,
  expectedNotebookPath: string,
  baselineReceivedAt: number,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const receivedAt = record.frontend_snapshot_received_at_ms;
  return typeof record.cell_type === "string"
    && Number.isInteger(record.cell_index)
    && typeof record.cell_content === "string"
    && typeof record.is_stale === "boolean"
    && record.notebook_path === expectedNotebookPath
    && Number.isSafeInteger(receivedAt)
    && (receivedAt as number) > baselineReceivedAt;
}

function activeCellFrontendSnapshotReceivedAt(
  value: unknown,
  expectedNotebookPath: string,
): number | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const receivedAt = record.frontend_snapshot_received_at_ms;
  return typeof record.cell_type === "string"
    && Number.isInteger(record.cell_index)
    && typeof record.cell_content === "string"
    && record.notebook_path === expectedNotebookPath
    && Number.isSafeInteger(receivedAt)
    && (receivedAt as number) > 0
    ? receivedAt as number
    : null;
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
  mcpEndpoint?: string;
  error?: { type: string; message: string };
}

interface NotebookSaveStatus {
  schemaVersion: 1;
  requestId: string;
  success: true;
  notebookPath: string;
}

export function validateNotebookSaveStatus(
  value: unknown,
  expectedRequestId: string,
  expectedNotebookPath: string,
): NotebookSaveStatus {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("JupyterLab notebook-save evidence is malformed.");
  }
  const record = value as Record<string, unknown>;
  if (
    record.schemaVersion !== 1
    || record.requestId !== expectedRequestId
    || record.success !== true
    || record.notebookPath !== expectedNotebookPath
  ) {
    throw new Error("JupyterLab notebook-save evidence does not match the selected Experiment notebook.");
  }
  return record as unknown as NotebookSaveStatus;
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
  if (record.state === "ready") {
    const match = typeof record.mcpEndpoint === "string"
      ? /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/mcp$/.exec(record.mcpEndpoint)
      : null;
    const port = match ? Number(match[1]) : 0;
    if (!match || port > 65_535) {
      throw new Error("Control runtime readiness omitted a valid loopback MCP endpoint.");
    }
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
  path: string;
  kernel: { id: string; name: string };
}

interface JupyterKernelResponse {
  id: string;
  name: string;
}

export interface DesktopInstrMcpClient {
  callUnfiltered(toolName: string, input: Record<string, unknown>): Promise<unknown>;
}

export interface LocalDesktopRuntimeDriverOptions {
  pythonPath?: string;
  runtimeRoot?: string;
  projectPath?: string;
  configDirectory?: string;
  parentOrigin?: string;
  mcpPort?: number;
  startTimeoutMs?: number;
  stationSnapshotExecutionAuthorizationVerifier?: (
    authorization: DesktopStationDriverExecutionAuthorization,
    receipt: DesktopStationDriverExecutionAuthorizationReceipt,
    snapshot: DesktopStationSnapshot,
  ) => boolean;
  resolveControlPythonPath?: (snapshot: DesktopStationSnapshot) => string;
  instrMcpClient?: DesktopInstrMcpClient;
  stationSafetyProviderRegistry?: DesktopStationSafetyProviderRegistry;
  deviceWriteBroker?: DesktopDeviceWriteBroker;
  allowHeadlessSafetyProviderOnlyControl?: boolean;
  /** @internal Evidence fixtures may hold a provider at a deliberate barrier. */
  testSafetyProviderPhaseTimeoutMs?: number;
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

const childCloseSignals = new WeakMap<ChildProcess, Promise<void>>();

function observeChildClose(child: ChildProcess): Promise<void> {
  const current = childCloseSignals.get(child);
  if (current) return current;
  const closed = new Promise<void>((resolvePromise) => child.once("close", () => resolvePromise()));
  childCloseSignals.set(child, closed);
  return closed;
}

async function waitForClose(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const closed = observeChildClose(child);
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise<false>((resolvePromise) => {
        timeout = setTimeout(() => resolvePromise(false), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function detachedProcessGroupIsAlive(child: ChildProcess): boolean {
  if (process.platform === "win32" || !child.pid || child.pid === process.pid) {
    return child.exitCode === null && child.signalCode === null;
  }
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function signalDetachedProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform === "win32" || !child.pid || child.pid === process.pid) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function waitForProcessTreeExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!detachedProcessGroupIsAlive(child)) return true;
    await sleep(25);
  }
  return !detachedProcessGroupIsAlive(child);
}

/**
 * End a JupyterLab child within bounds and report whether it really ended.
 * On macOS/Linux it runs as its own process group, so signals go to the whole
 * group and a process that outlives the group leader is ended too. Windows has
 * no process group, so the child itself is signalled. Ended means the child's
 * stdio handles have closed (Windows refuses to remove runtime files that a
 * live handle still holds) and, on macOS/Linux, that its group is empty.
 */
async function stopRuntimeProcessTree(child: ChildProcess, graceMs: number, signalMs: number): Promise<boolean> {
  const ended = async (timeoutMs: number): Promise<boolean> => {
    const deadline = Date.now() + timeoutMs;
    if (!await waitForClose(child, timeoutMs)) return false;
    return waitForProcessTreeExit(child, Math.max(0, deadline - Date.now()));
  };
  if (await ended(graceMs)) return true;
  signalDetachedProcessGroup(child, "SIGTERM");
  if (await ended(signalMs)) return true;
  signalDetachedProcessGroup(child, "SIGKILL");
  return ended(2_000);
}

function projectHash(projectPath: string): string {
  return createHash("sha256").update(projectPath).digest("hex").slice(0, 16);
}

function lstatIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function assertDirectoryOrAbsent(path: string, label: string): void {
  const entry = lstatIfPresent(path);
  if (!entry) return;
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error(`${label} must be a non-symbolic-link directory.`);
  }
}

function assertRegularFileOrAbsent(path: string, label: string): void {
  const entry = lstatIfPresent(path);
  if (!entry) return;
  if (entry.isSymbolicLink() || !entry.isFile()) {
    throw new Error(`${label} must be a regular non-symbolic-link file.`);
  }
}

interface RuntimeFilesystemIdentity {
  canonicalPath: string;
  dev: string;
  ino: string;
}

interface RuntimeExecutableEvidence extends RuntimeFilesystemIdentity {
  sha256: string;
  size: string;
  mtimeNs: string;
}

const ATTESTED_IDENTITY_FIELDS = [
  "runtimeIdentity",
  "configIdentity",
  "workspaceIdentity",
  "kernelsIdentity",
  "jupyterRuntimeIdentity",
] as const;

/**
 * Puts one filesystem identity into the form both runtimes can agree on.
 *
 * The parent measures these with Node and the child with Python, and Windows
 * hands each a different projection of the same facts. `dev` is the volume
 * serial number, which Node reads as the 32 bits of
 * `BY_HANDLE_FILE_INFORMATION` while Python reads the 64 bits of
 * `FILE_ID_INFO` — measured here as `0xacd81806` against `0x74acd859acd81806`,
 * the same volume sitting in the low half. And NTFS is case-insensitive, so one
 * path has many spellings and neither runtime promises a particular one.
 * Comparing the raw values therefore rejects agreement that is actually there.
 *
 * POSIX keeps exact equality: one `st_dev`, one spelling, nothing to reconcile.
 */
function comparableIdentity(value: unknown): unknown {
  if (process.platform !== "win32" || !value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  if (!("dev" in record) || !("ino" in record) || !("canonicalPath" in record)) return value;
  const reportedPath = String(record.canonicalPath);
  let canonicalPath = reportedPath;
  // Python may preserve an 8.3 spelling inherited from TEMP while Node's
  // native realpath expands it. Resolve only bounded local-drive paths; a
  // forged/nonexistent path stays unchanged and therefore still fails closed.
  if (/^[A-Za-z]:[\\/]/.test(reportedPath) && reportedPath.length <= 32_767) {
    try {
      canonicalPath = realpathSync.native(reportedPath);
    } catch {}
  }
  return {
    ...record,
    dev: (BigInt(String(record.dev)) & 0xffffffffn).toString(),
    canonicalPath: canonicalPath.toLowerCase(),
  };
}

function comparableAttestation(value: unknown): unknown {
  if (!value || typeof value !== "object") return value;
  const record = { ...(value as Record<string, unknown>) };
  for (const field of ATTESTED_IDENTITY_FIELDS) {
    if (field in record) record[field] = comparableIdentity(record[field]);
  }
  return record;
}

/** The first field where the child's attestation and the parent's expectation
 * disagree, quoted on both sides. Walks one level into the identity records so
 * the report names `runtimeIdentity.dev` rather than dumping the whole object. */
function describeAttestationMismatch(actual: unknown, expected: Record<string, unknown>): string {
  const reported = (actual ?? {}) as Record<string, unknown>;
  const show = (value: unknown): string => (value === undefined ? "<absent>" : JSON.stringify(value));
  for (const [key, expectedValue] of Object.entries(expected)) {
    const actualValue = reported[key];
    if (canonicalJson(actualValue) === canonicalJson(expectedValue)) continue;
    if (expectedValue && typeof expectedValue === "object" && actualValue && typeof actualValue === "object") {
      for (const [field, expectedField] of Object.entries(expectedValue as Record<string, unknown>)) {
        const actualField = (actualValue as Record<string, unknown>)[field];
        if (canonicalJson(actualField) !== canonicalJson(expectedField)) {
          return `${key}.${field} expected ${show(expectedField)}, child reported ${show(actualField)}`;
        }
      }
    }
    return `${key} expected ${show(expectedValue)}, child reported ${show(actualValue)}`;
  }
  const extra = Object.keys(reported).find((key) => !(key in expected));
  return extra ? `child reported an unexpected field ${JSON.stringify(extra)}` : "fields agree but their encoding does not";
}

function runtimeFilesystemIdentity(path: string, label: string): RuntimeFilesystemIdentity {
  const entry = lstatSync(path, { bigint: true });
  if (entry.isSymbolicLink()) throw new Error(`${label} must not be a symbolic link.`);
  return {
    canonicalPath: process.platform === "win32" ? realpathSync.native(path) : realpathSync(path),
    dev: entry.dev.toString(),
    ino: entry.ino.toString(),
  };
}

function sameRuntimeFilesystemIdentity(
  left: RuntimeFilesystemIdentity,
  right: RuntimeFilesystemIdentity,
): boolean {
  if (process.platform !== "win32") {
    return left.canonicalPath === right.canonicalPath && left.dev === right.dev && left.ino === right.ino;
  }
  return left.canonicalPath.toLowerCase() === right.canonicalPath.toLowerCase()
    && (BigInt(left.dev) & 0xffffffffn) === (BigInt(right.dev) & 0xffffffffn)
    && left.ino === right.ino;
}

async function removeCreatedRuntimePath(
  created: { path: string; identity: RuntimeFilesystemIdentity; directory: boolean },
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const entry = lstatIfPresent(created.path);
    if (!entry) return;
    if (entry.isSymbolicLink()) {
      throw new Error(`Created runtime path was replaced by a symbolic link during rollback: ${created.path}`);
    }
    const currentIdentity = runtimeFilesystemIdentity(created.path, created.path);
    if (!sameRuntimeFilesystemIdentity(currentIdentity, created.identity)) {
      throw new Error(`Created runtime path changed identity during rollback: ${created.path}`);
    }
    try {
      if (created.directory) rmdirSync(created.path);
      else rmSync(created.path, { force: false });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (
        process.platform !== "win32"
        || !code
        || !["EACCES", "EBUSY", "ENOTEMPTY", "EPERM"].includes(code)
        || Date.now() >= deadline
      ) throw error;
      await sleep(25);
    }
  }
}

function runtimeExecutableEvidence(path: string): RuntimeExecutableEvidence {
  const namedBefore = lstatSync(path, { bigint: true });
  const canonicalPath = realpathSync(path);
  const targetBefore = lstatSync(canonicalPath, { bigint: true });
  if (!targetBefore.isFile() || (process.platform !== "win32" && (targetBefore.mode & 0o111n) === 0n)) {
    throw new Error("Managed Desktop Python must resolve to an executable regular file.");
  }
  const bytes = readFileSync(canonicalPath);
  const namedAfter = lstatSync(path, { bigint: true });
  const canonicalAfter = realpathSync(path);
  const targetAfter = lstatSync(canonicalAfter, { bigint: true });
  if (
    namedBefore.dev !== namedAfter.dev
    || namedBefore.ino !== namedAfter.ino
    || canonicalAfter !== canonicalPath
    || targetBefore.dev !== targetAfter.dev
    || targetBefore.ino !== targetAfter.ino
    || targetBefore.size !== targetAfter.size
    || targetBefore.mtimeNs !== targetAfter.mtimeNs
  ) {
    throw new Error("Managed Desktop Python changed while its executable identity was captured.");
  }
  return {
    canonicalPath,
    dev: targetAfter.dev.toString(),
    ino: targetAfter.ino.toString(),
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: targetAfter.size.toString(),
    mtimeNs: targetAfter.mtimeNs.toString(),
  };
}

function sameRuntimeExecutableEvidence(
  left: RuntimeExecutableEvidence,
  right: RuntimeExecutableEvidence,
): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function isStrictlyContained(parentPath: string, childPath: string): boolean {
  const childRelativePath = relative(parentPath, childPath);
  return childRelativePath !== ""
    && childRelativePath !== ".."
    && !childRelativePath.startsWith(`..${sep}`)
    && !isAbsolute(childRelativePath);
}

function canonicalProspectiveDirectory(
  path: string,
  label: string,
  rejectSymlinkAtNearestAncestor: boolean,
): string {
  let existingAncestor = resolve(path);
  const missingSuffix: string[] = [];
  while (true) {
    const entry = lstatIfPresent(existingAncestor);
    if (entry) {
      if (entry.isSymbolicLink() && rejectSymlinkAtNearestAncestor) {
        throw new Error(`${label} is contained through a symbolic-link directory.`);
      }
      const canonicalAncestor = realpathSync(existingAncestor);
      if (!lstatSync(canonicalAncestor).isDirectory()) {
        throw new Error(`${label} must resolve from a directory ancestor.`);
      }
      return resolve(canonicalAncestor, ...missingSuffix);
    }
    const parent = dirname(existingAncestor);
    if (parent === existingAncestor) {
      throw new Error(`${label} has no existing directory ancestor.`);
    }
    missingSuffix.unshift(basename(existingAncestor));
    existingAncestor = parent;
  }
}

function assertRuntimeRootOutsideGlobalWorkspace(runtimeRoot: string): string {
  const canonicalRuntimeRoot = canonicalProspectiveDirectory(
    runtimeRoot,
    "Desktop runtime root",
    true,
  );
  const canonicalGlobalWorkspace = canonicalProspectiveDirectory(
    join(homedir(), ".jupyter", "lab", "workspaces"),
    "HOME-global Jupyter workspace",
    false,
  );
  if (
    canonicalRuntimeRoot === canonicalGlobalWorkspace
    || isStrictlyContained(canonicalGlobalWorkspace, canonicalRuntimeRoot)
  ) {
    throw new Error("Desktop runtime root cannot equal or be contained in the HOME-global Jupyter workspace.");
  }
  return canonicalRuntimeRoot;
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
  stationAssetRoots: string[];
  drivers: Array<{
    moduleName: string;
    sourceSha256: string;
    source: string;
  }>;
  packages: Array<{
    authoritySha256: string;
    importedDriverType: string;
    distribution: string;
    version: string;
    moduleName: string;
    className: string;
    moduleRelativePath: string;
    moduleSourceSha256: string;
    moduleSourceSize: number;
    runtimeFingerprintHash: string;
    pythonExecutableRealPath: string;
    pythonExecutableSha256: string;
    packageArtifact: NonNullable<DesktopStationSnapshot["packageDrivers"]>[number]["authority"]["packageArtifact"];
  }>;
}

export type FrozenStationExecutionAuthority = Pick<
  DesktopStationSnapshot,
  | "profilePath"
  | "profileHash"
  | "driverSources"
  | "packageDrivers"
  | "executionTrustStatus"
  | "driverExecutionAuthorization"
>;

function readPinnedRegularFile(path: string, expectedSha256: string, label: string): string {
  const namedBeforeOpen = lstatSync(path, { bigint: true });
  if (!namedBeforeOpen.isFile() || namedBeforeOpen.isSymbolicLink()) {
    throw new Error(`${label} is not the expected regular non-symbolic-link file.`);
  }
  const descriptor = openNoFollowSync(path, constants.O_RDONLY | constants.O_NONBLOCK,);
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

function readStableRegularFile(path: string, label: string): string {
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) {
    throw new Error(`${label} is not a regular non-symbolic-link file.`);
  }
  const descriptor = openNoFollowSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    const bytes = readFileSync(descriptor);
    const finished = fstatSync(descriptor, { bigint: true });
    const after = lstatSync(path, { bigint: true });
    if (
      !opened.isFile() || !finished.isFile() || after.isSymbolicLink() || !after.isFile()
      || opened.dev !== before.dev || opened.ino !== before.ino
      || opened.dev !== finished.dev || opened.ino !== finished.ino
      || opened.dev !== after.dev || opened.ino !== after.ino
      || opened.size !== finished.size || opened.mtimeNs !== finished.mtimeNs || opened.ctimeNs !== finished.ctimeNs
    ) {
      throw new Error(`${label} changed while its authorized bytes were captured.`);
    }
    const text = bytes.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(`${label} is not valid UTF-8.`);
    return text;
  } finally {
    closeSync(descriptor);
  }
}

/** Capture the exact Station bytes that the kernel is authorized to execute. */
export function captureFrozenStationExecutionPayload(
  snapshot: FrozenStationExecutionAuthority,
): FrozenStationExecutionPayload {
  const stationYaml = readPinnedRegularFile(
    snapshot.profilePath,
    snapshot.profileHash,
    "Frozen Station YAML",
  );
  const stationAssetRoots = new Set<string>();
  const collectAssetRoots = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(collectAssetRoots);
      return;
    }
    if (value && typeof value === "object") {
      Object.values(value as Record<string, unknown>).forEach(collectAssetRoots);
      return;
    }
    if (typeof value !== "string" || !isAbsolute(value)) return;
    const digestDirectory = dirname(resolve(value));
    const root = dirname(digestDirectory);
    if (basename(root) === ".assets" && /^[a-f0-9]{64}$/.test(basename(digestDirectory))) {
      stationAssetRoots.add(root);
    }
  };
  collectAssetRoots(parseYaml(stationYaml));
  const authorizedModules = snapshot.executionTrustStatus === "authorized"
    ? new Map(snapshot.driverExecutionAuthorization?.authority.drivers.map((driver) => [driver.moduleName, driver.sourceSha256]) ?? [])
    : new Map([[SIMULATED_STATION_DRIVER_FILENAME.replace(/\.py$/, ""),
      createHash("sha256").update(SIMULATED_STATION_DRIVER_SOURCE).digest("hex")]]);
  const drivers = snapshot.driverSources.map((driver) => {
    const moduleName = driver.relativePath.replace(/\.py$/, "");
    const authorizedSha256 = authorizedModules.get(moduleName);
    if (
      !/^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/.test(moduleName)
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
  const authorizedPackages = snapshot.executionTrustStatus === "authorized"
    ? new Map(snapshot.driverExecutionAuthorization?.authority.packageDrivers?.map((driver) => [driver.driverRevisionId, driver]) ?? [])
    : new Map();
  const packages = (snapshot.packageDrivers ?? []).map((driver) => {
    const trusted = authorizedPackages.get(driver.driverRevisionId);
    const authority = driver.authority;
    if (
      !trusted || driver.artifactKind !== "installed-package" ||
      createHash("sha256").update(canonicalJson(authority)).digest("hex") !== driver.authoritySha256 ||
      trusted.authoritySha256 !== driver.authoritySha256 || trusted.reviewedDigest !== driver.reviewedDigest ||
      trusted.capabilityRevisionId !== driver.capabilityRevisionId || trusted.moduleName !== driver.moduleName ||
      trusted.className !== driver.className || trusted.runtimeFingerprintHash !== driver.runtimeFingerprintHash ||
      canonicalJson(trusted.dependencies) !== canonicalJson(driver.dependencies) ||
      canonicalJson(trusted.capabilities) !== canonicalJson(driver.capabilities) ||
      authority.schemaVersion !== "qdevbot.installed-package-driver/1" ||
      authority.importedDriverType !== `${driver.moduleName}.${driver.className}` ||
      authority.distribution !== driver.distribution || authority.version !== driver.version ||
      authority.moduleName !== driver.moduleName || authority.className !== driver.className ||
      authority.runtimeFingerprintHash !== driver.runtimeFingerprintHash || authority.packageArtifact.editable !== false ||
      authority.packageArtifact.recordVerified !== true
    ) {
      throw new Error(`Frozen Station installed-package driver ${driver.moduleName}.${driver.className} is not bound to the exact execution authority.`);
    }
    return {
      authoritySha256: driver.authoritySha256,
      importedDriverType: authority.importedDriverType,
      distribution: authority.distribution,
      version: authority.version,
      moduleName: authority.moduleName,
      className: authority.className,
      moduleRelativePath: authority.moduleRelativePath,
      moduleSourceSha256: authority.moduleSourceSha256,
      moduleSourceSize: authority.moduleSourceSize,
      runtimeFingerprintHash: authority.runtimeFingerprintHash,
      pythonExecutableRealPath: authority.pythonExecutableRealPath,
      pythonExecutableSha256: authority.pythonExecutableSha256,
      packageArtifact: structuredClone(authority.packageArtifact),
    };
  });
  if (packages.length !== authorizedPackages.size) {
    throw new Error("Frozen Station installed-package driver set does not match the exact execution authority.");
  }
  return {
    stationYaml,
    stationAssetRoots: [...stationAssetRoots].sort(),
    drivers,
    packages,
  };
}

function parseSnapshotAuthority(
  projectPath: string,
  snapshotId: string,
  executionAuthorizationVerifier?: LocalDesktopRuntimeDriverOptions["stationSnapshotExecutionAuthorizationVerifier"],
): { snapshot: DesktopStationSnapshot; descriptor: DesktopStationControlDescriptorV1 } {
  if (!SAFE_SNAPSHOT_ID.test(snapshotId)) {
    throw new Error("Unsafe Station snapshot identity is invalid.");
  }
  const snapshotsRoot = resolve(projectPath, ".qdevbot", "station-snapshots");
  const snapshotRoot = join(snapshotsRoot, snapshotId);
  const path = join(snapshotRoot, "snapshot.json");
  if (!existsSync(path)) throw new Error(`Frozen Station snapshot is missing: ${snapshotId}`);
  const rootInfo = lstatSync(snapshotRoot);
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
    throw new Error("Frozen Station snapshot directory component is symbolic or outside canonical containment.");
  }
  const canonicalSnapshotRoot = realpathSync(snapshotRoot);
  const snapshot = JSON.parse(readStableRegularFile(path, "Frozen Station manifest")) as DesktopStationSnapshot;
  const isInsideSnapshot = (candidate: string, label: string) => {
    if (!isAbsolute(candidate)) throw new Error(`Frozen Station snapshot ${label} path escapes canonical containment.`);
    let absolute: string;
    try {
      absolute = realpathSync(resolve(candidate));
    } catch {
      throw new Error(`Frozen Station snapshot ${label} path escapes canonical containment.`);
    }
    const contained = relative(canonicalSnapshotRoot, absolute);
    if (contained === "" || contained === ".." || contained.startsWith(`..${sep}`) || isAbsolute(contained)) {
      throw new Error(`Frozen Station snapshot ${label} path escapes canonical containment.`);
    }
    return true;
  };
  if (
    snapshot.snapshotId !== snapshotId
    || !isInsideSnapshot(snapshot.manifestPath, "manifest")
    || realpathSync(resolve(snapshot.manifestPath)) !== realpathSync(path)
    || !isInsideSnapshot(snapshot.profilePath, "profile")
    || !isInsideSnapshot(snapshot.controlDescriptorPath, "descriptor")
    || !Array.isArray(snapshot.driverSources)
    || snapshot.driverSources.some((driver) => !isInsideSnapshot(driver.path, "driver"))
  ) {
    throw new Error(`Frozen Station snapshot is invalid: ${snapshotId}`);
  }
  const descriptorText = readPinnedRegularFile(
    snapshot.controlDescriptorPath,
    snapshot.controlDescriptorHash,
    "Frozen Station control descriptor",
  );
  const descriptor = JSON.parse(descriptorText) as DesktopStationControlDescriptorV1;
  readPinnedRegularFile(snapshot.profilePath, snapshot.profileHash, "Frozen Station profile");
  for (const driver of snapshot.driverSources) {
    readPinnedRegularFile(driver.path, driver.sha256, `Frozen Station driver ${driver.relativePath}`);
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
        return !source || source.sha256 !== driver.sourceSha256;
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
      || readPinnedRegularFile(snapshot.profilePath, snapshot.profileHash, "Frozen Station profile") !== SIMULATED_STATION_PROFILE_YAML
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
  executionAuthorizationVerifier?: LocalDesktopRuntimeDriverOptions["stationSnapshotExecutionAuthorizationVerifier"],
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

class MalformedSafetyProviderEnvelopeError extends Error {}
class SafetyProviderPhaseTimeoutError extends Error {
  constructor(
    readonly phase: "abort" | "finalize" | "read-final" | "checkHealth",
    readonly timeoutMs = SAFETY_PROVIDER_PHASE_TIMEOUT_MS,
  ) {
    super(`Station safety provider ${phase} timed out after ${timeoutMs}ms.`);
  }
}

function requireSafetyStepEnvelope(
  value: unknown,
  phase: "abort" | "finalize",
): { operationId: string; steps: DesktopStationSafetyStep[] } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MalformedSafetyProviderEnvelopeError(`Station safety provider ${phase} result envelope is malformed.`);
  }
  const record = value as Record<string, unknown>;
  if (!hasExactKeys(record, ["operationId", "steps"]) || typeof record.operationId !== "string" || !Array.isArray(record.steps)) {
    throw new MalformedSafetyProviderEnvelopeError(`Station safety provider ${phase} result envelope is malformed or has unexpected fields.`);
  }
  for (const step of record.steps) {
    if (!step || typeof step !== "object" || Array.isArray(step)) {
      throw new MalformedSafetyProviderEnvelopeError(`Station safety provider ${phase} step response is malformed.`);
    }
    const candidate = step as Record<string, unknown>;
    if (
      !hasExactKeys(candidate, ["stepId", "status"], ["detail"])
      || typeof candidate.stepId !== "string" || !candidate.stepId
      || !["completed", "failed", "timed-out"].includes(String(candidate.status))
      || (candidate.detail !== undefined && typeof candidate.detail !== "string")
    ) {
      throw new MalformedSafetyProviderEnvelopeError(`Station safety provider ${phase} step response is malformed or invalid.`);
    }
  }
  return record as unknown as { operationId: string; steps: DesktopStationSafetyStep[] };
}

function requireFinalReadbackEnvelope(
  value: unknown,
  expected: Array<{ instrument: string; parameter: string }>,
  phaseStartedAt: number,
  allowBundledLegacyReadback = false,
): {
  operationId: string;
  safe: true;
  ruleId: string;
  readbacks: DesktopStationSafetyReadback[];
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new MalformedSafetyProviderEnvelopeError("Station safety provider read-final result envelope is malformed.");
  }
  const record = value as Record<string, unknown>;
  if (!hasExactKeys(record, ["operationId", "readbacks"], ["safe", "ruleId"])) {
    throw new MalformedSafetyProviderEnvelopeError("Station safety provider read-final result envelope has unexpected or missing fields.");
  }
  if (typeof record.operationId !== "string" || !Array.isArray(record.readbacks)) {
    throw new MalformedSafetyProviderEnvelopeError("Station safety provider read-final response or readback collection is malformed.");
  }
  if (record.safe !== true) throw new Error("Station safety provider final safe verdict is missing or negative.");
  if (typeof record.ruleId !== "string" || !record.ruleId.trim()) {
    throw new Error("Station safety provider final rule identity is missing or invalid.");
  }
  const actualNames: string[] = [];
  for (const item of record.readbacks) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new MalformedSafetyProviderEnvelopeError("Station safety provider final readback response is malformed.");
    }
    const readback = item as Record<string, unknown>;
    if (!hasExactKeys(readback, ["instrument", "parameter", "value", "observedAt"])) {
      throw new MalformedSafetyProviderEnvelopeError("Station safety provider final readback has unexpected, missing, or malformed fields.");
    }
    if (typeof readback.instrument !== "string" || typeof readback.parameter !== "string") {
      throw new Error("Station safety provider final readback omitted its exact declared identity.");
    }
    actualNames.push(`${readback.instrument}.${readback.parameter}`);
    const primitive = readback.value === null || ["string", "number", "boolean"].includes(typeof readback.value);
    if (!primitive || (typeof readback.value === "number" && !Number.isFinite(readback.value))) {
      throw new Error("Station safety provider final readback value must be a finite primitive.");
    }
    if (typeof readback.observedAt !== "string" || !Number.isFinite(Date.parse(readback.observedAt))) {
      throw new Error("Station safety provider final readback observedAt is missing or invalid.");
    }
    const observedAt = Date.parse(readback.observedAt);
    if (observedAt < Math.floor(phaseStartedAt / 1_000) * 1_000 || observedAt > Date.now()) {
      throw new Error("Station safety provider final readback observedAt is stale, future-dated, or before the current read-final phase.");
    }
  }
  const expectedNames = expected.map((item) => `${item.instrument}.${item.parameter}`);
  const exactAuthority = (
    actualNames.length !== expectedNames.length
    || new Set(actualNames).size !== actualNames.length
    || actualNames.some((name, index) => name !== expectedNames[index])
  );
  const exactBundledLegacyAuthority = allowBundledLegacyReadback
    && actualNames.length === 1 && actualNames[0] === "source.voltage";
  if (exactAuthority && !exactBundledLegacyAuthority) {
    throw new Error("Station safety provider final readbacks must exactly match the ordered declared authority; missing, extra, duplicate, or substituted readbacks are forbidden.");
  }
  return record as unknown as {
    operationId: string;
    safe: true;
    ruleId: string;
    readbacks: DesktopStationSafetyReadback[];
  };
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

// The per-launch nonce binds the attestation to this control kernel launch;
// the Station snapshot is checked separately through `qdevbot_binding`.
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
  const projectRoot = resolve(projectPath);
  const absolute = resolve(projectRoot, experiment.mainNotebook);
  const relation = relative(projectRoot, absolute);
  if (relation === "" || relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation) || !existsSync(absolute)) {
    throw new Error(`Experiment notebook is outside the Project or missing: ${experiment.mainNotebook}`);
  }
  return experiment.mainNotebook;
}

export function readNotebookEvidence(projectPath: string, relativePath: string): NonNullable<DesktopLiveObservabilitySnapshot["notebook"]> | null {
  const projectRoot = resolve(projectPath);
  const absolutePath = resolve(projectRoot, relativePath);
  const relation = relative(projectRoot, absolutePath);
  if (relation === "" || relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw new Error("Experiment notebook escaped the Project boundary.");
  }
  const descriptor = openNoFollowSync(absolutePath, constants.O_RDONLY);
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
    let errorOutputCount = 0;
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
      if (Array.isArray(cell.outputs)) {
        outputCount += cell.outputs.length;
        errorOutputCount += cell.outputs.filter((output) =>
          Boolean(output) && typeof output === "object" && !Array.isArray(output) &&
          (output as { output_type?: unknown }).output_type === "error"
        ).length;
      }
    }
    if (executedCodeCells < 1 || outputCount < 1) return null;
    return {
      relativePath,
      contentSha256: createHash("sha256").update(raw).digest("hex"),
      codeCellCount,
      executedCodeCells,
      outputCount,
      errorOutputCount,
      tutorialRunIds: [...tutorialRunIds].slice(0, 32),
    };
  } finally {
    closeSync(descriptor);
  }
}

export interface IsolatedPythonLaunchContext {
  importPaths: readonly string[];
  windowsDllDirectories: readonly string[];
}

/** Everything one interpreter's runtime probe established: the isolated launch
 * context (import paths, Windows DLL directories) plus the environment root and
 * scripts directory it was derived from. */
interface KernelRuntime extends IsolatedPythonLaunchContext {
  environmentRoot: string;
  scriptsPath: string;
}

export interface WindowsPywin32DistributionEvidence {
  basePath: string;
  recordPath: string;
  recordSha256: string;
  files: Array<{
    path: string;
    size: number;
    sha256Base64Url: string;
  }>;
}

function containedPath(root: string, candidate: string): boolean {
  const relation = relative(root, candidate);
  return relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`) && !isAbsolute(relation));
}

function hashBoundRegularFile(
  path: string,
  maxBytes: number,
): { bytes: Buffer; size: number; sha256Hex: string; sha256Base64Url: string } {
  const namedBefore = lstatSync(path);
  if (!namedBefore.isFile() || namedBefore.isSymbolicLink() || namedBefore.size > maxBytes) {
    throw new Error("Windows pywin32 runtime evidence is not a bounded regular file.");
  }
  const descriptor = openNoFollowSync(path, constants.O_RDONLY);
  try {
    const openedBefore = fstatSync(descriptor);
    if (!openedBefore.isFile() || openedBefore.size !== namedBefore.size) {
      throw new Error("Windows pywin32 runtime evidence changed before it was read.");
    }
    const bytes = readFileSync(descriptor);
    const openedAfter = fstatSync(descriptor);
    const namedAfter = lstatSync(path);
    if (
      openedBefore.dev !== openedAfter.dev || openedBefore.ino !== openedAfter.ino ||
      openedBefore.size !== openedAfter.size || openedBefore.mtimeMs !== openedAfter.mtimeMs ||
      namedBefore.dev !== namedAfter.dev || namedBefore.ino !== namedAfter.ino ||
      namedBefore.size !== namedAfter.size || namedBefore.mtimeMs !== namedAfter.mtimeMs ||
      bytes.length !== openedBefore.size
    ) {
      throw new Error("Windows pywin32 runtime evidence changed while it was read.");
    }
    const digest = createHash("sha256").update(bytes);
    return {
      bytes,
      size: bytes.length,
      sha256Hex: digest.copy().digest("hex"),
      sha256Base64Url: digest.digest("base64url"),
    };
  } finally {
    closeSync(descriptor);
  }
}

function assertNonSymbolicDirectoryTree(root: string, target: string): void {
  if (!containedPath(root, target)) throw new Error("Windows pywin32 runtime path escapes the selected environment.");
  let current = root;
  for (const part of relative(root, target).split(sep).filter(Boolean)) {
    current = join(current, part);
    const entry = lstatSync(current);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error("Windows pywin32 runtime layout contains a symbolic or non-directory component.");
    }
  }
}

export function validateWindowsPywin32LaunchLayout(
  environmentRoot: string,
  packagePaths: readonly string[],
  evidence: WindowsPywin32DistributionEvidence,
  pythonVersion: string,
): IsolatedPythonLaunchContext {
  if (
    !evidence || typeof evidence !== "object" ||
    typeof evidence.basePath !== "string" || typeof evidence.recordPath !== "string" ||
    !/^[a-f0-9]{64}$/.test(evidence.recordSha256) || !Array.isArray(evidence.files) ||
    evidence.files.length < 1 || evidence.files.length > 100_000
  ) throw new Error("Windows pywin32 runtime evidence is invalid.");
  const prefix = realpathSync(environmentRoot);
  const basePath = realpathSync(evidence.basePath);
  if (
    basePath !== evidence.basePath || !containedPath(prefix, basePath) ||
    !packagePaths.map((path) => realpathSync(path)).includes(basePath)
  ) throw new Error("Windows pywin32 distribution root is outside the selected package roots.");
  assertNonSymbolicDirectoryTree(prefix, basePath);

  const recordPath = resolve(evidence.recordPath);
  const recordRelation = relative(basePath, recordPath);
  const recordParts = recordRelation.split(sep);
  if (
    recordPath !== evidence.recordPath || !containedPath(basePath, recordPath) ||
    recordParts.length !== 2 || !/^pywin32-[^/\\]+\.dist-info$/i.test(recordParts[0] ?? "") ||
    recordParts[1] !== "RECORD"
  ) throw new Error("Windows pywin32 RECORD path is invalid.");
  assertNonSymbolicDirectoryTree(basePath, dirname(recordPath));
  const recordIdentity = hashBoundRegularFile(recordPath, 16 * 1024 * 1024);
  if (recordIdentity.sha256Hex !== evidence.recordSha256) {
    throw new Error("Windows pywin32 RECORD changed after distribution discovery.");
  }

  const allowedRoots = ["win32", "Pythonwin", "pywin32_system32"] as const;
  const fileEvidence = new Map<string, WindowsPywin32DistributionEvidence["files"][number]>();
  let totalBytes = 0;
  for (const file of evidence.files) {
    if (
      !file || typeof file !== "object" || typeof file.path !== "string" ||
      !Number.isSafeInteger(file.size) || file.size < 0 || file.size > 128 * 1024 * 1024 ||
      !/^[A-Za-z0-9_-]{43}$/.test(file.sha256Base64Url) || file.path.includes("\\")
    ) throw new Error("Windows pywin32 RECORD file evidence is invalid.");
    const parts = file.path.split("/");
    if (parts.some((part) => !part || part === "." || part === "..")) {
      throw new Error("Windows pywin32 RECORD file path is unsafe.");
    }
    const folded = file.path.toLocaleLowerCase("en-US");
    const allowed = folded === "pywin32.pth"
      || allowedRoots.some((root) => folded.startsWith(`${root.toLocaleLowerCase("en-US")}/`));
    if (!allowed || fileEvidence.has(folded)) {
      throw new Error("Windows pywin32 RECORD contains an unexpected or case-colliding launch file.");
    }
    totalBytes += file.size;
    if (totalBytes > 512 * 1024 * 1024) throw new Error("Windows pywin32 RECORD launch inventory is too large.");
    fileEvidence.set(folded, file);
  }

  const verifiedFiles = new Set<string>();
  const verifyFile = (relativePath: string): Buffer => {
    const folded = relativePath.toLocaleLowerCase("en-US");
    const expected = fileEvidence.get(folded);
    if (!expected) throw new Error(`Windows pywin32 launch file is not bound to RECORD: ${relativePath}.`);
    const actualPath = join(basePath, ...relativePath.split("/"));
    if (!containedPath(basePath, actualPath)) throw new Error("Windows pywin32 launch file escapes its distribution root.");
    const actual = hashBoundRegularFile(actualPath, 128 * 1024 * 1024);
    if (actual.size !== expected.size || actual.sha256Base64Url !== expected.sha256Base64Url) {
      throw new Error(`Windows pywin32 launch file does not match RECORD: ${relativePath}.`);
    }
    verifiedFiles.add(folded);
    return actual.bytes;
  };
  const visit = (directory: string, relativeDirectory: string): void => {
    assertNonSymbolicDirectoryTree(basePath, directory);
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const relativePath = `${relativeDirectory}/${entry.name}`;
      const entryPath = join(directory, entry.name);
      const identity = lstatSync(entryPath);
      if (identity.isSymbolicLink()) throw new Error("Windows pywin32 launch layout contains a symbolic link.");
      if (identity.isDirectory()) {
        if (entry.name === "__pycache__") continue;
        visit(entryPath, relativePath);
      } else if (identity.isFile()) {
        if (entry.name.endsWith(".pyc") || entry.name.endsWith(".pyo")) continue;
        verifyFile(relativePath);
      } else {
        throw new Error("Windows pywin32 launch layout contains a non-file entry.");
      }
    }
  };
  for (const root of allowedRoots) visit(join(basePath, root), root);
  const pthBytes = verifyFile("pywin32.pth");
  if (verifiedFiles.size !== fileEvidence.size) {
    throw new Error("Windows pywin32 RECORD launch inventory is incomplete or outside the exact layout.");
  }

  const pth = pthBytes.toString("utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
  if (JSON.stringify(pth) !== JSON.stringify(["win32", "win32\\lib", "Pythonwin", "import pywin32_bootstrap"])) {
    throw new Error("Windows pywin32 .pth declares an unexpected startup action or import path.");
  }
  const version = /^(\d+)\.(\d+)/.exec(pythonVersion);
  if (!version) throw new Error("Windows pywin32 Python version is invalid.");
  for (const required of [
    "win32/lib/pywin32_bootstrap.py",
    `pywin32_system32/pywintypes${version[1]}${version[2]}.dll`,
    `pywin32_system32/pythoncom${version[1]}${version[2]}.dll`,
  ]) {
    if (!verifiedFiles.has(required.toLocaleLowerCase("en-US"))) {
      throw new Error(`Windows pywin32 launch file is missing: ${required}.`);
    }
  }

  return {
    importPaths: [join(basePath, "win32"), join(basePath, "win32", "lib"), join(basePath, "Pythonwin")],
    windowsDllDirectories: [join(basePath, "pywin32_system32")],
  };
}

function copyKernelRuntime(runtime: KernelRuntime): KernelRuntime {
  return {
    ...runtime,
    importPaths: [...runtime.importPaths],
    windowsDllDirectories: [...runtime.windowsDllDirectories],
  };
}

function normalizedLaunchContext(
  launchContext: readonly string[] | IsolatedPythonLaunchContext,
): IsolatedPythonLaunchContext {
  return Array.isArray(launchContext)
    ? { importPaths: launchContext, windowsDllDirectories: [] }
    : launchContext as IsolatedPythonLaunchContext;
}

export function isolatedPythonModuleLauncher(
  moduleName: string,
  launchContext: readonly string[] | IsolatedPythonLaunchContext,
): string {
  const context = normalizedLaunchContext(launchContext);
  return [
    "import os, runpy, sys",
    `sys.path.extend(${JSON.stringify(context.importPaths)})`,
    `_qdevbot_dll_directory_handles = [os.add_dll_directory(path) for path in ${JSON.stringify(context.windowsDllDirectories)}] if os.name == 'nt' else []`,
    `runpy.run_module(${JSON.stringify(moduleName)}, run_name='__main__', alter_sys=True)`,
  ].join("; ");
}

function isolatedJupyterModuleLauncher(
  launchContext: readonly string[] | IsolatedPythonLaunchContext,
): string {
  const context = normalizedLaunchContext(launchContext);
  return [
    "import hashlib, json, os, re, runpy, signal, sys, threading",
    `sys.path.extend(${JSON.stringify(context.importPaths)})`,
    `_qdevbot_dll_directory_handles = [os.add_dll_directory(path) for path in ${JSON.stringify(context.windowsDllDirectories)}] if os.name == 'nt' else []`,
    "config_arg = next((arg for arg in sys.argv if arg.startswith('--config=')), None)",
    "challenge = os.environ.get('QDEVBOT_RUNTIME_ATTESTATION_CHALLENGE')",
    "attestation_fd = os.environ.get('QDEVBOT_RUNTIME_ATTESTATION_FD')",
    "acceptance_fd = os.environ.get('QDEVBOT_RUNTIME_ACCEPTANCE_FD')",
    "lifecycle_fd = os.environ.get('QDEVBOT_RUNTIME_LIFECYCLE_FD')",
    "if lifecycle_fd:",
    "    def watch_parent_lifecycle():",
    "        try:",
    "            while os.read(int(lifecycle_fd), 1): pass",
    "        except OSError:",
    "            pass",
    "        if os.name == 'posix': os.killpg(os.getpgrp(), signal.SIGTERM)",
    "        else: os.kill(os.getpid(), signal.SIGTERM)",
    "    threading.Thread(target=watch_parent_lifecycle, name='qdevbot-parent-watchdog', daemon=True).start()",
    "if config_arg and challenge and attestation_fd and acceptance_fd:",
    "    config_path = os.path.realpath(config_arg.split('=', 1)[1])",
    "    config_bytes = open(config_path, 'rb').read()",
    "    config_text = config_bytes.decode('utf-8')",
    "    workspace_match = re.search(r'^c\\.LabApp\\.workspaces_dir = (.+)$', config_text, re.MULTILINE)",
    "    workspace_path = json.loads(workspace_match.group(1)) if workspace_match else None",
    "    runtime_path = os.path.dirname(config_path)",
    "    kernels_path = os.path.join(runtime_path, 'jupyter-path', 'kernels')",
    "    jupyter_runtime_path = os.path.join(runtime_path, 'jupyter-runtime')",
    "    kernel_json_path = os.path.join(kernels_path, 'qdevbot-analysis', 'kernel.json')",
    "    def identity(path):",
    "        stat = os.stat(path)",
    "        return {'canonicalPath': os.path.realpath(path), 'dev': str(stat.st_dev), 'ino': str(stat.st_ino)}",
    "    attestation = {'schemaVersion': 1, 'challenge': challenge, 'pid': os.getpid(), 'configSha256': hashlib.sha256(config_bytes).hexdigest(), 'runtimeIdentity': identity(runtime_path), 'configIdentity': identity(config_path), 'workspaceIdentity': identity(workspace_path), 'kernelsIdentity': identity(kernels_path), 'jupyterRuntimeIdentity': identity(jupyter_runtime_path), 'analysisKernelJsonSha256': hashlib.sha256(open(kernel_json_path, 'rb').read()).hexdigest()}",
    "    os.write(int(attestation_fd), (json.dumps(attestation, sort_keys=True) + '\\n').encode('utf-8'))",
    "    if os.read(int(acceptance_fd), 32).strip() != b'accepted': raise RuntimeError('parent rejected Jupyter runtime attestation')",
    "runpy.run_module('jupyter', run_name='__main__', alter_sys=True)",
  ].join("\n");
}

export function writeKernelSpec(
  kernelsRoot: string,
  kernelName: string,
  pythonPath: string,
  mode: "control" | "analysis",
  kernelLaunchContext: readonly string[] | IsolatedPythonLaunchContext,
  snapshot?: DesktopStationSnapshot,
  executionPayload?: FrozenStationExecutionPayload,
  bindingNonce?: string,
  startupStatusPath?: string,
  databasePath?: string,
  observabilityPath?: string,
  consentPath?: string,
  environment?: Record<string, string>,
  kernelEnvironmentRoot?: string,
): string | undefined {
  const directory = join(kernelsRoot, "kernels", kernelName);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  applyPrivateMode(directory, 0o700);
  const argv = [
    pythonPath,
    "-I",
    "-S",
    "-B",
    "-c",
    isolatedPythonModuleLauncher("ipykernel_launcher", kernelLaunchContext),
    "-f",
    "{connection_file}",
  ];
  const kernelJsonPath = join(directory, "kernel.json");
  writeFileSync(kernelJsonPath, `${JSON.stringify({
    argv,
    display_name: mode === "control" ? "QDevBot Control (InstrMCP)" : "QDevBot Analysis",
    language: "python",
    metadata: { qdevbot: { mode, stationSnapshotId: snapshot?.snapshotId } },
    ...(environment ? { env: environment } : {}),
  }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  applyPrivateMode(kernelJsonPath, 0o600);

  if (mode === "analysis") return undefined;
  if (!snapshot || !executionPayload || !bindingNonce || !startupStatusPath || !databasePath || !observabilityPath || !consentPath || !kernelEnvironmentRoot) {
    throw new Error("A control kernelspec requires captured Station execution bytes, a frozen snapshot, binding nonce, startup status path, Experiment database path, observability path, consent path, and the verified kernel environment root.");
  }
  // The interpreter that will actually run for `pythonPath` (through a managed
  // launcher or venv symlink), captured now and checked again by the kernel
  // itself before it trusts anything else.
  const launchExecutable = runtimeExecutableEvidence(resolveSelectedPythonLayout(pythonPath).executableRealPath);
  const launchInterpreter = {
    executableRealPath: launchExecutable.canonicalPath,
    executableSha256: launchExecutable.sha256,
  };
  const binding = `${snapshot.snapshotId}:${bindingNonce}`;
  const startup = [
    "# Generated by QDevBot Desktop for one frozen Station snapshot.",
    "from IPython import get_ipython",
    "import asyncio",
    "import base64",
    "import binascii",
    "import csv",
    "import hashlib",
    "import importlib",
    "import importlib.metadata",
    "import functools",
    "import io",
    "import inspect",
    "import itertools",
    "from datetime import datetime, timezone",
    "import json",
    "import math",
    "import os",
    "import pathlib",
    "import platform",
    "import re",
    "import secrets",
    "import stat",
    "import sys",
    "import sysconfig",
    "import threading",
    "import time",
    "import types",
    "import urllib.error",
    "import urllib.parse",
    "import urllib.request",
    `__qdb_status_path = ${JSON.stringify(startupStatusPath)}`,
    `__qdb_snapshot_id = ${JSON.stringify(snapshot.snapshotId)}`,
    `__qdb_binding = ${JSON.stringify(binding)}`,
    `__qdb_observability_path = ${JSON.stringify(observabilityPath)}`,
    `__qdb_consent_path = ${JSON.stringify(consentPath)}`,
    `__QDB_CONSENT_DECISION_TIMEOUT_S = ${CONSENT_DECISION_TIMEOUT_S}`,
    // InstrMCP's own consent timeout is set this far inside the bound, so it
    // normally fires first and closes its consent Comm. The bound itself is
    // a hard deadline (see __qdb_request_consent).
    "__QDB_CONSENT_DECISION_SERVER_MARGIN_S = 1",
    "__qdb_device_write_state_path = os.environ['QDEVBOT_DEVICE_WRITE_STATE_PATH']",
    "__qdb_device_write_ledger_path = os.environ['QDEVBOT_DEVICE_WRITE_LEDGER_PATH']",
    "__qdb_device_write_lock_path = os.environ['QDEVBOT_DEVICE_WRITE_LOCK_PATH']",
    "__qdb_device_write_kernel_epoch = int(os.environ['QDEVBOT_DEVICE_WRITE_KERNEL_EPOCH'])",
    "__qdb_station_owned_virtual_url = os.environ.get('QDEVBOT_STATION_OWNED_VIRTUAL_STATE_URL')",
    "__qdb_station_owned_virtual_token = os.environ.get('QDEVBOT_STATION_OWNED_VIRTUAL_STATE_TOKEN')",
    "__qdb_station_owned_virtual_bridge = json.loads(os.environ.get('QDEVBOT_STATION_OWNED_VIRTUAL_STATE_BRIDGE', 'null'))",
    // InstrMCP reads this nonce from the environment every time it publishes
    // its frontend attestation, so it stays in the environment.
    "if not re.fullmatch(r'[a-f0-9]{32}', os.environ.get('QDEVBOT_FRONTEND_ATTESTATION_NONCE', '')):",
    "    raise RuntimeError('Control frontend attestation nonce is missing or invalid')",
    `__qdb_station_yaml = ${JSON.stringify(executionPayload.stationYaml)}`,
    `__qdb_station_asset_roots = ${JSON.stringify(executionPayload.stationAssetRoots)}`,
    `__qdb_driver_payloads = ${JSON.stringify(executionPayload.drivers)}`,
    `__qdb_package_payloads = json.loads(${JSON.stringify(JSON.stringify(executionPayload.packages))})`,
    `__qdb_project_path = os.path.realpath(${JSON.stringify(resolve(databasePath, "..", "..", ".."))})`,
    `__qdb_output_roots = tuple(os.path.realpath(path) for path in (${JSON.stringify(dirname(databasePath))}, ${JSON.stringify(join(resolve(databasePath, "..", "..", ".."), "artifacts", basename(dirname(databasePath))))}))`,
    "__qdb_station = None",
    "__qdb_consent_events = []",
    "__qdb_execution_source = None",
    "__qdb_pending_execution_sources = []",
    "__qdb_pending_execution_lock = threading.Lock()",
    "__qdb_phase = 'database-load'",
    `__qdb_launch_interpreter = json.loads(${JSON.stringify(JSON.stringify(launchInterpreter))})`,
    "# Trusts sys.executable as the running interpreter (as before); verifying the loaded process image is out of scope.",
    "def __qdb_verify_launch_interpreter(expected, environment_root):",
    // Python canonicalizes both sides: the recorded path comes from Node, whose
    // spelling can differ from Python's on Windows (8.3 names, mapped drives).
    "    executable = os.path.realpath(sys.executable)",
    "    if os.path.normcase(executable) != os.path.normcase(os.path.realpath(expected['executableRealPath'])):",
    "        raise RuntimeError('Control kernel Python is not the interpreter the launcher chose')",
    "    digest = hashlib.sha256()",
    "    with open(executable, 'rb') as source:",
    "        for chunk in iter(lambda: source.read(1024 * 1024), b''):",
    "            digest.update(chunk)",
    "    if digest.hexdigest() != expected['executableSha256']:",
    "        raise RuntimeError('Control kernel Python is not the interpreter the launcher chose')",
    "    executable_directory = pathlib.Path(sys.executable).parent.resolve(strict=True)",
    "    running_root = (executable_directory.parent if executable_directory.name.lower() in ('bin', 'scripts') else executable_directory).resolve(strict=True)",
    "    if os.path.normcase(str(running_root)) != os.path.normcase(str(pathlib.Path(environment_root).resolve(strict=True))):",
    "        raise RuntimeError('Control kernel Python does not run in the environment its launch context came from')",
    `__qdb_verify_launch_interpreter(__qdb_launch_interpreter, ${JSON.stringify(kernelEnvironmentRoot)})`,
    `__qdb_environment_root = pathlib.Path(${JSON.stringify(kernelEnvironmentRoot)}).resolve(strict=True)`,
    "__qdb_base_environment_root = pathlib.Path(sys.base_prefix).resolve()",
    "__qdb_package_roots = tuple(dict.fromkeys((__qdb_environment_root, __qdb_base_environment_root)))",
    "__qdb_include_base_packages = False",
    "__qdb_environment_marker = __qdb_environment_root / 'pyvenv.cfg'",
    "if __qdb_environment_marker.exists():",
    "    if not __qdb_environment_marker.is_file() or __qdb_environment_marker.is_symlink() or __qdb_environment_marker.stat().st_size > 64 * 1024:",
    "        raise RuntimeError('Control child environment marker is invalid')",
    "    __qdb_marker_values = {key.strip().lower(): value.strip() for key, value in (line.split('=', 1) for line in __qdb_environment_marker.read_text('utf-8', errors='strict').splitlines() if '=' in line)}",
    "    __qdb_marker_home = pathlib.Path(__qdb_marker_values.get('home', '')).resolve()",
    "    __qdb_normal_home = __qdb_marker_home in (__qdb_base_environment_root, __qdb_base_environment_root / 'bin', __qdb_base_environment_root / 'Scripts')",
    "    __qdb_managed_relocatable = __qdb_marker_values.get('relocatable', '').lower() == 'true' and __qdb_environment_root.name == 'venv' and __qdb_base_environment_root.name == 'python' and __qdb_environment_root.parent == __qdb_base_environment_root.parent",
    "    if not __qdb_normal_home and not __qdb_managed_relocatable:",
    "        raise RuntimeError('Control child environment base prefix is invalid')",
    "    if __qdb_marker_values.get('version', __qdb_marker_values.get('version_info', '')) != platform.python_version():",
    "        raise RuntimeError('Control child environment Python version is invalid')",
    "    __qdb_include_base_packages = __qdb_marker_values.get('include-system-site-packages', '').lower() == 'true'",
    "def __qdb_package_locations(root):",
    "    variables = {'base': str(root), 'platbase': str(root), 'installed_base': str(root), 'installed_platbase': str(root)}",
    "    values = [sysconfig.get_path(name, vars=variables) for name in ('purelib', 'platlib')]",
    "    python_directory = 'python' + str(sys.version_info.major) + '.' + str(sys.version_info.minor)",
    "    values.extend((str(root / 'lib' / python_directory / 'site-packages'), str(root / 'lib64' / python_directory / 'site-packages'), str(root / 'Lib' / 'site-packages')))",
    "    return sorted(set(str(pathlib.Path(value).resolve()) for value in values if value and pathlib.Path(value).is_dir()))",
    "__qdb_package_paths = __qdb_package_locations(__qdb_environment_root) + (__qdb_package_locations(__qdb_base_environment_root) if __qdb_include_base_packages else [])",
    "def __qdb_canonical_distribution_name(value):",
    "    return re.sub(r'[-_.]+', '-', value).lower()",
    "__qdb_distribution_layers = []",
    "for __qdb_package_path in __qdb_package_paths:",
    "    __qdb_layer = {}",
    "    for __qdb_distribution in importlib.metadata.distributions(path=[__qdb_package_path]):",
    "        __qdb_raw_name = __qdb_distribution.metadata.get('Name')",
    "        if __qdb_raw_name:",
    "            __qdb_layer.setdefault(__qdb_canonical_distribution_name(__qdb_raw_name), []).append(__qdb_distribution)",
    "    __qdb_distribution_layers.append(__qdb_layer)",
    "def __qdb_get_distribution(name):",
    "    canonical_name = __qdb_canonical_distribution_name(name)",
    "    for layer in __qdb_distribution_layers:",
    "        candidates = layer.get(canonical_name, [])",
    "        if len(candidates) > 1:",
    "            raise RuntimeError('Duplicate installed package metadata in one runtime layer')",
    "        if len(candidates) == 1:",
    "            return candidates[0]",
    "    raise RuntimeError('Installed package distribution is missing')",
    "def __qdb_within(path, root):",
    "    try:",
    "        path.relative_to(root)",
    "        return True",
    "    except ValueError:",
    "        return False",
    "def __qdb_digest(path, limit=128 * 1024 * 1024):",
    "    candidate = pathlib.Path(path)",
    "    resolved = candidate.resolve(strict=True)",
    "    if candidate.is_symlink() or not any(__qdb_within(resolved, root) for root in __qdb_package_roots):",
    "        raise RuntimeError('Installed package file escapes the selected runtime')",
    "    before = resolved.stat()",
    "    if not stat.S_ISREG(before.st_mode) or before.st_size > limit:",
    "        raise RuntimeError('Installed package file is not a bounded regular file')",
    "    digest = hashlib.sha256()",
    "    with open(resolved, 'rb') as source:",
    "        for chunk in iter(lambda: source.read(1024 * 1024), b''):",
    "            digest.update(chunk)",
    "    after = resolved.stat()",
    "    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):",
    "        raise RuntimeError('Installed package file changed during child attestation')",
    "    return digest.hexdigest(), before.st_size, resolved",
    "def __qdb_distribution_file(distribution, filename):",
    "    matches = [item for item in (distribution.files or ()) if item.name == filename and item.parent.name.endswith('.dist-info')]",
    "    if len(matches) != 1:",
    "        raise RuntimeError(f'Installed package has no unique {filename}')",
    "    return matches[0], __qdb_digest(distribution.locate_file(matches[0]))[0]",
    "def __qdb_installed_files(distribution):",
    "    record_entry, record_hash = __qdb_distribution_file(distribution, 'RECORD')",
    "    record_digest, record_size, record_path = __qdb_digest(distribution.locate_file(record_entry), 16 * 1024 * 1024)",
    "    record_bytes = record_path.read_bytes()",
    "    if len(record_bytes) != record_size or hashlib.sha256(record_bytes).hexdigest() != record_digest or record_digest != record_hash:",
    "        raise RuntimeError('Installed package RECORD changed during child attestation')",
    "    try:",
    "        rows = list(csv.reader(io.StringIO(record_bytes.decode('utf-8', errors='strict'))))",
    "    except (UnicodeDecodeError, csv.Error) as exc:",
    "        raise RuntimeError('Installed package RECORD is invalid') from exc",
    "    base = pathlib.Path(distribution.locate_file('')).resolve(strict=True)",
    "    if not any(__qdb_within(base, root) for root in __qdb_package_roots):",
    "        raise RuntimeError('Installed package metadata escapes the selected runtime')",
    "    inventory, record_names, scan_roots, total = {}, set(), set(), 0",
    "    for row in rows:",
    "        if len(row) != 3 or not row[0] or '\\x00' in row[0]:",
    "            raise RuntimeError('Installed package RECORD row is invalid')",
    "        pure = pathlib.PurePosixPath(row[0])",
    "        if pure.is_absolute() or pure.as_posix() in record_names:",
    "            raise RuntimeError('Installed package RECORD path is invalid or duplicated')",
    "        record_names.add(pure.as_posix())",
    "        actual_hex, size, resolved = __qdb_digest(base.joinpath(*pure.parts))",
    "        total += size",
    "        if total > 512 * 1024 * 1024 or (row[2] and (not row[2].isdigit() or int(row[2]) != size)):",
    "            raise RuntimeError('Installed package RECORD size authority is invalid')",
    "        if row[1]:",
    "            try:",
    "                algorithm, encoded = row[1].split('=', 1)",
    "                expected = base64.b64decode(encoded + '=' * (-len(encoded) % 4), altchars=b'-_', validate=True)",
    "            except (ValueError, binascii.Error) as exc:",
    "                raise RuntimeError('Installed package RECORD digest is invalid') from exc",
    "            if algorithm != 'sha256' or len(expected) != 32 or bytes.fromhex(actual_hex) != expected:",
    "                raise RuntimeError('Installed package file does not match RECORD')",
    "        containing = next(((index, root) for index, root in enumerate(__qdb_package_roots) if __qdb_within(resolved, root)), None)",
    "        if containing is None:",
    "            raise RuntimeError('Installed package file escapes the selected runtime')",
    "        containing_index, containing_root = containing",
    "        key = ('environment/' if containing_index == 0 else 'base/') + resolved.relative_to(containing_root).as_posix()",
    "        inventory[key] = [size, actual_hex]",
    "        if len(inventory) > 100000:",
    "            raise RuntimeError('Installed package file inventory is too large')",
    "        if __qdb_within(resolved, base):",
    "            relative = resolved.relative_to(base)",
    "            if relative.parts:",
    "                scan_roots.add(relative.parts[0])",
    "    for root_name in sorted(scan_roots):",
    "        root = base / root_name",
    "        if root.is_symlink():",
    "            raise RuntimeError('Installed package root is symbolic')",
    "        candidates = [root] if root.is_file() else sorted(root.rglob('*')) if root.is_dir() else []",
    "        for candidate in candidates:",
    "            if candidate.is_symlink():",
    "                raise RuntimeError('Installed package file is symbolic')",
    "            if candidate.is_dir():",
    "                continue",
    "            relative_candidate = candidate.relative_to(base)",
    "            if '__pycache__' in relative_candidate.parts or candidate.suffix in ('.pyc', '.pyo'):",
    "                continue",
    "            actual_hex, size, resolved = __qdb_digest(candidate)",
    "            containing = next(((index, allowed) for index, allowed in enumerate(__qdb_package_roots) if __qdb_within(resolved, allowed)), None)",
    "            if containing is None:",
    "                raise RuntimeError('Installed package file escapes the selected runtime')",
    "            containing_index, containing_root = containing",
    "            key = ('environment/' if containing_index == 0 else 'base/') + resolved.relative_to(containing_root).as_posix()",
    "            if key not in inventory:",
    "                total += size",
    "                if total > 512 * 1024 * 1024:",
    "                    raise RuntimeError('Installed package file inventory is too large')",
    "                inventory[key] = [size, actual_hex]",
    "            if len(inventory) > 100000:",
    "                raise RuntimeError('Installed package file inventory is too large')",
    "    if not inventory:",
    "        raise RuntimeError('Installed package file inventory is empty')",
    "    entries = [[path, values[0], values[1]] for path, values in sorted(inventory.items())]",
    "    return hashlib.sha256(json.dumps(entries, separators=(',', ':'), ensure_ascii=True).encode('utf-8')).hexdigest()",
    "def __qdb_attest_package(payload):",
    "    expected_keys = {'authoritySha256', 'importedDriverType', 'distribution', 'version', 'moduleName', 'className', 'moduleRelativePath', 'moduleSourceSha256', 'moduleSourceSize', 'runtimeFingerprintHash', 'pythonExecutableRealPath', 'pythonExecutableSha256', 'packageArtifact'}",
    "    if set(payload) != expected_keys:",
    "        raise RuntimeError('Installed package runtime authority is malformed')",
    "    if not all(isinstance(payload[field], str) and len(payload[field]) == 64 and all(character in '0123456789abcdef' for character in payload[field]) for field in ('authoritySha256', 'moduleSourceSha256', 'runtimeFingerprintHash', 'pythonExecutableSha256')):",
    "        raise RuntimeError('Installed package runtime authority digest is malformed')",
    "    if payload['importedDriverType'] != payload['moduleName'] + '.' + payload['className']:",
    "        raise RuntimeError('Installed package driver type authority is inconsistent')",
    "    distribution = __qdb_get_distribution(payload['distribution'])",
    "    if distribution.version != payload['version']:",
    "        raise RuntimeError('Installed package distribution is missing, ambiguous, or version-drifted')",
    "    _, metadata_hash = __qdb_distribution_file(distribution, 'METADATA')",
    "    _, record_hash = __qdb_distribution_file(distribution, 'RECORD')",
    "    actual_artifact = {'version': distribution.version, 'metadataSha256': metadata_hash, 'recordSha256': record_hash, 'installedFilesSha256': __qdb_installed_files(distribution), 'recordVerified': True, 'editable': False}",
    "    if actual_artifact != payload['packageArtifact']:",
    "        raise RuntimeError('Installed package artifact changed after review')",
    "    base = pathlib.Path(distribution.locate_file('')).resolve(strict=True)",
    "    relative_path = pathlib.PurePosixPath(payload['moduleRelativePath'])",
    "    if relative_path.is_absolute() or any(part in ('', '.', '..') for part in relative_path.parts):",
    "        raise RuntimeError('Installed package module path authority is invalid')",
    "    module_entries = [item for item in (distribution.files or ()) if item.as_posix() == relative_path.as_posix()]",
    "    if len(module_entries) != 1:",
    "        raise RuntimeError('Installed package module is not uniquely owned by the distribution RECORD')",
    "    module_hash, module_size, module_path = __qdb_digest(distribution.locate_file(module_entries[0]))",
    "    if module_hash != payload['moduleSourceSha256'] or module_size != payload['moduleSourceSize']:",
    "        raise RuntimeError('Installed package module changed after review')",
    "    return module_path",
    "def __qdb_write_status(state, phase, exc=None, mcp_endpoint=None):",
    "    payload = {'schemaVersion': 1, 'state': state, 'phase': phase, 'snapshotId': __qdb_snapshot_id, 'binding': __qdb_binding}",
    "    if mcp_endpoint is not None:",
    "        payload['mcpEndpoint'] = mcp_endpoint",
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
    "        __qdb_replace_file(temporary, __qdb_status_path)",
    "    finally:",
    "        if os.path.exists(temporary):",
    "            os.unlink(temporary)",
    // Windows refuses to replace a file another process has open: the Desktop
    // reads the consent and observability files on every poll, and antivirus
    // or the indexer briefly hold new files. Retry that refusal on the same
    // bounded schedule as renameReplaceSync; any other error fails at once.
    "def __qdb_replace_file(source, target, os=os, sys=sys, time=time):",
    "    for attempt in range(25):",
    "        try:",
    "            os.replace(source, target)",
    "            return",
    "        except PermissionError:",
    "            if sys.platform != 'win32' or attempt >= 24:",
    "                raise",
    "            time.sleep(min(0.01 * 2 ** attempt, 0.2))",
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
    "def __qdb_device_write_source():",
    "    frames = inspect.stack(context=0)",
    "    try:",
    "        for frame_info in frames:",
    "            frame = frame_info.frame",
    "            module_name = str(frame.f_globals.get('__name__', '')).lower()",
    "            filename = str(frame_info.filename).lower()",
    "            local_self = frame.f_locals.get('self')",
    "            self_type = str(local_self.__class__.__name__).lower() if local_self is not None else ''",
    "            if 'measureit' in module_name or 'measureit' in filename or 'sweep' in self_type:",
    "                return 'measureit-thread'",
    "            if 'notebookexecutecode' in self_type:",
    "                return 'instrmcp-execute-code'",
    "    finally:",
    "        del frames",
    "    if __qdb_execution_source in ('instrmcp-active-cell', 'instrmcp-execute-code'):",
    "        return __qdb_execution_source",
    "    return 'human-jupyter'",
    "def __qdb_read_device_write_state():",
    "    with open(__qdb_device_write_state_path, 'r', encoding='utf-8') as handle:",
    "        state = json.load(handle)",
    "    if state.get('schemaVersion') != 1 or not isinstance(state.get('epoch'), int) or not isinstance(state.get('writesRevoked'), bool) or not isinstance(state.get('normalWritesAuthorized'), bool):",
    "        raise RuntimeError('Device-write broker state is malformed; hardware writes are fenced')",
    "    return state",
    "def __qdb_normal_write_authority_failure(state):",
    "    if state['writesRevoked']:",
    "        operation_id = state.get('operationId')",
    "        owner = f' by safety operation {operation_id}' if isinstance(operation_id, str) and operation_id else ' by an unidentified safety operation'",
    "        return f\"Normal device writes are revoked or fenced{owner} in epoch {state['epoch']}.\"",
    "    if not state['normalWritesAuthorized']:",
    "        return f\"Normal device writes are unauthorized because no fresh attested control frontend owns epoch {state['epoch']}.\"",
    "    return f\"Normal device writes are stale or fenced in epoch {state['epoch']}.\"",
    "def __qdb_append_device_write(kind, source, state, detail=None):",
    "    record = {'recordId': secrets.token_hex(16), 'occurredAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z'), 'kind': kind, 'channel': 'normal', 'source': source, 'epoch': state['epoch']}",
    "    if state.get('operationId'):",
    "        record['operationId'] = state['operationId']",
    "    if detail:",
    "        record['detail'] = str(detail)[:4000]",
    "    encoded = (json.dumps(record, separators=(',', ':'), sort_keys=True) + '\\n').encode('utf-8')",
    "    descriptor = os.open(__qdb_device_write_ledger_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)",
    "    try:",
    "        os.write(descriptor, encoded)",
    "    finally:",
    "        os.close(descriptor)",
    "def __qdb_fsync_parent(path):",
    "    if os.name == 'nt':",
    "        return",
    "    descriptor = os.open(os.path.dirname(path), os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))",
    "    try:",
    "        os.fsync(descriptor)",
    "    finally:",
    "        os.close(descriptor)",
    "def __qdb_read_device_write_lock_owner():",
    "    try:",
    "        before = os.lstat(__qdb_device_write_lock_path)",
    "        if not stat.S_ISREG(before.st_mode) or stat.S_ISLNK(before.st_mode):",
    "            return None",
    "        descriptor = os.open(__qdb_device_write_lock_path, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))",
    "        try:",
    "            opened = os.fstat(descriptor)",
    "            if opened.st_dev != before.st_dev or opened.st_ino != before.st_ino:",
    "                return None",
    "            with os.fdopen(descriptor, 'r', encoding='utf-8', closefd=False) as handle:",
    "                owner = json.load(handle)",
    "            after = os.fstat(descriptor)",
    "            if after.st_size != opened.st_size or after.st_mtime_ns != opened.st_mtime_ns:",
    "                return None",
    "        finally:",
    "            os.close(descriptor)",
    "        if set(owner) != {'schemaVersion', 'token', 'ownerPid', 'operationId', 'acquiredAt'} or owner.get('schemaVersion') != 1 or not isinstance(owner.get('token'), str) or not isinstance(owner.get('ownerPid'), int) or owner['ownerPid'] < 1 or not isinstance(owner.get('operationId'), str) or not owner['operationId'] or not isinstance(owner.get('acquiredAt'), str):",
    "            return None",
    "        return owner",
    "    except (FileNotFoundError, OSError, ValueError, TypeError, json.JSONDecodeError):",
    "        return None",
    "def __qdb_acquire_device_write_lock(source):",
    "    deadline = time.monotonic() + 30",
    "    token = secrets.token_hex(18)",
    "    owner = {'schemaVersion': 1, 'token': token, 'ownerPid': os.getpid(), 'operationId': 'qcodes-set:' + source, 'acquiredAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')}",
    "    encoded = (json.dumps(owner, separators=(',', ':'), sort_keys=True) + '\\n').encode('utf-8')",
    "    candidate = f'{__qdb_device_write_lock_path}.{os.getpid()}.{token}.candidate'",
    "    while True:",
    "        try:",
    "            descriptor = os.open(candidate, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)",
    "            try:",
    "                offset = 0",
    "                while offset < len(encoded):",
    "                    offset += os.write(descriptor, encoded[offset:])",
    "                os.fsync(descriptor)",
    "            finally:",
    "                os.close(descriptor)",
    "            try:",
    "                os.link(candidate, __qdb_device_write_lock_path)",
    "            finally:",
    "                os.unlink(candidate)",
    "            __qdb_fsync_parent(__qdb_device_write_lock_path)",
    "            return token",
    "        except FileExistsError:",
    "            try:",
    "                if os.path.exists(candidate):",
    "                    os.unlink(candidate)",
    "            except OSError:",
    "                pass",
    "            if time.monotonic() >= deadline:",
    "                raise RuntimeError('Device-write epoch lock timed out; hardware write rejected')",
    "            time.sleep(0.01)",
    "def __qdb_release_device_write_lock(token):",
    "    owner = __qdb_read_device_write_lock_owner()",
    "    if owner is None or owner.get('token') != token or owner.get('ownerPid') != os.getpid():",
    "        raise RuntimeError('Device-write epoch lock ownership changed; hardware state is uncertain')",
    "    os.unlink(__qdb_device_write_lock_path)",
    "    __qdb_fsync_parent(__qdb_device_write_lock_path)",
    "def __qdb_guard_parameter(parameter):",
    "    original = getattr(parameter, 'set', None)",
    "    if original is None or getattr(original, '__qdevbot_device_write_guard__', False):",
    "        return",
    "    @functools.wraps(original)",
    "    def guarded(value, **kwargs):",
    "        source = __qdb_device_write_source()",
    "        lock_token = __qdb_acquire_device_write_lock(source)",
    "        try:",
    "            state = __qdb_read_device_write_state()",
    "            if not state['normalWritesAuthorized'] or state['writesRevoked'] or state['epoch'] != __qdb_device_write_kernel_epoch:",
    "                authority_failure = __qdb_normal_write_authority_failure(state)",
    "                __qdb_append_device_write('normal-write-rejected', source, state, authority_failure)",
    "                raise RuntimeError(authority_failure)",
    "            try:",
    "                result = original(value, **kwargs)",
    "            except BaseException as exc:",
    "                raise",
    "            __qdb_append_device_write('normal-write-accepted', source, state)",
    "            return result",
    "        finally:",
    "            __qdb_release_device_write_lock(lock_token)",
    "    guarded.__qdevbot_device_write_guard__ = True",
    "    parameter.set = guarded",
    "def _qdb_virtual_state_request(method, instrument, parameter, value=None):",
    "    if not __qdb_station_owned_virtual_url or not __qdb_station_owned_virtual_token:",
    "        raise RuntimeError('Station-owned virtual-state endpoint is unavailable')",
    "    path = '/v1/parameter/' + urllib.parse.quote(instrument, safe='') + '/' + urllib.parse.quote(parameter, safe='')",
    "    payload = None if method == 'GET' else json.dumps({'value': value}, separators=(',', ':')).encode('utf-8')",
    "    request = urllib.request.Request(__qdb_station_owned_virtual_url + path, data=payload, method=method, headers={'Authorization': 'Bearer ' + __qdb_station_owned_virtual_token, 'Content-Type': 'application/json'})",
    "    try:",
    "        with urllib.request.urlopen(request, timeout=5) as response:",
    "            result = json.loads(response.read().decode('utf-8'))",
    "    except urllib.error.HTTPError as exc:",
    "        try: detail = json.loads(exc.read().decode('utf-8')).get('error', str(exc))",
    "        except Exception: detail = str(exc)",
    "        raise RuntimeError('Station-owned virtual-state request failed: ' + str(detail)) from exc",
    "    if not isinstance(result, dict) or 'value' not in result:",
    "        raise RuntimeError('Station-owned virtual-state response is malformed')",
    "    return result['value']",
    "class __qdb_virtual_state_values(dict):",
    "    def __init__(self, values, instrument, parameters):",
    "        super().__init__(values)",
    "        self.__qdb_instrument = instrument",
    "        self.__qdb_parameters = frozenset(parameters)",
    "    def __getitem__(self, key):",
    "        if key in self.__qdb_parameters:",
    "            value = _qdb_virtual_state_request('GET', self.__qdb_instrument, key)",
    "            dict.__setitem__(self, key, value)",
    "            return value",
    "        return dict.__getitem__(self, key)",
    "    def get(self, key, default=None):",
    "        if key in self.__qdb_parameters:",
    "            return self[key]",
    "        return dict.get(self, key, default)",
    "    def __setitem__(self, key, value):",
    "        if key in self.__qdb_parameters:",
    "            value = _qdb_virtual_state_request('POST', self.__qdb_instrument, key, value)",
    "        dict.__setitem__(self, key, value)",
    "def __qdb_install_station_owned_virtual_bridge():",
    "    bridge = __qdb_station_owned_virtual_bridge",
    "    if bridge is None:",
    "        return",
    "    if not isinstance(bridge, dict) or set(bridge) != {'schemaVersion', 'parameters'} or bridge.get('schemaVersion') != 'qdevbot.station-owned-virtual-state/1' or not isinstance(bridge.get('parameters'), list) or not bridge['parameters']:",
    "        raise RuntimeError('Station-owned virtual-state bridge is malformed')",
    "    grouped = {}",
    "    for item in bridge['parameters']:",
    "        if not isinstance(item, dict) or set(item) != {'instrument', 'parameter', 'initialValue', 'safeValue', 'allowedValues'}:",
    "            raise RuntimeError('Station-owned virtual parameter is malformed')",
    "        instrument_name, parameter_name = item.get('instrument'), item.get('parameter')",
    "        if not isinstance(instrument_name, str) or not isinstance(parameter_name, str):",
    "            raise RuntimeError('Station-owned virtual parameter identity is malformed')",
    "        instrument = __qdb_station.components.get(instrument_name)",
    "        if instrument is None or parameter_name not in getattr(instrument, 'parameters', {}):",
    "            raise RuntimeError('Station-owned virtual parameter is missing from the frozen Station')",
    "        grouped.setdefault(instrument_name, set()).add(parameter_name)",
    "    for instrument_name, parameter_names in grouped.items():",
    "        instrument = __qdb_station.components[instrument_name]",
    "        values = getattr(instrument, '_param_values', None)",
    "        if not isinstance(values, dict):",
    "            raise RuntimeError('Station-owned virtual-state bridge requires a driver-owned parameter value mapping')",
    "        instrument._param_values = __qdb_virtual_state_values(values, instrument_name, parameter_names)",
    "def __qdb_write_consent_event(event, os=os, json=json, secrets=secrets, __qdb_replace_file=__qdb_replace_file):",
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
    "        __qdb_replace_file(temporary, __qdb_consent_path)",
    "    finally:",
    "        if os.path.exists(temporary):",
    "            os.unlink(temporary)",
    "def __qdb_hash_output(relative_path, output_id, os=os, stat=stat, hashlib=hashlib):",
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
    // Measurement code may publish from MeasureIt or other worker threads.
    // One publish at a time, so a replace that Windows makes retry cannot
    // land mid-way through another. A call takes its sequence number when it
    // is made; the lock does not hand out turns in call order, so a call
    // that gets the lock after a later call has already published skips
    // its write, and the file always holds the newest snapshot.
    "__qdb_observability_lock = threading.Lock()",
    "__qdb_observability_sequence = itertools.count(1)",
    "__qdb_observability_published = [0]",
    "def qdevbot_publish_observability(payload, os=os, json=json, secrets=secrets, datetime=datetime, timezone=timezone, __qdb_replace_file=__qdb_replace_file, __qdb_observability_lock=__qdb_observability_lock, __qdb_observability_sequence=__qdb_observability_sequence, __qdb_observability_published=__qdb_observability_published):",
    "    sequence = next(__qdb_observability_sequence)",
    "    with __qdb_observability_lock:",
    "        if sequence < __qdb_observability_published[0]:",
    "            measurements, outputs = __qdb_validate_observability(payload)",
    "            return {'superseded': True, 'measurements': len(measurements), 'outputs': len(outputs)}",
    "        result = __qdb_publish_observability_locked(payload, os, json, secrets, datetime, timezone, __qdb_replace_file)",
    "        __qdb_observability_published[0] = sequence",
    "        return result",
    "def __qdb_publish_observability_locked(payload, os, json, secrets, datetime, timezone, __qdb_replace_file):",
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
    "        __qdb_replace_file(temporary, __qdb_observability_path)",
    "    finally:",
    "        if os.path.exists(temporary):",
    "            os.unlink(temporary)",
    "    return {'updatedAt': envelope['updatedAt'], 'measurements': len(measurements), 'outputs': len(outputs)}",
    "__qdb_write_status('starting', __qdb_phase)",
    "try:",
    "    if os.environ.get('INSTRMCP_CONSENT_BYPASS') == '1':",
    "        raise RuntimeError('InstrMCP consent bypass is forbidden in QDevBot Desktop')",
    "    __qdb_ip = get_ipython()",
    "    if __qdb_ip is None:",
    "        raise RuntimeError('Control startup requires an IPython kernel')",
    "    for __qdb_package in __qdb_package_payloads:",
    "        if __qdb_package['moduleName'] in sys.modules:",
    "            raise RuntimeError(f\"Installed package module loaded before attestation: {__qdb_package['moduleName']}\")",
    "    __qdb_preimport_package_paths = [__qdb_attest_package(payload) for payload in __qdb_package_payloads]",
    "    from qcodes import Station",
    "    from qcodes.dataset.sqlite.database import initialise_or_create_database_at",
    `    __qdb_database_path = ${JSON.stringify(databasePath)}`,
    "    initialise_or_create_database_at(__qdb_database_path)",
    "    __qdb_ip.user_ns['qdevbot_database_path'] = __qdb_database_path",
    "    __qdb_ip.user_ns['qdevbot_publish_observability'] = qdevbot_publish_observability",
    "    __qdb_ip.user_ns['qdevbot_observability_schema'] = " + JSON.stringify(RUNTIME_OBSERVABILITY_SCHEMA),
    "    __qdb_phase = 'station-load'",
    "    __qdb_write_status('starting', __qdb_phase)",
    "    for __qdb_package, __qdb_package_path in zip(__qdb_package_payloads, __qdb_preimport_package_paths):",
    "        if __qdb_attest_package(__qdb_package) != __qdb_package_path:",
    "            raise RuntimeError(f\"Installed package changed before import: {__qdb_package['moduleName']}\")",
    "        __qdb_module = importlib.import_module(__qdb_package['moduleName'])",
    "        if pathlib.Path(__qdb_module.__file__).resolve(strict=True) != __qdb_package_path:",
    "            raise RuntimeError(f\"Imported package module does not match authority: {__qdb_package['moduleName']}\")",
    "        __qdb_candidate = getattr(__qdb_module, __qdb_package['className'], None)",
    "        from qcodes.instrument import Instrument as __qdb_Instrument",
    "        if not isinstance(__qdb_candidate, type) or not issubclass(__qdb_candidate, __qdb_Instrument):",
    "            raise RuntimeError(f\"Installed package class is not a QCoDeS Instrument: {__qdb_package['className']}\")",
    "        if __qdb_attest_package(__qdb_package) != __qdb_package_path:",
    "            raise RuntimeError(f\"Installed package changed while it was imported: {__qdb_package['moduleName']}\")",
    "    if __qdb_package_payloads:",
    "        del __qdb_package, __qdb_package_path, __qdb_module, __qdb_candidate, __qdb_Instrument",
    "    del __qdb_preimport_package_paths",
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
    "    def __qdb_attest_station_assets(value):",
    "        roots = tuple(pathlib.Path(path).resolve() for path in __qdb_station_asset_roots)",
    "        found = {}",
    "        def digest_asset(path):",
    "            candidate = pathlib.Path(path)",
    "            resolved = candidate.resolve(strict=True)",
    "            if candidate.is_symlink(): raise RuntimeError('Frozen Station data is symbolic')",
    "            before = resolved.stat()",
    "            if not stat.S_ISREG(before.st_mode) or before.st_size > 128 * 1024 * 1024: raise RuntimeError('Frozen Station data is not a bounded regular file')",
    "            digest = hashlib.sha256()",
    "            with open(resolved, 'rb') as source:",
    "                for chunk in iter(lambda: source.read(1024 * 1024), b''): digest.update(chunk)",
    "            after = resolved.stat()",
    "            if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns): raise RuntimeError('Frozen Station data changed during attestation')",
    "            return digest.hexdigest(), resolved",
    "        def walk(candidate):",
    "            if isinstance(candidate, dict):",
    "                for child in candidate.values(): walk(child)",
    "            elif isinstance(candidate, (list, tuple)):",
    "                for child in candidate: walk(child)",
    "            elif isinstance(candidate, str) and os.path.isabs(candidate):",
    "                path = pathlib.Path(candidate)",
    "                try: resolved = path.resolve(strict=True)",
    "                except (FileNotFoundError, OSError): return",
    "                containing = next((root for root in roots if __qdb_within(resolved, root)), None)",
    "                if containing is None: return",
    "                relative_path = resolved.relative_to(containing)",
    "                if len(relative_path.parts) != 2 or len(relative_path.parts[0]) != 64 or any(character not in '0123456789abcdef' for character in relative_path.parts[0]):",
    "                    raise RuntimeError('Frozen Station data path is malformed')",
    "                actual_hash, actual_path = digest_asset(resolved)",
    "                if actual_hash != relative_path.parts[0] or actual_path != resolved:",
    "                    raise RuntimeError('Frozen Station data changed after import')",
    "                found[str(resolved)] = actual_hash",
    "        walk(value)",
    "        return found",
    "    __qdb_station = Station()",
    "    __qdb_station.load_config(__qdb_station_yaml)",
    "    __qdb_station_assets = __qdb_attest_station_assets(__qdb_station.config)",
    "    __qdb_station.load_all_instruments()",
    "    if __qdb_attest_station_assets(__qdb_station.config) != __qdb_station_assets:",
    "        raise RuntimeError('Frozen Station data changed while instruments were loaded')",
    "    del __qdb_station_assets",
    "    __qdb_install_station_owned_virtual_bridge()",
    "    __qdb_ip.user_ns['station'] = __qdb_station",
    "    for __qdb_name, __qdb_instrument in __qdb_station.components.items():",
    "        __qdb_ip.user_ns[__qdb_name] = __qdb_instrument",
    "        for __qdb_parameter in tuple(getattr(__qdb_instrument, 'parameters', {}).values()):",
    "            __qdb_guard_parameter(__qdb_parameter)",
    "    if __qdb_station.components:",
    "        del __qdb_name, __qdb_instrument",
    "    __qdb_ip.user_ns['qdevbot_binding'] = __qdb_binding",
    "    __qdb_phase = 'extension-load'",
    "    __qdb_write_status('starting', __qdb_phase)",
    "    __qdb_active_cell_bridge = importlib.import_module('instrmcp.servers.jupyter_qcodes.active_cell_bridge')",
    "    __qdb_original_wrap_snapshot_with_metadata = __qdb_active_cell_bridge._wrap_snapshot_with_metadata",
    "    def __qdb_wrap_snapshot_with_metadata(snapshot, stale, source, age_ms, stale_reason=None):",
    "        wrapped = __qdb_original_wrap_snapshot_with_metadata(snapshot, stale, source, age_ms, stale_reason)",
    "        received_at = getattr(__qdb_active_cell_bridge, '_LAST_TS', None)",
    "        if isinstance(wrapped, dict) and isinstance(received_at, (int, float)) and not isinstance(received_at, bool) and math.isfinite(received_at) and received_at > 0:",
    "            wrapped = {**wrapped, 'qdevbot_frontend_ts_ms': wrapped.get('ts_ms'), 'ts_ms': int(received_at * 1000)}",
    "        return wrapped",
    "    __qdb_active_cell_bridge._wrap_snapshot_with_metadata = __qdb_wrap_snapshot_with_metadata",
    "    __qdb_notebook_tools_module = importlib.import_module('instrmcp.servers.jupyter_qcodes.core.notebook_tools')",
    "    __qdb_notebook_tools_class = __qdb_notebook_tools_module.NotebookToolRegistrar",
    "    __qdb_original_to_detailed_editing_cell = __qdb_notebook_tools_class._to_detailed_editing_cell",
    "    def __qdb_to_detailed_editing_cell(self, result):",
    "        detailed = __qdb_original_to_detailed_editing_cell(self, result)",
    "        notebook_path = result.get('notebook_path') if isinstance(result, dict) else None",
    // InstrMCP versions may rename or preserve the bridge projection's ts_ms before registrar filtering.
    "        snapshot_received_at_ms = None",
    "        cell_content = None",
    "        is_stale = None",
    "        if isinstance(result, dict):",
    "            snapshot_received_at_ms = result.get('timestamp_ms')",
    "            if not isinstance(snapshot_received_at_ms, int) or isinstance(snapshot_received_at_ms, bool):",
    "                snapshot_received_at_ms = result.get('ts_ms')",
    "            cell_content = result.get('cell_content')",
    "            if not isinstance(cell_content, str):",
    "                cell_content = result.get('text')",
    "            is_stale = result.get('is_stale')",
    "            if not isinstance(is_stale, bool):",
    "                is_stale = result.get('stale')",
    "        if isinstance(detailed, dict) and isinstance(notebook_path, str):",
    "            detailed = {**detailed, 'notebook_path': notebook_path}",
    "        if isinstance(detailed, dict) and isinstance(cell_content, str):",
    "            detailed = {**detailed, 'cell_content': cell_content}",
    "        if isinstance(detailed, dict) and isinstance(is_stale, bool):",
    "            detailed = {**detailed, 'is_stale': is_stale}",
    "        if isinstance(detailed, dict) and isinstance(snapshot_received_at_ms, int) and not isinstance(snapshot_received_at_ms, bool):",
    "            detailed = {**detailed, 'frontend_snapshot_received_at_ms': snapshot_received_at_ms}",
    "        return detailed",
    "    __qdb_notebook_tools_class._to_detailed_editing_cell = __qdb_to_detailed_editing_cell",
    `    __qdb_ip.run_line_magic('load_ext', ${JSON.stringify(INSTRMCP_EXTENSION_MODULE)})`,
    `    __qdb_extension = importlib.import_module(${JSON.stringify(INSTRMCP_EXTENSION_MODULE)})`,
    "    def __qdb_queue_execution_source(source, code=None):",
    "        token = secrets.token_hex(16)",
    "        code_sha256 = hashlib.sha256(code.encode('utf-8')).hexdigest() if isinstance(code, str) else None",
    "        with __qdb_pending_execution_lock:",
    "            __qdb_pending_execution_sources.append({'token': token, 'source': source, 'codeSha256': code_sha256, 'expiresAt': time.monotonic() + 10})",
    "        return token",
    "    def __qdb_cancel_execution_source(token):",
    "        with __qdb_pending_execution_lock:",
    "            __qdb_pending_execution_sources[:] = [item for item in __qdb_pending_execution_sources if item['token'] != token]",
    "    __qdb_original_execute_active_cell = __qdb_active_cell_bridge.execute_active_cell",
    "    def __qdb_execute_active_cell(*args, **kwargs):",
    "        snapshot = getattr(__qdb_active_cell_bridge, '_LAST_SNAPSHOT', None)",
    "        code = snapshot.get('text') if isinstance(snapshot, dict) and isinstance(snapshot.get('text'), str) else None",
    "        token = __qdb_queue_execution_source('instrmcp-active-cell', code)",
    "        try:",
    "            return __qdb_original_execute_active_cell(*args, **kwargs)",
    "        except BaseException:",
    "            __qdb_cancel_execution_source(token)",
    "            raise",
    "    __qdb_notebook_unsafe_module = importlib.import_module('instrmcp.servers.jupyter_qcodes.backend.notebook_unsafe')",
    "    __qdb_notebook_unsafe_class = __qdb_notebook_unsafe_module.NotebookUnsafeBackend",
    "    __qdb_original_exec_via_kernel_client = __qdb_notebook_unsafe_class._exec_via_kernel_client",
    "    def __qdb_exec_via_kernel_client(self, code, timeout):",
    "        token = __qdb_queue_execution_source('instrmcp-execute-code', code)",
    "        try:",
    "            return __qdb_original_exec_via_kernel_client(self, code, timeout)",
    "        finally:",
    "            __qdb_cancel_execution_source(token)",
    "    def __qdb_pre_run_cell(info):",
    "        global __qdb_execution_source",
    "        raw_cell = getattr(info, 'raw_cell', '')",
    "        code_sha256 = hashlib.sha256(raw_cell.encode('utf-8')).hexdigest() if isinstance(raw_cell, str) else None",
    "        now = time.monotonic()",
    "        claimed = None",
    "        with __qdb_pending_execution_lock:",
    "            __qdb_pending_execution_sources[:] = [item for item in __qdb_pending_execution_sources if item['expiresAt'] >= now]",
    "            for item in __qdb_pending_execution_sources:",
    "                if item['codeSha256'] is not None and item['codeSha256'] == code_sha256:",
    "                    claimed = item",
    "                    break",
    "            if claimed is None:",
    "                claimed = next((item for item in __qdb_pending_execution_sources if item['codeSha256'] is None), None)",
    "            if claimed is not None:",
    "                __qdb_pending_execution_sources.remove(claimed)",
    "        __qdb_execution_source = claimed['source'] if claimed is not None else None",
    "    def __qdb_post_run_cell(_result):",
    "        global __qdb_execution_source",
    "        __qdb_execution_source = None",
    "    __qdb_active_cell_bridge.execute_active_cell = __qdb_execute_active_cell",
    "    __qdb_notebook_unsafe_class._exec_via_kernel_client = __qdb_exec_via_kernel_client",
    "    __qdb_ip.events.register('pre_run_cell', __qdb_pre_run_cell)",
    "    __qdb_ip.events.register('post_run_cell', __qdb_post_run_cell)",
    "    __qdb_consent_module = importlib.import_module('instrmcp.servers.jupyter_qcodes.security.consent')",
    "    __qdb_consent_class = __qdb_consent_module.ConsentManager",
    "    __qdb_original_request_consent = __qdb_consent_class.request_consent",
    "    def __qdb_retrieve_consent_outcome(task):",
    "        if not task.cancelled():",
    "            task.exception()",
    "    async def __qdb_request_consent(self, operation, tool_name, author, details):",
    "        started = time.monotonic()",
    "        approval_id = secrets.token_hex(16)",
    "        normalized_operation = str(operation)[:128]",
    "        normalized_tool_name = str(tool_name)[:200]",
    "        details_sha256 = hashlib.sha256(json.dumps(details, default=str, separators=(',', ':'), sort_keys=True).encode('utf-8')).hexdigest()",
    "        action_id = hashlib.sha256((normalized_operation + '\\0' + normalized_tool_name + '\\0' + details_sha256).encode('utf-8')).hexdigest()",
    "        occurred_at = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')",
    "        __qdb_write_consent_event({'eventId': approval_id + ':pending', 'approvalId': approval_id, 'actionId': action_id, 'phase': 'pending', 'operation': normalized_operation, 'toolName': normalized_tool_name, 'detailsSha256': details_sha256, 'occurredAt': occurred_at})",
    // Every wait for a human decision ends no later than the bound after it
    // started. InstrMCP's own timeout normally fires a second earlier and
    // closes its consent Comm. The bound itself does not wait for the
    // consent wait to honour cancellation: at the deadline the request is
    // declined, and an answer that arrives later is discarded. InstrMCP's
    // tools run the action only after an approval, so nothing runs.
    "        bound = __QDB_CONSENT_DECISION_TIMEOUT_S",
    "        server_bound = max(bound - __QDB_CONSENT_DECISION_SERVER_MARGIN_S, 0)",
    "        if getattr(self, 'timeout_seconds', None) is None or self.timeout_seconds > server_bound:",
    "            self.timeout_seconds = server_bound",
    "        def resolve(decision):",
    "            __qdb_write_consent_event({'eventId': approval_id + ':resolved', 'approvalId': approval_id, 'actionId': action_id, 'phase': 'resolved', 'decision': decision, 'occurredAt': datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')})",
    "        expired = {'approved': False, 'always_allow': False, 'reason': f'Consent was not answered within {bound:g} s; the JupyterLab consent dialog may be hidden behind another dialog, or the control notebook page was closed. The action did not run.'}",
    "        waiting = asyncio.ensure_future(__qdb_original_request_consent(self, operation, tool_name, author, details))",
    "        waiting.add_done_callback(__qdb_retrieve_consent_outcome)",
    "        try:",
    "            done, _pending = await asyncio.wait({waiting}, timeout=max(bound - (time.monotonic() - started), 0))",
    "        except BaseException:",
    "            waiting.cancel()",
    "            resolve('denied')",
    "            raise",
    "        if not done:",
    "            waiting.cancel()",
    "            resolve('expired')",
    "            return expired",
    "        try:",
    "            result = waiting.result()",
    "        except (TimeoutError, asyncio.TimeoutError):",
    "            resolve('expired')",
    "            return expired",
    "        except BaseException:",
    "            resolve('denied')",
    "            raise",
    "        resolve('always-allowed-session' if result.get('approved') and result.get('always_allow') else ('allowed' if result.get('approved') else 'denied'))",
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
    // Port 0 lets the OS choose a free loopback port; the actual port is read
    // back from InstrMCP below. InstrMCP announces server_ready itself.
    "    __qdb_mcp_host = '127.0.0.1'",
    "    __qdb_mcp_port = int(os.environ['QDEVBOT_MCP_PORT'])",
    "    __qdb_start_parameters = inspect.signature(__qdb_extension._do_start_server).parameters",
    "    if 'host' in __qdb_start_parameters and 'port' in __qdb_start_parameters:",
    "        __qdb_extension._do_start_server(announce=False, host=__qdb_mcp_host, port=__qdb_mcp_port)",
    "    else:",
    "        __qdb_server_class = __qdb_extension.JupyterMCPServer",
    "        __qdb_server_parameters = inspect.signature(__qdb_server_class).parameters",
    "        if 'host' not in __qdb_server_parameters or 'port' not in __qdb_server_parameters:",
    "            raise RuntimeError('Installed InstrMCP cannot bind the requested loopback endpoint')",
    "        def __qdb_server_factory(*args, **kwargs):",
    "            kwargs['host'] = __qdb_mcp_host",
    "            kwargs['port'] = __qdb_mcp_port",
    "            return __qdb_server_class(*args, **kwargs)",
    "        __qdb_extension.JupyterMCPServer = __qdb_server_factory",
    "        try:",
    "            __qdb_extension._do_start_server(announce=False)",
    "        finally:",
    "            __qdb_extension.JupyterMCPServer = __qdb_server_class",
    "    __qdb_config = __qdb_extension._get_current_config()",
    "    if not __qdb_config.get('server_running') or __qdb_config.get('mode') != 'unsafe' or __qdb_config.get('dangerous'):",
    "        raise RuntimeError(f'InstrMCP reported an unsafe startup configuration: {__qdb_config!r}')",
    "    if 'measureit' not in __qdb_config.get('enabled_options', ()) or 'database' not in __qdb_config.get('enabled_options', ()):",
    "        raise RuntimeError(f'InstrMCP required options are missing: {__qdb_config!r}')",
    "    if 'dynamictool' in __qdb_config.get('enabled_options', ()):",
    "        raise RuntimeError('InstrMCP dynamictool option is forbidden')",
    "    __qdb_mcp_host, __qdb_mcp_port = __qdb_config.get('host'), __qdb_config.get('port')",
    "    if __qdb_mcp_host != '127.0.0.1' or isinstance(__qdb_mcp_port, bool) or not isinstance(__qdb_mcp_port, int) or not 1 <= __qdb_mcp_port <= 65535:",
    "        raise RuntimeError(f'InstrMCP reported an invalid loopback endpoint: {__qdb_config!r}')",
    "    __qdb_mcp_endpoint = f'http://127.0.0.1:{__qdb_mcp_port}/mcp'",
    "    __qdb_write_status('ready', 'complete', mcp_endpoint=__qdb_mcp_endpoint)",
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
  const startupPath = join(directory, "qdevbot_startup.py");
  writeFileSync(startupPath, startup, { encoding: "utf8", mode: 0o600 });
  applyPrivateMode(startupPath, 0o600);
  return createHash("sha256").update(startup).digest("hex");
}

/** Real project-scoped JupyterLab, kernel, and InstrMCP runtime. */
export class LocalDesktopRuntimeDriver implements DesktopRuntimeDriver {
  private readonly identityQueryConsentSecret = randomBytes(32);
  private readonly pythonPath: string;
  private readonly runtimeRoot: string;
  private readonly runtimeRootValidationError: string | null;
  private readonly parentOrigin?: string;
  private readonly requestedMcpPort: number;
  private readonly startTimeoutMs: number;
  private readonly stationSnapshotExecutionAuthorizationVerifier?: LocalDesktopRuntimeDriverOptions["stationSnapshotExecutionAuthorizationVerifier"];
  private readonly resolveControlPythonPath?: LocalDesktopRuntimeDriverOptions["resolveControlPythonPath"];
  private readonly instrMcpClient?: DesktopInstrMcpClient;
  private readonly stationSafetyProviderRegistry: DesktopStationSafetyProviderRegistry;
  private readonly ownsStationSafetyProviderRegistry: boolean;
  private readonly configDirectory: string | null;
  private readonly allowHeadlessSafetyProviderOnlyControl: boolean;
  private readonly testSafetyProviderPhaseTimeoutMs: number | null;
  private projectPath: string | null = null;
  private runtimePath: string | null = null;
  private startingServer: { requestedProjectPath?: string } | null = null;
  private child: ChildProcess | null = null;
  private baseUrl: string | null = null;
  private token: string | null = null;
  private readonly sessions = new Map<string, string>();
  private readonly stoppedKernels = new Set<string>();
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
    frontendMode?: "attested" | "safety-only";
    /** The broker epoch whose normal writes were suspended because this launch's consent page detached. */
    writesSuspendedForDetachedFrontendEpoch?: number;
    mcpEndpoint?: string;
    stationHealth?: DesktopStationHealth;
  } | null = null;
  private readonly simulatedProviders = new Map<string, SimulatedStationProviderService>();
  private readonly stationOwnedVirtualStateHost: DesktopStationOwnedVirtualStateHost | null;
  private runtimeDependencies: string[] | null = null;
  // One driver can launch more than one interpreter: analysis kernels use the
  // selected Python, while a frozen Station may control through the Python it
  // was reviewed on. Probe results are therefore kept per interpreter.
  private readonly kernelRuntimes = new Map<string, KernelRuntime>();
  private readonly validatedEnvironmentRoots = new Map<string, string>();
  private deviceWriteBroker: DesktopDeviceWriteBroker | null;

  constructor(options: LocalDesktopRuntimeDriverOptions = {}) {
    this.pythonPath = options.pythonPath ?? defaultDesktopPython();
    this.runtimeRoot = options.runtimeRoot ?? join(qdevbotHome(), "runtime", "desktop");
    try {
      assertRuntimeRootOutsideGlobalWorkspace(this.runtimeRoot);
      this.runtimeRootValidationError = null;
    } catch (error) {
      this.runtimeRootValidationError = error instanceof Error ? error.message : String(error);
    }
    this.parentOrigin = normalizeParentOrigin(options.parentOrigin);
    this.requestedMcpPort = options.mcpPort ?? 0;
    if (
      !Number.isInteger(this.requestedMcpPort)
      || this.requestedMcpPort < 0
      || this.requestedMcpPort > 65_535
    ) {
      throw new Error("The InstrMCP listener port must be an integer from 0 to 65535; use 0 for automatic selection.");
    }
    this.startTimeoutMs = options.startTimeoutMs ?? START_TIMEOUT_MS;
    this.stationSnapshotExecutionAuthorizationVerifier = options.stationSnapshotExecutionAuthorizationVerifier;
    this.resolveControlPythonPath = options.resolveControlPythonPath;
    this.instrMcpClient = options.instrMcpClient;
    this.projectPath = options.projectPath ? realpathSync(resolve(options.projectPath)) : null;
    this.configDirectory = options.configDirectory ? realpathSync(resolve(options.configDirectory)) : null;
    this.allowHeadlessSafetyProviderOnlyControl = options.allowHeadlessSafetyProviderOnlyControl === true;
    if (options.testSafetyProviderPhaseTimeoutMs !== undefined) {
      if (
        process.env.NODE_ENV !== "test"
        || !Number.isSafeInteger(options.testSafetyProviderPhaseTimeoutMs)
        || options.testSafetyProviderPhaseTimeoutMs < SAFETY_PROVIDER_PHASE_TIMEOUT_MS
        || options.testSafetyProviderPhaseTimeoutMs > TEST_SAFETY_PROVIDER_PHASE_TIMEOUT_MAX_MS
      ) {
        throw new Error("The test safety-provider phase timeout override is unavailable or invalid.");
      }
      this.testSafetyProviderPhaseTimeoutMs = options.testSafetyProviderPhaseTimeoutMs;
    } else {
      this.testSafetyProviderPhaseTimeoutMs = null;
    }
    this.stationSafetyProviderRegistry = options.stationSafetyProviderRegistry
      ?? new DesktopStationSafetyProviderRegistry({
        verifyAuthorization: (authority, authorization, receipt) => (
          this.verifyStationSafetyAuthorization(authority, authorization, receipt)
        ),
      });
    this.ownsStationSafetyProviderRegistry = options.stationSafetyProviderRegistry === undefined;
    this.deviceWriteBroker = options.deviceWriteBroker
      ?? (this.projectPath && !this.runtimeRootValidationError
        ? this.createProjectDeviceWriteBroker(this.projectPath)
        : null);
    this.stationOwnedVirtualStateHost = this.projectPath
      ? new DesktopStationOwnedVirtualStateHost(
          join(this.projectPath, ".qdevbot", "runtime", "station-owned-virtual-state"),
          () => {
            const status = this.deviceWriteBroker?.getStatus();
            return status?.normalWritesAuthorized === true && status.writesRevoked === false;
          },
        )
      : null;
  }

  getDeviceWriteBroker(): DesktopDeviceWriteBroker {
    if (!this.deviceWriteBroker) {
      throw new Error("Device-write broker is unavailable until the Desktop runtime is bound to a Project.");
    }
    return this.deviceWriteBroker;
  }

  getDeviceWriteBrokerStatus(): DesktopDeviceWriteBrokerStatus {
    return this.getDeviceWriteBroker().getStatus();
  }

  async recoverDeviceWrites(operationId: string): Promise<DesktopDeviceWriteBrokerStatus> {
    return this.getDeviceWriteBroker().recoverNormalWrites(operationId);
  }

  async revokeDeviceWrites(operationId: string): Promise<DesktopPrivilegedSafetyWriteAuthority> {
    return (await this.getDeviceWriteBroker().revokeNormalWrites(operationId)).safetyWriteAuthority;
  }

  private createProjectDeviceWriteBroker(projectPath: string): DesktopDeviceWriteBroker {
    return new DesktopDeviceWriteBroker({
      ledgerPath: join(projectPath, ".qdevbot", "device-write-ledger.jsonl"),
    });
  }

  getRuntimeIdentity() {
    return {
      interpreter: this.pythonPath,
      dependencies: this.getExactRuntimeDependencies(),
      endpoint: {
        url: "managed://instrmcp",
        transport: "stdio" as const,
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
    const layout = resolveSelectedPythonLayout(this.pythonPath);
    const script = [
      "import json",
      ...isolatedPythonEnvironmentBootstrap(1, layout.managedRelocatable),
      `names = ${JSON.stringify([...DESKTOP_RUNTIME_DISTRIBUTIONS])}`,
      "print(json.dumps([f'{name}=={get_distribution(name).version}' for name in names]))",
    ].join("\n");
    try {
      const output = execFileSync(layout.invocationPath, ["-I", "-S", "-B", "-c", script, layout.prefixRealPath], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 5_000,
        env: {
          ...platformSystemEnvironment(process.env.HOME ?? process.env.USERPROFILE),
          HOME: process.env.HOME ?? process.env.USERPROFILE,
          PATH: isolatedExecutablePath(this.pythonPath),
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

  /**
   * Probe one interpreter for the inputs an isolated (`-I -S`) launch needs.
   *
   * Results are keyed by the interpreter as invoked plus the file it resolves
   * to, so two environments sharing a base binary never share a result, and a
   * managed release swapped under the same path is probed again rather than
   * served stale. Windows re-probes on every launch so pywin32 launch files
   * replaced since the last launch are found. An interpreter path whose
   * environment root changes after it was validated is refused.
   */
  private getKernelRuntime(pythonPath: string, dependencies: readonly string[] = []): KernelRuntime {
    const distributionNames = [...new Set([
      ...DESKTOP_RUNTIME_DISTRIBUTIONS,
      ...dependencies.map((requirement) => requirement.match(/^[A-Za-z0-9][A-Za-z0-9._-]*/)?.[0] ?? ""),
    ].filter(Boolean).map((name) => name.toLowerCase()))].sort();
    if (!existsSync(pythonPath)) throw new Error(`Managed Desktop Python is missing: ${pythonPath}`);
    const interpreter = resolve(pythonPath);
    const cacheKey = [interpreter, realpathSync(pythonPath), ...distributionNames].join("\0");
    const cached = this.kernelRuntimes.get(cacheKey);
    if (cached && process.platform !== "win32") return copyKernelRuntime(cached);
    const script = [
      "import hashlib, importlib.metadata as metadata, json, os, pathlib, platform, sys, urllib.parse, urllib.request",
      "executable_directory = pathlib.Path(sys.executable).parent.resolve(strict=True)",
      "environment_root = (executable_directory.parent if executable_directory.name.lower() in ('bin', 'scripts') else executable_directory).resolve(strict=True)",
      "python_directory = 'python' + str(sys.version_info.major) + '.' + str(sys.version_info.minor)",
      "declared_paths = (environment_root / 'lib' / python_directory / 'site-packages', environment_root / 'lib64' / python_directory / 'site-packages', environment_root / 'Lib' / 'site-packages')",
      "paths = []",
      "for declared_path in declared_paths:",
      "    if not declared_path.is_dir(): continue",
      "    current = environment_root",
      "    for component in declared_path.relative_to(environment_root).parts:",
      "        current = current / component",
      "        if current.is_symlink(): raise ValueError('selected environment package root contains a symbolic link')",
      "    paths.append(str(declared_path.resolve(strict=True)))",
      "paths = sorted(set(paths))",
      "if not paths: raise ValueError('selected environment has no isolated package root')",
      "sys.path.extend(paths)",
      "external = []",
      "pywin32_evidence = None",
      "for name in json.loads(sys.argv[1]):",
      "    matches = list(metadata.distributions(name=name, path=paths))",
      "    if len(matches) != 1: raise ValueError('selected environment distribution is missing or ambiguous')",
      "    distribution = matches[0]",
      "    if name == 'pywin32':",
      "        files = distribution.files",
      "        if files is None: raise ValueError('pywin32 distribution has no RECORD inventory')",
      "        record_entries = [item for item in files if item.name == 'RECORD' and item.parent.name.lower().startswith('pywin32-') and item.parent.name.lower().endswith('.dist-info')]",
      "        if len(record_entries) != 1: raise ValueError('pywin32 distribution RECORD is missing or ambiguous')",
      "        base_path = pathlib.Path(distribution.locate_file('')).resolve(strict=True)",
      "        record_path = pathlib.Path(distribution.locate_file(record_entries[0])).absolute()",
      "        if record_path.is_symlink() or not record_path.is_file() or record_path.stat().st_size > 16 * 1024 * 1024: raise ValueError('pywin32 distribution RECORD is invalid')",
      "        record_bytes = record_path.read_bytes()",
      "        target_files = []",
      "        for item in files:",
      "            item_path = item.as_posix()",
      "            item_path_folded = item_path.lower()",
      "            if item_path_folded != 'pywin32.pth' and not item_path_folded.startswith(('win32/', 'pythonwin/', 'pywin32_system32/')): continue",
      "            item_hash = item.hash",
      "            item_size = item.size",
      "            item_parts = pathlib.PurePosixPath(item_path).parts",
      "            generated_bytecode = item_path.endswith('.pyc') and '__pycache__' in item_parts and '..' not in item_parts and not pathlib.PurePosixPath(item_path).is_absolute()",
      "            if item_hash is None or item_hash.mode != 'sha256' or item_size is None:",
      "                if generated_bytecode: continue",
      "                raise ValueError('pywin32 launch file is not hash-bound in RECORD: ' + item_path)",
      "            target_files.append({'path': item_path, 'size': item_size, 'sha256Base64Url': item_hash.value})",
      "        pywin32_evidence = {'basePath': str(base_path), 'recordPath': str(record_path), 'recordSha256': hashlib.sha256(record_bytes).hexdigest(), 'files': target_files}",
      "    direct_text = distribution.read_text('direct_url.json')",
      "    if not direct_text: continue",
      "    direct = json.loads(direct_text)",
      "    if not direct.get('dir_info', {}).get('editable'): continue",
      "    parsed = urllib.parse.urlparse(direct.get('url', ''))",
      "    if parsed.scheme != 'file' or parsed.netloc not in ('', 'localhost'): raise ValueError('unsupported editable distribution')",
      "    root = pathlib.Path(urllib.request.url2pathname(parsed.path)).resolve(strict=True)",
      "    top_levels = [line.strip() for line in (distribution.read_text('top_level.txt') or '').splitlines() if line.strip()]",
      "    if not top_levels: raise ValueError('editable distribution has no top-level identity')",
      "    candidates = []",
      "    for top_level in top_levels:",
      "        parents = [parent for parent in (root, root / 'src') if (parent / top_level).exists() or (parent / (top_level + '.py')).exists()]",
      "        if len(parents) != 1: raise ValueError('editable distribution source root is missing or ambiguous')",
      "        candidates.append(parents[0].resolve(strict=True))",
      "    external.extend(str(candidate) for candidate in candidates)",
      "print(json.dumps({'prefix': str(environment_root), 'scripts': str(pathlib.Path(sys.executable).parent.resolve(strict=True)), 'pythonVersion': platform.python_version(), 'paths': [os.path.realpath(path) for path in paths], 'external': sorted(set(external)), 'pywin32': pywin32_evidence}))",
    ].join("\n");
    const output = execFileSync(pythonPath, ["-I", "-S", "-B", "-c", script, JSON.stringify(distributionNames)], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 5_000,
      env: {
        ...platformSystemEnvironment(process.env.HOME ?? process.env.USERPROFILE),
        HOME: process.env.HOME ?? process.env.USERPROFILE,
        PATH: isolatedExecutablePath(pythonPath),
      },
    });
    const result = JSON.parse(output.trim()) as {
      prefix?: unknown;
      scripts?: unknown;
      pythonVersion?: unknown;
      paths?: unknown;
      external?: unknown;
      pywin32?: unknown;
    };
    if (
      typeof result.prefix !== "string" || !Array.isArray(result.paths) || result.paths.length < 1 ||
      result.paths.some((path) => typeof path !== "string") || !Array.isArray(result.external) ||
      result.external.some((path) => typeof path !== "string")
    ) throw new Error("Managed Desktop Python returned invalid isolated import roots.");
    const prefix = realpathSync(result.prefix);
    const validatedRoot = this.validatedEnvironmentRoots.get(interpreter);
    if (validatedRoot !== undefined && validatedRoot !== prefix) {
      throw new Error("Managed Desktop Python environment root changed after validation. Close and reopen the Project.");
    }
    const paths = (result.paths as string[]).map((path) => realpathSync(path));
    if (paths.some((path) => {
      const relation = relative(prefix, path);
      return relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation);
    })) {
      throw new Error("Managed Desktop Python import roots escape the selected environment.");
    }
    if (result.scripts !== undefined) {
      if (typeof result.scripts !== "string") throw new Error("Managed Desktop Python scripts root is invalid.");
      const scripts = realpathSync(result.scripts);
      const relation = relative(prefix, scripts);
      if (relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
        throw new Error("Managed Desktop Python scripts root escapes the selected environment.");
      }
      result.scripts = scripts;
    } else {
      result.scripts = dirname(pythonPath);
    }
    const external = (result.external as string[]).map((path) => realpathSync(path));
    const importPaths = [...new Set([...paths, ...external])].sort();
    let windowsContext: IsolatedPythonLaunchContext = { importPaths: [], windowsDllDirectories: [] };
    if (process.platform === "win32") {
      windowsContext = validateWindowsPywin32LaunchLayout(
        prefix,
        paths,
        result.pywin32 as WindowsPywin32DistributionEvidence,
        typeof result.pythonVersion === "string" ? result.pythonVersion : "",
      );
    } else if (result.pywin32 !== null && result.pywin32 !== undefined) {
      throw new Error("Managed Desktop Python returned unexpected Windows pywin32 launch evidence.");
    }
    const runtime: KernelRuntime = {
      importPaths: [...new Set([...importPaths, ...windowsContext.importPaths])],
      windowsDllDirectories: [...windowsContext.windowsDllDirectories],
      environmentRoot: prefix,
      scriptsPath: result.scripts as string,
    };
    this.validatedEnvironmentRoots.set(interpreter, prefix);
    this.kernelRuntimes.set(cacheKey, runtime);
    return copyKernelRuntime(runtime);
  }

  async startProjectServer(projectPath: string): Promise<{ url: string }> {
    if (this.startingServer) throw new Error("A Project server start is already in progress for this runtime driver.");
    this.startingServer = {};
    let candidateChild: ChildProcess | null = null;
    let startupPending = true;
    const createdPaths: Array<{ path: string; identity: RuntimeFilesystemIdentity; directory: boolean }> = [];
    const replacedFiles: Array<{
      path: string;
      bytes: Buffer;
      mode: number;
      identity: RuntimeFilesystemIdentity;
    }> = [];
    try {
      const requestedProjectPath = realpathSync(resolve(projectPath));
      this.startingServer.requestedProjectPath = requestedProjectPath;
      if (this.projectPath && this.projectPath !== requestedProjectPath) {
        throw new Error("One Desktop runtime driver cannot cross Project boundaries.");
      }
      if (this.child && this.baseUrl && this.token) return { url: embeddedJupyterLabUrl(this.baseUrl, this.token) };
      if (!existsSync(this.pythonPath)) throw new Error(`Managed Desktop Python is missing: ${this.pythonPath}`);
      const expectedPythonEvidence = runtimeExecutableEvidence(this.pythonPath);

      const configuredRuntimeRoot = resolve(this.runtimeRoot);
      assertRuntimeRootOutsideGlobalWorkspace(configuredRuntimeRoot);
      const requestedRuntimePath = join(configuredRuntimeRoot, projectHash(requestedProjectPath));
      const requestedWorkspacePath = join(requestedRuntimePath, "jupyter-workspaces");
      const requestedJupyterPath = join(requestedRuntimePath, "jupyter-path");
      const requestedKernelsPath = join(requestedJupyterPath, "kernels");
      const requestedAnalysisPath = join(requestedKernelsPath, "qdevbot-analysis");
      const requestedKernelJsonPath = join(requestedAnalysisPath, "kernel.json");
      const requestedJupyterRuntime = join(requestedRuntimePath, "jupyter-runtime");
      const requestedSettingsPath = join(requestedRuntimePath, "jupyter-settings");
      const requestedSettingsNamespacePath = join(requestedSettingsPath, "@jupyterlab");
      const requestedDocManagerSettingsPath = join(requestedSettingsNamespacePath, "docmanager-extension");
      const requestedDocManagerSettingsFile = join(requestedDocManagerSettingsPath, "plugin.jupyterlab-settings");
      const requestedConfigPath = join(requestedRuntimePath, "jupyter_server_config.py");
      const requestedLogPath = join(requestedRuntimePath, "jupyter.log");
      const validateCandidatePaths = (): void => {
        assertRuntimeRootOutsideGlobalWorkspace(configuredRuntimeRoot);
        assertDirectoryOrAbsent(configuredRuntimeRoot, "Desktop runtime root");
        assertDirectoryOrAbsent(requestedRuntimePath, "Project runtime directory");
        assertDirectoryOrAbsent(requestedWorkspacePath, "Project Jupyter workspace directory");
        assertDirectoryOrAbsent(requestedJupyterPath, "Project Jupyter path directory");
        assertDirectoryOrAbsent(requestedKernelsPath, "Project Jupyter kernels directory");
        assertDirectoryOrAbsent(requestedAnalysisPath, "Project analysis kernelspec directory");
        assertRegularFileOrAbsent(requestedKernelJsonPath, "Project analysis kernelspec kernel.json");
        assertDirectoryOrAbsent(requestedJupyterRuntime, "Project Jupyter runtime directory");
        assertDirectoryOrAbsent(requestedSettingsPath, "Project Jupyter settings directory");
        assertDirectoryOrAbsent(requestedSettingsNamespacePath, "Project Jupyter settings namespace");
        assertDirectoryOrAbsent(requestedDocManagerSettingsPath, "Project Jupyter document-manager settings directory");
        assertRegularFileOrAbsent(requestedDocManagerSettingsFile, "Project Jupyter document-manager settings");
        assertRegularFileOrAbsent(requestedConfigPath, "Project Jupyter configuration");
        assertRegularFileOrAbsent(requestedLogPath, "Project Jupyter log");
      };
      validateCandidatePaths();
      const port = await reserveEphemeralPort();
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      validateCandidatePaths();

      const createDirectory = (path: string, recursive = false): void => {
        const existing = lstatIfPresent(path);
        if (existing) {
          if (existing.isSymbolicLink() || !existing.isDirectory()) {
            throw new Error(`Runtime directory must remain a non-symbolic-link directory: ${path}`);
          }
          const identityBefore = runtimeFilesystemIdentity(path, path);
          const alreadyPrivate = hasCurrentUserOwnership(existing, path)
            && !isGroupOrWorldAccessible(existing, path);
          const identityAfterInspection = runtimeFilesystemIdentity(path, path);
          if (!sameRuntimeFilesystemIdentity(identityBefore, identityAfterInspection)) {
            throw new Error(`Runtime directory changed while its private access was inspected: ${path}`);
          }
          if (alreadyPrivate) return;
          applyPrivateMode(path, 0o700);
          const secured = lstatSync(path);
          const identityAfterHardening = runtimeFilesystemIdentity(path, path);
          if (
            !sameRuntimeFilesystemIdentity(identityBefore, identityAfterHardening)
            || secured.isSymbolicLink()
            || !secured.isDirectory()
            || !hasCurrentUserOwnership(secured, path)
            || isGroupOrWorldAccessible(secured, path)
          ) throw new Error(`Runtime directory could not be hardened without replacement: ${path}`);
          return;
        }
        mkdirSync(path, { recursive, mode: 0o700 });
        applyPrivateMode(path, 0o700);
        createdPaths.push({
          path,
          identity: runtimeFilesystemIdentity(path, path),
          directory: true,
        });
      };
      const rememberFile = (path: string): boolean => {
        const entry = lstatIfPresent(path);
        if (!entry) return false;
        replacedFiles.push({
          path,
          bytes: readFileSync(path),
          mode: process.platform === "win32" ? 0o600 : Number(entry.mode) & 0o777,
          identity: runtimeFilesystemIdentity(path, path),
        });
        return true;
      };
      const rememberCreatedFile = (path: string, existed: boolean): void => {
        if (existed) return;
        createdPaths.push({
          path,
          identity: runtimeFilesystemIdentity(path, path),
          directory: false,
        });
      };

      createDirectory(configuredRuntimeRoot, true);
      const canonicalRuntimeRoot = realpathSync(configuredRuntimeRoot);
      const runtimeCreationDeadline = Date.now() + this.startTimeoutMs;
      while (!lstatIfPresent(requestedRuntimePath)) {
        try {
          createDirectory(requestedRuntimePath);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EACCES" || Date.now() >= runtimeCreationDeadline) throw error;
          await sleep(10);
          validateCandidatePaths();
        }
      }
      const canonicalRuntimePath = realpathSync(requestedRuntimePath);
      if (!isStrictlyContained(canonicalRuntimeRoot, canonicalRuntimePath)) {
        throw new Error("Project runtime directory escapes the configured Desktop runtime root.");
      }
      createDirectory(requestedWorkspacePath);
      createDirectory(requestedJupyterPath);
      createDirectory(requestedKernelsPath);
      createDirectory(requestedAnalysisPath);
      createDirectory(requestedJupyterRuntime);
      createDirectory(requestedSettingsPath);
      createDirectory(requestedSettingsNamespacePath);
      createDirectory(requestedDocManagerSettingsPath);
      validateCandidatePaths();
      const canonicalWorkspacePath = realpathSync(requestedWorkspacePath);
      if (!isStrictlyContained(canonicalRuntimePath, canonicalWorkspacePath)) {
        throw new Error("Project Jupyter workspace directory escapes its canonical Project runtime.");
      }
      const canonicalGlobalWorkspacePath = canonicalProspectiveDirectory(
        join(homedir(), ".jupyter", "lab", "workspaces"),
        "HOME-global Jupyter workspace",
        false,
      );
      if (
        canonicalWorkspacePath === canonicalGlobalWorkspacePath
        || isStrictlyContained(canonicalGlobalWorkspacePath, canonicalWorkspacePath)
      ) {
        throw new Error("Project Jupyter workspace directory cannot use the HOME-global Jupyter workspace.");
      }

      const analysisRuntime = this.getKernelRuntime(this.pythonPath);
      const kernelJsonExisted = rememberFile(requestedKernelJsonPath);
      writeKernelSpec(requestedJupyterPath, "qdevbot-analysis", this.pythonPath, "analysis", analysisRuntime);
      rememberCreatedFile(requestedKernelJsonPath, kernelJsonExisted);

      const docManagerSettingsExisted = rememberFile(requestedDocManagerSettingsFile);
      const docManagerSettingsFd = openCreateNoFollowSync(
        requestedDocManagerSettingsFile,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
        0o600,
      );
      try {
        applyPrivateDescriptorMode(requestedDocManagerSettingsFile, docManagerSettingsFd, 0o600);
        writeFileSync(docManagerSettingsFd, `${JSON.stringify({ autosave: true, autosaveInterval: 1 }, null, 2)}\n`, { encoding: "utf8" });
      } finally {
        closeSync(docManagerSettingsFd);
      }
      rememberCreatedFile(requestedDocManagerSettingsFile, docManagerSettingsExisted);

      const token = randomBytes(32).toString("hex");
      const challenge = randomBytes(32).toString("hex");
      const lines = [
        "c = get_config()  # noqa: F821",
        "c.ServerApp.open_browser = False",
        "c.ServerApp.ip = '127.0.0.1'",
        `c.ServerApp.port = ${port}`,
        "c.ServerApp.port_retries = 0",
        `c.ServerApp.root_dir = ${JSON.stringify(requestedProjectPath)}`,
        `c.LabApp.workspaces_dir = ${JSON.stringify(requestedWorkspacePath)}`,
        `c.LabApp.user_settings_dir = ${JSON.stringify(requestedSettingsPath)}`,
        `c.IdentityProvider.token = ${JSON.stringify(token)}`,
        `c.IdentityProvider.cookie_name = '${EMBEDDED_JUPYTER_COOKIE_NAME}'`,
        // JupyterLab is embedded beneath the Code OSS vscode-file and
        // vscode-webview origins. Its kernel WebSocket cannot attach with the
        // default SameSite=Lax login cookie in that cross-site frame. Loopback
        // is a trustworthy browser origin, and frame-ancestors below limits
        // which native pages may embed this token-authenticated server.
        "c.IdentityProvider.cookie_options = {'samesite': 'None', 'secure': True}",
      ];
      if (this.parentOrigin) lines.push(`c.ServerApp.allow_origin = ${JSON.stringify(this.parentOrigin)}`);
      const frameAncestors = ["'self'", ...CODE_OSS_WEBVIEW_FRAME_ANCESTORS, this.parentOrigin].filter(Boolean).join(" ");
      lines.push(`c.ServerApp.tornado_settings = {'headers': {'Content-Security-Policy': ${JSON.stringify(`frame-ancestors ${frameAncestors}`)}}}`);
      const configExisted = rememberFile(requestedConfigPath);
      // This file carries the Jupyter identity token, so a symlink planted
      // here would hand the token to whatever it points at.
      const configFd = openCreateNoFollowSync(
        requestedConfigPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
        0o600,
      );
      try {
        applyPrivateDescriptorMode(requestedConfigPath, configFd, 0o600);
        writeFileSync(configFd, `${lines.join("\n")}\n`, { encoding: "utf8" });
      } finally {
        closeSync(configFd);
      }
      rememberCreatedFile(requestedConfigPath, configExisted);
      const configSha256 = createHash("sha256").update(readFileSync(requestedConfigPath)).digest("hex");
      const analysisKernelJsonSha256 = createHash("sha256").update(readFileSync(requestedKernelJsonPath)).digest("hex");
      const expectedRuntimeIdentity = runtimeFilesystemIdentity(requestedRuntimePath, "Project runtime directory");
      const expectedConfigIdentity = runtimeFilesystemIdentity(requestedConfigPath, "Project Jupyter configuration");
      const expectedWorkspaceIdentity = runtimeFilesystemIdentity(requestedWorkspacePath, "Project Jupyter workspace directory");
      const expectedKernelsIdentity = runtimeFilesystemIdentity(requestedKernelsPath, "Project Jupyter kernels directory");
      const expectedJupyterRuntimeIdentity = runtimeFilesystemIdentity(requestedJupyterRuntime, "Project Jupyter runtime directory");
      const expectedSettingsIdentity = runtimeFilesystemIdentity(requestedSettingsPath, "Project Jupyter settings directory");
      const expectedDocManagerSettingsIdentity = runtimeFilesystemIdentity(requestedDocManagerSettingsFile, "Project Jupyter document-manager settings");
      const expectedDocManagerSettingsSha256 = createHash("sha256").update(readFileSync(requestedDocManagerSettingsFile)).digest("hex");

      const logExisted = rememberFile(requestedLogPath);
      const logFd = openCreateNoFollowSync(
        requestedLogPath,
        constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND,
        0o600,
      );
      let child: ChildProcess;
      try {
        applyPrivateDescriptorMode(requestedLogPath, logFd, 0o600);
        rememberCreatedFile(requestedLogPath, logExisted);
        const childEnvironment: NodeJS.ProcessEnv = {
          ...platformSystemEnvironment(process.env.HOME ?? process.env.USERPROFILE),
          HOME: process.env.HOME ?? process.env.USERPROFILE,
          USER: process.env.USER,
          LOGNAME: process.env.LOGNAME,
          SHELL: process.env.SHELL,
          TMPDIR: process.env.TMPDIR,
          LANG: process.env.LANG ?? "en_US.UTF-8",
          PATH: isolatedExecutablePath(this.pythonPath, analysisRuntime.scriptsPath),
          PYTHONNOUSERSITE: "1",
          PYTHONDONTWRITEBYTECODE: "1",
          MPLBACKEND: "Agg",
          JUPYTER_PATH: requestedJupyterPath,
          JUPYTER_RUNTIME_DIR: requestedJupyterRuntime,
          QDEVBOT_RUNTIME_ATTESTATION_CHALLENGE: challenge,
          QDEVBOT_RUNTIME_ATTESTATION_FD: "3",
          QDEVBOT_RUNTIME_ACCEPTANCE_FD: "4",
          QDEVBOT_RUNTIME_LIFECYCLE_FD: "5",
        };
        if (!sameRuntimeExecutableEvidence(runtimeExecutableEvidence(this.pythonPath), expectedPythonEvidence)) {
          throw new Error("Managed Desktop Python identity changed after validation; JupyterLab was not launched.");
        }
        // Spawn the interpreter itself, not the venv's redirector. On Windows the
        // redirector CreateProcesses the base interpreter, so the pid we hold
        // would never be the pid the child attests with. The launcher runs with
        // -I -S and takes its search path from the verified launch context, so the base
        // interpreter resolves the same modules with the same sys.prefix — the
        // redirector contributes only the extra process.
        child = spawn(windowsVenvBaseInterpreter(this.pythonPath) ?? this.pythonPath, [
          "-I",
          "-S",
          "-B",
          "-c",
          isolatedJupyterModuleLauncher(analysisRuntime),
          "lab",
          "--no-browser",
          `--config=${requestedConfigPath}`,
        ], {
          windowsHide: true,
          cwd: requestedProjectPath,
          env: childEnvironment,
          detached: process.platform !== "win32",
          stdio: ["ignore", logFd, logFd, "pipe", "pipe", "pipe"],
        });
        observeChildClose(child);
        candidateChild = child;
        // A failed native spawn can reject every auxiliary pipe independently.
        // Operation-specific listeners still receive their errors; this listener
        // keeps later pipe teardown from becoming an uncaught process exception.
        for (const stream of child.stdio.slice(3)) stream?.on("error", () => {});
      } finally {
        // Pre-spawn identity failures must not leave jupyter.log locked on Windows;
        // rollback needs to inspect and remove every path created by this attempt.
        closeSync(logFd);
      }
      const launchFailure = new Promise<never>((_resolve, reject) => {
        child.once("error", (error) => {
          if (startupPending) reject(new Error(`Could not launch JupyterLab: ${error.message}`, { cause: error }));
        });
        child.once("exit", (code, signal) => {
          if (startupPending) reject(new Error(`JupyterLab exited before readiness (code=${String(code)}, signal=${String(signal)}).`));
        });
      });
      const baseUrl = `http://127.0.0.1:${port}`;
      const attestation = await Promise.race([
        this.readRuntimeAttestation(child),
        launchFailure,
      ]);
      validateCandidatePaths();
      const expectedAttestation = {
        schemaVersion: 1,
        challenge,
        pid: child.pid,
        configSha256,
        runtimeIdentity: expectedRuntimeIdentity,
        configIdentity: expectedConfigIdentity,
        workspaceIdentity: expectedWorkspaceIdentity,
        kernelsIdentity: expectedKernelsIdentity,
        jupyterRuntimeIdentity: expectedJupyterRuntimeIdentity,
        analysisKernelJsonSha256,
      };
      // Compare the reconciled forms, and report them too: a diagnostic that
      // quoted the raw values would name a difference the check deliberately
      // ignores.
      const comparableActual = comparableAttestation(attestation);
      const comparableExpected = comparableAttestation(expectedAttestation) as Record<string, unknown>;
      if (canonicalJson(comparableActual) !== canonicalJson(comparableExpected)) {
        // Name the first field that differs and quote both sides. These
        // identities are computed twice over — by Node here and by Python in
        // the child — and the two runtimes need not agree on how Windows
        // reports a device number, an inode, or the canonical case of a path.
        // Without this the message says only that something disagreed, which is
        // equally true of every possible cause and useful for none of them.
        throw new Error(
          "Jupyter child runtime attestation did not match the exact challenge and consumed runtime identities: "
          + describeAttestationMismatch(comparableActual, comparableExpected),
        );
      }
      const validateAttestedCandidate = (): void => {
        for (const [path, expectedIdentity, label] of [
          [requestedRuntimePath, expectedRuntimeIdentity, "Project runtime directory"],
          [requestedConfigPath, expectedConfigIdentity, "Project Jupyter configuration"],
          [requestedWorkspacePath, expectedWorkspaceIdentity, "Project Jupyter workspace directory"],
          [requestedKernelsPath, expectedKernelsIdentity, "Project Jupyter kernels directory"],
          [requestedJupyterRuntime, expectedJupyterRuntimeIdentity, "Project Jupyter runtime directory"],
          [requestedSettingsPath, expectedSettingsIdentity, "Project Jupyter settings directory"],
          [requestedDocManagerSettingsFile, expectedDocManagerSettingsIdentity, "Project Jupyter document-manager settings"],
        ] as const) {
          if (!sameRuntimeFilesystemIdentity(runtimeFilesystemIdentity(path, label), expectedIdentity)) {
            throw new Error(`${label} identity changed before startup commit.`);
          }
        }
        if (createHash("sha256").update(readFileSync(requestedConfigPath)).digest("hex") !== configSha256) {
          throw new Error("Project Jupyter configuration changed before startup commit.");
        }
        if (createHash("sha256").update(readFileSync(requestedKernelJsonPath)).digest("hex") !== analysisKernelJsonSha256) {
          throw new Error("Project analysis kernelspec changed before startup commit.");
        }
        if (createHash("sha256").update(readFileSync(requestedDocManagerSettingsFile)).digest("hex") !== expectedDocManagerSettingsSha256) {
          throw new Error("Project Jupyter document-manager settings changed before startup commit.");
        }
        validateCandidatePaths();
      };
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      validateAttestedCandidate();
      await Promise.race([
        this.acceptRuntimeAttestation(child),
        launchFailure,
      ]);
      await Promise.race([
        this.waitForJupyter(baseUrl, token, child),
        launchFailure,
      ]);
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
      validateAttestedCandidate();

      startupPending = false;
      this.projectPath = requestedProjectPath;
      this.runtimePath = requestedRuntimePath;
      this.child = child;
      this.baseUrl = baseUrl;
      this.token = token;
      this.deviceWriteBroker ??= this.createProjectDeviceWriteBroker(requestedProjectPath);
      child.once("close", () => {
        if (this.child === child) {
          this.child = null;
          this.baseUrl = null;
          this.token = null;
        }
      });
      return { url: embeddedJupyterLabUrl(baseUrl, token) };
    } catch (error) {
      startupPending = false;
      const rollbackFailures: Error[] = [];
      if (candidateChild) {
        try {
          await this.terminateCandidateChild(candidateChild);
        } catch (terminationError) {
          rollbackFailures.push(terminationError instanceof Error ? terminationError : new Error(String(terminationError)));
        }
      }
      for (const replacement of replacedFiles.reverse()) {
        try {
          const entry = lstatIfPresent(replacement.path);
          if (!entry || entry.isSymbolicLink() || !entry.isFile()) continue;
          const currentIdentity = runtimeFilesystemIdentity(replacement.path, replacement.path);
          if (!sameRuntimeFilesystemIdentity(currentIdentity, replacement.identity)) continue;
          writeFileSync(replacement.path, replacement.bytes, { mode: replacement.mode });
          applyPrivateMode(replacement.path, replacement.mode);
        } catch (replacementError) {
          rollbackFailures.push(replacementError instanceof Error ? replacementError : new Error(String(replacementError)));
        }
      }
      for (const created of createdPaths.reverse()) {
        try {
          await removeCreatedRuntimePath(created);
        } catch (removalError) {
          rollbackFailures.push(removalError instanceof Error ? removalError : new Error(String(removalError)));
        }
      }
      if (rollbackFailures.length > 0) {
        const startupError = error instanceof Error ? error : new Error(String(error));
        throw new Error(
          `${startupError.message} Runtime startup rollback failed: ${rollbackFailures.map((failure) => failure.message).join(" ")}`,
          { cause: new AggregateError([startupError, ...rollbackFailures]) },
        );
      }
      throw error;
    } finally {
      this.startingServer = null;
    }
  }

  async stopProjectServer(): Promise<void> {
    const child = this.child;
    let closeFailure: Error | null = null;
    if (child) {
      try { await this.jupyterFetch("/api/shutdown", { method: "POST" }); } catch {}
      if (!await stopRuntimeProcessTree(child, 5_000, 5_000)) {
        closeFailure = new Error("JupyterLab process handles did not close during bounded shutdown.");
      }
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
    await this.stationOwnedVirtualStateHost?.stopAll();
    if (closeFailure) throw closeFailure;
  }

  async startKernel(
    projectPath: string,
    experimentId: string,
    mode: "control" | "analysis",
    stationSnapshotId?: string,
    sessionScope?: DesktopKernelSessionScope,
  ): Promise<{ kernelId: string }> {
    if (!this.runtimePath || !this.baseUrl || realpathSync(resolve(projectPath)) !== this.projectPath) {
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
      const snapshot = this.parseStationSnapshot(projectPath, stationSnapshotId);
      const controlPythonPath = this.resolveControlPythonPath?.(snapshot) ?? this.pythonPath;
      if (!isAbsolute(controlPythonPath) || !existsSync(controlPythonPath)) {
        throw new Error("The frozen Station's reviewed Python runtime is no longer available.");
      }
      const stationSafetyProvider = await this.providerForSnapshotId(stationSnapshotId);
      controlProvider = await this.requireSimulatedProvider(snapshot);
      const providerEndpoint = await controlProvider.start();
      const stationOwnedVirtualEndpoint = stationSafetyProvider.virtualStateBridge
        ? await this.requireStationOwnedVirtualStateHost().startBridge(
            stationSnapshotId,
            stationSafetyProvider.virtualStateBridge,
          )
        : null;
      // Re-open and authenticate every executable input after the asynchronous
      // provider start. The kernel receives these captured bytes, never paths
      // that could be replaced after the authorization check.
      const executionPayload = captureFrozenStationExecutionPayload(snapshot);
      const bindingNonce = randomBytes(16).toString("hex");
      const frontendAttestationNonce = randomBytes(16).toString("hex");
      await this.getDeviceWriteBroker().setNormalWritesAuthorized(false);
      // Python adds a PID and random suffix for atomic writes. Keep the base
      // names short enough for that temporary path to stay below MAX_PATH.
      const startupStatusPath = join(
        this.runtimePath,
        `control-startup-${bindingNonce}.json`,
      );
      const observabilityPath = join(
        this.runtimePath,
        `control-observability-${bindingNonce}.json`,
      );
      const consentPath = join(
        this.runtimePath,
        `control-consent-${bindingNonce}.json`,
      );
      rmSync(startupStatusPath, { force: true });
      rmSync(observabilityPath, { force: true });
      rmSync(consentPath, { force: true });
      kernelName = `qdevbot-control-${stationSnapshotId.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 24)}`;
      // The interpreter, its import paths and its environment root all come from
      // the Python the frozen Station resolved to, never from the currently
      // selected one. Re-read the snapshot after the probe: the probe can take
      // seconds, and the launch must still describe the Station that was frozen.
      const controlRuntime = this.getKernelRuntime(controlPythonPath, [
        ...(snapshot.driverExecutionAuthorization?.authority.drivers ?? []).flatMap((driver) => driver.dependencies),
        ...(snapshot.driverExecutionAuthorization?.authority.packageDrivers ?? []).flatMap((driver) => driver.dependencies),
      ]);
      const launchSnapshot = this.parseStationSnapshot(projectPath, stationSnapshotId);
      if (canonicalJson(launchSnapshot) !== canonicalJson(snapshot)) {
        throw new Error("Station snapshot or runtime fingerprint changed while the control launch context was validated.");
      }
      const startupSha256 = writeKernelSpec(
        join(this.runtimePath, "jupyter-path"),
        kernelName,
        controlPythonPath,
        "control",
        controlRuntime,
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
          QDEVBOT_MCP_PORT: String(this.requestedMcpPort),
          QDEVBOT_DEVICE_WRITE_STATE_PATH: this.getDeviceWriteBroker().statePath,
          QDEVBOT_DEVICE_WRITE_LEDGER_PATH: this.getDeviceWriteBroker().ledgerPath,
          QDEVBOT_DEVICE_WRITE_LOCK_PATH: this.getDeviceWriteBroker().lockPath,
          QDEVBOT_DEVICE_WRITE_KERNEL_EPOCH: String(this.getDeviceWriteBrokerStatus().epoch),
          ...(stationOwnedVirtualEndpoint && stationSafetyProvider.virtualStateBridge ? {
            QDEVBOT_STATION_OWNED_VIRTUAL_STATE_URL: stationOwnedVirtualEndpoint.url,
            QDEVBOT_STATION_OWNED_VIRTUAL_STATE_TOKEN: stationOwnedVirtualEndpoint.token,
            QDEVBOT_STATION_OWNED_VIRTUAL_STATE_BRIDGE: JSON.stringify(stationSafetyProvider.virtualStateBridge),
          } : {}),
        },
        controlRuntime.environmentRoot,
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
      // JupyterLab may automatically restart a kernel after the authoritative
      // Desktop Stop has deleted it. Such a browser-created Session is not
      // owned by this driver and must never become the next control runtime
      // merely because it uses the same notebook path.
      await this.removeOrphanNotebookSessions(path);
      const createdKernel = await this.jupyterFetch<JupyterKernelResponse>("/api/kernels", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // Jupyter's kernel endpoint uses `path` as the kernel working
        // directory. Preserve the standard notebook-session semantics even
        // though Desktop creates the kernel first to pin a fresh identity.
        // Without this, the kernel starts at the Project root instead of the
        // bound notebook directory and relative notebook outputs diverge from
        // the files the Project/audit boundary later verifies.
        body: JSON.stringify({ name: kernelName, path: dirname(path) }),
      });
      if (!createdKernel || typeof createdKernel.id !== "string" || createdKernel.id.length === 0) {
        throw new Error("Jupyter API returned an invalid fresh kernel identity.");
      }
      let response = await this.jupyterFetch<JupyterSessionResponse>("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path, name: basename(path), type: "notebook", kernel: { id: createdKernel.id } }),
      }).catch(async (error) => {
        await this.jupyterFetch(`/api/kernels/${encodeURIComponent(createdKernel.id)}`, { method: "DELETE" }).catch(() => {});
        throw error;
      });
      if (
        !response
        || typeof response.id !== "string"
        || response.id.length === 0
        || response.path !== path
        || typeof response.kernel?.id !== "string"
      ) {
        await this.jupyterFetch(`/api/kernels/${encodeURIComponent(createdKernel.id)}`, { method: "DELETE" }).catch(() => {});
        throw new Error("Jupyter API returned an invalid notebook Session identity.");
      }
      if (response.kernel.id !== createdKernel.id) {
        const sessionId = response.id;
        response = await this.jupyterFetch<JupyterSessionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kernel: { id: createdKernel.id } }),
        }).catch(async (error) => {
          await this.jupyterFetch(`/api/kernels/${encodeURIComponent(createdKernel.id)}`, { method: "DELETE" }).catch(() => {});
          throw error;
        });
        if (
          response.id !== sessionId
          || response.path !== path
          || response.kernel?.id !== createdKernel.id
        ) {
          await this.jupyterFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" }).catch(() => {});
          await this.jupyterFetch(`/api/kernels/${encodeURIComponent(createdKernel.id)}`, { method: "DELETE" }).catch(() => {});
          throw new Error("Jupyter Session did not bind the freshly created kernel identity.");
        }
      }
      this.sessions.set(response.kernel.id, response.id);
      if (mode === "control" && this.controlBinding) {
        if (!controlStartup) throw new Error("Control bootstrap source is unavailable.");
        this.controlBinding.kernelId = response.kernel.id;
        const brokerStatus = this.getDeviceWriteBrokerStatus();
        if (!brokerStatus.writesRevoked) {
          await this.getDeviceWriteBroker().bindRuntime({
            kernelId: response.kernel.id,
          });
        }
        await this.executeControlBootstrap(
          response.kernel.id,
          controlStartup.path,
          controlStartup.sha256,
        );
        const mcpEndpoint = await this.waitForControlStartup(response.kernel.id, this.controlBinding);
        this.controlBinding.mcpEndpoint = mcpEndpoint;
        await this.getDeviceWriteBroker().bindRuntime({
          kernelId: response.kernel.id,
          mcpEndpoint,
        });
      }
      return { kernelId: response.kernel.id };
    } catch (error) {
      if (mode === "control") {
        const binding = this.controlBinding;
        if (binding && binding.kernelId !== "pending") {
          await this.stopKernel(binding.kernelId, { preserveSessionAuthority: true }).catch(() => {});
        }
        this.controlBinding = null;
        if (controlProvider) await controlProvider.stop().catch(() => {});
        if (stationSnapshotId) this.simulatedProviders.delete(stationSnapshotId);
      }
      throw error;
    }
  }

  async flushNotebook(
    projectPath: string,
    experimentId: string,
  ): Promise<{ notebookPath: string; saved: true }> {
    if (
      !this.runtimePath
      || !this.projectPath
      || !this.baseUrl
      || realpathSync(resolve(projectPath)) !== this.projectPath
    ) {
      throw new Error("The Project-scoped JupyterLab server is not ready.");
    }
    const notebookPath = experimentNotebook(projectPath, experimentId);
    const sessions = await this.jupyterFetch<JupyterSessionResponse[]>("/api/sessions");
    if (!Array.isArray(sessions)) throw new Error("Jupyter API returned an invalid Session list.");
    const matching = sessions.filter((session) => session.path === notebookPath);
    if (matching.some((session) => (
      typeof session.id !== "string"
      || session.id.length === 0
      || typeof session.kernel?.id !== "string"
      || !/^[A-Za-z0-9-]{1,180}$/.test(session.kernel.id)
    ))) {
      throw new Error("Jupyter API returned an invalid Session for the selected Experiment notebook.");
    }
    const ownedSessionIds = new Set(this.sessions.values());
    const owned = matching.filter((session) => ownedSessionIds.has(session.id));
    const candidates = owned.length > 0 ? owned : matching;
    if (candidates.length !== 1) {
      throw new Error(candidates.length === 0
        ? "The selected Experiment notebook is not open in JupyterLab yet."
        : "More than one JupyterLab frontend owns the selected Experiment notebook; save is ambiguous.");
    }

    const selected = candidates[0]!;
    const requestId = randomBytes(32).toString("hex");
    const statusPath = join(this.runtimePath, `notebook-save-${randomBytes(16).toString("hex")}.json`);
    const sourceName = `qdevbot-notebook-save-${requestId}.py`;
    const source = [
      "import json, os, threading",
      `__qdb_save_status_path = ${JSON.stringify(statusPath)}`,
      `__qdb_save_request_id = ${JSON.stringify(requestId)}`,
      `__qdb_save_notebook_path = ${JSON.stringify(notebookPath)}`,
      "def __qdb_save_worker():",
      "    try:",
      "        from instrmcp.servers.jupyter_qcodes.active_cell_bridge import save_active_notebook",
      "        result = save_active_notebook(timeout_s=10.0)",
      "        if not isinstance(result, dict) or result.get('success') is not True:",
      "            detail = (result.get('message') or result.get('error')) if isinstance(result, dict) else repr(result)",
      "            raise RuntimeError(str(detail or 'JupyterLab frontend did not confirm notebook save'))",
      "        if result.get('notebook_path') != __qdb_save_notebook_path:",
      "            raise RuntimeError('JupyterLab frontend saved a different notebook')",
      "        payload = {'schemaVersion': 1, 'requestId': __qdb_save_request_id, 'success': True, 'notebookPath': __qdb_save_notebook_path}",
      "    except Exception as error:",
      "        payload = {'schemaVersion': 1, 'requestId': __qdb_save_request_id, 'success': False, 'notebookPath': __qdb_save_notebook_path, 'error': f'{type(error).__name__}: {error}'[:1000]}",
      "    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0)",
      "    descriptor = os.open(__qdb_save_status_path, flags, 0o600)",
      "    with os.fdopen(descriptor, 'wb') as output:",
      "        output.write(json.dumps(payload, separators=(',', ':')).encode('utf-8'))",
      "        output.flush()",
      "        os.fsync(output.fileno())",
      "threading.Thread(target=__qdb_save_worker, name='qdevbot-notebook-save', daemon=True).start()",
    ].join("\n");

    try {
      await this.executeKernelSource(selected.kernel.id, sourceName, source, 10_000, "Notebook-save kernel client");
      const deadline = Date.now() + 15_000;
      while (!lstatIfPresent(statusPath) && Date.now() < deadline) await sleep(50);
      const entry = lstatIfPresent(statusPath);
      if (!entry || entry.isSymbolicLink() || !entry.isFile() || entry.size <= 0 || entry.size > NOTEBOOK_SAVE_STATUS_MAX_BYTES) {
        throw new Error("JupyterLab notebook-save evidence is missing or unsafe.");
      }
      const descriptor = openNoFollowSync(statusPath, constants.O_RDONLY);
      let status: unknown;
      try {
        const opened = fstatSync(descriptor);
        if (!opened.isFile() || opened.size !== entry.size) {
          throw new Error("JupyterLab notebook-save evidence changed while it was opened.");
        }
        status = JSON.parse(readFileSync(descriptor, "utf8")) as unknown;
      } finally {
        closeSync(descriptor);
      }
      const record = status as Record<string, unknown>;
      if (record.success !== true) {
        throw new Error(`JupyterLab could not save the selected Experiment notebook: ${String(record.error ?? "unknown error")}`);
      }
      validateNotebookSaveStatus(status, requestId, notebookPath);
      return { notebookPath, saved: true };
    } finally {
      rmSync(statusPath, { force: true });
    }
  }

  async stopKernel(
    kernelId: string,
    options: { preserveSessionAuthority?: boolean } = {},
  ): Promise<void> {
    if (this.stoppedKernels.has(kernelId)) return;
    const isControl = this.controlBinding?.kernelId === kernelId;
    const stoppedControlScope = isControl
      ? structuredClone(this.controlBinding!.identityQueryConsentScope)
      : null;
    if (isControl) {
      await this.getDeviceWriteBroker().setNormalWritesAuthorized(false);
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
    } else {
      try {
        await this.jupyterFetch(`/api/kernels/${encodeURIComponent(kernelId)}`, { method: "DELETE" });
      } finally {
        if (isControl) this.controlBinding = null;
      }
    }
    if (stoppedControlScope) {
      await this.getDeviceWriteBroker().bindRuntime({});
      if (!options.preserveSessionAuthority) {
        const store = DesktopProjectStore.open(this.projectPath!);
        const project = store.getProject();
        const session = project.experiments
          .find((experiment) => experiment.experimentId === stoppedControlScope.experimentId)
          ?.sessions.find((candidate) => candidate.sessionId === stoppedControlScope.sessionId);
        if (session && (session.status === "starting" || session.status === "running")) {
          store.updateSession(stoppedControlScope.sessionId, {
            status: "stopped",
            endedAt: new Date().toISOString(),
          });
        }
      }
    }
    this.stoppedKernels.add(kernelId);
  }

  async bindInstrMcp(kernelId: string, stationSnapshotId: string): Promise<DesktopMcpEndpoint> {
    if (
      !this.controlBinding
      || this.controlBinding.kernelId !== kernelId
      || this.controlBinding.snapshotId !== stationSnapshotId
      || !this.controlBinding.mcpEndpoint
    ) {
      throw new Error("InstrMCP binding does not match the active control kernel and frozen Station snapshot.");
    }
    const endpoint: DesktopMcpEndpoint = {
      url: this.controlBinding.mcpEndpoint, transport: "http", local: true,
    };
    const deadline = Date.now() + this.startTimeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      const adapter: InstrMCPAdapter = new InstrMCPAdapter(
        { url: endpoint.url },
        {
          additionalDisabledTools: DESKTOP_AGENT_BLOCKED_INSTRMCP_TOOLS,
          deviceWriteBroker: this.getDeviceWriteBroker(),
          normalWriteLease: this.getDeviceWriteBroker().acquireNormalWriteLease("instrmcp"),
          consentedCallGate: () => this.gateConsentedCall(adapter),
        },
      );
      try {
        // Before the nonce-bound JupyterLab consent frontend attests, only
        // establish the MCP transport and inspect tool metadata. Instrument
        // discovery performs a qcodes_instrument_info read and must remain
        // behind waitForControlFrontend().
        await adapter.connect({ discoverInstruments: false });
        const toolFailures = validateControlToolNames(adapter.searchAll("").map((tool) => tool.name));
        if (toolFailures.length > 0) throw new Error(toolFailures.join(" "));
        await this.mcp?.disconnect().catch(() => {});
        this.mcp = adapter;
        await this.getDeviceWriteBroker().bindRuntime({
          kernelId,
          mcpEndpoint: endpoint.url,
        });
        return endpoint;
      } catch (error) {
        lastError = error;
        await adapter.disconnect().catch(() => {});
        await sleep(300);
      }
    }
    throw new Error(`InstrMCP did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  getAgentInstrMcpAdapter(): InstrMCPAdapter | null {
    return this.mcp?.isConnected() ? this.mcp : null;
  }

  /**
   * A consent-gated call is sent only while this launch's JupyterLab consent
   * page is attached; otherwise nobody could see its dialog and the call
   * would wait for nothing. The attestation is read fresh for every call.
   * Without it the call is declined at once and the normal writes this
   * launch held are suspended. When the page reattaches, writes resume
   * with no Session restart, on the next consent-gated call or the next
   * live-observability poll, whichever comes first (PM ruling 2026-10-02, F3).
   */
  private async gateConsentedCall(adapter: InstrMCPAdapter): Promise<string | null> {
    const binding = this.controlBinding;
    if (!binding || this.mcp !== adapter) return CONSENT_PAGE_DETACHED_REFUSAL;
    if (!await this.consentPageAttached(adapter, binding)) {
      const status = this.getDeviceWriteBroker().getStatus();
      if (binding.frontendMode === "attested" && status.normalWritesAuthorized && !status.writesRevoked) {
        binding.writesSuspendedForDetachedFrontendEpoch = status.epoch;
        await this.getDeviceWriteBroker().setNormalWritesAuthorized(false);
      }
      return CONSENT_PAGE_DETACHED_REFUSAL;
    }
    await this.resumeWritesForReattachedFrontend(binding);
    return null;
  }

  private async consentPageAttached(
    adapter: InstrMCPAdapter,
    binding: NonNullable<LocalDesktopRuntimeDriver["controlBinding"]>,
  ): Promise<boolean> {
    try {
      return matchesFrontendAttestation(unwrapMCPResult(await adapter.callUnfiltered("notebook_read_variable", {
        name: "qdevbot_instrmcp_frontend",
        detailed: true,
      })), binding.frontendAttestationNonce);
    } catch {
      return false;
    }
  }

  /**
   * Re-authorizes only what the detached page suspended: the same epoch,
   * unrevoked. A safety revocation or recovery in between owns the
   * authority instead, and is left alone.
   */
  private async resumeWritesForReattachedFrontend(
    binding: NonNullable<LocalDesktopRuntimeDriver["controlBinding"]>,
  ): Promise<void> {
    const suspendedEpoch = binding.writesSuspendedForDetachedFrontendEpoch;
    if (suspendedEpoch === undefined || this.controlBinding !== binding) return;
    const status = this.getDeviceWriteBroker().getStatus();
    if (status.epoch === suspendedEpoch && !status.writesRevoked && !status.normalWritesAuthorized) {
      await this.getDeviceWriteBroker().setNormalWritesAuthorized(true, {
        expectedEpoch: suspendedEpoch,
        expectedKernelId: binding.kernelId,
      });
    }
    delete binding.writesSuspendedForDetachedFrontendEpoch;
  }
  async waitForControlFrontend(
    kernelId: string,
    stationSnapshotId: string,
    timeoutMs = this.startTimeoutMs,
  ): Promise<"attested" | "safety-only"> {
    const binding = this.controlBinding;
    const mcp = this.mcp;
    if (
      !binding
      || binding.kernelId !== kernelId
      || binding.snapshotId !== stationSnapshotId
      || !mcp
    ) {
      throw new Error("Consent frontend attestation does not match the active control kernel and frozen Station snapshot.");
    }
    const { descriptor } = this.parseStationSnapshotAuthority(this.projectPath!, stationSnapshotId);
    const reviewedExternalSafetyProvider = (
      descriptor.safetyProvider.providerId !== SIMULATED_STATION_PROVIDER_ID
      || descriptor.safetyProvider.providerRevision !== SIMULATED_STATION_PROVIDER_REVISION
    );
    const mayUseSafetyOnlyControl = this.allowHeadlessSafetyProviderOnlyControl
      && reviewedExternalSafetyProvider;
    const deadline = Date.now() + (mayUseSafetyOnlyControl
      ? Math.min(timeoutMs, 2_000)
      : timeoutMs);
    const assertBindingActive = (): void => {
      if (this.controlBinding !== binding || this.mcp !== mcp) {
        throw new Error("Consent frontend attestation was cancelled because the active control runtime changed.");
      }
    };
    let activeCellChallengeBaseline: number | null = null;
    let activeCellReadCount = 0;
    let lastActiveCellEvidence = "no active-cell read completed";
    let lastError: unknown;
    while (Date.now() < deadline) {
      assertBindingActive();
      try {
        const frontend = unwrapMCPResult(await mcp.callUnfiltered("notebook_read_variable", {
          name: "qdevbot_instrmcp_frontend",
          detailed: true,
        }));
        if (!matchesFrontendAttestation(frontend, binding.frontendAttestationNonce)) {
          lastError = new Error("JupyterLab is running, but its InstrMCP consent toolbar has not attached to this control kernel.");
        } else {
          // The bridge can retain a valid-looking snapshot briefly after its
          // owning iframe/comm has gone away. Let any attach-time snapshot age
          // out, then require a fresh frontend round-trip. Otherwise a cached
          // cell can authorize Control while the first real add/execute request
          // is already destined for a dead comm.
          await sleep(300);
          // Use the kernel's receive time as a sequence, not browser and Node
          // wall clocks. A strictly newer receive proves that request_current
          // completed through the live Comm after this baseline. Keep the
          // baseline across polling bursts so a slow reply cannot become the
          // next burst's baseline and be chased forever.
          for (let attempt = 0; attempt < 10 && Date.now() < deadline; attempt += 1) {
            assertBindingActive();
            try {
              activeCellReadCount += 1;
              lastActiveCellEvidence = `read=${activeCellReadCount} did not complete`;
              const activeCell = unwrapMCPResult(await mcp.callUnfiltered("notebook_read_active_cell", {
                fresh_ms: 100,
                detailed: true,
              }));
              if (activeCellChallengeBaseline !== null && matchesChallengedActiveCellFrontendSnapshot(
                activeCell,
                binding.notebookPath,
                activeCellChallengeBaseline,
              )) {
                const authority = this.getDeviceWriteBrokerStatus();
                await this.getDeviceWriteBroker().setNormalWritesAuthorized(true, {
                  expectedEpoch: authority.epoch,
                  expectedKernelId: kernelId,
                });
                assertBindingActive();
                binding.frontendMode = "attested";
                return "attested";
              }
              const receivedAt = activeCellFrontendSnapshotReceivedAt(activeCell, binding.notebookPath);
              if (activeCellChallengeBaseline === null && receivedAt !== null) {
                activeCellChallengeBaseline = receivedAt;
              }
              const activeCellRecord = activeCell && typeof activeCell === "object" && !Array.isArray(activeCell)
                ? activeCell as Record<string, unknown>
                : null;
              const rawReceivedAt = activeCellRecord?.frontend_snapshot_received_at_ms;
              lastActiveCellEvidence = [
                `reads=${activeCellReadCount}`,
                `baseline=${activeCellChallengeBaseline ?? "none"}`,
                `received=${Number.isSafeInteger(rawReceivedAt) ? String(rawReceivedAt) : "invalid"}`,
                `notebookMatch=${String(activeCellRecord?.notebook_path === binding.notebookPath)}`,
                `stale=${typeof activeCellRecord?.is_stale === "boolean" ? String(activeCellRecord.is_stale) : "invalid"}`,
              ].join(", ");
              lastError = new Error("JupyterLab attested, but its active-cell bridge has not delivered a challenge-new snapshot for the control notebook.");
            } catch (error) {
              assertBindingActive();
              lastError = error;
            }
            if (attempt < 9) await sleep(activeCellChallengeBaseline === null ? 25 : 125);
          }
        }
      } catch (error) {
        assertBindingActive();
        lastError = error;
      }
      await sleep(250);
    }
    if (mayUseSafetyOnlyControl) {
      if (this.getDeviceWriteBrokerStatus().normalWritesAuthorized) {
        throw new Error("Safety-only control cannot begin while normal device writes are authorized.");
      }
      assertBindingActive();
      binding.frontendMode = "safety-only";
      return "safety-only";
    }
    throw new Error(
      `InstrMCP consent frontend attestation timed out; hardware execution remains blocked: ${lastError instanceof Error ? lastError.message : String(lastError)} Active-cell evidence: ${lastActiveCellEvidence}.`,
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
      if (activeControlBinding.frontendMode === "safety-only") {
        if (this.getDeviceWriteBrokerStatus().normalWritesAuthorized) {
          readinessFailures.push("Safety-only control has an invalid normal-write authorization.");
        }
      } else if (!matchesFrontendAttestation(frontendRecord, activeControlBinding.frontendAttestationNonce)) {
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
      const providerFailures: string[] = [];
      if (
        !(
          descriptor.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
          && descriptor.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION
        )
        && !(
          descriptor.safetyProvider.providerId === DECLARATIVE_STATION_SAFETY_PROVIDER_ID
          && descriptor.safetyProvider.providerRevision === DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION
        )
      ) {
        const provider = await this.providerForSnapshotId(scope.stationSnapshotId);
        const providerHealth = await this.callSafetyProviderWithDeadline(
          "checkHealth",
          () => provider.checkHealth(scope.stationSnapshotId, false),
        );
        if (!providerHealth || typeof providerHealth.healthy !== "boolean" || !Array.isArray(providerHealth.readbacks)) {
          providerFailures.push("Reviewed Station safety provider returned a malformed health result.");
        } else if (!providerHealth.healthy) {
          providerFailures.push("Reviewed Station safety provider did not verify its safe health rule.");
        }
      }
      const identityFailures: string[] = [];
      if (
        receiptIsValid
        && readinessFailures.length === 0
        && readbackFailures.length === 0
        && inventoryFailures.length === 0
        && providerFailures.length === 0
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
          ...providerFailures,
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

  async readLiveObservability(
    stationSnapshotId: string,
    additionalReadbacks: Array<{ instrument: string; parameter: string }> = [],
  ): Promise<DesktopLiveObservabilitySnapshot> {
    if (!this.mcp) throw new Error("InstrMCP is not bound to the control kernel.");
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const suspended = this.controlBinding;
    if (suspended?.writesSuspendedForDetachedFrontendEpoch !== undefined && await this.consentPageAttached(this.mcp, suspended)) {
      await this.resumeWritesForReattachedFrontend(suspended).catch(() => undefined);
    }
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
    const additionalQueries = additionalReadbacks
      .filter((query) => !declaredQueries.some((declared) => (
        declared.instrument === query.instrument && declared.parameter === query.parameter
      )))
      .map((query) => ({ ...query, fresh: true as const }));
    let additionalResult: unknown[] = [];
    if (additionalQueries.length > 0) {
      try {
        const observed = await this.readFreshReadbacks(additionalQueries);
        const entries = Array.isArray(observed.result) ? observed.result : [observed.result];
        additionalResult = entries.filter((entry) => !(
          entry && typeof entry === "object" && typeof (entry as { error?: unknown }).error === "string"
        ));
      } catch {
        // Optional Dashboard readings are best-effort and must not tear down
        // the required Station health/measurement observability stream.
      }
    }
    const readings = normalizeLiveReadbacks([
      ...(Array.isArray(readbackResult) ? readbackResult : [readbackResult]),
      ...additionalResult,
    ]);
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

  requestGracefulStop(_experimentId: string): Promise<{ taskStatus: string }> {
    const operation = (async () => {
      const client = this.instrMcpClient ?? this.mcp;
      if (!client) throw new Error("InstrMCP is not bound to the control runtime.");
      const readStatus = async (): Promise<unknown> => {
        const status = unwrapMCPResult(await this.callMeasureItWithDeadline(
          client,
          "measureit_get_status",
          { detailed: true },
          "status",
        ));
        this.assertSuccessfulMeasureItResult(status, "status");
        return status;
      };
      let status = await readStatus();
      if (!this.activeMeasureItWork(status).length) return { taskStatus: "stopped" };

      const kill = unwrapMCPResult(await this.callMeasureItWithDeadline(
        client,
        "measureit_kill_sweep",
        { all: true, detailed: true },
        "kill",
      ));
      this.assertSuccessfulMeasureItResult(kill, "kill");
      for (let statusCall = 2; statusCall <= MEASUREIT_STOP_STATUS_CALL_LIMIT; statusCall += 1) {
        await sleep(MEASUREIT_STOP_POLL_MS);
        status = await readStatus();
        if (!this.activeMeasureItWork(status, false).length) return { taskStatus: "stopped" };
      }
      const remaining = this.activeMeasureItWork(status, false);
      throw new Error(`MeasureIt did not become quiescent; active work remains: ${remaining.join(", ")}.`);
    })();
    // The caller still receives the original rejecting Promise. Installing a
    // handler immediately prevents timer-driven bounded polling from becoming
    // an unhandled rejection before a caller attaches its own observer.
    void operation.catch(() => {});
    return operation;
  }

  async runSafetyFinalization(
    stationSnapshotId: string,
    options: { preserveDeclaredState: boolean; operationId: string },
  ): Promise<{
    operationId: string;
    safe: true;
    safetyRuleId: string;
    finalReadbacks: Record<string, unknown>;
    finalReadbackEvidence: DesktopStationSafetyReadback[];
    stepResults: Array<DesktopStationSafetyStep & { phase: "finalize" | "read-final"; detail: string }>;
  }> {
    const safetyOperationStartedAt = Date.now();
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const { descriptor } = this.parseStationSnapshotAuthority(this.projectPath, stationSnapshotId);
    if (options.preserveDeclaredState && descriptor.safetyProvider.preserveStateSupported !== true) {
      throw new Error("preserveDeclaredState is unsupported by the exact frozen Station safety authority.");
    }
    const safetyWriteAuthority = await this.revokeDeviceWrites(options.operationId);
    const provider = await this.providerForSnapshotId(stationSnapshotId);
    const finalized = requireSafetyStepEnvelope(await this.callSafetyProviderWithDeadline(
      "finalize",
      () => safetyWriteAuthority.dispatch(
        () => provider.finalize(options.operationId, options.preserveDeclaredState),
        "station-safety-provider",
      ),
      this.safetyProviderPhaseTimeoutMs(descriptor),
    ), "finalize");
    this.assertProviderOperationId(finalized.operationId, options.operationId, "finalize");
    this.throwForFailedSafetySteps(
      finalized.steps,
      "finalize",
      "Station safety finalization",
      options.operationId,
    );
    const stepResults: Array<DesktopStationSafetyStep & { phase: "finalize" | "read-final"; detail: string }> = finalized.steps.map((step) => ({
      phase: "finalize" as const,
      stepId: step.stepId,
      status: step.status,
      detail: step.detail ?? `finalize ${step.status}`,
    }));
    const final = requireFinalReadbackEnvelope(await this.callSafetyProviderWithDeadline(
      "read-final",
      () => provider.readFinal(options.operationId),
      this.safetyProviderPhaseTimeoutMs(descriptor),
    ), descriptor.safetyProvider.finalReadbacks, safetyOperationStartedAt,
    descriptor.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
      && descriptor.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION);
    this.assertProviderOperationId(final.operationId, options.operationId, "read-final");
    stepResults.push({
      phase: "read-final",
      stepId: "read-final",
      status: "completed",
      detail: `Captured ${final.readbacks.length} final readback${final.readbacks.length === 1 ? "" : "s"}.`,
    });
    return {
      operationId: options.operationId,
      safe: true,
      safetyRuleId: final.ruleId,
      finalReadbacks: this.readbackRecord(final.readbacks),
      finalReadbackEvidence: structuredClone(final.readbacks),
      stepResults,
    };
  }

  async previewSafetyFinalization(
    stationSnapshotId: string,
    options: { preserveDeclaredState: boolean },
  ): Promise<{
    preserveDeclaredStateAllowed: boolean;
    authoritySha256: string;
    providerId: string;
    providerRevision: string;
  }> {
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const { snapshot, descriptor } = this.parseStationSnapshotAuthority(this.projectPath, stationSnapshotId);
    if (options.preserveDeclaredState && descriptor.safetyProvider.preserveStateSupported !== true) {
      throw new Error("preserveDeclaredState is unsupported by the exact frozen Station safety authority.");
    }
    await this.providerForSnapshotId(stationSnapshotId);
    const authority = descriptor.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
      && descriptor.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION
      ? createBundledSimulatorSafetyAuthority({
          stationId: snapshot.stationId,
          stationRevisionId: snapshot.stationRevisionId ?? snapshot.snapshotId,
          snapshotId: snapshot.snapshotId,
          manifestSha256: createHash("sha256").update(readStableRegularFile(snapshot.manifestPath, "Frozen Station manifest")).digest("hex"),
          runtimeFingerprintHash: snapshot.runtimeFingerprintHash
            ?? createHash("sha256").update(JSON.stringify({ interpreter: snapshot.interpreter, dependencies: snapshot.dependencies })).digest("hex"),
          endpointIdentitySha256: createHash("sha256").update(JSON.stringify(snapshot.endpoint)).digest("hex"),
        })
      : this.stationSafetyAuthority(snapshot, descriptor);
    return {
      preserveDeclaredStateAllowed: descriptor.safetyProvider.preserveStateSupported === true,
      authoritySha256: canonicalStationSafetyAuthorityHash(authority),
      providerId: descriptor.safetyProvider.providerId,
      providerRevision: descriptor.safetyProvider.providerRevision,
    };
  }

  async requestEmergencyStop(
    stationSnapshotId: string,
    options: { operationId: string; reason?: string },
  ): Promise<{
    operationId: string;
    safe: true;
    safetyRuleId: string;
    finalReadbacks: Record<string, unknown>;
    finalReadbackEvidence: DesktopStationSafetyReadback[];
    stepResults: Array<DesktopStationSafetyStep & { phase: "abort" | "finalize" | "read-final"; detail: string }>;
  }> {
    void options.reason;
    const safetyOperationStartedAt = Date.now();
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const safetyWriteAuthority = await this.revokeDeviceWrites(options.operationId);
    const { descriptor } = this.parseStationSnapshotAuthority(this.projectPath, stationSnapshotId);
    const provider = await this.providerForSnapshotId(stationSnapshotId);
    type Phase = "abort" | "finalize" | "read-final";
    type StepEvidence = DesktopStationSafetyStep & { phase: Phase; detail: string };
    const stepResults: StepEvidence[] = [];
    let firstFailure: string | null = null;
    const recordSteps = (phase: Phase, steps: DesktopStationSafetyStep[]) => {
      for (const step of steps) {
        const evidence: StepEvidence = {
          phase,
          stepId: step.stepId,
          status: step.status,
          detail: step.detail ?? `${phase} ${step.status}`,
        };
        stepResults.push(evidence);
        if (step.status !== "completed" && firstFailure === null) firstFailure = evidence.detail;
      }
    };
    const recordException = (phase: Phase, error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      const timedOut = error instanceof SafetyProviderPhaseTimeoutError;
      stepResults.push({
        phase,
        stepId: timedOut ? `${phase}.timeout` : `${phase}.exception`,
        status: timedOut ? "timed-out" : "failed",
        detail,
      });
      if (firstFailure === null) firstFailure = detail;
    };
    const throwWithEvidence = (message: string): never => {
      const error = new Error(message) as Error & { operationId: string; stepResults: StepEvidence[] };
      error.operationId = options.operationId;
      error.stepResults = structuredClone(stepResults);
      throw error;
    };

    try {
      const result = requireSafetyStepEnvelope(await this.callSafetyProviderWithDeadline(
        "abort",
        () => provider.abort(options.operationId),
        this.safetyProviderPhaseTimeoutMs(descriptor),
      ), "abort");
      this.assertProviderOperationId(result.operationId, options.operationId, "abort");
      recordSteps("abort", result.steps);
    } catch (error) {
      recordException("abort", error);
      if (error instanceof MalformedSafetyProviderEnvelopeError) throwWithEvidence(error.message);
    }
    try {
      const result = requireSafetyStepEnvelope(await this.callSafetyProviderWithDeadline(
        "finalize",
        () => safetyWriteAuthority.dispatch(
          () => provider.finalize(options.operationId, false),
          "station-safety-provider",
        ),
        this.safetyProviderPhaseTimeoutMs(descriptor),
      ), "finalize");
      this.assertProviderOperationId(result.operationId, options.operationId, "finalize");
      recordSteps("finalize", result.steps);
    } catch (error) {
      recordException("finalize", error);
      if (error instanceof MalformedSafetyProviderEnvelopeError) throwWithEvidence(error.message);
    }

    let finalReadbacks: Record<string, unknown> = {};
    let finalReadbackEvidence: DesktopStationSafetyReadback[] = [];
    let safetyRuleId = "";
    try {
      const result = requireFinalReadbackEnvelope(await this.callSafetyProviderWithDeadline(
        "read-final",
        () => provider.readFinal(options.operationId),
        this.safetyProviderPhaseTimeoutMs(descriptor),
      ), descriptor.safetyProvider.finalReadbacks, safetyOperationStartedAt,
      descriptor.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
        && descriptor.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION);
      this.assertProviderOperationId(result.operationId, options.operationId, "read-final");
      finalReadbacks = this.readbackRecord(result.readbacks);
      finalReadbackEvidence = structuredClone(result.readbacks);
      safetyRuleId = result.ruleId;
      stepResults.push({
        phase: "read-final",
        stepId: "read-final",
        status: "completed",
        detail: `Captured ${result.readbacks.length} final readback${result.readbacks.length === 1 ? "" : "s"}.`,
      });
    } catch (error) {
      recordException("read-final", error);
      if (error instanceof MalformedSafetyProviderEnvelopeError) throwWithEvidence(error.message);
    }

    if (firstFailure !== null) {
      throwWithEvidence(`Emergency Stop provider failed: ${firstFailure}`);
    }
    return {
      operationId: options.operationId,
      safe: true,
      safetyRuleId,
      finalReadbacks,
      finalReadbackEvidence,
      stepResults,
    };
  }

  async verifySafetyState(stationSnapshotId: string): Promise<{
    safe: boolean;
    failedInstruments: string[];
    readbacks: Record<string, unknown>;
    verificationEvidence?: unknown;
    provider?: {
      providerId: string;
      providerRevision: string;
      authorization: "verified";
      packageIntegrity: "verified";
    };
  }> {
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const { snapshot, descriptor } = this.parseStationSnapshotAuthority(this.projectPath, stationSnapshotId);
    if (this.ownsStationSafetyProviderRegistry
      && snapshot.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
      && snapshot.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION) {
      return this.requireSimulatedProvider(snapshot).then((provider) => provider.verifySafetyState());
    }
    const provider = await this.providerForSnapshotId(stationSnapshotId);
    const health = isDeclarativeStationSafetyDescriptor(descriptor)
      ? await this.callSafetyProviderWithDeadline(
          "checkHealth",
          async () => {
            const result = await this.executeDeclarativeStationSafety(
              snapshot,
              descriptor,
              "verify",
              `verify:${stationSnapshotId}`,
            );
            return {
              healthy: result.safe,
              readbacks: result.readbacks,
              verificationEvidence: {
                providerId: provider.providerId,
                providerRevision: provider.providerRevision,
                healthy: result.safe,
                readbacks: result.readbacks,
                ruleId: result.ruleId,
              },
            };
          },
          this.safetyProviderPhaseTimeoutMs(descriptor),
        )
      : await this.callSafetyProviderWithDeadline(
          "checkHealth",
          () => provider.checkHealth(stationSnapshotId, false),
          this.safetyProviderPhaseTimeoutMs(descriptor),
        );
    if (!health || typeof health.healthy !== "boolean" || !Array.isArray(health.readbacks)) {
      throw new Error("Reviewed Station safety provider returned a malformed health result.");
    }
    if (health.verificationEvidence !== undefined) {
      if (!health.verificationEvidence || typeof health.verificationEvidence !== "object" || Array.isArray(health.verificationEvidence)) {
        throw new Error("Reviewed Station safety provider returned malformed verification evidence.");
      }
      const evidence = health.verificationEvidence as Record<string, unknown>;
      if (
        evidence.providerId !== provider.providerId
        || evidence.providerRevision !== provider.providerRevision
        || evidence.healthy !== health.healthy
        || canonicalJson(evidence.readbacks) !== canonicalJson(health.readbacks)
      ) throw new Error("Reviewed Station safety provider verification evidence does not bind its health result.");
    }
    return {
      safe: health.healthy,
      failedInstruments: health.healthy
        ? []
        : [...new Set(health.readbacks.map((readback) => readback.instrument))],
      readbacks: this.readbackRecord(health.readbacks),
      ...(health.verificationEvidence === undefined
        ? {}
        : { verificationEvidence: structuredClone(health.verificationEvidence) }),
      provider: {
        providerId: provider.providerId,
        providerRevision: provider.providerRevision,
        authorization: "verified",
        packageIntegrity: "verified",
      },
    };
  }

  async authorizeStationSafetyProvider(
    stationSnapshotId: string,
    confirmation?: { confirmed: true; manualEvidenceSha256: string },
  ): Promise<{
    authorizationId: string;
    authoritySha256: string;
    manualEvidenceSha256: string;
    providerId: string;
    providerRevision: string;
    issued: boolean;
  }> {
    if (!this.projectPath || !this.configDirectory) {
      throw new Error("Trusted Project and QDevBot config are required for Station safety authorization.");
    }
    const { snapshot, descriptor } = this.parseStationSnapshotAuthority(this.projectPath, stationSnapshotId);
    if (
      descriptor.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
      && descriptor.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION
    ) {
      throw new Error("The bundled simulated Station does not require a manual safety authorization.");
    }
    const authority = this.stationSafetyAuthority(snapshot, descriptor);
    const provider = isDeclarativeStationSafetyDescriptor(descriptor)
      ? new DesktopDeclarativeStationSafetyProvider(
          snapshot.snapshotId,
          (mode, operationId) => this.executeDeclarativeStationSafety(snapshot, descriptor, mode, operationId),
        )
      : (await loadReviewedStationSafetyProviderPackage({
          configDirectory: this.configDirectory,
          providerId: authority.providerId,
          providerRevision: authority.providerRevision,
          implementationSha256: authority.providerImplementationSha256,
          host: this.requireStationOwnedVirtualStateHost().providerHost,
        })).provider;
    const health = await this.callSafetyProviderWithDeadline(
      "checkHealth",
      () => provider.checkHealth(stationSnapshotId, false),
      this.safetyProviderPhaseTimeoutMs(descriptor),
    );
    this.requireExactProviderHealth(health, authority.healthReadbacks);
    const service = new DesktopStationSafetyProviderAuthorizationService({
      configDirectory: this.configDirectory,
      projectPath: this.projectPath,
    });
    const existing = service.find(authority);
    const evidence = existing ?? (() => {
      if (!confirmation) {
        throw new Error(
          "Confirm that this virtual or laboratory Station passed its safety acceptance check and provide the acceptance record before starting control.",
        );
      }
      return service.issue({
        authority,
        manualEvidenceSha256: confirmation.manualEvidenceSha256,
        confirmed: confirmation.confirmed,
      });
    })();
    return {
      authorizationId: evidence.authorization.authorizationId,
      authoritySha256: evidence.authorization.authoritySha256,
      manualEvidenceSha256: evidence.authorization.manualEvidenceSha256,
      providerId: evidence.authorization.providerId,
      providerRevision: evidence.authorization.providerRevision,
      issued: existing === null,
    };
  }

  private requireExactProviderHealth(
    value: Awaited<ReturnType<DesktopStationSafetyProvider["checkHealth"]>>,
    expected: DesktopStationSafetyReadback[],
  ): void {
    if (!value || typeof value !== "object" || typeof value.healthy !== "boolean" || !Array.isArray(value.readbacks)) {
      throw new Error("Reviewed Station safety provider returned a malformed health result.");
    }
    const actualNames = value.readbacks.map((readback) => {
      if (
        !readback || typeof readback !== "object"
        || typeof readback.instrument !== "string"
        || typeof readback.parameter !== "string"
      ) throw new Error("Reviewed Station safety provider returned a malformed health readback.");
      return `${readback.instrument}.${readback.parameter}`;
    }).sort();
    const expectedNames = expected.map(({ instrument, parameter }) => `${instrument}.${parameter}`).sort();
    if (
      new Set(actualNames).size !== actualNames.length
      || actualNames.length !== expectedNames.length
      || actualNames.some((name, index) => name !== expectedNames[index])
    ) {
      throw new Error("Reviewed Station safety provider health readbacks do not exactly match the frozen control descriptor.");
    }
    if (!value.healthy) {
      throw new Error("Reviewed Station safety provider did not verify a safe health state; safety authorization was not issued.");
    }
  }

  private callSafetyProviderWithDeadline<T>(
    phase: "abort" | "finalize" | "read-final" | "checkHealth",
    action: () => Promise<T>,
    timeoutMs = SAFETY_PROVIDER_PHASE_TIMEOUT_MS,
  ): Promise<T> {
    return new Promise<T>((resolveCall, rejectCall) => {
      const timer = setTimeout(
        () => rejectCall(new SafetyProviderPhaseTimeoutError(phase, timeoutMs)),
        timeoutMs,
      );
      let operation: Promise<T>;
      try {
        operation = action();
      } catch (error) {
        clearTimeout(timer);
        rejectCall(error);
        return;
      }
      void operation.then(
        (value) => {
          clearTimeout(timer);
          resolveCall(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          rejectCall(error);
        },
      );
    });
  }

  private safetyProviderPhaseTimeoutMs(descriptor: DesktopStationControlDescriptorV1): number {
    // Production deadlines are fixed. Only the bounded (5-60 s) override,
    // accepted in a test process alone, can replace them.
    return this.testSafetyProviderPhaseTimeoutMs
      ?? (isDeclarativeStationSafetyDescriptor(descriptor)
        ? DECLARATIVE_SAFETY_PROVIDER_PHASE_TIMEOUT_MS
        : SAFETY_PROVIDER_PHASE_TIMEOUT_MS);
  }

  private async executeDeclarativeStationSafety(
    snapshot: DesktopStationSnapshot,
    descriptor: DesktopStationControlDescriptorV1,
    mode: "health" | "safety" | "verify",
    operationId: string,
  ): Promise<DesktopDeclarativeSafetyExecutionResult> {
    if (!isDeclarativeStationSafetyDescriptor(descriptor)) {
      throw new Error("The Station does not contain a valid built-in declarative safety plan.");
    }
    if (mode === "safety" && this.controlBinding?.snapshotId === snapshot.snapshotId) {
      await this.stopKernel(this.controlBinding.kernelId, { preserveSessionAuthority: true });
    } else if (this.controlBinding?.snapshotId === snapshot.snapshotId) {
      throw new Error("Independent declarative safety verification cannot open the Station while its control kernel is active.");
    }
    const safetyPythonPath = this.resolveControlPythonPath?.(snapshot) ?? this.pythonPath;
    return runDeclarativeStationSafety({
      pythonPath: safetyPythonPath,
      executionPayload: captureFrozenStationExecutionPayload(snapshot),
      descriptor,
      mode,
      operationId,
    });
  }

  private async providerForSnapshotId(stationSnapshotId: string): Promise<DesktopStationSafetyProvider> {
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const { snapshot, descriptor } = this.parseStationSnapshotAuthority(this.projectPath, stationSnapshotId);
    if (
      snapshot.safetyProvider.providerId !== descriptor.safetyProvider.providerId
      || snapshot.safetyProvider.providerRevision !== descriptor.safetyProvider.providerRevision
    ) {
      throw new Error("The frozen Station safety provider tuple does not match its exact control descriptor authority.");
    }
    if (
      snapshot.safetyProvider.providerId === DECLARATIVE_STATION_SAFETY_PROVIDER_ID
      && snapshot.safetyProvider.providerRevision === DECLARATIVE_STATION_SAFETY_PROVIDER_REVISION
    ) {
      if (!isDeclarativeStationSafetyDescriptor(descriptor)) {
        throw new Error("The frozen Station declarative safety descriptor is malformed.");
      }
      const authority = this.stationSafetyAuthority(snapshot, descriptor);
      const evidence = this.findStationSafetyAuthorization(authority);
      if (!evidence || !this.verifyStationSafetyAuthorization(
        authority,
        evidence.authorization,
        evidence.receipt,
      )) {
        throw new Error("No exact reviewed authorization exists for this Station's built-in safety plan.");
      }
      return new DesktopDeclarativeStationSafetyProvider(
        snapshot.snapshotId,
        (mode, operationId) => this.executeDeclarativeStationSafety(snapshot, descriptor, mode, operationId),
      );
    }
    if (snapshot.safetyProvider.providerId === DECLARATIVE_STATION_SAFETY_PROVIDER_ID) {
      throw new Error(
        "This Experiment's frozen built-in safety plan is from an older revision and cannot prove the current Station safe. Finish and authorize a corrected compatible Station revision, run its isolated Driver check, then select it as the Recovery safety authority.",
      );
    }
    if (
      snapshot.safetyProvider.providerId === SIMULATED_STATION_PROVIDER_ID
      && snapshot.safetyProvider.providerRevision === SIMULATED_STATION_PROVIDER_REVISION
    ) {
      if (!this.stationSafetyProviderRegistry.isInstalled(
        snapshot.safetyProvider.providerId,
        snapshot.safetyProvider.providerRevision,
      ) && this.ownsStationSafetyProviderRegistry) {
        this.stationSafetyProviderRegistry.registerBundledSimulator(
          new DesktopSimulatedStationSafetyProvider(
            await this.requireSimulatedProvider(snapshot),
            this.safetyProviderPhaseTimeoutMs(descriptor),
          ),
        );
      }
      const authority = createBundledSimulatorSafetyAuthority({
        stationId: snapshot.stationId,
        stationRevisionId: snapshot.stationRevisionId ?? snapshot.snapshotId,
        snapshotId: snapshot.snapshotId,
        manifestSha256: createHash("sha256").update(readFileSync(snapshot.manifestPath)).digest("hex"),
        runtimeFingerprintHash: snapshot.runtimeFingerprintHash
          ?? createHash("sha256").update(JSON.stringify({ interpreter: snapshot.interpreter, dependencies: snapshot.dependencies })).digest("hex"),
        endpointIdentitySha256: createHash("sha256").update(JSON.stringify(snapshot.endpoint)).digest("hex"),
      });
      const provider = this.stationSafetyProviderRegistry.resolve(authority);
      if (provider) return provider;
      throw new Error(
        `The frozen simulated Station authority does not resolve to the exact bundled provider revision ${snapshot.safetyProvider.providerRevision}.`,
      );
    }

    const authority = this.stationSafetyAuthority(snapshot, descriptor);
    const evidence = this.findStationSafetyAuthorization(authority);
    if (!evidence) {
      throw new Error(`No exact audited Desktop safety authorization exists for ${snapshot.safetyProvider.providerId}@${snapshot.safetyProvider.providerRevision}.`);
    }
    if (
      !this.stationSafetyProviderRegistry.isInstalled(authority.providerId, authority.providerRevision)
      && this.ownsStationSafetyProviderRegistry
    ) {
      if (!this.configDirectory) {
        throw new Error("Trusted QDevBot config is required to load a reviewed Station safety provider package.");
      }
      const loaded = await loadReviewedStationSafetyProviderPackage({
        configDirectory: this.configDirectory,
        providerId: authority.providerId,
        providerRevision: authority.providerRevision,
        implementationSha256: authority.providerImplementationSha256,
        host: this.requireStationOwnedVirtualStateHost().providerHost,
      });
      this.stationSafetyProviderRegistry.register({
        provider: loaded.provider,
        implementationSha256: loaded.implementationSha256,
        provenance: loaded.provenance,
      });
    }
    const provider = this.stationSafetyProviderRegistry.resolve(authority, evidence);
    if (provider) return provider;
    throw new Error(
      `No exact audited Desktop safety provider is registered for ${snapshot.safetyProvider.providerId}@${snapshot.safetyProvider.providerRevision}.`,
    );
  }

  private findStationSafetyAuthorization(authority: DesktopStationSafetyProviderAuthority) {
    if (!this.projectPath) return null;
    if (this.configDirectory) {
      const scoped = new DesktopStationSafetyProviderAuthorizationService({
        configDirectory: this.configDirectory,
        projectPath: this.projectPath,
      });
      const projectEvidence = scoped.find(authority);
      if (projectEvidence) return projectEvidence;
      const trustedEvidence = new DesktopStationSafetyProviderAuthorizationService(
        join(this.configDirectory, "station-safety"),
      ).find(authority);
      if (trustedEvidence) return trustedEvidence;
    }
    // Explicitly supplied registries may own an independent verifier. Read a
    // legacy Project-scoped evidence record only when it already exists; the
    // registry's verifier still decides whether that evidence is authoritative.
    const legacyStorage = join(this.projectPath, ".qdevbot", "station-safety-authorizations");
    if (
      !this.ownsStationSafetyProviderRegistry
      && existsSync(join(legacyStorage, ".station-safety-host-key"))
      && existsSync(join(legacyStorage, "authorizations"))
    ) {
      return new DesktopStationSafetyProviderAuthorizationService(legacyStorage).find(authority);
    }
    return null;
  }

  private verifyStationSafetyAuthorization(
    authority: DesktopStationSafetyProviderAuthority,
    authorization: DesktopStationSafetyAuthorization,
    receipt: DesktopStationSafetyAuthorizationReceipt,
  ): boolean {
    if (!this.projectPath || !this.configDirectory) return false;
    const scoped = new DesktopStationSafetyProviderAuthorizationService({
      configDirectory: this.configDirectory,
      projectPath: this.projectPath,
    });
    if (scoped.verify(authority, authorization, receipt)) return true;
    return new DesktopStationSafetyProviderAuthorizationService(
      join(this.configDirectory, "station-safety"),
    ).verify(authority, authorization, receipt);
  }

  private stationSafetyAuthority(
    snapshot: DesktopStationSnapshot,
    descriptor: DesktopStationControlDescriptorV1,
  ): DesktopStationSafetyProviderAuthority {
    if (!snapshot.stationRevisionId || !snapshot.runtimeFingerprintHash) {
      throw new Error("The frozen Station snapshot is missing reviewed safety authority bindings.");
    }
    return {
      schemaVersion: "qdevbot.station-safety-authority/1",
      stationId: snapshot.stationId,
      stationRevisionId: snapshot.stationRevisionId,
      snapshotId: snapshot.snapshotId,
      manifestSha256: createHash("sha256").update(readFileSync(snapshot.manifestPath)).digest("hex"),
      stationYamlSha256: snapshot.profileHash,
      controlDescriptorSha256: snapshot.controlDescriptorHash,
      runtimeFingerprintHash: snapshot.runtimeFingerprintHash,
      endpointIdentitySha256: createHash("sha256").update(JSON.stringify(snapshot.endpoint)).digest("hex"),
      credentialRef: snapshot.endpoint.credentialRef ?? null,
      providerId: descriptor.safetyProvider.providerId,
      providerRevision: descriptor.safetyProvider.providerRevision,
      providerImplementationSha256: descriptor.safetyProvider.providerRevision,
      driverSourceSha256s: snapshot.driverSources.map((source) => source.sha256).sort(),
      healthReadbacks: structuredClone(descriptor.health.readbacks),
      identityQueries: structuredClone(descriptor.health.identityQueries),
      finalReadbacks: structuredClone(descriptor.safetyProvider.finalReadbacks),
      preserveStateSupported: descriptor.safetyProvider.preserveStateSupported,
    };
  }

  private callMeasureItWithDeadline(
    client: DesktopInstrMcpClient,
    toolName: "measureit_get_status" | "measureit_kill_sweep",
    input: Record<string, unknown>,
    operation: "status" | "kill",
  ): Promise<unknown> {
    return new Promise((resolveCall, rejectCall) => {
      const timer = setTimeout(() => {
        rejectCall(new Error(
          `MeasureIt ${operation} call timed out after ${MEASUREIT_STOP_CALL_TIMEOUT_MS}ms.`,
        ));
      }, MEASUREIT_STOP_CALL_TIMEOUT_MS);
      let call: Promise<unknown>;
      try {
        call = client.callUnfiltered(toolName, input);
      } catch (error) {
        clearTimeout(timer);
        rejectCall(error);
        return;
      }
      void call.then(
        (value) => {
          clearTimeout(timer);
          resolveCall(value);
        },
        (error: unknown) => {
          clearTimeout(timer);
          rejectCall(error);
        },
      );
    });
  }

  private assertSuccessfulMeasureItResult(value: unknown, operation: "status" | "kill"): void {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const result = value as {
        success?: unknown;
        error?: unknown;
        errors?: unknown;
        results?: unknown;
      };
      const error = result.error;
      if (typeof error === "string" && error) throw new Error(`MeasureIt ${operation} failed: ${error}`);
      if (result.success === false) {
        const details: string[] = [];
        if (Array.isArray(result.errors)) {
          details.push(...result.errors.filter((item): item is string => typeof item === "string" && item.length > 0));
        }
        if (result.results && typeof result.results === "object" && !Array.isArray(result.results)) {
          for (const [sweepName, raw] of Object.entries(result.results as Record<string, unknown>)) {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
            const record = raw as { success?: unknown; error?: unknown; sweep_name?: unknown };
            if (record.success === false || typeof record.error === "string") {
              const name = typeof record.sweep_name === "string" ? record.sweep_name : sweepName;
              details.push(`${name}: ${typeof record.error === "string" ? record.error : "operation failed"}`);
            }
          }
        }
        throw new Error(`MeasureIt ${operation} failed${details.length > 0 ? `: ${[...new Set(details)].join("; ")}` : "."}`);
      }
    }
  }

  private activeMeasureItWork(value: unknown, includeTerminal = true): string[] {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("MeasureIt status response is malformed.");
    }
    const record = value as Record<string, unknown>;
    if (typeof record.active !== "boolean") throw new Error("MeasureIt status response has malformed or missing active state.");
    const sweeps = record.sweeps;
    if (!sweeps || typeof sweeps !== "object" || Array.isArray(sweeps)) {
      throw new Error("MeasureIt status response has malformed or missing sweeps.");
    }
    const activeStates = new Set(["ramping", "running", "pending", "paused"]);
    const knownStates = new Set([
      ...activeStates,
      "completed", "done", "idle", "stopped", "failed", "error", "killed", "aborted", "cancelled", "canceled",
    ]);
    let hasActiveSweep = false;
    const resources = Object.entries(sweeps as Record<string, unknown>).map(([id, raw]) => {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error(`MeasureIt status response has a malformed sweep entry: ${id}.`);
      }
      const state = (raw as { state?: unknown }).state;
      if (typeof state !== "string" || !knownStates.has(state.toLowerCase())) {
        throw new Error(`MeasureIt status response has a malformed sweep state: ${id}.`);
      }
      const active = activeStates.has(state.toLowerCase());
      if (active) hasActiveSweep = true;
      return { active, description: `${id} (${state.toLowerCase()})` };
    });
    if (record.active !== hasActiveSweep) {
      throw new Error("MeasureIt status response is ambiguous: active does not match its sweep states.");
    }
    return resources
      .filter((resource) => includeTerminal || resource.active)
      .map((resource) => resource.description);
  }

  private assertProviderOperationId(actual: string, expected: string, phase: string): void {
    if (actual !== expected) throw new Error(`Station safety provider ${phase} returned a mismatched operationId.`);
  }

  private throwForFailedSafetySteps(
    steps: DesktopStationSafetyStep[],
    phase: "abort" | "finalize" | "read-final",
    label: string,
    operationId: string,
  ): void {
    const failure = steps.find((step) => step.status !== "completed");
    if (!failure) return;
    const stepResults = steps.map((step) => ({
      phase,
      stepId: step.stepId,
      status: step.status,
      detail: step.detail ?? `${phase} ${step.status}`,
    }));
    const error = new Error(`${label} failed at ${failure.stepId}: ${failure.detail ?? failure.status}.`) as Error & {
      operationId: string;
      stepResults: typeof stepResults;
    };
    error.operationId = operationId;
    error.stepResults = stepResults;
    throw error;
  }

  private readbackRecord(readbacks: Array<{ instrument: string; parameter: string; value?: unknown }>): Record<string, unknown> {
    return Object.fromEntries(readbacks.map((readback) => [
      `${readback.instrument}.${readback.parameter}`,
      readback.value,
    ]));
  }

  private async requireSimulatedProvider(snapshot: DesktopStationSnapshot): Promise<SimulatedStationProviderService> {
    const existing = this.simulatedProviders.get(snapshot.snapshotId);
    if (existing) return existing;
    if (!this.projectPath) throw new Error("Project runtime is not bound.");
    const statePath = join(this.projectPath, ".qdevbot", "runtime", "simulators", `${snapshot.stationId}.json`);
    const provider = new SimulatedStationProviderService(statePath);
    this.simulatedProviders.set(snapshot.snapshotId, provider);
    return provider;
  }

  private requireStationOwnedVirtualStateHost(): DesktopStationOwnedVirtualStateHost {
    if (!this.stationOwnedVirtualStateHost) {
      throw new Error("Project-scoped Station-owned virtual state is unavailable.");
    }
    return this.stationOwnedVirtualStateHost;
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
  ): Promise<string> {
    const expectedBinding = `${binding.snapshotId}:${binding.nonce}`;
    const deadline = Date.now() + this.startTimeoutMs;
    let lastPhase: ControlStartupPhase = "database-load";
    while (Date.now() < deadline) {
      if (existsSync(binding.startupStatusPath)) {
        let descriptor: number | null = null;
        try {
          descriptor = openNoFollowSync(binding.startupStatusPath, constants.O_RDONLY);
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
          if (status.state === "ready") return status.mcpEndpoint!;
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
    const startupSource = readPinnedRegularFile(
      startupPath,
      startupSha256,
      "Generated control bootstrap",
    );
    await this.executeKernelSource(
      kernelId,
      startupPath,
      startupSource,
      this.startTimeoutMs,
      "Control-kernel bootstrap client",
    );
  }

  private async executeKernelSource(
    kernelId: string,
    sourceName: string,
    source: string,
    timeoutMs: number,
    label: string,
  ): Promise<void> {
    if (!this.runtimePath) throw new Error("Project runtime path is unavailable.");
    const connectionPath = join(this.runtimePath, "jupyter-runtime", `kernel-${kernelId}.json`);
    const timeoutSeconds = Math.max(1, Math.ceil(timeoutMs / 1_000));
    const runner = [
      "import pathlib, queue, sys, time",
      "from jupyter_client import BlockingKernelClient",
      "connection_path = pathlib.Path(sys.argv[1])",
      "source_name = sys.argv[2]",
      "timeout = float(sys.argv[3])",
      "deadline = time.monotonic() + timeout",
      "while not connection_path.is_file() and time.monotonic() < deadline:",
      "    time.sleep(0.05)",
      "if not connection_path.is_file():",
      "    raise RuntimeError('kernel connection file did not appear')",
      "source = sys.stdin.read()",
      "client = BlockingKernelClient(connection_file=str(connection_path))",
      "client.load_connection_file()",
      "client.start_channels()",
      "try:",
      "    last_ready_error = None",
      "    while time.monotonic() < deadline:",
      "        try:",
      "            client.wait_for_ready(timeout=min(2.0, max(0.1, deadline - time.monotonic())))",
      "            break",
      "        except RuntimeError as error:",
      "            last_ready_error = error",
      "            time.sleep(0.1)",
      "    else:",
      "        raise RuntimeError(f'kernel did not become ready: {last_ready_error}')",
      "    code = f\"exec(compile({source!r}, {source_name!r}, 'exec'), globals(), globals())\"",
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
      "            raise RuntimeError(f\"{content.get('ename', 'KernelExecutionError')}: {content.get('evalue', 'kernel command failed')}\")",
      "        break",
      "    else:",
      "        raise RuntimeError('kernel command did not return an execute reply')",
      "finally:",
      "    client.stop_channels()",
    ].join("\n");
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn(this.pythonPath, ["-c", runner, connectionPath, sourceName, String(timeoutSeconds)], {
        windowsHide: true,
        cwd: this.projectPath ?? undefined,
        env: {
          ...platformSystemEnvironment(process.env.HOME ?? process.env.USERPROFILE),
          HOME: process.env.HOME ?? process.env.USERPROFILE,
          USER: process.env.USER,
          LOGNAME: process.env.LOGNAME,
          PATH: isolatedExecutablePath(this.pythonPath),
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
      }, timeoutMs + 5_000);
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderr = `${stderr}${chunk}`.slice(-16_000);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(source, "utf8");
      child.once("error", (error) => {
        clearTimeout(timer);
        rejectPromise(new Error(`Could not launch the ${label.toLowerCase()}: ${error.message}`));
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (code === 0 && !timedOut) {
          resolvePromise();
          return;
        }
        const detail = stderr.trim() || `exit=${String(code)}, signal=${String(signal)}`;
        rejectPromise(new Error(`${label} ${timedOut ? "timed out" : "failed"}: ${detail}`));
      });
    });
  }

  private async readRuntimeAttestation(child: ChildProcess): Promise<unknown> {
    const output = child.stdio[3];
    if (!output || typeof output.on !== "function") {
      throw new Error("Jupyter child runtime attestation channel is unavailable.");
    }
    return new Promise((resolvePromise, reject) => {
      let settled = false;
      let bytes = "";
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        output.off("data", onData);
        output.off("error", onError);
        callback();
      };
      const onError = (error: Error): void => finish(() => reject(new Error(
        `Jupyter child runtime attestation channel failed: ${error.message}`,
        { cause: error },
      )));
      const onData = (chunk: Buffer | string): void => {
        bytes += chunk.toString();
        if (Buffer.byteLength(bytes) > 64 * 1024) {
          finish(() => reject(new Error("Jupyter child runtime attestation exceeded its bounded channel.")));
          return;
        }
        const newline = bytes.indexOf("\n");
        if (newline < 0) return;
        const encoded = bytes.slice(0, newline).trim();
        finish(() => {
          try {
            resolvePromise(JSON.parse(encoded));
          } catch (error) {
            reject(new Error("Jupyter child runtime attestation was not valid JSON.", { cause: error }));
          }
        });
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error("Jupyter child runtime attestation timed out.")));
      }, Math.max(100, this.startTimeoutMs - 50));
      output.on("data", onData);
      output.on("error", onError);
    });
  }

  private async acceptRuntimeAttestation(child: ChildProcess): Promise<void> {
    const input = child.stdio[4] as Writable | null | undefined;
    if (!input || typeof input.end !== "function") {
      throw new Error("Jupyter child runtime acceptance channel is unavailable.");
    }
    await new Promise<void>((resolvePromise, rejectPromise) => {
      let settled = false;
      const finish = (callback: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.off("error", onError);
        callback();
      };
      const onError = (error: Error): void => finish(() => rejectPromise(new Error(
        `Jupyter child runtime acceptance channel failed: ${error.message}`,
        { cause: error },
      )));
      const timer = setTimeout(() => finish(() => {
        input.destroy();
        rejectPromise(new Error("Jupyter child runtime acceptance timed out."));
      }), Math.max(100, this.startTimeoutMs - 50));
      input.once("error", onError);
      input.end("accepted\n", "utf8", () => finish(resolvePromise));
    });
  }

  private async terminateCandidateChild(child: ChildProcess): Promise<void> {
    // Closing the lifecycle pipe lets the candidate's watchdog end it (and, on
    // macOS/Linux, its process group) gracefully before any signal is sent.
    const lifecycle = child.stdio.at(5) as Writable | null | undefined;
    if (lifecycle && !lifecycle.destroyed) lifecycle.end();
    if (!await stopRuntimeProcessTree(child, 500, 1_000)) {
      throw new Error("Rejected JupyterLab startup candidate did not close its process handles.");
    }
  }

  private async waitForJupyter(
    baseUrl: string | null = this.baseUrl,
    token: string | null = this.token,
    child: ChildProcess | null = this.child,
  ): Promise<void> {
    if (!baseUrl || !token) throw new Error("JupyterLab startup candidate is missing its endpoint authority.");
    const deadline = Date.now() + this.startTimeoutMs;
    let lastError: unknown;
    while (Date.now() < deadline) {
      if (child && (child.exitCode !== null || child.signalCode !== null)) {
        throw new Error(`JupyterLab exited before readiness (code=${child.exitCode}, signal=${child.signalCode}).`);
      }
      try {
        await this.jupyterFetchAt(baseUrl, token, "/api/status");
        await this.jupyterFetchAt(baseUrl, token, "/api/kernelspecs");
        return;
      } catch (error) {
        lastError = error;
        await sleep(200);
      }
    }
    throw new Error(`JupyterLab did not become ready: ${lastError instanceof Error ? lastError.message : String(lastError)}`);
  }

  private async jupyterFetchAt<T = unknown>(
    baseUrl: string,
    token: string,
    path: string,
    init: RequestInit = {},
  ): Promise<T> {
    const deadline = AbortSignal.timeout(5_000);
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { Authorization: `token ${token}`, ...(init.headers ?? {}) },
      signal: init.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
    if (!response.ok) throw new Error(`Jupyter API ${init.method ?? "GET"} ${path} failed with HTTP ${response.status}.`);
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }

  private async jupyterFetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
    if (!this.baseUrl || !this.token) throw new Error("JupyterLab is not running.");
    return this.jupyterFetchAt<T>(this.baseUrl, this.token, path, init);
  }

  private async removeOrphanNotebookSessions(notebookPath: string): Promise<void> {
    const sessions = await this.jupyterFetch<JupyterSessionResponse[]>("/api/sessions");
    if (!Array.isArray(sessions)) throw new Error("Jupyter API returned an invalid Session list.");
    const ownedKernelIds = new Set(this.sessions.keys());
    for (const session of sessions) {
      const candidate = session as JupyterSessionResponse & { path?: unknown };
      if (
        candidate.path !== notebookPath
        || typeof candidate.id !== "string"
        || typeof candidate.kernel?.id !== "string"
        || ownedKernelIds.has(candidate.kernel.id)
      ) {
        continue;
      }
      await this.jupyterFetch(`/api/sessions/${encodeURIComponent(candidate.id)}`, { method: "DELETE" });
    }
  }
}
