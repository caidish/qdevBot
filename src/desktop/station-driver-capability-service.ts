import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  constants,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DesktopInstalledPackageDriverAuthority,
  DesktopRuntimeFingerprint,
} from "./contract.js";
import { resolveSelectedPythonLayout, windowsVenvBaseInterpreter } from "./runtime-environment-service.js";
import type {
  DesktopStationValueV1,
  DesktopStructuredStationV1,
} from "./station-yaml-builder-service.js";
import {
  installedPackageAuthorityMatchesRuntime,
  type RuntimeFingerprintEvidence,
} from "./runtime-environment-service.js";

const POLICY_REVISION = "qdevbot.station-driver-capability/1" as const;
const PACKAGE_POLICY_REVISION = "qdevbot.station-driver-package-capability/1" as const;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MODULE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}(?:\.[A-Za-z_][A-Za-z0-9_]{0,127})*$/;
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PARAMETER_PATH_PATTERN = /^(?:[A-Za-z_]\w*(?:\[\d+\])*)(?:\.[A-Za-z_]\w*(?:\[\d+\])*)*$/;
const CREDENTIAL_MATERIAL = /\bsk-[a-zA-Z0-9_-]{8,}\b|bearer\s+\S|(?:authorization|api[-_]?key|token|password|secret|credential)\s*[:=]\s*\S|:\/\/[^/@\s]+:[^/@\s]+@/i;
const SENSITIVE_KEY = /(?:authorization|api[-_]?key|token|password|secret|credential)/i;
const DEFAULT_SANDBOX_EXECUTABLE = "/usr/bin/sandbox-exec";
export const WINDOWS_SANDBOX_PROVIDER = "qdevbot.windows-appcontainer-job" as const;
// /4: the Job CPU budget depends on the run mode (desktop/native/windows-sandbox-host.cs:
// capability inspection 8 s, driver probe 15 s via --cpu-budget driver-probe).
export const WINDOWS_SANDBOX_POLICY_REVISION = "qdevbot.windows-appcontainer-job/4" as const;
export const WINDOWS_SANDBOX_POLICY = [
  WINDOWS_SANDBOX_POLICY_REVISION,
  "appcontainer-capabilities:none",
  "profile-scope:user-sid-sha256",
  "job-process-cpu-seconds:capability-inspection=8,driver-probe=15",
  "job-active-process-limit:1",
  "job-kill-on-close:true",
  "job-ui-restrictions:all",
  "inherited-handles:stdio-only",
  "child-environment:fixed-allowlist",
].join("\n");
type CapabilitySandboxProvider = "qdevbot.macos-seatbelt" | typeof WINDOWS_SANDBOX_PROVIDER;
export interface CapabilitySandboxAttestation {
  providerId: CapabilitySandboxProvider;
  executableSha256: string;
  policySha256: string;
}
const sandboxExecutableAttestations = new Map<string, CapabilitySandboxAttestation>();
const preparedWindowsSandboxRuntimes = new Set<string>();

function materializeFrozenCapabilityAssets(value: unknown, runRoot: string): unknown {
  if (Array.isArray(value)) return value.map((child) => materializeFrozenCapabilityAssets(child, runRoot));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>)
      .map(([key, child]) => [key, materializeFrozenCapabilityAssets(child, runRoot)]));
  }
  if (typeof value !== "string" || !isAbsolute(value)) return value;
  const source = resolve(value);
  const digest = basename(dirname(source));
  if (basename(dirname(dirname(source))) !== ".assets" || !SHA256_PATTERN.test(digest)) return value;
  const status = lstatSync(source);
  if (!status.isFile() || status.isSymbolicLink() || status.size > 128 * 1024 * 1024 || sha256(readFileSync(source)) !== digest) {
    throw new Error("Frozen Station data changed before capability inspection.");
  }
  const directory = join(runRoot, "station-assets", digest);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, basename(source));
  if (!existsSync(target)) copyFileSync(source, target);
  // Windows keeps these children inheriting from runRoot so the sandbox host
  // can add its read-only AppContainer ACE before launch.
  if (process.platform !== "win32") applyPrivateMode(target, 0o600);
  return target;
}

export type DesktopStationDriverCapabilityFailureCode =
  | "source-import-failed"
  | "not-qcodes-instrument"
  | "constructor-failed"
  | "external-io-attempt"
  | "depth-budget"
  | "item-budget"
  | "output-budget"
  | "timeout"
  | "protocol-failed"
  | "sandbox-unavailable"
  | "sensitive-metadata"
  | "snapshot-failed"
  | "traversal-failed";

export type DesktopStationDriverCapabilityAttemptKind =
  | "file-read"
  | "file-write"
  | "device"
  | "network"
  | "subprocess"
  | "dynamic-code"
  | "external-io";

export interface DesktopStationDriverCapabilityAttempt {
  kind: DesktopStationDriverCapabilityAttemptKind;
  operation: string;
  targetSha256?: string;
}

export interface DesktopStationDriverParameterCapability {
  path: string;
  name: string;
  fullName?: string;
  kind: "parameter" | "delegate" | "multi" | "array";
  label?: string;
  unit?: string;
  gettable: boolean;
  settable: boolean;
  snapshotGet: boolean;
  snapshotValue: boolean;
  snapshotExclude: boolean;
  validator?: {
    kind: string;
    min?: number;
    max?: number;
    allowedValues?: Array<string | number | boolean | null>;
  };
  delegateSourceFullName?: string;
  outputCount?: number;
  outputShapes?: number[][];
  outputLabels?: string[];
  outputUnits?: string[];
}

export interface DesktopStationDriverCapabilityInventoryV1 {
  schemaVersion: typeof POLICY_REVISION;
  inventoryId: string;
  driverRevisionId: string;
  sourceSha256: string;
  reviewId: string;
  runtimeFingerprintHash: string;
  qcodesVersion: string;
  structuredModelSha256: string;
  structuredInstrumentSha256: string;
  instrumentName: string;
  sandbox: {
    providerId: CapabilitySandboxProvider;
    sandboxExecutablePath: string;
    sandboxExecutableSha256: string;
    policySha256: string;
    workerSha256: string;
    attested: true;
  };
  policySha256: string;
  workerSha256: string;
  observedAt: string;
  observationStatus: "observed" | "failed";
  /** Candidate code shares the observer process, so a clean exit is not an authenticated inventory completion. */
  trustedInventoryCompletion: false;
  complete: false;
  runtimeVerified: false;
  instrumentInstantiated: boolean;
  snapshotUpdateFalse: boolean;
  externalIoAllowed: false;
  parameters: DesktopStationDriverParameterCapability[];
  submodules: Array<{ path: string; kind: "submodule" | "channel-container" | "channel" }>;
  attempts: DesktopStationDriverCapabilityAttempt[];
  attemptsTruncated: boolean;
  issues: string[];
  truncation: "depth" | "items" | "output" | null;
  failureCode?: DesktopStationDriverCapabilityFailureCode;
  /** Untrusted runtime observations for explicit human review only. */
  suggestedParameterPaths: string[];
  /** Always empty on an observation. Only a separate exact review may grant an allowlist. */
  allowedParameterPaths: string[];
}

export interface DesktopStationDriverObservedParameterReviewV1 {
  schemaVersion: "qdevbot.station-driver-capability-review/1";
  reviewId: string;
  inventoryId: string;
  driverRevisionId: string;
  sourceSha256: string;
  runtimeFingerprintHash: string;
  structuredModelSha256: string;
  reviewedParameterPathsSha256: string;
  reviewer: "local-user";
  confirmed: true;
  confirmedAt: string;
  allowedParameterPaths: string[];
}

export interface DesktopStationDriverCapabilityInspection {
  runtimeFingerprint: Omit<DesktopRuntimeFingerprint, "createdAt">;
  driver: {
    driverRevisionId: string;
    sourceSha256: string;
    moduleName: string;
    className: string;
    source: string;
  };
  review: {
    reviewId: string;
    driverRevisionId: string;
    sourceSha256: string;
    confirmed: true;
  };
  model: DesktopStructuredStationV1;
  structuredModelSha256: string;
  instrumentName: string;
}

export interface DesktopInstalledPackageDriverCapabilityInventoryV1 {
  schemaVersion: typeof PACKAGE_POLICY_REVISION;
  artifactKind: "installed-package";
  inventoryId: string;
  driverRevisionId: string;
  authoritySha256: string;
  attachmentReviewId: string;
  draftId: string;
  draftRevision: number;
  capabilityContextSha256: string;
  runtimeFingerprintHash: string;
  qcodesVersion: string;
  structuredModelSha256: string;
  structuredInstrumentSha256: string;
  instrumentName: string;
  sandbox: DesktopStationDriverCapabilityInventoryV1["sandbox"];
  policySha256: string;
  workerSha256: string;
  observedAt: string;
  observationStatus: "observed" | "failed";
  trustedInventoryCompletion: false;
  complete: false;
  runtimeVerified: false;
  instrumentInstantiated: boolean;
  snapshotUpdateFalse: boolean;
  externalIoAllowed: false;
  parameters: DesktopStationDriverParameterCapability[];
  submodules: Array<{ path: string; kind: "submodule" | "channel-container" | "channel" }>;
  attempts: DesktopStationDriverCapabilityAttempt[];
  attemptsTruncated: boolean;
  issues: string[];
  truncation: "depth" | "items" | "output" | null;
  failureCode?: DesktopStationDriverCapabilityFailureCode;
  suggestedParameterPaths: string[];
  allowedParameterPaths: string[];
}

export interface DesktopInstalledPackageDriverObservedParameterReviewV1 {
  schemaVersion: "qdevbot.station-driver-package-capability-review/1";
  artifactKind: "installed-package";
  reviewId: string;
  inventoryId: string;
  driverRevisionId: string;
  authoritySha256: string;
  attachmentReviewId: string;
  draftId: string;
  draftRevision: number;
  capabilityContextSha256: string;
  runtimeFingerprintHash: string;
  structuredModelSha256: string;
  reviewedParameterPathsSha256: string;
  reviewer: "local-user";
  confirmed: true;
  confirmedAt: string;
  allowedParameterPaths: string[];
}

export interface DesktopInstalledPackageDriverCapabilityInspection {
  draftId: string;
  draftRevision: number;
  capabilityContextSha256: string;
  runtimeFingerprint: Omit<DesktopRuntimeFingerprint, "createdAt">;
  driver: {
    driverRevisionId: string;
    authoritySha256: string;
    authority: DesktopInstalledPackageDriverAuthority;
  };
  attachmentReview: {
    reviewId: string;
    driverRevisionId: string;
    authoritySha256: string;
    confirmed: true;
  };
  model: DesktopStructuredStationV1;
  structuredModelSha256: string;
  instrumentName: string;
}

export interface DesktopInstalledPackageDriverReviewedCapabilityQuery {
  driverRevisionId: string;
  authoritySha256: string;
  attachmentReviewId: string;
  draftId: string;
  draftRevision: number;
  capabilityContextSha256: string;
  runtimeFingerprintHash: string;
  structuredModelSha256: string;
  instrumentName: string;
  inventoryId?: string;
  capabilityReviewId?: string;
}

export interface DesktopInstalledPackageDriverReviewedCapability {
  inventory: DesktopInstalledPackageDriverCapabilityInventoryV1;
  review: DesktopInstalledPackageDriverObservedParameterReviewV1;
}

export interface DesktopStationDriverCapabilityServiceOptions {
  storagePath?: string;
  sandboxExecutablePath?: string;
  timeoutMs?: number;
  maxDepth?: number;
  maxItems?: number;
  maxOutputBytes?: number;
  maxSourceBytes?: number;
  isPackagedManagedRuntime?: (fingerprint: RuntimeFingerprintEvidence) => boolean;
}

export interface DesktopStationDriverReviewedCapabilityQuery {
  driverRevisionId: string;
  sourceSha256: string;
  reviewId: string;
  runtimeFingerprintHash: string;
  structuredModelSha256: string;
  instrumentName: string;
}

export interface DesktopStationDriverReviewedCapability {
  inventory: DesktopStationDriverCapabilityInventoryV1;
  review: DesktopStationDriverObservedParameterReviewV1;
}

interface NormalizedInspection {
  input: DesktopStationDriverCapabilityInspection;
  pythonRealPath: string;
  runtimeRoot: string;
  baseRuntimeRoot: string;
  sitePackages: string[];
  instrument: DesktopStructuredStationV1["instruments"][number];
  structuredInstrumentSha256: string;
  constructorArguments: Record<string, unknown>;
  sandboxAttestation: CapabilitySandboxAttestation;
}

interface NormalizedInstalledPackageInspection {
  input: DesktopInstalledPackageDriverCapabilityInspection;
  pythonRealPath: string;
  runtimeRoot: string;
  baseRuntimeRoot: string;
  sitePackages: string[];
  instrument: DesktopStructuredStationV1["instruments"][number];
  structuredInstrumentSha256: string;
  constructorArguments: Record<string, unknown>;
  moduleSourcePath: string;
  sandboxAttestation: CapabilitySandboxAttestation;
}

type NormalizedCapabilityInspection = NormalizedInspection | NormalizedInstalledPackageInspection;

interface WorkerResult {
  qcodesVersion: string;
  instrumentInstantiated: boolean;
  snapshotUpdateFalse: boolean;
  parameters: DesktopStationDriverParameterCapability[];
  submodules: Array<{ path: string; kind: "submodule" | "channel-container" | "channel" }>;
  attempts: DesktopStationDriverCapabilityAttempt[];
  attemptsTruncated: boolean;
  issues: string[];
  truncation: "depth" | "items" | "output" | null;
  failureCode?: DesktopStationDriverCapabilityFailureCode;
}

