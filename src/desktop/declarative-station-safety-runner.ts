import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DesktopStationControlDescriptorV1 } from "./contract.js";
import {
  isDeclarativeStationSafetyDescriptor,
  type DesktopDeclarativeSafetyExecutionResult,
} from "./declarative-station-safety.js";
import type { FrozenStationExecutionPayload } from "./local-runtime-driver.js";
import { isolatedExecutablePath, platformSystemEnvironment } from "./platform-filesystem.js";

const DECLARATIVE_SAFETY_RUNNER_TIMEOUT_MS = 25_000;

export async function runDeclarativeStationSafety(input: {
  pythonPath: string;
  executionPayload: FrozenStationExecutionPayload;
  descriptor: DesktopStationControlDescriptorV1;
  mode: "health" | "safety" | "verify";
  operationId: string;
}): Promise<DesktopDeclarativeSafetyExecutionResult> {
  if (!isDeclarativeStationSafetyDescriptor(input.descriptor)) {
    throw new Error("The Station does not contain a valid built-in declarative safety plan.");
  }
  const root = mkdtempSync(join(tmpdir(), "qdevbot-declarative-safety-"));
  const request = {
    mode: input.mode,
    operationId: input.operationId,
    stationYaml: input.executionPayload.stationYaml,
    drivers: input.executionPayload.drivers,
    packages: input.executionPayload.packages,
    healthReadbacks: input.descriptor.health.readbacks,
    finalReadbacks: input.descriptor.safetyProvider.finalReadbacks,
    actions: input.descriptor.safetyProvider.safetyPlan.actions,
  };
  const runner = [
    "import datetime, hashlib, importlib, importlib.metadata, json, math, pathlib, sys, types",
    "request = json.load(sys.stdin)",
    "def observed_at(): return datetime.datetime.now(datetime.timezone.utc).isoformat().replace('+00:00', 'Z')",
    "def digest(path):",
    "    value = pathlib.Path(path).resolve(strict=True)",
    "    before = value.stat()",
    "    if not value.is_file() or value.is_symlink() or before.st_size > 128 * 1024 * 1024: raise RuntimeError('reviewed package file is unsafe')",
    "    actual = hashlib.sha256(value.read_bytes()).hexdigest()",
    "    after = value.stat()",
    "    if (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns): raise RuntimeError('reviewed package file changed during safety attestation')",
    "    return actual, before.st_size, value",
    "for package in request['packages']:",
    "    executable_hash, _, executable_path = digest(sys.executable)",
    "    if executable_hash != package['pythonExecutableSha256']: raise RuntimeError('safety runner Python does not match reviewed package authority')",
    "    distribution = importlib.metadata.distribution(package['distribution'])",
    "    if distribution.version != package['version']: raise RuntimeError('reviewed package version changed')",
    "    matches = [item for item in (distribution.files or ()) if item.as_posix() == package['moduleRelativePath']]",
    "    if len(matches) != 1: raise RuntimeError('reviewed package module is missing or ambiguous')",
    "    module_hash, module_size, module_path = digest(distribution.locate_file(matches[0]))",
    "    if module_hash != package['moduleSourceSha256'] or module_size != package['moduleSourceSize']: raise RuntimeError('reviewed package module changed')",
    "    module = importlib.import_module(package['moduleName'])",
    "    if pathlib.Path(module.__file__).resolve(strict=True) != module_path: raise RuntimeError('imported package module does not match reviewed authority')",
    "for driver in request['drivers']:",
    "    source = driver['source']",
    "    if hashlib.sha256(source.encode('utf-8')).hexdigest() != driver['sourceSha256']: raise RuntimeError('captured Driver source does not match reviewed authority')",
    "    module = types.ModuleType(driver['moduleName'])",
    "    module.__file__ = '<qdevbot-declarative-safety:' + driver['moduleName'] + ':' + driver['sourceSha256'] + '>'",
    "    module.__package__ = ''",
    "    sys.modules[driver['moduleName']] = module",
    "    exec(compile(source, module.__file__, 'exec'), module.__dict__, module.__dict__)",
    "from qcodes import Station",
    "from qcodes.instrument import Instrument",
    "station = None",
    "def parameter(instrument_name, parameter_path):",
    "    if station is None or instrument_name not in station.components: raise KeyError('unknown Station instrument: ' + instrument_name)",
    "    current = station.components[instrument_name]",
    "    for part in parameter_path.split('.'):",
    "        parameters = getattr(current, 'parameters', {})",
    "        submodules = getattr(current, 'submodules', {})",
    "        if part in parameters: current = parameters[part]",
    "        elif part in submodules: current = submodules[part]",
    "        else: current = getattr(current, part)",
    "    return current",
    "def read(reference):",
    "    target = parameter(reference['instrument'], reference['parameter'])",
    "    value = target.get() if callable(getattr(target, 'get', None)) else target()",
    "    if isinstance(value, float) and not math.isfinite(value): raise RuntimeError('non-finite safety readback')",
    "    if not (value is None or isinstance(value, (str, int, float, bool))): value = str(value)",
    "    return {'instrument': reference['instrument'], 'parameter': reference['parameter'], 'value': value, 'observedAt': observed_at()}",
    "def matches(value, expected, tolerance):",
    "    if isinstance(expected, bool) or expected is None or isinstance(expected, str): return value == expected",
    "    if not isinstance(value, (int, float)) or isinstance(value, bool): return False",
    "    allowed = tolerance if tolerance is not None else max(1e-9, abs(expected) * 1e-9)",
    "    return math.isfinite(float(value)) and abs(float(value) - expected) <= allowed",
    "steps, readbacks, safe = [], [], True",
    "try:",
    "    station = Station()",
    "    station.load_config(request['stationYaml'])",
    "    station.load_all_instruments()",
    "    if request['mode'] == 'safety':",
    "        resolved_actions, validation_errors = [], {}",
    "        for index, action in enumerate(request['actions']):",
    "            try:",
    "                target = parameter(action['instrument'], action['parameter'])",
    "                validate = getattr(target, 'validate', None)",
    "                if callable(validate): validate(action['safeValue'])",
    "                else:",
    "                    vals = getattr(target, 'vals', None)",
    "                    vals_validate = getattr(vals, 'validate', None)",
    "                    if callable(vals_validate): vals_validate(action['safeValue'])",
    "                resolved_actions.append((action, target))",
    "            except Exception as error:",
    "                validation_errors[index] = (type(error).__name__ + ': ' + str(error))[:1000]",
    "        if validation_errors:",
    "            safe = False",
    "            for index, action in enumerate(request['actions']):",
    "                step_id = 'safe-value:' + action['instrument'] + '.' + action['parameter']",
    "                detail = validation_errors.get(index, 'Not applied because another configured safe value failed Driver validation.')",
    "                steps.append({'stepId': step_id, 'status': 'failed', 'detail': detail})",
    "        else:",
    "            for action, target in resolved_actions:",
    "                step_id = 'safe-value:' + action['instrument'] + '.' + action['parameter']",
    "                try:",
    "                    if 'rampStep' in action: target.step = action['rampStep']",
    "                    if 'interDelaySeconds' in action: target.inter_delay = action['interDelaySeconds']",
    "                    target.set(action['safeValue'])",
    "                    reading = read(action)",
    "                    if not matches(reading['value'], action['safeValue'], action.get('tolerance')): raise RuntimeError('final readback does not match configured safe value')",
    "                    steps.append({'stepId': step_id, 'status': 'completed', 'detail': 'Applied configured safe value and verified readback.'})",
    "                except Exception as error:",
    "                    safe = False",
    "                    steps.append({'stepId': step_id, 'status': 'failed', 'detail': (type(error).__name__ + ': ' + str(error))[:1000]})",
    "        for reference in request['finalReadbacks']:",
    "            try: readbacks.append(read(reference))",
    "            except Exception as error:",
    "                safe = False",
    "                steps.append({'stepId': 'readback:' + reference['instrument'] + '.' + reference['parameter'], 'status': 'failed', 'detail': (type(error).__name__ + ': ' + str(error))[:1000]})",
    "    else:",
    "        seen = set()",
    "        for reference in request['healthReadbacks']:",
    "            identity = (reference['instrument'], reference['parameter'])",
    "            if identity in seen: continue",
    "            seen.add(identity)",
    "            try: readbacks.append(read(reference))",
    "            except Exception as error:",
    "                safe = False",
    "                steps.append({'stepId': 'health:' + reference['instrument'] + '.' + reference['parameter'], 'status': 'failed', 'detail': (type(error).__name__ + ': ' + str(error))[:1000]})",
    "        if request['mode'] == 'verify':",
    "            for action in request['actions']:",
    "                try:",
    "                    reading = read(action)",
    "                    if not matches(reading['value'], action['safeValue'], action.get('tolerance')):",
    "                        safe = False",
    "                        steps.append({'stepId': 'verify-safe-value:' + action['instrument'] + '.' + action['parameter'], 'status': 'failed', 'detail': 'Fresh readback does not match the configured safe value.'})",
    "                except Exception as error:",
    "                    safe = False",
    "                    steps.append({'stepId': 'verify-safe-value:' + action['instrument'] + '.' + action['parameter'], 'status': 'failed', 'detail': (type(error).__name__ + ': ' + str(error))[:1000]})",
    "finally:",
    "    Instrument.close_all()",
    "print(json.dumps({'steps': steps, 'readbacks': readbacks, 'safe': safe, 'ruleId': 'qdevbot-declarative-safe-values-v1'}, separators=(',', ':')))",
  ].join("\n");

  try {
    return await new Promise<DesktopDeclarativeSafetyExecutionResult>((resolveResult, rejectResult) => {
      const child = spawn(input.pythonPath, ["-I", "-B", "-c", runner], {
        windowsHide: true,
        cwd: root,
        // Same isolation every other Python spawn in src/desktop uses. A literal
        // POSIX PATH is meaningless on Windows, and Python there will not start
        // without SystemRoot, which platformSystemEnvironment supplies.
        env: {
          ...platformSystemEnvironment(root),
          HOME: root,
          PATH: isolatedExecutablePath(input.pythonPath),
          PYTHONNOUSERSITE: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectResult(new Error("Built-in safety runner timed out before the provider deadline."));
      }, DECLARATIVE_SAFETY_RUNNER_TIMEOUT_MS);
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes <= 1024 * 1024) stdout.push(chunk);
        else child.kill("SIGKILL");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes <= 64 * 1024) stderr.push(chunk);
        else child.kill("SIGKILL");
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        rejectResult(error);
      });
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        if (code !== 0) {
          rejectResult(new Error(`Built-in safety runner failed (${signal ?? code}): ${Buffer.concat(stderr).toString("utf8").trim() || "no detail"}`));
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(stdout).toString("utf8")) as DesktopDeclarativeSafetyExecutionResult;
          if (!parsed || typeof parsed.safe !== "boolean" || !Array.isArray(parsed.steps) || !Array.isArray(parsed.readbacks) || typeof parsed.ruleId !== "string") {
            throw new Error("Built-in safety runner returned malformed evidence.");
          }
          resolveResult(parsed);
        } catch (error) {
          rejectResult(error);
        }
      });
      child.stdin?.end(JSON.stringify(request));
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
