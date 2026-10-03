import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import {
  frozenSourceAuthorizationRuntimeIsCompatible,
  installedPackageAuthorityMatchesRuntime,
  runtimeFingerprintEvidenceMatches,
  type DesktopRuntimeEnvironmentService,
} from "./runtime-environment-service.js";
import type { DesktopRuntimeFingerprint } from "./contract.js";
import type { DesktopReviewedDriverParameterQuery } from "./station-connectivity-service.js";
import type {
  DesktopStationProfileRevisionService,
  DesktopStationVerifiedRevisionBundle,
} from "./station-profile-revision-service.js";
import type { DesktopStationValueV1 } from "./station-yaml-builder-service.js";
import { DesktopOperationLedger } from "./operation-ledger.js";
import { applyPrivateMode, isolatedExecutablePath, platformSystemEnvironment } from "./platform-filesystem.js";
import { qdevbotHome } from "../qdevbot-home.js";

const SHA256 = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const PARAMETER_PATH = /^(?:[A-Za-z_]\w*(?:\[\d+\])*)(?:\.[A-Za-z_]\w*(?:\[\d+\])*)*$/;
const MAX_OUTPUT_BYTES = 16 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;

const WORKER = String.raw`
import contextlib
import hashlib
import importlib
import importlib.util
import io
import json
import os
import pathlib
import re
import sys

request = json.loads(pathlib.Path(sys.argv[1]).read_text(encoding='utf-8'))
for entry in reversed(request['sitePackages']):
    if entry not in sys.path: sys.path.insert(0, entry)

from qcodes.instrument import Instrument
try:
    from qcodes.parameters import ParameterBase
except ImportError:
    from qcodes.instrument.parameter import ParameterBase

class LimitedText(io.TextIOBase):
    def write(self, value): return len(value)

def read_source(path, expected):
    data = pathlib.Path(path).read_bytes()
    if hashlib.sha256(data).hexdigest() != expected: raise ValueError('source hash changed')
    return data

def load_module():
    if request['artifactKind'] == 'source':
        source_path = request['sourcePath']
        source = read_source(source_path, request['sourceSha256'])
    elif request['artifactKind'] == 'installed-package':
        source_path = request['moduleSourcePath']
        source = read_source(source_path, request['moduleSourceSha256'])
        parent = request['moduleName'].rpartition('.')[0]
        if parent: importlib.import_module(parent)
    else:
        raise ValueError('unknown artifact kind')
    is_package = pathlib.Path(source_path).name == '__init__.py'
    class PinnedLoader:
        def create_module(self, specification): return None
        def exec_module(self, module): exec(compile(source, source_path, 'exec', dont_inherit=True), module.__dict__)
        def get_filename(self, fullname): return source_path
        def is_package(self, fullname): return is_package
    loader = PinnedLoader()
    specification = importlib.util.spec_from_file_location(
        request['moduleName'], source_path, loader=loader,
        submodule_search_locations=[str(pathlib.Path(source_path).parent)] if is_package else None,
    )
    if specification is None: raise ImportError('no pinned module specification')
    module = importlib.util.module_from_spec(specification)
    sys.modules[request['moduleName']] = module
    loader.exec_module(module)
    return module

def resolve_parameter(instrument, path):
    current = instrument
    for segment in path.split('.'):
        match = re.fullmatch(r'([A-Za-z_]\w*)((?:\[\d+\])*)', segment)
        if match is None: raise ValueError('unsafe parameter path')
        name, indexes = match.groups()
        current = getattr(current, name)
        for index in re.findall(r'\[(\d+)\]', indexes): current = current[int(index)]
    if not isinstance(current, ParameterBase): raise TypeError('reviewed path is not a QCoDeS parameter')
    if not bool(getattr(current, 'gettable', False)): raise TypeError('reviewed parameter is not readable')
    return current

instrument = None
try:
    sink = LimitedText()
    with contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink):
        module = load_module()
        candidate = getattr(module, request['className'])
        if not isinstance(candidate, type) or not issubclass(candidate, Instrument):
            raise TypeError('reviewed class is not a QCoDeS Instrument')
        instrument = candidate(**request['constructorArguments'])
        parameter = resolve_parameter(instrument, request['parameterPath'])
        value = parameter.get()
    if isinstance(value, str): rendered = value
    elif value is None or isinstance(value, (bool, int, float)): rendered = json.dumps(value, allow_nan=False)
    else: rendered = json.dumps(value, sort_keys=True, allow_nan=False)
    if not rendered or len(rendered.encode('utf-8')) > 8192: raise ValueError('read value is empty or too large')
    sys.stdout.write(json.dumps({'value': rendered}, separators=(',', ':'), sort_keys=True) + '\n')
finally:
    if instrument is not None:
        try:
            with contextlib.redirect_stdout(LimitedText()), contextlib.redirect_stderr(LimitedText()): instrument.close()
        except BaseException:
            pass
`;