const CAPABILITY_SANDBOX_PROFILE = `(version 1)
(allow default)
(deny network*)
(deny system-socket)
(deny process-fork)
(deny process-exec)
(allow process-exec (literal (param "PYTHON_REAL")))
(deny iokit*)
(deny file-read*)
(allow file-read*
  (path-ancestors (param "RUNTIME_ROOT"))
  (literal (param "RUNTIME_ROOT"))
  (subpath (param "RUNTIME_ROOT"))
  (path-ancestors (param "BASE_RUNTIME_ROOT"))
  (literal (param "BASE_RUNTIME_ROOT"))
  (subpath (param "BASE_RUNTIME_ROOT"))
  (path-ancestors (param "RUN_ROOT"))
  (literal (param "RUN_ROOT"))
  (subpath (param "RUN_ROOT"))
  (subpath "/System")
  (subpath "/usr/lib")
  (literal "/dev/random")
  (literal "/dev/urandom")
  (literal "/dev/null")
  (literal "/dev/zero"))
(deny file-write*)
(deny mach*)
(deny ipc*)
(deny process-info*)
(allow process-info-pidinfo (target self))
(deny signal)
(allow signal (target self))
(deny appleevent-send)
(deny distributed-notification-post)
(deny darwin-notification-post)
(deny system-privilege)
`;

export const CAPABILITY_WORKER = String.raw`import contextlib, hashlib, importlib, importlib.util, json, math, os, pathlib, platform, re, stat, sys

try:
    import fcntl
except ImportError:
    fcntl = None
try:
    import resource
except ImportError:
    resource = None
if os.name == 'nt':
    import ctypes, msvcrt

MAX_REQUEST_BYTES = 1024 * 1024
SAFE_PATH = re.compile(r'^(?:[A-Za-z_]\w*(?:\[\d+\])*)(?:\.[A-Za-z_]\w*(?:\[\d+\])*)*$')
SENSITIVE = re.compile(r'\bsk-[a-zA-Z0-9_-]{8,}\b|bearer\s+\S|(?:authorization|api[-_]?key|token|password|secret|credential)\s*[:=]\s*\S|://[^/@\s]+:[^/@\s]+@', re.I)

class DeniedExternalIO(BaseException): pass
class BudgetStop(BaseException): pass

def hash_file(path, limit):
    candidate = pathlib.Path(path)
    before = candidate.lstat()
    if candidate.is_symlink() or not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > limit:
        raise ValueError('unsafe input')
    if os.name != 'nt':
        digest = hashlib.sha256(candidate.read_bytes()).hexdigest()
        after = candidate.lstat()
        if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):
            raise ValueError('input changed')
        return str(candidate.resolve(strict=True)), digest
    descriptor = os.open(candidate, os.O_RDONLY)
    try:
        opened_before = os.fstat(descriptor)
        if not stat.S_ISREG(opened_before.st_mode) or opened_before.st_nlink != 1 or opened_before.st_size > limit:
            raise ValueError('unsafe input')
        chunks, remaining = [], opened_before.st_size + 1
        while remaining > 0:
            chunk = os.read(descriptor, min(remaining, 65536))
            if not chunk: break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b''.join(chunks)
        opened_after = os.fstat(descriptor)
    finally:
        os.close(descriptor)
    named_after = candidate.lstat()
    if candidate.is_symlink() or not stat.S_ISREG(named_after.st_mode) or named_after.st_nlink != 1:
        raise ValueError('input changed')
    verification_descriptor = os.open(candidate, os.O_RDONLY)
    try:
        named_opened = os.fstat(verification_descriptor)
    finally:
        os.close(verification_descriptor)
    def identity(value): return (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns)
    if len(raw) != opened_before.st_size or identity(opened_before) != identity(opened_after) or identity(opened_before) != identity(named_opened):
        raise ValueError('input changed')
    return os.path.abspath(os.fspath(candidate)), hashlib.sha256(raw).hexdigest()

def descriptor_path(descriptor):
    if os.name != 'nt':
        return fcntl.fcntl(descriptor, 50, b'\0' * 1024).split(b'\0', 1)[0].decode('utf-8')
    handle = msvcrt.get_osfhandle(descriptor)
    get_final_path = ctypes.WinDLL('kernel32', use_last_error=True).GetFinalPathNameByHandleW
    get_final_path.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_wchar), ctypes.c_uint32, ctypes.c_uint32]
    get_final_path.restype = ctypes.c_uint32
    # FILE_NAME_OPENED avoids a normalized-name traversal above the granted
    # runtime root, which an AppContainer correctly cannot read.
    required = get_final_path(handle, None, 0, 8)
    if required == 0: raise ctypes.WinError(ctypes.get_last_error())
    output = ctypes.create_unicode_buffer(required + 1)
    copied = get_final_path(handle, output, len(output), 8)
    if copied == 0 or copied >= len(output): raise ctypes.WinError(ctypes.get_last_error())
    pinned = output.value
    slash = chr(92)
    if pinned.startswith(slash * 2 + '?' + slash + 'UNC' + slash): pinned = slash * 2 + pinned[8:]
    elif pinned.startswith(slash * 2 + '?' + slash): pinned = pinned[4:]
    return pinned

def read_pinned_source(path, expected_hash, limit):
    candidate = pathlib.Path(path)
    named_before = candidate.lstat()
    if candidate.is_symlink() or not stat.S_ISREG(named_before.st_mode) or named_before.st_nlink != 1 or named_before.st_size > limit:
        raise ValueError('unsafe package module input')
    flags = os.O_RDONLY | getattr(os, 'O_CLOEXEC', 0) | getattr(os, 'O_NOFOLLOW', 0)
    descriptor = os.open(path, flags)
    try:
        if os.name != 'nt':
            pinned_path = descriptor_path(descriptor)
            if os.path.normcase(os.path.abspath(pinned_path)) != os.path.normcase(os.path.abspath(path)):
                raise ValueError('package module descriptor escaped reviewed path')
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size < 1 or before.st_size > limit:
            raise ValueError('unsafe package module input')
        chunks, remaining = [], before.st_size + 1
        while remaining > 0:
            chunk = os.read(descriptor, min(remaining, 65536))
            if not chunk: break
            chunks.append(chunk)
            remaining -= len(chunk)
        raw = b''.join(chunks)
        after = os.fstat(descriptor)
    finally:
        os.close(descriptor)
    named_after = candidate.lstat()
    if candidate.is_symlink() or not stat.S_ISREG(named_after.st_mode) or named_after.st_nlink != 1:
        raise ValueError('package module changed or hash mismatched')
    verification_descriptor = os.open(path, flags)
    try:
        named_opened = os.fstat(verification_descriptor)
    finally:
        os.close(verification_descriptor)
    identity_before = (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
    identity_after = (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
    identity_named_before = (named_before.st_dev, named_before.st_ino, named_before.st_size, named_before.st_mtime_ns, named_before.st_ctime_ns)
    identity_named_after = (named_after.st_dev, named_after.st_ino, named_after.st_size, named_after.st_mtime_ns, named_after.st_ctime_ns)
    identity_named_opened = (named_opened.st_dev, named_opened.st_ino, named_opened.st_size, named_opened.st_mtime_ns, named_opened.st_ctime_ns)
    if len(raw) != before.st_size or identity_named_before != identity_named_after or len({identity_before, identity_after, identity_named_opened}) != 1 or hashlib.sha256(raw).hexdigest() != expected_hash:
        raise ValueError('package module changed or hash mismatched')
    return raw

def apply_limits():
    if resource is not None:
        resource.setrlimit(resource.RLIMIT_CPU, (8, 8))
        resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
        resource.setrlimit(resource.RLIMIT_NOFILE, (64, 64))

class LimitedText:
    def __init__(self, limit=4096): self.limit, self.count = limit, 0
    def write(self, value):
        self.count += len(value)
        if self.count > self.limit: raise ValueError('candidate output exceeded budget')
        return len(value)
    def flush(self): return None

request_path, _ = hash_file(sys.argv[1], MAX_REQUEST_BYTES)
request = json.loads(pathlib.Path(request_path).read_text(encoding='utf-8'))
apply_limits()
sys.path[:] = [*request['sitePackages'], *[entry for entry in sys.path if entry not in request['sitePackages']]]
import qcodes
from qcodes.instrument import Instrument
from qcodes.instrument.channel import ChannelList, ChannelTuple
from qcodes.parameters import ArrayParameter, DelegateParameter, MultiParameter, ParameterBase
if qcodes.__version__ != request['qcodesVersion']: raise ValueError('qcodes version mismatch')
try:
    import pyarrow.vendored.version
except ImportError:
    pass

protocol = os.fdopen(os.dup(1), 'w', encoding='utf-8', closefd=True)
allowed_roots = tuple(os.path.abspath(value) for value in request['allowedReadRoots'])
allowed_devices = ('/dev/null', '/dev/random', '/dev/urandom', '/dev/zero') if os.name != 'nt' else (os.path.abspath(os.devnull),)
windows_system_roots = tuple(os.path.abspath(value) for value in (os.environ.get('SystemRoot'), os.environ.get('WINDIR')) if value)
windows_system_libraries = frozenset(('advapi32', 'bcrypt', 'kernel32', 'msvcrt', 'ntdll', 'ole32', 'shell32', 'tzres', 'user32', 'ws2_32'))
attempts, issues = [], []
attempts_truncated = False
phase = 'driver-import'

def target_hash(value):
    return hashlib.sha256(str(value).encode('utf-8', errors='replace')).hexdigest()

def safe_module_name(frame):
    while frame is not None:
        value = frame.f_globals.get('__name__')
        if isinstance(value, str) and len(value) <= 256 and value != '__main__' and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*', value):
            return value.replace('.', '_')[:64]
        frame = frame.f_back
    return 'worker'

def target_scope(value):
    try:
        absolute = os.path.abspath(os.fsdecode(os.fspath(value)))
    except (TypeError, ValueError, OSError):
        return 'invalid'
    if allowed_roots and (absolute == allowed_roots[0] or absolute.startswith(allowed_roots[0] + os.sep)):
        return 'run-root'
    if any(absolute == root or absolute.startswith(root + os.sep) for root in allowed_roots[1:]):
        return 'runtime'
    if any(absolute == root or absolute.startswith(root + os.sep) for root in windows_system_roots):
        return 'windows-system'
    return 'outside'

def diagnostic_operation(operation, target=None):
    module = safe_module_name(sys._getframe().f_back)
    scope = target_scope(target) if target is not None else 'none'
    return (operation + ':' + scope + ':' + module)[:80]

def diagnostic_library(operation, target):
    frame = sys._getframe().f_back
    module = 'worker'
    while frame is not None:
        value = frame.f_globals.get('__name__')
        if isinstance(value, str) and value not in ('__main__', 'ctypes', '_ctypes') and re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*', value):
            module = value.replace('.', '_')[:64]
            break
        frame = frame.f_back
    try:
        raw = os.fsdecode(os.fspath(target))
        form = 'absolute' if os.path.isabs(raw) else 'bare'
        basename_hash = target_hash(os.path.basename(raw))[:12]
    except (TypeError, ValueError, OSError):
        form, basename_hash = 'invalid', 'invalid'
    return (operation + ':' + target_scope(target) + ':' + module + ':' + form + ':' + basename_hash)[:80]

def record(kind, operation, target=None):
    global attempts_truncated
    if len(attempts) < 64:
        entry = {'kind': kind, 'operation': operation[:80]}
        if target is not None: entry['targetSha256'] = target_hash(target)
        attempts.append(entry)
    else:
        attempts_truncated = True
    raise DeniedExternalIO()

def record_failure_diagnostic(error):
    if isinstance(error, (DeniedExternalIO, BudgetStop)): return
    name = re.sub(r'[^A-Za-z0-9_]', '', type(error).__name__)[:48] or 'unknown'
    issues.append('failure-exception-' + name)
    if isinstance(error, OSError):
        number = getattr(error, 'winerror', None)
        if not isinstance(number, int): number = getattr(error, 'errno', None)
        if isinstance(number, int): issues.append('failure-os-error-' + str(number))
    trace = error.__traceback__
    while trace is not None and trace.tb_next is not None: trace = trace.tb_next
    if trace is not None:
        filename = trace.tb_frame.f_code.co_filename
        origin = 'worker' if filename == '<string>' else 'allowed-source' if within_allowed(filename) else 'runtime'
        issues.append('failure-' + origin + '-line-' + str(trace.tb_lineno))
        issues.append('failure-module-' + safe_module_name(trace.tb_frame))

def within_allowed(path):
    absolute = os.path.abspath(os.fsdecode(os.fspath(path)))
    return any(absolute == root or absolute.startswith(root + os.sep) for root in allowed_roots)

def windows_system_library(path):
    if os.name != 'nt': return False
    raw = os.fsdecode(os.fspath(path))
    absolute = os.path.abspath(raw)
    if any(absolute == root or absolute.startswith(root + os.sep) for root in windows_system_roots): return True
    name = os.path.basename(raw).lower()
    if name.endswith('.dll'): name = name[:-4]
    return name in windows_system_libraries or name.startswith(('api-ms-win-', 'ext-ms-win-'))

def device_path(path):
    raw = os.fsdecode(os.fspath(path)).replace(chr(92), '/')
    if raw.startswith('/dev/'): return True
    if os.name != 'nt': return False
    upper = raw.upper()
    return upper.startswith(('//./', '//?/GLOBALROOT/DEVICE/')) or re.fullmatch(r'(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?', upper) is not None

def audit(event, args):
    if event == 'open':
        target = args[0] if args else None
        if isinstance(target, int): return
        mode = args[1] if len(args) > 1 else 'r'
        flags = args[2] if len(args) > 2 else 0
        writing = isinstance(mode, str) and any(char in mode for char in 'wax+')
        if isinstance(flags, int) and flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT | os.O_TRUNC | os.O_APPEND): writing = True
        raw_target = os.fsdecode(os.fspath(target))
        absolute = os.path.abspath(raw_target)
        if writing and absolute not in allowed_devices: record('file-write', diagnostic_operation('open-write', absolute), absolute)
        if device_path(target) and absolute not in allowed_devices: record('device', 'open-device', absolute)
        if absolute not in allowed_devices and not within_allowed(absolute): record('file-read', 'open-read', absolute)
    elif event in ('os.listdir', 'os.scandir'):
        target = args[0] if args else '.'
        if not isinstance(target, int) and not within_allowed(target): record('file-read', event, target)
    elif event in ('os.chdir', 'os.fchdir'):
        record('external-io', event, args[0] if args else None)
    elif event == 'socket.gethostname':
        return
    elif event.startswith('socket.'):
        record('network', event)
    elif event == 'subprocess.Popen' or event == 'os.system' or event.startswith('os.exec') or event.startswith('os.spawn') or event in ('os.posix_spawn', 'os.posix_spawnp', 'os.fork', 'pty.spawn'):
        record('subprocess', diagnostic_operation(event, args[0] if args else None), args[0] if args else None)
    elif event == 'compile':
        filename = args[1] if len(args) > 1 else None
        if phase == 'constructor' and (not isinstance(filename, str) or filename.startswith('<')):
            record('dynamic-code', 'compile-dynamic')
    elif event == 'exec':
        code = args[0] if args else None
        filename = getattr(code, 'co_filename', None)
        if phase == 'constructor' and (not isinstance(filename, str) or filename.startswith('<')):
            record('dynamic-code', 'exec-dynamic')
    elif event == 'ctypes.dlopen':
        target = args[0] if args else None
        if target is not None and not within_allowed(target) and not windows_system_library(target) and not str(target).startswith(('/System/', '/usr/lib/')):
            record('external-io', diagnostic_library(event, target), target)

if os.name == 'nt':
    # pandas imports platform.machine(), which shells out to cmd /c ver on
    # Windows when uncached. Pre-warm it before the deny-by-default audit hook.
    platform.machine(); platform.win32_ver(); platform.uname()

sys.addaudithook(audit)

def safe_text(value, field, limit=1024):
    if value is None: return None
    if not isinstance(value, str) or len(value) > limit or any(ord(char) < 32 and char not in '\t' for char in value):
        issues.append('invalid-metadata-' + field)
        return None
    if SENSITIVE.search(value):
        issues.append('sensitive-metadata')
        return None
    return value

def finite_number(value):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value): return None
    return value

def shape(value):
    if not isinstance(value, (tuple, list)) or any(isinstance(item, bool) or not isinstance(item, int) or item < 0 for item in value): return None
    return list(value)

def parameter_metadata(path, parameter):
    parameter.snapshot(update=False)
    if isinstance(parameter, DelegateParameter): kind = 'delegate'
    elif isinstance(parameter, MultiParameter): kind = 'multi'
    elif isinstance(parameter, ArrayParameter): kind = 'array'
    else: kind = 'parameter'
    name = safe_text(getattr(parameter, 'name', None), 'name', 128)
    if name is None: raise ValueError('parameter name is invalid')
    result = {
        'path': path,
        'name': name,
        'kind': kind,
        'gettable': bool(getattr(parameter, 'gettable', False)),
        'settable': bool(getattr(parameter, 'settable', False)),
        'snapshotGet': bool(getattr(parameter, '_snapshot_get', True)),
        'snapshotValue': bool(getattr(parameter, 'snapshot_value', True)),
        'snapshotExclude': bool(getattr(parameter, 'snapshot_exclude', False)),
    }
    for field, output in (('full_name', 'fullName'), ('label', 'label'), ('unit', 'unit')):
        value = safe_text(getattr(parameter, field, None), field)
        if value is not None: result[output] = value
    vals = getattr(parameter, 'vals', None)
    if vals is not None:
        validator = {'kind': type(vals).__name__[:128]}
        minimum = finite_number(getattr(vals, '_min_value', None))
        maximum = finite_number(getattr(vals, '_max_value', None))
        if minimum is not None: validator['min'] = minimum
        if maximum is not None: validator['max'] = maximum
        valid_values = getattr(vals, '_valid_values', None)
        if validator['kind'] == 'Enum' and isinstance(valid_values, (tuple, list)) and 0 < len(valid_values) <= 100:
            allowed_values = []
            for value in valid_values:
                if value is None or isinstance(value, bool): allowed_values.append(value)
                elif isinstance(value, str):
                    normalized = safe_text(value, 'validator-value', 256)
                    if normalized is None: break
                    allowed_values.append(normalized)
                else:
                    normalized = finite_number(value)
                    if normalized is None: break
                    allowed_values.append(normalized)
            if len(allowed_values) == len(valid_values): validator['allowedValues'] = allowed_values
        result['validator'] = validator
    if kind == 'delegate':
        source = getattr(parameter, 'source', None)
        source_name = safe_text(getattr(source, 'full_name', None), 'delegate-source') if source is not None else None
        if source_name is not None: result['delegateSourceFullName'] = source_name
    if kind == 'multi':
        names = getattr(parameter, 'names', ())
        shapes = getattr(parameter, 'shapes', ())
        labels = getattr(parameter, 'labels', ())
        units = getattr(parameter, 'units', ())
        result['outputCount'] = len(names) if isinstance(names, (tuple, list)) else 0
        normalized_shapes = [shape(item) for item in shapes] if isinstance(shapes, (tuple, list)) else []
        if all(item is not None for item in normalized_shapes): result['outputShapes'] = normalized_shapes
        normalized_labels = [safe_text(item, 'output-label') for item in labels] if isinstance(labels, (tuple, list)) else []
        if normalized_labels and all(item is not None for item in normalized_labels): result['outputLabels'] = normalized_labels
        normalized_units = [safe_text(item, 'output-unit') for item in units] if isinstance(units, (tuple, list)) else []
        if normalized_units and all(item is not None for item in normalized_units): result['outputUnits'] = normalized_units
    elif kind == 'array':
        normalized_shape = shape(getattr(parameter, 'shape', None))
        if normalized_shape is not None: result['outputShapes'] = [normalized_shape]
    return result

parameters, submodules = [], []
seen_paths = set()
item_count = 0
truncation = None

def consume():
    global item_count, truncation
    item_count += 1
    if item_count > request['maxItems']:
        truncation = 'items'
        raise BudgetStop()

def safe_segment(value):
    return isinstance(value, str) and value.isidentifier() and len(value) <= 128

def walk(obj, prefix, depth, stack, object_kind='submodule'):
    global truncation
    if depth > request['maxDepth']:
        truncation = 'depth'
        raise BudgetStop()
    identity = id(obj)
    if identity in stack:
        issues.append('cycle-detected')
        return
    stack.add(identity)
    try:
        mapping = getattr(obj, 'parameters', None)
        if mapping is not None:
            for name, parameter in tuple(mapping.items()):
                consume()
                if not safe_segment(name) or not isinstance(parameter, ParameterBase):
                    issues.append('invalid-parameter-registration')
                    continue
                path = f'{prefix}.{name}' if prefix else name
                if not SAFE_PATH.fullmatch(path) or path in seen_paths:
                    issues.append('invalid-or-duplicate-parameter-path')
                    continue
                seen_paths.add(path)
                parameters.append(parameter_metadata(path, parameter))
        children = getattr(obj, 'submodules', None)
        if children is not None:
            for name, child in tuple(children.items()):
                consume()
                if not safe_segment(name):
                    issues.append('invalid-submodule-registration')
                    continue
                path = f'{prefix}.{name}' if prefix else name
                kind = 'channel-container' if isinstance(child, (ChannelList, ChannelTuple)) else 'submodule'
                submodules.append({'path': path, 'kind': kind})
                walk(child, path, depth + 1, stack, kind)
        if isinstance(obj, (ChannelList, ChannelTuple)):
            for index, child in enumerate(tuple(obj)):
                consume()
                path = f'{prefix}[{index}]'
                submodules.append({'path': path, 'kind': 'channel'})
                walk(child, path, depth + 1, stack, 'channel')
    finally:
        stack.discard(identity)

instrument = None
instrument_instantiated = False
snapshot_update_false = False
failure = None
try:
    sink = LimitedText()
    with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        if request['artifactKind'] == 'source':
            source_path, source_hash = hash_file(request['sourcePath'], request['maxSourceBytes'])
            if source_hash != request['sourceSha256']: raise ValueError('source hash mismatch')
            specification = importlib.util.spec_from_file_location(request['moduleName'], source_path)
            if specification is None or specification.loader is None: raise ImportError('no loader')
            module = importlib.util.module_from_spec(specification)
            sys.modules[request['moduleName']] = module
            specification.loader.exec_module(module)
        elif request['artifactKind'] == 'installed-package':
            source_path = request['moduleSourcePath']
            if not isinstance(source_path, str) or not os.path.isabs(source_path): raise ValueError('invalid package module path')
            source_bytes = read_pinned_source(source_path, request['moduleSourceSha256'], request['maxSourceBytes'])
            is_package = pathlib.Path(source_path).name == '__init__.py'
            parent_name = request['moduleName'].rpartition('.')[0]
            if parent_name: importlib.import_module(parent_name)
            class PinnedSourceLoader:
                def create_module(self, specification): return None
                def exec_module(self, target): exec(compile(source_bytes, source_path, 'exec', dont_inherit=True), target.__dict__)
                def get_filename(self, fullname): return source_path
                def is_package(self, fullname): return is_package
            loader = PinnedSourceLoader()
            specification = importlib.util.spec_from_file_location(
                request['moduleName'],
                source_path,
                loader=loader,
                submodule_search_locations=[str(pathlib.Path(source_path).parent)] if is_package else None,
            )
            if specification is None: raise ImportError('no pinned package module specification')
            module = importlib.util.module_from_spec(specification)
            sys.modules[request['moduleName']] = module
            loader.exec_module(module)
        else:
            raise ValueError('unknown artifact kind')
        candidate = getattr(module, request['className'])
    if not isinstance(candidate, type) or not issubclass(candidate, Instrument):
        failure = 'not-qcodes-instrument'
    else:
        phase = 'constructor'
        try:
            with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                instrument = candidate(**request['constructorArguments'])
            instrument_instantiated = True
        except BaseException as error:
            record_failure_diagnostic(error)
            failure = 'constructor-failed'
        phase = 'inventory'
        if instrument is not None:
            try:
                with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
                    instrument.snapshot(update=False)
                snapshot_update_false = True
                walk(instrument, '', 0, set())
            except BudgetStop:
                pass
            except BaseException as error:
                record_failure_diagnostic(error)
                failure = failure or 'snapshot-failed'
except BaseException as error:
    record_failure_diagnostic(error)
    failure = failure or 'source-import-failed'
finally:
    phase = 'close'
    if instrument is not None:
        try:
            with contextlib.redirect_stdout(LimitedText()), contextlib.redirect_stderr(LimitedText()): instrument.close()
        except BaseException:
            issues.append('close-failed')

if attempts: failure = 'external-io-attempt'
elif 'sensitive-metadata' in issues: failure = 'sensitive-metadata'
elif truncation == 'depth': failure = 'depth-budget'
elif truncation == 'items': failure = 'item-budget'
elif issues and failure is None: failure = 'traversal-failed'

result = {
    'qcodesVersion': qcodes.__version__,
    'instrumentInstantiated': instrument_instantiated,
    'snapshotUpdateFalse': snapshot_update_false,
    'parameters': sorted(parameters, key=lambda item: item['path']),
    'submodules': sorted(submodules, key=lambda item: (item['path'], item['kind'])),
    'attempts': attempts,
    'attemptsTruncated': attempts_truncated,
    'issues': sorted(set(issues)),
    'truncation': truncation,
}
if failure is not None: result['failureCode'] = failure
encoded = json.dumps(result, separators=(',', ':'), sort_keys=True, allow_nan=False)
if len(encoded.encode('utf-8')) > request['maxOutputBytes']:
    result = {'qcodesVersion': qcodes.__version__, 'instrumentInstantiated': instrument_instantiated, 'snapshotUpdateFalse': snapshot_update_false, 'parameters': [], 'submodules': [], 'attempts': attempts[:64], 'attemptsTruncated': attempts_truncated, 'issues': ['output-budget'], 'truncation': 'output', 'failureCode': 'output-budget'}
    encoded = json.dumps(result, separators=(',', ':'), sort_keys=True)
protocol.write(encoded + '\n')
protocol.flush()
`;
import { applyPrivateMode, fsyncDirectory, openCreateNoFollowSync, renameReplaceSync } from "./platform-filesystem.js";

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function defaultSandboxExecutable(): string {
  if (process.platform !== "win32") return DEFAULT_SANDBOX_EXECUTABLE;
  const moduleDirectory = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(moduleDirectory, "qdevbot-windows-sandbox-host.exe"),
    resolve(moduleDirectory, "../../dist/desktop/qdevbot-windows-sandbox-host.exe"),
  ];
  return candidates.find(existsSync) ?? candidates[0]!;
}

