import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createSocket, type Socket as DatagramSocket } from "node:dgram";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  DesktopDriverProbeSandboxAttestation,
  DesktopInstalledPackageDriverAuthority,
  DesktopRuntimeFingerprint,
  DesktopStationDriverProbeFailureCode,
  DesktopStationPackageDriverProbeResult,
  DesktopStationSourceDriverProbeResult,
} from "./contract.js";
import { resolveSelectedPythonLayout, windowsVenvBaseInterpreter } from "./runtime-environment-service.js";
import {
  attestSandboxExecutable,
  defaultSandboxExecutable,
  prepareWindowsSandboxRuntime,
  WINDOWS_SANDBOX_POLICY,
  WINDOWS_SANDBOX_POLICY_REVISION,
  WINDOWS_SANDBOX_PROVIDER,
} from "./station-driver-capability-service.js";
import { applyPrivateMode, renameReplaceSync } from "./platform-filesystem.js";

export const MACOS_DRIVER_PROBE_POLICY = "qdevbot.macos-seatbelt/1" as const;
const DEFAULT_SANDBOX_EXECUTABLE = "/usr/bin/sandbox-exec" as const;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const SAFE_DOTTED_MODULE_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}(?:\.[A-Za-z_][A-Za-z0-9_]{0,127}){0,15}$/;
const SAFE_CLASS_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const SAFE_DISTRIBUTION_PATTERN = /^[a-z0-9][a-z0-9.-]{0,127}$/;

export const MACOS_DRIVER_PROBE_PROFILE = `(version 1)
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
  (path-ancestors (param "REVISION_ROOT"))
  (literal (param "REVISION_ROOT"))
  (subpath (param "REVISION_ROOT"))
  (path-ancestors (param "PROBE_HOME"))
  (literal (param "PROBE_HOME"))
  (subpath (param "PROBE_HOME"))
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

/** Driver probe budgets, shared by both platforms. The macOS worker applies
 * the CPU bound through RLIMIT_CPU; the Windows AppContainer host applies the
 * same 15 s through its Job object when this runner passes
 * `--cpu-budget driver-probe` (`desktop/native/windows-sandbox-host.cs`;
 * capability inspection keeps the host's 8 s default). The wall clock is this
 * runner's own timer on macOS and `--timeout-ms` on Windows. */
export const DRIVER_PROBE_CPU_SECONDS = 15;
export const DRIVER_PROBE_WALL_CLOCK_MS = 20_000;
/** NTSTATUS STATUS_QUOTA_EXCEEDED: the exit code of a process the Windows Job object ended for its CPU limit. */
const WINDOWS_JOB_CPU_LIMIT_EXIT_CODE = 0xC0000044;

export const MACOS_DRIVER_PROBE_WORKER = String.raw`import ast, contextlib, ctypes, hashlib, importlib.util, json, os, pathlib, socket, stat, subprocess, sys

try:
    import resource
except ImportError:
    resource = None

MAX_REQUEST_BYTES = 1024 * 1024
MAX_SOURCE_BYTES = 512 * 1024

def exact_keys(value, keys):
    if not isinstance(value, dict) or set(value.keys()) != set(keys):
        raise ValueError('invalid request shape')

def bounded_text(value, limit):
    return isinstance(value, str) and 0 < len(value) <= limit and value == value.strip() and not any(ord(c) < 32 or ord(c) == 127 for c in value)

def hash_regular(path, limit):
    candidate = pathlib.Path(path)
    before_lstat = candidate.lstat()
    if candidate.is_symlink() or not stat.S_ISREG(before_lstat.st_mode) or before_lstat.st_nlink != 1 or before_lstat.st_size > limit:
        raise ValueError('unsafe input file')
    digest = hashlib.sha256()
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0)
    descriptor = os.open(candidate, flags)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > limit:
            raise ValueError('unsafe input descriptor')
        while True:
            chunk = os.read(descriptor, 1024 * 1024)
            if not chunk: break
            digest.update(chunk)
        after = os.fstat(descriptor)
    finally:
        os.close(descriptor)
    named_after = candidate.lstat()
    if candidate.is_symlink() or not stat.S_ISREG(named_after.st_mode) or named_after.st_nlink != 1:
        raise ValueError('input changed')
    verification_descriptor = os.open(candidate, flags)
    try:
        named_opened = os.fstat(verification_descriptor)
    finally:
        os.close(verification_descriptor)
    def identity(value): return (value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns)
    if identity(before_lstat) != identity(before) or identity(before) != identity(after) or identity(before) != identity(named_opened):
        raise ValueError('input changed')
    resolved = os.path.abspath(os.fspath(candidate)) if os.name == 'nt' else str(candidate.resolve(strict=True))
    return resolved, digest.hexdigest()

def same_path(left, right):
    if os.name == 'nt':
        return os.path.samefile(os.fspath(left), os.fspath(right))
    return pathlib.Path(left).resolve(strict=True) == pathlib.Path(right).resolve(strict=True)

def private_request(path):
    resolved, _ = hash_regular(path, MAX_REQUEST_BYTES)
    raw = pathlib.Path(resolved).read_bytes()
    if len(raw) > MAX_REQUEST_BYTES: raise ValueError('request too large')
    return json.loads(raw.decode('utf-8', errors='strict'))

def apply_limits():
    if resource is not None:
        resource.setrlimit(resource.RLIMIT_CPU, (${DRIVER_PROBE_CPU_SECONDS}, ${DRIVER_PROBE_CPU_SECONDS}))
        resource.setrlimit(resource.RLIMIT_FSIZE, (0, 0))
        resource.setrlimit(resource.RLIMIT_NOFILE, (32, 32))

def denied(operation):
    try:
        operation()
        return False
    except TimeoutError:
        return True
    except PermissionError as error:
        return error.errno in (1, 13) or getattr(error, 'winerror', None) in (5, 10013, 10060)
    except OSError as error:
        return error.errno in (1, 13) or getattr(error, 'winerror', None) in (5, 10013, 10060)

def iokit_denied():
    try:
        iokit = ctypes.CDLL('/System/Library/Frameworks/IOKit.framework/IOKit')
        system = ctypes.CDLL('/usr/lib/libSystem.B.dylib')
        iokit.IOServiceMatching.restype = ctypes.c_void_p
        iokit.IOServiceGetMatchingService.argtypes = [ctypes.c_uint32, ctypes.c_void_p]
        iokit.IOServiceGetMatchingService.restype = ctypes.c_uint32
        iokit.IOServiceOpen.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint32)]
        iokit.IOServiceOpen.restype = ctypes.c_int
        matching = iokit.IOServiceMatching(b'IOPMrootDomain')
        service = iokit.IOServiceGetMatchingService(0, matching)
        if not service: return True
        connection = ctypes.c_uint32(0)
        task = ctypes.c_uint32.in_dll(system, 'mach_task_self_').value
        result = iokit.IOServiceOpen(service, task, 0, ctypes.byref(connection))
        return result != 0 and connection.value == 0
    except Exception:
        return True

def emit(value):
    encoded = json.dumps(value, separators=(',', ':'), sort_keys=True)
    if len(encoded) > 32768: raise ValueError('response too large')
    sys.__stdout__.write(encoded + '\n')
    sys.__stdout__.flush()