type RevisionStore = Pick<DesktopStationProfileRevisionService, "getVerifiedCommittedRevisionBundle">;
type RuntimeStore = Pick<DesktopRuntimeEnvironmentService, "fingerprint"> &
  Partial<Pick<DesktopRuntimeEnvironmentService, "isPackagedManagedRuntime">>;

export interface DesktopStationDriverConnectivityRunnerOptions {
  revisionService: RevisionStore;
  runtimeEnvironmentService: RuntimeStore;
  ledgerPath?: string;
  timeoutMs?: number;
  createOperationId?: () => string;
}

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  const encoded = JSON.stringify(value);
  if (encoded === undefined) throw new Error("Driver connectivity authority contains an unsupported value.");
  return encoded;
}

function stationValueToPlain(value: DesktopStationValueV1): unknown {
  switch (value.kind) {
    case "null": return null;
    case "boolean":
    case "number":
    case "string": return value.value;
    case "list": return value.items.map(stationValueToPlain);
    case "map": return Object.fromEntries(value.entries.map((entry) => [entry.key, stationValueToPlain(entry.value)]));
  }
}

function requiredDependencies(bundle: DesktopStationVerifiedRevisionBundle): string[] {
  return [...new Set([
    ...bundle.drivers.flatMap((driver) => driver.driverManifest.dependencies),
    ...(bundle.packageDrivers ?? []).flatMap((driver) => driver.binding.dependencies),
  ])].sort();
}

function exactInput(input: DesktopReviewedDriverParameterQuery): void {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Reviewed driver parameter query is invalid.");
  if (!SAFE_NAME.test(input.instrumentName) || !PARAMETER_PATH.test(input.parameterPath)) {
    throw new Error("Reviewed driver parameter target is invalid.");
  }
  const authority = input.authority;
  if (
    !authority || authority.stationId !== `qdst_${authority.stationRevisionId}` ||
    ![authority.stationRevisionId, authority.manifestSha256, authority.runtimeFingerprintHash, authority.driverRevisionId]
      .every((value) => SHA256.test(value)) ||
    (authority.artifactKind === "source" ? !SHA256.test(authority.sourceSha256) : !SHA256.test(authority.authoritySha256))
  ) throw new Error("Reviewed driver parameter authority is invalid.");
}

export class DesktopStationDriverConnectivityRunner {
  private readonly ledger: DesktopOperationLedger;
  private readonly timeoutMs: number;
  private readonly createOperationId: () => string;

  constructor(private readonly options: DesktopStationDriverConnectivityRunnerOptions) {
    this.ledger = new DesktopOperationLedger(
      options.ledgerPath ?? join(qdevbotHome(), "logs", "station-assistant-operations.jsonl"),
    );
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.createOperationId = options.createOperationId ?? randomUUID;
  }