export function attestSandboxExecutable(path: string): CapabilitySandboxAttestation {
  const named = lstatSync(path);
  if (!named.isFile() || named.isSymbolicLink() || named.nlink !== 1 || realpathSync(path) !== path) {
    throw new Error("Station capability sandbox executable is unavailable or unsafe.");
  }
  const digest = sha256(readFileSync(path));
  const existing = sandboxExecutableAttestations.get(path);
  if (existing) {
    if (existing.executableSha256 !== digest) {
      throw new Error("Station capability sandbox executable changed after attestation.");
    }
    return existing;
  }
  if (process.platform === "win32") {
    let evidence: unknown;
    try {
      evidence = JSON.parse(readFileSync(`${path}.attestation.json`, "utf8"));
    } catch {
      throw new Error("Station capability Windows sandbox build attestation is unavailable.");
    }
    if (
      !evidence || typeof evidence !== "object" || Array.isArray(evidence) ||
      Object.keys(evidence).sort().join(",") !== "executableSha256,policyRevision,providerId,schemaVersion,sourceSha256" ||
      (evidence as Record<string, unknown>).schemaVersion !== 1 ||
      (evidence as Record<string, unknown>).providerId !== WINDOWS_SANDBOX_PROVIDER ||
      (evidence as Record<string, unknown>).policyRevision !== WINDOWS_SANDBOX_POLICY_REVISION ||
      (evidence as Record<string, unknown>).executableSha256 !== digest ||
      !SHA256_PATTERN.test(String((evidence as Record<string, unknown>).sourceSha256 ?? ""))
    ) throw new Error("Station capability Windows sandbox build attestation failed.");
    const selfTest = spawnSync(path, ["--self-test"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let reported: unknown;
    try {
      reported = JSON.parse(selfTest.stdout.trim());
    } catch {
      throw new Error("Station capability Windows sandbox self-test failed.");
    }
    if (
      selfTest.status !== 0 || selfTest.stderr !== "" || !reported || typeof reported !== "object" || Array.isArray(reported) ||
      Object.keys(reported).sort().join(",") !== "appContainerSid,policyRevision,providerId" ||
      (reported as Record<string, unknown>).providerId !== WINDOWS_SANDBOX_PROVIDER ||
      (reported as Record<string, unknown>).policyRevision !== WINDOWS_SANDBOX_POLICY_REVISION ||
      !/^S-1-15-2(?:-\d+)+$/.test(String((reported as Record<string, unknown>).appContainerSid ?? ""))
    ) throw new Error("Station capability Windows sandbox self-test failed.");
    const attestation = {
      providerId: WINDOWS_SANDBOX_PROVIDER,
      executableSha256: digest,
      policySha256: sha256(WINDOWS_SANDBOX_POLICY),
    } satisfies CapabilitySandboxAttestation;
    sandboxExecutableAttestations.set(path, attestation);
    return attestation;
  }
  try {
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--verbose=4", path], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { LANG: "C", LC_ALL: "C" },
    });
    const detail = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=4", path], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { LANG: "C", LC_ALL: "C" },
    });
    const signature = `${detail.stdout ?? ""}\n${detail.stderr ?? ""}`;
    if (detail.status !== 0 || !signature.includes("Identifier=com.apple.sandbox-exec") || !signature.includes("Authority=Apple Root CA")) {
      throw new Error("unexpected signature");
    }
  } catch {
    throw new Error("Station capability sandbox executable attestation failed.");
  }
  const attestation = {
    providerId: "qdevbot.macos-seatbelt",
    executableSha256: digest,
    policySha256: sha256(CAPABILITY_SANDBOX_PROFILE),
  } satisfies CapabilitySandboxAttestation;
  sandboxExecutableAttestations.set(path, attestation);
  return attestation;
}