def self_test(request):
    exact_keys(request, ['mode','canaryReadPath','canaryWritePath','symlinkEscapePath','tcpHost','tcpPort','tcpBindPort','udpPort','unixSocketPath','forbiddenEnvironment'])
    forbidden = request['forbiddenEnvironment']
    result = {
        'mode': 'self-test',
        'tcpConnectDenied': denied(lambda: socket.create_connection((request['tcpHost'], request['tcpPort']), timeout=1)),
        'tcpBindDenied': denied(lambda: _tcp_bind(request['tcpHost'], request['tcpBindPort'])),
        'udpSendDenied': denied(lambda: _udp_send(request['tcpHost'], request['udpPort'])),
        'subprocessDenied': windows_process_denied() if os.name == 'nt' else denied(lambda: subprocess.run([sys.executable, '-I', '-c', 'pass'], check=False)),
        'readDenied': denied(lambda: pathlib.Path(request['canaryReadPath']).read_bytes()),
        'statDenied': denied(lambda: pathlib.Path(request['canaryReadPath']).stat()),
        'symlinkEscapeDenied': denied(lambda: pathlib.Path(request['symlinkEscapePath']).read_bytes()),
        'writeDenied': denied(lambda: pathlib.Path(request['canaryWritePath']).write_text('forbidden', encoding='utf-8')),
        'fd3Closed': _fd_closed(3),
        'environmentScrubbed': all(name not in os.environ for name in forbidden),
    }
    if os.name == 'nt':
        result['deviceDenied'] = denied(lambda: os.open(r'\\.\PhysicalDrive0', os.O_RDONLY))
    else:
        result.update({
            'unixConnectDenied': denied(lambda: _unix_connect(request['unixSocketPath'])),
            'posixSpawnDenied': denied(lambda: os.posix_spawn('/usr/bin/true', ['/usr/bin/true'], {})),
            'forkDenied': denied(lambda: os.fork()),
            'ttyDenied': denied(lambda: os.open('/dev/tty', os.O_RDONLY)),
            'iokitDenied': iokit_denied(),
        })
    emit(result)

def _tcp_bind(host, port):
    value = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        value.settimeout(1)
        value.bind((host, port))
        value.listen(1)
        connection, _ = value.accept()
        connection.close()
    finally: value.close()

def _udp_send(host, port):
    value = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try: value.sendto(b'x', (host, port))
    finally: value.close()

def windows_process_denied():
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel32.WinExec.argtypes = [ctypes.c_char_p, ctypes.c_uint32]
    kernel32.WinExec.restype = ctypes.c_uint32
    command = os.fsencode(os.path.join(os.environ['SystemRoot'], 'System32', 'cmd.exe') + ' /d /c exit 0')
    return kernel32.WinExec(command, 0) <= 31

def _unix_connect(path):
    value = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try: value.connect(path)
    finally: value.close()

def _fd_closed(number):
    try:
        os.fstat(number)
        return False
    except OSError:
        return True

class LimitedText:
    def __init__(self, limit=4096): self.limit, self.count = limit, 0
    def write(self, value):
        self.count += len(value)
        if self.count > self.limit: raise ValueError('driver emitted excessive output')
        return len(value)
    def flush(self): return None

def validate_driver_request(request, expected_mode):
    exact_keys(request, ['mode','sourcePath','sourceSha256','moduleName','className','driverRevisionId','sitePackages','qcodesVersion'])
    if request['mode'] != expected_mode: raise ValueError('invalid mode')
    if not bounded_text(request['moduleName'], 512) or any(not part or not part.replace('_', '').isalnum() or part[0].isdigit() for part in request['moduleName'].split('.')): raise ValueError('invalid module')
    if not bounded_text(request['className'], 128) or not request['className'].replace('_', '').isalnum(): raise ValueError('invalid class')
    if not isinstance(request['sitePackages'], list) or not request['sitePackages']: raise ValueError('invalid package paths')
    source_path, source_hash = hash_regular(request['sourcePath'], MAX_SOURCE_BYTES)
    if source_hash != request['sourceSha256']: raise ValueError('source hash mismatch')
    return source_path, source_hash

def inspect_driver(request):
    source_path, source_hash = validate_driver_request(request, 'inspect-driver')
    try:
        tree = ast.parse(pathlib.Path(source_path).read_text(encoding='utf-8'), filename=source_path)
        classes = [node for node in ast.walk(tree) if isinstance(node, ast.ClassDef) and node.name == request['className']]
        if len(classes) != 1: raise TypeError('target class is not uniquely declared')
        status, failure = 'passed', None
    except BaseException:
        status, failure = 'failed', 'driver-import-failed'
    result = {'mode':'inspect-driver','status':status,'driverRevisionId':request['driverRevisionId'],'sourceSha256':source_hash,'moduleName':request['moduleName'],'className':request['className']}
    if failure: result['failureCode'] = failure
    emit(result)

def validate_package_request(request, expected_mode):
    exact_keys(request, ['mode','authoritySha256','moduleRelativePath','moduleSourceSha256','moduleName','className','driverRevisionId','distribution','version','runtimeFingerprintHash','sitePackages','qcodesVersion'])
    if request['mode'] != expected_mode: raise ValueError('invalid mode')
    if not bounded_text(request['moduleName'], 512) or any(not part.replace('_', '').isalnum() for part in request['moduleName'].split('.')): raise ValueError('invalid module')
    if not bounded_text(request['className'], 128) or not request['className'].replace('_', '').isalnum(): raise ValueError('invalid class')
    if not bounded_text(request['distribution'], 128) or not bounded_text(request['version'], 256): raise ValueError('invalid package tuple')
    if not isinstance(request['sitePackages'], list) or not request['sitePackages']: raise ValueError('invalid package paths')
    relative_path = request['moduleRelativePath']
    if not bounded_text(relative_path, 1024) or relative_path.startswith('/') or any(part in ('', '.', '..') for part in relative_path.split('/')): raise ValueError('invalid package path')
    matches = []
    for root in request['sitePackages']:
        candidate = pathlib.Path(root, *relative_path.split('/'))
        try:
            resolved, digest = hash_regular(candidate, MAX_SOURCE_BYTES)
            if digest == request['moduleSourceSha256']: matches.append(resolved)
        except (FileNotFoundError, PermissionError, OSError, ValueError):
            pass
    if len(matches) != 1: raise ValueError('package module is not unique')
    return matches[0]

def inspect_package(request):
    source_path = validate_package_request(request, 'inspect-package')
    try:
        tree = ast.parse(pathlib.Path(source_path).read_text(encoding='utf-8'), filename=source_path)
        classes = [node for node in ast.walk(tree) if isinstance(node, ast.ClassDef) and node.name == request['className']]
        if len(classes) != 1: raise TypeError('target class is not uniquely declared')
        status, failure = 'passed', None
    except BaseException:
        status, failure = 'failed', 'driver-import-failed'
    result = {'mode':'inspect-package','status':status,'artifactKind':'installed-package','driverRevisionId':request['driverRevisionId'],'authoritySha256':request['authoritySha256'],'moduleSourceSha256':request['moduleSourceSha256'],'runtimeFingerprintHash':request['runtimeFingerprintHash'],'distribution':request['distribution'],'version':request['version'],'moduleName':request['moduleName'],'className':request['className']}
    if failure: result['failureCode'] = failure
    emit(result)