  async query(input: DesktopReviewedDriverParameterQuery): Promise<{ operationId: string; value: string }> {
    exactInput(input);
    const operationId = this.createOperationId();
    if (!UUID.test(operationId)) throw new Error("Driver connectivity operation ID is invalid.");
    const bundle = this.options.revisionService.getVerifiedCommittedRevisionBundle(input.authority.stationRevisionId);
    const runtime = this.assertRuntime(bundle);
    const normalized = this.normalize(input, bundle, runtime);
    this.ledger.append({
      operationId,
      kind: "identity-query",
      phase: "before-send",
      details: {
        stationId: input.authority.stationId,
        stationRevisionId: input.authority.stationRevisionId,
        driverRevisionId: input.authority.driverRevisionId,
        instrument: input.instrumentName,
        parameter: input.parameterPath,
        artifactKind: input.authority.artifactKind,
        settingCommandRequested: false,
        resetCommandRequested: false,
        networkScanRequested: false,
      },
    });
    try {
      this.ledger.append({
        operationId,
        kind: "identity-query",
        phase: "sent",
        details: { execution: "exact-reviewed-driver-parameter" },
      });
      const value = await this.runWorker(normalized);
      const after = this.options.revisionService.getVerifiedCommittedRevisionBundle(input.authority.stationRevisionId);
      if (canonicalJson(after) !== canonicalJson(bundle)) throw new Error("Station revision changed during connectivity execution.");
      this.assertRuntime(after);
      this.ledger.append({
        operationId,
        kind: "identity-query",
        phase: "result-received",
        details: { responseLength: value.length },
      });
      this.ledger.append({ operationId, kind: "identity-query", phase: "committed" });
      return { operationId, value };
    } catch (error) {
      this.ledger.append({
        operationId,
        kind: "identity-query",
        phase: "failed",
        details: { summary: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  }

  private normalize(
    input: DesktopReviewedDriverParameterQuery,
    bundle: DesktopStationVerifiedRevisionBundle,
    runtime: DesktopRuntimeFingerprint,
  ) {
    if (
      bundle.manifestSha256 !== input.authority.manifestSha256 ||
      bundle.runtimeFingerprint.fingerprintHash !== input.authority.runtimeFingerprintHash
    ) throw new Error("Reviewed driver parameter authority no longer matches the immutable Station revision.");
    const instrument = bundle.normalizedModel.instruments.find((candidate) => candidate.name === input.instrumentName);
    if (!instrument || instrument.driverRevisionId !== input.authority.driverRevisionId) {
      throw new Error("Reviewed driver parameter instrument no longer matches the immutable Station revision.");
    }
    if (!bundle.controlDescriptor?.health.identityQueries.some((reference) => (
      reference.instrument === instrument.name && instrument.parameters.some((parameter) => (
        parameter.path === input.parameterPath && (reference.parameter === parameter.path || reference.parameter === parameter.alias)
      ))
    ))) throw new Error("The requested parameter is not the Station's declared identity or status read.");
    const constructorArguments: Record<string, unknown> = { name: instrument.name };
    if (instrument.address !== undefined) constructorArguments.address = instrument.address;
    if (instrument.port !== undefined) constructorArguments.port = instrument.port;
    for (const entry of instrument.init) constructorArguments[entry.name] = stationValueToPlain(entry.value);
    const sourceDriver = bundle.drivers.find((driver) => driver.binding.driverRevisionId === input.authority.driverRevisionId);
    const packageDriver = (bundle.packageDrivers ?? []).find((driver) => driver.binding.driverRevisionId === input.authority.driverRevisionId);
    if (input.authority.artifactKind === "source") {
      if (!sourceDriver || packageDriver || sourceDriver.binding.sourceSha256 !== input.authority.sourceSha256) {
        throw new Error("Reviewed source driver authority changed before connectivity execution.");
      }
      return {
        artifactKind: "source" as const,
        moduleName: sourceDriver.binding.moduleName,
        className: sourceDriver.binding.className,
        source: sourceDriver.source,
        sourceSha256: sourceDriver.binding.sourceSha256,
        constructorArguments,
        parameterPath: input.parameterPath,
        pythonPath: runtime.python.executableRealPath,
        sitePackages: runtime.python.sitePackagesRealPaths,
      };
    }
    if (!packageDriver || sourceDriver || packageDriver.binding.authoritySha256 !== input.authority.authoritySha256) {
      throw new Error("Reviewed installed package driver authority changed before connectivity execution.");
    }
    const authority = packageDriver.driverManifest.authority;
    const candidates = runtime.python.sitePackagesRealPaths
      .map((root) => resolve(root, authority.moduleRelativePath)).filter(existsSync);
    if (candidates.length !== 1) throw new Error("Reviewed installed package module is unavailable or ambiguous.");
    const moduleSourcePath = candidates[0]!;
    const status = lstatSync(moduleSourcePath);
    if (
      status.isSymbolicLink() || !status.isFile() || status.nlink !== 1 || realpathSync(moduleSourcePath) !== moduleSourcePath ||
      status.size !== authority.moduleSourceSize || sha256(readFileSync(moduleSourcePath)) !== authority.moduleSourceSha256
    ) throw new Error("Reviewed installed package module changed before connectivity execution.");
    return {
      artifactKind: "installed-package" as const,
      moduleName: authority.moduleName,
      className: authority.className,
      moduleSourcePath,
      moduleSourceSha256: authority.moduleSourceSha256,
      constructorArguments,
      parameterPath: input.parameterPath,
      pythonPath: runtime.python.executableRealPath,
      sitePackages: runtime.python.sitePackagesRealPaths,
    };
  }

  private assertRuntime(bundle: DesktopStationVerifiedRevisionBundle): DesktopRuntimeFingerprint {
    const current = this.options.runtimeEnvironmentService.fingerprint(requiredDependencies(bundle));
    const { createdAt: _createdAt, ...currentIdentity } = current;
    if (canonicalJson(currentIdentity) === canonicalJson(bundle.runtimeFingerprint)) return current;
    const packagedManaged = this.options.runtimeEnvironmentService.isPackagedManagedRuntime?.(current) === true;
    const packageRuntimeCompatible = (bundle.packageDrivers?.length ?? 0) > 0 &&
      (bundle.packageDrivers ?? []).every((driver) => installedPackageAuthorityMatchesRuntime({
        authority: driver.driverManifest.authority,
        currentRuntime: current,
        currentRuntimeIsPackagedManaged: packagedManaged,
      }));
    const sourceRuntimeCompatible = frozenSourceAuthorizationRuntimeIsCompatible({
      authorizedRuntimeKind: bundle.runtimeFingerprint.environment.kind,
      authorizedRuntimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      currentRuntimeFingerprintHash: current.fingerprintHash,
      selectedRuntimeKind: current.environment.kind,
      selectedRuntimeIsPackagedManaged: packagedManaged,
      snapshotRuntimeFingerprintHash: bundle.runtimeFingerprint.fingerprintHash,
      sourceOnlyAuthorization: (bundle.packageDrivers?.length ?? 0) === 0,
    });
    if (
      !runtimeFingerprintEvidenceMatches(current, bundle.runtimeFingerprint) &&
      !packageRuntimeCompatible &&
      !sourceRuntimeCompatible
    ) {
      throw new Error("Selected Python runtime changed before the driver-specific connectivity check.");
    }
    return current;
  }

  private async runWorker(input: ReturnType<DesktopStationDriverConnectivityRunner["normalize"]>): Promise<string> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "qdevbot-driver-connectivity-")));
    applyPrivateMode(root, 0o700);
    const workerPath = join(root, "worker.py");
    const requestPath = join(root, "request.json");
    writeFileSync(workerPath, WORKER, { encoding: "utf8", mode: 0o600 });
    applyPrivateMode(workerPath, 0o600);
    const request: Record<string, unknown> = {
      artifactKind: input.artifactKind,
      moduleName: input.moduleName,
      className: input.className,
      constructorArguments: input.constructorArguments,
      parameterPath: input.parameterPath,
      sitePackages: input.sitePackages,
    };
    if (input.artifactKind === "source") {
      const sourcePath = join(root, `${basename(input.moduleName.replaceAll(".", "_"))}.py`);
      writeFileSync(sourcePath, input.source, { encoding: "utf8", mode: 0o600 });
      applyPrivateMode(sourcePath, 0o600);
      request.sourcePath = sourcePath;
      request.sourceSha256 = input.sourceSha256;
    } else {
      request.moduleSourcePath = input.moduleSourcePath;
      request.moduleSourceSha256 = input.moduleSourceSha256;
    }
    writeFileSync(requestPath, `${JSON.stringify(request)}\n`, { encoding: "utf8", mode: 0o600 });
    applyPrivateMode(requestPath, 0o600);
    try {
      return await new Promise<string>((resolvePromise, rejectPromise) => {
        const child = spawn(input.pythonPath, ["-I", "-S", "-B", workerPath, requestPath], {
          windowsHide: true,
          cwd: root,
          shell: false,
          env: {
            ...platformSystemEnvironment(homedir()),
            HOME: homedir(),
            TMPDIR: root,
            PATH: isolatedExecutablePath(input.pythonPath),
            LANG: "C",
            LC_ALL: "C",
            PYTHONDONTWRITEBYTECODE: "1",
            PYTHONNOUSERSITE: "1",
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = Buffer.alloc(0);
        let stderr = Buffer.alloc(0);
        let terminal: "timeout" | "overflow" | null = null;
        const collect = (current: Buffer, chunk: Buffer) => {
          const combined = Buffer.concat([current, chunk]);
          if (combined.length > MAX_OUTPUT_BYTES) {
            terminal = "overflow";
            child.kill("SIGKILL");
          }
          return combined.subarray(0, MAX_OUTPUT_BYTES + 1);
        };
        child.stdout.on("data", (chunk: Buffer) => { stdout = collect(stdout, chunk); });
        child.stderr.on("data", (chunk: Buffer) => { stderr = collect(stderr, chunk); });
        const timer = setTimeout(() => {
          terminal = "timeout";
          child.kill("SIGKILL");
        }, this.timeoutMs);
        child.once("error", (error) => {
          clearTimeout(timer);
          rejectPromise(error);
        });
        child.once("close", (code, signal) => {
          clearTimeout(timer);
          if (terminal === "timeout") return rejectPromise(new Error("Reviewed driver parameter read timed out."));
          if (terminal === "overflow") return rejectPromise(new Error("Reviewed driver parameter read exceeded its output limit."));
          if (code !== 0 || signal || stderr.length > 0) {
            return rejectPromise(new Error("Reviewed driver parameter read failed in the selected runtime."));
          }
          const lines = stdout.toString("utf8").trim().split(/\r?\n/).filter(Boolean);
          if (lines.length !== 1) return rejectPromise(new Error("Reviewed driver parameter read returned an invalid protocol response."));
          try {
            const parsed = JSON.parse(lines[0]!) as { value?: unknown };
            if (typeof parsed.value !== "string" || !parsed.value) throw new Error();
            resolvePromise(parsed.value);
          } catch {
            rejectPromise(new Error("Reviewed driver parameter read returned malformed evidence."));
          }
        });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
}