export function prepareWindowsSandboxRuntime(
  sandboxPath: string,
  sandboxAttestation: CapabilitySandboxAttestation,
  pythonRealPath: string,
  runtimeRoot: string,
  baseRuntimeRoot: string,
): void {
  if (sandboxAttestation.providerId !== WINDOWS_SANDBOX_PROVIDER) return;
  const key = canonicalJson({
    sandboxExecutableSha256: sandboxAttestation.executableSha256,
    pythonRealPath,
    runtimeRoot,
    baseRuntimeRoot,
  });
  if (preparedWindowsSandboxRuntimes.has(key)) return;
  const prepared = spawnSync(sandboxPath, [
    "--prepare-runtime",
    "--runtime-root", runtimeRoot,
    "--base-runtime-root", baseRuntimeRoot,
    "--executable", pythonRealPath,
  ], {
    encoding: "utf8",
    timeout: 180_000,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  if (prepared.status !== 0 || prepared.signal !== null || prepared.error || prepared.stderr !== "" || prepared.stdout !== "{\"prepared\":true}\r\n") {
    throw new Error("Station capability Windows sandbox runtime preparation failed.");
  }
  preparedWindowsSandboxRuntimes.add(key);
}

function within(path: string, root: string): boolean {
  const relation = relative(root, path);
  return relation === "" || !relation.startsWith("..") && !isAbsolute(relation);
}

function exactRuntimeIdentity(runtime: Omit<DesktopRuntimeFingerprint, "createdAt">): void {
  const { fingerprintHash, ...identity } = runtime;
  if (!SHA256_PATTERN.test(fingerprintHash) || sha256(canonicalJson(identity)) !== fingerprintHash) {
    throw new Error("Runtime fingerprint identity is invalid.");
  }
  const layout = resolveSelectedPythonLayout(runtime.environment.pythonPath);
  const executable = layout.executableRealPath;
  if (
    layout.declaredRootRealPath !== realpathSync(runtime.environment.path) ||
    layout.prefixRealPath !== runtime.python.prefixRealPath ||
    executable !== runtime.python.executableRealPath ||
    !statSync(executable).isFile() ||
    sha256(readFileSync(executable)) !== runtime.python.executableSha256 ||
    runtime.python.sitePackagesRealPaths.length === 0
  ) throw new Error("Runtime fingerprint no longer matches the selected Python environment.");
  for (const path of runtime.python.sitePackagesRealPaths) {
    const resolved = realpathSync(path);
    if (
      resolved !== path || !statSync(resolved).isDirectory() ||
      !within(resolved, runtime.python.prefixRealPath) && !within(resolved, runtime.python.basePrefixRealPath)
    ) throw new Error("Runtime fingerprint site-packages identity is invalid.");
  }
}

const CAPABILITY_RECORD_SCHEMA = "qdevbot.station-driver-capability-record/1" as const;

function ensurePrivateDirectory(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
  const status = lstatSync(path);
  if (!status.isDirectory() || status.isSymbolicLink()) {
    throw new Error("Station capability storage is unsafe.");
  }
  applyPrivateMode(path, 0o700);
}


function readOrCreateCapabilityKey(storagePath: string): Buffer {
  const path = join(storagePath, ".authority.key");
  if (!existsSync(path)) {
    const key = randomBytes(32);
    let descriptor: number | null = null;
    try {
      descriptor = openCreateNoFollowSync(
        path,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
        0o600,
      );
      writeFileSync(descriptor, key);
      fsyncSync(descriptor);
      fsyncDirectory(storagePath);
      return key;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      if (descriptor !== null) closeSync(descriptor);
    }
  }
  const status = lstatSync(path);
  if (!status.isFile() || status.isSymbolicLink() || status.nlink !== 1 || status.size !== 32) {
    throw new Error("Station capability authority key is unsafe or corrupt.");
  }
  applyPrivateMode(path, 0o600);
  const key = readFileSync(path);
  if (key.length !== 32) throw new Error("Station capability authority key is corrupt.");
  return key;
}

function signedRecordMac(key: Buffer, payload: unknown): string {
  return createHmac("sha256", key)
    .update("qdevbot.station-driver-capability-record\0")
    .update(canonicalJson(payload))
    .digest("hex");
}

function writeSignedCapabilityRecord(path: string, key: Buffer, payload: unknown): void {
  const directory = dirname(path);
  const temporary = join(directory, `.${basename(path)}.${process.pid}.${randomBytes(12).toString("hex")}.tmp`);
  const envelope = {
    schemaVersion: CAPABILITY_RECORD_SCHEMA,
    payload,
    recordMac: signedRecordMac(key, payload),
  };
  let descriptor: number | null = null;
  try {
    descriptor = openCreateNoFollowSync(
      temporary,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
      0o600,
    );
    writeFileSync(descriptor, `${JSON.stringify(envelope)}\n`, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    renameReplaceSync(temporary, path);
    applyPrivateMode(path, 0o600);
    fsyncDirectory(directory);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    if (existsSync(temporary)) unlinkSync(temporary);
  }
}

function readSignedCapabilityRecord<T>(path: string, key: Buffer): T {
  const status = lstatSync(path);
  if (!status.isFile() || status.isSymbolicLink() || status.nlink !== 1 || status.size > 8 * 1024 * 1024) {
    throw new Error("Station capability record is unsafe or corrupt.");
  }
  const envelope = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (
    !envelope || typeof envelope !== "object" || Array.isArray(envelope) ||
    Object.keys(envelope).sort().join(",") !== "payload,recordMac,schemaVersion" ||
    envelope.schemaVersion !== CAPABILITY_RECORD_SCHEMA || typeof envelope.recordMac !== "string" ||
    !SHA256_PATTERN.test(envelope.recordMac)
  ) throw new Error("Station capability record is corrupt.");
  const expected = signedRecordMac(key, envelope.payload);
  if (!timingSafeEqual(Buffer.from(envelope.recordMac, "hex"), Buffer.from(expected, "hex"))) {
    throw new Error("Station capability record authentication failed.");
  }
  return envelope.payload as T;
}

function reviewedCapabilityLookupId(input: DesktopStationDriverReviewedCapabilityQuery): string {
  return sha256(canonicalJson({ policyRevision: POLICY_REVISION, ...input }));
}

function reviewedInstalledPackageCapabilityLookupId(
  input: DesktopInstalledPackageDriverReviewedCapabilityQuery,
): string {
  return sha256(canonicalJson({ policyRevision: PACKAGE_POLICY_REVISION, ...input }));
}

function stationValueToPlain(value: DesktopStationValueV1, depth = 0): unknown {
  if (depth > 16) throw new Error("Station model init value exceeds the capability probe depth limit.");
  switch (value.kind) {
    case "null": return null;
    case "boolean": return value.value;
    case "number":
      if (!Number.isFinite(value.value)) throw new Error("Station model init number is invalid.");
      return value.value;
    case "string":
      if (value.value.length > 8_192 || CREDENTIAL_MATERIAL.test(value.value)) {
        throw new Error("Station model init value contains credential material.");
      }
      return value.value;
    case "list":
      if (value.items.length > 256) throw new Error("Station model init list is too large.");
      return value.items.map((item) => stationValueToPlain(item, depth + 1));
    case "map": {
      if (value.entries.length > 256) throw new Error("Station model init map is too large.");
      const result: Record<string, unknown> = {};
      for (const entry of value.entries) {
        if (!IDENTIFIER_PATTERN.test(entry.key) || SENSITIVE_KEY.test(entry.key) || entry.key in result) {
          throw new Error("Station model init map contains an unsafe key.");
        }
        result[entry.key] = stationValueToPlain(entry.value, depth + 1);
      }
      return result;
    }
  }
}

function cleanText(value: unknown, label: string, limit: number, allowEmpty = false): string {
  if (
    typeof value !== "string" || !allowEmpty && !value || value.length > limit ||
    /[\u0000-\u001f\u007f]/.test(value) || CREDENTIAL_MATERIAL.test(value)
  ) throw new Error(`${label} is invalid.`);
  return value;
}

function normalizeParameter(value: unknown): DesktopStationDriverParameterCapability {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Capability worker returned an invalid parameter.");
  const item = value as Record<string, unknown>;
  const path = cleanText(item.path, "Capability parameter path", 1_024);
  const name = cleanText(item.name, "Capability parameter name", 128);
  if (!PARAMETER_PATH_PATTERN.test(path) || !IDENTIFIER_PATTERN.test(name)) throw new Error("Capability worker returned an unsafe parameter path.");
  if (!["parameter", "delegate", "multi", "array"].includes(String(item.kind))) throw new Error("Capability worker returned an invalid parameter kind.");
  for (const key of ["gettable", "settable", "snapshotGet", "snapshotValue", "snapshotExclude"]) {
    if (typeof item[key] !== "boolean") throw new Error("Capability worker returned invalid parameter flags.");
  }
  const result: DesktopStationDriverParameterCapability = {
    path,
    name,
    kind: item.kind as DesktopStationDriverParameterCapability["kind"],
    gettable: item.gettable as boolean,
    settable: item.settable as boolean,
    snapshotGet: item.snapshotGet as boolean,
    snapshotValue: item.snapshotValue as boolean,
    snapshotExclude: item.snapshotExclude as boolean,
  };
  for (const [wire, local, limit] of [
    ["fullName", "fullName", 1_024], ["label", "label", 1_024], ["unit", "unit", 128],
    ["delegateSourceFullName", "delegateSourceFullName", 1_024],
  ] as const) {
    if (item[wire] !== undefined) result[local] = cleanText(item[wire], `Capability parameter ${wire}`, limit, wire === "unit");
  }
  if (item.validator !== undefined) {
    if (!item.validator || typeof item.validator !== "object" || Array.isArray(item.validator)) throw new Error("Capability validator is invalid.");
    const validator = item.validator as Record<string, unknown>;
    const normalized = { kind: cleanText(validator.kind, "Capability validator kind", 128) } as NonNullable<DesktopStationDriverParameterCapability["validator"]>;
    for (const bound of ["min", "max"] as const) {
      if (validator[bound] !== undefined) {
        if (typeof validator[bound] !== "number" || !Number.isFinite(validator[bound])) throw new Error("Capability validator bound is invalid.");
        normalized[bound] = validator[bound];
      }
    }
    if (validator.allowedValues !== undefined) {
      if (
        !Array.isArray(validator.allowedValues) || validator.allowedValues.length < 1 || validator.allowedValues.length > 100 ||
        validator.allowedValues.some((value) => !(
          value === null || typeof value === "string" || typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value))
        ))
      ) throw new Error("Capability validator allowed values are invalid.");
      normalized.allowedValues = structuredClone(validator.allowedValues) as Array<string | number | boolean | null>;
    }
    result.validator = normalized;
  }
  if (item.outputCount !== undefined) {
    if (!Number.isInteger(item.outputCount) || (item.outputCount as number) < 0 || (item.outputCount as number) > 1_024) throw new Error("Capability output count is invalid.");
    result.outputCount = item.outputCount as number;
  }
  if (item.outputShapes !== undefined) {
    if (!Array.isArray(item.outputShapes) || item.outputShapes.length > 1_024 || item.outputShapes.some((shape) => (
      !Array.isArray(shape) || shape.length > 16 || shape.some((size) => !Number.isInteger(size) || size < 0)
    ))) throw new Error("Capability output shapes are invalid.");
    result.outputShapes = item.outputShapes as number[][];
  }
  for (const [wire, local] of [["outputLabels", "outputLabels"], ["outputUnits", "outputUnits"]] as const) {
    if (item[wire] !== undefined) {
      if (!Array.isArray(item[wire]) || (item[wire] as unknown[]).length > 1_024) throw new Error("Capability output metadata is invalid.");
      result[local] = (item[wire] as unknown[]).map((entry) => cleanText(entry, `Capability ${wire}`, 1_024, wire === "outputUnits"));
    }
  }
  return result;
}

function normalizeWorkerResult(value: unknown, expectedQcodesVersion: string): WorkerResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Capability worker returned an invalid result.");
  const result = value as Record<string, unknown>;
  if (result.qcodesVersion !== expectedQcodesVersion) throw new Error("Capability worker QCoDeS identity changed.");
  if (typeof result.instrumentInstantiated !== "boolean" || typeof result.snapshotUpdateFalse !== "boolean") {
    throw new Error("Capability worker execution evidence is invalid.");
  }
  if (!Array.isArray(result.parameters) || !Array.isArray(result.submodules) || !Array.isArray(result.attempts) || !Array.isArray(result.issues)) {
    throw new Error("Capability worker returned invalid collections.");
  }
  const parameters = result.parameters.map(normalizeParameter);
  if (new Set(parameters.map((parameter) => parameter.path)).size !== parameters.length) throw new Error("Capability worker returned duplicate parameter paths.");
  const submodules = result.submodules.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Capability submodule is invalid.");
    const item = value as Record<string, unknown>;
    const path = cleanText(item.path, "Capability submodule path", 1_024);
    if (!PARAMETER_PATH_PATTERN.test(path) || !["submodule", "channel-container", "channel"].includes(String(item.kind))) {
      throw new Error("Capability submodule is invalid.");
    }
    return { path, kind: item.kind as "submodule" | "channel-container" | "channel" };
  });
  const attempts = result.attempts.map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Capability I/O attempt is invalid.");
    const item = value as Record<string, unknown>;
    if (![
      "file-read", "file-write", "device", "network", "subprocess", "dynamic-code", "external-io",
    ].includes(String(item.kind))) throw new Error("Capability I/O attempt kind is invalid.");
    const attempt: DesktopStationDriverCapabilityAttempt = {
      kind: item.kind as DesktopStationDriverCapabilityAttemptKind,
      operation: cleanText(item.operation, "Capability I/O operation", 80),
    };
    if (item.targetSha256 !== undefined) {
      if (typeof item.targetSha256 !== "string" || !SHA256_PATTERN.test(item.targetSha256)) throw new Error("Capability I/O target digest is invalid.");
      attempt.targetSha256 = item.targetSha256;
    }
    return attempt;
  });
  if (typeof result.attemptsTruncated !== "boolean") throw new Error("Capability I/O attempt completeness is invalid.");
  const issues = result.issues.map((issue) => cleanText(issue, "Capability issue", 128));
  const truncation = result.truncation;
  if (truncation !== null && truncation !== "depth" && truncation !== "items" && truncation !== "output") {
    throw new Error("Capability truncation evidence is invalid.");
  }
  const allowedFailures: DesktopStationDriverCapabilityFailureCode[] = [
    "source-import-failed", "not-qcodes-instrument", "constructor-failed", "external-io-attempt", "depth-budget",
    "item-budget", "output-budget", "sensitive-metadata", "snapshot-failed", "traversal-failed",
  ];
  if (result.failureCode !== undefined && !allowedFailures.includes(result.failureCode as DesktopStationDriverCapabilityFailureCode)) {
    throw new Error("Capability failure code is invalid.");
  }
  return {
    qcodesVersion: expectedQcodesVersion,
    instrumentInstantiated: result.instrumentInstantiated,
    snapshotUpdateFalse: result.snapshotUpdateFalse,
    parameters,
    submodules,
    attempts,
    attemptsTruncated: result.attemptsTruncated,
    issues,
    truncation,
    ...(result.failureCode ? { failureCode: result.failureCode as DesktopStationDriverCapabilityFailureCode } : {}),
  };
}