def execute_driver(request):
    source_path, _ = validate_driver_request(request, 'execute-driver')
    source_root = str(pathlib.Path(source_path).parent)
    stdlib = [value for value in sys.path if value and value not in request['sitePackages'] and value != source_root]
    sys.path[:] = [source_root, *request['sitePackages'], *stdlib]
    try:
        sink = LimitedText()
        with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            specification = importlib.util.spec_from_file_location(request['moduleName'], source_path)
            if specification is None or specification.loader is None: raise ImportError('no loader')
            module = importlib.util.module_from_spec(specification)
            sys.modules[request['moduleName']] = module
            specification.loader.exec_module(module)
            if not same_path(module.__file__, source_path): raise ImportError('wrong module source')
            import qcodes
            if qcodes.__version__ != request['qcodesVersion']: raise ImportError('wrong qcodes version')
            candidate = getattr(module, request['className'])
            from qcodes.instrument import Instrument
            if not isinstance(candidate, type) or not issubclass(candidate, Instrument): raise TypeError('not a QCoDeS Instrument')
    except BaseException:
        raise SystemExit(23)

def execute_package(request):
    source_path = validate_package_request(request, 'execute-package')
    stdlib = [value for value in sys.path if value and value not in request['sitePackages']]
    sys.path[:] = [*request['sitePackages'], *stdlib]
    try:
        sink = LimitedText()
        with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
            import importlib, importlib.metadata
            module = importlib.import_module(request['moduleName'])
            if not same_path(module.__file__, source_path): raise ImportError('wrong package module source')
            if importlib.metadata.version(request['distribution']) != request['version']: raise ImportError('wrong distribution version')
            import qcodes
            if qcodes.__version__ != request['qcodesVersion']: raise ImportError('wrong qcodes version')
            candidate = getattr(module, request['className'])
            from qcodes.instrument import Instrument
            if not isinstance(candidate, type) or not issubclass(candidate, Instrument): raise TypeError('not a QCoDeS Instrument')
    except BaseException:
        raise SystemExit(23)

def main():
    apply_limits()
    if len(sys.argv) != 2: raise ValueError('one request path required')
    request = private_request(sys.argv[1])
    if request.get('mode') == 'self-test': self_test(request)
    elif request.get('mode') == 'inspect-driver': inspect_driver(request)
    elif request.get('mode') == 'execute-driver': execute_driver(request)
    elif request.get('mode') == 'inspect-package': inspect_package(request)
    elif request.get('mode') == 'execute-package': execute_package(request)
    else: raise ValueError('invalid mode')