export class DesktopStationDriverCapabilityService {
  private readonly sandboxExecutablePath: string;
  private readonly timeoutMs: number;
  private readonly maxDepth: number;
  private readonly maxItems: number;
  private readonly maxOutputBytes: number;
  private readonly maxSourceBytes: number;
  private readonly storagePath: string | null;
  private readonly inventoryStoragePath: string | null;
  private readonly reviewStoragePath: string | null;
  private readonly packageInventoryStoragePath: string | null;
  private readonly packageReviewStoragePath: string | null;
  private readonly reviewSigningKey: Buffer;
  private readonly observedInventories = new Map<string, DesktopStationDriverCapabilityInventoryV1>();
  private readonly observedPackageInventories = new Map<string, DesktopInstalledPackageDriverCapabilityInventoryV1>();

  // `options` stays reachable for the installed-package runtime comparison
  // (`isPackagedManagedRuntime`); the sandbox default is the platform's own
  // executable: macOS sandbox-exec or the Windows AppContainer host.
  constructor(private readonly options: DesktopStationDriverCapabilityServiceOptions = {}) {
    this.sandboxExecutablePath = resolve(options.sandboxExecutablePath ?? defaultSandboxExecutable());
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxDepth = options.maxDepth ?? 8;
    this.maxItems = options.maxItems ?? 2_048;
    this.maxOutputBytes = options.maxOutputBytes ?? 2 * 1024 * 1024;
    this.maxSourceBytes = options.maxSourceBytes ?? 512 * 1024;
    if (
      !Number.isInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 30_000 ||
      !Number.isInteger(this.maxDepth) || this.maxDepth < 1 || this.maxDepth > 32 ||
      !Number.isInteger(this.maxItems) || this.maxItems < 1 || this.maxItems > 16_384 ||
      !Number.isInteger(this.maxOutputBytes) || this.maxOutputBytes < 4_096 || this.maxOutputBytes > 8 * 1024 * 1024 ||
      !Number.isInteger(this.maxSourceBytes) || this.maxSourceBytes < 1_024 || this.maxSourceBytes > 4 * 1024 * 1024
    ) throw new Error("Station driver capability budgets are invalid.");
    this.storagePath = options.storagePath ? resolve(options.storagePath) : null;
    if (this.storagePath) {
      ensurePrivateDirectory(this.storagePath);
      this.inventoryStoragePath = join(this.storagePath, "inventories");
      this.reviewStoragePath = join(this.storagePath, "reviews");
      this.packageInventoryStoragePath = join(this.storagePath, "package-inventories");
      this.packageReviewStoragePath = join(this.storagePath, "package-reviews");
      ensurePrivateDirectory(this.inventoryStoragePath);
      ensurePrivateDirectory(this.reviewStoragePath);
      ensurePrivateDirectory(this.packageInventoryStoragePath);
      ensurePrivateDirectory(this.packageReviewStoragePath);
      this.reviewSigningKey = readOrCreateCapabilityKey(this.storagePath);
    } else {
      this.inventoryStoragePath = null;
      this.reviewStoragePath = null;
      this.packageInventoryStoragePath = null;
      this.packageReviewStoragePath = null;
      this.reviewSigningKey = randomBytes(32);
    }
  }

  async inspect(input: DesktopStationDriverCapabilityInspection): Promise<DesktopStationDriverCapabilityInventoryV1> {
    const normalized = this.normalizeInspection(input);
    const observation = await this.runWorker(normalized);
    const inventory = this.inventory(normalized, observation);
    this.rememberInventory(inventory);
    return structuredClone(inventory);
  }

  async inspectInstalledPackage(
    input: DesktopInstalledPackageDriverCapabilityInspection,
  ): Promise<DesktopInstalledPackageDriverCapabilityInventoryV1> {
    const normalized = this.normalizeInstalledPackageInspection(input);
    const observation = await this.runInstalledPackageWorker(normalized);
    const inventory = this.installedPackageInventory(normalized, observation);
    this.rememberInstalledPackageInventory(inventory);
    return structuredClone(inventory);
  }

  requireAllowedParameterPaths(inventory: DesktopStationDriverCapabilityInventoryV1): string[] {
    void inventory;
    throw new Error("Station driver capability observations are untrusted and cannot be used as an allowlist without an exact user review.");
  }

  confirmObservedParameterReview(input: {
    expectedInventoryId: string;
    expectedSuggestedParameterPathsSha256: string;
    confirmed: boolean;
  }): DesktopStationDriverObservedParameterReviewV1 {
    if (input.confirmed !== true) throw new Error("Explicit parameter capability review confirmation is required.");
    const inventory = this.loadObservedInventory(input.expectedInventoryId);
    if (!inventory) throw new Error("Observed parameter inventory is not a current host-owned observation.");
    if (
      inventory.schemaVersion !== POLICY_REVISION || inventory.inventoryId !== input.expectedInventoryId ||
      !SHA256_PATTERN.test(input.expectedInventoryId)
    ) throw new Error("Observed parameter inventory changed before review.");
    if (
      inventory.observationStatus !== "observed" || inventory.trustedInventoryCompletion !== false ||
      inventory.complete !== false || inventory.runtimeVerified !== false || inventory.truncation !== null ||
      inventory.attempts.length !== 0 || inventory.attemptsTruncated || inventory.failureCode !== undefined ||
      inventory.allowedParameterPaths.length !== 0
    ) throw new Error("Only a clean but explicitly untrusted observation can be reviewed.");
    const suggested = [...inventory.suggestedParameterPaths];
    const reviewedParameterPathsSha256 = sha256(canonicalJson(suggested));
    if (
      !SHA256_PATTERN.test(input.expectedSuggestedParameterPathsSha256) ||
      reviewedParameterPathsSha256 !== input.expectedSuggestedParameterPathsSha256 ||
      canonicalJson(suggested) !== canonicalJson(inventory.parameters.map((parameter) => parameter.path).sort())
    ) throw new Error("Observed parameter list changed before review.");
    const confirmedAt = new Date().toISOString();
    const attestation = {
      schemaVersion: "qdevbot.station-driver-capability-review/1" as const,
      inventoryId: inventory.inventoryId,
      driverRevisionId: inventory.driverRevisionId,
      sourceSha256: inventory.sourceSha256,
      runtimeFingerprintHash: inventory.runtimeFingerprintHash,
      structuredModelSha256: inventory.structuredModelSha256,
      reviewedParameterPathsSha256,
      reviewer: "local-user" as const,
      confirmed: true as const,
      confirmedAt,
      allowedParameterPaths: suggested,
    };
    const review = { ...attestation, reviewId: this.signReview(attestation) };
    this.persistReviewedCapability(inventory, review);
    return review;
  }

  confirmInstalledPackageObservedParameterReview(input: {
    expectedInventoryId: string;
    expectedSuggestedParameterPathsSha256: string;
    confirmed: boolean;
  }): DesktopInstalledPackageDriverObservedParameterReviewV1 {
    if (input.confirmed !== true) throw new Error("Explicit installed package parameter capability review confirmation is required.");
    const inventory = this.loadObservedInstalledPackageInventory(input.expectedInventoryId);
    if (!inventory) throw new Error("Observed installed package parameter inventory is not a current host-owned observation.");
    if (
      inventory.schemaVersion !== PACKAGE_POLICY_REVISION || inventory.artifactKind !== "installed-package" ||
      inventory.inventoryId !== input.expectedInventoryId || !SHA256_PATTERN.test(input.expectedInventoryId)
    ) throw new Error("Observed installed package parameter inventory changed before review.");
    if (
      inventory.observationStatus !== "observed" || inventory.trustedInventoryCompletion !== false ||
      inventory.complete !== false || inventory.runtimeVerified !== false || inventory.truncation !== null ||
      inventory.attempts.length !== 0 || inventory.attemptsTruncated || inventory.failureCode !== undefined ||
      inventory.allowedParameterPaths.length !== 0
    ) throw new Error("Only a clean but explicitly untrusted installed package observation can be reviewed.");
    const suggested = [...inventory.suggestedParameterPaths];
    const reviewedParameterPathsSha256 = sha256(canonicalJson(suggested));
    if (
      !SHA256_PATTERN.test(input.expectedSuggestedParameterPathsSha256) ||
      reviewedParameterPathsSha256 !== input.expectedSuggestedParameterPathsSha256 ||
      canonicalJson(suggested) !== canonicalJson(inventory.parameters.map((parameter) => parameter.path).sort())
    ) throw new Error("Observed installed package parameter list changed before review.");
    const attestation = {
      schemaVersion: "qdevbot.station-driver-package-capability-review/1" as const,
      artifactKind: "installed-package" as const,
      inventoryId: inventory.inventoryId,
      driverRevisionId: inventory.driverRevisionId,
      authoritySha256: inventory.authoritySha256,
      attachmentReviewId: inventory.attachmentReviewId,
      draftId: inventory.draftId,
      draftRevision: inventory.draftRevision,
      capabilityContextSha256: inventory.capabilityContextSha256,
      runtimeFingerprintHash: inventory.runtimeFingerprintHash,
      structuredModelSha256: inventory.structuredModelSha256,
      reviewedParameterPathsSha256,
      reviewer: "local-user" as const,
      confirmed: true as const,
      confirmedAt: new Date().toISOString(),
      allowedParameterPaths: suggested,
    };
    const review = { ...attestation, reviewId: this.signInstalledPackageReview(attestation) };
    this.persistReviewedInstalledPackageCapability(inventory, review);
    return review;
  }

  findReviewedInstalledPackageParameterCapability(
    input: DesktopInstalledPackageDriverReviewedCapabilityQuery,
  ): DesktopInstalledPackageDriverReviewedCapability | null {
    if (
      !SHA256_PATTERN.test(input.driverRevisionId) || !SHA256_PATTERN.test(input.authoritySha256) ||
      !UUID_PATTERN.test(input.attachmentReviewId) || !SHA256_PATTERN.test(input.runtimeFingerprintHash) ||
      !UUID_PATTERN.test(input.draftId) || !Number.isInteger(input.draftRevision) || input.draftRevision < 1 ||
      !SHA256_PATTERN.test(input.capabilityContextSha256) ||
      !SHA256_PATTERN.test(input.structuredModelSha256) || !IDENTIFIER_PATTERN.test(input.instrumentName)
    ) throw new Error("Reviewed installed package Station parameter capability query is invalid.");
    if (
      (input.inventoryId !== undefined && !SHA256_PATTERN.test(input.inventoryId)) ||
      (input.capabilityReviewId !== undefined && !SHA256_PATTERN.test(input.capabilityReviewId))
    ) throw new Error("Reviewed installed package Station parameter capability query is invalid.");
    if (!this.packageReviewStoragePath) return null;
    const { runtimeFingerprintHash: _runtimeFingerprintHash, inventoryId, capabilityReviewId, ...expected } = input;
    return this.listReviewedInstalledPackageParameterCapabilities().find(({ inventory, review }) => {
      const { runtimeFingerprintHash: _storedRuntimeFingerprintHash, ...actual } =
        this.reviewedInstalledPackageCapabilityQuery(inventory);
      return canonicalJson(actual) === canonicalJson(expected) &&
        (inventoryId === undefined || inventory.inventoryId === inventoryId) &&
        (capabilityReviewId === undefined || review.reviewId === capabilityReviewId);
    }) ?? null;
  }

  listReviewedInstalledPackageParameterCapabilities(): DesktopInstalledPackageDriverReviewedCapability[] {
    if (!this.packageReviewStoragePath) return [];
    const entries = readdirSync(this.packageReviewStoragePath, { withFileTypes: true });
    if (entries.length > 4_096) throw new Error("Installed package Station capability review inventory exceeds the supported limit.");
    return entries.map((entry) => {
      if (!/^[a-f0-9]{64}\.json$/.test(entry.name) || !entry.isFile() || entry.isSymbolicLink()) {
        throw new Error("Installed package Station capability review inventory contains an unsafe entry.");
      }
      const path = join(this.packageReviewStoragePath!, entry.name);
      const record = this.readReviewedInstalledPackageCapability(path);
      const query = this.reviewedInstalledPackageCapabilityQuery(record.inventory);
      if (entry.name !== `${reviewedInstalledPackageCapabilityLookupId(query)}.json`) {
        throw new Error("Persisted installed package Station capability review lookup identity is corrupt.");
      }
      return record;
    }).sort((left, right) => (
      right.review.confirmedAt.localeCompare(left.review.confirmedAt)
      || left.inventory.inventoryId.localeCompare(right.inventory.inventoryId)
    ));
  }

  requireReviewedInstalledPackageAllowedParameterPaths(
    inventory: DesktopInstalledPackageDriverCapabilityInventoryV1,
    review: DesktopInstalledPackageDriverObservedParameterReviewV1,
  ): string[] {
    const { reviewId, ...attestation } = review;
    const hostInventory = this.observedPackageInventories.get(inventory.inventoryId);
    const expectedReviewId = this.signInstalledPackageReview(attestation);
    if (
      !hostInventory || canonicalJson(hostInventory) !== canonicalJson(inventory) ||
      review.schemaVersion !== "qdevbot.station-driver-package-capability-review/1" ||
      review.artifactKind !== "installed-package" || !SHA256_PATTERN.test(reviewId) ||
      !timingSafeEqual(Buffer.from(reviewId, "hex"), Buffer.from(expectedReviewId, "hex")) ||
      review.inventoryId !== inventory.inventoryId || review.driverRevisionId !== inventory.driverRevisionId ||
      review.authoritySha256 !== inventory.authoritySha256 || review.attachmentReviewId !== inventory.attachmentReviewId ||
      review.draftId !== inventory.draftId || review.draftRevision !== inventory.draftRevision ||
      review.capabilityContextSha256 !== inventory.capabilityContextSha256 ||
      review.runtimeFingerprintHash !== inventory.runtimeFingerprintHash ||
      review.structuredModelSha256 !== inventory.structuredModelSha256 ||
      review.reviewedParameterPathsSha256 !== sha256(canonicalJson(review.allowedParameterPaths)) ||
      canonicalJson(review.allowedParameterPaths) !== canonicalJson(inventory.suggestedParameterPaths)
    ) throw new Error("Reviewed installed package parameter capability attestation is invalid or stale.");
    return [...review.allowedParameterPaths];
  }

  findReviewedParameterCapability(
    input: DesktopStationDriverReviewedCapabilityQuery,
  ): DesktopStationDriverReviewedCapability | null {
    if (
      !SHA256_PATTERN.test(input.driverRevisionId) || !SHA256_PATTERN.test(input.sourceSha256) ||
      !UUID_PATTERN.test(input.reviewId) || !SHA256_PATTERN.test(input.runtimeFingerprintHash) ||
      !SHA256_PATTERN.test(input.structuredModelSha256) || !IDENTIFIER_PATTERN.test(input.instrumentName)
    ) throw new Error("Reviewed Station parameter capability query is invalid.");
    if (!this.reviewStoragePath) return null;
    const path = join(this.reviewStoragePath, `${reviewedCapabilityLookupId(input)}.json`);
    if (!existsSync(path)) return null;
    return this.readReviewedCapability(path, input);
  }

  listReviewedParameterCapabilities(): DesktopStationDriverReviewedCapability[] {
    if (!this.reviewStoragePath) return [];
    const entries = readdirSync(this.reviewStoragePath, { withFileTypes: true });
    if (entries.length > 4_096) throw new Error("Station capability review inventory exceeds the supported limit.");
    return entries.map((entry) => {
      if (!/^[a-f0-9]{64}\.json$/.test(entry.name) || !entry.isFile() || entry.isSymbolicLink()) {
        throw new Error("Station capability review inventory contains an unsafe entry.");
      }
      const path = join(this.reviewStoragePath!, entry.name);
      const record = this.readReviewedCapability(path);
      const query = this.reviewedCapabilityQuery(record.inventory);
      if (entry.name !== `${reviewedCapabilityLookupId(query)}.json`) {
        throw new Error("Persisted Station capability review lookup identity is corrupt.");
      }
      return record;
    }).sort((left, right) => (
      right.review.confirmedAt.localeCompare(left.review.confirmedAt)
      || left.inventory.inventoryId.localeCompare(right.inventory.inventoryId)
    ));
  }

  private readReviewedCapability(
    path: string,
    expectedQuery?: DesktopStationDriverReviewedCapabilityQuery,
  ): DesktopStationDriverReviewedCapability {
    const record = readSignedCapabilityRecord<DesktopStationDriverReviewedCapability>(path, this.reviewSigningKey);
    const inventory = record.inventory;
    const review = record.review;
    const actualQuery = this.reviewedCapabilityQuery(inventory);
    if (expectedQuery && canonicalJson(actualQuery) !== canonicalJson(expectedQuery)) {
      throw new Error("Reviewed Station parameter capability record does not match its lookup authority.");
    }
    this.observedInventories.set(inventory.inventoryId, structuredClone(inventory));
    this.requireReviewedAllowedParameterPaths(inventory, review);
    return { inventory: structuredClone(inventory), review: structuredClone(review) };
  }

  private reviewedCapabilityQuery(
    inventory: DesktopStationDriverCapabilityInventoryV1,
  ): DesktopStationDriverReviewedCapabilityQuery {
    const query: DesktopStationDriverReviewedCapabilityQuery = {
      driverRevisionId: inventory.driverRevisionId,
      sourceSha256: inventory.sourceSha256,
      reviewId: inventory.reviewId,
      runtimeFingerprintHash: inventory.runtimeFingerprintHash,
      structuredModelSha256: inventory.structuredModelSha256,
      instrumentName: inventory.instrumentName,
    };
    return query;
  }

  requireReviewedAllowedParameterPaths(
    inventory: DesktopStationDriverCapabilityInventoryV1,
    review: DesktopStationDriverObservedParameterReviewV1,
  ): string[] {
    const { reviewId, ...attestation } = review;
    const hostInventory = this.observedInventories.get(inventory.inventoryId);
    const expectedReviewId = this.signReview(attestation);
    if (
      !hostInventory || canonicalJson(hostInventory) !== canonicalJson(inventory) ||
      review.schemaVersion !== "qdevbot.station-driver-capability-review/1" ||
      !SHA256_PATTERN.test(reviewId) || !timingSafeEqual(Buffer.from(reviewId, "hex"), Buffer.from(expectedReviewId, "hex")) ||
      review.inventoryId !== inventory.inventoryId || review.driverRevisionId !== inventory.driverRevisionId ||
      review.sourceSha256 !== inventory.sourceSha256 || review.runtimeFingerprintHash !== inventory.runtimeFingerprintHash ||
      review.structuredModelSha256 !== inventory.structuredModelSha256 ||
      review.reviewedParameterPathsSha256 !== sha256(canonicalJson(review.allowedParameterPaths)) ||
      canonicalJson(review.allowedParameterPaths) !== canonicalJson(inventory.suggestedParameterPaths)
    ) throw new Error("Reviewed parameter capability attestation is invalid or stale.");
    return [...review.allowedParameterPaths];
  }

  private rememberInventory(inventory: DesktopStationDriverCapabilityInventoryV1): void {
    this.observedInventories.set(inventory.inventoryId, structuredClone(inventory));
    if (this.inventoryStoragePath) {
      writeSignedCapabilityRecord(
        join(this.inventoryStoragePath, `${inventory.inventoryId}.json`),
        this.reviewSigningKey,
        inventory,
      );
    }
    while (this.observedInventories.size > 128) {
      const oldest = this.observedInventories.keys().next().value as string | undefined;
      if (!oldest) break;
      this.observedInventories.delete(oldest);
    }
  }

  private loadObservedInventory(inventoryId: string): DesktopStationDriverCapabilityInventoryV1 | undefined {
    if (!SHA256_PATTERN.test(inventoryId)) return undefined;
    const memory = this.observedInventories.get(inventoryId);
    if (memory) return structuredClone(memory);
    if (!this.inventoryStoragePath) return undefined;
    const path = join(this.inventoryStoragePath, `${inventoryId}.json`);
    if (!existsSync(path)) return undefined;
    const inventory = readSignedCapabilityRecord<DesktopStationDriverCapabilityInventoryV1>(path, this.reviewSigningKey);
    if (inventory.inventoryId !== inventoryId) throw new Error("Persisted Station capability inventory identity is corrupt.");
    this.observedInventories.set(inventoryId, structuredClone(inventory));
    return inventory;
  }

  private persistReviewedCapability(
    inventory: DesktopStationDriverCapabilityInventoryV1,
    review: DesktopStationDriverObservedParameterReviewV1,
  ): void {
    if (!this.reviewStoragePath) return;
    const query: DesktopStationDriverReviewedCapabilityQuery = {
      driverRevisionId: inventory.driverRevisionId,
      sourceSha256: inventory.sourceSha256,
      reviewId: inventory.reviewId,
      runtimeFingerprintHash: inventory.runtimeFingerprintHash,
      structuredModelSha256: inventory.structuredModelSha256,
      instrumentName: inventory.instrumentName,
    };
    writeSignedCapabilityRecord(
      join(this.reviewStoragePath, `${reviewedCapabilityLookupId(query)}.json`),
      this.reviewSigningKey,
      { inventory, review } satisfies DesktopStationDriverReviewedCapability,
    );
  }

  private signReview(attestation: Omit<DesktopStationDriverObservedParameterReviewV1, "reviewId">): string {
    return createHmac("sha256", this.reviewSigningKey).update(canonicalJson(attestation)).digest("hex");
  }

  private rememberInstalledPackageInventory(inventory: DesktopInstalledPackageDriverCapabilityInventoryV1): void {
    this.observedPackageInventories.set(inventory.inventoryId, structuredClone(inventory));
    if (this.packageInventoryStoragePath) {
      writeSignedCapabilityRecord(
        join(this.packageInventoryStoragePath, `${inventory.inventoryId}.json`),
        this.reviewSigningKey,
        inventory,
      );
    }
    while (this.observedPackageInventories.size > 128) {
      const oldest = this.observedPackageInventories.keys().next().value as string | undefined;
      if (!oldest) break;
      this.observedPackageInventories.delete(oldest);
    }
  }

  private loadObservedInstalledPackageInventory(
    inventoryId: string,
  ): DesktopInstalledPackageDriverCapabilityInventoryV1 | undefined {
    if (!SHA256_PATTERN.test(inventoryId)) return undefined;
    const memory = this.observedPackageInventories.get(inventoryId);
    if (memory) return structuredClone(memory);
    if (!this.packageInventoryStoragePath) return undefined;
    const path = join(this.packageInventoryStoragePath, `${inventoryId}.json`);
    if (!existsSync(path)) return undefined;
    const inventory = readSignedCapabilityRecord<DesktopInstalledPackageDriverCapabilityInventoryV1>(path, this.reviewSigningKey);
    if (
      inventory.inventoryId !== inventoryId || inventory.schemaVersion !== PACKAGE_POLICY_REVISION ||
      inventory.artifactKind !== "installed-package"
    ) throw new Error("Persisted installed package Station capability inventory identity is corrupt.");
    this.observedPackageInventories.set(inventoryId, structuredClone(inventory));
    return inventory;
  }

  private persistReviewedInstalledPackageCapability(
    inventory: DesktopInstalledPackageDriverCapabilityInventoryV1,
    review: DesktopInstalledPackageDriverObservedParameterReviewV1,
  ): void {
    if (!this.packageReviewStoragePath) return;
    const query = this.reviewedInstalledPackageCapabilityQuery(inventory);
    writeSignedCapabilityRecord(
      join(this.packageReviewStoragePath, `${reviewedInstalledPackageCapabilityLookupId(query)}.json`),
      this.reviewSigningKey,
      { inventory, review } satisfies DesktopInstalledPackageDriverReviewedCapability,
    );
  }

  private readReviewedInstalledPackageCapability(
    path: string,
    expectedQuery?: DesktopInstalledPackageDriverReviewedCapabilityQuery,
  ): DesktopInstalledPackageDriverReviewedCapability {
    const record = readSignedCapabilityRecord<DesktopInstalledPackageDriverReviewedCapability>(path, this.reviewSigningKey);
    const actualQuery = this.reviewedInstalledPackageCapabilityQuery(record.inventory);
    if (expectedQuery && canonicalJson(actualQuery) !== canonicalJson(expectedQuery)) {
      throw new Error("Reviewed installed package Station parameter capability does not match its lookup authority.");
    }
    this.observedPackageInventories.set(record.inventory.inventoryId, structuredClone(record.inventory));
    this.requireReviewedInstalledPackageAllowedParameterPaths(record.inventory, record.review);
    return structuredClone(record);
  }