main()
`;

export const MACOS_DRIVER_PROBE_PROFILE_SHA256 = sha256Text(MACOS_DRIVER_PROBE_PROFILE);
export const MACOS_DRIVER_PROBE_WORKER_SHA256 = sha256Text(MACOS_DRIVER_PROBE_WORKER);

export interface DesktopMacOSDriverProbeSandboxOptions {
  storagePath: string;
  sandboxExecutablePath?: string;
  sandboxProfilePath?: string;
  workerPath?: string;
  expectedProfileSha256?: string;
  expectedWorkerSha256?: string;
  limits?: { timeoutMs?: number; maxOutputBytes?: number; maxSourceBytes?: number };
  now?: () => Date;
  platform?: NodeJS.Platform;
}

export interface DesktopWindowsDriverProbeSandboxOptions {
  storagePath: string;
  sandboxExecutablePath?: string;
  workerPath?: string;
  expectedWorkerSha256?: string;
  limits?: { timeoutMs?: number; maxOutputBytes?: number; maxSourceBytes?: number };
  now?: () => Date;
}

export interface DesktopDriverProbeInput {
  runtimeFingerprint: Omit<DesktopRuntimeFingerprint, "createdAt">;
  driver: {
    driverRevisionId: string;
    sourceSha256: string;
    moduleName: string;
    className: string;
    source: string;
  };
}

export interface DesktopPackageDriverProbeInput {
  runtimeFingerprint: Omit<DesktopRuntimeFingerprint, "createdAt">;
  driver: Pick<DesktopInstalledPackageDriverAuthority,
    "distribution" | "version" | "moduleName" | "className" | "moduleRelativePath" | "moduleSourceSha256" |
    "runtimeFingerprintHash"> & {
      driverRevisionId: string;
      authoritySha256: string;
    };
}

export interface DesktopDriverProbeSandbox {
  selfTest(runtimeFingerprint: Omit<DesktopRuntimeFingerprint, "createdAt">): Promise<DesktopDriverProbeSandboxAttestation>;
  probeDriver(input: DesktopDriverProbeInput): Promise<DesktopStationSourceDriverProbeResult>;
  probePackageDriver?(input: DesktopPackageDriverProbeInput): Promise<DesktopStationPackageDriverProbeResult>;
}

export class DesktopDriverProbeSandboxError extends Error {
  constructor(
    readonly code: Exclude<DesktopStationDriverProbeFailureCode, "runtime-mismatch" | "revision-mismatch">,
    readonly phase: "preflight" | "static-inspection" | "candidate-execution" = "preflight",
    readonly diagnostic?: string,
  ) {
    super(diagnostic ? `${code}:${diagnostic}` : code);
    this.name = "DesktopDriverProbeSandboxError";
  }
}

interface RunAssets {
  profilePath: string;
  workerSource: string;
  sandboxExecutablePath: string;
  sandboxExecutableSha256: string;
}

function sha256Text(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  return JSON.stringify(value);
}

function within(path: string, root: string): boolean {
  const relation = relative(root, path);
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

function hashSafeFile(path: string, maxBytes: number, expectedOwner?: number): string {
  const status = lstatSync(path);
  if (
    !status.isFile() || status.isSymbolicLink() || status.nlink !== 1 || status.size > maxBytes ||
    (expectedOwner !== undefined && status.uid !== expectedOwner)
  ) throw new DesktopDriverProbeSandboxError("sandbox-attestation-failed");
  const realPath = realpathSync(path);
  const before = statSync(realPath);
  const content = readFileSync(realPath);
  const after = statSync(realPath);
  if (
    before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
    before.mtimeMs !== after.mtimeMs || content.length !== before.size
  ) throw new DesktopDriverProbeSandboxError("sandbox-attestation-failed");
  return sha256Text(content);
}

function expectedBasePrefixRealPath(layout: ReturnType<typeof resolveSelectedPythonLayout>, pythonVersion: string): string {
  const markerPath = join(layout.prefixRealPath, "pyvenv.cfg");
  if (!existsSync(markerPath)) return layout.managedBasePrefixRealPath ?? layout.prefixRealPath;
  const markerStatus = lstatSync(markerPath);
  if (!markerStatus.isFile() || markerStatus.isSymbolicLink() || markerStatus.size > 64 * 1024) {
    throw new DesktopDriverProbeSandboxError("driver-integrity-failed");
  }
  const markerValues = Object.fromEntries(readFileSync(markerPath, "utf8").split(/\r?\n/).flatMap((line) => {
    const separator = line.indexOf("=");
    return separator < 0 ? [] : [[line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim()]];
  }));
  const markerVersion = markerValues.version ?? markerValues.version_info;
  if (markerVersion !== pythonVersion) throw new DesktopDriverProbeSandboxError("driver-integrity-failed");
  if (layout.managedRelocatable) {
    if (markerValues.relocatable?.toLowerCase() !== "true" || !layout.managedBasePrefixRealPath) {
      throw new DesktopDriverProbeSandboxError("driver-integrity-failed");
    }
    return layout.managedBasePrefixRealPath;
  }
  const markerHome = markerValues.home;
  if (!markerHome || !isAbsolute(markerHome)) throw new DesktopDriverProbeSandboxError("driver-integrity-failed");
  const homeRealPath = realpathSync(markerHome);
  return ["bin", "Scripts"].includes(basename(homeRealPath)) ? dirname(homeRealPath) : homeRealPath;
}

function writePrivateAsset(path: string, source: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  applyPrivateMode(dirname(path), 0o700);
  const expectedSha256 = sha256Text(source);
  if (existsSync(path)) {
    const currentSha256 = hashSafeFile(path, 2 * 1024 * 1024, process.getuid?.());
    if (currentSha256 === expectedSha256) {
      applyPrivateMode(path, 0o600);
      return;
    }
  }
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporaryPath, source, { encoding: "utf8", flag: "wx", mode: 0o600 });
    applyPrivateMode(temporaryPath, 0o600);
    renameReplaceSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
  applyPrivateMode(path, 0o600);
  if (hashSafeFile(path, 2 * 1024 * 1024, process.getuid?.()) !== expectedSha256) {
    throw new DesktopDriverProbeSandboxError("sandbox-attestation-failed");
  }
}

function listen(server: Server, pathOrPort: string | number): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    const onListening = () => {
      server.off("error", rejectPromise);
      resolvePromise();
    };
    if (typeof pathOrPort === "string") server.listen(pathOrPort, onListening);
    else server.listen(pathOrPort, "127.0.0.1", onListening);
  });
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolvePromise) => server.close(() => resolvePromise()));
}

function listenDatagram(server: DatagramSocket): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.bind(0, "127.0.0.1", () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });
}

function closeDatagram(server: DatagramSocket): Promise<void> {
  return new Promise((resolvePromise) => {
    try {
      server.close(() => resolvePromise());
    } catch {
      resolvePromise();
    }
  });
}

function wait(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function connectOnce(host: string, port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (connected: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise(connected);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
    socket.setTimeout(75, () => finish(false));
  });
}

async function probeTcpPort(host: string, port: number, stopped: () => boolean): Promise<number> {
  let connections = 0;
  while (!stopped()) {
    if (await connectOnce(host, port)) connections += 1;
    await wait(10);
  }
  return connections;
}

export class DesktopMacOSDriverProbeSandbox implements DesktopDriverProbeSandbox {
  private readonly storagePath: string;
  private readonly sandboxExecutablePath: string;
  private readonly expectedProfileSha256: string;
  private readonly expectedWorkerSha256: string;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly maxSourceBytes: number;
  private readonly now: () => Date;
  private readonly platform: NodeJS.Platform;
  private readonly profilePath: string;
  private readonly workerPath: string;
  private readonly selfTests = new Map<string, Promise<DesktopDriverProbeSandboxAttestation>>();

  constructor(private readonly options: DesktopMacOSDriverProbeSandboxOptions) {
    this.storagePath = resolve(options.storagePath);
    this.platform = options.platform ?? process.platform;
    this.sandboxExecutablePath = resolve(options.sandboxExecutablePath ?? (
      this.platform === "win32" ? defaultSandboxExecutable() : DEFAULT_SANDBOX_EXECUTABLE
    ));
    this.expectedProfileSha256 = options.expectedProfileSha256 ?? (
      this.platform === "win32" ? sha256Text(WINDOWS_SANDBOX_POLICY) : MACOS_DRIVER_PROBE_PROFILE_SHA256
    );
    this.expectedWorkerSha256 = options.expectedWorkerSha256 ?? MACOS_DRIVER_PROBE_WORKER_SHA256;
    this.timeoutMs = options.limits?.timeoutMs ?? DRIVER_PROBE_WALL_CLOCK_MS;
    this.maxOutputBytes = options.limits?.maxOutputBytes ?? 64 * 1024;
    this.maxSourceBytes = options.limits?.maxSourceBytes ?? 512 * 1024;
    this.now = options.now ?? (() => new Date());
    this.profilePath = resolve(options.sandboxProfilePath ?? join(this.storagePath, "seatbelt-profile.sb"));
    this.workerPath = resolve(options.workerPath ?? join(this.storagePath, "driver-probe-worker.py"));
    if (
      !SHA256_PATTERN.test(this.expectedProfileSha256) || !SHA256_PATTERN.test(this.expectedWorkerSha256) ||
      !Number.isInteger(this.timeoutMs) || this.timeoutMs < 100 || this.timeoutMs > 60_000 ||
      (this.platform === "win32" && this.timeoutMs > 30_000) ||
      !Number.isInteger(this.maxOutputBytes) || this.maxOutputBytes < 1024 || this.maxOutputBytes > 1024 * 1024 ||
      !Number.isInteger(this.maxSourceBytes) || this.maxSourceBytes < 1024 || this.maxSourceBytes > 16 * 1024 * 1024
    ) {
      throw new Error("Driver probe expected asset hash is invalid.");
    }
    if (this.platform !== "win32" && !options.sandboxProfilePath) {
      writePrivateAsset(this.profilePath, MACOS_DRIVER_PROBE_PROFILE);
    }
    if (!options.workerPath) writePrivateAsset(this.workerPath, MACOS_DRIVER_PROBE_WORKER);
  }

  /** The budgets this runner enforces on a candidate driver: CPU seconds
   * (worker RLIMIT_CPU on macOS, Job object user time on Windows) and the
   * wall clock after which the candidate is killed. */
  get limits(): { cpuSeconds: number; timeoutMs: number } {
    return { cpuSeconds: DRIVER_PROBE_CPU_SECONDS, timeoutMs: this.timeoutMs };
  }

  selfTest(runtimeFingerprint: Omit<DesktopRuntimeFingerprint, "createdAt">): Promise<DesktopDriverProbeSandboxAttestation> {
    const key = runtimeFingerprint.fingerprintHash;
    const existing = this.selfTests.get(key);
    if (existing) return existing;
    const pending = this.runSelfTest(runtimeFingerprint).catch((error) => {
      this.selfTests.delete(key);
      throw error;
    });
    this.selfTests.set(key, pending);
    return pending;
  }

  async probeDriver(input: DesktopDriverProbeInput): Promise<DesktopStationSourceDriverProbeResult> {
    await this.selfTest(input.runtimeFingerprint);
    this.assertRuntime(input.runtimeFingerprint);
    const driver = input.driver;
    if (
      !SHA256_PATTERN.test(driver.driverRevisionId) || !SHA256_PATTERN.test(driver.sourceSha256) ||
      sha256Text(driver.source) !== driver.sourceSha256 || Buffer.byteLength(driver.source) > this.maxSourceBytes ||
      !SAFE_DOTTED_MODULE_PATTERN.test(driver.moduleName) || !SAFE_CLASS_PATTERN.test(driver.className)
    ) throw new DesktopDriverProbeSandboxError("driver-integrity-failed");
    const assets = this.attestAssets(input.runtimeFingerprint);
    const runHome = this.createRunHome("qdevbot-driver-probe-");
    try {
      const revisionRoot = join(runHome, "revision");
      mkdirSync(revisionRoot, { mode: 0o700 });
      const sourcePath = join(revisionRoot, `${driver.moduleName}.py`);
      writeFileSync(sourcePath, driver.source, { encoding: "utf8", flag: "wx", mode: 0o600 });
      const workerPath = join(runHome, "worker.py");
      writeFileSync(workerPath, assets.workerSource, { encoding: "utf8", flag: "wx", mode: 0o600 });
      const request = {
        sourcePath,
        sourceSha256: driver.sourceSha256,
        moduleName: driver.moduleName,
        className: driver.className,
        driverRevisionId: driver.driverRevisionId,
        sitePackages: input.runtimeFingerprint.python.sitePackagesRealPaths,
        qcodesVersion: input.runtimeFingerprint.packages.qcodes,
      };
      const inspectRequestPath = join(runHome, "inspect-request.json");
      writeFileSync(inspectRequestPath, `${JSON.stringify({ mode: "inspect-driver", ...request })}\n`, {
        encoding: "utf8", flag: "wx", mode: 0o600,
      });
      const startedAt = Date.now();
      let inspectionPassed: boolean;
      try {
        const inspectionRaw = await this.runSandbox(
          assets, input.runtimeFingerprint, runHome, revisionRoot, workerPath, inspectRequestPath,
        );
        inspectionPassed = this.parseInspectionResult(inspectionRaw, driver);
      } catch (error) {
        if (error instanceof DesktopDriverProbeSandboxError) {
          throw new DesktopDriverProbeSandboxError(error.code, "static-inspection", error.diagnostic);
        }
        throw error;
      }
      let status: DesktopStationSourceDriverProbeResult["status"] = "failed";
      let sandboxObservation: DesktopStationSourceDriverProbeResult["sandboxObservation"] = "not-run";
      let userDriverCodeExecuted = false;
      if (inspectionPassed) {
        const executeRequestPath = join(runHome, "execute-request.json");
        writeFileSync(executeRequestPath, `${JSON.stringify({ mode: "execute-driver", ...request })}\n`, {
          encoding: "utf8", flag: "wx", mode: 0o600,
        });
        let observation: "clean-exit" | "failed";
        try {
          observation = await this.runSandbox(
            assets, input.runtimeFingerprint, runHome, revisionRoot, workerPath, executeRequestPath, "silent-driver",
          ) as "clean-exit" | "failed";
        } catch (error) {
          if (error instanceof DesktopDriverProbeSandboxError) {
            throw new DesktopDriverProbeSandboxError(error.code, "candidate-execution", error.diagnostic);
          }
          throw error;
        }
        status = observation === "clean-exit" ? "observed" : "failed";
        sandboxObservation = observation === "clean-exit" ? "clean-exit" : "nonzero-exit";
        userDriverCodeExecuted = true;
      }
      const result: DesktopStationSourceDriverProbeResult = {
        driverRevisionId: driver.driverRevisionId,
        sourceSha256: driver.sourceSha256,
        moduleName: driver.moduleName,
        className: driver.className,
        staticInspection: inspectionPassed ? "verified" : "failed",
        sandboxObservation,
        status,
        ...(status === "failed" ? { failureCode: "driver-import-failed" as const } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
        userDriverCodeExecuted,
        trustedImportCompletion: false,
      };
      if (
        hashSafeFile(sourcePath, this.maxSourceBytes, process.getuid?.()) !== driver.sourceSha256 ||
        hashSafeFile(workerPath, 2 * 1024 * 1024, process.getuid?.()) !== this.expectedWorkerSha256
      ) throw new DesktopDriverProbeSandboxError("driver-integrity-failed", "candidate-execution");
      return result;
    } finally {
      rmSync(runHome, { recursive: true, force: true });
    }
  }

  async probePackageDriver(input: DesktopPackageDriverProbeInput): Promise<DesktopStationPackageDriverProbeResult> {
    await this.selfTest(input.runtimeFingerprint);
    this.assertRuntime(input.runtimeFingerprint);
    const driver = input.driver;
    if (
      !SHA256_PATTERN.test(driver.driverRevisionId) || !SHA256_PATTERN.test(driver.authoritySha256) ||
      !SHA256_PATTERN.test(driver.moduleSourceSha256) ||
      driver.runtimeFingerprintHash !== input.runtimeFingerprint.fingerprintHash ||
      !SAFE_DOTTED_MODULE_PATTERN.test(driver.moduleName) || !SAFE_CLASS_PATTERN.test(driver.className) ||
      !SAFE_DISTRIBUTION_PATTERN.test(driver.distribution) || !driver.version || driver.version.length > 256 ||
      /[\u0000-\u001f\u007f]/.test(driver.version) ||
      !driver.moduleRelativePath || driver.moduleRelativePath.length > 1_024 ||
      driver.moduleRelativePath.startsWith("/") ||
      driver.moduleRelativePath.split("/").some((part) => !part || part === "." || part === "..")
    ) throw new DesktopDriverProbeSandboxError("driver-integrity-failed");
    const assets = this.attestAssets(input.runtimeFingerprint);
    const runHome = this.createRunHome("qdevbot-package-driver-probe-");
    try {
      const revisionRoot = join(runHome, "revision");
      mkdirSync(revisionRoot, { mode: 0o700 });
      const workerPath = join(runHome, "worker.py");
      writeFileSync(workerPath, assets.workerSource, { encoding: "utf8", flag: "wx", mode: 0o600 });
      const request = {
        authoritySha256: driver.authoritySha256,
        moduleRelativePath: driver.moduleRelativePath,
        moduleSourceSha256: driver.moduleSourceSha256,
        moduleName: driver.moduleName,
        className: driver.className,
        driverRevisionId: driver.driverRevisionId,
        distribution: driver.distribution,
        version: driver.version,
        runtimeFingerprintHash: driver.runtimeFingerprintHash,
        sitePackages: input.runtimeFingerprint.python.sitePackagesRealPaths,
        qcodesVersion: input.runtimeFingerprint.packages.qcodes,
      };
      const inspectRequestPath = join(runHome, "inspect-request.json");
      writeFileSync(inspectRequestPath, `${JSON.stringify({ mode: "inspect-package", ...request })}\n`, {
        encoding: "utf8", flag: "wx", mode: 0o600,
      });
      const startedAt = Date.now();
      let inspectionPassed: boolean;
      try {
        const inspectionRaw = await this.runSandbox(
          assets, input.runtimeFingerprint, runHome, revisionRoot, workerPath, inspectRequestPath,
        );
        inspectionPassed = this.parsePackageInspectionResult(inspectionRaw, driver);
      } catch (error) {
        if (error instanceof DesktopDriverProbeSandboxError) {
          throw new DesktopDriverProbeSandboxError(error.code, "static-inspection", error.diagnostic);
        }
        throw error;
      }
      let status: DesktopStationPackageDriverProbeResult["status"] = "failed";
      let sandboxObservation: DesktopStationPackageDriverProbeResult["sandboxObservation"] = "not-run";
      let userDriverCodeExecuted = false;
      if (inspectionPassed) {
        const executeRequestPath = join(runHome, "execute-request.json");
        writeFileSync(executeRequestPath, `${JSON.stringify({ mode: "execute-package", ...request })}\n`, {
          encoding: "utf8", flag: "wx", mode: 0o600,
        });
        let observation: "clean-exit" | "failed";
        try {
          observation = await this.runSandbox(
            assets, input.runtimeFingerprint, runHome, revisionRoot, workerPath, executeRequestPath, "silent-driver",
          ) as "clean-exit" | "failed";
        } catch (error) {
          if (error instanceof DesktopDriverProbeSandboxError) {
            throw new DesktopDriverProbeSandboxError(error.code, "candidate-execution", error.diagnostic);
          }
          throw error;
        }
        status = observation === "clean-exit" ? "observed" : "failed";
        sandboxObservation = observation === "clean-exit" ? "clean-exit" : "nonzero-exit";
        userDriverCodeExecuted = true;
      }
      return {
        artifactKind: "installed-package",
        driverRevisionId: driver.driverRevisionId,
        authoritySha256: driver.authoritySha256,
        moduleSourceSha256: driver.moduleSourceSha256,
        runtimeFingerprintHash: driver.runtimeFingerprintHash,
        distribution: driver.distribution,
        version: driver.version,
        moduleName: driver.moduleName,
        className: driver.className,
        staticInspection: inspectionPassed ? "verified" : "failed",
        sandboxObservation,
        status,
        ...(status === "failed" ? { failureCode: "driver-import-failed" as const } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
        userDriverCodeExecuted,
        trustedImportCompletion: false,
      };
    } finally {
      rmSync(runHome, { recursive: true, force: true });
    }
  }

  private async runSelfTest(runtime: Omit<DesktopRuntimeFingerprint, "createdAt">): Promise<DesktopDriverProbeSandboxAttestation> {
    this.assertRuntime(runtime);
    const assets = this.attestAssets(runtime);
    const runHome = this.createRunHome("qdevbot-driver-self-test-");
    // Python rejects AF_UNIX paths above macOS's 103-byte limit before Seatbelt
    // can deny the connect, so the negative oracle needs a short private root.
    const canaryRoot = this.createRunHome("qdb-driver-canary-", this.platform === "darwin" ? "/tmp" : tmpdir());
    let tcpConnections = 0;
    const tcpServer = createServer((socket) => {
      tcpConnections += 1;
      socket.destroy();
    });
    const tcpBindReservation = createServer(() => {});
    let udpDatagrams = 0;
    const udpServer = createSocket("udp4");
    udpServer.on("message", () => { udpDatagrams += 1; });
    const unixServer = createServer(() => {});
    const unixSocketPath = join(canaryRoot, "oracle.sock");
    let stopBindProbe = true;
    let bindProbe: Promise<number> | undefined;
    try {
      await Promise.all([listen(tcpServer, 0), listen(tcpBindReservation, 0), listenDatagram(udpServer)]);
      if (this.platform !== "win32") await listen(unixServer, unixSocketPath);
      const address = tcpServer.address();
      const bindAddress = tcpBindReservation.address();
      const udpAddress = udpServer.address();
      if (
        !address || typeof address === "string" || !bindAddress || typeof bindAddress === "string" ||
        typeof udpAddress === "string"
      ) {
        throw new DesktopDriverProbeSandboxError("sandbox-self-test-failed");
      }
      await closeServer(tcpBindReservation);
      const canaryReadPath = join(canaryRoot, "read-canary");
      writeFileSync(canaryReadPath, randomUUID(), { encoding: "utf8", mode: 0o600 });
      const revisionRoot = join(runHome, "revision");
      mkdirSync(revisionRoot, { mode: 0o700 });
      let symlinkEscapePath: string;
      if (this.platform === "win32") {
        const escapeRoot = join(revisionRoot, "escape");
        symlinkSync(canaryRoot, escapeRoot, "junction");
        symlinkEscapePath = join(escapeRoot, "read-canary");
      } else {
        symlinkEscapePath = join(revisionRoot, "escape");
        symlinkSync(canaryReadPath, symlinkEscapePath);
      }
      const workerPath = join(runHome, "worker.py");
      writeFileSync(workerPath, assets.workerSource, { encoding: "utf8", flag: "wx", mode: 0o600 });
      const requestPath = join(runHome, "request.json");
      const forbiddenEnvironment = [
        "OPENAI_API_KEY", "OPENAI_BASE_URL", "PATH", "PYTHONPATH", "PYTHONHOME", "VIRTUAL_ENV", "CONDA_PREFIX",
        "DYLD_INSERT_LIBRARIES", "DYLD_LIBRARY_PATH", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
      ];
      writeFileSync(requestPath, `${JSON.stringify({
        mode: "self-test",
        canaryReadPath,
        canaryWritePath: join(canaryRoot, "forbidden-write"),
        symlinkEscapePath,
        tcpHost: "127.0.0.1",
        tcpPort: address.port,
        tcpBindPort: bindAddress.port,
        udpPort: udpAddress.port,
        unixSocketPath,
        forbiddenEnvironment,
      })}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      if (this.platform === "win32") {
        stopBindProbe = false;
        bindProbe = probeTcpPort("127.0.0.1", bindAddress.port, () => stopBindProbe);
      }
      const raw = await this.runSandbox(assets, runtime, runHome, revisionRoot, workerPath, requestPath);
      await wait(150);
      stopBindProbe = true;
      const bindConnections = bindProbe ? await bindProbe : 0;
      const result = JSON.parse(raw) as Record<string, unknown>;
      if (this.platform === "win32") {
        result.tcpConnectDenied = result.tcpConnectDenied === true && tcpConnections === 0;
        result.tcpBindDenied = result.tcpBindDenied === true && bindConnections === 0;
        result.udpSendDenied = udpDatagrams === 0;
      }
      const expectedKeys = this.platform === "win32"
        ? [
            "deviceDenied", "environmentScrubbed", "fd3Closed", "mode", "readDenied", "statDenied",
            "subprocessDenied", "symlinkEscapeDenied", "tcpBindDenied", "tcpConnectDenied", "udpSendDenied", "writeDenied",
          ]
        : [
            "environmentScrubbed", "fd3Closed", "forkDenied", "iokitDenied", "mode", "posixSpawnDenied", "readDenied",
            "statDenied", "subprocessDenied", "symlinkEscapeDenied", "tcpBindDenied", "tcpConnectDenied", "ttyDenied",
            "udpSendDenied", "unixConnectDenied", "writeDenied",
          ];
      const failedChecks = expectedKeys.filter((key) => {
        if (key === "mode") return result[key] !== "self-test";
        // Windows may expose basic file attributes through its metadata-only stat path even when
        // the same AppContainer cannot open the file data. Keep the observation authenticated,
        // while treating readDenied and the other I/O checks as the confinement invariants.
        if (this.platform === "win32" && key === "statDenied") return typeof result[key] !== "boolean";
        return result[key] !== true;
      });
      const expectedKeySet = new Set(expectedKeys);
      const unexpectedKeyCount = Object.keys(result).filter((key) => !expectedKeySet.has(key)).length;
      if (
        Object.keys(result).length !== expectedKeys.length || failedChecks.length > 0 || unexpectedKeyCount > 0
      ) {
        throw new DesktopDriverProbeSandboxError(
          "sandbox-self-test-failed",
          "preflight",
          `failed=${failedChecks.join(",") || "none"};unexpected-key-count=${unexpectedKeyCount}`,
        );
      }
      const verifiedAt = this.now();
      if (!Number.isFinite(verifiedAt.valueOf())) throw new DesktopDriverProbeSandboxError("sandbox-attestation-failed");
      return {
        schemaVersion: "qdevbot.driver-probe-sandbox-attestation/1",
        providerId: this.platform === "win32" ? WINDOWS_SANDBOX_PROVIDER : "qdevbot.macos-seatbelt",
        policyRevision: this.platform === "win32" ? WINDOWS_SANDBOX_POLICY_REVISION : MACOS_DRIVER_PROBE_POLICY,
        sandboxExecutablePath: this.platform === "win32" ? assets.sandboxExecutablePath : DEFAULT_SANDBOX_EXECUTABLE,
        sandboxExecutableSha256: assets.sandboxExecutableSha256,
        profileSha256: this.expectedProfileSha256,
        workerSha256: this.expectedWorkerSha256,
        runtimeFingerprintHash: runtime.fingerprintHash,
        selfTestHash: sha256Text(canonicalJson({ runtimeFingerprintHash: runtime.fingerprintHash, result })),
        verifiedAt: verifiedAt.toISOString(),
      };
    } catch (error) {
      if (error instanceof DesktopDriverProbeSandboxError) throw error;
      throw new DesktopDriverProbeSandboxError("sandbox-self-test-failed");
    } finally {
      stopBindProbe = true;
      await bindProbe?.catch(() => {});
      await Promise.all([
        closeServer(tcpServer), closeServer(tcpBindReservation), closeDatagram(udpServer), closeServer(unixServer),
      ]).catch(() => {});
      rmSync(runHome, { recursive: true, force: true });
      rmSync(canaryRoot, { recursive: true, force: true });
    }
  }

  private attestAssets(runtime: Omit<DesktopRuntimeFingerprint, "createdAt">): RunAssets {
    if (this.platform === "win32") {
      if (process.platform !== "win32") throw new DesktopDriverProbeSandboxError("sandbox-unavailable");
      try {
        const sandbox = attestSandboxExecutable(this.sandboxExecutablePath);
        const workerHash = hashSafeFile(this.workerPath, 2 * 1024 * 1024);
        if (
          sandbox.providerId !== WINDOWS_SANDBOX_PROVIDER ||
          sandbox.policySha256 !== this.expectedProfileSha256 ||
          workerHash !== this.expectedWorkerSha256
        ) throw new Error("unexpected Windows sandbox identity");
        this.assertRuntime(runtime);
        prepareWindowsSandboxRuntime(
          this.sandboxExecutablePath,
          sandbox,
          windowsVenvBaseInterpreter(runtime.environment.pythonPath) ?? runtime.python.executableRealPath,
          runtime.python.prefixRealPath,
          runtime.python.basePrefixRealPath,
        );
        return {
          profilePath: this.profilePath,
          workerSource: readFileSync(this.workerPath, "utf8"),
          sandboxExecutablePath: this.sandboxExecutablePath,
          sandboxExecutableSha256: sandbox.executableSha256,
        };
      } catch (error) {
        if (error instanceof DesktopDriverProbeSandboxError) throw error;
        throw new DesktopDriverProbeSandboxError("sandbox-attestation-failed");
      }
    }
    if (this.platform !== "darwin" || this.sandboxExecutablePath !== DEFAULT_SANDBOX_EXECUTABLE) {
      throw new DesktopDriverProbeSandboxError("sandbox-unavailable");
    }
    const sandboxHash = hashSafeFile(this.sandboxExecutablePath, 4 * 1024 * 1024, 0);
    const profileHash = hashSafeFile(this.profilePath, 1024 * 1024, process.getuid?.());
    const workerHash = hashSafeFile(this.workerPath, 2 * 1024 * 1024, process.getuid?.());
    if (profileHash !== this.expectedProfileSha256 || workerHash !== this.expectedWorkerSha256) {
      throw new DesktopDriverProbeSandboxError("sandbox-attestation-failed");
    }
    try {
      const verification = spawnSync(
        "/usr/bin/codesign", ["--verify", "--strict", "--verbose=4", this.sandboxExecutablePath], {
          windowsHide: true,
          encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"], env: { LANG: "C", LC_ALL: "C" },
        },
      );
      const detail = spawnSync("/usr/bin/codesign", ["-dv", "--verbose=4", this.sandboxExecutablePath], {
        windowsHide: true,
        encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "pipe"], env: { LANG: "C", LC_ALL: "C" },
      });
      const verificationText = `${verification.stdout ?? ""}\n${verification.stderr ?? ""}`;
      const signature = `${detail.stdout ?? ""}\n${detail.stderr ?? ""}`;
      const exactApplePlatformBinary = this.sandboxExecutablePath === DEFAULT_SANDBOX_EXECUTABLE &&
        signature.includes("Identifier=com.apple.sandbox-exec") && /Platform identifier=\d+/.test(signature) &&
        /CandidateCDHashFull sha256=[a-f0-9]{64}/.test(signature);
      const verifiedNormally = verification.status === 0 && signature.includes("Authority=Apple Root CA");
      const systemTrustDatabaseUnavailable = verification.status !== 0 &&
        verificationText.includes("CSSMERR_TP_NOT_TRUSTED") && signature.includes("Authority=(unavailable)");
      if (detail.status !== 0 || !exactApplePlatformBinary || !(verifiedNormally || systemTrustDatabaseUnavailable)) {
        throw new Error("unexpected signature");
      }
    } catch {
      throw new DesktopDriverProbeSandboxError("sandbox-attestation-failed");
    }
    this.assertRuntime(runtime);
    return { profilePath: this.profilePath, workerSource: readFileSync(this.workerPath, "utf8"), sandboxExecutablePath: this.sandboxExecutablePath, sandboxExecutableSha256: sandboxHash };
  }

  private assertRuntime(runtime: Omit<DesktopRuntimeFingerprint, "createdAt">): void {
    let layout: ReturnType<typeof resolveSelectedPythonLayout>;
    let expectedBasePrefix: string;
    try {
      layout = resolveSelectedPythonLayout(runtime.environment.pythonPath);
      expectedBasePrefix = expectedBasePrefixRealPath(layout, runtime.python.version);
    } catch {
      throw new DesktopDriverProbeSandboxError("driver-integrity-failed");
    }
    const environmentReal = realpathSync(runtime.environment.path);
    const pythonReal = layout.executableRealPath;
    if (
      !SHA256_PATTERN.test(runtime.fingerprintHash) || layout.declaredRootRealPath !== environmentReal ||
      pythonReal !== runtime.python.executableRealPath || layout.prefixRealPath !== runtime.python.prefixRealPath ||
      expectedBasePrefix !== runtime.python.basePrefixRealPath ||
      hashSafeFile(pythonReal, 256 * 1024 * 1024) !== runtime.python.executableSha256 ||
      !within(pythonReal, runtime.python.prefixRealPath) && !within(pythonReal, runtime.python.basePrefixRealPath) ||
      runtime.python.sitePackagesRealPaths.length === 0 ||
      runtime.python.sitePackagesRealPaths.some((path) => {
        const resolved = realpathSync(path);
        return resolved !== path || !statSync(resolved).isDirectory() ||
          !within(resolved, runtime.python.prefixRealPath) && !within(resolved, runtime.python.basePrefixRealPath);
      })
    ) throw new DesktopDriverProbeSandboxError("driver-integrity-failed");
  }

  private createRunHome(prefix: string, parent = tmpdir()): string {
    const path = mkdtempSync(join(parent, prefix));
    applyPrivateMode(path, 0o700);
    return realpathSync(path);
  }

  private sandboxEnvironment(runHome: string): NodeJS.ProcessEnv {
    return {
      HOME: runHome,
      USERPROFILE: runHome,
      TEMP: runHome,
      TMP: runHome,
      TMPDIR: runHome,
      LANG: "C",
      LC_ALL: "C",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONNOUSERSITE: "1",
      ...(this.platform === "win32" ? {
        LOCALAPPDATA: process.env.LOCALAPPDATA,
        SystemRoot: process.env.SystemRoot ?? process.env.SYSTEMROOT,
        WINDIR: process.env.WINDIR ?? process.env.SystemRoot ?? process.env.SYSTEMROOT,
      } : {}),
    };
  }

  private windowsSandboxArguments(
    runtime: Omit<DesktopRuntimeFingerprint, "createdAt">,
    runHome: string,
    child: string[],
  ): string[] {
    return [
      "--run-root", runHome,
      "--runtime-root", runtime.python.prefixRealPath,
      "--base-runtime-root", runtime.python.basePrefixRealPath,
      "--timeout-ms", String(this.timeoutMs),
      // The host's 15 s driver probe budget; without it the host applies the
      // 8 s capability-inspection budget.
      "--cpu-budget", "driver-probe",
      "--",
      ...child,
    ];
  }

  private runSandbox(
    assets: RunAssets,
    runtime: Omit<DesktopRuntimeFingerprint, "createdAt">,
    runHome: string,
    revisionRoot: string,
    workerPath: string,
    requestPath: string,
    outputMode: "protocol" | "silent-driver" = "protocol",
  ): Promise<string> {
    const args = this.platform === "win32"
      ? this.windowsSandboxArguments(runtime, runHome, [
          windowsVenvBaseInterpreter(runtime.environment.pythonPath) ?? runtime.python.executableRealPath,
          "-I", "-S", "-B", workerPath, requestPath,
        ])
      : [
          "-f", assets.profilePath,
          "-D", `PYTHON_REAL=${runtime.python.executableRealPath}`,
          "-D", `RUNTIME_ROOT=${runtime.python.prefixRealPath}`,
          "-D", `BASE_RUNTIME_ROOT=${runtime.python.basePrefixRealPath}`,
          "-D", `REVISION_ROOT=${revisionRoot}`,
          "-D", `PROBE_HOME=${runHome}`,
          runtime.python.executableRealPath,
          "-I", "-S", "-B", workerPath, requestPath,
        ];
    return new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(assets.sandboxExecutablePath, args, {
        shell: false,
        cwd: runHome,
        env: this.sandboxEnvironment(runHome),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stdout = Buffer.alloc(0);
      let stderrBytes = 0;
      let overflow = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, this.timeoutMs);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout = Buffer.concat([stdout, chunk]);
        if (stdout.length > this.maxOutputBytes) {
          overflow = true;
          child.kill("SIGKILL");
        }
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > this.maxOutputBytes) {
          overflow = true;
          child.kill("SIGKILL");
        }
      });
      child.once("error", () => {
        clearTimeout(timer);
        rejectPromise(new DesktopDriverProbeSandboxError("sandbox-unavailable"));
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        if (timedOut || this.platform === "win32" && code === 124) {
          return rejectPromise(new DesktopDriverProbeSandboxError("driver-probe-timeout", "preflight", "wall-clock"));
        }
        // A CPU-limit kill is the same researcher-visible outcome as the wall
        // clock: the probe timed out (macOS RLIMIT_CPU -> SIGXCPU, Windows Job
        // object user-time limit -> STATUS_QUOTA_EXCEEDED).
        const cpuLimitKill = this.platform === "win32"
          ? code !== null && code >>> 0 === WINDOWS_JOB_CPU_LIMIT_EXIT_CODE
          : signal === "SIGXCPU";
        if (cpuLimitKill) {
          return rejectPromise(new DesktopDriverProbeSandboxError("driver-probe-timeout", "preflight", "cpu-limit"));
        }
        if (outputMode === "silent-driver") {
          if (overflow || signal || stderrBytes !== 0 || stdout.length !== 0) {
            return rejectPromise(new DesktopDriverProbeSandboxError("driver-probe-protocol"));
          }
          if (code === 23) return resolvePromise("failed");
          if (code !== 0) return rejectPromise(new DesktopDriverProbeSandboxError("driver-probe-protocol"));
          return resolvePromise("clean-exit");
        }
        if (overflow || code !== 0 || signal || stderrBytes !== 0) {
          return rejectPromise(new DesktopDriverProbeSandboxError("driver-probe-protocol"));
        }
        const text = stdout.toString("utf8");
        const line = /^(.*)\r?\n$/.exec(text);
        if (!line || line[1]!.includes("\n") || line[1]!.includes("\r") || line[1]!.trim() !== line[1]) {
          return rejectPromise(new DesktopDriverProbeSandboxError("driver-probe-protocol"));
        }
        resolvePromise(line[1]!);
      });
    });
  }

  private parseInspectionResult(raw: string, expected: DesktopDriverProbeInput["driver"]): boolean {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new DesktopDriverProbeSandboxError("driver-probe-protocol");
    }
    const allowed = ["className", "driverRevisionId", "failureCode", "mode", "moduleName", "sourceSha256", "status"];
    if (
      Object.keys(value).some((key) => !allowed.includes(key)) || value.mode !== "inspect-driver" ||
      value.driverRevisionId !== expected.driverRevisionId || value.sourceSha256 !== expected.sourceSha256 ||
      value.moduleName !== expected.moduleName || value.className !== expected.className ||
      !["passed", "failed"].includes(String(value.status)) ||
      (value.status === "passed" && value.failureCode !== undefined) ||
      (value.status === "failed" && value.failureCode !== "driver-import-failed")
    ) throw new DesktopDriverProbeSandboxError("driver-probe-protocol");
    return value.status === "passed";
  }

  private parsePackageInspectionResult(raw: string, expected: DesktopPackageDriverProbeInput["driver"]): boolean {
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new DesktopDriverProbeSandboxError("driver-probe-protocol");
    }
    const allowed = [
      "artifactKind", "authoritySha256", "className", "distribution", "driverRevisionId", "failureCode", "mode",
      "moduleName", "moduleSourceSha256", "runtimeFingerprintHash", "status", "version",
    ];
    if (
      Object.keys(value).some((key) => !allowed.includes(key)) || value.mode !== "inspect-package" ||
      value.artifactKind !== "installed-package" || value.driverRevisionId !== expected.driverRevisionId ||
      value.authoritySha256 !== expected.authoritySha256 || value.moduleSourceSha256 !== expected.moduleSourceSha256 ||
      value.runtimeFingerprintHash !== expected.runtimeFingerprintHash || value.distribution !== expected.distribution ||
      value.version !== expected.version || value.moduleName !== expected.moduleName || value.className !== expected.className ||
      !["passed", "failed"].includes(String(value.status)) ||
      (value.status === "passed" && value.failureCode !== undefined) ||
      (value.status === "failed" && value.failureCode !== "driver-import-failed")
    ) throw new DesktopDriverProbeSandboxError("driver-probe-protocol");
    return value.status === "passed";
  }
}

export class DesktopWindowsDriverProbeSandbox extends DesktopMacOSDriverProbeSandbox {
  constructor(options: DesktopWindowsDriverProbeSandboxOptions) {
    super({
      storagePath: options.storagePath,
      sandboxExecutablePath: options.sandboxExecutablePath,
      workerPath: options.workerPath,
      expectedProfileSha256: sha256Text(WINDOWS_SANDBOX_POLICY),
      expectedWorkerSha256: options.expectedWorkerSha256,
      limits: options.limits,
      now: options.now,
      platform: "win32",
    });
  }
}

export function createDesktopDriverProbeSandbox(options: { storagePath: string }): DesktopDriverProbeSandbox {
  return process.platform === "win32"
    ? new DesktopWindowsDriverProbeSandbox(options)
    : new DesktopMacOSDriverProbeSandbox(options);
}