  private reviewedInstalledPackageCapabilityQuery(
    inventory: DesktopInstalledPackageDriverCapabilityInventoryV1,
  ): DesktopInstalledPackageDriverReviewedCapabilityQuery {
    return {
      driverRevisionId: inventory.driverRevisionId,
      authoritySha256: inventory.authoritySha256,
      attachmentReviewId: inventory.attachmentReviewId,
      draftId: inventory.draftId,
      draftRevision: inventory.draftRevision,
      capabilityContextSha256: inventory.capabilityContextSha256,
      runtimeFingerprintHash: inventory.runtimeFingerprintHash,
      structuredModelSha256: inventory.structuredModelSha256,
      instrumentName: inventory.instrumentName,
    };
  }

  private signInstalledPackageReview(
    attestation: Omit<DesktopInstalledPackageDriverObservedParameterReviewV1, "reviewId">,
  ): string {
    return createHmac("sha256", this.reviewSigningKey)
      .update("qdevbot.station-driver-package-capability-review\0")
      .update(canonicalJson(attestation))
      .digest("hex");
  }

  private normalizeInspection(input: DesktopStationDriverCapabilityInspection): NormalizedInspection {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Station driver capability inspection is invalid.");
    const driver = input.driver;
    if (
      !driver || !SHA256_PATTERN.test(driver.driverRevisionId) || !SHA256_PATTERN.test(driver.sourceSha256) ||
      sha256(driver.source) !== driver.sourceSha256 || Buffer.byteLength(driver.source) > this.maxSourceBytes
    ) throw new Error("Station driver source hash or size is invalid.");
    if (!MODULE_PATTERN.test(driver.moduleName) || !IDENTIFIER_PATTERN.test(driver.className)) throw new Error("Station driver entry point is invalid.");
    if (
      !input.review || input.review.confirmed !== true || !UUID_PATTERN.test(input.review.reviewId) ||
      input.review.driverRevisionId !== driver.driverRevisionId || input.review.sourceSha256 !== driver.sourceSha256
    ) throw new Error("Station driver review does not match the exact driver source.");
    exactRuntimeIdentity(input.runtimeFingerprint);
    if (!SHA256_PATTERN.test(input.structuredModelSha256) || sha256(canonicalJson(input.model)) !== input.structuredModelSha256) {
      throw new Error("Station structured model hash is invalid.");
    }
    if (!input.model || input.model.schemaVersion !== "qdevbot.station-yaml-builder/1" || !Array.isArray(input.model.instruments)) {
      throw new Error("Station structured model is invalid.");
    }
    const matches = input.model.instruments.filter((instrument) => instrument.name === input.instrumentName);
    if (matches.length !== 1 || !IDENTIFIER_PATTERN.test(input.instrumentName)) throw new Error("Station capability instrument selection is invalid.");
    const instrument = matches[0]!;
    if (instrument.driverRevisionId !== driver.driverRevisionId) throw new Error("Station model instrument does not use the reviewed driver revision.");
    const constructorArguments: Record<string, unknown> = { name: instrument.name };
    if (instrument.address !== undefined) {
      if (!instrument.address || instrument.address.length > 2_048 || CREDENTIAL_MATERIAL.test(instrument.address)) {
        throw new Error("Station model address contains unsafe material.");
      }
      constructorArguments.address = instrument.address;
    }
    if (instrument.port !== undefined) {
      if (!Number.isInteger(instrument.port) || instrument.port < 1 || instrument.port > 65_535) throw new Error("Station model port is invalid.");
      constructorArguments.port = instrument.port;
    }
    if (!Array.isArray(instrument.init) || instrument.init.length > 256) throw new Error("Station model init arguments are invalid.");
    for (const entry of instrument.init) {
      if (!IDENTIFIER_PATTERN.test(entry.name) || ["name", "address", "port"].includes(entry.name) || SENSITIVE_KEY.test(entry.name) || entry.name in constructorArguments) {
        throw new Error("Station model init argument is unsafe or duplicated.");
      }
      constructorArguments[entry.name] = stationValueToPlain(entry.value);
    }
    const layout = resolveSelectedPythonLayout(input.runtimeFingerprint.environment.pythonPath);
    const pythonRealPath = windowsVenvBaseInterpreter(input.runtimeFingerprint.environment.pythonPath) ?? layout.executableRealPath;
    const sandboxAttestation = attestSandboxExecutable(this.sandboxExecutablePath);
    prepareWindowsSandboxRuntime(
      this.sandboxExecutablePath,
      sandboxAttestation,
      pythonRealPath,
      input.runtimeFingerprint.python.prefixRealPath,
      input.runtimeFingerprint.python.basePrefixRealPath,
    );
    return {
      input,
      pythonRealPath,
      runtimeRoot: input.runtimeFingerprint.python.prefixRealPath,
      baseRuntimeRoot: input.runtimeFingerprint.python.basePrefixRealPath,
      sitePackages: [...input.runtimeFingerprint.python.sitePackagesRealPaths],
      instrument,
      structuredInstrumentSha256: sha256(canonicalJson(instrument)),
      constructorArguments,
      sandboxAttestation,
    };
  }

  private normalizeInstalledPackageInspection(
    input: DesktopInstalledPackageDriverCapabilityInspection,
  ): NormalizedInstalledPackageInspection {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("Installed package Station capability inspection is invalid.");
    }
    const driver = input.driver;
    const authority = driver?.authority;
    if (
      !driver || !authority || authority.schemaVersion !== "qdevbot.installed-package-driver/1" ||
      !UUID_PATTERN.test(input.draftId) || !Number.isInteger(input.draftRevision) || input.draftRevision < 1 ||
      !SHA256_PATTERN.test(input.capabilityContextSha256) ||
      !SHA256_PATTERN.test(driver.driverRevisionId) || !SHA256_PATTERN.test(driver.authoritySha256) ||
      sha256(canonicalJson(authority)) !== driver.authoritySha256 ||
      sha256(canonicalJson({ artifactKind: "installed-package", authoritySha256: driver.authoritySha256, authority })) !== driver.driverRevisionId
    ) throw new Error("Installed package driver authority is invalid.");
    if (
      !MODULE_PATTERN.test(authority.moduleName) || !IDENTIFIER_PATTERN.test(authority.className) ||
      authority.importedDriverType !== `${authority.moduleName}.${authority.className}` ||
      !/^[a-z0-9][a-z0-9.-]{0,127}$/.test(authority.distribution) || !authority.version || authority.version.length > 128 ||
      !SHA256_PATTERN.test(authority.moduleSourceSha256) ||
      !Number.isSafeInteger(authority.moduleSourceSize) || authority.moduleSourceSize < 1 || authority.moduleSourceSize > this.maxSourceBytes ||
      authority.staticScanPolicyRevision !== "qdevbot.driver-static-scan/2" ||
      !SHA256_PATTERN.test(authority.staticScanSha256) || sha256(canonicalJson(authority.staticScan)) !== authority.staticScanSha256 ||
      authority.packageArtifact.version !== authority.version || authority.packageArtifact.editable ||
      authority.packageArtifact.recordVerified !== true ||
      !authority.moduleRelativePath || isAbsolute(authority.moduleRelativePath) ||
      authority.moduleRelativePath.split(/[\\/]/u).some((part) => !part || part === "." || part === "..")
    ) throw new Error("Installed package driver entry point is invalid.");
    if (
      !input.attachmentReview || input.attachmentReview.confirmed !== true ||
      !UUID_PATTERN.test(input.attachmentReview.reviewId) ||
      input.attachmentReview.driverRevisionId !== driver.driverRevisionId ||
      input.attachmentReview.authoritySha256 !== driver.authoritySha256
    ) throw new Error("Installed package attachment review does not match the exact driver authority.");
    exactRuntimeIdentity(input.runtimeFingerprint);
    if (!installedPackageAuthorityMatchesRuntime({
      authority,
      currentRuntime: input.runtimeFingerprint,
      currentRuntimeIsPackagedManaged: this.options.isPackagedManagedRuntime?.(input.runtimeFingerprint) === true,
    })) throw new Error("Installed package authority does not match the selected runtime fingerprint.");
    if (!SHA256_PATTERN.test(input.structuredModelSha256) || sha256(canonicalJson(input.model)) !== input.structuredModelSha256) {
      throw new Error("Station structured model hash is invalid.");
    }
    if (!input.model || input.model.schemaVersion !== "qdevbot.station-yaml-builder/1" || !Array.isArray(input.model.instruments)) {
      throw new Error("Station structured model is invalid.");
    }
    const matches = input.model.instruments.filter((instrument) => instrument.name === input.instrumentName);
    if (matches.length !== 1 || !IDENTIFIER_PATTERN.test(input.instrumentName)) {
      throw new Error("Station capability instrument selection is invalid.");
    }
    const instrument = matches[0]!;
    if (instrument.driverRevisionId !== driver.driverRevisionId) {
      throw new Error("Station model instrument does not use the reviewed installed package revision.");
    }
    const constructorArguments: Record<string, unknown> = { name: instrument.name };
    if (instrument.address !== undefined) {
      if (!instrument.address || instrument.address.length > 2_048 || CREDENTIAL_MATERIAL.test(instrument.address)) {
        throw new Error("Station model address contains unsafe material.");
      }
      constructorArguments.address = instrument.address;
    }
    if (instrument.port !== undefined) {
      if (!Number.isInteger(instrument.port) || instrument.port < 1 || instrument.port > 65_535) {
        throw new Error("Station model port is invalid.");
      }
      constructorArguments.port = instrument.port;
    }
    if (!Array.isArray(instrument.init) || instrument.init.length > 256) {
      throw new Error("Station model init arguments are invalid.");
    }
    for (const entry of instrument.init) {
      if (
        !IDENTIFIER_PATTERN.test(entry.name) || ["name", "address", "port"].includes(entry.name) ||
        SENSITIVE_KEY.test(entry.name) || entry.name in constructorArguments
      ) throw new Error("Station model init argument is unsafe or duplicated.");
      constructorArguments[entry.name] = stationValueToPlain(entry.value);
    }
    const candidates = input.runtimeFingerprint.python.sitePackagesRealPaths
      .map((root) => resolve(root, authority.moduleRelativePath))
      .filter((candidate) => existsSync(candidate));
    if (candidates.length !== 1) throw new Error("Installed package module path is unavailable or ambiguous.");
    const moduleSourcePath = candidates[0]!;
    const moduleStatus = lstatSync(moduleSourcePath);
    if (
      moduleStatus.isSymbolicLink() || !moduleStatus.isFile() || moduleStatus.nlink !== 1 ||
      moduleStatus.size !== authority.moduleSourceSize || realpathSync(moduleSourcePath) !== moduleSourcePath ||
      sha256(readFileSync(moduleSourcePath)) !== authority.moduleSourceSha256
    ) throw new Error("Installed package module no longer matches its reviewed authority.");
    const layout = resolveSelectedPythonLayout(input.runtimeFingerprint.environment.pythonPath);
    const pythonRealPath = windowsVenvBaseInterpreter(input.runtimeFingerprint.environment.pythonPath) ?? layout.executableRealPath;
    const sandboxAttestation = attestSandboxExecutable(this.sandboxExecutablePath);
    prepareWindowsSandboxRuntime(
      this.sandboxExecutablePath,
      sandboxAttestation,
      pythonRealPath,
      input.runtimeFingerprint.python.prefixRealPath,
      input.runtimeFingerprint.python.basePrefixRealPath,
    );
    return {
      input,
      pythonRealPath,
      runtimeRoot: input.runtimeFingerprint.python.prefixRealPath,
      baseRuntimeRoot: input.runtimeFingerprint.python.basePrefixRealPath,
      sitePackages: [...input.runtimeFingerprint.python.sitePackagesRealPaths],
      instrument,
      structuredInstrumentSha256: sha256(canonicalJson(instrument)),
      constructorArguments,
      moduleSourcePath,
      sandboxAttestation,
    };
  }

  private async runWorker(normalized: NormalizedInspection): Promise<WorkerResult> {
    const runRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-capability-")));
    applyPrivateMode(runRoot, 0o700);
    const profilePath = join(runRoot, "capability-profile.sb");
    const workerPath = join(runRoot, "capability-worker.py");
    const sourcePath = join(runRoot, `${basename(normalized.input.driver.moduleName.replaceAll(".", "_"))}.py`);
    const requestPath = join(runRoot, "request.json");
    writeFileSync(profilePath, CAPABILITY_SANDBOX_PROFILE, { encoding: "utf8", mode: 0o600 });
    writeFileSync(workerPath, CAPABILITY_WORKER, { encoding: "utf8", mode: 0o600 });
    writeFileSync(sourcePath, normalized.input.driver.source, { encoding: "utf8", mode: 0o600 });
    const request = {
      artifactKind: "source",
      sourcePath,
      sourceSha256: normalized.input.driver.sourceSha256,
      moduleName: normalized.input.driver.moduleName,
      className: normalized.input.driver.className,
      qcodesVersion: normalized.input.runtimeFingerprint.packages.qcodes,
      sitePackages: normalized.sitePackages,
      allowedReadRoots: [runRoot, normalized.runtimeRoot, normalized.baseRuntimeRoot],
      constructorArguments: materializeFrozenCapabilityAssets(normalized.constructorArguments, runRoot),
      maxDepth: this.maxDepth,
      maxItems: this.maxItems,
      maxOutputBytes: this.maxOutputBytes,
      maxSourceBytes: this.maxSourceBytes,
    };
    writeFileSync(requestPath, `${JSON.stringify(request)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      const outcome = await this.spawnWorker(normalized, runRoot, profilePath, workerPath, requestPath);
      if (outcome.kind === "timeout") return this.failedWorkerResult(normalized, "timeout");
      if (outcome.kind === "overflow") return this.failedWorkerResult(normalized, "output-budget", "output");
      if (outcome.kind === "unavailable") return this.failedWorkerResult(normalized, "sandbox-unavailable");
      if (outcome.kind !== "completed") return this.failedWorkerResult(normalized, "protocol-failed");
      if (outcome.code !== 0 || outcome.signal || outcome.stderr.length > 0) return this.failedWorkerResult(normalized, "protocol-failed");
      const lines = outcome.stdout.trim().split(/\r?\n/).filter(Boolean);
      if (lines.length !== 1) return this.failedWorkerResult(normalized, "protocol-failed");
      try {
        return normalizeWorkerResult(JSON.parse(lines[0]!), normalized.input.runtimeFingerprint.packages.qcodes);
      } catch {
        return this.failedWorkerResult(normalized, "protocol-failed");
      }
    } finally {
      rmSync(runRoot, { recursive: true, force: true });
    }
  }

  private async runInstalledPackageWorker(normalized: NormalizedInstalledPackageInspection): Promise<WorkerResult> {
    const runRoot = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-package-capability-")));
    applyPrivateMode(runRoot, 0o700);
    const profilePath = join(runRoot, "capability-profile.sb");
    const workerPath = join(runRoot, "capability-worker.py");
    const requestPath = join(runRoot, "request.json");
    writeFileSync(profilePath, CAPABILITY_SANDBOX_PROFILE, { encoding: "utf8", mode: 0o600 });
    writeFileSync(workerPath, CAPABILITY_WORKER, { encoding: "utf8", mode: 0o600 });
    const request = {
      artifactKind: "installed-package",
      moduleSourcePath: normalized.moduleSourcePath,
      moduleSourceSha256: normalized.input.driver.authority.moduleSourceSha256,
      moduleName: normalized.input.driver.authority.moduleName,
      className: normalized.input.driver.authority.className,
      qcodesVersion: normalized.input.runtimeFingerprint.packages.qcodes,
      sitePackages: normalized.sitePackages,
      allowedReadRoots: [runRoot, normalized.runtimeRoot, normalized.baseRuntimeRoot],
      constructorArguments: normalized.constructorArguments,
      maxDepth: this.maxDepth,
      maxItems: this.maxItems,
      maxOutputBytes: this.maxOutputBytes,
      maxSourceBytes: this.maxSourceBytes,
    };
    writeFileSync(requestPath, `${JSON.stringify(request)}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      const outcome = await this.spawnWorker(normalized, runRoot, profilePath, workerPath, requestPath);
      if (outcome.kind === "timeout") return this.failedWorkerResult(normalized, "timeout");
      if (outcome.kind === "overflow") return this.failedWorkerResult(normalized, "output-budget", "output");
      if (outcome.kind === "unavailable") return this.failedWorkerResult(normalized, "sandbox-unavailable");
      if (outcome.kind !== "completed") return this.failedWorkerResult(normalized, "protocol-failed");
      if (outcome.code !== 0 || outcome.signal || outcome.stderr.length > 0) {
        return this.failedWorkerResult(normalized, "protocol-failed");
      }
      const lines = outcome.stdout.trim().split(/\r?\n/).filter(Boolean);
      if (lines.length !== 1) return this.failedWorkerResult(normalized, "protocol-failed");
      try {
        return normalizeWorkerResult(JSON.parse(lines[0]!), normalized.input.runtimeFingerprint.packages.qcodes);
      } catch {
        return this.failedWorkerResult(normalized, "protocol-failed");
      }
    } finally {
      rmSync(runRoot, { recursive: true, force: true });
    }
  }

  private spawnWorker(
    normalized: NormalizedCapabilityInspection,
    runRoot: string,
    profilePath: string,
    workerPath: string,
    requestPath: string,
  ): Promise<
    | { kind: "completed"; code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }
    | { kind: "timeout" | "overflow" | "unavailable" }
  > {
    const args = process.platform === "win32"
      ? [
          "--run-root", runRoot,
          "--runtime-root", normalized.runtimeRoot,
          "--base-runtime-root", normalized.baseRuntimeRoot,
          "--timeout-ms", String(this.timeoutMs),
          "--",
          normalized.pythonRealPath,
          "-I", "-S", "-B", workerPath, requestPath,
        ]
      : [
          "-f", profilePath,
          "-D", `PYTHON_REAL=${normalized.pythonRealPath}`,
          "-D", `RUNTIME_ROOT=${normalized.runtimeRoot}`,
          "-D", `BASE_RUNTIME_ROOT=${normalized.baseRuntimeRoot}`,
          "-D", `RUN_ROOT=${runRoot}`,
          normalized.pythonRealPath,
          "-I", "-S", "-B", workerPath, requestPath,
        ];
    return new Promise((resolvePromise) => {
      const child = spawn(this.sandboxExecutablePath, args, {
        cwd: runRoot,
        shell: false,
        env: {
          HOME: runRoot,
          USERPROFILE: runRoot,
          TEMP: runRoot,
          TMP: runRoot,
          TMPDIR: runRoot,
          LANG: "C",
          LC_ALL: "C",
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONNOUSERSITE: "1",
          ...(process.platform === "win32" ? {
            LOCALAPPDATA: process.env.LOCALAPPDATA,
            QCODES_USER_PATH: ".\\.qcodes",
            SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
            WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? process.env.SYSTEMROOT,
          } : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let stderr: Buffer<ArrayBufferLike> = Buffer.alloc(0);
      let terminal: "timeout" | "overflow" | "unavailable" | null = null;
      const timer = setTimeout(() => {
        terminal = "timeout";
        child.kill("SIGKILL");
      }, this.timeoutMs);
      const collect = (current: Buffer<ArrayBufferLike>, chunk: Buffer<ArrayBufferLike>): Buffer<ArrayBufferLike> => {
        const combined = Buffer.concat([current, chunk]);
        if (combined.length > this.maxOutputBytes) {
          terminal = "overflow";
          child.kill("SIGKILL");
        }
        return combined.subarray(0, this.maxOutputBytes + 1);
      };
      child.stdout.on("data", (chunk: Buffer) => { stdout = collect(stdout, chunk); });
      child.stderr.on("data", (chunk: Buffer) => { stderr = collect(stderr, chunk); });
      child.once("error", () => {
        clearTimeout(timer);
        terminal = "unavailable";
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (terminal) return resolvePromise({ kind: terminal });
        resolvePromise({ kind: "completed", code, signal, stdout: stdout.toString("utf8"), stderr: stderr.toString("utf8") });
      });
    });
  }

  private failedWorkerResult(
    normalized: NormalizedCapabilityInspection,
    failureCode: DesktopStationDriverCapabilityFailureCode,
    truncation: WorkerResult["truncation"] = null,
  ): WorkerResult {
    return {
      qcodesVersion: normalized.input.runtimeFingerprint.packages.qcodes,
      instrumentInstantiated: false,
      snapshotUpdateFalse: false,
      parameters: [],
      submodules: [],
      attempts: [],
      attemptsTruncated: false,
      issues: [failureCode],
      truncation,
      failureCode,
    };
  }

  private inventory(normalized: NormalizedInspection, observation: WorkerResult): DesktopStationDriverCapabilityInventoryV1 {
    const observationSucceeded = (
      observation.failureCode === undefined && observation.truncation === null && observation.issues.length === 0 &&
      observation.attempts.length === 0 && !observation.attemptsTruncated && observation.instrumentInstantiated &&
      observation.snapshotUpdateFalse
    );
    const suggestedParameterPaths = observation.parameters.map((parameter) => parameter.path).sort();
    const allowedParameterPaths: string[] = [];
    const identity = {
      policyRevision: POLICY_REVISION,
      driverRevisionId: normalized.input.driver.driverRevisionId,
      sourceSha256: normalized.input.driver.sourceSha256,
      reviewId: normalized.input.review.reviewId,
      runtimeFingerprintHash: normalized.input.runtimeFingerprint.fingerprintHash,
      qcodesVersion: observation.qcodesVersion,
      structuredModelSha256: normalized.input.structuredModelSha256,
      structuredInstrumentSha256: normalized.structuredInstrumentSha256,
      instrumentName: normalized.instrument.name,
      sandbox: {
        providerId: normalized.sandboxAttestation.providerId,
        sandboxExecutablePath: this.sandboxExecutablePath,
        sandboxExecutableSha256: normalized.sandboxAttestation.executableSha256,
        policySha256: normalized.sandboxAttestation.policySha256,
        workerSha256: sha256(CAPABILITY_WORKER),
        attested: true as const,
      },
      policySha256: normalized.sandboxAttestation.policySha256,
      workerSha256: sha256(CAPABILITY_WORKER),
      limits: {
        timeoutMs: this.timeoutMs,
        maxDepth: this.maxDepth,
        maxItems: this.maxItems,
        maxOutputBytes: this.maxOutputBytes,
        maxSourceBytes: this.maxSourceBytes,
      },
      observation,
      trustedInventoryCompletion: false,
      suggestedParameterPaths,
      allowedParameterPaths,
    };
    return {
      schemaVersion: POLICY_REVISION,
      inventoryId: sha256(canonicalJson(identity)),
      driverRevisionId: normalized.input.driver.driverRevisionId,
      sourceSha256: normalized.input.driver.sourceSha256,
      reviewId: normalized.input.review.reviewId,
      runtimeFingerprintHash: normalized.input.runtimeFingerprint.fingerprintHash,
      qcodesVersion: observation.qcodesVersion,
      structuredModelSha256: normalized.input.structuredModelSha256,
      structuredInstrumentSha256: normalized.structuredInstrumentSha256,
      instrumentName: normalized.instrument.name,
      sandbox: {
        providerId: normalized.sandboxAttestation.providerId,
        sandboxExecutablePath: this.sandboxExecutablePath,
        sandboxExecutableSha256: normalized.sandboxAttestation.executableSha256,
        policySha256: normalized.sandboxAttestation.policySha256,
        workerSha256: sha256(CAPABILITY_WORKER),
        attested: true,
      },
      policySha256: normalized.sandboxAttestation.policySha256,
      workerSha256: sha256(CAPABILITY_WORKER),
      observedAt: new Date().toISOString(),
      observationStatus: observationSucceeded ? "observed" : "failed",
      trustedInventoryCompletion: false,
      complete: false,
      runtimeVerified: false,
      instrumentInstantiated: observation.instrumentInstantiated,
      snapshotUpdateFalse: observation.snapshotUpdateFalse,
      externalIoAllowed: false,
      parameters: structuredClone(observation.parameters),
      submodules: structuredClone(observation.submodules),
      attempts: structuredClone(observation.attempts),
      attemptsTruncated: observation.attemptsTruncated,
      issues: [...observation.issues],
      truncation: observation.truncation,
      ...(observation.failureCode ? { failureCode: observation.failureCode } : {}),
      suggestedParameterPaths,
      allowedParameterPaths,
    };
  }

  private installedPackageInventory(
    normalized: NormalizedInstalledPackageInspection,
    observation: WorkerResult,
  ): DesktopInstalledPackageDriverCapabilityInventoryV1 {
    const observationSucceeded = (
      observation.failureCode === undefined && observation.truncation === null && observation.issues.length === 0 &&
      observation.attempts.length === 0 && !observation.attemptsTruncated && observation.instrumentInstantiated &&
      observation.snapshotUpdateFalse
    );
    const suggestedParameterPaths = observation.parameters.map((parameter) => parameter.path).sort();
    const allowedParameterPaths: string[] = [];
    const sandbox = {
      providerId: normalized.sandboxAttestation.providerId,
      sandboxExecutablePath: this.sandboxExecutablePath,
      sandboxExecutableSha256: normalized.sandboxAttestation.executableSha256,
      policySha256: normalized.sandboxAttestation.policySha256,
      workerSha256: sha256(CAPABILITY_WORKER),
      attested: true as const,
    };
    const identity = {
      policyRevision: PACKAGE_POLICY_REVISION,
      artifactKind: "installed-package" as const,
      driverRevisionId: normalized.input.driver.driverRevisionId,
      authoritySha256: normalized.input.driver.authoritySha256,
      attachmentReviewId: normalized.input.attachmentReview.reviewId,
      draftId: normalized.input.draftId,
      draftRevision: normalized.input.draftRevision,
      capabilityContextSha256: normalized.input.capabilityContextSha256,
      runtimeFingerprintHash: normalized.input.runtimeFingerprint.fingerprintHash,
      qcodesVersion: observation.qcodesVersion,
      structuredModelSha256: normalized.input.structuredModelSha256,
      structuredInstrumentSha256: normalized.structuredInstrumentSha256,
      instrumentName: normalized.instrument.name,
      sandbox,
      limits: {
        timeoutMs: this.timeoutMs,
        maxDepth: this.maxDepth,
        maxItems: this.maxItems,
        maxOutputBytes: this.maxOutputBytes,
        maxSourceBytes: this.maxSourceBytes,
      },
      observation,
      trustedInventoryCompletion: false,
      suggestedParameterPaths,
      allowedParameterPaths,
    };
    return {
      schemaVersion: PACKAGE_POLICY_REVISION,
      artifactKind: "installed-package",
      inventoryId: sha256(canonicalJson(identity)),
      driverRevisionId: normalized.input.driver.driverRevisionId,
      authoritySha256: normalized.input.driver.authoritySha256,
      attachmentReviewId: normalized.input.attachmentReview.reviewId,
      draftId: normalized.input.draftId,
      draftRevision: normalized.input.draftRevision,
      capabilityContextSha256: normalized.input.capabilityContextSha256,
      runtimeFingerprintHash: normalized.input.runtimeFingerprint.fingerprintHash,
      qcodesVersion: observation.qcodesVersion,
      structuredModelSha256: normalized.input.structuredModelSha256,
      structuredInstrumentSha256: normalized.structuredInstrumentSha256,
      instrumentName: normalized.instrument.name,
      sandbox,
      policySha256: normalized.sandboxAttestation.policySha256,
      workerSha256: sha256(CAPABILITY_WORKER),
      observedAt: new Date().toISOString(),
      observationStatus: observationSucceeded ? "observed" : "failed",
      trustedInventoryCompletion: false,
      complete: false,
      runtimeVerified: false,
      instrumentInstantiated: observation.instrumentInstantiated,
      snapshotUpdateFalse: observation.snapshotUpdateFalse,
      externalIoAllowed: false,
      parameters: structuredClone(observation.parameters),
      submodules: structuredClone(observation.submodules),
      attempts: structuredClone(observation.attempts),
      attemptsTruncated: observation.attemptsTruncated,
      issues: [...observation.issues],
      truncation: observation.truncation,
      ...(observation.failureCode ? { failureCode: observation.failureCode } : {}),
      suggestedParameterPaths,
      allowedParameterPaths,
    };
  }
}
